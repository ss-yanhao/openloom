#!/usr/bin/env node
// tools/chrome-import.js —— 从 Chrome 搬数据到 OpenLoom（只读、零依赖）
//
// 为什么不是「实时同步」：Chrome 的数据是本地 profile 里的文件 + 系统钥匙串里的密钥，
// 没有任何官方 API 让另一个浏览器"订阅"。ego lite 的做法是**首次启动一次性迁移**
// （README 原话：asks whether to migrate your Chrome data），本质是 Chromium 自带
// importer 读一遍 Chrome 的 profile。OpenLoom 是 Electron，没有 chrome://settings/importData
// 这层封装，所以自己搬这几样：
//
//   书签   Bookmarks                      纯 JSON，直接读
//   历史   History                        SQLite（只读副本，Chrome 运行时会锁）
//   Cookie Cookies                        SQLite + 钥匙串解密 → 直接继承登录态
//   密码   Login Data                     SQLite + 同一把钥匙串密钥（默认只统计，不导出）
//   扩展   Extensions/<id>/<ver>/         unpacked 目录可直接 loadExtension
//
// macOS 的两个硬前提：
//   1) Chrome 数据目录受 TCC 保护 —— 调用方（OpenLoom.app / 终端）需要「完全磁盘访问权限」，
//      否则连 ls 都是 Operation not permitted（本机实测）。首次运行会弹系统授权。
//   2) Chrome 在运行时会锁 SQLite —— 必须先复制到临时目录再读，绝不能原地打开。
//
// 用法：
//   node tools/chrome-import.js --list                     列出所有 profile 及各项条数
//   node tools/chrome-import.js --cookies --to 8787        把 cookie 灌进运行中的 OpenLoom
//   node tools/chrome-import.js --bookmarks --out bm.json  导出书签
//   node tools/chrome-import.js --history --days 30 --out his.json
//   node tools/chrome-import.js --selftest                 自检解密链路（不碰 Chrome）
//
// 安全：默认不打印任何 cookie 值/密码，只输出计数与域名分布。

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFileSync } = require('child_process')

const CHROME_ROOT = path.join(os.homedir(), 'Library/Application Support/Google/Chrome')
const SQLITE = '/usr/bin/sqlite3'
const KEYCHAIN_SERVICE = 'Chrome Safe Storage'
const PORT = (process.env.OPENLOOM_CTRL_PORT || process.env.MINI_ARC_CTRL_PORT) || 8787

const argv = process.argv.slice(2)
const has = (k) => argv.includes(k)
const val = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d }

// ---------- 钥匙串 & 解密 ----------
function keychainSecret() {
  // macOS 会把「Chrome Safe Storage」的访问权限授给 Chrome 本身；别的程序读会弹窗
  // （用户点「允许」即可）。--selftest 不需要这一步。
  return execFileSync('security', ['find-generic-password', '-w', '-s', KEYCHAIN_SERVICE, '-a', 'Chrome'], { encoding: 'utf8' }).trim()
}

function deriveKey(secret) {
  // Chromium macOS: PBKDF2-HMAC-SHA1(secret, 'saltysalt', 1003, 16)
  return crypto.pbkdf2Sync(secret, 'saltysalt', 1003, 16, 'sha1')
}

function decryptValue(key, buf) {
  if (!buf || !buf.length) return ''
  const s = buf.toString('latin1')
  if (s.startsWith('v10') || s.startsWith('v11')) {
    const iv = Buffer.alloc(16, ' ')
    const ct = buf.subarray(3)
    const d = crypto.createDecipheriv('aes-128-cbc', key, iv)
    let out = Buffer.concat([d.update(ct), d.final()])
    // Chrome 130+ 会在明文前塞 32 字节 domain hash（仅部分平台/版本），闻到就剥掉
    if (out.length > 32) {
      const head = out.subarray(0, 32)
      const tail = out.subarray(32)
      const printable = (b) => { for (const x of b) if (x < 9 || (x > 13 && x < 32)) return false; return true }
      if (!printable(head) && printable(tail)) out = tail
    }
    return out.toString('utf8')
  }
  return buf.toString('utf8')   // 未加密（少见）
}

// ---------- 读 Chrome profile ----------
function listProfiles() {
  let names
  try { names = fs.readdirSync(CHROME_ROOT) } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      throw new Error('TCC：没有权限读 Chrome 数据目录。\n给运行这个脚本的程序（终端 / OpenLoom）\n系统设置 → 隐私与安全性 → 完全磁盘访问权限，加进来后重开。')
    }
    throw e
  }
  const dirs = names.filter((n) => n === 'Default' || /^Profile \d+$/.test(n))
  return dirs.map((name) => {
    const p = path.join(CHROME_ROOT, name)
    let label = name
    try {
      const pref = JSON.parse(fs.readFileSync(path.join(p, 'Preferences'), 'utf8'))
      label = (pref.profile && pref.profile.name) || name
    } catch (_e) {}
    return { name, label, dir: p }
  })
}

function sqliteJSON(dbPath, sql) {
  // 复制副本：Chrome 运行时会锁库，原地读会 SQLITE_BUSY / 只读失败
  const tmp = path.join(os.tmpdir(), 'openloom-chrome-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.db')
  fs.copyFileSync(dbPath, tmp)
  for (const ext of ['-wal', '-shm']) {
    if (fs.existsSync(dbPath + ext)) { try { fs.copyFileSync(dbPath + ext, tmp + ext) } catch (_e) {} }
  }
  try {
    const out = execFileSync(SQLITE, ['-readonly', '-json', tmp, sql], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    return out.trim() ? JSON.parse(out) : []
  } finally {
    for (const f of [tmp, tmp + '-wal', tmp + '-shm']) { try { fs.unlinkSync(f) } catch (_e) {} }
  }
}

function chromeTimeToMs(t) {
  // Chrome: 1601-01-01 起的微秒
  return t ? Math.round(Number(t) / 1000 - 11644473600000) : 0
}

// 书签：**整棵原样返回**（2026-10-23 yanhao 定：数据层跟着迁移数据来，不自造 schema）。
// 旧版把它压平成 {title,url,folder}，丢掉了 id / parentId / date_added 与全部层级，
// 前端再想「保持原有数据结构」就没有意义了 —— 损失发生在导入这一步。
// 输出形状 = Chrome `Bookmarks` 文件的 `{ version, roots: { bookmark_bar, other, synced } }`：
// 节点 type=folder（有 children）或 type=url（有 url），children 顺序即显示顺序。
function toChromeShape(raw) {
  if (!raw) return null
  if (raw.roots) return { version: raw.version || 1, roots: raw.roots }   // Chrome / Edge / Brave
  // Firefox 的 JSON 备份：typeCode 1=url 2=folder，uri / dateAdded(微秒, Unix 纪元)
  // 转成 Chrome 形状（唯一差异是时间纪元与字段名），不丢层级与顺序
  const toChromeTime = (us) => (us ? String(Math.round(Number(us) * 1000 + 11644473600000 * 1000)) : '0')
  let seq = 100
  const conv = (n) => {
    if (!n) return null
    if (n.typeCode === 1 || n.uri) {
      return { id: String(seq++), name: n.title || n.uri || '', type: 'url', url: n.uri || n.url || '', date_added: toChromeTime(n.dateAdded) }
    }
    return {
      id: String(seq++), name: n.title || '文件夹', type: 'folder', date_added: toChromeTime(n.dateAdded),
      children: (n.children || []).map(conv).filter(Boolean),
    }
  }
  const roots = { bookmark_bar: null, other: null, synced: null }
  for (const c of raw.children || []) {
    const conv2 = conv(c)
    if (!conv2) continue
    const rootKey = c.root === 'toolbarFolder' ? 'bookmark_bar' : c.root === 'mobileFolder' ? 'synced' : 'other'
    if (!roots[rootKey]) { conv2.name = conv2.name || ''; roots[rootKey] = conv2 } else {
      roots.other = roots.other || { id: '2', name: '其他书签', type: 'folder', date_added: '0', children: [] }
      roots.other.children.push(conv2)
    }
  }
  for (const k of Object.keys(roots)) if (!roots[k]) roots[k] = { id: String(Object.keys(roots).indexOf(k) + 1), name: '', type: 'folder', date_added: '0', children: [] }
  return { version: 1, roots }
}

function readBookmarks(prof) {
  const file = path.join(prof.dir, 'Bookmarks')
  if (!fs.existsSync(file)) return null
  try { return toChromeShape(JSON.parse(fs.readFileSync(file, 'utf8'))) } catch (_e) { return null }
}

// 统计 url 节点（树形下 length 不再等于条数）
function countBookmarks(tree) {
  let n = 0
  const walk = (node) => {
    if (!node) return
    if (node.type === 'url' && node.url) n++
    for (const c of node.children || []) walk(c)
  }
  if (tree && tree.roots) for (const k of Object.keys(tree.roots)) walk(tree.roots[k])
  return n
}

function readHistory(prof, days) {
  const db = path.join(prof.dir, 'History')
  if (!fs.existsSync(db)) return []
  const since = (Date.now() - (days || 30) * 864e5) * 1000 + 11644473600000000
  try {
    return sqliteJSON(db, `SELECT url, title, visit_count AS visits, last_visit_time AS t FROM urls WHERE last_visit_time > ${since} ORDER BY last_visit_time DESC LIMIT 5000`)
      .map((r) => ({ url: r.url, title: r.title, visits: r.visits, at: chromeTimeToMs(r.t) }))
  } catch (_e) { return [] }
}

function readCookies(prof, key, opts) {
  const db = path.join(prof.dir, 'Cookies')
  if (!fs.existsSync(db)) return []
  let rows = []
  try {
    rows = sqliteJSON(db, 'SELECT host_key, name, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite FROM cookies')
  } catch (_e) { return [] }
  const out = []
  for (const r of rows) {
    let value = ''
    try { value = decryptValue(key, Buffer.from(r.encrypted_value || '', 'latin1')) } catch (_e) { continue }
    if (!value && !opts.keepEmpty) continue
    out.push({
      domain: r.host_key,
      name: r.name,
      value,
      path: r.path || '/',
      secure: !!r.is_secure,
      httpOnly: !!r.is_httponly,
      expirationDate: r.expires_utc ? chromeTimeToMs(r.expires_utc) / 1000 : undefined,
    })
  }
  return out
}

// 密码：Login Data / logins 表，password_value 与 cookie 共用同一把钥匙串密钥。
// ⚠️ 必须用 hex() 把 BLOB 取成十六进制再 Buffer.from(...,'hex')：
//    sqlite3 的 -json 输出会把 BLOB 当文本塞进 JSON，含 0x80 以上字节的内容
//    在 utf8 往返里会被替换成 U+FFFD —— 解密于是「成功但全是乱码」。
//    这是「密钥不对」的最大误判源，实际是取数方式错了。
function readPasswords(prof, key) {
  const db = path.join(prof.dir, 'Login Data')
  if (!fs.existsSync(db)) return []
  let rows = []
  try {
    rows = sqliteJSON(db, 'SELECT origin_url, username_value, hex(password_value) AS pw_hex FROM logins')
  } catch (_e) { return [] }
  const out = []
  for (const r of rows) {
    let value = ''
    try { value = decryptValue(key, Buffer.from(r.pw_hex || '', 'hex')) } catch (_e) { continue }
    if (!value) continue                       // 用户选了「永不保存」的站点在这里被跳过
    let host = ''
    try { host = new URL(r.origin_url).hostname } catch (_e) {
      host = String(r.origin_url || '').replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split('/')[0]
    }
    if (!host) continue
    out.push({ host, username: r.username_value || '', password: value })
  }
  return out
}

function readCounts(prof, key) {
  const bm = countBookmarks(readBookmarks(prof))
  const his = readHistory(prof, 30).length
  let ck = 0
  try { ck = sqliteJSON(path.join(prof.dir, 'Cookies'), 'SELECT COUNT(*) AS n FROM cookies')[0].n } catch (_e) {}
  let pw = 0
  try { pw = sqliteJSON(path.join(prof.dir, 'Login Data'), 'SELECT COUNT(*) AS n FROM logins')[0].n } catch (_e) {}
  let ext = 0
  try { ext = fs.readdirSync(path.join(prof.dir, 'Extensions')).length } catch (_e) {}
  return { bookmarks: bm, history30d: his, cookies: ck, passwords: pw, extensions: ext }
}

// ---------- 灌进 OpenLoom ----------
async function pushCookies(cookies, port) {
  let ok = 0, fail = 0
  for (const c of cookies) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/cookies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookies: [c] }),
      })
      const j = await r.json()
      if (j && j.ok) ok += j.set || 0; else fail++
    } catch (_e) { fail++ }
  }
  return { ok, fail }
}

// ---------- 自检 ----------
function selftest() {
  const key = crypto.randomBytes(16)
  const iv = Buffer.alloc(16, ' ')
  const plain = 'hello 南山臻典 · cookie 解密自检'
  const c = crypto.createCipheriv('aes-128-cbc', key, iv)
  const enc = Buffer.concat([Buffer.from('v10'), c.update(plain, 'utf8'), c.final()])
  const back = decryptValue(key, enc)
  console.log(back === plain ? '✓ 解密链路自检通过（AES-128-CBC + v10 前缀）' : '✗ 自检失败：' + back)
  const k = deriveKey('dummy-secret')
  console.log('✓ PBKDF2 派生可用，key 长度', k.length)
}

// ---------- 主流程 ----------
async function main() {
  if (has('--selftest')) return selftest()

  const profiles = listProfiles()
  if (!profiles.length) { console.log('没找到 Chrome profile'); return }
  const pick = val('--profile')
  const prof = pick ? profiles.find((p) => p.name === pick || p.label === pick) : profiles[0]
  if (!prof) { console.log('没有这个 profile：' + pick); return }

  if (has('--list') || argv.length === 0) {
    let key = null
    try { key = deriveKey(keychainSecret()) } catch (_e) { console.log('（钥匙串未授权，只能读书签/历史条数）') }
    for (const p of profiles) {
      const c = readCounts(p, key)
      console.log(`${p.label} (${p.name})`)
      console.log(`  书签 ${c.bookmarks} · 近30天历史 ${c.history30d} · Cookies ${c.cookies} · 密码 ${c.passwords} · 扩展 ${c.extensions}`)
    }
    return
  }

  if (has('--bookmarks')) {
    const tree = readBookmarks(prof)
    const n = countBookmarks(tree)
    const out = val('--out')
    if (out) fs.writeFileSync(out, JSON.stringify(tree, null, 2))
    console.log(`书签 ${n} 条` + (out ? ` → ${out}` : ''))
    return
  }

  if (has('--history')) {
    const list = readHistory(prof, Number(val('--days', 30)))
    const out = val('--out')
    if (out) fs.writeFileSync(out, JSON.stringify(list, null, 2))
    console.log(`历史 ${list.length} 条` + (out ? ` → ${out}` : ''))
    return
  }

  if (has('--cookies')) {
    const key = deriveKey(keychainSecret())
    const list = readCookies(prof, key, {})
    const byDomain = new Map()
    for (const c of list) {
      const d = c.domain.replace(/^\./, '')
      byDomain.set(d, (byDomain.get(d) || 0) + 1)
    }
    console.log(`可解密 cookie ${list.length} 条，覆盖 ${byDomain.size} 个站点`)
    const top = [...byDomain.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
    console.log(top.map(([d, n]) => `  ${d} ×${n}`).join('\n'))
    const out = val('--out')
    if (out) fs.writeFileSync(out, JSON.stringify(list, null, 2), { mode: 0o600 })
    if (has('--to')) {
      const port = val('--to', PORT)
      const r = await pushCookies(list, port)
      console.log(`已灌入 OpenLoom：成功 ${r.ok} · 失败 ${r.fail}`)
    }
    return
  }

  console.log('用法见文件头注释（--list / --cookies --to 8787 / --bookmarks / --history / --selftest）')
}

// 作为库被主进程 require 时只导出能力，不执行 CLI 流程
module.exports = {
  CHROME_ROOT, listProfiles, readBookmarks, readHistory, readCookies, readPasswords, readCounts,
  keychainSecret, deriveKey,
}

if (require.main === module) {
  main().catch((e) => { console.error('✗ ' + (e.message || e)); process.exit(1) })
}
