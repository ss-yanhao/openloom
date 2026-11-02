#!/usr/bin/env node
/**
 * 令牌迁移器（一次性脚本，保留备查）
 *
 * 为什么不 sed：同一个 #fff 在 `color:` 里是「彩色底上的反白」，在 `background:` 里是
 * 「面板底色」。前者深色下必须仍是白（否则白底彩块上的字会变黑），后者必须跟随主题。
 * 所以替换必须看它落在哪个属性里 —— 这个脚本做的事就是「先判断属性，再查表」。
 *
 * 用法：
 *   node tools/tokenize.js --dry    # 只报告，不写盘（默认）
 *   node tools/tokenize.js --write  # 实际写入
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const FILE = path.join(ROOT, 'index.html')
const WRITE = process.argv.includes('--write')

// —— 要处理的区间（1-based，含端点）——
const REGIONS = [
  [98, 210],    // 地址栏下方的右键菜单 / 更多菜单 / 浮窗（侧边栏那一轮漏下的）
  [211, 297],   // 系统通知栈
  [456, 529],   // 通知历史面板 / 铃铛入口
  [530, 564],   // 契约槽位抽屉面板
  [565, 629],   // 设置界面 + 快捷键 + Chrome 设置导航
  [630, 669],   // 数据同步引导卡
  [670, 799],   // 插件页 + AI 工作台 + 行右侧控制区
  [800, 863],   // 安全模式横幅 + 恢复界面
  [979, 1058],  // 命令面板 + 内容区
  [1099, 1158], // 工具栏自定义
]

// —— 刻意不碰的区间 ——
const SKIP = [
  [298, 455],   // 任务岛：灵动岛形态，永远深色，不随主题
  [1159, 1317], // 原生驾驶舱：复刻 Gemini 配色，属于别人的皮肤
]

// 颜色字面量
const LIT = /#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}[^)]*\)/g

// 属性 → 语义档位
const TEXT = {
  '#1d1d1f': 'text', '#1f1f1f': 'text', '#3a3a3c': 'text',
  '#58585e': 'text-secondary', '#6e6e73': 'text-secondary', '#5f6368': 'text-secondary',
  '#86868b': 'text-tertiary', '#8e8e93': 'text-tertiary',
  '#a0a0a6': 'text-muted', '#a8a8ae': 'text-muted', '#9a9aa0': 'text-muted', '#8b919b': 'text-muted', '#b0b0b6': 'text-muted',
  '#0a84ff': 'accent', '#ff3b30': 'danger', '#c0392b': 'danger', '#1d7a3d': 'success',
}
const FILL = {
  '#fff': 'surface-raised', '#ffffff': 'surface-raised',
  '#fbfbfd': 'surface', '#f7f7f9': 'surface', '#f5f5f7': 'surface', '#f3f3f5': 'surface',
  '#e9e9ec': 'surface-sunken', '#e5e5ea': 'surface-sunken',
  '#d2d2d7': 'line-strong', '#d1d1d6': 'line-strong',
  'rgba(0,0,0,.03)': 'hover', 'rgba(0,0,0,0.03)': 'hover',
  'rgba(0,0,0,.04)': 'hover', 'rgba(0,0,0,0.04)': 'hover',
  'rgba(0,0,0,.045)': 'hover', 'rgba(0,0,0,0.045)': 'hover',
  'rgba(0,0,0,.05)': 'hover', 'rgba(0,0,0,0.05)': 'hover',
  'rgba(0,0,0,.06)': 'hairline', 'rgba(0,0,0,0.06)': 'hairline',
  'rgba(0,0,0,.07)': 'line', 'rgba(0,0,0,0.07)': 'line',
  'rgba(0,0,0,.075)': 'line', 'rgba(0,0,0,0.075)': 'line',
  'rgba(0,0,0,.08)': 'line', 'rgba(0,0,0,0.08)': 'line',
  'rgba(0,0,0,.09)': 'line', 'rgba(0,0,0,0.09)': 'line',
  'rgba(0,0,0,.1)': 'selected', 'rgba(0,0,0,0.1)': 'selected',
  'rgba(0,0,0,.12)': 'press', 'rgba(0,0,0,0.12)': 'press',
  'rgba(0,0,0,.14)': 'line-strong', 'rgba(0,0,0,0.14)': 'line-strong',
  'rgba(0,0,0,.28)': 'scrim', 'rgba(0,0,0,0.28)': 'scrim',
  'rgba(0,0,0,.3)': 'scrim', 'rgba(0,0,0,0.3)': 'scrim',
  'rgba(0,0,0,.32)': 'scrim', 'rgba(0,0,0,0.32)': 'scrim',
  'rgba(0,0,0,.35)': 'scrim', 'rgba(0,0,0,0.35)': 'scrim',
  'rgba(255,255,255,.94)': 'glass-1', 'rgba(255,255,255,0.94)': 'glass-1',
  'rgba(245,245,247,.95)': 'glass-2', 'rgba(245,245,247,0.95)': 'glass-2',
  'rgba(236,236,238,.95)': 'glass-3', 'rgba(236,236,238,0.95)': 'glass-3',
  'rgba(255,255,255,.6)': 'surface-tint', 'rgba(255,255,255,0.6)': 'surface-tint',
  'rgba(0,0,0,.16)': 'line-strong', 'rgba(0,0,0,0.16)': 'line-strong',
  '#0a84ff': 'accent', '#0071e3': 'accent',
  'rgba(10,132,255,.1)': 'accent-soft', 'rgba(10,132,255,0.1)': 'accent-soft',
  'rgba(10,132,255,.12)': 'accent-soft', 'rgba(10,132,255,0.12)': 'accent-soft',
  '#ff3b30': 'danger',
  '#34c759': 'success', '#30d158': 'success',
  '#ff9f0a': 'warn',
}
const BORDER = {
  '#d2d2d7': 'line-strong', '#d1d1d6': 'line-strong',
  'rgba(0,0,0,.06)': 'hairline', 'rgba(0,0,0,0.06)': 'hairline',
  'rgba(0,0,0,.07)': 'line', 'rgba(0,0,0,0.07)': 'line',
  'rgba(0,0,0,.08)': 'line', 'rgba(0,0,0,0.08)': 'line',
  'rgba(0,0,0,.1)': 'line', 'rgba(0,0,0,0.1)': 'line',
  'rgba(0,0,0,.12)': 'selected', 'rgba(0,0,0,0.12)': 'selected',
  'rgba(0,0,0,.14)': 'line-strong', 'rgba(0,0,0,0.14)': 'line-strong',
  'rgba(0,113,227,.55)': 'accent-ring', 'rgba(0,113,227,0.55)': 'accent-ring',
  '#0a84ff': 'accent',
}

// 属性 → 用哪张表。没列出的属性一律不替换（阴影、渐变停靠点等由人工判断）
function tableFor(prop) {
  if (!prop) return null
  if (prop === 'color') return TEXT
  if (prop === 'background' || prop === 'background-color') return FILL
  if (prop === 'fill' || prop === 'stroke') return FILL
  if (/^border/.test(prop) || prop === 'outline' || prop === 'outline-color') return BORDER
  return null
}

// 同一属性里，白/黑这类「反白」不替换
const NO_TOUCH_WHEN = {
  color: new Set(['#fff', '#ffffff']),
  border: new Set(['#fff', '#ffffff']),
  'border-color': new Set(['#fff', '#ffffff']),
}

function tokenName(key) {
  return 'var(--ol-' + key + ')'
}

const src = fs.readFileSync(FILE, 'utf8')
const lines = src.split('\n')
const inRange = (n, rs) => rs.some(([a, b]) => n >= a && n <= b)

let changed = 0
const leftByRegion = {}
const newLines = lines.map((line, idx) => {
  const ln = idx + 1
  if (!inRange(ln, REGIONS) || inRange(ln, SKIP)) return line
  if (!LIT.test(line)) { LIT.lastIndex = 0; return line }
  LIT.lastIndex = 0

  let out = ''
  let last = 0
  let m
  LIT.lastIndex = 0
  while ((m = LIT.exec(line))) {
    const lit = m[0].replace(/\s+/g, '')
    // 找这个字面量前面最近的属性名
    const before = line.slice(0, m.index)
    const propM = before.match(/([a-zA-Z-]+)\s*:\s*[^;{]*$/)
    const prop = propM ? propM[1] : null
    let repl = lit
    const tbl = tableFor(prop)
    if (tbl) {
      const guard = NO_TOUCH_WHEN[prop]
      if (!(guard && guard.has(lit))) {
        const key = tbl[lit]
        if (key) repl = tokenName(key)
      }
    }
    if (repl !== lit) changed++
    out += line.slice(last, m.index) + repl
    last = m.index + m[0].length
  }
  out += line.slice(last)
  return out
})

// 统计各区间剩余
for (const [a, b] of REGIONS) {
  const seg = newLines.slice(a - 1, b).join('\n')
  const rest = seg.match(LIT) || []
  leftByRegion[a + '-' + b] = rest.length
}

if (WRITE) fs.writeFileSync(FILE, newLines.join('\n'), 'utf8')

console.log((WRITE ? '已写入' : '干跑（未写盘）') + ' — 替换 ' + changed + ' 处')
console.log('\n各区间剩余字面量：')
for (const k of Object.keys(leftByRegion)) console.log('  ' + k + ': ' + leftByRegion[k])

if (process.argv.includes('--list')) {
  console.log('\n剩余明细：')
  newLines.forEach((l, i) => {
    const n = i + 1
    if (!inRange(n, REGIONS)) return
    if (!l.match(LIT)) return
    console.log('  ' + n + ': ' + l.trim().slice(0, 112))
  })
}
