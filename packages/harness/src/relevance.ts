import path from "node:path";
import { isWindowsWorkspacePath, normalizeWorkspacePath } from "./snapshot.js";

/**
 * Deterministic, zero-LLM session relevance engine for dispatch target ranking,
 * paraphrase & cross-lingual matching, ambiguity clarification detection, and
 * unrelated-task new-session gating.
 */

export type RelevanceSessionLike = {
  sessionId: string;
  workspaceDir: string;
  lastHumanMessage: string | null;
  touchedFiles: readonly string[];
  linkedPullRequests?: readonly string[];
  workItemId?: string;
  branch?: string | null;
  title?: string | null;
  synthetic?: boolean;
  cacheState: "hot" | "cold";
  lifecycle: "working" | "waiting_user" | "idle_open" | "closed_recoverable" | "archived";
  lastActivityAt: number;
};

export type PromptRelevanceQuery = {
  prompt: string;
  workspaceDir?: string;
  targetFiles?: readonly string[];
  workItemId?: string;
};

export type RelevanceScoreDetail = {
  relevanceScore: number;
  tieBreakerScore: number;
  totalScore: number;
  matchedFiles: string[];
  matchedKeywords: string[];
  matchedConcepts: string[];
  sameWorkspace: boolean;
  sameWorkItem: boolean;
  eligibleViaContinuityOnly: boolean;
};

export type PromptAnalysis = {
  cleanedPrompt: string;
  workspaceDir: string | undefined;
  targetFiles: string[];
  resolvedTargetAbsFiles: readonly string[];
  hasExplicitFileConstraint: boolean;
  hasFreshIntent: boolean;
  hasContinuationIntent: boolean;
  tokenWeights: ReadonlyMap<string, number>;
  proseTokenWeights: ReadonlyMap<string, number>;
  conceptWeights: ReadonlyMap<string, number>;
  proseConceptWeights: ReadonlyMap<string, number>;
  aspectConceptSet: ReadonlySet<string>;
};

export type CandidateFeatureAnalysis = {
  domainConcepts: ReadonlySet<string>;
  proseConcepts: ReadonlySet<string>;
  aspectConcepts: ReadonlySet<string>;
  domainTokens: ReadonlySet<string>;
  proseTokens: ReadonlySet<string>;
  normalizedTopicSignature: string;
  mentionedSessionFiles: readonly string[];
  allSessionFiles: readonly string[];
  normalizedFileBasenames: ReadonlySet<string>;
  normalizedFileStems: ReadonlySet<string>;
};

type ConceptDef = {
  id: string;
  tier: "domain" | "aspect";
  cjk: readonly string[];
  en: readonly string[];
};

const MAX_EXTRACTED_FILES = 16;

const CODE_FILE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|swift|kt|kts|java|c|cc|cpp|h|hpp|sql|json|ya?ml|toml|md|mdx|sh|zsh|bash|css|scss|less|html|vue|svelte|proto|graphql|gql|lock|env|txt|csv)$/i;

const KNOWN_CODE_PREFIX_DIRS = new Set([
  "src", "lib", "app", "apps", "pkg", "pkgs", "packages", "docs", "doc",
  "test", "tests", "spec", "specs", "scripts", "bin", "cloud", "api",
  "web", "ui", "db", "fw", "config", "shared", "remote", "ios", "android",
  "server", "client", "clients", "internal", "public", "bench", "migrations",
]);

const PROSE_SLASH_TERM_BLACKLIST = new Set([
  "ios/android", "android/ios", "ci/cd", "ui/ux", "ux/ui", "a/b",
  "mac/win", "mac/windows", "windows/mac", "http/https", "json/yaml",
  "read/write", "r/w", "true/false", "on/off", "tcp/ip", "zh/en", "en/zh",
]);

const META_FORMAT_CLAUSE_PATTERNS: readonly RegExp[] = [
  /^(?:请|务必|麻烦)?(?:只|仅|只需|只要)(?:输出|返回|回复|打印|给出|保留|显示|写)/u,
  /^(?:不要|别|无需|不用|切勿)(?:解释|废话|多说|输出过程|修改|改代码|写代码|改动)/u,
  /^(?:按|以|用).{0,16}(?:格式|json|yaml|markdown|表格|一行|列表|中文|英文)(?:输出|回复|返回)?/iu,
  /^(?:please\s+)?(?:only\s+(?:output|return|reply|print)|(?:output|return|reply|respond)\s+only|without\s+explanation|no\s+(?:explanation|prose)|format\s+(?:as|in))/i,
];

const NEGATIVE_FRESH_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:不要|别|不用|无需|切勿|不必)(?:新开|新建|另起|重开|另建)/u,
  /\b(?:do\s+not|don't|never|not\s+to|avoid)\s+(?:open|start|create)\s+(?:a\s+)?(?:new|fresh)\s+(?:session|thread|chat)\b/i,
];

const FRESH_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s，,。；;])(?:新开|新建一个?|另起一个?|重开|开个新|开新)(?:会话|对话|窗口|线程|任务)/u,
  /(?:^|[\s，,。；;])(?:独立(?:的)?(?:新)?(?:任务|脚本|会话)|(?:不要|别|不用)(?:续接|续聊|沿用(?:旧|原|上)?(?:会话|对话|上下文)|(?:继续|接)(?:旧|原|上次|之前|刚才)(?:会话|对话|窗口))|从头开始|从零开始)/u,
  /(?<!\b(?:do\s+not|don't|never|avoid|without)\s+)(?:\bnew\s+session\b|\bfresh\s+session\b|\bstart\s+(?:a\s+)?(?:new|fresh)\s+(?:session|thread)\b|\bstart\s+fresh\b|\bfrom\s+scratch\b|\bunrelated\s+task\b|\bstandalone\s+task\b)/i,
];

const CONTINUATION_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:继续|接着|沿用|顺着|回到)(?:上次|之前|刚才|原本|那个)?/u,
  /(?:^|[\s，,。；;])(?:继续|接着|沿用)$/u,
  /(?:上次|之前|刚才)(?:那个|那笔|那条|那份|聊过|提到|约定|设的)/u,
  /\b(?:continue|resume|follow[\s-]?up|pick\s+up|as\s+before|previously|earlier|again)\b/i,
];

const EN_STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "these", "those", "from", "into", "onto", "upon",
  "about", "over", "under", "between", "after", "before", "above", "below", "through", "during",
  "continue", "resume", "previous", "last", "earlier", "recent", "currently",
  "please", "help", "make", "just", "only", "also", "then", "than", "here", "there",
  "what", "when", "where", "which", "whose", "whom", "how", "why", "will", "would", "could", "should",
  "can", "may", "might", "must", "shall", "need", "needs", "want", "wanted", "have", "has", "had",
  "been", "being", "are", "was", "were", "does", "did", "done", "doing", "get", "got", "set", "use",
  "using", "used", "same", "still", "more", "some", "any", "all", "each", "again",
  "output", "return", "reply", "respond", "result", "results", "format",
]);

const EN_LOW_WEIGHT_TOKENS = new Set([
  "work", "working", "worked", "task", "tasks", "session", "sessions", "thread",
  "issue", "issues", "item", "items", "part", "check", "look", "status", "update", "report",
  "module", "feature", "code", "change", "changes", "modify", "modified", "fix", "fixed", "bug", "edit",
]);

const PATH_BOILERPLATE_PARTS = new Set([
  "src", "lib", "app", "pkg", "pkgs", "packages", "dist", "build", "out", "tmp", "test", "tests",
  "spec", "specs", "fixture", "fixtures", "scripts", "bin", "docs", "doc", "internal", "public",
  "shared", "common", "core", "client", "clients", "server", "cloud", "api", "web", "ui",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "rb", "java", "kt", "swift",
  "c", "cc", "cpp", "h", "hpp", "sql", "json", "yaml", "yml", "toml", "md", "mdx", "sh",
  "css", "scss", "less", "html", "vue", "svelte", "txt", "csv", "env", "lock",
]);

const CJK_GLUE_PARTS = [
  "请问", "麻烦", "帮我", "帮忙", "继续", "接着", "按照", "关于", "目前", "现在", "刚才", "刚刚",
  "上次", "之前", "以前", "那个", "这个", "那笔", "这笔", "那些", "这些", "那条", "这条", "那份", "这份",
  "一下", "一个", "一些", "是否", "为什么", "怎么", "怎样", "如何", "什么", "多少", "而且", "但是", "如果",
  "以及", "或者", "并且", "因为", "所以", "可以", "需要", "应该", "准备", "打算", "想要", "已经", "正在",
  "还是", "然后", "就是", "只是", "把", "被", "给", "向", "往", "从", "对", "在", "是", "要", "想",
  "能", "会", "将", "并", "和", "与", "及", "或", "的", "了", "着", "过", "吗", "呢", "吧", "啊", "呀",
];

const CJK_GENERIC_BIGRAMS = new Set([
  "一下", "一个", "一些", "目前", "现在", "上次", "之前", "以前", "刚才", "刚刚", "继续", "接着",
  "处理", "进行", "完成", "情况", "问题", "方式", "方法", "功能", "内容", "信息", "东西", "事情",
  "部分", "相关", "需要", "应该", "可以", "请问", "麻烦", "帮忙", "帮我", "如何", "怎么", "怎样",
  "是否", "为什么", "这个", "那个", "那些", "这些", "输出", "返回", "回复", "结果", "确认", "检查",
  "查看", "看看", "调整", "修改", "更新", "实现", "修复", "优化", "模块", "页面", "接口", "逻辑",
]);

const GENERIC_BASENAMES = new Set([
  "index.ts", "index.tsx", "index.js", "index.jsx", "index.py",
  "main.ts", "main.go", "main.py", "main.rs",
  "app.ts", "app.tsx", "utils.ts", "utils.js", "types.ts",
  "readme.md", "package.json", "tsconfig.json",
]);

const SEMANTIC_CONCEPTS: readonly ConceptDef[] = [
  {
    id: "payment_refund",
    tier: "domain",
    cjk: ["退款", "退费", "原路退回", "原路返还", "原路退", "退回原账", "退钱", "赔付", "报销", "垫付", "打款", "冲正", "撤销扣款", "退单", "退还"],
    en: ["refund", "chargeback", "reimburse", "reimbursement", "money back", "reverse charge", "payout"],
  },
  {
    id: "billing_invoice",
    tier: "domain",
    cjk: ["发票", "开票", "税号", "账单", "收据", "对账", "报销单", "发票抬头"],
    en: ["invoice", "receipt", "billing", "tax id", "vat", "fapiao", "reconcil"],
  },
  {
    id: "payment_checkout",
    tier: "domain",
    cjk: ["支付", "收银台", "付款", "扣款", "结算", "微信支付", "支付宝"],
    en: ["checkout", "payment", "pay", "stripe", "alipay", "wechat pay", "transaction", "settlement"],
  },
  {
    id: "quota_subscription",
    tier: "domain",
    cjk: ["订阅", "套餐", "会员", "配额", "额度", "续费", "包月", "包年", "用量", "上限"],
    en: ["subscription", "plan", "tier", "quota", "limit", "cap", "allowance", "renewal", "budget", "usage"],
  },
  {
    id: "commerce_order",
    tier: "domain",
    cjk: ["订单", "下单", "拆单", "取消订单", "下单流程"],
    en: ["order", "fulfill", "fulfillment", "cancel order", "cart"],
  },
  {
    id: "commerce_inventory",
    tier: "domain",
    cjk: ["库存", "备货", "缺货", "超卖", "货号", "盘点", "仓位"],
    en: ["inventory", "stock", "sku", "warehouse", "replenish", "out of stock"],
  },
  {
    id: "commerce_coupon",
    tier: "domain",
    cjk: ["优惠券", "折扣", "满减", "代金券", "抵扣", "促销", "活动价"],
    en: ["coupon", "discount", "voucher", "promo", "promotion", "rebate"],
  },
  {
    id: "logistics_shipping",
    tier: "domain",
    cjk: ["快递", "包裹", "物流", "配送", "运单", "发货", "揽收", "签收", "送达", "寄件"],
    en: ["shipping", "shipment", "parcel", "package", "courier", "logistics", "waybill", "freight", "express", "tracking"],
  },
  {
    id: "delivery_handoff",
    tier: "domain",
    cjk: ["寄送", "投递", "发放", "送出", "交付"],
    en: ["delivery", "deliver", "dispatch", "handoff"],
  },
  {
    id: "auth_password",
    tier: "domain",
    cjk: ["密码", "口令", "登录密码", "支付密码", "密保"],
    en: ["password", "passwd", "passcode", "pwd", "passphrase", "pin code"],
  },
  {
    id: "reset_action",
    tier: "domain",
    cjk: ["重置", "找回", "重设", "清零", "恢复默认", "轮换"],
    en: ["reset", "restore", "reissue", "rotate", "forgot"],
  },
  {
    id: "auth_login",
    tier: "domain",
    cjk: ["登录", "登入", "登出", "退出登录", "单点登录", "验证码", "双因子", "免密"],
    en: ["login", "signin", "sign in", "logout", "signout", "sso", "oauth", "oidc", "mfa", "otp", "2fa", "captcha"],
  },
  {
    id: "auth_rbac",
    tier: "domain",
    cjk: ["权限", "角色", "鉴权", "越权", "授权", "访问控制", "白名单", "黑名单"],
    en: ["permission", "rbac", "acl", "role", "privilege", "auth", "authorize", "unauthorized", "forbidden"],
  },
  {
    id: "cipher_secret",
    tier: "domain",
    cjk: ["暗号", "密钥", "秘钥", "加密", "解密", "签名", "证书", "验签"],
    en: ["secret", "codeword", "cipher", "encrypt", "decrypt", "signature", "sign", "hmac", "kms", "tls", "ssl", "token", "key"],
  },
  {
    id: "user_profile",
    tier: "domain",
    cjk: ["头像", "昵称", "个人资料", "账号", "注销", "删号", "用户资料"],
    en: ["avatar", "profile", "nickname", "account", "delete account", "gdpr", "user info"],
  },
  {
    id: "ui_table_grid",
    tier: "domain",
    cjk: ["表格", "表头", "列宽", "排序", "冻结列", "列表页", "筛选"],
    en: ["table", "datagrid", "column", "header", "sort", "sorting", "filter", "row"],
  },
  {
    id: "ui_pagination",
    tier: "domain",
    cjk: ["分页", "翻页", "页码", "偏移量", "游标分页", "加载更多"],
    en: ["pagination", "paginate", "page", "cursor", "offset", "page size", "infinite scroll"],
  },
  {
    id: "ui_theme",
    tier: "domain",
    cjk: ["深色", "暗黑", "浅色", "主题", "配色", "皮肤", "高对比度"],
    en: ["dark mode", "light mode", "theme", "palette", "css", "style", "layout"],
  },
  {
    id: "ui_form",
    tier: "domain",
    cjk: ["表单", "输入框", "必填", "校验提示", "提交按钮", "弹窗"],
    en: ["form", "input", "placeholder", "modal", "dialog", "validation", "submit"],
  },
  {
    id: "ui_i18n",
    tier: "domain",
    cjk: ["国际化", "多语言", "本地化", "文案", "翻译", "英文版", "中文版"],
    en: ["i18n", "l10n", "locale", "translation", "translate", "language", "multilingual"],
  },
  {
    id: "ui_chart",
    tier: "domain",
    cjk: ["图表", "仪表盘", "折线图", "柱状图", "漏斗", "留存"],
    en: ["chart", "dashboard", "graph", "plot", "funnel", "retention", "analytics"],
  },
  {
    id: "time_timezone",
    tier: "domain",
    cjk: ["时区", "夏令时", "时间戳", "零点", "跨天", "本地时间", "日期格式"],
    en: ["timezone", "utc", "dst", "daylight", "iso8601", "timestamp", "midnight", "date", "calendar"],
  },
  {
    id: "scheduling_cron",
    tier: "domain",
    cjk: ["定时", "调度", "轮询", "重试", "退避", "队列", "延迟队列", "批处理"],
    en: ["cron", "schedule", "scheduler", "timer", "retry", "backoff", "queue", "worker", "batch"],
  },
  {
    id: "sla_latency",
    tier: "domain",
    cjk: ["时效", "超时", "耗时", "延迟", "卡顿", "性能", "响应速度"],
    en: ["sla", "eta", "timeout", "deadline", "latency", "performance", "slow", "fast", "duration"],
  },
  {
    id: "data_export_import",
    tier: "domain",
    cjk: ["导出", "导入", "下载报表", "表格导出", "批量导入"],
    en: ["export", "import", "csv", "excel", "xlsx", "tsv", "spreadsheet", "download"],
  },
  {
    id: "db_migration",
    tier: "domain",
    cjk: ["数据库", "迁移", "建表", "字段", "索引", "慢查询", "死锁", "外键"],
    en: ["database", "postgres", "postgresql", "sqlite", "sql", "migration", "schema", "index", "deadlock", "query"],
  },
  {
    id: "cache_storage",
    tier: "domain",
    cjk: ["缓存", "失效", "穿透", "击穿", "雪崩", "热缓存", "冷启动"],
    en: ["cache", "redis", "ttl", "invalidat", "evict", "warm", "cold start"],
  },
  {
    id: "realtime_transport",
    tier: "domain",
    cjk: ["长连接", "断线重连", "心跳", "实时推送", "信令", "流式"],
    en: ["websocket", "webrtc", "sse", "stream", "streaming", "reconnect", "heartbeat", "signal"],
  },
  {
    id: "search_retrieval",
    tier: "domain",
    cjk: ["搜索", "检索", "召回", "分词", "重排", "向量", "同义词", "关键字"],
    en: ["search", "retrieval", "bm25", "vector", "embedding", "rerank", "semantic", "query", "keyword"],
  },
  {
    id: "ci_deploy",
    tier: "domain",
    cjk: ["构建", "打包", "部署", "发布", "流水线", "镜像", "环境变量"],
    en: ["ci", "build", "deploy", "release", "docker", "dockerfile", "pipeline", "workflow", "action", "bundle", "env"],
  },
  {
    id: "git_scm",
    tier: "domain",
    cjk: ["分支", "合并", "冲突", "工作树", "变基", "拉取请求"],
    en: ["git", "branch", "merge", "conflict", "worktree", "rebase", "cherry-pick", "commit", "pull request"],
  },
  {
    id: "testing_eval",
    tier: "domain",
    cjk: ["单测", "测试", "回归", "盲测", "评测", "红线", "置信区间", "标答", "断言"],
    en: ["test", "unit", "vitest", "jest", "pytest", "playwright", "e2e", "eval", "benchmark", "blind", "bootstrap", "assert"],
  },
  {
    id: "telemetry_logging",
    tier: "domain",
    cjk: ["日志", "埋点", "监控", "告警", "审计", "指标", "追踪"],
    en: ["log", "logging", "telemetry", "metric", "metrics", "alert", "audit", "trace", "tracing", "monitor"],
  },
  {
    id: "notification_messaging",
    tier: "domain",
    cjk: ["通知", "推送", "站内信", "飞书", "邮件", "短信", "提醒"],
    en: ["notification", "notify", "push", "apns", "fcm", "email", "mail", "sms", "feishu", "lark", "webhook"],
  },
  {
    id: "media_voice_ble",
    tier: "domain",
    cjk: ["语音", "声纹", "音频", "降噪", "录音", "蓝牙", "固件", "戒指", "麦", "唤醒"],
    en: ["voice", "audio", "asr", "stt", "tts", "vad", "mic", "microphone", "opus", "ble", "bluetooth", "gatt", "ota", "firmware", "ring"],
  },
  {
    id: "region_zone",
    tier: "domain",
    cjk: ["北区", "南区", "东区", "西区", "地区", "区域", "分部", "门店"],
    en: ["north", "south", "east", "west", "region", "zone", "district", "branch", "store"],
  },
  {
    id: "support_ticket",
    tier: "domain",
    cjk: ["工单", "客服", "投诉", "申诉", "售后", "审批"],
    en: ["ticket", "support", "appeal", "approval", "review", "dispute"],
  },
  {
    id: "aspect_status",
    tier: "aspect",
    cjk: ["进展", "进度", "状态", "现状", "走到哪", "到哪一步", "卡住"],
    en: ["progress", "status", "stage", "milestone"],
  },
];

const CJK_CONCEPT_LOOKUP = buildCjkConceptLookup();
const EN_CONCEPT_LOOKUP = buildEnConceptLookup();
const ASPECT_CONCEPT_IDS = new Set(SEMANTIC_CONCEPTS.filter(c => c.tier === "aspect").map(c => c.id));

function buildCjkConceptLookup(): Array<{ conceptId: string; tier: "domain" | "aspect"; term: string }> {
  const entries: Array<{ conceptId: string; tier: "domain" | "aspect"; term: string }> = [];
  for (const concept of SEMANTIC_CONCEPTS) {
    for (const raw of concept.cjk) {
      entries.push({ conceptId: concept.id, tier: concept.tier, term: raw.toLowerCase() });
    }
  }
  entries.sort((a, b) => b.term.length - a.term.length);
  return entries;
}

function buildEnConceptLookup(): Map<string, Array<{ conceptId: string; tier: "domain" | "aspect"; multiWord: string | null }>> {
  const map = new Map<string, Array<{ conceptId: string; tier: "domain" | "aspect"; multiWord: string | null }>>();
  for (const concept of SEMANTIC_CONCEPTS) {
    for (const raw of concept.en) {
      const lower = raw.toLowerCase();
      const parts = lower.split(/\s+/);
      const head = stemEnglish(parts[0]!);
      const list = map.get(head) ?? [];
      list.push({
        conceptId: concept.id,
        tier: concept.tier,
        multiWord: parts.length > 1 ? lower : null,
      });
      map.set(head, list);
    }
  }
  return map;
}

/** Strips provenance prefixes emitted by Next dispatch wrappers before analyzing topic text. */
export function stripProvenanceBanner(text: string): string {
  return text
    .replace(/^\[(?:Dispatched by Next|Next 派来的任务|Next\s*·)[^\]]*\]\s*/gim, "")
    .trim();
}

function splitWeightedClauses(text: string): Array<{ text: string; weight: number }> {
  const cleaned = stripProvenanceBanner(text);
  if (!cleaned) return [];
  const rawClauses = cleaned
    .split(/\r?\n|[。！？；!?;，,]+|\.(?=\s|$)/u)
    .map(part => part.trim())
    .filter(Boolean);
  if (rawClauses.length === 0) return [];
  return rawClauses.map(clause => {
    const isMeta = META_FORMAT_CLAUSE_PATTERNS.some(re => re.test(clause));
    return { text: clause, weight: isMeta ? 0.15 : 1.0 };
  });
}

function normalizeFilePath(raw: string): string {
  return raw
    .replace(/\\/g, "/")
    .replace(/^["'`(<[{]+|["'`>)\]}.,:;!?]+$/g, "")
    .replace(/^\.\//, "")
    .trim();
}

function isProbablePathWithoutExt(cleaned: string): boolean {
  if (!cleaned.includes("/")) return false;
  const lower = cleaned.toLowerCase();
  if (PROSE_SLASH_TERM_BLACKLIST.has(lower)) return false;
  if (/^(?:\/|\.{1,2}\/|[a-zA-Z]:\/)/.test(cleaned)) return true;
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length < 2) return false;
  if (parts.every(p => /^[A-Z0-9]{1,5}$/.test(p))) return false;
  if (parts.length >= 3 && parts.every(p => /^[a-z0-9_.-]+$/i.test(p))) return true;
  return KNOWN_CODE_PREFIX_DIRS.has(parts[0]!.toLowerCase());
}

/** Extracts probable file paths mentioned in prose without capturing slash prose terms or URLs. */
export function extractMentionedFiles(text: string, includeMeta = false): string[] {
  const clauses = splitWeightedClauses(text);
  const scope = includeMeta
    ? clauses.map(c => c.text).join(" ")
    : clauses.filter(c => c.weight >= 0.5).map(c => c.text).join(" ") || stripProvenanceBanner(text);
  const noUrls = scope.replace(/https?:\/\/[^\s"'`]+/gi, " ");
  const matches = noUrls.match(/(?:[a-zA-Z]:[\\/]|\/|\.{1,2}\/)?[a-zA-Z0-9_.-]+(?:[\\/][a-zA-Z0-9_.-]+)*(?:\.[a-zA-Z0-9]{1,8})?/g) ?? [];
  const found = new Set<string>();
  for (const raw of matches) {
    if (found.size >= MAX_EXTRACTED_FILES) break;
    const cleaned = normalizeFilePath(raw);
    if (!cleaned || cleaned.length < 3) continue;
    if (/^\d+(?:\.\d+)+$/.test(cleaned)) continue;
    if (PROSE_SLASH_TERM_BLACKLIST.has(cleaned.toLowerCase())) continue;
    const hasKnownExt = CODE_FILE_EXT_RE.test(cleaned);
    if (!hasKnownExt && !isProbablePathWithoutExt(cleaned)) continue;
    found.add(cleaned);
  }
  return [...found];
}

function splitCamelAndSnake(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[-_./\\\s]+/)
    .map(p => p.toLowerCase().trim())
    .filter(p => p.length >= 2);
}

/** Conservative English stemmer avoiding over-stemming short tokens. */
export function stemEnglish(word: string): string {
  const w = word.toLowerCase();
  if (w.length < 4) return w;
  if (w.endsWith("ies") && w.length >= 5) return `${w.slice(0, -3)}y`;
  if (/(?:ss|us|is)$/.test(w)) return w;
  if (/(?:ches|shes|xes|zes|ses)$/.test(w) && w.length >= 5) return w.slice(0, -2);
  if (w.endsWith("ing") && w.length >= 6) {
    let base = w.slice(0, -3);
    if (base.length >= 4 && base.at(-1) === base.at(-2) && !/[ls]/.test(base.at(-1)!)) {
      base = base.slice(0, -1);
    }
    return base;
  }
  if (w.endsWith("ed") && w.length >= 5) {
    let base = w.slice(0, -2);
    if (base.length >= 4 && base.at(-1) === base.at(-2) && !/[ls]/.test(base.at(-1)!)) {
      base = base.slice(0, -1);
    }
    return base;
  }
  if (w.endsWith("s") && w.length >= 4) return w.slice(0, -1);
  return w;
}

const CJK_GLUE_SPLIT_RE = new RegExp(
  CJK_GLUE_PARTS
    .slice()
    .sort((a, b) => b.length - a.length)
    .map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|"),
  "gu",
);

function segmentCjkSpan(span: string): string[] {
  const tokens: string[] = [];
  const pieces = span
    .replace(CJK_GLUE_SPLIT_RE, " ")
    .split(/\s+/)
    .map(s => s.trim())
    .filter(Boolean);

  for (const piece of pieces) {
    if (piece.length === 1) {
      if (/[钱款税账票单号锁码]/.test(piece)) tokens.push(piece);
      continue;
    }
    if (!CJK_GENERIC_BIGRAMS.has(piece)) {
      tokens.push(piece);
    }
    if (piece.length >= 3) {
      for (let i = 0; i <= piece.length - 2; i += 1) {
        const bg = piece.slice(i, i + 2);
        if (!CJK_GENERIC_BIGRAMS.has(bg)) tokens.push(bg);
      }
    }
    if (piece.length >= 4) {
      for (let i = 0; i <= piece.length - 3; i += 1) {
        tokens.push(piece.slice(i, i + 3));
      }
    }
  }
  return tokens;
}

function extractClauseTokensAndConcepts(clauseText: string): {
  tokens: string[];
  concepts: Array<{ id: string; tier: "domain" | "aspect" }>;
} {
  const lower = clauseText.toLowerCase();
  const tokens: string[] = [];
  const conceptIds = new Map<string, "domain" | "aspect">();

  const asciiMatches = clauseText.match(/[A-Za-z][A-Za-z0-9_./-]{1,}/g) ?? [];
  for (const raw of asciiMatches) {
    const looksLikeFileRef = CODE_FILE_EXT_RE.test(raw) || isProbablePathWithoutExt(normalizeFilePath(raw));
    for (const part of splitCamelAndSnake(raw)) {
      if (looksLikeFileRef && PATH_BOILERPLATE_PARTS.has(part)) continue;
      const stemmed = stemEnglish(part);
      if (looksLikeFileRef && PATH_BOILERPLATE_PARTS.has(stemmed)) continue;
      if (stemmed.length >= 2 && !EN_STOPWORDS.has(stemmed) && !EN_STOPWORDS.has(part)) {
        tokens.push(stemmed);
        if (part !== stemmed) tokens.push(part);
      }
      const conceptHits = EN_CONCEPT_LOOKUP.get(stemmed);
      if (conceptHits) {
        for (const hit of conceptHits) {
          if (!hit.multiWord || lower.includes(hit.multiWord)) {
            conceptIds.set(hit.conceptId, hit.tier);
          }
        }
      }
    }
  }

  const cjkSpans = lower.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const span of cjkSpans) {
    for (const tok of segmentCjkSpan(span)) {
      tokens.push(tok);
    }
    for (const hit of CJK_CONCEPT_LOOKUP) {
      if (span.includes(hit.term)) {
        conceptIds.set(hit.conceptId, hit.tier);
      }
    }
  }

  for (const concept of SEMANTIC_CONCEPTS) {
    for (const enTerm of concept.en) {
      if (enTerm.includes(" ") && lower.includes(enTerm)) {
        conceptIds.set(concept.id, concept.tier);
      }
    }
  }

  return {
    tokens: [...new Set(tokens)],
    concepts: [...conceptIds.entries()].map(([id, tier]) => ({ id, tier })),
  };
}

function addWeighted(map: Map<string, number>, key: string, weight: number): void {
  const prev = map.get(key) ?? 0;
  if (weight > prev) map.set(key, weight);
}

function stripPathsFromText(text: string, paths: readonly string[]): string {
  let out = text;
  for (const p of paths) {
    if (p) out = out.split(p).join(" ");
  }
  return out;
}

function resolvePathForWorkspace(file: string, workspaceDir?: string): string {
  const norm = normalizeFilePath(file);
  if (!norm) return "";
  if (isAbsPath(norm)) return isWindowsWorkspacePath(norm) ? path.win32.normalize(norm).replace(/\\/g, "/") : path.posix.normalize(norm);
  if (!workspaceDir?.trim()) return norm;
  const ws = normalizeWorkspacePath(workspaceDir);
  return isWindowsWorkspacePath(workspaceDir) ? path.win32.resolve(ws, norm).replace(/\\/g, "/") : path.posix.resolve(ws, norm);
}

/** Extracts query tokens, concepts, explicit paths, and intent flags from a dispatch request. */
export function analyzePromptRelevance(req: PromptRelevanceQuery): PromptAnalysis {
  const cleanedPrompt = stripProvenanceBanner(req.prompt);
  const explicitTargets = (req.targetFiles ?? []).map(normalizeFilePath).filter(Boolean).slice(0, MAX_EXTRACTED_FILES);
  const mentionedTargets = extractMentionedFiles(cleanedPrompt);
  const targetFiles = [...new Set([...explicitTargets, ...mentionedTargets])].slice(0, MAX_EXTRACTED_FILES);
  const resolvedTargetAbsFiles = targetFiles.map(tf => resolvePathForWorkspace(tf, req.workspaceDir));

  const clauses = splitWeightedClauses(cleanedPrompt);
  const tokenWeights = new Map<string, number>();
  const conceptWeights = new Map<string, number>();

  for (const clause of clauses) {
    const { tokens, concepts } = extractClauseTokensAndConcepts(clause.text);
    for (const tok of tokens) addWeighted(tokenWeights, tok, clause.weight);
    for (const c of concepts) {
      const w = c.tier === "aspect" ? Math.min(clause.weight, 0.25) : clause.weight;
      addWeighted(conceptWeights, c.id, w);
    }
  }

  const proseOnlyText = stripPathsFromText(cleanedPrompt, targetFiles);
  const proseTokenWeights = new Map<string, number>();
  const proseConceptWeights = new Map<string, number>();
  for (const clause of splitWeightedClauses(proseOnlyText)) {
    const { tokens, concepts } = extractClauseTokensAndConcepts(clause.text);
    for (const tok of tokens) addWeighted(proseTokenWeights, tok, clause.weight);
    for (const c of concepts) {
      const w = c.tier === "aspect" ? Math.min(clause.weight, 0.25) : clause.weight;
      addWeighted(proseConceptWeights, c.id, w);
    }
  }

  const hasNegFresh = NEGATIVE_FRESH_INTENT_PATTERNS.some(re => re.test(cleanedPrompt));
  const hasFreshIntent = !hasNegFresh && FRESH_INTENT_PATTERNS.some(re => re.test(cleanedPrompt));
  const hasContinuationIntent = CONTINUATION_INTENT_PATTERNS.some(re => re.test(cleanedPrompt));

  return {
    cleanedPrompt,
    workspaceDir: req.workspaceDir,
    targetFiles,
    resolvedTargetAbsFiles,
    hasExplicitFileConstraint: targetFiles.length > 0,
    hasFreshIntent,
    hasContinuationIntent,
    tokenWeights,
    proseTokenWeights,
    conceptWeights,
    proseConceptWeights,
    aspectConceptSet: ASPECT_CONCEPT_IDS,
  };
}

/** Builds feature profile for a candidate session card. */
export function analyzeSessionFeatures(session: RelevanceSessionLike): CandidateFeatureAnalysis {
  const domainConcepts = new Set<string>();
  const proseConcepts = new Set<string>();
  const aspectConcepts = new Set<string>();
  const domainTokens = new Set<string>();
  const proseTokens = new Set<string>();

  const rawPrimaryText = [
    session.title ?? "",
    session.lastHumanMessage ?? "",
    session.branch ?? "",
    ...(session.linkedPullRequests ?? []),
  ]
    .filter(Boolean)
    .join("\n");

  const mentionedSessionFiles = extractMentionedFiles(rawPrimaryText, true);
  const proseOnlyText = stripPathsFromText(rawPrimaryText, mentionedSessionFiles);

  for (const clause of splitWeightedClauses(proseOnlyText)) {
    const { tokens, concepts } = extractClauseTokensAndConcepts(clause.text);
    for (const tok of tokens) {
      if (tok.length >= 2) {
        domainTokens.add(tok);
        proseTokens.add(tok);
      }
    }
    for (const c of concepts) {
      if (c.tier === "aspect") aspectConcepts.add(c.id);
      else {
        domainConcepts.add(c.id);
        proseConcepts.add(c.id);
      }
    }
  }

  // Also index tokens/concepts from paths mentioned in session messages and touchedFiles (NOT marked as prose).
  const allSessionFiles = [...new Set([...session.touchedFiles.map(normalizeFilePath).filter(Boolean), ...mentionedSessionFiles])];
  const normalizedFileBasenames = new Set<string>();
  const normalizedFileStems = new Set<string>();

  for (const f of allSessionFiles) {
    const base = path.posix.basename(f.toLowerCase());
    const stem = base.replace(/\.[^.]+$/, "");
    if (base) normalizedFileBasenames.add(base);
    if (stem) normalizedFileStems.add(stem);
    for (const part of splitCamelAndSnake(stem)) {
      const st = stemEnglish(part);
      if (st.length >= 2 && !EN_STOPWORDS.has(st) && !PATH_BOILERPLATE_PARTS.has(st)) {
        domainTokens.add(st);
        const hits = EN_CONCEPT_LOOKUP.get(st);
        if (hits) {
          for (const h of hits) {
            if (!h.multiWord && h.tier === "domain") domainConcepts.add(h.conceptId);
          }
        }
      }
    }
  }

  const normalizedTopicSignature = buildTopicSignature(session);
  return {
    domainConcepts,
    proseConcepts,
    aspectConcepts,
    domainTokens,
    proseTokens,
    normalizedTopicSignature,
    mentionedSessionFiles,
    allSessionFiles,
    normalizedFileBasenames,
    normalizedFileStems,
  };
}

function buildTopicSignature(session: RelevanceSessionLike): string {
  const escapedId = session.sessionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [session.title ?? "", session.lastHumanMessage ?? "", ...session.touchedFiles]
    .join(" ")
    .replace(new RegExp(`\\b${escapedId}\\b`, "gi"), "")
    .replace(/\bmod(?:ule)?\s*\d+\b/gi, "module#")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function isAbsPath(p: string): boolean {
  return p.startsWith("/") || /^[a-zA-Z]:\//.test(p);
}

function hasParentTraversalSegment(p: string): boolean {
  const isWin = isWindowsWorkspacePath(p);
  return (isWin ? p.replace(/\\/g, "/") : p).split("/").some(seg => (isWin ? seg.trim() : seg) === "..");
}

function worktreeRootKey(normDir: string): string | null {
  const m = normDir.match(/^(.+?\/(?:\.worktrees|\.codex\/worktrees|worktrees)\/[^/]+)(?:\/|$)/);
  return m ? m[1]! : null;
}

function workspacesBelongToDistinctWorktrees(sessionDir: string, requestDir: string): boolean {
  const a = normalizeWorkspacePath(sessionDir);
  const b = normalizeWorkspacePath(requestDir);
  if (a === b) return false;
  const wa = worktreeRootKey(a);
  const wb = worktreeRootKey(b);
  return wa !== wb;
}

/** Checks directory compatibility across normalized workspace strings while isolating separate worktrees. */
export function workspaceDirsCompatible(sessionDir: string, requestDir?: string): boolean {
  if (requestDir === undefined) return true;
  if (!requestDir.trim() || !sessionDir || !sessionDir.trim()) return false;
  if (hasParentTraversalSegment(sessionDir) || hasParentTraversalSegment(requestDir)) return false;
  const a = normalizeWorkspacePath(sessionDir);
  const b = normalizeWorkspacePath(requestDir);
  if (!a || !b) return false;
  if (workspacesBelongToDistinctWorktrees(a, b)) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Checks whether a requested relative/absolute file matches a session's touched file cleanly without cross-worktree collisions. */
export function filesMatchForSession(
  requestedFile: string,
  sessionFile: string,
  sameWorkspace: boolean,
  requestWorkspaceDir?: string,
  sessionWorkspaceDir?: string,
): boolean {
  const tf = normalizeFilePath(requestedFile);
  const sf = normalizeFilePath(sessionFile);
  if (!tf || !sf) return false;
  if (!sameWorkspace) {
    const reqAbs = isAbsPath(tf) ? path.posix.normalize(tf) : resolvePathForWorkspace(tf, requestWorkspaceDir);
    const sesAbs = isAbsPath(sf) ? path.posix.normalize(sf) : resolvePathForWorkspace(sf, sessionWorkspaceDir);
    return isAbsPath(reqAbs) && isAbsPath(sesAbs) && reqAbs === sesAbs;
  }
  if (sf === tf) return true;
  if (requestWorkspaceDir && sessionWorkspaceDir) {
    const reqAbs = resolvePathForWorkspace(tf, requestWorkspaceDir);
    const sesAbs = resolvePathForWorkspace(sf, sessionWorkspaceDir);
    if (isAbsPath(reqAbs) && isAbsPath(sesAbs) && reqAbs === sesAbs) return true;
  }
  if (tf.includes("/") && sf.includes("/")) {
    return sf.endsWith(`/${tf}`) || tf.endsWith(`/${sf}`);
  }
  const tfHasDir = tf.includes("/");
  const sfHasDir = sf.includes("/");
  if (!tfHasDir && sfHasDir) {
    if (GENERIC_BASENAMES.has(tf.toLowerCase())) return false;
    return sf.endsWith(`/${tf}`);
  }
  if (tfHasDir && !sfHasDir) {
    if (GENERIC_BASENAMES.has(sf.toLowerCase())) return false;
    return tf.endsWith(`/${sf}`);
  }
  return false;
}

/** Computes candidate-pool token/concept inverse document frequency. */
export function buildPoolIdf(featuresList: readonly CandidateFeatureAnalysis[]): Map<string, number> {
  const df = new Map<string, number>();
  const n = Math.max(1, featuresList.length);
  for (const feat of featuresList) {
    const seen = new Set<string>([...feat.domainTokens, ...feat.domainConcepts]);
    for (const key of seen) {
      df.set(key, (df.get(key) ?? 0) + 1);
    }
  }
  const idf = new Map<string, number>();
  for (const [key, count] of df.entries()) {
    const multiplier = n <= 1 ? 1 : Math.min(1.45, Math.max(0.55, 0.7 + Math.log((n + 1) / (count + 0.5))));
    idf.set(key, multiplier);
  }
  return idf;
}

/**
 * Scores a single session card against an analyzed prompt and pool IDF.
 * Enforces strict hierarchy:
 *   workItem (+2000) > matchedFiles (+160..640) > bounded domain text/concept (+1..140) >
 *   tie-breakers (<= 22).
 */
export function scoreCandidateRelevance(params: {
  session: RelevanceSessionLike;
  features: CandidateFeatureAnalysis;
  promptAnalysis: PromptAnalysis;
  poolIdf: ReadonlyMap<string, number>;
  sameWorkspace: boolean;
  sameWorkItem: boolean;
  eligibleWorkspaceCount: number;
}): RelevanceScoreDetail | null {
  const { session, features, promptAnalysis, poolIdf, sameWorkspace, sameWorkItem, eligibleWorkspaceCount } = params;

  const matchedFiles: string[] = [];
  for (const tf of promptAnalysis.targetFiles) {
    if (
      session.touchedFiles.some(sf =>
        filesMatchForSession(tf, sf, sameWorkspace, promptAnalysis.workspaceDir, session.workspaceDir),
      )
    ) {
      matchedFiles.push(tf);
    }
  }
  if (!sameWorkspace && !sameWorkItem && matchedFiles.length === 0) {
    return null;
  }

  if (promptAnalysis.hasFreshIntent && !sameWorkItem) {
    return null;
  }

  const matchedKeywords: string[] = [];
  let tokenScore = 0;
  let strongDomainTokenMatches = 0;
  for (const [tok, pWeight] of promptAnalysis.tokenWeights.entries()) {
    if (features.domainTokens.has(tok)) {
      const isLowWeight = EN_LOW_WEIGHT_TOKENS.has(tok);
      if (isLowWeight && promptAnalysis.hasExplicitFileConstraint && matchedFiles.length === 0 && features.allSessionFiles.length > 0) {
        continue;
      }
      matchedKeywords.push(tok);
      const idf = poolIdf.get(tok) ?? 1;
      const base = isLowWeight ? 6 : tok.length >= 2 ? 26 : 12;
      tokenScore += Math.round(base * pWeight * idf);
      if (!isLowWeight && pWeight >= 0.5 && tok.length >= 2) {
        strongDomainTokenMatches += 1;
      }
    }
  }

  const matchedConcepts: string[] = [];
  let domainConceptScore = 0;
  let aspectMatchCount = 0;
  for (const [conceptId, pWeight] of promptAnalysis.conceptWeights.entries()) {
    if (promptAnalysis.aspectConceptSet.has(conceptId)) {
      if (features.aspectConcepts.has(conceptId)) {
        matchedConcepts.push(conceptId);
        aspectMatchCount += Math.round(6 * pWeight);
      }
      continue;
    }
    if (features.domainConcepts.has(conceptId)) {
      matchedConcepts.push(conceptId);
      const idf = poolIdf.get(conceptId) ?? 1;
      domainConceptScore += Math.round(30 * pWeight * idf);
    }
  }

  const hasDomainConceptMatch = domainConceptScore > 0;
  // Require substantive domain/file/workItem evidence before letting aspect concepts (status/progress) score.
  const hasSubstantiveMatch =
    sameWorkItem ||
    matchedFiles.length > 0 ||
    hasDomainConceptMatch ||
    strongDomainTokenMatches > 0 ||
    tokenScore >= 6;
  const conceptScore = domainConceptScore + (hasSubstantiveMatch ? Math.min(12, aspectMatchCount) : 0);

  if (!hasDomainConceptMatch && strongDomainTokenMatches === 0 && tokenScore === 0 && matchedFiles.length === 0 && !sameWorkItem) {
    // Only aspect_status concepts matched: never count generic status/progress alone as positive relevance.
    matchedConcepts.length = 0;
  }

  const hasPathOrExtFalseFriend =
    promptAnalysis.hasExplicitFileConstraint &&
    matchedFiles.length === 0 &&
    promptAnalysis.targetFiles.some(tf => {
      const tfNorm = normalizeFilePath(tf).toLowerCase();
      const tfBase = path.posix.basename(tfNorm);
      const tfStem = tfBase.replace(/\.[^.]+$/, "");
      if (!features.normalizedFileBasenames.has(tfBase) && !features.normalizedFileStems.has(tfStem)) {
        return false;
      }
      return features.allSessionFiles.some(sf => {
        if (filesMatchForSession(tf, sf, sameWorkspace, promptAnalysis.workspaceDir, session.workspaceDir)) {
          return false;
        }
        const sfBase = path.posix.basename(normalizeFilePath(sf).toLowerCase());
        const sfStem = sfBase.replace(/\.[^.]+$/, "");
        return sfBase === tfBase || sfStem === tfStem;
      });
    });
  if (hasPathOrExtFalseFriend && !sameWorkItem) {
    return null;
  }

  // Require real human-prose overlap (not pure filename-stem-to-filename-stem concept bleeding) to bypass file mismatch.
  const hasProseSupportedOverlap =
    [...promptAnalysis.proseConceptWeights.entries()].some(
      ([c, w]) => !promptAnalysis.aspectConceptSet.has(c) && w >= 0.5 && features.domainConcepts.has(c),
    ) ||
    [...promptAnalysis.proseTokenWeights.entries()].some(
      ([tok, w]) => w >= 0.5 && !EN_LOW_WEIGHT_TOKENS.has(tok) && tok.length >= 2 && features.domainTokens.has(tok),
    ) ||
    [...promptAnalysis.tokenWeights.entries()].some(
      ([tok, w]) => w >= 0.5 && !EN_LOW_WEIGHT_TOKENS.has(tok) && tok.length >= 2 && features.proseTokens.has(tok),
    );
  const hasRequestedFileMismatch =
    promptAnalysis.hasExplicitFileConstraint &&
    matchedFiles.length === 0 &&
    features.allSessionFiles.length > 0 &&
    !hasProseSupportedOverlap &&
    !promptAnalysis.hasContinuationIntent;
  if (hasRequestedFileMismatch && !sameWorkItem) {
    return null;
  }

  const boundedTextScore = Math.min(140, tokenScore + conceptScore);
  const boundedFileScore = Math.min(640, matchedFiles.length * 160);
  const relevanceScore = (sameWorkItem ? 2000 : 0) + boundedFileScore + boundedTextScore;

  const promptDomainConcepts = [...promptAnalysis.conceptWeights.entries()]
    .filter(([id, w]) => !promptAnalysis.aspectConceptSet.has(id) && w >= 0.5)
    .map(([id]) => id);
  const hasClearDomainConflict =
    promptDomainConcepts.length > 0 &&
    features.domainConcepts.size > 0 &&
    !hasDomainConceptMatch &&
    strongDomainTokenMatches === 0 &&
    matchedFiles.length === 0 &&
    !promptAnalysis.hasContinuationIntent;

  let eligibleViaContinuityOnly = false;
  let effectiveRelevanceScore = relevanceScore;
  if (relevanceScore === 0) {
    if (hasClearDomainConflict || hasRequestedFileMismatch) {
      return null;
    }
    if (eligibleWorkspaceCount >= 2) {
      if (!promptAnalysis.hasContinuationIntent) {
        return null;
      }
      // Explicit continuation ("继续") across >=2 unclear sessions: keep eligible so scheduler clarifies/resumes cleanly.
      eligibleViaContinuityOnly = true;
      effectiveRelevanceScore = 1;
    } else {
      eligibleViaContinuityOnly = true;
    }
  }

  const lifecycleBonus = session.lifecycle === "idle_open" ? 6 : session.lifecycle === "closed_recoverable" ? 3 : 1;
  const cacheBonus = session.cacheState === "hot" ? 4 : 0;
  const tieBreakerScore = (sameWorkspace ? 10 : 0) + lifecycleBonus + cacheBonus;
  const totalScore = effectiveRelevanceScore + tieBreakerScore;

  return {
    relevanceScore: effectiveRelevanceScore,
    tieBreakerScore,
    totalScore,
    matchedFiles,
    matchedKeywords: matchedKeywords.slice(0, 8),
    matchedConcepts,
    sameWorkspace,
    sameWorkItem,
    eligibleViaContinuityOnly,
  };
}

function isExplicitSyntheticSessionLike(s: RelevanceSessionLike): boolean {
  if (s.synthetic === true) return true;
  if (/^(?:__synthetic__|synthetic-|test-harness-|harness-test-)/i.test(s.sessionId.trim())) return true;
  if (/\/__synthetic__(?:\/|$)/i.test(s.workspaceDir.replace(/\\/g, "/"))) return true;
  return typeof s.lastHumanMessage === "string" && /^\[(?:synthetic-test|test-harness)\b/i.test(s.lastHumanMessage.trim());
}

/**
 * Determines whether the top two candidates tie on relevance without breaking ties by warmth/recency bias.
 * Only explicitly marked synthetic twin sessions skip clarify when their operational metadata and topic match.
 */
export function hasAmbiguousRelevanceTie(
  top1: { session: RelevanceSessionLike; relevanceScore: number; features: CandidateFeatureAnalysis },
  top2: { session: RelevanceSessionLike; relevanceScore: number; features: CandidateFeatureAnalysis },
): boolean {
  if (top1.relevanceScore <= 0 || top2.relevanceScore <= 0) return false;
  if (top1.relevanceScore !== top2.relevanceScore) return false;
  const bothSynthetic = isExplicitSyntheticSessionLike(top1.session) && isExplicitSyntheticSessionLike(top2.session);
  const sameOperationalProps =
    top1.session.cacheState === top2.session.cacheState &&
    top1.session.lifecycle === top2.session.lifecycle &&
    top1.session.lastActivityAt === top2.session.lastActivityAt;
  const sameTopicSignature =
    top1.features.normalizedTopicSignature.length > 0 &&
    top1.features.normalizedTopicSignature === top2.features.normalizedTopicSignature;
  if (bothSynthetic && sameOperationalProps && sameTopicSignature) {
    return false;
  }
  return true;
}
