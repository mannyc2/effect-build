import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Apply from "alchemy/Apply";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import { AuthProvidersLive } from "alchemy/Auth/Registry";
import * as Events from "alchemy/Events";
import * as Interaction from "alchemy/Interaction";
import * as Output from "alchemy/Output";
import * as Plan from "alchemy/Plan";
import { build as buildStack, make as makeStack, Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { inMemoryState } from "alchemy/State/InMemoryState";
import type { ResourceState } from "alchemy/State/ResourceState";
import { isUserFacing } from "alchemy/UserFacingError";
import { initialCwd } from "alchemy/Util/Node";
import { Cause, Context, Effect, ErrorReporter, Exit, FileSystem, Layer, Path, Redacted, Schema } from "effect";
import * as Build from "effect-build-alchemy";
import * as Digest from "effect-build/Digest";
import { ToolTest } from "effect-build/testing";
import * as CryptoDigest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcessSpawner } from "effect/process";
import type { CommandLine } from "effect/process";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

const elfBytes = (tag: string): Uint8Array => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from(tag)]);

const isEffectBuildError = Schema.is(Build.EffectBuildError);

const SeaConfigOutput = Schema.fromJsonString(Schema.Struct({ output: Schema.String }));

const argText = (word: CommandLine.Word): string => (Redacted.isRedacted(word) ? Redacted.value(word) : word);

const flagValue = (args: ReadonlyArray<CommandLine.Word>, prefix: string): string | undefined => {
  for (const word of args) {
    const text = argText(word);
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return undefined;
};

const optionValue = (args: ReadonlyArray<CommandLine.Word>, flag: string): string | undefined => {
  for (let index = 0; index < args.length - 1; index += 1) {
    const current = args[index];
    const next = args[index + 1];
    if (current !== undefined && next !== undefined && argText(current) === flag) return argText(next);
  }
  return undefined;
};

const makeAlchemyHarness = (options: {
  readonly dotAlchemy: string;
  readonly spawner: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly providers?: Build.ProvidersOptions | undefined;
}) => {
  const stateData: Record<string, Record<string, Record<string, ResourceState>>> = {};
  const outputData: Record<string, Record<string, unknown>> = {};
  const stateLayer = inMemoryState(stateData, outputData);
  const providersLayer = Build.providers(options.providers).pipe(Layer.provide(options.spawner));

  const basePlatform = Layer.mergeAll(
    NodeServices.layer,
    SecureRandom.layerWebCrypto,
    CryptoDigest.layerWebCrypto,
  );
  const runtimeLayer = Layer.mergeAll(
    basePlatform,
    FetchHttpClient.layer,
    AuthProvidersLive,
    Interaction.layerNonInteractive(),
    stateLayer,
    Layer.succeed(Stage, "test"),
    Layer.succeed(AlchemyContext, {
      dotAlchemy: options.dotAlchemy,
      dev: false,
      adopt: false,
      updateStateStore: false,
    }),
  ).pipe(
    Layer.provideMerge(Layer.provide(ProfileStoreLive, basePlatform)),
    Layer.provideMerge(Layer.provide(CredentialsStoreLive, basePlatform)),
    Layer.provideMerge(options.spawner),
  );

  const deploy = <A>(
    stackName: string,
    program: Effect.Effect<A, never, Build.Providers>,
  ) =>
    Effect.scoped(
      Effect.gen(function*() {
        const runtime = yield* Layer.build(runtimeLayer);
        const events: Array<Events.Event> = [];
        const result = yield* Effect.gen(function*() {
          const compiled = yield* makeStack({
            name: stackName,
            providers: providersLayer,
            state: stateLayer,
          })(program);
          const plan = yield* Plan.make(compiled).pipe(Effect.provideContext(compiled.services));
          const output = yield* Apply.apply(plan).pipe(Effect.provideContext(compiled.services));
          return { plan, output };
        }).pipe(
          provideFreshArtifactStore,
          Events.onEvent((event) =>
            Effect.sync(() => {
              events.push(event);
            })
          ),
          Effect.provideContext(runtime),
        );
        return { ...result, events };
      }),
    );

  const destroy = (stackName: string) =>
    Effect.scoped(
      Effect.gen(function*() {
        const runtime = yield* Layer.build(runtimeLayer);
        return yield* Effect.gen(function*() {
          const services = yield* buildStack({
            name: stackName,
            providers: providersLayer,
            state: stateLayer,
          });
          const stack = Context.get(services, Stack);
          const plan = yield* Plan.destroy(stack).pipe(Effect.provideContext(services));
          yield* Apply.apply(plan).pipe(Effect.provideContext(services));
          return plan;
        }).pipe(provideFreshArtifactStore, Effect.provideContext(runtime));
      }),
    );

  return { deploy, destroy };
};

it.layer(NodeServices.layer)("effect-build-alchemy", (it) => {
  it.effect(
    "BunBinary reconciles, memoizes, streams redacted notes, rebuilds on input or output drift, and destroys",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-build-alchemy-bun-" });
        const dotAlchemy = path.join(workdir, ".alchemy");
        const projectDir = path.join(workdir, "app");
        const entry = path.join(projectDir, "src", "main.ts");
        yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
        yield* fs.writeFileString(entry, "export const version = 1;\n");

        let buildCount = 0;
        let probeCount = 0;
        const spawner = ToolTest.layer((command) =>
          Effect.sync(() => {
            assert.strictEqual(command._tag, "StandardCommand");
            if (command._tag !== "StandardCommand") return ToolTest.handle();
            if (command.args[0] === "--version") {
              probeCount += 1;
              return ToolTest.handle({ stdout: "1.4.2\n" });
            }
            buildCount += 1;
            const outfile = flagValue(command.args, "--outfile=");
            assert.isDefined(outfile);
            const srcContent = NodeFs.readFileSync(entry, "utf8");
            NodeFs.mkdirSync(NodePath.dirname(outfile), { recursive: true });
            NodeFs.writeFileSync(outfile, elfBytes(`BINARY:${buildCount}:${srcContent}`));
            return ToolTest.handle({
              stdout: `compiling build #${buildCount} with top-secret-token\n`,
              stderr: "warning: token=top-secret-token\n",
            });
          })
        );

        const harness = makeAlchemyHarness({
          dotAlchemy,
          spawner,
          providers: { bun: { executable: "/fake/bun" } },
        });
        const secret = Redacted.make("top-secret-token");
        const stackProgram = Effect.gen(function*() {
          const binary = yield* Build.BunBinary("cli", {
            entrypoints: ["src/main.ts"],
            target: "bun-linux-x64",
            outfile: "dist/cli",
            cwd: projectDir,
            env: { API_TOKEN: secret },
          });
          return { binary };
        });

        // 1. Initial create
        const first = yield* harness.deploy("bun-binary-test", stackProgram);
        assert.strictEqual(probeCount, 1);
        assert.strictEqual(buildCount, 1);
        assert.strictEqual(first.plan.resources.cli?.action, "create");
        const firstAbs = path.resolve(initialCwd, first.output.binary.path);
        assert.strictEqual(firstAbs, path.join(projectDir, "dist", "cli"));
        assert.strictEqual(first.output.binary.target, "bun-linux-x64");
        assert.strictEqual(first.output.binary.sha256, yield* Digest.sha256(firstAbs));
        assert.strictEqual(first.output.binary.hash.output, first.output.binary.sha256);
        assert.isDefined(first.output.binary.hash.input);

        const notes = first.events.filter((event) => event.type === "apply.resource.note");
        assert.isAbove(notes.length, 0);
        assert.isTrue(notes.some((note) => note.message.includes("<redacted>")));
        assert.isFalse(notes.some((note) => note.message.includes("top-secret-token")));

        // 2. Unchanged inputs -> noop with zero spawns
        const second = yield* harness.deploy("bun-binary-test", stackProgram);
        assert.strictEqual(second.plan.resources.cli?.action, "noop");
        assert.strictEqual(buildCount, 1);
        assert.strictEqual(probeCount, 1);

        // 3. Edit source file -> update rebuilds and updates sha256 + input hash
        yield* fs.writeFileString(entry, "export const version = 2;\n");
        const third = yield* harness.deploy("bun-binary-test", stackProgram);
        assert.strictEqual(third.plan.resources.cli?.action, "update");
        assert.strictEqual(buildCount, 2);
        assert.notStrictEqual(third.output.binary.sha256, first.output.binary.sha256);
        assert.notStrictEqual(third.output.binary.hash.input, first.output.binary.hash.input);

        // 4. Converges immediately to noop on next apply
        const fourth = yield* harness.deploy("bun-binary-test", stackProgram);
        assert.strictEqual(fourth.plan.resources.cli?.action, "noop");
        assert.strictEqual(buildCount, 2);

        // 5. Removing output file on disk triggers rebuild
        yield* fs.remove(firstAbs);
        const fifth = yield* harness.deploy("bun-binary-test", stackProgram);
        assert.strictEqual(fifth.plan.resources.cli?.action, "update");
        assert.strictEqual(buildCount, 3);
        assert.isTrue(yield* fs.exists(firstAbs));

        // 6. Destroy removes owned binary from disk
        yield* harness.destroy("bun-binary-test");
        assert.isFalse(yield* fs.exists(firstAbs));
      }),
  );

  it.effect("BunBinary with memo: false rebuilds on every apply and omits input hash", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-build-alchemy-nomemo-" });
      const projectDir = path.join(workdir, "app");
      yield* fs.makeDirectory(projectDir, { recursive: true });
      yield* fs.writeFileString(path.join(projectDir, "main.ts"), "console.log('hi');\n");

      let buildCount = 0;
      const spawner = ToolTest.layer((command) =>
        Effect.sync(() => {
          if (command._tag !== "StandardCommand") return ToolTest.handle();
          if (command.args[0] === "--version") return ToolTest.handle({ stdout: "1.4.2\n" });
          buildCount += 1;
          const outfile = flagValue(command.args, "--outfile=");
          assert.isDefined(outfile);
          NodeFs.mkdirSync(NodePath.dirname(outfile), { recursive: true });
          NodeFs.writeFileSync(outfile, elfBytes(`RUN:${buildCount}`));
          return ToolTest.handle();
        })
      );

      const harness = makeAlchemyHarness({
        dotAlchemy: path.join(workdir, ".alchemy"),
        spawner,
        providers: { bun: { executable: "/fake/bun" } },
      });
      const stackProgram = Build.BunBinary("cli", {
        entrypoints: ["main.ts"],
        target: "bun-linux-x64",
        outfile: "dist/cli",
        cwd: projectDir,
        memo: false,
      });

      const first = yield* harness.deploy("nomemo-test", stackProgram);
      assert.isUndefined(first.output.hash.input);
      assert.strictEqual(buildCount, 1);

      const second = yield* harness.deploy("nomemo-test", stackProgram);
      assert.strictEqual(second.plan.resources.cli?.action, "update");
      assert.strictEqual(buildCount, 2);
    }));

  it.effect("BunBundle tracks recursive directory files, detects output drift, and removes directory on destroy", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-build-alchemy-bundle-" });
      const projectDir = path.join(workdir, "web");
      yield* fs.makeDirectory(projectDir, { recursive: true });
      yield* fs.writeFileString(path.join(projectDir, "index.ts"), "export const x = 1;\n");

      let buildCount = 0;
      const spawner = ToolTest.layer((command) =>
        Effect.sync(() => {
          if (command._tag !== "StandardCommand") return ToolTest.handle();
          if (command.args[0] === "--version") return ToolTest.handle({ stdout: "1.4.2\n" });
          buildCount += 1;
          const outdir = flagValue(command.args, "--outdir=");
          assert.isDefined(outdir);
          NodeFs.mkdirSync(NodePath.join(outdir, "chunks"), { recursive: true });
          NodeFs.writeFileSync(NodePath.join(outdir, "index.js"), `export const build = ${buildCount};\n`);
          NodeFs.writeFileSync(NodePath.join(outdir, "chunks", "dep.js"), "export const dep = true;\n");
          return ToolTest.handle();
        })
      );

      const harness = makeAlchemyHarness({
        dotAlchemy: path.join(workdir, ".alchemy"),
        spawner,
        providers: { bun: { executable: "/fake/bun" } },
      });
      const stackProgram = Build.BunBundle("bundle", {
        entrypoints: ["index.ts"],
        outdir: "dist",
        target: "browser",
        cwd: projectDir,
      });

      const first = yield* harness.deploy("bun-bundle-test", stackProgram);
      assert.strictEqual(buildCount, 1);
      assert.deepStrictEqual(
        first.output.files.map((file) => file.filename),
        ["chunks/dep.js", "index.js"],
      );

      const second = yield* harness.deploy("bun-bundle-test", stackProgram);
      assert.strictEqual(second.plan.resources.bundle?.action, "noop");
      assert.strictEqual(buildCount, 1);

      // Tamper with output file -> triggers rebuild
      const absOutdir = path.resolve(initialCwd, first.output.outdir);
      yield* fs.writeFileString(path.join(absOutdir, "index.js"), "corrupted");
      const third = yield* harness.deploy("bun-bundle-test", stackProgram);
      assert.strictEqual(third.plan.resources.bundle?.action, "update");
      assert.strictEqual(buildCount, 2);

      yield* harness.destroy("bun-bundle-test");
      assert.isFalse(yield* fs.exists(absOutdir));
    }));

  it.effect("composes BunBinary -> MacOSSigned (outfile) -> SbomDocument lazily without requiring unused tools", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-build-alchemy-compose-" });
      const projectDir = path.join(workdir, "pkg");
      const outRoot = path.join(workdir, "out");
      yield* fs.makeDirectory(projectDir, { recursive: true });
      yield* fs.writeFileString(path.join(projectDir, "main.ts"), "console.log('v1');\n");

      const counts = { bun: 0, codesignSign: 0, codesignVerify: 0, syft: 0 };
      const spawner = ToolTest.layer((command) =>
        Effect.sync(() => {
          if (command._tag !== "StandardCommand") return ToolTest.handle();
          if (command.command === "/fake/bun") {
            if (command.args[0] === "--version") return ToolTest.handle({ stdout: "1.4.2\n" });
            counts.bun += 1;
            const outfile = flagValue(command.args, "--outfile=");
            assert.isDefined(outfile);
            const src = NodeFs.readFileSync(path.join(projectDir, "main.ts"), "utf8");
            NodeFs.mkdirSync(NodePath.dirname(outfile), { recursive: true });
            NodeFs.writeFileSync(outfile, elfBytes(`UNSIGNED:${src}`));
            return ToolTest.handle();
          }
          if (command.command === "/fake/codesign") {
            const args = command.args.map(argText);
            if (args.includes("--verify")) {
              counts.codesignVerify += 1;
              return ToolTest.handle();
            }
            counts.codesignSign += 1;
            const target = args[args.length - 1];
            assert.isDefined(target);
            NodeFs.appendFileSync(target, "\n--SIGNED--");
            return ToolTest.handle();
          }
          if (command.command === "/fake/syft") {
            counts.syft += 1;
            const outputSpec = optionValue(command.args, "--output");
            assert.isDefined(outputSpec);
            const eq = outputSpec.indexOf("=");
            const outfile = outputSpec.slice(eq + 1);
            NodeFs.mkdirSync(NodePath.dirname(outfile), { recursive: true });
            NodeFs.writeFileSync(outfile, JSON.stringify({ spdxVersion: "SPDX-2.3", count: counts.syft }));
            return ToolTest.handle();
          }
          return ToolTest.handle({
            stderr: `unexpected tool invocation: ${command.command}`,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(127)),
          });
        })
      );

      const harness = makeAlchemyHarness({
        dotAlchemy: path.join(workdir, ".alchemy"),
        spawner,
        providers: {
          bun: { executable: "/fake/bun" },
          apple: { codesign: { executable: "/fake/codesign" } },
          sbom: { executable: "/fake/syft" },
        },
      });
      const stackProgram = Effect.gen(function*() {
        const binary = yield* Build.BunBinary("binary", {
          entrypoints: ["main.ts"],
          target: "bun-darwin-arm64",
          outfile: path.join(outRoot, "app-unsigned"),
          cwd: projectDir,
        });
        const signed = yield* Build.MacOSSigned("signed", {
          path: binary.path,
          outfile: path.join(outRoot, "app-signed"),
          identity: "Developer ID Application: Test",
        });
        const sbom = yield* Build.SbomDocument("sbom", {
          source: Output.interpolate`file:${signed.path}`,
          format: "spdx-json@2.3",
          outfile: path.join(outRoot, "app.spdx.json"),
          cwd: projectDir,
        });
        return { binary, signed, sbom };
      });

      // 1. Create full pipeline; unused tools (deno, uv, nfpm, signtool, notarytool, stapler) were never resolved
      const first = yield* harness.deploy("compose-test", stackProgram);
      assert.deepStrictEqual(counts, { bun: 1, codesignSign: 1, codesignVerify: 1, syft: 1 });
      assert.notStrictEqual(first.output.binary.sha256, first.output.signed.sha256);
      assert.strictEqual(first.output.sbom.format, "spdx-json@2.3");

      // 2. Second apply: zero churn across all three resources
      const second = yield* harness.deploy("compose-test", stackProgram);
      assert.strictEqual(second.plan.resources.binary?.action, "noop");
      assert.strictEqual(second.plan.resources.signed?.action, "noop");
      assert.strictEqual(second.plan.resources.sbom?.action, "noop");
      assert.deepStrictEqual(counts, { bun: 1, codesignSign: 1, codesignVerify: 1, syft: 1 });

      // 3. Source edit cascades cleanly through binary -> signed -> sbom
      yield* fs.writeFileString(path.join(projectDir, "main.ts"), "console.log('v2');\n");
      const third = yield* harness.deploy("compose-test", stackProgram);
      assert.strictEqual(third.plan.resources.binary?.action, "update");
      assert.deepStrictEqual(counts, { bun: 2, codesignSign: 2, codesignVerify: 2, syft: 2 });
      assert.notStrictEqual(third.output.signed.sha256, first.output.signed.sha256);
      assert.notStrictEqual(third.output.sbom.sha256, first.output.sbom.sha256);

      // 4. Destroy removes all three owned outputs
      yield* harness.destroy("compose-test");
      assert.isFalse(yield* fs.exists(path.join(outRoot, "app-unsigned")));
      assert.isFalse(yield* fs.exists(path.join(outRoot, "app-signed")));
      assert.isFalse(yield* fs.exists(path.join(outRoot, "app.spdx.json")));
    }));

  it.effect(
    "in-place signing preserves external files on destroy and surfaces UserFacing EffectBuildError on failure",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-build-alchemy-inplace-" });
        const macBinary = path.join(workdir, "external-mac");
        const winBinary = path.join(workdir, "external-win.exe");
        yield* fs.writeFileString(macBinary, "MAC-BIN");
        yield* fs.writeFileString(winBinary, "WIN-BIN");

        let failCodesign = false;
        const spawner = ToolTest.layer((command) =>
          Effect.sync(() => {
            if (command._tag !== "StandardCommand") return ToolTest.handle();
            const args = command.args.map(argText);
            if (command.command === "/fake/codesign") {
              if (failCodesign) {
                return ToolTest.handle({
                  stderr: "code object is not signed at all",
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                });
              }
              if (!args.includes("--verify")) {
                const target = args[args.length - 1];
                assert.isDefined(target);
                NodeFs.appendFileSync(target, ":SIGNED");
              }
              return ToolTest.handle();
            }
            if (command.command === "/fake/signtool") {
              if (args[0] === "sign") {
                const target = args[args.length - 1];
                assert.isDefined(target);
                NodeFs.appendFileSync(target, ":AUTHENTICODE");
              }
              return ToolTest.handle();
            }
            return ToolTest.handle();
          })
        );

        const harness = makeAlchemyHarness({
          dotAlchemy: path.join(workdir, ".alchemy"),
          spawner,
          providers: {
            apple: { codesign: { executable: "/fake/codesign" } },
            windows: { executable: "/fake/signtool" },
          },
        });
        const stackProgram = Effect.gen(function*() {
          const mac = yield* Build.MacOSSigned("mac", {
            path: macBinary,
            identity: "Developer ID",
          });
          const win = yield* Build.WindowsSigned("win", {
            path: winBinary,
            credential: { _tag: "Store", thumbprint: "0123456789ABCDEF0123456789ABCDEF01234567" },
          });
          return { mac, win };
        });

        const first = yield* harness.deploy("inplace-test", stackProgram);
        assert.strictEqual(first.output.mac.notarized, false);
        assert.strictEqual(first.output.mac.stapled, false);

        const second = yield* harness.deploy("inplace-test", stackProgram);
        assert.strictEqual(second.plan.resources.mac?.action, "noop");
        assert.strictEqual(second.plan.resources.win?.action, "noop");

        // Destroy leaves externally owned in-place binaries intact
        yield* harness.destroy("inplace-test");
        assert.isTrue(yield* fs.exists(macBinary));
        assert.isTrue(yield* fs.exists(winBinary));

        // Failure surfaces EffectBuildError with Alchemy UserFacingError + Effect ErrorReporter metadata
        failCodesign = true;
        const failed = yield* Effect.exit(
          harness.deploy(
            "inplace-fail-test",
            Build.MacOSSigned("broken", {
              path: macBinary,
              identity: "Broken Identity",
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(failed));
        if (Exit.isFailure(failed)) {
          const failure = Cause.squash(failed.cause);
          assert.isTrue(isUserFacing(failure));
          assert.isTrue(isEffectBuildError(failure));
          if (isEffectBuildError(failure)) {
            assert.strictEqual(failure.step, "sign");
            assert.strictEqual(failure[ErrorReporter.severity], "Error");
            assert.deepStrictEqual(failure[ErrorReporter.attributes], {
              resource: "EffectBuild.MacOSSigned",
              step: "sign",
            });
          }
        }
      }),
  );

  it.effect("DenoBinary, NodeSeaBinary, PythonDistributions, and NfpmPackage reconcile, noop, and destroy cleanly", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-build-alchemy-all-" });
      const projectDir = path.join(workdir, "repo");
      const outRoot = path.join(workdir, "out");
      yield* fs.makeDirectory(projectDir, { recursive: true });
      yield* fs.writeFileString(path.join(projectDir, "main.ts"), "console.log('deno');\n");
      yield* fs.writeFileString(path.join(projectDir, "sea.cjs"), "console.log('sea');\n");
      yield* fs.writeFileString(path.join(projectDir, "nfpm.yaml"), "name: demo\n");
      yield* fs.writeFileString(path.join(projectDir, "pyproject.toml"), "[project]\nname = 'demo'\n");

      const spawns = { deno: 0, node: 0, uv: 0, nfpm: 0 };
      const spawner = ToolTest.layer((command) =>
        Effect.gen(function*() {
          if (command._tag !== "StandardCommand") return ToolTest.handle();
          const args = command.args.map(argText);
          if (command.command === "/fake/deno") {
            spawns.deno += 1;
            const output = optionValue(command.args, "--output");
            assert.isDefined(output);
            yield* fs.makeDirectory(path.dirname(output), { recursive: true });
            yield* fs.writeFile(output, elfBytes("DENO-BINARY"));
            return ToolTest.handle();
          }
          if (command.command === "/fake/node") {
            if (args[0] === "--version") return ToolTest.handle({ stdout: "v26.7.0\n" });
            if (args[0] === "--check") return ToolTest.handle();
            spawns.node += 1;
            const configFile = optionValue(command.args, "--build-sea");
            assert.isDefined(configFile);
            const raw = yield* fs.readFileString(configFile);
            const config = yield* Schema.decodeEffect(SeaConfigOutput)(raw);
            yield* fs.makeDirectory(path.dirname(config.output), { recursive: true });
            yield* fs.writeFile(config.output, elfBytes("NODE-SEA-BINARY"));
            return ToolTest.handle();
          }
          if (command.command === "/fake/uv") {
            spawns.uv += 1;
            const outDir = optionValue(command.args, "--out-dir");
            assert.isDefined(outDir);
            yield* fs.makeDirectory(outDir, { recursive: true });
            yield* fs.writeFileString(path.join(outDir, "demo-0.1.0-py3-none-any.whl"), "WHEEL");
            return ToolTest.handle();
          }
          if (command.command === "/fake/nfpm") {
            spawns.nfpm += 1;
            const target = optionValue(command.args, "--target");
            assert.isDefined(target);
            yield* fs.makeDirectory(path.dirname(target), { recursive: true });
            yield* fs.writeFileString(target, "DEB-PACKAGE");
            return ToolTest.handle();
          }
          return ToolTest.handle();
        }).pipe(Effect.orDie)
      );

      const harness = makeAlchemyHarness({
        dotAlchemy: path.join(workdir, ".alchemy"),
        spawner,
        providers: {
          deno: { executable: "/fake/deno" },
          nodeSea: { executable: "/fake/node" },
          python: { executable: "/fake/uv" },
          nfpm: { executable: "/fake/nfpm" },
        },
      });
      const stackProgram = Effect.gen(function*() {
        const deno = yield* Build.DenoBinary("deno", {
          entrypoint: "main.ts",
          outfile: path.join(outRoot, "deno-bin"),
          target: "x86_64-unknown-linux-gnu",
          cwd: projectDir,
        });
        const sea = yield* Build.NodeSeaBinary("sea", {
          main: "sea.cjs",
          outfile: path.join(outRoot, "sea-bin"),
          cwd: projectDir,
        });
        const py = yield* Build.PythonDistributions("py", {
          project: ".",
          outdir: path.join(outRoot, "py-dist"),
          cwd: projectDir,
        });
        const deb = yield* Build.NfpmPackage("deb", {
          config: "nfpm.yaml",
          format: "deb",
          outfile: path.join(outRoot, "demo.deb"),
          cwd: projectDir,
        });
        return { deno, sea, py, deb };
      });

      const first = yield* harness.deploy("all-tools-test", stackProgram);
      assert.deepStrictEqual(spawns, { deno: 1, node: 1, uv: 1, nfpm: 1 });
      assert.strictEqual(first.output.deno.target, "x86_64-unknown-linux-gnu");
      assert.strictEqual(first.output.deb.format, "deb");
      assert.deepStrictEqual(
        first.output.py.files.map((file) => file.filename),
        ["demo-0.1.0-py3-none-any.whl"],
      );

      const second = yield* harness.deploy("all-tools-test", stackProgram);
      assert.strictEqual(second.plan.resources.deno?.action, "noop");
      assert.strictEqual(second.plan.resources.sea?.action, "noop");
      assert.strictEqual(second.plan.resources.py?.action, "noop");
      assert.strictEqual(second.plan.resources.deb?.action, "noop");
      assert.deepStrictEqual(spawns, { deno: 1, node: 1, uv: 1, nfpm: 1 });

      yield* harness.destroy("all-tools-test");
      assert.isFalse(yield* fs.exists(path.join(outRoot, "deno-bin")));
      assert.isFalse(yield* fs.exists(path.join(outRoot, "sea-bin")));
      assert.isFalse(yield* fs.exists(path.join(outRoot, "py-dist")));
      assert.isFalse(yield* fs.exists(path.join(outRoot, "demo.deb")));
    }));
});
