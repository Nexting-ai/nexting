// Pieces of the computer launcher that do not start anything: finding and
// checking Agents, the startup table, the egress choice and the LaunchAgent.
// deploy/computer.mjs wires them together; tests import them directly.
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const LAUNCH_AGENT_LABEL = 'dev.nexting.agent-control.computer';
/** Set in the LaunchAgent so the launcher knows nobody is watching a terminal. */
export const SERVICE_ENV = 'NEXTING_AGENT_CONTROL_SERVICE';
/** Installers that do not add themselves to a non-login PATH. The bridges get
 * these on PATH too: adapters such as pi-acp start their own CLI by name. */
export const EXTRA_DIRS = ['.local/bin', '.kimi-code/bin', '.grok/bin', '.opencode/bin', '.paradev/bin', '.hermes/bin',
  '.openclaw/bin', '.npm-global/bin', '.volta/bin', 'Library/pnpm', '.bun/bin', '.cargo/bin'];

export function searchPath(env = process.env, home = os.homedir()) {
  return [...new Set([...(env.PATH ?? '').split(path.delimiter).filter(Boolean),
    ...EXTRA_DIRS.map(dir => path.join(home, dir)), '/opt/homebrew/bin', '/usr/local/bin'])].join(path.delimiter);
}

/** The bridge's own modules, so the launcher reports exactly what the bridge
 * will do: the same program resolver, sign-in check and egress guard. */
export async function loadBridgeModules(root) {
  const dist = name => import(pathToFileURL(path.join(root, 'packages/bridge/cc-bridge/dist', name)).href);
  const [readiness, config] = await Promise.all([dist('selfhost/agent-readiness.js'), dist('selfhost/config.js')]);
  await readiness.loadCodexEgressResolver();
  return { readiness, config };
}

/** Each engine's private bridge state directory, where its explicit egress
 * policy lives. Same derivation as the guardian (canonical root, namespace). */
export function stateDirectoryFor(modules, bridgeStateRoot, owner, engine) {
  const root = modules.config.canonicalStateRoot(bridgeStateRoot);
  if (!owner?.bridges?.[engine]) return path.join(root, 'unpaired', engine);
  const connection = modules.config.parseSelfHostedConnection(
    { version: 1, serverUrl: owner.serverUrl, accountScope: owner.accountScope, bridges: owner.bridges }, engine);
  return path.join(root, modules.config.selfHostedStateNamespace(connection), engine);
}

/** Readiness for every supported Agent. `stateDirectory(engine)` enables the
 * egress check; without it only program and sign-in are checked. */
export function checkAgents(modules, { env = process.env, home = os.homedir(), platform = process.platform, stateDirectory, only } = {}) {
  const { COMPUTER_AGENTS, agentReadiness, probeSelfHostedEgress } = modules.readiness;
  return COMPUTER_AGENTS.filter(agent => !only || only.includes(agent.id)).map(agent => agentReadiness(agent.id, {
    home, env, platform,
    ...(stateDirectory ? { egress: engine => probeSelfHostedEgress(engine, stateDirectory(agent.id)) } : {}),
  }));
}

function shortPath(file, home) {
  return file && home && file.startsWith(home + path.sep) ? '~' + file.slice(home.length) : file;
}
function where(row, home) {
  if (!row.program) return '';
  const source = row.programSource === 'environment' ? ' (from environment)' : row.programSource === 'custom' ? ' (chosen path)' : '';
  return shortPath(row.program, home) + source;
}

/** One line per Agent (plus indented fix lines), in the launcher's English. */
export function formatAgentTable(rows, selected, { home = os.homedir() } = {}) {
  const lines = ['Agents on this computer:'];
  const width = Math.max(...rows.map(row => row.name.length)) + 2;
  for (const row of rows) {
    const name = '  ' + row.name.padEnd(width);
    let state;
    let notes = [];
    if (row.state === 'not_installed') {
      state = 'not found'; notes = row.fix ?? [];
    } else if (!selected.includes(row.engine)) {
      state = 'not selected  ' + where(row, home);
    } else if (row.state === 'blocked') {
      state = 'blocked: ' + row.detail.replace(/^Network exit unknown: /, 'network exit unknown, ').replace(/\.$/, '');
      notes = row.fix ?? [];
    } else if (row.state === 'login_required') {
      state = 'not logged in  ' + where(row, home); notes = [row.detail];
    } else {
      state = 'connected  ' + where(row, home) + (row.signIn === 'unknown' ? '  (sign-in not checked)' : '');
    }
    lines.push(name + state);
    for (const note of notes) lines.push(' '.repeat(name.length + 2) + note);
  }
  const waiting = rows.filter(row => selected.includes(row.engine) && (row.state === 'blocked' || row.state === 'login_required'));
  if (waiting.length) {
    lines.push(`${waiting.map(row => row.name).join(', ')} ${waiting.length === 1 ? 'is' : 'are'} connected but cannot work yet. ` +
      'The phone shows why; after the fix it works without restarting this command.');
  }
  return lines.join('\n');
}

/** What the phone needs: codes only (see relay `/selfhost/engine-readiness`). */
export function readinessReport(modules, rows, selected) {
  return Object.fromEntries(rows.filter(row => selected.includes(row.engine)).map(row => [row.engine, modules.readiness.phoneReadiness(row)]));
}

/** One-line change notices for a running launcher. */
export function readinessChanges(previous, next) {
  const before = new Map(previous.map(row => [row.engine, row]));
  return next.filter(row => {
    const old = before.get(row.engine);
    return old && (old.state !== row.state || old.signIn !== row.signIn || old.reason !== row.reason);
  }).map(row => `${row.name}: ${row.state === 'ready' ? 'ready' : row.state === 'blocked' ? 'blocked: ' + row.detail
    : row.state === 'login_required' ? 'not logged in. ' + row.detail : 'not found'}`);
}

// ---------------------------------------------------------------------------
// Staying resident: a per-user LaunchAgent with its own label.

/** Environment the background service needs from the shell that installs it.
 * Paths, locale, proxies and NEXTING_*_BIN program choices; never API keys. */
const CAPTURED_ENV = /^(?:PATH|LANG|LC_ALL|TZ|https?_proxy|all_proxy|no_proxy|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|CODEX_HOME|CLAUDE_CONFIG_DIR|GROK_HOME|HERMES_HOME|PI_CODING_AGENT_DIR|XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME|NEXTING_[A-Z0-9_]+_BIN|NEXTING_PUSH_GATEWAY_URL)$/;
export function serviceEnvironment(env = process.env, home = os.homedir()) {
  const out = {};
  for (const [key, value] of Object.entries(env)) if (CAPTURED_ENV.test(key) && typeof value === 'string' && value) out[key] = value;
  out.PATH = searchPath(env, home);
  out[SERVICE_ENV] = 'launchd';
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function plistValue(value, indent) {
  const pad = '  '.repeat(indent);
  if (value === true) return `${pad}<true/>`;
  if (value === false) return `${pad}<false/>`;
  if (typeof value === 'number') return `${pad}<integer>${value}</integer>`;
  if (Array.isArray(value)) return `${pad}<array>\n${value.map(item => plistValue(item, indent + 1)).join('\n')}\n${pad}</array>`;
  if (value && typeof value === 'object') {
    return `${pad}<dict>\n${Object.entries(value).map(([key, item]) => `${pad}  <key>${xml(key)}</key>\n${plistValue(item, indent + 1)}`).join('\n')}\n${pad}</dict>`;
  }
  return `${pad}<string>${xml(value)}</string>`;
}

export function launchAgentFiles(computerHome, userHome = os.homedir(), label = LAUNCH_AGENT_LABEL) {
  return { plist: path.join(userHome, 'Library/LaunchAgents', `${label}.plist`), log: path.join(computerHome, 'logs', 'computer.log') };
}

/** RunAtLoad + KeepAlive on failure: starts at login and comes back after a
 * crash, but a clean stop (exit 0) stays stopped. */
export function launchAgentPlist({ label = LAUNCH_AGENT_LABEL, node, script, root, computerHome, port, engines, env, log, extraArgs = [] }) {
  const args = [node, script, '--home', computerHome, '--port', String(port), ...(engines ? ['--engines', engines.join(',')] : []), ...extraArgs];
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n' + plistValue({
      Label: label,
      ProgramArguments: args,
      WorkingDirectory: root,
      EnvironmentVariables: env,
      RunAtLoad: true,
      KeepAlive: { SuccessfulExit: false },
      // A failing start (for example Cloudflare limiting new addresses) must
      // not spin: launchd waits at least this long between launches.
      ThrottleInterval: 30,
      StandardOutPath: log,
      StandardErrorPath: log,
    }, 0) + '\n</plist>\n';
}

function launchctl(run, ...args) {
  const result = run('/bin/launchctl', args);
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}
export function defaultRun(command, args) {
  return spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Write the plist (owner-only: captured proxy URLs may carry credentials),
 * check it, and (unless `load` is false) replace any loaded copy. */
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** After `bootout`, launchd may still be stopping the job and its children
 * may still hold the port. Wait (bounded) until the job is gone and the port
 * is free, so the next start does not find the old relay answering. */
export async function waitForUnload({ label = LAUNCH_AGENT_LABEL, uid = process.getuid?.(), run = defaultRun, portFree = async () => true,
  timeoutMs = 20_000, intervalMs = 250, sleep = pause, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  let loaded = true, free = false;
  for (;;) {
    loaded = launchctl(run, 'print', `gui/${uid}/${label}`).ok;
    free = !loaded && await portFree();
    if (free) return;
    if (now() >= deadline) break;
    await sleep(intervalMs);
  }
  throw new Error(loaded
    ? `${label} did not stop within ${Math.round(timeoutMs / 1000)} s; run: launchctl bootout gui/${uid}/${label}`
    : `The previous service stopped but something still answers on its port after ${Math.round(timeoutMs / 1000)} s. ` +
      'Find it with: lsof -nP -iTCP -sTCP:LISTEN | grep node   and stop it, then try again.');
}

export async function installLaunchAgent({ plistPath, plist, log, label = LAUNCH_AGENT_LABEL, uid = process.getuid?.(), run = defaultRun, load = true, portFree, wait = {} }) {
  await mkdir(path.dirname(plistPath), { recursive: true });
  await mkdir(path.dirname(log), { recursive: true, mode: 0o700 });
  const temp = `${plistPath}.${process.pid}.tmp`;
  await writeFile(temp, plist, { mode: 0o600 });
  const lint = run('/usr/bin/plutil', ['-lint', temp]);
  if (lint.status !== 0) { await rm(temp, { force: true }); throw new Error(`The generated LaunchAgent is invalid: ${(lint.stdout || lint.stderr || '').trim()}`); }
  await rename(temp, plistPath);
  if (!load) return { loaded: false };
  const domain = `gui/${uid}`;
  if (launchctl(run, 'print', `${domain}/${label}`).ok) {
    launchctl(run, 'bootout', `${domain}/${label}`);
    await waitForUnload({ label, uid, run, portFree, ...wait });
  } else if (portFree && !await portFree()) {
    throw new Error('Something already answers on the service port. Stop it first (npm run computer in a terminal: Ctrl-C).');
  }
  const boot = launchctl(run, 'bootstrap', domain, plistPath);
  if (!boot.ok) throw new Error(`launchctl could not load ${label}: ${boot.output}`);
  return { loaded: true };
}

export async function uninstallLaunchAgent({ plistPath, label = LAUNCH_AGENT_LABEL, uid = process.getuid?.(), run = defaultRun, portFree, wait = {} }) {
  if (launchctl(run, 'print', `gui/${uid}/${label}`).ok) {
    launchctl(run, 'bootout', `gui/${uid}/${label}`);
    await waitForUnload({ label, uid, run, portFree, ...wait });
  }
  let removed = true;
  try { await rm(plistPath); } catch (error) { if (error.code === 'ENOENT') removed = false; else throw error; }
  return { removed };
}

export async function launchAgentState({ plistPath, label = LAUNCH_AGENT_LABEL, uid = process.getuid?.(), run = defaultRun }) {
  let installed = true;
  try { await readFile(plistPath); } catch (error) { if (error.code === 'ENOENT') installed = false; else throw error; }
  const printed = launchctl(run, 'print', `gui/${uid}/${label}`);
  const pid = /^\s*pid = (\d+)/m.exec(printed.output)?.[1];
  const lastExit = /^\s*last exit code = (.+)$/m.exec(printed.output)?.[1];
  return { installed, loaded: printed.ok, pid: pid ? Number(pid) : undefined, lastExit };
}

// ---------------------------------------------------------------------------
// Telling the relay (and so the phone) each Agent's state.

/** Publishes the latest report until the relay confirms it. A failure is
 * retried with backoff; a confirmed report is still repeated every
 * `refreshMs` (the relay keeps it in memory only). Only the newest report is
 * ever sent. */
export function createReadinessPublisher({ post, log = () => {}, retryMs = [2_000, 5_000, 15_000, 30_000, 60_000], refreshMs = 300_000,
  now = Date.now, setTimer = (callback, ms) => { const timer = setTimeout(callback, ms); timer.unref?.(); return timer; }, clearTimer = clearTimeout } = {}) {
  let latest = null, confirmed = null, confirmedAt = 0, failures = 0, retry = null, inFlight = null;
  async function attempt() {
    if (inFlight) return inFlight;
    const body = latest;
    inFlight = (async () => {
      try {
        await post(JSON.parse(body));
        confirmed = body; confirmedAt = now(); failures = 0;
      } catch (error) {
        const delay = retryMs[Math.min(failures, retryMs.length - 1)];
        failures++;
        log(`Could not tell the relay each Agent's state (${error.message}); trying again in ${Math.round(delay / 1000)} s.`);
        if (retry === null) retry = setTimer(() => { retry = null; void attempt(); }, delay);
      } finally { inFlight = null; }
      // A newer report arrived while this one was in flight.
      if (latest !== body && latest !== confirmed && retry === null) await attempt();
    })();
    return inFlight;
  }
  return {
    /** Offer the current report; sends when it is new, unconfirmed or due. */
    publish(report) {
      latest = JSON.stringify(report);
      if (retry !== null) return Promise.resolve(); // backoff owns the next try
      if (latest === confirmed && now() - confirmedAt < refreshMs) return Promise.resolve();
      return attempt();
    },
    confirmed: () => confirmed === null ? null : JSON.parse(confirmed),
    stop() { if (retry !== null) clearTimer(retry); retry = null; },
  };
}
