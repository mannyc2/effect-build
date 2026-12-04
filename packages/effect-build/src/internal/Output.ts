import { Match, Predicate, SchemaAST, SchemaIssue } from "effect";

// Messages that a schema author declared are kept. Messages built while parsing (filter results,
// JSON syntax errors) can quote the output, so they become the generic expectation instead.
const leafHook: SchemaIssue.LeafHook = (issue) =>
  Match.value(issue).pipe(
    Match.tag("InvalidValue", (invalid) => {
      const expected = invalid.annotations?.expected;
      return Predicate.isString(expected) ? `Expected ${expected}` : "Expected a valid value";
    }),
    Match.tag("Forbidden", () => "Forbidden operation"),
    Match.orElse((other) => SchemaIssue.defaultLeafHook(other)),
  );

const checkHook: SchemaIssue.CheckHook = (issue) => {
  const message = issue.filter.annotations?.message;
  return Predicate.isString(message) ? message : undefined;
};

const format = SchemaIssue.makeFormatterStandardSchemaV1({ leafHook, checkHook });

const located = (issue: SchemaIssue.Issue, path: ReadonlyArray<string>) =>
  format(issue).issues.map((entry) => path.length === 0 ? entry.message : `${entry.message} at ${path.join(".")}`);

// Struct keys are declared by the schema; record keys come from the output.
const segment = (key: PropertyKey, declared: ReadonlySet<PropertyKey>) =>
  Predicate.isNumber(key) || declared.has(key) ? String(key) : "<key>";

const describe = (
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<string>,
  declared: ReadonlySet<PropertyKey>,
): Array<string> =>
  Match.value(issue).pipe(
    Match.tag("Pointer", (pointer) =>
      describe(pointer.issue, [...path, ...pointer.path.map((key) => segment(key, declared))], new Set())),
    Match.tag("Composite", (composite) => {
      const keys = SchemaAST.isObjects(composite.ast)
        ? new Set(composite.ast.propertySignatures.map((signature) =>
          signature.name
        ))
        : new Set<PropertyKey>();
      return composite.issues.flatMap((inner) => describe(inner, path, keys));
    }),
    Match.tag("Encoding", (encoding) => describe(encoding.issue, path, declared)),
    Match.tag("AnyOf", (anyOf) =>
      anyOf.issues.length === 0
        ? located(anyOf, path)
        : anyOf.issues.flatMap((inner) => describe(inner, path, declared))),
    Match.tag("Filter", (filter) =>
      checkHook(filter) !== undefined || filter.issue._tag === "InvalidValue"
        ? located(filter, path)
        : describe(filter.issue, path, declared)),
    Match.orElse((other) => located(other, path)),
  );

/** A readable description of why output did not decode, without output values or output-derived keys. */
export const describeIssue = (issue: SchemaIssue.Issue): string => {
  const entries = describe(issue, [], new Set());
  const shown = entries.slice(0, 3).join("; ");
  return entries.length > 3 ? `${shown}; and ${entries.length - 3} more` : shown;
};
