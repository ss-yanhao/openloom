// 复刻 Bitwarden content/trigger-autofill-script-injection.js：
// 内容脚本什么都不做，只发一句「可以注入了」，把活交给后台的 chrome.scripting。
void chrome.runtime.sendMessage({ command: 'triggerOverlayInjection' })
