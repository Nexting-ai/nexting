import assert from 'node:assert/strict';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OUT_OF_SCOPE_RE, RECEIPT_PATH } from '../../.github/export/export-gate.mjs';

const repoRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));

export function githubHeadingSlugs(markdown) {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '');
  const occupied = new Set();
  for (const match of withoutFences.matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    const plain = match[1]
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/ /g, '-');
    if (!plain) continue;
    let candidate = plain, suffix = 1;
    while (occupied.has(candidate)) candidate = `${plain}-${suffix++}`;
    occupied.add(candidate);
  }
  return occupied;
}

function extractLocalMarkdownLinks(markdown) {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '');
  const links = [];
  const collect = (label, raw) => {
    const rawHref = raw.trim().replace(/^<|>$/g, '');
    if (!rawHref || /^(?:https?:|mailto:|tel:|data:)/i.test(rawHref)) return;
    const hashIdx = rawHref.indexOf('#');
    const rawPath = hashIdx === -1 ? rawHref : rawHref.slice(0, hashIdx);
    const fragment = hashIdx === -1 ? '' : decodeURIComponent(rawHref.slice(hashIdx + 1));
    links.push({ label, href: rawHref, pathPart: rawPath ? decodeURIComponent(rawPath) : '', fragment });
  };
  for (const match of withoutFences.matchAll(/(?<!!)\[([^\]]+)\]\(([^)\s]+(?:\s+"[^"]*")?)\)/g)) {
    collect(match[1], match[2].split(/\s+"/)[0]);
  }
  for (const match of withoutFences.matchAll(/^\s*\[([^\]]+)\]:\s*(\S+)/gm)) collect(match[1], match[2]);
  return links;
}

async function verifyNoSymlinkSegments(relPath) {
  let cursor = repoRoot;
  for (const segment of relPath.split('/').filter(Boolean)) {
    cursor = join(cursor, segment);
    const segStat = await lstat(cursor);
    assert.equal(segStat.isSymbolicLink(), false, `Link traverses symbolic link segment: ${relPath}`);
  }
  return lstat(cursor);
}

async function verifyMarkdownLinks(sourcePath, markdown, exportedFiles) {
  const links = extractLocalMarkdownLinks(markdown);
  const resolvedRelPaths = new Set();
  const slugCache = new Map();
  const slugsFor = async mdPath => {
    if (!slugCache.has(mdPath)) slugCache.set(mdPath, githubHeadingSlugs(await readFile(mdPath, 'utf8')));
    return slugCache.get(mdPath);
  };

  for (const link of links) {
    const absTarget = link.pathPart ? resolve(dirname(sourcePath), link.pathPart) : sourcePath;
    assert.ok(absTarget === repoRoot || absTarget.startsWith(repoRoot + sep), `Link escapes repository root: ${link.href}`);
    const rel = relative(repoRoot, absTarget).split(sep).join('/');
    const stat = rel ? await verifyNoSymlinkSegments(rel) : await lstat(repoRoot);
    if (rel) {
      if (stat.isFile()) {
        assert.ok(exportedFiles.has(rel) || OUT_OF_SCOPE_RE.test(rel), `Link points to unexported file "${rel}": ${link.href}`);
      } else if (stat.isDirectory()) {
        const prefix = `${rel}/`;
        assert.ok(OUT_OF_SCOPE_RE.test(prefix) || [...exportedFiles].some(item => item.startsWith(prefix)), `Link points to unexported or empty directory "${rel}": ${link.href}`);
      }
      resolvedRelPaths.add(rel);
    }
    if (link.fragment && absTarget.endsWith('.md')) {
      const slugs = await slugsFor(absTarget);
      assert.ok(slugs.has(link.fragment), `Missing exact GitHub heading anchor #${link.fragment} in ${link.href}`);
    }
  }
  return { links, resolvedRelPaths };
}

function parseManifestTableRows(markdown) {
  const rows = [];
  for (const line of markdown.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    const cells = trimmed.slice(1, -1).split('|').map(cell => cell.trim());
    if (cells.length !== 4 || cells[0] === '模块' || cells.every(cell => /^:?-+:?$/.test(cell))) continue;
    rows.push({ module: cells[0], status: cells[1], reason: cells[2], location: cells[3] });
  }
  return rows;
}

test('GitHub anchor generator tracks occupied collisions, is case-sensitive, and rejects un-normalized punctuation', () => {
  const slugs = githubHeadingSlugs('# Setup\n## Setup-1\n### Setup\n## API & Auth\n');
  assert.deepEqual([...slugs], ['setup', 'setup-1', 'setup-2', 'api--auth']);
  assert.equal(slugs.has('SETUP'), false);
  assert.equal(slugs.has('setup!'), false);
});

test('README.md links cleanly to SOURCE-MAP.zh.md and every local target and heading anchor resolves', async () => {
  const receipt = JSON.parse(await readFile(join(repoRoot, RECEIPT_PATH), 'utf8'));
  const exportedFiles = new Set([...receipt.files.map(entry => entry.target), RECEIPT_PATH]);
  const readmePath = join(repoRoot, 'README.md');
  const readme = await readFile(readmePath, 'utf8');
  const { links, resolvedRelPaths } = await verifyMarkdownLinks(readmePath, readme, exportedFiles);
  assert.ok(links.length > 0, 'Expected local markdown links in README.md');

  assert.ok(resolvedRelPaths.has('docs/zh/open-vs-closed.md'), 'README.md must link to docs/zh/open-vs-closed.md');
  const sourceSection = readme.split(/^## What is in this repository\b/m)[1]?.split(/^## /m)[0] ?? '';
  const { resolvedRelPaths: sourceDirLinks } = await verifyMarkdownLinks(readmePath, sourceSection, exportedFiles);
  for (const expected of ['skills/nexting', 'packages/mcp/README.md', 'packages/harness/README.md', 'packages/bridge/README.md', 'packages/connect/README.md', 'packages/relay', 'apps/ios', 'apps/android', 'apps/web', 'spec', 'bench', 'devices', 'hardware-opensource', 'plugin', 'docs/concepts/comparison.md', 'docs/getting-started/connect-phone.md', 'docs/concepts/open-vs-closed.md', 'docs/zh/open-vs-closed.md']) {
    assert.ok(sourceDirLinks.has(expected), `README.md ## What is in this repository must link directly to ${expected}`);
  }
});

test('SOURCE-MAP.zh.md covers every exported top-level directory, resolves all links, and documents open and closed modules', async () => {
  const receipt = JSON.parse(await readFile(join(repoRoot, RECEIPT_PATH), 'utf8'));
  const exportedFiles = new Set([...receipt.files.map(entry => entry.target), RECEIPT_PATH]);
  const manifestPath = join(repoRoot, 'docs', 'zh', 'open-vs-closed.md');
  const manifest = await readFile(manifestPath, 'utf8');
  const { links, resolvedRelPaths } = await verifyMarkdownLinks(manifestPath, manifest, exportedFiles);
  assert.ok(links.length >= 20, 'Expected comprehensive local module links in SOURCE-MAP.zh.md');

  const coveredTopDirs = new Set([...resolvedRelPaths].map(rel => rel.split('/')[0]).filter(Boolean));
  const trackedTopDirs = new Set(
    receipt.files
      .filter(entry => entry.target.includes('/'))
      .map(entry => entry.target.split('/')[0])
      .filter(name => !name.startsWith('.')),
  );

  assert.deepEqual([...trackedTopDirs].sort(), ['apps', 'bench', 'deploy', 'docs', 'packages', 'scripts', 'shared', 'skills', 'spec', 'tests']);
  for (const dir of trackedTopDirs) {
    assert.ok(coveredTopDirs.has(dir), `Top-level directory "${dir}" is not linked in SOURCE-MAP.zh.md`);
  }

  for (const requiredSubpath of [
    'packages/harness/README.md', 'packages/harness/src/scheduler', 'packages/harness/src/cli.ts',
    'packages/bridge/desktop-bridge', 'packages/bridge/cc-bridge', 'packages/bridge/cc-bridge/src/scheduler',
    'packages/bridge/cc-bridge/src/scheduler-runners', 'packages/bridge/cc-bridge/src/selfhost',
    'packages/bridge/cc-bridge/src/selfhost/scheduler-local.ts', 'packages/bridge/cc-bridge/src/scheduler-host-cli.ts',
    'packages/mcp/src/server.ts', 'skills/nexting/SKILL.md', 'skills/nexting/install.sh', 'spec/pledge.md', 'spec/local-door.md',
    'apps/ios/Lite', 'apps/ios/CCDisplay', 'apps/ios/CodexDisplay', 'apps/ios/CursorDisplay', 'apps/ios/GrokDisplay', 'apps/ios/AcpDisplay',
    'apps/web/native', '.github/export/export-gate.mjs', '.github/export/regen-export.py', RECEIPT_PATH,
    'tests/test', 'tests/integration', 'scripts/self-build.mjs', 'shared/managed-pty',
    'shared/remote-terminal', 'packages/remote-protocol', 'packages/terminal-host', 'packages/managed-pty-host',
  ]) {
    assert.ok(resolvedRelPaths.has(requiredSubpath), `Expected submodule link "${requiredSubpath}" in SOURCE-MAP.zh.md`);
  }

  const rows = parseManifestTableRows(manifest);
  const openRows = rows.filter(row => row.status.startsWith('开源'));
  const closedRows = rows.filter(row => row.status === '闭源');
  assert.ok(openRows.length >= 12, `Expected at least 12 open-source rows, got ${openRows.length}`);
  assert.ok(closedRows.length >= 7, `Expected at least 7 closed-source rows, got ${closedRows.length}`);

  for (const row of [...openRows, ...closedRows]) {
    assert.ok(row.module.length >= 4 && row.reason.length >= 10 && row.location.length >= 8, `Incomplete row: ${row.module}`);
  }
  for (const row of openRows) {
    const { resolvedRelPaths: rowPaths } = await verifyMarkdownLinks(manifestPath, row.location, exportedFiles);
    assert.ok(rowPaths.size >= 1, `Open-source row "${row.module}" must link to at least one exported repository path`);
  }

  for (const [label, pattern] of [
    ['login, auth, subscription & user credentials', /登录.*鉴权.*订阅.*凭据/],
    ['commercial cloud & hosted Agent platform', /商业云.*托管 Agent/],
    ['model gateway & Token billing', /模型.*Token/],
    ['commercial desktop & mobile shell', /桌面.*移动/],
    ['remote desktop control', /远程桌面/],
    ['Ring wearable hardware & voice', /Ring.*语音|语音.*Ring/],
    ['deployment configs, databases, logs, sessions & keys', /部署配置.*数据库.*日志.*会话.*证书.*私钥/],
  ]) {
    assert.ok(closedRows.some(row => pattern.test(`${row.module} ${row.reason} ${row.location}`)), `Missing closed-source manifest entry for ${label}`);
  }
});
