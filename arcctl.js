#!/usr/bin/env node
// arcctl —— OpenLoom 命令行遥控器
// 走主进程的 Agent 控制接口（见 main.js Ctrl API，默认 127.0.0.1:8787）。
// 用法示例：
//   node arcctl.js status                          查看所有标签
//   node arcctl.js open https://github.com          主窗口新开标签
//   node arcctl.js little https://zhihu.com         开 Little Arc 小窗
//   node arcctl.js navigate https://bing.com        当前标签跳转
//   node arcctl.js eval "document.title"            在当前页面执行 JS
//   node arcctl.js snapshot [tabId]                 页面快照（带 @N 引用的结构化文本）
//   node arcctl.js run "<多步 js>" [tabId]          批处理：一次请求跑完整段脚本
//   node arcctl.js run --file task.js [tabId]       批处理脚本从文件读
//   node arcctl.js handoff [tabId]                  把标签交还用户（agent 动作被拦）
//   node arcctl.js takeover [tabId]                 收回控制权
//   node arcctl.js tools                            列出 MCP 工具面（Agent 宿主挂载用）
//   node arcctl.js shot                             当前页面截图（存 shots/）
//   node arcctl.js back | forward | reload          后退 / 前进 / 刷新
//   node arcctl.js close 12                         关标签（wcId）
//   node arcctl.js active 12                        把 wcId=12 切为当前标签

const PORT = (process.env.OPENLOOM_CTRL_PORT || process.env.MINI_ARC_CTRL_PORT) || 8787
const BASE = `http://127.0.0.1:${PORT}`
const fs = require('fs')

async function call(path, body) {
  const opts = body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : {}
  let r
  try {
    r = await fetch(BASE + path, opts)
  } catch (_e) {
    console.error(`✗ 连不上 ${BASE} —— OpenLoom 没在运行？`)
    process.exit(2)
  }
  const j = await r.json()
  console.log(JSON.stringify(j, null, 2))
  if (!j.ok) process.exit(1)
}

// 自重启：POST /relaunch 让主进程 app.relaunch()，然后自己盯着端口回来的那一刻。
// 为什么要「先等端口消失，再等它回来」：只等 status 返回 ok 会把旧进程的响应当成新实例，提前报成功。
async function restart() {
  const t0 = Date.now()
  try {
    await fetch(BASE + '/relaunch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  } catch (_e) {
    console.error(`✗ 连不上 ${BASE} —— OpenLoom 没在运行？用 ./start.sh 起一个`)
    process.exit(2)
  }
  const deadline = t0 + 45000
  let sawDown = false
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250))
    try {
      const j = await (await fetch(BASE + '/status')).json()
      if (j && j.ok && sawDown) {
        // 端口回来了不等于标签回来了：恢复会话是渲染进程里异步跑完的。
        // 直接报当下的数会印出 tabs:0，读起来像"标签丢了"，所以等它填满一次再报。
        let tabs = (j.tabs || []).length
        for (let i = 0; i < 16 && !tabs; i++) {
          await new Promise((r) => setTimeout(r, 250))
          try { tabs = ((await (await fetch(BASE + '/status')).json()).tabs || []).length } catch (_e) {}
        }
        console.log(JSON.stringify({ ok: true, restarted: true, ms: Date.now() - t0, tabs }, null, 2))
        return
      }
    } catch (_e) { sawDown = true }
  }
  console.error('✗ 45s 内没等到新实例；去看启动日志')
  process.exit(1)
}

const [, , cmd, ...args] = process.argv
const HELP = `OpenLoom 遥控器（node arcctl.js <命令>）

  status                    列出所有标签（wcId / 标题 / URL / 所在窗口）
  windows                   列出所有窗口（含小窗：id / 标题 / 位置 / URL）
  tools                     列出 MCP 工具面（/tools：ol_snapshot / ol_run ...）
  open <url>                主窗口新开标签
  little <url>              开 Little Arc 小窗
  navigate <url> [tabId]    跳转（默认当前标签）
  eval "<js>" [tabId]       在页面里执行 JS 并回传结果
  snapshot [tabId] [行数]   页面快照：结构化文本 + @N 引用（省 token 的读页方式）
  run <js> [tabId]          批处理：脚本里可用 snapshot/click/fill/press/text/
                            waitFor/wait/nav/back/reload/evalJs/tabs/log
  run --file <路径> [tabId] 同上，脚本从文件读（复杂任务推荐）
  handoff [tabId] [备注]    把标签交还用户，agent 的读写动作会被拦
  takeover [tabId]          收回控制权（用户操作完成后）
  shot [tabId]              截图保存到项目 shots/ 目录
  uishot                    截整窗（侧边栏 + 插件面板 + 网页），UI 验收用
  ui "<js>"                 在外壳渲染器里执行 JS（开面板 / 读 DOM / 自动化点击）
  back / forward / reload   后退 / 前进 / 刷新（可带 tabId）
  close <tabId>             关标签 / 关小窗
  closewin <winId>          强制关闭任意窗口（渲染器卡死时的兜底）
  active <tabId>            切换当前标签
  dsh "<问题>"              问本地 DeepSeek Harness（一问一答，走 /dsh）
  restart                   自重启（改 main.js 后用它，比 pkill + 手动拉起快）
  tool <名字> [json]        调用任意工具（内置 + 插件工具面，名字见 tools 命令）
                            例：tool ol_dsh_board        dsh 任务板
                                tool ol_dsh_board '{}'   带参数`

switch (cmd) {
  case 'status':   return call('/status')
  case 'restart':  return restart()
  case 'windows':  return call('/windows')
  case 'tools':    return call('/tools')
  case 'open':     return call('/open', { url: args[0] })
  case 'little':   return call('/little', { url: args[0] })
  case 'navigate': return call('/navigate', { url: args[0], tabId: args[1] })
  case 'eval':     return call('/eval', { js: args[0], tabId: args[1] })
  case 'snapshot': return call('/snapshot' + (args[0] ? `?tabId=${args[0]}` : '') + (args[1] ? `&maxLines=${args[1]}` : ''))
  case 'run': {
    const fileIdx = args.indexOf('--file')
    let code = ''
    let rest = args
    if (fileIdx !== -1) {
      const p = args[fileIdx + 1]
      if (!p) { console.error('✗ --file 后面要跟脚本路径'); process.exit(2) }
      code = fs.readFileSync(p, 'utf8')
      rest = args.filter((_, i) => i !== fileIdx && i !== fileIdx + 1)
    } else {
      code = args[0] || ''
      rest = args.slice(1)
    }
    return call('/run', { code, tabId: rest[0] })
  }
  case 'handoff':  return call('/handoff', { tabId: args[0], note: args.slice(1).join(' ') })
  case 'takeover': return call('/takeover', { tabId: args[0] })
  case 'shot':     return call('/screenshot' + (args[0] ? `?tabId=${args[0]}` : ''))
  case 'uishot':   return call('/uishot')
  case 'ui':       return call('/ui', { code: args.join(' ') })
  case 'back':     return call('/back', { tabId: args[0] })
  case 'forward':  return call('/forward', { tabId: args[0] })
  case 'reload':   return call('/reload', { tabId: args[0] })
  case 'close':    return call('/close', { tabId: args[0] })
  case 'closewin': return call('/closewin', { id: args[0] })
  case 'show':     return call('/show', { id: args[0] })
  case 'active':   return call('/active', { tabId: args[0] })
  case 'dsh':      return call('/dsh', { prompt: args.join(' ') })
  case 'tool': {
    let a = {}
    if (args[1]) {
      try { a = JSON.parse(args[1]) } catch (_e) { console.error('✗ 第二个参数要是 JSON，例如 \'{"maxLines":80}\''); process.exit(2) }
    }
    return call('/tool', { name: args[0], args: a })
  }
  default:         return console.log(HELP)
}
