import { Effect, Redacted, Stream } from "effect";

const encoder = new TextEncoder();
const replacement = encoder.encode("<redacted>");
const defaultTapLineLimit = 64 * 1024;

const concat = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.length === 0) return right;
  if (right.length === 0) return left;
  const bytes = new Uint8Array(left.length + right.length);
  bytes.set(left);
  bytes.set(right, left.length);
  return bytes;
};

interface ByteRedactor {
  readonly push: (chunk: Uint8Array) => void;
  readonly end: () => void;
}

/** Streaming exact-value byte redactor matching overlapping UTF-8 secrets across chunk boundaries. */
const makeRedactor = (
  redact: ReadonlyArray<Redacted.Redacted<string>>,
  emit: (chunk: Uint8Array) => void,
): ByteRedactor => {
  const secrets = redact.map((value) => encoder.encode(Redacted.value(value)))
    .filter((value) => value.length > 0).sort((left, right) => right.length - left.length);
  const firstBytes = new Set(secrets.map((secret) => secret[0]));
  const longest = secrets[0]?.length ?? 1;
  const matchAt = (bytes: Uint8Array, offset: number) =>
    secrets.find((secret) =>
      secret.length <= bytes.length - offset && secret.every((byte, index) => byte === bytes[offset + index])
    );
  // Bytes that may begin a secret continuing into the next chunk wait in `pending`.
  let pending = new Uint8Array(0);
  const feed = (chunk: Uint8Array, eof: boolean) => {
    if (secrets.length === 0) {
      if (chunk.length > 0) emit(chunk);
      return;
    }
    const bytes = concat(pending, chunk);
    const limit = eof ? bytes.length : bytes.length - longest + 1;
    let start = 0;
    let offset = 0;
    while (offset < limit) {
      const secret = firstBytes.has(bytes[offset]) ? matchAt(bytes, offset) : undefined;
      if (secret === undefined) {
        offset += 1;
      } else {
        if (offset > start) emit(bytes.subarray(start, offset));
        emit(replacement);
        offset += secret.length;
        start = offset;
      }
    }
    if (offset > start) emit(bytes.subarray(start, offset));
    pending = bytes.slice(offset);
  };
  return {
    push: (chunk) => feed(chunk, false),
    end: () => feed(new Uint8Array(0), true),
  };
};

interface LineBuffer {
  readonly push: (chunk: Uint8Array) => ReadonlyArray<string>;
  readonly flush: () => ReadonlyArray<string>;
}

const makeLineBuffer = (maxLineBytes: number): LineBuffer => {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let first = true;
  let pending = new Uint8Array(0);
  const decodeLine = (line: Uint8Array) => {
    const text = decoder.decode(line);
    const bom = first && text.startsWith("\uFEFF");
    first = false;
    return bom ? text.slice(1) : text;
  };
  return {
    push: (chunk) => {
      if (chunk.length === 0) return [];
      const bytes = concat(pending, chunk);
      const out: Array<string> = [];
      let start = 0;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        const size = end - start - (bytes[end - 1] === 13 ? 1 : 0);
        out.push(decodeLine(bytes.subarray(start, start + size)));
        start = end + 1;
      }
      let rest = bytes.subarray(start);
      while (rest.length >= maxLineBytes) {
        out.push(decodeLine(rest.subarray(0, maxLineBytes)));
        rest = rest.subarray(maxLineBytes);
      }
      pending = rest.slice();
      return out;
    },
    flush: () => {
      if (pending.length === 0) return [];
      const size = pending.at(-1) === 13 ? pending.length - 1 : pending.length;
      const line = decodeLine(pending.subarray(0, size));
      pending = new Uint8Array(0);
      return [line];
    },
  };
};

export interface StderrCollector {
  readonly consume: <E>(stream: Stream.Stream<Uint8Array, E>) => Effect.Effect<string, E>;
  readonly snapshot: () => string;
}

/** Streaming exact-value redaction precedes the byte tail, including across chunk and tail boundaries. */
export const createStderrCollector = (options: {
  readonly maxBytes: number;
  readonly redact: ReadonlyArray<Redacted.Redacted<string>>;
  readonly onLine?: ((line: string) => Effect.Effect<void>) | undefined;
}): StderrCollector => {
  const { maxBytes, onLine, redact } = options;
  const ring = new Uint8Array(maxBytes);
  let size = 0;
  let cursor = 0;
  const keep = (bytes: Uint8Array) => {
    if (maxBytes === 0 || bytes.length === 0) return;
    const recent = bytes.length > maxBytes ? bytes.subarray(bytes.length - maxBytes) : bytes;
    const head = Math.min(recent.length, maxBytes - cursor);
    ring.set(recent.subarray(0, head), cursor);
    ring.set(recent.subarray(head), 0);
    cursor = (cursor + recent.length) % maxBytes;
    size = Math.min(size + recent.length, maxBytes);
  };
  const lineBuffer = onLine === undefined ? undefined : makeLineBuffer(Math.max(defaultTapLineLimit, maxBytes));
  const pendingLines: Array<string> = [];
  const redactor = makeRedactor(redact, (chunk) => {
    keep(chunk);
    if (lineBuffer !== undefined) {
      for (const line of lineBuffer.push(chunk)) pendingLines.push(line);
    }
  });
  const drainLines = Effect.fnUntraced(function*() {
    if (onLine === undefined || pendingLines.length === 0) return;
    const batch = pendingLines.splice(0, pendingLines.length);
    for (const line of batch) yield* onLine(line);
  });
  const snapshot = (): string => {
    redactor.end();
    const tail = size === maxBytes ? concat(ring.slice(cursor), ring.subarray(0, cursor)) : ring.subarray(0, size);
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(tail);
  };
  const consume = Effect.fnUntraced(function*<E>(stream: Stream.Stream<Uint8Array, E>) {
    yield* Stream.runForEach(
      stream,
      Effect.fnUntraced(function*(chunk) {
        redactor.push(chunk);
        yield* drainLines();
      }),
    );
    redactor.end();
    if (lineBuffer !== undefined) {
      for (const line of lineBuffer.flush()) pendingLines.push(line);
    }
    yield* drainLines();
    return snapshot();
  });
  return { consume, snapshot };
};

/** Non-interfering live stdout line tap that scrubs all redacted values before invoking `onLine`. */
export const tapStdoutLines = (options: {
  readonly redact: ReadonlyArray<Redacted.Redacted<string>>;
  readonly onLine: (line: string) => Effect.Effect<void>;
}) =>
<E>(stream: Stream.Stream<Uint8Array, E>): Stream.Stream<Uint8Array, E> =>
  Stream.suspend(() => {
    const lineBuffer = makeLineBuffer(defaultTapLineLimit);
    const pendingLines: Array<string> = [];
    const redactor = makeRedactor(options.redact, (chunk) => {
      for (const line of lineBuffer.push(chunk)) pendingLines.push(line);
    });
    const drainLines = Effect.fnUntraced(function*() {
      if (pendingLines.length === 0) return;
      const batch = pendingLines.splice(0, pendingLines.length);
      for (const line of batch) yield* options.onLine(line);
    });
    const flush = Effect.fnUntraced(function*() {
      redactor.end();
      for (const line of lineBuffer.flush()) pendingLines.push(line);
      yield* drainLines();
    });
    return stream.pipe(
      Stream.tap(
        Effect.fnUntraced(function*(chunk) {
          redactor.push(chunk);
          yield* drainLines();
        }),
      ),
      Stream.onEnd(flush()),
    );
  });

/** Streaming exact-value redaction into a bounded stderr tail. */
export const stderrTail = Effect.fnUntraced(function*<E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
  redact: ReadonlyArray<Redacted.Redacted<string>>,
) {
  return yield* createStderrCollector({ maxBytes, redact }).consume(stream);
});
