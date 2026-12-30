---
name: dual-forge
description: 使用「AI 娘派遣所」（dual-forge）调度 Codex 后端与画图、Claude 前端、Grok 和 Gemini 协作，编排流水线及多引擎只读审查，配置模型与推理度，查询四端额度与重置时间。
---

# AI 娘派遣所（Dual Forge v1.3.0 · Codex · Claude · Grok · Gemini）

工具前缀为 `mcp_dual-forge_df_`。

## 分工约定

- **后端代码（Codex CLI）**：调用 `dispatch_backend_task`，默认模型 `gpt-6.3-astra`、推理度 `high`。
- **画图与角色/视觉素材交由 Codex CLI**。用 `dispatch_backend_task` 或直接运行 Codex CLI，调用内置 GPT Image（Images 2.6）完成角色绘制、视觉预览与图标素材。派发时附上用户提供的参考图、目标文件名和用途。严格对照参考图核验造型、配色、服饰与标志性细节，确保跨皮肤、跨表情的角色一致性。将素材键名交给 Claude CLI 做前端接入。
- **前端设计与代码（Claude CLI）**：调用 `dispatch_frontend_task`，默认模型 `claude-opus-5-6`、推理度 `xhigh`。
- **Grok 协作（Grok CLI）**：调用 `dispatch_grok_task`，默认模型 `grok-4.7`、推理度 `high`、权限 `acceptEdits`。
- **Gemini 协作（`agy` CLI）**。调用 `dispatch_gemini_task` 派发调研、文档分析、测试或独立模块开发。必填 `prompt`，可传 `title`、`cwd`、`model`、`effort`、`permissionMode`。默认值为 `gemini-4-neon-high` / `high` / `auto`。
- **全栈流水线**。调用 `dispatch_pipeline`，至少提供 `backendPrompt`、`frontendPrompt`、`grokPrompt`、`geminiPrompt` 中的一项。开发默认串行，`parallelDev: true` 可并行。Gemini 可用 `geminiModel` 和 `geminiEffort` 临时覆盖。开发全部成功后默认自动审查。

## 审查与复审

「审查」使用 `dispatch_review_task` 并传入 `prompt`。流水线使用 `dispatch_pipeline` 的 `autoReview: true`，可传 `reviewPrompt`。两种入口共用以下派发参数。

1. **首次审查做全量审查**。显式传 `reviewScope: "full"`，检查整个项目的需求、架构、接口、功能、安全、交互和测试。初始配置为增量，首次需覆盖。
2. **后续迭代更新只做增量审查**。传 `reviewScope: "incremental"`，可用 `changedFiles` 传本次变更文件路径数组。结合 `git status`、`git diff`、`git diff --cached` 核查变更和直接受影响的接口边界，不再每次审查全文。
3. **自由组合单、双、三、四引擎**。用 `reviewEngines` 指定 1–4 个不同引擎（`claude`、`codex`、`grok`、`gemini`）。默认 Claude 单引擎审查（`claude-opus-5-6` / `xhigh`），多选即并行交叉审查。
4. **多路分身并行审查**。任一组合均可设 `parallelTracks: true`。选 `trackPreset: "2-track"` 时分前端与交互、后端与契约 2 路，选 `"3-track"` 时加上安全权限与回归，共 3 路。引擎不足时按列表循环分配，超出预设的引擎并行做综合交叉复核。
5. **全部审查引擎强制只读**。Codex 固定 `read-only`，Claude、Grok、Gemini 固定 `plan`。每路在末行单独输出 `VERDICT: PASS` 或 `VERDICT: CHANGES_REQUESTED`。
6. **按 Fail-Closed 聚合裁决**。用 `get_runs` 核对单路的 `runId` 或分组的 `pipelineId`、`reviewRuns` 和 `verdict`。仅全部完成且每路均为 `PASS` 才放行。任一路 `CHANGES_REQUESTED` 则回派开发修复并增量复审。缺失裁决、`UNKNOWN`、失败或停止均不得放行。

## 常用操作

1. **打开可视化面板**：调用 `open_dual_forge`（支持右侧边栏 `aux_pane` 与左侧栏全屏 `global` 视图）。
2. **查询三端/四端额度与重置时间**。直接调用 `get_quota`，按用户指定范围报告 Codex、Claude、Grok 及 Gemini 的 5 小时和周额度使用率、重置时间与倒计时。缺失的窗口标明不可用。传 `refresh: true` 强制刷新 Codex、Grok、Gemini。Claude 默认沿用事件缓存，按需传 `probeClaude: true` 发起一次消耗少量额度的只读探测。
3. **查看 / 修改模型与推理度**：
   - `get_engine_config`：读取当前各角色默认模型、推理度及本地动态模型目录（自动读取 `~/.codex/models_cache.json`、Claude 目录、`grok models` 与 `agy models`）。
   - `set_engine_config`：修改并持久化 `codex`、`claudeFrontend`、`claudeReview`、`grok`、`gemini` 的模型、推理度与权限/沙箱模式。审查偏好存于 `review.engines`、`review.parallelTracks`、`review.trackPreset`、`review.scope`。
   - 默认皮肤为 `ai-portrait`（原版立绘·深空星夜版）。通过 `set_engine_config` 传入 `{"ui":{"theme":"ai-chibi"}}` 可切换至 `ai-chibi`（Q 版萌系手账版）。
   - 尊重已保存的配置，仅在用户明确指定时修改默认值或在单次任务中直接传 `model` 与 `effort` 参数覆盖默认值。
4. **跟踪进度与控制**：
   - `get_runs` 的文本摘要分别列出最多 15 条任务和 15 条流水线记录，含任务状态、`progress` 和审查结论。`progress.indeterminate` 为真时，百分比为估算值。传入 `includeEvents: true` 可在结构化结果中查看事件明细。
   - `stop_run`：终止运行中的单任务或整条流水线。
   - `clear_logs`：仅在用户明确要求且无运行中任务时调用。
