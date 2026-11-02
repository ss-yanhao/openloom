// LaterOn chrome.* shim（OpenLoom 原生插件宿主）
// 运行在 library.html 的 webview preload 里：把 LaterOn 依赖的 chrome.* API
// 翻译成「与壳层的往返消息 + 壳层 localStorage」。真扩展环境下不干预。
;(function () {
  if (window.chrome && window.chrome.storage && window.chrome.storage.local) return

  const ipc = (() => { try { return require('electron').ipcRenderer } catch (_e) { return null } })()
  const CH = 'lateron-ipc'
  const RE = 'lateron-reply'
  const pending = new Map()

  function hostCall(op, args) {
    if (!ipc) return Promise.reject(new Error('LaterOn shim: no ipc channel'))
    return new Promise((resolve, reject) => {
      const id = Math.random().toString(36).slice(2)
      pending.set(id, { resolve, reject })
      ipc.sendToHost(CH, { id, op, args })
      // 壳层 10s 不回 = 宿主异常，按失败处理（LaterOn 自己会提示重试）
      setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); reject(new Error('LaterOn host timeout: ' + op)) }
      }, 10000)
    })
  }
  if (ipc) {
    ipc.on(RE, (_e, payload) => {
      const p = pending.get(payload && payload.id)
      if (!p) return
      pending.delete(payload.id)
      payload.err ? p.reject(new Error(payload.err)) : p.resolve(payload.result)
    })
  }

  // ===== chrome.storage.local（真相源在壳层 localStorage，键名与原版一致）=====
  const changeListeners = []
  function fireChanged(changes) {
    if (!changes || !Object.keys(changes).length) return
    for (const f of changeListeners) { try { f(changes, 'local') } catch (_e) {} }
  }
  const storageLocal = {
    async get(keys) {
      const all = await hostCall('storage.get', [keys])
      return all
    },
    async set(obj) {
      const changes = await hostCall('storage.set', [obj])
      fireChanged(changes)   // 本页自己的监听也要触发
    },
    async remove(keys) {
      const changes = await hostCall('storage.remove', [keys])
      fireChanged(changes)
    },
    async clear() {
      const changes = await hostCall('storage.clear', [])
      fireChanged(changes)
    },
  }
  const storageOnChanged = {
    addListener(f) { changeListeners.push(f) },
    removeListener(f) { const i = changeListeners.indexOf(f); if (i >= 0) changeListeners.splice(i, 1) },
  }

  // ===== 本地消息实现（原 background.js 里纯存储类的操作，搬进 shim 就地执行）=====
  const KEYS = {
    ITEMS: 'laterOnItems',
    PROJECTS: 'laterOnProjects',
    SETTINGS: 'laterOnSettings',
  }
  async function mutateItems({ operation, ids, patch = {} }) {
    if (!['delete', 'update'].includes(operation) || !Array.isArray(ids)) {
      throw new Error('Invalid item mutation')
    }
    const stored = await storageLocal.get([KEYS.ITEMS])
    const original = stored[KEYS.ITEMS] || []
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
    const changes = { [KEYS.ITEMS]: { oldValue: original, newValue: nextItems } }
    await storageLocal.set({ [KEYS.ITEMS]: nextItems })
    return { ok: true, affected }
  }
  async function createProject(name) {
    const stored = await storageLocal.get([KEYS.PROJECTS])
    const projects = stored[KEYS.PROJECTS] || []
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
        if (type === 'PING_SIDEPANEL') return { ok: false }   // 无侧栏常驻，library 侧按不可用处理
        if (type === 'OPEN_LIBRARY') return { ok: true }      // 已经在全屏收藏库里
        if (type === 'SAVE_ITEM') return { ok: true }         // 收藏走壳层插件，library 页不发起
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

  const tabs = {
    create(opts) { return hostCall('tabs.create', [opts || {}]) },
    getCurrent() { return hostCall('tabs.getCurrent', []) },
    update(id, props) { return hostCall('tabs.update', [id, props || {}]) },
    query(q) { return hostCall('tabs.query', [q || {}]) },
    onUpdated: { addListener() {}, removeListener() {} },
    onActivated: { addListener() {}, removeListener() {} },
    onRemoved: { addListener() {}, removeListener() {} },
  }
  const windows = {
    getCurrent() { return Promise.resolve({ id: 1 }) },
    update() { return Promise.resolve() },
    create(opts) {
      const urls = Array.isArray(opts && opts.url) ? opts.url : [opts && opts.url].filter(Boolean)
      return hostCall('windows.create', [{ urls }])
    },
  }
  const sidePanel = {
    open() { return hostCall('sidePanel.open', []) },
    setPanelBehavior() { return Promise.resolve() },
    close() { return Promise.resolve() },
  }

  const api = {
    storage: { local: storageLocal, session: storageLocal, onChanged: storageOnChanged },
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

  // 隔离世界 → 页面世界：优先直接抢占 chrome 键；原生 chrome 对象挡路时落到 __lateronChrome，
  // 由 vendored library.html 头部的引导行完成 window.chrome = window.__lateronChrome
  const { contextBridge } = (() => { try { return require('electron') } catch (_e) { return {} } })()
  if (contextBridge) {
    try { contextBridge.exposeInMainWorld('chrome', api) }
    catch (_e) { try { contextBridge.exposeInMainWorld('__lateronChrome', api) } catch (_e2) {} }
  } else {
    // 无隔离（contextIsolation=no）环境：直接赋值
    window.chrome = Object.assign(window.chrome || {}, api)
  }

  // 壳层主动推送：storage 变更（壳层插件收藏时通知已打开的收藏库页）
  if (ipc) {
    ipc.on('lateron-storage-changed', (_e, changes) => fireChanged(changes))
    ipc.on('lateron-message', (_e, message) => {
      for (const f of messageListeners) {
        try { f(message, {}, () => {}) } catch (_e) {}
      }
    })
  }
})()
