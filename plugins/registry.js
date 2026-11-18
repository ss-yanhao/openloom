// plugins/registry.js —— OpenLoom 插件契约 v1.1
//
// 设计原则（见 DESIGN.md「万物皆插件」）：
// 1. 声明式 manifest —— 插件自述身份、图标、占用槽位
// 2. 槽位（slots）—— UI 不写死，插件声明自己出现在哪。
//    槽位目录见 OpenLoom.SLOTS：目标对齐 dsh「任何位置皆可插件化」，
//    新槽位 = 目录加一条 + 外壳提供对应挂载点，插件侧零改动。
//    我们只限制插件能跑的最低要求（manifest 必填字段 + 宿主 API 白名单）。
// 3. 宿主 API（ctx）—— 插件唯一能干活的大门，无后门。
// 4. 故障自愈 —— 激活/运行异常上报宿主（onPluginError），可被禁用；
//    禁用名单与安全模式由外壳持久化（localStorage），安全模式 = 零插件纯净态。
// 5. **可卸载**（v1.1，2026-10-22）—— 见下面「资源托管」。没有这一条，启用/停用就只能靠
//    重载整个外壳（把状态推回初始化那一刻），热加载无从谈起。
//
// 6. **三种管理通道**（v1.2，2026-10-22 yanhao 定稿）——按「管理的重量」分流，不混在一起：
//    ① 行内「⋯」菜单：manifest.menu 声明的轻量设置（截图存哪个目录）+ 卸载 + 重新加载。
//       简单插件永远不需要一个二级页面。
//    ② 设置 · 扩展 → 独立页（manifest.settingsPage）：重量级管理。AI 工作台的订阅式清单
//       塞不进一个弹出菜单，它需要整页的横向空间（provider → 模型 → 可见 → 默认）。
//    ③ 在网页中打开：Chrome 原生扩展走这条——OpenLoom 只做兼容（electron-chrome-extensions），
//       它的 popup/options 是扩展自己的页面，我们不改它的操作逻辑。
//    判据：能用一个开关/一次选择说清的 → ①；需要列表、分组、增删的 → ②；别人写的 → ③。
//
// 权限模型：v1 仅声明（manifest.permissions），运行时不强制——
// 内置插件同层运行，第三方准入前必须先补强制层（DESIGN.md 路线图）。

;(function () {
  // ===== 槽位目录：哪里能放插件，声明在这里（新增位置先挂号）=====
  const SLOTS = {
    'grid':           { title: '侧边栏插件位',   desc: '4×2 图标网格，上限 8，点击执行 run()' },
    'palette':        { title: '命令面板',       desc: '「命令」分区，可搜索，回车/点击执行 run()' },
    'sidebar-panel':  { title: '侧边栏抽屉面板', desc: '插件自绘 UI（renderPanel 挂载），重交互功能用' },
    'toolbar':        { title: '工具栏（PinnedActions）', desc: '插件成为可钉选的 action：默认不上栏，在「自定义工具栏」里拖入' },
    // —— 以下为规划中，外壳尚未提供挂载点，先占名 ——
    'status-bar':     { title: '状态栏（规划）', desc: '窗口底部常驻小件' },
    'page-overlay':   { title: '页面浮层（规划）', desc: '注入当前网页的悬浮 UI' },
  }

  const plugins = []
  let host = null   // initHost 后才有：宿主能力

  // ===== 插件工具面（契约 v2，2026-10-26）=====
  // 动机（yanhao）：每加一个插件就给它单独设计一套 MCP 管道 —— 管道数随插件线性增长，
  // 而且每套都要在 main.js 里手写格式化、错误码、tool 定义。工具面应该只有一条：
  //   插件在 manifest 里声明 tools → 这里摊平成索引 → 控制面（MCP tools/list、GET /tools）
  //   自动出现 → 调用从主进程 executeJavaScript 回到 __olToolCall 派发。
  // 新插件「声明即接入」，main.js 一行不改。
  //
  // manifest.tools: [{ name, description, inputSchema?, run(args, ctx) → 可 JSON 序列化的值 }]
  //   约定 ① name 自带语义前缀（dsh_board、bookmarks_search），控制面统一加 ol_ → ol_dsh_board
  //   约定 ② 不能以 ol_ 开头（内置工具的地盘），不能重名
  //   约定 ③ run 只读或只动本插件自己的东西；异常就 throw，错误信息原样回给调用方
  function toolList() {
    const out = []
    for (const p of plugins) {
      if (p._disabled) continue          // 停用 = 工具一起下线（否则会留下没插件的幽灵能力）
      for (const t of p.tools || []) {
        if (!t || !t.name) continue
        if (/^ol_/.test(t.name)) { console.warn('[OpenLoom] 插件工具名不能以 ol_ 开头:', p.id, t.name); continue }
        const name = 'ol_' + t.name
        if (out.some((x) => x.name === name)) { console.warn('[OpenLoom] 插件工具重名，忽略:', p.id, t.name); continue }
        out.push({
          name,
          plugin: p.id,
          title: p.name,
          description: String(t.description || (p.name + ' · ' + t.name)),
          inputSchema: t.inputSchema || { type: 'object', properties: {}, additionalProperties: false },
        })
      }
    }
    return out
  }
  /** 派发：先找工具再执行。任何异常都收敛成 { ok:false }（主进程只看到结构化结果，不用认插件） */
  async function toolCall(name, args) {
    const bare = String(name || '').replace(/^ol_/, '')
    for (const p of plugins) {
      if (p._disabled) continue
      const t = (p.tools || []).find((x) => x && x.name === bare)
      if (!t) continue
      if (typeof t.run !== 'function') return { ok: false, error: '工具没有 run()：' + name, error_code: 'OL_TOOL_NO_RUN' }
      try {
        const r = await t.run(args || {}, p._ctx)
        return { ok: true, plugin: p.id, tool: bare, result: r === undefined ? null : r }
      } catch (e) {
        return { ok: false, plugin: p.id, tool: bare, error: String((e && e.message) || e), error_code: e && e.error_code || 'OL_TOOL_FAILED' }
      }
    }
    return { ok: false, error: '没有这个工具：' + name, error_code: 'OL_NO_TOOL' }
  }

  // ===== 资源托管（契约 v1.1，2026-10-22）=====
  // 根因：JS 没有「卸载模块」。插件一跑起来，它留下的定时器 / 事件监听 / 注入的 <style> /
  // 挂到 body 的 DOM / 造出来的 webview，都是「跑完就没人管」的痕迹——宿主连句柄都拿不到，
  // 所以旧版停用只能等下次启动别加载它（= 重载外壳）。
  //
  // 现在改一条约定：**插件要资源，就向 ctx 要**。ctx 发出去的每一样东西都登记在 p._res 里，
  // 停用时统一回收。即使插件自己写得不够干净，兜底也有 p.deactivate 这一层。
  // 顺序不能反：先让插件「可被卸载」，才谈热重载；否则热重载只是把泄漏从「重启清」变成「每次改代码清一遍」。
  function newRes() {
    return { disposers: [], timers: new Set(), rafs: new Set(), subs: [], styles: new Set(), nodes: new Set() }
  }

  function disposeRes(p) {
    const r = p._res
    if (!r) return
    // ① 先跑插件自己的清理（它最清楚自己的模块级状态）
    for (let i = r.disposers.length - 1; i >= 0; i--) {
      try { r.disposers[i]() } catch (e) { console.warn('[OpenLoom] 清理失败:', p.id, e) }
    }
    r.disposers.length = 0
    // ② 再拆宿主代管的公共资源
    for (const id of r.timers) { clearInterval(id); clearTimeout(id) }
    r.timers.clear()
    for (const id of r.rafs) { try { cancelAnimationFrame(id) } catch (_e) {} }
    r.rafs.clear()
    for (const off of r.subs) { try { off() } catch (_e) {} }
    r.subs.length = 0
    for (const el of r.styles) { try { el.remove() } catch (_e) {} }
    r.styles.clear()
    for (const el of r.nodes) { try { el.remove() } catch (_e) {} }
    r.nodes.clear()
    p._res = null
  }

  // 激活单个插件（initHost 时批量跑，运行时注册的也走这里）
  function activateOne(p) {
    if (p._active) return
    if (host.isPluginDisabled && host.isPluginDisabled(p.id)) { p._disabled = true; return }
    p._disabled = false
    p._res = newRes()
    p._ctx = makeCtx(p)
    p._active = true
    try { p.activate && p.activate(p._ctx) }
    catch (e) {
      console.error('[OpenLoom] 插件激活失败:', p.id, e)
      p._active = false
      disposeRes(p)
      p._ctx = null
      host.onPluginError && host.onPluginError(p.id, '激活失败: ' + (e.message || e))
    }
  }

  // 停用：先让插件收拾自己的逻辑，再统一回收 ctx 发出去的资源
  function deactivateOne(p) {
    if (!p._active) { p._ctx = null; return }
    try { p.deactivate && p.deactivate(p._ctx) }
    catch (e) { console.warn('[OpenLoom] 停用回调失败:', p.id, e) }
    p._active = false
    disposeRes(p)
    // 快捷键也要跟着撤：插件停了，键位还占着 = 按下去没人应答，还挡住别的动作
    try { host && host.dropShortcuts && host.dropShortcuts(p.id) } catch (_e) {}
    // 任务岛同理：插件停了，岛上还挂着它的任务 = 幽灵进度条
    try { host && host.dropActivities && host.dropActivities(p.id) } catch (_e) {}
    p._ctx = null
  }

  function makeCtx(p) {
    const NS = 'miniarc.plugin.' + p.id + '.'
    // 资源登记小工具：p._res 一定存在（activateOne 建好了）
    const res = () => p._res || newRes()
    return {
      id: p.id,
      getActiveWebview: () => host.getActiveWebview(),
      getAllWebviews: () => host.getAllWebviews(),
      getActiveURL: () => host.getActiveURL(),
      getTabs: () => (host.getTabs ? host.getTabs() : []),
      getTabContent: (tabId) => (host.getTabContent ? host.getTabContent(tabId) : Promise.resolve(null)),
      openURL: (u) => host.openURL(u),
      // 扩展宿主通道（LaterOn 等 shim 型插件用）：本地页开tab / tab 控制 / webview 反查与直发
      openTab: (u, opts) => (host.openTab ? host.openTab(u, opts) : host.openURL(u)),
      activateTab: (id) => { host.activateTab && host.activateTab(id) },
      getTabIdByWebview: (wv) => (host.getTabIdByWebview ? host.getTabIdByWebview(wv) : null),
      getWebviewByTabId: (id) => (host.getWebviewByTabId ? host.getWebviewByTabId(id) : null),
      navigateTab: (id, url) => { host.navigateTab && host.navigateTab(id, url) },
      // 久置释放白名单：插件给自己的持久角色标签（AI 工作台等）申报「永不自动释放」
      setKeepAlive: (id, keep) => { host.setKeepAlive && host.setKeepAlive(id, keep) },
      // 页面摘要（AI 上下文唯一来源）：结构化正文，替代整页源码
      getTabDigest: (id, maxChars) => (host.getTabDigest ? host.getTabDigest(id, maxChars) : Promise.resolve(null)),
      // 整页源码（AI 工作台「源文件上传」用）
      getTabSource: async (id) => (host.getTabSource ? host.getTabSource(id) : null),
      // 真实受信输入注入（主进程 sendInputEvent，isTrusted=true）：三方页面自动化
      sendWCInput: (wcId, events) => (host.sendWCInput ? host.sendWCInput(wcId, events) : false),
      // 真实受信点击（主进程 CDP Input 域，isTrusted=true）：屏外 / 隐藏的 webview 也送达，
      // sendInputEvent 做不到 —— AI 工作台的引擎室靠这条常驻屏外（2026-11-09）
      cdpClick: (wcId, x, y) => (host.cdpClick ? host.cdpClick(wcId, x, y) : Promise.resolve({ ok: false })),
      // 真实受信按键（2026-11-18）：发送键找不到时回车兜底，不依赖按钮存在与文案
      cdpKey: (wcId, key) => (host.cdpKey ? host.cdpKey(wcId, key || 'Enter') : Promise.resolve({ ok: false })),
      // 关掉某 webContents 的后台节流（2026-11-11）：屏外 webview 被节流时渲染管线停摆，
      // 正文永远不落地。运行期生效，不需要重建 webview（webpreferences 只在 attach 时读）。
      unthrottle: (wcId) => (host.unthrottle ? host.unthrottle(wcId) : Promise.resolve({ ok: false })),
      // 网络层只读旁听（2026-11-18）：CDP Network 域看提交请求的起止，顺带取回 SSE 原文。
      // 只读，不拦截不改写 —— 与「抽 token 从外部重放私有接口」是两件事，别混着用。
      netWatch: (wcId, opts) => (host.netWatch ? host.netWatch(wcId, opts || {}) : Promise.resolve({ ok: false })),
      netUnwatch: (wcId) => (host.netUnwatch ? host.netUnwatch(wcId) : Promise.resolve({ ok: false })),
      netState: (wcId) => (host.netState ? host.netState(wcId) : Promise.resolve({ ok: false, watching: false, pending: [] })),
      netBody: (wcId, requestId) => (host.netBody ? host.netBody(wcId, requestId) : Promise.resolve({ ok: false })),
      onNetEvent: (cb) => (host.onNetEvent ? host.onNetEvent(cb) : () => {}),
      sendToWebview: (wv, ch, ...args) => { host.sendToWebview && host.sendToWebview(wv, ch, ...args) },
      captureActive: (opts) => host.captureActive(opts),
      // 系统选目录（插件菜单「保存位置…」用）：{ ok, path } | { ok:false, canceled:true }
      pickDir: (opts) => (host.pickDir ? host.pickDir(opts) : Promise.resolve({ ok: false, error: '宿主不支持' })),
      // 通知唯一出口（2026-10-26）：字符串 = 操作回执（底部黑条），对象 = 通知卡（右上角栈）。
      // 第二个参数把插件身份递过去 —— 卡片图标与历史来源名都由壳层填，插件不用自己拼
      notify: (t) => host.notify(t, p),
      // 任务岛（2026-10-26）：进行中的任务。返回 handle {update,done,fail,close}。
      // 岛的 DOM 归壳层，插件只递数据 —— 停用时由宿主统一摘掉，不用自己收拾
      activity: (opts) => (host.activity ? host.activity(opts, p) : null),
      // 带撤销的提示：删除类操作不弹确认框，给 5 秒后悔药（PLUGIN-SPEC 硬规矩）
      notifyUndo: (text, label, fn, ms) => (host.notifyUndo ? host.notifyUndo(text, label, fn, ms) : host.notify(text)),
      // 关掉自己的抽屉面板（插件内部动作后收面板用；直接调 closePluginPanel 在插件作用域里是 undefined）
      closePanel: () => (host.closePanel ? host.closePanel() : null),
      // 快捷键（契约 v1）：插件把自己的键位交给宿主统一登记/派发，
      // 设置 · 快捷键里会自动出现「插件 · 本插件」一节，冲突与录制由宿主负责
      shortcut: (def) => (host.shortcut ? host.shortcut(p, def) : ''),
      shortcuts: () => (host.shortcuts ? host.shortcuts() : []),
      // 统一右键菜单：与壳层同一套视觉（items = [{label,danger,sep,onclick,chip}]）
      menu: (items, x, y) => (host.menu ? host.menu(items, x, y) : null),
      closeMenu: () => (host.closeMenu ? host.closeMenu() : null),
      // 插件自绘的**全屏浮层**（书签管理页这类）在这里认领 Esc：后进先出。
      // 返回注销函数 —— 浮层关掉时记得调它，否则 Esc 会一直有个空层挡在前面。
      escLayer: (L) => (host.escLayer ? host.escLayer(L) : () => {}),
      // 书签数据服务：与壳层命令面板、Chrome 导入共用同一棵树（不另开私有键）
      bookmarks: () => host.bookmarks || null,
      // 顶部容器（书签栏等）+ 让位高度：几何归壳层，内容归插件
      barSlot: () => (host.barSlot ? host.barSlot() : null),
      // 侧边栏快捷启动槽（书签「钉到侧边栏」的落点）：壳层给容器，内容归插件
      sidebarSlot: () => (host.sidebarSlot ? host.sidebarSlot() : null),
      // 站点大图标（书签 favicon 只有 16×16，网格 40px 显示必糊）：抓取在主进程，插件只读缓存。
      // 表归壳层所有：siteIcons() 是「等它就位」，siteIconsTable() 是「同步拿这张表的引用」，
      // siteIconsMerge() 是「抓到的并回同一张表」。三个键都必须在白名单里逐个转发
      // —— makeCtx 是逐键白名单，宿主加了键不写在这里，插件永远拿不到。
      siteIcons: () => (host.siteIcons ? host.siteIcons() : Promise.resolve({})),
      siteIconsTable: () => (host.siteIconsTable ? host.siteIconsTable() : {}),
      siteIconsMerge: (got) => (host.siteIconsMerge ? host.siteIconsMerge(got) : 0),
      grabSiteIcons: (urls, force) => (host.grabSiteIcons ? host.grabSiteIcons(urls, force) : Promise.resolve({})),
      setTopInset: (px) => (host.setTopInset ? host.setTopInset(px) : 0),
      mountPanel: () => host.mountPanel(p.id),   // 打开自己的 sidebar-panel
      storage: {
        get: (k, fallback) => {
          try { const v = localStorage.getItem(NS + k); return v === null ? fallback : JSON.parse(v) }
          catch (e) { return fallback }
        },
        set: (k, v) => { try { localStorage.setItem(NS + k, JSON.stringify(v)) } catch (e) {} },
      },

      // —— 托管资源（停用时自动回收，插件不需要记谁清的）——
      // 事件订阅：停用后不再回调（wrapped 挡一道，防止残余 emit）
      on: (evt, fn) => {
        const wrapped = (...args) => { if (!p._active) return; fn(...args) }
        const off = host.events.on(evt, wrapped)
        res().subs.push(typeof off === 'function' ? off : () => { host.events.off && host.events.off(evt, wrapped) })
        return wrapped
      },
      off: (evt, fn) => { host.events.off && host.events.off(evt, fn) },
      interval: (fn, ms) => { const id = setInterval(fn, ms); res().timers.add(id); return id },
      timeout: (fn, ms) => {
        const id = setTimeout(() => { const r = p._res; if (r) r.timers.delete(id); fn() }, ms)
        res().timers.add(id); return id
      },
      // 注入一段 CSS：<style data-plugin="id">，停用时自动移除
      style: (css, key) => {
        const el = document.createElement('style')
        el.dataset.plugin = p.id
        if (key) el.dataset.key = key
        el.textContent = css
        document.head.appendChild(el)
        res().styles.add(el)
        return el
      },
      // 登记一个自己创建的 DOM 根：停用时从文档里摘掉
      root: (el) => { if (el) res().nodes.add(el); return el },
      // 任意清理逻辑（第三方 SDK 销毁、webview 关闭、模块级变量归零…）
      onDispose: (fn) => { if (typeof fn === 'function') res().disposers.push(fn) },

      // 滚动条规范：插件容器要自绘悬浮条时找宿主拿（原生条由插件自己 CSS 归零）
      overlayScroll: (el) => { try { host.overlayScroll && host.overlayScroll(el) } catch (e) {} },
    }
  }

  window.OpenLoom = {
    /** 槽位目录：契约声明「哪里可以放插件」的唯一真相源 */
    SLOTS,

    /** 插件入口：manifest = { id, name, description?, glyph, color, slots, permissions?,
     *  activate?, deactivate?, run?, renderPanel? }
     *  v2（插件商店）新增可选字段：version / author / homepage / source（builtin|installed）/ iconURL
     *  v1.1 新增 deactivate(ctx)：停用时收拾自己的模块级状态（DOM/定时器优先改用 ctx 托管）
     *  v1.2 新增 menu: [{ type:'dir'|'toggle'|'action', key?, label, hint?, run? }]
     *          —— 声明「我有哪些轻量设置」，由宿主的「⋯」菜单统一渲染（插件不画自己的设置 UI）；
     *      新增 settingsPage: '<S_PAGES 的 id>' —— 重量级设置注册成设置侧边栏的一个独立页 */
    register(manifest) {
      if (!manifest.id || !manifest.name) { console.error('[OpenLoom] 插件缺 id/name:', manifest); return }
      if (this.get(manifest.id)) { console.warn('[OpenLoom] 插件 id 重复，忽略:', manifest.id); return }
      for (const s of manifest.slots || []) {
        if (!SLOTS[s]) console.warn('[OpenLoom] 插件', manifest.id, '声明了未挂号槽位:', s)
      }
      // 图标准入（2026-10-23 yanhao 定稿）：**声明槽位 = 必须给图标**。
      // 理由：槽位就是「这个插件会出现在哪些 surface」，每个 surface 都是图标位（格子 28 / 列表 20 / 菜单 18），
      // 声明的同时不给图，等于让宿主拿文字 glyph 去凑 —— DSH 曾在设置页退化成「DS」两个字、
      // LaterOn 顶着别人的书签图标，根因就是「图标不是必填项」。
      // 最低要求：设置页那一枚 20px 图标（它是最小、最没得商量的 surface）。
      // 处理方式：不静默丢弃（第三方装上去不该凭空消失），打 error + 打标记，
      // 设置页会给这一行挂「缺图标」红标，让它一直可见直到被修好。
      if ((manifest.slots || []).length && !manifest.img && !manifest.icon) {
        manifest._iconMissing = true
        console.error(
          '[OpenLoom] 插件 ' + manifest.id + ' 声明了槽位却没有 img/icon。' +
          '槽位的前置条件就是图标，最低要求是设置页那枚 20px 图标（文字 glyph 不算）。' +
          '见 PLUGIN-SPEC.md §2。'
        )
      }
      plugins.push(manifest)
      // 记下来源脚本：内置是 <script src="plugins/x.js">，热载入要知道该重读哪个文件。
      // currentScript 只在脚本执行期间有值，所以必须在 register 这一刻抓（new Function 重载时为空，
      // reload 会把旧值转存过去）。
      try {
        const cs = document.currentScript
        if (cs && cs.src) manifest._src = cs.src
      } catch (_e) {}
      // 宿主已就绪后才注册的插件（商店安装 / 动态加载）：立刻走激活流程，
      // 否则它要等到下次整页重载才生效（2026-10-22，插件商店的前提）
      if (host) activateOne(manifest)
    },

    /** 外壳就绪后调用一次：交出宿主能力，激活所有未被禁用的插件 */
    initHost(api) {
      host = api
      for (const p of plugins) activateOne(p)
    },

    list: () => plugins,
    /** 可用列表（未禁用；安全模式下宿主未 init，由外壳自行过滤） */
    activeList: () => plugins.filter((p) => !p._disabled),
    get: (id) => plugins.find((p) => p.id === id),

    /** 工具面（契约 v2）：当前所有启用的插件工具（名字已加 ol_ 前缀） */
    tools: () => toolList(),
    /** 调用一个插件工具（name 可带或不带 ol_ 前缀）：{ ok, plugin, result } | { ok:false, error } */
    callTool: (name, args) => toolCall(name, args),
    /** 是否真的在跑（注册了但被禁用 = false）。方法简写而不是箭头：箭头会丢 this */
    isActive(id) { const p = this.get(id); return !!(p && p._active) },

    /** 启用：激活插件（宿主已就绪 → 立即可用，不需要重载外壳） */
    enable(id) {
      const p = this.get(id)
      if (!p) return false
      if (!host) { p._disabled = false; return false }
      p._disabled = false
      activateOne(p)
      host.onPluginStateChange && host.onPluginStateChange(id, true)
      return true
    },

    /** 停用：deactivate + 回收全部托管资源，并从槽位上摘掉 */
    disable(id) {
      const p = this.get(id)
      if (!p) return false
      deactivateOne(p)
      p._disabled = true
      host && host.onPluginStateChange && host.onPluginStateChange(id, false)
      return true
    },

    /** 卸载：停用 + 从注册表摘掉（文件由主进程删）。不摘的话它会以「内置」身份留在列表里 */
    unregister(id) {
      const p = this.get(id)
      if (!p) return false
      deactivateOne(p)
      p._disabled = true
      const i = plugins.indexOf(p)
      if (i >= 0) plugins.splice(i, 1)
      host && host.onPluginStateChange && host.onPluginStateChange(id, false)
      return true
    },

    /** 热载入（契约 v1.2，2026-10-22）：摘掉旧实例 → 拿最新源码重跑 → 重新走注册/激活。
     *  为什么不是「再插一个 <script>」：script 标签同一个 src 只会执行一次，改完代码再插不会重跑。
     *  为什么必须 unregister：不摘的话 register 会因为 id 重复被拒，跑的仍是旧闭包。
     *  失败处理：源码抛错就留在「已停用」，外壳不跟着挂——热载入不能变成把应用拖下水的方式。 */
    reload(id, code) {
      if (typeof code !== 'string' || !code) return { ok: false, error: '没有可执行源码' }
      const old = this.get(id)
      const hadActive = !!(old && old._active)
      const oldSrc = old && old._src
      if (old) this.unregister(id)
      try {
        // 全局作用域执行，与 <script> 注入一致；插件内部的 IIFE 会自己隔离变量
        new Function(code).call(window)
      } catch (e) {
        console.error('[OpenLoom] 热载入失败:', id, e)
        host && host.onPluginError && host.onPluginError(id, '热载入失败: ' + (e.message || e))
        return { ok: false, error: String((e && e.message) || e) }
      }
      const p = this.get(id)
      if (!p) return { ok: false, error: '源码没有重新注册这个 id（id 被改过？）' }
      if (oldSrc) p._src = oldSrc    // new Function 下 currentScript 为空，把来源接回去，下次还能重载
      host && host.onPluginStateChange && host.onPluginStateChange(id, !!p._active)
      return { ok: true, active: !!p._active, wasActive: hadActive }
    },

    /** 触发插件（run 可为 async）。面板型插件与工具栏同语义：面板开着再按一次 = 关闭 */
    run(id) {
      if (!host) return   // 安全模式：宿主未交接，一律不执行
      const p = this.get(id)
      if (!p || p._disabled) return
      if (p.renderPanel && host.isPanelOpenFor && host.closePanel &&
          host.isPanelOpenFor(id)) { host.closePanel(); return }
      try { p.run && p.run(p._ctx) }
      catch (e) {
        console.error('[OpenLoom] 插件运行失败:', id, e)
        host.onPluginError && host.onPluginError(id, '运行失败: ' + (e.message || e))
        host.notify('插件出错：' + p.name)
      }
    },
  }

  // 兼容别名（2026-10-23 正式定名 OpenLoom）：外部注入脚本或还没改的第三方插件里可能仍写 MiniArc.register，
  // 让它们指向同一个对象——品牌改名的成本不该转嫁给已经写好的插件。
  window.MiniArc = window.OpenLoom

  // 主进程专用桥（executeJavaScript 调用）：固定这两个全局，主进程就不用知道插件内部结构，
  // 也不用为每个插件拼一段「取数据 → 包成 MCP 文本」的胶水代码。
  window.__olToolIndex = () => toolList()
  window.__olToolCall = (name, args) => toolCall(name, args)
})()
