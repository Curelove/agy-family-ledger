import { RECHARGE_SCHEMA_SQL } from "./recharge-schema.mjs";
/**
 * Antigravity 家庭组共享额度看板 · 统一数据存储层 (v1.10.0)
 *
 * 兼容两类 SQLite 后端（纯标准 JS，零 Node 专有依赖，可直接部署 Cloudflare Workers）：
 * 1. Cloudflare D1（通过 wrapD1Adapter(env.DB)）
 * 2. Node 22+ 内置 node:sqlite DatabaseSync（通过 wrapNodeSqliteAdapter(db)）
 *
 * v1.10.0 核心能力：
 * - 独立角色 `co_owner`（组长小号 / 代理组长）：豁免计费、3P 禁令与规则阻断，继承组长水位权威、组员视角预览与告警已读权限，与主组长合并计算开启「组长同受上限」时的周期上限
 * - 付费组 Free 降档防污染门禁（paused_tier_degraded）与历史 Free 污染水位自动解毒重锚
 * - 同组独立账号锁重复指纹拦截（per_member_lock）+ 跨活跃家庭组账号指纹唯一性防线
 * - 规则模板库 CRUD、联动分段计费与双向退差、重置前余量回收提醒与多家庭组隔离
 */
import {
  DEFAULT_SETTINGS,
  alignSliceStartMs,
  classifyModelPool,
  isArgonModel,
  computeWeightedUnits,
  deriveWeekBucket,
  evaluateQuotaDelta,
  allocateSliceUsage,
  evaluateBlackholeAlert,
  formatPricingRuleSummary,
  evaluateUsageRulesStatus,
  normalizePctLimit,
  sanitizeUsageRuleNote,
  computeRuleNoteHash,
  normalizeAccountHash,
  normalizeAccountTier,
  getPlanTierRank,
  normalizeMemberRole,
  isOwnerLikeRole,
  normalizeQuotaAuthority,
  normalizeJoinStage,
  normalizeCollectionStatus,
  resolveEffectiveMemberStatus,
  normalizeThirdPartyPricingMode,
  normalizeOwnerReclaimHours,
  normalizeOwnerReclaimThresholdPct,
  computeLinked3pTargetCharge,
  sanitizeTemplateRules,
} from "./billing-engine.mjs";
import { checkPluginIntegrity, summarizePluginIntegrity, pluginIntegrityAlert } from "./plugin-integrity.mjs";
import {
  bindTemporaryPricing, makeTemporaryPricing, settleTemporaryPricing, viewTemporaryPricing,
} from "./temporary-pricing.mjs";

const DEFAULT_GROUP_ID = "default";
const BLACKHOLE_BUFFER_KEY = "_internal_blackhole_buffer";
const PRUNE_META_KEY = "_internal_last_prune_ms";
const CYCLE_WATERMARK_KEY = "_internal_cycle_watermarks";
// 仅在同一事务先 INSERT 一条自增快照后使用。D1 batch / SQLite 事务不允许穿插其他写入。
// 从主键末项取本批 ID，避免依赖连接级 last_insert_rowid（会被流水等后续写入覆盖）。
const BATCH_SNAPSHOT_ID = "(SELECT MAX(id) FROM pool_snapshots)";
const QUOTA_LEASE_KEY = "_internal_quota_lease";
const CONFIRMED_PAID_TIER_KEY = "_internal_confirmed_paid_tier";
const SCHEMA_VER_KEY = "_internal_schema_ver";
const LEGACY_DROP_EXCLUDED_KEY = "__blackhole_recent_drops_json";
const CURRENT_SCHEMA_VER = 191;
const PRIMARY_OWNER_PRIORITY_MS = 120_000; // 主组长健康且 2 分钟内上报过水位时优先由主组长落库，避免双机抖动

const BUILTIN_RULE_TEMPLATES = [
  {
    id: "tpl_preset_5p_linked_reclaim",
    name: "5人组 · 联动补贴按量模板（含末期余量回收）",
    description:
      "适用 5 人组（1 组长 + 4 组员），不设单人上限、不禁 Claude 3P；Gemini ¥0.90/1%，Claude 3P 按本人当期 Gemini 用量联动分段（≤本人 Gemini 部分 ¥0.60/1%，超出部分 ¥1.20/1%）；重置前 24h 池剩余 >20% 提醒组长切号回收并向全体成员透明公示。",
    is_builtin: 1,
    sort_order: 10,
    rules: {
      recommended_member_count: 5,
      ledger_mode: "prepaid",
      pricing_mode: "weekly_pct",
      gemini_fen_per_weekly_pct: 90,
      third_party_pricing_mode: "linked_gemini",
      third_party_fen_per_weekly_pct: 120,
      third_party_linked_sub_fen_per_pct: 60,
      third_party_linked_over_fen_per_pct: 120,
      default_low_balance_fen: 200,
      pool_reserve_floor_pct: 0,
      member_weekly_cap_pct: 0,
      apply_cap_to_owner: true,
      restrict_3p_for_members: false,
      owner_reclaim_enabled: true,
      owner_reclaim_hours: 24,
      owner_reclaim_threshold_pct: 20,
      usage_rule_note: "",
      quota_snapshot_authority: "owner_with_failover",
      show_peer_shares_to_members: true,
      broadcast_blackhole_to_members: true,
      blackhole_warn_missing_pct: 5,
      blackhole_critical_missing_pct: 15,
    },
  },
  {
    id: "tpl_preset_board_default",
    name: "纯看板协作模板（仅统计占比不计费）",
    description: "只展示全组剩余额度、近 5 小时活跃度与本周期成员占比，不启用预存余额与扣费。",
    is_builtin: 1,
    sort_order: 20,
    rules: {
      ledger_mode: "board_only",
      pricing_mode: "weekly_pct",
      gemini_fen_per_weekly_pct: 100,
      third_party_pricing_mode: "flat",
      third_party_fen_per_weekly_pct: 180,
      third_party_linked_sub_fen_per_pct: 60,
      third_party_linked_over_fen_per_pct: 120,
      default_low_balance_fen: 200,
      pool_reserve_floor_pct: 0,
      member_weekly_cap_pct: 0,
      apply_cap_to_owner: true,
      restrict_3p_for_members: false,
      owner_reclaim_enabled: false,
      owner_reclaim_hours: 24,
      owner_reclaim_threshold_pct: 20,
      usage_rule_note: "",
      quota_snapshot_authority: "owner_with_failover",
      show_peer_shares_to_members: true,
      broadcast_blackhole_to_members: true,
      blackhole_warn_missing_pct: 5,
      blackhole_critical_missing_pct: 15,
    },
  },
];

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

const SLICE_MS = 5 * 60 * 1000;
const EARLY_RESET_CONFIRM_SPAN_MS = 390_000; // 6.5 分钟（穿透两轮 5 分钟官服缓存）
const NATURAL_RESET_CONFIRM_SPAN_MS = 90_000; // 1.5 分钟（到点自然重置双帧确认）
const OWNER_FAILOVER_OFFLINE_MS = 240_000; // 组长离线超 4 分钟开放接管
const OWNER_FAILOVER_SWITCHED_MS = 90_000; // 组长切号/手动暂停超 90 秒快速移交
const MEMBER_QUOTA_LEASE_MS = 300_000; // 单人 5 分钟互斥水位租约

const RULE_PRICING_KEYS = [
  "ledger_mode",
  "pricing_mode",
  "gemini_fen_per_weekly_pct",
  "third_party_pricing_mode",
  "third_party_fen_per_weekly_pct",
  "third_party_linked_sub_fen_per_pct",
  "third_party_linked_over_fen_per_pct",
  "gemini_fen_per_million_units",
  "third_party_fen_per_million_units",
  "pool_reserve_floor_pct",
  "member_weekly_cap_pct",
  "apply_cap_to_owner",
  "restrict_3p_for_members",
  "owner_reclaim_enabled",
  "owner_reclaim_hours",
  "owner_reclaim_threshold_pct",
  "usage_rule_note",
];

function nonNegIntOrDefault(val, defVal) {
  if (val === "" || val === null || val === undefined) return defVal;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.min(10_000_000, Math.round(n)) : defVal;
}

function normalizeGroupId(raw = DEFAULT_GROUP_ID) {
  const s = String(raw || "").trim();
  if (!s) return DEFAULT_GROUP_ID;
  if (s === DEFAULT_GROUP_ID) return DEFAULT_GROUP_ID;
  if (/^[A-Za-z0-9_-]{2,48}$/.test(s)) return s;
  throw new Error("无效的家庭组标识");
}

function isVersionAtLeast(ver = "", minMajor = 1, minMinor = 6) {
  const m = String(ver || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)/);
  if (!m) return false;
  const maj = Number(m[1]);
  const min = Number(m[2]);
  return maj > minMajor || (maj === minMajor && min >= minMinor);
}

function sanitizeDeviceId(raw = "") {
  const s = String(raw || "").trim();
  if (!s || s === "__proto__" || s.length > 32) return "";
  return /^[A-Za-z0-9_-]{4,32}$/.test(s) ? s : "";
}

function parseJsonObjectSafe(rawJson = "{}") {
  try {
    const obj = typeof rawJson === "string" ? JSON.parse(rawJson || "{}") : rawJson;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    return obj;
  } catch {
    return {};
  }
}

function mergeMemberDevices(rawJson, deviceId, entry, nowMs) {
  const map = parseJsonObjectSafe(rawJson);
  if (deviceId) {
    map[deviceId] = entry;
  }
  const cutoff30d = nowMs - 30 * 24 * 3600 * 1000;
  const entries = Object.entries(map)
    .filter(([, v]) => v && typeof v === "object" && Number(v.lastSeenMs || 0) >= cutoff30d)
    .sort((a, b) => Number(b[1].lastSeenMs || 0) - Number(a[1].lastSeenMs || 0))
    .slice(0, 6);
  const out = {};
  for (const [k, v] of entries) out[k] = v;
  return JSON.stringify(out);
}

function formatDevicesList(rawJson, nowMs, offlineGraceMs) {
  const map = parseJsonObjectSafe(rawJson);
  return Object.entries(map)
    .map(([deviceId, v]) => {
      const lastSeenMs = Number(v?.lastSeenMs || (v?.lastSeenAt ? Date.parse(v.lastSeenAt) : 0) || 0);
      return {
        deviceId,
        lastSeenAt: v?.lastSeenAt || (lastSeenMs > 0 ? new Date(lastSeenMs).toISOString() : null),
        lastSeenMs,
        clientVersion: String(v?.clientVersion || ""),
        integrity: v?.integrity || null,
        collectionStatus: normalizeCollectionStatus(v?.collectionStatus || "active"),
        online: Boolean(lastSeenMs > 0 && nowMs - lastSeenMs <= offlineGraceMs),
      };
    })
    .sort((a, b) => b.lastSeenMs - a.lastSeenMs);
}

function randomHex(bytes = 12) {
  const arr = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function formatYuan(fen) {
  return ((Number(fen) || 0) / 100).toFixed(2);
}

function createTemporaryJson(raw, settings, role, joinStage, nowMs) {
  if (raw == null) return "";
  if (role !== "member") throw new HttpError(400, "临时价仅适用于普通成员");
  if (settings.ledger_mode !== "prepaid" || settings.calibration_dry_run || settings.pricing_mode !== "weekly_pct") {
    throw new HttpError(400, "临时价需要启用按周额度占比预存记账");
  }
  const plan = makeTemporaryPricing(raw);
  return JSON.stringify(joinStage === "pending_join" ? plan :
    bindTemporaryPricing(plan, settings._cycleWatermarks?.gemini, nowMs));
}

function activateTemporaryJson(member, settings, nowMs) {
  if (!member.temporary_pricing_json) return null;
  const plan = JSON.parse(member.temporary_pricing_json);
  // 重新暂停、恢复或换绑都不能重开首周价或覆盖并发结算写入的进度。
  if (plan.startedAtMs) return null;
  return JSON.stringify(bindTemporaryPricing(plan, settings._cycleWatermarks?.gemini, nowMs));
}

/**
 * 清洗 SQL 中的 `--` 单行注释后再按 `;` 分割，确保注释后紧跟的 CREATE TABLE / CREATE INDEX 绝不被误过滤
 */
function splitSqlStatements(sql = "") {
  const cleaned = String(sql || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  return cleaned
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

// D1 一次批读取得同一时间点的多组结果。未启用项目不发出 SQL，避免普通成员查询组长专属数据。
async function readRowsTogether(db, queries) {
  const entries = Object.entries(queries).filter(([, query]) => query);
  if (!entries.length) return {};
  const stmts = entries.map(([, query]) => query);
  const rows = db.batchRead
    ? await db.batchRead(stmts)
    : await Promise.all(stmts.map(({ sql, params = [] }) => db.all(sql, params)));
  return Object.fromEntries(entries.map(([key], index) => [key, rows[index]]));
}

export function wrapD1Adapter(d1) {
  return {
    async exec(sql) {
      const statements = splitSqlStatements(sql).map(stmt => d1.prepare(stmt));
      if (statements.length) await d1.batch(statements);
    },
    async batchRead(stmts) {
      const batch = await this.batch(stmts);
      if (batch.length === stmts.length && batch.every(r => Array.isArray(r?.results))) {
        return batch.map(r => r.results);
      }
      // 旧适配器可能只返回写入元数据，不能把缺失的结果集当成空表。
      return Promise.all(stmts.map(({ sql, params = [] }) => this.all(sql, params)));
    },
    async first(sql, params = []) {
      const res = await d1.prepare(sql).bind(...params).first();
      return res ?? null;
    },
    async all(sql, params = []) {
      const res = await d1.prepare(sql).bind(...params).all();
      return Array.isArray(res?.results) ? res.results : [];
    },
    async run(sql, params = []) {
      return await d1.prepare(sql).bind(...params).run();
    },
    async batch(stmts = []) {
      if (!Array.isArray(stmts) || stmts.length === 0) return [];
      const prepared = stmts.map((s) => d1.prepare(s.sql).bind(...(s.params || [])));
      return await d1.batch(prepared);
    },
  };
}

export function wrapNodeSqliteAdapter(db) {
  let inTx = false;
  return {
    async exec(sql) {
      db.exec(sql);
    },
    async first(sql, params = []) {
      const stmt = db.prepare(sql);
      return stmt.get(...params) ?? null;
    },
    async all(sql, params = []) {
      const stmt = db.prepare(sql);
      return stmt.all(...params);
    },
    async run(sql, params = []) {
      const stmt = db.prepare(sql);
      return stmt.run(...params);
    },
    async batch(stmts = []) {
      if (!Array.isArray(stmts) || stmts.length === 0) return [];
      const startedTx = !inTx;
      if (startedTx) {
        inTx = true;
        db.exec("BEGIN IMMEDIATE");
      }
      try {
        const results = [];
        for (const s of stmts) {
          const stmt = db.prepare(s.sql);
          results.push(stmt.run(...(s.params || [])));
        }
        if (startedTx) {
          db.exec("COMMIT");
          inTx = false;
        }
        return results;
      } catch (err) {
        if (startedTx) {
          try {
            db.exec("ROLLBACK");
          } catch {}
          inTx = false;
        }
        throw err;
      }
    },
  };
}

export class LedgerStore {
  constructor(dbAdapter, { nowFn = () => Date.now() } = {}) {
    this.db = dbAdapter;
    this.nowFn = nowFn;
  }

  async ensureSchema(schemaSql) {
    // 快速路径：若数据库已处于最新结构版本（如 Cloudflare Worker 冷启动新实例），仅用 1 次主键查询跳过全部 DDL 与 ALTER
    let prevSchemaVer = 0;
    try {
      const verRow = await this.db.first("SELECT value FROM settings WHERE key = ?", [SCHEMA_VER_KEY]);
      if (verRow?.value) {
        prevSchemaVer = Number(JSON.parse(verRow.value)) || 0;
        if (prevSchemaVer >= CURRENT_SCHEMA_VER) {
          return;
        }
      }
    } catch {
      // 首次空库尚未建 settings 表时自然落入完整初始化流程
    }

    if (prevSchemaVer === 190) {
      // 只增加本次的新字段与空表，避免对正在使用的组重做历史回填。
      const columns = await this.db.all("PRAGMA table_info(members)");
      if (!columns.some(row => row.name === "temporary_pricing_json")) {
        try {
          await this.db.run("ALTER TABLE members ADD COLUMN temporary_pricing_json TEXT NOT NULL DEFAULT ''");
        } catch (err) {
          if (!/duplicate column name.*temporary_pricing_json/i.test(String(err.message))) throw err;
        }
      }
      await this.db.exec(RECHARGE_SCHEMA_SQL);
      await this.db.run("UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?",
        [JSON.stringify(CURRENT_SCHEMA_VER), new Date(this.nowFn()).toISOString(), SCHEMA_VER_KEY, "190"]);
      return;
    }
    schemaSql = (schemaSql || "") + "\n" + RECHARGE_SCHEMA_SQL;
    // 拆离表定义与索引定义：确保旧库升级时先执行 CREATE TABLE 与 ALTER TABLE ADD COLUMN，再创建引用新增列的索引
    const deferredIndexStmts = [];
    if (schemaSql) {
      const tableStmts = [];
      for (const stmt of splitSqlStatements(schemaSql)) {
        if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(stmt)) {
          deferredIndexStmts.push(stmt);
        } else {
          tableStmts.push(stmt);
        }
      }
      if (tableStmts.length > 0) {
        await this.db.exec(tableStmts.join(";\n") + ";");
      }
    }

    // 无论 schemaSql 是否传入，确保多家庭组核心基础表存在
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rule_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        rules_json TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS group_settings (
        group_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (group_id, key)
      );
      CREATE TABLE IF NOT EXISTS rule_changes (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL DEFAULT 'default',
        rule_version INTEGER NOT NULL,
        changed_fields_json TEXT NOT NULL,
        prev_summary TEXT NOT NULL,
        next_summary TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);

    // 先按表读取列清单，只增补缺失列。避免每个新库都发出大量必然失败的 ALTER。
    const migrations = [
      "ALTER TABLE members ADD COLUMN accepted_rule_version INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE usage_reports ADD COLUMN settled_snapshot_id INTEGER DEFAULT NULL",
      "ALTER TABLE usage_reports ADD COLUMN event_ts_ms INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE members ADD COLUMN bound_account_hash TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE members ADD COLUMN bound_account_locked_by_admin INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE members ADD COLUMN account_tier TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE members ADD COLUMN collection_status TEXT NOT NULL DEFAULT 'active'",
      "ALTER TABLE members ADD COLUMN devices_json TEXT NOT NULL DEFAULT '{}'",
      "ALTER TABLE pool_snapshots ADD COLUMN account_hash TEXT NOT NULL DEFAULT ''",
      // v1.7.0 多家庭组与待入组扩展列
      "ALTER TABLE members ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'",
      "ALTER TABLE members ADD COLUMN join_stage TEXT NOT NULL DEFAULT 'active'",
      "ALTER TABLE members ADD COLUMN joined_at_ms INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE members ADD COLUMN join_probe_json TEXT NOT NULL DEFAULT '{}'",
      "ALTER TABLE members ADD COLUMN temporary_pricing_json TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE usage_reports ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'",
      "ALTER TABLE pool_snapshots ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'",
      "ALTER TABLE slice_allocations ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'",
      "ALTER TABLE transactions ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'",
      "ALTER TABLE rule_changes ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'",
      "ALTER TABLE alerts ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'",
      // v1.9.0 联动计费备注与周期去重告警扩展列
      "ALTER TABLE slice_allocations ADD COLUMN pricing_note TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE alerts ADD COLUMN cycle_key TEXT NOT NULL DEFAULT ''",
    ];
    const alters = migrations.map((sql) => {
      const [, table, column] = /^ALTER TABLE (\w+) ADD COLUMN (\w+)/i.exec(sql);
      return { sql, table, column };
    });
    const tables = new Set([...alters.map(a => a.table), "usage_slice_rollups", "member_week_totals"]);
    const readColumns = () => readRowsTogether(this.db, Object.fromEntries(
      [...tables].map(table => [table, { sql: `PRAGMA table_info(${table})` }])
    ));
    const columns = await readColumns();
    const missing = (info) => alters.filter(({ table, column }) =>
      !info[table].some(c => c.name.toLowerCase() === column)
    );
    const pending = missing(columns);
    if (pending.length) {
      try {
        await this.db.batch(pending.map(({ sql }) => ({ sql, params: [] })));
      } catch (err) {
        // 并发冷启动时另一实例可能抢先完成了同一迁移，只有复查全部列存在才能继续。
        if (!/duplicate column name/i.test(String(err?.message)) || missing(await readColumns()).length) throw err;
      }
    }

    // 步骤 C（单事务原子升级两张预汇总表主键，主键前导 group_id，零二级索引）
    const rollupCols = columns.usage_slice_rollups;
    if (rollupCols.length === 0) {
      await this.db.exec(`
        CREATE TABLE IF NOT EXISTS usage_slice_rollups (
          group_id TEXT NOT NULL DEFAULT 'default',
          pool_key TEXT NOT NULL,
          slice_start_ms INTEGER NOT NULL,
          member_id TEXT NOT NULL,
          request_count INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          weighted_units REAL NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (group_id, pool_key, slice_start_ms, member_id)
        );
      `);
    } else if (!rollupCols.some((c) => c.name === "group_id")) {
      await this.db.batch([
        { sql: "DROP TABLE IF EXISTS usage_slice_rollups_v170", params: [] },
        {
          sql: `CREATE TABLE usage_slice_rollups_v170 (
                  group_id TEXT NOT NULL DEFAULT 'default',
                  pool_key TEXT NOT NULL,
                  slice_start_ms INTEGER NOT NULL,
                  member_id TEXT NOT NULL,
                  request_count INTEGER NOT NULL DEFAULT 0,
                  input_tokens INTEGER NOT NULL DEFAULT 0,
                  output_tokens INTEGER NOT NULL DEFAULT 0,
                  weighted_units REAL NOT NULL DEFAULT 0,
                  updated_at TEXT NOT NULL,
                  PRIMARY KEY (group_id, pool_key, slice_start_ms, member_id)
                )`,
          params: [],
        },
        {
          sql: `INSERT OR REPLACE INTO usage_slice_rollups_v170
                  (group_id, pool_key, slice_start_ms, member_id, request_count, input_tokens, output_tokens, weighted_units, updated_at)
                SELECT COALESCE((SELECT m.group_id FROM members m WHERE m.id = t.member_id), 'default'),
                       t.pool_key, t.slice_start_ms, t.member_id, t.request_count, t.input_tokens, t.output_tokens, t.weighted_units, t.updated_at
                  FROM usage_slice_rollups t`,
          params: [],
        },
        { sql: "DROP TABLE usage_slice_rollups", params: [] },
        { sql: "ALTER TABLE usage_slice_rollups_v170 RENAME TO usage_slice_rollups", params: [] },
      ]);
    }

    const weekTotalCols = columns.member_week_totals;
    if (weekTotalCols.length === 0) {
      await this.db.exec(`
        CREATE TABLE IF NOT EXISTS member_week_totals (
          group_id TEXT NOT NULL DEFAULT 'default',
          pool_key TEXT NOT NULL,
          week_bucket TEXT NOT NULL,
          member_id TEXT NOT NULL,
          attributed_pct REAL NOT NULL DEFAULT 0,
          charge_fen INTEGER NOT NULL DEFAULT 0,
          weighted_units REAL NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (group_id, pool_key, week_bucket, member_id)
        );
      `);
    } else if (!weekTotalCols.some((c) => c.name === "group_id")) {
      await this.db.batch([
        { sql: "DROP TABLE IF EXISTS member_week_totals_v170", params: [] },
        {
          sql: `CREATE TABLE member_week_totals_v170 (
                  group_id TEXT NOT NULL DEFAULT 'default',
                  pool_key TEXT NOT NULL,
                  week_bucket TEXT NOT NULL,
                  member_id TEXT NOT NULL,
                  attributed_pct REAL NOT NULL DEFAULT 0,
                  charge_fen INTEGER NOT NULL DEFAULT 0,
                  weighted_units REAL NOT NULL DEFAULT 0,
                  updated_at TEXT NOT NULL,
                  PRIMARY KEY (group_id, pool_key, week_bucket, member_id)
                )`,
          params: [],
        },
        {
          sql: `INSERT OR REPLACE INTO member_week_totals_v170
                  (group_id, pool_key, week_bucket, member_id, attributed_pct, charge_fen, weighted_units, updated_at)
                SELECT COALESCE((SELECT m.group_id FROM members m WHERE m.id = t.member_id), 'default'),
                       t.pool_key, t.week_bucket, t.member_id, t.attributed_pct, t.charge_fen, t.weighted_units, t.updated_at
                  FROM member_week_totals t`,
          params: [],
        },
        { sql: "DROP TABLE member_week_totals", params: [] },
        { sql: "ALTER TABLE member_week_totals_v170 RENAME TO member_week_totals", params: [] },
      ]);
    }

    // 所有新增列就绪后，去重并批量补齐全部多组复合索引与兼容索引
    const extraIndexesList = splitSqlStatements(`
      CREATE INDEX IF NOT EXISTS idx_members_group ON members (group_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_usage_reports_slice_pool ON usage_reports (slice_start_ms, pool_key);
      CREATE INDEX IF NOT EXISTS idx_usage_reports_member ON usage_reports (member_id, slice_start_ms);
      CREATE INDEX IF NOT EXISTS idx_usage_reports_unsettled ON usage_reports (pool_key, settled_snapshot_id, slice_start_ms);
      CREATE INDEX IF NOT EXISTS idx_usage_reports_group_unsettled ON usage_reports (group_id, pool_key, settled_snapshot_id, slice_start_ms);
      CREATE INDEX IF NOT EXISTS idx_usage_reports_group_slice_pool ON usage_reports (group_id, slice_start_ms, pool_key);
      CREATE INDEX IF NOT EXISTS idx_pool_snapshots_lookup ON pool_snapshots (pool_key, window_key, captured_at_ms);
      CREATE INDEX IF NOT EXISTS idx_pool_snapshots_group_lookup ON pool_snapshots (group_id, pool_key, window_key, captured_at_ms);
      CREATE INDEX IF NOT EXISTS idx_slice_alloc_member_week ON slice_allocations (member_id, week_bucket);
      CREATE INDEX IF NOT EXISTS idx_slice_alloc_pool_week ON slice_allocations (pool_key, week_bucket, member_id);
      CREATE INDEX IF NOT EXISTS idx_slice_alloc_member_created ON slice_allocations (member_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_slice_alloc_time ON slice_allocations (slice_start_ms);
      CREATE INDEX IF NOT EXISTS idx_slice_alloc_group_pool_week ON slice_allocations (group_id, pool_key, week_bucket, member_id);
      CREATE INDEX IF NOT EXISTS idx_slice_alloc_group_time ON slice_allocations (group_id, slice_start_ms);
      CREATE INDEX IF NOT EXISTS idx_slice_alloc_group_member_pool_slice ON slice_allocations (group_id, member_id, pool_key, slice_start_ms);
      CREATE INDEX IF NOT EXISTS idx_transactions_member ON transactions (member_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_transactions_group_created ON transactions (group_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_rule_changes_version ON rule_changes (rule_version DESC);
      CREATE INDEX IF NOT EXISTS idx_rule_changes_group_ver ON rule_changes (group_id, rule_version DESC);
      CREATE INDEX IF NOT EXISTS idx_alerts_ack ON alerts (acknowledged, created_at);
      CREATE INDEX IF NOT EXISTS idx_alerts_dedup ON alerts (kind, pool_key, member_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_alerts_qq ON alerts (qq_notified, created_at);
      CREATE INDEX IF NOT EXISTS idx_alerts_group_ack ON alerts (group_id, acknowledged, created_at);
      CREATE INDEX IF NOT EXISTS idx_alerts_group_dedup ON alerts (group_id, kind, pool_key, member_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_alerts_group_cycle ON alerts (group_id, kind, pool_key, member_id, cycle_key);
    `);
    const seenIndexNames = new Set();
    const uniqueIndexStmts = [];
    for (const stmt of [...deferredIndexStmts, ...extraIndexesList]) {
      const m = stmt.match(/INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/i);
      const key = m ? m[1].toLowerCase() : stmt;
      if (seenIndexNames.has(key)) continue;
      seenIndexNames.add(key);
      uniqueIndexStmts.push({ sql: stmt, params: [] });
    }
    if (uniqueIndexStmts.length > 0) {
      if (typeof this.db.batch === "function") {
        await this.db.batch(uniqueIndexStmts);
      } else {
        await this.db.exec(uniqueIndexStmts.map((s) => s.sql).join(";\n") + ";");
      }
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    // 步骤 A（初始化 'default' 组并搬迁旧版 settings -> group_settings）
    const legacySettingRows = await this.db.all("SELECT key, value, updated_at FROM settings");
    let defaultGroupName = DEFAULT_SETTINGS.family_name;
    for (const r of legacySettingRows) {
      if (r.key === "family_name") {
        try {
          const parsed = JSON.parse(r.value);
          if (typeof parsed === "string" && parsed.trim()) defaultGroupName = parsed.trim();
        } catch {
          if (String(r.value || "").trim()) defaultGroupName = String(r.value).trim();
        }
      }
    }

    await this.db.run(
      `INSERT OR IGNORE INTO groups (id, name, sort_order, status, created_at, updated_at)
       VALUES (?, ?, 0, 'active', ?, ?)`,
      [DEFAULT_GROUP_ID, defaultGroupName, nowIso, nowIso]
    );

    if (prevSchemaVer < 170) {
      const gsBatch = [];
      for (const r of legacySettingRows) {
        if (
          r.key === SCHEMA_VER_KEY ||
          r.key === PRUNE_META_KEY ||
          r.key === LEGACY_DROP_EXCLUDED_KEY
        ) {
          continue;
        }
        gsBatch.push({
          sql: "INSERT OR IGNORE INTO group_settings (group_id, key, value, updated_at) VALUES (?, ?, ?, ?)",
          params: [DEFAULT_GROUP_ID, r.key, r.value, r.updated_at || nowIso],
        });
      }
      if (gsBatch.length > 0) {
        if (typeof this.db.batch === "function") await this.db.batch(gsBatch);
        else for (const s of gsBatch) await this.db.run(s.sql, s.params);
      }

      // 补齐缺失的默认配置项到 default 组
      const existingDefaultRows = await this.db.all(
        "SELECT key FROM group_settings WHERE group_id = ?",
        [DEFAULT_GROUP_ID]
      );
      const existingKeys = new Set(existingDefaultRows.map((x) => x.key));
      const defaultBatch = [];
      for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
        if (!existingKeys.has(key)) {
          defaultBatch.push({
            sql: "INSERT OR IGNORE INTO group_settings (group_id, key, value, updated_at) VALUES (?, ?, ?, ?)",
            params: [DEFAULT_GROUP_ID, key, JSON.stringify(val), nowIso],
          });
        }
      }
      if (defaultBatch.length > 0) {
        if (typeof this.db.batch === "function") await this.db.batch(defaultBatch);
        else for (const s of defaultBatch) await this.db.run(s.sql, s.params);
      }

      // 步骤 B（平滑升级旧默认 quota_snapshot_authority: owner_only -> owner_with_failover，不递增 rule_version）
      if (prevSchemaVer > 0) {
        const authRow = await this.db.first(
          "SELECT value FROM group_settings WHERE group_id = ? AND key = 'quota_snapshot_authority'",
          [DEFAULT_GROUP_ID]
        );
        if (authRow?.value) {
          let parsedAuth = "";
          try {
            parsedAuth = JSON.parse(authRow.value);
          } catch {
            parsedAuth = String(authRow.value);
          }
          if (parsedAuth === "owner_only") {
            await this.db.run(
              "UPDATE group_settings SET value = ?, updated_at = ? WHERE group_id = ? AND key = 'quota_snapshot_authority'",
              [JSON.stringify("owner_with_failover"), nowIso, DEFAULT_GROUP_ID]
            );
          }
        }
      }
    }

    const cntRow = await this.db.first(
      "SELECT COUNT(*) AS cnt FROM members WHERE group_id = ?",
      [DEFAULT_GROUP_ID]
    );
    if (!cntRow || Number(cntRow.cnt) === 0) {
      await this.createMember({
        groupId: DEFAULT_GROUP_ID,
        id: "owner_self",
        name: "组长",
        role: "owner",
        initialBalanceFen: 0,
        lowBalanceFen: 0,
        note: "组长本人设备安装插件后自动计入全组占比，不参与扣费",
      });
    }

    // v162 一次性幂等回填预汇总表（使用 INSERT OR REPLACE，按 group_id 聚合）
    if (prevSchemaVer < 162) {
      await this.db.run(
        `INSERT OR REPLACE INTO usage_slice_rollups
           (group_id, pool_key, slice_start_ms, member_id, request_count, input_tokens, output_tokens, weighted_units, updated_at)
         SELECT group_id, pool_key, slice_start_ms, member_id,
                SUM(request_count),
                SUM(uncached_input_tokens + cache_read_tokens + cache_write_tokens),
                SUM(output_tokens),
                SUM(weighted_units),
                ?
           FROM usage_reports
          GROUP BY group_id, pool_key, slice_start_ms, member_id`,
        [nowIso]
      );
      await this.db.run(
        `INSERT OR REPLACE INTO member_week_totals
           (group_id, pool_key, week_bucket, member_id, attributed_pct, charge_fen, weighted_units, updated_at)
         SELECT group_id, pool_key, week_bucket, member_id,
                SUM(attributed_pct),
                SUM(charge_fen),
                SUM(weighted_units),
                ?
           FROM slice_allocations
          GROUP BY group_id, pool_key, week_bucket, member_id`,
        [nowIso]
      );
    }

    // v163 一次性初始化 default 组各周池历史最低水位线
    if (prevSchemaVer < 163) {
      const seededWatermarks = {};
      for (const pk of ["gemini", "3p"]) {
        const latest = await this.db.first(
          `SELECT remaining_pct, reset_at, captured_at_ms
             FROM pool_snapshots
            WHERE group_id = ? AND pool_key = ? AND window_key = 'weekly'
            ORDER BY captured_at_ms DESC, id DESC
            LIMIT 1`,
          [DEFAULT_GROUP_ID, pk]
        );
        if (!latest) continue;
        const latestResetAt = String(latest.reset_at || "");
        const latestCapMs = Number(latest.captured_at_ms || 0);
        const minRow = await this.db.first(
          `SELECT MIN(remaining_pct) AS min_pct
             FROM pool_snapshots
            WHERE group_id = ?
              AND pool_key = ?
              AND window_key = 'weekly'
              AND captured_at_ms >= ?
              AND COALESCE(reset_at, '') = ?`,
          [DEFAULT_GROUP_ID, pk, Math.max(0, latestCapMs - 8 * 24 * 3600 * 1000), latestResetAt]
        );
        const latestPct = Number(latest.remaining_pct);
        const minPct = Number.isFinite(Number(minRow?.min_pct))
          ? Math.min(latestPct, Number(minRow.min_pct))
          : latestPct;
        const resetAtMs = latestResetAt ? Date.parse(latestResetAt) : NaN;
        seededWatermarks[pk] = {
          weekBucket: deriveWeekBucket(latestResetAt, latestCapMs),
          resetAt: latestResetAt || null,
          resetAtMs: Number.isFinite(resetAtMs) ? resetAtMs : null,
          minRemainingPct: Math.round(minPct * 1000) / 1000,
          updatedAtMs: latestCapMs,
          pendingReset: null,
        };
      }
      if (Object.keys(seededWatermarks).length > 0) {
        await this.saveCycleWatermarks(seededWatermarks, DEFAULT_GROUP_ID, nowIso);
      }
    }

    // 步骤 D（v170 初始化已确认周期单调基准 confirmedResetFloorMs，立即激活防旧副本倒流保护）
    if (prevSchemaVer < 170) {
      const wmRow = await this.db.first(
        "SELECT value FROM group_settings WHERE group_id = ? AND key = ?",
        [DEFAULT_GROUP_ID, CYCLE_WATERMARK_KEY]
      );
      const ownerRow = await this.db.first(
        "SELECT bound_account_hash FROM members WHERE group_id = ? AND role = 'owner' AND status = 'active' ORDER BY created_at ASC LIMIT 1",
        [DEFAULT_GROUP_ID]
      );
      const ownerHash = normalizeAccountHash(ownerRow?.bound_account_hash || "");
      const watermarks = parseJsonObjectSafe(wmRow?.value || "{}");
      let changed = false;

      for (const pk of ["gemini", "3p"]) {
        const wm = watermarks[pk];
        if (!wm || typeof wm !== "object") continue;
        const rMs = Number(wm.resetAtMs || (wm.resetAt ? Date.parse(wm.resetAt) : NaN));
        if (Number.isFinite(rMs) && rMs > 0) {
          if (!Number.isFinite(Number(wm.confirmedResetFloorMs)) || Number(wm.confirmedResetFloorMs) <= 0) {
            wm.confirmedResetFloorMs = rMs;
            wm.confirmedAtMs = Number(wm.updatedAtMs) || nowMs;
            wm.confirmedOwnerHash = normalizeAccountHash(wm.confirmedOwnerHash || "") || ownerHash;
            changed = true;
          }
          if (!wm.resetAt) {
            const latest = await this.db.first(
              `SELECT reset_at FROM pool_snapshots
                WHERE group_id = ? AND pool_key = ? AND window_key = 'weekly'
                ORDER BY captured_at_ms DESC, id DESC LIMIT 1`,
              [DEFAULT_GROUP_ID, pk]
            );
            if (latest?.reset_at) {
              wm.resetAt = String(latest.reset_at);
              changed = true;
            }
          }
          if (!("pendingReset" in wm)) {
            wm.pendingReset = null;
            changed = true;
          }
        }
      }
      if (changed) {
        await this.saveCycleWatermarks(watermarks, DEFAULT_GROUP_ID, nowIso);
      }
    }

    // 步骤 E（v180 幂等迁移与 MODEL_PLACEHOLDER_* 误判 3P 洗冤纠偏）
    if (prevSchemaVer < 180) {
      const affectedBuckets = await this.db.all(
        `SELECT DISTINCT group_id, slice_start_ms, member_id
           FROM usage_reports
          WHERE pool_key = '3p'
            AND LOWER(model_name) LIKE 'model_placeholder_%'
            AND (settled_snapshot_id IS NULL OR settled_snapshot_id <= 0)`
      );

      if (affectedBuckets.length > 0) {
        await this.db.run(
          `UPDATE usage_reports
              SET pool_key = 'gemini'
            WHERE pool_key = '3p'
              AND LOWER(model_name) LIKE 'model_placeholder_%'
              AND (settled_snapshot_id IS NULL OR settled_snapshot_id <= 0)`
        );

        for (const b of affectedBuckets) {
          const gid = String(b.group_id || DEFAULT_GROUP_ID);
          const sliceMs = Number(b.slice_start_ms || 0);
          const mid = String(b.member_id || "");
          if (!mid) continue;

          // 重新精确聚合 '3p' 桶：若归零则删除，否则覆写为精确汇总
          const p3Agg = await this.db.first(
            `SELECT COALESCE(SUM(request_count), 0) AS reqs,
                    COALESCE(SUM(uncached_input_tokens + cache_read_tokens + cache_write_tokens), 0) AS in_toks,
                    COALESCE(SUM(output_tokens), 0) AS out_toks,
                    COALESCE(SUM(weighted_units), 0) AS units
               FROM usage_reports
              WHERE group_id = ? AND pool_key = '3p' AND slice_start_ms = ? AND member_id = ?`,
            [gid, sliceMs, mid]
          );
          if (Number(p3Agg?.reqs || 0) <= 0) {
            await this.db.run(
              `DELETE FROM usage_slice_rollups
                WHERE group_id = ? AND pool_key = '3p' AND slice_start_ms = ? AND member_id = ?`,
              [gid, sliceMs, mid]
            );
          } else {
            await this.db.run(
              `INSERT INTO usage_slice_rollups
                 (group_id, pool_key, slice_start_ms, member_id, request_count, input_tokens, output_tokens, weighted_units, updated_at)
               VALUES (?, '3p', ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(group_id, pool_key, slice_start_ms, member_id) DO UPDATE SET
                 request_count = excluded.request_count,
                 input_tokens = excluded.input_tokens,
                 output_tokens = excluded.output_tokens,
                 weighted_units = excluded.weighted_units,
                 updated_at = excluded.updated_at`,
              [
                gid,
                sliceMs,
                mid,
                Number(p3Agg.reqs || 0),
                Number(p3Agg.in_toks || 0),
                Number(p3Agg.out_toks || 0),
                Number(p3Agg.units || 0),
                nowIso,
              ]
            );
          }

          // 重新精确聚合 'gemini' 桶：直接覆写精确汇总，绝不重复累加
          const gemAgg = await this.db.first(
            `SELECT COALESCE(SUM(request_count), 0) AS reqs,
                    COALESCE(SUM(uncached_input_tokens + cache_read_tokens + cache_write_tokens), 0) AS in_toks,
                    COALESCE(SUM(output_tokens), 0) AS out_toks,
                    COALESCE(SUM(weighted_units), 0) AS units
               FROM usage_reports
              WHERE group_id = ? AND pool_key = 'gemini' AND slice_start_ms = ? AND member_id = ?`,
            [gid, sliceMs, mid]
          );
          if (Number(gemAgg?.reqs || 0) > 0) {
            await this.db.run(
              `INSERT INTO usage_slice_rollups
                 (group_id, pool_key, slice_start_ms, member_id, request_count, input_tokens, output_tokens, weighted_units, updated_at)
               VALUES (?, 'gemini', ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(group_id, pool_key, slice_start_ms, member_id) DO UPDATE SET
                 request_count = excluded.request_count,
                 input_tokens = excluded.input_tokens,
                 output_tokens = excluded.output_tokens,
                 weighted_units = excluded.weighted_units,
                 updated_at = excluded.updated_at`,
              [
                gid,
                sliceMs,
                mid,
                Number(gemAgg.reqs || 0),
                Number(gemAgg.in_toks || 0),
                Number(gemAgg.out_toks || 0),
                Number(gemAgg.units || 0),
                nowIso,
              ]
            );
          }
        }
      }

      // 清理洗冤后已无真实 3P 消耗记录的未确认误报告警（兼容 'rule_violation_3p' 与 'pool_violation'）
      const unacked3pAlerts = await this.db.all(
        `SELECT id, group_id, member_id
           FROM alerts
          WHERE acknowledged = 0
            AND kind IN ('rule_violation_3p', 'pool_violation')
            AND member_id != ''`
      );
      const cutoff7dMs = nowMs - 7 * 24 * 3600 * 1000;
      for (const alt of unacked3pAlerts) {
        const gid = String(alt.group_id || DEFAULT_GROUP_ID);
        const p3Check = await this.db.first(
          `SELECT COALESCE(SUM(request_count), 0) AS cnt
             FROM usage_slice_rollups
            WHERE group_id = ? AND pool_key = '3p' AND member_id = ? AND slice_start_ms >= ?`,
          [gid, alt.member_id, cutoff7dMs]
        );
        if (Number(p3Check?.cnt || 0) <= 0) {
          await this.db.run("DELETE FROM alerts WHERE id = ?", [alt.id]);
        }
      }
    }

    // 步骤 F（v190 预置规则模板幂等入库，严禁改动存量 'default' 家庭组配置与 rule_version）
    if (prevSchemaVer < 190) {
      for (const tpl of BUILTIN_RULE_TEMPLATES) {
        await this.db.run(
          `INSERT OR IGNORE INTO rule_templates
             (id, name, description, rules_json, is_builtin, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            tpl.id,
            tpl.name,
            tpl.description,
            JSON.stringify(tpl.rules),
            tpl.is_builtin,
            tpl.sort_order,
            nowIso,
            nowIso,
          ]
        );
      }
    }

    await this.db.run(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
      [SCHEMA_VER_KEY, JSON.stringify(CURRENT_SCHEMA_VER), nowIso]
    );
  }

  async assertGroupExists(groupId = DEFAULT_GROUP_ID) {
    const gid = normalizeGroupId(groupId);
    const row = await this.db.first("SELECT * FROM groups WHERE id = ?", [gid]);
    if (!row) throw new Error(`未找到家庭组：${gid}`);
    return row;
  }

  /**
   * 跨活跃家庭组账号指纹唯一性检查：
   * 同一 Google 账号（20 位短指纹）同一时刻只能归属唯一一个活跃家庭组；
   * 仅检查 status = 'active' 的其他家庭组，已归档家庭组与同组内共享账号模式互不冲突。
   */
  async findCrossGroupAccountConflict(accountHash = "", targetGroupId = DEFAULT_GROUP_ID, { excludeMemberId = "" } = {}) {
    const cleanHash = normalizeAccountHash(accountHash);
    if (!cleanHash) return null;
    const cleanTargetGid = String(targetGroupId || "").trim();
    const cleanExcludeMid = String(excludeMemberId || "").trim();

    const memRow = await this.db.first(
      `SELECT m.id, m.group_id, m.name, m.role,
              COALESCE(m.bound_account_locked_by_admin, 0) AS bound_account_locked_by_admin,
              g.name AS group_name
         FROM members m
         JOIN groups g ON g.id = m.group_id
        WHERE m.bound_account_hash = ?
          AND m.status != 'archived'
          AND g.status = 'active'
          AND m.group_id != ?
          AND (? = '' OR m.id != ?)
        ORDER BY COALESCE(m.bound_account_locked_by_admin, 0) DESC,
                 CASE WHEN m.role = 'owner' THEN 0 WHEN m.role = 'co_owner' THEN 1 ELSE 2 END,
                 m.created_at ASC
        LIMIT 1`,
      [cleanHash, cleanTargetGid, cleanExcludeMid, cleanExcludeMid]
    );
    if (memRow) {
      const role = normalizeMemberRole(memRow.role);
      return {
        scope: "cross_group",
        source: "member",
        groupId: memRow.group_id,
        groupName: String(memRow.group_name || memRow.group_id),
        memberId: memRow.id,
        memberName: String(
          memRow.name || (role === "owner" ? "组长" : role === "co_owner" ? "组长小号" : "成员")
        ),
        role,
        lockedByAdmin: Number(memRow.bound_account_locked_by_admin || 0) === 1,
      };
    }

    const sharedRow = await this.db.first(
      `SELECT gs.group_id, g.name AS group_name
         FROM group_settings gs
         JOIN groups g ON g.id = gs.group_id
         JOIN group_settings gm ON gm.group_id = gs.group_id AND gm.key = 'account_isolation_mode'
        WHERE gs.key = 'shared_account_hash'
          AND gs.value = ?
          AND gm.value = '"shared_owner_account"'
          AND g.status = 'active'
          AND gs.group_id != ?
        LIMIT 1`,
      [JSON.stringify(cleanHash), cleanTargetGid]
    );
    if (sharedRow) {
      return {
        scope: "cross_group",
        source: "shared_group",
        groupId: sharedRow.group_id,
        groupName: String(sharedRow.group_name || sharedRow.group_id),
        memberId: "",
        memberName: "全组共享账号",
        role: "owner",
        lockedByAdmin: true,
      };
    }
    return null;
  }

  /**
   * 跨组 + 同组独立账号锁（per_member_lock）统一账号指纹唯一性检查：
   * 1. 先检查跨活跃家庭组冲突；
   * 2. 若目标组处于独立账号锁模式（非 shared_owner_account），同时禁止同组内两位非归档成员锁定同一账号指纹，
   *    避免本机侧边栏同指纹多档案冲突（local_duplicate_hash）与主/小号错配。
   */
  async findAccountHashConflict(
    accountHash = "",
    targetGroupId = DEFAULT_GROUP_ID,
    { excludeMemberId = "", includeSameGroup = true, isolationMode = "" } = {}
  ) {
    const cleanHash = normalizeAccountHash(accountHash);
    if (!cleanHash) return null;
    const cross = await this.findCrossGroupAccountConflict(cleanHash, targetGroupId, { excludeMemberId });
    if (cross) return cross;

    const cleanTargetGid = String(targetGroupId || "").trim();
    if (!includeSameGroup || !cleanTargetGid || cleanTargetGid === "__new__") {
      return null;
    }

    let effIsolation = String(isolationMode || "").trim();
    if (!effIsolation) {
      const modeRow = await this.db.first(
        "SELECT value FROM group_settings WHERE group_id = ? AND key = 'account_isolation_mode'",
        [cleanTargetGid]
      );
      if (modeRow?.value) {
        try {
          effIsolation = JSON.parse(modeRow.value);
        } catch {
          effIsolation = String(modeRow.value);
        }
      }
    }
    if (effIsolation === "shared_owner_account") {
      return null;
    }

    const cleanExcludeMid = String(excludeMemberId || "").trim();
    const sameRow = await this.db.first(
      `SELECT m.id, m.group_id, m.name, m.role,
              COALESCE(m.bound_account_locked_by_admin, 0) AS bound_account_locked_by_admin,
              g.name AS group_name
         FROM members m
         JOIN groups g ON g.id = m.group_id
        WHERE m.bound_account_hash = ?
          AND m.status != 'archived'
          AND m.group_id = ?
          AND (? = '' OR m.id != ?)
        ORDER BY COALESCE(m.bound_account_locked_by_admin, 0) DESC,
                 CASE WHEN m.role = 'owner' THEN 0 WHEN m.role = 'co_owner' THEN 1 ELSE 2 END,
                 m.created_at ASC
        LIMIT 1`,
      [cleanHash, cleanTargetGid, cleanExcludeMid, cleanExcludeMid]
    );
    if (sameRow) {
      const role = normalizeMemberRole(sameRow.role);
      return {
        scope: "same_group",
        source: "member",
        groupId: sameRow.group_id,
        groupName: String(sameRow.group_name || sameRow.group_id),
        memberId: sameRow.id,
        memberName: String(
          sameRow.name || (role === "owner" ? "组长" : role === "co_owner" ? "组长小号" : "成员")
        ),
        role,
        lockedByAdmin: Number(sameRow.bound_account_locked_by_admin || 0) === 1,
      };
    }
    return null;
  }

  formatConflictMemberLabel(conflict) {
    if (!conflict) return "成员";
    if (conflict.source === "shared_group") return "全组共享账号";
    const name = String(conflict.memberName || "").trim();
    if (conflict.role === "owner") {
      return name && !name.includes("组长") ? `${name}（组长）` : name || "组长";
    }
    if (conflict.role === "co_owner") {
      return name && !name.includes("组长") && !name.includes("小号") ? `${name}（组长小号）` : name || "组长小号";
    }
    return name || "成员";
  }

  async assertNoCrossGroupAccountConflict(accountHash = "", targetGroupId = DEFAULT_GROUP_ID, opts = {}) {
    const conflict = await this.findCrossGroupAccountConflict(accountHash, targetGroupId, opts);
    if (!conflict) return;
    const who = this.formatConflictMemberLabel(conflict);
    throw new HttpError(
      409,
      `该账号指纹已绑定在活跃家庭组「${conflict.groupName}」的「${who}」下，同一 Google 账号不能同时归属两个家庭组；请先在该家庭组解除账号锁或归档旧组`
    );
  }

  async assertNoAccountHashConflict(accountHash = "", targetGroupId = DEFAULT_GROUP_ID, opts = {}) {
    const conflict = await this.findAccountHashConflict(accountHash, targetGroupId, opts);
    if (!conflict) return;
    const who = this.formatConflictMemberLabel(conflict);
    if (conflict.scope === "same_group") {
      throw new HttpError(
        409,
        `该账号指纹已绑定在本家庭组「${conflict.groupName}」的「${who}」下，独立账号锁模式下同一家庭组内两位成员不能绑定同一 Google 账号；请改用另一账号或先解除原成员的账号锁`
      );
    }
    throw new HttpError(
      409,
      `该账号指纹已绑定在活跃家庭组「${conflict.groupName}」的「${who}」下，同一 Google 账号不能同时归属两个家庭组；请先在该家庭组解除账号锁或归档旧组`
    );
  }

  async getSettings(groupId = DEFAULT_GROUP_ID) {
    const gid = normalizeGroupId(groupId);
    const rows = await this.db.all(
      "SELECT key, value FROM group_settings WHERE group_id = ? UNION ALL SELECT key, value FROM settings WHERE key = ?",
      [gid, PRUNE_META_KEY]
    );
    const out = { ...DEFAULT_SETTINGS };
    let hasExplicitLedgerMode = false;
    let cycleWatermarks = {};
    let quotaLease = null;
    let confirmedPaidTier = "";

    for (const r of rows) {
      if (r.key === CYCLE_WATERMARK_KEY) {
        cycleWatermarks = parseJsonObjectSafe(r.value);
        continue;
      }
      if (r.key === QUOTA_LEASE_KEY) {
        quotaLease = parseJsonObjectSafe(r.value);
        continue;
      }
      if (r.key === CONFIRMED_PAID_TIER_KEY) {
        let parsedTier = "";
        try {
          parsedTier = JSON.parse(r.value);
        } catch {
          parsedTier = String(r.value || "");
        }
        const normTier = normalizeAccountTier(parsedTier);
        if (normTier === "pro" || normTier === "ultra") confirmedPaidTier = normTier;
        continue;
      }
      if (
        r.key === BLACKHOLE_BUFFER_KEY ||
        r.key === SCHEMA_VER_KEY ||
        r.key === PRUNE_META_KEY ||
        r.key === LEGACY_DROP_EXCLUDED_KEY
      ) {
        continue;
      }
      if (r.key === "ledger_mode") hasExplicitLedgerMode = true;
      try {
        out[r.key] = JSON.parse(r.value);
      } catch {
        out[r.key] = r.value;
      }
    }
    if (!hasExplicitLedgerMode) {
      out.ledger_mode = out.calibration_dry_run === false ? "prepaid" : "board_only";
    }
    out.rule_version = Math.max(1, Number(out.rule_version) || 1);
    out.third_party_pricing_mode = normalizeThirdPartyPricingMode(out.third_party_pricing_mode);
    out.third_party_linked_sub_fen_per_pct = nonNegIntOrDefault(
      out.third_party_linked_sub_fen_per_pct,
      DEFAULT_SETTINGS.third_party_linked_sub_fen_per_pct
    );
    out.third_party_linked_over_fen_per_pct = nonNegIntOrDefault(
      out.third_party_linked_over_fen_per_pct,
      DEFAULT_SETTINGS.third_party_linked_over_fen_per_pct
    );
    out.pool_reserve_floor_pct = normalizePctLimit(out.pool_reserve_floor_pct, 95);
    out.member_weekly_cap_pct = normalizePctLimit(out.member_weekly_cap_pct, 100);
    out.apply_cap_to_owner = out.apply_cap_to_owner !== false;
    out.restrict_3p_for_members = Boolean(out.restrict_3p_for_members);
    out.owner_reclaim_enabled = Boolean(out.owner_reclaim_enabled);
    out.owner_reclaim_hours = normalizeOwnerReclaimHours(out.owner_reclaim_hours);
    out.owner_reclaim_threshold_pct = normalizeOwnerReclaimThresholdPct(out.owner_reclaim_threshold_pct);
    out.broadcast_blackhole_to_members = out.broadcast_blackhole_to_members !== false;
    out.usage_rule_note = sanitizeUsageRuleNote(out.usage_rule_note);
    out.account_isolation_mode =
      out.account_isolation_mode === "shared_owner_account" ? "shared_owner_account" : "per_member_lock";
    out.shared_account_hash = normalizeAccountHash(out.shared_account_hash);
    out.plan_tier = out.plan_tier === "pro" || out.plan_tier === "ultra" ? out.plan_tier : "auto";
    out.has_separate_argon_pool = Boolean(out.has_separate_argon_pool);
    out.quota_snapshot_authority = normalizeQuotaAuthority(out.quota_snapshot_authority);

    let lastPruneMs = 0;
    try {
      const pruneRow = rows.findLast(r => r.key === PRUNE_META_KEY);
      if (pruneRow?.value) lastPruneMs = Number(JSON.parse(pruneRow.value)) || 0;
    } catch {}

    Object.defineProperty(out, "_groupId", { value: gid, enumerable: false });
    Object.defineProperty(out, "_lastPruneMs", { value: lastPruneMs, enumerable: false });
    Object.defineProperty(out, "_confirmedPaidTier", { value: confirmedPaidTier, enumerable: false, writable: true });
    Object.defineProperty(out, "_cycleWatermarks", { value: cycleWatermarks, enumerable: false, writable: true });
    Object.defineProperty(out, "_quotaLease", {
      value: quotaLease || {
        ownerLastQuotaAtMs: 0,
        primaryOwnerLastQuotaAtMs: 0,
        ownerReporterMemberId: "",
        ownerReporterRole: "owner",
        ownerReporterName: "",
        holderMemberId: "",
        holderName: "",
        holderAccountHash: "",
        acquiredAtMs: 0,
        expiresAtMs: 0,
      },
      enumerable: false,
      writable: true,
    });
    return out;
  }

  async saveConfirmedPaidTier(
    tier,
    groupId = DEFAULT_GROUP_ID,
    nowIso = new Date(this.nowFn()).toISOString()
  ) {
    const cleanTier = normalizeAccountTier(tier);
    if (cleanTier !== "pro" && cleanTier !== "ultra") return;
    const gid = normalizeGroupId(groupId);
    await this.db.run(
      `INSERT INTO group_settings (group_id, key, value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(group_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      [gid, CONFIRMED_PAID_TIER_KEY, JSON.stringify(cleanTier), nowIso]
    );
  }

  cycleWatermarkStatement(watermarks, groupId, nowIso) {
    return {
      sql: `INSERT INTO group_settings (group_id, key, value, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(group_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      params: [normalizeGroupId(groupId), CYCLE_WATERMARK_KEY, JSON.stringify(watermarks || {}), nowIso],
    };
  }

  async saveCycleWatermarks(
    watermarks,
    groupId = DEFAULT_GROUP_ID,
    nowIso = new Date(this.nowFn()).toISOString()
  ) {
    const { sql, params } = this.cycleWatermarkStatement(watermarks, groupId, nowIso);
    await this.db.run(sql, params);
  }

  async saveQuotaLease(
    lease,
    groupId = DEFAULT_GROUP_ID,
    nowIso = new Date(this.nowFn()).toISOString()
  ) {
    const gid = normalizeGroupId(groupId);
    await this.db.run(
      `INSERT INTO group_settings (group_id, key, value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(group_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      [gid, QUOTA_LEASE_KEY, JSON.stringify(lease || {}), nowIso]
    );
  }

  async listGroups(nowMs = this.nowFn()) {
    const groupRows = await this.db.all(
      `SELECT * FROM groups
        ORDER BY CASE WHEN status = 'archived' THEN 1 ELSE 0 END, sort_order ASC, created_at ASC`
    );
    const out = [];
    for (const g of groupRows) {
      const settings = await this.getSettings(g.id);
      const offlineGraceMs = Math.max(3, Number(settings.offline_grace_minutes) || 12) * 60 * 1000;
      const pools = await this.getLatestPoolSnapshots(g.id);
      const members = await this.db.all(
        `SELECT id, name, role, member_token, status, join_stage, last_seen_at, bound_account_hash,
                COALESCE(bound_account_locked_by_admin, 0) AS bound_account_locked_by_admin,
                COALESCE(account_tier, '') AS account_tier,
                devices_json, collection_status
           FROM members
          WHERE group_id = ?
          ORDER BY CASE WHEN role = 'owner' THEN 0 WHEN role = 'co_owner' THEN 1 ELSE 2 END, created_at ASC`,
        [g.id]
      );
      const activeMembers = members.filter((m) => m.status !== "archived");
      const onlineCount = activeMembers.filter((m) => {
        if (m.status !== "active") return false;
        const ms = m.last_seen_at ? Date.parse(m.last_seen_at) : 0;
        return Boolean(ms && nowMs - ms <= offlineGraceMs);
      }).length;
      const pendingJoinCount = activeMembers.filter(
        (m) => m.status === "active" && normalizeJoinStage(m.join_stage) === "pending_join"
      ).length;
      const alertRow = await this.db.first(
        `SELECT COUNT(*) AS cnt,
                SUM(CASE WHEN severity = 'critical' THEN 1 ELSE 0 END) AS crit
           FROM alerts
          WHERE group_id = ? AND acknowledged = 0`,
        [g.id]
      );
      const owner = activeMembers.find((m) => m.role === "owner") || activeMembers[0] || null;
      const ownerLastSeenMs = owner?.last_seen_at ? Date.parse(owner.last_seen_at) : 0;
      const ownerOnline = Boolean(owner && owner.status === "active" && ownerLastSeenMs && nowMs - ownerLastSeenMs <= offlineGraceMs);
      const ownerCollectionStatus = owner
        ? resolveEffectiveMemberStatus(owner.devices_json || "{}", owner.collection_status || "active", nowMs, offlineGraceMs)
        : "active";
      const ownerAccounts = activeMembers
        .filter((m) => isOwnerLikeRole(m.role))
        .map((m) => {
          const seenMs = m.last_seen_at ? Date.parse(m.last_seen_at) : 0;
          const online = Boolean(m.status === "active" && seenMs && nowMs - seenMs <= offlineGraceMs);
          const mJoinStage = m.role === "owner" ? "active" : normalizeJoinStage(m.join_stage || "active");
          const colStatus =
            mJoinStage === "pending_join"
              ? "pending_join"
              : resolveEffectiveMemberStatus(m.devices_json || "{}", m.collection_status || "active", nowMs, offlineGraceMs);
          return {
            id: m.id,
            name: m.name,
            role: normalizeMemberRole(m.role),
            memberToken: m.member_token || "",
            status: m.status || "active",
            joinStage: mJoinStage,
            boundAccountHash: normalizeAccountHash(m.bound_account_hash || ""),
            boundAccountLockedByAdmin: Number(m.bound_account_locked_by_admin || 0) === 1,
            accountTier: normalizeAccountTier(m.account_tier || ""),
            lastSeenAt: m.last_seen_at || null,
            online,
            collectionStatus: colStatus,
          };
        });
      const quotaSource = this.computeQuotaSource(settings, pools, nowMs, members);

      out.push({
        id: g.id,
        name: g.name,
        sortOrder: Number(g.sort_order || 0),
        status: g.status || "active",
        ledgerMode: settings.ledger_mode === "prepaid" ? "prepaid" : "board_only",
        geminiWeeklyPct: pools?.gemini?.weekly?.remainingPct ?? null,
        thirdPartyWeeklyPct: pools?.["3p"]?.weekly?.remainingPct ?? null,
        geminiResetAt: pools?.gemini?.weekly?.resetAt || null,
        thirdPartyResetAt: pools?.["3p"]?.weekly?.resetAt || null,
        onlineCount,
        memberCount: activeMembers.length,
        pendingJoinCount,
        unackedAlertCount: Number(alertRow?.cnt || 0),
        criticalAlertCount: Number(alertRow?.crit || 0),
        quotaSource,
        ownerMemberId: owner?.id || "",
        ownerName: owner?.name || "组长",
        ownerMemberToken: owner?.member_token || "",
        ownerBoundAccountHash: normalizeAccountHash(owner?.bound_account_hash || ""),
        ownerBoundAccountLockedByAdmin: Number(owner?.bound_account_locked_by_admin || 0) === 1,
        ownerLastSeenAt: owner?.last_seen_at || null,
        ownerOnline,
        ownerCollectionStatus,
        ownerAccounts,
        createdAt: g.created_at,
        updatedAt: g.updated_at,
      });
    }
    return out;
  }

  formatTemplateRow(row) {
    if (!row) return null;
    const rules = sanitizeTemplateRules(parseJsonObjectSafe(row.rules_json || "{}"));
    return {
      id: row.id,
      name: row.name,
      description: String(row.description || ""),
      isBuiltin: Number(row.is_builtin || 0) === 1,
      sortOrder: Number(row.sort_order || 0),
      rules,
      summaryText: formatPricingRuleSummary({ ...DEFAULT_SETTINGS, ...rules }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async listTemplates() {
    const rows = await this.db.all(
      `SELECT * FROM rule_templates
        ORDER BY sort_order ASC, is_builtin DESC, created_at ASC`
    );
    return rows.map((r) => this.formatTemplateRow(r));
  }

  async createTemplate({ name = "", description = "", rules = {}, sortOrder } = {}) {
    const cleanName = String(name || "").trim().slice(0, 80);
    if (!cleanName) throw new Error("模板名称不能为空");
    const cleanDesc = String(description || "").trim().slice(0, 300);
    const cleanRules = sanitizeTemplateRules(rules);

    let templateId = `tpl_${randomHex(6)}`;
    for (let i = 0; i < 6; i++) {
      const dup = await this.db.first("SELECT id FROM rule_templates WHERE id = ?", [templateId]);
      if (!dup) break;
      templateId = `tpl_${randomHex(6)}`;
    }

    let nextSort = 0;
    if (sortOrder !== undefined && sortOrder !== null && Number.isFinite(Number(sortOrder))) {
      nextSort = Math.round(Number(sortOrder));
    } else {
      const sortRow = await this.db.first("SELECT COALESCE(MAX(sort_order), 0) AS max_ord FROM rule_templates");
      nextSort = Number(sortRow?.max_ord || 0) + 10;
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    await this.db.run(
      `INSERT INTO rule_templates (id, name, description, rules_json, is_builtin, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      [templateId, cleanName, cleanDesc, JSON.stringify(cleanRules), nextSort, nowIso, nowIso]
    );
    const row = await this.db.first("SELECT * FROM rule_templates WHERE id = ?", [templateId]);
    return this.formatTemplateRow(row);
  }

  async updateTemplate(templateId, patch = {}) {
    const cleanId = String(templateId || "").trim();
    const cur = await this.db.first("SELECT * FROM rule_templates WHERE id = ?", [cleanId]);
    if (!cur) throw new HttpError(404, "未找到对应的规则模板");

    let nextName = cur.name;
    if (patch.name !== undefined) {
      const trimmed = String(patch.name || "").trim().slice(0, 80);
      if (!trimmed) throw new Error("模板名称不能为空");
      nextName = trimmed;
    }
    const nextDesc =
      patch.description !== undefined ? String(patch.description || "").trim().slice(0, 300) : cur.description;
    const prevRulesObj = parseJsonObjectSafe(cur.rules_json || "{}");
    let nextRules;
    if (patch.rules !== undefined) {
      let incomingRules = patch.rules;
      if (typeof incomingRules === "string") {
        try {
          incomingRules = JSON.parse(incomingRules || "{}");
        } catch {
          throw new Error("规则模板 JSON 格式不正确");
        }
      }
      if (!incomingRules || typeof incomingRules !== "object" || Array.isArray(incomingRules)) {
        throw new Error("规则模板 rules 必须为 JSON 对象");
      }
      nextRules = sanitizeTemplateRules({ ...prevRulesObj, ...incomingRules });
    } else {
      nextRules = sanitizeTemplateRules(prevRulesObj);
    }
    const nextSort =
      patch.sortOrder !== undefined && patch.sortOrder !== null && Number.isFinite(Number(patch.sortOrder))
        ? Math.round(Number(patch.sortOrder))
        : Number(cur.sort_order || 0);

    const nowIso = new Date(this.nowFn()).toISOString();
    await this.db.run(
      `UPDATE rule_templates
          SET name = ?, description = ?, rules_json = ?, sort_order = ?, updated_at = ?
        WHERE id = ?`,
      [nextName, nextDesc, JSON.stringify(nextRules), nextSort, nowIso, cleanId]
    );
    const updated = await this.db.first("SELECT * FROM rule_templates WHERE id = ?", [cleanId]);
    return this.formatTemplateRow(updated);
  }

  async deleteTemplate(templateId) {
    const cleanId = String(templateId || "").trim();
    const cur = await this.db.first("SELECT id FROM rule_templates WHERE id = ?", [cleanId]);
    if (!cur) throw new HttpError(404, "未找到对应的规则模板");
    await this.db.run("DELETE FROM rule_templates WHERE id = ?", [cleanId]);
    return { ok: true, deletedId: cleanId };
  }

  async createGroup({
    name = "",
    copyFromGroupId = "",
    templateId = "",
    ownerAccountHash = "",
    ownerName = "组长",
  } = {}) {
    const cleanName = String(name || "").trim().slice(0, 60);
    if (!cleanName) throw new Error("家庭组名称不能为空");

    let cleanOwnerHash = "";
    const rawHash = String(ownerAccountHash || "").trim();
    if (rawHash) {
      cleanOwnerHash = normalizeAccountHash(rawHash);
      if (!cleanOwnerHash) {
        throw new Error("组长预锁账号指纹格式不正确（需为 20 位十六进制短指纹，严禁提交明文邮箱）");
      }
      await this.assertNoCrossGroupAccountConflict(cleanOwnerHash, "__new__");
    }

    const seedSettings = { ...DEFAULT_SETTINGS };
    const cleanTemplateId = String(templateId || "").trim();
    if (cleanTemplateId) {
      const tplRow = await this.db.first("SELECT * FROM rule_templates WHERE id = ?", [cleanTemplateId]);
      if (!tplRow) {
        throw new HttpError(404, `未找到指定的规则模板：${cleanTemplateId}`);
      }
      const tplRules = sanitizeTemplateRules(parseJsonObjectSafe(tplRow.rules_json || "{}"));
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (key in tplRules) {
          seedSettings[key] = tplRules[key];
        }
      }
      seedSettings.calibration_dry_run = seedSettings.ledger_mode !== "prepaid";
      if (normalizeThirdPartyPricingMode(seedSettings.third_party_pricing_mode) === "linked_gemini") {
        seedSettings.third_party_fen_per_weekly_pct = seedSettings.third_party_linked_over_fen_per_pct;
      }
      seedSettings.rule_version = 1;
      seedSettings.shared_account_hash = "";
      seedSettings.has_separate_argon_pool = false;
    } else if (copyFromGroupId && String(copyFromGroupId).trim()) {
      const srcGid = normalizeGroupId(copyFromGroupId);
      const srcExists = await this.db.first("SELECT id FROM groups WHERE id = ?", [srcGid]);
      if (srcExists) {
        const srcSettings = await this.getSettings(srcGid);
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (key in srcSettings) {
            seedSettings[key] = srcSettings[key];
          }
        }
        seedSettings.calibration_dry_run = seedSettings.ledger_mode !== "prepaid";
        if (normalizeThirdPartyPricingMode(seedSettings.third_party_pricing_mode) === "linked_gemini") {
          seedSettings.third_party_fen_per_weekly_pct = seedSettings.third_party_linked_over_fen_per_pct;
        }
        // 新建组独立起点：重置版本号、共享指纹与 Argon 探测标记
        seedSettings.rule_version = 1;
        seedSettings.shared_account_hash = "";
        seedSettings.has_separate_argon_pool = false;
      }
    }
    seedSettings.family_name = cleanName;

    let groupId = `grp_${randomHex(4)}`;
    for (let i = 0; i < 6; i++) {
      const dup = await this.db.first("SELECT id FROM groups WHERE id = ?", [groupId]);
      if (!dup) break;
      groupId = `grp_${randomHex(4)}`;
    }

    const sortRow = await this.db.first("SELECT COALESCE(MAX(sort_order), 0) AS max_ord FROM groups");
    const nextSortOrder = Number(sortRow?.max_ord || 0) + 1;
    const nowIso = new Date(this.nowFn()).toISOString();

    await this.db.run(
      `INSERT INTO groups (id, name, sort_order, status, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?)`,
      [groupId, cleanName, nextSortOrder, nowIso, nowIso]
    );

    for (const [k, v] of Object.entries(seedSettings)) {
      await this.db.run(
        `INSERT INTO group_settings (group_id, key, value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(group_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        [groupId, k, JSON.stringify(v), nowIso]
      );
    }

    const owner = await this.createMember({
      groupId,
      id: `owner_${groupId}`,
      name: String(ownerName || "组长").trim() || "组长",
      role: "owner",
      initialBalanceFen: 0,
      lowBalanceFen: 0,
      boundAccountHash: cleanOwnerHash,
      boundAccountLockedByAdmin: Boolean(cleanOwnerHash),
      joinStage: "active",
      note: "组长本人设备安装插件后自动计入全组占比，不参与扣费",
    });

    const groupRow = await this.db.first("SELECT * FROM groups WHERE id = ?", [groupId]);
    return {
      ok: true,
      group: {
        id: groupRow.id,
        name: groupRow.name,
        sortOrder: Number(groupRow.sort_order || 0),
        status: groupRow.status,
        createdAt: groupRow.created_at,
        updatedAt: groupRow.updated_at,
      },
      owner,
    };
  }

  async updateGroup(groupId, patch = {}) {
    const cur = await this.assertGroupExists(groupId);
    const nextName =
      patch.name !== undefined ? String(patch.name || "").trim().slice(0, 60) || cur.name : cur.name;
    const nextSort =
      patch.sortOrder !== undefined && Number.isFinite(Number(patch.sortOrder))
        ? Math.round(Number(patch.sortOrder))
        : Number(cur.sort_order || 0);
    const nextStatus =
      patch.status === "archived" || patch.status === "active" ? patch.status : cur.status;

    if (nextStatus === "archived" && cur.status !== "archived") {
      const otherActive = await this.db.first(
        "SELECT COUNT(*) AS cnt FROM groups WHERE status = 'active' AND id != ?",
        [cur.id]
      );
      if (Number(otherActive?.cnt || 0) < 1) {
        throw new Error("至少需保留 1 个活跃家庭组，无法归档最后一个家庭组");
      }
    } else if (nextStatus === "active" && cur.status === "archived") {
      const groupSettings = await this.getSettings(cur.id);
      if (groupSettings.account_isolation_mode === "shared_owner_account" && groupSettings.shared_account_hash) {
        await this.assertNoCrossGroupAccountConflict(groupSettings.shared_account_hash, cur.id);
      }
      const groupMembers = await this.db.all(
        "SELECT id, bound_account_hash FROM members WHERE group_id = ? AND status != 'archived' AND bound_account_hash != ''",
        [cur.id]
      );
      for (const gm of groupMembers) {
        await this.assertNoAccountHashConflict(gm.bound_account_hash, cur.id, {
          excludeMemberId: gm.id,
          isolationMode: groupSettings.account_isolation_mode,
        });
      }
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    await this.db.run(
      "UPDATE groups SET name = ?, sort_order = ?, status = ?, updated_at = ? WHERE id = ?",
      [nextName, nextSort, nextStatus, nowIso, cur.id]
    );

    if (nextName !== cur.name) {
      await this.db.run(
        `INSERT INTO group_settings (group_id, key, value, updated_at)
         VALUES (?, 'family_name', ?, ?)
         ON CONFLICT(group_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        [cur.id, JSON.stringify(nextName), nowIso]
      );
    }

    const updated = await this.db.first("SELECT * FROM groups WHERE id = ?", [cur.id]);
    return {
      id: updated.id,
      name: updated.name,
      sortOrder: Number(updated.sort_order || 0),
      status: updated.status,
      createdAt: updated.created_at,
      updatedAt: updated.updated_at,
    };
  }

  async updateSettings(patch = {}, groupId = DEFAULT_GROUP_ID) {
    const gid = normalizeGroupId(groupId);
    await this.assertGroupExists(gid);

    const allowedKeys = new Set(Object.keys(DEFAULT_SETTINGS));
    const before = await this.getSettings(gid);
    const normalized = { ...(patch || {}) };
    const changeNote = String(patch?.change_note || patch?.note || "").trim().slice(0, 160);
    delete normalized.rule_version;

    if (normalized.ledger_mode === "board_only" || normalized.ledger_mode === "prepaid") {
      normalized.calibration_dry_run = normalized.ledger_mode !== "prepaid";
    } else if (normalized.calibration_dry_run !== undefined) {
      normalized.ledger_mode = normalized.calibration_dry_run ? "board_only" : "prepaid";
    }
    if ("pool_reserve_floor_pct" in normalized) {
      normalized.pool_reserve_floor_pct = normalizePctLimit(normalized.pool_reserve_floor_pct, 95);
    }
    for (const priceKey of [
      "gemini_fen_per_weekly_pct",
      "third_party_fen_per_weekly_pct",
      "third_party_linked_sub_fen_per_pct",
      "third_party_linked_over_fen_per_pct",
      "gemini_fen_per_million_units",
      "third_party_fen_per_million_units",
    ]) {
      if (priceKey in normalized) {
        const rawN = Number(normalized[priceKey]);
        if (!Number.isFinite(rawN) || rawN < 0) {
          throw new Error("单价必须为不小于 0 的有效数值");
        }
        normalized[priceKey] = Math.min(10_000_000, Math.round(rawN));
      }
    }
    if ("third_party_pricing_mode" in normalized) {
      normalized.third_party_pricing_mode = normalizeThirdPartyPricingMode(normalized.third_party_pricing_mode);
    }
    if ("member_weekly_cap_pct" in normalized) {
      normalized.member_weekly_cap_pct = normalizePctLimit(normalized.member_weekly_cap_pct, 100);
    }
    if ("apply_cap_to_owner" in normalized) {
      normalized.apply_cap_to_owner = Boolean(normalized.apply_cap_to_owner);
    }
    if ("restrict_3p_for_members" in normalized) {
      normalized.restrict_3p_for_members = Boolean(normalized.restrict_3p_for_members);
    }
    if ("owner_reclaim_enabled" in normalized) {
      normalized.owner_reclaim_enabled = Boolean(normalized.owner_reclaim_enabled);
    }
    if ("owner_reclaim_hours" in normalized) {
      normalized.owner_reclaim_hours = normalizeOwnerReclaimHours(normalized.owner_reclaim_hours);
    }
    if ("owner_reclaim_threshold_pct" in normalized) {
      normalized.owner_reclaim_threshold_pct = normalizeOwnerReclaimThresholdPct(normalized.owner_reclaim_threshold_pct);
    }
    if ("broadcast_blackhole_to_members" in normalized) {
      normalized.broadcast_blackhole_to_members = Boolean(normalized.broadcast_blackhole_to_members);
    }
    if ("usage_rule_note" in normalized) {
      normalized.usage_rule_note = sanitizeUsageRuleNote(normalized.usage_rule_note);
    }
    if ("account_isolation_mode" in normalized) {
      normalized.account_isolation_mode =
        normalized.account_isolation_mode === "shared_owner_account" ? "shared_owner_account" : "per_member_lock";
    }
    if ("quota_snapshot_authority" in normalized) {
      normalized.quota_snapshot_authority = normalizeQuotaAuthority(normalized.quota_snapshot_authority);
    }
    if (patch?.lockOwnerAccount === true) {
      const ownerRow = await this.db.first(
        "SELECT bound_account_hash FROM members WHERE group_id = ? AND role = 'owner' AND status = 'active' ORDER BY created_at ASC LIMIT 1",
        [gid]
      );
      const ownerHash = normalizeAccountHash(ownerRow?.bound_account_hash || "");
      if (!ownerHash) {
        throw new Error("组长插件尚未同步到当前账号指纹，请先打开 Antigravity 侧边栏同步一次后再锁定");
      }
      normalized.shared_account_hash = ownerHash;
    }
    if ("shared_account_hash" in normalized) {
      const rawHash = String(normalized.shared_account_hash || "").trim();
      if (!rawHash) {
        normalized.shared_account_hash = "";
      } else {
        const cleanHash = normalizeAccountHash(rawHash);
        if (!cleanHash) {
          throw new Error("共享账号指纹格式不正确（需为 20 位十六进制短指纹，严禁提交明文邮箱）");
        }
        normalized.shared_account_hash = cleanHash;
      }
    }
    if ("plan_tier" in normalized) {
      normalized.plan_tier =
        normalized.plan_tier === "pro" || normalized.plan_tier === "ultra" ? normalized.plan_tier : "auto";
    }
    if ("has_separate_argon_pool" in normalized) {
      normalized.has_separate_argon_pool = Boolean(normalized.has_separate_argon_pool);
    }

    const nextIsolationMode =
      "account_isolation_mode" in normalized ? normalized.account_isolation_mode : before.account_isolation_mode;
    const nextSharedHash =
      "shared_account_hash" in normalized ? normalized.shared_account_hash : before.shared_account_hash;
    if (nextIsolationMode === "shared_owner_account" && nextSharedHash) {
      const grpRow = await this.db.first("SELECT status FROM groups WHERE id = ?", [gid]);
      if (!grpRow || grpRow.status === "active") {
        await this.assertNoCrossGroupAccountConflict(nextSharedHash, gid);
      }
    }

    const before3pMode = normalizeThirdPartyPricingMode(before.third_party_pricing_mode);
    const after3pMode =
      "third_party_pricing_mode" in normalized ? normalized.third_party_pricing_mode : before3pMode;
    const afterLinkedSub =
      "third_party_linked_sub_fen_per_pct" in normalized
        ? normalized.third_party_linked_sub_fen_per_pct
        : before.third_party_linked_sub_fen_per_pct;
    const afterLinkedOver =
      "third_party_linked_over_fen_per_pct" in normalized
        ? normalized.third_party_linked_over_fen_per_pct
        : before.third_party_linked_over_fen_per_pct;
    // 当处于或切入 linked_gemini 模式时，强制校验 0 <= sub <= over 并镜像保底单价
    if (after3pMode === "linked_gemini") {
      if (Number(afterLinkedSub) > Number(afterLinkedOver)) {
        throw new Error("联动补贴段单价不得高于超出稀缺段单价");
      }
      normalized.third_party_fen_per_weekly_pct = afterLinkedOver;
    }

    const beforeReclaimEnabled = Boolean(before.owner_reclaim_enabled);
    const afterReclaimEnabled =
      "owner_reclaim_enabled" in normalized ? normalized.owner_reclaim_enabled : beforeReclaimEnabled;

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    const changedPricingFields = {};
    for (const k of RULE_PRICING_KEYS) {
      if (!(k in normalized) || normalized[k] === undefined) continue;
      // 防误升 rule_version：flat->flat 时忽略联动补贴/超出单价的无关回传
      if (
        (k === "third_party_linked_sub_fen_per_pct" || k === "third_party_linked_over_fen_per_pct") &&
        before3pMode === "flat" &&
        after3pMode === "flat"
      ) {
        continue;
      }
      // 防重复报两项：处于或切入 linked_gemini 时，不因镜像 third_party_fen_per_weekly_pct 额外计入变更
      if (k === "third_party_fen_per_weekly_pct" && after3pMode === "linked_gemini") {
        continue;
      }
      // 防误升 rule_version：owner_reclaim_enabled 修改前后均为 false 时，忽略 hours/threshold 无关回传
      if (
        (k === "owner_reclaim_hours" || k === "owner_reclaim_threshold_pct") &&
        !beforeReclaimEnabled &&
        !afterReclaimEnabled
      ) {
        continue;
      }
      if (normalized[k] !== before[k]) {
        changedPricingFields[k] = { before: before[k], after: normalized[k] };
      }
    }

    let nextRuleVersion = Number(before.rule_version) || 1;
    const pricingChanged = Object.keys(changedPricingFields).length > 0;
    if (pricingChanged) {
      nextRuleVersion = nextRuleVersion + 1;
      normalized.rule_version = nextRuleVersion;
    }

    // 规则、版本、变更历史和通知同批提交，任何一条失败时沿用旧规则。
    const writes = [];
    const enqueue = (sql, params) => writes.push({ sql, params });
    if (patch.expectedRuleVersion != null && Number(patch.expectedRuleVersion) !== Number(before.rule_version)) {
      throw new HttpError(409, "规则已在其他窗口变更，请重新载入并核对后再保存");
    }
    // 同一事务内再次校验版本。冲突时利用 NOT NULL 约束终止整批。
    if (pricingChanged || patch.expectedRuleVersion != null) {
      enqueue(
        `INSERT INTO group_settings (group_id, key, value, updated_at)
         SELECT ?, 'rule_version', NULL, ?
          WHERE COALESCE((SELECT CAST(value AS INTEGER) FROM group_settings
                           WHERE group_id = ? AND key = 'rule_version'), 1) != ?`,
        [gid, nowIso, gid, Number(before.rule_version)]
      );
    }
    for (const [k, v] of Object.entries(normalized)) {
      if (!allowedKeys.has(k)) continue;
      enqueue(
        `INSERT INTO group_settings (group_id, key, value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(group_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        [gid, k, JSON.stringify(v), nowIso]
      );
    }

    if ("family_name" in normalized && String(normalized.family_name || "").trim()) {
      enqueue("UPDATE groups SET name = ?, updated_at = ? WHERE id = ?", [
        String(normalized.family_name).trim().slice(0, 60),
        nowIso,
        gid,
      ]);
    }

    const after = { ...before, ...normalized };

    if (pricingChanged) {
      const prevSummary = formatPricingRuleSummary(before);
      const nextSummary = formatPricingRuleSummary(after);
      enqueue(
        `INSERT INTO rule_changes (id, group_id, rule_version, changed_fields_json, prev_summary, next_summary, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `rc_${randomHex(8)}`,
          gid,
          nextRuleVersion,
          JSON.stringify(changedPricingFields),
          prevSummary,
          nextSummary,
          changeNote,
          nowIso,
        ]
      );
      enqueue(
        "UPDATE members SET accepted_rule_version = ?, updated_at = ? WHERE group_id = ? AND role IN ('owner', 'co_owner')",
        [nextRuleVersion, nowIso, gid]
      );
      const confirmHint =
        after.ledger_mode === "prepaid"
          ? "普通成员在侧边栏确认新规则前，系统不会按新单价静默扣费。"
          : "全体成员侧边栏已弹出变更对比，需各自查看确认。";
      enqueue(
        `INSERT INTO alerts (id, group_id, kind, severity, pool_key, member_id, missing_pct, title, detail, acknowledged, qq_notified, created_at)
         VALUES (?, ?, 'rule_change', 'info', '', '', 0, ?, ?, 0, 1, ?)`,
        [
          `alt_${randomHex(8)}`,
          gid,
          `规则版本已更新为 v${nextRuleVersion}`,
          `由「${prevSummary}」变更为「${nextSummary}」${changeNote ? `（说明：${changeNote}）` : ""}。${confirmHint}`,
          nowIso,
        ]
      );
    }

    if (writes.length) {
      try {
        await this.db.batch(writes);
      } catch (err) {
        if (/NOT NULL constraint failed: group_settings\.value/.test(String(err?.message))) {
          throw new HttpError(409, "规则已在其他窗口变更，请重新载入并核对后再保存");
        }
        throw err;
      }
    }
    return this.getSettings(gid);
  }

  async loadBlackholeBuffer(groupId = DEFAULT_GROUP_ID) {
    const gid = normalizeGroupId(groupId);
    const row = await this.db.first(
      "SELECT value FROM group_settings WHERE group_id = ? AND key = ?",
      [gid, BLACKHOLE_BUFFER_KEY]
    );
    if (!row?.value) return { gemini: [], "3p": [] };
    try {
      const parsed = JSON.parse(row.value);
      return {
        gemini: Array.isArray(parsed?.gemini) ? parsed.gemini : [],
        "3p": Array.isArray(parsed?.["3p"]) ? parsed["3p"] : [],
      };
    } catch {
      return { gemini: [], "3p": [] };
    }
  }

  async saveBlackholeBuffer(buf, groupId = DEFAULT_GROUP_ID) {
    const gid = normalizeGroupId(groupId);
    const nowIso = new Date(this.nowFn()).toISOString();
    await this.db.run(
      `INSERT INTO group_settings (group_id, key, value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(group_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      [gid, BLACKHOLE_BUFFER_KEY, JSON.stringify(buf), nowIso]
    );
  }

  async maybePruneOldData(nowMs = this.nowFn(), preloadedSettings = null) {
    try {
      let lastPruneMs = Number(preloadedSettings?._lastPruneMs || 0);
      if (!preloadedSettings) {
        const row = await this.db.first("SELECT value FROM settings WHERE key = ?", [PRUNE_META_KEY]);
        lastPruneMs = row?.value ? Number(JSON.parse(row.value)) : 0;
      }
      if (Number.isFinite(lastPruneMs) && lastPruneMs > 0 && nowMs - lastPruneMs < 12 * 3600 * 1000) return;

      const cutoff30d = nowMs - 30 * 24 * 3600 * 1000;
      // v1.7.0 静默组保护：永远保留每个家庭组、每个池与窗口的最后一条水位快照作为历史基线
      await this.db.batch([{
        sql: `DELETE FROM pool_snapshots
          WHERE pool_key IN ('gemini', '3p')
            AND window_key IN ('5h', 'weekly')
            AND captured_at_ms < ?
            AND id NOT IN (
              SELECT MAX(id) FROM pool_snapshots GROUP BY group_id, pool_key, window_key
            )`,
        params: [cutoff30d],
      }, {
        sql: "DELETE FROM usage_reports WHERE settled_snapshot_id IS NOT NULL AND slice_start_ms < ?",
        params: [cutoff30d],
      }, {
        sql: "DELETE FROM usage_slice_rollups WHERE pool_key IN ('gemini', '3p') AND slice_start_ms < ?",
        params: [cutoff30d],
      }, {
        sql: "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        params: [PRUNE_META_KEY, JSON.stringify(nowMs), new Date(nowMs).toISOString()],
      }]);
    } catch {
      // 定期清理失败不影响主流程
    }
  }

  async createMember({
    groupId = DEFAULT_GROUP_ID,
    id = "",
    name = "",
    role = "member",
    initialBalanceFen = 0,
    lowBalanceFen = 200,
    note = "",
    boundAccountHash = "",
    boundAccountLockedByAdmin = undefined,
    joinStage = "active",
    expectedRuleVersion = null,
    temporaryPricing = null,
  } = {}) {
    const gid = normalizeGroupId(groupId);
    const groupRow = await this.assertGroupExists(gid);
    if (groupRow.status !== "active") throw new HttpError(409, "该家庭组已归档，无法添加成员");

    const cleanName = String(name || "").trim();
    if (!cleanName) throw new Error("成员名称不能为空");
    const cleanRole = normalizeMemberRole(role);
    const cleanJoinStage = cleanRole === "owner" ? "active" : normalizeJoinStage(joinStage);
    const memberId = String(id || `mem_${randomHex(6)}`);
    const memberToken = `agf_${randomHex(16)}`;
    const nowIso = new Date(this.nowFn()).toISOString();
    const initFen = Math.round(Number(initialBalanceFen));
    if (!Number.isSafeInteger(initFen) || initFen < 0) throw new Error("预存金额超出有效范围");
    const lowFen = Math.max(0, Math.round(Number(lowBalanceFen ?? 200)));
    if (!Number.isSafeInteger(lowFen)) throw new Error("提醒金额超出有效范围");
    const settings = await this.getSettings(gid);
    const rawHash = String(boundAccountHash || "").trim();
    let cleanHash = "";
    if (rawHash) {
      cleanHash = normalizeAccountHash(rawHash);
      if (!cleanHash) {
        throw new Error("成员预锁账号指纹格式不正确（需为 20 位十六进制短指纹，严禁提交明文邮箱）");
      }
      if (groupRow.status === "active") {
        await this.assertNoAccountHashConflict(cleanHash, gid, {
          excludeMemberId: memberId,
          isolationMode: settings.account_isolation_mode,
        });
      }
    }
    const lockedByAdmin = cleanHash ? (boundAccountLockedByAdmin === false ? 0 : 1) : 0;
    const ruleVer = Math.max(1, Number(settings.rule_version) || 1);
    if (expectedRuleVersion != null && ruleVer !== Number(expectedRuleVersion)) {
      throw new HttpError(409, "家庭组规则已更新，请刷新后重新添加成员");
    }
    const initColStatus = cleanJoinStage === "pending_join" ? "pending_join" : "active";
    const temporaryJson = createTemporaryJson(temporaryPricing, settings, cleanRole, cleanJoinStage, Date.parse(nowIso));

    const createStmts = [];
    // 预检查与写入之间另一台设备可能已经占用相同账号，或组长已更改规则。
    // 事务内复核，同批拦住成员建档和初始充值。
    createStmts.push({
      sql: `INSERT INTO group_settings (group_id, key, value, updated_at)
        SELECT ?, 'rule_version', NULL, ?
         WHERE NOT EXISTS (SELECT 1 FROM groups WHERE id = ? AND status = 'active')
            OR COALESCE((SELECT CAST(value AS INTEGER) FROM group_settings
                          WHERE group_id = ? AND key = 'rule_version'), 1) != ?
            OR (? != '' AND EXISTS (
                SELECT 1 FROM members m JOIN groups g ON g.id = m.group_id
                 WHERE g.status = 'active' AND m.status != 'archived' AND m.bound_account_hash = ?
                   AND (m.group_id != ? OR ? != 'shared_owner_account')
            ))`,
      params: [gid, nowIso, gid, gid, ruleVer, cleanHash, cleanHash, gid, settings.account_isolation_mode],
    });
    createStmts.push({
      sql: `INSERT INTO members (
         id, group_id, name, role, member_token, balance_fen, low_balance_fen, status,
         join_stage, joined_at_ms, join_probe_json,
         accepted_rule_version, bound_account_hash, bound_account_locked_by_admin,
         collection_status, note, created_at, updated_at, temporary_pricing_json
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        memberId,
        gid,
        cleanName,
        cleanRole,
        memberToken,
        initFen,
        lowFen,
        cleanJoinStage,
        temporaryJson && cleanJoinStage === "active" ? Date.parse(nowIso) : 0,
        ruleVer,
        cleanHash,
        lockedByAdmin,
        initColStatus,
        String(note || "").trim(),
        nowIso,
        nowIso,
        temporaryJson,
      ],
    });

    if (initFen !== 0) {
      createStmts.push({
        sql: `INSERT INTO transactions (id, group_id, member_id, kind, amount_fen, balance_after_fen, note, created_at)
         VALUES (?, ?, ?, 'topup', ?, ?, ?, ?)`,
        params: [`tx_${randomHex(8)}`, gid, memberId, initFen, initFen, "建档初始预存", nowIso],
      });
    }
    try {
      await this.db.batch(createStmts);
    } catch (err) {
      if (/NOT NULL constraint failed: group_settings\.value/.test(String(err?.message))) {
        throw new HttpError(409, "家庭组规则、状态或账号占用已变化，请刷新后重新添加");
      }
      throw err;
    }

    return await this.adminMemberRow(memberId, settings);
  }

  async adminMemberRow(memberId, settings) {
    const row = await this.db.first("SELECT * FROM members WHERE id = ?", [memberId]);
    if (!row) throw new HttpError(404, "未找到成员");
    const { temporary_pricing_json, ...member } = row;
    return { ...member,
      temporaryPricing: viewTemporaryPricing(temporary_pricing_json, settings._cycleWatermarks?.gemini, this.nowFn()) };
  }

  async updateMember(memberId, patch = {}, expectedGroupId = null) {
    const cur = await this.db.first("SELECT * FROM members WHERE id = ?", [memberId]);
    if (!cur) throw new Error("未找到对应成员");
    if (expectedGroupId && normalizeGroupId(expectedGroupId) !== (cur.group_id || DEFAULT_GROUP_ID)) {
      throw new Error("该成员不属于当前家庭组");
    }

    const targetGid = cur.group_id || DEFAULT_GROUP_ID;
    const nextName = patch.name !== undefined ? String(patch.name).trim() || cur.name : cur.name;
    const curRole = normalizeMemberRole(cur.role);
    const nextRole =
      patch.role === "owner" || patch.role === "co_owner" || patch.role === "member"
        ? patch.role
        : curRole;
    const nextStatus =
      patch.status === "paused" || patch.status === "active" || patch.status === "archived"
        ? patch.status
        : cur.status;
    if (curRole === "owner" && (nextStatus !== "active" || nextRole !== "owner")) {
      const otherOwners = await this.db.first(
        "SELECT COUNT(*) AS cnt FROM members WHERE group_id = ? AND role = 'owner' AND status = 'active' AND id != ?",
        [targetGid, memberId]
      );
      if (Number(otherOwners?.cnt || 0) < 1) {
        throw new Error(
          nextRole !== "owner"
            ? "主组长账号不能降级，至少需保留一位活跃主组长"
            : "主组长账号不能暂停或停用"
        );
      }
    }
    const nextLow =
      patch.lowBalanceFen !== undefined
        ? Math.max(0, Math.round(Number(patch.lowBalanceFen) || 0))
        : cur.low_balance_fen;
    const nextNote = patch.note !== undefined ? String(patch.note).trim() : cur.note;
    const nextToken = patch.rotateToken ? `agf_${randomHex(16)}` : cur.member_token;

    let nextBoundHash = normalizeAccountHash(cur.bound_account_hash || "");
    let nextLockedByAdmin = Number(cur.bound_account_locked_by_admin || 0) === 1 ? 1 : 0;
    if (patch.clearAccountLock === true) {
      nextBoundHash = "";
      nextLockedByAdmin = 0;
    } else if (patch.boundAccountHash !== undefined) {
      const rawHash = String(patch.boundAccountHash || "").trim();
      if (!rawHash) {
        nextBoundHash = "";
        nextLockedByAdmin = 0;
      } else {
        const cleanHash = normalizeAccountHash(rawHash);
        if (!cleanHash) {
          throw new Error("成员账号指纹格式不正确（需为 20 位十六进制短指纹，严禁提交明文邮箱）");
        }
        nextBoundHash = cleanHash;
        nextLockedByAdmin = patch.boundAccountLockedByAdmin === false ? 0 : 1;
      }
    } else if (patch.boundAccountLockedByAdmin !== undefined) {
      nextLockedByAdmin = patch.boundAccountLockedByAdmin && nextBoundHash ? 1 : 0;
    }

    const groupSettings = await this.getSettings(targetGid);
    if (Object.hasOwn(patch, "temporaryPricing")) {
      if (patch.rotateToken !== true ||
          Object.keys(patch).some(k => !["temporaryPricing", "expectedRuleVersion", "rotateToken", "groupId"].includes(k))) {
        throw new HttpError(400, "请单独修改临时价并确认重置绑定码，旧码将立即失效");
      }
      const ruleVer = groupSettings.rule_version;
      if (Number(patch.expectedRuleVersion) !== ruleVer) {
        throw new HttpError(409, "请刷新家庭组规则后重新设置临时价");
      }
      const json = createTemporaryJson(patch.temporaryPricing, groupSettings, curRole, cur.join_stage, this.nowFn());
      // 与第一次绑定、手动转正互斥。旧码已发出时，不能保留旧码并悄悄改变其报价。
      const changed = await this.db.run(
        `UPDATE members SET temporary_pricing_json = ?, member_token = ?, updated_at = ?
         WHERE id = ? AND group_id = ? AND member_token = ?
           AND role = 'member' AND status = 'active' AND join_stage = 'pending_join'
           AND last_seen_at IS NULL AND joined_at_ms = 0
           AND (bound_account_hash = '' OR bound_account_locked_by_admin = 1)
           AND EXISTS (SELECT 1 FROM groups g WHERE g.id = members.group_id AND g.status = 'active')
           AND COALESCE((SELECT CAST(value AS INTEGER) FROM group_settings
                         WHERE group_id = members.group_id AND key = 'rule_version'), 1) = ?
           AND NOT EXISTS (SELECT 1 FROM usage_reports WHERE member_id = members.id)
           AND NOT EXISTS (SELECT 1 FROM slice_allocations WHERE member_id = members.id)`,
        [json, nextToken, new Date(this.nowFn()).toISOString(), memberId, targetGid, cur.member_token, ruleVer]
      );
      if ((changed?.changes ?? changed?.meta?.changes) !== 1) {
        throw new HttpError(409, "仅可为尚未同步、无使用记录的待入组普通成员修改临时价，请刷新后核对");
      }
      return this.adminMemberRow(memberId, groupSettings);
    }
    if (nextBoundHash && nextStatus !== "archived") {
      const grpRow = await this.db.first("SELECT status FROM groups WHERE id = ?", [targetGid]);
      if (!grpRow || grpRow.status === "active") {
        await this.assertNoAccountHashConflict(nextBoundHash, targetGid, {
          excludeMemberId: memberId,
          isolationMode: groupSettings.account_isolation_mode,
        });
      }
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const curJoinStage = normalizeJoinStage(cur.join_stage || "active");
    let nextJoinStage = nextRole === "owner" ? "active" : curJoinStage;
    let nextJoinedAtMs = Number(cur.joined_at_ms || 0);
    let nextCollectionStatus = normalizeCollectionStatus(cur.collection_status || "active");
    let manuallyPromoted = false;

    if (nextRole !== "owner" && (patch.confirmJoined === true || patch.joinStage !== undefined)) {
      const requestedStage = patch.confirmJoined === true ? "active" : normalizeJoinStage(patch.joinStage);
      nextJoinStage = requestedStage;
      if (curJoinStage === "pending_join" && requestedStage === "active") {
        nextJoinedAtMs = nowMs;
        manuallyPromoted = true;
        if (nextCollectionStatus === "pending_join") nextCollectionStatus = "active";
      } else if (requestedStage === "pending_join") {
        nextCollectionStatus = "pending_join";
      }
    }

    const nextAcceptedRuleVer = isOwnerLikeRole(nextRole)
      ? Math.max(Number(cur.accepted_rule_version) || 1, Math.max(1, Number(groupSettings.rule_version) || 1))
      : Math.max(1, Number(cur.accepted_rule_version) || 1);

    const edited = await this.db.run(
      `UPDATE members
          SET name = ?, role = ?, status = ?, low_balance_fen = ?, note = ?, member_token = ?,
              bound_account_hash = ?, bound_account_locked_by_admin = ?,
              join_probe_json = CASE WHEN bound_account_hash != ? OR join_stage != ? THEN '{}' ELSE join_probe_json END,
              join_stage = ?, joined_at_ms = ?, collection_status = ?,
              temporary_pricing_json = COALESCE(?, temporary_pricing_json),
              accepted_rule_version = MAX(COALESCE(accepted_rule_version, 1), ?), updated_at = ?
        WHERE id = ? AND member_token = ? AND status = ? AND role = ?
          AND bound_account_hash = ? AND bound_account_locked_by_admin = ?
          AND join_stage = ? AND joined_at_ms = ?
          AND (? = '' OR NOT EXISTS (
            SELECT 1 FROM members other JOIN groups g ON g.id = other.group_id
             WHERE other.id != members.id AND other.status != 'archived' AND g.status = 'active'
               AND other.bound_account_hash = ?
               AND (other.group_id != members.group_id OR ? != 'shared_owner_account')
          ))`,
      [
        nextName,
        nextRole,
        nextStatus,
        nextLow,
        nextNote,
        nextToken,
        nextBoundHash,
        nextLockedByAdmin,
        nextBoundHash,
        nextJoinStage,
        nextJoinStage,
        nextJoinedAtMs,
        nextCollectionStatus,
        manuallyPromoted ? activateTemporaryJson(cur, groupSettings, nowMs) : null,
        nextAcceptedRuleVer,
        nowIso,
        memberId, cur.member_token, cur.status, cur.role,
        cur.bound_account_hash, cur.bound_account_locked_by_admin, cur.join_stage, cur.joined_at_ms,
        nextStatus === "archived" ? "" : nextBoundHash, nextBoundHash, groupSettings.account_isolation_mode,
      ]
    );
    if ((edited?.changes ?? edited?.meta?.changes) === 0) {
      throw new HttpError(409, "成员状态或账号绑定已变更，请刷新后重新核对");
    }

    if (manuallyPromoted) {
      await this.insertAlertDedup({
        groupId: cur.group_id || DEFAULT_GROUP_ID,
        kind: "member_joined",
        severity: "info",
        poolKey: "",
        memberId: cur.id,
        missingPct: 0,
        title: `成员「${nextName}」已由组长确认入组并开始起算`,
        detail: "组长在管理台手动确认了入组状态，该成员自此刻起的新增对话将正常参与家庭组占比与分摊（入组前历史记录不计入）。",
        nowMs,
      });
    }

    return this.adminMemberRow(memberId, groupSettings);
  }

  /**
   * 停用/移除成员：
   * - 若该成员已有历史充值或分摊记录，自动改为「软停用归档（archived）」并立刻吊销原绑定码，完整保留历史总账不失真；
   * - 若是刚建档且无任何历史账目的空成员，则直接清理。
   */
  async deleteMember(memberId, expectedGroupId = null) {
    const cur = await this.db.first("SELECT * FROM members WHERE id = ?", [memberId]);
    if (!cur) throw new Error("未找到对应成员");
    const gid = cur.group_id || DEFAULT_GROUP_ID;
    if (expectedGroupId && normalizeGroupId(expectedGroupId) !== gid) {
      throw new Error("该成员不属于当前家庭组");
    }
    if (cur.role === "owner") {
      const owners = await this.db.first(
        "SELECT COUNT(*) AS cnt FROM members WHERE group_id = ? AND role = 'owner' AND status = 'active'",
        [gid]
      );
      if (Number(owners?.cnt || 0) <= 1) {
        throw new Error("至少需保留一位组长账号，无法停用或删除");
      }
    }

    const txCnt = await this.db.first("SELECT COUNT(*) AS cnt FROM transactions WHERE member_id = ?", [memberId]);
    const allocCnt = await this.db.first("SELECT COUNT(*) AS cnt FROM slice_allocations WHERE member_id = ?", [memberId]);
    const hasHistory = Number(txCnt?.cnt || 0) > 0 || Number(allocCnt?.cnt || 0) > 0 ||
      Boolean(await this.db.first("SELECT 1 AS found FROM recharge_orders WHERE member_id = ? LIMIT 1", [memberId]));

    if (hasHistory) {
      const nowIso = new Date(this.nowFn()).toISOString();
      const revokedToken = `revoked_${randomHex(14)}`;
      await this.db.run(
        "UPDATE members SET status = 'archived', member_token = ?, updated_at = ? WHERE id = ?",
        [revokedToken, nowIso, memberId]
      );
      return {
        ok: true,
        archived: true,
        deletedId: memberId,
        message: "该成员已有历史记录，已停用并吊销原绑定码，历史账目已完整保留",
      };
    }

    await this.db.run("DELETE FROM usage_reports WHERE member_id = ?", [memberId]);
    await this.db.run("DELETE FROM usage_slice_rollups WHERE member_id = ?", [memberId]);
    await this.db.run("DELETE FROM member_week_totals WHERE member_id = ?", [memberId]);
    await this.db.run("DELETE FROM members WHERE id = ?", [memberId]);
    return { ok: true, archived: false, deletedId: memberId, message: "已移除该成员" };
  }

  async recordTransaction(memberId, { kind = "topup", amountFen = 0, note = "" } = {}, expectedGroupId = null) {
    const cur = await this.db.first("SELECT * FROM members WHERE id = ?", [memberId]);
    if (!cur) throw new Error("未找到对应成员");
    const gid = cur.group_id || DEFAULT_GROUP_ID;
    if (expectedGroupId && normalizeGroupId(expectedGroupId) !== gid) {
      throw new Error("该成员不属于当前家庭组");
    }
    const delta = Math.round(Number(amountFen) || 0);
    if (!Number.isSafeInteger(delta)) throw new Error("金额超出有效范围");
    if (delta === 0) throw new Error("金额不能为 0");
    const cleanKind = ["topup", "adjust", "refund"].includes(kind) ? kind : "topup";
    const nowIso = new Date(this.nowFn()).toISOString();
    const txId = `tx_${randomHex(8)}`;

    // 与扣费、其他调账互斥提交。即使回读时余额已再次变化，也返回这笔流水自己的余额。
    await this.db.batch([
      {
        sql: "UPDATE members SET balance_fen = balance_fen + ?, updated_at = ? WHERE id = ? AND group_id = ?",
        params: [delta, nowIso, memberId, gid],
      },
      {
        sql: `INSERT INTO transactions (id, group_id, member_id, kind, amount_fen, balance_after_fen, note, created_at)
              SELECT ?, group_id, id, ?, ?, balance_fen, ?, ? FROM members WHERE id = ? AND group_id = ?`,
        params: [txId, cleanKind, delta, String(note || "").trim(), nowIso, memberId, gid],
      },
    ]);
    const tx = await this.db.first("SELECT balance_after_fen FROM transactions WHERE id = ?", [txId]);
    if (!tx) throw new Error("未找到对应成员，调账未生效");
    const nextBalance = Number(tx.balance_after_fen);
    return {
      ok: true,
      transaction: {
        id: txId,
        group_id: gid,
        member_id: memberId,
        kind: cleanKind,
        amount_fen: delta,
        balance_after_fen: nextBalance,
        note: String(note || "").trim(),
        created_at: nowIso,
      },
      balanceFen: nextBalance,
    };
  }

  /**
   * 成员显式确认同意最新规则版本
   */
  async confirmMemberRules(memberToken, requestedVersion = null) {
    const token = String(memberToken || "").trim();
    if (!token) throw new Error("缺少成员凭证");
    const member = await this.db.first("SELECT * FROM members WHERE member_token = ?", [token]);
    if (!member) throw new Error("无效的成员凭证，请联系组长核对");
    if (member.status !== "active") {
      throw new Error("该成员账号已暂停或已停用，请联系组长");
    }
    const gid = member.group_id || DEFAULT_GROUP_ID;
    const settings = await this.getSettings(gid);
    const curVer = Math.max(1, Number(settings.rule_version) || 1);
    const targetVer =
      requestedVersion !== null && Number.isFinite(Number(requestedVersion))
        ? Math.min(curVer, Math.max(1, Math.round(Number(requestedVersion))))
        : curVer;
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    await this.db.run(
      "UPDATE members SET accepted_rule_version = MAX(COALESCE(accepted_rule_version, 1), ?), updated_at = ? WHERE id = ?",
      [targetVer, nowIso, member.id]
    );
    const updatedRow = await this.db.first(
      "SELECT COALESCE(accepted_rule_version, 1) AS ver FROM members WHERE id = ?",
      [member.id]
    );
    const finalVer = Math.max(1, Number(updatedRow?.ver || targetVer));

    const selfView = await this.getMemberSelfView(member.id, nowMs);
    return { ok: true, acceptedRuleVersion: finalVer, member: selfView };
  }

  async getLatestPoolRows(groupId = DEFAULT_GROUP_ID) {
    // 4 个独立的索引末项查询放在同一条语句中，减少 D1 往返且不扫描历史快照。
    const rows = await this.db.all(
      `WITH targets(pool, win) AS (
         VALUES ('gemini','5h'), ('gemini','weekly'), ('3p','5h'), ('3p','weekly')
       )
       SELECT p.id, p.pool_key, p.window_key, p.remaining_pct, p.reset_at, p.captured_at_ms, p.reporter_member_id
         FROM targets t JOIN pool_snapshots p ON p.id = (
           SELECT s.id FROM pool_snapshots s
            WHERE s.group_id = ? AND s.pool_key = t.pool AND s.window_key = t.win
            ORDER BY s.captured_at_ms DESC, s.id DESC LIMIT 1
         )`,
      [normalizeGroupId(groupId)]
    );
    const latest = { gemini: { "5h": null, weekly: null }, "3p": { "5h": null, weekly: null } };
    for (const row of rows) latest[row.pool_key][row.window_key] = row;
    return latest;
  }

  async getLatestPoolSnapshots(groupId = DEFAULT_GROUP_ID) {
    const pools = await this.getLatestPoolRows(groupId);
    for (const pool of Object.values(pools)) {
      for (const [key, row] of Object.entries(pool)) {
        if (row) pool[key] = {
          remainingPct: Number(row.remaining_pct),
          resetAt: row.reset_at || null,
          capturedAtMs: Number(row.captured_at_ms),
          reporterMemberId: String(row.reporter_member_id || ""),
        };
      }
    }
    return pools;
  }

  computeQuotaSource(settings, pools, nowMs, membersList = []) {
    const authority = normalizeQuotaAuthority(settings?.quota_snapshot_authority);
    const offlineGraceMs = Math.max(3, Number(settings?.offline_grace_minutes) || 12) * 60 * 1000;
    const lease = settings?._quotaLease || {};

    const memberById = new Map();
    const ownerLikeMembers = [];
    let primaryOwnerMember = null;
    for (const m of membersList || []) {
      memberById.set(m.id, m);
      if (m.status !== "archived" && isOwnerLikeRole(m.role)) {
        ownerLikeMembers.push(m);
        if (!primaryOwnerMember && m.role === "owner") {
          primaryOwnerMember = m;
        }
      }
    }

    const candidates = [
      pools?.gemini?.weekly,
      pools?.["3p"]?.weekly,
      pools?.gemini?.["5h"],
      pools?.["3p"]?.["5h"],
    ].filter((s) => s && Number.isFinite(Number(s.capturedAtMs)) && Number(s.capturedAtMs) > 0);
    candidates.sort((a, b) => Number(b.capturedAtMs) - Number(a.capturedAtMs));
    const latestSnap = candidates[0] || null;
    const lastCapturedAtMs = latestSnap ? Number(latestSnap.capturedAtMs) : 0;

    const cleanDisplayName = (rawName, role = "member") =>
      String(rawName || "").replace(/[（(]我自己[）)]$/, "").trim() ||
      (role === "owner" ? "组长" : role === "co_owner" ? "组长小号" : "成员");

    const latestReporter = latestSnap?.reporterMemberId ? memberById.get(latestSnap.reporterMemberId) : null;
    const latestReporterIsOwnerLike = Boolean(latestReporter && isOwnerLikeRole(latestReporter.role));
    const leaseHolderActive =
      Boolean(lease.holderMemberId) &&
      Number(lease.expiresAtMs || 0) > nowMs &&
      (!latestReporterIsOwnerLike || lastCapturedAtMs <= Number(lease.acquiredAtMs || 0) + 1000);

    if (leaseHolderActive) {
      const holder = memberById.get(lease.holderMemberId);
      return {
        authority,
        state: "member_failover",
        reporterRole: "member",
        reporterName: cleanDisplayName(holder?.name || lease.holderName || "组员", "member"),
        lastCapturedAtMs,
      };
    }

    const ownerStates = ownerLikeMembers
      .filter((m) => m.status === "active")
      .map((m) => {
        const seenMs = m.last_seen_at ? Date.parse(m.last_seen_at) : 0;
        const seenRecently = Boolean(seenMs > 0 && nowMs - seenMs <= offlineGraceMs);
        const effStatus = resolveEffectiveMemberStatus(
          m.devices_json || "{}",
          m.collection_status || "active",
          nowMs,
          offlineGraceMs
        );
        return { member: m, seenMs, seenRecently, effStatus };
      });
    const activeOnlineOwner = ownerStates.find((s) => s.seenRecently && s.effStatus === "active") || null;
    const pausedOnlineOwners = ownerStates.filter((s) => s.seenRecently && s.effStatus !== "active");
    const degradedPausedOwner =
      pausedOnlineOwners.find((s) => s.effStatus === "paused_tier_degraded") || pausedOnlineOwners[0] || null;
    const allOnlineOwnersPaused = Boolean(!activeOnlineOwner && degradedPausedOwner);

    const leaseOwnerReporter = lease.ownerReporterMemberId
      ? memberById.get(lease.ownerReporterMemberId)
      : null;
    const ownerLastQuotaAtMs = Number(lease.ownerLastQuotaAtMs || 0);
    const activeOwnerReporter =
      (leaseOwnerReporter && isOwnerLikeRole(leaseOwnerReporter.role) && ownerLastQuotaAtMs >= lastCapturedAtMs - 1000
        ? leaseOwnerReporter
        : null) ||
      (latestReporterIsOwnerLike ? latestReporter : null) ||
      activeOnlineOwner?.member ||
      primaryOwnerMember ||
      ownerLikeMembers[0] ||
      null;
    const activeOwnerRole = activeOwnerReporter?.role === "co_owner" ? "co_owner" : "owner";
    const activeOwnerName = cleanDisplayName(
      activeOwnerReporter?.name || lease.ownerReporterName || (activeOwnerRole === "co_owner" ? "组长小号" : "组长"),
      activeOwnerRole
    );

    if (
      (ownerLastQuotaAtMs > 0 && nowMs - ownerLastQuotaAtMs <= offlineGraceMs) ||
      (latestReporterIsOwnerLike && lastCapturedAtMs > 0 && nowMs - lastCapturedAtMs <= offlineGraceMs)
    ) {
      return {
        authority,
        state: allOnlineOwnersPaused ? "owner_paused" : "owner_active",
        ...(allOnlineOwnersPaused ? { ownerCollectionStatus: degradedPausedOwner.effStatus } : {}),
        reporterRole: allOnlineOwnersPaused
          ? degradedPausedOwner.member.role === "co_owner"
            ? "co_owner"
            : "owner"
          : activeOwnerRole,
        reporterName: allOnlineOwnersPaused
          ? cleanDisplayName(degradedPausedOwner.member.name, degradedPausedOwner.member.role)
          : activeOwnerName,
        lastCapturedAtMs: Math.max(lastCapturedAtMs, ownerLastQuotaAtMs),
      };
    }

    if (allOnlineOwnersPaused) {
      return {
        authority,
        state: "owner_paused",
        ownerCollectionStatus: degradedPausedOwner.effStatus,
        reporterRole: degradedPausedOwner.member.role === "co_owner" ? "co_owner" : "owner",
        reporterName: cleanDisplayName(degradedPausedOwner.member.name, degradedPausedOwner.member.role),
        lastCapturedAtMs,
      };
    }

    if (latestReporter && !latestReporterIsOwnerLike && lastCapturedAtMs > 0 && nowMs - lastCapturedAtMs <= offlineGraceMs) {
      return {
        authority,
        state: "member_failover",
        reporterRole: "member",
        reporterName: cleanDisplayName(latestReporter.name, "member"),
        lastCapturedAtMs,
      };
    }

    return {
      authority,
      state: "idle",
      reporterRole: latestReporter ? normalizeMemberRole(latestReporter.role) : "",
      reporterName: latestReporter
        ? cleanDisplayName(latestReporter.name, latestReporter.role)
        : "",
      lastCapturedAtMs,
    };
  }

  async resolveKnownPaidGroupTier(settings, groupId = DEFAULT_GROUP_ID, preloadedMembers = null) {
    const raw = String(settings?.plan_tier || "auto").toLowerCase();
    if (raw === "pro" || raw === "ultra") return raw;

    const gid = normalizeGroupId(groupId);
    const rows = Array.isArray(preloadedMembers)
      ? preloadedMembers.filter((m) => (m.status || "active") !== "archived")
      : await this.db.all(
          "SELECT role, account_tier, status, join_stage FROM members WHERE group_id = ? AND status != 'archived'",
          [gid]
        );

    let bestOwnerPaid = "";
    let bestAnyPaid = "";
    for (const r of rows) {
      if ((r.join_stage ?? r.joinStage) === "pending_join") continue;
      const t = normalizeAccountTier(r.account_tier ?? r.accountTier ?? "");
      if (t !== "pro" && t !== "ultra") continue;
      if (isOwnerLikeRole(r.role) && (r.status || "active") === "active") {
        if (getPlanTierRank(t) > getPlanTierRank(bestOwnerPaid)) bestOwnerPaid = t;
      }
      if (getPlanTierRank(t) > getPlanTierRank(bestAnyPaid)) bestAnyPaid = t;
    }
    if (bestOwnerPaid) return bestOwnerPaid;
    if (bestAnyPaid) return bestAnyPaid;

    const cached = normalizeAccountTier(settings?._confirmedPaidTier || "");
    if (cached === "pro" || cached === "ultra") return cached;
    return "";
  }

  async resolveEffectivePlanTier(settings, groupId = DEFAULT_GROUP_ID, preloadedMembers = null) {
    const gid = normalizeGroupId(groupId);
    const paid = await this.resolveKnownPaidGroupTier(settings, gid, preloadedMembers);
    if (paid) return paid;
    if (Array.isArray(preloadedMembers)) {
      const ownerRow = preloadedMembers.find((m) => m.role === "owner" && (m.status || "active") === "active");
      return normalizeAccountTier(ownerRow?.account_tier ?? ownerRow?.accountTier ?? "");
    }
    const ownerRow = await this.db.first(
      "SELECT account_tier FROM members WHERE group_id = ? AND role = 'owner' AND status = 'active' ORDER BY created_at ASC LIMIT 1",
      [gid]
    );
    return normalizeAccountTier(ownerRow?.account_tier || "");
  }

  usageSettlementStatements(ids = [], excluded = false) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const chunkSize = 80;
    const stmts = [];
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      stmts.push({
        sql: `UPDATE usage_reports SET settled_snapshot_id = ${excluded ? "-" : ""}${BATCH_SNAPSHOT_ID}
               WHERE settled_snapshot_id IS NULL AND id IN (${placeholders})`,
        params: chunk,
      });
    }
    return stmts;
  }

  isLinked3pBillingActive(settings) {
    if (!settings) return false;
    const isPrepaid =
      settings.ledger_mode === "prepaid" ||
      (settings.ledger_mode === undefined && !settings.calibration_dry_run);
    return (
      isPrepaid &&
      !settings.calibration_dry_run &&
      settings.pricing_mode !== "weighted_units" &&
      normalizeThirdPartyPricingMode(settings.third_party_pricing_mode) === "linked_gemini"
    );
  }

  async resolve3pCycleWindow(groupId, settings, pools, nowMs = this.nowFn()) {
    const gid = normalizeGroupId(groupId);
    const p3Snap = pools?.["3p"]?.weekly || null;
    const p3ResetAt = p3Snap?.resetAt || "";
    const p3ResetMs = p3ResetAt ? Date.parse(p3ResetAt) : NaN;
    const active3pWeekBucket = deriveWeekBucket(p3ResetAt, nowMs);

    const wm3p = settings?._cycleWatermarks?.["3p"] || null;
    const wmCycleStartMs = Number(wm3p?.cycleStartedAtMs || 0);
    const wmResetMs = Number(wm3p?.resetAtMs || (wm3p?.resetAt ? Date.parse(wm3p.resetAt) : NaN));
    const wmMatches = Boolean(
      wm3p &&
        wmCycleStartMs > 0 &&
        (!p3Snap ||
          wm3p.weekBucket === active3pWeekBucket ||
          (Number.isFinite(p3ResetMs) &&
            Number.isFinite(wmResetMs) &&
            Math.abs(p3ResetMs - wmResetMs) <= 3600 * 1000))
    );

    let p3CycleStartMs;
    if (wmMatches) {
      p3CycleStartMs = wmCycleStartMs;
    } else if (Number.isFinite(p3ResetMs)) {
      p3CycleStartMs = p3ResetMs - 7 * 86400_000;
    } else {
      const wmGem = settings?._cycleWatermarks?.gemini || null;
      const gemResetAt = pools?.gemini?.weekly?.resetAt || "";
      const gemResetMs = gemResetAt ? Date.parse(gemResetAt) : NaN;
      if (Number(wmGem?.cycleStartedAtMs || 0) > 0) {
        p3CycleStartMs = Number(wmGem.cycleStartedAtMs);
      } else if (Number.isFinite(gemResetMs)) {
        p3CycleStartMs = gemResetMs - 7 * 86400_000;
      } else {
        p3CycleStartMs = nowMs - 7 * 86400_000;
      }
    }

    let lastPriceRuleAtMs = 0;
    let effectivePriceRuleVersion = 1;
    const rcRows = await this.db.all(
      `SELECT rule_version, changed_fields_json, created_at
         FROM rule_changes
        WHERE group_id = ?
        ORDER BY rule_version DESC
        LIMIT 5000`,
      [gid]
    );
    const priceChangeKeys = [
      "ledger_mode",
      "pricing_mode",
      "gemini_fen_per_weekly_pct",
      "third_party_pricing_mode",
      "third_party_linked_sub_fen_per_pct",
      "third_party_linked_over_fen_per_pct",
    ];
    for (const r of rcRows) {
      const fields = parseJsonObjectSafe(r.changed_fields_json || "{}");
      if (priceChangeKeys.some((k) => k in fields)) {
        effectivePriceRuleVersion = Math.max(1, Number(r.rule_version) || 1);
        const ts = r.created_at ? Date.parse(r.created_at) : NaN;
        if (Number.isFinite(ts) && ts > 0) {
          lastPriceRuleAtMs = ts;
        }
        break;
      }
    }

    const billable3pFloorMs = Math.max(p3CycleStartMs, lastPriceRuleAtMs);
    return {
      p3CycleStartMs,
      p3SliceStartMs: alignSliceStartMs(p3CycleStartMs),
      lastPriceRuleAtMs,
      effectivePriceRuleVersion,
      billable3pFloorMs,
      billable3pSliceStartMs: alignSliceStartMs(billable3pFloorMs),
      active3pWeekBucket,
    };
  }

  /**
   * 汇总当前 3P 周期内属于同一计价世代（pricing_note 带 [联动v<N>] 且 N >= effectivePriceRuleVersion）
   * 的已计费 3P 百分比与净扣费（含补贴退差负数行）：
   * - 仅改动 usage_rule_note / pool_reserve_floor_pct 等非计价约定时，effectivePriceRuleVersion 不变，
   *   保留同周期前期联动计费累计与 Gemini 动态退差资格；
   * - 真正变更联动单价/计费模式时，effectivePriceRuleVersion 推进，严格隔离旧单价流水不追溯重算；
   * - 未确认新规则的免扣行（pricing_note = '待确认新规则（免扣费）'）与 flat 旧行始终排除。
   */
  async getLinkedCycleTotals(gid, window, forRebate = true) {
    // 一组成员共用一轮读取，按成员和计价版本分开，避免每多一位成员就增加数次远程查询。
    const rows = await this.db.all(
      `SELECT member_id, substr(pricing_note, 1, instr(pricing_note, ']')) AS label,
              SUM(attributed_pct) AS pct, SUM(charge_fen) AS charge_fen
         FROM slice_allocations
        WHERE group_id = ? AND pool_key = '3p' AND week_bucket = ?
          AND slice_start_ms >= ? AND pricing_note LIKE '[联动v%'
        GROUP BY member_id, label
        UNION ALL
       SELECT member_id, NULL AS label, SUM(attributed_pct) AS pct, 0 AS charge_fen
         FROM slice_allocations
        WHERE group_id = ? AND pool_key = 'gemini'
          AND slice_start_ms >= ? AND created_at >= ?
          AND COALESCE(pricing_note, '') NOT LIKE '%待确认新规则%'
        GROUP BY member_id`,
      [gid, window.active3pWeekBucket, forRebate ? window.billable3pSliceStartMs : window.p3SliceStartMs,
       gid, window.p3SliceStartMs, new Date(window.p3CycleStartMs).toISOString()]
    );
    const totals = new Map();
    for (const row of rows) {
      const t = totals.get(row.member_id) || { prevBillable3pPct: 0, prevLinkedChargeFen: 0, linkedGeminiPct: 0 };
      if (row.label === null) {
        t.linkedGeminiPct = Math.max(0, Number(row.pct || 0));
      } else {
        const version = Number(row.label.match(/^\[联动v(\d+)\]$/)?.[1]);
        if (!Number.isFinite(version) || version < window.effectivePriceRuleVersion) continue;
        t.prevBillable3pPct += Number(row.pct || 0);
        t.prevLinkedChargeFen += Math.round(Number(row.charge_fen || 0));
      }
      totals.set(row.member_id, t);
    }
    for (const t of totals.values()) t.prevBillable3pPct = Math.max(0, Math.round(t.prevBillable3pPct * 1000) / 1000);
    return totals;
  }

  // 先算净差额，再将退差明细、周期净额和余额与本次结算一起提交。
  linkedRebateStatements({
    gid, memberId, window, totals, settings, allocSliceMs, nowIso, sourceId, addedGeminiPct = 0,
  }) {
    const bucket = window.active3pWeekBucket;
    const previous = totals.get(memberId);
    if (!previous) return [];
    const { prevBillable3pPct, prevLinkedChargeFen } = previous;
    if (prevBillable3pPct <= 0 || prevLinkedChargeFen <= 0) return [];
    const eligibleAddition = allocSliceMs >= window.p3SliceStartMs && Date.parse(nowIso) >= window.p3CycleStartMs
      ? addedGeminiPct : 0;
    const linkedGeminiPct = previous.linkedGeminiPct + eligibleAddition;
    const subFenPerPct = settings.third_party_linked_sub_fen_per_pct;
    const { targetChargeFen } = computeLinked3pTargetCharge({
      cum3pPct: prevBillable3pPct, linkedGeminiPct, subFenPerPct,
      overFenPerPct: settings.third_party_linked_over_fen_per_pct,
    });
    const delta = targetChargeFen - prevLinkedChargeFen;
    if (delta >= 0) return [];
    // 补退沿用独立请求号，随 Gemini 掉量提交的退差则取本批自增快照号。
    const rebateKey = sourceId ? "?" : BATCH_SNAPSHOT_ID;
    const note = `[联动v${settings.rule_version}] 补用 Gemini 触发前期 3P 补贴退差`;
    return [
      {
        sql: `INSERT INTO slice_allocations
                (id, group_id, pool_key, slice_start_ms, week_bucket, member_id, pool_drop_pct, member_share_ratio, attributed_pct, weighted_units, unit_price_fen_per_pct, charge_fen, pricing_note, created_at)
              VALUES ('3p_rebate:' || ${rebateKey} || ':' || ?, ?, '3p', ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?)`,
        params: [...(sourceId ? [sourceId] : []), memberId, gid, allocSliceMs, bucket, memberId, subFenPerPct, delta, note, nowIso],
      },
      {
        sql: `UPDATE member_week_totals SET charge_fen = MAX(0, charge_fen + ?), updated_at = ?
              WHERE group_id = ? AND pool_key = '3p' AND week_bucket = ? AND member_id = ?`,
        params: [delta, nowIso, gid, bucket, memberId],
      },
      {
        sql: "UPDATE members SET balance_fen = balance_fen - ?, updated_at = ? WHERE id = ? AND group_id = ?",
        params: [delta, nowIso, memberId, gid],
      },
    ];
  }

  // 候选重置最终被排除时，当期用量仍有效。即使不再产生新用量，也要退回暂缓的差额。
  async reconcileDeferredRebates(gid, settings, nowMs, nowIso, sourceId) {
    if (!this.isLinked3pBillingActive(settings)) return;
    const window = await this.resolve3pCycleWindow(gid, settings, await this.getLatestPoolSnapshots(gid), nowMs);
    const totals = await this.getLinkedCycleTotals(gid, window);
    const stmts = [];
    for (const memberId of totals.keys()) {
      stmts.push(...this.linkedRebateStatements({
        gid, memberId, window, totals, settings, allocSliceMs: alignSliceStartMs(nowMs),
        nowIso, sourceId: `resume_${sourceId}`,
      }));
    }
    if (stmts.length) await this.db.batch(stmts);
  }

  async settleWeeklyDrop({
    groupId = DEFAULT_GROUP_ID,
    poolKey,
    snapshotWrites,
    latest,
    dropPct,
    fromSliceMs,
    toSliceMs,
    minEventTsMs = 0,
    resetAt,
    capturedAtMs,
    nowMs,
    nowIso,
    settings,
    newAlerts,
  }) {
    const gid = normalizeGroupId(groupId);
    const unsettledRows = await this.db.all(
      `SELECT u.id, u.member_id AS memberId, m.role AS role, m.balance_fen, m.low_balance_fen,
              m.temporary_pricing_json AS temporaryJson,
              COALESCE(m.accepted_rule_version, 1) AS acceptedRuleVersion,
              u.model_name AS modelName,
              u.weighted_units AS weightedUnits, u.event_ts_ms AS eventTsMs, u.slice_start_ms AS sliceStartMs
         FROM usage_reports u
         JOIN members m ON m.id = u.member_id
        WHERE u.group_id = ?
          AND u.pool_key = ?
          AND u.settled_snapshot_id IS NULL
          AND u.slice_start_ms >= ?
          AND u.slice_start_ms <= ?`,
      [gid, poolKey, fromSliceMs, toSliceMs]
    );

    const eligibleRows = unsettledRows.filter((r) => {
      const evTs = Number(r.eventTsMs || 0);
      const ts = evTs > 0 ? evTs : Number(r.sliceStartMs);
      if (minEventTsMs > 0 && ts < minEventTsMs) return false;
      // 逐事件时间上界：防止同一 5 分钟切片内晚于快照采集时刻发生的对话混入上一次结算
      if (Number.isFinite(capturedAtMs) && capturedAtMs > 0 && evTs > 0 && evTs > capturedAtMs + 5000) {
        return false;
      }
      return true;
    });

    const excludeSeparateArgon = poolKey === "gemini" && Boolean(settings?.has_separate_argon_pool);
    const byMember = new Map();
    const consumedIds = [];
    const excludedArgonIds = [];
    for (const r of eligibleRows) {
      if (excludeSeparateArgon && isArgonModel(r.modelName)) {
        excludedArgonIds.push(r.id);
        continue;
      }
      consumedIds.push(r.id);
      const prev = byMember.get(r.memberId) || {
        memberId: r.memberId,
        role: r.role,
        acceptedRuleVersion: Number(r.acceptedRuleVersion || 1),
        temporaryJson: r.temporaryJson,
        balance_fen: r.balance_fen,
        low_balance_fen: r.low_balance_fen,
        weightedUnits: 0,
      };
      prev.weightedUnits += Number(r.weightedUnits || 0);
      byMember.set(r.memberId, prev);
    }

    const effectivePlanTier = await this.resolveEffectivePlanTier(settings, gid);
    const allocResult = allocateSliceUsage({
      poolKey,
      poolDropPct: dropPct,
      memberUsages: Array.from(byMember.values()),
      settings,
      effectivePlanTier,
    });

    const writes = [
      ...snapshotWrites,
      ...this.usageSettlementStatements(consumedIds),
      ...this.usageSettlementStatements(excludedArgonIds, true),
    ];
    const postCommit = [];

    const weekBucket = deriveWeekBucket(resetAt || "", capturedAtMs);
    const allocSliceMs = alignSliceStartMs(capturedAtMs);
    const currentRuleVersion = Math.max(1, Number(settings?.rule_version) || 1);
    const isPrepaidBilling =
      settings?.ledger_mode === "prepaid" || (settings?.ledger_mode === undefined && !settings?.calibration_dry_run);
    const isLinked3pMode = this.isLinked3pBillingActive(settings);
    const linkedSubFen = nonNegIntOrDefault(
      settings?.third_party_linked_sub_fen_per_pct,
      DEFAULT_SETTINGS.third_party_linked_sub_fen_per_pct
    );
    const linkedOverFen = nonNegIntOrDefault(
      settings?.third_party_linked_over_fen_per_pct,
      DEFAULT_SETTINGS.third_party_linked_over_fen_per_pct
    );
    let linkedWindow = null;
    let totals;
    if (isLinked3pMode && allocResult.allocations.some(a => !isOwnerLikeRole(a.role) && !a.ruleUnconfirmed && a.attributedPct > 0)) {
      // 周快照此时仍在待提交批次中。按本轮新读数划定联动周期，不能跨周借用旧补贴。
      const pools = {
        gemini: { weekly: { resetAt: latest.gemini.weekly?.reset_at } },
        "3p": { weekly: { resetAt: latest["3p"].weekly?.reset_at } },
      };
      pools[poolKey].weekly = { resetAt };
      linkedWindow = await this.resolve3pCycleWindow(gid, settings, pools, nowMs);
      totals = await this.getLinkedCycleTotals(gid, linkedWindow, poolKey === "gemini");
    }
    const capPct = normalizePctLimit(settings?.member_weekly_cap_pct, 100);
    const applyCapToOwner = settings?.apply_cap_to_owner !== false;

    for (const a of allocResult.allocations) {
      let finalChargeFen = a.chargeFen;
      let finalUnitPrice = a.unitPriceFenPerPct;
      let pricingNote = "";
      const isOwnerLikeAlloc = isOwnerLikeRole(a.role);
      const temporaryJson = byMember.get(a.memberId)?.temporaryJson;
      const tier = poolKey === "gemini" && temporaryJson && isPrepaidBilling && !settings.calibration_dry_run &&
        !isOwnerLikeAlloc && !a.ruleUnconfirmed && a.attributedPct > 0
        ? settleTemporaryPricing(temporaryJson, settings._cycleWatermarks?.gemini ||
            { weekBucket, resetAtMs: Date.parse(resetAt) || null }, a.attributedPct, capturedAtMs)
        : null;

      if (a.ruleUnconfirmed && !isOwnerLikeAlloc) {
        finalChargeFen = 0;
        pricingNote = "待确认新规则（免扣费）";
      } else if (tier) {
        finalChargeFen = tier.chargeFen;
        finalUnitPrice = 0;
        pricingNote = tier.note;
      } else if (
        poolKey === "3p" &&
        isLinked3pMode &&
        linkedWindow &&
        !isOwnerLikeAlloc &&
        a.attributedPct > 0
      ) {
        const { prevBillable3pPct = 0, prevLinkedChargeFen = 0, linkedGeminiPct = 0 } = totals.get(a.memberId) || {};

        const prevTarget = computeLinked3pTargetCharge({
          cum3pPct: prevBillable3pPct,
          linkedGeminiPct,
          subFenPerPct: linkedSubFen,
          overFenPerPct: linkedOverFen,
        });
        const nextTarget = computeLinked3pTargetCharge({
          cum3pPct: prevBillable3pPct + a.attributedPct,
          linkedGeminiPct,
          subFenPerPct: linkedSubFen,
          overFenPerPct: linkedOverFen,
        });
        finalChargeFen = Math.max(0, nextTarget.targetChargeFen - prevLinkedChargeFen);
        finalUnitPrice = a.attributedPct > 0 ? Math.round(finalChargeFen / a.attributedPct) : linkedOverFen;

        const deltaSubPct = Math.round(Math.max(0, nextTarget.subPct - prevTarget.subPct) * 1000) / 1000;
        const deltaOverPct = Math.round(Math.max(0, nextTarget.overPct - prevTarget.overPct) * 1000) / 1000;
        const subYuan = formatYuan(linkedSubFen);
        const overYuan = formatYuan(linkedOverFen);
        if (deltaSubPct > 0 && deltaOverPct > 0) {
          pricingNote = `[联动v${currentRuleVersion}] 补贴 ${deltaSubPct.toFixed(2)}%×¥${subYuan} + 超出 ${deltaOverPct.toFixed(2)}%×¥${overYuan}`;
        } else if (deltaSubPct > 0) {
          pricingNote = `[联动v${currentRuleVersion}] 补贴 ${deltaSubPct.toFixed(2)}%×¥${subYuan}`;
        } else {
          pricingNote = `[联动v${currentRuleVersion}] 超出 ${deltaOverPct.toFixed(2)}%×¥${overYuan}`;
        }
      } else if (!isPrepaidBilling) {
        finalChargeFen = 0;
      }

      if (a.attributedPct <= 0 && finalChargeFen <= 0) continue;
      writes.push({
        sql: `INSERT INTO slice_allocations
          (id, group_id, pool_key, slice_start_ms, week_bucket, member_id, pool_drop_pct, member_share_ratio, attributed_pct, weighted_units, unit_price_fen_per_pct, charge_fen, pricing_note, created_at)
         VALUES (? || ':' || ${BATCH_SNAPSHOT_ID} || ':' || ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          poolKey, a.memberId, gid, poolKey, allocSliceMs, weekBucket, a.memberId, a.poolDropPct, a.shareRatio,
          a.attributedPct, a.weightedUnits, finalUnitPrice, finalChargeFen, pricingNote, nowIso,
        ],
      }, {
        sql: `INSERT INTO member_week_totals
             (group_id, pool_key, week_bucket, member_id, attributed_pct, charge_fen, weighted_units, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(group_id, pool_key, week_bucket, member_id) DO UPDATE SET
             attributed_pct = attributed_pct + excluded.attributed_pct,
             charge_fen = charge_fen + excluded.charge_fen,
             weighted_units = weighted_units + excluded.weighted_units,
             updated_at = excluded.updated_at`,
        params: [gid, poolKey, weekBucket, a.memberId, a.attributedPct, finalChargeFen, a.weightedUnits, nowIso],
      });

      const targetBefore = finalChargeFen > 0 ? byMember.get(a.memberId) : null;
      if (tier) {
        // 同档未扣钱时也要推进累计占比。旧状态若已变化，通过非空约束回滚本批，连同水位一起重算。
        writes.push({
          sql: `UPDATE members
                   SET balance_fen = balance_fen - ?, updated_at = ?,
                       temporary_pricing_json = CASE WHEN role = 'member' AND temporary_pricing_json = ?
                         AND accepted_rule_version >= ? THEN ? END
                 WHERE id = ? AND group_id = ?`,
          params: [finalChargeFen, nowIso, temporaryJson, currentRuleVersion, tier.json, a.memberId, gid],
        });
      } else if (finalChargeFen > 0) {
        // 成员在分摊和提交之间被提升为组长时，利用余额非空约束回滚整批，下一次按新身份重算。
        writes.push({
          sql: `UPDATE members
                   SET balance_fen = CASE WHEN role NOT IN ('owner', 'co_owner') THEN balance_fen - ? END,
                       updated_at = ?
                 WHERE id = ? AND group_id = ?`,
          params: [finalChargeFen, nowIso, a.memberId, gid],
        });
      }

      if (poolKey === "gemini" && linkedWindow && !settings._cycleWatermarks?.["3p"]?.pendingReset &&
          !isOwnerLikeAlloc && !a.ruleUnconfirmed && a.attributedPct > 0) {
        writes.push(...this.linkedRebateStatements({
          gid, memberId: a.memberId, window: linkedWindow, totals, settings, allocSliceMs, nowIso,
          addedGeminiPct: a.attributedPct,
        }));
      }
      postCommit.push({ a, isOwnerLikeAlloc, targetBefore, finalChargeFen });
    }

    // 同一水位下降只有一次提交，任何一条出错都回滚游标、分摊、余额、周合计及联动退差。
    // 资金明细的唯一键发生冲突时同样中断整批，不能静默跳过后继续扣款。
    if (writes.length) await this.db.batch(writes);
    const needBalances = postCommit.some(({ targetBefore }) => targetBefore);
    const afterRows = (needBalances || (capPct > 0 && postCommit.length))
      ? await this.db.all(
          `SELECT m.id, m.name, m.role, m.status, m.balance_fen, COALESCE(t.attributed_pct, 0) AS pct
             FROM members m LEFT JOIN member_week_totals t ON t.group_id = m.group_id AND t.member_id = m.id
              AND t.pool_key = ? AND t.week_bucket = ?
            WHERE m.group_id = ? ORDER BY m.created_at ASC`,
          [poolKey, weekBucket, gid]
        )
      : [];
    const byId = new Map(afterRows.map(row => [row.id, row]));
    const ownerRows = afterRows.filter(row => isOwnerLikeRole(row.role) && row.status !== "archived");
    let checkedOwnerCap = false;
    const memberAlerts = [];
    for (const { a, isOwnerLikeAlloc, targetBefore, finalChargeFen } of postCommit) {
      const targetAfter = byId.get(a.memberId);
      // 组员/组长周期用量超上限告警（每成员每池每周期严格去重 1 次；开启组长同受上限时，主组长与组长小号合并计算）
      if (capPct > 0 && (!isOwnerLikeAlloc || applyCapToOwner)) {
        if (isOwnerLikeAlloc) {
          if (checkedOwnerCap) continue;
          checkedOwnerCap = true;
          const cumPct = ownerRows.reduce((sum, row) => sum + Number(row.pct), 0);
          if (cumPct >= capPct) {
            const hasCoOwner = ownerRows.length > 1;
            const primaryOwner = ownerRows.find(row => row.role === "owner");
            const poolLabel = poolKey === "3p" ? "Claude 3P 池" : "Gemini 池";
            const alertMemberId = primaryOwner?.id || a.memberId;
            const ownerDisplay = hasCoOwner
              ? "组长（主号+小号合计）"
              : `成员「${primaryOwner?.name || a.memberId}」`;
            memberAlerts.push({
              groupId: gid,
              kind: "member_cap_reached",
              severity: "warning",
              poolKey,
              memberId: alertMemberId,
              missingPct: 0,
              title: `${ownerDisplay}本周期 ${poolLabel}用量已达约定上限（${cumPct.toFixed(1)}% / ${capPct}%）`,
              detail: hasCoOwner
                ? `组长主号与组长小号本周期（${weekBucket}）在${poolLabel}的合并分摊已达 ${cumPct.toFixed(1)}%，达到全组约定的单人周期上限 ${capPct}%（为保障公平，主小号共享同一组长上限）。`
                : `该成员本周期（${weekBucket}）在${poolLabel}的累计分摊已达 ${cumPct.toFixed(1)}%，达到全组约定的单人周期上限 ${capPct}%，建议放缓重任务或由组长统筹协调。`,
              nowMs,
              cycleKey: `owner_family:${poolKey}:${weekBucket}`,
            });
          }
        } else {
          const cumPct = Number(targetAfter?.pct || 0);
          if (cumPct >= capPct) {
            const memName = targetAfter?.name || a.memberId;
            const poolLabel = poolKey === "3p" ? "Claude 3P 池" : "Gemini 池";
            memberAlerts.push({
              groupId: gid,
              kind: "member_cap_reached",
              severity: "warning",
              poolKey,
              memberId: a.memberId,
              missingPct: 0,
              title: `成员「${memName}」本周期 ${poolLabel}用量已达约定上限（${cumPct.toFixed(1)}% / ${capPct}%）`,
              detail: `该成员本周期（${weekBucket}）在${poolLabel}的累计分摊已达 ${cumPct.toFixed(1)}%，达到全组约定的单人周期上限 ${capPct}%，建议放缓重任务或由组长统筹协调。`,
              nowMs,
              cycleKey: `${poolKey}:${weekBucket}`,
            });
          }
        }
      }

      if (targetBefore) {
        const prevBal = Number(targetBefore.balance_fen || 0);
        const nextBal = Number(targetAfter?.balance_fen ?? prevBal - finalChargeFen);
        if (
          prevBal > Number(targetBefore.low_balance_fen || 0) &&
          nextBal <= Number(targetBefore.low_balance_fen || 0)
        ) {
          memberAlerts.push({
            groupId: gid,
            kind: "low_balance",
            severity: "warning",
            poolKey,
            memberId: a.memberId,
            missingPct: 0,
            title: `成员「${targetAfter?.name || a.memberId}」余额不足（剩余 ¥${formatYuan(nextBal)}）`,
            detail: `已低于提醒线 ¥${formatYuan(targetBefore.low_balance_fen)}，成员插件侧边栏已同步显示温和提醒。`,
            nowMs,
          });
        }
      }
    }

    if (memberAlerts.length) newAlerts.push(...await this.insertAlertsDedup(memberAlerts));

    // 未解释消耗差值 -> 按组独立滚动累计防误报滤波
    if (allocResult.unexplainedDropPct > 0) {
      const buf = await this.loadBlackholeBuffer(gid);
      const list = buf[poolKey] || [];
      list.push({ capturedAtMs, missingPct: allocResult.unexplainedDropPct });
      buf[poolKey] = list.filter((x) => nowMs - Number(x.capturedAtMs) <= 90 * 60 * 1000).slice(-80);

      const allMembers = await this.db.all(
        "SELECT id, name, role, last_seen_at FROM members WHERE group_id = ? AND status = 'active' AND COALESCE(join_stage, 'active') = 'active'",
        [gid]
      );
      const membersStatus = allMembers.map((m) => ({
        id: m.id,
        name: m.name,
        role: m.role,
        lastSeenAtMs: m.last_seen_at ? Date.parse(m.last_seen_at) : 0,
      }));
      const blackhole = evaluateBlackholeAlert({
        poolKey,
        recentUnexplainedDrops: buf[poolKey],
        membersStatus,
        nowMs,
        settings,
      });
      if (blackhole) {
        const created = await this.insertAlertDedup({
          groupId: gid,
          kind: blackhole.kind,
          severity: blackhole.severity,
          poolKey,
          memberId: "",
          missingPct: blackhole.missingPct,
          title: blackhole.title,
          detail: blackhole.detail,
          nowMs,
        });
        if (created) {
          newAlerts.push(created);
          buf[poolKey] = [];
        }
      }
      await this.saveBlackholeBuffer(buf, gid);
    }
  }

  /**
   * 成员端心跳 + 增量上报核心入口（100% 凭 X-Member-Token 自动识别所属 group_id）
   */
  async ingestHeartbeat(memberToken, payload = {}, options = {}) {
    const token = String(memberToken || "").trim();
    if (!token) throw new Error("缺少成员凭证");
    const member = await this.db.first(
      "SELECT m.*, g.status AS group_status FROM members m LEFT JOIN groups g ON g.id = m.group_id WHERE m.member_token = ?",
      [token]
    );
    if (!member) throw new Error("无效的成员凭证，请联系组长核对");
    if (member.status === "paused") {
      throw new Error("你的成员状态当前已被组长暂停，请联系组长恢复后再同步");
    }
    if (member.status === "archived") {
      throw new Error("该成员凭证已停用，如需重新加入请联系组长获取新绑定码");
    }

    const gid = member.group_id || DEFAULT_GROUP_ID;
    const allowClientNow = Boolean(options?.allowClientNowMs);
    const nowMs =
      allowClientNow && Number(payload.nowMs) && Number.isFinite(Number(payload.nowMs))
        ? Number(payload.nowMs)
        : this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const clientVer = String(payload.clientVersion || "1.2.0").slice(0, 32);
    const accountHash = normalizeAccountHash(payload.accountHash || "");
    const accountTier = normalizeAccountTier(payload.accountTier || "");
    const integrity = checkPluginIntegrity(clientVer, payload.pluginIntegrity, nowIso);
    const deviceId = sanitizeDeviceId(payload.deviceId || "") || (integrity.status !== "unverified" ? "unidentified" : "");
    const rawCollectionStatus = normalizeCollectionStatus(payload.collectionStatus || "active");
    const rebindAccount = Boolean(payload.rebindAccount);
    const hasSeparateArgonPool =
      typeof payload.hasSeparateArgonPool === "boolean" ? payload.hasSeparateArgonPool : null;

    const settings = await this.getSettings(gid);
    const offlineGraceMs = Math.max(3, Number(settings.offline_grace_minutes) || 12) * 60 * 1000;
    const isSharedMode =
      settings.account_isolation_mode === "shared_owner_account" &&
      Boolean(settings.shared_account_hash);
    const existingBoundHash = normalizeAccountHash(member.bound_account_hash || "");
    const lockedByAdmin = Number(member.bound_account_locked_by_admin || 0) === 1;
    const isGroupActive = member.group_status === "active";

    if (!isGroupActive) throw new HttpError(409, "家庭组已归档，统计已暂停，请联系组长确认绑定。");
    let nextBoundHash = existingBoundHash;
    let crossGroupConflict = null;
    if (!isSharedMode && accountHash) {
      const wantsInitialBind =
        !existingBoundHash && (rawCollectionStatus === "active" || rawCollectionStatus === "pending_join");
      const wantsRebind = Boolean(rebindAccount && !lockedByAdmin && accountHash !== existingBoundHash);
      if (wantsInitialBind || wantsRebind) {
        const conflict = isGroupActive
          ? await this.findAccountHashConflict(accountHash, gid, {
              excludeMemberId: member.id,
              isolationMode: settings.account_isolation_mode,
            })
          : null;
        if (conflict) {
          const isSameGroup = conflict.scope === "same_group";
          crossGroupConflict = {
            ...conflict,
            kind: isSameGroup
              ? wantsRebind
                ? "same_group_rebind_conflict"
                : "same_group_initial_bind_conflict"
              : wantsRebind
                ? "cross_group_rebind_conflict"
                : "cross_group_initial_bind_conflict",
          };
        } else {
          nextBoundHash = accountHash;
        }
      } else if (
        isGroupActive &&
        existingBoundHash &&
        accountHash === existingBoundHash &&
        (rawCollectionStatus === "active" || rawCollectionStatus === "pending_join")
      ) {
        // 历史碰撞时只允许唯一的管理员预锁档案继续工作。同优先级冲突暂停，防止两份档案同时起算。
        const conflict = await this.findAccountHashConflict(accountHash, gid, {
          excludeMemberId: member.id,
          isolationMode: settings.account_isolation_mode,
        });
        if (conflict && (!lockedByAdmin || conflict.lockedByAdmin)) {
          crossGroupConflict = {
            ...conflict,
            kind: conflict.scope === "same_group" ? "same_group_duplicate_hash" : "cross_group_duplicate_hash",
          };
        }
      }
    }

    const accountIdentityMatches = (() => {
      if (crossGroupConflict) return false;
      if (isSharedMode) return Boolean(accountHash && accountHash === settings.shared_account_hash);
      if (lockedByAdmin && nextBoundHash) return Boolean(accountHash && accountHash === nextBoundHash);
      if (nextBoundHash) return accountHash === nextBoundHash;
      return true;
    })();

    const events = Array.isArray(payload.usageEvents) ? payload.usageEvents : [];
    // 空读数并不等于 0%。在选取基线、接管判断和结算前统一过滤旧客户端的无效读数。
    const validPct = (value) => (typeof value === "number" ||
      (typeof value === "string" && value.trim() !== "")) &&
      Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 100;
    const rawSnapshots = Array.isArray(payload.quotaSnapshots) ? payload.quotaSnapshots : [];
    const snapshots = rawSnapshots
      .filter((snap) => validPct(snap?.remainingPct) &&
        (!(member.joined_at_ms > 0) || Number(snap.capturedAtMs) >= member.joined_at_ms));
    const heartbeatReqId = randomHex(8);
    const newAlerts = [];

    // ===== 待入组验身与 J1/J2/J3 双端自动转正判定 (v1.7.0) =====
    let effectiveJoinStage = member.role === "owner" ? "active" : normalizeJoinStage(member.join_stage || "active");
    let effectiveJoinedAtMs = Number(member.joined_at_ms || 0);
    let nextJoinProbeJson = String(member.join_probe_json || "{}");
    let promotedFromPendingJoin = false;
    let promoteReason = "";

    if (effectiveJoinStage === "pending_join") {
      const rawProbe = payload.joinProbe && typeof payload.joinProbe === "object" ? payload.joinProbe : null;
      const fallbackGemSnap = snapshots.find(
        (s) => s && s.poolKey === "gemini" && s.windowKey === "weekly"
      );
      const probeResetAt = String(
        rawProbe?.geminiWeeklyResetAt || fallbackGemSnap?.resetAt || ""
      ).trim().slice(0, 64);
      const probeValue = rawProbe?.geminiWeeklyPct ?? fallbackGemSnap?.remainingPct;
      const probePct = validPct(probeValue) ? Number(probeValue) : null;
      const reportedTier = normalizeAccountTier(rawProbe?.accountTier || "");
      const probeTier = accountTier || reportedTier;
      const probeState = nextBoundHash === existingBoundHash ? parseJsonObjectSafe(member.join_probe_json) : {};
      // 错号、暂停或档位相互矛盾时，连首次观测基线也不得更新。
      if (accountIdentityMatches && accountHash &&
          (!reportedTier || !accountTier || reportedTier === accountTier) &&
          (rawCollectionStatus === "active" || rawCollectionStatus === "pending_join")) {
        const groupGemWeekly = await this.db.first(
          `SELECT remaining_pct, reset_at, captured_at_ms
             FROM pool_snapshots
            WHERE group_id = ? AND pool_key = 'gemini' AND window_key = 'weekly'
            ORDER BY captured_at_ms DESC, id DESC LIMIT 1`,
          [gid]
        );
        const groupRank = getPlanTierRank(await this.resolveEffectivePlanTier(settings, gid));
        const curRank = getPlanTierRank(probeTier);
        const tierMatches = groupRank > 1 ? curRank === groupRank : curRank > 1;
        const resetMs = Date.parse(probeResetAt);
        const groupResetMs = Date.parse(groupGemWeekly?.reset_at || "");
        const firstResetMs = Date.parse(probeState.firstSeenResetAt || "");
        const phantom = (pct, reset, at) => pct >= 99.99 && Math.abs(reset - at - 7 * 86400_000) <= 600_000;
        const validReset = resetMs > nowMs && !phantom(probePct, resetMs, nowMs);
        const validGroup = groupResetMs > nowMs &&
          !phantom(groupGemWeekly.remaining_pct, groupResetMs, groupGemWeekly.captured_at_ms);
        const aligned = validGroup && validReset && Math.abs(resetMs - groupResetMs) <= 180_000;
        const firstRank = getPlanTierRank(probeState.firstSeenTier);
        // 档位跃升不能推翻已知的重置时间冲突。自然跨周不能当作入组。
        if (tierMatches && aligned) {
          promoteReason = "共享池重置时间与家庭组对齐，订阅档位匹配";
        } else if (tierMatches && groupRank > 1 && firstRank > 0 && firstRank < groupRank &&
                   !validGroup && validReset) {
          promoteReason = `账号订阅档位已由 ${probeState.firstSeenTier} 跃升至 ${probeTier}`;
        } else if (tierMatches && groupRank > 1 && !validGroup && validReset &&
                   firstResetMs > nowMs && Math.abs(resetMs - firstResetMs) > 600_000) {
          promoteReason = "检测到共享池重置周期切换且档位达标";
        }
        if (!probeState.firstSeenTier && probeTier) probeState.firstSeenTier = probeTier;
        if (validReset && !(firstResetMs > nowMs)) probeState.firstSeenResetAt = probeResetAt;
        if (probeTier) probeState.latestTier = probeTier;
        if (Number.isFinite(resetMs)) probeState.latestResetAt = probeResetAt;
        if (probePct !== null) probeState.latestRemainingPct = Math.round(probePct * 100) / 100;
        probeState.updatedAtMs = nowMs;
      }

      if (promoteReason) {
        effectiveJoinStage = "active";
        effectiveJoinedAtMs = nowMs;
        promotedFromPendingJoin = true;
        probeState.promotedAtMs = nowMs;
        probeState.promoteReason = promoteReason;
      }
      nextJoinProbeJson = JSON.stringify(probeState);
    }

    const prevMemberTier = normalizeAccountTier(member.account_tier || "");
    const knownPaidGroupTier = await this.resolveKnownPaidGroupTier(settings, gid);
    if (
      effectiveJoinStage === "active" &&
      accountIdentityMatches &&
      (accountTier === "pro" || accountTier === "ultra")
    ) {
      if (getPlanTierRank(accountTier) > getPlanTierRank(settings._confirmedPaidTier || "")) {
        settings._confirmedPaidTier = accountTier;
        await this.saveConfirmedPaidTier(accountTier, gid, nowIso);
      }
    }

    const effectivePaidGroupTier = knownPaidGroupTier || settings._confirmedPaidTier || "";
    const tierDegraded = Boolean(
      !crossGroupConflict &&
        effectiveJoinStage === "active" &&
        accountIdentityMatches &&
        accountTier === "free" &&
        (effectivePaidGroupTier === "pro" || effectivePaidGroupTier === "ultra")
    );

    if (tierDegraded && (prevMemberTier === "pro" || prevMemberTier === "ultra")) {
      const rolePrefix =
        member.role === "owner" ? "组长" : member.role === "co_owner" ? "组长小号" : "成员";
      const degradedAlert = await this.insertAlertDedup({
        groupId: gid,
        kind: "tier_degraded",
        severity: "warning",
        poolKey: "",
        memberId: member.id,
        missingPct: 0,
        title: `${rolePrefix}「${member.name}」账号档位已降为 Free（疑似送中或订阅失效）`,
        detail: `本家庭组为 ${effectivePaidGroupTier.toUpperCase()} 付费组，检测到该账号已降档为 Free 个人池。系统已自动暂停该账号上报并拦截其配额水位，防止个人 Free 额度覆盖全组水位或触发误扣；待账号恢复或切换至其他正常付费账号（如组长小号）后将自动恢复同步。`,
        nowMs,
        cycleKey: `${member.id}:${new Date(nowMs).toISOString().slice(0, 10)}`,
      });
      if (degradedAlert) newAlerts.push(degradedAlert);
    }

    const deviceReportedStatus = crossGroupConflict
      ? "paused_account_mismatch"
      : tierDegraded
        ? "paused_tier_degraded"
        : effectiveJoinStage === "pending_join"
          ? rawCollectionStatus === "active"
            ? "pending_join"
            : rawCollectionStatus
          : promotedFromPendingJoin && rawCollectionStatus === "pending_join"
            ? "active"
            : rawCollectionStatus;

    const accountMatchesForEvents =
      effectiveJoinStage === "active" &&
      deviceReportedStatus === "active" &&
      accountIdentityMatches &&
      !tierDegraded;

    const nextAccountTier =
      accountTier &&
      (accountMatchesForEvents || tierDegraded || (effectiveJoinStage === "pending_join" && accountIdentityMatches))
        ? accountTier
        : prevMemberTier;

    const deviceEntry = {
      lastSeenAt: nowIso,
      lastSeenMs: nowMs,
      clientVersion: clientVer,
      collectionStatus: deviceReportedStatus,
      integrity,
      ...(accountTier ? { accountTier } : {}),
    };
    const nextDevicesJson = deviceId
      ? mergeMemberDevices(member.devices_json || "{}", deviceId, deviceEntry, nowMs)
      : String(member.devices_json || "{}");

    // 同成员多设备状态聚合（v1.7.0）：任意在线设备 active 即有效 active
    const effectiveMemberCollectionStatus =
      effectiveJoinStage === "pending_join"
        ? deviceReportedStatus
        : resolveEffectiveMemberStatus(nextDevicesJson, deviceReportedStatus, nowMs, offlineGraceMs);

    // 在写入当刻按设备键合并，避免两台设备同时上报时覆盖另一台的异常。与 mergeMemberDevices 同为 30 天、6 台。
    const memberWrite = await this.db.run(
      `UPDATE members
          SET last_seen_at = ?,
              last_client_version = ?,
              bound_account_hash = ?,
              account_tier = ?,
              collection_status = ?,
              devices_json = CASE WHEN ? = '' THEN devices_json ELSE (
                SELECT json_group_object(key, json(value)) FROM (
                  SELECT key, value FROM json_each(json_set(
                    CASE WHEN json_valid(members.devices_json) THEN members.devices_json ELSE '{}' END, ?, json(?)
                  ))
                  WHERE type = 'object' AND json_extract(value, '$.lastSeenMs') >= ?
                  ORDER BY json_extract(value, '$.lastSeenMs') DESC LIMIT 6
                )
              ) END,
              join_stage = ?,
              joined_at_ms = ?,
              join_probe_json = ?,
              temporary_pricing_json = COALESCE(?, temporary_pricing_json),
              updated_at = ?
        WHERE id = ? AND member_token = ? AND status = 'active'
          AND bound_account_hash = ? AND bound_account_locked_by_admin = ?
          AND join_stage = ? AND joined_at_ms = ?
          AND EXISTS (SELECT 1 FROM groups g WHERE g.id = members.group_id AND g.status = 'active')
          AND (? = '' OR NOT EXISTS (
            SELECT 1 FROM members other JOIN groups g ON g.id = other.group_id
            WHERE other.id != ? AND other.status != 'archived' AND g.status = 'active'
              AND other.bound_account_hash = ?
          ))`,
      [
        nowIso,
        clientVer,
        nextBoundHash,
        nextAccountTier,
        effectiveMemberCollectionStatus,
        deviceId, '$."' + deviceId + '"', JSON.stringify(deviceEntry), nowMs - 30 * 86400000,
        effectiveJoinStage,
        effectiveJoinedAtMs,
        nextJoinProbeJson,
        promotedFromPendingJoin ? activateTemporaryJson(member, settings, nowMs) : null,
        nowIso,
        member.id, token, existingBoundHash, lockedByAdmin ? 1 : 0,
        member.join_stage, member.joined_at_ms,
        !isSharedMode && nextBoundHash !== existingBoundHash ? nextBoundHash : "", member.id, nextBoundHash,
      ]
    );
    if ((memberWrite?.changes ?? memberWrite?.meta?.changes) === 0) {
      throw new HttpError(409, "绑定或入组状态刚刚变更，请重新同步");
    }
    const integrityNotice = pluginIntegrityAlert(integrity, member, nowMs);
    if (integrityNotice) {
      const saved = await this.insertAlertDedup(integrityNotice);
      if (saved) newAlerts.push(saved);
    }

    if (promotedFromPendingJoin) {
      const joinAlert = await this.insertAlertDedup({
        groupId: gid,
        kind: "member_joined",
        severity: "info",
        poolKey: "",
        memberId: member.id,
        missingPct: 0,
        title: `成员「${member.name}」已自动检测到入组并开始起算`,
        detail: `判定依据：${promoteReason}。入组前的个人消耗已完全隔离，自此刻起的新增对话将正常计入本家庭组。`,
        nowMs,
      });
      if (joinAlert) newAlerts.push(joinAlert);
    }
    const accountConflictPayload = crossGroupConflict
      ? {
          kind: crossGroupConflict.kind || "cross_group_conflict",
          scope: crossGroupConflict.scope || "cross_group",
          groupId: crossGroupConflict.groupId,
          groupName: crossGroupConflict.groupName,
          memberName: crossGroupConflict.memberName,
          role: crossGroupConflict.role,
          message:
            crossGroupConflict.scope === "same_group"
              ? `当前账号指纹已绑定在本家庭组「${crossGroupConflict.groupName}」的「${this.formatConflictMemberLabel(crossGroupConflict)}」下，已自动拦截本次绑定与上报以防同组重复串号。`
              : `当前账号指纹已绑定在活跃家庭组「${crossGroupConflict.groupName}」，已自动拦截本次换绑与上报以防跨组串号。`,
        }
      : null;
    // 尚未转正的待入组态：强制忽略全部 usageEvents 与 quotaSnapshots（零写库、零扣费、零污染水位）
    if (effectiveJoinStage === "pending_join") {
      await this.maybePruneOldData(nowMs, settings);
      const selfView = await this.getMemberSelfView(member.id, nowMs, { settings });
      return {
        ok: true,
        acceptedEvents: 0,
        ignoredEvents: events.length,
        acceptedQuotaSnapshots: 0,
        ignoredQuotaSnapshots: rawSnapshots.length,
        ignoredStaleSnapshots: 0,
        pendingResetActive: false,
        promotedFromPendingJoin: false,
        accountMismatch: !accountIdentityMatches,
        ...(accountConflictPayload ? { accountConflict: accountConflictPayload } : {}),
        newAlertsCount: newAlerts.length,
        member: selfView,
      };
    }

    let acceptedEvents = 0;
    let ignoredEvents = 0;
    let accepted3pRequests = 0;
    const MAX_SINGLE_EVENT_TOKENS = 20_000_000;

    // 1. 写入幂等增量 Token 上报（含转正前历史事件拦截硬墙）
    const insertSql = `INSERT OR IGNORE INTO usage_reports
          (id, group_id, member_id, slice_start_ms, event_ts_ms, pool_key, model_name, request_count, uncached_input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, weighted_units, settled_snapshot_id, reported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`;
    const pendingStmts = [];
    if (!accountMatchesForEvents || promotedFromPendingJoin) {
      ignoredEvents = events.length;
    } else {
      for (const ev of events.slice(0, 500)) {
        if (!ev || typeof ev !== "object") continue;
        const evId = String(ev.id || "").trim().slice(0, 96);
        if (!evId) continue;
        const rawTs = Number(ev.timestampMs);
        // 以服务端起算时刻为准。旧客户端补传的无时间戳或入组前用量均不可入账。
        if (effectiveJoinedAtMs > 0 && (!Number.isFinite(rawTs) || rawTs < effectiveJoinedAtMs)) {
          ignoredEvents++;
          continue;
        }
        const modelName = String(ev.modelName || ev.model || "").trim().slice(0, 80);
        // 服务端权威模型分池纠偏：只要 modelName 非空，一律以服务端 classifyModelPool 为准覆盖客户端 poolKey
        const poolKey = modelName
          ? classifyModelPool(modelName)
          : ev.poolKey === "3p" || ev.poolKey === "gemini"
            ? ev.poolKey
            : "gemini";
        const tsMs = Number.isFinite(rawTs)
          ? Math.min(nowMs + 2 * 60 * 1000, Math.max(nowMs - 7 * 24 * 3600 * 1000, rawTs))
          : nowMs;
        const sliceStartMs = alignSliceStartMs(tsMs);
        const uncached = Math.min(MAX_SINGLE_EVENT_TOKENS, Math.max(0, Math.round(Number(ev.uncachedInputTokens) || 0)));
        const cacheRead = Math.min(MAX_SINGLE_EVENT_TOKENS, Math.max(0, Math.round(Number(ev.cacheReadTokens) || 0)));
        const cacheWrite = Math.min(MAX_SINGLE_EVENT_TOKENS, Math.max(0, Math.round(Number(ev.cacheWriteTokens) || 0)));
        const output = Math.min(MAX_SINGLE_EVENT_TOKENS, Math.max(0, Math.round(Number(ev.outputTokens) || 0)));
        const reqCount = Math.min(100, Math.max(1, Math.round(Number(ev.requestCount) || 1)));
        const weighted = computeWeightedUnits({
          modelName,
          uncachedInputTokens: uncached,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          outputTokens: output,
        });
        const fullId = `${member.id}:${evId}`;
        pendingStmts.push({
          sql: insertSql,
          poolKey,
          sliceStartMs,
          reqCount,
          params: [
            fullId,
            gid,
            member.id,
            sliceStartMs,
            Math.round(tsMs),
            poolKey,
            modelName,
            reqCount,
            uncached,
            cacheRead,
            cacheWrite,
            output,
            weighted,
            nowIso,
          ],
        });
      }
    }

    // 同批写原始用量并按本次涉及的切片重新汇总。哪怕写汇总时中断，
    // 重发也不会碰到“明细已存在，汇总永远漏记”的窗口。
    const BATCH_CHUNK = 250;
    const rollupSql = `INSERT INTO usage_slice_rollups
          (group_id, pool_key, slice_start_ms, member_id, request_count, input_tokens, output_tokens, weighted_units, updated_at)
         SELECT group_id, pool_key, slice_start_ms, member_id, SUM(request_count),
                SUM(uncached_input_tokens + cache_read_tokens + cache_write_tokens), SUM(output_tokens),
                SUM(weighted_units), ?
           FROM usage_reports
          WHERE group_id = ? AND slice_start_ms = ? AND pool_key = ? AND member_id = ?
          GROUP BY group_id, pool_key, slice_start_ms, member_id
         ON CONFLICT(group_id, pool_key, slice_start_ms, member_id) DO UPDATE SET
           request_count = excluded.request_count,
           input_tokens = excluded.input_tokens,
           output_tokens = excluded.output_tokens,
           weighted_units = excluded.weighted_units,
           updated_at = excluded.updated_at`;
    for (let i = 0; i < pendingStmts.length; i += BATCH_CHUNK) {
      const chunk = pendingStmts.slice(i, i + BATCH_CHUNK);
      const rollups = new Map();
      for (const entry of chunk) {
        rollups.set(entry.poolKey + "|" + entry.sliceStartMs, {
          sql: rollupSql, params: [nowIso, gid, entry.sliceStartMs, entry.poolKey, member.id],
        });
      }
      const results = await this.db.batch([...chunk, ...rollups.values()]);
      for (const [idx, event] of chunk.entries()) {
        const res = results[idx];
        if ((res?.changes ?? res?.meta?.changes ?? 0) > 0) {
          acceptedEvents++;
          if (event.poolKey === "3p") accepted3pRequests += event.reqCount || 1;
        }
      }
    }

    if (settings.restrict_3p_for_members && !isOwnerLikeRole(member.role) && accepted3pRequests > 0) {
      const pvAlert = await this.insertAlertDedup({
        groupId: gid,
        kind: "pool_violation",
        severity: "warning",
        poolKey: "3p",
        memberId: member.id,
        missingPct: 0,
        title: `成员「${member.name}」使用了约定外的 Claude 3P 池`,
        detail: `本轮检测到 ${accepted3pRequests} 次 Claude 3P 调用。当前全组已启用「普通成员仅限 Gemini 池」约定，对方侧边栏已弹出红色警示提醒。`,
        nowMs,
      });
      if (pvAlert) newAlerts.push(pvAlert);
    }

    // 2. 官方总池配额水位快照：防串号验真 + Free 降档隔离 + 多组长权威接管 + 6.5 分钟抗抖状态机
    const authority = normalizeQuotaAuthority(settings.quota_snapshot_authority);
    const everUpgradedTo160 =
      isVersionAtLeast(member.last_client_version, 1, 6) || isVersionAtLeast(clientVer, 1, 6);
    let quotaFingerprintAllowed = true;
    if (promotedFromPendingJoin || crossGroupConflict || tierDegraded || deviceReportedStatus !== "active") {
      quotaFingerprintAllowed = false;
    } else if (isSharedMode && accountHash !== settings.shared_account_hash) {
      quotaFingerprintAllowed = false;
    } else if (nextBoundHash && accountHash !== nextBoundHash) {
      quotaFingerprintAllowed = false;
    } else if (!nextBoundHash && everUpgradedTo160 && !accountHash) {
      quotaFingerprintAllowed = false;
    }

    const mayWriteQuota = snapshots.length > 0 && quotaFingerprintAllowed &&
      (isOwnerLikeRole(member.role) || authority === "all_members" || authority === "owner_with_failover");
    const { acceptedSnapshotCount, ignoredQuotaSnapshots, ignoredStaleSnapshots, pendingResetActive, latestSettings } =
      mayWriteQuota
        ? await this.withQuotaWriter(gid, heartbeatReqId, (writer) => writer.processQuotaSnapshots({
            gid, member, snapshots, nowMs, nowIso, accountHash, prevMemberTier, accountTier,
            offlineGraceMs, effectiveJoinStage, clientVer, deviceReportedStatus, nextBoundHash,
            hasSeparateArgonPool, heartbeatReqId, newAlerts,
          }))
        : {
            acceptedSnapshotCount: 0, ignoredQuotaSnapshots: snapshots.length,
            ignoredStaleSnapshots: 0, pendingResetActive: false, latestSettings: settings,
          };

    await this.maybePruneOldData(nowMs, latestSettings);

    const timeAlerts = latestSettings.owner_reclaim_enabled
      ? await this.evaluateTimeBasedGroupAlerts(nowMs, gid, { settings: latestSettings }) : [];
    if (timeAlerts.length > 0) newAlerts.push(...timeAlerts);

    const selfView = await this.getMemberSelfView(member.id, nowMs, { settings: latestSettings, skipTimeAlerts: true });
    return {
      ok: true,
      acceptedEvents,
      ignoredEvents,
      acceptedQuotaSnapshots: acceptedSnapshotCount,
      ignoredQuotaSnapshots: ignoredQuotaSnapshots + rawSnapshots.length - snapshots.length,
      ignoredStaleSnapshots,
      pendingResetActive,
      promotedFromPendingJoin,
      newAlertsCount: newAlerts.length,
      accountMismatch: !accountIdentityMatches,
      tierDegraded,
      ...(tierDegraded ? { expectedPlanTier: effectivePaidGroupTier } : {}),
      ...(accountConflictPayload ? { accountConflict: accountConflictPayload } : {}),
      member: selfView,
    };
  }

  // 不同 Worker 实例也必须共享互斥状态。只串行有资格上报水位的心跳，不阻塞成员用量入库。
  // 用数据库时钟处理异常退出，租约独立于组长/成员的水位来源授权，完全不改组规则。
  async withQuotaWriter(gid, requestId, task) {
    const key = `_internal_quota_writer:${gid}`;
    let locked = false;
    for (const wait of [0, 80, 240, 600]) {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      const result = await this.db.run(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
         WHERE settings.updated_at <= datetime('now', '-60 seconds')`,
        [key, requestId]
      );
      if ((result?.changes ?? result?.meta?.changes ?? 0) > 0) {
        locked = true;
        break;
      }
    }
    if (!locked) throw new HttpError(503, "家庭组正在结算，本轮水位请稍后重试");

    try {
      // 同一 batch 内检查租约归属。旧实例在超时后恢复，即使新实例已释放租约，
      // 也会因 settings.value 非空约束使整批回滚，不能落下迟到的快照、扣费或退款。
      const fence = {
        sql: `INSERT INTO settings (key, value, updated_at)
              SELECT ?, NULL, CURRENT_TIMESTAMP WHERE NOT EXISTS (
                SELECT 1 FROM settings WHERE key = ? AND value = ?
              )`,
        params: [key, key, requestId],
      };
      const batch = async (stmts) => (await this.db.batch([fence, ...stmts])).slice(1);
      const writer = new LedgerStore({
        first: this.db.first.bind(this.db),
        all: this.db.all.bind(this.db),
        batchRead: this.db.batchRead?.bind(this.db),
        batch,
        run: async (sql, params = []) => (await batch([{ sql, params }]))[0],
      }, { nowFn: this.nowFn });
      return await task(writer);
    } finally {
      await this.db.run("DELETE FROM settings WHERE key = ? AND value = ?", [key, requestId]);
    }
  }

  async processQuotaSnapshots({
    gid, member, snapshots, nowMs, nowIso, accountHash, prevMemberTier, accountTier,
    offlineGraceMs, effectiveJoinStage, clientVer, deviceReportedStatus, nextBoundHash,
    hasSeparateArgonPool, heartbeatReqId, newAlerts,
  }) {
    // 排队后必须重读前一轮提交的水位和接管记录，避免按过期的低水位二次分摊。
    const settings = await this.getSettings(gid);
    const authority = normalizeQuotaAuthority(settings.quota_snapshot_authority);
    const isSharedMode = settings.account_isolation_mode === "shared_owner_account" && Boolean(settings.shared_account_hash);
    let ignoredQuotaSnapshots = 0;
    let ignoredStaleSnapshots = 0;
    let pendingResetActive = false;
    let lease = {
      ownerLastQuotaAtMs: Number(settings._quotaLease?.ownerLastQuotaAtMs || 0),
      primaryOwnerLastQuotaAtMs: Number(settings._quotaLease?.primaryOwnerLastQuotaAtMs || 0),
      ownerReporterMemberId: String(settings._quotaLease?.ownerReporterMemberId || ""),
      ownerReporterRole: normalizeMemberRole(settings._quotaLease?.ownerReporterRole || "owner"),
      ownerReporterName: String(settings._quotaLease?.ownerReporterName || ""),
      holderMemberId: String(settings._quotaLease?.holderMemberId || ""),
      holderName: String(settings._quotaLease?.holderName || ""),
      holderAccountHash: String(settings._quotaLease?.holderAccountHash || ""),
      acquiredAtMs: Number(settings._quotaLease?.acquiredAtMs || 0),
      expiresAtMs: Number(settings._quotaLease?.expiresAtMs || 0),
    };

    const ownerRows = await this.db.all(
      `SELECT id, name, role, bound_account_hash, last_seen_at, collection_status, devices_json,
              COALESCE(account_tier, '') AS account_tier
         FROM members
        WHERE group_id = ?
          AND role IN ('owner', 'co_owner')
          AND status = 'active'
          AND COALESCE(join_stage, 'active') = 'active'
        ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END, created_at ASC`,
      [gid]
    );
    const ownerRow = ownerRows.find((r) => r.role === "owner") || ownerRows[0] || null;
    const currentOwnerHash = normalizeAccountHash(ownerRow?.bound_account_hash || "");

    let canReportQuota = false;
    let pendingFailoverLease = null;
    if (!isSharedMode || accountHash === settings.shared_account_hash) {
      if (member.role === "owner") {
        // 主组长在健康状态下无条件立即夺回水位权威
        canReportQuota = true;
        lease = {
          ownerLastQuotaAtMs: nowMs,
          primaryOwnerLastQuotaAtMs: nowMs,
          ownerReporterMemberId: member.id,
          ownerReporterRole: "owner",
          ownerReporterName: member.name,
          holderMemberId: "",
          holderName: "",
          holderAccountHash: "",
          acquiredAtMs: 0,
          expiresAtMs: 0,
        };
        settings._quotaLease = lease;
        await this.saveQuotaLease(lease, gid, nowIso);
      } else if (member.role === "co_owner") {
        // 组长小号/代理组长：只要主组长未健康同步（送中降档、切号、暂停或超 2 分钟未报水位），即刻 0 延迟接管权威水位
        const primaryOwnerRow = ownerRows.find((r) => r.role === "owner") || null;
        const primaryEffStatus = primaryOwnerRow
          ? resolveEffectiveMemberStatus(
              primaryOwnerRow.devices_json || "{}",
              primaryOwnerRow.collection_status || "active",
              nowMs,
              offlineGraceMs
            )
          : "paused_account_mismatch";
        const primaryTier = normalizeAccountTier(primaryOwnerRow?.account_tier || "");
        const primaryHealthy = Boolean(
          primaryOwnerRow && primaryEffStatus === "active" && primaryTier !== "free"
        );
        const primaryLastQ = Number(
          lease.primaryOwnerLastQuotaAtMs ||
            (lease.ownerReporterRole === "owner" ? lease.ownerLastQuotaAtMs : 0) ||
            0
        );
        const primaryActiveRecently = Boolean(
          primaryHealthy && primaryLastQ > 0 && nowMs - primaryLastQ < PRIMARY_OWNER_PRIORITY_MS
        );
        if (!primaryActiveRecently) {
          canReportQuota = true;
          lease = {
            ownerLastQuotaAtMs: nowMs,
            primaryOwnerLastQuotaAtMs: primaryLastQ,
            ownerReporterMemberId: member.id,
            ownerReporterRole: "co_owner",
            ownerReporterName: member.name,
            holderMemberId: "",
            holderName: "",
            holderAccountHash: "",
            acquiredAtMs: 0,
            expiresAtMs: 0,
          };
          settings._quotaLease = lease;
          await this.saveQuotaLease(lease, gid, nowIso);
        }
      } else if (authority === "all_members") {
        canReportQuota = true;
      } else if (authority === "owner_with_failover") {
        // 门禁 1：全部主/小号组长确已缺席（从未上报、全部降档为 Free、离线超 4 分钟、或全部切号/暂停超 90 秒）
        const ownerEvalList = ownerRows.map((r) => {
          const effStatus = resolveEffectiveMemberStatus(
            r.devices_json || "{}",
            r.collection_status || "active",
            nowMs,
            offlineGraceMs
          );
          const tier = normalizeAccountTier(r.account_tier || "");
          return {
            effStatus,
            tier,
            isDegraded: effStatus === "paused_tier_degraded" || tier === "free",
            isHealthyActive: effStatus === "active" && tier !== "free",
          };
        });
        const anyOwnerLikeActive = ownerEvalList.some((x) => x.isHealthyActive);
        const allOwnerLikeDegraded =
          ownerEvalList.length > 0 && ownerEvalList.every((x) => x.isDegraded);
        const ownerLastQ = Number(lease.ownerLastQuotaAtMs || 0);
        const gate1OwnerAbsent =
          ownerRows.length === 0 ||
          ownerLastQ <= 0 ||
          allOwnerLikeDegraded ||
          nowMs - ownerLastQ >= OWNER_FAILOVER_OFFLINE_MS ||
          (!anyOwnerLikeActive && nowMs - ownerLastQ >= OWNER_FAILOVER_SWITCHED_MS);

        // 门禁 2：成员活跃、已正式入组且客户端 >= v1.6.0（严禁 v1.5.0 参与接管）
        const gate2ClientEligible =
          member.status === "active" &&
          effectiveJoinStage === "active" &&
          isVersionAtLeast(clientVer, 1, 6);

        // 门禁 3：邮箱指纹强验真
        const gate3StrongFingerprint =
          deviceReportedStatus === "active" &&
          Boolean(accountHash) &&
          (isSharedMode ? accountHash === settings.shared_account_hash : Boolean(nextBoundHash) && accountHash === nextBoundHash);

        // 门禁 4：单人 5 分钟互斥租约（仅在至少 1 条快照通过同池校验后才正式授予/续期）
        let gate4LeaseOk = false;
        if (gate1OwnerAbsent && gate2ClientEligible && gate3StrongFingerprint) {
          if (!lease.holderMemberId || nowMs >= lease.expiresAtMs || lease.holderMemberId === member.id) {
            gate4LeaseOk = true;
          } else {
            const holderRow = await this.db.first(
              "SELECT status, last_seen_at, collection_status, devices_json FROM members WHERE id = ? AND group_id = ?",
              [lease.holderMemberId, gid]
            );
            const holderLastMs = holderRow?.last_seen_at ? Date.parse(holderRow.last_seen_at) : 0;
            const holderOnline =
              holderRow &&
              holderRow.status === "active" &&
              holderLastMs > 0 &&
              nowMs - holderLastMs <= offlineGraceMs;
            const holderEffStatus = holderRow
              ? resolveEffectiveMemberStatus(
                  holderRow.devices_json || "{}",
                  holderRow.collection_status || "active",
                  nowMs,
                  offlineGraceMs
                )
              : "paused_account_mismatch";
            if (!holderOnline || holderEffStatus !== "active") {
              gate4LeaseOk = true;
            }
          }
        }

        if (gate1OwnerAbsent && gate2ClientEligible && gate3StrongFingerprint && gate4LeaseOk) {
          canReportQuota = true;
          pendingFailoverLease = {
            ownerLastQuotaAtMs: ownerLastQ,
            primaryOwnerLastQuotaAtMs: Number(lease.primaryOwnerLastQuotaAtMs || 0),
            ownerReporterMemberId: lease.ownerReporterMemberId || "",
            ownerReporterRole: lease.ownerReporterRole || "owner",
            ownerReporterName: lease.ownerReporterName || "",
            holderMemberId: member.id,
            holderName: member.name,
            holderAccountHash: accountHash,
            acquiredAtMs: lease.holderMemberId === member.id && lease.acquiredAtMs > 0 ? lease.acquiredAtMs : nowMs,
            expiresAtMs: nowMs + MEMBER_QUOTA_LEASE_MS,
          };
        }
      }
    }

    let acceptedSnapshotCount = 0;
    if (!canReportQuota) {
      ignoredQuotaSnapshots = snapshots.length;
    } else {
      const isFailoverMember = !isOwnerLikeRole(member.role);
      const ownerEverReported = Number(lease.ownerLastQuotaAtMs || 0) > 0;
      const watermarks =
        settings._cycleWatermarks && typeof settings._cycleWatermarks === "object"
          ? settings._cycleWatermarks
          : {};

      const isPrevSnapPoisonedByFree = async (poolKey, prevRow) => {
        const wm = watermarks[poolKey] && typeof watermarks[poolKey] === "object" ? watermarks[poolKey] : null;
        if (wm?.confirmedTier === "free") return true;
        if (!wm?.confirmedTier && prevRow) {
          const prevReporterId = String(prevRow.reporter_member_id || "");
          if (prevReporterId === member.id && prevMemberTier === "free") return true;
          if (prevReporterId && prevReporterId !== member.id) {
            const prevRepRow = await this.db.first(
              "SELECT account_tier FROM members WHERE id = ?",
              [prevReporterId]
            );
            if (normalizeAccountTier(prevRepRow?.account_tier || "") === "free") return true;
          }
        }
        return false;
      };

      // 非组长系成员接管期间：若组长此前已上报过水位，禁止改写 has_separate_argon_pool
      if (
        (!isFailoverMember || !ownerEverReported) &&
        snapshots.length > 0 &&
        hasSeparateArgonPool !== null &&
        hasSeparateArgonPool !== Boolean(settings.has_separate_argon_pool)
      ) {
        settings.has_separate_argon_pool = hasSeparateArgonPool;
        await this.db.run(
          `INSERT INTO group_settings (group_id, key, value, updated_at)
           VALUES (?, 'has_separate_argon_pool', ?, ?)
           ON CONFLICT(group_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
          [gid, JSON.stringify(hasSeparateArgonPool), nowIso]
        );
      }

      // 租约内只取一次，后续若同一请求重复上报相同窗口，也按前一条有效快照递进。
      const latest = await this.getLatestPoolRows(gid);
      const displayWrites = [];

      // 若为成员接管，预先核验本批快照的 3P 与 Gemini 池同源对齐合法性（若历史基线系旧版 Free 降档污染则允许付费成员解毒重锚）
      let allowMember3pPool = true;
      let allowMemberGeminiPool = true;
      const isPaidReporter = accountTier === "pro" || accountTier === "ultra";
      if (isFailoverMember) {
        const prev3pWeekly = latest["3p"].weekly;
        if (prev3pWeekly) {
          const prev3pFreePoisoned = isPaidReporter && (await isPrevSnapPoisonedByFree("3p", prev3pWeekly));
          const snap3pWeekly = snapshots.find(
            (s) => s && s.poolKey === "3p" && s.windowKey === "weekly"
          );
          if (!snap3pWeekly) {
            allowMember3pPool = false;
          } else if (!prev3pFreePoisoned) {
            const prev3pResetMs = prev3pWeekly.reset_at ? Date.parse(prev3pWeekly.reset_at) : NaN;
            const snap3pResetMs = snap3pWeekly.resetAt ? Date.parse(snap3pWeekly.resetAt) : NaN;
            const resetAligned =
              Number.isFinite(prev3pResetMs) &&
              Number.isFinite(snap3pResetMs) &&
              Math.abs(snap3pResetMs - prev3pResetMs) <= 180_000;
            const naturalAdvance =
              !settings.restrict_3p_for_members &&
              Number.isFinite(prev3pResetMs) &&
              Number.isFinite(snap3pResetMs) &&
              nowMs >= prev3pResetMs - 5 * 60 * 1000 &&
              snap3pResetMs > prev3pResetMs + 3600 * 1000 &&
              snap3pResetMs <= prev3pResetMs + 8 * 86400 * 1000;
            if (!resetAligned && !naturalAdvance) {
              allowMember3pPool = false;
            }
          }
        }

        const prevGemWeekly = latest.gemini.weekly;
        if (prevGemWeekly && prevGemWeekly.reset_at) {
          const prevGemFreePoisoned = isPaidReporter && (await isPrevSnapPoisonedByFree("gemini", prevGemWeekly));
          const prevGemResetMs = Date.parse(prevGemWeekly.reset_at);
          if (Number.isFinite(prevGemResetMs)) {
            const snapGemWeekly = snapshots.find(
              (s) => s && s.poolKey === "gemini" && s.windowKey === "weekly"
            );
            if (!snapGemWeekly) {
              allowMemberGeminiPool = false;
            } else if (!prevGemFreePoisoned) {
              const snapGemResetMs = snapGemWeekly.resetAt ? Date.parse(snapGemWeekly.resetAt) : NaN;
              const gemAligned =
                Number.isFinite(snapGemResetMs) &&
                Math.abs(snapGemResetMs - prevGemResetMs) <= 180_000;
              const gemNaturalAdvance =
                Number.isFinite(snapGemResetMs) &&
                nowMs >= prevGemResetMs - 5 * 60 * 1000 &&
                snapGemResetMs > prevGemResetMs + 3600 * 1000 &&
                snapGemResetMs <= prevGemResetMs + 8 * 86400 * 1000;
              if (!gemAligned && !gemNaturalAdvance) {
                allowMemberGeminiPool = false;
              }
            }
          }
        }
      }

      const persistWatermarks = async () => {
        settings._cycleWatermarks = watermarks;
        await this.saveCycleWatermarks(watermarks, gid, nowIso);
      };

      // 双池快照顺序消歧：若单次心跳同时含 gemini 与 3p 周快照，
      // 当 3p 周快照疑似处于重置（水位大幅回升或 resetAt 前移）时优先处理 3p 以先切换 3p 周期水位，
      // 其余正常掉量场景优先处理 gemini 以使同批 3p 结算直接吃到最新 Gemini 补贴额度。
      const orderedSnapshots = [...snapshots];
      if (orderedSnapshots.length > 1) {
        const prev3pWm = watermarks["3p"] || null;
        const p3WeeklySnap = orderedSnapshots.find(
          (s) => s && s.poolKey === "3p" && s.windowKey === "weekly"
        );
        let p3LooksLikeReset = false;
        if (p3WeeklySnap) {
          const snapPct = Number(p3WeeklySnap.remainingPct);
          const snapResetMs = p3WeeklySnap.resetAt ? Date.parse(p3WeeklySnap.resetAt) : NaN;
          const prevMinPct = Number(prev3pWm?.minRemainingPct);
          const prevResetMs = Number(prev3pWm?.resetAtMs);
          if (
            (Number.isFinite(prevMinPct) && Number.isFinite(snapPct) && snapPct > prevMinPct + 8) ||
            (Number.isFinite(prevResetMs) && Number.isFinite(snapResetMs) && snapResetMs > prevResetMs + 180_000)
          ) {
            p3LooksLikeReset = true;
          }
        }
        orderedSnapshots.sort((a, b) => {
          const aWeekly = a?.windowKey === "weekly" ? 0 : 1;
          const bWeekly = b?.windowKey === "weekly" ? 0 : 1;
          if (aWeekly !== bWeekly) return aWeekly - bWeekly;
          if (aWeekly === 0 && a?.poolKey !== b?.poolKey) {
            if (p3LooksLikeReset) return a?.poolKey === "3p" ? -1 : 1;
            return a?.poolKey === "gemini" ? -1 : 1;
          }
          return 0;
        });
      }

      for (const snap of orderedSnapshots) {
        if (!snap || typeof snap !== "object") continue;
        const poolKey = snap.poolKey === "3p" ? "3p" : snap.poolKey === "gemini" ? "gemini" : "";
        const windowKey = snap.windowKey === "weekly" ? "weekly" : snap.windowKey === "5h" ? "5h" : "";
        const pct = Number(snap.remainingPct);
        if (!poolKey || !windowKey || !Number.isFinite(pct) || pct < 0 || pct > 100) continue;

        if (isFailoverMember && poolKey === "3p" && !allowMember3pPool) {
          ignoredQuotaSnapshots++;
          continue;
        }
        if (isFailoverMember && poolKey === "gemini" && !allowMemberGeminiPool) {
          ignoredQuotaSnapshots++;
          continue;
        }

        const resetAt = typeof snap.resetAt === "string" ? snap.resetAt.slice(0, 64) : null;
        const rawCap = Number(snap.capturedAtMs);
        const capturedAtMs = Number.isFinite(rawCap)
          ? Math.min(nowMs + 60 * 1000, Math.max(nowMs - 10 * 60 * 1000, rawCap))
          : nowMs;

        const prev = latest[poolKey][windowKey];
        if (prev && capturedAtMs < Number(prev.captured_at_ms)) continue;

        const roundedPct = Math.round(pct * 1000) / 1000;

        const snapshot = {
          sql: `INSERT INTO pool_snapshots (group_id, pool_key, window_key, remaining_pct, reset_at, reporter_member_id, captured_at_ms, account_hash)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [gid, poolKey, windowKey, roundedPct, resetAt, member.id, capturedAtMs, accountHash],
        };
        const acceptSnapshot = () => {
          latest[poolKey][windowKey] = {
            remaining_pct: roundedPct, reset_at: resetAt, captured_at_ms: capturedAtMs, reporter_member_id: member.id,
          };
          acceptedSnapshotCount++;
        };
        // 5h 窗口只展示，无结算。合并为一次写入。
        if (windowKey === "5h") {
          displayWrites.push(snapshot);
          acceptSnapshot();
          continue;
        }

        // ===== 以下为 weekly 窗口：三重抗抖、Free 污染自愈与单调守卫状态机 (v1.10.0) =====
        const nextResetMs = resetAt ? Date.parse(resetAt) : NaN;
        const prevResetMs = prev?.reset_at ? Date.parse(prev.reset_at) : NaN;
        const existingWm =
          watermarks[poolKey] && typeof watermarks[poolKey] === "object" ? watermarks[poolKey] : null;
        const prevSnapFreePoisoned = Boolean(prev && (await isPrevSnapPoisonedByFree(poolKey, prev)));
        const tierRecoveredFromFree = Boolean(prevSnapFreePoisoned && isPaidReporter);

        // 成员接管逐快照同源校验：gemini / 3p 周池有有效历史基线时必须满足 ±180s 同池对齐或到点自然顺延（历史基线系 Free 污染时放行付费成员重锚）
        if (isFailoverMember && prev && Number.isFinite(prevResetMs) && !tierRecoveredFromFree) {
          const poolAligned =
            Number.isFinite(nextResetMs) && Math.abs(nextResetMs - prevResetMs) <= 180_000;
          const poolNaturalAdvance =
            (poolKey === "gemini" || !settings.restrict_3p_for_members) &&
            Number.isFinite(nextResetMs) &&
            nowMs >= prevResetMs - 5 * 60 * 1000 &&
            nextResetMs > prevResetMs + 3600 * 1000 &&
            nextResetMs <= prevResetMs + 8 * 86400 * 1000;
          if (!poolAligned && !poolNaturalAdvance) {
            ignoredQuotaSnapshots++;
            continue;
          }
        }

        // 规则 1：已确认周期单调守卫（同一 confirmedOwnerHash 下永久单调不回退；历史 Free 污染恢复至付费池时放行重锚）
        const floorMs = Number(existingWm?.confirmedResetFloorMs || 0);
        const confirmedOwnerHash = normalizeAccountHash(existingWm?.confirmedOwnerHash || "");
        const ownerAccountChanged = Boolean(
          confirmedOwnerHash && currentOwnerHash && confirmedOwnerHash !== currentOwnerHash
        );
        if (
          Number.isFinite(nextResetMs) &&
          floorMs > 0 &&
          nextResetMs < floorMs - 10 * 60 * 1000 &&
          !ownerAccountChanged &&
          !tierRecoveredFromFree
        ) {
          ignoredStaleSnapshots++;
          continue;
        }

        // 每批只插入一个周快照。若分摊、扣费或退差失败，连同低水位和封账标记一起回滚。
        const snapshotWrites = [snapshot];
        const sealBefore = (cutoffMs) => snapshotWrites.push({
          sql: `UPDATE usage_reports
                   SET settled_snapshot_id = -${BATCH_SNAPSHOT_ID}
                 WHERE group_id = ?
                   AND pool_key = ?
                   AND settled_snapshot_id IS NULL
                   AND slice_start_ms <= ?
                   AND (CASE WHEN event_ts_ms > 0 THEN event_ts_ms ELSE slice_start_ms END) < ?`,
          params: [gid, poolKey, alignSliceStartMs(cutoffMs), cutoffMs],
        });
        const stageCycleWatermark = (
          effectiveResetStr,
          minPctVal,
          { confirmCycle = false, pendingReset = null, cycleStartedAtMs = null, resetFloorOverride = false } = {}
        ) => {
          const rMs = effectiveResetStr ? Date.parse(effectiveResetStr) : NaN;
          const prevFloor = Number(existingWm?.confirmedResetFloorMs || 0);
          const prevConfirmedAt = Number(existingWm?.confirmedAtMs || 0);
          const prevConfirmedOwner = normalizeAccountHash(existingWm?.confirmedOwnerHash || "");
          const prevConfirmedTier = normalizeAccountTier(existingWm?.confirmedTier || "");
          const forceReplaceFloor = ownerAccountChanged || resetFloorOverride;
          const nextFloor = confirmCycle
            ? Number.isFinite(rMs)
              ? forceReplaceFloor
                ? rMs
                : Math.max(prevFloor, rMs)
              : forceReplaceFloor
                ? 0
                : prevFloor
            : forceReplaceFloor
              ? Number.isFinite(rMs)
                ? rMs
                : 0
              : Math.max(prevFloor, Number.isFinite(rMs) ? rMs : 0);
          const nextWeekBucket = deriveWeekBucket(effectiveResetStr || "", capturedAtMs);
          const prevCycleStart = Number(existingWm?.cycleStartedAtMs || 0);
          let resolvedCycleStartMs;
          if (Number.isFinite(Number(cycleStartedAtMs)) && Number(cycleStartedAtMs) > 0) {
            resolvedCycleStartMs = Math.round(Number(cycleStartedAtMs));
          } else if (!confirmCycle && prevCycleStart > 0) {
            const sameCycle =
              existingWm?.weekBucket === nextWeekBucket ||
              (Number.isFinite(rMs) &&
                Number.isFinite(Number(existingWm?.resetAtMs)) &&
                Math.abs(rMs - Number(existingWm.resetAtMs)) <= 3600 * 1000);
            resolvedCycleStartMs = sameCycle
              ? prevCycleStart
              : Number.isFinite(rMs)
                ? rMs - 7 * 86400_000
                : capturedAtMs - 7 * 86400_000;
          } else {
            resolvedCycleStartMs = Number.isFinite(rMs)
              ? rMs - 7 * 86400_000
              : capturedAtMs - 7 * 86400_000;
          }
          const nextConfirmedTier =
            accountTier || (confirmCycle || resetFloorOverride ? "" : prevConfirmedTier) || prevConfirmedTier;
          watermarks[poolKey] = {
            weekBucket: nextWeekBucket,
            resetAt: effectiveResetStr || null,
            resetAtMs: Number.isFinite(rMs) ? rMs : null,
            cycleStartedAtMs: resolvedCycleStartMs,
            confirmedResetFloorMs: nextFloor,
            confirmedOwnerHash: confirmCycle
              ? currentOwnerHash || prevConfirmedOwner
              : prevConfirmedOwner || currentOwnerHash,
            confirmedTier: nextConfirmedTier,
            confirmedAtMs: confirmCycle
              ? nowMs
              : prevConfirmedAt || nowMs,
            minRemainingPct: Math.round(Math.max(0, Math.min(100, Number(minPctVal))) * 1000) / 1000,
            updatedAtMs: capturedAtMs,
            pendingReset,
          };
          settings._cycleWatermarks = watermarks;
          snapshotWrites.push(this.cycleWatermarkStatement(watermarks, gid, nowIso));
        };

        // 历史 Free 污染水位自动解毒重锚：不产生误扣费、不触发虚假重置告警，直接以当前付费快照重建基线
        if (tierRecoveredFromFree) {
          acceptSnapshot();
          const initCycleStartMs = Number.isFinite(nextResetMs)
            ? nextResetMs - 7 * 86400_000
            : capturedAtMs - 7 * 86400_000;
          stageCycleWatermark(resetAt || "", roundedPct, {
            confirmCycle: true,
            pendingReset: null,
            cycleStartedAtMs: initCycleStartMs,
            resetFloorOverride: true,
          });
          sealBefore(capturedAtMs);
          await this.db.batch(snapshotWrites);
          const buf = await this.loadBlackholeBuffer(gid);
          if (Array.isArray(buf[poolKey]) && buf[poolKey].length > 0) {
            buf[poolKey] = [];
            await this.saveBlackholeBuffer(buf, gid);
          }
          continue;
        }

        // 首次建锚基线
        if (!prev) {
          acceptSnapshot();
          const initCycleStartMs = Number.isFinite(nextResetMs)
            ? nextResetMs - 7 * 86400_000
            : capturedAtMs - 7 * 86400_000;
          stageCycleWatermark(resetAt || "", roundedPct, {
            confirmCycle: true,
            pendingReset: null,
            cycleStartedAtMs: initCycleStartMs,
          });
          sealBefore(capturedAtMs - 10 * 60 * 1000);
          await this.db.batch(snapshotWrites);
          continue;
        }

        const effectiveResetStr = resetAt || prev.reset_at || "";
        const curWeekBucket = deriveWeekBucket(effectiveResetStr, capturedAtMs);
        const curResetMs = effectiveResetStr ? Date.parse(effectiveResetStr) : NaN;
        const wmMatchesCycle = Boolean(
          existingWm &&
            Number.isFinite(Number(existingWm.minRemainingPct)) &&
            (existingWm.weekBucket === curWeekBucket ||
              (Number.isFinite(Number(existingWm.resetAtMs)) &&
                Number.isFinite(curResetMs) &&
                Math.abs(curResetMs - Number(existingWm.resetAtMs)) <= 3600 * 1000))
        );
        const lowWaterPct = wmMatchesCycle
          ? Number(existingWm.minRemainingPct)
          : Number(prev.remaining_pct);

        const delta = evaluateQuotaDelta(prev.remaining_pct, roundedPct, prev.reset_at, resetAt, {
          lowWaterPct,
        });

        // 规则 2：100% 官服空白兜底桶识别（含同日小幅跳变，如 +39 分钟）
        const isPhantom100Fallback = Boolean(
          lowWaterPct < 99.9 &&
            roundedPct >= 99.99 &&
            Number.isFinite(prevResetMs) &&
            Number.isFinite(nextResetMs) &&
            Math.abs(nextResetMs - prevResetMs) > 5 * 60 * 1000 &&
            Math.abs((nowMs + 7 * 86400 * 1000) - nextResetMs) <= 15 * 60 * 1000
        );

        // 规则 3：跨缓存周期候选重置确认（pendingReset · 服务端权威时钟 + 跨不同心跳请求）
        if (delta.isReset || isPhantom100Fallback) {
          const isNaturalWindow =
            Number.isFinite(prevResetMs) && nowMs >= prevResetMs - 5 * 60 * 1000;
          const isFarFromNowPlus7d =
            !Number.isFinite(nextResetMs) ||
            Math.abs((nowMs + 7 * 86400 * 1000) - nextResetMs) > 20 * 60 * 1000;
          const isImmediateOfflineReturn =
            delta.isReset &&
            Number.isFinite(prevResetMs) &&
            nowMs >= prevResetMs + 15 * 60 * 1000 &&
            (roundedPct < 99.95 || isFarFromNowPlus7d);

          const requiredSpanMs = isNaturalWindow
            ? NATURAL_RESET_CONFIRM_SPAN_MS
            : EARLY_RESET_CONFIRM_SPAN_MS;

          const curPending = existingWm?.pendingReset || null;
          const prevFirstServerMs = Number(curPending?.firstServerMs ?? curPending?.firstSeenMs);
          const prevCandResetMs =
            curPending && curPending.candidateResetMs !== null && curPending.candidateResetMs !== undefined
              ? Number(curPending.candidateResetMs)
              : NaN;
          const matchesCurPending = Boolean(
            curPending &&
              Number.isFinite(prevFirstServerMs) &&
              prevFirstServerMs > 0 &&
              ((Number.isFinite(nextResetMs) &&
                Number.isFinite(prevCandResetMs) &&
                Math.abs(nextResetMs - prevCandResetMs) <= 15 * 60 * 1000) ||
                (!Number.isFinite(nextResetMs) && !Number.isFinite(prevCandResetMs)))
          );

          const isDistinctRequest = !matchesCurPending || curPending.lastReqId !== heartbeatReqId;
          const nextPending = matchesCurPending
            ? {
                firstServerMs: prevFirstServerMs,
                lastServerMs: nowMs,
                firstSeenMs: prevFirstServerMs,
                lastSeenMs: nowMs,
                lastReqId: heartbeatReqId,
                candidateResetAt: resetAt || curPending.candidateResetAt || null,
                candidateResetMs: Number.isFinite(nextResetMs)
                  ? nextResetMs
                  : Number.isFinite(prevCandResetMs)
                    ? prevCandResetMs
                    : null,
                firstPct: Number(curPending.firstPct),
                latestPct: roundedPct,
                count: Number(curPending.count || 1) + (isDistinctRequest ? 1 : 0),
              }
            : {
                firstServerMs: nowMs,
                lastServerMs: nowMs,
                firstSeenMs: nowMs,
                lastSeenMs: nowMs,
                lastReqId: heartbeatReqId,
                candidateResetAt: resetAt || null,
                candidateResetMs: Number.isFinite(nextResetMs) ? nextResetMs : null,
                firstPct: roundedPct,
                latestPct: roundedPct,
                count: 1,
              };

          const spanMs = nowMs - nextPending.firstServerMs;
          const confirmed =
            isImmediateOfflineReturn || (nextPending.count >= 2 && spanMs >= requiredSpanMs);

          if (!confirmed) {
            // 尚未满观察窗：仅保存 pendingReset，绝不写入 pool_snapshots、绝不封账、绝不发重置告警
            pendingResetActive = true;
            acceptedSnapshotCount++;
            if (!watermarks[poolKey] || typeof watermarks[poolKey] !== "object") {
              watermarks[poolKey] = {
                weekBucket: deriveWeekBucket(prev.reset_at || "", Number(prev.captured_at_ms)),
                resetAt: prev.reset_at || null,
                resetAtMs: Number.isFinite(prevResetMs) ? prevResetMs : null,
                cycleStartedAtMs: Number.isFinite(prevResetMs)
                  ? prevResetMs - 7 * 86400_000
                  : (Number(prev.captured_at_ms) || nowMs) - 7 * 86400_000,
                confirmedResetFloorMs: Number.isFinite(prevResetMs) ? prevResetMs : 0,
                confirmedOwnerHash: currentOwnerHash,
                confirmedAtMs: Number(prev.captured_at_ms) || nowMs,
                minRemainingPct: lowWaterPct,
                updatedAtMs: Number(prev.captured_at_ms) || nowMs,
                pendingReset: nextPending,
              };
            } else {
              watermarks[poolKey].pendingReset = nextPending;
            }
            await persistWatermarks();
            continue;
          }

          // ===== 候选重置正式确认提交新周期 =====
          acceptSnapshot();

          // 计算精确重置分界秒：优先由 nextResetMs - 7 天反推，精准保护提前重置后的新周期首段对话
          const inferredStartMs = Number.isFinite(nextResetMs)
            ? nextResetMs - 7 * 24 * 3600 * 1000
            : NaN;
          let resetBoundaryMs;
          if (
            Number.isFinite(inferredStartMs) &&
            inferredStartMs >= Number(prev.captured_at_ms) - 10 * 60 * 1000 &&
            inferredStartMs <= capturedAtMs
          ) {
            resetBoundaryMs = inferredStartMs;
          } else if (Number.isFinite(prevResetMs) && prevResetMs <= capturedAtMs) {
            resetBoundaryMs = prevResetMs;
          } else {
            resetBoundaryMs = Number(prev.captured_at_ms);
          }

          stageCycleWatermark(resetAt || "", roundedPct, {
            confirmCycle: true,
            pendingReset: null,
            cycleStartedAtMs: resetBoundaryMs,
          });

          if (Number.isFinite(resetBoundaryMs) && resetBoundaryMs > 0) sealBefore(resetBoundaryMs);

          const buf = await this.loadBlackholeBuffer(gid);
          if (Array.isArray(buf[poolKey]) && buf[poolKey].length > 0) {
            buf[poolKey] = [];
            await this.saveBlackholeBuffer(buf, gid);
          }

          const postResetDropPct =
            roundedPct < 99.95 ? Math.round((100 - roundedPct) * 1000) / 1000 : 0;

          if (postResetDropPct > 0) {
            const minPostResetTs = Number.isFinite(resetBoundaryMs) && resetBoundaryMs > 0
              ? resetBoundaryMs
              : Number(prev.captured_at_ms);
            await this.settleWeeklyDrop({
              groupId: gid,
              poolKey,
              snapshotWrites,
              latest,
              dropPct: postResetDropPct,
              fromSliceMs: alignSliceStartMs(minPostResetTs),
              toSliceMs: alignSliceStartMs(capturedAtMs),
              minEventTsMs: minPostResetTs,
              resetAt: resetAt || "",
              capturedAtMs,
              nowMs,
              nowIso,
              settings,
              newAlerts,
            });
          } else {
            await this.db.batch(snapshotWrites);
          }

          const resetAlert = await this.insertAlertDedup({
            groupId: gid,
            kind: "quota_reset",
            severity: "info",
            poolKey,
            memberId: "",
            missingPct: 0,
            title: `${poolKey === "3p" ? "Claude 3P 池" : "Gemini 池"}已触发官方配额重置`,
            detail:
              postResetDropPct > 0
                ? `官方周期已重置，当前剩余 ${roundedPct.toFixed(1)}%（新周期已消耗 ${postResetDropPct.toFixed(1)}%，已按新周期自动结算），未对旧周期重复扣费。`
                : `官方剩余水位由 ${Number(prev.remaining_pct).toFixed(1)}% 回升至 ${roundedPct.toFixed(1)}%，已开启新周期，未产生任何误扣。`,
            nowMs,
          });
          if (resetAlert) newAlerts.push(resetAlert);

          continue;
        }

        // 候选观察期内的旧周期闪回冻结保护（如 12-01 14:15~14:18 的 8.89% 闪回）
        if (existingWm?.pendingReset) {
          const sincePendingLastMs =
            nowMs - Number(existingWm.pendingReset.lastServerMs ?? existingWm.pendingReset.lastSeenMs ?? 0);
          if (sincePendingLastMs <= EARLY_RESET_CONFIRM_SPAN_MS) {
            // 仍在 6.5 分钟观察窗内：暂不清除 pendingReset，暂不写入旧周期快照或触发旧周期掉量结算
            pendingResetActive = true;
            ignoredStaleSnapshots++;
            continue;
          }
          // 超过 6.5 分钟未再见到候选新周期（幽灵 100% 彻底消失）-> 清除 pendingReset，照常按原低水位结算真实掉量
          if (poolKey === "3p" && !delta.isAnchorSwitch) {
            await this.reconcileDeferredRebates(gid, settings, nowMs, nowIso, heartbeatReqId);
          }
          watermarks[poolKey].pendingReset = null;
          await persistWatermarks();
        }

        // 正常周快照落库（非幽灵、非候选观察期冻结）
        acceptSnapshot();

        if (delta.isAnchorSwitch) {
          stageCycleWatermark(resetAt || "", roundedPct, { confirmCycle: true, pendingReset: null });
          sealBefore(capturedAtMs);
          await this.db.batch(snapshotWrites);
          continue;
        }

        if (delta.dropPct > 0) {
          stageCycleWatermark(effectiveResetStr, roundedPct, { confirmCycle: false, pendingReset: null });
          const effectiveResetAt = effectiveResetStr;
          const effectiveResetMs = curResetMs;
          const cycleStartMs = Number.isFinite(effectiveResetMs)
            ? Math.min(Number(prev.captured_at_ms), effectiveResetMs - 7 * 24 * 3600 * 1000)
            : 0;
          const maxLookbackMs = authority === "all_members" ? 60 * 60 * 1000 : 7 * 24 * 3600 * 1000;
          const lookbackFloorMs = Math.max(cycleStartMs, capturedAtMs - maxLookbackMs);
          await this.settleWeeklyDrop({
            groupId: gid,
            poolKey,
            snapshotWrites,
            latest,
            dropPct: delta.dropPct,
            fromSliceMs: alignSliceStartMs(lookbackFloorMs),
            toSliceMs: alignSliceStartMs(capturedAtMs),
            minEventTsMs: lookbackFloorMs,
            resetAt: effectiveResetAt,
            capturedAtMs,
            nowMs,
            nowIso,
            settings,
            newAlerts,
          });
        } else {
          if (!wmMatchesCycle) {
            stageCycleWatermark(effectiveResetStr, Math.min(Number(prev.remaining_pct), roundedPct), {
              confirmCycle: false,
              pendingReset: null,
            });
          }
          await this.db.batch(snapshotWrites);
        }
      }

      if (displayWrites.length) await this.db.batch(displayWrites);

      // 仅当至少有 1 条有效快照通过校验时，才正式授予/续期 5 分钟成员接管租约
      if (pendingFailoverLease && acceptedSnapshotCount > 0) {
        settings._quotaLease = pendingFailoverLease;
        await this.saveQuotaLease(pendingFailoverLease, gid, nowIso);
      }
    }

    return { acceptedSnapshotCount, ignoredQuotaSnapshots, ignoredStaleSnapshots, pendingResetActive, latestSettings: settings };
  }

  // 同一组多位成员同时越过限额/提醒线时合并为一次 D1 调用，条件插入也防止不同请求重复提醒。
  async insertAlertsDedup(alerts) {
    const rows = alerts.map(a => ({
      ...a,
      id: `alt_${randomHex(8)}`,
      groupId: normalizeGroupId(a.groupId || DEFAULT_GROUP_ID),
      memberId: a.memberId || "",
      poolKey: a.poolKey || "",
      cycleKey: String(a.cycleKey || "").trim().slice(0, 160),
      createdAt: new Date(a.nowMs).toISOString(),
    }));
    const results = await this.db.batch(rows.map(a => ({
      sql: `INSERT INTO alerts
              (id, group_id, kind, severity, pool_key, member_id, missing_pct, title, detail, acknowledged, qq_notified, cycle_key, created_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?
             WHERE NOT EXISTS (
               SELECT 1 FROM alerts
                WHERE group_id = ? AND kind = ? AND pool_key = ? AND member_id = ?
                  AND ${a.cycleKey ? "cycle_key = ?" : "created_at >= ?"}
             )`,
      params: [
        a.id, a.groupId, a.kind, a.severity, a.poolKey, a.memberId, Number(a.missingPct) || 0, a.title, a.detail,
        a.cycleKey, a.createdAt, a.groupId, a.kind, a.poolKey, a.memberId,
        a.cycleKey || new Date(a.nowMs - 30 * 60 * 1000).toISOString(),
      ],
    })));
    return rows.filter((_, i) => (results[i]?.changes ?? results[i]?.meta?.changes ?? 0) > 0)
      .map(({ nowMs, ...item }) => item);
  }

  async insertAlertDedup(alert) {
    const [saved] = await this.insertAlertsDedup([alert]);
    return saved ?? null;
  }

  /**
   * 定时/按需评估时间类全组告警（v1.9.0：重置前 24h 组长余量回收提醒 · 双池同轮合并 + 异日保底）
   */
  async evaluateTimeBasedGroupAlerts(nowMs = this.nowFn(), targetGroupId = null, preloaded = null) {
    let groups = [];
    if (targetGroupId !== null && targetGroupId !== undefined && String(targetGroupId).trim()) {
      const gid = normalizeGroupId(targetGroupId);
      const row = await this.db.first("SELECT id, name, status FROM groups WHERE id = ?", [gid]);
      if (!row || row.status !== "active") return [];
      groups = [row];
    } else {
      groups = await this.db.all(
        "SELECT id, name, status FROM groups WHERE status = 'active' ORDER BY sort_order ASC, created_at ASC"
      );
    }

    const createdAlerts = [];
    const cutoff10dIso = new Date(nowMs - 10 * 86400_000).toISOString();

    for (const g of groups) {
      const settings =
        preloaded?.settings && preloaded.settings._groupId === g.id
          ? preloaded.settings
          : await this.getSettings(g.id);
      if (!settings.owner_reclaim_enabled) continue;

      const hours = normalizeOwnerReclaimHours(settings.owner_reclaim_hours);
      const thresholdPct = normalizeOwnerReclaimThresholdPct(settings.owner_reclaim_threshold_pct);
      const windowMs = hours * 3600_000;
      const pools =
        preloaded?.pools && preloaded?.settings?._groupId === g.id
          ? preloaded.pools
          : await this.getLatestPoolSnapshots(g.id);
      const watermarks = settings._cycleWatermarks || {};

      const qualifying = [];
      for (const pk of ["gemini", "3p"]) {
        const snap = pools?.[pk]?.weekly;
        if (!snap || !snap.resetAt) continue;

        const wm = watermarks[pk];
        const pendingReset = wm?.pendingReset;
        if (pendingReset) {
          const lastPendingMs = Number(pendingReset.lastServerMs ?? pendingReset.lastSeenMs ?? nowMs);
          if (nowMs - lastPendingMs <= 6 * 3600_000) {
            continue;
          }
        }

        const resetAt = String(snap.resetAt);
        const resetAtMs = Date.parse(resetAt);
        if (!Number.isFinite(resetAtMs)) continue;
        const remainMs = resetAtMs - nowMs;
        if (!(remainMs > 0 && remainMs <= windowMs)) continue;

        const remPct = Number(snap.remainingPct);
        if (!Number.isFinite(remPct) || !(remPct > thresholdPct)) continue;

        qualifying.push({
          poolKey: pk,
          resetAt,
          resetAtMs,
          remainingPct: remPct,
          hoursLeft: Math.round((remainMs / 3600_000) * 10) / 10,
          token: `${pk}:${resetAt}`,
        });
      }

      if (qualifying.length === 0) continue;

      const recentRows = await this.db.all(
        `SELECT cycle_key FROM alerts
          WHERE group_id = ?
            AND kind = 'owner_quota_reclaim'
            AND created_at >= ?`,
        [g.id, cutoff10dIso]
      );
      const notifiedTokens = new Set();
      for (const r of recentRows) {
        const ck = String(r.cycle_key || "").trim();
        if (!ck) continue;
        for (const part of ck.split("|")) {
          const trimmed = part.trim();
          if (trimmed) notifiedTokens.add(trimmed);
        }
      }

      const isAlreadyNotified = (q) => {
        if (notifiedTokens.has(q.token)) return true;
        for (const tok of notifiedTokens) {
          const sep = tok.indexOf(":");
          if (sep <= 0) continue;
          if (tok.slice(0, sep) !== q.poolKey) continue;
          const tokMs = Date.parse(tok.slice(sep + 1));
          if (Number.isFinite(tokMs) && Math.abs(tokMs - q.resetAtMs) <= 180_000) {
            return true;
          }
        }
        return false;
      };

      const unnotified = qualifying.filter((q) => !isAlreadyNotified(q));
      if (unnotified.length === 0) continue;

      if (unnotified.length === 2) {
        const gem = unnotified.find((x) => x.poolKey === "gemini");
        const p3 = unnotified.find((x) => x.poolKey === "3p");
        const cycleKey = `gemini:${gem.resetAt}|3p:${p3.resetAt}`;
        const alert = await this.insertAlertDedup({
          groupId: g.id,
          kind: "owner_quota_reclaim",
          severity: "warning",
          poolKey: "both",
          memberId: "",
          missingPct: 0,
          title: `双池距周重置不足 ${hours}h 且余量超 ${thresholdPct}%，可切号回收`,
          detail: `Gemini 池当前剩余 ${gem.remainingPct.toFixed(1)}%（约 ${gem.hoursLeft}h 后重置），Claude 3P 池当前剩余 ${p3.remainingPct.toFixed(1)}%（约 ${p3.hoursLeft}h 后重置），均高于回收线 ${thresholdPct}%。按全组公开约定，组长可在重置前切入账号消耗剩余额度避免作废。`,
          nowMs,
          cycleKey,
        });
        if (alert) createdAlerts.push(alert);
      } else {
        const q = unnotified[0];
        const poolLabel = q.poolKey === "3p" ? "Claude 3P 池" : "Gemini 池";
        const alert = await this.insertAlertDedup({
          groupId: g.id,
          kind: "owner_quota_reclaim",
          severity: "warning",
          poolKey: q.poolKey,
          memberId: "",
          missingPct: 0,
          title: `${poolLabel}距周重置不足 ${hours}h（余量 ${q.remainingPct.toFixed(1)}%），可切号回收`,
          detail: `${poolLabel}当前剩余 ${q.remainingPct.toFixed(1)}%（高于回收线 ${thresholdPct}%），距本次周重置约剩 ${q.hoursLeft} 小时。按全组公开约定，组长可在重置前切入账号消耗剩余额度避免作废。`,
          nowMs,
          cycleKey: q.token,
        });
        if (alert) createdAlerts.push(alert);
      }
    }

    return createdAlerts;
  }

  getActiveWeekBuckets(pools, nowMs) {
    return {
      gemini: deriveWeekBucket(pools?.gemini?.weekly?.resetAt || "", nowMs),
      "3p": deriveWeekBucket(pools?.["3p"]?.weekly?.resetAt || "", nowMs),
    };
  }

  /**
   * 统计最近 5 小时窗口内指定家庭组各成员的等效用量相对占比（主键前导 group_id 零全表扫描）
   */
  async computeRecent5hStats(nowMs, groupId = DEFAULT_GROUP_ID) {
    const gid = normalizeGroupId(groupId);
    const cutoff5h = nowMs - 5 * 3600 * 1000;
    const boundarySliceMs = alignSliceStartMs(cutoff5h);
    const exactAligned = cutoff5h <= boundarySliceMs;
    const rollupRows = await this.db.all(
      exactAligned
        ? `SELECT member_id, pool_key, SUM(weighted_units) AS total_units, SUM(request_count) AS reqs
             FROM usage_slice_rollups
            WHERE group_id = ?
              AND pool_key IN ('gemini', '3p')
              AND slice_start_ms >= ?
            GROUP BY +member_id, +pool_key`
        : `SELECT member_id, pool_key, SUM(weighted_units) AS total_units, SUM(request_count) AS reqs
             FROM usage_slice_rollups
            WHERE group_id = ?
              AND pool_key IN ('gemini', '3p')
              AND slice_start_ms > ?
            GROUP BY +member_id, +pool_key`,
      [gid, boundarySliceMs]
    );
    const boundaryRows = exactAligned
      ? []
      : await this.db.all(
          `SELECT member_id, pool_key, SUM(weighted_units) AS total_units, SUM(request_count) AS reqs
             FROM usage_reports
            WHERE group_id = ?
              AND slice_start_ms = ?
              AND pool_key IN ('gemini', '3p')
              AND (CASE WHEN event_ts_ms > 0 THEN event_ts_ms ELSE slice_start_ms END) >= ?
            GROUP BY +member_id, +pool_key`,
          [gid, boundarySliceMs, cutoff5h]
        );

    const poolTotals = { gemini: 0, "3p": 0 };
    const perMember = new Map();
    const accumulate = (rows) => {
      for (const r of rows) {
        const pk = r.pool_key === "3p" ? "3p" : "gemini";
        const u = Math.max(0, Number(r.total_units || 0));
        poolTotals[pk] += u;
        const cur = perMember.get(r.member_id) || { geminiUnits: 0, thirdPartyUnits: 0, requests5h: 0 };
        if (pk === "3p") cur.thirdPartyUnits += u;
        else cur.geminiUnits += u;
        cur.requests5h += Number(r.reqs || 0);
        perMember.set(r.member_id, cur);
      }
    };
    accumulate(rollupRows);
    accumulate(boundaryRows);

    const shareMap = new Map();
    for (const [mid, v] of perMember.entries()) {
      shareMap.set(mid, {
        geminiSharePct: poolTotals.gemini > 0 ? Math.round((v.geminiUnits / poolTotals.gemini) * 1000) / 10 : 0,
        thirdPartySharePct: poolTotals["3p"] > 0 ? Math.round((v.thirdPartyUnits / poolTotals["3p"]) * 1000) / 10 : 0,
        requests5h: v.requests5h,
      });
    }
    return { shareMap, has5hGemini: poolTotals.gemini > 0, has5hThirdParty: poolTotals["3p"] > 0 };
  }

  /**
   * 统计本 3P 周周期内指定家庭组各成员的原始 3P 请求次数
   */
  async computeCycle3pRequestMap(p3CycleStartMs, groupId = DEFAULT_GROUP_ID) {
    const gid = normalizeGroupId(groupId);
    const boundarySliceMs = alignSliceStartMs(p3CycleStartMs);
    const exactAligned = p3CycleStartMs <= boundarySliceMs;
    const rollupRows = await this.db.all(
      exactAligned
        ? `SELECT member_id, SUM(request_count) AS reqs
             FROM usage_slice_rollups
            WHERE group_id = ?
              AND pool_key = '3p'
              AND slice_start_ms >= ?
            GROUP BY +member_id`
        : `SELECT member_id, SUM(request_count) AS reqs
             FROM usage_slice_rollups
            WHERE group_id = ?
              AND pool_key = '3p'
              AND slice_start_ms > ?
            GROUP BY +member_id`,
      [gid, boundarySliceMs]
    );
    const map = new Map();
    for (const r of rollupRows) {
      map.set(r.member_id, (map.get(r.member_id) || 0) + Number(r.reqs || 0));
    }
    if (!exactAligned) {
      const boundaryRows = await this.db.all(
        `SELECT member_id, SUM(request_count) AS reqs
           FROM usage_reports
          WHERE group_id = ?
            AND slice_start_ms = ?
            AND pool_key = '3p'
            AND (CASE WHEN event_ts_ms > 0 THEN event_ts_ms ELSE slice_start_ms END) >= ?
          GROUP BY +member_id`,
        [gid, boundarySliceMs, p3CycleStartMs]
      );
      for (const r of boundaryRows) {
        map.set(r.member_id, (map.get(r.member_id) || 0) + Number(r.reqs || 0));
      }
    }
    return map;
  }

  /**
   * 计算禁用 3P 规则检查的精准起点：
   * - 有 3P 周快照 reset_at 时，以当前周周期起点为基线；否则仅查最近 24 小时（避免盲扫 7 天）；
   * - 若本组 rule_changes 中记录了最近一次开启 restrict_3p_for_members 的时间，取两者最大值，
   *   绝不将组长开启「禁用 3P」之前的历史合法调用事后追判为违规。
   */
  async resolveEffective3pCheckStartMs(pools, nowMs, groupId = DEFAULT_GROUP_ID) {
    const gid = normalizeGroupId(groupId);
    const p3ResetMs = pools?.["3p"]?.weekly?.resetAt ? Date.parse(pools["3p"].weekly.resetAt) : NaN;
    const p3CycleStartMs = Number.isFinite(p3ResetMs)
      ? Math.max(nowMs - 7 * 24 * 3600 * 1000, p3ResetMs - 7 * 24 * 3600 * 1000)
      : nowMs - 24 * 3600 * 1000;

    let restrictEnabledAtMs = 0;
    const rcRows = await this.db.all(
      `SELECT changed_fields_json, created_at
         FROM rule_changes
        WHERE group_id = ?
        ORDER BY rule_version DESC
        LIMIT 20`,
      [gid]
    );
    for (const r of rcRows) {
      const fields = parseJsonObjectSafe(r.changed_fields_json || "{}");
      if (fields?.restrict_3p_for_members && fields.restrict_3p_for_members.after === true) {
        const ts = r.created_at ? Date.parse(r.created_at) : NaN;
        if (Number.isFinite(ts) && ts > 0) {
          restrictEnabledAtMs = ts;
          break;
        }
      }
    }

    const effectiveStartMs = Math.max(p3CycleStartMs, restrictEnabledAtMs);
    return {
      effectiveStartMs,
      p3CycleStartMs,
      restrictEnabledAtMs,
      restrictedMidCycle: restrictEnabledAtMs > p3CycleStartMs,
    };
  }

  async getMemberSelfView(memberId, nowMs = this.nowFn(), options = {}) {
    const member = await this.db.first(
      `SELECT id, COALESCE(group_id, 'default') AS group_id, name, role, balance_fen, low_balance_fen, status,
              COALESCE(join_stage, 'active') AS join_stage,
              COALESCE(joined_at_ms, 0) AS joined_at_ms,
              COALESCE(join_probe_json, '{}') AS join_probe_json,
              temporary_pricing_json,
              COALESCE(accepted_rule_version, 1) AS accepted_rule_version,
              COALESCE(bound_account_hash, '') AS bound_account_hash,
              COALESCE(bound_account_locked_by_admin, 0) AS bound_account_locked_by_admin,
              COALESCE(account_tier, '') AS account_tier,
              COALESCE(collection_status, 'active') AS collection_status,
              COALESCE(devices_json, '{}') AS devices_json,
              last_seen_at
         FROM members WHERE id = ?`,
      [memberId]
    );
    if (!member) throw new Error("未找到成员");
    if (member.status !== "active") {
      if (!(options?.allowPausedForInspect === true && member.status === "paused")) {
        throw new Error("该成员账号已暂停或已停用，请联系组长");
      }
    }

    const gid = member.group_id || DEFAULT_GROUP_ID;
    const settings =
      options?.settings && options.settings._groupId === gid
        ? options.settings
        : await this.getSettings(gid);
    const offlineGraceMs = Math.max(3, Number(settings.offline_grace_minutes) || 12) * 60 * 1000;
    const pools = await this.getLatestPoolSnapshots(gid);
    const weekBuckets = this.getActiveWeekBuckets(pools, nowMs);
    const isOwnerLike = isOwnerLikeRole(member.role);
    const isOwnerSelfView = isOwnerLike && options?.allowPausedForInspect !== true;
    if (isOwnerSelfView && !options?.skipTimeAlerts) {
      await this.evaluateTimeBasedGroupAlerts(nowMs, gid, { settings, pools });
    }

    const broadcastBlackhole = settings.broadcast_blackhole_to_members !== false;
    const win3p = this.isLinked3pBillingActive(settings)
      ? await this.resolve3pCycleWindow(gid, settings, pools, nowMs)
      : null;
    // 一次拿齐成员账单、规则历史和具备权限的提醒，为同一心跳的双池扣费留出 D1 调用次数。
    const {
      weekTotalRows, linkedGemRows, recentTx, recentAllocations, recentRuleChanges, peerMembers,
      groupAlertRows = [], ownerAlertRows, inspectRows,
    } = await readRowsTogether(this.db, {
      weekTotalRows: {
        sql: `SELECT member_id, pool_key, attributed_pct, charge_fen, weighted_units
               FROM member_week_totals
              WHERE group_id = ?
                AND ((pool_key = 'gemini' AND week_bucket = ?)
                  OR (pool_key = '3p' AND week_bucket = ?))`,
        params: [gid, weekBuckets.gemini, weekBuckets["3p"]],
      },
      linkedGemRows: win3p && {
        sql: `SELECT COALESCE(SUM(attributed_pct), 0) AS total_pct
               FROM slice_allocations
              WHERE group_id = ?
                AND member_id = ?
                AND pool_key = 'gemini'
                AND slice_start_ms >= ?
                AND created_at >= ?
                AND COALESCE(pricing_note, '') NOT LIKE '%待确认新规则%'`,
        params: [gid, memberId, win3p.p3SliceStartMs, new Date(win3p.p3CycleStartMs).toISOString()],
      },
      recentTx: {
        sql: `SELECT id, kind, amount_fen, balance_after_fen, note, created_at
               FROM transactions
              WHERE member_id = ?
              ORDER BY created_at DESC LIMIT 12`,
        params: [memberId],
      },
      recentAllocations: {
        sql: `SELECT id, pool_key, slice_start_ms, week_bucket, pool_drop_pct, member_share_ratio, attributed_pct, unit_price_fen_per_pct, charge_fen, COALESCE(pricing_note, '') AS pricing_note, created_at
               FROM slice_allocations
              WHERE member_id = ?
              ORDER BY created_at DESC
              LIMIT 20`,
        params: [memberId],
      },
      recentRuleChanges: {
        sql: `SELECT id, rule_version, prev_summary, next_summary, note, created_at
               FROM rule_changes
              WHERE group_id = ?
              ORDER BY rule_version DESC
              LIMIT 8`,
        params: [gid],
      },
      peerMembers: {
        sql: `SELECT id, name, role, status, last_seen_at,
                    COALESCE(join_stage, 'active') AS join_stage,
                    COALESCE(collection_status, 'active') AS collection_status,
                    COALESCE(devices_json, '{}') AS devices_json,
                    COALESCE(account_tier, '') AS account_tier
               FROM members
              WHERE group_id = ? AND status = 'active'
              ORDER BY CASE WHEN role = 'owner' THEN 0 WHEN role = 'co_owner' THEN 1 ELSE 2 END, created_at ASC`,
        params: [gid],
      },
      groupAlertRows: broadcastBlackhole && {
        sql: `SELECT id, kind, severity, pool_key, missing_pct, title, detail, created_at
               FROM alerts
              WHERE group_id = ?
                AND acknowledged = 0
                AND kind IN ('blackhole_warn', 'blackhole_critical')
                AND created_at >= ?
              ORDER BY CASE WHEN severity = 'critical' THEN 0 ELSE 1 END, created_at DESC
              LIMIT 2`,
        params: [gid, new Date(nowMs - 6 * 3600 * 1000).toISOString()],
      },
      ownerAlertRows: isOwnerSelfView && {
        sql: `SELECT id, kind, severity, pool_key, member_id, missing_pct, title, detail, COALESCE(cycle_key, '') AS cycle_key, created_at
               FROM alerts
              WHERE group_id = ?
                AND acknowledged = 0
                AND severity IN ('warning', 'critical')
                AND created_at >= ?
              ORDER BY CASE WHEN severity = 'critical' THEN 0 ELSE 1 END, created_at DESC
              LIMIT 6`,
        params: [gid, new Date(nowMs - 7 * 86400_000).toISOString()],
      },
      inspectRows: isOwnerLike && {
        sql: `SELECT id, name, status,
                    COALESCE(join_stage, 'active') AS join_stage,
                    last_seen_at,
                    COALESCE(last_client_version, '') AS last_client_version,
                    COALESCE(accepted_rule_version, 1) AS accepted_rule_version,
                    COALESCE(collection_status, 'active') AS collection_status,
                    COALESCE(devices_json, '{}') AS devices_json
               FROM members
              WHERE group_id = ? AND role NOT IN ('owner', 'co_owner') AND status != 'archived'
              ORDER BY created_at ASC`,
        params: [gid],
      },
    });

    const weekSummary = {
      geminiPct: 0,
      geminiChargeFen: 0,
      thirdPartyPct: 0,
      thirdPartyChargeFen: 0,
      linked3p: null,
    };
    const pMap = new Map();
    for (const r of weekTotalRows) {
      const pctRounded = Math.round(Number(r.attributed_pct || 0) * 100) / 100;
      const chargeRounded = Math.round(Number(r.charge_fen || 0));
      const cur = pMap.get(r.member_id) || { geminiPct: 0, thirdPartyPct: 0 };
      if (r.pool_key === "3p") {
        cur.thirdPartyPct = pctRounded;
        if (r.member_id === memberId) {
          weekSummary.thirdPartyPct = pctRounded;
          weekSummary.thirdPartyChargeFen = chargeRounded;
        }
      } else {
        cur.geminiPct = pctRounded;
        if (r.member_id === memberId) {
          weekSummary.geminiPct = pctRounded;
          weekSummary.geminiChargeFen = chargeRounded;
        }
      }
      pMap.set(r.member_id, cur);
    }

    if (win3p) {
      const gemRow = linkedGemRows[0];
      const linkedGeminiPct = Math.max(0, Number(gemRow?.total_pct || 0));
      const subFenPerPct = nonNegIntOrDefault(
        settings.third_party_linked_sub_fen_per_pct,
        DEFAULT_SETTINGS.third_party_linked_sub_fen_per_pct
      );
      const overFenPerPct = nonNegIntOrDefault(
        settings.third_party_linked_over_fen_per_pct,
        DEFAULT_SETTINGS.third_party_linked_over_fen_per_pct
      );
      const breakdown = computeLinked3pTargetCharge({
        cum3pPct: weekSummary.thirdPartyPct,
        linkedGeminiPct,
        subFenPerPct,
        overFenPerPct,
      });
      weekSummary.linked3p = {
        enabled: true,
        linkedGeminiPct: Math.round(linkedGeminiPct * 100) / 100,
        subsidizedPct: Math.round(breakdown.subPct * 100) / 100,
        overPct: Math.round(breakdown.overPct * 100) / 100,
        subFenPerPct,
        overFenPerPct,
      };
    }

    const recent5h = await this.computeRecent5hStats(nowMs, gid);
    const my5h = recent5h.shareMap.get(memberId) || { geminiSharePct: 0, thirdPartySharePct: 0, requests5h: 0 };

    const p3Window = settings.restrict_3p_for_members
      ? await this.resolveEffective3pCheckStartMs(pools, nowMs, gid)
      : { effectiveStartMs: 0, restrictedMidCycle: false };
    const p3ReqMap = settings.restrict_3p_for_members
      ? await this.computeCycle3pRequestMap(p3Window.effectiveStartMs, gid)
      : new Map();

    const quotaSource = this.computeQuotaSource(settings, pools, nowMs, peerMembers);
    const ownerLikePeerIds = new Set(peerMembers.filter((pm) => isOwnerLikeRole(pm.role)).map((pm) => pm.id));
    let ownerFamilyGemPct = 0;
    let ownerFamily3pPct = 0;
    for (const oid of ownerLikePeerIds) {
      const ow = pMap.get(oid);
      if (ow) {
        ownerFamilyGemPct += ow.geminiPct || 0;
        ownerFamily3pPct += ow.thirdPartyPct || 0;
      }
    }
    ownerFamilyGemPct = Math.round(ownerFamilyGemPct * 100) / 100;
    ownerFamily3pPct = Math.round(ownerFamily3pPct * 100) / 100;

    const isPrepaid = settings.ledger_mode === "prepaid";
    const currentRuleVersion = Math.max(1, Number(settings.rule_version) || 1);
    const acceptedRuleVersion = Math.max(1, Number(member.accepted_rule_version) || 1);
    const needsRuleConfirm = !isOwnerLike && acceptedRuleVersion < currentRuleVersion;
    const selfP3Reqs = p3ReqMap.get(memberId) || 0;
    const ruleWeekInput = isOwnerLike
      ? {
          ...weekSummary,
          geminiPct: ownerLikePeerIds.size > 1 ? ownerFamilyGemPct : weekSummary.geminiPct,
          thirdPartyPct: ownerLikePeerIds.size > 1 ? ownerFamily3pPct : weekSummary.thirdPartyPct,
        }
      : p3Window.restrictedMidCycle
        ? { ...weekSummary, thirdPartyPct: selfP3Reqs > 0 ? weekSummary.thirdPartyPct : 0 }
        : weekSummary;
    const usageRules = evaluateUsageRulesStatus({
      settings,
      pools,
      weekSummary: ruleWeekInput,
      role: member.role,
      recent3pRequests: selfP3Reqs,
      nowMs,
    });

    const groupAlerts = groupAlertRows.map((a) => ({
      id: a.id,
      kind: a.kind,
      severity: a.severity,
      poolKey: a.pool_key,
      missingPct: Number(a.missing_pct || 0),
      title: a.title,
      detail: a.detail,
      createdAt: a.created_at,
    }));

    // 仅当调用者为组长或组长小号且非预览态（!allowPausedForInspect）时返回本组近 7 天未读告警（最多 6 条）
    let ownerAlerts = null;
    if (isOwnerSelfView) {
      ownerAlerts = ownerAlertRows.map((a) => ({
        id: a.id,
        kind: a.kind,
        severity: a.severity,
        poolKey: a.pool_key || "",
        memberId: a.member_id || "",
        missingPct: Number(a.missing_pct || 0),
        title: a.title,
        detail: a.detail,
        cycleKey: a.cycle_key || "",
        createdAt: a.created_at,
      }));
    }

    const showPeerShares = settings.show_peer_shares_to_members !== false;
    let peers = [];
    if (showPeerShares) {
      const capPct = usageRules.memberWeeklyCapPct;
      const applyCapOwner = usageRules.applyCapToOwner;
      const restrict3p = Boolean(usageRules.restrict3pForMembers);
      peers = peerMembers.map((pm) => {
        const seenMs = pm.last_seen_at ? Date.parse(pm.last_seen_at) : 0;
        const w = pMap.get(pm.id) || { geminiPct: 0, thirdPartyPct: 0 };
        const h5 = recent5h.shareMap.get(pm.id) || { geminiSharePct: 0, thirdPartySharePct: 0, requests5h: 0 };
        const pmIsOwnerLike = isOwnerLikeRole(pm.role);
        const peerCapApplies = capPct > 0 && (!pmIsOwnerLike || applyCapOwner);
        const capCheckGem = pmIsOwnerLike && ownerLikePeerIds.size > 1 ? ownerFamilyGemPct : w.geminiPct;
        const capCheck3p = pmIsOwnerLike && ownerLikePeerIds.size > 1 ? ownerFamily3pPct : w.thirdPartyPct;
        const isSelf = pm.id === memberId;
        const rawPeerName = String(pm.name || "").trim();
        const displayName = !isSelf
          ? rawPeerName.replace(/[（(]我自己[）)]$/, "").trim() ||
            (pm.role === "owner" ? "组长" : pm.role === "co_owner" ? "组长小号" : rawPeerName)
          : rawPeerName;
        const p3Reqs = p3ReqMap.get(pm.id) || 0;
        const peerJoinStage = pm.role === "owner" ? "active" : normalizeJoinStage(pm.join_stage || "active");
        const peerColStatus =
          peerJoinStage === "pending_join"
            ? "pending_join"
            : resolveEffectiveMemberStatus(pm.devices_json || "{}", pm.collection_status || "active", nowMs, offlineGraceMs);
        return {
          name: displayName,
          role: normalizeMemberRole(pm.role),
          isSelf,
          joinStage: peerJoinStage,
          online: Boolean(seenMs && nowMs - seenMs <= offlineGraceMs),
          collectionStatus: peerColStatus,
          geminiPct: w.geminiPct,
          thirdPartyPct: w.thirdPartyPct,
          recent5hGeminiShare: h5.geminiSharePct,
          recent5hThirdPartyShare: h5.thirdPartySharePct,
          capReached: peerCapApplies && (capCheckGem >= capPct || capCheck3p >= capPct),
          poolViolated:
            restrict3p &&
            !pmIsOwnerLike &&
            (p3Window.restrictedMidCycle ? p3Reqs > 0 : w.thirdPartyPct > 0 || p3Reqs > 0),
        };
      });
    }

    // 仅当调用者为组长或组长小号（isOwnerLike）时返回可预览普通组员清单；普通成员绝不返回此字段，也不在 peers[] 中暴露成员 id
    let inspectableMembers = null;
    if (isOwnerLike) {
      inspectableMembers = inspectRows.map((im) => {
        const seenMs = im.last_seen_at ? Date.parse(im.last_seen_at) : 0;
        const imJoinStage = normalizeJoinStage(im.join_stage || "active");
        const imColStatus =
          imJoinStage === "pending_join"
            ? "pending_join"
            : resolveEffectiveMemberStatus(im.devices_json || "{}", im.collection_status || "active", nowMs, offlineGraceMs);
        const imAcceptedVer = Math.max(1, Number(im.accepted_rule_version) || 1);
        return {
          id: im.id,
          name: im.name,
          status: im.status,
          joinStage: imJoinStage,
          online: im.status === "active" && Boolean(seenMs && nowMs - seenMs <= offlineGraceMs),
          collectionStatus: imColStatus,
          lastClientVersion: String(im.last_client_version || "").trim(),
          integrity: summarizePluginIntegrity(formatDevicesList(im.devices_json, nowMs, offlineGraceMs)),
          needsRuleConfirm: im.status === "active" && imAcceptedVer < currentRuleVersion,
        };
      });
    }

    const effectivePlanTier = await this.resolveEffectivePlanTier(settings, gid, peerMembers);

    const joinStage = member.role === "owner" ? "active" : normalizeJoinStage(member.join_stage || "active");
    const joinProbe = parseJsonObjectSafe(member.join_probe_json || "{}");
    const temporaryPricing = isOwnerLike ? null :
      viewTemporaryPricing(member.temporary_pricing_json, settings._cycleWatermarks?.gemini, nowMs);
    const effectiveSelfCollectionStatus =
      joinStage === "pending_join"
        ? normalizeCollectionStatus(member.collection_status || "pending_join")
        : resolveEffectiveMemberStatus(member.devices_json || "{}", member.collection_status || "active", nowMs, offlineGraceMs);

    // 清理对外 pools 中的内部 reporterMemberId
    const publicPools = {
      gemini: {
        "5h": pools.gemini["5h"]
          ? { remainingPct: pools.gemini["5h"].remainingPct, resetAt: pools.gemini["5h"].resetAt, capturedAtMs: pools.gemini["5h"].capturedAtMs }
          : null,
        weekly: pools.gemini.weekly
          ? { remainingPct: pools.gemini.weekly.remainingPct, resetAt: pools.gemini.weekly.resetAt, capturedAtMs: pools.gemini.weekly.capturedAtMs }
          : null,
      },
      "3p": {
        "5h": pools["3p"]["5h"]
          ? { remainingPct: pools["3p"]["5h"].remainingPct, resetAt: pools["3p"]["5h"].resetAt, capturedAtMs: pools["3p"]["5h"].capturedAtMs }
          : null,
        weekly: pools["3p"].weekly
          ? { remainingPct: pools["3p"].weekly.remainingPct, resetAt: pools["3p"].weekly.resetAt, capturedAtMs: pools["3p"].weekly.capturedAtMs }
          : null,
      },
    };

    return {
      id: member.id,
      groupId: gid,
      name: member.name,
      role: member.role,
      status: member.status,
      joinStage,
      joinedAtMs: Number(member.joined_at_ms || 0),
      joinProbe,
      temporaryPricing,
      acceptedRuleVersion,
      needsRuleConfirm,
      balanceFen: Number(member.balance_fen || 0),
      lowBalanceFen: Number(member.low_balance_fen || 0),
      isLowBalance: isPrepaid && !isOwnerLike && Number(member.balance_fen || 0) <= Number(member.low_balance_fen || 0),
      isDepleted: isPrepaid && !isOwnerLike && Number(member.balance_fen || 0) <= 0,
      lastSeenAt: member.last_seen_at || null,
      integrity: summarizePluginIntegrity(formatDevicesList(member.devices_json, nowMs, offlineGraceMs)),
      accountLock: {
        isolationMode: settings.account_isolation_mode === "shared_owner_account" ? "shared_owner_account" : "per_member_lock",
        sharedAccountHash: normalizeAccountHash(settings.shared_account_hash || ""),
        boundAccountHash: normalizeAccountHash(member.bound_account_hash || ""),
        lockedByAdmin: Number(member.bound_account_locked_by_admin || 0) === 1,
        accountTier: normalizeAccountTier(member.account_tier || ""),
        collectionStatus: effectiveSelfCollectionStatus,
      },
      quotaSource,
      weekBuckets,
      weekSummary,
      recent5h: my5h,
      recentTransactions: recentTx,
      recentAllocations,
      recentRuleChanges,
      groupAlerts,
      ...(isOwnerSelfView ? { ownerAlerts: ownerAlerts || [] } : {}),
      peers,
      ...(isOwnerLike ? { inspectableMembers: inspectableMembers || [] } : {}),
      pools: publicPools,
      usageRules,
      pricing: {
        familyName: settings.family_name,
        ruleVersion: currentRuleVersion,
        ledgerMode: isPrepaid ? "prepaid" : "board_only",
        showPeerShares,
        pricingMode: settings.pricing_mode,
        geminiFenPerWeeklyPct: settings.gemini_fen_per_weekly_pct,
        thirdPartyPricingMode: normalizeThirdPartyPricingMode(settings.third_party_pricing_mode),
        thirdPartyFenPerWeeklyPct: settings.third_party_fen_per_weekly_pct,
        thirdPartyLinkedSubFenPerPct: settings.third_party_linked_sub_fen_per_pct,
        thirdPartyLinkedOverFenPerPct: settings.third_party_linked_over_fen_per_pct,
        poolReserveFloorPct: usageRules.poolReserveFloorPct,
        memberWeeklyCapPct: usageRules.memberWeeklyCapPct,
        applyCapToOwner: usageRules.applyCapToOwner,
        restrict3pForMembers: usageRules.restrict3pForMembers,
        ownerReclaimEnabled: usageRules.ownerReclaim.enabled,
        ownerReclaimHours: usageRules.ownerReclaim.hours,
        ownerReclaimThresholdPct: usageRules.ownerReclaim.thresholdPct,
        broadcastBlackholeToMembers: broadcastBlackhole,
        usageRuleNote: usageRules.usageRuleNote,
        usageRuleNoteHash: usageRules.usageRuleNoteHash,
        planTier: settings.plan_tier,
        effectivePlanTier,
        hasSeparateArgonPool: Boolean(settings.has_separate_argon_pool),
        quotaSnapshotAuthority: normalizeQuotaAuthority(settings.quota_snapshot_authority),
        summaryText: formatPricingRuleSummary(settings, { memberRole: member.role, temporaryPricing }),
        calibrationDryRun: !isPrepaid,
      },
    };
  }

  /**
   * 组长专属只读组员真实视角预览（v1.8.0）：
   * - 凭 ownerToken 鉴权：无效/已停用抛 401，非 owner 抛 403，跨组/不存在/已归档目标成员抛 404；
   * - 100% 复用 getMemberSelfView（allowPausedForInspect: true）构造与组员端完全同源的视图；
   * - 严格只读零写库：绝不修改 caller 或 target 的 last_seen_at、collection_status 或任何表数据。
   */
  async getOwnerInspectedMemberView(ownerToken, targetMemberId, nowMs = this.nowFn()) {
    const token = String(ownerToken || "").trim();
    if (!token) {
      throw new HttpError(401, "无效或已停用的成员凭证");
    }
    const caller = await this.db.first(
      "SELECT id, COALESCE(group_id, 'default') AS group_id, role, status FROM members WHERE member_token = ?",
      [token]
    );
    if (!caller || caller.status !== "active") {
      throw new HttpError(401, "无效或已停用的成员凭证");
    }
    if (!isOwnerLikeRole(caller.role)) {
      throw new HttpError(403, "仅家庭组组长或组长小号可切换预览组员视角");
    }

    const targetId = String(targetMemberId || "").trim();
    if (!targetId) {
      throw new HttpError(404, "未找到该本组成员");
    }
    const target = await this.db.first(
      `SELECT id, COALESCE(group_id, 'default') AS group_id, name, role, status,
              last_seen_at, COALESCE(last_client_version, '') AS last_client_version
         FROM members WHERE id = ?`,
      [targetId]
    );
    const callerGid = caller.group_id || DEFAULT_GROUP_ID;
    const targetGid = target?.group_id || DEFAULT_GROUP_ID;
    if (!target || targetGid !== callerGid || target.status === "archived") {
      throw new HttpError(404, "未找到该本组成员");
    }

    const settings = await this.getSettings(callerGid);
    const offlineGraceMs = Math.max(3, Number(settings.offline_grace_minutes) || 12) * 60 * 1000;
    const member = await this.getMemberSelfView(target.id, nowMs, {
      settings,
      allowPausedForInspect: true,
    });
    const seenMs = target.last_seen_at ? Date.parse(target.last_seen_at) : 0;
    const online = target.status === "active" && Boolean(seenMs && nowMs - seenMs <= offlineGraceMs);

    const diagnostics = {
      memberId: target.id,
      memberName: target.name,
      status: target.status,
      joinStage: member.joinStage,
      collectionStatus: member.accountLock.collectionStatus,
      lastClientVersion: String(target.last_client_version || "").trim(),
      lastSeenAt: target.last_seen_at || null,
      online,
      acceptedRuleVersion: member.acceptedRuleVersion,
      currentRuleVersion: member.pricing.ruleVersion,
      boundAccountHash: member.accountLock.boundAccountHash,
      lockedByAdmin: member.accountLock.lockedByAdmin,
      accountTier: member.accountLock.accountTier,
      isolationMode: member.accountLock.isolationMode,
      sharedAccountHash: member.accountLock.sharedAccountHash,
    };

    return { ok: true, member, diagnostics };
  }

  async getAdminDashboard(nowMs = this.nowFn(), groupId = DEFAULT_GROUP_ID) {
    const gid = normalizeGroupId(groupId);
    const groupRow = await this.assertGroupExists(gid);
    const settings = await this.getSettings(gid);
    const pools = await this.getLatestPoolSnapshots(gid);
    await this.evaluateTimeBasedGroupAlerts(nowMs, gid, { settings, pools });
    const weekBuckets = this.getActiveWeekBuckets(pools, nowMs);
    const offlineGraceMs = Math.max(3, Number(settings.offline_grace_minutes) || 12) * 60 * 1000;
    const currentRuleVersion = Math.max(1, Number(settings.rule_version) || 1);

    const rawMembers = await this.db.all(
      `SELECT * FROM members
        WHERE group_id = ?
        ORDER BY CASE WHEN status = 'archived' THEN 3 WHEN role = 'owner' THEN 0 WHEN role = 'co_owner' THEN 1 ELSE 2 END, created_at ASC`,
      [gid]
    );

    const allocRows = await this.db.all(
      `SELECT member_id, pool_key, attributed_pct AS total_pct, charge_fen AS total_charge_fen, weighted_units AS total_units
         FROM member_week_totals
        WHERE group_id = ?
          AND ((pool_key = 'gemini' AND week_bucket = ?)
            OR (pool_key = '3p' AND week_bucket = ?))`,
      [gid, weekBuckets.gemini, weekBuckets["3p"]]
    );

    const rawReportRows = await this.db.all(
      `SELECT member_id, pool_key, SUM(request_count) AS reqs, SUM(input_tokens) AS in_toks, SUM(output_tokens) AS out_toks
         FROM usage_slice_rollups
        WHERE group_id = ?
          AND pool_key IN ('gemini', '3p')
          AND slice_start_ms >= ?
        GROUP BY +member_id, +pool_key`,
      [gid, nowMs - 7 * 24 * 3600 * 1000]
    );

    const recent5h = await this.computeRecent5hStats(nowMs, gid);

    const allocMap = new Map();
    for (const r of allocRows) {
      if (!allocMap.has(r.member_id)) {
        allocMap.set(r.member_id, { geminiPct: 0, geminiChargeFen: 0, thirdPartyPct: 0, thirdPartyChargeFen: 0 });
      }
      const item = allocMap.get(r.member_id);
      if (r.pool_key === "3p") {
        item.thirdPartyPct = Math.round(Number(r.total_pct || 0) * 100) / 100;
        item.thirdPartyChargeFen = Math.round(Number(r.total_charge_fen || 0));
      } else {
        item.geminiPct = Math.round(Number(r.total_pct || 0) * 100) / 100;
        item.geminiChargeFen = Math.round(Number(r.total_charge_fen || 0));
      }
    }

    const reqMap = new Map();
    for (const r of rawReportRows) {
      const cur = reqMap.get(r.member_id) || { requests7d: 0, tokens7d: 0 };
      cur.requests7d += Number(r.reqs || 0);
      cur.tokens7d += Number(r.in_toks || 0) + Number(r.out_toks || 0);
      reqMap.set(r.member_id, cur);
    }

    const p3AdminWindow = settings.restrict_3p_for_members
      ? await this.resolveEffective3pCheckStartMs(pools, nowMs, gid)
      : { effectiveStartMs: 0, restrictedMidCycle: false };
    const p3ReqAdminMap = settings.restrict_3p_for_members
      ? await this.computeCycle3pRequestMap(p3AdminWindow.effectiveStartMs, gid)
      : new Map();

    const usageRules = evaluateUsageRulesStatus({
      settings,
      pools,
      weekSummary: { geminiPct: 0, thirdPartyPct: 0 },
      role: "owner",
      nowMs,
    });
    const capPct = usageRules.memberWeeklyCapPct;
    const applyCapOwner = usageRules.applyCapToOwner;
    const restrict3pAdmin = Boolean(usageRules.restrict3pForMembers);
    const quotaSource = this.computeQuotaSource(settings, pools, nowMs, rawMembers);

    const isLinked3pAdmin = this.isLinked3pBillingActive(settings);
    const linkedGemAdminMap = new Map();
    const linkedSubFenAdmin = nonNegIntOrDefault(
      settings.third_party_linked_sub_fen_per_pct,
      DEFAULT_SETTINGS.third_party_linked_sub_fen_per_pct
    );
    const linkedOverFenAdmin = nonNegIntOrDefault(
      settings.third_party_linked_over_fen_per_pct,
      DEFAULT_SETTINGS.third_party_linked_over_fen_per_pct
    );
    if (isLinked3pAdmin) {
      const win3pAdmin = await this.resolve3pCycleWindow(gid, settings, pools, nowMs);
      const gemFloorIso = new Date(win3pAdmin.p3CycleStartMs).toISOString();
      const linkedGemRows = await this.db.all(
        `SELECT member_id, COALESCE(SUM(attributed_pct), 0) AS total_pct
           FROM slice_allocations
          WHERE group_id = ?
            AND pool_key = 'gemini'
            AND slice_start_ms >= ?
            AND created_at >= ?
            AND COALESCE(pricing_note, '') NOT LIKE '%待确认新规则%'
          GROUP BY member_id`,
        [gid, win3pAdmin.p3SliceStartMs, gemFloorIso]
      );
      for (const r of linkedGemRows) {
        linkedGemAdminMap.set(r.member_id, Math.max(0, Number(r.total_pct || 0)));
      }
    }

    const ownerLikeActiveRows = rawMembers.filter((m) => m.status !== "archived" && isOwnerLikeRole(m.role));
    let ownerFamilyGemPct = 0;
    let ownerFamily3pPct = 0;
    for (const om of ownerLikeActiveRows) {
      const ow = allocMap.get(om.id);
      if (ow) {
        ownerFamilyGemPct += ow.geminiPct || 0;
        ownerFamily3pPct += ow.thirdPartyPct || 0;
      }
    }
    ownerFamilyGemPct = Math.round(ownerFamilyGemPct * 100) / 100;
    ownerFamily3pPct = Math.round(ownerFamily3pPct * 100) / 100;
    const hasCoOwners = ownerLikeActiveRows.length > 1;

    const members = rawMembers.map((m) => {
      const lastSeenMs = m.last_seen_at ? Date.parse(m.last_seen_at) : 0;
      const online = m.status === "active" && Boolean(lastSeenMs && nowMs - lastSeenMs <= offlineGraceMs);
      const rawWeek = allocMap.get(m.id) || { geminiPct: 0, geminiChargeFen: 0, thirdPartyPct: 0, thirdPartyChargeFen: 0 };
      let linked3p = null;
      if (isLinked3pAdmin) {
        const linkedGeminiPct = linkedGemAdminMap.get(m.id) || 0;
        const breakdown = computeLinked3pTargetCharge({
          cum3pPct: rawWeek.thirdPartyPct,
          linkedGeminiPct,
          subFenPerPct: linkedSubFenAdmin,
          overFenPerPct: linkedOverFenAdmin,
        });
        linked3p = {
          enabled: true,
          linkedGeminiPct: Math.round(linkedGeminiPct * 100) / 100,
          subsidizedPct: Math.round(breakdown.subPct * 100) / 100,
          overPct: Math.round(breakdown.overPct * 100) / 100,
          subFenPerPct: linkedSubFenAdmin,
          overFenPerPct: linkedOverFenAdmin,
        };
      }
      const week = { ...rawWeek, linked3p };
      const r7 = reqMap.get(m.id) || { requests7d: 0, tokens7d: 0 };
      const h5 = recent5h.shareMap.get(m.id) || { geminiSharePct: 0, thirdPartySharePct: 0, requests5h: 0 };
      const acceptedVer = Math.max(1, Number(m.accepted_rule_version) || 1);
      const mIsOwnerLike = isOwnerLikeRole(m.role);
      const capApplies = m.status === "active" && capPct > 0 && (!mIsOwnerLike || applyCapOwner);
      const capCheckGem = mIsOwnerLike && hasCoOwners ? ownerFamilyGemPct : week.geminiPct;
      const capCheck3p = mIsOwnerLike && hasCoOwners ? ownerFamily3pPct : week.thirdPartyPct;
      const capReached = capApplies && (capCheckGem >= capPct || capCheck3p >= capPct);
      const capApproaching =
        capApplies && !capReached && (capCheckGem >= capPct * 0.85 || capCheck3p >= capPct * 0.85);
      const mP3Reqs = p3ReqAdminMap.get(m.id) || 0;
      const poolViolated =
        restrict3pAdmin &&
        m.status === "active" &&
        !mIsOwnerLike &&
        (p3AdminWindow.restrictedMidCycle ? mP3Reqs > 0 : week.thirdPartyPct > 0 || mP3Reqs > 0);
      const devices = formatDevicesList(m.devices_json || "{}", nowMs, offlineGraceMs);
      const onlineDeviceCount = devices.filter((d) => d.online).length;
      const lastVer = String(m.last_client_version || "").trim();
      const isLegacyClient = Boolean(lastVer && !isVersionAtLeast(lastVer, 1, 6));
      const joinStage = m.role === "owner" ? "active" : normalizeJoinStage(m.join_stage || "active");
      const joinProbe = parseJsonObjectSafe(m.join_probe_json || "{}");
      const effColStatus =
        joinStage === "pending_join"
          ? normalizeCollectionStatus(m.collection_status || "pending_join")
          : resolveEffectiveMemberStatus(m.devices_json || "{}", m.collection_status || "active", nowMs, offlineGraceMs);

      return {
        id: m.id,
        groupId: gid,
        name: m.name,
        role: normalizeMemberRole(m.role),
        memberToken: m.member_token,
        balanceFen: Number(m.balance_fen || 0),
        lowBalanceFen: Number(m.low_balance_fen || 0),
        isLowBalance: m.status === "active" && !mIsOwnerLike && Number(m.balance_fen || 0) <= Number(m.low_balance_fen || 0),
        status: m.status,
        joinStage,
        joinedAtMs: Number(m.joined_at_ms || 0),
        joinProbe,
        temporaryPricing: mIsOwnerLike ? null :
          viewTemporaryPricing(m.temporary_pricing_json, settings._cycleWatermarks?.gemini, nowMs),
        acceptedRuleVersion: acceptedVer,
        needsRuleConfirm: m.status === "active" && !mIsOwnerLike && acceptedVer < currentRuleVersion,
        boundAccountHash: normalizeAccountHash(m.bound_account_hash || ""),
        boundAccountLockedByAdmin: Number(m.bound_account_locked_by_admin || 0) === 1,
        accountTier: normalizeAccountTier(m.account_tier || ""),
        collectionStatus: effColStatus,
        devices,
        integrity: summarizePluginIntegrity(devices),
        onlineDeviceCount,
        isLegacyClient,
        capReached,
        capApproaching,
        poolViolated,
        note: m.note || "",
        online,
        lastSeenAt: m.last_seen_at || null,
        lastClientVersion: lastVer,
        week,
        recent5h: h5,
        requests7d: r7.requests7d,
        tokens7d: r7.tokens7d,
        createdAt: m.created_at,
      };
    });

    const ownerMember = members.find((m) => m.role === "owner" && m.status === "active") || members[0] || null;
    const effectivePlanTier = await this.resolveEffectivePlanTier(settings, gid, rawMembers);

    const recentAllocations = await this.db.all(
      `SELECT a.*, m.name AS member_name
         FROM slice_allocations a
         LEFT JOIN members m ON m.id = a.member_id
        WHERE a.group_id = ?
        ORDER BY a.slice_start_ms DESC, a.created_at DESC
        LIMIT 40`,
      [gid]
    );

    const recentTransactions = await this.db.all(
      `SELECT t.*, m.name AS member_name
         FROM transactions t
         LEFT JOIN members m ON m.id = t.member_id
        WHERE t.group_id = ?
        ORDER BY t.created_at DESC
        LIMIT 30`,
      [gid]
    );

    const ruleChanges = await this.db.all(
      `SELECT id, rule_version, changed_fields_json, prev_summary, next_summary, note, created_at
         FROM rule_changes
        WHERE group_id = ?
        ORDER BY rule_version DESC
        LIMIT 15`,
      [gid]
    );

    const alerts = await this.db.all(
      `SELECT * FROM alerts
        WHERE group_id = ?
        ORDER BY acknowledged ASC, created_at DESC
        LIMIT 30`,
      [gid]
    );

    const totalTopupRow = await this.db.first(
      "SELECT SUM(amount_fen) AS total FROM transactions WHERE group_id = ? AND kind = 'topup'",
      [gid]
    );
    const activeMembers = members.filter((m) => m.status !== "archived");
    const totalWeekChargeFen = members.reduce(
      (s, m) => s + m.week.geminiChargeFen + m.week.thirdPartyChargeFen,
      0
    );
    const totalWeekGeminiPct =
      Math.round(members.reduce((s, m) => s + (m.week.geminiPct || 0), 0) * 100) / 100;
    const totalWeekThirdPartyPct =
      Math.round(members.reduce((s, m) => s + (m.week.thirdPartyPct || 0), 0) * 100) / 100;

    return {
      ok: true,
      serverTimeIso: new Date(nowMs).toISOString(),
      group: {
        id: groupRow.id,
        name: groupRow.name,
        sortOrder: Number(groupRow.sort_order || 0),
        status: groupRow.status || "active",
        createdAt: groupRow.created_at,
        updatedAt: groupRow.updated_at,
      },
      settings,
      usageRules,
      pools,
      quotaSource,
      weekBuckets,
      summary: {
        memberCount: activeMembers.length,
        archivedCount: members.length - activeMembers.length,
        onlineCount: activeMembers.filter((m) => m.online).length,
        pendingJoinCount: activeMembers.filter((m) => m.status === "active" && m.joinStage === "pending_join").length,
        pendingRuleConfirmCount: activeMembers.filter((m) => m.needsRuleConfirm).length,
        unackedAlertCount: alerts.filter((a) => !a.acknowledged).length,
        criticalAlertCount: alerts.filter((a) => !a.acknowledged && a.severity === "critical").length,
        totalTopupFen: Math.round(Number(totalTopupRow?.total || 0)),
        totalWeekChargeFen,
        totalWeekGeminiPct,
        totalWeekThirdPartyPct,
        effectivePlanTier,
        ownerBoundAccountHash: ownerMember?.boundAccountHash || "",
        ownerAccountTier: ownerMember?.accountTier || "",
        coOwnerCount: activeMembers.filter((m) => m.role === "co_owner").length,
        ownerFamilyWeek: {
          geminiPct: ownerFamilyGemPct,
          thirdPartyPct: ownerFamily3pPct,
          accountCount: ownerLikeActiveRows.length,
        },
      },
      members,
      recentAllocations,
      recentTransactions,
      ruleChanges,
      alerts,
    };
  }

  async acknowledgeAlert(alertId, expectedGroupId = null) {
    if (expectedGroupId) {
      await this.db.run("UPDATE alerts SET acknowledged = 1 WHERE id = ? AND group_id = ?", [
        alertId,
        normalizeGroupId(expectedGroupId),
      ]);
    } else {
      await this.db.run("UPDATE alerts SET acknowledged = 1 WHERE id = ?", [alertId]);
    }
    return { ok: true, id: alertId };
  }

  /**
   * 组长凭证一键标记本组告警为已读（v1.9.0）：
   * 严格校验 caller.role === 'owner' && caller.status === 'active'，严禁跨组操作。
   */
  async acknowledgeAlertByOwnerToken(ownerToken, alertId) {
    const token = String(ownerToken || "").trim();
    if (!token) {
      throw new HttpError(401, "无效或已停用的成员凭证");
    }
    const caller = await this.db.first(
      "SELECT id, COALESCE(group_id, 'default') AS group_id, role, status FROM members WHERE member_token = ?",
      [token]
    );
    if (!caller || caller.status !== "active") {
      throw new HttpError(401, "无效或已停用的成员凭证");
    }
    if (!isOwnerLikeRole(caller.role)) {
      throw new HttpError(403, "仅家庭组组长或组长小号可标记告警为已读");
    }
    const cleanAlertId = String(alertId || "").trim();
    if (!cleanAlertId) {
      throw new HttpError(400, "缺少告警 ID");
    }
    const gid = caller.group_id || DEFAULT_GROUP_ID;
    const existing = await this.db.first(
      "SELECT id FROM alerts WHERE id = ? AND group_id = ?",
      [cleanAlertId, gid]
    );
    if (!existing) {
      throw new HttpError(404, "未找到该本组告警记录");
    }
    const updRes = await this.db.run(
      `UPDATE alerts
          SET acknowledged = 1
        WHERE id = ?
          AND group_id = ?
          AND EXISTS (
            SELECT 1 FROM members m
             WHERE m.member_token = ?
               AND COALESCE(m.group_id, 'default') = alerts.group_id
               AND m.role IN ('owner', 'co_owner')
               AND m.status = 'active'
          )`,
      [cleanAlertId, gid, token]
    );
    const changed = Number(updRes?.changes ?? updRes?.meta?.changes ?? 1);
    if (changed === 0) {
      const stillOwner = await this.db.first(
        "SELECT id FROM members WHERE member_token = ? AND role IN ('owner', 'co_owner') AND status = 'active'",
        [token]
      );
      if (!stillOwner) {
        throw new HttpError(403, "仅活跃家庭组组长或组长小号可标记告警为已读");
      }
    }
    return { ok: true, id: cleanAlertId, groupId: gid };
  }

  async getUnnotifiedAlerts(nowMs = this.nowFn()) {
    await this.evaluateTimeBasedGroupAlerts(nowMs, null);
    return await this.db.all(
      `SELECT a.*, COALESCE(g.name, '家庭组共享额度看板') AS family_name
         FROM alerts a
         LEFT JOIN groups g ON g.id = a.group_id
        WHERE a.qq_notified = 0
          AND a.acknowledged = 0
          AND a.severity IN ('warning', 'critical')
          AND COALESCE(g.status, 'active') = 'active'
        ORDER BY a.created_at ASC
        LIMIT 20`
    );
  }

  async markAlertsQqNotified(ids = []) {
    for (const id of ids) {
      await this.db.run("UPDATE alerts SET qq_notified = 1 WHERE id = ?", [id]);
    }
  }
}
