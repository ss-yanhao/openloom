// ===== LaterOn：项目制稍后读（原生插件，复用上游 UI 与操作逻辑）=====
// 上游：https://github.com/gaoyiiiii/LaterOn（MIT）
// 架构：vendor/lateron/ 放原版 library.html 及其依赖，原样跑在壳层标签里；
//       guest 侧由 shim-preload.js 把 chrome.* 翻译成宿主消息（见 vendor/lateron/shim-preload.js），
//       真相源 = 壳层 localStorage，键名与原版完全一致（laterOnItems / laterOnProjects / …）。
;(function () {
  const LIB_PAGE = 'vendor/lateron/library.html'
  const SHIM = 'vendor/lateron/shim-preload.js'
  const K_ITEMS = 'laterOnItems'
  const K_PROJECTS = 'laterOnProjects'
  const K_SETTINGS = 'laterOnSettings'

  let ctx = null
  const libBase = () => location.href.replace(/index\.html.*$/, '')
  const libUrl = () => libBase() + LIB_PAGE
  const preloadUrl = () => new URL(SHIM, location.href).href
  const isLibWv = (wv) => { try { return (wv.getAttribute('src') || '').includes('vendor/lateron/library.html') } catch (_e) { return false } }
  // LaterOn 自有页面（library/settings）作为标签打开时必须带 preload shim，否则 chrome.* 缺失白屏
  const isLibPage = (u) => typeof u === 'string' && u.includes('vendor/lateron/')
  function openLateronPage(url) {
    return ctx.openTab(url, { preload: preloadUrl(), webpreferences: 'contextIsolation=no,sandbox=no' })
  }

  const readItems = () => { try { return JSON.parse(localStorage.getItem(K_ITEMS)) || [] } catch (_e) { return [] } }
  const readProjects = () => { try { return JSON.parse(localStorage.getItem(K_PROJECTS)) || [] } catch (_e) { return [] } }
  function writeKeys(obj) {
    const changes = {}
    for (const [k, v] of Object.entries(obj)) {
      const old = localStorage.getItem(k)
      changes[k] = { oldValue: old == null ? undefined : JSON.parse(old), newValue: v }
      localStorage.setItem(k, JSON.stringify(v))
    }
    // 推给所有已打开的收藏库页（shim 转成 chrome.storage.onChanged）
    for (const wv of document.querySelectorAll('webview')) {
      if (isLibWv(wv)) ctx.sendToWebview(wv, 'lateron-storage-changed', changes)
    }
    return changes
  }

  // —— 保存管线（对齐原版 saveItem：URL 归一化去重 + 缺失元数据回填）——
  function normalizeUrl(u) { try { return window.LaterOnUrl ? LaterOnUrl.normalize(u) : u } catch (_e) { return u } }
  function safeHostname(u) { try { return new URL(u).hostname.replace(/^www\./, '') } catch (_e) { return '' } }

  async function extractMeta(wv) {
    const js = `(function(){ const m=(sel)=>{const el=document.querySelector(sel);return el?el.content:''};
      const fav=(document.querySelector('link[rel~="icon"]')||document.querySelector('link[rel="shortcut icon"]')||{}).href||'';
      return { title: document.title||'', description: m('meta[property="og:description"]')||m('meta[name="description"]'),
               image: m('meta[property="og:image"]')||m('meta[name="twitter:image"]'), favicon: fav } })()`
    try { return await wv.executeJavaScript(js, false) } catch (_e) { return {} }
  }

  async function saveItem(raw) {
    const items = readItems()
    const normalized = normalizeUrl(raw.url)
    const index = items.findIndex(entry => normalizeUrl(entry.url) === normalized)
    if (index >= 0) {
      // 已收藏：不新建不挪序，只回填缺失的元数据（对齐 mergeDuplicateMetadata 的保守语义）
      const existing = items[index]
      let refreshed = false
      for (const k of ['title', 'description', 'image', 'favicon', 'source']) {
        if (!existing[k] && raw[k]) { existing[k] = raw[k]; refreshed = true }
      }
      if (refreshed) writeKeys({ [K_ITEMS]: items })
      return { duplicated: true, refreshed, item: existing }
    }
    const item = {
      id: crypto.randomUUID(),
      title: raw.title || raw.url,
      description: raw.description || '暂无摘要',
      image: raw.image || '',
      favicon: raw.favicon || '',
      source: raw.source || safeHostname(raw.url),
      projectId: null,
      url: raw.url,
      savedAt: Date.now(),
      status: 'unread',
    }
    items.unshift(item)
    writeKeys({ [K_ITEMS]: items })
    return { duplicated: false, item }
  }

  async function saveCurrentPage() {
    if (!ctx) return
    const url = ctx.getActiveURL()
    if (!/^https?:\/\//.test(url)) { ctx.notify('这类页面不能收藏（仅 http/https）'); return }
    const wv = ctx.getActiveWebview()
    const tab = (ctx.getTabs() || []).find(t => t.url === url)
    const meta = wv ? await extractMeta(wv) : {}
    const result = await saveItem({
      url,
      title: meta.title || (tab && tab.title) || '',
      description: meta.description || '',
      image: meta.image || '',
      favicon: meta.favicon || (tab && tab.favicon) || '',
    })
    ctx.notify(result.duplicated
      ? (result.refreshed ? '已在收藏中 · 顺手补了点信息' : '已在收藏中 · LaterOn')
      : '已收藏 · LaterOn')
    if (typeof ctx.storage !== 'undefined') ctx.storage.set('lastSavedAt', Date.now())
  }

  // —— 面板侧边栏语义（对齐上游 background 承担的两条消息）——
  // EXTRACT_METADATA {tabId}：抓指定标签的元数据（面板「当前页面」卡的第二段回填）
  async function extractTabMeta(tabId) {
    const wv = ctx.getWebviewByTabId && ctx.getWebviewByTabId(tabId)
    if (!wv) return {}
    const m = await extractMeta(wv)
    return { title: m.title, description: m.description, image: m.image, favicon: m.favicon, source: m.title ? undefined : safeHostname(wv.getAttribute('src') || '') }
  }

  // —— 打开收藏库：已有 Library 标签就跳过去，没有才新建（带 preload shim）——
  function openLibrary() {
    const existing = (ctx.getTabs() || []).find(t => (t.url || '').includes('vendor/lateron/library.html'))
    if (existing) { ctx.activateTab(existing.id); return existing.id }
    // contextIsolation=no：shim 必须落在页面世界，window.chrome 才能被 library.js 读到（仅本地可信页）
    return ctx.openTab(libUrl(), { preload: preloadUrl(), webpreferences: 'contextIsolation=no,sandbox=no' })
  }

  // —— shim 宿主通道：guest 的 chrome.* 调用落地 ——
  async function handleHostCall(wv, payload) {
    const { id, op, args } = payload || {}
    const reply = (result, err) => ctx.sendToWebview(wv, 'lateron-reply', { id, result, err: err ? String(err.message || err) : undefined })
    try {
      let result
      switch (op) {
        case 'storage.get': {
          const keys = args[0]
          const keysAll = [K_ITEMS, K_PROJECTS, 'laterOnActiveProject', K_SETTINGS, 'laterOnCurrentItem', 'laterOnFilter', 'laterOnFilterChosen', 'laterOnOrder', 'laterOnCovers']
          const want = (keys == null) ? keysAll : (Array.isArray(keys) ? keys : [keys])
          result = {}
          for (const k of want) {
            const raw = localStorage.getItem(k)
            result[k] = raw == null ? undefined : JSON.parse(raw)
          }
          break
        }
        case 'storage.set': {
          const changes = {}
          for (const [k, v] of Object.entries(args[0] || {})) {
            const old = localStorage.getItem(k)
            changes[k] = { oldValue: old == null ? undefined : JSON.parse(old), newValue: v }
            localStorage.setItem(k, JSON.stringify(v))
          }
          // 其他收藏库页同步（本页由 shim 自己 fire）
          for (const other of document.querySelectorAll('webview')) {
            if (isLibWv(other) && other !== wv) ctx.sendToWebview(other, 'lateron-storage-changed', changes)
          }
          result = changes
          break
        }
        case 'storage.remove': {
          const keys = Array.isArray(args[0]) ? args[0] : [args[0]]
          const changes = {}
          for (const k of keys) { changes[k] = { oldValue: undefined, newValue: undefined }; localStorage.removeItem(k) }
          result = changes
          break
        }
        case 'storage.clear': {
          for (const k of Object.keys(localStorage)) if (k.startsWith('laterOn')) localStorage.removeItem(k)
          result = {}
          break
        }
        case 'tabs.create': {
          const o = args[0] || {}
          // chrome:// 内部页（如快捷键管理）OpenLoom 没有对应界面，明说而不是白屏
          if (/^chrome:\/\//.test(o.url || '')) {
            ctx.notify('OpenLoom 暂不支持浏览器内部页（' + o.url + '）')
            result = { id: 0, url: o.url }
            break
          }
          const tid = isLibPage(o.url) ? openLateronPage(o.url) : ctx.openTab(o.url)
          result = { id: tid, url: o.url }
          break
        }
        case 'tabs.getCurrent': {
          const tid = ctx.getTabIdByWebview(wv)
          result = tid ? { id: tid } : null
          break
        }
        case 'tabs.update': {
          const [tid, props] = args
          if (props && props.url) ctx.navigateTab(tid, props.url)
          result = { id: tid }
          break
        }
        case 'tabs.query': {
          const list = ctx.getTabs() || []
          const active = ctx.getTabIdByWebview(wv)
          result = list.map(t => ({ id: t.id, url: t.url, title: t.title, active: t.id === active }))
          break
        }
        case 'windows.create': {
          const urls = (args[0] && args[0].urls) || []
          for (const u of urls) { if (isLibPage(u)) openLateronPage(u); else ctx.openTab(u) }
          result = { id: 1 }
          break
        }
        case 'sidePanel.open': {
          // 必须走幂等的 mountPanel（不能 OpenLoom.run——run 现在带 toggle 语义，面板开着会被反手关掉）
          ctx.mountPanel()
          result = { ok: true }
          break
        }
        default:
          throw new Error('unsupported op: ' + op)
      }
      reply(result)
    } catch (e) {
      reply(undefined, e)
    }
  }

  // ===== 插件面板：内嵌原版 sidepanel.html（原版侧边栏本体的逻辑，非 library 塞入）=====
  // 面板 manifest.persistentPanel=true → 宿主只渲染一次，开合仅显隐，iframe 不重载
  // 用 iframe 不用 webview：Electron 44 面板容器（fixed+transform+flex）里 guest view 视口
  // 恒为退化值 150px 且 resize 通道死（像素/抖动/去 transform 均无效）；iframe + 同源 shim 无此坑
  function renderPanel(body) {
    body.style.cssText += ';padding:0;overflow:hidden'
    // 原版侧边栏 UI 本体：当前页面卡（收藏）/ 搜索 / 筛选 / 项目 chips / 卡片流，原样跑在 iframe 里
    const f = document.createElement('iframe')
    f.src = location.href.replace(/index\.html.*$/, '') + 'vendor/lateron/sidepanel.html'
    f.style.cssText = 'flex:1;min-width:0;width:100%;height:100%;border:none;display:block;background:#fff'
    body.appendChild(f)
  }
  function escapeHtml(s) { return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) }
  function closePluginPanelSafe() { try { if (typeof closePluginPanel === 'function') closePluginPanel() } catch (_e) {} }

  OpenLoom.register({
    id: 'lateron',
    name: 'LaterOn',
    description: '项目制稍后读 · 收藏当前页 · 全屏收藏库（复用上游 UI）',
    img: 'vendor/lateron/icon128.png',   // 用上游原生图标（此前借用 bookmark 线性图标，与产品身份不符）
    glyph: 'LO',
    color: 'linear-gradient(135deg, #ff9f0a, #ff375f)',
    slots: ['grid', 'palette', 'sidebar-panel', 'toolbar'],
    persistentPanel: true,   // 面板内嵌原版 UI webview：跨开合保持状态，宿主只渲染一次
    activate(h) {
      ctx = h
      h.on('webview-ipc', (wv, e) => {
        if (e.channel !== 'lateron-ipc') return
        handleHostCall(wv, e.args && e.args[0])
      })
      // 切标签 → 通知面板 iframe（sidepanel 的「当前页面」卡跟着刷新，对齐原版 tabs.onActivated）
      h.on('tab-activated', () => {
        const b = window.__lateronHostBridge
        if (b && b.notifyTabChanged) b.notifyTabChanged()
      })
      // 面板 iframe 直接写 localStorage（同源共享）→ 壳层收 storage 事件 →
      // 推给全屏 library 标签的 webview（它们仍走 preload shim 的 ipc 通道）
      const onStorage = (e) => {
        if (!e.key || !e.key.startsWith('laterOn')) return
        const parse = (s) => { try { return s == null ? undefined : JSON.parse(s) } catch (_e2) { return undefined } }
        const changes = { [e.key]: { oldValue: parse(e.oldValue), newValue: parse(e.newValue) } }
        for (const wv of document.querySelectorAll('webview')) {
          if (isLibWv(wv)) ctx.sendToWebview(wv, 'lateron-storage-changed', changes)
        }
      }
      window.addEventListener('storage', onStorage)
      h.onDispose(() => window.removeEventListener('storage', onStorage))
    },

    // 停用：面板 iframe 由外壳按插件 id 摘掉（onPluginStateChange），storage 监听已登记 onDispose。
    // 这里不动模块级 ctx —— 停用期间宿主桥的零散调用宁可走空实现，也不要抛 null 引用
    deactivate() {},
    openLibraryTab() { openLibrary() },   // 宿主桥用：面板 shim 的 OPEN_LIBRARY / OPEN_LIBRARY 语义
    openLateronPage,
    extractTabMeta,                       // 宿主桥用：面板 shim 的 EXTRACT_METADATA
    quickSave: saveCurrentPage,           // 宿主桥用：面板 shim 的 QUICK_SAVE_TAB（收藏当前页同链路）
    run() {
      // grid 点击 = 开面板（保存/打开入口）；收藏库本体走面板按钮或全屏标签
      ctx.mountPanel()
    },
    renderPanel,
  })
})()
