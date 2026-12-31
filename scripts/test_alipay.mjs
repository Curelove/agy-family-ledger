/** 内存账本 + 临时测试密钥 + 模拟支付宝响应。所有 fetch 都在进程内处理。 */
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { LedgerStore, wrapNodeSqliteAdapter } from "../shared/ledger-store.mjs";
import {
  createRecharge, getAlipayRecharge, getMemberRecharge, saveAlipayQrCode,
} from "../shared/recharge.mjs";
import { getAlipayMerchant, handleAlipayNotify, precreateAlipay } from "../worker/alipay.mjs";

const pair = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const app = pair();
const provider = pair();
const appId = "2".repeat(16), sellerId = "3".repeat(16);
const notifyUrl = "https://ledger.example.test/api/alipay/notify";
const merchant = {
  enabled: true, appId, sellerId,
  privateKey: app.privateKey.export({ format: "pem", type: "pkcs8" }),
  alipayPublicKey: provider.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
};
const config = (override = {}) => ({
  ALIPAY_NOTIFY_URL: notifyUrl, ALIPAY_MERCHANTS_JSON: JSON.stringify({ default: { ...merchant, ...override } }),
});
const env = config();
const resolver = groupId => getAlipayMerchant(env, groupId);
const canonical = fields => Buffer.from(Object.keys(fields).sort().map(k => k + "=" + fields[k]).join("&"));
const signed = data => sign("RSA-SHA256", data, provider.privateKey).toString("base64");
const db = new DatabaseSync(":memory:");
const store = new LedgerStore(wrapNodeSqliteAdapter(db));
const originalFetch = globalThis.fetch;
let calls = 0;
let mockResult = () => { throw new Error("unexpected gateway call"); };
globalThis.fetch = async (url, options) => {
  calls++;
  assert.equal(url, "https://openapi.alipay.com/gateway.do");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  const { sign: signature, ...data } = Object.fromEntries(new URLSearchParams(options.body));
  assert(verify("RSA-SHA256", canonical(data), app.publicKey, Buffer.from(signature, "base64")));
  assert.equal(data.sign_type, "RSA2");
  assert.equal(data.method, "alipay.trade.precreate");
  assert.equal(data.app_id, appId);
  assert.equal(data.notify_url, notifyUrl);
  const biz = JSON.parse(data.biz_content);
  assert.equal(biz.seller_id, sellerId);
  assert.equal(biz.total_amount, "12.01");
  assert.equal(biz.timeout_express, "15m");
  assert.equal(biz.qr_code_timeout_express, "15m");
  return mockResult(biz);
};
try {
  await store.ensureSchema(readFileSync(new URL("../shared/schema.sql", import.meta.url), "utf8"));
  await store.updateSettings({ ledger_mode: "prepaid" });
  const guest = await store.createMember({ name: "测试成员", boundAccountHash: "a".repeat(20) });
  await store.ingestHeartbeat(guest.member_token, { accountHash: "a".repeat(20), accountTier: "ultra" });
  const balance = () => db.prepare("SELECT balance_fen FROM members WHERE id=?").get(guest.id).balance_fen;
  const count = () => db.prepare("SELECT COUNT(*) n FROM transactions WHERE member_id=?").get(guest.id).n;
  assert.equal(balance(), 0);
  assert.equal(await resolver("other"), null);
  assert.deepEqual(await resolver("default"), { appId, sellerId });
  for (const disabled of [
    {}, { ...env, ALIPAY_MERCHANTS_JSON: "not-json" }, config({ enabled: false }), config({ enabled: "drain" }),
    config({ privateKey: "invalid" }), config({ alipayPublicKey: "" }), config({ appId: 123 }),
    { ...env, ALIPAY_NOTIFY_URL: notifyUrl.replace("https:", "http:") },
    { ...env, ALIPAY_NOTIFY_URL: notifyUrl + "?other=1" },
  ]) assert.equal(await getAlipayMerchant(disabled, "default"), null);
  const created = await createRecharge(store, guest.member_token, { amountFen: 1201 }, resolver);
  const orderId = created.order.orderId;
  const order = await getAlipayRecharge(store, orderId);
  const qrCode = "https://qr.alipay.com/fake-order-only";
  for (const bad of [
    { groupId: "other" }, { sellerId: appId }, { status: "credited" },
    { createdAt: new Date(Date.now() - 16 * 60_000).toISOString() }, { amountFen: 0 },
  ]) await assert.rejects(precreateAlipay(env, { ...order, ...bad }), { status: 409 });
  assert.equal(calls, 0);
  const gatewayResult = (patch = {}, wrongSignature = false) => biz => {
    assert.equal(biz.out_trade_no, orderId);
    const raw = JSON.stringify({ code: "10000", out_trade_no: orderId, qr_code: qrCode, ...patch }, null, 1)
      .replaceAll("/", "\\/");
    const signature = signed(Buffer.from(wrongSignature ? "{}" : raw));
    return new Response('{"alipay_trade_precreate_response":' + raw + ',"sign":"' + signature + '"}');
  };
  for (const response of [
    gatewayResult({}, true), gatewayResult({ out_trade_no: "different" }), gatewayResult({ code: "40004" }),
    gatewayResult({ total_amount: "12.00" }), gatewayResult({ seller_id: appId }),
    gatewayResult({ qr_code: "https://example.invalid/" }), () => new Response("invalid"),
  ]) {
    mockResult = response;
    await assert.rejects(precreateAlipay(env, order), { status: 502 });
  }
  mockResult = gatewayResult();
  assert.deepEqual(await precreateAlipay(env, order), { qrCode, orderId });
  await saveAlipayQrCode(store, orderId, qrCode);
  const before = calls;
  assert.equal((await precreateAlipay(env, await getAlipayRecharge(store, orderId))).qrCode, qrCode);
  assert.equal(calls, before);
  assert.equal(balance(), 0);
  const fields = {
    app_id: appId, seller_id: sellerId, out_trade_no: orderId, total_amount: "12.01",
    trade_no: "9".repeat(28), trade_status: "TRADE_SUCCESS", subject: "家庭组额度预存",
    notify_time: "2026-12-31 20:15:29", charset: "utf-8", notify_type: "trade_status_sync",
  };
  function form(patch = {}, includeSignType = false) {
    const data = { ...fields, ...patch };
    const all = { ...data, sign_type: "RSA2" };
    return new URLSearchParams({ ...all, sign: signed(canonical(includeSignType ? all : data)) });
  }
  async function notify(body, settings = env, url = notifyUrl) {
    const request = new Request(url, { method: "POST", body });
    const res = await handleAlipayNotify(request, settings, store);
    const text = await res.text();
    assert.equal(text, res.status === 200 ? "success" : "failure");
    return text;
  }
  const altered = form();
  altered.set("subject", "changed");
  const repeated = form();
  repeated.append("total_amount", "12.01");
  for (const invalid of [
    altered, repeated, "plain", form({ app_id: sellerId }), form({ seller_id: appId }),
    form({ total_amount: "12.00" }), form({ total_amount: "12.010" }), form({ currency: "USD" }),
    form({ out_trade_no: "R" + "0".repeat(32) }), form({ trade_status: "WAIT_BUYER_PAY" }),
    form({ trade_status: "TRADE_CLOSED" }), form({ refund_fee: "1.00" }),
  ]) assert.equal(await notify(invalid), "failure");
  assert.equal(await notify(form(), {}), "failure");
  assert.equal(await notify(form(), config({ enabled: false })), "failure");
  assert.equal(await notify(form(), config({ privateKey: "" })), "failure");
  const differentGroup = { ...env, ALIPAY_MERCHANTS_JSON: JSON.stringify({ other: merchant }) };
  assert.equal(await notify(form(), differentGroup), "failure");
  assert.equal(await notify(form(), env, notifyUrl + "?source=client"), "failure");
  assert.equal(balance(), 0);
  assert.equal(count(), 0);
  assert.deepEqual(await Promise.all([notify(form()), notify(form())]), ["success", "success"]);
  assert.equal(await notify(form({ trade_status: "TRADE_FINISHED" }, true), config({ enabled: "drain" })), "success");
  assert.equal(await notify(form({ trade_no: "8".repeat(28) })), "failure");
  assert.equal(balance(), 1201);
  assert.equal(count(), 1);
  assert.equal((await getMemberRecharge(store, guest.member_token, resolver)).order.status, "credited");
  console.log("PASS 支付宝本地模拟：无配置关闭、预下单签名、原文验签、订单和商户金额校验、并发通知只入账一次。无真实付款或网络请求。");
} finally {
  globalThis.fetch = originalFetch;
  db.close();
}
