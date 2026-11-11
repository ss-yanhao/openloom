// dsh-headless.js —— 让 `dsh headless` 真正能回答一句话（2026-11-10）
// ============================================================================
// 起因是一句很干脆的报错：
//
//   dsh: MISSING_CREDENTIAL: llm-deepseek: no API key for provider route
//        "deepseek-official"; store DEEPSEEK_API_KEY through the credentials
//        service … or export DEEPSEEK_API_KEY in the launching environment
//
// 拆开看有三个坑，一个都不是「没配 key」：
//
// ① headless profile 把本地凭证插件**关掉了**。
//    `~/.dsh/.credentials.yaml` 里明明躺着 DEEPSEEK_API_KEY，但 composed 配置里是
//    `- id: credentials / disabled: true`。所以 key 有、读不到。必须 `--patch` 打开它。
//
// ② 打开了以后会撞 `QUOTA: Insufficient Balance`。
//    DeepSeek 官方账号余额不足，这条路不能当默认。正解是把 web profile 里那套
//    `llm-pi-ai` providers（auto / 硅基流动 / 小米 …）一起带进 headless，再把
//    `agent-default-model` 指到其中一条能用的上。实测这样 8~11 秒就能拿到回答。
//
// ③ dsh 的启动器是 `#!/usr/bin/env node`，而 Electron 主进程的 PATH 只有
//    `/usr/bin:/bin:/usr/sbin:/sbin` —— 没有 node。不注入 PATH 就直接
//    `env: node: No such file or directory`，连 dsh 自己都起不来。
//
// 为什么不把 providers 写死在仓库里：那里面是**本机的网关地址和模型清单**，写进仓库
// 等于把家用地址发给所有人（main.js 顶部那条铁律就是这么来的）。所以这里在运行时
// 从用户自己的 `~/.dsh/profiles/web/cordis.patch.yml` 里把 `llm-pi-ai` 整段抄过来，
// 拼成一份临时 patch 文件交给 `--patch`。
// ============================================================================
const fs = require('fs')
const path = require('path')

// 从一份 patch 列表里切出某个 id 的整段。切成「从 `- id: X` 到下一个 `- ` 行」就够了 ——
// 顶层条目在 patch 文件里永远是列首的 `- `，比按缩进递归解析可靠得多。
function sliceBlock(text, id) {
  const lines = String(text || '').split('\n')
  const start = lines.findIndex((l) => l === '- id: ' + id || l.startsWith('- id: ' + id + '\n'))
  if (start < 0) return ''
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^- /.test(lines[i])) { end = i; break }
  }
  return lines.slice(start, end).join('\n').replace(/\s+$/, '')
}

// 从 llm-pi-ai 段里读出 { provider: { models: [...] } }。
// 只认两种行：比 `providers:` 多缩进两格的 `name:` 是 provider，再深的 `- id: xxx` 是模型。
// 不去解析 apiKeyEnv / baseURL —— 那些原样留在抄过来的整段里，这里只要名字做校验。
function parseProviders(block) {
  const lines = String(block || '').split('\n')
  const pi = lines.findIndex((l) => /^\s*providers:\s*$/.test(l))
  if (pi < 0) return {}
  const baseIndent = lines[pi].match(/^\s*/)[0].length
  const out = {}
  let cur = null
  for (let i = pi + 1; i < lines.length; i++) {
    const l = lines[i]
    if (!l.trim() || /^\s*#/.test(l)) continue
    const ind = l.match(/^\s*/)[0].length
    if (ind <= baseIndent) break
    const prov = l.match(/^(\s+)([A-Za-z0-9_.\-]+):\s*$/)
    if (prov && prov[1].length === baseIndent + 2) {
      cur = prov[2]
      if (!out[cur]) out[cur] = { models: [] }
      continue
    }
    const model = l.match(/^(\s*)-\s+id:\s*(.+?)\s*$/)
    if (model && cur) out[cur].models.push(model[2])
  }
  return out
}

// 选「默认模型」：显式指定 > web profile 的默认 > auto > 第一个有模型的 provider。
// 每个候选都要在 providers 里真的存在，否则 dsh 会甩一句
// `NO_ADAPTER: no adapter registered for provider "antigravity"` ——
// 这正是「直接拿 web profile 当 overlay」时的翻车方式，必须自己复核。
function pickModel(providers, want, webDefault) {
  const usable = (p, m) => {
    if (!p || !providers[p]) return false
    const list = providers[p].models
    return !list.length || !m || list.includes(m) || list.includes('auto')
  }
  if (want && want.provider && usable(want.provider, want.model)) {
    const list = providers[want.provider].models
    const model = (want.model && list.includes(want.model)) ? want.model : (list[0] || want.model)
    return { provider: want.provider, model }
  }
  if (webDefault && webDefault.provider && usable(webDefault.provider, webDefault.model)) {
    const list = providers[webDefault.provider].models
    const model = (webDefault.model && list.includes(webDefault.model)) ? webDefault.model : (list[0] || webDefault.model)
    return { provider: webDefault.provider, model }
  }
  if (providers.auto && providers.auto.models.length) return { provider: 'auto', model: providers.auto.models[0] }
  for (const p of Object.keys(providers)) {
    if (providers[p].models.length) return { provider: p, model: providers[p].models[0] }
  }
  return null
}

// 生成 headless 用的 patch 文本。cfg 里用得到的只有 dshModel（"provider/model"）。
function buildPatch(cfg, opts) {
  const home = (opts && opts.home) || process.env.HOME || ''
  const profileFile = (opts && opts.webPatch) ||
    path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml')
  let webText = ''
  try { webText = fs.readFileSync(profileFile, 'utf8') } catch (_e) { /* 没装 web profile 就只开凭证 */ }

  const piBlock = sliceBlock(webText, 'llm-pi-ai')
  const providers = parseProviders(piBlock)

  // web profile 的默认模型拿来做第二候选（它多半就是用户平时在用的那个）
  let webDefault = null
  const dmBlock = sliceBlock(webText, 'agent-default-model')
  if (dmBlock) {
    const p = dmBlock.match(/^\s*provider:\s*(.+?)\s*$/m)
    const m = dmBlock.match(/^\s*model:\s*(.+?)\s*$/m)
    if (p) webDefault = { provider: p[1].replace(/['"]/g, ''), model: m ? m[1].replace(/['"]/g, '') : '' }
  }

  // 用户自己填的 dshModel（设置 · AI 工作台 · 默认模型），格式 "provider/model"
  let want = null
  const raw = String((cfg && cfg.dshModel) || '').trim()
  if (raw) {
    const i = raw.indexOf('/')
    want = i < 0 ? { provider: raw, model: '' } : { provider: raw.slice(0, i), model: raw.slice(i + 1) }
  }

  const picked = pickModel(providers, want, webDefault)
  const out = [
    '# 由 OpenLoom 生成 · 每次提问前按当前配置重写，不要手改。',
    '# 目的：让 headless profile 读得到本地凭证，并有一条款式能用的模型通路。',
    '- id: credentials',
    "  name: '@deepseek-ai/dsh-credentials-local'",
    '  disabled: false',
  ]
  if (piBlock) out.push(piBlock)
  if (picked) {
    out.push('- id: agent-default-model')
    out.push("  name: '@deepseek-ai/dsh-agent-default-model'")
    out.push('  config:')
    out.push('    provider: ' + picked.provider)
    out.push('    model: ' + picked.model)
  }
  return { text: out.join('\n') + '\n', picked, providers, hasProviders: !!piBlock }
}

// 把 patch 落到 userData 下（仓库外，随配置一起活）。内容没变就不重写，省得每次提问都动磁盘。
function ensurePatchFile(cfg, opts) {
  const dir = (opts && opts.dir) || require('electron').app.getPath('userData')
  const file = path.join(dir, 'dsh-headless-patch.yml')
  const built = buildPatch(cfg, opts)
  let old = ''
  try { old = fs.readFileSync(file, 'utf8') } catch (_e) { /* 第一次没有 */ }
  if (old !== built.text) {
    try { fs.writeFileSync(file, built.text, { mode: 0o600 }) }
    catch (err) { console.error('[dsh] 写补丁失败:', err.message) }
  }
  return { file, ...built }
}

// spawn 用的环境：把 node 所在目录补进 PATH。
// dsh 的启动器是 `#!/usr/bin/env node`，而 Electron 主进程的 PATH 里没有 node ——
// 不补这一步报的是 `env: node: No such file or directory`，看起来像「dsh 没装」，很误导。
function spawnEnv(bin) {
  const home = process.env.HOME || ''
  const extra = [
    bin ? path.dirname(bin) : '',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local/bin'),
    path.join(home, '.local/dsh-runtime/bin'),
  ].filter(Boolean)
  const cur = String(process.env.PATH || '').split(':').filter(Boolean)
  const PATH = [...new Set([...extra, ...cur])].join(':')
  return { ...process.env, PATH }
}

// 供设置页/诊断列出可选模型（不联网、只读本地 profile）
function listModels(opts) {
  const built = buildPatch({}, opts)
  const out = []
  for (const [p, v] of Object.entries(built.providers)) {
    for (const m of v.models) out.push(p + '/' + m)
  }
  return out
}

module.exports = { buildPatch, ensurePatchFile, spawnEnv, listModels, sliceBlock, parseProviders, pickModel }
