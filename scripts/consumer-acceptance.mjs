import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { npm, pack, readCandidate } from "./release-packages.mjs";

const temporary = await mkdtemp(join(tmpdir(), "effect-build-consumer-"));
const supplied = process.argv.slice(2);
if (supplied[0] === "--candidate") supplied.shift();
if (supplied.length > 1) throw new Error("usage: node scripts/consumer-acceptance.mjs [candidate-directory]");
const packed = supplied[0] === undefined ? join(temporary, "packed") : resolve(supplied[0]);
const candidate = supplied[0] === undefined ? await pack(packed) : await readCandidate(packed);
const effect = process.env.CONSUMER_EFFECT ?? "4.2.0";
const alchemy = process.env.CONSUMER_ALCHEMY ?? "2.0.0-beta.88";
const typescript = process.env.CONSUMER_TYPESCRIPT ?? "5.9.3";
const nodeTypes = process.env.CONSUMER_NODE_TYPES ?? "24.3.0";
const bunPlatform = process.env.CONSUMER_BUN_PLATFORM === "true";
const skipLibCheck = process.env.CONSUMER_SKIP_LIB_CHECK === "true";
const imports = (names) =>
  names.map((name, index) => `import * as entry${index} from ${JSON.stringify(name)};\nvoid entry${index};`).join("\n");

const inspectInstalledPackages = async (directory, items) => {
  const exports = [];
  for (const item of items) {
    const packageRoot = join(directory, "node_modules", item.name);
    const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
    assert.ok(manifest.peerDependencies?.effect, `${item.name} needs an Effect peer`);
    for (const name of Object.keys(manifest.exports)) {
      exports.push(name === "." ? item.name : `${item.name}${name.slice(1)}`);
    }
    for (const entry of await readdir(join(packageRoot, "dist"), { recursive: true })) {
      if (!entry.endsWith(".map")) continue;
      const map = JSON.parse(await readFile(join(packageRoot, "dist", entry), "utf8"));
      for (const [index, source] of map.sources.entries()) {
        if (map.sourcesContent?.[index] !== undefined) continue;
        await assert.doesNotReject(readFile(resolve(packageRoot, "dist", entry, "..", map.sourceRoot ?? "", source)));
      }
    }
  }
  return exports;
};

const writeTsConfig = (directory, files, extraOptions = {}) =>
  writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck,
        noEmit: true,
        types: ["node"],
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        ...extraOptions,
      },
      files,
    }),
  );

try {
  const runner = bunPlatform ? process.env.EFFECT_BUILD_BUN ?? "bun" : process.execPath;
  const platformExtras = bunPlatform
    ? [`@effect/platform-bun@${effect}`, `bun-types@${process.env.CONSUMER_BUN_TYPES ?? "1.4.2"}`]
    : [];

  // 1. Pure Effect consumer (ZERO Alchemy installed)
  const purePackages = candidate.packages.filter((item) => item.name !== "effect-build-alchemy");
  const pureDirectory = join(temporary, "installed-pure");
  await mkdir(pureDirectory);
  await writeFile(join(pureDirectory, "package.json"), JSON.stringify({ private: true, type: "module" }));
  await npm([
    "install",
    "--strict-peer-deps",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    ...purePackages.map((item) => join(packed, item.filename)),
    `typescript@${typescript}`,
    `@types/node@${nodeTypes}`,
    `effect@${effect}`,
    `@effect/platform-node@${effect}`,
    `@effect/platform-node-shared@${effect}`,
    ...platformExtras,
  ], { cwd: pureDirectory });
  await assert.rejects(readFile(join(pureDirectory, "node_modules/alchemy/package.json"), "utf8"));
  const pureExports = await inspectInstalledPackages(pureDirectory, purePackages);

  const pureSource = `${imports(pureExports)}
import { Effect, Redacted, Scope, Sink } from "effect";
import { ChildProcess } from "effect/process";
import { Atomic, Digest, Tool } from "effect-build";
import { Bun } from "effect-build-bun";
import { Deno } from "effect-build-deno";
import { Git } from "effect-build-git";
import { NodeSea } from "effect-build-node-sea";
import { Npm } from "effect-build-npm";
import { Python } from "effect-build-python";
declare const bun: Bun["Service"];
declare const deno: Deno["Service"];
declare const git: Git["Service"];
declare const npmTool: Npm["Service"];
declare const python: Python["Service"];
declare const sea: NodeSea["Service"];
declare const tool: Tool.Tool;
const withoutServices = <A, E>(effect: Effect.Effect<A, E>) => effect;
withoutServices(bun.build({ entrypoints: ["main.ts"], outdir: "out", target: "bun" }));
withoutServices(bun.compile({ entrypoints: ["main.ts"], outfile: "app", target: "bun-linux-x64", atomic: true }));
withoutServices(bun.pack({ directory: ".", outdir: "dist" }));
withoutServices(sea.assemble({ main: "main.cjs", outfile: "app", atomic: true }));
withoutServices(git.inspect({ directory: "." }));
withoutServices(npmTool.pack({ directory: ".", outdir: "dist" }));
withoutServices(python.publish({ files: ["dist/*.whl"], token: Redacted.make("tok") }));
withoutServices(tool.run(ChildProcess.make(tool.executable, ["--version"]), Sink.drain, { timeout: "5 seconds" }));
const session: Effect.Effect<unknown, Tool.ToolError, Scope.Scope> = tool.session(ChildProcess.make(tool.executable));
withoutServices(Effect.scoped(session));
void deno;
void Atomic.exclusiveDirectory;
void Digest.sriSha512;
void Tool.Defaults;
void Tool.display;
`;
  await writeFile(join(pureDirectory, "consumer.ts"), pureSource);
  await writeTsConfig(pureDirectory, ["consumer.ts"]);
  execFileSync(process.execPath, [join(pureDirectory, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"], {
    cwd: pureDirectory,
    stdio: "inherit",
  });
  await writeFile(
    join(pureDirectory, "consumer.mjs"),
    `${imports(pureExports)}
import assert from "node:assert/strict";
import { Effect, FileSystem, Redacted, Schema } from "effect";
import { ChildProcess } from "effect/process";
${
      bunPlatform
        ? 'import { BunServices as Services } from "@effect/platform-bun";'
        : 'import { NodeServices as Services } from "@effect/platform-node";'
    }
import { resolve } from "node:path";
import { Atomic, Digest, Environment, Tool } from "effect-build";
const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem;
  const node = yield* Tool.make("node", { executable: process.execPath });
  const version = yield* node.run(ChildProcess.make(node.executable, ["--version"], { stdin: "ignore" }), node.text({ maxBytes: "4 KiB" }));
  assert.match(version.trim(), /^v?\\d+\\.\\d+\\.\\d+/);
  const failure = yield* node.run(ChildProcess.make(node.executable, ["-e", "process.stderr.write(process.argv[1]);process.exitCode=7", Redacted.make("consumer-secret")], { stdin: "ignore" }), node.text({ maxBytes: "4 KiB" })).pipe(Effect.flip);
  assert.equal(failure.reason._tag, "Exit");
  assert.equal(failure.reason.stderr, "<redacted>");
  assert.equal(Tool.display(["--token", Redacted.make("consumer-secret")]), "--token <redacted>");
  const file = yield* Atomic.file("published.txt", (staged) => fs.writeFileString(staged, "installed consumer\\n"));
  assert.equal(file, resolve("published.txt"));
  const dir = yield* Atomic.exclusiveDirectory("published-dir", (staged) => fs.writeFileString(resolve(staged, "ok.txt"), "ok"));
  assert.equal(dir.directory, resolve("published-dir"));
  const hash = yield* Digest.sha256(file);
  assert.match(hash, /^[a-f0-9]{64}$/);
  const sri = yield* Digest.sriSha512(file);
  assert.match(sri, /^sha512-/);
  yield* Digest.verifySriSha512(file, sri);
  const safe = ChildProcess.make(node.executable, [], { env: { SECRET: "remove" } }).pipe(Environment.scrub({ ONLY: "kept" }));
  assert.equal(safe.options.extendEnv, false);
  assert.deepEqual(safe.options.env, { ONLY: "kept" });
  const decoded = yield* node.decode(Schema.Int)(12);
  assert.equal(decoded, 12);
});
await Effect.runPromise(program.pipe(Effect.provide(Services.layer)));
`,
  );
  execFileSync(runner, ["consumer.mjs"], { cwd: pureDirectory, stdio: "inherit" });

  // 2. Alchemy provider consumer (all packages + alchemy peer)
  const alchemyPackage = candidate.packages.find((item) => item.name === "effect-build-alchemy");
  assert.ok(alchemyPackage, "expected effect-build-alchemy in release candidate");
  const alchemyDirectory = join(temporary, "installed-alchemy");
  await mkdir(alchemyDirectory);
  await writeFile(join(alchemyDirectory, "package.json"), JSON.stringify({ private: true, type: "module" }));
  await npm([
    "install",
    "--strict-peer-deps",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    ...candidate.packages.map((item) => join(packed, item.filename)),
    `alchemy@${alchemy}`,
    `typescript@${typescript}`,
    `@types/node@${nodeTypes}`,
    `effect@${effect}`,
    `@effect/platform-node@${effect}`,
    `@effect/platform-node-shared@${effect}`,
    ...platformExtras,
  ], { cwd: alchemyDirectory });
  const alchemyExports = await inspectInstalledPackages(alchemyDirectory, [alchemyPackage]);
  const alchemySource = `${imports(alchemyExports)}
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Effect } from "effect";
import * as Build from "effect-build-alchemy";

export const stack = Alchemy.Stack(
  "consumer-alchemy",
  {
    providers: Build.providers(),
    state: Alchemy.inMemoryState(),
  },
  Effect.gen(function*() {
    const binary = yield* Build.BunBinary("cli", {
      entrypoints: ["src/cli.ts"],
      target: "bun-linux-x64",
      outfile: "dist/cli",
    });
    const signed = yield* Build.MacOSSigned("signed", {
      path: binary.path,
      outfile: "dist/cli-signed",
      identity: "Developer ID",
    });
    const sbom = yield* Build.SbomDocument("sbom", {
      source: Output.interpolate\`file:\${signed.path}\`,
      format: "spdx-json@2.3",
      outfile: "dist/cli.spdx.json",
    });
    return { binary, signed, sbom };
  }),
);
`;
  await writeFile(join(alchemyDirectory, "consumer-alchemy.ts"), alchemySource);
  await writeTsConfig(alchemyDirectory, ["consumer-alchemy.ts"], {
    // Alchemy's published declarations reference optional peer types (react, ws) when skipLibCheck is false.
    skipLibCheck: true,
  });
  execFileSync(process.execPath, [join(alchemyDirectory, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"], {
    cwd: alchemyDirectory,
    stdio: "inherit",
  });
  await writeFile(
    join(alchemyDirectory, "consumer-alchemy.mjs"),
    `${imports(alchemyExports)}
import assert from "node:assert/strict";
import * as Build from "effect-build-alchemy";
assert.equal(typeof Build.providers, "function");
assert.equal(typeof Build.BunBinary, "function");
assert.equal(typeof Build.SbomDocument, "function");
assert.equal(typeof Build.MacOSSigned, "function");
assert.equal(typeof Build.WindowsSigned, "function");
`,
  );
  execFileSync(runner, ["consumer-alchemy.mjs"], { cwd: alchemyDirectory, stdio: "inherit" });

  console.log(
    `Installed consumer passed: pure=${purePackages.length} packages/${pureExports.length} entrypoints (skipLibCheck=${skipLibCheck}, zero alchemy) + alchemy=${alchemyExports.length} entrypoints (alchemy@${alchemy}), TypeScript ${typescript}, Effect ${effect}`,
  );
} finally {
  await rm(temporary, { recursive: true, force: true });
}
