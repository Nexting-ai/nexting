/**
 * Per-phone delivery order for one WebSocket.
 *
 * The computer bridge republishes its whole encrypted catalog (hundreds of KB
 * to ~1 MB) several times a minute. Writing each one straight into a phone's
 * socket lets a slow link (cellular, a public tunnel) fill with stale catalogs:
 * the tiny handshake replies the phone is waiting for queue behind megabytes,
 * miss their deadline, the phone reconnects, and every reconnect asks for yet
 * another catalog. This queue keeps at most one catalog in flight per phone:
 *
 * - A newer catalog replaces any older catalog that has not been written yet.
 *   Catalogs are complete states; frames between them keep their order, so the
 *   phone's replay protection (monotonic sequence) is unaffected.
 * - With acknowledgments (current clients), the next catalog waits until the
 *   phone confirms receipt of the previous one. This bounds the backlog end to
 *   end, including buffers in a tunnel the service cannot observe.
 * - While the phone runs its encrypted sequence exchange, a new catalog is not
 *   started, so the exchange's replies never wait behind one. A newly
 *   connected phone receives one catalog, then the next only after its first
 *   exchange completes (or a bounded wait), because it starts the exchange
 *   right after that first catalog.
 * - Catalogs use at most about half of a slow link: after a catalog took T to
 *   be acknowledged, the next one starts no sooner than T later, leaving room
 *   for conversation history and live events.
 * - Urgent frames (sequence replies, pong, send receipts) bypass the queue.
 */
export type OutboxSocket = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
};
export type OutboxOptions = {
  /** Start another queued frame only while the socket's own buffer is below this. */
  lowWater?: number;
  /** Non-catalog bytes that may wait before the phone is too slow to serve. */
  maxQueuedBytes?: number;
  /** A missing catalog acknowledgment stops gating after this long. */
  ackTimeoutMs?: number;
  /** Send one catalog, then wait for releaseSnapshots() up to this long. */
  firstExchangeMs?: number;
};
type Item = { text: string; snapshot: boolean };
const OPEN = 1;

export class ClientOutbox {
  private items: Item[] = [];
  private queuedBytes = 0;
  private awaitingAck = false;
  private ackDeadline = 0;
  private catalogSentAt = 0;
  /** Catalogs written on this socket; the one awaiting receipt carries its number. */
  private catalogsWritten = 0;
  private awaitedCatalog = 0;
  private nextCatalogAt = 0;
  private holdUntil = 0;
  private firstCatalogAt = 0;
  private synchronized: boolean;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly lowWater: number;
  private readonly maxQueuedBytes: number;
  private readonly ackTimeoutMs: number;
  private readonly firstExchangeMs: number;
  constructor(private readonly ws: OutboxSocket, readonly acknowledged: boolean, options: OutboxOptions = {},
    private readonly now: () => number = Date.now) {
    this.lowWater = options.lowWater ?? 64 * 1024;
    this.maxQueuedBytes = options.maxQueuedBytes ?? 8 * 1024 * 1024;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 30_000;
    this.firstExchangeMs = options.firstExchangeMs ?? 0;
    this.synchronized = this.firstExchangeMs <= 0;
  }
  /** Written immediately, ahead of queued frames. */
  urgent(frame: unknown): boolean {
    if (this.closed || this.ws.readyState !== OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }
  /** Delivered in order with other ordered frames and catalogs. */
  ordered(frame: unknown): boolean {
    if (this.closed || this.ws.readyState !== OPEN) return false;
    const text = JSON.stringify(frame);
    this.queuedBytes += text.length;
    if (this.queuedBytes > this.maxQueuedBytes) { this.fail(); return false; }
    this.items.push({ text, snapshot: false });
    this.pump();
    return true;
  }
  /** A complete catalog; supersedes any catalog that has not been written yet. */
  snapshot(frame: unknown): boolean {
    if (this.closed || this.ws.readyState !== OPEN) return false;
    this.items = this.items.filter(item => !item.snapshot);
    this.items.push({ text: JSON.stringify(frame), snapshot: true });
    this.pump();
    return true;
  }
  /** The phone received catalog number `catalog` (counted per socket). A late
   * receipt for an earlier catalog never releases a later one. Receipts
   * without a number (older clients) apply to the catalog in flight. */
  acknowledge(catalog?: number): void {
    if (!this.awaitingAck) return;
    if (catalog !== undefined && catalog !== this.awaitedCatalog) return;
    this.awaitingAck = false;
    const now = this.now();
    this.nextCatalogAt = now + Math.min(this.ackTimeoutMs, Math.max(0, now - this.catalogSentAt));
    this.pump();
  }
  /** The phone started its sequence exchange: do not start a catalog meanwhile. */
  holdSnapshots(ms: number): void { this.holdUntil = this.now() + ms; }
  releaseSnapshots(): void { this.holdUntil = 0; this.synchronized = true; this.pump(); }
  /** The phone already holds a catalog (a reconnect): hold the next one for its exchange. */
  firstCatalogSent(): void { this.firstCatalogAt ||= this.now(); }
  /** The phone must prove its sequence again (peer or computer change): after
   * the next catalog, wait for that exchange before sending another. */
  resynchronize(): void {
    if (this.firstExchangeMs <= 0) return;
    this.synchronized = false; this.firstCatalogAt = 0; this.nextCatalogAt = 0;
  }
  get pendingFrames(): number { return this.items.length; }
  get pendingSnapshots(): number { return this.items.filter(item => item.snapshot).length; }
  dispose(): void { this.closed = true; this.items = []; this.queuedBytes = 0; clearTimeout(this.timer); }
  private fail(): void {
    this.dispose();
    this.ws.close(1013, "slow_receiver");
  }
  private wake(at: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.pump(), Math.max(0, at - this.now()));
    (this.timer as { unref?: () => void }).unref?.();
  }
  private pump(): void {
    while (!this.closed && this.items.length && this.ws.readyState === OPEN && this.ws.bufferedAmount < this.lowWater) {
      const head = this.items[0]!;
      if (head.snapshot) {
        const now = this.now();
        if (this.awaitingAck && now < this.ackDeadline) { this.wake(this.ackDeadline); return; }
        if (now < this.nextCatalogAt) { this.wake(this.nextCatalogAt); return; }
        if (now < this.holdUntil) { this.wake(this.holdUntil); return; }
        const firstExchangeEnds = this.firstCatalogAt + this.firstExchangeMs;
        if (!this.synchronized && this.firstCatalogAt && now < firstExchangeEnds) { this.wake(firstExchangeEnds); return; }
      }
      this.items.shift();
      if (!head.snapshot) this.queuedBytes -= head.text.length;
      else {
        this.firstCatalogAt ||= this.now();
        this.awaitedCatalog = ++this.catalogsWritten;
        if (this.acknowledged) { this.awaitingAck = true; this.catalogSentAt = this.now(); this.ackDeadline = this.catalogSentAt + this.ackTimeoutMs; }
      }
      // The callback runs once the frame left this process's buffer.
      this.ws.send(head.text, () => this.pump());
    }
    // Stopped only by this socket's own buffer: look again shortly even if no
    // write callback is outstanding (another writer may have filled it).
    if (!this.closed && this.items.length && this.ws.readyState === OPEN && this.ws.bufferedAmount >= this.lowWater) this.wake(this.now() + 50);
  }
}
