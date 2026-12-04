import { UserFacingError } from "alchemy/UserFacingError";
import { ErrorReporter, Predicate, Runtime, Schema } from "effect";

/** User-facing Alchemy provider error produced when a native `effect-build` operation fails. */
export class EffectBuildError extends Schema.TaggedError<EffectBuildError>()("EffectBuildError", {
  resource: Schema.String,
  step: Schema.String,
  detail: Schema.String,
  cause: Schema.Defect(),
}) {
  readonly [UserFacingError] = true as const;
  override readonly [Runtime.errorExitCode] = 1 as const;
  override readonly [ErrorReporter.severity] = "Error" as const;
  override get [ErrorReporter.attributes](): Readonly<Record<string, unknown>> {
    return { resource: this.resource, step: this.step };
  }
  override get message(): string {
    return `${this.resource} ${this.step} failed: ${this.detail}`;
  }
}

const isEffectBuildError = Schema.is(EffectBuildError);

export const toProviderError = (context: {
  readonly resource: string;
  readonly step: string;
}) =>
(cause: unknown): EffectBuildError => {
  if (isEffectBuildError(cause)) return cause;
  const detail = Predicate.isError(cause)
    ? cause.message
    : Predicate.isObject(cause) && Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)
    ? cause.message
    : "unexpected failure";
  return EffectBuildError.make({ resource: context.resource, step: context.step, detail, cause });
};
