// 监听 Bitwarden 内容脚本的 port 连接，证明它的 content_scripts 真的注入了。
// content-message-handler.js 末尾会 chrome.runtime.connect({name:"autofill-injected-script-port"})，
// 这个连接就是「脚本确实在页面里跑起来了」的铁证，比我往页面写属性可靠。
const send = (p) => { try { fetch('http://127.0.0.1:8899/__probe', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(p) }).catch(()=>{}) } catch(e){} }

try {
  chrome.runtime.onConnect.addListener((port) => {
    send({ stage: 'portConnected', name: port.name, sender: port.sender && port.sender.tab ? (port.sender.tab.url||'').slice(0,80) : null })
  })
} catch (e) { send({ stage: 'connectListenerFailed', err: String(e && e.message) }) }

try {
  chrome.runtime.onMessage.addListener((m, sender) => {
    if (m && m.command) send({ stage: 'swMessage', command: m.command, tab: sender && sender.tab ? (sender.tab.url||'').slice(0,60) : null })
    return false
  })
} catch (e) {}

setTimeout(() => send({ stage: 'done' }), 7000)
