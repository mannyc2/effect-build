import type { Config, Redacted } from "effect";
import { Config as C, Context, Effect, Layer, Schema } from "effect";
import type * as Environment from "effect-build/Environment";
import * as Tool from "effect-build/Tool";
import { ChildProcess } from "effect/process";
import type { CommandLine } from "effect/process";

export type Credential =
  | {
    readonly _tag: "Keychain";
    readonly profile: string;
    readonly keychain?: string | undefined;
  }
  | {
    readonly _tag: "ApiKey";
    readonly keyFile: string;
    readonly keyId: string;
    readonly issuer?: string | undefined;
  }
  | {
    readonly _tag: "AppleId";
    readonly appleId: string;
    readonly teamId: string;
    readonly password: Redacted.Redacted<string>;
  };

interface Common {
  readonly credential: Credential;
  readonly cwd?: string | undefined;
  /** `Redacted` values stay redacted in `ChildProcess` and are scrubbed from failure diagnostics and live taps. */
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
}

export interface SubmitInput extends Common {
  readonly path: string;
}
export interface LookupInput extends Common {
  readonly id: string;
}
export interface WaitInput extends LookupInput {
  readonly timeout?: string | undefined;
}

export const Submission = Schema.Struct({
  id: Schema.String,
  message: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
});
export type Submission = typeof Submission.Type;

/** Native status is returned unchanged; the caller chooses its release policy. */
export const Status = Schema.Struct({
  ...Submission.fields,
  status: Schema.String,
  name: Schema.optionalKey(Schema.String),
  createdDate: Schema.optionalKey(Schema.String),
});
export type Status = typeof Status.Type;

const credentialArgs = (credential: Credential): ReadonlyArray<CommandLine.Word> => {
  switch (credential._tag) {
    case "Keychain":
      return [
        "--keychain-profile",
        credential.profile,
        ...(credential.keychain === undefined ? [] : ["--keychain", credential.keychain]),
      ];
    case "ApiKey":
      return [
        "--key",
        credential.keyFile,
        "--key-id",
        credential.keyId,
        ...(credential.issuer === undefined ? [] : ["--issuer", credential.issuer]),
      ];
    case "AppleId":
      // notarytool supports native password flags; Effect 4.2 keeps Redacted args redacted until OS spawn.
      return [
        "--apple-id",
        credential.appleId,
        "--team-id",
        credential.teamId,
        "--password",
        credential.password,
      ];
  }
};

export interface Options {
  /** Explicit native notarytool path. Otherwise xcrun is resolved once. */
  readonly executable?: string | undefined;
  readonly mapCommand?: Tool.Options["mapCommand"];
}

export class Notarytool extends Context.Service<Notarytool>()("effect-build-apple/Notarytool", {
  make: Effect.fn("Notarytool.make")(function*(options: Options = {}) {
    // Errors name notarytool even when it runs through xcrun.
    const xcrun = options.executable === undefined ? yield* Tool.make("xcrun", options) : undefined;
    const tool = yield* Tool.make("notarytool", { ...options, executable: xcrun?.executable ?? options.executable });
    const prefix = xcrun === undefined ? [] : ["notarytool"];
    // `owned` follows the caller's extraArgs and credentials, so they cannot override it.
    const notarytool = (
      input: SubmitInput | LookupInput,
      args: ReadonlyArray<string>,
      owned: ReadonlyArray<string>,
      hooks?: Tool.CallHooks,
    ) =>
      tool.run(
        ChildProcess.make(tool.executable, [
          ...prefix,
          ...args,
          ...(input.extraArgs ?? []),
          ...credentialArgs(input.credential),
          ...owned,
        ], {
          cwd: input.cwd,
          env: input.env === undefined ? undefined : { ...input.env },
          extendEnv: input.extendEnv,
          stdin: "ignore",
        }),
        tool.text({ maxBytes: "1 MiB" }),
        hooks,
      );
    const report = (input: SubmitInput | LookupInput, args: ReadonlyArray<string>, hooks?: Tool.CallHooks) =>
      notarytool(input, args, ["--output-format", "json"], hooks);
    return {
      /** Uploads once and returns the native submission ID/status without waiting. */
      submit: Effect.fn("Notarytool.submit")(function*(input: SubmitInput, hooks?: Tool.CallHooks) {
        return yield* tool.decode(Schema.fromJsonString(Submission))(
          yield* report(input, ["submit", input.path], hooks),
        );
      }),
      wait: Effect.fn("Notarytool.wait")(function*(input: WaitInput, hooks?: Tool.CallHooks) {
        return yield* tool.decode(Schema.fromJsonString(Status))(
          yield* report(
            input,
            [
              "wait",
              input.id,
              ...(input.timeout === undefined ? [] : ["--timeout", input.timeout]),
            ],
            hooks,
          ),
        );
      }),
      info: Effect.fn("Notarytool.info")(function*(input: LookupInput, hooks?: Tool.CallHooks) {
        return yield* tool.decode(Schema.fromJsonString(Status))(yield* report(input, ["info", input.id], hooks));
      }),
      /** Keeps the native JSON log structure, including every issue. The log is JSON without a format flag. */
      log: Effect.fn("Notarytool.log")(function*(input: LookupInput, hooks?: Tool.CallHooks) {
        return yield* tool.decode(Schema.fromJsonString(Schema.Json))(
          yield* notarytool(input, ["log", input.id], [], hooks),
        );
      }),
    };
  }),
}) {
  static readonly layer = (options?: Options) => Layer.effect(this, this.make(options));
  static readonly layerConfig = (options: Config.Wrap<Options>) =>
    Layer.effect(this, Effect.flatMap(C.unwrap(options), (values) => this.make(values)));
}
