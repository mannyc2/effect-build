/** Resolved native tools with checked runs, streams and caller-owned sessions. */
import {
  Config,
  Context,
  Duration,
  Effect,
  ErrorReporter,
  Fiber,
  FileSystem,
  Match,
  Option,
  Path,
  Redactable,
  Result,
  Schema,
  SemVer,
  SemVerRange,
  Sink,
  Stream,
} from "effect";
import type { ByteSize, PlatformError, Redacted, Scope } from "effect";
import { dual, identity } from "effect/Function";
import { ChildProcess, ChildProcessSpawner, CommandLine } from "effect/process";
import { describeIssue } from "./internal/Output.js";
import { collectRedacted, commandOutputFds, resolveByteBound, resolveDuration, sanitize } from "./internal/Process.js";
import { createStderrCollector, tapStdoutLines } from "./internal/Stderr.js";
import type { StderrCollector } from "./internal/Stderr.js";

/** No runnable executable was found on PATH. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  executable: Schema.String,
}) {
  override get message(): string {
    return "was not found on PATH";
  }
}

/** The process could not start, or reading, writing or waiting on it failed. */
export class Process extends Schema.TaggedError<Process>()("Process", {
  /** The platform error's message without argv, such as `NotFound: ChildProcess.spawn (ffprobe): spawn ffprobe ENOENT`. */
  detail: Schema.String,
  /** The platform's PlatformError, rebuilt without argv or environment values. */
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `process failed: ${this.detail}`;
  }
}

/** The process exited with a code the command does not accept. */
export class Exit extends Schema.TaggedError<Exit>()("Exit", {
  code: Schema.Int,
  // Bounded tail of piped stderr, with the command's redacted values removed.
  stderr: Schema.String,
}) {
  override get message(): string {
    return this.stderr === "" ? `exited with code ${this.code}` : `exited with code ${this.code}: ${this.stderr}`;
  }
}

/** The process did not finish within its declared timeout. */
export class TimedOut extends Schema.TaggedError<TimedOut>()("TimedOut", {
  timeout: Schema.String,
  // Bounded tail of piped stderr observed before termination, with redacted values removed.
  stderr: Schema.String,
}) {
  override get message(): string {
    return this.stderr === ""
      ? `timed out after ${this.timeout}`
      : `timed out after ${this.timeout}: ${this.stderr}`;
  }
}

/** The tool's output did not decode. */
export class Output extends Schema.TaggedError<Output>()("Output", {
  /** Schema paths and expectations, such as `Expected string at status`, without output values or output-derived keys. */
  detail: Schema.String,
}) {
  override get message(): string {
    return `produced output that did not decode: ${this.detail}`;
  }
}

/** The tool's output, or one line of it, exceeded a declared bound. */
export class Limit extends Schema.TaggedError<Limit>()("Limit", {
  unit: Schema.Literals(["output", "line"]),
  maxBytes: Schema.Int,
}) {
  override get message(): string {
    return `${this.unit === "line" ? "an output line" : "output"} exceeded ${this.maxBytes} bytes`;
  }
}

export const ToolErrorReason = Schema.Union([NotFound, Process, Exit, TimedOut, Output, Limit]);
export type ToolErrorReason = typeof ToolErrorReason.Type;

export class ToolError extends Schema.TaggedError<ToolError>()("ToolError", {
  tool: Schema.String,
  reason: ToolErrorReason,
}) implements Redactable.Redactable {
  override readonly [ErrorReporter.severity] = "Error" as const;
  override get [ErrorReporter.attributes](): Readonly<Record<string, unknown>> {
    return Match.value(this.reason).pipe(
      Match.tag("Exit", (reason) => ({ tool: this.tool, reason: reason._tag, exitCode: reason.code })),
      Match.tag("TimedOut", (reason) => ({ tool: this.tool, reason: reason._tag, timeout: reason.timeout })),
      Match.orElse((reason) => ({ tool: this.tool, reason: reason._tag })),
    );
  }
  [Redactable.symbolRedactable](_context: Context.Context<never>): unknown {
    return { _tag: this._tag, tool: this.tool, reason: this.reason._tag, message: this.message };
  }
  override get message(): string {
    return `${this.tool} ${this.reason.message}`;
  }
}

/** Runtime defaults for `Tool` runs, overridable via `Effect.provideService(Tool.Defaults, ...)`. */
export interface Defaults {
  readonly stderrTailBytes: ByteSize.Input;
  readonly killGracePeriod: Duration.Input;
  readonly defaultTimeout?: Duration.Input | undefined;
}

export const Defaults: Context.Reference<Defaults> = Context.Reference<Defaults>("effect-build/Tool/Defaults", {
  defaultValue: () => ({
    stderrTailBytes: "8 KiB",
    killGracePeriod: "1 second",
  }),
});

/** Per-call execution hooks accepted by `Tool.run`, `Tool.stream`, and toolchain bindings. */
export interface CallHooks {
  /** Bounded wall timeout; sends SIGTERM then SIGKILL after `Tool.Defaults.killGracePeriod`. */
  readonly timeout?: Duration.Input | undefined;
  /** Optional redacted live stdout line callback (for example, build progress logs). */
  readonly onStdoutLine?: ((line: string) => Effect.Effect<void>) | undefined;
  /** Optional redacted live stderr line callback (for example, build progress logs). */
  readonly onStderrLine?: ((line: string) => Effect.Effect<void>) | undefined;
}

export interface RunOptions extends CallHooks {
  /** Exit codes that count as success. Default `[0]`. */
  readonly exitCodes?: ReadonlyArray<number> | undefined;
  /** Additional values revealed into argv or env; removed from stderr tails and live line taps. */
  readonly redact?: ReadonlyArray<Redacted.Redacted<string>> | undefined;
  /** Bytes of piped stderr kept for Exit and TimedOut reasons. Default from `Tool.Defaults` ("8 KiB"). */
  readonly stderrTailBytes?: ByteSize.Input | undefined;
}

/** Safe redacted display string for a command via `effect/process/CommandLine.display`. */
export const display: {
  (options?: { readonly format?: CommandLine.Format | undefined }): (words: ReadonlyArray<CommandLine.Word>) => string;
  (words: ReadonlyArray<CommandLine.Word>, options?: { readonly format?: CommandLine.Format | undefined }): string;
} = dual(
  (args) => Array.isArray(args[0]),
  (words: ReadonlyArray<CommandLine.Word>, options?: { readonly format?: CommandLine.Format | undefined }): string =>
    CommandLine.display(words, options),
);

/** A resolved tool. Its functions capture the spawner, so they require no service. */
export interface Tool {
  readonly name: string;
  readonly executable: string;
  /** Parsed semantic version observed by the optional startup version probe, if any. */
  readonly version: SemVer.SemVer | undefined;
  /**
   * Spawns `command`, reads stdout through `output` and then drains the rest,
   * drains piped stderr into a bounded tail, enforces any declared timeout, and
   * checks the exit code. A process exit never cancels unread output.
   */
  readonly run: <A, E = never>(
    command: ChildProcess.Command,
    output: Sink.Sink<A, Uint8Array, Uint8Array, E>,
    options?: RunOptions,
  ) => Effect.Effect<A, ToolError | E>;
  /**
   * Spawns `command` when the stream is consumed. Emits `events(stdout)`, then
   * drains the rest of stdout, enforces any declared timeout, and checks the
   * exit code before it ends.
   */
  readonly stream: <A, E = never>(
    command: ChildProcess.Command,
    events: (stdout: Stream.Stream<Uint8Array, ToolError>) => Stream.Stream<A, E>,
    options?: RunOptions,
  ) => Stream.Stream<A, ToolError | E>;
  /**
   * Spawns `command` in the caller's Scope and returns the platform's handle
   * type. Its PlatformErrors are rebuilt without argv; the platform's own
   * errors embed the whole command line.
   */
  readonly session: (
    command: ChildProcess.Command,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, ToolError, Scope.Scope>;
  /** Collects UTF-8 text, failing with Limit past `maxBytes`. */
  readonly text: (
    options: { readonly maxBytes: ByteSize.Input },
  ) => Sink.Sink<string, Uint8Array, Uint8Array, ToolError>;
  /** Splits UTF-8 lines (LF or CRLF), flushing a final unterminated line; Limit past `maxLineBytes`. */
  readonly lines: (
    options: { readonly maxLineBytes: ByteSize.Input },
  ) => <E, R>(self: Stream.Stream<Uint8Array, E, R>) => Stream.Stream<string, E | ToolError, R>;
  /** Decodes tool output, failing with Output. */
  readonly decode: <S extends Schema.Constraint>(
    schema: S,
  ) => (input: unknown) => Effect.Effect<S["Type"], ToolError, S["DecodingServices"]>;
  /** Safe redacted display string for a command via `effect/process/CommandLine.display`. */
  readonly display: (
    words: ReadonlyArray<CommandLine.Word>,
    options?: { readonly format?: CommandLine.Format | undefined },
  ) => string;
}

export interface VersionProbe {
  /** Arguments that print the version, such as `["--version"]`. Run with stdin ignored and a 10-second deadline. */
  readonly args: ReadonlyArray<string>;
  /** Tested semantic version range (`effect/SemVerRange`); logs one warning outside range, never fails. */
  readonly range: SemVerRange.Input;
  /** Optional custom extractor when the tool prints surrounding text or a non-strict version. */
  readonly parse?: ((output: string) => SemVer.SemVer | undefined) | undefined;
}

export interface Options {
  /** Used exactly as given; skips the PATH search. */
  readonly executable?: string | undefined;
  /** Probe once here; log one warning outside the tested range, or if the probe fails or times out. Never fails. */
  readonly version?: VersionProbe | undefined;
  /**
   * Applied to every command this tool runs, including the version probe, after it is rendered. Use it for native
   * options a binding does not expose, such as `killSignal`, or for `Environment.scrub`, which replaces the whole
   * environment, including values a binding adds.
   */
  readonly mapCommand?: ((command: ChildProcess.Command) => ChildProcess.Command) | undefined;
}

const findOnPath = Effect.fnUntraced(function*(name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const windows = path.sep === "\\";
  const value = yield* Config.String("PATH").pipe(Config.orElse(() => Config.String("Path")));
  // Windows launches only executables without a shell; batch and script shims need an explicit command.
  const names = windows ? [name.toLowerCase().endsWith(".exe") ? name : `${name}.exe`] : [name];
  const candidates = value.split(windows ? ";" : ":").filter((directory) => directory.length > 0)
    .flatMap((directory) => names.map((file) => path.resolve(directory, file)));
  const found = yield* Effect.findFirst(candidates, (candidate) =>
    fs.stat(candidate).pipe(
      Effect.map((info) => info.type === "File" && (windows || (info.mode & 0o111) !== 0)),
      Effect.orElseSucceed(() => false),
    ));
  return yield* Effect.fromOption(found).pipe(
    Effect.mapError(() => ToolError.make({ tool: name, reason: NotFound.make({ executable: name }) })),
  );
});

const defaultParseVersion = (output: string): SemVer.SemVer | undefined => {
  const full =
    /(?:^|[^\w.-])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/u
      .exec(output);
  if (full?.[1] !== undefined) {
    const parsed = SemVer.parse(full[1]);
    if (Result.isSuccess(parsed)) return parsed.success;
  }
  const majorMinor = /(?:^|[^\w.-])v?(\d+\.\d+)(?=$|[^\w.-])/u.exec(output);
  if (majorMinor?.[1] !== undefined) {
    const parsed = SemVer.parse(`${majorMinor[1]}.0`);
    if (Result.isSuccess(parsed)) return parsed.success;
  }
  return undefined;
};

const makeTool = (
  name: string,
  executable: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  mapCommand: (command: ChildProcess.Command) => ChildProcess.Command,
  version: SemVer.SemVer | undefined,
): Tool => {
  const processError = (cause: PlatformError.PlatformError) =>
    ToolError.make({ tool: name, reason: Process.make({ detail: cause.message, cause }) });
  const limit = (unit: "output" | "line", maxBytes: number) =>
    ToolError.make({ tool: name, reason: Limit.make({ unit, maxBytes }) });

  const session = Effect.fnUntraced(function*(command: ChildProcess.Command) {
    const scrub = sanitize(command);
    const handle = yield* spawner.spawn(command).pipe(Effect.mapError(scrub), Effect.mapError(processError));
    return ChildProcessSpawner.makeHandle({
      pid: handle.pid,
      exitCode: Effect.mapError(handle.exitCode, scrub),
      exitStatus: Effect.mapError(handle.exitStatus, scrub),
      isRunning: Effect.mapError(handle.isRunning, scrub),
      kill: (options) => Effect.mapError(handle.kill(options), scrub),
      stdin: Sink.mapError(handle.stdin, scrub),
      stdout: Stream.mapError(handle.stdout, scrub),
      stderr: Stream.mapError(handle.stderr, scrub),
      all: Stream.mapError(handle.all, scrub),
      getInputFd: (fd) => Sink.mapError(handle.getInputFd(fd), scrub),
      getOutputFd: (fd) => Stream.mapError(handle.getOutputFd(fd), scrub),
      unref: Effect.mapError(handle.unref, scrub).pipe(Effect.map((reref) => Effect.mapError(reref, scrub))),
    });
  });

  const checkExit = Effect.fnUntraced(function*(code: number, stderr: string, options?: RunOptions) {
    if (!(options?.exitCodes ?? [0]).includes(code)) {
      return yield* ToolError.make({ tool: name, reason: Exit.make({ code, stderr }) });
    }
  });

  const outputs = Effect.fnUntraced(
    function*(
      command: ChildProcess.Command,
      handle: ChildProcessSpawner.ChildProcessHandle,
      collector: StderrCollector,
    ) {
      const [tail] = yield* Effect.all([
        collector.consume(Stream.mapError(handle.stderr, processError)),
        Effect.forEach(
          commandOutputFds(command),
          (fd) => Stream.runDrain(Stream.mapError(handle.getOutputFd(fd), processError)),
          { concurrency: "unbounded", discard: true },
        ),
      ], { concurrency: "unbounded" });
      return tail;
    },
  );

  const resolveRunConfig = Effect.fnUntraced(function*(options?: RunOptions) {
    const defaults = yield* Defaults;
    const tailBytes = yield* (
      options?.stderrTailBytes !== undefined
        ? resolveByteBound(options.stderrTailBytes, "stderrTailBytes")
        : resolveByteBound(defaults.stderrTailBytes, "stderrTailBytes")
    );
    const killGracePeriod = yield* resolveDuration(defaults.killGracePeriod, "killGracePeriod");
    const timeoutInput = options?.timeout ?? defaults.defaultTimeout;
    const timeout = timeoutInput === undefined ? undefined : yield* resolveDuration(timeoutInput, "timeout");
    return { tailBytes, killGracePeriod, timeout };
  });

  const run: Tool["run"] = Effect.fn("Tool.run")(
    function*<A, E>(
      command: ChildProcess.Command,
      output: Sink.Sink<A, Uint8Array, Uint8Array, E>,
      options?: RunOptions,
    ) {
      const { killGracePeriod, tailBytes, timeout } = yield* resolveRunConfig(options);
      const mapped = mapCommand(command);
      const secrets = collectRedacted({ command: mapped, extra: options?.redact });
      const collector = createStderrCollector({
        maxBytes: tailBytes,
        redact: secrets,
        onLine: options?.onStderrLine,
      });
      const handle = yield* session(mapped);
      const rawStdout = Stream.mapError(handle.stdout, processError);
      const stdout = options?.onStdoutLine === undefined
        ? rawStdout
        : rawStdout.pipe(tapStdoutLines({ redact: secrets, onLine: options.onStdoutLine }));
      const work = Effect.all([
        Stream.run(stdout, Sink.flatMap(output, (value) => Sink.as(Sink.drain, value))),
        outputs(mapped, handle, collector),
        Effect.mapError(handle.exitCode, processError),
      ], { concurrency: "unbounded" });
      if (timeout !== undefined) {
        const settled = yield* Effect.timeoutOption(work, timeout);
        if (Option.isNone(settled)) {
          yield* handle.kill({ killSignal: "SIGTERM", forceKillAfter: killGracePeriod }).pipe(Effect.ignore);
          return yield* ToolError.make({
            tool: name,
            reason: TimedOut.make({ timeout: Duration.format(timeout), stderr: collector.snapshot() }),
          });
        }
        const [value, tail, code] = settled.value;
        yield* checkExit(code, tail, options);
        return value;
      }
      const [value, tail, code] = yield* work;
      yield* checkExit(code, tail, options);
      return value;
    },
    Effect.scoped,
  );

  const acquireStream = Effect.fnUntraced(
    function*<A, E>(
      command: ChildProcess.Command,
      events: (stdout: Stream.Stream<Uint8Array, ToolError>) => Stream.Stream<A, E>,
      options?: RunOptions,
    ) {
      const { killGracePeriod, tailBytes, timeout } = yield* resolveRunConfig(options);
      const mapped = mapCommand(command);
      const secrets = collectRedacted({ command: mapped, extra: options?.redact });
      const collector = createStderrCollector({
        maxBytes: tailBytes,
        redact: secrets,
        onLine: options?.onStderrLine,
      });
      const handle = yield* session(mapped);
      const rawStdout = Stream.mapError(handle.stdout, processError);
      const tappedStdout = options?.onStdoutLine === undefined
        ? rawStdout
        : rawStdout.pipe(tapStdoutLines({ redact: secrets, onLine: options.onStdoutLine }));
      // The native reader belongs to this scope, including when the transform stops early.
      const pull = yield* Stream.toPull(tappedStdout);
      const stdout = Stream.fromPull(Effect.succeed(pull));
      const runTerminal = Effect.all([
        outputs(mapped, handle, collector),
        Effect.mapError(handle.exitCode, processError),
      ], { concurrency: "unbounded" });
      const guardedTerminal = timeout === undefined
        ? runTerminal
        : Effect.timeoutOption(runTerminal, timeout).pipe(
          Effect.flatMap(Option.match({
            onNone: () =>
              handle.kill({ killSignal: "SIGTERM", forceKillAfter: killGracePeriod }).pipe(
                Effect.ignore,
                Effect.andThen(ToolError.make({
                  tool: name,
                  reason: TimedOut.make({ timeout: Duration.format(timeout), stderr: collector.snapshot() }),
                })),
              ),
            onSome: Effect.succeed,
          })),
        );
      const terminal = yield* Effect.forkScoped(guardedTerminal);
      const finish = Effect.gen(function*() {
        yield* Stream.runDrain(stdout);
        const [tail, code] = yield* Fiber.join(terminal);
        yield* checkExit(code, tail, options);
      });
      return Stream.concat(events(stdout), Stream.fromEffectDrain(finish)).pipe(
        Stream.mergeEffect(Fiber.join(terminal)),
      );
    },
  );
  const stream: Tool["stream"] = (command, events, options) => Stream.unwrap(acquireStream(command, events, options));

  const text: Tool["text"] = (options) =>
    Sink.unwrap(
      resolveByteBound(options.maxBytes, "maxBytes").pipe(Effect.map((maxBytes) =>
        Sink.suspend(() => {
          // The default decoder drops a leading byte order mark, which JSON decoding would reject.
          const decoder = new TextDecoder("utf-8");
          return Sink.reduceEffect(() => ({ size: 0, text: "" }), (state, chunk: Uint8Array) => {
            const size = state.size + chunk.length;
            return size > maxBytes
              ? Effect.fail(limit("output", maxBytes))
              : Effect.succeed({ size, text: state.text + decoder.decode(chunk, { stream: true }) });
          }).pipe(Sink.map((state) => state.text + decoder.decode()));
        })
      )),
    );

  const lines: Tool["lines"] = (options) => (self) =>
    Stream.unwrap(
      resolveByteBound(options.maxLineBytes, "maxLineBytes").pipe(Effect.map((maxLineBytes) =>
        Stream.suspend(() => {
          const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
          let first = true;
          // Only the first line can begin with the stream's byte order mark.
          const decodeLine = (line: Uint8Array) => {
            const text = decoder.decode(line);
            const bom = first && text.startsWith("\uFEFF");
            first = false;
            return bom ? text.slice(1) : text;
          };
          const frame = Effect.fnUntraced(function*(pending: Uint8Array, chunk: Uint8Array | undefined) {
            if (chunk === undefined) {
              if (pending.length > maxLineBytes) return yield* limit("line", maxLineBytes);
              return [new Uint8Array(0), pending.length === 0 ? [] : [decodeLine(pending)]] as const;
            }
            const bytes = new Uint8Array(pending.length + chunk.length);
            bytes.set(pending);
            bytes.set(chunk, pending.length);
            const out: Array<string> = [];
            let start = 0;
            for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
              const size = end - start - (bytes[end - 1] === 13 ? 1 : 0);
              if (size > maxLineBytes) return yield* limit("line", maxLineBytes);
              out.push(decodeLine(bytes.subarray(start, start + size)));
              start = end + 1;
            }
            const rest = bytes.subarray(start);
            if (rest.length - (rest.at(-1) === 13 ? 1 : 0) > maxLineBytes) {
              return yield* limit("line", maxLineBytes);
            }
            // Copy the partial line rather than retaining the whole source chunk.
            return [rest.slice(), out] as const;
          });
          return Stream.concat(self, Stream.succeed(undefined)).pipe(
            Stream.mapAccumEffect(() => new Uint8Array(0), frame),
          );
        })
      )),
    );

  const decode: Tool["decode"] = (schema) => {
    const parse = Schema.decodeUnknownEffect(schema, { reportInput: false });
    // Record keys and parse-time messages can contain output even with input reporting disabled.
    return (input) =>
      parse(input).pipe(
        Effect.mapError((error) =>
          ToolError.make({ tool: name, reason: Output.make({ detail: describeIssue(error.issue) }) })
        ),
      );
  };
  const mappedSession: Tool["session"] = (command) => session(mapCommand(command));
  return { name, executable, version, run, stream, session: mappedSession, text, lines, decode, display };
};

// Raw probe output and stderr can be arbitrary, so warnings name only the failure kind and a version number.
const probeFailure = (error: ToolError): string =>
  Match.value(error.reason).pipe(
    Match.tagsExhaustive({
      TimedOut: (reason) => `timed out after ${reason.timeout}`,
      Exit: (reason) => `exited with code ${reason.code}`,
      NotFound: () => "could not run",
      Process: () => "could not run",
      Output: () => "printed unreadable output",
      Limit: () => "printed unreadable output",
    }),
  );

const probeVersion = Effect.fnUntraced(function*(tool: Tool, version: VersionProbe) {
  const parsedRange = SemVerRange.fromInput(version.range);
  if (Result.isFailure(parsedRange)) return yield* Effect.die(parsedRange.failure);
  const range = parsedRange.success;
  const rangeText = SemVerRange.format(range);
  const output = yield* tool.run(
    ChildProcess.make(tool.executable, version.args, {
      stdin: "ignore",
      killSignal: "SIGTERM",
      forceKillAfter: "500 millis",
    }),
    tool.text({ maxBytes: "4 KiB" }),
    { timeout: "10 seconds" },
  ).pipe(Effect.result);
  if (output._tag === "Failure") {
    yield* Effect.logWarning(
      `${tool.name} version probe ${probeFailure(output.failure)}; tested range is ${rangeText}`,
    );
    return undefined;
  }
  const detected = (version.parse ?? defaultParseVersion)(output.success);
  if (detected === undefined) {
    yield* Effect.logWarning(`${tool.name} is outside the tested range ${rangeText}`);
    return undefined;
  }
  if (!SemVerRange.matches(range, detected)) {
    yield* Effect.logWarning(
      `${tool.name} is outside the tested range ${rangeText} (found ${SemVer.format(detected)})`,
    );
  }
  return detected;
});

/** Resolves once and captures the spawner. No tool is installed, retried or substituted. */
export const make = Effect.fn("Tool.make")(function*(name: string, options?: Options): Effect.fn.Return<
  Tool,
  ToolError | Config.ConfigError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const executable = options?.executable ?? (yield* findOnPath(name));
  const mapCommand = options?.mapCommand ?? identity;
  const base = makeTool(name, executable, spawner, mapCommand, undefined);
  if (options?.version === undefined) return base;
  const detected = yield* probeVersion(base, options.version);
  return detected === undefined ? base : makeTool(name, executable, spawner, mapCommand, detected);
});
