<p align="center"><img src="assets/logo.svg" width="80" alt="Dual Forge"></p>

# AI 娘派遣所 · Dual Forge v1.3.0

在 Antigravity 面板或 Electron 独立桌面版中调度 Codex、Claude、Grok 和 Gemini。你可以让一位角色单独处理任务，也可以把开发、测试和只读审查编成流水线，在同一个面板里查看执行进度、逐路裁决、剩余额度和 Token 用量。

[安装插件](#安装-antigravity-插件) · [桌面版](#electron-独立桌面版) · [交叉审查](#多引擎并行只读交叉审查) · [工具一览](#mcp-工具一览) · [接口规范](SPEC.md)

## 四位 AI 娘

| GPT 娘 · Codex | Claude 娘 · Claude | 洛可 · Grok | Gemini 娘 · Gemini |
| :--: | :--: | :--: | :--: |
| <img src="assets/characters/gpt-chibi.webp" height="138" alt="GPT 娘"> | <img src="assets/characters/claude-chibi.webp" height="138" alt="Claude 娘"> | <img src="assets/characters/grok-chibi.webp" height="138" alt="洛可"> | <img src="assets/characters/gemini-chibi.webp" height="138" alt="Gemini 娘"> |
| 后端、接口、脚本和图像素材 | 前端设计、交互实现和默认审查 | 独立编码、方案比较和测试 | 调研、文档、测试和独立模块 |
| `codex` | `claude` | `grok` | `agy` |

四个引擎都能参与审查。可为每个角色分别设置模型、推理强度和开发权限，Claude 的前端配置与审查配置相互独立。可用模型以实际安装的 CLI 和登录账号为准。

## 安装 Antigravity 插件

准备 Git、Node.js 24 和 npm。在终端安装并登录要使用的 CLI，确保启动 Antigravity 的环境能找到对应命令。Gemini 使用 `agy`。只使用部分引擎时，请在审查配置里也选用已登录的引擎。

1. 将仓库克隆到插件目录。以下命令适用于 PowerShell。已有同名插件时，先备份和移走旧目录。

   ```powershell
   $plugins = Join-Path $HOME ".gemini/config/plugins"
   New-Item -ItemType Directory -Force -Path $plugins | Out-Null
   Set-Location $plugins
   git clone "https://github.com/sw1065726170/dual-forge.git" dual-forge
   Set-Location dual-forge
   npm ci
   npm run build
   ```

   使用源码 ZIP 时，将文件解压到 `~/.gemini/config/plugins/dual-forge/`，确认 `plugin.json` 直接位于该目录，然后在此目录执行最后两条命令。

2. 确认生成了 `dist/app.html`。插件通过 `mcp_config.json` 注册名为 `df` 的 stdio 服务。保留模板中的 `${PLUGIN_ROOT}` 和 `${PLUGIN_DATA}`，由宿主提供安装目录和数据目录。保留 `assets/characters/`，视频需要在运行时读取。
3. 重新加载 Antigravity 的插件或重启宿主，启用 `dual-forge`。从侧边栏「+」菜单或全局入口打开「AI 娘派遣所」，也可调用 `open_dual_forge`。
4. 打开配置，检查 CLI、模型和权限，选择项目的绝对路径并保存为 `defaultCwd`。也可以每次派发时传入 `cwd`。首次使用建议先运行一次只读审查，随后用 `get_runs` 查看进度和结论。

> **开发权限**　初始配置中，Codex 使用 `danger-full-access`，Claude 前端使用 `bypassPermissions`，Grok 使用 `acceptEdits`，Gemini 使用 `auto`。派发前请核对工作目录和写入范围。可将 Codex 调整为 `workspace-write`，并按需收紧其他角色的权限。开发任务会调用本机 CLI，相关内容可能发送至对应模型服务。

若终端能找到 CLI 而面板显示离线，请检查宿主的 PATH，或在启动环境中指定 `CODEX_BIN`、`CLAUDE_BIN`、`GROK_BIN`、`GEMINI_BIN`。Gemini 也支持 `AGY_BIN`。不要把本机路径或登录信息写入仓库模板。

## 多引擎并行只读交叉审查

**首次全量审查**适合在接手项目时核对整体行为。配置好默认工作目录后，把以下参数传给 `dispatch_review_task`。默认范围是增量，因此全量检查需要显式指定 `full`。

```json
{
  "prompt": "检查导出功能的前后端契约、空数据处理和测试覆盖，给出文件位置及复现步骤。",
  "reviewScope": "full",
  "reviewEngines": ["claude", "codex", "grok", "gemini"],
  "parallelTracks": true,
  "trackPreset": "3-track"
}
```

此时 Claude 负责前端和交互，Codex 检查后端和接口，Grok 检查权限与回归，Gemini 做综合复核。选择 `2-track` 时只分前两路。引擎少于分工数时按顺序循环分配。关闭分轨后，多个引擎仍会并行独立复核。默认只派 Claude 一路。

**迭代开发与复审**可以用 `dispatch_pipeline` 一次完成。下例让 Codex 修改导出逻辑，Gemini 补测试，完成后由两位角色复查变更。

```json
{
  "backendPrompt": "让空结果导出时仍然保留列名。",
  "geminiPrompt": "为零行和单行导出补充回归测试。",
  "parallelDev": false,
  "autoReview": true,
  "reviewScope": "incremental",
  "changedFiles": ["src/export.js", "test/export.test.js"],
  "reviewEngines": ["claude", "codex"]
}
```

开发默认按 Codex、Claude、Grok、Gemini 的顺序执行，跳过未提供提示词的阶段。任务互不改写同一批文件时，可设 `parallelDev: true`。全部开发成功后默认自动审查。增量审查结合变更清单、Git 工作区及暂存区差异，追踪直接受影响的边界。

审查阶段固定使用 Codex 的 `read-only` 和其余三个 CLI 的 `plan` 模式。单路返回 `runId`，多路或流水线返回 `pipelineId`。在 `get_runs` 中查看 `reviewRuns` 和 `verdict`。**仅全部完成且每路明确给出 `PASS` 才通过**。遇到 `CHANGES_REQUESTED` 时回派修复，缺失结论、`UNKNOWN`、失败或停止时均不放行。

## 双皮肤与 60fps 动画

- **原版立绘**（`ai-portrait`）默认播放 60fps 透明 WebM。四位角色各有待机、工作和庆祝三段全身动画。每张卡可独立改用基础特效，视频加载期间或解码失败时显示静态立绘。
- **Q 版**（`ai-chibi`）使用透明 WebP、动作和舞台特效。点击 GPT 娘可切换特别表情。两套皮肤都能预览动作。可在配置里切换，也可向 `set_engine_config` 传入 `{"ui":{"theme":"ai-chibi"}}`。
- 插件内联 9 张角色图，通过 `app_get_asset` 分片读取 12 段视频。桌面版通过 `dual-forge-asset://` 直接读取同一批正式素材。两端均无需额外的原始画稿。

## 四端额度与分时段 Token 统计

| 引擎 | 额度来源 |
| --- | --- |
| Codex | 通过 `codex app-server` 查询，失败时尝试本地会话记录 |
| Claude | 缓存任务中的额度事件。显式设置 `probeClaude: true` 会发起一次消耗少量额度的只读探测 |
| Grok | 读取 `grok usage --json` 提供的窗口和重置时间 |
| Gemini | 读取 `agy usage --json` 中的 Gemini 分组，将剩余比例换算为使用率 |

面板显示可用的 5 小时窗口、周额度与重置倒计时。服务未提供的窗口会标记为不可用。向 `get_quota` 传入 `{"refresh":true}` 可刷新 Codex、Grok 和 Gemini。

统计面板支持按引擎筛选，切换用量与额度趋势，展开分时段明细，查看 Token、任务数、估算费用与额度峰值。`get_usage_stats` 的 `range` 支持 `24h`、`7d`、`30d` 和 `all`。近 24 小时按小时汇总，其他范围通常按天，全部历史跨度达到 90 天时按周汇总。

**本地数据**　任务提示、事件详情、配置、用量和额度历史可能包含敏感信息。插件使用宿主提供的 `PLUGIN_DATA`，单独运行服务且未设置变量时使用当前目录的 `data/`。桌面版默认使用 `~/.gemini/antigravity/plugin_data/dual-forge`，可通过 `PLUGIN_DATA` 覆盖。两端指向同一目录时共享配置和日志。清空事件日志会保留用量与额度历史。

## Electron 独立桌面版

在 Windows x64 上，从仓库根目录执行以下命令。桌面版有独立的依赖锁文件，构建时读取上层的 `src/`、`lib/` 和 `assets/`，无需启动 Antigravity。

```powershell
cd desktop
npm ci
npm run build
npm test
npm start
```

关闭开发窗口后，在 `desktop/` 中生成 Windows 便携版并验证。

```powershell
npm run pack:win
npm run smoke
```

首次获取 Electron 运行时和打包工具需要联网。`pack:win` 构建并校验 `release/win-unpacked/`，验证记录位于 `release/verification.json`。分发时保留整个便携目录，双击其中的 `DualForge.exe` 启动。`smoke` 使用模拟 CLI 测试打包后的应用，详见 [桌面版说明](desktop/README.md)。

## MCP 工具一览

下表使用服务端原名。Antigravity 中的完整名称带有 `mcp_dual-forge_df_` 前缀。

| 公开工具 | 用途 |
| --- | --- |
| `open_dual_forge` | 打开面板并读取初始状态 |
| `get_engine_config` | 获取模型目录、CLI 版本、默认配置与告警 |
| `set_engine_config` | 保存角色、审查、工作目录及皮肤设置 |
| `dispatch_backend_task` | 派发 Codex 后端任务 |
| `dispatch_frontend_task` | 派发 Claude 前端任务 |
| `dispatch_grok_task` | 派发 Grok 协作任务 |
| `dispatch_gemini_task` | 通过 agy 派发 Gemini 任务 |
| `dispatch_review_task` | 执行单路或并行只读审查 |
| `dispatch_pipeline` | 编排开发与自动审查 |
| `get_quota` | 查询额度窗口和重置时间 |
| `get_usage_stats` | 按时段、时区和引擎查询用量 |
| `get_runs` | 查看任务、流水线、裁决和事件，可传 `includeEvents: true` |
| `stop_run` | 将任务或流水线 ID 传入 `runId` 以停止执行 |
| `clear_logs` | 在没有活动任务时清空事件日志 |

| 仅面板可见 | 用途 |
| --- | --- |
| `app_get_state`、`app_get_event_detail` | 读取快照、分页事件与完整详情 |
| `app_get_asset` | 分片读取透明 WebM，桌面版使用本地协议 |
| `app_refresh_quota`、`app_get_usage_stats` | 刷新额度与读取统计 |
| `app_update_config` | 保存配置并检查写入冲突 |
| `app_dispatch_task`、`app_dispatch_pipeline` | 派发任务或流水线 |
| `app_stop_run`、`app_clear_logs` | 停止运行或清空日志 |

## 目录与开发测试

```text
dual-forge/
├── plugin.json、mcp_config.json   插件清单与 MCP 启动模板
├── package.json、package-lock.json
├── server.mjs、build.mjs          stdio 服务与前端构建
├── lib/                           派发、配置、额度、日志与统计
├── src/                           面板、样式、动画与视频清单
├── assets/                        Logo、角色 WebP 与 WebM
├── skills/、rules/                宿主技能与协作约定
├── test/                          后端、面板和 MCP 集成测试
├── desktop/                       Electron 源码、图标、打包脚本与测试
└── SPEC.md                        接口、数据格式与审查协议
```

在仓库根目录运行以下命令。测试会读取打包后的面板，需要先构建。

```sh
npm ci
npm run build
npm test
```

单独运行后端或动画测试可使用 `node --test test/backend.test.mjs` 或 `node --test test/anim.test.mjs`。`npm start` 在根目录启动 stdio MCP 服务，供 MCP 客户端连接。修改前端后需重新构建，修改服务端后需重启服务。桌面版需要在 `desktop/` 中单独构建和测试。

## 许可证

[MIT License](LICENSE) · Copyright (c) 2026 Dual Forge Contributors
