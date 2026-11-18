// preload.js —— 安全桥：外壳只能拿到这里显式暴露的能力
const { contextBridge, ipcRenderer } = require('electron')
const path = require('path')

// <browser-action-list>：扩展图标条（Web Component），由 electron-chrome-extensions 提供。
// 主窗口 sandbox 关闭才能 require 外部模块；若模块解析失败，退回项目内 node_modules 绝对路径。
try {
  require('electron-chrome-extensions/browser-action').injectBrowserAction()
} catch (e) {
  try {
    require(path.join(__dirname, 'node_modules/electron-chrome-extensions/dist/cjs/browser-action.js')).injectBrowserAction()
  } catch (e2) {
    console.warn('[preload] browser-action 注入失败:', e.message, '|', e2.message)
  }
}

contextBridge.exposeInMainWorld('shellBridge', {
  onPaletteToggle: (cb) => ipcRenderer.on('palette-toggle', () => cb()),
  openLittle: (url) => ipcRenderer.invoke('open-little', url),
  onOpenUrl: (cb) => ipcRenderer.on('open-url-in-new-tab', (_e, url) => cb(url)),
  // Little Arc 关闭留痕（侧边栏「小窗看过」）
  onLittleClosed: (cb) => ipcRenderer.on('little-closed', (_e, info) => cb(info)),
  // ===== 扩展系统桥（chrome.tabs.create / update / remove）=====
  onExtCreateTab: (cb) => ipcRenderer.on('ext-create-tab', (_e, url) => cb(url)),
  replyExtCreateTab: (wcId) => ipcRenderer.send('ext-create-tab-created', wcId),
  onExtSelectTab: (cb) => ipcRenderer.on('ext-select-tab', (_e, id) => cb(id)),
  onExtCloseTab: (cb) => ipcRenderer.on('ext-close-tab', (_e, id) => cb(id)),
  notifyActiveTab: (wcId) => ipcRenderer.send('tab-activated', wcId),
  // 插件宿主 API（截图用）：opts.saveDir 可指定保存目录（插件菜单里选的那个）
  captureWebview: (wcId, opts) => ipcRenderer.invoke('capture-webview', wcId, opts || {}),
  // 选目录（插件菜单「保存位置…」/ 任何要落盘位置的设置）
  pickDir: (opts) => ipcRenderer.invoke('dialog:pick-dir', opts || {}),
  // 页面摘要（给 AI 的上下文）：结构化正文，替代整页源码
  tabDigest: (wcId, maxChars) => ipcRenderer.invoke('tab-digest', wcId, maxChars),
  // 真实受信输入注入（主进程 sendInputEvent）：插件自动化三方页面（Gemini 上传等）用
  sendWCInput: (wcId, events) => ipcRenderer.invoke('wc-input', wcId, events),
  // 真实受信点击（主进程 CDP Input 域）：屏外 / visibility:hidden 的 webview 也能收到，
  // sendInputEvent 在那种状态下路由全丢。AI 工作台的引擎室靠这条常驻屏外。
  cdpClick: (wcId, x, y) => ipcRenderer.invoke('wc-cdp-click', wcId, x, y),
  // 真实受信按键（CDP Input 域）：发送键找不到时的兜底 —— 编辑器回车就发，这条路不依赖
  // 按钮存在、不依赖按钮位置、不依赖本地化文案（2026-11-18）
  cdpKey: (wcId, key) => ipcRenderer.invoke('wc-cdp-key', wcId, key || 'Enter'),
  // 关掉某 webContents 的后台节流（2026-11-11）：引擎室永久屏外，不关节流时渲染管线停摆，
  // 发出去的消息正文永远不落地。运行期生效，不用重建 webview、不用抢窗口焦点。
  unthrottle: (wcId) => ipcRenderer.invoke('wc-unthrottle', wcId),
  // 网络层只读旁听（2026-11-18）：用 CDP Network 域看「这次提交发出去了没有 / 回答结束没有」，
  // 拿回的是站点自己的 SSE 原文。只读、不拦截、不改写、不重放私有接口。
  // 传 match 是端点**路径特征**的正则源码（如 'StreamGenerate|/generate'），不是整条 URL。
  netWatch: (wcId, opts) => ipcRenderer.invoke('wc-net-watch', wcId, opts || {}),
  netUnwatch: (wcId) => ipcRenderer.invoke('wc-net-unwatch', wcId),
  netState: (wcId) => ipcRenderer.invoke('wc-net-state', wcId),
  // 事后取一次响应体（2026-11-18）：数据静默之后，那条请求的正文可能还在 CDP 缓冲里。
  netBody: (wcId, requestId) => ipcRenderer.invoke('wc-net-body', wcId, requestId),
  // 订阅旁听事件：返回取消订阅函数（契约 v1.1 资源托管，插件停用时要能摘干净）
  onNetEvent: (cb) => {
    const h = (_e, p) => cb(p)
    ipcRenderer.on('wc-net:event', h)
    return () => ipcRenderer.removeListener('wc-net:event', h)
  },
  // ===== 原生驾驶舱 · 转接通道（dsh / 网关流式）=====
  focusWindow: () => ipcRenderer.invoke('win-focus'),
  // 红绿灯显隐（macOS）：侧边栏收起时连窗口按钮一起收（2026-10-22）
  setWindowButtons: (visible) => ipcRenderer.invoke('win-buttons', !!visible),
  // 真实光标在视口里的坐标（2026-10-23）：拖拽条/抓取角是 app-region:drag，
  // 那块不派发鼠标事件，侧边栏收回判定只能靠这条通道读实际位置
  cursorPos: () => ipcRenderer.invoke('win-cursor'),
  dshAsk: (prompt) => ipcRenderer.invoke('dsh-ask', prompt),
  // headless 问答的可选模型（从本机 dsh profile 读，不联网）：设置页「默认模型」用它
  dshModels: () => ipcRenderer.invoke('dsh-models'),
  // ===== 本机配置（2026-10-27）：仓库里不存个人路径/端点/密钥 =====
  // getConfig 永远不返回 apiKey（只有 hasKey），密钥不出主进程
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch || {}),
  pickDshBin: () => ipcRenderer.invoke('config:pick-dsh'),
  testGateway: () => ipcRenderer.invoke('config:test-gw'),
  // ===== DeepSeek Harness 启动器（dsh-launcher 插件用）=====
  dshStatus: () => ipcRenderer.invoke('dsh-status'),
  dshSpawn: (profile) => ipcRenderer.invoke('dsh-spawn', profile),
  dshKill: () => ipcRenderer.invoke('dsh-kill'),
  dshBoard: () => ipcRenderer.invoke('dsh-board'),
  // 订阅类回调一律返回「取消订阅」函数：插件停用时要能摘掉监听（契约 v1.1 资源托管）
  onDshNotify: (cb) => {
    const h = (_e, n) => cb(n)
    ipcRenderer.on('dsh-notify', h)
    return () => ipcRenderer.removeListener('dsh-notify', h)
  },
  gwChat: (payload) => ipcRenderer.invoke('gw-chat', payload),
  // ===== 系统通知（2026-10-26）：窗口不在前台时补一发 macOS 通知 =====
  // 只传纯文本 + 一个 id；点击回跳由主进程聚焦窗口后广播 native-notify-click
  notifyNative: (o) => ipcRenderer.invoke('notify:native', o || {}),
  onNativeNotifyClick: (cb) => {
    const h = (_e, id) => cb(id)
    ipcRenderer.on('native-notify-click', h)
    return () => ipcRenderer.removeListener('native-notify-click', h)
  },
  onGwChunk: (cb) => {
    const h = (_e, delta) => cb(delta)
    ipcRenderer.on('gw-chat:chunk', h)
    return () => ipcRenderer.removeListener('gw-chat:chunk', h)
  },
  onGwDone: (cb) => {
    const h = (_e, info) => cb(info)
    ipcRenderer.on('gw-chat:done', h)
    return () => ipcRenderer.removeListener('gw-chat:done', h)
  },
  // ===== 网页右键菜单（2026-10-27）=====
  // 主进程只转发上下文，菜单由壳层画（可配置、可跟主题）；
  // 动作回调走 webCtxAction：编辑/剪贴板/下载/审查元素这些副作用必须留在主进程
  onWebCtxMenu: (cb) => {
    const h = (_e, info) => cb(info)
    ipcRenderer.on('web-ctx-menu', h)
    return () => ipcRenderer.removeListener('web-ctx-menu', h)
  },
  webCtxAction: (payload) => ipcRenderer.invoke('web-ctx-action', payload || {}),
  // ===== 下载管理（2026-10-27）=====
  // 主进程只管记状态 + 执行动作，列表与进度 UI 全在壳层（可主题化、可参与布局）
  dlList: () => ipcRenderer.invoke('dl:list'),
  dlAction: (id, action) => ipcRenderer.invoke('dl:action', { id, action }),
  onDownload: (cb) => {
    const h = (_e, ev) => cb(ev)
    ipcRenderer.on('dl-event', h)
    return () => ipcRenderer.removeListener('dl-event', h)
  },
  // ===== 站点图标（2026-10-28）=====
  // 书签自带的 favicon 是 16×16，网格按 40px 显示必然糊。主进程按站点去要真实大图，
  // 结果落盘缓存；外壳只读这张表。
  iconAll: () => ipcRenderer.invoke('icon:all'),
  iconGrab: (urls, force) => ipcRenderer.invoke('icon:grab', { urls, force: !!force }),
  // ===== 打印 / 开发者工具（<webview> 标签上没有这两个方法）=====
  wcPrint: (wcId) => ipcRenderer.invoke('wc-print', wcId),
  wcDevtools: (wcId) => ipcRenderer.invoke('wc-devtools', wcId),
  // 主进程转发来的快捷键（网页里按的 ⌘F / ⌘+ / ⌘1… 外壳收不到，只能由 guest 转发）
  onShortcut: (cb) => {
    const h = (_e, comb) => cb(comb)
    ipcRenderer.on('ol-shortcut', h)
    return () => ipcRenderer.removeListener('ol-shortcut', h)
  },
  // 页内查找的命中数（<webview> 自己的 found-in-page 事件在本机不触发，见 main.js）
  findStart: (payload) => ipcRenderer.invoke('find:start', payload || {}),
  findStop: (payload) => ipcRenderer.invoke('find:stop', payload || {}),
  onFindKey: (cb) => {
    const h = (_e, k) => cb(k)
    ipcRenderer.on('find-key', h)
    return () => ipcRenderer.removeListener('find-key', h)
  },
  onFindResult: (cb) => {
    const h = (_e, info) => cb(info)
    ipcRenderer.on('find-result', h)
    return () => ipcRenderer.removeListener('find-result', h)
  },
  // ===== 租户扩展管理（设置页「内置插件」用）=====
  getExtPrefs: () => ipcRenderer.invoke('ext-prefs:get'),
  applyExtPrefs: (disabledNames) => ipcRenderer.invoke('ext-prefs:apply', { disabled: disabledNames }),
  // ===== Chrome 资料同步（设置 · 软件设置 → 引导卡）=====
  chromeProbe: () => ipcRenderer.invoke('chrome-probe'),
  chromeImport: (opts) => ipcRenderer.invoke('chrome-import', opts),
  // ===== 插件管理（设置 · 插件 / 插件商店地基）=====
  // force=true 跳过主进程清单缓存（装完/卸载后要立刻看到变化时用）
  pluginsList: (opts) => ipcRenderer.invoke('plugins:list', opts || {}),
  pluginsInstall: (zip) => ipcRenderer.invoke('plugins:install', { zip }),
  pluginsUninstall: (id) => ipcRenderer.invoke('plugins:uninstall', id),
  pluginsFolder: () => ipcRenderer.invoke('plugins:folder'),
  pluginsPickZip: () => ipcRenderer.invoke('plugins:pick'),
  // 读插件源码：热载入用（new Function 重跑），只放行内置 plugins/*.js 与用户插件目录
  pluginsRead: (p) => ipcRenderer.invoke('plugins:read', p || {}),
  // 设置页里「打开系统位置 / 系统设置页」（下载目录、完全磁盘访问权限等）
  openSystem: (kind) => ipcRenderer.invoke('shell:open', kind),
  // 清除浏览数据（Chrome 设置 → 隐私和安全）
  clearData: (opts) => ipcRenderer.invoke('clear-data', opts),
  // ===== 进程自述（2026-10-28）=====
  // 当前运行的 .app 路径 / userData 目录。TCC 授权要按这个路径去加。
  appInfo: () => ipcRenderer.invoke('app:info'),
  // ===== 密码库（2026-10-28）=====
  // 这一组全是转发：规则（该不该验指纹、能不能返回明文）都在主进程，
  // 外壳拿不到「绕过验指纹就能读」的入口。
  vaultStatus: () => ipcRenderer.invoke('vault:status'),
  vaultList: () => ipcRenderer.invoke('vault:list'),
  vaultMatch: (host) => ipcRenderer.invoke('vault:match', { host }),
  // 填充：明文由主进程直接发给 guest，壳层拿不到密码本身
  vaultFill: (id, wcId) => ipcRenderer.invoke('vault:fill', { id, wcId }),
  vaultReveal: (id) => ipcRenderer.invoke('vault:reveal', { id }),
  vaultSave: (item) => ipcRenderer.invoke('vault:save', item || {}),
  vaultRemove: (id) => ipcRenderer.invoke('vault:remove', { id }),
  vaultLock: () => ipcRenderer.invoke('vault:lock'),
  vaultImportChrome: () => ipcRenderer.invoke('vault:import-chrome'),
  vaultImportCsv: (text) => ipcRenderer.invoke('vault:import-csv', text),
})
