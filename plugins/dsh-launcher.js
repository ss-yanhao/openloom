// plugins/dsh-launcher.js —— DeepSeek Harness 启动器（浏览器即启动器）
//
// 面板四段（2026-10-26 UI v4 重设计，替换 v3 的「五件套」）：
// 1. 头部：鲸鱼头像 + 名称 + 端口/profile 副行 + 右侧状态药丸（运行中/未运行/检查中，定高 22px）
// 2. 主操作：启停 toggle（未运行=墨黑「启动」▶；运行中=白底红字「停止」■）+ 重启 ⟳
//    进行中给「启动中…/停止中…/重启中…」+ 转圈，且按钮 disabled 防连点。
//    yanhao 约定：启动/重启后自动在 OpenLoom 里打开 dsh 页面（_openWhenReady 探端口就绪）
// 3. 任务列表：进行中=蓝 / 待审批=amber（bridge 实时推送）/ 完成=绿；上限 5 条，
//    已完成且已读的不显示（已读存 ctx.storage）；标题与首条指令均为真实内容，统一转义
// 4. 底部统计：今日已使用 tokens（usage-ledger 合计），60s 自动刷新 + 手动刷新
//
// 布局不位移的硬约束（v3 的 bug）：启停按钮**以上**只允许有定高元素 ——
// 状态药丸 22px、名称 14px、副行 10.5px 单行 nowrap。任何「异步填进来、行数会变」
// 的文字都必须放在按钮下方（任务列表 / 底部），或者干脆走 title 提示。
// 联动通知：bridge（dsh-openloom-bridge）approval 事件 / 主进程 5s 轮询完成转变 → dsh-notify
//   → 壳层系统通知 ctx.notify()（右上角栈，点击跳转 dsh web 标签，优先聚焦已有 tab）。
//   2026-10-26 起通知归壳层：插件只负责翻译语义，栈/去重/历史/原生通知都在 index.html 的 Notify 模块。
  // 端口以本机配置为准（设置 · AI 工作台 可改），默认 3080。
  // 写死会在「改了端口」的机器上出现"启动了但打不开"的假故障。
  let DSH_PORT = '3080'
  function readPort() {
    const B = window.shellBridge
    if (!B || !B.getConfig) return Promise.resolve(DSH_PORT)
    return B.getConfig().then((c) => {
      if (c && c.dshPort) DSH_PORT = String(c.dshPort)
      return DSH_PORT
    }).catch(() => DSH_PORT)
  }
  const dshBase = () => 'http://127.0.0.1:' + DSH_PORT + '/'

OpenLoom.register({
  id: 'dsh-launcher',
  name: 'DeepSeek Harness',
  description: '启动/管理本机 DeepSeek Harness · 会话任务三态与完成通知 · 今日 token 用量',
  glyph: 'DS',
  img: 'assets/whale-icon.png',   // 去白底 + 裁到墨迹 + 撑满方框（2026-10-23 图标规范）
  color: '#0f6e56',
  slots: ['grid', 'palette', 'sidebar-panel'],
  permissions: ['local-process'],

  // 工具面（契约 v2，2026-10-26）：声明即接入 —— 控制面自动摊平成 ol_dsh_board，
  // MCP / GET /tools / POST /tool 三处同时可见，main.js 不用为这个插件加任何代码。
  // 「每加一个插件就重造一套 MCP 管道」到此为止：以后要暴露能力，只加这一块。
  tools: [{
    name: 'dsh_board',
    description: '读本机 DeepSeek Harness（dsh）的任务板：每个会话的真任务名、状态（active 进行中 / approval 待审批 / done 已完成）、首条指令原文 detail、todo 进度、轮次 turns、最后更新时间 updatedAt，以及 dsh web 是否在运行 running{ running,pid }、今日 token 用量 tokens。问「我之前让 dsh 做的那件事到哪了」时用它，别从浏览器标签猜。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const B = window.shellBridge
      if (!B || !B.dshBoard) throw new Error('dsh-board 通道不可用（preload 没加载？）')
      return await B.dshBoard()
    },
  }],

  _ctx: null,
  _read: [],            // 已读的已完成任务 id（storage: read）
  _timer: null,         // token/面板 60s 轮询
  _last: null,          // 上次拿到的任务板：重开面板先用它秒画，再静默刷新（不闪「检查中」）

  activate(ctx) {
    this._ctx = ctx
    this._alive = true
    this._read = ctx.storage.get('read', [])
    readPort()   // 端口可能刚在设置里改过；面板上的地址与跳转都跟着它走
    // 联动通知：主进程广播 → 全局右上角悬浮卡
    // onDshNotify 返回取消函数 → 交给资源托管，停用后不再弹（否则停用了还在弹就是幽灵）
    if (window.shellBridge && window.shellBridge.onDshNotify) {
      const off = window.shellBridge.onDshNotify((n) => this.toast(n))
      if (typeof off === 'function') ctx.onDispose(off)
    }
  },

  // 停用：轮询定时器已由 ctx 托管（interval → dispose 时 clear），
  // 通知卡归壳层管（不在本插件 DOM 里），这里只归零自己的状态
  deactivate(ctx) {
    this._alive = false
    this._timer = null
  },

  run(ctx) { ctx.mountPanel() },

  /** 跳转 DeepSeek Harness：优先聚焦已开的同端标签，没有才新开 */
  _jump(ctx) {
    const tabs = ctx.getTabs() || []
    const hit = tabs.find((t) => (t.url || '').includes('127.0.0.1:' + DSH_PORT))
    if (hit && hit.id != null) ctx.activateTab(hit.id)
    else ctx.openTab(dshBase())
  },

  /** 启动/重启后等端口真正监听（最多 ~20s）再打开页面，避免 webview 报连接失败 */
  async _openWhenReady(B) {
    await readPort()
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500))
      try {
        // no-cors 探测：TCP 通（哪怕 401）即 resolve；连接拒绝 reject 继续
        await fetch(dshBase(), { mode: 'no-cors' })
        this._jump(this._ctx)
        return
      } catch {}
    }
  },

  _markRead(id) {
    if (!this._read.includes(id)) {
      this._read.push(id)
      if (this._read.length > 200) this._read = this._read.slice(-200)
      this._ctx.storage.set('read', this._read)
    }
  },

  /** 联动通知：交给壳层的系统通知（ctx.notify），插件不再自己往 body 里画卡
   *  2026-10-26 改：原来自己 appendChild 一张 z270 的卡，写死 6s、无历史、无键盘可达。
   *  现在只负责把事件翻译成通知语义，栈行为/去重/历史/原生通知全归壳层。 */
  toast(n) {
    if (!this._alive) return   // 停用后不再弹（preload 的 off 未生效时的兜底）
    const done = n.type === 'done'
    const jump = () => this._jump(this._ctx)
    this._ctx.notify({
      // 同一条任务同一种状态只弹一次；审批要一直挂着（timeout:0），完成 12s 后自散
      id: 'dsh:' + (n.type || 'x') + ':' + (n.id || n.sessionId || ''),
      kind: done ? 'success' : 'warning',
      title: done ? '任务完成' : '待审批',
      body: n.title || (done ? '点击查看会话' : '有任务在等你确认'),
      timeout: done ? 12000 : 0,
      onClick: () => { if (done) this._markRead(n.id); jump() },
      actions: done ? [] : [{ label: '去处理', primary: true, onClick: jump }],
    })
  },

  /** sidebar-panel 槽位：面板 UI v4（2026-10-26 重设计）
   *  v3 的四个毛病：
   *   ① 状态卡里的说明文字是 async 填进来的，从 1 行变 2 行 → 把下面的启停按钮顶下去一次
   *      （「每次打开都往下掉一次」就是它：实测 137px → 153.27px，正好一行）；
   *   ② 打开瞬间是「检查中…」+ 空列表，数据回来整段重画，看着像闪一下；
   *   ③ Profile 三选一里两个是灰的（dsh-spawn 只认 web），占一排却按不动；
   *   ④ 启动/停止与重启两个按钮**没绑事件**（v3 重排时丢了），点了什么都不发生。
   *  v4：状态收进头部药丸（定高 22px）、说明改走 title 提示、Profile 降成静态标签 ——
   *  启停按钮以上再没有任何会变高的行，结构上不可能位移；打开时先用上次的数据秒画，再静默刷新。
   */
  renderPanel(el, ctx) {
    el.innerHTML = ''
    const INK = 'var(--lk-ink,#171614)'
    const MUTE = 'var(--lk-muted,#8a857c)'
    const SUB = 'var(--lk-subtle,#aaa69d)'
    const HAIR = 'var(--lk-hairline,rgba(23,22,20,.07))'
    const CARD_LINE = 'var(--lk-card-line,rgba(23,22,20,.08))'
    el.style.cssText = 'display:flex;flex-direction:column;gap:12px;height:100%;padding:18px 18px 10px;box-sizing:border-box;overflow:hidden'
    const css = (s) => { const d = document.createElement('div'); d.style.cssText = s; return d }

    /* ---------- 顶部仪表行：地址 + 状态药丸（定高 28px，永不换行） ----------
       不再写插件名：抽屉标题栏已经有一个「DeepSeek Harness」了，两行近似字号叠在一起
       只会让人问「为什么写两遍」。这里改成读数：它跑在哪、什么状态。 */
    const head = css('display:flex;align-items:center;gap:9px;flex-shrink:0')
    const logo = document.createElement('img')
    logo.src = 'assets/whale-icon.png'
    logo.width = 28
    logo.height = 28
    logo.style.cssText = 'display:block;flex-shrink:0'
    const addr = css('flex:1;min-width:0;font-size:11.5px;font-weight:600;line-height:1.3;color:#5f5c56' +
      ';white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums')
    addr.textContent = '127.0.0.1:' + DSH_PORT + ' · web'
    readPort().then(() => { addr.textContent = '127.0.0.1:' + DSH_PORT + ' · web' })
    addr.title = '长驻 Web 服务。TUI / Headless 走命令行（DeepSeek Harness 的 headless 模式），暂未接入面板'
    const pill = css('flex-shrink:0;display:flex;align-items:center;gap:5px;height:22px;padding:0 9px;border-radius:11px' +
      ';font-size:10.5px;font-weight:650;background:rgba(120,116,108,.10);color:' + MUTE +
      ';transition:background .18s,color .18s')
    const pillDot = css('width:6px;height:6px;border-radius:50%;background:currentColor;flex-shrink:0')
    const pillTxt = document.createElement('span')
    pillTxt.textContent = '检查中'
    pill.append(pillDot, pillTxt)
    head.append(logo, addr, pill)
    el.appendChild(head)

    /* ---------- 主操作：启停 + 重启 ---------- */
    const SV = {
      play: '<svg width="13" height="13" viewBox="0 0 16 16" style="flex-shrink:0"><path d="M4.6 3.2 12.7 8 4.6 12.8Z" fill="currentColor"/></svg>',
      stop: '<svg width="12" height="12" viewBox="0 0 16 16" style="flex-shrink:0"><rect x="3.5" y="3.5" width="9" height="9" rx="2" fill="currentColor"/></svg>',
      re: '<svg width="15" height="15" viewBox="0 0 16 16"><path d="M13.2 8A5.2 5.2 0 1 1 10.9 3.7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M11 .9 11.5 4.3 8.1 3.6Z" fill="currentColor"/></svg>',
      spin: '<svg width="13" height="13" viewBox="0 0 16 16" style="flex-shrink:0;animation:dsh-spin .9s linear infinite"><path d="M13.2 8A5.2 5.2 0 1 1 10.9 3.7" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
    }
    const btnRow = css('display:flex;gap:8px;flex-shrink:0')
    const toggle = document.createElement('button')
    toggle.style.cssText = 'flex:1;height:42px;display:flex;align-items:center;justify-content:center;gap:7px' +
      ';border:1px solid transparent;border-radius:12px;font-family:inherit;font-size:13px;font-weight:720' +
      ';letter-spacing:.01em;cursor:pointer;transition:background .16s,color .16s,border-color .16s,opacity .16s'
    const restart = document.createElement('button')
    restart.style.cssText = 'width:42px;height:42px;display:flex;align-items:center;justify-content:center' +
      ';background:var(--lk-card,#fff);border:1px solid var(--lk-line,#e8e5dd);border-radius:12px' +
      ';cursor:pointer;font-family:inherit;color:' + INK + ';transition:background .15s,opacity .15s'
    restart.innerHTML = SV.re
    restart.title = '重启（停止 → 等端口释放 → 重新拉起）'
    btnRow.append(toggle, restart)
    el.appendChild(btnRow)

    // 一个按钮三种姿态：可启动（墨黑）/ 可停止（白底红字，破坏性但克制）/ 进行中（灰 + 转圈）
    let busy = false
    const paint = (run, interim) => {
      busy = !!interim
      toggle.disabled = busy
      toggle.innerHTML = (interim ? SV.spin : (run ? SV.stop : SV.play)) + '<span>' + (interim || (run ? '停止' : '启动')) + '</span>'
      if (interim) {
        toggle.style.background = 'var(--lk-btn-soft,#f1f0eb)'
        toggle.style.color = SUB
        toggle.style.borderColor = 'transparent'
        toggle.style.opacity = '.85'
      } else if (run) {
        toggle.style.background = 'var(--lk-card,#fff)'
        toggle.style.color = 'var(--lk-danger,#d94841)'
        toggle.style.borderColor = 'rgba(217,72,65,.26)'
        toggle.style.opacity = '1'
      } else {
        toggle.style.background = 'var(--lk-active-bg,#171614)'
        toggle.style.color = 'var(--lk-active-text,#fff)'
        toggle.style.borderColor = 'transparent'
        toggle.style.opacity = '1'
      }
      toggle.dataset.mode = run ? 'stop' : 'start'
      toggle.title = run ? '停止 DeepSeek Harness（正在跑的会话会断开）' : '启动 DeepSeek Harness，端口就绪后自动打开页面'
    }
    paint(false)

    /* ---------- 任务 ---------- */
    const secHead = css('display:flex;align-items:center;gap:6px;flex-shrink:0;padding:2px 3px 0')
    secHead.innerHTML =
      '<span style="font-size:12px;font-weight:700;letter-spacing:.01em;color:' + INK + '">任务</span>' +
      '<span id="dsh-count" style="font-size:9.5px;font-weight:650;color:#7b776e;background:var(--lk-btn-soft,#f1f0eb)' +
        ';border-radius:6px;padding:1px 5px;font-variant-numeric:tabular-nums;visibility:hidden">0</span>'
    el.appendChild(secHead)
    const countEl = secHead.querySelector('#dsh-count')
    // 滚动条规范（项目级硬性条款）：原生滚动条归零 + attachOverlayScroll；
    // 内容放内层 flow —— renderTasks 的 innerHTML='' 只清内容层，不删 overlay
    const taskList = css('display:flex;flex-direction:column;flex:1;overflow-y:auto;min-height:0;position:relative;scrollbar-width:none')
    const taskFlow = css('display:flex;flex-direction:column;gap:6px;padding:1px 2px 4px')
    taskList.appendChild(taskFlow)
    taskList.id = 'dsh-tasks'
    if (!document.getElementById('dsh-panel-css')) {
      const st = document.createElement('style')
      st.id = 'dsh-panel-css'
      st.textContent = '#dsh-tasks::-webkit-scrollbar{width:0;height:0}' +
        '@keyframes dsh-spin{to{transform:rotate(360deg)}}'
      document.head.appendChild(st)
    }
    try { if (window.attachOverlayScroll) attachOverlayScroll(taskList) } catch (_e) {}
    el.appendChild(taskList)

    // 状态词用「进行中 / 待审批 / 完成」——「活跃」是内部说法，用户看的是这件事在不在跑
    const STATE = {
      active:   { label: '进行中', fg: 'var(--lk-info,#378add)', dot: 'var(--lk-info,#378add)' },
      approval: { label: '待审批', fg: 'var(--lk-warn,#ba7517)', dot: 'var(--lk-warn,#ba7517)' },
      done:     { label: '完成',   fg: 'var(--lk-done,#2d7a4f)', dot: 'var(--lk-done,#2d7a4f)' },
    }
    // 标题是用户的真实会话名（可能含 < > &），一律转义
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
    const relTime = (ts) => {
      if (!ts) return ''
      const d = Date.now() - ts
      if (d < 60e3) return '刚刚'
      if (d < 36e5) return Math.floor(d / 60e3) + ' 分钟前'
      if (d < 864e5) return Math.floor(d / 36e5) + ' 小时前'
      const t = new Date(ts)
      return (t.getMonth() + 1) + '月' + t.getDate() + '日'
    }
    const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
    const renderTasks = (tasks) => {
      // 已读且不活跃的不显示；三态顺序 进行中→待审批→完成；上限 5
      const order = { active: 0, approval: 1, done: 2 }
      const visible = tasks
        .filter((t) => !(t.state === 'done' && this._read.includes(t.id)))
        .sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3) || b.updatedAt - a.updatedAt)
      if (visible.length) {
        countEl.textContent = String(visible.length)
        countEl.style.visibility = 'visible'
        countEl.title = '共 ' + tasks.length + ' 个会话，显示最近 ' + Math.min(5, visible.length) + ' 个'
      } else {
        countEl.style.visibility = 'hidden'
      }
      // 空态撑满剩余高度并居中，否则「暂无任务」会贴在「任务」标题下面、离底部一大片空白
      taskFlow.style.flex = visible.length ? '0 0 auto' : '1 1 auto'
      taskFlow.style.justifyContent = visible.length ? 'flex-start' : 'center'
      taskFlow.innerHTML = ''
      for (const t of visible.slice(0, 5)) {
        const s = STATE[t.state] || STATE.done
        // 副行：正在跑的优先显示「当前这一步」（todo.cur）—— 比会话开头那句话更能说明现在在干嘛；
        // 其余的显示首条指令原文（认得出手上这件事比认得标题更重要），都没有就退到工作区
        const live = t.state === 'active' && t.todo && t.todo.cur
        const sub = clip(live ? t.todo.cur : (t.detail && t.detail !== t.title ? t.detail : (t.workspace || 'DeepSeek Harness 会话')), 46)
        // 右侧小字：跑着看进度，完成的看时间 —— 都比「已完成」三个字有用
        const meta = t.state === 'active'
          ? (t.todo ? t.todo.done + '/' + t.todo.total : (t.turns ? t.turns + ' 轮' : '进行中'))
          : (t.state === 'approval' ? '等你确认' : relTime(t.updatedAt))
        const row = css('display:flex;align-items:flex-start;gap:9px;background:var(--lk-card,#fff)' +
          ';border:1px solid ' + CARD_LINE + ';border-radius:10px;padding:9px 11px;cursor:pointer;flex-shrink:0' +
          ';box-shadow:var(--lk-shadow-sm,0 1px 2px rgba(20,18,14,.04));transition:border-color .15s,transform .15s')
        row.innerHTML =
          '<span style="width:6px;height:6px;border-radius:50%;background:' + s.dot + ';flex-shrink:0;margin-top:6px' +
            (t.state === 'active' ? ';box-shadow:0 0 0 3px rgba(55,138,221,.14)' : '') + '"></span>' +
          '<div style="flex:1;min-width:0">' +
            '<div title="' + esc(t.title) + '" style="font-size:12px;font-weight:640;line-height:1.35;color:' + INK +
              ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(t.title) + '</div>' +
            '<div style="font-size:10.5px;line-height:1.4;margin-top:2px;color:' + SUB +
              ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(sub) + '</div>' +
          '</div>' +
          '<div style="flex-shrink:0;display:flex;flex-direction:column;align-items:flex-end;gap:2px">' +
            '<span style="font-size:9.5px;font-weight:650;color:' + s.fg + ';white-space:nowrap">' + s.label + '</span>' +
            '<span style="font-size:9.5px;color:' + SUB + ';white-space:nowrap;font-variant-numeric:tabular-nums">' + esc(meta) + '</span>' +
          '</div>'
        row.addEventListener('mouseenter', () => {
          row.style.borderColor = 'var(--lk-subtle,#aaa69d)'
          row.style.transform = 'translateY(-1px)'
        })
        row.addEventListener('mouseleave', () => {
          row.style.borderColor = CARD_LINE
          row.style.transform = 'none'
        })
        row.addEventListener('click', () => {
          if (t.state === 'done') { this._markRead(t.id); renderTasks(tasks) }
          this._jump(ctx)
        })
        taskFlow.appendChild(row)
      }
      if (!visible.length) {
        taskFlow.innerHTML =
          '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;padding:30px 12px;text-align:center">' +
            '<div style="font-size:11.5px;font-weight:650;color:' + SUB + '">暂无任务</div>' +
            '<div style="font-size:10.5px;line-height:1.5;color:' + SUB + ';opacity:.78">在 DeepSeek Harness 里开一轮对话<br>任务就会出现在这里</div>' +
          '</div>'
      }
    }

    /* ---------- 底部：今日 token ---------- */
    const foot = css('display:flex;align-items:center;gap:5px;flex-shrink:0;border-top:1px solid ' + HAIR + ';padding:10px 3px 0')
    foot.innerHTML =
      '<span style="font-size:10.5px;color:' + SUB + '">今日</span>' +
      '<span id="dsh-tokens" style="font-size:16px;font-weight:720;letter-spacing:-.3px;color:' + INK +
        ';font-variant-numeric:tabular-nums;line-height:1">—</span>' +
      '<span style="font-size:10px;color:' + SUB + '">tokens</span>'
    const tokensEl = foot.querySelector('#dsh-tokens')
    const refreshBtn = document.createElement('button')
    refreshBtn.style.cssText = 'margin-left:auto;border:none;background:transparent;cursor:pointer;padding:2px;display:flex;align-items:center;color:' + SUB
    refreshBtn.title = '立即刷新（每 1 分钟自动刷新）'
    refreshBtn.innerHTML = SV.re
    foot.appendChild(refreshBtn)
    el.appendChild(foot)

    const fmt = (n) => n >= 1000000 ? (n / 1000000).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'K' : String(n)
    const B = window.shellBridge
    const renderBoard = (d) => {
      const run = !!(d.running && d.running.running)
      pill.style.background = run ? 'rgba(45,122,79,.11)' : 'rgba(120,116,108,.10)'
      pill.style.color = run ? 'var(--lk-done,#2d7a4f)' : MUTE
      pillTxt.textContent = run ? '运行中' : '未运行'
      pill.title = run
        ? 'DeepSeek Harness 在 127.0.0.1:' + DSH_PORT + ' 上运行' + (d.running.pid ? '（pid ' + d.running.pid + '）' : '')
        : 'DeepSeek Harness 未启动'
      paint(run)
      renderTasks(d.tasks || [])
      tokensEl.textContent = fmt(d.tokens || 0)
    }

    const refresh = async () => {
      try {
        const d = await B.dshBoard()
        this._last = d            // 下次打开先用这份秒画，再刷新
        renderBoard(d)
        return d
      } catch (_e) { return null }
    }

    /* ---------- 启停 ---------- */
    const doStart = async () => {
      if (busy) return
      paint(false, '启动中…')
      const r = await B.dshSpawn('web').catch((e) => ({ ok: false, error: String(e && e.message || e) }))
      if (r && r.ok === false) {
        paint(false)
        await refresh()
        if (ctx.notify) ctx.notify(String(r.error || '启动失败'))
        return
      }
      // yanhao 约定：启动后等端口真正监听再打开页面，避免 webview 报连接失败
      await this._openWhenReady()
      await refresh()
    }
    const doStop = async () => {
      if (busy) return
      paint(true, '停止中…')
      await B.dshKill().catch(() => null)
      await new Promise((r) => setTimeout(r, 400))   // 端口释放有个几十毫秒的空窗
      await refresh()
    }
    const doRestart = async () => {
      if (busy) return
      paint(true, '重启中…')
      await B.dshKill().catch(() => null)
      for (let i = 0; i < 24; i++) {
        await new Promise((r) => setTimeout(r, 250))
        const s = await B.dshStatus().catch(() => null)
        if (s && !s.running) break
      }
      await B.dshSpawn('web').catch(() => null)
      await refresh()
      await this._openWhenReady()
    }
    toggle.addEventListener('click', () => (toggle.dataset.mode === 'stop' ? doStop() : doStart()))
    restart.addEventListener('click', () => {
      if (busy) return
      restart.style.opacity = '.5'
      doRestart().finally(() => { restart.style.opacity = '1' })
    })
    refreshBtn.addEventListener('click', refresh)

    // 打开时先用上次的数据秒画（避免「检查中…」→真状态的整段重绘），再静默刷新
    if (this._last) renderBoard(this._last)
    refresh()
    clearInterval(this._timer)
    // 托管定时器：停用插件时由宿主 clear（裸 setInterval 会一直转，旧版只能靠重载）
    this._timer = ctx.interval ? ctx.interval(refresh, 60000) : setInterval(refresh, 60000)
  },
})
