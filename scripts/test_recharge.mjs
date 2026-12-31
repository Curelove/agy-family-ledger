import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { LedgerStore, wrapNodeSqliteAdapter } from "../shared/ledger-store.mjs";
import {
  RECHARGE_SCHEMA_SQL, getAdminRecharge, getMemberRecharge, createRecharge,
  getAlipayRecharge, saveAlipayQrCode, creditAlipayRecharge, getRechargeGroupId,
} from "../shared/recharge.mjs";

// 纯内存订单测试。这里直接调用通过验签后的记账入口，绝不访问支付网关。
const db = new DatabaseSync(":memory:");
let now = Date.parse("2026-12-31T12:00:00Z");
const store = new LedgerStore(wrapNodeSqliteAdapter(db), { nowFn: () => now });
await store.ensureSchema(readFileSync(new URL("../shared/schema.sql", import.meta.url), "utf8") + "\n" + RECHARGE_SCHEMA_SQL);
await store.updateSettings({ ledger_mode: "prepaid" });
const groupB = (await store.createGroup({ name: "乙组" })).group.id;
await store.updateSettings({ ledger_mode: "prepaid" }, groupB);
const merchant = { appId: "1".repeat(16), sellerId: "2".repeat(16) };
const merchantB = { appId: "3".repeat(16), sellerId: "4".repeat(16) };
const resolver = gid => gid === "default" ? merchant : gid === groupB ? merchantB : null;
const status = n => error => error.status === n;
const get = m => getMemberRecharge(store, m.member_token, resolver);
const create = (m, amountFen, other = {}) => createRecharge(store, m.member_token, { amountFen, ...other }, resolver);
const balance = m => db.prepare("SELECT balance_fen FROM members WHERE id=?").get(m.id).balance_fen;
const txs = m => db.prepare("SELECT * FROM transactions WHERE member_id=? ORDER BY rowid").all(m.id);
async function bind(m, hash) {
  await store.ingestHeartbeat(m.member_token, { accountHash: hash.repeat(20), accountTier: "ultra" });
}

const alice = await store.createMember({ name: "甲成员", boundAccountHash: "1".repeat(20) });
const bob = await store.createMember({ name: "乙成员", groupId: groupB });
const waiting = await store.createMember({ name: "待加入", joinStage: "pending_join" });
const owner = db.prepare("SELECT * FROM members WHERE role='owner' LIMIT 1").get();
await bind(waiting, "3");
await bind(owner, "4");
for (const m of [alice, waiting, owner, bob]) {
  assert.equal((await get(m)).mode, "off");
  await assert.rejects(create(m, 100), status(403));
}
await bind(alice, "1");
await bind(bob, "2");
await assert.rejects(getMemberRecharge(store, "", resolver), status(401));
assert.equal((await getMemberRecharge(store, alice.member_token, () => null)).mode, "off");
assert.equal((await getMemberRecharge(store, alice.member_token, () => ({ appId: merchant.appId }))).mode, "off");
await assert.rejects(createRecharge(store, alice.member_token, { amountFen: 100 }, null), status(403));
assert.equal(await getRechargeGroupId(store, bob.member_token), groupB);
for (const value of [0, 0.5, -1, 100001, NaN, Infinity, "1200", null, true]) {
  await assert.rejects(create(alice, value), status(400));
}
console.log("PASS  无商户隐藏，待入组、预锁未绑定、组长、非法金额均不能创建付款单");

const attempts = await Promise.all(Array.from({ length: 8 }, () =>
  create(alice, 1200, { memberId: bob.id, groupId: groupB, status: "credited", ...merchantB })));
const first = attempts[0].order;
assert.equal(first.status, "created");
assert.equal(Date.parse(first.expiresAt) - now, 15 * 60_000);
assert.ok(attempts.every(r => r.order.orderId === first.orderId && r.groupId === "default"));
assert.equal((await get(bob)).order, null);
assert.equal((await getAlipayRecharge(store, first.orderId)).sellerId, merchant.sellerId);
assert.equal(balance(alice), 0);
assert.equal(txs(alice).length, 0);
await assert.rejects(create(alice, 2100), status(409));
assert.equal((await getMemberRecharge(store, alice.member_token, () => merchantB)).order, null);
await assert.rejects(createRecharge(store, alice.member_token, { amountFen: 1200 }, () => merchantB), status(409));
await assert.rejects(createRecharge(store, alice.member_token, { amountFen: 1200 }, async () => {
  await store.updateMember(alice.id, { status: "paused" });
  return merchant;
}), status(409));
await store.updateMember(alice.id, { status: "active" });
const qr = "https://qr.alipay.com/example";
await assert.rejects(saveAlipayQrCode(store, first.orderId, "https://example.org/example"), status(400));
assert.equal(await saveAlipayQrCode(store, first.orderId, qr), qr);
assert.equal(await saveAlipayQrCode(store, first.orderId, qr + "2"), qr);
assert.deepEqual((await get(alice)).order, first);
const adminView = await getAdminRecharge(store, "default", resolver);
assert.equal(adminView.orders.length, 1);
assert.equal(adminView.orders[0].memberId, alice.id);
assert.equal((await getAdminRecharge(store, groupB, resolver)).orders.length, 0);
for (const output of [await get(alice), adminView]) {
  for (const secret of [alice.member_token, qr, merchant.sellerId, merchant.appId]) {
    assert.equal(JSON.stringify(output).includes(secret), false);
  }
}
console.log("PASS  并发创建复用同一订单，订单归属与商户跟随真实成员，跨组隔离，收款码只取首次生成值");

const paid = { ...merchant, orderId: first.orderId, amountFen: first.amountFen, tradeNo: "5".repeat(24) };
for (const fields of [{ appId: merchantB.appId }, { sellerId: merchantB.sellerId }, { amountFen: 1201 }]) {
  await assert.rejects(creditAlipayRecharge(store, { ...paid, ...fields }), status(409));
}
assert.equal(balance(alice), 0);
assert.equal(txs(alice).length, 0);
db.exec("CREATE TRIGGER fail_credit BEFORE INSERT ON transactions BEGIN SELECT RAISE(ABORT,'injected_failure'); END;");
await assert.rejects(creditAlipayRecharge(store, paid), /injected_failure/);
db.exec("DROP TRIGGER fail_credit");
assert.equal(balance(alice), 0);
assert.equal((await get(alice)).order.status, "created");
const replies = await Promise.all(Array.from({ length: 10 }, () => creditAlipayRecharge(store, paid)));
assert.equal(replies.filter(r => !r.duplicate).length, 1);
assert.equal((await get(alice)).order.status, "credited");
assert.equal((await getAlipayRecharge(store, first.orderId)).qrCode, "");
assert.equal(balance(alice), 1200);
assert.equal(txs(alice).length, 1);
assert.equal(txs(alice)[0].balance_after_fen, 1200);
assert.equal(txs(alice)[0].kind, "topup");
await assert.rejects(creditAlipayRecharge(store, { ...paid, tradeNo: "6".repeat(24) }), status(409));
console.log("PASS  金额、商户与交易号核对，写流水失败整批回滚，十次并发通知只入账一次");

const second = (await create(bob, 1200)).order;
const paidB = { ...paid, ...merchantB, orderId: second.orderId };
await assert.rejects(creditAlipayRecharge(store, paidB), status(409));
assert.equal((await get(bob)).order.status, "created");
assert.equal(balance(bob), 0);
now += 15 * 60_000;
assert.equal((await get(bob)).order.status, "expired");
await assert.rejects(saveAlipayQrCode(store, second.orderId, qr), status(409));
const third = (await create(bob, 1)).order;
assert.notEqual(third.orderId, second.orderId);
await creditAlipayRecharge(store, { ...paidB, tradeNo: "7".repeat(24) });
assert.equal(balance(bob), 1200);
assert.equal((await get(bob)).order.orderId, third.orderId);
assert.equal((await get(bob)).order.status, "created");
await Promise.all([
  creditAlipayRecharge(store, { ...paidB, orderId: third.orderId, amountFen: 1, tradeNo: "8".repeat(24) }),
  store.recordTransaction(bob.id, { amountFen: -500, kind: "adjust" }, groupB),
]);
assert.equal(balance(bob), 701);
assert.equal(txs(bob).at(-1).balance_after_fen, 701);
assert.equal(balance(alice), 1200);
await store.updateSettings({ ledger_mode: "board_only" }, groupB);
assert.equal((await get(bob)).mode, "off");
await assert.rejects(create(bob, 100000), status(403));
console.log("PASS  同一交易不能跨单入账，过期后可重下，迟到通知只结原单，调账并发余额与流水一致");
db.close();
