import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawnPortableChild, waitForProcessGroupExit } from "./cli-runner.js";
import { quotaAccountScope } from "./quota-accounts.js";

export function antigravityScope(email: unknown): string | null {
  if (typeof email !== "string" || email.length > 320 || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) return null;
  return quotaAccountScope("Antigravity", email.toLowerCase());
}

export async function antigravityLogin(run: (args: string[]) => Promise<string>): Promise<string | null> {
  // Don't call login on older clients which may start interactive authentication.
  const version = (await run(["--version"])).trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  const [major, minor, patch] = version.split(".").map(Number);
  if (major < 1 || (major === 1 && (minor < 5 || (minor === 5 && patch < 28)))) return null;
  const status = (await run(["login", "--status"])).trim();
  return antigravityScope(/^Signed in as (\S+) \(Google OAuth\)\.$/.exec(status)?.[1]);
}

const tiers = ["Google AI Plus", "Google AI Pro", "Google AI Ultra", "Google One AI Premium",
  "Free", "Plus", "Pro", "Ultra", "Standard", "Business", "Enterprise"];
export function antigravityPlan(tier: unknown): string | undefined {
  return typeof tier === "string" ? tiers.find(t => t.toLowerCase() === tier.trim().toLowerCase()) : undefined;
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// agy sends status JSON on stdin, including private session metadata. Relay
// only the two account fields over a private local socket, never argv or disk.
const relay = [
  'let d; try { d = JSON.parse(require("node:fs").readFileSync(0, "utf8")); } catch { process.exit(0); }',
  'if (d.product === "antigravity" && typeof d.email === "string" && d.email.length <= 320 &&',
  '    typeof d.plan_tier === "string" && d.plan_tier && d.plan_tier.length <= 64)',
  '  require("node:net").createConnection(process.argv[1]).on("error", () => {}).end(JSON.stringify([d.email, d.plan_tier]));',
].join(" ");

type TierResult = { plan?: string; conflict?: true };

// https://antigravity.google/docs/cli/statusline/ — plan_tier is only
// supplied to the interactive status line. Never send a prompt, accept a
// workspace trust dialog, change user settings or log the terminal output.
export async function antigravityStatusLine(bin: string, env: NodeJS.ProcessEnv, scope: string): Promise<TierResult> {
  if (process.platform !== "darwin" && process.platform !== "linux") return {};
  const cwd = await mkdtemp(path.join(tmpdir(), "agy-"));
  const socket = path.join(cwd, "s");
  const server = createServer();
  try {
    if (Buffer.byteLength(socket) > 103) return {};
    const tier = new Promise<TierResult>(resolve => {
      server.on("connection", connection => {
        let data = "";
        connection.setTimeout(1_000, () => connection.destroy()).unref();
        connection.on("error", () => {}).setEncoding("utf8").on("data", chunk => {
          data += chunk;
          if (data.length > 512) connection.destroy();
        }).on("end", () => {
          try {
            const [email, plan] = JSON.parse(data);
            resolve(antigravityScope(email) === scope ? { plan: antigravityPlan(plan) } : { conflict: true });
          } catch { /* wait for a complete frame */ }
        });
      });
    });
    await new Promise<void>((resolve, reject) => server.on("error", reject).listen(socket, resolve));
    const command = [process.execPath, "-e", relay, socket].map(quote).join(" ");
    const settings = JSON.stringify({ statusLine: { type: "command", command, enabled: true } });
    const invocation = [bin, "--settings", settings];
    const args = process.platform === "darwin" ? ["-q", "/dev/null", ...invocation]
      : ["-q", "-e", "-c", invocation.map(quote).join(" "), "/dev/null"];
    // Node's child stdin is a socket. BSD script requires an actual pipe.
    const { child, detachedGroup } = spawnPortableChild("/bin/sh",
      ["-c", '/bin/cat | /usr/bin/script "$@"', "script", ...args], cwd, { ...env, SHELL: "/bin/sh", TERM: "xterm-256color" });
    const closed = new Promise<void>(resolve => {
      const done = () => resolve();
      child.on("error", done).on("close", done);
      child.stdin?.on("error", done);
      child.stdout?.on("error", done).resume();
      child.stderr?.on("error", done).resume();
    });
    try {
      return await Promise.race([tier, closed, delay(8_000, undefined, { ref: false })]) ?? {};
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin?.end("\x03\x03");
        await Promise.race([closed, delay(1_000, undefined, { ref: false })]);
      }
      await waitForProcessGroupExit(child, detachedGroup, true);
    }
  } finally {
    server.close();
    await rm(cwd, { force: true, recursive: true });
  }
}
