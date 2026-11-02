// vault-probe —— 只读探针：确认密码库要用的两件系统能力在本机成立。
//   safeStorage   ：把明文交给系统加密（macOS 下密钥由「登录钥匙串」保管）
//   Touch ID      ：systemPreferences.canPromptTouchID / promptTouchID
//
// ⚠️ 这个脚本**不会**真的弹指纹（那会打扰人）。只问「能不能」，不触发。
// 跑法（必须先把 ELECTRON_RUN_AS_NODE 摘掉，否则 electron 会按 node 跑）：
//   env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron \
//     tools/vault-probe.js --no-sandbox
const { app, safeStorage, systemPreferences } = require('electron')

// 不抢焦点、不占 Dock：纯读能力，跑完就退
if (app.dock) { try { app.dock.hide() } catch (_e) {} }

app.whenReady().then(() => {
  const out = {
    electron: process.versions.electron,
    platform: process.platform,
    safeStorage: { api: !!safeStorage },
    touchID: { api: typeof systemPreferences.canPromptTouchID }
  }
  try {
    out.safeStorage.available = safeStorage.isEncryptionAvailable()
    out.safeStorage.backend = safeStorage.getSelectedStorageBackend ? safeStorage.getSelectedStorageBackend() : '(n/a)'
  } catch (e) { out.safeStorage.error = String(e.message || e) }

  // 加解密往返（只在内存在，不落盘）—— 能往返才说明钥匙串真的给到了密钥
  try {
    const enc = safeStorage.encryptString('openloom vault probe')
    out.safeStorage.cipherBytes = enc.length
    out.safeStorage.roundtrip = safeStorage.decryptString(enc) === 'openloom vault probe'
  } catch (e) { out.safeStorage.roundtrip = 'error: ' + String(e.message || e) }

  try {
    out.touchID.canPrompt = systemPreferences.canPromptTouchID()
    out.touchID.hint = out.touchID.canPrompt ? '可用（本探针不触发，避免弹窗）' : '不可用'
  } catch (e) { out.touchID.error = String(e.message || e) }

  console.log(JSON.stringify(out, null, 2))
  app.exit(0)
})
