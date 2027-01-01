/** Hold a Nexting fetch until a verified route exists. An abort ends the wait.
 * Only "no verified route yet" is retried: those request bytes were never
 * sent. Any other error belongs to the caller (no blind resend of a POST).
 * Other hosts use the original fetch unchanged. */
import { isNextingHost } from "./policy.mjs";

function aborted(signal) {
  const error = new DOMException("The operation was aborted", "AbortError");
  if (signal?.reason) error.cause = signal.reason;
  return error;
}

export function installOriginFetch(options) {
  const fetchImpl = options.fetchImpl;
  const select = options.select;
  const transport = options.transport;
  const dispatcherFor = options.dispatcherFor ?? (() => undefined);
  const sleep = options.sleep ?? ((ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(aborted(signal));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(aborted(signal));
    }, { once: true });
  }));
  return async function originFetch(input, init) {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const hostname = url.hostname;
    if (!isNextingHost(hostname)) return fetchImpl(input, init);
    const signal = init?.signal;
    let delay = 250;
    for (;;) {
      if (signal?.aborted) throw aborted(signal);
      if (transport) {
        try {
          return await transport(input, init);
        } catch (error) {
          if (signal?.aborted) throw aborted(signal);
          if (!error?.originSearching) throw error;
        }
      } else {
        const plan = await select(hostname, signal);
        if (signal?.aborted) throw aborted(signal);
        if (plan?.state === "verified" && plan.address) {
          const dispatcher = dispatcherFor(plan, url);
          return fetchImpl(input, dispatcher ? { ...init, dispatcher } : init);
        }
      }
      await sleep(delay, signal);
      delay = Math.min(delay * 2, 8000);
    }
  };
}

export function installProcessFetch(overrides = {}) {
  const original = overrides.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const wrapped = installOriginFetch({ fetchImpl: original, ...overrides });
  globalThis.fetch = wrapped;
  return wrapped;
}
