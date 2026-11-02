// notch-probe.js —— 刘海窗口探针（一次性，不参与 OpenLoom 运行）
//
// 目的：在真正改架构之前，先用一段独立脚本把四件"Electron 文档里查不到、只能实测"的事测掉：
//   1. 有没有刘海、刘海多高 —— 用「菜单栏高度」反推，不依赖机型白名单
//   2. 刘海多宽 —— 物理缺口没有像素，只能靠遮住尺子、看哪一格被切掉
//   3. 'screen-saver' 层级能不能压住菜单栏
//   4. focusable:false + ignoreMouseEvents(forward) 到底还能不能收到 mousemove、能不能收到键盘
//
// 用法：
//   ./node_modules/.bin/electron tools/notch-probe.js --measure   // 只读数据，不弹窗
//   ./node_modules/.bin/electron tools/notch-probe.js             // 弹 12 秒尺子
//   ./node_modules/.bin/electron tools/notch-probe.js --hold=20000

const { app, BrowserWindow, screen } = require('electron')
const { execSync } = require('node:child_process')

const MEASURE_ONLY = process.argv.includes('--measure')
const HOLD = Number((process.argv.find((a) => a.startsWith('--hold=')) || '').split('=')[1]) || 12000

function sh(cmd) {
  try { return execSync(cmd, { encoding: 'utf8' }).trim() } catch { return '' }
}

function modelId() {
  return sh('sysctl -n hw.model')
}

// 本机实测值（MacBookPro18,1 16" M1 Pro，1728x1117@2x）：菜单栏 33pt、刘海 178pt 宽、居中。
// 换机之后要重新跑本脚本 + 截一张顶部条带，别沿用。
const MEASURED = { menuBarH: 33, notchWidth: 178 }

// 「菜单栏高度」是判断刘海最硬的指标：非刘海机固定 25~27pt，
// 刘海机必须给硬件让位，会变成 32~38pt。比按机型查表可靠，也不怕新机型。
// 兜底：菜单栏自动隐藏时 workArea.y = 0，此时退回机型白名单。
const NOTCH_MODELS = new Set([
  'MacBookPro18,1', 'MacBookPro18,2', 'MacBookPro18,3', 'MacBookPro18,4',
  'Mac14,2', 'Mac14,15', 'Mac14,5', 'Mac14,6', 'Mac14,9', 'Mac14,10',
  'Mac15,6', 'Mac15,7', 'Mac15,8', 'Mac15,9', 'Mac15,12', 'Mac15,13',
])

function inferNotch(d) {
  const menuBarH = d.workArea.y - d.bounds.y
  const byHeight = menuBarH >= 30
  const byModel = menuBarH === 0 && NOTCH_MODELS.has(modelId())
  const hasNotch = d.internal === true && (byHeight || byModel)
  return { menuBarH: menuBarH || MEASURED.menuBarH, hasNotch, via: byHeight ? '菜单栏高度' : byModel ? '机型白名单' : '-' }
}

function report() {
  const model = modelId()
  const displays = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay()

  console.log('\n===== notch probe =====')
  console.log('macOS           ', sh('sw_vers -productVersion'))
  console.log('机型            ', model)
  console.log('Electron        ', process.versions.electron)
  console.log('screen.getMenuBarHeight 存在？', typeof screen.getMenuBarHeight === 'function')
  console.log('显示器数量      ', displays.length)

  displays.forEach((d, i) => {
    const { menuBarH, hasNotch } = inferNotch(d)
    console.log(`\n--- display[${i}]${d.id === primary.id ? ' (主屏)' : ''} ---`)
    console.log('  internal        ', d.internal)
    console.log('  bounds          ', JSON.stringify(d.bounds))
    console.log('  workArea        ', JSON.stringify(d.workArea))
    console.log('  scaleFactor     ', d.scaleFactor)
    console.log('  size / 物理像素 ', `${d.size.width}x${d.size.height} @${d.scaleFactor}x`)
    console.log('  推出菜单栏高度  ', `${menuBarH}pt`)
    console.log('  判定有刘海      ', hasNotch ? '是' : '否')
    if (hasNotch) {
      // 刘海机的菜单栏就是刘海所在的那条带子，岛要"长"在这条带子的下沿
      console.log('  岛垂直落点      ', `y = ${menuBarH}（菜单栏下沿，视觉上接住刘海底部）`)
      console.log('  岛可用高度      ', `${d.bounds.height - menuBarH}pt（不含菜单栏）`)
    }
  })

  console.log('\n--- 结论 ---')
  const p = inferNotch(primary)
  if (p.hasNotch) {
    console.log(`本机有刘海，菜单栏 ${p.menuBarH}pt。窗口 y 应取 0 覆盖整条菜单栏带，`)
    console.log(`内容下沿对齐 y=${p.menuBarH}，黑色主体从 y=0 开始向下延伸。`)
    console.log('宽度 Electron 拿不到 —— 跑不带 --measure 的那条命令，用尺子读。')
  } else {
    console.log('本机判定无刘海（或菜单栏自动隐藏导致 workArea.y=0，请手动确认）。')
    console.log('无刘海时岛按「菜单栏下沿悬浮胶囊」设计，几何要另一套。')
  }
  console.log('')
}

app.whenReady().then(() => {
  report()
  if (MEASURE_ONLY) { app.quit(); return }

  const d = screen.getPrimaryDisplay()
  const { menuBarH } = inferNotch(d)

  // 只覆盖中心 ±280pt，不铺满整屏 —— 探针不该把整个菜单栏挡掉
  const W = 560
  const H = menuBarH + 74
  const X = Math.round(d.bounds.x + (d.bounds.width - W) / 2)
  const win = new BrowserWindow({
    x: X, y: d.bounds.y, width: W, height: H,
    frame: false, transparent: true, hasShadow: false, resizable: false, movable: false,
    skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false,
    type: 'panel',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  })

  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.setIgnoreMouseEvents(true, { forward: true })

  // 尺子上每一格的绝对屏幕 x，刻度落在刘海带里（会被物理缺口切掉），
  // 数字落在带子下方（不会被切），于是"哪一格开始看不见"就是刘海左边缘。
  const ticksInBand = []
  const ticksBelow = []
  for (let x = 0; x <= W; x += 5) {
    const abs = X + x
    const major = abs % 50 === 0
    const h = major ? menuBarH : Math.round(menuBarH * 0.55)
    ticksInBand.push(`<i style="left:${x}px;height:${h}px;opacity:${major ? 1 : 0.55}"></i>`)
    if (major) ticksBelow.push(`<b style="left:${x}px">${abs}</b>`)
  }

  const html = `<!doctype html><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:transparent;overflow:hidden;
    font:11px/1.4 -apple-system,"SF Pro Text","PingFang SC",sans-serif}
  #band{position:absolute;left:0;top:0;width:100%;height:${menuBarH}px;
    background:#ff3b30;box-sizing:border-box}
  #band i{position:absolute;top:0;width:1px;background:#fff}
  #below{position:absolute;left:0;top:${menuBarH}px;width:100%;height:26px;
    background:rgba(10,10,12,.92);box-sizing:border-box}
  #below b{position:absolute;top:4px;color:#fff;font-weight:500;font-size:10px;
    transform:translateX(-50%);white-space:nowrap}
  #cap{position:absolute;left:0;top:${menuBarH + 26}px;width:100%;height:48px;
    background:rgba(10,10,12,.92);color:#fff;box-sizing:border-box;padding:6px 10px;
    font-size:11px;letter-spacing:.1px}
  #cap em{color:#ffd60a;font-style:normal}
  </style>
  <div id="band">${ticksInBand.join('')}</div>
  <div id="below">${ticksBelow.join('')}</div>
  <div id="cap">红色带被黑色缺口咬掉的那一段就是刘海。<em>记下缺口左右两侧最近的两个数字</em>（相差 50），即可反推宽度。
  <div style="opacity:.55;margin-top:2px">窗口 x=${X} · 宽 ${W} · 菜单栏带 ${menuBarH}pt</div></div>
  <script>
  let mm=0,key=0,last=Date.now();
  addEventListener('mousemove',()=>{mm++},{passive:true});
  addEventListener('keydown',()=>{key++});
  setInterval(()=>{console.log('STAT mousemove='+mm+' keydown='+key)},1000);
  </script>`

  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  win.webContents.on('console-message', (_e, _lvl, msg) => {
    if (msg.startsWith('STAT')) console.log('  [窗口存活]', msg.slice(5))
  })
  win.once('ready-to-show', () => { win.showInactive(); console.log(`\n尺子已显示 ${HOLD / 1000}s，看完自动关闭…\n`) })
  setTimeout(() => {
    console.log('\n=== 收尾 ===')
    console.log('若上面 STAT 的 mousemove 在鼠标划过红色带时确实增长 → forward:true 可用，')
    console.log('  意味着"悬停唤出展开态"不需要额外轮询光标。')
    console.log('若 keydown 始终 0 → focusable:false 确实收不到键盘，打字必须切焦点。')
    try { win.destroy() } catch {}
    app.quit()
  }, HOLD)
})
