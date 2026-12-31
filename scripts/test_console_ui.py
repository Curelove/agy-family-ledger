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
    click('[name=ledger-mode][value=prepaid]')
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
    page.close()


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
                browser = p.chromium.launch(headless=True, executable_path=os.getenv("LEDGER_TEST_CHROMIUM"), args=["--disable-extensions", "--disable-sync"])
                try:
                    exercise(browser, url)
                finally:
                    browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
