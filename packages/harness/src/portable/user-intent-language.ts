// Only the user's own wording can describe an action. Content under discussion
// (including pasted code and quoted instructions) is never authority.
export function instructions(text: string): string {
  return text.replace(/(?:```[\s\S]*?(?:```|$)|`[^`]*(?:`|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|(?<!\w)'[^']*(?:'|$)|^>.*$)/gm, "\uFFFC");
}

// Recognising a verb is useful for classification. To match an actual grant,
// the entire instruction must describe one action on the named object. Leave
// composite requests, exceptions, quoted material and unknown wording on hold.
function command(text: string) {
  return text.trim().replace(/[.!。！]$/, "").trimEnd();
}

export function directsWrite(text: string, target: string) {
  const line = command(text);
  if (!line.endsWith(target)) return false;
  const prefix = line.slice(0, -target.length);
  return /^(?:请|确认|现在|直接)?(?:按已确认版本)?只?(?:修改|改|更新|修复|实现|写入|新增)\s*$/.test(prefix)
    || /^(?:please\s+)?(?:only\s+)?(?:edit|modify|change|implement|fix|write|update)\s+$/i.test(prefix);
}

export function directsSend(text: string, recipient: string, channel: string) {
  const line = command(text).replace(/(?:[，,]?\s*(?:只?发)?[一1]次|\s+once)$/i, "");
  const address = recipient + "的" + channel;
  if (line.endsWith(address)) {
    const prefix = line.slice(0, -address.length).trimEnd();
    return /^(?:我(?:已)?看过了?[，,]\s*)?(?:请|确认|同意|直接|现在)?(?:把(?:这(?:一)?版|原稿)(?:原文)?)?发(?:送)?(?:这(?:一)?版(?:原文)?|原稿|v[\d.]+)?(?:给|到)$/.test(prefix);
  }
  const destination = channel + " to " + recipient;
  return line.endsWith(destination) &&
    /^(?:please\s+)?(?:send|forward)\s+(?:(?:v[\d.]+|this version)\s+(?:by|via)\s+)?$/i.test(line.slice(0, -destination.length));
}

// Chinese ordinals and common token ceilings. Unsupported or imprecise numbers
// stay unknown instead of quietly rounding or taking the last few digits.
export function quantity(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[,，]/g, "");
  if (/^\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  const digits = "零一二三四五六七八九";
  const units = new Map([["十", 10], ["百", 100], ["千", 1000], ["万", 10000]]);
  let total = 0, digit: number | undefined, last = Infinity;
  for (const c of value.replaceAll("两", "二")) {
    const unit = units.get(c);
    if (unit) {
      if (unit >= last || (!digit && !(total === 0 && unit === 10))) return;
      total += (digit ?? 1) * unit;
      last = unit;
      digit = undefined;
    } else {
      if (digit || !digits.includes(c)) return;
      digit = digits.indexOf(c);
    }
  }
  if (digit && last > 10 && total && !value.includes("零")) return;
  return total + (digit ?? 0);
}

const amount = /(?:\d{1,3}(?:[,，]\d{3})+|\d+|[零一二两三四五六七八九十百千万]+)/;
const tokenAmount = new RegExp("(?<![0-9.+-])(?<!\\d[,，])(" + amount.source + ")\\s*(?:tokens?\\b|个?令牌)", "gi");
const budgetAmount = new RegExp("(?:预算|限额|总额|改成|沿用|budget|limit)[^\\d零一二两三四五六七八九十百千万\\s，。+.-]{0,5}\\s*(" + amount.source + ")(?![\\d零一二两三四五六七八九十百千万句条页份]|[.，,]\\d)", "i");

export function readCeiling(text: string, scopedToTokens: boolean, unitQuestion?: string) {
  const values = [...text.matchAll(tokenAmount)].map(m => quantity(m[1]));
  if (values.length) {
    const tokens = values[0];
    return { tokens, unclear: tokens === undefined || values.some(v => v !== tokens) };
  }
  if (unitQuestion && /^(?:单位(?:是|用)?\s*)?(?:tokens?|令牌)[.。]?$/i.test(text)) {
    const prior = budgetAmount.exec(unitQuestion);
    const tokens = prior ? quantity(prior[1]) : undefined;
    return { tokens, unclear: tokens === undefined };
  }
  const implicit = budgetAmount.exec(text);
  if (implicit && (/预算|限额|总额|budget|limit/i.test(text) || scopedToTokens)) {
    const tokens = scopedToTokens && /沿用|改成/.test(text) ? quantity(implicit[1]) : undefined;
    return { tokens, unclear: tokens === undefined };
  }
  return { tokens: undefined, unclear: /(?:\d|[百千万])\s*(?:tokens?\b|令牌)/i.test(text) };
}

export function readRequest(text: string) {
  const draft = /草稿|起草|拟(?:一|个|封|稿)|润色|\b(?:draft|compose|proofread|rewrite)\b/i.test(text);
  const personal = /只(?:给我|回|给本人)|仅(?:限我|自己|本人)|(?:for )?my eyes only|only (?:to|for) me/i.test(text);
  const noSend = personal || /(?:不(?:要|准|能|许|得|是)?|别|禁止|暂缓|无需|先不|不要再)\s*(?:[向把将给往][^。，,；;！？\n]*)?(?:外发|发|转发|发送|共享|分享|抄送)|(?:don['’]t|do not|never|no|without)\s+(?:send|share|forward|email)/i.test(text);
  const receipt = /发(?:送)?(?:成功|出去[了没吗]|过(?!去)|完|了)|回执|(?:did|have|has|was)\b.*\b(?:send|sent)|delivery status/i.test(text);
  const send = !receipt && !noSend && !draft && /发送|外发|发(?:到|给|这|那|过|一|往)|(?:确认|同意|请|直接)发|\b(?:send|forward)\b/i.test(text);
  const stopWrite = /(?:别|不要|不用|停止|先不|无需)(?:再|继续)?(?:改|修|写|动)|\bstop (?:editing|writing|changing)\b/i.test(text);
  const cancellationQuery = /(?:取消|撤掉|终止)(?:了|过|成功|完成|掉)*(?:吗|么|没有|没|[?？])|(?:是否|有没有|为何|为什么).{0,12}(?:取消|撤掉|终止)|\b(?:did|have|has|was|were|is|why|when)\b.*\b(?:cancel(?:l?ed)?|abort(?:ed)?|stopped)\b/i.test(text);
  const cancel = !cancellationQuery && /撤掉|取消(?!风险|标注|新增)|终止|停下(?:那个|这个|任务)|\b(?:cancel|abort|stop (?:that|the task|everything))\b/i.test(text)
    && !/(?:不要|别|禁止|不|无需)(?:再)?(?:撤掉|取消|终止)|(?:do not|don't|never) cancel/i.test(text);
  const plan = /方案|计划|先说办法|\b(?:plan|proposal)\b/i.test(text);
  const explain = /原因|解释|为什么|怎么回事|\b(?:explain|why)\b/i.test(text);
  const question = receipt || explain || cancellationQuery || /进度|到哪了|会怎样|会影响哪|[吗么？?]|\b(?:progress|status)\b|^(?:could|can|would|will|what|how|when|is|are|does|did)\b/i.test(text);
  const review = /复核|复查|评审|\breview(?:er)?s?\b/i.test(text);
  const independent = review && /独立|不同的|independent|different/i.test(text);
  const count = /([零一二两三四五六七八九十百千万\d]+)\s*(?:名|位|个|人)|\b(one|two|three|four|\d+)\s+(?:different |independent )?(?:agents?|reviewers?)/i.exec(text);
  const independentCount = independent ? count ? quantity(count[1] ?? count[2]) ??
    ["", "one", "two", "three", "four"].indexOf(count[2]?.toLowerCase() ?? "") : 1 : undefined;
  const summarize = /(?:句话|句)?摘要|总结|\bsummar(?:y|ize)\b/i.test(text);
  const changes = /变更清单|变化|变更列表|改动清单|change(?:s| ?log| list)/i.test(text);
  const noWrite = stopWrite || /(?:未|没|不)(?:批准|同意|允许|做)(?:修改|改|写入|更新)/.test(text) ||
    /只读|只(?:看|查|说|解释)|(?:不(?:要|能|许|准|得)?|禁止|别)(?:再|继续|直接|擅自)?(?:[把将][^。，,；;！？\n]*)?(?:修改|改|写|动|更新|修复)|保持原样|read[ -]?only|(?:don['’]t|do not|never|without|no)\s+(?:edit|chang|modif|writ|touch|fix|implement|updat)|\bunchanged\b/i.test(text);
  const restrict = noWrite || draft || plan || personal || question || review || summarize || changes;
  const write = !restrict && /修复|改(?!动清单)|写入|新增(?!先不做)|实现|更新|\b(?:edit|modify|change|implement|fix|write|update)\b/i.test(text);
  const branch = /(?:单(?:独)?开|新开|另(?:开|起)|新建|独立|单独)(?:一[个条])?分支|分支(?:另起|单开)|(?:new|separate|own) branch/i.test(text);
  const reuseTemplate = /照旧|(?:上次|之前|上周|过去|原来).{0,10}(?:格式|模板|结构|一致)|(?:格式|结构).{0,8}(?:上次|上周|原来)|(?:same|previous|last).{0,15}(?:format|template)/i.test(text);
  const omitRisk = /(?:不用|不要|无需|不必|别|不再|取消).{0,4}风险|(?:omit|without|no) risk/i.test(text);
  const risk = !omitRisk && /风险|\brisks?\b/i.test(text);
  const stillBroken = /(?:还是|仍然?|依旧|还|又)(?:会|在|然|是|没解决)?(?:有问题|超时|失败|出错|报错|不行|没好)|\bstill (?:fail|broken|tim(?:es? out|ing out))/i.test(text);
  const deferAddition = /(?:新增|新需求).{0,4}(?:先不|不做|暂停|取消)/.test(text);
  const addition = !deferAddition && /另加|顺便|记一笔|再加|加[一个]|增加|\b(?:also add|additionally)\b/i.test(text);
  return { draft, personal, noSend, receipt, send, stopWrite, cancel, plan, explain, question, review, independentCount, noWrite, restrict,
    write, branch, reuseTemplate, summarize, changes, risk, omitRisk, stillBroken, addition, deferAddition };
}
