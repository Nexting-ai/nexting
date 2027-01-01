// A disposable Postgres for hosted-store tests. Uses NAC_TEST_DATABASE_URL
// (a server where the test may create and drop databases) or starts a private
// cluster with the local `initdb`/`pg_ctl` on a Unix socket only. Returns null
// when neither exists; callers then skip and say so.
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { postgresPrefix } from "../../../tests/postgres-socket.mjs";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";

const run = promisify(execFile);
type Cluster = { adminUrl: (database: string) => string; stop: () => Promise<void> };
let cluster: Promise<Cluster | null> | undefined;

function binary(name: string): string | null {
  const candidates = [...(process.env.PATH ?? "").split(path.delimiter), "/opt/homebrew/bin", "/usr/local/bin", "/usr/lib/postgresql/17/bin", "/usr/lib/postgresql/16/bin", "/usr/lib/postgresql/15/bin", "/usr/lib/postgresql/14/bin"];
  for (const directory of candidates) if (directory && existsSync(path.join(directory, name))) return path.join(directory, name);
  return null;
}
async function start(): Promise<Cluster | null> {
  const configured = process.env.NAC_TEST_DATABASE_URL;
  if (configured) {
    return { adminUrl: database => { const url = new URL(configured); url.pathname = "/" + database; return url.toString(); }, stop: async () => undefined };
  }
  const initdb = binary("initdb"), pgCtl = binary("pg_ctl");
  if (!initdb || !pgCtl) return null;
  const root = await mkdtemp(postgresPrefix());
  const data = path.join(root, "d");
  await run(initdb, ["-D", data, "-U", "postgres", "--auth=trust", "--no-locale", "-E", "UTF8"], { env: { ...process.env, LC_ALL: "C" } });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  await run(pgCtl, ["-D", data, "-l", path.join(root, "log"), "-w", "-o", `-p ${port} -k ${root} -c listen_addresses='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`, "start"]);
  const emergencyStop = () => {
    try { execFileSync(pgCtl, ["-D", data, "-m", "immediate", "stop"], { stdio: "ignore" }); } catch { /* best effort */ }
  };
  const stop = async () => {
    await run(pgCtl, ["-D", data, "-m", "immediate", "stop"]).catch(() => undefined);
    process.off("exit", emergencyStop);
    await rm(root, { recursive: true, force: true });
  };
  process.once("exit", emergencyStop);
  return { adminUrl: database => `postgresql://postgres@localhost/${database}?host=${encodeURIComponent(root)}&port=${port}`, stop };
}

/** A fresh, empty database; dropped by the returned cleanup. */
export async function disposableDatabase(): Promise<{ url: string; drop: () => Promise<void> } | null> {
  cluster ??= start().catch(error => { console.error(`postgres fixture unavailable: ${(error as Error).message}`); return null; });
  const ready = await cluster;
  if (!ready) return null;
  const name = `nac_test_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Client({ connectionString: ready.adminUrl("postgres") });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  return {
    url: ready.adminUrl(name),
    drop: async () => {
      const client = new pg.Client({ connectionString: ready.adminUrl("postgres") });
      await client.connect();
      try { await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await client.end(); }
    },
  };
}
export async function stopPostgres(): Promise<void> {
  const ready = await cluster;
  cluster = undefined;
  await ready?.stop();
}
