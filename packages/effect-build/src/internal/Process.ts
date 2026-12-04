import {
  absurd,
  ByteSize,
  Duration,
  Effect,
  Match,
  Option,
  PlatformError,
  Predicate,
  Redacted,
  RegExp as EffectRegExp,
} from "effect";
import type { ChildProcess } from "effect/process";

export const resolveByteBound = Effect.fnUntraced(function*(input: ByteSize.Input, name: string) {
  const value = ByteSize.fromInput(input).pipe(Option.flatMap(ByteSize.toNumber));
  if (Option.isNone(value)) {
    return yield* Effect.die(new RangeError(`${name} must be a non-negative safe byte size`));
  }
  return value.value;
});

export const resolveDuration = Effect.fnUntraced(function*(input: Duration.Input, name: string) {
  const value = Duration.fromInput(input);
  if (
    Option.isNone(value) || !Duration.isFinite(value.value) || Duration.isLessThan(value.value, Duration.zero)
  ) {
    return yield* Effect.die(new RangeError(`${name} must be a non-negative finite duration`));
  }
  return value.value;
});

const leaves = (command: ChildProcess.Command): ReadonlyArray<ChildProcess.StandardCommand> =>
  Match.value(command).pipe(
    Match.tagsExhaustive({
      PipedCommand: (piped) => [...leaves(piped.left), ...leaves(piped.right)],
      StandardCommand: (leaf) => [leaf],
    }),
  );

export const lastCommand = (command: ChildProcess.Command): ChildProcess.StandardCommand => {
  switch (command._tag) {
    case "PipedCommand":
      return lastCommand(command.right);
    case "StandardCommand":
      return command;
    default:
      return absurd(command);
  }
};

/** Only the last stage's descriptors are exposed by a native pipeline handle. */
export const commandOutputFds = (command: ChildProcess.Command): ReadonlyArray<number> =>
  Object.entries(lastCommand(command).options.additionalFds ?? {})
    .filter(([, config]) => !Predicate.isNumber(config) && config.type === "output")
    .map(([key]) => Number(key.slice(2)));

/** Collects every `Redacted` argument and environment value across all command leaves, plus caller redactions. */
export const collectRedacted = (options: {
  readonly command: ChildProcess.Command;
  readonly extra?: ReadonlyArray<Redacted.Redacted<string>> | undefined;
}): ReadonlyArray<Redacted.Redacted<string>> => {
  const collected: Array<Redacted.Redacted<string>> = [];
  for (const leaf of leaves(options.command)) {
    for (const arg of leaf.args) {
      if (Redacted.isRedacted(arg)) collected.push(arg);
    }
    for (const value of Object.values(leaf.options.env ?? {})) {
      if (Redacted.isRedacted(value)) collected.push(value);
    }
  }
  if (options.extra !== undefined) {
    for (const value of options.extra) collected.push(value);
  }
  return collected;
};

const unwrapWord = (value: string | Redacted.Redacted<string> | undefined): string | undefined => {
  if (Predicate.isString(value)) return value;
  if (Redacted.isRedacted(value)) return Redacted.value(value);
  return undefined;
};

/** Rebuild rather than retaining platform causes, which include spawnargs and command-line syscalls. */
export const sanitize = (command: ChildProcess.Command) => {
  const commands = leaves(command);
  const executables = new Set(commands.map((leaf) => leaf.command));
  const executable = [...executables].join(" | ");
  const values = commands.flatMap((leaf) => [
    ...leaf.args.map(unwrapWord),
    ...Object.values(leaf.options.env ?? {}).map(unwrapWord),
  ])
    .filter(Predicate.isString).filter((value) => value.length > 0 && !executables.has(value))
    .sort((left, right) => right.length - left.length);
  // Whole tokens only: a short argument such as `in` must not rewrite the `bin` of an executable path.
  const tokens = values.map((value) =>
    new RegExp(`(^|[\\s"'\`=,(\\[])${EffectRegExp.escape(value)}(?=$|[\\s"'\`,:;)\\]])`, "gu")
  );
  const scrub = (message: string): string =>
    tokens.reduce((text, token) => text.replace(token, "$1<redacted>"), message);
  return (error: PlatformError.PlatformError): PlatformError.PlatformError => {
    const reason = error.reason;
    // Native errno messages preserve useful signal names. The original cause and syscall never survive.
    let description = reason.description;
    if (Predicate.isError(reason.cause)) description = reason.cause.message;
    if (description !== undefined) description = scrub(description);
    const fields = { module: scrub(reason.module), method: scrub(reason.method), description };
    if (reason._tag === "BadArgument") return PlatformError.badArgument(fields);
    return PlatformError.systemError({ ...fields, _tag: reason._tag, pathOrDescriptor: executable });
  };
};
