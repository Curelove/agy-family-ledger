const $ = (id) => document.getElementById(id);
const yuan = (fen) => "¥" + ((Number(fen) || 0) / 100).toFixed(2);
const pct = (v) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(1) + "%" : "--");
const consoleToken = document.querySelector('meta[name="console-token"]')?.content || "";

const STORAGE_ACTIVE_GROUP_KEY = "agy_family_ledger_active_group_id";
let activeGroupId = (() => {
  try {
    return localStorage.getItem(STORAGE_ACTIVE_GROUP_KEY) || "default";
  } catch {
    return "default";
  }
})();
const DEFAULT_RELEASES_URL = "https://github.com/Curelove/agy-family-ledger/releases";
let currentGroups = [];
let currentHostPluginHealth = null;
let currentTemplates = [];
let templatesLoadState = "loading"; // 'loading' | 'ok' | 'error'
let templatesLoadError = "";
let editingTemplateId = "";
let activeApplyState = null;
let activeRenameGroupId = "";
let currentDash = null;
let currentConsoleCfg = null;
let activeTopupTarget = null;
let activeLockTarget = null;
let activeInviteInfo = null;
let pendingSharedAccountHash = "";
let expandedMemberIds = new Set();
let currentUpdateMeta = null;
let currentUpdateInfo = null;
let consoleAutoCheckUpdates = true;
let consoleStartupUpdateChecked = false;
let dashboardReqSeq = 0;
let settingsFormDirty = false;
let draftBase = null;
let savingRules = false;
let dashboardSource = null;
let addingToGroup = null;
let dashboardReady = false;
let isolationFormDirty = false;
let consoleCfgFormDirty = false;

function nonNegNumOrDefault(val, defVal) {
  if (val === undefined || val === null || val === "") return defVal;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : defVal;
}

function normalizeThirdPartyPricingMode(raw) {
  return String(raw || "").trim().toLowerCase() === "linked_gemini" ? "linked_gemini" : "flat";
}

function normalizeOwnerReclaimHours(val) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || n < 1) return 24;
  return Math.min(72, n);
}

function normalizeOwnerReclaimThresholdPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 1) return 20;
  return Math.round(Math.min(95, n) * 10) / 10;
}

function normalizePctLimit(val, max = 100) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(max, Math.max(0, n)) * 10) / 10;
}

function fmtPctLabel(v) {
  const n = Number(v) || 0;
  return Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`;
}

function fmtFenPerPct(fen) {
  return `¥${((Number(fen) || 0) / 100).toFixed(2)}/1%`;
}

function fmtAlertKindBadge(kind) {
  const k = String(kind || "").trim().toLowerCase();
  if (k === "owner_quota_reclaim") return { label: "末期余量回收", cls: "reclaim" };
  if (k === "tier_degraded") return { label: "账号降档暂停", cls: "warn" };
  if (k === "member_cap_reached") return { label: "单人超上限参考", cls: "warn" };
  if (k === "pool_violation" || k === "rule_violation_3p") return { label: "3P 使用违规", cls: "danger" };
  if (k === "plugin_integrity") return { label: "插件待核对", cls: "warn" };
  if (k === "blackhole_critical") return { label: "严重未统计掉量", cls: "danger" };
  if (k === "blackhole_warn") return { label: "未统计掉量提醒", cls: "warn" };
  if (k === "low_balance") return { label: "余额偏低", cls: "warn" };
  if (k === "rule_change") return { label: "规则变更", cls: "info" };
  if (k === "quota_reset") return { label: "配额重置", cls: "info" };
  return null;
}

function sanitizeGithubUpdateUrl(rawUrl, fallbackUrl = DEFAULT_RELEASES_URL) {
  const s = String(rawUrl || "").trim();
  if (!s) return fallbackUrl;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") return fallbackUrl;
    if (u.username || u.password) return fallbackUrl;
    const host = u.hostname.toLowerCase();
    if (
      host !== "github.com" &&
      host !== "objects.githubusercontent.com" &&
      host !== "release-assets.githubusercontent.com"
    ) {
      return fallbackUrl;
    }
    return u.toString();
  } catch {
    return fallbackUrl;
  }
}

function setActiveGroupId(gid) {
  activeGroupId = String(gid || "default").trim() || "default";
  try {
    localStorage.setItem(STORAGE_ACTIVE_GROUP_KEY, activeGroupId);
  } catch {}
}

function withGroupQuery(url, gid = activeGroupId) {
  const cleanGid = String(gid || "default").trim() || "default";
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}groupId=${encodeURIComponent(cleanGid)}`;
}

function fmtShortClock(ms) {
  const n = Number(ms || 0);
  if (!n || !Number.isFinite(n)) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function fmtQuotaAuthorityLabel(auth) {
  if (auth === "owner_only") return "仅组长同步水位";
  if (auth === "all_members") return "全员均可上报水位";
  return "组长为主 · 离线自动接管";
}

function fmtQuotaSourceSummary(qs) {
  const state = String(qs?.state || "idle");
  const clock = fmtShortClock(qs?.lastCapturedAtMs);
  if (state === "owner_active") {
    if (qs?.reporterRole === "co_owner") {
      const who = String(qs?.reporterName || "").trim();
      const label = who ? `组长小号 ${who} 实时同步` : "组长小号实时同步";
      return {
        dotCls: "source-dot owner",
        text: clock ? `水位来源：${label}（${clock}）` : `水位来源：${label}`,
      };
    }
    return {
      dotCls: "source-dot owner",
      text: clock ? `水位来源：组长实时同步（${clock}）` : "水位来源：组长实时同步",
    };
  }
  if (state === "member_failover") {
    const who = String(qs?.reporterName || "已验真成员").trim();
    return {
      dotCls: "source-dot failover",
      text: clock ? `水位来源：组员 ${who} 接管同步中（${clock}）` : `水位来源：组员 ${who} 接管同步中`,
    };
  }
  if (state === "owner_paused") {
    const pauseReason =
      qs?.ownerCollectionStatus === "paused_tier_degraded"
        ? "组长已降档为 Free（可能送中）"
        : qs?.ownerCollectionStatus === "paused_manual"
          ? "组长已手动暂停"
          : qs?.ownerCollectionStatus === "paused_identity_unavailable"
            ? "组长本地接口未连通"
            : "组长已切号暂停";
    const waitTarget =
      qs?.ownerCollectionStatus === "paused_tier_degraded"
        ? "等待组长小号或已验真成员接管"
        : "等待已验真成员接管";
    const suffix = clock ? ` · 上次水位 ${clock}` : "";
    return {
      dotCls: "source-dot",
      text: `水位来源：${pauseReason} · ${waitTarget}${suffix}`,
    };
  }
  if (clock) {
    return {
      dotCls: "source-dot",
      text: `水位来源：全组离线 · 停留在 ${clock}`,
    };
  }
  return {
    dotCls: "source-dot",
    text: "等待组长或已验真成员首次同步水位",
  };
}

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

function sha256HexFallback(str) {
  const bytes = new TextEncoder().encode(String(str ?? ""));
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("");
}

/**
 * 在浏览器本地计算账号 20 位短指纹（明文邮箱永不离开浏览器）
 */
async function computeAccountFingerprintLocal(rawEmail = "") {
  const clean = String(rawEmail || "").trim().toLowerCase();
  if (!clean || !clean.includes("@")) return "";
  const input = `agy-family-ledger:acct:v1:${clean}`;
  try {
    if (globalThis.crypto?.subtle?.digest) {
      const bytes = new TextEncoder().encode(input);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
        .join("")
        .slice(0, 20);
    }
  } catch {}
  return sha256HexFallback(input).slice(0, 20);
}

function fmtCollectionStatusLabel(status) {
  if (status === "pending_join") return "待入组中（个人消耗不计入本组）";
  if (status === "paused_account_mismatch") return "切号已暂停";
  if (status === "paused_manual") return "手动已暂停";
  if (status === "paused_identity_unavailable") return "本地接口未连通";
  if (status === "paused_tier_degraded") return "账号降档暂停（Free 个人池已隔离）";
  return "活跃统计中";
}

function fmtTierBadge(tier) {
  if (tier === "ultra") return "Ultra";
  if (tier === "pro") return "Pro";
  if (tier === "free") return "Free";
  return "";
}

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove("show"), 3200);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTime(iso) {
  if (!iso) return "尚未同步";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--";
  return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function fmtReset(iso) {
  if (!iso) return "等待组长或已验真成员首次同步";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "重置时间待同步";
  return "下次重置：" + d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function fmt5hPct(weeklySnap, h5Snap) {
  if (weeklySnap && Number.isFinite(Number(weeklySnap.remainingPct)) && Number(weeklySnap.remainingPct) <= 0.001) {
    return "周限已满";
  }
  if (!h5Snap || h5Snap.remainingPct === null || h5Snap.remainingPct === undefined) return "--";
  const nowMs = Date.now();
  const h5ResetMs = h5Snap.resetAt ? Date.parse(h5Snap.resetAt) : NaN;
  const wCapMs = Number(weeklySnap?.capturedAtMs || 0);
  const h5CapMs = Number(h5Snap.capturedAtMs || 0);
  if (Number.isFinite(h5ResetMs) && h5ResetMs < nowMs - 5 * 60_000 && wCapMs > h5CapMs + 5 * 60_000) {
    return "待刷新";
  }
  return pct(h5Snap.remainingPct);
}

async function api(url, opts = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(consoleToken ? { "X-Console-Token": consoleToken } : {}),
    ...(opts.headers || {}),
  };
  const resp = await fetch(url, { ...opts, headers });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data?.ok === false) {
    throw new Error(data?.error || `请求失败 (${resp.status})`);
  }
  return data;
}

function isPrepaidMode() {
  const s = currentDash?.settings || {};
  return s.ledger_mode === "prepaid";
}

function renderGroupRail(groups) {
  const activeGroups = (groups || []).filter((g) => g.status !== "archived");
  const archivedGroups = (groups || []).filter((g) => g.status === "archived");

  const tabsEl = $("group-rail-tabs");
  if (tabsEl) {
    if (activeGroups.length === 0) {
      tabsEl.innerHTML = `<button type="button" class="group-tab active" role="tab" aria-selected="true"><span class="group-tab-name">默认家庭组</span></button>`;
    } else {
      tabsEl.innerHTML = activeGroups
        .map((g) => {
          const isCur = g.id === activeGroupId;
          const hasPct = typeof g.geminiWeeklyPct === "number" && Number.isFinite(g.geminiWeeklyPct);
          const pctText = hasPct ? `${g.geminiWeeklyPct.toFixed(0)}%` : "待同步";
          const lowCls = hasPct && g.geminiWeeklyPct <= 20 ? "low" : "";
          const unreadDot =
            Number(g.unackedAlertCount || 0) > 0
              ? `<span class="group-tab-dot" title="${Number(g.unackedAlertCount)} 条未读异常" aria-label="有未读异常"></span>`
              : "";
          return `
            <button type="button" class="group-tab ${isCur ? "active" : ""}" data-select-group="${escapeHtml(g.id)}" role="tab" aria-selected="${isCur ? "true" : "false"}" title="${escapeHtml(g.name)}">
              <span class="group-tab-name">${escapeHtml(g.name)}</span>
              <span class="group-tab-pct ${lowCls}">${pctText}</span>
              ${unreadDot}
            </button>`;
        })
        .join("");
    }
  }

  const syncLbl = $("btn-sync-all-owners-label");
  if (syncLbl) {
    syncLbl.textContent =
      activeGroups.length > 1
        ? `同步全部 ${activeGroups.length} 组组长档案`
        : "同步全部组长档案到本机";
  }

  // 更新「设置 -> 家庭组归档与恢复」面板
  const badge = $("grp-manage-id-badge");
  if (badge) badge.textContent = activeGroupId;
  const archiveBtn = $("btn-archive-current-group");
  if (archiveBtn) {
    archiveBtn.hidden = activeGroups.length <= 1;
  }
  const archBox = $("archived-groups-box");
  const archList = $("archived-groups-list");
  if (archBox && archList) {
    if (archivedGroups.length === 0) {
      archBox.hidden = true;
      archList.innerHTML = "";
    } else {
      archBox.hidden = false;
      archList.innerHTML = archivedGroups
        .map(
          (g) => `
          <div class="archived-group-row">
            <div>
              <strong>${escapeHtml(g.name)}</strong>
              <div class="archived-group-meta">组 ID：${escapeHtml(g.id)} · ${Number(g.memberCount || 0)} 名成员</div>
            </div>
            <button type="button" class="btn-soft" data-restore-group="${escapeHtml(g.id)}">恢复显示</button>
          </div>`
        )
        .join("");
    }
  }
}

function renderMemberList(members) {
  const el = $("member-list");
  if (!members || members.length === 0) {
    el.innerHTML = '<div class="empty-box">暂无成员记录，点击右上角「添加成员」即可生成绑定码。</div>';
    return;
  }

  const prepaid = isPrepaidMode();

  el.innerHTML = members
    .map((m) => {
      const isOpen = expandedMemberIds.has(m.id);
      const isPrimaryOwner = m.role === "owner";
      const isCoOwner = m.role === "co_owner";
      const isOwnerLike = isPrimaryOwner || isCoOwner;
      const isPaused = m.status === "paused";
      const isArchived = m.status === "archived";
      const isPendingJoin = !isPrimaryOwner && !isArchived && m.joinStage === "pending_join";
      const gPct = m.temporaryPricing?.status === "active" ? String(m.temporaryPricing.usedPct) : (m.week?.geminiPct || 0).toFixed(1);
      const pPct = (m.week?.thirdPartyPct || 0).toFixed(1);
      const h5G = Number(m.recent5h?.geminiSharePct || 0);
      const h5P = Number(m.recent5h?.thirdPartySharePct || 0);
      const weekTotalCost = (m.week?.geminiChargeFen || 0) + (m.week?.thirdPartyChargeFen || 0);
      const lowCls = prepaid && !isOwnerLike && !isArchived && !isPendingJoin && m.isLowBalance ? "low-bal" : "";
      const pendCls = isPendingJoin ? "pending-join" : "";
      const archCls = isArchived ? "archived" : "";

      const l3p = m.week?.linked3p?.enabled ? m.week.linked3p : null;
      const linkedRowSubHtml =
        prepaid && !isOwnerLike && l3p && Number(m.week?.thirdPartyPct || 0) > 0
          ? `<div class="balance-sub-linked">3P 补贴 ${Number(l3p.subsidizedPct || 0).toFixed(1)}% · 超出 ${Number(l3p.overPct || 0).toFixed(1)}%</div>`
          : "";

      let rightMetricHtml = "";
      if (isPendingJoin) {
        rightMetricHtml = `<div class="balance-amt">待入组</div><div class="balance-cap">个人消耗不计入本组</div>`;
      } else if (prepaid) {
        rightMetricHtml = isOwnerLike
          ? `<div class="balance-amt">Gemini ${gPct}% · 3P ${pPct}%</div><div class="balance-cap">${isCoOwner ? "组长小号免计费" : "组长免计费"}</div>`
          : `<div class="balance-amt ${m.isLowBalance ? "low" : ""}">${yuan(m.balanceFen)}</div><div class="balance-cap">本周期 ${yuan(weekTotalCost)}</div>${linkedRowSubHtml}`;
      } else {
        rightMetricHtml = `<div class="balance-amt">Gemini ${gPct}% · 3P ${pPct}%</div><div class="balance-cap">本周期用量</div>`;
      }

      // 单行按钮严格控制在 <= 2 个
      let quickOpsHtml = "";
      if (isPrimaryOwner) {
        quickOpsHtml = `<button class="btn-soft" data-op="install-owner">装到本机</button>`;
      } else if (isArchived) {
        quickOpsHtml = `<span class="role-tag muted">已停用归档</span>`;
      } else if (isCoOwner) {
        quickOpsHtml = isPendingJoin
          ? `
            <button class="btn-pine-soft" data-op="confirm-joined" data-id="${escapeHtml(m.id)}" data-name="${escapeHtml(m.name)}">确认已入组</button>
            <button class="btn-soft" data-op="install-owner">装到本机</button>
          `
          : `
            <button class="btn-soft" data-op="install-owner">装到本机</button>
            <button class="btn-soft" data-op="account-lock" data-id="${escapeHtml(m.id)}">账号锁</button>
          `;
      } else if (isPendingJoin) {
        quickOpsHtml = `
          <button class="btn-pine-soft" data-op="confirm-joined" data-id="${escapeHtml(m.id)}" data-name="${escapeHtml(m.name)}">确认已入组</button>
          <button class="btn-soft" data-op="invite" data-id="${escapeHtml(m.id)}">邀请绑定</button>
        `;
      } else if (prepaid) {
        quickOpsHtml = `
          <button class="btn-soft" data-op="topup" data-id="${escapeHtml(m.id)}">记录余额</button>
          <button class="btn-soft" data-op="invite" data-id="${escapeHtml(m.id)}">邀请绑定</button>
        `;
      } else {
        quickOpsHtml = `<button class="btn-soft" data-op="invite" data-id="${escapeHtml(m.id)}">邀请绑定</button>`;
      }

      const tags = [];
      const integrity = m.integrity || { status: "unverified" };
      const verification = ({ ok: "文件自检一致", mismatch: "插件文件不符", missing: "缺少自检报告",
        unreadable: "程序读取异常" })[integrity.status] || "未校验";
      if (!isArchived && m.lastSeenAt) {
        const tone = integrity.status === "unverified" ? "muted" : integrity.status === "ok" ? "pine" : "warn";
        tags.push(`<span class="role-tag ${tone}" title="${escapeHtml(integrity.reason || "自检结果仅供核对")}">${verification}</span>`);
      }
      const offer = m.temporaryPricing;
      if (offer && !isOwnerLike && !isArchived && offer.status !== "expired") tags.push('<span class="role-tag pine">入组当周临时价</span>');
      if (isPrimaryOwner) tags.push('<span class="role-tag">我自己</span>');
      if (isCoOwner) tags.push('<span class="role-tag pine">组长小号</span>');
      if (isPendingJoin) tags.push('<span class="role-tag">待入组</span>');
      if (isPaused) tags.push('<span class="role-tag warn">已暂停</span>');
      if (!isArchived && !isPendingJoin && m.collectionStatus === "paused_tier_degraded") {
        tags.push('<span class="role-tag warn">降档暂停(Free)</span>');
      } else if (!isArchived && !isPendingJoin && m.collectionStatus === "paused_account_mismatch") {
        tags.push('<span class="role-tag pine">切号暂停</span>');
      } else if (!isArchived && !isPendingJoin && m.collectionStatus === "paused_manual") {
        tags.push('<span class="role-tag muted">手动暂停</span>');
      } else if (!isArchived && !isPendingJoin && m.collectionStatus === "paused_identity_unavailable") {
        tags.push('<span class="role-tag warn">接口未连通</span>');
      }
      if (!isArchived && Number(m.onlineDeviceCount || 0) > 1) {
        tags.push(`<span class="role-tag pine">${Number(m.onlineDeviceCount)} 台设备</span>`);
      }
      if (!isArchived && m.isLegacyClient) {
        tags.push(`<span class="role-tag muted" title="升级到 v1.11.0 后支持组长小号、Free 降档保护、切号防混账与一键安全更新">v${escapeHtml(m.lastClientVersion)}</span>`);
      }
      if (!isArchived && m.needsRuleConfirm) tags.push('<span class="role-tag warn">待确认新规则</span>');
      if (!isArchived && m.poolViolated) tags.push('<span class="role-tag warn">误用 3P</span>');
      if (!isArchived && m.capReached) tags.push('<span class="role-tag warn">已达上限参考</span>');

      const h5Parts = [];
      if (h5G > 0) h5Parts.push(`Gemini ${h5G.toFixed(0)}%`);
      if (h5P > 0) h5Parts.push(`3P ${h5P.toFixed(0)}%`);
      const req5hCount = Math.max(0, Math.floor(Number(m.recent5h?.requests5h || 0) || 0));
      const req7dCount = Math.max(0, Math.floor(Number(m.requests7d || 0) || 0));
      const h5Desc = isPendingJoin
        ? "待入组期间不计入本组"
        : h5Parts.length
          ? `${h5Parts.join(" · ")}（${req5hCount} 次）`
          : "近 5 小时暂无记录";

      const lockDesc = m.boundAccountHash
        ? `#${m.boundAccountHash.slice(0, 8)}…（${m.boundAccountLockedByAdmin ? "组长预锁" : "自动锁定"}）`
        : "尚未锁定（首次同步自动锁定）";
      const tierStr = fmtTierBadge(m.accountTier);
      const probe = m.joinProbe || {};
      const probeTierStr = fmtTierBadge(probe.latestTier || m.accountTier || "");
      let subLineText = `最近同步：${fmtTime(m.lastSeenAt)}${m.note ? " · " + m.note : ""}`;
      if (isPendingJoin) {
        if (probe.latestTier || probe.latestResetAt || m.lastSeenAt) {
          const tierPart = probeTierStr ? `当前号 ${probeTierStr}` : "已连线待命";
          subLineText = `待命探测中（${tierPart}）· 拉入家庭组后自动起算${m.note ? " · " + m.note : ""}`;
        } else {
          subLineText = `等待成员安装插件并粘贴待入组绑定码${m.note ? " · " + m.note : ""}`;
        }
      }

      const devicesList = Array.isArray(m.devices) ? m.devices : [];
      const devicePillsHtml = devicesList.length
        ? `<div class="device-pills">${devicesList
            .slice(0, 4)
            .map((d) => {
              const stLabel =
                d.collectionStatus === "pending_join"
                  ? "待入组"
                  : d.collectionStatus === "paused_tier_degraded"
                    ? "降档暂停"
                    : d.collectionStatus === "paused_account_mismatch"
                      ? "切号暂停"
                      : d.collectionStatus === "paused_manual"
                        ? "手动暂停"
                        : d.online
                          ? "在线"
                          : "离线";
              return `<span class="device-pill ${d.online ? "on" : ""}" title="${escapeHtml(d.deviceId)}">设备 #${escapeHtml(d.deviceId.slice(-4))} · ${stLabel}</span>`;
            })
            .join("")}</div>`
        : "";
      const legacyHint = m.isLegacyClient
        ? `<span>客户端 <strong>v${escapeHtml(m.lastClientVersion)}</strong>（升级后支持切号防混账与自动入组检测）</span>`
        : "";
      const probeDrawerHtml = isPendingJoin
        ? `<span>待入组探针：<strong>${escapeHtml(
            probe.latestTier || probe.latestResetAt
              ? `${probeTierStr || "未识别档位"}${probe.latestResetAt ? " · 重置 " + fmtTime(probe.latestResetAt) : ""}`
              : "等待首次心跳回报"
          )}</strong></span>`
        : m.joinedAtMs > 0
          ? `<span>入组起算：<strong>${escapeHtml(fmtTime(new Date(m.joinedAtMs).toISOString()))}</strong></span>`
          : "";

      return `
        <article class="member-card ${lowCls} ${pendCls} ${archCls} ${isOpen ? "open" : ""}" data-member-id="${escapeHtml(m.id)}">
          <div class="member-row" data-toggle-member="${escapeHtml(m.id)}">
            <div class="member-left">
              <span class="presence-dot ${m.online ? "on" : ""}" title="${m.online ? "插件在线" : "未在线"}"></span>
              <div class="member-ident">
                <div class="member-name-line">
                  <span>${escapeHtml(m.name)}</span>
                  ${tags.join("")}
                </div>
                <div class="member-sub">${escapeHtml(subLineText)}</div>
              </div>
            </div>
            <div class="member-right">
              <div class="balance-block">${rightMetricHtml}</div>
              <div class="member-quick-ops">${quickOpsHtml}</div>
            </div>
          </div>

          <div class="member-drawer">
            <div class="drawer-grid">
              <div class="drawer-cell">
                <div class="dk">本周期 Gemini 用量</div>
                <div class="dv">${gPct}%${prepaid && !isOwnerLike ? "（" + yuan(m.week?.geminiChargeFen) + "）" : ""}</div>
              </div>
              <div class="drawer-cell">
                <div class="dk">本周期 Claude 3P 用量</div>
                <div class="dv">${pPct}%${prepaid && !isOwnerLike ? "（" + yuan(m.week?.thirdPartyChargeFen) + "）" : ""}</div>
                ${
                  l3p && !isOwnerLike
                    ? `<div class="dv-sub">补贴 ${Number(l3p.subsidizedPct || 0).toFixed(1)}%（${yuan(l3p.subFenPerPct)}/1%） · 超出 ${Number(l3p.overPct || 0).toFixed(1)}%（${yuan(l3p.overFenPerPct)}/1%） · 关联 Gemini ${Number(l3p.linkedGeminiPct || 0).toFixed(1)}%</div>`
                    : ""
                }
              </div>
              <div class="drawer-cell">
                <div class="dk">近 5 小时活跃参考</div>
                <div class="dv">${escapeHtml(h5Desc)}</div>
              </div>
            </div>
            <div class="drawer-meta-strip">
              <span>账号锁：<strong>${escapeHtml(lockDesc)}</strong>${tierStr ? ` · ${escapeHtml(tierStr)}` : ""}</span>
              <span>采集状态：<strong>${escapeHtml(fmtCollectionStatusLabel(m.collectionStatus))}</strong></span>
              ${m.lastSeenAt ? `<span>上次插件自检 <strong>${verification}</strong> · ${escapeHtml(integrity.reason || "未提供校验信息")}${integrity.checkedAt ? " · " + escapeHtml(fmtTime(integrity.checkedAt)) : ""}。仅供核对，离线或旧版不能据此判断为篡改。</span>` : ""}
              ${offer && !isOwnerLike ? `<span><strong>${offer.status === "expired" ? "临时价已结束" : "入组当周总价"}</strong> · 低于 ${offer.lowerPct}% ${yuan(offer.lowFen)}，${offer.lowerPct}%–${offer.upperPct}% ${yuan(offer.midFen)}，超过 ${offer.upperPct}% ${yuan(offer.highFen)} · 累计 ${offer.usedPct}% · 已扣 ${yuan(offer.chargedFen)}</span>` : ""}
              ${probeDrawerHtml}
              ${devicesList.length > 0 ? `<span>设备：${Number(m.onlineDeviceCount || 0)} / ${devicesList.length} 台</span>` : ""}
              ${devicePillsHtml}
              ${legacyHint}
            </div>
            <div class="drawer-token-bar">
              <span class="token-code">规则已确认 v${Number(m.acceptedRuleVersion || 1)} · 近 7 天 ${req7dCount} 次请求${m.lastClientVersion ? ` · v${escapeHtml(m.lastClientVersion)}` : ""}</span>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${isPendingJoin && offersAvailable() && !isOwnerLike && !m.lastSeenAt && m.status === "active" ? `<button class="btn-soft" data-op="edit-offer" data-id="${escapeHtml(m.id)}">调整临时价</button>` : ""}
                ${isPendingJoin ? `<button class="btn-pine-soft" data-op="confirm-joined" data-id="${escapeHtml(m.id)}" data-name="${escapeHtml(m.name)}">确认已入组</button>` : ""}
                ${isPendingJoin && prepaid && !isOwnerLike ? `<button class="btn-soft" data-op="topup" data-id="${escapeHtml(m.id)}">记录余额</button>` : ""}
                ${!isArchived ? `<button class="btn-soft" data-op="invite" data-id="${escapeHtml(m.id)}">查看绑定码</button>` : ""}
                ${!isArchived ? `<button class="btn-soft" data-op="account-lock" data-id="${escapeHtml(m.id)}">账号锁</button>` : ""}
                ${!isPrimaryOwner && !isArchived ? `<button class="btn-soft" data-op="set-role" data-role="${isCoOwner ? "member" : "co_owner"}" data-id="${escapeHtml(m.id)}" data-name="${escapeHtml(m.name)}">${isCoOwner ? "转为普通成员" : "设为组长小号"}</button>` : ""}
                ${!isPrimaryOwner && !isArchived ? `<button class="btn-soft" data-op="toggle-pause" data-id="${escapeHtml(m.id)}" data-paused="${isPaused ? "1" : "0"}">${isPaused ? "恢复同步" : "暂停同步"}</button>` : ""}
                ${!isPrimaryOwner && !isArchived ? `<button class="btn-soft" data-op="rotate-token" data-id="${escapeHtml(m.id)}" data-name="${escapeHtml(m.name)}">重置绑定码</button>` : ""}
                ${!isPrimaryOwner && !isArchived ? `<button class="btn-danger-soft" data-op="delete" data-id="${escapeHtml(m.id)}" data-name="${escapeHtml(m.name)}">停用移除</button>` : ""}
              </div>
            </div>
          </div>
        </article>
      `;
    })
    .join("");
}

function renderActivityFeed(dash) {
  const prepaid = isPrepaidMode();
  const items = [];
  if (prepaid) {
    for (const t of (dash.recentTransactions || []).slice(0, 8)) {
      items.push({
        ts: Date.parse(t.created_at) || 0,
        title: `${t.member_name || t.member_id} · ${t.kind === "topup" ? "补充余额" : "余额调整"}`,
        meta: `${fmtTime(t.created_at)}${t.note ? " · " + t.note : ""}`,
        amt: (t.amount_fen >= 0 ? "+" : "") + yuan(t.amount_fen),
        cls: t.amount_fen >= 0 ? "pos" : "neg",
      });
    }
  }
  for (const a of (dash.recentAllocations || []).slice(0, 12)) {
    const chargeFen = Number(a.charge_fen || 0);
    const isRebate = chargeFen < 0 || String(a.id || "").startsWith("3p_rebate:");
    const pricingNote = String(a.pricing_note || "").trim();
    if (isRebate) {
      if (!prepaid) continue;
      items.push({
        ts: Date.parse(a.created_at) || a.slice_start_ms || 0,
        title: `${a.member_name || a.member_id} · Claude 3P 联动补贴退差返还`,
        meta: `${fmtTime(a.created_at)} · ${pricingNote || "补用 Gemini 触发前期 3P 补贴退差"}`,
        amt: "+" + yuan(Math.abs(chargeFen)),
        cls: "pos",
      });
    } else {
      const poolText = a.pool_key === "3p" ? "Claude 3P" : "Gemini";
      items.push({
        ts: a.slice_start_ms || Date.parse(a.created_at) || 0,
        title: `${a.member_name || a.member_id} · ${poolText} ${Number(a.attributed_pct || 0).toFixed(2)}%`,
        meta: `${fmtTime(a.created_at)} · 当次总池降 ${Number(a.pool_drop_pct || 0).toFixed(2)}%（占 ${(Number(a.member_share_ratio || 0) * 100).toFixed(0)}%）${pricingNote ? " · " + pricingNote : ""}`,
        amt: prepaid && chargeFen > 0 ? "-" + yuan(chargeFen) : Number(a.attributed_pct || 0).toFixed(2) + "%",
        cls: "neg",
      });
    }
  }
  items.sort((a, b) => b.ts - a.ts);

  const el = $("activity-feed");
  if (items.length === 0) {
    el.innerHTML = '<div class="empty-box">暂无用量变动记录。</div>';
    return;
  }
  el.innerHTML = items
    .slice(0, 8)
    .map(
      (x) => `
      <div class="feed-item">
        <div class="feed-left">
          <div class="feed-title">${escapeHtml(x.title)}</div>
          <div class="feed-meta">${escapeHtml(x.meta)}</div>
        </div>
        <div class="feed-amt ${x.cls}">${escapeHtml(x.amt)}</div>
      </div>`
    )
    .join("");
}

function renderTxTable(txs) {
  const body = $("tx-table-body");
  if (!txs || txs.length === 0) {
    body.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:18px;">暂无余额变动记录</td></tr>';
    return;
  }
  body.innerHTML = txs
    .map(
      (t) => `
      <tr>
        <td>${escapeHtml(fmtTime(t.created_at))}</td>
        <td>${escapeHtml(t.member_name || t.member_id)}</td>
        <td>${t.kind === "topup" ? "补充余额" : t.kind === "refund" ? "退款" : "调整"}</td>
        <td class="num" style="color:${t.amount_fen >= 0 ? "var(--leaf)" : "var(--vermilion)"}">${t.amount_fen >= 0 ? "+" : ""}${yuan(t.amount_fen)}</td>
        <td class="num">${yuan(t.balance_after_fen)}</td>
        <td>${escapeHtml(t.note || "—")}</td>
      </tr>`
    )
    .join("");
}

function renderRuleChanges(list) {
  const box = $("rule-history-box");
  const el = $("rule-history-list");
  $("history-empty").hidden = Boolean(list?.length);
  if (!list || list.length === 0) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  el.innerHTML = list
    .slice(0, 6)
    .map(
      (r) => `
      <div class="rule-history-item">
        <div><strong>v${Number(r.rule_version)}</strong> · ${escapeHtml(r.next_summary)}</div>
        ${r.note ? `<div class="rule-history-meta" style="color:var(--ink-soft);">变更说明：${escapeHtml(r.note)}</div>` : ""}
        <div class="rule-history-meta">${escapeHtml(fmtTime(r.created_at))} · 原为：${escapeHtml(r.prev_summary)}</div>
      </div>`
    )
    .join("");
}

function renderAlerts(alerts) {
  const el = $("alert-list");
  if (!alerts || alerts.length === 0) {
    el.innerHTML = '<div class="empty-box">目前全组状态正常，没有未处理的提醒或异常记录。</div>';
    return;
  }
  el.innerHTML = alerts
    .map((a) => {
      const badge = fmtAlertKindBadge(a.kind);
      const badgeHtml = badge
        ? `<span class="alert-kind-tag ${escapeHtml(badge.cls)}">${escapeHtml(badge.label)}</span>`
        : "";
      return `
      <article class="alert-card ${escapeHtml(a.severity)} ${a.acknowledged ? "acked" : ""}">
        <div style="min-width:0;flex:1;">
          <div class="alert-title">${badgeHtml}<span>${escapeHtml(a.title)}</span></div>
          <div class="alert-detail">${escapeHtml(a.detail)}</div>
          <div class="alert-time">${escapeHtml(fmtTime(a.created_at))}${a.acknowledged ? " · 已读" : ""}</div>
        </div>
        ${!a.acknowledged ? `<button class="btn-ghost" data-ack-alert="${escapeHtml(a.id)}">标记已读</button>` : ""}
      </article>`;
    })
    .join("");
}

function syncSettingsFormVisibility() {
  const selectedLedgerMode = document.querySelector('input[name="ledger-mode"]:checked')?.value || "board_only";
  $("prepaid-price-box").hidden = selectedLedgerMode !== "prepaid";

  const selectedTpMode = document.querySelector('input[name="tp-pricing-mode"]:checked')?.value || "flat";
  const isLinked3p = selectedTpMode === "linked_gemini";
  if ($("tp-flat-price-wrap")) $("tp-flat-price-wrap").hidden = isLinked3p;
  if ($("tp-linked-price-wrap")) $("tp-linked-price-wrap").hidden = !isLinked3p;

  const reclaimEnabled = Boolean($("set-owner-reclaim-enabled")?.checked);
  if ($("owner-reclaim-fields")) $("owner-reclaim-fields").hidden = !reclaimEnabled;

  const selectedConsoleMode = document.querySelector('input[name="console-mode"]:checked')?.value || "local";
  $("cloud-cfg-box").hidden = selectedConsoleMode !== "cloud";

  const selectedIsoMode = document.querySelector('input[name="account-isolation-mode"]:checked')?.value || "per_member_lock";
  $("shared-account-box").hidden = selectedIsoMode !== "shared_owner_account";
}

function renderSharedHashStatus() {
  const el = $("shared-hash-status");
  const clearBtn = $("btn-clear-shared-hash");
  if (!el) return;
  if (pendingSharedAccountHash) {
    el.textContent = `当前已锁全组共享指纹：#${pendingSharedAccountHash.slice(0, 10)}…（20 位短指纹）`;
    if (clearBtn) clearBtn.hidden = false;
  } else {
    el.textContent = "尚未设定共享账号指纹，可点击下方按钮锁定组长当前账号或输入共享邮箱生成。";
    if (clearBtn) clearBtn.hidden = true;
  }
}

function updatePricePreview() {
  const preview = $("price-preview-line");
  const rules = collectSettingsFormRules();
  const linked = rules.third_party_pricing_mode === "linked_gemini";
  const gem = 4 * rules.gemini_fen_per_weekly_pct;
  if (rules.restrict_3p_for_members) {
    preview.innerHTML = '<span>普通成员费用示例</span><span>Gemini 4%</span><strong>' + yuan(gem) +
      '</strong><small>普通成员仅限 Gemini，邀请中不显示其他模型报价。</small>';
    return;
  }
  const cost = linked ? 4 * rules.third_party_linked_sub_fen_per_pct + 2 * rules.third_party_linked_over_fen_per_pct :
    6 * rules.third_party_fen_per_weekly_pct;
  preview.innerHTML = '<span>费用示例</span><span>Gemini 4% · ' + yuan(gem) +
    '</span><span>Claude 6% · ' + yuan(cost) + '</span><strong>合计 ' + yuan(gem + cost) + '</strong>' +
    (linked ? '<small>Claude 中有 4% 享补贴，另 2% 按超出价计算。先用 Claude 时，后续符合补贴的部分会自动退差。</small>' : "");
}

function updateUsageRulePreview() {
  const floor = Math.max(0, Math.min(95, Number($("set-pool-floor").value) || 0));
  const cap = Math.max(0, Math.min(100, Number($("set-member-cap").value) || 0));
  const applyOwner = $("set-apply-cap-owner").checked;
  const restrict3p = $("set-restrict-3p").checked;
  const reclaimEnabled = Boolean($("set-owner-reclaim-enabled")?.checked);
  const reclaimHours = normalizeOwnerReclaimHours($("set-owner-reclaim-hours")?.value);
  const reclaimThreshold = normalizeOwnerReclaimThresholdPct($("set-owner-reclaim-threshold")?.value);
  const note = $("set-usage-note").value.trim();
  const parts = [];
  if (floor > 0) parts.push(`总池剩余 ${fmtPctLabel(floor)} 时暂停非紧急任务`);
  if (cap > 0) parts.push(`单人每周期上限 ${fmtPctLabel(cap)}（${applyOwner ? "全员同等适用" : "适用于普通成员"}）`);
  if (restrict3p) parts.push("普通成员仅限 Gemini 池（禁用 Claude 3P）");
  if (reclaimEnabled) parts.push(`重置前 ${reclaimHours}h 余量超 ${fmtPctLabel(reclaimThreshold)} 由组长切号回收`);
  if (note) parts.push(`补充说明：${note.length > 36 ? note.slice(0, 36) + "…" : note}`);
  $("usage-rule-preview").textContent = parts.length
    ? `成员侧边栏公示预览：${parts.join("；")}`
    : "当前未设置使用约定，成员侧边栏将保持精简，不显示约定卡片。";
}

function applyDashboard(dash, { forceRefillForms = false } = {}) {
  currentDash = dash;
  const s = dash.settings || {};
  const prepaid = s.ledger_mode === "prepaid";

  $("hdr-family-name").textContent = s.family_name || "家庭组共享额度看板";
  $("hdr-prepaid-badge").hidden = !prepaid;
  $("hdr-sync-time").textContent = "更新于 " + fmtTime(dash.serverTimeIso);

  const gw = dash.pools?.gemini?.weekly;
  const g5 = dash.pools?.gemini?.["5h"];
  const pw = dash.pools?.["3p"]?.weekly;
  const p5 = dash.pools?.["3p"]?.["5h"];

  $("ov-gem-week-pct").textContent = pct(gw?.remainingPct);
  $("ov-gem-week-bar").style.width = (gw ? Math.max(0, Math.min(100, gw.remainingPct)) : 0) + "%";
  $("ov-gem-5h-pct").textContent = fmt5hPct(gw, g5);
  $("ov-gem-reset").textContent = fmtReset(gw?.resetAt);

  $("ov-3p-week-pct").textContent = pct(pw?.remainingPct);
  $("ov-3p-week-bar").style.width = (pw ? Math.max(0, Math.min(100, pw.remainingPct)) : 0) + "%";
  $("ov-3p-5h-pct").textContent = fmt5hPct(pw, p5);
  $("ov-3p-reset").textContent = fmtReset(pw?.resetAt);

  const qs = fmtQuotaSourceSummary(dash.quotaSource);
  if ($("ov-quota-source-dot")) $("ov-quota-source-dot").className = qs.dotCls;
  if ($("ov-quota-source-text")) $("ov-quota-source-text").textContent = qs.text;
  if ($("ov-quota-authority-text")) {
    $("ov-quota-authority-text").textContent = fmtQuotaAuthorityLabel(
      dash.quotaSource?.authority || s.quota_snapshot_authority || "owner_with_failover"
    );
  }

  const ur = dash.usageRules || {};
  const floorPct = Number(ur.poolReserveFloorPct || 0);
  const fmtL = (v) => (Number.isInteger(v) ? v + "%" : v.toFixed(1) + "%");
  $("ov-gem-floor-mark").hidden = !(floorPct > 0);
  $("ov-3p-floor-mark").hidden = !(floorPct > 0);
  $("ov-gem-floor-foot").hidden = !(floorPct > 0);
  $("ov-3p-floor-foot").hidden = !(floorPct > 0);
  if (floorPct > 0) {
    $("ov-gem-floor-mark").style.left = floorPct + "%";
    $("ov-3p-floor-mark").style.left = floorPct + "%";
    $("ov-gem-floor-foot").textContent = ur.poolFloor?.geminiReached ? `已达保留底线 ${fmtL(floorPct)}` : `保留底线 ${fmtL(floorPct)}`;
    $("ov-gem-floor-foot").className = "floor-foot" + (ur.poolFloor?.geminiReached ? " reached" : "");
    $("ov-3p-floor-foot").textContent = ur.poolFloor?.thirdPartyReached ? `已达保留底线 ${fmtL(floorPct)}` : `保留底线 ${fmtL(floorPct)}`;
    $("ov-3p-floor-foot").className = "floor-foot" + (ur.poolFloor?.thirdPartyReached ? " reached" : "");
  }

  $("ov-convention-strip").hidden = !Boolean(ur.hasUsageRules);
  if (ur.hasUsageRules) {
    $("ov-convention-ver").textContent = `v${Number(s.rule_version || 1)}`;
    $("ov-floor-reached-tag").hidden = !Boolean(ur.poolFloor?.anyReached);
    if ($("ov-reclaim-ready-tag")) {
      $("ov-reclaim-ready-tag").hidden = !Boolean(ur.ownerReclaim?.anyQualifies);
    }
    $("ov-convention-text").textContent = ur.summaryText || "";
  }

  const sum = dash.summary || {};
  $("kpi-online").textContent = `${sum.onlineCount || 0} / ${sum.memberCount || 0}`;
  if (prepaid) {
    $("kpi-col2-label").textContent = "本周期合计扣费";
    $("kpi-col2-val").textContent = yuan(sum.totalWeekChargeFen || 0);
    $("kpi-col3-label").textContent = "累计收到预存";
    $("kpi-col3-val").textContent = yuan(sum.totalTopupFen || 0);
    $("kpi-col3-val").className = "kpi-value positive";
  } else {
    $("kpi-col2-label").textContent = "本周期 Gemini 已用";
    $("kpi-col2-val").textContent = Number(sum.totalWeekGeminiPct || 0).toFixed(1) + "%";
    $("kpi-col3-label").textContent = "本周期 Claude 已用";
    $("kpi-col3-val").textContent = Number(sum.totalWeekThirdPartyPct || 0).toFixed(1) + "%";
    $("kpi-col3-val").className = "kpi-value";
  }

  const kpiAlert = $("kpi-alerts");
  kpiAlert.textContent = `${sum.unackedAlertCount || 0} 条`;
  kpiAlert.className = "kpi-value" + ((sum.criticalAlertCount || 0) > 0 ? " danger" : "");

  const navBadge = $("nav-alert-count");
  navBadge.textContent = String(sum.unackedAlertCount || 0);
  navBadge.hidden = !(sum.unackedAlertCount > 0);

  $("prepaid-tx-section").hidden = !prepaid;

  renderMemberList(dash.members || []);
  renderActivityFeed(dash);
  if (prepaid) renderTxTable(dash.recentTransactions || []);
  renderAlerts(dash.alerts || []);
  renderRuleChanges(dash.ruleChanges || []);

  // 回填设置页（存在未保存草稿时跳过定时轮询覆写）
  if (forceRefillForms || !settingsFormDirty) {
    draftBase = { ...s };
    settingsFormDirty = false;
    $("set-family-name").value = s.family_name || "";
    const modeVal = s.ledger_mode === "prepaid" ? "prepaid" : "board_only";
    for (const r of document.querySelectorAll('input[name="ledger-mode"]')) {
      r.checked = r.value === modeVal;
    }
    const authVal =
      s.quota_snapshot_authority === "owner_only" || s.quota_snapshot_authority === "all_members"
        ? s.quota_snapshot_authority
        : "owner_with_failover";
    for (const r of document.querySelectorAll('input[name="quota-authority"]')) {
      r.checked = r.value === authVal;
    }
    $("set-show-peers").checked = s.show_peer_shares_to_members !== false;
    $("set-broadcast-blackhole").checked = s.broadcast_blackhole_to_members !== false;
    $("set-gem-price").value = (nonNegNumOrDefault(s.gemini_fen_per_weekly_pct, 100) / 100).toFixed(2);
    const tpModeVal = normalizeThirdPartyPricingMode(s.third_party_pricing_mode);
    for (const r of document.querySelectorAll('input[name="tp-pricing-mode"]')) {
      r.checked = r.value === tpModeVal;
    }
    $("set-3p-price").value = (nonNegNumOrDefault(s.third_party_fen_per_weekly_pct, 180) / 100).toFixed(2);
    if ($("set-3p-linked-sub")) {
      $("set-3p-linked-sub").value = (nonNegNumOrDefault(s.third_party_linked_sub_fen_per_pct, 60) / 100).toFixed(2);
    }
    if ($("set-3p-linked-over")) {
      $("set-3p-linked-over").value = (nonNegNumOrDefault(s.third_party_linked_over_fen_per_pct, 120) / 100).toFixed(2);
    }
    $("set-pool-floor").value = Number(s.pool_reserve_floor_pct || 0);
    $("set-member-cap").value = Number(s.member_weekly_cap_pct || 0);
    $("set-apply-cap-owner").checked = s.apply_cap_to_owner !== false;
    $("set-restrict-3p").checked = Boolean(s.restrict_3p_for_members);
    if ($("set-owner-reclaim-enabled")) {
      $("set-owner-reclaim-enabled").checked = Boolean(s.owner_reclaim_enabled);
    }
    if ($("set-owner-reclaim-hours")) {
      $("set-owner-reclaim-hours").value = normalizeOwnerReclaimHours(s.owner_reclaim_hours);
    }
    if ($("set-owner-reclaim-threshold")) {
      $("set-owner-reclaim-threshold").value = normalizeOwnerReclaimThresholdPct(s.owner_reclaim_threshold_pct);
    }
    $("set-usage-note").value = s.usage_rule_note || "";
    $("set-warn-pct").value = Number(s.blackhole_warn_missing_pct) || 5;
    $("set-crit-pct").value = Number(s.blackhole_critical_missing_pct) || 15;
    $("set-default-low").value = (nonNegNumOrDefault(s.default_low_balance_fen, 200) / 100).toFixed(2);
  }

  // 回填多账号归属锁与套餐档位（存在未保存草稿时跳过定时轮询覆写）
  if (forceRefillForms || !isolationFormDirty) {
    const isoMode = s.account_isolation_mode === "shared_owner_account" ? "shared_owner_account" : "per_member_lock";
    for (const r of document.querySelectorAll('input[name="account-isolation-mode"]')) {
      r.checked = r.value === isoMode;
    }
    $("set-shared-email").value = "";
    pendingSharedAccountHash = String(s.shared_account_hash || "");
    renderSharedHashStatus();
    $("set-plan-tier").value = s.plan_tier === "pro" || s.plan_tier === "ultra" ? s.plan_tier : "auto";
    if (forceRefillForms) isolationFormDirty = false;
  }
  const ownerHash = String(sum.ownerBoundAccountHash || "");
  const lockOwnerBtn = $("btn-lock-owner-account");
  if (lockOwnerBtn) {
    lockOwnerBtn.textContent = ownerHash
      ? `一键锁定组长当前账号 (#${ownerHash.slice(0, 6)}…)`
      : "一键锁定组长当前账号（需组长先同步）";
  }
  const detectedTier = fmtTierBadge(sum.ownerAccountTier || sum.effectivePlanTier || "");
  const argonNote = s.has_separate_argon_pool
    ? "已自动识别 Pro 独立 Argon 桶，Argon 用量不混入普通 Gemini 周池分摊。"
    : "当前 Argon 与 Gemini 共享周池（Ultra 模式），按 1.5x 正常分摊。";
  $("plan-tier-hint").textContent =
    (detectedTier ? `已检测到组长当前档位：${detectedTier}。` : "尚未检测到组长档位，默认按 Ultra 基准计算。") + argonNote;

  updatePricePreview();
  updateUsageRulePreview();
  syncSettingsFormVisibility();
  dashboardReady = true;
  renderDraft();
}

function renderOwnerSyncBanner() {
  const box = $("owner-sync-warn");
  const textEl = $("owner-sync-warn-text");
  const actionsEl = $("owner-sync-warn-actions");
  if (!box || !textEl || !actionsEl) return;

  const h = currentHostPluginHealth;
  const hasDup = Boolean(h && Array.isArray(h.duplicateOwnerHashGroups) && h.duplicateOwnerHashGroups.length > 0);
  const hasPaused = Boolean(h && Array.isArray(h.pausedOwnerGroups) && h.pausedOwnerGroups.length > 0);
  const needsSync = Boolean(h ? h.needsSync : currentConsoleCfg?.ownerPluginNeedsSync);
  const reasons = Array.isArray(h?.reasons) && h.reasons.length > 0 ? h.reasons : [];

  if (!hasDup && !needsSync && !hasPaused) {
    box.hidden = true;
    box.classList.remove("is-danger");
    textEl.innerHTML = "";
    actionsEl.innerHTML = "";
    return;
  }

  box.hidden = false;
  box.classList.toggle("is-danger", hasDup);

  if (reasons.length > 0) {
    textEl.innerHTML = reasons.map((r) => `<div>${escapeHtml(r)}</div>`).join("");
  } else {
    const oldUrl = currentConsoleCfg?.ownerPluginServerUrl || "旧地址";
    textEl.innerHTML = `<div>检测到本机已安装的组长插件当前指向（<strong>${escapeHtml(oldUrl)}</strong>），与当前管理台存储位置不一致。</div>`;
  }

  const btns = [];
  if (needsSync) {
    const lbl = hasPaused ? "同步全部组长档案并解除暂停" : "立即同步全部组长档案到本机";
    btns.push(
      `<button type="button" class="btn-ink btn-compact" data-owner-banner-sync="1" data-clear-paused="${hasPaused ? "1" : "0"}">${escapeHtml(lbl)}</button>`
    );
  } else if (hasPaused) {
    btns.push(
      `<button type="button" class="btn-soft btn-compact" data-owner-banner-sync="1" data-clear-paused="1">解除本机侧边栏手动暂停</button>`
    );
  }
  actionsEl.innerHTML = btns.join("");
}

function applyConsoleConfig(cfg, { forceRefillForm = false } = {}) {
  currentConsoleCfg = cfg;
  const badge = $("hdr-storage-badge");
  const isCloud = cfg.mode === "cloud";
  badge.textContent = isCloud ? "Cloudflare 云端同步" : "本机离线存储";
  badge.className = "status-stamp" + (isCloud ? " cloud" : "");
  $("btn-demo-seed").hidden = isCloud;

  renderOwnerSyncBanner();

  if (forceRefillForm || !consoleCfgFormDirty) {
    for (const r of document.querySelectorAll('input[name="console-mode"]')) {
      r.checked = r.value === cfg.mode;
    }
    $("cfg-worker-url").value = cfg.cloudWorkerUrl || "";
    if (forceRefillForm) consoleCfgFormDirty = false;
  }
  syncSettingsFormVisibility();
}

async function refreshAll({ showLoading = false, forceRefillForms = false } = {}) {
  const mySeq = ++dashboardReqSeq;
  const pageEl = $("ledger-page");
  if (showLoading && pageEl) pageEl.classList.add("is-loading");
  try {
    const cfgRes = await api("/api/console-config");
    if (mySeq !== dashboardReqSeq) return;
    // 只有成功显示账本之后才认定来源已切换。目标站断网再恢复时，同名组也不能沿用原草稿。
    const source = cfgRes.config.mode === "cloud" ? "cloud:" + cfgRes.config.cloudWorkerUrl : "local";
    const sourceChanged = dashboardSource !== null && dashboardSource !== source;
    if (sourceChanged) {
      dashboardReady = false;
      renderDraft();
      forceRefillForms = true;
    }
    applyConsoleConfig(cfgRes.config);

    let groupsList = [];
    let hostHealth = null;
    try {
      const grpRes = await api("/api/admin/groups");
      groupsList = Array.isArray(grpRes.groups) ? grpRes.groups : [];
      hostHealth = grpRes.hostPluginHealth || null;
    } catch {
      groupsList = [];
      hostHealth = null;
    }
    if (mySeq !== dashboardReqSeq) return;
    currentGroups = groupsList;
    currentHostPluginHealth = hostHealth;
    renderOwnerSyncBanner();
    const activeGroups = groupsList.filter((g) => g.status !== "archived");
    if (activeGroups.length > 0 && !activeGroups.some((g) => g.id === activeGroupId)) {
      setActiveGroupId(activeGroups[0].id);
    }
    renderGroupRail(groupsList);

    const requestedGroupId = activeGroupId;
    const dash = await api(withGroupQuery("/api/admin/dashboard", requestedGroupId));
    if (mySeq !== dashboardReqSeq) return;
    if (dash.group?.id && dash.group.id !== activeGroupId) {
      setActiveGroupId(dash.group.id);
      renderGroupRail(groupsList);
    }
    const groupChanged = currentDash && currentDash.group?.id !== dash.group?.id;
    if (groupChanged || sourceChanged) {
      $("modal-add-member").hidden = true;
      editingOffer = null;
      $("modal-offer").hidden = $("modal-invite").hidden = true;
      addingToGroup = null;
      if (settingsFormDirty || isolationFormDirty) showToast("数据源或家庭组已切换，旧组草稿未写入新组。");
    }
    applyDashboard(dash, { forceRefillForms: forceRefillForms || groupChanged });
    dashboardSource = source;
    if ($("console-error-bar")) $("console-error-bar").hidden = true;
    void loadTemplates({ silent: true });
  } catch (err) {
    if (mySeq !== dashboardReqSeq) return;
    dashboardReady = false;
    renderDraft();
    const errBar = $("console-error-bar");
    const errText = $("console-error-text");
    if (errBar && errText) {
      errText.textContent = "读取数据失败：" + (err?.message || "请检查网络连接或管理员密钥");
      errBar.hidden = false;
    }
    showToast("读取数据失败：" + err.message);
  } finally {
    if (mySeq === dashboardReqSeq && pageEl) {
      pageEl.classList.remove("is-loading");
    }
  }
}

async function switchGroup(nextGroupId) {
  const clean = String(nextGroupId || "default").trim() || "default";
  if (clean === activeGroupId && currentDash?.group?.id === clean) return;
  if (!canLeaveGroup()) return;
  dashboardReady = false;
  renderDraft();
  setActiveGroupId(clean);
  expandedMemberIds.clear();
  settingsFormDirty = false;
  isolationFormDirty = false;
  renderGroupRail(currentGroups);
  await refreshAll({ showLoading: true, forceRefillForms: true });
}

function updateCreateGroupRulePreview() {
  const sel = $("create-group-copy-from");
  const box = $("create-group-rule-preview");
  if (!sel || !box) return;
  const val = String(sel.value || "");
  if (val.startsWith("tpl:")) {
    const tid = val.slice(4);
    const tpl = currentTemplates.find((t) => t.id === tid);
    if (tpl) {
      const rec = Number(tpl.rules?.recommended_member_count || 0);
      const recHtml =
        rec >= 2
          ? `<div class="tpl-prev-rec">推荐 ${rec} 人组（1 组长 + ${rec - 1} 组员）</div>`
          : rec === 1
            ? `<div class="tpl-prev-rec">推荐 1 人组</div>`
            : "";
      box.innerHTML = `${recHtml}<div>${escapeHtml(tpl.summaryText || tpl.description || "")}</div>`;
      return;
    }
  } else if (val.startsWith("grp:")) {
    const gid = val.slice(4);
    const grp = currentGroups.find((g) => g.id === gid);
    if (grp) {
      box.textContent = `将复制家庭组「${grp.name}」当前的记账模式与使用约定（新组规则版本从 v1 起算，不会复制成员与账目）。`;
      return;
    }
  }
  box.textContent = "纯看板模式（仅统计用量占比，不计费用，后续可随时在「设置」中调整或套用模板）。";
}

function openCreateGroupModal() {
  $("create-group-name").value = "";
  $("create-group-owner-email").value = "";
  $("create-group-hash-preview").textContent = "填后将直接为新组组长预锁账号指纹，避免切号时误绑其他组邮箱。";
  $("create-group-hash-preview").className = "hash-preview-line";
  const sel = $("create-group-copy-from");
  if (sel) {
    const activeGroups = currentGroups.filter((g) => g.status !== "archived");
    const tplOpts = currentTemplates
      .map((t) => {
        const rec = Number(t.rules?.recommended_member_count || 0);
        const recSuffix = rec > 0 ? `（推荐 ${rec} 人组）` : "";
        return `<option value="tpl:${escapeHtml(t.id)}">${escapeHtml(t.name)}${recSuffix}</option>`;
      })
      .join("");
    const grpOpts = activeGroups
      .map((g) => `<option value="grp:${escapeHtml(g.id)}">复制「${escapeHtml(g.name)}」的记账模式与规则</option>`)
      .join("");
    sel.innerHTML =
      '<option value="">使用默认纯看板规则</option>' +
      (tplOpts ? `<optgroup label="从规则模板库选用">${tplOpts}</optgroup>` : "") +
      (grpOpts ? `<optgroup label="复制现有家庭组规则">${grpOpts}</optgroup>` : "");
    sel.value = "";
    updateCreateGroupRulePreview();
  }
  $("modal-create-group").hidden = false;
  $("create-group-name").focus();
}

function openRenameGroupModal() {
  const gid = currentDash?.group?.id || activeGroupId;
  const curName = currentDash?.group?.name || currentDash?.settings?.family_name || "";
  activeRenameGroupId = gid;
  if ($("rename-group-id-label")) $("rename-group-id-label").textContent = gid;
  if ($("rename-group-input")) $("rename-group-input").value = curName;
  if ($("rename-group-error")) {
    $("rename-group-error").hidden = true;
    $("rename-group-error").textContent = "";
  }
  $("modal-rename-group").hidden = false;
  $("rename-group-input")?.focus();
  $("rename-group-input")?.select();
}

async function loadTemplates({ silent = false } = {}) {
  if (!silent) {
    templatesLoadState = "loading";
    templatesLoadError = "";
    renderTemplateList();
  }
  try {
    const res = await api("/api/admin/templates");
    currentTemplates = Array.isArray(res.templates) ? res.templates : [];
    templatesLoadState = "ok";
    templatesLoadError = "";
  } catch (err) {
    templatesLoadState = "error";
    templatesLoadError = err?.message || "读取规则模板失败";
  }
  renderTemplateList();
}

function renderTemplateList() {
  const el = $("template-list");
  if (!el) return;
  if (templatesLoadState === "loading") {
    el.innerHTML = '<div class="empty-box">正在加载规则模板…</div>';
    return;
  }
  if (templatesLoadState === "error") {
    el.innerHTML = `
      <div class="modal-err-box" style="margin-top:0;">
        <span>加载模板失败：${escapeHtml(templatesLoadError)}</span>
        <button type="button" class="btn-soft" data-retry-templates="1">重试加载</button>
      </div>`;
    return;
  }
  if (!currentTemplates || currentTemplates.length === 0) {
    el.innerHTML = '<div class="empty-box">尚未保存任何规则模板，点击上方「新建模板」或「当前组存为模板」即可创建。</div>';
    return;
  }
  el.innerHTML = currentTemplates
    .map((t) => {
      const r = t.rules || {};
      const isPrepaid = r.ledger_mode === "prepaid";
      const isLinked = isPrepaid && normalizeThirdPartyPricingMode(r.third_party_pricing_mode) === "linked_gemini";
      const recCount = Number(r.recommended_member_count || 0);
      const tags = [];
      if (t.isBuiltin) tags.push('<span class="role-tag pine">预置</span>');
      if (recCount > 0) tags.push(`<span class="role-tag muted">推荐 ${recCount} 人组</span>`);
      if (isLinked) tags.push('<span class="role-tag">按量 · 3P 联动</span>');
      else if (isPrepaid) tags.push('<span class="role-tag">按量记账</span>');
      else tags.push('<span class="role-tag muted">纯看板</span>');
      return `
        <article class="template-card" data-template-id="${escapeHtml(t.id)}">
          <div class="template-card-head">
            <div class="template-card-name">${escapeHtml(t.name)}</div>
            <div class="template-card-tags">${tags.join("")}</div>
          </div>
          ${t.description ? `<details class="template-card-desc"><summary>查看说明</summary>${escapeHtml(t.description)}</details>` : ""}
          <div class="template-card-summary">${escapeHtml(t.summaryText || "")}</div>
          <div class="template-card-actions">
            <button type="button" class="btn-pine-soft" data-tpl-op="apply" data-tpl-id="${escapeHtml(t.id)}">应用到当前组</button>
            <div class="template-card-ops-right">
              <button type="button" class="btn-soft" data-tpl-op="edit" data-tpl-id="${escapeHtml(t.id)}">编辑</button>
              <button type="button" class="btn-danger-soft" data-tpl-op="delete" data-tpl-id="${escapeHtml(t.id)}">删除</button>
            </div>
          </div>
        </article>`;
    })
    .join("");
}

function collectSettingsFormRules() {
  const ledgerMode = document.querySelector('input[name="ledger-mode"]:checked')?.value === "prepaid" ? "prepaid" : "board_only";
  const quotaAuth =
    document.querySelector('input[name="quota-authority"]:checked')?.value || "owner_with_failover";
  const tpMode = normalizeThirdPartyPricingMode(
    document.querySelector('input[name="tp-pricing-mode"]:checked')?.value || "flat"
  );
  const gemFen = Math.round(nonNegNumOrDefault($("set-gem-price")?.value, 1) * 100);
  const flat3pFen = Math.round(nonNegNumOrDefault($("set-3p-price")?.value, 1.8) * 100);
  const subFen = Math.round(nonNegNumOrDefault($("set-3p-linked-sub")?.value, 0.6) * 100);
  const overFen = Math.round(nonNegNumOrDefault($("set-3p-linked-over")?.value, 1.2) * 100);
  const reclaimEnabled = Boolean($("set-owner-reclaim-enabled")?.checked);
  const reclaimHours = normalizeOwnerReclaimHours($("set-owner-reclaim-hours")?.value);
  const reclaimThreshold = normalizeOwnerReclaimThresholdPct($("set-owner-reclaim-threshold")?.value);

  return {
    ledger_mode: ledgerMode,
    pricing_mode: "weekly_pct",
    gemini_fen_per_weekly_pct: gemFen,
    third_party_pricing_mode: tpMode,
    third_party_fen_per_weekly_pct: tpMode === "linked_gemini" ? overFen : flat3pFen,
    third_party_linked_sub_fen_per_pct: subFen,
    third_party_linked_over_fen_per_pct: overFen,
    default_low_balance_fen: Math.round(nonNegNumOrDefault($("set-default-low").value, 2) * 100),
    pool_reserve_floor_pct: normalizePctLimit($("set-pool-floor")?.value, 95),
    member_weekly_cap_pct: normalizePctLimit($("set-member-cap")?.value, 100),
    apply_cap_to_owner: Boolean($("set-apply-cap-owner")?.checked),
    restrict_3p_for_members: Boolean($("set-restrict-3p")?.checked),
    owner_reclaim_enabled: reclaimEnabled,
    owner_reclaim_hours: reclaimHours,
    owner_reclaim_threshold_pct: reclaimThreshold,
    usage_rule_note: String($("set-usage-note")?.value || "").trim().slice(0, 180),
    quota_snapshot_authority: quotaAuth,
    show_peer_shares_to_members: Boolean($("set-show-peers")?.checked),
    broadcast_blackhole_to_members: Boolean($("set-broadcast-blackhole")?.checked),
    blackhole_warn_missing_pct: Number($("set-warn-pct")?.value) || 5,
    blackhole_critical_missing_pct: Number($("set-crit-pct")?.value) || 15,
  };
}

function syncTemplateEditorVisibility() {
  const mode = document.querySelector('input[name="tpl-ledger-mode"]:checked')?.value || "board_only";
  if ($("tpl-prepaid-box")) $("tpl-prepaid-box").hidden = mode !== "prepaid";
  const tpMode = document.querySelector('input[name="tpl-3p-mode"]:checked')?.value || "flat";
  const isLinked = tpMode === "linked_gemini";
  if ($("tpl-3p-flat-wrap")) $("tpl-3p-flat-wrap").hidden = isLinked;
  if ($("tpl-3p-linked-wrap")) $("tpl-3p-linked-wrap").hidden = !isLinked;
  if ($("tpl-reclaim-fields")) {
    $("tpl-reclaim-fields").hidden = !Boolean($("tpl-reclaim-enabled")?.checked);
  }
}

function openTemplateEditorModal({ mode = "create", template = null, seedRules = null, seedName = "" } = {}) {
  editingTemplateId = mode === "edit" && template?.id ? template.id : "";
  const titleEl = $("modal-template-editor-title");
  if (titleEl) {
    titleEl.textContent =
      mode === "edit" ? "编辑规则模板" : seedRules ? "将当前组规则另存为模板" : "新建规则模板";
  }
  const rules = template?.rules || seedRules || {
    ledger_mode: "board_only",
    gemini_fen_per_weekly_pct: 90,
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
  };

  $("tpl-edit-name").value = template?.name || seedName || "";
  $("tpl-edit-desc").value = template?.description || "";
  $("tpl-edit-rec-count").value = rules.recommended_member_count ? String(rules.recommended_member_count) : "";

  const lMode = rules.ledger_mode === "prepaid" ? "prepaid" : "board_only";
  for (const r of document.querySelectorAll('input[name="tpl-ledger-mode"]')) {
    r.checked = r.value === lMode;
  }
  const tpMode = normalizeThirdPartyPricingMode(rules.third_party_pricing_mode);
  for (const r of document.querySelectorAll('input[name="tpl-3p-mode"]')) {
    r.checked = r.value === tpMode;
  }
  $("tpl-gem-price").value = (nonNegNumOrDefault(rules.gemini_fen_per_weekly_pct, 90) / 100).toFixed(2);
  $("tpl-low-bal-yuan").value = (nonNegNumOrDefault(rules.default_low_balance_fen, 200) / 100).toFixed(2);
  $("tpl-3p-flat-price").value = (nonNegNumOrDefault(rules.third_party_fen_per_weekly_pct, 180) / 100).toFixed(2);
  $("tpl-3p-sub-price").value = (nonNegNumOrDefault(rules.third_party_linked_sub_fen_per_pct, 60) / 100).toFixed(2);
  $("tpl-3p-over-price").value = (nonNegNumOrDefault(rules.third_party_linked_over_fen_per_pct, 120) / 100).toFixed(2);
  $("tpl-pool-floor").value = normalizePctLimit(rules.pool_reserve_floor_pct, 95);
  $("tpl-member-cap").value = normalizePctLimit(rules.member_weekly_cap_pct, 100);
  $("tpl-apply-cap-owner").checked = rules.apply_cap_to_owner !== false;
  $("tpl-restrict-3p").checked = Boolean(rules.restrict_3p_for_members);
  $("tpl-reclaim-enabled").checked = Boolean(rules.owner_reclaim_enabled);
  $("tpl-reclaim-hours").value = normalizeOwnerReclaimHours(rules.owner_reclaim_hours);
  $("tpl-reclaim-threshold").value = normalizeOwnerReclaimThresholdPct(rules.owner_reclaim_threshold_pct);
  $("tpl-usage-note").value = String(rules.usage_rule_note || "");
  $("tpl-quota-authority").value =
    rules.quota_snapshot_authority === "owner_only" || rules.quota_snapshot_authority === "all_members"
      ? rules.quota_snapshot_authority
      : "owner_with_failover";
  $("tpl-show-peers").checked = rules.show_peer_shares_to_members !== false;
  $("tpl-broadcast-blackhole").checked = rules.broadcast_blackhole_to_members !== false;
  $("tpl-warn-pct").value = Number(rules.blackhole_warn_missing_pct) || 5;
  $("tpl-crit-pct").value = Number(rules.blackhole_critical_missing_pct) || 15;

  $("tpl-editor-error").hidden = true;
  $("tpl-editor-error").textContent = "";
  syncTemplateEditorVisibility();
  $("modal-template-editor").hidden = false;
  $("tpl-edit-name").focus();
}

function computeTemplateDiff(curSettings, tplRules) {
  const s = curSettings || {};
  const r = tplRules || {};
  const diffs = [];
  const patch = {};

  const curLedger = s.ledger_mode === "prepaid" ? "prepaid" : "board_only";
  const tplLedger = r.ledger_mode === "prepaid" ? "prepaid" : "board_only";
  patch.ledger_mode = tplLedger;
  if (curLedger !== tplLedger) {
    diffs.push({
      label: "记账模式",
      oldVal: curLedger === "prepaid" ? "按量记账模式" : "纯看板模式",
      newVal: tplLedger === "prepaid" ? "按量记账模式" : "纯看板模式",
      bumpsVersion: true,
    });
  }

  const curTpMode = normalizeThirdPartyPricingMode(s.third_party_pricing_mode);
  const tplTpMode = normalizeThirdPartyPricingMode(r.third_party_pricing_mode);
  const curGem = nonNegNumOrDefault(s.gemini_fen_per_weekly_pct, 100);
  const tplGem = nonNegNumOrDefault(r.gemini_fen_per_weekly_pct, 100);
  const curFlat = nonNegNumOrDefault(s.third_party_fen_per_weekly_pct, 180);
  const tplFlat = nonNegNumOrDefault(r.third_party_fen_per_weekly_pct, 180);
  const curSub = nonNegNumOrDefault(s.third_party_linked_sub_fen_per_pct, 60);
  const tplSub = nonNegNumOrDefault(r.third_party_linked_sub_fen_per_pct, 60);
  const curOver = nonNegNumOrDefault(s.third_party_linked_over_fen_per_pct, 120);
  const tplOver = nonNegNumOrDefault(r.third_party_linked_over_fen_per_pct, 120);

  if (tplLedger === "prepaid") {
    patch.gemini_fen_per_weekly_pct = tplGem;
    if (curLedger !== "prepaid" || curGem !== tplGem) {
      diffs.push({
        label: "Gemini 周池单价",
        oldVal: curLedger === "prepaid" ? fmtFenPerPct(curGem) : "未计费",
        newVal: fmtFenPerPct(tplGem),
        bumpsVersion: true,
      });
    }

    patch.third_party_pricing_mode = tplTpMode;
    if (tplTpMode === "linked_gemini") {
      patch.third_party_linked_sub_fen_per_pct = tplSub;
      patch.third_party_linked_over_fen_per_pct = tplOver;
      patch.third_party_fen_per_weekly_pct = tplOver;
    } else {
      patch.third_party_fen_per_weekly_pct = tplFlat;
    }

    const fmt3p = (ledger, mode, flat, sub, over) => {
      if (ledger !== "prepaid") return "未计费";
      if (mode === "linked_gemini") {
        return `联动分段（≤Gemini ${fmtFenPerPct(sub)} · 超出 ${fmtFenPerPct(over)}）`;
      }
      return `固定单价 ${fmtFenPerPct(flat)}`;
    };
    const tpChanged =
      curLedger !== "prepaid" ||
      curTpMode !== tplTpMode ||
      (tplTpMode === "linked_gemini" ? curSub !== tplSub || curOver !== tplOver : curFlat !== tplFlat);
    if (tpChanged) {
      diffs.push({
        label: "Claude 3P 计费方式与单价",
        oldVal: fmt3p(curLedger, curTpMode, curFlat, curSub, curOver),
        newVal: fmt3p(tplLedger, tplTpMode, tplFlat, tplSub, tplOver),
        bumpsVersion: true,
      });
    }

    const curLow = nonNegNumOrDefault(s.default_low_balance_fen, 200);
    const tplLow = nonNegNumOrDefault(r.default_low_balance_fen, 200);
    patch.default_low_balance_fen = tplLow;
    if (curLow !== tplLow) {
      diffs.push({
        label: "默认低余额提醒线",
        oldVal: yuan(curLow),
        newVal: yuan(tplLow),
        bumpsVersion: false,
      });
    }
  }

  const curFloor = normalizePctLimit(s.pool_reserve_floor_pct, 95);
  const tplFloor = normalizePctLimit(r.pool_reserve_floor_pct, 95);
  patch.pool_reserve_floor_pct = tplFloor;
  if (curFloor !== tplFloor) {
    diffs.push({
      label: "总池保留底线",
      oldVal: curFloor > 0 ? fmtPctLabel(curFloor) : "不限",
      newVal: tplFloor > 0 ? fmtPctLabel(tplFloor) : "不限",
      bumpsVersion: true,
    });
  }

  const curCap = normalizePctLimit(s.member_weekly_cap_pct, 100);
  const tplCap = normalizePctLimit(r.member_weekly_cap_pct, 100);
  patch.member_weekly_cap_pct = tplCap;
  if (curCap !== tplCap) {
    diffs.push({
      label: "单人周期参考上限",
      oldVal: curCap > 0 ? fmtPctLabel(curCap) : "不限",
      newVal: tplCap > 0 ? fmtPctLabel(tplCap) : "不限",
      bumpsVersion: true,
    });
  }

  const curApplyOwner = s.apply_cap_to_owner !== false;
  const tplApplyOwner = r.apply_cap_to_owner !== false;
  patch.apply_cap_to_owner = tplApplyOwner;
  if (curApplyOwner !== tplApplyOwner) {
    diffs.push({
      label: "上限适用范围",
      oldVal: curApplyOwner ? "全员同等适用" : "仅适用于普通成员",
      newVal: tplApplyOwner ? "全员同等适用" : "仅适用于普通成员",
      bumpsVersion: true,
    });
  }

  const curRestrict3p = Boolean(s.restrict_3p_for_members);
  const tplRestrict3p = Boolean(r.restrict_3p_for_members);
  patch.restrict_3p_for_members = tplRestrict3p;
  if (curRestrict3p !== tplRestrict3p) {
    diffs.push({
      label: "普通成员禁用 Claude 3P",
      oldVal: curRestrict3p ? "已开启（禁用 3P）" : "不限制",
      newVal: tplRestrict3p ? "已开启（禁用 3P）" : "不限制",
      bumpsVersion: true,
    });
  }

  const curRec = Boolean(s.owner_reclaim_enabled);
  const tplRec = Boolean(r.owner_reclaim_enabled);
  const curRecH = normalizeOwnerReclaimHours(s.owner_reclaim_hours);
  const tplRecH = normalizeOwnerReclaimHours(r.owner_reclaim_hours);
  const curRecT = normalizeOwnerReclaimThresholdPct(s.owner_reclaim_threshold_pct);
  const tplRecT = normalizeOwnerReclaimThresholdPct(r.owner_reclaim_threshold_pct);
  patch.owner_reclaim_enabled = tplRec;
  if (tplRec) {
    patch.owner_reclaim_hours = tplRecH;
    patch.owner_reclaim_threshold_pct = tplRecT;
  }
  const recChanged = curRec !== tplRec || (tplRec && (curRecH !== tplRecH || curRecT !== tplRecT));
  if (recChanged) {
    diffs.push({
      label: "组长末期余量回收约定",
      oldVal: curRec ? `重置前 ${curRecH}h 余量超 ${fmtPctLabel(curRecT)} 回收` : "未开启",
      newVal: tplRec ? `重置前 ${tplRecH}h 余量超 ${fmtPctLabel(tplRecT)} 回收` : "未开启",
      bumpsVersion: true,
    });
  }

  const curNote = String(s.usage_rule_note || "").trim();
  const tplNote = String(r.usage_rule_note || "").trim();
  patch.usage_rule_note = tplNote;
  if (curNote !== tplNote) {
    diffs.push({
      label: "文字补充说明",
      oldVal: curNote || "（无）",
      newVal: tplNote || "（无）",
      bumpsVersion: true,
    });
  }

  const curAuth =
    s.quota_snapshot_authority === "owner_only" || s.quota_snapshot_authority === "all_members"
      ? s.quota_snapshot_authority
      : "owner_with_failover";
  const tplAuth =
    r.quota_snapshot_authority === "owner_only" || r.quota_snapshot_authority === "all_members"
      ? r.quota_snapshot_authority
      : "owner_with_failover";
  patch.quota_snapshot_authority = tplAuth;
  if (curAuth !== tplAuth) {
    diffs.push({
      label: "水位同步权限",
      oldVal: fmtQuotaAuthorityLabel(curAuth),
      newVal: fmtQuotaAuthorityLabel(tplAuth),
      bumpsVersion: false,
    });
  }

  const curPeers = s.show_peer_shares_to_members !== false;
  const tplPeers = r.show_peer_shares_to_members !== false;
  patch.show_peer_shares_to_members = tplPeers;
  if (curPeers !== tplPeers) {
    diffs.push({
      label: "向成员公开各人用量",
      oldVal: curPeers ? "公开" : "隐藏",
      newVal: tplPeers ? "公开" : "隐藏",
      bumpsVersion: false,
    });
  }

  const curBc = s.broadcast_blackhole_to_members !== false;
  const tplBc = r.broadcast_blackhole_to_members !== false;
  patch.broadcast_blackhole_to_members = tplBc;
  if (curBc !== tplBc) {
    diffs.push({
      label: "向成员公示黑洞异常",
      oldVal: curBc ? "开启" : "关闭",
      newVal: tplBc ? "开启" : "关闭",
      bumpsVersion: false,
    });
  }

  const curWarn = Number(s.blackhole_warn_missing_pct) || 5;
  const tplWarn = Number(r.blackhole_warn_missing_pct) || 5;
  const curCrit = Number(s.blackhole_critical_missing_pct) || 15;
  const tplCrit = Number(r.blackhole_critical_missing_pct) || 15;
  patch.blackhole_warn_missing_pct = tplWarn;
  patch.blackhole_critical_missing_pct = tplCrit;
  if (curWarn !== tplWarn || curCrit !== tplCrit) {
    diffs.push({
      label: "未统计掉量提醒阈值",
      oldVal: `普通 ${fmtPctLabel(curWarn)} / 严重 ${fmtPctLabel(curCrit)}`,
      newVal: `普通 ${fmtPctLabel(tplWarn)} / 严重 ${fmtPctLabel(tplCrit)}`,
      bumpsVersion: false,
    });
  }

  const willBumpRuleVersion = diffs.some((d) => d.bumpsVersion);
  return { diffs, patch, willBumpRuleVersion };
}

function setApplyTemplateModalUiState(mode, { errorText = "", showRetryLoad = false } = {}) {
  $("apply-tpl-loading").hidden = mode !== "loading";
  $("apply-tpl-identical").hidden = mode !== "identical";
  $("apply-tpl-diff-wrap").hidden = mode !== "diff";
  const errBox = $("apply-tpl-error");
  if (errBox) {
    errBox.hidden = !errorText;
    if ($("apply-tpl-error-text")) $("apply-tpl-error-text").textContent = errorText;
    if ($("btn-retry-apply-tpl-load")) $("btn-retry-apply-tpl-load").hidden = !showRetryLoad;
  }
  const confirmBtn = $("btn-confirm-apply-template");
  const cancelBtn = $("btn-cancel-apply-template");
  if (mode === "diff") {
    confirmBtn.hidden = false;
    confirmBtn.disabled = false;
    cancelBtn.textContent = "取消";
  } else {
    confirmBtn.hidden = true;
    confirmBtn.disabled = true;
    cancelBtn.textContent = "关闭";
  }
}

async function openApplyTemplateModal(tplId) {
  if (settingsFormDirty) return showToast("请先保存或放弃看板规则草稿，再应用模板。");
  const tpl = currentTemplates.find((t) => t.id === tplId);
  if (!tpl) return showToast("未找到该规则模板");
  const targetGroupId = currentDash?.group?.id || activeGroupId;
  const targetGroupName = currentDash?.group?.name || currentDash?.settings?.family_name || targetGroupId;

  const reqSeq = (window.__applyTplSeq = (window.__applyTplSeq || 0) + 1);
  activeApplyState = {
    seq: reqSeq,
    groupId: targetGroupId,
    groupName: targetGroupName,
    template: tpl,
    freshSettings: null,
    patch: null,
    diffs: [],
    willBumpRuleVersion: false,
  };

  $("apply-tpl-group-name").textContent = targetGroupName;
  $("apply-tpl-name").textContent = tpl.name;
  $("apply-tpl-change-note").value = "";
  setApplyTemplateModalUiState("loading");
  $("modal-apply-template").hidden = false;

  try {
    const freshDash = await api(withGroupQuery("/api/admin/dashboard", targetGroupId));
    if (
      !activeApplyState ||
      activeApplyState.seq !== reqSeq ||
      activeApplyState.template.id !== tplId ||
      activeApplyState.groupId !== targetGroupId ||
      $("modal-apply-template").hidden
    ) {
      return;
    }
    const freshSettings = freshDash.settings || {};
    const freshGroupName = freshDash.group?.name || freshSettings.family_name || targetGroupName;
    $("apply-tpl-group-name").textContent = freshGroupName;

    const { diffs, patch, willBumpRuleVersion } = computeTemplateDiff(freshSettings, tpl.rules || {});
    activeApplyState.groupName = freshGroupName;
    activeApplyState.freshSettings = freshSettings;
    activeApplyState.patch = patch;
    activeApplyState.diffs = diffs;
    activeApplyState.willBumpRuleVersion = willBumpRuleVersion;

    if (diffs.length === 0) {
      setApplyTemplateModalUiState("identical");
      return;
    }

    const curVer = Math.max(1, Number(freshSettings.rule_version) || 1);
    const noticeEl = $("apply-tpl-ver-notice");
    if (willBumpRuleVersion) {
      noticeEl.textContent = `确认应用后，当前家庭组规则版本将从 v${curVer} 升至 v${curVer + 1}，普通成员需在侧边栏核对确认新约定（不会修改当前家庭组名称「${freshGroupName}」）。`;
      $("btn-confirm-apply-template").textContent = "确认覆盖并通知成员";
      $("apply-tpl-note-wrap").hidden = false;
    } else {
      noticeEl.textContent = `本次变更仅涉及显示与检测阈值，不会递增规则版本号（当前保持 v${curVer}），也不会修改家庭组名称。`;
      $("btn-confirm-apply-template").textContent = "确认覆盖配置";
      $("apply-tpl-note-wrap").hidden = true;
    }

    $("apply-tpl-diff-body").innerHTML = diffs
      .map(
        (d) => `
        <tr>
          <td class="diff-field-name">${escapeHtml(d.label)}</td>
          <td class="diff-old">${escapeHtml(d.oldVal)}</td>
          <td class="diff-new">${escapeHtml(d.newVal)}</td>
        </tr>`
      )
      .join("");

    setApplyTemplateModalUiState("diff");
  } catch (err) {
    if (!activeApplyState || activeApplyState.seq !== reqSeq || $("modal-apply-template").hidden) {
      return;
    }
    setApplyTemplateModalUiState("error", {
      errorText: "获取最新规则失败：" + (err?.message || "请检查网络连接"),
      showRetryLoad: true,
    });
  }
}

async function openInviteModal(memberId) {
  try {
    const gid = activeGroupId;
    const info = await api(withGroupQuery(`/api/invite-info/${encodeURIComponent(memberId)}`, gid));
    if (gid !== activeGroupId || info.groupId !== gid || info.memberId !== memberId) return;
    activeInviteInfo = info;
    $("inv-member-name").textContent = info.memberName;
    $("inv-releases-url").textContent = sanitizeGithubUpdateUrl(info.releasesUrl, DEFAULT_RELEASES_URL);
    $("inv-code-text").textContent = info.inviteCode;
    $("inv-terms-summary").textContent = info.termsSummary || "纯看板模式";
    $("inv-releases-link").href = sanitizeGithubUpdateUrl(info.releasesUrl, DEFAULT_RELEASES_URL);
    $("invite-local-warn").hidden = !info.isLocalOnly;
    const pendingNote = $("inv-pending-note");
    if (pendingNote) {
      if (info.joinStage === "pending_join") {
        pendingNote.hidden = false;
        pendingNote.textContent =
          "对方可以先绑定。确认入组后开始统计，入组前的个人用量不计入本组。";
      } else {
        pendingNote.hidden = true;
      }
    }
    const lockNote = $("inv-account-lock-note");
    if (lockNote) {
      if (info.targetAccountHash) {
        lockNote.hidden = false;
        lockNote.textContent =
          info.accountIsolationMode === "shared_owner_account"
            ? `绑定码已内置全组共享账号指纹锁（#${info.targetAccountHash.slice(0, 8)}…），成员挂在其他个人号上粘贴也会自动暂停防绑错。`
            : `绑定码已内置该成员预锁账号指纹（#${info.targetAccountHash.slice(0, 8)}…），仅统计匹配的家庭组账号。`;
      } else {
        lockNote.hidden = true;
      }
    }
    $("modal-invite").hidden = false;
  } catch (err) {
    showToast(err.message);
  }
}

function buildPlainInviteMessage(info) {
  const lines = [
    `邀请你加入「${info.familyName || "家庭组"}」额度看板`,
    info.termsSummary,
  ];
  if (info.joinStage === "pending_join") lines.push("可以先绑定，确认入组后才开始统计。");
  lines.push("", `下载${info.hasTemporaryPricing ? " v1.11.0 或更新版" : "最新版"}插件 · ${info.releasesUrl}`,
    "解压后，Windows 运行 install_windows.cmd，macOS / Linux 运行 bash install_macos_linux.sh。重启 Antigravity 并启用插件。",
    "打开右侧「家庭组额度看板」，粘贴最后一行并核对规则。绑定码仅供本人使用，请勿转发。", info.inviteCode);
  return lines.join("\n");
}

document.querySelectorAll(".index-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.tab;
    document.querySelectorAll(".index-tab").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    document.querySelectorAll(".tab-view").forEach((v) => {
      v.classList.toggle("active", v.id === "view-" + target);
    });
  });
});

document.querySelectorAll('input[name="ledger-mode"], input[name="tp-pricing-mode"], input[name="console-mode"], input[name="account-isolation-mode"]').forEach((el) => {
  el.addEventListener("change", () => {
    syncSettingsFormVisibility();
    updatePricePreview();
  });
});
$("set-owner-reclaim-enabled")?.addEventListener("change", () => {
  syncSettingsFormVisibility();
  updateUsageRulePreview();
});
document.querySelectorAll('input[name="tpl-ledger-mode"], input[name="tpl-3p-mode"]').forEach((el) => {
  el.addEventListener("change", syncTemplateEditorVisibility);
});
$("tpl-reclaim-enabled")?.addEventListener("change", syncTemplateEditorVisibility);
$("create-group-copy-from")?.addEventListener("change", updateCreateGroupRulePreview);

document.querySelectorAll("[data-close-modal]").forEach((btn) => {
  btn.addEventListener("click", () => {
    $(btn.dataset.closeModal).hidden = true;
    $("toast").classList.remove("show");
  });
});

document.addEventListener("click", async (e) => {
  const bannerSyncBtn = e.target.closest("[data-owner-banner-sync]");
  if (bannerSyncBtn) {
    const clearManualPaused = bannerSyncBtn.dataset.clearPaused === "1";
    await handleInstallOwner(bannerSyncBtn, { clearManualPaused });
    return;
  }

  const retryTplBtn = e.target.closest("[data-retry-templates]");
  if (retryTplBtn) {
    void loadTemplates();
    return;
  }

  const tplOpBtn = e.target.closest("[data-tpl-op]");
  if (tplOpBtn) {
    const op = tplOpBtn.dataset.tplOp;
    const tid = tplOpBtn.dataset.tplId;
    const tpl = currentTemplates.find((t) => t.id === tid);
    if (op === "apply") {
      await openApplyTemplateModal(tid);
    } else if (op === "edit" && tpl) {
      openTemplateEditorModal({ mode: "edit", template: tpl });
    } else if (op === "delete" && tpl) {
      const warnMsg = tpl.isBuiltin
        ? `删除预置模板「${tpl.name}」后重启不会自动恢复，确认删除吗？`
        : `确认删除规则模板「${tpl.name}」吗？（不会影响已套用该模板的家庭组）`;
      if (!confirm(warnMsg)) return;
      tplOpBtn.disabled = true;
      try {
        await api(`/api/admin/templates/${encodeURIComponent(tid)}`, { method: "DELETE" });
        showToast(`已删除模板「${tpl.name}」`);
        await loadTemplates({ silent: true });
      } catch (err) {
        showToast(err.message);
      } finally {
        tplOpBtn.disabled = false;
      }
    }
    return;
  }

  const grpBtn = e.target.closest("[data-select-group]");
  if (grpBtn) {
    await switchGroup(grpBtn.dataset.selectGroup);
    return;
  }

  const restoreBtn = e.target.closest("[data-restore-group]");
  if (restoreBtn) {
    if (!canLeaveGroup()) return;
    const gid = restoreBtn.dataset.restoreGroup;
    restoreBtn.disabled = true;
    try {
      const out = await api(`/api/admin/groups/${encodeURIComponent(gid)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "active" }),
      });
      setActiveGroupId(gid);
      showToast(out.hostPluginSynced ? "已恢复该家庭组显示并已自动同步到本机侧边栏" : "已恢复该家庭组显示");
      await refreshAll({ showLoading: true });
    } catch (err) {
      showToast(err.message);
    } finally {
      restoreBtn.disabled = false;
    }
    return;
  }

  const ackBtn = e.target.closest("[data-ack-alert]");
  if (ackBtn) {
    ackBtn.disabled = true;
    try {
      await api(withGroupQuery(`/api/admin/alerts/${encodeURIComponent(ackBtn.dataset.ackAlert)}/ack`), { method: "POST", body: "{}" });
      showToast("已标记为已读");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      ackBtn.disabled = false;
    }
    return;
  }

  const opBtn = e.target.closest("[data-op]");
  if (opBtn) {
    e.stopPropagation();
    const op = opBtn.dataset.op;
    const id = opBtn.dataset.id;
    if (op === "install-owner") {
      await handleInstallOwner(opBtn);
    } else if (op === "confirm-joined") {
      const mName = opBtn.dataset.name || "该成员";
      opBtn.disabled = true;
      try {
        await api(withGroupQuery(`/api/admin/members/${encodeURIComponent(id)}`), {
          method: "PATCH",
          body: JSON.stringify({ confirmJoined: true }),
        });
        showToast(`已确认「${mName}」正式入组，从此刻起开始统计用量`);
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      } finally {
        opBtn.disabled = false;
      }
    } else if (op === "invite") {
      await openInviteModal(id);
    } else if (op === "account-lock") {
      const m = (currentDash?.members || []).find((x) => x.id === id);
      if (!m) return;
      activeLockTarget = { groupId: currentDash?.group?.id || activeGroupId, memberId: id };
      $("lock-member-name").textContent = m.name;
      $("lock-current-status").textContent = m.boundAccountHash
        ? `当前已锁指纹：#${m.boundAccountHash.slice(0, 10)}…（${m.boundAccountLockedByAdmin ? "组长后台预锁，成员端不可自助换绑" : "成员首次同步自动锁定"}）`
        : "当前尚未锁定账号指纹（成员首次同步时将自动锁定当时登录的账号）。";
      $("edit-lock-email").value = "";
      $("edit-lock-hash-preview").textContent = "输入完整邮箱后将实时显示 20 位不可逆短指纹";
      $("edit-lock-hash-preview").className = "hash-preview-line";
      $("btn-clear-member-lock").hidden = !Boolean(m.boundAccountHash);
      $("modal-account-lock").hidden = false;
      $("edit-lock-email").focus();
    } else if (op === "edit-offer") {
      const m = currentDash?.members.find(x => x.id === id);
      if (!m || !dashboardReady || activeGroupId !== currentDash.group.id || m.lastSeenAt) return showToast("请刷新成员状态。");
      editingOffer = { id, group: activeGroupId, version: currentDash.settings.rule_version };
      $("offer-edit-title").textContent = "调整临时价 · " + m.name;
      prepareOffer("offer-edit-home", m.temporaryPricing, true);
      $("modal-offer").hidden = false;
    } else if (op === "topup") {
      const m = (currentDash?.members || []).find((x) => x.id === id);
      if (!m) return;
      activeTopupTarget = { groupId: currentDash?.group?.id || activeGroupId, memberId: id };
      $("topup-member-name").textContent = m.name;
      $("topup-current-bal").textContent = yuan(m.balanceFen);
      $("topup-yuan").value = "10";
      $("topup-note").value = "补充预存余额";
      $("modal-topup").hidden = false;
    } else if (op === "set-role") {
      const targetRole = opBtn.dataset.role === "co_owner" ? "co_owner" : "member";
      const mName = opBtn.dataset.name || "该成员";
      const confirmMsg =
        targetRole === "co_owner"
          ? `确认将「${mName}」设为「组长小号 / 代理组长」吗？\n\n设为组长小号后：该账号豁免按量扣费、豁免 3P 禁令与规则确认阻断，主号送中或离线时可自动接管权威水位，并自动同步到本机侧边栏。`
          : `确认将「${mName}」转为「普通成员」吗？\n\n转为普通成员后：后续用量将按组内规则正常参与计费与限制，并从本机自动同步的组长档案列表中移出。`;
      if (!confirm(confirmMsg)) return;
      opBtn.disabled = true;
      try {
        const res = await api(withGroupQuery(`/api/admin/members/${encodeURIComponent(id)}`), {
          method: "PATCH",
          body: JSON.stringify({ role: targetRole }),
        });
        showToast(
          targetRole === "co_owner"
            ? res.hostPluginSynced
              ? `已将「${mName}」设为组长小号，并自动同步到本机侧边栏`
              : `已将「${mName}」设为组长小号（免计费）`
            : res.hostPluginSynced
              ? `已将「${mName}」转为普通成员，并已更新本机侧边栏`
              : `已将「${mName}」转为普通成员`
        );
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      } finally {
        opBtn.disabled = false;
      }
    } else if (op === "toggle-pause") {
      const currentlyPaused = opBtn.dataset.paused === "1";
      opBtn.disabled = true;
      try {
        await api(withGroupQuery(`/api/admin/members/${encodeURIComponent(id)}`), {
          method: "PATCH",
          body: JSON.stringify({ status: currentlyPaused ? "active" : "paused" }),
        });
        showToast(currentlyPaused ? "已恢复该成员同步" : "已暂停该成员同步");
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      } finally {
        opBtn.disabled = false;
      }
    } else if (op === "rotate-token") {
      if (!confirm(`确认重置「${opBtn.dataset.name}」的绑定码吗？重置后原绑定码立即失效，需要将新绑定码发给对方。`)) return;
      opBtn.disabled = true;
      try {
        await api(withGroupQuery(`/api/admin/members/${encodeURIComponent(id)}`), {
          method: "PATCH",
          body: JSON.stringify({ rotateToken: true }),
        });
        showToast("已生成新绑定码，旧凭证已失效");
        await refreshAll();
        await openInviteModal(id);
      } catch (err) {
        showToast(err.message);
      } finally {
        opBtn.disabled = false;
      }
    } else if (op === "delete") {
      if (!confirm(`确认停用或移除「${opBtn.dataset.name}」吗？若该成员已有历史记录，系统会自动停用其绑定码并保留历史总账。`)) return;
      opBtn.disabled = true;
      try {
        const res = await api(withGroupQuery(`/api/admin/members/${encodeURIComponent(id)}`), { method: "DELETE" });
        showToast(res.message || "已处理该成员");
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      } finally {
        opBtn.disabled = false;
      }
    }
    return;
  }

  const row = e.target.closest("[data-toggle-member]");
  if (row) {
    const id = row.dataset.toggleMember;
    if (expandedMemberIds.has(id)) expandedMemberIds.delete(id);
    else expandedMemberIds.add(id);
    document.querySelectorAll(`.member-card[data-member-id="${CSS.escape(id)}"]`).forEach((card) => {
      card.classList.toggle("open", expandedMemberIds.has(id));
    });
  }
});

document.querySelectorAll(".quick-chip[data-yuan]").forEach((chip) => {
  chip.addEventListener("click", () => {
    $("topup-yuan").value = chip.dataset.yuan;
  });
});

document.querySelectorAll("[data-rule-preset]").forEach((chip) => {
  chip.addEventListener("click", () => {
    settingsFormDirty = true;
    const preset = chip.dataset.rulePreset;
    if (preset === "clear") {
      $("set-pool-floor").value = "0";
      $("set-member-cap").value = "0";
      $("set-restrict-3p").checked = false;
      if ($("set-owner-reclaim-enabled")) $("set-owner-reclaim-enabled").checked = false;
      $("set-usage-note").value = "";
      syncSettingsFormVisibility();
    } else if (preset === "floor20") {
      $("set-pool-floor").value = "20";
    } else if (preset === "cap50") {
      $("set-member-cap").value = "50";
    } else if (preset === "cap30") {
      $("set-member-cap").value = "30";
    } else if (preset === "cap25") {
      $("set-member-cap").value = "25";
    }
    updateUsageRulePreview();
    renderDraft();
  });
});

$("btn-jump-rules").addEventListener("click", () => {
  const settingsBtn = document.querySelector('.index-tab[data-tab="settings"]');
  if (settingsBtn) settingsBtn.click();
  showPreference("usage");
});

$("btn-open-create-group")?.addEventListener("click", openCreateGroupModal);
$("btn-open-create-group-settings")?.addEventListener("click", openCreateGroupModal);
$("btn-rename-group")?.addEventListener("click", openRenameGroupModal);
$("btn-rename-current-group-settings")?.addEventListener("click", openRenameGroupModal);
$("btn-open-create-template")?.addEventListener("click", () => openTemplateEditorModal({ mode: "create" }));
$("btn-save-current-as-template")?.addEventListener("click", () => {
  const curName = currentDash?.group?.name || currentDash?.settings?.family_name || "当前家庭组";
  openTemplateEditorModal({
    mode: "create",
    seedRules: collectSettingsFormRules(),
    seedName: `${curName} 规则模板`,
  });
});
$("btn-retry-apply-tpl-load")?.addEventListener("click", () => {
  if (activeApplyState?.template?.id) {
    void openApplyTemplateModal(activeApplyState.template.id);
  }
});
$("rename-group-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("btn-confirm-rename-group")?.click();
  }
});
$("btn-confirm-rename-group")?.addEventListener("click", async () => {
  const btn = $("btn-confirm-rename-group");
  const errEl = $("rename-group-error");
  const gid = activeRenameGroupId || currentDash?.group?.id || activeGroupId;
  const nextName = $("rename-group-input").value.trim().slice(0, 60);
  if (!nextName) {
    if (errEl) {
      errEl.textContent = "家庭组名称不能为空";
      errEl.hidden = false;
    }
    return;
  }
  if (errEl) errEl.hidden = true;
  btn.disabled = true;
  const prevText = btn.textContent;
  btn.textContent = "保存中…";
  try {
    await api(`/api/admin/groups/${encodeURIComponent(gid)}`, {
      method: "PATCH",
      body: JSON.stringify({ name: nextName }),
    });
    $("modal-rename-group").hidden = true;
    $("hdr-family-name").textContent = nextName;
    if (!settingsFormDirty && $("set-family-name")) {
      $("set-family-name").value = nextName;
    }
    showToast(`已将家庭组重命名为「${nextName}」`);
    await refreshAll();
  } catch (err) {
    if (errEl) {
      errEl.textContent = err?.message || "重命名失败";
      errEl.hidden = false;
    }
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
  }
});
$("btn-confirm-save-template")?.addEventListener("click", async () => {
  const btn = $("btn-confirm-save-template");
  const errEl = $("tpl-editor-error");
  const name = $("tpl-edit-name").value.trim().slice(0, 80);
  if (!name) {
    errEl.textContent = "请先填写模板名称";
    errEl.hidden = false;
    $("tpl-edit-name").focus();
    return;
  }
  const description = $("tpl-edit-desc").value.trim().slice(0, 300);
  const rawRec = $("tpl-edit-rec-count").value.trim();
  const recCount = rawRec ? Math.round(Number(rawRec)) : 0;
  if (rawRec && (!Number.isFinite(recCount) || recCount < 1 || recCount > 99)) {
    errEl.textContent = "推荐人数需为 1–99 的整数或留空";
    errEl.hidden = false;
    return;
  }
  const ledgerMode = document.querySelector('input[name="tpl-ledger-mode"]:checked')?.value === "prepaid" ? "prepaid" : "board_only";
  const tpMode = normalizeThirdPartyPricingMode(
    document.querySelector('input[name="tpl-3p-mode"]:checked')?.value || "flat"
  );
  const gemFen = Math.round(nonNegNumOrDefault($("tpl-gem-price").value, 0.9) * 100);
  const flat3pFen = Math.round(nonNegNumOrDefault($("tpl-3p-flat-price").value, 1.8) * 100);
  const subFen = Math.round(nonNegNumOrDefault($("tpl-3p-sub-price").value, 0.6) * 100);
  const overFen = Math.round(nonNegNumOrDefault($("tpl-3p-over-price").value, 1.2) * 100);
  const lowBalFen = Math.round(nonNegNumOrDefault($("tpl-low-bal-yuan").value, 2) * 100);

  const rules = {
    ...(recCount >= 1 ? { recommended_member_count: recCount } : {}),
    ledger_mode: ledgerMode,
    pricing_mode: "weekly_pct",
    gemini_fen_per_weekly_pct: gemFen,
    third_party_pricing_mode: tpMode,
    third_party_fen_per_weekly_pct: tpMode === "linked_gemini" ? overFen : flat3pFen,
    third_party_linked_sub_fen_per_pct: subFen,
    third_party_linked_over_fen_per_pct: overFen,
    default_low_balance_fen: lowBalFen,
    pool_reserve_floor_pct: normalizePctLimit($("tpl-pool-floor").value, 95),
    member_weekly_cap_pct: normalizePctLimit($("tpl-member-cap").value, 100),
    apply_cap_to_owner: Boolean($("tpl-apply-cap-owner").checked),
    restrict_3p_for_members: Boolean($("tpl-restrict-3p").checked),
    owner_reclaim_enabled: Boolean($("tpl-reclaim-enabled").checked),
    owner_reclaim_hours: normalizeOwnerReclaimHours($("tpl-reclaim-hours").value),
    owner_reclaim_threshold_pct: normalizeOwnerReclaimThresholdPct($("tpl-reclaim-threshold").value),
    usage_rule_note: $("tpl-usage-note").value.trim().slice(0, 180),
    quota_snapshot_authority: $("tpl-quota-authority").value || "owner_with_failover",
    show_peer_shares_to_members: Boolean($("tpl-show-peers").checked),
    broadcast_blackhole_to_members: Boolean($("tpl-broadcast-blackhole").checked),
    blackhole_warn_missing_pct: Number($("tpl-warn-pct").value) || 5,
    blackhole_critical_missing_pct: Number($("tpl-crit-pct").value) || 15,
  };

  errEl.hidden = true;
  btn.disabled = true;
  const prevText = btn.textContent;
  btn.textContent = "保存中…";
  try {
    if (editingTemplateId) {
      await api(`/api/admin/templates/${encodeURIComponent(editingTemplateId)}`, {
        method: "PATCH",
        body: JSON.stringify({ name, description, rules }),
      });
      showToast(`已更新模板「${name}」`);
    } else {
      await api("/api/admin/templates", {
        method: "POST",
        body: JSON.stringify({ name, description, rules }),
      });
      showToast(`已保存新模板「${name}」`);
    }
    $("modal-template-editor").hidden = true;
    editingTemplateId = "";
    await loadTemplates({ silent: true });
  } catch (err) {
    errEl.textContent = err?.message || "保存模板失败";
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
  }
});
$("btn-confirm-apply-template")?.addEventListener("click", async () => {
  if (!activeApplyState || !activeApplyState.patch || activeApplyState.diffs.length === 0) return;
  const state = activeApplyState;
  const btn = $("btn-confirm-apply-template");
  const errBox = $("apply-tpl-error");
  const errText = $("apply-tpl-error-text");
  const retryLoadBtn = $("btn-retry-apply-tpl-load");
  const changeNote = $("apply-tpl-change-note")?.value.trim().slice(0, 160) || "";

  if (errBox) errBox.hidden = true;
  if (retryLoadBtn) retryLoadBtn.hidden = true;
  btn.disabled = true;
  const prevText = btn.textContent;
  btn.textContent = "正在应用…";
  try {
    const payload = {
      ...state.patch,
      expectedRuleVersion: Number(state.freshSettings.rule_version || 1),
      ...(changeNote && state.willBumpRuleVersion ? { change_note: changeNote } : {}),
    };
    const res = await api(withGroupQuery("/api/admin/settings", state.groupId), {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    const nextVer = Number(res?.settings?.rule_version || 1);
    settingsFormDirty = false;
    $("modal-apply-template").hidden = true;
    activeApplyState = null;
    showToast(
      state.willBumpRuleVersion
        ? `已将模板「${state.template.name}」应用到「${state.groupName}」（规则版本 v${nextVer}）`
        : `已将模板「${state.template.name}」配置应用到「${state.groupName}」`
    );
    await refreshAll();
  } catch (err) {
    if (errBox && errText) {
      errText.textContent = "覆盖应用失败：" + (err?.message || "请重试");
      errBox.hidden = false;
    }
    btn.disabled = false;
    btn.textContent = "重试覆盖";
    return;
  }
  btn.disabled = false;
  btn.textContent = prevText;
});
$("btn-sync-all-owners")?.addEventListener("click", () => handleInstallOwner($("btn-sync-all-owners")));
$("btn-retry-load")?.addEventListener("click", () => refreshAll({ showLoading: true }));

let editingOffer = null;
function offersAvailable() {
  return Boolean(currentDash?.members.some(m => Object.hasOwn(m, "temporaryPricing"))) &&
    isPrepaidMode() && currentDash.settings.pricing_mode !== "weighted_units";
}
function prepareOffer(target, p = null, enabled = false) {
  $(target).appendChild($("offer-box"));
  $("offer-box").hidden = false;
  $("offer-on").checked = enabled;
  $("offer-lower").value = p?.lowerPct ?? 10;
  $("offer-upper").value = p?.upperPct ?? 20;
  $("offer-low").value = p ? p.lowFen / 100 : 8;
  $("offer-mid").value = p ? p.midFen / 100 : 12;
  $("offer-high").value = p ? p.highFen / 100 : 21;
  previewOffer();
}
function previewOffer() {
  $("offer-fields").hidden = !$("offer-on").checked;
  if ($("offer-fields").hidden) return null;
  const inputs = [...$("offer-fields").querySelectorAll("input")];
  const [lowerPct, upperPct, low, mid, high] = inputs.map(el => el.valueAsNumber);
  const [lowFen, midFen, highFen] = [low, mid, high].map(v => Math.round(100 * v));
  const err = inputs.some(el => !el.validity.valid) ? "请检查占比和金额。占比最多三位小数，金额最多两位小数。" :
    lowerPct >= upperPct ? "第二档终点要高于起点。" :
    lowFen > midFen || midFen > highFen ? "后一档总价不能低于前一档。" : "";
  $("offer-first").textContent = err ? "第一档" : `大于 0，低于 ${lowerPct}%`;
  $("offer-second").textContent = err ? "第二档" : `${lowerPct}% 至 ${upperPct}%（含两端）`;
  $("offer-third").textContent = err ? "第三档" : `超过 ${upperPct}%`;
  $("offer-preview").classList.toggle("invalid", !!err);
  $("offer-preview").textContent = err ||
    `首次进入第一档收 ${yuan(lowFen)}，升到第二档补 ${yuan(midFen-lowFen)}，再升档补 ${yuan(highFen-midFen)}。`;
  return err ? false : {lowerPct, upperPct, lowFen, midFen, highFen};
}
$("offer-box").addEventListener("input", previewOffer);
$("offer-create").addEventListener("click", () => {
  if (!isPrepaidMode() || settingsFormDirty) return showToast("请先保存按周占比计费的组规则。");
  if (!offersAvailable()) return showToast("请使用按周占比计费，并将云端升级到 v1.11.0 或更新版。");
  $("btn-open-add-member").click();
  if ($("modal-add-member").hidden) return;
  $("offer-on").checked = true;
  previewOffer();
  $("offer-box").scrollIntoView({ block: "center" });
});

$("offer-update").addEventListener("click", async () => {
  const edit = editingOffer;
  const temporaryPricing = previewOffer();
  if (temporaryPricing === false || $("offer-update").disabled) return;
  if (!edit || !dashboardReady || !offersAvailable() || edit.group !== activeGroupId || edit.group !== currentDash?.group?.id ||
      edit.version !== currentDash.settings.rule_version) return showToast("家庭组或规则已变化，请刷新后重新打开。");
  if (!confirm("保存后旧绑定码立即失效。确认调整这位成员的价格并生成新码？")) return;
  $("offer-update").disabled = true;
  try {
    await api(withGroupQuery("/api/admin/members/" + encodeURIComponent(edit.id), edit.group),
      { method:"PATCH", body: JSON.stringify({ temporaryPricing, rotateToken:true, expectedRuleVersion:edit.version }) });
    $("modal-offer").hidden = true;
    await refreshAll();
    if (activeGroupId === edit.group) await openInviteModal(edit.id);
  } catch(err) { showToast(err.message); }
  finally { $("offer-update").disabled = false; }
});

function syncAddMemberRoleUi(role, { adjustJoinStage = false } = {}) {
  const isCoOwner = role === "co_owner";
  $("add-prepaid-fields").hidden = isCoOwner || !isPrepaidMode();
  $("offer-box").hidden = isCoOwner || !offersAvailable();
  if (isCoOwner) { $("offer-on").checked = false; previewOffer(); }
  $("add-name").placeholder = isCoOwner ? "例如：组长小号、备用号" : "例如：林屿、小明";
  $("add-lock-email").placeholder = isCoOwner
    ? "建议填入小号邮箱，避免首次切号混绑（留空则首次同步时自动锁定）"
    : "留空则由成员首次同步时自动锁定当前账号";
  if (adjustJoinStage) {
    const targetStage = isCoOwner ? "active" : "pending_join";
    for (const r of document.querySelectorAll('input[name="add-join-stage"]')) {
      r.checked = r.value === targetStage;
    }
  }
}

document.querySelectorAll('input[name="add-member-role"]').forEach((el) => {
  el.addEventListener("change", () => {
    syncAddMemberRoleUi(el.value, { adjustJoinStage: true });
  });
});

$("btn-open-add-member").addEventListener("click", () => {
  if (!dashboardReady || !currentDash || activeGroupId !== currentDash.group?.id) return showToast("请先刷新当前家庭组。");
  addingToGroup = { id: activeGroupId, prepaid: isPrepaidMode(), version: currentDash.settings.rule_version };
  $("add-init-yuan").value = $("add-init-yuan").defaultValue;
  $("add-low-yuan").value = (nonNegNumOrDefault(currentDash.settings.default_low_balance_fen, 200) / 100).toFixed(2);
  $("add-name").value = "";
  $("add-note").value = "";
  $("add-lock-email").value = "";
  $("add-lock-hash-preview").textContent = "填后将锁定该成员仅统计指定邮箱，防止首次绑定挂错个人号。";
  $("add-lock-hash-preview").className = "hash-preview-line";
  for (const r of document.querySelectorAll('input[name="add-member-role"]')) {
    r.checked = r.value === "member";
  }
  prepareOffer("offer-home");
  syncAddMemberRoleUi("member", { adjustJoinStage: true });
  $("modal-add-member").hidden = false;
  $("add-name").focus();
  $("modal-add-member").querySelector(".modal-body").scrollTop = 0;
});

function findCrossGroupHashConflictLocal(hash, excludeGroupId = "", { checkSameGroupMembers = false, excludeMemberId = "" } = {}) {
  const clean = String(hash || "").trim().toLowerCase();
  if (!clean) return null;
  for (const g of currentGroups || []) {
    if (!g || g.status === "archived") continue;
    if (excludeGroupId && g.id === excludeGroupId) continue;
    const ownerAccounts = Array.isArray(g.ownerAccounts) && g.ownerAccounts.length > 0
      ? g.ownerAccounts
      : g.ownerBoundAccountHash
        ? [{ boundAccountHash: g.ownerBoundAccountHash, name: g.ownerName || "组长", role: "owner" }]
        : [];
    for (const acc of ownerAccounts) {
      const ownerH = String(acc?.boundAccountHash || "").trim().toLowerCase();
      if (ownerH && ownerH === clean) {
        return {
          scope: "cross_group",
          groupId: g.id,
          groupName: g.name || g.id,
          memberName: acc?.name || "组长",
        };
      }
    }
  }
  if (
    checkSameGroupMembers &&
    currentDash &&
    currentDash.settings?.account_isolation_mode !== "shared_owner_account"
  ) {
    for (const m of currentDash.members || []) {
      if (!m || m.status === "archived") continue;
      if (excludeMemberId && m.id === excludeMemberId) continue;
      const mh = String(m.boundAccountHash || "").trim().toLowerCase();
      if (mh && mh === clean) {
        return {
          scope: "same_group",
          groupId: currentDash.group?.id || activeGroupId,
          groupName: currentDash.group?.name || "当前家庭组",
          memberName: m.name || (m.role === "owner" ? "组长" : m.role === "co_owner" ? "组长小号" : "成员"),
        };
      }
    }
  }
  return null;
}

async function bindEmailHashPreview(inputId, previewId, emptyHint, opts = {}) {
  const inputEl = $(inputId);
  const previewEl = $(previewId);
  if (!inputEl || !previewEl) return;
  inputEl.addEventListener("input", async () => {
    const raw = inputEl.value.trim();
    if (!raw) {
      previewEl.textContent = emptyHint;
      previewEl.className = "hash-preview-line";
      return;
    }
    const h = await computeAccountFingerprintLocal(raw);
    if (!h) {
      previewEl.textContent = "请输入包含 @ 的完整邮箱地址以计算本地短指纹";
      previewEl.className = "hash-preview-line";
      return;
    }
    const excludeGid = typeof opts.excludeGroupId === "function" ? opts.excludeGroupId() : "";
    const excludeMid = typeof opts.excludeMemberId === "function" ? opts.excludeMemberId() : "";
    const conflict = opts.checkCrossGroupConflict
      ? findCrossGroupHashConflictLocal(h, excludeGid, {
          checkSameGroupMembers: Boolean(opts.checkSameGroupMembers),
          excludeMemberId: excludeMid,
        })
      : null;
    if (conflict) {
      if (conflict.scope === "same_group") {
        previewEl.textContent = `警告：该邮箱指纹 (#${h.slice(0, 8)}…) 已绑定给本家庭组的「${conflict.memberName}」，独立账号锁模式下两位成员不能使用同一邮箱，请核对！`;
      } else {
        previewEl.textContent = `警告：该邮箱指纹 (#${h.slice(0, 8)}…) 已绑定给活跃家庭组「${conflict.groupName}」，同一邮箱不能同时绑定两个活跃家庭组，请核对邮箱！`;
      }
      previewEl.className = "hash-preview-line warn";
      return;
    }
    previewEl.textContent = `本地短指纹预览：#${h}（仅上传此 20 位不可逆哈希，明文邮箱不离开浏览器）`;
    previewEl.className = "hash-preview-line ready";
  });
}

void bindEmailHashPreview(
  "create-group-owner-email",
  "create-group-hash-preview",
  "填后将直接为新组组长预锁账号指纹，避免切号时误绑其他组邮箱。",
  { checkCrossGroupConflict: true }
);
void bindEmailHashPreview(
  "add-lock-email",
  "add-lock-hash-preview",
  "填后将锁定该成员仅统计指定邮箱，防止首次绑定挂错个人号。",
  {
    checkCrossGroupConflict: true,
    checkSameGroupMembers: true,
    excludeGroupId: () => currentDash?.group?.id || activeGroupId,
  }
);
void bindEmailHashPreview(
  "edit-lock-email",
  "edit-lock-hash-preview",
  "输入完整邮箱后将实时显示 20 位不可逆短指纹",
  {
    checkCrossGroupConflict: true,
    checkSameGroupMembers: true,
    excludeGroupId: () => activeLockTarget?.groupId || currentDash?.group?.id || activeGroupId,
    excludeMemberId: () => activeLockTarget?.memberId || "",
  }
);
void bindEmailHashPreview(
  "set-shared-email",
  "shared-email-hash-preview",
  "留空则保持上方已锁指纹不变",
  { checkCrossGroupConflict: true, excludeGroupId: () => currentDash?.group?.id || activeGroupId }
);

$("btn-confirm-create-group")?.addEventListener("click", async () => {
  const btn = $("btn-confirm-create-group");
  if (btn.disabled) return;
  if (!canLeaveGroup()) return;
  const name = $("create-group-name").value.trim();
  if (!name) return showToast("请先填写家庭组名称");
  const rawEmail = $("create-group-owner-email").value.trim();
  const rawSeed = $("create-group-copy-from").value || "";
  btn.disabled = true;
  try {
    let ownerAccountHash = "";
    if (rawEmail) {
      ownerAccountHash = await computeAccountFingerprintLocal(rawEmail);
      if (!ownerAccountHash) {
        showToast("预锁组长邮箱格式不正确，需包含 @ 或留空");
        return;
      }
    }
    let templateId;
    let copyFromGroupId;
    if (rawSeed.startsWith("tpl:")) templateId = rawSeed.slice(4);
    else if (rawSeed.startsWith("grp:")) copyFromGroupId = rawSeed.slice(4);
    else if (rawSeed) copyFromGroupId = rawSeed;

    const out = await api("/api/admin/groups", {
      method: "POST",
      body: JSON.stringify({
        name,
        templateId: templateId || undefined,
        copyFromGroupId: copyFromGroupId || undefined,
        ownerAccountHash: ownerAccountHash || undefined,
      }),
    });
    $("create-group-owner-email").value = "";
    $("modal-create-group").hidden = true;
    if (out.group?.id) {
      setActiveGroupId(out.group.id);
      expandedMemberIds.clear();
      settingsFormDirty = false;
      isolationFormDirty = false;
    }
    showToast(
      out.hostPluginSynced
        ? `已创建家庭组「${name}」，并已自动同步到本机侧边栏（切换 Google 账号自动跟随）`
        : `已创建家庭组「${name}」，点击「同步全部组长档案」即可写入本机插件`
    );
    await refreshAll({ showLoading: true, forceRefillForms: true });
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("btn-archive-current-group")?.addEventListener("click", async () => {
  if (!canLeaveGroup()) return;
  const targetGroupId = currentDash?.group?.id || activeGroupId;
  const curName = currentDash?.group?.name || currentDash?.settings?.family_name || targetGroupId;
  if (!confirm(`确认归档家庭组「${curName}」吗？归档后会从顶部切换轨隐藏，成员历史余额与对账记录将完整保留，日后可随时在设置中恢复。`)) {
    return;
  }
  const btn = $("btn-archive-current-group");
  btn.disabled = true;
  try {
    const out = await api(`/api/admin/groups/${encodeURIComponent(targetGroupId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "archived" }),
    });
    const nextActive = currentGroups.find((g) => g.status !== "archived" && g.id !== targetGroupId);
    setActiveGroupId(nextActive ? nextActive.id : "default");
    expandedMemberIds.clear();
    settingsFormDirty = false;
    isolationFormDirty = false;
    showToast(out.hostPluginSynced ? `已归档「${curName}」并从本机侧边栏清理，历史账目完整保留` : `已归档「${curName}」，历史账目完整保留`);
    await refreshAll({ showLoading: true, forceRefillForms: true });
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("btn-confirm-add-member").addEventListener("click", async () => {
  const btn = $("btn-confirm-add-member");
  const name = $("add-name").value.trim();
  if (!name) return showToast("请先填写成员称呼");
  const rawEmail = $("add-lock-email").value.trim();
  let boundAccountHash = "";
  if (rawEmail) {
    boundAccountHash = await computeAccountFingerprintLocal(rawEmail);
    if (!boundAccountHash) return showToast("预锁邮箱格式不正确，需包含 @ 或留空");
  }
  const role =
    document.querySelector('input[name="add-member-role"]:checked')?.value === "co_owner"
      ? "co_owner"
      : "member";
  const joinStage =
    document.querySelector('input[name="add-join-stage"]:checked')?.value === "active"
      ? "active"
      : "pending_join";
  if (btn.disabled) return;
  if (!dashboardReady || !addingToGroup || addingToGroup.id !== activeGroupId ||
      addingToGroup.id !== currentDash?.group?.id || addingToGroup.prepaid !== isPrepaidMode() ||
      addingToGroup.version !== currentDash.settings.rule_version) {
    return showToast("家庭组或规则有变化，请刷新后重新添加。");
  }
  const prepaid = isPrepaidMode() && role !== "co_owner";
  const temporaryPricing = prepaid && !$("offer-box").hidden ? previewOffer() : null;
  if (temporaryPricing === false) return $("offer-preview").scrollIntoView({ block: "nearest" });
  if (temporaryPricing && !offersAvailable()) return showToast("云端版本或计费模式已变化，请重新打开。");
  if (prepaid && (!$("add-init-yuan").reportValidity() || !$("add-low-yuan").reportValidity())) return;
  btn.disabled = true;
  try {
    const out = await api(withGroupQuery("/api/admin/members"), {
      method: "POST",
      body: JSON.stringify({
        name,
        role,
        joinStage,
        expectedRuleVersion: addingToGroup.version,
        ...(temporaryPricing ? { temporaryPricing } : {}),
        initialBalanceFen: prepaid ? Math.round(Number($("add-init-yuan").value) * 100) : 0,
        lowBalanceFen: prepaid ? Math.round(Number($("add-low-yuan").value) * 100) : role === "co_owner" ? 0 : 200,
        note: $("add-note").value.trim(),
        boundAccountHash,
        boundAccountLockedByAdmin: Boolean(boundAccountHash),
      }),
    });
    $("add-lock-email").value = "";
    $("modal-add-member").hidden = true;
    await refreshAll();
    if (role === "co_owner") {
      showToast(
        out.hostPluginSynced
          ? `已添加组长小号「${name}」，并已自动同步到本机侧边栏（切号登录小号时自动跟随切换）`
          : `已添加组长小号「${name}」（免计费），点击「装到本机」或右上角「同步全部组长档案」即可写入本机插件`
      );
    } else if (out.member?.id) {
      await openInviteModal(out.member.id);
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("btn-save-member-lock").addEventListener("click", async () => {
  if (!activeLockTarget?.memberId) return;
  const target = { ...activeLockTarget };
  const rawEmail = $("edit-lock-email").value.trim();
  if (!rawEmail) return showToast("请先输入该成员的家庭组邮箱");
  const hash = await computeAccountFingerprintLocal(rawEmail);
  if (!hash) return showToast("邮箱格式不正确，需包含 @");
  const btn = $("btn-save-member-lock");
  btn.disabled = true;
  try {
    const out = await api(withGroupQuery(`/api/admin/members/${encodeURIComponent(target.memberId)}`, target.groupId), {
      method: "PATCH",
      body: JSON.stringify({ boundAccountHash: hash, boundAccountLockedByAdmin: true }),
    });
    $("edit-lock-email").value = "";
    $("modal-account-lock").hidden = true;
    showToast(
      out.hostPluginSynced
        ? `已锁定成员账号指纹 (#${hash.slice(0, 8)}…) 并同步到本机侧边栏`
        : `已锁定成员账号指纹 (#${hash.slice(0, 8)}…)`
    );
    await refreshAll();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("btn-clear-member-lock").addEventListener("click", async () => {
  if (!activeLockTarget?.memberId) return;
  const target = { ...activeLockTarget };
  const btn = $("btn-clear-member-lock");
  btn.disabled = true;
  try {
    const out = await api(withGroupQuery(`/api/admin/members/${encodeURIComponent(target.memberId)}`, target.groupId), {
      method: "PATCH",
      body: JSON.stringify({ clearAccountLock: true }),
    });
    $("edit-lock-email").value = "";
    $("modal-account-lock").hidden = true;
    showToast(
      out.hostPluginSynced
        ? "已清除账号锁并同步更新本机侧边栏"
        : "已清除该成员账号锁，允许其重新绑定账号"
    );
    await refreshAll();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("btn-lock-owner-account").addEventListener("click", () => {
  const ownerHash = String(currentDash?.summary?.ownerBoundAccountHash || "");
  if (!ownerHash) {
    return showToast("组长插件尚未同步到当前账号指纹，请先打开 Antigravity 侧边栏同步一次");
  }
  isolationFormDirty = true;
  pendingSharedAccountHash = ownerHash;
  $("set-shared-email").value = "";
  $("shared-email-hash-preview").textContent = "已选定组长当前同步账号指纹，点击下方「保存账号锁与档位」即可生效";
  $("shared-email-hash-preview").className = "hash-preview-line ready";
  renderSharedHashStatus();
});

$("btn-clear-shared-hash").addEventListener("click", () => {
  isolationFormDirty = true;
  pendingSharedAccountHash = "";
  $("set-shared-email").value = "";
  $("shared-email-hash-preview").textContent = "已清空共享指纹，保存后生效";
  $("shared-email-hash-preview").className = "hash-preview-line";
  renderSharedHashStatus();
});

$("btn-save-isolation").addEventListener("click", async () => {
  const targetGroupId = currentDash?.group?.id || activeGroupId;
  if (!dashboardReady || targetGroupId !== activeGroupId) return showToast("请先刷新当前家庭组。");
  const mode = document.querySelector('input[name="account-isolation-mode"]:checked')?.value || "per_member_lock";
  const planTier = $("set-plan-tier").value || "auto";
  const typedEmail = $("set-shared-email").value.trim();
  let finalSharedHash = pendingSharedAccountHash;
  if (mode === "shared_owner_account" && typedEmail) {
    finalSharedHash = await computeAccountFingerprintLocal(typedEmail);
    if (!finalSharedHash) return showToast("共享邮箱格式不正确，需包含 @");
  }
  if (mode === "shared_owner_account" && !finalSharedHash) {
    return showToast("开启「全组共用同一登录账号」需先锁定组长账号或输入共享邮箱");
  }
  const btn = $("btn-save-isolation");
  btn.disabled = true;
  try {
    await api(withGroupQuery("/api/admin/settings", targetGroupId), {
      method: "PATCH",
      body: JSON.stringify({
        account_isolation_mode: mode,
        shared_account_hash: mode === "shared_owner_account" ? finalSharedHash : "",
        plan_tier: planTier,
      }),
    });
    $("set-shared-email").value = "";
    isolationFormDirty = false;
    showToast("账号归属锁与套餐档位已保存");
    await refreshAll();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("btn-copy-releases-url").addEventListener("click", async () => {
  if (!activeInviteInfo) return;
  await navigator.clipboard?.writeText(activeInviteInfo.releasesUrl).catch(() => {});
  showToast("已复制 GitHub Releases 下载页链接");
});

$("btn-copy-code-only").addEventListener("click", async () => {
  if (!activeInviteInfo) return;
  await navigator.clipboard?.writeText(activeInviteInfo.inviteCode).catch(() => {});
  showToast("已复制纯文本绑定码");
});

$("btn-copy-full-invite").addEventListener("click", async () => {
  if (!activeInviteInfo) return;
  await navigator.clipboard?.writeText(buildPlainInviteMessage(activeInviteInfo)).catch(() => {});
  showToast("已复制完整邀请说明，可直接发给朋友");
});

$("btn-confirm-topup").addEventListener("click", async () => {
  if (!activeTopupTarget?.memberId) return;
  const target = { ...activeTopupTarget };
  const amountFen = Math.round((Number($("topup-yuan").value) || 0) * 100);
  if (amountFen === 0) return showToast("请输入非 0 金额");
  const btn = $("btn-confirm-topup");
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    await api(withGroupQuery(`/api/admin/members/${encodeURIComponent(target.memberId)}/transactions`, target.groupId), {
      method: "POST",
      body: JSON.stringify({
        kind: amountFen > 0 ? "topup" : "adjust",
        amountFen,
        note: $("topup-note").value.trim(),
      }),
    });
    $("modal-topup").hidden = true;
    showToast(`已记录余额变动（${amountFen > 0 ? "+" : ""}${yuan(amountFen)}）`);
    await refreshAll();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

function showPreference(section) {
  for (const nav of document.querySelectorAll("[data-pref]")) {
    const selected = nav.dataset.pref === section;
    nav.setAttribute("aria-pressed", String(selected));
    $(nav.getAttribute("aria-controls")).hidden = !selected;
  }
  $("pref-actions").hidden = !["billing", "usage", "sync"].includes(section);
  if ($("view-settings").getBoundingClientRect().top < 0) $("view-settings").scrollIntoView({ block: "start" });
}
function canLeaveGroup() {
  if (savingRules) return false;
  return !(settingsFormDirty || isolationFormDirty) || confirm("切换后会丢弃当前组未保存的更改，继续吗？");
}
function getDraft() {
  const rules = collectSettingsFormRules();
  const { patch, willBumpRuleVersion } = computeTemplateDiff(draftBase, rules);
  patch.family_name = $("set-family-name").value.trim() || "家庭组共享额度看板";
  if (!rules.owner_reclaim_enabled) {
    delete patch.owner_reclaim_hours;
    delete patch.owner_reclaim_threshold_pct;
  }
  // 只提交主动更改，避免定时刷新后把其他窗口修改的显示设置、单价或组名写回去。
  const changes = Object.fromEntries(Object.entries(patch).filter(([k,v]) => draftBase[k] !== v));
  const numeric = document.querySelectorAll(".pref-pane.settings-panel input[type=number]");
  const invalid = [...numeric].find(el => !el.closest(".sub-box[hidden], .field-pair[hidden], .form-field[hidden]") &&
    (el.value === "" || !el.validity.valid));
  const badPrice = rules.ledger_mode === "prepaid" && rules.third_party_pricing_mode === "linked_gemini" &&
    rules.third_party_linked_sub_fen_per_pct > rules.third_party_linked_over_fen_per_pct;
  const error = invalid ? "请检查" + $("view-settings").querySelector('label[for="' + invalid.id + '"]').textContent :
    badPrice ? "补贴价不能高于超出部分的单价" : "";
  return { changes, willBumpRuleVersion, error, invalid };
}
function renderDraft() {
  const impact = $("pref-impact");
  const save = $("btn-save-settings");
  save.disabled = true;
  if (!draftBase) {
    impact.textContent = "等待连接家庭组";
    return;
  }
  const { changes, willBumpRuleVersion, error, invalid } = getDraft();
  const keys = Object.keys(changes);
  const ver = Number(draftBase.rule_version || 1);
  const stale = ver !== Number(currentDash.settings.rule_version || 1);
  const sections = new Set(keys.map(k =>
    /^(ledger_mode|gemini_|third_party_|default_low_balance)/.test(k) ? "billing" :
    /^(pool_|member_|apply_cap|restrict_|owner_reclaim_|usage_rule_note)/.test(k) ? "usage" : "sync"));
  if (invalid) sections.add(invalid.closest(".pref-pane").id.slice(5));
  settingsFormDirty = Boolean(keys.length || error);
  for (const nav of document.querySelectorAll("[data-pref]")) {
    nav.toggleAttribute("data-dirty", sections.has(nav.dataset.pref) ||
      (nav.dataset.pref === "account" && isolationFormDirty) || (nav.dataset.pref === "storage" && consoleCfgFormDirty));
  }
  $("billing-context").textContent = (currentDash.group?.name || draftBase.family_name) +
    " · 规则 v" + ver + " · " + (draftBase.ledger_mode === "prepaid" ? "正在按量扣费" : "当前不扣费");
  const warning = !dashboardReady ? "连接中断，请刷新后再保存。" :
    stale ? "规则已更新，请放弃旧草稿并重新核对。" : error;
  impact.dataset.impact = warning ? "warn" : settingsFormDirty ? "changed" : "";
  impact.textContent = warning || (savingRules ? "正在保存…" :
    !settingsFormDirty ? "规则 v" + ver + " · 暂无更改" :
    willBumpRuleVersion ? "保存后升至 v" + (ver + 1) + "，普通成员需重新确认。" :
      "规则仍为 v" + ver + "，成员无需重新确认。");
  $("pref-reset").hidden = !settingsFormDirty && !stale;
  $("pref-reset").disabled = savingRules;
  save.disabled = !!warning || !settingsFormDirty || savingRules;
  save.textContent = sections.size > 1 ? "保存 " + sections.size + " 个分区" : "保存看板规则";
}
document.querySelectorAll("[data-pref]").forEach(nav => {
  nav.addEventListener("click", () => showPreference(nav.dataset.pref));
});
for (const evt of ["input", "change"]) $("view-settings").addEventListener(evt, renderDraft);
$("pref-reset").addEventListener("click", () => {
  if (savingRules || !currentDash) return;
  settingsFormDirty = false;
  applyDashboard(currentDash);
  void refreshAll();
});
window.addEventListener("beforeunload", e => {
  if (!settingsFormDirty && !isolationFormDirty && !consoleCfgFormDirty) return;
  e.preventDefault();
  e.returnValue = "";
});
document.querySelectorAll('input[name="account-isolation-mode"]').forEach((el) => {
  el.addEventListener("change", () => {
    isolationFormDirty = true;
  });
});
$("set-shared-email")?.addEventListener("input", () => {
  isolationFormDirty = true;
});
$("set-plan-tier")?.addEventListener("change", () => {
  isolationFormDirty = true;
});
document.querySelectorAll('input[name="console-mode"]').forEach((el) => {
  el.addEventListener("change", () => {
    consoleCfgFormDirty = true;
  });
});
$("cfg-worker-url")?.addEventListener("input", () => {
  consoleCfgFormDirty = true;
});

$("set-gem-price").addEventListener("input", updatePricePreview);
$("set-3p-price").addEventListener("input", updatePricePreview);
$("set-3p-linked-sub")?.addEventListener("input", updatePricePreview);
$("set-3p-linked-over")?.addEventListener("input", updatePricePreview);
$("set-pool-floor").addEventListener("input", updateUsageRulePreview);
$("set-member-cap").addEventListener("input", updateUsageRulePreview);
$("set-apply-cap-owner").addEventListener("change", updateUsageRulePreview);
$("set-restrict-3p").addEventListener("change", () => { updateUsageRulePreview(); updatePricePreview(); });
$("set-owner-reclaim-hours")?.addEventListener("input", updateUsageRulePreview);
$("set-owner-reclaim-threshold")?.addEventListener("input", updateUsageRulePreview);
$("set-usage-note").addEventListener("input", updateUsageRulePreview);

$("btn-save-settings").addEventListener("click", async () => {
  renderDraft();
  if ($("btn-save-settings").disabled) return;
  const { changes, willBumpRuleVersion } = getDraft();
  const targetGroupId = currentDash.group.id;
  if (targetGroupId !== activeGroupId) return;
  const expectedRuleVersion = Number(draftBase.rule_version || 1);
  if (willBumpRuleVersion && !confirm("将「" + currentDash.group.name + "」的规则更新至 v" +
    (expectedRuleVersion + 1) + "？普通成员需要重新确认。")) return;
  const panes = document.querySelectorAll(".pref-pane.settings-panel");
  savingRules = true;
  panes.forEach(el => { el.inert = true; });
  renderDraft();
  try {
    const result = await api(withGroupQuery("/api/admin/settings", targetGroupId), {
      method: "PATCH",
      body: JSON.stringify({ ...changes, expectedRuleVersion }),
    });
    if (currentDash.group.id === targetGroupId) {
      settingsFormDirty = false;
      applyDashboard({ ...currentDash, settings: result.settings });
    }
    showToast("看板规则已保存");
    await refreshAll();
  } catch (err) {
    showToast(err.message);
    await refreshAll();
  } finally {
    panes.forEach(el => { el.inert = false; });
    savingRules = false;
    renderDraft();
  }
});

$("cfg-admin-secret").addEventListener("input", () => { consoleCfgFormDirty = true; });
$("btn-save-console-cfg").addEventListener("click", async () => {
  if (!canLeaveGroup()) return;
  const mode = document.querySelector('input[name="console-mode"]:checked')?.value || "local";
  try {
    await api("/api/console-config", {
      method: "PATCH",
      body: JSON.stringify({
        mode,
        cloudWorkerUrl: $("cfg-worker-url").value.trim(),
        adminSecret: $("cfg-admin-secret").value.trim(),
      }),
    });
    $("cfg-admin-secret").value = "";
    consoleCfgFormDirty = false;
    showToast("存储设置已保存");
    await refreshAll({ showLoading: true, forceRefillForms: true });
  } catch (err) {
    showToast(err.message);
  }
});

async function handleInstallOwner(triggerBtn = null, { clearManualPaused = false } = {}) {
  if (triggerBtn) triggerBtn.disabled = true;
  try {
    const out = await api("/api/install-owner-local", {
      method: "POST",
      body: JSON.stringify({ clearManualPaused: Boolean(clearManualPaused) }),
    });
    const count = Number(out.syncedGroupsCount || 1);
    const ownerAccs = Number(out.syncedOwnerAccountsCount || count);
    const total = Number(out.totalProfilesCount || ownerAccs);
    const resumeNote = clearManualPaused ? "，并已解除手动暂停" : "";
    showToast(
      ownerAccs > 1
        ? `已备份旧插件并同步 ${count} 个家庭组共 ${ownerAccs} 个组长/小号档案到本机（本机共 ${total} 个档案${resumeNote}）`
        : `已备份旧插件并同步组长档案到本机（${out.memberName}${resumeNote}）`
    );
    await refreshAll();
  } catch (err) {
    showToast("安装失败：" + err.message);
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

$("btn-install-owner-settings").addEventListener("click", () => handleInstallOwner($("btn-install-owner-settings")));
$("btn-refresh").addEventListener("click", () => refreshAll({ showLoading: true }));

$("btn-demo-seed").addEventListener("click", async () => {
  const btn = $("btn-demo-seed");
  btn.disabled = true;
  try {
    const out = await api(withGroupQuery("/api/demo/seed"), { method: "POST", body: "{}" });
    showToast(out.message || "已填充示例数据");
    await refreshAll();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

function renderConsoleUpdateUi() {
  const curVer = String(currentUpdateMeta?.version || "1.11.0");
  const fallbackRel = sanitizeGithubUpdateUrl(currentUpdateMeta?.releasesUrl, DEFAULT_RELEASES_URL);
  $("console-cur-ver-badge").textContent = "v" + curVer;
  $("console-releases-link").href = sanitizeGithubUpdateUrl(currentUpdateInfo?.releasesUrl, fallbackRel);
  $("chk-console-auto-update").checked = consoleAutoCheckUpdates !== false;

  const upd = currentUpdateInfo;
  const shouldNotify = Boolean(upd && upd.ok && upd.shouldNotify && upd.latestVersion);
  $("btn-console-update-pill").hidden = !shouldNotify;
  if (shouldNotify) {
    $("console-update-pill-label").textContent = "新版 v" + upd.latestVersion;
  }

  const box = $("console-update-box");
  if (!upd) {
    box.innerHTML = '<div>当前版本 <strong>v' + escapeHtml(curVer) + '</strong>，点击下方按钮即可从 GitHub Releases 检查最新更新。</div>';
    return;
  }
  const relUrl = sanitizeGithubUpdateUrl(upd.releaseUrl || upd.releasesUrl, fallbackRel);
  const safeZipUrl = upd.zipDownloadUrl ? sanitizeGithubUpdateUrl(upd.zipDownloadUrl, "") : "";
  if (!upd.ok) {
    box.innerHTML = `
      <div class="console-update-title is-err">检查更新暂未连通</div>
      <div style="margin-top:3px;">${escapeHtml(upd.error || "更新检查暂不可用")}</div>
      <div class="console-update-actions">
        <a class="btn-soft" style="text-decoration:none;" href="${escapeHtml(relUrl)}" target="_blank" rel="noopener">前往 Releases 页 ↗</a>
      </div>`;
    return;
  }

  const dateStr = upd.publishedAt ? String(upd.publishedAt).slice(0, 10) : "";
  const srcNote = upd.source === "github_atom" ? " · Atom 源" : "";
  if (upd.updateAvailable) {
    const ignoredTag = upd.isIgnored ? '<span class="role-tag">已忽略此版本</span>' : "";
    const notesHtml = upd.bodySnippet ? `<div class="console-update-notes">${escapeHtml(upd.bodySnippet)}</div>` : "";
    const zipBtn = safeZipUrl
      ? `<a class="btn-soft" style="text-decoration:none;" href="${escapeHtml(safeZipUrl)}" target="_blank" rel="noopener">下载插件 ZIP</a>`
      : "";
    const ignoreBtn = upd.isIgnored
      ? `<button type="button" class="btn-soft" data-console-upd="unignore">取消忽略</button>`
      : `<button type="button" class="btn-soft" data-console-upd="ignore" data-ver="${escapeHtml(upd.latestVersion)}">忽略此版本</button>`;
    box.innerHTML = `
      <div class="console-update-title has-new">发现新版本 v${escapeHtml(upd.latestVersion)}${ignoredTag}</div>
      <div style="color:var(--muted);margin-top:2px;">当前 v${escapeHtml(curVer)}${dateStr ? " · 发布于 " + escapeHtml(dateStr) : ""}${srcNote}</div>
      ${notesHtml}
      <div class="console-update-actions">
        <a class="ext-btn-primary" href="${escapeHtml(relUrl)}" target="_blank" rel="noopener">前往下载 v${escapeHtml(upd.latestVersion)} ↗</a>
        ${zipBtn}
        <button type="button" class="btn-soft" data-console-upd="copy" data-url="${escapeHtml(relUrl)}">复制链接</button>
        ${ignoreBtn}
      </div>`;
    return;
  }

  const sameTag = String(upd.latestVersion || "") === curVer;
  const subInfo = sameTag
    ? (dateStr ? `最新 Release 发布于 ${escapeHtml(dateStr)}` : "与 GitHub 最新版本一致")
    : `GitHub 最新 Release 为 v${escapeHtml(upd.latestVersion)}${dateStr ? " · " + escapeHtml(dateStr) : ""}`;
  box.innerHTML = `
    <div class="console-update-title">已是最新版本 v${escapeHtml(curVer)}</div>
    <div style="color:var(--muted);margin-top:2px;">${subInfo}${srcNote}</div>
    <div class="console-update-actions">
      <a class="btn-soft" style="text-decoration:none;" href="${escapeHtml(relUrl)}" target="_blank" rel="noopener">查看更新日志 ↗</a>
    </div>`;
}

async function loadConsoleUpdateStatus() {
  try {
    const res = await api("/api/update/status");
    currentUpdateMeta = res.meta || null;
    currentUpdateInfo = res.update || null;
    consoleAutoCheckUpdates = res.autoCheckUpdates !== false;
    renderConsoleUpdateUi();
    if (!consoleStartupUpdateChecked) {
      consoleStartupUpdateChecked = true;
      if (consoleAutoCheckUpdates) {
        setTimeout(() => {
          void checkConsoleUpdates(false);
        }, 2000);
      }
    }
  } catch {}
}

async function checkConsoleUpdates(force = false) {
  const btn = $("btn-console-check-update");
  if (force && btn) {
    btn.disabled = true;
    btn.textContent = "检查中…";
  }
  try {
    const tokenHeaders = consoleToken ? { "X-Console-Token": consoleToken } : {};
    const res = force
      ? await fetch("/api/update/check", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...tokenHeaders },
          body: JSON.stringify({ force: true }),
        }).then((r) => r.json())
      : await fetch("/api/update/check", { headers: tokenHeaders }).then((r) => r.json());
    if (res && typeof res === "object") {
      currentUpdateInfo = res;
      renderConsoleUpdateUi();
      if (force) {
        if (!res.ok) showToast(res.error || "更新检查未连通");
        else if (res.updateAvailable) showToast("发现新版本 v" + res.latestVersion);
        else showToast("当前已是最新版本 v" + (res.currentVersion || currentUpdateMeta?.version || "1.11.0"));
      }
    }
  } catch (err) {
    if (force) showToast("检查更新失败：" + err.message);
  } finally {
    if (force && btn) {
      btn.disabled = false;
      btn.textContent = "立即检查更新";
    }
  }
}

$("btn-console-update-pill").addEventListener("click", () => {
  const settingsBtn = document.querySelector('.index-tab[data-tab="settings"]');
  if (settingsBtn) settingsBtn.click();
  showPreference("storage");
  $("console-update-panel")?.scrollIntoView({ behavior: "smooth", block: "center" });
});

$("btn-console-check-update").addEventListener("click", () => {
  void checkConsoleUpdates(true);
});

$("chk-console-auto-update").addEventListener("change", async (e) => {
  const checked = Boolean(e.currentTarget.checked);
  try {
    await api("/api/update/settings", { method: "POST", body: JSON.stringify({ autoCheckUpdates: checked }) });
    consoleAutoCheckUpdates = checked;
    showToast(checked ? "已开启启动时静默检查更新" : "已关闭启动时自动检查更新");
  } catch (err) {
    showToast(err.message);
  }
});

$("console-update-box").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-console-upd]");
  if (!btn) return;
  const act = btn.dataset.consoleUpd;
  if (act === "copy") {
    await navigator.clipboard?.writeText(btn.dataset.url || "").catch(() => {});
    showToast("已复制 GitHub Releases 链接");
  } else if (act === "ignore") {
    const ver = btn.dataset.ver || currentUpdateInfo?.latestVersion || "";
    try {
      const res = await api("/api/update/ignore", { method: "POST", body: JSON.stringify({ version: ver }) });
      if (res.update) currentUpdateInfo = res.update;
      renderConsoleUpdateUi();
      showToast(`已忽略 v${ver}，更高版本发布时将恢复提醒`);
    } catch (err) {
      showToast(err.message);
    }
  } else if (act === "unignore") {
    try {
      const res = await api("/api/update/ignore", { method: "POST", body: JSON.stringify({ version: "" }) });
      if (res.update) currentUpdateInfo = res.update;
      renderConsoleUpdateUi();
      showToast("已恢复新版本更新提醒");
    } catch (err) {
      showToast(err.message);
    }
  }
});

refreshAll();
loadConsoleUpdateStatus();
setInterval(refreshAll, 45000);
