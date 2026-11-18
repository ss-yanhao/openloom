// plugins/workbench.js —— AI 工作台（逆向 Chrome GLiC 的映射实现）
//
// GLiC 架构 → OpenLoom 落地：
//   侧边栏壳容器 + 远程 web app        → 抽屉面板壳 + 持久 webview 层（#wb-layer）
//   glic_cookie_synchronizer          → 不需要：webview 复用主 session + Chrome UA，登录态天然共享
//   pin/bind 标签（kGlicUnbindOnClose）→ 壳层分享条：绑定/@添加/✕解绑/关标签自动解绑
//   chrome.glicPrivate（白名单桥）     → 自有 dsh 走一等公民桥（window.__MINIARC_CONTEXT 活态推送）
//   三方无内部 API                     → 自动注入：上下文自动填进 AI 输入框（无感），复制按钮只做兜底
//
// 持久化关键：webview 一经创建永不销毁、永不 reparent（reparent 会触发重载），
// 只在固定层里 display 切换 → 切 pill/关面板/重启后（session 落盘）会话与登录全保留。
// 硬性条款（DESIGN.md）：分享条 UI 在壳层，任何工作台呈现完全一致。
;(function () {
  if (!window.OpenLoom) return

  const LS_LIST = 'miniarc.plugin.workbench.list'   // 与设置页「AI 工作台」共用
  const LS_SEED = 'miniarc.plugin.workbench.seed22' // 一次性迁移标记（见 readList）
  // kind 决定「怎么跟它说话」：web = 网页端转接（共享登录态）/ dsh = 本机 harness / api = 网关
  const DEFAULT_LIST = [
    { id: 'dsh', kind: 'dsh', name: 'DeepSeek Harness', url: '' },
    { id: 'gemini', kind: 'web', name: 'Gemini', url: 'https://gemini.google.com' },
    { id: 'gw', kind: 'api', name: 'API 网关', url: '' },
  ]

  function readList() {
    let v = null
    try { v = JSON.parse(localStorage.getItem(LS_LIST)) } catch (_e) {}
    // 键不存在（从来没配过）→ 默认清单；**空数组是用户主动删空的，必须尊重**
    if (v === null || v === undefined) return DEFAULT_LIST.map(w => ({ ...w }))
    if (!Array.isArray(v)) return DEFAULT_LIST.map(w => ({ ...w }))
    // 迁移（2026-10-22）：设置清单成了模型的**唯一真相源**，旧数据补齐 kind；
    // 「网关」以前是硬编码引擎、不在清单里，补一次（只补一次，用户删掉后不再回来）
    let dirty = false
    const out = v.map(w => {
      const k = w.kind || (w.id === 'dsh' ? 'dsh' : w.id === 'gw' ? 'api' : 'web')
      // visible 缺省视为可见（旧数据没有这个字段）；isDefault 由设置页维护，全局只认第一条
      const need = (k !== w.kind) || (w.visible === undefined)
      if (!need) return w
      dirty = true
      return { ...w, kind: k, visible: w.visible !== false }
    })
    if (!localStorage.getItem(LS_SEED)) {
      localStorage.setItem(LS_SEED, '1')
      if (!out.some(w => w.kind === 'api')) {
        out.push({ id: 'gw', kind: 'api', name: '网关（API）', url: '' })
        dirty = true
      }
    }
    if (dirty) { try { localStorage.setItem(LS_LIST, JSON.stringify(out)) } catch (_e) {} }
    return out
  }

  // Chrome UA（去掉 Electron 标识）：ChatGPT/Cloudflare 会拒绝 Electron UA（「无法加载你的账户」）
  const UA = navigator.userAgent.replace(/ Electron\/[\d.]+/, '')

  // AI 输入框选择器（覆盖 ChatGPT / Claude / Gemini / 通用）
  const INPUT_SELECTORS = [
    '#prompt-textarea',                              // ChatGPT（contenteditable div）
    'div.ProseMirror[contenteditable="true"]',       // Claude
    'rich-textarea .ql-editor',                      // Gemini
    '.ql-editor[contenteditable="true"]',
    'div[contenteditable="true"]',
    'textarea',
  ]

  let ctx = null            // 宿主能力
  let bindings = []         // 已共享给 AI 的标签 id（全局一份，跨引擎共用）
  let ui = null             // 面板 DOM 引用 { host }
  let layer = null          // 固定层（引擎室 webview 的家，永不可见、只做转接驱动）
  const slots = new Map()   // 引擎室页面 id -> { wrap, wv }

  // （旧版按页面分存的 bind.* 键已弃用，见 BIND_KEY）

  // 绑定清单全局化（2026-10-20 原生驾驶舱起）：不再按引擎室页面分存，
  // 绑定是「驾驶舱的上下文选择」，跨引擎共用
  const BIND_KEY = 'bind.all'
  function loadBindings() { return ctx.storage.get(BIND_KEY, []) || [] }
  function saveBindings() { ctx.storage.set(BIND_KEY, bindings) }

  function bindTab(tabId) {
    if (!bindings.includes(tabId)) bindings.push(tabId)
    saveBindings()
    renderShare()
  }
  function unbindTab(tabId) {
    bindings = bindings.filter(x => x !== tabId)
    saveBindings()
    renderShare()
  }

  // 标签关闭 → 自动解绑（GLiC 的 kGlicUnbindOnClose）
  function onTabClosed(tabId) {
    if (!bindings.includes(tabId)) return
    bindings = bindings.filter(x => x !== tabId)
    saveBindings()
    renderShare()
  }

  // （这里原来有个 faviconImg(fav, title, size)：无图标时画纯灰首字，是「首字色块」的第三份
  //  实现，而且全文件零调用点。2026-11-05 删除 —— 需要时用壳层的
  //  window.__olFav.paint(el, seed, px)，那是唯一一份，颜色与书签抽屉、命令面板一致。）

  // ===== 共享上下文：composer 上方的**一枚胶囊**（2026-10-22 yanhao 定稿）=====
  // 胶囊显示「共享 N 个标签页」，点开是勾选列表，勾选即增减（不做解绑小 ✕，不做横条）。
  // 铁律：同一信息只出现在一个地方——旧的顶部分享条 + composer 芯片行双写已废弃。
  // 总开关（设置 · AI 工作台 · 标签共享）默认开：关掉 = 胶囊不显示、共享内容也不再随问题附上，
  // 但已勾选的标签保留在 bindings 里，重新打开即恢复（不做破坏性清理）。
  const PILL_LS = 'miniarc.plugin.workbench.ctxPill'
  const pillOn = () => localStorage.getItem(PILL_LS) !== '0'
  function renderShare() {
    if (!native || !native.ctxPill) return
    const on = pillOn()
    native.ctxPill.style.display = on ? '' : 'none'
    if (!on) return
    const n = bindings.length
    native.ctxPill.classList.toggle('on', n > 0)
    native.ctxPillLabel.textContent = n ? ('共享 ' + n + ' 个标签页') : '共享页面'
    native.ctxPill.title = n ? '已共享的标签页 · 点击增减' : '把标签页内容给 AI 看 · 点击选择'
  }

  // ===== 划词即问（2026-10-22 从「问问 dsh」插件并入工作台）=====
  // 网页里选中文字 → 选区上方浮出「问问 AI」→ 点击后这段文字成为**一次性引用**：
  // composer 上方出现引用条，发送时拼进 prompt 开头，发完即清（= Chrome 的 Ask Gemini 语义）。
  // 为什么并进来：它原本是一个独立插件 + 独立对话面板，等于第二套对话框；实际只有
  // 「把这段字交给 AI」一个动作，问谁由工作台的模型下拉决定，没理由再开一扇门。
  const PICK_TAG = '__OL_PICK__'
  let picked = null                  // { text, title, url } 待发送的选中引用
  const pickHooked = new WeakSet()   // 每个 webview 只挂一次 console 监听（dom-ready 每次导航都会发）

  // 注入网页的选中监听：选中 → 选区上方浮出「问问 AI」→ 点击经 console 回传外壳。
  // 通道说明：webview 与外壳之间零依赖的现成通道就是 console-message，用专属前缀防误触。
  // 收尾函数 __olPickCleanup 是必须的：注入物活在 guest 页面里，壳层的资源回收够不到。
  const PICK_JS = `
    (function () {
      if (window.__olPick) return
      window.__olPick = true
      var b = document.createElement('div')
      b.id = 'ol-pick-btn'
      b.textContent = '问问 AI'
      b.style.cssText = 'position:fixed;z-index:2147483647;display:none;padding:5px 12px;border-radius:14px;background:rgba(30,30,32,0.92);color:#fff;font:12px -apple-system,PingFang SC,sans-serif;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,0.25);user-select:none'
      document.body.appendChild(b)
      function hide() { b.style.display = 'none' }
      function onUp() {
        setTimeout(function () {
          var s = window.getSelection()
          var t = s ? String(s).trim() : ''
          if (!t || t.length < 2) { hide(); return }
          var r = s.rangeCount ? s.getRangeAt(0).getBoundingClientRect() : null
          if (!r || (!r.width && !r.height)) { hide(); return }
          b.style.display = 'block'
          b.style.left = Math.max(8, Math.min(innerWidth - 90, r.left + r.width / 2 - 34)) + 'px'
          b.style.top = Math.max(8, r.top - 34) + 'px'
          b.dataset.text = t.slice(0, 8000)
        }, 10)
      }
      function onDown(e) {
        e.preventDefault(); e.stopPropagation()
        console.log('${PICK_TAG}' + JSON.stringify({ text: b.dataset.text || '', title: document.title, url: location.href }))
        hide()
      }
      function onKey(e) { if (e.key === 'Escape') hide() }
      function onScroll() { hide() }
      document.addEventListener('mouseup', onUp)
      b.addEventListener('mousedown', onDown)
      document.addEventListener('keydown', onKey)
      window.addEventListener('scroll', onScroll, true)
      window.__olPickCleanup = function () {
        try { b.remove() } catch (err) {}
        document.removeEventListener('mouseup', onUp)
        document.removeEventListener('keydown', onKey)
        window.removeEventListener('scroll', onScroll, true)
        window.__olPick = false
        window.__olPickCleanup = null
      }
    })()
  `

  function renderPick() {
    if (!native || !native.quote) return
    const box = native.quote
    if (!picked || !picked.text) {
      box.style.display = 'none'
      box.textContent = ''
      return
    }
    box.style.display = ''
    box.textContent = ''
    box.title = picked.text.slice(0, 400)
    const mark = document.createElement('span'); mark.className = 'wb-quote-q'; mark.textContent = '“'
    const txt = document.createElement('span'); txt.className = 'wb-quote-txt'
    txt.textContent = picked.text.replace(/\s+/g, ' ').trim().slice(0, 160)
    const x = document.createElement('button'); x.className = 'wb-quote-x'
    x.textContent = '✕'; x.title = '取消这句引用'
    x.onclick = () => { picked = null; renderPick(); if (native) native.input.focus() }
    box.append(mark, txt)
    if (picked.title) {
      const src = document.createElement('span'); src.className = 'wb-quote-src'
      src.textContent = '· ' + picked.title
      box.appendChild(src)
    }
    box.appendChild(x)
  }

  // 收到网页回传的选中内容：面板没开就打开，然后聚焦输入框等用户提问
  function applyPick(info) {
    if (!info || !info.text) return
    picked = { text: String(info.text), title: info.title || '', url: info.url || '' }
    const panel = document.getElementById('plugin-panel')
    const mineOpen = !!(native && native.root && native.root.isConnected && panel && panel.classList.contains('open'))
    if (!mineOpen) ctx.mountPanel()      // 面板重建 → buildNative 里会 renderPick
    renderPick()
    // 面板刚展开时输入框还没拿到焦点（过渡动画中 focus 会被吃掉）→ 下一拍补一次
    setTimeout(() => {
      renderPick()
      if (native) { native.input.focus(); autoGrow(); refreshHero() }
    }, 90)
  }

  // 往每个网页注入浮标 + 挂回传监听。注入物在 guest 页面里，壳层回收不到，
  // 所以脚本自带 __olPickCleanup，停用时由 deactivate 调一次。
  function injectPick(wv) {
    if (!wv) return
    try { wv.executeJavaScript(PICK_JS).catch(() => {}) } catch (_e) {}
    if (pickHooked.has(wv)) return
    pickHooked.add(wv)
    const onMsg = (...a) => {
      const ev = a[0]
      const msg = (ev && typeof ev === 'object' && 'message' in ev) ? ev.message
        : (typeof a[1] === 'string' ? a[1] : '')
      if (!msg || msg.indexOf(PICK_TAG) < 0) return
      try { applyPick(JSON.parse(msg.slice(msg.indexOf(PICK_TAG) + PICK_TAG.length))) } catch (_e) {}
    }
    wv.addEventListener('console-message', onMsg)
    const off = () => { try { wv.removeEventListener('console-message', onMsg) } catch (_e) {} }
    if (ctx && ctx.onDispose) ctx.onDispose(off)
  }

  // ===== 源文件上传（yanhao 提案 2026-10-19：不搞文字注入，直接把网页源码当附件传给 AI）=====
  // 原理：Google 系页面的合成事件全被 isTrusted 校验拦死（click/drag/change 实测三连拒），
  // 唯一通路 = 主进程 sendInputEvent 真实点击（isTrusted=true）打开上传菜单让 input 挂载，
  // 补丁 HTMLInputElement.click/showPicker 阻止原生文件对话框，然后 DataTransfer 塞 File
  // （input 的 change 监听不校验 isTrusted）。任一步失败 → 回退文字注入。
  const sleep = (ms) => new Promise(r => setTimeout(r, ms))

  // 真实受信点击，走 CDP Input 域（ctx.cdpClick）而不是 sendInputEvent。
  // 关键是它**不要求 webview 在屏幕内**：引擎室常态停在 -9999px，CDP 事件照样送达
  // （2026-11-09 逐项对照实测）。所以以前那套「把 webview 临时摆到面板位置、盖一层
  // 「引擎转接中…」遮罩、结束再收回去」的操作整段删了，用户完全看不到转接过程。
  // 但**必须保持 wrap 的 visibility:visible**（见 ensureSlot 注释）：visibility:hidden
  // 时 Chromium 判为不可见渲染帧，Input 域事件被整批丢弃，点了静默无效。
  // 宿主没提供 cdpClick 时（旧壳层 / 别的宿主）回退老的 sendInputEvent，功能不至于断。
  async function realClick(wv, x, y) {
    const wcId = wv.getWebContentsId()
    if (ctx.cdpClick) {
      const r = await ctx.cdpClick(wcId, x, y)
      if (r && r.ok) return r
    }
    return ctx.sendWCInput(wcId, [
      { type: 'mouseMove', x, y },
      { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x, y, button: 'left', clickCount: 1 },
    ])
  }

  // ===== 原生驾驶舱（2026-10-20）：自家对话界面，模型在引擎室转接 =====
  // 免费模型（网页端）共享 cookie 登录态：注入问题 + 真实点击发送 + DOM 抓回复；
  // 自定义端（付费）dsh / 网关走主进程 IPC（无 CORS）。上下文半黑箱：绑定标签在
  // 发送时按规则附上（API 引擎拼进消息 / 网页引擎走 pushAsFile 上传编排）。
  // ===== 模型清单（2026-10-22 定稿）=====
  // **单一真相源 = 设置 · AI 工作台里的那张清单**：设置里有什么，模型下拉里就只有什么。
  // 旧的硬编码三件套（gemini-web / dsh / gw）已废——那正是「设置加了模型但选不到」的根因。
  const WEB_ADAPTERS = { 'gemini.google.com': 'gemini', 'chatgpt.com': 'chatgpt' }   // 逐站点验证过的网页驱动；其余走通用适配
  // 每个站点「提交请求长什么样」——**只写端点路径特征，不写整条 URL**（换域名不会失效），
  // 也不需要读包分析：这两条是公开的、长期稳定的路由（2026-11-18）。
  // 有了它，「这次到底有没有发出去」不再靠猜 DOM（Gemini 空输入框时发送键压根不存在、
  // ChatGPT 整页没有停止按钮 —— 都是猜不准的地方），而是问网络：请求发出了没有、结束了没有。
  const NET_HINTS = {
    gemini: 'StreamGenerate|BardChatUi|assistant\\.lamda',
    chatgpt: '/backend-api/conversation|/backend-anon/conversation',
  }
  function netHintOf(adapter, cfg) {
    // 条目自带 netHint 优先（站点自己声明，设置页以后也能填），其次按适配器查表
    const own = cfg && typeof cfg.netHint === 'string' ? cfg.netHint.trim() : ''
    if (own) return own
    return NET_HINTS[adapter] || ''
  }

  // 从 SSE 响应体里捞正文（2026-11-18）。**只在 DOM 抓不到东西时当兜底**：
  // DOM 是站点渲染后的成品（格式、引用、代码块都齐），SSE 是原始增量（字段名各家不同）。
  // 但「DOM 一个节点都没有」这种情况真实存在（ChatGPT 的 class 哈希一轮换就全空），
  // 那时能退回原始流捞点东西，总比报「未抓到回复」好。
  // 覆盖四种常见形状；认不出来就返回空串，不猜。
  function sseText(body) {
    const s = String(body || '')
    if (!s) return ''
    const out = []
    for (const line of s.split('\n')) {
      const t = line.trim()
      if (!t.startsWith('data:')) continue
      const raw = t.slice(5).trim()
      if (!raw || raw === '[DONE]') continue
      let j = null
      try { j = JSON.parse(raw) } catch (_e) { continue }
      let piece = ''
      try {
        if (j.delta && typeof j.delta.content === 'string') piece = j.delta.content
        else if (j.choices && j.choices[0] && j.choices[0].delta && typeof j.choices[0].delta.content === 'string') piece = j.choices[0].delta.content
        else if (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) {
          piece = j.candidates[0].content.parts.map((p) => (p && p.text) || '').join('')
        } else if (typeof j.text === 'string') piece = j.text
        else if (typeof j.content === 'string') piece = j.content
      } catch (_e) { piece = '' }
      if (piece) out.push(piece)
    }
    // 有些站点整段 JSON 不带 data: 前缀（一次返回完），最后再试一次整体解析
    if (!out.length) {
      try {
        const j = JSON.parse(s)
        const c = j && ((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) ||
          (typeof j.text === 'string' && j.text) || (typeof j.content === 'string' && j.content))
        if (c) out.push(c)
      } catch (_e) { /* 不是整体 JSON，算了 */ }
    }
    return out.join('').trim()
  }
  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, '') } catch (_e) { return '' }
  }
  // 引擎 id 沿用旧值（gemini-web / dsh / gw），历史对话不丢；其余网页模型 = web:<itemId>
  function engineIdOf(w) {
    const k = w.kind || 'web'
    if (k === 'dsh') return 'dsh'
    if (k === 'api') return 'gw'
    return w.id === 'gemini' ? 'gemini-web' : ('web:' + w.id)
  }
  // 模型下拉的取值：只取「可见」且「真的能用」的条目（2026-11-11 起加了就绪判定）——
  // 设置里先把模型加进来、密钥还没填的情况很常见，把一条点开只会报错的模型摆在菜单里
  // 等于骗人。**配置还在，只是不在这儿露面**：填好配置它会自己回到菜单。
  //   网页端：必须有 url（没有 url 的网页模型根本没法建引擎室）
  //   dsh   ：必须检测到可执行文件（dshFound）
  //   网关  ：必须填了 apiBase 且存了密钥（hasKey 只回布尔，密钥永不外泄）
  // 只读窗口缓存的配置：读不到就先按「都可用」放行，拿到配置后重画一次（fail-open，
  // 免得一次 IPC 抖动就让菜单空掉）。
  let devCfg = null
  async function refreshCfg() {
    try {
      const c = await window.shellBridge.getConfig()
      if (c && typeof c === 'object') devCfg = c
    } catch (_e) {}
    return devCfg
  }
  function engineReady(w) {
    const kind = w.kind || 'web'
    if (kind === 'web') return !!String(w.url || '').trim()
    if (!devCfg) return true
    if (kind === 'dsh') return !!devCfg.dshFound
    if (kind === 'api') return !!String(devCfg.apiBase || '').trim() && !!devCfg.hasKey
    return true
  }
  function engineList() {
    return readList().filter(w => w.visible !== false && engineReady(w)).map(w => {
      const kind = w.kind || 'web'
      return {
        id: engineIdOf(w),
        kind,
        itemId: w.id,
        name: w.name || w.url || w.id,
        url: w.url || '',
        isDefault: !!w.isDefault,
        adapter: kind === 'web' ? (WEB_ADAPTERS[hostOf(w.url)] || 'generic') : '',
      }
    })
  }
  function engineById(id) { return engineList().find(e => e.id === id) || null }
  const CHAT_LS = 'miniarc.plugin.workbench.chat'
  let curEngine = null
  let native = null        // { root, msgs, flow, ctxPill, input, send, plus, model, modelLabel }
  let busyEngine = null    // 正在生成的引擎 id
  let busyTimer = null     // busyEngine 的超时兜底（见 sendMessage 里的看门狗）
  let gwSink = null        // 网关流式分片去向（当前 ai 消息行）
  // 任务岛（2026-10-26）：回答期间岛上有进度，结束时变绿收回。
  // 它是「正在跑」的唯一可见处——面板被收起后仍然看得见，这是重点
  let liveAct = null
  let liveName = ''
  let liveTick = 0

  const chatStore = () => { try { return JSON.parse(localStorage.getItem(CHAT_LS)) || {} } catch (_e) { return {} } }
  const chatOf = (eng) => chatStore()[eng] || []
  function chatPush(eng, msg) {
    const all = chatStore()
    const arr = all[eng] || []
    arr.push(msg)
    if (arr.length > 60) arr.splice(0, arr.length - 60)
    all[eng] = arr
    try { localStorage.setItem(CHAT_LS, JSON.stringify(all)) } catch (_e) {}
  }

  // 上下文规则（v3，2026-10-22）：共享标签 → **结构化页面摘要**，不再塞整页源码。
  // 旧做法把 120K~1.5MB 的 HTML 拼进 prompt / 当附件上传：一次问答就吃掉大半上下文，
  // 网页引擎还得走「补丁 input + 真实点击 + 塞 File」的上传编排（慢且脆）。
  // 现在单页摘要封顶 ~6000 字，AI 需要更细时再按 @N 引用去取（控制面已具备）。
  // v3.1（同日）：划词引用是**独立的第一等上下文**——用户主动选的，不受共享胶囊总开关
  // 约束（那个开关管的是"把标签页给 AI 看"，不是"我刚选中的这句"）。
  async function ctxBlockForPrompt() {
    const parts = []
    let pages = 0
    if (picked && picked.text) {
      parts.push('[用户在网页中选中的内容' + (picked.title ? ' · 来自「' + picked.title + '」' : '') + ']\n«' +
        picked.text.slice(0, 8000) + '»')
    }
    if (bindings.length && pillOn()) {
      for (const id of bindings) {
        try {
          const d = await ctx.getTabDigest(id)
          if (!d) continue
          parts.push('【页面】' + (d.title || '无标题') + '\nURL: ' + (d.url || '') + '\n' +
            (d.selection ? '用户选中的文字：' + d.selection + '\n' : '') +
            '正文摘要：\n' + (d.text || '（拿不到正文）'))
          pages++
        } catch (_e) {}
      }
    }
    if (!parts.length) return ''
    const head = pages
      ? '[以下是用户共享给你的页面上下文，由 OpenLoom 自动附上。需要更细的细节时可以直接让我再取]\n\n'
      : '[以下是用户在网页中主动选中的内容，请围绕它回答]\n\n'
    return head + parts.join('\n\n———\n\n') + '\n\n———\n\n'
  }

  // ---- 极简 markdown（原生 DOM，不 innerHTML 不可信文本；代码块/行内码/粗体）----
  function mdInline(parent, text) {
    const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
    let last = 0, m
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)))
      const tok = m[0]
      if (tok.startsWith('`')) { const c = document.createElement('code'); c.textContent = tok.slice(1, -1); parent.appendChild(c) }
      else { const b = document.createElement('b'); b.textContent = tok.slice(2, -2); parent.appendChild(b) }
      last = m.index + tok.length
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)))
  }
  function mdRender(text) {
    const frag = document.createDocumentFragment()
    const chunks = String(text || '').split('```')
    chunks.forEach((chunk, i) => {
      if (i % 2 === 1) {   // 代码块（首行可带语言名）
        const lines = chunk.replace(/^\n/, '').split('\n')
        if (lines.length && /^[a-z0-9+#-]{0,16}$/i.test(lines[0].trim())) lines.shift()
        const pre = document.createElement('pre')
        const code = document.createElement('code')
        code.textContent = lines.join('\n')
        pre.appendChild(code)
        frag.appendChild(pre)
      } else if (chunk) {
        mdInline(frag, chunk)
      }
    })
    return frag
  }

  // ---- 原生 UI 渲染（Gemini 版式 v2，2026-10-21）----
  // 消息区：.wb-msgs（滚动容器，挂 overlay 滚动条）> .wb-flow（内容层）
  //   —— renderHistory 只清 flow，自绘滚动条的 overlay 挂在外层不会被删（项目硬性条款）
  // 入口收敛：原来散在顶部的「复制上下文 / 刷新共享 / 引擎切换 / 查看网页」全部进
  //   composer 的 + 菜单与模型下拉，面板里不再有多余横条（割裂感的来源）
  const SPARK = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.2l2 5.9a4 4 0 0 0 2.5 2.5l5.9 2-5.9 2a4 4 0 0 0-2.5 2.5l-2 5.9-2-5.9a4 4 0 0 0-2.5-2.5l-5.9-2 5.9-2A4 4 0 0 0 10 8.1z"/></svg>'
  // 页面引用行的链接图标（线性、跟 SPARK 同一套描边风格；不用 emoji 免得彩色方块）
  const WB_LINK_ICO = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1-1"/></svg>'
  const ICO = {
    link: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 15l6-6"/><path d="M11 6l1-1a4 4 0 0 1 6 6l-1 1"/><path d="M13 18l-1 1a4 4 0 0 1-6-6l1-1"/></svg>',
    copy: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/></svg>',
    refresh: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>',
    eye: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
    external: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
    plus: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    compose: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.6 3.4a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  }

  let wbMenu = null

  function scrollBottom() {
    if (!native) return
    native.msgs.scrollTop = native.msgs.scrollHeight
  }
  function refreshHero() {
    if (!native) return
    // 有消息 / 正在输入 → 收掉空态标题（和 Gemini 首页一致：一落字就收起大标题）
    const hide = native.flow.children.length > 0 || !!native.input.value.trim()
    native.root.classList.toggle('has-msgs', hide)
  }

  // ---- 发送键 / 停止键：同一个圆按钮（2026-11-11 yanhao 要求）----
  // 以前生成期间它是 `disabled` 的灰键——用户看得见「卡住了」却没有任何办法中断，
  // 只能等看门狗 260 秒。现在它按状态互换：空闲 = ↑ 发送，生成中 = ■ 停止。
  const ICON_SEND = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>'
  const ICON_STOP = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.6"/></svg>'
  function renderSendBtn() {
    if (!native) return
    const busy = !!busyEngine
    native.send.classList.toggle('stop', busy)
    native.send.title = busy ? '停止生成' : '发送'
    native.send.setAttribute('aria-label', busy ? '停止生成' : '发送')
    native.send.innerHTML = busy ? ICON_STOP : ICON_SEND
  }

  function setBusy(eng, on) {
    busyEngine = on ? eng : (busyEngine === eng ? null : busyEngine)
    if (!native) return
    native.model.classList.toggle('busy', !!busyEngine)
    renderSendBtn()
  }

  // 停止生成（2026-11-11）：一条请求 = 一个 token，`stopped` 是所有中断点的唯一信号。
  // dsh / 网关的主进程请求本身没法真的 abort（IPC 是一次性 promise，fetch 也没有取消
  // 通道），但**结果回来时没人接收就等于停了**；网页引擎靠 sendWeb 轮询里的
  // `activeReq.stopped` 退出。UI 侧由 domFrozen 兜底：停止之后任何迟到的写入都不生效。
  let activeReq = null
  let activeAi = null
  let domFrozen = false

  const stopReason = () => Object.assign(new Error('已停止生成'), { wbStopped: true })

  function makeToken() {
    const t = { stopped: false, _iv: null }
    t.wait = new Promise((_res, rej) => {
      t._rej = rej
      t._iv = setInterval(() => {
        if (!t.stopped) return
        clearInterval(t._iv); t._iv = null
        rej(stopReason())
      }, 120)
    })
    t.wait.catch(() => {})   // 没人 race 时别变成未处理的拒绝
    return t
  }
  function releaseToken(t) { if (t && t._iv) { clearInterval(t._iv); t._iv = null } }

  function markStopped(aiRow) {
    if (!aiRow) return
    aiRow.row.classList.remove('thinking')
    // 还在「正在思考」阶段就被停 → 把那块占位换掉，否则会留着三个一直呼吸的点
    const think = aiRow.body.querySelector('.wb-think')
    if (think) think.remove()
    const caret = aiRow.body.querySelector('.wb-caret')
    if (caret) caret.remove()
    if (aiRow.body.querySelector('.wb-stopped')) return
    const s = document.createElement('span')
    s.className = 'wb-stopped'
    s.textContent = '已停止'
    aiRow.body.appendChild(s)
    scrollBottom()
  }

  function stopGeneration() {
    const eng = busyEngine
    if (!eng) return
    const req = activeReq
    if (req) req.stopped = true
    clearTimeout(busyTimer); busyTimer = null
    markStopped(activeAi)
    domFrozen = true          // 之后 sendWeb / dsh / 网关迟到的写入一律丢弃
    activeReq = null
    if (liveAct && liveAct.state === 'running') liveAct.fail('已停止')
    setBusy(eng, false)
  }

  // 消息：user = 右对齐浅灰气泡；ai = 无气泡铺满 + spark 图标（Gemini 的读法）
  // quote（可选）= 这条消息引用了哪段网页文字：气泡里先摆一段竖线引用，再写问题
  function addMsg(role, text, attaches, quote) {
    const row = document.createElement('div')
    row.className = 'wb-row ' + role
    const body = document.createElement('div')
    body.className = role === 'user' ? 'wb-bubble' : 'wb-body'
    if (quote && quote.text) {
      const q = document.createElement('div')
      q.className = 'wb-quote-msg'
      q.textContent = '“' + quote.text.replace(/\s+/g, ' ').trim() + '”'
      body.appendChild(q)
    }
    if (attaches && attaches.length) {
      const tabs = ctx.getTabs() || []
      // 页面引用做成一行小灰标签（不是 emoji + <br>：那样每条消息都多出一条空行，
      // 气泡高度虚高，也是之前「割裂」观感的一部分）
      const ctxLine = document.createElement('div')
      ctxLine.className = 'wb-ctx'
      for (const id of attaches) {
        const t = tabs.find(x => x.id === id)
        if (!t) continue
        const chip = document.createElement('span')
        chip.className = 'wb-att'
        chip.innerHTML = WB_LINK_ICO
        const lbl = document.createElement('span')
        lbl.textContent = t.title || t.url || '标签页'
        chip.appendChild(lbl)
        ctxLine.appendChild(chip)
      }
      if (ctxLine.children.length) body.appendChild(ctxLine)
    }
    if (text) body.appendChild(mdRender(text))
    if (role === 'user') {
      row.appendChild(body)
    } else {
      const sp = document.createElement('div')
      sp.className = 'wb-spark'
      sp.innerHTML = SPARK
      row.append(sp, body)
    }
    native.flow.appendChild(row)
    refreshHero()
    scrollBottom()
    return { row, body }
  }
  function setAiText(aiRow, text, streaming) {
    if (domFrozen) return
    aiRow.row.classList.remove('thinking')
    aiRow.body.innerHTML = ''
    aiRow.body.appendChild(mdRender(text))
    if (streaming) {
      const caret = document.createElement('span')
      caret.className = 'wb-caret'
      aiRow.body.appendChild(caret)
    }
    scrollBottom()
  }
  // 「正在思考」占位（2026-11-11 yanhao：用户感知不到模型在跑）。
  // 发出去到第一段正文落地之间，两个引擎的间隔完全不同：网关 0.3 秒就吐第一个分片，
  // 网页引擎要等站点自己把答案写完（几秒到几十秒），dsh 是整段一次性返回。这段空白
  // 以前就是一个空白的 ai 行——看起来像坏了。所以落一个呼吸点 + 一句「正在思考」，
  // 第一段正文一到（setAiText）就自动被清掉。
  function setThinking(aiRow) {
    if (!aiRow || domFrozen) return
    aiRow.row.classList.add('thinking')
    aiRow.body.innerHTML = ''
    const box = document.createElement('span')
    box.className = 'wb-think'
    const dots = document.createElement('span')
    dots.className = 'wb-think-dots'
    dots.innerHTML = '<i></i><i></i><i></i>'
    const lbl = document.createElement('span')
    lbl.className = 'wb-think-lbl'
    lbl.textContent = '正在思考'
    box.append(dots, lbl)
    aiRow.body.appendChild(box)
    scrollBottom()
  }

  function aiErr(aiRow, msg) {
    if (domFrozen) return
    aiRow.row.classList.remove('thinking')
    setAiText(aiRow, '')
    const e = document.createElement('span')
    e.className = 'wb-err'
    e.textContent = '⚠ ' + msg
    aiRow.body.appendChild(e)
  }

  // ---- 浮层菜单（+ 与模型共用；fixed 挂 body，z 走 --z-float）----
  function ensureMenu() {
    if (wbMenu) return wbMenu
    wbMenu = document.createElement('div')
    wbMenu.id = 'wb-menu'
    document.body.appendChild(wbMenu)
    const onDown = (e) => {
      if (!wbMenu || !wbMenu.classList.contains('open')) return
      if (wbMenu.contains(e.target)) return
      if (e.target.closest && e.target.closest('.wb-model, .wb-ctxpill')) return
      closeMenu()
    }
    const onResize = () => closeMenu()
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('resize', onResize)
    // 菜单是插件自己的浮层：停用时随 wbMenu 一起撤。不登记的话，启停几次就叠几套监听
    if (ctx && ctx.onDispose) ctx.onDispose(() => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('resize', onResize)
    })
    return wbMenu
  }
  function closeMenu() { if (wbMenu) wbMenu.classList.remove('open') }
  function openMenu(items, anchor) {
    const m = ensureMenu()
    m.innerHTML = ''
    for (const it of items) {
      if (it.sep) { const d = document.createElement('div'); d.className = 'wb-sep'; m.appendChild(d); continue }
      if (it.head) { const h = document.createElement('div'); h.className = 'wb-menu-h'; h.textContent = it.head; m.appendChild(h); continue }
      const b = document.createElement('button')
      const ico = document.createElement('span'); ico.className = 'ico'; ico.innerHTML = it.icon || ''
      const lab = document.createElement('span'); lab.textContent = it.label
      b.append(ico, lab)
      if (it.check) { const c = document.createElement('span'); c.className = 'chk'; c.textContent = '✓'; b.appendChild(c) }
      b.onclick = () => { closeMenu(); if (it.run) it.run() }
      m.appendChild(b)
    }
    m.classList.add('open')
    const r = anchor.getBoundingClientRect()
    const mw = m.offsetWidth, mh = m.offsetHeight
    const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - mw - 8))
    let top = r.top - mh - 8
    if (top < 8) top = Math.min(r.bottom + 8, Math.max(8, window.innerHeight - mh - 8))
    m.style.left = left + 'px'
    m.style.top = top + 'px'
  }

  function engDot(e) {
    const c = e.kind === 'web' ? '#4285f4' : (e.kind === 'api' ? '#34c759' : '#1d1d1f')
    return '<span style="width:7px;height:7px;border-radius:50%;display:block;background:' + c + '"></span>'
  }

  // ---- 模型下拉：**只做一件事 —— 选模型**（2026-10-22 yanhao 定稿）----
  // 清单完全来自设置页，别在这里硬编码任何模型；条目顺序 = 设置里的顺序。
  function renderModel() {
    if (!native) return
    const list = engineList()
    const eng = list.find(e => e.id === curEngine) || list[0] || null
    native.modelLabel.textContent = eng ? eng.name : '没有模型'
    native.model.title = eng ? ('当前模型：' + eng.name + ' · 点击切换') : '设置 → AI 工作台 里添加模型'
    native.model.classList.toggle('busy', !!busyEngine)
  }
  function openModelMenu() {
    const list = engineList()
    if (!list.length) { ctx.notify('还没有模型 · 到 设置 → AI 工作台 里添加'); return }
    const cur = list.find(e => e.id === curEngine) || null
    const items = [{ head: '选择模型' }]
    for (const e of list) {
      // 这里只做一件事：选这一次用哪个。**「默认模型」不在这里**——那是「下次打开落在哪」，
      // 设置 · AI 工作台里已有完整的单选 + 徽标，面板再摆一套等于同一个开关说两遍
      // （2026-11-11 yanhao 明确要求删掉）。
      items.push({
        label: e.name,
        icon: engDot(e),
        check: e.id === curEngine,
        run: () => setEngine(e.id),
      })
    }
    openMenu(items, native.model)
  }

  // 共享胶囊点开：所有打开的标签一键勾选增减（可多选，不关闭菜单）
  function openBindMenu() {
    if (!pillOn()) { ctx.notify('共享胶囊已关闭 · 到 设置 → AI 工作台 里打开'); return }
    const tabs = (ctx.getTabs() || []).filter(t => !t.unloaded)
    if (!tabs.length) { ctx.notify('没有打开的标签'); return }
    const items = [{ head: '共享给 AI 的标签页' }]
    for (const t of tabs.slice(0, 12)) {
      const on = bindings.includes(t.id)
      items.push({
        label: (t.title || t.url || '标签页').slice(0, 34),
        icon: '<span style="width:7px;height:7px;border-radius:50%;display:block;background:' + (on ? '#34c759' : 'var(--ol-line-strong)') + '"></span>',
        check: on,
        keep: true,
        run: () => {
          if (on) unbindTab(t.id); else bindTab(t.id)
          renderShare()
          openBindMenu()   // 重开菜单：勾选状态即时刷新，可以连着点几个
        },
      })
    }
    if (bindings.length) {
      items.push({ sep: true })
      items.push({
        label: '全部取消共享', icon: ICO.link, run: () => { bindings = []; saveBindings(); renderShare() },
      })
    }
    openMenu(items, native.ctxPill)
  }

  function clearChat() {
    if (!curEngine) return
    const all = chatStore()
    all[curEngine] = []
    try { localStorage.setItem(CHAT_LS, JSON.stringify(all)) } catch (_e) {}
    renderHistory()
    if (native) native.input.focus()
  }

  function renderHistory() {
    if (!native) return
    native.flow.innerHTML = ''     // 只清内容层：外层的自绘滚动条不能被一起清掉
    for (const m of chatOf(curEngine)) addMsg(m.role, m.text, m.attaches, m.quote)
    refreshHero()
    scrollBottom()
  }

  // 切模型：id 必须还在「可见清单」里；不在（被删/被隐藏）就回落到默认模型 → 第一个
  function setEngine(id) {
    const list = engineList()
    const eng = list.find(e => e.id === id) || list.find(e => e.isDefault) || list[0] || null
    curEngine = eng ? eng.id : null
    ctx.storage.set('engine', curEngine)
    renderModel()
    renderHistory()
    // 网页模型：先把它的引擎室 webview 备好（共享登录态），发送时直接驱动
    if (eng && eng.kind === 'web' && eng.url) ensureSlot({ id: eng.itemId, url: eng.url })
  }

  // 设置页改可见性 / 默认模型（订阅式设置：每条模型是一个"订阅项"）
  function writeList(next) {
    try { localStorage.setItem(LS_LIST, JSON.stringify(next)) } catch (_e) {}
    ctx.storage.set('listRev', Date.now())
    if (native) renderModel()
  }
  function setVisible(itemId, on) {
    const list = readList().map(w => w.id === itemId ? { ...w, visible: !!on } : w)
    writeList(list)
  }
  function setDefault(itemId) {
    const list = readList().map(w => ({ ...w, isDefault: w.id === itemId }))
    writeList(list)
  }

  // ---- 三引擎发送 ----
  async function sendDsh(text, aiRow) {
    const blk = await ctxBlockForPrompt()
    const r = await window.shellBridge.dshAsk(blk ? blk + text : text)
    if (r && r.ok) {
      setAiText(aiRow, r.answer, false)
      chatPush('dsh', { role: 'ai', text: r.answer, ts: Date.now() })
      if (liveAct) liveAct.done('已生成 ' + r.answer.length + ' 字')
    } else {
      aiErr(aiRow, (r && r.error) || 'dsh 无响应')
      if (liveAct) liveAct.fail((r && r.error) || 'dsh 无响应')
    }
  }

  async function sendGw(text, aiRow) {
    const ctxBlock = await ctxBlockForPrompt()
    // 坑（2026-10-22 抓请求体才发现）：sendMessage 在调这里**之前**已经把本轮问题
    // chatPush 进历史，所以 chatOf('gw') 末尾就是当前这句。直接 slice(-12) 会把问题
    // 以两条连续 user 消息发出去（token 浪费 + 模型可能当作重复追问）。
    // 这里把末尾那条「与当前问题同文的 user」摘掉，问题只由下面的 push 提供一次。
    const hist = chatOf('gw').slice()
    const last = hist[hist.length - 1]
    if (last && last.role === 'user' && last.text === text) hist.pop()
    const history = hist.slice(-12).map(m => ({ role: m.role === 'ai' ? 'assistant' : 'user', content: m.text }))
    const messages = []
    if (ctxBlock) messages.push({ role: 'user', content: ctxBlock + '（以上为自动附上的页面上下文，无需复述）' })
    messages.push(...history)
    messages.push({ role: 'user', content: text })
    let acc = ''
    let done = false
    const wrapChunk = (delta) => {
      if (done) return
      acc += delta
      if (gwSink === aiRow) setAiText(aiRow, acc, true)
      // 岛上的字数每 400ms 刷一次：分片是毫秒级的，每个分片都写 DOM 等于让岛一直重排
      if (liveAct && Date.now() - liveTick > 400) {
        liveTick = Date.now()
        liveAct.update({ detail: liveName + ' · 已生成 ' + acc.length + ' 字' })
      }
    }
    const wrapDone = (info) => {
      if (done) return
      done = true
      native._gwChunkHandlers.delete(wrapChunk)
      native._gwDoneHandlers.delete(wrapDone)
      if (info && info.ok) {
        if (gwSink === aiRow) gwSink = null
        setAiText(aiRow, acc, false)
        if (acc) chatPush('gw', { role: 'ai', text: acc, ts: Date.now() })
        if (liveAct) liveAct.done('已生成 ' + acc.length + ' 字')
      } else {
        aiErr(aiRow, (info && info.error) || '网关无响应')
        if (liveAct) liveAct.fail((info && info.error) || '网关无响应')
      }
    }
    gwSink = aiRow
    native._gwChunkHandlers.add(wrapChunk)
    native._gwDoneHandlers.add(wrapDone)
    window.shellBridge.gwChat({ messages })
  }

  // ===== 网页模型驱动脚本（fill / send / scrape 三段，按 adapter 取表）=====
  // gemini = 逐站点验证过的适配器；generic = 通用兜底（INPUT_SELECTORS + 猜发送键 + assistant 节点）
  // 发送按钮：Gemini 的发送键只在编辑器**有内容时**才存在（空输入框时整页 40 个 button 里
  // 一个 aria-label="发送" 都没有），所以这里必须给出「现在到底为什么找不到」的具体原因，
  // 否则报错只会是一句无用的「可能还没适配」（2026-11-09）。
  const JS_GEMINI_SEND_BTN =
    '(function(){' +
    'var all=[].slice.call(document.querySelectorAll("button"));' +
    'var vis=all.filter(function(b){return b.getClientRects().length});' +
    // 先按语义找：中文「发送」/ 英文 send，取 aria-label、title、data-testid、文本四处之一
    'var hit=vis.find(function(b){var l=(b.getAttribute("aria-label")||"")+" "+(b.getAttribute("title")||"")+" "+(b.getAttribute("data-testid")||"");return /发送|send/i.test(l)});' +
    // 兜底：正在生成时键会变成「停止」，说明上一条还没结束 —— 单独报出来，别当适配失败
    'var busy=vis.some(function(b){return /停止|stop/i.test(b.getAttribute("aria-label")||"")});' +
    'if(!hit)return{ok:false,why:busy?"still-busy":"no-send-btn",total:all.length,visible:vis.length};' +
    'if(hit.disabled)return{ok:false,why:"send-disabled"};' +
    'var r=hit.getBoundingClientRect();' +
    'return{ok:true,x:r.left+r.width/2,y:r.top+r.height/2}})()'

  function jsGeminiFill(text) {
    // 注意：**只 stringify 一次**。旧版写的是 JSON.stringify(json)，等于把已带引号的 JSON
    // 字符串再包一层引号，插进编辑器就变成「"你好世界"」——用户提问里凭空多一对引号。
    // 2026-11-09 复现并修正。
    const json = JSON.stringify(text)
    // 2026-11-18：**优先调 Quill 自己的 API**。原来只用 execCommand，那是「改 DOM」而不是
    // 「改数据模型」——两者会分叉。实测过一次极端状态：Quill 模型里 5541 字、DOM 里只剩
    // 18 字，于是页面看起来是空的、发送键却是灰的（框架认为输入有问题）。
    // Quill 实例在 `.ql-container.__quill`（也在 `rich-textarea.__quill`），
    // `.ql-editor` 上只有 `__blot`，别找错地方。
    return '(function(){try{' +
      'const el=document.querySelector(".ql-editor[contenteditable=true]");' +
      'if(!el)return{ok:false,why:"no-editor"};' +
      'var q=null;' +
      'try{var c=el.closest(".ql-container")||document.querySelector(".ql-container");' +
      'if(c&&c.__quill)q=c.__quill}catch(_e){}' +
      'if(!q){try{var rt=document.querySelector("rich-textarea");' +
      'if(rt&&rt.__quill)q=rt.__quill}catch(_e){}}' +
      'if(q&&typeof q.setText==="function"){' +
      'try{' +
      'q.setText(' + json + ');' +
      'if(typeof q.setSelection==="function"&&typeof q.getLength==="function"){' +
      'try{q.setSelection(q.getLength()-1,0)}catch(_e){}}' +
      'el.focus();' +
      'var got=typeof q.getText==="function"?String(q.getText()):"";' +
      // 模型读回来是权威答案：写进去了才算真的写进去
      'if(got.indexOf(String(' + json + ').slice(0,12))>=0||got.length>1){return{ok:true,via:"quill",modelLen:got.length}}' +
      '}catch(e1){try{return{ok:false,why:"quill:"+e1.message}}catch(_e){}}' +
      '}' +
      // 拿不到实例 / 实例调用失败 → 回落到老的 execCommand 路径（不追求完美，只求别更差）
      'el.focus();' +
      'document.execCommand("selectAll",false,null);' +
      'document.execCommand("delete",false,null);' +
      'document.execCommand("insertText",false,' + json + ');' +
      'el.dispatchEvent(new Event("input",{bubbles:true}));' +
      'return{ok:true,via:"execCommand"}' +
      '}catch(e){return{ok:false,why:"err:"+e.message}}})()'
  }

  // 抓回复。**不能只用 innerText**：webview 停在屏外（left:-9999px）或 visibility:hidden 时
  // Chrome 不做布局，innerText 直接返回空串，而 textContent 照样完整（2026-11-09 实测
  // 同一条回复 innerText 长度 8 / textContent 长度 85）。引擎室现在永远在屏外，所以
  // 主口径必须是 textContent。
  // 只取 .markdown 正文，并剔掉尾部的 follow-up 追问建议（那是按钮文字，不是回答的一部分）。
  // Gemini 抓取。选择器必须是「按轮次增长」的容器，count 才能当新回答的判据。
  // 2026-11-09 实测：Gemini 改版后页面里**已经没有** model-response / message-content，
  // 每一轮的结构是 .conversation-container > user-query + .response-container(.markdown)。
  // 所以首选 .response-container（每答一轮加一个），旧选择器降级成兜底。
  // 判据必须是 busy（「停止回答」按钮在不在）+ 正文文本，而不是「节点数变多」：
  // 2026-11-09 实测 Gemini 一轮对话从头到尾都只有 1 个 .response-container，
  // 生成中 .markdown 还不存在（文本只在完成时才落地），所以数节点、比文本长度
  // 都会得出「没有新回答」的错误结论。
  const JS_SCRAPE_STRIP = 'follow-up, message-actions, .response-footer, .response-footer-container, .buttons-container, .response-container-footer, mat-icon, button'

  // 抓最后一条回答的正文 + 站点是否还在生成。
  // **两个坑，2026-11-09 都实测踩过**：
  // ① 不能用「节点数变多」判断新回答 —— Gemini 从头到尾只有一个 .response-container，
  //    且生成期间 .markdown 根本不存在（文本在完成时才一次性落地）。
  // ② 不能用「给旧节点打标记、只认没标记的」—— Angular 复用同一个 DOM 节点，
  //    标记会一直留着，于是永远等不到「新」节点。
  // 唯一可靠的信号是「停止回答」按钮：生成中是它的 aria-label，结束变回「发送」。
  // 所以 sendWeb 按 busy 由 true→false 的边沿 + 正文非空来收尾（见上面的轮询）。
  const JS_SCRAPE_ANSWER =
    '(function(){' +
    'var STRIP=' + JSON.stringify(JS_SCRAPE_STRIP) + ';' +
    'var busy=[].slice.call(document.querySelectorAll("button")).some(function(b){var l=b.getAttribute("aria-label")||"";return /停止|stop/i.test(l)});' +
    'var all=[].slice.call(document.querySelectorAll(".response-container"));' +
    'if(!all.length)all=[].slice.call(document.querySelectorAll("model-response, .model-response, message-content"));' +
    'if(!all.length)return{text:"",count:0,busy:busy};' +
    'var last=all[all.length-1];' +
    'var md=last.querySelector(".markdown")||last.querySelector(".model-response-text");' +
    'if(!md)return{text:"",count:all.length,busy:busy};' +
    'var clone=md.cloneNode(true);' +
    '[].slice.call(clone.querySelectorAll(STRIP)).forEach(function(n){if(n.parentNode)n.parentNode.removeChild(n)});' +
    'var t=(clone.textContent||"").replace(/\\u00a0/g," ").replace(/[ \\t]+/g," ").replace(/\\n{3,}/g,"\\n\\n").trim();' +
    'return{text:t,count:all.length,busy:busy}})()'
  const JS_GEMINI_SCRAPE = JS_SCRAPE_ANSWER

  // 通用填充：textarea / input 走原生 value setter（React 受控组件才认），contenteditable 走
  // 「先找框架自己的编辑器实例，找不到再 execCommand」（2026-11-18）。
  // 为什么加前一半：contenteditable 站点几乎都是 ProseMirror / Lexical / Quill 这类编辑器，
  // 光改 DOM 会让「页面显示的内容」与「框架认为的内容」分叉。ProseMirror 的实例挂在
  // 编辑器 DOM 的 `pmViewDesc`（新版）或 `.ProseMirror` 自身的 `pmViewDesc.spec` 链上，
  // 但各版本路径不同 —— 所以这里**从 DOM 反查**：拿 view 之后走 `state.doc` 与 dispatch，
  // 这才是编辑器认可的一次输入。取不到就老实回落 execCommand，不冒险。
  function jsGenericFill(text) {
    return '(function(){try{var sels=' + JSON.stringify(INPUT_SELECTORS) + ';var el=null;' +
      'for(var i=0;i<sels.length;i++){var c=document.querySelector(sels[i]);' +
      'if(c&&c.getClientRects().length){el=c;break}}' +
      'if(!el)return{ok:false,why:"no-editor"};' +
      'el.focus();' +
      'if(el.tagName==="TEXTAREA"||el.tagName==="INPUT"){' +
      'var proto=el.tagName==="TEXTAREA"?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;' +
      'var d=Object.getOwnPropertyDescriptor(proto,"value");d.set.call(el,' + JSON.stringify(text) + ')}' +
      'else{' +
      // ① ProseMirror：任何挂在上面的 view 都能通过 pmViewDesc 找到；找不到就跳过这一档
      'var donePM=false;' +
      'try{' +
      'var v=null;' +
      'for(var n=el;n;n=n.parentElement){' +
      'if(n.pmViewDesc&&n.pmViewDesc.node&&n.pmViewDesc.node.type){v=n.pmViewDesc;break}' +
      'if(n.classList&&n.classList.contains("ProseMirror")&&n.pmViewDesc){v=n.pmViewDesc;break}' +
      '}' +
      // 有些版本把 view 放在 DOM 的 editorView 属性上
      'if(!v&&el.editorView)v={editor:el.editorView};' +
      'var view=v&&(v.editor||v.view||v);' +
      'if(view&&view.state&&view.dispatch&&typeof view.dispatch==="function"){' +
      'var doc=view.state.doc;' +
      'var tr=view.state.tr.replaceWith(0,doc.content.size,' +
      'view.state.schema.text(String(' + JSON.stringify(text) + ')));' +
      'view.dispatch(tr);' +
      'donePM=true' +
      '}' +
      '}catch(_pm){}' +
      'if(!donePM){' +
      'document.execCommand("selectAll",false,null);' +
      'document.execCommand("insertText",false,' + JSON.stringify(text) + ')' +
      '}' +
      '}' +
      'el.dispatchEvent(new Event("input",{bubbles:true}));' +
      'return{ok:true}}catch(e){return{ok:false,why:"err:"+e.message}}})()'
  }

  const JS_GENERIC_SEND_BTN =
    '(function(){var bs=[].slice.call(document.querySelectorAll("button")).filter(function(b){return b.getClientRects().length&&!b.disabled});' +
    'var b=bs.find(function(x){var l=(x.getAttribute("aria-label")||"")+" "+(x.getAttribute("data-testid")||"")+" "+(x.textContent||"");' +
    'return /send|发送|submit/i.test(l)});' +
    'if(!b)return{ok:false,why:"no-send-btn"};var r=b.getBoundingClientRect();' +
    'return{ok:true,x:r.left+r.width/2,y:r.top+r.height/2}})()'

  // 通用抓取（2026-11-11 重做）：**每个站点一套 DOM 契约，不能拿 Gemini 那套去套别人**。
  // 旧版把 JS_GENERIC_SCRAPE 直接指向 JS_SCRAPE_ANSWER，等于假设「所有网页模型都长成 Gemini」。
  // 实测代价：ChatGPT 页面里 .response-container / model-response / .model-response /
  // message-content **全部为 0**，于是抓取恒返回 {text:'',count:0}，一轮问完既没有正文
  // 也没有判据，用户看到的就是「发出去了，什么也没有」（2026-11-11 实测确认）。
  // 现在的策略是**按优先级依次试**，前一级选到东西就不再往下试：
  //   1. [class*=MarkdownRoot] —— ChatGPT 的正文容器（class 带哈希后缀，只能模糊匹配）
  //      ⚠ 它同时装用户消息（同一棵子树），必须排除祖先 class 含 user-message 的节点
  //   2. [data-message-author-role=assistant] —— ChatGPT 旧版结构，很多镜像站仍在用
  //   3. article —— 「每个轮次一个 article」的通用约定
  //   4. model-response / .model-response / .response-container —— Gemini 与仿 Gemini 的站点
  //   5. message-content —— 最后一档兜底
  // 仍然只能用 textContent：引擎室常驻屏外，innerText 在无布局时是空串（见上面 Gemini 段）。
  const JS_GENERIC_SCRAPE =
    '(function(){' +
    'var STRIP=' + JSON.stringify(JS_SCRAPE_STRIP + ', blockquote') + ';' +
    'var busy=[].slice.call(document.querySelectorAll("button")).some(function(b){var l=b.getAttribute("aria-label")||"";return /停止|stop/i.test(l)});' +
    // 用户消息判定：往上爬祖先，class 里含 user-message 的就属于提问侧（ChatGPT 实测 9 个）
    'function inUser(n){for(var p=n;p;p=p.parentElement){var c=p.className;' +
    'if(typeof c==="string"&&/user-message/i.test(c))return true}return false}' +
    'var cands=[[".MarkdownRoot",1],["[data-message-author-role=assistant]",0],' +
    '["article",0],["model-response, .model-response, .response-container",0],["message-content",0]];' +
    'var all=[];' +
    'for(var i=0;i<cands.length;i++){' +
    'var sel=cands[i][0]===".MarkdownRoot"?"[class*=MarkdownRoot]":cands[i][0];' +
    'var hit=[].slice.call(document.querySelectorAll(sel));' +
    'if(cands[i][1])hit=hit.filter(function(n){return !inUser(n)});' +
    'if(hit.length){all=hit;break}' +
    '}' +
    'if(!all.length)return{text:"",count:0,busy:busy,reason:"no-container"};' +
    'var last=all[all.length-1];' +
    // 命中的本身可能就是正文节点（MarkdownRoot / article 常常就是），否则往里找一个
    'var md=/MarkdownRoot/.test(last.className||"")?last:' +
    '(last.querySelector("[class*=MarkdownRoot]")||last.querySelector(".markdown")||' +
    'last.querySelector(".model-response-text")||last);' +
    'var clone=md.cloneNode(true);' +
    '[].slice.call(clone.querySelectorAll(STRIP)).forEach(function(n){if(n.parentNode)n.parentNode.removeChild(n)});' +
    'var t=(clone.textContent||"").replace(/\\u00a0/g," ").replace(/[ \\t]+/g," ").replace(/\\n{3,}/g,"\\n\\n").trim();' +
    'return{text:t,count:all.length,busy:busy}})()'

  function webScripts(adapter) {    if (adapter === 'gemini') return { fill: jsGeminiFill, send: JS_GEMINI_SEND_BTN, scrape: JS_GEMINI_SCRAPE }
    return { fill: jsGenericFill, send: JS_GENERIC_SEND_BTN, scrape: JS_GENERIC_SCRAPE }
  }

  // 引擎室「不被后台节流」（2026-11-11 重做；推翻 2026-11-10 的 waitGuestVisible）。
  //
  // 失效的那版在做什么：发送前轮询 guest 的 document.visibilityState，等它变 visible，
  // 超时 6 秒就抛「网页引擎没有回到前台 · 点一下 OpenLoom 窗口再试」。两个问题：
  //  ① **判据本身是错的**。2026-11-11 逐项实测：窗口被遮挡时屏外 guest 自报的
  //     visibilityState 依旧是 visible（五个 slot 全 visible），所以那个循环永远第一时间
  //     返回 true，其实什么也没等到；而真正停摆的信号（rAF 不回调）它根本看不见。
  //  ② **它在治症状**。屏外是引擎室的常态，不是异常；「等它回到前台」等于把常驻布局
  //     交给用户的一次点击去修 —— 用户否决的正是这一点。
  //
  // 真正的机理：Chromium 对不在可见窗口区域里的 webContents 做后台节流（background
  // throttling）—— 计时器降频、**渲染管线停摆**（rAF 永不回调、样式与布局不落地）。
  // 于是出现最迷惑的故障：execCommand 填字成功、CDP 点击送达、「停止回答」按钮也冒出来，
  // 但 .markdown 永远不落地，轮询白跑满 210 秒才报「未抓到回复」。
  //
  // 现在从源头消除前提：引擎室一挂上 DOM 就把它从节流里摘出来（主进程 wc-unthrottle →
  // setBackgroundThrottling(false) + Page.setWebLifecycleState('active')）。
  // 关键证据（2026-11-11 实测）：**这个开关是运行期生效的** —— 对已经存在的屏外 webview
  // 调完之后 rAF 立刻从 raf-STALLED 变成 raf-fired，不需要重建 webview、不需要动窗口焦点。
  // 所以既没有等待、也没有提示、更没有「点一下窗口」：用户根本不需要知道有这回事。
  async function unthrottleSlot(s) {
    if (!s || !s.wv) return false
    if (s.unthrottled) return true
    if (!ctx || !ctx.unthrottle) return false      // 老宿主没有这条通道：退回原样，不抛
    let wcId = null
    try { wcId = s.wv.getWebContentsId() } catch (_e) { return false }   // 还没 attach
    if (wcId == null) return false
    const r = await ctx.unthrottle(wcId).catch(() => null)
    if (!r || !r.ok) return false
    s.unthrottled = true
    return true
  }

  // 网页模型首次使用时 webview 可能还在加载：等 dom-ready（超时也继续，交给后面报错）
  async function waitSlotLoaded(s, ms) {
    if (!s || s.ready) return
    await new Promise((res) => {
      let done = false
      const fin = () => {
        if (done) return
        done = true
        try { s.wv.removeEventListener('dom-ready', fin) } catch (_e) {}
        res()
      }
      try { s.wv.addEventListener('dom-ready', fin) } catch (_e) { fin() }
      setTimeout(fin, ms || 12000)
    })
  }

  // 这一轮是否已经被放弃（2026-11-11）：用户点了停止，或看门狗到点放手。
  // 两个信号都要读 —— stopGeneration 会先置 req.stopped 再把 activeReq 清成 null，
  // 只看 activeReq 会在清空之后漏判；domFrozen 是那一刻留下的持久痕迹，不会回落。
  // 只读、不声明同名变量：取消权归宿主（sendMessage / stopGeneration），插件只让路。
  function sendAborted() {
    if (domFrozen) return true
    try { return !!(typeof activeReq !== 'undefined' && activeReq && activeReq.stopped) } catch (_e) { return false }
  }

  // 网页模型发送：备好引擎室 webview → 填问题 → 真实点击发送 → 轮询抓回复
  // 引擎室**永远停在屏外**（ensureSlot 造的 -9999px + visibility:visible + opacity:0）。
  // 以前为了让 sendInputEvent 点得进去，这里必须把 webview 临时摆到面板位置上、盖一层
  // 「引擎转接中…」遮罩、结束再收回去 —— 用户看到的就是一个不属于对话框的东西。现在
  // 点击走 CDP（realClick → ctx.cdpClick），屏外照样送达，整段摆位与遮罩都删了（2026-11-09）。
  // 仍然保留 focusWindow()：窗口不在前台时 guest 也收不到输入事件（2026-11-09 实测
  // 「同一段代码，窗口失焦就跑不动、点完静默无反应」）。用户此刻正在面板里敲回车，
  // 窗口本来就该在前台，这一次聚焦不会打断他。
  // 旁听这一轮的提交请求（2026-11-18）。返回一个「这一轮的观察窗」：
  //   window.waitStart(ms)              → 提交请求出现了没有（「到底有没有发出去」的确定答案）
  //   window.waitDone(id, ms, quietMs)  → 那条请求安静下来了没有（end / quiet / failed）
  //   window.stop()                     → 摘掉监听与旁听，不留下悬挂的 IPC
  // 全部是**被动观察**：不拦截、不改写、不在页面里注入任何东西。match 用的是端点路径特征，
  // 站点换域名不会失效；换路径才会失效 —— 那时 waitStart 超时，插件退回原来的 DOM 判据，
  // 用户看到的仍然是结果，只是慢一点。三件事各有一个确定的答案：
  //   · 「发出去了没有」→ 有没有 start 事件
  //   · 「还在出字没有」→ dataReceived 的最后一拍距今多久（**流式响应唯一可靠的信号**）
  //   · 「回答完了没有」→ 数据静默超过 quietMs，或响应已被标记结束
  // 它不解析正文（那是 DOM 与 sseText 的事），只负责把「什么时候该停」说清楚。
  // 装不上就返回 null，调用方老实走 DOM 判据 —— 这是降级，不是失败。
  function watchNet(s, adapter, cfg) {
    const hint = netHintOf(adapter, cfg)
    if (!hint || !ctx.netWatch || !s || !s.wv) return null
    let wcId = 0
    try { wcId = s.wv.getWebContentsId() } catch (_e) { return null }
    if (!wcId) return null
    const order = []            // 按出现顺序的 requestId
    const st = new Map()        // requestId -> {url,at,bytes,chunks,lastDataAt,body,over,failed}
    const waiters = new Set()
    const wake = () => { for (const f of [...waiters]) { try { f() } catch (_e) {} } }
    let off = null
    try {
      off = ctx.onNetEvent((p) => {
        if (!p || p.wcId !== wcId) return
        const id = p.requestId
        if (p.kind === 'start') {
          if (!st.has(id)) order.push(id)
          st.set(id, { url: p.url || '', at: Date.now(), bytes: 0, chunks: 0, lastDataAt: 0, body: null, over: false, failed: '' })
        } else if (p.kind === 'data') {
          const e = st.get(id)
          if (e) { e.bytes = p.bytes || e.bytes; e.chunks = p.chunks || e.chunks; e.lastDataAt = Date.now() }
        } else if (p.kind === 'end') {
          const e = st.get(id)
          if (e) { e.body = p.body || ''; e.over = true; if (!e.lastDataAt) e.lastDataAt = Date.now() }
        } else if (p.kind === 'failed') {
          const e = st.get(id)
          if (e) { e.failed = p.error || 'failed' }
        } else return
        wake()
      })
    } catch (_e) { off = null }
    const ready = ctx.netWatch(wcId, { match: hint }).catch(() => null)
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const until = async (pred, ms) => {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        if (pred()) return true
        await Promise.race([new Promise((r) => { waiters.add(r); setTimeout(() => waiters.delete(r), 400) }), sleep(100)])
      }
      return pred()
    }
    const latest = () => (order.length ? st.get(order[order.length - 1]) : null)
    return {
      wcId,
      ready,
      hint,
      // 等提交请求出现（默认 6 秒）。返回 {requestId, url} 或 null。
      async waitStart(ms) {
        if (!(await ready)) return null
        const ok = await until(() => order.length > 0, ms)
        if (!ok) return null
        const id = order[order.length - 1]
        return { requestId: id, url: (st.get(id) || {}).url || '' }
      },
      // 等这条请求「安静下来」。三个返回理由，调用方按自己的意思处理：
      //   end   —— 站点正常收了尾（有完整体，可能能从中捞正文）
      //   quiet —— 有数据、然后连续 quietMs 没有新数据（SSE 被服务端关连接的常态）
      //   failed—— 失败了且从没来过数据（真的没发出去）
      // 返回 null 表示等到 ms 上限也没结论。
      async waitDone(requestId, ms, quietMs) {
        const quiet = quietMs || 1400
        const t0 = Date.now()
        const check = () => {
          const e = st.get(requestId) || latest()
          if (!e) return null
          if (e.over) return { why: 'end', body: e.body || '', bytes: e.bytes }
          const idle = e.lastDataAt ? Date.now() - e.lastDataAt : 0
          if (e.bytes > 0 && idle >= quiet) return { why: 'quiet', body: '', bytes: e.bytes }
          if (e.failed && !e.bytes) return { why: 'failed', error: e.failed, bytes: 0 }
          return null
        }
        const t0check = check()
        if (t0check) return t0check
        while (Date.now() - t0 < ms) {
          await Promise.race([new Promise((r) => { waiters.add(r); setTimeout(() => waiters.delete(r), 300) }), sleep(150)])
          const r = check()
          if (r) return r
        }
        return null
      },
      // 数据静默之后，再去问一次「那条请求的正文还在不在」（2026-11-18）。
      // quiet 只能证明「不再有数据」，正文得另外取；站点改版、DOM 里什么都没有时，
      // 这是唯一还能出结果的路。取不到就返回空串，不做假设。
      async fetchBody(requestId) {
        if (!ctx.netBody) return ''
        try {
          const r = await ctx.netBody(wcId, requestId)
          return (r && r.ok && r.body) || ''
        } catch (_e) { return '' }
      },
      lastStart() {
        const e = latest()
        return e ? { url: e.url, at: e.at } : null
      },
      stop() {
        try { if (off) off() } catch (_e) {}
        off = null
        waiters.clear()
        try { ctx.netUnwatch(wcId) } catch (_e) {}
      },
    }
  }

  async function sendWeb(eng, text, aiRow) {
    const cfg = readList().find(w => w.id === eng.itemId)
    if (!cfg) throw new Error('模型清单里找不到「' + eng.name + '」')
    const s = ensureSlot({ id: eng.itemId, url: cfg.url })
    const js = webScripts(eng.adapter)
    try { window.shellBridge.focusWindow() } catch (_e) {}
    await waitSlotLoaded(s, 12000)
    // 发送前把「渲染会不会被节流」一次性解决掉（幂等：已解决就什么都不做）。
    // 这里**不是等待、不是探测、不是超时** —— 开关关掉之后渲染管线就一定在跑，
    // 所以既没有要等的状态，也没有要报的错（2026-11-11 重做）。
    await unthrottleSlot(s)
    // 旁听这一轮的提交请求（2026-11-18）。这一层回答的是「发出去没有 / 答完没有」——
    // 两个在 DOM 上根本测不准的问题（ChatGPT 没有停止按钮、Gemini 空输入框时发送键不存在）。
    const net = watchNet(s, eng.adapter, cfg)
    try {
      return await sendWebInSlot(eng, s, js, net, text, aiRow)
    } finally {
      if (net) net.stop()
    }
  }

  // sendWeb 的主体。拆出来的目的只有一个：让 net 的生命周期在一个 try/finally 里说清楚，
  // 不管成功、失败、被停止，旁听都被摘干净（不然 wcId 复用后旧监听会接到别人的请求）。
  async function sendWebInSlot(eng, s, js, net, text, aiRow) {
    // 共享标签 / 划词引用 → 摘要文本直接并进问题（不再上传整页源码：附件编排慢且脆，
    // 一个 1.5MB HTML 对 8K 上下文的模型也是纯浪费）。摘要 ~6K 字/页，稳。
    // 无绑定也可能有划词引用 → 这里不再用 bindings.length 做前置判断
    const blk = await ctxBlockForPrompt()
    if (blk) text = blk + text
    const fill = await s.wv.executeJavaScript(js.fill(text), false)
    if (!fill || !fill.ok) throw new Error('填入失败：' + (fill && fill.why))
    // 发送键常常是「编辑器有内容才出现」的（Gemini 就是），也可能因为上一条还在生成
    // 而暂时变成「停止」。所以这里轮询 2 秒等它出现，并把内部原因翻成人话。
    let btn = null
    for (let i = 0; i < 20; i++) {
      btn = await s.wv.executeJavaScript(js.send, false).catch(() => null)
      if (btn && btn.ok) break
      if (btn && btn.why === 'still-busy') throw new Error('上一个问题还在生成，等它结束再发')
      await new Promise(r => setTimeout(r, 100))
    }
    // 发送前记下「上一轮回答的正文」。**判据不是节点数、也不是打标记**（两种都实测失败：
    // Gemini 只有一个 .response-container 且 Angular 复用该节点），而是「停止回答」按钮：
    // 点击后它会从「发送」变成「停止回答」，生成完再变回来。所以只认「先 busy、后不 busy
    // 且正文非空」这条边沿；baseText 只用来挡掉「站点根本没接住这次点击」时抓到旧答案。
    const base = await s.wv.executeJavaScript(js.scrape, false).catch(() => null)
    const baseText = (base && base.text) || ''
    // 点：按钮找得到就点按钮，找不到就回车（2026-11-18）。
    // 以前按钮找不到就直接抛「该站点可能还没适配」—— 那可是**把一条能走的路堵死**：
    // 多数编辑器回车就发。回车走 CDP 真按键（ctx.cdpKey），不依赖按钮存在、不依赖位置、
    // 不依赖本地化文案。
    let sendVia = 'click'
    if (btn && btn.ok) {
      await realClick(s.wv, btn.x, btn.y)
    } else {
      const why = btn && btn.why
      if (why === 'send-disabled') {
        // 按钮在但灰着：回车通常也发不出去，但试一次很便宜，失败再报准确原因
        try { await ctx.cdpKey(s.wv.getWebContentsId(), 'Enter') } catch (_e) {}
        sendVia = 'enter(disabled)'
      } else {
        if (!ctx.cdpKey) {
          throw new Error('找不到发送按钮（页面上共 ' + ((btn && btn.total) || 0) + ' 个按钮，可见 ' +
            ((btn && btn.visible) || 0) + ' 个都没有 send 语义，该站点可能还没适配）')
        }
        try { await ctx.cdpKey(s.wv.getWebContentsId(), 'Enter') } catch (e2) {
          throw new Error('找不到发送按钮，回车也没能送出去：' + String((e2 && e2.message) || e2))
        }
        sendVia = 'enter'
      }
    }
    // 阶段一：等站点真的开始生成。**首选网络旁听**（2026-11-18）—— 提交请求出现了，
    // 就是「发出去了」的确定答案，不需要猜按钮颜色、猜 class、猜本地化文案。
    // 旁听不可用（没配 hint / 装不上 / 站点换了端点）才退回原来的 DOM 判据：
    //   ① busy 由 false 变 true（Gemini 有「停止回答」按钮，这是最干净的边沿）
    //   ② 正文相对 baseText 变了（ChatGPT 整页**没有**停止按钮，busy 恒为 false ——
    //      2026-11-11 实测 stopBtns:0，[aria-busy=true] 命中的是「打开个人资料菜单」）
    let started = false
    let sawBusy = false
    let sawNet = null
    if (net) {
      sawNet = await net.waitStart(6000)
      if (sawNet) started = true
    }
    if (!started) {
      // 网络已确认提交请求出现时这里最多只走几拍，不是空等 6 秒：`sawNet` 有值就是
      // 「确定发出去了」，DOM 那条判据只是补一个 busy 边沿（它能让收尾阈值更好）。
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 200))
        if (sendAborted()) return stopReason()   // 用户点了停止：立刻让路，别把它拖到满
        const sc = await s.wv.executeJavaScript(js.scrape, false).catch(() => null)
        if (sc && sc.busy) { started = true; sawBusy = true; break }
        const pt = (sc && sc.text || '').trim()
        if (pt && pt !== baseText) { started = true; break }
        if (sawNet) break   // 网络这一侧已经给了确定答案，DOM 这边没必再耗
      }
    }
    // 「点了但一点反应都没有」与「点了但正文永远不落地」要分开报（2026-11-18）。
    // 前者多半是这一下没送到（按钮被别的层盖住、或回车被编辑器当换行吃掉了），
    // 后者是站点接住了、只是不吐正文 —— 两种的下一步动作完全不同，不能糊成一句话。
    if (!started && net && !sendAborted()) {
      throw new Error(sendVia === 'enter'
        ? '回车没能把消息送出去：编辑器的提交快捷键可能不是回车（可以点一下页面里的「发送」试试）'
        : '点了发送但站点没有任何反应：请求没有发出（这一下可能被页面上的浮层挡住了，重试一次）')
    }
    // 有些站点没有「停止」按钮（通用适配器就是猜的），识别不到 busy 不算失败，
    // 退回到「正文变化」判断即可，别把一个可用的站点判死。
    void started
    // 网络侧一旦报出「这条请求结束了」，就是生成**真的**结束了 —— 比「正文两拍没变」硬得多。
    // 但它只当「可以提前收尾」的信号，不单独决定成败：正文还得非空才算拿到回答。
    let netDone = false
    let netBody = ''
    let netWhy = ''
    let netBodyFetched = false
    // 网络侧收尾（2026-11-18）：等这条请求「安静下来」，不等它「正式结束」。
    // 原因是实测出来的：SSE 在 Chromium 里常以 `net::ERR_ABORTED` 收场（服务端关连接
    // 而不是按 Content-Length 结束），`loadingFinished` 根本不来、`getResponseBody`
    // 也取不到东西 —— 但 `dataReceived` 是实的。所以判据改成「有数据 + 之后连续静默」。
    const netDonePromise = (net && sawNet && sawNet.requestId)
      ? net.waitDone(sawNet.requestId, 240000, 1400).then((r) => {
        if (r) { netDone = true; netWhy = r.why; netBody = r.body || '' }
        return r
      })
      : Promise.resolve(null)
    // 阶段二：等生成结束并拿到正文；正文变化中就持续刷新预览。
    // 收尾条件分两种（这是 ChatGPT 能用的关键）：
    //  · 见过 busy 的站点：busy 变 false + 正文连续 3 轮（1.05s）不变 —— 原逻辑不变。
    //  · 从没见 busy 的站点：正文必须连续 8 轮（2.8s）不变才收尾。因为流式正文在两轮
    //    350ms 之间可能恰好重复（标点/空行落地的那一拍），1.05s 会把半截回答截断。
    let last = '', stable = 0
    const need = sawBusy ? 3 : 8
    for (let i = 0; i < 600; i++) {
      await new Promise(r => setTimeout(r, 350))
      if (sendAborted()) return stopReason()   // 同上：停止是一条快速退出的路，不是等满 210 秒
      const sc = await s.wv.executeJavaScript(js.scrape, false).catch(() => null)
      if (!sc) continue
      const t = (sc.text || '').trim()
      if (t && t !== baseText && t !== last) { last = t; stable = 0; setAiText(aiRow, t, true) }
      else if (t && t === last) stable++
      if (!sc.busy && last && stable >= need) break
      // 网络已确认这条请求结束 → 这一轮**一定**结束了，不用再等他慢慢变稳：
      //  · DOM 抓到东西：连续 2 拍（700ms）不变就收（比 8 拍快，也不会截断）
      //  · DOM 什么都没有（class 哈希轮换、选择器全空）：直接从原始流捞一次，捞到就收
      // 这一条是「站点改版但请求没变」时唯一还能出结果的路 —— 也是本轮改动的目的。
      if (netDone) {
        if (last && stable >= 2) break
        if (!last && netBody) {
          const fromNet = sseText(netBody)
          if (fromNet) { last = fromNet; setAiText(aiRow, last, true); break }
        }
        // 网络已经确定结束了，DOM 与响应体都空 → **这一轮到此为止**。
        // 不能再等下去：等下去只会拖满 210 秒再报一句含糊的「未抓到回复」，
        // 而真相此刻已经清楚（站点答完了、文字没落在它能被读到的地方）。
        if (!last && netWhy === 'quiet' && net && sawNet && sawNet.requestId) {
          // 静默结束、响应体没随 end 一起带回来 → 主动去取一次（只取一次，别循环打）
          if (!netBodyFetched) {
            netBodyFetched = true
            netBody = await net.fetchBody(sawNet.requestId).catch(() => '')
            const fromNet = netBody ? sseText(netBody) : ''
            if (fromNet) { last = fromNet; setAiText(aiRow, last, true); break }
          }
        }
        if (!last) break
      }
    }
    // 正文一个节点都没抓到，但网络层有响应体 → 从原始流里捞（2026-11-18）。
    // 这是最后一道兜底：DOM 契约崩了（class 哈希一轮换、选择器全空）而请求其实成功的情况。
    // 只有在「旁听确认请求已结束」时才走 —— 半截流里的正文不能当完整回答给用户。
    if (!last && netDone && netBody) {
      const fromNet = sseText(netBody)
      if (fromNet) last = fromNet
    }
    // 别让 waitDone 挂着：收尾时把它摘掉（Promise 本身不 await，避免再等一个 240 秒）
    void netDonePromise
    setAiText(aiRow, last, false)
    if (last) chatPush(eng.id, { role: 'ai', text: last, ts: Date.now() })
    else if (netDone) throw new Error(netWhy === 'quiet'
      ? '请求发出去也收全了，但页面上没渲染出正文：站点可能在回答里只放了富媒体（图表/图片），或这次回答的 DOM 结构变了'
      : '请求已经结束，但正文一个都没取回：站点可能在回答里只放了富媒体（图表/图片），或响应体取不回来')
    else throw new Error('未抓到回复（页面结构可能变了，也可能是站点没有返回正文）')
    if (liveAct) liveAct.done('已生成 ' + last.length + ' 字')
  }

  async function sendMessage() {
    const text = native.input.value.trim()
    if (!text || busyEngine) return
    const eng = engineById(curEngine)   // 驱动方式由模型条目的 kind 决定，不再是三个 if 硬编码
    if (!eng) { ctx.notify('还没有模型 · 到 设置 → AI 工作台 里添加'); return }
    native.input.value = ''
    autoGrow()
    const attaches = pillOn() ? bindings.slice() : []
    const quote = picked ? { text: picked.text, title: picked.title, url: picked.url } : null
    addMsg('user', text, attaches, quote)
    chatPush(curEngine, { role: 'user', text, attaches, quote, ts: Date.now() })
    const aiRow = addMsg('ai', '')
    // 一轮请求 = 一个 token：停止键、看门狗、三个引擎的迟到写入都认它
    const req = makeToken()
    activeReq = req
    activeAi = aiRow
    domFrozen = false
    setBusy(curEngine, true)
    liveName = eng.name || 'AI'
    setThinking(aiRow)
    liveAct = ctx.activity({ id: 'wb:' + curEngine, title: 'AI 正在回答', detail: liveName })
    // 看门狗（2026-11-10）：**发送键被锁死是这张面板最难自救的故障** —— 只要有一次
    // await 永远不返回（guest 被判 hidden 时的旧实现就是这样），busyEngine 会一直挂着，
    // 输入框再也发不出去，用户只能重载整个壳层。这里按引擎给一个宽限上限，到点强制
    // 收尾：先照实报错，再把发送键放开。上限取得比内部轮询都长，正常情况下永远不会触发。
    const budget = eng.kind === 'dsh' ? 260000 : (eng.kind === 'api' ? 180000 : 240000)
    clearTimeout(busyTimer)
    busyTimer = setTimeout(() => {
      if (!busyEngine) return
      req.stopped = true          // 迟到的写入一并作废，否则会在错误下面再糊一段正文
      setBusy(busyEngine, false)
      try { aiErr(aiRow, '等了 ' + Math.round(budget / 1000) + ' 秒还没收到回复，已放手 · 可以再发一次') } catch (_e) {}
      // 顺序：先落错误文案，再冻结 DOM —— aiErr 自己也读 domFrozen，倒过来就把话吞了
      domFrozen = true
      if (liveAct && liveAct.state === 'running') liveAct.fail('超时')
    }, budget)
    try {
      // 三个引擎都和「停止」赛跑：谁先结束算谁。停止时 token 的 await 抛 wbStopped，
      // 下面的 catch 认得这个标记 → 不再往下写 DOM（已经写过「已停止」了）。
      const job = (eng.kind === 'dsh') ? sendDsh(text, aiRow)
        : (eng.kind === 'api') ? sendGw(text, aiRow)
          : sendWeb(eng, text, aiRow)
      await Promise.race([job, req.wait])
    } catch (e) {
      // 用户主动停止：不是错误，也不覆盖已落的「已停止」（markStopped 已经写过了）
      if (e && e.wbStopped) {
        if (liveAct && liveAct.state === 'running') liveAct.fail('已停止')
      } else {
        aiErr(aiRow, e.message || String(e))
        // 网页模型这种同步抛错的路径：岛也得跟着收（否则会一直转圈）
        if (liveAct && liveAct.state === 'running') liveAct.fail(e.message || String(e))
      }
    }
    // 引用是一发一清的：send* 内部才读 picked（拼 prompt），所以清在这里而不是发之前
    finally { picked = null; renderPick() }
    clearTimeout(busyTimer)
    busyTimer = null
    releaseToken(req)
    if (activeReq === req) activeReq = null
    if (activeAi === aiRow) activeAi = null
    setBusy(curEngine, false)
  }

  function autoGrow() {
    native.input.style.height = 'auto'
    native.input.style.height = Math.min(native.input.scrollHeight, 110) + 'px'
  }

  function buildNative(host) {
    const root = document.createElement('div')
    root.className = 'wb-native'

    // 空态 hero：绝对定位，不占文档流；有消息即折叠（.has-msgs）
    const hero = document.createElement('div')
    hero.className = 'wb-hero'
    hero.innerHTML = '<div class="h1">你好</div>' +
      '<div class="sub">问问 OpenLoom，或者让它先看看你正在浏览的页面</div>' +
      '<div class="sugs">' +
        '<button class="sug" data-q="用一句话概括这个页面的内容">概括当前页面</button>' +
        '<button class="sug" data-q="把这个页面里的要点整理成清单">整理要点</button>' +
      '</div>'

    // 消息区：外层滚动容器（挂自绘滚动条）+ 内层 flow（重绘只清这层）
    const msgs = document.createElement('div')
    msgs.className = 'wb-msgs'
    const flow = document.createElement('div')
    flow.className = 'wb-flow'
    msgs.appendChild(flow)

    // 底部 dock：共享胶囊（对话区上方）+ 胶囊 composer + 免责声明
    const dock = document.createElement('div')
    dock.className = 'wb-dock'
    const ctxPill = document.createElement('button')
    ctxPill.className = 'wb-ctxpill'
    ctxPill.innerHTML = '<span class="wb-ctxpill-ico">' +
      '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 15l6-6"/><path d="M11 6l1-1a4 4 0 0 1 6 6l-1 1"/><path d="M13 18l-1 1a4 4 0 0 1-6-6l1-1"/></svg>' +
      '</span><span class="wb-ctxpill-lbl"></span>' +
      '<svg class="wb-ctxpill-cv" width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>'
    const composer = document.createElement('div')
    composer.className = 'wb-composer'
    // 划词引用条：默认收起，网页里选中文字点「问问 AI」后才出现（一次性，发完即清）
    const quoteEl = document.createElement('div')
    quoteEl.className = 'wb-quote'
    quoteEl.style.display = 'none'
    const input = document.createElement('textarea')
    input.className = 'wb-input'
    input.rows = 1
    input.placeholder = '问问 OpenLoom'
    const tools = document.createElement('div')
    tools.className = 'wb-tools'
    // 2026-10-22：`+` 键撤掉。它的语境（选共享标签 / 复制上下文 / 在网页中打开 / 新对话）
    // 已经各有归属——共享胶囊、/snapshot、设置页「小窗登录 + 直达」、面板标题栏「新对话」。
    // 一个说不清用途的 + 只会让人点开又退出去。
    const model = document.createElement('button')
    model.className = 'wb-model'
    model.innerHTML = '<span class="dot"></span><span class="lbl"></span>' +
      '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>'
    const send = document.createElement('button')
    send.className = 'wb-send'
    send.title = '发送'
    send.innerHTML = ICON_SEND
    tools.append(model, send)
    composer.append(input, tools)
    const disclaimer = document.createElement('div')
    disclaimer.className = 'wb-disclaimer'
    disclaimer.textContent = '内容由 AI 生成，请核查重要信息'
    dock.append(ctxPill, quoteEl, composer, disclaimer)

    root.append(hero, msgs, dock)
    host.appendChild(root)

    native = {
      root, hero, msgs, flow, ctxPill, quote: quoteEl, input, send, model,
      ctxPillLabel: ctxPill.querySelector('.wb-ctxpill-lbl'),
      modelLabel: model.querySelector('.lbl'),
      _gwChunkHandlers: new Set(), _gwDoneHandlers: new Set(),
    }
    // 滚动条规范：原生条已归零，自绘悬浮条由宿主提供（挂在外层，重绘不受影响）
    try { if (ctx.overlayScroll) ctx.overlayScroll(msgs) } catch (_e) {}

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage() }
    })
    input.addEventListener('input', () => { autoGrow(); refreshHero() })
    // 空态建议：点一下填进输入框（Gemini 首页那排 suggestion chip 的语义）
    for (const b of hero.querySelectorAll('.sug')) {
      b.onclick = () => {
        input.value = b.dataset.q || b.textContent
        input.focus()
        autoGrow()
        refreshHero()
      }
    }
    send.onclick = () => { if (busyEngine) stopGeneration(); else sendMessage() }
    ctxPill.onclick = () => { if (wbMenu && wbMenu.classList.contains('open')) closeMenu(); else openBindMenu() }
    model.onclick = () => { if (wbMenu && wbMenu.classList.contains('open')) closeMenu(); else openModelMenu() }

    renderShare()
    renderPick()
    renderModel()
    renderHistory()
    renderSendBtn()
  }

  // ===== 持久 webview 层（创建一次，永不 reparent / destroy）=====
  function ensureLayer() {
    // 层可能已经不在文档里（面板重新启用、宿主重建、外部脚本动过 DOM）：直接复用
    // 那个游离的 div 会让后面的 wrap 全挂到一个没人认领的节点上 —— webview 于是
    // 「不在文档里」，executeJavaScript 一律抛 "must be attached to the DOM"，
    // 而 slots 里的条目仍然存在、ensureSlot 直接返回它，形成死锁（2026-11-11 实测）。
    if (layer && layer.isConnected) return layer
    if (layer) { try { layer.remove() } catch (_e) {} layer = null }
    layer = document.createElement('div')
    layer.id = 'wb-layer'
    // 层级条款（2026-10-21）：网页在面板内 → --z-panel-web(310)，必须低于侧边栏(500)。
    // 绝不能再随手写 2xx 把网页顶到面板之上。
    layer.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:var(--z-panel-web)'
    document.body.appendChild(layer)
    return layer
  }

  function ensureSlot(cfg) {
    let s = slots.get(cfg.id)
    // 只认「活着的」条目：层被重建 / 面板重开之后，Map 里可能躺着已脱离文档的旧 wrap，
    // 直接返回它等于把后续所有 executeJavaScript 都送给一个不在 DOM 里的 webview
    // （表现就是 "The WebView must be attached to the DOM…"）。先验活，再决定复用或重建。
    if (s && s.wrap && s.wrap.isConnected && s.wv && s.wv.isConnected) return s
    if (s) { try { s.wv.stop() } catch (_e) {} ; try { s.wrap.remove() } catch (_e) {} ; slots.delete(cfg.id) }
    const wrap = document.createElement('div')
    // 隐藏用「挪出屏幕 + opacity:0」而非 display:none / visibility:hidden：
    //  · display:none 下 attach 会让 guest 以退化尺寸定型，后续 resize 不再传播（2026-10-15）；
    //  · visibility:hidden 更糟 —— Chromium 会把这类 webview 判定为「不可见渲染帧」，
    //    CDP 的 Input 域事件被整批丢弃，点击静默无效（2026-11-09 逐项对照实测：
    //    offscreen+visible→送达 / offscreen+opacity:0→送达 / offscreen+visibility:hidden→零送达）。
    // 所以这里必须是 visibility:visible + opacity:0 + 屏幕外：保住真实布局盒，又让
    // 输入事件照常可达。用户永远看不到它（在 -9999px 外，且鼠标穿透）。
    wrap.style.cssText = 'position:fixed;left:-9999px;top:0;width:800px;height:600px;visibility:visible;opacity:0;overflow:hidden;border-radius:10px;background:#fff;pointer-events:none;z-index:var(--z-panel-web)'
    const wv = document.createElement('webview')
    // 显式撑满 wrap：webview 是 replaced element，无显式宽高会塌回 300×150 默认值
    wv.style.cssText = 'width:100%;height:100%'
    wv.setAttribute('useragent', UA)
    wv.setAttribute('allowpopups', '')   // 登录/OAuth 弹窗
    // 屏外常驻的 webview 会被 Chromium 判为后台并节流：rAF 掉到 ~1 Hz，渲染管线基本停摆
    // → 消息发得出去、正文永远不落地（2026-11-11 实测：3 秒 3~4 帧 vs 壳层 361 帧）。
    // 这一行是**必要条件之一**：只有在创建时带上它，运行期的
    // setBackgroundThrottling(false) 才真正作用于渲染器；没有它，那条 IPC 返回
    // ok:true 但 rAF 仍是 0（逐项对照实测：带 pref + unthrottle → 3 秒 370~480 帧；
    // 不带 pref + 同样 unthrottle → 0 帧）。缺一不可，别删。
    wv.setAttribute('webpreferences', 'backgroundThrottling=no')
    // 首次加载只能靠 src 属性：新建的 webview 还没 attach / 没 dom-ready，loadURL 会直接抛
    // 「must be attached to the DOM」（2026-10-22 实测）。它带来的 ERR_ABORTED 拒绝
    // 由壳层 unhandledrejection 里的白名单兜住，不会弹「插件出现问题」。
    wv.setAttribute('src', cfg.url)
    wv.addEventListener('did-fail-load', (e) => {
      if (e.errorCode === -3) return   // ERR_ABORTED：被后一次导航接管，不是真失败
      console.warn('[workbench] 引擎室加载失败', cfg.url, e.errorCode, e.errorDescription)
    })
    // 每次导航都可能换掉 renderer，而**节流状态是 per-renderer 的、不跨导航继承**
    // （2026-11-11 lead 实测：对同一 slot loadURL 之后 rAF 又变成 0 次回调）。
    // 所以这里必须成对：did-start-loading 复位标记 → dom-ready 重新摘一次。
    // 在 did-start-loading 复位而不是只认 syncSlotsTo，是为了把「用户自己在 guest 里
    // 刷新/跳转」「站点 302」也一起覆盖 —— 它们同样不经过 syncSlotsTo。
    wv.addEventListener('did-start-loading', () => {
      if (!s) return
      s.ready = false
      s.unthrottled = false
    })
    // dom-ready 之前 executeJavaScript 会直接抛——必须自己记账，别拿 wv.isLoading() 当判据
    // 同时在这一刻再摘一次节流（2026-11-11）：appendChild 那一瞬间 guest 可能还没建好、
    // getWebContentsId() 会抛，所以创建时那次只是尽力而为；dom-ready 时一定拿得到，
    // 于是「发送」之前渲染管线就已经是通的，不必等发送时才兜底。
    wv.addEventListener('dom-ready', () => {
      if (!s) return
      s.ready = true
      unthrottleSlot(s).catch(() => {})
    })
    wrap.appendChild(wv)
    ensureLayer().appendChild(wrap)
    s = { wrap, wv, url: cfg.url, ready: false, unthrottled: false }
    slots.set(cfg.id, s)
    // 挂上 DOM 就立刻解除后台节流（2026-11-11）：屏外常驻的 webview 会被 Chromium 节流，
    // 渲染管线停摆 → 消息发得出去、正文永不落地。这里是**最早能拿到 webContents 的时刻**，
    // 赶在任何一次发送之前；attach 之前 getWebContentsId() 会抛，所以放在 appendChild 之后。
    // 失败无所谓（dom-ready / sendWeb 前还会再试一次，幂等），不让创建流程因此报错。
    unthrottleSlot(s).catch(() => {})
    return s
  }

  // 设置页清单变化 → 销毁被删除/改址的引擎室 slot（改址 = 重新加载）
  function syncSlotsTo(list) {
    for (const [id, s] of [...slots]) {
      const cfg = list.find(w => w.id === id)
      if (!cfg) {
        try { s.wv.stop() } catch (_e) {}
        s.wrap.remove()
        slots.delete(id)
      } else if (cfg.url && s.url !== cfg.url) {
        s.url = cfg.url
        s.ready = false
        s.unthrottled = false   // 换址 = 换 renderer，节流标记必须作废（did-start-loading 也会复位，这里是双保险）
        try { const p = s.wv.loadURL(cfg.url); if (p && typeof p.catch === 'function') p.catch(() => {}) } catch (_e) {}
      }
    }
  }

  function renderPanel(body, hostCtx) {
    ctx = hostCtx
    // 面板不留内距：留白交给消息流与 composer 自己控制（Gemini 的呼吸感来自内容区，
    // 不是给整个面板加 padding——那样每一块都贴边，反而更挤）
    body.style.cssText += ';display:flex;flex-direction:column;gap:0;overflow:hidden;padding:0'
    ui = { host: document.createElement('div') }
    ui.host.className = 'wb-host'
    body.append(ui.host)
    buildNative(ui.host)
    // 上次选的模型可能已在设置里被删除 → setEngine 自带回落（第一个）
    setEngine(ctx.storage.get('engine', null))
    // 「模型能不能用」要看配置（dsh 有没有装、网关填没填端点与密钥）→ 拉到配置后重画一次。
    // 拿不到配置时 engineList 是 fail-open 的，菜单不会因为一次 IPC 抖动变空。
    refreshCfg().then(() => {
      if (!native) return
      // 配置到位后当前模型可能「不合格」（比如默认是网关但没填密钥）→ 走一遍回落
      if (!engineById(curEngine)) setEngine(null)
      else { renderModel(); renderHistory() }
    })
  }

  OpenLoom.register({
    id: 'workbench',
    name: 'AI 工作台',
    description: '原生 AI 对话驾驶舱 · 网页引擎转接（共享登录态）· DeepSeek Harness / API 网关 · 页面摘要上下文 · 划词即问',
    icon: 'bot',   // 图标一致性（DESIGN.md）：grid/palette/面板/设置全走同一枚系统图标
    glyph: 'AI',
    color: 'linear-gradient(135deg, #6e56cf, #0a84ff)',
    slots: ['grid', 'palette', 'sidebar-panel', 'toolbar'],
    settingsPage: 'workbench',   // 右键插件 → 直达「设置 · AI 工作台」
    activate(h) {
      ctx = h
      h.on('tab-closed', (id) => onTabClosed(id))
      // 设置页增删改模型 → 立刻同步：清死 slot、刷模型标签、当前模型被删就回落到第一个
      h.on('workbench-list-changed', () => {
        syncSlotsTo(readList())
        if (!native) return
        // 清单变了 → 配置也可能刚变（比如刚填上网关端点）→ 刷一遍再判谁合格
        refreshCfg().then(() => {
          if (!native) return
          if (!engineById(curEngine)) setEngine(null)
          else { renderModel(); renderHistory() }
        })
      })
      // 网关流式分发（一次性挂接；sendGw 往 native._gw*Handlers 里挂每次请求的处理器）
      // 两个 onGw* 现在返回取消函数 → 交给资源托管，停用后不再收分片
      const offChunk = window.shellBridge.onGwChunk((d) => { if (native) native._gwChunkHandlers.forEach(fn => fn(d)) })
      const offDone = window.shellBridge.onGwDone((i) => { if (native) native._gwDoneHandlers.forEach(fn => fn(i)) })
      if (typeof offChunk === 'function') h.onDispose(offChunk)
      if (typeof offDone === 'function') h.onDispose(offDone)
      h.on('tab-navigated', (tabId) => { if (bindings.includes(tabId)) renderShare() })
      // 设置页切「共享胶囊」总开关 → 立即显隐（不用重载外壳）
      h.on('workbench-ctx-changed', () => renderShare())
      // 划词即问（原「问问 dsh」插件的能力，2026-10-22 并入）：每个网页注一次浮标
      h.on('webview-dom-ready', (wv) => injectPick(wv))
      // 插件是在有的标签已就绪之后才激活的（重新启用/冷启动顺序不定）→ 补注一轮
      for (const wv of (h.getAllWebviews ? h.getAllWebviews() : [])) injectPick(wv)
    },

    // 停用（契约 v1.1）：这个插件持有真进程（引擎室 webview）和全局监听，必须自己拆。
    // 顺序 = 先撤 UI 与菜单，再销毁 webview（删 DOM 即销毁 guest），最后清模块级引用。
    deactivate() {
      closeMenu()
      if (wbMenu) { try { wbMenu.remove() } catch (_e) {} wbMenu = null }
      if (ui && ui.host) { try { ui.host.remove() } catch (_e) {} }
      ui = null
      native = null
      busyEngine = null
      clearTimeout(busyTimer)
      busyTimer = null
      gwSink = null
      for (const [, s] of [...slots]) {
        try { s.wv.stop() } catch (_e) {}
        try { s.wrap.remove() } catch (_e) {}
      }
      slots.clear()
      if (layer) { try { layer.remove() } catch (_e) {} layer = null }
      // 浮标注入在 guest 页面里，壳层回收碰不到 → 让每个网页自清一次
      picked = null
      for (const wv of (ctx && ctx.getAllWebviews ? ctx.getAllWebviews() : [])) {
        try { wv.executeJavaScript('window.__olPickCleanup && window.__olPickCleanup()').catch(() => {}) } catch (_e) {}
      }
      // 会话/绑定都持久化在 storage 里，不动 —— 重新启用时原样恢复
    },
    run(h) { ctx = h; h.mountPanel() },
    renderPanel,
    // 面板标题栏动作（2026-10-22）：`+` 键撤掉后，「新对话」搬到这里——头部右侧一枚笔形图标
    panelActions(box) {
      const b = document.createElement('button')
      b.title = '新对话 · 清空当前模型的对话记录'
      b.innerHTML = ICO.compose
      b.onclick = () => {
        if (!native) return
        if (native.flow.children.length && !window.confirm('清空当前模型的对话记录？')) return
        clearChat()
      }
      box.appendChild(b)
    },
  })
  // 对外 API：宿主 / Ctrl API / 测试可直接操作共享与对话
  OpenLoom.get('workbench').api = {
    bind: (tabId) => bindTab(tabId),
    unbind: (tabId) => unbindTab(tabId),
    bindings: () => bindings.slice(),
    digest: ctxBlockForPrompt,
    engine: (id) => setEngine(id),
    engineNow: () => curEngine,
    models: () => engineList(),
    list: () => readList(),          // 设置页读的就是这一份（补 kind / 补网关的唯一入口）
    setVisible: (itemId, on) => setVisible(itemId, on),
    setDefault: (itemId) => setDefault(itemId),
    send: (text) => { if (native) { native.input.value = text; sendMessage() } },
    sendAs: (eng, text) => { setEngine(eng); if (native) { native.input.value = text; sendMessage() } },
    // 划词引用：pick 等价于网页里点了「问问 AI」，quote 用来断言当前引用
    pick: (info) => applyPick(info),
    quote: () => (picked ? { ...picked } : null),
    native: () => native,
  }
})()
