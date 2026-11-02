// plugins/translate.js —— 翻译：当前页丢给 Google 翻译
OpenLoom.register({
  id: 'translate',
  name: '翻译此页',
  description: '用 Google 翻译打开当前网页',
  glyph: '译',
  icon: 'languages',
  color: '#32ade6',
  slots: ['grid', 'palette'],
  permissions: [],

  run(ctx) {
    const url = ctx.getActiveURL()
    if (!url || !/^https?:/.test(url)) { ctx.notify('当前没有可翻译的网页'); return }
    ctx.openURL('https://translate.google.com/translate?sl=auto&tl=zh-CN&u=' + encodeURIComponent(url))
  },
})
