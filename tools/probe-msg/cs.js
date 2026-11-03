// 只做一件事：证明 content script 里能收到 tabs.sendMessage（含 frameId 定向）。
try {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    fetch('http://127.0.0.1:8899/__probe', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'csGotMessage', msg: msg && msg.command, frameId: sender && sender.frameId }),
    }).catch(() => {})
    sendResponse({ ok: true, from: 'cs' })
    return true
  })
  chrome.runtime.sendMessage({ command: '__cs_ready' }).catch(() => {})
} catch (e) {}
