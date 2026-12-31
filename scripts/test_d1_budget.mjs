/**
 * 按 D1 绑定调用次数（每次 batch 计一次）验证免费层请求预算。
 * 仅使用内存 SQLite 和合成数据，不需要线上账号、凭据或外部依赖。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { computeAccountFingerprint as hash } from "../shared/billing-engine.mjs";
import worker from "../worker/index.mjs";

const db = new DatabaseSync(":memory:");
let calls = 0;

function prepare(sql, params = []) {
  function execute() {
    const stmt = db.prepare(sql);
    if (/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(sql)) {
      return { success: true, results: stmt.all(...params), meta: { changes: 0 } };
    }
    const { changes, lastInsertRowid } = stmt.run(...params);
    return { success: true, results: [], meta: { changes, last_row_id: lastInsertRowid } };
  }
  return {
    bind: (...values) => prepare(sql, values),
    execute,
    async first() { calls++; return db.prepare(sql).get(...params) ?? null; },
    async all() { calls++; return execute(); },
    async run() { calls++; return execute(); },
  };
}

const env = {
  ADMIN_SECRET: randomUUID(),
  DB: {
    prepare,
    async batch(statements) {
      calls++;
      db.exec("BEGIN IMMEDIATE");
      try {
        const rows = statements.map(stmt => stmt.execute());
        db.exec("COMMIT");
        return rows;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  },
};

async function request(path, body, memberToken, method = body ? "POST" : "GET") {
  calls = 0;
  const response = await worker.fetch(new Request("https://ledger.invalid/api/" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(memberToken ? { "X-Member-Token": memberToken } : { "X-Admin-Secret": env.ADMIN_SECRET }),
    },
    body: body && JSON.stringify(body),
  }), env);
  const data = await response.json();
  assert.equal(response.status, 200, data.error);
  assert.ok(calls <= 50, path + " 请求超出 D1 免费层调用预算，实际 " + calls + " 次");
  return data;
}

const now = Date.now();
const resetAt = new Date(now + 3 * 86400_000).toISOString();
const shortReset = new Date(now + 2 * 3600_000).toISOString();
const quota = pct => ["gemini", "3p"].flatMap(poolKey => [
  { poolKey, windowKey: "weekly", remainingPct: pct, capturedAtMs: Date.now(), resetAt },
  { poolKey, windowKey: "5h", remainingPct: 40, capturedAtMs: Date.now(), resetAt: shortReset },
]);
const active = { accountTier: "ultra", collectionStatus: "active", clientVersion: "1.10.0" };
const heartbeat = (token, accountHash, fields) =>
  request("member/heartbeat", { ...active, accountHash, ...fields }, token);
const usage = index => ["gemini-helium", "claude-opus-5-5-high"].map(modelName => ({
  id: modelName + "-" + index, modelName, timestampMs: Date.now(),
  uncachedInputTokens: 500_000, outputTokens: 100_000,
}));

try {
  const initial = await request("admin/dashboard");
  const owner = initial.members.find(m => m.role === "owner");
  const ownerHash = hash("owner@example.org");
  console.log("PASS  D1 空库首次打开管理台 " + calls + "/50");
  const { settings } = await request("admin/settings", {
    ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100,
    third_party_pricing_mode: "linked_gemini", third_party_linked_sub_fen_per_pct: 60,
    third_party_linked_over_fen_per_pct: 120, member_weekly_cap_pct: 1,
  }, null, "PATCH");
  await heartbeat(owner.memberToken, ownerHash, { quotaSnapshots: quota(90) });
  const guests = [];
  for (let i = 1; i <= 5; i++) {
    const { member } = await request("admin/members", {
      name: "临时成员" + i, initialBalanceFen: 90, lowBalanceFen: 0, joinStage: "pending_join",
    });
    guests.push(member);
    await request("member/confirm-rules", { ruleVersion: settings.rule_version }, member.member_token);
    const accountHash = hash("guest" + i + "@example.org");
    const promo = await heartbeat(member.member_token, accountHash, {
      collectionStatus: "pending_join",
      joinProbe: { accountTier: "ultra", geminiWeeklyResetAt: resetAt, geminiWeeklyPct: 90 },
    });
    assert.equal(promo.promotedFromPendingJoin, true);
    const sent = await heartbeat(member.member_token, accountHash, { usageEvents: usage(i) });
    assert.equal(sent.acceptedEvents, 2);
    assert.equal(sent.member.inspectableMembers, undefined);
  }
  const payload = { quotaSnapshots: quota(84), usageEvents: usage(0) };
  const result = await heartbeat(owner.memberToken, ownerHash, payload);
  assert.equal(result.acceptedQuotaSnapshots, 4);
  assert.equal(result.member.inspectableMembers.length, 5);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE kind = 'low_balance'").get().n, 5);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE kind = 'member_cap_reached'").get().n, 12);
  console.log("PASS  D1 六人同时使用双池，触发低余额和个人上限提醒 " + calls + "/50");
  await heartbeat(owner.memberToken, ownerHash, payload);
  const after = await request("admin/dashboard");
  assert.equal(after.settings.rule_version, settings.rule_version);
  assert.equal(after.members.find(m => m.id === owner.id).balanceFen, 0);
  for (const guest of guests) {
    assert.equal(after.members.find(m => m.id === guest.id).balanceFen, 90 - 100 - 60);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM slice_allocations").get().n, 12);
  console.log("PASS  D1 重放不重复扣费，已建库管理台 " + calls + "/50");
} finally {
  db.close();
}
