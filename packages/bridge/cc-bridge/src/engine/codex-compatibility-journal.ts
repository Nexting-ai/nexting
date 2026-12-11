/** Local, bounded evidence for unadapted public item types. Never uploaded. */
import fs from "node:fs/promises";
import path from "node:path";

export function createCodexCompatibilityJournal(directory: string, options: { maxItemBytes?: number; maxRecords?: number } = {}) {
  const maxItemBytes = options.maxItemBytes ?? 256 * 1024;
  const maxRecords = options.maxRecords ?? 64;
  let tail = Promise.resolve();
  let pending = 0;
  const seen = new Set<string>();
  return {
    record(item: Record<string, unknown>, fingerprint: string): Promise<void> {
      if (!/^[a-f0-9]{64}$/.test(fingerprint)) return Promise.reject(new Error("Invalid source fingerprint"));
      if (seen.has(fingerprint)) return tail;
      if (pending >= 64) return Promise.reject(new Error("Compatibility journal queue full"));
      const raw = JSON.stringify(item);
      const bytes = Buffer.byteLength(raw);
      const receipt = JSON.stringify({ formatVersion: 1, sourceFingerprint: fingerprint,
        recordedAt: new Date().toISOString(), bytes,
        retention: bytes <= maxItemBytes ? "retained" : "source_too_large",
        ...(bytes <= maxItemBytes ? { item: JSON.parse(raw) as Record<string, unknown> } : {}) });
      pending++;
      seen.add(fingerprint);
      if (seen.size > 256) seen.delete(seen.values().next().value!);
      const work = tail.then(async () => {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.chmod(directory, 0o700);
        const existing = await fs.readdir(directory);
        const records = await Promise.all(existing.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(async name => ({ name, time: (await fs.stat(path.join(directory, name))).mtimeMs })));
        records.sort((a, b) => a.time - b.time);
        const expired = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const remove = new Set(records.filter(record => record.time < expired).map(record => record.name));
        for (const record of records) {
          if (records.length - remove.size < maxRecords) break;
          remove.add(record.name);
        }
        await Promise.all([...remove].map(name => fs.unlink(path.join(directory, name))));
        const temporary = path.join(directory, `${fingerprint}.pending`);
        try {
          await fs.writeFile(temporary, receipt, { mode: 0o600 });
          await fs.rename(temporary, path.join(directory, `${fingerprint}.json`));
        } finally { await fs.rm(temporary, { force: true }); }
      }).finally(() => { pending--; });
      tail = work.catch(() => { seen.delete(fingerprint); });
      return work;
    },
  };
}
