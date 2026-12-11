import { Readable, Writable } from "node:stream";
import type { Stream } from "@agentclientprotocol/sdk";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonDepth(value: unknown, limit: number): number {
  if (value === null || typeof value !== "object") return 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 1 }];
  const seen = new Set<object>();
  let maximum = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    maximum = Math.max(maximum, current.depth);
    if (maximum > limit) return maximum;
    if (!current.value || typeof current.value !== "object") continue;
    if (seen.has(current.value)) continue;
    seen.add(current.value);
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value as Record<string, unknown>);
    for (const child of children) {
      if (child !== null && typeof child === "object") {
        stack.push({ value: child, depth: current.depth + 1 });
      }
    }
  }
  return maximum;
}

export function createBoundedNdjsonStream(
  stdout: NodeJS.ReadableStream,
  stdin: NodeJS.WritableStream,
  options: {
    protocolError: new (message: string) => Error;
    maxLineBytes: number;
    maxNestingDepth: number;
    onWrite?: (message: unknown) => void;
    onWriteAttempt?: (message: unknown) => void;
  },
): Stream {
  const input = Readable.toWeb(
    stdout as Readable,
  ) as ReadableStream<Uint8Array>;
  const output = Writable.toWeb(
    stdin as Writable,
  ) as WritableStream<Uint8Array>;
  let inputReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cancelled = false;

  const readable = new ReadableStream<unknown>({
    async start(controller) {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let pendingParts: Uint8Array[] = [];
      let pendingBytes = 0;
      const takeLine = (tail: Uint8Array): Uint8Array => {
        if (pendingBytes === 0) return tail;
        const line = new Uint8Array(pendingBytes + tail.byteLength);
        let offset = 0;
        for (const part of pendingParts) {
          line.set(part, offset);
          offset += part.byteLength;
        }
        line.set(tail, offset);
        pendingParts = [];
        pendingBytes = 0;
        return line;
      };
      inputReader = input.getReader();
      try {
        while (!cancelled) {
          const { value, done } = await inputReader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          let start = 0;
          for (let index = 0; index < value.byteLength; index += 1) {
            if (value[index] !== 0x0a) continue;
            const line = takeLine(value.subarray(start, index));
            start = index + 1;
            if (line.byteLength === 0) continue;
            if (line.byteLength > options.maxLineBytes) {
              throw new options.protocolError(
                "ACP output line exceeded the configured limit",
              );
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(decoder.decode(line));
            } catch {
              throw new options.protocolError(
                "ACP emitted malformed JSON",
              );
            }
            if (
              (!isRecord(parsed) && !Array.isArray(parsed)) ||
              jsonDepth(parsed, options.maxNestingDepth) >
                options.maxNestingDepth
            ) {
              throw new options.protocolError(
                "ACP emitted an invalid or deeply nested message",
              );
            }
            controller.enqueue(parsed);
          }
          if (start < value.byteLength) {
            const tail = value.slice(start);
            pendingParts.push(tail);
            pendingBytes += tail.byteLength;
          }
          if (pendingBytes > options.maxLineBytes) {
            throw new options.protocolError(
              "ACP output line exceeded the configured limit",
            );
          }
        }
        if (pendingBytes > 0 && !cancelled) {
          throw new options.protocolError(
            "ACP closed with an incomplete JSON message",
          );
        }
        if (!cancelled) controller.close();
      } catch (error) {
        if (!cancelled) controller.error(error);
      } finally {
        inputReader.releaseLock();
        inputReader = undefined;
      }
    },
    async cancel(reason) {
      cancelled = true;
      await inputReader?.cancel(reason);
    },
  });

  const encoder = new TextEncoder();
  const writable = new WritableStream<unknown>({
    async write(message) {
      const serialized = JSON.stringify(message);
      if (Buffer.byteLength(serialized, "utf8") > options.maxLineBytes) {
        throw new options.protocolError(
          "ACP input line exceeded the configured limit",
        );
      }
      const writer = output.getWriter();
      try {
        options.onWriteAttempt?.(message);
        await writer.write(encoder.encode(`${serialized}\n`));
        options.onWrite?.(message);
      } finally {
        writer.releaseLock();
      }
    },
    close: () => output.close(),
    abort: (reason) => output.abort(reason),
  });

  return { readable, writable } as Stream;
}
