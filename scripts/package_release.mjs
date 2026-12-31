/**
 * 官方纯净成员插件自动打包脚本 (v1.10.0 · 供 GitHub Actions 与本地检验共用)
 *
 * 产出：
 * - dist/agy-family-ledger-plugin-v<version>.zip（不含任何私人网址或成员凭证）
 *   内含：
 *   - agy-family-ledger/（白名单纯净插件源码，严拒符号链接与宿主本地文件）
 *   - install_windows.cmd / uninstall_windows.cmd（纯 7-bit ASCII + CRLF + DisableDelayedExpansion）
 *   - install_macos_linux.sh / uninstall_macos_linux.sh（保留已有 config.json + 自动解析 node 路径）
 *   - 安装与卸载说明.txt
 * - dist/SHA256SUMS.txt
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

export const ALLOWED_PLUGIN_FILES = [
  "plugin.json",
  "README.md",
  "assets/logo.svg",
  "sidecars/ledger/collector.mjs",
  "sidecars/ledger/config.default.json",
  "sidecars/ledger/main.mjs",
  "sidecars/ledger/panel.html",
  "sidecars/ledger/sidecar.json",
  "sidecars/ledger/update-service.mjs",
];

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function validateOutDir(rawOutDir, projectRoot = ROOT) {
  const resolved = path.resolve(rawOutDir);
  // 若目标路径或其已存在祖先包含符号链接/Junction，解析真实路径后再做安全边界判定
  let probe = resolved;
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (probe && fs.existsSync(probe)) {
    const st = fs.lstatSync(probe);
    if (st.isSymbolicLink()) {
      throw new Error(`安全拦截：PACKAGE_OUT_DIR 路径包含符号链接 (${probe})`);
    }
    const realProbe = fs.realpathSync(probe);
    const tail = path.relative(probe, resolved);
    const effectiveTarget = tail ? path.resolve(realProbe, tail) : realProbe;
    const realRoot = fs.existsSync(projectRoot) ? fs.realpathSync(projectRoot) : path.resolve(projectRoot);
    const parsedReal = path.parse(effectiveTarget);
    if (normalizeForCompare(effectiveTarget) === normalizeForCompare(parsedReal.root)) {
      throw new Error(`安全拦截：PACKAGE_OUT_DIR 真实路径不允许指向文件系统根目录 (${effectiveTarget})`);
    }
    const homeReal = os.homedir() && fs.existsSync(os.homedir()) ? fs.realpathSync(os.homedir()) : os.homedir();
    if (homeReal && normalizeForCompare(effectiveTarget) === normalizeForCompare(homeReal)) {
      throw new Error(`安全拦截：PACKAGE_OUT_DIR 真实路径不允许指向用户主目录 (${effectiveTarget})`);
    }
    if (normalizeForCompare(effectiveTarget) === normalizeForCompare(realRoot)) {
      throw new Error(`安全拦截：PACKAGE_OUT_DIR 真实路径不允许直接指向项目根目录 (${effectiveTarget})`);
    }
    const relReal = path.relative(normalizeForCompare(effectiveTarget), normalizeForCompare(realRoot));
    if (relReal && !relReal.startsWith("..") && !path.isAbsolute(relReal)) {
      throw new Error(`安全拦截：PACKAGE_OUT_DIR 真实路径不允许指向项目根目录的上级目录 (${effectiveTarget})`);
    }
  }
  const parsed = path.parse(resolved);
  if (normalizeForCompare(resolved) === normalizeForCompare(parsed.root)) {
    throw new Error(`安全拦截：PACKAGE_OUT_DIR 不允许指向文件系统根目录 (${resolved})`);
  }
  const home = os.homedir();
  if (home && normalizeForCompare(resolved) === normalizeForCompare(home)) {
    throw new Error(`安全拦截：PACKAGE_OUT_DIR 不允许指向用户主目录 (${resolved})`);
  }
  const normRoot = normalizeForCompare(projectRoot);
  const normOut = normalizeForCompare(resolved);
  if (normOut === normRoot) {
    throw new Error(`安全拦截：PACKAGE_OUT_DIR 不允许直接指向项目根目录 (${resolved})`);
  }
  const relFromOutToRoot = path.relative(normOut, normRoot);
  if (relFromOutToRoot && !relFromOutToRoot.startsWith("..") && !path.isAbsolute(relFromOutToRoot)) {
    throw new Error(`安全拦截：PACKAGE_OUT_DIR 不允许指向项目根目录的上级目录 (${resolved})`);
  }
  return resolved;
}

function assertNoSymlinksInTree(dirPath, rootPath) {
  for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (ent.name === "backups" || ent.name.startsWith(".")) continue;
    const full = path.join(dirPath, ent.name);
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) {
      throw new Error(`安全拦截：插件源目录包含符号链接，拒绝打包：${path.relative(rootPath, full)}`);
    }
    if (lstat.isDirectory()) {
      assertNoSymlinksInTree(full, rootPath);
    }
  }
}

export function copyCleanPlugin(srcRoot, dstRoot) {
  const absSrcRoot = path.resolve(srcRoot);
  const rootLstat = fs.lstatSync(absSrcRoot);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error(`安全拦截：插件源目录非法或为符号链接 (${absSrcRoot})`);
  }
  const realSrcRoot = fs.realpathSync(absSrcRoot);
  assertNoSymlinksInTree(absSrcRoot, absSrcRoot);

  fs.mkdirSync(dstRoot, { recursive: true });
  for (const rel of ALLOWED_PLUGIN_FILES) {
    const segments = rel.split("/");
    let cur = absSrcRoot;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      if (!fs.existsSync(cur)) {
        throw new Error(`打包缺失必需文件：${rel}`);
      }
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`安全拦截：不允许打包符号链接文件：${rel}`);
      }
    }
    const leafStat = fs.lstatSync(cur);
    if (!leafStat.isFile()) {
      throw new Error(`安全拦截：白名单条目不是普通文件：${rel}`);
    }
    const realLeaf = fs.realpathSync(cur);
    const relReal = path.relative(realSrcRoot, realLeaf);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
      throw new Error(`安全拦截：文件真实路径越出插件源目录：${rel}`);
    }
    const dstPath = path.join(dstRoot, ...segments);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.copyFileSync(realLeaf, dstPath);
  }
}

function assertPureAscii(text, label) {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 127) {
      throw new Error(`${label} 包含非 ASCII 字符`);
    }
  }
}

export function buildReleasePackage({
  rootDir = ROOT,
  outDir = process.env.PACKAGE_OUT_DIR ? path.resolve(process.env.PACKAGE_OUT_DIR) : path.join(ROOT, "dist"),
  releaseTag = process.env.RELEASE_TAG ? String(process.env.RELEASE_TAG).trim() : "",
  pluginSrc = path.join(rootDir, "member-plugin"),
} = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginSrc, "plugin.json"), "utf8"));

  if (pkg.version !== pluginJson.version) {
    throw new Error(`版本号不一致：package.json (${pkg.version}) !== member-plugin/plugin.json (${pluginJson.version})`);
  }

  const expectedTag = releaseTag || `v${pkg.version}`;
  if (expectedTag !== `v${pkg.version}`) {
    throw new Error(`标签 (${expectedTag}) 与代码版本 (v${pkg.version}) 不一致`);
  }

  const distDir = validateOutDir(outDir, rootDir);
  // 严禁对外部输出目录做整目录递归删除；仅确保目录存在并覆写本版本目标 ZIP 与 SHA256SUMS.txt
  fs.mkdirSync(distDir, { recursive: true });

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-family-ledger-rel-"));
  const bundleName = "agy-family-ledger-plugin";
  const bundleDir = path.join(stageRoot, bundleName);
  const pluginDst = path.join(bundleDir, "agy-family-ledger");

  try {
    copyCleanPlugin(pluginSrc, pluginDst);

    // 1. 纯 7-bit ASCII + CRLF Windows 安装脚本（保留已有 config.json，关闭延迟展开防止 ! 路径变形）
    const winInstallCmd =
      [
        "@echo off",
        "setlocal EnableExtensions DisableDelayedExpansion",
        'set "SRC=%~dp0agy-family-ledger"',
        'set "DST=%USERPROFILE%\\.gemini\\config\\plugins\\agy-family-ledger"',
        "echo ========================================================",
        "echo   AGY Family Ledger Plugin Installer (Official Build)",
        "echo ========================================================",
        "where node >nul 2>&1",
        "if errorlevel 1 (",
        "  echo [WARN] Node.js was not found in PATH. Please install Node.js 20+ before starting Antigravity.",
        ")",
        'if not exist "%SRC%\\plugin.json" (',
        "  echo [ERROR] Missing agy-family-ledger folder next to this script.",
        "  pause",
        "  exit /b 1",
        ")",
        'if not exist "%USERPROFILE%\\.gemini\\config\\plugins" mkdir "%USERPROFILE%\\.gemini\\config\\plugins"',
        'xcopy /E /I /Y "%SRC%" "%DST%" >nul',
        "if errorlevel 1 (",
        "  echo [ERROR] Copy failed. Please close Antigravity and retry.",
        "  pause",
        "  exit /b 1",
        ")",
        'echo [OK] Installed to: "%DST%"',
        "echo Next steps:",
        "echo   1. Restart Antigravity App (requires Sidecar support).",
        "echo   2. Open Extensions / Custom Plugins and make sure agy-family-ledger is enabled.",
        "echo   3. Open the right sidebar panel and paste your binding code.",
        "pause",
        "exit /b 0",
      ].join("\r\n") + "\r\n";

    assertPureAscii(winInstallCmd, "install_windows.cmd");
    fs.writeFileSync(path.join(bundleDir, "install_windows.cmd"), winInstallCmd, "ascii");

    // 2. 纯 7-bit ASCII + CRLF Windows 彻底卸载脚本（逐项检查删除结果与退出码）
    const winUninstallCmd =
      [
        "@echo off",
        "setlocal EnableExtensions DisableDelayedExpansion",
        'set "DST=%USERPROFILE%\\.gemini\\config\\plugins\\agy-family-ledger"',
        'set "STATE=%USERPROFILE%\\.gemini\\agy-family-ledger-member-state.json"',
        'set "SIDECAR_DATA=%USERPROFILE%\\.gemini\\antigravity\\sidecar_data\\agy-family-ledger"',
        "set FAILED=0",
        "echo ========================================================",
        "echo   AGY Family Ledger Plugin Uninstaller",
        "echo ========================================================",
        'if exist "%DST%" (',
        '  rmdir /S /Q "%DST%"',
        '  if exist "%DST%" set FAILED=1',
        ")",
        'if exist "%STATE%" (',
        '  del /F /Q "%STATE%"',
        '  if exist "%STATE%" set FAILED=1',
        ")",
        'if exist "%SIDECAR_DATA%" (',
        '  rmdir /S /Q "%SIDECAR_DATA%"',
        '  if exist "%SIDECAR_DATA%" set FAILED=1',
        ")",
        'if not "%FAILED%"=="0" (',
        "  echo [ERROR] Some files could not be removed. Please close Antigravity and retry.",
        "  pause",
        "  exit /b 1",
        ")",
        "echo [OK] Plugin folder and local state files removed.",
        "echo Restart Antigravity App to complete removal.",
        "pause",
        "exit /b 0",
      ].join("\r\n") + "\r\n";

    assertPureAscii(winUninstallCmd, "uninstall_windows.cmd");
    fs.writeFileSync(path.join(bundleDir, "uninstall_windows.cmd"), winUninstallCmd, "ascii");

    // 3. macOS / Linux 可回滚同卷暂存安装脚本（保留既有 config.json 与 backups/ + 解析真实 node 绝对路径）
    const unixInstallSh =
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'DIR="$(cd "$(dirname "$0")" && pwd)"',
        'PLUGINS_DIR="$HOME/.gemini/config/plugins"',
        'DST="$PLUGINS_DIR/agy-family-ledger"',
        'STAGE="$PLUGINS_DIR/.agy-family-ledger.stage.$$"',
        'OLD_BAK="$PLUGINS_DIR/.agy-family-ledger.old.$$"',
        "cleanup() {",
        '  rm -rf "$STAGE" 2>/dev/null || true',
        "}",
        "trap cleanup EXIT",
        'mkdir -p "$PLUGINS_DIR"',
        'rm -rf "$STAGE" "$OLD_BAK"',
        'cp -R "$DIR/agy-family-ledger" "$STAGE"',
        'if [ -f "$DST/sidecars/ledger/config.json" ]; then',
        '  cp "$DST/sidecars/ledger/config.json" "$STAGE/sidecars/ledger/config.json"',
        '  echo "[OK] Preserved existing binding config.json"',
        "fi",
        'if [ -d "$DST/backups" ] && [ ! -L "$DST/backups" ]; then',
        '  cp -R "$DST/backups" "$STAGE/backups"',
        "fi",
        'NODE_BIN="$(command -v node || true)"',
        'if [ -z "$NODE_BIN" ]; then',
        '  for cand in /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do',
        '    if [ -x "$cand" ]; then NODE_BIN="$cand"; break; fi',
        "  done",
        "fi",
        'if [ -n "$NODE_BIN" ]; then',
        '  "$NODE_BIN" -e \'const fs=require("fs");const p=process.argv[1];const b=process.argv[2];const j=JSON.parse(fs.readFileSync(p,"utf8"));j.command=b;fs.writeFileSync(p,JSON.stringify(j,null,2)+"\\n");\' "$STAGE/sidecars/ledger/sidecar.json" "$NODE_BIN"',
        '  echo "[OK] Bound Node runtime: $NODE_BIN"',
        "else",
        '  echo "[WARN] Node.js not found. Please install Node.js 20+ before launching Antigravity."',
        "fi",
        'if [ -e "$DST" ]; then',
        '  mv "$DST" "$OLD_BAK"',
        "fi",
        'if mv "$STAGE" "$DST"; then',
        '  rm -rf "$OLD_BAK"',
        "else",
        '  if [ -e "$OLD_BAK" ]; then mv "$OLD_BAK" "$DST"; fi',
        '  echo "[ERR] Failed to activate staged install; restored previous installation." >&2',
        "  exit 1",
        "fi",
        'echo "[OK] Installed to $DST"',
        'echo "1. Restart Antigravity App and enable agy-family-ledger in Extensions."',
        'echo "2. Open the sidebar panel and paste your binding code."',
      ].join("\n") + "\n";
    fs.writeFileSync(path.join(bundleDir, "install_macos_linux.sh"), unixInstallSh, "utf8");

    // 4. macOS / Linux 彻底卸载脚本
    const unixUninstallSh =
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'rm -rf "$HOME/.gemini/config/plugins/agy-family-ledger"',
        'rm -f "$HOME/.gemini/agy-family-ledger-member-state.json"',
        'rm -rf "$HOME/.gemini/antigravity/sidecar_data/agy-family-ledger"',
        'echo "[OK] Plugin folder and local state files removed. Restart Antigravity App to complete removal."',
      ].join("\n") + "\n";
    fs.writeFileSync(path.join(bundleDir, "uninstall_macos_linux.sh"), unixUninstallSh, "utf8");

    const readmeTxt = [
      `家庭组额度看板插件（GitHub 官方纯净构建 ${expectedTag}）`,
      "",
      "本压缩包直接由 GitHub Actions 从公开源码自动打包，未包含任何个人网址或成员凭证。",
      "",
      "使用前提：",
      "- 需要 Antigravity App（支持侧边栏 Sidecar 扩展）与本机已安装 Node.js 20+。",
      "",
      "安装与连接步骤：",
      "1. Windows：完整解压本压缩包后，双击运行 install_windows.cmd（升级覆盖会自动保留已有绑定、代理与账号锁设置）。",
      "   macOS / Linux：解压后在终端运行 bash install_macos_linux.sh（自动保留已有 config.json 并写入本机 node 绝对路径）。",
      "2. 重启 Antigravity App，在扩展管理页面确认「家庭组额度看板（agy-family-ledger）」已启用。",
      "3. 在右侧边栏打开「家庭组额度看板」：受邀组员直接粘贴组长提供的单行绑定码即可实时预览模式与规则并连接（直连超时可就地展开填写本地 HTTP 代理）；想自己建组的组长可切到「我是组长 · 自建看板」查看三步上手指引。",
      "4. 支持在同一台电脑添加多个家庭组档案并自动跟随当前登录账号统计，切看其他组为纯只读旁观且后台低频感知其他组重要提醒；切至未绑定的个人账号会自动暂停统计并在切回后从此刻起算。",
      "5. 组长可在侧边栏顶部随时切换只读预览任意组员的真实面板（含待确认规则、切号暂停与客户端版本提示），并在收到余量回收、超上限或异常提醒时一键点击「已知晓」。",
      "6. 自 v1.9.0 起，后续检测到 GitHub 新版本时，可在侧边栏主动点击「一键安全更新」：纯 Node 内置 zlib 校验官方 SHA256SUMS.txt 与 CRC-32、拦截路径穿越与符号链接、自动备份后逐文件原子覆盖（100% 保留 config.json，失败自动回滚，绝不后台静默安装）。",
      "",
      "彻底卸载：",
      "- Windows 双击运行 uninstall_windows.cmd，macOS / Linux 运行 bash uninstall_macos_linux.sh，可同步清理插件与本地状态文件。",
      "",
      "源码与校验地址：https://github.com/Curelove/agy-family-ledger",
    ].join("\r\n");
    fs.writeFileSync(path.join(bundleDir, "安装与卸载说明.txt"), readmeTxt, "utf8");

    const zipFileName = `agy-family-ledger-plugin-${expectedTag}.zip`;
    const zipFilePath = path.join(distDir, zipFileName);
    if (fs.existsSync(zipFilePath)) {
      fs.unlinkSync(zipFilePath);
    }

    if (process.platform === "win32") {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `Compress-Archive -LiteralPath '${bundleDir.replace(/'/g, "''")}' -DestinationPath '${zipFilePath.replace(/'/g, "''")}' -Force`,
        ],
        { stdio: "inherit" }
      );
    } else {
      execFileSync("zip", ["-r", "-q", zipFilePath, bundleName], { cwd: stageRoot, stdio: "inherit" });
    }

    const zipBytes = fs.readFileSync(zipFilePath);
    const sha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");
    const sumsPath = path.join(distDir, "SHA256SUMS.txt");
    if (fs.existsSync(sumsPath) && fs.lstatSync(sumsPath).isSymbolicLink()) {
      throw new Error(`安全拦截：SHA256SUMS.txt 目标为符号链接 (${sumsPath})`);
    }
    const sumsTmp = `${sumsPath}.${process.pid}.tmp`;
    fs.writeFileSync(sumsTmp, `${sha256}  ${zipFileName}\n`, "utf8");
    fs.renameSync(sumsTmp, sumsPath);

    console.log(`Built: ${zipFileName} (${zipBytes.length} bytes)`);
    console.log(`SHA256: ${sha256}`);
    return { zipFileName, zipFilePath, sha256, sumsPath, bytes: zipBytes.length };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

if (path.resolve(process.argv[1] || "") === __filename) {
  buildReleasePackage();
}
