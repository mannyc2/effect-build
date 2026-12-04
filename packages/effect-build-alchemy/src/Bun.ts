import * as Artifacts from "alchemy/Artifacts";
import type { MemoOptions } from "alchemy/Command/Memo";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { initialCwd } from "alchemy/Util/Node";
import { Effect, FileSystem, Path } from "effect";
import type { Duration } from "effect";
import { Bun } from "effect-build-bun";
import type * as BunModule from "effect-build-bun/Bun";
import type * as Environment from "effect-build/Environment";
import { declarable } from "./Collection.js";
import type { Providers } from "./Collection.js";
import { toProviderError } from "./Errors.js";
import {
  computeInputHash,
  envForHash,
  inspectDirectoryArtifact,
  inspectFileArtifact,
  lazyTool,
  removeOutputPath,
  resolveCwd,
  sessionHooks,
} from "./internal/Shared.js";
import type { BuildArtifactAttrs, BuildDirectoryAttrs } from "./internal/Shared.js";

const bunBinaryType = "EffectBuild.BunBinary";
const bunBundleType = "EffectBuild.BunBundle";

export interface BunBinaryProps {
  readonly entrypoints: readonly [string, ...string[]];
  /** Bun's native target spelling, for example `bun-linux-x64` or `bun-darwin-arm64`. */
  readonly target: string;
  readonly outfile: string;
  readonly cwd?: string | undefined;
  readonly minify?: boolean | undefined;
  readonly external?: ReadonlyArray<string> | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly timeout?: Duration.Input | undefined;
  /** Content-hash memoization via `alchemy/Command/Memo`. Default `true`. */
  readonly memo?: MemoOptions | boolean | undefined;
}

export interface BunBinaryAttrs extends BuildArtifactAttrs {
  readonly target: string;
}

export interface BunBinary
  extends Resource<"EffectBuild.BunBinary", BunBinaryProps, BunBinaryAttrs, never, Providers, never>
{}

/** Alchemy resource that compiles a standalone native executable with `effect-build-bun`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Alchemy Resource constructors follow Alchemy's (id, props) call signature.
export const BunBinary = declarable<BunBinary>()(Resource<BunBinary>(bunBinaryType));

export const BunBinaryProvider = (options?: BunModule.Options) =>
  Provider.effect(
    BunBinary,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const getBun = yield* lazyTool({ resource: bunBinaryType, make: Bun.make(options) });

      const fingerprint = (props: BunBinaryProps) => ({
        entrypoints: props.entrypoints,
        target: props.target,
        outfile: props.outfile,
        minify: props.minify,
        external: props.external,
        extraArgs: props.extraArgs,
        env: envForHash(props.env),
        extendEnv: props.extendEnv,
      });

      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn("EffectBuild.BunBinary.diff")(function*({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          if (news.memo === false || output.hash.input === undefined) return { action: "update" as const };
          if (havePropsChanged(olds, news)) return { action: "update" as const };
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const inputHash = yield* computeInputHash({
            resource: bunBinaryType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          if (inputHash !== output.hash.input) return { action: "update" as const };
          const filePath = path.resolve(initialCwd, output.path);
          const exists = yield* fs.exists(filePath).pipe(
            Effect.mapError(toProviderError({ resource: bunBinaryType, step: "diff" })),
          );
          if (!exists) return { action: "update" as const };
          const inspected = yield* inspectFileArtifact({ resource: bunBinaryType, filePath, inputHash });
          return { action: inspected.hash.output === output.hash.output ? ("noop" as const) : ("update" as const) };
        }),
        reconcile: Effect.fn("EffectBuild.BunBinary.reconcile")(function*({ news, session }) {
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const filePath = yield* Effect.gen(function*() {
            const bun = yield* getBun;
            return yield* bun.compile(
              {
                entrypoints: [...news.entrypoints],
                outfile: news.outfile,
                target: news.target,
                cwd,
                ...(news.minify === undefined ? {} : { minify: news.minify }),
                ...(news.external === undefined ? {} : { external: [...news.external] }),
                ...(news.extraArgs === undefined ? {} : { extraArgs: [...news.extraArgs] }),
                ...(news.env === undefined ? {} : { env: { ...news.env } }),
                ...(news.extendEnv === undefined ? {} : { extendEnv: news.extendEnv }),
                atomic: true,
              },
              sessionHooks({ session, timeout: news.timeout }),
            ).pipe(Effect.mapError(toProviderError({ resource: bunBinaryType, step: "compile" })));
          }).pipe(Artifacts.cached("build"));
          const inputHash = yield* computeInputHash({
            resource: bunBinaryType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          const artifact = yield* inspectFileArtifact({ resource: bunBinaryType, filePath, inputHash });
          return { ...artifact, target: news.target };
        }),
        delete: Effect.fn("EffectBuild.BunBinary.delete")(function*({ output }) {
          yield* removeOutputPath({ resource: bunBinaryType, relativePath: output.path });
        }),
      };
    }),
  );

export interface BunBundleProps {
  readonly entrypoints: readonly [string, ...string[]];
  readonly outdir: string;
  readonly target: "bun" | "node" | "browser";
  readonly cwd?: string | undefined;
  readonly minify?: boolean | undefined;
  readonly external?: ReadonlyArray<string> | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly timeout?: Duration.Input | undefined;
  /** Content-hash memoization via `alchemy/Command/Memo`. Default `true`. */
  readonly memo?: MemoOptions | boolean | undefined;
}

export interface BunBundle
  extends Resource<"EffectBuild.BunBundle", BunBundleProps, BuildDirectoryAttrs, never, Providers, never>
{}

/** Alchemy resource that produces a Bun bundle directory with `effect-build-bun`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Alchemy Resource constructors follow Alchemy's (id, props) call signature.
export const BunBundle = declarable<BunBundle>()(Resource<BunBundle>(bunBundleType));

export const BunBundleProvider = (options?: BunModule.Options) =>
  Provider.effect(
    BunBundle,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const getBun = yield* lazyTool({ resource: bunBundleType, make: Bun.make(options) });

      const fingerprint = (props: BunBundleProps) => ({
        entrypoints: props.entrypoints,
        outdir: props.outdir,
        target: props.target,
        minify: props.minify,
        external: props.external,
        extraArgs: props.extraArgs,
        env: envForHash(props.env),
        extendEnv: props.extendEnv,
      });

      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn("EffectBuild.BunBundle.diff")(function*({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          if (news.memo === false || output.hash.input === undefined) return { action: "update" as const };
          if (havePropsChanged(olds, news)) return { action: "update" as const };
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const inputHash = yield* computeInputHash({
            resource: bunBundleType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          if (inputHash !== output.hash.input) return { action: "update" as const };
          const outdir = path.resolve(initialCwd, output.outdir);
          const exists = yield* fs.exists(outdir).pipe(
            Effect.mapError(toProviderError({ resource: bunBundleType, step: "diff" })),
          );
          if (!exists) return { action: "update" as const };
          const inspected = yield* inspectDirectoryArtifact({ resource: bunBundleType, outdir, inputHash });
          return { action: inspected.hash.output === output.hash.output ? ("noop" as const) : ("update" as const) };
        }),
        reconcile: Effect.fn("EffectBuild.BunBundle.reconcile")(function*({ news, session }) {
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const outdir = yield* Effect.gen(function*() {
            const bun = yield* getBun;
            return yield* bun.build(
              {
                entrypoints: [...news.entrypoints],
                outdir: news.outdir,
                target: news.target,
                cwd,
                ...(news.minify === undefined ? {} : { minify: news.minify }),
                ...(news.external === undefined ? {} : { external: [...news.external] }),
                ...(news.extraArgs === undefined ? {} : { extraArgs: [...news.extraArgs] }),
                ...(news.env === undefined ? {} : { env: { ...news.env } }),
                ...(news.extendEnv === undefined ? {} : { extendEnv: news.extendEnv }),
                atomic: true,
              },
              sessionHooks({ session, timeout: news.timeout }),
            ).pipe(Effect.mapError(toProviderError({ resource: bunBundleType, step: "build" })));
          }).pipe(Artifacts.cached("build"));
          const inputHash = yield* computeInputHash({
            resource: bunBundleType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          return yield* inspectDirectoryArtifact({ resource: bunBundleType, outdir, inputHash });
        }),
        delete: Effect.fn("EffectBuild.BunBundle.delete")(function*({ output }) {
          yield* removeOutputPath({ resource: bunBundleType, relativePath: output.outdir });
        }),
      };
    }),
  );
