import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { writePrivateJson } from "./state.js";
import { type Engine, type Credential, isRecord } from "./types.js";

type MediaRecord = { id: string; engine: Engine; bridgeId: string; ownerId: string; capabilityHash: string; createdAt: number; expiresAt: number; size: number };
export class MediaStore {
  readonly directory: string;
  constructor(directory: string, readonly maxBytes = 20 * 1024 * 1024, readonly totalBytes = 256 * 1024 * 1024, readonly ttlMs = 24 * 60 * 60 * 1000) {
    this.directory = path.join(directory, "media");
  }
  private chain: Promise<unknown> = Promise.resolve();
  private async serialize<T>(fn: () => Promise<T>): Promise<T> {
    const operation = this.chain.catch(() => undefined).then(fn);
    this.chain = operation;
    return operation;
  }
  private async metadata(id: string): Promise<MediaRecord | null> {
    if (!/^[a-f0-9-]{36}$/.test(id)) return null;
    try {
      const value: unknown = JSON.parse(await readFile(path.join(this.directory, `${id}.json`), "utf8"));
      return isRecord(value) && value.id === id && typeof value.capabilityHash === "string" && /^[a-f0-9]{64}$/.test(value.capabilityHash) && Number.isSafeInteger(value.size) && Number.isFinite(value.createdAt) && Number.isFinite(value.expiresAt) ? value as unknown as MediaRecord : null;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
  async put(engine: Engine, credential: Credential, bytes: Buffer, baseUrl: string): Promise<{ id: string; url: string; expiresAt: string; size: number }> {
    if (bytes.length < 28 || bytes.length > this.maxBytes) throw new Error("media_size_limit");
    return this.serialize(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      let used = 0;
      const names = await readdir(this.directory);
      for (const name of names) {
        // A crash between bytes and metadata must not leave uncounted storage.
        if (name.endsWith(".bin") && !names.includes(name.slice(0, -4) + ".json")) await rm(path.join(this.directory, name), { force: true });
      }
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const entry = await this.metadata(name.slice(0, -5));
        if (!entry) {
          await rm(path.join(this.directory, name.slice(0, -5) + ".bin"), { force: true });
          await rm(path.join(this.directory, name), { force: true });
          continue;
        }
        if (entry.expiresAt <= Date.now()) {
          await rm(path.join(this.directory, `${entry.id}.bin`), { force: true });
          await rm(path.join(this.directory, name), { force: true });
        } else used += entry.size;
      }
      if (used + bytes.length > this.totalBytes) throw new Error("media_capacity");
      const id = randomUUID();
      const capability = randomBytes(32).toString("base64url");
      const record: MediaRecord = { id, engine, bridgeId: credential.bridges[engine]!, ownerId: credential.id, capabilityHash: createHash("sha256").update(capability).digest("hex"), createdAt: Date.now(), expiresAt: Date.now() + this.ttlMs, size: bytes.length };
      const dataPath = path.join(this.directory, `${id}.bin`);
      await writeFile(dataPath, bytes, { flag: "wx", mode: 0o600 });
      try { await writePrivateJson(path.join(this.directory, `${id}.json`), record, true); }
      catch (error) { await rm(dataPath, { force: true }); throw error; }
      // ISO time, as the bridges read it (`Date.parse`) and phones decode it.
      return { id, url: `${baseUrl}/selfhost/media/${id}/${capability}`, expiresAt: new Date(record.expiresAt).toISOString(), size: bytes.length };
    });
  }
  async get(id: string, capability: string): Promise<{ bytes: Buffer; record: MediaRecord } | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(capability)) return null;
    const record = await this.metadata(id);
    if (!record || record.expiresAt <= Date.now()) return null;
    const hash = createHash("sha256").update(capability).digest();
    if (!timingSafeEqual(hash, Buffer.from(record.capabilityHash, "hex"))) return null;
    const dataPath = path.join(this.directory, `${id}.bin`);
    const info = await stat(dataPath);
    if (!info.isFile() || info.size !== record.size || info.size > this.maxBytes) return null;
    return { bytes: await readFile(dataPath), record };
  }
  /** Media URLs always name the public origin so the phone can fetch them. A
   * capability presented on any of this service's origins is re-issued there. */
  async authorizeUrl(value: string, engine: Engine, credential: Credential, baseUrl: string, revokedAt = 0, origins: ReadonlySet<string> = new Set([baseUrl])): Promise<string | null> {
    let url: URL;
    try { url = new URL(value); } catch { return null; }
    if (!origins.has(url.origin) || url.username || url.password || url.search || url.hash) return null;
    const match = /^\/selfhost\/media\/([a-f0-9-]{36})\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
    if (!match) return null;
    const media = await this.get(match[1]!, match[2]!);
    if (!media || media.record.createdAt <= revokedAt || media.record.engine !== engine || media.record.bridgeId !== credential.bridges[engine]) return null;
    // A media capability is bounded to its original TTL; re-sign cannot extend
    // storage indefinitely. Expired objects must be uploaded again.
    return baseUrl + url.pathname;
  }
}
