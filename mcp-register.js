#!/usr/bin/env node
// mcp-register —— 把 OpenLoom 的控制面注册成 dsh 的 MCP server
//
// dsh 的 skill-mcp-manager 只认 JSON-RPC 的 MCP server（stdio / streamable-http），
// 而 OpenLoom 的 Ctrl API 本来就跑在 127.0.0.1:8787 —— 现在 /mcp 端点是标准
// Streamable HTTP，所以只要往 registry.json 里写一条 entry，dsh 重启后就会连上它。
//
// 用法：
//   node mcp-register.js             写入 / 更新（幂等；tier=eager，工具直接注册为 mcp__openloom__ol_*）
//   node mcp-register.js --on-demand tier=on-demand（要先 mcp_load 再 mcp_call，工具不直接可见）
//   node mcp-register.js --remove    从注册表摘掉
//   node mcp-register.js --port 8787 指定端口（默认按 MINI_ARC_CTRL_PORT 或 8787）
//   node mcp-register.js --dry       只打印将写入的条目，不落盘
//
// 为什么默认 eager：on-demand 档模型必须 mcp_load → mcp_call 转一层，浏览器这种「随时要用」的能力
// 多一层就废了；eager 才会注册成原生工具。代价是会话建立时 OpenLoom 没开则本会话没有工具，
// 补救是模型调 mcp_load {"name":"openloom"} 当场重连。
//
// 注意：注册表是 dsh 启动时一次性读入内存的，改完要重启 dsh web 才生效。

const fs = require('fs')
const path = require('path')
const os = require('os')

const NAME = 'openloom'
const ENTRY_ID = 'mcp-openloom'
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback
}

const PORT = Number(opt('--port', (process.env.OPENLOOM_CTRL_PORT || process.env.MINI_ARC_CTRL_PORT) || 8787))
const BASE = `http://127.0.0.1:${PORT}`
const REGISTRY = opt('--registry', path.join(os.homedir(), '.dsh', 'skill-mcp-manager', 'registry.json'))
const TIER = flag('--on-demand') ? 'on-demand' : 'eager'

async function probeTools() {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 5000)
  try {
    const r = await fetch(BASE + '/tools', { signal: ctl.signal })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const j = await r.json()
    return { server: j.server || {}, protocol: j.protocol || '', tools: Array.isArray(j.tools) ? j.tools : [] }
  } finally {
    clearTimeout(timer)
  }
}

function readRegistry() {
  if (!fs.existsSync(REGISTRY)) return { version: 1, entries: [] }
  const data = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'))
  if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) {
    throw new Error('registry.json 结构异常（期望 { version, entries }）：' + REGISTRY)
  }
  return data
}

function writeRegistry(reg) {
  fs.mkdirSync(path.dirname(REGISTRY), { recursive: true })
  const backup = `${REGISTRY}.bak-${Date.now()}`
  if (fs.existsSync(REGISTRY)) fs.copyFileSync(REGISTRY, backup)
  const tmp = `${REGISTRY}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, REGISTRY)
  return backup
}

async function main() {
  const reg = readRegistry()

  if (flag('--remove')) {
    const before = reg.entries.length
    reg.entries = reg.entries.filter((e) => e.id !== ENTRY_ID && e.name !== NAME)
    if (reg.entries.length === before) return console.log(`· 注册表里没有 ${NAME}，无需移除`)
    const backup = writeRegistry(reg)
    return console.log(`✓ 已移除 ${NAME}（备份：${backup}）—— 重启 dsh web 后生效`)
  }

  let probe = { server: {}, protocol: '', tools: [] }
  try {
    probe = await probeTools()
    console.log(`· 探测 ${BASE}/tools：${probe.tools.length} 个工具（${probe.server.title || probe.server.name || '?'}）`)
  } catch (e) {
    console.log(`! 探测失败（${e.message}）：OpenLoom 没在运行？注册仍会写入，但 dsh 连接时会失败`)
  }

  const now = new Date().toISOString()
  const existing = reg.entries.find((e) => e.id === ENTRY_ID || e.name === NAME)
  const entry = {
    id: ENTRY_ID,
    name: NAME,
    tier: TIER,
    transport: 'streamable-http',
    command: null,
    args: [],
    env: {},
    cwd: null,
    url: BASE + '/mcp',
    headers: {},
    notes: 'OpenLoom 浏览器控制面：快照 @N 引用 / 批处理脚本 / handoff-takeover 所有权。' +
      '工具：ol_status ol_snapshot ol_run ol_open ol_navigate ol_click ol_fill ol_text ol_eval ol_screenshot ol_handoff ol_takeover',
    systemEntryId: ENTRY_ID,
    managed: true,
    registeredAt: existing && existing.registeredAt ? existing.registeredAt : now,
    lastLoadAt: existing ? existing.lastLoadAt || null : null,
    lastSyncAt: now,
    disabledTools: existing && Array.isArray(existing.disabledTools) ? existing.disabledTools : [],
    serverName: probe.server.name || NAME,
    serverVersion: probe.server.version || '',
    serverTitle: probe.server.title || '',
    serverDescription: '',
    websiteUrl: '',
    instructions: 'OpenLoom 是可编程浏览器。推荐：ol_status → ol_snapshot 拿 @N → ol_click/ol_fill 操作；多步任务用 ol_run 一次跑完。',
    capabilities: { tools: { listChanged: false } },
    metaFetchedAt: probe.tools.length ? now : null,
    tools: probe.tools.map((t) => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || { type: 'object', properties: {} } })),
    protocol: probe.protocol || '',
  }

  if (existing) Object.assign(existing, entry)
  else reg.entries.push(entry)

  if (flag('--dry')) {
    console.log(JSON.stringify(entry, null, 2))
    return console.log('· --dry：未落盘')
  }
  const backup = writeRegistry(reg)
  console.log(`✓ 已写入 ${REGISTRY}（tier=${entry.tier}, url=${entry.url}, ${entry.tools.length} tools）`)
  console.log(`  备份：${backup}`)
  console.log('→ 重启 dsh web 后生效（DeepSeek Harness 面板点「重启」，或 dsh web --port 3080）')
}

main().catch((e) => {
  console.error('✗ ' + e.message)
  process.exit(1)
})
