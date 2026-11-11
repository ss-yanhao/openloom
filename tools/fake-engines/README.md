# 本地假引擎：网页引擎的 DOM 契约回归夹具

`plugins/workbench.js` 的网页引擎通道要跟三家不同结构的站点打交道，而真实站点的
DOM 随时会改、并且**不能拿来反复试探**（2026-11-11 yanhao 明确要求：反复用极短
提示连问会被厂商风控当成自动化探测，已经出现过「拒绝回复指令」的对话）。

所以抓取/填字/发送/收尾这套逻辑的回归验证，一律用这两个离线页面，用 `file://`
打开即可，不联网、不登录、不碰任何厂商账号。

## 两个夹具各复刻什么

| 文件 | 复刻对象 | 关键契约 |
|---|---|---|
| `gemini-contract.html` | Gemini | `.ql-editor` 编辑器；有内容才出现 `aria-label="发送"` 的按钮；点发送后**插入**一个 `aria-label="停止回答"` 的按钮 + 一个空 `.response-container`；延迟后**移除**停止按钮、`.markdown` 一次性落地 |
| `chatgpt-contract.html` | ChatGPT | `#prompt-textarea` 编辑器；点发送后先放用户消息、再放一个空的 `[class*=MarkdownRoot]` 并**分四段流式追加**；**全程没有停止按钮**；用户消息容器祖先 class 含 `user-message` |

两个页面都提供 `window.__probe()` 返回当前 `{rc, md, busy, ed}` 之类的扁平状态，
方便用 `POST /eval` 或 webview 的 `executeJavaScript` 断言。

## 参数

- `?delay=N` —— 生成耗时（毫秒）。Gemini 夹具默认 2500，ChatGPT 夹具是每段间隔（默认 1500）。
- `?fail=1` —— 仅 Gemini 夹具：复刻「停止键消失、正文却永不落地」的假死，用来验证看门狗。

## 踩过的坑（改夹具时别重蹈）

1. **停止按钮必须从 DOM 里 `remove()`，不能 `display:none`。** `busy` 判据读的是
   「页面上有没有 aria-label 含停止/stop 的按钮」，隐藏节点会让 `busy` 永远为 true，
   于是 `sendWeb` 永远收不了尾 —— 第一版夹具就是这么把自己的 bug 当成了产品的 bug。
2. **ChatGPT 夹具里用户消息也是 `[class*=MarkdownRoot]`。** 这是它的真实行为（用户
   消息同样走 Markdown 渲染），所以抓取脚本必须靠祖先 `user-message` 排除；夹具不
   复刻这一条，就等于没测到最容易错的那一步。
3. **`?delay` 决定了要先改 `miniarc.plugin.workbench.list` 里那条引擎的 url。**
   夹具本身不知道顺序，测试方要在 url 上带参数。

## 怎么挂上去测

```js
// 壳层（POST /ui）
const KEY = 'miniarc.plugin.workbench.list'
const list = JSON.parse(localStorage.getItem(KEY) || '[]')
list.push({ id: 'fakegpt', kind: 'web', name: '假ChatGPT',
            url: 'file:///<repo>/tools/fake-engines/chatgpt-contract.html',
            visible: true, isDefault: false })
localStorage.setItem(KEY, JSON.stringify(list))
window.OpenLoom.get('workbench').api.engine('web:fakegpt')
```

测完记得把这条从清单里删掉、把引擎切回用户的模型、并把 `#wb-layer` 里对应的
slot webview 连同它的 wrap 一起移除 —— 假引擎不能留在用户的侧边栏清单里。
