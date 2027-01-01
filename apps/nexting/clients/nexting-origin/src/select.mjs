import { ORIGIN_BUDGET_MS, isNextingHost } from "./policy.mjs";

/** Walk system, then remembered, then a non-system lookup. Stop at the first
 * probed-good address. Never returns an address that failed the probe. */
export async function selectVerifiedAddress(host, deps) {
  const started = deps.now();
  const budgetMs = deps.budgetMs ?? ORIGIN_BUDGET_MS;
  const deadline = started + budgetMs;
  const observations = [];
  if (!isNextingHost(host)) {
    return { state: "searching", elapsedMs: 0, observations };
  }
  const seen = new Set(deps.exclude ?? []);
  const paths = [
    ["system", async () => deps.systemAddresses(host)],
    // `remembered` may be async (the address book is a file).
    ["remembered", async () => ((await deps.remembered(host)) ?? []).map((entry) => entry.address)],
    ["doh", async () => deps.dohAddresses(host)],
  ];
  for (const [path, load] of paths) {
    if (deps.now() > deadline) break;
    let addresses = [];
    try {
      addresses = await load();
    } catch (error) {
      observations.push({ path, result: "rejected", rejection: "timeout", elapsedMs: deps.now() - started });
      continue;
    }
    const candidates = [...new Set(addresses ?? [])].filter(address => address && !seen.has(address));
    for (const [index, address] of candidates.entries()) {
      seen.add(address);
      let probed;
      try {
        // A silent first address can otherwise consume every retry. Keep the
        // last fresh address's entire remainder, and never extend the deadline.
        const remaining = deadline - deps.now();
        if (remaining <= 0) break;
        const more = path !== "doh" || index + 1 < candidates.length;
        const budget = deps.retry && more ? Math.ceil(remaining / 2) : remaining;
        probed = await deps.probe(host, address, budget);
      } catch {
        probed = { ok: false, rejection: "timeout" };
      }
      if (probed?.ok) {
        const plan = {
          state: "verified",
          address,
          via: probed.via === "proxy" ? "proxy" : "direct",
          path,
          elapsedMs: deps.now() - started,
          observations,
        };
        // A kept socket is the verified connection itself (no second handshake).
        if (probed.socket) Object.defineProperty(plan, "socket", { value: probed.socket, enumerable: false });
        return plan;
      }
      observations.push({
        path,
        result: "rejected",
        rejection: probed?.rejection ?? "timeout",
        leafOrg: probed?.leafOrg,
        spkiPrefix: probed?.spkiPrefix,
        elapsedMs: deps.now() - started,
      });
    }
  }
  return { state: "searching", elapsedMs: deps.now() - started, observations };
}
