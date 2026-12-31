/**
 * Antigravity 家庭组共享额度看板 · 核心纯函数计算引擎 (v1.10.0)
 *
 * 设计原则：
 * 1. 所有金额使用整数「分」（100 分 = 1.00 元），避免浮点精度误差。
 * 2. Gemini 池与 Claude / 第三方 3P 池分开核算与定价（并自适应 Pro 独立 Argon 池与 Pro/Ultra 档位单位基准）。
 * 3. 多人并发使用时，按「模型倍率 × 缓存折算等效单位」分摊当次官方总池下降量，
 *    并对单人可解释上限设置合理边界，防止未装插件设备的消耗转嫁给在线成员。
 * 4. 自动识别官方配额重置（含离线跨重置周期后的新周期首段消耗）与异常锚点回退切换，绝不产生负数扣费或跨号误扣。
 * 5. 未统计消耗预警采用滚动累计窗口，既能捕捉 90 秒心跳下的持续慢速偷跑，又避免单次小抖动误报。
 * 6. 全组使用约定（总池保留底线、单人周期参考上限、适用范围与补充说明）纳入同一套规则版本锁定机制，防暗改、防双标。
 * 7. 支持主组长（owner）与组长小号/代理组长（co_owner）同享豁免与权威水位容灾；付费组自动拦截降档 Free（送中/失订）账号以防毒化水位。
 */

import { formatTemporaryPricing } from "./temporary-pricing.mjs";

export const SLICE_MS = 5 * 60 * 1000; // 5 分钟统计切片

export const ULTRA_EXPECTED_UNITS_PER_PCT = {
  gemini: 400_000,
  "3p": 250_000,
};

export const PRO_EXPECTED_UNITS_PER_PCT = {
  gemini: 80_000,
  "3p": 45_000,
};

export const DEFAULT_SETTINGS = {
  family_name: "家庭组共享额度看板",
  ledger_mode: "board_only", // 'board_only'（纯看板）| 'prepaid'（按量记账）
  rule_version: 1, // 规则版本号：每次修改记账方式、单价或全组使用约定自动 +1，成员端据此核对
  pricing_mode: "weekly_pct", // 'weekly_pct'（按周池百分比折算）| 'weighted_units'（按等效百万单位折算）
  gemini_fen_per_weekly_pct: 100, // Gemini 周池每消耗 1% = 1.00 元（仅 prepaid 模式生效）
  third_party_pricing_mode: "flat", // 'flat'（固定单价）| 'linked_gemini'（按个人 Gemini 周期用量联动分段）
  third_party_fen_per_weekly_pct: 180, // Claude 3P 周池每消耗 1% = 1.80 元（linked_gemini 模式下镜像超出段单价以兼容旧端）
  third_party_linked_sub_fen_per_pct: 60, // 联动补贴段单价（≤ 本人联动 Gemini 部分，默认 60 分 = ¥0.60/1%）
  third_party_linked_over_fen_per_pct: 120, // 单刷稀缺段单价（> 本人联动 Gemini 部分，默认 120 分 = ¥1.20/1%）
  gemini_fen_per_million_units: 80,
  third_party_fen_per_million_units: 200,
  default_low_balance_fen: 200,
  expected_units_per_pct_gemini: 400_000,
  expected_units_per_pct_3p: 250_000,
  // 多账号归属锁与套餐自适应 (v1.6.0)
  account_isolation_mode: "per_member_lock", // 'per_member_lock' | 'shared_owner_account'
  shared_account_hash: "", // 当 account_isolation_mode === 'shared_owner_account' 时生效的全组唯一 20 位账号指纹
  plan_tier: "auto", // 'auto' | 'ultra' | 'pro'
  has_separate_argon_pool: false, // 权威水位上报者是否存在独立未禁用 Argon 桶（Pro 为 true，Ultra 共享池为 false）
  // 全组共享使用约定（0 或空字符串表示不启用，不额外占用界面）
  pool_reserve_floor_pct: 0, // 总池保留底线（周剩余 %，例如 20 表示剩余降至 20% 时提醒暂停重任务）
  member_weekly_cap_pct: 0, // 单人本周期参考上限（%，例如双人组 50、三人组 30）
  apply_cap_to_owner: true, // 单人上限是否对组长本人同样生效（默认开启，成员侧边栏如实公示适用范围）
  restrict_3p_for_members: false, // 是否禁止普通成员使用 Claude 3P 池（开启后产生 3P 消耗即触发红框强警示与组长异常记录）
  owner_reclaim_enabled: false, // 是否启用组长末期余量回收约定与提醒
  owner_reclaim_hours: 24, // 距周重置前多少小时内触发余量回收提醒（1~72，默认 24）
  owner_reclaim_threshold_pct: 20, // 任意周池剩余超过多少百分比时触发回收提醒（1~95，默认 20）
  usage_rule_note: "", // 可选补充文字约定（最多 180 字）
  // 未统计掉量滚动滤波阈值（0.5% 以上进入累计窗口，累计达到提醒线才告警）
  blackhole_min_single_drop_pct: 0.5,
  blackhole_window_minutes: 15,
  blackhole_warn_missing_pct: 5.0,
  blackhole_critical_missing_pct: 15.0,
  broadcast_blackhole_to_members: true, // 检测到未统计掉量异常时同步在全体组员侧边栏顶部公示提醒（组长标为已读后撤下）
  offline_grace_minutes: 12,
  calibration_dry_run: true, // 与 ledger_mode 保持同步，兼容旧数据
  quota_snapshot_authority: "owner_with_failover", // 'owner_with_failover' | 'owner_only' | 'all_members'
  show_peer_shares_to_members: true, // 允许成员看到组内各人的本周期与近 5 小时用量（不含余额与凭证）
};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * 纯标准 JS 同步 SHA-256（零 Node 专有依赖，Worker / 浏览器 / Node 100% 一致）
 */
export function sha256HexSync(input = "") {
  const bytes = new TextEncoder().encode(String(input ?? ""));
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("");
}

/**
 * 账号域隔离短指纹：sha256("agy-family-ledger:acct:v1:" + email.trim().toLowerCase()).slice(0, 20)
 */
export function computeAccountFingerprint(rawEmail = "") {
  const clean = String(rawEmail || "").trim().toLowerCase();
  if (!clean || !clean.includes("@")) return "";
  return sha256HexSync(`agy-family-ledger:acct:v1:${clean}`).slice(0, 20);
}

export function normalizeAccountHash(raw = "") {
  const clean = String(raw || "").trim().toLowerCase();
  return /^[0-9a-f]{20}$/.test(clean) ? clean : "";
}

export function maskEmailForLocalDisplay(rawEmail = "") {
  const clean = String(rawEmail || "").trim().toLowerCase();
  const atIdx = clean.lastIndexOf("@");
  if (atIdx <= 0 || atIdx >= clean.length - 1) return "";
  const localPart = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const prefix = localPart.length <= 2 ? localPart.slice(0, 1) : localPart.slice(0, 3);
  return `${prefix}***@${domain}`;
}

export function normalizeAccountTier(raw = "") {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "ultra" || s === "pro" || s === "free") return s;
  if (/^(?:google[ _-]+ai[ _-]+)?(?:free|plus|starter)$/.test(s)) return "free";
  return "";
}

export function getPlanTierRank(raw = "") {
  const t = normalizeAccountTier(raw);
  if (t === "free") return 1;
  if (t === "pro") return 2;
  if (t === "ultra") return 3;
  return 0;
}

export function normalizeQuotaAuthority(raw = "") {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "owner_only" || s === "all_members" || s === "owner_with_failover") {
    return s;
  }
  return "owner_with_failover";
}

export function normalizeMemberRole(raw = "member") {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "owner") return "owner";
  if (s === "co_owner") return "co_owner";
  return "member";
}

export function isOwnerLikeRole(raw = "") {
  const r = normalizeMemberRole(raw);
  return r === "owner" || r === "co_owner";
}

export function normalizeJoinStage(raw = "") {
  return String(raw || "").trim().toLowerCase() === "pending_join" ? "pending_join" : "active";
}

export function normalizeCollectionStatus(raw = "") {
  const s = String(raw || "").trim().toLowerCase();
  if (
    s === "active" ||
    s === "paused_account_mismatch" ||
    s === "paused_manual" ||
    s === "paused_identity_unavailable" ||
    s === "paused_tier_degraded" ||
    s === "pending_join"
  ) {
    return s;
  }
  return "active";
}

/**
 * 同成员多设备状态聚合（v1.7.0）：
 * - 只要任意 1 台在线设备的 collectionStatus === 'active'，该成员的有效状态即为 'active'；
 * - 仅当全部在线设备均处于暂停/待入组态时，才返回最近活跃那台设备的状态；
 * - 无在线设备记录（如 v1.5.0 客户端）时回退至 fallbackStatus。
 */
export function resolveEffectiveMemberStatus(
  devicesJson = "{}",
  fallbackStatus = "active",
  nowMs = Date.now(),
  offlineGraceMs = 12 * 60 * 1000
) {
  let map = {};
  try {
    const parsed = typeof devicesJson === "string" ? JSON.parse(devicesJson || "{}") : devicesJson;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      map = parsed;
    }
  } catch {
    map = {};
  }
  const grace = Math.max(60_000, Number(offlineGraceMs) || 12 * 60 * 1000);
  const onlineEntries = [];
  for (const v of Object.values(map)) {
    if (!v || typeof v !== "object") continue;
    const seenMs = Number(v.lastSeenMs || (v.lastSeenAt ? Date.parse(v.lastSeenAt) : 0) || 0);
    if (seenMs > 0 && nowMs - seenMs <= grace) {
      onlineEntries.push({
        lastSeenMs: seenMs,
        status: normalizeCollectionStatus(v.collectionStatus || "active"),
      });
    }
  }
  if (onlineEntries.length === 0) {
    return normalizeCollectionStatus(fallbackStatus);
  }
  if (onlineEntries.some((d) => d.status === "active")) {
    return "active";
  }
  onlineEntries.sort((a, b) => b.lastSeenMs - a.lastSeenMs);
  return onlineEntries[0].status;
}

/**
 * 判断模型名是否明确命中第三方 3P 池特征（Claude / OpenAI / GPT / DeepSeek / Qwen / Llama / Mistral 等）
 */
export function isExplicit3pModel(modelName = "") {
  const s = String(modelName || "").trim().toLowerCase();
  if (!s) return false;
  return /claude|opus|sonnet|haiku|anthropic|gpt[-_]?oss|gpt|openai|(?:^|[^a-z0-9])(o1|o3|o4)(?:$|[^a-z0-9])|deepseek|qwen|llama|mistral|^3p/.test(
    s
  );
}

/**
 * 归一化模型名称所属池子：'gemini' | '3p'
 * - 空字符串、未解析的 MODEL_PLACEHOLDER_* 内部代号或命中 Gemini/Gemma/Neon/Carbon/Helium/Hydrogen/Argon/Flash/Orchestrator -> 'gemini'
 * - 明确命中第三方特征（isExplicit3pModel） -> '3p'
 * - 其他未知内部枚举默认归入 'gemini'，避免 Antigravity 新增内部代号时误触发普通成员「误用 3P」冤案
 */
export function classifyModelPool(modelName = "") {
  const s = String(modelName || "").trim().toLowerCase();
  if (!s) return "gemini";
  if (s.startsWith("model_placeholder_")) return "gemini";
  if (/gemini|gemma|(?:^|[^a-z0-9])(neon|carbon|helium|hydrogen|argon|flash|orchestrator)(?:$|[^a-z0-9])/.test(s)) {
    return "gemini";
  }
  if (isExplicit3pModel(s)) {
    return "3p";
  }
  return "gemini";
}

function nonNegNumOrDefault(val, defVal) {
  if (val === "" || val === null || val === undefined) return defVal;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : defVal;
}

/**
 * 判断是否为 Argon 模型（用于 Pro 套餐独立 Argon 桶动态隔离）
 */
export function isArgonModel(modelName = "") {
  const s = String(modelName || "").trim().toLowerCase();
  if (!s) return false;
  return /(?:^|[^a-z0-9])argon(?:$|[^a-z0-9])/.test(s);
}

/**
 * 获取模型消耗倍率（对齐 Antigravity 倍率：Carbon 3x、Opus 2x、Argon 1.5x、Sonnet 1.2x、Neon/Orchestrator 1x、Helium/Hydrogen/Flash 0.7x）
 */
export function getModelMultiplier(modelName = "") {
  const s = String(modelName || "").toLowerCase();
  if (/(?:^|[^a-z0-9])carbon(?:$|[^a-z0-9])/.test(s) || s.includes("carbon")) return 3.0;
  if (/(?:^|[^a-z0-9])opus(?:$|[^a-z0-9])/.test(s) || s.includes("opus")) return 2.0;
  if (/(?:^|[^a-z0-9])argon(?:$|[^a-z0-9])/.test(s) || s.includes("argon")) return 1.5;
  if (/(?:^|[^a-z0-9])sonnet(?:$|[^a-z0-9])/.test(s) || s.includes("sonnet")) return 1.2;
  if (
    /(?:^|[^a-z0-9])(hydrogen|helium|flash)(?:$|[^a-z0-9])/.test(s) ||
    s.includes("hydrogen") ||
    s.includes("helium") ||
    s.includes("flash")
  ) {
    return 0.7;
  }
  return 1.0;
}

/**
 * 计算单条请求的加权等效单位（输出权重更高，缓存命中权重较低）
 */
export function computeWeightedUnits({
  modelName = "",
  uncachedInputTokens = 0,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  outputTokens = 0,
} = {}) {
  const uncached = Math.max(0, Number(uncachedInputTokens) || 0);
  const cacheRead = Math.max(0, Number(cacheReadTokens) || 0);
  const cacheWrite = Math.max(0, Number(cacheWriteTokens) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  const base = uncached * 1.0 + cacheWrite * 1.25 + cacheRead * 0.1 + output * 4.0;
  return Math.round(base * getModelMultiplier(modelName) * 100) / 100;
}

/**
 * 把任意 UTC 毫秒时间戳对齐到 5 分钟切片起点
 */
export function alignSliceStartMs(tsMs = Date.now()) {
  const n = Number(tsMs);
  const safe = Number.isFinite(n) && n > 0 ? n : Date.now();
  return Math.floor(safe / SLICE_MS) * SLICE_MS;
}

/**
 * 根据 resetAt 推导稳定的周周期标识（reset:YYYY-MM-DD 或 ISO 周）
 */
export function deriveWeekBucket(resetAt = "", nowMs = Date.now()) {
  if (typeof resetAt === "string" && /^\d{4}-\d{2}-\d{2}T/.test(resetAt)) {
    return `reset:${resetAt.slice(0, 10)}`;
  }
  const d = new Date(nowMs);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + yearStart.getUTCDay() + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * 归一化百分比上限/底线值（0 表示不启用，最多保留 1 位小数）
 */
export function normalizePctLimit(val, max = 100) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const clamped = Math.min(max, Math.max(0, n));
  return Math.round(clamped * 10) / 10;
}

/**
 * 清洗全组补充约定文字（单行、最多 180 字）
 */
export function sanitizeUsageRuleNote(note = "") {
  return String(note ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 180);
}

/**
 * 纯标准 JS 同步短指纹（零 Node 专有依赖，Worker 与成员端算法完全一致，用于绑定码防暗改校验）
 */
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

export function normalizeThirdPartyPricingMode(raw = "flat") {
  return String(raw || "").trim().toLowerCase() === "linked_gemini" ? "linked_gemini" : "flat";
}

export function normalizeOwnerReclaimHours(val = 24) {
  if (val === "" || val === null || val === undefined) return 24;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 24;
  return Math.min(72, Math.max(1, Math.round(n)));
}

export function normalizeOwnerReclaimThresholdPct(val = 20) {
  if (val === "" || val === null || val === undefined) return 20;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 20;
  return Math.round(Math.min(95, Math.max(1, n)) * 10) / 10;
}

/**
 * Claude 3P 按本人周期 Gemini 用量联动分段计费纯函数（口径 A1）：
 * - ≤ linkedGeminiPct 的部分按补贴段单价 subFenPerPct 计费；
 * - 超出部分按单刷稀缺段单价 overFenPerPct 计费。
 */
export function computeLinked3pTargetCharge({
  cum3pPct = 0,
  linkedGeminiPct = 0,
  subFenPerPct = 60,
  overFenPerPct = 120,
} = {}) {
  const c = Math.max(0, Number(cum3pPct) || 0);
  const g = Math.max(0, Number(linkedGeminiPct) || 0);
  const subRate = nonNegNumOrDefault(subFenPerPct, 60);
  const overRate = nonNegNumOrDefault(overFenPerPct, 120);
  const subPct = Math.round(Math.min(c, g) * 1000) / 1000;
  const overPct = Math.round(Math.max(0, c - subPct) * 1000) / 1000;
  const targetChargeFen = Math.round(subPct * subRate + overPct * overRate);
  return { subPct, overPct, targetChargeFen };
}

function parseTemplatePriceFen(val, defVal) {
  if (val === undefined || val === null || val === "") return defVal;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error("单价必须为不小于 0 的有效数值");
  }
  return Math.min(10_000_000, Math.round(n));
}

function parseStrictBoolOrDefault(val, defVal) {
  if (val === undefined || val === null || val === "") return defVal;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    if (s === "true" || s === "1") return true;
    if (s === "false" || s === "0") return false;
  }
  return Boolean(val);
}

/**
 * 清洗并校验规则模板 JSON 字段：
 * 剔除 family_name、rule_version、shared_account_hash、has_separate_argon_pool 等组专属状态字段，
 * 保留所有计费、使用约定、水位权限与黑洞阈值字段及可选 recommended_member_count。
 */
export function sanitizeTemplateRules(rawRules = {}) {
  let raw = rawRules;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw || "{}");
    } catch {
      throw new Error("规则模板 JSON 格式不正确");
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    raw = {};
  }

  let ledgerMode = DEFAULT_SETTINGS.ledger_mode;
  if (raw.ledger_mode === "prepaid" || raw.ledger_mode === "board_only") {
    ledgerMode = raw.ledger_mode;
  } else if (raw.calibration_dry_run !== undefined) {
    ledgerMode = parseStrictBoolOrDefault(raw.calibration_dry_run, true) ? "board_only" : "prepaid";
  }

  const pricingMode = raw.pricing_mode === "weighted_units" ? "weighted_units" : "weekly_pct";
  const geminiFenPerWeeklyPct = parseTemplatePriceFen(
    raw.gemini_fen_per_weekly_pct,
    DEFAULT_SETTINGS.gemini_fen_per_weekly_pct
  );
  const thirdPartyPricingMode = normalizeThirdPartyPricingMode(raw.third_party_pricing_mode);
  const thirdPartyLinkedSubFenPerPct = parseTemplatePriceFen(
    raw.third_party_linked_sub_fen_per_pct,
    DEFAULT_SETTINGS.third_party_linked_sub_fen_per_pct
  );
  const thirdPartyLinkedOverFenPerPct = parseTemplatePriceFen(
    raw.third_party_linked_over_fen_per_pct,
    DEFAULT_SETTINGS.third_party_linked_over_fen_per_pct
  );
  if (
    thirdPartyPricingMode === "linked_gemini" &&
    thirdPartyLinkedSubFenPerPct > thirdPartyLinkedOverFenPerPct
  ) {
    throw new Error("联动补贴段单价不得高于超出稀缺段单价");
  }
  const thirdPartyFenPerWeeklyPct =
    thirdPartyPricingMode === "linked_gemini"
      ? thirdPartyLinkedOverFenPerPct
      : parseTemplatePriceFen(
          raw.third_party_fen_per_weekly_pct,
          DEFAULT_SETTINGS.third_party_fen_per_weekly_pct
        );

  const warnMissingRaw = Number(raw.blackhole_warn_missing_pct);
  const blackholeWarnMissingPct =
    Number.isFinite(warnMissingRaw) && warnMissingRaw >= 2
      ? Math.round(Math.min(95, warnMissingRaw) * 10) / 10
      : DEFAULT_SETTINGS.blackhole_warn_missing_pct;
  const critMissingRaw = Number(raw.blackhole_critical_missing_pct);
  const blackholeCriticalMissingPct =
    Number.isFinite(critMissingRaw) && critMissingRaw >= blackholeWarnMissingPct + 1
      ? Math.round(Math.min(100, critMissingRaw) * 10) / 10
      : Math.max(blackholeWarnMissingPct + 3, DEFAULT_SETTINGS.blackhole_critical_missing_pct);

  const out = {};
  if (
    raw.recommended_member_count !== undefined &&
    raw.recommended_member_count !== null &&
    raw.recommended_member_count !== ""
  ) {
    const rmc = Math.round(Number(raw.recommended_member_count));
    if (Number.isFinite(rmc) && rmc >= 1) {
      out.recommended_member_count = Math.min(99, rmc);
    }
  }

  out.ledger_mode = ledgerMode;
  out.pricing_mode = pricingMode;
  out.gemini_fen_per_weekly_pct = geminiFenPerWeeklyPct;
  out.third_party_pricing_mode = thirdPartyPricingMode;
  out.third_party_fen_per_weekly_pct = thirdPartyFenPerWeeklyPct;
  out.third_party_linked_sub_fen_per_pct = thirdPartyLinkedSubFenPerPct;
  out.third_party_linked_over_fen_per_pct = thirdPartyLinkedOverFenPerPct;

  if (pricingMode === "weighted_units" || "gemini_fen_per_million_units" in raw) {
    out.gemini_fen_per_million_units = parseTemplatePriceFen(
      raw.gemini_fen_per_million_units,
      DEFAULT_SETTINGS.gemini_fen_per_million_units
    );
  }
  if (pricingMode === "weighted_units" || "third_party_fen_per_million_units" in raw) {
    out.third_party_fen_per_million_units = parseTemplatePriceFen(
      raw.third_party_fen_per_million_units,
      DEFAULT_SETTINGS.third_party_fen_per_million_units
    );
  }

  out.default_low_balance_fen = parseTemplatePriceFen(
    raw.default_low_balance_fen,
    DEFAULT_SETTINGS.default_low_balance_fen
  );
  out.pool_reserve_floor_pct = normalizePctLimit(
    raw.pool_reserve_floor_pct ?? DEFAULT_SETTINGS.pool_reserve_floor_pct,
    95
  );
  out.member_weekly_cap_pct = normalizePctLimit(
    raw.member_weekly_cap_pct ?? DEFAULT_SETTINGS.member_weekly_cap_pct,
    100
  );
  out.apply_cap_to_owner = parseStrictBoolOrDefault(
    raw.apply_cap_to_owner,
    DEFAULT_SETTINGS.apply_cap_to_owner
  );
  out.restrict_3p_for_members = parseStrictBoolOrDefault(
    raw.restrict_3p_for_members,
    DEFAULT_SETTINGS.restrict_3p_for_members
  );
  out.owner_reclaim_enabled = parseStrictBoolOrDefault(
    raw.owner_reclaim_enabled,
    DEFAULT_SETTINGS.owner_reclaim_enabled
  );
  out.owner_reclaim_hours = normalizeOwnerReclaimHours(
    raw.owner_reclaim_hours ?? DEFAULT_SETTINGS.owner_reclaim_hours
  );
  out.owner_reclaim_threshold_pct = normalizeOwnerReclaimThresholdPct(
    raw.owner_reclaim_threshold_pct ?? DEFAULT_SETTINGS.owner_reclaim_threshold_pct
  );
  out.usage_rule_note = sanitizeUsageRuleNote(raw.usage_rule_note ?? "");
  out.quota_snapshot_authority = normalizeQuotaAuthority(
    raw.quota_snapshot_authority ?? DEFAULT_SETTINGS.quota_snapshot_authority
  );
  out.show_peer_shares_to_members = parseStrictBoolOrDefault(
    raw.show_peer_shares_to_members,
    DEFAULT_SETTINGS.show_peer_shares_to_members
  );
  out.broadcast_blackhole_to_members = parseStrictBoolOrDefault(
    raw.broadcast_blackhole_to_members,
    DEFAULT_SETTINGS.broadcast_blackhole_to_members
  );
  out.blackhole_warn_missing_pct = blackholeWarnMissingPct;
  out.blackhole_critical_missing_pct = blackholeCriticalMissingPct;

  return out;
}

/**
 * 格式化全组使用约定摘要（空表示未配置任何使用约定）
 */
export function formatUsageConventionSummary(settings = DEFAULT_SETTINGS) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const floor = normalizePctLimit(s.pool_reserve_floor_pct, 95);
  const cap = normalizePctLimit(s.member_weekly_cap_pct, 100);
  const applyOwner = s.apply_cap_to_owner !== false;
  const restrict3p = Boolean(s.restrict_3p_for_members);
  const reclaimEnabled = Boolean(s.owner_reclaim_enabled);
  const reclaimHours = normalizeOwnerReclaimHours(s.owner_reclaim_hours);
  const reclaimThreshold = normalizeOwnerReclaimThresholdPct(s.owner_reclaim_threshold_pct);
  const note = sanitizeUsageRuleNote(s.usage_rule_note);

  const parts = [];
  if (floor > 0) {
    parts.push(`总池剩余 ${fmtPctLabel(floor)} 时暂停非紧急任务`);
  }
  if (cap > 0) {
    parts.push(`单人每周期上限 ${fmtPctLabel(cap)}（${applyOwner ? "全员同等适用" : "适用于普通成员"}）`);
  }
  if (restrict3p) {
    parts.push("普通成员仅限 Gemini 池（禁用 Claude 3P）");
  }
  if (reclaimEnabled) {
    parts.push(`重置前 ${reclaimHours}h 余量超 ${fmtPctLabel(reclaimThreshold)} 由组长切号回收`);
  }
  if (note) {
    parts.push(`补充说明：${note.length > 40 ? note.slice(0, 40) + "…" : note}`);
  }
  return parts.join("；");
}

/**
 * 计算全组使用约定在当前水位与个人用量下的实时提醒状态
 */
export function evaluateUsageRulesStatus({
  settings = DEFAULT_SETTINGS,
  pools = {},
  weekSummary = {},
  role = "member",
  recent3pRequests = 0,
  nowMs = Date.now(),
} = {}) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const poolReserveFloorPct = normalizePctLimit(s.pool_reserve_floor_pct, 95);
  const memberWeeklyCapPct = normalizePctLimit(s.member_weekly_cap_pct, 100);
  const applyCapToOwner = s.apply_cap_to_owner !== false;
  const restrict3pForMembers = Boolean(s.restrict_3p_for_members);
  const ownerReclaimEnabled = Boolean(s.owner_reclaim_enabled);
  const ownerReclaimHours = normalizeOwnerReclaimHours(s.owner_reclaim_hours);
  const ownerReclaimThresholdPct = normalizeOwnerReclaimThresholdPct(s.owner_reclaim_threshold_pct);
  const usageRuleNote = sanitizeUsageRuleNote(s.usage_rule_note);
  const usageRuleNoteHash = computeRuleNoteHash(usageRuleNote);
  const hasUsageRules =
    poolReserveFloorPct > 0 ||
    memberWeeklyCapPct > 0 ||
    restrict3pForMembers ||
    ownerReclaimEnabled ||
    Boolean(usageRuleNote);

  const gemRemRaw = pools?.gemini?.weekly?.remainingPct;
  const p3RemRaw = pools?.["3p"]?.weekly?.remainingPct;
  const geminiRemainingPct = typeof gemRemRaw === "number" && Number.isFinite(gemRemRaw) ? gemRemRaw : null;
  const thirdPartyRemainingPct = typeof p3RemRaw === "number" && Number.isFinite(p3RemRaw) ? p3RemRaw : null;

  const geminiFloorReached =
    poolReserveFloorPct > 0 && geminiRemainingPct !== null && geminiRemainingPct <= poolReserveFloorPct;
  const thirdPartyFloorReached =
    poolReserveFloorPct > 0 && thirdPartyRemainingPct !== null && thirdPartyRemainingPct <= poolReserveFloorPct;

  const normalizedRole = normalizeMemberRole(role);
  const ownerLike = isOwnerLikeRole(normalizedRole);
  const capApplies = memberWeeklyCapPct > 0 && (!ownerLike || applyCapToOwner);
  const gUsed = Math.max(0, Number(weekSummary?.geminiPct || 0));
  const pUsed = Math.max(0, Number(weekSummary?.thirdPartyPct || 0));
  const nearThreshold = memberWeeklyCapPct * 0.85;

  const geminiReached = capApplies && gUsed >= memberWeeklyCapPct;
  const thirdPartyReached = capApplies && pUsed >= memberWeeklyCapPct;
  const geminiApproaching = capApplies && !geminiReached && gUsed >= nearThreshold;
  const thirdPartyApproaching = capApplies && !thirdPartyReached && pUsed >= nearThreshold;

  const p3ReqCount = Math.max(0, Math.round(Number(recent3pRequests) || 0));
  const restrictionApplies = restrict3pForMembers && !ownerLike;
  const thirdPartyViolated = restrictionApplies && (pUsed > 0 || p3ReqCount > 0);

  const safeNowMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  const reclaimWindowMs = ownerReclaimHours * 3600_000;
  const gemResetMs = pools?.gemini?.weekly?.resetAt ? Date.parse(pools.gemini.weekly.resetAt) : NaN;
  const p3ResetMs = pools?.["3p"]?.weekly?.resetAt ? Date.parse(pools["3p"].weekly.resetAt) : NaN;
  const gemDiffMs = Number.isFinite(gemResetMs) ? gemResetMs - safeNowMs : NaN;
  const p3DiffMs = Number.isFinite(p3ResetMs) ? p3ResetMs - safeNowMs : NaN;
  const geminiHoursLeft = Number.isFinite(gemDiffMs)
    ? gemDiffMs > 0
      ? Math.round((gemDiffMs / 3600_000) * 10) / 10
      : 0
    : null;
  const thirdPartyHoursLeft = Number.isFinite(p3DiffMs)
    ? p3DiffMs > 0
      ? Math.round((p3DiffMs / 3600_000) * 10) / 10
      : 0
    : null;
  const geminiQualifies =
    ownerReclaimEnabled &&
    Number.isFinite(gemDiffMs) &&
    gemDiffMs > 0 &&
    gemDiffMs <= reclaimWindowMs &&
    geminiRemainingPct !== null &&
    geminiRemainingPct > ownerReclaimThresholdPct;
  const thirdPartyQualifies =
    ownerReclaimEnabled &&
    Number.isFinite(p3DiffMs) &&
    p3DiffMs > 0 &&
    p3DiffMs <= reclaimWindowMs &&
    thirdPartyRemainingPct !== null &&
    thirdPartyRemainingPct > ownerReclaimThresholdPct;

  return {
    poolReserveFloorPct,
    memberWeeklyCapPct,
    applyCapToOwner,
    restrict3pForMembers,
    ownerReclaimEnabled,
    ownerReclaimHours,
    ownerReclaimThresholdPct,
    usageRuleNote,
    usageRuleNoteHash,
    hasUsageRules,
    summaryText: formatUsageConventionSummary(s),
    poolFloor: {
      geminiReached: geminiFloorReached,
      thirdPartyReached: thirdPartyFloorReached,
      anyReached: geminiFloorReached || thirdPartyFloorReached,
      geminiRemainingPct,
      thirdPartyRemainingPct,
    },
    memberCap: {
      capPct: memberWeeklyCapPct,
      applies: capApplies,
      geminiPct: gUsed,
      thirdPartyPct: pUsed,
      geminiReached,
      thirdPartyReached,
      geminiApproaching,
      thirdPartyApproaching,
      anyReached: geminiReached || thirdPartyReached,
      anyApproaching: geminiApproaching || thirdPartyApproaching,
    },
    poolRestriction: {
      restrict3pForMembers,
      applies: restrictionApplies,
      thirdPartyViolated,
      thirdPartyPct: pUsed,
      recent3pRequests: p3ReqCount,
    },
    ownerReclaim: {
      enabled: ownerReclaimEnabled,
      hours: ownerReclaimHours,
      thresholdPct: ownerReclaimThresholdPct,
      geminiQualifies,
      thirdPartyQualifies,
      anyQualifies: geminiQualifies || thirdPartyQualifies,
      geminiHoursLeft,
      thirdPartyHoursLeft,
    },
  };
}

/**
 * 格式化可读规则摘要（用于审计日志、邀请说明与成员端变更对比）
 */
export function formatPricingRuleSummary(settings = DEFAULT_SETTINGS, { memberRole, temporaryPricing } = {}) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const owner = isOwnerLikeRole(memberRole);
  const restricted = memberRole === "member" && Boolean(s.restrict_3p_for_members);
  const convSummary = formatUsageConventionSummary(owner ? { ...s, restrict_3p_for_members: false,
    member_weekly_cap_pct: s.apply_cap_to_owner ? s.member_weekly_cap_pct : 0 } : s);
  if (owner) return ["组长账号，免计费", convSummary].filter(Boolean).join("。");
  const offer = s.ledger_mode === "prepaid" ? formatTemporaryPricing(temporaryPricing) : "";
  let base = "";
  if (s.ledger_mode !== "prepaid") {
    base = convSummary ? "纯看板模式" : "纯看板模式（仅统计用量占比，不计费用）";
  } else if (restricted) {
    const weighted = s.pricing_mode === "weighted_units";
    const price = weighted ? nonNegNumOrDefault(s.gemini_fen_per_million_units, 80)
      : nonNegNumOrDefault(s.gemini_fen_per_weekly_pct, 100);
    base = "Gemini 每" + (weighted ? "百万等效单位" : " 1%") + " ¥" + (price / 100).toFixed(2);
  } else if (s.pricing_mode === "weighted_units") {
    const gm = (nonNegNumOrDefault(s.gemini_fen_per_million_units, 80) / 100).toFixed(2);
    const pm = (nonNegNumOrDefault(s.third_party_fen_per_million_units, 200) / 100).toFixed(2);
    base = `按量记账模式（按等效单位：Gemini ¥${gm}/百万，3P ¥${pm}/百万）`;
  } else if (normalizeThirdPartyPricingMode(s.third_party_pricing_mode) === "linked_gemini") {
    const gYuan = (nonNegNumOrDefault(s.gemini_fen_per_weekly_pct, 100) / 100).toFixed(2);
    const subYuan = (nonNegNumOrDefault(s.third_party_linked_sub_fen_per_pct, 60) / 100).toFixed(2);
    const overYuan = (nonNegNumOrDefault(s.third_party_linked_over_fen_per_pct, 120) / 100).toFixed(2);
    base = `按量记账模式（Gemini ¥${gYuan}/1%，Claude 3P 联动分段：≤本人Gemini ¥${subYuan}/1%、超出 ¥${overYuan}/1%）`;
  } else {
    const gYuan = (nonNegNumOrDefault(s.gemini_fen_per_weekly_pct, 100) / 100).toFixed(2);
    const pYuan = (nonNegNumOrDefault(s.third_party_fen_per_weekly_pct, 180) / 100).toFixed(2);
    base = `按量记账模式（Gemini ¥${gYuan}/1%，Claude 3P ¥${pYuan}/1%）`;
  }
  if (offer) base = offer + " 常规组价为 " + base;
  return convSummary ? `${base}｜约定：${convSummary}` : base;
}

/**
 * 判断两次配额水位快照之间是「正常净消耗下降」「同周期官服回弹」「官方配额重置」还是「跨号/异常锚点倒退切换」
 * 返回：{ dropPct, isReset, isRebound, isAnchorSwitch, resetJumpPct, postResetDropPct }
 * - 若 nextResetMs < prevResetMs - 6h（重置时间大幅倒退，典型发生于不同账号或不同计费周期切换），
 *   返回 isAnchorSwitch: true, dropPct: 0, isReset: false，仅更新锚点，绝不误判重置或扣费。
 * - 当新旧快照均带有合法 reset_at 时，仅以 nextResetMs - prevResetMs > 1h 作为跨周期重置的权威判据；
 *   同一 reset_at 周期内官服动态回算/预扣退回导致的水位上涨（哪怕超过 +2%）一律判为同周期回弹（isRebound: true），绝不误判重置或引爆假黑洞告警。
 * - 仅在缺失 reset_at 时才启用高门槛兜底（上涨 >= 15% 且回满至 >= 90%）推断重置。
 * - 若传入 options.lowWaterPct（本周期历史最低水位线），则只有当 clampedNext 真正跌破该低水位线时才产生净新增 dropPct，
 *   彻底消除官服锯齿回弹引发的反复重复扣费与总占比突破 100%。
 */
export function evaluateQuotaDelta(prevPct, nextPct, prevResetAt = "", nextResetAt = "", options = {}) {
  const p = Number(prevPct);
  const n = Number(nextPct);
  if (!Number.isFinite(p) || !Number.isFinite(n)) {
    return { dropPct: 0, isReset: false, isRebound: false, isAnchorSwitch: false, resetJumpPct: 0, postResetDropPct: 0 };
  }
  const clampedPrev = Math.max(0, Math.min(100, p));
  const clampedNext = Math.max(0, Math.min(100, n));

  const prevResetMs = prevResetAt ? Date.parse(prevResetAt) : NaN;
  const nextResetMs = nextResetAt ? Date.parse(nextResetAt) : NaN;
  const hasBothResetTimes = Number.isFinite(prevResetMs) && Number.isFinite(nextResetMs);

  const resetTimeRewound = hasBothResetTimes && nextResetMs < prevResetMs - 6 * 3600 * 1000;
  if (resetTimeRewound) {
    return {
      dropPct: 0,
      isReset: false,
      isRebound: false,
      isAnchorSwitch: true,
      resetJumpPct: 0,
      postResetDropPct: 0,
    };
  }

  const resetTimeShifted = hasBothResetTimes && nextResetMs - prevResetMs > 3600 * 1000;
  const fallbackResetWithoutTimestamp =
    !hasBothResetTimes && clampedNext - clampedPrev >= 15.0 && clampedNext >= 90.0;

  if (resetTimeShifted || fallbackResetWithoutTimestamp) {
    const postResetDropPct =
      clampedNext < 99.95 ? Math.round((100 - clampedNext) * 1000) / 1000 : 0;
    return {
      dropPct: 0,
      isReset: true,
      isRebound: false,
      isAnchorSwitch: false,
      resetJumpPct: Math.round((clampedNext - clampedPrev) * 100) / 100,
      postResetDropPct,
    };
  }

  const rawLowWater = options && options.lowWaterPct !== undefined && options.lowWaterPct !== null
    ? Number(options.lowWaterPct)
    : NaN;
  const effectiveBaseline = Number.isFinite(rawLowWater)
    ? Math.min(clampedPrev, Math.max(0, Math.min(100, rawLowWater)))
    : clampedPrev;

  const isRebound = clampedNext > clampedPrev + 0.0005;
  const rawDrop = effectiveBaseline - clampedNext;
  return {
    dropPct: rawDrop > 0 ? Math.round(rawDrop * 1000) / 1000 : 0,
    isReset: false,
    isRebound,
    isAnchorSwitch: false,
    resetJumpPct: 0,
    postResetDropPct: 0,
  };
}

/**
 * 解析当前生效的每 1% 预期等效单位基准（支持 Pro / Ultra 档位自适应，未手动改写默认值时自动适配）
 */
export function resolveExpectedUnitsPerPct(poolKey = "gemini", settings = DEFAULT_SETTINGS, effectivePlanTier = "") {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const rawPlanTier = String(cfg.plan_tier || "auto").toLowerCase();
  const resolvedTier =
    rawPlanTier === "pro" || rawPlanTier === "ultra"
      ? rawPlanTier
      : normalizeAccountTier(effectivePlanTier);

  const is3p = poolKey === "3p";
  const defaultVal = is3p ? ULTRA_EXPECTED_UNITS_PER_PCT["3p"] : ULTRA_EXPECTED_UNITS_PER_PCT.gemini;
  const configuredVal = Number(is3p ? cfg.expected_units_per_pct_3p : cfg.expected_units_per_pct_gemini);
  const hasCustomVal = Number.isFinite(configuredVal) && configuredVal > 0 && configuredVal !== defaultVal;
  if (hasCustomVal) return configuredVal;
  if (resolvedTier === "pro") {
    return is3p ? PRO_EXPECTED_UNITS_PER_PCT["3p"] : PRO_EXPECTED_UNITS_PER_PCT.gemini;
  }
  return defaultVal;
}

/**
 * 给定某次官方总池掉落百分比 `poolDropPct` 与当期未结算成员的 `weightedUnits` 列表，
 * 计算每个成员应分摊的百分比、费用（分）以及未解释的消耗差值百分比。
 *
 * memberUsages: Array<{ memberId, role, weightedUnits, acceptedRuleVersion? }>
 */
export function allocateSliceUsage({
  poolKey = "gemini",
  poolDropPct = 0,
  memberUsages = [],
  settings = DEFAULT_SETTINGS,
  effectivePlanTier = "",
} = {}) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const currentRuleVersion = Math.max(1, Number(cfg.rule_version) || 1);
  const drop = Math.max(0, Number(poolDropPct) || 0);
  const active = (Array.isArray(memberUsages) ? memberUsages : [])
    .map((m) => ({
      memberId: String(m.memberId || ""),
      role: normalizeMemberRole(m.role),
      weightedUnits: Math.max(0, Number(m.weightedUnits) || 0),
      acceptedRuleVersion:
        m.acceptedRuleVersion !== undefined ? Number(m.acceptedRuleVersion) : currentRuleVersion,
    }))
    .filter((m) => m.memberId && m.weightedUnits > 0);

  const totalUnits = active.reduce((sum, m) => sum + m.weightedUnits, 0);
  const unitPricePct =
    poolKey === "3p"
      ? nonNegNumOrDefault(cfg.third_party_fen_per_weekly_pct, 180)
      : nonNegNumOrDefault(cfg.gemini_fen_per_weekly_pct, 100);
  const unitPriceMillion =
    poolKey === "3p"
      ? nonNegNumOrDefault(cfg.third_party_fen_per_million_units, 200)
      : nonNegNumOrDefault(cfg.gemini_fen_per_million_units, 80);
  const expectedUnitsPerPct = resolveExpectedUnitsPerPct(poolKey, cfg, effectivePlanTier);

  if (drop > 0 && totalUnits <= 0) {
    return {
      allocations: [],
      unexplainedDropPct: Math.round(drop * 1000) / 1000,
      totalWeightedUnits: 0,
    };
  }

  // 防背锅上限：按上报等效单位推算合理可解释百分比（3.5x 弹性覆盖多模态/思考波动 + 0.8% 整数取整容差），
  // 杜绝某位成员只发了极少请求却替未装插件设备扛下 4%~9% 的异常掉量。
  const maxExplainablePct =
    totalUnits > 0 ? (totalUnits / Math.max(10_000, expectedUnitsPerPct)) * 3.5 + 0.8 : 0;
  const explainableDropPct = drop > 0 ? Math.min(drop, maxExplainablePct) : 0;
  const unexplainedDropPct =
    drop > explainableDropPct
      ? Math.round((drop - explainableDropPct) * 1000) / 1000
      : 0;

  const isPrepaidBilling =
    cfg.ledger_mode === "prepaid" || (cfg.ledger_mode === undefined && !cfg.calibration_dry_run);

  const allocations = active.map((m) => {
    const ratio = totalUnits > 0 ? m.weightedUnits / totalUnits : 0;
    const attributedPct = Math.round(explainableDropPct * ratio * 1000) / 1000;
    const ownerLike = isOwnerLikeRole(m.role);
    const ruleUnconfirmed = !ownerLike && m.acceptedRuleVersion < currentRuleVersion;

    let chargeFen = 0;
    if (!ownerLike && isPrepaidBilling && !cfg.calibration_dry_run && !ruleUnconfirmed) {
      if (cfg.pricing_mode === "weighted_units") {
        chargeFen = Math.round((m.weightedUnits / 1_000_000) * unitPriceMillion);
      } else {
        chargeFen = Math.round(attributedPct * unitPricePct);
      }
    }

    return {
      memberId: m.memberId,
      role: m.role,
      poolDropPct: Math.round(explainableDropPct * 1000) / 1000,
      shareRatio: Math.round(ratio * 10000) / 10000,
      attributedPct,
      weightedUnits: Math.round(m.weightedUnits * 100) / 100,
      unitPriceFenPerPct: unitPricePct,
      chargeFen,
      ruleUnconfirmed,
    };
  });

  return {
    allocations,
    unexplainedDropPct,
    totalWeightedUnits: Math.round(totalUnits * 100) / 100,
  };
}

/**
 * 滚动累计未统计消耗预警判定器
 * - 允许 0.5%+ 的 90 秒分片未解释缺口进入滚动缓冲，解决匀速慢速偷跑被单次 3% 门槛过滤的漏报问题；
 * - 仍要求累计缺口达到 warnPct（默认 5%）且满足持续性（>=2 次采样、跨度达标或单次突增 >= critPct），避免单次小抖动误报。
 */
export function evaluateBlackholeAlert({
  poolKey = "gemini",
  recentUnexplainedDrops = [],
  membersStatus = [],
  nowMs = Date.now(),
  settings = DEFAULT_SETTINGS,
} = {}) {
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const winMs = Math.max(5, Number(cfg.blackhole_window_minutes) || 15) * 60 * 1000;
  const minSingle = Math.max(0.2, Number(cfg.blackhole_min_single_drop_pct) || 0.5);
  const warnPct = Math.max(2, Number(cfg.blackhole_warn_missing_pct) || 5.0);
  const critPct = Math.max(warnPct + 3, Number(cfg.blackhole_critical_missing_pct) || 15.0);
  const offlineGraceMs = Math.max(3, Number(cfg.offline_grace_minutes) || 12) * 60 * 1000;

  const validDrops = (Array.isArray(recentUnexplainedDrops) ? recentUnexplainedDrops : []).filter(
    (d) =>
      d &&
      Number.isFinite(d.capturedAtMs) &&
      nowMs - d.capturedAtMs <= winMs * 4 &&
      Number(d.missingPct) >= minSingle
  );
  if (validDrops.length === 0) return null;

  const totalMissingPct =
    Math.round(validDrops.reduce((s, d) => s + Number(d.missingPct || 0), 0) * 100) / 100;
  if (totalMissingPct < warnPct) return null;

  const earliestMs = Math.min(...validDrops.map((d) => d.capturedAtMs));
  const latestMs = Math.max(...validDrops.map((d) => d.capturedAtMs));
  const spanMs = latestMs - earliestMs;
  const sustained = spanMs >= winMs * 0.5 || validDrops.length >= 2 || totalMissingPct >= critPct;
  if (!sustained) return null;

  const list = Array.isArray(membersStatus) ? membersStatus : [];
  const offlineMembers = list.filter(
    (m) => !m.lastSeenAtMs || nowMs - m.lastSeenAtMs > offlineGraceMs
  );
  const allOnline = list.length > 0 && offlineMembers.length === 0;
  const poolLabel = poolKey === "3p" ? "Claude 3P 池" : "Gemini 池";

  if (allOnline && totalMissingPct >= critPct) {
    return {
      kind: "blackhole_critical",
      severity: "critical",
      poolKey,
      missingPct: totalMissingPct,
      title: `${poolLabel}出现较多未统计消耗（约 ${totalMissingPct}%）`,
      detail: `最近 ${Math.round(Math.max(spanMs, 60000) / 60000)} 分钟内，全组 ${list.length} 位活跃成员的插件均在线且本地上报消耗很低，但官方${poolLabel}总剩余额度下降了 ${totalMissingPct}%。可在群内确认是否有人在未安装插件的设备、Remote Agents 云端/移动端、命令行工具或第三方转发服务中使用了账号。`,
    };
  }

  const offlineNames = offlineMembers.map((m) => m.name).slice(0, 4).join("、");
  return {
    kind: "blackhole_warn",
    severity: "warning",
    poolKey,
    missingPct: totalMissingPct,
    title: `${poolLabel}存在未统计的额度消耗（约 ${totalMissingPct}%）`,
    detail: offlineNames
      ? `最近出现约 ${totalMissingPct}% 的额度下降未匹配到本地记录，当前有 ${offlineMembers.length} 位成员的插件未在线（${offlineNames}），可能是在未安装插件的设备上使用了账号。`
      : `最近出现约 ${totalMissingPct}% 的额度下降未匹配到本地记录，可能是官方配额刷新延迟，或某台设备尚未开启插件。`,
  };
}
