// 复刻 Bitwarden 的 bootstrap/autofiller：被 chrome.scripting.executeScript 注入后，
// 在页面里画出浮层，并往 password 框里填内容。
// 观测点全部落在 DOM 上 —— 这就是「自动填充浮层真的渲染出来了」的硬证据。
;(function () {
  if (window.__probeOverlayRan) return
  window.__probeOverlayRan = true

  const report = (payload) => {
    try {
      fetch('http://127.0.0.1:8899/__probe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => {})
    } catch (e) {}
  }

  const mkOverlay = () => {
    const host = document.createElement('div')
    host.id = 'probe-autofill-overlay'
    host.style.cssText = 'position:fixed;z-index:2147483647;left:20px;top:20px;' +
      'background:#fff;border:2px solid #175DDC;border-radius:8px;padding:8px 12px;' +
      'font:13px -apple-system;color:#175DDC;box-shadow:0 4px 16px rgba(0,0,0,.2)'
    host.textContent = 'probe-autofill-overlay'
    const btn = document.createElement('button')
    btn.id = 'probe-fill-btn'
    btn.textContent = '填充'
    btn.onclick = () => {
      const pw = document.querySelector('input[name=password]')
      if (pw) { pw.value = 'probe-generated-password'; pw.dispatchEvent(new Event('input', { bubbles: true })) }
      report({ stage: 'fillClicked', filled: !!pw })
    }
    host.appendChild(btn)
    document.documentElement.appendChild(host)
    return host
  }

  const pw = document.querySelector('input[name=password]')
  if (pw) {
    pw.focus()
    pw.dispatchEvent(new Event('focus', { bubbles: true }))
    pw.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }
  const host = mkOverlay()
  report({
    stage: 'injectedRan',
    hasPasswordField: !!pw,
    overlayMounted: !!document.getElementById('probe-autofill-overlay'),
    overlayText: host.textContent,
    sheetCount: document.styleSheets.length,
    url: location.href,
  })
})()
