// 独立插件副本、内存 SQLite 与本地回环。绝不打开现有成员的配置或任何真实账本。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CLIENT_VERSION, collectPluginIntegrity, MemberLedgerCollector } from "../member-plugin/sidecars/ledger/collector.mjs";
import { PROGRAM_DIGESTS } from "../shared/plugin-digests.mjs";
import { checkPluginIntegrity } from "../shared/plugin-integrity.mjs";
import { LedgerStore, wrapNodeSqliteAdapter } from "../shared/ledger-store.mjs";

const expected = PROGRAM_DIGESTS[CLIENT_VERSION];
const stamp = "2026-12-01T10:10:10.000Z";
const changed = { ...expected, "panel.html": "0".repeat(64) };

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-integrity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("发布源码与基准一致，换行符、安装器的 node 路径及用户配置不影响自检", t => {
  assert.deepEqual(collectPluginIntegrity(), expected, "程序源码变更后须重新核对并生成清单");
  const root = scratch(t);
  const sub = path.join(root, "sidecars", "ledger");
  fs.mkdirSync(sub, { recursive: true });
  for (const name of Object.keys(expected)) {
    const rel = name === "plugin.json" ? name : "sidecars/ledger/" + name;
    let source = fs.readFileSync(new URL("../member-plugin/" + rel, import.meta.url), "utf8");
    if (name === "sidecar.json") {
      source = JSON.stringify({ ...JSON.parse(source), command: "/usr/local/bin/node" });
    }
    fs.writeFileSync(path.join(root, rel), source.replace(/\r?\n/g, "\r\n"));
  }
  fs.writeFileSync(path.join(sub, "config.json"), "PRIVATE_TEST_CONFIGURATION");
  assert.deepEqual(collectPluginIntegrity(root), expected);
  const file = path.join(sub, "panel.html");
  fs.appendFileSync(file, "\n<!-- TEST -->");
  const report = collectPluginIntegrity(root);
  const mismatch = checkPluginIntegrity(CLIENT_VERSION, report, stamp);
  assert.equal(mismatch.status, "mismatch");
  assert.deepEqual(mismatch.files, ["panel.html"]);
  fs.renameSync(file, file + ".saved");
  const unreadable = checkPluginIntegrity(CLIENT_VERSION, collectPluginIntegrity(root), stamp);
  assert.equal(unreadable.status, "unreadable");
  assert.deepEqual(unreadable.files, ["panel.html"]);
  assert.equal(checkPluginIntegrity(CLIENT_VERSION, null, stamp).status, "missing");
  assert.equal(checkPluginIntegrity("1.10.1", null, stamp).status, "unverified");
  assert.equal(checkPluginIntegrity("not-a-version", changed, stamp).status, "unverified");
});

test("实际采集器对正常和暂停心跳均只发送程序摘要，不含本地路径或配置", async t => {
  const root = scratch(t);
  const reports = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url === "/api/member/heartbeat") reports.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const accountHash = "a".repeat(20);
  const collector = new MemberLedgerCollector({
    configPath: path.join(root, "config.json"), defaultConfigPath: path.join(root, "default.json"),
    statePath: path.join(root, "state.json"), transcriptRoots: [root],
    env: { ANTIGRAVITY_SIDECAR_WEB_PORT: "1" },
    fetchUserStatusImpl: async () => ({ ok: true, loggedIn: true, accountHash, accountTier: "ultra" }),
    fetchQuotaSnapshotsImpl: async () => ({ ok: true, snapshots: [] }),
  });
  collector.addOrUpdateProfile({
    serverUrl: "http://127.0.0.1:" + server.address().port,
    memberToken: "isolated-test-member", joinStageHint: "active", boundAccountHash: accountHash,
  });
  await collector.syncOnce();
  collector.setManualPaused(true);
  await collector.syncOnce();
  assert.equal(reports.length, 2);
  assert.equal(reports[0].collectionStatus, "active");
  assert.notEqual(reports[1].collectionStatus, "active");
  for (const entry of reports) {
    assert.deepEqual(entry.pluginIntegrity, expected);
    assert.equal(entry.clientVersion, CLIENT_VERSION);
    assert.doesNotMatch(JSON.stringify(entry.pluginIntegrity), /config|isolated-test|ledger-integrity-/);
  }
});

test("多台设备并发不覆盖异常，警报去重、可复核，旧版与离线不误判，余额和权限保持不变", async t => {
  let now = Date.parse(stamp);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new LedgerStore(wrapNodeSqliteAdapter(db), { nowFn: () => now });
  await store.ensureSchema(fs.readFileSync(new URL("../shared/schema.sql", import.meta.url), "utf8"));
  const owner = (await store.getAdminDashboard()).members.find(m => m.role === "owner");
  const guest = await store.createMember({ name: "临时成员", initialBalanceFen: 800 });
  const peer = await store.createMember({ name: "旁观成员" });
  const heartbeat = (deviceId, pluginIntegrity, clientVersion = CLIENT_VERSION) =>
    store.ingestHeartbeat(guest.member_token, {
      clientVersion, deviceId, pluginIntegrity, accountTier: "ultra", accountHash: "b".repeat(20),
    });
  const latest = async () => (await store.getAdminDashboard()).members.find(m => m.id === guest.id);
  const alerts = () => db.prepare("SELECT * FROM alerts WHERE kind = 'plugin_integrity'").all();
  await heartbeat("desktop", undefined, "1.10.1");
  assert.equal((await latest()).integrity.status, "unverified");
  assert.equal(alerts().length, 0);
  now += 1000;
  await Promise.all([heartbeat("desktop", changed), heartbeat("laptop", expected)]);
  const both = await latest();
  assert.equal(both.onlineDeviceCount, 2);
  assert.equal(both.integrity.status, "mismatch");
  assert.equal(both.devices.find(d => d.deviceId === "laptop").integrity.status, "ok");
  assert.equal(both.devices.find(d => d.deviceId === "desktop").integrity.status, "mismatch");
  await Promise.all([heartbeat("desktop", changed), heartbeat("desktop", changed)]);
  assert.equal(alerts().length, 1);
  assert.equal(alerts()[0].severity, "critical");
  assert.match(alerts()[0].detail, /panel\.html/);
  const view = await store.getMemberSelfView(owner.id);
  assert.equal(view.inspectableMembers.find(m => m.id === guest.id).integrity.status, "mismatch");
  assert.ok(view.ownerAlerts.some(a => a.kind === "plugin_integrity"));
  assert.doesNotMatch(JSON.stringify(await store.getMemberSelfView(peer.id)), /plugin_integrity|panel\.html/);
  await store.acknowledgeAlert(alerts()[0].id, guest.group_id);
  now += 1000;
  await heartbeat("desktop", expected);
  assert.equal((await latest()).integrity.status, "ok");
  assert.equal(alerts()[0].acknowledged, 1);
  now += 86400000;
  const offline = await latest();
  assert.equal(offline.online, false);
  assert.equal(offline.integrity.status, "ok");
  assert.equal(alerts().length, 1);
  await heartbeat("desktop", { status: "ok", unrelated: "PRIVATE_TEST_CONFIGURATION" });
  assert.equal((await latest()).integrity.status, "missing");
  await heartbeat("desktop", { ...expected, "main.mjs": "unreadable" });
  const last = await latest();
  assert.equal(last.integrity.status, "unreadable");
  assert.equal(last.status, "active");
  assert.equal(last.balanceFen, 800);
  assert.equal(alerts().length, 3);
  const data = db.prepare("SELECT devices_json FROM members WHERE id = ?").get(guest.id);
  assert.doesNotMatch(data.devices_json, /PRIVATE_TEST_CONFIGURATION|[a-f0-9]{64}/);
});
