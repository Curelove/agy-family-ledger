import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MemberLedgerCollector, parseInviteCode, buildInviteCode, evaluateRuleMismatch, formatAgreedRuleSummary }
  from "../member-plugin/sidecars/ledger/collector.mjs";

test("临时价约定与云端逐项核对，周期结束恢复原价，旧码兼容", () => {
  const plan = {lowerPct:10, upperPct:20, lowFen:800, midFen:1200, highFen:2100};
  const options = {serverUrl:"https://ledger.example.com", memberToken:"agf_test_only", ledgerMode:"prepaid",
    restrict3pForMembers:true, thirdPartyPricingMode:"linked_gemini"};
  const base = buildInviteCode(options);
  const old = parseInviteCode(base).agreedRules;
  const code = buildInviteCode({...options, temporaryPricing:plan});
  assert.ok(!parseInviteCode(code.replace("800,1200","10000,1200")).ok);
  const {agreedRules} = parseInviteCode(code);
  const view = {role:"member",pricing:old,temporaryPricing:{...plan,status:"active"}};
  assert.deepEqual(agreedRules.temporaryPricing,plan);
  assert.equal(evaluateRuleMismatch(agreedRules,view).mismatch,false);
  assert.equal(evaluateRuleMismatch(old,view).mismatch,true);
  view.temporaryPricing.midFen = 1201;
  assert.equal(evaluateRuleMismatch(agreedRules,view).mismatch,true);
  const text = formatAgreedRuleSummary(agreedRules);
  assert.match(text,/含两端/);
  assert.doesNotMatch(text,/联动|补贴/);
  view.temporaryPricing.status = "expired";
  assert.equal(evaluateRuleMismatch(agreedRules,view).mismatch,false);
  assert.equal(evaluateRuleMismatch(old,view).mismatch,false);
});

test("成员插件只允许活跃本人访问订单，切换档案、未开通和暂停时阻止下单", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"ledger-sidecar-test-"));
  const orders = [];
  const accountHash = "b".repeat(20);
  const member = {role:"member", groupId:"default", status:"active", joinStage:"active", name:"测试",
    accountLock:{boundAccountHash:accountHash},pricing:{ledgerMode:"prepaid",ruleVersion:1,geminiFenPerWeeklyPct:80,thirdPartyFenPerWeeklyPct:150}};
  const server = http.createServer(async(req,res)=>{
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("Content-Type","application/json");
    if (req.url === "/api/member/recharge") {
      orders.push({method:req.method, body:body && JSON.parse(body)});
      res.end(JSON.stringify({ok:true,mode:"alipay",groupId:"default",order:null}));
    } else res.end(JSON.stringify({ok:true, member}));
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const collector = new MemberLedgerCollector({
    configPath:path.join(root,"config.json"), defaultConfigPath:path.join(root,"default.json"),
    statePath:path.join(root,"state.json"), transcriptRoots:[root], env:{ANTIGRAVITY_SIDECAR_WEB_PORT:"1"},
    fetchUserStatusImpl:async()=>({ok:true, loggedIn:true, accountHash, accountTier:"ultra"}),
    fetchQuotaSnapshotsImpl:async()=>({ok:true,snapshots:[]}),
  });
  collector.addOrUpdateProfile({serverUrl:"http://127.0.0.1:"+server.address().port,
    memberToken:"test-recharge-only",joinStageHint:"active",boundAccountHash:accountHash});
  await collector.syncOnce();
  const profileId = collector.getPublicState().multiGroup.viewedProfileId;
  assert.ok(profileId);
  await assert.rejects(collector.recharge({profileId,amountFen:800}),/暂不能/);
  member.onlineRecharge=true;
  await collector.syncOnce();
  await assert.rejects(collector.recharge({profileId:"other",amountFen:800}),/暂不能/);
  await collector.recharge({profileId});
  await collector.recharge({profileId,amountFen:800});
  collector.setManualPaused(true);
  await assert.rejects(collector.recharge({profileId,amountFen:800}),/暂不能/);
  assert.deepEqual(orders,[{method:"GET",body:""},{method:"POST",body:{amountFen:800}}]);
});
