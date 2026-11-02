// plugins/screenshot.js —— 截图：当前页存 PNG
//
// 契约 v1.2（2026-10-22）：轻量设置不再让插件自己画 UI，改成声明 menu，
// 由设置页那一行的「⋯」菜单统一渲染。截图只需要「存到哪」一件事，
// 为它开一个二级设置页是不划算的（判据见 registry.js 顶部「三种管理通道」）。
OpenLoom.register({
  id: 'screenshot',
  name: '网页截图',
  description: '当前页截图，保存位置可在「⋯」菜单里改',
  icon: 'image',       // 图标规范：系统图标优先，glyph 仅兜底
  glyph: '图',
  color: '#bf5af2',
  slots: ['grid', 'palette'],
  permissions: ['capture'],

  // type:'dir' —— 宿主渲染成「保存位置 · <路径>」，点击弹系统选目录；
  // 值由宿主存进 ctx.storage[key]，插件自己只读
  menu: [
    {
      type: 'dir',
      key: 'saveDir',
      label: '保存位置',
      hint: '默认存到系统「下载」；选过的目录会记住',
      title: '选择截图的保存文件夹',
    },
  ],

  async run(ctx) {
    try {
      const saveDir = ctx.storage.get('saveDir', '')
      const file = await ctx.captureActive({ saveDir })
      ctx.notify('截图已保存：' + file.split('/').pop())
    } catch (e) {
      ctx.notify('截图失败：' + e.message)
    }
  },
})
