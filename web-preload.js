// web-preload.js —— 普通网页的唯一注入点（2026-10-27）
// 职责只有一件事：把「双指横滑」翻译成宿主能懂的手势消息。
//
// 为什么必须走 preload：<webview> 是独立渲染进程，壳层收不到任何 wheel/mouse 事件；
// 而 Electron 的 webContents 'swipe' 只在三指手势下触发，双指横滑根本拿不到。
//
// 判定规则（与 Chrome 的滑动导航一致，宁可漏判不可误判）：
//   ① 必须是横向为主的滚动（纵向为主 = 用户在正常滚页面）
//   ② 页面在水平方向已经到边（页面自己能横滚的，如代码块/表格，一律让给页面）
//   ③ 一次手势只触发一次（惯性阶段会连续发 wheel，不锁就会连翻三页）
//   ④ 手指数=0 的鼠标滚轮（deltaMode !== 0）不参与
const { ipcRenderer } = require('electron')

const THRESHOLD = 140      // 累计位移，触控板横滑一次通常 300~800
const GAP_MS = 260         // 超过这个静默期就算新手势

let acc = 0
let lastT = 0
let locked = false
let dir = 0

function atEdge(dx) {
  const se = document.scrollingElement || document.documentElement
  if (!se) return true
  const max = se.scrollWidth - se.clientWidth
  if (max <= 1) return true                       // 页面压根不能横滚 → 天生在边界
  return dx > 0 ? se.scrollLeft >= max - 1 : se.scrollLeft <= 1
}

window.addEventListener('wheel', (e) => {
  if (e.ctrlKey || e.deltaMode !== 0) { acc = 0; return }        // 捏合缩放 / 鼠标滚轮
  const dx = e.deltaX
  if (!dx || Math.abs(dx) <= Math.abs(e.deltaY) * 1.2) { acc = 0; return }

  const now = Date.now()
  if (now - lastT > GAP_MS) { acc = 0; locked = false; dir = 0 }
  lastT = now

  if (!atEdge(dx)) { acc = 0; return }

  const s = dx > 0 ? 1 : -1
  if (dir && s !== dir) acc = 0                    // 中途反向：重新累计
  dir = s
  acc += dx
  if (locked) return

  if (Math.abs(acc) >= THRESHOLD) {
    locked = true
    try { ipcRenderer.sendToHost('ol-gesture', { delta: acc }) } catch (_e) {}
  }
}, { passive: true, capture: true })

// ============================================================================
// 密码自动填充（2026-10-28）
// ----------------------------------------------------------------------------
// 分工：preload 只管「看见」和「写入」。
//   看见：页面上有个登录框 → 告诉壳层「这是哪个站点、框在哪儿」
//   写入：壳层把用户名/密码送进来 → 填进 DOM 并派发事件
// 判定（该不该弹）、排序（多条怎么排）、要不要验指纹，全在壳层与主进程 ——
// preload 活在页面的世界里，能做的事越少越好。
//
// 已知边界（写清楚，免得以后当成 bug 查）：
//   · 只注入主 frame，iframe 里的登录框（部分 SSO）拿不到
//   · 不认 shadow DOM 内部的输入框（会被 closest/form 链挡在外面）
//   · 填充是直接赋值 —— 网站脚本能读到这个值，和 Chrome 的行为一致
// ============================================================================
const PW_SEL = 'input[type="password"]'
let pwLastKey = ''
let pwLastAt = 0

function pwVisible(el) {
  if (!el) return false
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0
}

// 用户名框有三种找法，按可靠性排：显式 autocomplete → 密码框之前最近的文本框 → 第一个邮箱框
function pwUserField(pwEl) {
  const form = pwEl.form || pwEl.closest('form')
  const scope = form || document
  const byAc = scope.querySelector('input[autocomplete="username"], input[autocomplete="email"], input[type="email"]')
  if (byAc && byAc !== pwEl && pwVisible(byAc)) return byAc
  const all = [...scope.querySelectorAll('input')]
  const i = all.indexOf(pwEl)
  const end = i < 0 ? all.length : i
  for (let k = end - 1; k >= 0; k--) {
    const el = all[k]
    const t = (el.getAttribute('type') || 'text').toLowerCase()
    if (t === 'password') break
    if ((t === 'text' || t === 'tel' || t === 'number' || t === 'email') && pwVisible(el)) return el
  }
  return null
}

function pwSend(ch, payload) {
  try { ipcRenderer.sendToHost(ch, payload) } catch (_e) {}
}

document.addEventListener('focusin', (e) => {
  const el = e.target
  if (!el || !el.tagName || el.tagName !== 'INPUT') return
  const type = (el.getAttribute('type') || 'text').toLowerCase()
  const isPass = type === 'password'
  const isUser = (el.getAttribute('autocomplete') || '').toLowerCase() === 'username'
  if (!isPass && !isUser) return

  const pw = isPass ? el : (el.form ? el.form.querySelector(PW_SEL) : null)
  if (!pw) return

  // 同一个框反复聚焦（点一下、再点一下）不该反复问 —— 1.2s 内同 key 只发一次
  const key = location.hostname + '|' + (el.name || el.id || '') + '|' + type
  const now = Date.now()
  if (key === pwLastKey && now - pwLastAt < 1200) return
  pwLastKey = key
  pwLastAt = now

  const r = el.getBoundingClientRect()
  const u = pwUserField(pw)
  pwSend('ol-pw-lookup', {
    host: location.hostname,
    rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    hasUserField: !!u,
    userValue: u ? u.value : '',
  })
})

// React / Vue 的受控输入：直接改 el.value 会被框架回滚，必须走原型上的 setter 再派发事件
function pwSetValue(el, v) {
  try {
    const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
    if (d && d.set) d.set.call(el, v)
    else el.value = v
  } catch (_e) { el.value = v }
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

ipcRenderer.on('ol-pw-fill', (_e, data) => {
  if (!data) return
  const pw = document.querySelector(PW_SEL)
  if (!pw) return
  const u = pwUserField(pw)
  if (u && data.username) pwSetValue(u, data.username)
  pwSetValue(pw, data.password || '')
  try { pw.focus() } catch (_e) {}
})

// 提交 = 有机会「保存这个密码」。两条路都收：
//   submit 事件（标准表单）、提交按钮点击（SPA 常常 preventDefault 后自己发请求）
let pwLastCapture = ''
function pwCapture(form) {
  if (!form || !form.querySelector) return
  const pw = form.querySelector(PW_SEL)
  if (!pw || !pw.value) return
  const u = pwUserField(pw)
  const sig = location.hostname + '|' + (u ? u.value : '') + '|' + pw.value.length
  if (sig === pwLastCapture) return
  pwLastCapture = sig
  setTimeout(() => { pwLastCapture = '' }, 2000)
  pwSend('ol-pw-capture', {
    host: location.hostname,
    username: u ? u.value : '',
    password: pw.value,
  })
}

document.addEventListener('submit', (e) => {
  const f = e.target
  if (f && f.tagName === 'FORM') pwCapture(f)
}, true)
document.addEventListener('click', (e) => {
  const b = e.target && e.target.closest && e.target.closest('button, input[type="submit"]')
  if (!b) return
  const form = b.form || b.closest('form')
  if (!form) return
  // 让按钮自己的 handler 先跑完（有的站是按钮里发请求，压根不发 submit）
  setTimeout(() => pwCapture(form), 80)
}, true)

// 页面一滚动，浮层锚定的坐标就作废了（壳层算的是那一瞬间的位置）。
// 与其在两边同步滚动偏移，不如直接收起来 —— Chrome 也是滚一下就没。
// capture:true 才能收到内层滚动容器（登录框常在一个可滚的弹窗里）的 scroll。
window.addEventListener('scroll', () => pwSend('ol-pw-hide', {}), { passive: true, capture: true })

