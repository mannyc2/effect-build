import * as Artifacts from "alchemy/Artifacts";
import type { MemoOptions } from "alchemy/Command/Memo";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { initialCwd } from "alchemy/Util/Node";
import { Effect, FileSystem, Path } from "effect";
import type { Duration } from "effect";
import { Sbom } from "effect-build-sbom";
import type * as SbomModule from "effect-build-sbom/Sbom";
import * as Digest from "effect-build/Digest";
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

const sbomDocumentType = "EffectBuild.SbomDocument";

export interface SbomDocumentProps {
  /** Native Syft source, for example `dir:.` or `file:dist/app.tgz`. */
  readonly source: string;
  readonly format: SbomModule.Format;
  readonly outfile: string;
  readonly cwd?: string | undefined;
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly memo?: MemoOptions | boolean | undefined;
}

export interface SbomDocumentAttrs extends BuildArtifactAttrs {
  readonly format: SbomModule.Format;
}

export interface SbomDocument
  extends Resource<"EffectBuild.SbomDocument", SbomDocumentProps, SbomDocumentAttrs, never, Providers, never>
{}

/** Alchemy resource that generates an SPDX, CycloneDX, or Syft JSON SBOM via `effect-build-sbom`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Alchemy Resource constructors follow Alchemy's (id, props) call signature.
export const SbomDocument = declarable<SbomDocument>()(Resource<SbomDocument>(sbomDocumentType));

export const SbomDocumentProvider = (options?: SbomModule.Options) =>
  Provider.effect(
    SbomDocument,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const getSbom = yield* lazyTool({ resource: sbomDocumentType, make: Sbom.make(options) });

      const fingerprint = Effect.fn("EffectBuild.SbomDocument.fingerprint")(
        function*(props: SbomDocumentProps, cwd: string) {
          let sourceFileSha256: string | undefined;
          if (props.source.startsWith("file:")) {
            const target = path.resolve(cwd, props.source.slice("file:".length));
            if (yield* fs.exists(target)) {
              sourceFileSha256 = yield* Digest.sha256(target);
            }
          }
          return {
            source: props.source,
            sourceFileSha256,
            format: props.format,
            outfile: props.outfile,
            extraArgs: props.extraArgs,
            env: envForHash(props.env),
            extendEnv: props.extendEnv,
          };
        },
        Effect.mapError(toProviderError({ resource: sbomDocumentType, step: "hash" })),
      );

      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn("EffectBuild.SbomDocument.diff")(function*({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          if (news.memo === false || output.hash.input === undefined) return { action: "update" as const };
          if (havePropsChanged(olds, news)) return { action: "update" as const };
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const inputHash = yield* computeInputHash({
            resource: sbomDocumentType,
            cwd,
            memo: news.memo,
            fingerprint: yield* fingerprint(news, cwd),
          });
          if (inputHash !== output.hash.input) return { action: "update" as const };
          const filePath = path.resolve(initialCwd, output.path);
          const exists = yield* fs.exists(filePath).pipe(
            Effect.mapError(toProviderError({ resource: sbomDocumentType, step: "diff" })),
          );
          if (!exists) return { action: "update" as const };
          const inspected = yield* inspectFileArtifact({ resource: sbomDocumentType, filePath, inputHash });
          return { action: inspected.hash.output === output.hash.output ? ("noop" as const) : ("update" as const) };
        }),
        reconcile: Effect.fn("EffectBuild.SbomDocument.reconcile")(function*({ news, session }) {
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const filePath = yield* Effect.gen(function*() {
            const sbom = yield* getSbom;
            return yield* sbom.generate(
              {
                source: news.source,
                format: news.format,
                outfile: news.outfile,
                cwd,
                env: news.env,
                extendEnv: news.extendEnv,
                extraArgs: news.extraArgs,
                atomic: true,
              },
              sessionHooks({ session, timeout: news.timeout }),
            ).pipe(Effect.mapError(toProviderError({ resource: sbomDocumentType, step: "generate" })));
          }).pipe(Artifacts.cached("build"));
          const inputHash = yield* computeInputHash({
            resource: sbomDocumentType,
            cwd,
            memo: news.memo,
            fingerprint: yield* fingerprint(news, cwd),
          });
          const artifact = yield* inspectFileArtifact({ resource: sbomDocumentType, filePath, inputHash });
          return { ...artifact, format: news.format };
        }),
        delete: Effect.fn("EffectBuild.SbomDocument.delete")(function*({ output }) {
          yield* removeOutputPath({ resource: sbomDocumentType, relativePath: output.path });
        }),
      };
    }),
  );
