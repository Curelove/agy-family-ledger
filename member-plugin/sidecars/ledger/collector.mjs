/**
 * 成员端零隐私侵入数据采集器 (v1.7.0 · 多家庭组档案 / 待入组自动起算 / 全平台零依赖)
 *
 * 严格隐私与安全边界：
 * 1. 读取本机 Antigravity 会话日志 transcript.jsonl 时，仅读取顶层纯数字 Token 计数、模型名、步数索引与时间戳，
 *    绝不读取、存储或上传任何对话正文、思考过程或工具调用参数；会话 ID 经 SHA-256 短哈希脱敏。
 * 2. 多账号识别仅调用宿主 Sidecar 注入的 127.0.0.1 本地接口（GetUserStatus），在内存中即时计算域隔离
 *    SHA-256 短指纹（20 位 hex）与本地脱敏展示串（如 ali***@example.com），明文完整邮箱绝不落盘、绝不上传。
 * 3. 读取官方配额水位时，仅调用宿主 127.0.0.1 本地接口（RetrieveUserQuotaSummary），且仅在账号校验通过时上报。
 * 4. 零外部子进程调用，永不扫描本机进程、端口、注册表、凭据库、代理配置或任何工作区文件。
 * 5. 多家庭组档案防抢绑与只读旁观铁律：已被任一档案锁定的账号指纹严禁被其他未锁号档案抢绑；
 *    切看非活跃家庭组时仅调用只读 GET /api/member/me，绝不污染服务端 last_seen_at。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import tls from "node:tls";
import crypto from "node:crypto";

export const CLIENT_VERSION = "1.7.0";
const MAX_PENDING_QUEUE = 1500;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_SCAN_BYTES_PER_POLL = 8 * 1024 * 1024;
const MAX_TRACKED_FILES = 2000;
const DISABLED_GAP_MS = 45_000;
const BOOT_GRACE_MS = 15_000;
const LS_SELF_HEAL_COOLDOWN_MS = 10 * 60 * 1000;

export const COLLECTION_STATES = {
  UNBOUND: "UNBOUND",
  ACTIVE_MATCH: "ACTIVE_MATCH",
  PENDING_JOIN: "PENDING_JOIN",
  PAUSED_ACCOUNT_MISMATCH: "PAUSED_ACCOUNT_MISMATCH",
  PAUSED_MANUAL: "PAUSED_MANUAL",
  PAUSED_IDENTITY_UNAVAILABLE: "PAUSED_IDENTITY_UNAVAILABLE",
  BLOCKED_BY_SERVER: "BLOCKED_BY_SERVER",
};

function isLoopbackHost(hostname = "") {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function isPrivateLanHost(hostname = "") {
  const h = String(hostname || "").toLowerCase();
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^0\.0\.0\.0$/.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function normalizePctLimit(val, max = 100) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const clamped = Math.min(max, Math.max(0, n));
  return Math.round(clamped * 10) / 10;
}

function sanitizeUsageRuleNote(note = "") {
  return String(note ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 180);
}

function getTierRank(tier = "") {
  const t = String(tier || "").trim().toLowerCase();
  if (t === "free") return 1;
  if (t === "pro") return 2;
  if (t === "ultra") return 3;
  return 0;
}

/**
 * 账号域隔离短指纹：sha256("agy-family-ledger:acct:v1:" + email.trim().toLowerCase()).slice(0, 20)
 */
export function computeAccountFingerprint(rawEmail = "") {
  const clean = String(rawEmail || "").trim().toLowerCase();
  if (!clean || !clean.includes("@")) return "";
  return crypto
    .createHash("sha256")
    .update(`agy-family-ledger:acct:v1:${clean}`, "utf8")
    .digest("hex")
    .slice(0, 20);
}

export function normalizeAccountHash(raw = "") {
  const clean = String(raw || "").trim().toLowerCase();
  return /^[0-9a-f]{20}$/.test(clean) ? clean : "";
}

/**
 * 本地界面脱敏邮箱显示（如 alice.demo@example.com -> ali***@example.com），严禁上传云端
 */
export function maskEmailForLocalDisplay(rawEmail = "") {
  const clean = String(rawEmail || "").trim().toLowerCase();
  const atIdx = clean.lastIndexOf("@");
  if (atIdx <= 0 || atIdx >= clean.length - 1) return "";
  const localPart = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const prefix = localPart.length <= 2 ? localPart.slice(0, 1) : localPart.slice(0, 3);
  return `${prefix}***@${domain}`;
}

export function computeRuleNoteHash(note = "") {
  const clean = sanitizeUsageRuleNote(note);
  if (!clean) return "";
  const bytes = new TextEncoder().encode(clean);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= bytes[i] ^ ((i * 31) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (h1 >>> 0).toString(16).padStart(8, "0").slice(0, 4) + (h2 >>> 0).toString(16).padStart(8, "0").slice(0, 4);
}

function fmtPctLabel(n) {
  const v = Number(n) || 0;
  return Number.isInteger(v) ? `${v}%` : `${v.toFixed(1)}%`;
}

export function formatAgreedRuleSummary(rules) {
  if (!rules || typeof rules !== "object") return "未记录初始约定";
  const floor = normalizePctLimit(rules.poolReserveFloorPct, 95);
  const cap = normalizePctLimit(rules.memberWeeklyCapPct, 100);
  const applyOwner = rules.applyCapToOwner !== false;
  const restrict3p = Boolean(rules.restrict3pForMembers);
  const note = sanitizeUsageRuleNote(rules.usageRuleNote);
  const noteHash = String(rules.usageRuleNoteHash || "").trim();

  const convParts = [];
  if (floor > 0) convParts.push(`总池剩余 ${fmtPctLabel(floor)} 时暂停非紧急任务`);
  if (cap > 0) convParts.push(`单人每周期上限 ${fmtPctLabel(cap)}（${applyOwner ? "全员同等适用" : "适用于普通成员"}）`);
  if (restrict3p) convParts.push("普通成员仅限 Gemini 池（禁用 Claude 3P）");
  if (note) convParts.push(`补充说明：${note.length > 40 ? note.slice(0, 40) + "…" : note}`);
  else if (noteHash) convParts.push("含文字补充约定");
  const convSummary = convParts.join("；");

  let base = "";
  if (rules.ledgerMode !== "prepaid") {
    base = convSummary ? "纯看板模式" : "纯看板模式（仅统计用量占比，不计费用）";
  } else {
    const g = ((Number(rules.geminiFenPerWeeklyPct) || 100) / 100).toFixed(2);
    const p = ((Number(rules.thirdPartyFenPerWeeklyPct) || 180) / 100).toFixed(2);
    base = `按量记账模式（Gemini ¥${g}/1%，Claude 3P ¥${p}/1%）`;
  }
  return convSummary ? `${base}｜约定：${convSummary}` : base;
}

/**
 * 构造含初始规则、全组使用约定、可选账号锁指纹与待入组标记的纯文本绑定码：
 * https://<domain>#<token>&v=<ruleVersion>&m=<board|prepaid>&g=<gemFen>&p=<3pFen>[&rf=...][&ah=<20hex>][&js=pending]
 */
export function buildInviteCode({
  serverUrl = "",
  memberToken = "",
  ruleVersion = 1,
  ledgerMode = "board_only",
  geminiFenPerWeeklyPct = 100,
  thirdPartyFenPerWeeklyPct = 180,
  poolReserveFloorPct = 0,
  memberWeeklyCapPct = 0,
  applyCapToOwner = true,
  restrict3pForMembers = false,
  usageRuleNote = "",
  targetAccountHash = "",
  joinStage = "active",
} = {}) {
  const cleanUrl = String(serverUrl || "").trim().replace(/\/+$/, "");
  const cleanToken = String(memberToken || "").trim();
  const modeShort = ledgerMode === "prepaid" ? "prepaid" : "board";
  const v = Math.max(1, Math.round(Number(ruleVersion) || 1));
  const g = Math.max(0, Math.round(Number(geminiFenPerWeeklyPct) || 100));
  const p = Math.max(0, Math.round(Number(thirdPartyFenPerWeeklyPct) || 180));
  const rf = normalizePctLimit(poolReserveFloorPct, 95);
  const mc = normalizePctLimit(memberWeeklyCapPct, 100);
  const ao = applyCapToOwner === false ? 0 : 1;
  const r3p = restrict3pForMembers ? 1 : 0;
  const nh = computeRuleNoteHash(usageRuleNote);
  const ah = normalizeAccountHash(targetAccountHash);
  const isPendingJoin = String(joinStage || "").trim().toLowerCase() === "pending_join";

  let frag = `${cleanToken}&v=${v}&m=${modeShort}&g=${g}&p=${p}`;
  if (rf > 0 || mc > 0 || ao === 0 || r3p === 1 || nh) {
    frag += `&rf=${rf}&mc=${mc}&ao=${ao}`;
    if (r3p === 1) frag += `&r3p=1`;
    if (nh) frag += `&nh=${nh}`;
  }
  if (ah) {
    frag += `&ah=${ah}`;
  }
  if (isPendingJoin) {
    frag += `&js=pending`;
  }
  return `${cleanUrl}#${frag}`;
}

/**
 * 解析单行纯文本绑定码（兼容旧版、v1.6 &ah= 账号指纹锁与 v1.7 &js=pending 待入组标记）
 */
export function parseInviteCode(raw = "") {
  const text = String(raw || "").trim();
  if (!text) return { ok: false, error: "请先粘贴绑定码" };
  const match = text.match(/(https?:\/\/[^\s#"'<>]+)#(agf_[A-Za-z0-9_]+)([^\s"'<>]*)/i);
  if (!match) {
    return {
      ok: false,
      error: "未识别到有效绑定码，完整格式应类似 https://域名#agf_xxxx",
    };
  }

  const rawServerUrl = match[1].replace(/\/+$/, "");
  const memberToken = match[2];
  const extraFrag = match[3] || "";

  let parsedUrl;
  try {
    parsedUrl = new URL(rawServerUrl);
  } catch {
    return { ok: false, error: "绑定码中的服务端网址格式不正确" };
  }

  const host = parsedUrl.hostname.toLowerCase();
  if (isPrivateLanHost(host)) {
    return { ok: false, error: "出于安全限制，不允许绑定到内网或保留 IP 地址" };
  }
  if (parsedUrl.protocol === "http:" && !isLoopbackHost(host)) {
    return { ok: false, error: "出于安全限制，公网服务端地址必须使用 https:// 加密连接" };
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return { ok: false, error: "仅支持 https://（或本机调试 127.0.0.1）地址" };
  }

  let agreedRules = null;
  let targetAccountHash = "";
  let joinStageHint = "";
  if (extraFrag && extraFrag.includes("=")) {
    const params = new URLSearchParams(extraFrag.replace(/^[&?]+/, ""));
    const rawAh = params.get("ah");
    if (rawAh) {
      targetAccountHash = normalizeAccountHash(rawAh);
    }
    const rawJs = String(params.get("js") || "").trim().toLowerCase();
    if (rawJs === "pending" || rawJs === "pending_join") {
      joinStageHint = "pending_join";
    }
    const rawV = Number(params.get("v"));
    const rawM = params.get("m");
    const rawG = Number(params.get("g"));
    const rawP = Number(params.get("p"));
    const rawRf = params.get("rf");
    const rawMc = params.get("mc");
    const rawAo = params.get("ao");
    const rawR3p = params.get("r3p");
    const rawNh = String(params.get("nh") || "").trim().toLowerCase();
    if (Number.isFinite(rawV) && rawV >= 1 && (rawM === "board" || rawM === "prepaid")) {
      agreedRules = {
        ruleVersion: Math.round(rawV),
        ledgerMode: rawM === "prepaid" ? "prepaid" : "board_only",
        geminiFenPerWeeklyPct: Number.isFinite(rawG) && rawG >= 0 ? Math.round(rawG) : 100,
        thirdPartyFenPerWeeklyPct: Number.isFinite(rawP) && rawP >= 0 ? Math.round(rawP) : 180,
        poolReserveFloorPct: rawRf !== null ? normalizePctLimit(rawRf, 95) : 0,
        memberWeeklyCapPct: rawMc !== null ? normalizePctLimit(rawMc, 100) : 0,
        applyCapToOwner: rawAo === "0" ? false : true,
        restrict3pForMembers: rawR3p === "1",
        usageRuleNote: "",
        usageRuleNoteHash: /^[0-9a-f]{8}$/.test(rawNh) ? rawNh : "",
        agreedAt: new Date().toISOString(),
        source: "invite_code",
      };
    }
  }

  return {
    ok: true,
    serverUrl: rawServerUrl,
    memberToken,
    agreedRules,
    targetAccountHash,
    joinStageHint,
  };
}

export function evaluateRuleMismatch(agreedRules, memberView) {
  if (!memberView || !memberView.pricing || memberView.role === "owner") {
    return { mismatch: false };
  }
  const serverPricing = memberView.pricing;
  const serverVersion = Math.max(1, Number(serverPricing.ruleVersion) || 1);
  const serverNeedsConfirm = Boolean(memberView.needsRuleConfirm);
  const isBoardOnlyChange =
    serverPricing.ledgerMode !== "prepaid" && (!agreedRules || agreedRules.ledgerMode !== "prepaid");

  if (!agreedRules) {
    if (serverNeedsConfirm) {
      return {
        mismatch: true,
        isBoardOnlyChange,
        agreedRuleVersion: Number(memberView.acceptedRuleVersion || 1),
        serverRuleVersion: serverVersion,
        agreedSummary: "入组初始规则",
        currentSummary: serverPricing.summaryText || formatAgreedRuleSummary(serverPricing),
      };
    }
    return { mismatch: false };
  }

  const localVer = Math.max(1, Number(agreedRules.ruleVersion) || 1);
  const modeDiff = agreedRules.ledgerMode !== serverPricing.ledgerMode;
  const priceDiff =
    serverPricing.ledgerMode === "prepaid" &&
    (Number(agreedRules.geminiFenPerWeeklyPct) !== Number(serverPricing.geminiFenPerWeeklyPct) ||
      Number(agreedRules.thirdPartyFenPerWeeklyPct) !== Number(serverPricing.thirdPartyFenPerWeeklyPct));

  const localFloor = normalizePctLimit(agreedRules.poolReserveFloorPct, 95);
  const serverFloor = normalizePctLimit(serverPricing.poolReserveFloorPct, 95);
  const localCap = normalizePctLimit(agreedRules.memberWeeklyCapPct, 100);
  const serverCap = normalizePctLimit(serverPricing.memberWeeklyCapPct, 100);
  const localApplyOwner = agreedRules.applyCapToOwner !== false;
  const serverApplyOwner = serverPricing.applyCapToOwner !== false;
  const localRestrict3p = Boolean(agreedRules.restrict3pForMembers);
  const serverRestrict3p = Boolean(serverPricing.restrict3pForMembers);
  const localNoteHash =
    String(agreedRules.usageRuleNoteHash || "").trim() || computeRuleNoteHash(agreedRules.usageRuleNote || "");
  const serverNoteHash =
    String(serverPricing.usageRuleNoteHash || "").trim() || computeRuleNoteHash(serverPricing.usageRuleNote || "");

  const conventionDiff =
    localFloor !== serverFloor ||
    localCap !== serverCap ||
    (serverCap > 0 && localApplyOwner !== serverApplyOwner) ||
    localRestrict3p !== serverRestrict3p ||
    localNoteHash !== serverNoteHash;

  if (serverNeedsConfirm || modeDiff || priceDiff || conventionDiff || serverVersion > localVer) {
    return {
      mismatch: true,
      isBoardOnlyChange: !modeDiff && serverPricing.ledgerMode !== "prepaid",
      agreedRuleVersion: localVer,
      serverRuleVersion: serverVersion,
      agreedSummary: formatAgreedRuleSummary(agreedRules),
      currentSummary: serverPricing.summaryText || formatAgreedRuleSummary(serverPricing),
    };
  }
  return { mismatch: false };
}

export function getDefaultStatePath(env = process.env) {
  const geminiDir = String(env?.ANTIGRAVITY_GEMINI_DIR || "").trim() || path.join(os.homedir(), ".gemini");
  return path.join(geminiDir, "agy-family-ledger-member-state.json");
}

function normalizeRootKey(p) {
  const resolved = path.resolve(String(p || ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function getDefaultTranscriptRoots(env = process.env) {
  const home = os.homedir();
  const geminiDir = String(env?.ANTIGRAVITY_GEMINI_DIR || "").trim() || path.join(home, ".gemini");
  const appDataDir = String(env?.ANTIGRAVITY_APP_DATA_DIR || "").trim();
  const candidates = [];
  if (appDataDir) {
    candidates.push(path.join(appDataDir, "brain"));
  }
  candidates.push(
    path.join(geminiDir, "antigravity", "brain"),
    path.join(geminiDir, "antigravity-ide", "brain"),
    path.join(geminiDir, "antigravity-cli", "brain")
  );
  const seen = new Set();
  const out = [];
  for (const p of candidates) {
    const resolved = path.resolve(p);
    const key = normalizeRootKey(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(resolved);
    }
  }
  return out;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

export function classifyModelPool(modelName = "") {
  const s = String(modelName || "").trim().toLowerCase();
  if (!s) return "gemini";
  if (/gemini|gemma|(?:^|[^a-z0-9])(neon|carbon|hydrogen|argon|flash|orchestrator)(?:$|[^a-z0-9])/.test(s)) {
    return "gemini";
  }
  if (
    /claude|opus|sonnet|haiku|anthropic|gpt[-_]?oss|gpt|openai|(?:^|[^a-z0-9])(o1|o3|o4)(?:$|[^a-z0-9])|deepseek|qwen|llama|mistral|^3p/.test(
      s
    )
  ) {
    return "3p";
  }
  return "3p";
}

function hashConvId(convId = "") {
  return crypto.createHash("sha256").update(String(convId || "local")).digest("hex").slice(0, 10);
}

export function deriveProfileId(serverUrl = "", memberToken = "") {
  const raw = `${String(serverUrl || "").trim().replace(/\/+$/, "")}|${String(memberToken || "").trim()}`;
  return `prof_${crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12)}`;
}

export function extractNumericUsageFromLine(line = "", convId = "", { lineOffset = 0 } = {}) {
  if (!line || !line.includes('"PLANNER_RESPONSE"')) return null;

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || obj.type !== "PLANNER_RESPONSE") return null;

  const status = String(obj.status || "").toUpperCase();
  if (status !== "DONE" && status !== "CANCELLED" && status !== "ERROR") return null;

  const meta = obj.usage && typeof obj.usage === "object" ? obj.usage : obj;
  const numVal = (k) => {
    const v = Number(obj[k] ?? meta[k]);
    return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  };

  const rawIdx = obj.step_index !== undefined ? obj.step_index : meta.step_index;
  const hasStepIdx =
    (typeof rawIdx === "number" || (typeof rawIdx === "string" && /^\d+$/.test(rawIdx))) &&
    Number.isSafeInteger(Number(rawIdx)) &&
    Number(rawIdx) >= 0;
  const stepIndex = hasStepIdx ? Number(rawIdx) : null;

  const modelName = String(obj.model || meta.model || "").trim().slice(0, 80);
  const createdAt = typeof obj.created_at === "string" ? obj.created_at : "";
  const inputTokens = numVal("input_tokens");
  const cacheReadTokens = numVal("cache_read_tokens");
  const cacheWriteTokens = numVal("cache_write_tokens");
  const thinkingTokens = numVal("thinking_tokens");
  const outputTokens = numVal("output_tokens") + thinkingTokens;

  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
    return null;
  }
  const tsMs = createdAt ? Date.parse(createdAt) : Date.now();
  const shortHash = hashConvId(convId);
  const safeOffset = Number.isFinite(Number(lineOffset)) && Number(lineOffset) >= 0 ? Math.floor(Number(lineOffset)) : 0;
  const sigInput = `${createdAt}|${inputTokens}|${cacheReadTokens}|${cacheWriteTokens}|${outputTokens}|${modelName}|${hasStepIdx ? "" : safeOffset}`;
  const sig8 = crypto.createHash("sha256").update(sigInput, "utf8").digest("hex").slice(0, 8);
  const id = hasStepIdx ? `${shortHash}:s${stepIndex}:${sig8}` : `${shortHash}:ns:${sig8}`;

  return {
    id,
    poolKey: classifyModelPool(modelName),
    modelName,
    requestCount: 1,
    uncachedInputTokens: inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    timestampMs: Number.isFinite(tsMs) ? tsMs : Date.now(),
  };
}

function peekConversationStartMs(logPath, stat) {
  let fd = null;
  try {
    fd = fs.openSync(logPath, "r");
    const head = Buffer.allocUnsafe(Math.min(1024, stat.size));
    const n = fs.readSync(fd, head, 0, head.length, 0);
    const firstStr = head.subarray(0, n).toString("utf8");
    const m = firstStr.match(/"created_at"\s*:\s*"([^"]{10,40})"/);
    if (m) {
      const parsed = Date.parse(m[1]);
      if (Number.isFinite(parsed)) return parsed;
    }
  } catch {
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  if (Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0) {
    return stat.birthtimeMs;
  }
  return stat.mtimeMs;
}

function inferKnownRootsFromOffsets(fileOffsets = {}) {
  const roots = new Set();
  for (const key of Object.keys(fileOffsets || {})) {
    const idx = key.indexOf(`${path.sep}.system_generated${path.sep}`);
    const altIdx = idx >= 0 ? idx : key.indexOf("/.system_generated/");
    if (altIdx > 0) {
      const convDir = key.slice(0, altIdx);
      const rootDir = path.dirname(convDir);
      if (rootDir) roots.add(normalizeRootKey(rootDir));
    }
  }
  return Array.from(roots);
}

function trimTrackedFileOffsets(stateObj) {
  const keys = Object.keys(stateObj.fileOffsets || {});
  if (keys.length > MAX_TRACKED_FILES) {
    for (const k of keys.slice(0, keys.length - Math.floor(MAX_TRACKED_FILES * 0.8))) {
      delete stateObj.fileOffsets[k];
    }
  }
}

export function fastForwardTranscriptOffsets(
  stateObj = {},
  transcriptRoots = null,
  { nowMs = Date.now(), anchorBeforeMs = null, onlyUntracked = false, env = process.env } = {}
) {
  const dirs = Array.isArray(transcriptRoots) ? transcriptRoots : getDefaultTranscriptRoots(env);
  if (!stateObj.fileOffsets || typeof stateObj.fileOffsets !== "object") {
    stateObj.fileOffsets = {};
  }
  if (!Array.isArray(stateObj.knownRoots)) {
    stateObj.knownRoots = inferKnownRootsFromOffsets(stateObj.fileOffsets);
  }
  const knownSet = new Set(stateObj.knownRoots.map(normalizeRootKey));
  const cutoffMs = nowMs - 48 * 3600 * 1000;
  let anchoredCount = 0;

  for (const root of dirs) {
    const rootKey = normalizeRootKey(root);
    if (!knownSet.has(rootKey)) {
      knownSet.add(rootKey);
      stateObj.knownRoots.push(rootKey);
    }
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const logPath = path.join(root, ent.name, ".system_generated", "logs", "transcript.jsonl");
      let st;
      try {
        st = fs.statSync(logPath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.mtimeMs < cutoffMs) continue;
      const key = logPath.toLowerCase();
      if (onlyUntracked && key in stateObj.fileOffsets) continue;
      if (anchorBeforeMs !== null) {
        const effectiveActivityMs =
          st.mtimeMs <= nowMs + 60_000 ? st.mtimeMs : peekConversationStartMs(logPath, st);
        if (effectiveActivityMs >= anchorBeforeMs) continue;
      }
      stateObj.fileOffsets[key] = st.size;
      anchoredCount++;
    }
  }

  trimTrackedFileOffsets(stateObj);
  return anchoredCount;
}

export function scanIncrementalTranscriptUsage(
  stateObj = {},
  transcriptRoots = null,
  { nowMs = Date.now(), env = process.env } = {}
) {
  const dirs = Array.isArray(transcriptRoots) ? transcriptRoots : getDefaultTranscriptRoots(env);

  if (!stateObj.fileOffsets || typeof stateObj.fileOffsets !== "object") {
    stateObj.fileOffsets = {};
  }
  if (!Number.isFinite(Number(stateObj.installedAtMs)) || Number(stateObj.installedAtMs) <= 0) {
    stateObj.installedAtMs = nowMs;
  }

  const hasExistingOffsets = Object.keys(stateObj.fileOffsets).length > 0;
  if (!Array.isArray(stateObj.knownRoots)) {
    if (hasExistingOffsets) {
      stateObj.knownRoots = inferKnownRootsFromOffsets(stateObj.fileOffsets);
    } else {
      stateObj.knownRoots = dirs.map(normalizeRootKey);
    }
  }
  const knownSet = new Set(stateObj.knownRoots.map(normalizeRootKey));

  const cursorMs = Math.max(
    Number(stateObj.installedAtMs) || 0,
    Number(stateObj.collectionCursorMs) || 0
  );
  const cutoffMs = nowMs - 48 * 3600 * 1000;
  const freshEvents = [];

  for (const root of dirs) {
    const rootKey = normalizeRootKey(root);
    const isNewlyMountedRoot = !knownSet.has(rootKey);
    if (isNewlyMountedRoot) {
      knownSet.add(rootKey);
      stateObj.knownRoots.push(rootKey);
    }

    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const convId = ent.name;
      const logPath = path.join(root, convId, ".system_generated", "logs", "transcript.jsonl");
      let st;
      try {
        st = fs.statSync(logPath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.mtimeMs < cutoffMs) continue;

      const key = logPath.toLowerCase();
      let offset;
      if (!(key in stateObj.fileOffsets)) {
        if (isNewlyMountedRoot) {
          stateObj.fileOffsets[key] = st.size;
          continue;
        }
        const startMs = peekConversationStartMs(logPath, st);
        if (startMs >= cursorMs - 5000) {
          offset = 0;
          stateObj.fileOffsets[key] = 0;
        } else {
          stateObj.fileOffsets[key] = st.size;
          continue;
        }
      } else {
        offset = Number(stateObj.fileOffsets[key] || 0);
        delete stateObj.fileOffsets[key];
        stateObj.fileOffsets[key] = offset;
      }

      if (st.size < offset) offset = 0;
      if (st.size === offset) continue;

      let fd = null;
      try {
        fd = fs.openSync(logPath, "r");
        let curPos = offset;
        let lineStartPos = offset;
        let scannedBytes = 0;
        const chunkBuf = Buffer.allocUnsafe(256 * 1024);
        let carryChunks = [];
        let carryLen = 0;
        let skippingOversized = false;

        while (curPos < st.size && scannedBytes < MAX_SCAN_BYTES_PER_POLL) {
          const toRead = Math.min(chunkBuf.length, st.size - curPos, MAX_SCAN_BYTES_PER_POLL - scannedBytes);
          const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, curPos);
          if (bytesRead <= 0) break;

          let sliceStart = 0;
          for (let i = 0; i < bytesRead; i++) {
            if (chunkBuf[i] === 0x0a) {
              const segLen = i - sliceStart;
              const lineEndPos = curPos + i + 1;
              if (skippingOversized) {
                skippingOversized = false;
                carryChunks = [];
                carryLen = 0;
              } else if (carryLen + segLen <= MAX_LINE_BYTES) {
                const segBuf = Buffer.from(chunkBuf.subarray(sliceStart, i));
                const fullBuf = carryChunks.length ? Buffer.concat([...carryChunks, segBuf]) : segBuf;
                const lineStr = fullBuf.toString("utf8").replace(/\r$/, "");
                const ev = extractNumericUsageFromLine(lineStr, convId, { lineOffset: lineStartPos });
                if (ev) freshEvents.push(ev);
                carryChunks = [];
                carryLen = 0;
              } else {
                carryChunks = [];
                carryLen = 0;
              }
              stateObj.fileOffsets[key] = lineEndPos;
              lineStartPos = lineEndPos;
              sliceStart = i + 1;
            }
          }

          if (sliceStart < bytesRead) {
            const remLen = bytesRead - sliceStart;
            if (!skippingOversized) {
              if (carryLen + remLen > MAX_LINE_BYTES) {
                skippingOversized = true;
                carryChunks = [];
                carryLen = 0;
              } else {
                carryChunks.push(Buffer.from(chunkBuf.subarray(sliceStart, bytesRead)));
                carryLen += remLen;
              }
            }
          }

          curPos += bytesRead;
          scannedBytes += bytesRead;
          if (skippingOversized && curPos < st.size) {
            stateObj.fileOffsets[key] = curPos;
          }
        }
      } catch {
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
      }
    }
  }

  trimTrackedFileOffsets(stateObj);
  return freshEvents;
}

export function parseQuotaSummaryResponse(resp, nowMs = Date.now()) {
  const root = resp?.response && typeof resp.response === "object" ? resp.response : resp || {};
  const buckets = [];

  if (Array.isArray(root.groups)) {
    for (const g of root.groups) {
      if (!g || !Array.isArray(g.buckets)) continue;
      for (const b of g.buckets) {
        if (b && typeof b === "object") buckets.push({ ...b, _groupName: g.displayName || "" });
      }
    }
  } else if (Array.isArray(root.buckets)) {
    for (const b of root.buckets) {
      if (b && typeof b === "object") buckets.push(b);
    }
  }

  const snapshots = [];
  const seen = new Set();
  let hasSeparateArgonPool = false;

  for (const b of buckets) {
    if (b.disabled === true) continue;
    const rawId = String(b.bucketId || "").toLowerCase();
    const gName = String(b._groupName || b.displayName || "").toLowerCase();
    if (rawId.includes("argon")) {
      hasSeparateArgonPool = true;
      continue;
    }

    const windowKey =
      b.window === "5h" || b.window === "weekly"
        ? b.window
        : rawId.endsWith("-5h")
        ? "5h"
        : rawId.endsWith("-weekly")
        ? "weekly"
        : "";
    if (!windowKey) continue;

    const poolKey = /claude|3p|third|anthropic|openai|gpt/.test(`${rawId} ${gName}`) ? "3p" : "gemini";
    const fracRaw =
      b.remainingFraction !== undefined
        ? b.remainingFraction
        : b.remaining?.remainingFraction;
    const frac = Number(fracRaw);
    if (!Number.isFinite(frac) || frac < 0 || frac > 1) continue;

    const dedupKey = `${poolKey}:${windowKey}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    snapshots.push({
      poolKey,
      windowKey,
      remainingPct: Math.round(frac * 10000) / 100,
      resetAt: typeof b.resetTime === "string" ? b.resetTime : null,
      capturedAtMs: nowMs,
    });
  }
  return { snapshots, hasSeparateArgonPool };
}

function parseLoopbackLsEndpoint(env = process.env) {
  const rawAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!rawAddr || !csrf) {
    return { ok: false, reason: "sidecar_env_unavailable" };
  }
  let port = 0;
  try {
    const parsed = new URL(/^[a-z]+:\/\//i.test(rawAddr) ? rawAddr : `http://${rawAddr}`);
    if (!isLoopbackHost(parsed.hostname)) {
      return { ok: false, reason: "non_loopback_blocked" };
    }
    port = Number(parsed.port);
  } catch {
    return { ok: false, reason: "invalid_ls_address" };
  }
  if (!Number.isInteger(port) || port <= 0) {
    return { ok: false, reason: "invalid_ls_port" };
  }
  return { ok: true, host: "127.0.0.1", port, csrf };
}

function postLocalLsRpc(endpoint, rpcPath, { timeoutMs = 5500 } = {}) {
  const body = JSON.stringify({});
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: endpoint.host,
        port: endpoint.port,
        method: "POST",
        path: rpcPath,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-codeium-csrf-token": endpoint.csrf,
          "Content-Length": Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let chunks = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (chunks += d));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolve({ ok: false, statusCode: res.statusCode || 0, code: "", reason: `http_${res.statusCode}`, data: null });
            return;
          }
          try {
            const parsed = JSON.parse(chunks || "{}");
            resolve({ ok: true, statusCode: 200, code: "", reason: "", data: parsed });
          } catch {
            resolve({ ok: false, statusCode: 200, code: "", reason: "parse_error", data: null });
          }
        });
      }
    );
    req.on("error", (err) =>
      resolve({ ok: false, statusCode: 0, code: String(err?.code || ""), reason: err?.code || err?.message || "rpc_error", data: null })
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, statusCode: 0, code: "ETIMEDOUT", reason: "timeout", data: null });
    });
    req.end(body);
  });
}

function extractAccountTierFromUserStatus(us = {}) {
  const tierObj = us?.userTier && typeof us.userTier === "object" ? us.userTier : {};
  const tierStr = `${tierObj.id || ""} ${tierObj.name || ""} ${typeof us?.userTier === "string" ? us.userTier : ""}`.toLowerCase();
  if (tierStr.includes("ultra")) return "ultra";
  if (tierStr.includes("pro")) return "pro";
  if (tierStr.includes("free") || tierStr.includes("individual") || tierStr.includes("standard")) return "free";

  const planStr = `${us?.planStatus?.planInfo?.planName || ""} ${us?.planStatus?.planInfo?.teamsTier || ""}`.toLowerCase();
  if (planStr.includes("ultra")) return "ultra";
  if (planStr.includes("pro")) return "pro";
  if (planStr.includes("free")) return "free";
  return "";
}

export async function fetchLocalUserStatus(env = process.env) {
  const ep = parseLoopbackLsEndpoint(env);
  if (!ep.ok) {
    return {
      ok: false,
      statusCode: 0,
      code: "",
      reason: ep.reason,
      loggedIn: false,
      accountHash: "",
      accountMasked: "",
      accountTier: "",
    };
  }
  const rpc = await postLocalLsRpc(ep, "/exa.language_server_pb.LanguageServerService/GetUserStatus", {
    timeoutMs: 5000,
  });
  if (!rpc.ok) {
    return {
      ok: false,
      statusCode: rpc.statusCode,
      code: rpc.code,
      reason: rpc.reason,
      loggedIn: false,
      accountHash: "",
      accountMasked: "",
      accountTier: "",
    };
  }

  const root = rpc.data && typeof rpc.data === "object" ? rpc.data : {};
  const us = root.userStatus || root.response?.userStatus || root || {};
  const rawEmail = String(us.email || us.userEmail || "").trim();
  const accountHash = computeAccountFingerprint(rawEmail);
  const accountMasked = maskEmailForLocalDisplay(rawEmail);
  const accountTier = extractAccountTierFromUserStatus(us);

  return {
    ok: true,
    statusCode: 200,
    code: "",
    reason: "",
    loggedIn: Boolean(accountHash),
    accountHash,
    accountMasked,
    accountTier,
  };
}

export async function fetchLocalQuotaSnapshots(env = process.env) {
  const ep = parseLoopbackLsEndpoint(env);
  if (!ep.ok) {
    return { ok: false, statusCode: 0, code: "", reason: ep.reason, snapshots: [], hasSeparateArgonPool: false };
  }
  const rpc = await postLocalLsRpc(ep, "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary", {
    timeoutMs: 6000,
  });
  if (!rpc.ok) {
    return {
      ok: false,
      statusCode: rpc.statusCode,
      code: rpc.code,
      reason: rpc.reason,
      snapshots: [],
      hasSeparateArgonPool: false,
    };
  }
  const parsed = parseQuotaSummaryResponse(rpc.data, Date.now());
  return {
    ok: true,
    statusCode: 200,
    code: "",
    reason: "",
    snapshots: parsed.snapshots,
    hasSeparateArgonPool: parsed.hasSeparateArgonPool,
  };
}

export class SidecarLease {
  constructor({ leasePath = "", dataDir = "", env = process.env, pollIntervalMs = 5000 } = {}) {
    const baseDir =
      dataDir ||
      String(env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR || "").trim() ||
      path.join(os.homedir(), ".gemini", "antigravity", "sidecar_data", "agy-family-ledger", "ledger", "data");
    this.leasePath = leasePath || path.join(baseDir, "active-sidecar.json");
    this.pollIntervalMs = Math.max(500, Number(pollIntervalMs) || 5000);
    this.token = "";
    this._lost = false;
    this._lostNotified = false;
    this._watcher = null;
    this._timer = null;
    this._onLostCallbacks = [];
  }

  acquire() {
    this.token = crypto.randomBytes(12).toString("hex");
    this._lost = false;
    this._lostNotified = false;
    writeJsonAtomic(this.leasePath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      token: this.token,
    });
    return this.token;
  }

  _emitLostOnce() {
    if (this._lostNotified) return;
    this._lost = true;
    this._lostNotified = true;
    const cbs = this._onLostCallbacks.splice(0);
    this.stop();
    for (const fn of cbs) {
      try {
        fn();
      } catch {}
    }
  }

  isOwner() {
    if (!this.token) return false;
    if (this._lost) {
      if (!this._lostNotified && this._onLostCallbacks.length > 0) this._emitLostOnce();
      return false;
    }
    try {
      if (!fs.existsSync(this.leasePath)) {
        this._emitLostOnce();
        return false;
      }
      const raw = fs.readFileSync(this.leasePath, "utf8").replace(/^\uFEFF/, "");
      if (!raw.trim()) return true;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.token === "string" && parsed.token !== this.token) {
        this._emitLostOnce();
        return false;
      }
      return parsed?.token === this.token;
    } catch {
      return !this._lost;
    }
  }

  _notifyLostIfNeeded() {
    if (!this.token || this._lostNotified) return;
    if (this._lost || !this.isOwner()) {
      this._emitLostOnce();
    }
  }

  watchOwnership(onLost) {
    if (typeof onLost === "function") {
      this._onLostCallbacks.push(onLost);
    }
    if (this._lost) {
      this._emitLostOnce();
      return;
    }
    if (!this._watcher) {
      try {
        fs.mkdirSync(path.dirname(this.leasePath), { recursive: true });
        this._watcher = fs.watch(path.dirname(this.leasePath), (_evt, filename) => {
          if (!filename || String(filename).includes(path.basename(this.leasePath))) {
            this._notifyLostIfNeeded();
          }
        });
        if (typeof this._watcher.unref === "function") this._watcher.unref();
        this._watcher.on("error", () => {});
      } catch {
        this._watcher = null;
      }
    }
    if (!this._timer) {
      this._timer = setInterval(() => this._notifyLostIfNeeded(), this.pollIntervalMs);
      if (typeof this._timer.unref === "function") this._timer.unref();
    }
  }

  stop() {
    if (this._watcher) {
      try {
        this._watcher.close();
      } catch {}
      this._watcher = null;
    }
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

/**
 * 零依赖 HTTPS GET/POST（支持自动识别 HTTPS_PROXY / HTTP_PROXY 或配置项 proxyUrl 通过 HTTP CONNECT 隧道出网）
 */
async function requestJson(method = "GET", endpoint = "", headers = {}, bodyObj = null, { proxyUrl = "", timeoutMs = 12000 } = {}) {
  const upperMethod = String(method || "GET").toUpperCase();
  const target = new URL(endpoint);
  const hasBody = upperMethod !== "GET" && upperMethod !== "HEAD" && bodyObj !== null && bodyObj !== undefined;
  const rawBody = hasBody ? JSON.stringify(bodyObj) : "";
  const envProxy =
    proxyUrl ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    "";

  const doDirectFetch = async () => {
    const resp = await fetch(endpoint, {
      method: upperMethod,
      headers,
      ...(hasBody ? { body: rawBody } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await resp.json().catch(() => ({}));
    return { ok: resp.ok, status: resp.status, data };
  };

  if (!envProxy || isLoopbackHost(target.hostname) || target.protocol !== "https:") {
    return await doDirectFetch();
  }

  let proxy;
  try {
    proxy = new URL(envProxy);
  } catch {
    return await doDirectFetch();
  }

  const targetPort = Number(target.port || 443);
  const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
  const proxyAuth =
    proxy.username || proxy.password
      ? "Basic " + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")
      : "";

  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { connectReq.destroy(); } catch {}
      reject(new Error("经代理连接云端超时"));
    }, timeoutMs);

    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
        ...(proxyAuth ? { "Proxy-Authorization": proxyAuth } : {}),
      },
    });

    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败 (HTTP ${res.statusCode})`));
        return;
      }
      const tlsSock = tls.connect({ socket, servername: target.hostname }, () => {
        const reqHeaderLines = [
          `${upperMethod} ${target.pathname}${target.search} HTTP/1.1`,
          `Host: ${target.host}`,
          `Connection: close`,
          ...(hasBody ? [`Content-Length: ${Buffer.byteLength(rawBody)}`] : []),
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          "",
          "",
        ].join("\r\n");
        tlsSock.write(hasBody ? reqHeaderLines + rawBody : reqHeaderLines);
      });

      const chunks = [];
      tlsSock.on("data", (d) => chunks.push(d));
      tlsSock.on("end", () => {
        clearTimeout(timer);
        try {
          const full = Buffer.concat(chunks).toString("utf8");
          const sepIdx = full.indexOf("\r\n\r\n");
          const headPart = sepIdx >= 0 ? full.slice(0, sepIdx) : full;
          let bodyPart = sepIdx >= 0 ? full.slice(sepIdx + 4) : "";
          const statusMatch = headPart.match(/^HTTP\/\d\.\d\s+(\d+)/);
          const statusCode = statusMatch ? Number(statusMatch[1]) : 500;
          if (/transfer-encoding:\s*chunked/i.test(headPart)) {
            let decoded = "";
            let pos = 0;
            while (pos < bodyPart.length) {
              const rn = bodyPart.indexOf("\r\n", pos);
              if (rn < 0) break;
              const size = parseInt(bodyPart.slice(pos, rn).trim(), 16);
              if (!Number.isFinite(size) || size <= 0) break;
              decoded += bodyPart.slice(rn + 2, rn + 2 + size);
              pos = rn + 2 + size + 2;
            }
            bodyPart = decoded;
          }
          const data = bodyPart.trim() ? JSON.parse(bodyPart) : {};
          resolve({ ok: statusCode >= 200 && statusCode < 300, status: statusCode, data });
        } catch (err) {
          reject(err);
        }
      });
      tlsSock.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    connectReq.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    connectReq.end();
  });
}

async function postJsonRequest(endpoint, headers = {}, bodyObj = {}, opts = {}) {
  return await requestJson("POST", endpoint, headers, bodyObj, opts);
}

function summarizeEventForUi(ev = {}) {
  return {
    poolKey: ev.poolKey === "3p" ? "3p" : "gemini",
    modelName: String(ev.modelName || "").slice(0, 80),
    requestCount: Math.max(1, Math.round(Number(ev.requestCount) || 1)),
    timestampMs: Number.isFinite(Number(ev.timestampMs)) ? Number(ev.timestampMs) : 0,
  };
}

function isLsHardDisconnect(res = {}) {
  if (!res || res.ok) return false;
  if (Number(res.statusCode) === 401) return true;
  if (String(res.code || "").toUpperCase() === "ECONNREFUSED") return true;
  return /ECONNREFUSED|http_401/i.test(String(res.reason || ""));
}

function stateToClientStatus(collectionState) {
  if (collectionState === COLLECTION_STATES.PENDING_JOIN) return "pending_join";
  if (collectionState === COLLECTION_STATES.PAUSED_ACCOUNT_MISMATCH) return "paused_account_mismatch";
  if (collectionState === COLLECTION_STATES.PAUSED_MANUAL) return "paused_manual";
  if (collectionState === COLLECTION_STATES.PAUSED_IDENTITY_UNAVAILABLE) return "paused_identity_unavailable";
  return "active";
}

function normalizeProfileEntry(raw = {}) {
  const serverUrl = String(raw.serverUrl || "").trim().replace(/\/+$/, "");
  const memberToken = String(raw.memberToken || "").trim();
  if (!serverUrl || !memberToken) return null;
  const rawId = String(raw.profileId || "").trim();
  const profileId = /^prof_[A-Za-z0-9_-]{4,32}$/.test(rawId)
    ? rawId
    : deriveProfileId(serverUrl, memberToken);
  const targetAccountHash = normalizeAccountHash(raw.targetAccountHash || "");
  let boundAccountHash = normalizeAccountHash(raw.boundAccountHash || "");
  let boundAccountMasked = String(raw.boundAccountMasked || "").trim().slice(0, 80);
  if (targetAccountHash && boundAccountHash && targetAccountHash !== boundAccountHash) {
    boundAccountHash = "";
    boundAccountMasked = "";
  }
  const rawJs = String(raw.joinStageHint || "").trim().toLowerCase();
  const joinStageHint = rawJs === "pending_join" ? "pending_join" : rawJs === "active" ? "active" : "";
  return {
    profileId,
    serverUrl,
    memberToken,
    label: String(raw.label || "").trim().slice(0, 60),
    memberName: String(raw.memberName || "").trim().slice(0, 60),
    agreedRules: raw.agreedRules && typeof raw.agreedRules === "object" ? raw.agreedRules : null,
    boundAccountHash,
    boundAccountMasked,
    targetAccountHash,
    joinStageHint,
    manualPaused: Boolean(raw.manualPaused),
  };
}

function createEmptyProfileState(configured = true) {
  return {
    lastMemberView: null,
    lastSyncAt: null,
    lastError: "",
    accountBlocked: null,
    lastSyncedBatch: null,
    lastLocalSnapshots: [],
    collectionState: configured ? COLLECTION_STATES.ACTIVE_MATCH : COLLECTION_STATES.UNBOUND,
    needsTransitionHeartbeat: false,
    pendingRebindFlag: false,
    joinProbe: {
      firstSeenTier: "",
      latestTier: "",
      firstSeenResetAt: "",
      latestResetAt: "",
      latestRemainingPct: null,
      guardTickCount: 0,
    },
  };
}

export class MemberLedgerCollector {
  constructor({
    configPath,
    defaultConfigPath,
    statePath = null,
    transcriptRoots = null,
    env = process.env,
    nowFn = () => Date.now(),
    fetchUserStatusImpl = null,
    fetchQuotaSnapshotsImpl = null,
    fetchQuotaImpl = null,
    onSelfHealRequested = null,
    leaseCheckFn = null,
  }) {
    this.configPath = configPath;
    this.defaultConfigPath = defaultConfigPath;
    this.env = env || process.env;
    this.nowFn = typeof nowFn === "function" ? nowFn : () => Date.now();
    this.statePath = statePath || getDefaultStatePath(this.env);
    this.transcriptRoots = transcriptRoots;
    this.fetchUserStatusImpl = fetchUserStatusImpl;
    this.fetchQuotaSnapshotsImpl = fetchQuotaSnapshotsImpl || fetchQuotaImpl;
    this.onSelfHealRequested = typeof onSelfHealRequested === "function" ? onSelfHealRequested : null;
    this.leaseCheckFn = typeof leaseCheckFn === "function" ? leaseCheckFn : () => true;

    this._bootStartMs = this.nowFn();
    this._configMtimeMs = 0;
    this._syncInFlight = null;
    this._guardInFlight = null;
    this._isSyncing = false;
    this._inSyncRun = false;
    this._consecutiveIdentityFailures = 0;
    this._consecutiveLsHardFailures = 0;
    this._lsSelfHealTriggeredThisSession = false;
    this._lastObservedAccountHash = "";
    this._activeCollectProfileId = "";
    this._currentIdentity = {
      ok: false,
      loggedIn: false,
      accountHash: "",
      accountMasked: "",
      accountTier: "",
      reason: "",
    };

    this.config = this.loadConfig();
    const nowMs = this.nowFn();
    const stateExisted = fs.existsSync(this.statePath);
    const defaultProfile = this._getViewedProfile();
    this.state = readJsonSafe(this.statePath, {
      installedAtMs: nowMs,
      collectionCursorMs: nowMs,
      lastWatchdogAtMs: 0,
      lastLsSelfHealAtMs: 0,
      deviceId: `dev_${crypto.randomBytes(6).toString("hex")}`,
      knownRoots: null,
      collectionState: defaultProfile
        ? defaultProfile.manualPaused
          ? COLLECTION_STATES.PAUSED_MANUAL
          : defaultProfile.joinStageHint === "pending_join"
            ? COLLECTION_STATES.PENDING_JOIN
            : COLLECTION_STATES.ACTIVE_MATCH
        : COLLECTION_STATES.UNBOUND,
      activeCollectProfileId: defaultProfile?.profileId || "",
      fileOffsets: {},
      pendingEvents: [],
      profileStates: {},
      lastSyncedBatch: null,
      lastSyncAt: null,
      lastError: "",
      accountBlocked: null,
      lsConnectionIssue: null,
      lastMemberView: null,
      lastLocalSnapshots: [],
    });

    if (!Number.isFinite(Number(this.state.installedAtMs)) || Number(this.state.installedAtMs) <= 0) {
      this.state.installedAtMs = nowMs;
    }
    if (!Number.isFinite(Number(this.state.collectionCursorMs)) || Number(this.state.collectionCursorMs) <= 0) {
      this.state.collectionCursorMs = Number(this.state.installedAtMs);
    }
    if (!this.state.deviceId || !/^dev_[0-9a-f]{6,24}$/i.test(String(this.state.deviceId))) {
      this.state.deviceId = `dev_${crypto.randomBytes(6).toString("hex")}`;
    }
    if (!Array.isArray(this.state.pendingEvents)) {
      this.state.pendingEvents = [];
    }
    if (!this.state.profileStates || typeof this.state.profileStates !== "object" || Array.isArray(this.state.profileStates)) {
      this.state.profileStates = {};
    }

    // 兼容旧版单档案 state.json：将顶层 lastMemberView 等状态无损迁移进 profiles[0]
    if (defaultProfile && !this.state.profileStates[defaultProfile.profileId]) {
      const migrated = createEmptyProfileState(true);
      migrated.lastMemberView = this.state.lastMemberView || null;
      migrated.lastSyncAt = this.state.lastSyncAt || null;
      migrated.lastError = this.state.lastError || "";
      migrated.accountBlocked = this.state.accountBlocked || null;
      migrated.lastSyncedBatch = this.state.lastSyncedBatch || null;
      migrated.lastLocalSnapshots = Array.isArray(this.state.lastLocalSnapshots) ? this.state.lastLocalSnapshots : [];
      migrated.collectionState = this.state.collectionState || (
        defaultProfile.manualPaused
          ? COLLECTION_STATES.PAUSED_MANUAL
          : defaultProfile.joinStageHint === "pending_join"
            ? COLLECTION_STATES.PENDING_JOIN
            : COLLECTION_STATES.ACTIVE_MATCH
      );
      this.state.profileStates[defaultProfile.profileId] = migrated;
    }

    this._activeCollectProfileId = String(this.state.activeCollectProfileId || defaultProfile?.profileId || "");
    this._syncTopLevelStateMirror();

    if (!stateExisted) {
      fastForwardTranscriptOffsets(this.state, this._resolveRoots(), {
        nowMs,
        anchorBeforeMs: nowMs - 5000,
        env: this.env,
      });
    }
    this.saveState();
  }

  _getProfileById(profileId) {
    if (!profileId || !Array.isArray(this.config?.profiles)) return null;
    return this.config.profiles.find((p) => p.profileId === profileId) || null;
  }

  _getViewedProfile() {
    const list = Array.isArray(this.config?.profiles) ? this.config.profiles : [];
    if (list.length === 0) return null;
    const found = list.find((p) => p.profileId === this.config.selectedViewProfileId);
    return found || list[0];
  }

  _getActiveCollectProfile() {
    const list = Array.isArray(this.config?.profiles) ? this.config.profiles : [];
    if (list.length === 0) return null;
    if (this._activeCollectProfileId) {
      const found = list.find((p) => p.profileId === this._activeCollectProfileId);
      if (found) return found;
    }
    return list.length === 1 ? list[0] : null;
  }

  _ensureProfileState(profileId) {
    if (!profileId) return createEmptyProfileState(false);
    if (!this.state.profileStates || typeof this.state.profileStates !== "object") {
      this.state.profileStates = {};
    }
    if (!this.state.profileStates[profileId]) {
      const p = this._getProfileById(profileId);
      const st = createEmptyProfileState(Boolean(p));
      if (p?.manualPaused) st.collectionState = COLLECTION_STATES.PAUSED_MANUAL;
      else if (p?.joinStageHint === "pending_join") st.collectionState = COLLECTION_STATES.PENDING_JOIN;
      this.state.profileStates[profileId] = st;
    }
    const ps = this.state.profileStates[profileId];
    if (!ps.joinProbe || typeof ps.joinProbe !== "object") {
      ps.joinProbe = {
        firstSeenTier: "",
        latestTier: "",
        firstSeenResetAt: "",
        latestResetAt: "",
        latestRemainingPct: null,
        guardTickCount: 0,
      };
    }
    return ps;
  }

  _syncTopLevelConfigMirror() {
    const vp = this._getViewedProfile();
    this.config.selectedViewProfileId = vp ? vp.profileId : "";
    this.config.serverUrl = vp ? vp.serverUrl : "";
    this.config.memberToken = vp ? vp.memberToken : "";
    this.config.memberName = vp ? vp.memberName : "";
    this.config.agreedRules = vp ? vp.agreedRules : null;
    this.config.boundAccountHash = vp ? vp.boundAccountHash : "";
    this.config.boundAccountMasked = vp ? vp.boundAccountMasked : "";
    this.config.targetAccountHash = vp ? vp.targetAccountHash : "";
    this.config.manualPaused = vp ? Boolean(vp.manualPaused) : false;
  }

  _syncTopLevelStateMirror() {
    const vp = this._getViewedProfile();
    if (!vp) {
      this.state.collectionState = COLLECTION_STATES.UNBOUND;
      this.state.lastMemberView = null;
      this.state.lastSyncAt = null;
      this.state.lastError = "";
      this.state.accountBlocked = null;
      this.state.lastSyncedBatch = null;
      this.state.lastLocalSnapshots = [];
      return;
    }
    const ps = this._ensureProfileState(vp.profileId);
    this.state.collectionState = ps.collectionState || COLLECTION_STATES.ACTIVE_MATCH;
    this.state.lastMemberView = ps.lastMemberView || null;
    this.state.lastSyncAt = ps.lastSyncAt || null;
    this.state.lastError = ps.lastError || "";
    this.state.accountBlocked = ps.accountBlocked || null;
    this.state.lastSyncedBatch = ps.lastSyncedBatch || null;
    this.state.lastLocalSnapshots = Array.isArray(ps.lastLocalSnapshots) ? ps.lastLocalSnapshots : [];
    this.state.activeCollectProfileId = this._activeCollectProfileId || "";
  }

  _persistConfig() {
    this._syncTopLevelConfigMirror();
    writeJsonAtomic(this.configPath, this.config);
    try {
      this._configMtimeMs = fs.statSync(this.configPath).mtimeMs;
    } catch {}
  }

  _isConfigured() {
    return Array.isArray(this.config?.profiles) && this.config.profiles.length > 0;
  }

  _resolveRoots() {
    return Array.isArray(this.transcriptRoots)
      ? this.transcriptRoots
      : getDefaultTranscriptRoots(this.env);
  }

  _computeScopeKeyForProfile(profile, activeAccountHash = "") {
    if (!profile) return "";
    return `${profile.serverUrl || ""}|${profile.memberToken || ""}|${normalizeAccountHash(activeAccountHash)}`;
  }

  _computeScopeKey(activeAccountHash = "") {
    return this._computeScopeKeyForProfile(this._getActiveCollectProfile() || this._getViewedProfile(), activeAccountHash);
  }

  _getEffectiveTargetAccountHash(profile = null) {
    const p = profile || this._getViewedProfile();
    if (!p) return "";
    const ps = this.state?.profileStates?.[p.profileId] || null;
    const mvLock = ps?.lastMemberView?.accountLock || null;
    if (mvLock?.isolationMode === "shared_owner_account" && normalizeAccountHash(mvLock.sharedAccountHash)) {
      return normalizeAccountHash(mvLock.sharedAccountHash);
    }
    const cfgTarget = normalizeAccountHash(p.targetAccountHash || "");
    if (cfgTarget) return cfgTarget;
    if (mvLock?.lockedByAdmin && normalizeAccountHash(mvLock.boundAccountHash)) {
      return normalizeAccountHash(mvLock.boundAccountHash);
    }
    const cfgBound = normalizeAccountHash(p.boundAccountHash || "");
    if (cfgBound) return cfgBound;
    if (normalizeAccountHash(mvLock?.boundAccountHash || "")) {
      return normalizeAccountHash(mvLock.boundAccountHash);
    }
    return "";
  }

  _isAccountLockedByPolicy(profile = null) {
    const p = profile || this._getViewedProfile();
    if (!p) return false;
    const ps = this.state?.profileStates?.[p.profileId] || null;
    const mvLock = ps?.lastMemberView?.accountLock || null;
    if (mvLock?.isolationMode === "shared_owner_account" && normalizeAccountHash(mvLock.sharedAccountHash)) {
      return true;
    }
    if (mvLock?.lockedByAdmin) return true;
    return false;
  }

  _isProfilePendingJoin(profile = null) {
    const p = profile || this._getViewedProfile();
    if (!p) return false;
    const ps = this.state?.profileStates?.[p.profileId] || null;
    const mv = ps?.lastMemberView || null;
    if (mv && mv.joinStage === "active") return false;
    if (mv && mv.joinStage === "pending_join") return true;
    return p.joinStageHint === "pending_join";
  }

  loadConfig() {
    const def = readJsonSafe(this.defaultConfigPath, {
      serverUrl: "",
      memberToken: "",
      memberName: "",
      proxyUrl: "",
      syncIntervalSec: 90,
      agreedRules: null,
      boundAccountHash: "",
      boundAccountMasked: "",
      targetAccountHash: "",
      manualPaused: false,
      profiles: [],
      selectedViewProfileId: "",
      followActiveAccount: true,
      autoCheckUpdates: true,
      ignoredUpdateVersion: "",
    });
    const user = readJsonSafe(this.configPath, {});
    try {
      this._configMtimeMs = fs.existsSync(this.configPath) ? fs.statSync(this.configPath).mtimeMs : 0;
    } catch {
      this._configMtimeMs = 0;
    }
    const merged = { ...def, ...user };

    const profiles = [];
    const seenIds = new Set();
    if (Array.isArray(user.profiles) && user.profiles.length > 0) {
      for (const item of user.profiles) {
        const norm = normalizeProfileEntry(item);
        if (norm && !seenIds.has(norm.profileId)) {
          seenIds.add(norm.profileId);
          profiles.push(norm);
        }
      }
    } else if (merged.serverUrl && merged.memberToken) {
      const legacy = normalizeProfileEntry({
        serverUrl: merged.serverUrl,
        memberToken: merged.memberToken,
        label: merged.label || "",
        memberName: merged.memberName || "",
        agreedRules: merged.agreedRules || null,
        boundAccountHash: merged.boundAccountHash || "",
        boundAccountMasked: merged.boundAccountMasked || "",
        targetAccountHash: merged.targetAccountHash || "",
        joinStageHint: merged.joinStageHint || "",
        manualPaused: Boolean(merged.manualPaused),
      });
      if (legacy) profiles.push(legacy);
    }

    const followActiveAccount = merged.followActiveAccount !== false;
    const rawSelected = String(merged.selectedViewProfileId || "").trim();
    const selectedViewProfileId =
      profiles.some((p) => p.profileId === rawSelected)
        ? rawSelected
        : profiles[0]?.profileId || "";

    const vp = profiles.find((p) => p.profileId === selectedViewProfileId) || profiles[0] || null;

    return {
      profiles,
      selectedViewProfileId,
      followActiveAccount,
      proxyUrl: String(merged.proxyUrl || "").trim(),
      syncIntervalSec: Math.max(30, Math.min(600, Number(merged.syncIntervalSec) || 90)),
      autoCheckUpdates: merged.autoCheckUpdates !== false,
      ignoredUpdateVersion: String(merged.ignoredUpdateVersion || "").trim().replace(/^v/i, ""),
      // 顶层镜像字段（兼容所有既有单档案读取方）
      serverUrl: vp ? vp.serverUrl : "",
      memberToken: vp ? vp.memberToken : "",
      memberName: vp ? vp.memberName : "",
      agreedRules: vp ? vp.agreedRules : null,
      boundAccountHash: vp ? vp.boundAccountHash : "",
      boundAccountMasked: vp ? vp.boundAccountMasked : "",
      targetAccountHash: vp ? vp.targetAccountHash : "",
      manualPaused: vp ? Boolean(vp.manualPaused) : false,
    };
  }

  maybeReloadConfig() {
    try {
      if (!fs.existsSync(this.configPath)) return false;
      const mtime = fs.statSync(this.configPath).mtimeMs;
      if (mtime && mtime !== this._configMtimeMs) {
        const prevSig = (this.config?.profiles || []).map((p) => p.profileId).sort().join(",");
        this.config = this.loadConfig();
        const nextSig = (this.config?.profiles || []).map((p) => p.profileId).sort().join(",");
        if (prevSig !== nextSig) {
          const validIds = new Set(this.config.profiles.map((p) => p.profileId));
          this.state.pendingEvents = (this.state.pendingEvents || []).filter(
            (e) => !e._profileId || validIds.has(e._profileId)
          );
          if (this._activeCollectProfileId && !validIds.has(this._activeCollectProfileId)) {
            this._activeCollectProfileId = "";
            this._purgeLocalQueueAndAnchor(COLLECTION_STATES.UNBOUND);
          }
          this._syncTopLevelStateMirror();
          this.saveState();
        }
        return true;
      }
    } catch {}
    return false;
  }

  _purgeLocalQueueAndAnchor(nextState = COLLECTION_STATES.UNBOUND, profileId = null) {
    const nowMs = this.nowFn();
    if (profileId) {
      this.state.pendingEvents = (this.state.pendingEvents || []).filter((e) => e._profileId !== profileId);
      const ps = this._ensureProfileState(profileId);
      ps.lastLocalSnapshots = [];
      if (Object.values(COLLECTION_STATES).includes(nextState)) {
        ps.collectionState = nextState;
      }
    } else {
      this.state.pendingEvents = [];
      this.state.lastLocalSnapshots = [];
      if (Object.values(COLLECTION_STATES).includes(nextState)) {
        this.state.collectionState = nextState;
      }
    }
    this.state.collectionCursorMs = nowMs;
    fastForwardTranscriptOffsets(this.state, this._resolveRoots(), { nowMs, env: this.env });
    this._syncTopLevelStateMirror();
    this.saveState();
  }

  /**
   * 新增或更新一条家庭组档案（支持粘贴绑定码或结构化字段）
   */
  addOrUpdateProfile(patch = {}, { selectNew = true } = {}) {
    let nextUrl = patch.serverUrl;
    let nextToken = patch.memberToken;
    let nextAgreed = patch.agreedRules !== undefined ? patch.agreedRules : undefined;
    let parsedTargetHash = undefined;
    let parsedJoinStageHint = undefined;

    if (patch.inviteCode !== undefined && String(patch.inviteCode).trim() !== "") {
      const parsed = parseInviteCode(patch.inviteCode);
      if (!parsed.ok) throw new Error(parsed.error);
      nextUrl = parsed.serverUrl;
      nextToken = parsed.memberToken;
      nextAgreed = parsed.agreedRules || null;
      parsedTargetHash = parsed.targetAccountHash || "";
      parsedJoinStageHint = parsed.joinStageHint || "";
    } else if (typeof nextUrl === "string" && nextUrl.includes("#agf_")) {
      const parsed = parseInviteCode(nextUrl);
      if (!parsed.ok) throw new Error(parsed.error);
      nextUrl = parsed.serverUrl;
      nextToken = parsed.memberToken;
      if (parsed.agreedRules) nextAgreed = parsed.agreedRules;
      parsedTargetHash = parsed.targetAccountHash || "";
      parsedJoinStageHint = parsed.joinStageHint || "";
    } else if (typeof nextUrl === "string" && nextUrl.trim()) {
      const check = parseInviteCode(`${nextUrl.trim().replace(/\/+$/, "")}#agf_check_only`);
      if (!check.ok) throw new Error(check.error);
      nextUrl = check.serverUrl;
    }

    const finalUrl = String(nextUrl || "").trim().replace(/\/+$/, "");
    const finalToken = String(nextToken || "").trim();
    if (!finalUrl || !finalToken) {
      throw new Error("请提供有效的绑定码或服务端地址与成员凭证");
    }

    if (patch.proxyUrl !== undefined) {
      const nextProxy = String(patch.proxyUrl || "").trim();
      if (nextProxy && !/^https?:\/\//i.test(nextProxy)) {
        throw new Error("代理地址需以 http:// 或 https:// 开头（例如 http://127.0.0.1:7897）");
      }
      this.config.proxyUrl = nextProxy;
    }

    const profileId = deriveProfileId(finalUrl, finalToken);
    const existingIdx = this.config.profiles.findIndex((p) => p.profileId === profileId);
    const existing = existingIdx >= 0 ? this.config.profiles[existingIdx] : null;

    const nextTargetHash =
      parsedTargetHash !== undefined
        ? normalizeAccountHash(parsedTargetHash)
        : patch.targetAccountHash !== undefined
          ? normalizeAccountHash(patch.targetAccountHash)
          : existing?.targetAccountHash || "";

    let nextBoundHash =
      patch.boundAccountHash !== undefined
        ? normalizeAccountHash(patch.boundAccountHash)
        : existing?.boundAccountHash || "";
    let nextBoundMasked =
      patch.boundAccountMasked !== undefined
        ? String(patch.boundAccountMasked || "").trim().slice(0, 80)
        : existing?.boundAccountMasked || "";
    if (nextTargetHash && nextBoundHash && nextTargetHash !== nextBoundHash) {
      nextBoundHash = "";
      nextBoundMasked = "";
    }

    const nextJoinStageHint =
      parsedJoinStageHint !== undefined
        ? parsedJoinStageHint
        : patch.joinStageHint !== undefined
          ? String(patch.joinStageHint || "").trim()
          : existing?.joinStageHint || "";

    const entry = normalizeProfileEntry({
      profileId,
      serverUrl: finalUrl,
      memberToken: finalToken,
      label: patch.label !== undefined ? patch.label : existing?.label || "",
      memberName: patch.memberName !== undefined ? patch.memberName : existing?.memberName || "",
      agreedRules: nextAgreed !== undefined ? nextAgreed : existing?.agreedRules || null,
      boundAccountHash: nextBoundHash,
      boundAccountMasked: nextBoundMasked,
      targetAccountHash: nextTargetHash,
      joinStageHint: nextJoinStageHint,
      manualPaused: patch.manualPaused !== undefined ? Boolean(patch.manualPaused) : Boolean(existing?.manualPaused),
    });

    if (existingIdx >= 0) {
      this.config.profiles[existingIdx] = entry;
    } else {
      this.config.profiles.push(entry);
    }

    if (selectNew || !this.config.selectedViewProfileId) {
      this.config.selectedViewProfileId = entry.profileId;
    }

    const ps = this._ensureProfileState(entry.profileId);
    if (!existing) {
      ps.collectionState =
        entry.joinStageHint === "pending_join"
          ? COLLECTION_STATES.PENDING_JOIN
          : COLLECTION_STATES.UNBOUND;
      const nowMs = this.nowFn();
      this.state.collectionCursorMs = nowMs;
      fastForwardTranscriptOffsets(this.state, this._resolveRoots(), { nowMs, env: this.env });
    }

    this._persistConfig();
    this._syncTopLevelStateMirror();
    this.saveState();
    return entry;
  }

  /**
   * 切换查看的家庭组档案或恢复跟随当前登录号（旁观档案仅发只读 GET /api/member/me，绝不污染 last_seen_at）
   */
  async selectProfile({ profileId = "", followActiveAccount = undefined } = {}) {
    this.maybeReloadConfig();
    if (typeof followActiveAccount === "boolean") {
      this.config.followActiveAccount = followActiveAccount;
    }
    if (profileId) {
      const target = this._getProfileById(profileId);
      if (!target) throw new Error("未找到对应的家庭组档案");
      this.config.selectedViewProfileId = target.profileId;
    } else if (followActiveAccount === true && this._activeCollectProfileId) {
      this.config.selectedViewProfileId = this._activeCollectProfileId;
    }

    this._persistConfig();
    this._syncTopLevelStateMirror();
    this.saveState();

    const vp = this._getViewedProfile();
    if (vp && vp.profileId !== this._activeCollectProfileId) {
      await this.fetchProfileReadonly(vp.profileId);
    }
    return { ok: true, state: this.getPublicState() };
  }

  /**
   * 移除指定家庭组档案并彻底净空其队列与缓存
   */
  removeProfile(profileId = "") {
    this.maybeReloadConfig();
    const targetId = profileId || this.config.selectedViewProfileId;
    if (!targetId) return this.getPublicState();

    const idx = this.config.profiles.findIndex((p) => p.profileId === targetId);
    if (idx < 0) return this.getPublicState();

    this.config.profiles.splice(idx, 1);
    delete this.state.profileStates[targetId];
    this.state.pendingEvents = (this.state.pendingEvents || []).filter((e) => e._profileId !== targetId);

    if (this._activeCollectProfileId === targetId) {
      this._activeCollectProfileId = "";
      this.state.pendingEvents = [];
      const nowMs = this.nowFn();
      this.state.collectionCursorMs = nowMs;
      fastForwardTranscriptOffsets(this.state, this._resolveRoots(), { nowMs, env: this.env });
    }

    if (this.config.selectedViewProfileId === targetId) {
      this.config.selectedViewProfileId =
        this._activeCollectProfileId || this.config.profiles[0]?.profileId || "";
    }

    this._persistConfig();
    this._syncTopLevelStateMirror();
    this.saveState();
    return this.getPublicState();
  }

  /**
   * 兼容单档案与多档案的 saveConfig：更新当前查看档案及全局设置
   */
  saveConfig(patch = {}) {
    const vp = this._getViewedProfile();
    const nextProxy =
      patch.proxyUrl !== undefined ? String(patch.proxyUrl || "").trim() : String(this.config.proxyUrl || "").trim();
    if (nextProxy && !/^https?:\/\//i.test(nextProxy)) {
      throw new Error("代理地址需以 http:// 或 https:// 开头（例如 http://127.0.0.1:7897）");
    }

    this.config.proxyUrl = nextProxy;
    if (patch.syncIntervalSec !== undefined) {
      this.config.syncIntervalSec = Math.max(30, Math.min(600, Number(patch.syncIntervalSec) || 90));
    }
    if (patch.autoCheckUpdates !== undefined) {
      this.config.autoCheckUpdates = Boolean(patch.autoCheckUpdates);
    }
    if (patch.ignoredUpdateVersion !== undefined) {
      this.config.ignoredUpdateVersion = String(patch.ignoredUpdateVersion || "").trim().replace(/^v/i, "");
    }
    if (patch.followActiveAccount !== undefined) {
      this.config.followActiveAccount = Boolean(patch.followActiveAccount);
    }

    const hasEndpointPatch =
      (patch.inviteCode !== undefined && String(patch.inviteCode).trim() !== "") ||
      patch.serverUrl !== undefined ||
      patch.memberToken !== undefined;

    if (hasEndpointPatch) {
      let nextUrl = patch.serverUrl;
      let nextToken = patch.memberToken;
      let nextAgreed = patch.agreedRules !== undefined ? patch.agreedRules : vp?.agreedRules || null;
      let parsedTargetHash = undefined;
      let parsedJoinStageHint = undefined;

      if (patch.inviteCode !== undefined && String(patch.inviteCode).trim() !== "") {
        const parsed = parseInviteCode(patch.inviteCode);
        if (!parsed.ok) throw new Error(parsed.error);
        nextUrl = parsed.serverUrl;
        nextToken = parsed.memberToken;
        nextAgreed = parsed.agreedRules || null;
        parsedTargetHash = parsed.targetAccountHash || "";
        parsedJoinStageHint = parsed.joinStageHint || "";
      } else if (typeof nextUrl === "string" && nextUrl.includes("#agf_")) {
        const parsed = parseInviteCode(nextUrl);
        if (!parsed.ok) throw new Error(parsed.error);
        nextUrl = parsed.serverUrl;
        nextToken = parsed.memberToken;
        if (parsed.agreedRules) nextAgreed = parsed.agreedRules;
        parsedTargetHash = parsed.targetAccountHash || "";
        parsedJoinStageHint = parsed.joinStageHint || "";
      } else if (typeof nextUrl === "string" && nextUrl.trim()) {
        const check = parseInviteCode(`${nextUrl.trim().replace(/\/+$/, "")}#agf_check_only`);
        if (!check.ok) throw new Error(check.error);
        nextUrl = check.serverUrl;
      }

      const finalUrl = String(nextUrl ?? vp?.serverUrl ?? "").trim().replace(/\/+$/, "");
      const finalToken = String(nextToken ?? vp?.memberToken ?? "").trim();
      const prevUrl = vp?.serverUrl || "";
      const prevToken = vp?.memberToken || "";
      const endpointChanged = finalUrl !== prevUrl || finalToken !== prevToken;

      if (finalUrl && finalToken) {
        const newProfileId = deriveProfileId(finalUrl, finalToken);
        const nextTargetHash =
          parsedTargetHash !== undefined
            ? normalizeAccountHash(parsedTargetHash)
            : patch.targetAccountHash !== undefined
              ? normalizeAccountHash(patch.targetAccountHash)
              : endpointChanged
                ? ""
                : normalizeAccountHash(vp?.targetAccountHash || "");
        let nextBoundHash =
          patch.boundAccountHash !== undefined
            ? normalizeAccountHash(patch.boundAccountHash)
            : endpointChanged
              ? ""
              : normalizeAccountHash(vp?.boundAccountHash || "");
        let nextBoundMasked =
          patch.boundAccountMasked !== undefined
            ? String(patch.boundAccountMasked || "").trim().slice(0, 80)
            : endpointChanged
              ? ""
              : String(vp?.boundAccountMasked || "").trim().slice(0, 80);
        if (nextTargetHash && nextBoundHash && nextTargetHash !== nextBoundHash) {
          nextBoundHash = "";
          nextBoundMasked = "";
        }
        const nextJoinHint =
          parsedJoinStageHint !== undefined
            ? parsedJoinStageHint
            : patch.joinStageHint !== undefined
              ? String(patch.joinStageHint || "").trim()
              : endpointChanged
                ? ""
                : vp?.joinStageHint || "";

        const updatedEntry = normalizeProfileEntry({
          profileId: newProfileId,
          serverUrl: finalUrl,
          memberToken: finalToken,
          label: patch.label !== undefined ? patch.label : endpointChanged ? "" : vp?.label || "",
          memberName: String(patch.memberName ?? (endpointChanged ? "" : vp?.memberName) ?? "").trim(),
          agreedRules: nextAgreed || null,
          boundAccountHash: nextBoundHash,
          boundAccountMasked: nextBoundMasked,
          targetAccountHash: nextTargetHash,
          joinStageHint: nextJoinHint,
          manualPaused: patch.manualPaused !== undefined ? Boolean(patch.manualPaused) : Boolean(vp?.manualPaused),
        });

        if (vp) {
          const oldId = vp.profileId;
          const dupIdx = this.config.profiles.findIndex((p) => p.profileId === newProfileId && p.profileId !== oldId);
          if (dupIdx >= 0) {
            this.config.profiles[dupIdx] = updatedEntry;
          } else {
            const curIdx = this.config.profiles.findIndex((p) => p.profileId === oldId);
            if (curIdx >= 0) this.config.profiles[curIdx] = updatedEntry;
            else this.config.profiles.push(updatedEntry);
          }
          if (endpointChanged) {
            delete this.state.profileStates[oldId];
            this.state.profileStates[newProfileId] = createEmptyProfileState(true);
            if (updatedEntry.joinStageHint === "pending_join") {
              this.state.profileStates[newProfileId].collectionState = COLLECTION_STATES.PENDING_JOIN;
            } else {
              this.state.profileStates[newProfileId].collectionState = COLLECTION_STATES.UNBOUND;
            }
            if (this._activeCollectProfileId === oldId) {
              this._activeCollectProfileId = "";
            }
            this._purgeLocalQueueAndAnchor(
              updatedEntry.joinStageHint === "pending_join" ? COLLECTION_STATES.PENDING_JOIN : COLLECTION_STATES.UNBOUND
            );
          }
        } else {
          this.config.profiles.push(updatedEntry);
          this.state.profileStates[newProfileId] = createEmptyProfileState(true);
          this.state.profileStates[newProfileId].collectionState =
            updatedEntry.joinStageHint === "pending_join"
              ? COLLECTION_STATES.PENDING_JOIN
              : COLLECTION_STATES.UNBOUND;
          this._purgeLocalQueueAndAnchor(
            updatedEntry.joinStageHint === "pending_join" ? COLLECTION_STATES.PENDING_JOIN : COLLECTION_STATES.UNBOUND
          );
        }
        this.config.selectedViewProfileId = newProfileId;
      }
    } else if (vp) {
      // 仅更新当前档案的元信息字段
      if (patch.label !== undefined) vp.label = String(patch.label || "").trim().slice(0, 60);
      if (patch.memberName !== undefined) vp.memberName = String(patch.memberName || "").trim().slice(0, 60);
      if (patch.agreedRules !== undefined) vp.agreedRules = patch.agreedRules || null;
      if (patch.targetAccountHash !== undefined) vp.targetAccountHash = normalizeAccountHash(patch.targetAccountHash);
      if (patch.boundAccountHash !== undefined) vp.boundAccountHash = normalizeAccountHash(patch.boundAccountHash);
      if (patch.boundAccountMasked !== undefined) vp.boundAccountMasked = String(patch.boundAccountMasked || "").trim().slice(0, 80);
      if (patch.joinStageHint !== undefined) vp.joinStageHint = String(patch.joinStageHint || "").trim();
      if (patch.manualPaused !== undefined) vp.manualPaused = Boolean(patch.manualPaused);
      if (vp.targetAccountHash && vp.boundAccountHash && vp.targetAccountHash !== vp.boundAccountHash) {
        vp.boundAccountHash = "";
        vp.boundAccountMasked = "";
      }
    }

    this._persistConfig();
    this._syncTopLevelStateMirror();
    this.saveState();
    return this.config;
  }

  setManualPaused(paused) {
    const nextPaused = Boolean(paused);
    const nowMs = this.nowFn();
    const target = this._getActiveCollectProfile() || this._getViewedProfile();
    if (target) {
      target.manualPaused = nextPaused;
      const ps = this._ensureProfileState(target.profileId);
      ps.collectionState = COLLECTION_STATES.PAUSED_MANUAL;
      if (nextPaused && target.profileId === this._activeCollectProfileId) {
        ps.needsTransitionHeartbeat = true;
      }
    }
    this._persistConfig();
    fastForwardTranscriptOffsets(this.state, this._resolveRoots(), { nowMs, env: this.env });
    this.state.collectionCursorMs = nowMs;
    if (!this._isConfigured()) {
      this.state.collectionState = COLLECTION_STATES.UNBOUND;
    }
    this._syncTopLevelStateMirror();
    this.saveState();
    return this.getPublicState();
  }

  async rebindToCurrentAccount() {
    this.maybeReloadConfig();
    const vp = this._getViewedProfile();
    if (!vp) throw new Error("尚未连接看板");
    if (this._isAccountLockedByPolicy(vp)) {
      throw new Error("当前家庭组账号归属由组长后台锁定，无法自行换绑");
    }
    const ls = await this._queryLocalUserStatus();
    if (!ls.ok || !ls.loggedIn || !ls.accountHash) {
      throw new Error("暂未检测到当前已登录的 Antigravity 账号，请稍后重试");
    }
    // 跨档案防抢绑校验：若其他档案已绑定该账号指纹，提示先清理原档案绑定
    const conflict = this.config.profiles.find(
      (p) => p.profileId !== vp.profileId && this._getEffectiveTargetAccountHash(p) === ls.accountHash
    );
    if (conflict) {
      throw new Error(`当前登录账号已绑定至「${conflict.label || "另一个家庭组"}」，同一账号不能同时归属两个家庭组`);
    }

    this._currentIdentity = ls;
    const nowMs = this.nowFn();
    vp.boundAccountHash = ls.accountHash;
    vp.boundAccountMasked = ls.accountMasked;
    vp.targetAccountHash = "";
    this._persistConfig();

    const ps = this._ensureProfileState(vp.profileId);
    this.state.pendingEvents = (this.state.pendingEvents || []).filter((e) => e._profileId !== vp.profileId);
    ps.lastLocalSnapshots = [];
    this.state.collectionCursorMs = nowMs;
    ps.collectionState = vp.manualPaused
      ? COLLECTION_STATES.PAUSED_MANUAL
      : this._isProfilePendingJoin(vp)
        ? COLLECTION_STATES.PENDING_JOIN
        : COLLECTION_STATES.ACTIVE_MATCH;
    ps.pendingRebindFlag = true;
    this._activeCollectProfileId = vp.profileId;
    fastForwardTranscriptOffsets(this.state, this._resolveRoots(), { nowMs, env: this.env });
    this._syncTopLevelStateMirror();
    this.saveState();
    return { ok: true, state: this.getPublicState() };
  }

  async retryIdentityCheck() {
    this._consecutiveIdentityFailures = 0;
    this._consecutiveLsHardFailures = 0;
    this.state.lsConnectionIssue = null;
    await this.tickAccountGuard();
    return await this.syncOnce();
  }

  unbind() {
    const vp = this._getViewedProfile();
    if (vp && this.config.profiles.length > 1) {
      return this.removeProfile(vp.profileId);
    }
    this.config.profiles = [];
    this.config.selectedViewProfileId = "";
    this._activeCollectProfileId = "";
    this.state.profileStates = {};
    this.state.lsConnectionIssue = null;
    this._persistConfig();
    this._purgeLocalQueueAndAnchor(COLLECTION_STATES.UNBOUND);
    return this.getPublicState();
  }

  saveState() {
    try {
      writeJsonAtomic(this.statePath, this.state);
    } catch {}
  }

  async _queryLocalUserStatus() {
    if (typeof this.fetchUserStatusImpl === "function") {
      return await this.fetchUserStatusImpl(this.env);
    }
    return await fetchLocalUserStatus(this.env);
  }

  async _queryLocalQuotaSnapshots() {
    if (typeof this.fetchQuotaSnapshotsImpl === "function") {
      return await this.fetchQuotaSnapshotsImpl(this.env);
    }
    return await fetchLocalQuotaSnapshots(this.env);
  }

  /**
   * 跨档案匹配与防空锁抢绑判定器（v1.7.0 核心铁律）：
   * 1. 先在全部档案中精确查找已锁定/已绑定指纹 === ls.accountHash 的档案 -> 若命中，绝不触碰任何其他未锁号档案；
   * 2. 若无任何档案拥有该指纹，仅允许在「当前查看的那个未锁号档案」上执行首次自动锁号（多未锁号档案绝不乱绑）。
   */
  _resolveMatchedProfile(ls) {
    const list = Array.isArray(this.config?.profiles) ? this.config.profiles : [];
    if (list.length === 0) return { profile: null, matchedByLock: false };
    if (!ls?.ok || !ls.loggedIn || !ls.accountHash) {
      return { profile: null, matchedByLock: false };
    }

    // Pass 1：精确匹配已锁/已绑档案（绝对优先，杜绝把 HashA 抢绑到其他未锁号档案）
    for (const p of list) {
      const target = this._getEffectiveTargetAccountHash(p);
      if (target && target === ls.accountHash) {
        return { profile: p, matchedByLock: true };
      }
    }

    // Pass 2：无任何档案拥有当前 accountHash -> 仅允许当前查看的未锁号档案首次自动锁号
    const vp = this._getViewedProfile();
    if (vp && !this._getEffectiveTargetAccountHash(vp) && !vp.manualPaused) {
      vp.boundAccountHash = ls.accountHash;
      vp.boundAccountMasked = ls.accountMasked;
      this._persistConfig();
      return { profile: vp, matchedByLock: false, newlyBound: true };
    }

    return { profile: null, matchedByLock: false };
  }

  async tickAccountGuard() {
    if (this._guardInFlight) {
      return await this._guardInFlight;
    }
    this._guardInFlight = this._runAccountGuard().finally(() => {
      this._guardInFlight = null;
    });
    return await this._guardInFlight;
  }

  async _runAccountGuard() {
    if (!this.leaseCheckFn()) {
      return { ok: false, reason: "lease_lost", state: this.state.collectionState, identityVerified: false };
    }
    this.maybeReloadConfig();
    const nowMs = this.nowFn();
    const roots = this._resolveRoots();
    const prevWatchdogAtMs = Number(this.state.lastWatchdogAtMs || 0);
    const hadDisabledGap = prevWatchdogAtMs > 0 && nowMs - prevWatchdogAtMs > DISABLED_GAP_MS;

    // 1. 未绑定任何家庭组档案：绝不入队，持续快进 EOF
    if (!this._isConfigured()) {
      this._activeCollectProfileId = "";
      this.state.collectionState = COLLECTION_STATES.UNBOUND;
      this.state.pendingEvents = [];
      this.state.lastLocalSnapshots = [];
      this.state.lastWatchdogAtMs = nowMs;
      fastForwardTranscriptOffsets(this.state, roots, { nowMs, env: this.env });
      this.saveState();
      return { ok: true, state: COLLECTION_STATES.UNBOUND, identityVerified: false, accountHash: "", accountTier: "" };
    }

    // 2. 查询本地 GetUserStatus（只读 127.0.0.1 回环，耗时 < 8ms）
    const ls = await this._queryLocalUserStatus();
    this._currentIdentity = ls;

    if (ls.ok) {
      this._consecutiveIdentityFailures = 0;
      this._consecutiveLsHardFailures = 0;
      this.state.lsConnectionIssue = null;
    } else if (ls.reason !== "sidecar_env_unavailable") {
      this._consecutiveIdentityFailures += 1;
      if (isLsHardDisconnect(ls)) {
        this._consecutiveLsHardFailures += 1;
      }
    } else {
      this._consecutiveIdentityFailures += 1;
    }

    // 连续 3 次本地接口 401 / ECONNREFUSED 限频自愈
    let selfHealTriggered = false;
    if (this._consecutiveLsHardFailures >= 3) {
      const lastHealMs = Number(this.state.lastLsSelfHealAtMs || 0);
      const cooldownOk = !lastHealMs || nowMs - lastHealMs >= LS_SELF_HEAL_COOLDOWN_MS;
      const isHosted = Boolean(this.env?.ANTIGRAVITY_SIDECAR_WEB_PORT);
      this.state.lsConnectionIssue = {
        atMs: nowMs,
        reason: String(ls.reason || "ls_disconnected"),
        failures: this._consecutiveLsHardFailures,
        coolingDown: !cooldownOk,
      };
      if (isHosted && cooldownOk && !this._lsSelfHealTriggeredThisSession) {
        this.state.lastLsSelfHealAtMs = nowMs;
        this._lsSelfHealTriggeredThisSession = true;
        selfHealTriggered = true;
        this.saveState();
        if (this.onSelfHealRequested) {
          this.onSelfHealRequested({ reason: ls.reason, failures: this._consecutiveLsHardFailures, nowMs });
        }
      }
    }

    const prevActiveId = this._activeCollectProfileId;
    const prevObservedHash = this._lastObservedAccountHash;
    const curHash = ls.ok && ls.loggedIn ? ls.accountHash : "";
    const curTier = ls.ok ? ls.accountTier || "" : "";
    const accountChanged = Boolean(curHash && prevObservedHash && curHash !== prevObservedHash);
    if (curHash) {
      this._lastObservedAccountHash = curHash;
    }

    // 3. 确定本轮唯一活跃采集档案（多档案防抢绑）
    let activeProfile = null;
    let identityVerified = false;
    let transientHold = false;

    if (ls.ok) {
      if (ls.loggedIn && ls.accountHash) {
        const res = this._resolveMatchedProfile(ls);
        if (res.profile) {
          activeProfile = res.profile;
          identityVerified = true;
          // 补齐本地脱敏邮箱显示串（仅在匹配成功时写入）
          if (!activeProfile.boundAccountMasked || activeProfile.boundAccountHash !== ls.accountHash) {
            activeProfile.boundAccountHash = ls.accountHash;
            activeProfile.boundAccountMasked = ls.accountMasked;
            this._persistConfig();
          }
        }
      } else {
        // GetUserStatus 成功但未登录：若仅单档案且无锁号则维持兼容
        if (this.config.profiles.length === 1 && !this._getEffectiveTargetAccountHash(this.config.profiles[0])) {
          activeProfile = this.config.profiles[0];
        }
      }
    } else {
      // GetUserStatus 读取失败
      const vp = this._getViewedProfile();
      const anyLocked = this.config.profiles.some((p) => Boolean(this._getEffectiveTargetAccountHash(p)));
      if (this._consecutiveLsHardFailures >= 3) {
        activeProfile = null;
      } else if (anyLocked || this.config.profiles.length > 1) {
        if (this._consecutiveIdentityFailures < 3 && ls.reason !== "sidecar_env_unavailable") {
          transientHold = true;
          this.state.lastWatchdogAtMs = nowMs;
          this.saveState();
          return {
            ok: true,
            state: COLLECTION_STATES.PAUSED_IDENTITY_UNAVAILABLE,
            transientHold: true,
            identityVerified: false,
            accountHash: "",
            accountTier: "",
            selfHealTriggered,
          };
        }
        activeProfile = null;
      } else if (vp) {
        // 单档案无锁且无宿主 LS 环境（兼容独立预览/测试模式）
        activeProfile = vp;
        identityVerified = false;
      }
    }

    // 4. 若原活跃档案离开激活态（如切到其他账号或切换至另一家庭组）-> 标记一次切离状态上报并锚定 EOF
    const nextActiveId = activeProfile ? activeProfile.profileId : "";
    if (prevActiveId && prevActiveId !== nextActiveId) {
      const prevPs = this._ensureProfileState(prevActiveId);
      if (prevPs.collectionState === COLLECTION_STATES.ACTIVE_MATCH) {
        prevPs.needsTransitionHeartbeat = true;
      }
      prevPs.collectionState = COLLECTION_STATES.PAUSED_ACCOUNT_MISMATCH;
      fastForwardTranscriptOffsets(this.state, roots, { nowMs, env: this.env });
      this.state.collectionCursorMs = nowMs;
    }

    this._activeCollectProfileId = nextActiveId;

    // 5. 自动聚焦当前登录号所属家庭组（仅在登录账号真实变化、首次识别或当前未选中任何档案时触发）
    if (
      activeProfile &&
      this.config.followActiveAccount !== false &&
      (accountChanged || !prevObservedHash || !this.config.selectedViewProfileId)
    ) {
      if (this.config.selectedViewProfileId !== activeProfile.profileId) {
        this.config.selectedViewProfileId = activeProfile.profileId;
        this._persistConfig();
      }
    }

    // 6. 更新非活跃档案状态
    for (const p of this.config.profiles) {
      if (activeProfile && p.profileId === activeProfile.profileId) continue;
      const ps = this._ensureProfileState(p.profileId);
      if (p.manualPaused) {
        ps.collectionState = COLLECTION_STATES.PAUSED_MANUAL;
      } else if (!ls.ok && (this._consecutiveIdentityFailures >= 3 || ls.reason === "sidecar_env_unavailable" || this._consecutiveLsHardFailures >= 3)) {
        ps.collectionState = COLLECTION_STATES.PAUSED_IDENTITY_UNAVAILABLE;
      } else if (ps.accountBlocked) {
        ps.collectionState = COLLECTION_STATES.BLOCKED_BY_SERVER;
      } else {
        ps.collectionState = COLLECTION_STATES.PAUSED_ACCOUNT_MISMATCH;
      }
    }

    // 若当前无任何匹配活跃档案 -> 绝不入队，持续快进 EOF
    if (!activeProfile) {
      const vp = this._getViewedProfile();
      const vpState = vp ? this._ensureProfileState(vp.profileId).collectionState : COLLECTION_STATES.UNBOUND;
      this.state.lastWatchdogAtMs = nowMs;
      if (vpState !== COLLECTION_STATES.BLOCKED_BY_SERVER) {
        fastForwardTranscriptOffsets(this.state, roots, { nowMs, env: this.env });
      }
      this._syncTopLevelStateMirror();
      this.saveState();
      return {
        ok: true,
        state: vpState,
        activeProfileId: "",
        identityVerified: false,
        accountHash: curHash,
        accountTier: curTier,
        selfHealTriggered,
      };
    }

    // 7. 评估唯一活跃档案的状态（手动暂停 / 服务端封禁 / 待入组快速探测 / 活跃采集）
    const activePs = this._ensureProfileState(activeProfile.profileId);
    const prevState = activePs.collectionState || COLLECTION_STATES.UNBOUND;

    if (activeProfile.manualPaused) {
      activePs.collectionState = COLLECTION_STATES.PAUSED_MANUAL;
      this.state.lastWatchdogAtMs = nowMs;
      fastForwardTranscriptOffsets(this.state, roots, { nowMs, env: this.env });
      this._syncTopLevelStateMirror();
      this.saveState();
      return {
        ok: true,
        state: COLLECTION_STATES.PAUSED_MANUAL,
        activeProfileId: activeProfile.profileId,
        identityVerified,
        accountHash: curHash,
        accountTier: curTier,
        selfHealTriggered,
      };
    }

    if (activePs.accountBlocked) {
      activePs.collectionState = COLLECTION_STATES.BLOCKED_BY_SERVER;
      this.state.lastWatchdogAtMs = nowMs;
      this._syncTopLevelStateMirror();
      this.saveState();
      return {
        ok: true,
        state: COLLECTION_STATES.BLOCKED_BY_SERVER,
        activeProfileId: activeProfile.profileId,
        identityVerified: false,
        accountHash: curHash,
        accountTier: curTier,
        selfHealTriggered,
      };
    }

    // 待入组快速本地探测（消除 90 秒空窗）
    let localJoinPromoted = false;
    if (this._isProfilePendingJoin(activeProfile)) {
      const jp = activePs.joinProbe;
      jp.guardTickCount = Number(jp.guardTickCount || 0) + 1;
      if (!jp.firstSeenTier && curTier) jp.firstSeenTier = curTier;
      if (curTier) jp.latestTier = curTier;

      const mv = activePs.lastMemberView || null;
      const targetTier = String(mv?.pricing?.effectivePlanTier || "").toLowerCase();
      const tierJumped =
        Boolean(jp.firstSeenTier && targetTier && curTier) &&
        getTierRank(jp.firstSeenTier) > 0 &&
        getTierRank(targetTier) > 0 &&
        getTierRank(jp.firstSeenTier) < getTierRank(targetTier) &&
        getTierRank(curTier) >= getTierRank(targetTier);

      let poolResetAligned = false;
      // 每第 3 次守卫（tick 1, 4, 7... 即首检 + 每 36 秒）读取一次本地水位摘要比对 gemini 周池 resetAt
      if (identityVerified && jp.guardTickCount % 3 === 1) {
        const qRes = await this._queryLocalQuotaSnapshots();
        if (this.leaseCheckFn() && qRes.ok && Array.isArray(qRes.snapshots)) {
          const gemW = qRes.snapshots.find((s) => s.poolKey === "gemini" && s.windowKey === "weekly");
          if (gemW) {
            if (!jp.firstSeenResetAt && gemW.resetAt) jp.firstSeenResetAt = gemW.resetAt;
            if (gemW.resetAt) jp.latestResetAt = gemW.resetAt;
            if (Number.isFinite(Number(gemW.remainingPct))) jp.latestRemainingPct = Number(gemW.remainingPct);
            const groupResetAt = mv?.pools?.gemini?.weekly?.resetAt || "";
            if (groupResetAt && gemW.resetAt) {
              const gMs = Date.parse(groupResetAt);
              const lMs = Date.parse(gemW.resetAt);
              if (Number.isFinite(gMs) && Number.isFinite(lMs) && Math.abs(lMs - gMs) <= 180_000) {
                poolResetAligned = true;
              }
            }
          }
        }
      }

      if (tierJumped || poolResetAligned) {
        // 本地检测到已入组：立即对入组前文件做最后一次末尾锚定并切入 ACTIVE_MATCH
        localJoinPromoted = true;
        fastForwardTranscriptOffsets(this.state, roots, { nowMs, env: this.env });
        this.state.collectionCursorMs = nowMs;
        activeProfile.joinStageHint = "active";
        this._persistConfig();
        activePs.collectionState = COLLECTION_STATES.ACTIVE_MATCH;
      } else {
        // 尚未入组：严禁采集任何对话，清空该档案待传队列，持续快进 EOF
        activePs.collectionState = COLLECTION_STATES.PENDING_JOIN;
        this.state.pendingEvents = (this.state.pendingEvents || []).filter(
          (e) => e._profileId && e._profileId !== activeProfile.profileId
        );
        this.state.lastWatchdogAtMs = nowMs;
        fastForwardTranscriptOffsets(this.state, roots, { nowMs, env: this.env });
        this._syncTopLevelStateMirror();
        this.saveState();
        return {
          ok: true,
          state: COLLECTION_STATES.PENDING_JOIN,
          activeProfileId: activeProfile.profileId,
          identityVerified,
          accountHash: curHash,
          accountTier: curTier,
          joinProbe: {
            geminiWeeklyResetAt: jp.latestResetAt || "",
            geminiWeeklyPct: jp.latestRemainingPct,
            accountTier: curTier || jp.latestTier || "",
          },
          selfHealTriggered,
        };
      }
    }

    // 8. 进入 ACTIVE_MATCH：若刚切入、跨档案切换或检测到 >45s 停摆间隙，先锚定 EOF 再采集
    if (localJoinPromoted || prevState !== COLLECTION_STATES.ACTIVE_MATCH || prevActiveId !== activeProfile.profileId) {
      fastForwardTranscriptOffsets(this.state, roots, { nowMs, env: this.env });
      this.state.collectionCursorMs = nowMs;
    } else if (hadDisabledGap) {
      const gapCutoffMs = Math.max(this._bootStartMs - BOOT_GRACE_MS, nowMs - BOOT_GRACE_MS);
      fastForwardTranscriptOffsets(this.state, roots, {
        nowMs,
        anchorBeforeMs: gapCutoffMs,
        env: this.env,
      });
      this.state.collectionCursorMs = Math.max(Number(this.state.collectionCursorMs) || 0, gapCutoffMs);
    }

    activePs.collectionState = COLLECTION_STATES.ACTIVE_MATCH;
    this.state.lastWatchdogAtMs = nowMs;

    // 9. 仅在 ACTIVE_MATCH 状态下扫描增量日志并打上 _scopeKey 与 _profileId 入队
    const fresh = scanIncrementalTranscriptUsage(this.state, roots, { nowMs, env: this.env });
    if (!Array.isArray(this.state.pendingEvents)) this.state.pendingEvents = [];
    if (fresh.length > 0) {
      const scopeKey = this._computeScopeKeyForProfile(activeProfile, curHash);
      const seenIds = new Set(this.state.pendingEvents.map((e) => e.id));
      for (const ev of fresh) {
        if (!seenIds.has(ev.id)) {
          this.state.pendingEvents.push({
            ...ev,
            _scopeKey: scopeKey,
            _profileId: activeProfile.profileId,
          });
          seenIds.add(ev.id);
        }
      }
      if (this.state.pendingEvents.length > MAX_PENDING_QUEUE) {
        this.state.pendingEvents = this.state.pendingEvents.slice(-MAX_PENDING_QUEUE);
      }
    }

    this._syncTopLevelStateMirror();
    this.saveState();

    // 若本次是在定时 12s 守卫中刚完成本地待入组自动转正，立刻异步触发一次心跳使云端同秒转正
    if (localJoinPromoted && !this._inSyncRun) {
      setTimeout(() => {
        this.syncOnce().catch(() => {});
      }, 20);
    }

    return {
      ok: true,
      state: COLLECTION_STATES.ACTIVE_MATCH,
      activeProfileId: activeProfile.profileId,
      localJoinPromoted,
      identityVerified,
      accountHash: curHash,
      accountTier: curTier,
      joinProbe: localJoinPromoted
        ? {
            geminiWeeklyResetAt: activePs.joinProbe?.latestResetAt || "",
            geminiWeeklyPct: activePs.joinProbe?.latestRemainingPct ?? null,
            accountTier: curTier || activePs.joinProbe?.latestTier || "",
          }
        : null,
      selfHealTriggered,
    };
  }

  /**
   * 非活跃家庭组纯只读旁观拉取：严格仅走 GET /api/member/me，绝不污染服务端 last_seen_at
   */
  async fetchProfileReadonly(profileId) {
    const profile = this._getProfileById(profileId);
    if (!profile) return { ok: false, error: "未找到对应档案" };
    const ps = this._ensureProfileState(profile.profileId);
    const endpoint = `${profile.serverUrl.replace(/\/+$/, "")}/api/member/me`;
    try {
      const { ok, status, data } = await requestJson(
        "GET",
        endpoint,
        {
          "User-Agent": `AgyFamilyLedger/${CLIENT_VERSION}`,
          "X-Member-Token": profile.memberToken,
        },
        null,
        { proxyUrl: this.config.proxyUrl, timeoutMs: 14000 }
      );
      if (!ok || !data?.ok) {
        throw new Error(data?.error || `只读拉取失败 (HTTP ${status})`);
      }
      const syncedAtIso = new Date(this.nowFn()).toISOString();
      ps.lastSyncAt = syncedAtIso;
      ps.lastError = "";
      ps.accountBlocked = null;
      if (data.member) {
        ps.lastMemberView = data.member;
        this._syncProfileMetaFromServer(profile, data.member);
      }
      this._syncTopLevelStateMirror();
      this.saveState();
      return { ok: true, member: data.member || null };
    } catch (err) {
      const rawMsg = String(err?.message || err);
      this._classifyProfileSyncError(ps, rawMsg);
      this._syncTopLevelStateMirror();
      this.saveState();
      return { ok: false, error: rawMsg };
    }
  }

  _classifyProfileSyncError(ps, rawMsg) {
    if (/已被组长暂停/.test(rawMsg)) {
      ps.accountBlocked = {
        kind: "paused",
        title: "账号同步已被组长暂停",
        detail: "你的成员同步状态当前处于暂停中，请先停止运行较重任务并联系组长恢复。",
      };
      ps.collectionState = COLLECTION_STATES.BLOCKED_BY_SERVER;
      ps.lastError = "";
    } else if (/凭证已停用|已停用/.test(rawMsg)) {
      ps.accountBlocked = {
        kind: "archived",
        title: "成员绑定码已停用",
        detail: "当前绑定码已被组长停用，如需继续使用请联系组长获取新绑定码并在底部「连接配置」中更换。",
      };
      ps.collectionState = COLLECTION_STATES.BLOCKED_BY_SERVER;
      ps.lastError = "";
    } else if (/无效的成员凭证/.test(rawMsg)) {
      ps.accountBlocked = {
        kind: "invalid_token",
        title: "成员绑定码已失效",
        detail: "服务端未识别当前绑定码（可能已被组长重置），请联系组长获取新绑定码并在「连接配置」中重新粘贴。",
      };
      ps.collectionState = COLLECTION_STATES.BLOCKED_BY_SERVER;
      ps.lastError = "";
    } else {
      ps.accountBlocked = null;
      const proxyHint =
        !this.config.proxyUrl && /fetch failed|timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND/i.test(rawMsg)
          ? "（若使用 *.workers.dev 且未开 TUN，可在「连接配置」中填入本地代理地址或改用自定义域名）"
          : "";
      ps.lastError = `同步暂未送达（已暂存本地队列，联网自动补传）：${rawMsg}${proxyHint}`;
    }
  }

  _syncProfileMetaFromServer(profile, member) {
    if (!profile || !member) return;
    let changed = false;
    const serverFamilyName = String(member.pricing?.familyName || "").trim();
    if (serverFamilyName && profile.label !== serverFamilyName) {
      profile.label = serverFamilyName;
      changed = true;
    }
    const serverMemberName = String(member.name || "").trim();
    if (serverMemberName && profile.memberName !== serverMemberName) {
      profile.memberName = serverMemberName;
      changed = true;
    }
    if (member.joinStage === "active" && profile.joinStageHint === "pending_join") {
      profile.joinStageHint = "active";
      changed = true;
    } else if (member.joinStage === "pending_join" && profile.joinStageHint !== "pending_join") {
      profile.joinStageHint = "pending_join";
      changed = true;
    }

    const accountLock = member.accountLock;
    if (accountLock && typeof accountLock === "object") {
      let nextTarget = "";
      if (accountLock.isolationMode === "shared_owner_account" && normalizeAccountHash(accountLock.sharedAccountHash)) {
        nextTarget = normalizeAccountHash(accountLock.sharedAccountHash);
      } else if (accountLock.lockedByAdmin && normalizeAccountHash(accountLock.boundAccountHash)) {
        nextTarget = normalizeAccountHash(accountLock.boundAccountHash);
      }
      const curTarget = normalizeAccountHash(profile.targetAccountHash || "");
      if (nextTarget !== curTarget) {
        profile.targetAccountHash = nextTarget;
        if (nextTarget && profile.boundAccountHash && profile.boundAccountHash !== nextTarget) {
          profile.boundAccountHash = "";
          profile.boundAccountMasked = "";
        }
        changed = true;
      }
    }

    if (changed) {
      this._persistConfig();
    }
  }

  getPublicState() {
    this.maybeReloadConfig();
    const vp = this._getViewedProfile();
    const vpState = vp ? this._ensureProfileState(vp.profileId) : createEmptyProfileState(false);
    const mv = vpState.lastMemberView || null;
    const ruleMismatch = evaluateRuleMismatch(vp?.agreedRules || null, mv);
    const targetHash = this._getEffectiveTargetAccountHash(vp);
    const mvLock = mv?.accountLock || null;
    const isolationMode =
      mvLock?.isolationMode === "shared_owner_account" ? "shared_owner_account" : "per_member_lock";
    const lockedByAdmin = Boolean(mvLock?.lockedByAdmin);
    const canSelfRebind =
      Boolean(vp) &&
      isolationMode === "per_member_lock" &&
      !lockedByAdmin &&
      Boolean(this._currentIdentity?.ok && this._currentIdentity?.loggedIn && this._currentIdentity?.accountHash);

    const activeProfileId = this._activeCollectProfileId || "";
    const viewedProfileId = vp ? vp.profileId : "";
    const isViewingBystander = Boolean(
      viewedProfileId && this.config.profiles.length > 1 && viewedProfileId !== activeProfileId
    );
    const pendingForViewed = (this.state.pendingEvents || []).filter(
      (e) => !e._profileId || e._profileId === viewedProfileId
    );

    return {
      configured: this._isConfigured(),
      config: {
        serverUrl: vp?.serverUrl || "",
        memberName: vp?.memberName || "",
        proxyUrl: this.config.proxyUrl || "",
        hasToken: Boolean(vp?.memberToken),
        tokenPreview: vp?.memberToken ? `${vp.memberToken.slice(0, 8)}••••` : "",
        syncIntervalSec: this.config.syncIntervalSec || 90,
        agreedRules: vp?.agreedRules || null,
        boundAccountHash: vp?.boundAccountHash || "",
        boundAccountMasked: vp?.boundAccountMasked || "",
        targetAccountHash: targetHash,
        manualPaused: Boolean(vp?.manualPaused),
        autoCheckUpdates: this.config.autoCheckUpdates !== false,
        ignoredUpdateVersion: String(this.config.ignoredUpdateVersion || ""),
      },
      multiGroup: {
        profiles: this.config.profiles.map((p) => {
          const ps = this._ensureProfileState(p.profileId);
          const pmv = ps.lastMemberView || null;
          return {
            profileId: p.profileId,
            label: p.label || pmv?.pricing?.familyName || p.memberName || "家庭组",
            memberName: p.memberName || pmv?.name || "",
            role: pmv?.role || "",
            serverUrl: p.serverUrl,
            tokenPreview: p.memberToken ? `${p.memberToken.slice(0, 8)}••••` : "",
            boundAccountHash: p.boundAccountHash || "",
            boundAccountMasked: p.boundAccountMasked || "",
            targetAccountHash: this._getEffectiveTargetAccountHash(p),
            joinStage: pmv?.joinStage || p.joinStageHint || "active",
            manualPaused: Boolean(p.manualPaused),
            isActiveCollector: p.profileId === activeProfileId,
            isViewed: p.profileId === viewedProfileId,
            collectionState: ps.collectionState || COLLECTION_STATES.UNBOUND,
            geminiWeeklyPct: pmv?.pools?.gemini?.weekly?.remainingPct ?? null,
            thirdPartyWeeklyPct: pmv?.pools?.["3p"]?.weekly?.remainingPct ?? null,
            quotaSource: pmv?.quotaSource || null,
            hasAlert: Boolean((pmv?.groupAlerts?.length || 0) > 0 || ps.lastError || ps.accountBlocked),
            lastSyncAt: ps.lastSyncAt || null,
          };
        }),
        activeCollectProfileId: activeProfileId,
        viewedProfileId,
        followActiveAccount: this.config.followActiveAccount !== false,
        isViewingBystander,
      },
      accountGuard: {
        collectionState: vpState.collectionState || (vp ? COLLECTION_STATES.ACTIVE_MATCH : COLLECTION_STATES.UNBOUND),
        collectionStatus: stateToClientStatus(vpState.collectionState),
        isolationMode,
        lockedByAdmin,
        canSelfRebind,
        identityAvailable: Boolean(this._currentIdentity?.ok),
        currentLoggedIn: Boolean(this._currentIdentity?.loggedIn),
        currentAccountHash: this._currentIdentity?.accountHash || "",
        currentAccountMasked: this._currentIdentity?.accountMasked || "",
        currentAccountTier: this._currentIdentity?.accountTier || "",
        targetAccountHash: targetHash,
        boundAccountMasked: vp?.boundAccountMasked || "",
        manualPaused: Boolean(vp?.manualPaused),
        joinStage: mv?.joinStage || vp?.joinStageHint || "active",
        joinProbe: mv?.joinProbe || vpState.joinProbe || null,
        lsConnectionIssue: this.state.lsConnectionIssue || null,
        deviceId: this.state.deviceId || "",
      },
      ruleMismatch,
      syncInFlight: Boolean(this._isSyncing),
      pendingQueueCount: pendingForViewed.length,
      pendingQueuePreview: pendingForViewed.slice(0, 6).map(summarizeEventForUi),
      lastSyncedBatch: vpState.lastSyncedBatch || null,
      lastSyncAt: vpState.lastSyncAt || null,
      lastError: vpState.lastError || "",
      accountBlocked: vpState.accountBlocked || null,
      localSnapshots: vpState.lastLocalSnapshots || [],
      memberView: mv,
      clientVersion: CLIENT_VERSION,
    };
  }

  async confirmRules() {
    this.maybeReloadConfig();
    const vp = this._getViewedProfile();
    if (!vp) throw new Error("尚未连接看板");
    const ps = this._ensureProfileState(vp.profileId);
    const endpoint = `${vp.serverUrl.replace(/\/+$/, "")}/api/member/confirm-rules`;
    const mv = ps.lastMemberView;
    const targetVer = mv?.pricing?.ruleVersion ?? null;

    const { ok, status, data } = await postJsonRequest(
      endpoint,
      {
        "User-Agent": `AgyFamilyLedger/${CLIENT_VERSION}`,
        "Content-Type": "application/json",
        "X-Member-Token": vp.memberToken,
      },
      { ruleVersion: targetVer },
      { proxyUrl: this.config.proxyUrl, timeoutMs: 12000 }
    );
    if (!ok || !data?.ok) {
      throw new Error(data?.error || `确认规则失败 (HTTP ${status})`);
    }
    if (data.member) {
      ps.lastMemberView = data.member;
      const p = data.member.pricing;
      if (p) {
        vp.agreedRules = {
          ruleVersion: Number(p.ruleVersion) || 1,
          ledgerMode: p.ledgerMode === "prepaid" ? "prepaid" : "board_only",
          geminiFenPerWeeklyPct: Number(p.geminiFenPerWeeklyPct) || 100,
          thirdPartyFenPerWeeklyPct: Number(p.thirdPartyFenPerWeeklyPct) || 180,
          poolReserveFloorPct: normalizePctLimit(p.poolReserveFloorPct, 95),
          memberWeeklyCapPct: normalizePctLimit(p.memberWeeklyCapPct, 100),
          applyCapToOwner: p.applyCapToOwner !== false,
          restrict3pForMembers: Boolean(p.restrict3pForMembers),
          usageRuleNote: sanitizeUsageRuleNote(p.usageRuleNote || ""),
          usageRuleNoteHash: String(p.usageRuleNoteHash || "") || computeRuleNoteHash(p.usageRuleNote || ""),
          agreedAt: new Date(this.nowFn()).toISOString(),
          source: "member_confirmed",
        };
        this._persistConfig();
      }
      this._syncTopLevelStateMirror();
      this.saveState();
    }
    return { ok: true, state: this.getPublicState() };
  }

  async syncOnce() {
    if (this._syncInFlight) {
      return await this._syncInFlight;
    }
    this._isSyncing = true;
    this._inSyncRun = true;
    this._syncInFlight = (async () => {
      try {
        const res = await this._runSyncOnce();
        this._isSyncing = false;
        this._inSyncRun = false;
        return { ...res, state: this.getPublicState() };
      } finally {
        this._isSyncing = false;
        this._inSyncRun = false;
        this._syncInFlight = null;
      }
    })();
    return await this._syncInFlight;
  }

  async _sendSingleTransitionHeartbeat(profile, guard) {
    const ps = this._ensureProfileState(profile.profileId);
    const endpoint = `${profile.serverUrl.replace(/\/+$/, "")}/api/member/heartbeat`;
    try {
      const { ok, data } = await postJsonRequest(
        endpoint,
        {
          "User-Agent": `AgyFamilyLedger/${CLIENT_VERSION}`,
          "Content-Type": "application/json",
          "X-Member-Token": profile.memberToken,
        },
        {
          clientVersion: CLIENT_VERSION,
          deviceId: this.state.deviceId,
          accountHash: guard.accountHash || "",
          accountTier: guard.accountTier || "",
          collectionStatus: stateToClientStatus(ps.collectionState),
          usageEvents: [],
          quotaSnapshots: [],
        },
        { proxyUrl: this.config.proxyUrl, timeoutMs: 12000 }
      );
      if (ok && data?.ok) {
        ps.needsTransitionHeartbeat = false;
        if (data.member) {
          ps.lastMemberView = data.member;
          this._syncProfileMetaFromServer(profile, data.member);
        }
      }
    } catch {
      // 切离通知失败不影响主流程
    }
  }

  async _runSyncOnce() {
    if (!this.leaseCheckFn()) {
      return { ok: false, reason: "lease_lost", state: this.getPublicState() };
    }
    this.maybeReloadConfig();

    if (!this._isConfigured()) {
      await this.tickAccountGuard();
      this.state.lastError = "尚未填写绑定码";
      this.saveState();
      return { ok: false, reason: "not_configured", state: this.getPublicState() };
    }

    // 清除查看档案的旧封禁标记以便重试探活
    const vpBefore = this._getViewedProfile();
    if (vpBefore) {
      const vps = this._ensureProfileState(vpBefore.profileId);
      if (vps.accountBlocked) vps.accountBlocked = null;
    }

    const guard = await this.tickAccountGuard();
    const activeProfile = this._getActiveCollectProfile();
    const viewedProfile = this._getViewedProfile();

    // 1. 先向刚刚切离活跃态的旧档案发送一次性状态切离通知（使旧组 90s 内可移交水位接管）
    for (const p of this.config.profiles) {
      if (activeProfile && p.profileId === activeProfile.profileId) continue;
      const ps = this._ensureProfileState(p.profileId);
      if (ps.needsTransitionHeartbeat) {
        await this._sendSingleTransitionHeartbeat(p, guard);
      }
    }

    // 2. 同步唯一活跃档案（或单档案暂停态下的状态心跳）
    let primaryOk = true;
    let primaryError = "";
    const heartbeatTarget =
      activeProfile || (this.config.profiles.length === 1 ? this.config.profiles[0] : null);

    if (heartbeatTarget) {
      const res = await this._syncActiveProfileHeartbeat(heartbeatTarget, guard);
      primaryOk = res.ok;
      primaryError = res.reason || "";
    }

    // 3. 若用户当前正在旁观查看另一个非活跃家庭组 -> 严格走只读 GET /api/member/me（零写库、不污染 last_seen_at）
    if (viewedProfile && (!heartbeatTarget || viewedProfile.profileId !== heartbeatTarget.profileId)) {
      const roRes = await this.fetchProfileReadonly(viewedProfile.profileId);
      if (!heartbeatTarget) {
        primaryOk = roRes.ok;
        primaryError = roRes.error || "";
      }
    }

    this._syncTopLevelStateMirror();
    this.saveState();
    return {
      ok: primaryOk,
      ...(primaryOk ? {} : { reason: primaryError || "sync_failed" }),
      state: this.getPublicState(),
    };
  }

  async _syncActiveProfileHeartbeat(profile, guard) {
    const ps = this._ensureProfileState(profile.profileId);
    const isActiveMatch =
      guard.activeProfileId === profile.profileId &&
      guard.state === COLLECTION_STATES.ACTIVE_MATCH &&
      !guard.transientHold;
    const isPendingJoin =
      guard.activeProfileId === profile.profileId &&
      guard.state === COLLECTION_STATES.PENDING_JOIN;
    const collectionStatus = isActiveMatch
      ? "active"
      : isPendingJoin
        ? "pending_join"
        : stateToClientStatus(ps.collectionState);

    // 水位防串号第一道防线：仅在 ACTIVE_MATCH 且身份核验通过时拉取并发送官方水位快照，拉取后二次复核身份未切号
    let quotaSnapshots = [];
    let hasSeparateArgonPool = undefined;
    if (isActiveMatch && guard.identityVerified) {
      const qRes = await this._queryLocalQuotaSnapshots();
      if (this.leaseCheckFn() && qRes.ok && Array.isArray(qRes.snapshots) && qRes.snapshots.length > 0) {
        const postLs = await this._queryLocalUserStatus();
        if (this.leaseCheckFn() && postLs.ok && postLs.loggedIn && postLs.accountHash === guard.accountHash) {
          quotaSnapshots = qRes.snapshots;
          hasSeparateArgonPool = Boolean(qRes.hasSeparateArgonPool);
          ps.lastLocalSnapshots = qRes.snapshots;
        }
      }
    }

    // 待入组态心跳附带最新本地探针（用于服务端 J1/J2/J3 判定）
    let joinProbePayload = guard.joinProbe || null;
    if (isPendingJoin && guard.identityVerified && (!joinProbePayload || !joinProbePayload.geminiWeeklyResetAt)) {
      const qRes = await this._queryLocalQuotaSnapshots();
      if (this.leaseCheckFn() && qRes.ok && Array.isArray(qRes.snapshots)) {
        const gemW = qRes.snapshots.find((s) => s.poolKey === "gemini" && s.windowKey === "weekly");
        if (gemW) {
          if (!ps.joinProbe.firstSeenResetAt && gemW.resetAt) ps.joinProbe.firstSeenResetAt = gemW.resetAt;
          if (gemW.resetAt) ps.joinProbe.latestResetAt = gemW.resetAt;
          if (Number.isFinite(Number(gemW.remainingPct))) ps.joinProbe.latestRemainingPct = Number(gemW.remainingPct);
        }
      }
      joinProbePayload = {
        geminiWeeklyResetAt: ps.joinProbe?.latestResetAt || "",
        geminiWeeklyPct: ps.joinProbe?.latestRemainingPct ?? null,
        accountTier: guard.accountTier || ps.joinProbe?.latestTier || "",
      };
    }

    const endpoint = `${profile.serverUrl.replace(/\/+$/, "")}/api/member/heartbeat`;

    try {
      let lastData = null;
      const sentEventsThisRun = [];

      if (!isActiveMatch) {
        const bodyPayload = {
          clientVersion: CLIENT_VERSION,
          deviceId: this.state.deviceId,
          accountHash: guard.accountHash || "",
          accountTier: guard.accountTier || "",
          collectionStatus,
          usageEvents: [],
          quotaSnapshots: [],
          ...(joinProbePayload ? { joinProbe: joinProbePayload } : {}),
        };
        const { ok, status, data } = await postJsonRequest(
          endpoint,
          {
            "User-Agent": `AgyFamilyLedger/${CLIENT_VERSION}`,
            "Content-Type": "application/json",
            "X-Member-Token": profile.memberToken,
          },
          bodyPayload,
          { proxyUrl: this.config.proxyUrl, timeoutMs: 18000 }
        );
        if (!ok || !data?.ok) {
          throw new Error(data?.error || `中转服务返回 HTTP ${status}`);
        }
        lastData = data;
      } else {
        const curScopeKey = this._computeScopeKeyForProfile(profile, guard.accountHash || "");
        // 发包前二次过滤：仅发送属于当前档案与当前账号上下文的记录
        const eligibleQueue = (this.state.pendingEvents || []).filter(
          (e) =>
            (!e._profileId || e._profileId === profile.profileId) &&
            (!e._scopeKey || e._scopeKey === curScopeKey)
        );
        const otherQueue = (this.state.pendingEvents || []).filter(
          (e) => e._profileId && e._profileId !== profile.profileId
        );
        let remainingEligible = eligibleQueue;

        const MAX_DRAIN_ROUNDS = 4;
        for (let round = 0; round < MAX_DRAIN_ROUNDS; round++) {
          const rawBatch = remainingEligible.slice(0, 80);
          const batchIds = new Set(rawBatch.map((e) => e.id));
          const wireBatch = rawBatch.map(({ _scopeKey: _s, _profileId: _p, ...rest }) => rest);
          const sendSnapshots = round === 0 ? quotaSnapshots : [];
          const bodyPayload = {
            clientVersion: CLIENT_VERSION,
            deviceId: this.state.deviceId,
            accountHash: guard.accountHash || "",
            accountTier: guard.accountTier || "",
            collectionStatus: "active",
            usageEvents: wireBatch,
            quotaSnapshots: sendSnapshots,
          };
          if (round === 0 && typeof hasSeparateArgonPool === "boolean") {
            bodyPayload.hasSeparateArgonPool = hasSeparateArgonPool;
          }
          if (round === 0 && ps.pendingRebindFlag) {
            bodyPayload.rebindAccount = true;
          }
          if (round === 0 && joinProbePayload) {
            bodyPayload.joinProbe = joinProbePayload;
          }

          const { ok, status, data } = await postJsonRequest(
            endpoint,
            {
              "User-Agent": `AgyFamilyLedger/${CLIENT_VERSION}`,
              "Content-Type": "application/json",
              "X-Member-Token": profile.memberToken,
            },
            bodyPayload,
            { proxyUrl: this.config.proxyUrl, timeoutMs: 25000 }
          );
          if (!ok || !data?.ok) {
            throw new Error(data?.error || `中转服务返回 HTTP ${status}`);
          }
          if (round === 0 && ps.pendingRebindFlag) {
            ps.pendingRebindFlag = false;
          }
          if (rawBatch.length > 0) sentEventsThisRun.push(...rawBatch);
          remainingEligible = remainingEligible.filter((e) => !batchIds.has(e.id));
          this.state.pendingEvents = [...otherQueue, ...remainingEligible];
          lastData = data;
          if (remainingEligible.length === 0) break;
        }
      }

      const data = lastData || {};
      const nowMs = this.nowFn();
      const syncedAtIso = new Date(nowMs).toISOString();
      ps.lastSyncAt = syncedAtIso;
      if (sentEventsThisRun.length > 0) {
        ps.lastSyncedBatch = {
          count: sentEventsThisRun.length,
          syncedAt: syncedAtIso,
          items: sentEventsThisRun.slice(-6).reverse().map(summarizeEventForUi),
        };
      }
      ps.lastError = "";
      ps.accountBlocked = null;

      if (data.member) {
        const wasPending = isPendingJoin || ps.lastMemberView?.joinStage === "pending_join";
        ps.lastMemberView = data.member;
        this._syncProfileMetaFromServer(profile, data.member);

        // 若云端刚将该成员从 pending_join 自动或手动转正为 active -> 立即锚定 EOF 从此刻起算
        if (wasPending && data.member.joinStage === "active" && !profile.manualPaused) {
          fastForwardTranscriptOffsets(this.state, this._resolveRoots(), { nowMs, env: this.env });
          this.state.collectionCursorMs = nowMs;
          ps.collectionState = COLLECTION_STATES.ACTIVE_MATCH;
        } else if (data.member.joinStage === "pending_join" && isActiveMatch) {
          // 服务端仍为待入组态 -> 退回 PENDING_JOIN 态并清空队列防误采
          this.state.pendingEvents = (this.state.pendingEvents || []).filter(
            (e) => e._profileId && e._profileId !== profile.profileId
          );
          fastForwardTranscriptOffsets(this.state, this._resolveRoots(), { nowMs, env: this.env });
          ps.collectionState = COLLECTION_STATES.PENDING_JOIN;
        }

        // 首次规则快照与同版本绑定码自动确认对齐
        if (!profile.agreedRules && data.member.pricing && data.member.role !== "owner") {
          const p = data.member.pricing;
          profile.agreedRules = {
            ruleVersion: Number(data.member.acceptedRuleVersion || p.ruleVersion || 1),
            ledgerMode: p.ledgerMode === "prepaid" ? "prepaid" : "board_only",
            geminiFenPerWeeklyPct: Number(p.geminiFenPerWeeklyPct) || 100,
            thirdPartyFenPerWeeklyPct: Number(p.thirdPartyFenPerWeeklyPct) || 180,
            poolReserveFloorPct: normalizePctLimit(p.poolReserveFloorPct, 95),
            memberWeeklyCapPct: normalizePctLimit(p.memberWeeklyCapPct, 100),
            applyCapToOwner: p.applyCapToOwner !== false,
            restrict3pForMembers: Boolean(p.restrict3pForMembers),
            usageRuleNote: sanitizeUsageRuleNote(p.usageRuleNote || ""),
            usageRuleNoteHash: String(p.usageRuleNoteHash || "") || computeRuleNoteHash(p.usageRuleNote || ""),
            agreedAt: syncedAtIso,
            source: "first_sync_snapshot",
          };
          this._persistConfig();
        } else if (profile.agreedRules && data.member.pricing && data.member.role !== "owner") {
          const p = data.member.pricing;
          const ar = profile.agreedRules;
          if (
            !ar.usageRuleNote &&
            ar.usageRuleNoteHash &&
            p.usageRuleNote &&
            computeRuleNoteHash(p.usageRuleNote) === ar.usageRuleNoteHash
          ) {
            profile.agreedRules = {
              ...ar,
              usageRuleNote: sanitizeUsageRuleNote(p.usageRuleNote),
            };
            this._persistConfig();
          }

          const checkWithoutServerFlag = evaluateRuleMismatch(profile.agreedRules, {
            ...data.member,
            needsRuleConfirm: false,
          });
          if (
            ar.source === "invite_code" &&
            data.member.needsRuleConfirm &&
            !checkWithoutServerFlag.mismatch &&
            Number(ar.ruleVersion) === Number(p.ruleVersion)
          ) {
            try {
              const confRes = await postJsonRequest(
                `${profile.serverUrl.replace(/\/+$/, "")}/api/member/confirm-rules`,
                {
                  "User-Agent": `AgyFamilyLedger/${CLIENT_VERSION}`,
                  "Content-Type": "application/json",
                  "X-Member-Token": profile.memberToken,
                },
                { ruleVersion: Number(ar.ruleVersion) },
                { proxyUrl: this.config.proxyUrl, timeoutMs: 8000 }
              );
              if (confRes.ok && confRes.data?.ok && confRes.data.member) {
                ps.lastMemberView = confRes.data.member;
              }
            } catch {}
          }
        }
      }

      // 若服务端刚下发了强制目标账号锁且与当前号不符，立即切入保护暂停态
      const postTarget = this._getEffectiveTargetAccountHash(profile);
      if (
        postTarget &&
        this._currentIdentity?.ok &&
        this._currentIdentity?.accountHash &&
        this._currentIdentity.accountHash !== postTarget &&
        !profile.manualPaused
      ) {
        ps.collectionState = COLLECTION_STATES.PAUSED_ACCOUNT_MISMATCH;
      }

      return { ok: true };
    } catch (err) {
      const rawMsg = String(err?.message || err);
      this._classifyProfileSyncError(ps, rawMsg);
      return { ok: false, reason: rawMsg || "sync_failed" };
    }
  }
}
