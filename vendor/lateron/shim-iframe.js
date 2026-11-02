// LaterOn chrome.* shim · iframe 版（OpenLoom 面板内嵌场景专用）
// 运行在面板 iframe 的 library.html 页面世界里（shell 同源 file://，可直连宿主）。
// 全屏标签场景走 shim-preload.js（webview preload），本文件检测不到宿主桥时自动不干预。
// 真相源 = 壳层 localStorage（file:// 同源共享，iframe 直读写即可）；跨窗口变更靠 storage 事件。
;(function () {
  // 双保险：preload shim 已就位 / 不在 iframe 里 / 宿主桥不存在 → 不接管
  if (window.__lateronChrome) return
  if (window.parent === window) return
  const bridge = (() => { try { return window.parent.__lateronHostBridge || null } catch (_e) { return null } })()
  if (!bridge) return

  // ===== chrome.storage.local：直读写本页 localStorage（与壳层同一存储区）=====
  const safeParse = (s) => { try { return s == null ? undefined : JSON.parse(s) } catch (_e) { return undefined } }
  // Chrome API 双风格兼容：传了回调就走回调（并返回 undefined），否则返回 Promise
  const dual = (p, cb) => { if (typeof cb === 'function') { p.then((r) => { try { cb(r) } catch (_e) {} }, () => {}) ; return } return p }
  const changeListeners = []
  function fireChanged(changes) {
    if (!changes || !Object.keys(changes).length) return
    for (const f of changeListeners) { try { f(changes, 'local') } catch (_e) {} }
  }
  function diffFor(obj) {
    const changes = {}
    for (const [k, v] of Object.entries(obj || {})) {
      const old = localStorage.getItem(k)
      changes[k] = { oldValue: safeParse(old), newValue: v }
      localStorage.setItem(k, JSON.stringify(v))
    }
    return changes
  }
  const storageLocal = {
    get(keys, cb) { return dual((async () => {
      const want = keys == null
        ? Object.keys(localStorage).filter(k => k.startsWith('laterOn'))
        : (Array.isArray(keys) ? keys : [keys])
      const out = {}
      for (const k of want) out[k] = safeParse(localStorage.getItem(k))
      return out
    })(), cb) },
    set(obj, cb) { return dual((async () => { fireChanged(diffFor(obj)) })(), cb) },
    remove(keys, cb) { return dual((async () => {
      const list = Array.isArray(keys) ? keys : [keys]
      const changes = {}
      for (const k of list) { changes[k] = { oldValue: safeParse(localStorage.getItem(k)), newValue: undefined }; localStorage.removeItem(k) }
      fireChanged(changes)
    })(), cb) },
    clear(cb) { return dual((async () => {
      const changes = {}
      for (const k of Object.keys(localStorage)) if (k.startsWith('laterOn')) { changes[k] = { oldValue: safeParse(localStorage.getItem(k)), newValue: undefined }; localStorage.removeItem(k) }
      fireChanged(changes)
    })(), cb) },
  }
  // 壳层 / 其他窗口写入了 laterOn 键 → 自动转 onChanged（shell 修改收藏时面板实时刷新）
  window.addEventListener('storage', (e) => {
    if (!e.key || !e.key.startsWith('laterOn')) return
    fireChanged({ [e.key]: { oldValue: safeParse(e.oldValue), newValue: safeParse(e.newValue) } })
  })

  // ===== runtime.sendMessage：纯存储类操作就地执行（同 preload shim 语义）=====
  const KEYS = { ITEMS: 'laterOnItems', PROJECTS: 'laterOnProjects' }
  async function mutateItems({ operation, ids, patch = {} }) {
    if (!['delete', 'update'].includes(operation) || !Array.isArray(ids)) throw new Error('Invalid item mutation')
    const original = safeParse(localStorage.getItem(KEYS.ITEMS)) || []
    const targets = new Set(ids)
    let affected = 0
    const nextItems = operation === 'delete'
      ? original.filter(item => { if (!targets.has(item.id)) return true; affected++; return false })
      : original.map(item => {
        if (!targets.has(item.id)) return item
        affected++
        const next = { ...patch }
        delete next.id
        if (next.status) {
          next.read = next.status === 'done'
          next.doneAt = next.status === 'done'
            ? (item.status === 'done' && Number(item.doneAt) ? item.doneAt : Date.now())
            : null
        }
        return { ...item, ...next }
      })
    await storageLocal.set({ [KEYS.ITEMS]: nextItems })
    return { ok: true, affected }
  }
  async function createProject(name) {
    const projects = safeParse(localStorage.getItem(KEYS.PROJECTS)) || []
    const project = { id: crypto.randomUUID(), name: String(name || '').trim(), createdAt: Date.now() }
    if (!project.name) throw new Error('Project name required')
    projects.push(project)
    await storageLocal.set({ [KEYS.PROJECTS]: projects })
    return { ok: true, project }
  }

  const messageListeners = []
  const runtime = {
    async sendMessage(message) {
      const type = message && message.type
      try {
        if (type === 'MUTATE_ITEMS') return await mutateItems(message)
        if (type === 'CREATE_PROJECT') return await createProject(message.name)
        if (type === 'PING_SIDEPANEL') return { ok: true, ready: true, id: 1 }   // 面板本身就在，握手直接成立
        if (type === 'EXTRACT_METADATA') {
          // 抓「正在看的标签」元数据：宿主桥转到壳层 webview（对齐上游 background 角色）
          return await bridge.extractMetadata(message.tabId)
        }
        if (type === 'QUICK_SAVE_TAB') return await bridge.quickSave(message.source)
        if (type === 'OPEN_LIBRARY') { bridge.openLibrary && bridge.openLibrary(); return { ok: true } }
        if (type === 'SAVE_ITEM') return { ok: false, error: 'panel 内不发起收藏，走顶部动作栏' }
        return { ok: false, error: 'unsupported in OpenLoom: ' + type }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
    getURL(path) { return new URL(path, location.href).href },
    get lastError() { return null },
    onMessage: {
      addListener(f) { messageListeners.push(f) },
      removeListener(f) { const i = messageListeners.indexOf(f); if (i >= 0) messageListeners.splice(i, 1) },
    },
    onInstalled: { addListener() {}, removeListener() {} },
    onStartup: { addListener() {}, removeListener() {} },
  }

  // ===== tabs / windows / sidePanel：跨 window 直调壳层宿主桥 =====
  // tabs.onActivated / onUpdated：壳层切标签时桥会向本 iframe 派发 miniarc-tab-changed
  const tabActivatedListeners = []
  const tabUpdatedListeners = []
  window.addEventListener('miniarc-tab-changed', () => {
    for (const f of tabActivatedListeners) { try { f() } catch (_e) {} }
    for (const f of tabUpdatedListeners) { try { f(0, { status: 'complete' }, {}) } catch (_e) {} }
  })
  const tabs = {
    create(opts) { const o = opts || {}; return Promise.resolve(bridge.openTab(o.url) != null ? { id: 0, url: o.url } : null) },
    getCurrent() { return Promise.resolve(null) },   // 面板无「当前标签」
    update(id, props) { if (props && props.url) bridge.navigateTab(id, props.url); return Promise.resolve({ id }) },
    query(args) {
      // sidepanel 用 query({active:true, currentWindow:true}) 拿「正在看的标签」
      let list = (bridge.getTabs() || []).map((t) => ({ id: t.id, url: t.url, title: t.title, active: !!t.active, windowId: 1 }))
      if (args && args.active) list = list.filter((t) => t.active)
      return Promise.resolve(list)
    },
    onUpdated: { addListener(f) { tabUpdatedListeners.push(f) }, removeListener(f) { const i = tabUpdatedListeners.indexOf(f); if (i >= 0) tabUpdatedListeners.splice(i, 1) } },
    onActivated: { addListener(f) { tabActivatedListeners.push(f) }, removeListener(f) { const i = tabActivatedListeners.indexOf(f); if (i >= 0) tabActivatedListeners.splice(i, 1) } },
    onRemoved: { addListener() {}, removeListener() {} },
  }
  const windows = {
    getCurrent() { return Promise.resolve({ id: 1 }) },
    update() { return Promise.resolve() },
    create(opts) {
      const urls = Array.isArray(opts && opts.url) ? opts.url : [opts && opts.url].filter(Boolean)
      bridge.openTabs(urls)
      return Promise.resolve({ id: 1 })
    },
  }
  const sidePanel = {
    open() { bridge.openPanel(); return Promise.resolve() },
    setPanelBehavior() { return Promise.resolve() },
    close() { bridge.closePanel && bridge.closePanel(); return Promise.resolve() },
  }

  const api = {
    storage: { local: storageLocal, session: storageLocal, onChanged: { addListener(f) { changeListeners.push(f) }, removeListener(f) { const i = changeListeners.indexOf(f); if (i >= 0) changeListeners.splice(i, 1) } } },
    runtime,
    tabs,
    windows,
    sidePanel,
    contextMenus: { create() {}, removeAll() {}, onClicked: { addListener() {} } },
    commands: { onCommand: { addListener() {} }, getAll: async () => [] },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    omnibox: { setDefaultSuggestion() {}, onInputStarted: { addListener() {} }, onInputChanged: { addListener() {} }, onInputEntered: { addListener() {} } },
    scripting: { executeScript: async () => [] },
  }

  // 落到 __lateronChrome，由 library.html 头部引导行接管 window.chrome
  window.__lateronChrome = api
})()
