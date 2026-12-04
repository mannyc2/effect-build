import * as Artifacts from "alchemy/Artifacts";
import type { MemoOptions } from "alchemy/Command/Memo";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { initialCwd } from "alchemy/Util/Node";
import { Effect, FileSystem, Path } from "effect";
import type { Duration } from "effect";
import { Nfpm } from "effect-build-nfpm";
import type * as NfpmModule from "effect-build-nfpm/Nfpm";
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

const nfpmPackageType = "EffectBuild.NfpmPackage";

export interface NfpmPackageProps {
  readonly config: string;
  readonly format: NfpmModule.Format;
  readonly outfile: string;
  readonly cwd?: string | undefined;
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly memo?: MemoOptions | boolean | undefined;
}

export interface NfpmPackageAttrs extends BuildArtifactAttrs {
  readonly format: NfpmModule.Format;
}

export interface NfpmPackage
  extends Resource<"EffectBuild.NfpmPackage", NfpmPackageProps, NfpmPackageAttrs, never, Providers, never>
{}

/** Alchemy resource that produces system and MSIX packages via `effect-build-nfpm`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Alchemy Resource constructors follow Alchemy's (id, props) call signature.
export const NfpmPackage = declarable<NfpmPackage>()(Resource<NfpmPackage>(nfpmPackageType));

export const NfpmPackageProvider = (options?: NfpmModule.Options) =>
  Provider.effect(
    NfpmPackage,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const getNfpm = yield* lazyTool({ resource: nfpmPackageType, make: Nfpm.make(options) });

      const fingerprint = (props: NfpmPackageProps) => ({
        config: props.config,
        format: props.format,
        outfile: props.outfile,
        extraArgs: props.extraArgs,
        env: envForHash(props.env),
        extendEnv: props.extendEnv,
      });

      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn("EffectBuild.NfpmPackage.diff")(function*({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          if (news.memo === false || output.hash.input === undefined) return { action: "update" as const };
          if (havePropsChanged(olds, news)) return { action: "update" as const };
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const inputHash = yield* computeInputHash({
            resource: nfpmPackageType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          if (inputHash !== output.hash.input) return { action: "update" as const };
          const filePath = path.resolve(initialCwd, output.path);
          const exists = yield* fs.exists(filePath).pipe(
            Effect.mapError(toProviderError({ resource: nfpmPackageType, step: "diff" })),
          );
          if (!exists) return { action: "update" as const };
          const inspected = yield* inspectFileArtifact({ resource: nfpmPackageType, filePath, inputHash });
          return { action: inspected.hash.output === output.hash.output ? ("noop" as const) : ("update" as const) };
        }),
        reconcile: Effect.fn("EffectBuild.NfpmPackage.reconcile")(function*({ news, session }) {
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const filePath = yield* Effect.gen(function*() {
            const nfpm = yield* getNfpm;
            return yield* nfpm.package(
              {
                config: news.config,
                format: news.format,
                outfile: news.outfile,
                cwd,
                env: news.env,
                extendEnv: news.extendEnv,
                extraArgs: news.extraArgs,
                atomic: true,
              },
              sessionHooks({ session, timeout: news.timeout }),
            ).pipe(Effect.mapError(toProviderError({ resource: nfpmPackageType, step: "package" })));
          }).pipe(Artifacts.cached("build"));
          const inputHash = yield* computeInputHash({
            resource: nfpmPackageType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          const artifact = yield* inspectFileArtifact({ resource: nfpmPackageType, filePath, inputHash });
          return { ...artifact, format: news.format };
        }),
        delete: Effect.fn("EffectBuild.NfpmPackage.delete")(function*({ output }) {
          yield* removeOutputPath({ resource: nfpmPackageType, relativePath: output.path });
        }),
      };
    }),
  );
