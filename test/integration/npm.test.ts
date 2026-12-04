import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, SemVer } from "effect";
import { Npm } from "effect-build-npm";
import * as Digest from "effect-build/Digest";

const native = Npm.layer({ executable: process.env.EFFECT_BUILD_NPM }).pipe(Layer.provideMerge(NodeServices.layer));

it.live(
  "real Npm.pack creates a tarball matching Digest.verifySriSha512",
  () =>
    Layer.build(native).pipe(Effect.flatMap((context) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "effect-build-npm-" });
        const pkgDir = path.join(root, "pkg");
        const outdir = path.join(root, "out");
        const cache = path.join(root, "cache");
        yield* fs.makeDirectory(pkgDir);
        yield* fs.writeFileString(
          path.join(pkgDir, "package.json"),
          JSON.stringify({ name: "npm-pack-fixture", version: "1.0.0", main: "index.js" }),
        );
        yield* fs.writeFileString(path.join(pkgDir, "index.js"), "export const ok = true;\n");

        const npm = yield* Npm;
        const packed = yield* npm.pack({
          directory: pkgDir,
          outdir,
          env: { npm_config_cache: cache },
          extendEnv: true,
        });
        assert.strictEqual(packed.name, "npm-pack-fixture");
        assert.strictEqual(SemVer.format(packed.version), "1.0.0");
        assert.strictEqual(packed.filename, "npm-pack-fixture-1.0.0.tgz");
        assert.isAbove(packed.size, 0);
        yield* Digest.verifySriSha512(packed.path, packed.integrity);
      }).pipe(Effect.provideContext(context))
    )),
  60_000,
);
