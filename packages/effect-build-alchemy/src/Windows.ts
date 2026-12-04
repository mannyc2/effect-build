import * as Artifacts from "alchemy/Artifacts";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { sha256Object } from "alchemy/Util/sha256";
import { Effect, FileSystem, Path } from "effect";
import type { Duration } from "effect";
import { SignTool } from "effect-build-windows";
import type * as SignToolModule from "effect-build-windows/SignTool";
import * as Atomic from "effect-build/Atomic";
import * as Digest from "effect-build/Digest";
import type * as Environment from "effect-build/Environment";
import { declarable } from "./Collection.js";
import type { Providers } from "./Collection.js";
import { toProviderError } from "./Errors.js";
import {
  envForHash,
  inspectFileArtifact,
  lazyTool,
  removeOutputPath,
  resolveCwd,
  sessionHooks,
} from "./internal/Shared.js";
import type { BuildArtifactAttrs } from "./internal/Shared.js";

const windowsSignedType = "EffectBuild.WindowsSigned";

export interface WindowsSignedProps {
  /** Source executable or MSIX file to sign (may reference another resource's `path` Output). */
  readonly path: string;
  /**
   * Optional separate destination path. When set, `path` is copied to a sibling staging file, signed, verified,
   * and atomically moved to `outfile` so upstream build resources keep their unsigned bytes intact. When omitted,
   * `path` is signed in place and `delete` leaves it untouched.
   */
  readonly outfile?: string | undefined;
  readonly credential: SignToolModule.Credential;
  readonly timestampUrl?: string | undefined;
  readonly description?: string | undefined;
  readonly verify?: boolean | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly timeout?: Duration.Input | undefined;
  /** When `false`, re-signs on every apply even when bytes and props match. Default `true`. */
  readonly memo?: boolean | undefined;
}

export interface WindowsSigned
  extends Resource<"EffectBuild.WindowsSigned", WindowsSignedProps, BuildArtifactAttrs, never, Providers, never>
{}

/** Alchemy resource that signs (and optionally verifies) a Windows executable or MSIX with `effect-build-windows`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Alchemy Resource constructors follow Alchemy's (id, props) call signature.
export const WindowsSigned = declarable<WindowsSigned>()(Resource<WindowsSigned>(windowsSignedType));

export const WindowsSignedProvider = (options?: SignToolModule.Options) =>
  Provider.effect(
    WindowsSigned,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const getSignTool = yield* lazyTool({ resource: windowsSignedType, make: SignTool.make(options) });

      const propFingerprint = (props: WindowsSignedProps, sourceSha256: string | undefined) => ({
        path: props.path,
        outfile: props.outfile,
        sourceSha256,
        credentialTag: props.credential._tag,
        timestampUrl: props.timestampUrl,
        description: props.description,
        verify: props.verify,
        extraArgs: props.extraArgs,
        env: envForHash(props.env),
        extendEnv: props.extendEnv,
      });

      const signAt = Effect.fn("EffectBuild.WindowsSigned.signAt")(function*(
        targetPath: string,
        news: WindowsSignedProps,
        cwd: string,
        hooks: ReturnType<typeof sessionHooks>,
      ) {
        const signtool = yield* getSignTool;
        const filePath = yield* signtool.sign(
          {
            path: targetPath,
            credential: news.credential,
            timestampUrl: news.timestampUrl,
            description: news.description,
            cwd,
            env: news.env,
            extendEnv: news.extendEnv,
            extraArgs: news.extraArgs,
          },
          hooks,
        ).pipe(Effect.mapError(toProviderError({ resource: windowsSignedType, step: "sign" })));
        if (news.verify !== false) {
          yield* signtool.verify(
            { path: filePath, cwd, env: news.env, extendEnv: news.extendEnv },
            hooks,
          ).pipe(Effect.mapError(toProviderError({ resource: windowsSignedType, step: "verify" })));
        }
        return filePath;
      });

      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn("EffectBuild.WindowsSigned.diff")(function*({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          if (news.memo === false || output.hash.input === undefined) return { action: "update" as const };
          if (havePropsChanged(olds, news)) return { action: "update" as const };
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const sourcePath = path.resolve(cwd, news.path);
          const targetPath = news.outfile === undefined ? sourcePath : path.resolve(cwd, news.outfile);
          const targetExists = yield* fs.exists(targetPath).pipe(
            Effect.mapError(toProviderError({ resource: windowsSignedType, step: "diff" })),
          );
          if (!targetExists) return { action: "update" as const };
          let sourceSha256: string | undefined;
          if (news.outfile !== undefined) {
            const sourceExists = yield* fs.exists(sourcePath).pipe(
              Effect.mapError(toProviderError({ resource: windowsSignedType, step: "diff" })),
            );
            if (!sourceExists) return { action: "update" as const };
            sourceSha256 = yield* Digest.sha256(sourcePath).pipe(
              Effect.mapError(toProviderError({ resource: windowsSignedType, step: "hash" })),
            );
          }
          const inputHash = yield* sha256Object(propFingerprint(news, sourceSha256));
          if (inputHash !== output.hash.input) return { action: "update" as const };
          const inspected = yield* inspectFileArtifact({
            resource: windowsSignedType,
            filePath: targetPath,
            inputHash,
          });
          return { action: inspected.sha256 === output.sha256 ? ("noop" as const) : ("update" as const) };
        }),
        reconcile: Effect.fn("EffectBuild.WindowsSigned.reconcile")(function*({ news, session }) {
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const hooks = sessionHooks({ session, timeout: news.timeout });
          const sourcePath = path.resolve(cwd, news.path);
          const sourceSha256 = news.outfile === undefined
            ? undefined
            : yield* Digest.sha256(sourcePath).pipe(
              Effect.mapError(toProviderError({ resource: windowsSignedType, step: "hash" })),
            );
          const inputHash = news.memo === false ? undefined : yield* sha256Object(propFingerprint(news, sourceSha256));
          const signedPath = yield* Effect.gen(function*() {
            if (news.outfile === undefined) {
              return yield* signAt(sourcePath, news, cwd, hooks);
            }
            const targetPath = path.resolve(cwd, news.outfile);
            return yield* Atomic.file(targetPath, (staged) =>
              Effect.gen(function*() {
                yield* fs.copyFile(sourcePath, staged).pipe(
                  Effect.mapError(toProviderError({ resource: windowsSignedType, step: "copy" })),
                );
                yield* signAt(staged, news, cwd, hooks);
              })).pipe(Effect.mapError(toProviderError({ resource: windowsSignedType, step: "commit" })));
          }).pipe(Artifacts.cached("build"));
          return yield* inspectFileArtifact({ resource: windowsSignedType, filePath: signedPath, inputHash });
        }),
        delete: Effect.fn("EffectBuild.WindowsSigned.delete")(function*({ olds, output }) {
          // Only delete the output when this resource created a separate `outfile`; leave in-place inputs untouched.
          if (olds.outfile !== undefined) {
            yield* removeOutputPath({ resource: windowsSignedType, relativePath: output.path });
          }
        }),
      };
    }),
  );
