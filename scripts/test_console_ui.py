"""本机可选回归。需要 Python Playwright 和 Chromium，使用独立临时账本与插件目录。"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / "backups" / "console-qa"
QA.mkdir(exist_ok=True, parents=True)


def exercise(browser, url):
    page = browser.new_page(viewport={"width": 1340, "height": 880})
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("dialog", lambda dialog: dialog.accept())
    # 只把模拟邀请写到临时页面内存，绝不操作真实系统剪贴板。
    page.add_init_script("""
        Object.defineProperty(navigator, "clipboard", {value: {
          writeText: async text => { window.testInvitation = text; }
        }});
    """)
    # 仅在一次性浏览器里读取草稿状态并触发轮询，不修改生产模块的导出或运行行为。
    def instrument(route):
        response = route.fetch()
        route.fulfill(response=response, body=response.text() + """
          Object.assign(window, { refreshAll, api, withGroupQuery });
          Object.defineProperties(window, {
            currentDash: {get: () => currentDash}, dashboardReady: {get: () => dashboardReady},
            settingsFormDirty: {get: () => settingsFormDirty}, savingRules: {get: () => savingRules}
          });
        """)
    page.route("**/app.js", instrument)
    page.goto(url)
    assert not errors, errors
    loc = page.locator
    click = page.click
    fill = page.fill
    def wait(condition):
        for _ in range(100):
            if page.evaluate("Boolean(" + condition + ")"):
                return
            page.wait_for_timeout(50)
        raise AssertionError((condition, errors, loc("#console-error-text").inner_text()))
    wait("dashboardReady && currentDash && currentDash.group")
    click('[data-tab="settings"]')
    nav = lambda name: click(f'[data-pref="{name}"]')
    impact = loc("#pref-impact")
    save = loc("#btn-save-settings")
    expect(save).to_be_disabled()
    assert not page.evaluate("settingsFormDirty")
    page.screenshot(path=QA / "board.png")
    expect(loc("#offer-create")).to_be_hidden()
    click("#btn-open-add-member")
    expect(loc("#modal-add-member")).to_be_visible()
    expect(loc("#offer-box")).to_be_hidden()
    expect(loc("#add-prepaid-fields")).to_be_hidden()
    click('[data-close-modal=modal-add-member].btn-ghost')
    click('[name=ledger-mode][value=prepaid]')
    click("#offer-create")
    expect(loc("#modal-add-member")).to_be_hidden()
    expect(loc("#toast")).to_contain_text("请先保存")
    click('[name=tp-pricing-mode][value=linked_gemini]')
    fill("#set-3p-linked-sub", "1.21")
    fill("#set-3p-linked-over", "1.20")
    expect(save).to_be_disabled()
    expect(impact).to_contain_text("补贴价不能")
    fill("#set-3p-linked-sub", "0.60")
    fill("#set-gem-price", "1.12")
    fill("#set-default-low", "0")
    expect(impact).to_contain_text("需重新确认")
    nav("usage")
    click('[data-rule-preset=cap50]')
    expect(save).to_contain_text("2 个分区")
    nav("account")
    page.select_option("#set-plan-tier", "ultra")
    with page.expect_response("**/api/admin/settings*"):
        click("#btn-save-isolation")
    wait("currentDash.settings.plan_tier === 'ultra'")
    nav("billing")
    expect(loc("#set-gem-price")).to_have_value("1.12")
    save.click()
    wait("!savingRules && !settingsFormDirty && currentDash.settings.ledger_mode === 'prepaid'")
    ver = page.evaluate("currentDash.settings.rule_version")
    assert page.evaluate("currentDash.settings.member_weekly_cap_pct === 50 && currentDash.settings.default_low_balance_fen === 0")
    nav("sync")
    click("#set-show-peers")
    expect(impact).to_contain_text("无需重新确认")
    with page.expect_request("**/api/admin/settings*") as request:
        save.click()
    assert set(request.value.post_data_json) == {"show_peer_shares_to_members", "expectedRuleVersion"}
    wait("!savingRules && !settingsFormDirty")
    assert page.evaluate("currentDash.settings.rule_version") == ver
    nav("billing")
    fill("#set-gem-price", "")
    expect(save).to_be_disabled()
    fill("#set-gem-price", "1.35")
    page.evaluate("refreshAll()")
    expect(loc("#set-gem-price")).to_have_value("1.35")
    page.route("**/api/admin/dashboard*", lambda route: route.abort())
    page.evaluate("refreshAll()")
    expect(save).to_be_disabled()
    expect(impact).to_contain_text("连接中断")
    page.unroute("**/api/admin/dashboard*")
    page.evaluate("refreshAll()")
    expect(loc("#set-gem-price")).to_have_value("1.35")
    page.evaluate("""async () => {
      await api(withGroupQuery('/api/admin/settings'), {method:'PATCH',
        body:JSON.stringify({gemini_fen_per_weekly_pct:120})});
      await refreshAll();
    }""")
    expect(impact).to_contain_text("旧草稿")
    expect(save).to_be_disabled()
    click("#pref-reset")
    expect(loc("#set-gem-price")).to_have_value("1.20")
    expect(save).to_be_disabled()
    print("PASS  计价校验、多区草稿、账号保存隔离、网络恢复、旧版本拒收、显示开关不升版", flush=True)
    page.wait_for_timeout(3200)  # 等待断网测试的临时提示消失
    for width, height in [(1340, 880), (900, 620), (393, 840)]:
        page.set_viewport_size({"width": width, "height": height})
        for name in ["billing", "usage", "sync", "account", "templates", "storage"]:
            nav(name)
            expect(loc(".pref-pane:visible")).to_have_count(1)
            expect(loc("#pref-" + name)).to_be_visible()
            page.evaluate("window.scrollTo(0,0)")
            page.wait_for_timeout(120)
            page.screenshot(path=QA / f"{name}-{width}.png", full_page=True)
            overflow = page.evaluate("document.documentElement.scrollWidth - innerWidth")
            assert overflow <= 1, (name, width, overflow)
        print("PASS  六分区布局", width, flush=True)
    page.set_viewport_size({"width": 1340, "height": 880})
    click('[data-tab="overview"]')
    click("#btn-jump-rules")
    expect(loc("#pref-usage")).to_be_visible()
    page.check("#set-restrict-3p")
    if page.evaluate("settingsFormDirty"):
        save.click()
        wait("!savingRules && !settingsFormDirty && currentDash.settings.restrict_3p_for_members")
    nav("billing")
    expect(loc("#price-preview-line")).to_contain_text("仅限 Gemini")
    expect(loc("#price-preview-line")).not_to_contain_text("Claude")
    version = page.evaluate("currentDash.settings.rule_version")
    fill("#set-gem-price", "5.67")
    click("#offer-create")
    expect(loc("#modal-add-member")).to_be_hidden()
    expect(loc("#set-gem-price")).to_have_value("5.67")
    click("#pref-reset")
    wait("!settingsFormDirty && dashboardReady")
    click('[data-tab="overview"]')
    click("#btn-open-add-member")
    expect(loc("[name=add-join-stage]:checked")).to_have_value("pending_join")
    expect(loc("#add-low-yuan")).to_have_value("0.00")
    fill("#add-init-yuan", "49")
    click('[data-close-modal=modal-add-member].btn-ghost')
    click("#btn-open-add-member")
    expect(loc("#add-init-yuan")).to_have_value("10")
    fill("#add-name", "新成员")
    fill("#add-init-yuan", "-1")
    click("#btn-confirm-add-member")
    expect(loc("#modal-add-member")).to_be_visible()
    fill("#add-init-yuan", "6.55")
    with page.expect_request("**/api/admin/members?*") as request:
        click("#btn-confirm-add-member")
    body = request.value.post_data_json
    assert body["lowBalanceFen"] == 0 and body["initialBalanceFen"] == 655 and body["joinStage"] == "pending_join"
    wait("currentDash.members.some(m => m.name === '新成员' && m.balanceFen === 655 && m.joinStage === 'pending_join')")
    assert not errors, errors
    print("PASS  跳转、待入组、首笔预存、零提醒、负值拦截、上次金额不残留")
    exercise_offers(page, version)
    assert not errors, errors
    page.close()


def exercise_offers(page, version):
    loc, click, fill = page.locator, page.click, page.fill
    invite = loc("#modal-invite")
    close = '[data-close-modal=modal-invite].btn-ghost'
    default = dict(lowerPct=10, upperPct=20, lowFen=800, midFen=1200, highFen=2100)
    custom = dict(lowerPct=9.999, upperPct=20.5, lowFen=805, midFen=1234, highFen=2199)

    def check_invitation(name, price_key=""):
        expect(invite).to_be_visible()
        expect(loc("#inv-member-name")).to_have_text(name)
        expect(loc("#inv-pending-note")).to_be_visible()
        assert page.evaluate("currentDash.settings.rule_version") == version
        page.evaluate("window.testInvitation = ''")
        click("#btn-copy-full-invite")
        # 码与完整邀请仅在浏览器里比较，断言失败也不打印。
        assert page.evaluate(r"""priceKey => {
          const lines = window.testInvitation.split("\n");
          const code = lines.pop(), text = lines.join("\n");
          const terms = document.getElementById("inv-terms-summary").textContent;
          const params = new URLSearchParams(code.slice(code.indexOf("&")+1));
          return code === document.getElementById("inv-code-text").textContent &&
            text.includes(terms) && text.includes("确认入组") && text.includes("Gemini") &&
            text.includes("禁用 Claude 3P") && !/联动分段|¥0\.60|3P ¥|补贴价/.test(text) &&
            !text.includes("#agf_") && (params.get("tp") || "") === priceKey &&
            params.get("r3p") === "1" && params.get("js") === "pending" &&
            (!priceKey || (text.includes("v1.11.0") && text.includes("含两端")));
        }""", price_key)

    def measure(modal, name, focus):
        card = loc(modal + " .modal-card")
        expect(card).to_be_visible()
        expect(loc("#toast.show")).to_have_count(0)
        expect(loc("#toast")).to_have_css("opacity", "0")
        page.evaluate("document.activeElement?.blur()")
        for width, height in ((1340, 880), (900, 620), (393, 840), (320, 600)):
            page.set_viewport_size(dict(width=width, height=height))
            metrics = card.evaluate("""(card, focus) => {
                const body = card.querySelector(".modal-body");
                const footer = card.querySelector(".modal-foot");
                body.scrollTop = body.scrollHeight;
                const gap = body.scrollHeight - body.scrollTop - body.clientHeight;
                const bottom = footer.getBoundingClientRect().bottom;
                const overflow = Math.max(document.documentElement.scrollWidth - innerWidth,
                  card.scrollWidth - card.clientWidth, body.scrollWidth - body.clientWidth,
                  footer.scrollWidth - footer.clientWidth);
                body.querySelector(focus).scrollIntoView({block:"center", behavior:"instant"});
                return {gap, bottom, overflow, height:body.clientHeight};
            }""", focus)
            assert metrics["gap"] <= 1 and metrics["height"] > 0, (name, width, metrics)
            assert metrics["bottom"] <= height and metrics["overflow"] <= 1, (name, width, metrics)
            masked = [loc("#inv-code-text")] if modal == "#modal-invite" else []
            card.screenshot(path=QA / f"{name}-{width}.png", mask=masked, mask_color="#70665c")
        page.set_viewport_size(dict(width=1340, height=880))

    check_invitation("新成员")
    page.evaluate("() => { window.originalMember = currentDash.members.find(m => m.name === '新成员'); }")
    click(close)
    click('[data-tab="settings"]')
    click('[data-pref="billing"]')
    click("#offer-create")
    expect(loc("#offer-on")).to_be_checked()
    expect(loc("#offer-preview")).to_contain_text("补 ¥4.00")
    expect(loc("#offer-preview")).to_contain_text("补 ¥9.00")
    click('[name=add-member-role][value=co_owner]')
    expect(loc("#offer-box")).to_be_hidden()
    click('[name=add-member-role][value=member]')
    expect(loc("#offer-on")).not_to_be_checked()
    click("#offer-on")
    fill("#add-name", "临时价成员")
    fill("#add-init-yuan", "21")
    for field, invalid, valid in (("upper", "10", "20"), ("low", "12.01", "8"), ("high", "21.005", "21")):
        fill("#offer-" + field, invalid)
        click("#btn-confirm-add-member")
        expect(loc("#offer-preview.invalid")).to_be_visible()
        expect(loc("#modal-add-member")).to_be_visible()
        fill("#offer-" + field, valid)
    measure("#modal-add-member", "offer", "#offer-box")
    with page.expect_request("**/api/admin/members?*") as request:
        click("#btn-confirm-add-member")
    assert request.value.post_data_json["temporaryPricing"] == default
    check_invitation("临时价成员", "10,20,800,1200,2100")
    expect(loc("#inv-terms-summary")).to_contain_text("¥21.00")
    assert page.evaluate("""() => {
      const m = currentDash.members.find(m => m.id === originalMember.id);
      return m.memberToken === originalMember.memberToken && !m.temporaryPricing &&
             m.balanceFen === 655 && m.acceptedRuleVersion === originalMember.acceptedRuleVersion;
    }""")
    measure("#modal-invite", "offer-invite", "#inv-terms-summary")
    click(close)
    click('[data-tab="overview"]')
    old = loc(".member-card").filter(has_text="新成员")
    old.locator(".member-name-line").click()
    old.locator('[data-op="edit-offer"]').click()
    expect(loc("#offer-edit-title")).to_contain_text("新成员")
    for field, value in (("lower", "9.999"), ("upper", "20.5"), ("low", "8.05"), ("mid", "12.34"), ("high", "21.99")):
        fill("#offer-" + field, value)
    expect(loc("#offer-preview")).to_contain_text("补 ¥4.29")
    expect(loc("#offer-second")).to_contain_text("9.999% 至 20.5%")
    measure("#modal-offer", "offer-edit", "#offer-box")
    with page.expect_request("**/api/admin/members/*?*") as request:
        click("#offer-update")
    assert request.value.method == "PATCH"
    assert request.value.post_data_json == dict(temporaryPricing=custom, rotateToken=True, expectedRuleVersion=version)
    check_invitation("新成员", "9.999,20.5,805,1234,2199")
    assert page.evaluate("""async () => {
      const updated = currentDash.members.find(m => m.id === originalMember.id);
      if (updated.memberToken === originalMember.memberToken || updated.balanceFen !== originalMember.balanceFen ||
          updated.temporaryPricing?.status !== "pending" || updated.joinStage !== "pending_join") return false;
      const check = m => fetch("/api/member/me", {headers:{"X-Member-Token":m.memberToken}});
      const old = await check(originalMember), current = await check(updated);
      return old.status === 401 && current.ok && (await current.json()).member.temporaryPricing.midFen === 1234;
    }""")
    click(close)
    click("#btn-open-add-member")
    expect(loc("#offer-on")).not_to_be_checked()
    click("#offer-on")
    expect(loc("#offer-mid")).to_have_value("12")
    assert page.evaluate("!settingsFormDirty && currentDash.settings.rule_version") == version
    print("PASS  纯看板与草稿隔离、组长豁免、临时价新增、待入组改价换码、旧码失效、组价与旧余额不变、邀请隐藏无关单价")
    print("PASS  新增、换码、邀请弹窗在 1340、900、393、320px 无横向溢出，内容可滚到底，按钮可见")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        (tmp / "console_config.json").write_text('{"mode":"local","autoCheckUpdates":false}', encoding="utf-8")
        env = dict(os.environ, FAMILY_LEDGER_PORT="0", FAMILY_LEDGER_DATA_DIR=td,
                   FAMILY_LEDGER_HOST_PLUGIN_DIR=str(tmp / "plugin"), FAMILY_LEDGER_SKIP_HOST_PLUGIN_SYNC="1")
        proc = subprocess.Popen(["node", "local-console/server.mjs"], cwd=ROOT, env=env,
                                stdout=subprocess.PIPE, text=True, encoding="utf-8")
        try:
            url = json.loads(proc.stdout.readline())["url"]
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True, executable_path=os.getenv("LEDGER_TEST_CHROMIUM"),
                                           args=["--disable-extensions", "--disable-sync", "--disable-features=msSingleSignOnOSForPrimaryAccountIsShared"])
                try:
                    exercise(browser, url)
                finally:
                    browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
