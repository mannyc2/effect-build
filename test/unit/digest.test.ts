import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Stream } from "effect";
import { Digest as CryptoDigest } from "effect/crypto";
import { TestSchema } from "effect/testing";
import * as Digest from "../../packages/effect-build/src/Digest.ts";

it.layer(NodeServices.layer)("optional digests", (it) => {
  it.effect("hashes bounded reads without loading the whole file", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = path.join(root, "large");
      yield* fs.writeFile(file, new Uint8Array(200_000).fill(97));
      let largest = 0;
      let chunks = 0;
      const digest = yield* Digest.sha256(file).pipe(Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFile: () => Effect.die("whole-file reads are forbidden"),
        stream: (target, options) =>
          fs.stream(target, options).pipe(
            Stream.tap((chunk) =>
              Effect.sync(() => {
                largest = Math.max(largest, chunk.byteLength);
                chunks++;
              })
            ),
          ),
      }));
      assert.strictEqual(digest, "2287d207f24a941ff3b56c04c8a25ad56b63e3023207b3bb5b4ac0c9869d74be");
      assert.isAtMost(largest, 64 * 1024);
      assert.isAbove(chunks, 3);
    }));

  it.effect("memoizes only the caller's chosen lifetime and verifies fresh bytes", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = path.join(root, "input");
      yield* fs.writeFileString(file, "abc");
      let streams = 0;
      const services = {
        ...fs,
        stream: (target: string, options?: Parameters<FileSystem.FileSystem["stream"]>[1]) => {
          streams++;
          return fs.stream(target, options);
        },
      };
      const computation = Digest.sha256(file).pipe(Effect.provideService(FileSystem.FileSystem, services));
      const cached = yield* Effect.cached(computation);
      const expected = yield* cached;
      assert.strictEqual(expected, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
      assert.strictEqual(yield* cached, expected);
      assert.strictEqual(streams, 1);
      yield* Digest.verifySha256(file, expected);
      yield* fs.writeFileString(file, "changed");
      assert.strictEqual(yield* cached, expected);
      const error = yield* Digest.verifySha256(expected)(file).pipe(Effect.flip);
      assert.deepInclude(error, { _tag: "DigestError", path: file });
      assert.deepInclude(error.reason, { _tag: "Mismatch", expected });
      assert.notStrictEqual(yield* computation, expected);
      assert.strictEqual(streams, 2);
    }));

  it.effect("preserves native read failures as a typed reason", () =>
    Effect.gen(function*() {
      const error = yield* Digest.sha256("/does-not-exist/effect-build").pipe(Effect.flip);
      assert.deepInclude(error, { _tag: "DigestError", path: "/does-not-exist/effect-build" });
      assert.strictEqual(error.reason._tag, "Read");
    }));

  it.effect("computes and verifies streaming SHA-512, SRI SHA-512, and CryptoDigest.Algorithm digests", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = path.join(root, "abc");
      yield* fs.writeFileString(file, "abc");
      const raw512 = yield* Digest.file(file, CryptoDigest.sha512);
      assert.strictEqual(raw512.byteLength, 64);
      const hex512 = yield* Digest.sha512(file);
      assert.strictEqual(
        hex512,
        "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
      );
      const sri = yield* Digest.sriSha512(file);
      assert.strictEqual(
        sri,
        "sha512-3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw==",
      );
      yield* Digest.verifySha512(file, hex512);
      yield* Digest.verifySriSha512(file, sri);
      const mismatch = yield* Digest.verifySriSha512("sha512-wrong==")(file).pipe(Effect.flip);
      assert.strictEqual(mismatch.reason._tag, "Mismatch");
      const sha256Asserts = new TestSchema.Asserts(Digest.Sha256Hex);
      const sha512Asserts = new TestSchema.Asserts(Digest.Sha512Hex);
      const sriAsserts = new TestSchema.Asserts(Digest.SriIntegrity);
      yield* Effect.promise(() => sha256Asserts.decoding().succeed("a".repeat(64)));
      yield* Effect.promise(() =>
        sha256Asserts.decoding().fail("not-hex", "Expected a string matching the RegExp ^[a-f0-9]{64}$")
      );
      yield* Effect.promise(() => sha512Asserts.decoding().succeed(hex512));
      yield* Effect.promise(() => sriAsserts.decoding().succeed(sri));
      yield* Effect.promise(() =>
        sriAsserts.decoding().fail(
          "md5-abc=",
          "Expected a string matching the RegExp ^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$",
        )
      );
    }));
});
