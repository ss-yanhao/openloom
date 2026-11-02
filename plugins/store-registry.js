// plugins/store-registry.js —— 插件商店清单（v1，本地内置）
//
// 为什么是 .js 不是 .json：外壳以 file:// 加载，fetch 本地 JSON 会被 origin=null 拦掉，
// 而 <script> 同步加载没有这个问题。远程 registry 后续由主进程拉取后注入同一个对象。
//
// 条目格式（与插件 manifest v2 对齐）：
//   {
//     id, name, version, author, description,
//     icon?, color?, slots: [...],
//     repo?: 'owner/repo',                  // GitHub 来源（S2 自动收集后的产物）
//     download?: 'https://…/plugin.zip',    // 有值才可一键安装
//     sha256?: '…',                         // S1 起强制：校验下载包，防止中间人替换
//     homepage?: 'https://…',
//     verified?: true,                      // 过了 registry CI 的三项校验（schema/权限/包一致）
//     builtin?: true                        // 仓库内自带，已随应用分发
//   }
//
// 商店的设计取向（DESIGN.md「插件商店设计提案」）：
//   GitHub 是仓库，我们只维护一份**索引**——不做上传服务、账号、评分。
//   收集靠 topic `openloom-plugin`；收录靠自动 PR；客户端只认这份 index.json。
//   Chrome 扩展永远不进这里，它的来源是 Chrome Web Store（两条通道分开）。
//
// 安装链路（已实现）：拿到 zip → 主进程解压 + 校验 manifest.json → 落到 <userData>/plugins/<id>
//                     → 重载激活（OpenLoom.register 支持宿主就绪后注册，不用重启应用）。
// 商店本体（账号、评分、搜索）不在这一版，这一版只保证「清单可换源、条目可安装」。
window.OPENLOOM_REGISTRY = {
  version: 1,
  updatedAt: '2026-10-22',
  plugins: [],
}
