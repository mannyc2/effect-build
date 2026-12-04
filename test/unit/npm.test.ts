import { assert, it } from "@effect/vitest";
import { Config, Effect, FileSystem, Layer, Option, Path, Redacted, SemVer } from "effect";
import { Npm } from "effect-build-npm";
import { ToolTest } from "effect-build/testing";
import { ChildProcessSpawner } from "effect/process";
import type { CommandLine } from "effect/process";

const sampleIntegrity =
  "sha512-3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw==";

it.effect("Npm.pack decodes JSON report and resolves tarball path", () =>
  Effect.gen(function*() {
    const path = yield* Path.Path.pipe(Effect.provideContext(yield* Layer.build(Path.layer)));
    const calls: Array<ReadonlyArray<CommandLine.Word>> = [];
    const spawner = ToolTest.layer((command) =>
      Effect.sync(() => {
        if (command._tag !== "StandardCommand") return assert.fail("expected StandardCommand");
        calls.push(command.args);
        return ToolTest.handle({
          stdout: JSON.stringify([{
            name: "@scope/pkg",
            version: "2.1.0",
            filename: "scope-pkg-2.1.0.tgz",
            size: 1024,
            integrity: sampleIntegrity,
          }]),
        });
      })
    );
    const npm = yield* Npm.make({ executable: "npm" }).pipe(
      Effect.provideContext(
        yield* Layer.build(
          Layer.mergeAll(spawner, FileSystem.layerNoop({ makeDirectory: () => Effect.void }), Path.layer),
        ),
      ),
    );
    const packed = yield* npm.pack({ directory: "pkg", outdir: "out" });
    assert.strictEqual(packed.name, "@scope/pkg");
    assert.strictEqual(SemVer.format(packed.version), "2.1.0");
    assert.strictEqual(packed.filename, "scope-pkg-2.1.0.tgz");
    assert.strictEqual(packed.path, path.join(path.resolve("out"), "scope-pkg-2.1.0.tgz"));
    assert.strictEqual(packed.size, 1024);
    assert.strictEqual(packed.integrity, sampleIntegrity);
    assert.deepStrictEqual(calls, [[
      "pack",
      path.resolve("pkg"),
      "--json",
      "--ignore-scripts",
      "--workspaces=false",
      "--pack-destination",
      path.resolve("out"),
    ]]);
  }));

it.effect("Npm.viewIntegrity returns Some when published, None on E404, and fails on other errors", () =>
  Effect.gen(function*() {
    let mode: "found" | "missing" | "error" = "found";
    const spawner = ToolTest.layer(() =>
      Effect.sync(() => {
        if (mode === "found") return ToolTest.handle({ stdout: JSON.stringify(sampleIntegrity) });
        if (mode === "missing") {
          return ToolTest.handle({
            stdout: JSON.stringify({ error: { code: "E404", summary: "Not found", detail: "404" } }),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          });
        }
        return ToolTest.handle({
          stdout: JSON.stringify({ error: { code: "E503", summary: "Unavailable", detail: "503" } }),
          stderr: "registry unavailable",
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
        });
      })
    );
    const context = yield* Layer.build(
      Npm.layerConfig({ executable: Config.succeed("npm") }).pipe(
        Layer.provide([spawner, FileSystem.layerNoop({}), Path.layer]),
      ),
    );
    const npm = yield* Npm.pipe(Effect.provideContext(context));
    const found = yield* npm.viewIntegrity({
      name: "@scope/pkg",
      version: "2.1.0",
      registry: "https://registry.npmjs.org/",
    });
    assert.deepStrictEqual(found, Option.some(sampleIntegrity));

    mode = "missing";
    const missing = yield* npm.viewIntegrity({ name: "@scope/pkg", version: SemVer.parseUnsafe("2.1.1") });
    assert.deepStrictEqual(missing, Option.none());

    mode = "error";
    const failed = yield* Effect.flip(npm.viewIntegrity({ name: "@scope/pkg", version: "2.1.1" }));
    assert.strictEqual(failed.reason._tag, "Exit");

    const badRegistry = yield* Effect.flip(
      npm.viewIntegrity({ name: "@scope/pkg", version: "2.1.1", registry: "https://user:pass@registry.npmjs.org/" }),
    );
    assert.strictEqual(badRegistry.reason._tag, "Output");
  }));

it.effect("Npm.publish passes native flags, rejects invalid dist-tags, and scrubs Redacted OTP", () =>
  Effect.gen(function*() {
    const path = yield* Path.Path.pipe(Effect.provideContext(yield* Layer.build(Path.layer)));
    const otp = Redacted.make("123456");
    const calls: Array<ReadonlyArray<CommandLine.Word>> = [];
    const spawner = ToolTest.layer((command) =>
      Effect.sync(() => {
        if (command._tag !== "StandardCommand") return assert.fail("expected StandardCommand");
        calls.push(command.args);
        if (command.args.includes("--tag") && command.args.includes("next")) {
          return ToolTest.handle({
            stderr: "invalid otp 123456",
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          });
        }
        return ToolTest.handle();
      })
    );
    const npm = yield* Npm.make({ executable: "npm" }).pipe(
      Effect.provideContext(yield* Layer.build(Layer.mergeAll(spawner, FileSystem.layerNoop({}), Path.layer))),
    );
    yield* npm.publish({
      tarball: "pkg.tgz",
      provenance: true,
      access: "public",
      tag: "latest",
      registry: "https://registry.npmjs.org/",
    });
    assert.deepStrictEqual(calls[0], [
      "publish",
      path.resolve("pkg.tgz"),
      "--json",
      "--ignore-scripts",
      "--fetch-retries=0",
      "--provenance=true",
      "--access",
      "public",
      "--tag",
      "latest",
      "--registry",
      "https://registry.npmjs.org/",
    ]);

    const otpError = yield* Effect.flip(npm.publish({ tarball: "pkg.tgz", tag: "next", otp }));
    assert.include(otpError.message, "invalid otp <redacted>");
    assert.notInclude(JSON.stringify(otpError), "123456");

    const badTag = yield* Effect.flip(npm.publish({ tarball: "pkg.tgz", tag: "1.0.0" }));
    assert.strictEqual(badTag.reason._tag, "Output");
  }));
