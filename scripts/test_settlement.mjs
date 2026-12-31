/**
 * 仅用内存 SQLite，模拟多个 Worker 实例竞争同一组写入。全程不读取本机绑定或访问线上服务。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { LedgerStore, wrapNodeSqliteAdapter, wrapD1Adapter } from "../shared/ledger-store.mjs";

const schema = readFileSync(new URL("../shared/schema.sql", import.meta.url), "utf8");

// 经生产 D1 适配器执行，并以 D1 的 meta 格式返回批处理结果。
function memoryD1(db) {
  const sqlite = wrapNodeSqliteAdapter(db);
  const result = ({ changes, lastInsertRowid }) => ({
    success: true, meta: { changes: Number(changes), last_row_id: Number(lastInsertRowid) },
  });
  return wrapD1Adapter({
    prepare(sql) {
      return {
        bind(...params) {
          return {
            sql, params,
            first: () => sqlite.first(sql, params),
            all: async () => ({ results: await sqlite.all(sql, params) }),
            run: async () => result(await sqlite.run(sql, params)),
          };
        },
      };
    },
    batch: async (stmts) => (await sqlite.batch(stmts)).map(result),
  });
}

async function fixture(name, test) {
  let t = Date.parse("2026-12-01T15:00:00Z");
  const db = new DatabaseSync(":memory:");
  try {
    const clock = { nowFn: () => t };
    const store = new LedgerStore(wrapNodeSqliteAdapter(db), clock);
    const writerA = new LedgerStore(memoryD1(db), clock);
    const writerB = new LedgerStore(memoryD1(db), clock);
    await store.ensureSchema(schema);
    await store.updateSettings({
      ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100, plan_tier: "ultra",
      third_party_pricing_mode: "linked_gemini",
      third_party_linked_sub_fen_per_pct: 60, third_party_linked_over_fen_per_pct: 120,
    });
    const owner = (await store.getAdminDashboard(t)).members.find((m) => m.role === "owner");
    const hash = "1234567890abcdef1234";
    const member = await writerA.createMember({
      name: "待入组测试成员", joinStage: "pending_join", initialBalanceFen: 1000, lowBalanceFen: 0,
      boundAccountHash: hash, boundAccountLockedByAdmin: true,
    });
    assert.equal(member.low_balance_fen, 0);
    const metadata = { clientVersion: "1.10.0", accountTier: "ultra", collectionStatus: "active" };
    const gemReset = "2026-12-07T10:00:00Z";
    const thirdReset = "2026-12-06T15:00:00Z";
    const heartbeat = (writer, gem, third, resetAt = thirdReset) => writer.ingestHeartbeat(owner.memberToken, {
      ...metadata, accountHash: "eeeeeeeeeeffffffffff",
      quotaSnapshots: [
        { poolKey: "gemini", remainingPct: gem, resetAt: gemReset },
        { poolKey: "3p", remainingPct: third, resetAt },
      ].map((s) => ({ ...s, windowKey: "weekly", capturedAtMs: t })),
    });
    const tick = (ms = 90_000) => { t += ms; return t; };
    const use = async (id, third = false) => {
      tick();
      const r = await store.ingestHeartbeat(member.member_token, {
        ...metadata, accountHash: hash,
        usageEvents: [{
          id, modelName: third ? "claude-opus-5-5-high" : "gemini-4-neon-xhigh",
          uncachedInputTokens: 500000, outputTokens: 100000, timestampMs: t - 1000,
        }],
      });
      assert.equal(r.acceptedEvents, 1);
    };
    const balance = () => db.prepare("SELECT balance_fen FROM members WHERE id = ?").get(member.id).balance_fen;
    const count = (table, where = "1") => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n;

    await heartbeat(writerA, 90, 100);
    await store.confirmMemberRules(member.member_token);
    tick();
    const promoted = await store.ingestHeartbeat(member.member_token, {
      ...metadata, accountHash: hash, collectionStatus: "pending_join",
      joinProbe: { accountTier: "ultra", geminiWeeklyResetAt: gemReset, geminiWeeklyPct: 90 },
    });
    assert.equal(promoted.promotedFromPendingJoin, true);
    await test({ db, store, member, writerA, writerB, tick, use, balance, count, heartbeat });
    assert.equal(count("settings", "key LIKE '_internal_quota_writer:%'"), 0);
    console.log("PASS  " + name);
  } finally {
    db.close();
  }
}

await fixture("settlement:parallel-d1-snapshots-debit-and-rebate-once", async ({
  db, writerA, writerB, member, store, use, tick, balance, count, heartbeat,
}) => {
  const both = (gem, third) => Promise.all([heartbeat(writerA, gem, third), heartbeat(writerB, gem, third)]);
  await use("third", true);
  await both(90, 98);
  assert.equal(balance(), 760);
  await use("gem");
  await both(88, 98);
  assert.equal(balance(), 680);
  tick();
  await both(88, 98);
  assert.equal(balance(), 680);
  assert.equal(count("slice_allocations"), 3);
  assert.equal(count("slice_allocations", "charge_fen = -120"), 1);
  assert.equal(count("usage_reports", "settled_snapshot_id > 0"), 2);
  assert.equal(db.prepare("SELECT SUM(charge_fen) AS total FROM member_week_totals").get().total, 320);
  const self = await store.getMemberSelfView(member.id);
  assert.equal(self.weekSummary.thirdPartyChargeFen, 120);
  assert.equal(self.weekSummary.geminiChargeFen, 200);
});

await fixture("settlement:deferred-rebate-after-phantom-3p-reset-without-further-usage", async ({
  writerA, writerB, store, tick, use, balance, count, heartbeat,
}) => {
  await use("third", true);
  await heartbeat(writerA, 90, 98);
  await use("gem");
  const phantom = new Date(tick(0) + 7 * 86400_000).toISOString();
  await heartbeat(writerA, 88, 100, phantom);
  assert.ok((await store.getSettings())._cycleWatermarks["3p"].pendingReset);
  assert.equal(balance(), 560);
  tick(450_000);
  await Promise.all([heartbeat(writerA, 88, 98), heartbeat(writerB, 88, 98)]);
  assert.equal(balance(), 680);
  assert.equal((await store.getSettings())._cycleWatermarks["3p"].pendingReset, null);
  tick();
  await heartbeat(writerA, 88, 98);
  assert.equal(balance(), 680);
  assert.equal(count("slice_allocations", "charge_fen = -120"), 1);
});

await fixture("settlement:parallel-topups-and-transaction-failure-rollback", async ({
  db, member, writerA, writerB, balance, count,
}) => {
  const results = await Promise.all([
    writerA.recordTransaction(member.id, { amountFen: 100 }),
    writerB.recordTransaction(member.id, { amountFen: 200 }),
  ]);
  assert.equal(balance(), 1300);
  const rows = db.prepare("SELECT id, amount_fen, balance_after_fen FROM transactions ORDER BY rowid").all();
  let running = 0;
  for (const row of rows) {
    running += row.amount_fen;
    assert.equal(row.balance_after_fen, running);
    const match = results.find((r) => r.transaction.id === row.id);
    if (match) assert.equal(match.balanceFen, running);
  }
  assert.equal(rows.length, 3);
  db.exec("CREATE TEMP TRIGGER reject_tx BEFORE INSERT ON transactions BEGIN SELECT RAISE(ABORT, 'mock payment failure'); END");
  await assert.rejects(writerA.recordTransaction(member.id, { amountFen: 99 }), /mock payment failure/);
  await assert.rejects(writerB.createMember({ name: "回滚测试", initialBalanceFen: 89 }), /mock payment failure/);
  assert.equal(balance(), 1300);
  assert.equal(count("members"), 2);
  assert.equal(count("transactions"), 3);
});

await fixture("settlement:expired-writer-recovery-and-fencing", async ({ db, writerA, writerB, balance }) => {
  await writerA.withQuotaWriter("default", "first", async (oldWriter) => {
    db.exec("UPDATE settings SET updated_at = datetime('now', '-65 seconds') WHERE key = '_internal_quota_writer:default'");
    await writerB.withQuotaWriter("default", "second", async () => {
      await assert.rejects(oldWriter.db.run("UPDATE members SET balance_fen = 0"));
      assert.equal(balance(), 1000);
    });
    await assert.rejects(oldWriter.db.run("UPDATE members SET balance_fen = 0"));
    assert.equal(balance(), 1000);
  });
});

await fixture("settlement:debit-failure-rolls-back-entire-accounting-batch", async ({
  db, store, writerA, writerB, use, balance, count, heartbeat,
}) => {
  await use("rollback");
  db.exec("CREATE TEMP TRIGGER reject_debit BEFORE UPDATE OF balance_fen ON members BEGIN SELECT RAISE(ABORT, 'mock debit failure'); END");
  await assert.rejects(heartbeat(writerA, 88, 100), /mock debit failure/);
  assert.equal(balance(), 1000);
  assert.equal(count("usage_reports", "settled_snapshot_id IS NULL"), 1);
  assert.equal(count("slice_allocations"), 0);
  assert.equal(count("member_week_totals"), 0);
  assert.equal(count("pool_snapshots", "pool_key = 'gemini' AND remaining_pct = 88"), 0);
  assert.equal((await store.getSettings())._cycleWatermarks.gemini.minRemainingPct, 90);
  db.exec("DROP TRIGGER reject_debit");
  await heartbeat(writerB, 88, 100);
  await heartbeat(writerA, 88, 100);
  assert.equal(balance(), 800);
  assert.equal(count("usage_reports", "settled_snapshot_id > 0"), 1);
  assert.equal(count("slice_allocations"), 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM usage_reports u
                         JOIN pool_snapshots p ON p.id = u.settled_snapshot_id
                         JOIN slice_allocations a ON a.id = p.pool_key || ':' || p.id || ':' || u.member_id
                         WHERE p.remaining_pct = 88 AND a.charge_fen = 200`).get().n, 1);
});

await fixture("settlement:rebate-failure-replays-both-charges-and-credit-exactly-once", async ({
  db, writerA, writerB, use, balance, count, heartbeat,
}) => {
  await use("p3", true);
  await heartbeat(writerA, 90, 98);
  assert.equal(balance(), 760);
  await use("gem");
  db.exec(`CREATE TEMP TRIGGER reject_refund BEFORE UPDATE OF balance_fen ON members
           WHEN NEW.balance_fen > OLD.balance_fen BEGIN SELECT RAISE(ABORT, 'mock rebate failure'); END`);
  await assert.rejects(heartbeat(writerA, 88, 98), /mock rebate failure/);
  assert.equal(balance(), 760);
  assert.equal(count("slice_allocations"), 1);
  assert.equal(count("usage_reports", "settled_snapshot_id IS NULL"), 1);
  db.exec("DROP TRIGGER reject_refund");
  await heartbeat(writerB, 88, 98);
  await heartbeat(writerA, 88, 98);
  assert.equal(balance(), 680);
  assert.equal(count("slice_allocations"), 3);
  assert.equal(count("slice_allocations", "charge_fen = -120"), 1);
});

await fixture("settlement:cross-week-failure-retries-without-old-credit-or-lost-first-drop", async ({
  db, writerA, writerB, use, balance, count, heartbeat, tick,
}) => {
  await use("old-gem");
  await heartbeat(writerA, 88, 100);
  await use("old-third", true);
  tick(5 * 86400_000 + 15 * 60_000);
  await use("new-third", true);
  const reset = "2026-12-13T15:00:00Z";
  db.exec("CREATE TEMP TRIGGER reject_debit BEFORE UPDATE OF balance_fen ON members BEGIN SELECT RAISE(ABORT, 'mock reset failure'); END");
  await assert.rejects(heartbeat(writerA, 88, 98, reset), /mock reset failure/);
  assert.equal(balance(), 800);
  assert.equal(count("pool_snapshots", "pool_key = '3p' AND remaining_pct = 98"), 0);
  assert.equal(count("usage_reports", "settled_snapshot_id IS NULL"), 2);
  assert.equal(count("alerts", "kind = 'quota_reset'"), 0);
  db.exec("DROP TRIGGER reject_debit");
  await heartbeat(writerB, 88, 98, reset);
  await heartbeat(writerA, 88, 98, reset);
  assert.equal(balance(), 560);
  assert.equal(count("usage_reports", "pool_key = '3p' AND settled_snapshot_id < 0"), 1);
  assert.equal(count("usage_reports", "pool_key = '3p' AND settled_snapshot_id > 0"), 1);
  assert.equal(count("slice_allocations", "pool_key = '3p' AND charge_fen = 240"), 1);
  assert.equal(count("alerts", "kind = 'quota_reset'"), 1);
});

await fixture("settlement:five-members-batched-alerts-and-separate-credits", async ({
  store, member, writerA, writerB, tick, count, heartbeat,
}) => {
  await store.updateSettings({ member_weekly_cap_pct: 1 });
  await store.updateMember(member.id, { lowBalanceFen: 900 });
  const members = [member];
  for (let i = 0; i < 4; i++) {
    members.push(await store.createMember({
      name: "成员 " + i, initialBalanceFen: 1000, lowBalanceFen: 900, boundAccountHash: String(i + 4).repeat(20),
    }));
  }
  const now = tick();
  for (const m of members) {
    await store.confirmMemberRules(m.member_token);
    const r = await store.ingestHeartbeat(m.member_token, {
      clientVersion: "1.10.0", accountTier: "ultra", collectionStatus: "active", accountHash: m.bound_account_hash,
      usageEvents: ["claude-opus-5-5-high", "gemini-4-neon-xhigh"].map(modelName => ({
        id: modelName, modelName, uncachedInputTokens: 500000, outputTokens: 100000, timestampMs: now - 1000,
      })),
    });
    assert.equal(r.acceptedEvents, 2);
  }
  const calls = [];
  const batch = writerA.db.batch.bind(writerA.db);
  writerA.db.batch = async stmts => {
    const alerts = stmts.filter(stmt => stmt.sql.includes("INSERT INTO alerts"));
    if (alerts.length) calls.push(alerts.length);
    return batch(stmts);
  };
  const first = await heartbeat(writerA, 80, 90);
  assert.equal(first.newAlertsCount, 15);
  await heartbeat(writerB, 80, 90);
  assert.equal(count("alerts", "kind = 'member_cap_reached'"), 10);
  assert.equal(count("alerts", "kind = 'low_balance'"), 5);
  assert.equal(count("members", "role = 'member' AND balance_fen = 680"), 5);
  assert.deepEqual(calls, [10, 5]);
});
