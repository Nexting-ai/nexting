import { createHash } from "node:crypto";
import { hasSpanActivity, type NativeSpan } from "./native/common.js";
import type { HandoffSourceEvidenceBundle, PortableSessionEvidenceItem as Item, RetrievalHintFrom03, SessionEvidenceSlice } from "./portable/contracts-v2.js";
import { filterHumanMessage } from "./snapshot.js";

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// Keep only fingerprints for serialized slices. Unknown or evicted proofs fail closed.
const owners = new WeakMap<SessionEvidenceSlice, string>();
const issuedProofs = new Set<string>();
const issuedItems = new WeakMap<SessionEvidenceSlice["items"], { digest: string; proof: string }>();
const maxIssuedProofs = 16384;
function evidenceProof(slice: SessionEvidenceSlice, userId: string, digest = slice.snapshotDigest) {
  const { accountScope, computerId, engine, sessionId } = slice.ref;
  const items = slice.items.map(({ itemId, kind, text, protected: guarded, sha256, sourcePath, turnIndex }) =>
    ({ itemId, kind, text, protected: guarded, sha256, sourcePath, turnIndex }));
  return sha256(JSON.stringify([userId, digest, slice.authorizationRevision, slice.readAt,
    accountScope, computerId, engine, sessionId, items, slice.estimatedTokens, slice.truncated,
    slice.omittedCount, slice.protectedItemsOmitted, { unreadableNotice: slice.unreadableNotice }]));
}

const digestPrefix = "n2.";
export function userSnapshotDigest(userId: string, hash: string) {
  return digestPrefix + hash + "." + sha256(JSON.stringify([userId, hash]));
}

export function bindEvidenceOwner(slice: SessionEvidenceSlice, userId: string) {
  if (owners.has(slice)) return slice;
  const proof = evidenceProof(slice, userId);
  owners.set(slice, proof);
  issuedItems.set(slice.items, { digest: slice.snapshotDigest, proof });
  issuedProofs.add(proof);
  if (issuedProofs.size > maxIssuedProofs) issuedProofs.delete(issuedProofs.values().next().value!);
  return slice;
}

function validSlice(slice: SessionEvidenceSlice) {
  return !!slice?.ref && Array.isArray(slice.items) && typeof slice.snapshotDigest === "string" &&
    slice.items.every(item => item && typeof item.text === "string");
}

// The ledger retains a fingerprint of the admitted request, never the raw evidence.
export function handoffBinding(dispatchId: string, userId: string, bundle: HandoffSourceEvidenceBundle, expectedDigest?: string) {
  if (bundle.evidenceStatus !== "from_source_snapshot" || !bundle.sourceRef ||
      bundle.evidenceResult?.status !== "ok" || !validSlice(bundle.evidenceResult.slice)) return undefined;
  const { accountScope, computerId, engine, sessionId } = bundle.sourceRef;
  const hint = bundle.retrievalHint;
  return sha256(JSON.stringify([dispatchId, userId, { expectedDigest }, accountScope, computerId, engine, sessionId,
    bundle.sourceConstraintsHeadCount, bundle.sourceTotalConstraintsCount, evidenceProof(bundle.evidenceResult.slice, userId),
    hint && [hint.accountScope, hint.workspaceDir, hint.workItemId, hint.mentionedPaths, hint.queryText, hint.queryKeywords, hint.maxEvidenceTokens]]));
}

export function matchesEvidenceOwner(slice: SessionEvidenceSlice, userId: string, expectedDigest?: string) {
  if (!validSlice(slice)) return false;
  const proof = evidenceProof(slice, userId);
  const bound = owners.get(slice);
  if (bound) return proof === bound;
  if (slice.snapshotDigest.startsWith(digestPrefix)) return issuedProofs.has(proof);
  // A local adapter may wrap the original issued items with an explicitly pinned opaque digest.
  const original = issuedItems.get(slice.items);
  return !!original && !!expectedDigest && expectedDigest === slice.snapshotDigest &&
    original.proof === evidenceProof(slice, userId, original.digest);
}

// 别 in 分别 or 类别 is lexical. A preceding subject can instead end
// in 区, 个 or 分, as in 生产区别动, 这个别改 and 这部分别碰.
const negative = /禁止|不得|不可|不能|不要|不许|不准|(?<![分识特告类级派区个])别|(?<=区|[这那哪]个|[部成评]分)别(?=\s*(?:动|改|碰|删|提交|部署|运行|执行|发布|操作|推送))|勿|严禁|切勿|无需|不允许|不改|不做|不碰|不提交|避免|保留|\b(?:no|not|never|without|avoid|forbidden|cannot|\w+n['’]t)\b/iu;
const boundary = /必须|务必|仅|只|限于|需要|确保|保持|边界|范围|约束|先.{0,30}再|确认后|请勿|\b(?:must|only|required?|requires|scope|constraint[s]?|read[- ]only|preserve|keep|ensure|unless|before|after|always|shall|should|limit|except|boundar(?:y|ies))\b/iu;
export function protectionIndex(text: string) {
  return Math.min(...[negative, boundary].map(pattern => pattern.exec(text)?.index ?? Infinity));
}

const asciiPath = /(?<![\w@.+~/\-])\/?(?:[\w@.+~-]+\/)*[\w@+~-]+(?:\.[\w-]+)+(?![\w-])/u;
const unicodePath = /(?<![\p{L}\p{N}_@.+~/\-])(?!\p{Script=Han}+[A-Za-z_@~-][\w@+~-]*[./])\/?(?:[\p{L}\p{N}_@.+~-]+\/)*[\p{L}\p{N}_@+~-]+(?:\.[\w-]+)+(?![\p{L}\p{N}_-])/u;
// Independently delimited native filenames may have a localized extension.
const localizedPath = /(?<![\p{L}\p{N}_@.+~/\-])(?:[\p{L}\p{N}_@.+~-]+\/)*[\p{Script=Han}]+\.\p{Script=Han}+(?![\p{L}\p{N}_-])/u;
const paths = new RegExp([asciiPath, unicodePath, localizedPath].map(pattern => pattern.source).join("|"), "gu");
const numericVersion = /^v?\d+(?:\.\d+)+$/i;

function extractFileTokens(text: string): string[] {
  return (text.match(paths) ?? []).filter(token => !numericVersion.test(token));
}

export function collectMentionedFiles(value: unknown, span: NativeSpan) {
  if (typeof value === "string") {
    for (const file of extractFileTokens(value)) (span.mentionedFiles ??= new Set()).add(file);
  } else if (Array.isArray(value)) {
    for (const block of value) collectMentionedFiles(block?.text, span);
  }
}

const sectionBreak = /^\s*(?:#{1,6}(?:\s|$)|(?:-{3,}|\*{3,}|_{3,})\s*$|\x60{3,}|~{3,})/u;
const listItem = /^\s*(?:[-*•+]|\d+[.)、])\s+/u;
const quotePairs = new Map([['"', '"'], ["'", "'"], ["\x60", "\x60"], ["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"]]);
export function unquoteCredential(value: string) {
  return value.length >= 2 && quotePairs.get(value[0]) === value.at(-1) ? value.slice(1, -1) : value;
}
export const credentialQuote = new RegExp("[" + [...quotePairs.keys()].join("") + "]", "u");
export const quotedCredential = [...quotePairs].map(([open, close]) =>
  open + "(?:\\\\[\\s\\S]|" + (open === "'" ? "''|" : "") + "[^" + close + "\\\\])*" + close).join("|");
export const scalarPrefix = /^\s*(?:(?:[-*•+]|\d+[.)、])\s+)?(?:["'\x60“”‘’「」『』]|\*{1,2}|__)?$/u;
const credentialNote = /(?:[ \t]*(?:\([^()\r\n]*\)|（[^（）\r\n]*）|\[[^\[\]\r\n]*\]|【[^【】\r\n]*】|如下所示|如下|以下|下方|上方|这里)|[ \t]+(?:below|above|here|as[ \t]+follows)\b)/.source;
const credentialNotes = /(?:["'\x60“”‘’「」『』]|\*{1,2}|__)?/.source + credentialNote + "*";
const credentialDelimiter = credentialNotes + /(?:["'\x60“”‘’「」『』]|\*{1,2}|__)?[ \t]*[:：=](?:(?:\x60|\*{1,2}|__)(?=[ \t]|$))?[ \t]*/.source;
const keySuffix = /(?:[_-][a-z0-9][\w-]*)?/.source;
export const cookieHeader = new RegExp(/\b(?:set[_-]?)?cookie/.source + credentialDelimiter, "iu");
const englishKey = /\b[\w-]{0,64}?(?:(?:set[_-]?)?cookie|(?:proxy[_-]?)?authorization|(?:api|access|private|proxy|secret|signing|encryption|master)(?:[_-]|[ \t]+)?key|password|passwd|passphrase|(?:(?:auth|access|bearer)[ \t]+)?token|(?:client[ \t]+)?secret|credential|\bkey(?=s))s?/.source + keySuffix;
const chineseKey = /(?:API|访问|私有|代理|认证|授权|登录|客户端|加密|签名)?(?:密码|口令|令牌|密钥|秘钥)/.source;
// Notes are copied into the outgoing prefix, so only recognizable labels can be kept.
const credentialName = new RegExp("(?:" + englishKey + "|" + chineseKey + "|\\bkey\\b)" +
  /(?:["'\x60”’」』]|\*{1,2}|__)?/.source, "giu");
const notePart = new RegExp(credentialNote, "iyu");
const safeLabel = /^(?:(?:prod(?:uction)?|dev(?:elopment)?|staging|stage|qa|test(?:ing)?|sandbox|local|demo|uat|live|public|private|internal|external|redacted)(?:[ -]environment)?|(?:生产|开发|预发|测试|本地|线上|沙盒)(?:环境)?)$/iu;

function unsafeCredentialNote(line: string) {
  if (!/[([（【]/u.test(line)) return false;
  if (/[([（【][ \t]*(?:(?:key|token|secret|password|api[_ -]?key|密码|密钥|令牌)[ \t]*[:：=]|bearer[ \t]+\S)/iu.test(line)) return true;
  for (const name of line.matchAll(credentialName)) {
    notePart.lastIndex = name.index! + name[0].length;
    while (true) {
      const start = notePart.lastIndex;
      const part = notePart.exec(line);
      if (!part) {
        if (/^[ \t]*[([（【]/u.test(line.slice(start))) return true;
        break;
      }
      const note = part[0].trim();
      if (/^[([（【]/u.test(note) && !safeLabel.test(note.slice(1, -1).trim())) return true;
    }
  }
  return false;
}

const cliCredential = /--(?:[\w-]+[-_])?(?:password|passwd|passphrase|token|secret|apikey|key|authorization|credential|cookie)s?/.source + keySuffix + /(?:[ \t]*=[ \t]*|[ \t]+)/.source;
const beforeQuotedValue = "(?=" + credentialQuote.source + ")";
const englishValue = englishKey + credentialNotes +
  /[ \t]+(?:is|was|are|were)/.source + "(?:" + /[ \t]*[:：=][ \t]*|[ \t]+|(?=$)/.source + "|" + beforeQuotedValue + ")";
const chineseValue = chineseKey + credentialNotes + /[ \t]*(?:是|为)[ \t]*/.source;
const namedQuote = "(?:" + englishKey + "|" + chineseKey + ")" + credentialNotes + "[ \\t]*" + beforeQuotedValue;
// Plain policy nouns and sources have no literal value. Other bare values go through assignment validation.
const policyPhrase = /(?:in (?:the )?(?:logs?|settings)|from (?:the )?(?:env(?:ironment)?|vault|keychain|secret store)|(?:rotation|reset|security|expiry|expiration|storage|management|validation|naming|access)(?: (?:policy|policies|flow|rules?|settings|form|process))?|cache|form|policy|rules?|settings|requirements?|fields?|manager|handling|storage|below|above|here|as follows)[.!?]?[ \t]*$/.source;
const tokenMetric = /(?:budget|count|limit|quota|window|capacity|usage|allowance|rate|size)(?:\s+(?:is\s+)?(?:below|above|under|over|within|of|to|at|at most|at least|less than|more than|up to|[<>]=?)\s*[\d,.]+[kmg%]?)?/.source;
const tokenRate = /per\s+(?:request|call|turn|message|session|second|minute|hour|day|user|task)/.source;
const tokenPolicy = "(?:" + tokenMetric + "(?:\\s+" + tokenRate + ")?|" + tokenRate +
  "|" + /(?:预算|数量|限额|配额|容量|上限|窗口|计数)(?:\s*(?:不超过|低于|高于|小于|大于|为|在)\s*[\d,.]+[kmg%]?)?/.source + ")" + /[。.!?]?[ \t]*$/.source;
const bareKey = /\b(?:(?:api|access|private|signing|secret|master|encryption)(?:[_-]|[ \t]+)?key|password|passwd|passphrase|(?:access |auth |bearer )?token|(?:client )?secret|credential)s?\b/.source;
const chinesePolicy = /(?:(?:规则|策略|管理|重置|轮换|保护|安全|设置|缓存|有效期|过期|验证|要求|格式|文件|字段|输入框|管理器)(?:页面|页|表单|接口|流程|组件)?|页面|页|表单|接口|流程|组件)[。！？]?[ \t]*$/.source;
// Require literal evidence for bare nouns. Explicit delimiters, quotes,
// CLI flags and authorization schemes have their own matchers.
const literalEvidence = /(?=(?:bearer|basic|digest)\s+|[a-z]{20,}|(?:[\p{L}]+[ \t]+)?[^\s,;，；。]*[\d_~+\/@%*=$#-]|[^\s,;，；。]*[.!](?=\S))/u.source;
const bareValue = "(?:" + bareKey + credentialNotes + "(?!" + credentialNote + ")" +
  "(?!(?<=\\btokens?)[ \\t]+" + tokenPolicy + ")[ \\t]+(?!" + policyPhrase + ")" +
  "|" + chineseKey + credentialNotes + "(?!" + credentialNote + ")[ \\t]*(?!" + chinesePolicy + "))" +
  /(?=[\p{L}\p{N}\p{S}_~+/@!%*-]|[.](?=\S))/u.source + literalEvidence;
const bareAssignment = new RegExp("^" + bareValue, "iu");
export function ambiguousBarePath(prefix: string, value: string) {
  const match = bareAssignment.exec(prefix + value);
  return match?.[0] === prefix && /[\\/]|\.[\p{L}\p{N}_-]+[.!?]?$/u.test(value);
}
const credentialPrefix = new RegExp("(?:(?:" + englishKey + "|" + chineseKey + ")" + credentialDelimiter +
  "|" + cliCredential + "|" + englishValue + "|" + chineseValue + "|" + namedQuote + "|" + bareValue + ")", "iu");
const authSchemeHeader = new RegExp(/\b(?:proxy[_-]?)?authorization/.source + credentialDelimiter + /(?:Basic|Digest|Bearer|Token)[ \t]*$/.source, "iu");
const credentialHeader = new RegExp(credentialPrefix.source + /([|>][+\-\d]*)?[ \t]*(?:#.*)?$/.source, "iu");
export const credentialStart = "(?:" + credentialPrefix.source + /(?:(?:Bearer|Basic|Digest|Token)[ \t]+)?|\bBearer[ \t]+/.source + ")";
const scopeContinuation = /^\s*(?:(?:for|in|on|at|during|until|when|while|outside|within|under|to|from|against)\b|在|用于|针对|适用|环境|期间)/iu;
const valueStart = new RegExp(credentialStart, "giu");

function closingQuote(lines: readonly string[], start: number, opening: number) {
  const quote = quotePairs.get(lines[start][opening]);
  if (!quote) return;
  for (let i = start; i < lines.length; i++) {
    for (let j = i === start ? opening + 1 : 0; j < lines[i].length; j++) {
      if (lines[i][j] === "\\") { j++; continue; }
      if (lines[i][j] !== quote) continue;
      if (quote === "'" && lines[i][j + 1] === "'") { j++; continue; }
      return { line: i, column: j };
    }
  }
}

export const joinedCredentialSuffix = /^(?:\s*(?:[+&|$"'\x60“‘「『]|\.(?=\s+["'\x60“‘「『$]))|[^\s.,;!?，。；！？}\]]|[.](?=\S))/u;

function multilineQuote(lines: readonly string[], start: number) {
  valueStart.lastIndex = 0;
  while (valueStart.exec(lines[start])) {
    const opening = valueStart.lastIndex;
    if (!credentialQuote.test(lines[start][opening] ?? "")) continue;
    const close = closingQuote(lines, start, opening);
    if (!close) return { end: start, explicit: true };
    if (close.line === start) {
      valueStart.lastIndex = close.column + 1;
      continue;
    }
    const suffix = lines[close.line].slice(close.column + 1);
    valueStart.lastIndex = 0;
    if (joinedCredentialSuffix.test(suffix) || valueStart.test(suffix) ||
        (quotePairs.get(lines[start][opening]) !== lines[start][opening] && !/^\s*[.,;!?，。；！？]?\s*$/u.test(suffix))) return { end: start, explicit: true };
    return { end: close.line, explicit: true, masked: lines[start].slice(0, opening) + "[redacted]" + suffix };
  }
}

function credentialList(lines: readonly string[], start: number, indent: number, field: boolean) {
  const depth = lines[start].search(/\S/u);
  let end = start, ambiguous = false, allFiles = true;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (sectionBreak.test(line)) break;
    const level = line.search(/\S/u);
    if (level < indent) break;
    if (level === indent && !listItem.test(line)) {
      if (field && protectionIndex(line) === Infinity && !credentialPrefix.test(line) && !startsInstruction(line.trim())) ambiguous = true;
      break;
    }
    const value = line.replace(listItem, "").trim();
    const file = constraintPath(value) && (/[./]/u.test(value) || /^[A-Z_]+$/u.test(value));
    allFiles &&= level === depth && listItem.test(line) && file && /\.[\p{L}\p{N}_-]+$/u.test(value);
    if (level !== depth || !listItem.test(line) || !value || protectionIndex(value) !== Infinity ||
        /[:：=]/u.test(value) || file || extractFileTokens(value).length) ambiguous = true;
    end = i;
  }
  // A prose heading can introduce an explicit list of filenames instead of a YAML field.
  if (!field && allFiles) return;
  return { end, explicit: true, ambiguous: ambiguous || !field };
}

/** Use the same indentation boundary when extracting and removing protected scalar values. */
export function credentialBlock(lines: readonly string[], start: number) {
  if (unsafeCredentialNote(lines[start])) return { end: start, explicit: true, ambiguous: true };
  if (cookieHeader.test(lines[start]) && /^\s*(?:;|[\w.-]+[ \t]*=)/u.test(lines[start + 1] ?? "")) {
    return { end: start + 1, explicit: true, ambiguous: true };
  }
  const quoted = multilineQuote(lines, start);
  if (quoted) return quoted;
  const header = credentialHeader.exec(lines[start]) ?? authSchemeHeader.exec(lines[start]);
  const indent = lines[start].search(/\S/u);
  if (!header) {
    const prefix = credentialPrefix.exec(lines[start]);
    if (!prefix) return;
    const first = lines[start].slice(prefix.index + prefix[0].length);
    if (!first || credentialQuote.test(first[0])) return;
    let end = start;
    const mapping = scalarPrefix.test(lines[start].slice(0, prefix.index)) && /[:：]/u.test(prefix[0]);
    let ambiguous = !mapping || protectionIndex(first) !== Infinity;
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      if (line.search(/\S/u) <= indent) break;
      end = i;
      if (scopeContinuation.test(line) || protectionIndex(line) !== Infinity || listItem.test(line) ||
          /^\s*["']?[\p{L}\d_.-]+["']?\s*[:：=]/u.test(line)) ambiguous = true;
    }
    if (end === start) return;
    return { end, explicit: true, ambiguous, masked: lines[start].slice(0, prefix.index + prefix[0].length) + "[redacted]" };
  }
  let end = start;
  let indented = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      if (!header[1] && !indented && end > start) break;
      continue;
    }
    if (!header[1] && sectionBreak.test(line)) break;
    const depth = line.search(/\S/u);
    if (depth < indent || (indented && depth === indent)) break;
    // A credentials heading can introduce a mapping whose fields have their own redaction boundaries.
    if (!header[1] && end === start && depth > indent && /\bcredentials\s*[:：]/iu.test(header[0]) &&
        credentialPrefix.exec(line)?.index === depth) {
      let childHeader = credentialHeader.test(line);
      for (let j = i + 1; j < lines.length; j++) {
        const sibling = lines[j];
        if (!sibling.trim()) continue;
        const level = sibling.search(/\S/u);
        if (level < depth || sectionBreak.test(sibling)) break;
        if (level > depth || (childHeader && listItem.test(sibling))) continue;
        if (!childHeader && !credentialPrefix.test(sibling) && protectionIndex(sibling) === Infinity) {
          return { end: j, explicit: true, ambiguous: true };
        }
        childHeader = credentialHeader.test(sibling);
      }
      return;
    }
    if (!header[1] && end === start && credentialQuote.test(line[depth])) {
      const close = closingQuote(lines, i, depth);
      if (!close || lines[close.line].slice(close.column + 1).trim()) return { end: start, explicit: true };
      return { end: close.line, explicit: false };
    }
    if (!header[1] && depth > indent && scopeContinuation.test(line)) return { end: i, explicit: false, ambiguous: true };
    if (!header[1] && listItem.test(line)) {
      if (end === start) {
        const plural = /(?:passwords|passwds|passphrases|secrets|tokens|keys|credentials|cookies)\b/iu.test(header[0]);
        return credentialList(lines, i, indent, plural || scalarPrefix.test(lines[start].slice(0, header.index)));
      }
      return { end: i, explicit: true, ambiguous: true };
    }
    if (header[1] && depth === indent) break;
    if (!header[1] && (end > start || depth === indent) &&
        (credentialHeader.test(line) || negative.test(line) || boundary.test(line))) break;
    if (end === start) indented = depth > indent;
    end = i;
  }
  return { end, explicit: !!header[1] };
}

const actionWord = /(?:deploy|publish|refactor|migrate|merge|ship|restart|execute|release|build|run|test|push|commit|edit|delete|stop|start|change|modify|remove|update|open|read|write|use|check|copy|move|send|install|fix|create)\s/.source;
const actionVerb = new RegExp("^" + actionWord, "iu");
const embeddedAction = new RegExp("\\s(?:" + actionWord + "|(?:purge|drop|erase|rename|review|inspect|replace|upload|download|clean|restore|revert|archive|patch|validate|verify|overwrite)\\s)", "iu");
const quotedTarget = /^([\x60"']).+\1$/u;
const pathMarker = /[\\/]|\.[\p{L}\p{N}_-]+/u;
function prefixedPathCommand(text: string) {
  return !quotedTarget.test(text) && embeddedAction.test(text) && pathMarker.test(text);
}

function startsInstruction(text: string) {
  if (/^(?:谢谢|多谢|辛苦了|继续|好的?|完成|收到|是|否|备注|总结|结束|再见|没问题|thanks|done|ok|yes|no|note|notes|summary)[。.!！?？…~～]*$/iu.test(text) ||
      /^(?:请|然后|接着|继续|部署|发布|运行|修改|删除|执行|打开|检查|提交|安装|创建|发送|通知|联系|安排|提醒|告诉)/u.test(text)) return true;
  if (/^(?:please|then|now|continue|deploy|publish|release|build|run|test|push|commit|edit|delete|stop|start|next)$/iu.test(text)) return true;
  return actionVerb.test(text) || /^(?:please|then|now|continue|next)\s/iu.test(text);
}

// A command verb can also be the first word of a filename.
function verbPath(text: string) {
  return actionVerb.test(text) &&
    !/[.!?。！？]$/u.test(text) && pathMarker.test(text);
}

function constraintPath(text: string) {
  const quoted = quotedTarget.test(text);
  if (quoted) {
    text = text.slice(1, -1);
    if (!text || text !== text.trim() || text.includes("`")) return false;
  }
  // Normalize only for validation. Keep the original separators in the evidence.
  text = text.replace(/^[A-Za-z]:(?=[\\/])/u, "").replace(/\\/gu, "/");
  if (!/[\p{L}\p{N}_]/u.test(text) || /[.!?。！？]$/u.test(text) || credentialPrefix.test(text)) return false;
  if (/[{}]/u.test(text)) {
    if (/\s/u.test(text)) return false;
    // Validate each alternative before simplifying groups for the ordinary path checks.
    text = text.replace(/\{[\p{L}\p{N}_.@~-]+(?:,[\p{L}\p{N}_.@~-]+)+\}/gu, "ext");
    if (/[{}]/u.test(text) || !/(?:\/|\.[\p{L}\p{N}_-]+$)/u.test(text)) return false;
  }
  const pathLike = /(?:\/|\.[\p{L}\p{N}_-]+$)/u.test(text);
  if (!/^[\p{L}\p{N}_@.\/~*+&\[\]() -]+$/u.test(text)) return false;
  if (pathLike && (quoted || !text.includes(" "))) return true;
  if (prefixedPathCommand(text)) return false;
  if (pathLike && verbPath(text)) {
    return protectionIndex(text) === Infinity && !/\b(?:and|or|then|but|to|from|with|the|this|these|please|while|if)\b/iu.test(text);
  }
  if (!pathLike && /[*+&\[\]()\s]/u.test(text)) return false;
  return !startsInstruction(text) && protectionIndex(text) === Infinity;
}

export function ambiguousInlinePath(text: string) {
  if (sectionBreak.test(text)) return false;
  const value = text.replace(listItem, "").trim();
  if (constraintPath(value)) return false;
  if (value.startsWith("\x60")) return true;
  if (credentialPrefix.test(value) || /^\*{1,2}[^*/\\{}]+\*{1,2}$/u.test(value)) return false;
  if (verbPath(value)) return true;
  if (startsInstruction(value) || protectionIndex(value) === 0) return false;
  return /[{}\\/*]|\.[\p{L}\p{N}_-]+/u.test(value);
}

const listTargets = /(?:files?|paths?|folders?|director(?:y|ies)|resources?|items?|entries|modules?|packages?|targets?|commands?|locations?|documents?)/.source;
const listHeading = new RegExp("\\b(?:following|(?:following|these)(?:\\s+[\\w-]+){0,3}\\s+" + listTargets +
  "|(?:listed\\s+)?below|listed\\s+here)$", "iu");
const chineseListHeading = /(?:以下|下列|如下|下面)(?:这些|的|所有|各个|配置|受保护|源|几个){0,3}(?:文件夹|文件|目录|路径|资源|条目|模块|命令|项目|内容|对象|清单)?(?:列表|清单)?$/u;
const pluralTargets = /(?:\b(?:files|paths|folders|directories|resources|items|entries|modules|packages|targets|commands|locations|documents)|文件夹|文件|目录|路径|资源|条目|模块|命令|项目|对象)$/iu;
const emptyMarker = /^\s*(?:[-*•+]|\d+[.)、])\s*$/u;
function explicitPath(text: string) {
  return !/\s/u.test(text) && /[\\/\x60.]|^[A-Z][A-Z_]+$/u.test(text) && constraintPath(text);
}

function unmarkedTarget(line: string) {
  const value = line.trim();
  if (explicitPath(value)) return true;
  if (dependentClause(value) || startsInstruction(value) || protectionIndex(value) === 0) return false;
  return ambiguousInlinePath(value) || (constraintPath(value) && /[\\/\x60.]/u.test(value));
}

export function introducesList(text: string, lines: readonly string[] = [], start = 0) {
  while (start < lines.length && !lines[start].trim()) start++;
  const next = lines[start];
  const heading = text.trimEnd().replace(/(?:\*{1,3}|_{1,3})$/u, "").trimEnd().replace(/[.。]$/u, "");
  return /[:：]$/u.test(heading) || listHeading.test(heading) || chineseListHeading.test(heading) ||
    (!!next && pluralTargets.test(heading) && (listItem.test(next) || emptyMarker.test(next) || unmarkedTarget(next)));
}

const directory = /^(?:build|test|release|run|deploy|install)$/iu;
const directoryPhrase = /^(?:build|test|release|run|deploy|install) (?:cache|artifacts?|logs?|output|data|assets?|reports?|results?|fixtures?|resources?|notes?|templates?|metadata|history|archives?)$/u;
const directoryName = /^[\p{L}\p{N}_-]+(?: +[\p{L}\p{N}_-]+)*$/u;

const standaloneAction = /^(?:(?:email|e-mail|notify|tell|schedule|contact|message|remind|ping|ask|call|invite|alert|inform|forward|announce|post|send|text|report|share|reply|upload)\s|发邮件|发送|通知|告诉|安排|联系|提醒|询问|问一下|转发|邀请|致电|回复|告知|发消息|群发|汇报)/iu;
function explicitDirectory(text: string) {
  if (standaloneAction.test(text)) return false;
  return directoryPhrase.test(text) || /(?:^|\s)(?:folders?|director(?:y|ies)|目录|文件夹)(?:\s+\d+)?$/iu.test(text);
}

function listDirectory(lines: string[], index: number, indent: number, adjacentItem: boolean) {
  if (sectionBreak.test(lines[index])) return false;
  const word = lines[index].trim();
  if (!/^[\w-]+$/u.test(word) && (startsInstruction(word) || protectionIndex(word) !== Infinity ||
      /[.!?。！？:：]$/u.test(word) || credentialPrefix.test(word))) return false;
  let nextIndex = index + 1;
  while (nextIndex < lines.length && !lines[nextIndex].trim()) nextIndex++;
  const following = lines[nextIndex];
  const followedByEntry = following?.search(/\S/u) === indent &&
    (listItem.test(following) || directory.test(following.trim()) || constraintPath(following.trim()) ||
      ambiguousInlinePath(following) || (directoryName.test(following.trim()) && !startsInstruction(following.trim()) &&
        protectionIndex(following) === Infinity));
  const separated = index > 0 && !lines[index - 1].trim();
  return followedByEntry || (adjacentItem && directory.test(word)) ||
    (directoryName.test(word) && /\s/u.test(word) && (!separated || explicitDirectory(word)));
}

// Bare prohibitions govern actions. File headings such as "Never edit:"
// govern targets and can be followed by an unrelated task.
const actionListHeading = /(?:\b(?:do not|don['’]t|never|must not|avoid)|禁止|不得|不可|不要|严禁|请勿)\s*[:：]$/iu;
const listMarker = (line: string) => listItem.exec(line)?.[0].trim().replace(/^\d+/u, "");

function independentListTask(line: string, context?: { lines: string[]; index: number; previous: string }) {
  if (!listItem.test(line)) return false;
  const body = line.replace(listItem, "").trim();
  if (standaloneAction.test(body)) return false;
  if (directory.test(body) || directoryPhrase.test(body) || !startsInstruction(body) || protectionIndex(body) !== Infinity) return false;
  // Keep possible directory names in the unit. Validation rejects ambiguous commands.
  if (context && !verbPath(body)) {
    let i = context.index + 1;
    while (i < context.lines.length && !context.lines[i].trim()) i++;
    const sibling = context.lines[i];
    if (sibling && listItem.test(sibling) && sibling.search(/\S/u) === line.search(/\S/u)) return false;
  }
  // A change of bullet style can introduce a separate command after the protected list.
  if (verbPath(body)) {
    const following = context && context.lines[context.index + 1];
    const atEnd = !following?.trim() || sectionBreak.test(following);
    const priorMarker = context && listMarker(context.previous);
    return atEnd && !!priorMarker && priorMarker !== listMarker(line) && /^\p{Lu}/u.test(body);
  }
  return true;
}

const approvalPrefix = /(?:following|upon|subject\s+to|pending|contingent\s+(?:on|upon)|depending\s+on|conditional\s+on)/.source;
const approvalStart = new RegExp("^(?:only\\s+)?(?:" + approvalPrefix + "\\b|(?:subject|contingent|depending|conditional)$)", "iu");
function incompleteApproval(lines: string[]) {
  for (let i = 0; i < lines.length; i++) {
    if (!approvalStart.test(lines[i].trim())) continue;
    let end = i + 1;
    while (end < lines.length && !approvalStart.test(lines[end].trim())) end++;
    const clause = lines.slice(i, end).join(" ").trim();
    const prefix = approvalStart.exec(clause);
    if (!prefix || (i > 1 && !lines[i - 1].trim())) return true;
    const body = clause.slice(prefix[0].length).trim();
    const noun = /^(?:release|build|test|deploy|merge)\s+(?:sign[- ]?off|approval|review|results?|status|checks?|authorization)\b/iu.test(body);
    if (!/[\p{L}\p{N}]/u.test(body) || (!noun && startsInstruction(body)) ||
        /\b(?:from|by)\s+(?:the\s+)?(?:release|project|security|engineering|product)$/iu.test(body) ||
        /\b(?:the|a|an|explicit|prior|written|formal|final|from|by|of|to|on|upon|depending|subject|contingent|conditional)[.!?]?$/iu.test(body)) return true;
  }
  return false;
}

// A location or audience can introduce a new imperative as well as a qualifier.
function scopedInstruction(text: string) {
  if (/^在/u.test(text)) {
    if (/(?:之前|之后|以前|以后|期间|的时候|时|前|后)[。！？]?$/u.test(text) && !/[,，]/u.test(text)) return false;
    if (/^在(?:部署|发布|运行|安装|提交|检查|更新)(?:目录|文件夹|环境|分支|路径|范围)(?:内|中|下)?[。]?$/u.test(text)) return false;
    return /执行|部署|发布|运行|启动|重启|推送|安装|修改|删除|创建|提交|发送|通知|联系|安排|检查|更新|合并|请|\b(?:deploy|run|publish|execute)\b/iu.test(text);
  }
  if (!/^(?:for|in|on|during|with|without|at)\s/iu.test(text) && !scopeStart.test(text)) return false;
  if (/^in case\b/iu.test(text) && !/[,，]/u.test(text)) return false;
  const words = text.replace(/[.!?]$/u, "").split(/[\s,，]+/u);
  return words.some((word, i) => {
    if (!i || /[./\\]/u.test(word)) return false;
    if (/^(?:build|release|test|run|install)$/iu.test(word) &&
        /^(?:this|that|the|a|each|every|next|last|previous)$/iu.test(words[i - 1])) return false;
    if (i === 1 && /^(?:build|release|test|run|install)$/iu.test(word) &&
        /^(?:directory|folder|environment|phase|stage|files?|logs?|output|cache|data|artifacts?)$/iu.test(words[i + 1])) return false;
    return actionVerb.test(word + " ") || standaloneAction.test(word + " ");
  });
}

const destination = /^(?:到|至|往|向)/u;
function dependentClause(text: string) {
  return destination.test(text) || approvalStart.test(text) || conditionStart.test(text) || scopeStart.test(text) ||
    qualifierStart.test(text) || chineseQualifier.test(text);
}

function listCondition(line: string) {
  const text = line.trim();
  if (listItem.test(line) || explicitPath(text)) return false;
  return dependentClause(text) ||
    /^(?:仅在|只有|必须在|前提是|条件是|当且仅当|只要|倘若|若|并且|但不包括)/u.test(text);
}

export function incompleteList(lines: string[], inferred = false, heading = "") {
  const suffix = lines.findIndex((line, i) => i > 0 && listCondition(line));
  if (suffix >= 0) {
    const conditions = lines.slice(suffix);
    if (!lines[suffix - 1].trim() || conditions.some(line => !line.trim() || listItem.test(line)) ||
        incompleteClause("\n" + conditions.join("\n")) ||
        conditions.some(line => {
          const text = line.trim();
          const start = conditionStart.exec(text);
          return !!start && (!text.slice(start[0].length).trim() || startsInstruction(text.slice(start[0].length).trim())) ||
            /^(?:仅在|只有|前提是|条件是|当且仅当|只要|若|倘若|必须在)$/u.test(text);
        })) return true;
    lines = lines.slice(0, suffix);
  }
  const first = lines.find(line => line.trim());
  const actions = actionListHeading.test(heading) && first && listItem.test(first);
  const hasEntries = lines.some(item => explicitPath(item.trim()) || listItem.test(item));
  return lines.some((line, index) => {
    if (actions && line.trim() && (listMarker(line) !== listMarker(first) ||
        line.search(/\S/u) !== first.search(/\S/u))) return true;
    if (scopedInstruction(line.trim()) || emptyMarker.test(line) || ambiguousInlinePath(line) ||
        (!actions && independentListTask(line))) return true;
    const value = line.replace(listItem, "").trim();
    if (prefixedPathCommand(value) || (standaloneAction.test(value) && !explicitPath(value))) return true;
    if (listItem.test(line) && verbPath(value) && /^\p{Lu}/u.test(value) &&
        !lines[index + 1]?.trim()) return true;
    if (inferred && value && !listItem.test(line)) {
      if (!unmarkedTarget(value) && !explicitDirectory(value)) return true;
      if (/\s(?:and|or|then|please|also)\s|\.[\w-]+\s+\S/iu.test(value) || verbPath(value)) return true;
    }
    if (!value || constraintPath(value) || credentialPrefix.test(value)) return false;
    if (/\s/u.test(value) && !explicitDirectory(value) && protectionIndex(value) === Infinity &&
        hasEntries) return true;
    if (listItem.test(line)) {
      return protectionIndex(value) === Infinity &&
        (!directoryName.test(value) || /\b(?:maybe|perhaps|then|please|and|or|if|to|the)\b/iu.test(value));
    }
    if (index > 0 && !lines[index - 1].trim() && /\s/u.test(value) && !explicitDirectory(value)) return true;
    if (!listDirectory(lines, index, line.search(/\S/u), index > 0)) return false;
    return !directoryName.test(value) ||
      /\b(?:maybe|perhaps|and|or|but|if|then|please|should|could|would|except|unless|check|fix|change|remove|delete|edit|use)\b/iu.test(value);
  });
}

const chineseConjunction = /(?:^|[^\p{Script=Han}])(?:和|及)$/u;
const negativeStem = /(?:\b(?:do\s+not|never|don['’]t|must\s+not|should\s+not|cannot)|请别|(?:^|\s)别|勿|不要|禁止|不得|严禁|不准|不许|不可|不能)[。.!！]?$/iu;
const unfinishedClause = /(?:(?:^|\s)(?:after|before|when|unless|until|while|if|provided|on|in|only|or|and|except|excluding|including|without|with|to|for|during|the|must|should)|[,，、]|以及|并且|或者|或|之前|之后|除非|仅当|如果|必须|不得|禁止|不要)$/iu;
function missingObject(value: string) {
  if (/(?:^|\s)(?:touch|modify|edit|delete|remove|overwrite|change|update|publish|share|read|write|open)$/iu.test(value)) return true;
  if (!/(?:修改|删除|触碰|编辑|覆盖)$/u.test(value)) return false;
  if (/(?:已有|原有|现有|这些|那些|本次|此次|之前的|的)修改$/u.test(value)) return false;
  const prohibition = /(?:禁止|请勿|不得|不可|别|不要|严禁|不许|不能|不准)\s*(?:修改|删除|触碰|编辑|覆盖)$/u.exec(value);
  if (!prohibition) return true;
  const target = value.slice(0, prohibition.index).split(/[，,。；;：:]/u).at(-1)!.trim();
  return !/[\p{L}\p{N}]/u.test(target.replace(/(?:请|绝对|务必|千万|一定|严禁|任何情况下|暂时|先|都|也|再|切记|注意|直接|随意|\s)+$/u, ""));
}

const directoryScope = /(?:under|inside|within|outside|beyond|above|below|between|around|through|beneath|underneath|across|from|throughout)/.source;
const scopeStart = new RegExp("^" + directoryScope + "\\b", "iu");
const scopeEnd = new RegExp("(?:^|\\s)" + directoryScope + "$", "iu");
const prerequisite = /(?:if|when|unless|until|while|after|before|once|whenever|where|assuming|provided|providing|in\s+case|(?:so|as)\s+long\s+as)/.source;
const conditionStart = new RegExp("^(?:(?:only\\s+)?(?:" + prerequisite +
  "|except|on|in|with|without|during|for|excluding|including)\\b|如果|除非|仅当|只有在|当|在)", "iu");
const conditionMarker = new RegExp("\\b" + prerequisite + "\\b(?:\\s+that\\b)?", "giu");
const subjectStart = /^(?:the|a|an|our|your|my|their|all|both|every|each|any|either|neither|no|some|these|those|this|that|all\s+of)\b/iu;
const predicate = /\b(?:is|are|was|were|has|have|does|do|can|will|must|should|may|remain|become|pass|fail|succeed|approve|agree|finish|complete|confirm|accept|sign|allow|grant|return|report|match|run|exist|respond|end|start|give|provide|clear|meet|say|turn|go)(?:s|es|ed)?\b/iu;
function pendingCondition(text: string) {
  const marker = [...text.matchAll(conditionMarker)].at(-1);
  if (!marker) return false;
  const clause = text.slice(marker.index! + marker[0].length).trim();
  if (!clause.includes("\n") && /[.!?;。！？；]$/u.test(clause)) return false;
  if (!clause || /\b(?:is|are|has|have|does|do|can|will|must|should|by|at|of|not|been|be|still|all|both|every|each|any)$/iu.test(clause)) return true;
  const words = clause.split(/\s+/u);
  if (words.length === 1) return /^(?:users?|reviewers?|admins?|owners?|CI|QA|tests?|staging|it|they|we|you|he|she|I)$/iu.test(clause);
  const subject = subjectStart.test(clause);
  if (subject && words.length === 2) return true;
  // A subject can span lines and include qualifiers before its verb.
  return (subject || /\b(?:tests?|checks?|builds?|reviewers?|owners?|teams?|pipeline|suites?|manager|approval|CI|QA)$/iu.test(clause)) &&
    !predicate.test(words.slice(subject ? 2 : 1).join(" "));
}

const comparison = /(?:older|newer|larger|smaller|greater|longer|shorter|more|less|fewer|other|earlier|later|higher|lower|bigger)/.source;
const modifier = /(?:produced|built|emitted|derived|extracted|installed|affected|remaining|compiled|downloaded|uploaded|exported|imported|tracked|selected|provided|returned|referenced|managed|maintained|reported|identified|reviewed|touched|processed|matching|excluding|including|containing|named|ending|starting|created|modified|updated|changed|accessed|owned|marked|tagged|located|stored|specified|listed|generated|written|added|used|approved|belonging|having|whose|which|that|where|by|since|over|of|at|than|ago)/.source;
const qualifierStart = new RegExp("^(?:" + comparison + "|" + modifier + ")\\b", "iu");
const unfinishedQualifier = new RegExp("\\b(?:" + comparison + "(?:\\s+than)?|" +
  /(?:that|which)\s+(?:are|is|were|was|match|contain|have|end|start)|whose\s+(?:names?|sizes?|dates?)|than|matching|named|containing|by|since|of|at/.source +
  ")$", "iu");
const missingUnit = /\b(?:older|newer|larger|smaller|bigger|earlier|later)\s+than\s+\d+(?:\.\d+)?$|(?:超过|大于|小于|早于|晚于)\s*\d+$/iu;
const chineseQualifier = /^(?:超过|超出|大于|小于|多于|少于|低于|高于|不少于|不超过|不小于|不大于|早于|晚于|创建于|修改于|更新于|位于|属于|符合|满足|匹配|包含|不含|不包含|以.+(?:开头|结尾)|除了?|仅限|其中|且|并且|由|距今|最近|(?:创建|修改|更新)时间|[\d一二三四五六七八九十]+(?:天|日|周|个月|年|小时)前)/u;

const tokenQuantity = new RegExp("\\btokens?\\s+" + tokenPolicy, "iu");

function incompleteQualifier(line: string) {
  const text = line.trim();
  if (unfinishedQualifier.test(text) || (missingUnit.test(text) && !tokenQuantity.test(text))) return true;
  if (/^ago[.!]?$/iu.test(text)) return false;
  const zh = chineseQualifier.exec(text);
  if (zh && !text.slice(zh[0].length).trim() && !/(?:开头|结尾|前)$/u.test(text)) return true;
  const prefix = qualifierStart.exec(text);
  if (!prefix) return false;
  const rest = text.slice(prefix[0].length).trim();
  if (/^(?:that|which)$/iu.test(prefix[0]) && /^(?:start|end)\s+with\s+\S/iu.test(rest)) return false;
  return !rest || startsInstruction(rest.replace(/^than\s+/iu, "")) || /^(?:than\s+)?(?:please|then|now)\b/iu.test(rest);
}

function trailingAction(line: string) {
  const parts = line.split(/([,，;；、]\s*(?:\b(?:and|or)\s+)?|\b(?:and|or|then)\s+|然后|接着|之后|并且|并)/iu);
  for (let i = 2; i < parts.length; i += 2) {
    const action = parts[i].trim();
    if (!startsInstruction(action) && !standaloneAction.test(action)) continue;
    // Only a directly coordinated credential prohibition gets separate resource validation.
    if (i === 2 && credentialPrefix.test(parts[0]) && /\b(?:and|or)\s+$/iu.test(parts[1])) continue;
    return true;
  }
  return false;
}

export function incompleteClause(text: string) {
  const lines = text.trimEnd().split("\n");
  const last = lines.at(-1)!;
  if (negativeStem.test(last.trim()) || lines.some(trailingAction)) return true;
  // A second instruction on a wrapped line cannot safely be forwarded as a condition.
  if (lines.slice(1).some(line => scopedInstruction(line.trim()) || /(?:[;；。！？]\s*|[.!?]\s+)\S/u.test(line) ||
      (/^to\s+/iu.test(line.trim()) && startsInstruction(line.trim().replace(/^to\s+/iu, ""))))) return true;
  if (incompleteApproval(lines)) return true;
  for (const line of lines.slice(1)) {
    const value = line.trim();
    if (!destination.test(value)) continue;
    const target = value.slice(1).trim();
    if (!/[\p{L}\p{N}]/u.test(target) || /[,，;；]|执行|(?<!预)发布|部署|运行|删除|修改|推送|发送|然后|接着/u.test(target) ||
        startsInstruction(target) || standaloneAction.test(target)) return true;
  }
  // Unknown adjacent text after a target heading may narrow the scope.
  if (pluralTargets.test(lines[0]) && lines[1]?.trim() && !dependentClause(lines[1].trim()) &&
      !credentialPrefix.test(lines[1]) && !/^(?:the|to|and|or)\s+/iu.test(lines[1].trim())) return true;
  for (let i = 2; i < lines.length; i++) {
    if (lines[i - 1].trim() || !lines[i].trim()) continue;
    let end = i + 1;
    while (end < lines.length && lines[end].trim()) end++;
    const clause = lines.slice(i, end).join(" ").trim();
    const prefix = conditionStart.exec(clause) ?? scopeStart.exec(clause) ?? qualifierStart.exec(clause) ?? chineseQualifier.exec(clause);
    if (!prefix) continue;
    const body = clause.slice(prefix[0].length).trim();
    if ((!/[\p{L}\p{N}]/u.test(body) && !/(?:开头|结尾|前)$/u.test(prefix[0])) ||
        (qualifierStart.test(clause) ? incompleteQualifier(clause) : startsInstruction(body)) ||
        /[,，;；]\s*\S/u.test(body) || /\b(?:that|by|from|the|are|is)[.!?]?$/iu.test(body)) return true;
  }
  const scope = scopeStart.exec(last.trim());
  if (scope && !/[\p{L}\p{N}/~]/u.test(last.trim().slice(scope[0].length))) return true;
  if (/^在.+之[前后]$/u.test(last.trim())) return false;
  return !credentialPrefix.test(last) && (pendingCondition(text.trimEnd()) || incompleteQualifier(last) || unfinishedClause.test(last) || chineseConjunction.test(last) || scopeEnd.test(last) || missingObject(last) ||
    /^(?:当|在|provided\s+that|as\s+long\s+as)$/iu.test(last.trim()));
}

function independentProtection(value: string) {
  return protectionIndex(value) === 0 || /^do\s+not\s+\S/iu.test(value);
}

function endsWithPath(previous: string) {
  const target = previous.trimEnd().split(/\s+/u).at(-1)!;
  return /[\\/.]/u.test(target) && explicitPath(target);
}

function continuesClause(previous: string, next: string, unit: string) {
  const value = next.trim();
  if (listItem.test(next)) return false;
  // An adjacent action completes the prohibition. Leave an ambiguous
  // continuation detached so incompleteClause rejects the dangling stem.
  if (negativeStem.test(previous.trim())) {
    return actionVerb.test(value + " ") || /^(?:提交|修改|删除|执行|运行|安装|部署|发布|推送|打开|检查|创建|发送|覆盖|改|动|碰)/u.test(value);
  }
  if (chineseConjunction.test(previous)) return constraintPath(value) && !startsInstruction(value);
  if (dependentClause(value)) return true;
  if (startsInstruction(value) || standaloneAction.test(value)) return false;
  if (credentialPrefix.test(value)) return false;
  const pending = pendingCondition(unit.trimEnd());
  if (incompleteApproval(unit.split("\n")) && !independentProtection(value)) return true;
  if (pending && /^required\s+[\w-]+/iu.test(value)) return true;
  if (independentProtection(value) || credentialPrefix.test(previous)) return false;
  return pending || incompleteClause(previous) || /^(?:the|to|and|or)\s+/iu.test(value);
}

function uncertainContinuation(previous: string, next: string) {
  const value = next.trim();
  if (listItem.test(next) || independentProtection(value) || credentialPrefix.test(value) ||
      credentialPrefix.test(previous) || /-----BEGIN [\w ]*PRIVATE KEY-----/u.test(previous)) return false;
  // Short environment names can resemble a filename or an imperative.
  if (/^(?:test|build|release|deploy)\s+(?:environment|approval|sign[- ]?off|authorization|clearance)\b/iu.test(value)) return true;
  if (negative.test(previous) && !endsWithPath(previous) && /[\\/]/u.test(value) && explicitPath(value)) return false;
  return !startsInstruction(value) && !standaloneAction.test(value);
}

const bracketPairs = new Map([["(", ")"], ["（", "）"], ["[", "]"], ["【", "】"]]);
const abbreviation = /^(?:(?:[a-z]\.){2,}|(?:etc|vs|dr|mr|ms|mrs|prof|sr|jr|st|fig|no)\.)$/iu;

function protectedSentences(line: string, keepTogether: boolean) {
  const sentences: string[] = [];
  let conditionalChain = false, detachedCondition = false;
  function append(part: string, semicolon: boolean) {
    if (part) {
      if (conditionalChain && protectionIndex(part) !== Infinity) detachedCondition = true;
      sentences.push(part);
    }
    conditionalChain = semicolon && (conditionalChain || conditionLead(part.replace(listItem, "").trim()));
  }
  const markerEnd = /^\d+\.\s+/u.exec(line)?.[0].length ?? 0;
  const brackets: string[] = [];
  let start = 0, wordStart = markerEnd, closing: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\") { i++; continue; }
    if (c === "'" && /[a-z0-9]/iu.test(line[i - 1] ?? "") &&
        (!closing || /[a-z0-9]/iu.test(line[i + 1] ?? ""))) continue;
    if (closing) {
      if (c === closing) closing = undefined;
      continue;
    }
    closing = quotePairs.get(c);
    if (closing) continue;
    const close = bracketPairs.get(c);
    if (close) brackets.push(close);
    else if (c === brackets.at(-1)) brackets.pop();
    if (brackets.length || keepTogether || i < markerEnd) continue;
    if (/\s/u.test(c)) {
      const abbreviated = line[i - 1] === "." && abbreviation.test(line.slice(wordStart, i));
      wordStart = i + 1;
      if (abbreviated) {
        const tail = line.slice(i).trimStart();
        // A title or example usually continues the clause. A new command ends it.
        if (protectionIndex(tail) !== 0 && !(/^\p{Lu}/u.test(tail) &&
            (startsInstruction(tail) || standaloneAction.test(tail)))) continue;
      }
    }
    if ("。！？；;".includes(c) || (i && ".!?".includes(line[i - 1]) && /\s/u.test(c))) {
      append(line.slice(start, i).trim(), c === ";" || c === "；");
      wordStart = start = i + 1;
    }
  }
  append(line.slice(start).trim(), false);
  return { sentences, detachedCondition, unclosed: !!closing || brackets.length > 0 };
}

// A closer must use the opener's character, at least its width, and no info string.
export function markdownFenceLines(lines: readonly string[]) {
  const fenced = new Set<number>();
  let indented = false;
  let listParent: number | undefined;
  let scalarEnd = -1;
  const containers: number[] = [];
  let open: { marker: string; index: number; width: number; outerDepth: number; innerDepth: number } | undefined;
  function stripQuotes(text: string, limit = Infinity) {
    let depth = 0;
    while (depth < limit) {
      const prefix = /^ {0,3}>[ \t]?/u.exec(text);
      if (!prefix) break;
      depth++;
      text = text.slice(prefix[0].length);
    }
    return { text, depth };
  }
  for (const [index, raw] of lines.entries()) {
    // Strip containers for marker detection only. Coverage still uses original offsets.
    const { text: line, depth: outerDepth } = stripQuotes(raw, open?.outerDepth);
    // A list consumes the marker and its padding before the fence's 0–3 spaces.
    let width = open?.width ?? 0;
    if (!open) {
      if (!line.trim()) continue;
      const indent = line.search(/\S/u);
      if (listParent !== undefined && indent <= listParent) listParent = undefined;
      while (containers.length && containers.at(-1)! > indent) containers.pop();
      const item = listItem.exec(line);
      const nested = listParent !== undefined && !!item;
      width = containers.at(-1) ?? 0;
      indented = index > scalarEnd && (indented || index === 0 || !lines[index - 1].trim()) &&
        /^(?: {4}| {0,3}\t)/u.test(line.slice(width)) && !nested;
      if (indented) {
        fenced.add(index);
        continue;
      }
      if (item && index > scalarEnd) {
        width = item[0].length;
        containers.push(width);
      }
      // A blank line inside a credential scalar must not truncate its redaction boundary.
      if (index > scalarEnd && credentialPrefix.test(line)) scalarEnd = credentialBlock(lines, index)?.end ?? index;
      if (listItem.test(line) || listConditionHeader(line) ||
          (protectionIndex(line) !== Infinity && introducesList(line))) listParent ??= indent;
    }
    const { text: content, depth: innerDepth } = stripQuotes(line.slice(width));
    const marker = /^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)\r?$/u.exec(content);
    if (open) {
      fenced.add(index);
      if (outerDepth === open.outerDepth && innerDepth === open.innerDepth && line.search(/\S/u) >= width && marker?.[1].startsWith(open.marker) && /^[ \t]*$/u.test(marker[2])) open = undefined;
    } else if (marker && !(marker[1][0] === "\x60" && marker[2].includes("\x60"))) {
      open = { marker: marker[1], index, width, outerDepth, innerDepth };
      fenced.add(index);
    }
  }
  return { fenced, unclosedAt: open?.index };
}

const preambleLead = new RegExp("^(?:only\\s+)?(?:" + prerequisite + "|except)\\b|^(?:如果|只要|只有|除非|当|待|若|仅当)", "iu");

// A linked action is part of the antecedent only under an explicit condition.
const clauseJoin = /(?:[,，;；]\s*(?:(?:and\s+)?then|然后|接着)?|\s+and\s+then)$/iu;
const conditionLead = (line: string) => preambleLead.test(line) || approvalStart.test(line);

function preambleInstruction(line: string) {
  if (/^(?:release manager\b|发布经理)/iu.test(line)) return false;
  return startsInstruction(line) || standaloneAction.test(line);
}

// Normalize only for scope checks. Forward the original Markdown verbatim.
function conditionText(line: string) {
  const body = line.trim().replace(/^#{1,6}[ \t]+/u, "").replace(/[ \t]+#+$/u, "")
    .replace(/^(\*\*|__|\*|_)(.+)\1([:：,，]?)$/u, "$2$3").trim();
  return conditionLead(body) ? body : line.trim();
}

function listConditionHeader(line: string) {
  const body = conditionText(line.replace(listItem, ""));
  if (!listItem.test(line) && /[。！？；;.!?]$/u.test(body)) return "";
  return conditionLead(body) ? body : "";
}

// A plain heading can introduce a flush-left list. A marked parent requires indentation.
function governsItem(parentIndent: number, marked: boolean, child: string, indent: number) {
  return indent > parentIndent || (indent === parentIndent && !marked && listItem.test(child));
}

// A conditional parent introduces a directive, not a list of target filenames.
export function constraintBody(text: string) {
  const lines = text.split(/\r?\n/u);
  const header = conditionText(lines[0]);
  // An open condition across a blank line is not a file-list heading.
  if (conditionLead(header) && /[:：]$/u.test(header) && !lines[1]?.trim() && !unsafePreamble(lines[0])) {
    const directive = lines.slice(1).join("\n").trimStart();
    if (protectionIndex(directive.split("\n", 1)[0]) !== Infinity) return directive;
  }
  // Validate the final directive separately from the already checked action chain.
  if (conditionLead(header) && clauseJoin.test(header)) {
    const end = lines.findIndex((line, i) => i > 0 && protectionIndex(line) !== Infinity);
    if (end > 1 && !unsafePreamble(lines.slice(0, end).join("\n"))) return lines.slice(end).join("\n");
  }
  let i = 0;
  while (i + 1 < lines.length && listConditionHeader(lines[i]) &&
      governsItem(lines[i].search(/\S/u), listItem.test(lines[i]), lines[i + 1], lines[i + 1].search(/\S/u))) i++;
  return i && protectionIndex(lines[i]) !== Infinity ? lines.slice(i).join("\n").trimStart() : text;
}

function wrappedPreambles(lines: string[]) {
  const prefixes = new Map<number, number>();
  const ancestors = new Map<number, string>();
  const parents: { indent: number; width: number; index: number; condition: string }[] = [];
  const headers = new Set<number>();
  const uncertainSteps = new Set<number>();
  let prose: { indent: number; hasStep: boolean } | undefined;
  let ambiguous = false;
  // Keep sibling tasks out of the scope chain, even when they share a conditional parent.
  for (const [index, line] of lines.entries()) {
    const indent = line.search(/\S/u);
    if (indent < 0) {
      if (prose?.hasStep) prose = undefined;
      continue;
    }
    const marker = listItem.exec(line)?.[0];
    const condition = listConditionHeader(line);
    // An unmatched emphasis marker must not hide an apparent prerequisite.
    if (!condition) {
      const malformed = /^(?:#{1,6}\s+)?[*_]+(.+)$/u.exec(line.replace(listItem, "").trim());
      if (malformed && conditionLead(malformed[1].trim())) ambiguous = true;
    }
    // A period ends a step, not the condition governing the paragraph.
    // Beyond the first step we cannot safely detach prerequisites or branches.
    if (marker || sectionBreak.test(line) || (prose && indent < prose.indent)) prose = undefined;
    if (prose) {
      if (prose.hasStep && protectionIndex(line) !== Infinity) uncertainSteps.add(index);
      prose.hasStep = true;
    }
    if (!marker && /[:：]$/u.test(condition)) prose = { indent, hasStep: false };
    while (parents.length) {
      const parent = parents.at(-1)!;
      if (governsItem(parent.indent, parent.width > parent.indent, line, indent)) break;
      parents.pop();
    }
    // Resolve adjacent plain-text chains below so their intermediate actions are not skipped.
    const wrapped = !marker && parents.length === 1 && parents[0].width === parents[0].indent &&
      clauseJoin.test(lines[index - 1].trim());
    if (parents.length && !wrapped && protectionIndex(line) !== Infinity) {
      const context = parents.filter(parent => parent.condition);
      if (context.length) {
        for (const parent of context) {
          headers.add(parent.index);
          if (unsafePreamble(parent.condition)) ambiguous = true;
        }
        if (indent < parents.at(-1)!.width || /^\s*\t/u.test(line) ||
            parents.slice(parents.indexOf(context[0])).some(parent => !parent.condition)) ambiguous = true;
        ancestors.set(index, context.map(parent => lines[parent.index]).join("\n") + "\n" + line.slice(0, indent));
      }
    }
    if (marker || (condition && (/[:：,，]$/u.test(condition) || listItem.test(lines[index + 1] ?? "")))) {
      // Keep the marker width for validating nesting, including numbered parents.
      parents.push({ indent, width: marker?.length ?? indent, index, condition });
    }
  }
  for (let end = lines.length - 1; end > 0; end--) {
    if (uncertainSteps.has(end) || ancestors.has(end) || headers.has(end) || protectionIndex(lines[end]) === Infinity) continue;
    let start = end;
    while (start > 0) {
      const previous = conditionText(lines[start - 1]);
      if (!previous) {
        // Only an explicitly open condition may span a paragraph boundary.
        let header = start - 2;
        while (header >= 0 && !lines[header].trim()) header--;
        const value = conditionText(lines[header] ?? "");
        if (value && conditionLead(value) && /[:：]$/u.test(value)) start = header;
        break;
      }
      const lead = conditionLead(previous);
      if (sectionBreak.test(previous) || listItem.test(previous) ||
          /[。！？.!?]$/u.test(previous) || (!lead && /[：:]$/u.test(previous)) || credentialPrefix.test(previous)) break;
      if (!lead && protectionIndex(previous) !== Infinity) break;
      if (!lead && !clauseJoin.test(previous) && (preambleInstruction(previous) || explicitPath(previous))) {
        const prior = lines[start - 2]?.trim();
        // Walk back through a preceding connector even when this step is incomplete.
        // Validation rejects the broken chain instead of emitting the final rule alone.
        if (!prior || !clauseJoin.test(prior)) break;
      }
      start--;
      if (lead) break;
    }
    // "required tests" can be the subject of a wrapped condition on the preceding rule.
    if (start > 0 && /^required\s+/iu.test(lines[end].trim()) &&
        pendingCondition(lines.slice(start, end).join("\n"))) continue;
    // Proximity alone does not make a previous task a prerequisite.
    const first = conditionText(lines[start]);
    if (start < end && (conditionLead(first) || /[,，]$/u.test(first))) {
      if (/[:：]$/u.test(first) && lines.slice(start + 1, end).some(line => line.trim())) ambiguous = true;
      prefixes.set(start, end);
      end = start;
    }
  }
  for (const step of uncertainSteps) headers.add(step);
  return { prefixes, ancestors, headers, uncertainSteps, ambiguous: ambiguous || uncertainSteps.size > 0 };
}

// A conditional occurrence cannot cover an unconditional historical directive.
export function scopedConstraintLines(lines: string[]) {
  const { prefixes, ancestors, uncertainSteps } = wrappedPreambles(lines);
  return new Set([...prefixes.values(), ...ancestors.keys(), ...uncertainSteps]);
}

// Check after the entire match so an already identical multiline rule still counts.
export function hasTrailingQualification(suffix: string) {
  const next = /^[ \t]*[。！？；;.!?]?[ \t]*\r?\n\s*([^\r\n]+)/u.exec(suffix)?.[1];
  if (!next) return false;
  const clause = next.replace(listItem, "").trim();
  return conditionLead(clause) || dependentClause(clause);
}

function unsafePreamble(prefix: string) {
  prefix = prefix.replace(/^[^\n]+/u, conditionText);
  const [head, ...steps] = prefix.trim().split("\n").map(line => line.trim());
  if (steps.length && conditionLead(head) && clauseJoin.test(head)) {
    if (unsafePreamble(head.replace(clauseJoin, ""))) return true;
    return steps.some(step => {
      const action = step.replace(clauseJoin, "").trimEnd();
      return !clauseJoin.test(step) || !action || /[。！？]|[.!?]\s|[.!?]$/u.test(action) ||
        credentialPrefix.test(action) || protectionIndex(action) !== Infinity || incompleteClause(action);
    });
  }
  const body = prefix.trim().replace(/[,，:：;；]$/u, "").trimEnd();
  const lead = preambleLead.exec(body);
  const condition = lead && body.slice(lead[0].length).trim().replace(/^that\b\s*/iu, "");
  return !body || (condition !== null && (!condition || preambleInstruction(condition) || /^(?:发布经理|负责人|用户|管理员|审批人)$/u.test(condition))) ||
    incompleteClause(body) || body.split("\n").some(line => preambleInstruction(line.trim()));
}

function parseSessionClues(message: string) {
  const constraints: string[] = [];
  const lines = message.split(/\r?\n/);
  const { fenced, unclosedAt } = markdownFenceLines(lines);
  let incomplete = unclosedAt !== undefined && lines.slice(unclosedAt).some(line => protectionIndex(line) !== Infinity);
  // Retain a section boundary for lookahead from a preceding, possibly unfinished rule.
  for (const index of fenced) lines[index] = "~~~";
  const { prefixes: preambles, ancestors, headers, ambiguous } = wrappedPreambles(lines);
  incomplete ||= ambiguous;
  for (let i = 0; i < lines.length; i++) {
    if (fenced.has(i) || headers.has(i)) continue;
    const end = preambles.get(i);
    const prefix = end === undefined ? "" : lines.slice(i, end).join("\n").trimStart();
    if (end !== undefined) {
      if (unsafePreamble(prefix)) incomplete = true;
      i = end;
    }
    const ancestor = ancestors.get(i) ?? "";
    // Keep cookie fields and possible concatenation operators in the same redaction unit.
    const hasCredential = credentialPrefix.test(lines[i]);
    const quotedJoin = hasCredential && /["'\x60”’」』]\s*\.\s+\S/u.test(lines[i]);
    const splitQuery = /\/[^\s?#]*\?[ \t]+\S+[ \t]*=/u.test(lines[i]);
    const { sentences, unclosed, detachedCondition } = protectedSentences(lines[i].trim(),
      cookieHeader.test(lines[i]) || splitQuery || quotedJoin || (hasCredential && /[“‘「『]/u.test(lines[i])));
    // Splitting a compound instruction would detach later directives from
    // their prerequisite. Do not forward a shortened or unconditional rule.
    if (detachedCondition || ((prefix || ancestor) && sentences.slice(1).some(part => protectionIndex(part) !== Infinity))) {
      incomplete = true;
      continue;
    }
    for (const [index, sentence] of sentences.entries()) {
      const heading = sentence.replace(/^\s*_{1,3}/u, "");
      if (protectionIndex(heading) === Infinity) continue;
      const indent = lines[i].slice(0, lines[i].search(/\S/u));
      let unit = index === 0 && prefix ? prefix + "\n" + indent + sentence.trim() : sentence.trim();
      if (index === sentences.length - 1) {
        if (unclosed && (multilineQuote(lines, i)?.end ?? i) <= i) incomplete = true;
        const introduced = introducesList(unit, lines, i + 1);
        const inferredList = introduced && !introducesList(unit);
        const headingIndex = i;
        let listSuffix = false, markedList = false;
        const baseIndent = lines[i].search(/\S/u);
        const parentItem = listItem.test(lines[i]);
        while (i + 1 < lines.length) {
          const block = credentialBlock(lines, i);
          if (block && block.end > i) {
            unit += "\n" + lines.slice(i + 1, block.end + 1).join("\n");
            i = block.end;
            if (!block.explicit) {
              let following = i + 1;
              while (following < lines.length && !lines[following].trim()) following++;
              const next = lines[following] ?? "";
              if (negative.test(next) || boundary.test(next)) break;
            }
            continue;
          }
          let start = i + 1;
          while (start < lines.length && !lines[start].trim()) start++;
          const next = lines[start];
          if (!next?.trim() || preambles.has(start)) break;
          const previous = lines[i].trimEnd();
          const terminated = /[。！？；;.!?]$/u.test(previous);
          if (sectionBreak.test(next)) {
            // A fence can contain the entire scope of an unfinished rule.
            const populatedList = introduced && i > headingIndex && !listSuffix;
            if (/^\s*(?:\x60{3,}|~{3,})/u.test(next) && !populatedList &&
                (!terminated || introduced || incompleteClause(unit))) incomplete = true;
            break;
          }
          if (!introduced && !terminated && !block && endsWithPath(previous) && !credentialPrefix.test(previous) &&
              explicitPath(next.trim()) && !startsInstruction(next.trim()) && protectionIndex(next.trim()) === Infinity) {
            unit += "\n".repeat(start - i) + next.trimEnd();
            i = start;
            continue;
          }
          if (!introduced && listItem.test(next)) {
            const body = next.replace(listItem, "").trim();
            // A bullet may scope the preceding action even without a list heading.
            if (dependentClause(body) || (!terminated && uncertainContinuation(previous, body))) incomplete = true;
            break;
          }
          if (scopedInstruction(next.trim())) {
            // Mixed clauses and unfinished scopes must be rejected instead of shortened.
            if ((!terminated && /[,，]/u.test(next)) || incompleteClause(unit) || (introduced && i === headingIndex)) {
              unit += "\n".repeat(start - i) + next.trimEnd();
            }
            break;
          }
          if (introduced && (emptyMarker.test(next) || (!actionListHeading.test(heading) &&
              independentListTask(next, { lines, index: start, previous: lines[i] })))) {
            // An empty item or a command in place of the first target leaves the scope unresolved.
            if (emptyMarker.test(next) || i === headingIndex) unit += "\n".repeat(start - i) + next.trimEnd();
            break;
          }
          const indent = next.search(/\S/u);
          const dependent = dependentClause(next.trim()) ||
            (chineseConjunction.test(lines[i].trimEnd()) && constraintPath(next.trim()));
          const candidate = next.trim();
          if (introduced && !listItem.test(next) && prefixedPathCommand(candidate) &&
              !startsInstruction(candidate) && !listCondition(next)) {
            const prefix = candidate.split(embeddedAction, 1)[0];
            if (i === headingIndex || start === i + 1 || indent > baseIndent || !/^[\p{L} -]+$/u.test(prefix) ||
                /\b(?:and|or|if|unless|but|except)\b/iu.test(next)) incomplete = true;
            // A standalone suggestion is a new task, not a persistent "should" rule.
            const suggestion = /^we should\s+(.+)$/iu.exec(candidate);
            if (suggestion && actionVerb.test(suggestion[1]) && protectionIndex(suggestion[1]) === Infinity &&
                !/[,;]|\b(?:if|unless|and|or)\b/iu.test(suggestion[1])) i = start;
            break;
          }
          // A separate command cannot supply a missing list or extend a populated one.
          if (introduced && indent <= baseIndent && (i === headingIndex || start > i + 1) &&
              verbPath(next.trim()) && !ambiguousInlinePath(next)) {
            if (i === headingIndex) incomplete = true;
            break;
          }
          if (start > i + 1) {
            const coordinated = /^(?:and|or)\b/iu.test(next.trim());
            const endsList = introduced && !listItem.test(next) && !listCondition(next) && !ambiguousInlinePath(next) &&
              ((!constraintPath(next.trim()) && !listDirectory(lines, start, indent, false)) ||
                (markedList && indent <= baseIndent && !(/[\\/\x60.]|^[A-Z_]+$/u.test(next.trim()) && constraintPath(next.trim()))));
            if (coordinated || endsList || (!introduced && !dependent)) {
              if (!terminated && !block && (coordinated || listCondition(next) || uncertainContinuation(previous, next))) incomplete = true;
              break;
            }
          }
          if (introduced && listItem.test(next)) markedList = true;
          if (introduced && i > headingIndex && listCondition(next)) {
            listSuffix = true;
          } else if (listSuffix && listItem.test(next)) {
            // Include the ambiguous boundary for validation instead of silently losing a protected entry.
            unit += "\n" + next.trimEnd();
            break;
          } else if (!introduced || listSuffix) {
            if (!dependent && terminated) break;
            if (!continuesClause(previous, next, unit)) {
              // Keep an unclassified adjacent qualifier as evidence, but never dispatch a shortened rule.
              if (start === i + 1 && !block && uncertainContinuation(previous, next)) {
                unit += "\n" + next.trimEnd();
                incomplete = true;
              }
              break;
            }
          } else if (indent <= baseIndent) {
            if ((parentItem || indent < baseIndent) && !(inferredList && (listItem.test(next) || unmarkedTarget(next)))) break;
            if (!listItem.test(next) && !constraintPath(next.trim()) && !ambiguousInlinePath(next) &&
                !listDirectory(lines, start, indent, i > headingIndex && start === i + 1)) break;
          }
          if ((credentialQuote.test(next) || /[(（\[【]/u.test(next)) && protectedSentences(next, true).unclosed &&
              (multilineQuote(lines, start)?.end ?? start) <= start) incomplete = true;
          unit += "\n".repeat(start - i) + next.trimEnd();
          i = start;
        }
      }
      constraints.push(ancestor + unit);
    }
  }
  const mentionedFiles = [...new Set(extractFileTokens(message))];
  return { constraints, mentionedFiles, incomplete };
}

export function extractSessionClues(message: string) {
  const { constraints, mentionedFiles } = parseSessionClues(message);
  return { constraints, mentionedFiles };
}

export function emptyFacts() {
  return {
    turns: 0, tokens: null as number | null, activity: null as number | null, lastHuman: null as string | null,
    cues: new Set<string>(), touched: new Set<string>(), mentioned: new Set<string>(), prs: new Set<string>(),
    items: new Map<string, number>(),
  };
}

export type Facts = ReturnType<typeof emptyFacts> & { incompleteProtection?: true; automaticTurns?: number };

function add(facts: Facts, kind: Item["kind"], text: string) {
  for (const cue of extractSessionCues(text)) facts.cues.add(cue);
  const key = kind + ":" + text;
  // Repeated constraints belong at their latest occurrence, including within the same turn.
  if (kind === "constraint" || kind === "negation") facts.items.delete(key);
  facts.items.set(key, facts.turns);
}

export function foldHumanMessage(facts: Facts, text: string) {
  const clues = parseSessionClues(text);
  if (clues.incomplete) facts.incompleteProtection = true;
  for (const constraint of clues.constraints) add(facts, negative.test(constraint.replace(/^_{1,3}/u, "")) ? "negation" : "constraint", constraint);
  for (const file of clues.mentionedFiles) facts.mentioned.add(file);
  facts.lastHuman = filterHumanMessage(text);
  if (facts.lastHuman && !clues.constraints.length) add(facts, "human_message", facts.lastHuman);
}

export function foldPullRequests(facts: Facts, urls: ReadonlySet<string>) {
  for (const url of urls) {
    facts.prs.add(url);
    add(facts, "tool_fact", url);
  }
}

export function foldSpan(facts: Facts, span: NativeSpan) {
  if (span.automatic) facts.automaticTurns = (facts.automaticTurns ?? 0) + 1;
  if (span.human) {
    facts.turns++;
    if (span.humanMessage) foldHumanMessage(facts, span.humanMessage);
  }
  for (const file of span.mentionedFiles ?? []) facts.mentioned.add(file);
  for (const file of [...span.editedFiles, ...span.shellFiles]) {
    facts.touched.add(file);
    add(facts, "touched_file", file);
  }
  foldPullRequests(facts, span.pullRequests);
  if (span.contextTokens !== undefined && Number.isSafeInteger(span.contextTokens) && span.contextTokens >= 0) facts.tokens = span.contextTokens;
  if (hasSpanActivity(span)) facts.activity = Math.max(facts.activity ?? -Infinity, span.lastModelAt ?? span.startedAt);
}

export function protectedText(key: string) {
  return key.startsWith("constraint:") || key.startsWith("negation:") ? key.slice(key.indexOf(":") + 1) : null;
}

export function selectEvidence(facts: Facts, hint: RetrievalHintFrom03, incomplete: boolean) {
  incomplete ||= !!facts.incompleteProtection;
  const query = [...hint.mentionedPaths ?? [], ...hint.queryKeywords ?? [], ...hint.queryText?.split(/\s+/) ?? []]
    .filter(Boolean).map(s => s.toLowerCase());
  const cues = extractSessionCues(query.join(" "));
  const all = [...facts.items].map(([key, turnIndex], order) => {
    const split = key.indexOf(":");
    const kind = key.slice(0, split) as Item["kind"];
    const text = key.slice(split + 1);
    const rank = query.filter(q => text.toLowerCase().includes(q)).length +
      extractSessionCues(text).filter(c => cues.includes(c)).length;
    return { kind, text, turnIndex, rank, order, protected: protectedText(key) !== null };
  });
  all.sort((a, b) => Number(b.protected) - Number(a.protected) || b.rank - a.rank || b.turnIndex - a.turnIndex);
  const selected: typeof all = [];
  let estimatedTokens = 0, protectedItemsOmitted = incomplete;
  const limit = hint.maxEvidenceTokens ?? 1500;
  for (const item of all) {
    const cost = Math.ceil(Buffer.byteLength(item.text) / 3);
    if (estimatedTokens + cost <= limit) {
      estimatedTokens += cost;
      selected.push(item);
    } else if (item.protected) protectedItemsOmitted = true;
  }
  // Rank determines inclusion. Restore source order for protected text without reordering search hits.
  selected.sort((a, b) => a.protected && b.protected ? a.order - b.order : Number(b.protected) - Number(a.protected));
  const items: Item[] = selected.map(({ text, kind, turnIndex, protected: guarded }) => {
    const hash = sha256(text);
    return { text, kind, turnIndex, itemId: kind + ":" + hash, sha256: hash, protected: guarded,
      ...(kind === "touched_file" ? { sourcePath: text } : {}) };
  });
  const omittedCount = all.length - items.length;
  return { items, estimatedTokens, protectedItemsOmitted, omittedCount, truncated: incomplete || omittedCount > 0 };
}

const concepts = [
  ["refund", /refund|退款|退钱|退回|原路返还|退费/i],
  ["avatar", /avatar|profile picture|头像/i],
  ["password_reset", /password[-_ ]?reset|reset (?:the )?password|密码重置|重置密码|找回密码/i],
  ["slow_query", /slow_query|slow quer(?:y|ies)|慢查询|慢查|查询慢|慢\s*sql/i],
  ["index", /索引|\bindex(?:es)?\b/i],
  ["rollout", /灰度|canary|rollout/i],
  ["north", /北区|北部|\bnorth\b/i],
  ["login", /登录|登陆|log[-_ ]?in|sign[-_ ]?in/i],
] as const;

export function extractSessionCues(text: string): string[] {
  return concepts.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}
