// little-preload.js —— Little Arc 小窗的最小安全桥（关闭 + 提升进主窗 + 导航留痕回报）
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('littleBridge', {
  close: () => ipcRenderer.send('little-close'),
  // Arc 式闭环：把当前页面提升进主窗口新标签，小窗自动关闭
  promote: (url) => ipcRenderer.send('little-promote', url),
  // 导航/标题变化回报主进程：小窗关闭时主窗侧边栏「小窗看过」据此留痕
  report: (info) => ipcRenderer.send('little-report', info),
})
