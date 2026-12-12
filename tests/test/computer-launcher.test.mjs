import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  LAUNCH_AGENT_LABEL, SERVICE_ENV, checkAgents, createReadinessPublisher, formatAgentTable, installLaunchAgent, launchAgentFiles, launchAgentPlist,
  launchAgentState, loadBridgeModules, readinessChanges, readinessReport, serviceEnvironment, stateDirectoryFor, uninstallLaunchAgent,
} from '../../deploy/computer-lib.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const launcher = join(root, 'deploy/computer.mjs');
const run = promisify(execFile);
const ALL = ['Claude Code', 'Codex', 'Cursor', 'Grok Build', 'OpenCode', 'Kimi Code', 'Hermes', 'OpenClaw', 'DeepSeek Harness', 'Pi', 'Antigravity'];

async function temp(t, prefix) {
  const folder = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}
/** Records launchctl; plutil (and anything else) really runs. */
function recorder(answers = {}) {
  const calls = [];
  const runner = (command, args) => {
    // plutil exists only on macOS; elsewhere the lint step is answered here so the
    // launchctl sequencing is still checked. On macOS the real plutil runs.
    if (command === '/usr/bin/plutil' && process.platform !== 'darwin') return { status: 0, stdout: '', stderr: '' };
    if (command !== '/bin/launchctl') return spawnSync(command, args, { encoding: 'utf8' });
    calls.push(args.join(' '));
    return answers[args[0]] ?? { status: 0, stdout: '', stderr: '' };
  };
  return { calls, runner };
}

test('the LaunchAgent has its own label, starts at login, comes back after a crash and logs under the computer home', async t => {
  const folder = await temp(t, 'computer-launchd-');
  const files = launchAgentFiles(join(folder, 'computer'), join(folder, 'user'));
  assert.equal(LAUNCH_AGENT_LABEL, 'dev.nexting.agent-control.computer');
  assert.doesNotMatch(LAUNCH_AGENT_LABEL, /^(?:ai\.nexting|com\.nexting|.*pinclaw)/);
  assert.equal(files.plist, join(folder, 'user/Library/LaunchAgents/dev.nexting.agent-control.computer.plist'));
  assert.equal(files.log, join(folder, 'computer/logs/computer.log'));
  const env = serviceEnvironment({ PATH: '/usr/bin:/bin', HTTPS_PROXY: 'http://127.0.0.1:7890', NEXTING_CC_CLAUDE_BIN: '/opt/agent/claude & <wrapper>',
    ANTHROPIC_API_KEY: 'synthetic-secret', OPENAI_API_KEY: 'synthetic-secret', HOME: '/ignored' }, join(folder, 'user'));
  assert.equal(env[SERVICE_ENV], 'launchd');
  assert.equal(env.NEXTING_CC_CLAUDE_BIN, '/opt/agent/claude & <wrapper>');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.ok(env.PATH.startsWith('/usr/bin:/bin:'), 'the PATH captured at install time comes first');
  assert.ok(env.PATH.includes(join(folder, 'user/.local/bin')));
  for (const secret of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'HOME']) assert.equal(env[secret], undefined);
  const plist = launchAgentPlist({ node: '/usr/local/bin/node', script: launcher, root, computerHome: join(folder, 'computer'),
    port: 7811, engines: ['cc', 'codex'], env, log: files.log });
  assert.doesNotMatch(plist, /synthetic-secret/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  // Restart after a crash, but a clean stop stays stopped.
  assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  assert.match(plist, /<string>--engines<\/string>\s*<string>cc,codex<\/string>/);
  assert.match(plist, /\/opt\/agent\/claude &amp; &lt;wrapper&gt;/);
  const { calls, runner } = recorder();
  // Validate without loading anything into this computer's launchd.
  assert.deepEqual(await installLaunchAgent({ plistPath: files.plist, plist, log: files.log, run: runner, load: false }), { loaded: false });
  assert.deepEqual(calls, []);
  assert.equal((await stat(files.plist)).mode & 0o777, 0o600, 'captured proxy URLs may carry credentials');
  if (process.platform === 'darwin') {
    const lint = spawnSync('/usr/bin/plutil', ['-lint', files.plist], { encoding: 'utf8' });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    const json = JSON.parse(spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', files.plist], { encoding: 'utf8' }).stdout);
    assert.deepEqual(json.ProgramArguments, ['/usr/local/bin/node', launcher, '--home', join(folder, 'computer'), '--port', '7811', '--engines', 'cc,codex']);
    assert.equal(json.Label, LAUNCH_AGENT_LABEL);
    assert.equal(json.StandardOutPath, files.log); assert.equal(json.StandardErrorPath, files.log);
    assert.equal(json.EnvironmentVariables[SERVICE_ENV], 'launchd');
    assert.deepEqual(json.KeepAlive, { SuccessfulExit: false }); assert.equal(json.RunAtLoad, true);
  }
});

/** launchctl that stays "loaded" for `loadedPrints` print calls after bootout. */
function launchd({ loaded = true, loadedPrints = 0 } = {}) {
  const calls = [];
  let remaining = loadedPrints, isLoaded = loaded;
  const runner = (command, args) => {
    // plutil exists only on macOS; elsewhere the lint step is answered here so the
    // launchctl sequencing is still checked. On macOS the real plutil runs.
    if (command === '/usr/bin/plutil' && process.platform !== 'darwin') return { status: 0, stdout: '', stderr: '' };
    if (command !== '/bin/launchctl') return spawnSync(command, args, { encoding: 'utf8' });
    calls.push(args.join(' '));
    if (args[0] === 'bootout') isLoaded = false;
    if (args[0] === 'bootstrap') { isLoaded = true; remaining = 0; }
    if (args[0] === 'print') {
      const answer = isLoaded || remaining-- > 0;
      return answer ? { status: 0, stdout: '\tpid = 4242\n\tlast exit code = 0\n' } : { status: 113, stdout: '', stderr: 'Could not find service' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { calls, runner };
}
const fastWait = { intervalMs: 1, timeoutMs: 200 };

test('install replaces a loaded copy only after it has stopped and freed the port', async t => {
  const folder = await temp(t, 'computer-launchd-');
  const files = launchAgentFiles(join(folder, 'computer'), join(folder, 'user'));
  const plist = launchAgentPlist({ node: '/usr/local/bin/node', script: launcher, root, computerHome: join(folder, 'computer'), port: 7799, env: { PATH: '/usr/bin' }, log: files.log });
  // Fresh install: nothing loaded, port free.
  const fresh = launchd({ loaded: false });
  await installLaunchAgent({ plistPath: files.plist, plist, log: files.log, uid: 501, run: fresh.runner, portFree: async () => true, wait: fastWait });
  assert.deepEqual(fresh.calls, [`print gui/501/${LAUNCH_AGENT_LABEL}`, `bootstrap gui/501 ${files.plist}`]);
  // Replace: launchd needs 3 more polls to drop the job, then the old relay
  // needs 2 more polls to release the port. bootstrap comes only after both.
  const replace = launchd({ loadedPrints: 3 });
  let busyPolls = 2;
  await installLaunchAgent({ plistPath: files.plist, plist, log: files.log, uid: 501, run: replace.runner, portFree: async () => busyPolls-- <= 0, wait: fastWait });
  const label = `gui/501/${LAUNCH_AGENT_LABEL}`;
  assert.deepEqual(replace.calls, [`print ${label}`, `bootout ${label}`, ...Array(6).fill(`print ${label}`), `bootstrap gui/501 ${files.plist}`]);
  // A job that never stops, or a port that never frees, fails with a clear step.
  await assert.rejects(installLaunchAgent({ plistPath: files.plist, plist, log: files.log, uid: 501, run: launchd({ loadedPrints: 1e9 }).runner, portFree: async () => true, wait: fastWait }),
    /did not stop within .*launchctl bootout gui\/501\//);
  const stuck = launchd({ loadedPrints: 0 });
  await assert.rejects(installLaunchAgent({ plistPath: files.plist, plist, log: files.log, uid: 501, run: stuck.runner, portFree: async () => false, wait: fastWait }),
    /still answers on its port/);
  assert.equal(stuck.calls.some(call => call.startsWith('bootstrap')), false, 'never starts a second copy onto a busy port');
  // Not loaded but a foreground run holds the port: refuse instead of crash-looping.
  await assert.rejects(installLaunchAgent({ plistPath: files.plist, plist, log: files.log, uid: 501, run: launchd({ loaded: false }).runner, portFree: async () => false, wait: fastWait }),
    /already answers on the service port/);
  // The lint needs the real plutil, so a broken file is only refused on macOS.
  if (process.platform === 'darwin') {
    await assert.rejects(installLaunchAgent({ plistPath: files.plist, plist: '<plist><broken', log: files.log, uid: 501, run: launchd().runner, load: false }),
      /generated LaunchAgent is invalid/);
  }
});

test('uninstall waits for the job and its port, removes the file, and refuses to claim success while loaded', async t => {
  const folder = await temp(t, 'computer-launchd-');
  const files = launchAgentFiles(join(folder, 'computer'), join(folder, 'user'));
  const plist = launchAgentPlist({ node: '/usr/local/bin/node', script: launcher, root, computerHome: join(folder, 'computer'), port: 7799, env: { PATH: '/usr/bin' }, log: files.log });
  await installLaunchAgent({ plistPath: files.plist, plist, log: files.log, uid: 501, run: launchd().runner, load: false });
  assert.deepEqual(await launchAgentState({ plistPath: files.plist, uid: 501, run: launchd().runner }), { installed: true, loaded: true, pid: 4242, lastExit: '0' });
  await assert.rejects(uninstallLaunchAgent({ plistPath: files.plist, uid: 501, run: launchd({ loadedPrints: 1e9 }).runner, wait: fastWait }), /did not stop/);
  await stat(files.plist);
  const slow = launchd({ loadedPrints: 2 });
  assert.deepEqual(await uninstallLaunchAgent({ plistPath: files.plist, uid: 501, run: slow.runner, portFree: async () => true, wait: fastWait }), { removed: true });
  assert.equal(slow.calls[1], `bootout gui/501/${LAUNCH_AGENT_LABEL}`);
  await assert.rejects(stat(files.plist), { code: 'ENOENT' });
  // Not loaded: no wait on the port (a foreground run may legitimately hold it).
  assert.deepEqual(await uninstallLaunchAgent({ plistPath: files.plist, uid: 501, run: launchd({ loaded: false }).runner, portFree: async () => false, wait: fastWait }), { removed: false });
  assert.deepEqual(await launchAgentState({ plistPath: files.plist, uid: 501, run: launchd({ loaded: false }).runner }), { installed: false, loaded: false, pid: undefined, lastExit: undefined });
});

test('Agent state reaches the relay even after failures: retried with backoff, newest report only, refreshed periodically', async () => {
  let clock = 0;
  const timers = [];
  const sent = [], logs = [];
  let failing = 2;
  const publisher = createReadinessPublisher({
    post: async report => { sent.push(report); if (failing-- > 0) throw new Error('HTTP 503'); },
    log: line => logs.push(line), now: () => clock, refreshMs: 300_000, retryMs: [2_000, 5_000],
    setTimer: (callback, ms) => { timers.push({ callback, ms }); return timers.length; }, clearTimer: () => { timers.length = 0; },
  });
  const fire = async () => { const timer = timers.shift(); timer.callback(); await new Promise(resolve => setImmediate(resolve)); };
  const first = { cursor: { state: 'blocked', signIn: 'signed_in', reason: 'egress_shell_export_dynamic' } };
  await publisher.publish(first);
  assert.deepEqual(timers.map(timer => timer.ms), [2_000]);
  assert.match(logs[0], /Could not tell the relay each Agent's state \(HTTP 503\); trying again in 2 s\./);
  // A newer report during backoff replaces the old one; the timer still owns the next try.
  const second = { cursor: { state: 'ready', signIn: 'signed_in' } };
  await publisher.publish(second);
  assert.equal(sent.length, 1);
  await fire();
  assert.deepEqual(sent.at(-1), second);
  assert.deepEqual(timers.map(timer => timer.ms), [5_000]);
  await fire();
  assert.equal(sent.length, 3);
  assert.deepEqual(publisher.confirmed(), second);
  assert.equal(timers.length, 0);
  // Unchanged and recently confirmed: nothing sent. After the refresh period: resent.
  await publisher.publish(second);
  assert.equal(sent.length, 3);
  clock = 300_000;
  await publisher.publish(second);
  assert.equal(sent.length, 4);
  publisher.stop();
});

test('the startup table states every Agent plainly, with the fix under a blocked or signed-out one', () => {
  const rows = [
    { engine: 'cc', name: 'Claude Code', state: 'ready', signIn: 'signed_in', program: '/u/.local/bin/claude', programSource: 'environment' },
    { engine: 'codex', name: 'Codex', state: 'login_required', signIn: 'login_required', program: '/u/bin/codex', reason: 'login_required', detail: 'Sign in once in Codex on this computer.' },
    { engine: 'cursor', name: 'Cursor', state: 'blocked', signIn: 'signed_in', program: '/u/bin/cursor-agent', reason: 'egress_shell_export_dynamic',
      detail: 'Network exit unknown: your shell exports a proxy whose address is computed when the shell starts.', fix: ['Open Cursor once.', 'Or name its proxy: npm run computer -- egress cursor --proxy <proxy URL>'] },
    { engine: 'grok', name: 'Grok Build', state: 'not_installed', signIn: 'unknown', reason: 'cli_not_found', fix: ['Install Grok Build, or set NEXTING_GROK_BIN to the full path of `grok`.'] },
    { engine: 'opencode', name: 'OpenCode', state: 'ready', signIn: 'unknown', program: '/u/.opencode/bin/opencode' },
    { engine: 'kimi', name: 'Kimi Code', state: 'ready', signIn: 'signed_in', program: '/u/.kimi-code/bin/kimi' },
  ];
  const table = formatAgentTable(rows, ['cc', 'codex', 'cursor', 'opencode'], { home: '/u' });
  assert.equal(table, [
    'Agents on this computer:',
    '  Claude Code  connected  ~/.local/bin/claude (from environment)',
    '  Codex        not logged in  ~/bin/codex',
    '                 Sign in once in Codex on this computer.',
    '  Cursor       blocked: network exit unknown, your shell exports a proxy whose address is computed when the shell starts',
    '                 Open Cursor once.',
    '                 Or name its proxy: npm run computer -- egress cursor --proxy <proxy URL>',
    '  Grok Build   not found',
    '                 Install Grok Build, or set NEXTING_GROK_BIN to the full path of `grok`.',
    '  OpenCode     connected  ~/.opencode/bin/opencode  (sign-in not checked)',
    '  Kimi Code    not selected  ~/.kimi-code/bin/kimi',
    'Codex, Cursor are connected but cannot work yet. The phone shows why; after the fix it works without restarting this command.',
  ].join('\n'));
  assert.doesNotMatch(table, /nexting-cc-bridge/);
  assert.deepEqual(readinessChanges(rows, [{ ...rows[2], state: 'ready', reason: undefined }, rows[0]]), ['Cursor: ready']);
});

test('the launcher checks all eleven Agents with the bridge resolver and reports only codes for the phone', async t => {
  const folder = await temp(t, 'computer-agents-');
  const home = join(folder, 'home');
  await mkdir(join(home, '.local/bin'), { recursive: true });
  for (const name of ['kimi', 'grok']) {
    await writeFile(join(home, '.local/bin', name), '#!/bin/sh\nexit 0\n'); await chmod(join(home, '.local/bin', name), 0o755);
  }
  const modules = await loadBridgeModules(root);
  const rows = checkAgents(modules, { home, env: { PATH: '' }, platform: 'linux' });
  assert.deepEqual(rows.map(row => row.name), ALL);
  const by = Object.fromEntries(rows.map(row => [row.engine, row]));
  assert.equal(by.kimi.state, 'ready'); assert.equal(by.kimi.program, join(home, '.local/bin/kimi')); assert.equal(by.kimi.signIn, 'unknown');
  assert.equal(by.grok.state, 'login_required');
  assert.deepEqual(checkAgents(modules, { home, env: { PATH: '' }, platform: 'linux', only: ['grok', 'kimi'] }).map(row => row.engine), ['grok', 'kimi']);
  const report = readinessReport(modules, [{ ...by.grok, state: 'blocked', reason: 'egress_agent_wrapper_dynamic' }, by.kimi, by.cc], ['grok', 'kimi']);
  assert.deepEqual(report, { grok: { state: 'blocked', signIn: 'login_required', reason: 'egress_agent_wrapper_dynamic' }, kimi: { state: 'ready', signIn: 'unknown' } });
  assert.equal(JSON.stringify(report).includes(home), false, 'no program path leaves the computer');
});

test('check lists every Agent without creating the computer home; egress writes only that engine\'s policy', async t => {
  const folder = await temp(t, 'computer-cli-');
  const home = join(folder, 'home'); await mkdir(home);
  const computer = join(folder, 'computer');
  const env = { ...process.env, HOME: home, PATH: '/usr/bin:/bin' };
  const { stdout } = await run(process.execPath, [launcher, 'check', '--home', computer], { env });
  assert.match(stdout, /^Agents on this computer:\n/);
  for (const name of ALL) assert.match(stdout, new RegExp(`^  ${name} `, 'm'));
  await assert.rejects(stat(computer), { code: 'ENOENT' });
  await assert.rejects(run(process.execPath, [launcher, 'egress', 'cursor', '--direct', '--home', computer], { env }), /has not been set up/);
  await assert.rejects(run(process.execPath, [launcher, 'egress', 'kimi', '--direct', '--home', computer], { env }), /egress <cc\|codex\|cursor\|grok>/);
  await assert.rejects(run(process.execPath, [launcher, 'egress', 'cursor', '--direct', '--clear', '--home', computer], { env }), /usage/);
  await assert.rejects(run(process.execPath, [launcher, 'unknown-command'], { env }), /usage: npm run computer/);
  const relay = join(root, 'packages/relay/dist/cli.js');
  await run(process.execPath, [relay, 'init', '--url', 'http://127.0.0.1:7811', '--data-dir', join(computer, 'service'),
    '--owner-output', join(computer, 'admin/owner.json'), '--web-output', join(computer, 'initial/browser.json')], { env });
  await assert.rejects(run(process.execPath, [launcher, 'egress', 'cursor', '--proxy', 'ftp://proxy.invalid', '--home', computer], { env }), /egress_proxy_protocol_unsupported/);
  const saved = await run(process.execPath, [launcher, 'egress', 'cursor', '--proxy', 'http://127.0.0.1:7890', '--home', computer], { env });
  assert.match(saved.stdout, /^Saved: Cursor started from the phone uses this proxy\./);
  const modules = await loadBridgeModules(root);
  const owner = JSON.parse(await readFile(join(computer, 'admin/owner.json'), 'utf8'));
  const state = stateDirectoryFor(modules, join(computer, 'bridge-state'), owner, 'cursor');
  const file = join(state, 'cursor-bridge.json');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { engineEnv: { https_proxy: 'http://127.0.0.1:7890', http_proxy: 'http://127.0.0.1:7890', all_proxy: 'http://127.0.0.1:7890' } });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await run(process.execPath, [launcher, 'egress', 'cc', '--direct', '--home', computer], { env });
  assert.deepEqual(JSON.parse(await readFile(join(stateDirectoryFor(modules, join(computer, 'bridge-state'), owner, 'cc'), 'cc-bridge.json'), 'utf8')), { engineEgress: 'direct' });
});

test('hosted is the default; without a configured hosted relay the launcher says how to proceed', async t => {
  const { HOSTED_ORIGIN_PLACEHOLDER, hostedOrigin, pairingUrl, parsePairingUrl } = await import('../../deploy/hosted.mjs');
  assert.equal(hostedOrigin({ env: {} }), null, 'placeholder means not configured');
  assert.match(HOSTED_ORIGIN_PLACEHOLDER, /\.invalid$/);
  assert.equal(hostedOrigin({ env: { NEXTING_AGENT_CONTROL_HOSTED_ORIGIN: 'https://relay.example.com' } }), 'https://relay.example.com');
  assert.equal(hostedOrigin({ flag: 'https://other.example.com', env: { NEXTING_AGENT_CONTROL_HOSTED_ORIGIN: 'https://relay.example.com' } }), 'https://other.example.com');
  assert.throws(() => hostedOrigin({ flag: 'http://relay.example.com' }), /https/);
  const url = pairingUrl({ origin: 'https://relay.example.com', computerId: 'AAAAAAAAAAAAAAAA', identityPublicKey: 'k', bridgeKeys: { cc: 'b' }, invite: 'i', secret: 's' });
  assert.equal(parsePairingUrl(url).bridgeKeys.cc, 'b');
  assert.ok(url.startsWith('nexting-agent-control-oss://pair?v2='), 'the code with its secret is an app-only link, not https');

  const folder = await temp(t, 'computer-hosted-');
  const home = join(folder, 'home');
  await mkdir(join(home, '.local/bin'), { recursive: true });
  await writeFile(join(home, '.local/bin', 'kimi'), '#!/bin/sh\nexit 0\n'); await chmod(join(home, '.local/bin', 'kimi'), 0o755);
  const computer = join(folder, 'computer');
  const env = { ...process.env, HOME: home, PATH: '/usr/bin:/bin' };
  delete env.NEXTING_AGENT_CONTROL_HOSTED_ORIGIN;
  delete env.NEXTING_AGENT_CONTROL_CONNECT_ORIGIN;
  await assert.rejects(run(process.execPath, [launcher, '--engines', 'cc,codex,scheduler', '--home', computer], { env }), /No relay is configured/);
  await assert.rejects(run(process.execPath, [launcher, '--engines', 'cc,unknown', '--home', computer], { env }), /Unknown Agent/);
  await assert.rejects(run(process.execPath, [launcher, '--hosted-origin', 'https://relay.example.com', '--engines', 'cc,scheduler', '--home', computer], { env }), /Unknown Agent/);
  await assert.rejects(run(process.execPath, [launcher, '--engines', 'kimi', '--home', computer], { env }), /No relay is configured[\s\S]*--hosted-origin[\s\S]*--connect-origin[\s\S]*--self-host/);
  await assert.rejects(stat(computer), { code: 'ENOENT' }, 'nothing is created before a relay is known');
  if (process.platform !== 'darwin') return;
  // The background service starts in the mode chosen at install time.
  const dry = async (...args) => (await run(process.execPath, [launcher, 'install', '--dry-run', '--engines', 'kimi', '--home', computer, ...args], { env: { ...env, ...args.env } })).stdout;
  const hosted = (await run(process.execPath, [launcher, 'install', '--dry-run', '--engines', 'kimi', '--home', computer],
    { env: { ...env, NEXTING_AGENT_CONTROL_HOSTED_ORIGIN: 'https://relay.example.com' } })).stdout;
  assert.match(hosted, /<string>--hosted-origin<\/string>\s*<string>https:\/\/relay\.example\.com<\/string>/);
  assert.match(await dry('--self-host'), /<string>--self-host<\/string>/);
  // Relay here with a stable address from a connect service.
  const connected = (await run(process.execPath, [launcher, 'install', '--dry-run', '--engines', 'kimi', '--home', computer],
    { env: { ...env, NEXTING_AGENT_CONTROL_CONNECT_ORIGIN: 'https://connect.example.com' } })).stdout;
  assert.match(connected, /<string>--self-host<\/string>\s*<string>--connect-origin<\/string>\s*<string>https:\/\/connect\.example\.com<\/string>/);
  assert.doesNotMatch(connected, /--hosted-origin/);
  assert.match(await dry('--quick-tunnel'), /<string>--self-host<\/string>\s*<string>--quick-tunnel<\/string>/);
  // A computer that already runs its own relay keeps doing so.
  await mkdir(join(computer, 'service'), { recursive: true }); await writeFile(join(computer, 'service', 'state.json'), '{}');
  const legacy = (await run(process.execPath, [launcher, 'install', '--dry-run', '--engines', 'kimi', '--home', computer],
    { env: { ...env, NEXTING_AGENT_CONTROL_HOSTED_ORIGIN: 'https://relay.example.com' } })).stdout;
  assert.match(legacy, /<string>--self-host<\/string>/);
  assert.doesNotMatch(legacy, /--hosted-origin/);
});
