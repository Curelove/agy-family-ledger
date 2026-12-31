# Antigravity 家庭组额度看板

供熟人合用 Google AI Ultra / Antigravity 家庭组时查看共享剩余额度、近 5 小时窗口活跃情况与本周期各成员用量的轻量插件和管理控制台。后端运行在 Cloudflare Workers + D1 免费额度内，无需额外租用服务器。

---

## 受邀成员如何安装与核查代码

所有成员均直接从 GitHub 公开仓库或 Releases 自动构建包安装同一份代码，无需接收组长私下发来的私人压缩包。

### 使用前提
- 需要 **Antigravity App**（支持侧边栏 Sidecar 扩展；独立 IDE 版本暂不支持侧边栏）以及本机已安装 Node.js 20 或以上版本。

### 1. 安装插件（任选一种）

- **方式 A：下载 GitHub Releases 自动构建包（推荐）**
  前往 [Releases 页面](https://github.com/Curelove/agy-family-ledger/releases/latest) 下载由 GitHub Actions 从公开源码自动打包的 `agy-family-ledger-plugin-v*.zip`，并可对照同页面的 `SHA256SUMS.txt` 校验文件完整性：
  - Windows：完整解压后双击运行 `install_windows.cmd`（升级覆盖不会清除已有绑定配置）。
  - macOS / Linux：解压后在终端运行 `bash install_macos_linux.sh`（自动保留已有 `config.json` 并写入本机 `node` 绝对路径，避免 GUI 环境找不到 `node`）。
- **方式 B：从源码目录直接安装**
  执行 `git clone --depth 1 https://github.com/Curelove/agy-family-ledger.git`，将仓库内的 `member-plugin` 文件夹复制到 `~/.gemini/config/plugins/agy-family-ledger`。

### 2. 启用插件并粘贴单行绑定码

1. 重启 Antigravity App，进入扩展管理页面确认 `agy-family-ledger`（家庭组额度看板）已启用。
2. 在右侧边栏打开「家庭组额度看板」，首次未绑定会展示「**我是组员 · 受邀加入** / **我是组长 · 自建看板**」双身份引导：
   - **受邀组员**：粘贴组长发来的单行纯文本绑定码后，界面会先在本地实时预览记账模式、规则版本与待入组提示，点击 **连接看板** 即可完成连接；若直连免费 `*.workers.dev` 超时，可直接点开下方「填写本地 HTTP 代理（选填）」一并保存（例如 `http://127.0.0.1:7897`）。
   - **自建组长**：切换到「我是组长 · 自建看板」查看三步指引，在本地管理台点击「同步全部组长档案到本机」免手抄接入，或直接粘贴组长绑定码连接。
3. 组长连接后可在侧边栏顶部随时点击任意成员胶囊**只读预览该组员的真实面板**（原样复现其待确认规则、切号暂停状态与客户端版本提醒），组长本机后台统计照常运行不中断，预览态自动禁用写操作防误触。

### 3. 规则锁定、组长小号、Free/Plus 降档防污染、联动分段计费与 24h 余量回收（v1.9.0 ~ v1.10.0）

- **组长小号 / 代理组长（`co_owner`）与付费组降档防污染隔离（v1.10.0）**：支持在管理台添加或升降级「组长小号 / 代理组长」，与主组长同享免计费、免 3P 禁令与免规则阻断，并在主号送中、失订或离线时自动接管权威水位；若已知 Pro / Ultra 付费组内任意账号降档为 Free / Google AI Plus / Starter，客户端与服务端双端联动自动进入 `PAUSED_TIER_DEGRADED` 防污染隔离，避免个人免费池水位毒化全组曲线。
- **Antigravity v2.43+ 新模型与日志兼容（v1.10.0）**：原生适配 **Gemini Helium**（`0.7x` 高效执行倍率，与 Hydrogen/Flash 对齐），同步兼容 `transcript.jsonl` 美式单 L `CANCELED` 中断步骤计入，以及周池耗尽（`0%`）后 5 小时桶被官方禁用时的「周限已满」防过期误导展示。
- **全组使用约定与末期余量回收**：组长可在管理台「设置」中选填 **全组使用约定**，包括「总池剩余底线（如 20%）」、按人数设定的「单人本周期参考上限（超上限写入去重提醒）」、是否「普通成员禁用 Claude 3P」、以及可选开启的 **「组长末期余量回收约定与双端提醒」**（自定义距周重置前小时数默认 `24h` 与剩余阈值默认 `20%`，向全体成员透明公示；达标时按双池同轮合并 / 异日保底策略生成提醒，组长可在侧边栏一键点「**已知晓**」）。
- **Claude 3P × Gemini 联动分段计费与动态退差**：按量记账模式下，Claude 3P 除固定单价外新增 **「按本人周期 Gemini 用量联动分段」**——同一 3P 重置周期内，不超过本人已用 Gemini 百分比的部分享补贴单价（如 ¥0.60/1%），超出部分按稀缺单价（如 ¥1.20/1%）。若先用 Claude 后补用 Gemini，系统会在周周期内动态重算并自动生成绿字正数退差记录（`+¥X.XX`）返还至成员余额，管理台与侧边栏均透明展示补贴段 / 超出段明细。
- **规则模板库与覆盖前差异确认**：管理台内置 **「规则模板库」**（预置「5人组 · 联动补贴按量模板（含末期余量回收）」与「纯看板协作模板」），支持新建、将当前组另存为模板、随时重新编辑既有模板与新建家庭组时直接套用。向现有家庭组覆盖应用模板前，系统会拉取最新配置并逐项展示「当前原值 → 模板新值」差异对比；若规则已完全一致则阻止重复覆盖，绝不虚增 `rule_version`。
- **直观重命名家庭组**：点击管理台顶栏标题旁的铅笔按钮或进入「设置 → 家庭组管理」即可重命名当前组，自动同步切组标签与本机已装插件的档案名，且不递增规则版本号。
- **规则锁定与防暗改**：绑定码内锁定了入组时的模式、固定/联动单价与全部使用约定（含 24h 回收参数）。后续修改任意计费或约定项都会自动递增 `rule_version` 并留痕；成员侧边栏会弹出新旧对比卡片，由本人决定 **确认接受新规则** 或 **暂不接受并断开**（按量记账模式下，确认前绝不按新单价静默扣费，确认后亦绝不追扣确认前的消耗）。

### 4. 侧边栏「显式一键安全更新」（纯 Node 内置 `zlib`，零外部子进程）

- 安装 `v1.9.0` 及以上版本后，当插件检查到 GitHub Releases 新版本时，**绝不在后台静默自动安装**，仅在用户主动点击侧边栏的 **「一键安全更新」** 时执行（组长处于组员预览态时自动禁点防误触）。
- 更新器仅允许从官方白名单域名（`github.com` / `objects.githubusercontent.com` / `release-assets.githubusercontent.com`）经 HTTPS 下载 `SHA256SUMS.txt` 与对应 `.zip`，先强制核验 64 位 SHA-256 摘要，再用纯 Node `Buffer` + `zlib.inflateRawSync` 逐项验证 CRC-32 并硬拦截 Zip-Slip 路径穿越与符号链接。
- 替换前自动将旧版插件完整归档至 `backups/auto/`（滚动保留 15 份）与 `backups/latest-current/`，再逐文件原子替换白名单代码（**永不覆盖 `sidecars/ledger/config.json`**），任意一步报错立即完整回滚。更新成功后在扩展页开关一次插件或重启 Antigravity 即可生效。

### 5. 多账号自动识别防串号、多家庭组切换与待入组自动起算（v1.6.0 ~ v1.9.0）

- **单系统账户下来回切号自动隔离**：Sidecar 每 12 秒通过宿主 `127.0.0.1` 回环接口只读核验当前登录账号（纯内存计算不可逆 20 位短指纹，绝不落盘或上传明文邮箱）。切至非家庭组个人号时自动进入温和保护暂停态——**不采集对话、不上报个人号水位、持续快进日志游标**，但仍可实时查看全组剩余额度；切回家庭组账号后先锚定游标再从此刻起算，绝不翻旧账。
- **同一台电脑管理多个家庭组（`profiles[]`）与跨组低频提醒**：侧边栏支持添加多条家庭组绑定码（单组用户自动隐藏顶栏切换条），根据当前登录账号自动聚焦并激活对应家庭组采集；已被某个组锁定的账号绝不会被其他未锁号档案抢绑。手动点击查看其他家庭组时仅发起只读 `GET /api/member/me` 旁观预览，不污染其他组的在线时间；后台每隔 5 分钟低频只读感知其他非活跃组的重要未读提醒（如 24h 余量回收），在顶栏下方展示简洁跨组提醒条以便一键切看。
- **先装插件待命、入组后自动起算（`pending_join`，v1.7.0+）**：邀请新成员时默认生成带 `&js=pending` 的待入组绑定码。成员先安装绑定后，拉入 Google 家庭组前的个人消耗本地 0 入队、云端 0 计费；入组后插件通过档位跃升或共享池重置时间对齐自动检测转正，并在服务端设防翻旧账时间墙，也可由组长在管理台一键「确认已入组」。
- **双模式归属锁**：
  - **每人锁定各自家庭组账号（`per_member_lock`，默认）**：适合 Google 家庭组独立邮箱；成员首次同步自动锁定当前号，并可在侧边栏通过二次确认自助换绑（换绑即刻清空队列从此刻起算）；组长也可在管理台预锁成员邮箱指纹（仅在浏览器本地算哈希）。
  - **全组共用同一登录账号（`shared_owner_account`）**：适合多人合租同一共享邮箱；组长在「设置」中一键锁定后，生成的绑定码附带 `&ah=<20位指纹>`，全组唯一认该指纹，挂个人号粘贴也会立即暂停防绑错。
- **手动启停与同目录并发物理边界**：
  - 侧边栏状态条内置一键「**暂停统计 / 恢复统计（从此刻起算）**」，恢复时绝不补扫暂停期间历史记录。
  - **客观物理边界**：Antigravity 原生 `transcript.jsonl` 日志行本身不含账号邮箱字段。因此**同一系统账户下来回切号**可 100% 自动防混账；但若通过特殊方式在同一秒内**同时双开两个 Antigravity 窗口**且共享同一个 `~/.gemini` 目录，文件扫描器在物理上无法分辨同一秒写入的两个新会话分别属于哪个窗口。有并发双开需求时，请为个人号窗口配置独立系统用户或独立 `USERPROFILE` / `ANTIGRAVITY_GEMINI_DIR` 目录，或临时点击侧边栏「暂停统计」。

### 6. 数据读取与上报范围（源码可直接查阅）

成员端采集逻辑全部集中在单文件 [`member-plugin/sidecars/ledger/collector.mjs`](./member-plugin/sidecars/ledger/collector.mjs)（零第三方依赖、零外部子进程）：

- **实际读取与上报的内容**：本机 Antigravity（含 App / IDE / CLI 三端 `brain` 目录）会话日志 `transcript.jsonl` 中已完成或产生真实消耗步骤的纯数字 Token 计数、模型名、步数索引、毫秒级时间戳、SHA-256 脱敏会话短哈希、匿名随机设备标识、90 秒在线心跳、通过本地 `GetUserStatus` 在内存计算的 20 位不可逆账号短指纹与订阅档位（`Ultra`/`Pro`），以及宿主 `127.0.0.1` 本地接口返回的官方剩余配额百分比（`RetrieveUserQuotaSummary`）。首次安装、升级新增目录或切回账号均只追踪此刻之后的新增步骤，不追溯历史旧账。
- **绝不读取、存储或上传的内容**：不读取工作区代码、对话正文 `content`、思考过程 `thinking`、工具参数 `tool_calls`、本机运行进程列表、注册表、系统凭据库或代理软件配置；**明文完整邮箱绝不落盘本机任何文件，也绝不上传云端**（本机仅保存 20 位哈希与如 `ali***@example.com` 的脱敏显示串）。
- **提醒**：由于包含 90 秒在线状态心跳与请求时间戳，同组在线成员可以看到你的近期活跃状态；不需要使用时可在侧边栏点击「暂停统计」或在 Antigravity 扩展页关闭插件。

### 7. 彻底卸载

- Windows：运行安装包内的 `uninstall_windows.cmd`。
- macOS / Linux：运行 `bash uninstall_macos_linux.sh`。
- 手动清理路径：删除 `~/.gemini/config/plugins/agy-family-ledger`、`~/.gemini/agy-family-ledger-member-state.json` 及 `~/.gemini/antigravity/sidecar_data/agy-family-ledger` 后重启 Antigravity App。

---

## 功能与客观边界

- **默认纯看板模式，按需开启记账**
  默认仅展示全组 Gemini 4 与 Claude 3P 的周剩余额度、5 小时窗口剩余比例、近 5 小时各人活跃参考以及本周期（按官方 `reset_at` 切分，周重置后自动归零）各成员用量，不显示余额与金额。若确需按比例分摊预存余额，可在管理端「设置」中开启按量记账模式，并在成员侧边栏透明查看每一笔分摊扣费明细。
- **跨缓存重置防抖与组长离线单租约接管（v1.7.0+）**
  内置 6.5 分钟跨缓存重置观察窗、100% 官服空白兜底桶过滤与已确认周期单调守卫，避免边缘节点缓存抖动触发假重置或误封账；默认启用 `owner_with_failover` 水位接管，组长离线超 4 分钟或切号超 90 秒后由单名已验真新版成员（`v1.6.0+`）临时接管水位同步，组长上线首帧立即夺回权威，同时完整保护组长 `3P` 池基线。
- **一次性结算游标与防背锅保护**
  每条本地上报记录绑定 `settled_snapshot_id`，参与一次官方水位结算后立即打标，避免 90 秒高频心跳重复结算同一记录；对单人可解释掉量设置合理上限，防止未装插件设备的消耗转嫁给在线成员；组长离线跨越每周配额重置点时，新周期已发生的真实消耗仍会准确记入新周期。
- **未统计消耗滚动提醒**
  使用滚动时间窗口累计官方总池未匹配掉量，既能捕捉持续慢速未上报消耗，也能在触发提醒后清空缓冲避免重复打扰。
- **客观能力说明**
  Google 家庭组配额由 Google 服务端直接分配给成员账号，本地插件无法在服务端拦截或切断他人用量。对于熟人合租，最稳妥的方式仍是固定月费平摊配合本看板查看余量、错峰使用；若启用按量记账，请确保所有常用设备均安装插件。另需注意：Antigravity 云端 **Remote Agents / 网页端 / 移动端** 不在本机落盘 `transcript.jsonl`，消耗会触发未统计提醒；若个人启用了 **BYOK 自带 Gemini API Key**，使用期间请在侧边栏点击「暂停统计」以免将个人 API Key 用量计入家庭组占比。

---

## 组长部署步骤

本地管理控制台在 **Cloudflare 云端同步模式**下支持 **Node.js 20 或以上版本**；如需使用无需云账号的「本机离线存储（SQLite）」模式，需 **Node.js 22.5 或以上版本**（使用 Node 内置 `node:sqlite`，零第三方运行时依赖；云端部署时通过 `npx wrangler` 执行）。

### 1. 本地预览与测试

```bash
git clone https://github.com/Curelove/agy-family-ledger.git
cd agy-family-ledger
npm test
npm run console
```

浏览器打开 `http://127.0.0.1:18945` 可在离线模式下预览界面；本地管理台内置随机一次性会话令牌与来源校验，防止外部网页跨站调用本地接口。

### 2. 部署 Cloudflare 免费云端服务

```bash
cp worker/wrangler.example.toml worker/wrangler.toml
npx wrangler login
npx wrangler d1 create agy-family-ledger-db
```

将终端输出的 `database_id` 填入 `worker/wrangler.toml`，然后发布 Worker 并设置管理员密钥：

```bash
npx wrangler deploy --config worker/wrangler.toml
npx wrangler secret put ADMIN_SECRET --config worker/wrangler.toml
```

更详细的分步部署与网络连通说明见 [`00_部署与熟人安装手把手指南.md`](./00_部署与熟人安装手把手指南.md)。

### 3. 连接云端、同步组长插件并邀请成员

1. 在本地管理控制台打开 **设置**，选择 **Cloudflare 云端同步**，填入 Worker 地址与 `ADMIN_SECRET` 并保存。
2. 点击 **安装组长插件到本机**（运行中的插件会在下次同步前自动热重载新配置，无需重启 Antigravity）。
3. 回到 **看板总览**，点击 **添加成员** 输入称呼，即可复制官方 Releases 下载链接与带规则锁定的纯文本绑定码。

---

## 目录说明

```text
agy-family-ledger/
├── shared/
│   ├── billing-engine.mjs       # 模型倍率、重置识别、防背锅上限与滚动异常检测
│   ├── ledger-store.mjs         # 数据层（一次性结算游标、规则版本审计、软归档、D1/SQLite 兼容）
│   └── schema.sql               # 完整表结构与全部索引定义
├── worker/
│   ├── index.mjs                # Cloudflare Workers 接口入口
│   └── wrangler.example.toml    # Cloudflare 部署配置模板
├── member-plugin/               # Antigravity App 侧边栏插件源码
│   ├── plugin.json
│   └── sidecars/ledger/
│       ├── collector.mjs        # 增量纯数字采集、绑定码校验、代理隧道、跨组低频感知与热重载
│       ├── update-service.mjs   # 内置 GitHub Releases / Atom 检查与纯 zlib SHA-256 一键安全更新
│       ├── main.mjs             # Sidecar 服务与独立预览入口
│       └── panel.html           # 侧边栏界面（含变价确认、联动明细、组长告警已读与一键更新）
├── local-console/               # 组长本地管理控制台（CSRF 保护、无私货依赖）
│   ├── server.mjs
│   └── public/
└── scripts/
    ├── package_release.mjs      # GitHub Releases 自动打包、安装/卸载脚本与 SHA-256 生成
    └── test_e2e.mjs             # 全链路自动化与安全回归测试
```

---

## License

[MIT License](./LICENSE)
