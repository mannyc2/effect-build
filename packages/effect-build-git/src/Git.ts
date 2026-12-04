import type { Config, Redacted } from "effect";
import { Config as C, Context, Effect, Layer, Option, Path, Schema, Sink } from "effect";
import type * as Environment from "effect-build/Environment";
import * as Tool from "effect-build/Tool";
import { ChildProcess } from "effect/process";
import type { CommandLine } from "effect/process";

/** Full SHA-1 (40 hex) or SHA-256 (64 hex) Git object hash. */
export const CommitSha = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[0-9a-f]{40,64}$/u)),
  Schema.brand("CommitSha"),
);
export type CommitSha = typeof CommitSha.Type;

export class GitInspection extends Schema.Class<GitInspection>("Git.Inspection")({
  root: Schema.NonEmptyString,
  commit: CommitSha,
  branch: Schema.OptionFromUndefinedOr(Schema.NonEmptyString),
  tags: Schema.Array(Schema.NonEmptyString),
  dirty: Schema.Boolean,
  remoteUrl: Schema.OptionFromUndefinedOr(Schema.NonEmptyString),
}) {}

interface Common {
  /** `Redacted` values stay redacted in `ChildProcess` and are scrubbed from failure diagnostics and live taps. */
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
}

export interface InspectInput extends Common {
  readonly directory: string;
  /** Remote name whose URL to read when present. Defaults to `"origin"`. */
  readonly remote?: string | undefined;
}

export interface CloneInput extends Common {
  readonly url: string | Redacted.Redacted<string>;
  readonly directory: string;
  readonly cwd?: string | undefined;
  readonly branch?: string | undefined;
  readonly depth?: number | undefined;
  readonly bare?: boolean | undefined;
}

export interface FetchInput extends Common {
  readonly directory: string;
  readonly remote?: string | undefined;
  readonly refspecs?: ReadonlyArray<string> | undefined;
  readonly tags?: boolean | undefined;
  readonly prune?: boolean | undefined;
  readonly depth?: number | undefined;
}

export interface CommitInput extends Common {
  readonly directory: string;
  readonly message: string;
  /** Paths to stage via `git add --` before committing. Omit to commit already-staged changes. */
  readonly paths?: ReadonlyArray<string> | undefined;
  readonly allowEmpty?: boolean | undefined;
  readonly authorName?: string | undefined;
  readonly authorEmail?: string | undefined;
}

export interface PushInput extends Common {
  readonly directory: string;
  readonly remote?: string | undefined;
  readonly refspecs?: ReadonlyArray<string> | undefined;
  readonly tags?: boolean | undefined;
  readonly forceWithLease?: boolean | undefined;
  readonly atomic?: boolean | undefined;
}

export interface TagInput extends Common {
  readonly directory: string;
  readonly name: string;
  readonly target?: string | undefined;
  /** When set, creates an annotated tag (`-a -m`); otherwise creates a lightweight tag. */
  readonly message?: string | undefined;
  readonly force?: boolean | undefined;
  readonly authorName?: string | undefined;
  readonly authorEmail?: string | undefined;
}

const identityArgs = (input: {
  readonly authorName?: string | undefined;
  readonly authorEmail?: string | undefined;
}): ReadonlyArray<string> => [
  ...(input.authorName === undefined ? [] : ["-c", `user.name=${input.authorName}`]),
  ...(input.authorEmail === undefined ? [] : ["-c", `user.email=${input.authorEmail}`]),
];

export interface Options {
  readonly executable?: string | undefined;
  readonly mapCommand?: Tool.Options["mapCommand"];
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
}

const nonEmptyLines = (text: string): Array<string> => text.trim().split(/\r?\n/u).filter((line) => line !== "");

export class Git extends Context.Service<Git>()("effect-build-git/Git", {
  make: Effect.fn("Git.make")(function*(options: Options = {}) {
    const tool = yield* Tool.make("git", {
      executable: options.executable,
      mapCommand: options.mapCommand,
    });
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
    const readText = (
      cwd: string | undefined,
      args: ReadonlyArray<CommandLine.Word>,
      input: Common,
      hooks?: Tool.CallHooks,
      exitCodes?: ReadonlyArray<number>,
    ) => {
      const { env, extendEnv } = resolveEnv(input);
      return tool.run(
        ChildProcess.make(tool.executable, args, { cwd, env, extendEnv, stdin: "ignore" }),
        tool.text({ maxBytes: "512 KiB" }),
        exitCodes === undefined ? hooks : { ...hooks, exitCodes },
      );
    };
    const runDrain = (
      cwd: string | undefined,
      args: ReadonlyArray<CommandLine.Word>,
      input: Common,
      hooks?: Tool.CallHooks,
    ) => {
      const { env, extendEnv } = resolveEnv(input);
      return tool.run(
        ChildProcess.make(tool.executable, args, { cwd, env, extendEnv, stdin: "ignore" }),
        Sink.drain,
        hooks,
      );
    };
    return {
      /** Reads repository root, HEAD commit, current branch, tags on HEAD, dirty status, and remote URL. */
      inspect: Effect.fn("Git.inspect")(function*(input: InspectInput, hooks?: Tool.CallHooks) {
        const directory = path.resolve(input.directory);
        const root = yield* tool.decode(Schema.NonEmptyString)(
          (yield* readText(directory, ["rev-parse", "--show-toplevel"], input, hooks)).trim(),
        );
        const commit = yield* tool.decode(CommitSha)(
          (yield* readText(root, ["rev-parse", "--verify", "HEAD"], input, hooks)).trim(),
        );
        const branchOutput = (
          yield* readText(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], input, hooks, [0, 1])
        ).trim();
        const branch = branchOutput === "" ? Option.none<string>() : Option.some(branchOutput);
        const tags = nonEmptyLines(yield* readText(root, ["tag", "--points-at", "HEAD"], input, hooks));
        const status = yield* readText(root, ["status", "--porcelain"], input, hooks);
        const dirty = status.trim().length > 0;
        const remotes = nonEmptyLines(yield* readText(root, ["remote"], input, hooks));
        const selected = input.remote ?? "origin";
        const remoteUrl = remotes.includes(selected)
          ? Option.some((yield* readText(root, ["remote", "get-url", selected], input, hooks)).trim())
          : Option.none<string>();
        return GitInspection.make({ root, commit, branch, tags, dirty, remoteUrl });
      }),
      /** Clones a repository into the resolved destination directory. */
      clone: Effect.fn("Git.clone")(function*(input: CloneInput, hooks?: Tool.CallHooks) {
        const destination = path.resolve(input.cwd ?? ".", input.directory);
        const args: Array<CommandLine.Word> = [
          "clone",
          ...(input.extraArgs ?? []),
          ...(input.bare === true ? ["--bare"] : []),
          ...(input.branch === undefined ? [] : ["--branch", input.branch]),
          ...(input.depth === undefined ? [] : ["--depth", String(input.depth)]),
          "--",
          input.url,
          destination,
        ];
        yield* runDrain(input.cwd, args, input, hooks);
        return destination;
      }),
      /** Fetches refs from a remote. */
      fetch: Effect.fn("Git.fetch")(function*(input: FetchInput, hooks?: Tool.CallHooks) {
        const directory = path.resolve(input.directory);
        const args: Array<CommandLine.Word> = [
          "fetch",
          ...(input.extraArgs ?? []),
          ...(input.tags === true ? ["--tags"] : []),
          ...(input.prune === true ? ["--prune"] : []),
          ...(input.depth === undefined ? [] : ["--depth", String(input.depth)]),
          ...(input.remote === undefined ? [] : [input.remote]),
          ...(input.refspecs ?? []),
        ];
        yield* runDrain(directory, args, input, hooks);
      }),
      /** Optionally stages `paths`, commits with `message`, and returns the resulting HEAD `CommitSha`. */
      commit: Effect.fn("Git.commit")(function*(input: CommitInput, hooks?: Tool.CallHooks) {
        const directory = path.resolve(input.directory);
        if (input.paths !== undefined && input.paths.length > 0) {
          yield* runDrain(directory, ["add", "--", ...input.paths], input, hooks);
        }
        const args: Array<CommandLine.Word> = [
          ...identityArgs(input),
          "commit",
          ...(input.extraArgs ?? []),
          ...(input.allowEmpty === true ? ["--allow-empty"] : []),
          "-m",
          input.message,
        ];
        yield* runDrain(directory, args, input, hooks);
        return yield* tool.decode(CommitSha)(
          (yield* readText(directory, ["rev-parse", "--verify", "HEAD"], input, hooks)).trim(),
        );
      }),
      /** Pushes refs to a remote. */
      push: Effect.fn("Git.push")(function*(input: PushInput, hooks?: Tool.CallHooks) {
        const directory = path.resolve(input.directory);
        const args: Array<CommandLine.Word> = [
          "push",
          ...(input.extraArgs ?? []),
          ...(input.tags === true ? ["--tags"] : []),
          ...(input.forceWithLease === true ? ["--force-with-lease"] : []),
          ...(input.atomic === true ? ["--atomic"] : []),
          ...(input.remote === undefined ? [] : [input.remote]),
          ...(input.refspecs ?? []),
        ];
        yield* runDrain(directory, args, input, hooks);
      }),
      /** Creates a lightweight or annotated tag. */
      tag: Effect.fn("Git.tag")(function*(input: TagInput, hooks?: Tool.CallHooks) {
        const directory = path.resolve(input.directory);
        const args: Array<CommandLine.Word> = [
          ...identityArgs(input),
          "tag",
          ...(input.extraArgs ?? []),
          ...(input.force === true ? ["--force"] : []),
          ...(input.message === undefined ? [] : ["-a", "-m", input.message]),
          input.name,
          ...(input.target === undefined ? [] : [input.target]),
        ];
        yield* runDrain(directory, args, input, hooks);
      }),
    };
  }),
}) {
  static readonly layer = (options?: Options) => Layer.effect(this, this.make(options));
  static readonly layerConfig = (options: Config.Wrap<Options>) =>
    Layer.effect(this, Effect.flatMap(C.unwrap(options), (values) => this.make(values)));
}
