import { Bytes, Effect, ErrorReporter, FileSystem, Option, Schema } from "effect";
import { Hex } from "effect/encoding";

export class ExecutableError extends Schema.TaggedError<ExecutableError>()("ExecutableError", {
  path: Schema.String,
  magic: Schema.String,
}) {
  override readonly [ErrorReporter.severity] = "Error" as const;
  override get [ErrorReporter.attributes](): Readonly<Record<string, unknown>> {
    return { path: this.path, magic: this.magic };
  }
  override get message(): string {
    return `${this.path} is not a native executable (magic ${this.magic})`;
  }
}

const nativeHeaders: ReadonlyArray<Uint8Array> = [
  Uint8Array.of(0x7f, 0x45, 0x4c, 0x46), // ELF
  Uint8Array.of(0xfe, 0xed, 0xfa, 0xce), // Mach-O 32-bit BE
  Uint8Array.of(0xce, 0xfa, 0xed, 0xfe), // Mach-O 32-bit LE
  Uint8Array.of(0xfe, 0xed, 0xfa, 0xcf), // Mach-O 64-bit BE
  Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe), // Mach-O 64-bit LE
  Uint8Array.of(0xca, 0xfe, 0xba, 0xbe), // Mach-O fat 32-bit BE
  Uint8Array.of(0xbe, 0xba, 0xfe, 0xca), // Mach-O fat 32-bit LE
  Uint8Array.of(0xca, 0xfe, 0xba, 0xbf), // Mach-O fat 64-bit BE
  Uint8Array.of(0xbf, 0xba, 0xfe, 0xca), // Mach-O fat 64-bit LE
];

const pePrefix = Uint8Array.of(0x4d, 0x5a);

const isNativeHeader = (header: Uint8Array): boolean =>
  header.length === 4
  && (nativeHeaders.some((candidate) => Bytes.Equivalence(header, candidate))
    || Bytes.Equivalence(header.subarray(0, 2), pePrefix));

/**
 * Checks only four native-header bytes; this does not establish the target or executable validity.
 * As an `Atomic.file` check it reads the staged file and reports the destination path.
 */
export const checkNative = Effect.fn("Executable.checkNative")(
  function*(path: string, reportedPath: string = path) {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.open(path);
    const bytes = Option.getOrElse(yield* file.readAlloc(4), () => new Uint8Array());
    if (!isNativeHeader(bytes)) {
      return yield* ExecutableError.make({ path: reportedPath, magic: Hex.encode(bytes) });
    }
  },
  Effect.scoped,
);
