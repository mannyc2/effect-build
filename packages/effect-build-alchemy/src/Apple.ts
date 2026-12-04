import * as Artifacts from "alchemy/Artifacts";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { sha256Object } from "alchemy/Util/sha256";
import { Effect, FileSystem, Path } from "effect";
import type { Duration } from "effect";
import { Codesign, Notarytool, Stapler } from "effect-build-apple";
import type * as CodesignModule from "effect-build-apple/Codesign";
import type * as NotarytoolModule from "effect-build-apple/Notarytool";
import type * as StaplerModule from "effect-build-apple/Stapler";
import * as Atomic from "effect-build/Atomic";
import * as Digest from "effect-build/Digest";
import type * as Environment from "effect-build/Environment";
import { declarable } from "./Collection.js";
import type { Providers } from "./Collection.js";
import { EffectBuildError, toProviderError } from "./Errors.js";
import {
  envForHash,
  inspectFileArtifact,
  lazyTool,
  removeOutputPath,
  resolveCwd,
  sessionHooks,
} from "./internal/Shared.js";
import type { BuildArtifactAttrs } from "./internal/Shared.js";

const macOSSignedType = "EffectBuild.MacOSSigned";

export interface MacOSNotarizeOptions {
  readonly credential: NotarytoolModule.Credential;
  /** Archive path to upload to Apple notary service. Defaults to the signed `path`. */
  readonly archivePath?: string | undefined;
  /** Native `notarytool wait --timeout` duration string (for example `"30m"`). */
  readonly waitTimeout?: string | undefined;
}

export interface MacOSSignedProps {
  /** Source path to sign (may reference another resource's `path` Output). */
  readonly path: string;
  /**
   * Optional separate destination path. When set, `path` is copied to a sibling staging file, signed, verified,
   * and atomically moved to `outfile` so upstream build resources keep their unsigned bytes intact. When omitted,
   * `path` is signed in place and `delete` leaves it untouched.
   */
  readonly outfile?: string | undefined;
  readonly identity: string;
  readonly cwd?: string | undefined;
  readonly force?: boolean | undefined;
  readonly hardenedRuntime?: boolean | undefined;
  readonly timestamp?: boolean | undefined;
  readonly entitlements?: string | undefined;
  readonly verify?: boolean | undefined;
  readonly strictVerify?: boolean | undefined;
  readonly notarize?: MacOSNotarizeOptions | undefined;
  readonly staple?: boolean | undefined;
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly timeout?: Duration.Input | undefined;
  /** When `false`, re-signs on every apply even when bytes and props match. Default `true`. */
  readonly memo?: boolean | undefined;
}

export interface MacOSSignedAttrs extends BuildArtifactAttrs {
  readonly notarized: boolean;
  readonly stapled: boolean;
  readonly submissionId: string | undefined;
}

export interface MacOSSigned
  extends Resource<"EffectBuild.MacOSSigned", MacOSSignedProps, MacOSSignedAttrs, never, Providers, never>
{}

export interface AppleProviderOptions {
  readonly codesign?: CodesignModule.Options | undefined;
  readonly notarytool?: NotarytoolModule.Options | undefined;
  readonly stapler?: StaplerModule.Options | undefined;
}

/** Alchemy resource that signs (and optionally notarizes and staples) a macOS binary or archive in place. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- Alchemy Resource constructors follow Alchemy's (id, props) call signature.
export const MacOSSigned = declarable<MacOSSigned>()(Resource<MacOSSigned>(macOSSignedType));

export const MacOSSignedProvider = (options?: AppleProviderOptions) =>
  Provider.effect(
    MacOSSigned,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const getCodesign = yield* lazyTool({ resource: macOSSignedType, make: Codesign.make(options?.codesign) });
      const getNotarytool = yield* lazyTool({
        resource: macOSSignedType,
        make: Notarytool.make(options?.notarytool),
      });
      const getStapler = yield* lazyTool({ resource: macOSSignedType, make: Stapler.make(options?.stapler) });

      const propFingerprint = (props: MacOSSignedProps, sourceSha256: string | undefined) => ({
        path: props.path,
        outfile: props.outfile,
        sourceSha256,
        identity: props.identity,
        force: props.force,
        hardenedRuntime: props.hardenedRuntime,
        timestamp: props.timestamp,
        entitlements: props.entitlements,
        verify: props.verify,
        strictVerify: props.strictVerify,
        notarize: props.notarize === undefined
          ? undefined
          : {
            tag: props.notarize.credential._tag,
            archivePath: props.notarize.archivePath,
            waitTimeout: props.notarize.waitTimeout,
          },
        staple: props.staple,
        extraArgs: props.extraArgs,
        env: envForHash(props.env),
        extendEnv: props.extendEnv,
      });

      const signAt = Effect.fn("EffectBuild.MacOSSigned.signAt")(function*(
        targetPath: string,
        news: MacOSSignedProps,
        cwd: string,
        hooks: ReturnType<typeof sessionHooks>,
      ) {
        const codesign = yield* getCodesign;
        const signedPath = yield* codesign.sign(
          {
            path: targetPath,
            identity: news.identity,
            cwd,
            force: news.force,
            hardenedRuntime: news.hardenedRuntime,
            timestamp: news.timestamp,
            entitlements: news.entitlements,
            env: news.env,
            extendEnv: news.extendEnv,
            extraArgs: news.extraArgs,
          },
          hooks,
        ).pipe(Effect.mapError(toProviderError({ resource: macOSSignedType, step: "sign" })));
        if (news.verify !== false) {
          yield* codesign.verify(
            {
              path: signedPath,
              cwd,
              strict: news.strictVerify,
              env: news.env,
              extendEnv: news.extendEnv,
            },
            hooks,
          ).pipe(Effect.mapError(toProviderError({ resource: macOSSignedType, step: "verify" })));
        }
        let submissionId: string | undefined;
        if (news.notarize !== undefined) {
          const notary = yield* getNotarytool;
          const archivePath = news.notarize.archivePath === undefined
            ? signedPath
            : path.resolve(cwd, news.notarize.archivePath);
          const submission = yield* notary.submit(
            {
              path: archivePath,
              credential: news.notarize.credential,
              cwd,
              env: news.env,
              extendEnv: news.extendEnv,
            },
            hooks,
          ).pipe(Effect.mapError(toProviderError({ resource: macOSSignedType, step: "notarize.submit" })));
          submissionId = submission.id;
          const status = yield* notary.wait(
            {
              id: submission.id,
              credential: news.notarize.credential,
              timeout: news.notarize.waitTimeout,
              cwd,
              env: news.env,
              extendEnv: news.extendEnv,
            },
            hooks,
          ).pipe(Effect.mapError(toProviderError({ resource: macOSSignedType, step: "notarize.wait" })));
          if (status.status !== "Accepted") {
            return yield* EffectBuildError.make({
              resource: macOSSignedType,
              step: "notarize",
              detail: `Apple notarization ended with status ${status.status} for submission ${submission.id}`,
              cause: status,
            });
          }
        }
        if (news.staple === true) {
          const stapler = yield* getStapler;
          yield* stapler.staple(
            { path: signedPath, cwd, env: news.env, extendEnv: news.extendEnv },
            hooks,
          ).pipe(Effect.mapError(toProviderError({ resource: macOSSignedType, step: "staple" })));
          yield* stapler.validate(
            { path: signedPath, cwd, env: news.env, extendEnv: news.extendEnv },
            hooks,
          ).pipe(Effect.mapError(toProviderError({ resource: macOSSignedType, step: "staple.validate" })));
        }
        return {
          filePath: signedPath,
          notarized: news.notarize !== undefined,
          stapled: news.staple === true,
          submissionId,
        };
      });

      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn("EffectBuild.MacOSSigned.diff")(function*({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          if (news.memo === false || output.hash.input === undefined) return { action: "update" as const };
          if (havePropsChanged(olds, news)) return { action: "update" as const };
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const sourcePath = path.resolve(cwd, news.path);
          const targetPath = news.outfile === undefined ? sourcePath : path.resolve(cwd, news.outfile);
          const targetExists = yield* fs.exists(targetPath).pipe(
            Effect.mapError(toProviderError({ resource: macOSSignedType, step: "diff" })),
          );
          if (!targetExists) return { action: "update" as const };
          let sourceSha256: string | undefined;
          if (news.outfile !== undefined) {
            const sourceExists = yield* fs.exists(sourcePath).pipe(
              Effect.mapError(toProviderError({ resource: macOSSignedType, step: "diff" })),
            );
            if (!sourceExists) return { action: "update" as const };
            sourceSha256 = yield* Digest.sha256(sourcePath).pipe(
              Effect.mapError(toProviderError({ resource: macOSSignedType, step: "hash" })),
            );
          }
          const inputHash = yield* sha256Object(propFingerprint(news, sourceSha256));
          if (inputHash !== output.hash.input) return { action: "update" as const };
          const inspected = yield* inspectFileArtifact({
            resource: macOSSignedType,
            filePath: targetPath,
            inputHash,
          });
          return { action: inspected.sha256 === output.sha256 ? ("noop" as const) : ("update" as const) };
        }),
        reconcile: Effect.fn("EffectBuild.MacOSSigned.reconcile")(function*({ news, session }) {
          const cwd = resolveCwd({ path, cwd: news.cwd });
          const hooks = sessionHooks({ session, timeout: news.timeout });
          const sourcePath = path.resolve(cwd, news.path);
          const sourceSha256 = news.outfile === undefined
            ? undefined
            : yield* Digest.sha256(sourcePath).pipe(
              Effect.mapError(toProviderError({ resource: macOSSignedType, step: "hash" })),
            );
          const inputHash = news.memo === false ? undefined : yield* sha256Object(propFingerprint(news, sourceSha256));
          const signed = yield* Effect.gen(function*() {
            if (news.outfile === undefined) {
              return yield* signAt(sourcePath, news, cwd, hooks);
            }
            const targetPath = path.resolve(cwd, news.outfile);
            let result: {
              readonly filePath: string;
              readonly notarized: boolean;
              readonly stapled: boolean;
              readonly submissionId: string | undefined;
            } | undefined;
            const committed = yield* Atomic.file(targetPath, (staged) =>
              Effect.gen(function*() {
                yield* fs.copyFile(sourcePath, staged).pipe(
                  Effect.mapError(toProviderError({ resource: macOSSignedType, step: "copy" })),
                );
                result = yield* signAt(staged, news, cwd, hooks);
              })).pipe(Effect.mapError(toProviderError({ resource: macOSSignedType, step: "commit" })));
            return {
              filePath: committed,
              notarized: result?.notarized ?? false,
              stapled: result?.stapled ?? false,
              submissionId: result?.submissionId,
            };
          }).pipe(Artifacts.cached("build"));
          const artifact = yield* inspectFileArtifact({
            resource: macOSSignedType,
            filePath: signed.filePath,
            inputHash,
          });
          return {
            ...artifact,
            notarized: signed.notarized,
            stapled: signed.stapled,
            submissionId: signed.submissionId,
          };
        }),
        delete: Effect.fn("EffectBuild.MacOSSigned.delete")(function*({ olds, output }) {
          // Only delete the output when this resource created a separate `outfile`; leave in-place inputs untouched.
          if (olds.outfile !== undefined) {
            yield* removeOutputPath({ resource: macOSSignedType, relativePath: output.path });
          }
        }),
      };
    }),
  );
