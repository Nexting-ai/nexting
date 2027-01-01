import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isValidExportPath, RECEIPT_PATH, scanFileContent, scanGitHistory, scanExportTree } from '../../.github/export/export-gate.mjs';

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const gateCli = join(repoRoot, '.github', 'export', 'export-gate.mjs');
const regenScript = join(repoRoot, '.github', 'export', 'regen-export.py');

async function invokeGate(args, cwd = repoRoot) {
  try { return { code: 0, ...(await run(process.execPath, [gateCli, ...args], { cwd })) }; }
  catch (error) { return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }; }
}

async function listRelativeFiles(dir, base = dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listRelativeFiles(abs, base)));
    else if (entry.isFile()) files.push(relative(base, abs).split(sep).join('/'));
  }
  return files.sort();
}

test('clean repository working tree and snapshot export pass with zero findings and exact EXPORT.json parity', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'agent-control-export-clean-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const snapshotDir = join(scratch, 'public-snapshot');

  const result = await invokeGate(['--root', repoRoot, '--export-dir', snapshotDir, '--json']);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.deepEqual([report.ok, report.receiptVerified, report.privateFindings, report.findings], [true, true, 0, []]);

  await assert.rejects(lstat(join(snapshotDir, '.git')), { code: 'ENOENT' });
  const sourceReceiptRaw = await readFile(join(repoRoot, RECEIPT_PATH), 'utf8');
  const exportedReceiptRaw = await readFile(join(snapshotDir, RECEIPT_PATH), 'utf8');
  assert.equal(exportedReceiptRaw, sourceReceiptRaw);

  const receipt = JSON.parse(exportedReceiptRaw);
  assert.deepEqual(await listRelativeFiles(snapshotDir), [...receipt.files.map(entry => entry.target), RECEIPT_PATH].sort());
  for (const { target, sha256 } of receipt.files) {
    assert.equal(createHash('sha256').update(await readFile(join(snapshotDir, target))).digest('hex'), sha256, target);
  }
  const regenCheck = await run('python3', [regenScript, '--root', repoRoot, '--check', '--gate']);
  assert.equal(JSON.parse(regenCheck.stdout.trim()).privateFindings, 0);
});

test('export gate blocks injected secret, commercial domain, and personal email in files and Git history', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'agent-control-export-inject-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const sampleRepo = join(scratch, 'StagingRepo');
  await mkdir(join(sampleRepo, 'packages', 'relay', 'src'), { recursive: true });
  await mkdir(join(sampleRepo, 'config'), { recursive: true });

  const cleanReadme = '# Sample Export\n\nSelf-hosted relay example using https://relay.example.invalid.\n';
  const cleanEndpoint = 'export const defaultOrigin = "https://relay.example.invalid";\n';
  const cleanSettings = '{\n  "timeoutMs": 5000\n}\n';
  const setFiles = async updates => {
    for (const [rel, content] of Object.entries(updates)) await writeFile(join(sampleRepo, rel), content);
    await run('python3', [regenScript, '--root', sampleRepo]);
  };
  await run('git', ['init', '-b', 'main', sampleRepo]);
  await setFiles({ '.gitignore': 'node_modules/\ndist/\n.env\n', 'README.md': cleanReadme, 'packages/relay/src/endpoint.ts': cleanEndpoint, 'config/settings.json': cleanSettings });
  assert.equal((await invokeGate(['--root', sampleRepo, '--json'])).code, 0);

  const injectedSecret = ['sk-proj', 'A9b8C7d6E5f4G3h2J1k0L9m8N7p6'].join('-');
  await setFiles({ 'packages/relay/src/endpoint.ts': `${cleanEndpoint}export const leaked = "${injectedSecret}";\n` });
  const secretJson = await invokeGate(['--root', sampleRepo, '--json']);
  assert.equal(secretJson.code, 1);
  assert.ok(JSON.parse(secretJson.stdout).findings.some(f => f.rule === 'provider-credential' && f.target === 'packages/relay/src/endpoint.ts'));
  assert.equal(secretJson.stdout.includes(injectedSecret), false);

  const injectedPem = ['-----BEGIN OPENSSH', 'PRIVATE KEY-----'].join(' '), injectedInline = ['Z9y8X7w6V5u4', 'T3s2R1q0P9o8N7m6'].join('_');
  await setFiles({ 'packages/relay/src/endpoint.ts': `// ${injectedPem}\n`, 'config/settings.json': `{\n  "apiKey": "${injectedInline}"\n}\n` });
  const inlineRules = JSON.parse((await invokeGate(['--root', sampleRepo, '--json'])).stdout).findings.map(f => `${f.rule}@${f.target}`);
  assert.ok(inlineRules.includes('private-key-block@packages/relay/src/endpoint.ts') && inlineRules.includes('inline-credential-assignment@config/settings.json'));
  await setFiles({ 'config/settings.json': cleanSettings });

  const rootDomain = `${'nex' + 'ting'}.ai`, bareAltDomain = `${'pin' + 'claw'}.ai`;
  for (const sample of [`https://api.${rootDomain}./v1`, rootDomain, `${bareAltDomain}.`]) {
    await setFiles({ 'packages/relay/src/endpoint.ts': `export const host = "${sample}";\n` });
    const res = await invokeGate(['--root', sampleRepo]);
    assert.equal(res.code, 1, sample);
    assert.match(res.stderr, /official-commercial-domain \(packages\/relay\/src\/endpoint\.ts:1\)/);
  }

  const injectedEmail = ['dev.person', 'gmail.com'].join('@');
  await setFiles({ 'packages/relay/src/endpoint.ts': cleanEndpoint, 'README.md': `${cleanReadme}\nMaintainer: ${injectedEmail}\n` });
  const fileEmailRes = await invokeGate(['--root', sampleRepo]);
  assert.equal(fileEmailRes.code, 1);
  assert.match(fileEmailRes.stderr, /personal-email \(README\.md:\d+\)/);
  await setFiles({ 'README.md': cleanReadme });

  // 4. UTF-16LE/BE (with BOM and BOM-less mixed CJK+ASCII) & NUL-containing binary payloads.
  assert.ok(scanFileContent('config/win.ini', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`host=${rootDomain}\n`, 'utf16le')])).some(f => f.rule === 'official-commercial-domain'));
  const cjkUtf16Le = Buffer.from(`# 中文配置说明注释混合内容测试窗口配置说明注释混合内容\nendpoint=https://api.${rootDomain}/v1\n`, 'utf16le');
  assert.ok(scanFileContent('assets/mixed.dat', cjkUtf16Le).some(f => f.rule === 'official-commercial-domain'));
  const utf16beBytes = Buffer.from(`# 中文配置说明注释混合内容\ncontact=${injectedEmail}\n`, 'utf16le');
  for (let i = 0; i < utf16beBytes.length; i += 2) { const b = utf16beBytes[i]; utf16beBytes[i] = utf16beBytes[i + 1]; utf16beBytes[i + 1] = b; }
  assert.ok(scanFileContent('assets/be.dat', utf16beBytes).some(f => f.rule === 'personal-email'));
  assert.ok(scanFileContent('assets/blob.bin', Buffer.concat([Buffer.from([0x89, 0x50, 0x00, 0x00]), Buffer.from(`token=${injectedSecret}`), Buffer.from([0x00, 0xff])])).some(f => f.rule === 'provider-credential'));

  // 5. Case-insensitive .GIT/GIT~1 paths, bidirectional receipt parity (export-receipt-extra), symlinks, and realpath/case overlap.
  assert.equal(isValidExportPath('.GIT/config'), false);
  assert.equal(isValidExportPath('sub/GIT~1/config'), false);
  await writeFile(join(sampleRepo, '.env'), `TOKEN=${injectedSecret}\n`);
  const savedReceipt = await readFile(join(sampleRepo, RECEIPT_PATH), 'utf8');
  const badReceipt = JSON.parse(savedReceipt);
  badReceipt.files.unshift({ target: '.env', sha256: createHash('sha256').update(`TOKEN=${injectedSecret}\n`).digest('hex') });
  badReceipt.files.push({ target: '../outside.txt', sha256: '0'.repeat(64) }, { target: '.GIT/HEAD', sha256: '0'.repeat(64) });
  await writeFile(join(sampleRepo, RECEIPT_PATH), JSON.stringify(badReceipt));
  const badPathFindings = JSON.parse((await invokeGate(['--root', sampleRepo, '--export-dir', join(scratch, 'extra-blocked'), '--json'])).stdout).findings;
  assert.ok(badPathFindings.some(f => f.rule === 'export-receipt-extra' && f.target === '.env'));
  assert.ok(badPathFindings.some(f => f.rule === 'export-receipt-invalid' && f.target === '../outside.txt'));
  assert.ok(badPathFindings.some(f => f.rule === 'export-receipt-invalid' && f.target === '.GIT/HEAD'));
  await rm(join(sampleRepo, '.env'));

  const outsideDir = join(scratch, 'outside-target');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'note.txt'), 'external\n');
  await mkdir(join(sampleRepo, 'linked-parent'), { recursive: true });
  await setFiles({ 'linked-parent/note.txt': 'internal\n' });
  await run('git', ['-C', sampleRepo, 'add', 'linked-parent/note.txt']);
  await rm(join(sampleRepo, 'linked-parent'), { recursive: true, force: true });
  await symlink(outsideDir, join(sampleRepo, 'linked-parent'));
  await symlink(join(outsideDir, 'note.txt'), join(sampleRepo, 'packages', 'relay', 'file-link.txt'));
  const symFindings = JSON.parse((await invokeGate(['--root', sampleRepo, '--export-dir', join(scratch, 'blocked-snap'), '--json'])).stdout).findings;
  assert.ok(symFindings.some(f => f.rule === 'unexpected-symlink' && f.target === 'packages/relay/file-link.txt'));
  assert.ok(symFindings.some(f => f.rule === 'unexpected-symlink' && f.target === 'linked-parent/note.txt'));
  await rm(join(sampleRepo, 'packages', 'relay', 'file-link.txt'));
  await rm(join(sampleRepo, 'linked-parent'));
  await run('git', ['-C', sampleRepo, 'rm', '--cached', '-f', 'linked-parent/note.txt']);
  await writeFile(join(sampleRepo, RECEIPT_PATH), savedReceipt);

  await symlink(sampleRepo, join(scratch, 'repo-symlink'));
  assert.equal((await invokeGate(['--root', sampleRepo, '--export-dir', join(scratch, 'repo-symlink', 'nested')])).code, 2);
  if (process.platform === 'darwin' || process.platform === 'win32') {
    assert.equal((await invokeGate(['--root', sampleRepo, '--export-dir', join(scratch, 'stagingrepo', 'nested')])).code, 2);
  }

  // 6. Git history checks: option injection, raw NUL-containing commit objects, inherited+deleted ls-tree blobs, and 160000 gitlinks.
  const noreplyEmail = 'release-bot@users.noreply.github.com';
  const commitFiles = async (updates, message, authorEmail = noreplyEmail) => {
    await setFiles(updates);
    await run('git', ['-C', sampleRepo, 'add', '-A']);
    await run('git', ['-C', sampleRepo, 'commit', '-m', message], {
      env: { ...process.env, GIT_AUTHOR_NAME: 'Release Bot', GIT_AUTHOR_EMAIL: authorEmail, GIT_COMMITTER_NAME: 'Release Bot', GIT_COMMITTER_EMAIL: noreplyEmail },
    });
  };

  await commitFiles({}, 'chore: initial snapshot', injectedEmail);
  assert.equal((await invokeGate(['--root', sampleRepo, '--rev-range', '--max-count=0'])).code, 1);
  assert.ok(JSON.parse((await invokeGate(['--root', sampleRepo, '--check-history', '--json'])).stdout).findings.some(f => f.rule === 'history-personal-email' && f.target.endsWith(':author')));

  // Raw commit object containing a NUL byte before a personal email trailer cannot hide trailing text.
  const { stdout: treeSha } = await run('git', ['-C', sampleRepo, 'write-tree']);
  const rawCommitPayload = Buffer.from(
    `tree ${treeSha.trim()}\nauthor Release Bot <${noreplyEmail}> 1700000000 +0000\ncommitter Release Bot <${noreplyEmail}> 1700000000 +0000\n\nchore: nul test\0\nCo-authored-by: Dev <${injectedEmail}>\n`,
    'utf8',
  );
  const { stdout: nulCommitSha } = await new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', sampleRepo, 'hash-object', '--literally', '-t', 'commit', '-w', '--stdin'], (err, stdout, stderr) => (err ? reject(err) : resolve({ stdout, stderr })));
    child.stdin.end(rawCommitPayload);
  });
  const nulFindings = JSON.parse((await invokeGate(['--root', sampleRepo, '--rev-range', nulCommitSha.trim(), '--json'])).stdout).findings;
  assert.ok(nulFindings.some(f => f.rule === 'history-nul-in-commit'));
  assert.ok(nulFindings.some(f => f.rule === 'history-personal-email' && f.target.endsWith(':trailer')));

  // Inherited tainted blob from outside revRange that is untouched in C1 and deleted in C2 is caught by per-commit ls-tree.
  await run('git', ['-C', sampleRepo, 'checkout', '--orphan', 'inherited-check']);
  await commitFiles({ 'packages/relay/src/legacy.ts': `export const legacy = "https://api.${rootDomain}/v1";\n` }, 'chore: parent with legacy host');
  const { stdout: parentSha } = await run('git', ['-C', sampleRepo, 'rev-parse', 'HEAD']);
  await commitFiles({ 'README.md': `${cleanReadme}\nUntouched legacy.\n` }, 'chore: middle commit');
  await rm(join(sampleRepo, 'packages', 'relay', 'src', 'legacy.ts'));
  await commitFiles({ 'README.md': cleanReadme }, 'chore: delete legacy before tip');
  const inheritedFindings = JSON.parse((await invokeGate(['--root', sampleRepo, '--rev-range', `${parentSha.trim()}..HEAD`, '--json'])).stdout).findings;
  assert.ok(inheritedFindings.some(f => f.rule === 'history-blob-official-commercial-domain' && f.target.endsWith(':diff:packages/relay/src/legacy.ts')));

  await run('git', ['-C', sampleRepo, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/submod`]);
  assert.ok(JSON.parse((await invokeGate(['--root', sampleRepo, '--json'])).stdout).findings.some(f => f.rule === 'unexpected-gitlink' && f.target === 'vendor/submod'));
  await run('git', ['-C', sampleRepo, 'rm', '--cached', '-f', 'vendor/submod']);

  // 7. Clean single-commit export with public noreply / allowed domain passes 100%.
  await run('git', ['-C', sampleRepo, 'checkout', '--orphan', 'clean-release']);
  await commitFiles({ 'README.md': cleanReadme, 'packages/relay/src/endpoint.ts': cleanEndpoint }, 'chore(release): publish clean source snapshot', 'release@oss.example.org');
  assert.equal((await invokeGate(['--root', sampleRepo, '--check-history'])).code, 1);

  const cleanHistoryRes = await invokeGate(['--root', sampleRepo, '--check-history', '--allow-email-domain', 'oss.example.org', '--export-dir', join(scratch, 'verified-export'), '--json']);
  assert.equal(cleanHistoryRes.code, 0, cleanHistoryRes.stderr || cleanHistoryRes.stdout);
  const finalReport = JSON.parse(cleanHistoryRes.stdout);
  assert.deepEqual([finalReport.ok, finalReport.receiptVerified, finalReport.checkedCommits, finalReport.privateFindings], [true, true, 1, 0]);
});

test('independently published files are scanned without adding them to the software snapshot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'export-independent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await run('git', ['init', '-b', 'main', root]);
  await mkdir(join(root, 'plugin'));
  const target = 'plugin/README.md';
  // Standalone snapshots omit the independent packages.
  const approved = await readFile(join(repoRoot, target)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return Buffer.from('Example\n');
  });
  const domain = f => f.rule === 'official-commercial-domain';
  assert.equal(scanFileContent(target, approved).some(domain), false);
  const example = Buffer.from('https://nexting.ai');
  const links = approved.includes(example) ? approved : example;
  assert.equal(scanFileContent('plugin/other.md', links).some(domain), true);
  assert.equal(scanFileContent(target, Buffer.concat([links, Buffer.from('\n')])).some(domain), true);
  await writeFile(join(root, target), approved);
  await run('git', ['-C', root, 'add', '--', target]);
  await writeFile(join(root, 'README.md'), '# Example\n');
  await run('python3', [regenScript, '--root', root]);
  const manifest = JSON.parse(await readFile(join(root, RECEIPT_PATH)));
  assert.deepEqual(manifest.files.map(f => f.target), ['README.md']);
  assert.deepEqual(scanExportTree(root).findings, []);
  await writeFile(join(root, target), Buffer.concat([approved, Buffer.from('ghp_' + 'a'.repeat(36))]));
  await writeFile(join(root, 'plugin/new.md'), 'https://nexting.ai');
  const res = scanExportTree(root);
  assert.ok(res.findings.some(f => f.target === target && f.category === 'secret'));
  assert.ok(res.findings.some(f => f.target === 'plugin/new.md' && domain(f)));
});

test('only the GitHub service committer pair may use its service email', async t => {
  const root = await mkdtemp(join(tmpdir(), 'export-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await run('git', ['init', '-b', 'main', root]);
  const check = async (name, email, author = 'dev@users.noreply.github.com') => {
    await run('git', ['-C', root, 'commit', '--allow-empty', '-m', 'Update usage'], {
      env: { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: author, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
    });
    return scanGitHistory(root, { revRange: 'HEAD^!' }).findings;
  };
  const service = 'noreply@github.com';
  assert.deepEqual(await check('GitHub', service), []);
  assert.ok((await check('Other', service)).some(f => f.target.endsWith(':committer')));
  assert.ok((await check('GitHub', 'other@github.com')).some(f => f.target.endsWith(':committer')));
  assert.ok((await check('GitHub', service, service)).some(f => f.target.endsWith(':author')));
});

test('front pages and their translations may link the product site; other docs and source may not', () => {
  const line = Buffer.from('[App](https://nexting.ai)\n');
  const flagged = target => scanFileContent(target, line).some(f => f.rule === 'official-commercial-domain');
  for (const target of ['README.md', 'README.zh-CN.md', 'docs/readme/README.ja.md', 'docs/readme/README.pt.md']) assert.equal(flagged(target), false, target);
  for (const target of ['docs/README.md', 'docs/readme/notes.md', 'docs/other/README.ja.md', 'packages/relay/README.md', 'packages/relay/src/endpoint.ts']) assert.equal(flagged(target), true, target);
});

test('export gate handles tracked subdirectories of a parent Git repo and built non-Git snapshots safely', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'agent-control-export-subdir-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  // 1. Subdirectory inside a parent Git repo (e.g. monorepo layout with sibling docs).
  const parentRepo = join(scratch, 'parent-repo');
  const subRoot = join(parentRepo, 'agent-control');
  await mkdir(join(subRoot, 'packages', 'harness', 'src'), { recursive: true });
  await run('git', ['init', '-b', 'main', parentRepo]);
  await writeFile(join(parentRepo, 'README.md'), '# Parent Repo\n');
  await writeFile(join(subRoot, '.gitignore'), 'node_modules/\ndist/\n.env\n');
  await writeFile(join(subRoot, 'README.md'), '# Subtree\n');
  await writeFile(join(subRoot, 'packages', 'harness', 'src', 'index.ts'), 'export const ok = true;\n');
  await run('git', ['-C', parentRepo, 'add', '-A']);
  await run('python3', [regenScript, '--root', subRoot]);
  await run('git', ['-C', parentRepo, 'add', `agent-control/${RECEIPT_PATH}`]);
  await run('git', ['-C', parentRepo, 'commit', '-m', 'chore: add tracked subtree'], {
    env: { ...process.env, GIT_AUTHOR_NAME: 'Release Bot', GIT_AUTHOR_EMAIL: 'release-bot@users.noreply.github.com', GIT_COMMITTER_NAME: 'Release Bot', GIT_COMMITTER_EMAIL: 'release-bot@users.noreply.github.com' },
  });

  // Ignored build artifacts under the tracked subtree must not trip the gate.
  await mkdir(join(subRoot, 'packages', 'harness', 'node_modules', 'dep'), { recursive: true });
  await mkdir(join(subRoot, 'packages', 'harness', 'dist'), { recursive: true });
  await writeFile(join(subRoot, 'packages', 'harness', 'node_modules', 'dep', 'index.js'), 'export const dep = 1;\n');
  await writeFile(join(subRoot, 'packages', 'harness', 'dist', 'index.js'), 'export const ok = true;\n');

  const subGate = await invokeGate(['--root', subRoot, '--json']);
  assert.equal(subGate.code, 0, subGate.stderr || subGate.stdout);
  assert.equal(JSON.parse(subGate.stdout).privateFindings, 0);

  const subRegenCheck = await run('python3', [regenScript, '--root', subRoot, '--check', '--gate']);
  assert.equal(JSON.parse(subRegenCheck.stdout.trim()).privateFindings, 0);

  const revReceipt = await run('python3', [regenScript, '--root', subRoot, '--rev', 'HEAD']);
  assert.equal(revReceipt.stdout, await readFile(join(subRoot, RECEIPT_PATH), 'utf8'));

  // 2. Non-Git exported snapshot after installing dependencies and building dist/.
  const detached = join(scratch, 'detached-snapshot');
  const exportRes = await invokeGate(['--root', subRoot, '--export-dir', detached, '--json']);
  assert.equal(exportRes.code, 0, exportRes.stderr || exportRes.stdout);

  await mkdir(join(detached, 'packages', 'harness', 'node_modules', 'dep'), { recursive: true });
  await mkdir(join(detached, 'packages', 'harness', 'dist'), { recursive: true });
  await writeFile(join(detached, 'packages', 'harness', 'node_modules', 'dep', 'index.js'), 'export const dep = 1;\n');
  await writeFile(join(detached, 'packages', 'harness', 'dist', 'index.js'), 'export const ok = true;\n');

  const builtDetached = await invokeGate(['--root', detached, '--json']);
  assert.equal(builtDetached.code, 0, builtDetached.stderr || builtDetached.stdout);
  assert.equal(JSON.parse(builtDetached.stdout).privateFindings, 0);

  // Security guardrails remain active on detached snapshots: stray .env and symlinks named dist/ are still blocked.
  await writeFile(join(detached, '.env'), 'SECRET=placeholder\n');
  const envBlocked = await invokeGate(['--root', detached, '--json']);
  assert.equal(envBlocked.code, 1);
  assert.ok(JSON.parse(envBlocked.stdout).findings.some(f => f.rule === 'export-receipt-mismatch' && f.target === '.env'));
  await rm(join(detached, '.env'));

  await rm(join(detached, 'packages', 'harness', 'dist'), { recursive: true, force: true });
  await symlink(join(scratch, 'parent-repo'), join(detached, 'packages', 'harness', 'dist'));
  const symBlocked = await invokeGate(['--root', detached, '--json']);
  assert.equal(symBlocked.code, 1);
  assert.ok(JSON.parse(symBlocked.stdout).findings.some(f => f.rule === 'unexpected-symlink' && f.target === 'packages/harness/dist'));
});
