/** LRU of encoded images. Limits count ASCII payload bytes, not decoded GPU surfaces. */
export class ImageCache {
  private readonly entries = new Map<string, string>();
  private readonly pending = new Map<string, Promise<string>>();
  private bytes = 0;

  constructor(private readonly maxBytes: number, private readonly maxEntries = 128) {}

  peek(key: string) {
    return this.entries.get(key);
  }

  get(key: string) {
    const value = this.peek(key);
    if (value !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  delete(key: string) {
    this.bytes -= this.entries.get(key)?.length ?? 0;
    this.entries.delete(key);
  }

  set(key: string, value: string) {
    this.delete(key);
    if (!value || value.length > this.maxBytes) return;
    this.entries.set(key, value);
    this.bytes += value.length;
    for (const oldest of this.entries.keys()) {
      if (this.bytes <= this.maxBytes && this.entries.size <= this.maxEntries) break;
      this.delete(oldest);
    }
  }

  // Only use for immutable content. Local paths require fresh grants and file metadata.
  read(key: string, load: () => Promise<string>): Promise<string> {
    const hit = this.get(key);
    if (hit !== undefined) return Promise.resolve(hit);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const request = load().then(value => {
      if (this.pending.get(key) === request) this.set(key, value);
      return value;
    }).finally(() => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }

  clear() {
    this.entries.clear();
    this.pending.clear();
    this.bytes = 0;
  }
}
