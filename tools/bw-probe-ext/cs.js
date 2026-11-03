// 最小内容脚本：只做一件事——证明「manifest 里声明的 content_scripts 到底会不会被注入」。
// Bitwarden 的 autofill 起点就是 manifest 声明的 trigger-autofill-script-injection.js，
// 它若没注入，整条链路连第一句 sendMessage 都发不出去。
document.documentElement.setAttribute('data-probe-cs', 'injected')
window.__probeContentScript = { at: Date.now(), url: location.href }
try {
  chrome.runtime.sendMessage({ command: '__probe_cs_here', url: location.href })
} catch (e) {
  document.documentElement.setAttribute('data-probe-cs-err', String(e && e.message))
}
