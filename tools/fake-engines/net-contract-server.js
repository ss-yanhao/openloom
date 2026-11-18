#!/usr/bin/env node
// 带真实网络请求的假引擎（2026-11-18）。
//
// 为什么需要第三个夹具：前面两个（gemini-contract.html / chatgpt-contract.html）都是 file://
// 页面，**没有网络请求可听** —— 而这一轮改的正是「靠网络请求判断发出去没有 / 答完没有」。
// 用 file:// 测网络旁听等于没测。所以这个夹具必须跑在 http 上，并且真的 fetch 一个端点。
//
// 它刻意复刻真实站点最讨厌的那个组合：
//   · 编辑器的「发送」按钮只在有内容时存在（Gemini 行为）
//   · 整页没有「停止回答」按钮（ChatGPT 行为）—— DOM 判据在这里全废
//   · 提交后服务器先回一个 SSE 心跳、再分三段吐正文、最后 [DONE]
// 于是「发出去没有」「答完没有」两件事，**只有网络层能确定**，DOM 层什么都看不出来。
// 这正是我们想验证的：网络旁听能不能独立撑住判断。
//
// 用法：
//   node tools/fake-engines/net-contract-server.js            # 默认 8899
//   node tools/fake-engines/net-contract-server.js 9001
// 然后把它登记成网页引擎：http://127.0.0.1:8899/fake.html
// 端点特征（填进 NET_HINTS 或临时改清单）：/fake/generate
'use strict'
const http = require('http')

const PORT = Number(process.argv[2] || 8899)
const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>网络契约夹具</title>
<style>
  body { font: 14px/1.6 -apple-system, system-ui, sans-serif; margin: 0; padding: 24px; color: #1d1d1f }
  .wrap { max-width: 720px; margin: 0 auto }
  #box { border: 1px solid #d2d2d7; border-radius: 12px; padding: 10px; min-height: 88px; outline: none }
  #box:focus { border-color: #0071e3 }
  .row { display: flex; justify-content: flex-end; margin-top: 8px }
  #send { padding: 6px 14px; border-radius: 8px; border: none; background: #0071e3; color: #fff; cursor: pointer }
  #send[hidden] { display: none }
  #send:disabled { background: #b0b0b5 }
  .ans { margin-top: 18px; padding: 12px; border-radius: 10px; background: #f5f5f7; white-space: pre-wrap }
  .ans:empty { display: none }
  .response-container:empty, .markdown:empty { display: none }
  .response-container { margin-top: 18px }
</style>
<div class="wrap">
  <h3>网络契约夹具</h3>
  <p style="color:#6e6e73">按钮只在有内容时出现；整页没有「停止回答」。判断全靠网络旁听。</p>
  <div id="box" contenteditable="true" data-ph="输入点什么"></div>
  <div class="row"><button id="send" hidden>发送</button></div>
  <!-- 真实契约的答案区（与 Gemini 同名）：默认走这里，插件靠 DOM 就能抓到 -->
  <div class="response-container" id="rc"><div class="markdown" id="md"></div></div>
  <!-- ?bare=1 时改成往这个没有任何已知 class 的容器里写：
       它复刻「站点改版了、选择器全废，但请求正常」——用来验证网络层能不能独立
       判断「发出去没有 / 答完没有」，而不是傻等 210 秒后报一句含糊的错。 -->
  <div class="ans" id="ans"></div>
</div>
<script>
const box = document.getElementById('box')
const send = document.getElementById('send')
const bare = new URLSearchParams(location.search).get('bare') === '1'
const ans = bare ? document.getElementById('ans') : document.getElementById('md')
let inflight = false
const bar = new URLSearchParams(location.search)
const SEG = Number(bar.get('seg') || 3)
const GAP = Number(bar.get('gap') || 220)
function text () { return (box.innerText || '').trim() }
function sync () {
  send.hidden = text().length === 0
  send.disabled = text().length === 0 || inflight
}
box.addEventListener('input', sync)
box.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); kick() }
})
send.addEventListener('click', kick)
sync()

async function kick () {
  const q = text()
  if (!q || inflight) return
  inflight = true
  sync()
  ans.textContent = ''
  box.innerText = ''
  sync()
  try {
    // 真的发出一个请求：CDP Network 能看见它，这就是「发出去了」的证据
    const r = await fetch('/fake/generate?q=' + encodeURIComponent(q), { method: 'POST' })
    const reader = r.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      // 逐行解析 SSE：与真实站点同一种格式，正文只取 delta.content
      const lines = buf.split('\\n')
      buf = lines.pop()
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (raw === '[DONE]') continue
        try {
          const j = JSON.parse(raw)
          if (j.delta && j.delta.content) ans.textContent += j.delta.content
        } catch (_e) {}
      }
    }
  } catch (e) {
    ans.textContent = '请求失败：' + e.message
  }
  inflight = false
  sync()
}

// 探针：与另外两个夹具同名，便于同一套脚本读状态
window.__probe = () => ({
  ed: text(),
  bare,
  ans: ans.textContent,
  send: send.hidden ? 0 : 1,
  busy: 0,          // 刻意没有停止按钮
  inflight,
})
</script>
`

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  if (u.pathname === '/' || u.pathname === '/fake.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(PAGE)
    return
  }
  if (u.pathname === '/fake/generate') {
    const q = u.searchParams.get('q') || ''
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    const seg = Number(u.searchParams.get('seg') || 3)
    const gap = Number(u.searchParams.get('gap') || 220)
    const parts = []
    for (let i = 0; i < seg; i++) parts.push(`第${i + 1}段：收到「${q}」这一句` + (i === seg - 1 ? '，回答到此结束。' : '，') )
    let i = 0
    const tick = () => {
      if (i < parts.length) {
        res.write('data: ' + JSON.stringify({ delta: { content: parts[i] } }) + '\n\n')
        i++
        setTimeout(tick, gap)
      } else {
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }
    tick()
    req.on('close', () => { i = parts.length + 1 })
    return
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('not found')
})

server.listen(PORT, '127.0.0.1', () => {
  console.log('fake net engine on http://127.0.0.1:' + PORT + '/fake.html')
})
