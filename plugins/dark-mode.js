// plugins/dark-mode.js —— 网页深色：向网页注入 CSS filter（Arc Boosts 同款原理）
// 注意：这**不是**外壳的深色主题。外壳深色由 window.__olTheme 管（设置·外观·主题），
// 本插件只反色 guest 页面，永远不动侧边栏/抽屉。两个概念不要同名（见 PLUGIN-SPEC §5.4）。
OpenLoom.register({
  id: 'dark-mode',
  name: '网页深色',
  description: '网页反色为深色，图片视频还原',
  icon: 'moon',        // 图标规范：一律声明系统图标（或 img 品牌位图），glyph 只留作兜底
  glyph: '夜',
  color: '#5e5ce6',
  slots: ['grid', 'palette'],
  permissions: ['content.inject'],

  // 注入/移除用的 JS 片段：style 节点带 id，天然防重复注入
  _js(on) {
    const css = on
      ? 'html{filter:invert(0.92) hue-rotate(180deg);background:#fff}' +
        'img,video,picture,svg,canvas,[style*="background-image"]{filter:invert(1) hue-rotate(180deg)}'
      : ''
    return `(function(){var s=document.getElementById('ma-dark');
      if(!s){if(!${on ? 1 : 0})return;s=document.createElement('style');s.id='ma-dark';document.head.appendChild(s)}
      s.textContent=${JSON.stringify(css)}||'';if(!s.textContent)s.remove()})()`
  },

  activate(ctx) {
    this.ctx = ctx
    this.on = ctx.storage.get('on', false)
    if (this.on) this._applyAll()
    // 新网页就绪 → 保持状态（新标签/翻页都覆盖）
    // ctx.on 是托管订阅：停用时自动解绑，不需要记 off
    ctx.on('webview-dom-ready', (wv) => {
      wv.executeJavaScript(this._js(this.on)).catch(() => {})
    })
  },

  // 停用：反色样式是注入到 guest 页面里的，不在壳层 DOM 里，托管回收够不到 —— 必须发一次清理脚本。
  // 用户自己的「开/关」状态留在 storage 里，重新启用时按原样恢复。
  deactivate(ctx) {
    for (const wv of ctx.getAllWebviews()) {
      wv.executeJavaScript(this._js(false)).catch(() => {})
    }
  },

  _applyAll() {
    for (const wv of this.ctx.getAllWebviews()) {
      wv.executeJavaScript(this._js(this.on)).catch(() => {})
    }
  },

  run(ctx) {
    this.on = !this.on
    ctx.storage.set('on', this.on)
    this._applyAll()
    ctx.notify('网页深色：' + (this.on ? '开' : '关'))
  },
})
