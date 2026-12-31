"""在隔离 Chromium 中复验真实侧栏页面，拦截全部请求并使用模拟成员数据。"""
import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PANEL = (ROOT / "member-plugin/sidecars/ledger/panel.html").read_text(encoding="utf8")
OUT = ROOT / "backups" / "member-terms-qa"
ORIGIN = "http://127.0.0.1:48377"
BASE = "https://sample.invalid#agf_testonly_sample&v=4&m=prepaid&g=80&mc=40&ao=0"
LINKED = "&p=150&pm=lg&ps=60&po=150"
TIER = "&tp=10,20,800,1200,2100"
BAN = "普通成员仅限 Gemini 池（禁用 Claude 3P）"
OLD = "按量记账模式（Gemini ¥0.80/1%，Claude 3P 联动分段：≤本人Gemini ¥0.60/1%、超出 ¥1.50/1%）｜约定：" + BAN
FLAT = "按量记账模式（Gemini ¥0.90/1%，Claude 3P ¥1.50/1%）｜约定：" + BAN
PLAN = dict(lowerPct=10, upperPct=20, lowFen=800, midFen=1200, highFen=2100, status="pending")


def run(browser):
    OUT.mkdir(parents=True, exist_ok=True)
    page = browser.new_page(viewport={"width": 390, "height": 844}, reduced_motion="reduce")
    page.set_default_timeout(3000)
    state = dict(configured=False, config=dict(autoCheckUpdates=False), multiGroup=dict(profiles=[]))
    errors = []
    requests = []
    paid = False
    page.on("pageerror", lambda error: errors.append(str(error)))

    def route(request):
        u = urlsplit(request.request.url)
        if u.netloc != urlsplit(ORIGIN).netloc:
            errors.append("Unexpected external request")
            return request.abort()
        if u.path == "/":
            return request.fulfill(body=PANEL, content_type="text/html; charset=utf-8")
        if u.path == "/api/recharge":
            body = request.request.post_data_json
            requests.append(body)
            result = {"ok": True, "mode": "alipay"}
            if paid or "amountFen" in body:
                result["order"] = dict(orderId="sample", code="DEMO", status="credited" if paid else "created",
                    amountFen=1200, expiresAt="2099-12-31T00:00:00Z")
                if not paid:
                    result["qrRows"] = ["01"*10+"0"] * 21
            return request.fulfill(json=result)
        if u.path == "/api/sync-now":
            return request.fulfill(json={"ok":True,"state":state})
        if u.path == "/api/state":
            return request.fulfill(json=state)
        return request.fulfill(json={"ok": True})

    page.route("**/*", route)
    page.goto(ORIGIN)
    loc = page.locator

    def shot(name, selector):
        assert not errors, errors
        for w, h in ((290, 740), (390, 844), (1100, 860), (1440, 940)):
            page.set_viewport_size({"width": w, "height": h})
            page.emulate_media(color_scheme="dark" if w in (290, 1100) else "light")
            assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), (name, w)
            loc(selector).screenshot(path=OUT / f"{name}-{w}.png")
        page.set_viewport_size({"width": 390, "height": 844})

    def bind(code):
        page.fill("#inp-onboard-code", code)
        return loc("#onboard-code-preview").inner_text()

    def no_price(text):
        for unwanted in ("联动分段", "3P ¥", "¥1.50", "¥0.60", "3P ≤", "补贴 "):
            assert unwanted not in text, unwanted

    expect(loc("#onboard-card")).to_be_visible()
    for extra in ("", LINKED, "&p=150", "&pm=weighted_units&gu=80&pu=150"):
        text = bind(BASE + extra + "&r3p=1")
        no_price(text)
        assert "禁用 Claude 3P" in text and "¥0.80" in text
    assert "联动分段" in bind(BASE + LINKED)
    assert "3P ¥1.50" in bind(BASE + "&p=150")
    text = bind(BASE + LINKED + "&r3p=1&ol=1")
    assert "免计费" in text and "¥" not in text and "禁用" not in text
    for bad in ("10,20,800,1200", "10,10,800,1200,2100", "1,2,800,100,100", "1,2,3,4,NaN"):
        assert "临时价信息不完整" in bind(BASE + "&tp=" + bad)
        expect(loc("#btn-bind-onboard")).to_be_disabled()
    text = bind(BASE + LINKED + "&r3p=1&js=pending" + TIER)
    no_price(text)
    assert all(s in text for s in ("待入组", "¥8.00", "¥12.00", "¥21.00", "含两端", "下周期 Gemini"))
    expect(loc("#btn-bind-onboard")).to_be_enabled()
    shot("invite", "#onboard-code-preview")
    print("PASS 旧码、新码、组长豁免、受限、开放、加权、无效临时价与待入组预览")

    pricing = dict(ledgerMode="prepaid", ruleVersion=4, familyName="测试家庭组",
                   geminiFenPerWeeklyPct=80, thirdPartyPricingMode="linked_gemini",
                   thirdPartyLinkedSubFenPerPct=60, thirdPartyLinkedOverFenPerPct=150)
    summary = dict(geminiPct=0, thirdPartyPct=0, linked3p=dict(enabled=True))
    rules = dict(restrict3pForMembers=True, memberWeeklyCapPct=40, applyCapToOwner=False,
                 memberCap=dict(applies=True), hasUsageRules=True)
    view = dict(role="member", name="测试成员", balanceFen=2300, pricing=pricing,
                pools={"gemini": {"weekly": {"remainingPct": 75}}, "3p": {"weekly": {"remainingPct": 82}}},
                weekSummary=summary, usageRules=rules, temporaryPricing=PLAN,
                recentRuleChanges=[dict(rule_version=4, next_summary=OLD, prev_summary=FLAT)])
    state.update(configured=True, memberView=view, ruleMismatch=dict(mismatch=True, agreedSummary=OLD, currentSummary=FLAT))

    def redraw():
        page.evaluate("s=>commitState(s)", state)
        assert not errors, errors

    redraw()
    expect(loc("#p3-pool-group")).to_be_hidden()
    expect(loc("#my-3p-cell")).to_be_hidden()
    expect(loc("#temporary-price")).to_contain_text("等待入组")
    expect(loc("#rule-diff-old")).to_contain_text("¥0.80")
    expect(loc("#rule-diff-new")).to_contain_text("¥0.90")
    no_price(loc("#rule-change-card").inner_text())
    no_price(loc("#tx-list").text_content())
    shot("confirm", "#rule-change-card")
    state.pop("ruleMismatch")
    for used, total in [(0, 0), (9.999, 8), (10, 12), (20, 12), (20.001, 21)]:
        view["temporaryPricing"] = dict(PLAN, status="active", usedPct=used, chargedFen=total * 100)
        summary.update(geminiPct=round(used, 2), geminiChargeFen=total * 100)
        redraw()
        current = loc("#temporary-price .tier-row.current")
        if total:
            expect(current).to_contain_text(f"¥{total}.00")
        else:
            expect(current).to_have_count(0)
        expect(loc("#temporary-price")).to_contain_text(f"计费用量 {used}%")
        if used in (9.999, 20.001):
            expect(loc("#my-gem-pct")).to_have_text(f"{used}%")
        no_price(loc("#my-usage-card").inner_text())
    shot("temporary", "#my-usage-card")
    summary["geminiPct"] = 21
    redraw()
    expect(loc("#my-gem-pct")).to_have_text("21.00%")
    expect(loc("#temporary-price")).to_contain_text("计费用量 20.001%")
    view["temporaryPricing"]["status"] = "expired"
    redraw()
    expect(loc("#temporary-price")).to_be_hidden()
    expect(loc("#unit-price-hint")).to_have_text("Gemini ¥0.80/1%")
    view["temporaryPricing"] = None
    pricing.update(pricingMode="weighted_units", summaryText="按量记账模式（按等效单位：Gemini ¥0.80/百万，3P ¥1.50/百万）｜约定：" + BAN)
    redraw()
    expect(loc("#unit-price-hint")).to_contain_text("Gemini ¥0.80/百万")
    no_price(loc("#my-usage-card").inner_text())
    pricing["pricingMode"] = "weekly_pct"
    rules["poolRestriction"] = dict(thirdPartyViolated=True, recent3pRequests=1)
    summary.update(thirdPartyPct=2, thirdPartyChargeFen=300)
    view["recentAllocations"] = [
        dict(pool_key="gemini", charge_fen=400, pricing_note="[临时总价] Gemini 累计 10%", attributed_pct=2),
        dict(pool_key="3p", charge_fen=300, unit_price_fen_per_pct=150, attributed_pct=2),
    ]
    redraw()
    expect(loc("#my-3p-cell")).to_be_visible()
    expect(loc("#my-3p-cell")).to_contain_text("¥3.00")
    expect(loc("#alert-stack")).to_contain_text("约定外 Claude 3P")
    expect(loc("#tx-list")).to_contain_text("单价 ¥1.50/1%")
    expect(loc("#tx-list")).not_to_contain_text("单价 ¥0.00/1%")
    no_price(loc("#my-usage-card").inner_text())
    shot("violation", "#my-usage-card")
    rules.update(restrict3pForMembers=False, poolRestriction={})
    redraw()
    expect(loc("#p3-pool-group")).to_be_visible()
    expect(loc("#unit-price-hint")).to_contain_text("¥1.50")
    expect(loc("#my-3p-cell")).to_contain_text("补贴")
    rules["restrict3pForMembers"] = True
    expect(loc("#pay-panel")).to_be_hidden()
    view.update(onlineRecharge=True, status="active", joinStage="active")
    state["accountGuard"] = dict(collectionState="ACTIVE_MATCH",identityAvailable=True,currentLoggedIn=True)
    state["multiGroup"].update(activeCollectProfileId="A",viewedProfileId="A")
    redraw()
    loc("#pay-panel summary").click()
    expect(loc("#pay-create")).to_be_enabled()
    loc("#pay-amount").fill("12")
    loc("#pay-create").click()
    expect(loc("#pay-code")).to_be_visible()
    expect(loc("#pay-message")).to_contain_text("12.00")
    assert requests[-1] == {"profileId":"A","amountFen":1200}
    paid = True
    loc("#pay-refresh").click()
    expect(loc("#pay-message")).to_contain_text("已入账")
    expect(loc("#pay-code")).to_be_hidden()
    state["multiGroup"]["viewedProfileId"] = "B"
    redraw()
    expect(loc("#pay-panel")).to_be_hidden()
    assert not loc("#pay-amount").input_value()
    state["multiGroup"]["viewedProfileId"] = "A"
    print("PASS 充值入口默认隐藏、订单金额、模拟到账与切组清空")
    for role in ("owner", "co_owner"):
        view["role"] = role
        view["ownerAlerts"] = [dict(kind="plugin_integrity", title="测试成员的文件待核对", severity="critical")]
        redraw()
        expect(loc("#alert-stack")).to_contain_text("插件待核对")
        expect(loc("#p3-pool-group")).to_be_visible()
        expect(loc("#my-3p-cell")).to_contain_text("免计费")
        expect(loc("#prepaid-strip")).to_be_hidden()
    assert not errors, errors
    page.close()
    print("PASS 受限与开放切换、规则确认、三档临界值、按期恢复、历史扣费、违规与组长视角；四种宽度无横向溢出")


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path=os.getenv("LEDGER_TEST_CHROMIUM"), headless=True,
            args=["--disable-sync", "--disable-extensions", "--disable-features=msSingleSignOnOSForPrimaryAccountIsShared"],
        )
        try:
            run(browser)
        finally:
            browser.close()
