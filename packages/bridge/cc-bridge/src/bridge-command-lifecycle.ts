import {
  createProcessLifecycle,
  type ProcessLifecycle,
  type ProcessLifecycleOptions,
} from "./process-lifecycle.js";

export type BridgeCommandLifecycleOptions = Pick<
  ProcessLifecycleOptions,
  "events" | "now" | "onResult" | "setExitCode" | "timeoutMs"
> & {
  stopPeriodicTasks?: () => void | Promise<void>;
  flush?: () => void | Promise<void>;
  stopBridge: () => void | Promise<void>;
  afterStop?: () => void | Promise<void>;
};

export function createBridgeCommandLifecycle(
  options: BridgeCommandLifecycleOptions,
): ProcessLifecycle {
  return createProcessLifecycle({
    ...(options.events ? { events: options.events } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.onResult ? { onResult: options.onResult } : {}),
    ...(options.setExitCode ? { setExitCode: options.setExitCode } : {}),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    steps: [
      ...(options.stopPeriodicTasks
        ? [{ name: "periodic_tasks", run: options.stopPeriodicTasks }]
        : []),
      ...(options.flush ? [{ name: "flush", run: options.flush }] : []),
      { name: "bridge", run: options.stopBridge },
      ...(options.afterStop
        ? [{ name: "after_stop", run: options.afterStop }]
        : []),
    ],
  });
}
