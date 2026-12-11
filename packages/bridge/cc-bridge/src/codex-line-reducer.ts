import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { codexToolOutputText } from "./engine/codex-item-projection.js";
import type { TranscriptLineReducer } from "./transcript-window-core.js";

/** Bump when the substitution rule changes; the store directory also lives
 * under the projection-versioned index directory. */
const REDUCER_VERSION = 1;
/** Only lines this large are worth a substitute (screenshots, long outputs). */
export const REDUCIBLE_LINE_BYTES = 256 * 1024;
/** A substitute must be small; long plain text keeps its full read. */
const MAX_SUBSTITUTE_BYTES = 64 * 1024;
const EDGE_BYTES = 4096;
const MAX_MEMORY_BYTES = 16 * 1024 * 1024;
const MAX_FILE_RECORDS = 4096;

type Parse = (lines: string[]) => unknown[];
type Record_ = { length: number; head: string; tail: string; line: string };

/** Smaller equivalent of one Codex tool-output row, or undefined. The phone
 * only receives the decoded display text of a tool output, so the substitute
 * carries that text as the output. It is accepted only when the transcript
 * parser projects both rows to identical entries. */
export function reduceCodexToolOutputLine(line: string, parse: Parse): string | undefined {
  let value: any;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (value?.type !== "response_item") return undefined;
  const payload = value.payload;
  if (!payload || typeof payload !== "object") return undefined;
  if (payload.type !== "function_call_output" && payload.type !== "custom_tool_call_output") return undefined;
  if (!("output" in payload)) return undefined;
  const text = codexToolOutputText(payload.output);
  const candidate = JSON.stringify({ ...value, payload: { ...payload, output: text } });
  if (Buffer.byteLength(candidate) > MAX_SUBSTITUTE_BYTES || candidate.length * 4 > line.length) return undefined;
  try {
    return JSON.stringify(parse([line])) === JSON.stringify(parse([candidate])) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Verified substitutes keyed by exact source range, validated on every use
 * against the line's length and first/last 4 KB. A rewrite of the file, a
 * missing or corrupt store, or any mismatch is a miss (full read). */
export function createCodexLineReducer(options: {
  parse: Parse;
  dir: string;
}): TranscriptLineReducer {
  const storeDir = path.join(options.dir, `reduced-lines-v${REDUCER_VERSION}`);
  const files = new Map<string, Map<string, Record_>>();
  const loading = new Map<string, Promise<Map<string, Record_>>>();
  const dirty = new Set<string>();
  let memoryBytes = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const storePath = (file: string) => path.join(storeDir, `${createHash("sha256").update(file).digest("hex")}.json`);

  async function recordsFor(file: string): Promise<Map<string, Record_>> {
    const ready = files.get(file);
    if (ready) return ready;
    let pending = loading.get(file);
    if (!pending) {
      pending = (async () => {
        const records = new Map<string, Record_>();
        try {
          const parsed = JSON.parse(await fsp.readFile(storePath(file), "utf8"));
          if (parsed?.file === file && parsed?.records && typeof parsed.records === "object") {
            for (const [key, r] of Object.entries(parsed.records as Record<string, Record_>)) {
              if (typeof r?.line === "string" && typeof r.length === "number" &&
                typeof r.head === "string" && typeof r.tail === "string") records.set(key, r);
            }
          }
        } catch {
          // No store yet, or unreadable: start empty.
        }
        files.set(file, records);
        for (const r of records.values()) memoryBytes += r.line.length;
        evict();
        return records;
      })().finally(() => loading.delete(file));
      loading.set(file, pending);
    }
    return pending;
  }

  function evict(): void {
    for (const [file, records] of files) {
      if (memoryBytes <= MAX_MEMORY_BYTES) return;
      if (dirty.has(file)) continue;
      for (const r of records.values()) memoryBytes -= r.line.length;
      files.delete(file);
    }
  }

  function scheduleFlush(): void {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      const targets = [...dirty];
      dirty.clear();
      void (async () => {
        await fsp.mkdir(storeDir, { recursive: true });
        for (const file of targets) {
          const records = files.get(file);
          if (!records) continue;
          const target = storePath(file);
          const temp = `${target}.${process.pid}.tmp`;
          await fsp.writeFile(temp, JSON.stringify({ file, records: Object.fromEntries(records) }));
          await fsp.rename(temp, target);
        }
        evict();
      })().catch(() => {});
    }, 2_000);
    flushTimer.unref?.();
  }

  return {
    minLineBytes: REDUCIBLE_LINE_BYTES,
    async lookup(file, start, end, probe) {
      const record = (await recordsFor(file)).get(`${start}:${end}`);
      if (!record || record.length !== end - start) return undefined;
      const head = await probe(start, Math.min(EDGE_BYTES, end - start));
      const tailStart = Math.max(start, end - EDGE_BYTES);
      const tail = await probe(tailStart, end - tailStart);
      if (digest(head) !== record.head || digest(tail) !== record.tail) return undefined;
      return record.line;
    },
    remember(file, start, end, bytes) {
      if (bytes.length !== end - start || bytes.indexOf(0x0a) !== -1 && bytes.indexOf(0x0a) < bytes.length - 1) return;
      const text = bytes.toString("utf8").trim();
      const line = reduceCodexToolOutputLine(text, options.parse);
      if (line === undefined) return;
      const record: Record_ = {
        length: end - start,
        head: digest(bytes.subarray(0, Math.min(EDGE_BYTES, bytes.length))),
        tail: digest(bytes.subarray(Math.max(0, bytes.length - EDGE_BYTES))),
        line,
      };
      void recordsFor(file).then((records) => {
        if (records.has(`${start}:${end}`)) return;
        if (records.size >= MAX_FILE_RECORDS) return;
        records.set(`${start}:${end}`, record);
        memoryBytes += line.length;
        dirty.add(file);
        scheduleFlush();
      });
    },
  };
}

/** Test seam: whether a store exists for this file. */
export function codexLineReducerStoreExists(dir: string, file: string): boolean {
  return fs.existsSync(path.join(dir, `reduced-lines-v${REDUCER_VERSION}`, `${createHash("sha256").update(file).digest("hex")}.json`));
}
