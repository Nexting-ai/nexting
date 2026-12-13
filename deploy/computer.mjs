#!/usr/bin/env node
// One command on the Agent computer: the computer bridges and a phone
// pairing code. With a relay of your own (--hosted-origin, e.g. on your
// server) the bridges connect out to it. Without one, the relay runs on this
// computer: with a connect service (--connect-origin) it gets a stable public
// address through a Cloudflare Tunnel, so restarts never need a new code;
// otherwise (or with --quick-tunnel) a Cloudflare quick tunnel whose address
// changes on every start.
// Conversation content stays end-to-end encrypted either way; the relay only
// carries ciphertext between the phone and this computer.
//
//   npm run computer                 run in this terminal (Ctrl-C stops)
//   npm run computer -- check        list the Agents and what each needs
//   npm run computer -- install      keep it running: start at login, restart after a crash
//   npm run computer -- uninstall    remove that background service
//   npm run computer -- status       is it running, which address, which Agents
//   npm run computer -- pair         show a new phone pairing code from the running service
//   npm run computer -- egress <agent> --proxy <URL> | --direct | --clear
//   npm run computer -- phones                 hosted: phones this computer approved
//   npm run computer -- revoke <device id>     hosted: stop giving that phone keys and revoke it at the relay
//
//   --hosted-origin URL    your own relay to use (default: NEXTING_AGENT_CONTROL_HOSTED_ORIGIN)
//   --connect-origin URL   connect service for a stable address (default: NEXTING_AGENT_CONTROL_CONNECT_ORIGIN)
//   --self-host            run the relay on this computer even if a hosted relay is configured
//   --quick-tunnel         use a Cloudflare quick tunnel (new address and code after each restart)
import { spawn, spawnSync } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  SERVICE_ENV, checkAgents, createReadinessPublisher, formatAgentTable, installLaunchAgent, launchAgentFiles, launchAgentPlist, launchAgentState,
  loadBridgeModules, readinessChanges, readinessReport, searchPath, serviceEnvironment, stateDirectoryFor, uninstallLaunchAgent,
} from './computer-lib.mjs';
import { revokeComputerPush, startComputerPush } from './computer-push.mjs';
import { CHECK_IN_MS, CONNECT_ORIGIN_ENV, connectOrigin, requestTunnel, savedTunnel } from './connect.mjs';
import {
  COMPUTER_HEADER, HOSTED_ORIGIN_ENV, confirmBridgeKeys, connectHosted, hostedOrigin, hostedPaths, identityModule, localBridgeKey, newPairingSecret, pairingUrl,
  processApprovals, pruneUnboundPairings, readApprovedPhones, revokePhone,
} from './hosted.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const relayCli = path.join(root, 'packages/relay/dist/cli.js');
const bridgeCli = path.join(root, 'packages/bridge/desktop-bridge/dist/selfhost-cli.js');
const webDir = path.join(root, 'apps/web/dist');
const USAGE = 'usage: npm run computer -- [check|install|uninstall|status|pair|phones|revoke <device id>] [--engines cc,codex,scheduler,...] [--home DIR] [--hosted-origin URL] [--push-gateway URL]\n' +
  '       [--self-host] [--connect-origin URL | --quick-tunnel | --no-tunnel] [--port 7799]\n' +
  '       npm run computer -- egress <cc|codex|cursor|grok> --proxy <URL> | --direct | --clear [--home DIR]';
const VALUE_FLAGS = { run: ['--engines', '--port', '--home', '--hosted-origin', '--push-gateway', '--connect-origin'], check: ['--engines', '--home', '--hosted-origin'],
  install: ['--engines', '--port', '--home', '--hosted-origin', '--push-gateway', '--connect-origin'],
  uninstall: ['--home'], status: ['--home', '--port', '--hosted-origin'], pair: ['--home', '--port', '--hosted-origin'], egress: ['--home', '--proxy', '--hosted-origin'],
  phones: ['--home', '--hosted-origin'], revoke: ['--home', '--hosted-origin', '--push-gateway'] };
const BOOLEAN_FLAGS = { run: ['--no-tunnel', '--self-host', '--quick-tunnel'], install: ['--dry-run', '--self-host', '--quick-tunnel'], status: ['--self-host'], pair: ['--self-host'], check: ['--self-host'],
  egress: ['--direct', '--clear', '--self-host'] };

function options(argv) {
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'run';
  if (!VALUE_FLAGS[command]) throw new Error(USAGE);
  const rest = argv[0] === command ? argv.slice(1) : argv;
  const values = new Map(), flags = new Set(), positional = [];
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i];
    if ((BOOLEAN_FLAGS[command] ?? []).includes(name) && !flags.has(name)) { flags.add(name); continue; }
    if (VALUE_FLAGS[command].includes(name) && rest[i + 1] && !values.has(name)) { values.set(name, rest[++i]); continue; }
    if ((command === 'egress' || command === 'revoke') && !name.startsWith('--') && !positional.length) { positional.push(name); continue; }
    throw new Error(USAGE);
  }
  const port = Number(values.get('--port') ?? '7799');
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('invalid_port');
  return { command, port, flags, positional, proxy: values.get('--proxy'), hostedOriginFlag: values.get('--hosted-origin'), connectOriginFlag: values.get('--connect-origin'),
    pushGateway: values.get('--push-gateway') ?? process.env.NEXTING_PUSH_GATEWAY_URL,
    home: path.resolve(values.get('--home') ?? path.join(os.homedir(), '.nexting-agent-control-computer')),
    engines: values.get('--engines')?.split(',') };
}
async function exists(file) {
  try { await access(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function which(command) {
  const result = spawnSync('/usr/bin/env', ['which', command], { encoding: 'utf8', env: { ...process.env, PATH: searchPath() } });
  return result.status === 0 ? result.stdout.trim() : null;
}
function findCloudflared() {
  for (const candidate of [which('cloudflared'), '/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']) {
    if (candidate && spawnSync(candidate, ['--version'], { stdio: 'ignore' }).status === 0) return candidate;
  }
  return null;
}
function run(args) {
  const result = spawnSync(process.execPath, [relayCli, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${args[0]} failed: ${(result.stderr || result.stdout).trim()}`);
}
function waitFor(child, pattern, label, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => finish(new Error(`${label}_timeout`)), timeoutMs);
    const onData = chunk => { buffer = (buffer + chunk).slice(-8192); const match = pattern.exec(buffer); if (match) finish(null, match[0]); };
    const onExit = code => finish(new Error(`${label}_exited_${code}`));
    function finish(error, value) {
      clearTimeout(timer); child.stdout?.off('data', onData); child.stderr?.off('data', onData); child.off('exit', onExit);
      error ? reject(error) : resolve(value);
    }
    child.stdout?.setEncoding('utf8').on('data', onData); child.stderr?.setEncoding('utf8').on('data', onData); child.once('exit', onExit);
  });
}
async function healthy(origin) {
  try { return (await fetch(origin + '/health', { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
}
async function health(origin, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await healthy(origin)) return;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error('relay_health_timeout');
}
async function reachable(publicUrl, timeoutMs) {
  // A new quick-tunnel hostname can take a few seconds to resolve publicly.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if ((await fetch(publicUrl + '/health', { signal: AbortSignal.timeout(5000) })).ok) return true; } catch { /* DNS warming */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return false;
}
async function modulesOrExplain() {
  for (const file of [relayCli, bridgeCli, path.join(webDir, 'index.html'), path.join(root, 'packages/bridge/cc-bridge/dist/selfhost/agent-readiness.js')]) {
    if (!await exists(file)) throw new Error('Build first: npm run deps && npm run build');
  }
  return loadBridgeModules(root);
}
function paths(home) {
  const dirs = { service: path.join(home, 'service'), admin: path.join(home, 'admin'), bridgeState: path.join(home, 'bridge-state'), run: path.join(home, 'run') };
  return { ...dirs, owner: path.join(dirs.admin, 'owner.json'), status: path.join(dirs.run, 'status.json') };
}
async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function createInvitation(local, owner, engines, publicUrl) {
  const result = await fetch(local + '/selfhost/invitations', { method: 'POST', signal: AbortSignal.timeout(15_000), redirect: 'error',
    headers: { authorization: `Bearer ${owner.adminToken}`, 'content-type': 'application/json', ...(owner.computerId ? { [COMPUTER_HEADER]: owner.computerId } : {}) },
    body: JSON.stringify({ label: 'Phone', engines }) });
  if (!result.ok) throw new Error(`invitation_failed_${result.status}`);
  const { url, expiresAt } = await result.json();
  if (typeof url !== 'string' || !url.startsWith(publicUrl + '/#invite=')) throw new Error('invalid_invitation_response');
  return { url, expiresAt };
}
function showInvitation({ url, expiresAt }, engines) {
  const qr = createRequire(path.join(root, 'packages/relay/package.json'))('qrcode-terminal');
  const until = new Date(expiresAt).toTimeString().slice(0, 5);
  const hosted = !url.startsWith('https://') && !url.startsWith('http://');
  console.log(`\nAgents: ${engines.join(', ')}\nWorks once, until ${until}.`);
  if (engines.includes('scheduler')) {
    console.log('This code grants access to the shared scheduler, including task approvals.');
    console.log(url.startsWith('http://127.0.0.1:')
      ? 'Local browser only. See docs/getting-started/connect-phone.md for the browser link.'
      : 'Scan with your phone camera, open the link in a browser and choose Scheduler.');
  } else {
    console.log('Scan with the Nexting open-source app on your phone (Wi-Fi or cellular).');
    if (hosted) console.log('The iPhone Camera opens the app directly; this code is not a web link and does nothing without the app.');
  }
  qr.generate(url, { small: true });
}

const NO_HOSTED_ORIGIN = 'This build has no hosted relay address yet. Set ' + HOSTED_ORIGIN_ENV + '=https://… (or pass --hosted-origin), ' +
  'or run the relay on this computer with --self-host.';
const NO_RELAY = 'No relay is configured. Choose one:\n' +
  '  your own relay (e.g. on your server):  --hosted-origin https://…  (or ' + HOSTED_ORIGIN_ENV + ')\n' +
  '  the relay on this computer with a stable address from a connect service:  --connect-origin https://…  (or ' + CONNECT_ORIGIN_ENV + ')\n' +
  '  the relay on this computer with a temporary address (new code after each restart):  --self-host';
/** A relay of your own (hosted origin) when one is configured; otherwise the
 * relay runs here. A home that already runs a relay here keeps doing so until
 * it is asked otherwise. Here, the tunnel is the connect service's stable
 * one when configured, else a quick tunnel (or none with --no-tunnel). */
async function chooseMode(opts, files) {
  const origin = hostedOrigin({ flag: opts.hostedOriginFlag });
  const connect = connectOrigin({ flag: opts.connectOriginFlag });
  const tunnel = opts.flags.has('--no-tunnel') ? 'none' : connect && !opts.flags.has('--quick-tunnel') ? 'managed' : 'quick';
  const here = { hosted: false, origin, connect, tunnel };
  if (opts.flags.has('--self-host')) return here;
  const legacy = await exists(path.join(files.service, 'state.json')) && !await exists(hostedPaths(opts.home).owner) && !opts.hostedOriginFlag;
  if (legacy) return { ...here, legacy: true };
  if (!origin) return connect || opts.flags.has('--quick-tunnel') || opts.flags.has('--no-tunnel') ? here : { ...here, unconfigured: true };
  // Children (relay CLI, bridges) accept exactly this hosted origin.
  process.env[HOSTED_ORIGIN_ENV] = origin;
  return { hosted: true, origin };
}
// HTTP/2 over TCP: QUIC over UDP (cloudflared's default) is blocked on many
// networks, and an initial QUIC failure stops cloudflared instead of falling
// back. An ephemeral metrics port lets it run next to another cloudflared.
const TUNNEL_ARGS = ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--metrics', '127.0.0.1:0'];
function ownerFile(mode, opts, files) { return mode.hosted ? hostedPaths(opts.home).owner : files.owner; }
function authHeaders(owner) {
  return { authorization: `Bearer ${owner.adminToken}`, ...(owner.computerId ? { [COMPUTER_HEADER]: owner.computerId } : {}) };
}
/** Hosted pairing code: drawn only after the relay lists, for every engine
 * offered, exactly the key that engine's bridge holds on this computer. */
async function hostedInvitation({ origin, owner, engines, modules, files, timeoutMs = 60_000 }) {
  const identity = await identityModule(root);
  const key = identity.loadComputerIdentity(JSON.parse(await readFile(hostedPaths(path.dirname(files.service)).identity, 'utf8')));
  const { confirmed, mismatched, waiting } = await confirmBridgeKeys({ origin, owner, engines, timeoutMs,
    localKey: engine => localBridgeKey(stateDirectoryFor(modules, files.bridgeState, owner, engine), owner.bridges[engine]?.bridgeId) });
  if (mismatched.length) {
    throw new Error(`The relay lists a different encryption key for ${mismatched.join(', ')} than this computer holds. No pairing code is shown. ` +
      'Restart this command; if it repeats, the relay is not trustworthy.');
  }
  const ready = engines.filter(engine => confirmed[engine]);
  if (!ready.length) throw new Error('No Agent bridge has connected to the hosted relay yet, so there is no key to put in a pairing code. Check the log above and try again.');
  if (waiting.length) console.log(`Not in this code yet (bridge not connected): ${waiting.join(', ')}. Press Enter later for a code that includes them.`);
  const result = await createInvitation(origin, owner, ready, origin);
  const invite = result.url.slice((origin + '/#invite=').length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(invite)) throw new Error('invalid_invitation_response');
  const bridgeKeys = Object.fromEntries(ready.map(engine => [engine, confirmed[engine]]));
  // Only the phone that scans this code learns the secret; with it the phone
  // proves its device keys to this computer (the relay never sees it).
  const secret = await newPairingSecret(path.dirname(files.service));
  return { url: pairingUrl({ origin, computerId: key.computerId, identityPublicKey: key.publicKey, bridgeKeys, invite, secret }), expiresAt: result.expiresAt, engines: ready };
}
const transient = error => error instanceof TypeError || /_failed_(429|5\d\d)$|timeout|ECONN|ENOTFOUND|EAI_AGAIN/i.test(String(error?.message ?? error) + String(error?.cause?.code ?? ''));

async function main() {
  const opts = options(process.argv.slice(2));
  const files = paths(opts.home);
  const local = `http://127.0.0.1:${opts.port}`;
  const mode = opts.command === 'uninstall' ? { hosted: false } : await chooseMode(opts, files);

  // Scheduler access is an explicit grant. Never infer it from a detected chat CLI.
  const modules = ['check', 'install', 'run'].includes(opts.command) ? await modulesOrExplain() : undefined;
  if (opts.engines && modules) {
    const known = new Set(modules.readiness.COMPUTER_AGENTS.map(agent => agent.id));
    if (!mode.hosted) known.add('scheduler');
    for (const engine of opts.engines) {
      if (!known.has(engine)) throw new Error(`Unknown Agent "${engine}". Supported: ${[...known].join(', ')}`);
    }
    if (new Set(opts.engines).size !== opts.engines.length) throw new Error('Duplicate channel in --engines.');
  }
  if (opts.command === 'check') {
    const owner = await readJson(ownerFile(mode, opts, files));
    const rows = checkAgents(modules, { stateDirectory: engine => stateDirectoryFor(modules, files.bridgeState, owner, engine), only: opts.engines });
    console.log(formatAgentTable(rows, opts.engines ?? rows.filter(row => row.state !== 'not_installed').map(row => row.engine)));
    process.exit(0);
  }

  if (opts.command === 'egress') {
    const modules = await modulesOrExplain();
    const agent = modules.readiness.computerAgent(opts.positional[0] ?? '');
    const choices = [opts.proxy !== undefined, opts.flags.has('--direct'), opts.flags.has('--clear')].filter(Boolean).length;
    if (!agent || !('egress' in agent) || choices !== 1) {
      throw new Error('usage: npm run computer -- egress <cc|codex|cursor|grok> --proxy <URL> | --direct | --clear\n' +
        'Names the network exit that Agent uses on this computer. The other Agents start without a network-exit guard.');
    }
    const owner = await readJson(ownerFile(mode, opts, files));
    if (!owner) throw new Error(`This computer has not been set up in ${opts.home} yet. Run npm run computer once first.`);
    const connection = modules.config.parseSelfHostedConnection(
      { version: 1, serverUrl: owner.serverUrl, accountScope: owner.accountScope, bridges: owner.bridges }, agent.id);
    const state = modules.config.prepareSelfHostedState(files.bridgeState, connection);
    const choice = opts.proxy !== undefined ? { proxy: opts.proxy } : opts.flags.has('--direct') ? { direct: true } : { clear: true };
    modules.readiness.writeEgressChoice(state, agent.egress, choice);
    console.log('proxy' in choice ? `Saved: ${agent.name} started from the phone uses this proxy.`
      : 'direct' in choice ? `Saved: ${agent.name} started from the phone uses no proxy.`
        : `Cleared: ${agent.name} follows what it detects on this computer again.`);
    console.log('Takes effect the next time it starts an Agent; no restart needed.\n');
    const rows = checkAgents(modules, { stateDirectory: engine => stateDirectoryFor(modules, files.bridgeState, owner, engine), only: [agent.id] });
    console.log(formatAgentTable(rows, [agent.id]));
    process.exit(0);
  }

  if (opts.command === 'install' || opts.command === 'uninstall' || opts.command === 'status') {
    const agentFiles = launchAgentFiles(opts.home);
    if (process.platform !== 'darwin' && opts.command !== 'status') throw new Error('install and uninstall use launchd and are for macOS. On Linux, run npm run computer under your own service manager.');
    if (opts.command === 'install') {
      const rows = checkAgents(modules, { only: opts.engines });
      if (!opts.engines?.includes('scheduler') && !rows.some(row => row.state !== 'not_installed')) throw new Error('No Agent CLI found. Install and sign in to at least one supported Agent, or pass --engines.');
      if (mode.unconfigured) throw new Error(NO_RELAY);
      // The service starts in the mode chosen now, whatever the environment
      // of the login session is later.
      const extraArgs = mode.hosted ? ['--hosted-origin', mode.origin, ...(opts.pushGateway ? ['--push-gateway', opts.pushGateway] : [])]
        : ['--self-host', ...(mode.tunnel === 'managed' ? ['--connect-origin', mode.connect] : mode.tunnel === 'quick' && opts.flags.has('--quick-tunnel') ? ['--quick-tunnel'] : [])];
      const plist = launchAgentPlist({ node: process.execPath, script: fileURLToPath(import.meta.url), root, computerHome: opts.home,
        port: opts.port, engines: opts.engines, env: serviceEnvironment(), log: agentFiles.log, extraArgs });
      if (opts.flags.has('--dry-run')) { console.log(`Would write ${agentFiles.plist}:\n\n${plist}`); process.exit(0); }
      if (!mode.hosted && mode.tunnel !== 'none' && !findCloudflared()) throw new Error('cloudflared is required. Install it once: brew install cloudflared');
      if (await healthy(local) && !(await launchAgentState({ plistPath: agentFiles.plist })).loaded) {
        throw new Error('npm run computer is already running in a terminal. Stop it (Ctrl-C) first, then install.');
      }
      // Replacing a loaded copy waits until the old one has let go of the port.
      await installLaunchAgent({ plistPath: agentFiles.plist, plist, log: agentFiles.log, portFree: async () => !await healthy(local) });
      console.log(`Installed. It starts now, at every login, and again after a crash.\n  Service file: ${agentFiles.plist}\n  Log: ${agentFiles.log}\n` +
        (mode.hosted ? `It connects to the hosted relay ${mode.origin}; a paired phone reconnects by itself after restarts.\nTo pair a phone run: npm run computer -- pair\n`
          : mode.tunnel === 'managed' ? 'The phone address stays the same across restarts; a paired phone reconnects by itself.\nTo pair a phone run: npm run computer -- pair\n'
            : 'The phone address changes each time the service starts; to pair a phone run: npm run computer -- pair\n') +
        'Remove it with: npm run computer -- uninstall');
      process.exit(0);
    }
    if (opts.command === 'uninstall') {
      const { removed } = await uninstallLaunchAgent({ plistPath: agentFiles.plist, portFree: async () => !await healthy(local) });
      console.log(removed ? 'Removed. The background service is stopped and will not start at login.'
        : 'No background service was installed. Nothing to remove.');
      console.log(`Pairing and history stay in ${opts.home}; delete that folder to forget this computer.`);
      process.exit(0);
    }
    const service = process.platform === 'darwin' ? await launchAgentState({ plistPath: agentFiles.plist }) : { installed: false, loaded: false };
    const status = await readJson(files.status);
    console.log(`Background service: ${service.installed ? (service.loaded ? `installed, ${service.pid ? `running (pid ${service.pid})` : `not running${service.lastExit ? ` (last exit ${service.lastExit})` : ''}`}` : 'installed, not loaded') : 'not installed'}`);
    let running;
    if (status?.mode === 'hosted') {
      running = status.pid && (() => { try { process.kill(status.pid, 0); return true; } catch { return false; } })();
      console.log(`Hosted relay: ${status.publicUrl} (${await healthy(status.publicUrl) ? 'answering' : 'not answering'})`);
      console.log(`Computer: ${running ? `running (pid ${status.pid})` : 'not running'}`);
    } else {
      running = await healthy(local);
      console.log(`Relay on this computer: ${running ? `answering on ${local}` : 'not answering'}`);
      if (running && status?.publicUrl) console.log(`Phone address: ${status.publicUrl}`);
    }
    if (status?.agents) console.log('\n' + formatAgentTable(status.agents, status.engines ?? []));
    if (service.installed) console.log(`\nLog: ${agentFiles.log}`);
    if (running) console.log('To pair a phone: npm run computer -- pair');
    process.exit(0);
  }

  if (opts.command === 'phones' || opts.command === 'revoke') {
    if (!mode.hosted) throw new Error('phones and revoke are for the hosted relay. With --self-host use: node packages/relay/dist/cli.js devices|revoke --owner-bundle ' + files.owner);
    if (!mode.origin) throw new Error(NO_HOSTED_ORIGIN);
    const owner = await readJson(hostedPaths(opts.home).owner);
    if (!owner) throw new Error(`This computer has not been set up in ${opts.home} yet. Run npm run computer once first.`);
    if (opts.command === 'phones') {
      const list = await readApprovedPhones(opts.home, owner.computerId);
      const rows = Object.entries(list.devices);
      console.log(rows.length ? rows.map(([id, phone]) => `${id}  ${Object.keys(phone.engines).join(',')}  approved ${new Date(phone.approvedAt).toISOString().slice(0, 16)}`).join('\n') : 'No phone is approved on this computer.');
      process.exit(0);
    }
    const deviceId = opts.positional[0];
    if (!deviceId) throw new Error('usage: npm run computer -- revoke <device id>   (see: npm run computer -- phones)');
    const result = await revokePhone({ origin: mode.origin, owner, home: opts.home, deviceId });
    console.log(`${result.local ? 'Removed from this computer: it gets no new session keys.' : 'This computer had not approved that phone.'} Relay answered ${result.relay}.`);
    if (opts.pushGateway) {
      const removed = await revokeComputerPush({ gatewayUrl: opts.pushGateway, home: opts.home, identityFile: hostedPaths(opts.home).identity, deviceId })
        .catch(error => { console.error(`The push gateway did not confirm removing its notifications (${error.code ?? error.message}); it is removed at the next start.`); return null; });
      if (removed) console.log('Its lock-screen notifications were turned off.');
    }
    process.exit(0);
  }

  if (opts.command === 'pair') {
    const status = await readJson(files.status);
    if (mode.hosted) {
      if (!mode.origin) throw new Error(NO_HOSTED_ORIGIN);
      const owner = await readJson(hostedPaths(opts.home).owner);
      if (!owner || status?.mode !== 'hosted') throw new Error('The computer is not connected to the hosted relay yet. Start it with npm run computer (or npm run computer -- install).');
      const modules = await modulesOrExplain();
      const invitation = await hostedInvitation({ origin: mode.origin, owner, engines: status.engines, modules, files, timeoutMs: 15_000 });
      showInvitation(invitation, invitation.engines);
      console.log('This code stays valid across restarts of this computer once scanned; a paired phone reconnects by itself.');
      process.exit(0);
    }
    const owner = await readJson(files.owner);
    if (!owner || !status?.publicUrl || !await healthy(local)) throw new Error('The computer service is not running. Start it with npm run computer (or npm run computer -- install).');
    showInvitation(await createInvitation(local, owner, status.engines, status.publicUrl), status.engines);
    console.log(status.tunnel === 'managed' ? 'This address stays the same across restarts; a paired phone reconnects by itself.'
      : 'This address changes each time the service restarts; scan a new code after a restart.');
    process.exit(0);
  }

  // ---------------------------------------------------------------------------
  // run
  const background = process.env[SERVICE_ENV] === 'launchd';
  // Program and sign-in first: everything installed is connected, so a later
  // sign-in or network fix works without restarting.
  const found = checkAgents(modules);
  const engines = opts.engines ?? found.filter(row => row.state !== 'not_installed').map(row => row.engine);
  if (!engines.length) {
    console.log(formatAgentTable(found, engines));
    throw new Error('No Agent CLI found. Install and sign in to at least one supported Agent, or pass --engines.');
  }
  if (mode.unconfigured) throw new Error(NO_RELAY);
  if (mode.legacy) console.log('This computer was set up with a relay of its own; it keeps running that way (--self-host). See the README to move to the hosted relay.');
  if (!mode.hosted && await healthy(local)) {
    throw new Error(`Something already answers on ${local}. If this computer's service runs in the background, see: npm run computer -- status`);
  }
  const tunnelled = !mode.hosted && mode.tunnel !== 'none';
  const cloudflared = tunnelled ? findCloudflared() : null;
  if (tunnelled && !cloudflared) {
    console.error('cloudflared is required for the phone to reach this computer from any network.\n' +
      'Install it once: brew install cloudflared   (Linux: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)');
    process.exit(1);
  }

  await mkdir(opts.home, { recursive: true, mode: 0o700 });
  let ownerBundle;
  if (mode.hosted) {
    // Connect out to the hosted relay with this computer's identity key. A
    // restart proves the same key again; phones keep their pairing.
    const identity = await identityModule(root);
    for (let attempt = 0; !ownerBundle; attempt++) {
      try {
        const connected = await connectHosted({ origin: mode.origin, home: opts.home, identity, log: line => console.log(line) });
        ownerBundle = connected.owner;
        console.log(`Connected to the hosted relay ${mode.origin} as computer ${connected.computerId.slice(0, 4)}…`);
      } catch (error) {
        if (!transient(error)) throw error;
        const saved = await readJson(hostedPaths(opts.home).owner);
        if (saved && saved.serverUrl === mode.origin) {
          // Registered before: the bridges reconnect on their own once the relay answers.
          console.error(`The hosted relay ${mode.origin} is not answering right now. Starting anyway; everything reconnects when it does.`);
          ownerBundle = saved;
          break;
        }
        const wait = Math.min(60, 5 * 2 ** attempt);
        console.error(`The hosted relay ${mode.origin} is not answering (${error.message}). Trying again in ${wait} s…`);
        await new Promise(resolve => setTimeout(resolve, wait * 1000));
      }
    }
  } else {
    if (!await exists(path.join(files.service, 'state.json'))) {
      run(['init', '--url', local, '--data-dir', files.service, '--owner-output', files.owner,
        '--web-output', path.join(opts.home, 'initial', 'browser.json'), '--engines', engines.join(',')]);
    }
    ownerBundle = JSON.parse(await readFile(files.owner, 'utf8'));
    if (ownerBundle.serverUrl !== local) throw new Error(`This computer's service was set up on ${ownerBundle.serverUrl}; pass that --port.`);
  }
  const relayOrigin = mode.hosted ? mode.origin : local;
  const stateDirectory = engine => stateDirectoryFor(modules, files.bridgeState, ownerBundle, engine);
  let agents = checkAgents(modules, { stateDirectory });
  console.log(formatAgentTable(agents, engines));

  const children = [];
  let stopping = false;
  let publisher;
  function stop(code = 0, message) {
    if (stopping) return; stopping = true;
    if (message) console.error(message);
    void rm(files.status, { force: true });
    // Bridges first so they never see the relay vanish mid-write.
    publisher?.stop();
    const alive = child => child.exitCode === null && child.signalCode === null;
    for (const child of [...children].reverse()) if (alive(child)) child.kill('SIGTERM');
    // A child that ignores SIGTERM must not keep the port after this process
    // is gone (launchd would then restart into "already answering" forever).
    setTimeout(() => {
      for (const child of children) if (alive(child)) child.kill('SIGKILL');
      setTimeout(() => process.exit(code), 1000).unref();
    }, 6000).unref();
    Promise.all(children.map(child => alive(child) ? new Promise(resolve => child.once('exit', resolve)) : null)).then(() => process.exit(code));
  }
  process.on('SIGINT', () => stop(0)); process.on('SIGTERM', () => stop(0));
  function own(child, name) {
    children.push(child);
    child.once('exit', code => { if (!stopping) stop(1, `${name} stopped (exit ${code}). Everything was shut down; ${background ? 'the background service starts it again.' : 'run the command again.'}`); });
    return child;
  }

  let publicUrl = mode.hosted ? mode.origin : local;
  if (tunnelled && mode.tunnel === 'managed') {
    // A stable address from the connect service: prove this computer's key,
    // get its tunnel, run cloudflared with the token. While the service is
    // unreachable the saved tunnel keeps working.
    const identity = await identityModule(root);
    let assigned;
    for (let attempt = 0; !assigned; attempt++) {
      try {
        assigned = await requestTunnel({ origin: mode.connect, home: opts.home, identity });
        if (assigned.changed) console.log('This computer has a new public address; phones paired before must scan a new code.');
      } catch (error) {
        const saved = await savedTunnel({ origin: mode.connect, home: opts.home, identity });
        if (saved && (transient(error) || error.status >= 500)) {
          console.error(`The connect service ${mode.connect} is not answering (${error.message}). Using this computer's saved address.`);
          assigned = saved; break;
        }
        if (!transient(error) && !(error.status >= 500) && error.status !== 429) throw new Error(`The connect service refused this computer (${error.message}).`);
        const wait = Math.min(60, 5 * 2 ** attempt);
        console.error(`The connect service ${mode.connect} is not answering (${error.message}). Trying again in ${wait} s…`);
        await new Promise(resolve => setTimeout(resolve, wait * 1000));
      }
    }
    if (assigned.localPort !== opts.port) throw new Error(`The connect service points this computer's address at port ${assigned.localPort}; start with --port ${assigned.localPort}.`);
    publicUrl = assigned.publicUrl;
    // The relay and bridges refuse Nexting names except the one exact origin
    // this computer was given; the assigned address may sit under one.
    process.env[HOSTED_ORIGIN_ENV] = publicUrl;
    console.log(`Public address: ${publicUrl}`);
    // The token is passed in the environment, never on the command line.
    const tunnel = own(spawn(cloudflared, [...TUNNEL_ARGS, 'run'], { stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TUNNEL_TOKEN: assigned.tunnelToken } }), 'Cloudflare tunnel');
    tunnel.stdout.resume(); tunnel.stderr.resume();
    // Check in at least daily so the address is kept; a refused check-in only logs.
    setInterval(() => {
      requestTunnel({ origin: mode.connect, home: opts.home, identity })
        .then(next => { if (next.changed) console.error('The connect service assigned a new address; restart to use it and pair phones again.'); })
        .catch(error => console.error(`Check-in with the connect service failed (${error.message}); trying again later.`));
    }, CHECK_IN_MS).unref();
  } else if (tunnelled) {
    console.log('Opening a public HTTPS address through Cloudflare…');
    // Cloudflare limits how often one computer may ask for a new quick-tunnel
    // address (HTTP 429). Say so and wait instead of failing with an exit code.
    let tunnel;
    for (const waitMinutes of [2, 5, 10, null]) {
      const child = spawn(cloudflared, [...TUNNEL_ARGS, '--url', local], { stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      const collect = chunk => { log = (log + chunk).slice(-8192); };
      child.stdout.on('data', collect); child.stderr.on('data', collect);
      try {
        publicUrl = await waitFor(child, /https:\/\/[a-z0-9-]+\.trycloudflare\.com/, 'tunnel', 60_000);
        child.stdout.off('data', collect); child.stderr.off('data', collect);
        tunnel = own(child, 'Cloudflare tunnel');
        break;
      } catch (error) {
        if (child.exitCode === null) child.kill('SIGTERM');
        const limited = /status 429/.test(log);
        if (!limited || waitMinutes === null) {
          console.error(limited ? 'Cloudflare is still limiting new addresses for this computer. Try again in about 15 minutes.'
            : `Could not open the Cloudflare address (${error.message}).\n${log.trim().split('\n').slice(-3).join('\n')}`);
          process.exit(1);
        }
        console.log(`Cloudflare is limiting new addresses for this computer right now. Trying again in ${waitMinutes} minutes…`);
        await new Promise(resolve => setTimeout(resolve, waitMinutes * 60_000));
      }
    }
    // Keep draining its log so a full pipe never stalls the tunnel.
    tunnel.stdout.resume(); tunnel.stderr.resume();
  } else if (!mode.hosted) {
    console.log(`No public address (--no-tunnel): only this computer can reach ${local}.`);
  }

  if (!mode.hosted) {
    const relay = own(spawn(process.execPath, [relayCli, 'serve', '--url', publicUrl, ...(tunnelled ? ['--local-url', local] : []), '--host', '127.0.0.1',
      '--port', String(opts.port), '--data-dir', files.service, '--web-dir', webDir, ...(tunnelled ? ['--client-ip-header', 'cf-connecting-ip'] : [])],
    { stdio: ['ignore', 'pipe', 'inherit'] }), 'Relay');
    relay.stdout.pipe(process.stdout);
    await health(local, 20_000);
  }

  // The phone shows each Agent's state from this report (codes only). It is
  // retried until the relay confirms it and repeated every five minutes.
  publisher = createReadinessPublisher({
    log: line => console.error(line),
    post: async report => {
      const result = await fetch(relayOrigin + '/selfhost/engine-readiness', { method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
        headers: { ...authHeaders(ownerBundle), 'content-type': 'application/json' },
        body: JSON.stringify({ engines: report }) });
      if (!result.ok) throw new Error(`HTTP ${result.status}`);
    },
  });
  const reportReadiness = rows => publisher.publish(readinessReport(modules, rows, engines));
  async function writeStatus() {
    await mkdir(files.run, { recursive: true, mode: 0o700 });
    await writeFile(files.status, JSON.stringify({ pid: process.pid, mode: mode.hosted ? 'hosted' : 'self-host', tunnel: mode.hosted ? undefined : mode.tunnel,
      publicUrl, local, engines, agents, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  }
  await reportReadiness(agents);
  await writeStatus();
  // Sign-in and network exits change while this runs (the user signs in, opens
  // Cursor once, names a proxy). Re-check locally and tell the phone on change.
  setInterval(() => {
    const next = checkAgents(modules, { stateDirectory });
    const changes = readinessChanges(agents, next);
    agents = next;
    void reportReadiness(agents);
    if (!changes.length) return;
    for (const line of changes) console.log(line);
    void writeStatus();
  }, 60_000).unref();

  if (mode.hosted) {
    // The bridges wrap session keys only for phones listed in this local file.
    const approvedFile = hostedPaths(opts.home).approved;
    if (!await exists(approvedFile)) await writeFile(approvedFile, JSON.stringify({ version: 1, computerId: ownerBundle.computerId, devices: {} }) + '\n', { mode: 0o600 });
    process.env.NEXTING_SELF_HOSTED_APPROVED_PHONES = approvedFile;
    let approving = false, failures = 0;
    setInterval(() => {
      if (approving) return; approving = true;
      processApprovals({ origin: mode.origin, owner: ownerBundle, home: opts.home })
        .then(({ approved, rejected }) => {
          failures = 0;
          if (approved) console.log(`Approved ${approved} phone key${approved === 1 ? '' : 's'}.`);
          if (rejected) console.error(`Refused ${rejected} phone key request${rejected === 1 ? '' : 's'} that did not prove a pairing code from this computer.`);
        })
        .catch(error => { if (++failures === 3) console.error(`Phone approvals are not reaching the relay (${error.message}).`); })
        .finally(() => { approving = false; });
    }, 2000).unref();
    setInterval(() => { void pruneUnboundPairings(opts.home).catch(() => undefined); }, 10 * 60_000).unref();
  }

  // Regenerated each launch: a self-hosted public tunnel address changes, the
  // relay address the bridges use (and with it their encryption identity) never does.
  const bridgeConfig = mode.hosted ? hostedPaths(opts.home).bridgeConfig : path.join(files.admin, 'bridge.json');
  await rm(bridgeConfig, { force: true });
  run(['bridge-config', '--owner-bundle', mode.hosted ? hostedPaths(opts.home).owner : files.owner, '--output', bridgeConfig, '--engines', engines.join(','), ...(tunnelled ? ['--public-url', publicUrl] : [])]);
  // Done / needs-approval notifications. Only a hosted computer with a push
  // gateway address talks to one, proving the same identity key it proved to
  // the relay, and only for phones it approved; --self-host never does.
  const push = await startComputerPush({ hosted: mode.hosted, gatewayUrl: opts.pushGateway, home: opts.home,
    identityFile: mode.hosted ? hostedPaths(opts.home).identity : undefined,
    listGrants: mode.hosted ? async () => new Set(Object.keys((await readApprovedPhones(opts.home, ownerBundle.computerId)).devices ?? {})) : undefined,
    log: line => console.log(line) });
  // The bridges resolve each program with the same resolver as above; adapters
  // such as pi-acp still start their own CLI by name, so give them this PATH.
  // The IPC channel carries the bridges' push messages to `push` (local only).
  const guardian = own(spawn(process.execPath, [bridgeCli, '--config', bridgeConfig, '--engines', engines.join(','), '--state-dir', files.bridgeState],
    { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env: { ...process.env, PATH: searchPath() } }), 'Computer bridge');
  guardian.on('message', message => push.handle(message, reply => { if (guardian.connected) guardian.send(reply); }));

  if (tunnelled && !await reachable(publicUrl, 45_000)) console.error('The public address is not reachable yet; the phone may need a minute before pairing works.');
  if (background) {
    console.log(`Running in the background at ${publicUrl}. To pair a phone: npm run computer -- pair`);
  } else {
    // A code works once for five minutes. While nobody has scanned, replace it
    // on screen when it expires so the code shown is always usable (30 minutes).
    let refresh, automatic = 0;
    const invite = async (byPerson = false) => {
      clearTimeout(refresh);
      if (byPerson) automatic = 0;
      let invitation, offered = engines;
      if (mode.hosted) {
        invitation = await hostedInvitation({ origin: mode.origin, owner: ownerBundle, engines, modules, files });
        offered = invitation.engines;
      } else invitation = await createInvitation(local, ownerBundle, engines, publicUrl);
      showInvitation(invitation, offered);
      console.log('Press Enter for a new code. Ctrl-C stops everything.\n' + (mode.hosted || mode.tunnel === 'managed'
        ? 'Once scanned, the phone reconnects by itself after this computer restarts.'
        : 'This address changes each time this command starts; scan a new code after a restart.'));
      if (automatic++ < 6 && Number.isFinite(invitation.expiresAt)) {
        refresh = setTimeout(() => { invite().catch(error => console.error(error.message)); }, Math.max(1000, invitation.expiresAt - Date.now() - 5000));
        refresh.unref();
      } else console.log('Codes are no longer refreshed automatically. Press Enter when you are ready to scan.');
    };
    await invite(true).catch(error => console.error(error.message));
    if (process.stdin.isTTY) readline.createInterface({ input: process.stdin }).on('line', () => { invite(true).catch(error => console.error(error.message)); });
  }
}

// Expected failures print one plain sentence, not a stack trace.
main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
