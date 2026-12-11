export const COUNTERS = [
  "request_error", "ip_rate_limited", "computer_rate_limited",
  "challenge_issued", "challenge_rejected", "session_issued", "session_rejected", "session_unauthorized",
  "device_registered", "device_rejected", "device_deleted", "device_listed",
  "send_accepted", "send_rejected", "send_rate_limited", "send_quota_refunded",
  "apns_sent", "apns_dead", "apns_error",
] as const;
export type Counter = typeof COUNTERS[number];

/**
 * Aggregate counters only. Nothing here accepts a token, a session title, a
 * computer label, a registration id or more than the first four characters of
 * a computerId. Error lines carry only an error name.
 */
export class PushObservability {
  private counters = new Map<Counter, number>();
  private timer?: NodeJS.Timeout;
  constructor(private readonly write: (line: string) => void = line => console.log(line)) {}

  record(name: Counter, delta = 1): void { this.counters.set(name, (this.counters.get(name) ?? 0) + delta); }
  error(name: string): void {
    this.record("request_error");
    // Only an identifier-shaped error name, never a message.
    this.write(JSON.stringify({ event: "nexting_push_error", name: /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "Error" }));
  }
  consume(): Record<Counter, number> {
    const snapshot = Object.fromEntries(COUNTERS.map(name => [name, this.counters.get(name) ?? 0])) as Record<Counter, number>;
    this.counters = new Map();
    return snapshot;
  }
  flush(): void {
    const counters = this.consume();
    if (Object.values(counters).some(value => value !== 0)) this.write(JSON.stringify({ event: "nexting_push_counters", ...counters }));
  }
  start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.flush(), intervalMs);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
