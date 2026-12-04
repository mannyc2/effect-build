import * as Artifacts from "alchemy/Artifacts";
import type { MemoOptions } from "alchemy/Command/Memo";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { initialCwd } from "alchemy/Util/Node";
import { Effect, FileSystem, Path } from "effect";
import type { Duration } from "effect";
import { Deno } from "effect-build-deno";
import type * as DenoModule from "effect-build-deno/Deno";
import type * as Environment from "effect-build/Environment";
import { declarable } from "./Collection.js";
import type { Providers } from "./Collection.js";
import { toProviderError } from "./Errors.js";
import {
  computeInputHash,
  envForHash,
  inspectFileArtifact,
  lazyTool,
  removeOutputPath,
  resolveCwd,
  sessionHooks,
} from "./internal/Shared.js";
import type { BuildArtifactAttrs } from "./internal/Shared.js";

const denoBinaryType = "EffectBuild.DenoBinary";

export interface DenoBinaryProps {
  readonly entrypoint: string;
  readonly outfile: string;
  readonly target?: DenoModule.Target | undefined;
  readonly allowAll?: boolean | undefined;
  readonly config?: string | false | undefined;
  readonly scriptArgs?: ReadonlyArray<string> | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly memo?: MemoOptions | boolean | undefined;
}

export interface DenoBinaryAttrs extends BuildArtifactAttrs {
  readonly target: DenoModule.Target | undefined;
}

export interface DenoBinary
  extends Resource<"EffectBuild.DenoBinary", DenoBinaryProps, DenoBinaryAttrs, never, Providers, never>
{}

/** Alchemy resource that compiles a native executable with `effect-build-deno`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Alchemy Resource constructors follow Alchemy's (id, props) call signature.
export const DenoBinary = declarable<DenoBinary>()(Resource<DenoBinary>(denoBinaryType));

export const DenoBinaryProvider = (options?: DenoModule.Options) =>
  Provider.effect(
    DenoBinary,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const getDeno = yield* lazyTool({ resource: denoBinaryType, make: Deno.make(options) });

      const fingerprint = (props: DenoBinaryProps) => ({
        entrypoint: props.entrypoint,
        outfile: props.outfile,
        target: props.target,
        allowAll: props.allowAll,
        config: props.config,
        scriptArgs: props.scriptArgs,
        extraArgs: props.extraArgs,
        env: envForHash(props.env),
        extendEnv: props.extendEnv,
      });

      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn("EffectBuild.DenoBinary.diff")(function*({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          if (news.memo === false || output.hash.input === undefined) return { action: "update" as const };
          if (havePropsChanged(olds, news)) return { action: "update" as const };
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const inputHash = yield* computeInputHash({
            resource: denoBinaryType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          if (inputHash !== output.hash.input) return { action: "update" as const };
          const filePath = path.resolve(initialCwd, output.path);
          const exists = yield* fs.exists(filePath).pipe(
            Effect.mapError(toProviderError({ resource: denoBinaryType, step: "diff" })),
          );
          if (!exists) return { action: "update" as const };
          const inspected = yield* inspectFileArtifact({ resource: denoBinaryType, filePath, inputHash });
          return { action: inspected.hash.output === output.hash.output ? ("noop" as const) : ("update" as const) };
        }),
        reconcile: Effect.fn("EffectBuild.DenoBinary.reconcile")(function*({ news, session }) {
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const filePath = yield* Effect.gen(function*() {
            const deno = yield* getDeno;
            return yield* deno.compile(
              {
                entrypoint: news.entrypoint,
                outfile: news.outfile,
                target: news.target,
                allowAll: news.allowAll,
                config: news.config,
                scriptArgs: news.scriptArgs,
                extraArgs: news.extraArgs,
                cwd,
                env: news.env,
                extendEnv: news.extendEnv,
                atomic: true,
              },
              sessionHooks({ session, timeout: news.timeout }),
            ).pipe(Effect.mapError(toProviderError({ resource: denoBinaryType, step: "compile" })));
          }).pipe(Artifacts.cached("build"));
          const inputHash = yield* computeInputHash({
            resource: denoBinaryType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          const artifact = yield* inspectFileArtifact({ resource: denoBinaryType, filePath, inputHash });
          return { ...artifact, target: news.target };
        }),
        delete: Effect.fn("EffectBuild.DenoBinary.delete")(function*({ output }) {
          yield* removeOutputPath({ resource: denoBinaryType, relativePath: output.path });
        }),
      };
    }),
  );
