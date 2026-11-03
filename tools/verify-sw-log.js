// 验证 main.js 的两处修复：preload 只注册 2 项 + SW 日志能真正打出来。
// 完全复刻 main.js 的初始化顺序（构造 → 不再手动注册 → handleCRXProtocol → 日志监听）。
const { app, BrowserWindow, session } = require('electron')
const path=require('node:path'), fs=require('node:fs'), http=require('node:http'), os=require('node:os')
const { ElectronChromeExtensions } = require('electron-chrome-extensions')
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(),'ol-verify-')))
if (app.dock) { try{app.dock.hide()}catch(_e){} }
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const swLines=[]
const srv=http.createServer((req,res)=>{
  const fp=path.join(__dirname, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/,'')||'pw-test.html')
  if(!fs.existsSync(fp)){res.writeHead(404);return res.end('no')}
  res.writeHead(200,{'content-type':'text/html; charset=utf-8'}); fs.createReadStream(fp).pipe(res)
})
app.whenReady().then(async()=>{
  const ses=session.defaultSession
  await new Promise(r=>srv.listen(8899,'127.0.0.1',r))
  const extSys=new ElectronChromeExtensions({license:'GPL-3.0',session:ses,createTab:async()=>[win.webContents,win],selectTab:()=>{},removeTab:()=>{}})
  // ⬇ 复刻修复后的 main.js：这里不再手动 registerPreloadScript
  if (typeof ses.registerPreloadScript !== 'function') {
    const extPreload = require.resolve('electron-chrome-extensions/preload')
    ses.setPreloads([extPreload])
  }
  ElectronChromeExtensions.handleCRXProtocol(ses)

  // ⬇ 复刻修复后的日志监听（两参数签名 + 去抖）
  const seen=new Set()
  ses.serviceWorkers.on('console-message', (_event, details)=>{
    const d=details||{}
    const lvl=Number(d.level)
    const msg=String(d.message||'')
    if(!msg) return
    const isErr = lvl>=2 || /error|fail|not defined|undefined/i.test(msg)
    if(isErr && !seen.has(msg)){ seen.add(msg); swLines.push(msg); console.log('[sw-error]', msg.slice(0,120)) }
  })
  ses.serviceWorkers.on('registration-completed', (_e,d)=>{ console.log('[sw] 已注册:', (d&&d.scope)||'') })

  global.win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{webviewTag:true,sandbox:false}})
  await win.loadURL('http://127.0.0.1:8899/pw-test.html')
  extSys.addTab(win.webContents,win)
  console.log('[check] preload 注册项:', ses.getPreloadScripts().length)
  await ses.extensions.loadExtension('/tmp/sigext',{allowFileAccess:true})
  await sleep(1500)
  await win.webContents.reload()
  await sleep(4000)
  console.log('[result] 捕获到 SW 错误行数:', swLines.length)
  for (const l of swLines.slice(0,5)) console.log('   ·', l.slice(0,110))
  srv.close(); app.exit(0)
}).catch(e=>{console.log('FAIL',e.message);app.exit(1)})
