// vault.js —— 密码库（2026-10-28）
// ============================================================================
// 职责：存/取登录凭据，其它一概不管（不做 UI、不做表单、不认识 DOM）。
//
// 三个设计选择，都是被环境逼出来的：
//
// ① 落盘只用 safeStorage，不自己写 AES。
//    macOS 下 safeStorage 的密钥存在「登录钥匙串」里，由系统保管、随用户登录解锁 ——
//    这正是 Chrome 静默解密 cookie 的那套机制。自己拿一个写死的 salt 做 AES，
//    等于把钥匙放在锁旁边（开源浏览器尤其不能这么干）。
//    系统加密不可用时**直接拒绝写入**，绝不退回明文 —— 密码文件明文落盘是最坏的失败方式。
//
// ② 整库一次性加密（不是一条一个密文）。
//    几百条密码的 JSON 只有几十 KB，一次 encryptString 足够快；
//    换来的好处是「文件里看不出你有多少个网站」，也不会因逐条加解密把代码写复杂。
//
// ③ Touch ID 只在「要看明文」时弹，读列表不弹。
//    Safari 就是这个行为：打开密码设置能看列表，点小眼睛才验指纹。
//    验过之后给 5 分钟宽限（GRACE_MS），否则自动填充每换一个站点就弹一次，没法用。
// ============================================================================
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const GRACE_MS = 5 * 60 * 1000

// host 归一化：a.com / www.a.com / https://a.com/login?x=1 → a.com
// 为什么不带协议与路径：Chrome 的密码是按「站点」存的，同一个站的不同路径共用一个密码。
function normHost(h) {
  if (!h) return ''
  let s = String(h).trim().toLowerCase()
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  s = s.split('/')[0].split('?')[0].split('#')[0]
  s = s.split('@').pop()          // 去掉 user:pass@ 前缀
  s = s.split(':')[0]             // 去掉端口
  s = s.replace(/^www\./, '')
  return s
}

// 一条记录的身份 = 站点 + 用户名。同一个站可以有多个账号，这是刚需不是边缘情况。
function idOf(host, username) {
  return crypto.createHash('sha1').update(host + '|' + (username || '')).digest('hex').slice(0, 16)
}

class Vault {
  /**
   * @param {object} o
   * @param {string} o.dir                  userData 目录
   * @param {object} o.safeStorage          electron.safeStorage
   * @param {object} o.systemPreferences    electron.systemPreferences（可空）
   */
  constructor({ dir, safeStorage, systemPreferences }) {
    this.dir = dir
    this.safeStorage = safeStorage
    this.sp = systemPreferences || null
    this.cache = null
    this.graceUntil = 0
  }

  get file() { return path.join(this.dir, 'vault.bin') }

  get available() {
    try { return !!(this.safeStorage && this.safeStorage.isEncryptionAvailable()) } catch (_e) { return false }
  }

  get canTouch() {
    try { return !!(this.sp && typeof this.sp.canPromptTouchID === 'function' && this.sp.canPromptTouchID()) } catch (_e) { return false }
  }

  // ---------- 读写 ----------
  read() {
    if (this.cache) return this.cache
    let data = { v: 1, items: [] }
    if (fs.existsSync(this.file)) {
      try {
        const txt = this.safeStorage.decryptString(fs.readFileSync(this.file))
        const j = JSON.parse(txt)
        if (j && Array.isArray(j.items)) data = j
      } catch (e) {
        // 解密失败：钥匙串换了、文件被别的东西覆盖、或者根本不是我们的文件。
        // 不删、不覆盖 —— 留着让用户还能手工抢救，只是本次当空库用。
        data = { v: 1, items: [], broken: String((e && e.message) || e) }
      }
    }
    this.cache = data
    return data
  }

  write() {
    if (!this.available) throw new Error('系统加密不可用（safeStorage），拒绝写入 — 密码不能明文落盘')
    const buf = this.safeStorage.encryptString(JSON.stringify(this.cache))
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, buf, { mode: 0o600 })
    fs.renameSync(tmp, this.file)     // 原子替换：写到一半崩溃不会留下半个库
    try { fs.chmodSync(this.file, 0o600) } catch (_e) {}
  }

  // ---------- 读接口 ----------
  status() {
    const d = this.read()
    return {
      available: this.available,
      canTouch: this.canTouch,
      count: d.items.length,
      broken: d.broken || null,
      file: this.file,
    }
  }

  // 列表：永远不含明文密码（设置页只需要站点与用户名）
  list() {
    return this.read().items
      .map(({ id, host, username, name, updated, lastUsed }) => ({ id, host, username, name, updated, lastUsed }))
      .sort((a, b) => (b.lastUsed || b.updated || 0) - (a.lastUsed || a.updated || 0))
  }

  /**
   * 按站点找可填的凭据（含明文，调用方必须先过 touch）。
   * 匹配规则：完全相等优先，其次父域包含（login.a.com 能用 a.com 的密码）；
   * 不做「子域反哺」（a.com 不自动用 login.a.com 的密码）—— 那会把别的系统的凭据带过来。
   */
  match(host, limit = 5) {
    const h = normHost(host)
    if (!h) return []
    const hits = this.read().items.filter((it) => it.host === h || h.endsWith('.' + it.host))
    hits.sort((a, b) => {
      const ea = a.host === h ? 0 : 1
      const eb = b.host === h ? 0 : 1
      if (ea !== eb) return ea - eb
      return (b.lastUsed || b.updated || 0) - (a.lastUsed || a.updated || 0)
    })
    return hits.slice(0, limit).map((it) => ({ id: it.id, host: it.host, username: it.username, password: it.password, name: it.name }))
  }

  // ---------- 写接口 ----------
  upsert({ host, username, password, name }) {
    const h = normHost(host)
    if (!h) throw new Error('缺少站点')
    if (!password) throw new Error('缺少密码')
    const d = this.read()
    const id = idOf(h, username || '')
    const now = Date.now()
    const i = d.items.findIndex((x) => x.id === id)
    if (i >= 0) {
      d.items[i] = { ...d.items[i], password, updated: now, ...(name ? { name } : {}) }
      this.write()
      return { created: false, id }
    }
    d.items.push({ id, host: h, username: username || '', password, name: name || '', created: now, updated: now, lastUsed: 0 })
    this.write()
    return { created: true, id }
  }

  remove(id) {
    const d = this.read()
    const before = d.items.length
    d.items = d.items.filter((x) => x.id !== id)
    if (d.items.length === before) return { removed: 0 }
    this.write()
    return { removed: before - d.items.length }
  }

  // 自动填充用过一次就记一下：下次匹配时把常用的排前面
  markUsed(id) {
    const it = this.read().items.find((x) => x.id === id)
    if (!it) return
    it.lastUsed = Date.now()
    try { this.write() } catch (_e) {}
  }

  // 批量导入（Chrome 迁移）：同 id 的覆盖密码并计数，不产生重复条目
  importMany(list) {
    const d = this.read()
    const now = Date.now()
    let added = 0, updated = 0
    for (const r of list || []) {
      const h = normHost(r.host)
      if (!h || !r.password) continue
      const id = idOf(h, r.username || '')
      const i = d.items.findIndex((x) => x.id === id)
      if (i >= 0) {
        if (d.items[i].password !== r.password) { d.items[i].password = r.password; d.items[i].updated = now; updated++ }
      } else {
        d.items.push({ id, host: h, username: r.username || '', password: r.password, name: r.name || '', created: now, updated: now, lastUsed: 0 })
        added++
      }
    }
    if (added || updated) this.write()
    return { added, updated, total: d.items.length }
  }

  // ---------- Touch ID ----------
  // 返回 { ok } 或 { ok:false, error }。不支持 Touch ID 的机器直接放行（降级），
  // 但要在 UI 上说明「本机不支持指纹，密码只受系统登录密码保护」。
  async touch(reason) {
    if (!this.canTouch) return { ok: true, skipped: true }
    if (Date.now() < this.graceUntil) return { ok: true, cached: true }
    try {
      await this.sp.promptTouchID(reason || '查看已保存的密码')
      this.graceUntil = Date.now() + GRACE_MS
      return { ok: true }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  }

  // 手动上锁（设置页「立即锁定」/ 窗口失焦超时都能用）
  lock() { this.graceUntil = 0; this.cache = null }
}

module.exports = { Vault, normHost, idOf }
