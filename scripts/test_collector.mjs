// 只使用合成输入、空白临时目录和当前测试进程监听的回环地址。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeAccountFingerprint, extractNumericUsageFromLine, MemberLedgerCollector,
  scanIncrementalTranscriptUsage, fastForwardTranscriptOffsets, parseQuotaSummaryResponse,
} from "../member-plugin/sidecars/ledger/collector.mjs";

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-collector-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function syntheticLog(base) {
  const dir = path.join(base, "session", ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "transcript.jsonl");
}

test("日志分片只解码元数据，不将正文传给字符串解码器或 JSON.parse", (t) => {
  const root = tempRoot(t);
  const log = syntheticLog(root);
  const now = Date.now();
  const marker = "PRIVATE_SENTINEL";
  const record = {
    created_at: new Date(now).toISOString(),
    content: marker + "汉".repeat(26000) + ' \\ "usage": {"input_tokens":9090}',
    thinking: [{ created_at: "2001-01-01", status: "DONE", input_tokens: 9090, s: marker }],
    tool_calls: [{ payload: { usage: { model: marker, input_tokens: 9090 } } }],
    type: "PLANNER_RESPONSE", status: "CANCELED",
    usage: { model: "Gemini Helium", input_tokens: "41", thinking_tokens: 3, output_tokens: 9, step_index: 0 },
  };
  fs.writeFileSync(log, JSON.stringify(record) + "\r\n");
  const decode = Buffer.prototype.toString;
  const parse = JSON.parse;
  let exposed = false;
  let events;
  try {
    Buffer.prototype.toString = function (...args) {
      const result = decode.apply(this, args);
      if (result.includes(marker)) exposed = true;
      return result;
    };
    JSON.parse = (value, ...args) => {
      if (typeof value === "string" && value.includes(marker)) exposed = true;
      return parse(value, ...args);
    };
    events = scanIncrementalTranscriptUsage({ installedAtMs: now }, [root], { nowMs: now });
  } finally {
    Buffer.prototype.toString = decode;
    JSON.parse = parse;
  }
  assert.equal(exposed, false);
  assert.equal(events.length, 1);
  assert.equal(events[0].uncachedInputTokens, 41);
  assert.equal(events[0].outputTokens, 12);
  assert.equal(events[0].modelName, "Gemini Helium");
  assert.match(events[0].id, /:s0:/);
  assert.equal(extractNumericUsageFromLine(JSON.stringify({ ...record, usage: null })), null);
  assert.equal(extractNumericUsageFromLine(JSON.stringify({ ...record, model: "test@example.invalid" })).modelName, "");
  assert.equal(extractNumericUsageFromLine(JSON.stringify(record).slice(0, -1)), null);
});

test("跨块转义和未完成的日志行在换行后只计一次", (t) => {
  const root = tempRoot(t);
  const log = syntheticLog(root);
  const now = Date.now();
  const state = { installedAtMs: now, fileOffsets: { [log.toLowerCase()]: 0 } };
  const prefix = '{"content":"';
  const line = prefix + "x".repeat(16383 - prefix.length) +
    '\\"input_tokens\\":123","type":"PLANNER_RESPONSE","status":"CANCELLED","input_tokens":2}';
  fs.writeFileSync(log, line);
  assert.equal(scanIncrementalTranscriptUsage(state, [root]).length, 0);
  fs.appendFileSync(log, "\n");
  assert.deepEqual(scanIncrementalTranscriptUsage(state, [root]).map((e) => e.uncachedInputTokens), [2]);
  assert.equal(scanIncrementalTranscriptUsage(state, [root]).length, 0);
});

test("超过单轮扫描上限的巨型行，不能把跨轮余段当作新记录", (t) => {
  const root = tempRoot(t);
  const log = syntheticLog(root);
  const state = { installedAtMs: Date.now(), fileOffsets: { [log.toLowerCase()]: 0 } };
  const frame = (n) => JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", input_tokens: n }) + "\n";
  fs.writeFileSync(log, " ".repeat(8 * 1024 * 1024) + frame(111) + frame(222));
  assert.equal(scanIncrementalTranscriptUsage(state, [root]).length, 0);
  assert.deepEqual(scanIncrementalTranscriptUsage(state, [root]).map((e) => e.uncachedInputTokens), [222]);
  assert.deepEqual(state.skippingLargeLine, {});
});

const a = computeAccountFingerprint("alpha@example.invalid");
const b = computeAccountFingerprint("bravo@example.invalid");
async function fixture(t, pending = true) {
  const root = tempRoot(t);
  const log = syntheticLog(root);
  fs.writeFileSync(log, "");
  const state = {
    accountHash: a, accountTier: pending ? "free" : "ultra",
    joinStage: pending ? "pending_join" : "active",
    bound: a, calls: [], snapshots: [], unavailable: false,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    state.calls.push(body);
    if (body.rebindAccount && !state.conflict) state.bound = body.accountHash;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true, accountConflict: state.conflict,
      member: {
        name: "test", role: "member", joinStage: state.joinStage,
        accountLock: { isolationMode: "per_member_lock", boundAccountHash: state.bound },
        pricing: { ledgerMode: "board_only", ruleVersion: 1, effectivePlanTier: "ultra" },
      },
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const col = new MemberLedgerCollector({
    configPath: path.join(root, "config.json"),
    defaultConfigPath: path.join(root, "default.json"),
    statePath: path.join(root, "state.json"),
    transcriptRoots: [root], env: { ANTIGRAVITY_SIDECAR_WEB_PORT: "1" },
    fetchUserStatusImpl: async () => state.unavailable ? { ok: false, reason: "temporary" } : ({
      ok: true, loggedIn: true, accountHash: state.accountHash, accountTier: state.accountTier,
    }),
    fetchQuotaSnapshotsImpl: async () => {
      state.duringQuota?.();
      return { ok: true, snapshots: state.snapshots };
    },
  });
  const profile = col.addOrUpdateProfile({
    serverUrl: "http://127.0.0.1:" + server.address().port,
    memberToken: "local-fixture", joinStageHint: state.joinStage, boundAccountHash: a,
  });
  return { state, col, log, profile };
}

const weekly = () => ({
  poolKey: "gemini", windowKey: "weekly", remainingPct: 73,
  resetAt: new Date(Date.now() + 86400000).toISOString(),
});

test("待入组换绑必须获云端确认，新号不复用前一次探针", async (t) => {
  const { col, state, profile } = await fixture(t);
  state.snapshots = [weekly()];
  assert.equal((await col.syncOnce()).ok, true);
  assert.ok(state.calls[0].joinProbe.geminiWeeklyResetAt);
  state.accountHash = b;
  state.snapshots = [];
  await col.rebindToCurrentAccount();
  assert.equal((await col.syncOnce()).ok, true);
  assert.equal(state.calls[1].rebindAccount, true);
  assert.equal(state.calls[1].accountHash, b);
  assert.equal(state.calls[1].joinProbe.geminiWeeklyResetAt, "");
  assert.equal(state.calls[1].joinProbe.geminiWeeklyPct, null);
  assert.equal(col.state.profileStates[profile.profileId].pendingRebindFlag, false);
  assert.equal(col.config.profiles[0].boundAccountHash, b);
  await col.syncOnce();
  assert.equal(state.calls[2].rebindAccount, undefined);
  assert.equal(col.getPublicState().accountGuard.collectionState, "PENDING_JOIN");
});

test("待入组换绑冲突要保留原绑定并展示冲突", async (t) => {
  const { col, state } = await fixture(t);
  await col.syncOnce();
  state.accountHash = b;
  state.conflict = { kind: "same_group_rebind_conflict", message: "已绑定其他成员" };
  await col.rebindToCurrentAccount();
  await col.syncOnce();
  assert.equal(col.config.profiles[0].boundAccountHash, a);
  assert.equal(col.getPublicState().accountGuard.accountConflict.kind, state.conflict.kind);
  assert.equal(col.getPublicState().accountGuard.collectionState, "PAUSED_ACCOUNT_MISMATCH");
});

test("待入组探测时切号，正式采集时同号降档，均不得发出旧身份心跳", async (t) => {
  for (const pending of [true, false]) {
    const { col, state } = await fixture(t, pending);
    state.snapshots = [weekly()];
    state.duringQuota = () => {
      if (pending) state.accountHash = b;
      else state.accountTier = "free";
    };
    assert.equal((await col.syncOnce()).ok, false);
    assert.equal(state.calls.length, 0);
    assert.notEqual(col.getPublicState().accountGuard.collectionState, "ACTIVE_MATCH");
  }
});

test("降档期间只保留此前的付费记录，恢复后按白名单重发", async (t) => {
  const { col, state, log } = await fixture(t, false);
  await col.syncOnce();
  const append = (step) => fs.appendFileSync(log, JSON.stringify({
    type: "PLANNER_RESPONSE", status: "DONE", step_index: step, input_tokens: 42,
    model: "Gemini Helium", created_at: new Date().toISOString(),
  }) + "\n");
  append(1);
  await col.tickAccountGuard();
  assert.equal(col.state.pendingEvents.length, 1);
  Object.assign(col.state.pendingEvents[0], { modelName: "test@example.invalid", obsolete: "PRIVATE_SENTINEL" });
  col.state.pendingEvents.push({ ...col.state.pendingEvents[0], id: "unconfirmed", _paidAccount: false });
  state.accountTier = "free";
  append(2);
  await col.syncOnce();
  assert.equal(state.calls.at(-1).collectionStatus, "paused_tier_degraded");
  assert.equal(state.calls.at(-1).usageEvents.length, 0);
  state.accountTier = "ultra";
  append(3);
  await col.syncOnce();
  assert.equal(state.calls.at(-1).usageEvents.length, 1);
  assert.match(state.calls.at(-1).usageEvents[0].id, /:s1:/);
  assert.doesNotMatch(JSON.stringify(state.calls), /@|PRIVATE_SENTINEL|_scopeKey|_profileId/);
  assert.equal(col.state.pendingEvents.length, 0);
});

test("临时身份不明或暂停时切号，不得把另一账号的指纹或档位发给旧组", async (t) => {
  const { col, state } = await fixture(t, false);
  await col.syncOnce();
  state.unavailable = true;
  await col.syncOnce();
  assert.equal(state.calls.at(-1).collectionStatus, "paused_identity_unavailable");
  state.unavailable = false;
  col.setManualPaused(true);
  state.accountHash = b;
  await col.syncOnce();
  assert.equal(state.calls.at(-1).accountHash, "");
  assert.equal(state.calls.at(-1).accountTier, "");
});

test("空额度不等于耗尽，正常的数字 0 与字符串 0 仍可见", () => {
  const quota = (...values) => parseQuotaSummaryResponse({
    buckets: values.map(remainingFraction => ({ bucketId: "gemini-weekly", remainingFraction })),
  }).snapshots;
  assert.deepEqual(quota(null, undefined, "", "  ", false, [], {}, "0x0"), []);
  assert.equal(quota(null, "0.835")[0].remainingPct, 83.5);
  for (const zero of [0, "0", "0.000"]) assert.equal(quota(zero)[0].remainingPct, 0);
});

test("切号或暂停时的行中快进点、滞后写入的旧记录不得冒充新用量", (t) => {
  const root = tempRoot(t);
  const log = syntheticLog(root);
  const now = Date.now();
  const state = { installedAtMs: now, isolatedAtMs: now };
  const line = (n, stamp = now) => JSON.stringify({
    type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(stamp).toISOString(), input_tokens: n,
  }) + "\n";
  fs.writeFileSync(log, '{"ignored":');
  fastForwardTranscriptOffsets(state, [root]);
  fs.appendFileSync(log, line(111) + line(222, now - 1) + line(333));
  assert.deepEqual(scanIncrementalTranscriptUsage(state, [root]).map(e => e.uncachedInputTokens), [333]);
  fs.truncateSync(log);
  assert.equal(scanIncrementalTranscriptUsage(state, [root]).length, 0);
  assert.equal(state.fileOffsets[log.toLowerCase()], 0);
  fs.appendFileSync(log, line(444));
  assert.deepEqual(scanIncrementalTranscriptUsage(state, [root]).map(e => e.uncachedInputTokens), [444]);
});

test("身份短时不可用期间不追收，恢复时只发送此前确认的队列", async (t) => {
  const { col, state, log } = await fixture(t, false);
  await col.syncOnce();
  const append = step => fs.appendFileSync(log, JSON.stringify({
    type: "PLANNER_RESPONSE", status: "DONE", step_index: step, input_tokens: 16,
    created_at: new Date().toISOString(),
  }) + "\n");
  append(1);
  await col.tickAccountGuard();
  state.unavailable = true;
  append(2);
  await col.syncOnce();
  assert.equal(col.getPublicState().accountGuard.collectionState, "PAUSED_IDENTITY_UNAVAILABLE");
  append(3);
  state.unavailable = false;
  await col.syncOnce();
  assert.equal(state.calls.at(-1).usageEvents.length, 1);
  assert.match(state.calls.at(-1).usageEvents[0].id, /:s1:/);
  append(4);
  await col.syncOnce();
  assert.match(state.calls.at(-1).usageEvents[0].id, /:s4:/);
});

test("更换绑定码时当前组已变更或目标组已存在，不改动任一绑定、队列或代理设置", async (t) => {
  const { col, profile } = await fixture(t);
  const other = col.addOrUpdateProfile({
    serverUrl: profile.serverUrl, memberToken: "other-fixture", boundAccountHash: b,
  });
  col.state.pendingEvents.push({ id: "queued", _profileId: other.profileId });
  const before = JSON.stringify([col.config, col.state]);
  const change = {
    serverUrl: profile.serverUrl, memberToken: profile.memberToken, proxyUrl: "http://127.0.0.1:3128",
  };
  for (const expectedProfileId of ["", profile.profileId]) {
    assert.throws(() => col.saveConfig({ ...change, expectedProfileId }), /已切换/);
  }
  assert.throws(() => col.saveConfig({ ...change, expectedProfileId: other.profileId }), /已连接/);
  assert.throws(() => col.setManualPaused(true, "unknown"), /已变更/);
  assert.equal(JSON.stringify([col.config, col.state]), before);
  col.saveConfig({ expectedProfileId: other.profileId, label: "测试更名" });
  assert.equal(col.config.profiles[1].label, "测试更名");
});
