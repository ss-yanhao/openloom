// 探针 SW：验证两件本应是「基础设施」的事 ——
//   1. manifest 声明的 content_scripts 会不会真的被注入（e-c-e 是否实现了它）
//   2. chrome.* 在 SW 顶层（同步）就已可用，还是迟到注入（竞态）
// 第二件决定 Bitwarden 那种顶层写 chrome.webNavigation.onCommitted 的代码会不会崩。

const send = (payload) => {
  try {
    fetch('http://127.0.0.1:8899/__probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {})
  } catch (e) {}
}

// 顶层同步采样：Bitwarden 的 background.js 就是在这一时刻崩的
const syncSnap = {
  stage: 'sync',
  webNavigation: typeof chrome.webNavigation,
  onCommitted: typeof (chrome.webNavigation && chrome.webNavigation.onCommitted),
  tabs: typeof chrome.tabs,
  scripting: typeof chrome.scripting,
}
send(syncSnap)

// 内容脚本回报通道
try {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.command === '__probe_cs_here') {
      send({ stage: 'contentScriptFired', url: msg.url, tabUrl: sender && sender.tab && sender.tab.url })
      sendResponse({ ok: true })
    }
    return true
  })
} catch (e) {
  send({ stage: 'listenerFailed', err: String(e && e.message) })
}

setTimeout(() => send({ stage: 't1500', webNavigation: typeof chrome.webNavigation,
  onCommitted: typeof (chrome.webNavigation && chrome.webNavigation.onCommitted) }), 1500)
setTimeout(() => send({ stage: 'done' }), 2500)
