/* OpenLoom 内置插件 · 书签（2026-10-28 重写界面）
 *
 * theme: shell   —— 走 `--ol-*` 令牌，深色自动跟随（PLUGIN-SPEC §5.4 路 A）
 *
 * 分工没变（重要）：数据全部走壳层 `ctx.bookmarks()`（与命令面板、Chrome 导入共用同一棵树），
 * 插件不自己开 localStorage 键；书签栏的几何归壳层，内容归本插件；视觉走 A 轨（跟壳）。
 *
 * 这一轮只改「看得见的部分」，三条取向：
 *
 * 1. **抽屉是地址簿，管理页是档案柜。** 之前两者挤在一个 328px 的抽屉里，结果谁也做不好：
 *    抽屉里塞了面包屑、集合胶囊、分组头、改名、删除，密度高到扫不动。
 *    现在抽屉只保留「翻」——搜索、集合、列表/网格两视图；
 *    移动、批量、重命名集合、拖放归档，全部搬到管理页（⌘ 点击右上角那个 ↗，或插件⋯菜单）。
 *
 * 2. **抽屉里加网格视图。** Arc 的收藏区是图标格，不是列表 —— 图标格扫的是「形状」，
 *    列表读的是「字」，两种任务不该共用一种排布。⇄ 按钮在搜索框右端切换。
 *
 * 3. **质感靠三件小事，不靠加装饰**：分组头吸顶（滚动时知道自己在哪个时间段）、
 *    列表上下边缘渐隐（滚动截断处不硬切）、空态给一个能点的动作（空态不是墓碑）。
 */
;(function () {
  let ctx = null

  // —— A 轨色板：全部指向壳层令牌（存的是 var() 字符串，插进 CSS 后仍是变量引用）
  const C = {
    ink: 'var(--ol-text)', sub: 'var(--ol-text-secondary)', weak: 'var(--ol-text-tertiary)',
    fill: 'var(--ol-surface)', accent: 'var(--ol-accent)', danger: 'var(--ol-danger)',
    line: 'var(--ol-hairline)', lineStrong: 'var(--ol-line-strong)',
  }

  // 域名色块兜底（不联网取 favicon：零请求、零闪烁、不把浏览记录发给第三方）
  // 色板与哈希在壳层 head 的 window.__olFav 里 —— 这里不再自带一份。
  const FAV_COLORS = (window.__olFav && window.__olFav.colors) || ['#ff5f57']

  const BAR_PIN_KEY = 'miniarc.bookmarks.barPinned'
  const VIEW_KEY = 'miniarc.bookmarks.view'        // 抽屉视图：list | grid
  const SORT_KEY = 'miniarc.bookmarks.mgrSort'     // 管理页排序：added | name | host
  const MGR_VIEW_KEY = 'miniarc.bookmarks.mgrView' // 管理页视图：list | grid（与抽屉分开存）
  const COL_KEY = 'miniarc.bookmarks.lastCol'      // 抽屉上次停在哪个集合
  const SCROLL_KEY = 'miniarc.bookmarks.scroll'    // 每个集合的滚动位置

  // ===== 图标（20 线宽 1.8，与壳层一致性靠描边权重，不靠尺寸）=====
  const ICO = {
    search: '<circle cx="11" cy="11" r="7.5"/><path d="m20.5 20.5-4.2-4.2"/>',
    list: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    grid: '<rect x="4" y="4" width="7" height="7" rx="1.6"/><rect x="13" y="4" width="7" height="7" rx="1.6"/><rect x="4" y="13" width="7" height="7" rx="1.6"/><rect x="13" y="13" width="7" height="7" rx="1.6"/>',
    expand: '<path d="M9.5 4.5H5.5a1 1 0 0 0-1 1v4M14.5 19.5h4a1 1 0 0 0 1-1v-4M4.5 14.5v4a1 1 0 0 0 1 1h4M19.5 9.5v-4a1 1 0 0 0-1-1h-4"/>',
    folder: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>',
    chevR: '<path d="m9 18 6-6-6-6"/>',
    chevD: '<path d="m6 9 6 6 6-6"/>',
    more: '<circle cx="5.5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="18.5" cy="12" r="1.4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    trash: '<path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/>',
    pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
    move: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.7 13.7 12 16l2.3-2.3"/>',
    link: '<path d="M10.5 13.5a3.5 3.5 0 0 0 5 0l2-2a3.5 3.5 0 0 0-5-5l-1 1"/><path d="M13.5 10.5a3.5 3.5 0 0 0-5 0l-2 2a3.5 3.5 0 0 0 5 5l1-1"/>',
    check: '<path d="m4.5 12.5 5 5 10-11"/>',
    bookmark: '<path d="M6 4h12a1 1 0 0 1 1 1v15l-7-4.5L5 20V5a1 1 0 0 1 1-1Z"/>',
    sort: '<path d="M7 4v16M7 20l-3-3M17 20V4M17 4l3 3"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  }
  function ic(name, size, extra) {
    return '<svg width="' + (size || 14) + '" height="' + (size || 14) + '" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"' +
      (extra || '') + '>' + (ICO[name] || '') + '</svg>'
  }

  // ===== 小工具 =====
  function el(tag, cls, text) {
    const e = document.createElement(tag)
    if (cls) e.className = cls
    if (text != null) e.textContent = text
    return e
  }
  function ico(name, cls, size) {
    const s = el('span', cls || '')
    s.innerHTML = ic(name, size)
    return s
  }
  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, '') } catch (_e) { return url || '' }
  }
  // ===== 站点图标（2026-10-28，2026-11-05 收归一张表）=====
  // 书签自带的 fav 是 Chrome 导出 HTML 里的 16×16 —— 抽屉网格按 40px 画、侧边栏按 22px 画，
  // 2x 屏要 80/44 物理像素，16px 硬拉必糊。这不是 CSS 能修的，只能换图。
  // 壳层（主进程）按站点去要真实大图并落盘缓存。
  // **这张表归壳层所有，插件不存第二份**：以前这里有个 ICONS.m 字典，启动时
  // ctx.siteIcons() 又发一次 iconAll()，同一个 window 里就有了两套 1 MB 的表。
  // 现在只读壳层的 SITE_ICONS（table()），本文件只保留「抓过哪些站」「是否在跑」这两个
  // 纯属插件自己的进度状态。
  //   table()[origin] = { u: dataURL, s: 原始边长 }
  const ICONS = { tried: new Set(), running: false }
  const EMPTY_ICONS = Object.freeze({})
  function table() {
    try { return (ctx && ctx.siteIconsTable && ctx.siteIconsTable()) || EMPTY_ICONS } catch (_e) { return EMPTY_ICONS }
  }
  function iconAt(host) {
    const e = table()[host || '']
    return (e && e.u) ? e : null
  }
  function originOf(url) {
    try { const u = new URL(url); return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : '' }
    catch (_e) { return '' }
  }
  function favOk(fav) { return /^(data:image\/|https?:)/.test(fav || '') }

  /** 一个书签该画哪张图：站点大图 > 书签自带 fav > 空（交给字母块） */
  function iconSrc(node) {
    const hi = iconAt(originOf(node.url))
    if (hi) return hi.u
    return favOk(node.fav) ? node.fav : ''
  }

  /** 字母块的配色：同一份 window.__olFav，与壳层、工作台算出同一个颜色 */
  function favColor(s) {
    return (window.__olFav ? window.__olFav.color(s) : FAV_COLORS[0])
  }
  /** 字母块：不是设计，是兜底。首字 + 哈希色，保证「没有图标」也不留白洞 */
  function paintLetter(box, size) {
    box.classList.remove('has-img')
    box.innerHTML = ''
    box.style.background = favColor(box.dataset.host || '')
    box.style.fontSize = Math.round(size * 0.52) + 'px'
    box.textContent = box.dataset.ch || '?'
  }
  /** 按壳层那张站点表 / dataset.fav 画一遍（图标升级后原地换，不重排列表） */
  function paintFav(box) {
    const size = Number(box.dataset.size) || 18
    const hi = iconAt(box.dataset.host)
    const src = (hi && hi.u) || box.dataset.fav || ''
    box.classList.remove('has-img')
    box.innerHTML = ''
    if (!src) { paintLetter(box, size); return }
    box.classList.add('has-img')
    // hd = 站点真给的大图（≥64），可以铺满整格；16/32px 的仍缩到八成靠系统补对比度 ——
    // 这条区分就是「糊」和「清楚」的分界，不能只看「有没有图」
    box.classList.toggle('hd', !!(hi && hi.u && (hi.s || 0) >= 64))
    box.style.background = 'transparent'
    const img = el('img')
    img.alt = ''; img.draggable = false
    // 站点图标挂了（404 / 防盗链）就退回字母块，绝不留破图
    img.onerror = () => { box.dataset.fav = ''; paintLetter(box, size) }
    img.src = src
    box.appendChild(img)
  }
  function favNode(node, size) {
    const box = el('span', 'bm-fav')
    box.style.width = box.style.height = size + 'px'
    box.dataset.host = originOf(node.url)
    box.dataset.fav = favOk(node.fav) ? node.fav : ''
    box.dataset.ch = ((node.name || hostOf(node.url) || '?').trim().charAt(0) || '?').toUpperCase()
    box.dataset.size = String(size)
    paintFav(box)
    return box
  }
  /** 图标到手后原地重画所有「看得见的」图标（不重建列表 → 不丢滚动位置、不闪） */
  function repaintIcons(hosts) {
    const set = hosts && hosts.size ? hosts : null
    for (const box of document.querySelectorAll('.bm-fav[data-host]')) {
      if (set && !set.has(box.dataset.host)) continue
      paintFav(box)
    }
    for (const b of document.querySelectorAll('.sb-pin[data-host]')) {
      if (set && !set.has(b.dataset.host)) continue
      paintPin(b)
    }
  }

  function dayBucket(ms) {
    if (!ms) return '更早'
    const d = new Date(ms); const now = new Date()
    const s = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
    const diff = Math.round((s(now) - s(d)) / 864e5)
    if (diff <= 0) return '今天'
    if (diff === 1) return '昨天'
    if (diff <= 7) return '本周'
    return '更早'
  }
  function countUrls(node) {
    let n = 0
    const walk = (x) => { if (!x) return; if (x.type === 'url') n++; for (const c of x.children || []) walk(c) }
    walk(node); return n
  }
  /** 所有可放书签的文件夹（含三个根），用于「移动到…」。path 是祖先名，便于在扁平菜单里认出层级 */
  function folderOptions() {
    const bm = ctx.bookmarks()
    const r = bm.roots()
    const out = []
    if (r.bookmark_bar) out.push({ id: r.bookmark_bar.id, label: '书签栏' })
    if (r.other) out.push({ id: r.other.id, label: '其他书签' })
    if (r.synced) out.push({ id: r.synced.id, label: '移动设备书签' })
    for (const f of bm.folders()) {
      out.push({ id: f.node.id, label: f.path.length ? f.path.join(' / ') + ' / ' + f.node.name : f.node.name })
    }
    return out
  }

  // ===== 状态 =====
  let q = ''            // 抽屉搜索词
  let col = 'all'       // 抽屉当前集合：'all' | 'roots.<k>' | 文件夹 id
  let view = 'list'     // 抽屉视图：list | grid
  let barEl = null
  let barPinned = false
  let barOpen = false

  // 管理页自己的状态（与抽屉分开，互不干扰：抽屉在「翻」，管理页在「整」）
  let mgrEl = null
  let mgrQ = ''
  let mgrCol = 'all'
  let mgrSort = 'added'
  let mgrView = 'list'   // 管理页视图：与抽屉各存各的 —— 抽屉要图标格（认形状），管理页默认表格（读字段）
  let mgrSel = new Set()
  let mgrEscOff = null

  function readPref(k, d) { try { return localStorage.getItem(k) || d } catch (_e) { return d } }
  function writePref(k, v) { try { localStorage.setItem(k, v) } catch (_e) {} }
  view = readPref(VIEW_KEY, 'list')
  mgrSort = readPref(SORT_KEY, 'added')
  mgrView = readPref(MGR_VIEW_KEY, 'list')
  // 上次停在哪个集合（2026-10-28）：「点完一条书签，抽屉关掉，再打开又回到『全部』」——
  // 在「工作流 / 设计参考」里连看三条的人，每次都要重新点两层。记忆点只在集合，不在搜索词：
  // 搜索是临时动作，残留下来会让人以为书签丢了。
  col = readPref(COL_KEY, 'all')
  let scrollMem = {}
  try { scrollMem = JSON.parse(localStorage.getItem(SCROLL_KEY) || '{}') || {} } catch (_e) { scrollMem = {} }
  const saveScroll = (id, top) => {
    if (!id) return
    scrollMem[id] = Math.max(0, Math.round(top))
    const keys = Object.keys(scrollMem)
    if (keys.length > 24) {   // 只记最近 24 个集合：这是个便利，不是账本
      for (const k of keys) if (k !== id && !(ctx && ctx.bookmarks().byId(k))) delete scrollMem[k]
    }
    writePref(SCROLL_KEY, JSON.stringify(scrollMem))
  }
  /** 换集合：同时写偏好。所有入口都走这里，别直接赋值（漏一处就等于没记住） */
  function setCol(id, rerender) {
    col = id || 'all'
    writePref(COL_KEY, col)
    if (rerender) rerender()
  }

  // ===== 抽屉：搜索（右端只留视图切换；管理页入口只在标题栏留一个齿轮）=====
  function mkSearch(onInput) {
    const wrap = el('div', 'bm-search')
    wrap.appendChild(ico('search', 'bm-search-ico', 14))

    const inp = el('input', 'bm-search-input')
    inp.type = 'text'
    inp.placeholder = '搜索书签'
    inp.spellcheck = false
    inp.value = q
    inp.oninput = () => { q = inp.value; mgrQ = q; onInput() }

    const acts = el('div', 'bm-search-acts')

    const vBtn = el('button', 'bm-act')
    vBtn.title = view === 'list' ? '切换为图标网格' : '切换为列表'
    vBtn.innerHTML = ic(view === 'list' ? 'grid' : 'list', 14)
    vBtn.onclick = () => {
      view = view === 'list' ? 'grid' : 'list'
      writePref(VIEW_KEY, view)
      onInput()
    }

    acts.append(vBtn)

    // ↑↓ 在搜索框里直接当列表导航（不用先 Tab 出去）
    inp.onkeydown = (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const rows = [...document.querySelectorAll('.bm-list .bm-row, .bm-grid .bm-tile')]
        if (!rows.length) return
        e.preventDefault()
        const i = rows.findIndex(r => r.classList.contains('sel'))
        const next = e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1)
        rows.forEach(r => r.classList.remove('sel'))
        rows[next].classList.add('sel')
        rows[next].scrollIntoView({ block: 'nearest' })
      } else if (e.key === 'Enter') {
        const sel = document.querySelector('.bm-list .bm-row.sel, .bm-grid .bm-tile.sel') ||
          document.querySelector('.bm-list .bm-row, .bm-grid .bm-tile')
        if (sel && typeof sel._activate === 'function') sel._activate()
      } else if (e.key === 'Escape') {
        if (q) { q = ''; inp.value = ''; onInput() } else { closePanel() }
      }
    }
    wrap.append(inp, acts)
    setTimeout(() => { try { inp.focus() } catch (_e) {} }, 60)
    return wrap
  }

  // ===== 抽屉：集合胶囊 =====
  /**
   * 当前所在的「顶层集合」是哪一颗胶囊。
   * 进到 game 这种二级文件夹时，col 是 game 的 id，而胶囊只列顶层 ——
   * 之前直接比 col===id，结果一颗都不亮，整排看着像「又回到了默认状态」。
   * 现在沿父链往上找到「父节点是根」的那一层，胶囊就停在它身上。
   */
  function chipOwner(id) {
    if (!id || id === 'all') return 'all'
    const bm = ctx.bookmarks()
    const roots = Object.values(bm.roots()).filter(Boolean).map(r => r.id)
    let n = bm.byId(id)
    const seen = new Set()
    while (n && !seen.has(n.id)) {
      seen.add(n.id)
      const p = bm.parentOf(n.id)
      if (!p) return 'all'                       // 直接挂在根下面 → 没有对应的顶层胶囊
      if (roots.includes(p.id)) return n.id      // 父节点是根 = 当前这层就是顶层集合
      n = p
    }
    return 'all'
  }

  function mkChips(tree, rerender) {
    const bar = el('div', 'bm-chips')
    const activeChip = chipOwner(col)            // 高亮跟着「所属顶层集合」走，不跟着 col 走
    const mk = (id, name, color) => {
      const b = el('button', 'bm-chip' + (activeChip === id ? ' on' : ''))
      if (color) {
        const dot = el('span', 'bm-dot')
        dot.style.background = color
        b.appendChild(dot)
      }
      b.appendChild(document.createTextNode(name))
      if (id !== 'all') {
        b.oncontextmenu = (e) => {
          e.preventDefault()
          ctx.menu([
            { label: '重命名集合', onclick: () => startChipRename(b, id, name, rerender) },
            { label: '在管理页中查看', onclick: () => openMgr({ col: id }) },
            { sep: true },
            { label: '删除集合（书签会移到「其他书签」）', danger: true, onclick: () => removeFolder(id, rerender) },
          ], e.clientX, e.clientY)
        }
      }
      b.onclick = () => setCol(id, rerender)
      return b
    }
    // 就地改名：把胶囊换成输入框（不弹窗，符合「改几个字不值得开对话」）
    function startChipRename(btn, id, name, rerender) {
      const inp = el('input', 'bm-chip-input')
      inp.value = name || ''
      btn.replaceWith(inp)
      inp.focus(); inp.select()
      const commit = (save) => {
        if (save) {
          const v = inp.value.trim()
          if (v && v !== name) { ctx.bookmarks().rename(id, v); ctx.bookmarks().save() }
        }
        rerender()
      }
      inp.onblur = () => commit(true)
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(true) }
        if (e.key === 'Escape') { e.preventDefault(); commit(false) }
        e.stopPropagation()
      }
    }
    bar.appendChild(mk('all', '全部'))
    // 只展示到第二层：328px 宽里画树没有意义，更深的靠搜索命中，或者去管理页
    const folders = ctx.bookmarks().folders().filter(f => f.depth <= 1)
    for (const f of folders) bar.appendChild(mk(f.node.id, f.node.name, f.node.color || favColor(f.node.name)))
    // 末尾「＋」新建集合（内联输入，禁 window.prompt）
    const add = el('button', 'bm-chip add')
    add.innerHTML = ic('plus', 12)
    add.title = '新建集合'
    add.onclick = () => {
      const inp = el('input', 'bm-chip-input')
      inp.placeholder = '集合名称'
      add.replaceWith(inp)
      inp.focus()
      const commit = () => {
        const name = inp.value.trim()
        if (name) { ctx.bookmarks().addFolder(name); ctx.bookmarks().save(); rerender(); ctx.notify('已新建集合「' + name + '」') }
        else rerender()
      }
      inp.onblur = commit
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit() }
        if (e.key === 'Escape') { e.preventDefault(); rerender() }
      }
    }
    bar.appendChild(add)
    // 高亮那颗可能在可视区外（合集一多，「工作流」「书签栏」都排在右边）——
    // 不把它滚进来的话，用户看到的永远是「全部 艺术设计 新媒体运营…」这一屏，
    // 读起来就是「点完又回到默认排布」了。这一句才是那个感觉的真正解药。
    requestAnimationFrame(() => {
      const on = bar.querySelector('.bm-chip.on')
      if (!on || !bar.isConnected) return
      const br = bar.getBoundingClientRect(), cr = on.getBoundingClientRect()
      bar.scrollLeft += (cr.left + cr.width / 2) - (br.left + br.width / 2)
    })
    return bar
  }

  function removeFolder(id, rerender) {
    const bm = ctx.bookmarks()
    const folder = bm.byId(id)
    if (!folder) return
    const items = (folder.children || []).filter(c => c.type === 'url')
    // 不弹确认框：先执行 + 可撤销（Apple 式）
    for (const it of items) bm.move(it.id, bm.roots().other.id)
    bm.remove(id)
    bm.save()
    if (col === id) setCol('all')
    if (mgrCol === id) mgrCol = 'all'
    rerender()
    if (mgrEl && mgrEl.classList.contains('open')) renderMgr()
    ctx.notify('已删除集合「' + folder.name + '」· 其中 ' + items.length + ' 条书签已移到「其他书签」')
  }

  // ===== 抽屉：视图数据 =====
  function allItems() {
    const bm = ctx.bookmarks()
    return bm.allUrls()
      .map(x => ({ node: x.node, parent: x.parent, isFolder: false }))
      .sort((a, b) => (bm.toMs(b.node.date_added) || 0) - (bm.toMs(a.node.date_added) || 0))
  }
  function searchItems() {
    const bm = ctx.bookmarks()
    const k = q.trim().toLowerCase()
    return bm.allUrls()
      .filter(x => (x.node.name || '').toLowerCase().includes(k) || (x.node.url || '').toLowerCase().includes(k))
      .map(x => ({ node: x.node, parent: x.parent, isFolder: false }))
      .sort((a, b) => (bm.toMs(b.node.date_added) || 0) - (bm.toMs(a.node.date_added) || 0))
  }
  function folderChildren() {
    const bm = ctx.bookmarks()
    const folder = bm.byId(col)
    if (!folder) { setCol('all'); return allItems() }   // 集合被删了 → 回「全部」，不留死路
    const kids = folder.children || []
    return kids.filter(k => k.type === 'folder')
      .map(k => ({ node: k, parent: folder, isFolder: true }))
      .concat(kids.filter(k => k.type === 'url' && k.url).map(k => ({ node: k, parent: folder, isFolder: false })))
  }
  function viewData() {
    if (q.trim()) return { items: searchItems(), mode: 'search' }
    if (col !== 'all') return { items: folderChildren(), mode: 'folder' }
    return { items: allItems(), mode: 'all' }
  }

  /** 从根到当前集合的链路（面包屑用）。带环检测：数据再有重号也只显示不卡死 */
  function crumbOf(id) {
    const bm = ctx.bookmarks()
    const chain = []
    const seen = new Set()
    let n = bm.byId(id)
    while (n && !seen.has(n.id)) { seen.add(n.id); chain.unshift(n); n = bm.parentOf(n.id) }
    return chain
  }

  // ===== 抽屉：行 / 瓦片 =====
  function mkRow(item) {
    const node = item.node
    const row = el('div', 'bm-row')
    row._url = node.url
    row.title = node.url
    row.appendChild(favNode(node, 18))

    const mid = el('div', 'bm-mid')
    const title = el('div', 'bm-title', node.name || node.url)
    const host = el('div', 'bm-host', hostOf(node.url))
    mid.append(title, host)

    // 就地改名：双击标题变输入框（为改 8 个字弹窗不划算）
    title.ondblclick = (e) => { e.stopPropagation(); startInlineRename(node, title) }

    row.append(mid, mkMore(node, title))
    row._activate = () => { ctx.openTab(node.url); closePanel() }
    row.onclick = row._activate
    row.oncontextmenu = (e) => {
      e.preventDefault(); e.stopPropagation()
      nodeMenu(node, { x: e.clientX, y: e.clientY, renameEl: title, afterOpen: closePanel })
    }
    return row
  }

  // ===== 统一的条目菜单（2026-10-28）=====
  // 抽屉行、抽屉瓦片、管理页行、侧边栏图标 —— 四处都在右键同一条书签，
  // 以前各写一份，措辞与条目就慢慢走形了（「新标签页打开」vs「在当前标签页打开」）。
  // 现在只有一个出口：改一处，四处一致。
  //
  // `renameEl`：能就地改名的那块文字。瓦片/行有，侧边栏图标没有 → 那一项置灰，
  // 而不是给一个点了没反应的按钮。
  // 「自定义书签栏」入口的唯一出口。三级兜底，每一级都是「点了要有反应」：
  //   ① ctx.pinsbarCust —— 契约里的正路（registry 转发后自动可用）
  //   ② window.__olPinsbarCust —— 壳层挂的窄接口（当前实际走这条：makeCtx 是白名单转发，
  //      宿主新增的键不会自动透传；跨文件就只剩窗口级接口可用，与 __olTheme 同理）
  //   ③ 书签管理页 —— 连壳层桥都没有（旧外壳 / 单文件调试）时的兜底，总比死条目强
  function pinsbarCust() {
    if (ctx && typeof ctx.pinsbarCust === 'function') { ctx.pinsbarCust(); return }
    if (typeof window.__olPinsbarCust === 'function') { window.__olPinsbarCust(); return }
    openMgr()
  }
  // 标题行里的站点图标：复用壳层的 .pm-chip 尺寸（18×18），图片按 4px 圆角切。
  // 用 iconSrc 而不是直接读 node.fav —— 16×16 的 fav 拉到 18px 再上 2x 屏会糊，
  // iconSrc 已经优先返回壳层缓存的那张大图。
  function titleChip(node) {
    const src = iconSrc(node)
    if (!src) return null
    const chip = el('span', 'pm-chip')
    chip.style.background = 'transparent'
    const img = document.createElement('img')
    img.src = src
    img.style.cssText = 'width:18px;height:18px;border-radius:4px;display:block'
    chip.appendChild(img)
    return chip
  }
  function nodeMenu(node, o) {
    const opts = o || {}
    const bm = ctx.bookmarks()
    const pinned = !!node.pinned
    const after = () => { refreshBar(); refreshPins(); rerenderAll() }
    // 标题行说清「这是哪条书签」，副标题是域名 —— 同名书签（比如两个 GitHub 仓库）只能靠它区分。
    // 站点图标拿不到时退回线性 bookmark 图标，行首不会留空。
    const chip = titleChip(node)
    const title = chip
      ? { title: node.name || hostOf(node.url), chip, meta: hostOf(node.url) }
      : { title: node.name || hostOf(node.url), icon: 'bookmark', meta: hostOf(node.url) }

    ctx.menu([
      title,
      { icon: 'external', label: '在新标签页打开', onclick: () => { ctx.openTab(node.url); opts.afterOpen && opts.afterOpen() } },
      { icon: 'copy', label: '复制链接', onclick: () => { try { navigator.clipboard.writeText(node.url); ctx.notify('链接已复制') } catch (_e) {} } },
      { sep: true },
      {
        icon: 'pin',
        label: pinned ? '从侧边栏移除' : '钉到侧边栏',
        onclick: () => {
          bm.setPinned(node.id, !pinned); bm.save()
          ctx.notify(pinned ? '已从侧边栏移除' : '已钉到侧边栏「' + (node.name || hostOf(node.url)) + '」')
          after()
        },
      },
      {
        // ICONS 里没有 pencil；sliders 是「调整」语义，改名也算调整这一条书签，比剪贴板贴切
        icon: 'sliders',
        label: '重命名',
        disabled: !opts.renameEl,
        onclick: () => { if (opts.renameEl) startInlineRename(node, opts.renameEl) },
      },
      { icon: 'folder', label: '移动到…', onclick: () => openMoveMenu(node.id, opts.x, opts.y) },
      { sep: true },
      { icon: 'trash', label: '删除书签', danger: true, onclick: () => removeBookmark(node, bm) },
      { sep: true },
      // 管理入口放末尾：菜单里凡是「跳出当前上下文」的动作都收在最后，和扩展/插件两段一致
      { icon: 'bookmark', label: '书签管理页…', onclick: () => openMgr() },
      // 「自定义书签栏…」恒定是最后一项（2026-11-03）：三段侧边栏同一套摆放规则 ——
      // 点具体条目 = 标题 + 动作 + 分隔 + 自定义栏，这里刚好接在管理页后面。
      { sep: true },
      { icon: 'bookmark', label: '自定义书签栏…', onclick: () => pinsbarCust() },
    ], opts.x || 0, opts.y || 0)
  }

  /** 就地改名：把传入的那块文字换成输入框，提交后整体重画 */
  function startInlineRename(node, targetEl) {
    const bm = ctx.bookmarks()
    const inp = el('input', 'bm-rename')
    inp.value = node.name || ''
    targetEl.replaceWith(inp)
    inp.focus(); inp.select()
    const commit = (save) => {
      if (save) {
        const v = inp.value.trim()
        if (v && v !== node.name) { bm.rename(node.id, v); bm.save() }
      }
      rerenderAll()
    }
    inp.onblur = () => commit(true)
    inp.onclick = (e) => e.stopPropagation()
    inp.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(true) }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commit(false) }
      e.stopPropagation()
    }
  }

  /** 行尾「⋯」：直接复用 nodeMenu，保证与右键完全一致 */
  function mkMore(node, renameEl) {
    const more = el('button', 'bm-more')
    more.innerHTML = ic('more', 13)
    more.title = '更多'
    more.onclick = (e) => {
      e.stopPropagation()
      const r = more.getBoundingClientRect()
      nodeMenu(node, { x: r.left, y: r.bottom + 4, renameEl })
    }
    return more
  }

  function openMoveMenu(id, x, y) {
    const bm = ctx.bookmarks()
    const items = folderOptions().map(o => ({
      label: o.label,
      onclick: () => {
        bm.move(id, o.id); bm.save()
        ctx.notify('已移动到「' + o.label + '」')
        refreshBar(); rerenderAll()
      },
    }))
    ctx.menu(items, x, y)
  }

  function mkTile(item) {
    const node = item.node
    const t = el('div', 'bm-tile')
    t.title = node.url
    t.appendChild(favNode(node, 40))
    const nm = el('div', 'nm', node.name || hostOf(node.url))
    t.appendChild(nm)
    t._activate = () => { ctx.openTab(node.url); closePanel() }
    t.onclick = t._activate
    t.oncontextmenu = (e) => {
      e.preventDefault(); e.stopPropagation()
      nodeMenu(node, { x: e.clientX, y: e.clientY, renameEl: nm, afterOpen: closePanel })
    }
    return t
  }

  // 文件夹瓦片：网格视图进了集合也得能看见子文件夹并点进去 ——
  // 之前这里直接退回列表，于是「切网格」在集合里点下去毫无反应，像坏了。
  function mkFolderTile(item, rerender) {
    const node = item.node
    const t = el('div', 'bm-tile folder')
    const box = el('span', 'bm-fav bm-fico')
    box.style.width = box.style.height = '40px'
    box.innerHTML = ic('folder', 19)
    t.appendChild(box)
    t.appendChild(el('div', 'nm', node.name || '文件夹'))
    t.title = (node.children || []).length + ' 项'
    t._activate = () => setCol(node.id, rerender)
    t.onclick = t._activate
    return t
  }

  // 文件夹行：点进去（逐层浏览），右侧 › 提示可深入
  function mkFolderRow(item, rerender) {
    const node = item.node
    const n = (node.children || []).length
    const row = el('div', 'bm-row folder')
    const ico2 = el('span', 'bm-fav bm-fico')
    ico2.innerHTML = ic('folder', 13)
    const mid = el('div', 'bm-mid')
    mid.append(el('div', 'bm-title', node.name || '文件夹'), el('div', 'bm-host', n ? n + ' 项' : '空'))
    const chev = el('span', 'bm-chev')
    chev.innerHTML = ic('chevR', 13)
    row.append(ico2, mid, chev)
    row._activate = () => setCol(node.id, rerender)
    row.onclick = row._activate
    return row
  }

  // 删除不弹确认：toast + 撤销（撤销比确认便宜，也不打断手速）
  // 撤销要还原 date_added：不然恢复出来的条目会带着「刚刚添加」的时间跳到列表最前面 ——
  // 用户看到的就不是「回来一条」，而是「凭空多了一条新的」。
  function addBack(bm, snap, folderId) {
    const r = bm.add({ url: snap.url, title: snap.name, folderId })
    const id = r && (r.id || r.node && r.node.id)
    if (id && snap.date_added) {
      const n = bm.byId(id)
      if (n) n.date_added = snap.date_added
    }
    return id
  }

  function removeBookmark(node, bm) {
    const snapshot = JSON.parse(JSON.stringify(node))
    const parentId = node.parentId
    bm.remove(node.id)
    bm.save()
    rerenderAll()
    ctx.notifyUndo('已删除「' + (node.name || node.url) + '」', '撤销', () => {
      addBack(bm, snapshot, parentId)
      bm.save()
      rerenderAll()
      ctx.notify('已恢复')
    })
  }

  // ===== 抽屉：面包屑 =====
  function mkCrumbs(rerender) {
    const bar = el('div', 'bm-crumbs')
    const mk = (label, id, cur) => {
      const b = el('button', 'bm-crumb' + (cur ? ' cur' : ''), label)
      if (!cur) b.onclick = () => setCol(id, rerender)
      return b
    }
    bar.appendChild(mk('全部', 'all', false))
    for (const n of crumbOf(col)) {
      bar.appendChild(el('span', 'bm-crumb-sep', '›'))
      bar.appendChild(mk(n.name || '文件夹', n.id, n.id === col))
    }
    return bar
  }

  // ===== 抽屉：空态（给一个能点的动作，不是两块灰字）=====
  function mkEmpty(mode, rerender) {
    const box = el('div', 'bm-empty')
    const badge = el('div', 'ic')
    badge.innerHTML = ic(mode === 'search' ? 'search' : mode === 'folder' ? 'folder' : 'bookmark', 20)
    box.appendChild(badge)

    if (mode === 'search') {
      box.append(
        el('div', 't', '没有匹配的书签'),
        el('div', 's', '换个词试试，或按 Esc 清空搜索'),
      )
    } else if (mode === 'folder') {
      const b = el('button', 'btn', '在管理页整理')
      b.onclick = () => openMgr({ col })
      box.append(
        el('div', 't', '这个集合还是空的'),
        el('div', 's', '在管理页把书签拖进来，或者在任意书签的「⋯」里选「移动到…」'),
        b,
      )
    } else {
      const b = el('button', 'btn', '收藏当前页')
      b.onclick = () => { saveCurrent(); rerender() }
      box.append(
        el('div', 't', '还没有书签'),
        el('div', 's', '在网页上按 ⌘D 收藏；也可以在书签栏把标签拖进来'),
        b,
      )
    }
    return box
  }

  // ===== 抽屉：整体 =====
  // 抽屉的重绘入口存在这里，供数据变化时（管理页移动/删除、Chrome 导入）统一刷新 ——
  // 否则「在管理页把书签移走，抽屉里还挂着它」这种不一致迟早出现。
  let panelRerender = null

  function renderPanel(host) {
    host.style.padding = '0'
    const root = el('div', 'bm-panel')
    const rerender = () => { host.innerHTML = ''; renderPanel(host) }
    panelRerender = () => { if (host.isConnected) rerender(); return host.isConnected }

    root.appendChild(mkSearch(rerender))
    const bm = ctx.bookmarks()
    root.appendChild(mkChips(bm.tree, rerender))
    if (col !== 'all' && !q.trim()) root.appendChild(mkCrumbs(rerender))

    const wrap = el('div', 'bm-listwrap')
    const list = el('div', view === 'grid' ? 'bm-grid' : 'bm-list')
    const v = viewData()
    const items = v.items

    if (!items.length) {
      list.appendChild(mkEmpty(v.mode === 'search' ? 'search' : v.mode === 'folder' ? 'folder' : 'all', rerender))
    } else if (view === 'grid') {
      // 网格里文件夹也要占一格并点得进去；只在列表里画文件夹 = 切网格像没生效
      for (const it of items) list.appendChild(it.isFolder ? mkFolderTile(it, rerender) : mkTile(it))
    } else {
      let lastBucket = null
      for (const it of items) {
        if (it.isFolder) { list.appendChild(mkFolderRow(it, rerender)); continue }
        const bucket = v.mode === 'all' ? dayBucket(bm.toMs(it.node.date_added)) : null
        if (bucket && bucket !== lastBucket) {
          lastBucket = bucket
          list.appendChild(el('div', 'bm-group', bucket))
        }
        list.appendChild(mkRow(it))
      }
    }

    wrap.appendChild(list)
    // 边缘渐隐：滚动截断处不硬切。只有真能滚的时候才画，否则顶上会有一道洗不掉的灰
    const fadeT = el('div', 'bm-fade t'), fadeB = el('div', 'bm-fade b')
    wrap.append(fadeT, fadeB)
    const syncFade = () => {
      const canScroll = list.scrollHeight > list.clientHeight + 1
      wrap.classList.toggle('sc', canScroll)
      fadeT.classList.toggle('on', canScroll && list.scrollTop > 2)
      fadeB.classList.toggle('on', canScroll && list.scrollTop + list.clientHeight < list.scrollHeight - 2)
    }
    // 滚动位置按集合记：点完一条书签关掉抽屉，再打开还停在原处（这是「保留上次打开态」
    // 的另一半 —— 只记住集合、滚动回到顶端，等于每次都重新翻）
    let scrollT = 0
    list.addEventListener('scroll', () => {
      syncFade()
      const id = col
      clearTimeout(scrollT)
      scrollT = setTimeout(() => saveScroll(id, list.scrollTop), 250)
    })
    requestAnimationFrame(() => {
      syncFade()
      const top = scrollMem[col] || 0
      if (top) list.scrollTop = top
      requestAnimationFrame(syncFade)   // 恢复位置后渐隐要重算（否则顶部白留一道）
    })

    root.appendChild(wrap)
    host.appendChild(root)
  }

  /** 任何改动之后，把所有「正在显示」的视图同步一次（抽屉 / 管理页 / 书签栏 / 侧边栏） */
  function rerenderAll() {
    if (panelRerender) panelRerender()
    if (mgrEl && mgrEl.classList.contains('open')) renderMgr()
    refreshBar()
    refreshPins()
  }

  // ===== 侧边栏快捷启动（2026-10-28）=====
  // 「钉住」以前等于「塞进书签栏」——可书签栏多半没开着，点完什么也看不见，
  // 于是这个按钮读起来像没作用。现在它有一个当场可见的落点：侧边栏多一个图标，
  // 点开就是那个网站，像应用快捷启动。栏那边不再掺和。
  function refreshPins() {
    const slot = ctx && ctx.sidebarSlot ? ctx.sidebarSlot() : null
    if (!slot) return
    // 空白处右键也要有菜单（2026-11-03）：此前只给每个 .sb-pin 绑了 oncontextmenu，
    // 点格子之间的空隙完全没反应 —— 而「自定义书签栏」正是从那里进去最自然。
    // 绑在容器上而不是每个格子：refreshPins 会反复跑，绑子节点要每次重绑且必然漏掉空隙。
    if (!slot.dataset.pinsMenu) {
      slot.dataset.pinsMenu = '1'
      slot.addEventListener('contextmenu', (e) => {
        // 格子自己的 oncontextmenu 已经 stopPropagation，能走到这里的就是空白/段落标题
        e.preventDefault()
        ctx.menu([{ icon: 'bookmark', label: '自定义书签栏…', onclick: () => pinsbarCust() }], e.clientX, e.clientY)
      })
    }
    const items = ctx.bookmarks().pinnedItems()
    slot.innerHTML = ''
    for (const x of items) {
      const node = x.node
      const b = el('button', 'sb-pin')
      b.title = node.name || hostOf(node.url)
      b.dataset.host = originOf(node.url)
      b.dataset.fav = favOk(node.fav) ? node.fav : ''
      b.dataset.ch = ((node.name || hostOf(node.url) || '?').trim().charAt(0) || '?').toUpperCase()
      b._url = node.url
      paintPin(b)
      b.onclick = (e) => { e.stopPropagation(); ctx.openTab(b._url) }
      b.oncontextmenu = (e) => {
        e.preventDefault(); e.stopPropagation()
        nodeMenu(node, { x: e.clientX, y: e.clientY })   // 图标没有文字可改，重命名项自动置灰
      }
      slot.appendChild(b)
    }
  }
  /** 侧边栏那一格：22px 显示，2x 屏要 44 物理像素 —— 站点给的 128/180 足够 */
  function paintPin(b) {
    const hi = iconAt(b.dataset.host)
    const src = (hi && hi.u) || b.dataset.fav || ''
    b.innerHTML = ''
    if (!src) { b.appendChild(letterPh(b)); return }
    const img = el('img')
    img.alt = ''; img.draggable = false; img.src = src
    img.onerror = () => { b.dataset.fav = ''; img.remove(); b.appendChild(letterPh(b)) }
    b.appendChild(img)
  }
  function letterPh(b) {
    const ph = el('span', 'ph')
    ph.style.background = favColor(b.dataset.host || '')
    ph.textContent = b.dataset.ch || '?'
    return ph
  }

  // ===== 图标升级：后台慢慢来，不挡任何操作 =====
  // 145 个站点，每家 1~3 个请求（命中 apple-touch-icon 就停）。一次 6 个、批间 300ms：
  // 几十秒跑完，期间用户照常翻书签，图标到一个画一个（repaintIcons 原地换 img，不重建列表）。
  // 「抓过」只记在本进程内存里 —— 跨重启的去重靠主进程缓存的时间戳（7 天 TTL）。
  async function upgradeIcons(force) {
    if (ICONS.running || !ctx || !ctx.grabSiteIcons) return
    ICONS.running = true
    try {
      // 等壳层那张表就位（并发调用共用同一次 IPC，插件不再自己发一次）
      try { await ctx.siteIcons() } catch (_e) {}
      if (Object.keys(table()).length) repaintIcons()
      for (;;) {
        const bm = ctx.bookmarks()
        const t = table()
        const batch = []
        const seen = new Set()
        for (const x of bm.allUrls()) {
          const o = originOf(x.node.url)
          if (!o || seen.has(o) || ICONS.tried.has(o)) continue
          const cur = t[o]
          if (cur && cur.u) continue          // 已经有图的不再抓；force 只用来重试「没抓到」的
          seen.add(o)
          batch.push(x.node.url)
          if (batch.length >= 8) break
        }
        if (!batch.length) break
        for (const u of batch) ICONS.tried.add(originOf(u))
        let got = {}
        try { got = (await ctx.grabSiteIcons(batch, force)) || {} } catch (_e) { got = {} }
        const keys = Object.keys(got)
        // 结果并进壳层那张表（唯一真源），插件只负责重画自己那几格
        if (keys.length) {
          if (ctx.siteIconsMerge) ctx.siteIconsMerge(got)
          repaintIcons(new Set(keys))
        }
        await new Promise(r => setTimeout(r, 300))
      }
    } finally { ICONS.running = false }
  }

  // ===== 书签栏（悬浮 / 图钉常驻两种形态）=====
  function isPinned() { return localStorage.getItem(BAR_PIN_KEY) === '1' }

  function barItems() {
    // 只看 roots.bookmark_bar 的直接子项（= Chrome 的书签栏）。
    // 2026-10-28 起「钉住」不再上栏 —— 那个动作改成「钉到侧边栏当快捷启动」，
    // 见 refreshPins()。两件事共用一个字段时，用户点了根本预期不到会发生什么。
    const bm = ctx.bookmarks()
    const barRoot = bm.roots().bookmark_bar
    return (barRoot.children || []).filter(c => c.type === 'url' ? !!c.url : true)
  }

  function mkBarItem(node, bm, closeAll) {
    const b = el('button', 'bm-bar-item')
    if (node.type === 'folder') {
      const f = el('span', 'bm-bar-folder')
      f.innerHTML = ic('folder', 13)
      b.append(f, el('span', 'bm-bar-text', node.name || '文件夹'))
      b.onclick = (e) => { e.stopPropagation(); openFolderMenu(node, b, closeAll) }
    } else {
      b.appendChild(favNode(node, 16))
      b.appendChild(el('span', 'bm-bar-text', node.name || hostOf(node.url)))
      b.onclick = (e) => { e.stopPropagation(); ctx.openTab(node.url); closeAll() }
      b.oncontextmenu = (e) => {
        e.preventDefault(); e.stopPropagation()
        ctx.menu([
          { label: node.pinned ? '从书签栏取消钉住' : '钉在书签栏', onclick: () => { bm.setPinned(node.id, !node.pinned); refreshBar() } },
          { sep: true },
          { label: '从书签栏移除', danger: true, onclick: () => { bm.remove(node.id); bm.save(); refreshBar(); ctx.notify('已移除「' + (node.name || node.url) + '」') } },
        ], e.clientX, e.clientY)
      }
    }
    return b
  }

  function openFolderMenu(folder, anchor, closeAll) {
    const r = anchor.getBoundingClientRect()
    const items = []
    for (const c of folder.children || []) {
      items.push({
        label: (c.type === 'folder' ? '📁 ' : '') + (c.name || c.url),
        onclick: () => {
          if (c.type === 'folder') { setCol(c.id); closeBar(); openDrawer() }
          else { ctx.openTab(c.url); closeAll() }
        },
      })
    }
    if (!items.length) items.push({ label: '（空文件夹）', onclick: () => {} })
    ctx.menu(items, r.left, r.bottom + 4)
  }

  function closeBar() {
    if (!barEl) return
    barOpen = false
    barEl.style.display = 'none'
    const slot = ctx.barSlot()
    if (slot) slot.classList.remove('on')
    ctx.setTopInset(0)
    barChanged()
  }

  // 栏的开/关/常驻都影响侧边栏那颗按钮的亮灭（状态在插件手里，按钮在壳层）
  function barChanged() {
    try { if (window.OpenLoom && window.OpenLoom._barChanged) window.OpenLoom._barChanged() } catch (_e) {}
  }

  function openBar() {
    if (!barEl) return
    barOpen = true
    const slot = ctx.barSlot()
    if (slot) slot.classList.add('on')
    barEl.style.display = 'flex'
    barEl.classList.toggle('pinned', barPinned)
    // 常驻 = 占位（长期共处不能永远盖住页面顶栏）；呼出 = 悬浮（零重排）
    ctx.setTopInset(barPinned ? 32 : 0)
    refreshBar()
    barChanged()
  }

  function toggleBar() {
    if (barOpen && !barPinned) closeBar()
    else openBar()
  }

  function refreshBar() {
    if (!barEl) return
    const bm = ctx.bookmarks()
    const inner = barEl.querySelector('.bm-bar-inner')
    inner.innerHTML = ''
    const items = barItems()
    for (const node of items) inner.appendChild(mkBarItem(node, bm, closeBar))
    if (!items.length) {
      inner.appendChild(el('div', 'bm-bar-empty', '书签栏还是空的 · 在书签抽屉里把条目「钉到书签栏」'))
    }
    // 溢出：» 收进菜单（不精算哪几个被截，点开给全量 —— 够用且不会算错）
    const tail = barEl.querySelector('.bm-bar-more')
    const overflowing = inner.scrollWidth > inner.clientWidth + 2
    tail.style.display = overflowing ? 'flex' : 'none'
    tail.onclick = (e) => {
      e.stopPropagation()
      ctx.menu(items.map(n => ({
        label: (n.type === 'folder' ? '📁 ' : '') + (n.name || n.url),
        onclick: () => { if (n.type === 'url') { ctx.openTab(n.url); closeBar() } },
      })), e.clientX, e.clientY + 8)
    }
    const pin = barEl.querySelector('.bm-bar-pin')
    pin.classList.toggle('on', barPinned)
    pin.title = barPinned ? '取消常驻（回到呼出式）' : '钉住常驻（网页从栏下开始）'
    pin.onclick = (e) => {
      e.stopPropagation()
      barPinned = !barPinned
      localStorage.setItem(BAR_PIN_KEY, barPinned ? '1' : '0')
      ctx.setTopInset(barPinned ? 32 : 0)
      barEl.classList.toggle('pinned', barPinned)
      pin.classList.toggle('on', barPinned)
      pin.title = barPinned ? '取消常驻（回到呼出式）' : '钉住常驻（网页从栏下开始）'
      ctx.notify(barPinned ? '书签栏已常驻 · 网页从栏下开始' : '书签栏已取消常驻 · 点外部即收起')
    }
  }

  function createBar() {
    const slot = ctx.barSlot()
    if (!slot) return null
    if (barEl && barEl.parentNode === slot) return barEl
    barEl = el('div', 'bm-bar')
    barEl.style.display = 'none'
    const inner = el('div', 'bm-bar-inner')
    const tail = el('div', 'bm-bar-tail')
    const more = el('button', 'bm-bar-more')
    more.innerHTML = ic('chevD', 14)
    more.title = '其余书签'
    const pin = el('button', 'bm-bar-pin')
    pin.innerHTML = ic('pin', 14)
    tail.append(more, pin)
    barEl.append(inner, tail)

    // 拖标签进栏 = 收藏并钉住（Arc 的手势：比走菜单快，和「拖成组分栏」同一套肌肉记忆）
    barEl.addEventListener('dragover', (e) => {
      const types = Array.prototype.slice.call(e.dataTransfer.types || [])
      if (types.indexOf('text/tab-id') < 0) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      barEl.classList.add('drop-over')
    })
    barEl.addEventListener('dragleave', (e) => {
      if (!barEl.contains(e.relatedTarget)) barEl.classList.remove('drop-over')
    })
    barEl.addEventListener('drop', (e) => {
      barEl.classList.remove('drop-over')
      const id = Number(e.dataTransfer.getData('text/tab-id'))
      if (!id) return
      e.preventDefault()
      const t = ctx.getTabs().find(x => x.id === id)
      if (!t || !t.url) return
      const bm = ctx.bookmarks()
      if (bm.findByUrl(t.url)) { ctx.notify('这一页已经收藏过了'); return }
      bm.add({ url: t.url, title: t.title || t.url, pinned: true })
      bm.save(); refreshBar()
      ctx.notify('已收藏并钉到书签栏「' + (t.title || hostOf(t.url)) + '」')
    })

    slot.appendChild(barEl)
    return barEl
  }

  function onDocDown(e) {
    if (!barOpen || barPinned) return
    if (barEl && barEl.contains(e.target)) return
    // 点外部 / 点侧边栏都收（常驻时不收，常驻的定义就是一直在）
    closeBar()
  }

  // ===== 收藏当前页（抽屉标题栏的 ＋、快捷键共用）=====
  function saveCurrent(silent) {
    const url = ctx.getActiveURL()
    if (!url) { if (!silent) ctx.notify('这一页还没有地址'); return }
    const bm = ctx.bookmarks()
    const dup = bm.findByUrl(url)
    if (dup) { if (!silent) ctx.notify('这一页已经收藏过了'); return }
    const tabs = ctx.getTabs()
    const t = tabs.find(x => x.url === url)
    // 顺手把标签页当前的 favicon 记下来：不然收藏完只有域名首字母，跟导入的那批对不上
    bm.add({ url, title: (t && t.title) || url, fav: (t && t.favicon) || undefined })
    bm.save()
    rerenderAll()
    if (!silent) ctx.notify('已收藏「' + ((t && t.title) || url) + '」')
  }

  function closePanel() {
    if (ctx && ctx.closePanel) ctx.closePanel()
  }
  /** 打开抽屉：清掉搜索词，但**保留上次的集合**（搜索是临时的，会让人以为书签丢了） */
  function openDrawer() {
    q = ''; mgrQ = ''
    ctx.mountPanel()
  }

  // =====================================================================
  // 书签管理页
  // =====================================================================
  // 为什么是「插件自绘的全屏浮层」而不是一个网页标签：
  //   数据真相源在壳层 localStorage（BM），独立标签要跨进程同步一份副本 —— 立刻两份真相。
  //   浮层与抽屉同进程，读的是同一棵树，改完当场一致。
  // 层级用 --z-modal（与设置页同层），Esc 通过 ctx.escLayer 认领。

  function mgrData() {
    const bm = ctx.bookmarks()
    let items
    if (mgrQ.trim()) {
      const k = mgrQ.trim().toLowerCase()
      items = bm.allUrls().filter(x =>
        (x.node.name || '').toLowerCase().includes(k) || (x.node.url || '').toLowerCase().includes(k))
    } else if (mgrCol === 'all') {
      items = bm.allUrls()
    } else {
      const f = bm.byId(mgrCol)
      if (!f) { mgrCol = 'all'; items = bm.allUrls() } else {
        const out = []
        const walk = (n, path) => {
          for (const c of n.children || []) {
            if (c.type === 'url' && c.url) out.push({ node: c, parent: n, path })
            else if (c.type === 'folder') walk(c, path.concat(c.name))
          }
        }
        walk(f, [])
        items = out
      }
    }
    const ms = (x) => bm.toMs(x.node.date_added) || 0
    if (mgrSort === 'name') items.sort((a, b) => (a.node.name || '').localeCompare(b.node.name || '', 'zh'))
    else if (mgrSort === 'host') items.sort((a, b) => hostOf(a.node.url).localeCompare(hostOf(b.node.url)))
    else items.sort((a, b) => ms(b) - ms(a))
    return items
  }

  function mgrGroupKey(item) {
    if (mgrSort === 'name') {
      const ch = (item.node.name || '?').trim().charAt(0).toUpperCase()
      return /[A-Z]/.test(ch) ? ch : '#'
    }
    if (mgrSort === 'host') return hostOf(item.node.url) || '未知站点'
    return dayBucket(ctx.bookmarks().toMs(item.node.date_added))
  }

  /** 左栏：全部 + 三个根 + 全部文件夹（缩进表示层级，超过 4 层不再缩，否则 176px 放不下） */
  function mgrTree() {
    const bm = ctx.bookmarks()
    const r = bm.roots()
    const out = [{ id: 'all', name: '全部书签', depth: 0, count: bm.count(), sys: true, icon: 'bookmark' }]
    const roots = [['bookmark_bar', '书签栏'], ['other', '其他书签'], ['synced', '移动设备书签']]
    const walk = (node, depth) => {
      for (const c of node.children || []) {
        if (c.type !== 'folder') continue
        out.push({ id: c.id, name: c.name || '文件夹', depth: Math.min(depth, 4), count: countUrls(c) })
        walk(c, depth + 1)
      }
    }
    for (const [k, label] of roots) {
      const n = r[k]
      if (!n) continue
      out.push({ id: n.id, name: label, depth: 0, count: countUrls(n), sys: true, icon: 'folder' })
      walk(n, 1)
    }
    return out
  }

  /** 批量删除：书签直接删；文件夹先把它里面的书签挪到「其他书签」再删壳（不留死路，也不做级联删除） */
  function removeMany(ids, done) {
    const bm = ctx.bookmarks()
    const snaps = []
    for (const id of ids) {
      const n = bm.byId(id)
      if (!n) continue
      if (n.type === 'folder') {
        const kids = (n.children || []).filter(c => c.type === 'url')
        snaps.push({ kind: 'folder', name: n.name, parentId: n.parentId, urls: kids.map(k => ({ url: k.url, title: k.name, date_added: k.date_added })) })
        for (const k of kids) bm.move(k.id, bm.roots().other.id)
        bm.remove(id)
      } else {
        snaps.push({ kind: 'url', name: n.name, url: n.url, parentId: n.parentId, date_added: n.date_added })
        bm.remove(id)
      }
    }
    bm.save()
    mgrSel.clear()
    renderMgr()
    if (!snaps.length) return
    ctx.notifyUndo('已删除 ' + snaps.length + ' 项', '撤销', () => {
      for (const s of snaps) {
        if (s.kind === 'folder') {
          const f = bm.addFolder(s.name, s.parentId)
          const fid = f && f.id
          for (const u of s.urls) addBack(bm, { url: u.url, name: u.title, date_added: u.date_added }, fid)
        } else {
          addBack(bm, s, s.parentId)
        }
      }
      bm.save()
      renderMgr()
      ctx.notify('已恢复')
    })
    done && done()
  }

  function ensureMgr() {
    if (mgrEl) return mgrEl
    mgrEl = el('div', 'bm-mgr')
    mgrEl.addEventListener('mousedown', (e) => { if (e.target === mgrEl) closeMgr() })
    document.body.appendChild(mgrEl)
    return mgrEl
  }

  function openMgr(opts) {
    const o = opts || {}
    mgrQ = ''
    mgrSel.clear()
    if (o.col) mgrCol = o.col
    const root = ensureMgr()
    root.classList.add('open')
    if (!mgrEscOff && ctx.escLayer) {
      mgrEscOff = ctx.escLayer({ isOpen: () => root.classList.contains('open'), close: closeMgr })
    }
    renderMgr()
    document.addEventListener('keydown', mgrKeydown)
    // 抽屉这时还开着也没关系：管理页在 --z-modal，盖在它上面
    setTimeout(() => {
      const s = root.querySelector('.bm-mgr-search input')
      if (s) { try { s.focus() } catch (_e) {} }
    }, 70)
  }

  function closeMgr() {
    document.removeEventListener('keydown', mgrKeydown)
    if (!mgrEl) return
    mgrEl.classList.remove('open')
    mgrSel.clear()
    if (mgrEscOff) { mgrEscOff(); mgrEscOff = null }
  }

  function renderMgr() {
    if (!mgrEl || !mgrEl.classList.contains('open')) return
    const bm = ctx.bookmarks()
    mgrEl.innerHTML = ''

    const card = el('div', 'bm-mgr-card')

    // —— 顶栏 ——
    const head = el('div', 'bm-mgr-head')
    const ht = el('div', 'bm-mgr-title')
    ht.append(el('b', '', '书签'), el('span', '', bm.count() + ' 条 · ' + bm.folders().length + ' 个集合'))
    const close = el('button', 'bm-mgr-x')
    close.innerHTML = ic('x', 14)
    close.title = '关闭（Esc）'
    close.onclick = closeMgr
    head.append(ht, close)

    const body = el('div', 'bm-mgr-body')

    // —— 左栏：文件夹树 ——
    const nav = el('div', 'bm-mgr-nav')
    for (const it of mgrTree()) {
      const row = el('div', 'bm-nav-item' + (mgrCol === it.id ? ' on' : '') + (it.sys ? ' sys' : ''))
      row.style.paddingLeft = (8 + it.depth * 11) + 'px'
      row.title = it.name
      const gi = el('span', 'gi')
      gi.innerHTML = ic(it.icon || 'folder', 13)
      const nm = el('span', 'nm', it.name)
      const ct = el('span', 'ct', String(it.count))
      row.append(gi, nm, ct)
      row.onclick = () => { mgrCol = it.id; mgrQ = ''; mgrSel.clear(); renderMgr() }
      row.oncontextmenu = (e) => {
        e.preventDefault()
        if (it.id === 'all' || it.sys) return
        ctx.menu([
          { label: '重命名集合', onclick: () => renameFolderInline(row, it.id, it.name) },
          { label: '删除集合（书签移到「其他书签」）', danger: true, onclick: () => removeFolder(it.id, () => {}) },
        ], e.clientX, e.clientY)
      }
      row.ondragover = (e) => {
        if (e.dataTransfer.types.indexOf('text/bm-id') < 0) return
        e.preventDefault(); row.classList.add('drop')
      }
      row.ondragleave = () => row.classList.remove('drop')
      row.ondrop = (e) => {
        e.preventDefault(); row.classList.remove('drop')
        const ids = (e.dataTransfer.getData('text/bm-id') || '').split(',').filter(Boolean)
        for (const id of ids) bm.move(id, it.id === 'all' ? bm.roots().other.id : it.id)
        bm.save(); mgrSel.clear(); renderMgr(); refreshBar()
        ctx.notify('已移动 ' + ids.length + ' 项到「' + it.name + '」')
      }
      nav.appendChild(row)
    }
    const addF = el('div', 'bm-nav-add')
    addF.innerHTML = ic('plus', 12) + '<span>新建集合</span>'
    addF.onclick = () => renameFolderInline(addF, null, '')
    nav.appendChild(addF)

    // —— 右栏 ——
    const main = el('div', 'bm-mgr-main')

    const tools = el('div', 'bm-mgr-tools')
    const sWrap = el('div', 'bm-mgr-search')
    sWrap.innerHTML = ic('search', 13)
    const sInp = el('input', '')
    sInp.type = 'text'
    sInp.placeholder = '搜索名称或网址'
    sInp.spellcheck = false
    sInp.value = mgrQ
    sInp.oninput = () => { mgrQ = sInp.value; renderListOnly() }
    sWrap.appendChild(sInp)

    const sortBtn = el('button', 'bm-tool')
    const sortLabel = { added: '最近添加', name: '名称', host: '站点' }[mgrSort] || '最近添加'
    sortBtn.innerHTML = ic('sort', 13) + '<span>' + sortLabel + '</span>'
    sortBtn.title = '排序方式'
    sortBtn.onclick = (e) => {
      ctx.menu([
        { label: '最近添加', onclick: () => { mgrSort = 'added'; writePref(SORT_KEY, mgrSort); renderMgr() } },
        { label: '名称', onclick: () => { mgrSort = 'name'; writePref(SORT_KEY, mgrSort); renderMgr() } },
        { label: '站点', onclick: () => { mgrSort = 'host'; writePref(SORT_KEY, mgrSort); renderMgr() } },
      ], e.clientX, e.clientY)
    }

    const vBtn = el('button', 'bm-tool icon')
    vBtn.innerHTML = ic(mgrView === 'grid' ? 'list' : 'grid', 14)
    vBtn.title = mgrView === 'grid' ? '切换为列表' : '切换为图标网格'
    vBtn.onclick = () => { mgrView = mgrView === 'grid' ? 'list' : 'grid'; writePref(MGR_VIEW_KEY, mgrView); renderMgr() }

    tools.append(sWrap, sortBtn, vBtn)
    main.appendChild(tools)

    const listWrap = el('div', 'bm-mgr-listwrap')
    const listBox = el('div', 'bm-mgr-listbox')
    listWrap.appendChild(listBox)
    main.appendChild(listWrap)

    // 批量操作条：只有选了东西才出现（常驻的工具条会一直占一条线和一堆视觉噪音）
    const batch = el('div', 'bm-batch')
    batch.hidden = true
    main.appendChild(batch)

    function renderListOnly() {
      const items = mgrData()
      listBox.innerHTML = ''
      if (!items.length) {
        const e2 = el('div', 'bm-empty')
        const bd = el('div', 'ic')
        bd.innerHTML = ic(mgrQ.trim() ? 'search' : 'bookmark', 20)
        e2.append(bd, el('div', 't', mgrQ.trim() ? '没有匹配的书签' : '这里是空的'),
          el('div', 's', mgrQ.trim() ? '换个词，或者清空搜索' : '从别的集合拖进来，或者按 ⌘D 收藏当前页'))
        listBox.appendChild(e2)
        syncBatch()
        return
      }

      if (mgrView === 'grid') {
        const g = el('div', 'bm-grid mgr')
        for (const it of items) g.appendChild(mgrTile(it, bm))
        listBox.appendChild(g)
      } else {
        const wrap2 = el('div', 'bm-list')
        let last = null
        for (const it of items) {
          const key = mgrGroupKey(it)
          if (key !== last) { last = key; wrap2.appendChild(el('div', 'bm-group', key)) }
          wrap2.appendChild(mgrRow(it, bm))
        }
        listBox.appendChild(wrap2)
      }
      syncBatch()
    }

    function syncBatch() {
      batch.hidden = mgrSel.size === 0
      mgrEl.classList.toggle('bulk', mgrSel.size > 0)
      if (!mgrSel.size) return
      batch.innerHTML = ''
      const n = el('span', 'n', '已选 ' + mgrSel.size + ' 项')
      const mv = el('button', 'bm-batch-btn', '移动到…')
      mv.onclick = (e) => {
        const items = folderOptions().map(o => ({
          label: o.label,
          onclick: () => {
            for (const id of mgrSel) bm.move(id, o.id)
            bm.save(); const c = mgrSel.size; mgrSel.clear(); renderMgr()
            ctx.notify('已移动 ' + c + ' 项到「' + o.label + '」')
          },
        }))
        ctx.menu(items, e.clientX, e.clientY)
      }
      const del = el('button', 'bm-batch-btn danger', '删除')
      del.onclick = () => removeMany([...mgrSel])
      const cancel = el('button', 'bm-batch-btn ghost', '取消选择')
      cancel.onclick = () => { mgrSel.clear(); renderMgr() }
      batch.append(n, mv, del, cancel)
    }

    card.append(head, body)
    body.append(nav, main)
    mgrEl.appendChild(card)

    renderListOnly()
    function mgrRow(item, bm) {
      const node = item.node
      const row = el('div', 'bm-row mgr' + (mgrSel.has(node.id) ? ' sel' : ''))
      row.draggable = true
      row.title = node.url

      const cb = el('span', 'bm-cb')
      cb.innerHTML = ic('check', 10)
      cb.onclick = (e) => { e.stopPropagation(); toggleSel(node.id) }

      row.appendChild(cb)
      row.appendChild(favNode(node, 16))

      const nm = el('span', 'bm-title', node.name || node.url)
      nm.ondblclick = (e) => { e.stopPropagation(); startInlineRename(node, nm) }
      row.appendChild(nm)
      row.appendChild(el('span', 'bm-host', hostOf(node.url)))

      const date = el('span', 'bm-date', fmtDate(bm.toMs(node.date_added)))
      row.appendChild(date)

      row.appendChild(mkMore(node, nm))

      row.ondragstart = (e) => {
        const ids = mgrSel.has(node.id) ? [...mgrSel] : [node.id]
        e.dataTransfer.setData('text/bm-id', ids.join(','))
        e.dataTransfer.effectAllowed = 'move'
      }
      row.onclick = () => { ctx.openTab(node.url); closeMgr() }
      // 右键与抽屉里用的是同一个 nodeMenu：措辞、条目、顺序完全一致
      row.oncontextmenu = (e) => {
        e.preventDefault()
        if (mgrSel.has(node.id) && mgrSel.size > 1) {
          // 多选时右键 = 对整批动手，不然选了半天还要再逐条来一次
          ctx.menu([
            {
              label: '移动 ' + mgrSel.size + ' 项到…',
              onclick: () => {
                ctx.menu(folderOptions().map(o => ({
                  label: o.label,
                  onclick: () => {
                    for (const id of mgrSel) bm.move(id, o.id)
                    bm.save(); const c = mgrSel.size; mgrSel.clear(); renderMgr(); refreshBar(); refreshPins()
                    ctx.notify('已移动 ' + c + ' 项到「' + o.label + '」')
                  },
                })), e.clientX, e.clientY)
              },
            },
            { sep: true },
            { label: '删除这 ' + mgrSel.size + ' 项', danger: true, onclick: () => removeMany([...mgrSel]) },
          ], e.clientX, e.clientY)
          return
        }
        nodeMenu(node, { x: e.clientX, y: e.clientY, renameEl: nm })
      }
      return row
    }

    function mgrTile(item, bm) {
      const node = item.node
      const t = el('div', 'bm-tile' + (mgrSel.has(node.id) ? ' sel' : ''))
      t.title = node.url
      t.draggable = true
      t.appendChild(favNode(node, 40))
      const nm = el('div', 'nm', node.name || hostOf(node.url))
      t.appendChild(nm)
      t.onclick = () => { ctx.openTab(node.url); closeMgr() }
      t.oncontextmenu = (e) => {
        e.preventDefault()
        nodeMenu(node, { x: e.clientX, y: e.clientY, renameEl: nm })
      }
      t.ondragstart = (e) => {
        const ids = mgrSel.has(node.id) ? [...mgrSel] : [node.id]
        e.dataTransfer.setData('text/bm-id', ids.join(','))
      }
      return t
    }

    function toggleSel(id) {
      if (mgrSel.has(id)) mgrSel.delete(id); else mgrSel.add(id)
      renderListOnly()   // 行上的 .sel 由重画带出来，不手改 class —— 手改必然与状态不同步
    }

    function renameFolderInline(anchor, id, name) {
      const inp = el('input', 'bm-nav-input')
      inp.value = name || ''
      inp.placeholder = '集合名称'
      anchor.replaceWith(inp)
      inp.focus()
      const commit = (save) => {
        const v = inp.value.trim()
        if (save && v) {
          if (id) bm.rename(id, v)
          else { bm.addFolder(v); ctx.notify('已新建集合「' + v + '」') }
          bm.save()
        }
        renderMgr()
      }
      inp.onblur = () => commit(true)
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(true) }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commit(false) }
        e.stopPropagation()
      }
    }
  }

  // 管理页快捷键挂在 document 上（不是卡片上）：行本身不可聚焦，
  // 挂在卡片里等于「点了行以后快捷键就失灵」。开关随 open/close 成对。
  function mgrKeydown(e) {
    if (!mgrEl || !mgrEl.classList.contains('open')) return
    const t = e.target
    const inField = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')
    if (inField) return
    if (e.metaKey && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      for (const it of mgrData()) mgrSel.add(it.node.id)
      renderMgr()
    } else if (e.metaKey && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      const s = mgrEl.querySelector('.bm-mgr-search input')
      if (s) { try { s.focus() } catch (_e) {} }
    } else if (e.key === 'Backspace' || e.key === 'Delete') {
      if (!mgrSel.size) return
      e.preventDefault()
      removeMany([...mgrSel])
    }
  }

  function fmtDate(ms) {
    if (!ms) return ''
    const d = new Date(ms)
    const now = new Date()
    if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日'
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月'
  }

  // ===== 注册 =====
  OpenLoom.register({
    id: 'bookmarks',
    name: '书签',
    description: '收藏、集合、书签栏与整理页',
    icon: 'bookmark',
    glyph: '书',
    color: '#ff9f0a',
    slots: ['grid', 'sidebar-panel', 'toolbar'],

    activate(h) {
      ctx = h
      h.style(`
        /* ================= 抽屉 ================= */
        .bm-panel { display: flex; flex-direction: column; height: 100%; min-height: 0; }

        /* 搜索框：与命令面板 #pal-input 完全同尺寸（36 高 / 14px），右端内联两个动作 */
        .bm-search { display: flex; align-items: center; gap: 7px; margin: 12px 16px 10px; height: 36px;
          padding: 0 5px 0 10px; border-radius: 9px; background: ${C.fill}; flex-shrink: 0; }
        .bm-search-ico { display: flex; color: ${C.weak}; flex-shrink: 0; }
        .bm-search-input { flex: 1; min-width: 0; border: none; outline: none; background: transparent;
          font: inherit; font-size: 14px; color: ${C.ink}; }
        .bm-search-input::placeholder { color: ${C.weak}; }
        .bm-search:focus-within { background: var(--ol-bg); box-shadow: 0 0 0 3px var(--ol-accent-ring); }
        .bm-search-acts { display: flex; align-items: center; gap: 1px; flex-shrink: 0; }
        .bm-act { width: 24px; height: 24px; display: flex; align-items: center; justify-content: center;
          border: none; background: transparent; border-radius: 6px; color: ${C.sub}; cursor: pointer; padding: 0;
          transition: background var(--ol-dur-instant) var(--ol-ease-standard), color var(--ol-dur-instant); }
        .bm-act:hover { background: var(--ol-hover); color: ${C.ink}; }
        .bm-act:active { background: var(--ol-press); }

        /* 集合胶囊：24 高 / radius 12 —— 复用 Spaces 语言；选中用淡蓝底（白底+阴影在白面板上等于没选） */
        .bm-chips { display: flex; gap: 6px; padding: 0 16px 10px; overflow-x: auto; flex-shrink: 0; scrollbar-width: none; }
        .bm-chips::-webkit-scrollbar { height: 0; }
        .bm-chip { display: flex; align-items: center; gap: 5px; height: 24px; padding: 0 10px; border-radius: 12px;
          border: none; background: ${C.fill}; color: var(--ol-text); font: inherit; font-size: 12px; cursor: pointer;
          white-space: nowrap; flex-shrink: 0;
          transition: background var(--ol-dur-instant) var(--ol-ease-standard); }
        .bm-chip:hover { background: var(--ol-selected); }
        .bm-chip.on { background: var(--ol-accent-soft); color: ${C.accent}; font-weight: 500; }
        .bm-chip.add { color: ${C.sub}; padding: 0 8px; }
        .bm-chip-input { height: 24px; width: 108px; border-radius: 12px; border: 1px solid ${C.accent};
          background: var(--ol-bg); padding: 0 10px; font: inherit; font-size: 12px; outline: none; flex-shrink: 0;
          color: ${C.ink}; }
        .bm-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }

        /* 面包屑：进了集合才知道自己在哪、点哪退 */
        .bm-crumbs { display: flex; align-items: center; gap: 1px; padding: 0 12px 8px; flex-shrink: 0;
          overflow-x: auto; scrollbar-width: none; }
        .bm-crumbs::-webkit-scrollbar { height: 0; }
        .bm-crumb { border: none; background: transparent; font: inherit; font-size: 11.5px; color: ${C.sub};
          padding: 2px 5px; border-radius: 5px; cursor: pointer; white-space: nowrap; flex-shrink: 0; }
        .bm-crumb:hover { background: var(--ol-hover); color: ${C.ink}; }
        .bm-crumb.cur { color: ${C.ink}; font-weight: 500; cursor: default; }
        .bm-crumb.cur:hover { background: transparent; }
        .bm-crumb-sep { font-size: 11px; color: var(--ol-text-tertiary); flex-shrink: 0; }

        /* 列表容器 + 上下边缘渐隐：滚动截断处不硬切。
           底色必须取插件的面板色（--ol-surface-raised），不能取 --ol-bg ——
           抽屉底色比 --ol-bg 亮一档，用错就是一条洗不掉的深色带（踩过）。 */
        .bm-listwrap { position: relative; flex: 1; min-height: 0; display: flex; }
        .bm-fade { position: absolute; left: 0; right: 0; height: 20px; pointer-events: none;
          opacity: 0; transition: opacity var(--ol-dur-fast) linear; z-index: 2; }
        .bm-fade.t { top: 0; background: linear-gradient(var(--ol-surface-raised), transparent); }
        .bm-fade.b { bottom: 0; background: linear-gradient(transparent, var(--ol-surface-raised)); }
        .bm-fade.on { opacity: 1; }

        .bm-list { flex: 1; overflow-y: auto; padding: 0 8px 12px; min-height: 0; scrollbar-width: none; }
        .bm-list::-webkit-scrollbar { width: 0; }
        /* 分组头吸顶：滚动时知道自己在哪个时间段 —— 这是「列表像列表」的关键一笔 */
        .bm-group { position: sticky; top: 0; z-index: 1; background: var(--ol-surface-raised);
          font-size: 11px; color: ${C.weak}; padding: 10px 8px 4px; letter-spacing: .02em; }

        .bm-row { display: flex; align-items: center; gap: 9px; height: 38px; padding: 0 8px;
          border-radius: 8px; cursor: pointer; position: relative; }
        .bm-row:hover { background: var(--ol-hover); }
        .bm-row.sel { background: var(--ol-accent-soft); }
        .bm-row.folder .bm-fico { background: var(--ol-hover); color: ${C.sub}; border-radius: 5px; }
        .bm-chev { display: flex; color: var(--ol-text-tertiary); flex-shrink: 0; }

        .bm-fav { display: flex; align-items: center; justify-content: center; border-radius: 5px;
          color: #fff; font-weight: 500; flex-shrink: 0; }
        /* 有真图标就画图标（导入的 data: URI / 标签页的站点图标）。
           没有才退回「域名首字母 + 哈希色块」—— 那是兜底，不是设计。 */
        .bm-fav.has-img { background: transparent; }
        .bm-fav img { width: 100%; height: 100%; object-fit: contain; display: block; border-radius: inherit; }
        /* 16px 的 favicon 拉到 40px 会糊；压到八成并交给系统做对比度优化。
           站点大图（.hd）反过来：铺满整格，不要再压 —— 压了反而显小 */
        .bm-tile .bm-fav img { width: 80%; height: 80%; image-rendering: -webkit-optimize-contrast; }
        .bm-tile .bm-fav.hd img { width: 100%; height: 100%; image-rendering: auto; }
        .bm-fav.hd { background: transparent; }
        .bm-mid { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
        .bm-title { font-size: 13px; color: ${C.ink}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .bm-host { font-size: 11px; color: ${C.weak}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .bm-rename { font: inherit; font-size: 13px; color: ${C.ink}; border: 1px solid ${C.accent};
          border-radius: 5px; padding: 1px 5px; outline: none; width: 100%; background: var(--ol-bg); box-sizing: border-box; }
        .bm-more { flex-shrink: 0; width: 20px; height: 20px; border: none; background: transparent;
          border-radius: 5px; color: ${C.sub}; cursor: pointer; opacity: 0; padding: 0;
          display: flex; align-items: center; justify-content: center;
          transition: opacity var(--ol-dur-instant) linear, background var(--ol-dur-instant) linear; }
        .bm-row:hover .bm-more, .bm-row.sel .bm-more { opacity: 1; }
        .bm-more:hover { background: var(--ol-press); color: ${C.ink}; }

        /* 网格：4 列 × 图标 40。Arc 的收藏区就是这个密度：认形状，不读字 */
        .bm-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2px;
          padding: 6px 10px 16px; overflow-y: auto; flex: 1; min-height: 0; align-content: start; scrollbar-width: none; }
        .bm-grid::-webkit-scrollbar { width: 0; }
        .bm-tile { display: flex; flex-direction: column; align-items: center; gap: 7px;
          padding: 9px 3px 8px; border-radius: 10px; cursor: pointer; }
        .bm-tile:hover { background: var(--ol-hover); }
        .bm-tile.sel { background: var(--ol-accent-soft); }
        .bm-tile .bm-fav { border-radius: 10px; }
        /* 两行封顶 + 断行在词边界：word-break:break-all 会把 English 单词剁成
           「Surviv / ors」「AlibabaC / loudLinux」，读起来像乱码 */
        .bm-tile .nm { font-size: 11px; line-height: 1.35; text-align: center; color: ${C.sub};
          width: 100%; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
          overflow: hidden; word-break: break-word; overflow-wrap: anywhere; }
        .bm-tile:hover .nm { color: ${C.ink}; }
        .bm-tile.folder .bm-fico { background: var(--ol-hover); color: ${C.sub}; }

        /* 空态：一个图标 + 一句说明 + 一个能点的动作（空态不是墓碑） */
        .bm-empty { display: flex; flex-direction: column; align-items: center; gap: 9px;
          padding: 44px 22px; text-align: center; grid-column: 1 / -1; }
        .bm-empty .ic { width: 44px; height: 44px; border-radius: 12px; display: flex; align-items: center;
          justify-content: center; background: ${C.fill}; color: ${C.weak}; }
        .bm-empty .t { font-size: 13px; color: ${C.sub}; }
        .bm-empty .s { font-size: 11.5px; color: ${C.weak}; line-height: 1.6; max-width: 240px; }
        .bm-empty .btn { margin-top: 2px; height: 28px; padding: 0 12px; border-radius: 7px;
          border: 0.5px solid ${C.lineStrong}; background: var(--ol-bg); color: ${C.ink};
          font: inherit; font-size: 12px; cursor: pointer; }
        .bm-empty .btn:hover { background: var(--ol-hover); }

        /* ================= 书签栏 ================= */
        .bm-bar { height: 32px; display: flex; align-items: center; padding: 0 4px 0 8px;
          background: var(--ol-glass-bar); backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
          border-bottom: 1px solid var(--ol-hairline); }
        .bm-bar.pinned { background: ${C.fill}; backdrop-filter: none; -webkit-backdrop-filter: none;
          border-bottom: 1px solid var(--ol-line); }
        .bm-bar-inner { flex: 1; min-width: 0; display: flex; align-items: center; gap: 2px;
          overflow: hidden; white-space: nowrap; }
        .bm-bar-item { display: flex; align-items: center; gap: 6px; height: 24px; padding: 0 7px;
          border: none; background: transparent; border-radius: 6px; font: inherit; font-size: 12.5px;
          color: ${C.ink}; cursor: pointer; flex-shrink: 0; max-width: 180px; }
        .bm-bar-item:hover { background: var(--ol-hover); }
        .bm-bar-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .bm-bar-folder { display: flex; color: ${C.sub}; }
        .bm-bar-empty { font-size: 11.5px; color: ${C.weak}; padding-left: 2px; }
        .bm-bar-tail { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
        .bm-bar-more, .bm-bar-pin { width: 24px; height: 24px; display: none; align-items: center;
          justify-content: center; border: none; background: transparent; border-radius: 6px;
          color: ${C.sub}; cursor: pointer; padding: 0; }
        .bm-bar-pin { display: flex; }
        .bm-bar-more:hover, .bm-bar-pin:hover { background: var(--ol-hover); color: ${C.ink}; }
        .bm-bar-pin.on { color: ${C.accent}; background: var(--ol-accent-soft); }
        .bm-bar.drop-over { box-shadow: inset 0 0 0 2px var(--ol-accent); }

        /* ================= 管理页 ================= */
        .bm-mgr { position: fixed; inset: 0; z-index: var(--z-modal); background: var(--ol-scrim);
          display: none; align-items: center; justify-content: center; }
        .bm-mgr.open { display: flex; }
        .bm-mgr-card { width: 940px; max-width: calc(100vw - 64px); height: 80vh; max-height: calc(100vh - 64px);
          background: var(--ol-bg); border-radius: var(--ol-radius-lg); border: 0.5px solid ${C.lineStrong};
          box-shadow: var(--ol-shadow-floating); display: flex; flex-direction: column; overflow: hidden; outline: none; }
        .bm-mgr-head { height: 46px; flex-shrink: 0; display: flex; align-items: center;
          padding: 0 12px 0 18px; border-bottom: 0.5px solid ${C.line}; }
        .bm-mgr-title { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 9px; }
        .bm-mgr-title b { font-size: 15px; font-weight: 500; color: ${C.ink}; letter-spacing: -0.1px; }
        .bm-mgr-title span { font-size: 11.5px; color: ${C.weak}; }
        .bm-mgr-x { width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;
          border: none; background: transparent; border-radius: 6px; color: ${C.sub}; cursor: pointer; padding: 0; }
        .bm-mgr-x:hover { background: var(--ol-hover); color: ${C.ink}; }

        .bm-mgr-body { flex: 1; display: flex; min-height: 0; }

        /* 左栏：文件夹树。灰底、无图标重负、选中＝白底 + 左 3px 强调条（与设置页同一条视觉规矩） */
        .bm-mgr-nav { width: 186px; flex-shrink: 0; padding: 8px 8px 10px; overflow-y: auto;
          background: ${C.fill}; border-right: 0.5px solid ${C.line}; scrollbar-width: none; }
        .bm-mgr-nav::-webkit-scrollbar { width: 0; }
        .bm-nav-item { position: relative; display: flex; align-items: center; gap: 6px; height: 28px;
          padding-right: 8px; border-radius: 6px; cursor: pointer; color: ${C.sub}; font-size: 13px;
          transition: background var(--ol-dur-instant) var(--ol-ease-standard); }
        .bm-nav-item:hover { background: var(--ol-hover); color: ${C.ink}; }
        .bm-nav-item.on { background: var(--ol-bg); color: ${C.ink}; font-weight: 500;
          box-shadow: 0 0 0 0.5px var(--ol-line); }
        .bm-nav-item.on::before { content: ''; position: absolute; left: 3px; top: 7px; bottom: 7px;
          width: 3px; border-radius: 2px; background: ${C.accent}; }
        .bm-nav-item .gi { display: flex; flex-shrink: 0; opacity: .75; }
        .bm-nav-item .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .bm-nav-item .ct { font-size: 11px; color: ${C.weak}; font-variant-numeric: tabular-nums; flex-shrink: 0; }
        .bm-nav-item.drop { box-shadow: inset 0 0 0 2px ${C.accent}; }
        .bm-nav-add { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px;
          margin-top: 6px; border-radius: 6px; cursor: pointer; color: ${C.weak}; font-size: 12.5px; }
        .bm-nav-add:hover { background: var(--ol-hover); color: ${C.ink}; }
        .bm-nav-input { height: 26px; width: calc(100% - 12px); margin: 1px 6px; border-radius: 6px;
          border: 1px solid ${C.accent}; background: var(--ol-bg); color: ${C.ink};
          padding: 0 8px; font: inherit; font-size: 12.5px; outline: none; box-sizing: border-box; }

        /* 右栏 */
        .bm-mgr-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
        .bm-mgr-tools { height: 44px; flex-shrink: 0; display: flex; align-items: center; gap: 8px;
          padding: 0 14px; border-bottom: 0.5px solid ${C.line}; }
        .bm-mgr-search { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; height: 28px;
          padding: 0 9px; border-radius: 7px; background: ${C.fill}; color: ${C.weak}; }
        .bm-mgr-search input { flex: 1; min-width: 0; border: none; outline: none; background: transparent;
          font: inherit; font-size: 12.5px; color: ${C.ink}; }
        .bm-mgr-search input::placeholder { color: ${C.weak}; }
        .bm-mgr-search:focus-within { background: var(--ol-bg); box-shadow: 0 0 0 3px var(--ol-accent-ring); }
        .bm-tool { display: flex; align-items: center; gap: 5px; height: 28px; padding: 0 9px;
          border-radius: 7px; border: none; background: transparent; color: ${C.sub};
          font: inherit; font-size: 12.5px; cursor: pointer; flex-shrink: 0; }
        .bm-tool:hover { background: var(--ol-hover); color: ${C.ink}; }
        .bm-tool.icon { width: 28px; padding: 0; justify-content: center; }

        .bm-mgr-listwrap { flex: 1; min-height: 0; display: flex; position: relative; }
        .bm-mgr-listbox { flex: 1; min-height: 0; overflow-y: auto; scrollbar-width: none; }
        .bm-mgr-listbox::-webkit-scrollbar { width: 0; }
        /* 管理页里滚动归 listbox 一处管：内层列表与网格都不能自己再开一个滚动容器 */
        .bm-mgr-listbox .bm-list { padding: 0 8px 16px; overflow: visible; }
        .bm-mgr-listbox .bm-grid { overflow: visible; flex: none; }
        .bm-mgr-listbox .bm-group { background: var(--ol-bg); padding: 8px 10px 4px; }

        /* 管理页的行：单行 30，四段对齐（选择 / 图标+名称 / 域名 / 日期 / ⋯） */
        .bm-row.mgr { height: 30px; gap: 8px; padding: 0 10px; }
        .bm-row.mgr .bm-title { flex: 1; min-width: 0; font-size: 12.5px; }
        .bm-row.mgr .bm-host { width: 150px; flex-shrink: 0; text-align: right; font-size: 11px; }
        .bm-row.mgr .bm-date { width: 66px; flex-shrink: 0; text-align: right; font-size: 11px;
          color: ${C.weak}; font-variant-numeric: tabular-nums; }
        .bm-cb { width: 14px; height: 14px; border-radius: 4px; border: 1px solid var(--ol-line-strong);
          flex-shrink: 0; display: flex; align-items: center; justify-content: center;
          color: transparent; background: var(--ol-bg); cursor: pointer; opacity: 0;
          transition: opacity var(--ol-dur-instant) linear, background var(--ol-dur-instant) linear,
                      border-color var(--ol-dur-instant) linear; }
        /* 勾选框平时不画：每一行都挂一个空方框，列表立刻变成表单。
           悬停才浮现，选中后常亮 —— 需要批量时（⌘A）也能一次点亮全部。 */
        .bm-row.mgr:hover .bm-cb, .bm-mgr.bulk .bm-cb { opacity: 1; }
        .bm-row.mgr:hover .bm-cb { border-color: var(--ol-text-tertiary); }
        .bm-row.mgr.sel .bm-cb { opacity: 1; background: ${C.accent}; border-color: ${C.accent}; color: #fff; }
        /* 管理页的网格不能摊成 4 等分：940px 宽里一条 40px 图标被拉成 145px 的格子，
           变成「几个孤零零的方块飘着」。定宽列 + 左对齐才有档案柜的密实感。 */
        .bm-grid.mgr { padding: 10px 14px 16px; grid-template-columns: repeat(auto-fill, 88px);
          gap: 4px; justify-content: start; }
        .bm-grid.mgr .bm-tile { width: 88px; }

        /* 批量条：只有选了东西才出现 */
        .bm-batch { flex-shrink: 0; height: 44px; display: flex; align-items: center; gap: 8px;
          padding: 0 14px; border-top: 0.5px solid ${C.line}; background: ${C.fill}; }
        .bm-batch .n { flex: 1; font-size: 12px; color: ${C.sub}; }
        .bm-batch-btn { height: 26px; padding: 0 11px; border-radius: 6px; border: 0.5px solid ${C.lineStrong};
          background: var(--ol-bg); color: ${C.ink}; font: inherit; font-size: 12px; cursor: pointer; }
        .bm-batch-btn:hover { background: var(--ol-hover); }
        .bm-batch-btn.danger { color: ${C.danger}; border-color: var(--ol-danger-line); }
        .bm-batch-btn.danger:hover { background: var(--ol-danger-soft); }
        .bm-batch-btn.ghost { border-color: transparent; color: ${C.sub}; }
        .bm-batch-btn.ghost:hover { background: var(--ol-hover); }
      `)

      // 快捷键：书签这一组归插件（设置 · 快捷键里显示在「插件 · 书签」下）
      h.shortcut({ id: 'bookmarks.save', label: '收藏当前页', def: 'Mod+D', run: () => saveCurrent() })
      h.shortcut({ id: 'bookmarks.drawer', label: '打开书签抽屉', def: 'Mod+Shift+O', run: () => openDrawer() })
      h.shortcut({ id: 'bookmarks.bar', label: '显示 / 隐藏书签栏', def: 'Mod+Shift+B', run: () => toggleBar() })

      barPinned = isPinned()
      createBar()
      if (barPinned) openBar()
      refreshPins()
      // 图标升级放最后：先把界面画出来，抓到一张换一张
      upgradeIcons()
      // 数据层变化统一广播回三个视图：本插件改的、Chrome 导入的、命令面板改的，
      // 都走同一个出口 —— 之前只有插件自己调重绘，别处一改就是三处各显示各的。
      h.onDispose(ctx.bookmarks().subscribe(() => rerenderAll()))
      document.addEventListener('mousedown', onDocDown, true)
      h.onDispose(() => document.removeEventListener('mousedown', onDocDown, true))

      // Esc 关闭书签栏：壳层的层级栈通过 OpenLoom._bar 认领（谁开谁收）
      window.OpenLoom._bar = {
        isOpen: () => barOpen,
        close: () => { if (!barPinned) closeBar() },
        open: openBar, toggle: toggleBar,
        setPinned: (v) => { barPinned = !!v; localStorage.setItem(BAR_PIN_KEY, barPinned ? '1' : '0'); if (barOpen) openBar() },
      }
      // 侧边栏排序（2026-11-03）：顺序存在壳层的 miniarc.pinsbar.order 里，由 BM.pinnedItems()
      // 读 —— 但那个 key 变了不会触发 BM.subscribe（书签树本身没动），所以壳层排完序要喊一声，
      // 这里只负责按新顺序把格子重画一遍。
      window.__olRefreshPins = () => { try { refreshPins() } catch (_e) {} }
      h.onDispose(() => {
        if (window.__olRefreshPins) window.__olRefreshPins = null
        if (window.OpenLoom) window.OpenLoom._bar = null
        closeBar(); if (barEl) barEl.remove(); barEl = null
        document.removeEventListener('keydown', mgrKeydown)
        if (mgrEscOff) { mgrEscOff(); mgrEscOff = null }
        if (mgrEl) { mgrEl.remove(); mgrEl = null }
        // 侧边栏那格是壳层的，插件停用要自己腾空 —— 否则图标留在那儿，点了没人应答
        const slot = ctx && ctx.sidebarSlot ? ctx.sidebarSlot() : null
        if (slot) { slot.innerHTML = ''; slot.classList.remove('on') }
        panelRerender = null
      })
    },

    deactivate() { ctx = null },

    // 工具栏按钮 / 插件格点击 = 开抽屉（守通道分工表：抽屉负责「找」，管理页负责「整」）
    run() { openDrawer() },

    renderPanel,

    // 抽屉标题栏动作：齿轮 = 书签管理页（唯一入口，搜索框右端不再重复放一个）
    panelActions(bar) {
      const m = el('button', '')
      m.title = '书签管理页'
      m.innerHTML = ic('gear', 15)
      m.onclick = () => openMgr()
      const b = el('button', '')
      b.title = '收藏当前页（⌘D）'
      b.innerHTML = ic('plus', 15)
      b.onclick = () => saveCurrent()
      bar.append(m, b)
    },

    // 行内「⋯」菜单里的轻量设置（判据 ①：一个开关能说清就不开设置页）
    // 用 get 而不是 key：常驻状态由插件自己管（快捷键也会改它），读壳层副本会显示错
    menu: [
      {
        type: 'toggle', label: '书签栏常驻', default: false,
        get: () => barPinned && barOpen,
        run: (v) => {
          const bar = window.OpenLoom._bar
          if (!bar) return
          if (v) { bar.setPinned(true); bar.open() }
          else { bar.setPinned(false); bar.close() }
        },
      },
      { type: 'action', label: '补齐缺失的站点图标', icon: 'expand', run: () => {
        ICONS.tried.clear()
        ctx.notify('正在重新抓取站点图标 · 会逐个站点换上来')
        upgradeIcons(true)
      } },
      { type: 'action', label: '打开书签管理页', icon: 'expand', run: () => openMgr() },
    ],
  })
})()
