import * as Artifacts from "alchemy/Artifacts";
import type { MemoOptions } from "alchemy/Command/Memo";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { initialCwd } from "alchemy/Util/Node";
import { Effect, FileSystem, Path } from "effect";
import type { Duration } from "effect";
import { NodeSea } from "effect-build-node-sea";
import type * as NodeSeaModule from "effect-build-node-sea/NodeSea";
import { declarable } from "./Collection.js";
import type { Providers } from "./Collection.js";
import { toProviderError } from "./Errors.js";
import {
  computeInputHash,
  inspectFileArtifact,
  lazyTool,
  removeOutputPath,
  resolveCwd,
  sessionHooks,
} from "./internal/Shared.js";
import type { BuildArtifactAttrs } from "./internal/Shared.js";

const nodeSeaBinaryType = "EffectBuild.NodeSeaBinary";

export interface NodeSeaBinaryProps {
  readonly main: string;
  readonly mainFormat?: "commonjs" | "module" | undefined;
  readonly outfile: string;
  readonly assets?: Readonly<Record<string, string>> | undefined;
  readonly cwd?: string | undefined;
  readonly disableExperimentalSEAWarning?: boolean | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly memo?: MemoOptions | boolean | undefined;
}

export interface NodeSeaBinary
  extends Resource<"EffectBuild.NodeSeaBinary", NodeSeaBinaryProps, BuildArtifactAttrs, never, Providers, never>
{}

/** Alchemy resource that assembles a Node Single Executable Application with `effect-build-node-sea`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Alchemy Resource constructors follow Alchemy's (id, props) call signature.
export const NodeSeaBinary = declarable<NodeSeaBinary>()(Resource<NodeSeaBinary>(nodeSeaBinaryType));

export const NodeSeaBinaryProvider = (options?: NodeSeaModule.Options) =>
  Provider.effect(
    NodeSeaBinary,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const getSea = yield* lazyTool({ resource: nodeSeaBinaryType, make: NodeSea.make(options) });

      const fingerprint = (props: NodeSeaBinaryProps) => ({
        main: props.main,
        mainFormat: props.mainFormat,
        outfile: props.outfile,
        assets: props.assets,
        disableExperimentalSEAWarning: props.disableExperimentalSEAWarning,
      });

      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn("EffectBuild.NodeSeaBinary.diff")(function*({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          if (news.memo === false || output.hash.input === undefined) return { action: "update" as const };
          if (havePropsChanged(olds, news)) return { action: "update" as const };
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const inputHash = yield* computeInputHash({
            resource: nodeSeaBinaryType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          if (inputHash !== output.hash.input) return { action: "update" as const };
          const filePath = path.resolve(initialCwd, output.path);
          const exists = yield* fs.exists(filePath).pipe(
            Effect.mapError(toProviderError({ resource: nodeSeaBinaryType, step: "diff" })),
          );
          if (!exists) return { action: "update" as const };
          const inspected = yield* inspectFileArtifact({ resource: nodeSeaBinaryType, filePath, inputHash });
          return { action: inspected.hash.output === output.hash.output ? ("noop" as const) : ("update" as const) };
        }),
        reconcile: Effect.fn("EffectBuild.NodeSeaBinary.reconcile")(function*({ news, session }) {
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const filePath = yield* Effect.gen(function*() {
            const sea = yield* getSea;
            return yield* sea.assemble(
              {
                main: news.main,
                mainFormat: news.mainFormat,
                outfile: news.outfile,
                assets: news.assets,
                cwd,
                disableExperimentalSEAWarning: news.disableExperimentalSEAWarning,
                atomic: true,
              },
              sessionHooks({ session, timeout: news.timeout }),
            ).pipe(Effect.mapError(toProviderError({ resource: nodeSeaBinaryType, step: "assemble" })));
          }).pipe(Artifacts.cached("build"));
          const inputHash = yield* computeInputHash({
            resource: nodeSeaBinaryType,
            cwd,
            memo: news.memo,
            fingerprint: fingerprint(news),
          });
          return yield* inspectFileArtifact({ resource: nodeSeaBinaryType, filePath, inputHash });
        }),
        delete: Effect.fn("EffectBuild.NodeSeaBinary.delete")(function*({ output }) {
          yield* removeOutputPath({ resource: nodeSeaBinaryType, relativePath: output.path });
        }),
      };
    }),
  );
