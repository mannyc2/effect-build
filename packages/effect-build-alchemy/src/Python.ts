import * as Artifacts from "alchemy/Artifacts";
import type { MemoOptions } from "alchemy/Command/Memo";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { initialCwd } from "alchemy/Util/Node";
import { Effect, FileSystem, Path } from "effect";
import type { Duration } from "effect";
import { Python } from "effect-build-python";
import type * as PythonModule from "effect-build-python/Python";
import type * as Environment from "effect-build/Environment";
import { declarable } from "./Collection.js";
import type { Providers } from "./Collection.js";
import { toProviderError } from "./Errors.js";
import {
  computeInputHash,
  envForHash,
  inspectDirectoryArtifact,
  lazyTool,
  removeOutputPath,
  resolveCwd,
  sessionHooks,
} from "./internal/Shared.js";
import type { BuildDirectoryAttrs } from "./internal/Shared.js";

const pythonDistributionsType = "EffectBuild.PythonDistributions";

export interface PythonDistributionsProps {
  readonly project: string;
  readonly outdir: string;
  readonly cwd?: string | undefined;
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly memo?: MemoOptions | boolean | undefined;
}

export interface PythonDistributions
  extends
    Resource<"EffectBuild.PythonDistributions", PythonDistributionsProps, BuildDirectoryAttrs, never, Providers, never>
{}

/** Alchemy resource that builds Python wheels and source distributions via `effect-build-python` (`uv build`). */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Alchemy Resource constructors follow Alchemy's (id, props) call signature.
export const PythonDistributions = declarable<PythonDistributions>()(
  Resource<PythonDistributions>(pythonDistributionsType),
);

export const PythonDistributionsProvider = (options?: PythonModule.Options) =>
  Provider.effect(
    PythonDistributions,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const getPython = yield* lazyTool({ resource: pythonDistributionsType, make: Python.make(options) });

      const fingerprint = (props: PythonDistributionsProps) => ({
        project: props.project,
        outdir: props.outdir,
        extraArgs: props.extraArgs,
        env: envForHash(props.env),
        extendEnv: props.extendEnv,
      });

      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn("EffectBuild.PythonDistributions.diff")(function*({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          if (news.memo === false || output.hash.input === undefined) return { action: "update" as const };
          if (havePropsChanged(olds, news)) return { action: "update" as const };
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const projectDir = path.resolve(cwd, news.project);
          const inputHash = yield* computeInputHash({
            resource: pythonDistributionsType,
            cwd: projectDir,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          if (inputHash !== output.hash.input) return { action: "update" as const };
          const outdir = path.resolve(initialCwd, output.outdir);
          const exists = yield* fs.exists(outdir).pipe(
            Effect.mapError(toProviderError({ resource: pythonDistributionsType, step: "diff" })),
          );
          if (!exists) return { action: "update" as const };
          const inspected = yield* inspectDirectoryArtifact({
            resource: pythonDistributionsType,
            outdir,
            inputHash,
          });
          return { action: inspected.hash.output === output.hash.output ? ("noop" as const) : ("update" as const) };
        }),
        reconcile: Effect.fn("EffectBuild.PythonDistributions.reconcile")(function*({ news, session }) {
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const projectDir = path.resolve(cwd, news.project);
          const outdir = yield* Effect.gen(function*() {
            const python = yield* getPython;
            return yield* python.build(
              {
                project: news.project,
                outdir: news.outdir,
                cwd,
                env: news.env,
                extendEnv: news.extendEnv,
                extraArgs: news.extraArgs,
                atomic: true,
              },
              sessionHooks({ session, timeout: news.timeout }),
            ).pipe(Effect.mapError(toProviderError({ resource: pythonDistributionsType, step: "build" })));
          }).pipe(Artifacts.cached("build"));
          const inputHash = yield* computeInputHash({
            resource: pythonDistributionsType,
            cwd: projectDir,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          return yield* inspectDirectoryArtifact({ resource: pythonDistributionsType, outdir, inputHash });
        }),
        delete: Effect.fn("EffectBuild.PythonDistributions.delete")(function*({ output }) {
          yield* removeOutputPath({ resource: pythonDistributionsType, relativePath: output.outdir });
        }),
      };
    }),
  );
