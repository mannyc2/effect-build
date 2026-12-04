import type { Config, Redacted } from "effect";
import { Config as C, Context, Effect, Layer, Path, Sink } from "effect";
import * as Atomic from "effect-build/Atomic";
import type * as Environment from "effect-build/Environment";
import * as Tool from "effect-build/Tool";
import { ChildProcess } from "effect/process";
import type { CommandLine } from "effect/process";

export interface BuildInput {
  readonly project: string;
  readonly outdir: string;
  readonly cwd?: string | undefined;
  /** `Redacted` values stay redacted in `ChildProcess` and are scrubbed from failure diagnostics and live taps. */
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly atomic?: boolean | undefined;
}

export interface PublishInput {
  readonly files: readonly [string, ...string[]];
  readonly publishUrl?: string | undefined;
  readonly checkUrl?: string | undefined;
  readonly token?: Redacted.Redacted<string> | undefined;
  readonly username?: string | undefined;
  readonly password?: Redacted.Redacted<string> | undefined;
  readonly trustedPublishing?: "automatic" | "always" | "never" | undefined;
  readonly cwd?: string | undefined;
  /** `Redacted` values stay redacted in `ChildProcess` and are scrubbed from failure diagnostics and live taps. */
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
}

export interface Options {
  readonly executable?: string | undefined;
  readonly mapCommand?: Tool.Options["mapCommand"];
}

export class Python extends Context.Service<Python>()("effect-build-python/Python", {
  make: Effect.fn("Python.make")(function*(options: Options = {}) {
    const tool = yield* Tool.make("uv", options);
    const path = yield* Path.Path;
    const platform = yield* Atomic.context;
    return {
      /** uv builds its wheel from the sdist by default. Returns the distribution directory. */
      build: Effect.fn("Python.build")(function*(input: BuildInput, hooks?: Tool.CallHooks) {
        const project = path.resolve(input.cwd ?? ".", input.project);
        const outdir = path.resolve(input.cwd ?? ".", input.outdir);
        const produce = (out: string) =>
          tool.run(
            ChildProcess.make(tool.executable, [
              "build",
              ...(input.extraArgs ?? []),
              project,
              "--out-dir",
              out,
              "--no-create-gitignore",
            ], {
              cwd: project,
              env: input.env === undefined ? undefined : { ...input.env },
              extendEnv: input.extendEnv,
              stdin: "ignore",
            }),
            Sink.drain,
            hooks,
          );
        if (input.atomic === true) return yield* Atomic.directory(outdir, produce);
        yield* produce(outdir);
        return outdir;
      }, Effect.provideContext(platform)),
      /** Publishes built Python distributions via `uv publish`, keeping tokens and passwords redacted. */
      publish: Effect.fn("Python.publish")(function*(input: PublishInput, hooks?: Tool.CallHooks) {
        const base = input.cwd ?? ".";
        const args: Array<CommandLine.Word> = [
          "publish",
          ...(input.extraArgs ?? []),
          ...(input.publishUrl === undefined ? [] : ["--publish-url", input.publishUrl]),
          ...(input.checkUrl === undefined ? [] : ["--check-url", input.checkUrl]),
          ...(input.trustedPublishing === undefined ? [] : ["--trusted-publishing", input.trustedPublishing]),
          ...(input.username === undefined ? [] : ["--username", input.username]),
          ...(input.password === undefined ? [] : ["--password", input.password]),
          ...input.files.map((file) => path.resolve(base, file)),
        ];
        const env = input.env === undefined ? undefined : { ...input.env };
        const withToken = input.token === undefined ? env : { ...env, UV_PUBLISH_TOKEN: input.token };
        yield* tool.run(
          ChildProcess.make(tool.executable, args, {
            cwd: input.cwd,
            env: withToken,
            extendEnv: input.token !== undefined && env === undefined ? true : input.extendEnv,
            stdin: "ignore",
          }),
          Sink.drain,
          hooks,
        );
      }),
    };
  }),
}) {
  static readonly layer = (options?: Options) => Layer.effect(this, this.make(options));
  static readonly layerConfig = (options: Config.Wrap<Options>) =>
    Layer.effect(this, Effect.flatMap(C.unwrap(options), (values) => this.make(values)));
}
