import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SELF_HOSTED_STATE_ENV } from "../src/bridge-profile.js";
import { createBoundedNetworkFetch, createControlPlaneTransport } from "../src/control-plane-transport.js";
import { createNetworkResourceBudget, NETWORK_RESOURCE_LIMITS, type NetworkResourceBudget, type NetworkResourceKind } from "../src/network-resource-budget.js";

const constructors = vi.hoisted(() => ({ agent: vi.fn(), proxy: vi.fn() }));
vi.mock("undici", async importOriginal => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    Agent: class extends actual.Agent {
      constructor(...args: ConstructorParameters<typeof actual.Agent>) { super(...args); constructors.agent(); }
    },
    ProxyAgent: class extends actual.ProxyAgent {
      constructor(...args: ConstructorParameters<typeof actual.ProxyAgent>) { super(...args); constructors.proxy(); }
    },
  };
});

const resources: { close(): void | Promise<void> }[] = [];
const directories: string[] = [];
const url = "http://127.0.0.1:1/synthetic-only";
let physicalFetch = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv(SELF_HOSTED_STATE_ENV, "");
  physicalFetch = vi.fn<typeof fetch>().mockImplementation(async () => new Response("ok"));
  vi.stubGlobal("fetch", physicalFetch);
  constructors.agent.mockClear(); constructors.proxy.mockClear();
});
afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) await resource.close();
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(selfhost = true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-control-dial-"));
  directories.push(directory);
  if (selfhost) vi.stubEnv(SELF_HOSTED_STATE_ENV, path.join(directory, "profile"));
  let clock = 1_000;
  const budget = createNetworkResourceBudget({ directory: path.join(directory, "budget"), now: () => clock });
  resources.push(budget);
  const transport = createControlPlaneTransport({ NEXTING_CC_PROXY: "" }, { resourceBudget: budget });
  resources.push(transport);
  return { budget, transport, advance: (now: number) => { clock = now; } };
}
async function occupied(budget: NetworkResourceBudget, kind: NetworkResourceKind) {
  return (await budget.snapshot!()).banks.find(bank => bank.kind === kind)!.occupied;
}
function exhaustDial(budget: NetworkResourceBudget, kind: "controlDial" | "dataDial" = "controlDial") {
  for (let index = 0; index < NETWORK_RESOURCE_LIMITS[kind]; index++) {
    const lease = budget.tryAcquire(kind); expect(lease).not.toBeNull(); lease!.release();
  }
}
function observe(promise: Promise<Response>) {
  let settled = false;
  // Attach the rejection handler immediately, including for the expected red
  // fail-fast implementation. An assertion must never leave an orphan request.
  const result = promise.then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
  return { result, settled: () => settled };
}
async function until(predicate: () => boolean) {
  const deadline = performance.now() + 2_000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("synthetic_admission_wait_timeout");
    await delay(10);
  }
}

test("selfhost fifth dial waits for the unchanged four-per-second bank without creating a dispatcher", async () => {
  const { budget, transport, advance } = fixture();
  for (let index = 0; index < 4; index++) expect(await (await transport.fetch(url)).text()).toBe("ok");
  const pending = observe(transport.fetch(url));
  await delay(120);
  expect(pending.settled()).toBe(false);
  expect(physicalFetch).toHaveBeenCalledTimes(4);
  expect(constructors.agent).toHaveBeenCalledTimes(4);
  expect(await occupied(budget, "controlHttp")).toBe(1);
  expect(await occupied(budget, "controlSocket")).toBe(0);
  expect(await occupied(budget, "controlDial")).toBe(4);
  advance(1_999); await delay(120);
  expect(pending.settled()).toBe(false);
  expect(constructors.agent).toHaveBeenCalledTimes(4);
  advance(2_000);
  const completed = await pending.result;
  expect("error" in completed ? completed.error : undefined).toBeUndefined();
  expect(await ("value" in completed ? completed.value.text() : Promise.reject(completed.error))).toBe("ok");
  expect(physicalFetch).toHaveBeenCalledTimes(5);
  expect(constructors.agent).toHaveBeenCalledTimes(5);
  expect(await occupied(budget, "controlHttp")).toBe(0);
  expect(await occupied(budget, "controlSocket")).toBe(0);
});

test("at most two control requests wait; cancel releases admission and never starts a late socket", async () => {
  const { budget, transport, advance } = fixture();
  exhaustDial(budget);
  const first = new AbortController(), second = new AbortController();
  const one = observe(transport.fetch(url, { signal: first.signal }));
  const two = observe(transport.fetch(new Request(url, { signal: second.signal })));
  await delay(220);
  expect(one.settled()).toBe(false); expect(two.settled()).toBe(false);
  await expect(transport.fetch(url)).rejects.toThrow("network_http_budget_exhausted");
  expect(await occupied(budget, "controlHttp")).toBe(2);
  expect(await occupied(budget, "controlSocket")).toBe(0);
  expect(constructors.agent).not.toHaveBeenCalled();
  expect(constructors.proxy).not.toHaveBeenCalled();
  first.abort(new Error("generation_replaced")); second.abort(new Error("request_canceled"));
  expect(await one.result).toMatchObject({ error: { message: "generation_replaced" } });
  expect(await two.result).toMatchObject({ error: { message: "request_canceled" } });
  expect(await occupied(budget, "controlHttp")).toBe(0);
  expect(await occupied(budget, "controlSocket")).toBe(0);
  advance(2_000); await delay(120);
  expect(physicalFetch).not.toHaveBeenCalled();
  expect(constructors.agent).not.toHaveBeenCalled();
  // Cancellation returns the HTTP permits; injected budgets remain usable.
  expect(await (await transport.fetch(url)).text()).toBe("ok");
});

test("close cancels waiting work and drains bookkeeping without delayed construction", async () => {
  const { budget, transport, advance } = fixture();
  exhaustDial(budget);
  const pending = observe(transport.fetch(url));
  await delay(120);
  expect(pending.settled()).toBe(false);
  await transport.close();
  expect(await pending.result).toMatchObject({ error: { message: "network_transport_closed" } });
  expect(await occupied(budget, "controlHttp")).toBe(0);
  expect(await occupied(budget, "controlSocket")).toBe(0);
  advance(2_000); await delay(120);
  expect(physicalFetch).not.toHaveBeenCalled(); expect(constructors.agent).not.toHaveBeenCalled();
  await expect(transport.fetch(url)).rejects.toThrow("network_transport_closed");
  const lease = budget.tryAcquire("controlHttp"); expect(lease).not.toBeNull(); lease!.release();
});

test("already canceled work never takes physical admission", async () => {
  const { budget, transport } = fixture();
  const acquire = vi.spyOn(budget, "tryAcquire");
  const controller = new AbortController(); controller.abort(new Error("generation_already_replaced"));
  await expect(transport.fetch(url, { signal: controller.signal })).rejects.toThrow("generation_already_replaced");
  expect(acquire.mock.calls).toEqual([["controlHttp"]]);
  expect(await occupied(budget, "controlHttp")).toBe(0);
  expect(physicalFetch).not.toHaveBeenCalled(); expect(constructors.agent).not.toHaveBeenCalled();
});

test("the existing 30-second request deadline also bounds admission waiting", async () => {
  const { budget, transport, advance } = fixture();
  exhaustDial(budget);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = observe(transport.fetch(url));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(pending.settled()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending.result).toMatchObject({ error: { message: "network_http_deadline" } });
  expect(await occupied(budget, "controlHttp")).toBe(0);
  expect(await occupied(budget, "controlSocket")).toBe(0);
  vi.useRealTimers(); advance(2_000); await delay(120);
  expect(physicalFetch).not.toHaveBeenCalled(); expect(constructors.agent).not.toHaveBeenCalled();
});

test("admission does not reset the deadline for an unread response body", async () => {
  const { budget, transport, advance } = fixture();
  exhaustDial(budget);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = observe(transport.fetch(url));
  await vi.advanceTimersByTimeAsync(29_000);
  expect(pending.settled()).toBe(false);
  advance(2_000);
  await until(pending.settled);
  const result = await pending.result;
  expect("value" in result).toBe(true);
  expect(await occupied(budget, "controlSocket")).toBe(1);
  await vi.advanceTimersByTimeAsync(1_000);
  if (!("value" in result)) throw result.error;
  await expect(result.value.text()).rejects.toThrow("network_http_deadline");
  expect(await occupied(budget, "controlHttp")).toBe(0);
  expect(await occupied(budget, "controlSocket")).toBe(0);
  expect(physicalFetch).toHaveBeenCalledTimes(1);
});

test("official control transport still fails immediately on exhausted dial admission", async () => {
  const { budget, transport } = fixture(false);
  exhaustDial(budget);
  await expect(transport.fetch(url)).rejects.toThrow("network_dial_budget_exhausted");
  expect(await occupied(budget, "controlHttp")).toBe(0);
  expect(await occupied(budget, "controlSocket")).toBe(0);
  expect(constructors.agent).not.toHaveBeenCalled(); expect(physicalFetch).not.toHaveBeenCalled();
});

test.each(["controlHttp", "dataHttp"] as const)("shared %s fetch remains fail-fast without an explicit transport opt-in", async kind => {
  const { budget } = fixture();
  exhaustDial(budget, kind === "controlHttp" ? "controlDial" : "dataDial");
  const fetcher = createBoundedNetworkFetch({ budget, kind }); resources.push(fetcher);
  await expect(fetcher(url)).rejects.toThrow("network_dial_budget_exhausted");
  expect(await occupied(budget, kind)).toBe(0);
  expect(constructors.agent).not.toHaveBeenCalled(); expect(physicalFetch).not.toHaveBeenCalled();
});

test("the selfhost control option never enables waiting in the data lane", async () => {
  const { budget } = fixture();
  exhaustDial(budget, "dataDial");
  const fetcher = createBoundedNetworkFetch({ budget, kind: "dataHttp", waitForControlDial: true }); resources.push(fetcher);
  await expect(fetcher(url)).rejects.toThrow("network_dial_budget_exhausted");
  expect(await occupied(budget, "dataHttp")).toBe(0);
  expect(await occupied(budget, "dataSocket")).toBe(0);
  expect(constructors.agent).not.toHaveBeenCalled(); expect(physicalFetch).not.toHaveBeenCalled();
});

test("cancellation at successful dial admission releases both leases before dispatcher construction", async () => {
  const { budget, transport } = fixture();
  const controller = new AbortController();
  const acquire = budget.tryAcquire.bind(budget);
  vi.spyOn(budget, "tryAcquire").mockImplementation(kind => {
    const lease = acquire(kind);
    if (kind === "controlDial" && lease) controller.abort(new Error("generation_changed_at_admission"));
    return lease;
  });
  await expect(transport.fetch(url, { signal: controller.signal })).rejects.toThrow("generation_changed_at_admission");
  const snapshot = await budget.snapshot!();
  expect(snapshot.banks.find(bank => bank.kind === "controlDial")!.slots.filter(slot => slot.state === "held")).toHaveLength(0);
  expect(await occupied(budget, "controlHttp")).toBe(0);
  expect(await occupied(budget, "controlSocket")).toBe(0);
  expect(constructors.agent).not.toHaveBeenCalled(); expect(physicalFetch).not.toHaveBeenCalled();
});

test("physical capacity remains six and exhaustion does not wait or spend a dial", async () => {
  const { budget, transport } = fixture();
  const sockets = Array.from({ length: 6 }, () => budget.tryAcquire("controlSocket"));
  expect(sockets.every(Boolean)).toBe(true);
  try {
    await expect(transport.fetch(url)).rejects.toThrow("network_socket_budget_exhausted");
    expect(await occupied(budget, "controlSocket")).toBe(6);
    expect(await occupied(budget, "controlDial")).toBe(0);
    expect(await occupied(budget, "controlHttp")).toBe(0);
    expect(constructors.agent).not.toHaveBeenCalled(); expect(physicalFetch).not.toHaveBeenCalled();
  } finally { for (const socket of sockets) socket!.release(); }
});

test("an admitted write failure is returned once without retrying the physical request", async () => {
  const { budget, transport, advance } = fixture();
  exhaustDial(budget);
  physicalFetch.mockRejectedValue(new Error("synthetic_write_outcome_unknown"));
  const pending = observe(transport.fetch(url, { method: "POST", body: "synthetic" }));
  await delay(120); expect(pending.settled()).toBe(false);
  advance(2_000);
  expect(await pending.result).toMatchObject({ error: { message: "synthetic_write_outcome_unknown" } });
  await delay(120);
  expect(physicalFetch).toHaveBeenCalledTimes(1); expect(constructors.agent).toHaveBeenCalledTimes(1);
  expect(await occupied(budget, "controlHttp")).toBe(0);
  expect(await occupied(budget, "controlSocket")).toBe(0);
});
