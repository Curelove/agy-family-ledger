import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MemberLedgerCollector, SidecarLease } from "./collector.mjs";
import { UpdateService } from "./update-service.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PANEL_HTML_PATH = path.join(__dirname, "panel.html");
const CONFIG_PATH = process.env.MEMBER_LEDGER_CONFIG_PATH
  ? path.resolve(process.env.MEMBER_LEDGER_CONFIG_PATH)
  : path.join(__dirname, "config.json");
const DEFAULT_CONFIG_PATH = path.join(__dirname, "config.default.json");
const STATE_PATH = process.env.MEMBER_LEDGER_STATE_PATH
  ? path.resolve(process.env.MEMBER_LEDGER_STATE_PATH)
  : null;
const PLUGIN_ROOT = path.resolve(__dirname, "..", "..");
const PANEL_SESSION_TOKEN = crypto.randomBytes(20).toString("hex");
const IS_HOSTED_SIDECAR = Boolean(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);

async function loadOfficialSidecarSdk() {
  try {
    return await import("sidecar_sdk");
  } catch (err) {
    if (err.code !== "ERR_MODULE_NOT_FOUND") throw err;
    const resolved = createRequire(import.meta.url).resolve("sidecar_sdk");
    return await import(pathToFileURL(resolved).href);
  }
}

function readPanelHtml(injectToken = false) {
  const html = fs.readFileSync(PANEL_HTML_PATH, "utf8");
  if (!injectToken) return html;
  return html.replace(
    "</head>",
    `<meta name="panel-token" content="${PANEL_SESSION_TOKEN}"/>\n</head>`
  );
}

const activeTimers = [];
function registerTimer(id) {
  activeTimers.push(id);
  return id;
}
function stopAllTimers() {
  while (activeTimers.length > 0) {
    const id = activeTimers.pop();
    try {
      clearInterval(id);
      clearTimeout(id);
    } catch {}
  }
}

let sidecarLease = null;
if (IS_HOSTED_SIDECAR) {
  sidecarLease = new SidecarLease({ env: process.env });
  sidecarLease.acquire();
  sidecarLease.watchOwnership(() => {
    stopAllTimers();
    process.exit(0);
  });
}

const collector = new MemberLedgerCollector({
  configPath: CONFIG_PATH,
  defaultConfigPath: DEFAULT_CONFIG_PATH,
  statePath: STATE_PATH,
  env: process.env,
  leaseCheckFn: () => (sidecarLease ? sidecarLease.isOwner() : true),
  onSelfHealRequested: () => {
    if (!IS_HOSTED_SIDECAR) return;
    stopAllTimers();
    sidecarLease?.stop();
    const exitTimer = setTimeout(() => process.exit(1), 250);
    if (typeof exitTimer.unref === "function") exitTimer.unref();
  },
});

const updateService = new UpdateService({
  pluginRoot: PLUGIN_ROOT,
  getProxyUrl: () => collector.config.proxyUrl || "",
  getIgnoredVersion: () => collector.config.ignoredUpdateVersion || "",
});

function buildFullState() {
  const base = collector.getPublicState();
  const meta = updateService.getPluginMeta();
  return {
    ...base,
    pluginMeta: meta,
    update: updateService.getCachedResult(),
    appliedUpdate: updateService.getAppliedUpdate(),
  };
}

function isOwnerInspectActive() {
  return Boolean(collector.getPublicState()?.ownerInspect?.active);
}

function enrichOut(out) {
  if (!out || typeof out !== "object") return out;
  return {
    ...out,
    state: buildFullState(),
  };
}

function startSyncLoop() {
  // 1. 12 秒本地零流量账号守卫（切号即时停采 + 外部配置热重载即刻切组 + 待入组快检 + 持续快进 EOF）
  const runGuardAndMaybeSync = async () => {
    const res = await collector.tickAccountGuard().catch(() => null);
    if (res && (res.configReloaded || res.activeProfileChanged)) {
      collector.syncOnce().catch(() => {});
    }
  };
  const initGuard = setTimeout(() => {
    void runGuardAndMaybeSync();
  }, 800);
  if (typeof initGuard.unref === "function") initGuard.unref();
  registerTimer(initGuard);

  const guardLoop = setInterval(() => {
    void runGuardAndMaybeSync();
  }, 12_000);
  if (typeof guardLoop.unref === "function") guardLoop.unref();
  registerTimer(guardLoop);

  // 2. 90 秒云端心跳与增量上报
  const initSync = setTimeout(() => {
    collector.syncOnce().catch(() => {});
  }, 2500);
  if (typeof initSync.unref === "function") initSync.unref();
  registerTimer(initSync);

  const intervalMs = Math.max(30_000, (collector.config.syncIntervalSec || 90) * 1000);
  const syncLoop = setInterval(() => {
    collector.syncOnce().catch(() => {});
  }, intervalMs);
  if (typeof syncLoop.unref === "function") syncLoop.unref();
  registerTimer(syncLoop);

  // 3. 启动后延迟静默检查 GitHub 更新（命中 6 小时缓存时不发网络请求）
  const initUpdate = setTimeout(() => {
    collector.maybeReloadConfig();
    if (collector.config.autoCheckUpdates !== false) {
      updateService.checkForUpdates({ force: false }).catch(() => {});
    }
  }, 5500);
  if (typeof initUpdate.unref === "function") initUpdate.unref();
  registerTimer(initUpdate);
}

const MAX_PANEL_BODY_BYTES = 256 * 1024;

function parseStrictBool(val) {
  return val === true || val === 1 || val === "true" || val === "1";
}

function isAllowedLoopbackHost(req, port) {
  const raw = req.headers.host;
  if (typeof raw !== "string") return false;
  const host = raw.trim().toLowerCase();
  if (!host || host.includes(",") || /\s/.test(host)) return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function isAllowedLoopbackOrigin(req, port) {
  const origin = String(req.headers.origin || "").trim();
  if (!origin) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

async function readJsonBodyBounded(req, maxBytes = MAX_PANEL_BODY_BYTES) {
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
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("请求体必须为 JSON 对象");
          err.status = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch {
        const err = new Error("请求体 JSON 格式错误");
        err.status = 400;
        reject(err);
      }
    });
  });
}

if (IS_HOSTED_SIDECAR) {
  const { SidecarApp, Response } = await loadOfficialSidecarSdk();
  const app = new SidecarApp();

  const jsonResp = (obj) =>
    new Response(JSON.stringify(obj), {
      contentType: "application/json; charset=utf-8",
      headers: { "Cache-Control": "no-store" },
    });

  app.api(
    "/",
    () =>
      new Response(readPanelHtml(false), {
        contentType: "text/html; charset=utf-8",
        headers: { "Cache-Control": "no-store" },
      }),
    "GET"
  );

  app.api(
    "/api/state",
    () => {
      const reloaded = collector.maybeReloadConfig();
      if (reloaded) {
        collector
          .tickAccountGuard()
          .then(() => collector.syncOnce())
          .catch(() => {});
      }
      return jsonResp(buildFullState());
    },
    "GET"
  );

  app.api(
    "/api/sync-now",
    async () => {
      const out = await collector.syncOnce();
      return jsonResp(enrichOut(out));
    },
    "POST"
  );

  app.api(
    "/api/profile/select",
    async (data) => {
      try {
        const out = await collector.selectProfile(data || {});
        return jsonResp(enrichOut(out));
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api(
    "/api/profile/add",
    async (data) => {
      try {
        const entry = collector.addOrUpdateProfile(data || {}, { selectNew: true });
        const out = await collector.syncOnce();
        return jsonResp(enrichOut({ ...out, profileId: entry.profileId }));
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api(
    "/api/profile/remove",
    async (data) => {
      try {
        collector.removeProfile(String(data?.profileId || ""));
        await collector.tickAccountGuard().catch(() => {});
        return jsonResp({ ok: true, state: buildFullState() });
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api(
    "/api/pause-toggle",
    async (data) => {
      try {
        const paused = Boolean(data?.paused);
        const profileId = String(data?.profileId || "").trim();
        collector.setManualPaused(paused, profileId);
        await collector.tickAccountGuard().catch(() => {});
        const out = collector._isConfigured() ? await collector.syncOnce() : { ok: true };
        return jsonResp(enrichOut(out));
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api(
    "/api/rebind-account",
    async (data) => {
      try {
        await collector.rebindToCurrentAccount({
          confirmOwnerRebind: Boolean(data?.confirmOwnerRebind),
        });
        const out = await collector.syncOnce();
        const fullState = buildFullState();
        const conflict = fullState?.accountGuard?.accountConflict;
        if (conflict && conflict.message) {
          return jsonResp({ ok: false, error: conflict.message, state: fullState });
        }
        return jsonResp({ ...out, state: fullState });
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api(
    "/api/retry-identity",
    async () => {
      try {
        const out = await collector.retryIdentityCheck();
        return jsonResp(enrichOut(out));
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api(
    "/api/config",
    async (data) => {
      try {
        collector.saveConfig(data || {});
        const out = await collector.syncOnce();
        return jsonResp(enrichOut(out));
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api("/api/recharge", async (data) => {
    try { return jsonResp(await collector.recharge(data || {})); }
    catch (err) { return jsonResp({ok:false, error:String(err?.message || "暂时无法读取订单")}); }
  }, "POST");

  app.api(
    "/api/confirm-rules",
    async () => {
      try {
        const out = await collector.confirmRules();
        return jsonResp(enrichOut(out));
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api(
    "/api/owner/inspect-member",
    async (data) => {
      try {
        const out = await collector.inspectMember(data || {});
        return jsonResp(enrichOut(out));
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api(
    "/api/owner/ack-alert",
    async (data) => {
      try {
        if (isOwnerInspectActive()) {
          return jsonResp({
            ok: false,
            error: "组长预览组员视角期间不可标记告警已读，请先切回组长本人视角",
            state: buildFullState(),
          });
        }
        const out = await collector.ackOwnerAlert(String(data?.alertId || ""));
        return jsonResp(enrichOut(out));
      } catch (err) {
        return jsonResp({ ok: false, error: String(err?.message || err), state: buildFullState() });
      }
    },
    "POST"
  );

  app.api(
    "/api/unbind",
    () => {
      collector.unbind();
      return jsonResp({ ok: true, state: buildFullState() });
    },
    "POST"
  );

  app.api(
    "/api/update/status",
    () => {
      collector.maybeReloadConfig();
      return jsonResp({
        ok: true,
        meta: updateService.getPluginMeta(),
        update: updateService.getCachedResult(),
        appliedUpdate: updateService.getAppliedUpdate(),
        autoCheckUpdates: collector.config.autoCheckUpdates !== false,
        ignoredUpdateVersion: collector.config.ignoredUpdateVersion || "",
      });
    },
    "GET"
  );

  app.api(
    "/api/update/check",
    async () => {
      collector.maybeReloadConfig();
      const res = await updateService.checkForUpdates({ force: false });
      return jsonResp(res);
    },
    "GET"
  );

  app.api(
    "/api/update/check",
    async (data) => {
      collector.maybeReloadConfig();
      const res = await updateService.checkForUpdates({ force: parseStrictBool(data?.force) });
      return jsonResp(res);
    },
    "POST"
  );

  app.api(
    "/api/update/apply",
    async (data) => {
      try {
        if (isOwnerInspectActive()) {
          return jsonResp({
            ok: false,
            error: "组长预览组员视角期间不可执行一键更新，请先切回组长本人视角",
            state: buildFullState(),
          });
        }
        collector.maybeReloadConfig();
        const res = await updateService.applyUpdate({
          targetVersion: String(data?.targetVersion || "").trim(),
        });
        return jsonResp(enrichOut(res));
      } catch (err) {
        return jsonResp({
          ok: false,
          error: String(err?.message || err),
          rolledBack: Boolean(err?.rolledBack),
          update: updateService.getCachedResult(),
          appliedUpdate: updateService.getAppliedUpdate(),
          state: buildFullState(),
        });
      }
    },
    "POST"
  );

  app.api(
    "/api/update/ignore",
    (data) => {
      const version = String(data?.version || "").trim().replace(/^v/i, "");
      collector.saveConfig({ ignoredUpdateVersion: version });
      return jsonResp({
        ok: true,
        update: updateService.getCachedResult(),
        state: buildFullState(),
      });
    },
    "POST"
  );

  app.api(
    "/api/update/settings",
    (data) => {
      if (data && typeof data.autoCheckUpdates === "boolean") {
        collector.saveConfig({ autoCheckUpdates: data.autoCheckUpdates });
      }
      return jsonResp({
        ok: true,
        state: buildFullState(),
      });
    },
    "POST"
  );

  app.run();
  startSyncLoop();
} else {
  // 独立预览 / 自动化测试模式（仅监听 127.0.0.1，强制精确 Host + 全 API 读写 Token 鉴权 + 请求体限长）
  const requestedPort = Number.isFinite(Number(process.env.MEMBER_LEDGER_PORT))
    ? Number(process.env.MEMBER_LEDGER_PORT)
    : 18946;
  let boundPort = requestedPort;
  const server = http.createServer(async (req, res) => {
    const sendJson = (obj, status = 200) => {
      if (res.writableEnded) return;
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify(obj));
    };

    try {
      const actualPort = server.address()?.port || boundPort;
      if (!isAllowedLoopbackHost(req, actualPort)) {
        return sendJson({ ok: false, error: "非法 Host 请求头（防 DNS Rebinding 保护）" }, 403);
      }

      const u = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);

      if (u.pathname.startsWith("/api/")) {
        if (req.headers["x-panel-token"] !== PANEL_SESSION_TOKEN) {
          return sendJson({ ok: false, error: "会话凭证校验失败（缺少或无效的 X-Panel-Token）" }, 403);
        }
        if (req.method !== "GET" && req.method !== "HEAD" && !isAllowedLoopbackOrigin(req, actualPort)) {
          return sendJson({ ok: false, error: "来源校验失败（防跨站请求保护）" }, 403);
        }
      }

      let body = {};
      if (req.method === "POST") {
        body = await readJsonBodyBounded(req, MAX_PANEL_BODY_BYTES);
      }

      if (u.pathname === "/api/state" && req.method === "GET") {
        const reloaded = collector.maybeReloadConfig();
        if (reloaded) {
          collector
            .tickAccountGuard()
            .then(() => collector.syncOnce())
            .catch(() => {});
        }
        return sendJson(buildFullState());
      }
      if (u.pathname === "/api/sync-now" && req.method === "POST") {
        const out = await collector.syncOnce();
        return sendJson(enrichOut(out));
      }
      if (u.pathname === "/api/profile/select" && req.method === "POST") {
        try {
          const out = await collector.selectProfile(body || {});
          return sendJson(enrichOut(out));
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/profile/add" && req.method === "POST") {
        try {
          const entry = collector.addOrUpdateProfile(body || {}, { selectNew: true });
          const out = await collector.syncOnce();
          return sendJson(enrichOut({ ...out, profileId: entry.profileId }));
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/profile/remove" && req.method === "POST") {
        try {
          collector.removeProfile(String(body?.profileId || ""));
          await collector.tickAccountGuard().catch(() => {});
          return sendJson({ ok: true, state: buildFullState() });
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/owner/inspect-member" && req.method === "POST") {
        try {
          const out = await collector.inspectMember(body || {});
          return sendJson(enrichOut(out), out?.ok === false ? Number(out.status || 400) : 200);
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/owner/ack-alert" && req.method === "POST") {
        if (isOwnerInspectActive()) {
          return sendJson(
            {
              ok: false,
              error: "组长预览组员视角期间不可标记告警已读，请先切回组长本人视角",
              state: buildFullState(),
            },
            403
          );
        }
        try {
          const out = await collector.ackOwnerAlert(String(body?.alertId || ""));
          return sendJson(enrichOut(out));
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/pause-toggle" && req.method === "POST") {
        try {
          collector.setManualPaused(Boolean(body?.paused), String(body?.profileId || "").trim());
          await collector.tickAccountGuard().catch(() => {});
          const out = collector._isConfigured() ? await collector.syncOnce() : { ok: true };
          return sendJson(enrichOut(out));
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/rebind-account" && req.method === "POST") {
        try {
          await collector.rebindToCurrentAccount({
            confirmOwnerRebind: Boolean(body?.confirmOwnerRebind),
          });
          const out = await collector.syncOnce();
          const fullState = buildFullState();
          const conflict = fullState?.accountGuard?.accountConflict;
          if (conflict && conflict.message) {
            return sendJson({ ok: false, error: conflict.message, state: fullState }, 409);
          }
          return sendJson({ ...out, state: fullState });
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/retry-identity" && req.method === "POST") {
        try {
          const out = await collector.retryIdentityCheck();
          return sendJson(enrichOut(out));
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/config" && req.method === "POST") {
        try {
          collector.saveConfig(body);
          const out = await collector.syncOnce();
          return sendJson(enrichOut(out));
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/recharge" && req.method === "POST") {
        try { return sendJson(await collector.recharge(body)); }
        catch (err) { return sendJson({ok:false, error:String(err?.message || "暂时无法读取订单")}, 400); }
      }
      if (u.pathname === "/api/confirm-rules" && req.method === "POST") {
        try {
          const out = await collector.confirmRules();
          return sendJson(enrichOut(out));
        } catch (err) {
          return sendJson({ ok: false, error: String(err?.message || err), state: buildFullState() }, 400);
        }
      }
      if (u.pathname === "/api/unbind" && req.method === "POST") {
        collector.unbind();
        return sendJson({ ok: true, state: buildFullState() });
      }
      if (u.pathname === "/api/update/status" && req.method === "GET") {
        collector.maybeReloadConfig();
        return sendJson({
          ok: true,
          meta: updateService.getPluginMeta(),
          update: updateService.getCachedResult(),
          appliedUpdate: updateService.getAppliedUpdate(),
          autoCheckUpdates: collector.config.autoCheckUpdates !== false,
          ignoredUpdateVersion: collector.config.ignoredUpdateVersion || "",
        });
      }
      if (u.pathname === "/api/update/check" && req.method === "GET") {
        const forceParam = u.searchParams.get("force");
        if (forceParam === "1" || forceParam === "true") {
          return sendJson({ ok: false, error: "强制检查更新请使用 POST /api/update/check" }, 405);
        }
        collector.maybeReloadConfig();
        return sendJson(await updateService.checkForUpdates({ force: false }));
      }
      if (u.pathname === "/api/update/check" && req.method === "POST") {
        collector.maybeReloadConfig();
        return sendJson(await updateService.checkForUpdates({ force: parseStrictBool(body?.force) }));
      }
      if (u.pathname === "/api/update/apply" && req.method === "POST") {
        if (isOwnerInspectActive()) {
          return sendJson(
            {
              ok: false,
              error: "组长预览组员视角期间不可执行一键更新，请先切回组长本人视角",
              state: buildFullState(),
            },
            403
          );
        }
        collector.maybeReloadConfig();
        try {
          const res = await updateService.applyUpdate({
            targetVersion: String(body?.targetVersion || "").trim(),
          });
          return sendJson(enrichOut(res));
        } catch (err) {
          return sendJson(
            {
              ok: false,
              error: String(err?.message || err),
              rolledBack: Boolean(err?.rolledBack),
              update: updateService.getCachedResult(),
              appliedUpdate: updateService.getAppliedUpdate(),
              state: buildFullState(),
            },
            400
          );
        }
      }
      if (u.pathname === "/api/update/ignore" && req.method === "POST") {
        const version = String(body?.version || "").trim().replace(/^v/i, "");
        collector.saveConfig({ ignoredUpdateVersion: version });
        return sendJson({ ok: true, update: updateService.getCachedResult(), state: buildFullState() });
      }
      if (u.pathname === "/api/update/settings" && req.method === "POST") {
        if (typeof body?.autoCheckUpdates === "boolean") {
          collector.saveConfig({ autoCheckUpdates: body.autoCheckUpdates });
        }
        return sendJson({ ok: true, state: buildFullState() });
      }

      if (u.pathname === "/" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
        });
        res.end(readPanelHtml(true));
        return;
      }

      return sendJson({ ok: false, error: "Not Found" }, 404);
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
      return sendJson({ ok: false, error: String(err?.message || err) }, status);
    }
  });
  server.listen(requestedPort, "127.0.0.1", () => {
    boundPort = server.address()?.port || requestedPort;
    console.log(JSON.stringify({ ok: true, mode: "standalone_member_preview", url: `http://127.0.0.1:${boundPort}`, port: boundPort }));
  });
  startSyncLoop();
}
