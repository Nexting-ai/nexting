import { Transform, type Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

// JSONL frames end at LF. Node's readline also splits U+2028/U+2029, which
// are legal unescaped characters inside JSON strings (including tool output).
export function createCodexJsonlReader(input: Readable): Readable {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  const reader = new Transform({
    readableObjectMode: true,
    transform(chunk: Buffer, _encoding, callback) {
      const text = decoder.write(chunk);
      let start = 0;
      let end: number;
      while ((end = text.indexOf("\n", start)) !== -1) {
        parts.push(text.slice(start, end));
        this.push(parts.join(""));
        parts = [];
        start = end + 1;
      }
      if (start < text.length) parts.push(text.slice(start));
      callback();
    },
    flush(callback) {
      parts.push(decoder.end());
      const tail = parts.join("");
      if (tail.length > 0) this.push(tail);
      callback();
    },
  });
  const onError = (error: Error) => reader.destroy(error);
  input.on("error", onError);
  reader.on("close", () => {
    input.unpipe(reader);
    input.off("error", onError);
    parts = [];
  });
  return input.pipe(reader);
}
