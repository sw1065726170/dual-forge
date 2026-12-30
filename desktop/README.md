# AI 娘派遣所 · Dual Forge

Windows x64 便携版。将整个 `release/win-unpacked/` 文件夹复制到目标位置，双击其中的 `DualForge.exe`。保留同级 DLL、`locales/` 和 `resources/`。应用无需另装 Node.js。四个引擎仍依赖本机已安装并登录的 Codex、Claude、Grok 和 agy CLI。

桌面版优先读取环境变量 `PLUGIN_DATA`，默认共享 `%USERPROFILE%\.gemini\antigravity\plugin_data\dual-forge` 中的配置、任务日志和额度缓存。切换皮肤、保存配置或清空日志也会影响插件。正在运行的任务由启动它的进程管理，关窗会停止桌面版派发的任务。

## 从源码构建

桌面版直接复用仓库内的 9 张 WebP 与 12 段透明 WebM。在此目录使用 Windows x64 和 Node.js 24 运行以下命令。首次安装和获取 Electron 运行时需要联网。

```bat
cmd /c npm ci
cmd /c npm run pack:win
cmd /c npm test
cmd /c npm run smoke
```

- `node build-desktop.mjs --assets-only` 单独同步后端、正式 WebP、视频并生成图标。
- `npm run build` 还会检查前端桌面桥并生成 `dist/index.html`。构建只读取仓库上层的源码和素材。
- `npm run pack:win` 生成便携目录并执行 `node verify.mjs`，将 EXE 和角色文件的 SHA-256、图标尺寸及总字节数写入 `release/verification.json`。没有配置证书时输出未签名程序。
- `npm test` 检查协议、白名单、参数和事件分片。先执行构建。
- `npm run smoke` 在独立的 `.cache/test-*/` 目录中启动真实 EXE，用本地模拟 CLI 检查面板工具、跨进程配置与日志、媒体解码、跳转、透明通道、单实例和退出清理，保存 `release/smoke.png`。截图中的额度为测试数据。

`app-lib/` 由构建脚本同步。若上层 `server.mjs` 的工具契约变动，请同步检查 `tools.mjs` 的参数和响应规则。
