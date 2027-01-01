#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
export const RECEIPT_PATH = '.github/export/EXPORT.json';
const BOUNDARY_TEST_SELF = 'tests/test/standalone-boundary.test.mjs';
const ORIGIN_DENYLIST_TARGETS = new Set(['apps/android/src/main/java/org/agentcontrol/mobile/SelfHostedSessionsActivity.java', 'apps/ios/Shared/SelfHostedSessions.swift']);
const ORIGIN_DENYLIST_LINE_RE = /\b(?:host|name|reserved)\b.*\b(?:equals|endsWith|contains|hasSuffix|flatMap)\b/;
const THIRD_PARTY_RE = /^(?:LICENSE|NOTICE\.md|(?:docs\/licenses\/)?(?:DEPENDENCIES\.md|THIRD-PARTY-[\w-]+\.txt))$/;
const TEST_PATH_RE = /(^|\/)(test|Tests|integration)\//;
const TEXT_FILE_RE = /\.(?:[cm]?[jt]sx?|swift|java|kts|m|h|ya?ml|json|plist|strings|md|html|css|svg|xml|properties|ini|txt|py|sh)$|(?:^|\/)(?:Dockerfile(?:\.dockerignore)?|Caddyfile|\.gitignore|\.dockerignore)$/;
const CODE_COMMENT_RE = /^\s*(?:\/\/|\/\*|\*|#(?![!\w(]))|\s\/\/\s|\/\*|<!--/;
const DEFAULT_ALLOWED_EMAIL_DOMAINS = ['users.noreply.github.com'];
// Parts of the repository with their own checks (device SDK, DIY hardware, the OpenClaw plugin, README assets).
export const OUT_OF_SCOPE_RE = /^(?:devices|hardware-opensource|plugin)\/|^\.github\/(?:assets\/|workflows\/nexting-devices-)/;
// Exact already published vendor links outside the self-hosted software snapshot.
// A rename or any byte change needs a new review. No other rule is affected.
const REVIEWED_PUBLIC_LINKS = new Map(Object.entries(JSON.parse(fs.readFileSync(
  new URL('./reviewed-public-links.json', import.meta.url), 'utf8',
))));
// The front pages (root README and its translations under docs/readme/) link to the product site; source code must not name it.
const FRONT_PAGE_RE = /^(?:docs\/readme\/)?README(?:\.[\w-]+)?\.md$/;

const PRIVATE_TOKENS = new Set([
  '6f9edcd3408cbda14a837e6a44fc5b7f64ccc9a2477c1498fcb13c777ffb9605', '082c71c3ac0f7d08248e9a25ee9f83dc3e68814a226b7749c53ad52087be9afa',
  'fe376efcbdc3daa9efe463acd808b5e974d7376f49fc9cdba43b93d3b30d5213', '0850142c19a4412b3102567d7015e30130700b2fa9e47e03db69c33b92b6e10e',
  '2dc2c78de3ba784be6654c86fdfa3c2e2cda347b3e94e24b372a8e949a7ea3b2', 'b98c240a5e57d69f42cdec106b8f0a7eab708f217c06c5b470511def5007da1a',
  'da6e5e263cec57ff841bf13060861b72418d252decf51ae52b939dcc6086ad2e', '05176468b24772a77a2d16d324a7b450d1a9d2f0d09c1c7c307247856ba24a39',
  '72eed7e005e61c52843dc9f44167edfed9e3cbebb5eefe9dfb8a59f61438f273', 'e9f690ffa5d2c8335b5f0841e4e539cab27871452957586bed9c30fd612e5ec7',
]);

const SECRET_RULES = [
  ['private-key-block', /-----BEGIN (?:RSA |EC |OPENSSH |PGP |ENCRYPTED |DSA )?PRIVATE \x4bEY-----/],
  ['provider-credential', /\b(?:sk-(?:(?:proj|ant|live)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{20,}|AIza[0-9A-Za-z_-]{35})\b/],
];
const INLINE_CREDENTIAL_RE = /["'`]?\b(?:api[_-]?key|client[_-]?secret|app[_-]?secret|signing[_-]?secret|secret[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|auth[_-]?token|bearer[_-]?token)\b["'`]?\s*[:=]\s*["'`]([^"'`\s]{24,})["'`]/gi;
const PERSONAL_EMAIL_DOMAINS_RE = /^(?:gma\x69l\.com|googlema\x69l\.com|outlook\.com|hotma\x69l\.com|l\x69ve\.com|msn\.com|qq\.com|foxma\x69l\.com|163\.com|126\.com|yeah\.net|s\x69na\.com|\x69cloud\.com|me\.com|mac\.com|yahoo\.com|yma\x69l\.com|proton\.me|protonma\x69l\.com|pm\.me|gmx\.com|aol\.com|fastma\x69l\.com)$/i;
const EMAIL_TOKEN_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const COMMERCIAL_STRICT_RE = /(?:https?|wss?):\/\/(?:[\w-]+\.)*(?:next\x69ng|p\x69nclaw)\.ai\.?(?![.\w-])|(?<![.\w-])(?:[\w-]+\.)+(?:next\x69ng|p\x69nclaw)\.ai\.?(?![.\w-])|opena\x69-next\x2ecom|\/\x2ep\x69nclaw\/|a\x69\x2enext\x69ng\x2eclaude-|p\x69nclaw-codex-|next\x69ng-med\x69a\x2enext\x69ng\x2eworkers\x2edev|\/(?:br\x69dge-connect\x69on-ev\x69dence|or\x69g\x69n-\x69dent\x69ty)\b/i;
const BARE_COMMERCIAL_DOMAIN_RE = /(?<![\w-])(?:next\x69ng|p\x69nclaw)\.ai\.?(?![.\w-])/i;

const ANYWHERE_TRACE_RULES = [
  ['private-product-path', /\b\x69os\/P\x69nclaw\b|\bcl\x69ents\/desktop\b|\bmacos\/Next\x69ngNat\x69ve\b|\bhardware-\x69nternal\/|\bAI_development\//],
  ['private-document', /\bdocs\/(?:runbooks|contracts|product|arch\x69tecture|superpowers|release|handoffs)\/|\b(?:med\x69a-access|mob\x69le-send-and-med\x69a|cc-codex-br\x69dge|codex-thread-goal|desktop-agent-pa\x69r\x69ng-l\x69fecycle)\x2emd\b|\breleases\/current\x2ejson\b|\bCLAUDE\x2emd\b|\bscratch\/[\w.-]+\x2ejsonl\b/],
  ['private-issue-reference', /\bp\x69nclaw#\d+/i],
];
const COMMENT_TRACE_RULES = [
  ['internal-pr-number', /(?<![\w/.&-])#\d{2,5}\b(?![\w-])|\bPRs? ?#?\d{2,5}\b/],
  ['dated-incident-note', /\b20(?:2[5-9]|[3-9]\d)-[01]\d-[0-3]\d\b/],
  ['private-contract-reference', /\bcontract «|«[^»]*纸面窗口»|\bdes\x69gn 20\d\d-|\((?:contract |spec )?(?:rules?|pr\x69nc\x69ple|§) ?\d[^)]*\)|\bspec §|(?:^|[\s(])§\s?\d/],
];
const HISTORY_PR_REF_RE = /(?<![\w/.&-])#\d{1,5}\b(?![\w-])|\bPRs? ?#?\d{1,5}\b|\bp\x69nclaw#\d+/i;
const TRAILER_LINE_RE = /^\s*(?:Co-authored-by|Signed-off-by|Reviewed-by|Acked-by|Tested-by|Reported-by)\s*:/i;

const tokenHashCache = new Map();
const sha256Hex = input => {
  let digest = tokenHashCache.get(input);
  if (!digest) tokenHashCache.set(input, digest = createHash('sha256').update(input, 'utf8').digest('hex'));
  return digest;
};
const compareExportTargets = (a, b) => {
  const la = a.toLowerCase(), lb = b.toLowerCase();
  return la < lb ? -1 : la > lb ? 1 : a < b ? -1 : a > b ? 1 : 0;
};
const redactToken = raw => (raw.length <= 8 ? '<redacted>' : `${raw.slice(0, 6)}…(${raw.length} chars)`);
const isForbiddenGitSegment = part => part.toLowerCase() === '.git' || /^git~\d+$/i.test(part);

export function isValidExportPath(target) {
  if (typeof target !== 'string' || !target || target === RECEIPT_PATH) return false;
  if (/[\x00-\x1f\x7f\\]/.test(target) || target.startsWith('/') || target.endsWith('/') || target.includes('//') || /^[A-Za-z]:/.test(target)) return false;
  return target.split('/').every(part => part && part !== '.' && part !== '..' && !isForbiddenGitSegment(part));
}

function inspectRelativeTarget(resolvedRoot, relPath) {
  if (!isValidExportPath(relPath) && relPath !== RECEIPT_PATH) return { state: 'invalid', detail: 'Invalid export path' };
  const parts = relPath.split('/');
  let current = resolvedRoot;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) { return error.code === 'ENOENT' ? { state: 'missing' } : { state: 'invalid', detail: error.message }; }
    if (stat.isSymbolicLink()) return { state: 'symlink', symlinkAt: parts.slice(0, i + 1).join('/') };
    if (i < parts.length - 1 && !stat.isDirectory()) return { state: 'invalid', detail: 'Non-directory parent segment' };
    if (i === parts.length - 1) return stat.isFile() ? { state: 'file', fullPath: current, mode: stat.mode } : { state: 'non-file', detail: 'Target is not a regular file' };
  }
  return { state: 'missing' };
}

function canonicalizeTargetPath(targetPath) {
  const tail = [];
  let cursor = path.resolve(targetPath);
  while (true) {
    try { fs.lstatSync(cursor); break; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
  return path.join(fs.realpathSync(cursor), ...tail);
}

function* candidateTokens(text) {
  const lower = text.toLowerCase();
  yield* lower.match(/[a-z0-9]+/g) ?? [];
  for (const slug of lower.match(/[a-z0-9._-]+(?:\/[a-z0-9._-]+)+/g) ?? []) {
    const parts = slug.split('/');
    for (let i = 0; i + 1 < parts.length; i++) yield `${parts[i]}/${parts[i + 1]}`;
  }
  for (const run of lower.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    for (let size = 2; size <= 4; size++) for (let at = 0; at + size <= run.length; at++) yield run.slice(at, at + size);
  }
}
const carriesPrivateToken = (text, tokens = PRIVATE_TOKENS) => {
  for (const token of candidateTokens(text)) if (tokens.has(sha256Hex(token))) return true;
  return false;
};

function looksLikeHighEntropySecret(value) {
  if (value.length < 24 || /^[0-]+$/.test(value)) return false;
  if (/^(?:https?:\/\/|wss?:\/\/|\/|\.\.?\/|\$\{?|<|(?:synthetic|fixture|example|placeholder|dummy|changeme|replace|your[_-]|test[_-]))/i.test(value)) return false;
  const counts = new Map();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) entropy -= (count / value.length) * Math.log2(count / value.length);
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(re => re.test(value)).length;
  return (classes >= 3 && entropy >= 3.6) || (/^[0-9a-f]{32,}$/i.test(value) && entropy >= 3.3);
}

function scanLineSecrets(line, { allowInlineAssignment = false } = {}) {
  const hits = [];
  for (const [rule, pattern] of SECRET_RULES) {
    const match = line.match(pattern);
    if (match) hits.push({ rule, detail: rule === 'private-key-block' ? 'PEM/OpenSSH private key header' : `Matched credential ${redactToken(match[0])}` });
  }
  if (allowInlineAssignment) {
    for (const match of line.matchAll(INLINE_CREDENTIAL_RE)) {
      if (looksLikeHighEntropySecret(match[1])) hits.push({ rule: 'inline-credential-assignment', detail: `High-entropy inline secret ${redactToken(match[1])}` });
    }
  }
  return hits;
}

function matchCommercialDomain(line, target = '') {
  const strict = line.match(COMMERCIAL_STRICT_RE);
  if (strict) return strict[0];
  const bare = line.match(BARE_COMMERCIAL_DOMAIN_RE);
  return bare && !(ORIGIN_DENYLIST_TARGETS.has(target) && ORIGIN_DENYLIST_LINE_RE.test(line)) ? bare[0] : null;
}

function decodeBufferForScan(buffer) {
  if (!buffer.includes(0)) return { binary: false, lines: buffer.toString('utf8').replace(/^\uFEFF/, '').split('\n'), extraRuns: [] };
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe && !(buffer.length >= 4 && buffer[2] === 0x00 && buffer[3] === 0x00)) {
    return { binary: false, lines: new TextDecoder('utf-16le').decode(buffer.subarray(2)).split('\n'), extraRuns: [] };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return { binary: false, lines: new TextDecoder('utf-16be').decode(buffer.subarray(2)).split('\n'), extraRuns: [] };
  }
  const latin1 = buffer.toString('latin1'), evenBuf = buffer.subarray(0, buffer.length & ~1);
  if (buffer.length >= 4 && buffer.length % 2 === 0) {
    const pairs = buffer.length >> 1;
    let evenZeros = 0, oddZeros = 0;
    for (let i = 0; i < buffer.length; i += 2) { if (buffer[i] === 0) evenZeros++; if (buffer[i + 1] === 0) oddZeros++; }
    if (oddZeros >= pairs * 0.6 && evenZeros === 0) return { binary: false, lines: new TextDecoder('utf-16le').decode(buffer).replace(/^\uFEFF/, '').split('\n'), extraRuns: [] };
    if (evenZeros >= pairs * 0.6 && oddZeros === 0) return { binary: false, lines: new TextDecoder('utf-16be').decode(buffer).replace(/^\uFEFF/, '').split('\n'), extraRuns: [] };
  }
  const utf16Runs = [
    ...(latin1.match(/(?:[\x20-\x7e\t]\x00){4,}/g) ?? []).map(s => s.replace(/\x00/g, '')),
    ...(latin1.match(/(?:\x00[\x20-\x7e\t]){4,}/g) ?? []).map(s => s.replace(/\x00/g, '')),
    ...new TextDecoder('utf-16le').decode(evenBuf).split(/\r?\n/),
    ...new TextDecoder('utf-16be').decode(evenBuf).split(/\r?\n/),
  ];
  return { binary: true, lines: [...(latin1.match(/[\x20-\x7e\t]{6,}/g) ?? []), ...utf16Runs], extraRuns: [] };
}

const NON_GIT_BUILD_DIRS = new Set(['node_modules', 'dist', 'build', '.gradle']);

function readIgnoredBuildDirs(root) {
  const ignored = new Set();
  const gitignorePath = path.join(root, '.gitignore');
  let raw = '';
  try {
    if (!fs.lstatSync(gitignorePath).isFile()) return ignored;
    raw = fs.readFileSync(gitignorePath, 'utf8');
  } catch {
    return ignored;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const normalized = trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
    if (NON_GIT_BUILD_DIRS.has(normalized)) ignored.add(normalized);
  }
  return ignored;
}

function readGitTrackedRecords(root) {
  const hasDirectGit = fs.existsSync(path.join(root, '.git'));
  if (!hasDirectGit) {
    try {
      const inside = execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (inside !== 'true') return null;
    } catch {
      return null;
    }
  }
  const staged = execFileSync('git', ['-C', root, 'ls-files', '--stage', '-z'], { encoding: 'utf8' });
  // Only treat a parent Git worktree as the candidate source when this subtree actually has tracked files,
  // so an exported clean-tree placed under an unrelated Git parent still runs strict non-Git snapshot checks.
  if (!hasDirectGit && !staged) return null;
  return staged;
}

function listCandidateFiles(root) {
  const files = [], findings = [];
  const staged = readGitTrackedRecords(root);
  if (staged !== null) {
    const candidates = new Set();
    for (const record of staged.split('\0').filter(Boolean)) {
      const tab = record.indexOf('\t');
      if (tab === -1) continue;
      const mode = record.slice(0, tab).split(' ')[0], rel = record.slice(tab + 1);
      if (mode === '160000') findings.push({ rule: 'unexpected-gitlink', category: 'receipt', target: rel, detail: 'Git submodule/gitlink (mode 160000) is forbidden in export' });
      else if (mode === '120000') findings.push({ rule: 'unexpected-symlink', category: 'receipt', target: rel, detail: 'Tracked Git symlink (mode 120000) is forbidden in export' });
      else if (rel !== RECEIPT_PATH) candidates.add(rel);
    }
    for (const rel of execFileSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
      if (rel !== RECEIPT_PATH) candidates.add(rel);
    }
    for (const rel of [...candidates].sort(compareExportTargets)) {
      const check = inspectRelativeTarget(root, rel);
      if (check.state === 'symlink') findings.push({ rule: 'unexpected-symlink', category: 'receipt', target: rel, detail: `Symbolic link at ${check.symlinkAt} is forbidden in export` });
      else if (check.state === 'file') files.push(rel);
    }
    return { files, findings };
  }
  const ignoredBuildDirs = readIgnoredBuildDirs(root);
  const visit = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name), rel = path.relative(root, abs).split(path.sep).join('/');
      if (isForbiddenGitSegment(entry.name)) findings.push({ rule: 'unexpected-git-metadata', category: 'receipt', target: rel, detail: 'Exported snapshot must not contain .git metadata' });
      else if (entry.isSymbolicLink()) findings.push({ rule: 'unexpected-symlink', category: 'receipt', target: rel, detail: 'Exported snapshot must not contain symbolic links' });
      else if (entry.isDirectory()) {
        if (ignoredBuildDirs.has(entry.name)) continue;
        visit(abs);
      }
      else if (entry.isFile() && rel !== RECEIPT_PATH) files.push(rel);
    }
  };
  visit(root);
  return { files: files.sort(compareExportTargets), findings };
}

export function scanFileContent(target, buffer, { privateTokens = PRIVATE_TOKENS } = {}) {
  const findings = [], seen = new Set();
  const addFinding = item => {
    const key = `${item.rule}\0${item.line ?? ''}\0${item.detail}`;
    if (!seen.has(key)) { seen.add(key); findings.push(item); }
  };
  const isThirdParty = THIRD_PARTY_RE.test(target), isTest = TEST_PATH_RE.test(target), isReceipt = target === RECEIPT_PATH;
  const allowInlineAssignment = !isTest && !isThirdParty && !isReceipt && !target.endsWith('package-lock.json');
  const decoded = decodeBufferForScan(buffer);
  const lines = decoded.binary && TEXT_FILE_RE.test(target)
    ? [...buffer.toString('utf8').replace(/\0/g, '').replace(/^\uFEFF/, '').split('\n'), ...decoded.lines]
    : decoded.lines;
  const binary = decoded.binary && !TEXT_FILE_RE.test(target);
  const isProse = target.endsWith('.md');
  const reviewedLinks = OUT_OF_SCOPE_RE.test(target) && REVIEWED_PUBLIC_LINKS.has(target)
    && REVIEWED_PUBLIC_LINKS.get(target) === createHash('sha256').update(buffer).digest('hex');
  const checkTextTraces = !binary && (TEXT_FILE_RE.test(target) || buffer.includes(0)) && !isThirdParty && target !== BOUNDARY_TEST_SELF;
  const checkComments = checkTextTraces && !target.endsWith('.json') && !target.endsWith('.css') && !target.endsWith('.svg');

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx], loc = decoded.binary ? {} : { line: idx + 1 };
    for (const hit of scanLineSecrets(line, { allowInlineAssignment })) addFinding({ rule: hit.rule, category: 'secret', target, ...loc, detail: hit.detail });
    if (!isThirdParty) {
      for (const match of line.matchAll(EMAIL_TOKEN_RE)) {
        if (PERSONAL_EMAIL_DOMAINS_RE.test(match[1])) addFinding({ rule: 'personal-email', category: 'identity', target, ...loc, detail: `Personal email domain @${match[1].toLowerCase()}` });
      }
      if (!binary && carriesPrivateToken(line, privateTokens)) addFinding({ rule: 'private-team-token', category: 'provenance', target, ...loc, detail: 'Matched hashed team member handle or private repository slug' });
    }
    if (!isTest && !isThirdParty && !isReceipt && !FRONT_PAGE_RE.test(target) && !reviewedLinks) {
      const domain = matchCommercialDomain(line, target);
      if (domain) addFinding({ rule: 'official-commercial-domain', category: 'domain', target, ...loc, detail: `Commercial endpoint or identifier "${domain}"` });
    }
    if (checkTextTraces) {
      for (const [rule, pattern] of ANYWHERE_TRACE_RULES) if (pattern.test(line)) addFinding({ rule, category: 'provenance', target, ...loc, detail: `Matched ${rule}` });
    }
    if (checkComments && (isProse || CODE_COMMENT_RE.test(line))) {
      for (const [rule, pattern] of COMMENT_TRACE_RULES) {
        if ((!isProse || rule !== 'dated-incident-note') && pattern.test(line)) addFinding({ rule, category: 'provenance', target, ...loc, detail: `Matched ${rule} in comment or prose` });
      }
    }
  }
  return findings;
}

export function scanExportTree(root, { checkReceipt = true, privateTokens = PRIVATE_TOKENS } = {}) {
  const resolvedRoot = path.resolve(root);
  const { files: diskFiles, findings } = listCandidateFiles(resolvedRoot);
  const diskSet = new Set(diskFiles.filter(target => !OUT_OF_SCOPE_RE.test(target)));
  const receiptCheck = inspectRelativeTarget(resolvedRoot, RECEIPT_PATH);
  let receiptVerified = false;
  if (receiptCheck.state === 'symlink') findings.push({ rule: 'unexpected-symlink', category: 'receipt', target: RECEIPT_PATH, detail: `${RECEIPT_PATH} must not be a symbolic link` });

  if (checkReceipt) {
    let receipt = null;
    if (receiptCheck.state !== 'file') {
      if (receiptCheck.state !== 'symlink') findings.push({ rule: 'export-receipt-missing', category: 'receipt', target: RECEIPT_PATH, detail: `Missing regular ${RECEIPT_PATH} file` });
    } else {
      try { receipt = JSON.parse(fs.readFileSync(receiptCheck.fullPath, 'utf8')); }
      catch (error) { findings.push({ rule: 'export-receipt-missing', category: 'receipt', target: RECEIPT_PATH, detail: `Unable to parse ${RECEIPT_PATH}: ${error.message}` }); }
    }
    if (receipt) {
      let clean = true;
      const failReceipt = (rule, target, detail) => { findings.push({ rule, category: 'receipt', target, detail }); clean = false; };
      if (receipt.schemaVersion !== 1 || typeof receipt.release !== 'string' || /private/i.test(receipt.release) || !Array.isArray(receipt.files)) {
        failReceipt('export-receipt-invalid', RECEIPT_PATH, 'Invalid schemaVersion, private release label, or malformed files array');
      } else {
        const receiptMap = new Map(), receiptTargets = [];
        for (const item of receipt.files) {
          if (!item || typeof item.target !== 'string' || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) {
            failReceipt('export-receipt-invalid', RECEIPT_PATH, `Malformed file entry in ${RECEIPT_PATH}`); continue;
          }
          if (!isValidExportPath(item.target)) {
            failReceipt('export-receipt-invalid', item.target, `Forbidden or non-canonical path in ${RECEIPT_PATH}`); continue;
          }
          receiptMap.set(item.target, item.sha256);
          receiptTargets.push(item.target);
        }
        if (JSON.stringify(receiptTargets) !== JSON.stringify([...receiptTargets].sort(compareExportTargets)) || receiptMap.size !== receiptTargets.length) {
          failReceipt('export-receipt-mismatch', RECEIPT_PATH, `${RECEIPT_PATH} entries are unsorted or duplicated`);
        }
        for (const [target, expectedSha] of receiptMap.entries()) {
          if (findings.some(f => (f.rule === 'unexpected-symlink' || f.rule === 'unexpected-gitlink') && f.target === target)) { clean = false; continue; }
          if (!diskSet.has(target)) { failReceipt('export-receipt-extra', target, `Listed in ${RECEIPT_PATH} but absent from candidate export set`); continue; }
          const entryState = inspectRelativeTarget(resolvedRoot, target);
          if (entryState.state !== 'file') { failReceipt('export-receipt-extra', target, 'Unsafe or missing export target'); continue; }
          if (createHash('sha256').update(fs.readFileSync(entryState.fullPath)).digest('hex') !== expectedSha) {
            failReceipt('export-receipt-mismatch', target, `File SHA-256 differs from ${RECEIPT_PATH}`);
          }
        }
        for (const target of diskSet) if (!receiptMap.has(target)) failReceipt('export-receipt-mismatch', target, `Present on disk but missing from ${RECEIPT_PATH}`);
        receiptVerified = clean && findings.every(item => item.category !== 'receipt');
      }
    }
  }

  let checkedFiles = 0;
  for (const target of diskFiles) {
    const entryState = inspectRelativeTarget(resolvedRoot, target);
    if (entryState.state !== 'file') continue;
    checkedFiles += 1;
    findings.push(...scanFileContent(target, fs.readFileSync(entryState.fullPath), { privateTokens }));
  }
  if (receiptCheck.state === 'file') {
    checkedFiles += 1;
    findings.push(...scanFileContent(RECEIPT_PATH, fs.readFileSync(receiptCheck.fullPath), { privateTokens }));
  }
  return { checkedFiles, receiptVerified, findings };
}

function* addressesIn(text) {
  if (!text.includes('@')) return;
  const pattern = /<([^<>\s@]+@[^<>\s]+)>|[\p{L}\p{M}\p{N}_.%+@\[\]-]+@(?:[\p{L}\p{M}\p{N}_-]+\.)+\p{L}{2,}/gu;
  for (const match of text.matchAll(pattern)) {
    // Bare image names also occur in commit subjects. Keep bracketed identities strict.
    if (!match[1] && /@\d+x\.(png|jpe?g|webp|gif|svg)$/i.test(match[0])) continue;
    yield match[1] ?? match[0];
  }
}

export function containsPrivateLabel(label, privateTokens = PRIVATE_TOKENS) {
  return !addressesIn(label).next().done || carriesPrivateToken(label, privateTokens);
}

function checkIdentityEmail(email, target, findings, allowedDomains) {
  const domain = /^[^<>\s@]+@([a-z0-9.-]+)$/i.exec(email)?.[1].toLowerCase();
  const personal = domain && PERSONAL_EMAIL_DOMAINS_RE.test(domain);
  if (!domain || personal || !allowedDomains.has(domain)) {
    findings.push({
      rule: personal ? 'history-personal-email' : 'history-unapproved-email',
      category: 'history', target, detail: 'Use a verified public noreply address',
    });
  }
}

// Parse raw objects. Formatting Git log through a mailmap can hide the stored identity.
export function scanGitMetadata(raw, sha, kind, {
  allowedDomains = new Set(DEFAULT_ALLOWED_EMAIL_DOMAINS), privateTokens = PRIVATE_TOKENS,
} = {}) {
  const findings = [], id = kind + ':' + sha.slice(0, 12);
  const fail = (rule, field, detail, line) => findings.push({
    rule: 'history-' + rule, category: 'history', target: id + ':' + field, detail, line,
  });
  if (raw.includes(0)) fail('nul-in-commit', 'message', 'Object contains a forbidden NUL byte');
  const text = raw.toString('utf8').replace(/\0/g, '');
  const end = text.indexOf('\n\n');
  const headers = (end < 0 ? text : text.slice(0, end)).split('\n');
  let botAuthor = false, serviceCommitter = false;
  if (kind === 'tag' && headers.some(line => line.startsWith('tag ') && containsPrivateLabel(line.slice(4), privateTokens))) {
    fail('private-label', 'tag', 'Use a public tag name');
  }
  // A signed tag merged into a branch is stored inside the commit as a
  // folded header. Its tagger and message are published even without a tag ref.
  if (kind === 'commit') {
    for (let i = 0; i < headers.length; i++) {
      if (!headers[i].startsWith('mergetag ')) continue;
      const tag = [headers[i].slice('mergetag '.length)];
      while (headers[i + 1]?.startsWith(' ')) tag.push(headers[++i].slice(1));
      const nested = scanGitMetadata(Buffer.from(tag.join('\n')), sha, 'tag', { allowedDomains, privateTokens });
      for (const finding of nested) findings.push({ ...finding, target: id + ':mergetag' });
    }
  }
  const fields = kind === 'tag' ? ['tagger'] : ['author', 'committer'];
  for (const field of fields) {
    const lines = headers.filter(line => line.startsWith(field + ' '));
    const match = lines.length === 1 && /^[a-z]+ ([^<>\r\n]+) <([^<>]*)> -?\d+ [+-]\d{4}$/.exec(lines[0]);
    if (!match) {
      fail('invalid-identity', field, 'Missing, duplicate or malformed identity');
      continue;
    }
    const [, name, email] = match;
    if (field === 'committer' && name === 'GitHub' && email === 'noreply@github.com') {
      serviceCommitter = true;
      continue;
    }
    if (field === 'author' && name === 'dependabot[bot]' && email === '49699333+dependabot[bot]@users.noreply.github.com') botAuthor = true;
    checkIdentityEmail(email, id + ':' + field, findings, allowedDomains);
    if (/\S@\S/.test(name)) fail('identity-address', field, 'Remove addresses from the display name');
    if (carriesPrivateToken(name, privateTokens)) fail('private-team-token', 'identity', 'Use a public display name');
  }

  const lines = end < 0 ? [] : text.slice(end + 2).split('\n');
  for (const [index, line] of lines.entries()) {
    // A fixed vendor contact is public. This is a content exception only, never proof of authorship or approval.
    if (botAuthor && serviceCommitter && line === 'Signed-off-by: dependabot[bot] <support@github.com>') continue;
    const field = TRAILER_LINE_RE.test(line) ? 'trailer' : 'message';
    // Apply the same address policy to prose, custom trailers and folded lines.
    for (const address of addressesIn(line)) checkIdentityEmail(address, id + ':' + field, findings, allowedDomains);
    if (carriesPrivateToken(line, privateTokens)) fail('private-team-token', 'message', 'Remove private names from the message', index + 1);
    if (HISTORY_PR_REF_RE.test(line)) fail('internal-pr-reference', 'message', 'Remove internal references', index + 1);
    if (scanLineSecrets(line, { allowInlineAssignment: true }).length) fail('secret', 'message', 'Remove credentials', index + 1);
    if (matchCommercialDomain(line)) fail('commercial-domain', 'message', 'Remove commercial domains', index + 1);
  }
  return findings;
}

export function scanGitHistory(root, { revRange = 'HEAD', allowEmailDomains = [], privateTokens = PRIVATE_TOKENS, allowEmpty = false } = {}) {
  const resolvedRoot = path.resolve(root), findings = [];
  if (typeof revRange !== 'string' || !revRange || revRange.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(revRange)) {
    findings.push({ rule: 'history-invalid-range', category: 'history', target: 'history', detail: 'Invalid or option-like revision range' });
    return { checkedCommits: 0, findings };
  }
  const allowedDomains = new Set([...DEFAULT_ALLOWED_EMAIL_DOMAINS, ...allowEmailDomains].map(d => d.toLowerCase().trim()).filter(Boolean));
  const readGit = (args, options) => execFileSync('git', ['--no-replace-objects', '-C', resolvedRoot, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], ...options,
  });
  let commits = [];
  try {
    if (readGit(['rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim() !== 'false') {
      throw new Error('Incomplete history');
    }
    const parsedRevs = readGit(['rev-parse', '--revs-only', revRange], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    if (parsedRevs.length === 0) throw new Error('empty revision specification');
    commits = readGit(['rev-list', revRange, '--'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
  } catch {
    findings.push({ rule: 'history-invalid-range', category: 'history', target: 'history', detail: 'Unable to read the requested revision range' });
    return { checkedCommits: 0, findings };
  }

  if (!commits.length && !allowEmpty) {
    findings.push({ rule: 'history-empty-range', category: 'history', target: 'history', detail: 'No commits in the requested range' });
  }
  const seenBlobs = new Set();
  for (const sha of commits) {
    const shortSha = sha.slice(0, 12);
    const rawCommit = readGit(['cat-file', 'commit', sha], { maxBuffer: 16 * 1024 * 1024 });
    findings.push(...scanGitMetadata(rawCommit, sha, 'commit', { allowedDomains, privateTokens }));

    for (const entry of readGit(['ls-tree', '-r', '-z', sha], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)) {
      const tab = entry.indexOf('\t');
      if (tab === -1) continue;
      const [mode, , blobSha] = entry.slice(0, tab).split(' '), filePath = entry.slice(tab + 1);
      if (!blobSha || /^0+$/.test(blobSha)) continue;
      if (containsPrivateLabel(filePath, privateTokens)) {
        findings.push({ rule: 'history-private-label', category: 'history', target: 'commit:' + shortSha + ':path', detail: 'Use a public filename' });
        continue;
      }
      if (mode === '160000' || mode === '120000') {
        findings.push({ rule: mode === '160000' ? 'history-gitlink' : 'history-symlink', category: 'history', target: `commit:${shortSha}:blob:${filePath}`, detail: `Forbidden mode ${mode} in commit history` });
        continue;
      }
      const blobKey = `${filePath}\0${blobSha}`;
      if (seenBlobs.has(blobKey)) continue;
      seenBlobs.add(blobKey);
      const blobBytes = readGit(['cat-file', 'blob', blobSha], { maxBuffer: 64 * 1024 * 1024 });
      for (const hit of scanFileContent(filePath, blobBytes, { privateTokens })) {
        findings.push({ rule: hit.category === 'secret' ? 'history-diff-secret' : `history-blob-${hit.rule}`, category: 'history', target: `commit:${shortSha}:diff:${filePath}`, line: hit.line, detail: hit.detail });
      }
    }
  }
  return { checkedCommits: commits.length, findings };
}

export function exportCleanSnapshot(root, dest, { privateTokens = PRIVATE_TOKENS } = {}) {
  const resolvedRoot = path.resolve(root), resolvedDest = path.resolve(dest);
  try { if (fs.lstatSync(resolvedDest).isSymbolicLink()) throw new Error(`export destination must not be a symbolic link: ${resolvedDest}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }

  const norm = p => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p).replace(/[\\/]+$/, '');
  const normRoot = norm(canonicalizeTargetPath(resolvedRoot)), normDest = norm(canonicalizeTargetPath(resolvedDest));
  if (normDest === normRoot || normDest.startsWith(normRoot + path.sep) || normRoot.startsWith(normDest + path.sep)) {
    throw new Error('export destination must not overlap the source repository root');
  }
  if (fs.existsSync(resolvedDest) && fs.readdirSync(resolvedDest).length > 0) throw new Error(`export destination is not empty: ${resolvedDest}`);
  const sourceScan = scanExportTree(resolvedRoot, { checkReceipt: true, privateTokens });
  if (!sourceScan.receiptVerified || sourceScan.findings.length > 0) return sourceScan;

  const receiptState = inspectRelativeTarget(resolvedRoot, RECEIPT_PATH);
  if (receiptState.state !== 'file') throw new Error(`Missing regular ${RECEIPT_PATH} file`);
  const receipt = JSON.parse(fs.readFileSync(receiptState.fullPath, 'utf8'));
  fs.mkdirSync(resolvedDest, { recursive: true });
  for (const { target } of receipt.files) {
    const srcState = inspectRelativeTarget(resolvedRoot, target);
    if (srcState.state !== 'file') throw new Error(`Unsafe export source path: ${target}`);
    const dstFile = path.join(resolvedDest, target);
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcState.fullPath, dstFile);
    fs.chmodSync(dstFile, srcState.mode & 0o111 ? 0o755 : 0o644);
  }
  const dstReceipt = path.join(resolvedDest, RECEIPT_PATH);
  fs.mkdirSync(path.dirname(dstReceipt), { recursive: true });
  fs.copyFileSync(receiptState.fullPath, dstReceipt);
  return scanExportTree(resolvedDest, { checkReceipt: true, privateTokens });
}

export function runExportGate({ root = DEFAULT_ROOT, exportDir = null, checkHistory = false, revRange = 'HEAD', allowEmailDomains = [], checkReceipt = true, privateTokens = PRIVATE_TOKENS } = {}) {
  const resolvedRoot = path.resolve(root), resolvedExportDir = exportDir ? path.resolve(exportDir) : null;
  const treeResult = resolvedExportDir ? exportCleanSnapshot(resolvedRoot, resolvedExportDir, { privateTokens }) : scanExportTree(resolvedRoot, { checkReceipt, privateTokens });
  const findings = [...treeResult.findings];
  let checkedCommits = 0;
  if (checkHistory) {
    const historyResult = scanGitHistory(resolvedRoot, { revRange, allowEmailDomains, privateTokens });
    checkedCommits = historyResult.checkedCommits;
    findings.push(...historyResult.findings);
  }
  return {
    ok: findings.length === 0 && (!checkReceipt || treeResult.receiptVerified),
    root: resolvedRoot, exportDir: resolvedExportDir, checkedFiles: treeResult.checkedFiles,
    checkedCommits, receiptVerified: treeResult.receiptVerified, privateFindings: findings.length, findings,
  };
}

function parseCliArgs(argv) {
  const opts = { root: DEFAULT_ROOT, exportDir: null, checkHistory: false, revRange: 'HEAD', allowEmailDomains: [], checkReceipt: true, json: false };
  const take = (i, flag) => { if (argv[i + 1] === undefined) throw new Error(`${flag} requires a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') opts.root = take(i++, arg);
    else if (arg === '--export-dir') opts.exportDir = take(i++, arg);
    else if (arg === '--check-history') { opts.checkHistory = true; if (argv[i + 1] && !argv[i + 1].startsWith('-')) opts.revRange = argv[++i]; }
    else if (arg === '--rev-range') { opts.checkHistory = true; opts.revRange = take(i++, arg); }
    else if (arg === '--allow-email-domain') opts.allowEmailDomains.push(...take(i++, arg).split(',').map(s => s.trim()).filter(Boolean));
    else if (arg === '--no-receipt-check') opts.checkReceipt = false;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function main() {
  let opts, report;
  try {
    opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write('Usage: node .github/export/export-gate.mjs [--root <dir>] [--export-dir <dest>] [--check-history [revRange]] [--rev-range <range>] [--allow-email-domain <domain>] [--no-receipt-check] [--json]\n');
      return 0;
    }
    report = runExportGate(opts);
  } catch (error) {
    process.stderr.write(`export-gate error: ${error.message}\n`);
    return 2;
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }
  const summary = { ok: report.ok, checkedFiles: report.checkedFiles, checkedCommits: report.checkedCommits, receiptVerified: report.receiptVerified, exportDir: report.exportDir, privateFindings: report.privateFindings };
  if (!report.ok) {
    for (const finding of report.findings) process.stderr.write(`[export-gate] ${finding.rule} (${finding.line ? `${finding.target}:${finding.line}` : finding.target}): ${finding.detail}\n`);
    process.stderr.write(`${JSON.stringify(summary)}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
