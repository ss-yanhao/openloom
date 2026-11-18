// main.js —— Electron 主进程：开窗口 + 全局按键转发 + Chrome 扩展系统
// 核心认知：Electron 内置 Chromium，「网页渲染核心」天然沿用 Chrome，
// 我们只负责用 HTML/CSS/JS 画浏览器外壳（这就是 Arc 的路线）。
// 扩展系统：electron-chrome-extensions（万物皆插件的通道，见 DESIGN.md）

const { app, BrowserWindow, ipcMain, session, webContents, shell, dialog, screen, Notification, clipboard, nativeImage, safeStorage, systemPreferences } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const http = require('http')
const zlib = require('zlib')
const { spawn, execFileSync } = require('child_process')
const { ElectronChromeExtensions } = require('electron-chrome-extensions')
const { Vault, normHost } = require('./tools/vault')
const dshHeadless = require('./tools/dsh-headless')

let win = null
let extensions = null
let extCreateTabResolver = null   // chrome.tabs.create 的应答回调
let activeWcId = 0                // 最近激活的 webContents id（tab-activated 回报，Ctrl API 用）
const selStorm = { n: 0, t: 0 }   // 扩展 selectTab 的熔断计数（见当处注释）
// 查找条当前作用的 guest。**必须是模块级**：写它的地方在 whenReady 里（IPC），
// 读它的地方却在 web-contents-created 里（模块级）—— 放 whenReady 里就是 ReferenceError。
let findBarWcId = 0
// ===== 本机配置（2026-10-27 重构）=====
// 铁律：仓库里只放「通用默认」；本机的程序路径 / 端点 / 密钥一律落 userData。
// 起因很具体：旧版把 DeepSeek Harness 的可执行文件写死成作者本机路径、把网关地址写死成
// 作者自己的域名。一旦公开，别人拿到的是「跑不起来 + 打我的付费网关」，作者本人也等于
// 把家用路径写进了仓库。现在这里一个个人值都没有。
const CONFIG_DEFAULT = {
  dshBin: '',                        // 留空 = 自动探测（推荐）
  dshPort: '3080',
  dshModel: '',                      // headless 问答用的模型，格式 "provider/model"；留空 = 自动挑一条能用的
  apiBase: '',                       // 例：https://your-gateway.example.com/v1
  apiKey: '',                        // 只写不读：config:get 永远不返回它
  apiModel: 'gemini-3.1-flash-lite',
}
let configCache = null
const configPath = () => path.join(app.getPath('userData'), 'openloom.config.json')
function readConfig() {
  if (configCache) return configCache
  let v = {}
  try { v = JSON.parse(fs.readFileSync(configPath(), 'utf8')) } catch (_e) { /* 首次运行没有这个文件 */ }
  // 迁移：旧版把网关 key 存在 mini-arc-keys.json 的 freellm 字段
  if (!v.apiKey) {
    try {
      const old = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'mini-arc-keys.json'), 'utf8'))
      if (old && old.freellm) v.apiKey = String(old.freellm)
    } catch (_e) { /* 没有旧文件就算了 */ }
  }
  configCache = { ...CONFIG_DEFAULT, ...v }
  return configCache
}
function writeConfig(patch) {
  const next = { ...readConfig(), ...(patch || {}) }
  configCache = next
  try { fs.writeFileSync(configPath(), JSON.stringify(next, null, 2), { mode: 0o600 }) }
  catch (err) { console.error('[config] 写入失败:', err.message) }
  return next
}
// DeepSeek Harness 探测链：显式配置 → 环境变量 → PATH → 常见安装位置。
// 顺序有意义：显式配置优先（有人装在非标准位置），最后才扫常见路径（首次启动零配置）。
function dshBinPath() {
  const c = readConfig()
  const home = process.env.HOME || ''
  const cands = [
    c.dshBin,
    process.env.OPENLOOM_DSH_BIN,
    '/opt/homebrew/bin/dsh',
    '/usr/local/bin/dsh',
    path.join(home, '.local/bin/dsh'),
    path.join(home, '.local/dsh-runtime/bin/dsh'),
  ]
  for (const p of cands) {
    if (!p) continue
    try { fs.accessSync(p, fs.constants.X_OK); return p } catch (_e) { /* 继续找下一个 */ }
  }
  try {
    const out = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()
    if (out) return out
  } catch (_e) { /* 没装就是没装 */ }
  return ''
}
const dshPort = () => String(readConfig().dshPort || '3080')
// pgrep/pkill 的匹配串跟着实际二进制走：写死 'bin/dsh web' 在 Homebrew 安装下永远匹配不到
const dshProcPattern = () => (dshBinPath() || 'dsh') + ' web'
// 网关地址：允许直接填到 /chat/completions，也允许只填到 /v1
function gwEndpoint(base) {
  const b = String(base || '').replace(/\/+$/, '')
  return /\/chat\/completions$/.test(b) ? b : b + '/chat/completions'
}

// 截图公共实现。三个坑都在这处理：
// ① 窗口被遮挡/失焦时 capturePage 会一直等新帧 → stayHidden+stayAwake + 总超时；
// ② 帧未就绪时 Electron 44 会瞬时抛 UnknownVizError → invalidate + 重试；
// ③ 渲染器节流会导致永远等不到帧 → 关掉目标 contents 的后台节流。
async function captureWC(wc) {
  try { wc.setBackgroundThrottling(false) } catch (_e) { /* 类型不符时忽略 */ }
  let lastErr = null
  for (let i = 0; i < 3; i++) {
    try { wc.invalidate() } catch (_e) { /* 忽略 */ }
    try {
      const img = await wc.capturePage(undefined, { stayHidden: true, stayAwake: true })
      if (img && !img.isEmpty()) return img
      lastErr = new Error('截到空图')
    } catch (err) { lastErr = err }
    await new Promise((r) => setTimeout(r, 400))
  }
  throw lastErr || new Error('截图失败')
}

// 真实受信输入注入：sendInputEvent 发出的事件 isTrusted=true，是绕开
// Google 系页面 isTrusted 校验的唯一途径（插件侧合成事件全被拦，2026-10-19 实测）。
// events: [{type:'mouseDown'|'mouseUp'|'mouseMove'|'keyDown'|'keyUp'|'char', x,y,button,clickCount,keyCode}]
ipcMain.handle('wc-input', (_e, wcId, events) => {
  const wc = webContents.fromId(Number(wcId))
  if (!wc || wc.isDestroyed()) throw new Error('webview 不存在')
  for (const ev of Array.isArray(events) ? events : [events]) {
    const { type } = ev
    if (type === 'mouseDown' || type === 'mouseUp' || type === 'mouseMove') {
      wc.sendInputEvent({ type, x: Number(ev.x) || 0, y: Number(ev.y) || 0, button: ev.button || 'left', clickCount: Number(ev.clickCount) || 1 })
    } else if (type === 'keyDown' || type === 'keyUp' || type === 'char') {
      wc.sendInputEvent({ type, keyCode: ev.keyCode, modifiers: ev.modifiers || [] })
    }
  }
  return true
})

// 真实受信点击（CDP Input 域，2026-11-09）。
// 比上面的 sendInputEvent 多一条、但正是关键的一条：**目标 webContents 停在屏外
// （left:-9999px）或 visibility:hidden 时，CDP 的 Input 事件照样送达且 isTrusted=true**。
// sendInputEvent 在同样状态下路由全部丢失（2026-10-20 实测三连拒），AI 工作台因此被迫
// 「把引擎室 webview 摆到面板位置上、再盖一层『引擎转接中…』遮罩」—— 用户看到的就是
// 一个不属于对话框的东西。有了这条通道，引擎室可以永远停在屏外，遮罩整段可以删掉。
//
// 但有一条实测边界（2026-11-09）：**整个窗口不在前台时，CDP 点击一样送不到**（
// 标记监听器零命中；把 wrap 从 -9999px 改到屏内、把 #wb-layer 铺满、z-index 提到
// 99999 都无效；一旦 focusWindow() 让 document.hasFocus() 变 true，同一条命令立刻生效）。
// 所以这里在发事件前先打开焦点模拟 —— Chromium 因此认为该目标「有焦点」，
// 点击不再依赖用户此刻是不是正看着 OpenLoom 窗口。
ipcMain.handle('wc-cdp-click', async (_e, wcId, x, y) => {
  const wc = webContents.fromId(Number(wcId))
  if (!wc || wc.isDestroyed()) throw new Error('webview 不存在')
  const px = Number(x) || 0
  const py = Number(y) || 0
  // 焦点模拟 + 生命周期强制活跃：让这个目标在 Chromium 眼里「有焦点、在前台」，
  // 从而不依赖窗口是否被别的应用盖住（2026-11-09 实测窗口被遮挡时
  // document.visibilityState 会变 hidden，此时 Input 域的事件被整批丢弃）
  try { await cdpSend(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true }) } catch (_e2) {}
  try { await cdpSend(wc, 'Page.setWebLifecycleState', { state: 'active' }) } catch (_e2) {}
  try { await cdpSend(wc, 'Page.bringToFront') } catch (_e2) {}
  // 与 ctrlClick 同款序列：不用 clickCount 技巧，让 hover / :active / pointerdown 都走一遍
  await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none' })
  await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 })
  await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 })
  const dlg = cdpDialogs(wc)[0]
  return {
    ok: true,
    trusted: true,
    at: { x: Math.round(px), y: Math.round(py) },
    dialog: dlg ? { type: dlg.type, message: String(dlg.message || '').slice(0, 200) } : null,
  }
})

// 关掉某个 webContents 的后台节流（2026-11-11）。
// 为什么需要这条：Chromium 对**不在任何可见窗口区域里的 webview**做后台节流 ——
// 整窗被别的应用盖住时更严重：DOM 改得动、CDP 点击也送得到（execCommand 与 Input 域都
// 不经过合成器），但**渲染管线停摆**：requestAnimationFrame 永不回调、样式/布局不落地。
// AI 工作台的引擎室是永久屏外的，于是出现那种最迷惑的故障 —— 消息发出去、停止按钮也出现、
// 正文却永远不落地。等它「变可见」是治不了的（屏外就是它的常态，见 2026-11-11 实测：
// guest 的 document.visibilityState 依旧报 visible，拿它当判据从一开始就不成立）。
// 正解是让这个 webContents 不被节流：setBackgroundThrottling(false) 是运行期生效的，
// 不需要重建 webview、不需要动窗口焦点、不需要用户点一下窗口。
ipcMain.handle('wc-unthrottle', (_e, wcId) => {
  const wc = webContents.fromId(Number(wcId))
  if (!wc || wc.isDestroyed()) throw new Error('webview 不存在')
  // 1) Electron 自带开关：关掉渲染与定时器节流（Electron 文档：只要窗口内有一个
  //    webContents 关掉它，整个窗口的帧就继续绘制并交换）
  try { wc.setBackgroundThrottling(false) } catch (_e2) { /* 类型不符时忽略 */ }
  // 2) Chromium 侧再压一层：即使窗口被判 hidden，也让该目标保持可渲染的活跃生命周期。
  //    实测第 1 条单用就能让 rAF 从零回调恢复（2026-11-11：wcId 5 只被 setBackgroundThrottling
  //    动过就 raf-fired，同层 wcId 6 没动仍是 raf-STALLED）；第 2 条是给页面被判定为
  //    frozen 的情况兜底，两条都不贵、都可重复调用（幂等），所以叠着放。
  return (async () => {
    let lifecycle = null
    try { await cdpSend(wc, 'Page.setWebLifecycleState', { state: 'active' }); lifecycle = 'active' } catch (_e2) { lifecycle = 'failed' }
    // 读回 Electron 的真实状态做回执：插件据此确认「渲染不会再被节流」，而不是盲信调用成功
    let throttling = null
    try { throttling = wc.backgroundThrottling } catch (_e2) { throttling = null }
    return { ok: true, backgroundThrottling: throttling, lifecycle }
  })()
})

// 真实受信按键（CDP Input 域，2026-11-18）。
// 加它的原因很具体：**发送按钮找不到的时候，消息其实还能发出去** —— 大多数编辑器回车就发。
// 以前找不到按钮就直接抛「该站点可能还没适配」，等于把一条能走的路堵死。有了这条通道，
// 发送侧就变成「先看点得到点不到，点不到就回车」，少一类彻底失败。
// 按键走 CDP 而不是 sendInputEvent，理由和点击一样：屏外 / visibility 受限的 webview 上
// 后者路由会整批丢失（2026-10-20 实测三连拒）。
ipcMain.handle('wc-cdp-key', async (_e, wcId, key) => {
  const wc = webContents.fromId(Number(wcId))
  if (!wc || wc.isDestroyed()) throw new Error('webview 不存在')
  const m = CDP_KEYS[String(key || 'Enter')] || CDP_KEYS.Enter
  try { await cdpSend(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true }) } catch (_e2) {}
  // keyDown 带 text 才是「真的敲了一个键」；只发 rawKeyDown 不会触发输入法路径的提交逻辑
  await cdpSendInput(wc, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, m))
  await cdpSendInput(wc, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, m))
  return { ok: true, pressed: String(key || 'Enter'), trusted: true }
})

// —— 网络层只读观察（2026-11-18）——
// 为什么需要这一层：抓回复一直靠 DOM 选择器，等于猜对方今天长什么样。而「这条消息有没有
// 真的发出去」「这个回答有没有结束」这两件事，在**网络请求**上是确定的 —— 一次提交就是
// 一个请求，回答结束就是这个请求 loadingFinished。所以这里用 CDP 的 Network 域旁听。
//
// 三条边界，都是刻意选的：
//  ① **只读**：不拦截、不改写、不重新发起。页面里 window.fetch.toString() 仍是 native code，
//     完整性检查看不出任何区别（对比 inject fetch 那条路会留下痕迹）。
//  ② **不进 Fetch 域**：Fetch 域能拿流式增量，但要暂停请求，代价是可能拖慢页面。这里只要
//     最终正文，loadingFinished 之后 getResponseBody 就够。
//  ③ **不做私有接口重放**：那要抽 accessToken 冒充客户端从外部再发一次（ChatALL 走的路），
//     跨过了「旁听」与「冒充」的边界，还要跟着对抗验证码与风控。不做。
//
// 与 DOM 抓取的关系：**两条独立的路，互相做降级**。网络层拿到就用网络层的，拿不到（站点
// 换了端点、或响应体取不回）就退回 DOM 抓取。一条路断了另一条还能出结果 —— 这正是「坏了
// 要能喊出来」的落地方式。
const netWatches = new Map()   // wcId -> { match, sender, requests: Map, startedAt }
const NET_BODY_CAP = 4 * 1024 * 1024

/** Network 域事件分发（由 cdpSession 的 message 监听转发进来） */
function netOnEvent(wc, method, params) {
  const w = netWatches.get(wc.id)
  if (!w) return
  const emit = (payload) => {
    try {
      if (w.sender && !w.sender.isDestroyed()) {
        w.sender.send('wc-net:event', Object.assign({ wcId: wc.id }, payload))
      }
    } catch (_e) { /* 渲染进程没了就算了 */ }
  }
  if (method === 'Network.requestWillBeSent') {
    const req = params.request || {}
    const url = String(req.url || '')
    if (!w.match.test(url)) return
    w.requests.set(params.requestId, {
      url, reqMethod: req.method, at: Date.now(), bytes: 0, chunks: 0, lastDataAt: 0,
    })
    emit({ kind: 'start', requestId: params.requestId, url, reqMethod: req.method })
    return
  }
  // 收到数据块（2026-11-18）。这是流式响应**唯一可靠**的「还在出字」信号：
  // SSE 在 Chromium 里常常以 `net::ERR_ABORTED` 收场（服务端关连接而不是按长度结束），
  // 那时 loadingFinished 根本不来、getResponseBody 也取不到东西。但 dataReceived 是实的：
  // 来了多少字节、最后一拍是什么时候，都拿得到。于是「结束」可以按「数据静默」来判，
  // 不依赖响应体能不能取回。
  if (method === 'Network.dataReceived') {
    const hit = w.requests.get(params.requestId)
    if (!hit) return
    hit.bytes += Number(params.dataLength || 0)
    hit.chunks += 1
    hit.lastDataAt = Date.now()
    emit({ kind: 'data', requestId: params.requestId, url: hit.url, bytes: hit.bytes, chunks: hit.chunks })
    return
  }
  if (method === 'Network.loadingFinished') {
    const hit = w.requests.get(params.requestId)
    // 不是我们关心的那条请求（没匹配过 match）→ 直接忽略
    if (!hit) return
    w.requests.delete(params.requestId)
    // 流已结束，所以这次取回的是完整体。SSE 的原文就在里面，解析交给插件里各自的适配器。
    cdpSend(wc, 'Network.getResponseBody', { requestId: params.requestId }).then((r) => {
      let text = String((r && r.body) || '')
      if (r && r.base64Encoded) {
        try { text = Buffer.from(text, 'base64').toString('utf8') } catch (_e) { /* 保持原样 */ }
      }
      if (text.length > NET_BODY_CAP) text = text.slice(0, NET_BODY_CAP)
      emit({ kind: 'end', requestId: params.requestId, url: hit.url, body: text, bytes: text.length })
    }).catch((err) => {
      // 取不回响应体不是致命错误：插件会退回 DOM 抓取，同时这里如实报出原因
      emit({
        kind: 'end', requestId: params.requestId, url: hit.url, body: '',
        error: String((err && (err.message || err.detail)) || err).slice(0, 200),
      })
    })
    return
  }
  if (method === 'Network.loadingFailed') {
    const hit = w.requests.get(params.requestId)
    if (!hit) return
    w.requests.delete(params.requestId)
    const why = String(params.errorText || '')
    // 流式响应（SSE）在 Chromium 里**不会**报 loadingFinished，经常报成
    // `net::ERR_ABORTED` —— 因为服务端把连接关了而不是按 Content-Length 结束
    // （2026-11-18 实测：普通 fetch 报 finished，同样的端点上 getReader() 逐块读就报
    // ERR_ABORTED）。所以这里不能只发一个 failed 就完事：先试着把已经收到的响应体
    // 取回来，取到了就当成正常结束照旧吐出去 —— 半截正文也比「什么都没拿到」强，
    // 而且插件侧会自己判断正文是否完整。
    cdpSend(wc, 'Network.getResponseBody', { requestId: params.requestId }).then((r) => {
      let text = String((r && r.body) || '')
      if (r && r.base64Encoded) {
        try { text = Buffer.from(text, 'base64').toString('utf8') } catch (_e) { /* 保持原样 */ }
      }
      if (text.length > NET_BODY_CAP) text = text.slice(0, NET_BODY_CAP)
      if (text) emit({ kind: 'end', requestId: params.requestId, url: hit.url, body: text, bytes: text.length })
      else emit({ kind: 'failed', requestId: params.requestId, url: hit.url, error: why })
    }).catch(() => {
      emit({ kind: 'failed', requestId: params.requestId, url: hit.url, error: why })
    })
  }
}

// 开始旁听某个 webContents 的对话请求。
// match 是一段正则源码（字符串），由插件给出 —— 它比我更清楚这个站点的提交端点长什么样。
// 只传端点的**路径特征**（如 "/generate" 或 "StreamGenerate"），不要传整条 URL：带域名的
// 正则会因为站点换域而失效，而路径特征能扛住。
ipcMain.handle('wc-net-watch', async (e, wcId, opts) => {
  const wc = webContents.fromId(Number(wcId))
  if (!wc || wc.isDestroyed()) throw new Error('webview 不存在')
  const o = opts || {}
  let match
  try { match = new RegExp(String(o.match || '.')) } catch (_e2) { match = /./ }
  // 同一个 wc 重复 watch：更新匹配式与接收方，不重开会话（Network.enable 幂等）
  const prev = netWatches.get(wc.id)
  netWatches.set(wc.id, { match, sender: e.sender, requests: new Map(), startedAt: Date.now() })
  if (!(prev && prev.enabled)) {
    try { await cdpSend(wc, 'Network.enable', { maxTotalBufferSize: 10 * 1024 * 1024 }) } catch (err) {
      netWatches.delete(wc.id)
      throw new Error('打开网络旁听失败：' + String((err && err.message) || err))
    }
    const rec = netWatches.get(wc.id)
    if (rec) rec.enabled = true
  }
  // 页面销毁即自动清理，避免 wcId 复用后残留旧 watch
  try {
    wc.once('destroyed', () => netWatches.delete(wc.id))
  } catch (_e2) {}
  return { ok: true, wcId: wc.id, match: String(match) }
})

// 停止旁听（不清 Network 域的缓冲，只摘掉分发与匹配）
ipcMain.handle('wc-net-unwatch', (_e, wcId) => {
  const id = Number(wcId)
  const had = netWatches.delete(id)
  return { ok: true, wcId: id, had: !!had }
})

// 读一次旁听状态：插件用它回答「我现在到底在等哪几条请求」
ipcMain.handle('wc-net-state', (_e, wcId) => {
  const w = netWatches.get(Number(wcId))
  if (!w) return { ok: true, watching: false, pending: [] }
  return {
    ok: true,
    watching: true,
    match: String(w.match),
    pending: [...w.requests.entries()].map(([id, v]) => ({
      requestId: id, url: v.url, at: v.at, bytes: v.bytes || 0, chunks: v.chunks || 0,
      lastDataAt: v.lastDataAt || 0,
    })),
  }
})

// 事后取一次响应体（2026-11-18）。quiet 判据只能告诉我们「不再有数据了」，
// 拿不到正文；这时再问一次「那条请求的响应体还在不在」——还在就能把正文捞回来
// （站点改版、DOM 里什么都没有时，这是唯一还能出结果的路）。
// 取不到就如实返回空串：这只是兜底，不是必须成功的路径。
ipcMain.handle('wc-net-body', async (_e, wcId, requestId) => {
  const wc = webContents.fromId(Number(wcId))
  if (!wc || wc.isDestroyed()) return { ok: false, error: 'webview 不存在' }
  try {
    const r = await cdpSend(wc, 'Network.getResponseBody', { requestId: String(requestId) })
    let text = String((r && r.body) || '')
    if (r && r.base64Encoded) {
      try { text = Buffer.from(text, 'base64').toString('utf8') } catch (_e) { /* 保持原样 */ }
    }
    if (text.length > NET_BODY_CAP) text = text.slice(0, NET_BODY_CAP)
    return { ok: true, body: text, bytes: text.length, base64: !!(r && r.base64Encoded) }
  } catch (err) {
    return { ok: false, error: String((err && (err.message || err.detail)) || err).slice(0, 200) }
  }
})

// 网页右键菜单的「动作执行」（2026-10-27）
// 分工铁律：壳层只负责画菜单（DOM、可配置、可主题化），**一切副作用留在主进程**。
// 编辑类动作必须走 guest 自己的 cut/copy/paste —— 壳层的 navigator.clipboard 拿到的是
// 壳层焦点，网页里选中的文字根本不在那儿。
ipcMain.handle('web-ctx-action', async (_e, payload) => {
  const p = payload || {}
  const wc = webContents.fromId(Number(p.wcId))
  if (!wc || wc.isDestroyed()) throw new Error('标签已关闭')
  const x = Number(p.x) || 0
  const y = Number(p.y) || 0
  switch (p.action) {
    case 'cut': wc.cut(); break
    case 'copy': wc.copy(); break
    case 'paste': wc.paste(); break
    case 'selectAll': wc.selectAll(); break
    case 'undo': wc.undo(); break
    case 'redo': wc.redo(); break
    case 'copyImage': wc.copyImageAt(x, y); break
    case 'copyText': clipboard.writeText(String(p.text || '')); break
    case 'download': wc.downloadURL(String(p.url || '')); break
    case 'inspect': wc.inspectElement(x, y); break
    case 'reloadHard': wc.reloadIgnoringCache(); break
    default: throw new Error('未知的右键动作：' + p.action)
  }
  return { ok: true }
})

// 窗口置前：被遮挡窗口的 guest 输入路由会停摆（rAF 冻结同源，2026-10-20），
// 网页引擎驱动前必须先聚焦窗口
ipcMain.handle('win-focus', () => {
  const w = BrowserWindow.getAllWindows()[0]
  if (w && !w.isDestroyed()) { if (w.isMinimized()) w.restore(); w.show(); w.focus() }
  try { app.focus({ steal: true }) } catch (_e) {}   // 跨 App 抢前台：win.focus 抬不动别的应用
  return true
})

// 系统通知（2026-10-26）：渲染层 Notify 在「窗口不在前台」时才请求补一发原生通知。
// 主进程只当喇叭，三件事：弹、点回跳（聚焦 + 广播 id）、失败静默 ——
// 通知失败绝不能影响主流程；去重/历史/栈行为都在渲染层，不在这儿做第二份。
ipcMain.handle('notify:native', (e, o) => {
  try {
    if (!Notification.isSupported()) return { ok: false, error: 'unsupported' }
    const note = new Notification({
      title: String((o && o.title) || 'OpenLoom'),
      body: String((o && o.body) || ''),
    })
    note.on('click', () => {
      const w = BrowserWindow.fromWebContents(e.sender) || BrowserWindow.getAllWindows()[0]
      if (w && !w.isDestroyed()) {
        if (w.isMinimized()) w.restore()
        w.show(); w.focus()
        try { app.focus({ steal: true }) } catch (_e) {}
        try { w.webContents.send('native-notify-click', (o && o.id) || '') } catch (_e) {}
      }
    })
    note.show()
    return { ok: true }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
})

// 红绿灯位置（macOS 原生绘制，DOM 拿不到）：x:16 起、三枚灯 20px 步进占 16..68，
// 垂直中心 = 18 + 6 = 24。渲染侧 #sb-toggle 的 top:11（26 高、中心 24）就是照这个算的，
// 改这里必须同步改 index.html 那两行 —— 这是原生绘制与 DOM 无法自动对齐的代价。
const TL_POS = { x: 16, y: 18 }

// 红绿灯显隐（2026-10-22）：侧边栏收起时，顶排整条（含三枚窗口按钮）都该随之消失，
// 否则三枚灯会孤零零浮在网页左上。窗口按钮是原生绘制、不在 DOM 里，只能从主进程开关。
// 仅 macOS 有这套 API，其它平台静默跳过（return false 让前端知道没生效）。
//
// 坑（2026-10-22 实测定量）：setWindowButtonVisibility(true) 之后 macOS 会把三枚灯
// 挪回默认位 —— 实测圆心从 (22.8, 23.5) 跑到 (15.8, 14.5)，x 左移 7pt、y 上移 9pt。
// 于是每次收起再呼出，灯就比按钮高一头、离得也更远，看着像「位置会变」。
// 修法：显示后立刻把 TL_POS 写回去（setWindowButtonPosition，Electron 44 的 API，
// 旧的 setTrafficLightPosition 已移除）。
ipcMain.handle('win-buttons', (e, visible) => {
  try {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed()) return false
    if (typeof w.setWindowButtonVisibility !== 'function') return false
    w.setWindowButtonVisibility(!!visible)
    if (visible && typeof w.setWindowButtonPosition === 'function') {
      w.setWindowButtonPosition({ x: TL_POS.x, y: TL_POS.y })
    }
    return true
  } catch (_e) { return false }
})

// 真实光标位置（2026-10-23）。为什么需要主进程出手：
// 侧边栏顶部 46px 与收起后的左上抓取角都是 `-webkit-app-region: drag` —— 在 Electron 里
// 这块属于「非客户区」，鼠标事件根本不下发给渲染器。于是指针一进顶部区域，渲染侧就收到
// 侧边栏的 mouseleave（以为鼠标走了），而之后又收不到任何 mousemove 来「撤回」这个判断，
// 冷静期一到就把临时呼出的侧边栏收了。**事件在这里天然是错的，只能读真实坐标**。
// 返回视口坐标：屏幕点 − 内容区原点。getContentBounds 而非 getBounds：视口原点就在内容区。
ipcMain.handle('win-cursor', (e) => {
  try {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed() || !w.isVisible() || w.isMinimized()) return null
    const b = w.getContentBounds()
    const p = screen.getCursorScreenPoint()
    return { x: p.x - b.x, y: p.y - b.y, w: b.width, h: b.height }
  } catch (_e) { return null }
})

// ===== 原生驾驶舱 · 转接通道（2026-10-20）=====
// 原生对话 UI 的引擎适配都在主进程走（file:// 壳层无 CORS 顾虑）：
//   dsh-ask  —— 本地 DeepSeek Harness 一问一答（免费，零配置）
//   gw-chat  —— 自建网关的 chat/completions 流式（付费模型）。端点与 key 都只从
//               本机配置读（userData/openloom.config.json，仓库之外，绝不进仓库/前端/文档）
const readGatewayKey = () => String(readConfig().apiKey || '')

// dsh headless 一问一答（2026-11-10 修）。
// 为什么不再是 `spawn(bin, ['headless', p])` 这么一行：headless profile 关着本地凭证、
// 默认模型又是余额不足的 deepseek-official，直接跑必定 MISSING_CREDENTIAL 或 QUOTA。
// 现在每次提问前按当前配置生成一份 patch（见 tools/dsh-headless.js 里的三条成因），
// 并显式注入 PATH（dsh 是 `#!/usr/bin/env node`，主进程 PATH 里没有 node）。
function askDshHeadless(prompt, opts) {
  const p = String(prompt || '').trim()
  if (!p) return Promise.resolve({ ok: false, error: '缺少 prompt' })
  const bin = dshBinPath()
  if (!bin) return Promise.resolve({ ok: false, error: '未检测到 DeepSeek Harness（可在 设置 · AI 工作台 指定程序路径）' })
  const cfg = readConfig()
  let patchFile = ''
  let picked = null
  try {
    const built = dshHeadless.ensurePatchFile({ dshModel: (opts && opts.model) || cfg.dshModel })
    patchFile = built.file
    picked = built.picked
  } catch (err) {
    return Promise.resolve({ ok: false, error: '生成 dsh 补丁失败：' + err.message })
  }
  return new Promise((resolve) => {
    const args = patchFile
      ? ['--profile', 'headless', '--patch', patchFile, p]
      : ['--profile', 'headless', p]
    let cp = null
    try {
      cp = spawn(bin, args, { timeout: (opts && opts.timeout) || 240000, env: dshHeadless.spawnEnv(bin) })
    } catch (err) {
      return resolve({ ok: false, error: err.message })
    }
    let so = '', se = ''
    cp.stdout.on('data', (c) => { so += c })
    cp.stderr.on('data', (c) => { se += c })
    cp.on('error', (err) => resolve({ ok: false, error: err.message }))
    cp.on('close', () => {
      const answer = so.trim()
      if (answer) return resolve({ ok: true, answer, model: picked ? picked.provider + '/' + picked.model : '' })
      const diag = se.trim().split('\n').filter(Boolean).pop() || 'DeepSeek Harness 无输出'
      // 把最常见的两种英文诊断翻成人话，其余原样透出（原文比我的转述精确）
      let hint = diag
      if (/MISSING_CREDENTIAL/.test(diag)) hint = 'dsh 读不到本机 key：' + diag
      else if (/Insufficient Balance/i.test(diag)) hint = '默认模型所在账号余额不足，换一条默认模型：' + diag
      else if (/NO_ADAPTER/.test(diag)) hint = '这条模型在当前 profile 里没有适配器，换一条默认模型：' + diag
      else if (/No such file or directory/.test(diag) && /node/.test(diag)) hint = '找不到 node：' + diag
      resolve({ ok: false, error: hint })
    })
  })
}
ipcMain.handle('dsh-ask', (_e, prompt) => askDshHeadless(prompt))
// ===== DeepSeek Harness 启动器（plugins/dsh-launcher.js 的主进程底座）=====
// 任务列表的真名与状态来自 dsh 自己的两份本地数据（2026-10-26 重写）：
//   ① storages/session_projcache/sessions/<sid>.json —— dsh 的「会话投影缓存」，
//      web 界面的会话列表用的就是它。有 title / 首条指令 / turns / 开着的 turn /
//      todos / blank / lastPromptAt，5-17KB 一个，实测 51 个会话 100% 命中 → 主源。
//   ② sessions/<ws>/<sid>/session.v4.jsonl.zstd —— 事件流，缓存读不到时兜底。
//      它是「多帧 zstd」：一次 append 一帧，zstdDecompressSync 与流式都只解第一帧，
//      必须按帧头切开逐帧解（2.4MB 文件解出 8.9MB 文本 57ms；只读头 96K+尾 192K 约 20ms）。
// 旧实现只看目录名 → title 只能是 '会话 ' + id 片段，面板上就是一串代码。
// 端口不再是常量：见 dshPort()（本机配置可改，默认 3080）。
const DSH_HOME = path.join(process.env.HOME || '', '.dsh')
const DSH_SESSION_ACTIVE_MS = 90 * 1000        // 拿不到 turn 状态时的兜底：90s 内有写入算活跃
const DSH_STALE_MS = 15 * 60 * 1000            // turn 开着但 15 分钟没写盘 → 进程被杀/断线，按结束算
// 只深度解析这个窗口内的会话：面板只显示 24h 内的，解析老会话纯属白花时间
// （实测 51 个会话全解析要 400ms+，卡在主线程上就是一次可感知的顿挫）。
// 被重新打开的旧会话 mtime 会变新 → 自动落回窗口内，不会漏。
const DSH_SCAN_WINDOW_MS = 26 * 3600 * 1000
const DSH_PROJ_DIR = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions')

// ===== 应用图标资源 =====
// 三份资源，各走各的通道（2026-11-04 重制，见 DESIGN.md「应用图标」）：
//   macOS    → app.dock.setIcon(OpenLoom.png)，1024 正方形、Apple 圆角、带 alpha
//   Windows  → BrowserWindow icon 用 OpenLoom.ico，多尺寸内嵌（16/24/32/48/64 DIB +
//              128/256 PNG），让系统自己去挑，比自己缩 1024 清楚得多
//   Linux    → 同 macOS 用 png
// OpenLoom.icns 仍留作将来打包用（无打包流程时无人引用）。
const APP_ICON_PATH = path.join(__dirname, 'assets', 'OpenLoom.png')
const APP_ICON_ICO = path.join(__dirname, 'assets', 'OpenLoom.ico')
const APP_ICON = { icon: process.platform === 'win32' ? APP_ICON_ICO : APP_ICON_PATH }
const dshLastActive = new Map()   // sessionKey -> 上次扫描是否活跃（转变检测用）
// 待审批状态（由 dsh-openloom-bridge 插件经 POST /dsh-event 实时推送维护）：
//   sessionId -> { id: 审批id, title, ts }
const dshApprovals = new Map()
const dshProjCache = new Map()    // sid -> { stamp, meta }（按文件 mtime+size 增量，别每次重解 JSON）
const dshFileCache = new Map()    // sid -> { stamp, meta }（zstd 兜底解析结果）

/* ---------- ① 会话投影缓存 ---------- */
function dshProjRead(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const rows = (j.record && j.record.rows) || {}
    const v = (k) => { const x = rows[k]; return x ? x.val : null }
    const meta = v('sessionListMetadata')
    const tb = v('turnBoundary')
    const stats = v('sessionStats')
    const ti = v('titleInput')
    const todos = v('todos')
    const list = Array.isArray(todos) ? todos : []
    return {
      title: typeof v('title') === 'string' ? v('title') : '',
      firstPrompt: ti && ti.first && ti.first.text ? String(ti.first.text) : '',
      blank: meta ? !!meta.blank : null,
      lastPromptAt: meta ? Number(meta.lastPromptAt || 0) : 0,
      // openTurnStartSeq 非空 = 这一轮还没收尾（比「90 秒内有写盘」准得多）
      running: tb ? tb.openTurnStartSeq != null : null,
      turns: stats ? Number(stats.turns || 0) : 0,
      todo: list.length ? {
        done: list.filter((t) => t && t.status === 'completed').length,
        total: list.length,
        cur: (list.find((t) => t && t.status === 'in_progress') || {}).content || '',
      } : null,
    }
  } catch (_e) { return null }
}
function dshProj(dirName) {
  // 注意文件名带 session- 前缀：session_projcache/sessions/session-<uuid>.json
  // （目录里剥过前缀的 sid 在这里拼不上，2026-10-26 踩过一次）
  const file = path.join(DSH_PROJ_DIR, dirName + '.json')
  let st
  try { st = fs.statSync(file) } catch (_e) { dshProjCache.delete(dirName); return null }
  const stamp = Math.round(st.mtimeMs) + ':' + st.size
  const hit = dshProjCache.get(dirName)
  if (hit && hit.stamp === stamp) return hit.meta
  const meta = dshProjRead(file)
  dshProjCache.set(dirName, { stamp, meta })
  if (dshProjCache.size > 400) dshProjCache.delete(dshProjCache.keys().next().value)
  return meta
}

/* ---------- ② 会话文件兜底（多帧 zstd）---------- */
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]
function dshZstdText(buf) {
  if (!zlib.zstdDecompressSync) return ''      // 老运行时没有 zstd：直接放弃兜底，不报错
  const offs = []
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) offs.push(i)
  }
  let txt = ''
  for (let k = 0; k < offs.length; k++) {
    const s = offs[k]
    const e = k + 1 < offs.length ? offs[k + 1] : buf.length
    // 帧头 4 字节在压缩数据里撞车的概率极低；真撞了这一帧解不出就跳过，不影响其它帧
    try { txt += zlib.zstdDecompressSync(buf.subarray(s, e)).toString('utf8') } catch (_e) {}
  }
  return txt
}
function dshSlice(file, from, to) {
  let fd = 0
  try {
    fd = fs.openSync(file, 'r')
    const len = Math.max(0, to - from)
    if (!len) return Buffer.alloc(0)
    const b = Buffer.alloc(len)
    const n = fs.readSync(fd, b, 0, len, from)
    return b.subarray(0, n)
  } catch (_e) { return Buffer.alloc(0) } finally { try { if (fd) fs.closeSync(fd) } catch (_e) {} }
}
// 只解头 + 尾：头里有会话首条 user/message 和早期 title，尾里有最新的 turn 边界
function dshFileRead(dir) {
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  let size = 0
  try { size = fs.statSync(file).size } catch (_e) { return null }
  const HEAD = 96 * 1024, TAIL = 192 * 1024
  const parts = []
  if (size <= HEAD + TAIL) parts.push(dshZstdText(dshSlice(file, 0, size)))
  else {
    parts.push(dshZstdText(dshSlice(file, 0, HEAD)))
    const from = size - TAIL
    const b = dshSlice(file, from, size)
    let k = 0
    for (; k + 4 <= b.length; k++) {
      if (b[k] === 0x28 && b[k + 1] === 0xb5 && b[k + 2] === 0x2f && b[k + 3] === 0xfd) break
    }
    parts.push(dshZstdText(b.subarray(k)))
  }
  let title = '', firstPrompt = '', maxStart = 0, maxEnd = 0
  for (const txt of parts) {
    for (const line of txt.split('\n')) {
      if (!line || line.charCodeAt(0) !== 123) continue
      let e
      try { e = JSON.parse(line) } catch (_e) { continue }
      const d = e.data || {}
      if (e.type === 'session/title' && d.title) title = String(d.title)
      else if (e.type === 'user/message' && !firstPrompt) {
        const c = (d.content || []).filter((x) => x && x.type === 'text').map((x) => x.text).join(' ')
        if (c && (d.source || {}).kind === 'user') firstPrompt = c
      } else if (e.type === 'turn/start') maxStart = Math.max(maxStart, d.turn || 0)
      else if (e.type === 'turn/end') maxEnd = Math.max(maxEnd, d.turn || 0)
    }
  }
  return { title, firstPrompt, running: maxStart > maxEnd, blank: null, turns: maxEnd, lastPromptAt: 0, todo: null }
}
function dshFileMeta(sid, dir, mtime) {
  const stamp = Math.round(mtime)
  const hit = dshFileCache.get(sid)
  if (hit && hit.stamp === stamp) return hit.meta
  const meta = dshFileRead(dir)
  dshFileCache.set(sid, { stamp, meta })
  if (dshFileCache.size > 400) dshFileCache.delete(dshFileCache.keys().next().value)
  return meta
}

/* ---------- 标题清洗 ---------- */
function dshClip(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}
function dshTitleClean(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim()
  // 网页工作台「划词即问」注入的前缀会把标题带偏：
  //   「[以下是用户在网页中主动选中的内容，请围绕它回答] …」→ 去掉这层方括号
  const br = t.match(/^\[[^\]]{0,200}\]\s*/)
  if (br) t = t.slice(br[0].length).trim()
  // dsh 自动标题会把原话连引号一起拿来当标题（“https://…），显示上没必要
  t = t.replace(/^[“”"'「」‘’]+/, '').replace(/[“”"'「」‘’]+$/, '').trim()
  return t
}

function dshSessionScan() {
  const out = []
  let wsList = []
  try { wsList = fs.readdirSync(path.join(DSH_HOME, 'sessions')) } catch (_e) { return out }
  for (const ws of wsList) {
    const wsDir = path.join(DSH_HOME, 'sessions', ws)
    let sess; try { sess = fs.readdirSync(wsDir) } catch (_e) { continue }
    const wsName = (ws.replace(/^--|--$/g, '').split('/').filter(Boolean).pop()) || ws
    for (const s of sess) {
      if (!s.startsWith('session-')) continue
      const dir = path.join(wsDir, s)
      let mtime = 0
      for (const f of ['session.v4.jsonl.zstd', 'session.lock']) {
        try { mtime = Math.max(mtime, fs.statSync(path.join(dir, f)).mtimeMs) } catch (_e) {}
      }
      if (!mtime) continue
      const sid = s.replace(/^session-/, '')
      const now = Date.now()
      // 窗口外的老会话：不解析缓存（省掉每次 5ms 的 JSON.parse），只留一条「不显示」的空记录
      if (now - mtime > DSH_SCAN_WINDOW_MS) {
        out.push({ id: sid, workspace: wsName, mtime, active: false, fresh: false, turns: 0, blank: true, title: '', detail: '', todo: null, lastPromptAt: 0 })
        continue
      }
      const meta = dshProj(s) || dshFileMeta(sid, dir, mtime)
      const turns = (meta && meta.turns) || 0
      const fresh = (now - mtime) < DSH_SESSION_ACTIVE_MS
      // 知道 turn 状态就信它；不知道（缓存缺失）才退回 mtime 猜
      const active = meta && meta.running !== null && meta.running !== undefined
        ? (!!meta.running && (now - mtime) < DSH_STALE_MS)
        : fresh
      const title = dshTitleClean(meta && meta.title) || dshTitleClean(meta && meta.firstPrompt)
      out.push({
        id: sid,
        workspace: wsName,
        mtime,
        active,
        fresh,
        turns,
        blank: !!(meta && meta.blank && !turns),      // 开了没聊的空白会话：不占任务位
        title: dshClip(title, 60),
        detail: dshClip(dshTitleClean(meta && meta.firstPrompt), 90),
        todo: (meta && meta.todo) || null,
        lastPromptAt: (meta && meta.lastPromptAt) || 0,
      })
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

function dshTodayTokens() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DSH_HOME, 'dsh-usage', 'usage-ledger.json'), 'utf8'))
    const days = j.days || {}
    // 本地日（sv 格式即 YYYY-MM-DD）；当日无记录则回退最近有记录的一天
    let day = new Date().toLocaleDateString('sv')
    if (!days[day]) {
      const keys = Object.keys(days).sort()
      if (!keys.length) return { tokens: 0, day }
      day = keys[keys.length - 1]
    }
    let sum = 0
    for (const prov of Object.values(days[day] || {})) {
      for (const m of Object.values(prov || {})) {
        sum += (m.inputTokens || 0) + (m.outputTokens || 0) + (m.reasoningTokens || 0)
      }
    }
    return { tokens: sum, day }
  } catch { return { tokens: 0, day: '' } }
}

// pgrep 是同步子进程（打开面板一次刷新里 dsh-board + dsh-status 会连着调）：
// 600ms 短缓存足够，启停动作里显式失效（否则刚点完停止还会被缓存的「运行中」骗一下）
let dshRunCache = { t: 0, v: null }
function dshRunning() {
  if (dshRunCache.v && Date.now() - dshRunCache.t < 600) return dshRunCache.v
  let v
  try {
    const pat = dshProcPattern().replace(/'/g, "'\\''")
    const pid = require('child_process').execSync(
      "pgrep -f '" + pat + "' | head -1", { encoding: 'utf8' }).trim()
    v = pid ? { running: true, pid } : { running: false, pid: '' }
  } catch { v = { running: false, pid: '' } }
  dshRunCache = { t: Date.now(), v }
  return v
}
ipcMain.handle('dsh-status', () => dshRunning())
ipcMain.handle('dsh-spawn', (_e, profile) => {
  if (String(profile || 'web') !== 'web') return { ok: false, error: 'v1 仅支持 web profile（长驻服务）' }
  dshRunCache = { t: 0, v: null }
  if (dshRunning().running) return { ok: true, already: true }
  try {
    const bin = dshBinPath()
    if (!bin) return { ok: false, error: '未检测到 DeepSeek Harness（可在 设置 · AI 工作台 指定程序路径）' }
    const out = fs.openSync('/tmp/dsh-web-launch.log', 'a')
    const cp = spawn(bin, ['web', '--port', dshPort()], { detached: true, stdio: ['ignore', out, out], env: dshHeadless.spawnEnv(bin) })
    cp.unref()
    return { ok: true, pid: cp.pid }
  } catch (err) { return { ok: false, error: err.message } }
})
ipcMain.handle('dsh-kill', () => {
  dshRunCache = { t: 0, v: null }
  try {
    const pat = dshProcPattern().replace(/'/g, "'\\''")
    require('child_process').execSync("pkill -f '" + pat + "'")
    return { ok: true }
  }
  catch (err) { return { ok: false, error: err.message } }
})

// ===== 本机配置 IPC（2026-10-27）=====
// 对外形状固定：config:get 永远不返回 apiKey，只回 hasKey —— 密钥不进渲染进程，
// 也就不会被插件脚本、devtools、截图顺走。
function configView() {
  const c = readConfig()
  const found = dshBinPath()
  return {
    dshBin: c.dshBin,
    dshFound: found,
    dshAuto: !!found && !c.dshBin,   // true = 自动探测到的（用户没指定）
    dshPort: dshPort(),
    dshModel: c.dshModel,
    apiBase: c.apiBase,
    apiModel: c.apiModel,
    hasKey: !!c.apiKey,
  }
}
ipcMain.handle('config:get', () => configView())
ipcMain.handle('dsh-models', () => {
  // 可选模型清单只从本机 profile 读（不联网）：设置页的「默认模型」下拉用它。
  try {
    const list = dshHeadless.listModels()
    const cur = String((readConfig().dshModel) || '')
    const built = dshHeadless.buildPatch({ dshModel: cur })
    return {
      ok: true,
      models: list,
      current: built.picked ? built.picked.provider + '/' + built.picked.model : '',
      pickedByUser: !!cur,
    }
  } catch (err) { return { ok: false, error: err.message, models: [] } }
})
ipcMain.handle('config:set', (_e, patch) => {
  const p = patch || {}
  const next = {}
  for (const k of ['dshBin', 'dshPort', 'dshModel', 'apiBase', 'apiModel']) {
    if (typeof p[k] === 'string') next[k] = p[k].trim()
  }
  // 密钥只写不读：留空 = 保持原值，显式 clearKey 才清空（避免误触把 key 抹掉）
  if (p.clearKey === true) next.apiKey = ''
  else if (typeof p.apiKey === 'string' && p.apiKey.trim()) next.apiKey = p.apiKey.trim()
  writeConfig(next)
  dshRunCache = { t: 0, v: null }   // 程序路径/端口变了，探活缓存必须作废
  return configView()
})
ipcMain.handle('config:pick-dsh', async () => {
  const opt = { title: '选择 DeepSeek Harness 可执行文件', properties: ['openFile', 'showHiddenFiles'] }
  const r = win ? await dialog.showOpenDialog(win, opt) : await dialog.showOpenDialog(opt)
  if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false }
  writeConfig({ dshBin: r.filePaths[0] })
  dshRunCache = { t: 0, v: null }
  return { ok: true, path: r.filePaths[0], view: configView() }
})
ipcMain.handle('config:test-gw', async () => {
  const c = readConfig()
  if (!c.apiBase) return { ok: false, error: '还没有填端点' }
  const key = readGatewayKey()
  if (!key) return { ok: false, error: '还没有填密钥' }
  try {
    // 用一次 1 token 的真实请求验证：/models 不是所有网关都实现，聊天接口才是硬标准
    const r = await fetch(gwEndpoint(c.apiBase), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: c.apiModel, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
      signal: AbortSignal.timeout(15000),
    })
    if (r.ok) return { ok: true, status: r.status, model: c.apiModel }
    const t = await r.text().catch(() => '')
    return { ok: false, status: r.status, error: (t || ('HTTP ' + r.status)).slice(0, 180) }
  } catch (err) { return { ok: false, error: err.message } }
})
/** dsh 任务板：面板（IPC）/ Ctrl API（GET /dsh/board）/ MCP（ol_dsh_board）共用同一份口径。 *  只读本地文件（投影缓存 → zstd 兜底），不起子进程、不经过 HTTP 回环。 */
function dshBoard() {
  const now = Date.now()
  // 兜底清理：dsh 重启/事件丢失可能让审批态滞留，24h 未动的审批记录作废
  for (const [k, v] of dshApprovals) if (now - v.ts > 24 * 3600 * 1000) dshApprovals.delete(k)
  const sessions = dshSessionScan()
  // 任务列表：活跃优先；已完成只留 24h 内的；空白会话（开了没聊）不占位。
  // 面板侧再做已读过滤与 5 条截断
  const tasks = sessions
    .filter((s) => !s.blank && (s.active || now - s.mtime < 24 * 3600 * 1000))
    .slice(0, 30)
    .map((s) => ({
      id: s.id,
      title: s.title || s.workspace,     // 兜底：连首条指令都没有就别显示空行
      detail: s.detail,                  // 首条指令原文 → 面板第二行
      workspace: s.workspace,
      turns: s.turns,
      todo: s.todo,                      // { done, total, cur } 或 null
      // bridge 推来的待审批态优先（实时）；否则看 turn 有没有收尾
      state: dshApprovals.has(s.id) ? 'approval' : (s.active ? 'active' : 'done'),
      updatedAt: Math.round(Math.max(s.mtime, s.lastPromptAt || 0)),
    }))
  return { tasks, ...dshTodayTokens(), running: dshRunning() }
}
ipcMain.handle('dsh-board', () => dshBoard())

// 联动通知轮询（5s）：检测 活跃 → 已完成 转变，广播给所有窗口
// 标题用真任务名（投影缓存的 title / 首条指令），不再是「会话 1a2b3c4d」
setInterval(() => {
  const now = dshSessionScan()
  const activeNow = new Set(now.filter(s => s.active).map(s => s.id))
  for (const s of now) {
    if (s.blank) { dshLastActive.set(s.id, false); continue }
    const was = dshLastActive.get(s.id)
    if (was === true && !activeNow.has(s.id)) {
      for (const w of BrowserWindow.getAllWindows()) {
        try {
          w.webContents.send('dsh-notify', {
            type: 'done', id: s.id, workspace: s.workspace,
            title: s.title || s.detail || s.workspace,
          })
        } catch {}
      }
    }
    dshLastActive.set(s.id, activeNow.has(s.id))
  }
  // 防膨胀：只留最近 200 个会话的痕迹
  if (dshLastActive.size > 400) {
    const keep = new Set(now.map(s => s.id))
    for (const k of [...dshLastActive.keys()]) if (!keep.has(k)) dshLastActive.delete(k)
  }
}, 5000)
ipcMain.handle('gw-chat', async (e, payload) => {
  const cfg = readConfig()
  const key = readGatewayKey()
  if (!cfg.apiBase) { e.sender.send('gw-chat:done', { ok: false, error: '未配置 API 网关端点（设置 · AI 工作台 → API 网关）' }); return }
  if (!key) { e.sender.send('gw-chat:done', { ok: false, error: '未配置 API 网关密钥（同上）' }); return }
  const { model, messages } = payload || {}
  const useModel = model || cfg.apiModel || CONFIG_DEFAULT.apiModel
  // 调试出口（默认关闭）：启动时带 OL_GW_DUMP=<path> 就把真实请求体落盘。
  // 意义：核对「模型实际收到了什么」要在输入侧取证，而不是靠模型答对来反推。
  // 只写 model + messages，不写 Authorization。
  if (process.env.OL_GW_DUMP) {
    try {
      fs.writeFileSync(process.env.OL_GW_DUMP, JSON.stringify(
        { at: new Date().toISOString(), model: useModel, messages: messages || [] }, null, 2))
    } catch (_e) { /* 调试出口失败不影响对话 */ }
  }
  try {
    const r = await fetch(gwEndpoint(cfg.apiBase), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: useModel, messages: messages || [], stream: true }),
    })
    if (!r.ok || !r.body) {
      e.sender.send('gw-chat:done', { ok: false, error: 'HTTP ' + r.status })
      return
    }
    const reader = r.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        const t = line.trim()
        if (!t.startsWith('data:')) continue
        const data = t.slice(5).trim()
        if (data === '[DONE]') continue
        try {
          const j = JSON.parse(data)
          const delta = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content
          if (delta) e.sender.send('gw-chat:chunk', delta)
        } catch (_pe) {}
      }
    }
    e.sender.send('gw-chat:done', { ok: true })
  } catch (err) {
    e.sender.send('gw-chat:done', { ok: false, error: err.message })
  }
})

// ===== 页面摘要（给 AI 看的「页面」，替代整页 HTML）=====
// 思路（2026-10-22，参考 Gemini-in-Chrome 与 ego-lite 的 Snapshot 取向）：
// 模型要的是「这页在说什么 + 能点什么」，不是 1.5MB 的标记噪声。所以在页面里就地
// 提炼：主容器 → 标题层级/段落/列表/代码 → 去重重排 → 截断成 ~6K 字。
// 副作用：单次问答的上下文成本从 30~50 万 token 降到 2~3 千。
function olDigestProbe(maxChars) {
  const cap = Math.max(1200, Math.min(20000, Number(maxChars) || 6000))
  const SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, SVG: 1, CANVAS: 1, TEMPLATE: 1, VIDEO: 1, AUDIO: 1 }
  const CUT = { NAV: 1, FOOTER: 1, ASIDE: 1, FORM: 1 }
  const BLOCK = { DIV: 1, SECTION: 1, ARTICLE: 1, MAIN: 1, UL: 1, OL: 1, TABLE: 1, P: 1, HEADER: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, PRE: 1 }
  // 噪声选择器：导航/语言列表/分类/广告/目录，一律不进正文
  const NOISE = [
    'nav', 'aside', 'footer', '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
    '[aria-hidden="true"]', '.navbox', '.catlinks', '#catlinks', '#p-lang', '.interlanguage-link',
    '.mw-editsection', '.noprint', '.printfooter', '.toc', '#toc', '.sidebar', '.infobox',
    '.reference', 'sup.reference', '.advert', '.ads', '[class*="cookie"]', '[class*="banner"]',
    '[class*="share"]', '[class*="related"]', '[class*="comment"]', '[class*="recommend"]',
  ].join(',')

  const txt = (el) => (el && el.innerText ? el.innerText : '')
  const noisy = (el) => { try { return el.matches(NOISE) } catch (_e) { return false } }
  // 链接密度：整块文字里超过一半都在 <a> 里 → 判定为列表/导航，不是正文
  const linkRatio = (el) => {
    const total = txt(el).trim().length
    if (!total) return 0
    let inA = 0
    for (const a of el.querySelectorAll('a')) inA += txt(a).trim().length
    return inA / total
  }
  // 主容器的「有效正文」= 纯文本长度 − 链接文字长度（防止整页被语言列表/分类撑大）
  const score = (el) => {
    const t = txt(el).trim().length
    return t - (t * linkRatio(el))
  }

  let root = null, bestScore = 0
  for (const sel of ['main', 'article', '[role="main"]', '#mw-content-text', '.markdown-body', '#content', '.content', '.post', '.article', '#main']) {
    const el = document.querySelector(sel)
    if (!el) continue
    const sc = score(el)
    if (sc > Math.max(200, bestScore)) { root = el; bestScore = sc }
  }
  if (!root) {
    let best = document.body, bestSc = 0
    for (const el of document.body.children) {
      if (SKIP[el.tagName] || noisy(el)) continue
      const sc = score(el)
      if (sc > bestSc) { bestSc = sc; best = el }
    }
    root = best
  }

  const out = []
  const seen = new Set()
  const push = (line) => {
    const t = String(line || '').replace(/[ \t\u00a0]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
    if (!t) return
    if (seen.has(t)) return
    seen.add(t)
    out.push(t)
  }
  const walk = (el) => {
    if (!el || SKIP[el.tagName]) return
    if (el !== root && CUT[el.tagName]) return
    if (el !== root) {
      if (noisy(el)) return
      // 链接农场（语言列表、分类、相关阅读、导航块）：文字够多但一半以上是链接 → 丢
      const t = txt(el).trim().length
      if (t > 120 && linkRatio(el) > 0.55) return
    }
    if (el.tagName === 'PRE') {
      const code = txt(el).trim()
      if (code) push('```\n' + code.slice(0, 1500) + '\n```')
      return
    }
    if (/^H[1-6]$/.test(el.tagName)) { push('\n' + '#'.repeat(Number(el.tagName[1])) + ' ' + txt(el)); return }
    if (el.tagName === 'LI') { push('- ' + txt(el)); return }
    if (el.tagName === 'TR') {
      const cells = [...el.children].map((c) => txt(c).replace(/\s+/g, ' ').trim())
      if (cells.join('').trim()) push('| ' + cells.join(' | ') + ' |')
      return
    }
    let hasBlockChild = false
    for (const c of el.children) if (BLOCK[c.tagName] && !SKIP[c.tagName]) { hasBlockChild = true; break }
    if (!hasBlockChild) { push(txt(el)); return }
    for (const c of el.children) walk(c)
  }
  try { walk(root) } catch (_e) {}

  let body = out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  const total = body.length
  let truncated = false
  if (body.length > cap) {
    truncated = true
    const head = Math.round(cap * 0.78)
    const tail = cap - head - 40
    body = body.slice(0, head) + '\n\n……（此处省略 ' + (total - head - tail) + ' 字）……\n\n' + body.slice(-tail)
  }

  const q = (s) => { try { return document.querySelectorAll(s).length } catch (_e) { return 0 } }
  let selection = ''
  try { selection = String(window.getSelection ? window.getSelection().toString() : '').slice(0, 800) } catch (_e) {}

  return {
    ok: true,
    title: document.title || '',
    url: location.href,
    lang: document.documentElement.getAttribute('lang') || '',
    selection,
    chars: total,
    truncated,
    text: body,
    stat: {
      headings: q('h1,h2,h3'),
      links: q('a[href]'),
      images: q('img'),
      forms: q('form'),
      buttons: q('button,[role=button]'),
      scroll: Math.round((window.scrollY + window.innerHeight) / Math.max(1, document.body.scrollHeight) * 100),
    },
  }
}

ipcMain.handle('tab-digest', async (_e, wcId, maxChars) => {
  const wc = webContents.fromId(Number(wcId))
  if (!wc || wc.isDestroyed()) return null
  try {
    return await wc.executeJavaScript('(' + olDigestProbe.toString() + ')(' + (Number(maxChars) || 0) + ')', true)
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// 插件宿主 API：网页截图 → 目录（默认系统「下载」，可由插件指定 saveDir）
ipcMain.handle('capture-webview', async (_e, wcId, opts) => {
  const wc = webContents.fromId(Number(wcId))
  if (!wc) throw new Error('webview 不存在')
  const img = await captureWC(wc)
  // 自定义保存位置（2026-10-22）：插件菜单里选过的目录优先；选项非法就落回下载目录，
  // 不让一次选错把截图能力搞挂
  let dir = app.getPath('downloads')
  const want = opts && String(opts.saveDir || '').trim()
  if (want) {
    try { if (fs.statSync(want).isDirectory()) dir = want } catch (_e) { /* 目录没了 → 回落 */ }
  }
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `openloom-${Date.now()}.png`)
  fs.writeFileSync(file, img.toPNG())
  return file
})

// 选目录（插件菜单里的「保存位置…」用；返回空 = 用户取消）
ipcMain.handle('dialog:pick-dir', async (_e, payload) => {
  const p = payload || {}
  const r = await dialog.showOpenDialog(win, {
    title: p.title || '选择文件夹',
    defaultPath: p.defaultPath || app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory'],
  })
  if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true }
  return { ok: true, path: r.filePaths[0] }
})

// ===== Chrome 资料同步（设置 · 软件设置 → 引导卡）=====
// 复用 tools/chrome-import.js：只读搬运，不落地明文。两个授权前提由系统弹窗完成：
//   ① macOS TCC 完全磁盘访问权限（否则读 Chrome 目录直接 EPERM）
//   ② 钥匙串「Chrome Safe Storage」（解密 cookie / 密码）
// 设计取向（对齐 ego lite）：一次性迁移，不是实时同步——Chrome 没有给外部浏览器的订阅接口。
const chromeImport = require('./tools/chrome-import')

async function setSessionCookies(list) {
  let set = 0, failed = 0
  const ses = session.defaultSession
  for (const c of list) {
    const domain = String(c.domain || '').trim()
    if (!domain || !c.name) { failed++; continue }
    const host = domain.replace(/^\./, '')
    const url = (c.secure ? 'https://' : 'http://') + host + (c.path || '/')
    try {
      await ses.cookies.set({
        url,
        name: String(c.name),
        value: String(c.value == null ? '' : c.value),
        domain: domain.startsWith('.') ? domain : undefined,   // host-only cookie 不带 domain
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        expirationDate: c.expirationDate,
      })
      set++
    } catch (_e) { failed++ }
  }
  return { set, failed }
}

// 探测：只读计数，绝不返回 cookie / 密码明文
// 当前运行主体的 .app 路径 —— 开发态是 node_modules/electron/dist/Electron.app，
// 打包后是 OpenLoom.app。TCC 授权认的是这个包，不是终端、也不是仓库目录。
const appBundlePath = () => {
  const p = process.execPath || ''
  const i = p.indexOf('.app/')
  return i > 0 ? p.slice(0, i + 4) : p
}

ipcMain.handle('chrome-probe', async () => {
  let profiles
  try {
    profiles = chromeImport.listProfiles()
  } catch (e) {
    const msg = String((e && e.message) || e)
    return { ok: false, error: msg, tcc: /TCC|permitted|EPERM|EACCES/i.test(msg), app: appBundlePath() }
  }
  // 钥匙串读一次就够（每次都会弹窗，读两遍会弹两遍）
  let key = null
  try { key = chromeImport.deriveKey(chromeImport.keychainSecret()) } catch (_e) {}
  const out = profiles.map((p) => {
    let counts = { bookmarks: 0, history30d: 0, cookies: 0, passwords: 0, extensions: 0 }
    try { counts = chromeImport.readCounts(p, key) } catch (_e) {}
    return { name: p.name, label: p.label, ...counts }
  })
  return { ok: true, root: chromeImport.CHROME_ROOT, profiles: out, keychain: !!key, app: appBundlePath() }
})

// 执行导入：书签/历史回给渲染进程落 localStorage，cookie 直接写 session（登录态即生效）
ipcMain.handle('chrome-import', async (_e, opts) => {
  const o = opts || {}
  const want = new Set(Array.isArray(o.items) ? o.items : ['bookmarks', 'history', 'cookies'])
  const days = Number(o.days) || 30
  let profiles
  try { profiles = chromeImport.listProfiles() } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
  if (!profiles.length) return { ok: false, error: '没有找到 Chrome profile' }
  const prof = o.profile ? profiles.find((p) => p.name === o.profile || p.label === o.profile) : profiles[0]
  if (!prof) return { ok: false, error: '没有这个 profile：' + o.profile }

  const res = { ok: true, profile: prof.label, bookmarks: null, history: null, cookies: null }
  try {
    if (want.has('bookmarks')) res.bookmarks = chromeImport.readBookmarks(prof)
    if (want.has('history')) res.history = chromeImport.readHistory(prof, days)
    if (want.has('cookies')) {
      let key = null
      try { key = chromeImport.deriveKey(chromeImport.keychainSecret()) } catch (e) {
        res.cookies = { set: 0, failed: 0, error: '钥匙串未授权：' + String((e && e.message) || e) }
      }
      if (key) {
        const list = chromeImport.readCookies(prof, key, {})
        res.cookies = await setSessionCookies(list)
      }
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
  return res
})

// ===== 密码库（2026-10-28）=====
// 存储与规则在 tools/vault.js（文件头写了三个设计选择）。这里只做边界：
//   ① 明文密码只有两个出口（match / reveal），且都必须先过 Touch ID
//   ② list 永远不带 password —— 设置页只需要站点与用户名
//   ③ 任何写入失败都要显式报错，绝不静默降级成明文
let vaultInst = null
function getVault() {
  if (!vaultInst) vaultInst = new Vault({ dir: app.getPath('userData'), safeStorage, systemPreferences })
  return vaultInst
}

ipcMain.handle('vault:status', () => {
  const v = getVault()
  try { return { ok: true, ...v.status() } } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
})

ipcMain.handle('vault:list', () => {
  const v = getVault()
  try { return { ok: true, items: v.list() } } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
})

// 自动填充的第一个问题：「这个站点有没有存过密码」。
// 这里**只回摘要**（id/host/username），不带明文 —— 列个单子不需要密码，
// 也避免明文在渲染进程里多存一份。真要用的时候走 vault:fill。
ipcMain.handle('vault:match', (_e, opts) => {
  const v = getVault()
  const raw = (opts && opts.host) || ''
  const h = normHost(raw)
  if (!h) return { ok: true, items: [] }
  const known = v.list().some((it) => it.host === h || h.endsWith('.' + it.host))
  if (!known) return { ok: true, items: [] }
  return { ok: true, items: v.match(h).map(({ id, host, username }) => ({ id, host, username })) }
})

// 填充：验指纹 → 主进程直接把明文**发给那个页面**，不经过壳层渲染进程。
// 这是 Chrome 的做法（密码在 browser 进程里，填进 renderer），少一次可用性更低的搬运。
ipcMain.handle('vault:fill', async (_e, opts) => {
  const v = getVault()
  const id = (opts && opts.id) || ''
  const wcId = Number(opts && opts.wcId) || 0
  const it = v.read().items.find((x) => x.id === id)
  if (!it) return { ok: false, error: '条目不存在' }
  if (!wcId) return { ok: false, error: '缺少目标页面' }
  const wc = webContents.fromId(wcId)
  if (!wc) return { ok: false, error: '页面已关闭' }
  const t = await v.touch('填充密码')
  if (!t.ok) return { ok: false, error: t.error, denied: true }
  wc.send('ol-pw-fill', { username: it.username, password: it.password })
  v.markUsed(id)
  return { ok: true }
})

ipcMain.handle('vault:reveal', async (_e, opts) => {
  const v = getVault()
  const id = (opts && opts.id) || ''
  const t = await v.touch('查看密码')
  if (!t.ok) return { ok: false, error: t.error, denied: true }
  const it = v.read().items.find((x) => x.id === id)
  if (!it) return { ok: false, error: '条目不存在' }
  v.markUsed(id)
  return { ok: true, password: it.password, username: it.username }
})

ipcMain.handle('vault:save', (_e, item) => {
  const v = getVault()
  try { return { ok: true, ...v.upsert(item || {}) } } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
})

ipcMain.handle('vault:remove', (_e, opts) => {
  const v = getVault()
  try { return { ok: true, ...v.remove((opts && opts.id) || '') } } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
})

ipcMain.handle('vault:lock', () => {
  try { getVault().lock(); return { ok: true } } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
})

// Chrome 迁移（一键）：直接读 Login Data。要 TCC 完全磁盘访问 + 钥匙串授权。
// 拿不到权限时返回 tcc:true，UI 引导走 CSV 导出那条路。
ipcMain.handle('vault:import-chrome', async () => {
  const v = getVault()
  if (!v.available) return { ok: false, error: '系统加密不可用，先别导入' }
  // 先探路再验指纹：没给磁盘权限时读不到任何东西，
  // 那种情况下还弹一次指纹，等于让人按了手指才被告知「没权限」。
  let profiles
  try { profiles = chromeImport.listProfiles() } catch (e) {
    const msg = String((e && e.message) || e)
    return { ok: false, error: msg, tcc: /TCC|EPERM|EACCES|permitted/i.test(msg) }
  }
  const prof = profiles[0]
  if (!prof) return { ok: false, error: '没有找到 Chrome profile' }
  const t = await v.touch('导入 Chrome 密码')
  if (!t.ok) return { ok: false, error: t.error, denied: true }
  let key = null
  try { key = chromeImport.deriveKey(chromeImport.keychainSecret()) } catch (e) {
    return { ok: false, error: '钥匙串未授权：' + String((e && e.message) || e), keychain: true }
  }
  let list = []
  try { list = chromeImport.readPasswords(prof, key) } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
  if (!list.length) return { ok: true, added: 0, updated: 0, total: v.read().items.length, empty: true }
  const r = v.importMany(list)
  return { ok: true, profile: prof.label, ...r }
})

// Chrome 导出的 CSV（设置 → 自动填充 → 密码 → 导出密码）。
// 为什么留这条路：Login Data 受 TCC 保护，没授权时一条都读不到；
// CSV 是用户自己点的「导出」，权限上没有任何障碍。
// ⚠️ 那个 CSV 是**明文**，UI 导入完必须提醒删除。
function parseCsv(text) {
  const rows = []
  let row = [], cell = '', q = false
  const s = String(text || '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++ } else q = false }
      else cell += c
    } else if (c === '"') q = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = '' }
    else if (c !== '\r') cell += c
  }
  if (cell || row.length) { row.push(cell); rows.push(row) }
  return rows
}

ipcMain.handle('vault:import-csv', (_e, text) => {
  const v = getVault()
  try {
    const rows = parseCsv(text)
    if (!rows.length) return { ok: false, error: '文件是空的' }
    const head = rows[0].map((x) => x.trim().toLowerCase())
    const ci = (n) => head.indexOf(n)
    const iUrl = ci('url'), iUser = ci('username'), iPass = ci('password'), iName = ci('name')
    if (iUrl < 0 || iPass < 0) return { ok: false, error: '不像 Chrome 导出的密码 CSV（缺少 url / password 列）' }
    const list = []
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i]
      if (!r || !r[iUrl]) continue
      let host = ''
      try { host = new URL(r[iUrl]).hostname } catch (_e) { host = String(r[iUrl]).replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split('/')[0] }
      if (!host || !r[iPass]) continue
      list.push({ host, username: r[iUser] || '', password: r[iPass], name: iName >= 0 ? (r[iName] || '') : '' })
    }
    const res = v.importMany(list)
    return { ok: true, parsed: list.length, ...res }
  } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
})

// ===== 插件管理（插件商店的地基）=====
// 目录约定：用户级 <userData>/plugins/<id>/ 放第三方插件（可写），仓库内 plugins/ 只放内置件。
// 安装 = 解压 → 校验 manifest.json → 落到用户级目录；卸载 = 只删受管目录内的路径。
const PLUGIN_ROOT = path.join(app.getPath('userData'), 'plugins')

function readPluginManifest(dir) {
  const f = path.join(dir, 'manifest.json')
  if (!fs.existsSync(f)) return null
  try {
    const m = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (!m || !m.id || !m.name) return null
    return m
  } catch (_e) { return null }
}

// 插件清单扫描（2026-11-05 加缓存）
// 以前每次调用都是「readdir + 每目录一次 stat + 读 manifest.json + 再一次 stat」，
// 而壳层有四处各自调一次 plugins:list（工作台第三方清单、rescanPlugins、
// loadThirdPartyPlugin、启动注入循环），四份结果必然完全一样。
// 缓存签名取「目录 mtime + 每个 manifest.json 的 mtime/size」：命中只做 stat，不读盘。
// 安装/卸载会主动清空缓存；想强制重扫（dev 改了 manifest 但 mtime 没变）就传 force。
let pluginScanCache = null   // { sig, plugins }
function pluginScanSig() {
  try { fs.statSync(PLUGIN_ROOT) } catch (_e) { return 'none' }
  let names = []
  try { names = fs.readdirSync(PLUGIN_ROOT).sort() } catch (_e) { return 'none' }
  const parts = []
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(PLUGIN_ROOT, name, 'manifest.json'))
      parts.push(name + ':' + st.mtimeMs + ':' + st.size)
    } catch (_e) {}
  }
  return parts.join('|')
}

function scanInstalledPlugins(force) {
  const sig = pluginScanSig()
  if (!force && pluginScanCache && pluginScanCache.sig === sig) return pluginScanCache.plugins
  const out = []
  try {
    for (const name of fs.readdirSync(PLUGIN_ROOT)) {
      const dir = path.join(PLUGIN_ROOT, name)
      let st = null
      try { st = fs.statSync(dir) } catch (_e) { continue }
      if (!st.isDirectory()) continue
      const m = readPluginManifest(dir)
      if (!m) continue
      let at = 0
      try { at = fs.statSync(path.join(dir, 'manifest.json')).mtimeMs } catch (_e) {}
      out.push({ ...m, dir, installedAt: at })
    }
  } catch (_e) {}
  pluginScanCache = { sig, plugins: out }
  return out
}

ipcMain.handle('plugins:list', (_e, payload) => {
  const force = !!(payload && payload.force)
  // 返回副本：调用方拿去就地改也不会污染缓存
  return { ok: true, root: PLUGIN_ROOT, plugins: scanInstalledPlugins(force).slice() }
})

// 读插件源码（热载入 v1 的地基，2026-10-22）
// 为什么不在渲染进程直接读：壳层是 file://，fetch 任意本地文件会被 origin=null 拦掉。
// 这里只放行两个根：仓库内置 plugins/*.js 与用户插件目录 <id>/<main>，不做通用文件读。
// 热载入 = 停用 → 摘注册 → 用这份源码 new Function 重跑（不是重新插 <script>，
// script 标签只能执行一次，改完代码再插一个是不会重跑的）。
ipcMain.handle('plugins:read', async (_e, payload) => {
  const p = payload || {}
  try {
    let file = ''
    if (p.dir) {                       // 第三方：<PLUGIN_ROOT>/<id>/<main>
      const dir = path.resolve(String(p.dir))
      if (!dir.startsWith(path.resolve(PLUGIN_ROOT) + path.sep)) return { ok: false, error: '目录越界' }
      file = path.join(dir, String(p.main || 'index.js'))
    } else {                           // 内置：<repo>/plugins/<rel>
      const rel = String(p.rel || '')
      if (!/^plugins\/[\w.-]+\.js$/.test(rel)) return { ok: false, error: '路径不合法：' + rel }
      file = path.join(__dirname, rel)
    }
    if (!fs.existsSync(file)) return { ok: false, error: '文件不存在：' + file }
    const code = fs.readFileSync(file, 'utf8')
    // 顺带把 mtime 给出去：设置页可以显示「源码何时改过」，也能判断有没有必要重载
    let mtime = 0
    try { mtime = fs.statSync(file).mtimeMs } catch (_e) {}
    return { ok: true, code, path: file, mtime }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})
ipcMain.handle('plugins:folder', async () => {
  fs.mkdirSync(PLUGIN_ROOT, { recursive: true })
  const err = await shell.openPath(PLUGIN_ROOT)
  return { ok: !err, path: PLUGIN_ROOT, error: err || '' }
})

// 从 zip 安装：解压到临时目录 → 找 manifest.json（允许套一层目录）→ 搬到 PLUGIN_ROOT/<id>
ipcMain.handle('plugins:install', async (_e, payload) => {
  const p = payload || {}
  const zip = String(p.zip || '').trim()
  if (!zip || !fs.existsSync(zip)) return { ok: false, error: '文件不存在：' + zip }
  fs.mkdirSync(PLUGIN_ROOT, { recursive: true })
  const tmp = path.join(os.tmpdir(), 'openloom-plugin-' + Date.now())
  try {
    fs.mkdirSync(tmp, { recursive: true })
    execFileSync('unzip', ['-qo', zip, '-d', tmp], { stdio: 'pipe' })
    // manifest 可能在根，也可能在一层子目录里
    let src = tmp
    if (!fs.existsSync(path.join(src, 'manifest.json'))) {
      const subs = fs.readdirSync(tmp).filter((n) => {
        try { return fs.statSync(path.join(tmp, n)).isDirectory() } catch (_e) { return false }
      })
      const hit = subs.find((n) => fs.existsSync(path.join(tmp, n, 'manifest.json')))
      if (!hit) return { ok: false, error: '压缩包里没有 manifest.json' }
      src = path.join(tmp, hit)
    }
    const m = readPluginManifest(src)
    if (!m) return { ok: false, error: 'manifest.json 缺 id/name' }
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(m.id)) return { ok: false, error: '插件 id 不合法：' + m.id }
    const dest = path.join(PLUGIN_ROOT, m.id)
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true })
    fs.cpSync(src, dest, { recursive: true })
    pluginScanCache = null
    return { ok: true, plugin: { ...m, dir: dest } }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch (_e) {}
  }
})

// 选一个 .zip 让用户安装（系统文件选择器）
ipcMain.handle('plugins:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择插件包（.zip）',
    properties: ['openFile'],
    filters: [{ name: '插件包', extensions: ['zip'] }],
  })
  if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true }
  return { ok: true, path: r.filePaths[0] }
})

ipcMain.handle('plugins:uninstall', async (_e, id) => {
  const pid = String(id || '')
  // 只允许删受管目录下的直接子目录，防路径穿越
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(pid)) return { ok: false, error: '插件 id 不合法' }
  const dir = path.join(PLUGIN_ROOT, pid)
  if (path.dirname(dir) !== PLUGIN_ROOT) return { ok: false, error: '路径越界' }
  if (!fs.existsSync(dir)) return { ok: false, error: '没有安装这个插件' }
  try { fs.rmSync(dir, { recursive: true, force: true }); pluginScanCache = null; return { ok: true } } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// 设置 · Chrome 设置 → 隐私和安全：清除浏览数据（只清网页侧，不动外壳自己的 localStorage）
ipcMain.handle('clear-data', async (_e, opts) => {
  const o = opts || {}
  const ses = session.defaultSession
  const out = { ok: true, cookies: 0, cache: 0 }
  try {
    if (o.cookies) { await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'websql', 'shadercache'] }); out.cookies = 1 }
    if (o.cache) { await ses.clearCache(); out.cache = 1 }
    return out
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// 设置页用：打开系统里的某个位置（下载目录 / 插件目录 / 隐私权限页）
// 白名单式，只认这几个 kind，不接受任意路径或任意 URL
// 只读：告诉界面「现在跑的到底是哪个 .app」。TCC 完全磁盘访问权限是按**进程路径**认的，
// 开发态它是 Electron.app、打包后才叫 OpenLoom —— 用户要在系统设置里找对那一个，
// 所以路径必须能从界面上看到、而不是靠猜。
ipcMain.handle('app:info', () => ({
  ok: true,
  exec: process.execPath,
  bundle: appBundlePath(),
  platform: process.platform,
  userData: app.getPath('userData'),
}))

ipcMain.handle('shell:open', async (_e, kind) => {
  const k = String(kind || '')
  try {
    if (k === 'downloads') return { ok: !(await shell.openPath(app.getPath('downloads'))) }
    if (k === 'plugins') return { ok: !(await shell.openPath(PLUGIN_ROOT)) }
    // Chrome 扩展目录（2026-10-27）：设置·扩展与插件 → 打开目录。EXT_DIR 定义在窗口创建作用域里，
    // 这里按同一路径重算，避免把 handler 挪进 createWindow
    if (k === 'extensions') return { ok: !(await shell.openPath(path.join(__dirname, 'extensions'))) }
    if (k === 'fullDiskAccess') {
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles')
      return { ok: true }
    }
    // 在访达里选中「实际在运行的这个 App 包」。
    // 为什么需要：TCC 完全磁盘访问权限的列表里，未打包时显示的是 Electron，打包后是 OpenLoom；
    // 用户按「OpenLoom」这个名字去列表里找根本找不到，而系统设置又不支持粘贴路径——
    // 唯一顺手的操作是把这个 .app 直接拖进列表，所以得先替他把它在访达里选中。
    if (k === 'appBundle') {
      const p = process.execPath || ''
      const i = p.indexOf('.app/')
      const bundle = i > 0 ? p.slice(0, i + 4) : p
      shell.showItemInFolder(bundle)
      return { ok: true, path: bundle }
    }
    if (k === 'systemSettings') {
      await shell.openExternal('x-apple.systempreferences:')
      return { ok: true }
    }
    return { ok: false, error: '未知的打开目标：' + k }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
})

// ===== Agent 控制接口（Ctrl API）=====
// 给 AI / 脚本留的「操作浏览器」接口：本机 HTTP 服务，只绑 127.0.0.1。
// 端点：GET /status · GET /screenshot · GET|POST /snapshot · POST /run
//       POST /open /little /navigate /eval /back /forward /reload /close /active /dsh /dsh-event
//       POST /handoff /takeover /owner（所有权：交还用户 → agent 动作被拦）
//       GET /tools（工具清单）· POST /mcp（MCP Streamable HTTP，给 Agent 宿主直接挂载）
// CLI：node arcctl.js help（参数与这里的端点一一对应）
// 注意：能力等同 Chrome 的 --remote-debugging-port，端口可用 MINI_ARC_CTRL_PORT 环境变量改。
// 只认「标签」= type 为 webview 的 webContents。这一道校验不是洁癖，是止血：
// 主窗口外壳自己也是一个 webContents（wcId 恒为 1），而它的 id 就排在所有 webview 前面。
// 只要不校验类型，`tabId: 1` 就能命中外壳，接着 /navigate 会把整个应用导航到外部站点、
// /eval 会在外壳里执行页面脚本 —— 表现是「窗口还在、标签全没了」，且之后 ol_open 一律无效
// （外壳已被换掉，没人再接 open-url-in-new-tab）。实测可复现，见 DESIGN.md「控制面 v4」。
function ctrlIsTabWC(wc) {
  return !!wc && !wc.isDestroyed() && wc.getType() === 'webview'
}

function ctrlFindWC(id) {
  if (id) {
    const wc = webContents.fromId(Number(id))
    return ctrlIsTabWC(wc) ? wc : null
  }
  if (activeWcId) {
    const wc = webContents.fromId(activeWcId)
    if (ctrlIsTabWC(wc)) return wc
  }
  const all = webContents.getAllWebContents().filter(ctrlIsTabWC)
  return all[0] || null
}

function ctrlTabs() {
  return webContents.getAllWebContents()
    .filter((w) => w.getType() === 'webview' && !w.isDestroyed())
    .map((w) => {
      let url = '', title = ''
      try { url = w.getURL(); title = w.getTitle() } catch (_e) { /* 销毁竞态，忽略 */ }
      return { wcId: w.id, title, url, host: w.hostWebContents === win.webContents ? 'main' : 'little', owner: ctrlOwnerOf(w).owner }
    })
}

// 统一的「找不到标签」文案：区分「id 不存在」与「id 指向的不是标签」。
// 后者最常见的就是主窗口外壳（wcId 1）—— 说清 type，调用方不必再猜。
function ctrlNoTabMsg(id) {
  if (!id) return '找不到目标标签：先调用 /status 或 ol_status 看 wcId 列表'
  const any = webContents.fromId(Number(id))
  if (any && !any.isDestroyed()) {
    return 'tabId ' + id + ' 不是标签（type=' + any.getType() + '），不能当作标签操作；请用 /status 返回的 wcId'
  }
  return '找不到标签 wcId=' + id + '（可能已关闭）；请重新获取 wcId'
}

// 外壳是否还在。主窗口被导航到外部站点后，「窗口还在」但 index.html 已经没了，
// 此时 send('open-url-in-new-tab') 是一封没人收的信 —— 旧代码照样回「✓ 已新开标签」。
function ctrlShellAlive() {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return false
  try { return /\/index\.html(\?|#|$)/.test(win.webContents.getURL() || '') } catch (_e) { return false }
}

// 开标签并**确认它真的开出来了**。返回 { ok, wcId?, url?, error? }。
// 为什么必须有这一步：外壳 createTab 是异步的，且在外壳已被导航走 / 卡住 / 崩溃时完全静默无效。
// 旧实现发完 IPC 立刻回成功，于是 agent 拿到「✓ 已新开标签」却再也找不到这个标签 —— 后续
// 每个 ol_click / ol_snapshot 都报 OL_NO_TAB，看起来像「接口坏了」，实际是标签压根没建。
async function ctrlOpenTab(url, timeoutMs) {
  if (!ctrlShellAlive()) {
    return { ok: false, error: '外壳已不在（主窗口不在 index.html 上），无法开标签' }
  }
  const before = new Set(webContents.getAllWebContents().filter(ctrlIsTabWC).map((w) => w.id))
  try { win.webContents.send('open-url-in-new-tab', url) } catch (e) { return { ok: false, error: '发送开标签请求失败：' + e.message } }
  const deadline = Date.now() + (Number(timeoutMs) || 4000)
  while (Date.now() < deadline) {
    const fresh = webContents.getAllWebContents().filter((w) => ctrlIsTabWC(w) && !before.has(w.id))
    // 只要多出一个新标签就认（外壳可能改写 URL，如扩展页收口、重定向，所以不按 URL 严格比对）
    if (fresh.length) {
      let got = ''
      try { got = fresh[0].getURL() || '' } catch (_e) { got = '' }
      return { ok: true, wcId: fresh[0].id, url: got || url }
    }
    await new Promise((r) => setTimeout(r, 60))
  }
  return { ok: false, error: '外壳在 4 秒内没有新建标签（外壳可能卡住或已失效）' }
}

function ctrlJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

function ctrlReadBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}) } catch (_e) { resolve({}) } })
  })
}

// 补全 URL：没有协议头时按外壳地址栏同一套规则（点号当域名，否则当搜索词）
function ctrlNormalizeURL(v) {
  const s = String(v || '').trim()
  if (!s) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s   // http/https/file/data/about 等已带协议头，原样放行
  if (/^(about|data|file|chrome):/i.test(s)) return s
  if (s.includes('.') && !s.includes(' ')) return 'https://' + s
  return 'https://www.bing.com/search?q=' + encodeURIComponent(s)
}

// ===== 控制面 v2（2026-10-21，借鉴 ego-lite 的三件事）=====
// ① 快照：页面压成「带 @N 引用的结构化文本」，省 token、可复用引用
// ② 批处理：POST /run 一次请求跑完整段多步 JS，helper 在主进程实现
// ③ 所有权：handoff / takeover —— 交还用户时 agent 的一切动作被硬拦
//
// 引用落地方式：snapshot 时给命中元素打 data-ol-ref="N"（页面内属性，跨轮可用），
// 每次快照用 snapId 换代清理旧属性；动作按 ref 查表 → 定位所属 frame → 执行。
// 导航/重渲染后引用会失效 → 抛 OL_REF_STALE，提示重新 snapshot（对齐 ego 语义）。

let ctrlSnapSeq = 0
const ctrlSnaps = new Map()      // wcId -> { id, refs: [{ref, role, name, backendDOMNodeId, frameId}] }
const ctrlTabOwners = new Map()  // wcId -> { owner: 'agent'|'user', since, note }

function ctrlErr(code, message) {
  const e = new Error(message)
  e.error_code = code
  return e
}

// ===== CDP 层（2026-11-06）=====
// 为什么主进程要亲自挂 DevTools：页面侧的 DOM 递归有三个绕不过去的天花板 ——
// ① 看不见 Shadow DOM（所有现代组件库都靠它）；② dispatchEvent 合成的 MouseEvent
//    isTrusted=false，Google 系与部分银行站点会静默拒绝；③ alert/confirm 一出，
//    页面 JS 线程阻塞，executeJavaScript 只能超时，agent 根本不知道发生了什么。
// CDP 三个都能解：Accessibility 域给的是浏览器自己算好的无障碍树（穿透 shadow，
// 且带「角色 + 可读名」而不是标签名与 class）；Input 域发的是真事件；Page 域能拿到
// javascriptDialogOpening 并从外部关掉对话框。
//
// 代价：每个 webContents 同时只能有一个 debugger 附着。所以这里按需 attach、
// 用完不急着 detach（反复 attach/detach 会让 DevTools 侧反复重建会话），
// 页面销毁时自动清掉。附着期间开真 DevTools 会失败 —— 这是可接受的取舍。

const cdpSessions = new Map()   // wcId -> { wc, dialogs: [] }

/** 拿（必要时建立）目标 webContents 的 CDP 会话 */
function cdpSession(wc) {
  if (!wc || wc.isDestroyed()) throw ctrlErr('OL_NO_TAB', '目标页面已关闭')
  const hit = cdpSessions.get(wc.id)
  if (hit) return hit
  const sess = { wc, dialogs: [], waiters: [], attachedAt: Date.now() }
  try {
    wc.debugger.attach('1.3')
  } catch (e) {
    // 已经附着过（上一次没清干净）也算可用；真失败才抛
    if (!wc.debugger.isAttached()) throw ctrlErr('OL_CDP_FAILED', '无法连接页面调试通道：' + String((e && e.message) || e))
  }
  // 对话框：页面里的 alert/confirm/prompt 会把 JS 线程卡住，连 AX 树都取不到。
  // 所以这里不但要记下来，还要立刻判断「有没有人打算处理」——见 ctrlDlgPolicy。
  wc.debugger.on('message', (_ev, method, params, sessionId) => {
    // 网络旁听（2026-11-18）：只读，转给 netOnEvent 分发。放在最前面是因为它的事件量最大，
    // 且与下面那些「一次性状态变化」互不相干，不该被对话框策略拖住。
    if (method.indexOf('Network.') === 0) {
      try { netOnEvent(wc, method, params) } catch (_e1) { /* 旁听失败不能影响页面本身 */ }
      return
    }
    if (method === 'Page.javascriptDialogOpening') {
      sess.dialogs.push({ type: params.type, message: params.message, at: Date.now(), url: params.url })
      // 唤醒所有在等「输入事件有没有触发对话框」的调用方
      const ws = sess.waiters.splice(0)
      for (const w of ws) { try { w() } catch (_e) {} }
      cdpApplyDialogPolicy(wc, sess, params)
    } else if (method === 'Page.javascriptDialogClosed') {
      sess.dialogs.shift()
    } else if (method === 'Inspector.detached') {
      // 页面侧主动断开（导航到新文档极少见，但真 DevTools 抢附着时会）
      cdpSessions.delete(wc.id)
    }
  })
  wc.once('destroyed', () => cdpSessions.delete(wc.id))
  cdpSessions.set(wc.id, sess)
  return sess
}

/** 发一条 CDP 命令；页面被对话框卡住时给出明确错误而不是无声超时 */
async function cdpSend(wc, method, params) {
  const sess = cdpSession(wc)
  if (!wc.debugger.isAttached()) throw ctrlErr('OL_CDP_FAILED', '页面调试通道已断开：重新调用一次即可重连')
  // 对话框未处理时，浏览器会把除 handleJavaScriptDialog 之外的命令**永久挂起**
  // （不是报错，是永远不 resolve）。所以这里必须先拦，否则 agent 只会看到一次
  // 莫名其妙的超时，完全不知道页面在等它关对话框。
  if (sess.dialogs.length && !/handleJavaScriptDialog/i.test(method)) {
    const d = sess.dialogs[0]
    throw ctrlErr('OL_DIALOG_OPEN', '页面弹出 ' + d.type + ' 对话框：「' + String(d.message || '').slice(0, 120) +
      '」。它卡住了页面，先用 ol_dialog 处理（accept / dismiss）再继续。')
  }
  try {
    return await wc.debugger.sendCommand(method, params || undefined)
  } catch (e) {
    throw ctrlErr('OL_CDP_FAILED', method + ' 失败：' + String((e && e.message) || e))
  }
}

/**
 * 发输入事件（鼠标/键盘）。
 * 单独一套的原因：页面在输入事件里调 alert()/confirm() 时，**这条 CDP 命令自己也会挂住**
 * —— 事件已经送达，但浏览器不再回执。如果照常 await，agent 点一下弹确认框的按钮就永远
 * 拿不到返回。所以这里和「对话框打开」事件赛跑：先到哪个算哪个，最多等 1.2 秒。
 * 正常点击是 10ms 级别，只有真触发对话框时才会走到这个兜底。
 */
async function cdpSendInput(wc, method, params) {
  const sess = cdpSession(wc)
  const base = sess.dialogs.length
  const send = cdpSend(wc, method, params)
  let timer = null
  let waiter = null
  const racer = new Promise((resolve) => {
    waiter = () => { if (sess.dialogs.length > base) resolve('dialog') }
    sess.waiters.push(waiter)
    send.then(() => resolve('ok'), () => resolve('ok'))
    timer = setTimeout(() => resolve('timeout'), 1200)
  })
  const first = await racer
  // 无论哪个分支先到，都要把定时器和等待者摘掉 —— 不摘的话每次点击都会
  // 留一个 1.2 秒定时器和一个已结算的闭包，长会话里会慢慢堆起来。
  if (timer) clearTimeout(timer)
  if (waiter) {
    const i = sess.waiters.indexOf(waiter)
    if (i >= 0) sess.waiters.splice(i, 1)
  }
  if (first === 'dialog') {
    // 事件已送达，别让 sendCommand 的 promise 拖住调用方
    send.catch(() => {})
    return { interrupted: true }
  }
  await send
  return { interrupted: false }
}

/** 打开 Page 域并按需开无障碍树（Accessibility.enable 幂等，重复调无副作用但会多一次往返） */
async function cdpPrepare(wc, needA11y) {
  const sess = cdpSession(wc)
  if (!sess.pageReady) {
    await cdpSend(wc, 'Page.enable')
    sess.pageReady = true
  }
  if (needA11y && !sess.a11yReady) {
    await cdpSend(wc, 'Accessibility.enable')
    sess.a11yReady = true
  }
  return sess
}

// —— 对话框策略 ——
// 默认 accept（等价于人点「确定」）：一个 agent 工具如果弹了 alert 就永久卡死，
// 那是比多点一次「确定」糟糕得多的失败模式。confirm 的取消语义不是靠这个决定，
// 而是靠 ol_dialog 显式传 accept:false —— 这里的自动放行只为「别把页面焊死」。
// 注意：只有 agent 明确开启 ol_dialog 的等待模式时才不自动处理。
function cdpApplyDialogPolicy(wc, sess, params) {
  const policy = sess.dialogPolicy || 'auto-accept'
  if (policy === 'manual') return            // 交给 agent 用 ol_dialog 处理
  setTimeout(() => {
    wc.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: policy !== 'auto-dismiss' }).catch(() => {})
  }, 0)
}

/** 列出当前挂起的对话框 */
function cdpDialogs(wc) {
  const sess = cdpSessions.get(wc.id)
  return sess ? sess.dialogs.slice() : []
}

/** 处理对话框（accept / dismiss，prompt 可带 promptText） */
async function ctrlDialog(wc, accept, promptText) {
  const sess = cdpSession(wc)
  const d = sess.dialogs[0]
  const params = { accept: !!accept }
  if (promptText != null) params.promptText = String(promptText)
  await wc.debugger.sendCommand('Page.handleJavaScriptDialog', params).catch((e) => {
    throw ctrlErr('OL_NO_DIALOG', '没有可处理的对话框：' + String((e && e.message) || e))
  })
  return { handled: true, type: d ? d.type : 'unknown', message: d ? d.message : '', accepted: !!accept }
}

/** 让指定标签切换对话框策略（auto-accept / auto-dismiss / manual） */
function ctrlSetDialogPolicy(wc, policy) {
  const p = ['auto-accept', 'auto-dismiss', 'manual'].indexOf(String(policy)) >= 0 ? String(policy) : 'auto-accept'
  const sess = cdpSession(wc)
  sess.dialogPolicy = p
  return p
}

function ctrlOwnerOf(wc) {
  const o = ctrlTabOwners.get(wc.id)
  return o && o.owner ? o : { owner: 'agent', since: 0, note: '' }
}

function ctrlSetOwner(wc, owner, note) {
  const rec = { owner, since: Date.now(), note: String(note || '') }
  ctrlTabOwners.set(wc.id, rec)
  try { wc.once('destroyed', () => { ctrlTabOwners.delete(wc.id); ctrlSnaps.delete(wc.id) }) } catch (_e) {}
  return rec
}

// 所有权闸门：标签交还用户后，agent 的读写动作一律拦（对齐 ego 的 handOff 语义）
function ctrlAssertAgent(wc, action) {
  if (ctrlOwnerOf(wc).owner === 'user') {
    throw ctrlErr('OL_TAB_HANDED_OFF',
      `标签已交还用户（${action} 被拦截）：等用户在页面上操作完成，再调用 takeover 收回控制权`)
  }
}

// ===== 快照：无障碍树（2026-11-06 换代）=====
// 上一版是在页面里递归 document.body 自己判「哪些元素可交互」。三个问题实测确认：
//   ① Shadow DOM 完全看不见（一个含 3 个 shadow 控件的页面只输出 1 行）；
//   ② 输出里混着标签名与 class 这类实现细节，Bing 首页 92 个控件要 9822 字符；
//   ③ 自己判「可交互」永远比浏览器判得差 —— 自定义控件、ARIA 组合控件全凭猜。
// 现在换成 CDP 的 Accessibility 域：浏览器本来就要为读屏软件算这棵树，
// 穿透 shadow、角色与可读名都是规范算好的。同一页面 162 个控件只要 4662 字符。
//
// 引用（@N）绑定的是 backendDOMNodeId —— 不是往元素上打 data-ol-ref 属性。
// 这一条很关键：打属性会改页面 DOM，页面自己的框架重渲染一次就抹掉了，
// 而且和页面自己的属性空间打架；backendDOMNodeId 是浏览器内部编号，
// 不碰 DOM，能被 DOM.getBoxModel / DOM.resolveNode 直接消费。

// 这些角色是结构噪声：读屏软件会跳过，agent 也不需要
const AX_SKIP_ROLES = new Set([
  'none', 'generic', 'StaticText', 'InlineTextBox', 'LineBreak', 'paragraph',
  'RootWebArea', 'Ignored', 'Splitter', 'LineBreak',
])

// 这些角色才值得给引用号（能点、能填、能读）。
// 其余角色照样出现在树里，只是不带 @N —— 它们的价值是「说明结构」，
// 比如 role=list / navigation / form 告诉你这一堆控件属于同一组。
const AX_REF_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'combobox', 'listbox', 'searchbox', 'textbox', 'slider',
  'spinbutton', 'treeitem', 'gridcell', 'columnheader', 'rowheader', 'heading', 'image',
  'disclosuretriangle', 'popupbutton', 'togglebutton',
])

/** 从 AX 节点上读一个属性（properties 是 [{name, value:{value}}]） */
function axProp(node, name) {
  const p = (node.properties || []).find((x) => x && x.name === name)
  if (!p || !p.value) return undefined
  return p.value.value
}

/** 把 AX 节点压成一行文本；不需要的返回 '' */
function axLine(node) {
  const role = node.role && node.role.value
  if (!role || AX_SKIP_ROLES.has(role)) return ''
  if (node.ignored) return ''
  const name = String((node.name && node.name.value) || '').replace(/\s+/g, ' ').trim()
  const desc = String((node.description && node.description.value) || '').replace(/\s+/g, ' ').trim()
  // 没有名字的容器（role=list / navigation / form）只保留角色，用来说明结构
  if (!name && !desc) return role === 'generic' ? '' : '[' + role + ']'
  const bits = ['[' + role + ']']
  if (name) bits.push('"' + (name.length > 90 ? name.slice(0, 90) + '…' : name) + '"')
  if (desc && desc !== name) bits.push('(' + (desc.length > 60 ? desc.slice(0, 60) + '…' : desc) + ')')
  // 状态只报「影响操作」的那几个，别把整份 properties 倒出来
  const val = node.value && node.value.value
  if (val != null && String(val) !== '' && String(val) !== name) bits.push('value="' + String(val).slice(0, 40) + '"')
  if (axProp(node, 'disabled')) bits.push('disabled')
  if (axProp(node, 'checked') === true || axProp(node, 'checked') === 'true') bits.push('checked')
  if (axProp(node, 'expanded') === false || axProp(node, 'expanded') === 'false') bits.push('collapsed')
  if (axProp(node, 'required')) bits.push('required')
  if (axProp(node, 'invalid') && axProp(node, 'invalid') !== 'false') bits.push('invalid')
  if (axProp(node, 'focused')) bits.push('focused')
  if (axProp(node, 'selected')) bits.push('selected')
  return bits.join(' ')
}

/** 取一棵 frame 的完整 AX 树（含 shadow DOM） */
async function cdpAxTree(wc, frameId) {
  const params = frameId ? { frameId } : undefined
  const r = await cdpSend(wc, 'Accessibility.getFullAXTree', params)
  return (r && r.nodes) || []
}

/** 取全部 frame id（主 frame 在前）；用于逐 frame 取树 */
async function cdpFrameIds(wc) {
  await cdpPrepare(wc, false)
  const r = await cdpSend(wc, 'Page.getFrameTree')
  const out = []
  const walk = (ft) => {
    if (!ft) return
    if (ft.frame && ft.frame.id) out.push({ id: ft.frame.id, url: (ft.frame.url || '').slice(0, 120) })
    for (const c of (ft.childFrames || [])) walk(c)
  }
  walk(r && r.frameTree)
  return out
}

/**
 * 生成快照：逐 frame 取 AX 树 → 合并编号 → 文本 + 引用表。
 * 逐 frame 是必须的：Accessibility.getFullAXTree 不带 frameId 只回主 frame，
 * iframe 里的控件一个都拿不到（实测 childFrame 里的按钮在主 frame 树里数量为 0）。
 */
async function ctrlSnapshotData(wc, opts) {
  const o = opts || {}
  ctrlAssertAgent(wc, '页面快照')
  const maxLines = Math.max(20, Math.min(Number(o.maxLines) || 200, 800))
  await cdpPrepare(wc, true)
  const snapId = 'ol-' + Date.now().toString(36) + '-' + (++ctrlSnapSeq)
  let url = '', title = ''
  try { url = wc.getURL(); title = wc.getTitle() } catch (_e) {}

  const frames = await cdpFrameIds(wc)
  // 没有标题的页面（data: URL、空白页）getTitle() 会原样回 URL —— 那串能有几千字符，
  // 直接塞进快照等于让 agent 为一行噪声付 token。标题只留短的一份。
  const shownTitle = (!title || title === url || title.length > 120) ? '(untitled)' : title
  const shownUrl = url.length > 300 ? url.slice(0, 300) + '…' : url
  const lines = ['Page: ' + shownTitle, 'URL: ' + shownUrl]
  const refs = []
  let ref = 1

  for (let fi = 0; fi < frames.length; fi++) {
    const f = frames[fi]
    if (lines.length >= maxLines) break
    let nodes = []
    try { nodes = await cdpAxTree(wc, fi === 0 ? null : f.id) } catch (_e) { continue }
    if (fi > 0) lines.push('', '── frame: ' + (f.url || '(inline)') + ' ──')
    for (const n of nodes) {
      if (lines.length >= maxLines) break
      const role = n.role && n.role.value
      if (!role || AX_SKIP_ROLES.has(role) || n.ignored) continue
      const line = axLine(n)
      if (!line) continue
      // 只有值得操作的节点才拿引用号；纯结构节点照常输出，不带 @N
      if (AX_REF_ROLES.has(role) && n.backendDOMNodeId) {
        const r = ref++
        refs.push({
          ref: r,
          role: role,
          name: String((n.name && n.name.value) || '').replace(/\s+/g, ' ').trim().slice(0, 90),
          backendDOMNodeId: n.backendDOMNodeId,
          frameId: f.id,
        })
        lines.push('@' + r + ' ' + line)
      } else {
        lines.push('  ' + line)
      }
    }
  }

  const truncated = lines.length >= maxLines
  if (truncated) lines.push('', '…（已截断：还有内容未列出，可用 maxLines 调大或滚到目标区域再快照）')
  ctrlSnaps.set(wc.id, { id: snapId, refs: refs, ts: Date.now() })
  return {
    id: snapId, url, title, frames: frames.length, refs: refs.length,
    truncated, text: lines.join('\n'), snapRefs: refs,
  }
}

/** 按 @N 取引用记录 */
function ctrlResolveRef(wc, ref) {
  const reg = ctrlSnaps.get(wc.id)
  if (!reg) throw ctrlErr('OL_NEED_SNAPSHOT', '还没有快照：先调用 snapshot() 拿到 @N 引用')
  const key = String(ref == null ? '' : ref).replace(/^@/, '')
  const hit = reg.refs.find((r) => String(r.ref) === key)
  if (!hit) throw ctrlErr('OL_REF_STALE', '引用 @' + key + ' 不在本次快照里：页面可能已变化，请重新 snapshot()')
  return hit
}

/**
 * 引用还活着吗？死了就按「角色 + 可读名」在最新 AX 树里自愈重找。
 * 这一条是这版最省往返的设计：页面重渲染一次并不会改变「那个叫 Sign in 的按钮」，
 * 但 backendDOMNodeId 会变。要求 agent 整页重来，是把浏览器内部实现细节
 * 泄漏到了使用成本上。
 */
async function ctrlResolveRefLive(wc, ref) {
  const hit = ctrlResolveRef(wc, ref)
  const alive = await cdpNodeAlive(wc, hit.backendDOMNodeId)
  if (alive) return hit
  // 自愈：重新取一次树，按 role + name 找
  const frames = await cdpFrameIds(wc)
  const matches = []
  for (const f of frames) {
    let nodes = []
    try { nodes = await cdpAxTree(wc, f.id === frames[0].id ? null : f.id) } catch (_e) { continue }
    for (const n of nodes) {
      const role = n.role && n.role.value
      if (role !== hit.role || !n.backendDOMNodeId) continue
      const nm = String((n.name && n.name.value) || '').replace(/\s+/g, ' ').trim().slice(0, 90)
      if (nm !== hit.name) continue
      matches.push({ ref: hit.ref, role: role, name: nm, backendDOMNodeId: n.backendDOMNodeId, frameId: f.id })
    }
  }
  if (matches.length === 1) {
    const reg = ctrlSnaps.get(wc.id)
    const i = reg ? reg.refs.findIndex((r) => String(r.ref) === String(hit.ref)) : -1
    if (i >= 0) reg.refs[i] = matches[0]
    return matches[0]
  }
  throw ctrlErr('OL_REF_STALE', '引用 @' + String(ref).replace(/^@/, '') +
    '（' + hit.role + (hit.name ? ' "' + hit.name + '"' : '') + '）已失效' +
    (matches.length > 1 ? '：页面上有 ' + matches.length + ' 个同名同类元素，无法确定是哪一个' : '') +
    ' —— 请重新 snapshot()')
}

/** backendDOMNodeId 现在还指向一个活着的、可见的元素吗 */
async function cdpNodeAlive(wc, backendDOMNodeId) {
  if (!backendDOMNodeId) return false
  try {
    const q = await cdpSend(wc, 'DOM.getContentQuads', { backendNodeId: backendDOMNodeId })
    const quads = (q && q.quads) || []
    return quads.length > 0
  } catch (_e) {
    return false   // 节点已从 DOM 里消失，CDP 会报 "Could not find node with given id"
  }
}

/** 按引用/选择器拿到 backendDOMNodeId（CSS 选择器走主 frame，兼容老用法） */
async function cdpBackendOf(wc, target) {
  const s = String(target == null ? '' : target).trim()
  if (/^@?\d+$/.test(s)) {
    const hit = await ctrlResolveRefLive(wc, s)
    return { backendDOMNodeId: hit.backendDOMNodeId, label: '@' + hit.ref, meta: hit }
  }
  if (!s) throw ctrlErr('OL_BAD_TARGET', '缺少目标：传 @N 引用或 CSS 选择器')
  await cdpSend(wc, 'DOM.enable')
  // 选择器只在主 frame 里查：document.querySelector 本来也不跨 frame，
  // 想要跨 frame 必须走 @N（那是 AX 树给的，逐 frame 都在）
  const doc = await cdpSend(wc, 'DOM.getDocument', { depth: 0 })
  let node = null
  try {
    const r = await cdpSend(wc, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector: s })
    if (r && r.nodeId) node = r
  } catch (_e) { node = null }
  if (!node) throw ctrlErr('OL_NOT_FOUND', '页面上找不到 ' + JSON.stringify(s) + '（CSS 选择器只在主 frame 里查；@N 才能跨 frame）')
  const d = await cdpSend(wc, 'DOM.describeNode', { nodeId: node.nodeId })
  return { backendDOMNodeId: d.node.backendNodeId, label: s, meta: null }
}

/** 元素中心点（主 frame 视口坐标 —— iframe 内节点由 DOM.getBoxModel 换算好） */
async function cdpCenterOf(wc, backendDOMNodeId) {
  await cdpSend(wc, 'DOM.enable')
  const q = await cdpSend(wc, 'DOM.getContentQuads', { backendNodeId: backendDOMNodeId })
  const quads = (q && q.quads) || []
  if (!quads.length) throw ctrlErr('OL_REF_STALE', '引用的目标不在屏幕上（可能已隐藏或滚出视口）')
  const quad = quads[0]
  return { x: (quad[0] + quad[4]) / 2, y: (quad[1] + quad[5]) / 2, quad: quad }
}

/** 把元素滚到视口中央再返回中心点（避免点击落在被裁掉的区域） */
async function cdpScrollAndCenter(wc, backendDOMNodeId) {
  await cdpSend(wc, 'DOM.enable')
  try {
    await cdpSend(wc, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: backendDOMNodeId })
  } catch (_e) { /* 已经在视口里时这条会报错，忽略 */ }
  return cdpCenterOf(wc, backendDOMNodeId)
}

/** 点击：CDP 真事件（isTrusted=true）。合成事件在 Google 系与部分银行站点会被静默拒绝 */
async function ctrlClick(wc, ref) {
  ctrlAssertAgent(wc, '点击')
  const t = await cdpBackendOf(wc, ref)
  const pos = await cdpScrollAndCenter(wc, t.backendDOMNodeId)
  // 用鼠标事件序列而不是 Input.dispatchMouseEvent 的 clickCount 技巧：
  // mousePressed/mouseReleased 各一次，浏览器自己合成 click —— 这样 hover、
  // :active、pointerdown 各个状态都会正常走一遍。
  await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y, button: 'none' })
  await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 })
  await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 })
  // 点出来的对话框：自动策略通常是「直接确认」，但 agent 得知道它发生过 ——
  // 否则页面莫名其妙跳转/清空，看起来像点错了。
  const dlg = cdpDialogs(wc)[0]
  return {
    clicked: t.label,
    role: t.meta ? t.meta.role : null,
    name: t.meta ? t.meta.name : '',
    trusted: true,
    at: { x: Math.round(pos.x), y: Math.round(pos.y) },
    dialog: dlg ? { type: dlg.type, message: String(dlg.message || '').slice(0, 200) } : null,
  }
}

/** 填写：先把焦点点进去（有些站点只在真实 focus 后才渲染输入框），再 Input.insertText */
async function ctrlFill(wc, ref, value, submit) {
  ctrlAssertAgent(wc, '填写')
  const t = await cdpBackendOf(wc, ref)
  const text = String(value == null ? '' : value)
  const pos = await cdpScrollAndCenter(wc, t.backendDOMNodeId)
  // 先点一下：让页面自己把焦点放进去。直接 focus() 在自定义控件里常常无效
  await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 })
  await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 })
  // 清空原值：不能靠「⌘A + Backspace」—— modifiers:4 在 macOS 上不是 Command，
  // 实测选不中任何东西，结果新值被拼在老值后面（"PREEXISTING" 变 "PREEXISTINGNEW"）。
  // CDP 的 commands:['selectAll'] 是编辑命令，跨平台语义一致，不依赖修饰键映射。
  await cdpSendInput(wc, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', commands: ['selectAll'] })
  await cdpSendInput(wc, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA' })
  await cdpSendInput(wc, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
  await cdpSendInput(wc, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
  if (text) {
    // insertText 走的是「输入法提交」这条路径，中文不会被当成一串独立的按键
    await cdpSendInput(wc, 'Input.insertText', { text: text })
  }
  if (submit) {
    await cdpSendInput(wc, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' })
    await cdpSendInput(wc, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  }
  return {
    filled: t.label,
    role: t.meta ? t.meta.role : null,
    value: text,
    trusted: true,
    submitted: !!submit,
  }
}

/** 按键：焦点给到目标（有的话），然后发真键盘事件 */
async function ctrlPress(wc, ref, key) {
  ctrlAssertAgent(wc, '按键')
  if (ref != null && String(ref) !== '') {
    const t = await cdpBackendOf(wc, ref)
    const pos = await cdpScrollAndCenter(wc, t.backendDOMNodeId)
    await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 })
    await cdpSendInput(wc, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 })
  }
  const m = CDP_KEYS[String(key || 'Enter')] || CDP_KEYS.Enter
  await cdpSendInput(wc, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, m))
  await cdpSendInput(wc, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, m))
  return { pressed: String(key || 'Enter'), trusted: true }
}

/** CDP 需要的键描述（key / code / windowsVirtualKeyCode） */
const CDP_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
  Return: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
  Esc: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 },
  Up: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 },
  Down: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ' },
}

/** 读取目标文本（@N 与 CSS 选择器都走 CDP；空目标读整页正文） */
async function ctrlText(wc, ref) {
  ctrlAssertAgent(wc, '读文本')
  if (ref == null || String(ref).trim() === '') {
    const r = await cdpSend(wc, 'Runtime.evaluate', {
      expression: '(document.body && document.body.innerText || "").slice(0, 8000)',
      returnByValue: true,
    })
    return String((r && r.result && r.result.value) || '')
  }
  const t = await cdpBackendOf(wc, ref)
  const obj = await cdpSend(wc, 'DOM.resolveNode', { backendNodeId: t.backendDOMNodeId })
  const r = await cdpSend(wc, 'Runtime.callFunctionOn', {
    objectId: obj.object.objectId,
    functionDeclaration: 'function(){ return String(this.innerText || this.textContent || this.value || "").slice(0, 8000) }',
    returnByValue: true,
  })
  const val = String((r && r.result && r.result.value) || '')
  if (val) return val
  // shadow 里的自定义控件 innerText 常常是空的（文字由组件自己画），
  // 这时候退回无障碍名 —— 那本来就是 agent 想读的东西
  if (t.meta && t.meta.name) return t.meta.name
  const d = await cdpSend(wc, 'DOM.describeNode', { backendNodeId: t.backendDOMNodeId })
  const nm = (d && d.node && d.node.nodeName) || ''
  return nm ? '(' + nm.toLowerCase() + ' 无可读文本)' : ''
}

/** 等页面出现某条件（选择器或文本）。先用 CDP 求值，比逐次 executeJavaScript 稳 */
async function ctrlWaitFor(wc, cond, opts) {
  ctrlAssertAgent(wc, '等待页面')
  const o = opts || {}
  const timeout = Math.min(Number(o.timeout) || 15000, 120000)
  const interval = Math.max(100, Number(o.interval) || 250)
  const c = String(cond)
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    let ok = false
    try {
      const r = await cdpSend(wc, 'Runtime.evaluate', {
        expression: '(function(){var s=' + JSON.stringify(c) + ';try{if(document.querySelector(s))return true}catch(e){}' +
          'var t=document.body?String(document.body.innerText||""):"";return t.indexOf(s)!==-1})()',
        returnByValue: true,
      })
      ok = !!(r && r.result && r.result.value)
    } catch (_e) { /* 导航中：下一轮再试 */ }
    if (ok) return { matched: c, ms: timeout - (deadline - Date.now()) }
    await new Promise((r) => setTimeout(r, interval))
  }
  throw ctrlErr('OL_TIMEOUT', '等待超时（' + timeout + 'ms）：页面里没出现 ' + JSON.stringify(c))
}

/** /run 批处理的 helper 面：全部在主进程实现，脚本里直接当函数用 */
function ctrlRunHelpers(wc, logs) {
  const safe = (v) => { try { return JSON.stringify(v) } catch (_e) { return String(v) } }
  return {
    snapshot: (opts) => ctrlSnapshotData(wc, opts),
    click: (ref) => ctrlClick(wc, ref),
    fill: (ref, value, submit) => ctrlFill(wc, ref, value, submit),
    press: (ref, key) => ctrlPress(wc, ref, key),
    text: (ref) => ctrlText(wc, ref),
    evalJs: (code) => {
      ctrlAssertAgent(wc, '页面脚本')
      return wc.executeJavaScript(String(code), true)
    },
    nav: async (url) => {
      ctrlAssertAgent(wc, '跳转')
      const u = ctrlNormalizeURL(url)
      await wc.loadURL(u)
      return u
    },
    back: async () => {
      ctrlAssertAgent(wc, '后退')
      if (wc.navigationHistory.canGoBack()) wc.goBack()
      return wc.getURL()
    },
    reload: async () => {
      ctrlAssertAgent(wc, '刷新')
      wc.reload()
      return true
    },
    wait: (ms) => new Promise((r) => setTimeout(r, Math.min(Math.max(Number(ms) || 0, 0), 30000))),
    waitFor: (cond, opts) => ctrlWaitFor(wc, cond, opts),
    dialog: (accept, promptText) => ctrlDialog(wc, accept, promptText),
    dialogs: () => cdpDialogs(wc),
    tabs: () => ctrlTabs(),
    log: (...args) => { logs.push(args.map((a) => (typeof a === 'string' ? a : safe(a))).join(' ')) },
  }
}

// ===== 控制面 → MCP 工具面（2026-10-21）=====
// 让 Agent 宿主（dsh / Claude / Cursor 任何 MCP 客户端）把 OpenLoom 当成一个 MCP server
// 直接挂上，不用写 skill、不用记 HTTP 端点。
//   GET  /tools → 裸工具清单（给人看、给非 MCP 调用方发现能力）
//   POST /mcp   → JSON-RPC 2.0（MCP Streamable HTTP：initialize / tools/list / tools/call / ping）
//   GET  /mcp   → 405（不提供服务端推送流，客户端按规范自动降级，SDK 已实测接受）
// 会话：initialize 回 Mcp-Session-Id；后续请求宽松接受（App 重启后旧 id 也不会卡死客户端）。
const MCP_PROTOCOL_VERSION = '2025-06-18'
// 我们只用到 tools/*，这几个版本的这部分语义一致，客户端报哪个就回哪个（规范要求：支持即原样回）
const MCP_KNOWN_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07']
const MCP_SERVER_INFO = { name: 'openloom', title: 'OpenLoom 浏览器控制面', version: '2.0.0' }
const MCP_INSTRUCTIONS = [
  'OpenLoom 是一个可编程浏览器。下面的工具就是「操作这个浏览器」的遥控器。',
  '推荐工作流：ol_status 确认目标标签 → ol_snapshot 拿到带 @N 引用的页面结构 → 用 ol_click / ol_fill 按 @N 操作 → ol_snapshot 或 ol_text 校验结果。',
  '多步任务优先用 ol_run：一次请求跑完整段脚本（内部可用 snapshot/click/fill/text/waitFor/wait/nav 等 helper），比逐个工具调用省往返、也更容易做「操作后等待再校验」。',
  '注意：@N 引用属于「某一次快照」，页面跳转或重渲染后即失效，会报 OL_REF_STALE —— 重新 ol_snapshot 即可。',
  '标签交还给用户时调用 ol_handoff：之后 agent 的一切读写都会被拦（OL_TAB_HANDED_OFF），等用户处理完再 ol_takeover 收回。',
  '除了操作网页，本机插件也会贡献工具（统一走同一套工具面，名字带 ol_ 前缀，见 tools/list）。例如 ol_dsh_board 读本机 DeepSeek Harness 的会话任务与今日用量 —— 它跟浏览器标签是两件事，问「之前那件事做到哪了」先看它。',
].join('\n')

// ===== 插件工具面（契约 v2，2026-10-26）=====
// 一条管道接所有插件：插件在 manifest 里声明 tools → 外壳 registry（plugins/registry.js）
// 摊平成 [{ name:'ol_dsh_board', description, inputSchema }] → 这里取索引、转发调用。
//   GET  /tools            → 内置 + 插件工具全量
//   POST /mcp tools/call   → 名字不在内置里就派给插件
//   POST /tool             → 非 MCP 调用方（arcctl / 脚本）的直连口子
// 缓存 3s：tools/list 会被反复调用，但插件启停要能很快反映出来
let pluginToolCache = { t: 0, list: [] }
async function pluginToolDefs(force) {
  if (!force && Date.now() - pluginToolCache.t < 3000) return pluginToolCache.list
  if (!win || win.isDestroyed()) return pluginToolCache.list
  let list = []
  try {
    const r = await win.webContents.executeJavaScript('window.__olToolIndex ? window.__olToolIndex() : []', true)
    if (Array.isArray(r)) list = r
  } catch (_e) { /* 外壳还没跑起来 / 正在恢复：退回上次的清单，别让 tools/list 整个失败 */ }
  pluginToolCache = { t: Date.now(), list }
  return list
}
/** 调用插件工具。插件侧任何异常都已收敛成 { ok:false, error_code }，这里只负责翻译成 ctrlErr */
async function pluginToolCall(name, args) {
  if (!win || win.isDestroyed()) throw ctrlErr('OL_NO_WIN', '主窗口未就绪')
  const code = 'window.__olToolCall ? window.__olToolCall(' + JSON.stringify(String(name)) + ',' +
    JSON.stringify(args || {}) + ') : { ok:false, error:"外壳未就绪", error_code:"OL_SHELL_NOT_READY" }'
  const r = await win.webContents.executeJavaScript(code, true)
  if (!r || !r.ok) throw ctrlErr((r && r.error_code) || 'OL_TOOL_FAILED', (r && r.error) || '插件工具调用失败')
  return r.result === undefined ? null : r.result
}

async function mcpToolDefs() {
  const tabId = { type: 'number', description: '目标标签的 wcId（ol_status 可查）。省略则用当前活动标签' }
  const target = { type: 'string', description: '快照里的 @N 引用（如 "@3"），或 CSS 选择器（如 "#submit"）' }
  const builtin = [
    {
      name: 'ol_status',
      description: '列出 OpenLoom 所有标签（wcId / 标题 / URL / 所在窗口 / 所有权 owner）。做任何操作前先调它确认目标和 tabId。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'ol_snapshot',
      description: '把当前页面压成带 @N 引用的结构化文本，来源是浏览器的无障碍树（穿透 Shadow DOM、含全部 iframe、只保留「角色 + 可读名 + 影响操作的状态」），比读 HTML 省一半以上 token 且信息更全。返回的 @N 可直接用于 ol_click / ol_fill / ol_text。引用失效会自动按「角色 + 名字」重找；实在找不到才要求重新快照。',
      inputSchema: { type: 'object', properties: { tabId, maxLines: { type: 'number', description: '最多多少行，默认 200，上限 800' } }, additionalProperties: false },
    },
    {
      name: 'ol_run',
      description: '⭐ 首选：一次请求跑完整段多步 JS。脚本内直接可用 helper（全部 async，需要 await）：snapshot() / click(target) / fill(target,value,submit?) / press(target,key) / text(target?) / waitFor(cond,{timeout}) / wait(ms) / dialog(accept?,promptText?) / dialogs() / nav(url) / back() / reload() / evalJs(code) / tabs() / log(...)。用 return 返回结果。示例：`const s = await snapshot(); await click("@3"); await waitFor("#done"); return await text("#done")`',
      inputSchema: { type: 'object', properties: { code: { type: 'string', description: '脚本体（AsyncFunction 的函数体，用 return 返回结果）' }, tabId }, required: ['code'], additionalProperties: false },
    },
    {
      name: 'ol_open',
      description: '在主窗口新开一个标签并加载 URL（不改变当前标签）。',
      inputSchema: { type: 'object', properties: { url: { type: 'string', description: '完整 URL，或域名，或搜索词' } }, required: ['url'], additionalProperties: false },
    },
    {
      name: 'ol_navigate',
      description: '让目标标签跳转到 URL（会清掉已有快照引用）。',
      inputSchema: { type: 'object', properties: { url: { type: 'string', description: '完整 URL，或域名，或搜索词' }, tabId }, required: ['url'], additionalProperties: false },
    },
    {
      name: 'ol_click',
      description: '点击元素（@N 引用或 CSS 选择器，@N 可跨 iframe）。发的是浏览器级真实鼠标事件（isTrusted=true），Google 系等校验可信事件的站点同样生效。点击前会自动把元素滚进视口。',
      inputSchema: { type: 'object', properties: { target, tabId }, required: ['target'], additionalProperties: false },
    },
    {
      name: 'ol_fill',
      description: '给输入框/文本域填值（@N 引用或 CSS 选择器）。会先点进输入框拿到真实焦点、清空原值，再走输入法提交路径写入 —— 中文不会被拆成独立按键，前端框架也按真人输入接收。submit=true 时填完直接回车提交。',
      inputSchema: { type: 'object', properties: { target, value: { type: 'string', description: '要填入的文本' }, submit: { type: 'boolean', description: '填完是否回车提交，默认 false' }, tabId }, required: ['target', 'value'], additionalProperties: false },
    },
    {
      name: 'ol_text',
      description: '读文本：给 target 读该元素可见文本（Shadow DOM 里的自定义控件若自身没有文本，会退回它的无障碍名），不给 target 读整页正文。截断 8000 字符。',
      inputSchema: { type: 'object', properties: { target, tabId }, additionalProperties: false },
    },
    {
      name: 'ol_dialog',
      description: '查看并处理页面弹出的 alert / confirm / prompt 对话框。这类对话框会卡住整个页面（连快照都取不到），默认策略是自动确认；需要「看到内容再决定」时先调用本工具查看，显式传 accept=true/false 处理。',
      inputSchema: {
        type: 'object',
        properties: {
          accept: { type: 'boolean', description: 'true=确认、false=取消；不传则只查看当前对话框而不处理' },
          promptText: { type: 'string', description: 'prompt 对话框要填入的文本' },
          policy: { type: 'string', enum: ['auto-accept', 'auto-dismiss', 'manual'], description: '设置本标签后续对话框的默认处理方式；manual 表示交给 agent 显式处理' },
          tabId,
        },
        additionalProperties: false,
      },
    },
    {
      name: 'ol_eval',
      description: '在页面里执行一段 JS 并回传可序列化结果（读取页面变量、调页面 API 时用；多步操作请优先用 ol_run）。',
      inputSchema: { type: 'object', properties: { js: { type: 'string', description: '要执行的 JS 表达式或代码' }, tabId }, required: ['js'], additionalProperties: false },
    },
    {
      name: 'ol_screenshot',
      description: '给目标标签截图，返回图片本身（模型可直接看）并附本地文件路径。窗口被遮挡时会自动处理，可能耗时 ~1s。',
      inputSchema: { type: 'object', properties: { tabId }, additionalProperties: false },
    },
    {
      name: 'ol_handoff',
      description: '把标签交还给用户（如需要人手动登录/过验证码）。交还后 agent 对该标签的一切读写都会返回 OL_TAB_HANDED_OFF。',
      inputSchema: { type: 'object', properties: { note: { type: 'string', description: '为什么交给用户' }, tabId }, additionalProperties: false },
    },
    {
      name: 'ol_takeover',
      description: '收回被 handoff 的标签，恢复 agent 控制权。',
      inputSchema: { type: 'object', properties: { tabId }, additionalProperties: false },
    },
  ]
  // 插件工具面（契约 v2，2026-10-26）：插件在 manifest 里声明 tools，这里自动摊平。
  // 曾经给 dsh 单写过一个 ol_dsh_board —— 那正是「每加一个插件重造一套 MCP 管道」的开端，
  // 现在收成一条：新插件声明即接入，本文件不用改。
  return builtin.concat(await pluginToolDefs())
}

const mcpText = (text, extra) => Object.assign({ content: [{ type: 'text', text: String(text) }], isError: false }, extra || {})
function mcpJSON(v, limit) {
  let s
  try { s = JSON.stringify(v, null, 2) } catch (_e) { s = String(v) }
  const max = limit || 20000
  return s.length > max ? s.slice(0, max) + '\n…（已截断 ' + (s.length - max) + ' 字符）' : s
}

/** MCP tools/call 的真实执行：直接复用控制面实现，不走 HTTP 回环 */
async function mcpCallTool(name, a) {
  a = a || {}
  const needTab = () => {
    const wc = ctrlFindWC(a.tabId)
    if (!wc) {
      // 区分「id 不存在」和「id 指向的不是标签」：后者最常见的就是主窗口外壳（wcId 1）。
      // 说清楚原因，否则调用方只会看到「找不到标签」，然后一遍遍猜 wcId。
      let msg = '找不到目标标签：先调用 ol_status 看 wcId 列表'
      if (a.tabId) {
        const any = webContents.fromId(Number(a.tabId))
        if (any && !any.isDestroyed()) {
          msg = 'tabId ' + a.tabId + ' 不是标签（type=' + any.getType() + '）。不是所有 wcId 都能当标签用，请用 ol_status 返回的 wcId'
        }
      }
      throw ctrlErr('OL_NO_TAB', msg)
    }
    return wc
  }
  switch (name) {
    case 'ol_status': {
      const tabs = ctrlTabs()
      return mcpText(mcpJSON({ activeWcId, tabs }), { structuredContent: { activeWcId, tabs } })
    }
    case 'ol_snapshot': {
      const wc = needTab()
      const d = await ctrlSnapshotData(wc, { maxLines: a.maxLines })
      const head = '# ' + (d.title || '(untitled)') + '\n# ' + d.url +
        '\n# refs=' + d.refs + ' frames=' + d.frames + (d.truncated ? '（已截断）' : '') + '\n\n'
      return mcpText(head + d.text, {
        structuredContent: { wcId: wc.id, refs: d.refs, frames: d.frames, truncated: !!d.truncated, url: d.url, title: d.title },
      })
    }
    case 'ol_run': {
      const wc = needTab()
      const code = String(a.code || '').trim()
      if (!code) return { content: [{ type: 'text', text: '✗ 缺少 code' }], isError: true }
      const r = await ctrlRunCode(wc, code)
      const body = (r.logs && r.logs.length ? '▶ logs:\n' + r.logs.join('\n') + '\n\n' : '') +
        (r.ok ? '✓ result:\n' + mcpJSON(r.result) : '✗ ' + r.error + (r.error_code ? ' [' + r.error_code + ']' : '')) +
        '\n\n(' + r.ms + 'ms, tab ' + wc.id + ')'
      return { content: [{ type: 'text', text: body }], isError: !r.ok, structuredContent: { ok: !!r.ok, result: r.ok ? r.result : null, logs: r.logs || [], ms: r.ms, error: r.ok ? null : r.error, error_code: r.error_code || null } }
    }
    case 'ol_open': {
      const url = ctrlNormalizeURL(a.url)
      if (!url) return { content: [{ type: 'text', text: '✗ 缺少 url' }], isError: true }
      if (!win || win.isDestroyed()) return { content: [{ type: 'text', text: '✗ 主窗口未就绪' }], isError: true }
      // 必须等标签真建出来再回话，否则「✓ 已新开标签」是假的，后续 @N 全部落空
      const opened = await ctrlOpenTab(url)
      if (!opened.ok) {
        return {
          content: [{ type: 'text', text: '✗ 开标签失败：' + opened.error + '\n\n先用 ol_status 确认外壳还在；若外壳已不在 index.html 上，需要重启应用。' }],
          isError: true,
          structuredContent: { ok: false, error: opened.error, error_code: 'OL_OPEN_FAILED' },
        }
      }
      return mcpText('✓ 已新开标签 (tab ' + opened.wcId + ')：' + opened.url,
        { structuredContent: { ok: true, wcId: opened.wcId, url: opened.url } })
    }
    case 'ol_navigate': {
      const wc = needTab()
      const url = ctrlNormalizeURL(a.url)
      if (!url) return { content: [{ type: 'text', text: '✗ 缺少 url' }], isError: true }
      ctrlAssertAgent(wc, '跳转')
      await wc.loadURL(url)
      return mcpText('✓ 已跳转：' + url)
    }
    case 'ol_click': {
      const wc = needTab()
      if (!a.target) return { content: [{ type: 'text', text: '✗ 缺少 target（@N 或 CSS 选择器）' }], isError: true }
      const r = await ctrlClick(wc, a.target)
      const dnote = r.dialog ? '（页面弹出 ' + r.dialog.type + '：「' + r.dialog.message + '」）' : ''
      return mcpText('✓ 已点击 ' + (r.clicked || a.target) + (r.name ? ' 「' + r.name + '」' : '') + dnote,
        { structuredContent: { ok: true, clicked: r.clicked, role: r.role, name: r.name || '', dialog: r.dialog || null } })
    }
    case 'ol_fill': {
      const wc = needTab()
      if (!a.target) return { content: [{ type: 'text', text: '✗ 缺少 target' }], isError: true }
      const r = await ctrlFill(wc, a.target, a.value == null ? '' : a.value, !!a.submit)
      return mcpText('✓ 已填写 ' + (r.filled || a.target) + (r.value != null ? ' = ' + JSON.stringify(r.value) : '') + (a.submit ? '（已回车提交）' : ''), { structuredContent: { ok: true, filled: r.filled, value: r.value || '' } })
    }
    case 'ol_text': {
      const wc = needTab()
      const txt = await ctrlText(wc, a.target)
      return mcpText(txt || '(空)')
    }
    case 'ol_dialog': {
      const wc = needTab()
      if (a.policy) {
        const p = ctrlSetDialogPolicy(wc, a.policy)
        return mcpText('✓ 本标签对话框策略已设为 ' + p, { structuredContent: { ok: true, policy: p } })
      }
      const open = cdpDialogs(wc)
      if (typeof a.accept !== 'boolean') {
        if (!open.length) return mcpText('当前没有对话框', { structuredContent: { ok: true, dialogs: [] } })
        const d = open[0]
        return mcpText('页面正被 ' + d.type + ' 对话框卡住：「' + String(d.message || '').slice(0, 200) +
          '」。传 accept=true 确认、accept=false 取消' + (d.type === 'prompt' ? '（可附 promptText）' : '') + '。',
          { structuredContent: { ok: true, dialogs: open } })
      }
      const r = await ctrlDialog(wc, a.accept, a.promptText)
      return mcpText('✓ 已' + (r.accepted ? '确认' : '取消') + ' ' + r.type + ' 对话框' + (r.message ? '：「' + String(r.message).slice(0, 120) + '」' : ''),
        { structuredContent: { ok: true, handled: r } })
    }
    case 'ol_eval': {
      const wc = needTab()
      if (!a.js) return { content: [{ type: 'text', text: '✗ 缺少 js' }], isError: true }
      ctrlAssertAgent(wc, '页面脚本')
      const r = await wc.executeJavaScript(String(a.js), true)
      let result
      try { result = JSON.parse(JSON.stringify(r === undefined ? null : r)) } catch (_e) { result = String(r) }
      return mcpText(mcpJSON(result), { structuredContent: { result } })
    }
    case 'ol_screenshot': {
      const wc = needTab()
      const img = await captureWC(wc)
      const dir = path.join(__dirname, 'shots')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, 'shot-' + Date.now() + '.png')
      const buf = img.toPNG()
      fs.writeFileSync(file, buf)
      return {
        content: [
          { type: 'image', data: buf.toString('base64'), mimeType: 'image/png' },
          { type: 'text', text: '✓ 截图已保存：' + file + '（' + Math.round(buf.length / 1024) + ' KB）' },
        ],
        isError: false,
      }
    }
    case 'ol_handoff': {
      const wc = needTab()
      const rec = ctrlSetOwner(wc, 'user', a.note)
      return mcpText('✓ 标签 ' + wc.id + ' 已交还用户' + (rec.note ? '：' + rec.note : '') + '。之后 agent 的读写都会被拦，处理完请调用 ol_takeover')
    }
    case 'ol_takeover': {
      const wc = needTab()
      ctrlSetOwner(wc, 'agent', '')
      return mcpText('✓ 已收回标签 ' + wc.id + ' 的控制权')
    }
    default: {
      // 不是内置工具 → 交给插件工具面（契约 v2）。插件返回什么就原样给模型什么，
      // 包括结构化数据；排版交给插件在 description 里说清楚，这里不做「每个插件一套格式化」
      try {
        const r = await pluginToolCall(name, a)
        const wrap = (r && typeof r === 'object') ? r : { result: r }
        return mcpText(mcpJSON(r), { structuredContent: wrap })
      } catch (e) {
        // 名字压根不存在：按协议回 -32602（dispatch 见到 mcpCode 会重抛成 JSON-RPC 错误）
        if (e.error_code === 'OL_NO_TOOL') throw Object.assign(new Error('未知工具：' + name), { mcpCode: -32602 })
        throw e
      }
    }
  }
}

async function mcpDispatch(method, params) {
  switch (method) {
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: await mcpToolDefs() }
    case 'tools/call': {
      const name = params && params.name
      if (!name) throw Object.assign(new Error('tools/call 缺少 name'), { mcpCode: -32602 })
      try {
        return await mcpCallTool(name, params.arguments || {})
      } catch (e) {
        // 业务错误（引用失效 / 无标签 / 已交还）回成 isError 工具结果：模型能读到原因和错误码继续自己纠正
        if (e.mcpCode === -32602 && !e.error_code) throw e      // 未知工具：交给协议层
        return {
          content: [{ type: 'text', text: '✗ ' + e.message + (e.error_code ? ' [' + e.error_code + ']' : '') }],
          isError: true,
          structuredContent: { ok: false, error: e.message, error_code: e.error_code || null },
        }
      }
    }
    case 'resources/list':
      return { resources: [] }
    case 'prompts/list':
      return { prompts: [] }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return undefined   // 通知：不回包
    default:
      throw Object.assign(new Error('未实现的方法：' + method), { mcpCode: -32601 })
  }
}

async function mcpHandle(req, res) {
  // 规范里 GET 是「服务端→客户端」的 SSE 通道，可选；回 405 客户端会自动降级为纯 POST
  if (req.method === 'GET') { res.writeHead(405, { Allow: 'POST, DELETE' }); return res.end('MCP endpoint: POST only') }
  if (req.method === 'DELETE') { res.writeHead(202); return res.end() }   // 会话终止
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST, DELETE' }); return res.end() }

  const raw = await new Promise((resolve) => {
    let s = ''
    req.on('data', (c) => { s += c })
    req.on('end', () => resolve(s))
  })
  const send = (code, obj, sid) => {
    const h = { 'Content-Type': 'application/json; charset=utf-8' }
    if (sid) h['Mcp-Session-Id'] = sid
    res.writeHead(code, h)
    res.end(obj === undefined ? '' : JSON.stringify(obj))
  }

  let payload
  try { payload = JSON.parse(raw || 'null') } catch (_e) {
    return send(200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }
  const batch = Array.isArray(payload)
  const msgs = (batch ? payload : [payload]).filter((m) => m && typeof m === 'object' && typeof m.method === 'string')
  if (!msgs.length) return send(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })

  const out = []
  let sid = null
  for (const msg of msgs) {
    const hasId = msg.id !== undefined && msg.id !== null
    const params = msg.params || {}
    try {
      let result
      if (msg.method === 'initialize') {
        sid = 'ol-' + require('crypto').randomBytes(9).toString('hex')
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
        result = {
          protocolVersion: MCP_KNOWN_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: MCP_SERVER_INFO,
          instructions: MCP_INSTRUCTIONS,
        }
      } else {
        result = await mcpDispatch(msg.method, params)
      }
      if (!hasId) continue                       // 通知：不回包
      if (result === undefined) result = {}
      out.push({ jsonrpc: '2.0', id: msg.id, result })
    } catch (e) {
      if (!hasId) continue
      out.push({ jsonrpc: '2.0', id: msg.id, error: { code: e.mcpCode || -32603, message: String(e.message || e) } })
    }
  }
  if (!out.length) return send(202, undefined, sid)     // 全是通知 → 202 无 body
  return send(200, batch ? out : out[0], sid)
}

/** 批处理执行器：HTTP /run 与 MCP ol_run 共用同一套语义 */
async function ctrlRunCode(wc, code) {
  const logs = []
  const helpers = ctrlRunHelpers(wc, logs)
  const names = Object.keys(helpers)
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  let fn
  // 所有权闸门放在这里：批处理是最容易被绕过的入口（脚本里可以不碰任何 helper 直接 return）
  try { ctrlAssertAgent(wc, '批处理执行') } catch (e) {
    return { ok: false, error: e.message, error_code: e.error_code, logs, ms: 0 }
  }
  try { fn = new AsyncFunction(...names, code) } catch (e) {
    return { ok: false, error: '脚本语法错误：' + e.message, error_code: 'OL_SYNTAX', logs, ms: 0 }
  }
  const started = Date.now()
  try {
    const r = await fn(...names.map((n) => helpers[n]))
    let result
    try { result = JSON.parse(JSON.stringify(r === undefined ? null : r)) } catch (_e) { result = String(r) }
    return { ok: true, result, logs, ms: Date.now() - started }
  } catch (e) {
    // 出错也返回结构化的 logs：让调用方拿到已产生的中间过程，比吞掉有用
    return { ok: false, error: e.message, error_code: e.error_code || 'OL_RUN_FAILED', logs, ms: Date.now() - started }
  }
}

async function ctrlHandle(req, res) {
  try {
    const u = new URL(req.url, 'http://127.0.0.1')
    const p = u.pathname.replace(/\/+$/, '') || '/'
    if (p === '/mcp') return mcpHandle(req, res)      // 必须抢在 ctrlReadBody 之前（它要吃原始 body）
    const body = await ctrlReadBody(req)
    const tabId = body.tabId || u.searchParams.get('tabId')

    if (req.method === 'GET' && (p === '/' || p === '/status')) {
      return ctrlJSON(res, 200, { ok: true, app: 'openloom', tabs: ctrlTabs(), activeWcId, hint: 'node arcctl.js help 查看全部命令' })
    }
    // GPU 体检（2026-10-23 yanhao 报「网页卡顿」）：一眼看清是硬件加速还是软件合成。
    // 排查结论必须落在数据上 —— 「卡」和「没开 GPU」是两件事，先分清再动手。
    if (req.method === 'GET' && p === '/gpu') {
      let status = null
      try { status = app.getGPUFeatureStatus() } catch (_e) {}
      return ctrlJSON(res, 200, {
        ok: true,
        hardwareAccelerationDisabledByApp: app.isHardwareAccelerationEnabled ? !app.isHardwareAccelerationEnabled() : null,
        // argv 里出现这些 = 启动参数把 GPU 关了（我们截图时用过的 --disable-gpu 就在这）
        argv: process.argv.filter((a) => /gpu|sandbox|angle|swiftshader|disable/i.test(a)),
        featureStatus: status,
      })
    }
    if (req.method === 'GET' && p === '/windows') {
      const list = BrowserWindow.getAllWindows().map((w) => ({
        id: w.id,
        title: w.getTitle(),
        visible: w.isVisible(),
        bounds: w.getBounds(),
        url: w.webContents && !w.webContents.isDestroyed() ? w.webContents.getURL() : null,
        wcId: w.webContents ? w.webContents.id : null,
        type: w.webContents ? w.webContents.getType() : null,
      }))
      return ctrlJSON(res, 200, { ok: true, windows: list })
    }
    if (req.method === 'POST' && p === '/closewin') {
      const w = BrowserWindow.fromId(Number(body.id))
      if (!w) return ctrlJSON(res, 404, { ok: false, error: '窗口不存在' })
      w.close()
      return ctrlJSON(res, 200, { ok: true, closed: Number(body.id) })
    }
    // 自重启（开发用，2026-10-27）：改主进程代码后不必外部 pkill + 手动拉起。
    // 必须**先回响应再重启**——否则 arcctl 拿到的是 connection reset，分不清「成功重启」还是「崩了」。
    if (req.method === 'POST' && p === '/relaunch') {
      ctrlJSON(res, 200, { ok: true, relaunching: true, hint: '新实例约 3s 后可连' })
      setTimeout(() => {
        // 参数必须显式给：process.argv.slice(1) 里第一个是 "."，那是相对当前工作目录的。
        // 从 Finder 双击启动时工作目录不是应用目录，新实例就找不到应用 —— 表现是「点了
        // 重启，应用再也没回来」，而旧实例已经退出了。
        // 改用 execPath（Electron 绝对路径）+ __dirname（应用目录绝对路径）。
        const extra = process.argv.slice(2).filter((a) => a.indexOf('--user-data-dir') === 0 || a.indexOf('--no-sandbox') === 0)
        app.relaunch({ execPath: process.execPath, args: [__dirname].concat(extra) })
        app.exit(0)
      }, 260)
      return
    }
    // 显示并聚焦窗口（隐藏/遮挡时 capturePage 会挂起，先 show 再截）
    if (req.method === 'POST' && p === '/show') {
      const w = body.id ? BrowserWindow.fromId(Number(body.id)) : BrowserWindow.getAllWindows()[0]
      if (!w) return ctrlJSON(res, 404, { ok: false, error: '窗口不存在' })
      if (w.isMinimized()) w.restore()
      w.show()
      w.focus()
      return ctrlJSON(res, 200, { ok: true, shown: w.id })
    }
    // 外壳控制面（2026-10-22）：在 shell 渲染器里跑 JS —— UI 回归验收 / 面板自动化。
    // 与网页控制面的分工：这里只动「浏览器自己的 UI」，不碰 guest 内容；
    // 服务只监听 127.0.0.1，和 /run 同级别信任模型。
    if (req.method === 'POST' && p === '/ui') {
      if (!win || win.isDestroyed()) return ctrlJSON(res, 503, { ok: false, error: '主窗口未就绪' })
      const code = String(body.code || body.js || '').trim()
      if (!code) return ctrlJSON(res, 400, { ok: false, error: '缺少 code' })
      try {
        const r = await win.webContents.executeJavaScript(code, true)
        let result
        try { result = JSON.parse(JSON.stringify(r === undefined ? null : r)) } catch (_e) { result = String(r) }
        return ctrlJSON(res, 200, { ok: true, result })
      } catch (e) {
        return ctrlJSON(res, 500, { ok: false, error: String((e && e.message) || e) })
      }
    }
    // 外壳截图：整窗（侧边栏 + 插件面板 + 网页），UI 验收用。webview 若为独立合成层
    // 截不出来，再退回系统级 screencapture（见 arcctl.js uishot 提示）
    // Cookie 导入（tools/chrome-import.js 用）：把 Chrome 解密出来的 cookie 灌进默认
    // session，登录态即刻继承。只绑 127.0.0.1，且只接受本机脚本调用。
    if (req.method === 'POST' && p === '/cookies') {
      const list = Array.isArray(body.cookies) ? body.cookies : []
      const r = await setSessionCookies(list)
      return ctrlJSON(res, 200, { ok: true, set: r.set, failed: r.failed })
    }

    if (req.method === 'GET' && p === '/uishot') {
      if (!win || win.isDestroyed()) return ctrlJSON(res, 503, { ok: false, error: '主窗口未就绪' })
      if (win.isMinimized()) win.restore()
      win.show(); win.focus()
      const img = await captureWC(win.webContents)
      const dir = path.join(__dirname, 'shots')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `ui-${Date.now()}.png`)
      const buf = img.toPNG()
      fs.writeFileSync(file, buf)
      return ctrlJSON(res, 200, { ok: true, file, bytes: buf.length, bounds: win.getBounds() })
    }

    if (req.method === 'GET' && p === '/screenshot') {
      const wc = ctrlFindWC(tabId)
      if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) })
      const img = await captureWC(wc)
      const dir = path.join(__dirname, 'shots')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `shot-${Date.now()}.png`)
      fs.writeFileSync(file, img.toPNG())
      return ctrlJSON(res, 200, { ok: true, file })
    }

    // 快照：GET（只读探测）/ POST（可带 maxLines），返回带 @N 引用的结构化文本
    if ((req.method === 'GET' || req.method === 'POST') && p === '/snapshot') {
      const wc = ctrlFindWC(tabId)
      if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) })
      try {
        const data = await ctrlSnapshotData(wc, { maxLines: body.maxLines || u.searchParams.get('maxLines') })
        return ctrlJSON(res, 200, Object.assign({ ok: true, wcId: wc.id }, data))
      } catch (e) {
        return ctrlJSON(res, e.error_code === 'OL_TAB_HANDED_OFF' ? 409 : 500, { ok: false, error: e.message, error_code: e.error_code })
      }
    }

    // 批处理执行：一次请求跑完整段多步 JS（脚本里 snapshot/click/fill/nav/waitFor 等直接可用）
    if (req.method === 'POST' && p === '/run') {
      const wc = ctrlFindWC(tabId)
      if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) })
      const code = String(body.code || body.js || '').trim()
      if (!code) return ctrlJSON(res, 400, { ok: false, error: '缺少 code' })
      try { ctrlAssertAgent(wc, '批处理执行') } catch (e) {
        return ctrlJSON(res, 409, { ok: false, error: e.message, error_code: e.error_code })
      }
      const r = await ctrlRunCode(wc, code)
      if (r.error_code === 'OL_SYNTAX') return ctrlJSON(res, 400, r)
      if (r.error_code === 'OL_TAB_HANDED_OFF') return ctrlJSON(res, 409, r)
      // 运行期失败也返回 200：让调用方拿到已产生的 logs 与 error_code
      return ctrlJSON(res, 200, r)
    }

    // 工具发现：MCP 工具面的裸清单（等价于 tools/list，供非 MCP 调用方使用）
    if (req.method === 'GET' && p === '/tools') {
      return ctrlJSON(res, 200, { ok: true, server: MCP_SERVER_INFO, protocol: MCP_PROTOCOL_VERSION, endpoint: '/mcp', tools: await mcpToolDefs() })
    }

    // 工具直连口（契约 v2，2026-10-26）：给 arcctl / 脚本用，不必包一层 JSON-RPC。
    // 内置工具与插件工具都从这里进 —— 名字就是 /tools 里那个（ol_snapshot / ol_dsh_board / …）
    if (req.method === 'POST' && p === '/tool') {
      const name = String(body.name || body.tool || '').trim()
      if (!name) return ctrlJSON(res, 400, { ok: false, error: '缺少 name' })
      const args = body.args && typeof body.args === 'object' ? body.args : {}
      try {
        const known = await mcpToolDefs()
        if (known.some((t) => t.name === name)) {
          const r = await mcpDispatch('tools/call', { name, arguments: args })
          return ctrlJSON(res, 200, { ok: !r.isError, tool: name, result: r })
        }
        const result = await pluginToolCall(name, args)
        return ctrlJSON(res, 200, { ok: true, tool: name, result })
      } catch (e) {
        return ctrlJSON(res, e.error_code === 'OL_NO_TOOL' ? 404 : 500, { ok: false, error: e.message, error_code: e.error_code || null })
      }
    }

    // 所有权：handoff 交还用户（agent 动作被拦）/ takeover 收回
    if (req.method === 'POST' && (p === '/handoff' || p === '/takeover' || p === '/owner')) {
      const wc = ctrlFindWC(tabId)
      if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) })
      let owner = p === '/handoff' ? 'user' : p === '/takeover' ? 'agent' : String(body.owner || '')
      if (owner !== 'agent' && owner !== 'user') return ctrlJSON(res, 400, { ok: false, error: 'owner 只能是 agent / user' })
      const rec = ctrlSetOwner(wc, owner, body.note)
      return ctrlJSON(res, 200, { ok: true, wcId: wc.id, owner: rec.owner, note: rec.note })
    }

    switch (p) {
      case '/open': {
        if (!win || win.isDestroyed()) return ctrlJSON(res, 503, { ok: false, error: '主窗口未就绪' })
        const url = ctrlNormalizeURL(body.url)
        if (!url) return ctrlJSON(res, 400, { ok: false, error: '缺少 url' })
        // 走外壳 createTab，标签栏/Spaces 全部正常生效；但必须等它真建出来再回话
        const r = await ctrlOpenTab(url)
        if (!r.ok) return ctrlJSON(res, 502, { ok: false, error: r.error, error_code: 'OL_OPEN_FAILED' })
        return ctrlJSON(res, 200, { ok: true, opened: r.url, wcId: r.wcId })
      }
      case '/little': {
        openLittle(ctrlNormalizeURL(body.url) || 'https://www.bing.com')
        return ctrlJSON(res, 200, { ok: true })
      }
      case '/dsh': {
        // 本地 DeepSeek Harness 一问一答：dsh headless（诊断走 stderr，答案走 stdout）。
        // 多轮对话由调用方把历史拼进 prompt（headless 的 --session-id 只收留已有的持久会话）。
        // 与 IPC 那条走同一个函数：patch 生成、PATH 注入、诊断翻译都在那里，别写第二份。
        const prompt = String(body.prompt || '').trim()
        if (!prompt) return ctrlJSON(res, 400, { ok: false, error: '缺少 prompt' })
        const r = await askDshHeadless(prompt)
        if (!r.ok) return ctrlJSON(res, 200, { ok: false, error: r.error })
        return ctrlJSON(res, 200, { ok: true, answer: r.answer, model: r.model || '' })
      }
      case '/dsh-event': {
        // dsh-openloom-bridge 插件实时推送（approval/asked 等）。
        // 待审批：登记 dshApprovals + 广播通知卡；解除：清除状态。面板刷新即见 amber 态。
        if (body.kind === 'approval') {
          const sid = String(body.sessionId || '')
          if (body.state === 'asked') {
            dshApprovals.set(sid, { id: String(body.id || ''), title: String(body.title || ''), ts: Date.now() })
            for (const w of BrowserWindow.getAllWindows()) {
              try { w.webContents.send('dsh-notify', { type: 'approval', id: body.id, sessionId: sid, title: body.title }) } catch {}
            }
          } else {
            dshApprovals.delete(sid)
          }
        }
        return ctrlJSON(res, 200, { ok: true })
      }
      case '/navigate': {
        const wc = ctrlFindWC(tabId)
        if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) })
        try { ctrlAssertAgent(wc, '跳转') } catch (e) { return ctrlJSON(res, 409, { ok: false, error: e.message, error_code: e.error_code }) }
        const url = ctrlNormalizeURL(body.url)
        if (!url) return ctrlJSON(res, 400, { ok: false, error: '缺少 url' })
        await wc.loadURL(url)
        return ctrlJSON(res, 200, { ok: true, url })
      }
      case '/eval': {
        const wc = ctrlFindWC(tabId)
        if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) })
        if (!body.js) return ctrlJSON(res, 400, { ok: false, error: '缺少 js' })
        try { ctrlAssertAgent(wc, '页面脚本') } catch (e) { return ctrlJSON(res, 409, { ok: false, error: e.message, error_code: e.error_code }) }
        const r = await wc.executeJavaScript(body.js, true)
        let result
        try { result = JSON.parse(JSON.stringify(r ?? null)) } catch (_e) { result = String(r) }
        return ctrlJSON(res, 200, { ok: true, result })
      }
      case '/back':    { const wc = ctrlFindWC(tabId); if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) }); try { ctrlAssertAgent(wc, '后退') } catch (e) { return ctrlJSON(res, 409, { ok: false, error: e.message, error_code: e.error_code }) }; if (wc.navigationHistory.canGoBack()) wc.goBack(); return ctrlJSON(res, 200, { ok: true }) }
      case '/forward': { const wc = ctrlFindWC(tabId); if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) }); try { ctrlAssertAgent(wc, '前进') } catch (e) { return ctrlJSON(res, 409, { ok: false, error: e.message, error_code: e.error_code }) }; if (wc.navigationHistory.canGoForward()) wc.goForward(); return ctrlJSON(res, 200, { ok: true }) }
      case '/reload':  { const wc = ctrlFindWC(tabId); if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) }); try { ctrlAssertAgent(wc, '刷新') } catch (e) { return ctrlJSON(res, 409, { ok: false, error: e.message, error_code: e.error_code }) }; wc.reload(); return ctrlJSON(res, 200, { ok: true }) }
      case '/close': {
        const wc = ctrlFindWC(tabId)
        if (!wc) return ctrlJSON(res, 404, { ok: false, error: ctrlNoTabMsg(tabId) })
        if (wc.hostWebContents === win.webContents) {
          win.webContents.send('ext-close-tab', wc.id)   // 主窗口标签：走外壳 closeTab（标签栏同步清理）
        } else {
          const hostWin = BrowserWindow.fromWebContents(wc.hostWebContents)
          if (hostWin) hostWin.close()                   // Little Arc：直接关整个小窗
        }
        return ctrlJSON(res, 200, { ok: true })
      }
      case '/active': {
        if (!win) return ctrlJSON(res, 503, { ok: false, error: '主窗口未就绪' })
        const id = Number(body.tabId)
        if (!id || !webContents.fromId(id)) return ctrlJSON(res, 400, { ok: false, error: '缺少有效 tabId' })
        activeWcId = id
        win.webContents.send('ext-select-tab', id)
        return ctrlJSON(res, 200, { ok: true, activeWcId: id })
      }
      default:
        return ctrlJSON(res, 404, { ok: false, error: `未知端点 ${p}（GET /status 查看能力）` })
    }
  } catch (err) {
    return ctrlJSON(res, 500, { ok: false, error: err.message })
  }
}

// Little Arc：小号独立浏览窗口（顶部地址栏 + 网页区，无侧边栏）
// 入口收窄（对齐 Arc）：只服务外部入站链接（open-url / second-instance）与 Ctrl API /little，
// 主窗口不再提供手动「弹成小窗」按钮——主动探索走新标签，对照阅读走分栏。
// 关闭留痕：小窗看过什么由 little.html 回报（little-report），窗口关掉时发给主窗侧边栏「小窗看过」。
const littleMeta = new Map()   // littleWindowId -> { url, title, skip }

function openLittle(url) {
  const w = new BrowserWindow({
    width: 460,
    height: 640,
    ...APP_ICON,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 12, y: 13 },
    webPreferences: { webviewTag: true, preload: path.join(__dirname, 'little-preload.js') },
  })
  w.loadFile('little.html', { query: { url: url || 'https://www.bing.com' } })
  w.on('closed', () => {
    const m = littleMeta.get(w.id)
    littleMeta.delete(w.id)
    if (win && !win.isDestroyed() && m && !m.skip && m.url) {
      win.webContents.send('little-closed', { url: m.url, title: m.title || '' })
    }
  })
  return w
}
ipcMain.handle('open-little', (_e, url) => openLittle(url))

// 小窗导航/标题变化回报（closed 时用于侧边栏留痕）
ipcMain.on('little-report', (e, info) => {
  const w = BrowserWindow.fromWebContents(e.sender)
  if (w) littleMeta.set(w.id, { ...(littleMeta.get(w.id) || {}), ...(info || {}) })
})

// 小窗关闭桥：window.close() 在渲染进程崩溃/沙箱受限时不可靠，
// ✕ 按钮走这条 IPC 由主进程强制关（渲染器挂了这条也发不出——那种情况用红绿灯或 Ctrl API /closewin）
ipcMain.on('little-close', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender)
  if (w) w.close()
})

// 窗口创建日志：任何窗口（含扩展/系统弹的）都记录在案，「神秘窗口」有账可查
app.on('browser-window-created', (_e, w) => {
  try {
    const wc = w.webContents
    console.log(`[win] created id=${w.id} title="${w.getTitle()}" bounds=${JSON.stringify(w.getBounds())} type=${wc ? wc.getType() : 'n/a'}`)
  } catch (_err) { /* 忽略 */ }
})

// 外壳渲染进程创建标签后回报 webContents id（chrome.tabs.create 用）
ipcMain.on('ext-create-tab-created', (_e, wcId) => {
  if (extCreateTabResolver) { extCreateTabResolver(wcId); extCreateTabResolver = null }
})

// ===== Arc 式业务路由：通道分工 =====
// 外部 App（微信/邮件/终端等）点链接 → Little Arc 小窗「先看一眼」，不打断主工作区；
// 网页内 target=_blank → 主窗口新标签；分栏 → 用户在主窗口手动发起（见 index.html）
function openFromOutside(url) {
  const u = (url || '').trim()
  if (/^https?:\/\//.test(u) && win && !win.isDestroyed()) openLittle(u)
}

// 双指横滑导航的唯一控制权归我们（web-preload.js）。
// 不关掉这个开关，Chromium 自己也会对「到边后的横滑」做历史导航，
// 于是同一次手势翻两页 —— 症状是「轻轻滑一下就退了两层」，很难归因。
app.commandLine.appendSwitch('overscroll-history-navigation', 'disabled')

// 单实例锁：已在运行时再次启动（命令行带 URL）→ 转给已有实例弹小窗
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.quit()
app.on('second-instance', (_e, argv) => {
  const url = argv.find(a => /^https?:\/\//.test(a))
  if (url) { openFromOutside(url); if (win && !win.isDestroyed()) win.focus() }
})
// macOS 系统级入站：其他应用调用 openURL / 点 http(s) 链接选了本浏览器
app.on('open-url', (e, url) => { e.preventDefault(); openFromOutside(url) })

app.whenReady().then(async () => {
  if (!gotLock) return
  const ses = session.defaultSession

  // ===== 应用图标 =====
  // macOS：Dock 运行时图标（dev 模式下 Electron 本体图标改不了，Dock 可以）；
  // Linux/Windows：窗口 icon 参数生效（见下方 BrowserWindow）。
  try { if (process.platform === 'darwin' && app.dock) app.dock.setIcon(APP_ICON_PATH) } catch (_e) {}

  // ===== Chrome 扩展系统 =====
  extensions = new ElectronChromeExtensions({
    license: 'GPL-3.0',   // 开源项目 → GPL-3.0（库的分发许可要求，见 DESIGN.md）
    session: ses,
    // chrome.tabs.create：让外壳渲染进程开一个新标签，回传 webContents id
    createTab: async (details) => {
      const wcId = await new Promise((resolve) => {
        extCreateTabResolver = resolve
        if (win) win.webContents.send('ext-create-tab', details.url || 'https://www.bing.com')
      })
      const wc = wcId ? webContents.fromId(wcId) : null
      return wc ? [wc, win] : [win.webContents, win]   // 兜底：回报 0 / 标签已销毁时不给扩展库喂 undefined
    },
    // chrome.tabs.update({active:true})
    // 同样要去重：扩展把「当前标签」再激活一次是无意义的，回发一次就会掀出
    // activate → tab-activated → selectTab 的自激环（2026-10-27 界面闪成一片）
    selectTab: (tab) => {
      if (!win || !tab || tab.isDestroyed && tab.isDestroyed()) return
      if (tab.id === activeWcId) return
      // 熔断：一秒内超过 20 次就是扩展在自激，宁可让它的「切换」失效，也不能把壳层拖死
      const now = Date.now()
      if (now - selStorm.t > 1000) { selStorm.t = now; selStorm.n = 0 }
      if (++selStorm.n > 20) return
      win.webContents.send('ext-select-tab', tab.id)
    },
    // chrome.tabs.remove
    // 库在 guest webContents 'destroyed' 时也会走这里（分栏 reparent 必触发）——
    // 这只是扩展系统内部清理，不是用户关标签，绝不能给外壳发 close 指令（曾误杀升格标签）
    removeTab: (tab) => {
      if (tab.isDestroyed && tab.isDestroyed()) return
      if (win) win.webContents.send('ext-close-tab', tab.id)
    },
  })

  // ===== 扩展弹出窗（browser action popup）的边界钳制 =====
  // 为什么需要：e-c-e 的 PopupView.updatePosition() 只有两种对齐，且都不看屏幕边界：
  //   默认        x = winBounds.x + anchorRect.x + anchorRect.width - popupWidth  （右边缘对齐图标右边缘）
  //   alignment="right"  x = winBounds.x + anchorRect.x                            （左边缘对齐图标左边缘）
  // 本项目的扩展图标在**左侧边栏**里（--sb-w: 224px，图标中心 x≈56），而 Bitwarden 的
  // 弹窗宽 480 —— 默认公式算出 x = 271 + 56 + 32 − 480 = −121，整个弹窗落在窗口左外面。
  // 用户看到的症状就是「点了扩展没反应」：其实弹窗开了，只是看不见。
  // 加 alignment="right" 能把 x 拉回窗口内（−121 → 327），但仍会压住侧边栏，
  // 贴屏幕右缘/底部时也照样溢出。所以在这里统一按「显示器可用区 + 内容区左缘」钳制。
  // 事件面：PopupView 是 EventEmitter，setSize/updatePosition 末尾会 emit 'moved'/'resized'。
  let popupContentLeft = 0   // 内容区左缘（CSS px，相对窗口左上角）；侧边栏收起时为 0
  const measureContentLeft = async () => {
    if (!win || win.isDestroyed()) return 0
    try {
      popupContentLeft = await win.webContents.executeJavaScript(`(() => {
        const sb = document.getElementById('sidebar')
        const collapsed = document.body.classList.contains('sb-collapsed')
        const peeking = document.body.classList.contains('sb-peek')
        if (!sb || (collapsed && !peeking)) return 0
        return Math.round(sb.getBoundingClientRect().right)
      })()`)
    } catch (_e) { popupContentLeft = 0 }
    return popupContentLeft
  }
  // 返回 fix 供调用方在异步量完侧边栏后再补一次钳制
  const clampPopupView = (popup) => {
    if (!popup || typeof popup.on !== 'function') return null
    let guard = false
    const fix = () => {
      const bw = popup.browserWindow
      if (guard || !bw || bw.isDestroyed() || !win || win.isDestroyed()) return
      const b = bw.getBounds()
      const wb = win.getBounds()
      const pad = 5
      // 多屏时必须用「弹窗中心所在的那块屏」算可用区，不能拿主屏顶
      const disp = screen.getDisplayNearestPoint({
        x: b.x + Math.floor(b.width / 2),
        y: b.y + Math.floor(b.height / 2),
      })
      const wa = disp.workArea
      // 左界第一优先：不许出屏幕。第二优先：不压住侧边栏（内容区左缘）。
      // 但窗口太窄、两条约束打架时（内容区左缘已近乎贴着屏幕右缘），
      // 「看得见」比「不遮侧边栏」更重要 —— 遮住侧边栏只损失装饰，跑出屏幕等于弹窗消失。
      const screenMinX = wa.x + pad
      const maxX = wa.x + wa.width - b.width - pad
      const wantMinX = wb.x + popupContentLeft
      const minX = wantMinX > maxX ? screenMinX : Math.max(screenMinX, wantMinX)
      const minY = Math.max(wa.y + pad, wb.y + pad)
      const maxY = wa.y + wa.height - b.height - pad
      const x = Math.floor(Math.min(Math.max(b.x, minX), Math.max(minX, maxX)))
      const y = Math.floor(Math.min(Math.max(b.y, minY), Math.max(minY, maxY)))
      if (x === b.x && y === b.y) return
      guard = true
      bw.setBounds({ ...b, x, y })
      setImmediate(() => { guard = false })
    }
    popup.on('moved', fix)
    popup.on('resized', fix)
    return fix
  }
  extensions.on('browser-action-popup-created', (popup) => {
    const fix = clampPopupView(popup)
    // 每次开弹窗重新量一次：侧边栏可能是收起/呼出态，右缘基准不同。
    // 量完再补钳一次，覆盖「首次定位时侧边栏还没量到」的情况。
    measureContentLeft().then(() => { if (fix) fix() }).catch(() => {})
  })
  // 向所有渲染进程（含 webview）注入 chrome.* API 预载脚本。
  // 【2026-11-03 修正】这里原本又手动 registerPreloadScript 了一遍，但
  // ElectronChromeExtensions 的构造函数内部 prependPreload() 已经用固定 id
  // （crx-mv2-preload / crx-mv3-preload）注册过 frame 与 service-worker 两种类型。
  // 再注册一次不会报错（因为不带 id），但会让每个 renderer 和每个扩展 SW 都拿到
  // **两份** preload：chrome.* API 被包两层，SW 里那句 `location is not defined`
  // 也重复报一遍。实测 getPreloadScripts() 从 2 项变成 4 项。
  // 所以这里保留注释、不再注册；仍兼容 Electron < 35（那时 e-c-e 走 setPreloads，
  // 只有 frame 型、MV3 SW 预载缺失是旧内核已知限制）。
  if (typeof ses.registerPreloadScript !== 'function') {
    const extPreload = require.resolve('electron-chrome-extensions/preload')
    ses.setPreloads([extPreload])
  }
  // crx:// 协议：给外壳侧的 <browser-action-list> 提供扩展图标
  ElectronChromeExtensions.handleCRXProtocol(ses)

  // 扩展后台（MV3 service worker）的 console 常驻转发。
  // 为什么要有：扩展后台崩掉时，界面上只表现为「点了没反应」，主进程默认什么也不打，
  // 排查只能靠 MINI_ARC_EXT_TEST 那种一次性冒烟测试（还会 20s 后自杀）。
  // 这里只转发 error/warning 与带前缀的日志，避免正常的 info 刷屏。
  // 同一句重复报错只留首次（扩展崩溃/重试时会连刷几十遍）。
  const swLogSeen = new Set()
  try {
    // 注意签名：Electron 的 serviceWorkers 'console-message' 是 (event, details)，
    // 日志内容在【第二个】参数里。2026-11-03 之前这里写成单参数 `(e) => e.message`，
    // 于是 e 恒为 event、e.message 恒为 undefined，[sw-error] 一次也没打出来过 ——
    // 排查 MV3 扩展时等于瞎了半个月。别再改回单参数。
    ses.serviceWorkers.on('console-message', (_event, details) => {
      const d = details || {}
      const lvl = Number(d.level) // 0=verbose 1=info 2=warning 3=error
      const msg = String(d.message || '')
      if (!msg) return
      const isErr = lvl >= 2 || /error|fail|not defined|undefined/i.test(msg)
      // 假阳性过滤：e-c-e 会把每次 chrome.* 调用打成
      //   `browserAction.setIcon (result) undefined`
      // —— 那是「这个 API 没有返回值」，不是错误。早先 /undefined/i 直接匹配，
      // 于是每次启动都刷三条假的 [sw-error]，把真的报警淹掉一半。
      const isApiNoReturn = /^\S+ \(result\) undefined$/.test(msg)
      if (isErr && !isApiNoReturn && !swLogSeen.has(msg)) {
        // 去抖：扩展出错时同一句会刷几十遍，只留首次，避免淹没启动日志
        swLogSeen.add(msg)
        console.log(`[sw-error] ${msg.slice(0, 300)}`)
      }
    })
    ses.serviceWorkers.on('registration-completed', (_event, details) => {
      // 同样在第二个参数里，只有 scope（无 versionId）。
      console.log('[sw] 已注册:', (details && details.scope) || '')
    })
  } catch (err) { console.log('[sw] console 转发不可用:', err.message) }

  // ===== 权限请求拦截（2026-10-27）=====
  // 之前的状态是「网页要就给」：摄像头、麦克风、定位、通知全部默认放行，连个提示都没有 ——
  // 这是整个应用里唯一一处默认放行的地方，也是最该补的一处。
  // 现在的语义：第一次问一次（原生弹窗，指得出是谁在要什么），可以记住；
  // 记住的落 userData/permissions.json，下次直接放行/拒绝，不再打扰。
  const PERM_LABEL = {
    media: '使用摄像头 / 麦克风',
    'audioCapture': '使用麦克风',
    'videoCapture': '使用摄像头',
    geolocation: '获取你的位置',
    notifications: '给你发送系统通知',
    clipboardRead: '读取剪贴板',
    'clipboard-read': '读取剪贴板',
    'clipboard-sanitized-write': '写入剪贴板',
    midi: '使用 MIDI 设备',
    midiSysex: '使用 MIDI 设备',
    'midi-sysex': '使用 MIDI 设备',
    openExternal: '打开外部应用',
    pointerLock: '锁定鼠标指针',
    fullscreen: '进入全屏',
    displayCapture: '录制屏幕',
    mediaKeySystem: '播放受 DRM 保护的内容',
    idleDetection: '检测你是否空闲',
    'idle-detection': '检测你是否空闲',
    hid: '访问 HID 设备',
    serial: '访问串口设备',
    usb: '访问 USB 设备',
    backgroundSync: '后台同步数据',
    'background-sync': '后台同步数据',
    'storage-access': '在嵌入页面间共享存储',
    'top-level-storage-access': '在嵌入页面间共享存储',
  }
  const PERM_FILE = path.join(app.getPath('userData'), 'permissions.json')
  let permStore = {}
  try { permStore = JSON.parse(fs.readFileSync(PERM_FILE, 'utf8')) || {} } catch (_e) { permStore = {} }
  const permSave = () => { try { fs.writeFileSync(PERM_FILE, JSON.stringify(permStore, null, 2), { mode: 0o600 }) } catch (_e) {} }
  let permQueue = Promise.resolve()      // 串行：一次只弹一个，避免连开多个 sheet 互相打架
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const rawUrl = (details && (details.requestingUrl || details.requestingURL)) || (wc && wc.getURL()) || ''
    let origin = ''
    try { origin = new URL(rawUrl).origin } catch (_e) { origin = '' }
    // 扩展自己的页面 / 本地页 / about: 之类：不打扰用户，照旧放行
    if (!/^https?:/.test(origin)) { callback(true); return }
    const key = origin + '|' + permission
    if (Object.prototype.hasOwnProperty.call(permStore, key)) { callback(!!permStore[key]); return }
    const label = PERM_LABEL[permission] || permission
    permQueue = permQueue.then(() => new Promise((resolve) => {
      const opts = {
        type: 'question',
        buttons: ['允许', '拒绝'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        message: '「' + origin + '」想要' + label,
        detail: '只在这一次询问。勾选下方选项可以记住这次选择。',
        checkboxLabel: '记住我对这个网站的选择',
      }
      const box = win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts)
      box.then((res) => {
        const allow = res.response === 0
        if (res.checkboxChecked) { permStore[key] = allow; permSave() }
        callback(allow)
        resolve()
      }).catch(() => { callback(false); resolve() })
    }))
  })

  // ===== 下载管理（2026-10-27）=====
  // 之前完全没有接 will-download：网页点「下载」之后既没有进度、也没有入口，
  // 失败更是静默 —— 用户唯一能做的事是去「下载」文件夹里翻。
  // 这里只做三件事：记状态、推给外壳、执行外壳的指令。UI 全在渲染层。
  const downloads = new Map()     // id → 记录（可 JSON 序列化，推给外壳）
  const dlItems = new Map()       // id → DownloadItem（不可序列化，只留主进程）
  let dlSeq = 0
  const dlEmit = (type, rec) => {
    if (win && !win.isDestroyed()) win.webContents.send('dl-event', { type, item: rec })
  }
  ses.on('will-download', (_e, item) => {
    const id = ++dlSeq
    const rec = {
      id,
      name: item.getFilename(),
      url: item.getURL(),
      savePath: item.getSavePath() || '',
      total: item.getTotalBytes(),
      received: item.getReceivedBytes(),
      state: 'progressing',
      paused: false,
      startedAt: Date.now(),
      doneAt: 0,
    }
    downloads.set(id, rec)
    dlItems.set(id, item)
    console.log('[dl] 开始下载:', rec.name, rec.url)
    dlEmit('add', rec)
    let lastAt = 0
    item.on('updated', (_ev, state) => {
      rec.received = item.getReceivedBytes()
      rec.total = item.getTotalBytes()
      rec.paused = item.isPaused()
      rec.state = state === 'interrupted' ? 'interrupted' : (rec.paused ? 'paused' : 'progressing')
      const now = Date.now()
      // 节流：进度事件一秒几十次，全推过去会把渲染层刷满（状态变化立即推）
      if (now - lastAt > 200 || rec.state !== 'progressing') { lastAt = now; dlEmit('update', rec) }
    })
    item.once('done', (_ev, state) => {
      rec.state = state            // 'completed' | 'cancelled' | 'interrupted'
      rec.received = item.getReceivedBytes()
      rec.savePath = item.getSavePath() || rec.savePath
      rec.doneAt = Date.now()
      rec.paused = false
      dlItems.delete(id)
      console.log('[dl] 结束:', rec.name, state, rec.savePath)
      dlEmit('update', rec)
    })
  })
  ipcMain.handle('dl:list', () => Array.from(downloads.values()).sort((a, b) => b.id - a.id))
  ipcMain.handle('dl:action', async (_e, payload) => {
    const p = payload || {}
    const id = Number(p.id)
    const rec = downloads.get(id)
    const item = dlItems.get(id)
    switch (p.action) {
      case 'cancel': if (item) item.cancel(); break
      case 'pause': if (item) item.pause(); break
      case 'resume': if (item) item.resume(); break
      case 'open':
        if (!rec || !rec.savePath) throw new Error('文件还没落盘')
        { const err = await shell.openPath(rec.savePath); if (err) throw new Error(err) }
        break
      case 'show':
        if (!rec || !rec.savePath) throw new Error('文件还没落盘')
        shell.showItemInFolder(rec.savePath)
        break
      case 'remove':
        if (item) item.cancel()
        downloads.delete(id); dlItems.delete(id)
        return { ok: true, removed: true }
      case 'clearDone':
        for (const [k, v] of downloads) if (v.state !== 'progressing' && v.state !== 'paused') { downloads.delete(k); dlItems.delete(k) }
        return { ok: true, list: Array.from(downloads.values()).sort((a, b) => b.id - a.id) }
      default: throw new Error('未知的下载动作：' + p.action)
    }
    return { ok: true }
  })

  // ===== 站点图标升级（2026-10-28）=====
  // 症结：Chrome 导出 HTML 里的 ICON 清一色 16×16。抽屉网格按 40px、侧边栏按 22px 显示，
  // 2x 屏要 80/44 物理像素 —— 16px 硬拉必然糊，这不是 CSS 能修的。
  // 图标本来就有更大的版本，只是没人去要。取法按性价比排，命中一条就停：
  //   ① /apple-touch-icon.png  绝大多数站点有，180×180，**一次请求**
  //   ② 首页 HTML 的 <link rel="icon" sizes="…">  声明最准，但要先拉一次 HTML
  //   ③ /favicon.ico  兜底，通常 32/48，聊胜于无
  //
  // 两条硬约束：
  //   · **不带 cookie**：用独立 partition 的会话 + credentials:'omit'。
  //     这是浏览记录，请求没有理由带上任何登录态。
  //   · **结果落盘不进书签数据**：userData/site-icons.json。书签树是用户的东西，
  //     不该被几百 KB 的 base64 撑大（localStorage 也有配额）。
  const ICON_FILE = path.join(app.getPath('userData'), 'site-icons.json')
  const ICON_TTL = 7 * 864e5
  const ICON_MAX_PX = 128          // 40px 瓦片 ×2dpr = 80，128 够留余量
  const iconSess = session.fromPartition('ol-site-icons')
  iconSess.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36')
  let iconStore = { v: 1, hosts: {} }
  try {
    const j = JSON.parse(fs.readFileSync(ICON_FILE, 'utf8'))
    if (j && j.hosts && typeof j.hosts === 'object') iconStore = j
  } catch (_e) { /* 首次运行没有这个文件，正常 */ }
  let iconSaveT = 0
  const iconSaveSoon = () => {
    clearTimeout(iconSaveT)
    iconSaveT = setTimeout(() => {
      try { fs.writeFileSync(ICON_FILE, JSON.stringify(iconStore), { mode: 0o600 }) } catch (_e) {}
    }, 1200)
  }
  const ICON_FAIL_TTL = 3 * 864e5     // 失败记得短一些：抓取逻辑会改进，别让「一次没抓到」变成三年黑名单
  const iconFresh = (e) => {
    if (!e || !e.t) return false
    return (Date.now() - e.t) < (e.u ? ICON_TTL : ICON_FAIL_TTL)
  }
  const iconInFlight = new Set()

  /** 边读边截断：首页动辄 1~2MB，整包读进来再丢弃等于白白拉完整个页面 */
  async function iconReadLimited(res, limit) {
    const body = res.body
    if (!body || !body.getReader) {
      const b = Buffer.from(await res.arrayBuffer())
      return b.length > limit ? b.slice(0, limit) : b
    }
    const reader = body.getReader()
    const chunks = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      chunks.push(Buffer.from(value))
      if (total >= limit) { try { await reader.cancel() } catch (_e) {} break }
    }
    return Buffer.concat(chunks)
  }

  async function iconHttpGet(url, ms, limit) {
    if (!/^https?:\/\//.test(url)) return null
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), ms || 7000)
    try {
      const res = await iconSess.fetch(url, {
        method: 'GET', credentials: 'omit', redirect: 'follow', signal: ac.signal,
        headers: { Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8' },
      })
      if (!res.ok) return null
      const type = (res.headers.get('content-type') || '').toLowerCase()
      // 之前这里对超过 700KB 的响应直接判死 —— 首页整页 1~2MB 太常见，
      // 于是「首页声明的 <link rel=icon>」这条路对大半站点根本没走通（实测 zcool 这类全被误杀）。
      const buf = await iconReadLimited(res, limit || 700 * 1024)
      if (!buf.length) return null
      return { buf, type, url: res.url || url }
    } catch (_e) {
      return null
    } finally { clearTimeout(timer) }
  }

  // ICO 是容器：一个 .ico 里可能同时装 16/32/256。读目录拿到最大边，
  // 用来判断「这张图值不值得用」，避免把 16px 的 ico 当成大图存下来。
  function icoMaxEdge(buf) {
    if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return 0
    const n = buf.readUInt16LE(4)
    let max = 0
    for (let i = 0; i < n && 6 + i * 16 + 2 < buf.length; i++) {
      const w = buf[6 + i * 16] || 256          // 0 在 ICO 里表示 256
      const h = buf[6 + i * 16 + 1] || 256
      max = Math.max(max, w, h)
    }
    return max
  }

  /**
   * ICO 解码器（2026-10-28 补）。
   * 关键事实：**nativeImage.createFromBuffer 只认 PNG / JPEG**，喂 .ico 只会得到空图。
   * 而没做 apple-touch-icon 的站点（国内一大批）恰好只剩下 /favicon.ico ——
   * 61% 的失败率就是这么来的，不是网络问题。这里自己解：
   *   · 帧数据以 PNG 魔数开头 → 现代 ICO 的 256 帧，直接交给 nativeImage
   *   · 32bpp BMP 帧 → 去掉 40 字节头，行序自下而上翻一次，交给 createFromBitmap
   * 其它位深（1/4/8/24bpp）跳过：那些帧通常只有 16~32px，本来也不够用。
   */
  function icoDecode(buf) {
    if (!buf || buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return null
    const n = buf.readUInt16LE(4)
    const frames = []
    for (let i = 0; i < n; i++) {
      const o = 6 + i * 16
      if (o + 16 > buf.length) break
      const w = buf[o] || 256
      const h = buf[o + 1] || 256
      const size = buf.readUInt32LE(o + 8)
      const off = buf.readUInt32LE(o + 12)
      if (!size || off + size > buf.length) continue
      frames.push({ w, h, size, off })
    }
    frames.sort((a, b) => (b.w * b.h) - (a.w * a.h))     // 先试最大的
    for (const f of frames) {
      const data = buf.slice(f.off, f.off + f.size)
      if (data.length > 8 && data.readUInt32BE(0) === 0x89504e47) {
        const im = nativeImage.createFromBuffer(data)
        if (im && !im.isEmpty()) return im
        continue
      }
      if (data.length < 40) continue
      const hdrSize = data.readUInt32LE(0)
      const bitCount = data.readUInt16LE(14)
      if (bitCount !== 32) continue
      const biH = Math.abs(data.readInt32LE(8)) || f.h * 2
      const width = f.w || 0
      const height = Math.round(biH / 2) || f.h      // ICO 里 biHeight 是「两倍高」（含 AND 掩码）
      if (!width || !height) continue
      const start = hdrSize >= 40 ? hdrSize : 40
      const need = width * height * 4
      if (data.length < start + need) continue
      const px = Buffer.alloc(need)
      for (let y = 0; y < height; y++) {             // 行序自下而上
        data.copy(px, y * width * 4, start + (height - 1 - y) * width * 4, start + (height - y) * width * 4)
      }
      const im = nativeImage.createFromBitmap(px, { width, height })
      if (im && !im.isEmpty()) return im
    }
    return null
  }

  /** 任意图片 buffer → { u: dataURL, s: 原始边长 }；解不开就返回 null（调用方跳过） */
  function iconToDataUrl(buf, type) {
    if (!buf || !buf.length) return null
    const t = (type || '').toLowerCase()
    const head = buf.slice(0, 220).toString('utf8')
    // SVG 不栅格化：它是矢量，交给 <img> 缩放到多大都清楚
    if (t.includes('svg') || /^\s*(<\?xml|<svg)/i.test(head)) {
      return { u: 'data:image/svg+xml;base64,' + buf.toString('base64'), s: 512 }
    }
    let img = nativeImage.createFromBuffer(buf)
    if (!img || img.isEmpty()) img = icoDecode(buf)
    if (!img || img.isEmpty()) return null
    const sz = img.getSize()
    let w = sz.width | 0, h = sz.height | 0
    if (!w || !h) return null
    const src = Math.max(w, h, icoMaxEdge(buf))
    if (w > ICON_MAX_PX || h > ICON_MAX_PX) {
      const k = ICON_MAX_PX / Math.max(w, h)
      w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k))
      img = img.resize({ width: w, height: h, quality: 'best' })
    }
    const png = img.toPNG()
    if (!png || !png.length) return null
    return { u: 'data:image/png;base64,' + png.toString('base64'), s: src }
  }

  const iconAttr = (tag, name) => {
    const m = new RegExp(name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i').exec(tag)
    return m ? (m[2] != null ? m[2] : m[3] != null ? m[3] : m[4] || '') : ''
  }
  function iconAbsUrl(href, base) {
    if (/^data:image\//i.test(href)) return href
    try { return new URL(href, base).href } catch (_e) { return '' }
  }
  /** 从首页 HTML 里挑图标声明，按声明尺寸从大到小排 */
  function iconLinks(html, base) {
    const out = []
    for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
      const rel = (iconAttr(tag, 'rel') || '').toLowerCase()
      if (!rel || /mask-icon/.test(rel)) continue
      if (!/(^|\s)(icon|shortcut icon|apple-touch-icon|apple-touch-icon-precomposed)(\s|$)/.test(rel)) continue
      const href = iconAbsUrl(iconAttr(tag, 'href'), base)
      if (!href) continue
      const type = (iconAttr(tag, 'type') || '').toLowerCase()
      const svg = type.includes('svg') || /\.svg(\?|$)/i.test(href)
      let px = 0
      const m = /(\d+)\s*x\s*(\d+)/i.exec(iconAttr(tag, 'sizes'))
      if (m) px = Math.max(+m[1], +m[2])
      if (!px && /apple-touch-icon/.test(rel)) px = 180
      if (!px && svg) px = 512
      out.push({ href, px, svg })
    }
    out.sort((a, b) => b.px - a.px)
    return out.filter((x, i, a) => a.findIndex(y => y.href === x.href) === i)
  }

  async function iconGrabOne(pageUrl) {
    let origin = ''
    try {
      const u = new URL(pageUrl)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
      origin = u.origin
    } catch (_e) { return null }

    // 单站点总预算 12s：慢站点（国内访问 pinterest/pixiv 这种）不能把整批拖死。
    // 实测教训：逐个串行 + 每个 6~8s 超时，一个坏站点就能让一批卡 5 分钟。
    const t0 = Date.now()
    const over = () => Date.now() - t0 > 12000

    // ① apple-touch-icon：一次请求拿到 180，命中率最高
    for (const p of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) {
      if (over()) return null
      const r = await iconHttpGet(origin + p, 4000)
      if (!r || !/image\//.test(r.type)) continue
      const out = iconToDataUrl(r.buf, r.type)
      if (out && out.s >= 96) { out.t = Date.now(); out.src = origin + p; return out }
    }
    // ② 首页声明
    if (!over()) {
      const page = await iconHttpGet(pageUrl, 5000, 400 * 1024)
      if (page && /html|xml/.test(page.type)) {
        const html = page.buf.toString('utf8', 0, 400000)   // 只看前 400KB：图标声明总在 head 里
        for (const l of iconLinks(html, page.url || pageUrl).slice(0, 3)) {
          if (over()) return null
          if (/^data:image\//i.test(l.href)) {
            return { u: l.href, s: l.px || 64, t: Date.now(), src: 'inline' }
          }
          const r = await iconHttpGet(l.href, 4000)
          if (!r) continue
          const out = iconToDataUrl(r.buf, r.type || (l.svg ? 'image/svg+xml' : ''))
          if (out) { out.t = Date.now(); out.src = l.href; return out }
        }
      }
    }
    // ③ 兜底：约定路径里挨个试。只有 /favicon.png 或 /favicon.svg 的站不少
    for (const p of ['/favicon.ico', '/favicon.png', '/apple-touch-icon-180x180.png', '/favicon.svg']) {
      if (over()) break
      const r3 = await iconHttpGet(origin + p, 3000)
      if (!r3 || !r3.buf.length) continue
      const out = iconToDataUrl(r3.buf, r3.type)
      if (out) { out.t = Date.now(); out.src = origin + p; return out }
    }
    return null
  }

  ipcMain.handle('icon:all', () => iconStore.hosts)
  ipcMain.handle('icon:grab', async (_e, payload) => {
    const p = Array.isArray(payload) ? { urls: payload } : (payload || {})
    const urls = Array.isArray(p.urls) ? p.urls : []
    const force = !!p.force
    const todo = []
    const seen = new Set()
    for (const u of urls) {
      let o = ''
      try { o = new URL(u).origin } catch (_e) { continue }
      if (seen.has(o) || iconInFlight.has(o)) continue
      seen.add(o)
      const cur = iconStore.hosts[o]
      // 抓过就不重复抓（失败也记时间戳，7 天内不再试）：启动阶段不能变成一轮爬虫
      if (!force && iconFresh(cur)) continue
      todo.push({ o, u })
      if (todo.length >= 12) break           // 一批 12 个并发：单次 IPC 最多 ~15 秒
    }
    // 一批之内**并发**跑：串行时 6 个慢站点能把一次 IPC 拖到几分钟，
    // 外壳那边是 await 的，等于整个升级停在第一个坏站点上不动（实测卡在第 12 个）。
    const got = {}
    await Promise.all(todo.map(async (t) => {
      iconInFlight.add(t.o)
      try {
        const r = await iconGrabOne(t.u)
        if (r) { iconStore.hosts[t.o] = r; got[t.o] = r }
        else if (!iconStore.hosts[t.o]) iconStore.hosts[t.o] = { u: '', s: 0, t: Date.now(), fail: 1 }
      } catch (_e) { /* 单个站点失败不影响整批 */ }
      iconInFlight.delete(t.o)
    }))
    if (Object.keys(got).length) iconSaveSoon()
    return got
  })

  // ===== 页内查找（⌘F，2026-10-27）=====
  // 三个坑叠在一起，这一块是按实测结论写的，别按文档改回去：
  //
  // ① findNext:false 静默失效。它只发一个 requestId，**不派发 found-in-page**、不画高亮。
  //    绕过办法（反直觉）：先 stopFindInPage('clearSelection') 清场，再用 findNext:true 调用 ——
  //    没有活跃会话时它执行的就是一次全新查找，这条路事件是通的。
  // ② findInPage 会把焦点从我们的输入框偷到 webview（Electron #22880，十年没修）。
  //    所以**不能**靠输入框收键：查找条打开期间，主进程在 before-input-event 里截获字符
  //    /Backspace/Enter/Esc，转成 find-key 发给外壳，由外壳改写输入框内容。
  // ③ 用户点一下网页 = 他想在页面里打字了：input-event 的 mouseDown 会解绑（findBarWcId=0），
  //    查找条留在屏幕上，但键盘交还页面 —— 与 Chrome 一致。
  //    （变量在文件顶部声明：web-contents-created 里也要读它）
  ipcMain.handle('find:start', (e, payload) => {
    const p = payload || {}
    const wc = webContents.fromId(Number(p.wcId))
    if (!wc || wc.isDestroyed()) return { ok: false, error: '标签已关闭' }
    findBarWcId = Number(p.wcId)
    const text = String(p.text || '')
    if (!text) { try { wc.stopFindInPage('clearSelection') } catch (_e) {} return { ok: true, requestId: 0 } }
    if (!p.findNext) { try { wc.stopFindInPage('clearSelection') } catch (_e) { /* 清场失败也继续 */ } }
    const requestId = wc.findInPage(text, { forward: p.forward !== false, findNext: true })
    return { ok: true, requestId }
  })
  ipcMain.handle('find:stop', (e, payload) => {
    const p = payload || {}
    findBarWcId = 0
    const wc = webContents.fromId(Number(p.wcId))
    if (!wc || wc.isDestroyed()) return { ok: false }
    try { wc.stopFindInPage(p.action === 'keep' ? 'keepSelection' : 'clearSelection') } catch (_e) {}
    return { ok: true }
  })

  // ===== 网页打印 / 开发者工具（2026-10-27）=====
  // <webview> 标签上没有 print()/openDevTools()，只能回主进程拿 webContents
  ipcMain.handle('wc-print', async (_e, wcId) => {
    const wc = webContents.fromId(Number(wcId))
    if (!wc || wc.isDestroyed()) throw new Error('标签已关闭')
    return new Promise((resolve) => {
      wc.print({ silent: false, printBackground: true }, (ok, reason) => resolve({ ok, reason: reason || '' }))
    })
  })
  ipcMain.handle('wc-devtools', (_e, wcId) => {
    const wc = webContents.fromId(Number(wcId))
    if (!wc || wc.isDestroyed()) throw new Error('标签已关闭')
    if (wc.isDevToolsOpened()) { wc.closeDevTools(); return { ok: true, open: false } }
    wc.openDevTools({ mode: 'detach' })
    return { ok: true, open: true }
  })

  // 小窗 → 主窗提升：Arc 的「在 Arc 中打开」闭环（新标签进主窗 + 关小窗）
  // 提升场景不重复留痕（页面已经进主窗标签了），先打 skip 标记再关
  ipcMain.on('little-promote', (e, url) => {
    if (win && !win.isDestroyed() && /^https?:\/\//.test(url || '')) {
      win.webContents.send('open-url-in-new-tab', url)
      win.show(); win.focus()
    }
    const w = BrowserWindow.fromWebContents(e.sender)
    if (w && !w.isDestroyed()) {
      littleMeta.set(w.id, { ...(littleMeta.get(w.id) || {}), skip: true })
      w.close()
    }
  })

  // 外壳激活标签时同步给扩展系统（chrome.tabs.onActivated / query 的 active 态）
  ipcMain.on('tab-activated', (_e, wcId) => {
    // 去重是**必须**的（2026-10-27 血案：界面疯狂闪烁）：
    // 外壳 activate → tab-activated → extensions.selectTab → 扩展库派发 chrome.tabs.onActivated
    // → 某个扩展回敬 tabs.update({active:true}) → 我们的 selectTab 回调 → 外壳再 activate …
    // 一旦闭环就是每秒两千次重渲染。只要「激活态没变」就不往下传，环立刻断。
    if (wcId === activeWcId) return
    activeWcId = wcId   // Ctrl API 的默认操作目标跟着走
    try {
      const wc = webContents.fromId(wcId)
      if (wc && extensions) extensions.selectTab(wc)
    } catch (_err) { /* wc 已销毁时忽略 */ }
  })

  win = new BrowserWindow({
    width: 1200,
    height: 800,
    ...APP_ICON,                           // 应用图标（Linux/Windows 窗口图标）
    titleBarStyle: 'hiddenInset',          // 隐藏原生标题栏，红绿灯浮在自绘 UI 上
    trafficLightPosition: { ...TL_POS },   // 与 win-buttons 里重写的位置同源（见 TL_POS）
    webPreferences: {
      webviewTag: true,                    // 允许页面里用 <webview> 标签承载真实网页
      sandbox: false,                      // preload 要 require electron-chrome-extensions（沙箱内 require 受限）
      preload: path.join(__dirname, 'preload.js'),
    },
  })
  win.loadFile('index.html')

  // 主窗口只许停在 index.html 上（第二道闸，第一道是 ctrlIsTabWC）。
  // 外壳被导航到外部站点 = 应用界面消失：窗口还在、标签全丢、ol_open 一律失效。
  // 正常流程里没有任何地方需要主窗口导航去别处（网页全在 webview 里），所以这里可以一刀切拦掉。
  win.webContents.on('will-navigate', (e, url) => {
    if (/\/index\.html(\?|#|$)/.test(url || '') || (url || '').startsWith('file://' + path.join(__dirname, 'index.html'))) return
    e.preventDefault()
    console.log('[shell] 拦截主窗口导航 ->', String(url).slice(0, 160))
  })
  // 外壳里的 window.open / target=_blank 也不该在主人格里打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url || '')) {
      win.webContents.send('open-url-in-new-tab', url)
    }
    return { action: 'deny' }
  })

  // Agent 控制接口：本机 HTTP 服务，127.0.0.1 only
  const ctrlPort = Number((process.env.OPENLOOM_CTRL_PORT || process.env.MINI_ARC_CTRL_PORT)) || 8787
  http.createServer(ctrlHandle).listen(ctrlPort, '127.0.0.1', () => {
    console.log(`[ctrl] Agent 控制接口已就绪 -> http://127.0.0.1:${ctrlPort} （CLI: node arcctl.js help）`)
  })

  // 加载本地扩展（未打包目录，等价于 Chrome 的「加载已解压的扩展程序」）
  // 启停受 userData/ext-prefs.json 管理（设置页「内置插件」写入，IPC 应用）
  const EXT_DIR = path.join(__dirname, 'extensions')
  // 显示名解析：manifest.name 常见 __MSG_appName__，必须去 _locales/<default_locale>/messages.json 取真名，
  // 否则界面上会看到字面的 "__MSG_appName__"（Eagle 就是这种写法）。
  const extDisplayName = (dir, mf) => {
    let n = String((mf && mf.name) || '')
    const m = /^__MSG_(.+)__$/.exec(n)
    if (m) {
      const key = m[1]
      const locales = [mf.default_locale || 'en', 'en', 'zh_CN', 'zh_TW']
      for (const loc of locales) {
        try {
          const msgs = JSON.parse(fs.readFileSync(path.join(dir, '_locales', loc, 'messages.json'), 'utf8'))
          const hit = msgs[key] || msgs[key.toLowerCase()]
          if (hit && hit.message) { n = hit.message; break }
        } catch (_e) { /* 该语种没有就换下一个 */ }
      }
      if (/^__MSG_/.test(n)) n = path.basename(dir)
    }
    return n || path.basename(dir)
  }
  // 判断某个目录的 manifest 是否「真能用」：它引用的入口文件必须存在。
  // 为什么需要：videospeed 根目录留着一份构建模板 manifest（version 0.0.0，background.js 根本不在），
  // 只按「有没有 manifest.json」判断就会先命中模板，加载报「无法加载背景脚本」。
  const manifestUsable = (dir, mf) => {
    if (!mf || typeof mf !== 'object') return false
    const must = []
    if (mf.background) {
      const bg = mf.background
      if (typeof bg.service_worker === 'string') must.push(bg.service_worker)
      if (typeof bg.page === 'string') must.push(bg.page)
      for (const s of bg.scripts || []) must.push(s)
    }
    if (mf.action && mf.action.default_popup) must.push(mf.action.default_popup)
    if (mf.browser_action && mf.browser_action.default_popup) must.push(mf.browser_action.default_popup)
    for (const cs of mf.content_scripts || []) for (const j of cs.js || []) must.push(j.replace(/^\//, ''))
    for (const m of must) {
      if (!m) return false
      if (!fs.existsSync(path.join(dir, m))) return false
    }
    return true
  }
  const readManifest = (dir) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) } catch (_e) { return null }
  }
  // 扫描 extensions/ 自动发现扩展：一层目录能用就用；不能用再往下一层找（videospeed/dist、
  // I-dont-care-about-cookies/src 这种构建产物布局）。
  // 为什么改成扫描：以前是一份写死的三名清单，装一个新扩展要改代码 + 重启。现在丢进目录即生效。
  const scanExtDir = () => {
    const out = []
    let entries = []
    try { entries = fs.readdirSync(EXT_DIR, { withFileTypes: true }) } catch (_e) { return out }
    const consider = (dir) => {
      const mf = readManifest(dir)
      if (mf && manifestUsable(dir, mf)) { out.push(dir); return true }
      return false
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const lv1 = path.join(EXT_DIR, ent.name)
      if (consider(lv1)) continue
      let subs = []
      try { subs = fs.readdirSync(lv1, { withFileTypes: true }) } catch (_e) { continue }
      for (const s of subs) {
        if (!s.isDirectory() || s.name.startsWith('.')) continue
        consider(path.join(lv1, s.name))
      }
    }
    return out
  }
  // 候选清单**不是常量**（2026-10-27 修）：旧版在 app ready 时扫一次就固化，
  // 于是之后丢进 extensions/ 的目录永远进不了清单 —— 「装扩展要重启」的唯一原因就在这里，
  // 跟 Electron 无关。loadExtension 本来就是运行时 API（下面 ext-prefs:apply 一直在用它做启停）。
  // Chrome 的「加载已解压的扩展程序」同理，走的是浏览器运行中的服务方法，不需要重启进程。
  let candidates = []
  const refreshCandidates = () => {
    candidates = scanExtDir().map((dir) => [extDisplayName(dir, readManifest(dir) || {}), dir])
    return candidates
  }
  refreshCandidates()
  console.log('[ext] 候选:', candidates.map(([n, d]) => n + ' ← ' + path.relative(EXT_DIR, d)).join(' | ') || '（空）')
  const extPrefsPath = path.join(app.getPath('userData'), 'ext-prefs.json')
  const readExtDisabled = () => {
    try { const v = JSON.parse(fs.readFileSync(extPrefsPath, 'utf8')); return Array.isArray(v.disabled) ? v.disabled : [] }
    catch (_e) { return [] }
  }
  const writeExtDisabled = (disabled) => {
    try { fs.writeFileSync(extPrefsPath, JSON.stringify({ disabled }, null, 2)) }
    catch (err) { console.error('[ext] prefs 写入失败:', err.message) }
  }
  // 已加载扩展 → 候选清单里的 key（禁用名单用的就是 key，不是 manifest 的 name）
  // key 取**相对 extensions/ 的目录路径**而不是显示名：显示名会随上游改品牌名/本地化而漂，
  // 一旦漂了，用户之前点的「禁用」就对不上，表现为「开关拨了没反应」。
  // （历史坑：旧版用 ext.name 判断卸载、用 candidate name 判断装载，两者对不上就会刚卸载又装回来）
  const candKeyOf = (ext) => {
    const p = ext.path || ''
    const hit = candidates.find(([, dir]) => p && (dir === p || p.startsWith(dir + '/') || dir.startsWith(p + '/')))
    return hit ? path.relative(EXT_DIR, hit[1]) : (ext.name || '')
  }
  const listLoadedExts = () => {
    const all = ses.extensions && ses.extensions.getAllExtensions
      ? ses.extensions.getAllExtensions() : ses.getAllExtensions()
    // 顺带给出 options / popup 页：管理通道③「在网页中打开」要打开的是扩展**自己的**页面，
    // 直接开 chrome-extension://<id>/ 多数扩展是 404（根目录没有 index.html）
    return (all || []).map((e) => {
      const mf = e.manifest || {}
      const act = mf.action || mf.browser_action || {}
      return {
        id: e.id, name: e.name, key: candKeyOf(e), version: e.version, path: e.path || '',
        options: mf.options_page || (mf.options_ui && mf.options_ui.page) || '',
        popup: act.default_popup || '',
        homepage: mf.homepage_url || '',
      }
    })
  }
  // 候选目录是否已在加载清单里（路径前缀匹配为主——manifest name 可能是 __MSG_ 本地化变量，不可靠）
  const isCandidateLoaded = (dir, loaded) =>
    loaded.some((e) => (e.path && (e.path === dir || dir.startsWith(e.path + '/') || e.path.startsWith(dir + '/'))))
  const extDisabled = readExtDisabled()
  for (const [name, dir] of candidates) {
    if (extDisabled.includes(name)) { console.log(`[ext] ⊘ ${name}: 已在设置中禁用，跳过加载`); continue }
    try {
      const info = await ses.extensions.loadExtension(dir, { allowFileAccess: true })
      console.log(`[ext] ✓ ${name} -> id=${info.id} v${info.version}`)
    } catch (err) {
      console.error(`[ext] ✗ ${name}: ${err.message}`)
    }
  }
  const listAll = listLoadedExts()
  console.log('[ext] 已加载清单:', listAll.map((e) => e.name).join(' | '))

  // 设置页的扩展管理：查询 / 应用。
  // 「应用」同时兼任「重新扫描」：每次都先刷新候选清单，所以新增/移走目录都能就地生效，
  // 不需要重启（重启只应该在改动主进程代码时才需要）。
  ipcMain.handle('ext-prefs:get', () => ({ list: listLoadedExts(), disabled: readExtDisabled() }))
  ipcMain.handle('ext-prefs:apply', async (_e, payload) => {
    const disabled = Array.isArray(payload && payload.disabled) ? payload.disabled : []
    writeExtDisabled(disabled)
    // 目录可读才刷新 + 做「目录已移走」的清退。读不到时保持原样，
    // 否则一次权限异常就会把全部扩展卸掉。
    const canScan = fs.existsSync(EXT_DIR)
    const before = new Set(candidates.map(([, dir]) => path.relative(EXT_DIR, dir)))
    if (canScan) refreshCandidates()
    const known = candidates.map(([name, dir]) => ({ name, key: path.relative(EXT_DIR, dir) }))
    const knownKeys = new Set(known.map((k) => k.key))
    const results = []
    const added = []
    const removed = []
    const unloadable = new Set(disabled)
    // 卸载：①被禁用的 ②目录已经被移走的（Chrome 里删掉目录扩展就失效，这里照做）
    for (const ext of listLoadedExts()) {
      const key = ext.key
      const byDisabled = unloadable.has(key) || unloadable.has(ext.name)
      const goneDir = canScan && !knownKeys.has(key)
      if (!byDisabled && !goneDir) continue
      try {
        if (ses.extensions && ses.extensions.removeExtension) await ses.extensions.removeExtension(ext.id)
        else await ses.removeExtension(ext.id)
        results.push(`- ${ext.name}`)
        removed.push({ name: ext.name, key })
      } catch (err) { results.push(`! ${ext.name}: ${err.message}`) }
    }
    // 装载：候选清单中未加载且未被禁用的
    const loaded = listLoadedExts()
    for (const [name, dir] of candidates) {
      const key = path.relative(EXT_DIR, dir)
      if (isCandidateLoaded(dir, loaded) || unloadable.has(key) || unloadable.has(name)) continue
      try {
        const info = await ses.extensions.loadExtension(dir, { allowFileAccess: true })
        results.push(`+ ${name} (id=${info.id})`)
        added.push({ name, key, id: info.id, version: info.version, fresh: !before.has(key) })
      } catch (err) { results.push(`! ${name}: ${err.message}`) }
    }
    console.log('[ext] prefs apply:', results.join(' ') || '（无变化）')
    return { ok: true, results, added, removed, candidates: known }
  })

  // ===== 扩展冒烟测试（MINI_ARC_EXT_TEST=1 时启用）=====
  // 隐藏窗口加载 xiumi.us，转发页面控制台——内容脚本注入失败会在这里现形
  if ((process.env.OPENLOOM_EXT_TEST || process.env.MINI_ARC_EXT_TEST)) {
    console.log('[test] declarativeNetRequest API:', typeof ses.declarativeNetRequest)
    ses.serviceWorkers.on('console-message', (_event, details) => {
      const d = details || {}
      console.log('[sw-console]', String(d.message || '').slice(0, 250))
    })
    ses.serviceWorkers.on('registration-completed', (_event, details) => {
      console.log('[sw] registration-completed:', JSON.stringify((details && details.scope) || ''))
    })
    const t = new BrowserWindow({ show: false, webPreferences: { webviewTag: false } })
    // 签名同 SW：(event, level, message, line, sourceId)。取 message 那一项。
    t.webContents.on('console-message', (_event, level, message) => {
      console.log('[page-console]', `[${level}]`, String(message || '').slice(0, 300))
    })
    t.loadURL('https://xiumi.us')
    setTimeout(() => {
      console.log('[test] 冒烟测试结束')
      app.quit()
    }, 20000)
  }

  // 预热连接：启动时就把常用站点 TLS 握手做完（冷加载国外站握手要 2.5s+，
  // 提前并行建连，用户导航时就是暖连接——Chrome 感觉快的主要原理之一）
  try {
    if (ses.preconnect) {
      ses.preconnect([
        'https://www.bing.com',
        'https://www.baidu.com',
        'https://www.google.com',
        'https://www.zhihu.com',
        'https://www.bilibili.com',
      ], 2)
    }
  } catch (_e) { /* 老版本 Electron 无此 API，跳过 */ }
})

// ===== 网页内的浏览器级快捷键（2026-10-27）=====
// 焦点在 <webview> 里时，按键只到 guest，壳层的 keydown 永远收不到 ——
// 这就是「⌘F 没反应」的根本原因，跟菜单位置那种 bug 完全两码事。
// 做法：before-input-event 里按白名单截获，preventDefault（别让网页自己再响应一次），
// 归一成与壳层快捷键表同格式的串（"Mod+Shift+T"）转发过去。
// 只看白名单：不碰网页自己的快捷键（⌘A / ⌘C / ⌘S 之类原样交给页面）。
function guestComb(input) {
  if (!input) return ''
  const code = String(input.code || '')
  let k = ''
  let m
  if ((m = /^Key([A-Z])$/.exec(code))) k = m[1]
  else if ((m = /^Digit([0-9])$/.exec(code))) k = m[1]
  else if ((m = /^Numpad([0-9])$/.exec(code))) k = m[1]
  else if (code === 'Minus') k = '-'
  else if (code === 'Equal') k = '='
  else if (code === 'Tab') k = 'Tab'
  else if (code === 'BracketLeft') k = '['
  else if (code === 'BracketRight') k = ']'
  if (!k) return ''
  const parts = []
  if (input.meta || input.control) parts.push('Mod')
  if (input.alt) parts.push('Alt')
  if (input.shift) parts.push('Shift')
  parts.push(k)
  return parts.join('+')
}
const GUEST_SHORTCUTS = new Set([
  'Mod+F', 'Mod+P',
  'Mod+=', 'Mod+Shift+=', 'Mod+-', 'Mod+0',
  'Mod+Shift+T', 'Mod+Shift+B',
  'Mod+1', 'Mod+2', 'Mod+3', 'Mod+4', 'Mod+5', 'Mod+6', 'Mod+7', 'Mod+8', 'Mod+9',
  'Mod+Tab', 'Mod+Shift+Tab',   // macOS 上是 ⌃Tab（⌘Tab 被系统占了，收不到）
  'Mod+Alt+I',                  // ⌥⌘I 开发者工具
])

app.on('web-contents-created', (_e, contents) => {
  if (contents.getType() === 'webview') {
    // 把每个 webview 登记进扩展系统的 tab 表（chrome.tabs 才看得到它们）
    const hostWin = contents.hostWebContents
      ? BrowserWindow.fromWebContents(contents.hostWebContents)
      : win
    if (extensions) extensions.addTab(contents, hostWin)

    // 网页里 target="_blank" / window.open 的路由：
    // 主窗口的 webview → 开成主窗口新标签；小窗等 → 原地打开
    contents.setWindowOpenHandler(({ url }) => {
      if (win && contents.hostWebContents === win.webContents) {
        win.webContents.send('open-url-in-new-tab', url)
      } else {
        contents.loadURL(url)
      }
      return { action: 'deny' }
    })
    // 全局 Tab 键：网页内部按键外壳收不到，用 before-input-event 截获后转发给外壳
    // 已知限制：网页自己的输入框里按 Tab 也会唤出面板（外壳无法感知网页焦点位置）
    contents.on('before-input-event', (event, input) => {
      // 查找条打开期间：键盘归查找条（findInPage 会把焦点偷走，见 find:start 注释）
      if (findBarWcId && findBarWcId === contents.id && input.type === 'keyDown') {
        const key = input.key || ''
        const printable = key.length === 1 && !input.meta && !input.control
        if (printable || key === 'Backspace' || key === 'Enter' || key === 'Escape') {
          event.preventDefault()
          if (win) win.webContents.send('find-key', { key, shift: !!input.shift })
          return
        }
      }
      if (input.type === 'keyDown' && input.key === 'Tab'
          && !input.meta && !input.control && !input.alt && !input.shift) {
        event.preventDefault()
        if (win) win.webContents.send('palette-toggle')
        return
      }
      // 浏览器级快捷键（2026-10-27）：焦点在网页里时，⌘F / ⌘+ / ⌘1… 全被 guest 吃掉了，
      // 外壳的 keydown 根本不会触发。白名单截获 → preventDefault（别让网页自己再响应一次）
      // → 归一成 "Mod+Shift+T" 这种串发给外壳，外壳按自己的快捷键表执行。
      const comb = guestComb(input)
      if (!comb || !GUEST_SHORTCUTS.has(comb)) return
      event.preventDefault()
      if (win) win.webContents.send('ol-shortcut', comb)
    })
    // 页内查找的计数（2026-10-27）：<webview> 的 'found-in-page' DOM 事件在本机
    // 实测**不触发**（findInPage 返回了 requestId，事件却不来）。改走主进程转发 ——
    // webContents 上的同名事件是可靠的，外壳拿到 wcId 自己判断是不是当前页。
    contents.on('found-in-page', (_ev, result) => {
      if (!win || win.isDestroyed()) return
      win.webContents.send('find-result', {
        wcId: contents.id,
        matches: (result && result.matches) || 0,
        active: (result && result.activeMatchOrdinal) || 0,
        final: !!(result && result.finalUpdate),
      })
    })
    // 用户点了网页 = 他想在页面里打字：把键盘交还给页面（查找条留在屏幕上，与 Chrome 一致）
    try {
      contents.on('input-event', (_ev, ie) => {
        if (findBarWcId && findBarWcId === contents.id && ie && ie.type === 'mouseDown') findBarWcId = 0
      })
    } catch (_e) { /* 旧内核没有 input-event，退化为「查找条开着时网页收不到键盘」，可接受 */ }

    // ===== 网页右键菜单（2026-10-27）=====
    // Electron 的 guest 没有默认右键菜单，什么都不做就是「右键 = 没反应」。
    // 这里只做转发，菜单由壳层用 .u-menu 画 —— 与插件栏 / Spaces 同一套视觉，
    // 而且菜单项能在设置里逐条开关（原生 Menu 做不到这件事）。
    // 只转发主窗口的 guest：小窗（Little）是独立上下文，不共享外壳状态。
    contents.on('context-menu', (_ev, params) => {
      if (!win || win.isDestroyed() || contents.hostWebContents !== win.webContents) return
      win.webContents.send('web-ctx-menu', {
        wcId: contents.id,
        params: {
          x: params.x, y: params.y,
          pageURL: params.pageURL, linkURL: params.linkURL, srcURL: params.srcURL,
          selectionText: params.selectionText || '',
          isEditable: !!params.isEditable,
          mediaType: params.mediaType || 'none',
          hasImageContents: !!params.hasImageContents,
          editFlags: params.editFlags || {},
          titleText: params.titleText || '',
          misspelledWord: params.misspelledWord || '',
          dictionarySuggestions: (params.dictionarySuggestions || []).slice(0, 3),
        },
      })
    })
  }
})

app.on('window-all-closed', () => app.quit())
