<p align="center">
  <img src="assets/OpenLoom.png" alt="OpenLoom 图标" width="128" height="128">
</p>

<h1 align="center">OpenLoom</h1>

<p align="center">
  <strong>OpenLoom — 开源 Electron 桌面浏览器 / Arc 风格浏览器：万物皆插件 · AI Agent 控制面 · 网页模型工作台</strong><br>
  An open-source Electron desktop browser (Arc-style) with an everything-is-a-plugin system, an AI agent control surface (Ctrl API · MCP · CDP), and a built-in AI workbench.<br>
  作者 <a href="https://github.com/ss-yanhao">ss-yanhao</a> · 原名 mini-arc-browser · 2026 年 10 月 13 日动笔，2026 年 12 月 19 日停更
</p>

> **OpenLoom** 是一个用 JavaScript / Electron 写的开源浏览器项目（GitHub 仓库 `ss-yanhao/openloom`）。如果你在找「开源 Arc 替代」「Electron 浏览器源码」「浏览器插件框架」「让 AI 操作浏览器的 MCP 服务」这几类东西，这里有一份完整实现与 4,500 行设计档案可读。
>
> **状态：已停止维护。** 这个仓库记录的是 37 天的尝试，以及它留下的全部源码与设计档案。它曾经很好用，也做过一些现在回看依然有意思的东西；但后来出现了一个做得比它好得多的同类项目，我们选择诚实地收尾。详见「[为什么停止维护](#为什么停止维护)」与「[与 Yab：遇上更好的同类](#与-yab遇上更好的同类)」。

---

## 它长这样

| ![OpenLoom 主界面：左侧边栏三段（扩展 / 插件 / 书签）与 Bing 主页](docs/screenshots/main.webp) | ![OpenLoom 专注浏览模式：无侧边栏的全宽网页视图](docs/screenshots/focus.webp) |
|---|---|
| 主页面 | 专注浏览，平静得像一块璞玉 |

界面是自绘的：左侧一条 5 列图标网格 + 标签列表，右侧 webview 承载网页，工具栏按 Chrome 的 PinnedActions 模型可定制；深浅两套外观由 `assets/tokens.css` 里的 `--ol-*` 变量统一驱动。

---

## 关键词 / Topics

`开源浏览器` `Electron 浏览器` `Arc 风格浏览器` `Arc 替代` `桌面浏览器` `插件系统` `万物皆插件` `浏览器插件框架` `AI 浏览器` `AI Agent` `浏览器自动化` `MCP` `Model Context Protocol` `Chrome DevTools Protocol` `CDP` `无障碍树快照` `AI 工作台` `网页版 AI 模型` `Gemini` `ChatGPT` `DeepSeek Harness` `Chrome 扩展兼容` `侧边栏` `分栏` `JavaScript`

## 它能做什么

- **标签、窗口、分栏**：三栏/两栏分栏（Apple Split View 风格，留缝 + 连接处圆角）、Little Arc 小窗、会话恢复、地址栏点进即全选、页内查找、下载管理、自定义快捷键（带冲突提示）。
- **三段式侧边栏**：扩展 / 插件 / 书签各一段，默认收起成一行、超过 5 个才出现折叠箭头，可拖动排序、可右键定制。
- **万物皆插件**：书签、网页深色、翻译、网页截图、DeepSeek Harness 启动器、稍后读 LaterOn、AI 工作台都是插件，走同一套 `OpenLoom.register({...})` 契约；`plugins/registry.js` 是槽位的唯一真相源。
- **AI 工作台**：同一块面板里接三类引擎——
  - **网页模型**（Gemini / ChatGPT）：内嵌 webview 直接复用浏览器里的登录态，不经 API key；填字走页面框架自己的 API（Quill / ProseMirror），发送与截图走 CDP 真事件；「发出去没有、答完没有」以 CDP Network 域的被动旁听为准。
  - **本机 DeepSeek Harness（dsh）**：主进程 spawn `dsh headless` 一问一答。
  - **自建 API 网关**：OpenAI 兼容的流式接口，端点与密钥只落在 `userData/openloom.config.json`（权限 600），渲染进程永远只拿到 `hasKey` 布尔值。
  - 划词即问、绑定当前标签的上下文、当前页源码上传为文件、会话按引擎分别保存。
- **Agent 控制面（Ctrl API + MCP）**：主进程常驻一个只绑 `127.0.0.1:8787` 的 HTTP 服务，`/status` `/snapshot` `/run` `/ui` `/screenshot` `/handoff` `/takeover` `/tools` `/mcp` `/relaunch` 等端点把浏览器变成可被本机 Agent 驱动的对象。`POST /mcp` 实现了 MCP Streamable HTTP（`initialize` / `tools/list` / `tools/call` / `ping`），内置 13 个 `ol_*` 工具，插件在 manifest 里声明 `tools` 即可自动摊平进 `/tools`、`/tool`、MCP 三处入口。`arcctl.js` 是配套的命令行遥控器。
- **无障碍树快照 + 真事件**：`/snapshot` 走 CDP `Accessibility.getFullAXTree`，逐 frame 合并编号，输出 `@N` 引用；点击/填充走 `Input.dispatchMouseEvent` / `Input.insertText`，穿透 open/closed Shadow DOM 与跨域 iframe；引用失效按「角色 + 可读名」自愈，多了才报 `OL_REF_STALE`。
- **所有权 handoff / takeover**：每个标签有 owner（`agent` / `user`）。交还用户后，agent 对它的读写一律 409 `OL_TAB_HANDED_OFF`——验证码、登录、支付这类只有人能做的步骤，agent 主动让位而不是干等或乱试。
- **本机密码库（L1）**：`safeStorage` 整库加密落盘（`userData/vault.bin`，权限 600），列摘要不弹指纹、取明文才验 Touch ID；明文只从主进程直发进 guest，壳层 JS 全程看不到；支持从 Chrome 的 `Login Data` 或导出的 CSV 导入。
- **Chrome 扩展兼容**：靠 `electron-chrome-extensions` 加载本地扩展，`<browser-action-list>` 图标行固定为 5 列网格，扩展 popup / service worker 都有过实测（见 DESIGN.md「扩展可行性验收」）。已知缺陷也如实记在同处。
- **从 Chrome 搬数据**：`tools/chrome-import.js` 一次性迁移书签、历史、Cookie（借 macOS 钥匙串解密，默认只统计密码不导出）。
- **离线回归夹具**：`tools/fake-engines/` 里是两个网页模型的 DOM 契约页 + 一个本地 SSE 契约服务，全部不联网、不碰真实厂商账号。

### 已知短板（先写在前面）

- **权限 v1 仅声明、运行时不强制**：`manifest.permissions` 是诚实标注，不是隔离边界；内置插件与壳层同源同 realm。第三方插件的强制权限层写进了路线图，但没有实现——所以本仓库的插件生态**只适合读、不适合装来路不明的包**。
- **单 HTML 壳层耦合高**：`index.html` 9,688 行（含内联样式与脚本）、`main.js` 4,145 行，`plugins/` 下 9 个文件。改一处要读很多上下文。
- **扩展兼容依赖第三方库**：`electron-chrome-extensions` 4.9.0 有已知缺陷（`chrome.scripting`、SW 日志签名、扩展页 `uilocation` 等，DESIGN.md 逐条记了现象与修法）。
- **只用过 macOS**：`start.sh` / `OpenLoom.command` 按 macOS 写；`package.json` 与代码里有 Windows 图标与平台分支，但没在 Windows / Linux 上验收过。
- **插件商店还是地基**：`plugins/store-registry.js` 的清单为空，内置了「从文件安装 .zip」但商店本体（索引、审核、评分）未做。

---

## 架构速览

```
┌──────────────────────── Electron 主进程 (main.js) ─────────────────────────┐
│  BrowserWindow 主窗 · 扩展系统 (electron-chrome-extensions) · 密钥库 vault  │
│  ├─ Ctrl API 127.0.0.1:8787  (/status /snapshot /run /ui /screenshot …)     │
│  ├─ POST /mcp  Streamable HTTP MCP 服务（13 个内置 ol_* + 插件 tools）       │
│  └─ 本机配置 userData/openloom.config.json（apiKey 只写不读）               │
├──────────────────────── 壳层渲染进程 (index.html + preload.js) ───────────┤
│  自绘 UI：侧边栏三段 / 标签 / 分栏 / 命令面板 / 设置页 / 通知 / 任务岛      │
│  plugins/registry.js → 插件注册 · 槽位 SLOTS · ctx 白名单 · 资源托管回收    │
│  plugins/*.js  → 7 个内置插件（书签 / 深色 / 翻译 / 截图 / dsh / LaterOn /  │
│                   AI 工作台）                                               │
├──────────────────────── guest <webview> × N ──────────────────────────────┤
│  web-preload.js · 站点图标 / 密码自动填充 / 扩展 preload · CDP 控制面附着   │
└────────────────────────────────────────────────────────────────────────────┘
```

几条贯穿全项目的决策：

| 决策 | 为什么 |
|---|---|
| Electron（Chromium 内置）而不是自造内核 | 网页渲染沿用 Chrome，壳层只用 HTML/CSS/JS 画——Arc 的路线 |
| 无框架、零 UI 库、无构建步骤 | 插件就是一个 `<script src="plugins/x.js">` + `OpenLoom.register({...})`；改动即时可见 |
| 壳层与插件同 realm | 换来极低门槛和任意 UI 自由度；代价是没有隔离（见短板、教训） |
| `package.json` 的 `name` 至今叫 `mini-arc-browser` | 它决定 `app.getPath('userData')` 的目录名；改名 = 换空配置目录，登录态、localStorage、插件设置全丢。品牌层早已全部改成 OpenLoom，唯独这一个字段与 `miniarc.*` 存储键前缀为了不丢数据而保留 |
| 本机配置分层 | 仓库里只有通用默认；程序路径、网关端点、密钥只在 `userData`（600），并有迁移读旧文件 `mini-arc-keys.json` |
| 壳层颜色全部走令牌 | `assets/tokens.css` 的深浅成对变量 + `color-scheme`，切主题只改 `data-theme` |
| 设计文档即决策档案 | [DESIGN.md](DESIGN.md) 4,503 行，逐日记下「当时为什么这么选」与实测数据；改功能前先翻它 |

---

## 插件系统：如何写一个插件

契约全文与设计验收清单见 [PLUGIN-SPEC.md](PLUGIN-SPEC.md)；槽位与宿主 API 的真相源是 `plugins/registry.js`。

**槽位**（截至停更）：

| 槽位 | 形态 |
|---|---|
| `grid` | 侧边栏插件网格（5 列图标格，可拖动排序，右键定制；空态画虚线占位） |
| `palette` | 命令面板「命令」分区（`⌘K`） |
| `sidebar-panel` | 插件自绘 UI 的抽屉面板（`renderPanel(el, ctx)`） |
| `toolbar` | 可钉选到工具栏的 action |
| `status-bar` / `page-overlay` | 规划中，未提供挂载点 |

**最小插件**（与 `plugins/dark-mode.js` 同构）：

```js
// plugins/hello.js —— 新建一个 .js 放进 plugins/，并在 index.html 里加一行
// <script src="plugins/hello.js"></script>
OpenLoom.register({
  id: 'hello',                       // 小写 kebab-case，发布后不改（storage 命名空间吃它）
  name: '打招呼',                     // ≤12 汉字 / ≤24 字符
  description: '点一下，跟当前页面问好',
  icon: 'zap',                       // 声明槽位就必须给 img 或 icon，glyph 不算
  color: '#0a84ff',
  slots: ['grid', 'palette'],
  permissions: [],                   // v1 仅声明，请诚实填写

  activate(ctx) {
    // 长期资源交给 ctx（会自动回收）；颜色一律走令牌，深色自动跟随
    ctx.style(`
      .hello-toast { color: var(--ol-text); background: var(--ol-surface-raised); }
    `, 'hello-ui')
  },

  run(ctx) {
    const url = ctx.getActiveURL()
    ctx.notify(url ? `你好，${new URL(url).host}` : '当前没有打开的网页')
  },
})
```

要点：

- **图标**：声明了槽位就必须交 `img` 或 `icon`，否则设置页会挂红色「缺图标」徽标。
- **颜色**：用 `assets/tokens.css` 的 `--ol-*`（跟壳）或 `assets/plugin-tokens.css` 的 `--lk-*`（跟品牌），两套都挂在同一个 `[data-theme="dark"]` 下，深色不是加分项而是必答项。
- **权限**：`permissions` 只是声明（`content.inject` / `capture` / `local-process` 等），**运行时不强制**；第三方准入前必须先补强制层。
- **配置通道三选一**：行内「⋯」菜单（`manifest.menu`，轻量开关）、设置页独立页（`manifest.settingsPage`）、或宿主渲染的独立页面；判据是选项数量与是否需要列表增删。
- **给 Agent 暴露工具**：manifest 里加 `tools: [{ name, description, inputSchema, run(args, ctx) }]`，工具名不要带 `ol_` 前缀，控制面会统一加；停用插件 = 工具立刻下线。
- **安装第三方插件**：`<userData>/plugins/<id>/` 放 `manifest.json` + 入口脚本；设置 · 扩展 · 商店页可「从文件安装 .zip」。**再强调一次：脚本与壳层同层运行，只装你信得过的代码。**
- 已有示例：`plugins/dark-mode.js`（56 行，最小闭环）、`plugins/screenshot.js`（37 行，含 `menu` 声明）、`plugins/dsh-launcher.js`（420 行，含 `tools` 工具面）、`plugins/workbench.js`（1,811 行，AI 工作台完整实现）、`plugins/lateron.js`（276 行，对上游稍后读扩展的 shim 封装）。

---

## 快速运行 / 依赖

**环境**：macOS（唯一实际验收过的平台）、Node.js 与 npm（用于安装依赖；应用自身用 Electron 的 Node 运行）、Electron `^44.0.0`（开发时实测 44.7.0）。

```bash
git clone <你的仓库地址> openloom
cd openloom
npm install
npm start            # 等价于 electron .
# 或 macOS 下双击 OpenLoom.command，或 ./start.sh
```

说明：

- `start.sh` 会直接找 `node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`，所以要先 `npm install`。它会剔除 `--disable-gpu` 等让页面退回软件渲染的参数（除非显式 `OL_ALLOW_SOFTWARE_GPU=1`）。
- 仓库**没有提交 `package-lock.json`**，`npm install` 可能解析到较新的小版本；如果遇到 Electron 行为差异，可自行锁定 44.7.0。
- 首次启动会在 `app.getPath('userData')` 下创建配置目录，目录名沿用旧的 `mini-arc-browser`（原因见上）。本机配置 `openloom.config.json` 里的 `dshBin` / `dshPort` / `apiBase` / `apiKey` / `apiModel` 都在设置 · AI 工作台里填；**没有任何密钥或本机路径随仓库分发**。
- AI 工作台三条通道各自独立可用，不配任何一条 Browser 本身也能正常浏览。
- 控制面端口默认 `8787`，可用环境变量 `OPENLOOM_CTRL_PORT`（旧名 `MINI_ARC_CTRL_PORT`）改；`node arcctl.js help` 看命令行用法。`node mcp-register.js` 用于把 MCP 端点登记到 dsh，需要本机已装 DeepSeek Harness（可选）。
- 跑离线夹具：`node tools/fake-engines/net-contract-server.js 8899`，页面在 `http://127.0.0.1:8899/fake.html`；两个 HTML 夹具可直接 `file://` 打开。详见 [tools/fake-engines/README.md](tools/fake-engines/README.md)。

---

## 与 Yab：遇上更好的同类

做了 37 天，准备公开这个仓库时，我遇见了 [Yab](https://github.com/yetanotherbrowser/yab)。它是 Apache-2.0 开源的原生 macOS（15.4+）Swift 应用，默认用 WebKit，Apple silicon 上可按标签或站点切到 Chromium（CEF）；自带 Agent，插件叫 **Boost**，分 **Look / Page / Tool / App** 四档权限。

说不懊恼是假的。同样是 2026 年秋天，同样的判断——浏览器该是一个让插件和 Agent 穿透的壳——我还在路线图里排着权限强制层、端到端同步和扩展容器，Yab 已经在更难的约束下做完了。但对照两边的清单，又觉得挺高兴：好点子总是心有灵犀，撞车说明方向没跑偏。

| 方向 | OpenLoom | Yab |
|---|---|---|
| 站点与界面改造 | 插件注入 CSS 与壳层槽位，借鉴 Arc Boosts | 插件叫 **Boost**，四档权限，带试穿与 Keep 确认 |
| Agent 操作浏览器 | Ctrl API、MCP、AX 快照与 `handoff` 交接 | 自带 Agent，专属标签运行，发送/支付/删除前审批 |
| 复用已付网页模型 | AI 工作台内嵌网页模型，复用已有登录态 | Agent 直接用已付费的 AI 订阅，不另买 API key |
| 插件给 Agent 当工具 | manifest 声明 `tools` 自动摊平进 MCP | 插件 `tools.js` 经 `yab:*` 桥接为 Agent 工具 |
| 本地优先与同步 | 数据存 `userData`，密码库加密，E2EE 留在路线图 | 已上线端到端加密同步 |

如果没先自己撞过这些墙，大概也看不出 Yab 好在哪。想找一个能日常用的开源同类，直接去用 [Yab](https://github.com/yetanotherbrowser/yab)（[官网](https://yetanotherbrowser.com/)）；这个仓库留着当设计档案和踩坑记录就好。

---

## 经验与教训

详细复盘见 [DESIGN.md](DESIGN.md)，这里只留几条最贵的结论：

- **先问判据对不对。** 别拿页面变没变去判请求发完没有，CDP 网络层才是真信号；SSE 流也不一定以 `loadingFinished` 收尾。
- **先验证再改。** 动手前先确认测的是正在跑的那个进程、API 实际返回什么；修完必须能白盒反证，撤掉修复要能变红。
- **权限第一天就得强制。** 声明不是隔离，插件与壳层同 realm 就不可能接第三方插件；独立 realm、无 cookie 会话和用户审批不能后补。
- **壳层早拆，真相源唯一。** 9,688 行的 `index.html` 迟早要还；同一份数据只留一个拥有者，否则早晚两处状态打架。
- **离线夹具必须有，且要复刻真契约。** 别拿真实站点反复试探，会被风控；夹具省掉真实边界行为，只会测出假绿。
- **配置和密钥别进仓库。** 仓库只放通用默认，密钥与本机路径落 `userData`，公开前才不用到处扫雷。
- **能复用管道就别新开一条。** 插件在 manifest 声明 `tools` 后自动摊平进 MCP，比每个插件各写一套桥接省心得多。
- **把做不到的边界先说清。** Chrome 数据没有实时同步的官方 API，只能首次一次性迁移；写明边界比含糊承诺更有用。

---

## 为什么停止维护

- 2026 年 11 月 18 日的提交 `8c805bb` 是最后一次改动（AI 工作台判据从 DOM 换到网络层）；2026 年 12 月 19 日决定停更，不再推进。
- 停更原因很简单：作者遇见了 [Yab](https://github.com/yetanotherbrowser/yab)，它在产品完成度、原生体验、引擎选择、扩展兼容、权限模型和长期可维护性上都做得更好。**把精力投入一个更好的同类项目（包括将来在它上面做插件），比继续维护这里更诚实。**
- 本仓库**不再维护**：不再接受功能 PR，不再处理安全问题（请只把它当作历史参考来读），不提供更新、不提供二进制发布、不建议日常使用。Issue 可能被关闭而不修复。
- 源码与设计档案完整保留：`main.js`、`index.html`、`preload.js`、`web-preload.js`、`plugins/`、`tools/`、`vendor/`、[DESIGN.md](DESIGN.md)、[PLUGIN-SPEC.md](PLUGIN-SPEC.md)。许可允许的范围内的复用、学习与引用是欢迎的；如果你从这些坑里省下了半天，这个仓库就还值。
- 如果你是想找「能用的开源 Arc 风格浏览器」的访客：请移步 [Yab](https://github.com/yetanotherbrowser/yab) · [官网](https://yetanotherbrowser.com/)。

---

## 许可与致谢

**以 GPL-3.0 发布**（见 [LICENSE](LICENSE)）。这是由运行依赖决定的：

- `electron-chrome-extensions@4.9.0` 采用 **GPL-3.0 / Patron License 双许可**，其 `license` 选项只接受 `GPL-3.0` 或 `Patron-License-2020-11-19`（我们的 `main.js` 使用的是 `GPL-3.0`）。在未替换该依赖或未取得作者授权之前，把整个应用以 Apache-2.0 或 MIT 发布与该依赖的义务不相容；`licenses/` 目录同时留了 `LICENSE-Apache-2.0.txt` 与 `LICENSE-MIT.txt` 备用，**最终以仓库根目录的 `LICENSE` 为准**。

**第三方组件与商标声明**（不随本项目代码许可）：

| 组件 | 位置 | 许可 / 说明 |
|---|---|---|
| Electron 44 | 依赖 | MIT |
| electron-chrome-extensions 4.9.0 | 依赖（`node_modules/`，不随源码分发） | GPL-3.0；如需闭源或换许可请遵守其双许可条款 |
| LaterOn | `vendor/lateron/`、`plugins/lateron.js` | MIT，上游 [gaoyiiiii/LaterOn](https://github.com/gaoyiiiii/LaterOn)，Copyright (c) 2026 yiiiii；全文见 `licenses/LICENSE-LaterOn-MIT.txt` |
| 第三方品牌图标 | `assets/brands/*.png`（ChatGPT / Gemini / Claude / Copilot / DeepSeek / 豆包 / Kimi / DSH）及 `assets/whale*.png` | 各品牌所有者的商标与官方 favicon，仅作界面中标识对应服务的用途；**不随本项目代码许可**，不得作为本项目商标或暗示背书使用 |
| 各网页模型站点 | 运行时 | 用户自己的账号与登录态；本项目不包含任何厂商账号、密钥或登录凭证 |

**致谢**：

- 谢谢 [Yab](https://github.com/yetanotherbrowser/yab) 的作者——不是客套：它让「把浏览器做成插件与 Agent 的壳」这个想法有了一个真正做成的样子，也给这个仓库提供了一个体面的句号。
- 谢谢 [LaterOn](https://github.com/gaoyiiiii/LaterOn) 的作者（MIT），本项目把它的库页与 shim 原样接进壳层，省了大量 UI 工作。
- 谢谢 [electron-chrome-extensions](https://github.com/samuelmaddock/electron-browser-shell) 与 Electron 社区——Chrome 扩展在这套东西里能跑起来，全靠前者的兼容层。
- 谢谢 Arc：侧边栏、Boosts、Space、Little Arc 这些名称与形态，都是先有了它，后来者才有得参考。
- 谢谢 DeepSeek Harness（dsh）：「万物皆插件」与插件槽位/白名单的思路直接借鉴自它的设计。
- 谢谢所有被记录在 [DESIGN.md](DESIGN.md) 里的报障、否定与返工——它们看起来是挫折，其实是这个项目里唯一被真正验证过的东西。

<p align="center"><sub>OpenLoom · 2026.10 – 2026.11</sub></p>
