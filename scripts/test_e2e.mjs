/**
 * Antigravity 家庭组共享额度看板 · 全链路自动化端到端与红队安全回归验证 (v1.10.0)
 * 覆盖全链路采集、计费、安全红线、v1.9.0 模板/联动分段/纯zlib更新，以及 v1.10.0 组长小号、Free/Plus 降档防污染与 Antigravity v2.43+ 兼容回归测试（合计 70 组）。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  computeRuleNoteHash as engineNoteHash,
  computeAccountFingerprint as engineAccountHash,
  classifyModelPool as engineClassifyPool,
  isExplicit3pModel as engineIsExplicit3p,
  formatPricingRuleSummary,
  getModelMultiplier,
  evaluateQuotaDelta,
  resolveEffectiveMemberStatus,
  computeLinked3pTargetCharge,
  sanitizeTemplateRules,
  evaluateUsageRulesStatus,
} from "../shared/billing-engine.mjs";
import { LedgerStore, HttpError, wrapNodeSqliteAdapter } from "../shared/ledger-store.mjs";
import workerHandler from "../worker/index.mjs";
import {
  extractNumericUsageFromLine,
  scanIncrementalTranscriptUsage,
  getDefaultTranscriptRoots,
  parseQuotaSummaryResponse,
  fetchLocalUserStatus,
  parseInviteCode,
  buildInviteCode,
  formatAgreedRuleSummary,
  redactProxyUrl,
  evaluateRuleMismatch,
  computeRuleNoteHash as collectorNoteHash,
  computeAccountFingerprint as collectorAccountHash,
  maskEmailForLocalDisplay,
  classifyModelPool as collectorClassifyPool,
  isExplicit3pModel as collectorIsExplicit3p,
  SidecarLease,
  COLLECTION_STATES,
  deriveProfileId,
  MemberLedgerCollector,
} from "../member-plugin/sidecars/ledger/collector.mjs";
import {
  compareSemver,
  parseReleasesAtom,
  computeUpdateNotificationState,
  sanitizeGithubUpdateUrl,
  httpsGetBuffer,
  extractZipArchivePure,
  parseSha256Sums,
  ALLOWED_PLUGIN_FILES,
  UpdateService,
} from "../member-plugin/sidecars/ledger/update-service.mjs";
import {
  validateOutDir,
  copyCleanPlugin,
  buildReleasePackage,
} from "./package_release.mjs";
import http from "node:http";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SCHEMA_SQL = fs.readFileSync(path.join(PROJECT_ROOT, "shared", "schema.sql"), "utf8");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS  ${name}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-family-ledger-test-"));

try {
  // 1. 真实 Antigravity input_tokens 语义（与 cache_read_tokens 互斥，不扣成 0）+ 中断步骤统计 + 无正文泄露
  await test("collector:native-input-tokens-and-cancelled-step-no-content-leak", async () => {
    const fakeLine = JSON.stringify({
      step_index: 6,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-4-carbon-high",
      created_at: "2026-11-26T09:00:00Z",
      input_tokens: 37589,
      cache_read_tokens: 88296,
      cache_write_tokens: 0,
      output_tokens: 2100,
      content: 'TOP_SECRET_PASSWORD_DO_NOT_READ "input_tokens": 99999999',
      thinking: "SECRET_THOUGHT",
    });
    const ev = extractNumericUsageFromLine(fakeLine, "abcdef123456-7890");
    assert.ok(ev);
    assert.equal(ev.poolKey, "gemini");
    assert.equal(ev.uncachedInputTokens, 37589, "原生 input_tokens 本身即为未缓存新增输入，绝不能减去 cache_read_tokens 归零");
    assert.equal(ev.cacheReadTokens, 88296);
    assert.equal(ev.outputTokens, 2100);
    assert.ok(!JSON.stringify(ev).includes("TOP_SECRET"), "不得包含任何正文文本");
    assert.ok(!ev.id.includes("abcdef123456"), "会话 ID 必须经过短哈希脱敏");

    const cancelledLine = JSON.stringify({
      step_index: 7,
      type: "PLANNER_RESPONSE",
      status: "CANCELLED",
      model: "claude-opus-5-5-high",
      created_at: "2026-11-26T09:02:00Z",
      input_tokens: 12000,
      output_tokens: 800,
    });
    const evCancel = extractNumericUsageFromLine(cancelledLine, "abcdef123456-7890");
    assert.ok(evCancel && evCancel.poolKey === "3p" && evCancel.outputTokens === 800, "产生真实消耗的 CANCELLED 步骤也应计入");
  });

  // 2. 安装前旧对话跳过历史 + 安装后新建对话/子代理从 offset=0 完整采集首轮 + 单行超 4MB 自动跳过不死锁
  await test("collector:historical-anchor-new-conv-first-turn-and-oversized-line-skip", async () => {
    const root = path.join(tmpDir, "fake_root");
    const tInstall = Date.parse("2026-11-26T09:00:00Z");

    // 历史老对话（安装前）
    const oldDir = path.join(root, "11111111-old-conv", ".system_generated", "logs");
    fs.mkdirSync(oldDir, { recursive: true });
    const oldLog = path.join(oldDir, "transcript.jsonl");
    fs.writeFileSync(
      oldLog,
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        created_at: "2026-11-26T08:00:00Z",
        input_tokens: 10000,
        output_tokens: 500,
      }) + "\n",
      "utf8"
    );

    const state = { installedAtMs: tInstall, fileOffsets: {} };
    const first = scanIncrementalTranscriptUsage(state, [root], { nowMs: tInstall + 10_000 });
    assert.equal(first.length, 0, "安装前已存在的旧对话应锚定末尾，不翻旧账");

    // 安装后新开的对话（首轮立即落盘）
    const newDir = path.join(root, "22222222-new-conv", ".system_generated", "logs");
    fs.mkdirSync(newDir, { recursive: true });
    const newLog = path.join(newDir, "transcript.jsonl");
    fs.writeFileSync(
      newLog,
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "claude-opus-5-5-high",
        created_at: "2026-11-26T09:00:30Z",
        input_tokens: 20000,
        output_tokens: 1500,
      }) + "\n",
      "utf8"
    );
    const second = scanIncrementalTranscriptUsage(state, [root], { nowMs: tInstall + 60_000 });
    assert.equal(second.length, 1, "安装后新建的对话首轮步骤必须完整采集，绝不吞单");
    assert.equal(second[0].poolKey, "3p");
    assert.equal(second[0].uncachedInputTokens, 20000);

    // 追加一行 >4.2MB 的巨型行 + 一行正常记录 -> 巨型行被安全跳过且后续正常行可继续采集
    const giantLine = `{"step_index":2,"type":"GENERIC","content":"${"A".repeat(4_300_000)}"}\n`;
    const afterGiant =
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        created_at: "2026-11-26T09:02:00Z",
        input_tokens: 8000,
        output_tokens: 600,
      }) + "\n";
    fs.appendFileSync(newLog, giantLine + afterGiant, "utf8");
    const third = scanIncrementalTranscriptUsage(state, [root], { nowMs: tInstall + 120_000 });
    assert.equal(third.length, 1, "遇到 >4MB 单行不得死锁，后续正常步骤应被成功采集");
    assert.equal(third[0].uncachedInputTokens, 8000);
  });

  // 3. 官方配额摘要解析
  await test("collector:parse-official-quota-summary-groups-and-buckets", async () => {
    const parsed = parseQuotaSummaryResponse({
      groups: [
        {
          displayName: "Gemini",
          buckets: [
            { bucketId: "gemini-5h", remainingFraction: 0.885, resetTime: "2026-11-26T14:00:00Z" },
            { bucketId: "gemini-weekly", remainingFraction: 0.74, resetTime: "2026-12-01T00:00:00Z" },
          ],
        },
        {
          displayName: "Claude 3P",
          buckets: [{ bucketId: "3p-weekly", remainingFraction: 0.91, resetTime: "2026-12-01T00:00:00Z" }],
        },
      ],
    });
    const snaps = parsed.snapshots;
    assert.equal(parsed.hasSeparateArgonPool, false);
    assert.equal(snaps.length, 3);
    assert.equal(snaps.find((x) => x.poolKey === "gemini" && x.windowKey === "weekly").remainingPct, 74);
    assert.equal(snaps.find((x) => x.poolKey === "3p" && x.windowKey === "weekly").remainingPct, 91);
  });

  // 4. 绑定码规则锁定解析 + HTTPS / 防私网 SSRF 校验
  await test("invite:terms-locked-code-and-https-ssrf-guard", async () => {
    const built = buildInviteCode({
      serverUrl: "https://agy-family-ledger.example.workers.dev",
      memberToken: "agf_test_sample_token_01",
      ruleVersion: 2,
      ledgerMode: "prepaid",
      geminiFenPerWeeklyPct: 100,
      thirdPartyFenPerWeeklyPct: 180,
    });
    const parsed = parseInviteCode(`请复制这行绑定码：${built} 粘贴进侧边栏`);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.serverUrl, "https://agy-family-ledger.example.workers.dev");
    assert.equal(parsed.memberToken, "agf_test_sample_token_01");
    assert.equal(parsed.agreedRules.ruleVersion, 2);
    assert.equal(parsed.agreedRules.ledgerMode, "prepaid");
    assert.equal(parsed.agreedRules.geminiFenPerWeeklyPct, 100);
    assert.equal(parsed.agreedRules.thirdPartyFenPerWeeklyPct, 180);

    // 兼容旧版短绑定码与本地 loopback 调试
    const legacy = parseInviteCode("https://demo.workers.dev#agf_test_sample_token_02");
    assert.equal(legacy.ok, true);
    assert.equal(legacy.agreedRules, null);
    assert.equal(parseInviteCode("http://127.0.0.1:18945#agf_test_sample_token_03").ok, true);

    // 拦截公网明文 http:// 与内网 LAN SSRF
    assert.equal(parseInviteCode("http://evil.example.com#agf_test_sample_token_04").ok, false, "公网必须强制 https");
    assert.equal(parseInviteCode("http://192.168.1.1:8080#agf_test_sample_token_05").ok, false, "必须拦截私网 IP");
    assert.equal(parseInviteCode("https://10.0.0.5#agf_test_sample_token_06").ok, false, "必须拦截 10.x 私网 IP");
  });

  // 5. 核心引擎测试初始化
  let mockNow = Date.parse("2026-11-26T10:00:00Z");
  const db = new DatabaseSync(":memory:");
  const store = new LedgerStore(wrapNodeSqliteAdapter(db), { nowFn: () => mockNow });
  await store.ensureSchema(SCHEMA_SQL);
  await store.updateSettings({
    ledger_mode: "prepaid",
    gemini_fen_per_weekly_pct: 100,
    third_party_fen_per_weekly_pct: 200,
    blackhole_min_single_drop_pct: 0.5,
    blackhole_warn_missing_pct: 5.0,
    blackhole_critical_missing_pct: 15.0,
  });

  const initDash = await store.getAdminDashboard();
  const owner = initDash.members.find((m) => m.role === "owner");
  assert.ok(owner);

  const alice = await store.createMember({ name: "熟人A", initialBalanceFen: 2000, lowBalanceFen: 200 });
  const bob = await store.createMember({ name: "熟人B", initialBalanceFen: 1000, lowBalanceFen: 200 });
  const resetIso = "2026-12-01T00:00:00Z";

  // 锚定基线 100%
  await store.ingestHeartbeat(owner.memberToken, {
    quotaSnapshots: [
      { poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: resetIso, capturedAtMs: mockNow },
      { poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: resetIso, capturedAtMs: mockNow },
    ],
  });

  // 6. 多人并发加权分摊 + 90 秒心跳绝不重复扣费（复现并验证修复 Carbon High Proof 3）
  await test("billing:90s-heartbeats-never-double-charge-settled-member", async () => {
    mockNow += 80 * 1000; // 10:01:20
    const evA = { id: "c1:s1", modelName: "gemini-4-carbon-high", uncachedInputTokens: 100000, outputTokens: 25000, timestampMs: mockNow - 2000 };
    const rA1 = await store.ingestHeartbeat(alice.member_token, { usageEvents: [evA] });
    const rA2 = await store.ingestHeartbeat(alice.member_token, { usageEvents: [evA] });
    assert.equal(rA1.acceptedEvents, 1);
    assert.equal(rA2.acceptedEvents, 0);

    mockNow += 10 * 1000; // 10:01:30 组长快照 #1: 100% -> 98% (-2%)
    await store.ingestHeartbeat(owner.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 98.0, resetAt: resetIso, capturedAtMs: mockNow }],
    });
    const after1 = (await store.getAdminDashboard()).members.find((m) => m.id === alice.id);
    assert.equal(after1.balanceFen, 1800, "首次扣 2% = ¥2.00，余额 2000 -> 1800");

    // 熟人A 停手离开；接下来同一 5 分钟切片与跨边界 90s 内池子继续连降 3 次各 -2%
    for (const nextPct of [96.0, 94.0, 92.0]) {
      mockNow += 90 * 1000;
      await store.ingestHeartbeat(owner.memberToken, {
        quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: nextPct, resetAt: resetIso, capturedAtMs: mockNow }],
      });
    }
    const after4 = (await store.getAdminDashboard()).members.find((m) => m.id === alice.id);
    assert.equal(after4.balanceFen, 1800, "已结算记录必须打标消耗，后续 90s 快照绝不得对已停手成员重复扣费");
  });

  // 7. 规则/单价变更防暗改：改价后立即写入审计记录 + 未确认成员冻结新价扣费 + 确认后恢复
  await test("trust:price-change-audit-freezes-unconfirmed-member-until-consent", async () => {
    const beforeVer = (await store.getSettings()).rule_version;
    await store.updateSettings({ gemini_fen_per_weekly_pct: 300 }); // 组长把单价从 ¥1 改成 ¥3
    const afterSet = await store.getSettings();
    assert.equal(afterSet.rule_version, beforeVer + 1, "修改单价必须递增 rule_version");

    const viewBeforeConfirm = await store.getMemberSelfView(bob.id, mockNow);
    assert.equal(viewBeforeConfirm.needsRuleConfirm, true, "未确认新单价的成员必须看到待确认标记");
    assert.ok(viewBeforeConfirm.recentRuleChanges.length >= 1, "必须返回公开规则变更记录");
    const mismatch = evaluateRuleMismatch(
      { ruleVersion: beforeVer, ledgerMode: "prepaid", geminiFenPerWeeklyPct: 100, thirdPartyFenPerWeeklyPct: 200 },
      viewBeforeConfirm
    );
    assert.equal(mismatch.mismatch, true, "客户端本地契约比对必须触发显著变价提示");

    // 熟人B 尚未点击确认新规则期间产生消耗 -> 占比照常透明记账，但绝不按新 ¥3 单价静默扣钱
    const bobBal0 = viewBeforeConfirm.balanceFen;
    mockNow += 2 * 60 * 1000;
    await store.ingestHeartbeat(bob.member_token, {
      usageEvents: [{ id: "unconfirmed:s1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 200000, outputTokens: 50000, timestampMs: mockNow - 1000 }],
    });
    await store.ingestHeartbeat(owner.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 90.0, resetAt: resetIso, capturedAtMs: mockNow }],
    });
    const bobMid = (await store.getAdminDashboard()).members.find((m) => m.id === bob.id);
    assert.equal(bobMid.balanceFen, bobBal0, "成员确认新规则前，服务端绝不得按新单价静默扣费");

    // 熟人B 显式点击「确认接受新规则」后，下次消耗才按新单价 ¥3/1% 计费
    const conf = await store.confirmMemberRules(bob.member_token);
    assert.equal(conf.member.needsRuleConfirm, false);

    mockNow += 2 * 60 * 1000;
    await store.ingestHeartbeat(bob.member_token, {
      usageEvents: [{ id: "confirmed:s1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 200000, outputTokens: 50000, timestampMs: mockNow - 1000 }],
    });
    await store.ingestHeartbeat(owner.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 89.0, resetAt: resetIso, capturedAtMs: mockNow }],
    });
    const bobAfter = (await store.getAdminDashboard()).members.find((m) => m.id === bob.id);
    assert.equal(bobAfter.balanceFen, bobBal0 - 300, "确认新规则后应准确按 ¥3/1% 扣 300 分");

    // 恢复单价为 ¥1/1% 并让两人确认以便后续测试
    await store.updateSettings({ gemini_fen_per_weekly_pct: 100 });
    await store.confirmMemberRules(alice.member_token);
    await store.confirmMemberRules(bob.member_token);
  });

  // 8. 防背锅上限 + 90 秒持续慢速偷跑黑洞捕捉（验证修复 Proof 4 & P1-1）
  await test("blackhole:slow-90s-drain-caught-and-tiny-reporter-cannot-be-scapegoated", async () => {
    mockNow += 60 * 1000;
    await store.ingestHeartbeat(owner.memberToken, {});
    await store.ingestHeartbeat(alice.member_token, {});
    await store.ingestHeartbeat(bob.member_token, {});

    // 1) 熟人A 只发了极小一句提问（约 12k 等效单位），但未装插件设备同时烧掉 8.5% 3P 池
    const aliceBalBefore = (await store.getAdminDashboard()).members.find((m) => m.id === alice.id).balanceFen;
    await store.ingestHeartbeat(alice.member_token, {
      usageEvents: [{ id: "tiny3p:s1", modelName: "claude-opus-5-5-high", uncachedInputTokens: 2000, outputTokens: 1000, timestampMs: mockNow - 1000 }],
    });
    mockNow += 90 * 1000;
    await store.ingestHeartbeat(owner.memberToken, {
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 91.5, resetAt: resetIso, capturedAtMs: mockNow }],
    });
    const aliceAfterTiny = (await store.getAdminDashboard()).members.find((m) => m.id === alice.id);
    assert.ok(aliceBalBefore - aliceAfterTiny.balanceFen < 300, "轻度上报者绝不能替未装插件设备扛下 8.5% 全部账单");

    // 2) 全员在线零上报，每 90s 匀速偷跑 2.5% 3P（连续 4 次累计 10% + 此前未解释部分 >= 15%）-> 必须触发黑洞严重提醒！
    let cur3p = 91.5;
    for (let i = 0; i < 4; i++) {
      mockNow += 90 * 1000;
      cur3p -= 2.5;
      await store.ingestHeartbeat(owner.memberToken, {
        quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: cur3p, resetAt: resetIso, capturedAtMs: mockNow }],
      });
    }
    const d = await store.getAdminDashboard();
    assert.ok(
      d.alerts.some((a) => (a.kind === "blackhole_critical" || a.kind === "blackhole_warn") && a.pool_key === "3p"),
      "90 秒心跳下的匀速慢速未统计掉量必须被滚动窗口捕获，不能被单次门槛滤空"
    );
  });

  // 9. 离线跨周重置边界补算 + 本周期 week_bucket 归零隔离（验证修复 Proof 5 & P1-5）
  await test("billing:post-reset-offline-drop-captured-and-week-bucket-isolates-cycles", async () => {
    const nextResetIso = "2026-12-08T00:00:00Z";
    // 组长离线跨越 resetIso (2026-12-01T00:00:00Z)，新周期熟人B先消耗 18%（池子剩 82%）
    mockNow = Date.parse("2026-12-01T02:00:00Z");
    const bobBalBefore = (await store.getAdminDashboard()).members.find((m) => m.id === bob.id).balanceFen;
    await store.ingestHeartbeat(bob.member_token, {
      usageEvents: [
        { id: "newweek:s1", modelName: "gemini-4-carbon-high", uncachedInputTokens: 800000, outputTokens: 200000, timestampMs: mockNow - 5000 },
      ],
    });

    mockNow = Date.parse("2026-12-01T03:00:00Z");
    await store.ingestHeartbeat(owner.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 82.0, resetAt: nextResetIso, capturedAtMs: mockNow }],
    });

    const d = await store.getAdminDashboard();
    const bobNewWeek = d.members.find((m) => m.id === bob.id);
    const aliceNewWeek = d.members.find((m) => m.id === alice.id);
    assert.equal(aliceNewWeek.week.geminiPct, 0, "新周开启后旧周消耗不得混入本周期占比");
    assert.ok(bobNewWeek.week.geminiPct > 0, "跨重置边界的新周期真实消耗必须入账而非归零蒸发");
    assert.ok(bobNewWeek.balanceFen < bobBalBefore, "新周期消耗应正常扣费");
  });

  // 10. 安全边界：成员暂停拦截、防伪造快照、软停用归档保留历史账目、成员可见扣费明细与近 5h 活跃度
  await test("security:paused-blocked-soft-archive-preserves-history-and-member-transparency", async () => {
    // 1) 普通成员无法伪造总池水位
    const spoof = await store.ingestHeartbeat(alice.member_token, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 1.0, resetAt: "2026-12-08T00:00:00Z", capturedAtMs: mockNow }],
    });
    assert.equal(spoof.ignoredQuotaSnapshots, 1);

    // 2) 成员侧边栏可看到自己的分摊扣费明细 + 全组近 5h 活跃占比，且不泄露他人余额/凭证，也不显示「（我自己）」误导文案
    const viewA = await store.getMemberSelfView(alice.id, mockNow);
    assert.ok(Array.isArray(viewA.recentAllocations) && viewA.recentAllocations.length > 0, "成员端必须可查阅个人分摊扣费明细");
    const peersJson = JSON.stringify(viewA.peers);
    assert.ok(!peersJson.includes("agf_") && !peersJson.includes("balance"), "peers 列表严禁泄露凭证或余额");
    const ownerPeerForAlice = viewA.peers.find((p) => p.role === "owner");
    assert.ok(ownerPeerForAlice && ownerPeerForAlice.name === "组长", "默认组长称呼应为「组长」，不得对组员显示「（我自己）」");

    // 兼容老库仍存有「组长（我自己）」时，成员视角自动剥离「（我自己）」后缀
    await store.updateMember(owner.id, { name: "组长（我自己）" });
    const viewALegacyOwner = await store.getMemberSelfView(alice.id, mockNow);
    assert.equal(viewALegacyOwner.peers.find((p) => p.role === "owner").name, "组长", "老库组长名含「（我自己）」时，对其他成员必须自动剥离");
    await store.updateMember(owner.id, { name: "组长" });

    // 3) 暂停成员后心跳立即被拒
    await store.updateMember(alice.id, { status: "paused" });
    await assert.rejects(() => store.ingestHeartbeat(alice.member_token, {}), /暂停/);

    // 4) 对有历史账目的成员执行停用移除 -> 自动软归档并吊销凭证，全组历史预存总账不丢失
    const topupBefore = (await store.getAdminDashboard()).summary.totalTopupFen;
    const delRes = await store.deleteMember(alice.id);
    assert.equal(delRes.archived, true, "有历史记录的成员必须软停用归档，禁止硬删毁账");
    const topupAfter = (await store.getAdminDashboard()).summary.totalTopupFen;
    assert.equal(topupAfter, topupBefore, "停用归档后历史预存总账必须完整保留");
    await assert.rejects(() => store.ingestHeartbeat(alice.member_token, {}), /无效|停用/);
  });

  // 11. 兼容旧版 v1.1.0 数据库原地无损升级测试（确保不含新列的旧表先 ALTER 再建索引，绝不报错）
  await test("migration:v110-database-upgrades-in-place-without-data-loss", async () => {
    const legacyDb = new DatabaseSync(":memory:");
    legacyDb.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE members (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', member_token TEXT NOT NULL UNIQUE, balance_fen INTEGER NOT NULL DEFAULT 0, low_balance_fen INTEGER NOT NULL DEFAULT 200, status TEXT NOT NULL DEFAULT 'active', note TEXT NOT NULL DEFAULT '', last_seen_at TEXT, last_client_version TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE usage_reports (id TEXT PRIMARY KEY, member_id TEXT NOT NULL, slice_start_ms INTEGER NOT NULL, pool_key TEXT NOT NULL, model_name TEXT NOT NULL DEFAULT '', request_count INTEGER NOT NULL DEFAULT 0, uncached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, weighted_units REAL NOT NULL DEFAULT 0, reported_at TEXT NOT NULL);
      CREATE TABLE pool_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, pool_key TEXT NOT NULL, window_key TEXT NOT NULL, remaining_pct REAL NOT NULL, reset_at TEXT, reporter_member_id TEXT NOT NULL, captured_at_ms INTEGER NOT NULL);
      CREATE TABLE slice_allocations (id TEXT PRIMARY KEY, pool_key TEXT NOT NULL, slice_start_ms INTEGER NOT NULL, week_bucket TEXT NOT NULL, member_id TEXT NOT NULL, pool_drop_pct REAL NOT NULL, member_share_ratio REAL NOT NULL, attributed_pct REAL NOT NULL, weighted_units REAL NOT NULL, unit_price_fen_per_pct INTEGER NOT NULL, charge_fen INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE transactions (id TEXT PRIMARY KEY, member_id TEXT NOT NULL, kind TEXT NOT NULL, amount_fen INTEGER NOT NULL, balance_after_fen INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
      CREATE TABLE alerts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, severity TEXT NOT NULL, pool_key TEXT NOT NULL DEFAULT '', member_id TEXT NOT NULL DEFAULT '', missing_pct REAL NOT NULL DEFAULT 0, title TEXT NOT NULL, detail TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0, qq_notified INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      INSERT INTO members (id, name, role, member_token, created_at, updated_at) VALUES ('owner_self', '旧组长', 'owner', 'agf_legacy_owner_token', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z');
    `);
    const upgraded = new LedgerStore(wrapNodeSqliteAdapter(legacyDb));
    await upgraded.ensureSchema(SCHEMA_SQL);
    const dash = await upgraded.getAdminDashboard();
    assert.equal(dash.ok, true);
    assert.equal(dash.members[0].name, "旧组长");
    assert.equal(dash.members[0].acceptedRuleVersion, 1);
    assert.ok(Array.isArray(dash.ruleChanges));
  });

  // 12. 全组使用约定绑定码锁定、纯 JS 短哈希一致性与防暗改检测（含 v1.2.0 向后兼容）
  await test("usage-rules:invite-code-lock-note-hash-parity-and-tamper-detection", async () => {
    const sampleNote = "周池低于 20% 时优先留给有急事的成员";
    assert.equal(engineNoteHash(sampleNote), collectorNoteHash(sampleNote), "Worker 引擎与成员端文字指纹算法必须完全一致");

    const code = buildInviteCode({
      serverUrl: "https://agy-family-ledger.example.workers.dev",
      memberToken: "agf_test_rules_token_01",
      ruleVersion: 3,
      ledgerMode: "board_only",
      poolReserveFloorPct: 20,
      memberWeeklyCapPct: 30,
      applyCapToOwner: true,
      usageRuleNote: sampleNote,
    });
    assert.ok(code.includes("&rf=20&mc=30&ao=1&nh="));
    const parsed = parseInviteCode(code);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.agreedRules.poolReserveFloorPct, 20);
    assert.equal(parsed.agreedRules.memberWeeklyCapPct, 30);
    assert.equal(parsed.agreedRules.applyCapToOwner, true);
    assert.equal(parsed.agreedRules.usageRuleNoteHash, engineNoteHash(sampleNote));

    const matchingView = {
      role: "member",
      needsRuleConfirm: false,
      pricing: {
        ruleVersion: 3,
        ledgerMode: "board_only",
        geminiFenPerWeeklyPct: 100,
        thirdPartyFenPerWeeklyPct: 180,
        poolReserveFloorPct: 20,
        memberWeeklyCapPct: 30,
        applyCapToOwner: true,
        usageRuleNote: sampleNote,
        usageRuleNoteHash: engineNoteHash(sampleNote),
      },
    };
    assert.equal(evaluateRuleMismatch(parsed.agreedRules, matchingView).mismatch, false);

    // 即使版本号未变，只要云端暗自收紧上限或改成组长豁免或篡改补充说明，客户端也必须立刻拦截提示
    const tamperedCap = evaluateRuleMismatch(parsed.agreedRules, {
      ...matchingView,
      pricing: { ...matchingView.pricing, memberWeeklyCapPct: 20 },
    });
    assert.equal(tamperedCap.mismatch, true);
    assert.equal(tamperedCap.isBoardOnlyChange, true);

    const tamperedOwnerScope = evaluateRuleMismatch(parsed.agreedRules, {
      ...matchingView,
      pricing: { ...matchingView.pricing, applyCapToOwner: false },
    });
    assert.equal(tamperedOwnerScope.mismatch, true);

    const tamperedNote = evaluateRuleMismatch(parsed.agreedRules, {
      ...matchingView,
      pricing: { ...matchingView.pricing, usageRuleNote: "改为仅限白天使用", usageRuleNoteHash: engineNoteHash("改为仅限白天使用") },
    });
    assert.equal(tamperedNote.mismatch, true);

    // 兼容 v1.2.0 绑定码（不含 rf/mc/ao/nh）连接未设约定的 v1.3.0 服务端时无误报
    const v120Parsed = parseInviteCode("https://demo.workers.dev#agf_legacy_v120_tok&v=1&m=board&g=100&p=180");
    assert.equal(v120Parsed.ok, true);
    const defaultV130View = {
      role: "member",
      needsRuleConfirm: false,
      pricing: {
        ruleVersion: 1,
        ledgerMode: "board_only",
        geminiFenPerWeeklyPct: 100,
        thirdPartyFenPerWeeklyPct: 180,
        poolReserveFloorPct: 0,
        memberWeeklyCapPct: 0,
        applyCapToOwner: true,
        usageRuleNote: "",
        usageRuleNoteHash: "",
      },
    };
    assert.equal(evaluateRuleMismatch(v120Parsed.agreedRules, defaultV130View).mismatch, false);
  });

  // 13. 纯看板模式下的全组使用约定版本审计、底线/上限触发状态与组长同等适用开关
  await test("usage-rules:board-only-version-audit-floor-cap-and-owner-scope", async () => {
    let t = Date.parse("2026-11-27T08:00:00Z");
    const db2 = new DatabaseSync(":memory:");
    const s2 = new LedgerStore(wrapNodeSqliteAdapter(db2), { nowFn: () => t });
    await s2.ensureSchema(SCHEMA_SQL);
    const d0 = await s2.getAdminDashboard();
    const own2 = d0.members.find((m) => m.role === "owner");
    const m1 = await s2.createMember({ name: "成员甲" });
    const m2 = await s2.createMember({ name: "成员乙" });

    assert.equal(d0.settings.ledger_mode, "board_only");
    assert.equal(d0.settings.rule_version, 1);
    assert.equal(d0.usageRules.hasUsageRules, false);

    // 组长设定三人组常用约定：总池留 20% 底线、单人参考上限 30%、全员同等适用
    await s2.updateSettings({
      pool_reserve_floor_pct: 20,
      member_weekly_cap_pct: 30,
      apply_cap_to_owner: true,
      usage_rule_note: "周日晚上临近重置前余量充足可放开",
    });
    const d1 = await s2.getAdminDashboard();
    assert.equal(d1.settings.rule_version, 2, "修改全组使用约定必须自动递增 rule_version");
    assert.equal(d1.ruleChanges.length, 1);
    assert.ok(d1.ruleChanges[0].next_summary.includes("20%") && d1.ruleChanges[0].next_summary.includes("30%"));

    const m1Before = await s2.getMemberSelfView(m1.id, t);
    assert.equal(m1Before.needsRuleConfirm, true, "纯看板模式修改使用约定后，成员侧边栏也必须收到确认提示");
    assert.equal(m1Before.usageRules.hasUsageRules, true);

    await s2.confirmMemberRules(m1.member_token);
    await s2.confirmMemberRules(m2.member_token);

    // 模拟消耗：成员甲先用掉 32%（超过 30% 单人参考上限），随后全组池降到 18%（触及 20% 总池保留底线）
    const rIso = "2026-12-03T00:00:00Z";
    await s2.ingestHeartbeat(own2.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 100, resetAt: rIso, capturedAtMs: t }],
    });
    t += 60_000;
    await s2.ingestHeartbeat(m1.member_token, {
      usageEvents: [{ id: "u1:s1", modelName: "gemini-4-carbon-high", uncachedInputTokens: 2_500_000, outputTokens: 800_000, timestampMs: t - 5000 }],
    });
    await s2.ingestHeartbeat(own2.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 68, resetAt: rIso, capturedAtMs: t }],
    });
    t += 60_000;
    await s2.ingestHeartbeat(own2.memberToken, {
      usageEvents: [{ id: "o1:s1", modelName: "gemini-4-carbon-high", uncachedInputTokens: 4_000_000, outputTokens: 1_200_000, timestampMs: t - 5000 }],
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 18, resetAt: rIso, capturedAtMs: t }],
    });

    const m1After = await s2.getMemberSelfView(m1.id, t);
    assert.equal(m1After.usageRules.poolFloor.geminiReached, true, "剩余 18% 必须触发 20% 总池底线提醒");
    assert.equal(m1After.usageRules.memberCap.geminiReached, true, "成员甲已用 32% 必须触发 30% 单人参考上限提醒");
    assert.equal(m1After.peers.find((p) => p.name === "成员甲").capReached, true);
    assert.equal(m1After.peers.find((p) => p.role === "owner").capReached, true, "开启全员同等适用时，组长超 30% 也同样公开标示");

    // 组长改为仅约束普通成员 -> 版本号再次递增，成员收到明确变更通知，且组长不再计入单人上限
    await s2.updateSettings({ apply_cap_to_owner: false });
    const ownView = await s2.getMemberSelfView(own2.id, t);
    const m1ScopeChanged = await s2.getMemberSelfView(m1.id, t);
    assert.equal(ownView.pricing.ruleVersion, 3);
    assert.equal(ownView.usageRules.memberCap.applies, false);
    assert.equal(m1ScopeChanged.needsRuleConfirm, true, "调整组长适用范围必须触发成员确认，杜绝暗中双标");
  });

  // 14. 新版绑定码首次连接自动对齐同版本确认状态 + 中途暗改仍严格拦截
  await test("usage-rules:matching-v2-invite-auto-aligns-while-v3-change-prompts-confirm", async () => {
    const db3 = new DatabaseSync(":memory:");
    const s3 = new LedgerStore(wrapNodeSqliteAdapter(db3));
    await s3.ensureSchema(SCHEMA_SQL);
    const m = await s3.createMember({ name: "新成员丙" }); // 创建时为 v1
    await s3.updateSettings({
      pool_reserve_floor_pct: 20,
      member_weekly_cap_pct: 30,
      apply_cap_to_owner: true,
      usage_rule_note: "晚高峰错峰",
    }); // 升级为 v2

    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const tok = req.headers["x-member-token"] || "";
      let out;
      if (req.url === "/api/member/heartbeat") out = await s3.ingestHeartbeat(tok, body);
      else if (req.url === "/api/member/confirm-rules") out = await s3.confirmMemberRules(tok, body.ruleVersion);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;

    try {
      const colDir = fs.mkdtempSync(path.join(tmpDir, "col-"));
      const col = new MemberLedgerCollector({
        configPath: path.join(colDir, "config.json"),
        defaultConfigPath: path.join(colDir, "config.default.json"),
        statePath: path.join(colDir, "state.json"),
        transcriptRoots: [],
      });
      const v2Code = buildInviteCode({
        serverUrl: `http://127.0.0.1:${port}`,
        memberToken: m.member_token,
        ruleVersion: 2,
        ledgerMode: "board_only",
        poolReserveFloorPct: 20,
        memberWeeklyCapPct: 30,
        applyCapToOwner: true,
        usageRuleNote: "晚高峰错峰",
      });
      col.saveConfig({ inviteCode: v2Code });
      const r1 = await col.syncOnce();
      assert.equal(r1.ok, true);
      assert.equal(r1.state.ruleMismatch.mismatch, false, "与绑定码 100% 一致的 v2 首次入组不得弹出相同新旧对比的误报卡片");
      assert.equal(r1.state.memberView.needsRuleConfirm, false);

      // 组长后续收紧上限到 25%（v3）-> 立刻触发确认卡片，绝不自动确认
      await s3.updateSettings({ member_weekly_cap_pct: 25 });
      const r2 = await col.syncOnce();
      assert.equal(r2.ok, true);
      assert.equal(r2.state.ruleMismatch.mismatch, true, "后续任何规则变动必须触发成员确认卡片");
      assert.equal(r2.state.ruleMismatch.isBoardOnlyChange, true);
      assert.ok(r2.state.ruleMismatch.agreedSummary.includes("30%"));
      assert.ok(r2.state.ruleMismatch.currentSummary.includes("25%"));
    } finally {
      srv.close();
    }
  });

  // 15. 大批量积压队列（180 条记录）通过 batch 分批入库并一次同步清空队列
  await test("performance:180-queued-events-drain-in-80-item-batches-via-db-batch", async () => {
    const db4 = new DatabaseSync(":memory:");
    let batchCalls = 0;
    const baseAdapter = wrapNodeSqliteAdapter(db4);
    const wrappedAdapter = {
      ...baseAdapter,
      async batch(stmts) {
        batchCalls++;
        return await baseAdapter.batch(stmts);
      },
    };
    const s4 = new LedgerStore(wrappedAdapter);
    await s4.ensureSchema(SCHEMA_SQL);
    const m = await s4.createMember({ name: "重度成员丁" });

    let reqCount = 0;
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const tok = req.headers["x-member-token"] || "";
      reqCount++;
      assert.ok((body.usageEvents || []).length <= 80, "单次心跳上报记录数不得超过 80 条");
      const out = await s4.ingestHeartbeat(tok, body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;

    try {
      const colDir = fs.mkdtempSync(path.join(tmpDir, "col-batch-"));
      const col = new MemberLedgerCollector({
        configPath: path.join(colDir, "config.json"),
        defaultConfigPath: path.join(colDir, "config.default.json"),
        statePath: path.join(colDir, "state.json"),
        transcriptRoots: [],
      });
      col.saveConfig({ serverUrl: `http://127.0.0.1:${port}`, memberToken: m.member_token });
      const now = Date.now();
      col.state.pendingEvents = Array.from({ length: 180 }, (_, idx) => ({
        id: `backlog:s${idx + 1}`,
        poolKey: "gemini",
        modelName: "gemini-4-neon-xhigh",
        requestCount: 1,
        uncachedInputTokens: 3000,
        cacheReadTokens: 10000,
        cacheWriteTokens: 0,
        outputTokens: 200,
        timestampMs: now - (180 - idx) * 1000,
      }));
      const beforeSync = col.getPublicState();
      assert.equal(beforeSync.pendingQueueCount, 180);
      assert.equal(beforeSync.pendingQueuePreview.length, 6, "待传预览最多返回 6 条精简摘要");
      assert.equal(beforeSync.syncInFlight, false);

      const res = await col.syncOnce();
      assert.equal(res.ok, true);
      assert.equal(res.state.pendingQueueCount, 0, "180 条积压记录应在同一轮同步内按 80/80/20 自动清空");
      assert.equal(res.state.pendingQueuePreview.length, 0);
      assert.equal(res.state.syncInFlight, false);
      assert.equal(res.state.lastSyncedBatch?.count, 180, "应保留最近一批已送达总数用于点击详情查看");
      assert.equal(res.state.lastSyncedBatch?.items?.length, 6, "最近一批已送达明细应保留最多 6 条模型摘要");
      assert.equal(reqCount, 3, "180 条应拆分为 3 次请求（80 + 80 + 20）");
      assert.ok(batchCalls >= 5, "服务端应使用 adapter.batch 分块写入");
      const cntRow = await wrappedAdapter.first("SELECT COUNT(*) AS cnt FROM usage_reports WHERE member_id = ?", [m.id]);
      assert.equal(Number(cntRow.cnt), 180, "180 条记录必须全部准确入库");
    } finally {
      srv.close();
    }
  });

  // 16. 内置 GitHub Releases 更新检查：Semver、API + Atom 限流降级、6h 缓存、版本忽略自动恢复与零注册表隐私约束
  await test("updater:github-api-atom-fallback-cache-ignore-and-privacy", async () => {
    assert.equal(compareSemver("1.4.0", "1.3.1"), 1);
    assert.equal(compareSemver("v1.4.0", "1.4.0"), 0);
    assert.equal(compareSemver("1.4.0", "1.4.0-rc.1"), 1);
    assert.equal(compareSemver("1.3.9", "1.4.0"), -1);

    const updSrc = fs.readFileSync(
      path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "update-service.mjs"),
      "utf8"
    );
    assert.ok(!/child_process|reg\.exe|execFile/i.test(updSrc), "更新服务严禁调用注册表或系统进程命令");

    const updDir = fs.mkdtempSync(path.join(tmpDir, "upd-"));
    const fakePluginRoot = path.join(updDir, "plugin");
    fs.mkdirSync(fakePluginRoot, { recursive: true });
    fs.writeFileSync(
      path.join(fakePluginRoot, "plugin.json"),
      JSON.stringify({
        name: "agy-family-ledger",
        version: "1.4.0",
        repository: { url: "https://github.com/Curelove/agy-family-ledger" },
      }),
      "utf8"
    );
    const cachePath = path.join(updDir, "update_cache.json");

    let ignoredVer = "";
    let apiHits = 0;
    let mockMode = "api_v150";

    const svc = new UpdateService({
      cachePath,
      pluginRoot: fakePluginRoot,
      getIgnoredVersion: () => ignoredVer,
      fetchJsonImpl: async (url) => {
        apiHits++;
        if (mockMode === "api_403") {
          const e = new Error("HTTP 403");
          e.statusCode = 403;
          throw e;
        }
        const tag = mockMode === "api_v160" ? "v1.6.0" : "v1.5.0";
        return {
          tag_name: tag,
          name: `家庭组额度看板 ${tag}`,
          html_url: `https://github.com/Curelove/agy-family-ledger/releases/tag/${tag}`,
          published_at: "2026-12-01T10:00:00Z",
          body: `### 更新内容\n- 新增 ${tag} 优化`,
          assets: [
            {
              name: `agy-family-ledger-plugin-${tag}.zip`,
              size: 42000,
              browser_download_url: `https://github.com/Curelove/agy-family-ledger/releases/download/${tag}/agy-family-ledger-plugin-${tag}.zip`,
            },
          ],
        };
      },
      fetchTextImpl: async () => `<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <id>tag:github.com,2008:Repository/1/v1.5.2-beta.1</id>
            <link rel="alternate" href="/Curelove/agy-family-ledger/releases/tag/v1.5.2-beta.1"/>
            <title>v1.5.2-beta.1</title>
            <updated>2026-12-05T00:00:00Z</updated>
            <content type="html">&lt;p&gt;测试版&lt;/p&gt;</content>
          </entry>
          <entry>
            <id>tag:github.com,2008:Repository/1/v1.5.1</id>
            <link rel="alternate" href="/Curelove/agy-family-ledger/releases/tag/v1.5.1"/>
            <title>家庭组额度看板 v1.5.1</title>
            <updated>2026-12-04T00:00:00Z</updated>
            <content type="html">&lt;p&gt;修复 &amp;amp; 稳定性提升&lt;/p&gt;</content>
          </entry>
        </feed>`,
    });

    // 1) GitHub API 正常命中，解析 ZIP 资源并写入缓存
    const r1 = await svc.checkForUpdates({ force: false });
    assert.equal(r1.ok, true);
    assert.equal(r1.latestVersion, "1.5.0");
    assert.equal(r1.updateAvailable, true);
    assert.equal(r1.shouldNotify, true);
    assert.ok(r1.zipDownloadUrl.endsWith("agy-family-ledger-plugin-v1.5.0.zip"));
    assert.equal(apiHits, 1);

    // 2) 6 小时内再次静默检查直接命中缓存，不重复请求 GitHub
    const r2 = await svc.checkForUpdates({ force: false });
    assert.equal(r2.fromCache, true);
    assert.equal(apiHits, 1);

    // 3) 忽略 v1.5.0 后停止提醒，但发布更高版本 v1.6.0 时自动恢复提醒
    ignoredVer = "1.5.0";
    const rIgnored = svc.getCachedResult();
    assert.equal(rIgnored.isIgnored, true);
    assert.equal(rIgnored.shouldNotify, false);

    mockMode = "api_v160";
    const rHigher = await svc.checkForUpdates({ force: true });
    assert.equal(rHigher.latestVersion, "1.6.0");
    assert.equal(rHigher.isIgnored, false);
    assert.equal(rHigher.shouldNotify, true);

    // 4) GitHub API 触发 403 限流时自动降级到 releases.atom，优先选最新稳定版 v1.5.1 并正确解码实体
    ignoredVer = "";
    mockMode = "api_403";
    const rAtom = await svc.checkForUpdates({ force: true });
    assert.equal(rAtom.ok, true);
    assert.equal(rAtom.source, "github_atom");
    assert.equal(rAtom.latestVersion, "1.5.1");
    assert.ok(rAtom.bodySnippet.includes("修复 & 稳定性提升"), "Atom 内容实体应正确解码");

    const atomDirect = parseReleasesAtom("<feed></feed>");
    assert.equal(atomDirect, null);
    assert.equal(computeUpdateNotificationState({ ok: true, latestVersion: "1.5.0", updateAvailable: true }, "v1.5.0").shouldNotify, false);

    // 5) collector 持久化更新偏好且解绑时不清空
    const colDir = fs.mkdtempSync(path.join(tmpDir, "col-upd-"));
    const col = new MemberLedgerCollector({
      configPath: path.join(colDir, "config.json"),
      defaultConfigPath: path.join(colDir, "config.default.json"),
      statePath: path.join(colDir, "state.json"),
      transcriptRoots: [],
    });
    col.saveConfig({ autoCheckUpdates: false, ignoredUpdateVersion: "v1.5.0" });
    assert.equal(col.getPublicState().config.autoCheckUpdates, false);
    assert.equal(col.getPublicState().config.ignoredUpdateVersion, "1.5.0");
    const afterUnbind = col.unbind();
    assert.equal(afterUnbind.config.autoCheckUpdates, false);
    assert.equal(afterUnbind.config.ignoredUpdateVersion, "1.5.0");
  });

  // 17. 禁用 Claude 3P 池显式约定、即时违规标红、黑洞异常全组隐私公示与组员暂停态结构化识别
  await test("alerts:restrict-3p-violation-blackhole-broadcast-and-paused-classification", async () => {
    let t = Date.parse("2026-11-28T09:00:00Z");
    const db5 = new DatabaseSync(":memory:");
    const s5 = new LedgerStore(wrapNodeSqliteAdapter(db5), { nowFn: () => t });
    await s5.ensureSchema(SCHEMA_SQL);
    const d0 = await s5.getAdminDashboard();
    const own5 = d0.members.find((m) => m.role === "owner");
    const mem5 = await s5.createMember({ name: "组员戊", initialBalanceFen: 500, lowBalanceFen: 200 });

    // 开启「普通成员仅限 Gemini 池」+ 保持黑洞全组公示开启 -> 规则版本号递增并编码到绑定码 r3p=1
    await s5.updateSettings({
      restrict_3p_for_members: true,
      broadcast_blackhole_to_members: true,
      blackhole_min_single_drop_pct: 0.5,
      blackhole_warn_missing_pct: 5.0,
      blackhole_critical_missing_pct: 15.0,
    });
    const d1 = await s5.getAdminDashboard();
    assert.equal(d1.settings.rule_version, 2);
    assert.equal(d1.settings.restrict_3p_for_members, true);

    const codeR3p = buildInviteCode({
      serverUrl: "https://agy-family-ledger.example.workers.dev",
      memberToken: mem5.member_token,
      ruleVersion: 2,
      ledgerMode: "board_only",
      restrict3pForMembers: true,
    });
    assert.ok(codeR3p.includes("&r3p=1"));
    const parsedR3p = parseInviteCode(codeR3p);
    assert.equal(parsedR3p.agreedRules.restrict3pForMembers, true);

    // 组员确认规则后，哪怕只发了 1 次 Claude 3P 调用（尚未结算周水位下降），也应立即标红并写入组长异常记录
    await s5.confirmMemberRules(mem5.member_token);
    await s5.ingestHeartbeat(own5.memberToken, {
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 90, resetAt: "2026-12-04T00:00:00Z", capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 80, resetAt: "2026-12-04T00:00:00Z", capturedAtMs: t },
      ],
    });
    t += 60_000;
    await s5.ingestHeartbeat(mem5.member_token, {
      usageEvents: [{ id: "bad3p:s1", modelName: "claude-opus-5-5-high", uncachedInputTokens: 6000, outputTokens: 1200, timestampMs: t - 1000 }],
    });
    // 组长自己使用 Claude 3P 不应被判定违规
    await s5.ingestHeartbeat(own5.memberToken, {
      usageEvents: [{ id: "own3p:s1", modelName: "claude-opus-5-5-high", uncachedInputTokens: 6000, outputTokens: 1200, timestampMs: t - 1000 }],
    });

    const mv5 = await s5.getMemberSelfView(mem5.id, t);
    assert.equal(mv5.usageRules.poolRestriction.thirdPartyViolated, true, "普通成员使用 3P 必须立即触发违规警示");
    assert.equal(mv5.peers.find((p) => p.name === "组员戊").poolViolated, true);
    assert.equal(mv5.peers.find((p) => p.role === "owner").poolViolated, false, "组长本人不受普通成员禁用 3P 约束");
    const dashAfter3p = await s5.getAdminDashboard(t);
    assert.equal(dashAfter3p.members.find((m) => m.id === mem5.id).poolViolated, true);
    assert.ok(dashAfter3p.alerts.some((a) => a.kind === "pool_violation" && a.member_id === mem5.id), "必须写入组长异常记录");
    assert.equal(mv5.groupAlerts.length, 0, "私人的 pool_violation / low_balance 告警严禁泄露进全组 groupAlerts");

    // 触发未统计黑洞异常 -> 开启公示时成员端 groupAlerts 可见，组长标已读后自动撤下
    for (let i = 0; i < 3; i++) {
      t += 90_000;
      await s5.ingestHeartbeat(own5.memberToken, {
        quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 90 - (i + 1) * 3, resetAt: "2026-12-04T00:00:00Z", capturedAtMs: t }],
      });
    }
    const mvWithBh = await s5.getMemberSelfView(mem5.id, t);
    assert.equal(mvWithBh.groupAlerts.length, 1, "开启黑洞公示时成员端必须收到未统计消耗全组提醒");
    assert.ok(mvWithBh.groupAlerts[0].kind === "blackhole_warn" || mvWithBh.groupAlerts[0].kind === "blackhole_critical");

    // 关闭黑洞公示 -> groupAlerts 清空
    await s5.updateSettings({ broadcast_blackhole_to_members: false });
    assert.equal((await s5.getMemberSelfView(mem5.id, t)).groupAlerts.length, 0, "关闭黑洞公示后成员端不再展示");

    // 重新开启并由组长标记已读 -> groupAlerts 自动撤下
    await s5.updateSettings({ broadcast_blackhole_to_members: true });
    await s5.acknowledgeAlert(mvWithBh.groupAlerts[0].id);
    assert.equal((await s5.getMemberSelfView(mem5.id, t)).groupAlerts.length, 0, "组长标记已读后全组公示应自动撤下");

    // 暂停该成员并通过真实 HTTP 回环验证 collector 归类为 accountBlocked.kind === 'paused' 且不套用网络报错前缀
    await s5.updateMember(mem5.id, { status: "paused" });
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      try {
        const out = await s5.ingestHeartbeat(req.headers["x-member-token"] || "", body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    try {
      const colDir = fs.mkdtempSync(path.join(tmpDir, "col-paused-"));
      const col = new MemberLedgerCollector({
        configPath: path.join(colDir, "config.json"),
        defaultConfigPath: path.join(colDir, "config.default.json"),
        statePath: path.join(colDir, "state.json"),
        transcriptRoots: [],
      });
      col.saveConfig({ serverUrl: `http://127.0.0.1:${port}`, memberToken: mem5.member_token });
      const syncRes = await col.syncOnce();
      assert.equal(syncRes.ok, false);
      assert.equal(syncRes.state.accountBlocked?.kind, "paused", "暂停状态应结构化归类为 accountBlocked.paused");
      assert.equal(syncRes.state.lastError, "", "暂停状态不得再套用「同步暂未送达」普通断网报错");
    } finally {
      srv.close();
    }
  });

  // =========================================================================
  // v1.6.0 新增 12 组红队对抗性回归测试（对应冻结规格书第七章）
  // =========================================================================

  function writeTranscriptStep(rootDir, convId, stepObj, mtimeMs = null) {
    const logDir = path.join(rootDir, convId, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, "transcript.jsonl");
    fs.appendFileSync(logPath, JSON.stringify(stepObj) + "\n", "utf8");
    if (mtimeMs !== null) {
      const sec = mtimeMs / 1000;
      fs.utimesSync(logPath, sec, sec);
    }
    return logPath;
  }

  async function startLedgerHttpServer(ledgerStore, onRequest = null) {
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const tok = req.headers["x-member-token"] || "";
      if (onRequest) onRequest({ url: req.url, method: req.method, token: tok, body });
      try {
        let out;
        if (req.url === "/api/member/heartbeat") out = await ledgerStore.ingestHeartbeat(tok, body);
        else if (req.url === "/api/member/confirm-rules") out = await ledgerStore.confirmMemberRules(tok, body.ruleVersion);
        else out = { ok: false, error: "not_found" };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    return { server: srv, port: srv.address().port };
  }

  // 18 (Red-Team #1). 切至 B 号自动暂停零入队 + 切回 A 号零翻旧账 + 恢复后新步正常采集
  await test("multi-account:auto-pause-on-account-b-and-zero-backfill-on-return-to-a", async () => {
    let t = Date.parse("2026-11-29T10:00:00Z");
    const dbM = new DatabaseSync(":memory:");
    const storeM = new LedgerStore(wrapNodeSqliteAdapter(dbM), { nowFn: () => t });
    await storeM.ensureSchema(SCHEMA_SQL);
    const mem = await storeM.createMember({ name: "多号成员甲" });

    const receivedBodies = [];
    const { server, port } = await startLedgerHttpServer(storeM, ({ body }) => receivedBodies.push(body));

    const emailA = "family-member-a@gmail.com";
    const emailB = "personal-secret-b@gmail.com";
    const hashA = collectorAccountHash(emailA);
    const hashB = collectorAccountHash(emailB);
    let currentEmail = emailA;
    let currentTier = "ultra";

    try {
      const workDir = fs.mkdtempSync(path.join(tmpDir, "rt-ma1-"));
      const brainRoot = path.join(workDir, "brain");
      fs.mkdirSync(brainRoot, { recursive: true });
      const cfgPath = path.join(workDir, "config.json");
      const stPath = path.join(workDir, "state.json");

      const col = new MemberLedgerCollector({
        configPath: cfgPath,
        defaultConfigPath: path.join(workDir, "config.default.json"),
        statePath: stPath,
        transcriptRoots: [brainRoot],
        nowFn: () => t,
        fetchUserStatusImpl: async () => ({
          ok: true,
          statusCode: 200,
          loggedIn: true,
          accountHash: collectorAccountHash(currentEmail),
          accountMasked: maskEmailForLocalDisplay(currentEmail),
          accountTier: currentTier,
        }),
        fetchQuotaSnapshotsImpl: async () => ({
          ok: true,
          statusCode: 200,
          hasSeparateArgonPool: false,
          snapshots: [
            { poolKey: "gemini", windowKey: "weekly", remainingPct: 88, resetAt: "2026-12-06T00:00:00Z", capturedAtMs: t },
          ],
        }),
      });

      col.saveConfig({ serverUrl: `http://127.0.0.1:${port}`, memberToken: mem.member_token });
      const initSync = await col.syncOnce();
      assert.equal(initSync.ok, true);
      assert.equal(initSync.state.accountGuard.collectionState, COLLECTION_STATES.ACTIVE_MATCH);
      assert.equal(col.config.boundAccountHash, hashA);
      assert.equal(col.config.boundAccountMasked, "fam***@gmail.com");

      // 明文邮箱绝不落盘任何本地文件
      const rawCfgDisk = fs.readFileSync(cfgPath, "utf8");
      const rawStDisk = fs.readFileSync(stPath, "utf8");
      assert.ok(!rawCfgDisk.includes(emailA) && !rawStDisk.includes(emailA), "明文完整邮箱严禁写入本地磁盘");

      // A 号产生 1 条步骤 -> 正常入队并上传
      t += 10_000;
      writeTranscriptStep(
        brainRoot,
        "conv-a-1",
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-xhigh",
          created_at: new Date(t).toISOString(),
          input_tokens: 15000,
          output_tokens: 2000,
        },
        t
      );
      const sA1 = await col.syncOnce();
      assert.equal(sA1.ok, true);
      const cntA1 = await storeM.db.first("SELECT COUNT(*) AS cnt FROM usage_reports WHERE member_id = ?", [mem.id]);
      assert.equal(Number(cntA1.cnt), 1, "A 号步骤应正常入库");

      // 切换至个人号 B -> 12s 守卫立切 PAUSED_ACCOUNT_MISMATCH
      currentEmail = emailB;
      currentTier = "pro";
      t += 12_000;
      const gB1 = await col.tickAccountGuard();
      assert.equal(gB1.state, COLLECTION_STATES.PAUSED_ACCOUNT_MISMATCH);

      // B 号期间新建多个会话与追加步骤，多次运行守卫与同步 -> 0 入队、0 上报、0 水位，但 memberView 照常刷新
      for (let i = 1; i <= 3; i++) {
        t += 12_000;
        writeTranscriptStep(
          brainRoot,
          `conv-b-${i}`,
          {
            step_index: i,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "claude-opus-5-5-high",
            created_at: new Date(t).toISOString(),
            input_tokens: 90000,
            outputTokens: 8000,
            output_tokens: 8000,
          },
          t
        );
        await col.tickAccountGuard();
        assert.equal(col.state.pendingEvents.length, 0, "切至 B 号期间 pendingEvents 必须始终为 0");
      }
      const sB = await col.syncOnce();
      assert.equal(sB.ok, true, "切至 B 号仍应能正常拉取全组只读余量视图");
      assert.ok(sB.state.memberView && sB.state.memberView.id === mem.id);
      const lastWireB = receivedBodies[receivedBodies.length - 1];
      assert.equal(lastWireB.usageEvents.length, 0, "B 号心跳严禁发送任何 usageEvents");
      assert.equal(lastWireB.quotaSnapshots.length, 0, "B 号心跳严禁发送任何 quotaSnapshots");
      assert.equal(lastWireB.collectionStatus, "paused_account_mismatch");
      assert.ok(!JSON.stringify(lastWireB).includes(emailB), "上传载荷严禁包含明文邮箱");

      // 在切回 A 号前 B 号再写一条尾随步骤（模拟未触发最后一次 12s 守卫前的残留尾）
      t += 5_000;
      writeTranscriptStep(
        brainRoot,
        "conv-b-tail",
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-carbon-high",
          created_at: new Date(t).toISOString(),
          input_tokens: 120000,
          output_tokens: 9000,
        },
        t
      );

      // 切回家庭组账号 A -> 必须先锚定 EOF 消除全部 B 号余尾，0 翻旧账！
      currentEmail = emailA;
      currentTier = "ultra";
      t += 10_000;
      const gBackA = await col.tickAccountGuard();
      assert.equal(gBackA.state, COLLECTION_STATES.ACTIVE_MATCH);
      assert.equal(col.state.pendingEvents.length, 0, "切回 A 号瞬间必须先全盘锚定 EOF，绝不翻出 B 号任何旧账");

      // 随后 A 号新增步骤 -> 正常采集并入库
      t += 10_000;
      writeTranscriptStep(
        brainRoot,
        "conv-a-2",
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-xhigh",
          created_at: new Date(t).toISOString(),
          input_tokens: 22000,
          output_tokens: 3000,
        },
        t
      );
      await col.syncOnce();
      const cntFinal = await storeM.db.first("SELECT COUNT(*) AS cnt FROM usage_reports WHERE member_id = ?", [mem.id]);
      assert.equal(Number(cntFinal.cnt), 2, "仅 A 号前后两条步骤入库，B 号所有会话彻底零混入");
    } finally {
      server.close();
    }
  });

  // 19 (Red-Team #2). 组长切到个人 100% Pro 号绝不触发假重置、假扣费或假黑洞告警（客户端+服务端+引擎三道防线）
  await test("multi-account:owner-switch-to-personal-100pct-never-triggers-false-reset-or-charge", async () => {
    let t = Date.parse("2026-11-29T12:00:00Z");
    const dbO = new DatabaseSync(":memory:");
    const storeO = new LedgerStore(wrapNodeSqliteAdapter(dbO), { nowFn: () => t });
    await storeO.ensureSchema(SCHEMA_SQL);
    await storeO.updateSettings({ ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100 });
    const d0 = await storeO.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const mem = await storeO.createMember({ name: "组员子", initialBalanceFen: 2000 });

    const hashA = collectorAccountHash("owner-ultra-a@gmail.com");
    const hashB = collectorAccountHash("owner-personal-pro-b@gmail.com");
    const resetA = "2026-12-06T07:00:00Z";
    const resetB = "2026-12-04T00:00:00Z"; // 早于 resetA 超过 6 小时

    // 1) 组长在 A 号（周剩余 74%）同步并锁号
    await storeO.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: hashA,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 74.0, resetAt: resetA, capturedAtMs: t }],
    });

    // 2) 服务端第二道防线：即使恶意或异常请求直接携带 B 号（100% Pro）或缺失指纹的快照，服务端一律拒收
    t += 90_000;
    const rogueB = await storeO.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: hashB,
      accountTier: "pro",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: resetB, capturedAtMs: t }],
    });
    assert.equal(rogueB.ignoredQuotaSnapshots, 1, "不匹配组长 bound_account_hash 的 B 号水位快照必须被服务端拒收");

    t += 90_000;
    const rogueEmpty = await storeO.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: "",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: resetB, capturedAtMs: t }],
    });
    assert.equal(rogueEmpty.ignoredQuotaSnapshots, 1, "已升级 v1.6.0 且已锁号的组长若突发无指纹快照，服务端也必须拒收");

    // 3) 组长切回 A 号（仍为 74%）-> 余额与告警全零误报
    t += 90_000;
    await storeO.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: hashA,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 74.0, resetAt: resetA, capturedAtMs: t }],
    });

    const dash = await storeO.getAdminDashboard(t);
    assert.equal(dash.pools.gemini.weekly.remainingPct, 74.0, "总池水位绝不能被个人 B 号 100% 污染");
    assert.equal(dash.members.find((m) => m.id === own.id).accountTier, "ultra", "组长订阅档位绝不能被 B 号 Pro 覆盖");
    assert.equal(dash.members.find((m) => m.id === mem.id).balanceFen, 2000, "成员余额零误扣");
    assert.equal(
      dash.alerts.filter((a) => a.kind === "quota_reset" || a.kind.startsWith("blackhole")).length,
      0,
      "绝不产生假重置或假黑洞告警"
    );

    // 4) 引擎第三道防线：直接调用 evaluateQuotaDelta 模拟 reset_at 倒退 >6h -> isAnchorSwitch 熔断
    const deltaRewind = evaluateQuotaDelta(74.0, 100.0, resetA, resetB);
    assert.equal(deltaRewind.isAnchorSwitch, true);
    assert.equal(deltaRewind.isReset, false);
    assert.equal(deltaRewind.dropPct, 0);
  });

  // 20 (Red-Team #3). shared_owner_account 模式带 &ah= 绑定码：挂着 B 号首次粘贴立刻暂停保护，绝不绑错号，但可看全组余量
  await test("multi-account:shared-owner-account-mode-blocks-wrong-account-on-first-bind", async () => {
    let t = Date.parse("2026-11-29T14:00:00Z");
    const dbS = new DatabaseSync(":memory:");
    const storeS = new LedgerStore(wrapNodeSqliteAdapter(dbS), { nowFn: () => t });
    await storeS.ensureSchema(SCHEMA_SQL);
    const d0 = await storeS.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const mem = await storeS.createMember({ name: "合租成员丑" });

    const hashShared = collectorAccountHash("shared-family-owner@gmail.com");
    const hashPersonal = collectorAccountHash("member-personal@gmail.com");

    await storeS.updateSettings({
      account_isolation_mode: "shared_owner_account",
      shared_account_hash: hashShared,
    });
    await storeS.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: hashShared,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 66.5, resetAt: "2026-12-06T00:00:00Z", capturedAtMs: t }],
    });

    const { server, port } = await startLedgerHttpServer(storeS);
    try {
      const code = buildInviteCode({
        serverUrl: `http://127.0.0.1:${port}`,
        memberToken: mem.member_token,
        ruleVersion: 1,
        ledgerMode: "board_only",
        targetAccountHash: hashShared,
      });
      assert.ok(code.includes(`&ah=${hashShared}`), "shared 模式绑定码必须携带 &ah=<20位hex>");
      const parsed = parseInviteCode(code);
      assert.equal(parsed.targetAccountHash, hashShared);

      const workDir = fs.mkdtempSync(path.join(tmpDir, "rt-shared-"));
      const col = new MemberLedgerCollector({
        configPath: path.join(workDir, "config.json"),
        defaultConfigPath: path.join(workDir, "config.default.json"),
        statePath: path.join(workDir, "state.json"),
        transcriptRoots: [],
        nowFn: () => t,
        fetchUserStatusImpl: async () => ({
          ok: true,
          statusCode: 200,
          loggedIn: true,
          accountHash: hashPersonal,
          accountMasked: "mem***@gmail.com",
          accountTier: "free",
        }),
      });

      col.saveConfig({ inviteCode: code });
      const res = await col.syncOnce();
      assert.equal(res.ok, true);
      assert.equal(
        res.state.accountGuard.collectionState,
        COLLECTION_STATES.PAUSED_ACCOUNT_MISMATCH,
        "挂着个人号 B 粘贴带 &ah= 绑定码必须立刻进入 PAUSED_ACCOUNT_MISMATCH"
      );
      assert.notEqual(col.config.boundAccountHash, hashPersonal, "绝不得把个人号 B 误绑为目标账号");
      assert.equal(res.state.accountGuard.canSelfRebind, false, "shared_owner_account 模式下成员端不得允许自助换绑");
      assert.equal(res.state.memberView?.pools?.gemini?.weekly?.remainingPct, 66.5, "处于切号暂停态仍应能看到全组余量");
    } finally {
      server.close();
    }
  });

  // 21 (Red-Team #4). 解绑与换码立即净空待传队列，未绑定期间停止后台采集且重绑绝不翻旧账
  await test("lifecycle:unbind-and-rebind-purges-pending-queue-and-stops-background-harvest", async () => {
    let t = Date.parse("2026-11-29T15:00:00Z");
    const dbU = new DatabaseSync(":memory:");
    const storeU = new LedgerStore(wrapNodeSqliteAdapter(dbU), { nowFn: () => t });
    await storeU.ensureSchema(SCHEMA_SQL);
    const mem1 = await storeU.createMember({ name: "旧身份" });
    const mem2 = await storeU.createMember({ name: "新身份" });

    const { server, port } = await startLedgerHttpServer(storeU);
    try {
      const workDir = fs.mkdtempSync(path.join(tmpDir, "rt-unbind-"));
      const brainRoot = path.join(workDir, "brain");
      fs.mkdirSync(brainRoot, { recursive: true });

      const col = new MemberLedgerCollector({
        configPath: path.join(workDir, "config.json"),
        defaultConfigPath: path.join(workDir, "config.default.json"),
        statePath: path.join(workDir, "state.json"),
        transcriptRoots: [brainRoot],
        nowFn: () => t,
        fetchUserStatusImpl: async () => ({
          ok: true,
          statusCode: 200,
          loggedIn: true,
          accountHash: collectorAccountHash("user-u@gmail.com"),
          accountMasked: "use***@gmail.com",
          accountTier: "ultra",
        }),
      });

      // 先绑定到一个不可达端口，制造断网积压队列
      col.saveConfig({ serverUrl: "http://127.0.0.1:1", memberToken: mem1.member_token });
      await col.tickAccountGuard();
      t += 10_000;
      writeTranscriptStep(
        brainRoot,
        "conv-before-unbind",
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-xhigh",
          created_at: new Date(t).toISOString(),
          input_tokens: 30000,
          output_tokens: 2000,
        },
        t
      );
      await col.tickAccountGuard();
      assert.equal(col.state.pendingEvents.length, 1, "解绑前队列应积压 1 条");

      // 点击解绑 -> 队列必须立即清空！
      col.unbind();
      assert.equal(col.state.pendingEvents.length, 0, "unbind() 必须立即清空 pendingEvents");
      assert.equal(col.state.collectionState, COLLECTION_STATES.UNBOUND);

      // 未绑定期间新写对话日志并跑多轮守卫/同步 -> 队列始终为 0
      for (let i = 0; i < 3; i++) {
        t += 15_000;
        writeTranscriptStep(
          brainRoot,
          `conv-while-unbound-${i}`,
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-4-carbon-high",
            created_at: new Date(t).toISOString(),
            input_tokens: 50000,
            output_tokens: 4000,
          },
          t
        );
        await col.tickAccountGuard();
        await col.syncOnce();
        assert.equal(col.state.pendingEvents.length, 0, "未绑定状态下严禁后台采集入队");
      }

      // 重新绑定新成员凭证 -> 绝不补传解绑前后的任何历史对话
      t += 10_000;
      col.saveConfig({ serverUrl: `http://127.0.0.1:${port}`, memberToken: mem2.member_token });
      const resRebind = await col.syncOnce();
      assert.equal(resRebind.ok, true);
      const cntMem2 = await storeU.db.first("SELECT COUNT(*) AS cnt FROM usage_reports WHERE member_id = ?", [mem2.id]);
      assert.equal(Number(cntMem2.cnt), 0, "重绑后绝不得把解绑前后历史对话补传到新凭证名下");
    } finally {
      server.close();
    }
  });

  // 22 (Red-Team #5). 插件停摆窗口（>45s）防翻旧账 + 手动暂停/恢复（从此刻起算）
  await test("lifecycle:plugin-disabled-gap-and-manual-pause-resume-from-now", async () => {
    let t = Date.parse("2026-11-29T16:00:00Z");
    const dbG = new DatabaseSync(":memory:");
    const storeG = new LedgerStore(wrapNodeSqliteAdapter(dbG), { nowFn: () => t });
    await storeG.ensureSchema(SCHEMA_SQL);
    const mem = await storeG.createMember({ name: "暂停恢复测试员" });
    const { server, port } = await startLedgerHttpServer(storeG);

    try {
      const workDir = fs.mkdtempSync(path.join(tmpDir, "rt-gap-"));
      const brainRoot = path.join(workDir, "brain");
      fs.mkdirSync(brainRoot, { recursive: true });
      const cfgPath = path.join(workDir, "config.json");
      const stPath = path.join(workDir, "state.json");
      const fakeUser = async () => ({
        ok: true,
        statusCode: 200,
        loggedIn: true,
        accountHash: collectorAccountHash("gap-tester@gmail.com"),
        accountMasked: "gap***@gmail.com",
        accountTier: "ultra",
      });

      const col1 = new MemberLedgerCollector({
        configPath: cfgPath,
        defaultConfigPath: path.join(workDir, "config.default.json"),
        statePath: stPath,
        transcriptRoots: [brainRoot],
        nowFn: () => t,
        fetchUserStatusImpl: fakeUser,
      });
      col1.saveConfig({ serverUrl: `http://127.0.0.1:${port}`, memberToken: mem.member_token });
      await col1.syncOnce();

      // 模拟插件被禁用 70 秒（>45s），期间用户在 t + 20s 产生 B 号新对话
      const bConvTime = t + 20_000;
      writeTranscriptStep(
        brainRoot,
        "conv-during-disabled-gap",
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "claude-opus-5-5-high",
          created_at: new Date(bConvTime).toISOString(),
          input_tokens: 80000,
          output_tokens: 6000,
        },
        bConvTime
      );

      // t + 70s 插件重新启用（新实例重启）
      t += 70_000;
      const col2 = new MemberLedgerCollector({
        configPath: cfgPath,
        defaultConfigPath: path.join(workDir, "config.default.json"),
        statePath: stPath,
        transcriptRoots: [brainRoot],
        nowFn: () => t,
        fetchUserStatusImpl: fakeUser,
      });
      await col2.syncOnce();
      const cntAfterGap = await storeG.db.first("SELECT COUNT(*) AS cnt FROM usage_reports WHERE member_id = ?", [mem.id]);
      assert.equal(Number(cntAfterGap.cnt), 0, "插件停摆超过 45s 期间产生的对话在重启后绝不得翻旧账补扫");

      // 手动暂停 -> 产生对话 -> 恢复（从此刻起算）-> 暂停期对话 0 补扫，恢复后新对话首轮正常入账
      t += 10_000;
      col2.setManualPaused(true);
      await col2.syncOnce();
      assert.equal(col2.state.collectionState, COLLECTION_STATES.PAUSED_MANUAL);

      t += 10_000;
      writeTranscriptStep(
        brainRoot,
        "conv-during-manual-pause",
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-carbon-high",
          created_at: new Date(t).toISOString(),
          input_tokens: 60000,
          output_tokens: 5000,
        },
        t
      );
      await col2.tickAccountGuard();
      assert.equal(col2.state.pendingEvents.length, 0);

      t += 10_000;
      col2.setManualPaused(false);
      await col2.syncOnce();
      const cntAfterResume = await storeG.db.first("SELECT COUNT(*) AS cnt FROM usage_reports WHERE member_id = ?", [mem.id]);
      assert.equal(Number(cntAfterResume.cnt), 0, "点击恢复统计后不得补扫手动暂停期间的历史记录");

      // 恢复后新建对话 -> 首轮必须完整入账
      t += 5_000;
      writeTranscriptStep(
        brainRoot,
        "conv-after-resume",
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-xhigh",
          created_at: new Date(t).toISOString(),
          input_tokens: 18000,
          output_tokens: 1500,
        },
        t
      );
      await col2.syncOnce();
      const cntFinal = await storeG.db.first("SELECT COUNT(*) AS cnt FROM usage_reports WHERE member_id = ?", [mem.id]);
      assert.equal(Number(cntFinal.cnt), 1, "恢复统计后的新对话首轮步骤必须正常采集入账");
    } finally {
      server.close();
    }
  });

  // 23 (Red-Team #6). 回退重试相同 step_index 不丢步 + step_index:0 与缺失 step_index 零碰撞 + 重扫幂等
  await test("collector:duplicate-step-index-on-retry-and-missing-step-index-no-collision", async () => {
    const root = path.join(tmpDir, "rt-step-idx");
    const t0 = Date.parse("2026-11-29T17:00:00Z");
    const logDir = path.join(root, "conv-retry-case", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, "transcript.jsonl");

    const lines = [
      // 真实捕获场景：同一会话回退重试产生两条 step_index: 110，不同时间戳与 Token（含 272,706）
      JSON.stringify({
        step_index: 110,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        created_at: "2026-11-29T17:01:00.000Z",
        input_tokens: 272706,
        output_tokens: 1200,
      }),
      JSON.stringify({
        step_index: 110,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        created_at: "2026-11-29T17:02:15.000Z",
        input_tokens: 185000,
        output_tokens: 2400,
      }),
      // 合法 step_index: 0
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-hydrogen-high",
        created_at: "2026-11-29T17:03:00.000Z",
        input_tokens: 5000,
        output_tokens: 300,
      }),
      // 两条均缺失 step_index（即使时间戳与 Token 完全相同，因 lineOffset 不同也绝不碰撞）
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "claude-opus-5-5-high",
        created_at: "2026-11-29T17:04:00.000Z",
        input_tokens: 9000,
        output_tokens: 600,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "claude-opus-5-5-high",
        created_at: "2026-11-29T17:04:00.000Z",
        input_tokens: 9000,
        output_tokens: 600,
      }),
    ];
    fs.writeFileSync(logPath, lines.join("\n") + "\n", "utf8");
    const mtimeSec = (t0 + 300_000) / 1000;
    fs.utimesSync(logPath, mtimeSec, mtimeSec);

    const st1 = { installedAtMs: t0, fileOffsets: {} };
    const evs1 = scanIncrementalTranscriptUsage(st1, [root], { nowMs: t0 + 600_000 });
    assert.equal(evs1.length, 5, "5 条步骤必须全部采集，零丢步");
    const ids1 = new Set(evs1.map((e) => e.id));
    assert.equal(ids1.size, 5, "同 step_index 回退重试与无 step_index 记录必须拥有 5 个互不碰撞的唯一 ID");
    assert.ok(evs1[0].id.includes(":s110:") && evs1[1].id.includes(":s110:") && evs1[0].id !== evs1[1].id);
    assert.ok(evs1[2].id.includes(":s0:"), "合法 step_index:0 应生成 :s0: 前缀");
    assert.ok(evs1[3].id.includes(":ns:") && evs1[4].id.includes(":ns:") && evs1[3].id !== evs1[4].id, "缺失 step_index 应使用 :ns: 且按 lineOffset 去撞");

    // 从 0 重扫同一文件 -> 所有 ID 100% 确定性一致（保证服务端幂等去重）
    const st2 = { installedAtMs: t0, fileOffsets: {} };
    const evs2 = scanIncrementalTranscriptUsage(st2, [root], { nowMs: t0 + 600_000 });
    assert.deepEqual(
      evs2.map((e) => e.id),
      evs1.map((e) => e.id),
      "重扫同一日志行必须生成 100% 一致的幂等 ID"
    );
  });

  // 24 (Red-Team #7). antigravity-cli/brain 三端目录覆盖 + 老状态升级首次新增目录锚定末尾不翻旧账
  await test("collector:cli-brain-root-coverage-and-upgrade-eof-anchor", async () => {
    const fakeGeminiDir = path.join(tmpDir, "rt-cli-gemini");
    const roots = getDefaultTranscriptRoots({ ANTIGRAVITY_GEMINI_DIR: fakeGeminiDir });
    assert.ok(roots.some((r) => r.endsWith(path.join("antigravity", "brain"))));
    assert.ok(roots.some((r) => r.endsWith(path.join("antigravity-ide", "brain"))));
    assert.ok(roots.some((r) => r.endsWith(path.join("antigravity-cli", "brain"))), "必须覆盖 antigravity-cli/brain");

    const appRoot = path.join(fakeGeminiDir, "antigravity", "brain");
    const cliRoot = path.join(fakeGeminiDir, "antigravity-cli", "brain");
    const tOldInstall = Date.parse("2026-11-20T00:00:00Z");
    const tNow = Date.parse("2026-11-29T18:00:00Z");

    // 已有 App 对话 + 升级前已存在的 CLI 历史对话（晚于 tOldInstall）
    const existingAppLog = writeTranscriptStep(
      appRoot,
      "app-existing",
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        created_at: "2026-11-28T10:00:00Z",
        input_tokens: 10000,
        output_tokens: 500,
      },
      tNow - 3600_000
    );
    writeTranscriptStep(
      cliRoot,
      "cli-legacy-history",
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-carbon-high",
        created_at: "2026-11-29T10:00:00Z",
        input_tokens: 99000,
        output_tokens: 5000,
      },
      tNow - 1800_000
    );

    // 模拟 v1.5.0 老状态文件：无 knownRoots，仅记录了 appRoot 下的偏移
    const legacyState = {
      installedAtMs: tOldInstall,
      fileOffsets: {
        [existingAppLog.toLowerCase()]: fs.statSync(existingAppLog).size,
      },
    };

    const firstUpgradeScan = scanIncrementalTranscriptUsage(legacyState, [appRoot, cliRoot], { nowMs: tNow });
    assert.equal(firstUpgradeScan.length, 0, "老状态升级首次挂载 antigravity-cli/brain 时，旧历史对话必须锚定末尾零翻旧账");
    assert.ok(Array.isArray(legacyState.knownRoots) && legacyState.knownRoots.length >= 2);

    // 升级完成后在 antigravity-cli/brain 新开对话 -> 必须完整采集！
    writeTranscriptStep(
      cliRoot,
      "cli-brand-new",
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        created_at: new Date(tNow + 5000).toISOString(),
        input_tokens: 24000,
        output_tokens: 1800,
      },
      tNow + 5000
    );
    const secondScan = scanIncrementalTranscriptUsage(legacyState, [appRoot, cliRoot], { nowMs: tNow + 10_000 });
    assert.equal(secondScan.length, 1, "升级后在 antigravity-cli/brain 新建的对话必须完整采集");
    assert.equal(secondScan[0].uncachedInputTokens, 24000);
  });

  // 25 (Red-Team #8). 非整 5 分钟重置点（07:02:12Z）：跨周重置秒级封账，旧周记录绝不漏入新周扣费
  await test("billing:cross-reset-mid-slice-timestamp-never-leaks-old-week-usage", async () => {
    let t = Date.parse("2026-12-03T06:55:00Z");
    const dbR = new DatabaseSync(":memory:");
    const storeR = new LedgerStore(wrapNodeSqliteAdapter(dbR), { nowFn: () => t });
    await storeR.ensureSchema(SCHEMA_SQL);
    await storeR.updateSettings({ ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100 });
    const d0 = await storeR.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const oldWeekMember = await storeR.createMember({ name: "旧周成员", initialBalanceFen: 2000 });

    const oldResetIso = "2026-12-03T07:02:12Z";
    const newResetIso = "2026-12-10T07:02:12Z";

    await storeR.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 60.0, resetAt: oldResetIso, capturedAtMs: t }],
    });

    // 07:01:00Z（旧周，但落在 07:00:00Z~07:05:00Z 同一 5 分钟切片内）产生大额消耗
    t = Date.parse("2026-12-03T07:01:00Z");
    await storeR.ingestHeartbeat(oldWeekMember.member_token, {
      usageEvents: [
        { id: "old_week_heavy:s1", modelName: "gemini-4-carbon-high", uncachedInputTokens: 600000, outputTokens: 150000, timestampMs: t },
      ],
    });

    // 07:03:00Z 组长上报第 1 帧跨周重置快照（100%，新 resetAt）——v1.7.0 自然重置防抖进入 pendingReset 观察窗
    t = Date.parse("2026-12-03T07:03:00Z");
    const firstResetRes = await storeR.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: newResetIso, capturedAtMs: t }],
    });
    assert.equal(firstResetRes.pendingResetActive, true, "自然到点重置首帧应先进入 90 秒双帧防抖观察窗");

    // 07:04:30Z（仍在 07:00:00Z 切片内，距首帧满 90 秒！）确认跨周重置并结算新周 1% 掉量（99%）
    t = Date.parse("2026-12-03T07:04:30Z");
    await storeR.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 99.0, resetAt: newResetIso, capturedAtMs: t }],
    });

    // 验证旧周记录已被负号快照 ID 封账
    const sealedRow = await storeR.db.first("SELECT settled_snapshot_id FROM usage_reports WHERE member_id = ?", [oldWeekMember.id]);
    assert.ok(Number(sealedRow?.settled_snapshot_id) < 0, "旧周遗留未结算记录必须在跨周重置确认时被封账为负快照 ID");

    const dashAfter = await storeR.getAdminDashboard(t);
    const mAfter = dashAfter.members.find((m) => m.id === oldWeekMember.id);
    assert.equal(mAfter.week.geminiPct, 0, "07:01:00Z 旧周记录绝不得混入新周百分比分摊");
    assert.equal(mAfter.balanceFen, 2000, "07:01:00Z 旧周记录绝不得在新周产生任何扣费");
  });

  // 26 (Red-Team #9). 模型归类（下划线词边界/Orchestrator/GPT-OSS）与 Pro 独立 Argon 桶动态隔离
  await test("billing:model-classification-underscore-orchestrator-and-pro-argon-isolation", async () => {
    const geminiModels = [
      "neon_xhigh",
      "flash_lite",
      "Orchestrator (Carbon)",
      "Orchestrator (Neon)",
      "Orchestrator (Argon)",
      "Orchestrator",
      "gemini-4-hydrogen-tiered-high",
      "gemini-4-argon-high",
    ];
    for (const m of geminiModels) {
      assert.equal(engineClassifyPool(m), "gemini", `engine 应将 ${m} 归入 gemini 池`);
      assert.equal(collectorClassifyPool(m), "gemini", `collector 应将 ${m} 归入 gemini 池`);
    }
    for (const m of ["GPT-OSS 120B", "gpt-oss-120b", "claude-opus-5-5-high", "claude-sonnet-5-5"]) {
      assert.equal(engineClassifyPool(m), "3p", `engine 应将 ${m} 归入 3p 池`);
      assert.equal(collectorClassifyPool(m), "3p", `collector 应将 ${m} 归入 3p 池`);
    }
    assert.equal(getModelMultiplier("Orchestrator (Carbon)"), 3.0);
    assert.equal(getModelMultiplier("Orchestrator (Argon)"), 1.5);
    assert.equal(getModelMultiplier("Orchestrator (Neon)"), 1.0);

    // parseQuotaSummaryResponse 识别 Pro 独立 Argon 桶 vs Ultra 共享池
    const proParsed = parseQuotaSummaryResponse({
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            { bucketId: "gemini-weekly", remainingFraction: 0.9, resetTime: "2026-12-06T00:00:00Z" },
            { bucketId: "gemini-argon-wtu-weekly", remainingFraction: 0.75, resetTime: "2026-12-06T00:00:00Z" },
          ],
        },
      ],
    });
    assert.equal(proParsed.hasSeparateArgonPool, true, "未禁用的独立 argon 桶必须置 hasSeparateArgonPool=true");
    assert.equal(proParsed.snapshots.length, 1);

    const disabledArgonParsed = parseQuotaSummaryResponse({
      buckets: [
        { bucketId: "gemini-weekly", remainingFraction: 0.9, resetTime: "2026-12-06T00:00:00Z" },
        { bucketId: "gemini-argon-wtu-weekly", remainingFraction: 1.0, disabled: true },
      ],
    });
    assert.equal(disabledArgonParsed.hasSeparateArgonPool, false, "disabled=true 的 argon 桶不得触发独立池隔离");

    // 端到端验证：禁用 3P 规则下使用 neon_xhigh / Orchestrator (Carbon) 绝不误报违规；Pro 独立 Argon 桶不混入普通 gemini 周池分摊，Ultra 下照常 1.5x 分摊
    let t = Date.parse("2026-11-30T08:00:00Z");
    const dbA = new DatabaseSync(":memory:");
    const storeA = new LedgerStore(wrapNodeSqliteAdapter(dbA), { nowFn: () => t });
    await storeA.ensureSchema(SCHEMA_SQL);
    await storeA.updateSettings({ restrict_3p_for_members: true });
    const d0 = await storeA.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const argonUser = await storeA.createMember({ name: "Argon用户" });
    const neonUser = await storeA.createMember({ name: "Neon用户" });
    await storeA.confirmMemberRules(argonUser.member_token);
    await storeA.confirmMemberRules(neonUser.member_token);

    const rIso = "2026-12-07T00:00:00Z";
    await storeA.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: collectorAccountHash("pro-owner@gmail.com"),
      accountTier: "pro",
      hasSeparateArgonPool: true,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: rIso, capturedAtMs: t }],
    });

    t += 60_000;
    await storeA.ingestHeartbeat(argonUser.member_token, {
      usageEvents: [
        { id: "ag1:s1", modelName: "gemini-4-argon-high", uncachedInputTokens: 100000, outputTokens: 25000, timestampMs: t - 5000 },
      ],
    });
    await storeA.ingestHeartbeat(neonUser.member_token, {
      usageEvents: [
        { id: "ne1:s1", modelName: "neon_xhigh", uncachedInputTokens: 100000, outputTokens: 25000, timestampMs: t - 4000 },
        { id: "oc1:s2", modelName: "Orchestrator (Carbon)", uncachedInputTokens: 10000, outputTokens: 2000, timestampMs: t - 3000 },
      ],
    });
    await storeA.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: collectorAccountHash("pro-owner@gmail.com"),
      accountTier: "pro",
      hasSeparateArgonPool: true,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 96.0, resetAt: rIso, capturedAtMs: t }],
    });

    const dashPro = await storeA.getAdminDashboard(t);
    assert.equal(dashPro.members.find((m) => m.id === neonUser.id).poolViolated, false, "neon_xhigh 与 Orchestrator (Carbon) 绝不得误触 3P 违规");
    assert.equal(dashPro.members.find((m) => m.id === argonUser.id).week.geminiPct, 0, "Pro 独立 Argon 桶开启时，Argon 用量不得替他人分摊普通 gemini 周池");
    assert.equal(dashPro.members.find((m) => m.id === neonUser.id).week.geminiPct, 4, "普通 gemini 周池掉落 4% 应全部分摊给 Neon/Orchestrator 用户");

    // 切换为 Ultra 共享池（has_separate_argon_pool = false）-> Argon 按 1.5x 正常参与分摊
    t += 60_000;
    await storeA.ingestHeartbeat(argonUser.member_token, {
      usageEvents: [
        { id: "ag2:s1", modelName: "gemini-4-argon-high", uncachedInputTokens: 100000, outputTokens: 25000, timestampMs: t - 5000 },
      ],
    });
    await storeA.ingestHeartbeat(neonUser.member_token, {
      usageEvents: [
        { id: "ne2:s1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 100000, outputTokens: 25000, timestampMs: t - 4000 },
      ],
    });
    await storeA.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: collectorAccountHash("pro-owner@gmail.com"),
      accountTier: "ultra",
      hasSeparateArgonPool: false,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 91.0, resetAt: rIso, capturedAtMs: t }],
    });
    const dashUltra = await storeA.getAdminDashboard(t);
    // 同等 token 下 Argon 1.5x vs Neon 1.0x -> 占 60%（5% * 0.6 = 3.0%）
    assert.equal(dashUltra.members.find((m) => m.id === argonUser.id).week.geminiPct, 3, "Ultra 共享池下 Argon 必须按 1.5x 权重分摊 3.0%");
  });

  // 27 (Red-Team #10). Pro vs Ultra 档位防背锅/黑洞基准自适应
  await test("billing:pro-vs-ultra-tier-adaptive-explainable-cap", async () => {
    let t = Date.parse("2026-11-30T10:00:00Z");
    const dbP = new DatabaseSync(":memory:");
    const storeP = new LedgerStore(wrapNodeSqliteAdapter(dbP), { nowFn: () => t });
    await storeP.ensureSchema(SCHEMA_SQL);
    const d0 = await storeP.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const mem = await storeP.createMember({ name: "Pro组员" });
    const ownHash = collectorAccountHash("pro-group-owner@gmail.com");
    const rIso = "2026-12-07T00:00:00Z";

    // plan_tier 为默认 auto，组长上报 accountTier: "pro"
    assert.equal(d0.settings.plan_tier, "auto");
    await storeP.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: ownHash,
      accountTier: "pro",
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: rIso, capturedAtMs: t }],
    });

    // 单轮合理 Opus 消耗（约 44,000 加权单位），Pro 小池下降 3.5% -> Pro 基准 45,000 应全额解释 3.5%，零黑洞！
    t += 90_000;
    await storeP.ingestHeartbeat(mem.member_token, {
      usageEvents: [
        { id: "pro3p:s1", modelName: "claude-opus-5-5-high", uncachedInputTokens: 10000, outputTokens: 3000, timestampMs: t - 5000 },
      ],
    });
    await storeP.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.6.0",
      accountHash: ownHash,
      accountTier: "pro",
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 96.5, resetAt: rIso, capturedAtMs: t }],
    });

    const dashMid = await storeP.getAdminDashboard(t);
    assert.equal(dashMid.summary.effectivePlanTier, "pro");
    assert.equal(dashMid.members.find((m) => m.id === mem.id).week.thirdPartyPct, 3.5, "Pro 小池 3.5% 合理消耗必须全额正常分摊");
    assert.equal(
      dashMid.alerts.filter((a) => a.kind.startsWith("blackhole")).length,
      0,
      "Pro 合理单轮消耗不得误报黑洞告警"
    );

    // 未装插件偷跑 10%（分两次各 5%，无上报）-> 仍须准确触发黑洞告警！
    for (const nextRem of [91.5, 86.5]) {
      t += 90_000;
      await storeP.ingestHeartbeat(own.memberToken, {
        clientVersion: "1.6.0",
        accountHash: ownHash,
        accountTier: "pro",
        quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: nextRem, resetAt: rIso, capturedAtMs: t }],
      });
    }
    const dashAfterStealth = await storeP.getAdminDashboard(t);
    assert.ok(
      dashAfterStealth.alerts.some((a) => (a.kind === "blackhole_warn" || a.kind === "blackhole_critical") && a.pool_key === "3p"),
      "Pro 模式下未装插件偷跑 10% 仍必须准确报警"
    );
  });

  // 28 (Red-Team #11). SidecarLease 单实例租约抢占 + 连续 3 次本地 401/ECONNREFUSED 自愈与 10 分钟冷却锁
  await test("sidecar:single-instance-lease-and-ls-disconnect-cooldown-guard", async () => {
    const leaseDir = fs.mkdtempSync(path.join(tmpDir, "rt-lease-"));
    const leasePath = path.join(leaseDir, "active-sidecar.json");

    const lease1 = new SidecarLease({ leasePath, pollIntervalMs: 500 });
    lease1.acquire();
    assert.equal(lease1.isOwner(), true);

    let lostCount = 0;
    lease1.watchOwnership(() => {
      lostCount++;
    });

    const lease2 = new SidecarLease({ leasePath, pollIntervalMs: 500 });
    lease2.acquire();
    assert.equal(lease2.isOwner(), true);
    assert.equal(lease1.isOwner(), false, "第二个 SidecarLease 抢占后旧实例必须立刻失去所有权");

    // 等待 fs.watch 或短轮询触发 onLost
    await new Promise((r) => setTimeout(r, 120));
    lease1._notifyLostIfNeeded();
    assert.equal(lostCount, 1, "失锁回调必须触发且仅触发一次");
    lease1.stop();
    lease2.stop();

    // 连续 3 次 401 / ECONNREFUSED 触发受控自愈 + 10 分钟冷却锁防死循环
    let t = Date.parse("2026-11-30T11:00:00Z");
    const colDir = fs.mkdtempSync(path.join(tmpDir, "rt-heal-"));
    const cfgPath = path.join(colDir, "config.json");
    const stPath = path.join(colDir, "state.json");
    let healCalls = 0;

    const makeHostedCol = () =>
      new MemberLedgerCollector({
        configPath: cfgPath,
        defaultConfigPath: path.join(colDir, "config.default.json"),
        statePath: stPath,
        transcriptRoots: [],
        env: { ANTIGRAVITY_SIDECAR_WEB_PORT: "19999" },
        nowFn: () => t,
        fetchUserStatusImpl: async () => ({
          ok: false,
          statusCode: 401,
          code: "ECONNREFUSED",
          reason: "http_401",
          loggedIn: false,
          accountHash: "",
          accountMasked: "",
          accountTier: "",
        }),
        onSelfHealRequested: () => {
          healCalls++;
        },
      });

    const c1 = makeHostedCol();
    c1.saveConfig({ serverUrl: "https://demo.workers.dev", memberToken: "agf_heal_test_token_01" });
    await c1.tickAccountGuard(); // fail 1
    await c1.tickAccountGuard(); // fail 2
    assert.equal(healCalls, 0, "前 2 次失败不得触发自愈退出");
    const g3 = await c1.tickAccountGuard(); // fail 3
    assert.equal(g3.state, COLLECTION_STATES.PAUSED_IDENTITY_UNAVAILABLE);
    assert.equal(healCalls, 1, "连续第 3 次 401/ECONNREFUSED 必须触发受控自愈一次");

    // 2 分钟后宿主拉起新进程再次连续 3 次失败 -> 受 10 分钟冷却锁保护，绝不死循环重启
    t += 2 * 60 * 1000;
    const c2 = makeHostedCol();
    await c2.tickAccountGuard();
    await c2.tickAccountGuard();
    await c2.tickAccountGuard();
    assert.equal(healCalls, 1, "10 分钟冷却期内严禁重复触发自愈退出");
    assert.equal(c2.state.lsConnectionIssue?.coolingDown, true);

    // 超过 10 分钟后（+11 分钟）再次重启连续 3 次失败 -> 冷却解除允许再次自愈
    t += 11 * 60 * 1000;
    const c3 = makeHostedCol();
    await c3.tickAccountGuard();
    await c3.tickAccountGuard();
    await c3.tickAccountGuard();
    assert.equal(healCalls, 2, "满 10 分钟冷却后应重新允许一次受控自愈");
  });

  // 29 (Red-Team #12). v1.5.0 旧端兼容 + 多设备规则版本单调性 + 指纹算法一致 + 静态隐私零子进程红线扫描
  await test("compat:v150-legacy-client-and-multi-device-rule-version-monotonicity", async () => {
    // 1) Pure-JS SHA-256 (billing-engine) 与 Node crypto (collector) 指纹 100% 一致
    for (const email of ["Alice.Test@Gmail.com ", "a@b.co", "bruce771@example.org"]) {
      assert.equal(
        engineAccountHash(email),
        collectorAccountHash(email),
        `引擎与采集器对 ${email} 的账号短指纹必须 100% 一致`
      );
      assert.match(engineAccountHash(email), /^[0-9a-f]{20}$/);
    }
    assert.equal(maskEmailForLocalDisplay("alice.demo@example.com"), "ali***@example.com");
    assert.equal(maskEmailForLocalDisplay("ab@gmail.com"), "a***@gmail.com");

    // 2) v1.5.0 旧客户端不带 accountHash / deviceId 在 v1.6.0 服务端无缝运行
    let t = Date.parse("2026-11-30T12:00:00Z");
    const dbC = new DatabaseSync(":memory:");
    const storeC = new LedgerStore(wrapNodeSqliteAdapter(dbC), { nowFn: () => t });
    await storeC.ensureSchema(SCHEMA_SQL);
    const legacyMem = await storeC.createMember({ name: "旧版成员" });
    const multiDevMem = await storeC.createMember({ name: "多设备成员" });

    const legacyHb = await storeC.ingestHeartbeat(legacyMem.member_token, {
      clientVersion: "1.5.0",
      usageEvents: [{ id: "leg:s1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 15000, outputTokens: 1000, timestampMs: t }],
    });
    assert.equal(legacyHb.ok, true);
    assert.equal(legacyHb.acceptedEvents, 1, "未升级的 v1.5.0 旧客户端必须正常接收上报");

    // 3) 多设备同步状态 + confirmMemberRules 版本严格单调不回退
    await storeC.updateSettings({ pool_reserve_floor_pct: 15 }); // v2
    await storeC.updateSettings({ pool_reserve_floor_pct: 20 }); // v3
    const confV3 = await storeC.confirmMemberRules(multiDevMem.member_token, 3);
    assert.equal(confV3.acceptedRuleVersion, 3);
    const confOldV2 = await storeC.confirmMemberRules(multiDevMem.member_token, 2);
    assert.equal(confOldV2.acceptedRuleVersion, 3, "旧设备提交 v2 确认绝不得把已确认的 v3 回退");

    await storeC.ingestHeartbeat(multiDevMem.member_token, {
      clientVersion: "1.6.0",
      deviceId: "dev_aaa111222333",
      accountHash: engineAccountHash("multi@gmail.com"),
      collectionStatus: "active",
    });
    await storeC.ingestHeartbeat(multiDevMem.member_token, {
      clientVersion: "1.6.0",
      deviceId: "dev_bbb444555666",
      accountHash: engineAccountHash("other@gmail.com"),
      collectionStatus: "paused_account_mismatch",
    });

    const dashC = await storeC.getAdminDashboard(t);
    assert.equal(dashC.members.find((m) => m.id === legacyMem.id).isLegacyClient, true);
    const mMulti = dashC.members.find((m) => m.id === multiDevMem.id);
    assert.equal(mMulti.acceptedRuleVersion, 3);
    assert.equal(mMulti.onlineDeviceCount, 2, "应准确汇总同一成员的 2 台在线匿名设备");
    assert.equal(mMulti.devices.length, 2);

    // 4) 静态隐私与零子进程红线扫描（成员插件运行时绝不含 child_process / execFile / spawn / reg.exe / 凭据库读取）
    const pluginFiles = [
      path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "collector.mjs"),
      path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "main.mjs"),
      path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "update-service.mjs"),
    ];
    for (const fp of pluginFiles) {
      const src = fs.readFileSync(fp, "utf8");
      assert.ok(
        !/child_process|execFile|execSync|spawnSync|\bspawn\(|reg\.exe|CryptUnprotectData|keychain/i.test(src),
        `${path.basename(fp)} 违反零子进程/零凭据库安全红线`
      );
    }
  });

  // 30 (Total 29 tests). 实机回环 GetUserStatus（userTier 优先于 planName: "Pro"）+ 非回环拦截 + 零明文邮箱返回
  await test("collector:get-user-status-loopback-tier-priority-and-zero-plaintext-email", async () => {
    // 拦截非回环地址
    const blocked = await fetchLocalUserStatus({
      ANTIGRAVITY_LS_ADDRESS: "http://192.168.1.99:9000",
      ANTIGRAVITY_CSRF_TOKEN: "csrf_demo",
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "non_loopback_blocked");

    // 真实 127.0.0.1 HTTP 回环：planName 为 'Pro' 但 userTier 为 g1-ultra-tier -> 必须识别为 'ultra'
    const rawSecretEmail = "Ultra.Owner.Real@Gmail.com";
    const mockLs = http.createServer((req, res) => {
      if (req.headers["x-codeium-csrf-token"] !== "valid_csrf_123") {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          userStatus: {
            email: rawSecretEmail,
            userTier: { id: "g1-ultra-tier", name: "Google AI Ultra" },
            planStatus: { planInfo: { planName: "Pro" } },
          },
        })
      );
    });
    await new Promise((r) => mockLs.listen(0, "127.0.0.1", r));
    const lsPort = mockLs.address().port;
    try {
      const okRes = await fetchLocalUserStatus({
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "valid_csrf_123",
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.loggedIn, true);
      assert.equal(okRes.accountTier, "ultra", "必须以 userStatus.userTier 为主判据，不能被 planName:'Pro' 误导");
      assert.equal(okRes.accountHash, collectorAccountHash(rawSecretEmail));
      assert.equal(okRes.accountMasked, "ult***@gmail.com");
      assert.ok(!JSON.stringify(okRes).toLowerCase().includes(rawSecretEmail.toLowerCase()), "返回值严禁包含明文完整邮箱");

      const unauthRes = await fetchLocalUserStatus({
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "wrong_csrf",
      });
      assert.equal(unauthRes.ok, false);
      assert.equal(unauthRes.statusCode, 401);
    } finally {
      mockLs.close();
    }
  });

  // 30. 红队终审加固：D1 零全表扫描（EXPLAIN QUERY PLAN）+ 水位拉取中毫秒级切号拦截 + Pro 独立 Argon 封账
  await test("redteam:d1-zero-full-table-scan-and-mid-rpc-switch-and-argon-seal", async () => {
    let t = Date.parse("2026-12-05T10:00:00Z");
    const dbOpt = new DatabaseSync(":memory:");
    const storeOpt = new LedgerStore(wrapNodeSqliteAdapter(dbOpt), { nowFn: () => t });
    await storeOpt.ensureSchema(SCHEMA_SQL);

    // 验证冷启动第二次 ensureSchema 走 _internal_schema_ver 快速路径（仅 1 次查询，零 DDL）
    let execCount = 0;
    const origExec = storeOpt.db.exec.bind(storeOpt.db);
    storeOpt.db.exec = async (sql) => {
      execCount += 1;
      return await origExec(sql);
    };
    await storeOpt.ensureSchema(SCHEMA_SQL);
    assert.equal(execCount, 0, "已升级到最新版本的数据库在 Worker 冷启动时必须跳过重复 DDL");

    // 验证高频心跳核心 SQL 100% 走复合索引（EXPLAIN QUERY PLAN 零 SCAN 全表扫描）
    const plansToCheck = [
      {
        label: "computeRecent5hStats",
        sql: `SELECT member_id, pool_key, SUM(weighted_units) AS total_units, SUM(request_count) AS reqs
                FROM usage_reports
               WHERE slice_start_ms >= ?
                 AND (CASE WHEN event_ts_ms > 0 THEN event_ts_ms ELSE slice_start_ms END) >= ?
               GROUP BY +member_id, +pool_key`,
        params: [t - 5 * 3600 * 1000 - 300_000, t - 5 * 3600 * 1000],
      },
      {
        label: "peerAllocsByPoolWeek",
        sql: `SELECT member_id, pool_key, SUM(attributed_pct) AS total_pct
                FROM slice_allocations
               WHERE (pool_key = 'gemini' AND week_bucket = ?) OR (pool_key = '3p' AND week_bucket = ?)
               GROUP BY +member_id, +pool_key`,
        params: ["rst_2026-12-10T00:00:00Z", "rst_2026-12-10T00:00:00Z"],
      },
      {
        label: "recentMemberAllocations",
        sql: `SELECT id, pool_key FROM slice_allocations WHERE member_id = ? ORDER BY created_at DESC LIMIT 20`,
        params: ["owner_self"],
      },
      {
        label: "insertAlertDedup",
        sql: `SELECT id FROM alerts WHERE kind = ? AND pool_key = ? AND member_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`,
        params: ["blackhole_warn", "gemini", "", "2026-12-05T09:30:00.000Z"],
      },
    ];
    for (const q of plansToCheck) {
      const planRows = dbOpt.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params);
      const detailText = planRows.map((r) => String(r.detail || "")).join(" | ");
      assert.ok(!/\bSCAN\s+(usage_reports|slice_allocations|alerts)\b/i.test(detailText), `${q.label} 不得触发全表扫描: ${detailText}`);
      assert.ok(/\bSEARCH\b/i.test(detailText), `${q.label} 必须命中索引 SEARCH: ${detailText}`);
    }

    // 验证 Pro 独立 Argon 桶开启时，被排除的 Argon 记录会被封账为负快照 ID（不残留 NULL）
    const d0 = await storeOpt.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const proMem = await storeOpt.createMember({ name: "Pro成员", initialBalanceFen: 1000 });
    await storeOpt.ingestHeartbeat(own.memberToken, {
      accountHash: collectorAccountHash("owner.pro@example.com"),
      accountTier: "pro",
      hasSeparateArgonPool: true,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 90, resetAt: "2026-12-10T00:00:00Z", capturedAtMs: t }],
    });
    t += 60_000;
    await storeOpt.ingestHeartbeat(proMem.member_token, {
      usageEvents: [
        { id: "argon_step:s1", modelName: "gemini-4-argon-high", uncachedInputTokens: 50000, outputTokens: 5000, timestampMs: t },
      ],
    });
    t += 60_000;
    await storeOpt.ingestHeartbeat(own.memberToken, {
      accountHash: collectorAccountHash("owner.pro@example.com"),
      accountTier: "pro",
      hasSeparateArgonPool: true,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 89, resetAt: "2026-12-10T00:00:00Z", capturedAtMs: t }],
    });
    const argonRow = await storeOpt.db.first("SELECT settled_snapshot_id FROM usage_reports WHERE member_id = ?", [proMem.id]);
    assert.ok(Number(argonRow?.settled_snapshot_id) < 0, "Pro 独立 Argon 桶下被跳过的记录必须以负快照 ID 封账");

    // 验证水位 RPC 执行瞬间发生毫秒级切号（GetUserStatus 事前为 A，RetrieveUserQuotaSummary 返回 B 的 100%，事后复核变为 B）-> 客户端原子丢弃快照
    let receivedQuotas = [];
    const mockSrv = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        if (Array.isArray(body.quotaSnapshots) && body.quotaSnapshots.length > 0) {
          receivedQuotas.push(...body.quotaSnapshots);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, member: { id: "owner_self", role: "owner", pricing: { ruleVersion: 1 } } }));
      });
    });
    await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
    const srvPort = mockSrv.address().port;
    try {
      const workMid = path.join(tmpDir, "rt-mid-rpc");
      fs.mkdirSync(workMid, { recursive: true });
      const cfgMid = path.join(workMid, "config.json");
      const hashA = collectorAccountHash("family.a@example.com");
      const hashB = collectorAccountHash("personal.b@example.com");
      fs.writeFileSync(
        cfgMid,
        JSON.stringify({
          serverUrl: `http://127.0.0.1:${srvPort}`,
          memberToken: "agf_mid_rpc_token",
          boundAccountHash: hashA,
          boundAccountMasked: "fam***@example.com",
        }),
        "utf8"
      );
      let userCallIdx = 0;
      const colMid = new MemberLedgerCollector({
        configPath: cfgMid,
        defaultConfigPath: path.join(workMid, "config.default.json"),
        statePath: path.join(workMid, "state.json"),
        transcriptRoots: [workMid],
        fetchUserStatusImpl: async () => {
          userCallIdx += 1;
          // 第 1 次（tickAccountGuard）在 A 号，第 2 次（水位拉取后原子复核）已切到 B 号
          return userCallIdx === 1
            ? { ok: true, loggedIn: true, accountHash: hashA, accountMasked: "fam***@example.com", accountTier: "ultra" }
            : { ok: true, loggedIn: true, accountHash: hashB, accountMasked: "per***@example.com", accountTier: "pro" };
        },
        fetchQuotaImpl: async () => ({
          ok: true,
          hasSeparateArgonPool: true,
          snapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 100, resetAt: "2026-12-09T00:00:00Z", capturedAtMs: Date.now() }],
        }),
      });
      await colMid.syncOnce();
      assert.equal(receivedQuotas.length, 0, "水位拉取瞬间发生切号时，客户端后置原子复核必须丢弃快照");
    } finally {
      mockSrv.close();
    }
  });

  // 31. 回归测试：90s 无变化心跳不得截断 4.5~6 分钟官方刷新周期内的历史未结算记录（3P 零误报 + Gemini 多人公平分摊 + 零全表扫描）
  await test("billing:no-change-90s-snapshots-never-truncate-unsettled-usage-window", async () => {
    let t = Date.parse("2026-11-29T10:00:00Z");
    const dbLag = new DatabaseSync(":memory:");
    const storeLag = new LedgerStore(wrapNodeSqliteAdapter(dbLag), { nowFn: () => t });
    await storeLag.ensureSchema(SCHEMA_SQL);
    await storeLag.updateSettings({
      ledger_mode: "prepaid",
      gemini_fen_per_weekly_pct: 100,
      third_party_fen_per_weekly_pct: 180,
      blackhole_min_single_drop_pct: 0.5,
      blackhole_warn_missing_pct: 5.0,
    });
    const d0 = await storeLag.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const memA = await storeLag.createMember({ name: "成员甲", initialBalanceFen: 2000 });
    const memB = await storeLag.createMember({ name: "成员乙", initialBalanceFen: 2000 });
    await storeLag.confirmMemberRules(memA.member_token);
    await storeLag.confirmMemberRules(memB.member_token);

    // 验证 settleWeeklyDrop 核心查询命中 idx_usage_reports_unsettled（零全表扫描）
    const settlePlan = dbLag
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT u.id, u.member_id, m.role, u.weighted_units
           FROM usage_reports u
           JOIN members m ON m.id = u.member_id
          WHERE u.pool_key = ?
            AND u.settled_snapshot_id IS NULL
            AND u.slice_start_ms >= ?
            AND u.slice_start_ms <= ?`
      )
      .all("3p", t - 7 * 24 * 3600 * 1000, t);
    const settlePlanText = settlePlan.map((r) => String(r.detail || "")).join(" | ");
    assert.ok(!/\bSCAN\s+usage_reports\b/i.test(settlePlanText), `settleWeeklyDrop 不得全表扫描 usage_reports: ${settlePlanText}`);
    assert.ok(/idx_usage_reports_unsettled/i.test(settlePlanText), `settleWeeklyDrop 必须命中 idx_usage_reports_unsettled: ${settlePlanText}`);

    const resetGem = "2026-12-03T07:02:12Z";
    const reset3p = "2026-12-02T18:32:03Z";

    // 1) 基线快照：Gemini 50.0%，3P 10.0%
    await storeLag.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 50.0, resetAt: resetGem, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 10.0, resetAt: reset3p, capturedAtMs: t },
      ],
    });

    // 2) 模拟真实场景：官方 4.5 分钟才刷新一次水位，中间两次 90s 心跳水位无变化
    //    t+60s: 组长跑 4 步 Claude（总计 ~800k 等效单位），成员甲跑 1 步 Gemini（100k 等效单位）
    t += 60_000;
    await storeLag.ingestHeartbeat(own.memberToken, {
      usageEvents: [
        { id: "c3p:s1", modelName: "claude-opus-5-5-high", uncachedInputTokens: 20000, cacheReadTokens: 400000, outputTokens: 15000, timestampMs: t - 30_000 },
        { id: "c3p:s2", modelName: "claude-opus-5-5-high", uncachedInputTokens: 20000, cacheReadTokens: 400000, outputTokens: 15000, timestampMs: t - 10_000 },
      ],
    });
    await storeLag.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "ga:s1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: t - 5000 }, // 100k wu
      ],
    });

    //    t+90s: 第一次无变化心跳（50.0% / 10.0%）
    t += 30_000;
    await storeLag.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 50.0, resetAt: resetGem, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 10.0, resetAt: reset3p, capturedAtMs: t },
      ],
    });

    //    t+150s: 组长再跑 2 步 Claude，成员乙跑 1 步 Gemini（100k 等效单位）
    t += 60_000;
    await storeLag.ingestHeartbeat(own.memberToken, {
      usageEvents: [
        { id: "c3p:s3", modelName: "claude-opus-5-5-high", uncachedInputTokens: 20000, cacheReadTokens: 400000, outputTokens: 15000, timestampMs: t - 15_000 },
        { id: "c3p:s4", modelName: "claude-opus-5-5-high", uncachedInputTokens: 20000, cacheReadTokens: 400000, outputTokens: 15000, timestampMs: t - 5000 },
      ],
    });
    await storeLag.ingestHeartbeat(memB.member_token, {
      usageEvents: [
        { id: "gb:s1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: t - 5000 }, // 100k wu
      ],
    });

    //    t+180s: 第二次无变化心跳（50.0% / 10.0%）
    t += 30_000;
    await storeLag.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 50.0, resetAt: resetGem, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 10.0, resetAt: reset3p, capturedAtMs: t },
      ],
    });

    //    t+240s: 组长跑 1 步轻量 Claude（仅 80k 等效单位，若旧 Bug 丢掉前 4 步就会卡死防背锅上限！）+ 1 步 Gemini（200k 等效单位）
    t += 60_000;
    await storeLag.ingestHeartbeat(own.memberToken, {
      usageEvents: [
        { id: "c3p:s5", modelName: "claude-opus-5-5-high", uncachedInputTokens: 5000, cacheReadTokens: 300000, outputTokens: 1250, timestampMs: t - 5000 },
        { id: "go:s1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 120000, outputTokens: 20000, timestampMs: t - 5000 }, // 200k wu
      ],
    });

    //    t+270s (4.5min): 官方水位终于刷新！Gemini 50% -> 48% (-2%)，3P 10% -> 5% (-5%)
    t += 30_000;
    await storeLag.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 48.0, resetAt: resetGem, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 5.0, resetAt: reset3p, capturedAtMs: t },
      ],
    });

    // 3) 模拟收尾空窗：组长在 t+300s 跑完最后 2 步 Claude 后停手，官方在 t+540s（经历 2 次无变化心跳后）才把最后 5% 扣到 0%
    t += 30_000;
    await storeLag.ingestHeartbeat(own.memberToken, {
      usageEvents: [
        { id: "c3p:s6", modelName: "claude-opus-5-5-high", uncachedInputTokens: 20000, cacheReadTokens: 400000, outputTokens: 20000, timestampMs: t - 10_000 },
        { id: "c3p:s7", modelName: "claude-opus-5-5-high", uncachedInputTokens: 20000, cacheReadTokens: 400000, outputTokens: 20000, timestampMs: t - 2000 },
      ],
    });
    for (let i = 0; i < 2; i++) {
      t += 90_000;
      await storeLag.ingestHeartbeat(own.memberToken, {
        quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 5.0, resetAt: reset3p, capturedAtMs: t }],
      });
    }
    t += 90_000; // 官方收尾掉量 5.0% -> 0.0%
    await storeLag.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 0.0, resetAt: reset3p, capturedAtMs: t }],
    });

    const dashFinal = await storeLag.getAdminDashboard(t);
    const ownAfter = dashFinal.members.find((m) => m.id === own.id);
    const memAAfter = dashFinal.members.find((m) => m.id === memA.id);
    const memBAfter = dashFinal.members.find((m) => m.id === memB.id);

    assert.equal(ownAfter.week.thirdPartyPct, 10.0, "3P 全部 10.0% 真实消耗必须 100% 归入组长，绝不得被无变化心跳截断");
    assert.equal(
      dashFinal.alerts.filter((a) => a.kind.startsWith("blackhole")).length,
      0,
      "真实完整上报的消耗历经多次 90s 无变化心跳后绝不得误报黑洞预警"
    );
    assert.equal(memAAfter.week.geminiPct, 0.5, "成员甲在 3 分钟前的 Gemini 用量必须准确分摊 25%（0.5%）");
    assert.equal(memBAfter.week.geminiPct, 0.5, "成员乙在 2 分钟前的 Gemini 用量必须准确分摊 25%（0.5%）");
    assert.equal(ownAfter.week.geminiPct, 1.0, "组长的 Gemini 用量应分摊 50%（1.0%）");

    const unsettledCnt = await storeLag.db.first("SELECT COUNT(*) AS cnt FROM usage_reports WHERE settled_snapshot_id IS NULL");
    assert.equal(Number(unsettledCnt.cnt), 0, "所有已覆盖的 3P 与 Gemini 记录均须完成结账，零滞留孤儿行");
  });

  // 32. D1 读耗压降核心验证：预汇总表（usage_slice_rollups / member_week_totals）精确对齐、幂等重放、跨切片边界毫秒精确与 v161->v162 并发回填
  await test("perf:d1-materialized-rollups-parity-idempotency-boundary-and-upgrade-backfill", async () => {
    let t = Date.parse("2026-11-30T05:00:00Z"); // 提前启用禁用 3P 规则，使 06:03:00Z 事件处于规则生效后
    const dbR = new DatabaseSync(":memory:");
    const storeR = new LedgerStore(wrapNodeSqliteAdapter(dbR), { nowFn: () => t });
    await storeR.ensureSchema(SCHEMA_SQL);
    await storeR.updateSettings({
      ledger_mode: "prepaid",
      restrict_3p_for_members: true,
      gemini_fen_per_weekly_pct: 100,
      third_party_fen_per_weekly_pct: 180,
    });
    t = Date.parse("2026-11-30T10:02:30Z"); // 刻意选在 5 分钟切片 [10:00, 10:05) 正中，测试跨切片边界

    // 1) EXPLAIN QUERY PLAN 验证所有新预汇总查询 100% 走主键索引 SEARCH、零 SCAN（v1.7.0 含 group_id 前导键）
    const rollupPlans = [
      {
        label: "recent5hRollups",
        sql: `SELECT member_id, pool_key, SUM(weighted_units) AS total_units, SUM(request_count) AS reqs
                FROM usage_slice_rollups
               WHERE group_id = 'default' AND pool_key IN ('gemini', '3p') AND slice_start_ms > ?
               GROUP BY +member_id, +pool_key`,
        params: [t - 5 * 3600 * 1000],
      },
      {
        label: "recent5hBoundarySlice",
        sql: `SELECT member_id, pool_key, SUM(weighted_units) AS total_units, SUM(request_count) AS reqs
                FROM usage_reports
               WHERE group_id = 'default' AND slice_start_ms = ? AND pool_key IN ('gemini', '3p')
                 AND (CASE WHEN event_ts_ms > 0 THEN event_ts_ms ELSE slice_start_ms END) >= ?
               GROUP BY +member_id, +pool_key`,
        params: [Math.floor((t - 5 * 3600 * 1000) / 300_000) * 300_000, t - 5 * 3600 * 1000],
      },
      {
        label: "cycle3pRollups",
        sql: `SELECT member_id, SUM(request_count) AS reqs
                FROM usage_slice_rollups
               WHERE group_id = 'default' AND pool_key = '3p' AND slice_start_ms > ?
               GROUP BY +member_id`,
        params: [t - 7 * 24 * 3600 * 1000],
      },
      {
        label: "memberWeekTotals",
        sql: `SELECT member_id, pool_key, attributed_pct, charge_fen, weighted_units
                FROM member_week_totals
               WHERE group_id = 'default'
                 AND ((pool_key = 'gemini' AND week_bucket = ?) OR (pool_key = '3p' AND week_bucket = ?))`,
        params: ["rst_2026-12-03T15:02:00Z", "rst_2026-12-03T02:32:00Z"],
      },
    ];
    for (const q of rollupPlans) {
      const planRows = dbR.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params);
      const detailText = planRows.map((r) => String(r.detail || "")).join(" | ");
      assert.ok(!/\bSCAN\s+(usage_slice_rollups|member_week_totals|usage_reports)\b/i.test(detailText), `${q.label} 不得全表扫描: ${detailText}`);
      assert.ok(/\bSEARCH\b/i.test(detailText), `${q.label} 必须命中主键/索引 SEARCH: ${detailText}`);
    }

    const d0 = await storeR.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const memA = await storeR.createMember({ name: "组员甲", initialBalanceFen: 5000 });
    await storeR.confirmMemberRules(memA.member_token);

    // 2) 边界毫秒精度测试：5 小时截断点为 05:02:30Z，同处 [05:00, 05:05) 切片内：
    //    - 05:01:00Z（截断点前 90s）必须被排除；
    //    - 05:03:00Z（截断点后 30s）必须被计入；
    //    - 08:10:00Z（后续完整切片内多条事件）走 usage_slice_rollups 汇总
    const resetGem = "2026-12-07T10:02:30Z";
    const reset3p = "2026-12-07T06:02:30Z"; // 本 3P 周期起点 = 2026-11-30T06:02:30Z（落在 [06:00, 06:05) 中间）
    const evsOwner = [
      { id: "o_before_5h", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 900000, outputTokens: 100000, timestampMs: Date.parse("2026-11-30T05:01:00Z") },
      { id: "o_after_5h", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: Date.parse("2026-11-30T05:03:00Z") }, // 100k wu
      { id: "o_full_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: Date.parse("2026-11-30T08:10:10Z") },   // 100k wu
      { id: "o_full_2", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: Date.parse("2026-11-30T08:12:40Z") },   // 100k wu (同切片)
    ];
    const evsMemA = [
      { id: "a_full_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: Date.parse("2026-11-30T08:11:00Z") },   // 100k wu
      // 3P 边界测试：06:01:00Z 在本 3P 周期起点前，不得算本周期 3P 违规！
      { id: "a_3p_old_cycle", modelName: "claude-opus-5-5-high", uncachedInputTokens: 10000, outputTokens: 1000, timestampMs: Date.parse("2026-11-30T06:01:00Z") },
    ];

    // 首次提交 + 模拟网络抖动重复提交完全相同的批次（验证幂等不双算！）
    await storeR.ingestHeartbeat(own.memberToken, {
      usageEvents: evsOwner,
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 90.0, resetAt: resetGem, capturedAtMs: t - 120_000 },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 80.0, resetAt: reset3p, capturedAtMs: t - 120_000 },
      ],
    });
    await storeR.ingestHeartbeat(own.memberToken, { usageEvents: evsOwner }); // 重复重放
    await storeR.ingestHeartbeat(memA.member_token, { usageEvents: evsMemA });
    await storeR.ingestHeartbeat(memA.member_token, { usageEvents: evsMemA }); // 重复重放

    // 触发 3 次连续周掉量（每次 -1%），验证 member_week_totals 多次累加与 slice_allocations 完全一致
    for (let step = 1; step <= 3; step++) {
      t += 60_000;
      await storeR.ingestHeartbeat(own.memberToken, {
        usageEvents: [
          { id: `o_drop_${step}_1`, modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: t - 5000 },
          { id: `o_drop_${step}_2`, modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: t - 2000 },
        ],
      });
      await storeR.ingestHeartbeat(memA.member_token, {
        usageEvents: [
          { id: `a_drop_${step}_1`, modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 120000, outputTokens: 20000, timestampMs: t - 3000 },
        ],
      });
      await storeR.ingestHeartbeat(own.memberToken, {
        quotaSnapshots: [
          { poolKey: "gemini", windowKey: "weekly", remainingPct: 90.0 - step * 1.0, resetAt: resetGem, capturedAtMs: t },
        ],
      });
    }

    // 对比 member_week_totals 与 slice_allocations 原始 SUM：必须完全一致，且每人每池仅占 1 行！
    const mwtCnt = await storeR.db.first("SELECT COUNT(*) AS cnt FROM member_week_totals");
    const allocCnt = await storeR.db.first("SELECT COUNT(*) AS cnt FROM slice_allocations");
    assert.equal(Number(mwtCnt.cnt), 2, "2 位成员在 gemini 池的周期总计表只能有 2 行");
    assert.equal(Number(allocCnt.cnt), 6, "3 次掉量 × 2 人应产生 6 条明细，但总计表仍恒为 2 行");

    const selfA = await storeR.getMemberSelfView(memA.id, t);
    const rawSumA = await storeR.db.first(
      "SELECT SUM(attributed_pct) AS pct, SUM(charge_fen) AS fen FROM slice_allocations WHERE member_id = ? AND pool_key = 'gemini'",
      [memA.id]
    );
    assert.equal(selfA.weekSummary.geminiPct, Math.round(Number(rawSumA.pct) * 100) / 100, "member_week_totals 百分比必须与明细求和完全一致");
    assert.equal(selfA.weekSummary.geminiChargeFen, Math.round(Number(rawSumA.fen)), "member_week_totals 扣费金额必须与明细求和完全一致");
    assert.equal(selfA.usageRules.poolRestriction.thirdPartyViolated, false, "落在 3P 新周期边界前 90s 的旧 3P 记录绝不得误判为本周期 3P 违规");
    assert.equal(selfA.peers.find((p) => p.isSelf)?.poolViolated, false, "peers 列表同理不得误判边界前旧 3P 记录");

    // 紧接着补入一条落在 3P 新周期边界后 30s（同处 [06:00, 06:05) 切片内）的真实 3P 记录 -> 必须立刻精准触发违规！
    await storeR.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_3p_new_cycle", modelName: "claude-opus-5-5-high", uncachedInputTokens: 10000, outputTokens: 1000, timestampMs: Date.parse("2026-11-30T06:03:00Z") },
      ],
    });
    const selfAAfter3p = await storeR.getMemberSelfView(memA.id, t);
    assert.equal(selfAAfter3p.usageRules.poolRestriction.thirdPartyViolated, true, "边界后 30s 的本周期 3P 记录必须精准识别为违规");
    assert.equal(selfAAfter3p.usageRules.poolRestriction.recent3pRequests, 1, "同切片内仅计入边界后 1 次请求，不混入边界前 1 次旧请求");
    assert.equal(selfAAfter3p.peers.find((p) => p.isSelf)?.poolViolated, true, "peers 列表同步识别本周期 3P 违规");

    // 校验 5 小时占比：05:01:00Z 的 900k+ 巨头事件被精确剔除！
    const tCheck = Date.parse("2026-11-30T10:02:30Z");
    const h5AtBoundary = await storeR.computeRecent5hStats(tCheck);
    const own5h = h5AtBoundary.shareMap.get(own.id);
    const memA5h = h5AtBoundary.shareMap.get(memA.id);
    // 05:03(100k) + 08:10(100k) + 08:12(100k) = 300k for owner; 08:11(100k) = 100k for memA (+ drop steps happened after 10:02:30Z, wait: they have slice_start_ms >= 10:00 so also in > boundarySliceMs)
    // 验证 usage_slice_rollups 与 usage_reports 原始求和 100% 吻合（防幂等重放双算）
    const rawReqs = await storeR.db.first("SELECT SUM(request_count) AS c, SUM(weighted_units) AS u FROM usage_reports");
    const rollReqs = await storeR.db.first("SELECT SUM(request_count) AS c, SUM(weighted_units) AS u FROM usage_slice_rollups");
    assert.equal(Number(rollReqs.c), Number(rawReqs.c), "重复重放心跳后 usage_slice_rollups 请求数必须与 usage_reports 完全一致");
    assert.ok(Math.abs(Number(rollReqs.u) - Number(rawReqs.u)) < 1e-6, "usage_slice_rollups 加权单位必须与 usage_reports 完全一致");
    assert.ok(own5h.geminiSharePct < 80, `05:01:00Z 超窗巨头事件必须被精确排除（实测组长占比 ${own5h.geminiSharePct}%）`);
    assert.ok(memA5h.geminiSharePct > 20, `有效窗内成员甲占比应显著大于 20%（实测 ${memA5h.geminiSharePct}%）`);

    // 3) 验证 v161 -> v162 原地升级回填 & 并发重复回填 100% 幂等不双算
    await storeR.db.run("DELETE FROM usage_slice_rollups");
    await storeR.db.run("DELETE FROM member_week_totals");
    await storeR.db.run("UPDATE settings SET value = '161' WHERE key = '_internal_schema_ver'");
    await storeR.ensureSchema(SCHEMA_SQL);
    // 模拟另一并发冷启动再次触发 v161->v162 回填
    await storeR.db.run("UPDATE settings SET value = '161' WHERE key = '_internal_schema_ver'");
    await storeR.ensureSchema(SCHEMA_SQL);

    const rollAfterBackfill = await storeR.db.first("SELECT SUM(request_count) AS c, SUM(weighted_units) AS u FROM usage_slice_rollups");
    const mwtAfterBackfill = await storeR.db.first("SELECT SUM(attributed_pct) AS pct, SUM(charge_fen) AS fen FROM member_week_totals");
    const rawAllocTotal = await storeR.db.first("SELECT SUM(attributed_pct) AS pct, SUM(charge_fen) AS fen FROM slice_allocations");
    assert.equal(Number(rollAfterBackfill.c), Number(rawReqs.c), "v161->v162 重复并发回填后 usage_slice_rollups 绝不得双算");
    assert.ok(Math.abs(Number(mwtAfterBackfill.pct) - Number(rawAllocTotal.pct)) < 1e-6, "v161->v162 重复并发回填后 member_week_totals 百分比绝不得双算");
    assert.equal(Number(mwtAfterBackfill.fen), Number(rawAllocTotal.fen), "v161->v162 重复并发回填后 member_week_totals 费用绝不得双算");

    // 4) 验证 maybePruneOldData 同步清理 30 天前的 usage_slice_rollups
    const futureMs = t + 35 * 24 * 3600 * 1000;
    await storeR.maybePruneOldData(futureMs);
    const remainingRollups = await storeR.db.first("SELECT COUNT(*) AS cnt FROM usage_slice_rollups");
    assert.equal(Number(remainingRollups.cnt), 0, "超过 30 天的 usage_slice_rollups 必须随定期清理一并回收");
  });

  // 33. 回归测试：官服同周期回弹（如 +2.53%，reset_at 未变）绝不误判重置或发假 -80% 黑洞告警 + 单调最低水位线杜绝锯齿重复扣费 + v162->v163 自动回填最低水位
  await test("billing:same-cycle-quota-rebound-never-false-resets-and-low-water-prevents-sawtooth-overbilling", async () => {
    const resetW1 = "2026-12-03T07:02:12Z";
    const resetW2 = "2026-12-10T07:02:12Z";

    // 1) 纯函数 evaluateQuotaDelta 断言：同 reset_at 上涨 +2.53% / +8% 均判为 isRebound 而非 isReset
    const dRebound = evaluateQuotaDelta(16.88, 19.41, resetW1, resetW1, { lowWaterPct: 16.88 });
    assert.equal(dRebound.isReset, false, "reset_at 未变时 +2.53% 回弹绝不得误判为周期重置");
    assert.equal(dRebound.isRebound, true, "同周期水位回升应标为 isRebound");
    assert.equal(dRebound.dropPct, 0);
    assert.equal(dRebound.postResetDropPct, 0);

    const dInsideBuffer = evaluateQuotaDelta(19.41, 17.5, resetW1, resetW1, { lowWaterPct: 16.88 });
    assert.equal(dInsideBuffer.dropPct, 0, "在最低水位线 16.88% 上方的回落不得重复扣费");

    const dBreakLow = evaluateQuotaDelta(17.5, 16.0, resetW1, resetW1, { lowWaterPct: 16.88 });
    assert.equal(dBreakLow.dropPct, 0.88, "跌破最低水位线时仅应结算 16.88 - 16.00 = 0.88% 净新增掉量");

    const dRealReset = evaluateQuotaDelta(16.0, 92.0, resetW1, resetW2, { lowWaterPct: 16.0 });
    assert.equal(dRealReset.isReset, true, "reset_at 推进 7 天必须识别为真正官方重置");
    assert.equal(dRealReset.postResetDropPct, 8.0);

    // 2) 全链路端到端锯齿回弹测试（100% 复现线上 16.88% -> 19.41% 场景）
    let t = Date.parse("2026-11-30T10:00:00Z");
    const dbW = new DatabaseSync(":memory:");
    const storeW = new LedgerStore(wrapNodeSqliteAdapter(dbW), { nowFn: () => t });
    await storeW.ensureSchema(SCHEMA_SQL);
    await storeW.updateSettings({
      ledger_mode: "prepaid",
      gemini_fen_per_weekly_pct: 100,
      blackhole_warn_missing_pct: 5.0,
      blackhole_critical_missing_pct: 15.0,
    });
    const d0 = await storeW.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const mem = await storeW.createMember({ name: "组员丙", initialBalanceFen: 5000 });
    await storeW.confirmMemberRules(mem.member_token);

    // 基线 20.00%
    await storeW.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 20.0, resetAt: resetW1, capturedAtMs: t }],
    });

    // 正常下跌 20.00% -> 16.88%（净掉 3.12%，双方各占 50%）
    t += 90_000;
    await storeW.ingestHeartbeat(own.memberToken, {
      usageEvents: [{ id: "saw_o1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 600000, outputTokens: 100000, timestampMs: t - 20_000 }],
    });
    await storeW.ingestHeartbeat(mem.member_token, {
      usageEvents: [{ id: "saw_m1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 600000, outputTokens: 100000, timestampMs: t - 10_000 }],
    });
    await storeW.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 16.88, resetAt: resetW1, capturedAtMs: t }],
    });

    // 复现真实事故：90s 后官服回弹 16.88% -> 19.41%（+2.53%，reset_at 未变！）
    t += 90_000;
    await storeW.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 19.41, resetAt: resetW1, capturedAtMs: t }],
    });

    const dashAfterRebound = await storeW.getAdminDashboard(t);
    assert.equal(
      dashAfterRebound.alerts.filter((a) => a.kind === "quota_reset" || a.kind.startsWith("blackhole")).length,
      0,
      "同 reset_at 回弹 +2.53% 绝不得触发 quota_reset 或 -80.59% 假黑洞告警"
    );

    // 锯齿回落仍在 16.88% 上方（19.41% -> 17.50%）：不得重复扣费，且期间上报的 Token 留在未结算池等待真正破新低
    t += 90_000;
    await storeW.ingestHeartbeat(mem.member_token, {
      usageEvents: [{ id: "saw_m2", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 600000, outputTokens: 100000, timestampMs: t - 10_000 }],
    });
    await storeW.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 17.5, resetAt: resetW1, capturedAtMs: t }],
    });
    const memAfterBuffer = (await storeW.getAdminDashboard(t)).members.find((m) => m.id === mem.id);
    assert.equal(memAfterBuffer.week.geminiPct, 1.56, "最低水位线 16.88% 上方波动绝不得新增任何百分比扣费");

    // 真正突破新低（17.50% -> 16.00%）：只结算净新增 16.88 - 16.00 = 0.88% 给期间活跃的组员丙！
    t += 90_000;
    await storeW.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 16.0, resetAt: resetW1, capturedAtMs: t }],
    });
    const dashAfterBreak = await storeW.getAdminDashboard(t);
    const ownFinal = dashAfterBreak.members.find((m) => m.id === own.id);
    const memFinal = dashAfterBreak.members.find((m) => m.id === mem.id);
    assert.equal(ownFinal.week.geminiPct, 1.56, "组长本周期保持 1.56%");
    assert.equal(memFinal.week.geminiPct, 2.44, "组员丙仅结算 1.56% + 净新增 0.88% = 2.44%");
    assert.equal(
      Math.round((ownFinal.week.geminiPct + memFinal.week.geminiPct) * 100) / 100,
      4.0,
      "全组总占比恒精确等于 20.00% - 16.00% = 4.00%，彻底根除锯齿超收"
    );

    // 3) 验证 v162 -> v170 原地升级自动从既有 pool_snapshots 回填本周期最低水位线
    await storeW.db.run("DELETE FROM group_settings WHERE group_id = 'default' AND key = '_internal_cycle_watermarks'");
    await storeW.db.run("DELETE FROM settings WHERE key = '_internal_cycle_watermarks'");
    await storeW.db.run("UPDATE settings SET value = '162' WHERE key = '_internal_schema_ver'");
    // 模拟升级前最新快照已回弹到 18.50%，但历史低点是 16.00%
    t += 90_000;
    await storeW.db.run(
      "INSERT INTO pool_snapshots (group_id, pool_key, window_key, remaining_pct, reset_at, reporter_member_id, captured_at_ms, account_hash) VALUES ('default', 'gemini', 'weekly', 18.5, ?, ?, ?, '')",
      [resetW1, own.id, t]
    );
    await storeW.ensureSchema(SCHEMA_SQL);
    const seededRow = await storeW.db.first(
      "SELECT value FROM group_settings WHERE group_id = 'default' AND key = '_internal_cycle_watermarks'"
    );
    const seededObj = JSON.parse(seededRow.value);
    assert.equal(seededObj.gemini.minRemainingPct, 16.0, "v162->v170 迁移必须自动识别出历史最低水位 16.0% 而非回弹后的 18.5%");

    // 4) 验证真正跨周重置（reset_at 推进 7 天，自然窗口双帧确认）后最低水位线正确重置并正常结算新周消耗
    t = Date.parse("2026-12-03T07:10:00Z");
    await storeW.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 99.5, resetAt: resetW2, capturedAtMs: t }],
    });
    t = Date.parse("2026-12-03T07:11:30Z");
    await storeW.ingestHeartbeat(mem.member_token, {
      usageEvents: [{ id: "saw_w2_m1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 600000, outputTokens: 100000, timestampMs: t - 30_000 }],
    });
    await storeW.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 97.5, resetAt: resetW2, capturedAtMs: t }],
    });
    const dashW2 = await storeW.getAdminDashboard(t);
    const memW2 = dashW2.members.find((m) => m.id === mem.id);
    assert.equal(memW2.week.geminiPct, 2.5, "真跨周重置后新周期首段消耗 2.5% 必须准确入账");
    const wmW2 = JSON.parse(
      (await storeW.db.first("SELECT value FROM group_settings WHERE group_id = 'default' AND key = '_internal_cycle_watermarks'")).value
    );
    assert.equal(wmW2.gemini.minRemainingPct, 97.5, "真跨周重置后最低水位线必须更新为新周期水位 97.5%");
  });

  // =========================================================================
  // v1.7.0 10 组红队对抗与架构验收测试（Tests 34 ~ 43）
  // =========================================================================

  // 34 (v1.7.0 #1). v163 -> v170 无损多组迁移 + 兼容 v1.5.0 / v1.6.0 原 member_token 免改 URL 路由
  await test("migration:v163-to-v170-lossless-multi-group-and-legacy-v150-v160-routing", async () => {
    let t = Date.parse("2026-12-01T16:00:00Z");
    const dbMig = new DatabaseSync(":memory:");
    const legacyV163Sql = `
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE members (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        member_token TEXT NOT NULL UNIQUE,
        balance_fen INTEGER NOT NULL DEFAULT 0,
        low_balance_fen INTEGER NOT NULL DEFAULT 200,
        status TEXT NOT NULL DEFAULT 'active',
        accepted_rule_version INTEGER NOT NULL DEFAULT 1,
        bound_account_hash TEXT NOT NULL DEFAULT '',
        bound_account_locked_by_admin INTEGER NOT NULL DEFAULT 0,
        account_tier TEXT NOT NULL DEFAULT '',
        collection_status TEXT NOT NULL DEFAULT 'active',
        devices_json TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '',
        last_seen_at TEXT,
        last_client_version TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE usage_reports (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        slice_start_ms INTEGER NOT NULL,
        event_ts_ms INTEGER NOT NULL DEFAULT 0,
        pool_key TEXT NOT NULL,
        model_name TEXT NOT NULL DEFAULT '',
        request_count INTEGER NOT NULL DEFAULT 0,
        uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        weighted_units REAL NOT NULL DEFAULT 0,
        settled_snapshot_id INTEGER DEFAULT NULL,
        reported_at TEXT NOT NULL
      );
      CREATE TABLE pool_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pool_key TEXT NOT NULL,
        window_key TEXT NOT NULL,
        remaining_pct REAL NOT NULL,
        reset_at TEXT,
        reporter_member_id TEXT,
        captured_at_ms INTEGER NOT NULL,
        account_hash TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE slice_allocations (
        id TEXT PRIMARY KEY,
        pool_key TEXT NOT NULL,
        slice_start_ms INTEGER NOT NULL,
        week_bucket TEXT NOT NULL,
        member_id TEXT NOT NULL,
        pool_drop_pct REAL NOT NULL,
        member_share_ratio REAL NOT NULL,
        attributed_pct REAL NOT NULL,
        weighted_units REAL NOT NULL,
        unit_price_fen_per_pct INTEGER NOT NULL DEFAULT 0,
        charge_fen INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE transactions (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        amount_fen INTEGER NOT NULL,
        balance_after_fen INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE alerts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        pool_key TEXT,
        member_id TEXT,
        missing_pct REAL NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        acknowledged INTEGER NOT NULL DEFAULT 0,
        qq_notified INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE rule_changes (
        id TEXT PRIMARY KEY,
        rule_version INTEGER NOT NULL,
        changed_fields_json TEXT NOT NULL,
        prev_summary TEXT NOT NULL,
        next_summary TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE usage_slice_rollups (
        pool_key TEXT NOT NULL,
        slice_start_ms INTEGER NOT NULL,
        member_id TEXT NOT NULL,
        weighted_units REAL NOT NULL DEFAULT 0,
        request_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (pool_key, slice_start_ms, member_id)
      );
      CREATE TABLE member_week_totals (
        pool_key TEXT NOT NULL,
        week_bucket TEXT NOT NULL,
        member_id TEXT NOT NULL,
        attributed_pct REAL NOT NULL DEFAULT 0,
        charge_fen INTEGER NOT NULL DEFAULT 0,
        weighted_units REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (pool_key, week_bucket, member_id)
      );
    `;
    dbMig.exec(legacyV163Sql);

    const nowIso = new Date(t).toISOString();
    const resetGem = "2026-12-08T14:08:00Z";
    const wbGem = "reset:2026-12-08";
    const hOwner = engineAccountHash("prod-owner@example.com");
    const hWay = engineAccountHash("prod-way@example.com");
    const hSizu = engineAccountHash("prod-sizu@example.com");

    const insSet = dbMig.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)");
    insSet.run("_internal_schema_ver", "163", nowIso);
    insSet.run("family_name", JSON.stringify("一号生产家庭组"), nowIso);
    insSet.run("ledger_mode", JSON.stringify("prepaid"), nowIso);
    insSet.run("quota_snapshot_authority", JSON.stringify("owner_only"), nowIso);
    insSet.run("rule_version", "4", nowIso);
    insSet.run("gemini_fen_per_weekly_pct", "100", nowIso);
    insSet.run(
      "_internal_cycle_watermarks",
      JSON.stringify({ gemini: { weekBucket: wbGem, resetAt: resetGem, resetAtMs: Date.parse(resetGem), minRemainingPct: 82.4 } }),
      nowIso
    );

    const insMem = dbMig.prepare(
      `INSERT INTO members (id, name, role, member_token, balance_fen, low_balance_fen, status, accepted_rule_version, bound_account_hash, bound_account_locked_by_admin, account_tier, collection_status, devices_json, note, last_seen_at, last_client_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 200, 'active', 4, ?, 0, 'ultra', 'active', '{}', '', ?, ?, ?, ?)`
    );
    insMem.run("owner_self", "组长(我自己)", "owner", "tok_mig_owner_170", 0, hOwner, nowIso, "1.6.0", nowIso, nowIso);
    insMem.run("mem_way", "waylandlee", "member", "tok_mig_way_170", 331, hWay, nowIso, "1.6.0", nowIso, nowIso);
    insMem.run("mem_sizu", "饲主", "member", "tok_mig_sizu_170", 889, hSizu, nowIso, "1.6.0", nowIso, nowIso);
    insMem.run("mem_yu", "余", "member", "tok_mig_yu_150", 500, "", nowIso, "1.5.0", nowIso, nowIso);

    dbMig.prepare(
      "INSERT INTO pool_snapshots (pool_key, window_key, remaining_pct, reset_at, reporter_member_id, captured_at_ms, account_hash) VALUES ('gemini', 'weekly', 82.4, ?, 'owner_self', ?, ?)"
    ).run(resetGem, t - 60_000, hOwner);
    dbMig.prepare(
      "INSERT INTO member_week_totals (pool_key, week_bucket, member_id, attributed_pct, charge_fen, weighted_units, updated_at) VALUES ('gemini', ?, 'mem_way', 6.69, 669, 12000, ?)"
    ).run(wbGem, nowIso);
    dbMig.prepare(
      "INSERT INTO member_week_totals (pool_key, week_bucket, member_id, attributed_pct, charge_fen, weighted_units, updated_at) VALUES ('gemini', ?, 'mem_sizu', 1.11, 111, 2000, ?)"
    ).run(wbGem, nowIso);
    dbMig.prepare(
      "INSERT INTO slice_allocations (id, pool_key, slice_start_ms, week_bucket, member_id, pool_drop_pct, member_share_ratio, attributed_pct, weighted_units, unit_price_fen_per_pct, charge_fen, created_at) VALUES ('a1', 'gemini', ?, ?, 'mem_way', 6.69, 1, 6.69, 12000, 100, 669, ?)"
    ).run(t - 600_000, wbGem, nowIso);
    dbMig.prepare(
      "INSERT INTO usage_slice_rollups (pool_key, slice_start_ms, member_id, weighted_units, request_count, input_tokens, output_tokens, updated_at) VALUES ('gemini', ?, 'mem_way', 12000, 5, 100000, 20000, ?)"
    ).run(t - 600_000, nowIso);

    const storeM = new LedgerStore(wrapNodeSqliteAdapter(dbMig), { nowFn: () => t });
    // 连续运行两次 ensureSchema，验证 100% 幂等
    await storeM.ensureSchema(SCHEMA_SQL);
    await storeM.ensureSchema(SCHEMA_SQL);

    const verRow = await storeM.db.first("SELECT value FROM settings WHERE key = '_internal_schema_ver'");
    assert.equal(Number(verRow?.value), 190, "迁移后 _internal_schema_ver 必须平滑直升至 190");

    const dashM = await storeM.getAdminDashboard(t, "default");
    assert.equal(dashM.settings.family_name, "一号生产家庭组");
    assert.equal(dashM.settings.rule_version, 4, "迁移平滑升级水位权威时绝不得递增 rule_version 骚扰成员重签");
    assert.equal(dashM.settings.quota_snapshot_authority, "owner_with_failover", "owner_only 必须平滑升级为 owner_with_failover");

    const byId = Object.fromEntries(dashM.members.map((m) => [m.id, m]));
    assert.equal(byId.mem_way.balanceFen, 331);
    assert.equal(byId.mem_way.week.geminiPct, 6.69);
    assert.equal(byId.mem_sizu.balanceFen, 889);
    assert.equal(byId.mem_sizu.week.geminiPct, 1.11);
    assert.equal(byId.mem_yu.balanceFen, 500);
    assert.equal(byId.mem_yu.joinStage, "active", "存量老成员迁移后必须默认为 active");

    const wmRow = await storeM.db.first(
      "SELECT value FROM group_settings WHERE group_id = 'default' AND key = '_internal_cycle_watermarks'"
    );
    const wm = JSON.parse(wmRow.value);
    assert.equal(wm.gemini.confirmedResetFloorMs, Date.parse(resetGem), "迁移必须初始化 confirmedResetFloorMs");

    // 验证 v1.5.0（余，无 accountHash）与 v1.6.0（waylandlee，有 accountHash）免改 URL 正常心跳入账
    t += 90_000;
    const yuRes = await storeM.ingestHeartbeat("tok_mig_yu_150", {
      clientVersion: "1.5.0",
      usageEvents: [{ id: "yu_ev_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 300000, outputTokens: 50000, timestampMs: t - 5000 }],
    });
    assert.equal(yuRes.acceptedEvents, 1, "v1.5.0 老客户端免改 URL 必须正常入账");

    const wayRes = await storeM.ingestHeartbeat("tok_mig_way_170", {
      clientVersion: "1.6.0",
      accountHash: hWay,
      collectionStatus: "active",
      usageEvents: [{ id: "way_ev_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 300000, outputTokens: 50000, timestampMs: t - 4000 }],
    });
    assert.equal(wayRes.acceptedEvents, 1, "v1.6.0 老客户端免改 URL 必须正常入账");
  });

  // 35 (v1.7.0 #2). 11-30 幽灵 100% 兜底桶（4 帧 270 秒）防误判重置 + 恢复后精准结算 0.29%
  await test("anti-jitter:phantom-100pct-4-frames-5min-cache-never-triggers-false-reset", async () => {
    let t = Date.parse("2026-11-30T14:00:00Z");
    const dbP = new DatabaseSync(":memory:");
    const storeP = new LedgerStore(wrapNodeSqliteAdapter(dbP), { nowFn: () => t });
    await storeP.ensureSchema(SCHEMA_SQL);
    await storeP.updateSettings({ ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100 });
    const d0 = await storeP.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const mem = await storeP.createMember({ name: "抗抖成员", initialBalanceFen: 1000, joinStage: "active" });
    await storeP.confirmMemberRules(mem.member_token);

    const realResetIso = "2026-12-03T15:02:00Z";
    await storeP.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 12.88, resetAt: realResetIso, capturedAtMs: t }],
    });

    // 连续 4 帧 270 秒上报幽灵 100% + resetAt = now + 7d，同时成员期间产生真实消耗
    for (let i = 1; i <= 4; i++) {
      t += 90_000;
      if (i === 2) {
        await storeP.ingestHeartbeat(mem.member_token, {
          usageEvents: [{ id: "ph_ev_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 200000, outputTokens: 50000, timestampMs: t - 5000 }],
        });
      }
      const fakeReset = new Date(t + 7 * 86400 * 1000).toISOString();
      const res = await storeP.ingestHeartbeat(own.memberToken, {
        quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: fakeReset, capturedAtMs: t }],
      });
      assert.equal(res.pendingResetActive, true, `第 ${i} 帧幽灵 100% 必须被挂起在 pendingReset 内`);
    }

    // 第 5 帧恢复 12.76%（距最后幽灵帧 90 秒，在观察窗内被冻结不写脏数据）
    t += 90_000;
    await storeP.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 12.76, resetAt: realResetIso, capturedAtMs: t }],
    });

    // 再隔 7 分钟（420 秒 > 390 秒）跌至 12.59%：幽灵观察窗过期清除，净掉量 12.88 - 12.59 = 0.29% 全额分摊
    t += 420_000;
    await storeP.ingestHeartbeat(mem.member_token, {
      usageEvents: [{ id: "ph_ev_2", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 100000, outputTokens: 20000, timestampMs: t - 5000 }],
    });
    await storeP.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 12.59, resetAt: realResetIso, capturedAtMs: t }],
    });

    const resetAlerts = await storeP.db.all("SELECT * FROM alerts WHERE kind = 'quota_reset'");
    assert.equal(resetAlerts.length, 0, "4 帧 270 秒幽灵 100% 绝不得触发任何假 quota_reset 告警");

    const badSnaps = await storeP.db.all("SELECT * FROM pool_snapshots WHERE remaining_pct >= 99.9");
    assert.equal(badSnaps.length, 0, "pool_snapshots 严禁落库任何幽灵 100% 假快照");

    const negSealed = await storeP.db.all("SELECT * FROM usage_reports WHERE settled_snapshot_id < 0");
    assert.equal(negSealed.length, 0, "绝不得对正常未结算事件执行负号误封账");

    const dashFinal = await storeP.getAdminDashboard(t);
    const mFinal = dashFinal.members.find((m) => m.id === mem.id);
    assert.equal(mFinal.week.geminiPct, 0.29, "恢复后净掉量 12.88% - 12.59% = 0.29% 必须分毫不差全额分摊");
  });

  // 36 (v1.7.0 #3). 12-01 真提前重置 + 中途旧周期闪回 + 确认后过期副本拦截 + 0 误封丢单
  await test("anti-jitter:true-early-reset-with-stale-replica-rewind-zero-lost-events", async () => {
    let t = Date.parse("2026-12-01T14:07:30Z");
    const dbE = new DatabaseSync(":memory:");
    const storeE = new LedgerStore(wrapNodeSqliteAdapter(dbE), { nowFn: () => t });
    await storeE.ensureSchema(SCHEMA_SQL);
    await storeE.updateSettings({ ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100 });
    const d0 = await storeE.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const mem = await storeE.createMember({ name: "新周对话成员", initialBalanceFen: 2000, joinStage: "active" });
    await storeE.confirmMemberRules(mem.member_token);

    const oldReset = "2026-12-03T15:02:00Z";
    const newReset = "2026-12-08T14:08:00Z"; // 反推新周期起点 2026-12-01T14:08:00Z

    // 旧周基线 9.03% 与旧周遗留事件（14:07:00Z）
    await storeE.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 9.03, resetAt: oldReset, capturedAtMs: t }],
    });
    await storeE.ingestHeartbeat(mem.member_token, {
      usageEvents: [{ id: "old_ev_pre_reset", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 150000, outputTokens: 30000, timestampMs: Date.parse("2026-12-01T14:07:00Z") }],
    });

    // 提前跳新周 99.95% 连发 4 帧（14:09:00 ~ 14:13:30，期间成员在 14:10:00Z 产生新周期首笔对话）
    const earlyTimes = [
      "2026-12-01T14:09:00Z",
      "2026-12-01T14:10:30Z",
      "2026-12-01T14:12:00Z",
      "2026-12-01T14:13:30Z",
    ];
    for (let i = 0; i < earlyTimes.length; i++) {
      t = Date.parse(earlyTimes[i]);
      if (i === 1) {
        await storeE.ingestHeartbeat(mem.member_token, {
          usageEvents: [{ id: "new_cycle_ev_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 400000, outputTokens: 80000, timestampMs: Date.parse("2026-12-01T14:10:00Z") }],
        });
      }
      const res = await storeE.ingestHeartbeat(own.memberToken, {
        quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 99.95, resetAt: newReset, capturedAtMs: t }],
      });
      assert.equal(res.pendingResetActive, true, `提前重置第 ${i + 1} 帧尚未满 6.5 分钟，应留在观察窗`);
    }

    // 中途闪回旧周 8.89% 连发 3 帧（14:15:00 ~ 14:18:00）：全部冻结，不串回旧周也不清除 pendingReset
    for (const ts of ["2026-12-01T14:15:00Z", "2026-12-01T14:16:30Z", "2026-12-01T14:18:00Z"]) {
      t = Date.parse(ts);
      const rewRes = await storeE.ingestHeartbeat(own.memberToken, {
        quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 8.89, resetAt: oldReset, capturedAtMs: t }],
      });
      assert.equal(rewRes.ignoredStaleSnapshots, 1, "观察窗内旧周期闪回必须被冻结拦截");
    }

    // 14:19:30Z 恢复新周 99.95%（距 14:09:00 已满 10.5 分钟 >= 6.5 分钟）-> 正式确认提交新周期！
    t = Date.parse("2026-12-01T14:19:30Z");
    const confRes = await storeE.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 99.95, resetAt: newReset, capturedAtMs: t }],
    });
    assert.equal(confRes.pendingResetActive, false, "满 6.5 分钟后新周期必须正式确认");

    // 核验：旧周 14:07:00Z 被封账 <0，而新周 14:10:00Z 保持 NULL 未被误封！
    const oldRow = await storeE.db.first("SELECT settled_snapshot_id FROM usage_reports WHERE id = ?", [`${mem.id}:old_ev_pre_reset`]);
    const newRow = await storeE.db.first("SELECT settled_snapshot_id FROM usage_reports WHERE id = ?", [`${mem.id}:new_cycle_ev_1`]);
    assert.ok(Number(oldRow?.settled_snapshot_id) < 0, "14:07:00Z 旧周事件必须封账");
    assert.equal(newRow?.settled_snapshot_id, null, "14:10:00Z 新周事件绝不得被误封丢单");

    // 确认后再次混入旧周 8.89% 过期边缘副本 -> 规则 1 单调守卫静默拦截
    t = Date.parse("2026-12-01T14:21:00Z");
    const staleAfterRes = await storeE.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 8.89, resetAt: oldReset, capturedAtMs: t }],
    });
    assert.equal(staleAfterRes.ignoredStaleSnapshots, 1, "已确认周期后混入的旧周副本必须被单调守卫 100% 静默拦截");

    // 新周下跌至 99.63% -> 精准结算 0.32% 到 14:10:00Z 的成员事件上
    t = Date.parse("2026-12-01T14:22:30Z");
    await storeE.ingestHeartbeat(own.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 99.63, resetAt: newReset, capturedAtMs: t }],
    });
    const dashE = await storeE.getAdminDashboard(t);
    const mE = dashE.members.find((m) => m.id === mem.id);
    assert.equal(mE.week.geminiPct, 0.32, "新周期首段掉量 0.32% 必须准确归集到 14:10:00Z 新周期成员事件");
    const newRowSettled = await storeE.db.first("SELECT settled_snapshot_id FROM usage_reports WHERE id = ?", [`${mem.id}:new_cycle_ev_1`]);
    assert.ok(Number(newRowSettled?.settled_snapshot_id) > 0, "新周期成员事件必须被正快照 ID 正常结算");
  });

  // 37 (v1.7.0 #4). 单库双家庭组 100% 物理租户隔离 + 软归档/恢复护栏
  await test("multi-group:strict-tenant-isolation-across-two-groups-on-single-db", async () => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const dbG = new DatabaseSync(":memory:");
    const storeG = new LedgerStore(wrapNodeSqliteAdapter(dbG), { nowFn: () => t });
    await storeG.ensureSchema(SCHEMA_SQL);

    // 组 1 (default): 按量记账，单价 100 分/1%
    await storeG.updateSettings({ family_name: "一号家庭组", ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100 }, "default");
    const g1Dash0 = await storeG.getAdminDashboard(t, "default");
    const g1Owner = g1Dash0.members.find((m) => m.role === "owner");
    const g1Mem = await storeG.createMember({ groupId: "default", name: "一组甲", initialBalanceFen: 2000, joinStage: "active" });
    await storeG.confirmMemberRules(g1Mem.member_token);

    // 组 2: 复制规则后改为单价 250 分/1%，并预锁组长账号指纹
    const hOwner2 = engineAccountHash("group2-owner@example.com");
    const g2Created = await storeG.createGroup({
      name: "二号家庭组",
      copyFromGroupId: "default",
      ownerAccountHash: hOwner2,
    });
    const g2Id = g2Created.group.id;
    assert.match(g2Id, /^grp_[0-9a-f]{8}$/, "新建组 ID 应遵循 grp_<8hex> 规范");
    assert.equal(g2Created.owner.bound_account_hash, hOwner2);
    await storeG.updateSettings({ gemini_fen_per_weekly_pct: 250, blackhole_warn_missing_pct: 4 }, g2Id);
    const g2Mem = await storeG.createMember({ groupId: g2Id, name: "二组乙", initialBalanceFen: 3000, joinStage: "active" });
    await storeG.confirmMemberRules(g2Mem.member_token);

    const reset1 = "2026-12-08T10:00:00Z";
    const reset2 = "2026-12-09T10:00:00Z";
    await storeG.ingestHeartbeat(g1Owner.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 90.0, resetAt: reset1, capturedAtMs: t }],
    });
    await storeG.ingestHeartbeat(g2Created.owner.member_token, {
      accountHash: hOwner2,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 80.0, resetAt: reset2, capturedAtMs: t }],
    });

    // 组 1 掉 2%（一组甲用，扣 200 分）；组 2 掉 5% 无事件触发黑洞警告 + 再掉 2%（二组乙用，扣 500 分）
    t += 90_000;
    await storeG.ingestHeartbeat(g1Mem.member_token, {
      usageEvents: [{ id: "g1_ev", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 300000, outputTokens: 50000, timestampMs: t - 5000 }],
    });
    await storeG.ingestHeartbeat(g1Owner.memberToken, {
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 88.0, resetAt: reset1, capturedAtMs: t }],
    });

    // 组 2 无插件上报连续两次各掉 3%（累计 6% >= 4%）触发黑洞预警
    await storeG.ingestHeartbeat(g2Created.owner.member_token, {
      accountHash: hOwner2,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 77.0, resetAt: reset2, capturedAtMs: t }],
    });
    t += 90_000;
    await storeG.ingestHeartbeat(g2Created.owner.member_token, {
      accountHash: hOwner2,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 74.0, resetAt: reset2, capturedAtMs: t }],
    });
    t += 90_000;
    await storeG.ingestHeartbeat(g2Mem.member_token, {
      usageEvents: [{ id: "g2_ev", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 400000, outputTokens: 60000, timestampMs: t - 5000 }],
    });
    await storeG.ingestHeartbeat(g2Created.owner.member_token, {
      accountHash: hOwner2,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 72.0, resetAt: reset2, capturedAtMs: t }],
    });

    const d1 = await storeG.getAdminDashboard(t, "default");
    const d2 = await storeG.getAdminDashboard(t, g2Id);
    assert.equal(d1.pools.gemini.weekly.remainingPct, 88.0);
    assert.equal(d2.pools.gemini.weekly.remainingPct, 72.0);
    assert.equal(d1.members.find((m) => m.id === g1Mem.id).balanceFen, 1800, "一组甲按 100 分/1% 扣 200 分剩 1800");
    assert.equal(d2.members.find((m) => m.id === g2Mem.id).balanceFen, 2500, "二组乙按 250 分/1% 扣 500 分剩 2500");
    assert.equal(d1.members.some((m) => m.id === g2Mem.id), false, "组 1 看板绝不得出现组 2 成员");
    assert.equal(d1.alerts.filter((a) => /^blackhole_/.test(a.kind)).length, 0, "组 2 的黑洞告警绝不得污染组 1");
    assert.ok(d2.alerts.some((a) => /^blackhole_/.test(a.kind)), "组 2 必须正常生成自己的黑洞告警");

    // 跨组未通知告警汇总必须携带 group_id 与 family_name
    const unnotified = await storeG.getUnnotifiedAlerts();
    const g2Alert = unnotified.find((a) => a.group_id === g2Id);
    assert.ok(g2Alert, "未通知告警列表应包含组 2 告警");
    assert.equal(g2Alert.family_name, "二号家庭组");

    // 软归档组 2 后，不再出现在未通知告警，且禁止归档最后一个活跃组
    await storeG.updateGroup(g2Id, { status: "archived" });
    const unnotifiedAfterArch = await storeG.getUnnotifiedAlerts();
    assert.equal(unnotifiedAfterArch.some((a) => a.group_id === g2Id), false, "已归档组告警不进入未通知推送");
    await assert.rejects(() => storeG.updateGroup("default", { status: "archived" }), /至少.*保留 1 个活跃家庭组/);

    // 恢复组 2 后账目分毫不差
    await storeG.updateGroup(g2Id, { status: "active" });
    const d2Restored = await storeG.getAdminDashboard(t, g2Id);
    assert.equal(d2Restored.members.find((m) => m.id === g2Mem.id).balanceFen, 2500);
  });

  // 38 (v1.7.0 #5). 组长离线/切号单人 5 分钟接管租约 + 拒收 v1.5.0 + 组长上线秒级夺回
  await test("failover:owner-offline-single-member-lease-v150-rejected-and-owner-preempt", async () => {
    let t = Date.parse("2026-12-01T11:00:00Z");
    const dbF = new DatabaseSync(":memory:");
    const storeF = new LedgerStore(wrapNodeSqliteAdapter(dbF), { nowFn: () => t });
    await storeF.ensureSchema(SCHEMA_SQL);
    const d0 = await storeF.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const hOwn = engineAccountHash("fail-owner@example.com");
    const hM1 = engineAccountHash("fail-m1@example.com");
    const hM2 = engineAccountHash("fail-m2@example.com");

    const mLegacy = await storeF.createMember({ name: "老版本成员", joinStage: "active" });
    const m1 = await storeF.createMember({ name: "新版甲", boundAccountHash: hM1, boundAccountLockedByAdmin: true, joinStage: "active" });
    const m2 = await storeF.createMember({ name: "新版乙", boundAccountHash: hM2, boundAccountLockedByAdmin: true, joinStage: "active" });

    const resetIso = "2026-12-08T11:00:00Z";
    await storeF.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.7.0",
      accountHash: hOwn,
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 90.0, resetAt: resetIso, capturedAtMs: t }],
    });
    assert.equal((await storeF.getAdminDashboard(t)).quotaSource.state, "owner_active");

    // 4.5 分钟后组长离线
    t += 270_000;

    // 1) v1.5.0 无指纹成员的水位快照必须被严词拒收
    const legRes = await storeF.ingestHeartbeat(mLegacy.member_token, {
      clientVersion: "1.5.0",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 50.0, resetAt: resetIso, capturedAtMs: t }],
    });
    assert.equal(legRes.ignoredQuotaSnapshots, 1, "v1.5.0 老客户端严禁参与水位接管");

    // 2) 新版甲获得 5 分钟单人租约，水位降至 88%
    const m1Res = await storeF.ingestHeartbeat(m1.member_token, {
      clientVersion: "1.7.0",
      accountHash: hM1,
      collectionStatus: "active",
      usageEvents: [{ id: "f_m1_ev", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 200000, outputTokens: 40000, timestampMs: t - 5000 }],
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 88.0, resetAt: resetIso, capturedAtMs: t }],
    });
    assert.equal(m1Res.ignoredQuotaSnapshots, 0, "新版甲必须成功获得水位接管租约");
    assert.equal(m1Res.member.quotaSource.state, "member_failover");
    assert.equal(m1Res.member.quotaSource.reporterName, "新版甲");

    // 3) 30 秒后新版乙并发心跳：其水位快照因租约互斥被忽略，但 usageEvents 照常入账！
    t += 30_000;
    const m2Res = await storeF.ingestHeartbeat(m2.member_token, {
      clientVersion: "1.7.0",
      accountHash: hM2,
      collectionStatus: "active",
      usageEvents: [{ id: "f_m2_ev", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 200000, outputTokens: 40000, timestampMs: t - 5000 }],
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 85.0, resetAt: resetIso, capturedAtMs: t }],
    });
    assert.equal(m2Res.ignoredQuotaSnapshots, 1, "单人租约期内第二位成员水位必须被互斥忽略");
    assert.equal(m2Res.acceptedEvents, 1, "租约期外成员的 usageEvents 必须照常入账");
    assert.equal((await storeF.getAdminDashboard(t)).pools.gemini.weekly.remainingPct, 88.0, "水位仍停留在持租人新版甲的 88.0%");

    // 4) 组长重新上线首帧立即夺回权威
    t += 30_000;
    const ownBackRes = await storeF.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.7.0",
      accountHash: hOwn,
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 86.0, resetAt: resetIso, capturedAtMs: t }],
    });
    assert.equal(ownBackRes.ignoredQuotaSnapshots, 0);
    assert.equal(ownBackRes.member.quotaSource.state, "owner_active", "组长上线首帧必须立即夺回水位权威");
    assert.equal((await storeF.getAdminDashboard(t)).pools.gemini.weekly.remainingPct, 86.0);
  });

  // 39 (v1.7.0 #6). 成员接管部分快照（缺 3P 桶或不同周期个人 3P 桶）完好保护组长 3P 基线与 Argon 配置
  await test("failover:partial-snapshot-without-3p-or-mismatched-3p-preserves-owner-3p-pool", async () => {
    let t = Date.parse("2026-12-01T12:00:00Z");
    const db3p = new DatabaseSync(":memory:");
    const store3p = new LedgerStore(wrapNodeSqliteAdapter(db3p), { nowFn: () => t });
    await store3p.ensureSchema(SCHEMA_SQL);
    const d0 = await store3p.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const hOwn = engineAccountHash("p3-owner@example.com");
    const hMem = engineAccountHash("p3-mem@example.com");
    const mem = await store3p.createMember({ name: "接管成员", boundAccountHash: hMem, boundAccountLockedByAdmin: true, joinStage: "active" });

    const rGem = "2026-12-08T12:00:00Z";
    const r3pOwner = "2026-12-07T08:00:00Z";
    const r3pPersonal = "2026-12-05T03:00:00Z"; // 与组长 3P 周期差 2 天

    // 组长建立 Gemini 88% + 3P 40% + hasSeparateArgonPool=true 基线
    await store3p.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.7.0",
      accountHash: hOwn,
      collectionStatus: "active",
      hasSeparateArgonPool: true,
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 88.0, resetAt: rGem, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 40.0, resetAt: r3pOwner, capturedAtMs: t },
      ],
    });

    // 组长离线超 4 分钟 -> 接管成员仅上报 Gemini 85%（无 3P）并带 hasSeparateArgonPool: false
    t += 300_000;
    await store3p.ingestHeartbeat(mem.member_token, {
      clientVersion: "1.7.0",
      accountHash: hMem,
      collectionStatus: "active",
      hasSeparateArgonPool: false,
      usageEvents: [{ id: "p3_ev_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 300000, outputTokens: 50000, timestampMs: t - 5000 }],
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 85.0, resetAt: rGem, capturedAtMs: t }],
    });
    const dMid = await store3p.getAdminDashboard(t);
    assert.equal(dMid.pools.gemini.weekly.remainingPct, 85.0, "Gemini 正常接管结算 3% 掉量");
    assert.equal(dMid.members.find((m) => m.id === mem.id).week.geminiPct, 3.0);
    assert.equal(dMid.pools["3p"].weekly.remainingPct, 40.0, "缺少 3P 快照时组长 3P 40% 基线必须原样保留");
    assert.equal(dMid.settings.has_separate_argon_pool, true, "成员接管严禁改写组长建立的 has_separate_argon_pool");

    // 接管成员随后附带不同周期的个人 3P 100% 快照 -> 必须被拒收，保留组长 3P 40%
    t += 90_000;
    const resMis = await store3p.ingestHeartbeat(mem.member_token, {
      clientVersion: "1.7.0",
      accountHash: hMem,
      collectionStatus: "active",
      usageEvents: [{ id: "p3_ev_2", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 100000, outputTokens: 20000, timestampMs: t - 5000 }],
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 84.0, resetAt: rGem, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: r3pPersonal, capturedAtMs: t },
      ],
    });
    assert.equal(resMis.ignoredQuotaSnapshots, 1, "周期不匹配的个人 3P 快照必须被忽略");
    const dEnd = await store3p.getAdminDashboard(t);
    assert.equal(dEnd.pools.gemini.weekly.remainingPct, 84.0);
    assert.equal(dEnd.pools["3p"].weekly.remainingPct, 40.0, "个人 3P 100% 绝不得覆盖组长共享 3P 40% 基线");
  });

  // 40 (v1.7.0 #7). 客户端多档案自动聚焦 + 跨档案防空锁抢绑 + 旁观纯只读 GET /api/member/me 不污染 last_seen_at
  await test("multi-profile:auto-focus-active-account-readonly-bystander-and-anti-hijack", async () => {
    const hashA = collectorAccountHash("acct-a@example.com");
    const hashB = collectorAccountHash("acct-b@example.com");
    const reqLog = [];
    const lastSeen = { tok_g1: 1000, tok_g2: 1000, tok_g3: 1000 };

    const mockServer = http.createServer((req, res) => {
      const tok = String(req.headers["x-member-token"] || "");
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        reqLog.push({ method: req.method, url: req.url, token: tok });
        if (req.method === "POST" && req.url === "/api/member/heartbeat") {
          lastSeen[tok] = (lastSeen[tok] || 1000) + 1;
        }
        const labelMap = { tok_g1: "一号家庭组", tok_g2: "二号家庭组", tok_g3: "三号家庭组" };
        const view = {
          id: `m_${tok}`,
          name: `组长(${labelMap[tok] || tok})`,
          role: "owner",
          status: "active",
          joinStage: "active",
          acceptedRuleVersion: 1,
          needsRuleConfirm: false,
          balanceFen: 0,
          accountLock: {
            isolationMode: "per_member_lock",
            boundAccountHash: tok === "tok_g1" ? hashA : tok === "tok_g2" ? hashB : "",
          },
          quotaSource: {
            authority: "owner_with_failover",
            state: tok === "tok_g2" ? "member_failover" : "owner_active",
            reporterName: tok === "tok_g2" ? "组员小李" : "组长",
            lastCapturedAtMs: Date.now(),
          },
          pools: { gemini: { weekly: { remainingPct: tok === "tok_g2" ? 76.5 : 88.0, resetAt: "2026-12-08T10:00:00Z" } } },
          pricing: { familyName: labelMap[tok] || tok, ruleVersion: 1, ledgerMode: "board_only" },
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.method === "GET" ? { ok: true, member: view } : { ok: true, member: view }));
      });
    });

    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const port = mockServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const mpDir = fs.mkdtempSync(path.join(tmpDir, "mp-test-"));
    const cfgPath = path.join(mpDir, "config.json");
    const statePath = path.join(mpDir, "state.json");
    const brainRoot = path.join(mpDir, "brain");
    fs.mkdirSync(brainRoot, { recursive: true });

    let curEmail = "acct-a@example.com";
    const collector = new MemberLedgerCollector({
      configPath: cfgPath,
      defaultConfigPath: path.join(mpDir, "config.default.json"),
      statePath,
      transcriptRoots: [brainRoot],
      fetchUserStatusImpl: async () => ({
        ok: true,
        loggedIn: true,
        accountHash: collectorAccountHash(curEmail),
        accountMasked: maskEmailForLocalDisplay(curEmail),
        accountTier: "ultra",
      }),
      fetchQuotaSnapshotsImpl: async () => ({
        ok: true,
        snapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 88.0, resetAt: "2026-12-08T10:00:00Z", capturedAtMs: Date.now() }],
      }),
    });

    try {
      // 配置 3 个档案：组 1 锁 HashA，组 2 未锁号，组 3 未锁号
      const p1 = collector.addOrUpdateProfile({
        serverUrl: baseUrl,
        memberToken: "tok_g1",
        label: "一号家庭组",
        boundAccountHash: hashA,
        targetAccountHash: hashA,
      });
      const p2 = collector.addOrUpdateProfile({
        serverUrl: baseUrl,
        memberToken: "tok_g2",
        label: "二号家庭组",
      });
      const p3 = collector.addOrUpdateProfile({
        serverUrl: baseUrl,
        memberToken: "tok_g3",
        label: "三号家庭组",
      });
      // 故意停在未锁号的 p2 上，检验防抢绑与自动聚焦
      await collector.selectProfile({ profileId: p2.profileId, followActiveAccount: true });

      await collector.syncOnce();

      // 1) 登录 HashA 时，自动聚焦 p1 为唯一活跃采集档案，p2 / p3 绝不得抢绑 HashA！
      const st1 = collector.getPublicState();
      assert.equal(st1.multiGroup.activeCollectProfileId, p1.profileId, "登录 HashA 时仅 p1 激活采集");
      assert.equal(collector.config.profiles.find((p) => p.profileId === p2.profileId).boundAccountHash, "", "p2 严禁抢绑已被 p1 锁定的 HashA");
      assert.equal(collector.config.profiles.find((p) => p.profileId === p3.profileId).boundAccountHash, "", "p3 严禁抢绑已被 p1 锁定的 HashA");

      // 2) 切换侧边栏旁观查看 p2：必须走纯只读 GET /api/member/me，绝不调用 POST heartbeat 污染 lastSeen[tok_g2]
      const g2SeenBefore = lastSeen.tok_g2;
      reqLog.length = 0;
      await collector.selectProfile({ profileId: p2.profileId });
      assert.equal(lastSeen.tok_g2, g2SeenBefore, "旁观查看组 2 绝不得触发 POST heartbeat 污染组 2 last_seen_at");
      assert.ok(reqLog.some((r) => r.method === "GET" && r.url === "/api/member/me" && r.token === "tok_g2"), "旁观切换必须走 GET /api/member/me");
      assert.equal(reqLog.some((r) => r.method === "POST" && r.token === "tok_g2"), false, "旁观组 2 严禁发出 POST heartbeat");

      // 3) 锁 p2 为 HashB，切号至 HashB 并写一段对话，验证自动锚定 EOF 零串账且自动切换至 p2 活跃采集
      const convDir = path.join(brainRoot, "conv-switch", ".system_generated", "logs");
      fs.mkdirSync(convDir, { recursive: true });
      const logFile = path.join(convDir, "transcript.jsonl");
      fs.writeFileSync(
        logFile,
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", created_at: new Date().toISOString(), input_tokens: 50000, output_tokens: 10000 }) + "\n"
      );
      collector.addOrUpdateProfile({
        serverUrl: baseUrl,
        memberToken: "tok_g2",
        label: "二号家庭组",
        boundAccountHash: hashB,
        targetAccountHash: hashB,
      });
      await collector.selectProfile({ followActiveAccount: true });

      curEmail = "acct-b@example.com";
      await collector.syncOnce();
      const st2 = collector.getPublicState();
      assert.equal(st2.multiGroup.activeCollectProfileId, p2.profileId, "切换至 HashB 后应自动切换活跃采集至 p2");
      assert.equal(st2.accountGuard.collectionState, COLLECTION_STATES.ACTIVE_MATCH);
      assert.equal(collector.state.pendingEvents.length, 0, "切号前留存在磁盘的对话必须被 EOF 锚定隔离，零串账");
    } finally {
      mockServer.close();
    }
  });

  // 41 (v1.7.0 #8). 待入组验身零扣费隔离 + 池对齐/档位跃升自动转正 + 60 秒防翻旧账墙 + 组长手动兜底
  await test("pending-join:zero-charge-before-join-auto-promote-on-pool-align-and-manual-fallback", async () => {
    let t = Date.parse("2026-12-01T15:00:00Z");
    const dbJ = new DatabaseSync(":memory:");
    const storeJ = new LedgerStore(wrapNodeSqliteAdapter(dbJ), { nowFn: () => t });
    await storeJ.ensureSchema(SCHEMA_SQL);
    await storeJ.updateSettings({ ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 100 });
    const d0 = await storeJ.getAdminDashboard(t);
    const own = d0.members.find((m) => m.role === "owner");
    const hOwn = engineAccountHash("join-owner@example.com");
    const hNew = engineAccountHash("join-newbie@example.com");

    const groupReset = "2026-12-08T15:00:00Z";
    const personalFreeReset = "2026-12-04T09:00:00Z";

    // 组长建 Ultra 基线
    await storeJ.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.7.0",
      accountHash: hOwn,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 90.0, resetAt: groupReset, capturedAtMs: t }],
    });

    // 创建 pending_join 新成员，余额 1000
    const newbie = await storeJ.createMember({
      name: "待入组新成员",
      initialBalanceFen: 1000,
      joinStage: "pending_join",
      boundAccountHash: hNew,
      boundAccountLockedByAdmin: true,
    });
    assert.equal(newbie.join_stage, "pending_join");
    await storeJ.confirmMemberRules(newbie.member_token);

    // 验证绑定码 &js=pending 双向解析
    const code = buildInviteCode({
      serverUrl: "https://demo.workers.dev",
      memberToken: newbie.member_token,
      joinStage: "pending_join",
      targetAccountHash: hNew,
    });
    assert.ok(code.includes("&js=pending"), "待入组绑定码必须附带 &js=pending");
    const parsedCode = parseInviteCode(code);
    assert.equal(parsedCode.joinStageHint, "pending_join");

    // 1) 待命期：成员挂 Free 个人号产生个人对话 + 误传快照 -> 服务端 0 接收、0 扣费、0 污染水位
    t += 90_000;
    const pendRes = await storeJ.ingestHeartbeat(newbie.member_token, {
      clientVersion: "1.7.0",
      accountHash: hNew,
      accountTier: "free",
      collectionStatus: "pending_join",
      joinProbe: { geminiWeeklyResetAt: personalFreeReset, geminiWeeklyPct: 75.0, accountTier: "free" },
      usageEvents: [{ id: "pre_join_ev_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 500000, outputTokens: 100000, timestampMs: t - 5000 }],
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 75.0, resetAt: personalFreeReset, capturedAtMs: t }],
    });
    assert.equal(pendRes.acceptedEvents, 0, "待入组期间个人对话 0 入账");
    assert.equal(pendRes.promotedFromPendingJoin, false);
    assert.equal(pendRes.member.joinStage, "pending_join");
    assert.equal(pendRes.member.balanceFen, 1000, "待入组期间 0 扣费");
    assert.equal((await storeJ.getAdminDashboard(t)).pools.gemini.weekly.remainingPct, 90.0, "待入组期间 0 污染全组水位");

    // 2) 拉入家庭组：reset_at 与本组对齐（±30 秒）且档位跃升至 ultra -> 自动转正为 active！
    t += 120_000;
    const promoteTs = t;
    const promoRes = await storeJ.ingestHeartbeat(newbie.member_token, {
      clientVersion: "1.7.0",
      accountHash: hNew,
      accountTier: "ultra",
      collectionStatus: "pending_join",
      joinProbe: { geminiWeeklyResetAt: "2026-12-08T15:00:30Z", geminiWeeklyPct: 90.0, accountTier: "ultra" },
      usageEvents: [],
    });
    assert.equal(promoRes.promotedFromPendingJoin, true, "共享池重置时间对齐后必须自动转正");
    assert.equal(promoRes.member.joinStage, "active");
    assert.equal(promoRes.member.joinedAtMs, promoteTs);

    // 3) 防翻旧账硬墙：补传转正前 5 分钟的旧对话 -> 强制过滤丢弃；转正后新对话正常入账扣费
    t += 90_000;
    const postRes = await storeJ.ingestHeartbeat(newbie.member_token, {
      clientVersion: "1.7.0",
      accountHash: hNew,
      accountTier: "ultra",
      collectionStatus: "active",
      usageEvents: [
        { id: "old_backfill_ev", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 900000, outputTokens: 200000, timestampMs: promoteTs - 300_000 },
        { id: "fresh_post_join_ev", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 300000, outputTokens: 50000, timestampMs: t - 5000 },
      ],
    });
    assert.equal(postRes.acceptedEvents, 1, "转正前旧对话必须被防翻旧账墙拦截，仅接收入组后新对话");
    await storeJ.ingestHeartbeat(own.memberToken, {
      clientVersion: "1.7.0",
      accountHash: hOwn,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 88.0, resetAt: groupReset, capturedAtMs: t }],
    });
    const dAfter = await storeJ.getAdminDashboard(t);
    const mAfter = dAfter.members.find((m) => m.id === newbie.id);
    assert.equal(mAfter.week.geminiPct, 2.0, "入组后新对话正常分摊 2%");
    assert.equal(mAfter.balanceFen, 800, "入组后按 100 分/1% 精准扣 200 分剩 800");

    // 4) 验证无组长基线时，组长手动 PATCH confirmJoined 兜底生效
    const emptyGrp = await storeJ.createGroup({ name: "手动确认测试组" });
    const emptyGrpId = emptyGrp.group.id;
    const manualMem = await storeJ.createMember({ groupId: emptyGrpId, name: "手动转正成员", joinStage: "pending_join" });
    const updatedM = await storeJ.updateMember(manualMem.id, { confirmJoined: true }, emptyGrpId);
    assert.equal(updatedM.join_stage, "active", "组长手动 confirmJoined 必须立即转正");
    assert.ok(Number(updatedM.joined_at_ms) > 0, "手动转正必须写入 joined_at_ms 防翻旧账边界");
  });

  // 42 (v1.7.0 #9). 同成员多设备状态聚合（活跃设备优先）+ 静默备用组 35 天基准水位防误删保护
  await test("multi-device-and-prune:active-device-wins-status-and-silent-group-retains-baseline", async () => {
    let t = Date.parse("2026-12-01T08:00:00Z");
    const dbD = new DatabaseSync(":memory:");
    const storeD = new LedgerStore(wrapNodeSqliteAdapter(dbD), { nowFn: () => t });
    await storeD.ensureSchema(SCHEMA_SQL);

    // 1) 纯函数验证：台式机 active + 笔记本 paused_account_mismatch -> 有效状态保持 active
    const devMap = JSON.stringify({
      dev_desktop: { lastSeenMs: t - 30_000, collectionStatus: "active" },
      dev_laptop: { lastSeenMs: t - 5_000, collectionStatus: "paused_account_mismatch" },
    });
    assert.equal(
      resolveEffectiveMemberStatus(devMap, "paused_account_mismatch", t, 12 * 60 * 1000),
      "active",
      "任意一台在线设备处于 active 时，有效状态必须保持 active"
    );

    // 端到端心跳验证：台式机 active 后笔记本切号上报 paused_account_mismatch，成员状态不被副设备覆写
    const hDual = engineAccountHash("dual-dev@example.com");
    const dualMem = await storeD.createMember({ name: "双设备成员", boundAccountHash: hDual, boundAccountLockedByAdmin: true, joinStage: "active" });
    await storeD.ingestHeartbeat(dualMem.member_token, {
      clientVersion: "1.7.0",
      deviceId: "dev_desktop",
      accountHash: hDual,
      collectionStatus: "active",
    });
    t += 20_000;
    await storeD.ingestHeartbeat(dualMem.member_token, {
      clientVersion: "1.7.0",
      deviceId: "dev_laptop",
      accountHash: engineAccountHash("other-personal@example.com"),
      collectionStatus: "paused_account_mismatch",
    });
    const dDual = await storeD.getAdminDashboard(t);
    assert.equal(
      dDual.members.find((m) => m.id === dualMem.id).collectionStatus,
      "active",
      "副设备切号暂停绝不得把整人有效状态覆写成 paused_account_mismatch"
    );

    // 2) 静默备用组 40 天未更新水位：主组触发 maybePruneOldData 绝不得删掉备用组最后一条周水位基线！
    const silentGrp = await storeD.createGroup({ name: "静默备用组" });
    const silentGid = silentGrp.group.id;
    const oldTs40d = t - 40 * 86400 * 1000;
    const oldTs39d = t - 39 * 86400 * 1000;
    // 备用组写入两条超过 35 天的历史周快照，其中较新那条（77.5%）为唯一最新基线
    await storeD.db.run(
      "INSERT INTO pool_snapshots (group_id, pool_key, window_key, remaining_pct, reset_at, reporter_member_id, captured_at_ms, account_hash) VALUES (?, 'gemini', 'weekly', 80.0, '2026-11-01T00:00:00Z', ?, ?, '')",
      [silentGid, silentGrp.owner.id, oldTs40d]
    );
    await storeD.db.run(
      "INSERT INTO pool_snapshots (group_id, pool_key, window_key, remaining_pct, reset_at, reporter_member_id, captured_at_ms, account_hash) VALUES (?, 'gemini', 'weekly', 77.5, '2026-11-01T00:00:00Z', ?, ?, '')",
      [silentGid, silentGrp.owner.id, oldTs39d]
    );
    // 强制触发清理
    await storeD.db.run("DELETE FROM settings WHERE key = '_internal_last_prune_ms'");
    await storeD.maybePruneOldData(t, await storeD.getSettings("default"));

    const silentSnaps = await storeD.db.all(
      "SELECT remaining_pct FROM pool_snapshots WHERE group_id = ? AND pool_key = 'gemini' AND window_key = 'weekly'",
      [silentGid]
    );
    assert.equal(silentSnaps.length, 1, "静默备用组必须保留最后 1 条周水位快照作为锚点，同时清理更老冗余快照");
    assert.equal(silentSnaps[0].remaining_pct, 77.5, "保留的必须是最新那条 77.5% 基线");
  });

  // 43 (v1.7.0 #10). 静态安全红线扫描 + 官方纯净发布包/ASCII CRLF .cmd 校验
  await test("security:static-redline-scan-and-release-bundle-cleanliness", async () => {
    const collectSourceFiles = (dir, out = []) => {
      if (!fs.existsSync(dir)) return out;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === "node_modules" || ent.name === "backups" || ent.name === "data" || ent.name.startsWith(".")) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) collectSourceFiles(full, out);
        else if (/\.(mjs|js|html|json)$/i.test(ent.name)) out.push(full);
      }
      return out;
    };

    // 1) 扫描 member-plugin/ 确认零 child_process、零 OAuth Refresh Token/凭据扫描、零读取对话正文
    const pluginFiles = collectSourceFiles(path.join(PROJECT_ROOT, "member-plugin"));
    assert.ok(pluginFiles.length >= 4);
    for (const fp of pluginFiles) {
      const text = fs.readFileSync(fp, "utf8");
      assert.equal(/\bchild_process\b/.test(text), false, `${path.basename(fp)} 严禁引入 child_process`);
      assert.equal(/refresh_token|oauth_token|AccessToken/i.test(text), false, `${path.basename(fp)} 严禁触碰 OAuth Token`);
      if (/\.(mjs|js)$/i.test(fp)) {
        assert.equal(/\.content\b|\.thinking\b|\.tool_calls\b/.test(text), false, `${path.basename(fp)} 严禁读取对话正文或思考内容`);
      } else {
        assert.equal(/\.thinking\b|\.tool_calls\b|transcript\.jsonl/.test(text), false, `${path.basename(fp)} 严禁读取对话正文或思考内容`);
      }
    }

    // 2) 全仓源码严禁硬编码真实 agf_ 绑定码或真实管理员密钥
    for (const relDir of ["shared", "worker", "member-plugin", "local-console"]) {
      for (const fp of collectSourceFiles(path.join(PROJECT_ROOT, relDir))) {
        const text = fs.readFileSync(fp, "utf8");
        assert.equal(/agf_[0-9a-f]{24,}/i.test(text), false, `${fp} 不得包含真实 agf_ 成员绑定码`);
      }
    }

    // 3) 实跑 package_release.mjs 到临时输出目录，验 ZIP 纯净度、SHA256SUMS 与纯 ASCII CRLF .cmd
    const relOutDir = path.join(tmpDir, "release-verify");
    execFileSync(process.execPath, [path.join(PROJECT_ROOT, "scripts", "package_release.mjs")], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, PACKAGE_OUT_DIR: relOutDir },
      stdio: "pipe",
    });

    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    const zipName = `agy-family-ledger-plugin-v${pkg.version}.zip`;
    const zipPath = path.join(relOutDir, zipName);
    const sumsPath = path.join(relOutDir, "SHA256SUMS.txt");
    assert.ok(fs.existsSync(zipPath), "必须生成版本匹配的插件 ZIP");
    assert.ok(fs.existsSync(sumsPath), "必须生成 SHA256SUMS.txt");

    const actualSha = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex");
    const sumsTxt = fs.readFileSync(sumsPath, "utf8").trim();
    assert.equal(sumsTxt, `${actualSha}  ${zipName}`, "SHA256SUMS.txt 必须与 ZIP 实算哈希完全一致");

    // 解压校验内容纯净度与 .cmd 格式
    const unzipDir = path.join(tmpDir, "release-unzipped");
    fs.mkdirSync(unzipDir, { recursive: true });
    if (process.platform === "win32") {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${unzipDir.replace(/'/g, "''")}' -Force`,
        ],
        { stdio: "pipe" }
      );
    } else {
      execFileSync("unzip", ["-q", zipPath, "-d", unzipDir], { stdio: "pipe" });
    }

    const bundleRoot = path.join(unzipDir, "agy-family-ledger-plugin");
    assert.equal(
      fs.existsSync(path.join(bundleRoot, "agy-family-ledger", "sidecars", "ledger", "config.json")),
      false,
      "官方构建包严禁夹带任何私人 config.json"
    );

    for (const cmdName of ["install_windows.cmd", "uninstall_windows.cmd"]) {
      const cmdPath = path.join(bundleRoot, cmdName);
      const rawBuf = fs.readFileSync(cmdPath);
      // 检查无 UTF-8 BOM
      assert.equal(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf, false, `${cmdName} 不得含 UTF-8 BOM`);
      const text = rawBuf.toString("latin1");
      // 100% 纯 7-bit ASCII
      for (let i = 0; i < text.length; i++) {
        assert.ok(text.charCodeAt(i) <= 127, `${cmdName} 位置 ${i} 出现非 ASCII 字节`);
      }
      // 100% CRLF（无裸 LF）
      assert.equal(/(^|[^\r])\n/.test(text), false, `${cmdName} 必须为纯 CRLF 换行`);
      // Windows 环境下在隔离临时 USERPROFILE 中真实运行 install_windows.cmd 与 uninstall_windows.cmd 验零报错
    }

    if (process.platform === "win32") {
      const fakeHome = path.join(tmpDir, "fake-win-home");
      const fakeCfgDir = path.join(fakeHome, ".gemini", "config", "plugins", "agy-family-ledger", "sidecars", "ledger");
      fs.mkdirSync(fakeCfgDir, { recursive: true });
      const sentinelCfg = JSON.stringify({ proxyUrl: "http://127.0.0.1:7897", boundAccountHash: "0123456789abcdef0123" });
      fs.writeFileSync(path.join(fakeCfgDir, "config.json"), sentinelCfg, "utf8");

      execFileSync("cmd.exe", ["/c", path.join(bundleRoot, "install_windows.cmd")], {
        env: { ...process.env, USERPROFILE: fakeHome },
        input: "\r\n",
        stdio: ["pipe", "pipe", "pipe"],
      });
      assert.ok(
        fs.existsSync(path.join(fakeHome, ".gemini", "config", "plugins", "agy-family-ledger", "plugin.json")),
        "install_windows.cmd 必须正常安装 plugin.json"
      );
      assert.equal(
        fs.readFileSync(path.join(fakeCfgDir, "config.json"), "utf8"),
        sentinelCfg,
        "install_windows.cmd 覆盖升级必须 100% 保留用户既有 config.json"
      );

      execFileSync("cmd.exe", ["/c", path.join(bundleRoot, "uninstall_windows.cmd")], {
        env: { ...process.env, USERPROFILE: fakeHome },
        input: "\r\n",
        stdio: ["pipe", "pipe", "pipe"],
      });
      assert.equal(
        fs.existsSync(path.join(fakeHome, ".gemini", "config", "plugins", "agy-family-ledger")),
        false,
        "uninstall_windows.cmd 必须干净卸载插件目录"
      );
    }
  });

  // =========================================================================
  // v1.8.0 专项回归与红队对抗测试（44 ~ 53）
  // =========================================================================

  // 44 (v1.8.0 #1). v170 -> v180 幂等迁移与 MODEL_PLACEHOLDER_M* 误判 3P 洗冤
  await test("migration:v170-to-v180-placeholder-3p-exonerated", async () => {
    let t = Date.parse("2026-12-02T09:00:00Z");
    const db180 = new DatabaseSync(":memory:");
    const store180 = new LedgerStore(wrapNodeSqliteAdapter(db180), { nowFn: () => t });
    await store180.ensureSchema(SCHEMA_SQL);
    await store180.updateSettings({
      ledger_mode: "prepaid",
      restrict_3p_for_members: true,
      gemini_fen_per_weekly_pct: 100,
      third_party_fen_per_weekly_pct: 180,
    });

    const yu = await store180.createMember({
      name: "余",
      initialBalanceFen: 500,
      joinStage: "active",
    });
    await store180.confirmMemberRules(yu.member_token);

    // 模拟回退至 v170 库态，注入「余」在 v1.5.0 客户端下被旧兜底误标为 3p 的 MODEL_PLACEHOLDER_M532 记录与误报告警
    const sliceMs = Math.floor((t - 600_000) / 300_000) * 300_000;
    const nowIso = new Date(t - 600_000).toISOString();
    await store180.db.run(
      `INSERT INTO usage_reports (id, group_id, member_id, pool_key, model_name, uncached_input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, weighted_units, request_count, slice_start_ms, event_ts_ms, settled_snapshot_id, reported_at)
       VALUES
         ('yu_ph_1', 'default', ?, '3p', 'MODEL_PLACEHOLDER_M532', 40000, 10000, 0, 5000, 62000, 1, ?, ?, NULL, ?),
         ('yu_ph_2', 'default', ?, '3p', 'model_placeholder_m511', 20000, 0, 0, 2000, 28000, 1, ?, ?, NULL, ?),
         ('yu_gem_1', 'default', ?, 'gemini', 'gemini-4-neon-xhigh', 30000, 0, 0, 3000, 42000, 1, ?, ?, NULL, ?)`,
      [yu.id, sliceMs, t - 590_000, nowIso, yu.id, sliceMs, t - 580_000, nowIso, yu.id, sliceMs, t - 570_000, nowIso]
    );
    await store180.db.run(
      `INSERT INTO usage_slice_rollups (group_id, pool_key, slice_start_ms, member_id, weighted_units, request_count, input_tokens, output_tokens, updated_at)
       VALUES
         ('default', '3p', ?, ?, 90000, 2, 60000, 7000, ?),
         ('default', 'gemini', ?, ?, 42000, 1, 30000, 3000, ?)`,
      [sliceMs, yu.id, nowIso, sliceMs, yu.id, nowIso]
    );
    await store180.db.run(
      `INSERT INTO alerts (id, group_id, kind, severity, pool_key, member_id, missing_pct, title, detail, acknowledged, created_at)
       VALUES
         ('al_yu_rule', 'default', 'rule_violation_3p', 'critical', '3p', ?, 0, '余 误用 3P', 'MODEL_PLACEHOLDER_M532 误报', 0, ?),
         ('al_yu_pool', 'default', 'pool_violation', 'critical', '3p', ?, 0, '成员「余」违反了仅限 Gemini 池的约定', '检测到余有 2 次 3P 调用', 0, ?)`,
      [yu.id, nowIso, yu.id, nowIso]
    );
    await store180.db.run("UPDATE settings SET value = '170' WHERE key = '_internal_schema_ver'");

    // 连续运行两次 ensureSchema，验证 170 -> 180 迁移 100% 幂等且不重复累加
    await store180.ensureSchema(SCHEMA_SQL);
    await store180.ensureSchema(SCHEMA_SQL);

    const verRow = await store180.db.first("SELECT value FROM settings WHERE key = '_internal_schema_ver'");
    assert.equal(Number(verRow?.value), 190, "迁移完成后 _internal_schema_ver 必须为 190");

    const phRows = await store180.db.all("SELECT id, pool_key FROM usage_reports WHERE id IN ('yu_ph_1', 'yu_ph_2')");
    assert.equal(phRows.length, 2);
    assert.ok(phRows.every((r) => r.pool_key === "gemini"), "未结算 MODEL_PLACEHOLDER_* 记录必须全部归正为 gemini");

    const p3Rollup = await store180.db.all("SELECT * FROM usage_slice_rollups WHERE member_id = ? AND pool_key = '3p'", [yu.id]);
    assert.equal(p3Rollup.length, 0, "归正后该桶 3p 汇总请求归零必须删除，不得残留脏 3p 行");

    const gemRollup = await store180.db.first(
      "SELECT request_count, weighted_units, input_tokens, output_tokens FROM usage_slice_rollups WHERE member_id = ? AND pool_key = 'gemini' AND slice_start_ms = ?",
      [yu.id, sliceMs]
    );
    assert.equal(Number(gemRollup.request_count), 3, "gemini 汇总必须为精确重算的 3 次（2 条归正 + 1 条原记录），严禁重复累加");
    assert.equal(Number(gemRollup.weighted_units), 132000, "gemini 加权总和必须精确等于 62000+28000+42000");

    const remainingAlerts = await store180.db.all("SELECT id FROM alerts WHERE id IN ('al_yu_rule', 'al_yu_pool')");
    assert.equal(remainingAlerts.length, 0, "无真实 3P 消耗后，对应未确认 3P 误报告警必须自动清理");

    const selfYu = await store180.getMemberSelfView(yu.id, t);
    assert.equal(selfYu.usageRules.poolRestriction.thirdPartyViolated, false, "迁移洗冤后余的 poolViolated 必须为 false");
    assert.equal(selfYu.balanceFen, 500, "余额必须分毫不差保持 500 分");
  });

  // 45 (v1.8.0 #2). 动态模型占位符解析与服务端权威分池覆盖（含老版本 v1.5.0 兼容）
  await test("model-pool:dynamic-alias-and-server-override", async () => {
    // 1) 统一安全分池与 isExplicit3pModel 矩阵一致性
    const cases = [
      ["", "gemini", false],
      ["MODEL_PLACEHOLDER_M532", "gemini", false],
      ["model_placeholder_m999", "gemini", false],
      ["UNKNOWN_INTERNAL_ENUM_X7", "gemini", false],
      ["Gemini 4 Neon (High)", "gemini", false],
      ["claude-opus-5-5-high", "3p", true],
      ["Claude Sonnet 4.5", "3p", true],
      ["gpt-oss-120b", "3p", true],
      ["o3-mini", "3p", true],
      ["deepseek-r1", "3p", true],
    ];
    for (const [m, expectedPool, expected3p] of cases) {
      assert.equal(engineClassifyPool(m), expectedPool, `billing-engine classifyModelPool(${m})`);
      assert.equal(collectorClassifyPool(m), expectedPool, `collector classifyModelPool(${m})`);
      assert.equal(engineIsExplicit3p(m), expected3p, `billing-engine isExplicit3pModel(${m})`);
      assert.equal(collectorIsExplicit3p(m), expected3p, `collector isExplicit3pModel(${m})`);
    }

    // 2) Mock LS GetUserStatus 返回 cascadeModelConfigData.clientModelConfigs -> 客户端动态解析占位符
    const lsServer = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          userStatus: {
            email: "alias-user@example.com",
            userTier: { id: "google_ai_ultra", name: "Google AI Ultra" },
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: "Gemini 4 Neon (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
                { displayName: "Claude Opus 5.5 (High)", model: "MODEL_PLACEHOLDER_M999" },
              ],
            },
          },
        })
      );
    });
    await new Promise((r) => lsServer.listen(0, "127.0.0.1", r));
    try {
      const port = lsServer.address().port;
      const status = await fetchLocalUserStatus({
        ANTIGRAVITY_LS_ADDRESS: `http://127.0.0.1:${port}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf-alias-test",
      });
      assert.equal(status.ok, true);
      assert.equal(status.modelAliasMap["model_placeholder_m532"], "Gemini 4 Neon (High)");
      assert.equal(status.modelAliasMap["model_placeholder_m999"], "Claude Opus 5.5 (High)");

      const lineGem = JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "MODEL_PLACEHOLDER_M532",
        created_at: "2026-12-02T09:10:00Z",
        input_tokens: 15000,
        output_tokens: 2000,
      });
      const evGem = extractNumericUsageFromLine(lineGem, "conv-alias-1", { modelAliasMap: status.modelAliasMap });
      assert.equal(evGem.modelName, "Gemini 4 Neon (High)");
      assert.equal(evGem.poolKey, "gemini");

      const line3p = JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "MODEL_PLACEHOLDER_M999",
        created_at: "2026-12-02T09:11:00Z",
        input_tokens: 10000,
        output_tokens: 1000,
      });
      const ev3p = extractNumericUsageFromLine(line3p, "conv-alias-1", { modelAliasMap: status.modelAliasMap });
      assert.equal(ev3p.modelName, "Claude Opus 5.5 (High)");
      assert.equal(ev3p.poolKey, "3p");

      // 同一行不论是否命中别名表，基于 rawModelName 的事件 ID 保持幂等一致
      const evGemRaw = extractNumericUsageFromLine(lineGem, "conv-alias-1", {});
      assert.equal(evGem.id, evGemRaw.id, "动态别名解析不得改变事件幂等 ID");
    } finally {
      await new Promise((r) => lsServer.close(r));
    }

    // 3) 服务端权威重判：老版本 v1.5.0 客户端将 MODEL_PLACEHOLDER_M532 标为 poolKey: "3p" 上报 -> 服务端强纠为 gemini 且零违规
    let t = Date.parse("2026-12-02T09:00:00Z");
    const dbOv = new DatabaseSync(":memory:");
    const storeOv = new LedgerStore(wrapNodeSqliteAdapter(dbOv), { nowFn: () => t });
    await storeOv.ensureSchema(SCHEMA_SQL);
    await storeOv.updateSettings({ restrict_3p_for_members: true });
    const legacyMem = await storeOv.createMember({ name: "老版本成员", joinStage: "active" });
    t += 60_000;
    await storeOv.ingestHeartbeat(legacyMem.member_token, {
      clientVersion: "1.5.0",
      usageEvents: [
        {
          id: "legacy_ph_evt_1",
          poolKey: "3p",
          modelName: "MODEL_PLACEHOLDER_M532",
          uncachedInputTokens: 30000,
          outputTokens: 3000,
          timestampMs: t - 5000,
        },
      ],
    });
    const storedRow = await storeOv.db.first("SELECT pool_key FROM usage_reports WHERE id = ?", [`${legacyMem.id}:legacy_ph_evt_1`]);
    assert.equal(storedRow.pool_key, "gemini", "服务端必须覆盖老客户端误标的 3p 并以 gemini 入库");
    const selfLegacy = await storeOv.getMemberSelfView(legacyMem.id, t);
    assert.equal(selfLegacy.usageRules.poolRestriction.thirdPartyViolated, false, "纠偏为 gemini 后严禁触发 3P 违规");
  });

  // 46 (v1.8.0 #3). 组长专属真实组员视角预览：严格 RBAC 权限、零写库不污染在线态、全异常态 100% 同源复现
  await test("owner-inspect:rbac-and-authentic-member-view", async () => {
    let t = Date.parse("2026-12-02T10:00:00Z");
    const dbIns = new DatabaseSync(":memory:");
    const storeIns = new LedgerStore(wrapNodeSqliteAdapter(dbIns), { nowFn: () => t });
    await storeIns.ensureSchema(SCHEMA_SQL);
    await storeIns.updateSettings({
      family_name: "一号家庭组",
      ledger_mode: "prepaid",
      gemini_fen_per_weekly_pct: 100,
      third_party_fen_per_weekly_pct: 180,
      pool_reserve_floor_pct: 20,
    });
    const d0 = await storeIns.getAdminDashboard(t);
    const owner = d0.members.find((m) => m.role === "owner");

    const yu = await storeIns.createMember({ name: "余", initialBalanceFen: 500, joinStage: "active" });
    await storeIns.confirmMemberRules(yu.member_token); // 确认 v2
    const bob = await storeIns.createMember({
      name: "小明",
      initialBalanceFen: 1000,
      joinStage: "active",
      boundAccountHash: engineAccountHash("bob-family@example.com"),
      boundAccountLockedByAdmin: true,
    });
    const charlie = await storeIns.createMember({ name: "陈思", initialBalanceFen: 500, joinStage: "pending_join" });
    const dave = await storeIns.createMember({ name: "老赵", initialBalanceFen: 200, joinStage: "active" });

    // 让余（v1.5.0）与小明（切号暂停）各上报一次心跳，记录各自 last_seen_at
    t += 30_000;
    await storeIns.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.8.0",
      accountHash: engineAccountHash("owner@example.com"),
      accountTier: "ultra",
      collectionStatus: "active",
    });
    await storeIns.ingestHeartbeat(yu.member_token, {
      clientVersion: "1.5.0",
      accountHash: "",
      collectionStatus: "active",
    });
    await storeIns.ingestHeartbeat(bob.member_token, {
      clientVersion: "1.8.0",
      accountHash: engineAccountHash("bob-personal@example.com"),
      collectionStatus: "paused_account_mismatch",
    });
    await storeIns.ingestHeartbeat(charlie.member_token, {
      clientVersion: "1.8.0",
      accountHash: engineAccountHash("charlie@example.com"),
      accountTier: "free",
      collectionStatus: "pending_join",
    });
    await storeIns.updateMember(dave.id, { status: "paused" });

    // 组长升规则至 v3（余留在 v2 -> needsRuleConfirm === true）
    t += 60_000;
    await storeIns.updateSettings({ restrict_3p_for_members: true });

    // 1) 普通成员视图绝不暴露 inspectableMembers，且 peers 不泄露 memberId
    const yuSelf = await storeIns.getMemberSelfView(yu.id, t);
    assert.equal("inspectableMembers" in yuSelf, false, "普通成员绝不得返回 inspectableMembers");
    assert.ok(yuSelf.peers.every((p) => !("id" in p)), "peers 列表严禁暴露其他成员 id");

    // 2) 组长视图必须返回 inspectableMembers
    const ownerSelf = await storeIns.getMemberSelfView(owner.id, t);
    assert.ok(Array.isArray(ownerSelf.inspectableMembers) && ownerSelf.inspectableMembers.length === 4);
    assert.equal(ownerSelf.inspectableMembers.find((x) => x.id === yu.id)?.needsRuleConfirm, true);
    assert.equal(ownerSelf.inspectableMembers.find((x) => x.id === dave.id)?.status, "paused");

    // 3) 权限硬拦截：普通成员 403、无效 token 401、不存在/跨组 404
    await assert.rejects(
      () => storeIns.getOwnerInspectedMemberView(yu.member_token, bob.id, t),
      (e) => e instanceof HttpError && e.status === 403,
      "普通成员调用 owner-inspect 必须严格返回 403"
    );
    await assert.rejects(
      () => storeIns.getOwnerInspectedMemberView("agf_invalid_token_xyz", yu.id, t),
      (e) => e instanceof HttpError && e.status === 401
    );
    await assert.rejects(
      () => storeIns.getOwnerInspectedMemberView(owner.memberToken, "nonexistent_mem", t),
      (e) => e instanceof HttpError && e.status === 404
    );

    // 4) 组长推进 10 分钟后预览全部 4 位组员：严格零写库，不污染双方 last_seen_at！
    const beforeOwnerSeen = (await storeIns.db.first("SELECT last_seen_at FROM members WHERE id = ?", [owner.id])).last_seen_at;
    const beforeYuSeen = (await storeIns.db.first("SELECT last_seen_at FROM members WHERE id = ?", [yu.id])).last_seen_at;
    t += 600_000;

    const insYu = await storeIns.getOwnerInspectedMemberView(owner.memberToken, yu.id, t);
    assert.equal(insYu.ok, true);
    assert.equal(insYu.member.needsRuleConfirm, true);
    assert.equal(insYu.diagnostics.lastClientVersion, "1.5.0");

    const insBob = await storeIns.getOwnerInspectedMemberView(owner.memberToken, bob.id, t);
    assert.equal(insBob.diagnostics.collectionStatus, "paused_account_mismatch");

    const insCharlie = await storeIns.getOwnerInspectedMemberView(owner.memberToken, charlie.id, t);
    assert.equal(insCharlie.member.joinStage, "pending_join");

    const insDave = await storeIns.getOwnerInspectedMemberView(owner.memberToken, dave.id, t);
    assert.equal(insDave.member.status, "paused", "预览已暂停成员绝不得抛错，必须返回真实 paused 视图");

    const afterOwnerSeen = (await storeIns.db.first("SELECT last_seen_at FROM members WHERE id = ?", [owner.id])).last_seen_at;
    const afterYuSeen = (await storeIns.db.first("SELECT last_seen_at FROM members WHERE id = ?", [yu.id])).last_seen_at;
    assert.equal(afterOwnerSeen, beforeOwnerSeen, "owner-inspect 绝不得修改组长 last_seen_at");
    assert.equal(afterYuSeen, beforeYuSeen, "owner-inspect 绝不得修改被预览组员 last_seen_at");

    // 5) Worker 路由 401/403/404/200 透传 + Collector 内存预览合成验证
    const d1Shim = {
      prepare(sql) {
        const stmt = dbIns.prepare(sql);
        let bound = [];
        return {
          bind(...args) {
            bound = args;
            return this;
          },
          async first() {
            return stmt.get(...bound) ?? null;
          },
          async all() {
            return { results: stmt.all(...bound) };
          },
          async run() {
            return stmt.run(...bound);
          },
        };
      },
      async batch(stmts) {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        return out;
      },
    };
    const workerEnv = { DB: d1Shim, ADMIN_SECRET: "unit-test-secret" };
    const r403 = await workerHandler.fetch(
      new Request(`https://ledger.example/api/member/owner-inspect?memberId=${encodeURIComponent(yu.id)}`, {
        headers: { "X-Member-Token": yu.member_token },
      }),
      workerEnv
    );
    assert.equal(r403.status, 403, "Worker 必须透传 403");
    const r200 = await workerHandler.fetch(
      new Request(`https://ledger.example/api/member/owner-inspect?memberId=${encodeURIComponent(yu.id)}`, {
        headers: { "X-Member-Token": owner.memberToken },
      }),
      workerEnv
    );
    assert.equal(r200.status, 200, "Worker 必须允许组长预览返回 200");

    // Collector 侧边栏合成：起本地模拟云端 HTTP 服务，切入余（待确认规则对比卡）与老赵（paused 红框），确认预览态绝不落盘
    const colDir = path.join(tmpDir, "owner-inspect-col");
    fs.mkdirSync(colDir, { recursive: true });
    const cfgPath = path.join(colDir, "config.json");
    const stPath = path.join(colDir, "state.json");
    const hOwnLocal = collectorAccountHash("owner@example.com");
    const insMockSrv = http.createServer(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/api/member/heartbeat" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, member: ownerSelf }));
        return;
      }
      if (u.pathname === "/api/member/owner-inspect" && req.method === "GET") {
        const mid = u.searchParams.get("memberId") || "";
        try {
          const out = await storeIns.getOwnerInspectedMemberView(owner.memberToken, mid, t);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(out));
        } catch (err) {
          res.writeHead(err.status || 400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => insMockSrv.listen(0, "127.0.0.1", r));
    try {
      const insPort = insMockSrv.address().port;
      const col = new MemberLedgerCollector({
        configPath: cfgPath,
        defaultConfigPath: path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "config.default.json"),
        statePath: stPath,
        transcriptRoots: [],
        fetchUserStatusImpl: async () => ({
          ok: true,
          loggedIn: true,
          accountHash: hOwnLocal,
          accountMasked: "own***@example.com",
          accountTier: "ultra",
          modelAliasMap: {},
        }),
        fetchQuotaSnapshotsImpl: async () => ({ ok: true, snapshots: [], hasSeparateArgonPool: false }),
      });
      col.saveConfig({ serverUrl: `http://127.0.0.1:${insPort}`, memberToken: owner.memberToken });
      await col.syncOnce();

      await col.inspectMember({ memberId: yu.id });
      const pubYu = col.getPublicState();
      assert.equal(pubYu.ownerInspect.active, true);
      assert.equal(pubYu.ownerInspect.targetName, "余");
      assert.equal(pubYu.ruleMismatch.mismatch, true, "预览待确认规则的余时必须原样合成 ruleMismatch 对比卡");
      assert.equal(fs.readFileSync(cfgPath, "utf8").includes(yu.id), false, "预览态绝不得写入 config.json");

      await col.inspectMember({ memberId: dave.id });
      const pubDave = col.getPublicState();
      assert.equal(pubDave.accountBlocked?.kind, "paused", "预览已暂停成员老赵必须合成 accountBlocked paused 红框");

      await col.inspectMember({ memberId: "self" });
      assert.equal(col.getPublicState().ownerInspect.active, false, "切回 self 必须立即退出预览态");
    } finally {
      await new Promise((r) => insMockSrv.close(r));
    }
  });

  // 47 (v1.8.0 #4). 慢网并发入队零丢失（心跳挂起期间新入队事件严禁被旧快照覆盖）
  await test("collector:slow-network-concurrent-enqueue-zero-loss", async () => {
    const colDir = path.join(tmpDir, "slow-net-col");
    const convDir = path.join(colDir, "brain", "conv-slow-1", ".system_generated", "logs");
    fs.mkdirSync(convDir, { recursive: true });
    const logPath = path.join(convDir, "transcript.jsonl");

    const nowMs = Date.now();
    const hAcct = collectorAccountHash("slow-user@example.com");
    let releaseHeartbeat;
    let heartbeatEntered;
    const heartbeatGate = new Promise((r) => {
      heartbeatEntered = r;
    });
    const heartbeatWait = new Promise((r) => {
      releaseHeartbeat = r;
    });

    const receivedBatches = [];
    const slowSrv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      receivedBatches.push(payload.usageEvents || []);
      if (receivedBatches.length === 1) {
        heartbeatEntered(payload);
        await heartbeatWait;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          member: {
            name: "慢网测试",
            role: "member",
            joinStage: "active",
            pricing: { ledgerMode: "board_only", ruleVersion: 1 },
            accountLock: { boundAccountHash: hAcct, isolationMode: "per_member_lock" },
          },
        })
      );
    });
    await new Promise((r) => slowSrv.listen(0, "127.0.0.1", r));
    try {
      const slowPort = slowSrv.address().port;
      const col = new MemberLedgerCollector({
        configPath: path.join(colDir, "config.json"),
        defaultConfigPath: path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "config.default.json"),
        statePath: path.join(colDir, "state.json"),
        transcriptRoots: [path.join(colDir, "brain")],
        fetchUserStatusImpl: async () => ({
          ok: true,
          loggedIn: true,
          accountHash: hAcct,
          accountMasked: "slo***@example.com",
          accountTier: "ultra",
          modelAliasMap: {},
        }),
        fetchQuotaSnapshotsImpl: async () => ({ ok: true, snapshots: [], hasSeparateArgonPool: false }),
      });
      col.saveConfig({ serverUrl: `http://127.0.0.1:${slowPort}`, memberToken: "agf_slow_net_test_token_123456" });
      const pid = col.config.profiles[0].profileId;
      col.config.profiles[0].boundAccountHash = hAcct;
      col.state.profileStates[pid] = {
        collectionState: COLLECTION_STATES.ACTIVE_MATCH,
      };
      // 先放 1 条待传旧事件
      col.state.pendingEvents = [
        {
          id: "ev_old_inflight_1",
          profileId: pid,
          accountHash: hAcct,
          poolKey: "gemini",
          modelName: "gemini-4-neon-xhigh",
          uncachedInputTokens: 10000,
          outputTokens: 1000,
          timestampMs: nowMs - 20_000,
        },
      ];
      // 锚定日志文件初始为空
      fs.writeFileSync(logPath, "", "utf8");
      col.state.fileOffsets[logPath.toLowerCase()] = 0;

      // 发起慢网同步（将在 slowSrv 挂起）
      const syncPromise = col.syncOnce();
      const sentPayload = await heartbeatGate;
      assert.equal(sentPayload.usageEvents.length, 1);
      assert.equal(sentPayload.usageEvents[0].id, "ev_old_inflight_1");

      // 挂起期间写入一条新对话日志并触发 tickAccountGuard 扫入队列并推进游标
      fs.appendFileSync(
        logPath,
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-xhigh",
          created_at: new Date(nowMs - 5000).toISOString(),
          input_tokens: 25000,
          output_tokens: 3000,
        }) + "\n",
        "utf8"
      );
      await col.tickAccountGuard();
      assert.equal(col.state.pendingEvents.length, 2, "挂起期间新事件必须成功入队");

      // 放行慢网心跳响应：第 1 批剔除 ev_old_inflight_1 后绝不覆盖新事件，第 2 批紧接着把 25000 token 新事件完整送达服务端（0 丢失）
      releaseHeartbeat();
      await syncPromise;

      const allDelivered = receivedBatches.flat();
      assert.equal(allDelivered.length, 2, "旧事件与慢网挂起期间并发扫入的新事件必须全部送达，0 丢失！");
      assert.equal(allDelivered[0].id, "ev_old_inflight_1");
      assert.equal(allDelivered[1].uncachedInputTokens, 25000, "挂起期间并发入队的 25000 token 新事件必须完整保留并送达");
      assert.equal(col.state.pendingEvents.length, 0, "全部送达后队列干净清空");
    } finally {
      await new Promise((r) => slowSrv.close(r));
    }
  });

  // 48 (v1.8.0 #5). 离线接管 Gemini 周池同源对齐校验：拒收个人号错位池且不授租约，对齐 ±180s 正常接管
  await test("failover:reject-unaligned-personal-gemini-pool", async () => {
    let t = Date.parse("2026-12-02T10:00:00Z");
    const dbFo = new DatabaseSync(":memory:");
    const storeFo = new LedgerStore(wrapNodeSqliteAdapter(dbFo), { nowFn: () => t });
    await storeFo.ensureSchema(SCHEMA_SQL);
    await storeFo.updateSettings({ quota_snapshot_authority: "owner_with_failover", ledger_mode: "prepaid" });

    const d0 = await storeFo.getAdminDashboard(t);
    const owner = d0.members.find((m) => m.role === "owner");
    const hOwner = engineAccountHash("fo-owner@example.com");
    const hPersonal = engineAccountHash("fo-personal@example.com");
    const hAligned = engineAccountHash("fo-aligned@example.com");
    const memPersonal = await storeFo.createMember({ name: "个人池成员", initialBalanceFen: 1000, joinStage: "active", boundAccountHash: hPersonal });
    const memAligned = await storeFo.createMember({ name: "同池成员", initialBalanceFen: 1000, joinStage: "active", boundAccountHash: hAligned });

    const groupResetIso = "2026-12-07T10:00:00Z";
    await storeFo.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.8.0",
      accountHash: hOwner,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 80.0, resetAt: groupResetIso, capturedAtMs: t }],
    });

    // 组长离线 6 分钟
    t += 6 * 60_000;

    // 个人池成员上报 resetAt 差 3 天的个人号 Gemini 快照 -> 必须拒收且不授予租约！
    const wrongResetIso = "2026-12-04T10:00:00Z";
    const resReject = await storeFo.ingestHeartbeat(memPersonal.member_token, {
      clientVersion: "1.8.0",
      accountHash: hPersonal,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 60.0, resetAt: wrongResetIso, capturedAtMs: t }],
    });
    assert.equal(resReject.acceptedQuotaSnapshots, 0, "错位个人 Gemini 周池必须被严格拒收");
    assert.ok(resReject.ignoredQuotaSnapshots >= 1);

    const leaseAfterReject = (await storeFo.getSettings("default"))._quotaLease;
    assert.equal(leaseAfterReject?.holderMemberId || "", "", "所有快照被拒收时严禁授予 5 分钟水位租约");
    assert.equal(Number(leaseAfterReject?.expiresAtMs || 0), 0, "拒收时租约过期时间必须保持 0");
    const dashAfterReject = await storeFo.getAdminDashboard(t);
    assert.equal(dashAfterReject.pools.gemini.weekly.remainingPct, 80.0, "全组水位必须保持原 80.0% 未被污染");

    // 同池成员上报 resetAt 对齐 ±120s 的合法 Gemini 快照 -> 正常接管并获得租约
    const alignedResetIso = "2026-12-07T10:02:00Z";
    const resAccept = await storeFo.ingestHeartbeat(memAligned.member_token, {
      clientVersion: "1.8.0",
      accountHash: hAligned,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 78.0, resetAt: alignedResetIso, capturedAtMs: t }],
    });
    assert.equal(resAccept.acceptedQuotaSnapshots, 1, "resetAt 对齐 ±180s 的同池组员必须顺利接管");
    const leaseAfterAccept = (await storeFo.getSettings("default"))._quotaLease;
    assert.equal(leaseAfterAccept?.holderMemberId, memAligned.id, "通过校验后才授予该成员水位租约");
    const dashAfterAccept = await storeFo.getAdminDashboard(t);
    assert.equal(dashAfterAccept.pools.gemini.weekly.remainingPct, 78.0);
  });

  // 49 (v1.8.0 #6). 回环精确 Host / 读写 Token 鉴权 / 代理密码脱敏 / Worker 请求体边界与 XSS/URL 白名单
  await test("security:loopback-host-token-and-proxy-redaction", async () => {
    const rawHttp = (port, { method = "GET", reqPath = "/", headers = {}, body = "" }) =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
      });

    const spawnServer = (scriptPath, env) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [scriptPath], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
        let buf = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { child.kill(); } catch {}
            reject(new Error(`启动超时: ${scriptPath}\n${buf}`));
          }
        }, 10000);
        child.stdout.on("data", (d) => {
          buf += d.toString("utf8");
          const line = buf.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
          if (line && !settled) {
            try {
              const parsed = JSON.parse(line.trim());
              settled = true;
              clearTimeout(timer);
              resolve({ child, info: parsed });
            } catch {}
          }
        });
        child.stderr.on("data", (d) => { buf += d.toString("utf8"); });
        child.once("exit", (code) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`进程提前退出 (${code}): ${buf}`));
          }
        });
      });

    const consoleDataDir = path.join(tmpDir, "sec-console-data");
    const panelCfgDir = path.join(tmpDir, "sec-panel-data");
    fs.mkdirSync(consoleDataDir, { recursive: true });
    fs.mkdirSync(panelCfgDir, { recursive: true });

    const { child: consoleProc, info: consoleInfo } = await spawnServer(
      path.join(PROJECT_ROOT, "local-console", "server.mjs"),
      { FAMILY_LEDGER_PORT: "0", FAMILY_LEDGER_DATA_DIR: consoleDataDir }
    );
    const { child: panelProc, info: panelInfo } = await spawnServer(
      path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "main.mjs"),
      {
        MEMBER_LEDGER_PORT: "0",
        MEMBER_LEDGER_CONFIG_PATH: path.join(panelCfgDir, "config.json"),
        MEMBER_LEDGER_STATE_PATH: path.join(panelCfgDir, "state.json"),
        ANTIGRAVITY_SIDECAR_WEB_PORT: "",
      }
    );

    try {
      // 1) local-console: 非法 Host 拦截（防 DNS Rebinding）
      const cBadHost = await rawHttp(consoleInfo.port, {
        reqPath: "/api/health",
        headers: { Host: "evil.rebind.attacker:18945" },
      });
      assert.equal(cBadHost.status, 403, "local-console 必须拒绝非法 Host");

      // 2) local-console: 未带 X-Console-Token 拦截 GET /api/admin/dashboard；带 Token 放行
      const cNoTok = await rawHttp(consoleInfo.port, {
        reqPath: "/api/admin/dashboard",
        headers: { Host: `127.0.0.1:${consoleInfo.port}` },
      });
      assert.equal(cNoTok.status, 403, "未携带 X-Console-Token 的 GET /api/admin/dashboard 必须拦截");

      const cIndex = await rawHttp(consoleInfo.port, {
        reqPath: "/",
        headers: { Host: `127.0.0.1:${consoleInfo.port}` },
      });
      assert.equal(cIndex.status, 200);
      assert.equal(cIndex.headers["x-frame-options"], "DENY");
      const consoleTok = /meta name="console-token" content="([^"]+)"/.exec(cIndex.text)?.[1];
      assert.ok(consoleTok && consoleTok.length >= 20);

      const cWithTok = await rawHttp(consoleInfo.port, {
        reqPath: "/api/admin/dashboard",
        headers: { Host: `127.0.0.1:${consoleInfo.port}`, "X-Console-Token": consoleTok },
      });
      assert.equal(cWithTok.status, 200);

      // GET /api/update/check?force=true 禁止写副作用 -> 405
      const cGetForce = await rawHttp(consoleInfo.port, {
        reqPath: "/api/update/check?force=true",
        headers: { Host: `127.0.0.1:${consoleInfo.port}`, "X-Console-Token": consoleTok },
      });
      assert.equal(cGetForce.status, 405, "GET /api/update/check?force=true 必须返回 405");

      // 更换云端 Origin 未重输 adminSecret 必须拦截
      const cSave1 = await rawHttp(consoleInfo.port, {
        method: "PATCH",
        reqPath: "/api/console-config",
        headers: {
          Host: `127.0.0.1:${consoleInfo.port}`,
          "X-Console-Token": consoleTok,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mode: "local", cloudWorkerUrl: "https://one.example.com", adminSecret: "sec-1" }),
      });
      assert.equal(cSave1.status, 200);
      const cOriginSwap = await rawHttp(consoleInfo.port, {
        method: "PATCH",
        reqPath: "/api/console-config",
        headers: {
          Host: `127.0.0.1:${consoleInfo.port}`,
          "X-Console-Token": consoleTok,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mode: "local", cloudWorkerUrl: "https://two.example.com", adminSecret: "" }),
      });
      assert.equal(cOriginSwap.status, 400, "更换 cloudWorkerUrl Origin 且未重输密钥必须拒绝");

      // 3) standalone main.mjs: 非法 Host 拦截、未带 X-Panel-Token 拦截 GET /api/state、未知路径 404 不泄露 Token
      const pBadHost = await rawHttp(panelInfo.port, {
        reqPath: "/",
        headers: { Host: "evil.rebind.attacker:18946" },
      });
      assert.equal(pBadHost.status, 403, "独立 main.mjs 必须拒绝非法 Host");

      const pUnknown = await rawHttp(panelInfo.port, {
        reqPath: "/arbitrary-unknown-path",
        headers: { Host: `127.0.0.1:${panelInfo.port}` },
      });
      assert.equal(pUnknown.status, 404, "独立 main.mjs 未知路径必须返回 404 且绝不泄露 panel-token");
      assert.equal(pUnknown.text.includes("panel-token"), false);

      const pNoTok = await rawHttp(panelInfo.port, {
        reqPath: "/api/state",
        headers: { Host: `127.0.0.1:${panelInfo.port}` },
      });
      assert.equal(pNoTok.status, 403, "独立 main.mjs 未带 X-Panel-Token 的 GET /api/state 必须返回 403");

      const pIndex = await rawHttp(panelInfo.port, {
        reqPath: "/",
        headers: { Host: `127.0.0.1:${panelInfo.port}` },
      });
      const panelTok = /meta name="panel-token" content="([^"]+)"/.exec(pIndex.text)?.[1];
      assert.ok(panelTok && panelTok.length >= 20);

      const pWithTok = await rawHttp(panelInfo.port, {
        reqPath: "/api/state",
        headers: { Host: `127.0.0.1:${panelInfo.port}`, "X-Panel-Token": panelTok },
      });
      assert.equal(pWithTok.status, 200);

      const pGetForce = await rawHttp(panelInfo.port, {
        reqPath: "/api/update/check?force=true",
        headers: { Host: `127.0.0.1:${panelInfo.port}`, "X-Panel-Token": panelTok },
      });
      assert.equal(pGetForce.status, 405);
    } finally {
      try { consoleProc.kill(); } catch {}
      try { panelProc.kill(); } catch {}
    }

    // 4) proxyUrl 密码脱敏与保存脱敏串不破坏原密码
    assert.equal(redactProxyUrl("http://alice:s3cr3t@127.0.0.1:7897"), "http://alice:***@127.0.0.1:7897");
    const proxyColDir = path.join(tmpDir, "proxy-redact-col");
    fs.mkdirSync(proxyColDir, { recursive: true });
    const proxyCol = new MemberLedgerCollector({
      configPath: path.join(proxyColDir, "config.json"),
      statePath: path.join(proxyColDir, "state.json"),
      transcriptRoots: [],
    });
    proxyCol.saveConfig({ proxyUrl: "http://alice:s3cr3t@127.0.0.1:7897" });
    const shownProxy = proxyCol.getPublicState().config.proxyUrl;
    assert.equal(shownProxy.includes("s3cr3t"), false, "getPublicState 不得泄露代理明文密码");
    assert.ok(shownProxy.includes("***"));
    proxyCol.saveConfig({ proxyUrl: shownProxy });
    assert.ok(proxyCol.config.proxyUrl.includes("s3cr3t"), "回传脱敏代理串保存时必须保留真实密码");

    // 5) 更新链接白名单 & app.js fmtTime 防 XSS 验证
    assert.equal(
      sanitizeGithubUpdateUrl("javascript:alert(1)"),
      "https://github.com/Curelove/agy-family-ledger/releases"
    );
    assert.equal(
      sanitizeGithubUpdateUrl("https://evil.example.com/fake.zip", ""),
      ""
    );
    assert.equal(
      sanitizeGithubUpdateUrl("https://objects.githubusercontent.com/github-production-release-asset/foo.zip", ""),
      "https://objects.githubusercontent.com/github-production-release-asset/foo.zip"
    );
    const appJsSrc = fs.readFileSync(path.join(PROJECT_ROOT, "local-console", "public", "app.js"), "utf8");
    const fmtFnMatch = /function fmtTime\(iso\) \{[\s\S]*?\n\}/.exec(appJsSrc);
    assert.ok(fmtFnMatch, "app.js 必须定义 fmtTime");
    const fmtTimeFn = new Function(`${fmtFnMatch[0]}; return fmtTime;`)();
    assert.equal(fmtTimeFn("<img src=x onerror=alert(1)>"), "--", "fmtTime 遇到非法 HTML 字符串必须固定返回 --");

    // 6) Worker：未知路由 404 不触发 D1 ensureSchema、缺凭证头 401 在读体前拦截、超 512 KB Body 返回 413
    let dbTouched = false;
    const trapDb = {
      prepare() {
        dbTouched = true;
        throw new Error("should not touch D1");
      },
      batch() {
        dbTouched = true;
        throw new Error("should not touch D1");
      },
    };
    const w404 = await workerHandler.fetch(new Request("https://ledger.example/does-not-exist"), { DB: trapDb, ADMIN_SECRET: "sec" });
    assert.equal(w404.status, 404);
    assert.equal(dbTouched, false, "未知路由 404 严禁触发 D1 ensureSchema");

    const w401 = await workerHandler.fetch(
      new Request("https://ledger.example/api/admin/settings", { method: "PATCH", body: "not-even-json" }),
      { DB: trapDb, ADMIN_SECRET: "sec" }
    );
    assert.equal(w401.status, 401);
    assert.equal(dbTouched, false, "无 X-Admin-Secret 必须在读体和查库前直接 401");

    const bigBody = JSON.stringify({ pad: "x".repeat(600 * 1024) });
    const w413 = await workerHandler.fetch(
      new Request("https://ledger.example/api/admin/settings", {
        method: "PATCH",
        headers: { "X-Admin-Secret": "sec", "Content-Type": "application/json" },
        body: bigBody,
      }),
      { DB: trapDb, ADMIN_SECRET: "sec" }
    );
    assert.equal(w413.status, 413, "超过 512 KB 请求体必须返回 413");
  });

  // 50 (v1.8.0 #7). 待入组单次锚定 + 旁观组编辑队列隔离 + 切离通知零新号泄露
  await test("pending-join:single-anchor-and-bystander-queue-isolation", async () => {
    const colDir = path.join(tmpDir, "pj-iso-col");
    const convDir = path.join(colDir, "brain", "conv-pj-1", ".system_generated", "logs");
    fs.mkdirSync(convDir, { recursive: true });
    const logPath = path.join(convDir, "transcript.jsonl");
    fs.writeFileSync(logPath, "line1\n", "utf8");

    let currentTier = "free";
    let cloudJoinStage = "pending_join";
    let currentEmail = "pj-user@example.com";
    const hUser = collectorAccountHash(currentEmail);
    const sentBodies = [];

    const pjSrv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      sentBodies.push({ url: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          member: {
            name: "待入组成员",
            role: "member",
            joinStage: cloudJoinStage,
            pricing: { ledgerMode: "board_only", ruleVersion: 1 },
            accountLock: { boundAccountHash: hUser, isolationMode: "per_member_lock" },
          },
        })
      );
    });
    await new Promise((r) => pjSrv.listen(0, "127.0.0.1", r));
    try {
      const pjPort = pjSrv.address().port;
      const col = new MemberLedgerCollector({
        configPath: path.join(colDir, "config.json"),
        defaultConfigPath: path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "config.default.json"),
        statePath: path.join(colDir, "state.json"),
        transcriptRoots: [path.join(colDir, "brain")],
        fetchUserStatusImpl: async () => ({
          ok: true,
          loggedIn: true,
          accountHash: collectorAccountHash(currentEmail),
          accountMasked: maskEmailForLocalDisplay(currentEmail),
          accountTier: currentTier,
          modelAliasMap: {},
        }),
        fetchQuotaSnapshotsImpl: async () => ({ ok: true, snapshots: [], hasSeparateArgonPool: false }),
      });

      // 创建待入组档案 A
      const inviteA = buildInviteCode({
        serverUrl: `http://127.0.0.1:${pjPort}`,
        memberToken: "agf_pending_group_a_token_123456",
        joinStage: "pending_join",
      });
      const profA = col.addOrUpdateProfile({ inviteCode: inviteA }, { selectNew: true });
      await col.syncOnce();
      assert.equal(col.state.profileStates[profA.profileId].collectionState, COLLECTION_STATES.PENDING_JOIN);

      // 模拟档位跃升 free -> ultra，但云端仍返回 pending_join：
      // 1) 本地仅标记 joinCandidateReady 触发一次同步，绝不提前切到 ACTIVE_MATCH！
      currentTier = "ultra";
      await col.tickAccountGuard();
      assert.equal(col.state.profileStates[profA.profileId].collectionState, COLLECTION_STATES.PENDING_JOIN, "云端未转正前本地绝不得提前改为 ACTIVE_MATCH");

      // 2) 云端确认转正 joinStage = "active" -> 唯一一次锚定并进入 ACTIVE_MATCH
      cloudJoinStage = "active";
      await col.syncOnce();
      assert.equal(col.state.profileStates[profA.profileId].collectionState, COLLECTION_STATES.ACTIVE_MATCH);

      // 放入 1 条活跃采集组 A 的待传事件，记录当前 fileOffsets
      col.state.pendingEvents.push({
        id: "active_a_evt_1",
        profileId: profA.profileId,
        accountHash: hUser,
        poolKey: "gemini",
        modelName: "gemini-4-neon-xhigh",
        uncachedInputTokens: 12000,
        outputTokens: 1500,
        timestampMs: Date.now(),
      });
      fs.appendFileSync(logPath, "unscanned-new-turn\n", "utf8");
      const offsetBeforeBystander = col.state.fileOffsets[logPath.toLowerCase()];

      // 添加、编辑并删除旁观档案 B（非当前活跃采集组） -> 严禁清空 A 的队列或推进全局游标！
      const inviteB = buildInviteCode({
        serverUrl: `http://127.0.0.1:${pjPort}`,
        memberToken: "agf_bystander_group_b_token_999999",
      });
      const profB = col.addOrUpdateProfile({ inviteCode: inviteB }, { selectNew: true });
      assert.equal(col.state.pendingEvents.some((e) => e.id === "active_a_evt_1"), true, "添加旁观档案严禁清空活跃组 A 的待传队列");
      assert.equal(col.state.fileOffsets[logPath.toLowerCase()], offsetBeforeBystander, "添加旁观档案严禁快进全局游标");

      col.saveConfig({ proxyUrl: "http://127.0.0.1:7897" });
      assert.equal(col.state.pendingEvents.some((e) => e.id === "active_a_evt_1"), true, "保存旁观档案配置严禁清空活跃组 A 队列");

      col.removeProfile(profB.profileId);
      assert.equal(col.state.pendingEvents.some((e) => e.id === "active_a_evt_1"), true, "删除旁观档案严禁清空活跃组 A 队列");

      // 3) 切到另一个个人账号，向旧组 A 发送切离暂停通知 -> accountHash 与 accountTier 必须为 ""（零新号泄露）
      sentBodies.length = 0;
      currentEmail = "secret-new-personal@example.com";
      currentTier = "pro";
      await col.syncOnce();
      const transitionCall = sentBodies.find((c) => c.body?.collectionStatus === "paused_account_mismatch");
      assert.ok(transitionCall, "切号后必须向旧组发送切离暂停通知");
      assert.equal(transitionCall.body.accountHash, "", "切离通知严禁向旧组泄露刚切入的新账号指纹");
      assert.equal(transitionCall.body.accountTier, "", "切离通知严禁向旧组泄露刚切入的新账号档位");
    } finally {
      await new Promise((r) => pjSrv.close(r));
    }
  });

  // 51 (v1.8.0 #8). 服务端权威时钟防抖窗 + confirmedResetFloorMs 单调不退化 + 结算上界 + 显式 0 单价全链路保留
  await test("billing:server-clock-pending-reset-event-upper-bound-and-zero-price", async () => {
    let t = Date.parse("2026-12-02T10:00:00Z");
    const dbClk = new DatabaseSync(":memory:");
    const storeClk = new LedgerStore(wrapNodeSqliteAdapter(dbClk), { nowFn: () => t });
    await storeClk.ensureSchema(SCHEMA_SQL);
    await storeClk.updateSettings({
      ledger_mode: "prepaid",
      gemini_fen_per_weekly_pct: 0,
      third_party_fen_per_weekly_pct: 0,
    });

    // 1) 显式 0 单价全链路保留
    const s0 = await storeClk.getSettings("default");
    assert.equal(s0.gemini_fen_per_weekly_pct, 0, "显式 0 单价必须保留，严禁被 || 改成默认正价");
    assert.equal(s0.third_party_fen_per_weekly_pct, 0);
    assert.ok(formatPricingRuleSummary(s0).includes("¥0.00"), "规则摘要必须忠实显示 ¥0.00");
    const zeroInvite = buildInviteCode({
      serverUrl: "https://zero.example",
      memberToken: "agf_zero_price_token_1234567890",
      ledgerMode: "prepaid",
      geminiFenPerWeeklyPct: 0,
      thirdPartyFenPerWeeklyPct: 0,
    });
    const parsedZero = parseInviteCode(zeroInvite);
    assert.equal(parsedZero.agreedRules.geminiFenPerWeeklyPct, 0, "parseInviteCode 必须保留显式 0 单价");
    assert.equal(parsedZero.agreedRules.thirdPartyFenPerWeeklyPct, 0);

    const d0 = await storeClk.getAdminDashboard(t);
    const owner = d0.members.find((m) => m.role === "owner");
    const mem = await storeClk.createMember({ name: "零价成员", initialBalanceFen: 500, joinStage: "active" });
    await storeClk.confirmMemberRules(mem.member_token);
    const hOwner = engineAccountHash("clk-owner@example.com");

    // 2) 建立基线快照后，单次心跳塞入两条间隔 8 分钟的伪造 capturedAtMs 快照 -> 服务端时钟防抖必须拦截，不能绕过 6.5m 窗
    const baseReset = "2026-12-06T10:00:00Z";
    const earlyReset = "2026-12-09T10:00:00Z";
    await storeClk.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.8.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 80.0, resetAt: baseReset, capturedAtMs: t }],
    });
    t += 60_000;
    await storeClk.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.8.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 98.0, resetAt: earlyReset, capturedAtMs: t - 480_000 },
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 97.0, resetAt: earlyReset, capturedAtMs: t },
      ],
    });
    const dashSingleReq = await storeClk.getAdminDashboard(t);
    assert.equal(dashSingleReq.pools.gemini.weekly.resetAt, baseReset, "单次心跳多条快照严禁绕过服务端 6.5 分钟观察窗");

    // 3) 同一 confirmedOwnerHash 下 > 30 小时后，旧周期过期副本依然被单调守卫拦截（不再 24h 过期失效）
    t += 30 * 3600 * 1000;
    const staleOldReset = "2026-12-05T10:00:00Z";
    const resStale = await storeClk.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.8.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 40.0, resetAt: staleOldReset, capturedAtMs: t }],
    });
    assert.equal(resStale.acceptedQuotaSnapshots, 0, "同一组长下超过 24h 后 confirmedResetFloorMs 仍须单调拦截旧周期回滚");

    // 4) settleWeeklyDrop 逐事件时间上界：同 5 分钟切片内晚于 capturedAtMs + 5000 的事件不得混入上一次结算
    const sliceBase = Math.floor(t / 300_000) * 300_000 + 300_000;
    t = sliceBase + 30_000; // 切片内 +30s
    await storeClk.ingestHeartbeat(mem.member_token, {
      usageEvents: [
        { id: "ev_before_cap", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: sliceBase + 20_000 },
        { id: "ev_after_cap", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 60000, outputTokens: 10000, timestampMs: sliceBase + 60_000 },
      ],
    });
    // 快照采于 sliceBase + 30_000，ev_after_cap 在 +60_000 (> capturedAtMs + 5000)
    await storeClk.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.8.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 78.0, resetAt: baseReset, capturedAtMs: sliceBase + 30_000 }],
    });
    const evBeforeRow = await storeClk.db.first("SELECT settled_snapshot_id FROM usage_reports WHERE id = ?", [`${mem.id}:ev_before_cap`]);
    const evAfterRow = await storeClk.db.first("SELECT settled_snapshot_id FROM usage_reports WHERE id = ?", [`${mem.id}:ev_after_cap`]);
    assert.ok(Number(evBeforeRow.settled_snapshot_id) > 0, "早于快照采集时刻的事件必须被结算");
    assert.equal(evAfterRow.settled_snapshot_id, null, "同切片内晚于 capturedAtMs + 5000 的事件严禁混入前一次结算");

    // 零单价扣费断言：虽然分摊了 2% 消耗，但余额保持 500 分不变
    const selfZero = await storeClk.getMemberSelfView(mem.id, t);
    assert.equal(selfZero.balanceFen, 500, "显式 0 单价分摊扣费必须严格为 0 分");
  });

  // 52 (v1.8.0 #9). 禁用 3P 规则生效时间界（不追判历史）与无 3P 快照时 24h 兜底窗
  await test("billing:restrict-3p-effective-start-and-no-snapshot-24h-window", async () => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const db3p = new DatabaseSync(":memory:");
    const store3p = new LedgerStore(wrapNodeSqliteAdapter(db3p), { nowFn: () => t });
    await store3p.ensureSchema(SCHEMA_SQL);
    const mem = await store3p.createMember({ name: "历史合法成员", joinStage: "active" });

    // T0：此时尚未开启禁用 3P，成员合法调用 Claude 3P
    await store3p.ingestHeartbeat(mem.member_token, {
      usageEvents: [
        { id: "pre_ban_3p", modelName: "claude-opus-5-5-high", uncachedInputTokens: 20000, outputTokens: 2000, timestampMs: t },
      ],
    });

    // T0 + 10 分钟：组长开启禁用 3P -> 不得事后追判 10 分钟前的合法调用！
    t += 10 * 60_000;
    await store3p.updateSettings({ restrict_3p_for_members: true });
    const selfAfterBan = await store3p.getMemberSelfView(mem.id, t + 1000);
    assert.equal(selfAfterBan.usageRules.poolRestriction.thirdPartyViolated, false, "开启禁用 3P 前的历史合法调用绝不得事后追判违规");

    // T0 + 20 分钟：成员再次调用 3P -> 必须立即判定违规
    t += 10 * 60_000;
    await store3p.ingestHeartbeat(mem.member_token, {
      usageEvents: [
        { id: "post_ban_3p", modelName: "claude-opus-5-5-high", uncachedInputTokens: 20000, outputTokens: 2000, timestampMs: t },
      ],
    });
    const selfAfterPostBan = await store3p.getMemberSelfView(mem.id, t + 1000);
    assert.equal(selfAfterPostBan.usageRules.poolRestriction.thirdPartyViolated, true, "开启禁用 3P 后的新调用必须精准触发违规");

    // 无 3P 周快照时推进 48 小时 -> 超出 24h 兜底窗不再误报旧记录
    t += 48 * 3600 * 1000;
    const self48hLater = await store3p.getMemberSelfView(mem.id, t);
    assert.equal(self48hLater.usageRules.poolRestriction.thirdPartyViolated, false, "无 3P 周快照时仅统计最近 24h，48h 前记录不得继续误报");
  });

  // 53 (v1.8.0 #10). 打包脚本安全边界（保留无关文件、拦危险路径、白名单拒符号链接）与更新器 SemVer/缓存加固
  await test("packaging:safe-out-dir-preserves-unrelated-files-and-rejects-symlinks", async () => {
    // 1) 危险输出路径拦截
    assert.throws(() => validateOutDir(path.parse(PROJECT_ROOT).root, PROJECT_ROOT), /根目录/);
    assert.throws(() => validateOutDir(PROJECT_ROOT, PROJECT_ROOT), /项目根目录/);
    assert.throws(() => validateOutDir(path.dirname(PROJECT_ROOT), PROJECT_ROOT), /上级目录/);
    assert.throws(() => validateOutDir(os.homedir(), PROJECT_ROOT), /用户主目录/);

    // 2) 安全输出目录内的无关文件必须原样保留不被删除
    const safeOut = path.join(tmpDir, "safe-dist-keep");
    fs.mkdirSync(safeOut, { recursive: true });
    const sentinelFile = path.join(safeOut, "unrelated_keep.txt");
    fs.writeFileSync(sentinelFile, "DO_NOT_DELETE_ME", "utf8");
    const built = buildReleasePackage({ outDir: safeOut });
    assert.equal(fs.readFileSync(sentinelFile, "utf8"), "DO_NOT_DELETE_ME", "buildReleasePackage 绝不得删掉输出目录中的无关文件");
    assert.ok(fs.existsSync(built.zipFilePath));
    assert.ok(fs.existsSync(built.sumsPath));

    // 3) copyCleanPlugin 白名单忽略额外敏感文件，并严拒符号链接
    const fakePluginSrc = path.join(tmpDir, "fake-plugin-src");
    copyCleanPlugin(path.join(PROJECT_ROOT, "member-plugin"), fakePluginSrc);
    fs.writeFileSync(path.join(fakePluginSrc, "extra_secret.json"), '{"token":"secret"}', "utf8");
    const cleanDst = path.join(tmpDir, "fake-plugin-clean-dst");
    copyCleanPlugin(fakePluginSrc, cleanDst);
    assert.equal(fs.existsSync(path.join(cleanDst, "extra_secret.json")), false, "白名单复制必须忽略非白名单额外文件");

    const symTarget = path.join(tmpDir, "sym-target-dir");
    fs.mkdirSync(symTarget, { recursive: true });
    const symPath = path.join(fakePluginSrc, "evil_link");
    let createdLink = false;
    try {
      fs.symlinkSync(symTarget, symPath, process.platform === "win32" ? "junction" : "dir");
      createdLink = true;
    } catch {}
    if (createdLink) {
      assert.throws(
        () => copyCleanPlugin(fakePluginSrc, path.join(tmpDir, "fake-plugin-sym-dst")),
        /符号链接/,
        "源目录出现符号链接/junction 必须立即拦截拒绝打包"
      );
    }

    // 4) UpdateService: SemVer 预发布数字排序 + 拒绝未来时间戳与旧仓库缓存
    assert.equal(compareSemver("1.8.0-rc.10", "1.8.0-rc.2"), 1, "SemVer 预发布数字标识 rc.10 必须大于 rc.2");
    assert.equal(compareSemver("1.8.0", "1.8.0-rc.10"), 1);

    const updCachePath = path.join(tmpDir, "upd-hardening-cache.json");
    let fetchCount = 0;
    const updSvc = new UpdateService({
      cachePath: updCachePath,
      pluginRoot: path.join(PROJECT_ROOT, "member-plugin"),
      fetchJsonImpl: async () => {
        fetchCount++;
        return {
          tag_name: "v1.9.0",
          name: "v1.9.0",
          html_url: "https://evil.attacker.example/phish",
          published_at: "2026-12-03T00:00:00Z",
          body: "release notes",
          assets: [{ name: "a.zip", size: 123, browser_download_url: "https://evil.attacker.example/a.zip" }],
        };
      },
    });
    // 写入未来时间戳缓存 -> checkForUpdates 必须判定失效并重新拉取
    fs.writeFileSync(
      updCachePath,
      JSON.stringify({
        ok: true,
        latestVersion: "1.9.9",
        repoUrl: "https://github.com/Curelove/agy-family-ledger",
        checkedAt: Date.now() + 3600_000,
      }),
      "utf8"
    );
    const resUpd = await updSvc.checkForUpdates({ force: false });
    assert.equal(fetchCount, 1, "未来时间戳缓存必须判定无效并重新拉取");
    assert.equal(resUpd.releaseUrl, "https://github.com/Curelove/agy-family-ledger/releases", "非 GitHub releaseUrl 必须回退官方地址");
    assert.equal(resUpd.zipDownloadUrl, "", "非 GitHub/objects.githubusercontent.com ZIP 下载链接必须过滤为空");

    // 写入不同 repoUrl 缓存 -> getCachedResult 必须返回 null
    fs.writeFileSync(
      updCachePath,
      JSON.stringify({
        ok: true,
        latestVersion: "2.0.0",
        repoUrl: "https://github.com/other/repo",
        checkedAt: Date.now() - 1000,
      }),
      "utf8"
    );
    assert.equal(updSvc.getCachedResult(), null, "不同 repoUrl 的旧缓存必须被忽略");
  });

  // =========================================================================
  // v1.9.0 规则模板、联动分段退差、24h 余量回收、纯 zlib 安全更新与 DLP 回归测试（54 ~ 60）
  // =========================================================================

  // 辅助：将 Node DatabaseSync 包装为模拟 Cloudflare D1 绑定，直测 worker/index.mjs 路由
  function createMockD1FromSqlite(sqliteDb) {
    const makePrepared = (sql, boundParams = []) => ({
      sql,
      boundParams,
      bind(...params) {
        return makePrepared(sql, params);
      },
      async first() {
        const row = sqliteDb.prepare(sql).get(...boundParams);
        return row ?? null;
      },
      async all() {
        return { results: sqliteDb.prepare(sql).all(...boundParams) };
      },
      async run() {
        const res = sqliteDb.prepare(sql).run(...boundParams);
        return {
          success: true,
          meta: {
            changes: Number(res?.changes ?? 0),
            last_row_id: Number(res?.lastInsertRowid ?? 0),
          },
        };
      },
    });
    return {
      prepare(sql) {
        return makePrepared(sql, []);
      },
      async batch(preparedList = []) {
        const results = [];
        sqliteDb.exec("BEGIN IMMEDIATE");
        try {
          for (const p of preparedList) {
            const res = sqliteDb.prepare(p.sql).run(...(p.boundParams || []));
            results.push({
              success: true,
              meta: {
                changes: Number(res?.changes ?? 0),
                last_row_id: Number(res?.lastInsertRowid ?? 0),
              },
            });
          }
          sqliteDb.exec("COMMIT");
          return results;
        } catch (err) {
          try { sqliteDb.exec("ROLLBACK"); } catch {}
          throw err;
        }
      },
    };
  }

  // 54 (v1.9.0 #1). v180 -> v190 平滑迁移：存量 4 人 default 组 100% 零改动 + 预置规则模板幂等入库
  await test("migration:v180-to-v190-zero-touch-default-group-and-preset-template-seed", async () => {
    const t = Date.parse("2026-12-02T08:00:00Z");
    const nowIso = new Date(t).toISOString();
    const db180 = new DatabaseSync(":memory:");

    // 真实复刻 v1.8.0 表结构（无 rule_templates 表、无 slice_allocations.pricing_note、无 alerts.cycle_key）
    db180.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE group_settings (group_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (group_id, key));
      CREATE TABLE members (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member', member_token TEXT NOT NULL UNIQUE,
        balance_fen INTEGER NOT NULL DEFAULT 0, low_balance_fen INTEGER NOT NULL DEFAULT 200,
        status TEXT NOT NULL DEFAULT 'active', join_stage TEXT NOT NULL DEFAULT 'active',
        joined_at_ms INTEGER NOT NULL DEFAULT 0, join_probe_json TEXT NOT NULL DEFAULT '{}',
        accepted_rule_version INTEGER NOT NULL DEFAULT 1, bound_account_hash TEXT NOT NULL DEFAULT '',
        bound_account_locked_by_admin INTEGER NOT NULL DEFAULT 0, account_tier TEXT NOT NULL DEFAULT '',
        collection_status TEXT NOT NULL DEFAULT 'active', devices_json TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '', last_seen_at TEXT, last_client_version TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE usage_reports (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', member_id TEXT NOT NULL,
        slice_start_ms INTEGER NOT NULL, event_ts_ms INTEGER NOT NULL DEFAULT 0, pool_key TEXT NOT NULL,
        model_name TEXT NOT NULL DEFAULT '', request_count INTEGER NOT NULL DEFAULT 0,
        uncached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        weighted_units REAL NOT NULL DEFAULT 0, settled_snapshot_id INTEGER DEFAULT NULL, reported_at TEXT NOT NULL
      );
      CREATE TABLE usage_slice_rollups (
        group_id TEXT NOT NULL DEFAULT 'default', pool_key TEXT NOT NULL, slice_start_ms INTEGER NOT NULL,
        member_id TEXT NOT NULL, request_count INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, weighted_units REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
        PRIMARY KEY (group_id, pool_key, slice_start_ms, member_id)
      );
      CREATE TABLE member_week_totals (
        group_id TEXT NOT NULL DEFAULT 'default', pool_key TEXT NOT NULL, week_bucket TEXT NOT NULL,
        member_id TEXT NOT NULL, attributed_pct REAL NOT NULL DEFAULT 0, charge_fen INTEGER NOT NULL DEFAULT 0,
        weighted_units REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
        PRIMARY KEY (group_id, pool_key, week_bucket, member_id)
      );
      CREATE TABLE pool_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL DEFAULT 'default', pool_key TEXT NOT NULL,
        window_key TEXT NOT NULL, remaining_pct REAL NOT NULL, reset_at TEXT,
        reporter_member_id TEXT NOT NULL, captured_at_ms INTEGER NOT NULL, account_hash TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE slice_allocations (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', pool_key TEXT NOT NULL,
        slice_start_ms INTEGER NOT NULL, week_bucket TEXT NOT NULL, member_id TEXT NOT NULL,
        pool_drop_pct REAL NOT NULL, member_share_ratio REAL NOT NULL, attributed_pct REAL NOT NULL,
        weighted_units REAL NOT NULL, unit_price_fen_per_pct INTEGER NOT NULL,
        charge_fen INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
      );
      CREATE TABLE transactions (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', member_id TEXT NOT NULL,
        kind TEXT NOT NULL, amount_fen INTEGER NOT NULL, balance_after_fen INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
      );
      CREATE TABLE rule_changes (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', rule_version INTEGER NOT NULL,
        changed_fields_json TEXT NOT NULL, prev_summary TEXT NOT NULL, next_summary TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
      );
      CREATE TABLE alerts (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL DEFAULT 'default', kind TEXT NOT NULL,
        severity TEXT NOT NULL, pool_key TEXT NOT NULL DEFAULT '', member_id TEXT NOT NULL DEFAULT '',
        missing_pct REAL NOT NULL DEFAULT 0, title TEXT NOT NULL, detail TEXT NOT NULL,
        acknowledged INTEGER NOT NULL DEFAULT 0, qq_notified INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
      );
    `);

    db180.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run("_internal_schema_ver", "180", nowIso);
    db180.prepare("INSERT INTO groups (id, name, sort_order, status, created_at, updated_at) VALUES ('default', '老牌四人组', 0, 'active', ?, ?)").run(nowIso, nowIso);

    const insGs = db180.prepare("INSERT INTO group_settings (group_id, key, value, updated_at) VALUES ('default', ?, ?, ?)");
    const seedDefaultSettings = {
      family_name: "老牌四人组",
      ledger_mode: "prepaid",
      calibration_dry_run: false,
      rule_version: 6,
      pricing_mode: "weekly_pct",
      gemini_fen_per_weekly_pct: 100,
      third_party_fen_per_weekly_pct: 180,
      member_weekly_cap_pct: 25,
      restrict_3p_for_members: true,
      quota_snapshot_authority: "owner_with_failover",
    };
    for (const [k, v] of Object.entries(seedDefaultSettings)) {
      insGs.run(k, JSON.stringify(v), nowIso);
    }

    const insM = db180.prepare(
      `INSERT INTO members (id, group_id, name, role, member_token, balance_fen, low_balance_fen, status, join_stage, accepted_rule_version, last_client_version, created_at, updated_at)
       VALUES (?, 'default', ?, ?, ?, ?, 200, 'active', 'active', 6, '1.8.0', ?, ?)`
    );
    insM.run("owner_self", "组长", "owner", "agf_v180_owner_01", 0, nowIso, nowIso);
    insM.run("mem_a", "成员甲", "member", "agf_v180_mema_02", 1450, nowIso, nowIso);
    insM.run("mem_b", "成员乙", "member", "agf_v180_memb_03", 2890, nowIso, nowIso);
    insM.run("mem_c", "成员丙", "member", "agf_v180_memc_04", 620, nowIso, nowIso);

    const insTx = db180.prepare(
      "INSERT INTO transactions (id, group_id, member_id, kind, amount_fen, balance_after_fen, note, created_at) VALUES (?, 'default', ?, 'topup', ?, ?, '建档预存', ?)"
    );
    insTx.run("tx_180_a", "mem_a", 2000, 2000, nowIso);
    insTx.run("tx_180_b", "mem_b", 3000, 3000, nowIso);
    insTx.run("tx_180_c", "mem_c", 1000, 1000, nowIso);

    const wb = "reset:2026-12-08";
    db180.prepare(
      "INSERT INTO slice_allocations (id, group_id, pool_key, slice_start_ms, week_bucket, member_id, pool_drop_pct, member_share_ratio, attributed_pct, weighted_units, unit_price_fen_per_pct, charge_fen, created_at) VALUES ('gemini:1:mem_a', 'default', 'gemini', ?, ?, 'mem_a', 5.5, 1, 5.5, 900000, 100, 550, ?)"
    ).run(t - 600_000, wb, nowIso);
    db180.prepare(
      "INSERT INTO member_week_totals (group_id, pool_key, week_bucket, member_id, attributed_pct, charge_fen, weighted_units, updated_at) VALUES ('default', 'gemini', ?, 'mem_a', 5.5, 550, 900000, ?)"
    ).run(wb, nowIso);
    db180.prepare(
      "INSERT INTO pool_snapshots (group_id, pool_key, window_key, remaining_pct, reset_at, reporter_member_id, captured_at_ms) VALUES ('default', 'gemini', 'weekly', 94.5, '2026-12-08T08:00:00Z', 'owner_self', ?)"
    ).run(t - 300_000);

    // 迁移前快照存量数据
    const gsBefore = db180.prepare("SELECT key, value, updated_at FROM group_settings WHERE group_id = 'default' ORDER BY key").all();
    const txBefore = db180.prepare("SELECT * FROM transactions ORDER BY id").all();
    const memBefore = db180.prepare("SELECT id, balance_fen, accepted_rule_version, status FROM members ORDER BY id").all();

    const store190 = new LedgerStore(wrapNodeSqliteAdapter(db180), { nowFn: () => t });
    // 连续运行两次 ensureSchema，验证幂等
    await store190.ensureSchema(SCHEMA_SQL);
    await store190.ensureSchema(SCHEMA_SQL);

    const verRow = await store190.db.first("SELECT value FROM settings WHERE key = '_internal_schema_ver'");
    assert.equal(Number(verRow?.value), 190, "v180 升级后 _internal_schema_ver 必须为 190");

    // 校验 'default' 组零改动
    const gsAfter = db180.prepare("SELECT key, value, updated_at FROM group_settings WHERE group_id = 'default' ORDER BY key").all();
    assert.deepEqual(gsAfter, gsBefore, "v180->v190 迁移严禁写入或修改 default 组的任何 group_settings 行");
    const txAfter = db180.prepare("SELECT * FROM transactions ORDER BY id").all();
    assert.deepEqual(txAfter, txBefore, "存量流水表必须 100% 零改动");
    const memAfter = db180.prepare("SELECT id, balance_fen, accepted_rule_version, status FROM members ORDER BY id").all();
    assert.deepEqual(memAfter, memBefore, "存量 4 位成员余额与规则确认版本必须 100% 零改动");

    const defSettings = await store190.getSettings("default");
    assert.equal(defSettings.rule_version, 6);
    assert.equal(defSettings.gemini_fen_per_weekly_pct, 100);
    assert.equal(defSettings.third_party_fen_per_weekly_pct, 180);
    assert.equal(defSettings.third_party_pricing_mode, "flat", "存量 default 组 3P 计价模式必须保持 flat");
    assert.equal(defSettings.owner_reclaim_enabled, false, "存量 default 组余量回收开关必须保持关闭 (false)");
    assert.equal(Number(defSettings.owner_reclaim_enabled), 0);
    assert.equal(defSettings.member_weekly_cap_pct, 25);
    assert.equal(defSettings.restrict_3p_for_members, true);

    const allocRow = await store190.db.first("SELECT pricing_note, charge_fen FROM slice_allocations WHERE id = 'gemini:1:mem_a'");
    assert.equal(allocRow.pricing_note, "", "存量分摊行的扩展列 pricing_note 默认应为空串");
    assert.equal(Number(allocRow.charge_fen), 550);

    // 校验预置规则模板入库
    const templates = await store190.listTemplates();
    const preset5p = templates.find((x) => x.id === "tpl_preset_5p_linked_reclaim");
    const presetBoard = templates.find((x) => x.id === "tpl_preset_board_default");
    assert.ok(preset5p, "必须预置 5 人联动模板 tpl_preset_5p_linked_reclaim");
    assert.ok(presetBoard, "必须预置纯看板协作模板 tpl_preset_board_default");
    assert.equal(preset5p.isBuiltin, true);
    assert.equal(preset5p.rules.ledger_mode, "prepaid");
    assert.equal(preset5p.rules.recommended_member_count, 5);
    assert.equal(preset5p.rules.gemini_fen_per_weekly_pct, 90);
    assert.equal(preset5p.rules.third_party_pricing_mode, "linked_gemini");
    assert.equal(preset5p.rules.third_party_linked_sub_fen_per_pct, 60);
    assert.equal(preset5p.rules.third_party_linked_over_fen_per_pct, 120);
    assert.equal(preset5p.rules.third_party_fen_per_weekly_pct, 120);
    assert.equal(preset5p.rules.member_weekly_cap_pct, 0);
    assert.equal(preset5p.rules.restrict_3p_for_members, false);
    assert.equal(preset5p.rules.owner_reclaim_enabled, true);
    assert.equal(preset5p.rules.owner_reclaim_hours, 24);
    assert.equal(preset5p.rules.owner_reclaim_threshold_pct, 20);
    assert.ok(preset5p.summaryText.includes("¥0.90/1%") && preset5p.summaryText.includes("¥0.60/1%") && preset5p.summaryText.includes("¥1.20/1%"));
    assert.ok(preset5p.summaryText.includes("24h") && preset5p.summaryText.includes("20%"));
    assert.equal(presetBoard.rules.ledger_mode, "board_only");
  });

  // 55 (v1.9.0 #2). 规则模板库 CRUD、预置模板可编辑/防覆盖、按模板建组、防误升 rule_version 与重命名零升版
  await test("templates:crud-edit-preset-create-group-from-template-and-no-spurious-rule-bump", async () => {
    const t = Date.parse("2026-12-02T09:00:00Z");
    const dbT = new DatabaseSync(":memory:");
    const storeT = new LedgerStore(wrapNodeSqliteAdapter(dbT), { nowFn: () => t });
    await storeT.ensureSchema(SCHEMA_SQL);

    // 1) sanitizeTemplateRules 必须剔除组专属字段并在 linked_gemini 下镜像 over 价格
    const sanitized = sanitizeTemplateRules({
      family_name: "应被剔除的组名",
      rule_version: 99,
      shared_account_hash: "0123456789abcdef0123",
      has_separate_argon_pool: true,
      recommended_member_count: 5,
      ledger_mode: "prepaid",
      gemini_fen_per_weekly_pct: 90,
      third_party_pricing_mode: "linked_gemini",
      third_party_fen_per_weekly_pct: 999,
      third_party_linked_sub_fen_per_pct: 60,
      third_party_linked_over_fen_per_pct: 120,
      owner_reclaim_enabled: true,
      owner_reclaim_hours: 24,
      owner_reclaim_threshold_pct: 20,
    });
    assert.equal("family_name" in sanitized, false);
    assert.equal("rule_version" in sanitized, false);
    assert.equal("shared_account_hash" in sanitized, false);
    assert.equal("has_separate_argon_pool" in sanitized, false);
    assert.equal(sanitized.third_party_fen_per_weekly_pct, 120, "linked_gemini 模式下应镜像超出段单价");

    // 2) listTemplates & 按预置模板创建新家庭组（绝不碰 default 组）
    const initList = await storeT.listTemplates();
    assert.equal(initList.length, 2);
    const createdGrp = await storeT.createGroup({
      name: "五人联动新组",
      ownerName: "五组长",
      templateId: "tpl_preset_5p_linked_reclaim",
    });
    const gId = createdGrp.group.id;
    const gSet = await storeT.getSettings(gId);
    assert.equal(gSet.rule_version, 1, "按模板新建组初始 rule_version 必须为 1");
    assert.equal(gSet.family_name, "五人联动新组");
    assert.equal(gSet.ledger_mode, "prepaid");
    assert.equal(gSet.gemini_fen_per_weekly_pct, 90);
    assert.equal(gSet.third_party_pricing_mode, "linked_gemini");
    assert.equal(gSet.third_party_linked_sub_fen_per_pct, 60);
    assert.equal(gSet.third_party_linked_over_fen_per_pct, 120);
    assert.equal(gSet.owner_reclaim_enabled, true);
    assert.equal(gSet.owner_reclaim_hours, 24);
    assert.equal(gSet.owner_reclaim_threshold_pct, 20);

    const defSet = await storeT.getSettings("default");
    assert.equal(defSet.ledger_mode, "board_only", "按模板新建组不得改动 default 组");
    assert.equal(defSet.third_party_pricing_mode, "flat");
    assert.equal(defSet.owner_reclaim_enabled, false);

    await assert.rejects(
      () => storeT.createGroup({ name: "不存在模板组", templateId: "tpl_missing_xyz" }),
      (err) => err instanceof HttpError && err.status === 404
    );

    // 3) createTemplate / updateTemplate（含编辑预置模板与自定义模板）/ deleteTemplate
    const customTpl = await storeT.createTemplate({
      name: "三人协作模板",
      description: "适合三人轻度共用",
      rules: {
        recommended_member_count: 3,
        ledger_mode: "prepaid",
        gemini_fen_per_weekly_pct: 110,
        third_party_pricing_mode: "flat",
        third_party_fen_per_weekly_pct: 190,
        member_weekly_cap_pct: 35,
      },
    });
    assert.equal(customTpl.isBuiltin, false);
    assert.equal(customTpl.rules.recommended_member_count, 3);
    assert.equal(customTpl.rules.gemini_fen_per_weekly_pct, 110);

    const editedCustom = await storeT.updateTemplate(customTpl.id, {
      name: "三人协作模板（修订）",
      rules: { ...customTpl.rules, gemini_fen_per_weekly_pct: 105 },
    });
    assert.equal(editedCustom.name, "三人协作模板（修订）");
    assert.equal(editedCustom.rules.gemini_fen_per_weekly_pct, 105);

    // 编辑预置模板并验证再次 ensureSchema 不会覆盖用户修改
    const presetBefore = initList.find((x) => x.id === "tpl_preset_5p_linked_reclaim");
    const editedPreset = await storeT.updateTemplate("tpl_preset_5p_linked_reclaim", {
      name: "5人组 · 组长自定义微调",
      rules: { ...presetBefore.rules, gemini_fen_per_weekly_pct: 85 },
    });
    assert.equal(editedPreset.name, "5人组 · 组长自定义微调");
    assert.equal(editedPreset.rules.gemini_fen_per_weekly_pct, 85);
    assert.equal(editedPreset.isBuiltin, true);
    await storeT.ensureSchema(SCHEMA_SQL);
    const presetAfterRestart = (await storeT.listTemplates()).find((x) => x.id === "tpl_preset_5p_linked_reclaim");
    assert.equal(presetAfterRestart.rules.gemini_fen_per_weekly_pct, 85, "重启/重跑 ensureSchema 绝不得覆写用户对预置模板的修改");

    // 删除自定义模板 + 删除不存在模板抛 404
    const delCustom = await storeT.deleteTemplate(customTpl.id);
    assert.equal(delCustom.ok, true);
    assert.equal(delCustom.deletedId, customTpl.id);
    assert.equal((await storeT.listTemplates()).some((x) => x.id === customTpl.id), false);
    await assert.rejects(
      () => storeT.deleteTemplate("tpl_nonexistent_404"),
      (err) => err instanceof HttpError && err.status === 404
    );

    // 4) updateSettings 防误升 rule_version（相同值、flat->flat 无关联动价、reclaim false->false 无关参数）
    const defAfterNoop = await storeT.updateSettings(
      {
        ledger_mode: "board_only",
        third_party_pricing_mode: "flat",
        third_party_linked_sub_fen_per_pct: 55,
        third_party_linked_over_fen_per_pct: 145,
        owner_reclaim_enabled: false,
        owner_reclaim_hours: 12,
        owner_reclaim_threshold_pct: 35,
      },
      "default"
    );
    assert.equal(defAfterNoop.rule_version, 1, "flat->flat 与 reclaim=false->false 的无关隐藏字段回传绝不得虚增 rule_version");

    const grpAfterIdentical = await storeT.updateSettings(
      {
        ledger_mode: "prepaid",
        gemini_fen_per_weekly_pct: 90,
        third_party_pricing_mode: "linked_gemini",
        third_party_linked_sub_fen_per_pct: 60,
        third_party_linked_over_fen_per_pct: 120,
        owner_reclaim_enabled: true,
        owner_reclaim_hours: 24,
        owner_reclaim_threshold_pct: 20,
      },
      gId
    );
    assert.equal(grpAfterIdentical.rule_version, 1, "以完全相同值保存联动/回收配置绝不得虚增 rule_version");

    // 真正改动联动超出段单价 -> rule_version +1 且不因镜像字段重复报两项
    const grpAfterOverEdit = await storeT.updateSettings({ third_party_linked_over_fen_per_pct: 130 }, gId);
    assert.equal(grpAfterOverEdit.rule_version, 2);
    assert.equal(grpAfterOverEdit.third_party_fen_per_weekly_pct, 130, "镜像字段应同步更新为 130 兼容老端");
    const rcRow = await storeT.db.first(
      "SELECT changed_fields_json FROM rule_changes WHERE group_id = ? AND rule_version = 2",
      [gId]
    );
    const rcFields = JSON.parse(rcRow.changed_fields_json);
    assert.deepEqual(Object.keys(rcFields), ["third_party_linked_over_fen_per_pct"], "不应因镜像 third_party_fen_per_weekly_pct 重复报两项");

    // 5) updateGroup 重命名同步更新 groups.name 与 group_settings.family_name 且绝不递增 rule_version
    const renamed = await storeT.updateGroup(gId, { name: "新组名" });
    assert.equal(renamed.name, "新组名");
    const grpRowAfterRename = await storeT.db.first("SELECT name FROM groups WHERE id = ?", [gId]);
    assert.equal(grpRowAfterRename.name, "新组名");
    const gSetAfterRename = await storeT.getSettings(gId);
    assert.equal(gSetAfterRename.family_name, "新组名", "updateGroup 必须同步更新 group_settings.family_name");
    assert.equal(gSetAfterRename.rule_version, 2, "家庭组重命名绝不得递增 rule_version");

    // 6) Worker HTTP 模板 CRUD 路由联调（GET / POST / PATCH / DELETE）
    const envW = { DB: createMockD1FromSqlite(dbT), ADMIN_SECRET: "sec-tpl-test" };
    const wList = await workerHandler.fetch(
      new Request("https://ledger.example/api/admin/templates", {
        headers: { "X-Admin-Secret": "sec-tpl-test" },
      }),
      envW
    );
    assert.equal(wList.status, 200);
    const wListJson = await wList.json();
    assert.equal(wListJson.ok, true);
    assert.ok(wListJson.templates.some((x) => x.id === "tpl_preset_5p_linked_reclaim"));

    const wCreate = await workerHandler.fetch(
      new Request("https://ledger.example/api/admin/templates", {
        method: "POST",
        headers: { "X-Admin-Secret": "sec-tpl-test", "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Worker 新建模板",
          rules: { ledger_mode: "prepaid", gemini_fen_per_weekly_pct: 80 },
        }),
      }),
      envW
    );
    assert.equal(wCreate.status, 200);
    const wCreatedId = (await wCreate.json()).template.id;

    const wPatch = await workerHandler.fetch(
      new Request(`https://ledger.example/api/admin/templates/${encodeURIComponent(wCreatedId)}`, {
        method: "PATCH",
        headers: { "X-Admin-Secret": "sec-tpl-test", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Worker 已改模板" }),
      }),
      envW
    );
    assert.equal(wPatch.status, 200);
    assert.equal((await wPatch.json()).template.name, "Worker 已改模板");

    const wDel = await workerHandler.fetch(
      new Request(`https://ledger.example/api/admin/templates/${encodeURIComponent(wCreatedId)}`, {
        method: "DELETE",
        headers: { "X-Admin-Secret": "sec-tpl-test" },
      }),
      envW
    );
    assert.equal(wDel.status, 200);
    assert.equal((await wDel.json()).deletedId, wCreatedId);
  });

  // 56 (v1.9.0 #3). Claude 3P × Gemini 联动分段计费、先3P后Gemini动态退差、非计价改规延续、异步双池重置与未确认冻结
  await test("billing:linked-3p-gemini-first-3p-first-dynamic-rebate-and-rule-edit-continuity", async () => {
    // 0) 纯函数 computeLinked3pTargetCharge 边界校验
    assert.deepEqual(
      computeLinked3pTargetCharge({ cum3pPct: 10, linkedGeminiPct: 0, subFenPerPct: 60, overFenPerPct: 120 }),
      { subPct: 0, overPct: 10, targetChargeFen: 1200 }
    );
    assert.deepEqual(
      computeLinked3pTargetCharge({ cum3pPct: 10, linkedGeminiPct: 6, subFenPerPct: 60, overFenPerPct: 120 }),
      { subPct: 6, overPct: 4, targetChargeFen: 840 }
    );
    assert.deepEqual(
      computeLinked3pTargetCharge({ cum3pPct: 10, linkedGeminiPct: 12, subFenPerPct: 60, overFenPerPct: 120 }),
      { subPct: 10, overPct: 0, targetChargeFen: 600 }
    );

    let t = Date.parse("2026-12-01T10:00:00Z");
    const dbL = new DatabaseSync(":memory:");
    const storeL = new LedgerStore(wrapNodeSqliteAdapter(dbL), { nowFn: () => t });
    await storeL.ensureSchema(SCHEMA_SQL);

    // 组 A（先 3P 后 Gemini 场景）与参照组 B（先 Gemini 后 3P 对账场景）
    const grpA = await storeL.createGroup({
      name: "联动实验组A",
      ownerName: "组长A",
      templateId: "tpl_preset_5p_linked_reclaim",
    });
    const gA = grpA.group.id;
    const ownerA = grpA.owner;
    const memA = await storeL.createMember({
      groupId: gA,
      name: "成员甲",
      initialBalanceFen: 5000,
      joinStage: "active",
    });
    await storeL.confirmMemberRules(memA.member_token);

    const grpRef = await storeL.createGroup({
      name: "联动参照组B",
      ownerName: "组长B",
      templateId: "tpl_preset_5p_linked_reclaim",
    });
    const gRef = grpRef.group.id;
    const ownerRef = grpRef.owner;
    const memRef = await storeL.createMember({
      groupId: gRef,
      name: "成员乙",
      initialBalanceFen: 5000,
      joinStage: "active",
    });
    await storeL.confirmMemberRules(memRef.member_token);

    const resetGem1 = "2026-12-03T10:00:00Z"; // 2 天后重置
    const resetGem2 = "2026-12-10T10:00:00Z";
    const reset3p1 = "2026-12-06T10:00:00Z"; // 5 天后重置（与 Gemini 异步错开 3 天）
    const reset3p2 = "2026-12-13T10:00:00Z";
    const hOwnerA = engineAccountHash("linked-owner-a@example.com");
    const hOwnerRef = engineAccountHash("linked-owner-ref@example.com");

    // 建立双池 100% 基线
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: resetGem1, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: reset3p1, capturedAtMs: t },
      ],
    });
    await storeL.ingestHeartbeat(ownerRef.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerRef,
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: resetGem1, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: reset3p1, capturedAtMs: t },
      ],
    });

    // === 场景 A：先用 10% Claude 3P（Gemini 为 0% -> 全额 120 分/1%）===
    t += 120_000;
    await storeL.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_3p_1", modelName: "claude-opus-5-5-high", uncachedInputTokens: 600_000, outputTokens: 100_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 90.0, resetAt: reset3p1, capturedAtMs: t }],
    });

    let selfA = await storeL.getMemberSelfView(memA.id, t);
    assert.equal(selfA.balanceFen, 3800, "先用 10% 3P 且 Gemini=0% 应按 120 分/1% 扣 1200 分，余额 3800 分");
    assert.deepEqual(selfA.weekSummary.linked3p, {
      enabled: true,
      linkedGeminiPct: 0,
      subsidizedPct: 0,
      overPct: 10,
      subFenPerPct: 60,
      overFenPerPct: 120,
    });

    // === 接着使用 6% Gemini -> 扣 540 分 + 自动触发前期 6% 3P 补贴退差 +360 分 -> 净余额 3620 分 ===
    t += 120_000;
    await storeL.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_gem_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 1_000_000, outputTokens: 200_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 94.0, resetAt: resetGem1, capturedAtMs: t }],
    });

    selfA = await storeL.getMemberSelfView(memA.id, t);
    assert.equal(selfA.balanceFen, 3620, "补用 6% Gemini 应扣 540 分并自动退差 +360 分，净余额精确为 3620 分");
    assert.equal(selfA.weekSummary.geminiChargeFen, 540);
    assert.equal(selfA.weekSummary.thirdPartyChargeFen, 840, "3P 周期净计费应由 1200 退差调整为 840 分");
    assert.deepEqual(selfA.weekSummary.linked3p, {
      enabled: true,
      linkedGeminiPct: 6,
      subsidizedPct: 6,
      overPct: 4,
      subFenPerPct: 60,
      overFenPerPct: 120,
    });

    const rebateRows1 = await storeL.db.all(
      "SELECT id, pool_key, attributed_pct, charge_fen, pricing_note FROM slice_allocations WHERE group_id = ? AND member_id = ? AND id LIKE '3p_rebate:%'",
      [gA, memA.id]
    );
    assert.equal(rebateRows1.length, 1, "必须落库 1 条幂等 3p_rebate 退差流水");
    assert.equal(rebateRows1[0].pool_key, "3p");
    assert.equal(Number(rebateRows1[0].attributed_pct), 0);
    assert.equal(Number(rebateRows1[0].charge_fen), -360);
    assert.ok(rebateRows1[0].pricing_note.includes("[联动v1]") && rebateRows1[0].pricing_note.includes("退差"));

    // 校验管理台视图同样暴露 linked3p 透明拆解
    const dashA = await storeL.getAdminDashboard(t, gA);
    assert.deepEqual(dashA.members.find((m) => m.id === memA.id).week.linked3p, selfA.weekSummary.linked3p);

    // 参照组 B（先 6% Gemini 后 10% 3P）：最终净余额与场景 A 必须分毫不差同为 3620 分
    await storeL.ingestHeartbeat(memRef.member_token, {
      usageEvents: [
        { id: "b_gem_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 1_000_000, outputTokens: 200_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerRef.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerRef,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 94.0, resetAt: resetGem1, capturedAtMs: t }],
    });
    t += 120_000;
    await storeL.ingestHeartbeat(memRef.member_token, {
      usageEvents: [
        { id: "b_3p_1", modelName: "claude-opus-5-5-high", uncachedInputTokens: 600_000, outputTokens: 100_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerRef.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerRef,
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 90.0, resetAt: reset3p1, capturedAtMs: t }],
    });
    const selfRef = await storeL.getMemberSelfView(memRef.id, t);
    assert.equal(selfRef.balanceFen, 3620, "先用 Gemini 后用 3P 与先用 3P 后用 Gemini 净余额必须 100% 相等（3620 分）");
    assert.equal(selfRef.balanceFen, selfA.balanceFen);

    // === 场景 2：非计价约定修改（rule_version 1 -> 2）后，前期剩余 4% 3P 仍保有动态退差延续性 ===
    t += 120_000;
    const setV2 = await storeL.updateSettings(
      { usage_rule_note: "晚间高峰请适度错峰", pool_reserve_floor_pct: 10 },
      gA
    );
    assert.equal(setV2.rule_version, 2);
    await storeL.confirmMemberRules(memA.member_token);

    t += 120_000;
    await storeL.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_gem_2", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 1_000_000, outputTokens: 200_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 90.0, resetAt: resetGem1, capturedAtMs: t }],
    });
    selfA = await storeL.getMemberSelfView(memA.id, t);
    // 4% Gemini = -360 分；剩余 4% 3P 补贴退差 = +240 分 -> 3620 - 360 + 240 = 3500 分
    assert.equal(selfA.balanceFen, 3500, "修改非计价约定升至 v2 后，补用 4% Gemini 仍须退还前期剩余 4% 3P 的 -240 分差价（余额 3500 分）");
    assert.equal(selfA.weekSummary.thirdPartyChargeFen, 600);
    assert.deepEqual(selfA.weekSummary.linked3p, {
      enabled: true,
      linkedGeminiPct: 10,
      subsidizedPct: 10,
      overPct: 0,
      subFenPerPct: 60,
      overFenPerPct: 120,
    });

    // === 场景 3：异步双池重置 ===
    // 3a) Gemini 周池中途官方重置（3P 尚未重置）-> 保留 [p3CycleStartMs, +∞) 内已攒 10% Gemini 信用且零追扣
    t = Date.parse(resetGem1) + 25 * 60_000;
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: resetGem2, capturedAtMs: t }],
    });
    selfA = await storeL.getMemberSelfView(memA.id, t);
    assert.equal(selfA.balanceFen, 3500, "Gemini 池中途重置绝不得对已退差余额产生任何回扣");
    assert.equal(selfA.weekSummary.linked3p.linkedGeminiPct, 10, "Gemini 重置但 3P 未重置时，本 3P 周期内已攒 10% Gemini 抵扣额度必须完整保留");

    // 在新 Gemini 周再用 2% Gemini（总关联 Gemini = 12%），随后再用 2% 3P（总 3P = 12%）-> 必须按补贴价 60 分/1% 计 120 分！
    t += 120_000;
    await storeL.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_gem_w2_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 800_000, outputTokens: 120_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 98.0, resetAt: resetGem2, capturedAtMs: t }],
    });
    assert.equal((await storeL.getMemberSelfView(memA.id, t)).balanceFen, 3320);

    t += 120_000;
    await storeL.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_3p_after_gem_reset", modelName: "claude-opus-5-5-high", uncachedInputTokens: 400_000, outputTokens: 80_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 88.0, resetAt: reset3p1, capturedAtMs: t }],
    });
    selfA = await storeL.getMemberSelfView(memA.id, t);
    assert.equal(selfA.balanceFen, 3200, "Gemini 中途重置后叠加 2% 新 Gemini 共 12% 信用，新增 2% 3P 必须按补贴价 60 分/1% 仅扣 120 分（余额 3200 分）");

    // 3b) 随后 3P 周池正式重置 -> 开启干净新 p3CycleStartMs 窗口，不再沿用上一 3P 周期的 Gemini 信用
    t = Date.parse(reset3p1) + 25 * 60_000;
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: reset3p2, capturedAtMs: t }],
    });
    selfA = await storeL.getMemberSelfView(memA.id, t);
    assert.equal(selfA.weekSummary.linked3p.linkedGeminiPct, 0, "3P 周池重置后必须开启干净的 p3CycleStartMs 窗口，linkedGeminiPct 归零");

    t += 120_000;
    await storeL.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_3p_new_cycle", modelName: "claude-opus-5-5-high", uncachedInputTokens: 400_000, outputTokens: 80_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 98.0, resetAt: reset3p2, capturedAtMs: t }],
    });
    assert.equal((await storeL.getMemberSelfView(memA.id, t)).balanceFen, 2960, "新 3P 周期无 Gemini 时 2% 3P 应按超出价 120 分/1% 扣 240 分（余额 2960 分）");

    // === 场景 4：未确认新单价冻结（v2 -> v3）与确认后绝不追扣历史 ===
    t += 120_000;
    const setV3 = await storeL.updateSettings(
      { third_party_linked_sub_fen_per_pct: 50, third_party_linked_over_fen_per_pct: 150 },
      gA
    );
    assert.equal(setV3.rule_version, 3);

    // 成员未确认 v3 时消耗 3% 3P + 2% Gemini：既不扣费也不触发退差
    t += 120_000;
    await storeL.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_unconf_3p", modelName: "claude-opus-5-5-high", uncachedInputTokens: 500_000, outputTokens: 100_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 95.0, resetAt: reset3p2, capturedAtMs: t }],
    });
    t += 120_000;
    await storeL.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_unconf_gem", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 800_000, outputTokens: 120_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 96.0, resetAt: resetGem2, capturedAtMs: t }],
    });

    selfA = await storeL.getMemberSelfView(memA.id, t);
    assert.equal(selfA.needsRuleConfirm, true);
    assert.equal(selfA.balanceFen, 2960, "未确认 v3 新价期间的 3P 与 Gemini 消耗既不得扣费也不得触发退差");
    const unconfNotes = await storeL.db.all(
      "SELECT pricing_note, charge_fen FROM slice_allocations WHERE group_id = ? AND member_id = ? AND pricing_note = '待确认新规则（免扣费）'",
      [gA, memA.id]
    );
    assert.equal(unconfNotes.length, 2);
    assert.ok(unconfNotes.every((r) => Number(r.charge_fen) === 0));

    // 确认 v3 后余额仍为 2960；随后消耗 4% 3P 仅按新价计这 4%（前期未确认免扣的 2% Gemini 不计入付费补贴额度，故 4×150 = 600 分 -> 余额 2360），绝不追扣确认前的 3% 3P！
    t += 60_000;
    await storeL.confirmMemberRules(memA.member_token);
    assert.equal((await storeL.getMemberSelfView(memA.id, t)).balanceFen, 2960, "确认 v3 瞬间不得追溯扣费");

    t += 120_000;
    await storeL.ingestHeartbeat(memA.member_token, {
      usageEvents: [
        { id: "a_postconf_3p", modelName: "claude-opus-5-5-high", uncachedInputTokens: 600_000, outputTokens: 120_000, timestampMs: t - 5000 },
      ],
    });
    await storeL.ingestHeartbeat(ownerA.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerA,
      quotaSnapshots: [{ poolKey: "3p", windowKey: "weekly", remainingPct: 91.0, resetAt: reset3p2, capturedAtMs: t }],
    });
    selfA = await storeL.getMemberSelfView(memA.id, t);
    assert.equal(selfA.balanceFen, 2360, "确认 v3 后新用 4% 3P 按 4×150=600 分扣费（余额 2360），未确认免扣 Gemini 不得白嫖补贴且绝不追扣确认前的 3% 3P");
  });

  // 57 (v1.9.0 #4). 组员超上限去重告警、24h 余量回收边界/零心跳触发/双池智能合并与异日保底、已读鉴权与隐私隔离
  await test("alerts:member-cap-reached-24h-reclaim-merge-zero-heartbeat-and-privacy", async () => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const dbAl = new DatabaseSync(":memory:");
    const storeAl = new LedgerStore(wrapNodeSqliteAdapter(dbAl), { nowFn: () => t });
    await storeAl.ensureSchema(SCHEMA_SQL);

    // 组 1（default）：单人上限 10%（仅适用于普通成员），开启 24h / >20% 余量回收
    await storeAl.updateSettings({
      ledger_mode: "prepaid",
      member_weekly_cap_pct: 10,
      apply_cap_to_owner: false,
      owner_reclaim_enabled: true,
      owner_reclaim_hours: 24,
      owner_reclaim_threshold_pct: 20,
    });
    const d0 = await storeAl.getAdminDashboard(t, "default");
    const owner1 = d0.members.find((m) => m.role === "owner");
    const mem1 = await storeAl.createMember({ name: "超限成员", initialBalanceFen: 5000, joinStage: "active" });
    await storeAl.confirmMemberRules(mem1.member_token);

    const resetBoth = "2026-12-03T10:00:00Z"; // t + 48h
    const hOwner1 = engineAccountHash("alerts-owner1@example.com");
    const hOwnerLow = engineAccountHash("alerts-owner-low@example.com");
    const hOwnerStag = engineAccountHash("alerts-owner-stag@example.com");
    await storeAl.ingestHeartbeat(owner1.memberToken, {
      clientVersion: "1.9.0",
      accountHash: hOwner1,
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: resetBoth, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: resetBoth, capturedAtMs: t },
      ],
    });

    // 1) member_cap_reached：组长超 10% 不触发（apply_cap_to_owner=false），普通成员跨过 10% 触发且同周期严格去重 1 次
    t += 120_000;
    await storeAl.ingestHeartbeat(owner1.memberToken, {
      clientVersion: "1.9.0",
      accountHash: hOwner1,
      usageEvents: [
        { id: "own_over_cap", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 2_000_000, outputTokens: 400_000, timestampMs: t - 5000 },
      ],
    });
    await storeAl.ingestHeartbeat(owner1.memberToken, {
      clientVersion: "1.9.0",
      accountHash: hOwner1,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 88.0, resetAt: resetBoth, capturedAtMs: t }],
    });
    let capRows = await storeAl.db.all("SELECT * FROM alerts WHERE group_id = 'default' AND kind = 'member_cap_reached'");
    assert.equal(capRows.length, 0, "apply_cap_to_owner=false 时组长超上限不得触发 member_cap_reached");

    // 普通成员先用 6%（未达 10%）
    t += 120_000;
    await storeAl.ingestHeartbeat(mem1.member_token, {
      usageEvents: [
        { id: "m_cap_1", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 1_200_000, outputTokens: 200_000, timestampMs: t - 5000 },
      ],
    });
    await storeAl.ingestHeartbeat(owner1.memberToken, {
      clientVersion: "1.9.0",
      accountHash: hOwner1,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 82.0, resetAt: resetBoth, capturedAtMs: t }],
    });
    capRows = await storeAl.db.all("SELECT * FROM alerts WHERE group_id = 'default' AND kind = 'member_cap_reached'");
    assert.equal(capRows.length, 0, "普通成员累计 6% < 10% 尚不触发上限告警");

    // 普通成员再用 5%（累计 11% >= 10%）-> 触发 1 条 qq_notified=0 的 member_cap_reached
    t += 120_000;
    await storeAl.ingestHeartbeat(mem1.member_token, {
      usageEvents: [
        { id: "m_cap_2", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 1_200_000, outputTokens: 200_000, timestampMs: t - 5000 },
      ],
    });
    await storeAl.ingestHeartbeat(owner1.memberToken, {
      clientVersion: "1.9.0",
      accountHash: hOwner1,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 77.0, resetAt: resetBoth, capturedAtMs: t }],
    });
    capRows = await storeAl.db.all("SELECT * FROM alerts WHERE group_id = 'default' AND kind = 'member_cap_reached'");
    assert.equal(capRows.length, 1, "跨过单人上限必须写入 1 条 member_cap_reached 告警");
    assert.equal(Number(capRows[0].qq_notified), 0);
    assert.equal(capRows[0].pool_key, "gemini");
    assert.equal(capRows[0].member_id, mem1.id);
    assert.equal(capRows[0].cycle_key, "gemini:reset:2026-12-03");

    // 同周期继续使用 2%（累计 13%）-> 绝不重复告警
    t += 120_000;
    await storeAl.ingestHeartbeat(mem1.member_token, {
      usageEvents: [
        { id: "m_cap_3", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 600_000, outputTokens: 100_000, timestampMs: t - 5000 },
      ],
    });
    await storeAl.ingestHeartbeat(owner1.memberToken, {
      clientVersion: "1.9.0",
      accountHash: hOwner1,
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 75.0, resetAt: resetBoth, capturedAtMs: t }],
    });
    capRows = await storeAl.db.all("SELECT * FROM alerts WHERE group_id = 'default' AND kind = 'member_cap_reached'");
    assert.equal(capRows.length, 1, "同一 (group, pool, cycle_key, member) 下 member_cap_reached 严格只发 1 次");

    // 2) 24h 余量回收边界测试：
    // 2a) 距重置 25h（窗外）不触发
    t = Date.parse(resetBoth) - 25 * 3600_000;
    let unnot = await storeAl.getUnnotifiedAlerts(t);
    assert.equal(unnot.filter((a) => a.kind === "owner_quota_reclaim").length, 0, "距重置 25h 不得触发 24h 余量回收");

    // 2b) 另建低余量测试组（remainingPct === 20.0% 边界 <= 20%）与 pendingReset 测试组：均不得触发
    const grpLow = await storeAl.createGroup({ name: "低余量边界组", templateId: "tpl_preset_5p_linked_reclaim" });
    const resetLow = "2026-12-03T10:00:00Z";
    await storeAl.ingestHeartbeat(grpLow.owner.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerLow,
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 20.0, resetAt: resetLow, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 35.0, resetAt: resetLow, capturedAtMs: t },
      ],
    });
    // 在进入 24h 窗时给 grpLow 的 3p 池塞入 1 帧未确认 pendingReset
    t = Date.parse(resetBoth) - 20 * 3600_000;
    await storeAl.ingestHeartbeat(grpLow.owner.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerLow,
      quotaSnapshots: [
        { poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: "2026-12-10T10:00:00Z", capturedAtMs: t },
      ],
    });

    // 2c) 零心跳触发 + 双池智能合并（default 组自 t0 起未再收到任何新心跳，但双池均 75%/100% > 20% 且距重置 20h <= 24h！）
    unnot = await storeAl.getUnnotifiedAlerts(t);
    const lowReclaims = unnot.filter((a) => a.group_id === grpLow.group.id && a.kind === "owner_quota_reclaim");
    assert.equal(lowReclaims.length, 0, "remainingPct <= 20% 与 pendingReset 观察窗内的池均不得误发余量回收提醒");

    const defReclaims = unnot.filter((a) => a.group_id === "default" && a.kind === "owner_quota_reclaim");
    assert.equal(defReclaims.length, 1, "零新心跳下调用 getUnnotifiedAlerts 必须准时触发 24h 回收，且双池同时达标合并为 1 条");
    assert.equal(defReclaims[0].pool_key, "both");
    assert.equal(defReclaims[0].cycle_key, `gemini:${resetBoth}|3p:${resetBoth}`);
    assert.equal(Number(defReclaims[0].qq_notified), 0);

    // 重复拉取绝不重复写入
    await storeAl.getUnnotifiedAlerts(t + 60_000);
    const defReclaimAll = await storeAl.db.all("SELECT * FROM alerts WHERE group_id = 'default' AND kind = 'owner_quota_reclaim'");
    assert.equal(defReclaimAll.length, 1, "同一双池周期严禁重复生成 owner_quota_reclaim");

    // 3) 错开 > 24h 的两池独立保底（周三触发 Gemini，周五再触发 3P，各自严格 1 条）
    const grpStagger = await storeAl.createGroup({ name: "异日重置组", templateId: "tpl_preset_5p_linked_reclaim" });
    const tStag0 = Date.parse("2026-12-04T00:00:00Z");
    const rStagGem = "2026-12-05T06:00:00Z"; // +30h
    const rStag3p = "2026-12-07T06:00:00Z"; // +78h（错开 48h > 24h）
    t = tStag0;
    await storeAl.ingestHeartbeat(grpStagger.owner.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwnerStag,
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 50.0, resetAt: rStagGem, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 55.0, resetAt: rStag3p, capturedAtMs: t },
      ],
    });
    // 推进至 rStagGem - 18h（仅 Gemini 进 24h 窗，零心跳）
    t = Date.parse(rStagGem) - 18 * 3600_000;
    await storeAl.getUnnotifiedAlerts(t);
    let stagRows = await storeAl.db.all(
      "SELECT pool_key, cycle_key FROM alerts WHERE group_id = ? AND kind = 'owner_quota_reclaim' ORDER BY created_at ASC",
      [grpStagger.group.id]
    );
    assert.equal(stagRows.length, 1);
    assert.equal(stagRows[0].pool_key, "gemini");
    assert.equal(stagRows[0].cycle_key, `gemini:${rStagGem}`);

    // 推进至 rStag3p - 18h（仅 3P 进 24h 窗，零心跳）
    t = Date.parse(rStag3p) - 18 * 3600_000;
    await storeAl.getUnnotifiedAlerts(t);
    await storeAl.getUnnotifiedAlerts(t + 60_000);
    stagRows = await storeAl.db.all(
      "SELECT pool_key, cycle_key FROM alerts WHERE group_id = ? AND kind = 'owner_quota_reclaim' ORDER BY created_at ASC",
      [grpStagger.group.id]
    );
    assert.equal(stagRows.length, 2, "异日重置两池应各自独立触发 1 次且不重复");
    assert.equal(stagRows[1].pool_key, "3p");
    assert.equal(stagRows[1].cycle_key, `3p:${rStag3p}`);

    // 4) markAlertsQqNotified + ownerAlerts 隐私隔离 + acknowledgeAlertByOwnerToken 严格鉴权 + Worker HTTP 路由
    const reclaimAlertId = defReclaims[0].id;
    await storeAl.markAlertsQqNotified([reclaimAlertId]);
    const markedRow = await storeAl.db.first("SELECT qq_notified FROM alerts WHERE id = ?", [reclaimAlertId]);
    assert.equal(Number(markedRow.qq_notified), 1, "markAlertsQqNotified 必须置 qq_notified = 1");

    const ownerSelf = await storeAl.getMemberSelfView(owner1.id, Date.parse(resetBoth) - 19 * 3600_000);
    assert.ok(Array.isArray(ownerSelf.ownerAlerts), "组长本人视图必须包含 ownerAlerts");
    assert.ok(ownerSelf.ownerAlerts.some((a) => a.id === reclaimAlertId), "ownerAlerts 应包含未读余量回收告警");
    assert.ok(ownerSelf.ownerAlerts.some((a) => a.kind === "member_cap_reached"), "ownerAlerts 应包含成员超限告警");

    const memSelf = await storeAl.getMemberSelfView(mem1.id, Date.parse(resetBoth) - 19 * 3600_000);
    assert.equal("ownerAlerts" in memSelf, false, "普通成员视图绝不得暴露 ownerAlerts");

    const inspected = await storeAl.getOwnerInspectedMemberView(owner1.memberToken, mem1.id, Date.parse(resetBoth) - 19 * 3600_000);
    assert.equal("ownerAlerts" in inspected.member, false, "组长预览组员视角绝不得泄露 ownerAlerts");

    // 非组长 Token 与跨组组长 Token 均必须被拒
    await assert.rejects(
      () => storeAl.acknowledgeAlertByOwnerToken(mem1.member_token, reclaimAlertId),
      (err) => err instanceof HttpError && err.status === 403
    );
    await assert.rejects(
      () => storeAl.acknowledgeAlertByOwnerToken(grpStagger.owner.member_token, reclaimAlertId),
      (err) => err instanceof HttpError && err.status === 404
    );

    // 经 Worker POST /api/member/ack-alert 验证 403 与 200
    const envAl = { DB: createMockD1FromSqlite(dbAl), ADMIN_SECRET: "sec-al-test" };
    const wAckDeny = await workerHandler.fetch(
      new Request("https://ledger.example/api/member/ack-alert", {
        method: "POST",
        headers: { "X-Member-Token": mem1.member_token, "Content-Type": "application/json" },
        body: JSON.stringify({ alertId: reclaimAlertId }),
      }),
      envAl
    );
    assert.equal(wAckDeny.status, 403);

    const wAckOk = await workerHandler.fetch(
      new Request("https://ledger.example/api/member/ack-alert", {
        method: "POST",
        headers: { "X-Member-Token": owner1.memberToken, "Content-Type": "application/json" },
        body: JSON.stringify({ alertId: reclaimAlertId }),
      }),
      envAl
    );
    assert.equal(wAckOk.status, 200);
    const ackedRow = await storeAl.db.first("SELECT acknowledged FROM alerts WHERE id = ?", [reclaimAlertId]);
    assert.equal(Number(ackedRow.acknowledged), 1, "组长已读后 alerts.acknowledged 必须置为 1");

    const ownerSelfAfterAck = await storeAl.getMemberSelfView(owner1.id, Date.parse(resetBoth) - 19 * 3600_000);
    assert.equal(ownerSelfAfterAck.ownerAlerts.some((a) => a.id === reclaimAlertId), false, "已读告警应从 ownerAlerts 撤下");
  });

  // 58 (v1.9.0 #5). 联动/回收绑定码完整编解码 + 多家庭组非活跃档案后台低频只读感知（不污染 last_seen_at）
  await test("invite-and-collector:linked-3p-reclaim-roundtrip-and-cross-group-bg-poll", async () => {
    // 1) buildInviteCode -> parseInviteCode -> formatAgreedRuleSummary -> evaluateRuleMismatch
    const code = buildInviteCode({
      serverUrl: "https://agy-family-ledger.example.workers.dev",
      memberToken: "agf_linked_reclaim_roundtrip_01",
      ruleVersion: 1,
      ledgerMode: "prepaid",
      geminiFenPerWeeklyPct: 90,
      thirdPartyPricingMode: "linked_gemini",
      thirdPartyLinkedSubFenPerPct: 60,
      thirdPartyLinkedOverFenPerPct: 120,
      ownerReclaimEnabled: true,
      ownerReclaimHours: 24,
      ownerReclaimThresholdPct: 20,
    });
    assert.ok(code.includes("&p=120"), "应保留 &p=120 兼容老客户端保底展示");
    assert.ok(code.includes("&pm=lg&ps=60&po=120"), "应编码联动分段参数 &pm=lg&ps=60&po=120");
    assert.ok(code.includes("&or=1&orh=24&ort=20"), "应编码末期余量回收参数 &or=1&orh=24&ort=20");

    const parsed = parseInviteCode(code);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.agreedRules.ledgerMode, "prepaid");
    assert.equal(parsed.agreedRules.geminiFenPerWeeklyPct, 90);
    assert.equal(parsed.agreedRules.thirdPartyPricingMode, "linked_gemini");
    assert.equal(parsed.agreedRules.thirdPartyLinkedSubFenPerPct, 60);
    assert.equal(parsed.agreedRules.thirdPartyLinkedOverFenPerPct, 120);
    assert.equal(parsed.agreedRules.thirdPartyFenPerWeeklyPct, 120);
    assert.equal(parsed.agreedRules.ownerReclaimEnabled, true);
    assert.equal(parsed.agreedRules.ownerReclaimHours, 24);
    assert.equal(parsed.agreedRules.ownerReclaimThresholdPct, 20);

    const summary = formatAgreedRuleSummary(parsed.agreedRules);
    assert.ok(summary.includes("¥0.90/1%") && summary.includes("联动分段") && summary.includes("¥0.60/1%") && summary.includes("¥1.20/1%"));
    assert.ok(summary.includes("重置前 24h 余量超 20% 由组长切号回收"));

    const matchingMv = {
      role: "member",
      needsRuleConfirm: false,
      acceptedRuleVersion: 1,
      pricing: {
        ruleVersion: 1,
        ledgerMode: "prepaid",
        geminiFenPerWeeklyPct: 90,
        thirdPartyPricingMode: "linked_gemini",
        thirdPartyFenPerWeeklyPct: 120,
        thirdPartyLinkedSubFenPerPct: 60,
        thirdPartyLinkedOverFenPerPct: 120,
        poolReserveFloorPct: 0,
        memberWeeklyCapPct: 0,
        applyCapToOwner: true,
        restrict3pForMembers: false,
        ownerReclaimEnabled: true,
        ownerReclaimHours: 24,
        ownerReclaimThresholdPct: 20,
        usageRuleNote: "",
        usageRuleNoteHash: "",
      },
    };
    assert.equal(evaluateRuleMismatch(parsed.agreedRules, matchingMv).mismatch, false, "完全一致时不得误报 mismatch");
    assert.equal(
      evaluateRuleMismatch(parsed.agreedRules, {
        ...matchingMv,
        pricing: { ...matchingMv.pricing, thirdPartyLinkedSubFenPerPct: 70 },
      }).mismatch,
      true,
      "篡改联动补贴单价必须检出 mismatch"
    );
    assert.equal(
      evaluateRuleMismatch(parsed.agreedRules, {
        ...matchingMv,
        pricing: { ...matchingMv.pricing, thirdPartyPricingMode: "flat" },
      }).mismatch,
      true,
      "联动切回固定单价必须检出 mismatch"
    );
    assert.equal(
      evaluateRuleMismatch(parsed.agreedRules, {
        ...matchingMv,
        pricing: { ...matchingMv.pricing, ownerReclaimHours: 12 },
      }).mismatch,
      true,
      "修改回收倒计时小时数必须检出 mismatch"
    );

    // 2) MemberLedgerCollector 双档案后台低频只读轮询（零写库、不污染 profile #2 last_seen_at）
    let t = Date.parse("2026-12-02T10:00:00Z");
    const dbBg = new DatabaseSync(":memory:");
    const storeBg = new LedgerStore(wrapNodeSqliteAdapter(dbBg), { nowFn: () => t });
    await storeBg.ensureSchema(SCHEMA_SQL);

    const hOwner1 = collectorAccountHash("bg-owner-g1@example.com");
    const hOwner2 = collectorAccountHash("bg-owner-g2@example.com");
    const d1Init = await storeBg.getAdminDashboard(t, "default");
    const owner1 = d1Init.members.find((m) => m.role === "owner");
    await storeBg.updateMember(owner1.id, { boundAccountHash: hOwner1, boundAccountLockedByAdmin: true }, "default");

    const grp2 = await storeBg.createGroup({
      name: "五人联动二组",
      ownerName: "二组组长",
      templateId: "tpl_preset_5p_linked_reclaim",
      ownerAccountHash: hOwner2,
    });
    const owner2 = grp2.owner;

    // 6 小时前二组组长上报过一次余量 55%、距重置 18h（现推进 6h 后距重置 12h <= 24h）
    const tSeed = t - 6 * 3600_000;
    const resetG2 = new Date(t + 12 * 3600_000).toISOString();
    const prevNow = t;
    t = tSeed;
    await storeBg.ingestHeartbeat(owner2.member_token, {
      clientVersion: "1.9.0",
      accountHash: hOwner2,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 55.0, resetAt: resetG2, capturedAtMs: tSeed },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 60.0, resetAt: resetG2, capturedAtMs: tSeed },
      ],
    });
    t = prevNow;

    const owner2Before = await storeBg.db.first("SELECT last_seen_at FROM members WHERE id = ?", [owner2.id]);
    assert.ok(owner2Before.last_seen_at);

    const reqLog = [];
    const bgSrv = http.createServer(async (req, res) => {
      const tok = String(req.headers["x-member-token"] || "").trim();
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") : {};
      reqLog.push({ method: req.method, url: req.url, tok });
      try {
        if (req.url === "/api/member/heartbeat" && req.method === "POST") {
          const out = await storeBg.ingestHeartbeat(tok, body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(out));
          return;
        }
        if (req.url === "/api/member/me" && req.method === "GET") {
          const row = await storeBg.db.first("SELECT id FROM members WHERE member_token = ?", [tok]);
          const member = await storeBg.getMemberSelfView(row.id, t);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, member }));
          return;
        }
        if (req.url === "/api/member/ack-alert" && req.method === "POST") {
          const out = await storeBg.acknowledgeAlertByOwnerToken(tok, body.alertId || "");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(404);
        res.end("{}");
      } catch (err) {
        res.writeHead(err?.status || 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
    });
    await new Promise((r) => bgSrv.listen(0, "127.0.0.1", r));

    try {
      const port = bgSrv.address().port;
      const bgDir = path.join(tmpDir, "col-bg-poll");
      fs.mkdirSync(bgDir, { recursive: true });
      const col = new MemberLedgerCollector({
        configPath: path.join(bgDir, "config.json"),
        defaultConfigPath: path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "config.default.json"),
        statePath: path.join(bgDir, "state.json"),
        transcriptRoots: [],
        nowFn: () => t,
        fetchUserStatusImpl: async () => ({
          ok: true,
          loggedIn: true,
          accountHash: hOwner1,
          accountMasked: "bg-***@example.com",
          accountTier: "ultra",
          modelAliasMap: {},
        }),
        fetchQuotaSnapshotsImpl: async () => ({ ok: true, snapshots: [], hasSeparateArgonPool: false }),
      });

      const p1 = col.addOrUpdateProfile(
        {
          inviteCode: buildInviteCode({
            serverUrl: `http://127.0.0.1:${port}`,
            memberToken: owner1.memberToken,
            targetAccountHash: hOwner1,
          }),
          label: "家庭组一号",
        },
        { selectNew: true }
      );
      const p2 = col.addOrUpdateProfile(
        {
          inviteCode: buildInviteCode({
            serverUrl: `http://127.0.0.1:${port}`,
            memberToken: owner2.member_token,
            targetAccountHash: hOwner2,
          }),
          label: "五人联动二组",
        },
        { selectNew: false }
      );

      // 当前登录与查看均为 profile #1；profile #2 非活跃且非当前查看
      const sync1 = await col.syncOnce();
      assert.equal(sync1.ok, true);
      assert.equal(sync1.state.multiGroup.viewedProfileId, p1.profileId);
      assert.equal(sync1.state.multiGroup.activeCollectProfileId, p1.profileId);

      // profile #2 必须走只读 GET /api/member/me 并填入 otherGroupAlerts，严禁发送 heartbeat 或改动 last_seen_at！
      assert.equal(
        reqLog.some((r) => r.tok === owner2.member_token && r.method === "POST"),
        false,
        "后台感知非活跃档案严禁发送 POST heartbeat"
      );
      assert.equal(
        reqLog.filter((r) => r.tok === owner2.member_token && r.method === "GET" && r.url === "/api/member/me").length,
        1,
        "首次同步应触发 1 次非活跃档案只读 GET /api/member/me"
      );

      const owner2After = await storeBg.db.first("SELECT last_seen_at FROM members WHERE id = ?", [owner2.id]);
      assert.equal(
        owner2After.last_seen_at,
        owner2Before.last_seen_at,
        "后台只读感知绝不得修改二组组长的服务端 last_seen_at"
      );

      assert.equal(sync1.state.multiGroup.otherGroupAlerts.length, 1, "必须检测到二组未读余量回收告警");
      assert.equal(sync1.state.multiGroup.otherGroupAlerts[0].profileId, p2.profileId);
      assert.equal(sync1.state.multiGroup.otherGroupAlerts[0].label, "五人联动二组");
      assert.equal(sync1.state.multiGroup.otherGroupAlerts[0].hasReclaim, true);
      assert.ok(sync1.state.multiGroup.otherGroupAlerts[0].count >= 1);
      const p2Summary = sync1.state.multiGroup.profiles.find((x) => x.profileId === p2.profileId);
      assert.equal(p2Summary.hasAlert, true);

      // 60 秒后（< 5 分钟 BG_PROFILE_POLL_INTERVAL_MS）再次 syncOnce -> 不应重复轮询 profile #2
      t += 60_000;
      await col.syncOnce();
      assert.equal(
        reqLog.filter((r) => r.tok === owner2.member_token && r.url === "/api/member/me").length,
        1,
        "5 分钟冷却期内不得重复后台轮询非活跃档案"
      );

      // 再推进 5 分钟后 -> 触发第 2 次低频只读感知，last_seen_at 依然丝毫未变
      t += 5 * 60_000;
      await col.syncOnce();
      assert.equal(
        reqLog.filter((r) => r.tok === owner2.member_token && r.url === "/api/member/me").length,
        2,
        "满 5 分钟间隔后应再次执行低频只读感知"
      );
      const owner2After2 = await storeBg.db.first("SELECT last_seen_at FROM members WHERE id = ?", [owner2.id]);
      assert.equal(owner2After2.last_seen_at, owner2Before.last_seen_at);
    } finally {
      await new Promise((r) => bgSrv.close(r));
    }
  });

  // 59 (v1.9.0 #6). 纯 Node zlib 一键安全更新：验签/保留配置/macOS自定义node/篡改仓库/非法域名/哈希篡改/ZipSlip/符号链接/Zip炸弹/中途失败自动回滚
  await test("updater:pure-zlib-apply-sha256-tamper-zipslip-symlink-zipbomb-and-rollback", async () => {
    const crcTable = (() => {
      const tbl = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        tbl[i] = c >>> 0;
      }
      return tbl;
    })();
    const crc32Buf = (b) => {
      let c = 0xffffffff;
      for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };

    // 纯内存标准 ZIP 构造器（支持 Store=0 / Deflate=8 / 自定义 externalAttr / 伪造 uncompSize 测炸弹）
    function buildInMemoryZip(entries) {
      const localParts = [];
      const cdParts = [];
      let offset = 0;
      for (const ent of entries) {
        const nameBuf = Buffer.from(ent.name, "utf8");
        const rawBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data ?? ""), "utf8");
        const method = ent.method === 8 ? 8 : 0;
        const compBuf = method === 8 ? zlib.deflateRawSync(rawBuf) : rawBuf;
        const crc = ent.crc32Override !== undefined ? ent.crc32Override >>> 0 : crc32Buf(rawBuf);
        const uncompSize = ent.uncompSizeOverride !== undefined ? ent.uncompSizeOverride >>> 0 : rawBuf.length;
        const extAttr = ent.externalAttr !== undefined ? ent.externalAttr >>> 0 : ((0o100644 << 16) >>> 0);

        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0, 6);
        lh.writeUInt16LE(method, 8);
        lh.writeUInt16LE(0, 10);
        lh.writeUInt16LE(0, 12);
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(compBuf.length, 18);
        lh.writeUInt32LE(uncompSize, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        lh.writeUInt16LE(0, 28);

        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(0x031e, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt16LE(0, 12);
        cd.writeUInt16LE(0, 14);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(compBuf.length, 20);
        cd.writeUInt32LE(uncompSize, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt16LE(0, 30);
        cd.writeUInt16LE(0, 32);
        cd.writeUInt16LE(0, 34);
        cd.writeUInt16LE(0, 36);
        cd.writeUInt32LE(extAttr, 38);
        cd.writeUInt32LE(offset, 42);

        localParts.push(lh, nameBuf, compBuf);
        cdParts.push(cd, nameBuf);
        offset += lh.length + nameBuf.length + compBuf.length;
      }
      const cdBuf = Buffer.concat(cdParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      eocd.writeUInt16LE(0, 20);
      return Buffer.concat([...localParts, cdBuf, eocd]);
    }

    function makePluginFileMap(version, { repoUrl = "https://github.com/Curelove/agy-family-ledger", nodeCmd = "node" } = {}) {
      return {
        "plugin.json": JSON.stringify({ name: "agy-family-ledger", version, repository: { url: repoUrl } }, null, 2) + "\n",
        "README.md": `# agy-family-ledger v${version}\n`,
        "assets/logo.svg": `<svg data-ver="${version}"></svg>\n`,
        "sidecars/ledger/collector.mjs": `export const CLIENT_VERSION = "${version}";\n`,
        "sidecars/ledger/config.default.json": JSON.stringify({ serverUrl: "", version }, null, 2) + "\n",
        "sidecars/ledger/main.mjs": `// main v${version}\n`,
        "sidecars/ledger/panel.html": `<!-- panel v${version} -->\n`,
        "sidecars/ledger/sidecar.json": JSON.stringify({ name: "ledger", command: nodeCmd, args: ["main.mjs"] }, null, 2) + "\n",
        "sidecars/ledger/update-service.mjs": `// updater v${version}\n`,
      };
    }

    function seedPluginDir(dirPath, version, { repoUrl, nodeCmd = "node", userConfigContent = '{"memberToken":"agf_keep_me_byte_for_byte","profiles":[{"id":"p1"}]}\n' } = {}) {
      fs.mkdirSync(dirPath, { recursive: true });
      const files = makePluginFileMap(version, { repoUrl, nodeCmd });
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dirPath, ...rel.split("/"));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
      }
      const cfgPath = path.join(dirPath, "sidecars", "ledger", "config.json");
      fs.writeFileSync(cfgPath, userConfigContent, "utf8");
      return { files, cfgPath, userConfigContent };
    }

    function buildValidReleaseZip(targetVer, extraEntries = []) {
      const prefix = "agy-family-ledger-plugin/agy-family-ledger/";
      const files = makePluginFileMap(targetVer);
      const entries = Object.entries(files).map(([rel, content], idx) => ({
        name: `${prefix}${rel}`,
        data: content,
        method: idx % 2 === 0 ? 8 : 0, // 混用 Deflate 与 Store 覆盖双路径
      }));
      entries.push(
        { name: "agy-family-ledger-plugin/install_windows.bat", data: "@echo off\r\n", method: 0 },
        { name: `${prefix}sidecars/ledger/config.json`, data: '{"memberToken":"SHOULD_NEVER_OVERWRITE"}\n', method: 8 },
        ...extraEntries
      );
      const zipBuf = buildInMemoryZip(entries);
      const sha = crypto.createHash("sha256").update(zipBuf).digest("hex");
      const zipName = `agy-family-ledger-plugin-v${targetVer}.zip`;
      const sumsBuf = Buffer.from(`${sha}  ${zipName}\n`, "utf8");
      return { zipBuf, sumsBuf, sha, zipName };
    }

    const makeMockFetch = (sumsBuf, zipBuf) => async (url) => {
      if (url.endsWith("/SHA256SUMS.txt")) return sumsBuf;
      if (url.endsWith(".zip")) return zipBuf;
      throw new Error(`unexpected url: ${url}`);
    };

    // Case 1: 正常升级 1.8.0 -> 1.9.0（macOS 自定义 node 路径 + 保留 config.json + 双备份 + getAppliedUpdate）
    const root1 = path.join(tmpDir, "upd-case1-ok");
    const seeded1 = seedPluginDir(root1, "1.8.0", { nodeCmd: "/opt/homebrew/bin/node" });
    const rel190 = buildValidReleaseZip("1.9.0");
    assert.equal(parseSha256Sums(rel190.sumsBuf.toString("utf8"), rel190.zipName), rel190.sha);

    const svc1 = new UpdateService({
      cachePath: path.join(tmpDir, "upd-case1-cache.json"),
      pluginRoot: root1,
      platform: "darwin",
      fetchBufferImpl: makeMockFetch(rel190.sumsBuf, rel190.zipBuf),
    });
    const res1 = await svc1.applyUpdate({ targetVersion: "1.9.0" });
    assert.equal(res1.ok, true);
    assert.equal(res1.version, "1.9.0");
    assert.equal(res1.sha256, rel190.sha);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root1, "plugin.json"), "utf8")).version, "1.9.0");
    assert.equal(
      fs.readFileSync(seeded1.cfgPath, "utf8"),
      seeded1.userConfigContent,
      "config.json 必须逐字节原样保留，绝不被包内同名文件覆盖"
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(root1, "sidecars", "ledger", "sidecar.json"), "utf8")).command,
      "/opt/homebrew/bin/node",
      "darwin 平台必须保留自定义非 node 的 sidecar.json command"
    );
    assert.ok(fs.existsSync(path.join(root1, "backups", "latest-current", "plugin.json")));
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(root1, "backups", "latest-current", "plugin.json"), "utf8")).version,
      "1.9.0"
    );
    const autoDirs1 = fs.readdirSync(path.join(root1, "backups", "auto"));
    assert.equal(autoDirs1.length, 1, "必须在 backups/auto/ 留下替换前 1.8.0 快照");
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(root1, "backups", "auto", autoDirs1[0], "plugin.json"), "utf8")).version,
      "1.8.0"
    );
    assert.equal(svc1.getAppliedUpdate()?.version, "1.9.0");

    // Case 2: 篡改 plugin.json repository.url -> 发起网络下载前即被官方仓库白名单拦截
    const root2 = path.join(tmpDir, "upd-case2-evil-repo");
    seedPluginDir(root2, "1.8.0", { repoUrl: "https://github.com/evil/repo" });
    let evilRepoDownloaded = false;
    const svc2 = new UpdateService({
      cachePath: path.join(tmpDir, "upd-case2-cache.json"),
      pluginRoot: root2,
      fetchBufferImpl: async () => {
        evilRepoDownloaded = true;
        return Buffer.alloc(0);
      },
    });
    await assert.rejects(() => svc2.applyUpdate({ targetVersion: "1.9.0" }), /官方仓库/);
    assert.equal(evilRepoDownloaded, false, "非官方仓库必须在发起任何下载前拦截");

    // Case 3: 非白名单下载域名与非 HTTPS 协议拦截
    await assert.rejects(
      () => httpsGetBuffer("https://evil.example.com/payload.zip"),
      /非官方白名单下载域名/
    );
    await assert.rejects(
      () => svc1._fetchDownloadBuffer("https://evil.example.com/payload.zip"),
      /非官方白名单下载域名/
    );
    await assert.rejects(
      () => httpsGetBuffer("http://github.com/Curelove/agy-family-ledger/releases/download/v1.9.0/a.zip"),
      /仅允许 https/
    );

    // Case 4: 篡改 ZIP 单字节（SHA-256 不匹配）-> 解包前拦截，原文件完好
    const root4 = path.join(tmpDir, "upd-case4-sha-tamper");
    const seeded4 = seedPluginDir(root4, "1.8.0");
    const tamperedZip = Buffer.from(rel190.zipBuf);
    tamperedZip[Math.floor(tamperedZip.length / 2)] ^= 0xff;
    const svc4 = new UpdateService({
      cachePath: path.join(tmpDir, "upd-case4-cache.json"),
      pluginRoot: root4,
      fetchBufferImpl: makeMockFetch(rel190.sumsBuf, tamperedZip),
    });
    await assert.rejects(() => svc4.applyUpdate({ targetVersion: "1.9.0" }), /SHA-256 校验未通过/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root4, "plugin.json"), "utf8")).version, "1.8.0");
    assert.equal(fs.readFileSync(seeded4.cfgPath, "utf8"), seeded4.userConfigContent);

    // Case 5: 合法 SHA-256 的 Zip-Slip 穿越条目（../../evil.mjs）-> extractZipArchivePure 硬拦截
    const root5 = path.join(tmpDir, "upd-case5-zipslip");
    seedPluginDir(root5, "1.8.0");
    const slipPkg = buildValidReleaseZip("1.9.0", [{ name: "../../evil.mjs", data: "pwned()", method: 0 }]);
    const svc5 = new UpdateService({
      cachePath: path.join(tmpDir, "upd-case5-cache.json"),
      pluginRoot: root5,
      fetchBufferImpl: makeMockFetch(slipPkg.sumsBuf, slipPkg.zipBuf),
    });
    await assert.rejects(() => svc5.applyUpdate({ targetVersion: "1.9.0" }), /路径穿越/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root5, "plugin.json"), "utf8")).version, "1.8.0");
    assert.equal(fs.existsSync(path.resolve(root5, "..", "..", "evil.mjs")), false);

    // Case 6: 合法 SHA-256 的 UNIX Symlink 条目（0o120777）-> extractZipArchivePure 硬拦截
    const root6 = path.join(tmpDir, "upd-case6-symlink");
    seedPluginDir(root6, "1.8.0");
    const symPkg = buildValidReleaseZip("1.9.0", [
      {
        name: "agy-family-ledger-plugin/agy-family-ledger/sidecars/ledger/evil_link",
        data: "/etc/passwd",
        method: 0,
        externalAttr: (0o120777 << 16) >>> 0,
      },
    ]);
    const svc6 = new UpdateService({
      cachePath: path.join(tmpDir, "upd-case6-cache.json"),
      pluginRoot: root6,
      fetchBufferImpl: makeMockFetch(symPkg.sumsBuf, symPkg.zipBuf),
    });
    await assert.rejects(() => svc6.applyUpdate({ targetVersion: "1.9.0" }), /符号链接/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root6, "plugin.json"), "utf8")).version, "1.8.0");

    // Case 7: Zip-Bomb（25MB 全零高压缩包 + 谎报 uncompSize 触发 inflateRawSync maxOutputLength 防线）
    const root7 = path.join(tmpDir, "upd-case7-zipbomb");
    seedPluginDir(root7, "1.8.0");
    const bombPkg = buildValidReleaseZip("1.9.0", [
      {
        name: "agy-family-ledger-plugin/bomb.bin",
        data: Buffer.alloc(25 * 1024 * 1024, 0),
        method: 8,
      },
    ]);
    assert.ok(bombPkg.zipBuf.length < 200 * 1024, "25MB 全零压缩包应远小于 16MB 下载上限");
    const svc7 = new UpdateService({
      cachePath: path.join(tmpDir, "upd-case7-cache.json"),
      pluginRoot: root7,
      fetchBufferImpl: makeMockFetch(bombPkg.sumsBuf, bombPkg.zipBuf),
    });
    await assert.rejects(() => svc7.applyUpdate({ targetVersion: "1.9.0" }), /解压总体积超出安全上限/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root7, "plugin.json"), "utf8")).version, "1.8.0");

    // 谎报头部 uncompSize=64 但实际解压 64KB -> 命中 zlib.inflateRawSync({ maxOutputLength })
    const liedBombZip = buildInMemoryZip([
      {
        name: "agy-family-ledger/README.md",
        data: Buffer.alloc(65536, 0x41),
        method: 8,
        uncompSizeOverride: 64,
      },
    ]);
    assert.throws(
      () => extractZipArchivePure(liedBombZip, { maxTotalUncompressedBytes: 4096 }),
      /解压总体积超出安全上限/
    );

    // Case 8: 第 4 个文件 renameFileImpl 失败 -> 自动全量回滚至 1.8.0（含前 3 个已替换文件与 config.json 逐字节一致）
    const root8 = path.join(tmpDir, "upd-case8-rollback");
    const seeded8 = seedPluginDir(root8, "1.8.0");
    const snapshotBefore8 = {};
    for (const rel of [...ALLOWED_PLUGIN_FILES, "sidecars/ledger/config.json"]) {
      snapshotBefore8[rel] = fs.readFileSync(path.join(root8, ...rel.split("/")));
    }

    let renameCount = 0;
    const svc8 = new UpdateService({
      cachePath: path.join(tmpDir, "upd-case8-cache.json"),
      pluginRoot: root8,
      fetchBufferImpl: makeMockFetch(rel190.sumsBuf, rel190.zipBuf),
      renameFileImpl: (src, dst) => {
        renameCount++;
        if (renameCount === 4) {
          throw new Error("EACCES simulated mid-swap failure on 4th file");
        }
        fs.renameSync(src, dst);
      },
    });
    await assert.rejects(
      () => svc8.applyUpdate({ targetVersion: "1.9.0" }),
      (err) => err && err.rolledBack === true && /已自动回滚/.test(String(err.message))
    );
    assert.equal(renameCount, 4);
    assert.equal(svc8.getAppliedUpdate(), null, "失败回滚后不得设置 appliedUpdate");
    for (const [rel, origBuf] of Object.entries(snapshotBefore8)) {
      const afterBuf = fs.readFileSync(path.join(root8, ...rel.split("/")));
      assert.equal(afterBuf.equals(origBuf), true, `回滚后 ${rel} 必须与 1.8.0 原文件逐字节完全一致`);
    }
    const leftovers = [];
    const scanLeftover = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name.includes(".tmp.") || ent.name.startsWith(".stage-")) leftovers.push(ent.name);
        if (ent.isDirectory() && ent.name !== "auto" && ent.name !== "latest-current") {
          scanLeftover(path.join(dir, ent.name));
        }
      }
    };
    scanLeftover(root8);
    assert.deepEqual(leftovers, [], "回滚后不得残留任何 .tmp 或 .stage 临时文件");
  });

  // 60 (v1.9.0 #7). 开源仓库 DLP 隐私与零子进程红线全库扫描
  await test("dlp:zero-private-qq-urls-secrets-or-subprocesses-in-repo", async () => {
    const trackedRaw = execFileSync("git", ["ls-files", "-z"], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
    });
    const trackedFiles = trackedRaw.split("\0").filter(Boolean);
    assert.ok(trackedFiles.length >= 20, "git ls-files 应返回完整受跟踪文件清单");

    // 1) 严禁误追踪本机私有配置文件
    for (const forbidden of [
      "worker/wrangler.toml",
      "local-console/data/console_config.json",
      "member-plugin/sidecars/ledger/config.json",
    ]) {
      assert.equal(trackedFiles.includes(forbidden), false, `敏感私有配置 ${forbidden} 严禁进入 git 仓库`);
    }

    // 2) 全量扫描 member-plugin/**（含未跟踪源码文件，跳过 backups/）：零 child_process / execSync / spawn / 凭据库读取
    const walkFiles = (dir, out = []) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === "backups" || ent.name === "node_modules") continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkFiles(full, out);
        else if (ent.isFile()) out.push(full);
      }
      return out;
    };
    const pluginFiles = walkFiles(path.join(PROJECT_ROOT, "member-plugin"));
    assert.ok(pluginFiles.length >= 8);
    for (const fp of pluginFiles) {
      if (/\.(ico|png|jpg|jpeg|zip|wasm)$/i.test(fp)) continue;
      const rel = path.relative(PROJECT_ROOT, fp);
      const src = fs.readFileSync(fp, "utf8");
      assert.equal(/\bchild_process\b/.test(src), false, `${rel} 严禁引入 child_process`);
      assert.equal(
        /\b(?:execSync|execFileSync|execFile|spawnSync|spawn)\s*\(/.test(src),
        false,
        `${rel} 严禁调用任何外部子进程 API`
      );
      assert.equal(
        /reg\.exe|CryptUnprotectData|keychain/i.test(src),
        false,
        `${rel} 严禁包含注册表或凭据库扫描逻辑`
      );
    }

    // 3) 全仓库跟踪文本文件扫描：零非占位符 *.workers.dev、零本机绝对用户路径、零私人 QQ/机器人脚本引用
    const allowedWorkersSubdomains = new Set([
      "demo",
      "your-ledger",
      "agy-family-ledger.xxxx",
      "agy-family-ledger.example",
      "agy-family-ledger.你的子域",
    ]);
    const workersUrlRe = /https?:\/\/([A-Za-z0-9.\u4e00-\u9fa5_-]+)\.workers\.dev\b/gi;
    const winUserPathRe = new RegExp("[A-Za-z]:\\\\Users\\\\[A-Za-z0-9._-]+", "i");
    const macUserPathRe = new RegExp("/Users/[A-Za-z0-9._-]+/", "i");
    const privateBotRe = /qq[_-]bridge\.mjs|napcat[_-]auto[_-]watcher|family[_-]ledger[_-]qq[_-]notifier/i;
    const privateQqIdRe = /(?:--user|qq[_-]?(?:id|uin|number)|owner[_-]?qq)\s*[:=\s]["']?\d{6,12}\b/i;

    for (const rel of trackedFiles) {
      if (/\.(ico|png|jpg|jpeg|zip|wasm)$/i.test(rel)) continue;
      const full = path.join(PROJECT_ROOT, rel);
      if (!fs.existsSync(full)) continue;
      const text = fs.readFileSync(full, "utf8");

      let m;
      workersUrlRe.lastIndex = 0;
      while ((m = workersUrlRe.exec(text)) !== null) {
        const sub = m[1].toLowerCase();
        assert.ok(
          allowedWorkersSubdomains.has(sub),
          `${rel} 疑似泄露真实 Cloudflare Workers 域名：${m[0]}`
        );
      }

      assert.equal(winUserPathRe.test(text), false, `${rel} 严禁包含本机 Windows 用户绝对路径`);
      assert.equal(macUserPathRe.test(text), false, `${rel} 严禁包含本机 macOS 用户绝对路径`);
      assert.equal(privateBotRe.test(text), false, `${rel} 严禁包含私有 QQ 机器人桥接脚本引用`);
      assert.equal(privateQqIdRe.test(text), false, `${rel} 严禁包含私人 QQ 号字面量`);
    }
  });

  // 61 (v1.9.0 Astra Red-Team). 联动补贴倒挂拦截、局部模板 PATCH 合并、未确认免扣 Gemini 不串算补贴与非法 URI 400
  await test("redteam:v190-astra-inverted-price-unconfirmed-gemini-uri-and-partial-patch", async () => {
    // 1) 联动单价 sub > over 必须在模板清洗与组设置两处均被严格拒绝
    assert.throws(
      () =>
        sanitizeTemplateRules({
          ledger_mode: "prepaid",
          third_party_pricing_mode: "linked_gemini",
          third_party_linked_sub_fen_per_pct: 150,
          third_party_linked_over_fen_per_pct: 120,
        }),
      /不得高于/
    );

    let t = Date.parse("2026-12-03T10:00:00Z");
    const dbRt = new DatabaseSync(":memory:");
    const storeRt = new LedgerStore(wrapNodeSqliteAdapter(dbRt), { nowFn: () => t });
    await storeRt.ensureSchema(SCHEMA_SQL);

    await assert.rejects(
      () =>
        storeRt.updateSettings({
          ledger_mode: "prepaid",
          third_party_pricing_mode: "linked_gemini",
          third_party_linked_sub_fen_per_pct: 180,
          third_party_linked_over_fen_per_pct: 120,
        }),
      /不得高于/
    );

    // 2) updateTemplate 局部传入 rules 必须合并原字段而非重置 ledger_mode
    const createdTpl = await storeRt.createTemplate({
      name: "局部补丁测试模板",
      rules: {
        ledger_mode: "prepaid",
        gemini_fen_per_weekly_pct: 90,
        third_party_pricing_mode: "linked_gemini",
        third_party_linked_sub_fen_per_pct: 60,
        third_party_linked_over_fen_per_pct: 120,
      },
    });
    const patchedTpl = await storeRt.updateTemplate(createdTpl.id, {
      rules: { gemini_fen_per_weekly_pct: 85 },
    });
    assert.equal(patchedTpl.rules.ledger_mode, "prepaid", "局部 PATCH rules 必须保留既有 prepaid 模式");
    assert.equal(patchedTpl.rules.gemini_fen_per_weekly_pct, 85);
    assert.equal(patchedTpl.rules.third_party_pricing_mode, "linked_gemini");

    // 3) 未确认新规则期间的免扣 Gemini 消耗绝不可充当后续已确认 3P 的联动补贴额度
    const grpOut = await storeRt.createGroup({
      name: "防免扣串算测试组",
      ownerName: "组长",
      templateId: "tpl_preset_5p_linked_reclaim",
    });
    const gid = grpOut.group.id;
    const d0 = await storeRt.getAdminDashboard(t, gid);
    const owner = d0.members.find((m) => m.role === "owner");
    const mem = await storeRt.createMember({
      groupId: gid,
      name: "测试成员",
      initialBalanceFen: 3000,
      joinStage: "active",
    });
    // 调整补充说明使 rule_version 升至 v2，测试成员暂不确认 v2（accepted_rule_version = 1）
    await storeRt.updateSettings({ usage_rule_note: "更新约定至v2" }, gid);
    const resetIso = "2026-12-08T10:00:00Z";
    const hOwner = engineAccountHash("rt-owner@example.com");

    await storeRt.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.9.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: resetIso, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: resetIso, capturedAtMs: t },
      ],
    });

    // 未确认 v2 时消耗 5% Gemini（免扣费）
    t += 60_000;
    await storeRt.ingestHeartbeat(mem.member_token, {
      usageEvents: [
        { id: "rt_unconf_gem", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 200000, outputTokens: 40000, timestampMs: t - 5000 },
      ],
    });
    await storeRt.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.9.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 95.0, resetAt: resetIso, capturedAtMs: t },
      ],
    });

    // 随后成员确认 v2，再消耗 4% Claude 3P -> 因前期 5% Gemini 为未确认免扣行，不应白嫖 ¥0.60 补贴价，必须按超出价 ¥1.20 扣 480 分！
    t += 60_000;
    await storeRt.confirmMemberRules(mem.member_token, 2);
    await storeRt.ingestHeartbeat(mem.member_token, {
      usageEvents: [
        { id: "rt_conf_3p", modelName: "claude-opus-5-5-high", uncachedInputTokens: 200000, outputTokens: 40000, timestampMs: t - 5000 },
      ],
    });
    await storeRt.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.9.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "3p", windowKey: "weekly", remainingPct: 96.0, resetAt: resetIso, capturedAtMs: t },
      ],
    });

    const selfAfter = await storeRt.getMemberSelfView(mem.id, t);
    assert.equal(selfAfter.balanceFen, 3000 - 480, "未确认免扣 Gemini 绝不可折抵后续 3P 联动补贴段");

    // 4) Worker 非法 URL 编码路径返回干净 JSON 400 而非未捕获 URIError 500
    const badUriRes = await workerHandler.fetch(
      new Request("https://ledger.example/api/admin/templates/%E0%A4%A", {
        method: "PATCH",
        headers: { "X-Admin-Secret": "sec" },
      }),
      { DB: {}, ADMIN_SECRET: "sec" }
    );
    assert.equal(badUriRes.status, 400, "非法 URL 编码路径必须返回 400 JSON");
  });

  // =========================================================================
  // v1.9.0 多家庭组组长全链路防撞号、热同步与防误改绑专项回归（62 ~ 64）
  // =========================================================================

  // 62. 服务端跨家庭组账号指纹唯一性 + 历史脏数据冲突熔断 + owner_paused 水位状态
  await test("multi-group:cross-group-account-uniqueness-dirty-collision-and-owner-paused-source", async () => {
    let t = Date.parse("2026-12-04T10:00:00Z");
    const dbMg = new DatabaseSync(":memory:");
    const storeMg = new LedgerStore(wrapNodeSqliteAdapter(dbMg), { nowFn: () => t });
    await storeMg.ensureSchema(SCHEMA_SQL);

    const h1 = engineAccountHash("owner-one@example.com");
    const h2 = engineAccountHash("owner-two@example.com");
    const reset1 = "2026-12-10T10:00:00Z";
    const reset2 = "2026-12-11T10:00:00Z";

    const d1 = await storeMg.getAdminDashboard(t, "default");
    const owner1 = d1.members.find((m) => m.role === "owner");
    // 组 1 组长首次心跳自动绑定 h1（非管理员预锁）
    await storeMg.ingestHeartbeat(owner1.memberToken, {
      clientVersion: "1.9.0",
      accountHash: h1,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 90.0, resetAt: reset1, capturedAtMs: t }],
    });

    // 新建组 2 并预锁 h2
    const g2Out = await storeMg.createGroup({ name: "二号家庭组", ownerAccountHash: h2 });
    const g2Id = g2Out.group.id;
    const owner2Token = g2Out.owner.member_token;

    // 1) 各类跨活跃组写入口必须拒绝复用已被其他活跃组占用的账号指纹
    await assert.rejects(
      () => storeMg.createGroup({ name: "冲突新建组", ownerAccountHash: h2 }),
      /已绑定在活跃家庭组/
    );
    await assert.rejects(
      () => storeMg.createMember({ groupId: "default", name: "跨组重复成员", boundAccountHash: h2, boundAccountLockedByAdmin: true }),
      /已绑定在活跃家庭组/
    );
    await assert.rejects(
      () => storeMg.updateMember(owner1.id, { boundAccountHash: h2, boundAccountLockedByAdmin: true }, "default"),
      /已绑定在活跃家庭组/
    );
    await assert.rejects(
      () => storeMg.updateSettings({ account_isolation_mode: "shared_owner_account", shared_account_hash: h2 }, "default"),
      /已绑定在活跃家庭组/
    );

    // 2) 归档组 2 后，h2 可绑定给组 3；此时尝试恢复组 2 必须被唯一性检查拦截；归档组 3 后再恢复组 2 放行
    await storeMg.updateGroup(g2Id, { status: "archived" });
    const g3Out = await storeMg.createGroup({ name: "临时三号组", ownerAccountHash: h2 });
    await assert.rejects(
      () => storeMg.updateGroup(g2Id, { status: "active" }),
      /已绑定在活跃家庭组/
    );
    await storeMg.updateGroup(g3Out.group.id, { status: "archived" });
    await storeMg.updateGroup(g2Id, { status: "active" });

    // 3) 心跳拦截：组 1 组长（未预锁）尝试把账号改绑为组 2 的 h2 -> 必须拒绝入账、保持原 h1、返回 accountConflict
    t += 60_000;
    const rebindRes = await storeMg.ingestHeartbeat(owner1.memberToken, {
      clientVersion: "1.9.0",
      accountHash: h2,
      accountTier: "ultra",
      collectionStatus: "active",
      rebindAccount: true,
      usageEvents: [{ id: "ev_cross_rebind", modelName: "gemini-4-neon-xhigh", uncachedInputTokens: 100000, outputTokens: 20000, timestampMs: t - 5000 }],
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 55.0, resetAt: reset2, capturedAtMs: t }],
    });
    assert.equal(rebindRes.accountMismatch, true, "跨组冲突换绑必须标记 accountMismatch");
    assert.equal(rebindRes.accountConflict?.kind, "cross_group_rebind_conflict");
    assert.equal(rebindRes.acceptedEvents, 0, "跨组冲突换绑绝不得接收事件");
    assert.equal(rebindRes.acceptedQuotaSnapshots, 0, "跨组冲突换绑绝不得接收快照");
    const owner1Row = await storeMg.db.first("SELECT bound_account_hash FROM members WHERE id = ?", [owner1.id]);
    assert.equal(owner1Row.bound_account_hash, h1, "冲突换绑失败后组 1 必须保留原指纹 h1");
    const d1Check = await storeMg.getAdminDashboard(t, "default");
    assert.equal(d1Check.pools.gemini.weekly.remainingPct, 90.0, "组 1 水位绝不得被组 2 快照 55% 污染");

    // 4) 历史脏库兜底拦截：即使旧库已被误改绑成与组 2 预锁同指纹，心跳也必须 Fail-Closed 拒绝快照
    await storeMg.db.run(
      "UPDATE members SET bound_account_hash = ?, bound_account_locked_by_admin = 0 WHERE id = ?",
      [h2, owner1.id]
    );
    t += 60_000;
    const dirtyRes = await storeMg.ingestHeartbeat(owner1.memberToken, {
      clientVersion: "1.9.0",
      accountHash: h2,
      accountTier: "ultra",
      collectionStatus: "active",
      quotaSnapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 40.0, resetAt: reset2, capturedAtMs: t }],
    });
    assert.equal(dirtyRes.accountMismatch, true);
    assert.equal(dirtyRes.accountConflict?.kind, "cross_group_duplicate_hash");
    assert.equal(dirtyRes.acceptedQuotaSnapshots, 0, "历史脏撞号心跳绝不得写入快照");
    // 复原组 1 指纹
    await storeMg.db.run(
      "UPDATE members SET bound_account_hash = ?, bound_account_locked_by_admin = 1 WHERE id = ?",
      [h1, owner1.id]
    );

    // 5) 水位来源状态精准反映 owner_paused（组长在线但处于手动/切号暂停，不再误报 owner_active）
    t += 60_000;
    await storeMg.ingestHeartbeat(owner2Token, {
      clientVersion: "1.9.0",
      accountHash: h2,
      accountTier: "ultra",
      collectionStatus: "paused_manual",
      quotaSnapshots: [],
    });
    const d2Paused = await storeMg.getAdminDashboard(t, g2Id);
    assert.equal(d2Paused.quotaSource.state, "owner_paused", "组长手动暂停时水位来源必须报告 owner_paused");
    assert.equal(d2Paused.quotaSource.ownerCollectionStatus, "paused_manual");

    const groupsList = await storeMg.listGroups();
    const g2Meta = groupsList.find((g) => g.id === g2Id);
    assert.equal(g2Meta.ownerBoundAccountLockedByAdmin, true, "listGroups 必须携带 ownerBoundAccountLockedByAdmin");
    assert.equal(g2Meta.ownerCollectionStatus, "paused_manual", "listGroups 必须携带 ownerCollectionStatus");
  });

  // 63. 客户端多组冲突 Fail-Closed、外部配置热重载自动切焦、精准暂停与组长改绑护栏
  await test("collector:duplicate-hash-fail-closed-external-hot-reload-clear-lock-and-owner-rebind-guard", async () => {
    const h1 = collectorAccountHash("grp-owner-1@example.com");
    const h2 = collectorAccountHash("grp-owner-2@example.com");
    let serverLockHash = h1;
    let serverLockedByAdmin = false;

    const mockSrv = http.createServer((req, res) => {
      const tok = String(req.headers["x-member-token"] || "");
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const view = {
          id: `m_${tok}`,
          name: tok === "tok_o1" ? "组长一号" : "组长二号",
          role: "owner",
          status: "active",
          joinStage: "active",
          acceptedRuleVersion: 1,
          needsRuleConfirm: false,
          balanceFen: 0,
          accountLock: {
            isolationMode: "per_member_lock",
            boundAccountHash: tok === "tok_o1" ? serverLockHash : h2,
            lockedByAdmin: tok === "tok_o1" ? serverLockedByAdmin : true,
          },
          pools: { gemini: { weekly: { remainingPct: 88.0, resetAt: "2026-12-10T10:00:00Z" } } },
          pricing: { familyName: tok === "tok_o1" ? "家庭组一" : "家庭组二", ruleVersion: 1, ledgerMode: "board_only" },
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, member: view }));
      });
    });
    await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${mockSrv.address().port}`;
    const cDir = fs.mkdtempSync(path.join(tmpDir, "col-v190-guard-"));
    const cfgPath = path.join(cDir, "config.json");
    const statePath = path.join(cDir, "state.json");
    const brainDir = path.join(cDir, "brain");
    fs.mkdirSync(brainDir, { recursive: true });

    let curEmail = "grp-owner-1@example.com";
    const col = new MemberLedgerCollector({
      configPath: cfgPath,
      defaultConfigPath: path.join(cDir, "config.default.json"),
      statePath,
      transcriptRoots: [brainDir],
      fetchUserStatusImpl: async () => ({
        ok: true,
        loggedIn: true,
        accountHash: collectorAccountHash(curEmail),
        accountMasked: maskEmailForLocalDisplay(curEmail),
        accountTier: "ultra",
      }),
      fetchQuotaSnapshotsImpl: async () => ({
        ok: true,
        snapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 88.0, resetAt: "2026-12-10T10:00:00Z", capturedAtMs: Date.now() }],
      }),
    });

    try {
      // 1) 双档案同指纹 Fail-Closed：两档案均锁 h1 时，登录 h1 绝不激活任一档案且上报冲突
      const p1 = col.addOrUpdateProfile({ serverUrl: baseUrl, memberToken: "tok_o1", label: "家庭组一", boundAccountHash: h1, targetAccountHash: h1 });
      const pDup = col.addOrUpdateProfile({ serverUrl: baseUrl, memberToken: "tok_o2", label: "家庭组二", boundAccountHash: h1, targetAccountHash: h1 });
      const gDup = await col.tickAccountGuard();
      assert.equal(gDup.activeProfileId, "", "双档案同指纹必须 Fail-Closed，不得静默激活其一");
      assert.equal(col.getPublicState().accountGuard.accountConflict?.kind, "local_duplicate_hash");

      // 移除重复冲突档案，恢复为仅单档案 p1（锁 h1），并切到新号 h2（模拟用户已切号登录但本机侧边栏还未同步组 2）
      col.removeProfile(pDup.profileId);
      curEmail = "grp-owner-2@example.com";
      const gPre = await col.tickAccountGuard();
      assert.equal(gPre.activeProfileId, "", "单档案 p1 锁 h1，登录 h2 时必须暂停不采");
      assert.equal(col.config.selectedViewProfileId, p1.profileId);

      // 2) 外部管理台写入 config.json 新增组 2（锁 h2），用户未再切号 -> 热重载必须自动聚焦到组 2！
      const diskCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const p2Id = deriveProfileId(baseUrl, "tok_o2");
      diskCfg.profiles.push({
        profileId: p2Id,
        serverUrl: baseUrl,
        memberToken: "tok_o2",
        label: "家庭组二",
        memberName: "组长二号",
        boundAccountHash: h2,
        targetAccountHash: h2,
        boundAccountMasked: "",
        manualPaused: false,
      });
      fs.writeFileSync(cfgPath, JSON.stringify(diskCfg, null, 2), "utf8");
      const futureTime = new Date(Date.now() + 5000);
      fs.utimesSync(cfgPath, futureTime, futureTime);

      const gHot = await col.tickAccountGuard();
      assert.equal(gHot.configReloaded, true, "外部修改 config.json 必须被热重载");
      assert.equal(gHot.activeProfileChanged, true, "新匹配组生效必须返回 activeProfileChanged=true");
      assert.equal(gHot.activeProfileId, p2Id, "热重载后必须立即激活组 2 采集");
      assert.equal(col.config.selectedViewProfileId, p2Id, "即使登录号未变，新组生效也必须自动聚焦展示组 2");

      // 3) 定向手动暂停与恢复：在旁观组 1 时暂停组 1，绝不误暂停正在采集的组 2，且恢复后绝不卡死 PAUSED_MANUAL
      await col.selectProfile({ profileId: p1.profileId });
      col.setManualPaused(true, p1.profileId);
      assert.equal(col.config.profiles.find((p) => p.profileId === p1.profileId).manualPaused, true);
      assert.equal(col.config.profiles.find((p) => p.profileId === p2Id).manualPaused, false, "暂停旁观组 1 绝不得误伤活跃组 2");
      col.setManualPaused(false, p1.profileId);
      assert.equal(col.config.profiles.find((p) => p.profileId === p1.profileId).manualPaused, false);
      assert.notEqual(
        col.state.profileStates[p1.profileId].collectionState,
        "PAUSED_MANUAL",
        "取消手动暂停后绝不得继续停留在 PAUSED_MANUAL"
      );

      // 4) 组长改绑护栏 + 服务端清除锁同步清理本机旧指纹
      col.removeProfile(p2Id);
      await col.syncOnce(); // 让 p1 拿到 role=owner 视图
      await assert.rejects(
        () => col.rebindToCurrentAccount(),
        /高危操作/,
        "组长未经 confirmOwnerRebind 确认绝不允许一键覆盖旧组账号"
      );
      await col.rebindToCurrentAccount({ confirmOwnerRebind: true });
      assert.equal(col.config.profiles[0].boundAccountHash, h2);

      // 服务端管理台清除账号锁 -> 下次 syncOnce 必须同步清空本机旧 boundAccountHash 与 boundAccountMasked
      serverLockHash = "";
      serverLockedByAdmin = false;
      await col.syncOnce();
      assert.equal(col.config.profiles[0].boundAccountHash, "", "服务端清除锁后本机 boundAccountHash 必须同步清空");
      assert.equal(col.config.profiles[0].boundAccountMasked, "", "服务端清除锁后本机旧脱敏邮箱必须同步清空");
    } finally {
      await new Promise((r) => mockSrv.close(r));
    }
  });

  // 64. 本地控制台新建/归档/改锁自动联动本机插件 + 保留第三方档案 + hostPluginHealth 诊断
  await test("console:auto-sync-host-plugin-on-create-archive-lock-change-and-health-audit", async () => {
    const consoleDataDir = path.join(tmpDir, "auto-sync-console-data");
    const fakePluginDir = path.join(tmpDir, "auto-sync-host-plugin");
    const fakeCfgPath = path.join(fakePluginDir, "sidecars", "ledger", "config.json");
    fs.mkdirSync(path.dirname(fakeCfgPath), { recursive: true });
    fs.mkdirSync(consoleDataDir, { recursive: true });

    const spawnConsole = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "local-console", "server.mjs")], {
          cwd: PROJECT_ROOT,
          env: {
            ...process.env,
            FAMILY_LEDGER_PORT: "0",
            FAMILY_LEDGER_DATA_DIR: consoleDataDir,
            FAMILY_LEDGER_HOST_PLUGIN_DIR: fakePluginDir,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let buf = "";
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error("console 启动超时"));
        }, 12000);
        child.stdout.on("data", (d) => {
          buf += d.toString("utf8");
          for (const line of buf.split(/\r?\n/)) {
            if (line.trim().startsWith("{")) {
              try {
                const obj = JSON.parse(line.trim());
                if (obj.port) {
                  clearTimeout(timer);
                  resolve({ child, port: obj.port });
                }
              } catch {}
            }
          }
        });
      });

    const { child, port } = await spawnConsole();
    try {
      const base = `http://127.0.0.1:${port}`;
      const idxHtml = await (await fetch(`${base}/`)).text();
      const tok = /meta name="console-token" content="([^"]+)"/.exec(idxHtml)?.[1];
      assert.ok(tok);
      const reqApi = async (p, method = "GET", body = null) => {
        const resp = await fetch(`${base}${p}`, {
          method,
          headers: {
            "X-Console-Token": tok,
            "Content-Type": "application/json",
            Origin: base,
          },
          ...(body !== null ? { body: JSON.stringify(body) } : {}),
        });
        const data = await resp.json();
        return { status: resp.status, data };
      };

      // 先将组 1 装到隔离的假本机插件，再手动加入一条第三方朋友的外部家庭组档案
      const initInstall = await reqApi("/api/install-owner-local", "POST", {});
      assert.equal(initInstall.status, 200);
      const extUrl = "https://agy-family-ledger.example.workers.dev";
      const extTok = "agf_ext_third_party_friend_token_001";
      const extId = deriveProfileId(extUrl, extTok);
      const cfgAfterInit = JSON.parse(fs.readFileSync(fakeCfgPath, "utf8"));
      cfgAfterInit.profiles.push({
        profileId: extId,
        serverUrl: extUrl,
        memberToken: extTok,
        label: "外部朋友家庭组",
        memberName: "朋友组员",
        boundAccountHash: "",
        boundAccountMasked: "",
        targetAccountHash: "",
        manualPaused: false,
      });
      fs.writeFileSync(fakeCfgPath, JSON.stringify(cfgAfterInit, null, 2), "utf8");

      // 1) 新建家庭组 2（预锁 h2）-> 自动联动写入本机插件 config.json，且完整保留外部朋友组
      const h2 = engineAccountHash("console-owner-2@example.com");
      const createRes = await reqApi("/api/admin/groups", "POST", { name: "自动同步二组", ownerAccountHash: h2 });
      assert.equal(createRes.status, 200);
      assert.equal(createRes.data.hostPluginSynced, true, "新建家庭组必须自动同步写入本机插件");
      const g2Id = createRes.data.group.id;
      const g2OwnerId = createRes.data.owner.id;
      const g2OwnerTok = createRes.data.owner.member_token || createRes.data.owner.memberToken;

      const cfgAfterCreate = JSON.parse(fs.readFileSync(fakeCfgPath, "utf8"));
      assert.equal(cfgAfterCreate.profiles.length, 3, "应含组 1 + 组 2 + 保留的外部第三方组");
      const localG2 = cfgAfterCreate.profiles.find((p) => p.memberToken === g2OwnerTok);
      assert.ok(localG2, "本机插件必须立即出现新建的组 2 档案");
      assert.equal(localG2.targetAccountHash, h2, "组 2 预锁指纹必须同步写入本机插件");
      assert.ok(cfgAfterCreate.profiles.some((p) => p.profileId === extId), "必须 100% 保留外部第三方家庭组");

      const grpHealth1 = (await reqApi("/api/admin/groups")).data.hostPluginHealth;
      assert.equal(grpHealth1.needsSync, false, "自动联动后健康检查应为 needsSync=false");
      assert.equal(grpHealth1.missingGroups.length, 0);

      // 2) 清除组 2 组长账号锁 -> 自动清空本机插件中组 2 的 targetAccountHash / boundAccountHash
      const clearLockRes = await reqApi(
        `/api/admin/members/${encodeURIComponent(g2OwnerId)}?groupId=${encodeURIComponent(g2Id)}`,
        "PATCH",
        { clearAccountLock: true }
      );
      assert.equal(clearLockRes.status, 200);
      assert.equal(clearLockRes.data.hostPluginSynced, true);
      const cfgAfterClear = JSON.parse(fs.readFileSync(fakeCfgPath, "utf8"));
      const localG2Cleared = cfgAfterClear.profiles.find((p) => p.memberToken === g2OwnerTok);
      assert.equal(localG2Cleared.targetAccountHash, "", "清除组长锁后本机 targetAccountHash 必须清空");
      assert.equal(localG2Cleared.boundAccountHash, "", "清除组长锁后本机 boundAccountHash 必须清空");

      // 3) 归档组 2 -> 自动从本机插件移除已归档自有组，但外部第三方组毫发无损
      const archRes = await reqApi(`/api/admin/groups/${encodeURIComponent(g2Id)}`, "PATCH", { status: "archived" });
      assert.equal(archRes.status, 200);
      assert.equal(archRes.data.hostPluginSynced, true);
      const cfgAfterArch = JSON.parse(fs.readFileSync(fakeCfgPath, "utf8"));
      assert.equal(cfgAfterArch.profiles.some((p) => p.memberToken === g2OwnerTok), false, "归档组必须从本机插件清理");
      assert.equal(cfgAfterArch.profiles.some((p) => p.profileId === extId), true, "外部第三方组必须完好保留");

      // 4) 模拟本机插件组 1 被手动暂停 -> hostPluginHealth 必须检出 pausedOwnerGroups，且 clearManualPaused 一键解除
      cfgAfterArch.profiles[0].manualPaused = true;
      fs.writeFileSync(fakeCfgPath, JSON.stringify(cfgAfterArch, null, 2), "utf8");
      const grpHealthPaused = (await reqApi("/api/admin/groups")).data.hostPluginHealth;
      assert.equal(grpHealthPaused.pausedOwnerGroups.length, 1, "健康检查必须检出手动暂停的组长档案");

      const resumeSync = await reqApi("/api/install-owner-local", "POST", { clearManualPaused: true });
      assert.equal(resumeSync.status, 200);
      const grpHealthClean = (await reqApi("/api/admin/groups")).data.hostPluginHealth;
      assert.equal(grpHealthClean.pausedOwnerGroups.length, 0, "一键同步并解除暂停后 pausedOwnerGroups 必须归零");
      assert.equal(grpHealthClean.needsSync, false);
    } finally {
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.killed) return resolve();
        child.once("exit", resolve);
        child.kill();
        setTimeout(resolve, 1500);
      });
    }
  });

  // 65 (v1.10.0 #1). 组长小号/代理组长（co_owner）完整生命周期：豁免计费/3P禁令/规则阻断、合并上限公平校验、RBAC 与 Worker ack-alert 返回更新视图
  await test("co-owner:full-lifecycle-exemptions-cap-fairness-rbac-and-worker-ack", async () => {
    let t = Date.parse("2026-12-06T10:00:00Z");
    const dbCo = new DatabaseSync(":memory:");
    const storeCo = new LedgerStore(wrapNodeSqliteAdapter(dbCo), { nowFn: () => t });
    await storeCo.ensureSchema(SCHEMA_SQL);

    const hOwner = engineAccountHash("co-main-owner@example.com");
    const hAlt = engineAccountHash("co-alt-owner@example.com");
    const hMem = engineAccountHash("co-regular-mem@example.com");
    const dash0 = await storeCo.getAdminDashboard(t, "default");
    const owner = dash0.members.find((m) => m.role === "owner");
    await storeCo.updateMember(owner.id, { boundAccountHash: hOwner, boundAccountLockedByAdmin: true }, "default");

    await storeCo.updateSettings(
      {
        ledger_mode: "prepaid",
        gemini_fen_per_weekly_pct: 100,
        third_party_pricing_mode: "linked_gemini",
        third_party_linked_sub_fen_per_pct: 60,
        third_party_linked_over_fen_per_pct: 120,
        restrict_3p_for_members: true,
        member_weekly_cap_pct: 30,
        apply_cap_to_owner: true,
      },
      "default"
    );

    const coOwner = await storeCo.createMember({
      groupId: "default",
      name: "组长小号",
      role: "co_owner",
      boundAccountHash: hAlt,
      boundAccountLockedByAdmin: true,
      joinStage: "active",
    });
    assert.equal(coOwner.role, "co_owner");
    assert.equal(coOwner.join_stage, "active");

    const mem = await storeCo.createMember({
      groupId: "default",
      name: "普通组员",
      role: "member",
      initialBalanceFen: 5000,
      lowBalanceFen: 500,
      boundAccountHash: hMem,
      boundAccountLockedByAdmin: true,
      joinStage: "active",
    });

    // 规则版本递增后，主组长与组长小号必须同步免确认，普通成员则需确认
    const sAfter = await storeCo.updateSettings({ usage_rule_note: "每周合理分配" }, "default");
    const coSelf0 = await storeCo.getMemberSelfView(coOwner.id, t);
    const memSelf0 = await storeCo.getMemberSelfView(mem.id, t);
    assert.equal(coSelf0.needsRuleConfirm, false, "组长小号规则版本应自动同步免确认");
    assert.equal(coSelf0.acceptedRuleVersion, sAfter.rule_version);
    assert.equal(memSelf0.needsRuleConfirm, true);
    await storeCo.confirmMemberRules(mem.member_token, sAfter.rule_version);

    const resetIso = new Date(t + 5 * 86400_000).toISOString();
    // 建锚基线
    await storeCo.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.10.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 100.0, resetAt: resetIso, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 100.0, resetAt: resetIso, capturedAtMs: t },
      ],
    });

    // 组长小号使用 Gemini + Claude 3P，普通组员使用 Claude 3P（触发误用 3P 告警）
    t += 60_000;
    await storeCo.ingestHeartbeat(coOwner.member_token, {
      clientVersion: "1.10.0",
      accountHash: hAlt,
      accountTier: "ultra",
      usageEvents: [
        { id: "co_gem_1", modelName: "gemini-2.5-pro", uncachedInputTokens: 1_500_000, outputTokens: 1_500_000, timestampMs: t },
        { id: "co_3p_1", modelName: "claude-sonnet-4-5", uncachedInputTokens: 1_000_000, outputTokens: 1_000_000, timestampMs: t },
      ],
    });
    await storeCo.ingestHeartbeat(mem.member_token, {
      clientVersion: "1.10.0",
      accountHash: hMem,
      accountTier: "ultra",
      usageEvents: [
        { id: "mem_3p_1", modelName: "claude-sonnet-4-5", uncachedInputTokens: 1_000_000, outputTokens: 1_000_000, timestampMs: t },
      ],
    });

    // 主组长同时产生 Gemini 消耗并上报掉量：主组长 18% + 组长小号 15% = 合计 33% (>= 30% 上限)
    t += 60_000;
    await storeCo.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.10.0",
      accountHash: hOwner,
      accountTier: "ultra",
      usageEvents: [
        { id: "ow_gem_1", modelName: "gemini-2.5-pro", uncachedInputTokens: 1_800_000, outputTokens: 1_800_000, timestampMs: t },
      ],
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 67.0, resetAt: resetIso, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 90.0, resetAt: resetIso, capturedAtMs: t },
      ],
    });

    const dash1 = await storeCo.getAdminDashboard(t, "default");
    const ownerView = dash1.members.find((m) => m.id === owner.id);
    const coView = dash1.members.find((m) => m.id === coOwner.id);
    const memView = dash1.members.find((m) => m.id === mem.id);

    // 1) co_owner 计费豁免 + 3P 禁令豁免
    assert.equal(coView.balanceFen, 0, "组长小号绝不可扣减余额");
    assert.equal(coView.week.geminiChargeFen, 0);
    assert.equal(coView.week.thirdPartyChargeFen, 0);
    assert.equal(coView.isLowBalance, false);
    assert.equal(coView.poolViolated, false, "组长小号必须豁免普通成员禁用 3P 限制");
    assert.equal(memView.poolViolated, true, "普通成员使用 3P 仍必须触发违规标记");
    assert.ok(memView.balanceFen < 5000, "普通成员 3P 消耗必须正常扣费");

    // 2) 开启 apply_cap_to_owner 时，主组长与小号独立显示各自占比，但合并计算上限达到 33% >= 30%
    assert.ok(ownerView.week.geminiPct > 17 && ownerView.week.geminiPct < 19, `主组长各自占比应约 18%，实得 ${ownerView.week.geminiPct}`);
    assert.ok(coView.week.geminiPct > 14 && coView.week.geminiPct < 16, `组长小号各自占比应约 15%，实得 ${coView.week.geminiPct}`);
    assert.equal(ownerView.capReached, true, "合并达标后主组长应标 capReached=true");
    assert.equal(coView.capReached, true, "合并达标后组长小号应标 capReached=true");
    const capAlerts = dash1.alerts.filter((a) => a.kind === "member_cap_reached");
    assert.equal(capAlerts.length, 1, "主小号合并超上限仅应产生 1 条去重告警");
    assert.ok(capAlerts[0].title.includes("合计"), "合并告警标题应明确提示主号+小号合计");

    // 关闭 apply_cap_to_owner 后，主组长与小号均豁免上限
    await storeCo.updateSettings({ apply_cap_to_owner: false }, "default");
    const dashNoOwnerCap = await storeCo.getAdminDashboard(t, "default");
    assert.equal(dashNoOwnerCap.members.find((m) => m.id === coOwner.id).capReached, false);
    assert.equal(dashNoOwnerCap.members.find((m) => m.id === owner.id).capReached, false);

    // 3) co_owner 继承 ownerAlerts、inspectableMembers（不含 owner/co_owner 自己）、owner-inspect 与 Worker ack-alert
    const coSelf1 = await storeCo.getMemberSelfView(coOwner.id, t);
    assert.ok(Array.isArray(coSelf1.ownerAlerts) && coSelf1.ownerAlerts.length >= 1, "组长小号必须收到组长告警流");
    assert.ok(Array.isArray(coSelf1.inspectableMembers), "组长小号必须具备组员预览清单");
    assert.equal(
      coSelf1.inspectableMembers.some((x) => x.id === owner.id || x.id === coOwner.id),
      false,
      "可预览清单不得包含主组长或组长小号自己"
    );
    assert.equal(coSelf1.inspectableMembers.some((x) => x.id === mem.id), true);

    const coInsp = await storeCo.getOwnerInspectedMemberView(coOwner.member_token, mem.id, t);
    assert.equal(coInsp.ok, true);
    assert.equal(coInsp.member.id, mem.id);

    const envCo = { DB: createMockD1FromSqlite(dbCo), ADMIN_SECRET: "sec-co-test" };
    const targetAlertId = coSelf1.ownerAlerts[0].id;
    const ackResp = await workerHandler.fetch(
      new Request("https://ledger.example/api/member/ack-alert", {
        method: "POST",
        headers: { "X-Member-Token": coOwner.member_token, "Content-Type": "application/json" },
        body: JSON.stringify({ alertId: targetAlertId }),
      }),
      envCo
    );
    assert.equal(ackResp.status, 200);
    const ackJson = await ackResp.json();
    assert.equal(ackJson.ok, true);
    assert.ok(ackJson.member && ackJson.member.id === coOwner.id, "Worker /api/member/ack-alert 必须返回最新 member 对象");
    assert.equal(
      ackJson.member.ownerAlerts.some((a) => a.id === targetAlertId),
      false,
      "已读告警必须立即从返回的 member.ownerAlerts 中移除"
    );

    // 4) 主组长防误操作护栏 vs 组长小号可自由降级、暂停、升级与移除
    await assert.rejects(() => storeCo.updateMember(owner.id, { role: "member" }, "default"), /主组长账号不能降级/);
    await assert.rejects(() => storeCo.updateMember(owner.id, { status: "paused" }, "default"), /主组长账号不能暂停/);

    const demoted = await storeCo.updateMember(coOwner.id, { role: "member" }, "default");
    assert.equal(demoted.role, "member");
    await assert.rejects(
      () => storeCo.getOwnerInspectedMemberView(coOwner.member_token, mem.id, t),
      (err) => err instanceof HttpError && err.status === 403,
      "降级为普通成员后必须立即失去预览组员权限"
    );

    const promotedBack = await storeCo.updateMember(coOwner.id, { role: "co_owner" }, "default");
    assert.equal(promotedBack.role, "co_owner");
    const pausedCo = await storeCo.updateMember(coOwner.id, { status: "paused" }, "default");
    assert.equal(pausedCo.status, "paused");
    const delCo = await storeCo.deleteMember(coOwner.id, "default");
    assert.equal(delCo.ok, true);
    assert.equal(delCo.archived, true, "已有分摊记录的组长小号移除时必须软归档保留历史");
  });

  // 66 (v1.10.0 #2). 付费组 Free 降档防污染（paused_tier_degraded）+ 组长小号 0 延迟接管 + 历史 Free 污染水位自动解毒自愈
  await test("tier-degraded:paid-group-free-anti-poisoning-co-owner-takeover-and-legacy-self-heal", async () => {
    let t = Date.parse("2026-12-06T09:00:00Z");
    const dbTd = new DatabaseSync(":memory:");
    const storeTd = new LedgerStore(wrapNodeSqliteAdapter(dbTd), { nowFn: () => t });
    await storeTd.ensureSchema(SCHEMA_SQL);

    const hOwner = engineAccountHash("td-main@example.com");
    const hAlt = engineAccountHash("td-alt@example.com");
    const owner = (await storeTd.getAdminDashboard(t, "default")).members.find((m) => m.role === "owner");
    await storeTd.updateMember(owner.id, { boundAccountHash: hOwner, boundAccountLockedByAdmin: true }, "default");
    const coOwner = await storeTd.createMember({
      groupId: "default",
      name: "备用小号",
      role: "co_owner",
      boundAccountHash: hAlt,
      boundAccountLockedByAdmin: true,
    });

    const paidResetIso = new Date(t + 4 * 86400_000).toISOString();
    const freePoisonResetIso = new Date(t + 7 * 86400_000).toISOString();

    // 1) 主组长正常 Ultra 建锚基线（80%）
    await storeTd.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.10.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 80.0, resetAt: paidResetIso, capturedAtMs: t },
        { poolKey: "3p", windowKey: "weekly", remainingPct: 90.0, resetAt: paidResetIso, capturedAtMs: t },
      ],
    });

    // 2) 主组长遭遇送中，档位降为 free，报出 0% / T+7d + 个人对话事件 -> 必须彻底拦截且不降级 effectivePlanTier
    t += 60_000;
    const degRes = await storeTd.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.10.0",
      accountHash: hOwner,
      accountTier: "free",
      usageEvents: [{ id: "free_ev_1", modelName: "gemini-2.5-pro", outputTokens: 50000, timestampMs: t }],
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 0.0, resetAt: freePoisonResetIso, capturedAtMs: t },
      ],
    });
    assert.equal(degRes.tierDegraded, true, "付费组收到 free 心跳必须返回 tierDegraded=true");
    assert.equal(degRes.expectedPlanTier, "ultra");
    assert.equal(degRes.acceptedEvents, 0, "Free 降档期间绝不可采纳个人对话消耗");
    assert.equal(degRes.acceptedQuotaSnapshots, 0, "Free 降档期间绝不可采纳个人 Free 配额水位");
    assert.equal(degRes.member.accountLock.collectionStatus, "paused_tier_degraded");
    assert.equal(degRes.member.accountLock.accountTier, "free");
    assert.equal(degRes.member.pricing.effectivePlanTier, "ultra", "组长送中降为 Free 绝不可拖垮付费组的 effectivePlanTier");
    assert.equal(degRes.member.pools.gemini.weekly.remainingPct, 80.0, "全组水位必须完好保持 80% 不被 0% 覆盖");

    const dashDeg = await storeTd.getAdminDashboard(t, "default");
    assert.equal(dashDeg.alerts.some((a) => a.kind === "tier_degraded"), true, "首次从付费降档为 Free 必须产生 tier_degraded 提醒");
    assert.equal(dashDeg.quotaSource.state, "owner_paused");
    assert.equal(dashDeg.quotaSource.ownerCollectionStatus, "paused_tier_degraded");

    // 3) 仅过 10 秒，组长小号（ultra）上报 76% -> 0 延迟接管权威水位！
    t += 10_000;
    const altRes = await storeTd.ingestHeartbeat(coOwner.member_token, {
      clientVersion: "1.10.0",
      accountHash: hAlt,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 76.0, resetAt: paidResetIso, capturedAtMs: t },
      ],
    });
    assert.equal(altRes.acceptedQuotaSnapshots, 1, "主号降档暂停时组长小号必须 0 延迟接管水位");
    assert.equal(altRes.member.pools.gemini.weekly.remainingPct, 76.0);
    assert.equal(altRes.member.quotaSource.state, "owner_active");
    assert.equal(altRes.member.quotaSource.reporterRole, "co_owner");

    // 4) 模拟 v1.9.0 历史生产故障现场（无 confirmedTier 字段，主组长 free 把 pool_snapshots 污染为 0% / T+7d，把 confirmedResetFloorMs 顶到 T+7d）
    t += 60_000;
    await storeTd.db.run(
      `INSERT INTO pool_snapshots (group_id, pool_key, window_key, remaining_pct, reset_at, reporter_member_id, captured_at_ms, account_hash)
       VALUES ('default', 'gemini', 'weekly', 0, ?, ?, ?, ?)`,
      [freePoisonResetIso, owner.id, t, hOwner]
    );
    await storeTd.saveCycleWatermarks(
      {
        gemini: {
          weekBucket: "2026-12-13",
          resetAt: freePoisonResetIso,
          resetAtMs: Date.parse(freePoisonResetIso),
          confirmedResetFloorMs: Date.parse(freePoisonResetIso),
          confirmedOwnerHash: hOwner,
          minRemainingPct: 0,
          updatedAtMs: t,
          pendingReset: null,
        },
      },
      "default",
      new Date(t).toISOString()
    );
    await storeTd.db.run("UPDATE members SET account_tier = 'free' WHERE id = ?", [owner.id]);

    // 4a) 主组长恢复为 Ultra 后，上报真实家庭组水位 62% / T+4d（早于被污染的 T+7d）-> 自动解毒重锚，零误扣、零虚假重置告警！
    t += 60_000;
    const healByOwner = await storeTd.ingestHeartbeat(owner.memberToken, {
      clientVersion: "1.10.0",
      accountHash: hOwner,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 62.0, resetAt: paidResetIso, capturedAtMs: t },
      ],
    });
    assert.equal(healByOwner.acceptedQuotaSnapshots, 1, "主组长恢复付费档后必须突破旧 Free 污染的 confirmedResetFloorMs");
    assert.equal(healByOwner.ignoredStaleSnapshots, 0);
    assert.equal(healByOwner.member.pools.gemini.weekly.remainingPct, 62.0);
    assert.equal(healByOwner.member.pools.gemini.weekly.resetAt, paidResetIso);
    const resetAlertsAfterHeal = (await storeTd.getAdminDashboard(t, "default")).alerts.filter((a) => a.kind === "quota_reset");
    assert.equal(resetAlertsAfterHeal.length, 0, "Free 解毒重锚绝不可触发虚假 quota_reset 告警");

    // 4b) 再次模拟主组长仍为 free 污染态，由健康组长小号（ultra）上报 58% / T+4d -> 同样自动解毒！
    t += 60_000;
    await storeTd.db.run(
      `INSERT INTO pool_snapshots (group_id, pool_key, window_key, remaining_pct, reset_at, reporter_member_id, captured_at_ms, account_hash)
       VALUES ('default', 'gemini', 'weekly', 0, ?, ?, ?, ?)`,
      [freePoisonResetIso, owner.id, t, hOwner]
    );
    await storeTd.saveCycleWatermarks(
      {
        gemini: {
          weekBucket: "2026-12-13",
          resetAt: freePoisonResetIso,
          resetAtMs: Date.parse(freePoisonResetIso),
          confirmedResetFloorMs: Date.parse(freePoisonResetIso),
          confirmedOwnerHash: hOwner,
          confirmedTier: "free",
          minRemainingPct: 0,
          updatedAtMs: t,
          pendingReset: null,
        },
      },
      "default",
      new Date(t).toISOString()
    );
    await storeTd.db.run("UPDATE members SET account_tier = 'free', collection_status = 'paused_tier_degraded' WHERE id = ?", [owner.id]);

    t += 60_000;
    const healByAlt = await storeTd.ingestHeartbeat(coOwner.member_token, {
      clientVersion: "1.10.0",
      accountHash: hAlt,
      accountTier: "ultra",
      quotaSnapshots: [
        { poolKey: "gemini", windowKey: "weekly", remainingPct: 58.0, resetAt: paidResetIso, capturedAtMs: t },
      ],
    });
    assert.equal(healByAlt.acceptedQuotaSnapshots, 1, "组长小号上报正常付费池时同样必须自动解毒历史 Free 污染水位");
    assert.equal(healByAlt.member.pools.gemini.weekly.remainingPct, 58.0);
    assert.equal(healByAlt.member.pools.gemini.weekly.resetAt, paidResetIso);
  });

  // 67 (v1.10.0 #3). 同组独立账号锁重复指纹拦截（per_member_lock 拒撞号，shared_owner_account 允许共享）
  await test("account-lock:intra-group-duplicate-hash-rejected-in-per-member-lock-allowed-in-shared", async () => {
    const t = Date.parse("2026-12-06T12:00:00Z");
    const dbDup = new DatabaseSync(":memory:");
    const storeDup = new LedgerStore(wrapNodeSqliteAdapter(dbDup), { nowFn: () => t });
    await storeDup.ensureSchema(SCHEMA_SQL);

    const hMain = engineAccountHash("same-group-main@example.com");
    const hOther = engineAccountHash("same-group-other@example.com");
    const owner = (await storeDup.getAdminDashboard(t, "default")).members.find((m) => m.role === "owner");
    await storeDup.updateMember(owner.id, { boundAccountHash: hMain, boundAccountLockedByAdmin: true }, "default");

    // 独立账号锁模式下：新建成员/组长小号撞主组长指纹 -> 409
    await assert.rejects(
      () => storeDup.createMember({ groupId: "default", name: "错绑小号", role: "co_owner", boundAccountHash: hMain }),
      (err) => err instanceof HttpError && err.status === 409 && /同一家庭组内两位成员/.test(err.message)
    );

    const alt = await storeDup.createMember({ groupId: "default", name: "待绑小号", role: "co_owner" });
    // 修改成员账号锁撞同组主组长指纹 -> 409
    await assert.rejects(
      () => storeDup.updateMember(alt.id, { boundAccountHash: hMain, boundAccountLockedByAdmin: true }, "default"),
      (err) => err instanceof HttpError && err.status === 409
    );

    // 心跳首次自动绑定撞同组主组长指纹 -> 拦截上报并返回 same_group 冲突
    const hbConflict = await storeDup.ingestHeartbeat(alt.member_token, {
      clientVersion: "1.10.0",
      accountHash: hMain,
      accountTier: "ultra",
      usageEvents: [{ id: "dup_ev_1", modelName: "gemini-2.5-pro", outputTokens: 2000, timestampMs: t }],
    });
    assert.equal(hbConflict.acceptedEvents, 0, "同组撞指纹心跳必须拦截事件");
    assert.equal(hbConflict.accountConflict?.scope, "same_group");
    assert.equal(hbConflict.accountConflict?.kind, "same_group_initial_bind_conflict");

    // 切换为 shared_owner_account 模式后允许同组共享同一指纹
    await storeDup.updateSettings(
      { account_isolation_mode: "shared_owner_account", shared_account_hash: hMain },
      "default"
    );
    const sharedMember = await storeDup.createMember({
      groupId: "default",
      name: "共享号成员",
      role: "member",
      boundAccountHash: hMain,
    });
    assert.equal(sharedMember.bound_account_hash, hMain, "shared_owner_account 模式下应允许同组共用共享账号指纹");
    assert.notEqual(hOther, hMain);
  });

  // 68 (v1.10.0 #4). Sidecar 采集器：PAUSED_TIER_DEGRADED 本地防污快进 EOF、切入组长小号保留独立标签、同组多档案 otherGroupAlerts 去重与过渡标志清除
  await test("collector:tier-degraded-guard-eof-same-group-alert-dedup-and-transition-flag-clear", async () => {
    let t = Date.parse("2026-12-06T14:00:00Z");
    const dbCol = new DatabaseSync(":memory:");
    const storeCol = new LedgerStore(wrapNodeSqliteAdapter(dbCol), { nowFn: () => t });
    await storeCol.ensureSchema(SCHEMA_SQL);

    const hMain = collectorAccountHash("col-v110-main@example.com");
    const hAlt = collectorAccountHash("col-v110-alt@example.com");
    const owner = (await storeCol.getAdminDashboard(t, "default")).members.find((m) => m.role === "owner");
    await storeCol.updateMember(owner.id, { boundAccountHash: hMain, boundAccountLockedByAdmin: true }, "default");
    const coOwner = await storeCol.createMember({
      groupId: "default",
      name: "备用小号",
      role: "co_owner",
      boundAccountHash: hAlt,
      boundAccountLockedByAdmin: true,
    });

    const srv = http.createServer(async (req, res) => {
      const tok = String(req.headers["x-member-token"] || "").trim();
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") : {};
      try {
        if (req.url === "/api/member/heartbeat" && req.method === "POST") {
          const out = await storeCol.ingestHeartbeat(tok, body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(out));
          return;
        }
        if (req.url === "/api/member/me" && req.method === "GET") {
          const row = await storeCol.db.first("SELECT id FROM members WHERE member_token = ?", [tok]);
          const member = await storeCol.getMemberSelfView(row.id, t);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, member }));
          return;
        }
        res.writeHead(404);
        res.end("{}");
      } catch (err) {
        res.writeHead(err?.status || 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));

    try {
      const port = srv.address().port;
      const colDir = path.join(tmpDir, "col-v110-guard");
      const logRoot = path.join(colDir, "brain");
      const convDir = path.join(logRoot, "conv-v110", ".system_generated", "logs");
      fs.mkdirSync(convDir, { recursive: true });
      const logFile = path.join(convDir, "transcript.jsonl");
      fs.writeFileSync(logFile, "", "utf8");

      let mockHash = hMain;
      let mockMasked = "col***@example.com";
      let mockTier = "ultra";
      const resetIso = new Date(t + 5 * 86400_000).toISOString();

      const col = new MemberLedgerCollector({
        configPath: path.join(colDir, "config.json"),
        defaultConfigPath: path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "config.default.json"),
        statePath: path.join(colDir, "state.json"),
        transcriptRoots: [logRoot],
        nowFn: () => t,
        fetchUserStatusImpl: async () => ({
          ok: true,
          loggedIn: true,
          accountHash: mockHash,
          accountMasked: mockMasked,
          accountTier: mockTier,
          modelAliasMap: {},
        }),
        fetchQuotaSnapshotsImpl: async () => ({
          ok: true,
          snapshots: [{ poolKey: "gemini", windowKey: "weekly", remainingPct: 88.0, resetAt: resetIso, capturedAtMs: t }],
          hasSeparateArgonPool: false,
        }),
      });

      const pMain = col.addOrUpdateProfile(
        {
          inviteCode: buildInviteCode({ serverUrl: `http://127.0.0.1:${port}`, memberToken: owner.memberToken, targetAccountHash: hMain }),
          label: "默认家庭组",
        },
        { selectNew: true }
      );
      const pAlt = col.addOrUpdateProfile(
        {
          inviteCode: buildInviteCode({ serverUrl: `http://127.0.0.1:${port}`, memberToken: coOwner.member_token, targetAccountHash: hAlt }),
          label: "默认家庭组 · 备用小号",
        },
        { selectNew: false }
      );

      // 1) 主号正常 Ultra 同步一次，拿到 paid effectivePlanTier
      const s1 = await col.syncOnce();
      assert.equal(s1.ok, true);
      assert.equal(s1.state.accountGuard.collectionState, "ACTIVE_MATCH");

      // 2) 主号降为 Free（送中）并在本地产生一条个人 Free 对话 -> 本地守卫直接切入 PAUSED_TIER_DEGRADED、快进 EOF 绝不入队
      t += 20_000;
      mockTier = "free";
      fs.appendFileSync(
        logFile,
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          status: "DONE",
          created_at: new Date(t).toISOString(),
          model: "gemini-2.5-pro",
          usage: { input_tokens: 1000, output_tokens: 500 },
        }) + "\n",
        "utf8"
      );
      const gDeg = await col.tickAccountGuard();
      assert.equal(gDeg.state, "PAUSED_TIER_DEGRADED", "付费组账号降档为 Free 必须立即切入 PAUSED_TIER_DEGRADED");
      assert.equal(col.state.pendingEvents.length, 0, "Free 降档期间本地日志绝不可进入待传队列");

      // 同步状态心跳后，needsTransitionHeartbeat 必须清零，且服务端产生 tier_degraded 告警
      const sDeg = await col.syncOnce();
      assert.equal(sDeg.ok, true);
      assert.equal(col.state.profileStates[pMain.profileId].needsTransitionHeartbeat, false, "心跳成功后必须清除 needsTransitionHeartbeat");
      assert.equal(sDeg.state.accountGuard.collectionState, "PAUSED_TIER_DEGRADED");

      // 3) 切换登录为同组的组长小号（ultra）-> 自动聚焦 pAlt，保留「· 备用小号」独立标签，且同组不产生自指 otherGroupAlerts！
      t += 30_000;
      mockHash = hAlt;
      mockMasked = "alt***@example.com";
      mockTier = "ultra";
      const sAlt = await col.syncOnce();
      assert.equal(sAlt.ok, true);
      assert.equal(sAlt.state.multiGroup.activeCollectProfileId, pAlt.profileId);
      assert.equal(sAlt.state.multiGroup.viewedProfileId, pAlt.profileId);
      assert.equal(sAlt.state.accountGuard.collectionState, "ACTIVE_MATCH");
      const altSummary = sAlt.state.multiGroup.profiles.find((x) => x.profileId === pAlt.profileId);
      assert.ok(altSummary.label.includes("备用小号"), `组长小号档案标签必须保留小号区分，实得: ${altSummary.label}`);
      assert.equal(
        sAlt.state.multiGroup.otherGroupAlerts.length,
        0,
        "同家庭组的主号与小号档案绝不得互相弹出跨组未读提醒横幅"
      );
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  // 69 (v1.10.0 #5). 本地控制台多组长（主号 + 组长小号）创建/升降级/删除自动联动本机插件 + release-assets 域名白名单校验
  await test("console:multi-owner-co-owner-auto-sync-promote-demote-delete-and-health-audit", async () => {
    const appJsSrc = fs.readFileSync(path.join(PROJECT_ROOT, "local-console", "public", "app.js"), "utf8");
    assert.ok(
      appJsSrc.includes("release-assets.githubusercontent.com"),
      "local-console app.js 的 sanitizeGithubUpdateUrl 必须放行 release-assets.githubusercontent.com"
    );

    const consoleDataDir = path.join(tmpDir, "co-sync-console-data");
    const fakePluginDir = path.join(tmpDir, "co-sync-host-plugin");
    const fakeCfgPath = path.join(fakePluginDir, "sidecars", "ledger", "config.json");
    fs.mkdirSync(path.dirname(fakeCfgPath), { recursive: true });
    fs.mkdirSync(consoleDataDir, { recursive: true });

    const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "local-console", "server.mjs")], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        FAMILY_LEDGER_PORT: "0",
        FAMILY_LEDGER_DATA_DIR: consoleDataDir,
        FAMILY_LEDGER_HOST_PLUGIN_DIR: fakePluginDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const port = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("co-owner console 启动超时"));
      }, 12000);
      child.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        for (const line of buf.split(/\r?\n/)) {
          if (line.trim().startsWith("{")) {
            try {
              const obj = JSON.parse(line.trim());
              if (obj.port) {
                clearTimeout(timer);
                resolve(obj.port);
              }
            } catch {}
          }
        }
      });
    });

    try {
      const base = `http://127.0.0.1:${port}`;
      const idxHtml = await (await fetch(`${base}/`)).text();
      const tok = /meta name="console-token" content="([^"]+)"/.exec(idxHtml)?.[1];
      assert.ok(tok);
      const reqApi = async (p, method = "GET", body = null) => {
        const resp = await fetch(`${base}${p}`, {
          method,
          headers: { "X-Console-Token": tok, "Content-Type": "application/json", Origin: base },
          ...(body !== null ? { body: JSON.stringify(body) } : {}),
        });
        return { status: resp.status, data: await resp.json() };
      };

      // 先安装主组长到假插件目录
      const initRes = await reqApi("/api/install-owner-local", "POST", {});
      assert.equal(initRes.status, 200);

      // 1) 新建组长小号 -> 自动同步写入本机插件 config.json（共 2 条档案，且带小号区分标签）
      const hAlt = engineAccountHash("console-co-alt@example.com");
      const addCo = await reqApi("/api/admin/members?groupId=default", "POST", {
        name: "我的小号",
        role: "co_owner",
        joinStage: "active",
        boundAccountHash: hAlt,
        boundAccountLockedByAdmin: true,
      });
      assert.equal(addCo.status, 200);
      assert.equal(addCo.data.hostPluginSynced, true, "新增组长小号必须自动同步到本机插件");
      const coId = addCo.data.member.id;
      const coTok = addCo.data.member.member_token || addCo.data.member.memberToken;

      const cfg1 = JSON.parse(fs.readFileSync(fakeCfgPath, "utf8"));
      assert.equal(cfg1.profiles.length, 2, "本机插件应同时包含主组长与组长小号两个档案");
      const localCo = cfg1.profiles.find((p) => p.memberToken === coTok);
      assert.ok(localCo, "组长小号凭证必须写入 config.json");
      assert.ok(localCo.label.includes("我的小号"), "组长小号标签应含成员名以区分主号");
      assert.equal(localCo.targetAccountHash, hAlt);

      const health1 = (await reqApi("/api/admin/groups")).data.hostPluginHealth;
      assert.equal(health1.needsSync, false);

      // 2) 降级为普通成员 -> 自动从本机插件移除该档案
      const demoteRes = await reqApi(`/api/admin/members/${encodeURIComponent(coId)}?groupId=default`, "PATCH", {
        role: "member",
      });
      assert.equal(demoteRes.status, 200);
      assert.equal(demoteRes.data.hostPluginSynced, true);
      const cfg2 = JSON.parse(fs.readFileSync(fakeCfgPath, "utf8"));
      assert.equal(cfg2.profiles.some((p) => p.memberToken === coTok), false, "降级为普通成员后应自动移出本机插件");

      // 3) 重新提升为组长小号 -> 自动写回本机插件
      const promoteRes = await reqApi(`/api/admin/members/${encodeURIComponent(coId)}?groupId=default`, "PATCH", {
        role: "co_owner",
      });
      assert.equal(promoteRes.status, 200);
      assert.equal(promoteRes.data.hostPluginSynced, true);
      const cfg3 = JSON.parse(fs.readFileSync(fakeCfgPath, "utf8"));
      assert.equal(cfg3.profiles.some((p) => p.memberToken === coTok), true, "提升为组长小号后应自动同步写入本机插件");

      // 4) 移除组长小号 -> 自动从本机插件清理
      const delRes = await reqApi(`/api/admin/members/${encodeURIComponent(coId)}?groupId=default`, "DELETE");
      assert.equal(delRes.status, 200);
      assert.equal(delRes.data.hostPluginSynced, true);
      const cfg4 = JSON.parse(fs.readFileSync(fakeCfgPath, "utf8"));
      assert.equal(cfg4.profiles.some((p) => p.memberToken === coTok), false, "移除组长小号后应自动清理本机插件");
    } finally {
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.killed) return resolve();
        child.once("exit", resolve);
        child.kill();
        setTimeout(resolve, 1500);
      });
    }
  });

  // 70 (v1.10.0 #6). Antigravity v2.43+ 实测兼容：美式单 L CANCELED 补采、Gemini Helium 0.7x 倍率、Plus/Starter 降档识别与周限耗尽 5h 防误导
  await test("compat:v243-canceled-helium-plus-tier-and-stale-5h-ui-guard", async () => {
    const aliasMap = {
      model_placeholder_m559: "Gemini Helium (XHigh)",
      model_placeholder_m427: "Gemini Carbon (High)",
    };

    // 1) Antigravity 原生单 L "CANCELED" 与旧双 L "CANCELLED" 均须被精确采集，且正确解析占位符别名
    const canceledLine = JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "CANCELED",
      step_index: 49,
      model: "MODEL_PLACEHOLDER_M559",
      input_tokens: 9598,
      cache_read_tokens: 117978,
      output_tokens: 12511,
      created_at: "2026-12-26T07:51:55Z",
      thinking: "secret-thought-must-not-leak",
    });
    const evCanceled = extractNumericUsageFromLine(canceledLine, "conv-cancel-single-l", {
      modelAliasMap: aliasMap,
    });
    assert.ok(evCanceled, "美式单 L CANCELED 步骤必须被采集，不得静默丢失");
    assert.equal(evCanceled.poolKey, "gemini");
    assert.equal(evCanceled.modelName, "Gemini Helium (XHigh)");
    assert.equal(evCanceled.uncachedInputTokens, 9598);
    assert.equal(evCanceled.outputTokens, 12511);
    assert.equal("thinking" in evCanceled, false);

    const cancelledLine = JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "CANCELLED",
      step_index: 50,
      model: "gemini-helium-high",
      input_tokens: 1200,
      output_tokens: 300,
      created_at: "2026-12-26T07:52:10Z",
    });
    const evCancelled = extractNumericUsageFromLine(cancelledLine, "conv-cancel-double-l");
    assert.ok(evCancelled, "双 L CANCELLED 步骤继续向后兼容");
    assert.equal(evCancelled.poolKey, "gemini");

    // 2) Gemini Helium 池归属与 0.7x 轻载执行倍率（引擎与采集器双端一致）
    for (const m of ["gemini-helium-xhigh", "gemini-helium-high", "Gemini Helium (High)", "helium-xhigh", "helium"]) {
      assert.equal(engineClassifyPool(m), "gemini", `engineClassifyPool(${m}) 必须归属 gemini`);
      assert.equal(collectorClassifyPool(m), "gemini", `collectorClassifyPool(${m}) 必须归属 gemini`);
      assert.equal(getModelMultiplier(m), 0.7, `getModelMultiplier(${m}) 必须为 0.7x`);
    }
    assert.equal(getModelMultiplier("gemini-4-neon-xhigh"), 1.0);
    assert.equal(getModelMultiplier("gemini-4-carbon-high"), 3.0);
    assert.equal(getModelMultiplier("claude-opus-5-5-high"), 2.0);
    assert.equal(getModelMultiplier("claude-sonnet-5-5-high"), 1.2);

    // 3) GetUserStatus 识别 g1-ultra-lite-tier -> ultra、Google AI Plus / Starter -> free
    const httpMod = await import("node:http");
    let mockTierPayload = { id: "g1-plus-tier", name: "Google AI Plus" };
    let mockPlanName = "Plus";
    const mockLs = httpMod.default.createServer((req, res) => {
      if (req.url === "/exa.language_server_pb.LanguageServerService/GetUserStatus") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            userStatus: {
              email: "tier-probe@example.com",
              userTier: mockTierPayload,
              planStatus: { planInfo: { planName: mockPlanName, teamsTier: "TEAMS_TIER_FREE" } },
              cascadeModelConfigData: {
                clientModelConfigs: [
                  { label: "Gemini Helium (XHigh)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M559" } },
                ],
              },
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockLs.listen(0, "127.0.0.1", r));
    try {
      const envProbe = {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockLs.address().port}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_v243_test",
      };
      const rPlus = await fetchLocalUserStatus(envProbe);
      assert.equal(rPlus.ok, true);
      assert.equal(rPlus.accountTier, "free", "Google AI Plus 必须映射为非 Pro/Ultra 的 free 降档保护级别");
      assert.equal(rPlus.modelAliasMap.model_placeholder_m559, "Gemini Helium (XHigh)");

      mockTierPayload = { id: "antigravity-starter", name: "Antigravity Starter Quota" };
      mockPlanName = "Starter";
      const rStarter = await fetchLocalUserStatus(envProbe);
      assert.equal(rStarter.accountTier, "free", "Antigravity Starter Quota 必须映射为 free");

      mockTierPayload = { id: "g1-ultra-lite-tier", name: "Google AI Ultra" };
      mockPlanName = "Pro";
      const rUltraLite = await fetchLocalUserStatus(envProbe);
      assert.equal(rUltraLite.accountTier, "ultra", "g1-ultra-lite-tier 必须正确识别为 ultra");
    } finally {
      await new Promise((r) => mockLs.close(r));
    }

    // 4) 官方周池耗尽（remainingFraction: 0）且 5h 桶 disabled: true 时不写入假 100% 且前后端均具备防过期展示逻辑
    const parsedQuota = parseQuotaSummaryResponse(
      {
        response: {
          groups: [
            {
              displayName: "Claude and GPT models",
              buckets: [
                { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0, resetTime: "2027-01-01T18:53:13Z" },
                { bucketId: "3p-5h", window: "5h", remainingFraction: 1, disabled: true },
              ],
            },
          ],
        },
      },
      Date.parse("2026-12-31T07:45:00Z")
    );
    assert.equal(parsedQuota.snapshots.length, 1, "disabled: true 的 5h 桶绝不得伪造 100% 入库");
    assert.equal(parsedQuota.snapshots[0].poolKey, "3p");
    assert.equal(parsedQuota.snapshots[0].windowKey, "weekly");
    assert.equal(parsedQuota.snapshots[0].remainingPct, 0);

    const panelSrc = fs.readFileSync(path.join(PROJECT_ROOT, "member-plugin", "sidecars", "ledger", "panel.html"), "utf8");
    const appSrc = fs.readFileSync(path.join(PROJECT_ROOT, "local-console", "public", "app.js"), "utf8");
    assert.ok(panelSrc.includes("function fmt5hPctText(") && panelSrc.includes("周限已满"), "侧边栏必须包含周限已满 5h 兜底逻辑");
    assert.ok(appSrc.includes("function fmt5hPct(") && appSrc.includes("周限已满"), "本地管理台必须包含周限已满 5h 兜底逻辑");
  });

  console.log(`\nALL E2E TESTS PASSED (${passed}/${passed})`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
