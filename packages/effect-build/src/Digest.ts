import {
  sha256 as incrementalSha256,
  sha384 as incrementalSha384,
  sha512 as incrementalSha512,
} from "@noble/hashes/sha2.js";
import { Effect, ErrorReporter, FileSystem, Predicate, Schema } from "effect";
import { Digest as CryptoDigest } from "effect/crypto";
import { Base64, Hex } from "effect/encoding";
import { dual } from "effect/Function";

/** Lowercase 64-character hex SHA-256 digest. */
export const Sha256Hex = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  Schema.brand("Sha256Hex"),
);
export type Sha256Hex = typeof Sha256Hex.Type;

/** Lowercase 128-character hex SHA-512 digest. */
export const Sha512Hex = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-f0-9]{128}$/u)),
  Schema.brand("Sha512Hex"),
);
export type Sha512Hex = typeof Sha512Hex.Type;

/** Subresource Integrity string (`sha256-...`, `sha384-...`, or `sha512-...`). */
export const SriIntegrity = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/u)),
  Schema.brand("SriIntegrity"),
);
export type SriIntegrity = typeof SriIntegrity.Type;

export class Read extends Schema.TaggedError<Read>()("Read", { cause: Schema.Defect() }) {
  override get message(): string {
    return Predicate.isError(this.cause) ? `reading failed: ${this.cause.message}` : "reading failed";
  }
}

export class Mismatch extends Schema.TaggedError<Mismatch>()("Mismatch", {
  expected: Schema.String,
  actual: Schema.String,
}) {
  override get message(): string {
    return `expected ${this.expected}, found ${this.actual}`;
  }
}

export class DigestError extends Schema.TaggedError<DigestError>()("DigestError", {
  path: Schema.String,
  reason: Schema.Union([Read, Mismatch]),
}) {
  override readonly [ErrorReporter.severity] = "Error" as const;
  override get [ErrorReporter.attributes](): Readonly<Record<string, unknown>> {
    return { path: this.path, reason: this.reason._tag };
  }
  override get message(): string {
    switch (this.reason._tag) {
      case "Read":
        return `Reading ${this.path} for digest failed`;
      case "Mismatch":
        return `Digest mismatch for ${this.path}: ${this.reason.message}`;
    }
  }
}

const createIncremental = (algorithm: CryptoDigest.Algorithm) => {
  switch (algorithm.name) {
    case "SHA-256":
      return Effect.succeed(incrementalSha256.create());
    case "SHA-384":
      return Effect.succeed(incrementalSha384.create());
    case "SHA-512":
      return Effect.succeed(incrementalSha512.create());
    case "MD5":
    case "SHA-1":
      return Effect.die(new RangeError(`Unsupported streaming digest algorithm: ${algorithm.name}`));
  }
};

/**
 * Streams bounded 64 KiB chunks of `path` through an incremental SHA-2 hasher aligned with
 * `effect/crypto/Digest` (`CryptoDigest.sha256`, `CryptoDigest.sha384`, `CryptoDigest.sha512`).
 */
export const file = Effect.fn("Digest.file")(
  function*(path: string, algorithm: CryptoDigest.Algorithm) {
    const hash = yield* createIncremental(algorithm);
    const fs = yield* FileSystem.FileSystem;
    const buffer = new Uint8Array(64 * 1024);
    const handle = yield* fs.open(path);
    let length = yield* handle.read(buffer);
    while (length !== 0) {
      hash.update(buffer.subarray(0, length));
      length = yield* handle.read(buffer);
    }
    return hash.digest();
  },
  Effect.scoped,
  (effect, path) => effect.pipe(Effect.mapError((cause) => DigestError.make({ path, reason: Read.make({ cause }) }))),
);

/** Reads bounded chunks on each execution. Use Effect.cached to choose a memoized lifetime. */
export const sha256 = Effect.fn("Digest.sha256")(function*(path: string) {
  const bytes = yield* file(path, CryptoDigest.sha256);
  return Sha256Hex.make(Hex.encode(bytes));
});

/** Reads bounded chunks on each execution and returns lowercase hex SHA-512. */
export const sha512 = Effect.fn("Digest.sha512")(function*(path: string) {
  const bytes = yield* file(path, CryptoDigest.sha512);
  return Sha512Hex.make(Hex.encode(bytes));
});

/** Reads bounded chunks on each execution and returns npm-compatible `sha512-<base64>` SRI. */
export const sriSha512 = Effect.fn("Digest.sriSha512")(function*(path: string) {
  const bytes = yield* file(path, CryptoDigest.sha512);
  return SriIntegrity.make(`sha512-${Base64.encode(bytes)}`);
});

/** Reads current bytes rather than trusting a digest memoized by the caller. */
export const verifySha256: {
  (expected: string): (path: string) => Effect.Effect<void, DigestError, FileSystem.FileSystem>;
  (path: string, expected: string): Effect.Effect<void, DigestError, FileSystem.FileSystem>;
} = dual(
  2,
  Effect.fn("Digest.verifySha256")(function*(path: string, expected: string) {
    const actual = yield* sha256(path);
    if (actual !== expected) {
      return yield* DigestError.make({ path, reason: Mismatch.make({ expected, actual }) });
    }
  }),
);

/** Reads current bytes and verifies lowercase hex SHA-512. */
export const verifySha512: {
  (expected: string): (path: string) => Effect.Effect<void, DigestError, FileSystem.FileSystem>;
  (path: string, expected: string): Effect.Effect<void, DigestError, FileSystem.FileSystem>;
} = dual(
  2,
  Effect.fn("Digest.verifySha512")(function*(path: string, expected: string) {
    const actual = yield* sha512(path);
    if (actual !== expected) {
      return yield* DigestError.make({ path, reason: Mismatch.make({ expected, actual }) });
    }
  }),
);

/** Reads current bytes and verifies npm-compatible `sha512-<base64>` Subresource Integrity. */
export const verifySriSha512: {
  (expected: string): (path: string) => Effect.Effect<void, DigestError, FileSystem.FileSystem>;
  (path: string, expected: string): Effect.Effect<void, DigestError, FileSystem.FileSystem>;
} = dual(
  2,
  Effect.fn("Digest.verifySriSha512")(function*(path: string, expected: string) {
    const actual = yield* sriSha512(path);
    if (actual !== expected) {
      return yield* DigestError.make({ path, reason: Mismatch.make({ expected, actual }) });
    }
  }),
);
