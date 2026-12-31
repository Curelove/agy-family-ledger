// 隔离 SQLite 与合成心跳，不打开本地账本和成员配置。
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { LedgerStore, wrapNodeSqliteAdapter } from "../shared/ledger-store.mjs";
import { makeTemporaryPricing, settleTemporaryPricing } from "../shared/temporary-pricing.mjs";

const schema = readFileSync(new URL("../shared/schema.sql", import.meta.url), "utf8");
const rates = { lowerPct: 10, upperPct: 20, lowFen: 800, midFen: 1200, highFen: 2100 };
const epoch = Date.parse("2026-12-30T13:30:00Z");
const reset = epoch + 3 * 86400_000;
const week = 7 * 86400_000;
const stamp = ms => new Date(ms).toISOString();
const db = new DatabaseSync(":memory:");
let now = epoch;
const store = new LedgerStore(wrapNodeSqliteAdapter(db), { nowFn: () => now });

try {
  await store.ensureSchema(schema);
  await assert.rejects(store.createMember({ name: "纯看板", temporaryPricing: rates }), /预存记账/);
  const settings = await store.updateSettings({ ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 80,
    plan_tier: "ultra", third_party_pricing_mode: "linked_gemini",
    third_party_linked_sub_fen_per_pct: 60, third_party_linked_over_fen_per_pct: 150 });
  const expectedRuleVersion = settings.rule_version;
  const owner = (await store.getAdminDashboard()).members.find(m => m.role === "owner");
  const legacy = await store.createMember({ name: "原成员", initialBalanceFen: 5000 });
  const legacyBefore = db.prepare("SELECT * FROM members WHERE id = ?").get(legacy.id);
  const before = db.prepare("SELECT * FROM group_settings ORDER BY key").all();
  db.exec("ALTER TABLE members DROP COLUMN temporary_pricing_json");
  db.exec("UPDATE settings SET value = '190' WHERE key = '_internal_schema_ver'");
  await store.ensureSchema(schema);
  await store.ensureSchema(schema);
  assert.deepEqual(db.prepare("SELECT * FROM group_settings ORDER BY key").all(), before);
  assert.deepEqual(db.prepare("SELECT * FROM members WHERE id = ?").get(legacy.id), legacyBefore);
  assert.equal((await store.getMemberSelfView(legacy.id)).temporaryPricing, null);
  for (const patch of [{ lowerPct: 0 }, { lowerPct: 20 }, { upperPct: 100 }, { lowerPct: 9.9999 },
    { lowerPct: "9" }, { midFen: 1 }, { lowFen: -1 }, { highFen: 10_000_001 }, { midFen: 1200.5 }]) {
    assert.throws(() => makeTemporaryPricing({ ...rates, ...patch }), /临时价/);
  }
  await assert.rejects(store.createMember({ name: "代理", temporaryPricing: rates, role: "co_owner" }), /普通成员/);
  console.log("PASS  v190 升级不改账本、原成员与规则，拒绝非法档位、纯看板和组长");

  const report = (pct, end = reset, poolKey = "gemini") => store.ingestHeartbeat(owner.memberToken, {
    clientVersion: "1.10.1", accountHash: "a".repeat(20), accountTier: "ultra",
    quotaSnapshots: [{ poolKey, windowKey: "weekly", remainingPct: pct, resetAt: stamp(end), capturedAtMs: now }],
  });
  const self = m => store.getMemberSelfView(m.id);
  const view = async m => (await store.getAdminDashboard()).members.find(row => row.id === m.id);
  const base = { clientVersion: "1.10.1", accountTier: "ultra" };
  const event = (id, modelName = "gemini-helium", timestampMs = now) =>
    ({ id, modelName, timestampMs, uncachedInputTokens: 3_000_000, outputTokens: 200_000 });
  const use = async (member, id, hash = "b", modelName) => {
    now += 90_000;
    const res = await store.ingestHeartbeat(member.member_token, {
      ...base, accountHash: hash.repeat(20), usageEvents: [event(id, modelName)],
      temporaryPricing: { highFen: 0 }, balanceFen: 99999,
    });
    assert.equal(res.acceptedEvents, 1);
  };
  const unopened = await store.createMember({ name: "暂无组周水位", temporaryPricing: rates, initialBalanceFen: 5000 });
  await report(95);
  await report(95, reset, "3p");
  const oldInvite = await store.createMember({
    name: "原有待入组", joinStage: "pending_join", initialBalanceFen: 5000, boundAccountHash: "b".repeat(20),
  });
  const edit = { temporaryPricing: { ...rates, usedPct: 12, chargedFen: 2100, status: "expired", weekBucket: "invalid" },
    rotateToken: true, expectedRuleVersion };
  await assert.rejects(store.updateMember(oldInvite.id, { ...edit, rotateToken: false }), /重置绑定码/);
  await assert.rejects(store.updateMember(oldInvite.id, { ...edit, expectedRuleVersion: 1 }), /刷新家庭组/);
  await assert.rejects(store.updateMember(legacy.id, edit), /待入组/);
  const member = await store.updateMember(oldInvite.id, edit);
  assert.ok(member.member_token !== oldInvite.member_token);
  await assert.rejects(store.ingestHeartbeat(oldInvite.member_token, {}), /无效/);
  assert.equal(member.temporaryPricing.status, "pending");
  assert.equal(member.temporaryPricing.usedPct, 0);
  assert.equal(member.temporaryPricing.chargedFen, 0);
  assert.equal(member.temporaryPricing.weekBucket, "");
  const guest = { ...base, accountHash: "b".repeat(20) };
  const pending = await store.ingestHeartbeat(member.member_token, {
    ...guest, accountTier: "free", collectionStatus: "pending_join", usageEvents: [event("too-early")],
  });
  assert.equal(pending.acceptedEvents, 0);
  await assert.rejects(store.updateMember(member.id, edit), /待入组/);
  now += 60_000;
  const joined = await store.ingestHeartbeat(member.member_token, {
    ...guest, collectionStatus: "pending_join", joinProbe: { accountTier: "ultra",
      geminiWeeklyPct: 95, geminiWeeklyResetAt: stamp(reset) }, usageEvents: [event("transition")],
  });
  assert.equal(joined.promotedFromPendingJoin, true);
  assert.equal(joined.acceptedEvents, 0);
  assert.equal(joined.member.balanceFen, 5000);
  assert.equal(joined.member.temporaryPricing.status, "active");
  assert.equal(joined.member.temporaryPricing.resetAtMs, reset);
  assert.match(joined.member.pricing.summaryText, /跨档只补差/);
  const notUsed = await store.createMember({ name: "未使用", temporaryPricing: rates, joinStage: "pending_join", initialBalanceFen: 5000 });
  assert.equal((await store.updateMember(notUsed.id, { confirmJoined: true })).temporaryPricing.resetAtMs, reset);
  const later = await store.createMember({ name: "仍待入组", temporaryPricing: rates, joinStage: "pending_join" });
  console.log("PASS  未同步待入组改价须换码，旧码失效，绑定后拒绝改价，自动与手动入组均按实际周期起算");

  for (const [left, used, total, delta] of [
    [94, 1, 800, 800], [85.001, 9.999, 800, 0], [85, 10, 1200, 400],
    [75, 20, 1200, 0], [74.999, 20.001, 2100, 900], [74, 21, 2100, 0],
  ]) {
    await use(member, "gem-" + left);
    if (left === 85) {
      db.exec("CREATE TEMP TRIGGER reject_price BEFORE UPDATE OF balance_fen ON members BEGIN SELECT RAISE(ABORT, 'price-failure'); END");
      await assert.rejects(report(left), /price-failure/);
      db.exec("DROP TRIGGER reject_price");
      const rolledBack = await self(member);
      assert.equal(rolledBack.balanceFen, 4200);
      assert.equal(rolledBack.temporaryPricing.usedPct, 9.999);
      assert.equal(rolledBack.pools.gemini.weekly.remainingPct, 85.001);
    }
    await Promise.all([report(left), report(left)]);
    const me = await self(member);
    assert.equal(me.balanceFen, 5000 - total);
    assert.equal(me.temporaryPricing.usedPct, used);
    assert.equal(me.temporaryPricing.chargedFen, total);
    assert.deepEqual((await view(member)).temporaryPricing, me.temporaryPricing);
    assert.equal(me.weekSummary.geminiChargeFen, total);
    assert.equal(me.recentAllocations[0].charge_fen, delta);
    assert.match(me.recentAllocations[0].pricing_note, /^\[临时总价\]/);
    assert.ok(me.peers.every(p => !Object.hasOwn(p, "temporaryPricing")));
  }
  assert.equal((await store.getSettings()).rule_version, expectedRuleVersion);
  console.log("PASS  同档零追加，9.999% / 10% / 20% / 20.001% 累计 800 / 1200 / 1200 / 2100 分，重复上报与失败重试不重复扣费");

  await use(legacy, "normal", "c");
  await report(73);
  assert.equal((await self(legacy)).balanceFen, 4920);
  await use(member, "third", "b", "claude-opus-5-5-high");
  await report(93, reset, "3p");
  assert.equal((await self(member)).balanceFen, 2780);
  const custom = await store.createMember({ name: "自定义", initialBalanceFen: 5000, temporaryPricing:
    { lowerPct: 1.5, upperPct: 2, lowFen: 0, midFen: 120, highFen: 311 } });
  await use(custom, "custom-low", "d");
  await report(72);
  assert.equal((await self(custom)).balanceFen, 5000);
  await use(custom, "custom-high", "d");
  await report(70);
  assert.equal((await self(custom)).balanceFen, 4689);
  const revised = await store.updateSettings({ gemini_fen_per_weekly_pct: 90 });
  await use(custom, "unconfirmed", "d");
  await report(69);
  assert.equal((await self(custom)).temporaryPricing.usedPct, 3);
  await store.confirmMemberRules(member.member_token, revised.rule_version);
  await store.confirmMemberRules(notUsed.member_token, revised.rule_version);
  console.log("PASS  原成员、Claude 联动、跨多档、自定义免费档及未确认规则隔离");

  now = reset + 20 * 60_000;
  for (const m of [member, notUsed, unopened]) {
    const me = await self(m);
    assert.equal(me.temporaryPricing.status, "expired");
    assert.doesNotMatch(me.pricing.summaryText, /跨档只补差/);
  }
  assert.equal((await self(later)).temporaryPricing.status, "pending");
  await use(member, "next-week");
  await use(notUsed, "unused-next-week", "e");
  await report(98, reset + week);
  assert.equal((await self(member)).balanceFen, 2690);
  assert.equal((await self(notUsed)).balanceFen, 4910);
  assert.equal((await store.updateMember(later.id, { confirmJoined: true })).temporaryPricing.resetAtMs, reset + week);
  const quoted = makeTemporaryPricing(rates);
  assert.equal(settleTemporaryPricing(JSON.stringify({ ...quoted, startedAtMs: epoch }),
    { weekBucket: "reset:2027-01-09", cycleStartedAtMs: reset, resetAtMs: reset + week }, 1, now), null);
  const stale = settleTemporaryPricing(JSON.stringify({ ...quoted, startedAtMs: now - 10_000 }),
    { weekBucket: "reset:2027-01-02", cycleStartedAtMs: reset - week, resetAtMs: reset }, 1, now);
  assert.equal(stale.chargeFen, 800);
  assert.equal(settleTemporaryPricing(stale.json,
    { weekBucket: "reset:2027-01-09", cycleStartedAtMs: reset, resetAtMs: reset + week }, 1, now + 60_000).chargeFen, 0);
  console.log("PASS  周切前无用量、组长离线、未观测到入组时水位均不顺延，已入组者恢复最新组价，待入组者保留首周价");
} finally {
  db.close();
}
