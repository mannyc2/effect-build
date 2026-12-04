import { absurd, Array, Predicate, Record, Redacted, Result } from "effect";
import { dual } from "effect/Function";
import { ChildProcess } from "effect/process";

/** Environment values for a native command. `Redacted` values are kept redacted by Effect's spawner and scrubbed from diagnostics. */
export type Variables = Readonly<Record<string, string | Redacted.Redacted<string>>>;

/** Reveals `variables` for a command's `env`, and returns the `Redacted` ones for `Tool.RunOptions.redact`. */
export const reveal = (variables: Variables | undefined): {
  readonly env: Record<string, string> | undefined;
  readonly redact: ReadonlyArray<Redacted.Redacted<string>>;
} => {
  if (variables === undefined) return { env: undefined, redact: [] };
  return {
    env: Record.map(variables, (value) => Predicate.isString(value) ? value : Redacted.value(value)),
    redact: Array.filterMap(
      Object.values(variables),
      (value) => Predicate.isString(value) ? Result.failVoid : Result.succeed(value),
    ),
  };
};

/** Replaces the environment of every native command leaf with only the supplied values.
 * Obtain values through Config at the application edge; no host environment is merged. */
export const scrub: {
  (allowed: Variables): (command: ChildProcess.Command) => ChildProcess.Command;
  (command: ChildProcess.Command, allowed: Variables): ChildProcess.Command;
} = dual(2, (command: ChildProcess.Command, allowed: Variables): ChildProcess.Command => {
  // ChildProcess.Command extends Yieldable/Effect so Match's Unify collapses it; absurd enforces exhaustiveness.
  switch (command._tag) {
    case "StandardCommand":
      return ChildProcess.make(command.command, command.args, {
        ...command.options,
        env: { ...allowed },
        extendEnv: false,
      });
    case "PipedCommand":
      return ChildProcess.pipeTo(scrub(command.left, allowed), scrub(command.right, allowed), command.options);
    default:
      return absurd(command);
  }
});
