import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { LedgerStore, wrapNodeSqliteAdapter } from "../shared/ledger-store.mjs";
import { computeAccountFingerprint as hash } from "../shared/billing-engine.mjs";

const db = new DatabaseSync(":memory:");
let now = Date.parse("2026-12-31T09:00:00Z");
const store = new LedgerStore(wrapNodeSqliteAdapter(db), { nowFn: () => now });
await store.ensureSchema(readFileSync(new URL("../shared/schema.sql", import.meta.url), "utf8"));
const settings = await store.updateSettings({ ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100 });
const owner = (await store.getAdminDashboard(now)).members.find(m => m.role === "owner");
const groupReset = new Date(now + 3 * 86400_000).toISOString();
const ownerHash = hash("owner@example.com");
const guestHash = hash("guest@example.com");
const secondHash = hash("second@example.com");
const snapshot = (remainingPct, resetAt = groupReset) => ({
  poolKey: "gemini", windowKey: "weekly", remainingPct, resetAt, capturedAtMs: now,
});
const report = remaining => store.ingestHeartbeat(owner.memberToken, {
  accountHash: ownerHash, accountTier: "ultra", quotaSnapshots: [snapshot(remaining)],
});
await report(90);
for (const invalid of [null, "  ", false, [], "unknown"]) {
  assert.equal((await report(invalid)).acceptedQuotaSnapshots, 0);
}
assert.equal((await store.getAdminDashboard(now)).pools.gemini.weekly.remainingPct, 90);
await assert.rejects(() => store.createMember({ name: "无效预存", initialBalanceFen: -1 }), /预存金额/);
const guest = await store.createMember({ name: "新成员", joinStage: "pending_join", initialBalanceFen: 1000 });
const event = (id, timestampMs) => ({ id, timestampMs, modelName: "gemini-helium", uncachedInputTokens: 300_000, outputTokens: 50_000 });
const probe = (accountHash, accountTier, resetAt = groupReset, extra = {}) => store.ingestHeartbeat(guest.member_token, {
  accountHash, accountTier, collectionStatus: "pending_join", clientVersion: "1.10.0",
  joinProbe: { geminiWeeklyResetAt: resetAt, geminiWeeklyPct: 90, accountTier }, ...extra,
});
const clash = await probe(ownerHash, "free");
assert.equal(clash.accountMismatch, true);
assert.equal(clash.accountConflict.scope, "same_group");
assert.equal(clash.member.joinProbe?.firstSeenTier, undefined);
for (const tier of ["free", "Plus", "Google AI Starter", "pro", ""]) {
  const p = await probe(guestHash, tier);
  assert.equal(p.member.joinStage, "pending_join");
  assert.equal(p.member.balanceFen, 1000);
}
assert.equal((await probe(guestHash, "ultra", "")).member.joinStage, "pending_join");
for (const reset of [now - 1, now + 3600_000]) {
  assert.equal((await probe(guestHash, "ultra", new Date(reset).toISOString())).member.joinStage, "pending_join");
}
assert.equal((await probe(guestHash, "free", groupReset, {
  joinProbe: { geminiWeeklyResetAt: groupReset, accountTier: "ultra" },
})).member.joinStage, "pending_join");
const rebind = await probe(secondHash, "ultra", "", { rebindAccount: true });
assert.equal(rebind.member.joinStage, "pending_join");
assert.equal(rebind.member.joinProbe.firstSeenTier, "ultra");
assert.equal(rebind.member.accountLock.boundAccountHash, secondHash);
now += 90_000;
const joined = await probe(secondHash, "ultra", groupReset, {
  usageEvents: [event("at-transition", now)], quotaSnapshots: [snapshot(45)],
});
assert.equal(joined.promotedFromPendingJoin, true);
assert.equal(joined.acceptedEvents, 0);
assert.equal(joined.acceptedQuotaSnapshots, 0);
const joinedAt = now;
now += 90_000;
const active = { accountHash: secondHash, accountTier: "ultra", clientVersion: "1.7.0" };
const send = payload => store.ingestHeartbeat(guest.member_token, { ...active, ...payload });
assert.equal((await send({ accountHash: "", usageEvents: [event("missing-id", now)] })).acceptedEvents, 0);
assert.equal((await send({ accountTier: "Google AI Plus", usageEvents: [event("degraded", now)] })).acceptedEvents, 0);
db.exec("CREATE TRIGGER fail_rollup BEFORE INSERT ON usage_slice_rollups BEGIN SELECT RAISE(ABORT, 'rollup-failure'); END;");
await assert.rejects(() => send({ usageEvents: [event("valid", now - 500)] }), /rollup-failure/);
assert.equal(db.prepare("SELECT COUNT(*) n FROM usage_reports WHERE member_id=?").get(guest.id).n, 0);
db.exec("DROP TRIGGER fail_rollup");
const usageEvents = [event("before", joinedAt - 1), event("missing"), event("valid", now - 500)];
assert.equal((await send({ usageEvents })).acceptedEvents, 1);
assert.equal((await send({ usageEvents })).acceptedEvents, 0);
await report(88);
const result = (await store.getAdminDashboard(now)).members.find(m => m.id === guest.id);
assert.equal(result.balanceFen, 800);
assert.equal((await store.getSettings()).rule_version, settings.rule_version);
console.log("PASS  入组前隔离、错号、过期与冲突探针、换绑、低档、转正去重及首笔扣费");

const g = await store.createGroup({ name: "临时组" });
const temp = await store.createMember({ groupId: g.group.id, name: "临时成员", joinStage: "pending_join" });
await store.ingestHeartbeat(temp.member_token, { accountHash: guestHash, accountTier: "ultra", collectionStatus: "pending_join" });
assert.notEqual((await store.getAdminDashboard(now, g.group.id)).summary.effectivePlanTier, "ultra");
await store.updateGroup(g.group.id, { status: "archived" });
await assert.rejects(() => store.ingestHeartbeat(temp.member_token, active), /归档/);
await assert.rejects(() => store.createMember({ groupId: g.group.id, name: "归档组" }), /归档/);
console.log("PASS  待入组不参与全组档位推断，归档后拒绝旧心跳");
const base = await store.getSettings();
const version = base.rule_version;
await store.updateSettings({ expectedRuleVersion: version, show_peer_shares_to_members: !base.show_peer_shares_to_members });
assert.equal((await store.getSettings()).rule_version, version);
db.exec("CREATE TRIGGER simulate_failed_change BEFORE INSERT ON rule_changes BEGIN SELECT RAISE(ABORT, 'rollback-test'); END;");
await assert.rejects(() => store.updateSettings({ gemini_fen_per_weekly_pct: 125 }), /rollback-test/);
assert.equal((await store.getSettings()).gemini_fen_per_weekly_pct, 100);
db.exec("DROP TRIGGER simulate_failed_change");
const attempts = await Promise.allSettled([110, 120].map(price =>
  store.updateSettings({ expectedRuleVersion: version, gemini_fen_per_weekly_pct: price })));
assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
assert.equal((await store.getSettings()).rule_version, version + 1);
console.log("PASS  显示开关不升版，变价失败整批回滚，并发修改拒收过期草稿");
await assert.rejects(() => store.createMember({ name: "旧草稿", expectedRuleVersion: version }), /规则已更新/);
const simultaneous = await Promise.allSettled(["甲", "乙"].map(name => store.createMember({
  name, boundAccountHash: guestHash, initialBalanceFen: 1000, joinStage: "pending_join",
})));
assert.equal(simultaneous.filter(r => r.status === "fulfilled").length, 1);
assert.equal(db.prepare("SELECT COUNT(*) n FROM transactions t JOIN members m ON t.member_id=m.id WHERE m.group_id='default' AND m.bound_account_hash=?").get(guestHash).n, 1);
console.log("PASS  汇总失败回滚重传、旧规则拒绝建档、并发预锁同号仅建档及充值一次");
const editing = await Promise.all(["甲二", "乙二"].map(name => store.createMember({name, joinStage: "pending_join"})));
const otherHash = hash("other@example.org");
const edits = await Promise.allSettled(editing.map(m => store.updateMember(m.id, {boundAccountHash: otherHash})));
assert.equal(edits.filter(r => r.status === "fulfilled").length, 1);
assert.equal(db.prepare("SELECT COUNT(*) n FROM members WHERE bound_account_hash=?").get(otherHash).n, 1);
db.prepare("UPDATE members SET bound_account_hash=?, bound_account_locked_by_admin=1 WHERE id IN (?,?)")
  .run(otherHash, editing[0].id, editing[1].id);
for (const m of editing) {
  const p = await store.ingestHeartbeat(m.member_token, {
    accountHash: otherHash, accountTier: "ultra", collectionStatus: "pending_join",
    joinProbe: { accountTier: "ultra", geminiWeeklyResetAt: groupReset, geminiWeeklyPct: 88 },
  });
  assert.equal(p.accountMismatch, true);
  assert.equal(p.promotedFromPendingJoin, false);
}
console.log("PASS  并发编辑预锁只成功一次，历史重复锁不会自动起算");
db.close();
