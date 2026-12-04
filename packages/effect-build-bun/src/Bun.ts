import type { Config } from "effect";
import { ByteSize, Config as C, Context, Effect, FileSystem, Layer, Path, Schema, SemVer, Sink } from "effect";
import * as Atomic from "effect-build/Atomic";
import * as Digest from "effect-build/Digest";
import type * as Environment from "effect-build/Environment";
import * as Executable from "effect-build/Executable";
import * as Tool from "effect-build/Tool";
import { ChildProcess } from "effect/process";

const Common = {
  entrypoints: Schema.NonEmptyArray(Schema.String),
  minify: Schema.optionalKey(Schema.Boolean),
  external: Schema.optionalKey(Schema.Array(Schema.String)),
  extraArgs: Schema.optionalKey(Schema.Array(Schema.String)),
  cwd: Schema.optionalKey(Schema.String),
  /** `Redacted` values stay redacted in `ChildProcess` and are scrubbed from failure diagnostics and live taps. */
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Redacted(Schema.String)]))),
  extendEnv: Schema.optionalKey(Schema.Boolean),
  /** Stage beside the destination and rename the produced files. Default false. */
  atomic: Schema.optionalKey(Schema.Boolean),
};

export const BuildInput = Schema.Struct({
  ...Common,
  outdir: Schema.String,
  target: Schema.Literals(["bun", "node", "browser"]),
});
export type BuildInput = typeof BuildInput.Type;

export const CompileInput = Schema.Struct({
  ...Common,
  outfile: Schema.String,
  /** Bun's native spelling, for example `bun-linux-x64`. */
  target: Schema.String,
});
export type CompileInput = typeof CompileInput.Type;

export interface PackInput {
  readonly directory: string;
  readonly outdir: string;
  readonly cwd?: string | undefined;
  readonly env?: Environment.Variables | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
}

const NpmPackageName = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u)),
);

const PackageManifest = Schema.fromJsonString(Schema.Struct({
  name: NpmPackageName,
  version: Schema.SemVerFromString,
}));

const ManifestFile = Schema.Struct({
  type: Schema.Literal("File"),
  size: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1024 * 1024 }))),
});

const PackedFile = Schema.Struct({
  type: Schema.Literal("File"),
  size: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 128 * 1024 * 1024 }))),
});

export class PackedArchive extends Schema.Class<PackedArchive>("Bun.PackedArchive")({
  name: Schema.NonEmptyString,
  version: Schema.SemVerFromString,
  filename: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  size: Schema.Int,
  integrity: Digest.SriIntegrity,
}) {}

const flags = (input: BuildInput | CompileInput) => [
  ...(input.extraArgs ?? []),
  ...(input.minify === true ? ["--minify"] : []),
  ...(input.external ?? []).map((name) => `--external=${name}`),
];

export interface Options {
  readonly executable?: string | undefined;
  readonly mapCommand?: Tool.Options["mapCommand"];
}

export class Bun extends Context.Service<Bun>()("effect-build-bun/Bun", {
  make: Effect.fn("Bun.make")(function*(options: Options = {}) {
    const tool = yield* Tool.make("bun", {
      executable: options.executable,
      mapCommand: options.mapCommand,
      version: {
        args: ["--version"],
        range: ">=1.3.0 <1.5.0",
      },
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* Atomic.context;
    const bun = (input: BuildInput | CompileInput, args: ReadonlyArray<string>, hooks?: Tool.CallHooks) =>
      tool.run(
        ChildProcess.make(tool.executable, ["build", ...flags(input), ...args, "--", ...input.entrypoints], {
          cwd: input.cwd,
          env: input.env === undefined ? undefined : { ...input.env },
          extendEnv: input.extendEnv,
          stdin: "ignore",
        }),
        Sink.drain,
        hooks,
      );
    return {
      /** Bundles into the absolute output directory. Atomic publication is opt-in. */
      build: Effect.fn("Bun.build")(function*(input: BuildInput, hooks?: Tool.CallHooks) {
        const outdir = path.resolve(input.cwd ?? ".", input.outdir);
        const produce = (dir: string) => bun(input, [`--target=${input.target}`, `--outdir=${dir}`], hooks);
        if (input.atomic === true) return yield* Atomic.directory(outdir, produce);
        yield* produce(outdir);
        return outdir;
      }, Effect.provideContext(platform)),
      /** Compiles an executable; Windows targets append `.exe` when needed. */
      compile: Effect.fn("Bun.compile")(function*(input: CompileInput, hooks?: Tool.CallHooks) {
        const requested = path.resolve(input.cwd ?? ".", input.outfile);
        const outfile = input.target.startsWith("bun-windows-") && !requested.endsWith(".exe")
          ? `${requested}.exe`
          : requested;
        const produce = (file: string) =>
          bun(input, ["--compile", `--target=${input.target}`, `--outfile=${file}`], hooks);
        if (input.atomic === true) return yield* Atomic.file(outfile, produce, { check: Executable.checkNative });
        yield* produce(outfile);
        return outfile;
      }, Effect.provideContext(platform)),
      /** Packs an npm tarball via `bun pm pack`, translating workspace dependency ranges. */
      pack: Effect.fn("Bun.pack")(function*(input: PackInput, hooks?: Tool.CallHooks) {
        const base = input.cwd ?? ".";
        const directory = path.resolve(base, input.directory);
        const outdir = path.resolve(base, input.outdir);
        const manifestPath = path.join(directory, "package.json");
        const initial = yield* fs.stat(manifestPath);
        yield* tool.decode(ManifestFile)({
          type: initial.type,
          size: Number(ByteSize.toBigInt(initial.size)),
        });
        const metadata = yield* tool.decode(PackageManifest)(yield* fs.readFileString(manifestPath));
        const versionString = SemVer.format(metadata.version);
        const filename = `${metadata.name.replace(/^@/u, "").replace("/", "-")}-${versionString}.tgz`;
        const outfile = path.join(outdir, filename);
        yield* fs.makeDirectory(outdir, { recursive: true });
        const canonicalOutfile = path.join(yield* fs.realPath(outdir), filename);
        const stdout = yield* tool.run(
          ChildProcess.make(
            tool.executable,
            ["pm", "pack", ...(input.extraArgs ?? []), "--filename", outfile, "--quiet", "--ignore-scripts"],
            {
              cwd: directory,
              env: input.env === undefined ? undefined : { ...input.env },
              extendEnv: input.extendEnv,
              stdin: "ignore",
            },
          ),
          tool.text({ maxBytes: "4 KiB" }),
          hooks,
        );
        const expectedStdout = outfile === canonicalOutfile
          ? Schema.Literal(outfile)
          : Schema.Literals([outfile, canonicalOutfile]);
        yield* tool.decode(expectedStdout)(stdout.trim());
        yield* tool.decode(Schema.Literal(canonicalOutfile))(yield* fs.realPath(outfile));
        const info = yield* fs.stat(outfile);
        const file = yield* tool.decode(PackedFile)({
          type: info.type,
          size: Number(ByteSize.toBigInt(info.size)),
        });
        const integrity = yield* Digest.sriSha512(outfile);
        return PackedArchive.make({
          name: metadata.name,
          version: metadata.version,
          filename,
          path: outfile,
          size: file.size,
          integrity,
        });
      }, Effect.provideContext(platform)),
    };
  }),
}) {
  static readonly layer = (options?: Options) => Layer.effect(this, this.make(options));
  static readonly layerConfig = (options: Config.Wrap<Options>) =>
    Layer.effect(this, Effect.flatMap(C.unwrap(options), (values) => this.make(values)));
}
