// bm-import.js —— 把 Chrome 导出的 bookmarks.html（Netscape 格式）转成 OpenLoom 的存储结构
//
// 用法：node tools/bm-import.js <bookmarks.html> [输出.js]
//
// 为什么要转：Chrome 导出的 HTML 里 ICON="data:image/png;base64,..." 是**内嵌的 favicon**。
// 现存的书签树只存 url + 名字，图标只能靠域名首字母配色块兜底 —— 那份数据一直在文件里，
// 只是导入时被丢掉了。这里把 ICON 一起读进来，落到节点的 fav 字段（数据模型本来就留了这个位）。
//
// 输出的是一个给渲染器用的 payload：window.__OL_BM_PAYLOAD = {...}
// 由 arcctl ui 注入后写进 localStorage，避免把 200KB JSON 塞进命令行参数。

const fs = require('node:fs')

const BM_EPOCH = 11644473600000   // 1601 → 1970 的毫秒差（Chrome 纪元）

/** Chrome 纪元微秒字符串（与壳层 bmNow() 同一口径） */
function chromeMicros(unixSec) {
  const sec = Number(unixSec)
  if (!sec) return String((Date.now() + BM_EPOCH) * 1000)
  return String((sec * 1000 + BM_EPOCH) * 1000)
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
}

function attr(tag, name) {
  const m = new RegExp(name + '\\s*=\\s*"([^"]*)"', 'i').exec(tag)
  return m ? m[1] : ''
}

function parse(html) {
  const top = []
  const stack = [top]
  let pending = null          // 刚读到的 <H3>，等它的 <DL> 来认领
  let dlDepth = 0

  const re = /<DT>\s*<H3([^>]*)>([\s\S]*?)<\/H3>|<DT>\s*<A([^>]*)>([\s\S]*?)<\/A>|<DL>|<\/DL>/gi
  let m
  while ((m = re.exec(html))) {
    const tok = m[0]
    if (tok === '<DL>') {
      dlDepth++
      if (dlDepth > 1) {
        if (pending) { stack.push(pending.children); pending = null }
        else stack.push([])
      }
      continue
    }
    if (tok === '</DL>') {
      if (dlDepth > 1) stack.pop()
      dlDepth--
      continue
    }
    const cur = stack[stack.length - 1]
    if (m[2] !== undefined) {
      const node = {
        name: decodeEntities(m[2]).trim() || '文件夹',
        type: 'folder',
        children: [],
        date_added: chromeMicros(attr(m[1], 'ADD_DATE')),
        isToolbar: /PERSONAL_TOOLBAR_FOLDER\s*=\s*"true"/i.test(m[1]),
      }
      cur.push(node)
      pending = node
    } else if (m[4] !== undefined) {
      const href = attr(m[3], 'HREF')
      if (!href) continue
      const node = {
        name: decodeEntities(m[4]).trim() || href,
        type: 'url',
        url: href,
        date_added: chromeMicros(attr(m[3], 'ADD_DATE')),
      }
      const icon = attr(m[3], 'ICON')
      if (icon && /^data:image\//.test(icon)) node.fav = icon
      cur.push(node)
    }
  }
  return top
}

function countUrls(node) {
  let n = 0
  const walk = (x) => { if (!x) return; if (x.type === 'url') n++; for (const c of x.children || []) walk(c) }
  walk(node)
  return n
}

function main() {
  const src = process.argv[2]
  if (!src) { console.error('用法: node tools/bm-import.js <bookmarks.html> [out.js]'); process.exit(1) }
  const out = process.argv[3] || '/tmp/ol-bm-payload.js'

  const html = fs.readFileSync(src, 'utf8')
  const items = parse(html)

  // 顶层通常就是 [书签栏, 其他书签] 两个 DT；不按名字硬编码也行，靠 PERSONAL_TOOLBAR_FOLDER 认书签栏
  const bar = items.find(x => x.type === 'folder' && x.isToolbar) || null
  const rest = items.filter(x => x !== bar)

  const roots = {
    bookmark_bar: {
      id: '1', name: '书签栏', type: 'folder', children: bar ? bar.children : [],
      date_added: bar ? bar.date_added : chromeMicros(),
    },
    other: {
      id: '2', name: '其他书签', type: 'folder', children: [],
      date_added: chromeMicros(),
    },
    synced: { id: '3', name: '移动设备书签', type: 'folder', children: [], date_added: chromeMicros() },
  }

  // 其余顶层项（含「其他书签」这个壳）把内容并到 other
  for (const it of rest) {
    if (it.type === 'folder') {
      for (const c of it.children || []) roots.other.children.push(c)
    } else {
      roots.other.children.push(it)
    }
  }

  // 统一编号 + parentId（壳层 load 时还会再 repair 一次，这里先给对）
  let seq = 4
  const renumber = (node, parent) => {
    node.id = String(seq++)
    if (parent) node.parentId = parent.id
    for (const c of node.children || []) renumber(c, node)
  }
  for (const k of Object.keys(roots)) renumber(roots[k], null)

  const tree = { version: 1, roots }
  const withIcon = []
  const walk = (n) => { if (!n) return; if (n.type === 'url') withIcon.push(!!n.fav); for (const c of n.children || []) walk(c) }
  walk(roots.bookmark_bar); walk(roots.other); walk(roots.synced)

  const payload = JSON.stringify(tree)
  fs.writeFileSync(out, 'window.__OL_BM_PAYLOAD = ' + payload + ';\n')

  const total = withIcon.length
  const icons = withIcon.filter(Boolean).length
  console.log('书签 ' + total + ' 条（其中带 favicon ' + icons + ' 条）')
  console.log('书签栏 ' + countUrls(roots.bookmark_bar) + ' 条 · 其他 ' + countUrls(roots.other) + ' 条')
  console.log('payload ' + (payload.length / 1024).toFixed(1) + ' KB → ' + out)
}

main()
