/**
 * 内置 GitHub Releases 更新检查与显式一键安全更新服务 (v1.10.1 · 零第三方依赖 · 零外部子进程 · 跨平台)
 *
 * 隐私与安全边界：
 * 1. 仅向公开 GitHub 仓库（api.github.com、github.com、objects.githubusercontent.com、release-assets.githubusercontent.com）
 *    发起只读 HTTPS GET 请求；
 * 2. 严格遵守家庭组插件隐私约定：不读取系统注册表、不扫描本机进程或代理软件配置、零外部子进程调用，
 *    仅复用用户在「连接配置」中显式填写的 proxyUrl 或标准 HTTPS_PROXY / HTTP_PROXY 环境变量；
 * 3. GitHub API 触发 403/429 频率限制或超时时，自动降级至公开 releases.atom 源，免 Token 稳定检查；
 * 4. 绝不后台自动安装；仅用户显式点击「一键安全更新」时下载 SHA256SUMS.txt 与官方构建包，
 *    先验 SHA-256 签名，再以纯 Node Buffer + zlib.inflateRawSync 解包并逐项拦截 Zip-Slip/符号链接/CRC-32 篡改，
 *    最后在自动备份后逐文件原子覆盖（100% 保留 sidecars/ledger/config.json），任意一步异常即完整回滚。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_REPO_URL = "https://github.com/Curelove/agy-family-ledger";
export const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_UPDATE_RESP_BYTES = 2 * 1024 * 1024;
export const MAX_SHA256SUMS_BYTES = 64 * 1024;
export const MAX_ZIP_DOWNLOAD_BYTES = 16 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 64;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 24 * 1024 * 1024;
const MAX_AUTO_BACKUPS = 15;

export const DEFAULT_ALLOWED_DOWNLOAD_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

export const ALLOWED_PLUGIN_FILES = [
  "plugin.json",
  "README.md",
  "assets/logo.svg",
  "sidecars/ledger/collector.mjs",
  "sidecars/ledger/config.default.json",
  "sidecars/ledger/main.mjs",
  "sidecars/ledger/panel.html",
  "sidecars/ledger/sidecar.json",
  "sidecars/ledger/update-service.mjs",
];

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function getDefaultUpdateCachePath() {
  return path.join(os.homedir(), ".gemini", "antigravity", "sidecar_data", "agy-family-ledger", "update_cache.json");
}

export function parseGithubRepo(repoUrl) {
  const raw = String(repoUrl || "").trim();
  if (!raw) return null;
  const httpsMatch = /github\.com\/([^/\s]+)\/([^/\s#?]+)/i.exec(raw);
  if (httpsMatch) {
    return { owner: httpsMatch[1], repo: httpsMatch[2].replace(/\.git$/i, "") };
  }
  const sshMatch = /github\.com:([^/\s]+)\/([^/\s#?]+)/i.exec(raw);
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2].replace(/\.git$/i, "") };
  }
  return null;
}

function parseSemverParts(v) {
  const clean = String(v || "").trim().replace(/^v/i, "");
  const [coreRaw, preRaw = ""] = clean.split("-", 2);
  const nums = coreRaw.split(".").map((n) => {
    const x = parseInt(n, 10);
    return Number.isFinite(x) ? x : 0;
  });
  return {
    major: nums[0] || 0,
    minor: nums[1] || 0,
    patch: nums[2] || 0,
    pre: preRaw.trim(),
  };
}

export function sanitizeGithubUpdateUrl(rawUrl, fallbackUrl = `${DEFAULT_REPO_URL}/releases`) {
  const s = String(rawUrl || "").trim();
  if (!s) return fallbackUrl;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") return fallbackUrl;
    if (u.username || u.password) return fallbackUrl;
    const host = u.hostname.toLowerCase();
    if (!DEFAULT_ALLOWED_DOWNLOAD_HOSTS.includes(host)) {
      return fallbackUrl;
    }
    return u.toString();
  } catch {
    return fallbackUrl;
  }
}

export function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] > pb[key]) return 1;
    if (pa[key] < pb[key]) return -1;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  const aParts = pa.pre.split(".");
  const bParts = pb.pre.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const ai = aParts[i];
    const bi = bParts[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const na = Number(ai);
      const nb = Number(bi);
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai > bi ? 1 : -1;
    }
  }
  return 0;
}

export function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

export function computeUpdateNotificationState(result, ignoredVersion = "") {
  const cleanIgnored = String(ignoredVersion || "").trim().replace(/^v/i, "");
  if (!result || !result.ok || !result.latestVersion) {
    return {
      ignoredVersion: cleanIgnored,
      isIgnored: false,
      shouldNotify: false,
    };
  }
  const updateAvailable = Boolean(result.updateAvailable);
  const isIgnored = Boolean(
    updateAvailable && cleanIgnored && compareSemver(result.latestVersion, cleanIgnored) <= 0
  );
  return {
    ignoredVersion: cleanIgnored,
    isIgnored,
    shouldNotify: Boolean(updateAvailable && !isIgnored),
  };
}

function normalizeProxyString(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (!u.hostname || !u.port) return "";
    return u.toString();
  } catch {
    return "";
  }
}

export function resolveConfiguredProxyUrl(explicitProxy = "") {
  const candidate =
    String(explicitProxy || "").trim() ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    "";
  return normalizeProxyString(candidate);
}

function assertAllowedDownloadUrl(rawUrl, allowedHosts = DEFAULT_ALLOWED_DOWNLOAD_HOSTS) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("安全拦截：下载地址格式无效");
  }
  if (u.protocol !== "https:") {
    throw new Error(`安全拦截：仅允许 https:// 加密下载（拒绝 ${u.protocol}）`);
  }
  if (u.username || u.password) {
    throw new Error("安全拦截：下载地址不允许包含凭据");
  }
  const allowSet = new Set(
    (Array.isArray(allowedHosts) && allowedHosts.length ? allowedHosts : DEFAULT_ALLOWED_DOWNLOAD_HOSTS)
      .map((h) => String(h || "").trim().toLowerCase())
      .filter(Boolean)
  );
  const host = u.hostname.toLowerCase();
  if (!allowSet.has(host)) {
    throw new Error(`安全拦截：拒绝非官方白名单下载域名 (${host})`);
  }
  return u;
}

function requestViaHttpConnect(
  targetUrl,
  proxyUrl,
  { timeoutMs = 7000, headers = {}, maxBytes = MAX_UPDATE_RESP_BYTES, asBuffer = false } = {}
) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const proxy = new URL(proxyUrl);
    const port = Number(target.port) || 443;
    const hostPort = `${target.hostname}:${port}`;
    const proxyAuth =
      proxy.username || proxy.password
        ? "Basic " +
          Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")
        : "";

    let settled = false;
    let connectReq = null;
    let tlsSock = null;
    let httpsReq = null;

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { connectReq?.destroy?.(); } catch {}
      try { httpsReq?.destroy?.(); } catch {}
      try { tlsSock?.destroy?.(); } catch {}
      reject(err);
    };

    const timer = setTimeout(() => {
      finishErr(new Error(`请求超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: "CONNECT",
      path: hostPort,
      headers: {
        Host: hostPort,
        ...(proxyAuth ? { "Proxy-Authorization": proxyAuth } : {}),
      },
    });

    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch {}
        finishErr(new Error(`代理 CONNECT 失败 (HTTP ${res.statusCode})`));
        return;
      }

      tlsSock = tls.connect({
        socket,
        servername: target.hostname,
      });

      tlsSock.once("error", finishErr);

      httpsReq = https.request(
        {
          hostname: target.hostname,
          port,
          path: `${target.pathname}${target.search}`,
          method: "GET",
          headers: {
            Host: target.hostname,
            "User-Agent": "agy-family-ledger-updater",
            Accept: asBuffer ? "application/octet-stream, */*;q=0.8" : "application/vnd.github+json",
            ...headers,
          },
          createConnection: () => tlsSock,
          agent: false,
        },
        (httpsRes) => {
          const contentLen = Number(httpsRes.headers?.["content-length"] || 0);
          if (Number.isFinite(contentLen) && contentLen > maxBytes) {
            finishErr(new Error(`响应体超出大小限制（上限 ${maxBytes} 字节）`));
            return;
          }
          const chunks = [];
          let totalBytes = 0;
          httpsRes.on("error", finishErr);
          httpsRes.on("data", (c) => {
            totalBytes += c.length;
            if (totalBytes > maxBytes) {
              finishErr(new Error(`响应体超出大小限制（上限 ${maxBytes} 字节）`));
              return;
            }
            chunks.push(c);
          });
          httpsRes.on("end", () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { tlsSock?.destroy?.(); } catch {}
            const rawBuf = Buffer.concat(chunks);
            resolve({
              statusCode: httpsRes.statusCode || 0,
              headers: httpsRes.headers || {},
              body: asBuffer ? rawBuf : rawBuf.toString("utf8"),
            });
          });
        }
      );

      httpsReq.on("error", finishErr);
      httpsReq.end();
    });

    connectReq.on("error", finishErr);
    connectReq.end();
  });
}

function requestDirectHttps(
  targetUrl,
  { timeoutMs = 7000, headers = {}, maxBytes = MAX_UPDATE_RESP_BYTES, asBuffer = false } = {}
) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      reject(err);
    };
    const req = https.request(
      {
        hostname: target.hostname,
        port: Number(target.port) || 443,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers: {
          "User-Agent": "agy-family-ledger-updater",
          Accept: asBuffer ? "application/octet-stream, */*;q=0.8" : "application/vnd.github+json",
          ...headers,
        },
      },
      (res) => {
        const contentLen = Number(res.headers?.["content-length"] || 0);
        if (Number.isFinite(contentLen) && contentLen > maxBytes) {
          finishErr(new Error(`响应体超出大小限制（上限 ${maxBytes} 字节）`));
          return;
        }
        const chunks = [];
        let totalBytes = 0;
        res.on("error", finishErr);
        res.on("data", (c) => {
          totalBytes += c.length;
          if (totalBytes > maxBytes) {
            finishErr(new Error(`响应体超出大小限制（上限 ${maxBytes} 字节）`));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const rawBuf = Buffer.concat(chunks);
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers || {},
            body: asBuffer ? rawBuf : rawBuf.toString("utf8"),
          });
        });
      }
    );

    const timer = setTimeout(() => {
      finishErr(new Error(`请求超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    req.on("error", finishErr);
    req.end();
  });
}

export async function httpsGetBuffer(
  url,
  {
    proxyUrl = "",
    timeoutMs = 25000,
    headers = {},
    maxRedirects = 5,
    maxBytes = MAX_ZIP_DOWNLOAD_BYTES,
    allowedHosts = DEFAULT_ALLOWED_DOWNLOAD_HOSTS,
  } = {}
) {
  let curUrl = assertAllowedDownloadUrl(url, allowedHosts).toString();
  let curHeaders = { ...(headers || {}) };
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const curParsed = assertAllowedDownloadUrl(curUrl, allowedHosts);
    let resp;
    if (proxyUrl) {
      const proxyTimeout = Math.min(timeoutMs, Math.max(8000, Math.floor(timeoutMs * 0.65)));
      const directTimeout = Math.min(timeoutMs, Math.max(6000, Math.floor(timeoutMs * 0.5)));
      try {
        resp = await requestViaHttpConnect(curUrl, proxyUrl, {
          timeoutMs: proxyTimeout,
          headers: curHeaders,
          maxBytes,
          asBuffer: true,
        });
      } catch (proxyErr) {
        try {
          resp = await requestDirectHttps(curUrl, {
            timeoutMs: directTimeout,
            headers: curHeaders,
            maxBytes,
            asBuffer: true,
          });
        } catch {
          throw proxyErr;
        }
      }
    } else {
      resp = await requestDirectHttps(curUrl, {
        timeoutMs,
        headers: curHeaders,
        maxBytes,
        asBuffer: true,
      });
    }

    if ([301, 302, 303, 307, 308].includes(resp.statusCode) && resp.headers?.location) {
      const nextUrl = new URL(resp.headers.location, curUrl);
      assertAllowedDownloadUrl(nextUrl.toString(), allowedHosts);
      if (nextUrl.hostname.toLowerCase() !== curParsed.hostname.toLowerCase()) {
        const sanitized = {};
        for (const [k, v] of Object.entries(curHeaders)) {
          if (!/^(authorization|cookie)$/i.test(k)) sanitized[k] = v;
        }
        curHeaders = sanitized;
      }
      curUrl = nextUrl.toString();
      continue;
    }

    if (resp.statusCode < 200 || resp.statusCode >= 300) {
      const err = new Error(`HTTP ${resp.statusCode}`);
      err.statusCode = resp.statusCode;
      throw err;
    }

    return Buffer.isBuffer(resp.body) ? resp.body : Buffer.from(resp.body || "");
  }
  throw new Error("重定向次数过多");
}

export async function httpsGetText(url, { proxyUrl = "", timeoutMs = 7000, headers = {}, maxRedirects = 3 } = {}) {
  let curUrl = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let resp;
    if (proxyUrl) {
      const proxyTimeout = Math.min(timeoutMs, 4500);
      const directTimeout = Math.min(timeoutMs, 3500);
      try {
        resp = await requestViaHttpConnect(curUrl, proxyUrl, { timeoutMs: proxyTimeout, headers });
      } catch (proxyErr) {
        try {
          resp = await requestDirectHttps(curUrl, { timeoutMs: directTimeout, headers });
        } catch {
          throw proxyErr;
        }
      }
    } else {
      resp = await requestDirectHttps(curUrl, { timeoutMs, headers });
    }

    if ([301, 302, 307, 308].includes(resp.statusCode) && resp.headers?.location) {
      const nextUrl = new URL(resp.headers.location, curUrl);
      if (nextUrl.protocol !== "https:") {
        throw new Error("拒绝非 HTTPS 重定向目标");
      }
      curUrl = nextUrl.toString();
      continue;
    }

    if (resp.statusCode < 200 || resp.statusCode >= 300) {
      const err = new Error(`HTTP ${resp.statusCode}`);
      err.statusCode = resp.statusCode;
      err.responseBody = resp.body;
      throw err;
    }

    return resp.body || "";
  }
  throw new Error("重定向次数过多");
}

export async function httpsGetJson(url, opts = {}) {
  const text = await httpsGetText(url, opts);
  return JSON.parse(text || "null");
}

function parseSingleAtomEntry(entryXml, fallbackRepoUrl) {
  const linkMatch = /<link\b[^>]*href=["']([^"']+)["'][^>]*>/i.exec(entryXml);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(entryXml);
  const updatedMatch = /<updated\b[^>]*>([\s\S]*?)<\/updated>/i.exec(entryXml);
  const contentMatch = /<content\b[^>]*>([\s\S]*?)<\/content>/i.exec(entryXml);
  const idMatch = /<id\b[^>]*>([\s\S]*?)<\/id>/i.exec(entryXml);

  const rawHref = linkMatch?.[1] ? decodeHtmlEntities(linkMatch[1].trim()) : "";
  const fallbackReleases = sanitizeGithubUpdateUrl(`${fallbackRepoUrl}/releases`);
  let releaseUrl = fallbackReleases;
  if (rawHref) {
    try {
      releaseUrl = sanitizeGithubUpdateUrl(new URL(rawHref, fallbackRepoUrl).toString(), fallbackReleases);
    } catch {}
  }

  let tagName = "";
  const tagFromUrl = /\/releases\/tag\/([^/?#]+)/i.exec(releaseUrl);
  if (tagFromUrl?.[1]) {
    try {
      tagName = decodeURIComponent(tagFromUrl[1].trim());
    } catch {
      tagName = tagFromUrl[1].trim();
    }
  }
  if (!tagName && idMatch?.[1]) {
    const idSegs = idMatch[1].trim().split("/");
    tagName = idSegs[idSegs.length - 1] || "";
  }
  if (!tagName) return null;

  const title = decodeHtmlEntities(
    decodeHtmlEntities((titleMatch?.[1] || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"))
  ).trim();
  const updated = (updatedMatch?.[1] || "").trim();
  const rawHtml = decodeHtmlEntities((contentMatch?.[1] || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"));
  const plainBody = decodeHtmlEntities(
    rawHtml
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<\/(?:p|li|h[1-6]|div|tr|blockquote)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 900);

  return {
    tag_name: tagName,
    name: title || tagName,
    html_url: releaseUrl,
    published_at: updated,
    body: plainBody,
    assets: [],
    _source: "github_atom",
  };
}

export function parseReleasesAtom(xml, fallbackRepoUrl = DEFAULT_REPO_URL) {
  const src = String(xml || "");
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  const parsed = [];
  let m;
  while ((m = entryRe.exec(src)) !== null && parsed.length < 20) {
    const item = parseSingleAtomEntry(m[1], fallbackRepoUrl);
    if (item && item.tag_name) parsed.push(item);
  }
  if (!parsed.length) return null;
  if (parsed.length === 1) return parsed[0];

  const isSemverTag = (tag) => /^v?\d+\.\d+\.\d+/i.test(String(tag || "").trim());
  const semverItems = parsed.filter((item) => isSemverTag(item.tag_name));
  if (!semverItems.length) return parsed[0];

  const stableItems = semverItems.filter((item) => !parseSemverParts(item.tag_name).pre);
  const pool = stableItems.length ? stableItems : semverItems;
  pool.sort((a, b) => compareSemver(b.tag_name, a.tag_name));
  return pool[0];
}

export function parseSha256Sums(text, targetFileName = "") {
  const sums = {};
  const lines = String(text || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const rawName = match[2].trim().replace(/^\.\//, "");
    if (!rawName || rawName === "__proto__" || rawName === "constructor" || rawName === "prototype") {
      continue;
    }
    sums[rawName] = hash;
    const baseName = rawName.split(/[\\/]/).pop();
    if (
      baseName &&
      baseName !== "__proto__" &&
      baseName !== "constructor" &&
      baseName !== "prototype" &&
      !Object.prototype.hasOwnProperty.call(sums, baseName)
    ) {
      sums[baseName] = hash;
    }
  }
  if (targetFileName) {
    const key = String(targetFileName).trim();
    return Object.prototype.hasOwnProperty.call(sums, key) ? sums[key] : null;
  }
  return sums;
}

function mapArchiveEntryToPluginRel(normName) {
  if (normName.startsWith("agy-family-ledger-plugin/agy-family-ledger/")) {
    return normName.slice("agy-family-ledger-plugin/agy-family-ledger/".length);
  }
  if (normName.startsWith("agy-family-ledger/")) {
    return normName.slice("agy-family-ledger/".length);
  }
  return null;
}

function assertSafeArchiveEntryName(rawName) {
  if (!rawName || typeof rawName !== "string") {
    throw new Error("安全拦截：ZIP 包含空路径条目");
  }
  if (rawName.includes("\0")) {
    throw new Error("安全拦截：ZIP 条目路径包含空字节");
  }
  if (rawName.startsWith("/") || rawName.startsWith("\\")) {
    throw new Error(`安全拦截：ZIP 包含绝对路径条目 (${rawName})`);
  }
  if (rawName.includes(":")) {
    throw new Error(`安全拦截：ZIP 条目路径包含非法冒号或盘符 (${rawName})`);
  }
  if (rawName.includes("..")) {
    throw new Error(`安全拦截：ZIP 包含路径穿越条目 (${rawName})`);
  }
  const segs = rawName.split(/[\\/]/);
  for (const seg of segs) {
    if (seg === "..") {
      throw new Error(`安全拦截：ZIP 包含路径穿越条目 (${rawName})`);
    }
  }
}

function findZipEocdOffset(buf) {
  const minPos = Math.max(0, buf.length - 22 - 65535);
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        return pos;
      }
    }
  }
  return -1;
}

/**
 * 纯 Node Buffer + zlib.inflateRawSync ZIP 安全解包器（零外部子进程）：
 * - 校验 EOCD / Central Directory / Local File Header 一致性；
 * - 仅允许压缩方式 0 (Store) 与 8 (Deflate)，拒绝加密位、分卷与 ZIP64；
 * - 强制门禁：条目数 <= 64、总解压体积 <= 24 MB、逐条目 CRC-32 校验；
 * - 严拒任意条目含 \0、..、:、前导 / 或 \ 及 UNIX Symlink 外部属性；
 * - 剥离官方打包前缀，忽略外层安装脚本/说明，严格仅提取 ALLOWED_PLUGIN_FILES 白名单（永不提取 config.json），
 *   并校验白名单完整及 plugin.json.version 与目标版本一致。
 */
export function extractZipArchivePure(
  zipBuffer,
  {
    allowedFiles = ALLOWED_PLUGIN_FILES,
    maxEntries = MAX_ZIP_ENTRIES,
    maxTotalUncompressedBytes = MAX_ZIP_UNCOMPRESSED_BYTES,
    expectedVersion = "",
  } = {}
) {
  const buf = Buffer.isBuffer(zipBuffer)
    ? zipBuffer
    : zipBuffer instanceof Uint8Array
      ? Buffer.from(zipBuffer)
      : null;
  if (!buf || buf.length < 22) {
    throw new Error("更新包不是有效的 ZIP 文件（体积过小）");
  }

  const eocdOffset = findZipEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new Error("更新包不是有效的 ZIP 文件（未找到 EOCD 目录尾）");
  }

  const diskNo = buf.readUInt16LE(eocdOffset + 4);
  const cdDiskNo = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNo !== 0 || cdDiskNo !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error("安全拦截：不支持分卷或多磁盘 ZIP 更新包");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("安全拦截：不支持 ZIP64 格式更新包");
  }
  if (totalEntries <= 0) {
    throw new Error("更新包为空，不含任何文件");
  }
  if (totalEntries > maxEntries) {
    throw new Error(`安全拦截：ZIP 条目数量 (${totalEntries}) 超出安全上限 (${maxEntries})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("更新包结构损坏（Central Directory 越界）");
  }

  const allowedList = Array.isArray(allowedFiles) && allowedFiles.length ? allowedFiles : ALLOWED_PLUGIN_FILES;
  const allowedSet = new Set(
    allowedList.filter((f) => f && f !== "sidecars/ledger/config.json" && path.posix.basename(f).toLowerCase() !== "config.json")
  );
  const files = new Map();
  let totalUncompressed = 0;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > cdEnd || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`更新包 Central Directory 第 ${idx + 1} 项结构损坏`);
    }

    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc32 = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const extAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + commentLen > cdEnd) {
      throw new Error(`更新包 Central Directory 第 ${idx + 1} 项长度越界`);
    }

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    // 1. 拒绝加密条目
    if ((flags & 0x1) !== 0) {
      throw new Error(`安全拦截：拒绝加密 ZIP 条目 (${rawName})`);
    }

    // 2. 拒绝 UNIX 符号链接与非常规设备条目（对全包所有条目生效）
    const unixMode = (extAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`安全拦截：ZIP 包含符号链接条目 (${rawName})`);
    }
    if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
      throw new Error(`安全拦截：ZIP 包含非常规文件类型条目 (${rawName})`);
    }

    // 3. 拒绝 Zip-Slip / 绝对路径 / 盘符 / 空字节（在前缀剥离前校验原始条目名）
    assertSafeArchiveEntryName(rawName);

    // 4. 仅允许 Store (0) 与 Deflate (8)
    if (method !== 0 && method !== 8) {
      throw new Error(`安全拦截：不支持的 ZIP 压缩方式 (${method})：${rawName}`);
    }

    const normName = rawName.replace(/\\/g, "/");
    if (normName.endsWith("/")) {
      if (uncompSize !== 0) {
        throw new Error(`安全拦截：ZIP 目录条目含异常数据 (${rawName})`);
      }
      continue;
    }

    if (uncompSize > maxTotalUncompressedBytes || totalUncompressed + uncompSize > maxTotalUncompressedBytes) {
      throw new Error(`安全拦截：ZIP 解压总体积超出安全上限 (${Math.round(maxTotalUncompressedBytes / (1024 * 1024))} MB)`);
    }

    // 5. 校验 Local File Header 与 Central Directory 一致性
    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`更新包本地文件头损坏 (${rawName})`);
    }
    const lhFlags = buf.readUInt16LE(localHeaderOffset + 6);
    const lhMethod = buf.readUInt16LE(localHeaderOffset + 8);
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    if ((lhFlags & 0x1) !== 0) {
      throw new Error(`安全拦截：拒绝加密 ZIP 条目 (${rawName})`);
    }
    if (lhMethod !== method) {
      throw new Error(`更新包压缩方式头信息不一致 (${rawName})`);
    }
    const lhNameEnd = localHeaderOffset + 30 + lhNameLen;
    if (lhNameEnd > cdOffset) {
      throw new Error(`更新包本地文件名越界 (${rawName})`);
    }
    const lhName = buf.subarray(localHeaderOffset + 30, lhNameEnd).toString("utf8");
    if (lhName !== rawName) {
      throw new Error(`安全拦截：ZIP 本地头与目录头文件名不一致 (${rawName})`);
    }

    const dataStart = lhNameEnd + lhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) {
      throw new Error(`更新包压缩数据区越界 (${rawName})`);
    }

    const compSlice = buf.subarray(dataStart, dataEnd);
    const remainingBudget = Math.max(0, maxTotalUncompressedBytes - totalUncompressed);
    let outBuf;
    if (method === 0) {
      if (compSlice.length !== uncompSize) {
        throw new Error(`更新包 Store 条目长度异常 (${rawName})`);
      }
      if (compSlice.length > remainingBudget) {
        throw new Error(`安全拦截：ZIP 解压总体积超出安全上限 (${Math.round(maxTotalUncompressedBytes / (1024 * 1024))} MB)`);
      }
      outBuf = Buffer.from(compSlice);
    } else {
      try {
        outBuf = zlib.inflateRawSync(compSlice, { maxOutputLength: remainingBudget });
      } catch (inflateErr) {
        if (
          inflateErr?.code === "ERR_BUFFER_TOO_LARGE" ||
          /maxOutputLength|Cannot create a Buffer/i.test(String(inflateErr?.message || ""))
        ) {
          throw new Error(`安全拦截：ZIP 解压总体积超出安全上限 (${Math.round(maxTotalUncompressedBytes / (1024 * 1024))} MB)`);
        }
        throw new Error(`ZIP 解压失败 (${rawName})：${inflateErr?.message || inflateErr}`);
      }
      if (outBuf.length !== uncompSize) {
        throw new Error(`更新包条目解压长度校验失败 (${rawName})`);
      }
    }

    totalUncompressed += outBuf.length;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      throw new Error(`安全拦截：ZIP 解压总体积超出安全上限 (${Math.round(maxTotalUncompressedBytes / (1024 * 1024))} MB)`);
    }

    const actualCrc = computeCrc32(outBuf);
    if (actualCrc !== crc32) {
      throw new Error(`安全拦截：ZIP 条目 CRC-32 校验失败 (${rawName})`);
    }

    const relPath = mapArchiveEntryToPluginRel(normName);
    if (!relPath) continue;
    if (relPath === "sidecars/ledger/config.json" || path.posix.basename(relPath).toLowerCase() === "config.json") {
      continue;
    }
    if (!allowedSet.has(relPath)) continue;
    if (files.has(relPath)) {
      throw new Error(`安全拦截：更新包含重复白名单文件 (${relPath})`);
    }
    files.set(relPath, outBuf);
  }

  const missing = [];
  for (const rel of allowedSet) {
    if (!files.has(rel)) missing.push(rel);
  }
  if (missing.length > 0) {
    throw new Error(`更新包缺少必需插件文件：${missing.join("、")}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(files.get("plugin.json").toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("更新包内 plugin.json 格式损坏");
  }
  const manifestVersion = String(manifest?.version || "").trim().replace(/^v/i, "");
  if (!manifestVersion || !SEMVER_RE.test(manifestVersion)) {
    throw new Error("更新包内 plugin.json 版本号非法");
  }
  const cleanExpected = String(expectedVersion || "").trim().replace(/^v/i, "");
  if (cleanExpected && manifestVersion !== cleanExpected) {
    throw new Error(`安全拦截：更新包内版本号 (v${manifestVersion}) 与目标版本 (v${cleanExpected}) 不一致`);
  }

  return {
    files,
    manifest,
    entryCount: totalEntries,
    totalUncompressedBytes: totalUncompressed,
  };
}

function formatBackupStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function assertNoSymlinksInDestination(pluginRoot) {
  const absRoot = path.resolve(pluginRoot);
  if (!fs.existsSync(absRoot)) {
    throw new Error(`安全拦截：插件根目录不存在 (${absRoot})`);
  }
  const rootStat = fs.lstatSync(absRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("安全拦截：插件根目录非法或为符号链接");
  }
  const realRoot = fs.realpathSync(absRoot);

  const checkWalk = (dirPath) => {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, ent.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`安全拦截：目标目录包含符号链接 (${path.relative(absRoot, full)})`);
      }
      const realFull = fs.realpathSync(full);
      const relRealFull = path.relative(realRoot, realFull);
      if (relRealFull.startsWith("..") || path.isAbsolute(relRealFull)) {
        throw new Error(`安全拦截：目标真实路径越出插件目录 (${path.relative(absRoot, full)})`);
      }
      if (dirPath === absRoot && ent.name === "backups") {
        // 核验 backups 子目录（auto / latest-current）本身绝非符号链接或 Junction
        for (const sub of ["auto", "latest-current"]) {
          const subPath = path.join(full, sub);
          if (fs.existsSync(subPath)) {
            const subSt = fs.lstatSync(subPath);
            if (subSt.isSymbolicLink()) {
              throw new Error(`安全拦截：备份子目录为符号链接 (backups/${sub})`);
            }
            const subReal = fs.realpathSync(subPath);
            const subRel = path.relative(realRoot, subReal);
            if (subRel.startsWith("..") || path.isAbsolute(subRel)) {
              throw new Error(`安全拦截：备份子目录越出插件目录 (backups/${sub})`);
            }
          }
        }
        continue;
      }
      if (st.isDirectory()) {
        checkWalk(full);
      }
    }
  };
  checkWalk(absRoot);

  const pathsToCheck = [...ALLOWED_PLUGIN_FILES, "sidecars/ledger/config.json"];
  for (const rel of pathsToCheck) {
    let cur = absRoot;
    for (const seg of rel.split("/")) {
      cur = path.join(cur, seg);
      if (!fs.existsSync(cur)) break;
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`安全拦截：目标路径包含符号链接 (${rel})`);
      }
      const realCur = fs.realpathSync(cur);
      const relReal = path.relative(realRoot, realCur);
      if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
        throw new Error(`安全拦截：目标真实路径越出插件目录 (${rel})`);
      }
    }
  }
}

function copyPluginSnapshotToDir(pluginRoot, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const existed = new Set();
  const snapshotFiles = [...ALLOWED_PLUGIN_FILES, "sidecars/ledger/config.json"];
  for (const rel of snapshotFiles) {
    const src = path.join(pluginRoot, ...rel.split("/"));
    if (!fs.existsSync(src)) continue;
    const st = fs.lstatSync(src);
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const dst = path.join(dstDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if (ALLOWED_PLUGIN_FILES.includes(rel)) {
      existed.add(rel);
    }
  }
  return existed;
}

function pruneAutoBackups(autoBackupBase, keepCount = MAX_AUTO_BACKUPS) {
  try {
    if (!fs.existsSync(autoBackupBase)) return;
    const dirs = fs
      .readdirSync(autoBackupBase, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const oldName of dirs.slice(keepCount)) {
      try {
        fs.rmSync(path.join(autoBackupBase, oldName), { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

function refreshLatestCurrentBackup(pluginRoot) {
  const backupsDir = path.join(pluginRoot, "backups");
  const latestDir = path.join(backupsDir, "latest-current");
  const tmpLatest = path.join(backupsDir, `.latest-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  try {
    copyPluginSnapshotToDir(pluginRoot, tmpLatest);
    try {
      fs.rmSync(latestDir, { recursive: true, force: true });
    } catch {}
    try {
      fs.renameSync(tmpLatest, latestDir);
    } catch {
      copyPluginSnapshotToDir(pluginRoot, latestDir);
      try { fs.rmSync(tmpLatest, { recursive: true, force: true }); } catch {}
    }
  } catch {
    try { fs.rmSync(tmpLatest, { recursive: true, force: true }); } catch {}
  }
}

export class UpdateService {
  constructor({
    cachePath = getDefaultUpdateCachePath(),
    pluginRoot = DEFAULT_PLUGIN_ROOT,
    manifestPath = "",
    fetchJsonImpl = null,
    fetchTextImpl = null,
    fetchBufferImpl = null,
    renameFileImpl = null,
    allowedDownloadHosts = null,
    platform = process.platform,
    getProxyUrl = null,
    getIgnoredVersion = null,
  } = {}) {
    this.cachePath = cachePath;
    this.pluginRoot = pluginRoot;
    this.manifestPath = manifestPath || path.join(pluginRoot, "plugin.json");
    this.fetchJsonImpl = fetchJsonImpl;
    this.fetchTextImpl = fetchTextImpl;
    this.fetchBufferImpl = fetchBufferImpl;
    this.renameFileImpl = typeof renameFileImpl === "function" ? renameFileImpl : null;
    this.allowedDownloadHosts =
      Array.isArray(allowedDownloadHosts) && allowedDownloadHosts.length
        ? allowedDownloadHosts
        : DEFAULT_ALLOWED_DOWNLOAD_HOSTS;
    this.platform = platform || process.platform;
    this.getProxyUrl = typeof getProxyUrl === "function" ? getProxyUrl : () => "";
    this.getIgnoredVersion = typeof getIgnoredVersion === "function" ? getIgnoredVersion : () => "";
    this._inflightCheck = null;
    this._inflightApply = null;
    this._appliedUpdate = null;
  }

  getAppliedUpdate() {
    return this._appliedUpdate ? { ...this._appliedUpdate } : null;
  }

  _withNotificationState(res) {
    if (!res || typeof res !== "object") return res;
    let ignored = "";
    try {
      ignored = String(this.getIgnoredVersion?.() || "");
    } catch {}
    return {
      ...res,
      ...computeUpdateNotificationState(res, ignored),
      appliedUpdate: this.getAppliedUpdate(),
    };
  }

  readManifest() {
    try {
      return JSON.parse(fs.readFileSync(this.manifestPath, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      return {
        name: "agy-family-ledger",
        version: "0.0.0",
        repository: { url: DEFAULT_REPO_URL },
      };
    }
  }

  getPluginMeta() {
    const mf = this.readManifest();
    const version = String(mf.version || "0.0.0");
    const rawRepoUrl = typeof mf.repository === "string" ? mf.repository : mf.repository?.url || mf.homepage;
    const repoUrl = String(rawRepoUrl || DEFAULT_REPO_URL).replace(/\.git$/i, "").replace(/\/+$/, "");
    const parsed = parseGithubRepo(repoUrl) || { owner: "Curelove", repo: "agy-family-ledger" };
    return {
      name: mf.name || "agy-family-ledger",
      version,
      repoUrl,
      releasesUrl: `${repoUrl}/releases`,
      owner: parsed.owner,
      repo: parsed.repo,
    };
  }

  _readCacheFile() {
    if (!this.cachePath) return null;
    try {
      if (!fs.existsSync(this.cachePath)) return null;
      return JSON.parse(fs.readFileSync(this.cachePath, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      return null;
    }
  }

  _writeCacheFile(obj) {
    if (!this.cachePath) return;
    const tmp = `${this.cachePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const payload = JSON.stringify(obj, null, 2) + "\n";
    try {
      fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
      fs.writeFileSync(tmp, payload, "utf8");
      fs.renameSync(tmp, this.cachePath);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      try { fs.writeFileSync(this.cachePath, payload, "utf8"); } catch {}
    }
  }

  getCachedResult() {
    const meta = this.getPluginMeta();
    const cached = this._readCacheFile();
    const applied = this.getAppliedUpdate();
    if (!cached || !cached.latestVersion) {
      if (applied) {
        const safeReleasesUrl = sanitizeGithubUpdateUrl(meta.releasesUrl);
        return this._withNotificationState({
          ok: true,
          source: "applied_local",
          currentVersion: meta.version,
          latestVersion: applied.version,
          tagName: applied.tagName || `v${applied.version}`,
          releaseName: applied.tagName || `v${applied.version}`,
          updateAvailable: false,
          releaseUrl: safeReleasesUrl,
          zipDownloadUrl: "",
          zipAssetName: "",
          publishedAt: "",
          bodySnippet: "",
          assets: [],
          repoUrl: meta.repoUrl,
          releasesUrl: safeReleasesUrl,
          checkedAt: Date.now(),
          fromCache: true,
        });
      }
      return null;
    }
    const cachedRepoUrl = String(cached.repoUrl || "").replace(/\.git$/i, "").replace(/\/+$/, "");
    if (cachedRepoUrl && cachedRepoUrl !== meta.repoUrl) {
      return null;
    }
    const updateAvailable = compareSemver(cached.latestVersion, meta.version) > 0;
    const cleanSnippet = cached.bodySnippet ? decodeHtmlEntities(cached.bodySnippet) : "";
    const safeReleasesUrl = sanitizeGithubUpdateUrl(meta.releasesUrl);
    const safeReleaseUrl = sanitizeGithubUpdateUrl(cached.releaseUrl, safeReleasesUrl);
    const safeZipUrl = cached.zipDownloadUrl ? sanitizeGithubUpdateUrl(cached.zipDownloadUrl, "") : "";
    return this._withNotificationState({
      ...cached,
      bodySnippet: cleanSnippet,
      currentVersion: meta.version,
      updateAvailable,
      releaseUrl: safeReleaseUrl,
      zipDownloadUrl: safeZipUrl,
      repoUrl: cachedRepoUrl || meta.repoUrl,
      releasesUrl: safeReleasesUrl,
      fromCache: true,
    });
  }

  async _fetchDownloadBuffer(url, { maxBytes = MAX_ZIP_DOWNLOAD_BYTES, timeoutMs = 30000 } = {}) {
    const safeUrl = assertAllowedDownloadUrl(url, this.allowedDownloadHosts).toString();
    const proxyUrl = this._resolveProxyUrl();
    if (typeof this.fetchBufferImpl === "function") {
      const raw = await this.fetchBufferImpl(safeUrl, {
        proxyUrl,
        maxBytes,
        timeoutMs,
        allowedHosts: this.allowedDownloadHosts,
      });
      const buf = Buffer.isBuffer(raw)
        ? raw
        : raw instanceof Uint8Array
          ? Buffer.from(raw)
          : typeof raw === "string"
            ? Buffer.from(raw, "utf8")
            : null;
      if (!buf) {
        throw new Error("下载返回体格式无效");
      }
      if (buf.length > maxBytes) {
        throw new Error(`响应体超出大小限制（上限 ${maxBytes} 字节）`);
      }
      return buf;
    }
    return httpsGetBuffer(safeUrl, {
      proxyUrl,
      timeoutMs,
      maxRedirects: 5,
      maxBytes,
      allowedHosts: this.allowedDownloadHosts,
    });
  }

  async applyUpdate({ targetVersion = "" } = {}) {
    if (this._inflightApply) {
      return this._inflightApply;
    }
    const run = this._performApplyUpdate({ targetVersion }).finally(() => {
      if (this._inflightApply === run) this._inflightApply = null;
    });
    this._inflightApply = run;
    return run;
  }

  async _performApplyUpdate({ targetVersion = "" } = {}) {
    const meta = this.getPluginMeta();
    let rawTarget = String(targetVersion || "").trim();
    if (!rawTarget) {
      const cached = this.getCachedResult();
      rawTarget = String(cached?.latestVersion || "").trim();
    }
    if (!rawTarget) {
      const fresh = await this.checkForUpdates({ force: true });
      if (fresh?.ok && fresh.latestVersion) {
        rawTarget = String(fresh.latestVersion).trim();
      } else {
        throw new Error(fresh?.error || "暂未获取到可更新的目标版本");
      }
    }

    const cleanVer = rawTarget.replace(/^v/i, "");
    if (!SEMVER_RE.test(cleanVer)) {
      throw new Error(`目标版本号格式非法：${rawTarget}`);
    }
    const tagName = `v${cleanVer}`;

    if (this._appliedUpdate && this._appliedUpdate.version === cleanVer) {
      return {
        ok: true,
        alreadyApplied: true,
        version: cleanVer,
        tagName,
        appliedAt: this._appliedUpdate.appliedAt,
        sha256: this._appliedUpdate.sha256,
        backupDir: this._appliedUpdate.backupDir,
        appliedUpdate: this.getAppliedUpdate(),
        message: `已安全更新至 ${tagName}（绑定配置已完整保留），请在扩展页开关一次插件或重启 Antigravity 生效`,
      };
    }

    const cmp = compareSemver(cleanVer, meta.version);
    if (cmp < 0) {
      throw new Error(`安全拦截：拒绝降级安装旧版本 (${tagName} < 当前 v${meta.version})`);
    }
    if (cmp === 0) {
      throw new Error(`当前已是最新版本 ${tagName}，无需重复更新`);
    }

    // 1. 强制校验官方仓库白名单（Curelove/agy-family-ledger），固定由官方 Releases 下载地址推导 SHA256SUMS.txt 与 ZIP 包 URL
    if (
      String(meta.owner || "").toLowerCase() !== "curelove" ||
      String(meta.repo || "").toLowerCase() !== "agy-family-ledger"
    ) {
      throw new Error(
        `安全拦截：仅允许从官方仓库 Curelove/agy-family-ledger 下载更新包（当前配置为 ${meta.owner}/${meta.repo}）`
      );
    }
    const downloadBase = `https://github.com/Curelove/agy-family-ledger/releases/download/${tagName}`;
    const zipFileName = `agy-family-ledger-plugin-${tagName}.zip`;
    const sumsUrl = `${downloadBase}/SHA256SUMS.txt`;
    const zipUrl = `${downloadBase}/${zipFileName}`;

    let sumsBuf;
    try {
      sumsBuf = await this._fetchDownloadBuffer(sumsUrl, {
        maxBytes: MAX_SHA256SUMS_BYTES,
        timeoutMs: 15000,
      });
    } catch (err) {
      throw new Error(`下载校验清单 SHA256SUMS.txt 失败（${err?.message || err}），原插件完好未变`);
    }

    const expectedSha256 = parseSha256Sums(sumsBuf.toString("utf8"), zipFileName);
    if (!expectedSha256) {
      throw new Error(`SHA256SUMS.txt 中未找到 ${zipFileName} 的 SHA-256 摘要，已中止更新，原插件完好未变`);
    }

    let zipBuf;
    try {
      zipBuf = await this._fetchDownloadBuffer(zipUrl, {
        maxBytes: MAX_ZIP_DOWNLOAD_BYTES,
        timeoutMs: 45000,
      });
    } catch (err) {
      throw new Error(`下载更新包 ${zipFileName} 失败（${err?.message || err}），原插件完好未变`);
    }

    // 2. 解包前强制校验 SHA-256 签名，不一致绝不进入 ZIP 解析
    const actualSha256 = crypto.createHash("sha256").update(zipBuf).digest("hex");
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `安全拦截：更新包 SHA-256 校验未通过（预期 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…），已中止更新，原插件完好未变`
      );
    }

    // 3. 纯 Node Buffer + zlib 安全解包与白名单/版本验真
    const extracted = extractZipArchivePure(zipBuf, {
      allowedFiles: ALLOWED_PLUGIN_FILES,
      maxEntries: MAX_ZIP_ENTRIES,
      maxTotalUncompressedBytes: MAX_ZIP_UNCOMPRESSED_BYTES,
      expectedVersion: cleanVer,
    });

    // 4. 在读取任何本地插件文件前，先严格校验目标插件目录树零符号链接 / Junction
    assertNoSymlinksInDestination(this.pluginRoot);

    // 5. 非 Windows 平台保留现有 sidecars/ledger/sidecar.json 中自定义的非 "node" 绝对路径
    if (this.platform !== "win32") {
      const existingSidecarPath = path.join(this.pluginRoot, "sidecars", "ledger", "sidecar.json");
      try {
        if (fs.existsSync(existingSidecarPath)) {
          const curSidecar = JSON.parse(fs.readFileSync(existingSidecarPath, "utf8").replace(/^\uFEFF/, ""));
          const customCmd = typeof curSidecar?.command === "string" ? curSidecar.command.trim() : "";
          if (customCmd && customCmd !== "node") {
            const nextSidecar = JSON.parse(
              extracted.files.get("sidecars/ledger/sidecar.json").toString("utf8").replace(/^\uFEFF/, "")
            );
            nextSidecar.command = customCmd;
            extracted.files.set(
              "sidecars/ledger/sidecar.json",
              Buffer.from(JSON.stringify(nextSidecar, null, 2) + "\n", "utf8")
            );
          }
        }
      } catch {}
    }

    // 6. 替换前自动备份（backups/auto/<YYYYMMDD-HHmmss>/ 滚动保留 15 份 + backups/latest-current/，含 config.json）
    const backupsDir = path.join(this.pluginRoot, "backups");
    const autoBackupBase = path.join(backupsDir, "auto");
    fs.mkdirSync(autoBackupBase, { recursive: true });
    const baseStamp = formatBackupStamp(new Date());
    let backupDir = path.join(autoBackupBase, baseStamp);
    let suffix = 2;
    while (fs.existsSync(backupDir)) {
      backupDir = path.join(autoBackupBase, `${baseStamp}-${suffix++}`);
    }
    const existedBefore = copyPluginSnapshotToDir(this.pluginRoot, backupDir);
    pruneAutoBackups(autoBackupBase, MAX_AUTO_BACKUPS);
    refreshLatestCurrentBackup(this.pluginRoot);

    // 7. 落盘至暂存目录 <pluginRoot>/backups/.stage-<rand>/
    const stageDir = path.join(backupsDir, `.stage-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
    fs.mkdirSync(stageDir, { recursive: true });

    const swapOrder = [
      ...ALLOWED_PLUGIN_FILES.filter((f) => f !== "plugin.json"),
      "plugin.json",
    ];
    const swappedFiles = [];
    const doRename = this.renameFileImpl || ((src, dst) => fs.renameSync(src, dst));

    try {
      for (const rel of swapOrder) {
        if (rel === "sidecars/ledger/config.json" || path.posix.basename(rel).toLowerCase() === "config.json") {
          continue;
        }
        const buf = extracted.files.get(rel);
        const stagePath = path.join(stageDir, ...rel.split("/"));
        fs.mkdirSync(path.dirname(stagePath), { recursive: true });
        fs.writeFileSync(stagePath, buf);
      }

      // 8. Windows cwd 安全逐文件原子替换（不删除/重命名 pluginRoot 或 sidecars/ledger 目录本身，永不碰 config.json）
      for (const rel of swapOrder) {
        if (rel === "sidecars/ledger/config.json" || path.posix.basename(rel).toLowerCase() === "config.json") {
          continue;
        }
        const stagePath = path.join(stageDir, ...rel.split("/"));
        const dstPath = path.join(this.pluginRoot, ...rel.split("/"));
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        const tmpPath = `${dstPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
        try {
          fs.copyFileSync(stagePath, tmpPath);
          doRename(tmpPath, dstPath);
        } catch (fileErr) {
          try { fs.unlinkSync(tmpPath); } catch {}
          throw fileErr;
        }
        swappedFiles.push(rel);
      }
    } catch (swapErr) {
      // 9. 任意文件写入或重命名失败 -> 立即用备份快照还原所有已触及文件并逐文件校验字节完整性
      const rollbackErrors = [];
      for (let i = swappedFiles.length - 1; i >= 0; i--) {
        const rel = swappedFiles[i];
        const dstPath = path.join(this.pluginRoot, ...rel.split("/"));
        try {
          if (existedBefore.has(rel)) {
            const bakSrc = path.join(backupDir, ...rel.split("/"));
            const rbTmp = `${dstPath}.rb.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
            try {
              fs.copyFileSync(bakSrc, rbTmp);
              fs.renameSync(rbTmp, dstPath);
            } catch {
              try { fs.unlinkSync(rbTmp); } catch {}
              fs.copyFileSync(bakSrc, dstPath);
            }
            const bakHash = crypto.createHash("sha256").update(fs.readFileSync(bakSrc)).digest("hex");
            const curHash = crypto.createHash("sha256").update(fs.readFileSync(dstPath)).digest("hex");
            if (bakHash !== curHash) {
              rollbackErrors.push(`${rel}:sha_mismatch`);
            }
          } else if (fs.existsSync(dstPath)) {
            fs.unlinkSync(dstPath);
          }
        } catch (rbErr) {
          rollbackErrors.push(`${rel}:${rbErr?.message || rbErr}`);
        }
      }
      const fullyRolledBack = rollbackErrors.length === 0;
      const err = new Error(
        fullyRolledBack
          ? `写入更新文件失败，已自动回滚至原版本 v${meta.version}（经校验原文件与绑定配置完好）：${swapErr?.message || swapErr}`
          : `写入更新文件失败且部分文件自动回滚受阻（备份位于 ${backupDir}，绑定配置完好），建议前往 GitHub Releases 手动覆盖升级：${swapErr?.message || swapErr}`
      );
      err.rolledBack = fullyRolledBack;
      err.backupDir = backupDir;
      err.cause = swapErr;
      throw err;
    } finally {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch {}
    }

    // 10. 成功后刷新 backups/latest-current/ 与内存态 appliedUpdate
    refreshLatestCurrentBackup(this.pluginRoot);
    const appliedAt = new Date().toISOString();
    this._appliedUpdate = {
      version: cleanVer,
      tagName,
      appliedAt,
      sha256: actualSha256,
      backupDir,
    };

    const prevCached = this._readCacheFile();
    if (prevCached && typeof prevCached === "object") {
      this._writeCacheFile({
        ...prevCached,
        currentVersion: cleanVer,
        updateAvailable: compareSemver(prevCached.latestVersion || cleanVer, cleanVer) > 0,
      });
    }

    return {
      ok: true,
      version: cleanVer,
      tagName,
      appliedAt,
      sha256: actualSha256,
      backupDir,
      appliedUpdate: this.getAppliedUpdate(),
      message: `已安全更新至 ${tagName}（绑定配置已完整保留），请在扩展页开关一次插件或重启 Antigravity 生效`,
    };
  }

  _resolveProxyUrl() {
    let explicit = "";
    try {
      explicit = String(this.getProxyUrl?.() || "");
    } catch {}
    return resolveConfiguredProxyUrl(explicit);
  }

  async _fetchGithubJson(url) {
    const proxyUrl = this._resolveProxyUrl();
    if (this.fetchJsonImpl) {
      return this.fetchJsonImpl(url, { proxyUrl });
    }
    return httpsGetJson(url, { proxyUrl, timeoutMs: 7500 });
  }

  async _fetchGithubText(url) {
    const proxyUrl = this._resolveProxyUrl();
    if (this.fetchTextImpl) {
      return this.fetchTextImpl(url, { proxyUrl });
    }
    return httpsGetText(url, {
      proxyUrl,
      timeoutMs: 7500,
      headers: { Accept: "application/atom+xml, application/xml, text/xml;q=0.9, text/html;q=0.8" },
    });
  }

  async checkForUpdates({ force = false } = {}) {
    const meta = this.getPluginMeta();
    if (!force) {
      const cached = this.getCachedResult();
      const ageMs = cached?.checkedAt ? Date.now() - Number(cached.checkedAt) : -1;
      if (
        cached &&
        Number.isFinite(ageMs) &&
        ageMs >= 0 &&
        ageMs < CACHE_TTL_MS &&
        cached.repoUrl === meta.repoUrl
      ) {
        return cached;
      }
    }
    if (this._inflightCheck) {
      return this._inflightCheck;
    }
    const run = this._performCheckForUpdates(meta).finally(() => {
      if (this._inflightCheck === run) this._inflightCheck = null;
    });
    this._inflightCheck = run;
    return run;
  }

  async _performCheckForUpdates(meta) {
    const latestApi = `https://api.github.com/repos/${meta.owner}/${meta.repo}/releases/latest`;
    const listApi = `https://api.github.com/repos/${meta.owner}/${meta.repo}/releases?per_page=1`;
    const atomUrl = `${meta.repoUrl}/releases.atom`;
    const checkedAt = Date.now();

    try {
      let release = null;
      let apiErr = null;
      try {
        release = await this._fetchGithubJson(latestApi);
      } catch (err) {
        if (err?.statusCode === 404) {
          const list = await this._fetchGithubJson(listApi).catch(() => null);
          if (Array.isArray(list) && list.length > 0) {
            release = list[0];
          }
        } else {
          apiErr = err;
        }
      }

      // GitHub API 限流 (403/429) 或失败时自动降级到公开 releases.atom 源
      let atomEmptyConfirmed = false;
      if (!release || !release.tag_name) {
        try {
          const atomXml = await this._fetchGithubText(atomUrl);
          const atomRelease = parseReleasesAtom(atomXml, meta.repoUrl);
          if (atomRelease && atomRelease.tag_name) {
            release = atomRelease;
            apiErr = null;
          } else {
            atomEmptyConfirmed = true;
            apiErr = null;
          }
        } catch (atomErr) {
          if (!apiErr) apiErr = atomErr;
        }
      }

      if (apiErr) throw apiErr;

      if (!release || !release.tag_name || atomEmptyConfirmed) {
        return this._withNotificationState({
          ok: false,
          noReleases: true,
          error: "GitHub 仓库暂未发布正式 Release",
          currentVersion: meta.version,
          repoUrl: meta.repoUrl,
          releasesUrl: meta.releasesUrl,
          checkedAt,
        });
      }

      const tagName = String(release.tag_name || "").trim();
      const latestVersion = tagName.replace(/^v/i, "");
      const bodyRaw = String(release.body || "");
      const bodySnippet = bodyRaw
        .replace(/<!--[\s\S]*?-->/g, "")
        .trim()
        .slice(0, 900);
      const safeReleasesUrl = sanitizeGithubUpdateUrl(meta.releasesUrl);
      const assets = Array.isArray(release.assets)
        ? release.assets.slice(0, 6).map((a) => ({
            name: String(a.name || ""),
            size: Number(a.size || 0),
            downloadUrl: sanitizeGithubUpdateUrl(a.browser_download_url || "", ""),
          }))
        : [];
      const zipAsset = assets.find((a) => /\.zip$/i.test(a.name) && a.downloadUrl);

      const result = {
        ok: true,
        source: release._source || "github_api",
        currentVersion: meta.version,
        latestVersion,
        tagName,
        releaseName: String(release.name || tagName),
        updateAvailable: compareSemver(latestVersion, meta.version) > 0,
        releaseUrl: sanitizeGithubUpdateUrl(release.html_url || safeReleasesUrl, safeReleasesUrl),
        zipDownloadUrl: zipAsset ? zipAsset.downloadUrl : "",
        zipAssetName: zipAsset ? zipAsset.name : "",
        publishedAt: String(release.published_at || ""),
        bodySnippet,
        assets,
        repoUrl: meta.repoUrl,
        releasesUrl: safeReleasesUrl,
        checkedAt,
        fromCache: false,
      };

      this._writeCacheFile(result);
      return this._withNotificationState(result);
    } catch (err) {
      const msg = String(err?.message || err || "网络请求失败");
      const hasProxy = Boolean(this._resolveProxyUrl());
      let friendlyErr = `无法连接 GitHub（${msg}）`;
      if (msg.includes("403") || msg.includes("429")) {
        friendlyErr = "GitHub API 请求频率受限，可稍后再试或直接打开 Releases 页面查看";
      } else if (!hasProxy && /超时|timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|ECONNREFUSED/i.test(msg)) {
        friendlyErr = `连接 GitHub 超时（${msg}），可在「家庭组与连接 → 网络代理」或首次绑定区设置本地 HTTP 代理后重试`;
      }
      return this._withNotificationState({
        ok: false,
        error: friendlyErr,
        currentVersion: meta.version,
        repoUrl: meta.repoUrl,
        releasesUrl: meta.releasesUrl,
        checkedAt,
      });
    }
  }
}
