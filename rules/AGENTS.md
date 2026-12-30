# Dual Forge v1.3.0 AI 娘派遣所（Codex · Claude · Grok · Gemini）

## 开发与协作分工

1. **后端开发交由 Codex CLI**：通过 `dispatch_backend_task`（或 `dispatch_pipeline` 的后端阶段）执行服务端接口、数据库、核心业务逻辑、脚本与后端测试。
2. **前端设计与开发交由 Claude CLI**：通过 `dispatch_frontend_task`（或 `dispatch_pipeline` 的前端阶段）执行 UI/UX 设计、页面布局、样式系统、交互组件与前端构建。
3. **Grok 协作交由 Grok CLI**。通过 `dispatch_grok_task` 或流水线 `grokPrompt` 派发独立编码、技术方案探索或文档分析，默认使用 `grok-4.7` / `high` / `acceptEdits`。交叉审查时将 `grok` 加入 `reviewEngines`。
4. **Gemini 协作交由 agy CLI**。通过 `dispatch_gemini_task` 派发调研、文档分析、测试或独立模块开发，流水线使用 `geminiPrompt`。默认模型 `gemini-4-neon-high`，推理度 `high`，开发权限 `auto`。
5. **画图与角色/视觉素材交由 Codex CLI**。通过 `dispatch_backend_task` 或直接使用 Codex CLI，调用内置 GPT Image（Images 2.6）绘制角色、制作视觉预览与图标素材。严格对照用户提供的参考图，逐项核对造型、配色、服饰与标志性细节，保持同一角色在不同皮肤和表情中的一致性。将素材键名与使用场景交给 Claude CLI 做前端接入。

## 审查与复审

在「审查」中调用 `dispatch_review_task`，或在 `dispatch_pipeline` 中启用 `autoReview: true`。两处遵循相同规则。

1. **首次审查做全量审查**，显式传 `reviewScope: "full"`，覆盖整个项目的需求、架构、接口、功能、安全、交互和测试。配置初始值为增量，首次须手动指定范围。
2. **后续迭代更新只做增量审查**，传 `reviewScope: "incremental"`。结合本次变更文件清单 `changedFiles`、`git status`、`git diff` 和 `git diff --cached`，只追踪变更及直接受影响的边界，不再每次通读全文。
3. **自由组合引擎与分身**。用 `reviewEngines` 从 `codex`、`claude`、`grok`、`gemini` 中任选 1–4 个不同引擎，支持单引擎审查和双、三、四引擎并行交叉审查。任一组合均可设 `parallelTracks: true`，配合 `trackPreset: "2-track"` 或 `"3-track"` 进行 2 路或 3 路分身并行审查。总路数取引擎数与启用的预设路数中的较大值。
4. **所有审查引擎强制只读**。Codex 使用 `read-only`，Claude、Grok、Gemini 使用 `plan`。禁止在审查任务中修复文件。
5. **裁决采用 Fail-Closed 聚合**。仅当所有审查均完成且全部明确给出 `PASS` 时放行。任一路要求修改、裁决缺失或为 `UNKNOWN`、任务失败或停止均不得放行。遇到 `CHANGES_REQUESTED`，按职责回派修复，再做增量复审。

## 配置与额度

- 先用 `get_engine_config` 读取持久化配置。初始模型与推理度为 Codex `gpt-6.3-astra` / `high`，Claude 前端与审查 `claude-opus-5-6` / `xhigh`，Grok `grok-4.7` / `high`，Gemini `gemini-4-neon-high` / `high`。仅在用户明确指定时覆盖模型或推理度，或用 `set_engine_config` 修改全局默认值。
- **三端/四端额度查询**。询问 Codex、Claude、Grok 三端或含 Gemini 的四端 5 小时额度、周额度及重置时间时，直接调用 `get_quota`，按所问范围报告。传 `refresh: true` 强制刷新 Codex、Grok、Gemini。Claude 默认使用事件缓存，按需传 `probeClaude: true` 进行一次消耗少量额度的只读探测。
