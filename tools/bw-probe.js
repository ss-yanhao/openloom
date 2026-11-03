// bw-probe —— Bitwarden 自动填充链路复验探针（一次性，不参与 OpenLoom 运行）
//
// 要回答的问题：扩展能加载、SW 能跑、popup 能渲染 —— 这些都验过了，
// 但「点密码框弹 Bitwarden 自己的下拉框」这条链路从没验通。
//
// 本探针的假设：Bitwarden MV3 的 autofill 脚本注入走 chrome.scripting.executeScript
// （background.js 的 ScriptInjectorService，PU.isManifestVersion(3) 分支），
// 而 electron-chrome-extensions 4.9.0 的支持清单里没有 chrome.scripting
// （只有 tabs.executeScript / tabs.insertCSS，那是 MV2 的老接口）。
// 若假设成立，manifest 里声明的内容脚本会照常注入、照常发 triggerAutofillScriptInjection，
// 但后台收到消息后调 chrome.scripting 会抛 TypeError，autofill 永远 bootstrap 不起来。
//
// ⚠️ 全程后台：不显示窗口、不抢焦点、不占 Dock。
// 跑法（必须摘掉 ELECTRON_RUN_AS_NODE，否则 electron 会按 node 跑）：
//   env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron \
//     tools/bw-probe.js --no-sandbox
//
// 输出：一行 JSON 结果（OK:/FAIL: 前缀便于 grep）+ 人类可读日志。

const { app, BrowserWindow, session } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const http = require('node:http')

const { ElectronChromeExtensions } = require('electron-chrome-extensions')

// ⚠️ 绝不要加 --no-sandbox：会让 service-worker 型 preload 加载失败，
// 于是 SW 里的 chrome.webNavigation 变成 undefined，Bitwarden 的 background.js
// 在顶层就抛 TypeError，SW 注册失败（status 15）——整条 autofill 链路直接死。
// e-c-e 的 README「Limitations」里点名过这件事，本次排查差点被它误导。
const os = require('node:os')
const UD = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-bw-probe-'))
app.setPath('userData', UD)

const ROOT = path.join(__dirname, '..')
const EXT_DIR = path.join(ROOT, 'extensions', 'bitwarden')
const PAGE = path.join(__dirname, 'pw-test.html')

// 后台运行的三件套：别占 Dock、别抢焦点、别弹窗
if (app.dock) { try { app.dock.hide() } catch (_e) {} }
app.commandLine.appendSwitch('disable-renderer-backgrounding')

const swLogs = []
const pageLogs = []
const out = {
  electron: process.versions.electron,
  probe: 'bw-autofill',
  steps: {},
}

function log(...a) { console.log('[bw-probe]', ...a) }

// 一条极简静态服务器：file:// 下扩展的内容脚本注入行为与 http 不完全一样，
// 用 http 更接近真实浏览网页的情形。
function serve(dir, port) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'pw-test.html'
      const f = path.join(dir, rel)
      if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); return res.end('nope') }
      const ext = path.extname(f)
      const type = ext === '.html' ? 'text/html; charset=utf-8'
        : ext === '.js' ? 'application/javascript'
        : ext === '.css' ? 'text/css' : 'application/octet-stream'
      res.writeHead(200, { 'content-type': type })
      fs.createReadStream(f).pipe(res)
    })
    srv.on('error', reject)
    srv.listen(port, '127.0.0.1', () => resolve(srv))
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

app.whenReady().then(async () => {
  const ses = session.defaultSession

  // ===== 扩展系统（与 main.js 同款接线）=====
  const extensions = new ElectronChromeExtensions({
    license: 'GPL-3.0',
    session: ses,
    createTab: async () => [win.webContents, win],
    selectTab: () => {},
    removeTab: () => {},
  })

  // 与 main.js 保持一致：preload 由 e-c-e 构造函数内部 prependPreload() 注册；
  // 探针里也**不要**再手动注册一遍（会让 preload 变 4 项、chrome.* 被包两层）。
  if (typeof ses.registerPreloadScript !== 'function') {
    ses.setPreloads([require.resolve('electron-chrome-extensions/preload')])
  }
  ElectronChromeExtensions.handleCRXProtocol(ses)

  // SW 控制台：这是本次最重要的观测面 —— 注入失败的 TypeError 会打在这里
  // 签名是 (event, messageDetails)，消息在第二个参数里 —— 写成 (e)=>e.message
  // 会永远拿到 undefined，这正是 main.js:2526 那个 bug 的同一处坑。
  ses.serviceWorkers.on('console-message', (_event, details) => {
    const msg = String((details && details.message) || '')
    if (!msg) return
    swLogs.push(`[lvl${details.level}] ${msg.slice(0, 400)}`)
  })
  ses.serviceWorkers.on('registration-completed', (_e, details) => {
    log('SW registration-completed:', JSON.stringify(details && details.scope))
  })

  // ===== 隐藏窗口 =====
  global.win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,                       // 关键：不显示 = 不抢焦点
    webPreferences: { webviewTag: true, sandbox: false },
  })
  win.webContents.on('console-message', (_event, _level, message) => {
    if (message) pageLogs.push(String(message).slice(0, 400))
  })

  // ⚠️ 移植自 main.js 的关键一步：**在 web-contents-created 那一刻就登记 tab**。
  // 真实外壳就是这么做的；而早先的探针是「页面 dom-ready 之后」才 addTab，
  // 那个时间差让扩展看不到这次导航——content_scripts 的 document_start 注入
  // 和 webNavigation.onCommitted 全都错过了，于是探针拿不到任何 Bitwarden 痕迹，
  // 又把这份「沉默」误判成 OpenLoom 不支持。这是本次最大的探针自身缺陷。
  const guestIds = new Set()
  win.webContents.on('did-attach-webview', (_e, wc) => { try { extensions.addTab(wc, win); guestIds.add(wc.id) } catch (_err) {} })

  // 用探针专用宿主页，不用 index.html —— 外壳启动就会开 Bing，
  // 那样测到的 webview 是 bing.com 而不是我们的测试表单。
  await win.loadFile(path.join(__dirname, 'bw-probe-host.html')).catch(() => {})

  // ===== 加载扩展 =====
  let extInfo = null
  try {
    extInfo = await ses.extensions.loadExtension(EXT_DIR, { allowFileAccess: true })
    out.steps.loaded = { ok: true, id: extInfo && extInfo.id, name: extInfo && extInfo.name }
    log('扩展已加载:', extInfo && extInfo.id)
  } catch (err) {
    out.steps.loaded = { ok: false, error: String(err && err.message || err) }
    log('扩展加载失败:', err && err.message)
  }

  // ===== 起测试页（真实 http，最接近浏览网页）=====
  let srv = null
  let url = ''
  try {
    srv = await serve(__dirname, 8899)
    url = 'http://127.0.0.1:8899/pw-test.html'
  } catch (_e) {
    url = 'file://' + PAGE
  }
  log('测试页:', url)

  // 用一个 webview 承载（与真实标签一致，扩展系统才认它是 tab）
  // 复用宿主页里已有的 <webview id="t">：动态新建的那个不会被 dom-ready 绑定。
  const opened = await win.webContents.executeJavaScript(`
    new Promise((resolve) => {
      const wv = document.getElementById('t')
      if (!wv) return resolve('no #t')
      wv.addEventListener('dom-ready', () => resolve(true), { once: true })
      setTimeout(() => resolve(false), 15000)
      wv.src = ${JSON.stringify(url)}
    })
  `).catch((e) => 'err:' + String(e && e.message || e))
  out.steps.webviewReady = opened
  log('webview dom-ready:', opened)

  // tab 已在 did-attach-webview 里登记过了；这里只是把 guest 取出来做观测。
  const { webContents } = require('electron')
  let guest = null
  try {
    const all = webContents.getAllWebContents().filter((w) => w.getType() === 'webview')
    out.steps.webviewCount = all.length
    for (const wc of all) { if (!guest) guest = wc }
    log('已登记 webview 数:', all.length)
  } catch (e) { out.steps.addTabError = String(e && e.message || e) }

  if (!guest) {
    out.verdict = 'no_guest_webcontents'
    console.log('[bw-probe] RESULT ' + JSON.stringify(out, null, 2))
    if (srv) srv.close()
    return app.exit(0)
  }
  out.steps.guestUrl = guest.getURL()

  // 给足时间：内容脚本 document_start 注入 → 发 triggerAutofillScriptInjection
  // → 后台调 chrome.scripting.insertCSS/executeScript → 注入 bootstrap
  await sleep(12000)

  // ===== 观测点 1：页面里有没有 Bitwarden 注入的痕迹 =====
  try {
    const marker = await guest.executeJavaScript(`
      (() => {
        const sheets = []
        let bwCss = false
        for (const s of document.styleSheets) {
          try {
            sheets.push((s.href || 'inline') + ' rules=' + (s.cssRules ? s.cssRules.length : -1))
            const t = Array.from(s.cssRules || []).map(r => r.cssText).join(' ')
            if (/bitwarden/i.test(t)) bwCss = true
          } catch (e) { sheets.push((s.href || 'inline') + ' CORS') }
        }
        const inputs = Array.from(document.querySelectorAll('input')).map(i => ({
          type: i.type,
          attrs: Array.from(i.attributes).map(a => a.name).join(','),
        }))
        return {
          bwCss,
          sheetCount: document.styleSheets.length,
          sheets: sheets.slice(0, 10),
          inputs,
          bwNodes: {
            ipcMessage: !!document.querySelector('[class*="bitwarden-ipc-message"], [id*="bitwarden-ipc-message"]'),
            webauthn: !!document.querySelector('[class*="bitwarden-webauthn"], [id*="bitwarden-webauthn"]'),
          },
          url: location.href,
          title: document.title,
          // 内容脚本若注入过，会在 window 上留下痕迹；这里查几个常见的
          hasContentHandler: typeof window.__bitwardenContentMessageHandler !== 'undefined',
          contentScriptMarkers: Object.keys(window).filter(k => /bitwarden|bw_|__bw/i.test(k)).slice(0, 10),
        }
      })()
    `)
    out.steps.pageMarkers = marker
    log('页面观测:', JSON.stringify(marker).slice(0, 800))
  } catch (e) {
    out.steps.pageMarkers = { error: String(e && e.message || e) }
  }

  // ===== 观测点 2：聚焦密码框，看有没有浮层 =====
  try {
    const afterFocus = await guest.executeJavaScript(`
      (async () => {
        const pw = document.querySelector('input[name=password]')
        if (!pw) return { error: 'no password input', inputs: Array.from(document.querySelectorAll('input')).map(i => i.type) }
        pw.focus()
        pw.dispatchEvent(new Event('focus', { bubbles: true }))
        pw.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await new Promise(r => setTimeout(r, 2500))
        const bodyChildren = Array.from(document.body.children)
          .map(n => (n.tagName + '.' + (typeof n.className === 'string' ? n.className : '') + '#' + (n.id || '')).slice(0, 90))
        const bwish = Array.from(document.querySelectorAll('*'))
          .filter(n => /bitwarden|bw-/i.test((n.id || '') + ' ' + (typeof n.className === 'string' ? n.className : '') + ' ' + n.tagName))
          .slice(0, 15)
          .map(n => (n.tagName + '.' + (typeof n.className === 'string' ? n.className : '') + '#' + (n.id || '')).slice(0, 90))
        return {
          bodyChildCount: document.body.children.length,
          bodyChildren: bodyChildren.slice(0, 20),
          bitwardenNodes: bwish,
          pwAttrsAfter: Array.from(pw.attributes).map(a => a.name + '=' + String(a.value).slice(0, 20)).join(','),
        }
      })()
    `)
    out.steps.afterFocus = afterFocus
    log('聚焦后观测:', JSON.stringify(afterFocus).slice(0, 900))
  } catch (e) {
    out.steps.afterFocus = { error: String(e && e.message || e) }
  }


  // ===== 观测点 3：chrome.scripting 到底在不在 =====
  // 在页面里问不了（页面没有 chrome 扩展 API），只能看 SW 有没有抛错。
  // ⚠️ 判定必须区分「真报错」和「e-c-e 的普通 API 返回值日志」：
  //   e-c-e 会把每次 API 调用打成 `tabs.query [object Object]` / `tabs.query (result) ...`
  //   这类 lvl1 日志，里面经常出现 "undefined"（API 没返回值）。早先版本用
  //   /undefined/i 直接匹配，于是把 `browserAction.setIcon (result) undefined`
  //   当成了 scription 注入失败，verdict 恒为 inject_failed_scripting_missing —— 假阳性。
  // 只认三种硬证据：显式抛错、明确提到 scripting API 缺失、SW 注册失败。
  const isRealErr = (m) => {
    const s = String(m || '')
    if (/^\[lvl[23]\]/.test(s)) return true                              // warning/error 级别
    if (/Uncaught|TypeError|ReferenceError|is not a function/i.test(s)) return true
    if (/chrome\.scripting|scripting is|executeScript|insertCSS/.test(s)) return true
    return false
  }
  const scriptErr = swLogs.filter(isRealErr)
  // 「账号未登录」是独立结论：链路本身通，但 Bitwarden 主动跳过 autofill
  const loggedOut = swLogs.some((m) => /active account is logged out/i.test(m))
  out.steps.swLogs = swLogs.slice(-80)
  out.steps.scriptingErrors = scriptErr.slice(0, 10)
  out.steps.pageLogs = pageLogs.slice(-15)
  out.steps.loggedOut = loggedOut

  out.verdict = (() => {
    const m = out.steps.pageMarkers || {}
    const hasBwCss = m && m.bwCss === true
    const hasIpc = m && m.bwNodes && m.bwNodes.ipcMessage
    if (hasBwCss || hasIpc) return 'autofill_bootstrap_ran'
    // 内容脚本注入进去了（有 triggerAutofillScriptInjection 就说明通了），
    // 但账号未登录 → Bitwarden 自己跳过 monitoring，这不是 OpenLoom 的缺陷
    if (loggedOut) return 'chain_ok_but_logged_out'
    if (scriptErr.length) return 'inject_failed_scripting_missing'
    return 'no_evidence_of_autofill'
  })()

  console.log('[bw-probe] RESULT ' + JSON.stringify(out, null, 2))
  console.log('[bw-probe] VERDICT ' + out.verdict)
  if (srv) srv.close()
  app.exit(0)
}).catch((e) => {
  console.log('[bw-probe] FAIL ' + String(e && e.stack || e))
  app.exit(1)
})
