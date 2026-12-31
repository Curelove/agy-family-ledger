/**
 * Antigravity 家庭组共享额度看板 · 本地管理控制台后端 (v1.11.0)
 *
 * 特性：
 * - 支持 Cloudflare Workers 云端同步与本机 SQLite 离线存储切换（懒加载 node:sqlite，Node 20 可正常运行云端模式），原生支持多家庭组切换、建组、重命名、规则模板库与归档。
 * - 零私包分发：所有成员统一从 GitHub Releases 官方构建包或仓库源码安装插件，组长仅发送含初始约定（含联动分段单价与 24h 回收约定）与待入组标记的纯文本绑定码。
 * - 强制精确 Host 校验 + 全管理 API 读写 Session Token 鉴权 + Origin / Content-Type 校验 + 请求体 256 KB 限长，彻底防 DNS Rebinding 与 CSRF。
 * - 「同步全部组长档案到本机」先将既有已装插件完整备份至 backups/auto 与 backups/latest-current，再无损合并全部活跃家庭组组长凭证到 profiles[]；重命名家庭组时顺手无损同步本机插件档案名称。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { LedgerStore, wrapNodeSqliteAdapter } from "../shared/ledger-store.mjs";
import { formatPricingRuleSummary } from "../shared/billing-engine.mjs";
import { buildInviteCode, deriveProfileId, normalizeAccountHash } from "../member-plugin/sidecars/ledger/collector.mjs";
import { UpdateService } from "../member-plugin/sidecars/ledger/update-service.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(__dirname, "public");
const PUBLIC_REAL_DIR = fs.realpathSync(PUBLIC_DIR);
const ALLOWED_STATIC_FILES = new Set(["index.html", "styles.css", "app.js"]);
const DATA_DIR = process.env.FAMILY_LEDGER_DATA_DIR
  ? path.resolve(process.env.FAMILY_LEDGER_DATA_DIR)
  : path.join(__dirname, "data");
const MEMBER_PLUGIN_SRC = path.join(PROJECT_ROOT, "member-plugin");
const SCHEMA_PATH = path.join(PROJECT_ROOT, "shared", "schema.sql");
const CONFIG_FILE = path.join(DATA_DIR, "console_config.json");
const LOCAL_DB_FILE = path.join(DATA_DIR, "local_ledger.sqlite");
const GITHUB_REPO_URL = "https://github.com/Curelove/agy-family-ledger";
const SESSION_TOKEN = crypto.randomBytes(24).toString("hex");
const CONSOLE_VERSION = "1.11.0";
const MAX_CONSOLE_BODY_BYTES = 256 * 1024;

fs.mkdirSync(DATA_DIR, { recursive: true });

function nonNegIntOrDefault(val, defVal) {
  if (val === undefined || val === null || val === "") return defVal;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : defVal;
}

function validateCloudWorkerUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return { url: "", origin: "" };
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error("Cloudflare Worker 地址格式不正确");
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error("Cloudflare Worker 地址不得包含账号密码、查询参数或片段");
  }
  const host = u.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback)) {
    throw new Error("云端 Worker 地址仅允许 HTTPS（仅本地测试允许 http://127.0.0.1 或 localhost）");
  }
  return { url: `${u.origin}${u.pathname}`.replace(/\/+$/, ""), origin: u.origin };
}

function extractUrlOriginSafe(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    return new URL(s).origin;
  } catch {
    return "";
  }
}

function loadConsoleConfig() {
  const def = {
    mode: "local", // 'local' | 'cloud'
    cloudWorkerUrl: "",
    adminSecret: "",
    autoCheckUpdates: true,
    ignoredUpdateVersion: "",
  };
  try {
    if (!fs.existsSync(CONFIG_FILE)) return def;
    const raw = fs.readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "");
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    return {
      mode: parsed.mode === "cloud" ? "cloud" : "local",
      cloudWorkerUrl: String(parsed.cloudWorkerUrl || "").trim().replace(/\/+$/, ""),
      adminSecret: String(parsed.adminSecret || "").trim(),
      autoCheckUpdates: parsed.autoCheckUpdates !== false,
      ignoredUpdateVersion: String(parsed.ignoredUpdateVersion || "").trim().replace(/^v/i, ""),
    };
  } catch {
    return def;
  }
}

function saveConsoleConfig(patch = {}) {
  const cur = loadConsoleConfig();
  const nextMode = patch.mode === "cloud" || patch.mode === "local" ? patch.mode : cur.mode;
  let nextCloudUrl = cur.cloudWorkerUrl;
  let nextOrigin = extractUrlOriginSafe(cur.cloudWorkerUrl);
  const prevOrigin = extractUrlOriginSafe(cur.cloudWorkerUrl);

  if (patch.cloudWorkerUrl !== undefined) {
    const validated = validateCloudWorkerUrl(patch.cloudWorkerUrl);
    nextCloudUrl = validated.url;
    nextOrigin = validated.origin;
  }

  const providedSecret = patch.adminSecret !== undefined ? String(patch.adminSecret || "").trim() : "";
  const originChanged = Boolean(nextOrigin && prevOrigin && nextOrigin !== prevOrigin);
  if (originChanged && !providedSecret && cur.adminSecret) {
    throw new Error("更换云端 Worker 地址（Origin 变化）时，为防止旧密钥泄露给新目标，请重新输入对应的管理员密钥（ADMIN_SECRET）");
  }

  let nextSecret = cur.adminSecret;
  if (providedSecret) {
    nextSecret = providedSecret;
  } else if (originChanged || (patch.cloudWorkerUrl !== undefined && !nextCloudUrl)) {
    nextSecret = "";
  }

  const next = {
    mode: nextMode,
    cloudWorkerUrl: nextCloudUrl,
    adminSecret: nextSecret,
    autoCheckUpdates:
      patch.autoCheckUpdates !== undefined ? Boolean(patch.autoCheckUpdates) : cur.autoCheckUpdates !== false,
    ignoredUpdateVersion:
      patch.ignoredUpdateVersion !== undefined
        ? String(patch.ignoredUpdateVersion || "").trim().replace(/^v/i, "")
        : cur.ignoredUpdateVersion,
  };
  const tmpFile = `${CONFIG_FILE}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify(next, null, 2);
  try {
    fs.writeFileSync(tmpFile, payload, "utf8");
    fs.renameSync(tmpFile, CONFIG_FILE);
  } catch {
    try { fs.unlinkSync(tmpFile); } catch {}
    fs.writeFileSync(CONFIG_FILE, payload, "utf8");
  }
  return next;
}

const consoleUpdateService = new UpdateService({
  cachePath: path.join(DATA_DIR, "update_cache.json"),
  pluginRoot: MEMBER_PLUGIN_SRC,
  getIgnoredVersion: () => loadConsoleConfig().ignoredUpdateVersion || "",
});

function getHostPluginDir() {
  const override = String(process.env.FAMILY_LEDGER_HOST_PLUGIN_DIR || "").trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".gemini", "config", "plugins", "agy-family-ledger");
}

function getHostPluginConfigPath() {
  return path.join(getHostPluginDir(), "sidecars", "ledger", "config.json");
}

function readHostPluginProfiles(pluginCfgPath) {
  if (!fs.existsSync(pluginCfgPath) || fs.lstatSync(pluginCfgPath).isSymbolicLink()) {
    return { exists: false, parsed: null, profiles: [] };
  }
  const raw = fs.readFileSync(pluginCfgPath, "utf8").replace(/^\uFEFF/, "");
  const parsed = raw.trim() ? JSON.parse(raw) : {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { exists: true, parsed: null, profiles: [] };
  }
  const profiles = [];
  if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
    for (const p of parsed.profiles) {
      if (p && p.serverUrl && p.memberToken) profiles.push({ ...p });
    }
  } else if (parsed.serverUrl && parsed.memberToken) {
    profiles.push({
      profileId: deriveProfileId(parsed.serverUrl, parsed.memberToken),
      serverUrl: String(parsed.serverUrl).trim().replace(/\/+$/, ""),
      memberToken: String(parsed.memberToken).trim(),
      label: parsed.label || "",
      memberName: parsed.memberName || "",
      agreedRules: parsed.agreedRules || null,
      boundAccountHash: parsed.boundAccountHash || "",
      boundAccountMasked: parsed.boundAccountMasked || "",
      targetAccountHash: parsed.targetAccountHash || "",
      joinStageHint: parsed.joinStageHint || "",
      manualPaused: Boolean(parsed.manualPaused),
    });
  }
  return { exists: true, parsed, profiles };
}

function extractGroupOwnerAccounts(g) {
  if (!g || typeof g !== "object") return [];
  if (Array.isArray(g.ownerAccounts) && g.ownerAccounts.length > 0) {
    return g.ownerAccounts
      .filter((a) => a && a.memberToken && a.status !== "archived")
      .map((a) => ({
        id: String(a.id || ""),
        name: String(a.name || (a.role === "co_owner" ? "组长小号" : "组长")),
        role: a.role === "co_owner" ? "co_owner" : "owner",
        memberToken: String(a.memberToken || "").trim(),
        status: String(a.status || "active"),
        joinStage: a.role === "owner" ? "active" : String(a.joinStage || "active"),
        boundAccountHash: normalizeAccountHash(a.boundAccountHash || ""),
        boundAccountLockedByAdmin: Boolean(a.boundAccountLockedByAdmin),
      }));
  }
  const fallbackToken = String(g.ownerMemberToken || "").trim();
  if (!fallbackToken) return [];
  return [
    {
      id: String(g.ownerMemberId || ""),
      name: String(g.ownerName || "组长"),
      role: "owner",
      memberToken: fallbackToken,
      status: "active",
      joinStage: "active",
      boundAccountHash: normalizeAccountHash(g.ownerBoundAccountHash || ""),
      boundAccountLockedByAdmin: Boolean(g.ownerBoundAccountLockedByAdmin),
    },
  ];
}

function formatOwnerProfileLabel(groupName, acc) {
  const gName = String(groupName || "家庭组").trim() || "家庭组";
  if (acc?.role === "co_owner") {
    const mName = String(acc.name || "组长小号").trim() || "组长小号";
    return `${gName} · ${mName}`.slice(0, 60);
  }
  return gName.slice(0, 60);
}

function inspectOwnerLocalPluginTarget(cfg, serverPort, allGroups = null) {
  const expectedUrl =
    cfg.mode === "cloud" && cfg.cloudWorkerUrl
      ? cfg.cloudWorkerUrl.replace(/\/+$/, "")
      : `http://127.0.0.1:${serverPort}`;
  const pluginCfgPath = getHostPluginConfigPath();
  const baseHealth = {
    installed: false,
    currentServerUrl: "",
    expectedServerUrl: expectedUrl,
    needsSync: false,
    urlMismatch: false,
    profileCount: 0,
    missingGroups: [],
    staleArchivedGroups: [],
    mismatchedLockGroups: [],
    duplicateOwnerHashGroups: [],
    pausedOwnerGroups: [],
    reasons: [],
  };

  const groupsArr = Array.isArray(allGroups) ? allGroups : [];
  const activeGroups = groupsArr.filter((g) => g && g.status !== "archived" && extractGroupOwnerAccounts(g).length > 0);
  const archivedGroups = groupsArr.filter((g) => g && g.status === "archived" && extractGroupOwnerAccounts(g).length > 0);

  const activeOwnerItems = [];
  const staleOwnerItems = [];
  for (const g of activeGroups) {
    for (const acc of extractGroupOwnerAccounts(g)) {
      if (acc.status === "active") {
        activeOwnerItems.push({ group: g, acc, label: formatOwnerProfileLabel(g.name, acc) });
      } else {
        staleOwnerItems.push({ id: g.id, name: formatOwnerProfileLabel(g.name, acc), token: acc.memberToken });
      }
    }
  }
  for (const ag of archivedGroups) {
    for (const acc of extractGroupOwnerAccounts(ag)) {
      staleOwnerItems.push({ id: ag.id, name: formatOwnerProfileLabel(ag.name, acc), token: acc.memberToken });
    }
  }

  // 即使本机未安装插件，也检测云端多个活跃组长/组长小号档案是否撞了同一个账号指纹
  const hashToOwners = new Map();
  for (const item of activeOwnerItems) {
    const h = normalizeAccountHash(item.acc.boundAccountHash || "");
    if (!h) continue;
    const list = hashToOwners.get(h) || [];
    list.push({ id: item.group.id, memberId: item.acc.id, role: item.acc.role, name: item.label });
    hashToOwners.set(h, list);
  }
  for (const [hash, list] of hashToOwners.entries()) {
    if (list.length > 1) {
      baseHealth.duplicateOwnerHashGroups.push({ hash, groups: list });
    }
  }
  if (baseHealth.duplicateOwnerHashGroups.length > 0) {
    const conflictSummary = baseHealth.duplicateOwnerHashGroups
      .map((c) => c.groups.map((g) => `「${g.name}」`).join("与"))
      .join("；");
    baseHealth.reasons.push(`存在多个组长/小号档案绑定了同一账号指纹（${conflictSummary}），请先在对应成员行修正账号锁`);
  }

  try {
    const { exists, parsed, profiles } = readHostPluginProfiles(pluginCfgPath);
    if (!exists || !parsed) {
      return baseHealth;
    }
    const curUrl = String(parsed?.serverUrl || profiles[0]?.serverUrl || "").trim().replace(/\/+$/, "");
    const anyMatchesExpected =
      curUrl === expectedUrl ||
      profiles.some((p) => String(p?.serverUrl || "").trim().replace(/\/+$/, "") === expectedUrl);
    const urlMismatch = Boolean((curUrl || profiles.length > 0) && !anyMatchesExpected);

    const byToken = new Map();
    for (const p of profiles) {
      byToken.set(String(p.memberToken || "").trim(), p);
    }

    const missingGroups = [];
    const mismatchedLockGroups = [];
    const pausedOwnerGroups = [];
    for (const item of activeOwnerItems) {
      const localP = byToken.get(item.acc.memberToken);
      if (!localP) {
        missingGroups.push({ id: item.group.id, memberId: item.acc.id, role: item.acc.role, name: item.label });
        continue;
      }
      const localUrl = String(localP.serverUrl || "").trim().replace(/\/+$/, "");
      if (localUrl !== expectedUrl) {
        mismatchedLockGroups.push({ id: item.group.id, memberId: item.acc.id, role: item.acc.role, name: item.label, kind: "url" });
      } else {
        const srvHash = normalizeAccountHash(item.acc.boundAccountHash || "");
        const localHash = normalizeAccountHash(localP.targetAccountHash || localP.boundAccountHash || "");
        const srvLocked = Boolean(item.acc.boundAccountLockedByAdmin);
        const localTarget = normalizeAccountHash(localP.targetAccountHash || "");
        if ((srvHash && localHash && srvHash !== localHash) || (srvLocked && srvHash && localTarget !== srvHash)) {
          mismatchedLockGroups.push({ id: item.group.id, memberId: item.acc.id, role: item.acc.role, name: item.label, kind: "lock" });
        }
      }
      if (localP.manualPaused) {
        pausedOwnerGroups.push({ id: item.group.id, memberId: item.acc.id, role: item.acc.role, name: item.label });
      }
    }

    const staleArchivedGroups = [];
    for (const st of staleOwnerItems) {
      if (st.token && byToken.has(st.token)) {
        staleArchivedGroups.push({ id: st.id, name: st.name });
      }
    }

    const reasons = [...baseHealth.reasons];
    if (missingGroups.length > 0) {
      reasons.push(`本机侧边栏缺少 ${missingGroups.length} 个活跃组长档案：${missingGroups.map((x) => `「${x.name}」`).join("、")}`);
    }
    if (mismatchedLockGroups.length > 0) {
      reasons.push(`本机侧边栏的组长账号锁或服务地址与管理台不一致：${mismatchedLockGroups.map((x) => `「${x.name}」`).join("、")}`);
    }
    if (staleArchivedGroups.length > 0) {
      reasons.push(`本机侧边栏仍残留已归档或已暂停的自有组长档案：${staleArchivedGroups.map((x) => `「${x.name}」`).join("、")}`);
    }
    if (urlMismatch && missingGroups.length === 0 && mismatchedLockGroups.length === 0) {
      reasons.push(`本机侧边栏当前指向（${curUrl || "旧地址"}），与当前管理台存储位置不一致`);
    }
    if (pausedOwnerGroups.length > 0) {
      reasons.push(`本机侧边栏以下档案正处于「手动暂停」：${pausedOwnerGroups.map((x) => `「${x.name}」`).join("、")}`);
    }

    const needsSync = Boolean(
      urlMismatch ||
        missingGroups.length > 0 ||
        mismatchedLockGroups.length > 0 ||
        staleArchivedGroups.length > 0
    );

    return {
      installed: true,
      currentServerUrl: curUrl,
      expectedServerUrl: expectedUrl,
      needsSync,
      urlMismatch,
      profileCount: profiles.length > 0 ? profiles.length : curUrl ? 1 : 0,
      missingGroups,
      staleArchivedGroups,
      mismatchedLockGroups,
      duplicateOwnerHashGroups: baseHealth.duplicateOwnerHashGroups,
      pausedOwnerGroups,
      reasons,
    };
  } catch {
    return baseHealth;
  }
}

let _localStorePromise = null;
async function getLocalStore() {
  if (!_localStorePromise) {
    _localStorePromise = (async () => {
      let DatabaseSync;
      try {
        ({ DatabaseSync } = await import("node:sqlite"));
      } catch (err) {
        throw new Error(
          `当前 Node.js (${process.version}) 不支持内置 node:sqlite，无法使用本地离线模式（需 Node 22.5+）；你仍可在设置中切换为「Cloudflare 云端同步」模式。详情：${err?.message || err}`
        );
      }
      const sqliteDb = new DatabaseSync(LOCAL_DB_FILE);
      const store = new LedgerStore(wrapNodeSqliteAdapter(sqliteDb));
      await store.ensureSchema(fs.readFileSync(SCHEMA_PATH, "utf8"));
      return store;
    })().catch((err) => {
      _localStorePromise = null;
      throw err;
    });
  }
  return _localStorePromise;
}

async function proxyToCloud(cfg, apiPathWithSearch, method = "GET", body = null) {
  if (!cfg.cloudWorkerUrl || !cfg.adminSecret) {
    throw new Error("云端模式需先填写 Cloudflare Worker 地址和管理员密钥");
  }
  const { url: cleanBase } = validateCloudWorkerUrl(cfg.cloudWorkerUrl);
  const url = `${cleanBase}${apiPathWithSearch}`;
  const resp = await fetch(url, {
    method,
    redirect: "error",
    headers: {
      "User-Agent": `AgyFamilyLedger/${CONSOLE_VERSION}`,
      "Content-Type": "application/json",
      "X-Admin-Secret": cfg.adminSecret,
    },
    ...(body !== null && method !== "GET" ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const text = await resp.text();
  let data = null;
  try {
    data = text.trim() ? JSON.parse(text) : null;
  } catch {
    if (resp.ok) {
      throw new Error("云端接口返回了非 JSON 响应，请检查 Cloudflare Worker 地址是否正确");
    }
    throw new Error(`云端接口返回 HTTP ${resp.status}`);
  }
  if (!resp.ok || !data || typeof data !== "object" || data.ok === false) {
    throw new Error(data?.error || `云端接口返回 HTTP ${resp.status}`);
  }
  return data;
}

async function callBackend(apiPathWithSearch, method = "GET", body = null, cfgSnapshot = null) {
  const cfg = cfgSnapshot || loadConsoleConfig();
  if (cfg.mode === "cloud") {
    return await proxyToCloud(cfg, apiPathWithSearch, method, body);
  }
  const localStore = await getLocalStore();
  const u = new URL(apiPathWithSearch, "http://127.0.0.1");
  const apiPath = u.pathname;
  const groupId = String(u.searchParams.get("groupId") || "default").trim() || "default";

  if (apiPath === "/api/admin/templates" && method === "GET") {
    return { ok: true, templates: await localStore.listTemplates() };
  }
  if (apiPath === "/api/admin/templates" && method === "POST") {
    return { ok: true, template: await localStore.createTemplate(body || {}) };
  }
  const tplMatch = apiPath.match(/^\/api\/admin\/templates\/([^/]+)$/);
  if (tplMatch && method === "PATCH") {
    return { ok: true, template: await localStore.updateTemplate(decodeURIComponent(tplMatch[1]), body || {}) };
  }
  if (tplMatch && method === "DELETE") {
    return await localStore.deleteTemplate(decodeURIComponent(tplMatch[1]));
  }
  if (apiPath === "/api/admin/groups" && method === "GET") {
    return { ok: true, groups: await localStore.listGroups() };
  }
  if (apiPath === "/api/admin/groups" && method === "POST") {
    return await localStore.createGroup(body || {});
  }
  const gMatch = apiPath.match(/^\/api\/admin\/groups\/([^/]+)$/);
  if (gMatch && method === "PATCH") {
    return { ok: true, group: await localStore.updateGroup(decodeURIComponent(gMatch[1]), body || {}) };
  }
  if (apiPath === "/api/admin/dashboard" && method === "GET") {
    return await localStore.getAdminDashboard(undefined, groupId);
  }
  if (apiPath === "/api/admin/members" && method === "POST") {
    return { ok: true, member: await localStore.createMember({ ...(body || {}), groupId: body?.groupId || groupId }) };
  }
  const mMatch = apiPath.match(/^\/api\/admin\/members\/([^/]+)$/);
  if (mMatch && method === "PATCH") {
    return { ok: true, member: await localStore.updateMember(decodeURIComponent(mMatch[1]), body || {}, groupId) };
  }
  if (mMatch && method === "DELETE") {
    return await localStore.deleteMember(decodeURIComponent(mMatch[1]), groupId);
  }
  const txMatch = apiPath.match(/^\/api\/admin\/members\/([^/]+)\/transactions$/);
  if (txMatch && method === "POST") {
    return await localStore.recordTransaction(decodeURIComponent(txMatch[1]), body || {}, groupId);
  }
  if (apiPath === "/api/admin/settings" && method === "PATCH") {
    return { ok: true, settings: await localStore.updateSettings(body || {}, groupId) };
  }
  const ackMatch = apiPath.match(/^\/api\/admin\/alerts\/([^/]+)\/ack$/);
  if (ackMatch && method === "POST") {
    return await localStore.acknowledgeAlert(decodeURIComponent(ackMatch[1]), groupId);
  }
  if (apiPath === "/api/admin/alerts/unnotified" && method === "GET") {
    return { ok: true, alerts: await localStore.getUnnotifiedAlerts() };
  }
  if (apiPath === "/api/admin/alerts/mark-notified" && method === "POST") {
    await localStore.markAlertsQqNotified(Array.isArray(body?.ids) ? body.ids : []);
    return { ok: true };
  }
  throw new Error(`未知接口: ${method} ${apiPath}`);
}

/**
 * 将云端/本地所有活跃家庭组的组长档案权威合并同步到本机侧边栏插件 config.json：
 * - configOnly=true（自动联动模式）：仅在本机已安装插件且指向同一后端地址时静默原子更新 config.json（不覆盖源码，不因本机离线调试篡改云端插件）；
 * - configOnly=false（显式「同步全部组长档案到本机」）：完整备份旧插件目录 -> 同步最新插件源码 -> 写入权威 config.json -> 刷新 latest-current。
 *
 * 关键不变量：
 * 1. 以服务端权威 ownerBoundAccountHash / ownerBoundAccountLockedByAdmin 为准，修改或清除组长账号锁后本机旧锁/旧脱敏邮箱即时同步；
 * 2. 自动清理已归档自有家庭组与被重置的旧组长 Token，同时 100% 保留用户手动添加的外部第三方家庭组档案；
 * 3. 保留既有 proxyUrl、syncIntervalSec、autoCheckUpdates、agreedRules、followActiveAccount 等全部用户偏好。
 */
async function syncOwnerProfilesToHostPlugin({
  serverPort,
  cfgSnapshot = null,
  configOnly = false,
  replacedTokens = [],
  preferSelectGroupId = "",
  clearManualPaused = false,
} = {}) {
  if (configOnly && process.env.FAMILY_LEDGER_SKIP_HOST_PLUGIN_SYNC === "1") {
    return { ok: true, synced: false, reason: "skipped_by_env" };
  }

  const cfg = cfgSnapshot || loadConsoleConfig();
  const targetUrl =
    cfg.mode === "cloud" && cfg.cloudWorkerUrl
      ? cfg.cloudWorkerUrl.replace(/\/+$/, "")
      : `http://127.0.0.1:${serverPort}`;

  const dst = getHostPluginDir();
  const cfgFile = path.join(dst, "sidecars", "ledger", "config.json");

  if (configOnly) {
    if (!fs.existsSync(cfgFile)) return { ok: true, synced: false, reason: "plugin_not_installed" };
    try {
      if (fs.lstatSync(cfgFile).isSymbolicLink()) return { ok: true, synced: false, reason: "symlink_blocked" };
    } catch {
      return { ok: true, synced: false, reason: "stat_failed" };
    }
  }

  const groupsRes = await callBackend("/api/admin/groups", "GET", null, cfg);
  const allGroups = Array.isArray(groupsRes?.groups) ? groupsRes.groups : [];
  const activeGroups = allGroups.filter((g) => g.status !== "archived" && extractGroupOwnerAccounts(g).length > 0);
  const activeOwnerItems = [];
  const staleOwnedTokens = new Set();
  const allKnownOwnedTokens = new Set();
  for (const g of allGroups) {
    const accounts = extractGroupOwnerAccounts(g);
    for (const acc of accounts) {
      if (acc.memberToken) allKnownOwnedTokens.add(acc.memberToken);
      if (g.status === "archived" || acc.status !== "active") {
        if (acc.memberToken) staleOwnedTokens.add(acc.memberToken);
      } else {
        activeOwnerItems.push({ group: g, acc, label: formatOwnerProfileLabel(g.name, acc) });
      }
    }
  }
  if (activeOwnerItems.length === 0) {
    if (configOnly) return { ok: true, synced: false, reason: "no_active_groups" };
    throw new Error("未找到任何活跃家庭组的组长记录");
  }

  let prevCfg = {};
  if (fs.existsSync(cfgFile)) {
    let parsed;
    try {
      const rawCfg = fs.readFileSync(cfgFile, "utf8").replace(/^\uFEFF/, "");
      parsed = rawCfg.trim() ? JSON.parse(rawCfg) : {};
    } catch (parseErr) {
      if (configOnly) return { ok: false, synced: false, reason: "invalid_config_json" };
      throw new Error(`本机插件现有 config.json 格式损坏，已中止覆盖以保护原文件：${parseErr?.message || parseErr}`);
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      prevCfg = parsed;
    }
  }

  const existingProfiles = [];
  if (Array.isArray(prevCfg.profiles) && prevCfg.profiles.length > 0) {
    for (const p of prevCfg.profiles) {
      if (p && p.serverUrl && p.memberToken) existingProfiles.push({ ...p });
    }
  } else if (prevCfg.serverUrl && prevCfg.memberToken) {
    existingProfiles.push({
      profileId: deriveProfileId(prevCfg.serverUrl, prevCfg.memberToken),
      serverUrl: String(prevCfg.serverUrl).trim().replace(/\/+$/, ""),
      memberToken: String(prevCfg.memberToken).trim(),
      label: prevCfg.label || "",
      memberName: prevCfg.memberName || "",
      agreedRules: prevCfg.agreedRules || null,
      boundAccountHash: prevCfg.boundAccountHash || "",
      boundAccountMasked: prevCfg.boundAccountMasked || "",
      targetAccountHash: prevCfg.targetAccountHash || "",
      joinStageHint: prevCfg.joinStageHint || "",
      manualPaused: Boolean(prevCfg.manualPaused),
    });
  }

  // 自动联动安全门：若控制台是离线调试模式或换了完全不同的云端地址，而本机插件尚无任何档案连向 targetUrl，
  // 不静默篡改本机正式插件，留给控制台顶部黄色横幅让用户显式一键确认同步。
  if (configOnly && existingProfiles.length > 0) {
    const knownTokens = new Set(allKnownOwnedTokens);
    for (const rt of replacedTokens || []) {
      if (rt) knownTokens.add(String(rt).trim());
    }
    const matchesEndpointOrToken = existingProfiles.some(
      (p) =>
        String(p.serverUrl || "").trim().replace(/\/+$/, "") === targetUrl ||
        knownTokens.has(String(p.memberToken || "").trim())
    );
    const isLocalConsole = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(targetUrl);
    const pluginAllCloud = existingProfiles.every(
      (p) => !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(String(p.serverUrl || "").trim())
    );
    if (!matchesEndpointOrToken || (isLocalConsole && pluginAllCloud)) {
      return { ok: true, synced: false, reason: "endpoint_mismatch_guard" };
    }
  }

  let backupDir = "";
  if (!configOnly) {
    backupDir = backupInstalledPluginDir(dst);
    copyDirSync(MEMBER_PLUGIN_SRC, dst, { includeConfig: false });
  }

  const replacedSet = new Set((replacedTokens || []).map((t) => String(t || "").trim()).filter(Boolean));
  const mergedProfiles = [];
  const handledTokens = new Set();

  for (const item of activeOwnerItems) {
    const { acc, label } = item;
    const token = acc.memberToken;
    const prevMatch = existingProfiles.find((p) => String(p.memberToken || "").trim() === token) || null;
    const pid = deriveProfileId(targetUrl, token);

    const serverHash = normalizeAccountHash(acc.boundAccountHash || "");
    const serverLockedByAdmin = Boolean(acc.boundAccountLockedByAdmin);
    const prevBoundHash = normalizeAccountHash(prevMatch?.boundAccountHash || "");
    const prevBoundMasked = String(prevMatch?.boundAccountMasked || "").trim().slice(0, 80);

    // 权威账号锁收敛：以服务端为准（修改锁更新指纹并清空旧脱敏邮箱；清除锁同步清空本地旧锁）
    let nextBoundHash = "";
    let nextBoundMasked = "";
    let nextTargetHash = "";
    if (serverHash) {
      nextBoundHash = serverHash;
      nextBoundMasked = prevBoundHash === serverHash ? prevBoundMasked : "";
      nextTargetHash = serverLockedByAdmin ? serverHash : "";
    } else {
      nextBoundHash = "";
      nextBoundMasked = "";
      nextTargetHash = "";
    }

    mergedProfiles.push({
      ...(prevMatch && typeof prevMatch === "object" ? prevMatch : {}),
      profileId: pid,
      serverUrl: targetUrl,
      memberToken: token,
      label,
      memberName: acc.name || prevMatch?.memberName || (acc.role === "co_owner" ? "组长小号" : "组长"),
      agreedRules: prevMatch?.agreedRules || null,
      boundAccountHash: nextBoundHash,
      boundAccountMasked: nextBoundMasked,
      targetAccountHash: nextTargetHash,
      joinStageHint: acc.joinStage || "active",
      manualPaused: clearManualPaused ? false : Boolean(prevMatch?.manualPaused),
    });
    handledTokens.add(token);
  }

  // 保留用户手动添加的外部第三方家庭组档案，但剔除本控制台已归档/已暂停自有组长与刚重置/降级的旧组长凭证
  for (const ep of existingProfiles) {
    const tok = String(ep.memberToken || "").trim();
    if (!tok || handledTokens.has(tok) || staleOwnedTokens.has(tok) || replacedSet.has(tok)) {
      continue;
    }
    mergedProfiles.push(ep);
  }

  let selectedId = mergedProfiles.some((p) => p.profileId === prevCfg.selectedViewProfileId)
    ? prevCfg.selectedViewProfileId
    : mergedProfiles[0].profileId;
  if (preferSelectGroupId) {
    const preferredItem = activeOwnerItems.find(
      (it) => it.group.id === preferSelectGroupId && it.acc.role === "owner"
    ) || activeOwnerItems.find((it) => it.group.id === preferSelectGroupId);
    if (preferredItem?.acc?.memberToken) {
      const prefPid = deriveProfileId(targetUrl, preferredItem.acc.memberToken);
      if (mergedProfiles.some((p) => p.profileId === prefPid)) {
        selectedId = prefPid;
      }
    }
  }
  const primaryProfile = mergedProfiles.find((p) => p.profileId === selectedId) || mergedProfiles[0];

  const mergedCfg = {
    proxyUrl: "",
    syncIntervalSec: 90,
    autoCheckUpdates: true,
    ignoredUpdateVersion: "",
    followActiveAccount: true,
    ...prevCfg,
    profiles: mergedProfiles,
    selectedViewProfileId: selectedId,
    followActiveAccount: prevCfg.followActiveAccount !== false,
    // 顶层字段同步镜像当前主档案
    serverUrl: primaryProfile.serverUrl,
    memberToken: primaryProfile.memberToken,
    memberName: primaryProfile.memberName,
    boundAccountHash: primaryProfile.boundAccountHash || "",
    boundAccountMasked: primaryProfile.boundAccountMasked || "",
    targetAccountHash: primaryProfile.targetAccountHash || "",
    manualPaused: Boolean(primaryProfile.manualPaused),
  };

  const cfgPayload = JSON.stringify(mergedCfg, null, 2);
  const cfgTmp = `${cfgFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgTmp, cfgPayload, "utf8");
    fs.renameSync(cfgTmp, cfgFile);
  } catch (writeErr) {
    try { fs.unlinkSync(cfgTmp); } catch {}
    if (configOnly) return { ok: false, synced: false, reason: String(writeErr?.message || writeErr) };
    throw writeErr;
  }

  if (!configOnly) {
    try {
      const latestDir = path.join(dst, "backups", "latest-current");
      fs.rmSync(latestDir, { recursive: true, force: true });
      copyDirSync(dst, latestDir, { includeConfig: true });
    } catch {}
  }

  return {
    ok: true,
    synced: true,
    installDir: dst,
    backupDir,
    memberName: primaryProfile.memberName,
    syncedGroupsCount: activeGroups.length,
    syncedOwnerAccountsCount: activeOwnerItems.length,
    totalProfilesCount: mergedProfiles.length,
    removedArchivedCount: staleOwnedTokens.size,
    groupNames: activeGroups.map((g) => g.name),
    targetUrl,
  };
}

async function syncRenamedGroupToHostPlugin(groupId, newName, cfgSnapshot = null, serverPort = REQUESTED_PORT) {
  try {
    await syncOwnerProfilesToHostPlugin({ serverPort, cfgSnapshot, configOnly: true });
  } catch {
    // 非关键联动：静默忽略本机插件缺失或读取异常
  }
}

function copyDirSync(src, dst, { includeConfig = false } = {}) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === "backups" || ent.name.startsWith(".")) continue;
    if (!includeConfig && ent.name === "config.json") continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirSync(s, d, { includeConfig });
    else fs.copyFileSync(s, d);
  }
}

function formatBackupStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * 触碰本机已装插件前，完整归档至 backups/auto/<YYYYMMDD-HHmmss>/（滚动保留 15 份）并刷新 backups/latest-current/
 */
function backupInstalledPluginDir(pluginDir) {
  if (!fs.existsSync(pluginDir)) return "";
  const autoRoot = path.join(pluginDir, "backups", "auto");
  const latestDir = path.join(pluginDir, "backups", "latest-current");
  const stamp = formatBackupStamp();
  const snapDir = path.join(autoRoot, stamp);

  fs.mkdirSync(autoRoot, { recursive: true });
  copyDirSync(pluginDir, snapDir, { includeConfig: true });

  // 滚动保留最近 15 份自动备份
  try {
    const entries = fs
      .readdirSync(autoRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    while (entries.length > 15) {
      const oldest = entries.shift();
      fs.rmSync(path.join(autoRoot, oldest), { recursive: true, force: true });
    }
  } catch {}

  try {
    fs.rmSync(latestDir, { recursive: true, force: true });
    copyDirSync(pluginDir, latestDir, { includeConfig: true });
  } catch {}

  return snapDir;
}

/**
 * 生成指定成员的含初始规则约定、可选账号锁指纹与待入组标记的纯文本绑定信息
 */
async function buildMemberInviteInfo(memberId, serverPort, groupId = "default") {
  const cfg = loadConsoleConfig();
  const dash = await callBackend(`/api/admin/dashboard?groupId=${encodeURIComponent(groupId)}`, "GET", null, cfg);
  const member = (dash.members || []).find((m) => m.id === memberId);
  if (!member) throw new Error("未找到指定成员");
  if (member.status === "archived") {
    throw new Error("该成员已停用归档，无法生成有效绑定码");
  }

  const s = dash.settings || {};
  const targetUrl =
    cfg.mode === "cloud" && cfg.cloudWorkerUrl
      ? cfg.cloudWorkerUrl
      : `http://127.0.0.1:${serverPort}`;

  const ruleVersion = Math.max(1, Number(s.rule_version) || 1);
  const ledgerMode = s.ledger_mode === "prepaid" ? "prepaid" : "board_only";
  const gemFen = nonNegIntOrDefault(s.gemini_fen_per_weekly_pct, 100);
  const thirdPartyPricingMode =
    String(s.third_party_pricing_mode || "").trim().toLowerCase() === "linked_gemini" ? "linked_gemini" : "flat";
  const thirdPartyLinkedSubFenPerPct = nonNegIntOrDefault(s.third_party_linked_sub_fen_per_pct, 60);
  const thirdPartyLinkedOverFenPerPct = nonNegIntOrDefault(s.third_party_linked_over_fen_per_pct, 120);
  const p3Fen =
    thirdPartyPricingMode === "linked_gemini"
      ? thirdPartyLinkedOverFenPerPct
      : nonNegIntOrDefault(s.third_party_fen_per_weekly_pct, 180);
  const poolReserveFloorPct = Number(s.pool_reserve_floor_pct) || 0;
  const memberWeeklyCapPct = Number(s.member_weekly_cap_pct) || 0;
  const applyCapToOwner = s.apply_cap_to_owner !== false;
  const restrict3pForMembers = Boolean(s.restrict_3p_for_members);
  const ownerReclaimEnabled = Boolean(s.owner_reclaim_enabled);
  const ownerReclaimHours = Number(s.owner_reclaim_hours) || 24;
  const ownerReclaimThresholdPct = Number(s.owner_reclaim_threshold_pct) || 20;
  const usageRuleNote = String(s.usage_rule_note || "").trim();
  const accountIsolationMode =
    s.account_isolation_mode === "shared_owner_account" ? "shared_owner_account" : "per_member_lock";
  const targetAccountHash =
    accountIsolationMode === "shared_owner_account" && s.shared_account_hash
      ? String(s.shared_account_hash)
      : member.boundAccountLockedByAdmin && member.boundAccountHash
        ? String(member.boundAccountHash)
        : "";
  const joinStage = member.joinStage === "pending_join" ? "pending_join" : "active";

  const inviteCode = buildInviteCode({
    serverUrl: targetUrl,
    ownerLike: member.role === "owner" || member.role === "co_owner",
    temporaryPricing: member.temporaryPricing,
    memberToken: member.memberToken,
    ruleVersion,
    ledgerMode,
    geminiFenPerWeeklyPct: gemFen,
    thirdPartyPricingMode,
    thirdPartyFenPerWeeklyPct: p3Fen,
    thirdPartyLinkedSubFenPerPct,
    thirdPartyLinkedOverFenPerPct,
    poolReserveFloorPct,
    memberWeeklyCapPct,
    applyCapToOwner,
    restrict3pForMembers,
    ownerReclaimEnabled,
    ownerReclaimHours,
    ownerReclaimThresholdPct,
    usageRuleNote,
    targetAccountHash,
    joinStage,
  });
  let isLocalOnly = false;
  try {
    const h = new URL(targetUrl).hostname.toLowerCase();
    isLocalOnly = h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    isLocalOnly = /^https?:\/\/(127\.0\.0\.1|localhost)(?:[:/]|$)/i.test(targetUrl);
  }

  return {
    ok: true,
    groupId: dash.group?.id || groupId,
    familyName: s.family_name || dash.group?.name || "家庭组共享额度看板",
    memberId: member.id,
    memberName: member.name,
    joinStage,
    serverUrl: targetUrl,
    inviteCode,
    ruleVersion,
    accountIsolationMode,
    targetAccountHash,
    termsSummary: formatPricingRuleSummary(s, { memberRole: member.role, temporaryPricing: member.temporaryPricing }),
    hasTemporaryPricing: Boolean(member.temporaryPricing && member.temporaryPricing.status !== "expired"),
    isLocalOnly,
    repoUrl: GITHUB_REPO_URL,
    releasesUrl: `${GITHUB_REPO_URL}/releases/latest`,
    collectorSourceUrl: `${GITHUB_REPO_URL}/blob/main/member-plugin/sidecars/ledger/collector.mjs`,
    gitCloneCmd: `git clone --depth 1 ${GITHUB_REPO_URL}.git`,
  };
}

/**
 * 将全部活跃家庭组的组长凭证无损合并同步到本机 Antigravity 插件目录：
 * 1. 先完整备份已安装目录至 backups/auto 与 backups/latest-current；
 * 2. 同步最新插件源码（不覆盖 config.json）；
 * 3. 无损合并全部活跃组组长档案进 profiles[]，对齐权威账号锁、剔除已归档自有组并保留外部第三方档案。
 */
async function installOwnerPluginLocally(serverPort, options = {}) {
  return await syncOwnerProfilesToHostPlugin({
    serverPort,
    configOnly: false,
    clearManualPaused: Boolean(options?.clearManualPaused),
  });
}

/**
 * 本地离线模式示例数据（支持指定家庭组）
 */
async function seedLocalDemoScenario(groupId = "default") {
  const cfg = loadConsoleConfig();
  if (cfg.mode !== "local") {
    throw new Error("示例数据仅在「本机离线模式」下提供，避免写入正式云端数据");
  }
  const localStore = await getLocalStore();
  const dash0 = await localStore.getAdminDashboard(undefined, groupId);
  const owner = dash0.members.find((m) => m.role === "owner");
  let alice = dash0.members.find((m) => m.name === "林屿（示例）" && m.status !== "archived");
  let bob = dash0.members.find((m) => m.name === "周然（示例）" && m.status !== "archived");
  let charlie = dash0.members.find((m) => m.name === "陈思（待入组示例）" && m.status !== "archived");

  if (!alice) {
    alice = await localStore.createMember({
      groupId,
      name: "林屿（示例）",
      role: "member",
      initialBalanceFen: 2000,
      lowBalanceFen: 300,
      note: "日常写前端与脚本",
      joinStage: "active",
    });
  }
  if (!bob) {
    bob = await localStore.createMember({
      groupId,
      name: "周然（示例）",
      role: "member",
      initialBalanceFen: 500,
      lowBalanceFen: 200,
      note: "文档整理与检索",
      joinStage: "active",
    });
  }
  if (!charlie) {
    charlie = await localStore.createMember({
      groupId,
      name: "陈思（待入组示例）",
      role: "member",
      initialBalanceFen: 500,
      lowBalanceFen: 200,
      note: "已发预装绑定码，待拉入家庭组",
      joinStage: "pending_join",
    });
  }

  const now = Date.now();
  const resetIso = new Date(now + 4 * 24 * 3600 * 1000).toISOString();
  const t0 = now - 25 * 60 * 1000;
  const t1 = now - 12 * 60 * 1000;
  const t2 = now - 2 * 60 * 1000;

  const demoOwnerHash = "a1b2c3d4e5f601234567";
  const demoAliceHash = "b2c3d4e5f60123456789";
  const demoBobHash = "c3d4e5f60123456789ab";
  const demoCharlieHash = "e5f60123456789abcdef";

  await localStore.ingestHeartbeat(
    owner.memberToken,
    {
      nowMs: t0,
      clientVersion: "1.10.1", // 隔离演示数据不伪造新版程序校验结果。
      deviceId: "dev_owner000001",
      accountHash: demoOwnerHash,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 92.0, resetAt: resetIso, capturedAtMs: t0 },
        { poolKey: "gemini", windowKey: "5h", remainingPct: 96.0, resetAt: new Date(now + 3 * 3600 * 1000).toISOString(), capturedAtMs: t0 },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 96.0, resetAt: resetIso, capturedAtMs: t0 },
        { poolKey: "3p", windowKey: "5h", remainingPct: 100.0, resetAt: new Date(now + 3 * 3600 * 1000).toISOString(), capturedAtMs: t0 },
      ],
    },
    { allowClientNowMs: true }
  );

  await localStore.ingestHeartbeat(
    alice.member_token || alice.memberToken,
    {
      nowMs: t1 - 2000,
      clientVersion: "1.10.1", // 隔离演示数据不伪造新版程序校验结果。
      deviceId: "dev_alice000001",
      accountHash: demoAliceHash,
      accountTier: "ultra",
      collectionStatus: "active",
      usageEvents: [
        { id: `demo_a_${t1}`, modelName: "gemini-4-carbon-high", uncachedInputTokens: 350000, outputTokens: 90000, timestampMs: t1 - 4000 },
      ],
    },
    { allowClientNowMs: true }
  );
  await localStore.ingestHeartbeat(
    bob.member_token || bob.memberToken,
    {
      nowMs: t1 - 1000,
      clientVersion: "1.10.1", // 隔离演示数据不伪造新版程序校验结果。
      deviceId: "dev_bob00000001",
      accountHash: demoBobHash,
      accountTier: "ultra",
      collectionStatus: "active",
      usageEvents: [
        { id: `demo_b_${t1}`, modelName: "gemini-4-hydrogen-high", uncachedInputTokens: 180000, outputTokens: 60000, timestampMs: t1 - 3000 },
      ],
    },
    { allowClientNowMs: true }
  );
  await localStore.ingestHeartbeat(
    charlie.member_token || charlie.memberToken,
    {
      nowMs: t2 - 3000,
      clientVersion: "1.10.1", // 隔离演示数据不伪造新版程序校验结果。
      deviceId: "dev_charlie01",
      accountHash: demoCharlieHash,
      accountTier: "free",
      collectionStatus: "pending_join",
      usageEvents: [],
      quotaSnapshots: [],
      joinProbe: {
        geminiWeeklyResetAt: new Date(now + 2 * 24 * 3600 * 1000).toISOString(),
        geminiWeeklyPct: 80.0,
        accountTier: "free",
      },
    },
    { allowClientNowMs: true }
  );
  await localStore.ingestHeartbeat(
    owner.memberToken,
    {
      nowMs: t1,
      clientVersion: "1.10.1", // 隔离演示数据不伪造新版程序校验结果。
      deviceId: "dev_owner000001",
      accountHash: demoOwnerHash,
      accountTier: "ultra",
      collectionStatus: "active",
      usageEvents: [
        { id: `demo_o_${t1}`, modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 400000, outputTokens: 120000, timestampMs: t1 - 5000 },
      ],
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 86.0, resetAt: resetIso, capturedAtMs: t1 },
        { poolKey: "gemini", windowKey: "5h", remainingPct: 78.0, resetAt: new Date(now + 3 * 3600 * 1000).toISOString(), capturedAtMs: t1 },
      ],
    },
    { allowClientNowMs: true }
  );

  await localStore.ingestHeartbeat(
    alice.member_token || alice.memberToken,
    {
      nowMs: t2 - 1000,
      clientVersion: "1.10.1", // 隔离演示数据不伪造新版程序校验结果。
      deviceId: "dev_alice000002",
      accountHash: demoAliceHash,
      accountTier: "ultra",
      collectionStatus: "active",
      usageEvents: [
        { id: `demo_a3p_${t2}`, modelName: "claude-opus-5-5-high", uncachedInputTokens: 120000, outputTokens: 45000, timestampMs: t2 - 2000 },
      ],
    },
    { allowClientNowMs: true }
  );
  await localStore.ingestHeartbeat(
    bob.member_token || bob.memberToken,
    {
      nowMs: t2 - 500,
      clientVersion: "1.10.1", // 隔离演示数据不伪造新版程序校验结果。
      deviceId: "dev_bob00000001",
      accountHash: "d4e5f60123456789abcd",
      collectionStatus: "paused_account_mismatch",
      usageEvents: [],
      quotaSnapshots: [],
    },
    { allowClientNowMs: true }
  );
  await localStore.ingestHeartbeat(
    owner.memberToken,
    {
      nowMs: t2,
      clientVersion: "1.10.1", // 隔离演示数据不伪造新版程序校验结果。
      deviceId: "dev_owner000001",
      accountHash: demoOwnerHash,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [
        { poolKey: "3p", windowKey: "weekly", remainingPct: 91.5, resetAt: resetIso, capturedAtMs: t2 },
        { poolKey: "3p", windowKey: "5h", remainingPct: 84.0, resetAt: new Date(now + 3 * 3600 * 1000).toISOString(), capturedAtMs: t2 },
      ],
    },
    { allowClientNowMs: true }
  );

  return { ok: true, message: "已填充本地示例数据" };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

function sendJson(res, data, status = 200) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(data));
}

function isAllowedLoopbackHost(req, port) {
  const raw = req.headers.host;
  if (typeof raw !== "string") return false;
  const host = raw.trim().toLowerCase();
  if (!host || host.includes(",") || /\s/.test(host)) return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function checkLocalConsoleAuth(req, port, { requireOrigin = false } = {}) {
  const token = String(req.headers["x-console-token"] || "").trim();
  if (token !== SESSION_TOKEN) {
    return { ok: false, error: "缺少或无效的本地会话令牌，请刷新控制台页面重试" };
  }
  if (requireOrigin) {
    const origin = String(req.headers.origin || "").trim();
    if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
      return { ok: false, error: "拒绝跨站来源请求（CSRF 防护）" };
    }
  }
  return { ok: true };
}

async function readJsonBodyBounded(req, { requireJsonContentType = false, maxBytes = MAX_CONSOLE_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.status = status;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(413, `请求体超出大小限制（最大 ${Math.round(maxBytes / 1024)} KB）`);
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", () => fail(400, "读取请求体失败或连接已中断"));
    req.on("aborted", () => fail(400, "请求连接已中止"));
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      if (requireJsonContentType) {
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        if (!ct.includes("application/json")) {
          const err = new Error("仅接受 application/json 请求体");
          err.status = 415;
          return reject(err);
        }
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("请求体必须为 JSON 对象");
          err.status = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch {
        const err = new Error("请求体不是合法 JSON");
        err.status = 400;
        reject(err);
      }
    });
  });
}

const REQUESTED_PORT = Number.isFinite(Number(process.env.FAMILY_LEDGER_PORT))
  ? Number(process.env.FAMILY_LEDGER_PORT)
  : 18945;
let activePort = REQUESTED_PORT;

const server = http.createServer(async (req, res) => {
  try {
    const currentPort = server.address()?.port || activePort;
    if (!isAllowedLoopbackHost(req, currentPort)) {
      return sendJson(res, { ok: false, error: "非法 Host 请求头（防 DNS Rebinding 保护）" }, 403);
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${currentPort}`);
    const pathname = url.pathname;
    const method = req.method || "GET";

    const isHealthRoute = pathname === "/api/health" && method === "GET";
    const isMemberRoute = pathname.startsWith("/api/member/");
    const isConsoleApi = pathname.startsWith("/api/") && !isMemberRoute && !isHealthRoute;
    const isMutatingConsoleApi = isConsoleApi && ["POST", "PATCH", "PUT", "DELETE"].includes(method);

    if (isConsoleApi) {
      const auth = checkLocalConsoleAuth(req, currentPort, { requireOrigin: isMutatingConsoleApi });
      if (!auth.ok) {
        return sendJson(res, { ok: false, error: auth.error }, 403);
      }
    }

    let body = {};
    if (["POST", "PATCH", "PUT"].includes(method)) {
      body = await readJsonBodyBounded(req, {
        requireJsonContentType: isMutatingConsoleApi,
        maxBytes: MAX_CONSOLE_BODY_BYTES,
      });
    }

    if (isHealthRoute) {
      const cfg = loadConsoleConfig();
      return sendJson(res, {
        ok: true,
        app: "agy-family-ledger-console",
        version: CONSOLE_VERSION,
        mode: cfg.mode,
        port: currentPort,
      });
    }

    if (pathname === "/api/update/status" && method === "GET") {
      const cfg = loadConsoleConfig();
      return sendJson(res, {
        ok: true,
        meta: consoleUpdateService.getPluginMeta(),
        update: consoleUpdateService.getCachedResult(),
        autoCheckUpdates: cfg.autoCheckUpdates !== false,
        ignoredUpdateVersion: cfg.ignoredUpdateVersion || "",
      });
    }
    if (pathname === "/api/update/check" && method === "GET") {
      const forceParam = url.searchParams.get("force");
      if (forceParam === "1" || forceParam === "true") {
        return sendJson(res, { ok: false, error: "强制检查更新请使用 POST /api/update/check" }, 405);
      }
      return sendJson(res, await consoleUpdateService.checkForUpdates({ force: false }));
    }
    if (pathname === "/api/update/check" && method === "POST") {
      const force = body?.force === true || body?.force === 1 || body?.force === "true" || body?.force === "1";
      return sendJson(res, await consoleUpdateService.checkForUpdates({ force }));
    }
    if (pathname === "/api/update/ignore" && method === "POST") {
      const version = String(body?.version || "").trim().replace(/^v/i, "");
      const next = saveConsoleConfig({ ignoredUpdateVersion: version });
      return sendJson(res, {
        ok: true,
        autoCheckUpdates: next.autoCheckUpdates !== false,
        ignoredUpdateVersion: next.ignoredUpdateVersion || "",
        update: consoleUpdateService.getCachedResult(),
      });
    }
    if (pathname === "/api/update/settings" && method === "POST") {
      const next = saveConsoleConfig({
        ...(typeof body?.autoCheckUpdates === "boolean" ? { autoCheckUpdates: body.autoCheckUpdates } : {}),
      });
      return sendJson(res, {
        ok: true,
        autoCheckUpdates: next.autoCheckUpdates !== false,
        ignoredUpdateVersion: next.ignoredUpdateVersion || "",
      });
    }

    if (pathname === "/api/member/heartbeat" && method === "POST") {
      const cfg = loadConsoleConfig();
      if (cfg.mode === "cloud") {
        return sendJson(
          res,
          {
            ok: false,
            error: "管理台已切换为云端同步模式，请重新点击「同步全部组长档案到本机」或将插件绑定码更新为云端地址",
          },
          409
        );
      }
      const localStore = await getLocalStore();
      const token = req.headers["x-member-token"] || body.memberToken || "";
      const { nowMs: _ignoredNowMs, ...safeBody } = body && typeof body === "object" ? body : {};
      return sendJson(res, await localStore.ingestHeartbeat(token, safeBody));
    }

    if (pathname === "/api/member/confirm-rules" && method === "POST") {
      const cfg = loadConsoleConfig();
      if (cfg.mode === "cloud") {
        return sendJson(res, { ok: false, error: "管理台已切换为云端同步模式，请改连云端地址" }, 409);
      }
      const localStore = await getLocalStore();
      const token = req.headers["x-member-token"] || body.memberToken || "";
      return sendJson(res, await localStore.confirmMemberRules(token, body?.ruleVersion ?? null));
    }

    if (pathname === "/api/member/me" && method === "GET") {
      const cfg = loadConsoleConfig();
      if (cfg.mode === "cloud") {
        return sendJson(res, { ok: false, error: "管理台已切换为云端同步模式，请改连云端地址" }, 409);
      }
      const token =
        String(req.headers["x-member-token"] || "").trim() ||
        String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
      if (!token) return sendJson(res, { ok: false, error: "请通过请求头提供成员凭证" }, 401);
      const localStore = await getLocalStore();
      const row = await localStore.db.first("SELECT id FROM members WHERE member_token = ?", [token]);
      if (!row) return sendJson(res, { ok: false, error: "无效的成员凭证" }, 401);
      const member = await localStore.getMemberSelfView(row.id);
      return sendJson(res, { ok: true, member });
    }

    if (pathname === "/api/member/owner-inspect" && method === "GET") {
      const cfg = loadConsoleConfig();
      if (cfg.mode === "cloud") {
        return sendJson(res, { ok: false, error: "管理台已切换为云端同步模式，请改连云端地址" }, 409);
      }
      const token =
        String(req.headers["x-member-token"] || "").trim() ||
        String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
      if (!token) return sendJson(res, { ok: false, error: "请通过请求头提供成员凭证" }, 401);
      const targetMemberId = String(url.searchParams.get("memberId") || "").trim();
      if (!targetMemberId) return sendJson(res, { ok: false, error: "请提供要预览的 memberId" }, 400);
      const localStore = await getLocalStore();
      return sendJson(res, await localStore.getOwnerInspectedMemberView(token, targetMemberId));
    }

    if (pathname === "/api/member/ack-alert" && method === "POST") {
      const cfg = loadConsoleConfig();
      if (cfg.mode === "cloud") {
        return sendJson(res, { ok: false, error: "管理台已切换为云端同步模式，请改连云端地址" }, 409);
      }
      const token =
        String(req.headers["x-member-token"] || "").trim() ||
        String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim() ||
        String(body?.memberToken || "").trim();
      if (!token) return sendJson(res, { ok: false, error: "请通过请求头提供成员凭证" }, 401);
      const localStore = await getLocalStore();
      const ackRes = await localStore.acknowledgeAlertByOwnerToken(token, body?.alertId || "");
      const memberRow = await localStore.db.first("SELECT id FROM members WHERE member_token = ?", [token]);
      const member = memberRow ? await localStore.getMemberSelfView(memberRow.id) : null;
      return sendJson(res, { ok: true, ...ackRes, member });
    }

    if (pathname === "/api/console-config" && method === "GET") {
      const cfg = loadConsoleConfig();
      const ownerLocal = inspectOwnerLocalPluginTarget(cfg, currentPort);
      return sendJson(res, {
        ok: true,
        config: {
          mode: cfg.mode,
          cloudWorkerUrl: cfg.cloudWorkerUrl,
          hasAdminSecret: Boolean(cfg.adminSecret),
          ownerPluginInstalled: ownerLocal.installed,
          ownerPluginServerUrl: ownerLocal.currentServerUrl,
          ownerPluginNeedsSync: ownerLocal.needsSync,
          ownerPluginProfileCount: ownerLocal.profileCount,
        },
      });
    }
    if (pathname === "/api/console-config" && method === "PATCH") {
      const next = saveConsoleConfig(body);
      const ownerLocal = inspectOwnerLocalPluginTarget(next, currentPort);
      return sendJson(res, {
        ok: true,
        config: {
          mode: next.mode,
          cloudWorkerUrl: next.cloudWorkerUrl,
          hasAdminSecret: Boolean(next.adminSecret),
          ownerPluginInstalled: ownerLocal.installed,
          ownerPluginServerUrl: ownerLocal.currentServerUrl,
          ownerPluginNeedsSync: ownerLocal.needsSync,
          ownerPluginProfileCount: ownerLocal.profileCount,
        },
      });
    }

    const invMatch = pathname.match(/^\/api\/invite-info\/([^/]+)$/);
    if (invMatch && method === "GET") {
      const groupId = String(url.searchParams.get("groupId") || "default").trim() || "default";
      return sendJson(res, await buildMemberInviteInfo(decodeURIComponent(invMatch[1]), currentPort, groupId));
    }

    if (pathname === "/api/install-owner-local" && method === "POST") {
      return sendJson(
        res,
        await installOwnerPluginLocally(currentPort, {
          clearManualPaused: Boolean(body?.clearManualPaused),
        })
      );
    }

    if (pathname === "/api/demo/seed" && method === "POST") {
      const groupId = String(body?.groupId || url.searchParams.get("groupId") || "default").trim() || "default";
      return sendJson(res, await seedLocalDemoScenario(groupId));
    }

    if (pathname.startsWith("/api/admin/")) {
      const cfg = loadConsoleConfig();
      const memberPatchMatch = method === "PATCH" ? pathname.match(/^\/api\/admin\/members\/([^/]+)$/) : null;
      const memberDeleteMatch = method === "DELETE" ? pathname.match(/^\/api\/admin\/members\/([^/]+)$/) : null;
      const targetMemberId = memberPatchMatch
        ? decodeURIComponent(memberPatchMatch[1])
        : memberDeleteMatch
          ? decodeURIComponent(memberDeleteMatch[1])
          : "";
      let prevOwnerAccBeforeChange = null;
      if (targetMemberId) {
        try {
          const gid = String(url.searchParams.get("groupId") || "default").trim() || "default";
          const preGroups = await callBackend("/api/admin/groups", "GET", null, cfg);
          const preG = (preGroups?.groups || []).find((g) => g.id === gid);
          if (preG) {
            prevOwnerAccBeforeChange =
              extractGroupOwnerAccounts(preG).find((a) => a.id === targetMemberId) || null;
          }
        } catch {}
      }

      const result = await callBackend(`${pathname}${url.search}`, method, body, cfg);

      if (method === "GET" && pathname === "/api/admin/groups" && Array.isArray(result?.groups)) {
        result.hostPluginHealth = inspectOwnerLocalPluginTarget(cfg, currentPort, result.groups);
        return sendJson(res, result);
      }

      const groupPatchMatch = method === "PATCH" ? pathname.match(/^\/api\/admin\/groups\/([^/]+)$/) : null;
      const resultRole = String(result?.member?.role || "");
      const resultIsOwnerLike = resultRole === "owner" || resultRole === "co_owner";
      const shouldAutoSyncPlugin =
        (method === "POST" && pathname === "/api/admin/groups" && Boolean(result?.group?.id)) ||
        (Boolean(groupPatchMatch) && (body?.name !== undefined || body?.status !== undefined)) ||
        (method === "PATCH" &&
          pathname === "/api/admin/settings" &&
          (body?.family_name !== undefined ||
            body?.account_isolation_mode !== undefined ||
            body?.shared_account_hash !== undefined ||
            body?.lockOwnerAccount === true)) ||
        (method === "POST" && pathname === "/api/admin/members" && resultIsOwnerLike) ||
        (Boolean(memberPatchMatch) && (Boolean(prevOwnerAccBeforeChange) || resultIsOwnerLike)) ||
        (Boolean(memberDeleteMatch) && Boolean(prevOwnerAccBeforeChange));

      const replacedTokens = [];
      if (prevOwnerAccBeforeChange?.memberToken) {
        const wasRemovedFromActiveOwners =
          Boolean(memberDeleteMatch) ||
          Boolean(body?.rotateToken) ||
          (Boolean(memberPatchMatch) && (!resultIsOwnerLike || result?.member?.status !== "active"));
        if (wasRemovedFromActiveOwners) {
          replacedTokens.push(prevOwnerAccBeforeChange.memberToken);
        }
      }

      if (shouldAutoSyncPlugin) {
        try {
          const syncOut = await syncOwnerProfilesToHostPlugin({
            serverPort: currentPort,
            cfgSnapshot: cfg,
            configOnly: true,
            replacedTokens,
            preferSelectGroupId:
              method === "POST" && pathname === "/api/admin/groups" ? String(result?.group?.id || "") : "",
          });
          if (result && typeof result === "object") {
            result.hostPluginSynced = Boolean(syncOut?.synced);
          }
        } catch {
          if (result && typeof result === "object") {
            result.hostPluginSynced = false;
          }
        }
      }

      return sendJson(res, result);
    }

    if (method !== "GET" && method !== "HEAD") {
      return sendJson(res, { ok: false, error: "Method Not Allowed" }, 405);
    }

    const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    if (!ALLOWED_STATIC_FILES.has(relPath)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const safeFile = path.resolve(PUBLIC_DIR, relPath);
    let lstat;
    try {
      lstat = fs.lstatSync(safeFile);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    const realFile = fs.realpathSync(safeFile);
    const relReal = path.relative(PUBLIC_REAL_DIR, realFile);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    const ext = path.extname(realFile).toLowerCase();
    if (ext === ".html") {
      const rawHtml = fs.readFileSync(realFile, "utf8");
      const withToken = rawHtml.replace(
        "</head>",
        `  <meta name="console-token" content="${SESSION_TOKEN}"/>\n</head>`
      );
      res.writeHead(200, {
        "Content-Type": MIME[ext],
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
      });
      res.end(withToken);
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
    });
    fs.createReadStream(realFile).pipe(res);
  } catch (err) {
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 400;
    sendJson(res, { ok: false, error: String(err?.message || err) }, status);
  }
});

server.listen(REQUESTED_PORT, "127.0.0.1", () => {
  activePort = server.address()?.port || REQUESTED_PORT;
  console.log(
    JSON.stringify({
      ok: true,
      app: "agy-family-ledger-console",
      version: CONSOLE_VERSION,
      port: activePort,
      url: `http://127.0.0.1:${activePort}`,
      mode: loadConsoleConfig().mode,
    })
  );
});
