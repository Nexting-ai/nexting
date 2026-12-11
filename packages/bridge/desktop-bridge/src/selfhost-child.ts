#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

type ParentChannel = Pick<NodeJS.Process, "connected" | "send" | "pid" | "once" | "removeListener" | "kill">;
export function bindGuardianParent(host: ParentChannel = process): () => void {
  if (typeof host.send !== "function" || host.connected !== true) throw new Error("selfhost_guardian_parent_required");
  // Before the bridge installs its signal handler, SIGTERM terminates a partial
  // startup. Afterwards the existing standalone CLI owns graceful shutdown.
  const disconnect = () => {
    // A crashed parent cannot supervise the graceful-stop deadline. Keep this
    // local bound even if the native runtime's shutdown is stuck.
    setTimeout(() => { host.kill(host.pid, "SIGKILL"); }, 10_000).unref();
    host.kill(host.pid, "SIGTERM");
  };
  host.once("disconnect", disconnect);
  return () => { host.removeListener("disconnect", disconnect); };
}

export async function selfHostedChildMain(): Promise<void> {
  const unbind = bindGuardianParent();
  const entry = new URL("../../cc-bridge/dist/selfhost-cli.js", import.meta.url);
  const bridge = await import(entry.href) as { selfHostedMain(args: string[]): Promise<void> };
  await bridge.selfHostedMain(process.argv.slice(2));
  const releaseParent = () => {
    unbind();
    if (process.connected) process.disconnect?.();
  };
  // The IPC listener otherwise keeps an already-stopped bridge alive.
  process.once("SIGINT", releaseParent); process.once("SIGTERM", releaseParent);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void selfHostedChildMain().catch(() => {
    console.error("selfhost_guardian_child_start_failed");
    if (process.connected) process.disconnect?.();
    process.exitCode = 1;
  });
}
