// 复刻 Bitwarden background.js 的 injectAutofillScripts 主路径。
const send = (payload) => {
  try {
    fetch('http://127.0.0.1:8899/__probe', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    }).catch(() => {})
  } catch (e) {}
}

send({ stage: 'swBoot', scripting: typeof chrome.scripting, tabs: typeof chrome.tabs })

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.command !== 'triggerOverlayInjection') return
  const tab = sender && sender.tab
  const frameId = (sender && sender.frameId) || 0
  send({ stage: 'swGotTrigger', tabId: tab && tab.id, frameId })

  if (!tab || typeof tab.id !== 'number') {
    send({ stage: 'noTabId' })
    return
  }
  // 与 Bitwarden 完全同构：executeScript + files + injectImmediately + world ISOLATED
  chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [frameId] },
    files: ['injected.js'],
    injectImmediately: true,
    world: chrome.scripting.ExecutionWorld.ISOLATED,
  })
    .then((r) => send({ stage: 'executeScript_ok', result: r }))
    .catch((e) => send({ stage: 'executeScript_err', err: String(e && e.message || e) }))
})
