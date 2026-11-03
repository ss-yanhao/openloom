// api-probe —— 在 OpenLoom 的扩展宿主里摸清真实能力面。
//
// 它要回答两个「基础设施级」问题：
//   1. manifest 里声明的 content_scripts 会不会真的被注入？
//      （Bitwarden 的 autofill 起点就是这条注入链，第一步断了后面全哑）
//   2. chrome.* 在 SW 顶层（同步那一刻）就可用了，还是迟到注入？
//      （Bitwarden 的 background.js 顶层就写 chrome.webNavigation.onCommitted，
//       拿到 undefined 会抛 TypeError → SW 注册失败 → 后台全死）
//
// 用法：
//   env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron \
//     tools/api-probe.js
//   换被测扩展：PROBE_EXT=extensions/bitwarden
//
// 绝不加 --no-sandbox：会让 service-worker 型 preload 加载失败，
// 于是 SW 里的 chrome.webNavigation 变 undefined —— 那是探针造出来的假象，
// 不是被测对象的问题。e-c-e README「Limitations」点名过这一条。

const { app, BrowserWindow, session } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')

const { ElectronChromeExtensions } = require('electron-chrome-extensions')

// 每次跑都换干净的 userData：SW 脚本按版本缓存，复用目录会读到上次的旧 sw.js
const UD = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-api-probe-'))
app.setPath('userData', UD)

const EXT = process.env.PROBE_EXT
  ? path.resolve(__dirname, '..', process.env.PROBE_EXT)
  : path.join(__dirname, 'bw-probe-ext')

if (app.dock) { try { app.dock.hide() } catch (_e) {} }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const consoleLines = []
const reports = []
let resolveDone
const donePromise = new Promise((r) => { resolveDone = r })

// 单口 8899：POST /__probe 收 SW 上报，其余当静态文件服务（服务 tools/）
const srv = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/__probe') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      res.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'text/plain' })
      res.end('ok')
      try {
        const j = JSON.parse(body)
        reports.push(j)
        if (j.stage === 'done') resolveDone()
      } catch (e) { reports.push({ parseError: String(e.message), raw: body.slice(0, 300) }) }
    })
    return
  }
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'pw-test.html'
  const f = path.join(__dirname, rel)
  if (!f.startsWith(__dirname) || !fs.existsSync(f)) { res.writeHead(404); return res.end('no') }
  const type = path.extname(f) === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream'
  res.writeHead(200, { 'content-type': type })
  fs.createReadStream(f).pipe(res)
})

app.whenReady().then(async () => {
  const ses = session.defaultSession
  await new Promise((r) => srv.listen(8899, '127.0.0.1', r))

  const extSys = new ElectronChromeExtensions({
    license: 'GPL-3.0',
    session: ses,
    createTab: async () => [win.webContents, win],
    selectTab: () => {},
    removeTab: () => {},
  })
  // 不要自己 registerPreloadScript：库内部 prependPreload() 已经注册了
  // crx-mv2-preload / crx-mv3-preload（带 id），重复注册会直接抛错。
  // 这一条值得记住 —— main.js:2511-2517 自己也注册了一遍（无 id 所以没炸），
  // 属于冗余；真实是否存在双份注入值得单独查。
  ElectronChromeExtensions.handleCRXProtocol(ses)

  // 签名是 (event, details)：消息在第二个参数里。写成 (e) => e.message 永远拿不到东西。
  ses.serviceWorkers.on('console-message', (_event, details) => {
    const m = String((details && details.message) || '')
    if (m) consoleLines.push(`[lvl${details.level}] ${m}`)
  })

  global.win = new BrowserWindow({
    show: false, width: 800, height: 600,
    webPreferences: { webviewTag: true, sandbox: false },
  })
  // 关键：不把 webContents 登记进扩展系统，chrome.tabs.query 就是空数组，
  // 扩展看不到任何标签，自然不会往页面里注入任何东西。
  try { extSys.addTab(win.webContents, win); console.log('[api-probe] tab registered') } catch (e) { console.log('[api-probe] addTab failed:', e.message) }

  // 顺序很重要：先装扩展、再导航 —— 这样内容脚本一定有机会在 document_start 注入。
  // （先导航再装扩展的话，页面已经加载完了，注入窗口已经过去。）
  const info = await ses.extensions.loadExtension(EXT, { allowFileAccess: true })
    .catch((e) => ({ err: String(e.message) }))
  console.log('[api-probe] ext:', info.id || info.err, '| userData:', UD)

  await sleep(1500)

  const check = async (label) => {
    await win.loadURL('http://127.0.0.1:8899/pw-test.html')
      .catch((e) => console.log('[api-probe] load err', e.message))
    await sleep(2500)
    try {
      const cs = await win.webContents.executeJavaScript(`
        ({
          attr: document.documentElement.getAttribute('data-probe-cs'),
          attr2: document.documentElement.getAttribute('data-probe-cs2'),
          win: typeof window.__probeContentScript,
          url: location.href,
          stylesheets: (() => {
            const out = []
            for (const s of document.styleSheets) {
              try {
                const t = Array.from(s.cssRules || []).map(r => r.cssText).join(' ')
                out.push({ href: s.href || 'inline', rules: (s.cssRules||[]).length, bitwarden: /bitwarden/i.test(t) })
              } catch (e) { out.push({ href: s.href || 'inline', rules: -1, cors: true }) }
            }
            return out
          })(),
        })
      `)
      console.log(`[api-probe] contentScript [${label}]:`, JSON.stringify(cs))
    } catch (e) { console.log('[api-probe] cs probe err:', e.message) }
  }

  await check('after-extension-load')
  // 再测一次 reload：有些实现只在新的导航上注入
  await win.webContents.reload()
  await sleep(2500)
  try {
    const cs2 = await win.webContents.executeJavaScript(`
      ({ attr: document.documentElement.getAttribute('data-probe-cs'), win: typeof window.__probeContentScript })
    `)
    console.log('[api-probe] contentScript [after-reload]:', JSON.stringify(cs2))
  } catch (e) { console.log('[api-probe] cs reload err:', e.message) }

  await Promise.race([donePromise, sleep(6000)])

  console.log('[api-probe] === SW console (last 20) ===')
  for (const l of consoleLines.slice(-20)) console.log('   ', l.slice(0, 250))
  console.log('[api-probe] RESULT ' + JSON.stringify(reports, null, 2))

  srv.close()
  app.exit(0)
}).catch((e) => {
  console.log('[api-probe] FAIL ' + String(e && e.stack || e))
  app.exit(1)
})
