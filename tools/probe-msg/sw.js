const send = (payload) => { try { fetch('http://127.0.0.1:8899/__probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }).catch(() => {}) } catch (e) {} }

send({
  stage: 'apiSurface',
  tabsSendMessage: typeof (chrome.tabs && chrome.tabs.sendMessage),
  runtimeSendMessage: typeof (chrome.runtime && chrome.runtime.sendMessage),
  runtimeConnect: typeof (chrome.runtime && chrome.runtime.connect),
  scripting: typeof chrome.scripting,
})

// 每次收到内容脚本的 ready，就反向 sendMessage 一次 —— 这正是 Bitwarden
// startMonitoringFrame 里 PU.tabSendMessage 做的事（且带 frameId）。
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.command === '__cs_ready') {
    const tabId = sender && sender.tab && sender.tab.id
    send({ stage: 'swGotReady', tabId, frameId: sender && sender.frameId })
    if (typeof tabId === 'number') {
      chrome.tabs.sendMessage(tabId, { command: '__from_sw' }, { frameId: 0 })
        .then((r) => send({ stage: 'tabsSendMessage_ok', result: r }))
        .catch((e) => send({ stage: 'tabsSendMessage_err', err: String(e && e.message || e) }))
    }
  }
})
