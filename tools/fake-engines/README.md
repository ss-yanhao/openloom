# 本地假引擎：网页引擎的 DOM 契约回归夹具

`plugins/workbench.js` 的网页引擎通道要跟三家不同结构的站点打交道，而真实站点的
DOM 随时会改、并且**不能拿来反复试探**（2026-11-11 yanhao 明确要求：反复用极短
提示连问会被厂商风控当成自动化探测，已经出现过「拒绝回复指令」的对话）。

所以抓取/填字/发送/收尾这套逻辑的回归验证，一律用这几个离线页面/本地服务，
不联网、不登录、不碰任何厂商账号。

## 三个夹具各复刻什么

| 文件 | 复刻对象 | 关键契约 |
|---|---|---|
| `gemini-contract.html` | Gemini | `.ql-editor` 编辑器；有内容才出现 `aria-label="发送"` 的按钮；点发送后**插入**一个 `aria-label="停止回答"` 的按钮 + 一个空 `.response-container`；延迟后**移除**停止按钮、`.markdown` 一次性落地 |
| `chatgpt-contract.html` | ChatGPT | `#prompt-textarea` 编辑器；点发送后先放用户消息、再放一个空的 `[class*=MarkdownRoot]` 并**分四段流式追加**；**全程没有停止按钮**；用户消息容器祖先 class 含 `user-message` |
| `net-contract-server.js` | 真实的提交请求 | **必须跑在 http 上**（`node` 起服务）：提交时真的 `fetch('/fake/generate')`，服务端回 SSE 逐段吐正文。按钮只在有内容时出现 + **整页没有停止按钮** —— 于是「发出去没有 / 答完没有」**只有网络层能确定**，DOM 层什么也看不出来 |

两个页面都提供 `window.__probe()` 返回当前 `{rc, md, busy, ed}` 之类的扁平状态，
方便用 `POST /eval` 或 webview 的 `executeJavaScript` 断言。

## 参数

- `?delay=N` —— 生成耗时（毫秒）。Gemini 夹具默认 2500，ChatGPT 夹具是每段间隔（默认 1500）。
- `?fail=1` —— 仅 Gemini 夹具：复刻「停止键消失、正文却永不落地」的假死，用来验证看门狗。
- `?bare=1` —— 仅网络夹具：正文写进一个**没有任何已知 class** 的容器里，复刻「站点改版、
  选择器全废、但请求一切正常」。这条是用来验证网络层能不能独立判断「发出去没有、
  答完没有」—— 插件的正确反应是**几秒内如实报错**，而不是傻等 210 秒。
- 网络夹具的端口：`node tools/fake-engines/net-contract-server.js 8899`，页面在
  `http://127.0.0.1:8899/fake.html`。

## 踩过的坑（改夹具时别重蹈）

1. **停止按钮必须从 DOM 里 `remove()`，不能 `display:none`。** `busy` 判据读的是
   「页面上有没有 aria-label 含停止/stop 的按钮」，隐藏节点会让 `busy` 永远为 true，
   于是 `sendWeb` 永远收不了尾 —— 第一版夹具就是这么把自己的 bug 当成了产品的 bug。
2. **ChatGPT 夹具里用户消息也是 `[class*=MarkdownRoot]`。** 这是它的真实行为（用户
   消息同样走 Markdown 渲染），所以抓取脚本必须靠祖先 `user-message` 排除；夹具不
   复刻这一条，就等于没测到最容易错的那一步。
3. **`?delay` 决定了要先改 `miniarc.plugin.workbench.list` 里那条引擎的 url。**
   夹具本身不知道顺序，测试方要在 url 上带参数。
4. **网络夹具必须走 http，不能用 `file://`。** 用 `file://` 打开就没有网络请求可听，
   「旁听提交请求」这条通路等于没测 —— 这是它和另外两个夹具唯一的结构差异。
5. **SSE 在 Chromium 里不以 `loadingFinished` 收尾。** 实测：同一个端点，普通 `fetch`
   报 `loadingFinished`；用 `getReader()` 逐块读就报 `net::ERR_ABORTED`，此时
   `Network.getResponseBody` 会回 `No data found for resource with given identifier`。
   所以判「结束」不能等那个事件，只能看 `Network.dataReceived` 的最后一拍 + 静默时长
   （`main.js` 的 `netOnEvent` 记的就是 `bytes / chunks / lastDataAt`）。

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
网络夹具还要把 `node` 进程停掉（`pkill -f net-contract-server.js`）。

## 已经用这些夹具验过什么（防止重复劳动）

| 场景 | 期望 | 实测 |
|---|---|---|
| Gemini 夹具（`?delay=2500`） | 2.5s 出正文、停止键回弹 | ✅ 约 3.6s 落地 |
| ChatGPT 夹具 | 无停止键也能收尾（靠正文稳定） | ✅ 约 1.2s 首字 |
| 网络夹具（正常契约） | 靠网络确认起止，正文从 DOM 拿 | ✅ 约 4s 收尾 |
| 网络夹具（`?bare=1`） | 网络确认「发出去且答完」，但正文无处可取 → **如实报错** | ✅ 3.2s 报「请求发出去也收全了，但页面上没渲染出正文」 |
