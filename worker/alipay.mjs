/** 当面付直连商户，RSA2 普通公钥模式。任何商户配置和回调正文都不要写入日志或发给成员。 */
import { HttpError } from "../shared/ledger-store.mjs";
import { getAlipayRecharge, creditAlipayRecharge } from "../shared/recharge.mjs";

const GATEWAY = "https://openapi.alipay.com/gateway.do";
const RSA2 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const encoder = new TextEncoder();
const ORDER = /^R[a-f0-9]{32}$/;
const MAX_BYTES = 64 * 1024;

function decode64(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error("base64");
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

async function readKey(value, signing) {
  const kind = signing ? "PRIVATE KEY" : "PUBLIC KEY";
  const der = decode64(value.trim().replace("-----BEGIN " + kind + "-----", "")
    .replace("-----END " + kind + "-----", "").replace(/\s/g, ""));
  const key = await crypto.subtle.importKey(signing ? "pkcs8" : "spki", der, RSA2, false, [signing ? "sign" : "verify"]);
  if (key.algorithm.modulusLength < 2048) throw new Error("key");
  return key;
}

function notifyAddress(env) {
  try {
    const url = new URL(env.ALIPAY_NOTIFY_URL);
    if (url.protocol === "https:" && !url.port && !url.username && !url.password &&
        url.pathname === "/api/alipay/notify" && url.href === url.origin + url.pathname &&
        url.hostname.includes(".") && !/^(?:127\.|0\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(url.hostname)) {
      return url.href;
    }
  } catch {}
  return null;
}

async function merchantConfig(env, groupId, forNotification = false) {
  const notifyUrl = notifyAddress(env);
  if (!notifyUrl || !groupId || typeof env?.ALIPAY_MERCHANTS_JSON !== "string") return null;
  try {
    const groups = JSON.parse(env.ALIPAY_MERCHANTS_JSON);
    if (!groups || Array.isArray(groups) || !Object.hasOwn(groups, groupId)) return null;
    const m = groups[groupId];
    // 收尾时只接收原订单通知，避免有新订单进来。
    if (m.enabled !== true && !(forNotification && m.enabled === "drain")) return null;
    const { appId, sellerId } = m;
    if (typeof appId !== "string" || !/^\d{16}$/.test(appId) ||
        typeof sellerId !== "string" || !/^\d{16}$/.test(sellerId)) return null;
    const verificationKey = await readKey(m.alipayPublicKey, false);
    const signingKey = m.enabled === true ? await readKey(m.privateKey, true) : null;
    return { appId, sellerId, notifyUrl, verificationKey, signingKey };
  } catch {
    return null;
  }
}

// 仅给服务端的建单函数提供商户归属，密钥永不出此模块。
export async function getAlipayMerchant(env, groupId) {
  const m = await merchantConfig(env, groupId);
  return m ? { appId: m.appId, sellerId: m.sellerId } : null;
}

function canonical(fields) {
  return encoder.encode(Object.keys(fields).sort().map(k => k + "=" + fields[k]).join("&"));
}

async function boundedText(message) {
  if (!message.body || Number(message.headers.get("content-length")) > MAX_BYTES) throw new Error("size");
  const reader = message.body.getReader();
  const data = new Uint8Array(MAX_BYTES);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.length + length > MAX_BYTES) {
      await reader.cancel();
      throw new Error("size");
    }
    data.set(value, length);
    length += value.length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length));
}

function toFen(value) {
  if (typeof value !== "string") return null;
  const m = /^(0|[1-9]\d{0,3})(?:\.(\d{1,2}))?$/.exec(value);
  return m ? Number(m[1]) * 100 + Number((m[2] || "").padEnd(2, "0")) : null;
}

function validQrCode(value) {
  return typeof value === "string" && value.length <= 512 &&
    /^https:\/\/qr\.alipay\.com\/[^\s\x00-\x1f\x7f\\]+$/.test(value);
}

function merchantMatches(m, order) {
  return m && order && m.appId === order.appId && m.sellerId === order.sellerId;
}

// 普通公钥模式下返回 *_response 和 sign。保留原始 JSON 中的空格、转义和顺序，只采信验签过的片段。
async function readPrecreateResponse(response, key) {
  if (response.status !== 200) throw new Error("gateway");
  const text = await boundedText(response);
  const { sign } = JSON.parse(text);
  const raw = /^\s*\{\s*"alipay_trade_precreate_response"\s*:\s*(\{[\s\S]*\})\s*,\s*"sign"\s*:\s*"(?:[^"\\]|\\.)*"\s*}\s*$/.exec(text)?.[1];
  if (!raw || !await crypto.subtle.verify(RSA2, key, decode64(sign), encoder.encode(raw))) throw new Error("signature");
  return JSON.parse(raw);
}

export async function precreateAlipay(env, order) {
  const m = await merchantConfig(env, order?.groupId);
  if (!merchantMatches(m, order)) throw new HttpError(409, "本组暂未开通自动充值或收款配置已变更");
  const { orderId, amountFen, status } = order;
  const now = Date.now();
  const remaining = Date.parse(order.createdAt) + 15 * 60_000 - now;
  if (!ORDER.test(orderId) || status !== "created" || !(remaining > 0) ||
      !Number.isSafeInteger(amountFen) || amountFen < 1 || amountFen > 100000) {
    throw new HttpError(409, "请刷新充值订单状态");
  }
  if (validQrCode(order.qrCode)) return { qrCode: order.qrCode, orderId };
  const minuteCount = Math.min(15, Math.ceil(remaining / 60_000));
  const params = {
    app_id: m.appId,
    method: "alipay.trade.precreate",
    charset: "utf-8",
    format: "JSON",
    sign_type: "RSA2",
    version: "1.0",
    timestamp: new Date(now + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " "),
    notify_url: m.notifyUrl,
    biz_content: JSON.stringify({
      out_trade_no: orderId,
      seller_id: m.sellerId,
      subject: "家庭组额度预存",
      product_code: "FACE_TO_FACE_PAYMENT",
      total_amount: Math.floor(amountFen / 100) + "." + String(amountFen % 100).padStart(2, "0"),
      timeout_express: minuteCount + "m",
      qr_code_timeout_express: minuteCount + "m",
    }),
  };
  try {
    const signature = await crypto.subtle.sign(RSA2, m.signingKey, canonical(params));
    params.sign = btoa(String.fromCharCode(...new Uint8Array(signature)));
    const response = await fetch(GATEWAY, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", Accept: "application/json" },
      body: new URLSearchParams(params).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    const result = await readPrecreateResponse(response, m.verificationKey);
    if (result.code !== "10000" || result.out_trade_no !== orderId || !validQrCode(result.qr_code) ||
        (result.total_amount !== undefined && toFen(result.total_amount) !== amountFen) ||
        (result.seller_id !== undefined && result.seller_id !== m.sellerId) ||
        (result.app_id !== undefined && result.app_id !== m.appId)) throw new Error("mismatch");
    return { qrCode: result.qr_code, orderId };
  } catch {
    // 网关错误信息可能回显完整请求，禁止透传。
    throw new HttpError(502, "未取得可核验的支付宝订单码，请稍后刷新原订单。已付款请勿重复支付。");
  }
}

function notifyResponse(status) {
  return new Response(status === 200 ? "success" : "failure", {
    status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// 回调公开可达。先验证商户签名，再访问 D1，不用来路不明的订单号查询账本。
// 同一商户可以为多个组收款，只允许匹配该商户且验签通过的组处理通知。
async function signedGroups(env, fields) {
  const groups = JSON.parse(env.ALIPAY_MERCHANTS_JSON);
  const { sign, sign_type, ...signed } = fields;
  const bytes = decode64(sign);
  const verified = new Set();
  for (const [groupId, entry] of Object.entries(groups)) {
    if (entry?.appId !== fields.app_id || entry?.sellerId !== fields.seller_id) continue;
    const m = await merchantConfig(env, groupId, true);
    if (!m) continue;
    // 兼容支付宝 SDK 的两种通知原文格式。算法始终限定为 RSA2。
    if (await crypto.subtle.verify(RSA2, m.verificationKey, bytes, canonical(signed)) ||
        await crypto.subtle.verify(RSA2, m.verificationKey, bytes, canonical({ ...signed, sign_type }))) {
      verified.add(groupId);
    }
  }
  return verified;
}

export async function handleAlipayNotify(request, env, store) {
  if (!env?.ALIPAY_MERCHANTS_JSON || !notifyAddress(env)) return notifyResponse(404);
  if (request.method !== "POST" || request.url !== notifyAddress(env) ||
      !/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) {
    return notifyResponse(400);
  }
  const fields = Object.create(null);
  try {
    const body = await boundedText(request);
    if (/%(?![0-9a-f]{2})/i.test(body)) return notifyResponse(400);
    for (const [key, value] of new URLSearchParams(body)) {
      if (!/^[a-zA-Z0-9_]{1,80}$/.test(key) || Object.hasOwn(fields, key) || value.includes("\uFFFD")) return notifyResponse(400);
      fields[key] = value;
    }
    if (!ORDER.test(fields.out_trade_no) || !/^\d{10,64}$/.test(fields.trade_no) ||
        fields.sign_type !== "RSA2" || !fields.sign || fields.sign.length > 1024 ||
        !["TRADE_SUCCESS", "TRADE_FINISHED"].includes(fields.trade_status)) return notifyResponse(400);
    const amountFen = toFen(fields.total_amount);
    if (!(amountFen > 0) || amountFen > 100000 ||
        (fields.refund_fee !== undefined && toFen(fields.refund_fee) !== 0) ||
        (fields.currency !== undefined && fields.currency !== "CNY")) return notifyResponse(400);
    const verified = await signedGroups(env, fields);
    if (!verified.size) return notifyResponse(400);
    const order = await getAlipayRecharge(store, fields.out_trade_no);
    if (!order || !verified.has(order.groupId) || fields.app_id !== order.appId ||
        fields.seller_id !== order.sellerId || amountFen !== order.amountFen) {
      return notifyResponse(400);
    }
    await creditAlipayRecharge(store, {
      orderId: order.orderId, appId: order.appId, sellerId: order.sellerId, tradeNo: fields.trade_no, amountFen,
    });
    return notifyResponse(200);
  } catch {
    // 支付宝可重试未确认的通知。只有账本成功提交或同一交易已入账才返回 success。
    return notifyResponse(500);
  }
}
