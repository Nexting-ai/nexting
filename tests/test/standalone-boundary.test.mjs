import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { OUT_OF_SCOPE_RE, RECEIPT_PATH } from '../../.github/export/export-gate.mjs';

const root = new URL('../../', import.meta.url);
const run = promisify(execFile);

test('the standalone runtime requires an explicit service and carries no official dial or upload destination', async () => {
  const receipt = JSON.parse(await readFile(new URL(RECEIPT_PATH, root), 'utf8'));
  const officialUrl = /(?:https?|wss?):\/\/(?:[\w-]+\.)*(?:nexting|pinclaw)\.ai\b/i;
  const offending = [];
  for (const { target } of receipt.files) {
    if (!target.includes('/src/') || !/\.(?:[cm]?[jt]s)$/.test(target)) continue;
    const source = await readFile(new URL(target, root), 'utf8');
    if (officialUrl.test(source) || /\/(?:bridge-connection-evidence|origin-identity)\b/.test(source)) offending.push(target);
  }
  assert.deepEqual(offending, [], 'Standalone source contains an official destination');
  const built = name => import(new URL(`packages/bridge/cc-bridge/dist/${name}.js`, root));
  const { parseSelfHostedConnection, selfHostedBridgeUrl } = await built('selfhost/config');
  const { cloudBridgeEndpoints } = await built('cloud-dial');
  const { defaultBridgeUrl } = await built('config-io');
  const diagnostics = await built('diagnostics');
  assert.equal(diagnostics.diagnosticsUploadUrl, undefined);
  assert.equal(diagnostics.uploadDiagnostics, undefined);
  assert.equal(typeof diagnostics.sanitizeBridgeLog, 'function');
  assert.throws(() => defaultBridgeUrl('claude'), /selfhost_service_url_required/);
  const bridges = { cc: { engine: 'cc', token: 'synthetic', bridgeId: 'bridge', accountDeviceId: 'device' } };
  const config = { version: 1, accountScope: 'account', bridges };
  assert.throws(() => parseSelfHostedConnection(config, 'cc'), /selfhost_config_invalid/);
  const computer = parseSelfHostedConnection({ ...config, serverUrl: 'https://lab.example.test' }, 'cc');
  const endpoint = selfHostedBridgeUrl(computer);
  assert.deepEqual(cloudBridgeEndpoints(endpoint), ['wss://lab.example.test/cc-bridge/connect']);
  const lookalike = 'wss://api.nexting.ai.lab.example.test/cc-bridge/connect';
  assert.deepEqual(cloudBridgeEndpoints(lookalike), [lookalike]);
  assert.throws(() => cloudBridgeEndpoints(''), Error);
  assert.throws(() => cloudBridgeEndpoints('wss://api.nexting.ai/cc-bridge/connect'), Error);
  const evidence = await built('connection-evidence');
  assert.equal(evidence.createEvidenceJournal, undefined);
  const events = [];
  const observer = evidence.createConnectionEvidence({ engine: 'cc', url: endpoint, token: 'synthetic', onEvent: row => events.push(row) });
  observer.options(endpoint, { agent: false });
  observer.stop();
  assert.deepEqual(events.map(row => [row.event, row.endpoint]), [['dial', 'other']]);
});

test('a separate computer can read its selected bridge configuration without receiving administrator or browser credentials', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'agent-control-handoff-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL('packages/relay/dist/cli.js', root));
  const cli = (...args) => run(process.execPath, [entry, ...args], { cwd: folder });
  const { readSelfHostedConnection } = await import(new URL('packages/bridge/cc-bridge/dist/selfhost/config.js', root));
  const init = origin => cli('init', '--url', origin, '--data-dir', 'state', '--owner-output', 'owner.json', '--web-output', 'browser.json', '--engines', 'cursor');
  const projectOrigin = 'https://relay.example.invalid';
  await assert.rejects(init('https://api.nexting.ai.'), /use_your_self_hosted_origin/);
  await init(projectOrigin);
  const owner = JSON.parse(await readFile(join(folder, 'owner.json'), 'utf8'));
  const exportFor = engines => cli('bridge-config', '--owner-bundle', 'owner.json', '--output', 'bridge.json', '--engines', engines);
  await assert.rejects(exportFor('cursor,typo'), /invalid_bridge_engine_selection/);
  const { stdout, stderr } = await exportFor('cursor');
  const file = join(folder, 'bridge.json');
  const content = await readFile(file, 'utf8');
  assert.deepEqual(JSON.parse(content), { version: 1, serverUrl: projectOrigin, accountScope: owner.accountScope, bridges: { cursor: owner.bridges.cursor } });
  if (process.platform !== 'win32') assert.equal((await lstat(file)).mode & 0o777, 0o600);
  for (const secret of [owner.adminToken, owner.web.token, owner.bridges.cc.token, owner.bridges.grok.token, owner.bridges.codex.token]) {
    assert.equal((content + stdout + stderr).includes(secret), false);
  }
  assert.equal((stdout + stderr).includes(owner.bridges.cursor.token), false);
  assert.deepEqual(readSelfHostedConnection(file, 'cursor'), { ...owner.bridges.cursor, serverUrl: projectOrigin, accountScope: owner.accountScope });
  assert.throws(() => readSelfHostedConnection(file, 'codex'));
  await assert.rejects(exportFor('cc'));
  assert.equal(await readFile(file, 'utf8'), content);
});
test('export carries the MIT license, never-published packages and no private fixture or official installer', async () => {
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  // Source release only: `private` keeps the packages from being published to npm by accident.
  assert.equal(pkg.private, true);
  assert.equal(pkg.license, 'MIT');
  const license = await readFile(new URL('LICENSE', root), 'utf8');
  assert.match(license, /^MIT License\n\nCopyright \(c\) 2025-2026 Nexting AI, Inc\.\n/);
  for (const directory of ['packages/harness', 'packages/bridge/cc-bridge', 'packages/bridge/desktop-bridge', 'packages/relay', 'apps/web', 'packages/push', 'packages/connect', 'packages/mcp']) {
    const manifest = JSON.parse(await readFile(new URL(`${directory}/package.json`, root), 'utf8'));
    const lock = JSON.parse(await readFile(new URL(`${directory}/package-lock.json`, root), 'utf8'));
    assert.equal(manifest.license, 'MIT', directory);
    assert.equal(manifest.private, true, directory);
    assert.equal(lock.packages[''].license, 'MIT', directory);
    assert.doesNotMatch(manifest.name, /private|candidate/, directory);
  }
  const bridgePackage = JSON.parse(await readFile(new URL('packages/bridge/cc-bridge/package.json', root), 'utf8'));
  const guardianPackage = JSON.parse(await readFile(new URL('packages/bridge/desktop-bridge/package.json', root), 'utf8'));
  assert.equal(pkg.engines.node, '^22.13.0 || >=24.0.0', 'The bridge loads node:sqlite without experimental flags');
  for (const directory of ['packages/harness', 'packages/bridge/cc-bridge', 'packages/bridge/desktop-bridge', 'packages/relay', 'apps/web', 'packages/mcp']) {
    const manifest = JSON.parse(await readFile(new URL(`${directory}/package.json`, root), 'utf8'));
    const lock = JSON.parse(await readFile(new URL(`${directory}/package-lock.json`, root), 'utf8'));
    assert.deepEqual(manifest.engines, pkg.engines, directory);
    assert.deepEqual(lock.packages[''].engines, pkg.engines, directory);
  }
  assert.deepEqual(bridgePackage.bin, { 'nexting-agent-bridge': 'dist/selfhost-cli.js' });
  assert.deepEqual(guardianPackage.bin, { 'nexting-agent-guardian': 'dist/selfhost-cli.js' });
  assert.equal(bridgePackage.dependencies['@modelcontextprotocol/sdk'], undefined, 'Omitted device proxy cannot retain its unused private adapter dependency chain');
  const receipt = JSON.parse(await readFile(new URL(RECEIPT_PATH, root), 'utf8'));
  assert.doesNotMatch(receipt.release, /private/, 'Regenerate with .github/export/regen-export.py (default release: public-source)');
  const approved = receipt.files.map(file => file.target);
  assert.ok(approved.every(name => !name.split('/').includes('.git')));
  // A clone has its own Git metadata. Its tracked files must match the independent export.
  const metadata = await lstat(new URL('.git', root)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (metadata) {
    const { stdout } = await run('git', ['ls-files', '-z'], { cwd: fileURLToPath(root) });
    // The device SDK, the DIY hardware and the older plugin live in this repository with their own checks.
    assert.deepEqual(stdout.split('\0').filter(name => name && !OUT_OF_SCOPE_RE.test(name)).sort(), [...approved, RECEIPT_PATH].sort());
  }
  for (const name of ['LICENSE.target-MIT', 'docs/user-journey.html', 'packages/bridge/nexting-origin', 'packages/bridge/cc-bridge/src/nexting-origin-dial.ts',
    'packages/bridge/cc-bridge/src/ask-user-client.ts', 'packages/bridge/cc-bridge/src/daily-stats.ts', 'packages/bridge/cc-bridge/src/daily-stats-collector.ts', 'packages/bridge/cc-bridge/src/daily-stats-reporter.ts',
    'cloud', 'apps/ios/Pinclaw', 'apps/ios/Pinclaw.xcodeproj', 'apps/android/app', 'remote', 'hardware-internal', 'packages/bridge/cc-bridge/src/cli.ts', 'packages/bridge/cc-bridge/src/mcp-device-proxy.ts', 'packages/bridge/cc-bridge/test/fixtures',
    'packages/bridge/cc-bridge/src/codex-app-link.ts', 'packages/bridge/cc-bridge/dist/codex-app-link.js',
    'packages/bridge/cc-bridge/src/engine/codex-app-link-auth.ts', 'packages/bridge/cc-bridge/dist/engine/codex-app-link-auth.js',
    'packages/bridge/cc-bridge/src/engine/codex-app-link-client.ts', 'packages/bridge/cc-bridge/dist/engine/codex-app-link-client.js',
    'packages/bridge/cc-bridge/src/restart-safety.ts', 'packages/bridge/cc-bridge/test/restart-safety.test.ts', 'packages/bridge/cc-bridge/dist/restart-safety.js',
    'packages/bridge/desktop-bridge/src/main.ts', 'packages/bridge/desktop-bridge/dist/main.js', 'packages/bridge/desktop-bridge/src/repair',
    'packages/bridge/desktop-bridge/src/migration', 'packages/bridge/desktop-bridge/src/platform/launchd.ts', 'packages/bridge/desktop-bridge/src/platform/windows-task.ts']) {
    await assert.rejects(lstat(new URL(name, root)), { code: 'ENOENT' });
  }
  const bridge = await readFile(new URL('packages/bridge/cc-bridge/dist/bridge.js', root), 'utf8');
  assert.doesNotMatch(bridge, /\brestartBlockers\b/);
});

test('exported phone capability adapter has no side effects and reports capability absence', async () => {
  const config = await import(new URL('packages/bridge/cc-bridge/dist/mcp-config.js', root));
  const relay = await import(new URL('packages/bridge/cc-bridge/dist/bus-relay.js', root));
  assert.equal(relay.createLazyBusRelay({ token: 'synthetic', cloudUrl: 'https://example.invalid', engine: 'cc' }), undefined);
  assert.throws(() => relay.createRelayLease({ issue: () => null, revoke() {} }), /not available/);
  assert.equal(config.writeMcpConfig({ engine: 'claude', sessionId: 'synthetic', cloudUrl: 'https://example.invalid', busToken: 'synthetic', home: fileURLToPath(root) }), null);
  assert.equal(config.writeCodexMcpConfig({ engine: 'codex', sessionId: 'synthetic', cloudUrl: 'https://example.invalid', busToken: 'synthetic', home: fileURLToPath(root) }), false);
  assert.deepEqual(config.buildStdioDeviceMcpServers({ engine: 'cursor', sessionId: 'synthetic', cloudUrl: 'https://example.invalid', busToken: 'synthetic' }), []);
  assert.equal(config.cloudHttpBaseFromWsUrl('wss://relay.example.invalid/cc-bridge/connect'), 'https://relay.example.invalid');
  assert.throws(() => config.cloudHttpBaseFromWsUrl('file:///tmp/private'), /WebSocket/);
});

test('shipped source carries no Nexting production host, internal provider route or official client identity', async () => {
  const receipt = JSON.parse(await readFile(new URL(RECEIPT_PATH, root), 'utf8'));
  const internal = /openai-next\.com|\/\.pinclaw\/|ai\.nexting\.claude-|pinclaw-codex-|(?:api|bridge|media)\.(?:nexting|pinclaw)\.ai|nexting-media\.nexting\.workers\.dev/;
  const offending = [];
  for (const { target } of receipt.files) {
    if (/(^|\/)(test|Tests|integration)\//.test(target) || !/\.(?:[cm]?[jt]s|swift|java|kts|ya?ml|json|plist)$/.test(target) || target === RECEIPT_PATH) continue;
    if (internal.test(await readFile(new URL(target, root), 'utf8'))) offending.push(target);
  }
  assert.deepEqual(offending, []);
});

// Release hygiene: comments and docs keep the technical reason, never the private provenance.
const SELF = 'tests/test/standalone-boundary.test.mjs';
const THIRD_PARTY = /^(?:LICENSE|NOTICE\.md|(?:docs\/licenses\/)?(?:DEPENDENCIES\.md|THIRD-PARTY-[\w-]+\.txt))$/;
// Team member names, personal handles and private repository slugs, kept only as SHA-256 of the
// lowercased token so this gate does not publish what it forbids. Add a token: sha256 of its lowercase form.
const PRIVATE_TOKENS = new Set([
  '6f9edcd3408cbda14a837e6a44fc5b7f64ccc9a2477c1498fcb13c777ffb9605', '082c71c3ac0f7d08248e9a25ee9f83dc3e68814a226b7749c53ad52087be9afa',
  'fe376efcbdc3daa9efe463acd808b5e974d7376f49fc9cdba43b93d3b30d5213', '0850142c19a4412b3102567d7015e30130700b2fa9e47e03db69c33b92b6e10e',
  '2dc2c78de3ba784be6654c86fdfa3c2e2cda347b3e94e24b372a8e949a7ea3b2', 'b98c240a5e57d69f42cdec106b8f0a7eab708f217c06c5b470511def5007da1a',
  'da6e5e263cec57ff841bf13060861b72418d252decf51ae52b939dcc6086ad2e', '05176468b24772a77a2d16d324a7b450d1a9d2f0d09c1c7c307247856ba24a39',
  '72eed7e005e61c52843dc9f44167edfed9e3cbebb5eefe9dfb8a59f61438f273', 'e9f690ffa5d2c8335b5f0841e4e539cab27871452957586bed9c30fd612e5ec7',
]);
const tokenHash = new Map();
const sha256 = token => {
  let hex = tokenHash.get(token);
  if (!hex) tokenHash.set(token, hex = createHash('sha256').update(token, 'utf8').digest('hex'));
  return hex;
};
/** Lowercase Latin words, `owner/repo` slugs and every 2–4 character window of a CJK run. */
function* candidateTokens(text) {
  const lower = text.toLowerCase();
  yield* lower.match(/[a-z0-9]+/g) ?? [];
  for (const path of lower.match(/[a-z0-9._-]+(?:\/[a-z0-9._-]+)+/g) ?? []) {
    const parts = path.split('/');
    for (let at = 0; at + 1 < parts.length; at++) yield `${parts[at]}/${parts[at + 1]}`;
  }
  for (const run of lower.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    for (let size = 2; size <= 4; size++) for (let at = 0; at + size <= run.length; at++) yield run.slice(at, at + size);
  }
}
const carriesPrivateToken = (text, tokens) => { for (const token of candidateTokens(text)) if (tokens.has(sha256(token))) return true; return false; };
const exportTrace = {
  // Anywhere in an exported text file.
  anywhere: [
    ['private product path', /\bios\/Pinclaw\b|\bclients\/desktop\b|\bmacos\/NextingNative\b|\bhardware-internal\/|\bAI_development\//],
    ['private document', /\bdocs\/(?:runbooks|contracts|product|architecture|superpowers|release|handoffs)\/|\b(?:media-access|mobile-send-and-media|cc-codex-bridge|codex-thread-goal|desktop-agent-pairing-lifecycle)\.md\b|\breleases\/current\.json\b|\bCLAUDE\.md\b|\bscratch\/[\w.-]+\.jsonl\b/],
    ['private issue or pull request', /\bpinclaw#\d+/i],
  ],
  // Only inside comments and Markdown prose: numbers and dates are legitimate data elsewhere.
  comment: [
    // `#184`, `(#1192)`, `PR 3518`; an upstream `owner/repo#123`, `PKCS#8` and CSS colours stay legal.
    ['internal pull request number', /(?<![\w/.&-])#\d{2,5}\b(?![\w-])|\bPRs? ?#?\d{2,5}\b/],
    ['dated incident note', /\b20(?:2[5-9]|[3-9]\d)-[01]\d-[0-3]\d\b/],
    ['private contract or design reference', /\bcontract «|«[^»]*纸面窗口»|\bdesign 20\d\d-|\((?:contract |spec )?(?:rules?|principle|§) ?\d[^)]*\)|\bspec §|(?:^|[\s(])§\s?\d/],
  ],
};
const textFile = /\.(?:[cm]?[jt]sx?|swift|java|kts|m|h|ya?ml|json|plist|strings|md|html|css|xml|properties|txt|py|sh)$|(?:^|\/)(?:Dockerfile(?:\.dockerignore)?|Caddyfile|\.gitignore|\.dockerignore)$/;
const codeComment = /^\s*(?:\/\/|\/\*|\*|#(?![!\w(]))|\s\/\/\s|\/\*|<!--/;
function exportTraces(target, text, privateTokens = PRIVATE_TOKENS) {
  const found = [];
  if (!THIRD_PARTY.test(target) && carriesPrivateToken(text, privateTokens)) found.push('team member name or private repository');
  // This file lists the forbidden paths and examples on purpose; only the hashed tokens apply to it.
  if (target === SELF) return found;
  for (const [rule, pattern] of exportTrace.anywhere) if (!THIRD_PARTY.test(target) && pattern.test(text)) found.push(rule);
  const prose = target.endsWith('.md');
  if (target.endsWith('.json') || target.endsWith('.css') || THIRD_PARTY.test(target)) return found;
  text.split('\n').forEach((line, index) => {
    if (!prose && !codeComment.test(line)) return;
    for (const [rule, pattern] of exportTrace.comment) {
      // Markdown may cite a dated public source ("research pinned on …"); code comments may not.
      if (prose && rule === 'dated incident note') continue;
      if (pattern.test(line)) found.push(`${rule} (line ${index + 1})`);
    }
  });
  return found;
}

test('export trace rules flag private provenance and spare public references', () => {
  const flagged = (line, target = 'packages/bridge/cc-bridge/src/x.ts') => exportTraces(target, line).length > 0;
  for (const bad of ['// fixed in #184', '// see pinclaw#3518', ' * (docs/contracts/media-access.md rules 1, 6, 8).', '// 2026-09-12: tap had no visible effect',
    '/// copied from apps/ios/Pinclaw/Chat/GrokTUIFold.swift', '// Incident 2026-08-06: the token vanished', '// MARK: - Bounded window (contract «Grok 纸面窗口»)',
    '/// rows (design 2026-11-06 §4.3)', '// thumbnails off the main thread (rule 11).', '// §4.3: binding revocation is terminal', '// PR 3518 rerouted it']) {
    assert.equal(flagged(bad), true, bad);
  }
  for (const good of ['// openai/codex#24090 — the daemon creates a zero-byte socket', ' * privateKey: base64 PKCS#8, publicKey', '"anthropic-version": "2023-06-01",',
    'const color = "#262923";', '// a generic-password item', '// numeric code', '#if DEBUG', '// Orca derives the computer id the same way', '// v2: slash commands became user_text']) {
    assert.equal(flagged(good), false, good);
  }
  assert.equal(flagged('Research was pinned on 2026-11-16.', 'docs/reference/compatibility.md'), false);
  assert.equal(flagged('MIT License, Copyright (c) 2026 Lovecast Inc.', 'NOTICE.md'), false);
  // Hashed tokens, exercised with synthetic stand-ins: whole words, slugs and CJK windows, case-insensitive.
  assert.ok([...PRIVATE_TOKENS].every(hex => /^[0-9a-f]{64}$/.test(hex)));
  const synthetic = new Set(['zelda', 'acme/vault', '试验名'].map(sha256));
  const named = line => exportTraces('packages/bridge/cc-bridge/src/x.ts', line, synthetic).length > 0;
  for (const bad of ['// Zelda: tap had no visible effect', 'const owner = "zelda@example.com";', 'see https://github.com/Acme/Vault/pull/1', '// 由试验名确认']) assert.equal(named(bad), true, bad);
  for (const good of ['// zeldas and azelda are other words', 'see acme/vaults', '// 试验', '// 名试验']) assert.equal(named(good), false, good);
});

test('exported source and docs carry no private PR number, team name, private path or dated incident note', async () => {
  const receipt = JSON.parse(await readFile(new URL(RECEIPT_PATH, root), 'utf8'));
  const offending = [];
  for (const { target } of receipt.files) {
    if (!textFile.test(target)) continue;
    for (const rule of exportTraces(target, await readFile(new URL(target, root), 'utf8'))) offending.push(`${target}: ${rule}`);
  }
  assert.deepEqual(offending, []);
});
