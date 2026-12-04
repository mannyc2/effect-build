import type { Config, Redacted } from "effect";
import {
  Config as C,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Result,
  Schema,
  SemVer,
  Sink,
} from "effect";
import * as Digest from "effect-build/Digest";
import type * as Environment from "effect-build/Environment";
import * as Tool from "effect-build/Tool";
import { ChildProcess } from "effect/process";
import type { CommandLine } from "effect/process";

/** Valid npm dist-tag name (for example `latest` or `next`). */
export const DistTag = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9._-]*$/u)));
export type DistTag = typeof DistTag.Type;

/** Valid npm package name (scoped or unscoped). */
export const NpmName = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u)),
);
export type NpmName = typeof NpmName.Type;

/** Valid HTTP(S) npm registry URL with no embedded username or password. */
export const NpmRegistryUrl = Schema.URLFromString.pipe(
  Schema.check(
    Schema.makeFilter(
      (url) => (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "",
      { expected: "an HTTP registry URL without credentials" },
    ),
  ),
);

const PackedEntry = Schema.Struct({
  name: NpmName,
  version: Schema.SemVerFromString,
  filename: Schema.String.pipe(Schema.check(Schema.isPattern(/^[^/\\]+\.tgz$/u))),
  size: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  integrity: Digest.SriIntegrity,
});

const PackReport = Schema.fromJsonString(Schema.Tuple([PackedEntry]));

const MissingReport = Schema.fromJsonString(Schema.Struct({
  error: Schema.Struct({
    code: Schema.Literal("E404"),
    summary: Schema.String,
    detail: Schema.String,
  }),
}));

export class NpmPacked extends Schema.Class<NpmPacked>("Npm.Packed")({
  name: Schema.NonEmptyString,
  version: Schema.SemVerFromString,
  filename: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  size: Schema.Int,
  integrity: Digest.SriIntegrity,
}) {}

interface Common {
  /** `Redacted` values stay redacted in `ChildProcess` and are scrubbed from failure diagnostics and live taps. */
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
}

export interface PackInput extends Common {
  readonly directory: string;
  readonly outdir: string;
  readonly cwd?: string | undefined;
}

export interface ViewIntegrityInput extends Common {
  readonly name: string;
  readonly version: SemVer.Input;
  readonly registry?: string | undefined;
  readonly cwd?: string | undefined;
}

export interface PublishInput extends Common {
  readonly tarball: string;
  readonly provenance?: boolean | undefined;
  readonly access?: "public" | "restricted" | undefined;
  readonly tag?: string | undefined;
  readonly registry?: string | undefined;
  readonly otp?: Redacted.Redacted<string> | undefined;
  readonly cwd?: string | undefined;
}

export interface Options {
  readonly executable?: string | undefined;
  readonly mapCommand?: Tool.Options["mapCommand"];
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
}

export class Npm extends Context.Service<Npm>()("effect-build-npm/Npm", {
  make: Effect.fn("Npm.make")(function*(options: Options = {}) {
    const tool = yield* Tool.make("npm", {
      executable: options.executable,
      mapCommand: options.mapCommand,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolveEnv = (input: Common) => {
      if (options.env === undefined && input.env === undefined) {
        return { env: undefined, extendEnv: input.extendEnv ?? options.extendEnv };
      }
      return {
        env: { ...options.env, ...input.env },
        extendEnv: input.extendEnv ?? options.extendEnv,
      };
    };
    const registryArgs = Effect.fnUntraced(function*(registry: string | undefined) {
      if (registry === undefined) return [];
      yield* tool.decode(NpmRegistryUrl)(registry);
      return ["--registry", registry];
    });
    const makeCommand = (args: ReadonlyArray<CommandLine.Word>, input: Common, cwd?: string) => {
      const { env, extendEnv } = resolveEnv(input);
      return ChildProcess.make(tool.executable, args, { cwd, env, extendEnv, stdin: "ignore" });
    };
    return {
      /** Packs only the selected directory, without lifecycle scripts, and returns its decoded tarball report. */
      pack: Effect.fn("Npm.pack")(function*(input: PackInput, hooks?: Tool.CallHooks) {
        const base = input.cwd ?? ".";
        const directory = path.resolve(base, input.directory);
        const outdir = path.resolve(base, input.outdir);
        yield* fs.makeDirectory(outdir, { recursive: true });
        const report = yield* tool.run(
          makeCommand(
            [
              "pack",
              directory,
              ...(input.extraArgs ?? []),
              "--json",
              "--ignore-scripts",
              "--workspaces=false",
              "--pack-destination",
              outdir,
            ],
            input,
            directory,
          ),
          tool.text({ maxBytes: "4 MiB" }),
          hooks,
        );
        const [packed] = yield* tool.decode(PackReport)(report);
        return NpmPacked.make({
          name: packed.name,
          version: packed.version,
          filename: packed.filename,
          path: path.join(outdir, packed.filename),
          size: packed.size,
          integrity: packed.integrity,
        });
      }),
      /** Looks up the published tarball's `dist.integrity` SRI. Returns `None` on `E404`; other registry errors fail. */
      viewIntegrity: Effect.fn("Npm.viewIntegrity")(function*(input: ViewIntegrityInput, hooks?: Tool.CallHooks) {
        const name = yield* tool.decode(NpmName)(input.name);
        const parsedVersion = SemVer.fromInput(input.version);
        if (Result.isFailure(parsedVersion)) {
          return yield* Tool.ToolError.make({
            tool: tool.name,
            reason: Tool.Output.make({ detail: "Expected a valid semantic version" }),
          });
        }
        const version = SemVer.format(parsedVersion.success);
        const command = makeCommand(
          [
            "view",
            `${name}@${version}`,
            "dist.integrity",
            ...(input.extraArgs ?? []),
            "--json",
            "--fetch-retries=0",
            ...(yield* registryArgs(input.registry)),
          ],
          input,
          input.cwd,
        );
        const output = yield* Ref.make("");
        // npm writes its JSON E404 payload to stdout before exiting 1.
        const sink = tool.text({ maxBytes: "1 MiB" }).pipe(
          Sink.mapEffect((text) => Ref.set(output, text).pipe(Effect.as(text))),
        );
        const result = yield* tool.run(command, sink, hooks).pipe(Effect.result);
        if (result._tag === "Success") {
          return Option.some(yield* tool.decode(Schema.fromJsonString(Digest.SriIntegrity))(result.success));
        }
        if (result.failure.reason._tag === "Exit" && result.failure.reason.code === 1) {
          const missing = yield* tool.decode(MissingReport)(yield* Ref.get(output)).pipe(Effect.option);
          if (Option.isSome(missing)) return Option.none<Digest.SriIntegrity>();
        }
        return yield* result.failure;
      }),
      /** Publishes a retained tarball once. Observation and retries belong to the caller. */
      publish: Effect.fn("Npm.publish")(function*(input: PublishInput, hooks?: Tool.CallHooks) {
        if (input.tag !== undefined) yield* tool.decode(DistTag)(input.tag);
        const tarball = path.resolve(input.cwd ?? ".", input.tarball);
        const args: Array<CommandLine.Word> = [
          "publish",
          tarball,
          ...(input.extraArgs ?? []),
          "--json",
          "--ignore-scripts",
          "--fetch-retries=0",
          `--provenance=${input.provenance === true}`,
          ...(input.access === undefined ? [] : ["--access", input.access]),
          ...(input.tag === undefined ? [] : ["--tag", input.tag]),
          ...(input.otp === undefined ? [] : ["--otp", input.otp]),
          ...(yield* registryArgs(input.registry)),
        ];
        yield* tool.run(makeCommand(args, input, input.cwd), Sink.drain, hooks);
      }),
    };
  }),
}) {
  static readonly layer = (options?: Options) => Layer.effect(this, this.make(options));
  static readonly layerConfig = (options: Config.Wrap<Options>) =>
    Layer.effect(this, Effect.flatMap(C.unwrap(options), (values) => this.make(values)));
}
