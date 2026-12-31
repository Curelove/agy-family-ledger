/**
 * Cloudflare Workers 云端记账中转 (v1.11.0 · 组长小号/代理组长 · 付费组 Free 降档防污染自愈 · 多家庭组 · 规则模板库 · 联动分段计费 · 免费层 0 元运行)
 *
 * 环境变量：
 * - env.DB           : Cloudflare D1 数据库绑定
 * - env.ADMIN_SECRET : 管理员访问密钥（由 `wrangler secret put ADMIN_SECRET` 注入）
 */
import { HttpError, LedgerStore, wrapD1Adapter } from "../shared/ledger-store.mjs";

import { getMemberRecharge, getAdminRecharge, createRecharge, getAlipayRecharge, saveAlipayQrCode } from "../shared/recharge.mjs";
import { getAlipayMerchant, precreateAlipay, handleAlipayNotify } from "./alipay.mjs";
import { qrRows } from "./qr.mjs";

async function attachRechargeState(member, resolver) {
  if (member?.role === "member" && member.status === "active" && member.joinStage === "active" &&
      member.pricing?.ledgerMode === "prepaid" && member.accountLock?.collectionStatus === "active" &&
      (member.accountLock.boundAccountHash || member.accountLock.sharedAccountHash) && await resolver(member.groupId)) {
    member.onlineRecharge = true;
  }
}

const WORKER_VERSION = "1.11.0";
const MAX_BODY_BYTES = 512 * 1024;

// 与 shared/schema.sql 保持 1:1 对齐，消除外键与列定义漂移
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rule_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', rules_json TEXT NOT NULL, is_builtin INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS group_settings (group_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (group_id, key));
CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', member_token TEXT NOT NULL UNIQUE, balance_fen INTEGER NOT NULL DEFAULT 0, low_balance_fen INTEGER NOT NULL DEFAULT 200, status TEXT NOT NULL DEFAULT 'active', join_stage TEXT NOT NULL DEFAULT 'active', joined_at_ms INTEGER NOT NULL DEFAULT 0, temporary_pricing_json TEXT NOT NULL DEFAULT '', join_probe_json TEXT NOT NULL DEFAULT '{}', accepted_rule_version INTEGER NOT NULL DEFAULT 1, bound_account_hash TEXT NOT NULL DEFAULT '', bound_account_locked_by_admin INTEGER NOT NULL DEFAULT 0, account_tier TEXT NOT NULL DEFAULT '', collection_status TEXT NOT NULL DEFAULT 'active', devices_json TEXT NOT NULL DEFAULT '{}', note TEXT NOT NULL DEFAULT '', last_seen_at TEXT, last_client_version TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_members_group ON members (group_id, status, created_at);
CREATE TABLE IF NOT EXISTS usage_reports (id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', member_id TEXT NOT NULL, slice_start_ms INTEGER NOT NULL, event_ts_ms INTEGER NOT NULL DEFAULT 0, pool_key TEXT NOT NULL, model_name TEXT NOT NULL DEFAULT '', request_count INTEGER NOT NULL DEFAULT 0, uncached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, weighted_units REAL NOT NULL DEFAULT 0, settled_snapshot_id INTEGER DEFAULT NULL, reported_at TEXT NOT NULL, FOREIGN KEY (member_id) REFERENCES members(id));
CREATE INDEX IF NOT EXISTS idx_usage_reports_slice_pool ON usage_reports (slice_start_ms, pool_key);
CREATE INDEX IF NOT EXISTS idx_usage_reports_member ON usage_reports (member_id, slice_start_ms);
CREATE INDEX IF NOT EXISTS idx_usage_reports_group_unsettled ON usage_reports (group_id, pool_key, settled_snapshot_id, slice_start_ms);
CREATE INDEX IF NOT EXISTS idx_usage_reports_group_slice_pool ON usage_reports (group_id, slice_start_ms, pool_key);
CREATE TABLE IF NOT EXISTS usage_slice_rollups (group_id TEXT NOT NULL DEFAULT 'default', pool_key TEXT NOT NULL, slice_start_ms INTEGER NOT NULL, member_id TEXT NOT NULL, request_count INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, weighted_units REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (group_id, pool_key, slice_start_ms, member_id));
CREATE TABLE IF NOT EXISTS member_week_totals (group_id TEXT NOT NULL DEFAULT 'default', pool_key TEXT NOT NULL, week_bucket TEXT NOT NULL, member_id TEXT NOT NULL, attributed_pct REAL NOT NULL DEFAULT 0, charge_fen INTEGER NOT NULL DEFAULT 0, weighted_units REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (group_id, pool_key, week_bucket, member_id));
CREATE TABLE IF NOT EXISTS pool_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL DEFAULT 'default', pool_key TEXT NOT NULL, window_key TEXT NOT NULL, remaining_pct REAL NOT NULL, reset_at TEXT, reporter_member_id TEXT NOT NULL, captured_at_ms INTEGER NOT NULL, account_hash TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_pool_snapshots_lookup ON pool_snapshots (pool_key, window_key, captured_at_ms);
CREATE INDEX IF NOT EXISTS idx_pool_snapshots_group_lookup ON pool_snapshots (group_id, pool_key, window_key, captured_at_ms);
CREATE TABLE IF NOT EXISTS slice_allocations (id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', pool_key TEXT NOT NULL, slice_start_ms INTEGER NOT NULL, week_bucket TEXT NOT NULL, member_id TEXT NOT NULL, pool_drop_pct REAL NOT NULL, member_share_ratio REAL NOT NULL, attributed_pct REAL NOT NULL, weighted_units REAL NOT NULL, unit_price_fen_per_pct INTEGER NOT NULL, charge_fen INTEGER NOT NULL DEFAULT 0, pricing_note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, FOREIGN KEY (member_id) REFERENCES members(id));
CREATE INDEX IF NOT EXISTS idx_slice_alloc_member_week ON slice_allocations (member_id, week_bucket);
CREATE INDEX IF NOT EXISTS idx_slice_alloc_pool_week ON slice_allocations (pool_key, week_bucket, member_id);
CREATE INDEX IF NOT EXISTS idx_slice_alloc_member_created ON slice_allocations (member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_slice_alloc_time ON slice_allocations (slice_start_ms);
CREATE INDEX IF NOT EXISTS idx_slice_alloc_group_pool_week ON slice_allocations (group_id, pool_key, week_bucket, member_id);
CREATE INDEX IF NOT EXISTS idx_slice_alloc_group_time ON slice_allocations (group_id, slice_start_ms);
CREATE INDEX IF NOT EXISTS idx_slice_alloc_group_member_pool_slice ON slice_allocations (group_id, member_id, pool_key, slice_start_ms);
CREATE TABLE IF NOT EXISTS transactions (id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', member_id TEXT NOT NULL, kind TEXT NOT NULL, amount_fen INTEGER NOT NULL, balance_after_fen INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, FOREIGN KEY (member_id) REFERENCES members(id));
CREATE INDEX IF NOT EXISTS idx_transactions_member ON transactions (member_id, created_at);
CREATE INDEX IF NOT EXISTS idx_transactions_group_created ON transactions (group_id, created_at DESC);
CREATE TABLE IF NOT EXISTS rule_changes (id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', rule_version INTEGER NOT NULL, changed_fields_json TEXT NOT NULL, prev_summary TEXT NOT NULL, next_summary TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_rule_changes_version ON rule_changes (rule_version DESC);
CREATE INDEX IF NOT EXISTS idx_rule_changes_group_ver ON rule_changes (group_id, rule_version DESC);
CREATE TABLE IF NOT EXISTS alerts (id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', kind TEXT NOT NULL, severity TEXT NOT NULL, pool_key TEXT NOT NULL DEFAULT '', member_id TEXT NOT NULL DEFAULT '', missing_pct REAL NOT NULL DEFAULT 0, title TEXT NOT NULL, detail TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0, qq_notified INTEGER NOT NULL DEFAULT 0, cycle_key TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_alerts_ack ON alerts (acknowledged, created_at);
CREATE INDEX IF NOT EXISTS idx_alerts_dedup ON alerts (kind, pool_key, member_id, created_at);
CREATE INDEX IF NOT EXISTS idx_alerts_qq ON alerts (qq_notified, created_at);
CREATE INDEX IF NOT EXISTS idx_alerts_group_ack ON alerts (group_id, acknowledged, created_at);
CREATE INDEX IF NOT EXISTS idx_alerts_group_dedup ON alerts (group_id, kind, pool_key, member_id, created_at);
CREATE INDEX IF NOT EXISTS idx_alerts_group_cycle ON alerts (group_id, kind, pool_key, member_id, cycle_key);
`;

let schemaBootstrapped = false;
let schemaBootstrapPromise = null;

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Admin-Secret,X-Member-Token,X-Group-Id",
    },
  });
}

function constantTimeEq(a = "", b = "") {
  const sa = String(a);
  const sb = String(b);
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

function checkAdmin(req, env) {
  const expected = String(env?.ADMIN_SECRET || "").trim();
  if (!expected) return { ok: false, reason: "服务端尚未配置 ADMIN_SECRET 密钥" };
  const provided =
    req.headers.get("X-Admin-Secret") ||
    (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!constantTimeEq(provided, expected)) {
    return { ok: false, reason: "管理员密钥校验失败" };
  }
  return { ok: true };
}

function extractMemberTokenHeader(request) {
  return String(
    request.headers.get("X-Member-Token") ||
      (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "") ||
      ""
  ).trim();
}

function extractGroupId(request, url) {
  return String(url.searchParams.get("groupId") || request.headers.get("X-Group-Id") || "default").trim() || "default";
}

async function readJsonBodyBounded(request, maxBytes = MAX_BODY_BYTES) {
  const cl = Number(request.headers.get("content-length"));
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new HttpError(413, `请求体超过 ${Math.round(maxBytes / 1024)} KB 上限`);
  }
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw new HttpError(413, `请求体超过 ${Math.round(maxBytes / 1024)} KB 上限`);
      }
      chunks.push(value);
    }
  }
  if (total === 0) return {};
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  const text = new TextDecoder("utf-8").decode(merged).trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON");
  }
}

function safeDecodeUriSegment(raw) {
  try {
    return { ok: true, value: decodeURIComponent(raw) };
  } catch {
    return { ok: false, value: "" };
  }
}

function matchRoute(pathname, method) {
  if (pathname === "/api/member/recharge" && (method === "GET" || method === "POST")) return { kind: "member_recharge" };
  if (pathname === "/api/admin/recharge" && method === "GET") return { kind: "admin_recharge" };
  if (pathname === "/api/member/heartbeat" && method === "POST") return { kind: "member_heartbeat" };
  if (pathname === "/api/member/confirm-rules" && method === "POST") return { kind: "member_confirm_rules" };
  if (pathname === "/api/member/me" && method === "GET") return { kind: "member_me" };
  if (pathname === "/api/member/owner-inspect" && method === "GET") return { kind: "member_owner_inspect" };
  if (pathname === "/api/member/ack-alert" && method === "POST") return { kind: "member_ack_alert" };

  if (pathname === "/api/admin/templates" && method === "GET") return { kind: "admin_templates_list" };
  if (pathname === "/api/admin/templates" && method === "POST") return { kind: "admin_templates_create" };
  const tplMatch = pathname.match(/^\/api\/admin\/templates\/([^/]+)$/);
  if (tplMatch && (method === "PATCH" || method === "DELETE")) {
    const dec = safeDecodeUriSegment(tplMatch[1]);
    if (!dec.ok) return { kind: "bad_uri" };
    return { kind: method === "PATCH" ? "admin_template_update" : "admin_template_delete", param: dec.value };
  }

  if (pathname === "/api/admin/groups" && method === "GET") return { kind: "admin_groups_list" };
  if (pathname === "/api/admin/groups" && method === "POST") return { kind: "admin_groups_create" };
  const groupMatch = pathname.match(/^\/api\/admin\/groups\/([^/]+)$/);
  if (groupMatch && method === "PATCH") {
    const dec = safeDecodeUriSegment(groupMatch[1]);
    if (!dec.ok) return { kind: "bad_uri" };
    return { kind: "admin_group_update", param: dec.value };
  }
  if (pathname === "/api/admin/dashboard" && method === "GET") return { kind: "admin_dashboard" };
  if (pathname === "/api/admin/members" && method === "POST") return { kind: "admin_members_create" };
  const memberMatch = pathname.match(/^\/api\/admin\/members\/([^/]+)$/);
  if (memberMatch && (method === "PATCH" || method === "DELETE")) {
    const dec = safeDecodeUriSegment(memberMatch[1]);
    if (!dec.ok) return { kind: "bad_uri" };
    return { kind: method === "PATCH" ? "admin_member_update" : "admin_member_delete", param: dec.value };
  }
  const txMatch = pathname.match(/^\/api\/admin\/members\/([^/]+)\/transactions$/);
  if (txMatch && method === "POST") {
    const dec = safeDecodeUriSegment(txMatch[1]);
    if (!dec.ok) return { kind: "bad_uri" };
    return { kind: "admin_member_tx", param: dec.value };
  }
  if (pathname === "/api/admin/settings" && method === "PATCH") return { kind: "admin_settings_update" };
  const ackMatch = pathname.match(/^\/api\/admin\/alerts\/([^/]+)\/ack$/);
  if (ackMatch && method === "POST") {
    const dec = safeDecodeUriSegment(ackMatch[1]);
    if (!dec.ok) return { kind: "bad_uri" };
    return { kind: "admin_alert_ack", param: dec.value };
  }
  if (pathname === "/api/admin/alerts/unnotified" && method === "GET") return { kind: "admin_alerts_unnotified" };
  if (pathname === "/api/admin/alerts/mark-notified" && method === "POST") return { kind: "admin_alerts_mark" };
  return null;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Admin-Secret,X-Member-Token,X-Group-Id",
        },
      });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (pathname === "/api/health" || pathname === "/") {
      return jsonResp({
        ok: true,
        service: "agy-family-ledger-worker",
        version: WORKER_VERSION,
        hasDb: Boolean(env?.DB),
        hasAdminSecret: Boolean(env?.ADMIN_SECRET),
      });
    }

    if (pathname === "/api/alipay/notify" && request.method === "POST" && env?.DB) {
      // 通知只认已有订单，在收到付款时不执行数据库初始化。
      return handleAlipayNotify(request, env, new LedgerStore(wrapD1Adapter(env.DB)));
    }

    // 1. 先匹配已知路由：未命中直接 404，非法 URL 编码直接 400，绝不触发冷启动 ensureSchema 或读体
    const route = matchRoute(pathname, request.method);
    if (!route) {
      return jsonResp({ ok: false, error: "未找到对应接口" }, 404);
    }
    if (route.kind === "bad_uri") {
      return jsonResp({ ok: false, error: "请求路径包含非法 URL 编码" }, 400);
    }

    if (!env?.DB) {
      return jsonResp({ ok: false, error: "尚未绑定 Cloudflare D1 数据库 (DB)" }, 500);
    }

    // 2. 在解析任何 JSON Body 与执行迁移前，先校验对应凭证头非空/有效
    const isAdminRoute = route.kind.startsWith("admin_");
    let memberToken = "";
    if (isAdminRoute) {
      const auth = checkAdmin(request, env);
      if (!auth.ok) return jsonResp({ ok: false, error: auth.reason }, 401);
    } else {
      memberToken = extractMemberTokenHeader(request);
      if (!memberToken) {
        return jsonResp({ ok: false, error: "请通过请求头提供成员凭证" }, 401);
      }
    }

    const store = new LedgerStore(wrapD1Adapter(env.DB));

    try {
      if (!schemaBootstrapped) {
        if (!schemaBootstrapPromise) {
          schemaBootstrapPromise = store
            .ensureSchema(SCHEMA_SQL)
            .then(() => {
              schemaBootstrapped = true;
            })
            .catch((err) => {
              schemaBootstrapPromise = null;
              throw err;
            });
        }
        await schemaBootstrapPromise;
      }

      // ========== 成员端 API（持专属 X-Member-Token 自动路由所属家庭组，URL 零变更） ==========
      const resolver = gid => getAlipayMerchant(env, gid);
      if (route.kind === "member_recharge") {
        if (request.method === "GET") return jsonResp(await getMemberRecharge(store, memberToken, resolver));
        const body = await readJsonBodyBounded(request, 1024);
        const out = await createRecharge(store, memberToken, {amountFen:body.amountFen}, resolver);
        const order = await getAlipayRecharge(store, out.order.orderId);
        const { qrCode } = await precreateAlipay(env, order);
        const saved = await saveAlipayQrCode(store, order.orderId, qrCode);
        return jsonResp({ ...out, qrRows: qrRows(saved) });
      }
      if (route.kind === "member_heartbeat") {
        const body = await readJsonBodyBounded(request);
        const { nowMs: _ignoredNowMs, ...safeBody } = body;
        const res = await store.ingestHeartbeat(memberToken, safeBody);
        await attachRechargeState(res?.member, resolver);
        return jsonResp(res);
      }

      if (route.kind === "member_confirm_rules") {
        const body = await readJsonBodyBounded(request);
        const res = await store.confirmMemberRules(memberToken, body?.ruleVersion ?? null);
        return jsonResp(res);
      }

      if (route.kind === "member_me") {
        const row = await store.db.first("SELECT id FROM members WHERE member_token = ?", [memberToken]);
        if (!row) return jsonResp({ ok: false, error: "无效的成员凭证" }, 401);
        const member = await store.getMemberSelfView(row.id);
        await attachRechargeState(member, resolver);
        return jsonResp({ ok: true, member });
      }

      if (route.kind === "member_owner_inspect") {
        const targetMemberId = String(url.searchParams.get("memberId") || "").trim();
        const out = await store.getOwnerInspectedMemberView(memberToken, targetMemberId);
        return jsonResp(out);
      }

      if (route.kind === "member_ack_alert") {
        const body = await readJsonBodyBounded(request);
        const out = await store.acknowledgeAlertByOwnerToken(memberToken, body?.alertId || "");
        const row = await store.db.first("SELECT id FROM members WHERE member_token = ?", [memberToken]);
        const member = row ? await store.getMemberSelfView(row.id) : null;
        return jsonResp({ ...out, member });
      }

      // ========== 管理员多组与模板 API（已通过 ADMIN_SECRET 鉴权） ==========
      const groupId = extractGroupId(request, url);

      if (route.kind === "admin_templates_list") {
        return jsonResp({ ok: true, templates: await store.listTemplates() });
      }
      if (route.kind === "admin_templates_create") {
        const body = await readJsonBodyBounded(request);
        const template = await store.createTemplate(body);
        return jsonResp({ ok: true, template });
      }
      if (route.kind === "admin_template_update") {
        const body = await readJsonBodyBounded(request);
        const template = await store.updateTemplate(route.param, body);
        return jsonResp({ ok: true, template });
      }
      if (route.kind === "admin_template_delete") {
        return jsonResp(await store.deleteTemplate(route.param));
      }

      if (route.kind === "admin_groups_list") {
        return jsonResp({ ok: true, groups: await store.listGroups() });
      }
      if (route.kind === "admin_groups_create") {
        const body = await readJsonBodyBounded(request);
        return jsonResp(await store.createGroup(body));
      }
      if (route.kind === "admin_group_update") {
        const body = await readJsonBodyBounded(request);
        const group = await store.updateGroup(route.param, body);
        return jsonResp({ ok: true, group });
      }
      if (route.kind === "admin_recharge") return jsonResp(await getAdminRecharge(store, groupId, resolver));
      if (route.kind === "admin_dashboard") {
        return jsonResp(await store.getAdminDashboard(undefined, groupId));
      }
      if (route.kind === "admin_members_create") {
        const body = await readJsonBodyBounded(request);
        const m = await store.createMember({ ...body, groupId: body?.groupId || groupId });
        return jsonResp({ ok: true, member: m });
      }
      if (route.kind === "admin_member_update") {
        const body = await readJsonBodyBounded(request);
        const m = await store.updateMember(route.param, body, groupId);
        return jsonResp({ ok: true, member: m });
      }
      if (route.kind === "admin_member_delete") {
        return jsonResp(await store.deleteMember(route.param, groupId));
      }
      if (route.kind === "admin_member_tx") {
        const body = await readJsonBodyBounded(request);
        return jsonResp(await store.recordTransaction(route.param, body, groupId));
      }
      if (route.kind === "admin_settings_update") {
        const body = await readJsonBodyBounded(request);
        return jsonResp({ ok: true, settings: await store.updateSettings(body, groupId) });
      }
      if (route.kind === "admin_alert_ack") {
        return jsonResp(await store.acknowledgeAlert(route.param, groupId));
      }
      if (route.kind === "admin_alerts_unnotified") {
        return jsonResp({ ok: true, alerts: await store.getUnnotifiedAlerts() });
      }
      if (route.kind === "admin_alerts_mark") {
        const body = await readJsonBodyBounded(request);
        await store.markAlertsQqNotified(Array.isArray(body.ids) ? body.ids : []);
        return jsonResp({ ok: true });
      }

      return jsonResp({ ok: false, error: "未找到对应接口" }, 404);
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 400;
      return jsonResp({ ok: false, error: String(err?.message || err) }, status);
    }
  },
};
