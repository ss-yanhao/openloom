# OpenLoom · 设计准则

## 定位

OpenLoom（原名 Mini Arc，2026-10-20 更名；loom=织机，寓意「把插件织进浏览器」）是一个
**开源**的 Arc 风格浏览器外壳：Chromium（经 Electron）只负责渲染网页，
UI 与功能全部由本仓库的代码自绘和定义 —— 这也是 Arc 本身的路线。

> 命名空间约定（2026-10-23 第二次清理，yanhao 要求「项目文件里不要再出现旧名」）：
> **品牌层已全量替换** —— 全局 API `window.OpenLoom`（`window.MiniArc` 保留为同一对象的别名，
> 第三方插件零改动）、控制台前缀 `[OpenLoom]`、控制面 `/status` 的 `app: "openloom"`、
> 全部注释与文档。
> **仍然保留旧名的只有两处，都是为了不丢用户数据**：
> 1. `package.json` 的 `name`（`mini-arc-browser`）—— 它决定 `app.getPath('userData')` 目录名，
>    改了等于换一个全新的空配置目录（localStorage、登录态、插件设置全丢）；
> 2. localStorage 键前缀 `miniarc.*`，以及仓库外的 `userData/mini-arc-keys.json`。
> 环境变量已双轨：优先读 `OPENLOOM_CTRL_PORT` / `OPENLOOM_EXT_TEST`，回落 `MINI_ARC_*`。
> 这两个数据结构要换名，必须先写迁移（读旧键 → 写新键 → 保留旧键一个版本），不能直接改。

## 核心准则：万物皆插件（借鉴 dsh）

> **新插件一律先读 `PLUGIN-SPEC.md`**（2026-10-23 起草）：那份是「照着做」的设计手册
> （身份 / 图标 / 槽位 / 尺寸 / 色彩 / 组件 / 动效 / 层级 / 配置通道 / 验收清单），
> 本文档是「为什么这么做」的决策档案。两者冲突以 `PLUGIN-SPEC.md` 为准。

用户可以对界面 UI 和功能做**高度自定义**。为此，架构上坚持：

1. **内置功能一律插件化**。侧边栏插件位（`index.html` 的 `extensions` 数组）只是起点；
   目标形态是每个"插件" = 一份声明（名称/图标/权限）+ 一段行为脚本，
   通过 webview 的 `insertCSS` / `executeJavaScript` 注入生效（即 Arc Boosts 的思路）。
2. **UI 是可组合的，不是写死的**。侧边栏分区（插件区 / 标签区 / Spaces 条）、
   命令面板、分栏、小窗，都应能被插件声明、扩展或替换，而不是硬编码在渲染层。
3. **插件不做沙箱魔法**。MVP 阶段插件与外壳同层运行，靠代码评审保证安全；
   引入第三方插件市场时再补权限模型（这一步之前，README 必须写明）。
4. **零重型依赖**。不引框架、不引 UI 库；新功能优先用 Electron 自带能力 +
   原生 DOM 实现。能 100 行解决的不写 300 行。
5. **滚动条规范（项目级硬性条款，2026-10-13 yanhao 确立）**。所有滚动区域——
   现在和未来——一律：原生滚动条宽高归零（不留白）+ `attachOverlayScroll()` 自绘悬浮条 +
   横竖两条独立、按滚动方向单独显形、停止 600ms 淡出。已覆盖：标签列表、命令面板列表、
   设置面板、插件抽屉、网页内容（注入版）、AI 工作台消息流（wb-msgs）、
   DeepSeek Harness 任务列表（#dsh-tasks）。新加任何可滚动 UI 必须照做。
   ⚠️ 配套铁律：`attachOverlayScroll` 是往容器里塞 overlay 子元素——容器若用
   `innerHTML=''` 重绘会把它一起删掉。重绘型列表必须分两层：外层滚动容器挂
   overlay 一次，内层 flow 承载内容与重绘（wb-flow / dsh taskFlow 即此模式）。
6. **同一份数据只加载一次（项目级硬性条款，2026-11-05 yanhao 确立）**。
   插件与壳层**同源同 realm**（插件是 `<script src="plugins/x.js">`，共享同一个 `window`），
   所以「插件再取一遍」不是隔离代价，是纯浪费。凡是跨进程/跨模块共享的只读数据
   （站点图标、扩展清单、插件清单、由 localStorage 反序列化出来的结构），一律：
   - **一个拥有者**。表放壳层顶层（`SITE_ICONS` / `extMeta`），插件通过 `ctx` 读，
     不再自己 `Object.assign` 一份。抓到的增量用 `siteIconsMerge()` 并回同一张表。
   - **一个入口 + 在途 Promise 合流**。`siteIconsReady()` / `loadExtMeta()` 在首次调用时
     建立 `xxxPromise`，并发调用方共用同一个 Promise；成功或失败都要把 `xxxPromise` 置空，
     否则一次失败会让后续调用永远拿到同一个被拒的 Promise。
   - **主进程侧带签名缓存**。`scanInstalledPlugins()` 用「目录 mtime + 每个 manifest 的
     mtime/size」做签名，命中只 stat 不读盘；安装/卸载主动置空缓存，需要强制重扫就传 `force`。
   - **配色与哈希不许抄第二份**。`window.__olFav`（`index.html` head 第一块）是「首字 +
     哈希色」的唯一实现，壳层 `fallbackFav`、书签插件的 `favColor/paintLetter/letterPh`
     都走它。抄三份的直接后果是同一个站点在两处显示两种颜色，而且两边都不报错。
   - **拿不到 `ctx` 键先改 `registry.js`**。`makeCtx()` 是逐键白名单转发，宿主新增了
     桥接键而不写进白名单，插件侧 `typeof ctx.x === 'function'` 恒假 —— 这是本项目
     已经踩过两次的坑（`pinsbarCust`、`siteIconsTable`）。
   自查口径：任何「同一次交互里同一份数据被取了两遍」的路径都算缺陷，不是优化项。

## Agent 控制接口（Ctrl API，2026-10-13 落地）

主进程常驻一个本机 HTTP 服务（`main.js`，默认 `127.0.0.1:8787`，`MINI_ARC_CTRL_PORT` 可改），
给 AI / 脚本一个「操作浏览器」的正式通道——能力与 Chrome 的 remote-debugging-port 同级。

| 端点 | 说明 |
|---|---|
| `GET /status` | 列出所有标签（wcId / 标题 / URL / main 或 little） |
| `GET /windows` | 列出所有窗口（id / 标题 / 位置 / URL / wcId）——排查「神秘窗口」专用 |
| `POST /closewin {id}` | 强制关闭任意窗口（渲染器卡死、✕ 失效时的兜底） |
| `POST /open {url}` | 主窗口新开标签（走外壳 createTab，Spaces/标签栏正常生效） |
| `POST /little {url}` | 开 Little Arc 小窗 |
| `POST /navigate {url, tabId?}` | 跳转（默认当前激活标签） |
| `POST /eval {js, tabId?}` | 页面内执行 JS，回传可序列化结果 |
| `GET\|POST /snapshot {tabId?, maxLines?}` | **页面快照**：无障碍树 → 结构化文本 + `@N` 引用（穿透 Shadow DOM，省一半 token） |
| `POST /run {code, tabId?}` | **批处理**：一次请求跑完整段多步 JS（helper 见下） |
| `POST /handoff · /takeover {tabId, note?}` | **所有权**：交还用户（agent 动作被硬拦）/ 收回控制权 |
| `POST /back·/forward·/reload {tabId?}` | 导航控制 |
| `POST /close {tabId}` | 关主窗口标签 / 关 Little Arc 整窗 |
| `POST /active {tabId}` | 切换激活标签 |
| `POST /dsh {prompt}` | 问本地 DeepSeek Harness（`dsh headless` 一问一答；多轮由调用方拼历史进 prompt） |
| `GET /screenshot?tabId=` | 截图存 `shots/`，回传文件路径（**网页内容**） |
| `GET /uishot` | **整窗截图**（侧边栏 + 插件面板 + 网页）存 `shots/ui-*.png`——UI 回归验收专用（2026-10-22） |
| `POST /ui {code}` | **外壳脚本**：在 shell 渲染器里跑 JS（开面板 / 读 DOM / 模拟点击），只动浏览器 UI 不碰 guest（2026-10-22） |
| `POST /cookies {cookies[]}` | **Cookie 批量注入**（`tools/chrome-import.js` 用）：把 Chrome 解密出来的 cookie 灌进默认 session，登录态即刻继承 |
| `GET /tools` | **MCP 工具清单**（12 个 `ol_*` 工具，含 JSON Schema）——给非 MCP 调用方做能力发现 |
| `POST /mcp` | **MCP Streamable HTTP 端点**（JSON-RPC 2.0：`initialize` / `tools/list` / `tools/call` / `ping`）|

CLI：`node arcctl.js help`（status / windows / tools / open / little / navigate / eval / snapshot / run / handoff / takeover / shot / uishot / ui / back / forward / reload / close / active / dsh）。
安全边界：只绑 127.0.0.1，等于把控制权交给本机进程；引入第三方插件市场时需把这类能力纳入权限模型。

> **UI 验收工作流（2026-10-22 起）**：`POST /ui` 驱动界面（如 `OpenLoom.run("workbench")` 开面板、
> 点 `.wb-model` 开模型菜单）→ `GET /uishot` 截整窗 → 看图定位问题。**注意**：从被沙箱包裹的
> shell 里启动 Electron 会撞上 `sandbox initialization failed: Operation not permitted`
> （GPU 进程 exit_code=6 后 FATAL 退出），必须 `./start.sh --no-sandbox --disable-gpu --disable-gpu-sandbox`
> 且以前台常驻方式跑；用户自己从 OpenLoom.command 双击启动不受此限。

### 控制面 v2：快照 / 批处理 / 所有权（2026-10-21，借鉴 ego-lite）

对照 citrolabs/ego-lite（Chromium fork + `ego-browser` harness）的三个设计，落到我们的 HTTP 控制面上。
不抄它的闭源引擎，只抄「agent 怎么读页、怎么少来回、怎么不跟人抢」这三件事。

**① 快照 `@N` 引用（`/snapshot`）**

> 2026-11-06 起，快照源已换成无障碍树、引用落地改为 `backendDOMNodeId`（见「控制面 v4」）。
> 下面这段保留原始设计记录 —— 它说明的是「为什么当初要编号」，机制细节已不适用。

- 页面 DOM → 结构化文本：`@3 [input:email] "邮箱" placeholder="you@example.com"`、`@5 [checkbox] "记住我"`、
  `@8 [link] "关于" href=/about`；纯文本块按行输出，不编号
- 引用落地：命中元素打 `data-ol-ref="N"`（页面内属性）；每次快照用 `snapId` 换代，先清旧属性再重打
- 多 frame 合并编号：iframe 内容照收，前置 `── frame: <url> ──` 分隔；引用表记 `frameTreeNodeId` 以便动作路由回原 frame
- 噪声抑制：`aria-hidden`、不可见、空标签不占号；`role=menuitem` 套 `<a>` 这类包装层只留里层
- 上限：默认 200 行（`maxLines` 可调至 800），截断时明确标注
- 实测：必应首页 86 个引用 / 9.3k 字符（≈2.5k tokens），含导航、搜索框、资讯流

**② 批处理 `/run`**
- 一次 POST 跑完整段多步 JS，脚本里这些 helper 直接可用（全部主进程实现，不等页内回调）：
  `snapshot(opt)` `click(target)` `fill(target, value, submit)` `press(target, key)` `text(target?)`
  `waitFor(cond, opt)` `wait(ms)` `nav(url)` `back()` `reload()` `evalJs(code)` `tabs()` `log(...)`
- `target` 两种写法：`@N` 快照引用，或 CSS 选择器（`#out`、`button.submit`）
- 返回值 = 脚本 `return` 的可序列化对象；`logs` 收集 `log()` 输出；出错也返回 200 + `logs` + `error_code`（保留中间过程）
- 引用失效抛 `OL_REF_STALE`：页面跳转/重渲染后旧 `@N` 不猜、直接要求重新快照

**③ 所有权 `handoff` / `takeover`**
- 每标签一个 owner：`agent`（默认）/ `user`
- `handoff` 后：`/run`、`/snapshot`、`/eval`、`/navigate`、`/back·/forward·/reload` 一律 409 `OL_TAB_HANDED_OFF`
  （读也拦：快照等于「看见用户在填什么」，交还期间不该看）
- `/status` 每个标签带 `owner` 字段；`takeover` 收回后一切恢复
- 用途：验证码/登录/支付这类只有人能做的步骤，agent 主动让位而不是干等或乱试

**限制（诚实记录）**
> 前两条已由「控制面 v4」（2026-11-06）解决：动作改走 CDP 真事件、快照改读无障碍树（跨域 iframe 也能读）。
> 这里保留原文是为了留下「当时为什么这么做」的记录。

- ~~动作走合成事件（pointer/mouse 序列）：绝大多数站点够用；Google 系等 `isTrusted` 校验场景需走 `wc-input` 受信注入（已有通道，未接进 helper）~~
- ~~跨域 iframe：快照能读同源；跨域受 Chromium 隔离限制，只能跳过（不报错）~~
- 快照是即时快照，不做「DOM 变更订阅」；需要等待用 `waitFor`

示例（`node arcctl.js run --file task.js`）：

```js
const page = await snapshot()
await fill('@3', 'you@example.com')
await fill('@4', 'password')
await click('@6')                 // 提交
await waitFor('#result')          // 等结果出现，最多 15s
return { text: await text('#result') }
```


## 控制面 v3：MCP 工具面（2026-10-21 落地）

v2 解决了「agent 怎么读页、怎么少来回、怎么不跟人抢」，但接入方式还是「让模型自己写 HTTP」——
每条命令都要记端点、记 body 字段，换个宿主（dsh / Claude / Cursor）就得重写一遍说明。
v3 把控制面直接暴露成 **标准 MCP server**：宿主只认工具名和 JSON Schema，与是谁家 Agent 无关。

**协议实现（`POST /mcp`，Streamable HTTP）**
- 方法：`initialize`（回 `Mcp-Session-Id`）/ `tools/list` / `tools/call` / `ping`；
  `notifications/initialized` 等通知回 **202 无 body**
- `GET /mcp` 回 **405**：不提供服务端→客户端的 SSE 推送流，MCP SDK 客户端按规范自动降级为纯 POST（实测 1.30.1 接受）
- 协议版本：客户端报哪个就回哪个（白名单 `2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05 / 2024-10-07`），
  我们只用 `tools/*`，这几个版本语义一致
- 业务错误（`OL_REF_STALE` / `OL_TAB_HANDED_OFF` / `OL_NO_TAB`）回成 **`isError: true` 的工具结果**（带错误码），
  让模型读到原因自己纠正；只有「未知工具」才走 JSON-RPC `-32602`
- 分发包：`GET /tools` 给非 MCP 调用方（curl / shell 脚本）做能力发现，内容与 `tools/list` 同源（`mcpToolDefs()`）

**内置工具（`ol_*` 前缀，与 Ctrl API 一一对应，实现直接复用控制面函数、不走 HTTP 回环）。
14 个内置 + 插件贡献的若干（见「控制面 v4」与插件契约）**

| 工具 | 作用 | 关键点 |
|---|---|---|
| `ol_status` | 标签清单（wcId / 标题 / URL / owner） | 每次操作前先确认目标 |
| `ol_snapshot` | 页面 → `@N` 引用结构化文本 | `maxLines` 默认 200 / 上限 800 |
| `ol_run` | ⭐ 一次跑完整段多步脚本 | helper 与 `/run` 完全同源（`ctrlRunCode`） |
| `ol_open` / `ol_navigate` | 新开标签 / 当前标签跳转 | 复用地址栏归一化规则 |
| `ol_click` / `ol_fill` / `ol_text` | 按 `@N` 或 CSS 选择器操作与读文本 | 走 CDP 真事件（`isTrusted=true`）；引用失效先按角色+名字自愈，找不到才报 `OL_REF_STALE` |
| `ol_dialog` | 查看/处理 `alert`/`confirm`/`prompt` | 可设 `policy` 为 `auto-accept`/`auto-dismiss`/`manual` |
| `ol_eval` | 页内执行 JS | 单步读取用；多步仍推荐 `ol_run` |
| `ol_screenshot` | 截图 | 回 **image content（base64）**，模型可直接看；同时落 `shots/` |
| `ol_handoff` / `ol_takeover` | 所有权切换 | 闸门同时收在 `ctrlRunCode` 入口（脚本不碰 helper 也会被拦）|

**注册到 dsh（`node mcp-register.js`）**
- 写 `~/.dsh/skill-mcp-manager/registry.json`：`transport: "streamable-http"`、`url: http://127.0.0.1:8787/mcp`、
  **`tier: "eager"`**；写前探测 `/tools` 把 12 个工具的 schema/描述一起存进 entry（dsh 面板不连也能列出工具）
- **tier 为什么必须是 eager（2026-10-21 查证）**：`on-demand` 档要模型先 `mcp_load` 再用 `mcp_call` 转一层，
  工具不直接可见；只有 `eager` 才会在每个会话里注册成原生工具 `mcp__openloom__ol_*`。
  代价是会话建立时 OpenLoom 没开则本会话没有这些工具——补救是模型调 `mcp_load {"name":"openloom"}`
  当场重连并注册（插件 `mcp_load` 对 eager 分支会 `ensureEager` 重挂）
- 幂等 upsert，自动备份 `registry.json.bak-<ts>`；`--eager` 切档、`--remove` 摘除、`--dry` 只看不写
- **改完要重启 dsh web 才生效**（注册表在插件 init 时一次性读入内存；技能目录则是热加载）

**用户入口：`/openloom <一句话指令>`（2026-10-21）**
- dsh 的斜杠命令由 skill 提供：`~/.dsh/skills/openloom/SKILL.md`（user-dsh 根，rank 400，**热加载、改完不用重启**）
- 定位是「自然语言 → 浏览器工具」的**通用分发器**，不枚举命令，而是给模型一套三步法
  （定位标签 → 先快照再操作 → 多步合并进 `ol_run`）+ 意图映射表 + 错误码处置
- 只发 `/openloom`（不带指令）时输出能力说明与示例，不执行任何动作
- 生态含义：任何 MCP 宿主都能挂——dsh 只是第一个；同一个端口既能被 curl 调，也能被 Agent 当原生工具用

**实测（2026-10-21，官方 MCP SDK 1.30.1 客户端连真实 OpenLoom，12/12 通过）**
`initialize` → `tools/list(12)` → `ol_snapshot(@2/@4/@5)` → `ol_fill` → `ol_click 登录` →
`ol_text #out` 拿到 `SUBMITTED:mcp@openloom.dev/false` → `ol_run` 批处理 2ms → `ol_screenshot` 70KB →
`ol_handoff` 后 `ol_run` 被拦（`OL_TAB_HANDED_OFF`）→ `ol_takeover` 恢复。

**边界**
- OpenLoom 没启动时，宿主侧工具调用一律连不上（`on-demand` tier 每次会话首次调用才连，失败即报错，不静默）
- 端口仍是 `127.0.0.1` 直连，无鉴权：本机任何进程都能调（与 v2 同级的信任模型，未变）


## 控制面 v4：无障碍树快照与真事件（2026-11-06）

v2/v3 的读页方式是「在页面里递归 `document.body`，自己判断哪些元素可交互，再 `dispatchEvent` 模拟点击」。
这套思路有三个实测确认的天花板，v4 换个数据源就同时解掉了：

| 旧实现的墙 | 实测事实 | v4 的解法 |
|---|---|---|
| 看不见 Shadow DOM | 一个含 3 个 shadow 控件的页面只输出 1 行，shadow 里的按钮/输入框全丢 | 改读 CDP `Accessibility.getFullAXTree`——浏览器本来就要为读屏软件算这棵树，open/closed shadow 全在里面 |
| `isTrusted=false` | 合成 `MouseEvent` 派发的事件 `isTrusted:false`，Google 系与部分银行站点静默拒绝 | `Input.dispatchMouseEvent` / `dispatchKeyEvent` 发的是浏览器级真实事件 |
| 对话框让整页挂死 | 页面 `alert()` 后连 `Accessibility.enable` 都超时，agent 只看到「莫名其妙超时」 | 接 `Page.javascriptDialogOpening`，自动处理或交给 `ol_dialog` 显式处理 |

顺带的收益是**省一半 token**：同一张必应首页，旧 DOM walk 92 个引用 / 9822 字符，
AX 树 79~162 个控件 / 1503~4662 字符——因为 AX 节点给的是「角色 + 可读名 + 影响操作的状态」，
不是标签名、class、`href` 这类实现细节。

**① 快照：`Accessibility.getFullAXTree`（`/snapshot`、`ol_snapshot`、`run` 里的 `snapshot()`）**

- 逐 frame 取树：不带 `frameId` 只回主 frame（实测 childFrame 里的按钮在主 frame 树里数量为 0），
  所以先 `Page.getFrameTree` 递归拿全部 frame id，再对每个 frame 单独取一次树，合并编号
- 引用落地方式改为 **`backendDOMNodeId`**，不再往元素上打 `data-ol-ref` 属性。
  两个理由：打属性会改页面 DOM，页面自己的框架重渲染一次就抹掉了；而且和页面自己的属性空间打架。
  `backendDOMNodeId` 是浏览器内部编号，不碰 DOM，能被 `DOM.getBoxStrategy` 系列命令直接消费
- 引用表条目 shape：`{ ref, role, name, backendDOMNodeId, frameId }`
- 只有「能点、能填、能读」的角色才拿 `@N`（`AX_REF_ROLES`）；`list` / `navigation` / `form` 这类结构节点
  照常输出但不占号——它们的价值是说明「这一堆控件属于同一组」，不是给 agent 点的
- 噪声过滤：`none / generic / StaticText / InlineTextBox / LineBreak / paragraph / RootWebArea / Ignored / Splitter`
- 状态只报影响操作的：`disabled / checked / collapsed / required / invalid / focused / selected`
- 标题兜底：没标题的页面（`data:` URL、空白页）`getTitle()` 会原样回 URL，那串能有几千字符，
  直接塞进快照等于让 agent 为一行噪声付 token → 超过 120 字符或与 URL 相同时显示 `(untitled)`

**② 引用失效自愈（`ctrlResolveRefLive`）**

页面重渲染一次并不会改变「那个叫 Sign in 的按钮」，但 `backendDOMNodeId` 会变。
要求 agent 整页重来，是把浏览器内部实现细节泄漏到了使用成本上。所以：

1. `DOM.getContentQuads` 能返回 quad → 引用还活着，直接用
2. 报 `Could not find node with given id` → 重新取一次 AX 树，按「角色 + 可读名」找
3. 唯一命中 → 就地替换注册表里的条目，**agent 无感**；多命中 → 才抛 `OL_REF_STALE`（附命中数量）
4. 一个都找不到 → `OL_REF_STALE`，要求重新快照

**③ 点击 / 填充 / 按键：CDP `Input` 域**

- 点击走 `mouseMoved → mousePressed → mouseReleased` 三次，让 hover、`:active`、`pointerdown`
  各个状态都正常走一遍；不用 `clickCount` 技巧
- 填充：先点一下拿真实焦点（有些站点只在真 focus 后才渲染输入框）→ 清空 → `Input.insertText`
- **清空不能用「⌘A + Backspace」**：`modifiers:4` 在 macOS 上不是 Command，实测选不中任何东西，
  新值会被拼在老值后面（`PREEXISTING` → `PREEXISTINGNEW`）。改用 `commands:['selectAll']`，
  那是编辑命令，跨平台语义一致，不依赖修饰键映射
- `Input.insertText` 走「输入法提交」这条路径，中文不会被拆成一串独立按键
- 坐标：`DOM.getContentQuads` / `getBoxModel` 对 iframe 内节点返回的就是**主 frame 视口坐标**，
  可以直接喂 `Input.dispatchMouseEvent`，不用自己做 frame 偏移换算（实测跨 frame 点击命中，`isTrusted:true`）

**④ 对话框：`ol_dialog`**

- 页面弹出 `alert/confirm/prompt` 时，**除了 `Page.handleJavaScriptDialog` 之外所有 CDP 命令都会永久挂起**
  （不是报错，是永远不 resolve）。所以 `cdpSend` 在发命令前先检查挂起队列，非处理命令一律直接抛
  `OL_DIALOG_OPEN`（带对话框类型与消息），让 agent 知道到底发生了什么
- 输入事件有额外一层：页面在 `click` 里调 `confirm()` 时，**那条 `Input.dispatchMouseEvent` 自己也会挂住**
  （事件已送达，但浏览器不再回执）。所以输入事件走 `cdpSendInput`：和「对话框打开」事件赛跑，
  先到哪个算哪个，最多等 1.2 秒。正常点击是 10ms 级别，只有真触发对话框时才走兜底
- 默认策略 `auto-accept`：一个 agent 工具如果弹了 alert 就永久卡死，比多点一次「确定」糟得多。
  需要「看到内容再决定」时用 `ol_dialog` 传 `policy:'manual'`，之后由 `accept:true/false` 显式处理
- 点出来的对话框会记进 `ol_click` 的返回（`dialog: {type, message}`）——否则页面莫名其妙跳转/清空，
  看起来像点错了

**⑤ 顺带修掉的 `/relaunch` bug**

`app.relaunch({ args: process.argv.slice(1) })` 里 `argv[1]` 是 `"."`，那是相对当前工作目录的。
从 Finder 双击启动时工作目录不是应用目录，新实例就找不到应用——表现是「点了重启，应用再也没回来」，
而旧实例已经退出了。改成 `{ execPath: process.execPath, args: [__dirname] }`，并只透传
`--user-data-dir` / `--no-sandbox` 这两个真需要的开关。

**实测（2026-11-06，真实 OpenLoom 实例）**

| 场景 | 结果 |
|---|---|
| open + closed shadow 混合页面 | 5 个引用全部拿到，含 `"closed shadow button"`（DOM 递归完全看不见） |
| 点 closed shadow 里的按钮 | `trusted: true`，页面事件处理函数执行 |
| 填 shadow 里的输入框（中文） | `value: "覆盖测试"`，原值被正确替换不是被拼上 |
| iframe 内按钮（跨 frame） | 快照里有 `@3 [button] "inner button"`，点击后页面收到 `{hit:1, trusted:true}` |
| 引用失效自愈 | 重建 DOM 节点后旧 `@N` 仍能点中（坐标落在新按钮内），agent 无感 |
| `alert` 自动确认 | 页面保持可操作，`dialogs()` 为空，后续 `evalJs` 正常 |
| `confirm` manual 策略 | `ol_click` 返回 `dialog:{type:'confirm', message:'sure?'}`；`ol_dialog` 查看→`accept:false`→页面 `CONFIRM_RESULT:false` |
| 真实必应首页 | 42~79 个引用 / 1503~4662 字符；搜索框 `fill` 成功、`evalJs` 回读一致 |

**边界（诚实记录）**
- 每个 `webContents` 同时只能有一个 debugger 附着：附着期间开真 DevTools 会失败。可接受。
- CSS 选择器只在主 frame 里查（`document.querySelector` 本来也不跨 frame）；跨 frame 必须用 `@N`
- AX 树不包含纯装饰的 canvas/WebGL 内容，也不给文本块的字符级位置；这类场景仍要截图
- 快照仍是即时快照，不做 DOM 变更订阅；要等等页面变化用 `waitFor`

**⑥ 三条让「功能明明做了却报失败」的缺陷（2026-11-06 下午补修）**

v4 上线后 agent 仍然报失败，但 AX 树、真事件、自愈三项逐条实测都是好的。真凶在这三条：

- **外壳能被当成标签操作。** 主窗口自己也是一个 `webContents`，`wcId` 恒为 `1`，
  而且 id 排在所有 webview 之前。`ctrlFindWC` 以前只判 `!isDestroyed()`，于是
  `/eval {"tabId":1}` 拿到的是外壳的 `file:///…/index.html`，`/navigate {"tabId":1}`
  直接把整个应用界面导航去外部站点——**窗口还在、标签全没了**，`/status` 从此永远返回
  `tabs: []`，而 `ol_open` 还在回「✓ 已新开标签」（`open-url-in-new-tab` 已经没人接收）。
  修法：新增 `ctrlIsTabWC(wc)`（必须 `getType() === 'webview'`），`ctrlFindWC` 的显式 id
  分支、活动标签分支、兜底分支全部过这道闸；另加 `ctrlNoTabMsg(id)` 区分「id 不存在」与
  「id 指向的不是标签」，后者直接报出 `type=window`，调用方不必再猜 wcId。
  第二道闸是主窗口的 `will-navigate`：只允许停在 `index.html` 上，其余一律 `preventDefault`。
  正常流程里没有任何地方需要主窗口导航去别处（网页全在 webview 里），可以一刀切。
- **`ol_open` 是 fire-and-forget。** 旧实现发完 IPC 立刻回成功，不验证标签真的建出来。
  修法：`ctrlOpenTab(url, timeoutMs)` 先查 `ctrlShellAlive()`（主窗口 URL 必须匹配
  `/\/index\.html(\?|#|$)/`），发请求后**轮询 webContents 列表，等真出现一个新 webview**
  （最多 4 秒），成功才回 `{ok:true, wcId, url}`，超时回 `OL_OPEN_FAILED` 并提示
  「若外壳已不在 index.html 上，需要重启应用」。`/open` 与 `ol_open` 共用这一条。
- **页面没加载完时快照必然为空。** 这不是 bug，是重站点的正常状态：aramgg 详情页
  `ol_open` 后 13ms 取快照是 `frames:1, refs:0, chars:22`，等 10 秒后同一 tab 变成
  `frames:5, refs:78, chars:2369`。`ol_open` 只保证标签存在，不保证页面加载完；
  调用方要么 `wait`/`waitFor`，要么先看 `ol_status` 里的 title/url 是否已经有值。


## 故障自愈（2026-10-13 落地）

- **安全模式**：`localStorage['miniarc.safeMode']='1'` → 启动为零插件纯净态
  （宿主能力不交接、插件不激活、命令面板无命令组），顶部橙色横幅提示，设置里可关闭。
  两个入口：恢复界面按钮 / 设置界面开关。
- **禁用回滚**：`localStorage['miniarc.disabledPlugins']` 记录禁用名单，注册表在
  initHost 时跳过、渲染层过滤。恢复界面（插件激活/运行/renderPanel 抛错或外壳
  uncaught error 时弹出）一键「禁用出错插件并重载」——即回滚到无故障状态。
- **恢复界面**：错误信息 + 三个动作（忽略 / 禁用出错插件并重载 / 进入安全模式）。
  安全模式下不再触发恢复界面（它本身就是排查环境）。

## 槽位目录（契约声明「哪里可以放插件」，唯一真相源 = registry.js 的 SLOTS）

对齐 dsh「任何位置皆可插件化」：新槽位 = SLOTS 挂号 + 外壳提供挂载点，插件侧零改动。
我们只限制插件能跑的最低要求（manifest 必填字段 + 宿主 API 白名单）。

| 槽位 | 状态 | 说明 |
|---|---|---|
| `grid` | ✅ 可用 | 侧边栏 4×2 插件位（上限 8，空位虚线占位） |
| `palette` | ✅ 可用 | 命令面板「命令」分区，可搜索 |
| `sidebar-panel` | ✅ 可用 | 插件自绘 UI 抽屉（manifest.renderPanel 挂载，AI 工作台已入驻） |
| `status-bar` | 规划 | 窗口底部常驻小件 |
| `page-overlay` | 规划 | 注入当前网页的悬浮 UI |

## 路线图备忘

- [x] 插件契约 v1（2026-10-13，见下节）
- [ ] **Web AI 工作台**（专项优化，后期重点）：AI 侧边栏/工作台与浏览体验深度整合，
      将作为一等公民插件吃满契约（sidebar.slot + ai.tool + content.inject）。
      第一步已落地（2026-10-14）：`ai-assistant` 升级为「问问 dsh」——选中即问 + 页面上下文 + 本地 dsh 接入
      已收敛（2026-10-22）：该插件**整体并入 AI 工作台**（划词即问 → 一次性引用条），
      独立插件与第二套对话面板删除，见「划词即问」节
- [ ] Spaces / 书签 / 布局状态持久化（可考虑 `ctx.storage` 的宿主级扩展）
      —— 书签/历史已可被 Chrome 同步写入 localStorage（2026-10-22），还缺增删改 UI
- [ ] 插件商店（**地基已就位 2026-10-22**：清单外置 + 用户目录 + zip 安装/卸载 + 运行时激活）。
      还缺：远程 registry 换源与签名校验、更新检查、隔离层（第三方脚本与壳层同层 = 当前最大风险）
- [ ] 插件权限强制模型（现在 `permissions` 只是声明）——上架任意三方插件前的硬前置
- [ ] 分层定位（2026-10-13 确认）：Chrome 扩展为「租户通道」（electron-chrome-extensions），
      一等公民是本契约；本项目本质是**做自己喜欢的浏览器**，不追求全量兼容 Chrome 生态

## 插件契约 v1（2026-10-13 落地）

三件套：**声明式 manifest + 槽位 + 宿主 API 门面**。实现于 `plugins/registry.js`，
插件文件放 `plugins/*.js`，启动时自注册（`OpenLoom.register`），外壳就绪后 `OpenLoom.initHost` 激活。

- **Manifest 字段**：`id`（必填唯一）、`name`、`description`、`glyph`（文字图标）、`color`、
  `slots`（占用槽位）、`permissions`（v1 仅声明）、`activate(ctx)`、`run(ctx)`
- **槽位**：`grid`（侧边栏 4×2 插件位，上限 8，空位虚线）、`palette`（命令面板「命令」分区）、
  `sidebar-panel`（插件抽屉）、`toolbar`（PinnedActions 可钉选 action）
- **宿主 API（ctx，唯一通道）**：`getActiveWebview / getAllWebviews / getActiveURL / getTabs /
  getTabContent / openURL / captureActive / notify / storage(get|set，按 id 隔离) /
  on('tab-closed'|'webview-dom-ready'|…)`
- **内置插件**（吃自己狗粮）：`dark-mode`（注入 CSS filter，状态持久化）、`translate`、
  `screenshot`（跨进程 capturePage → 下载目录）、`workbench`（**AI 工作台**：可配置 Web AI 清单 +
  壳层标签共享胶囊 + 双通道上下文注入 + **划词即问**，见「AI 工作台规范」节）
  —— `ai-assistant`（问问 dsh）已于 2026-10-22 删除，能力并入工作台
- **新增插件**：`plugins/` 下建一个 .js，`OpenLoom.register({...})` 即可，
  index.html 加一行 `<script>` —— 零构建、零依赖

## 插件系统 v1 已落地（2026-10-13）
- 内核：electron-chrome-extensions（GPL-3.0，与本项目开源许可一致）
- 已验证加载的本地扩展：Video Speed Controller、I don't care about cookies
- 加载方式：`session.loadExtension(dir)`，扩展源码放在 `extensions/` 目录
- 侧边栏 `<browser-action-list>`：真实扩展图标条（扩展有 popup 时点击弹出）
- Electron 版本要求：>= 35（当前 44.7.0）

## UI 层级规范（2026-10-21 硬性条款）

三层铁律：**侧边栏 > 插件窗口 > 网页**。网页永远最底，侧边栏永远压住抽屉与页面。
实现方式：`index.html` 的 `:root` 定义一套 z 变量，任何新元素只准引用变量，不准写字面量。

| 变量 | 值 | 用途 |
|---|---|---|
| `--z-web` | 0 | 网页（`main` / `#views`，外加 `isolation:isolate` 防 webview 合成层逃逸）|
| `--z-panel` | 300 | 插件窗口（`#plugin-panel` 抽屉）|
| `--z-panel-web` | 310 | 面板内的网页层（工作台引擎室的 `#wb-layer`；转接遮罩已于 2026-11-09 删除）|
| `--z-float` | 400 | 面板内浮层（`#wb-menu` 模型/+ 菜单、返回对话按钮）——**都在面板内，不许越过侧边栏** |
| `--z-sidebar` | 500 | 侧边栏（顶层）|
| `--z-menu` | 700 | 全局右键菜单、命令面板（`#palette` 710）、**锚在侧边栏上的弹出面板**（`#plugbar-cust` / `#toolbar-cust`）|
| `--z-modal` | 800 | 设置 / 恢复界面（`#recovery` +40）；安全模式横幅 720 |
| `--z-toast` | 900 | Toast |

历史坑：`#wb-layer` 原先写死 205「盖过插件面板 200」，一旦换成别的插件面板就反被网页盖住。
新代码禁止再出现 2xx 这种贴脸数值。验收：面板打开时网页不得侵占抽屉区域；侧边栏
在任何模式下（含面板内网页全屏）都不得被遮。

历史坑 2（2026-10-22）：`#plugbar-cust` / `#toolbar-cust` 是 `left:10 / width:300` 的固定面板，
横跨侧边栏 224px，却错用了 `--z-float`（400 < 500），于是整张「自定义插件栏」被侧边栏盖住，
只露出右侧 86px 一条边（✕ 和「恢复默认」）。**判据**：弹出层只要几何上压在侧边栏区域，
就必须 ≥ `--z-menu`；只有完全落在插件面板内部的浮层才用 `--z-float`。

## 浮层隐藏态规范（2026-10-13 硬性条款）
一切抽屉/面板/浮层的隐藏态必须**完全离开可视区域且不可交互**：
- 偏移量必须把 `left` 偏移也算进去（如 `left:224px` 的抽屉需 `translateX(calc(-100% - 230px))`，只写 `translateX(-105%)` 会漏出 206px）
- 隐藏态一律加 `visibility:hidden`（transition 延迟到动画结束），防止残影挡住下层内容或劫持点击
- 验收方式：关闭后 `getBoundingClientRect()` 不得与任何常驻 UI 区域相交

## UI 图标规范（2026-10-13 硬性条款）
- 全部系统 UI 图标走 index.html 内 `ICONS` 注册表 + `icon(name, size)`：Lucide 风格 24 网格、stroke=currentColor、stroke-width 2、圆角端点
- **禁止用 emoji / Unicode 字符当界面图标**（渲染不一致、不能跟随主题变色）
- 新增图标：往 ICONS 加一条 path 即可；插件自己的身份 glyph（chip 字符）不受此约束

### 图标注册表（对照检查用，与 index.html ICONS 同步维护）

| name | 图形 | 使用位置 | 尺寸 |
|---|---|---|---|
| `chevron-left` / `chevron-right` | 后退 / 前进 | 工具栏、小窗工具栏 | 15 |
| `rotate-cw` | 刷新 | 工具栏 | 15 |
| `x` | 关闭面板 ✕ / 停止加载（叠加在刷新位） | 各浮层、工具栏 | 14 |
| `plus` | 新标签页 | 侧边栏「新标签页」 | 14 |
| `settings` | 设置 | 工具栏、命令面板 | 15 |
| `columns` | 分栏 | 工具栏、命令面板 | 15 |
| `x` | 关闭面板 ✕ | 各浮层 | 14 |
| `monitor` / `globe` / `puzzle` / `grid` / `shield` / `info` | 设置导航 | 设置左栏 | 15 |
| `user` / `key` / `zap` / `sun` / `search` / `compass` | Chrome 设置二级导航 | 设置左栏（Chrome 分组） | 15 |
| `download` | 从 Chrome 同步资料 | 软件设置引导卡、Chrome 设置·你与 OpenLoom | 18（卡内） |
| `chevron-right` | 插件详情展开 | 插件页每行 | 13 |
| `store` / `folder` / `trash` / `external` / `refresh` / `check` | 商店与插件操作 | 插件页、商店页 | 13 |
| `alert-triangle` | 加载失败兜底页 | 主窗、小窗 | 44（独立 SVG） |
| `bot` | AI 工作台 | 工具栏、grid 插件位、命令面板、面板 header、设置导航（**图标一致性条款：插件声明 icon 后全 surfaces 统一用它，文字 glyph 仅兜底**） | 15 |
| `sliders` | 自定义工具栏 | 命令面板（工具栏无常驻按钮，仅右键进入） | 15 |
| `clipboard` | 复制上下文 | 工作台面板 | 12 |
| `at-sign` / `grip-vertical` | @添加 / 拖拽把手 | 工作台面板、定制浮层 | 12 |
| external-link（内联） | 在主窗口打开 | 小窗工具栏（提升） | 14 |

尺寸约定：工具栏/命令面板 15px、设置导航 17px、行内小图标 14px；一律 `stroke="currentColor"` 继承文字色。

### 插件身份图标（2026-10-23 补，yanhao 报「DSH 没撑满格子、设置里没应用图标」）

**根因不是某张图没做好，是图标从来不是必填项**：manifest 里 `img` / `icon` / `glyph` 三选一无人管，
各处渲染又各写一套（grid 认 img、设置页只认 icon、工具栏自己拼），于是同一插件在不同 surfaces 长得不一样。

规则（新增插件必须照做，评审看这条）：

1. **一个插件 = 一枚图标**，声明在 manifest：`img`（品牌位图，自带底色的真实 logo）>
   `icon`（`ICONS` 里的系统 SVG，写在色块上）> `glyph`（文字兜底，只给第三方没图的）。
   **2026-10-23 yanhao 加严：声明了槽位就必须交 `img` 或 `icon`**，`glyph` 不算合规；
   最低可接受标准是设置页那枚 20px 图标。`OpenLoom.register()` 现在打 `console.error` +
   标 `_iconMissing`，设置页该行常驻红色「缺图标」徽标。完整条款见 `PLUGIN-SPEC.md` §2。
2. **只允许一个渲染出口**：`pluginIconHTML(p, size)`。禁止任何地方自己拼 `<img>` 或 glyph 双份。
   现有调用点：插件格、命令面板、插件抽屉标题、插件设置页、设置·扩展、工具栏定制列表、右键菜单 chip。
3. **尺寸契约**：格子内 **28**（格高 32，四周 2px 呼吸）、列表/设置行 **20**、行内/菜单 **18**。
   位图必须给固定盒子 + `object-fit: cover`，否则在 flex 里会被压扁；这也正是「DSH 没撑满」的原因。
4. **位图要求**：正方形、墨迹铺满画布（不要大片透明/白边）、≥128px。
   `assets/whale.png`（460 方图，鲸鱼只占 60% 高、白底不透）就是反面教材，
   已重制成 `assets/whale-icon.png`：四边泛洪去白底（保留鱼腹内部的白，不能一刀切阈值）→ 裁到墨迹 →
   补成正方形 → 256px，墨迹占宽 93%。
5. **第三方图标**直接复用上游原生资源（LaterOn 用 `vendor/lateron/icon128.png`），
   不要借系统图标凑身份——`bookmark` 曾让 LaterOn 顶着一个「书签」图标，用户认不出是谁。

新增的图标：`moon`（网页深色）、`languages`（翻译）、`image`（截图）——这三个插件此前只有文字 glyph。

## 应用图标（2026-11-04 重制，yanhao 报「方形 logo 与 macOS 格格不入」）

### 根因：不是画得不好，是没有 alpha 通道

原 `assets/OpenLoom.png` 是 1024×1024、PNG **colortype 2（RGB）**，四角像素不透明浅灰
`(201~224)`。macOS 的 Dock 里没有「圆角蒙版」这一步——系统直接按 alpha 合成，所以一张
RGB 铺满的图永远是一个**实心方块**，无论里面画什么。`OpenLoom.icns` 的 11 个切片同样
全是 colortype 2，`assets/web/*` 四张也一样。**四份资源、同一处缺陷。**

几何上原图其实没大问题：去掉烘焙在图里的投影后，盘面 850~856 见方、位于 `(102,102)`，
占画布 83.0%——和 Apple 的 82.8% 几乎一样。所以要修的只有三件事：**补 alpha**、**去投影**、
**居中**（原图中心偏右下约 15px）。

### 目标几何：量出来的，不是抄的

用 `iconutil -c iconset` 抽出系统 app 的 icns，量 `icon_128x128@2x.png`（256px）：

| 来源 | body 占画布 | 圆角 r / 边长 | 备注 |
|---|---|---|---|
| `/System/Applications/{Notes,Music,Maps,Calculator,Photos}` | **82.8%** | **21.7%**（n=2.0 标准圆，RMSE 1.36px） | 五个 app 完全一致 |
| QQ / Obsidian / IINA / NeteaseMusic | 80.5~82.4% | 21.4~23.0% | 第三方跟得很齐 |
| **本图标（新）** | **82.71%**（847/1024） | **22.4%**（r=190 / body 848） | 取 Apple 与第三方的交集 |

**是标准圆不是 squircle**：对系统图标做 superellipse 拟合，n=2.0 才收敛，n=2.5/3 的残差明显更大。
r 比值 22.5% 落在 21.7%（系统）与 23.0%（QQ）之间，观感上和邻居齐平。

### 生成流程（本机无 Pillow / ImageMagick，全部手写 Python）

`/usr/bin/sips -s format bmp` 转 24bpp BMP → 自己解 BMP → 四边洪水填充去背景
（`BARRIER=26`，**保留玻璃盘内部的浅色**，不能一刀切阈值）→ 用 `AM` alpha matte 得软边 →
裁 850 见方 → 缩到 848 居中 → 套 r=190 圆角蒙版 → 自己写 zlib + PNG（colortype 6）落盘。

踩过的四个坑（**别重试**，都试过且都不可信）：
1. 「最陡梯度」定盘边缘 → 玻璃质感内部本身有强梯度，四次拟合出 r=124/152/158/216 自相矛盾。
2. 圆形弧拟合圆角 → 原图圆角是**渲染出来的近似圆角**，四角半径 125~254 各不相同，不可反推。
3. 背景逐像素反解 → 渐变本身有噪声和光晕（残差 p95=38.9），只能做阈值 mask。
4. 用 alpha 覆盖率（60.0%）和 Apple 的 82.8% 对比 → **两个指标不同源**，不可直接比。

### 三平台各走各的通道（`main.js:275-284`）

```js
const APP_ICON_PATH = path.join(__dirname, 'assets', 'OpenLoom.png')
const APP_ICON_ICO  = path.join(__dirname, 'assets', 'OpenLoom.ico')
const APP_ICON = { icon: process.platform === 'win32' ? APP_ICON_ICO : APP_ICON_PATH }
```

- **macOS**：`app.dock.setIcon(APP_ICON_PATH)`（`main.js:2471`，dev 模式下改不了 Electron 本体图标，Dock 可以）
- **Windows**：窗口 `icon` 用 `.ico` —— **多尺寸内嵌是关键**，让系统自己挑 16/32，
  比拿 1024 现缩清楚得多。7 个尺寸：`16/24/32/48/64` 走 **DIB(32bpp + AND 掩码)**，
  `128/256` 走 **PNG**（Vista+ 全支持，体积小）。小尺寸用 DIB 是因为个别 Windows 外壳版本
  对 PNG 压缩的小图标处理不一致。
- **Linux**：同 macOS，用 png。

### 其余产物

| 文件 | 尺寸 | 说明 |
|---|---|---|
| `assets/OpenLoom.png` | 1024 RGBA | 主图，Dock / Linux 窗口 |
| `assets/OpenLoom.icns` | 10 切片 | `iconutil` 从 iconset 打，仍留作将来打包 |
| `assets/OpenLoom.ico` | 7 切片 | Windows 窗口图标 |
| `assets/web/apple-touch-icon.png` | 180 **不透明** | iOS 会把透明区涂黑，**刻意 flatten 到白底** |
| `assets/web/favicon-{48,32,16}.png` | 对应尺寸 | 走 alpha，标签页背景是壳层色 |

favicon 引用在 `index.html:8-11`、`little.html:6`，**路径不变**，只换文件内容。

### 验收

- 全部资源 `colortype 6`（RGBA）；`apple-touch-icon` 最小 alpha = 255（不透明）
- 主图 alpha bbox `(88,88)-(934,934)` = **847×847**，内边距 `L88 R89 T88 B89`（严格居中）
- 圆角实测拟合 `r=200.5px`、`r÷边长 23.67%`（按 alpha≥128 的弧点最小二乘，rmse 2.1px）；
  与目标蒙版解析几何逐行比对 mean err **1.74px**、max 4px —— 差异来自 4×4 超采样把
  「半透明边」也算进了弧点，蒙版本身是精确的 `BODY=848 / RAD=190`
- 抗锯齿：全图 `0 < alpha < 255` 的软边像素 **55871** 个（改超采样前逐像素 0/1 时圆角是硬阶梯）
- `iconutil -c iconset` 能解回 11 个切片、`sips` 能读 `.ico`（256×256 colortype 6）
- 与 Notes/Music/Maps/Calculator/Photos 并排渲染成 Dock 行，圆角与占比肉眼齐平

## 字重与字号规范（2026-10-13 硬性条款）

字体栈全项目统一：`-apple-system, "SF Pro Text", "PingFang SC", sans-serif`。

**字重四档，禁止新造中间值（如 550/650）**：

| 字重 | 用途 | 典型位置 |
|---|---|---|
| 700 | 页面级标题、强引导 CTA | 恢复页「网页无法加载」、插件 chip 字符 |
| 600 | 区块标题、卡片标题、开关标签 | 面板 header、设置分组、标签 title |
| 500 | 当前态强调、按钮次强调 | 导航选中项、命令面板选中行 |
| 400（默认） | 正文、列表、次要信息 | 地址栏、搜索结果、说明文字 |

**字号梯度（Apple HIG 节奏）**：

| 字号 | 用途 |
|---|---|
| 15px | 浮层标题 |
| 14px | 主要交互行（标签、导航项） |
| 13px | 正文默认（地址栏、按钮、列表） |
| 12px | 次要 UI（小窗地址栏、说明） |
| 11px | 辅助信息（sub 描述、面包屑、徽标） |
| 10px | 极小角标（慎用） |

**颜色配套**：主文字 `#1d1d1f`，次要 `#6e6e73`，弱化 `#a0a0a6`，主题蓝 `#0a84ff`。
新 UI 落地前对照本表检查；发现越档值（550/650、16px 正文等）视为违规。

## 通道分工规范（2026-10-13 业务逻辑，对照 Arc）

三个通道各司其职，新功能不得混淆入口：

| 场景 | 通道 | 实现 | 验收 |
|---|---|---|---|
| **其他 App 点链接**（微信/邮件/终端 openURL / 命令行带 URL 再启动） | Little Arc 小窗（入站临时阅读，不打断主工作区） | `app.on('open-url')` + `second-instance` argv → `openLittle`；Ctrl API `/little` 保留给 Agent | macOS 系统设置选 OpenLoom 为默认浏览器后点链接弹小窗 |
| **主窗口不提供手动小窗入口**（2026-10-14 收窄，对齐 Arc：小窗只属于外部世界） | 工具栏无按钮、命令面板无命令 | little-btn 已移除 | 主动探索→新标签，对照→分栏，小窗只能被外部唤起 |
| 小窗看完想留下 | 主窗新标签（「在主窗口打开」提升） | 小窗工具栏提升按钮 → IPC `little-promote` → `open-url-in-new-tab` + 关小窗（提升场景不重复留痕） | 点击后主窗多一个标签、小窗关闭 |
| 小窗关闭后 | 侧边栏「小窗看过」留最近 6 条（URL+标题，localStorage 持久化），点击重开、可单条移除 | `little-report` 回报 → `closed` 时发 `little-closed` → 主窗 `renderLittleTraces` | 关掉小窗，侧边栏出现记录，点击能在新标签打开 |
| 网页内 `target=_blank` / `window.open` | 主窗新标签（小窗内则原地打开） | `setWindowOpenHandler` → `open-url-in-new-tab` | 不弹新 OS 窗口 |
| 地址栏输入回车 | 当前页跳转（分栏时作用于聚焦栏） | `navigate()` → `activeWvOf(activeTab)` | 搜索词走必应 |
| 点进地址栏 | **整条全选**（直接打字即替换） | `urlbar` 的 `mousedown` → `preventDefault` + `focus()` + `select()` | 从别处点进来一次全选；已聚焦后再点不回全选 |
| 地址栏 ⌘/Ctrl + 回车 | **新标签**（主动探索） | `navigate(inNewTab)` | 不覆盖当前页 |
| 命令面板回车 / 书签 | **新标签** | `palEnter` / execItem | 同上 |
| ⌘T / 中键 / 新标签页按钮 | 新标签 | createTab | — |
| **同屏对照**（视频+笔记、文档对比、边查边写） | 分栏（用户手动发起，绝不自动触发） | 工具栏 `columns` 按钮 / 命令面板「分栏模式」；第二栏给起始页自选，不复制当前页 | 分栏属于标签状态，可拖分隔条 |
| **分栏的栏 = 真标签**（2026-10-14 对齐 Arc，2026-10-15 完善闭环） | 第二栏在侧边栏父行下缩进呈现，有标题/favicon；点击聚焦 → 地址栏/后退/前进/刷新跟随聚焦栏；✕ 单独关一栏（页面销毁）；**取消分栏（分栏按钮再点一次）→ 第二栏升格为正常标签，出现在主标签正下方，不销毁**；**拖标签悬停另一标签上方 → 蓝色呼吸脉冲动效指示，悬停 650ms 自动组成分栏，Drop 立即触发，完成后宿主行闪烁确认** | `makePane2` / `focusPane` / `closePane2` / `unsplitToTab` / `moveToSplit` / `doCompose` | 拖 A 到 B 上见脉冲→成两栏；取消分栏后子标签出现在主标签下方 |
| **持久视图层：分栏只是排版**（2026-10-15，零 reparent 铁律） | 每个 webview 是 `#views` 直接子节点，**一生只挂载一次**（createTab/toggleSplit 各一次）；升格、并入、分隔条拖动只改 CSS 几何（left/width）与记录归属——**不搬 DOM、不 reparent、页面永不刷新**，滚动/表单/SPA 状态全保留；事件用 `roleOf()` 动态解析角色（主栏/第二栏/独立标签），一生只绑一次；分隔条全局唯一常驻（`splitDividerEl`），显隐与位置由激活标签分栏态决定 | `bindViewEvents` / `roleOf` / `syncVisibility` / `applyLayout`（纯几何） | 升格前后页面状态原样保留；历史教训：曾因 reparent 销毁旧 guest 触发 ext-close-tab 误杀升格标签 |
| 命令面板搜索「分栏 / 设置」 | 内置命令直达 | BUILTIN_CMDS（columns / settings 图标） | 插件命令同列「命令」组 |

## 工具栏可定制规范（2026-10-14，逆向 Chrome PinnedActions 模型）

逆向证据（Chrome 155 二进制）：数据层 pref `toolbar.pinned_actions`（有序 action id 列表）+
`PinnedToolbarActionsModel` 监听；未钉 action 收进溢出菜单（`overflow_button`）；定制 UI 在
Customize Chrome 侧边栏（`side_panel.customize_chrome.mojom.CustomizeToolbarHandler`），
拖入/拖出（Pinned/Unpinned）+ 排序 + divider + reset；「设置-外观」只管主题/主页按钮/书签栏，
**不管图标增删**。

- **Action 注册表**：工具栏上每个按钮 = 一个 action（id/icon/title/handler）。
  内置 action（back/forward/reload/split/workbench…）与插件按钮 action 同池。
- **钉选状态 = 唯一真相源**：`localStorage["miniarc.toolbar.pinned"]` = 有序 id 数组；
  渲染层只读它，插件安装后进「可选池」不上栏，钉了才出现。
- **溢出**：未钉 action 不建常驻按钮，由命令面板承担 overflow 角色（对齐 Chrome 的
  overflow 菜单语义，已有基建直接复用）。
- **定制入口**：**只有右键工具栏**（2026-10-15 yanhao：删掉常驻「自定义工具栏」按钮，
  命令面板命令保留承担 overflow 语义）→ 浮层拖拽面板（拖入拖出 + 拖排序 + 恢复默认），
  同一交互不改设置页。
- **刷新/停止叠加（2026-10-15）**：聚焦栏加载中 → 刷新位显示「停止加载 ✕」，点击停止；
  空闲恢复刷新。按钮图标/行为由 `updateReloadBtn()` 随 did-start/stop-loading 与标签切换驱动。
- **打开态（2026-10-15）**：工具栏按钮对应的抽屉面板（如 AI 工作台）开着时按钮灰底
  （`.on`），再点一次即关闭——工具栏按钮是面板的唯一开关语义。
- **验收**：拖动排序后重启顺序不变；删光后仍有恢复默认入口；插件按钮可钉可拔。

## AI 工作台规范（2026-10-14，逆向 Chrome GLiC 映射）

逆向证据：GLiC 侧边栏 = 本地壳容器 + 远程 web app `gemini.google.com/glic`；
`glic_cookie_synchronizer` 同步登录态；标签共享 = pin/bind 模型（`kGlicUnbindOnClose`）；
上下文 = 标题/URL/favicon 活态 + 正文提取 + 截图；深度桥 `chrome.glicPrivate`
**白名单仅限自家页面**——三方工作台没有内部 API 通道。

- **壳层统一分享条（硬性条款）**：「正在分享 X 标签页」指示条 + @添加 + 解绑 UI
  **做在工作台 webview 外面的壳上**，任何工作台（dsh/Claude/ChatGPT/Gemini）看到
  和操作的都是同一套；上下文注入通道可以有差异，呈现绝不不一致。
- **登录复用**：工作台 webview 复用主 session partition，Cookie 天然共享，
  登录一次永久生效（Chrome 需要 cookie synchronizer，我们架构上免了）。
- **Chrome UA（硬性条款，2026-10-15）**：工作台 webview 必须设置
  `useragent = navigator.userAgent 去掉 Electron/x.y.z`——ChatGPT/Cloudflare 拒绝
  Electron UA（「无法加载你的账户」）。
- **持久 webview 层（硬性条款，2026-10-15）**：工作台 webview 创建后**永不销毁、永不
  reparent**（reparent = 重载 = 会话丢失），住固定层 `#wb-layer`（z 205，盖面板 200、
  让位命令面板 300 / 定制浮层 500 / 恢复界面 600），面板打开时 rAF 把 slot 精确贴到
  host 区，关面板只 display:none。切 pill / 关面板 / 重启后（session 落盘）会话全保留。
- **上下文自动注入（2026-10-15）**：三方工作台的上下文是**自动**填进 AI 输入框的
  （选择器：`#prompt-textarea` / ProseMirror / `.ql-editor` / 通用 contenteditable /
  textarea），**仅当输入框为空**才填，绝不覆盖用户输入；触发点 = 绑定变化 /
  绑定标签导航（延迟 1.2s 等正文）/ 切激活标签 / 面板打开 / 签名变化的周期检查。
  签名 = 绑定标签 url+title，没变不打扰。「复制上下文」按钮只做兜底。
- **一键直达 + 小窗登录（2026-10-15）**：设置 · AI 工作台每行提供「直达」（主窗新标签打开）
  与「小窗登录」（Little Arc 打开该工作台完成登录，关小窗即返回——登录态与主窗共享）。
- **槽位目录可管理（2026-10-15）**：设置 · 槽位目录逐槽列出当前入驻插件，带就地启停开关。
- **绑定 = pin/bind 模型**：绑定标签列表随工作台状态持久化；被绑定标签关闭自动解绑；
  绑定标签的标题/favicon 活态刷新进分享条。
- **上下文注入双通道**：
  - 自有工作台（dsh）：一等公民桥 API，活态标签数据 + 正文 + 截图直供；
  - 三方工作台：降级通道（注入输入框 / 剪贴板），用户无感，呈现同上。
- **代操作（Actor）后置**：Ctrl API `/eval` 已是地基，暂不进 v1。

## 久置标签释放规范（2026-10-16，白名单制）

背景：Electron 占用的大头是每标签一个 guest 渲染进程（50–150 MB/个），不是壳本身。
方案（yanhao 提案）：**不搞一刀切，按角色授权**——后台标签闲置超阈值释放 webview，
白名单角色永不释放。点标签即按留档 URL + opts 重建，语义等价「新的一生」。

- **阈值**：`localStorage["miniarc.unload.minutes"]`（分钟，0 = 完全禁用），默认 30；
  扫描器每 60s 一轮。
- **白名单（keepAlive）三条授予路径**：
  1. 标签右键「设为常驻 / 取消常驻」（用户手动，u-menu 统一菜单）；
  2. 插件契约 `ctx.setKeepAlive(tabId, keep)`（插件给持久角色申报，如未来 Web AI 工作台标签）；
  3. `createTab(url, space, { keepAlive: true })`（开标签时直接声明）。
- **豁免**（除白名单外）：活动标签、分栏标签（pane2 存在时整组豁免）、加载中的标签。
- **AI 工作台豁免说明**：工作台 webview 住 `#wb-layer`（非标签通道），本就永不释放，
  与本机制天然无关；未来「Web AI 工作台」做成标签时走路径 2 申报。
- **重建铁律**：复用 `t.opts`（preload shim / webpreferences 一一对应）、事件重绑
  bindViewEvents、wcId 重新登记——与 createTab 同一套顺序铁律（先换记录再挂载）。
- **视觉**：已释放标签标题淡出斜体（`.tab.unloaded`），悬停提示「点击即恢复」；
  释放时 toast 汇总播报。
- **守卫**：所有摸 `t.wv` 的通用路径（syncVisibility / applyLayout / closeTab /
  命令面板搜索 / getTabs / getTabContent / navigateTab）必须判空——unloaded 标签
  `t.wv === null`，URL 用留档 `t.url`。
- **新增事件**：`tab-unloaded`（释放，插件解绑资源）/ `tab-rebuilt`（重建）。
- **验收**：释放后点标签原址恢复；常驻标签躲过扫描；阈值设 0 完全禁用。

## AI 工作台 · 源文件上传通道（2026-10-20，替代文字注入的首选路径）

背景：文字注入（injectInput）三方站静默失败率高（输入框非空 busy / 未加载完 no-input 都不报错），
且 2500 字摘录信息损失大。yanhao 提案：不搞文字，**把网页源码当附件直接传给 AI**。

- **为什么必须主进程发事件**：Google 系页面所有合成事件（click / drag / DataTransfer drop）
  全被 `isTrusted` 校验拦死，guest 内 JS 三连拒（实测）。唯一通路 =
  `webContents.sendInputEvent`（主进程 `wc-input` IPC → preload `sendWCInput` → 宿主 ctx），
  它发出的事件 `isTrusted=true`。
- **四步编排（workbench.js pushAsFile）**：
  1. guest 补丁 `HTMLInputElement.click/showPicker` 为 no-op（**阻止原生文件对话框弹出**）；
  2. 真实点击「上传和工具」按钮（aria 匹配）→ 菜单开 → **文件 input 随菜单挂载**
     （Gemini 的 input 是按需挂载的，平时 DOM 里没有；无需点菜单项——「文件」项无 aria、
     多语言文本匹配脆，直接操作 input 更稳）；
  3. DataTransfer 塞 `new File([整页源码], '标题.html')` → 派发 change
     （input 的 change 监听不校验 isTrusted）→ 附件芯片出现；
  4. 真实 Escape 收菜单 + 还原补丁。
- **容错**：首轮 3.6s 轮询拿不到 input → Escape 归零菜单态 → 重新补丁再点一轮（菜单是
  toggle，状态不确定时先归零再点才确定）。任一步失败 → 回退文字注入（injectInput 保留）。
- **调试**：`window.__wbUploadTrace`（api.trace()）记录 srcs/A/click/B 各步结果。
- **dsh 例外**：仍走 `window.__MINIARC_CONTEXT` 桥（dsh 端尚未做接收插件，桥通了没人读，
  等 dsh 端实现后再验收）。
- **教训**：guest 内合成事件自动化 Google 系页面此路不通；探针中间插轮询会把「菜单开着
  input 才在」的瞬态打散——编排必须一气呵成。

## 原生驾驶舱 + 引擎转接架构（2026-10-20，yanhao 提案）

定位反转：**原生前端是驾驶舱，模型是引擎室**。免费模型走网页端（共享 cookie 登录态，
数据无感转接）；付费模型走自定义端（本机 DeepSeek Harness / 自建 API 网关）。内嵌 webview 从「界面」
降级为「引擎室零件」，三方站改版只修转接层，驾驶舱永远不碎。

- **布局（v2，2026-10-21 复刻 Gemini 对话页）**：`wb-msgs`（滚动容器，挂宿主自绘
  overlay 滚动条）> `wb-flow`（内容层，重绘只清这层）；空态 `wb-hero` 渐变标题 + 建议胶囊；
  底部 `wb-dock` = 胶囊 composer（textarea + `+` 菜单 + 模型下拉 + 黑色发送钮）+ 免责声明。
  **气泡规则**：用户消息右对齐浅蓝灰圆角块（#f0f4f9），AI 回答无气泡铺满 + spark 图标。
  **入口收敛**：原来的复制上下文 / 刷新共享 / 引擎行 / 查看网页 toggle 全部收进 `+` 菜单
  与模型下拉，面板里不再有多余横条（这是「模块割裂」的根因）。
  会话历史按引擎存 `miniarc.plugin.workbench.chat`（各 60 条封顶）。
- **三引擎适配器**：
  1. `dsh`：主进程 spawn dsh headless（IPC `dsh-ask`，一问一答）；
  2. `gw`：主进程 fetch 网关 SSE（IPC `gw-chat`，chunk/done 转发 shell；流式渲染 + 光标）；
     key 只从 userData/mini-arc-keys.json 读（仓库外，权限 600，绝不进仓库/前端）；
  3. `gemini-web`：上传源码（pushAsFile 编排）→ execCommand 填问题 → 真实点击发送 →
     DOM 轮询抓回复（350ms diff，稳定 4 轮完成），渲染回驾驶舱。
- **上下文半黑箱规则**：绑定标签在「发送时」附上——API 引擎拼进消息
  （标题+URL+源码截 120K），网页引擎走上传编排；失败回退拼文本。UI 只显示轻量芯片。
- **绑定全局化**：bind.all 单键（驾驶舱的上下文选择跨引擎共用），旧 bind.* 弃用。
- ⚠️ **sendInputEvent 铁律（2026-10-20，已被 2026-11-09 的 CDP 通道取代，见下节）**：
  真实点击只路由给「真在屏上」的 guest——visibility:hidden / -9999px 屏外 / opacity:0
  三种隐藏态全部静默丢事件（三连实测）；窗口被其他 App 遮挡时整个 guest 输入路由停摆。
  当时的解法是「驱动前 focusWindow + slot 原位可见 + 品牌遮罩盖住」。**这条限制只对
  `sendInputEvent` 成立**：换成 CDP `Input.dispatchMouseEvent` 后，屏外 + opacity:0 的
  guest 照样能点进去，于是摆位与遮罩全部删除。
- **busy 闸门**：生成中禁重复发送（探针注意：旧循环未结束会让新 send 静默丢弃，
  读数前先等 send.disabled 解除）。
- 验收：dsh 链路通（账号欠费另说）/ 网关流式通（"1+1等于2。"）/ gemini-web 全链通
  （上传 B:ok1 + 真实回复"这是一个微软必应…首页页面。"）。

### 版式返修（2026-10-22，真机截图逐条验收）

用 `/ui` + `/uishot` 对着真机屏幕改，修掉三处真实缺陷：

1. **「查看网页」白屏**：`setViewWeb(true)` 原来取 `pageId = curEngine==='gemini-web' ? 'gemini' : curId`，
   新会话从没点过 pill 时 `curId = null` → `showWorkbench` 直接跳过 → 只剩白板（pills 也不渲染）。
   兜底顺序改为 **引擎对应页 → 上次页 → 列表第一页**，一个都挑不到就干脆不进该模式。
2. **pills 行换行成第二条横杠**：实测 tabs 宽 360，四个 pill 已占 269 + 间距 18，再加 83px 的
   「返回对话」→ 溢出换行，页面区上方凭空多一条。改法：`wb-tabs` 单行横滚（`nowrap + overflow-x`，
   pill `flex-shrink:0`），**返回按钮移进面板 header**（在 `.pp-body` 之外，天然避开面板内
   webview 的合成层），与 ✕ 同排。
3. **顶部独立分享条**：`renderShare()` 还在画一条 `wb-share` 横条，和 composer 里的附件芯片重复
   「顶上一横条 + 底下一块」。改为 `renderShare()` 只同步 composer 的附件行，`wb-share` 永久 hidden
   （旧实现留作 `renderShareLegacy`）。

细节统一：用户气泡圆角改全 20px（去掉 iMessage 尾巴）；页面引用从「emoji + `<br>`」改为
`.wb-ctx` 一行灰标签（线性 SVG 链接图标，不再让每条消息多出一个空行）；`wb-flow` gap 16→14、
上内距 18→16；hero 标题 22→24px；pills 行加 12px 左右内距（此前贴着面板左边缘）。

> **教训**：「模块割裂」不是配色问题，是**同一种信息出现了两个载体**（分享条 vs 附件行、
> 引擎 pill vs 返回按钮）。加功能时先问「这条信息现在有没有地方显示」。

### 版式 v4：删掉「查看网页」+ 共享胶囊 + 页面摘要（2026-10-22，yanhao 定稿）

**① 内嵌看网页 → 在网页中打开。** 「查看网页」把引擎室 webview 摊在插件面板里，既挤又会
跟合成层打架，交互还不如普通标签。整个模式删除（`setViewWeb` / 返回按钮 / pills 行 /
`showWorkbench` / `syncRect` / rAF 跟随，约 300 行），换成菜单里的「在网页中打开」：
`ctx.openTab(引擎页 URL)` —— 共享 cookie，登录一次工作台也生效。引擎室 webview 永远在屏外
（2026-11-09 改走 CDP 点击后，连「驱动那几秒」也不必再占位了，见「引擎室常驻屏外」节）。

**② 共享状态 = 对话框上方一枚胶囊。** 「共享 N 个标签页 / 共享页面」，点开是全部标签的
勾选列表（可连续勾选、「全部取消共享」）。取代了顶部分享条 + composer 芯片行两套重复表达。

**②b 胶囊有总开关（2026-10-22 追加，默认开）。** 设置 · AI 工作台 · 标签共享里的
「共享胶囊」开关，键 `miniarc.plugin.workbench.ctxPill`（`'0'` = 关）。关掉是**三重生效**：
胶囊 `display:none`；`ctxBlockForPrompt()` 直接返回空（页面摘要不再随问题附上）；
发送时的 `attaches` 也清空。已勾选的标签**保留**在 bindings 里，重新打开即恢复——
开关只切「用不用」，不做破坏性清理。设置页写 `localStorage` 后 `hostEvents.emit('workbench-ctx-changed')`，
插件监听它即时显隐，不需要重载外壳（实测：开 → 摘要 662 字，关 → 0 字）。

**③ 页面上下文 = 结构化摘要，不是整页源码。** 旧路把 120K~1.5MB HTML 拼进 prompt，网页
引擎还得走「补丁 input → 真实点击 → 塞 File」的上传编排。现在 `main.js: olDigestProbe` +
IPC `tab-digest` 在页面里就地提炼：主容器按「正文分数 = 纯文本 − 链接文字」挑，
噪声选择器（nav/navbox/catlinks/语言列表/相关阅读/分享/广告）与**链接密度 > 55% 的块**直接丢，
保留标题层级 / 列表 / 表格 / 代码，封顶 ~6K 字。实测维基「网页浏览器」：源码 ~200KB →
摘要 6.0K 字，语言列表与分类不再污染正文。

**④ 与 ego lite 对齐的定位**：ego 的「同步 Chrome」是**首次启动一次性迁移**（README 原话
"asks whether to migrate your Chrome data"），不是实时同步；本质是 Chromium 自带 importer。
OpenLoom 走 `tools/chrome-import.js`（零依赖只读搬运，见下节）。

### 版式 v5：菜单梳理 —— 模型清单唯一真相源（2026-10-22，yanhao 定稿）

**① `+` 键撤掉。** 它自己说不清用途（菜单里是「选择共享标签页 / 复制上下文 / 在网页中打开 /
新对话」四件互不相干的事），而四件事现在各有归属：共享胶囊、`/snapshot`、设置页每行的
「小窗登录 + 直达」、面板标题栏的「新对话」。**一个点开又退出去的空菜单，比没有这个按钮更糟。**

**② 「新对话」搬到面板标题栏。** 新增契约 `manifest.panelActions(container, ctx)`：插件把自己的
按钮挂到 `#plugin-panel header` 的 `.pp-actions` 里（壳层每次 open 时清空重绘）。位置在 `.pp-body`
之外，**天然不会被面板内 webview 的合成层盖住**。有消息时点它会先 `confirm`，避免误清。

**③ 模型下拉只做一件事：选模型。** 里面不再混「在网页中打开 / 新对话」。

**④ 模型清单的唯一真相源 = 设置 · AI 工作台那张清单。** 旧的硬编码 `ENGINES`（gemini-web / dsh / gw）
删除——那正是「设置里加了模型、下拉里选不到」的根因。每个条目带 `kind`：

| kind | 驱动方式 | 发送路径 |
|---|---|---|
| `web` | 引擎室 webview 转接（共享登录态） | `sendWeb()`：**网络旁听**（CDP Network 域，判「发出去没有 / 答完没有」）+ 按 adapter 取 `fill/send/scrape` 三段脚本；`gemini.google.com` 走 Quill 实例，`chatgpt.com` 走 ProseMirror 实例，其余走通用适配器。详见「网页通道的三层判据」 |
| `dsh` | 本机 harness IPC | `sendDsh()` → `dshAsk` |
| `api` | 自建 API 网关流式（端点/密钥/模型全在本机配置） | `sendGw()` → `gwChat` |

- 引擎 id 沿用旧值（`dsh` / `gw` / `gemini-web`），其余网页模型 `web:<itemId>`——历史对话不丢
- 设置里增删改 → `workbench-list-changed` → 立刻刷新下拉；**当前模型被删会自动回落到第一个**
- 旧数据迁移一次：补齐 `kind`、补一条「网关（API）」（只补一次，用户删掉后不再回来）
- 清单被删空 = 真的空：`readList()` 只把「键不存在」当默认，空数组是用户的选择

**⑤ 引擎室 webview 两个实测坑（2026-10-22）**
- **首次加载只能用 `src` 属性**：新建 webview 还没 attach / 没 dom-ready 时调 `loadURL()` 会直接抛
  `The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called`
- **`src` 的失败没有 catch 句柄**：Gemini 那种「先 302 再 SPA 接管」会抛 `ERR_ABORTED(-3)`，
  经 `GUEST_VIEW_MANAGER_CALL` 冒到 `unhandledrejection`，把用户怼进「插件出现问题」弹窗。
  两道闸：`did-fail-load` 忽略 -3；壳层 `unhandledrejection` 白名单掉 `ERR_ABORTED` / `GUEST_VIEW_MANAGER_CALL`
- **ready 自己记账**：`wv.isLoading()` 在未 ready 时本身就抛，用 slot 上的 `ready` 标志 + `dom-ready` 事件
- `url` 也自己记账（`s.url`）：`src` 属性不再是真相，否则每次清单变更都会误判「地址变了」而重载

### 引擎室常驻屏外：CDP 点击 + busy 边沿收尾（2026-11-09，yanhao 报障后重做）

用户报了两件事：「⚠ 找不到发送按钮（该站点可能还没适配）」和「回答问题时为什么显示
『引擎转接中』？这不合理，前端应该只是个普通的对话框」。两条都指向同一段历史包袱。

**① 「引擎转接中…」遮罩整段删除。** 它存在的唯一理由是 `sendInputEvent` 的铁律——真实点击
只路由给「真在屏上」的 guest，所以每次发送都得把引擎室 webview 临时摆到面板位置、盖一层
遮罩挡住、结束再收回去。换成 CDP `Input.dispatchMouseEvent`（新增 IPC `wc-cdp-click` →
`preload.cdpClick` → 宿主 `ctx.cdpClick`）后，**屏外 guest 照样收到 `isTrusted=true` 的点击**，
摆位、`coverFit()`、遮罩全部删除，用户不再看见任何转接过程。

**② 唯一真正决定成败的是 wrap 的 `visibility`。** 逐项对照实测（同一会话，每次只改一个变量）：

| wrap 的 CSS | CDP 点击是否送达 |
|---|---|
| `-9999px` + `visibility:hidden` | **零送达**（整个 Input 域被丢弃） |
| `-9999px` + `visibility:visible` | 送达 |
| `-9999px` + `visible` + `opacity:0` | 送达 |
| `left:200px`（在屏上）+ `hidden` | 送达（但屏外时是最致命的组合） |

→ `ensureSlot()` 的 wrap 必须是 `visibility:visible + opacity:0 + left:-9999px`。
`display:none` 也不行（会让 guest 以退化尺寸定型，2026-10-15）。**窗口焦点仍然要**：

**③ `focusWindow()` 保留。** 窗口不在前台时 guest 也收不到输入事件（实测：同一段代码，
窗口失焦就点完静默无反应）。用户此刻正在面板里敲回车，窗口本来就该在前台。

**④ 抓回复：判据不能用节点数，也不能用标记。** 两个坑都实测踩过：
- 数「回复节点变多」→ Gemini 从头到尾只有 **1 个** `.response-container`，且生成期间
  `.markdown` 根本不存在（文本完成时才一次性落地），永远判成「没有新回答」。
- 给旧节点打 `data-wb-seen`、只认没标记的 → **Angular 复用同一个 DOM 节点**，标记一直留着，
  永远等不到「新」节点。
- 唯一可靠信号是**「停止回答」按钮**：点击后 `aria-label` 从「发送」变「停止回答」，生成完
  再变回来。所以 `sendWeb` 分两段：先等 busy 由 false→true（最多 6 秒，识别不到也不判死，
  通用适配器没有这种按钮），再等 busy→false 且正文连续 3 轮（1.05 秒）不变即收尾。
  `baseText` 只用来挡掉「站点没接住这次点击」时抓到上一轮答案。

**⑤ 选择器随站点改版更新。** 2026-11-09 实测 Gemini 页面里 `model-response` / `message-content`
**已经不存在**，结构是 `.conversation-container > user-query + .response-container(.markdown)`。
抓取口径统一成「最后一个 `.response-container`（无则回退旧选择器）→ 取 `.markdown`（没有就取
节点本身）→ clone 后删掉 follow-up / message-actions / response-footer / mat-icon / button →
`textContent` 归一空白」。**必须用 `textContent` 而不是 `innerText`**：引擎室常驻屏外，无布局
时 `innerText` 是空串（实测同一条回复 innerText 长 8、textContent 长 85）。

**⑥ 顺带修掉的填充缺陷。** `jsGeminiFill` 原来写的是 `execCommand("insertText",false,JSON.stringify(json))`，
多套了一层 stringify —— 用户问题会带着一对外字面引号进编辑器（实测「你好世界」变成 `"你好世界"`）。

**验收**：连续两轮发送都拿到正文（`QA`、`DONE`），遮罩零出现，引擎室全程 `left:-9999px`。

### 引擎室不节流：从「等它可见」改成「根本不停」（2026-11-11，yanhao 要求重做）

用户对上一版的评语是「这段修法一点也不优雅」。指的就是下一节 ① 那条：发送前
`await waitGuestVisible(s, 6000)`，等不到就抛「点一下 OpenLoom 窗口再试」。**判断是对的**，
那一版有两个独立的错：

**① 判据本身是假的。** 它轮询 guest 自己的 `document.visibilityState`。2026-11-11 逐项实测：
窗口被别的应用盖住时，屏外 guest 自报的 `visibilityState` 全是 `visible`（五个 slot 无一例外），
那个循环永远第一时间返回 true —— **其实什么也没等到**。真正停摆的征象（`requestAnimationFrame`
一次都不回调）它根本看不见。

| 同一时刻（壳层 `hidden`/`foc:false`） | `document.visibilityState` | `requestAnimationFrame` |
|---|---|---|
| 屏外引擎室 webview（未修复） | `visible` | **零回调（raf-STALLED）** |
| 同一 wrap、同一 layer 的对照 webview | `visible` | **零回调（raf-STALLED）** |

→ 「页面说自己是 visible」与「页面在渲染」是两件不相干的事。拿前者当判据，修的是一个
不存在的状态；真要修的状态它一点没碰。

**② 它在治症状，而且把代价转给了用户。** 屏外是引擎室的常态，不是异常。上一版的做法是
「等异常消失」：等 6 秒、等不到就要求用户点一下窗口。用户否决的正是这一点 —— 一个常驻布局
的可用性，不该挂在用户的一次点击上。

**真正的机理：后台节流（background throttling）。** Chromium 对「不在可见窗口区域里」的
webContents 降频：计时器降频、**渲染管线停摆**（rAF 不回调、样式与布局不落地）。于是有了那个
最迷惑的故障——`execCommand` 填字成功、CDP 点击送达、「停止回答」按钮也冒出来了，
唯独 `.markdown` 永远不落地，轮询白跑满 210 秒（600 × 350ms）才报「未抓到回复」。
用户看到的就是「发出去了，没回复」。

**方案：从源头把前提消除，而不是等前提变化。** 新增 IPC `wc-unthrottle`
（`main.js` → `preload.js` → 宿主桥 `index.html` → `plugins/registry.js` 的 `makeCtx` 白名单
→ `plugins/workbench.js` 的 `unthrottleSlot()`），主进程侧就两句：
`wc.setBackgroundThrottling(false)` + `Page.setWebLifecycleState({state:'active'})`。

**关键证据：这个开关是运行期生效的**（本轮实测，也是整个方案的立足点）——
对**已经存在**的屏外 webview 调完之后，rAF 立刻从 `raf-STALLED` 变成 `raf-fired`：

```json
同一壳层状态（vis:hidden, foc:true）
  被 captureWC 顺手调过 setBackgroundThrottling(false) 的 wcId 5  → raf-fired
  没调过的 wcId 6                                                  → raf-STALLED
调 shellBridge.unthrottle(16) → {ok:true, backgroundThrottling:false, lifecycle:'active'}
  3 秒后 {"n":369}，7 秒后 {"n":1497}（rAF 计数）
```

**别做成「一次修好、之后偶发假死」。** 节流状态是 **per-renderer** 的，**不跨导航继承**：
`loadURL`、用户在 guest 里自己刷新/跳转、站点 302，都会换掉 renderer 让节流回到默认。
所以标记必须成对复位，且要覆盖不经过 `syncSlotsTo()` 的路径：

- `ensureSlot()`：`did-start-loading` → `s.ready = false; s.unthrottled = false`
- `ensureSlot()`：`dom-ready` → `s.ready = true; unthrottleSlot(s)`（保证「发送」之前渲染管线已通，
  不必等发送那一步兜底）
- `syncSlotsTo()` 换址分支：`s.unthrottled = false`（双保险）
- `sendWeb()`：`await waitSlotLoaded(...)` 之后 `await unthrottleSlot(s)`（幂等，已解决就什么都不做）

**为什么这版算优雅（逐条对照上一版）：**

| | 2026-11-10 `waitGuestVisible` | 2026-11-11 `wc-unthrottle` |
|---|---|---|
| 有等待吗 | 最多等 6 秒 | 无（一次 IPC，幂等） |
| 探测什么 | guest 的 `visibilityState`（**假判据**） | 什么都不探测，直接关掉开关 |
| 失败怎么表现 | 抛「点一下 OpenLoom 窗口再试」 | 没有这条失败路径 |
| 需要用户做什么 | **点一下窗口** | 什么都不用做 |
| 对真实故障有效吗 | 判据永远为真，等于没跑 | 实测 `raf-STALLED` → `raf-fired` |
| 要不要重建 webview | 否 | 否（运行期生效，用户 Gemini 标签不丢） |
| 抢焦点吗 | 会（`focusWindow()`） | 不会 |

**验收**（本地假页 `/tmp/wbfake/index.html`，复刻真实契约；全程不碰真实厂商站点）：

- A/B 对照，同一 `#wb-layer`、同一屏外 wrap，壳层 `foc:false` 的真实故障态下同时测：
  ```json
  {"shellBefore":{"vis":"visible","foc":false},
   "engine":{"id":5,"raf":"raf-fired"}, "control":{"id":6,"raf":"raf-STALLED"}}
  ```
- 端到端（走真实 `sendAs('web:fake', …)` → `sendMessage` → `sendWeb`）：发送 7ms，
  `0.3s` 采样 `{rc:1,md:0,busy:true}`（点击已送达、正在生成），**`2.8s` 时 `{rc:1,md:1,busy:false}`**，
  正文落进对话记录。
- 决定性一轮（等窗口自然失焦，全过程 `foc:false`）：`got.at = 2.4s` 拿到 `.markdown`，
  `shellAtEnd = {vis:"visible", hid:false, foc:false}`，**全程没有人点过窗口**。
- 补漏点：`loadURL` 之后、guest 自刷新之后，rAF 均仍 `raf-fired`。
- 代价：同一个空闲屏外 guest，节流中 / 已解除节流两组的整进程 CPU 无可测差异
  （36.0 / 31.8 / 34.9 % vs 29.9 / 34.1 / 33.4 %，ps 累计时间的差值是同一个噪声带；
  占用大头始终是主标签页那个 renderer，与引擎室无关）。所以这个开关不是「拿电换正确」。

**关于 `sendWeb` 开头那句 `focusWindow()`（保留，决定见下）**：本轮证据显示它不是「渲染」这条
路的必要条件（整轮收尾 `foc:false` 照样拿到正文），但它仍是「CDP Input 域能否送达」的前提
（2026-11-09 实测：窗口失焦时连 Input 事件都整批丢弃）。用户此刻正在面板里敲回车，窗口本来就在
前台，这次调用是空操作；删掉它的收益无法在不碰真实站点的前提下验证不回归，**所以留着**。
要动它是另一件事：先证明「只靠 `wc-unthrottle` 就能在窗口失焦时把点击送进屏外 guest」。

### 节流开关的两个必要条件（2026-11-11 晚，yanhao 又报「网页端没有新对话」）

上一节把「解除节流」当成一次 IPC 就够的事，**那是错的**。逐项对照实验（同一屏外 wrap、
同一份 rAF 探针，每次只改一个变量）给出结论：

| 创建时带 `webpreferences="backgroundThrottling=no"` | 调 `unthrottle()` | 3 秒 rAF |
|---|---|---|
| 否 | 是 | **0** |
| 是 | 否 | 0~3（首次导航后即回落到节流态） |
| **是** | **是** | **370~480** |

所以是**两条、缺一不可**：`webpreferences` 是渲染器的出生声明（只有它声明过，
运行期那条 `setBackgroundThrottling(false)` 才作用得上）；`unthrottle()` 是每次导航
之后的重申（节流状态 per-renderer、不跨导航继承）。`ensureSlot()` 里现在两条都在，
`did-start-loading` 复位 / `dom-ready` 重申那对钩子保持不变。

**同一轮还修了两处「状态复用把自己锁死」的路径**，它们是同一个 `#wb-layer` 生命周期里
的必然结果，不是罕见竞态：

- `ensureLayer()`：层若已脱离文档，必须重建，不能把游离的 div 接着用 —— 否则后建的 wrap
  全挂在一个没人认领的节点上，webview 一律「不在文档里」。
- `ensureSlot()`：Map 里的条目要先验活（`wrap.isConnected && wv.isConnected`），
  否则 stop + remove + delete 后重建。留着僵尸条目会让 `ensureSlot` 直接返回它，
  之后每一次 `executeJavaScript` 都抛 `The WebView must be attached to the DOM…`。

**这一轮真正推翻的前提**：我此前所有「重启应用」都是无效的 —— `pkill -f
"openloom/node_modules/electron"` 匹配不到实际在跑的那个进程（它的路径是
`~/.workbuddy/binaries/node/workspace/extdeps/node_modules/electron/...`），
于是**改了十几轮代码，跑的始终是早上 9:37 启动的那个旧实例**。以后重启 OpenLoom 一律先
`lsof -nP -iTCP:8787 -sTCP:LISTEN` 取真实 PID 再 `kill`，不要靠 `pkill -f` 猜。

### 网页通道的三层判据：网络 → 运行时对象 → DOM（2026-11-18）

**为什么改。** 2026-11-11 之前，抓回复全靠选择器 + 「有没有停止按钮」。这条路在真实站点上
连错三次（Gemini 改版、ChatGPT 没有停止按钮、Quill 模型与 DOM 不同步），每次的表现都一样：
**卡在「正在思考」，既不出正文也不报错**。根子不是某个选择器写错了，而是**判据本身选错了**：
「页面上有没有变」是站点渲染的结果，不是这次事务的状态。

**改成三层，稳定性从高到低，逐层降级**：

| 层 | 读什么 | 稳定性 | 判的是什么 |
|---|---|---|---|
| 网络（新） | CDP `Network` 域的 `requestWillBeSent` / `dataReceived` / `loadingFinished` | 最高 | 这次提交**到底发出去没有 / 还在出字没有 / 答完没有** |
| 运行时对象 | Quill 的 `__quill`、ProseMirror 的 `view.state/dispatch` | 中高 | 内容**真的进到站点的模型里**没有 |
| DOM 选择器 | `.response-container` / `[class*=MarkdownRoot]` / 停止按钮 | 最低 | 只是兜底 |

**① 网络旁听是只读的。** `Network.enable` + 被动收事件，不拦截、不改写、不重放私有接口
（页面里 `window.fetch.toString()` 仍是 native code，站点的完整性检查看不出区别）。
这和 ChatALL 那种「抽 accessToken 从外部重放私有 API」是两件事，别混着用。
判据里只写**端点路径特征**（`NET_HINTS`：`StreamGenerate|BardChatUi|…`、`/backend-api/conversation|…`），
不写整条 URL —— 站点换域名不失效。（清单条目也可自带 `netHint` 覆盖。）

**② 但「结束」不能等 `loadingFinished`。** 这是本轮最贵的一条实测：**同一个端点**，
普通 `fetch(...).then(r => r.text())` 会正常发 `loadingFinished`（响应体取得到，171 字节）；
改成 `r.body.getReader()` 逐块读（真实站点就是这么做的），事件序列变成
`start → data×4 → failed(net::ERR_ABORTED)`，而且此后
`Network.getResponseBody` 永远回 `No data found for resource with given identifier`。

→ 所以收尾判据是 **`Network.dataReceived` 的最后一拍 + 静默时长**（`quietMs` 默认 1400ms），
不是那个事件、也不是响应体。三个返回理由各有各的说法：

| `waitDone` 返回 | 含义 | 插件怎么反应 |
|---|---|---|
| `end` | 站点正常收尾，完整体可取 | 有正文就用正文，没正文才再问一次 `netBody` |
| `quiet` | 有数据、然后静默（SSE 常态） | DOM 没东西就**主动取一次** `netBody`，还空就**立刻如实报错** |
| `failed` | 失败且从没来过数据 | 真的没发出去 |

**③ 报错必须说清是「没发出去」还是「发了但没拿回来」。** 以前 210 秒后统一一句
「未抓到回复（页面结构可能变了）」，把人引到错误的方向。现在三句话分开：
`请求发出去也收全了，但页面上没渲染出正文…`（quiet）/ `请求已经结束，但正文一个都没取回…`（end）/
`未抓到回复（页面结构可能变了，也可能是站点没有返回正文）`（网络没结论）。

**④ 填字改走框架自己的 API。** `execCommand` 改的是 DOM 不是模型 —— 实测分叉过
`modelLen:5541 / domLen:18`。Gemini 现在优先 `el.closest('.ql-container').__quill` 或
`rich-textarea.__quill` 拿 Quill，`q.setText()` 后用 **`q.getText()` 读回来验证**真的写进去了；
ChatGPT 沿祖先链找 ProseMirror 的 `view`，用 `tr.replaceWith` 派发事务。都失败才回落 `execCommand`。

**⑤ 发送键找不到时先试回车。** 新增 `ctx.cdpKey(wcId, 'Enter')`：多数编辑器回车就发，
以前直接抛「该站点可能还没适配」等于把一条能走的路堵死。

**验收（全部离线，三个夹具，未碰任何真实厂商账号）**：

| 场景 | 期望 | 实测 |
|---|---|---|
| 网络夹具（正常契约） | 网络确认起止、正文从 DOM 拿 | ✅ 约 4.0s，正文三段完整 |
| 网络夹具（`?bare=1`：选择器全废但请求正常） | **不是傻等，而是几秒内如实报错** | ✅ 3.2s 报「请求发出去也收全了，但页面上没渲染出正文」 |
| Gemini 夹具（`?delay=2500`） | 契约不变时行为不变 | ✅ 约 3.6s 落地 |
| ChatGPT 夹具（无停止按钮） | 靠正文稳定 + 网络双判据收尾 | ✅ 约 1.2s 首字 |
| 生成中点停止 | 立刻停在「已停止」，不发第二轮 | ✅ |

夹具在 `tools/fake-engines/`（含 `net-contract-server.js`，必须跑在 http 上，
`file://` 就没有请求可听）。

### 三条管路各自的断点（2026-11-10，yanhao 报「管路不通」）

用户一句话说了三个故障：「Gemini 长时间无响应，dsh 直接报错（插件中要可以设置默认用哪个模型）」。
拆开看是三条**互不相干**的通路各坏了一处，不是同一个 bug。

**① 网页引擎：渲染被节流就永远没有正文。** 上一节保证了「点击送得进屏外 guest」，
但没保证「客页在渲染」。屏外 webview 被 Chromium 判进后台节流后，`execCommand` 仍能写入、
CDP 点击仍能送达、**「停止回答」按钮也会出现**——唯独渲染管线停摆，`.markdown` 永远不落地。
于是轮询白跑满 210 秒才报「未抓到回复」，而用户看到的是「发出去了、没回复」。

这里有过一版错修（本节原稿）：`waitGuestVisible` 轮询 guest 自己的 `document.visibilityState`，
等不到就要求用户点一下窗口。**判据是假的**——窗口被遮挡时屏外 guest 自报的 `visibilityState`
全是 `visible`，那个循环永远第一时间返回 true，其实什么也没等到；真信号是
`requestAnimationFrame` 零回调。现在的解法是 `wc-unthrottle`（主进程 `setBackgroundThrottling(false)`），
见上一节「引擎室不节流」——**没有等待、没有探测、没有失败路径、不需要用户做什么**。

**② 看门狗：发送键必须能自己回弹。** `busyEngine` 一旦被某个永不返回的 `await` 挂住，
输入框再也发不出去，用户只能重载整个壳层——这才是「管路不通」体验上最难受的部分。
`sendMessage` 现在按引擎挂预算（dsh 260s / 网关 180s / 网页 240s，都比内部轮询长，正常永不触发），
到点强制 `setBusy(false)` + 如实报错 + `liveAct.fail('超时')`；`finally` 与 `deactivate()` 都清定时器。

**③ dsh 通路：headless profile 关着凭证、默认模型余额不足、主进程 PATH 里没有 node。**
三个坑叠在一起，报出来的却只有一句 `MISSING_CREDENTIAL`，看着像「没配 key」，其实 key 好好躺在
`~/.dsh/.credentials.yaml` 里。见 `tools/dsh-headless.js` 文件头的完整拆解：运行时从用户自己的
`~/.dsh/profiles/web/cordis.patch.yml` 里抄出 `llm-pi-ai` 整段（**不写进仓库**：那是本机的网关地址
与模型清单）+ 打开 `credentials` + 把 `agent-default-model` 指到一条真能用的上，落成
`<userData>/dsh-headless-patch.yml` 后 `--patch` 进去；`spawnEnv(bin)` 顺手把 node 所在目录补进 PATH。

**④ 默认模型：只在 设置 · AI 工作台 里改（2026-11-11 收回面板入口）。** 本节初版在面板的
模型菜单里也放了「默认」标记与「把「X」设为默认」，随后被 yanhao 否掉：「面板的模型菜单不需要
『默认』设置按钮，openloom 设置里有」。判断成立——同一个开关摆在两处，用户得先分辨两处是不是
同一件事，而它们确实是同一件事（同一份 `isDefault` 字段）。现在**面板菜单只做一件事：选这一次用
哪个模型**；「默认」单选与徽标只留在设置页。另外设置页的 dsh 面板加了「默认模型」下拉，
选项来自 `ipcMain.handle('dsh-models')`（只读本机 profile，不联网），留空即「自动挑一条」。

**验收**（全部离线：不向任何真实厂商站点发请求，用户明确要求，见下）：
- 网页引擎用 `/tmp/wbfake/index.html` 复刻真实契约——有内容才出现「发送」、「停止回答」按**节点增删**
  而非 `display:none`、生成期间 `.markdown` 不存在、`.response-container` 从头到尾只有一个。
  `sendAs('web:fake', …)` 后 4.0 秒拿到正文，`disabled:false`、`busy:false`、无 `.wb-err`。
- dsh：`dshAsk('只回复两个字：OK')` → `{ok:true, model:"auto/auto", answer:"OK"}`；
  设置页把默认模型改成 `auto/glm-4.7` 后再问 → `{ok:true, model:"auto/glm-4.7"}`。
- 面板菜单点「设为默认」→ `list` 里只有被点那条 `isDefault:true`，菜单重开后显示「…已经是默认」。

> **验证纪律（2026-11-10 起，硬性）**：不许拿用户的真实厂商账号做反复试探。此前用
> 「只回复一个词：XXX」连测十几轮，在风控眼里正是自动化探测特征，账号侧已经出现
> 「拒绝回复指令」的对话标题。**网页引擎一律用本地假页面验，dsh 一律走命令行，
> 只有「你实际问一句」这一步留给用户自己。** 顺带：假页面的 `display:none` 会让 busy 判据
> 永远为 true —— 假页面必须复刻「节点移除」而不是「隐藏」，否则测的是假页面自己的 bug。

### 面板的四个感官修正（2026-11-11，yanhao 一次提四条）

用户原话四句：模型菜单不需要「默认」、没配置好的模型不要展示、没有停止按钮、对话时看不出
模型在不在跑。四条都在「面板该说的话」这一层：前面几节修的是「通不通」，这里修的是
「通的时候用户看不看得懂」。

**① 默认模型只在设置页，面板菜单只做「选这一次」。** 理由见上一节 ④ —— 同一个开关摆两处，
用户要先分辨两处是不是同一件事。删除的是面板侧的展示与入口；`setDefault()` 本身保留（设置页在用）。

**② 没配置好的模型不进菜单。** 判据来自 `configView()`：网址类要求 `url` 非空，dsh 要求
`dshFound`，网关要求 `apiBase` 非空且 `hasKey`。**`apiKey` 永不外泄**，只暴露 `hasKey` 布尔。
关键取舍是 **fail-open**：`getConfig()` 那次 IPC 还没回来时（`devCfg === null`）非网址类一律放行——
宁可短暂多显示一条，也不要因为一次 IPC 抖动让整个菜单变空。配置到位后 `renderPanel()` 与
`workbench-list-changed` 都会先 `refreshCfg()` 再判一次，所以「刚填上网关端点 → 网关立刻出现」
不用重载壳层。

**③ 发送键兼作停止键（不是新增第二个按钮）。** 同一个位置、同一个圆形按钮，忙碌时换成
`■`、`aria-label` 与 `title` 都改成「停止生成」，空闲时换回 `↑`。用户的拇指不用学第二个落点。
以前这里是 `send.disabled = !!busyEngine`——把「正在忙」表达成「不可点」，是这条体验最差的地方：
生成卡住时唯一的出口被自己关掉了。

取消靠一个 token 与三个引擎赛跑：`activeReq = makeToken()`，`await Promise.race([job, req.wait])`，
`req.wait` 每 120ms 检查 `stopped` 就 reject 一个带 `wbStopped` 标记的 Error。
`stopGeneration()` 的顺序是 `req.stopped = true` → 清看门狗 → `markStopped()` → `domFrozen = true`；
**`domFrozen` 是关键**：停止之后所有迟到落地的 `setAiText` / `aiErr` 一律丢弃，否则一个 210 秒
轮询的最后一个 tick 会把「已停止」盖成半截正文。看门狗里顺序反过来会吞掉错误文案
（`aiErr` 自己也读 `domFrozen`），所以那条路径是**先报错、后冻结**。

停止的落地形态是灰点 + 「已停止」小字，不用红字：**停止是用户的选择，不是错误**。

**④ 「正在思考」：三个呼吸点 + 一句话。** 网页引擎从点发送到第一段正文可能要几十秒，中间那段
空白是用户唯一能观察到的「它到底有没有在工作」。`setThinking(aiRow)` 把 ai 行换成
`.wb-think`（三点依次起伏 + 「正在思考」），同时给整行加 `.thinking` 让左侧 spark 图标记呼吸；
第一段正文一到，`setAiText()` 的 `body.innerHTML=''` 就把它整块换掉，不需要额外清理。
`markStopped()` 里额外补了一次移除 `.wb-think`——思考阶段就被停止时，那三个点会一直转。

**验收**（本地假页 `/tmp/wbfake/index.html`，全程不碰真实厂商站点）：

| 场景 | 采样结果 |
|---|---|
| 发送中（`?delay=60000`） | `{stop:true, title:'停止生成', think:true, last:'正在思考'}` |
| 点停止 | `{stop:false, title:'发送', think:false, stopped:true, text:'已停止', cls:'wb-row ai'}` |
| 停止后再发一轮 | `{stop:true, think:true}` → 正常完成后 `{stop:false, think:false, 正文已落地}` |
| 模型菜单（假引擎在清单里） | `["dsh","Gemini","ChatGPT","本地假引擎✓"]` — 无「默认」后缀、无「设为默认」 |
| 网关未配 `apiBase` | `models()` = `["dsh","gemini-web","web:chatgpt"]`；填上端点后立刻变 5 条含 `gw` |

### 通用抓取：一个站点一套契约，不能拿 Gemini 那套套别人（2026-11-11，yanhao 报「还是不行」）

上一节 ⑤ 写的「抓取口径统一成最后一个 `.response-container`」，**只对 Gemini 成立**。
当时的做法是把 `JS_GENERIC_SCRAPE` 直接指向 `JS_SCRAPE_ANSWER` —— 等于声明「所有网页模型
都长成 Gemini 的样子」。代价在 ChatGPT 上暴露得很彻底（2026-11-11 实测）：

| 选择器（ChatGPT 对话页） | 命中 |
|---|---|
| `.response-container` | **0** |
| `model-response` / `.model-response` | **0** |
| `message-content` | **0** |
| `article` / `[data-message-author-role]` | **0** |
| `[class*=MarkdownRoot]` | **3**（其中 1 个是用户消息） |

于是 `scrape` 恒返回 `{text:'',count:0,busy:false,reason:'no-container'}`，一轮问完既没有正文、
也没有任何可判定的信号。用户看到的正是「发出去了，什么也没有」。

**① 按优先级依次试，前一级选到就不再往下。** `JS_GENERIC_SCRAPE` 现在的候选链：

1. `[class*=MarkdownRoot]` —— ChatGPT 的正文容器（class 带哈希后缀，只能模糊匹配）。
   ⚠ **它同时装用户消息**，必须排除「祖先 class 含 `user-message`」的节点，
   否则抓到的是自己刚问的那句
2. `[data-message-author-role=assistant]` —— ChatGPT 旧版结构，很多镜像站仍在用
3. `article` —— 「每个轮次一个 article」的通用约定
4. `model-response` / `.model-response` / `.response-container` —— Gemini 与仿 Gemini 的站点
5. `message-content` —— 最后一档兜底

命中后仍然 clone → 剥 `STRIP`（这次多剥一层 `blockquote`）→ `textContent` 归一空白。
**不动 `JS_GEMINI_SCRAPE`**：Gemini 那条路实测是好的，不做没必要的改动。

**② busy 判据在 ChatGPT 上不存在，收尾条件必须能不带它工作。** ChatGPT 整页**没有**「停止回答」
按钮（实测 `stopBtns:0`；`[aria-busy=true]` 命中的是「打开个人资料菜单」）。原逻辑两处依赖它：

- 阶段一（等开始）只认 busy 由 false→true，于是白等满 6 秒才进下一段。现在补一条
  「正文相对 `baseText` 发生变化」也算开始。
- 阶段二（等结束）的 `stable >= 3`（1.05 秒）在没有 busy 的站点上太短 —— 流式正文在两拍
  350ms 之间可能恰好重复（标点/空行落地的那一拍），会把半截回答截断。现在按
  `sawBusy ? 3 : 8` 取阈值：见过停止按钮的站点仍是 1.05 秒，没见过的等 2.8 秒。
  这里**没有**退回「数节点变多」或「给旧节点打标记」—— 那两种判据在 Gemini 上都实测失败过。

**验收**（两个本地假页，全程不碰真实厂商站点）：

| 假页 | 契约 | 结果 |
|---|---|---|
| `/tmp/wbfake/index.html?delay=4000` | Gemini 式：`.ql-editor` + 「停止回答」按钮 + 唯一 `.response-container` | 正文落地「本地回答 #1：…」，busy 边沿收尾，`stop` 回弹 |
| `/tmp/wbfake-chatgpt/index.html` | ChatGPT 式：`#prompt-textarea` + `[class*=MarkdownRoot]` + `user-message` 祖先 + **无停止按钮** + 四段流式 | 逐段预览正常，约 4 秒后收尾，正文完整，行内不含用户自己那句 |

真实 ChatGPT 页面**只读**复核（`POST /eval`，未点击、未发送）：新脚本 `count:2`、
`text` 长度 468，开头是助手回答「对，评论说得没错…」，说明用户消息被正确排除。

## 从 Chrome 搬数据（2026-10-22 落地 v1，tools/chrome-import.js）

**先纠正一个期待**：没有「实时同步」。Chrome 的数据是本地 profile 里的文件 + 系统钥匙串里的
密钥，没有对外订阅的 API；ego lite 也是**首次启动搬一次**（README：asks whether to migrate
your Chrome data），用的是 Chromium 自带的 importer。OpenLoom 是 Electron，没有
`chrome://settings/importData` 这层壳，所以自己搬——反而能做成分项、可回滚、可只搬一半。

| 数据 | 文件 | 搬法 | 状态 |
|---|---|---|---|
| 书签 | `Bookmarks`（JSON） | 直接解析 `roots.bookmark_bar/other/synced` | ✅ 已实现（导出 JSON） |
| 历史 | `History`（SQLite） | 复制副本 → 系统 `sqlite3 -readonly -json` 查询 `urls` | ✅ 已实现（近 N 天） |
| Cookie | `Cookies`（SQLite，加密） | 同上取密文 + **钥匙串**密钥解密 → `POST /cookies` 灌进 session | ✅ 已实现（登录态继承实测通过） |
| 密码 | `Login Data`（SQLite，同密钥） | 同一套解密可解，但**默认只统计不导出** | ⏸ 待定（需单独授权与产品形态） |
| 扩展 | `Extensions/<id>/<ver>/` | 目录可 `loadExtension`（electron-chrome-extensions 已在用） | ✅ 已验（2026-11-03，见下） |

**扩展可行性验收（2026-11-03 完成）**

结论：`electron-chrome-extensions` 4.9.0 + Electron 44.7.0 下，MV3 扩展需要的基础设施**全部可用**。
用 `tools/probe-*` 系列探针逐项验证，不依赖任何扩展的登录态：

| 能力 | 验证方式 | 结果 |
|---|---|---|
| MV3 service worker 启动 | 加载最小 MV3 扩展，SW 顶层 `fetch` 回传 | ✅ |
| `chrome.scripting.executeScript` | 决定性实验，返回 `[{documentId, frameId, result}]` | ✅ |
| `chrome.scripting.insertCSS` | 同上 | ✅ |
| manifest `content_scripts` 注入 | `all_frames` 两种都试，`data-*` 属性可见 | ✅ |
| `content_scripts` 的 `css` | 注入成 user stylesheet（**不进 `document.styleSheets`**，须查 computed style） | ✅ |
| `chrome.tabs.sendMessage` + `frameId` | SW → CS 定向往返 | ✅ |
| 端到端（CS 触发 → SW → scripting → 页面浮层） | `tools/probe-overlay`：`overlayMounted:true` | ✅ |
| 扩展 SW 错误可观测 | 修复签名后 `[sw-error]` 真实输出，并用 `tools/verify-sw-log.js` 回归 | ✅（本次修好） |
| 扩展弹出窗定位 | `browser-action-popup-created` 钳制 + `alignment="right"` | ✅（2026-11-03 修好） |
| 扩展页在标签里打开不锁弹窗宽度 | `?uilocation=tab` + `extPageUrl()` 收口 | ✅（2026-11-03 修好） |
| 扩展 SW 里 `browser.*` 完整度 | 仅 6 个键，缺 `contextMenus`/`storage`/`browserAction` | ⚠️ 见下 |

**排查中修掉的两个真 bug（main.js）**
1. `ses.serviceWorkers.on('console-message')` 签名是 `(event, details)`，日志在**第二个**参数。
   旧代码写成 `(e) => e.message`，`e` 恒为 event、`message` 恒为 undefined，
   **`[sw-error]` 一次也没打出来过** —— 排查 MV3 扩展时等于瞎了半个月。
   `registration-completed` 同样写错。
2. preload 注册重复。e-c-e 构造函数内 `prependPreload()` 已用固定 id 注册 frame 与
   service-worker 两种 preload；外部再注册一次不报错，但会让每个 renderer 与扩展 SW
   都拿到两份（`getPreloadScripts()` 从 2 项变 4 项）。已删掉冗余注册。

**踩过的坑（写下来免得再走一遍）**
- **不要加 `--no-sandbox`**：会让 service-worker 型 preload 加载失败 → SW 里 `chrome`
  变 undefined → 报 `Service worker registration failed. Status code: 15`。这是探针
  造出来的假象，不是 OpenLoom 的缺陷。
- **必须 `extensions.addTab(wc, win)`**：不登记，`chrome.tabs.query` 恒返回空数组，
  扩展看不到任何标签，一个字节都不会注入。真实外壳在 `web-contents-created` 就登记，
  探针必须复刻这个**时机**（在页面 dom-ready 之后才登记，会错过 `document_start`）。
- **`document.styleSheets` 查不到注入的 CSS**：content script 的 css 走 user stylesheet，
  只能靠 computed style 判定。早期探针据此误判「CSS 没注入」。
- `bw-probe.js` 的 verdict 判定不能用 `/undefined/i` 过滤 SW 日志——e-c-e 会把每次
  API 调用打成 `browserAction.setIcon (result) undefined`（API 无返回值），会恒判失败。
  同理 `main.js` 的 `[sw-error]` 过滤也得先排除这种假阳性，否则每次启动固定刷三条假错误。
- **service-worker 型 preload 给扩展 SW 打桩，一律无效**：`registerPreloadScript({type:
  'service-worker'})` 对 e-c-e 加载的扩展 SW 不执行（试过补 `browser.*` 缺键，垫片代码
  一行都没跑）。想记录扩展 SW 内部行为，唯一可行的路子是**改扩展自己的 SW 入口**
  （`importScripts('background.js')` 包装壳），这也是当初查 Bitwarden 的手段。

**扩展 SW 里 `browser` 是个残缺命名空间（重要）**
Electron 给扩展 SW 注入的 `browser` 只有六个键：`dom` / `extension` / `i18n` /
`management` / `runtime` / `tabs`——**没有 `contextMenus`、`storage`、`browserAction`**。
而 `chrome` 是完整的（18 个键）。

后果：像 Eagle 这样「先判 `browser.runtime` 存在，有就走 `browser` 分支」的扩展，
会拿到 `browser.contextMenus === undefined`，然后在 `this.contextMenus.removeAll(...)`
上抛 `TypeError: Cannot read properties of undefined (reading 'removeAll')`。
它的构造器里那句 `if ("undefined" == typeof chrome || !chrome?.contextMenus) throw`
根本走不到，因为分支根本没进 chrome。

这不是 Eagle 的 bug，也不是 OpenLoom 少注入——是两端假设不一致。已知影响：Eagle
的右键「保存到 Eagle」菜单挂不上（其余功能正常）。后续若要兼容这类扩展，可选做法：
① 自己维护一份 `browser.*` 兼容层（需从零实现 contextMenus/storage 转发）；
② 加载扩展时检测 manifest 并改写其 SW 入口补垫片（侵入性强，暂不做）；
③ 接受现状并在兼容性列表里写明。当前选 ③。

**扩展弹出窗跑到窗口外（2026-11-03 修好）**

症状：点侧边栏里的扩展图标，界面毫无反应。实测 `GET /windows` 发现弹窗**确实开了**，
只是 bounds 是 `{x:-121, y:270, width:480, height:600}` —— 整个窗口落在主窗口左边外面。

成因在 e-c-e 的 `PopupView.updatePosition()`（`dist/cjs/index.js:250-275`），只有两种对齐、
都不看屏幕边界：

```js
let x = winBounds.x + this.anchorRect.x + this.anchorRect.width - viewBounds.width;  // 默认：右边缘对齐图标右边缘
if (this.alignment?.includes("right")) x = winBounds.x + this.anchorRect.x;          // 左边缘对齐图标左边缘
```

本项目的扩展图标在**左侧边栏**（`--sb-w: 224px`，图标中心 x≈56），Bitwarden 弹窗宽 480 →
`271 + 56 + 32 − 480 = −121`。图标在左、公式默认右对齐，是结构性冲突，不是偶发。

修法两层（单一层都不够）：
1. **壳层**（`index.html` 的 `mountExtActions()`）：给 `<browser-action-list>` 加
   `alignment="right"`，把对齐基准从「右边缘」换成「左边缘」。实测 x 从 −121 → 327，
   回到屏内，但仍压在侧边栏上。
2. **主进程**（`main.js` 的 `browser-action-popup-created`）：订阅 PopupView 的
   `moved`/`resized`（它在 `setSize`/`updatePosition` 末尾各 emit 一次），按
   `screen.getDisplayNearestPoint()` 的 workArea 做四边钳制，左界再取
   「屏幕左缘」与「主窗口内容区左缘（= 侧边栏右缘）」的较大者。
   - 必须用**弹窗中心所在那块屏**的 workArea，多屏时拿主屏顶会错。
   - 边界冲突时（窗口比弹窗还窄）优先保证**不出屏幕**：遮住侧边栏只损失装饰，
     跑出屏幕等于弹窗消失。
   - 每次开弹窗重新量一次侧边栏右缘（收起态该值为 0，弹窗可贴到窗口左缘）。
   - `setBounds` 会再次触发 `moved` → 死循环，用 `guard` 标志 + `setImmediate` 解锁。

实测覆盖（1200×800 主窗，1728×1117 屏，workAreaTop=33）：
| 场景 | 弹窗位置 | 判定 |
|---|---|---|
| 侧边栏展开，窗口 264,95 | `488,283` = 内容区左缘 | ✅ |
| 5 个扩展任意一个 | 全部 `x=488` | ✅ |
| 窗口移右下 700,500 | `752,505`，`right=1232 < 1728` | ✅ |
| 窗口 1200×1000 贴底 | `624,305 bottom=905 < 1117` | ✅ |
| 侧边栏收起 + 窗口贴右缘 | `528,488`（可用到窗口左缘） | ✅ |


**扩展页被当成标签打开时只显示一半（2026-11-03 修好）**

症状：点扩展图标 → 右键「选项…」或设置里「在网页中打开」→ 打开 Bitwarden 的 `popup/index.html`，
页面只占左边 480px，右侧一半空白，卡片、按钮、说明文字全被裁掉。

根因三层，一层都不能少：
1. Bitwarden 的 `popup/main.js` 里 `Hc.setStyle()` 判定 `Kc.inPopup(window) && !Kc.isInTab()`
   → `document.body.style.width = '480px'`（内联写死，`overflow-x:hidden`）。
2. `isInTab()` 的实现是 `jc.getExtensionViews({tabId, type:'tab'}).length > 0`，而
   `getExtensionViews` 直接转 `chrome.extension.getViews`。
3. e-c-e 的 `chrome.extension.getViews` 是**桩**：`dist/chrome-extension-api.preload.js:360`
   写着 `// TODO: Add native implementation` + `getViews: () => []`。于是 `isInTab()` **恒 false**，
   扩展永远认为自己在弹窗里。

修法：打开扩展页时统一附加 `?uilocation=tab`（扩展自己认的语义参数，Bitwarden 源码里
`getRuntimeURL('popup/index.html') + '?uilocation=tab'` 就是这么用的），让它走「在标签页里」的
分支、不再锁宽度。收口在 `index.html` 的 `extPageUrl(id, page)`，四条入口全部改走它：

| 入口 | 位置 |
|---|---|
| `createTab()` 兜底（覆盖插件 `ctx.navigateTab` 等所有调用方） | `createTab` 开头 |
| 右键菜单「选项…」 | `mountExtActions` 内 |
| 设置页「在网页中打开」 | `renderChromeExtSection` → `extRow` |
| 地址栏手打 `chrome-extension://…` | `navigate()` |

已带 `uilocation` 的一律不覆盖——那是扩展自己的意图（`sidebar` / `sidepanel` 等）。

实测（976×800 的 webview）：

| 扩展 | 页面 | `body` 宽度 | 结论 |
|---|---|---|---|
| Bitwarden | `popup/index.html` | 976（修复前 480 + 内联 `style`） | ✅ 满宽渲染 |
| Eagle | `popup/popup.html` | 270（它自己的设计宽度） | ✅ 不受影响 |
| 秀米 | `views/popup.html` | 940 | ✅ |
| Video Speed | `ui/options/options.html` | 688 | ✅ |
| I-don't-care-cookies | `data/menu/index.html` | 976 | ✅ |
| I-don't-care-cookies | `data/options.html` | 976 | ✅ |

注：`chrome.extension.getViews` 的正确实现仍缺（e-c-e 上游 TODO）。本修法只是让扩展**别误判**，
并没有真的实现 `getViews`。真做要能枚举「某标签上的扩展视图」，Electron 侧没有直接对应 API，
需要壳层自己维护 webview ↔ tab 映射后回灌——记在这里，暂不做。

**Bitwarden 专项结论**：OpenLoom 侧链路正常，但 Bitwarden 的 autofill 要求账号
处于 **Unlocked** 状态。未登录时 `startMonitoringFrame` 直接
`warning("Autofill monitoring disabled; the active account is logged out.")` 跳过。
本机该扩展从未登录过（`Local Extension Settings/fhbimcbmpkcjejeohjhghdhjjanpooef/000003.log`
里只有 `global_applicationId_appIdD` / `stateVersion` 等，无任何 account 项）。
**因此 Bitwarden 自动填充需用户自行登录后才能实测**，这不是 OpenLoom 的能力缺陷。

**macOS 两个硬前提（实测）**
1. **TCC / 完全磁盘访问**：Chrome 数据目录受保护，未授权时 `fs.readdirSync` 直接
   `Operation not permitted`——不是路径问题，也不是代码 bug。引导用户去
   系统设置 → 隐私与安全性 → 完全磁盘访问权限，把 OpenLoom 加进去。
2. **Chrome 运行时会锁 SQLite**：必须复制到临时目录再读（脚本已这么做，含 `-wal/-shm`）。

**解密参数（Chromium on macOS）**：`key = PBKDF2-HMAC-SHA1(钥匙串「Chrome Safe Storage」密码,
salt='saltysalt', 1003, 16)`；密文前 3 字节为 `v10`/`v11`，`IV = 16 个空格`，AES-128-CBC，
PKCS7。Chrome 130+ 部分 cookie 明文前带 32 字节域哈希，脚本按「不可见前缀 + 可见主体」自动剥。
`--selftest` 可脱离 Chrome 验证这条链路（已通过）。

**命令行**：`--list`（各 profile 条数）/ `--bookmarks --out` / `--history --days 30 --out` /
`--cookies [--out] [--to 8787]` / `--selftest`。默认不打印任何 cookie 值或密码。

**v2（2026-10-22 晚，接进设置页）**：不再只是 CLI。主进程两个 IPC ——
`chrome-probe`（只读计数，绝不返回 cookie/密码明文）与 `chrome-import`（书签/历史回渲染进程
落 localStorage，cookie 直接写 session）。设置 · 软件设置顶部是一张引导卡，点开后**就地展开向导**：
探测 →（TCC 失败则给授权指引 + 一键打开系统设置页）→ 分项勾选 → 导入 → 结果摘要。
书签落到 `miniarc.bookmarks`、历史落到 `miniarc.history`，两者都进命令面板（双击 Tab）可搜，
所以「搬过来」是真的看得见，不是导出个 JSON 就完事。

**下一步（产品化）**：密码与扩展要走单独的授权流程（默认只统计不导出）；历史需要补「上限淘汰」
与隐私清理入口（隐私和安全页已有「清除浏览数据」覆盖它）。

## 设置页信息架构（2026-10-22，yanhao 定稿）

一级导航按「你在改什么」分组，不再按实现模块分：

| 分组 | 页面 | 说明 |
|---|---|---|
| 通用 | 软件设置 | 同步引导卡 · 启动页 · 下载位置 · 交互 · 本地数据 |
| 通用 | Chrome 设置 | **二级设置**：进去后左栏整体换成 Chrome 那套分组 |
| 扩展 | 插件 | 一行一个插件 + 搜索/筛选 + 详情 + 商店入口 |
| 扩展 | AI 工作台 | 订阅式（见下节） |
| 系统 | 安全与恢复 / 关于 | 不变 |

**为什么 Chrome 设置是二级**：ego lite 是 Chromium fork，它的「设置」就是原生 `chrome://settings`。
OpenLoom 跑在 Electron 上拿不到这层 WebUI（Electron 不支持 chrome:// 内部页），所以复刻的是
**信息架构**，每一项都映射到我们真有的能力——宁可少而真，不做假开关。

| Chrome 分组 | OpenLoom 落地 | 真假 |
|---|---|---|
| 你与 OpenLoom | Chrome 资料导入 + 本地数据概况 | ✅ 真（导入链路已通） |
| 自动填充和密码 | 密码只统计不导出；地址/支付不做 | ⚠️ 半（明说不支持） |
| 隐私和安全 | 清除 Cookie/缓存/历史（`clear-data` IPC）、安全浏览说明 | ✅ 真 |
| 性能 | 久置标签释放阈值（`miniarc.unload.minutes`） | ✅ 真 |
| 外观 | 网页深色（联动 dark-mode 插件）+ 界面动效总开关（`.no-motion`） | ✅ 真 |
| 搜索引擎 | 必应/Google/百度/DDG/自定义模板，地址栏与命令面板共用 `searchURL()` | ✅ 真（原来硬编码 bing） |
| 默认浏览器 | 说明 Electron 何时才能注册 URL scheme（打包阶段） | ⚠️ 只说明 |
| 扩展程序 | Chrome 扩展清单 + 启停（保存并重载） | ✅ 真 |
| 关于 Chrome | 内核/Electron 版本、UA、chrome://version | ✅ 真 |

**纪律**：Chrome 有而我们没有的能力，写清楚「为什么没有」（Electron 不带 Safe Browsing、
不注册 scheme、不碰支付凭据），而不是摆一个点了没反应的开关。

## 插件管理与插件商店（2026-10-22，yanhao 要求「整合好前期工作」）

**旧版为什么乱**：按「槽位」分组渲染，一个插件声明 4 个槽位就在页面上出现 4 次；槽位是开发
概念却摆在用户面前；Chrome 扩展和自有插件混在同一页（两条完全不同的通道）。

**现在**：
- **一行一个插件**（按插件去重），槽位降级到详情里
- 每行：图标 · 名称 · 版本 · 来源徽章（内置/商店）· 描述 · 详情 · 开关
- 顶部：搜索 + 分段筛选（全部/已启用/已停用/第三方）
- **开关就地生效**（2026-10-22 晚，见下节「插件生命周期」）——「保存并重载」已删除，
  一条让人以为必须重载的保存条本身就是误导
- Chrome 扩展搬到 Chrome 设置 · 扩展程序（通道不同，别混；扩展启停仍要重载，那是
  electron-chrome-extensions 的注册机制，跟自有插件不是一回事）

**商店契约 v1（可以开始填内容了）**
```
plugins/store-registry.js   →  window.OPENLOOM_REGISTRY = { version, plugins: [...] }
条目: { id, name, version, author, description, icon?, color?, slots, download?, homepage?, builtin? }

安装目录: <userData>/plugins/<id>/          （仓库内 plugins/ 只放内置件，升级互不覆盖）
主进程 IPC: plugins:list / install(zip) / uninstall(id) / folder / pick
安装链路: zip → 解压到临时目录 → 找 manifest.json（允许套一层）→ 校验 id → 搬到用户目录
加载链路: 启动时 pluginsList() → 逐个 <script src="file://<dir>/<main||index.js>">
         → OpenLoom.register → 宿主已就绪则**立即激活**（activateOne）
```
- 用 `.js` 而不是 `.json` 装清单：`file://` 下 `fetch` 本地 JSON 会被 `origin=null` 拦掉
- `OpenLoom.register` 支持「宿主就绪后注册即刻激活」——这是商店插件不用重启应用的前提
- 卸载只允许删受管目录下的直接子目录（路径穿越防护 + id 白名单正则）

**安全边界（必须先说清楚）**：v1 的第三方插件与壳层**同层运行**，能碰 DOM / localStorage /
全部宿主 API。所以商店上架必须是审核制；真要放任意三方脚本，前面得先补隔离层（iframe 或
Worker + 权限代理）。`manifest.permissions` 目前只是声明，运行时不强制——这条在路线图里。

**已验证**：造了一个 demo 插件 zip → 从设置页安装 → 落到 userData → 重载后自动加载并激活
（`_ctx` 就绪）→ 出现在「已安装的第三方」→ 卸载后目录清空。整条链路真跑过，不是画饼。

## 插件生命周期：为什么以前必须重载，现在不必（契约 v1.1，2026-10-22）

**问题的本质不是 Electron，是「没有卸载出口」。** 插件是 `<script src>` 直接执行的：文件一跑
就 `OpenLoom.register()` → `activate()` 跑到底。JS 没有「卸载模块」这回事——从数组里删掉一项，
闭包不会释放、`setInterval` 不会停、`document` 上的监听照样响应、webview 还挂在那儿。
而「停用」在旧版里的真实语义是「**下次启动别加载它**」（`isPluginDisabled` 只在注入脚本前
判断一次），所以让这个判断重新发生 = 重载外壳。代价是所有标签重建、面板关闭、流式输出中断。

**v1.1 的做法：插件要资源，就向 ctx 要。**

| ctx 方法 | 拿到的东西 | 停用时 |
|---|---|---|
| `ctx.on(evt, fn)` | 宿主事件订阅（返回 off） | 自动解绑，并加一道 `p._active` 闸门防残余 emit |
| `ctx.interval / ctx.timeout` | 定时器 | 自动 clear |
| `ctx.style(css)` | `<style data-plugin>` | 自动移除 |
| `ctx.root(el)` | 自己创建的 DOM 根 | 自动摘出文档 |
| `ctx.onDispose(fn)` | 任意清理逻辑（SDK 销毁 / webview 关闭 / 模块级变量归零） | 逆序执行 |
| `ctx.deactivate` | 插件自己的收拾逻辑（可选） | 最先跑 |

`OpenLoom.enable(id)` / `disable(id)` / `unregister(id)` 是三个新入口，对应激活 / 停用回收 /
停用并从注册表摘掉。外壳在 `onPluginStateChange` 里做三件事：**关掉该插件的面板、删掉它的
面板宿主 div（否则 iframe/webview 还活着 = 没停）、重画插件栏与工具栏**。设置页的开关因此
变成即时的，不再有「保存并重载」。

**注入到 guest 页面里的东西，托管回收够不到**，得插件自己发清理脚本——这是唯一的例外，
已在契约里写明：`dark-mode` 撤 `#ma-dark`、`workbench` 调 `window.__olPickCleanup()`（划词浮标）。

**已验证**（真机，不是画饼）：单插件启停 ×2 方向（开关 / 计数 / 存储 / `isActive()` 全对）；
workbench 开着面板时停用 → 面板关闭 + `#wb-layer` 消失（webview 真销毁）+ 图标摘除；
重新启用后图标回到原位置、面板照常渲染；连续启停 3 次后 `.wb-ctxpill` 仍只有 1 个、`#wb-menu`
仍只有 1 个（没有 DOM/监听叠加）。

**还没做（下一步）**：`<script>` 注入仍是「执行一次」的，所以改插件源码还得重载才能重跑。
真正的热重载需要：manifest 先建壳（按需注入）+ 用 `new Function(src)` 代替 script 标签
（可重复执行、能 try/catch）+ 重扫 `plugins:list`。v1.1 是它的前置——没有可卸载，热重载
只是把泄漏从「重启清」变成「每次改代码清一遍」。

## 插件管理：三种通道（2026-10-22 yanhao 定稿）

插件不是只有「一个设置页」这一种管法。按**管理的重量**分流，每条通道只干自己那档事：

| # | 通道 | 位置 | 适合什么 | 例子 |
|---|---|---|---|---|
| ① | 行内「⋯」菜单 | 设置 · 插件 → 每行``⋯`` | 一个开关 / 一次选择就能说清的 | 截图存哪个目录 |
| ② | 设置 · 扩展 → 独立页 | 设置侧边栏「扩展」/ `manifest.settingsPage` | 需要列表、分组、增删的 | AI 工作台订阅清单 |
| ③ | 在网页中打开 | 新标签打开扩展自己的页面 | **别人写的** Chrome 扩展 | 秀米插件的 popup |

**判据**：能用一个开关说清 → ①；需要整页横向空间 → ②；不是我们的契约 → ③。
③ 的铁律是**不改它的操作逻辑**——OpenLoom 只提供 chrome.* API 与加载能力，扩展的
popup/options 原样在标签里跑。

**① 菜单的结构**（卸载也在这里，2026-10-22 从详情区搬上来）：

```
⋯ → [ 保存位置 · 默认（系统「下载」目录） ]   ← manifest.menu type:'dir'
    [ 完成后提示            (开关) ]          ← type:'toggle'
    ──────────
    插件设置…                                  ← 有 settingsPage 才出现（跳到 ②）
    重新加载（热载入）
    查看详情 / 收起详情
    ──────────
    卸载                                       ← 仅第三方，红字
```

- 卸载搬家的理由：展开区是**读信息**的地方，破坏性动作藏在读者不该去的位置。
  现在它和别的管理动作在一起，红色只标「这一步会丢东西」。
- 菜单 `z-index` 用 `calc(--z-modal + 10)` = 810：它是**从设置页里弹出来的**，
  用 `--z-menu`(700) 会被设置整块盖住（实测只露右边一条，和插件栏那次同一个坑）。
- 第三方插件的列表数据来自主进程扫的 `manifest.json`，**不含运行时声明的 menu**，
  所以列表要用已注册实例补齐（`thirdList` 的 map），否则菜单里看不到插件自己的设置项。

**Chrome 扩展搬家**：从「Chrome 设置 · 扩展程序」挪到「设置 · 扩展」。
理由：它和 OpenLoom 插件是**同一件事的两个通道**，放在 Chrome 设置里等于说它是
浏览器原生功能。同时把「保存并重载」改成**开关即刻生效**——`ext-prefs:apply` 本来就能
在运行时 `loadExtension` / `removeExtension`，拿整页重载（标签全灭、工作台掉线）
换一次启停是纯浪费。

**顺带修掉的隐形 bug（禁用扩展从来就没生效过）**：禁用名单用 `manifest.name` 当 key，
而候选清单用目录名当 key。`I-dont-care-about-cookies` 的显示名是
「I still don't care about cookies」——两个 key 对不上，于是「卸载」按显示名命中、
「装载」按目录名判定为「未禁用」，**刚卸掉就被原样加载回来**，表现就是开关拨了没反应。
修法：`listLoadedExts` 用路径反查候选 key（`candKeyOf`），前端一律用 `key` 存禁用名单。
实测：禁用 → 3 个变 2 个且不回流；启用 → 回到 3 个。

## 热载入 v1（2026-10-22 落地）

以前改插件源码要重载整个外壳。现在：

```
菜单「重新加载（热载入）」
  → shellBridge.pluginsRead({rel:'plugins/x.js'} | {dir, main})   // 主进程读源码
  → OpenLoom.reload(id, code)
       unregister(id)                  // 必须：不摘掉旧实例，register 会因 id 重复被拒
       new Function(code).call(window) // 必须：<script> 同 src 只执行一次，重插不会重跑
       重新登记 → activate → onPluginStateChange
```

- 读源码走主进程：壳层是 `file://`，`fetch` 任意本地文件会被 `origin=null` 拦掉。
  `plugins:read` 只放行两个根（仓库 `plugins/*.js`、`<userData>/plugins/<id>/`），不是通用文件读。
- 内置插件的来源在 `register` 时用 `document.currentScript` 记进 `_src`（new Function 下为空，
  `reload` 会把旧值接回去）。
- 失败即留在「已停用」：热载入不能变成把应用拖下水的方式。
- **实测**：改 `name` 字符串 → 重载 → 列表里真的变了 → 重载回原文件 → 名字复原；
  `workbench` 热载入后面板被拆（符合预期），再点图标即重建，历史对话从 storage 恢复。

## 插件商店设计提案（2026-10-22，yanhao 要方案：像 dsh-market 那样自动收集 GitHub）

**一句话**：GitHub 是仓库，OpenLoom 只维护一份**索引**。不做上传、不做账号、不做评分社区。

### 1. 发现（自动搜集）
作者在仓库打 **topic `openloom-plugin`**，`manifest.json` 里写 `"openloom": {"apiVersion": 1}`。
索引构建器用 GitHub Search API 增量拉 `topic:openloom-plugin pushed:>上次时间`，
满足以下任一条即收录：有 release 资产 `.zip`，或仓库根目录有 `manifest.json`。

### 2. 收录（只 review 清单，不 review 代码）
自动 PR 到 `openloom/registry`（只放 JSON）：

```json
{ "id": "screenshot-pro", "repo": "owner/repo", "release": "v1.2.0",
  "zip": "https://…/screenshot-pro.zip", "sha256": "…",
  "manifest": { "id": "…", "name": "…", "version": "…", "apiVersion": 1,
                "permissions": ["capture"], "slots": ["grid"] },
  "stars": 42, "verified": true }
```
CI 只查三件事：schema 合法、权限在**白名单**内、zip 的 sha256 与 manifest 的 id 一致。
`verified` = 作者实名/仓库有 CI/历史无违规，不做人工逐行审计（说清楚比装样子诚实）。

### 3. 客户端
主进程拉 `registry/index.json`（ETag 缓存，离线可用缓存副本）→ 渲染进程只看这份 →
安装 = 下载 zip + **校验 sha256** + 解压到 `<userData>/plugins/<id>` + 热载入（现在就能做到）。
没有网络也能用「从文件安装」，两条路共用同一个安装函数。

### 4. 合规校验（「符合设计规范」怎么落地）
- **静态**：manifest schema（id 正则、version 语义化、permissions ⊆ 白名单）；
  禁止外链 `<script src="http…">`；包体 ≤ 2MB；不得 `require` Node 模块。
- **权限**：白名单分级——`capture` / `storage` / `tabs`（读标签）/ `page-inject`（注脚本）。
  后两个在安装时弹**一次**确认（列清楚它要什么），不是静默授予。
- **运行时**：S3 加隔离层（独立 session + 禁网开关）。在那之前，商店**只放 verified 包**。
- 顺手提供 `openloom-lint`（一个 200 行的 Node 脚本，CI 里跑同一套规则），
  作者本地先自查，避免 PR 来回。

### 5. 明确不做的
上传服务（GitHub 就是）、账号体系（没有）、评分评论（没有维护成本才可持续）、
付费（先不做）。Chrome 扩展**永远不进这个商店**，入口指向 Chrome Web Store——
两条通道各有各的来源，混在一起只会让「谁审核了什么」说不清。

### 6. 落地顺序
- **S0 已完成**：本地 `store-registry.js` 清单 + zip 安装 + 目录管理 + 热载入
- **S1**：远程 `index.json`（GitHub Pages 静态托管）+ 一键安装 + sha256 校验
- **S2**：GitHub Action 每天搜 topic → 生成 diff PR（自动收集，人只点合并）
- **S3**：安装前权限确认 + 受限模式（隔离层，与「插件契约 v2」同一批）

## AI 工作台设置：订阅式（2026-10-22，参照 dsh 的 subscriptions 插件）

dsh 的 subscriptions 是四层：**provider（来源）→ 账号 → 可用模型（勾选可见）→ 默认模型**。
平铺「名称 + URL + 类型」的表格表达不了这个结构，所以重做成：

```
├ 网页 · 共享登录态   [+ 订阅]   每行: ○默认 · 名称 · 域名 · [登录][打开][删除] · [可见]
├ 本机 dsh           [+ 订阅]
└ API 网关           [+ 订阅]
标签共享
└ [共享胶囊]（开关，默认开）
```

- **顶部「默认模型」概览卡已撤（2026-10-22）**：它和每行的单选 + 「默认」徽标重复，
  而且唯一的作用（选默认）在行里就能做。页面从 provider 卡直接开始
- **「订阅」从目录里挑**（Gemini / ChatGPT / Claude / Copilot / DeepSeek / 豆包 / Kimi），
  不让用户从空白 URL 开始填——这才是订阅语义
- **可见（visible）**：关掉 = 不出现在对话的模型下拉里，配置保留。实测关掉后 `models()`
  少一项、开回来又出现
- **默认（isDefault）**：全局唯一，删掉当前默认会自动把第一条设为默认；模型下拉的兜底顺序
  是「上次用的 → 默认 → 第一个」
- 数据仍在 `miniarc.plugin.workbench.list`，只多了两个字段，旧数据自动补齐（`visible` 缺省为真）
- **说明性文字撤两条（2026-10-22）**：「小窗登录」「模型下拉的来源」这类解释在动作发生处
  （登录按钮 tooltip、可见开关）已经能看懂，单独占两行只是噪声

### 行的控制区对齐（2026-10-22，yanhao 定稿）

插件页（`.plug-row`）与工作台（`.subs-row` / `.set-row`）的开关必须在**同一条竖线**上：

1. **开关永远收尾**——动作按钮（登录 / 打开 / 删除）成组放在开关左边，否则开关位置会随
   按钮数量漂移（Gemini 行四个控件、网关行两个控件，开关就错开了）
2. **主列真的撑开**——`.grow` 必须 `flex:1; min-width:0`。只靠文字自然宽度时，短文字的行
   会把开关留在中间（实测「网关（API）」那行）
3. **行内距统一到 32px**——body 20（`.set-row` / `.plug-row` 再 +12）与订阅行
   （card 0 + margin 6 + padding 6）算出来必须相等。实测两页开关右缘都是 `right:958`

**破坏性操作红底**：`mkMiniBtn(text, cb, title, primary, danger)` 加第五个参数 `danger`
（`#ff3b30` 红底白字），用于「删除」（订阅项）与「卸载」（插件详情）。灰底留给普通次操作——
红色只标「这一步会丢东西」。

### 订阅行的图标 = 被订阅方的官方 mark（2026-10-22，yanhao 要求）

**禁止用名称首字母当图标**。Gemini / ChatGPT / Claude / DeepSeek 的字头是 G / C / C / D，
缩成一个小方块后彼此无法区分，等于没有图标。

- 图片落在 `assets/brands/<id>.png`（24~64px 官方 favicon，本地文件、无外链、离线可用）
- 映射表 `BRAND_ICON` 在 `renderWorkbenchSettings` 上方；`brandChip(id, kind)` 统一出口，
  订阅行与订阅目录都用它
- 视觉：白底 20px 圆角块 + `0 0 0 1px rgba(0,0,0,.08)` 发丝边，图片 16px `object-fit:contain`
  ——官方 mark 自带底色（Claude 砖红方块、Kimi 黑方块），套类目色会撞色
- 没有官方 mark 的（API 网关这种自建通道）退回**类目图标**（globe / bot / zap），仍然不用首字母

## 划词即问（2026-10-22，原「问问 dsh」插件并入工作台）

`plugins/ai-assistant.js` 已删除。它原本是一整个插件 + 独立对话面板，等于**第二套对话框**；
实际只有「把网页里选中的这段字交给 AI」一个动作，问谁应该由工作台的模型下拉决定。

**链路**：注入浮标 → 选区上方浮出「问问 AI」→ 点击经 `console-message`（前缀 `__OL_PICK__`）
回传外壳 → `applyPick()` 存进 `picked` → composer 上方出现引用条 → 发送时并进 prompt。

- **注入**：工作台 `activate` 里订阅 `webview-dom-ready`，并补注一遍 `getAllWebviews()`
  （插件可能在标签就绪之后才激活）。每个 webview 只挂一次 `console-message`（`WeakSet` 去重），
  脚本自带 `window.__olPickCleanup()`，停用时由 `deactivate` 调（注入物在 guest 里，壳层够不到）
- **一次性引用**：`picked` 是**一份**，不是列表；composer 上方的引用条带 ✕ 可取消，
  发送后自动清空（Chrome 的 Ask Gemini 语义）
- **上下文优先级**：划词引用是**第一等上下文**，不受「共享胶囊」总开关约束——那个开关管的是
  「把标签页给 AI 看」，而引用是用户刚刚亲手选的。`ctxBlockForPrompt()` 里两者分开累加，
  只有引用没有共享页时用另一句题头（「以下是用户在网页中主动选中的内容」）
- **消息内呈现**：用户气泡里先摆竖线引用块（`.wb-quote-msg`，引文 + 提问分两段），
  聊天记录把 `quote` 一起存进 `chatStore`，重开面板仍在
- **引用的时效**：引用只对**当轮**有效。`sendGw` 的历史只取 `m.text`（问题文字与回答），
  不重发上一轮的引文原文——所以第二轮追问「那台风扇转速多少」时模型看不到那份引文，
  要接着问得重新引用。这是刻意的省 token 取舍，写在这里免得被当成 bug 反复排查
- **请求体取证（唯一可信的验收方式）**：不看模型答得对不对，看它**实际收到了什么**。
  启动时带 `OL_GW_DUMP=/tmp/ol-gw.json`（`main.js` 的 `gw-chat` 里，默认关闭、不写 Authorization），
  每次网关请求都会把 `{model, messages}` 落盘。用金丝雀字符串（如随机设备编号 `OL-8842-QK`）
  做 A/B：有引用 → `messages[0]` 含金丝雀；清空引用 → 请求体只剩问题、不含金丝雀，
  模型回「请提供你需要我提取编号的那段记录」。**不要用「答案是引用第一句」的题目自证**——
  那种题目无法区分「读了引用」和「抄了题目」
- **这个出口抓到的真 bug**：`sendMessage` 先把本轮问题 `chatPush` 进历史，`sendGw` 又
  `slice(-12)` 带上，导致同一个问题以两条连续 `user` 消息发出（浪费 token，模型可能当追问）。
  已修：只在末尾那条与当前 `text` 同文时 `pop` 一次
- 公开 API（测试/控制面用）：`OpenLoom.get('workbench').api.pick({text,title,url})` / `.quote()`


## dsh 深度链接机制（2026-10-20 构想，yanhao 提案，未排期）

定位：OpenLoom 是「针对 dsh 优化的浏览器」，dsh 从「被调用的引擎」升级为
「驻留的伙伴」。两大能力，均待实现：

### 1. DeepSeek Harness 启动器（浏览器即启动器，2026-10-20 已落地 v1）
- 命名：面板/插件名一律「DeepSeek Harness」，不叫 dsh 启动器。
- **v1 实现（plugins/dsh-launcher.js + main.js IPC）**：
  - IPC：`dsh-status`（pgrep 探活）/ `dsh-spawn`（spawn dsh web --port 3080，detached，
    日志 /tmp/dsh-web-launch.log）/ `dsh-kill`（pkill）/ `dsh-board`（任务+用量聚合）。
  - **任务态数据源 = 会话文件信号**（~/.dsh/sessions/<workspace>/session-*/）：
    活跃 = session.v4.jsonl.zstd / session.lock 的 mtime 在 90s 内（dsh 正在写）；
    已完成 = 写入停止（且仅展示 24h 内的）；**待审批 v2 接**——dsh 审批是
    `ctx.remote.$on("approval/request")` 服务端推送（dsh-client-ui-approval 源码实证），
    本地文件无信号，需主进程接 dsh-client-connection 的 remote 通道。
  - **任务列表规则**（yanhao 定稿）：三态点色 活跃=蓝 / 待审批=amber / 已完成=绿；
    上限 5 条；**已完成且已读的不显示**（已读存 ctx.storage，点任务行或点通知即记已读）。
  - **启停 toggle**：同一按钮，未运行=绿「启动」▶ / 运行中=红「停止」■；重启=蓝 ⟳。
  - **token 统计**：底部「今日已使用 N tokens」，1 分钟自动刷新 + 手动按钮；
    数据源 ~/.dsh/dsh-usage/usage-ledger.json（days[YYYY-MM-DD][provider][model] 的
    input+output+reasoning 合计，本地日）。
  - **联动通知**：主进程 5s 轮询检测 活跃→已完成 转变 → `dsh-notify` 广播全窗口 →
    插件弹全局右上角悬浮卡（body 层 z270，绿=完成 / amber=待审批），点击跳转
    dsh web 标签（优先 activateTab 已有 3080 标签，否则 openTab）并记已读。
- **dsh web 鉴权备忘（已实证）**：launch token 是一次性的（换 24h cookie 即作废）；
  cookie 名 = `dsh-auth-` + b64url(sha256(authority))，值 = v1.payload.HMAC-SHA256，
  secret 持久化在 ~/.dsh/.credentials.yaml 的 records["client-connection/browser-session"]。
  **主进程可自签 cookie 直接调 dsh web API**（已验证过鉴权），v2 接 remote 通道时用。

### 2. dsh → 浏览器反向控制通道（核心「特别机制」）
- 现状：Ctrl API 已是地基，但调用方向只有「外部 → 浏览器」；dsh 侧还没有
  正式接入方式（dsh 端接收插件未做，呼应 2026-10-20 遗留项）。
- 设计：把 Ctrl API 升格为「浏览器控制面」，dsh 通过 skill-mcp-manager
  registry 注册一个 OpenLoom MCP（stdio 包装 arcctl.js，或 HTTP 直连
  localhost:8787），dsh 任意 profile / 会话即获得浏览器工具组。
- 能力分层（渐进）：
  - **L1 观察**：/status · /screenshot · /eval（只读 DOM）· 读标签源码；
  - **L2 操作**：/open /navigate /close /active /back /forward /reload；
  - **L3 插件面**：插件向控制面**注册工具**（LaterOn 注册 lateron.list /
    lateron.add / lateron.done…，未来插件同理）；`GET /tools` 统一发现。
- 关键契合「万物皆插件」：控制面能力不是硬编码清单，而是插件向 registry
  声明「我向 Agent 暴露什么」——即插件契约 v2 的方向。
- 安全：仍只绑 127.0.0.1；插件注册 tools 需用户逐插件授权（沿用启用/禁用
  模型）；token 方案留作第三方插件市场引入时的升级项。
- 前置依赖：dsh 端接收插件/工具注册能力；dsh 账户充值后复测 L1 全链。
- **✅ L0 事件线已落地（2026-10-20）**：`dsh-openloom-bridge`（个人插件，
  `~/.dsh/plugins/dsh-openloom-bridge/`，symlink 进 profiles/web/node_modules
  并登记 dependencies + bundles）。范式照抄 dsh-whale-widget：
  `root.inject(['webServer','credentials','connection'], ctx => ctx.on('session/event', …))`。
  监听 `approval/asked`（待审批）· `approval/*`（解除）· `turn/end`（预留），
  fire-and-forget POST 到 Ctrl API `POST /dsh-event`（1s 防抖、失败静默）。
  main.js 侧维护 `dshApprovals` Map → `dsh-board` 输出 approval 态 + 广播
  `dsh-notify` 通知卡。这就是 dsh→浏览器反向通道的第一根实线：**事件主动推，
  不是浏览器轮询**。后续 L1/L2 沿同一插件扩展即可。

## 无宿主降级与静态骨架（2026-10-22，yanhao 报「WorkBuddy 侧边栏显示不全」）

**现象**：在 WorkBuddy 预览面板里打开 index.html，只剩「搜索或输入网址」「标签」
「＋ 新标签页」三行静态文字，插件格 / 扩展图标 / 标签行 / Spaces 全不见；同一个文件
用浏览器打开完全正常。

**判据**：能看到的正好是 HTML 里手写的文本节点，消失的全是 JS 现造的节点——说明
该容器不执行页面脚本（iframe sandbox 少了 allow-scripts，或宿主策略禁 JS）。
不是布局错，也不是宽度被挤。

**两条修法（互不替代）**：

1. **静态骨架**（渐进增强契约）：侧边栏的工具栏 / 8 格插件位 / 一行标签 / Spaces 胶囊
   写进 HTML，统一打 `data-skel` 标记。脚本启动时各 render 函数本就 `innerHTML=''`
   重建，骨架自然退场；`#ext-row` 那种不会被 render 覆盖的位置由启动末尾统一
   `querySelectorAll('[data-skel]').remove()` 兜底。**骨架只复刻结构与配色，不写假数据**
   ——它必须和真实 manifest 一致（夜/译/图/AI/DS/LO + 两个空位），否则会误导调样式。
2. **无宿主降级**（`HAS_HOST = !!window.shellBridge`）：
   - 不调用 `OpenLoom.initHost` —— 插件停在「已注册未激活」，图标照常渲染，点下去静默；
   - `showRecovery` 直接返回 —— 否则任何要 shellBridge 的插件激活即抛错，
     故障自愈用遮罩把整屏盖死，这正是「界面被挡住」的那层黑；
   - body 加 `.no-host`，`#views::after` 显示「网页渲染需要桌面端」；
   - `<noscript>` 再补一句静态快照说明。

**顺带加固**：`#sidebar { flex: 0 0 224px }` —— webview 的合成层会把 main 的最小宽度
撑大，侧边栏被 flex 压缩后插件格与标签行就是"显示不全"的另一种形态。

**边界**：骨架不是第二套 UI。它只在脚本缺席时可见；任何需要交互/数据的东西不允许
写进骨架（否则两套真相源必分叉）。

## 侧边栏收起 / 左缘呼出（2026-10-22）

**入口**：顶排右端一枚 26×26 图标按钮（`#sb-toggle`，panel 图标）——位置见下节「顶排归属」。
收起后按钮随侧边栏一起离开屏幕。

**收起怎么实现**（关键决策）：收起态侧边栏变成 `position: fixed` 覆盖层并
`transform: translateX(-100%)`，**不改宽度**。因为改宽度会让 main 跟着变，webview 每次
都要重排 + 重建纹理；鼠标来回扫左缘就变成连续抖动。改成覆盖层后，收起只发生一次布局
变化（侧边栏脱流，内容区一次拿到全宽），呼出全程只动 `transform`，webview 宽度恒定。

**呼出**：左缘热区 `#sb-hot`（`z-index: calc(--z-sidebar - 1)`，压在网页之上、侧边栏之下），
宽度 **12px**（2026-10-23 由 7px 放宽，yanhao 说难点中；代价是网页最左 12px 点不到）。

> **那条 3px 灰竖条已删除**（2026-10-23 二次，yanhao 问「是设计还是 bug」——是设计，他不要）。
> 原来 `#sb-hot::after` 画了一条 46px 高、16% 黑的圆角竖条当「这里能呼出」的视觉提示，
> 收起态在屏幕左缘留下一条灰边，观感像没清干净的残影。现在热区仍是 12px，但**完全不可见**：
> 收起态的画面干净，是 Arc 式取舍的一部分。别再「好心」加回任何示能提示。

**收回的宽容度（2026-10-23 重做，同日二次重构判定源）**：原来是「离开侧边栏 140ms 就收」，
实测飘一下就消失。改成 **冷静期**：`SB_CLOSE_MS = 600ms` 内回来就不收。

**判定源必须是真实光标坐标，不能是鼠标事件（2026-10-23 修掉的真 bug）**：
yanhao 报「鼠标快速移到地址栏上方，侧边栏就被判定移出收回了」。根因不在宽容度，而在
**事件在这一块天然是错的**：侧边栏顶部 46px 的拖拽条与收起后的左上抓取角都是
`-webkit-app-region: drag`，在 Electron 里属于**非客户区**，Chromium 不往渲染器派发任何
鼠标事件。指针一进顶部区域，渲染器立刻收到 sidebar 的 `mouseleave`（以为鼠标走了），
之后既没有 `mousemove` 也没有 `mouseenter` 来撤回，冷静期一到就收。指针压在 `<webview>`
上同理（guest 不回传事件）。→ 凡「命中非客户区/guest」的位置，事件判定必然误判。

现在的判定：**心跳 + 真实坐标**
- 主进程 IPC `win-cursor` 返回 `screen.getCursorScreenPoint() − win.getContentBounds()`，
  即光标在视口里的坐标（`getContentBounds` 而非 `getBounds`：视口原点就是内容区原点）。
- peek 期间渲染侧每 `SB_TICK_MS = 140ms` 问一次，落在**侧边栏矩形**或**收起后的左上抓取角**
  内就算「在」→ 取消计时；否则才开始计时。
- `mouseleave` / `mousemove` 降级为「提前 arm / 提前 cancel」，只影响响应快慢，
  不再能单独决定收回。
- 拿不到坐标（窗口不可见/最小化/非 Electron）时**保守保留**并取消计时 —— 曾经因为
  「null 就什么都不做」，让已 arm 的计时器到期误收过一次。
- 无宿主（浏览器预览）没有这条通道，退回纯事件判定，可接受。
- 心跳用 `MutationObserver` 挂在 body class 上自动启停 —— peek 无论从哪条路径进入
  （事件、脚本、Ctrl API）都跟得上，漏启就会退回纯事件判定、重踩这个坑。

**状态**：两个 body class —— `sb-collapsed`／`sb-peek`，落 `miniarc.sidebarCollapsed`，
重启保留（静默恢复，不弹 toast；手动切换才提示怎么呼出）。

**连带调整**：`body.sb-collapsed #plugin-panel { left: 0 }`（抽屉面板不再留 224px 空档）、
`.preview-only-tip { left: 0 }`。

**实测（真机 1200×800）**：收起后 main 与 webview 均 1200（侧边栏脱流）；`elementFromPoint(3,400)`
返回 `sb-hot` —— 覆盖层确实压得住 webview 的命中测试；呼出时侧边栏 x=0、webview 仍 1200
（零重排）；移开后回 -224。

**2026-10-23 判定回归（真光标，坐标换算先行校准：屏幕 (384,117) → 视口 (120,22)）**：

| 光标停在 | 结果 |
|---|---|
| 地址栏上方拖拽条 (120,20) | 保持（修前必收） |
| 红绿灯旁 (40,24) | 保持 |
| 顶栏右端 (220,18) | 保持 |
| 左上抓取角 (30,6)，收起态 | 保持 |
| 侧边栏中部 (120,420) | 保持 |
| 网页区 (700,400) | 0.66s 后收回 |
| 窗口外 / 失焦 | 收回 |

「斜向甩到顶部」连测 5 轮，5/5 保持。

**测试手段备注**：`screencapture` 之外，macOS 上移动真实光标用 Swift + CoreGraphics
（`CGWarpMouseCursorPosition` + `CGEvent.mouseMoved`），比装 pyobjc 轻。注意：
**合成 mouseMoved 事件送达 Chromium 并不稳定**（7 次移动只到 1 次），所以「真实 hover 呼出」
这一步在自动化里不可靠 —— 验证判定逻辑时直接置 `body.sb-peek` 或用合成 DOM 事件建立 peek，
再用真实光标移动去测判定，二者分工。

## 设置页按钮列右对齐（2026-10-22）

AI 工作台设置页三张 provider 卡的「＋ 订阅」原来紧贴说明文字停在中段，三张卡位置各不同。
根因：标题容器带 `class="grow"`，但 `.grow{flex:1}` 只在 `.set-row` / `.subs-row` / `.plug-row`
作用域里定义过，`.subs-head .grow` 没定义 → 主列不撑开。

修法：补 `.subs-head .grow { flex: 1; min-width: 0 }`。三张卡的按钮右缘统一到 12px 缩进，
与行内开关同一条竖线（12 = 卡片 6 margin + 行 6 padding）。订阅目录弹层里的「订阅」按钮
本来就靠 `.subs-row .grow` 撑开右对齐，实测无需改动。

### 顶排归属（2026-10-22 修正，同日二次修正位置）

yanhao 定了顶排的归属：**与红绿灯同一排、在地址栏上方，收起侧边栏时红绿灯一起隐藏**。
第二轮把开关钉到右边：**右缘对齐地址栏右缘，垂直中心对齐红绿灯中心**。

- `#sb-toggle` 在 `#drag-strip` 里：`position: absolute; right: 12px; top: 11px`，26×26，
  `-webkit-app-region: no-drag`。
  - `right: 12px` = `#url-row` 的左右 padding → 实测按钮右缘 211 = 地址栏右缘 211（侧边栏
    224 宽含 1px 右边框，内容盒 223）。**改 url-row 的 padding 就要同步改这里。**
  - `top: 11px` = 红绿灯中心 24 − 26/2。`main.js` 的 `TL_POS {x:16, y:18}`：三枚灯 20px
    步进占 16..68，垂直中心 = 18 + 6 = 24。**红绿灯是原生绘制、不在 DOM 里**，只能靠这组
    常量对齐，改 `TL_POS` 必须同步改 `top`。
- 红绿灯显隐走 IPC `win-buttons` → `win.setWindowButtonVisibility(bool)`（仅 macOS，
  其它平台返回 false 静默跳过）。渲染侧 `sbSyncLights()` 判据：`可见 = 未收起 || 正在呼出`，
  在收起/呼出/收回/失焦四处各调一次。
- **坑：显示后灯会跑位**（2026-10-22 定量实测）。`setWindowButtonVisibility(true)` 之后
  macOS 把三枚灯挪回默认位：圆心从 (22.8, 23.5) → (15.8, 14.5)，即左移 7pt、上移 9pt。
  表现就是「收起再呼出，灯比按钮高一头、离得也更远」。修法：显示后立刻
  `win.setWindowButtonPosition(TL_POS)` 写回（Electron 44 的 API；旧的
  `setTrafficLightPosition` 已从类型定义里消失）。窗口创建处的 `trafficLightPosition`
  也改成引用同一个 `TL_POS`，两处永不漂移。实测连做 3 个「收起→呼出」来回，圆心恒在
  (22.8, 23.1)。
- 副作用处理：拖拽条随侧边栏离屏后窗口就没有可抓的地方了，所以收起时补一块
  `#sb-grab`（52×12、`left:12px` 让开左缘热区、透明、`app-region: drag`）。
  代价是网页最顶部 12px 不响应点击 —— 比「窗口拖不动」划算。

## 书签插件（2026-10-23 设计并落地，plugins/bookmarks.js）

### 定位：一个 0.2 秒能翻开的地址簿

不是 Chrome 那种书签管理器。搜索优先、集合粗分、不追求层级完美。
四个容器必须各司其职，否则书签会变成「第二套标签」或「更差的 LaterOn」：

| 容器 | 一句话 | 时间尺度 | 用它的判据 |
|---|---|---|---|
| 标签 | 此刻在做的事 | 分钟 | 还要接着做 → 留着 |
| Space | 一组标签的上下文 | 天～项目 | 整组一起切 |
| **书签** | **会反复回来的地址** | 永久 | 为了「回来」 |
| LaterOn | 待读的长文 | 天～周 | 为了「读完」 |

推论：书签插件**不做**阅读状态、摘录、全屏库页 —— 那些是 LaterOn 的地盘。

### 布局：单列（L1）

抽屉 360 − 左右内距 32 = **可用 328**。这个数字直接否掉双列：
左列 104 + 间距 10 之后标题只剩 214px ≈ 中文 15 字，稍长就截断。

- **搜索框**：**36px 高 / 14px 字 / padding 0 10**，与命令面板 `#pal-input` **完全同尺寸**
  （yanhao 2026-10-23 指定）。命令面板的 input 本身无底无边（白卡上），抽屉里需要一个字段感，
  所以保留 `#f3f3f5` 底 + 圆角 9，聚焦换成白底 + 3px 蓝环（同 `#urlbar` 的规则）。
- **集合胶囊** 24 高、radius 12、dot 6px：复用 Spaces 的语言，但**选中态不能用「白底+阴影」**
  ——抽屉是白底，那样等于没选。改成 `rgba(10,132,255,.12)` 淡蓝底 + 蓝字。
- **列表行** 38 高：favicon 18 + 标题 13 + 域名 11（`#a0a0a6`），悬停 5% 黑并浮出 `⋯`（18×18）。
- **分组**：只有「全部」视图按「今天 / 昨天 / 本周 / 更早」分组；集合视图不分组（子文件夹已经排在最前，
  再套一层分组就是两层标题打架）。分组标签 11px `#a0a0a6`。

### 色彩：跟壳，不跟 plugin-tokens.css

`assets/plugin-tokens.css` 是**暖纸色**（#f4f2ec / 橙 #ff5c35），给「仿自家网页 UI」的插件用。
书签是壳层一等公民，必须与侧边栏同一套冷灰语言，否则侧栏冷、抽屉暖，像两个应用。

面板底 `#fff`｜胶囊/搜索/hover `#f3f3f5`｜主文字 `#1d1d1f`｜次要 `#6e6e73`｜弱 `#a0a0a6`
强调 `#0a84ff`｜危险 `#ff3b30`｜集合点色直接复用 `SPACE_COLORS`（不新造色）。

### 数据：直接存浏览器的原生结构（2026-10-23 yanhao 定稿，推翻上一版自造 schema）

**决定**：不发明 `{collections, items}`，**`miniarc.bookmarks` 里存的就是 Chrome `Bookmarks`
文件的原生形状**。理由：数据来源是别的浏览器，迁移过来是什么样就存什么样——自造一层结构
等于在导入时做一次有损翻译，将来导出、再同步都要反向猜。

```jsonc
// 与 Chrome 的 Bookmarks 文件同构（version/roots/children/parentId/type/date_added 全部原样）
{
  "version": 1,
  "roots": {
    "bookmark_bar": { "id": "1", "name": "书签栏", "type": "folder", "date_added": "133...", "children": [...] },
    "other":        { "id": "2", "name": "其他书签", "type": "folder", "date_added": "133...", "children": [...] },
    "synced":       { "id": "3", "name": "移动设备书签", "type": "folder", "date_added": "133...", "children": [...] }
  }
}
```

节点两种：`type: "folder"`（有 `children`）与 `type: "url"`（有 `url`）。`children` 的顺序
就是显示顺序，`parentId` 指回父节点，`date_added` 保持 Chrome 的「1601 起微秒」字符串。

**自有字段直接挂在节点上**（`color` 给文件夹上色、`pinned` 标记钉在书签栏、`fav` 缓存图标）。
Chrome 导出时会忽略未知字段，不影响往返；这比另开一个 `extra` 平行表更不容易走失。

**旧数据迁移**：现有扁平数组 `[{title,url}]` → 逐个生成 url 节点塞进 `roots.other.children`，
`id`/`guid` 按 Chrome 的规则补发，`date_added` 用迁移时刻。只做一次，迁移后 `loadBookmarks`
只认对象形态，数组形态进兼容分支（读到就迁，不报错）。

**同步改造**：`tools/chrome-import.js` 的 `readBookmarks` 目前把树压平（只留 title/url/folder），
必须改成**整棵原样返回**，否则前端拿到的已经是残缺数据，再谈「保持原结构」没有意义。

**导航：逐层进入，不画树**（2026-10-23 实现时修正）。上一版写「UI 只展开两层、更深的靠搜索」，
实现后发现这是**死路**：进了文件夹看不出自己在哪、也回不去，深层子文件夹根本点不到。
改成三种视图各管一件事：

| 视图 | 内容 | 分组 |
|---|---|---|
| 全部 | 所有 url 摊平 | 今天 / 昨天 / 本周 / 更早 |
| 集合 | **只显示直接子项**，文件夹排在书签前面 | 不分组 |
| 搜索 | **始终全局**（不受当前集合限制） | 不分组 |

- 文件夹在列表里是一行 38 高的文件夹行（描边图标 + 「N 项」+ 右侧 ›），点进去 = 逐层深入。
- 进了集合就在胶囊下面加一条**面包屑** `全部 › 书签栏 › 前端 › CSS`，每一级可点，当前级灰字不可点。
  面包屑带**环检测**（`seen` 集合）：数据万一有重号，界面降级而不是转死。
- 集合被删时 `col` 自动回「全部」，不留死路。

### 交互

| 动作 | 落点 | 为什么 |
|---|---|---|
| 收藏当前页 | ⌘D · 标签右键 · 抽屉标题栏 ＋ | 三处入口，**不加常驻星标**（地址栏干净是资产） |
| 打开 | 单击 = 新标签 | 守通道分工表（书签/命令面板 → 新标签） |
| 改名 | 双击就地编辑 | 为改 8 个字弹窗不划算 |
| 删除 | **不弹确认**，toast + 5s 撤销 | 撤销比确认便宜，也不打断手速 |
| 新建集合 | 内联输入框 | 沿用 Space 的教训：禁 `window.prompt` |

favicon **不联网**：字母色块兜底，标签真实打开过一次后把 `page-favicon-updated` 缓存进 storage
（host → dataURL）。零请求、零闪烁、不把浏览记录发给第三方图标服务。

不做：书签栏的「全部书签都上栏」、多选批量、云同步、独立设置页（只有 3 个开关，按判据归 ①「⋯」菜单）。

### 书签栏（2026-10-23 改：从「常驻显示选项」改为「点击呼出的备选形态」）

**yanhao 的立场**：不做常驻横条，做成**像插件一样点击呼出 / 关闭**的备选形态 ——
平时不存在，需要时叫出来，用完自动收。

**逻辑推论（本轮确定）：瞬时 ⇒ 只能悬浮，不能占位。**
既然栏是叫出来的，就不该在它出现的那一刻 resize webview —— 为一次两秒的操作让整页重排，
既费性能也打断阅读。所以此前「占位 vs 悬浮」的取舍消失了：
**常驻才谈占位，呼出只能悬浮**。遮挡不再是缺点：用户此刻的注意力本来就在栏上。

**图钉 = 两种形态的开关（yanhao 2026-10-23 追加）**：栏最右侧固定一枚图钉按钮。
- **未钉**（默认）：栏是瞬时的，落在内容之上（半透明毛玻璃，不动 webview），
  Esc / 选条目 / 点外部即收。
- **已钉**：栏常驻，此时**必须占位** —— `#views` 让出顶部 32px，网页从栏下开始。
  理由同上：常驻是要长期共处的，长期共处就不能永远盖住页面顶栏。
- 点图钉只切「是否让位」，不切「是否显示」：从常驻变回悬浮时栏仍在，直到点外部才收
  —— 否则用户点一下图钉，栏连同页面一起跳 32px 消失，看起来像误触。
- 状态存 `miniarc.bookmarks.barPinned`，重启保持。

**Arc 调研（2026-10-23，官方帮助中心 + 媒体访谈）**：Arc **没有书签栏**，
官方原话 `Arc for desktop doesn't have bookmarks – we used Pinned Tabs instead`，
用三层替代品顶上：Favorites（侧边栏最顶、纯图标、**上限 12**、跨 Space，「浏览器里的一个小 Dock」）、
Pinned Tabs（每个 Space 一套、可嵌套文件夹）、Peek（从收藏页点外链时浮出预览而非新标签）。
这恰恰是它被骂得最狠的地方 —— Josh Miller 承认「bookmarks 是人们对旧浏览器最不满的第一名」，
而用户的反馈是「没有书签栏我就不用了」。**所以纯抄 Arc 有风险**；我们的答案是：
保留那条横条，但只让它以「叫出来」的形式存在 —— 既不常年占位，也不学 Arc 用 Dock 取代它。

| 形态 | 位置 | 占内容 | 谁用 | 状态 |
|---|---|---|---|---|
| ① Chrome 常驻栏 | 内容区最顶 32px | 永久 | 靠位置记忆的人 | ✅ 由 ③b 实现（用户自己钉出来，不默认给） |
| ② Arc 收藏 Dock | 侧边栏顶部一行图标，≤12、跨 Space | 0 | 每天点的那几个 | ❌ 不做（yanhao 2026-10-23：单层即可） |
| ③a 呼出式书签栏 | 点击浮出、压住页顶 32px | 0（瞬时遮挡） | 收藏多、要找的那类 | ✅ **默认形态** |
| ③b 图钉常驻 | 页面让出顶部 32px | 32 | 天天要翻书签的人 | ✅ **图钉一按就到** |

**为什么不做 Dock**：它是「收藏」的第二种呈现，而抽屉（③ 展开后的全量列表）已经承担了同一个心智；
再加一行 ≤12 的图标，等于在 224px 里塞第二套入口，且与插件格、Spaces 抢同一块顶部空间。
数据层保留 `pinned` 字段，将来要加 Dock 只是多一个渲染出口，不需要改模型。

**排布照 Chrome**：满宽 32 高、左起 8 内距；文件夹在前、散条目在后；
条目 24 高 / radius 6 / favicon 16 / 字号 12.5；右侧依次是 `»` 溢出按钮与 **图钉**。

**材质随形态变**（这是唯一的视觉差异）：
- 悬浮态：`rgba(255,255,255,.72)` + `backdrop-filter: blur(20px)`，半透明压内容之上，液态玻璃同源。
- 常驻态：`#f6f6f8` 不透明 + 底部 1px 分割线。长期共处的东西不该是半透明的——
  半透明在长期阅读里会持续拉走注意力。

**实现落位**：`main` 内加一个 `#bar-slot`（`position:absolute; top:0; left:0; right:0; height:32px`，
`z-index` 高于 `#views`），由壳层 API `setTopInset(32)` 给 `#views` 加 `top:32px` 实现让位
（webview 是 `inset:0` 的子元素，改父级 top 即整体缩高，不逐个改 webview、不重排内容）。

**触发与收起（yanhao 2026-10-23 定：**两个入口都给**，因为这是系统级功能）**：
- **侧边栏导航按钮**（与设置/分栏同一排，`#nav-row`）+ **工具栏按钮**（可钉选 action，默认不上栏）
- 默认快捷键 **⌘⇧B**，**可在「设置 · 快捷键」里自定义**（见下节，这是新能力，壳层目前没有）
- 收起：Esc、选中任一条目、点击栏外。下落 0.18s `cubic-bezier(0.2,0.8,0.2,1)`，透明度同步，无回弹。

**内容来源**：钉住的集合（= Chrome 文件夹）+ 钉住的单条。一条都没钉时按钮置灰，
不弹一条空横条。

**从 Arc 值得借的四点**：① 收藏上限（12）反向约束囤积；② 拖标签进栏 = 收藏（手势入口）；
③ 同一域名导航就地跳、跨域才开新标签（我们守通道分工表：明确开新标签，不引入 Peek）；
④ 可重命名与自定义图标（已并入抽屉设计）。

### 实现补记（2026-10-23 收官，三条都是踩坑后定下的）

**① 拖标签进栏 = 收藏并钉住**（借 Arc 的手势，落地）。侧边栏标签行 `dragstart` 时写
`text/tab-id`，书签栏在 `dragover` 里检查 `dataTransfer.types` 是否含该类型（**dragover 阶段
`getData` 被保护读不到，但 `types` 可读**，这是唯一可靠的准入判据），命中就整条栏套一圈蓝环。
落下即 `setPinned(true)` 并刷新——拖进来的人多半是想长期留着。

**② 书签栏入口 = 工具栏一个视图动作**（与分栏同性质）。落地为 `ACTIONS` 新增
`bookmark-bar`（icon `bookmark`），并进入 `TOOLBAR_DEFAULT` 的 `split` 之后。
两个坑：
- 老用户（含本机）已有自定义 `miniarc.toolbar.pinned`，新默认值对他们**不生效** →
  加一次性迁移 `miniarc.toolbar.migr.bookmarkBar`，只在首次补进列表；
  **只补一次**，之后用户自己删掉不再加回来（尊重用户选择）。
- 按钮亮灭要跟真实状态：栏的状态在插件手里（快捷键也能改），所以按钮每次
  `updateToolbarActive()` 现读 `OpenLoom._bar.isOpen()`，插件在 open/close/setPinned 后回调
  `OpenLoom._barChanged()`。缓存状态一定会错。

**③ 节点编号必须单调，且要能修坏数据**（本轮最严重的一个 bug）。
`mergeTree` 递归造子树时新节点还没挂进 `tree`，若 `nextId()` 只按「树里现有最大值 +1」计算，
**同一棵子树里所有节点会拿到同一个号**。后果不是「显示错」而是**死循环**：
`parentOf(id)` 靠 `children.some(c => c.id === id)` 找父级，重号会让文件夹认自己当爹，
面包屑祖先链自环，渲染进程直接被转死（页面假死，`/ui` 一起失联）。

两道修补：
- `nextId()` 增加只增不减的 `idSeq`，保证同一次递归里发的号不重复；
- `load()` 里跑一次 `repairIds()`（幂等）：重号/缺号重新发号，并把 `parentId` 按真实父子关系重刷。
  已经落盘的坏数据在加载时自愈 —— 否则坏数据永远坏下去。
- 插件侧 `crumbOf()` 仍带 `seen` 环检测：数据再坏也只是少显示一级，不转死。

**④ 重复导入不该堆空文件夹**。`mergeTree` 原先只按 url 去重，文件夹每次新建 →
反复导同一份 Chrome 数据会在书签栏堆出一排同名空壳。改为**同一父级 + 同名即复用**，
往里继续合并子项。实测连续导入两次：第一次 `added=7`，第二次 `added=0`，文件夹数恒为 3。

## 快捷键注册表（2026-10-23 立契约并落地 —— 书签栏的前置）

**现状**：壳层所有键位都是硬编码的 keydown 分支（⌘T / ⌘W / ⌘D / ⌘F / ⌘⇧B…），
没有注册表、没有设置页。全仓搜到的 `shortcut` 全部属于 `vendor/lateron`
（那是 Chrome 扩展自己的快捷键页），与壳层无关。所以「设置里能自定义快捷键」目前**无从落地** ——
设置页没有可读写的东西。

**契约 v1**：

| 项 | 定义 |
|---|---|
| 存储 | `miniarc.shortcuts` = `{ actionId: "Mod+Shift+B" }`。**只存覆盖值**，缺省读默认，卸载即恢复 |
| 注册 | `SHORTCUTS = [{ id, label, def, scope, run }]`，`scope`：`global` / `sidebar` / `panel` |
| 插件注册 | `ctx.shortcut({ id, label, def, run })` —— 宿主并进同一张表，按插件分组展示；插件停用即整组撤掉 |
| 派发 | 统一 keydown → `normalize(e)` → 查表 → `run()`。**禁止再往 keydown 里加 if 分支** |
| 冲突 | 同一组合被两个动作占用 → 后注册的 `console.warn` 并回退默认；设置页红字标「已被 XX 占用」 |
| 设置页 | 设置 · 快捷键：**分组列出「内置功能」与每个插件**，一行一个动作，右侧显示当前组合 |
| 捕获 | 点击右侧组合进入捕获态（行内高亮 + 「按下新组合…」），`preventDefault`，Esc 取消，Backspace 清空 |
| 跨平台 | 界面显示 ⌘ ⇧ ⌥，存储用 `Mod` / `Shift` / `Alt`（Windows 渲染成 Ctrl） |

**设置页信息架构（yanhao 2026-10-23 要求「要展示哪些功能/插件应用了哪些快捷键」）**：

```
快捷键
├─ 内置功能            ← 按 group 二次分组：标签 / 导航 / 视图 / 系统
│   新建标签页                 ⌘T
│   关闭标签页                 ⌘W
│   …
└─ 插件                ← 每个插件一个分组标题（图标 18px + 插件名），没有声明快捷键就不出现
    ⌘ 书签（bookmark 图标）
      打开书签抽屉             ⌘⇧O
      显示/隐藏书签栏          ⌘⇧B
    译 翻译
      翻译当前页               ⌘⇧T
```

**冲突的呈现必须是「当场可见」**，不能等保存时才报：
捕获结束立即全表比对 → 撞了就在该行右侧挂红字「与「关闭标签页」冲突」，并把该行组合框描红；
同一次捕获里被顶掉的那一方回到默认值（不是静默失效）。没有冲突才写入 `miniarc.shortcuts`。
「未设置」是合法状态，显示为灰色「未设置」，不参与冲突比对。

**三条边界**：

1. 只接管壳层按键，**不拦截网页内容里的按键**（webview 内不拦，除非 scope 明确要求）。
2. 录制态必须 `preventDefault()` 吞掉按键 —— 否则按 ⌘W 会直接把标签关了。
3. 允许「未设置」（空字符串），表示该动作只靠按钮触发。

**为什么先做它再上书签栏**：否则 ⌘⇧B 会成为第 12 个 if 分支，而「可自定义」永远无法实现。

## 插件 API 增补（契约 v1.3，2026-10-23 随书签插件落地）

书签插件需要四样本事，壳层原来都没有。补成通用能力，别的插件也能用：

| ctx 方法 | 作用 | 为什么放壳层 |
|---|---|---|
| `ctx.shortcut({id,label,def,run})` | 插件把自己的键位交给宿主统一登记 | 键位必须只有一张表，否则「可自定义」和「查冲突」都无从实现 |
| `ctx.bookmarks()` | 拿到壳层的书签树（同一个 BM 对象） | 命令面板 / Chrome 导入 / 插件必须共用一份真相，插件不另开 localStorage 键 |
| `ctx.barSlot()` + `ctx.setTopInset(px)` | 拿顶部容器、让网页区让出高度 | 几何归壳层（webview 是 `#views` 的子元素），内容归插件 |
| `ctx.menu(items,x,y)` / `ctx.closeMenu()` | 复用壳层统一右键菜单 | 每个插件自己画浮层，圆角和层级迟早走形 |
| `ctx.notifyUndo(text,label,fn)` | 带撤销按钮的 toast（默认 5 秒） | 「删除不弹确认、给后悔药」是硬规矩，应统一实现 |
| `ctx.closePanel()` | 关掉自己的抽屉 | 插件作用域里拿不到壳层的 `closePluginPanel`（它在外壳 IIFE 内，不是全局） |

**停用即撤销**：`OpenLoom.disable(id)` 会调 `host.dropShortcuts(id)` 把该插件的键位从表里摘掉 ——
否则插件停了、键位还占着，按下去没人应答，还挡住别的动作。

**另一个必踩的坑（记录在案）**：`#bar-slot` 只有 `z-index` 是压不住 webview 的 ——
DOM 尺寸全对、就是看不见。必须加 `transform: translateZ(0)` 提升合成层，
和当初「webview 盖住 z 300 面板」完全同一个原因。

## 待办：改名留到发布前

品牌层替换已于 2026-10-23 做完（`window.OpenLoom` 等），**yanhao 决定不再追加改动**：
本地继续这么用，发布前统一做一次全量复核（含 `package.json` name 与 `miniarc.*` 的数据迁移）。

## 系统级通知（2026-10-26，yanhao 提「不要为 dsh 单独做一个通知功能」）

### 起点：一个反例

`dsh-launcher` 原来自己 `appendChild` 一张右上角卡片：`z-index: 270`（字面量，绕过层级体系）、
写死 6 秒消失、无历史、无键盘可达、无去重，停用时还要按 `.dsh-toast` 手动扫一遍 DOM。
功能是通的，但它证明了一件事：**通知只要允许插件各画一版，层级/圆角/退出动画必然走形**，
最后还得回来统一。所以这次不是「给 dsh 换个更好看的卡」，是把通知收归壳层。

### 两根轨，不要合并

| 轨 | 语义 | 判据 | 时长 | 位置 | API |
|---|---|---|---|---|---|
| **notice** 轻提示 | 你刚做的事有结果了 | 用户要不要动手？不要 | 2.2s | 底部居中黑条 | `notify('文本')` |
| **notify** 通知 | 有事找你，可能要动手 | 要 | 6s / 30s / 常驻 | 右上角栈 | `notify({…})` |

合并不行的原因很实际：把「已删除 Space」这种回执也做成一张带标题正文动作的卡，
等于给每条回执都加了一次视觉打断。反过来，把「待审批」做成 2.2 秒的黑条，
等于通知了但没人来得及看。

**一个 API 两种形态**：靠参数类型分流（字符串 = 回执，对象 = 通知），
十几个已经在用 `ctx.notify('…')` 的插件**一行都不用改**。

### 为什么右上角

macOS 与 Arc 的惯例；离地址栏近；不压网页正文主体（Chrome 的右下角会撞上客服浮窗/对话框）。
层级 `--z-notify: 950` —— **通知是唯一允许压过设置/恢复界面的层**：它是「打断」，不是「内容」。

### 从参考实现里抄了什么、拒了什么

抄：一条曲线管全部换位（展开/收起/离场/进场共用 `cubic-bezier(.32,.72,0,1)`，
视觉上是「同一批卡在换位置」而不是四段动画）；后卡靠 `peek + 递减 scale + 逐级变灰` 表达纵深；
hover 用 `pointerover/out + containment test` 而不是 `mouseenter/leave`
（**webview 是独立合成层，指针进出时 `relatedTarget` 会是 null，用 enter/leave 会误关**）；
命中区是容器全尺寸而不是卡片尺寸（否则列表会从指针底下滑走再关掉）。

拒：`POOL` 无限补货（删一条凭空冒一条 = 演示道具，产品里叫灵异事件）；
满了挤掉最老的（不能静默丢）；写死卡片高度（标题+两行正文+动作，撑破是必然）。

### 三条硬规矩

1. **可见 3 张，多的排队**，栈顶 `+N` 计数。不静默丢，也不凭空补。
2. **高度由实测驱动**：卡片全 `position:absolute`，纵向偏移在 `nLayout()` 里按 `offsetHeight` 算。
   折叠态前卡在最下、后卡逐级上错 13px；展开态是一条列表、独占行距 8px。两种态共用同一个
   `transform` 过渡 —— 换位只有一次动画。
3. **倒计时按「要不要动手」定，不按视觉定**：带 actions / warning / error → 30s；
   其余 6s；`timeout:0` → 常驻。**指针停在栈上时全部暂停**（读到一半自己溜走是通知系统最讨嫌的毛病）。

**不做左侧色条**（2026-10-26 yanhao 看成品后否掉：不好看）。一块 3px 实色竖条会把玻璃卡
压成「系统警告条」，跟整套卡片的调子打架。kind 的颜色只活在两处：图标（有插件品牌图时换成品牌图）
与主操作按钮的底色。状态本来就已经写在标题里（「待审批」「任务完成」），色条是重复信号。

### 历史与原生通知

- 历史存 `miniarc.notifyLog`，最近 50 条，侧边栏底栏铃铛（Spaces 条右侧）回看，未读小红点。
  **关面板才算看过**：打开时仍显示未读标记，关掉才清点 —— 你扫一眼就知道哪条是新的。
- 原生通知（Electron `Notification`）：**只在 `document.hasFocus() === false` 时补一发**，
  前台就用栈，避免双响。点原生通知 → 主进程聚焦窗口 + 广播 `native-notify-click` →
  渲染层跑该卡当初登记的 `onClick`。
- 三个开关放「设置 · 通知」：系统通知 / 保留历史 / 免打扰（只记账不弹卡）。

### 数据契约一句话

```js
ctx.notify({ kind, title, body, actions:[{label,primary,onClick,keepOpen}],
             onClick, id, groupKey, timeout })
// 同 id + 同标题 3 秒内不重复；同 groupKey 就地累加 +N（后到的标题更准，会覆盖）
```

细节与禁止项见 `PLUGIN-SPEC.md §7.9`。

## 任务岛：进行中的任务（2026-10-26，yanhao 给了一段灵动岛 CSS）

### 先划清「时态」

通知系统是两根轨：回执（完成时）、通知（将来时/等你动手）。这次加的是**进行时**——
「现在在跑什么」。时态不同，行为就不能一样：

| 轨 | 是否自己消失 | 位置 |
|---|---|---|
| notice 回执 | 2.2s | 底部黑条 |
| notify 通知 | 6s / 30s / 常驻 | 右上角栈 |
| **activity 岛** | **只有任务结束才消失** | 内容区顶部居中 |

把「正在跑」做成一张会自己溜走的卡，等于宣布「你只有 6 秒知道它在跑」。
反过来把「待审批」做成岛，它会一直挂着替你占位置 —— 所以岛不做「等确认」，那是通知。

### 为什么是黑药丸，不是玻璃

参考实现里给了黑岛与白岛两版。默认选黑：它压在**任意网页**上，
白页、深色页、图片页都得站得住；而壳层那套玻璃只在浅色壳上好看，压到网页上会糊成一片。
`tone:'light'` 保留成选项（设置 · 通知 · 岛样式），给「整窗浅色、不想看见一块黑」的人。
浅色版不是把黑版调亮，是把文字、进度、按钮按浅底重新配过。

### 几何

- 折叠 30px 高，宽度**按标题实测**（`iMeasure` + 渲染后 `iFit` 自查补差）。
  写死宽度会让短标题空一大截、长标题早吐省略号。
- 展开 340×94（带 action 100），多任务 43 + 30n。高度是算出来的，不靠 `height:auto`——
  岛是 `position:fixed` + `overflow:hidden`，auto 高度在 morph 里会先跳到 0。
- 贴 `top: 8px`；书签栏图钉常驻时让到 40px（`body.bm-bar-pinned`）；
  侧边栏收起时中心回到窗口中心（`body.sb-collapsed`）。
- 层级 `--z-island: 720`：它比菜单(700)低一档、比设置(800)低 ——
  岛是背景音，不该压过你正在操作的东西。这一点和通知相反（通知是打断）。

### 换位只用一个过渡

宽/高/圆角共用一个 `cubic-bezier(.32,.72,0,1)`，内容两层（折叠层/展开层）交叉淡出。
不做「卡片从药丸里长出来」的缩放动画：字会先糊后清，反而廉价。
展开态内部只更新文字与进度条（`iUpdate`），**不整块重绘**——
重绘会把 rail 的宽度过渡打断成一段一段。

### 状态机

`running → done`：变绿、2.4s 收回、记一条历史（窗口不在前台时补原生通知）。
`running → error`：变红，同时发一条**可操作的通知**（失败必须能处理，不能只是变红），8s 后收回。
`close()`：直接摘掉，不留痕。

多任务：同一时间只有一块岛。后到排前面，折叠态标 `+N`，展开是一张列表（一行一件事，
不嵌套卡片 —— 岛只有一块黑）。失败通知里带 `action` 时，按钮会一并搬到通知卡上。

### 悬浮判定

`pointerover/out + containment`，不用 `mouseenter/leave`：webview 是独立合成层，
指针跨进网页时 `relatedTarget` 会是 `null`，enter/leave 会把岛误收起 —— 和通知栈同一个坑。

### 已接入

`workbench`（AI 工作台）：发送即起岛（标题「AI 正在回答」），网关流式每 400ms 刷新字数，
`done` 收回；dsh / 网页模型三条路径都走同一套收尾。
`ctx.activity` 是公开契约，见 `PLUGIN-SPEC.md §7.10`。

## 通知的来源与关掉它的地方（2026-10-26，yanhao 提两点）

### 一、设置里要能看到「谁接入了通知」

通知做成了系统级能力（`ctx.notify`），但**看得见的只有消息，看不见发送方**。
于是加一节「设置 · 通知 · 已接入的来源」：

- **自动登记，不用申报**：调过一次 `ctx.notify` 就记一条 `{name, kind, n, last, muted}`，
  存在 `miniarc.notifySrc`。申报制在这里是错的 —— manifest 写了但从不调用的插件，
  等于挂个牌子不干活，列出来只是噪音。
- **列表 = 全部插件 + 登记表里剩下的**：只列「发过的」会让刚装上的插件看着像没接入；
  只列活跃的又会让 run 型插件（翻译此页、网页截图）永远无法被静音 —— 它们平时不常驻 ctx，
  但点一次就 `ctx.notify` 一次。停用的插件也留着（灰显），否则静音过就再也改不回来。
- **一行三个信息**：图标（谁）、`插件 · 共 N 条 · 3 分钟前`（说话频率）、开关（要不要听）。
- **开关语义是「接收」不是「静音」**：全部默认打开，关掉的那行才异常。
  反向命名（开 = 静音）会让人每次都要推理一遍。
- **静音 ≠ 拉黑**：只挡弹卡，历史照记。你仍然能翻到它说过什么。
- **回执不受静音影响**：静音防的是「你没在操作时它主动找你」，不是「你操作的反馈」。
  点了按钮却什么都不回，人会以为没生效。
- 计数写入做 600ms 合并 —— 轮询型插件每几秒说一句，逐条落盘没必要。
  静音操作走 `nSrcFlush()` 立即落盘，不吃防抖延迟。

### 二、铃铛面板里的「隐藏通知」

与「清空」并排，是个 switch。三件事：

1. 它管**新通知要不要弹**，不管历史留不留 —— 所以即使没有历史也一直显示（「清空」才有内容才出现）。
2. 它就是设置里的「免打扰」（同一个 `nPrefs.quiet`）。两处入口、一份状态，
   设置页那行的副文已注明「与通知面板右上角的『隐藏通知』是同一个开关」。
3. **打开时收掉在场卡片**。开关开了、卡片还挡着，说不通。

### 为什么不做成「隐藏整个面板」

「隐藏通知」字面上有歧义（藏面板 vs 不弹卡）。选择后者，因为面板本来就有别的关闭方式
（点外面、Esc、再点铃铛），而「不想被新的通知打扰」才是这里缺的那一个动作。

### 网页来源

`nSrcKeyOf` 已按 `kind:'web' + host` 归并（一个站点算一个来源，设置页显示「网页」+ 域名），
但**壳层目前没有接收网页 Web Notification 的通道** —— Electron 里网站调 `new Notification()`
是 Chromium 直接走系统通知，绕过了 `ctx.notify`，因此也绕过了静音。
要纳管得给 webview 加一层 preload 覆写 `window.Notification` 再转发给壳层，
这一层还没做，先留接口。

## 三个 bug 的修法（2026-10-26，yanhao 报）

### 一、删一张卡，最后一张「抖一下」

现象：4 条以上（有排队卡）时删掉倒数第二条，最后那张会先大后小抖一下。

原因不是动画曲线，是**排队卡的姿势写死了**。折叠态可见槽位的缩放是
`1 - k*0.045`，最深那格 = `1-(n-1)*0.045 = 0.91`；排队卡却写死 `scale(0.94)`、
藏在同一个 `y=0`。删掉倒数第二条时它第一次露脸，于是先按 0.94 淡入、再用 0.32s 缩到 0.91
—— 一次 3% 的收缩，肉眼就是「抖一下」。

修法：排队卡的 `y` 与 `scale` 直接取「最深可见槽」的值（`deepSc`），
两者完全重合，露脸只剩一次淡入，换个内容而已。**不写死任何一档尺寸**，
这也是当初「卡片高度按实测算」的同一条原则的另一半。

配套：栈的展开/收起判定加 90ms 缓冲。删卡会让整摞重排，浏览器就地重算 hover，
`relatedTarget` 常常是 `null`（指针压在 webview 上更是永远 `null`）——
一误判就把全部卡片弹回收起态，看着也像抖动。现在离开后等 90ms，指针还在栈上就撤销。

### 二、铃铛面板点外面关不掉

`document` 上监听 `pointerdown` 只能收到**壳层自己**的事件。面板右边那一大片是
webview —— 另一个 webContents，点击在那边就被吃掉了，壳层永远不知道你点过外面。
所以「点外面」只在侧边栏那一小条上成立。

修法：面板打开时挂一张透明接住层 `#nh-catch`（`inset:0`，`z = --z-menu - 2`）。
点哪儿都算点到外面，包括点进网页。层级压在面板之下，也压在通知栈(950)/回执(900)/
任务岛(720) 之下 —— 那三层是「打断」，面板不能把它们挡住。

另补 `window.blur → 关闭`：切到别的 App 时面板不该留在那儿。

### 三、新建 Space 的输入框显示不全

原来是在 26px 的加号圆里塞 82px 的输入框：一半压在铃铛上、一半被侧边栏裁掉，
只剩「pace 名称…」。名字是要打字的东西，得看得见自己打的是什么。

现在是一个浮窗 `#space-new`：与 Space 右键菜单（`.u-menu`）同一套观感，
宽度对齐 Spaces 条的内边距（196px），贴着触发它的按钮往上弹；输入框 + 六个颜色点 +
`Enter 创建 · Esc 取消`，新建与重命名共用一套（重命名时标题与按钮文案跟着换）。
不再有「inline 输入框」这套写法 —— 底栏只有 224px 宽，inline 编辑在这里注定要越界。

顺带对调了加号与铃铛：`[Spaces…][＋][🔔]`。加号属于这一排（是「内容」），
铃铛是全局入口，钉最右。

**顺带纠正一条旧文档**：上面「为什么不做成隐藏整个面板」里写的「点外面」，
在这条修完之前其实只在侧边栏上成立。以本节的实现为准。

## dsh 任务列表：从「一个代码」到真任务名（2026-10-26，yanhao 报）

旧实现只扫 `~/.dsh/sessions/*/*` 的目录名，`title` 是 `'会话 ' + sid.slice(0,8)`、
`active` 是「90 秒内有写盘」。结果是面板上只有一串十六进制，和「你在干什么」毫无关系；
状态也不准（长任务 90 秒不写盘就变已完成，刚跑完的 90 秒内还挂着活跃）。

### 数据源（两份，主 + 兜）

**主：`~/.dsh/storages/session_projcache/sessions/session-<uuid>.json`**
dsh 自己的「会话投影缓存」，它 web 界面的会话列表就用这个。`record.rows` 里逐项是
`{ver, seq, val}`：`title`（自动/用户命名）、`titleInput.first.text`（首条指令原文）、
`sessionListMetadata.{blank,lastPromptAt}`、`turnBoundary.openTurnStartSeq`、
`sessionStats.turns`、`todos`。实测 51 个会话 100% 命中。

**兜：`sessions/<ws>/<uuid>/session.v4.jsonl.zstd`**
缓存没生成时读事件流。**它是多帧 zstd**——一次 append 一帧，
`zstdDecompressSync` 和流式解压都只解第一帧（会得到 212 字节的会话头就结束），
必须按帧头 `28 B5 2F FD` 切开逐帧解。2.4MB 的文件解出 8.9MB 文本要 57ms，
所以只读头 96KB（首条 user/message）+ 尾 192KB（最新 turn 边界），约 20ms。

### 四条判定

1. **标题**：`title` → 首条指令首行 → 工作区名。清洗两处噪音：网页工作台「划词即问」
   注入的 `[以下是用户在网页中主动选中的内容…]` 前缀、dsh 把原话连引号一起当标题的 `“…”`。
2. **活跃**：`turnBoundary.openTurnStartSeq != null` —— 不再靠 mtime 猜。
   配两条保险：写盘沉默 15 分钟按「进程被杀」算结束；缓存缺失才退回 90s mtime。
3. **空白会话不占位**：`sessionListMetadata.blank && turns === 0`（开了没聊的那种）。
4. **成本**：只深度解析 26 小时窗口内的会话（面板只显示 24h 内的）。
   51 个全解析 400ms+ 会卡主线程；加窗口后冷扫 55ms、热扫 1ms（按文件 mtime+size 增量）。

### 面板

任务行从单行（12px + ellipsis，挤到看不出是什么事）改成两行：
标题 12px，副行 10.5px 放首条指令原文；右侧状态下方补一行小字——跑着的给 todo 进度
（`3/5`）或轮次，完成的给相对时间，待审批给「等你确认」。标题来自用户内容，
所以一律 `esc()` 转义。

### 顺带修好的

`dsh-notify` 广播的 `title` 也走这套 → 完成通知从「任务完成 · 会话 1a2b3c4d」
变成「任务完成 · 南山海报朋友圈文案生成」。

## 一条管道接所有插件（2026-10-26，yanhao 提出）

> 「我们走 openloom 的统一管道接入 dsh，避免每开发一个插件就要重新设计一套 mcp 管道。」

当时我刚给 dsh 加了一个专用的 `ol_dsh_board` 工具 + `GET /dsh/board` 端点，
写完还觉得挺利索。**这个方向是错的**：再有两个插件，`main.js` 里就会冒出
`case 'ol_xxx'` 的第二段、第三段格式化代码，每条都要自己定错误码、自己拼文本。
管道数随插件数线性增长，而插件的插件化本身就是为了不写这种重复。

### 现在的形状

一条链路，四段，任一段都不用为新插件改：

1. **插件声明**：`manifest.tools = [{ name, description, inputSchema, run(args, ctx) }]`
2. **外壳摊平**（`plugins/registry.js`）：`toolList()` 把所有**未停用**插件的工具
   加上 `ol_` 前缀 → `window.__olToolIndex()`
3. **主进程转发**（`main.js`）：`pluginToolDefs()` 取索引（3s 缓存），
   `pluginToolCall()` 用 `executeJavaScript` 回到 `window.__olToolCall(name, args)` 派发
4. **三个入口同一份清单**：MCP `tools/list` + `tools/call`、`GET /tools`、`POST /tool`
   （`arcctl tool <名字>`）

`mcpCallTool` 的 `default` 分支就是派发点 —— 名字不在内置列表里，就交给插件，
返回什么就给模型什么。**不写每个插件一套格式化**：字段含义写进 `description`，
数据原样给 `structuredContent`。

### 三条硬约定

- `run` 返回值必须可 JSON 序列化；异常直接 throw，错误信息原样回传
- **插件停用 = 工具下线**（`toolList` 跳过 `_disabled`）—— 不然会出现「插件已经关了，
  但它还有一条能用的 MCP 工具」这种幽灵能力，和通知、任务岛要回收是同一条原则
- 工具名不能以 `ol_` 开头（内置工具的地盘），重名时第一个赢、第二个打 warn 不静默吞

### 顺带撤掉的

`ol_dsh_board`（写在 `mcpCallTool` 里）与 `GET /dsh/board`（写在 `ctrlHandle` 里）
都删了 —— dsh 现在只是一个声明了 `tools` 的普通插件。实测：停用插件后
`tools/list` 里立刻没有 `ol_dsh_board`，调用返回 `OL_NO_TOOL`。

---

## dsh 面板 v4：一个「每次打开都往下掉一下」的 UI（2026-10-26）

### 现象与实测

打开插件抽屉，启停按钮会往下跳一次。不是错觉，量出来的：

```
刚渲染完   toggle.top = 137px
数据回来   toggle.top = 153.27px     ← 差 16.27px，正好一行字
```

原因在状态卡：副行说明是「检查中…」之后异步填进来的，从 `' '`（一行）变成
`服务已就绪 · 打开面板即工作台`（两行）。**卡长高 16px，下面所有东西跟着下移 16px。**
抽屉是 `doRender()` 每次打开都重跑一遍 `renderPanel`，所以每次打开都掉一次。

### 修法：让「会变高的东西」不可能出现在按钮以上

- 状态从「卡片 + 两行说明」收成一个 **定高 22px 的药丸**（运行中 / 未运行 / 检查中，
  三者都是三个字，宽度都不变），放在地址行右侧
- 那句说明改走 `title` 提示 —— 解释「启动后会怎样」的文字本来就不该占版面
- 地址行 `nowrap + ellipsis`，一行死
- 于是：**启停按钮以上只有三个定高元素，结构上不可能位移**（实测三态 y0 = y1 = 58）

再加两条体验修正：

- `this._last` 记住上次的任务板，重开面板先用它**秒画**，再静默刷新 ——
  不再有「检查中…」→ 真状态的整段重画
- `dshRunning()` 的 `pgrep` 加 600ms 短缓存（打开一次面板会连着调 board + status），
  启停动作里显式失效

### 重设计（v4）

| 段 | 之前 | 现在 |
|---|---|---|
| 顶部 | 32px 头像 + **插件名** + 两行状态卡 | 28px 头像 + `127.0.0.1:3080 · web` + 状态药丸 |
| 主操作 | 墨黑「启动」/ 墨黑「停止」 | 启动=墨黑；**停止=白底红字**（破坏性但克制）；进行中=灰底+转圈+disabled |
| 模式 | Profile 三选一（两个是灰的，按不动） | 收进地址行做静态标签（`dsh-spawn` 本来也只认 web） |
| 任务行 | 标题 + 首条指令 | 同上，**进行中的副行改显示 `todo.cur`**（现在这一步比开头那句话有用） |
| 空态 | 贴标题下方 | 撑满并垂直居中 |

不再写插件名是有意的：抽屉标题栏已经有一个「DeepSeek Harness」，
两行几乎同字号叠在一起只会让人问「为什么写两遍」。面板第一行改成**读数**：它跑在哪、什么状态。

### 另一个必须记的 bug

v3 重排时把 `toggle` 与 `restart` 的 **click 监听丢了** —— 两个按钮长得像按钮、
有 hover、能按下，但点了什么都不发生。原代码里连 `B.dshSpawn()` 都没被调用过。
v4 补上：启动 → spawn → 等端口（`_openWhenReady`）→ 刷新；停止 → kill → 等 400ms → 刷新；
重启 → kill → 轮询到停 → spawn → 刷新 → 等端口开页。都走 `paint(run, interim)` 一个函数出三态。

---

# 外观与主题（2026-10-27 落地）

## 一句话结构

`assets/tokens.css` 定义两套值（`:root` 浅色 / `[data-theme="dark"]` 深色），
`index.html` 头部的内联脚本只负责回答一个问题：**现在该用哪套**，然后写 `data-theme`。
界面里不出现任何颜色字面量 —— 全部引用 `--ol-*`。

## 谁来切

```js
window.__olTheme.get()        // 'system' | 'light' | 'dark'
window.__olTheme.resolved()   // 'light' | 'dark'（system 档解析成实际值）
window.__olTheme.set(p)       // 写 localStorage['miniarc.theme'] 并立即生效
```

入口在 **设置 → 软件设置 → 外观 → 主题**。默认 `system`。

两个必须遵守的时序约束：

1. **引导脚本放在首个 `<style>` 之前**。放后面，选深色的人冷启动会看到一帧白闪 ——
   那一眼比整个功能都显眼。
2. **监听 `matchMedia('(prefers-color-scheme: dark)')` 的 change，但只在 `system` 档跟随**。
   用户显式选了浅色，系统再晚怎么切都不该动他。

## `color-scheme` 为什么必须写

`:root` 声明 `light`、`[data-theme="dark"]` 声明 `dark`。
不写这一行，我们自己画的都是深色，但**滚动条、`<select>` 下拉、日期选择器这些系统画的还是浅色** ——
深色面板上挂一条白滚动条，比不做深色更难看。

## 哪些区块没接，为什么

| 区段 | 为什么不接 |
|---|---|
| 任务岛（灵动岛形态） | **永远深色**。它是「浮在网页上的设备」，不跟桌面走。跟主题反而错。 |
| 原生驾驶舱（复刻 Gemini） | 用的是 Google 自己的色板（`#4285f4` / `#9b72cb` / `#f0f4f9`）。换成我们的令牌就不像 Gemini 了 —— 复刻件的正确性优先于令牌一致性。 |

前者若要接，应是 `--ol-island-*`；后者若要接，应是 `--gd-*`。
都不该塞进 `--ol-*`：**兜底令牌只放「跨区块共用」的语义，单一皮肤自己的颜色归它自己。**

## 迁移是怎么做的（工具留在 `tools/tokenize.js`）

不能 sed。同一个 `#fff`：

- 在 `color:` 里 → 彩色底上的**反白**，深色下必须仍是白（否则彩色块上的字会变黑）
- 在 `background:` 里 → **面板底色**，必须换成令牌跟主题走

所以脚本是「先判断这个字面量落在哪个属性里，再查表」。表里没有的一律不动，留给人判断 ——
阴影几何、品牌色、kind 状态色都属于「表里没有」的那一类。

一个特例值得记住：通知栈的 `+N` 计数胶囊原来是 `#1d1d1f` 底 + 白字。
深色下它和玻璃卡同色，直接消失。改成 `background: var(--ol-text); color: var(--ol-bg)` ——
**两个互为反色的令牌**，浅色是深底白字，深色自动翻成浅底深字。

## 验收的两个陷阱

1. **过渡冻结**：窗口被别的应用盖住时 `document.visibilityState === 'hidden'`，
   Chromium 会冻结 CSS 过渡。带 `transition: background` 的元素，`getComputedStyle`
   永远返回切换**前**的值 —— 会被误判成「令牌没生效」。验背景必须让窗口可见；
   窗口不可见时只能信没有过渡的属性（`color`、`color-scheme`、`border-color`）。
2. **二次过渡**：即使窗口可见，也要等 ≥1.5s 再读。

## 现状

`var(--ol-*)` 引用 267 处；深色下不透明白色面 **0 个**。

---

# 插件侧的深色：必答项，不是加分项（2026-10-27）

> 条款正文在 `PLUGIN-SPEC.md` §5.4。这里只留**为什么**和**判定依据**，避免两份文档各说一套。

## 为什么这事必须写成硬条款

壳层此前没有主题通路，`[data-theme="dark"]` 那套深色值写了却**没人能打开**。
后果是「只做浅色」这个缺陷从来没被暴露过 —— 不是大家做对了，是错误没有触发路径。

2026-10-27 装了真开关（设置 → 软件设置 → 外观 → 主题），触发路径就有了。
一个只做浅色的插件，用户切一次深色就看到一块白板，第一反应是「插件坏了」。

## 三条路，只有三条

| 路 | 谁来保证深色 | 适用 |
|---|---|---|
| **A · 交给 OpenLoom** | 令牌层。`--ol-*` 覆盖 25/25 色值、`--lk-*` 覆盖 28/28 色值，**两条路都已修好** | 默认。绝大多数插件 |
| **B · 自己调色** | 插件自己，且必须全覆盖 | 有必须保留的第三套皮肤 |
| **C · 固定深色** | 不需要 | HUD、灵动岛这类形态本身不该跟桌面走 |

判据一句话：**能不能维护两套成对的色板？** 不能就走 A。A 轨不是偷懒，是默认正确解。

选 B 的代价要说清楚：不是"再补几个深色值"，而是从此每次改色都要改两处，且漏一处就在深色下露一块。
壳层这轮把 348 处字面量收成 206（其中 115 处在两个刻意跳过的区段），靠的是一个**会判断上下文**的迁移脚本 ——
因为 `#fff` 在 `color:` 里是反白（深色下必须仍是白）、在 `background:` 里是面板底（必须跟随）。
人手 sed 一定会把这两件事搞混，这正是"自己调色"贵的地方。

## 两个「深色」必须分清

| | 管什么 | 谁管 | 范围 |
|---|---|---|---|
| 壳层深色 | 外壳颜色 | `window.__olTheme` → `data-theme` | 侧边栏、抽屉、面板、通知栈 |
| 网页深色 | 网页内容 | `dark-mode` 插件（原叫「深色模式」）注入 CSS filter | 只有 guest 页面 |

这两个概念曾经同名，直接造成过一次误报：用户点「深色模式」，网页黑了、侧边栏没变，看起来像 bug，
其实是那个插件**只往回注入 filter，本来就不该动外壳**。插件已改名「网页深色」。
教训不是"改个名"，而是：**给用户看的名字必须指向作用对象，而不是指向效果。**
"深色"是效果，"网页"才是对象。

## 令牌层的一个真实缺口（顺手补了）

`--lk-*` 原来 29 个键里，`--lk-danger` / `--lk-done` / `--lk-info` / `--lk-warn` 和 `--lk-shadow-sm`
在深色块里**没有对应值**。这四个状态色是「在白纸上够深」的取值，搬到深色底上会压成一片灰。
已按 `--ol-danger/success/warn` 同一套规则补上（提亮 + 降饱和）。现在 `--lk-*` 深色覆盖 29/29。

顺带修了 `tokens.css` 头部一句失效注释：它写着「壳层切主题时插件不跟随」。
那是 `--lk-*` 还没有深色块时的说法 —— 现在两套皮肤共用同一个 `[data-theme="dark"]`，
壳层切换时插件面板同时跟随。**主题开关只有一个入口**，这是刻意设计，不是巧合。

## 现状（2026-10-27 实测）

| 插件 | 轨道 | 深色 |
|---|---|---|
| `lateron` / `dsh-launcher` | B | ✅ |
| `screenshot` / `translate` / `dark-mode` | — | ✅（无自有 UI 或作用于网页） |
| `workbench` | B | ✅ 剩余为状态点色 / 品牌渐变 / 离屏测量容器 |
| `bookmarks` | A | ✅ 已由 `C` 色板换成 `--ol-*` |

`bookmarks` 原本是唯一的不合格件：它的 `C` 色板写在 2026-10-23，那时还没有令牌，
`ink/sub/weak/fill/accent/danger` 六个键全是字面量，深色下整块白。
修法是把 `C` 的值换成 `var(--ol-*)` 字符串——**26 处引用一次性跟着走**，
再补 21 处样式里的零散字面量。全程结构没动，只换值。

这件事说明令牌的一个实际好处：**它把"改颜色"从"逐个文件找"降级成"改一处"**。
如果没有那个 `C` 对象（即颜色散落在 40 行样式里），这次修改的工作量和出错面会大一个量级。

# 设置页：四组十一页 + 一套行组件（2026-10-27 重构，同日二次调整视觉）

## 为什么要动

旧结构不是样式问题，是**两套设置体系并存**：外层 `S_PAGES` 9 页，点进「Chrome 设置」
后左栏整体换成 `CHROME_PAGES` 8 页 —— 一共 17 个页面、两个左栏，用户要记住哪一项在哪一层。

三个具体症状：

1. **「Chrome 设置」是杂物间**：8 页里只有外观、性能、搜索引擎真能改，其余是导入 Chrome
   资料、密码、清除数据、内核版本，全是「OpenLoom 自己」的事。
2. **同一个东西出现两次**：主题在「软件设置·外观」，动效在「Chrome 设置·外观」；
   本地数据计数在「软件设置」「你与 OpenLoom」各一次。
3. **半页在解释「我们不做什么」**：自动填充「未启用」、安全浏览「不做假开关」、
   预加载「不做」、持续同步「不支持也不计划做」。设置页读起来像开发日志。

## 结构：四组十一页

| 组 | 页 | 装什么 |
|---|---|---|
| 浏览 | 外观 | 主题（跟随/浅/深）、界面动效、网页深色 |
| 浏览 | 搜索与启动 | 搜索引擎（含**自定义模板**）、启动页（含**自定义地址**） |
| 浏览 | 浏览 | 久置标签释放阈值、下载位置、默认浏览器 |
| 扩展 | 扩展与插件 | 页内分栏三格：OpenLoom 插件 / Chrome 扩展 / 商店 |
| 扩展 | AI 工作台 | 订阅清单、共享胶囊 |
| 数据 | 数据与隐私 | 从 Chrome 导入、本地数据计数、清除浏览数据 |
| 系统 | 命令面板 | 双击 Tab 触发、五个检索来源、最近使用 / 地址 / 条数上限 |
| 系统 | 快捷键 | 键位录制 + 冲突提示 |
| 系统 | 通知 | 系统通知/历史/免打扰、来源开关、任务岛、自测、历史 |
| 系统 | 安全与恢复 | 安全模式、重载外壳 |
| 系统 | 关于 | 版本（OpenLoom/Chromium/Electron）、UA、chrome://version |

分组的判据是**用户想干什么**，不是东西是什么 —— 所以「搜索」和「启动」同页（都是"每天第一下"），
「插件」和「扩展」同页（都是"我装了什么"）。

## 五条已定决策

1. **取消「Chrome 设置」二级页，而不是改名。** 改名后仍是 9 页 + 8 页两套导航，
   问题从「名字不对」变成「门口套门口」。拆解后各回各家：外观归外观、搜索与性能归浏览、
   导入与清除归数据、内核版本归关于。
2. **「插件」「扩展」合成一页**，顶部一条分栏（`extView`: plugins / chrome / store）。
   旧的 `pluginView` 变量随之撤掉。
3. **扩展的日常入口（工具栏 puzzle + popup 浮层）还没做**：它要把
   `electron-chrome-extensions` 真的接上（依赖已装但从未 `require`）。
   这一轮只保证「设置里能看到、能启停、能打开它自己的页面」。
4. **设置搜索暂不做**：页数从 17 压到 10 之后，搜索的收益不足以抵消一个新控件。
5. **保持即改即存**，不学 Arc 加「未保存」保存条 —— 浏览器用户的心智里没有保存按钮。
   卡片底部常驻一行「改动即时生效，没有『保存』按钮」把这件事说出来。

## 行组件：四种控件，三档按钮

一行 = 主列（标题 + 说明）+ 右控件。控件只允许四种：

```
开关 .switch   下拉 select   按钮 .set-btn   输入框 .set-input
```

- `row(title, sub)` 造行；`rowStack()` 是竖排变体（放整行输入框时用）；
  `mkSelect(pairs, cur, cb)` / `mkInput(value, placeholder, onCommit)` / `mkSwitch(on, cb)` 造控件。
- **按钮只有三档**：默认（灰底）/ `.primary`（蓝底）/ `.danger`（红字淡底）。
  旧版 `mkMiniBtn` 把三档写成内联 `background` + 圆角 7px，是「按钮很杂」的直接来源；
  现在它只负责挂 class，样式全在 CSS 里。
- 页头由 `showSettingsPage` 统一画（`.set-head`：名字 + 一句话说明），页面自己不管，
  保证每页都有。
- 分组标题 `.set-h` **不加 `text-transform: uppercase`**：中文没有大小写，
  那个属性只会让混排的英文忽大忽小。

## 自定义选项的写法（搜索引擎 / 启动页）

两条都是「预设 + 自定义…」的下拉。规则一致：

1. 选到 `custom` 时**就地展开**输入行并聚焦，不重绘页面（重绘会丢焦点）。
2. 输入不合法就不写存储 —— 搜索引擎要求模板含 `%s`，启动页缺协议时自动补 `https://`。
3. 启动页的当前值不在预设里时，下拉直接显示「自定义…」并展开输入行（而不是显示第一项、
   让用户误以为被改掉了）。

## 实现要点 / 坑

- **旧 id 迁移**：`PAGE_ALIAS = { soft:'appearance', chrome:'appearance', plugins:'extensions' }`，
  `openSettingsAt` / `gotoSettingsPage` / `showSettingsPage` 三处入口都过 `normPage()`。
  不做这一步，老用户升级后点设置会落进空白页。
- **左栏高亮必须跟着内容走**：`showSettingsPage` 结尾调 `renderSettingsNav()`。
  只靠点击回调改高亮，程序化打开（`openSettingsAt`、插件菜单「插件设置…」）时会出现
  「内容是新页、左栏还亮着旧项」。
- **滚动**：换页 `scrollTop = 0`；同页刷新（拨开关后重画）保住滚动位置，否则每拨一次都跳。
- **`showSettingsPage` 也落盘** `miniarc.setPage`：外壳被重载后回到的还是这一页。
- **别再新增自测版块**：「演示 8 秒任务」和「发一条测试通知」原本各占一节，
  两节都是开发自检，合并成一行两键（自测）。
- 版本号来自 `<head>` 的 `<meta name="version">` —— 渲染进程读不到 `package.json`，
  这个 meta 要跟 `package.json` 手动同步。它同时也是卡片底部 `v0.3.0` 的来源。

## 还没做的（下一轮）

1. **扩展安装入口**：把 `main.js` 里硬编码的 `candidates` 改成「扫 `extensions/` + 用户目录」，
   设置页给「选择文件夹」（`dialog.showOpenDialog` → `loadExtension`）。现在是"加个扩展要改代码"。
2. **扩展菜单**：标签行右侧 puzzle → 列出扩展 → 打开 popup/设置页/停用。依赖第 1 条。
3. **装完给回执**：加载成功/失败原因当场说，而不是只打控制台。


# 设置页的视觉：为什么第一版和原型差很远（2026-10-27 二次调整）

## 差在哪

第一版把「行」做成了**卡**：`.set-row` 有白底、圆角 10px、`margin-bottom: 6px`，
于是整页变成一叠便利贴 —— 每张卡自带四条边，行与行之间没有连续的节奏，
分组标题（`.set-h`）只能靠「离上一张卡远一点」来暗示分组。原型是相反的：

| | 第一版（卡片墙） | 原型 / 现在（列表） |
|---|---|---|
| 行的容器 | 白底圆角卡，行间 6px 空隙 | 无背景、无圆角、无外边距，`padding: 9px 0` |
| 行之间 | 卡片边角 | 0.5px hairline（`.set-row` 的 `border-bottom`，`:last-child` 去掉） |
| 分组标题 | 11px / 600 / `--ol-text-muted` | 11px / 400 / `--ol-text-tertiary`，`margin: 14px 0 0` |
| 页名 | 16px / 650 | 15px / 500（`letter-spacing: -0.1px`） |
| 控件 | 填充灰底按钮 + 原生下拉 | 一律 0.5px 描边：下拉自带 chevron、按钮透明底、输入框透明底 |
| 开关开态 | 绿（`--ol-success`） | 蓝（`--ol-accent`）—— 一个界面只有一个强调色 |
| 左栏 | 白底 + 每项一个线性图标 | 灰底 `--ol-surface` + **无图标** + 选中项白底 + 左侧 3px 强调条 |
| 顶栏 | 「设置」+ 页面名两个标题 | 只有右上角 ✕；页面名只在内容区 `.set-head` 出现一次 |

判据一句话：**设置页是列表，不是卡片墙**。卡片的语义是「一件独立的东西」，
而设置行天生是连续序列里的一条 —— 给它加边框，就是在每一条上重复宣布「我是新的」。

## 三个具体动作

1. **关掉图标**：`renderSettingsNav` 不再生成 `<span class="s-nav-ico">`。十几个条目各配一个
   线性图标，读起来是一排装饰，还把中文名挤短；原型里左栏就是纯文字。
2. **页脚整条删掉**（2026-11-05 修正）：第一版把右下角的版本号换成面包屑
   `设置 · <页面名>`（`s-path`），结果**和内容区顶部的 `.set-head` 说的是同一件事** ——
   一屏两处页面名，正是这一节开头反对的「同一个动作说两遍」。现在 `.s-foot` 连同
   `#s-path`、`#s-crumb` 一起删除，设置卡片里页面名只出现一次。
   历史：版本号曾经也在页脚（`s-ver`），后来挪进「关于」页 —— 同一屏不出现两处版本。
3. **删除商店页的「返回插件」**：顶部分栏（插件 / Chrome 扩展 / 商店）本身就是返回路径，
   页内再放一个按钮等于把同一个动作说两遍。

## 文案口径（官方措辞）

写在行的 `.sub` 里的话，全部按产品手册的口径重写，四条规则：

1. **陈述功能与影响**，不写实现细节与内部代号（`extensions/`、`candidates`、`store-registry.js`
   这类只在需要用户动手时才出现，且写成「扩展目录」）。
2. **不使用口语与自嘲**：「杂物间」「不打架」「骨架已经就位」「改成只用按钮触发」这类一律删。
3. **动词统一**：清除（不是清掉）、选择（不是点）、设置（不是改一下）、无效（不是不生效）。
4. **不在设置页解释「我们没做什么」**：做不到的能力不占一行。

## 命令面板：为什么值得单独一页

面板有五个来源（已打开标签 / 书签 / 历史 / 内置命令 / 插件命令）和四件显示选项，
但全藏在代码默认值里 —— 用户只能感觉「一打开就一堆东西」，没有任何地方能改。
所以新增「设置 · 命令面板」，开关**全部真实生效**（不是占位）：

| 键（`miniarc.pal`） | 作用 | 落在哪 |
|---|---|---|
| `tabs` / `marks` / `hist` / `cmds` / `plugins` | 五个检索来源各自开关 | `buildSuggestions` 里逐个短路 |
| `emptyTabs` | 空查询是否列出已打开标签 | 只看 `q` 为空时的 `tabs` 分支 |
| `recent` | 记住最近 5 条（`miniarc.pal.recent`） | 只在空查询出现，排在所有分组前 |
| `urls` | 标题右侧的地址/说明 | `renderPal` 里决定是否 append `.url` |
| `limit` | 最多显示 8/12/20/40 条 | `palItems.slice(0, limit)` |

三条实现纪律：

1. **面板只读偏好，不猜默认值**：`palPrefs()` 一次合并 `PAL_DEFAULTS`，缺省全开。
2. **最近使用要能和下面的分组去重**：`palKeyOf(it)`（type + pluginId + builtin + url + title）
   做键，已经在书签/命令分组里的同一条不再重复列在「最近使用」。
3. **不记标签**：标签本来就在「已打开」里，记进最近使用只会让它们在关掉后指向死 id。

### 面板里的图标从哪来（2026-11-05 修）

面板里三类条目要图，来源各不同：已打开标签自带 `favicon`；书签节点有 `node.fav`
（16×16 内联 png，`bcItem` 一直在用）；历史条目**只有 `{title,url,at}`**，从导入那天起就没存过图标。

2026-11-05 之前，书签和历史都拿不到图，面板里一律是首字色块 —— 两个原因叠在一起：
`buildSuggestions` 的书签分支没把 `node.fav` 传出来；`renderPal` 的图片分支写死
`it.type === 'tab' && it.favicon`，等于把另外两类挡在门外。

修法是抽一个取图层，三种条目共用一个 `it.favicon`：

| 函数 | 职责 |
|---|---|
| `siteIconOf(url)` | 从内存里的 `SITE_ICONS` 按 origin 取站点大图，非 http(s) 一律返回空 |
| `preloadSiteIcons()` | 启动时 `shellBridge.iconAll()` 拉一次整表进内存；面板开着就重渲染一次 |
| `buildSuggestions` | 书签 = `siteIconOf(url) || node.fav`；历史 = `siteIconOf(url)` |
| `renderPal` | `else if (it.favicon)` —— 不分条目类型，有图就画，没图才退 `fallbackFav` |

两条纪律：

1. **面板里不能有 `await`**。站点缓存是异步 IPC，等它回来再渲染等于每次按 Tab 都闪一下；
   所以缓存必须在启动时预拉进内存，`renderPal` 全程同步读。
2. **图标不随「最近使用」落盘**。`miniarc.pal.recent` 只记能重建条目的字段；
   书签的 inline png 动辄上千字符，存 5 份既占地方又会过期，展开时按 url 现算即可。

## 侧边栏图标栏：5 列 + Chrome 扩展行接通（2026-10-27）

### 一、插件格为什么"松"，怎么收

侧边栏 224px，左右各 16 内边距 → 内容宽 **192**。旧版 4 列 `1fr` + 8px 间距，
每格被撑到 42px，而图标只有 28px：左右各空 7px，加上 8px 间距，**图标之间实际 22px**。
再叠上「最少补足 8 格」剩下的 3 个虚线框，观感就是"没铺满"。

| | 旧 | 新 |
|---|---|---|
| 列数 | 4 | 5 |
| 格 | 42（1fr） | 32（定宽） |
| 图标 | 28 | 28（不变） |
| 图标间距 | 22px | 12px |
| 占位 | 强制 8 格，常驻虚线框 | 只有列表为空时才画一排（右键需要可点的面） |

`5×32 + 4×8 = 192` —— 一条整数解，正好占满内容宽，不多也不少。

### 二、Chrome 扩展没有入口：一个存在很久的缺陷

`#ext-row` 写好了、`browser-action-list::part(action)` 的样式也写了，
**但这个元素从来没被创建过**。静态骨架里三个 `data-skel` 占位被启动脚本一摘，
那一行就空了 —— 扩展装好、内容脚本也在跑，却没有一个能点的地方。

修法很小（顺手在两个渲染轮次里做异步补测，等 shadow DOM 里的按钮填进来）：

```js
extListEl = document.createElement('browser-action-list')
extListEl.setAttribute('tab', String(wcId || -1))   // popup 里的 chrome.tabs.query 认这个
row.appendChild(extListEl)
```

三条配套规则：

1. **同列对齐**：扩展格 32px / 间距 8，与插件格同一套节奏，所以第 1、2、3 个扩展
   正好落在下面插件的第 1、2、3 列上。
2. **次级视觉**：扩展图标 24px（`background-size:76%`），插件 28px —— 不加分隔线也分得清两组。
3. **没扩展就整行不占位**：否则工具栏下面会留一条 44px 空档。

判据来自素材库：`blocks/sidebar`（行高 32 / 圆角 10 / 图标槽 16 / 折叠轨 64）给了尺寸档，
`components/floating-button-group` 给了"托盘上限 6–7 个，超出进 dropdown"的溢出规则。

**没做（下一轮）**：安装入口仍是 `main.js` 里写死的 `candidates` 三个目录，
要改成扫描 `extensions/` 下所有含 `manifest.json` 的目录 + 「选择文件夹」加载已解压扩展。

## AI 工作台：订阅 vs 连接（2026-10-27）

第三组行以前长这样：DeepSeek Harness 和 API 网关只有「打开 / 删除 / 可见」，
没有任何可写入口 —— 因为端点写死主进程、程序路径写死作者本机。

根因是把两件事当成了同一件：

| | 订阅（网页 AI） | 连接（本机服务 / 外部接口） |
|---|---|---|
| 数量 | 可以很多个 | 每类只有一个 |
| 靠什么成立 | 登录态 | 程序在不在 + 端点/密钥 |
| 动作 | 登录 / 打开 / 删除 | 状态 + 配置 + 启动并打开 |
| 状态从哪来 | 页面 | **实测**（探测程序、探活端口、看配置齐不齐） |

于是设置页改成：组名「本机服务 / 外部接口」，行里是「状态药丸 + 配置 + 一个真能用的动作」，
点「设置 / 配置」在行下展开一块扁的配置面（不加卡片底，与 `.set-row` 同一套语言）。

「启动并打开」复用的是**已有**能力，没有新开 IPC：

```
dshStatus（探活） → 不在跑就 dshSpawn('web') → 轮询端口就绪 → 有同址标签就激活，没有才新开
```

所以任何一台装好 DeepSeek Harness 的机器，这一行都能直接把人送到 web UI。
唯一的真实约束要写进 UI 小字：dsh web 的登录态是 **24h cookie**，
换机器或清过 cookie 后第一次得用启动日志（`/tmp/dsh-web-launch.log`）里的一次性链接换一次。

## 本机配置分层：为什么不能把"我的机器"写进仓库（2026-10-27）

公开前的自查抓到四处硬编码，每一处都会在发布时变成损失：

| 位置 | 旧值 | 后果 |
|---|---|---|
| `main.js` 启动器 | `~/<user>/.local/dsh-runtime/bin/dsh`（作者本机绝对路径） | 用户名进仓库；别人机器 100% 失效 |
| `main.js` 网关 | `https://<作者自建网关>/v1/chat/completions` | 所有人打作者的付费网关 |
| `main.js` 密钥文件 | `mini-arc-keys.json` + `freellm` | 旧项目名；改名后老配置读不到 |
| 设置默认清单 | `dsh` 预置 `127.0.0.1:3080` + `isDefault` | 把作者的本机拓扑当出厂默认 |

现在的分层：

- **仓库**（随代码公开）：网页 AI 目录、探测规则、零密钥零域名。
- **userData**（`openloom.config.json`，权限 600）：`dshBin` / `dshPort` / `apiBase` / `apiKey` / `apiModel`。
- **探测链**（`dshBinPath()`）：显式配置 → `OPENLOOM_DSH_BIN` → Homebrew / `~/.local` 常见路径 → `which dsh`。
- **迁移**：`readConfig()` 发现没有 `apiKey` 时，自动去读旧的 `mini-arc-keys.json.freellm`。

`config:get` 永远不返回 `apiKey`，只返回 `hasKey` —— 密钥不进渲染进程，
也就不会被插件脚本、devtools、截图顺走。测试连接走一次 `max_tokens:1` 的真实请求
（`/models` 不是所有网关都实现，聊天接口才是硬标准）。

还有一个仓库卫生问题：`shots/`（近 270 张浏览截图）、`extensions/`（三个第三方扩展，
不能随仓库分发）、`*.bak-*`、`node_modules` 都加了 `.gitignore`。

## 文案：界面一律全称

`dsh` 只是对话里的简称。**面向用户的文字一律 DeepSeek Harness**，代码里的
id / IPC / localStorage 键 / pgrep 模式保持不变（改 id 要迁数据，没有收益）。

## 扩展安装：从「写死三个」到「丢进目录就生效」（2026-10-27）

### 一、装一个新扩展到底要做几步

以前是一份写死的候选清单，装第四个扩展要改 `main.js` + 重启。现在：

```
把解压后的扩展放进 extensions/<名字>/  →  重启（或设置页拨一下开关）
```

启动时扫描 `extensions/`，规则两条：

1. **一层目录里有能用的 manifest** → 用它（`eagle/`、`xiumi/`）。
2. 一层不行 → 往下一层找（`videospeed/dist`、`I-dont-care-about-cookies/src` 这种构建产物布局）。

「能用」= manifest 引用的入口文件真的存在（`background.service_worker` / `background.scripts` /
`action.default_popup` / `content_scripts[].js`）。为什么要这条：videospeed 仓库根目录留着一份
构建模板 manifest（`version 0.0.0`，它引用的 `background.js` 压根不在），只按「有没有 manifest.json」
判断会先命中模板，加载直接报「无法加载背景脚本」。

**key 也从显示名改成了相对路径**（`videospeed/dist`）。显示名会随上游改品牌/本地化漂，
一漂用户之前点的「禁用」就对不上，表现是「开关拨了没反应」。

### 二、Chrome 商店里点「添加至 Chrome」为什么必然失败

这不是 OpenLoom 没做，是**商店主动拒绝非 Chrome 浏览器**：

- 商店读 `navigator.userAgentData.brands`，Electron 的 brand 列表里没有 `Google Chrome`
  （UA 字符串里还带着 `Electron/44.7.0`），于是渲染「请切换到 Chrome」。
- 即便把 UA 伪装成 Chrome 让按钮出现，点下去走的是 Chrome 内建的安装通道，
  Electron 没有这条通道，仍然装不上。

**唯一可行路径是 crx 直链 + 解压加载**，等价于 Chrome 的「加载已解压的扩展程序」：

```bash
curl -sSL -o x.crx "https://clients2.google.com/service/update2/crx\
?response=redirect&prodversion=140.0&acceptformat=crx2,crx3&x=id%3D<扩展ID>%26uc"
# CRX3 = "Cr24" + 版本(4B LE) + 头长度(4B LE) + 头 + zip，从 12+头长度 处开始就是标准 zip
```

Eagle 的 ID 是 `lieogkinebikhdchceieedcigeafdkid`，直连下到的版本是 **3.1.28**
（比商店页标称的 3.1.23 还新，说明直链拿的是最新通道）。

### 三、Eagle 装上了，但后台起不来（Electron 内核限制，不是配置问题）

加载成功、图标出现在侧边栏，但主进程日志里：

```
[ext] ✓ Eagle for Chrome -> id=ciahdbkkhemlggoplpaohdoecfidlgla v3.1.28
Extension Error: Message: Uncaught (in promise) ReferenceError: eagle is not defined
  Source: chrome-extension://ciah.../js/background-v3.js
```

Eagle 的后台是一行：

```js
try { importScripts("/js/vendors/logline.js", "/js/lib/api/eagle.js", …22 个…) }
catch (i) {}                                    // ← 错误被吞
finally { (async () => { await eagle.preference.init(), … })() }   // ← 于是这里炸
```

`eagle` 未定义 = 那串 `importScripts` 在 Electron 的 MV3 service worker 里没跑成。
同一批加载还报了 `Permission 'contextMenus' is unknown`、`webNavigation is unknown` ——
**Electron 内核对扩展 API 的支持是子集**，这两项不在其中（electron-chrome-extensions
只补了 browserAction / tabs / cookies 这一批）。

后果要说清楚：**不是「图标点了没反应」这种小毛病，而是「网页 → 后台 → Eagle 桌面 App」
这条链路断在中间**。Eagle App 必须先在运行（`/Applications/Eagle.app`，本地 API 默认
41595），扩展再把图交过去；后台挂了就没有后半段。

结论：这印证了项目定位 —— **不追求全量兼容 Chrome 生态**。重度 MV3 扩展（多 content script +
service worker + 一堆 chrome.* API）在 Electron 里天生残缺。真要「一键存图到 Eagle」，
正解是 OpenLoom 自己的插件直接打 Eagle 的本地 HTTP API（`POST /api/item/addFromURL`），
不经过任何扩展。

### 四、实测修正（同日下午，yanhao 亲自验证）

**上面第三节的判断过头了，实测结论是「完全兼容」。** 错在把「后台日志报错」直接等价成
「功能不可用」，而没有实际点一遍。

真实情况：Eagle 的 content script 里自带一份 `js/lib/api/eagle.js`，**拖拽 / Alt+右键 / 截图
这条主链路根本不经过 background**；popup 是普通 HTML 页面，自己重新加载一遍脚本，也照常工作。
所以后台那个 `eagle is not defined` 只影响**依赖 background 的那一小撮能力** ——
最典型的是 `chrome.contextMenus`（右键菜单里那类入口），因为 Electron 不提供这个 API。

教训写在这里：**「日志报错」不等于「功能坏了」，也不是「内核不兼容」的充分证据。
要用之前先点一遍。** 这一条比任何兼容性矩阵都可靠。

## 装扩展/插件为什么要重启（以及为什么其实不用）（2026-10-27）

### 一、先回答「Chrome 里能直接应用，为什么这里要重启」

Chrome 的 `chrome://extensions` 点「加载已解压的扩展程序」，走的是浏览器**进程内的一个服务方法**
（`ExtensionService::LoadExtension`）——装、卸、重新加载都是运行时操作，跟浏览器进程的生死无关。

Electron 的 `session.extensions.loadExtension(dir)` 同样是运行时 API（返回 Promise），
我们其实**一直在用它**——设置页里拨扩展开关就是 `ext-prefs:apply` → 运行时 load/remove。

所以「必须重启」从来不是内核限制，是我们自己的实现把**扫描**放在了启动阶段：

```js
// 旧代码（app ready 时执行一次）
const candidates = scanExtDir().map(...)      // ← 常量。之后 extensions/ 里多出什么，它都不知道
ipcMain.handle('ext-prefs:apply', ...)        // ← 启停能跑，但只遍历上面这份启动快照
```

再叠上界面文案写着「重启应用后加载」，用户能做的自然只有重启。

### 二、修法：把「一次性扫描」变成「每次应用前重扫」

```js
let candidates = []
const refreshCandidates = () => { candidates = scanExtDir().map(...); return candidates }

ipcMain.handle('ext-prefs:apply', async (_e, payload) => {
  const canScan = fs.existsSync(EXT_DIR)
  if (canScan) refreshCandidates()            // ← 关键一行
  ...
})
```

顺带补了「目录被移走 → 扩展下线」（Chrome 里删掉目录扩展就失效，行为对齐）。
但**只在目录可读时做清退**：读不到时保持原样，否则一次权限异常会把全部扩展卸掉。

### 三、三个必须一起做的配套

| # | 事 | 不做会怎样 |
|---|---|---|
| 1 | 新增/移除后**重建** `browser-action-list` | 该组件只在 `connectedCallback` 读一次状态，已挂着的元素不会自己长图标 |
| 2 | 回执提示「已打开的标签刷新后生效」 | content script 不会注入已打开的页面（Chrome 也这样，它提示"重新加载页面"） |
| 3 | 目录可读才清退 | 见上，权限抖动会误删全部扩展 |

### 四、OpenLoom 插件：两条热路径本来就是通的

| 场景 | 路径 | 需要重启吗 |
|---|---|---|
| 改**已有**插件源码 | 插件行「⋯」→ 重新加载（热载入）= `pluginsRead` + `OpenLoom.reload`（unregister + `new Function` 重跑 + 重新激活） | 不用 |
| **新增**第三方插件 | 丢进 `<userData>/plugins/<id>/` → 插件目录「重新扫描」= `pluginsList` + `injectPluginScript`（register 支持「宿主就绪后注册即刻激活」） | 不用 |
| **新增内置**插件 | `plugins/*.js` 要靠 index.html 里新增一行 `<script src>` | 要（这是改源码，同改 CSS） |

`plugins:list` 每次调用都是现扫目录，所以「重新扫描」只需要把未注册的注入一遍 ——
`injectPluginScript` 本来就有 `OpenLoom.get(m.id)` 判重，幂等。

插件商店的 zip 安装也从「装完提示重载后生效」改成「装完直接注入」。

### 五、实测（2026-10-27）

```
# 扩展：新目录 → 不重启
applyExtPrefs → added: [{ name: "热加载测试扩展", key: "_probe-hot", fresh: true }]
# 扩展：删目录 → 不重启
applyExtPrefs → removed: [{ name: "热加载测试扩展" }]
# 插件：新目录 → 不重启不重载页面
before: false → after: true   （OpenLoom.list() 里出现 _probe-plugin2）
# 插件：改源码 → 热重载
OpenLoom.reload → { ok: true, active: true, wasActive: true }，window.__probeVer 从 undefined 变 "v2"
```

结论：**重启现在只剩一个场景 —— 改了主进程 `main.js`**。渲染进程的东西（index.html / 插件 / 扩展目录）
都能就地生效。

## 重启成本：从「15 秒 3 条命令」到「1.3 秒 1 条命令」（2026-10-27）

改代码后动不动就重启，是开发阶段最贵的固定开销，而且代价全落在用户身上（标签全灭）。
先把「什么改动需要什么级别的刷新」定下来，再让重启这件事本身变便宜。

### 一、改动级别表（别再一律重启）

| 改了什么 | 正确的刷新方式 | 实测依据 |
|---|---|---|
| `index.html`（样式/脚本）、`plugins/*.js` | `arcctl ui "location.reload()"`；插件还能「⋯ → 重新加载」 | 一直在这么做 |
| `preload.js` | **同样只要 reload 页面** | 加 `contextBridge.exposeInMainWorld('__olPreloadProbe','p1')` → reload → 读到 `p1` |
| `main.js`（主进程） | `node arcctl.js restart` | 见下 |
| Chrome 扩展目录 / 第三方插件 | 设置页「重新扫描」，零刷新 | 见上一章 |
| `DESIGN.md` / 文档 | 不用刷新 | — |

**preload 那条有个坑**：preload 跑在隔离世界，在里面写 `window.x = 1` 页面侧读不到，
用这种探针会得出"改了没生效、必须重启"的错误结论（我第一次就判错了）。
要验证 preload 是否重跑，必须走 `contextBridge` 暴露。

### 二、`arcctl restart`：自重启而不是拉起来

```js
// main.js：先回响应，再重启
if (req.method === 'POST' && p === '/relaunch') {
  ctrlJSON(res, 200, { ok: true, relaunching: true })
  setTimeout(() => {
    app.relaunch({ args: process.argv.slice(1) })   // 带走 --no-sandbox 之类，否则新实例起不来
    app.exit(0)
  }, 260)
}
```

`arcctl restart` 的判定比"能连上"严格：**先等端口消失，再等它回来**。只等 `status` 返回 ok 会把
旧进程的响应当成新实例，提前报成功。另外报数前要等标签填满一次 —— 端口回来时渲染进程还没恢复完，
直接报会印出 `tabs: 0`，读起来像"标签丢了"。

| | 旧做法 | 现在 |
|---|---|---|
| 命令 | `pkill -f …` + `sleep 7` + `curl /status` | `node arcctl.js restart` |
| 耗时 | 12–15s | **1.3s** |
| 标签 | 全丢 | 全部恢复（含顺序与激活位置） |

### 三、会话恢复：让重启不痛的前提

没有它，`restart` 再快也是"把用户的现场清空一次"，所以两件事必须一起做。

```js
// 只存"已打开"这件事，不做半吊子的会话快照
{ at, list: [{ url, space, active, opts? }] }   // localStorage: miniarc.session.v1
```

四条约束：

1. **只留 url / space / active**：不存历史、表单、滚动位置 —— 恢复等于"重新打开这些页面"，
   承诺多了必然做不全（存滚动位置就得处理懒加载与动态高度，是另一个工程）。
2. **本地页要把 preload 桥带上**（LaterOn 这类）：丢了 `opts.preload` 恢复出来是白屏。
3. **写盘时机挂在 `renderTabs()` 上**（节流 400ms）：创建/关闭/激活/改标题都会重绘它，
   一处覆盖全部场景；被清空时也要落盘，否则重启会把已关掉的页面又放回来。
   `beforeunload` 再补一次，防止 400ms 防抖没赶上。
4. **恢复时只激活一次**：`createTab` 新增 `opts.background`，批量建标签时不逐个抢焦点，
   全建完再 `activate(目标)`，否则标签顺序会被打乱、还要多跑几轮 `syncVisibility`。

`miniarc.restore === '0'` 可关闭恢复（暂不做 UI 开关，避免设置页再长一行）。

### 四、结果

现在需要重启的只剩一件事：**改了 `main.js`**。而它的代价从「15 秒 + 标签全灭」降到
「1.3 秒 + 现场全在」—— 这才是「热加载」真正的闭环：不是让重启消失，是让它便宜到不值得设计绕行方案。

---

# 网页右键菜单、扩展行右键、双指手势（2026-10-27）

这一轮补的是三件「基础到不该缺」的东西：网页右键、扩展图标的右键、触控板横滑导航。
三件事看着无关，实际共用一条判据：**能复用现成管道的，绝不新开一条**。

## 一、网页右键菜单：主进程转发，壳层画

`<webview>` 是独立渲染进程，它的 `context-menu` 事件只在主进程能收到；而菜单必须画在壳层，
才有主题、有可配置项、和插件栏菜单同一套视觉。

```
main.js   contents.on('context-menu', params)  →  sanitize  →  win.webContents.send('web-ctx-menu')
index.html  showWebCtxMenu(info) → openUMenu(items, x, y)   ← 与插件栏/Spaces 共用构建器
           点击条目 → shellBridge.webCtxAction({action, x, y})  → 主进程执行
```

**分工铁律**：壳层只画菜单，**所有副作用回主进程**。编辑类动作（cut/copy/paste/selectAll）
必须落到 guest 自己的 `webContents` 上 —— 壳层的 `navigator.clipboard` 拿的是壳层焦点，
网页里选中的文字根本不在那儿。

**条目数据只有一份**：`CTX_GROUPS`（index.html）既是菜单渲染的输入，也是设置页「右键菜单」的
行清单。加一个条目 = 往这张表加一行，菜单与设置页同时出现，不需要改第二个地方。

### 三个坑（都踩过）

1. **`params.x/y` 是窗口坐标，不是 guest 视口坐标。**
   发 `sendInputEvent({x:100})` 到侧边栏右侧的 guest，`params.x` 回报 324（= 100 + 侧边栏 224）。
   第一版按「相对 guest」处理，又加了一次 `getBoundingClientRect().left`，
   结果菜单整体右移一个侧边栏宽（点在 420，菜单出现在 868）。正解：**直接用，不做换算**。
2. **`window.blur` 不能用来收菜单。** 右键点在 guest 上时，焦点从壳层转给 guest，
   宿主照样收到 `blur` —— 菜单「一闪就没」。窗口被别的应用完全遮挡时 `visibilityState`
   还会变 `hidden`，按可见性判断同样会误杀。收起只认三件事：**点别处 / Esc / 选中条目**。
3. **`[hidden]` 与 `display:flex` 的老问题**在这条链路上又出现一次（菜单按钮是 flex），
   凡是要隐藏的，显式写 `display:none`。

菜单层级用 `calc(--z-modal + 10)`：它可能从设置页里被打开（将来「右键菜单」页里的预览），
用 `--z-menu` 会被设置面板整块盖住。

## 二、扩展行右键：同一套语言，不同的词

**与插件栏不共用一张菜单**，这是有意的：

| | 插件栏 | 扩展行 |
|---|---|---|
| 归属 | 我们自己的插件契约 | Chrome 扩展（租户通道） |
| 能做什么 | 设置 / 移除 / 卸载 / 拖进侧边栏 | 打开 popup / 去设置里管 |

共用一张菜单会诱导用户去点根本不存在的条目（在扩展上找「卸载」）。共用的是
**构建器与视觉**（`openUMenu` + `--ol-*` 令牌），条目各按自己的语义写。

**坑**：`<browser-action-list>` 里的扩展按钮在 shadow DOM 内，**它的事件不会冒泡到宿主外面**。
实测（2026-10-27）：在 `#ext-row` 上用冒泡阶段监听，`hit=0`；用**捕获阶段**监听，`hit=1`、
`composedPath()` 长度 9、首个节点是 `BUTTON`。所以监听必须带 `capture: true`，
否则右键扩展图标永远没反应，而且没有任何报错。

## 三、双指横滑：只能走 preload

Electron 的 `webContents 'swipe'` **只认三指**，双指横滑拿不到；壳层也收不到 guest 的任何
`wheel` 事件。唯一可行的位置是 webview 的 preload：`web-preload.js`。

```
guest  wheel(deltaX) → 到边判定 → 累计 ≥140 → ipcRenderer.sendToHost('ol-gesture', {delta})
host   webview 'ipc-message' → onSwipe() → canGoBack/canGoForward → goBack/goForward
```

**四条判定，缺一条就会误判成"翻页乱跳"**：

1. 横向为主（`|deltaX| > |deltaY| * 1.2`）—— 否则你在正常滚页面。
2. 页面水平方向已到边 —— 页面自己能横滚（代码块、宽表格）时，横滑属于页面，不属于浏览器。
   这也正是 Chrome 的既有语义。
3. 累计 ≥ 140 且一次手势只触发一次（惯性阶段会连续发 wheel，不锁就连翻三页）。
4. `ctrlKey`（捏合缩放）与 `deltaMode!==0`（鼠标滚轮）不参与。

**必须同时关掉 Chromium 自带的横滑导航**：`app.commandLine.appendSwitch('overscroll-history-navigation', 'disabled')`。
不关的话浏览器自己也会导航一次，同一次手势翻两页，症状是「轻轻滑一下就退了两层」，极难归因。

**方向**：手指向右滑 = 内容右移 = `deltaX < 0` = **后退**（与 macOS / Chrome 一致）。
设置里给了「反转方向」，因为不同人对「推拉」的心理模型确实不同。

**不做页面位移**：Chrome 滑动时页面会跟手平移，但 guest 是原生层，平移它会触发整页重绘闪白，
代价远大于那点跟手感。改为侧边一个 520ms 的箭头回执（`#gest-hint`），只回答一个问题：
「这次手势被识别到了吗」。

**边界**：本地页（LaterOn 这类自带 shim 的）不挂手势 —— 一个 webview 只能有一个 preload。
它们是本地 UI，不做网页手势是合理取舍。

---

# 第二轮补齐：扩展栏固定、菜单挡板、页内查找、下载、快捷键与权限（2026-10-27）

yanhao 复查上一轮时提了三条，加一句「缺的按你说的做」。这一轮就按这个顺序做完了。

## 一、扩展右键：一张菜单，以及「拔掉图钉 ≠ 停用」

### 1. 之前为什么是两张菜单

截图里两个菜单叠着，不是我们多画了一次 —— **是 `<browser-action>` 元素自己也会弹一个**。
看依赖源码（`electron-chrome-extensions/dist/cjs/browser-action.js:148`）：

```js
onContextMenu(event) {
  event.stopImmediatePropagation();
  event.preventDefault();
  this.activate(event);       // eventType: 'contextmenu' → 主进程弹【原生菜单】
}
```

原生菜单里有扩展名、Options、Remove from Chrome…。我们的 `u-menu` 又画了一遍。
**只 `preventDefault()` 没用** —— 组件走的是 `activate()`，不是默认行为。
正解是在 `#ext-row` 的捕获阶段 `e.stopPropagation()`：事件到不了那个节点，原生菜单自然不出现。

### 2. 现在的条目（对齐 Chrome 的右键语义）

| 条目 | 条件 | 行为 |
|---|---|---|
| 扩展名（标题行） | 总是 | 不可点，`{title, chip, meta:'扩展'}`（2026-11-03 起与插件/书签共用 `umTitle()`） |
| 打开弹窗 | 扩展有 `action.default_popup` | 等价左键 |
| 选项… | 扩展有 `options_page` / `options_ui.page` | 新标签打开 `chrome-extension://<id>/<page>` |
| 从扩展栏移除 / 在扩展栏显示 | 总是 | **只改显示**，不卸载 |
| 管理扩展… | 总是 | 设置 · 扩展 |

**左键语义不动**：有 popup 开 popup，没有就触发 `action.onClicked`（组件自己处理）。

### 3. 「不显示但还要用」= Chrome 的 pin/unpin

`miniarc.ext.hidden`（存 id 数组）→ 把偏好落到 shadow DOM 的按钮上 `display:none`。
两个必须做到的点：

- **不能卸载扩展**。隐藏只影响那一行图标，content script / background 照常跑。
- **要重放**。组件每次重渲染（切标签、badge 变化）都会新建/移除节点，所以配一个
  `MutationObserver(shadowRoot, {childList:true})` 重新应用。漏了这一步，切一次标签图钉就失效。

设置页里同一状态用**一个图钉图标**表示（亮=固定，灰=移除），不是第二个 switch ——
一行里两个开关并排，读不清谁管什么。

### 4. 侧边栏三段（扩展 / 插件 / 书签）的菜单是同一套（2026-11-03 统一）

在此之前三套菜单各写各的：扩展有灰标题行 `umHead()` + 线性图标，插件**没有标题**
却给每条动作塞一个同样的插件 chip（同一个图标竖着重复三次），书签**既没标题也没图标**。

现在统一成同一形态：**标题行 / sep / 动作… / sep / 管理入口**。

- `openUMenu` 的条目 schema 新增 `{ title, chip, icon, meta }`，由 `umTitle()` 渲染
  （`.um-title` = 18px 图标位 + `.t-name` + 弱色 `.t-meta`）。
  **标题后那条 sep 由 `openUMenu` 自动补**，三个调用方不用各记一遍；末尾不补，
  否则菜单以分隔线收尾像还有一条被裁掉。
- 图标只出现在标题行一次，动作一律用 `ICONS` 的线性图标，不重复 chip。
- `ICONS` 里没有 pencil，书签「重命名」用 `sliders`（语义是「调整这一条」）。
  `ICONS` 是白名单，调用方不能随手写不存在的键名。

| 段 | 标题 | 动作 | 末尾管理入口 |
|---|---|---|---|
| 扩展 | `umChip(puzzle)` + `meta:'扩展'` | puzzle / sliders / pin / settings | 自定义扩展栏…（grid） |
| 插件 | `umChip(p)` + `meta:'插件'` | sliders / pin | 自定义插件栏…（grid） |
| 书签 | 站点图标 + `meta:域名` | external / copy / pin / sliders / folder / trash | 书签管理页…（bookmark）+ 自定义书签栏…（bookmark） |

**三个段落的空处与标题行右键也统一**（2026-11-03 补齐。此前扩展空白只有「管理扩展…」、
书签空白**完全没有菜单**、三段标题行也都没人接）：

| 右键位置 | 菜单 |
|---|---|
| 扩展段空白处 | 自定义扩展栏… |
| 插件段空白处 | 自定义插件栏… |
| 书签段空白处 | 自定义书签栏… |
| 三个段标题行 | 各自对应的「自定义 X 栏…」 |

标题行的 `onclick` 被折叠占用，所以 `contextmenu` 必须单独接（`SB_CUST` 常量统一三段的
文案 / 图标 / 打开函数，不要在三个地方各写一遍）。

书签段的空白处菜单绑在 `#sb-pins` **容器**上而不是子节点：`refreshPins()` 会反复
`innerHTML` 重建子节点，绑子节点等于每次刷新都得重绑。

`.t-name` 必须带 `min-width:0`：flex 项默认按 min-content 撑开，`nowrap` 文字的
min-content 就是整行宽度，缺了它长扩展名会把整个菜单顶宽。

## 一·五、自定义面板有四张，共用一套开关（2026-11-03）

`#toolbar-cust` / `#plugbar-cust` / `#extbar-cust` / `#pinsbar-cust` 外观同源
（共用一组 CSS 选择器），开关也收口到一套：

```js
CUST_PANEL_IDS = ['toolbar-cust', 'plugbar-cust', 'extbar-cust', 'pinsbar-cust']
custPanelOpen(id) / custAnyOpen() / openCustPanel(id) / closeCustPanel(id)
```

`openCustPanel` 负责三件事：关掉其他三张（互斥）、`render` 自己、开挡板。
**挡板收起必须一次摘掉全部四张再 `closePanelScrim()`** —— 逐张调 close 的话，
最后一张的 close 里「另一张没开才收挡板」的判断仍为真，挡板会留在屏上。

排序一律用拖动（2026-11-03 起），四张面板共用同一套拖拽机制。

> 历史：一开始只有工具栏和插件栏能做拖拽，扩展栏与书签栏用的是 ↑/↓ 按钮（`.tc-mv`），
> 理由是「扩展按钮在 shadow DOM 里，跨边界算落点太麻烦」。后来发现**面板里的条目是
> 壳层自己画的普通 div，与 shadow DOM 无关** —— 拖拽完全可行，只是结果要写回
> `miniarc.ext.order`，再由 `applyExtHidden()` 转成 CSS `order` 交给组件。四张面板
> 因此统一成拖动，`.tc-mv` 与 `.tc-item.static` 一并删掉。

### 共用的拖拽机制（`custDraggable` / `bindCustList`）

```js
custDrag = { id, from, el }        // from 区分 'pinned' / 'avail' / 'shown' / 'hidden'
custDraggable(div, id, from)       // 给一条挂 dragstart/dragend
bindCustList(listEl, onDrop)       // 给一列挂 dragover/dragleave/drop，每列只绑一次
custDropIndex(listEl, clientY)     // 指针 Y → 插入下标
custShowLine(listEl, clientY)      // 插一条 2px 蓝线提示落点
```

三个关键点：

1. **`bindCustList` 用 `listEl.dataset.custDrop === '1'` 去重**。早先工具栏和插件栏
   各自在 `render` 里 `addEventListener('drop')`，而 `render` 会被反复调用（移一项、
   恢复默认、插件热载入都触发），监听器于是成倍累积，一次 drop 跑 N 遍。实测反复开合
   面板 3 次后仍然只触发 1 次（`setPinnedCalls` 从 2 次调用各记 1 次，不是 2 的幂）。

2. **`custDropIndex` 要排除被拖的那一条自身**，否则在它下面插入时会多算一位。

3. **`from` 是必需的**：同一个 id 在「钉选区」和「可添加区」语义完全相反 ——
   面板不知道它从哪来，就无法判断这次 drop 是「排序」还是「移除」。

### 扩展开关：排序结果怎么落到 shadow DOM

`browser-action-list` 是第三方组件，shadow DOM 里的按钮顺序 = 扩展加载顺序，
组件本身不提供排序。壳层不改 DOM，只在每次 `applyExtHidden()` 时落 CSS `order`：

```js
b.style.order = String(idx < 0 ? 9000 : idx)   // 未列入的排最后，保持组件原序
```

用大偏移 `9000` 而不是删节点/重排：组件随时可能重绘，删它依赖的节点会出问题。
实测拖动第 1 条到第 3 位后，shadow DOM 里按 `order` 排序的 id 列表与 `extOrder` 完全一致。

### 书签排序：为什么放在 `BM.pinnedItems()` 而不是 UI 层

侧边栏那格是**书签插件**画的（`refreshPins()` 直接改 `slot.innerHTML`），
自定义面板是**壳层**画的。只在面板里排，侧边栏不会跟着动。所以顺序必须落到
数据读取这一层：

```js
miniarc.pinsbar.order = [id, id, ...]          // 有序 id 数组
pinnedItems() {
  known = 有下标的，按 order 排
  rest  = 没下标的（新钉的、导入的），保持原插入序，接在后面
}
```

配套两件事：

- 排序写的是 localStorage 的 key，**书签树没动，`BM.subscribe` 不会触发**。
  所以壳层排完要主动喊一声，插件侧挂 `window.__olRefreshPins`（与 `window.__olTheme`
  同一套先例：`registry.js` 的 `makeCtx` 是逐键白名单转发，宿主新加的 ctx 键到不了插件）。
- `miniarc.pinsbar.order` 为空/不存在时**不排序**，走原来的插入序 —— 老用户升级后
  顺序不变。

实测：把第 1 条拖到第 2 位 → 面板 `[49,48]`、`BM.pinnedItems()` `[49,48]`、
侧边栏 DOM `['知乎…','微博…']` 三处同步。

### 「新图标默认追加到末尾」怎么判（`miniarc.pluginbar.known`）

「活跃清单 − 已钉选」是最容易想到的写法，**但它是错的**：用户手动移除的插件也在这个
差集里，一刷新就被加回来了。所以要多一份 `known` 基线，记「曾经被考虑过的 id」：

```js
fresh = live − known      // 只有真正新出现的才算新，追加到队尾
```

`known` 为空（首次跑这段新逻辑）时**以当前活跃清单为基线，一个都不补** ——
老用户可能早就移除过，一上来就补齐等于撤销他所有的移除动作。
移除操作不动 `known`，所以移除状态稳得住。

实测三条：① 基线建立后 `bar` 不变 ② 手动移除到只剩 `lateron`，再调 `pluginBarIds()`
仍只有 `lateron`（没被补回）③ 把 `known` 改少一个模拟新装，那个 id 追加到队尾。

扩展侧对应的基线在 `extOrderSync(ids)`：新装扩展补队尾，不认识的排 9000。

## 一·六、折叠：能不能折由数量决定

判据是「超过一行」而不是「用户想不想」，≤5 个（一行装得下）就**不画箭头** ——
画了却点不出任何变化的按钮比没有更糟。三段共用 `sbSync(k)`：

```js
g.classList.toggle('can-expand', n > sbPerRow())          // sbPerRow() 实测 = 5
g.classList.toggle('collapsed', n > sbPerRow() && !sbOpen[k])
```

`sbPerRow()` 直接读 `--sb-w` / `--sb-gutter` / `--sb-icon` / `--sb-gap` 算，
不在 JS 里写死 5（改列数时只改 CSS 一处）。计数来源各不相同：
`sbCount('ext', visible)`（`applyExtHidden` 末尾）、`sbCount('plugins', list.length)`、
`sbCount('pins', slot.querySelectorAll('.sb-pin').length)`（MutationObserver）。

坑：三段真实数量都在 5 以下时箭头**永远不会出现**，容易被误判成「折叠功能坏了」。
验证时得先把计数临时调大（`grid.dataset.count = '6'; sbSync('plugins')`），
实测 6 个 → `canExpand:true`、`chev:flex`，点标题行 → `collapsed:true`、`gridH:32px`。

## 二、菜单「点别处关闭」：需要一块挡板

`<webview>` 是独立进程，点它**不会**在壳层产生任何 `mousedown`，`document` 监听永远收不到。
这就是「右键菜单只能按 Esc 收」的根因。

修法：`.um-scrim`（`position:fixed; inset:0`，透明，z 比菜单低一层）。
菜单打开时显示，`mousedown` / `contextmenu` 都收起。副作用是点击不穿透 ——
这正好也是 Chrome 的行为（点菜单外面只关菜单，不触发下面的东西）。

### 挡板要两张，不是一张

定制面板 `#toolbar-cust` / `#plugbar-cust`（工具栏与插件栏的拖拽定制）走的是
另一套开关（`classList.add('open')`），原来只靠 `document.addEventListener('mousedown')`
判断「点在外面」—— 同样的盲区，面板开着时点网页关不掉。

再用一张 `.panel-scrim`，`z-index: calc(var(--z-menu) - 1)` = 699：

| 层级 | 值 | 谁 |
|---|---|---|
| `--z-modal` | 800 | 设置 / 恢复界面 |
| `.um-scrim` | 809（`--z-modal + 9`） | 右键菜单挡板 |
| `.u-menu` | 810（`--z-modal + 10`） | 右键菜单本体 |
| `--z-menu` | 700 | 定制面板本体 |
| `.panel-scrim` | 699 | 定制面板挡板 |
| `--z-sidebar` | 500 | 侧边栏 |

**为什么不复用 `.um-scrim`**：右键菜单可能从定制面板里弹出来（插件栏「自定义插件栏…」
就是从菜单点开的），退出时只关自己那张挡板 —— 共用一块 div 会把对方的 `open` 一起摘掉。
所以两张挡板，两套生命周期。

挡板是「面板开着」的**伴生状态**，由 `openXxxCust()` / `closeXxxCust()` 自己管，
不交给调用方分别记；`close` 时还要判「另一张是否还开着」才真收，否则互斥切面板会闪一下。

顺带修掉两处不对称：两张面板原本**没有互斥**（连开会在左上角叠成一摞），
Esc 链里原本**只有 `toolbar-cust`**、漏了 `plugbar-cust`。

## 二·五、地址栏点进即全选

此前点进地址栏只落一个光标位，想把整条 URL 重输一遍得再按 ⌘A。

```js
let urlSelectArmed = false
urlbar.addEventListener('mousedown', (e) => {
  if (e.button !== 0) { urlSelectArmed = false; return }   // 右键/中键不抢
  if (e.detail === 2 && urlSelectArmed) {                  // 全选后紧跟的双击：塌掉选区
    urlSelectArmed = false
    urlbar.setSelectionRange(0, 0)
    return
  }
  if (document.activeElement === urlbar) { urlSelectArmed = false; return }  // 已在里面
  if (e.detail > 1) return                                 // 三击的第三下
  e.preventDefault(); urlbar.focus(); urlbar.select()
  urlSelectArmed = true
})
```

四个判断都不是防守性冗余，各自对应一种会立刻被用户察觉的退化：

- **判据必须在 `mousedown`**，不能是 `click`。Chromium 的 caret 定位本身是 `mousedown`
  的默认行为，在 `click` 里调 `select()` 会被它覆盖掉；`preventDefault()` 掐掉默认行为
  之后再自己 `focus + select`，选区才留得住。也不用 `setTimeout` —— 那样会先闪一格
  光标再跳成全选。
- **已聚焦时完全不管**。否则用户想选中 URL 里某一段去复制或替换，一按下就被全选毁掉。
  这条和上一条是同一枚硬币：功能要的只是「进入」那一刻。
- **`e.detail > 1` 放行**。三击的第二、三下走原生选全。
- **`urlSelectArmed` 那一支是补丁，补的是「进入后立刻双击选词」。**

### 为什么需要 urlSelectArmed

只写前三条时，从别处双击进入会**选不到词**：双击后选区停在整条（0..33），
而不是点击处那个词。控制实验（`sendInputEvent` 真受信输入，逐个变量拆开）：

| 变体 | 快速双击的结果 |
|---|---|
| 完全无监听（原生基线） | 选中 `example` 8..15 |
| `preventDefault + focus + select` | 仍是整条全选 —— **坏** |
| `preventDefault + focus`（不 select） | 选中 `example` —— 正常 |
| 已整段全选时单发 `detail=2` 的按下 | 选区原样不动 |
| 全选后先塌成光标，再 `detail=2` | 选中 `example` —— 正常 |

结论：**锅不在 `preventDefault`**（第三行证明它单独无害），而在我们自己刚造出来的那段
全选 —— Chromium 见到「当前已有整段选区」就不再把它解析成选词。所以记一个
`urlSelectArmed`，紧跟而来的 `detail=2` 先把选区塌掉，把选词还给原生。

同理，`button !== 0` 与「已聚焦」两支都要 `urlSelectArmed = false`：标志描述的是
「上一次按下造成了全选」这一件事，别的路径进来必须清掉，否则会误塌用户的选区。

（注：合成事件 `dispatchEvent` 测不出这个坑 —— 它不走原生 caret 逻辑。要复现必须用
`sendInputEvent` 打真受信输入。）

## 三、页内查找（⌘F）：三个坑，一个都不能少

**坑 1：`findInPage(text, {findNext:false})` 静默失效。**
它返回 requestId，但**不派发 `found-in-page`、不画高亮、不滚动**。
（Electron 28 起就有，44.7 仍在。webview 元素上的方法和 `webContents` 上的方法一样中招。）
绕过：先 `stopFindInPage('clearSelection')` 清场，再用 **`findNext:true`** 调 ——
没有活跃会话时它执行的就是一次全新查找。反直觉，但这是唯一能用的路。

**坑 2：`findInPage` 会把焦点从我们的输入框偷到 webview**（Electron #22880）。
表现是「输入第一个字之后就打不进去了」。
修法：查找条打开期间，主进程在 `before-input-event` 里截获
字符 / Backspace / Enter / Esc，`preventDefault` 后转成 `find-key` 发给外壳，
由外壳改写输入框内容。**别试图用 blur 抢焦点** —— 那是 focus 拉锯战，只会卡死在第一个字符。

**坑 3：用户点一下网页就该把键盘还给它。**
`contents.on('input-event')` 的 `mouseDown` → `findBarWcId = 0`。
查找条留在屏幕上（Chrome 也一样），但键盘交还页面。

**变量必须是模块级**：写它的在 `whenReady` 的 IPC 里，读它的在 `web-contents-created` 里。
放 `whenReady` 作用域里就是 `ReferenceError: findBarWcId is not defined`（当场踩了一次）。

命中数走主进程转发（`contents.on('found-in-page')` → `find-result`），
因为 `<webview>` 上的同名 DOM 事件在这台机器上**不触发**。

## 四、下载管理

`session.on('will-download')` → 记状态 → 推给外壳；外壳只画列表与进度。
主进程存两份：`downloads`（可序列化，推给外壳）与 `dlItems`（DownloadItem，只留主进程）。
进度事件一秒几十次，按 200ms 节流，状态变化立即推。

入口：侧边栏导航条右端一个按钮，**没有下载记录时整个按钮不出现**（不占常驻空间）。
面板支持 暂停/继续/取消/打开/在访达中显示/移除、清除已完成。

## 五、快捷键：焦点在网页里时怎么拿到

外壳的 `keydown` 只在壳层有焦点时触发；用户在看网页时，按键全进 guest。
所以浏览器级快捷键必须**在主进程 `before-input-event` 里截，再转给外壳**：

```
guest 按键 → guestComb(input) → 白名单 GUEST_SHORTCUTS → send('ol-shortcut', 'Mod+F')
外壳  onShortcut → runComb(comb) → 与壳层 keydown 走同一张表
```

`runComb` 是**唯一执行入口**（壳层 keydown 与转发共用）。两处各写一份，⌘F 迟早跑出两种行为。

本次新增：`⌘F` 查找 · `⌘⇧T` 恢复关闭的标签 · `⌘1…8` 第 n 个 / `⌘9` 最后一个 ·
`⌃Tab` / `⌃⇧Tab` 换标签 · `⌘+` `⌘-` `⌘0` 缩放 · `⌘P` 打印 · `⌥⌘I` 开发者工具 ·
标签右键「静音此标签」。

缩放用**固定档位**（25/33/50/67/75/80/90/100/110/125/150/175/200/250/300/400/500），
不是 ±0.1 —— 0.1 步进会得到 90/110/120 这种没人要的百分比。

`⌘1…⌘9` 不进快捷键表：9 条几乎没人改，列在设置里只是噪音。

### 分栏下缩放只作用于聚焦的那一栏（2026-11-03 修好）

`zoomBy` / `zoomReset` 都经 `findWv()` → `activeWvOf(t)`，而后者是：

```js
return (t.pane2 && t.focus === 2) ? t.pane2.wv : t.wv
```

所以缩放目标**完全取决于 `t.focus`**。问题在于 `t.focus` 原来是单向的：
`bindViewEvents(wv)` 里那个 `focus` 监听只处理「第二栏获得焦点 → `focus = 2`」，
**左栏获得焦点时没有任何代码把它改回 1**。于是点回左栏再按 `⌘-`，缩的仍是右栏。

修法：把这段判断抽成 `syncFocusUI(t, n)`，两侧都走它：

```js
wv.addEventListener('focus', () => {
  if (palOpen) closePalette()
  const r = roleOf(wv)
  if (!r) return
  if (r.isPane) { if (r.tab.pane2 === r.rec) syncFocusUI(r.tab, 2) }
  else { syncFocusUI(r.tab, 1) }
})
```

`syncFocusUI` 里只更新 `t.focus` + 地址栏 + `renderTabs()` + `updateReloadBtn()`，
**刻意不调 `notifyActiveTab` 也不调 `activate()`** —— 前者会触发上报回环，
后者会在 `focus` 事件里重入 `activate`。

实测（真实受信按键 `shellBridge.sendWCInput`）：focus=2 点左栏 → `focus` 变 1、
`⌘-` 缩 z1 不缩 z2；反向同理；`⌘0` 只复位聚焦栏；无分栏时行为不变。

未做：键盘 Tab 切栏（裸 Tab 被命令面板的双击手势占用，会抢键）；
点「当前标签父行」不复位 `focus=1`（`activate` 的 `changed=false` 直接返回）。

## 六、权限拦截

之前是**唯一一处「默认放行」**：摄像头、麦克风、定位、通知，网页要就给，连提示都没有。
现在 `setPermissionRequestHandler` → 原生弹窗（指出是谁在要什么）+ 可选「记住这次选择」，
记忆落 `userData/permissions.json`（mode 600）。非 http(s) 来源（扩展页、本地页）不打扰。

> 未做（明确记下来）：`setPermissionCheckHandler` 没设 —— 它只影响
> `navigator.permissions.query` 的返回值，不影响实际授权；设错了反而会让
> getUserMedia 在某些版本上直接失败。要动的话单独验。

---

## 待开发 · 刘海灵动岛（2026-10-28 搁置，几何已实测）

> **状态：搁置。不在 OpenLoom 主工程内实现。**
>
> 结论（2026-10-28，yanhao 定）：刘海形态**单独做一个应用**（独立的 Electron 包），
> 做出来之后再由它**接入 OpenLoom 的数据**（任务、进度、状态），
> 而不是把壳层里的 `#island` 搬出主窗口。
>
> 为什么不在浏览器里做：刘海层是**屏幕级常驻层**，和「网页旁边的一块 UI」不是同一种东西。
> 生命周期归谁、全屏/共享屏幕/录屏时怎么表现、会不会抢焦点、多显示器怎么定位、外接屏没刘海怎么办 ——
> 这些是独立应用该操心的事。塞进浏览器等于让主窗口背上它不该背的职责，
> 而且「浏览器退了岛还在不在」立刻变成无解问题。
>
> 下面这些数据是量好的，**留给那个独立应用用，不要丢**。
> 探针脚本 `tools/notch-probe.js` 也留在原位，届时直接拷走。

用 `tools/notch-probe.js --measure` + 一张顶部截图量出来的本机数字（MacBookPro18,1 / 16" M1 Pro）：

| 项目 | 值 | 怎么来的 |
|---|---|---|
| 逻辑分辨率 | 1728 × 1117 pt @2x | `screen.getPrimaryDisplay().bounds` |
| 菜单栏高度 | **33pt** | `workArea.y - bounds.y` |
| 刘海宽度 | **178pt**（x 775 → 953） | 截屏顶部 40pt，扫描最长的暗色连续段 |
| 刘海中心 | 864pt = 屏幕正中 | 与 `bounds.width / 2` 完全重合 |
| 刘海下沿 | y = 33 | 与菜单栏下沿同高 |

**三条结论**：

1. **判刘海不要用机型白名单。** `d.internal === true && (workArea.y - bounds.y) >= 30` 就够 ——
   非刘海机菜单栏固定 25~27pt，刘海机必须给硬件让位变成 32~38pt。
   要兜底「菜单栏自动隐藏导致 workArea.y=0」的情况，再退回机型表。
2. **`screen.getMenuBarHeight()` 不存在。** Electron 44.7 实测 `typeof` 是 `undefined` ——
   以前记的"有这个 API"是错的，菜单栏高度只能从 `workArea.y` 反推。
3. **收起态宽度必须 ≥ 178pt。** 现有 `#island` 是 168pt，比刘海窄 10pt ——
   搬过去会正好露出两侧缺口边缘，看起来像"缩在刘海旁边的一个药丸"而不是"从刘海长出来的"。
   要接住刘海，收起态宽度取 178 起、圆角与刘海下沿同曲率。

**还没测的两件事**（要弹窗，单独跑 `tools/notch-probe.js`）：
`'screen-saver'` 层级能否压住菜单栏；`focusable:false + setIgnoreMouseEvents(true,{forward:true})`
下能否收到 mousemove（决定"悬停唤出"要不要额外轮询光标）。
这两条属于那个独立应用该验的，等它开工再测，主工程不再跟进。

**届时需要 OpenLoom 提供的**（只是备忘，现在不动代码）：
- 任务列表的实时快照：`{ id, title, state: running|done|error, progress: 0..1|null, meta }`
  —— 主工程侧 `Activity` 模块已经在维护这份数据，接出去应该是"暴露一个通道"，不是新造一份。
- 变化推送而不是轮询（`done` 出现的那一下要立刻变绿，轮询会吃掉这个手感）。
- 单向即可：岛只读不写。让岛能反过来操作浏览器，权限边界会立刻糊掉。

现有 `#island` 的形态与语义（第三根轨、进行时、黑底）保持不变，继续按"贴在网页区顶部"工作 ——
它是浏览器的任务岛，不是刘海的替代品，两者将来并存也不冲突。

---

## 待开发项

| # | 项 | 状态 | 归属 | 说明 |
|---|---|---|---|---|
| 1 | 刘海灵动岛 | **搁置 · 待开发** | 独立应用，不进主工程 | 几何已实测，见上章「待开发 · 刘海灵动岛」；届时由该应用订阅 OpenLoom 的任务数据 |

---

## 书签：抽屉重做 + 管理页（2026-10-28）

### 一、三层分工（这一轮的核心改动）

之前只有一个 328px 抽屉，里面同时塞了搜索、集合、面包屑、分组、改名、删除。
密度高到扫不动，也做不了真正的整理（批量、拖放、跨集合移动都无处安放）。

现在按「动作类型」拆成三层，各自只做一件事：

| 层 | 干什么 | 形态 |
|---|---|---|
| **抽屉** | **找** | 328px 侧栏，搜索 + 集合 + 列表/网格 |
| **管理页** | **整** | 940×80vh 全屏浮层，左树右表 |
| **书签栏** | **点** | 32px 顶栏，进出常驻两态 |

判据：一个动作是否需要「同时看到很多东西」？需要 → 管理页。只是「翻到一个地址」→ 抽屉。

### 二、抽屉改了什么

1. **搜索框右端内联两个动作**（视图切换 / 打开管理页），不额外占一行 —— 328px
   每多一行 chrome，列表就少一行内容。
2. **新增网格视图**：4 列 × 40px 图标。Arc 的收藏区就是图标格 —— 图标格扫的是「形状」，
   列表读的是「字」，两种任务不该共用一种排布。偏好存 `miniarc.bookmarks.view`。
3. **分组头吸顶**：滚动时「今天 / 昨天 / 本周」停在顶部，不用回翻。
4. **列表上下边缘渐隐**：滚动截断处不硬切（仅真能滚时出现，否则顶部会有一道洗不掉的灰）。
5. **空态给一个能点的动作**（收藏当前页 / 在管理页整理），不再是两块灰字。

### 三、管理页

- 结构：左栏文件夹树（全部 + 三个根 + 全部子文件夹，缩进封顶 4 层）｜右栏工具条 + 列表/网格
- 工具条：搜索 · 排序（最近添加 / 名称 / 站点）· 视图切换
- 行：勾选框 + 图标 + 名称 + 域名（右对齐 150px）+ 日期（66px）+ ⋯
- **多选**：勾选框点击；选中后底部批量条出现（移动到… / 删除 / 取消选择）；
  ⌘A 全选、Delete 删除、⌘F 聚焦搜索
- **拖放移动**：行拖到左栏任一文件夹即移动（`text/bm-id`，支持多选一起拖）
- **就地改名**：双击名称变输入框，Enter 存、Esc 撤
- 删除不弹确认框：先删再给撤销（书签直接恢复；文件夹先重建再把书签放回）

### 四、新通道：`ctx.escLayer(L)`

插件自绘的全屏浮层以前没法被 Esc 关 —— 壳层的 `handleEscape` 是一串硬编码的层。
现在多一条通用通道：`ctx.escLayer({ isOpen, close })` 返回注销函数，**后进先出**。

> **坑（本次踩了）**：`plugins/registry.js` 的 `makeCtx(p)` 是**白名单**。
> 只往 index.html 的 host 对象上加方法，插件拿到的 `ctx` 里根本没有 ——
> 表现是「代码写了、`typeof ctx.escLayer === 'undefined'`、Esc 毫无反应」。
> 加任何新 ctx 能力，**两处都要加**：host（壳层实现）+ makeCtx（转发）。

### 五、这一轮踩到的另外四个坑

1. **抽屉底色不是 `--ol-bg`，是 `--ol-surface-raised`。**
   吸顶分组头和边缘渐隐若用 `--ol-bg`，会在面板上留下一条洗不掉的深色带
   （抽屉比页面亮一档）。凡是「盖住滚动内容」的实心块，底色必须等于它所在的面板色。
2. **勾选框不能常显。** 每行挂一个空方框，列表立刻变表单。默认 `opacity:0`，
   行 hover 或进入批量态（`.bm-mgr.bulk`）才出现。
3. **管理页只能有一个滚动容器。** 内层 `.bm-list` / `.bm-grid` 必须 `overflow: visible`，
   否则会在 listbox 里再套一层滚动，滚轮手感变成「先滚里面再滚外面」。
4. **网格在大面板里不能用 `repeat(4, 1fr)`。** 940px 宽会把 40px 图标拉成 145px 的格子，
   看起来是几个孤零零的方块飘着。定宽列 + 左对齐：`repeat(auto-fill, 88px)`。

### 六、数据同步

`BM.subscribe` 统一广播：本插件改的、Chrome 导入的、命令面板改的，都走同一个出口。
以前只有插件自己调重绘，别处一改就是抽屉 / 管理页 / 书签栏三处各显示各的。

快捷键不变：⌘D 收藏当前页 · ⌘⇧O 开抽屉 · ⌘⇧B 显示/隐藏书签栏。
管理页额外入口：抽屉搜索框右端 ⤢、插件行「⋯ → 打开书签管理页」。

---

## 书签：favicon、统一菜单、钉到侧边栏（2026-10-28 第二轮）

### 一、favicon 一直有，只是导入时被丢了

Chrome 导出的 `bookmarks.html` 里，每条链接都带 `ICON="data:image/png;base64,..."` ——
**图标本来就在文件里**，是导入流程只读了 url 和名字，把这块扔了，于是全靠「域名首字母 + 哈希色块」兜底。

现在：
- 导入时把 `ICON` 落到节点的 `fav` 字段（数据模型早就留了这个位，一直空着）
- `favNode()` 有 `fav` 就画 `<img>`，`onerror` 退回色块（站点的图标 URL 挂了不留破图）
- 手动收藏（⌘D）顺手记标签页的 `page-favicon-updated`，跟导入的那批对得上
- 全程不联网取图：图标来自导出文件或本机已知的站点 URL

`tools/bm-import.js` 是这一轮的导入工具：解析 Netscape 格式 → 生成 payload →
用 `arcctl ui` 注入 `<script src="file://...">` 再写 localStorage。
实测 167 条里 140 条自带图标。

### 二、入口只留一个

抽屉标题栏原来有 ↗（管理页）和搜索框右端又有一个 ⤢，同一个动作两个按钮。
现在只留标题栏那一个，**图标换成齿轮**（齿轮＝设置/管理，比「放大」更准确）。
搜索框右端只剩视图切换。

顺带把两个视图偏好拆开：
`miniarc.bookmarks.view`（抽屉，默认列表）· `miniarc.bookmarks.mgrView`（管理页，默认列表）。
同一偏好时，在抽屉里切网格会把管理页也切成图标格 —— 两个界面的自然默认本来就不同。

### 三、右键菜单只有一个出口

抽屉行 / 抽屉瓦片 / 管理页行 / 侧边栏图标，四处都在右键同一条书签。以前各写一份，
措辞就慢慢走形（「新标签页打开」vs「在当前标签页打开」）。现在统一成 `nodeMenu(node, {x, y, renameEl})`：

```
在新标签页打开 · 复制链接 · ─ · 钉到侧边栏 · 重命名 · 移动到… · ─ · 删除书签
```

`renameEl` 是「能就地改名的那块文字」。瓦片和行有 → 那一项可用；
侧边栏图标只有图没有字 → 置灰（`disabled`），而不是给一个点了没反应的按钮。

管理页**多选状态下**右键走另一条分支（批量移动 / 批量删除）—— 选了半天才要逐条来一次不合理。

### 四、「钉到书签栏」→「钉到侧边栏」

用户原话：「点击了不知道作用」。原因很实在：它把条目塞进书签栏，而书签栏多半没开着，
点完屏幕上什么都没变。**一个动作如果当场没有可见结果，它读起来就是坏的。**

现在它有一个当场可见的落点：

- 语义：`pinned` = **侧边栏快捷启动**（不再表示「上栏」）
- 壳层：`#sb-pins` 容器（`5×32 + 8px`，与插件格同节奏）+ `ctx.sidebarSlot()`
- 外观：**只画图标不画色块** —— 插件是「一个工具」（有色块），快捷启动是「一个网站」（裸图标），
  混在同一块区域时靠有无底色就能分开
- 点击 = 新标签页打开；右键 = 同一个 `nodeMenu`
- 空时不占位（`display:none`），插件停用时自己腾空容器

`BM.barItems()` 同步收窄成「只看 bookmark_bar 的直接子项」，两件事不再共用一个字段。

### 五、两个顺手修的

1. **网格在文件夹里点了没反应**：`view==='grid' && mode==='folder'` 时直接退回列表，
   于是「切网格」在集合视图里看起来像坏了。现在文件夹在网格里也占一格（文件夹图标瓦片），点进去。
2. **瓦片标题被剁碎**：`word-break: break-all` 会把英文切成「Surviv / ors」「AlibabaC / loudLinux」。
   改成两行 `-webkit-line-clamp` + `overflow-wrap: anywhere`，断在词边界，超出给省略号。

---

## 图标清晰度、抽屉状态、侧边栏三段（2026-10-28 第三轮）

### 一、favicon 为什么糊 —— 不是 CSS 的问题

Chrome 导出的 HTML 里，每条 `ICON` 都是 **16×16 的 PNG**（实测 167 条平均 ~700 字节）。

而我们要的尺寸是：

| 用在哪 | CSS 尺寸 | 2x 屏需要 | 16px 源的放大倍数 |
|---|---|---|---|
| 抽屉网格瓦片 | 40px | 80px | **5×** |
| 管理页/抽屉行 | 18px | 36px | 2.25× |
| 侧边栏快捷启动 | 22px | 44px | 2.75× |

`image-rendering`、`-webkit-optimize-contrast` 这类技巧只是在糊图上做锐化，**换不来信息**。
唯一出路是去站点要一张更大的图。

### 二、抓法：三段式，命中即停

主进程（`main.js` 的「站点图标升级」块）按站点的 `origin` 抓，插件只读缓存：

| 顺序 | 请求 | 命中率 | 代价 |
|---|---|---|---|
| ① | `/apple-touch-icon.png` | 高（现代站几乎都有） | **1 次请求**，通常 180×180 |
| ② | 首页 HTML 的 `<link rel="icon" sizes="…">` | 中 | 1 次页面 + 1 次图 |
| ③ | `/favicon.ico` → `/favicon.png` → `/apple-touch-icon-180x180.png` → `/favicon.svg` | 兜底 | 1~4 次 |

结果落 `userData/site-icons.json`（**不进书签数据**：书签树是用户的东西，不该被几百 KB base64 撑大，
localStorage 也有配额）。当前 143 个站点 → 108 有图（76%），其中 67 个 ≥64px。

### 三、五个必须记住的坑

1. **`nativeImage.createFromBuffer` 只认 PNG / JPEG，不认 ICO。**
   喂 `.ico` 得到的是**空图**，不是异常。而没做 apple-touch-icon 的站点恰好只剩 `/favicon.ico` ——
   第一版 61% 的失败率全是这一条造成的，看起来像「网络不通」，其实是解码器不支持。
   现在自带 `icoDecode()`：PNG 帧直接交给 nativeImage，32bpp BMP 帧去掉 40 字节头、
   行序自下而上翻一次交给 `createFromBitmap`。
2. **响应体不能整包读。** 首页动辄 1~2MB，之前「超过 700KB 判死」把 zcool 这类全误杀了。
   现在 `iconReadLimited()` 边读边截断（HTML 400KB、图片 700KB）。
3. **一批必须并发。** 串行 + 每站点 6~8s 超时，一个坏站点就能让一批卡 5 分钟 ——
   外壳是 `await` 的，表现是「升级走到第 12 个就不动了」。现在 `Promise.all` + 单站 12s 总预算。
4. **抓取不带 cookie。** 独立 partition（`ol-site-icons`）+ `credentials:'omit'`。
   这是浏览记录，请求没有理由带上任何登录态。
5. **失败要记得短、成功记得长。** 成功 7 天，失败 3 天 ——
   否则「一次没抓到」会变成永远不再试，抓取逻辑改了也永远生效不了。

### 四、渲染：hd 才是铺满，小图仍缩八成

`.bm-fav.hd img` 铺满整格（40px），非 hd 仍是 80% + `-webkit-optimize-contrast`。
判据是**源尺寸 ≥64**，不是「有没有图」—— 把 16px 的图铺满 40px 只会更糊。

图标是**原地换 `img.src`**（`repaintIcons`），不重建列表：重建会丢滚动位置、会闪。
每抓到一个 host 只重画那个 host 的盒子。

### 五、抽屉记两件事

| 记什么 | 键 | 为什么不记搜索词 |
|---|---|---|
| 停在哪个集合 | `miniarc.bookmarks.lastCol` | 搜索是临时动作，残留会让人以为书签丢了 |
| 该集合的滚动位置 | `miniarc.bookmarks.scroll`（按集合 id） | 只记集合、滚动回顶，等于每次都重新翻 |

所有换集合的入口统一走 `setCol(id)` —— 漏一处就等于没记住。
打开抽屉统一走 `openDrawer()`（清搜索词、保留集合）。

### 六、侧边栏三段

之前三块直接堆在 DOM 里，只靠 10px 间距分开，一排图标连成一片。

```
拓展 ─────────────────  ⌄
[4 个扩展图标]
插件 ─────────────────  ⌄
[5 个插件格]
书签 ─────────────────  ⌄
[2 个快捷启动]
```

三条规则：

1. **能不能折由数量决定**：≤5 个（一行装得下）就不画箭头。画了却点不出任何变化的按钮，比没有更糟。
2. **空段整段不占位**（含标题行）：没有扩展时连「拓展」两个字都不出现。
3. **默认收起只留一行**，状态存 `miniarc.sidebar.groups`（按段记，`{ext,plugins,pins}`）。

配套改动：`browser-action-list` 允许换行（`flex-wrap`）—— 不换行的话「展开」对拓展这一段
永远没有意义，箭头点了什么也不会变。

> **坑**：`#ext-row` 以前由 `applyExtHidden()` 直接 `row.style.display='none'`，
> 现在隐藏的是**外层 `.sb-group`**，否则标题行会孤零零留在那里。

---

## 对齐与「合集栏回到默认」的真相（2026-10-28 第四轮）

### 一、胶囊栏不是「没记住」，是**高亮那颗在可视区外**

用户描述：点进 game 之后，合集栏看起来「又回到了 全部 / 艺术设计 / 新媒体运营…」。

两个原因叠在一起：

1. **比错对象**：`mkChip` 里写的是 `col === id`，而 `col` 是二级文件夹的 id，胶囊只列顶层 ——
   一颗都不亮。现在走 `chipOwner(col)`：沿父链往上，找到「父节点是根」的那一层，
   高亮跟着**所属顶层集合**走，不跟着 `col` 走。
2. **看不见**（这条才是主因）：`.bm-chips` 是 `overflow-x:auto`，合集一多，
   「工作流」「书签栏」全排在右边看不见的地方。选中了也白选 ——
   用户的眼睛只看到左边那屏「全部 / 艺术设计 / 新媒体运营」。
   现在渲染后把高亮那颗滚到中间：
   ```js
   const br = bar.getBoundingClientRect(), cr = on.getBoundingClientRect()
   bar.scrollLeft += (cr.left + cr.width / 2) - (br.left + br.width / 2)
   ```
   用 **rect 差值**而不是 `offsetLeft` —— offsetParent 在滚动容器里不可靠。

> 教训：**「选中了」≠「看得出选中了」**。写高亮的时候要顺手问一句：
> 这颗东西此刻在不在屏幕上。

### 二、侧边栏一条轴线：16px

之前所有偏移都来自同一个错：`--ol-space-4 = 12px`，而 5 列图标需要的水平内边距是
`(224 − 192) / 2 = 16px`。于是：

| 元素 | 改前 | 改后 |
|---|---|---|
| 三段左内边距 | 12 | **16** |
| 扩展图标首格 | **24**（`#ext-row` 上还留着一条旧规则 `padding: 8px 12px 0`，叠了两层） | 16 |
| 「标签」文字 | 24 | **16** |
| 工具栏按钮 | 30 宽 / 34 步进，5 个挤在左边，右侧空 34px | **32 宽 / 40 步进，5 个正好填满 192** |

`5 × 32 + 4 × 8 = 192`，`192 + 16 × 2 = 224` —— 数字本来就该闭合，
之前不闭合是因为内边距用了 12 而不是 16，右侧凭空多出 8px。

### 三、工具栏「无论几个都对齐」

工具栏是可配置的（`pinnedIds()`），所以不能靠固定位置。

- 按钮 32×30，`gap: 8px`，`justify-content: center`：
  **5 个时恰好 192 = 一排，圆心与下方 5 列图标的中轴重合（32/72/112/152/192）**；
  3 个时整组居中（55.5/95.5/135.5，中心 112）；6 个（下载按钮出现时）靠 `flex: 0 1 32px`
  收缩到 25px 一档，**不换行、行高不变**（实测 42px → 42px，不跳）。
- 顺带删掉 `renderToolbar` 里那个 `flex:1` 占位 span —— 有它在，`justify-content:center` 永远无效。

---

## 侧边栏只有一条宽度（2026-10-28 第五轮）

### 一、问题的真正形状

上一轮我把「对齐」理解成「谁和谁左对齐」，但真正的问题是**宽度不统一**。
量出来的事实：

| 行 | 水平内边距 | 内容宽度 |
|---|---|---|
| 标签行 `#tabs` | 8 | **208** ← 比地址栏还宽 |
| 地址栏 `#url-row` | 12 | 199 |
| 新标签页 `#new-tab` | 12 | 199 |
| Spaces `#spaces` | 14 | 195 |
| 三段 / 小标题 | 16 | 192 |

五种值，谁都不等谁。**「内容超过地址栏」是标签行（208 > 199）**，
它才是那一屏里最宽的东西 —— 而地址栏是视觉上的「基准」，一比就显得全都不齐。

### 二、收口：`--sb-gutter`

```css
#sidebar {
  --sb-gutter: var(--ol-space-5);   /* 16px，唯一真相源 */
}
```

`224 − 16 × 2 = 192 = 5 × 32 + 4 × 8`。这个等式一成立，地址栏宽度、五列图标、
工具栏一排、标签行宽度全部相等，不需要任何「对齐微调」。

改造点：`#url-row` · `#tabs` · `#new-tab` · `#spaces` · `.sb-group` · `.section-label`
全部改用 `var(--sb-gutter)`。以后再有人加一行，只要用这个变量就不会破。

### 三、工具栏逻辑重写：容量 5，超出进 »

之前是「装不下就压缩」：6 个按钮时每个挤到 25.2px。技术上没越界，但格子和下方
五列图标的轴线全部错位 —— 等于用一次「没超过」换来了「全都不对齐」。

现在是三条硬规则：

1. **格子恒为 32，`flex: 0 0 32px`，永不压缩。**
2. **容量 5 格**（`TB_SLOTS`）。超出时：前 `cap − 1` 个照常显示，末尾加一个 **»**，
   多出来的动作全部进 » 的下拉菜单（复用 `openUMenu`，与右键菜单同一套语言）。
3. **下载按钮算一格。** 它出现时可用格数从 5 降到 4 —— `updateDlBtn()` 检测到
   「占位情况变了」会整排重排（`dlWasOn` + `tbReflow` 闸门防重入），
   否则第 6 个按钮会直接顶出 192 的边界。

实测：钉 6 个动作 → 4 个 + »，整排仍是 15.5–207.5（= 地址栏）；» 里正确列出
「书签栏（⌘⇧B）」「设置（Cmd+,）」。

> 代价要说清：**有下载进行中时，第 5 个动作会被挤进 »**。
> 这是 192 的物理上限决定的（6 × 32 + 5 × 8 = 232 > 192），不是实现偷懒。
> 想要 6 格常显，只能把地址栏宽度放宽到 232 —— 那就是改设计，不是改对齐。

---

## 工具栏 9 格：只缩格子，不动侧边栏（2026-10-28 第七轮）

### 一、先说被否掉的方案

第一版我把侧边栏从 **224 加宽到 280**，让 9 个 24px 格子 + 4px 间距正好填满
(9 × 24 + 8 × 4 = 248 = 280 − 16 × 2)，图标区顺势 7 列。数字很漂亮，但**方向错了**：

> yanhao：「不要改变侧边栏设定的宽度，就按之前的办，你改变工具栏每个按钮的宽度就够了。」

侧边栏 224 是设计基准（Arc 式侧栏的窄感来自这里），不能因为某个控件要放更多东西就把它撑宽。
**容量不够时该缩控件，不是改容器。**

### 二、最终数字

```
侧边栏  224（不动）
内边距  16 × 2        → 内容 192 = 地址栏宽 = 图标区一行
图标区  5 × 32 + 4 × 8 = 192
工具栏  9 × 19 + 8 × 2 = 187  ≤ 192（居中，左右各让 2.5）
```

工具栏格子从 32 缩到 **19**，间距从 8 缩到 **2**，高度 30 → 26。
比图标格小一档是有意为之：**工具栏是密集操作条，图标是启动器**，本来就不该同尺寸。

| 变量 | 值 | 用途 |
|---|---|---|
| `--sb-w` | 224px | 侧边栏宽（设计基准，不因控件改） |
| `--sb-gutter` | 16px | 地址栏 / 标签行 / 三段 / 工具栏的左右内边距 |
| `--sb-gap` | 8px | 图标区格间距 |
| `--sb-icon` | 32px | 图标格边长 |
| `--sb-tool` | **19px** | 工具栏格宽 |
| `--sb-tool-gap` | **2px** | 工具栏格间距（和图标区**不同**，这是关键） |

### 三、结构：动作区 8 格 + 下载格 1 格，两段

```html
<div id="nav-row">
  <div id="nav-acts">…8 个动作，居中…</div>
  <button id="dl-btn">…第 9 格，恒在最右…</button>
</div>
```

为什么拆两段：如果 9 格一起 `justify-content: center`，**下载键会随动作数量左右漂移** ——
钉 3 个时它在中间偏右，钉 8 个时它在最右。用户要的「给下载按钮留一个位置」隐含
**位置固定**。拆开后动作在 171px（= 192 − 19 − 2）里居中，下载键钉死在 188–207。

实测（与地址栏 16–207 对齐）：

| 动作数 | 动作区 | 下载键 |
|---|---|---|
| 3 | 70.5 – 131.5（居中） | 188 – 207 |
| 5 | 49.5 – 152.5（居中） | 188 – 207 |
| 8 | 18 – 184（正好填满） | 188 – 207 |
| 10 | 8 格 = 7 + » | 188 – 207 |

### 四、下载键用 `visibility` 而不是 `display`

隐藏时保留 24px 格子 → 整排宽度恒定 → 动作从 3 个加到 8 个时不会左右横跳。
顺带删掉了上一版的 `dlWasOn` / `tbReflow` 重排闸门（格数不再随下载状态变化，不需要重排了）。

### 五、这一轮踩的三个坑

1. **`row.innerHTML = ''` 改成只清 `#nav-acts` 之后，旧的下载键会堆积。**
   `renderToolbar` 每次重排都 append 一个新的 `#dl-btn`，旧的留在 DOM 里 ——
   重排 4 次就多出 4 × 26px，`#nav-acts` 被挤窄，动作整排**左溢出到侧边栏外**
   （实测第一个按钮跑到 x = −40）。现在显式 `row.querySelector('#dl-btn').remove()`。
2. **`repeat(auto-fill, 32px)` 在侧边栏里只得到 4 列。**
   `#sidebar` 有 1px 右边框，`box-sizing: border-box` 下实际内容宽是 191，
   `(191 + 8) / 40 = 4.97` → 4 列。列数必须写死 `repeat(5, var(--sb-icon))`。
3. **`browser-action-list` 有两条规则，后一条（旧代码里的 `gap: 8px`）覆盖了前一条。**
   于是扩展图标间距一直是 8、插件是 4，两排对不齐。删掉旧的那份。

### 六、容量的物理边界

192 里放 9 格，边长 + 间距有唯一解族：`9w + 8g = 192`。
取整组合只有 `w=19, g=2`（= 187）或 `w=20, g=1.5`（= 192 但间距太窄）。
**再要更大的格子，只能加宽侧边栏** —— 那是改设计，不是改实现。

---

## 工具栏定稿：8 常驻 + 1 临时，铺满不溢出（2026-10-28 第八轮）

### 一、» 是错的

上一版为了「装不下就收起来」加了一个 » 溢出按钮。它自己就要占一格 ——
**等于用 9 格的容量换 8 格的功能**。而且它还是个「点开才知道里面有什么」的二级入口，
工具栏的价值恰恰是「一眼看到、一下点到」。

所以：**删掉 »，钉选上限硬卡在 8**。装不下这件事从「运行时溢出」变成「配置时不可能」。

### 二、布局从「居中」改成「铺满」

`justify-content: center` 的问题：按钮少的时候整簇缩在中间，右侧空一大截，
和地址栏（通栏）放一起显得松散。现在是 `space-between`：

| 动作数 | 状态 | 元素数 | 间距 | 首/末位置 |
|---|---|---|---|---|
| 3 | 无下载 | 3 | 67.0 | 16 / 207 |
| 5 | 无下载 | 5 | 24.0 | 16 / 207 |
| 8 | 无下载 | 8 | 5.6 | 16 / 207 |
| 8 | **有下载** | 9 | 2.5 | 16 / 207 |

格子恒 19px、`flex: 0 0 19px` 永不收缩 —— **省的是间距，不是格子**。
压缩格子会让 15px 图标跟着缩到 12px，字形边缘发虚，而且点击目标变小。

唯一的例外是 `.solo`：只剩 1 个按钮时 `space-between` 会把它顶到最左，
那时切回居中（否则像悬浮在角落）。由 `syncNavSolo()` 每次渲染后判断。

### 三、下载键：`display` 而不是 `visibility`

上一版为了「行宽恒定」用 `visibility:hidden` 留了个空格子。现在不需要了 ——
`space-between` 自己会把 8 个动作铺满，第 9 格**根本不该存在**。

| 状态 | DOM | 效果 |
|---|---|---|
| 没有下载 | `#dl-btn` 为 `display:none` | 8 个动作铺满 192 |
| 有下载 | 显示 | 9 个元素均摊，间距 5.6 → 2.5 |

### 四、上限卡在三处（少一处就漏）

1. `pinnedIds()` 读的时候 `slice(0, TB_ACTS)` —— 旧数据可能存了 10 个
2. `renderToolbar()` 渲染时再 `slice` 一刀 —— 兜底
3. **自定义面板**：`full` 时「可添加」区的 ＋ 全部 `disabled` + `title` 说明原因，
   拖放 drop 也拦住并给一句 toast

面板分组标题会变成 `已钉选 8 / 8 · 已满，先移除一个` ——
不知道「还剩几个位置」的时候，用户只能靠点了被拒来试出来，那是猜谜不是界面。

### 五、字号/尺寸对照

| 项 | 值 |
|---|---|
| 格宽 × 高 | 19 × 26 |
| 格内图标 | 15 × 15 |
| 一键区可用宽 | 192（= 224 − 16 × 2） |
| 最大元素数 | 9（8 动作 + 1 下载） |

---

## 分栏分隔条：为什么它不跟鼠标（2026-10-28）

### 一、两个独立的原因，症状一样

**原因 1：鼠标一离开 5px 的分隔条，事件就交给 guest 了。**
`<webview>` 是独立进程渲染的内容，鼠标在它上面时事件由 guest 处理，
壳层的 `window.mousemove` **直接断流**。分隔条只有 5px 宽，
拖动中鼠标必然离开它 → 事件丢失 → 表现是「拖到一半就粘住不动」。

修法沿用 `.um-scrim` 那一套：**按下时在内容区盖一层自己的透明层**。

```js
dragScrim = document.createElement('div')
dragScrim.className = 'split-scrim'      // position:absolute; inset:0; z-index:40
viewsEl.appendChild(dragScrim)
document.body.classList.add('splitting')
```

`.split-scrim` 的 z-index 40 夹在中间：**高于 webview(0) 与分隔条(5)，低于抽屉/菜单**。
用完（mouseup / blur / Esc）立刻移除 —— 不能靠「反正看不见」留着，
它会吃掉整块内容区的点击。

**原因 2：`requestAnimationFrame` 在窗口被遮住时不执行。**
第一版用 rAF 节流，结果测试里 ratio 在变、几何一动不动。
rAF 属于合成器驱动，窗口 occluded（被别的应用盖住 / 在后台）时会被暂停，
**一次都不跑**。表现和「事件断了」几乎一模一样，但更难查。

`mousemove` 本身就是 60~120Hz，直接同步调 `applyLayout` 就已经是每帧一次的量级，
不需要再套一层 rAF。

### 二、比例按绝对位置算，不做增量

```js
// ✗ 增量：ratio = startRatio + (clientX - startX) / width
//   撞到 0.2 / 0.8 之后继续拖，delta 继续累积但不生效；
//   往回拖要先把多拖的那段走完才开始动 —— 一段明显的死区。
const r = (e.clientX - box.left) / box.width
ratio = clamp(r, 0.2, 0.8)
```

实测（views 224..1200，宽 976）：

| 鼠标位置 | 期望 | 实际 | 说明 |
|---|---|---|---|
| 65% | 855.5 | 855.5 | 跟手 |
| 30% | 513.5 | 513.5 | 跟手 |
| x = −300（左出界） | 0.2 / 416.7 | 0.2 / 416.7 | clamp |
| **再回到 40%** | 611.5 | 611.5 | **无死区**（增量法这里会卡住） |

### 三、热区 9px、视觉 5px（2026-10-28 二次定稿）

第一版：整条 5px 灰带 —— 又粗又淡，还要精确命中 5px。
第二版：热区 9px、视觉收到 **1px** —— 抓是抓得住了，但放在网页旁边几乎看不见
（yanhao：「增加一条更明显的分隔线，跟之前一样就行」）。
**定稿 = 两件事分开做**：

- **外框 9px 透明**：负责接鼠标（`cursor: col-resize`）
- **中间 5px 胶囊**：`--ol-surface-sunken`（浅色 #e6e6ea，就是改版前那条灰带的颜色）+ `--ol-radius-pill`
- hover → `--ol-line-strong`（只加深一档；跳到 text-tertiary 在 5px 宽度上太扎眼）
- 拖动中 → `--ol-accent`

教训：「好抓」和「看得见」是两个需求，靠同一个宽度同时满足会失败 ——
热区管命中、视觉管存在感，分开调才对。

### 四、收尾三条

拖动可能在没有 mouseup 的情况下结束（拖到窗口外松手、⌘Tab 切走），
所以结束动作挂在三个地方：`mouseup` / `window.blur` / `Escape`。
漏一个，挡板就会留在屏幕上把整个内容区点死。

---

## 打开态底色：插件按钮漏了，位置在 `pluginBtnEls`

2026-10-28，yanhao：「工具栏内的书签按钮和关闭侧边栏的按钮都要跟 AI 工作台一样，
有个打开状态的底色显示」。

### 一、为什么只有 AI 工作台会亮

`updateToolbarActive()` 里原先只跟了两个引用：`wbBtnEl`（AI 工作台）和
`bmBarBtnEl`（书签**栏**开关）。而工具栏里那颗「书签」是**插件动作**
（`id = plugin:bookmarks`，点它开的是抽屉面板），`mkToolbarBtn` 建完就没人再管它 ——
抽屉明明开了，图标还是素的。

修法：`renderToolbar()` 建按钮时把插件动作收进 `pluginBtnEls = Map<插件id, button>`，
`updateToolbarActive()` 里 `btn.classList.toggle('on', panelOpen && panelOpenFor === id)`。
所有走 `openPluginPanel` 的插件（面板、抽屉、Esc 关闭、快捷键打开）自动同款，
不需要每个插件自己声明「我是打开态」。

判据：**工具栏按钮的亮灭只认 `panelOpenFor`**，那是壳层唯一的「当前抽屉是谁」真相源；
插件不许自己改按钮 class。

### 二、`#sb-toggle` 也补一档 on

`#sb-toggle`（收起侧边栏）原来只有 hover / active。现在：

```css
#sb-toggle.on { background: var(--ol-selected); color: var(--ol-text); }
#sb-toggle.on:hover { background: var(--ol-press); }
```

`sbSyncBtn()` 里 `classList.toggle('on', !sbCollapsed())`。

为什么「打开时就亮」不会别扭：收起态侧边栏整体 `translateX(-100%)`，
按钮跟着离屏 —— 用户能看到它的每一刻，侧边栏都是开着的。
所以这一档底色读起来就是「侧边栏当前是开的」，不会出现「既亮着又收着」的矛盾。

### 三、验收（`arcctl ui` 读 class + 计算色）

| 动作 | 期望 | 实测 |
|---|---|---|
| 启动（侧边栏开） | `#sb-toggle` 有 `on` | ✅ |
| 点工具栏「书签」 | 按钮 `on` + `rgba(0,0,0,0.08)` | ✅ |
| 关抽屉 | 两个按钮都回到无色 | ✅ |
| 分栏线视觉 | `5px` / `rgb(230,230,234)` / `border-radius:999px` / 热区 `9px` | ✅ |

---

## 分栏改成 Apple Split View：留缝 + 连接处圆角（2026-10-28）

yanhao：「分隔栏模仿 Apple 的分栏，使 2 个窗口连接处保持圆角，与主题保持同一颜色，
写入 css 令牌，让其在暗黑模式下或即将开发的自选主题色下也能正确应用颜色」。

### 一、先解决一个物理事实：webview 自己圆不了

`<webview>` 是 guest 合成层，**它自身的 `border-radius` / `overflow: hidden` 不裁内容**。
实测（分栏后截图像素）：

| 位置 | 设 `border-radius:10px` 后 | 结论 |
|---|---|---|
| pane 右上角 (1585,2) | 网页像素 (64,63,61) | 没裁 |
| `#views` 左上角（容器有 `overflow:hidden`） | 缝色 (243,243,245) | 裁了 |

所以必须给每块网页套一层宿主 `.pane`，几何与圆角挂在宿主上，webview 在里头 100% 铺满：

```css
#views > .pane { position: absolute; top:0; left:0; width:100%; height:100%; visibility:hidden; }
#views > .pane.on { visibility: visible; }        /* visibility 会继承给 webview */
#views > .pane > webview { position:absolute; inset:0; width:100%; height:100%; }
#views.split > .pane[data-side="l"] { border-radius: 0 var(--ol-split-radius) var(--ol-split-radius) 0; overflow:hidden; }
#views.split > .pane[data-side="r"] { border-radius: var(--ol-split-radius) 0 0 var(--ol-split-radius); overflow:hidden; }
```

「零 reparent」不变：`.pane` 在挂载那一次就套好（`mountPane()`），此后永不搬家。
`hostOf(wv)` 一律容错，没走 mountPane 的老路径会回退到 webview 自身。

### 二、令牌（深浅两套自动成立）

```css
/* tokens.css 尺度层，圆角之后 */
--ol-split-gap: var(--ol-space-3);         /* 8px：缝宽，不新造数值 */
--ol-split-radius: var(--ol-radius-md);    /* 10px：连接处圆角 */
--ol-split-gap-color: var(--ol-surface);   /* 缝色 = 界面主色：浅 #f3f3f5 / 深 #202022 */
```

**缝不是画出来的一条线，而是两块之间透出的 `#views` 背景。**
所以它引用 `--ol-surface` 而不是写死灰：深色主题、以及以后的自选主题色，
只要改 `--ol-surface`，缝自动跟着变 —— 这正是「与主题保持同一颜色」的实现方式。
`#views.split { background: var(--ol-split-gap-color) }`，单栏时仍是 `--ol-surface-raised`。

### 三、几何：两栏各让出半个缝

```js
const half = splitGapPx() / 2          // 从令牌现读，缓存一次（:root 上，不随主题变）
left.style.width  = `calc(${pct}% - ${half}px)`
right.style.left  = `calc(${pct}% + ${half}px)`
right.style.width = `calc(${100 - pct}% - ${half}px)`
```

`ratio` 的语义没变（缝的中线位置 = 拖动位置），拖动逻辑一行没动。

### 四、只圆「连接处」那两个角

第一版给每块四角都圆 —— 结果底边露出两道月牙形的缝色，像两张浮起来的卡片，
而不是「一个窗口被分成两栏」。改成 `data-side="l" / "r"` 只圆内侧：

| 角 | 左栏 | 右栏 |
|---|---|---|
| 外侧（贴容器） | 直角（左上由 `#views` 的 12px 裁） | 直角 |
| 连接处（贴缝） | 圆角 10px | 圆角 10px |

### 五、分隔条：静态不再画线

上一版是 5px 灰带（yanhao 嫌 1px 看不见）。但改成留缝之后，
**缝本身就是分隔**，再叠灰带就成了「缝里塞了块灰砖」。现在：

- 静态：完全透明（露缝本色 = 主题色）
- hover：缝里 1px `--ol-line-strong`
- 拖动中：2px `--ol-accent`
- 热区：`calc(var(--ol-split-gap) + 2px)` —— 缝只有 8px，多给 2px 容错才抓得稳

### 六、两个必踩的坑

**坑 1：`.split` 类被别的标签抹掉。** `syncVisibility()` 会遍历**所有**标签调 `applyLayout`，
最后一个非分栏标签会把 `#views.split` 删掉 → 分栏样式随机消失。
现在只有 `t.id === activeId` 才允许改这个类。

**坑 2：`wv.remove()` 会留下空宿主。** 移除 webview 而不移除 `.pane`，
会在内容区留一个 100% 大小的透明 div 把鼠标全吃掉。
四处移除点统一换成 `unmountView(wv)`。

### 七、验收

| 项 | 期望 | 实测 |
|---|---|---|
| 缝宽 | 8px | 8.00（两 pane 边界差） |
| 缝色 · 浅色 | `rgb(243,243,245)` | ✅ |
| 缝色 · 深色（临时 `data-theme="dark"`） | `rgb(32,32,34)` | ✅ |
| 连接处四角 | 缝色（被裁） | L/R 顶底内侧均 243,243,245 |
| 外侧角 | 网页像素（不裁） | ✅ |
| 拖动 35% | 缝中线 479 | 478.99，无死区 |
| 收尾 | scrim / `body.splitting` 清空 | ✅ |

---

## 密码库与自动填充（L1，2026-10-28）

需求原话：「同步的问题以及密码，密码需要像 Chrome 或 macOS 密码一样自动填写」。
按三层拆：**L1 本机密码库（本文）→ L2 书签与 Chrome 共用本地数据 → L3 客户端加密的多端同步**。

### 一、三个被环境逼出来的选择

**① 落盘只用 `safeStorage`，不自己写 AES。**
macOS 下 safeStorage 的密钥存在登录钥匙串里，由系统保管、随用户登录解锁 ——
这正是 Chrome 静默解密 cookie 的那套。自己拿写死的 salt 做 AES，等于把钥匙放在锁旁边。
系统加密不可用时**直接拒绝写入**（`vault.js::write` 抛错），绝不退回明文。

**② 整库一次性加密。**
`userData/vault.bin` = `safeStorage.encryptString(整个 JSON)`，权限 600。
几百条密码几十 KB，一次加解密足够快；好处是文件里也看不出「你有多少个网站」。

**③ Touch ID 只在「要看明文」时弹，读列表不弹。**
Safari 就是这样：设置里能看列表，点小眼睛才验指纹。验过一次给 5 分钟宽限
（`GRACE_MS`），否则自动填充每换一个站点弹一次，根本没法用。

### 二、明文只有三条出口，且都收在主进程

| 出口 | 谁要 | 是否验指纹 | 明文去向 |
|---|---|---|---|
| `vault:fill` | 自动填充 | 是 | 主进程 `webContents.send` **直接发进 guest**，外壳 JS 全程看不到 |
| `vault:reveal` | （预留）看单条密码 | 是 | 回渲染进程，只给那一条 |
| 保存 | 提交表单后 | 否（用户刚输入过） | 渲染进程 → 主进程，存完即忘 |

`vault:match` 只回摘要（id / host / username）。**列个单子不需要密码**，
顺带避免明文在渲染进程里多存一份 —— 这是和「先 match 再验指纹」写法的真正区别。

### 三、自动填充的链路

```
guest preload (web-preload.js)
  focusin → 判断 password / autocomplete=username
         → sendToHost('ol-pw-lookup', {host, rect, ...})
壳层 index.html
  只对「激活且可见」的视图响应 → vaultMatch(host) → 0 条就什么都不做
         → 画 #pw-pop（锚在框下方 6px，guest rect + webview rect）
点某一条
  vaultFill(id, wcId) → 主进程验指纹 → wc.send('ol-pw-fill', {user, pass})
guest preload
  原型 setter 赋值 + dispatch input/change（React 受控输入必须这么写，直接改 value 会被回滚）
```

提交后：`submit`（capture）+ 提交按钮 `click`（capture）两条都收 → `ol-pw-capture`
→ 底部弹出「保存这个账号的密码？」。

### 四、UI 上两个不显然的决定

**浮层画在壳层，不注入页面。** 页面的 transform / z-index / 样式重置都能把浮层吃掉；
代价只有一个：把 guest 的框坐标加上 webview 的 rect（`pwPlace()`）。

**浮层显示时盖一层 `#pw-scrim`（只盖内容区，z = `--z-menu - 1`）。**
原因很实在：浮层压在网页上，页面里的「登录」按钮就点不到了，用户会以为按钮坏了。
挡板接住这一下点击 → 先关浮层、不穿透 —— 与右键菜单的 `.um-scrim` 同一套处理。

**保存条反过来：容器 `pointer-events: none`，只有按钮 `auto`。**
它常年待在底部中央，不能一直挡着页面底部 —— 空白处直接穿透。

### 五、Chrome 迁移：两条路，因为第一条经常走不通

1. **直接读 `Login Data`**（一键）：和 cookie 共用一把钥匙串密钥。
   但需要 TCC 完全磁盘访问权限 —— 本机现在就是不通的，所以必须有第二条。
2. **导 Chrome 导出的 CSV**：用户自己点的「导出」，权限上没有任何障碍。
   ⚠️ 那个 CSV 是**明文**，导入完必须提醒删除。
   解析用自写的小状态机（`parseCsv`），不引依赖。

⚠️ **`sqlite3 -json` 会把 BLOB 当文本塞进 JSON**：含 0x80 以上字节的内容在 utf8 往返里被
替换成 U+FFFD，解密于是「成功但全是乱码」。必须 `SELECT hex(password_value)` 再
`Buffer.from(hex,'hex')`。这是「密钥不对」的最大误判源，实际是取数方式错了。

### 六、验收（`arcctl ui` 实测）

| 项 | 期望 | 实测 |
|---|---|---|
| `vault.bin` 权限 | 600，密文（`v10` 前缀） | `-rw-------` / `7631 3075…` |
| 状态 | 加密可用 · Touch ID 可用 | ✅ |
| 保存 → 匹配 | 返回摘要，不含 password | `{id, host, username}` |
| 填充（`wv.send` 直发） | 页面字段被写上并派发事件 | 邮箱=…、密码长度 11 ✅ |
| 提交表单 | 底部出现保存条 | ✅（含用户名与站点） |
| 浮层 + 挡板 | 同时出现，z 700 / 699 | ✅ |
| 点挡板 | 浮层收起 | ✅ |
| Chrome 导入（无 TCC） | 返回 `tcc:true`，**不弹指纹** | ✅ |

### 七、开发工具

- `tools/vault.js` —— 存储与规则（不认识 DOM，不弹窗）
- `tools/pw-test.html` —— 本地登录表单，用来跑通链路（`python3 -m http.server 8899`）
- `tools/vault-probe.js` —— 只读探针：safeStorage 往返 + `canPromptTouchID`

### 八、已知边界（写清楚，免得当成 bug 查）

- 只注入主 frame：iframe 里的登录框（部分企业 SSO）与 shadow DOM 内部的输入框都不认
- 一条记录 = 站点 + 用户名；同站多账号可共存，但填充永远填第一个密码框
- `preload.js` / `web-preload.js` 的改动要**重建 webview** 才生效，`location.reload()` 不够
