import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

const run = promisify(execFile);

export type CompressedVariant = { bytes: Buffer; mimeType: "image/jpeg" };
export type CompressedImage = {
  display: CompressedVariant;
  thumb: CompressedVariant;
};

async function sipsResize(
  input: string,
  output: string,
  maxEdge: number,
  signal?: AbortSignal,
): Promise<void> {
  // -Z fits within maxEdge preserving aspect; -s format jpeg; quality via formatOptions.
  await run("sips", [
    "-s",
    "format",
    "jpeg",
    "-s",
    "formatOptions",
    maxEdge >= 1600 ? "80" : "70",
    "-Z",
    String(maxEdge),
    input,
    "--out",
    output,
  ], { signal });
}

/** Compress an image buffer into display (<=1600px q80) + thumb (<=512px q70)
 * JPEGs using macOS `sips`. Returns null on any failure so the caller can fall
 * back to existing upload behavior (non-image, sips missing, decode error). */
export async function compressImage(
  bytes: Buffer,
  _mimeType: string,
  options?: { signal?: AbortSignal },
): Promise<CompressedImage | null> {
  if (options?.signal?.aborted) return null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "ncc-img-"));
  const inPath = path.join(dir, "in");
  const dispPath = path.join(dir, "disp.jpg");
  const thumbPath = path.join(dir, "thumb.jpg");
  try {
    await fsp.writeFile(inPath, bytes, { signal: options?.signal });
    await sipsResize(inPath, dispPath, 1600, options?.signal);
    await sipsResize(inPath, thumbPath, 512, options?.signal);
    const [display, thumb] = await Promise.all([
      fsp.readFile(dispPath),
      fsp.readFile(thumbPath),
    ]);
    if (!display.length || !thumb.length) return null;
    return {
      display: { bytes: display, mimeType: "image/jpeg" },
      thumb: { bytes: thumb, mimeType: "image/jpeg" },
    };
  } catch {
    return null;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** One disposable 512px variant for history; no permanent computer cache. */
export async function compressThumbnail(
  bytes: Buffer,
  options?: { signal?: AbortSignal },
): Promise<CompressedVariant | null> {
  if (options?.signal?.aborted) return null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "ncc-thumb-"));
  try {
    const input = path.join(dir, "in");
    const output = path.join(dir, "thumb.jpg");
    await fsp.writeFile(input, bytes, { signal: options?.signal });
    await sipsResize(input, output, 512, options?.signal);
    const resized = await fsp.readFile(output);
    return resized.length ? { bytes: resized, mimeType: "image/jpeg" } : null;
  } catch {
    return null;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
