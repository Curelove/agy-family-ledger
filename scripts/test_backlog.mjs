// 真实采集器连接临时回环服务，账本仅存在于内存。模拟组长离线积压后的首笔分摊。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { LedgerStore, wrapNodeSqliteAdapter } from "../shared/ledger-store.mjs";
import { computeAccountFingerprint, MemberLedgerCollector } from "../member-plugin/sidecars/ledger/collector.mjs";

const schema = fs.readFileSync(new URL("../shared/schema.sql", import.meta.url), "utf8");

function event(id, input) {
  return {
    id, poolKey: "gemini", modelName: "gemini-4-neon-xhigh", requestCount: 1,
    uncachedInputTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
    timestampMs: Date.now(),
  };
}

for (const count of [180, 400]) {
  test("组长积压 " + count + " 条时仅在最后一批结算，同量成员各分摊 2%", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-backlog-"));
    const db = new DatabaseSync(":memory:");
    const store = new LedgerStore(wrapNodeSqliteAdapter(db));
    const batches = [];
    const server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        batches.push([body.usageEvents.length, body.quotaSnapshots.length]);
        const result = await store.ingestHeartbeat(req.headers["x-member-token"], body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: error.message }));
      }
    });
    t.after(async () => {
      if (server.listening) await new Promise(resolve => server.close(resolve));
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    await store.ensureSchema(schema);
    await store.updateSettings({ ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100 });
    const owner = (await store.getAdminDashboard()).members.find(m => m.role === "owner");
    const guest = await store.createMember({ name: "临时成员", initialBalanceFen: 1000 });
    const balance = () => db.prepare("SELECT balance_fen FROM members WHERE id = ?").get(guest.id).balance_fen;
    const ownerHash = computeAccountFingerprint("owner@example.invalid");
    const resetAt = new Date(Date.now() + 3 * 86400_000).toISOString();
    let remainingPct = 90;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const collector = new MemberLedgerCollector({
      configPath: path.join(root, "config.json"),
      defaultConfigPath: path.join(root, "default.json"),
      statePath: path.join(root, "state.json"),
      transcriptRoots: [root], env: { ANTIGRAVITY_SIDECAR_WEB_PORT: "1" },
      fetchUserStatusImpl: async () => ({
        ok: true, loggedIn: true, accountHash: ownerHash, accountTier: "ultra",
      }),
      fetchQuotaSnapshotsImpl: async () => ({
        ok: true,
        snapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct, resetAt, capturedAtMs: Date.now() }],
      }),
    });
    collector.addOrUpdateProfile({
      serverUrl: "http://127.0.0.1:" + server.address().port,
      memberToken: owner.memberToken, joinStageHint: "active", boundAccountHash: ownerHash,
    });
    assert.equal((await collector.syncOnce()).ok, true);
    assert.deepEqual(batches, [[0, 1]]);
    batches.length = 0;
    // 两人同模型、同总量。组长免扣，成员分摊 4% 的一半，余额应为 8 元。
    const input = 1_800_000;
    await store.ingestHeartbeat(guest.member_token, {
      accountHash: computeAccountFingerprint("guest@example.invalid"), accountTier: "ultra",
      usageEvents: [event("guest", input)],
    });
    collector.state.pendingEvents = Array.from({ length: count }, (_, i) => event("owner:" + i, input / count));
    remainingPct = 86;
    assert.equal((await collector.syncOnce()).ok, true);
    if (count > 320) {
      assert.deepEqual(batches, [[80, 0], [80, 0], [80, 0], [80, 0]]);
      assert.equal(collector.state.pendingEvents.length, count - 320);
      assert.equal(balance(), 1000, "队列未清空时不能按部分记录结算");
      assert.equal((await collector.syncOnce()).ok, true);
    }
    assert.equal(collector.state.pendingEvents.length, 0);
    assert.deepEqual(batches, count === 180
      ? [[80, 0], [80, 0], [20, 1]]
      : [[80, 0], [80, 0], [80, 0], [80, 0], [80, 1]]);
    const usage = db.prepare("SELECT COUNT(*) n, SUM(settled_snapshot_id IS NULL) pending FROM usage_reports").get();
    assert.equal(usage.n, count + 1);
    assert.equal(usage.pending, 0);
    assert.equal(balance(), 800);
    assert.equal((await collector.syncOnce()).ok, true);
    assert.equal(balance(), 800, "重复同步相同水位不得重复扣款");
  });
}
