import { hashDirectory } from "alchemy/Command/Memo";
import type { MemoOptions } from "alchemy/Command/Memo";
import type { ScopedPlanStatusSession } from "alchemy/Report";
import { initialCwd } from "alchemy/Util/Node";
import { Array, ByteSize, Context, Effect, FileSystem, Order, Path, Predicate, Redacted, Schema } from "effect";
import type { Duration } from "effect";
import * as Digest from "effect-build/Digest";
import type * as Environment from "effect-build/Environment";
import type * as Tool from "effect-build/Tool";
import { Digest as CryptoDigest } from "effect/crypto";
import { ChildProcessSpawner } from "effect/process";
import { toProviderError } from "../Errors.js";
import type { EffectBuildError } from "../Errors.js";

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (Predicate.isObject(value)) {
    const sortedEntries = Array.sort(
      Object.entries(value),
      Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key),
    );
    return Object.fromEntries(
      sortedEntries
        .filter(([, entryValue]) => entryValue !== undefined)
        .map(([key, entryValue]) => [key, canonicalize(entryValue)]),
    );
  }
  return value;
};

const UnknownJsonString = Schema.fromJsonString(Schema.Unknown);

export const hashCanonical = Effect.fn("EffectBuild.hashCanonical")(function*(value: unknown) {
  const cryptoDigest = yield* CryptoDigest.Digest;
  const json = yield* Schema.encodeEffect(UnknownJsonString)(canonicalize(value)).pipe(Effect.orDie);
  return yield* cryptoDigest.digestHex(CryptoDigest.sha256, new TextEncoder().encode(json));
});

/** Common output attributes persisted for single-file build artifacts. */
export interface BuildArtifactAttrs {
  /** Machine-portable path relative to Alchemy's `initialCwd`. */
  readonly path: string;
  readonly sha256: Digest.Sha256Hex;
  readonly size: number;
  readonly hash: {
    readonly input: string | undefined;
    readonly output: string;
  };
}

/** Per-file entry recorded in a multi-file directory build artifact. */
export interface BuildDirectoryFile {
  /** Machine-portable path relative to Alchemy's `initialCwd`. */
  readonly path: string;
  /** Path relative to the output directory, using `/` separators. */
  readonly filename: string;
  readonly sha256: Digest.Sha256Hex;
  readonly size: number;
}

/** Common output attributes persisted for directory build artifacts. */
export interface BuildDirectoryAttrs {
  /** Machine-portable output directory path relative to Alchemy's `initialCwd`. */
  readonly outdir: string;
  readonly files: ReadonlyArray<BuildDirectoryFile>;
  readonly hash: {
    readonly input: string | undefined;
    readonly output: string;
  };
}

/** Captures `FileSystem | Path | ChildProcessSpawner` at provider construction for lazy tool creation. */
export const captureToolPlatform = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
});

/** Resolves a tool lazily on first reconcile and caches it for the lifetime of the provider layer. */
export const lazyTool = <A, E>(options: {
  readonly resource: string;
  readonly make: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>;
}): Effect.Effect<
  Effect.Effect<A, EffectBuildError>,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function*() {
    const platform = yield* captureToolPlatform;
    return yield* Effect.cached(
      options.make.pipe(
        Effect.provideContext(platform),
        Effect.mapError(toProviderError({ resource: options.resource, step: "resolve" })),
      ),
    );
  });

/** Resolves `Redacted` values ONLY for the one-way input fingerprint hash so secret changes bust memoization. */
export const envForHash = (
  env: Environment.Variables | undefined,
): Readonly<Record<string, string>> | undefined => {
  if (env === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [key, Redacted.isRedacted(value) ? Redacted.value(value) : value]),
  );
};

/** Resolves a working directory anchored to Alchemy's `initialCwd`. */
export const resolveCwd = (options: {
  readonly path: Path.Path;
  readonly cwd: string | undefined;
}): string => options.path.resolve(initialCwd, options.cwd ?? ".");

/** Formats an absolute path relative to Alchemy's `initialCwd` so state stays portable across machines. */
export const toRelativePath = (options: {
  readonly path: Path.Path;
  readonly absolutePath: string;
}): string => options.path.relative(initialCwd, options.absolutePath);

/** Builds `Tool.CallHooks` that stream redacted stdout and stderr lines into Alchemy's apply session. */
export const sessionHooks = (options: {
  readonly session: ScopedPlanStatusSession;
  readonly timeout?: Duration.Input | undefined;
}): Tool.CallHooks => ({
  timeout: options.timeout,
  onStdoutLine: (line) => options.session.note(line, { kind: "output" }),
  onStderrLine: (line) => options.session.note(line, { kind: "output" }),
});

/** Computes a deterministic SHA-256 input fingerprint combining directory contents and build parameters. */
export const computeInputHash = Effect.fn("EffectBuild.computeInputHash")(function*(options: {
  readonly resource: string;
  readonly cwd: string;
  readonly memo?: MemoOptions | boolean | undefined;
  readonly fingerprint: unknown;
}) {
  if (options.memo === false) return undefined;
  const memo = options.memo === true ? {} : options.memo;
  const files = yield* hashDirectory({
    cwd: options.cwd,
    ...(memo === undefined ? {} : { memo }),
  }).pipe(Effect.mapError(toProviderError({ resource: options.resource, step: "hash" })));
  return yield* hashCanonical({ files, fingerprint: options.fingerprint });
});

/** Inspects a produced single-file artifact using bounded streaming SHA-256 hashing. */
export const inspectFileArtifact = Effect.fn("EffectBuild.inspectFileArtifact")(function*(options: {
  readonly resource: string;
  readonly filePath: string;
  readonly inputHash: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const info = yield* fs.stat(options.filePath).pipe(
    Effect.mapError(toProviderError({ resource: options.resource, step: "inspect" })),
  );
  const sha256 = yield* Digest.sha256(options.filePath).pipe(
    Effect.mapError(toProviderError({ resource: options.resource, step: "digest" })),
  );
  return {
    path: toRelativePath({ path, absolutePath: options.filePath }),
    sha256,
    size: Number(ByteSize.toBigInt(info.size)),
    hash: {
      input: options.inputHash,
      output: sha256,
    },
  } satisfies BuildArtifactAttrs;
});

/** Inspects a produced directory artifact recursively using bounded streaming SHA-256 hashing. */
export const inspectDirectoryArtifact = Effect.fn("EffectBuild.inspectDirectoryArtifact")(function*(options: {
  readonly resource: string;
  readonly outdir: string;
  readonly inputHash: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(options.outdir, { recursive: true }).pipe(
    Effect.mapError(toProviderError({ resource: options.resource, step: "inspect" })),
  );
  const files: Array<BuildDirectoryFile> = [];
  for (const entry of Array.sort(entries, Order.String)) {
    const fullPath = path.join(options.outdir, entry);
    const info = yield* fs.stat(fullPath).pipe(
      Effect.mapError(toProviderError({ resource: options.resource, step: "inspect" })),
    );
    if (info.type !== "File") continue;
    const sha256 = yield* Digest.sha256(fullPath).pipe(
      Effect.mapError(toProviderError({ resource: options.resource, step: "digest" })),
    );
    files.push({
      path: toRelativePath({ path, absolutePath: fullPath }),
      filename: entry.split(path.sep).join("/"),
      sha256,
      size: Number(ByteSize.toBigInt(info.size)),
    });
  }
  const outputHash = yield* hashCanonical(files.map((file) => `${file.filename}:${file.sha256}`));
  return {
    outdir: toRelativePath({ path, absolutePath: options.outdir }),
    files,
    hash: {
      input: options.inputHash,
      output: outputHash,
    },
  } satisfies BuildDirectoryAttrs;
});

/** Removes a previously produced output file or directory if it still exists. */
export const removeOutputPath = Effect.fn("EffectBuild.removeOutputPath")(function*(options: {
  readonly resource: string;
  readonly relativePath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.resolve(initialCwd, options.relativePath);
  const exists = yield* fs.exists(target).pipe(
    Effect.mapError(toProviderError({ resource: options.resource, step: "delete" })),
  );
  if (!exists) return;
  yield* fs.remove(target, { recursive: true }).pipe(
    Effect.mapError(toProviderError({ resource: options.resource, step: "delete" })),
  );
});
