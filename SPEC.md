# Dual Forge v1.3.0 AI 娘派遣所（Codex · Claude · Grok · Gemini）插件架构与接口契约

## 1. 插件定位与目录结构

- **插件目录（开发源目录）**: `<PLUGIN_ROOT>`
- **插件安装目录**: `~/.gemini/config/plugins/dual-forge`
- **插件 ID (`plugin.json` -> `name`)**: `dual-forge`
- **显示名称 (`displayName`)**: `AI 娘派遣所`
- **MCP Server 名称 (`mcp_config.json`)**: `df`（Antigravity 全局命名空间为 `dual-forge_df`，工具前缀 `mcp_dual-forge_df_`）
- **UI Resource URI**: `ui://dual-forge/app.html`（MIME: `text/html;profile=mcp-app`）
- **UI Entrypoints**:
  - `aux_pane`: title `AI 娘派遣所`, `hideFloatingComposer: true`
  - `global`: title `AI 娘派遣所`

目录结构：
```text
dual-forge/
├── plugin.json
├── mcp_config.json
├── package.json
├── build.mjs
├── server.mjs              # MCP Server 入口（stdio transport）
├── lib/
│   ├── analytics.mjs       # Token 和额度历史、首次回填、分时段统计及共享工具参数
│   ├── catalog.mjs         # Codex/Claude/Grok/Gemini CLI 探测、动态模型与推理度目录
│   ├── config.mjs          # 持久化配置读写（PLUGIN_DATA/config.json）
│   ├── config-lock.mjs     # 桌面端和 MCP 共享的配置写锁
│   ├── jsonl.mjs           # 按字节分块、按完整行增量读取日志和账本
│   ├── quota.mjs           # 四端额度查询与缓存
│   ├── runner.mjs          # 四引擎进程派发、事件标准化、流水线编排、停止进程树
│   └── store.mjs           # JSONL 事件日志读写、增量缓存、run 聚合快照、清空日志
├── src/
│   ├── panel.html          # 前端主结构模板（由 build.mjs 注入 logo 与打包后的 JS/CSS）
│   ├── app.css             # 前端样式（支持 Antigravity host 主题变量 + 亮/暗适配）
│   ├── app.js              # 前端逻辑（基于 @modelcontextprotocol/ext-apps，桌面版改走 window.dualForgeDesktop）
│   ├── anim.js             # 角色动画状态机（纯逻辑，不接触 DOM）
│   ├── usage.js            # 用量与额度统计的格式化、汇总、图表坐标与读取节流（纯逻辑，不接触 DOM）
│   ├── actors.js           # 立绘动画方案的选择与记忆、按需加载与启停
│   ├── video-anim.js       # 60fps 透明视频的分片读取、装载、节奏、交叉淡化与启停
│   └── {codex,claude,grok,gemini}-video-manifest.json   # 每个引擎三段 WebM 的尺寸、人物范围、帧数与离地高度
├── dist/
│   └── app.html            # esbuild 打包生成的单文件 HTML，不含视频，上限 10 MiB
├── assets/
│   ├── characters/         # 9 张角色立绘与 Q 版，另有四个引擎各 3 段 60fps 透明 WebM
│   └── logo.svg            # 128x128 透明背景矢量图标
├── skills/
│   └── dual-forge/
│       └── SKILL.md        # 供 Antigravity 调用本插件的技能说明
├── rules/
│   └── AGENTS.md           # 四引擎分工、首次全量审查与迭代增量复审规则
└── test/
    ├── backend.test.mjs    # Node 内置 test runner 后端单元测试
    ├── anim.test.mjs       # 前端测试：角色动画、透明视频与分片读取、舞台配方、用量统计与图表、配置保存与派发表单
    └── panel.mjs           # 前端测试的环境：在最小 DOM 中运行完整的 app.js，服务端为内存假实现
```

---

## 2. 四引擎分工与 CLI 调用规范

### 2.1 默认模型与推理度配置（首次启动默认值）

持久化于 `${PLUGIN_DATA}/config.json`（若未设 `PLUGIN_DATA`，默认 `./data/config.json`）：

```json
{
  "codex": {
    "model": "gpt-6.3-astra",
    "effort": "high",
    "sandbox": "danger-full-access"
  },
  "claudeFrontend": {
    "model": "claude-opus-5-6",
    "effort": "xhigh",
    "permissionMode": "bypassPermissions"
  },
  "claudeReview": {
    "model": "claude-opus-5-6",
    "effort": "xhigh",
    "permissionMode": "plan"
  },
  "grok": {
    "model": "grok-4.7",
    "effort": "high",
    "permissionMode": "acceptEdits"
  },
  "gemini": {
    "model": "gemini-4-neon-high",
    "effort": "high",
    "permissionMode": "auto"
  },
  "review": {
    "engines": ["claude"],
    "parallelTracks": false,
    "trackPreset": "2-track",
    "scope": "incremental"
  },
  "ui": { "theme": "ai-portrait" },
  "defaultCwd": ""
}
```

旧版配置缺失 `gemini` 或 `review` 时补齐默认值。初次审查由调用方显式指定 `reviewScope: "full"`，后续迭代指定 `reviewScope: "incremental"`。第 7 节说明单次覆盖与并行审查协议。

### 2.2 动态模型与推理度目录（`catalog.mjs`）

- **Codex CLI 探测顺序**：
  1. `process.env.CODEX_BIN`
  2. `powershell.exe -NoProfile -NonInteractive -Command "(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation"` 拼接 `app\resources\codex.exe`
  3. 扫描 `~/.codex/config.toml` 中 `CODEX_CLI_PATH`
  4. `PATH` 中的 `codex` / `codex.exe`
- **Codex 模型列表**：动态读取 `~/.codex/models_cache.json` 中的 `models[]`（提取 `slug`, `display_name`, `description`, `default_reasoning_level`, `supported_reasoning_levels[].effort`）。读取失败时回退内置列表（含 `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-astra` 等，支持 `low`, `medium`, `high`, `xhigh`, `max`, `ultra`）。
- **Claude CLI 探测顺序**：
  1. `process.env.CLAUDE_BIN`
  2. `where.exe claude`（Windows）或 `which claude`
  3. 默认 `'claude'`
- **Claude 模型列表**（同时支持自定义模型字符串）：
  - `claude-opus-5-6`（Opus 5.6 · 默认）
  - `opus`（最新 Opus 别名）
  - `sonnet`（最新 Sonnet 别名）
  - `haiku`（最新 Haiku 别名）
  - `fable`（最新 Fable 别名）
- **Claude 推理度 (`--effort`)**：
  - `low`（低）
  - `medium`（中）
  - `high`（高）
  - `xhigh`（超高 · 默认）
  - `max`（极限）

- **Grok CLI** 通过 `grok models` 读取动态目录，详见第 5.1 节。
- **Gemini CLI（`agy` v1.6.4）** 依次探测 `GEMINI_BIN`、`AGY_BIN`、Windows 下的 `%LOCALAPPDATA%\agy\bin\agy.exe`、`PATH` 和 `agy`。运行 `agy models` 读取以制表符或空格分隔的模型 ID 和显示名，只保留 `gemini-` 前缀的模型并去重，优先显示 `gemini-4-neon-high`。读取失败时使用内置列表。推理度可选 `low`、`medium`、`high`、`xhigh`、`max`。

### 2.3 CLI 启动命令与参数

- **Codex（`engine: "codex"`, `role: "backend" | "review"`）**：
  - 命令：`codex.exe exec --json --skip-git-repo-check [sandboxFlag] -m <model> -c model_reasoning_effort="<effort>" -`
  - 当 `sandbox === "danger-full-access"`（默认）时使用 `--dangerously-bypass-approvals-and-sandbox`；若为 `workspace-write` 或 `read-only`，使用 `-s <sandbox>`。
  - Prompt **通过 `child.stdin.end(prompt)` 传入**，禁止作为命令行参数，避免 Windows 转义和长度截断问题。
- **Claude（`engine: "claude"`, `role: "frontend" | "review"`）**：
  - 命令：`claude -p --verbose --output-format stream-json --model <model> --effort <effort> [permFlags]`
  - 当 `permissionMode === "bypassPermissions"`（前端写代码默认）时传 `--dangerously-skip-permissions`；
  - 当 `permissionMode === "plan"`（项目审查默认，只读安全审查）时传 `--permission-mode plan`；
  - 其余合法模式（`acceptEdits`, `auto`, `dontAsk`, `manual`）传 `--permission-mode <mode>`。
  - Prompt **通过 `child.stdin.end(prompt)` 传入**，防止被 `--tools` 等可变长参数吞噬，并规避 Windows 命令行长度限制。

- **Grok（`engine: "grok"`, `role: "grok" | "review"`）** 的命令和事件见第 5.1 节。
- **Gemini（`engine: "gemini"`, `role: "gemini" | "review"`）** 通过 `agy` CLI v1.6.4 的双向 `stream-json` 协议接入。默认开发命令为

  ```text
  agy --input-format stream-json --output-format stream-json --disable-slash-commands --model gemini-4-neon-high --effort high --mode auto
  ```

  - `permissionMode` 支持 `auto`、`accept-edits`、`plan`、`default`、`bypassPermissions`。前三种传 `--mode <mode>`，`default` 省略模式参数，`bypassPermissions` 传 `--dangerously-skip-permissions`。
  - 通过 stdin 发送一行 NDJSON，例如 `{"event":"user","message":{"content":"核对接口契约"}}`，以换行结束。审查固定 `--mode plan`，此模式依赖斜杠命令展开，省略 `--disable-slash-commands`。若输入以斜杠开头，先加普通文本提示，避免把任务内容解释为命令。
  - `init` 映射为 `session.init`。`step_update` 提取推理进度，工具步骤的 `ACTIVE` 和 `DONE` 分别映射为 `tool.call` 和 `tool.result`。当 `step_type` 为 `agent_response` 时，按 `step_index` 合并 `step_update.text_delta`，在 `DONE` 时输出完整回复。
  - `result` 记录 token 与耗时，成功时补充最终回复并去重。只有收到 `result.status === "SUCCESS"`、未出现协议错误且所有回复片段均已结束，才允许任务成功并采纳审查裁决。

### 2.4 统一事件格式（写入 `${PLUGIN_DATA}/events.jsonl`）

每条记录包含公共元数据：
```json
{
  "_run_id": "uuid",
  "_ts": "ISO-8601",
  "_engine": "codex | claude | grok | gemini",
  "_role": "backend | frontend | grok | gemini | review",
  "_pipeline_id": "optional-uuid",
  "type": "standardized-event-type",
  "title": "可读标题",
  "detail": "可读正文/摘要",
  "status": "running | completed | failed | stopped",
  "meta": {},
  "raw": {}
}
```

标准事件 `type`：
- `dispatch.started`：包含 `task_title`, `prompt_preview`, `cwd`, `model`, `effort`, `engine`, `role`, `pipeline_id`，审查任务另含 `reviewScope`、`track`
- `session.init`：会话连接成功（`session_id`, `model`）
- `thinking`：模型思考/推理片段
- `tool.call`：工具调用 / 命令执行 / 文件变更（`tool_name`, `input_preview`, `item_id`）
- `tool.result`：工具返回 / 命令输出（`output_preview`, `is_error`, `exit_code`, `item_id`）
- `agent.message`：模型回复正文
- `usage`：token / 费用 / 耗时统计（`input_tokens`, `output_tokens`, `cost_usd`, `duration_ms`）
- `warning`：重试、权限拒绝等非致命诊断
- `error`：错误信息
- `raw.stderr` 保留标准错误文本。v1.2.0 起移除 `raw.stdout`，内部进度事件见第 6 节。
- `dispatch.finished`：包含 `exit_code`, `stopped`, `elapsed_seconds`, `verdict`（仅 review 可选：`PASS` | `CHANGES_REQUESTED` | `UNKNOWN`）
- `pipeline.started` / `pipeline.stage` / `pipeline.finished`：全栈流水线进度事件

---

## 3. MCP 工具契约（前后端共享）

### 3.1 模型与用户可见工具

| 工具名 | 参数 | 说明 |
|---|---|---|
| `open_dual_forge` | `{}` | 打开AI 娘派遣所 UI（`aux_pane` + `global` 入口），返回 `snapshot(false)` |
| `get_engine_config` | `{}` | 返回 `config`、`configWarnings` 和四引擎 `catalog` |
| `set_engine_config` | `{ codex?, claudeFrontend?, claudeReview?, grok?, gemini?, review?, ui?, defaultCwd?, expected?, repair? }` | 更新并持久化配置，可校验字段旧值或显式修复配置 |
| `dispatch_backend_task` | `{ prompt, title?, cwd?, model?, effort?, sandbox? }` | 派发后端任务给 **Codex CLI**（未传 model/effort 时采用已保存配置） |
| `dispatch_frontend_task` | `{ prompt, title?, cwd?, model?, effort?, permissionMode? }` | 派发前端设计与代码任务给 **Claude CLI** |
| `dispatch_grok_task` | `{ prompt, title?, cwd?, model?, effort?, permissionMode? }` | 派发 Grok 协作任务 |
| `dispatch_gemini_task` | `{ prompt, title?, cwd?, model?, effort?, permissionMode? }` | 通过 `agy` 派发 Gemini 协作任务 |
| `dispatch_review_task` | `{ prompt, title?, cwd?, model?, effort?, sandbox?, permissionMode? }` 加第 7 节审查参数 | 审查忽略 `sandbox` 和 `permissionMode`，始终强制只读。返回单任务或审查组标识 |
| `dispatch_pipeline` | `{ title?, cwd?, backendPrompt?, frontendPrompt?, grokPrompt?, geminiPrompt?, reviewPrompt?, parallelDev?, autoReview? }` 加模型覆盖和第 7 节审查参数 | 编排开发与自动审查，返回 `{ pipelineId, cwd }` |
| `get_quota` | `{ refresh?, probeClaude? }` | 返回四端 `QuotaReport` |
| `get_usage_stats` | `{ range?, engine?, tzOffsetMinutes? }` | 查询四端用量与额度历史，见第 3.4 节 |
| `get_runs` | `{ engine?, role?, runId?, includeEvents?, limit?, beforeEventId? }` | 查询任务、流水线、审查组与事件流 |
| `stop_run` | `{ runId }` | 终止指定运行中的任务（Windows 下 `taskkill /PID /T /F` 清理整棵进程树） |
| `clear_logs` | `{}` | 清空事件日志（若有运行中任务则拒绝并返回明确错误） |

单任务必须传非空 `prompt`。省略 `cwd` 时使用 `defaultCwd`。流水线至少指定一个开发任务，按后端、前端、Grok、Gemini 的顺序串行执行，`parallelDev: true` 时并行执行。默认 `autoReview: true`，仅在所有开发任务成功后启动审查，向每路提供开发需求和执行摘要。

流水线支持 `codexModel` / `codexEffort`、`claudeFrontendModel` / `claudeFrontendEffort`、`claudeReviewModel` / `claudeReviewEffort`、`grokModel` / `grokEffort`、`geminiModel` / `geminiEffort`。Claude 区分前端与审查，其余引擎的模型和推理度覆盖同时适用于对应的开发和审查任务。

### 3.2 仅前端 UI 可见工具 (`_meta: { ui: { visibility: ["app"] } }`)

| 工具名 | 参数 | 说明 |
|---|---|---|
| `app_get_state` | `{ engine?, role?, runId?, limit?, beforeEventId? }` | 返回第 3.3 节的面板快照，包含额度、审查组与事件 |
| `app_get_asset` | `{ key, offset? }` | 分片读取 `assets/characters/<key>.webm`，按 `nextOffset` 续取，见下文 |
| `app_get_event_detail` | `{ eventId, offset? }` | 读取事件，超大记录按 `nextOffset` 续取并拼接 `jsonChunk` |
| `app_refresh_quota` | `{ probeClaude? }` | 刷新四端额度，Claude 默认沿用事件缓存 |
| `app_get_usage_stats` | 同 `get_usage_stats` | 面板及桌面桥接使用相同的校验和统计结果 |
| `app_update_config` | 同 `set_engine_config` | 持久化角色、审查、界面和工作目录配置 |
| `app_dispatch_task` | `{ role, prompt, title?, cwd?, model?, effort?, sandbox?, permissionMode? }` 加第 7 节审查参数 | `role` 可选 `backend`、`frontend`、`grok`、`gemini`、`review`。选择 `review` 时可分组，忽略 `sandbox` 和 `permissionMode`，始终强制只读 |
| `app_dispatch_pipeline` | 同 `dispatch_pipeline` | 启动开发与审查流水线 |
| `app_stop_run` | `{ runId }` | 停止运行中任务（也支持按 `pipelineId` 停止整条流水线） |
| `app_clear_logs` | `{}` | 清空日志 |

`app_get_asset` 每次返回最多 384 KiB 原始字节，`offset` 与 `nextOffset` 都按原始字节计：

```ts
interface AssetChunk {
  key: string;
  mimeType: 'video/webm';
  assetChunk: string;          // 本片的 Base64。384 KiB 是 3 的倍数，只有最后一片可能带 = 填充
  offset: number;
  nextOffset: number | null;   // null 表示已是最后一片
  totalBytes: number;
}
```

`key` 只接受小写字母、数字和连字符，默认从 `offset: 0` 开始。素材不存在时报错「未知素材」，偏移越界时报错「素材读取位置超出范围」。

### 3.3 `app_get_state` 返回数据结构

```ts
type Engine = 'codex' | 'claude' | 'grok' | 'gemini';
type Role = 'backend' | 'frontend' | 'grok' | 'gemini' | 'review';
type Scope = 'full' | 'incremental';
type Verdict = 'PASS' | 'CHANGES_REQUESTED' | 'UNKNOWN';
type CollaboratorCatalog = {
  available: boolean;
  binary: string;
  version: string;
  models: Array<{ id: string; name: string; default?: boolean }>;
  efforts: Array<{ id: string; label: string }>;
};

interface AppState {
  configWarnings: string[];
  quota: QuotaReport;
  config: {
    codex: { model: string; effort: string; sandbox: string };
    claudeFrontend: { model: string; effort: string; permissionMode: string };
    claudeReview: { model: string; effort: string; permissionMode: string };
    grok: { model: string; effort: string; permissionMode: string };
    gemini: { model: string; effort: string; permissionMode: string };
    review: { engines: Engine[]; parallelTracks: boolean; trackPreset: '2-track' | '3-track'; scope: Scope };
    ui: { theme: 'ai-portrait' | 'ai-chibi' };
    defaultCwd: string;
  };
  catalog: {
    grok: CollaboratorCatalog;
    gemini: CollaboratorCatalog;
    codex: {
      available: boolean;
      binary: string;
      version: string;
      models: Array<{
        id: string;
        name: string;
        description?: string;
        defaultEffort: string;
        efforts: string[];
      }>;
    };
    claude: {
      available: boolean;
      binary: string;
      version: string;
      models: Array<{
        id: string;
        name: string;
        description?: string;
      }>;
      efforts: Array<{ id: string; label: string }>;
    };
  };
  runs: Array<{
    runId: string;
    pipelineId?: string;
    engine: Engine;
    role: Role;
    title: string;
    cwd: string;
    model: string;
    effort: string;
    status: 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';
    startedAt: string;
    updatedAt: string;
    elapsedSeconds?: number;
    exitCode?: number;
    reviewScope?: Scope;
    track?: string | null;
    progress: RunProgress;
    verdict?: Verdict;
    costUsd?: number;
    eventCount: number;
    canStop: boolean;
    lastMessage?: string;
  }>;
  pipelines: Array<{
    pipelineId: string;
    title: string;
    cwd: string;
    status: 'running' | 'completed' | 'failed' | 'stopped';
    parallelDev: boolean;
    autoReview: boolean;
    kind: 'pipeline' | 'review';
    reviewScope: Scope | null;
    verdict: Verdict | null;
    reviewRuns: Array<{
      runId: string;
      engine: Engine;
      track: string | null;
      status: string;
      verdict: Verdict | null;
    }>;
    stages: {
      grok?: { runId?: string; status: string };
      gemini?: { runId?: string; status: string };
      backend?: { runId?: string; status: string };
      frontend?: { runId?: string; status: string };
      review?: { runId?: string; status: string; verdict?: string };
    };
    startedAt: string;
    updatedAt: string;
  }>;
  events: Array<{
    id: string;
    _run_id: string;
    _ts: string;
    _engine: Engine;
    _role: Role;
    _pipeline_id?: string;
    type: string;
    title: string;
    detail?: string;
    status?: string;
    meta?: Record<string, unknown>;
    raw?: unknown;
  }>;
  stats: {
    activeRunCount: number;
    totalRuns: number;
    totalEvents: number;
    codexRuns: number;
    claudeRuns: number;
    grokRuns: number;
    geminiRuns: number;
  };
  updatedAt: string;
}
```

### 3.4 用量与额度历史（`lib/analytics.mjs`）

`get_usage_stats` 与仅面板可见的 `app_get_usage_stats` 均接受以下可选参数，拒绝其他字段。MCP 与桌面端在 `structuredContent` 中返回完整的 `UsageStats`，文本摘要保留各引擎汇总和每桶的 `key`、总量、费用与任务数。

- `range` 默认 `24h`，含当前小时共 24 桶。`7d` 和 `30d` 含今天共 7 或 30 个自然日。`all` 从两本账中最早的样本所在日算到今天，空账本返回今天一桶。跨度超过 90 个自然日时改按周聚合，每周一零点起算。
- `tzOffsetMinutes` 为 -840 到 840 的整数，默认使用服务端 `new Date().getTimezoneOffset()`。整段使用同一个偏移量，北京时间传 `-480`，印度时间传 `-330`。桶按本地时间从早到晚排列，区间为 `[startAt, endAt)`，时间戳均为 UTC ISO 字符串。统计截止到 `generatedAt`，空桶补零。
- `engine` 可选 `codex`、`claude`、`grok`、`gemini`。只筛选 `totals` 和每桶顶层的 Token、费用、任务数，`byEngine` 和 `buckets[].engines` 始终返回全部四端的实际统计。各层 `runCount` 在各自范围内按 `runId` 去重，缺失时用事件 ID。一次任务的多条用量分别累加。

```ts
interface UsageTotals {
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  costUsd: number
  runCount: number
  durationMs: number
}
interface UsageStats {
  range: '24h' | '7d' | '30d' | 'all'
  granularity: 'hour' | 'day' | 'week'
  tzOffsetMinutes: number
  engine: Engine | null
  generatedAt: string
  totals: UsageTotals
  byEngine: Record<Engine, UsageTotals & {
    currentQuota: EngineQuota | null
    quotaSummary: {
      peakFiveHour: number | null
      avgFiveHour: number | null
      peakWeekly: number | null
      avgWeekly: number | null
      latestFiveHour: number | null
      latestWeekly: number | null
      sampleCount: number
    }
  }>
  buckets: Array<{
    key: string       // 本地 YYYY-MM-DD HH:00 或 YYYY-MM-DD，周桶使用周一日期
    label: string     // HH:00 或 MM-DD
    startAt: string
    endAt: string
    totalTokens: number
    costUsd: number
    runCount: number
    engines: Record<Engine, Omit<UsageTotals, 'durationMs'> & {
      quotaFiveHourMax: number | null
      quotaWeeklyMax: number | null
      quotaFiveHourLast: number | null
      quotaWeeklyLast: number | null
      quotaSamples: number
    }>
  }>
}
```

`createStore(dir)` 默认创建并暴露 `store.analytics`，同一实例传给 `createQuotaManager({ analytics })`。也可单独调用 `createAnalytics(dir)`。内部接口 `getStats({ range, engine, tzOffsetMinutes, currentQuota })` 的 `currentQuota` 由 `quota.currentQuota()` 从当前缓存读取，不触发 CLI 探测。额度按有效采样点计数，两个窗口分别取峰值、算术平均值和时间最近的有效百分比。缺失窗口返回 `null`，实际 0% 参与统计。

**持久化与回填**

- `${PLUGIN_DATA}/usage-history.jsonl` 每行包含 `id, ts, engine, role, runId, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens, costUsd, durationMs`。每次追加 `usage` 事件时同步调用 `recordUsage(event)`，按事件 ID 去重。无 Token 字段的 Claude 速率限制通知不计入用量。计数和毫秒数为非负有限整数，美元费用为非负有限数。账本不保存提示词、回复或原始 CLI 包。
- `inputTokens` 表示非缓存读取的输入。下表用 I 表示引擎原始输入，O 为输出，R 和 W 为缓存读写，T 为推理。使用 `totalTokens` 作为总量，部分明细已包含在引擎上报的输入或输出中。

| 引擎 | inputTokens | totalTokens |
|---|---|---|
| Codex | max(0, I − R) | I + O |
| Claude、Grok | I | I + R + W + O |
| Gemini | R ≤ I 时 I − R，否则 I | I + O + T，仅 R > I 时再加 R |

- `${PLUGIN_DATA}/quota-history.jsonl` 每行包含 `ts, engine, plan, fiveHourPercent, fiveHourResetsAt, weeklyPercent, weeklyResetsAt, source`。成功采集有效额度后调用 `recordQuota(engine, data, source)`。同一引擎两个百分比都未变化且与上一记录相差不足 15 分钟时跳过。空账本按有效 `quota-cache.json` 的原始更新时间补种。读取缓存、补套餐名不会刷新样本时间。
- 用量账本缺失且已有 `events.jsonl` 时，首次启动以 256 KiB 分块读取完整行，同时回填用量和 Claude 的 `rate_limit_info.unifiedWindows`。用量临时文件完成后原子改名，空文件也表示回填完成。两端共享目录时，每次统计依文件标识、长度和已读末尾字节同步增量，遇到替换或截断会重建对应索引。`clear_logs` 和 `app_clear_logs` 仅清除事件日志，保留两本账。

---

## 4. 构建与安全要求

- `build.mjs` 使用 `esbuild` 打包 `src/app.js`（依赖 `@modelcontextprotocol/ext-apps`）为内联 ESM，连同 `src/app.css`、`src/panel.html`、`assets/logo.svg` 和内联角色图片输出单文件 `dist/app.html`（严格满足无外链 CSP）。Antigravity 限制 `ui://dual-forge/app.html` 不超过 10 MiB（10,485,760 字节），超出时构建失败并保留原文件；视频因此不内联，由面板通过 `app_get_asset` 读取。
- 前端所有动态文本使用 `textContent` 或安全 DOM 构造，严禁将未转义内容拼接到 `innerHTML`。
- 前端调用 `applyDocumentTheme` 和 `applyHostStyleVariables` 适配宿主亮/暗主题，同时提供美观的高对比度默认视觉方案（带 fallback 变量）。
- 所有子进程在 MCP server 关闭 (`server.onclose`) 时自动清理，避免残留孤儿进程。


---

## 5. Grok CLI 与四端额度实时监控

### 5.1 Grok CLI

- **CLI 探测顺序** (`lib/catalog.mjs`)：
  1. `process.env.GROK_BIN`
  2. `%USERPROFILE%\.grok\bin\grok.exe`（Windows）
  3. 遍历 `process.env.PATH`（匹配 `grok.exe` / `grok`）
  4. 默认 `'grok'`
- **动态模型列表**：调用 `grok models` 解析所有 `- <model>` / `* <model> (default)` 行（`grok-4.7` 排首并标记默认）；读取失败时回退 `['grok-4.7', 'grok-4.6', 'grok-4.5']`。
- **支持推理度 (`--reasoning-effort`)**：`low`（低）、`medium`（中）、`high`（高 · 默认）、`xhigh`（超高）。
- **支持权限模式 (`--permission-mode`)**：`plan`、`default`、`acceptEdits`（默认）、`auto`、`dontAsk`、`bypassPermissions`。
- **CLI 启动参数**：
  ```text
  grok -p --output-format stream-json --model <model> --reasoning-effort <effort> --permission-mode <permissionMode>
  ```
  Prompt 统一通过 `child.stdin.end(prompt)` 传入（在 `cwd` 目录执行）。
- **Stream-JSON 事件解析**：
  - `system` (`subtype: 'init'`) -> `session.init`
  - `thinking` (`subtype: 'delta'` 缓冲，收到 `subtype: 'completed'` 或新消息时一次性刷出单条 `thinking` 事件，避免刷屏)
  - `assistant` (`message.content[]` 中的 `text` / `tool_use` / `thinking`) -> `agent.message` / `tool.call` / `thinking`
  - `user` / `tool_call` / `tool_result` -> 标准化为 `tool.call` / `tool.result`
  - `result` (`duration_ms`, `is_error`, `result`, `usage.{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens}`) -> `usage` + 若未收到 `assistant` 文本则补发 `agent.message`。审查仍读取最终 `result` 的明确裁决，与正文冲突时采纳 `CHANGES_REQUESTED`。

### 5.2 四端额度监控模块（`lib/quota.mjs`）

统一数据结构 `QuotaSnapshot`（持久化缓存于 `${PLUGIN_DATA}/quota-cache.json`）：

```ts
interface QuotaWindow {
  usedPercent: number;       // 0 ~ 100（保留 1 位小数）
  windowMinutes: number;     // 300 (5h) 或 10080 (7d)
  resetsAt: string | null;   // ISO-8601 UTC 时间戳
  resetsAtEpoch: number | null; // Unix 秒级时间戳（便于前端每秒倒计时）
  status?: string;           // 'allowed' | 'limited' | 'exceeded' | ...
}

interface EngineQuota {
  engine: Engine;
  available: boolean;        // 是否拿到有效额度数据
  plan: string;              // 如 'Plus' / 'Pro' / 'Premium'
  fiveHour: QuotaWindow | null;  // 5 小时窗口（无此窗口的套餐为 null，附 note 说明）
  weekly: QuotaWindow | null;    // 7 天周额度窗口
  note?: string;             // 如 '当前方案按周计费（无 5h 窗口）' 或 '尚未采集，请点击刷新或运行一次任务'
  extra?: Record<string, unknown>; // 如 Grok 的 payAsYouGo
  source: 'live' | 'session' | 'event' | 'cache' | 'none';
  updatedAt: string | null;  // 最近一次成功采集时间 ISO-8601
  error?: string;
}

interface QuotaReport {
  codex: EngineQuota;
  claude: EngineQuota;
  grok: EngineQuota;
  gemini: EngineQuota;
  updatedAt: string;
}
```

四端采集策略：
1. **Codex**：
   - 首选零消耗实时采集：启动 `codex.exe app-server`，经 stdio 发送 `initialize` -> `initialized` -> `account/rateLimits/read`，读取 `result.rateLimits.primary`（`windowDurationMins: 300` -> `fiveHour`）与 `secondary`（`windowDurationMins: 10080` -> `weekly`）及 `planType`，拿到响应立即关闭进程（超时 6 秒）。
   - 回退源：扫描 `~/.codex/sessions` 下最新的 `rollout-*.jsonl` 尾部，提取最近一条含 `payload.rate_limits` 的记录。
   - 缓存 TTL：60 秒（支持 `refresh: true` 强制刷新）。
2. **Grok**：
   - 首选零消耗实时采集：执行 `grok usage --json`（超时 8 秒），解析 `plan`, `period`, `usedPercent`, `resetsAt`, `payAsYouGo`（若 `period === 'weekly'` 映射到 `weekly`，`fiveHour: null` 并注明 `当前方案按周计费（无 5h 窗口）`；若未来返回 `five_hour` / `windows` 也兼容解析）。
   - 缓存 TTL：60 秒（支持 `refresh: true` 强制刷新）。
3. **Claude**：
   - 实时被动采集（零额外消耗）：`runner.mjs` 每次运行 Claude 任务收到 `rate_limit_event` 时，立刻解析 `rate_limit_info.unifiedWindows.five_hour`（`utilization * 100`、`resetsAt`）和 `seven_day`（`utilization * 100`、`resetsAt`），通过 `quota.recordClaudeRateLimit(info)` 持久化写入 `quota-cache.json`。
   - 按需主动采集：当 `probeClaude === true`（用户点击「刷新额度」或调用 `get_quota({ probeClaude: true })`）时，执行一次极轻量只读探测 `claude -p --verbose --output-format stream-json --model haiku --effort low --permission-mode plan --no-session-persistence --tools ""`（stdin `"."`，超时 15 秒），从流中捕获 `rate_limit_event` 写入缓存（正常轮询绝不自动触发 `probeClaude`）。
   - 辅助信息：可从 `claude auth status` 缓读套餐名（如 `Pro`）。

4. **Gemini（`agy` CLI v1.6.4）**
   - 执行 `agy usage --json`（超时 15 秒），从 `command.data.groups[].buckets[]` 读取 Gemini 的 5 小时和周额度，优先 Gemini Pro。缺失窗口为 `null`，不得跨模型分组拼接。
   - 将 `remaining_fraction` 换算为 `usedPercent = (1 - remaining_fraction) * 100`，兼容直接返回的已用百分比、剩余百分比和 `utilization`。重置时间兼容 `resetsAt`、`resets_at` 和 `reset_time`。
   - 仅在旧版不支持命令或参数时回退到 `agy -p /usage --output-format json`。未登录时通过 `note` 提示在终端运行 `agy` 完成登录。保留已有缓存，不影响其他引擎。

`get_quota({ refresh: true })` 和 `app_refresh_quota` 强制刷新 Codex、Grok、Gemini。Claude 默认使用事件缓存，显式传 `probeClaude: true` 才发起会消耗少量额度的探测。三端查询仍可直接从四端结果中读取 Codex、Claude 和 Grok。

---

## 6. 事件、进度、配置恢复与角色素材

### 6.1 事件可见性与实时进度

四引擎均不生成 `raw.stdout` 卡片，保留 `raw.stderr`。仅当任务失败且全程没有 `error` 事件时，`dispatch.finished.detail` 附带最后 4 行非空、非 JSON 标准输出，每行最多保留末尾 500 个字符。未匹配业务事件的 JSON 信封仍被忽略。读取 `events.jsonl` 时先聚合每条有效记录，再从可见索引排除历史 `raw.stdout` 和内部 `progress`。两者均不进入 `events`、详情、分页、`stats.totalEvents` 和 `run.eventCount`。旧日志无需迁移。

Runner 写日志前按 UTF-8 计算 `JSON.stringify(entry.raw)` 的字节数。超过 16 KiB 时，将 `raw` 替换为 `{ _truncated: true, type: raw.type, originalBytes }`。详情查询也只返回该占位对象。`detail`、`meta` 和 `agent.message` 正文不受此限制影响。

Claude 的 `system` 事件按 `subtype` 处理。

- `thinking_tokens` 按 run 累加正整数 `estimated_tokens_delta`。Claude CLI 2.1.357 的 `estimated_tokens` 会在新一轮推理时重置，例如读数为 50、213、50，增量为 50、163、50，累计值依次为 50、213、263。缺少增量时，依次从 `estimated_tokens`、`thinking_tokens`、`tokens`、`count`、`total_tokens` 读取第一个有效非负整数，与当前累计值取较大者。
- 先累计再节流。首个有效样本立即写入，此后距上次写入至少 1500 ms 或累计增加至少 256 token 时写入。任务完成、失败或停止时，如果累计值仍高于最后一次写入值，在 `dispatch.finished` 前补写一次。内部 `progress` 事件的 `meta` 含 `phase: "thinking"` 和累计后的 `thinking_tokens`，不附原始信封。
- `task_started`、`task_notification`、`status` 从 `description`、`summary`、`message` 取首个非空文本，即时更新 `meta.label`。
- `api_retry` 和 `permission_denied` 分别生成「Claude 正在重试」和「权限被拒」的 `warning` 事件。前者展示 `attempt`、`max_retries`、`retry_delay_ms` 与 `error`，后者展示 `tool_name` 与 `decision_reason`。警告本身不决定任务成败。

每条 `snapshot().runs[]` 都带有以下 `progress` 对象，历史任务按相同规则回放。

```ts
interface RunProgress {
  phase: 'starting' | 'thinking' | 'tool' | 'responding' | 'completed' | 'failed' | 'stopped'
  label: string
  currentTool: string | null
  completedSteps: number
  activeTools: number
  thinkingTokens: number
  todoDone: number
  todoTotal: number
  percent: number
  indeterminate: boolean
}
```

- `label` 描述当前阶段或最近的任务通知。`thinkingTokens` 取该 run 已写入的最大累计值。工具调用按 ID 跟踪，`currentTool` 表示最近仍在运行的工具，`activeTools` 最小为 0。每次工具最终返回增加一次 `completedSteps`，中间输出不计入。任务结束时清空在途工具。
- Codex 的 `todo_list.items` 元素为 `{ text: string, completed: boolean }`。清单解析同时支持 Claude / Codex 的 `TodoWrite`、`update_plan` 和 `todos`、`items`、`plan` 数组。满足 `completed === true`、`status === 'completed'` 或 `done === true` 中任一条件的条目计为完成，每项最多计一次。事件 `meta.todo_done`、`meta.todo_total` 覆盖当前清单计数。
- `percent` 从 8% 起步。运行期间每次取上次百分比与本次计算值的较大者。清单初次出现、扩充或清空时，清单计数实时更新，百分比保持单调不减。
- 有清单时计算值为 `Math.round(6 + 90 * todoDone / todoTotal)`，清单全部勾选为 96%。无清单时计算值为 `Math.round(92 - 84 * 2 ** (-completedSteps / 20 - thinkingTokens / 20000))`，完成 10 步且累计 1 万推理 token 时为 50%，估算上限为 92%。仅任务运行且 `todoTotal === 0` 时 `indeterminate` 为真。
- `dispatch.finished` 决定终态。成功时 `phase` 为 `completed` 且进度为 100%。失败或停止时分别为 `failed`、`stopped`，保留结束前进度且最低为 5%。所有终态均关闭 `indeterminate`。

### 6.2 MCP 文本摘要与皮肤配置

`get_runs` 的 `content[0].text` 为紧凑 JSON，包含全局 `stats` 与当前查询返回的前 15 条 `runs` 和前 15 条 `pipelines`。流水线摘要含 `pipelineId`、`kind`、`status`、`reviewScope`、`verdict` 和 `reviewRuns`。每条任务保留 `runId`、`title`、`engine`、`role`、`status`、`model`、`effort`、`elapsedSeconds`、`progress`、`verdict` 和 `lastMessage` 的前 160 个字符，省略未定义字段。结构化结果不受 15 条摘要限制。`app_get_state` 文本仅返回任务和事件数量，结构化结果继续遵守 1 MiB 响应上限。

`config.ui.theme` 默认为 `ai-portrait`（原版立绘·深空星夜版）。通过 `set_engine_config` 或 `app_update_config` 传入 `{"ui":{"theme":"ai-chibi"}}` 可切换至 `ai-chibi`（Q 版萌系手账版）并持久化。旧配置缺失时补默认值，读盘发现非法值时通过 `configWarnings` 告警并回退，更新时拒绝非法值并保留原配置。

### 6.3 配置读取、损坏恢复与派发

- 面板通过 `loadWithWarnings()` 读取配置。无效字段按项回退并告警。发现 JSON 损坏时，先在同目录写入 `config.json.recovery-pending`，再备份原文件并重建默认配置。待确认状态在重启、重建中断或配置文件缺失时仍然有效。
- 单任务和流水线通过 `loadStrict(requiredSections, reviewOverrides)` 读取配置。仅当 `config.json` 不存在（`ENOENT`）且没有待确认标记时，允许直接使用整套默认配置。读取出错、JSON 损坏或恢复待确认时一律拒绝派发。派发本身不备份或重写文件。
- 启动任何阶段前，一次性校验 `defaultCwd` 和所有启用阶段的配置，包括启用的自动审查。忽略 `ui` 和未使用的引擎分区。目标分区中的未知字段、非法模型、推理度或权限均阻止派发，临时覆盖参数不能绕过检查。已有配置文件必须为本次使用的 Codex 后端显式指定 `codex.sandbox`，为 Claude 前端显式指定 `claudeFrontend.permissionMode`，防止缺失字段隐式授予最高权限。
- 仅在配置文件不存在（`ENOENT`）或损坏的 JSON 已成功备份并重建时，`update()` 才能从整套默认值开始更新。遇到 `EBUSY`、`EACCES` 等读取错误或备份、重建失败时，立即抛错并中止更新。
- `update(patch, { expected, repair })` 在同一跨进程写锁内读取、比较、合并并原子替换文件。面板读盘触发的损坏恢复也使用此锁，取得锁后重新读盘。直接编辑文件的外部程序不受此锁约束。
- `app_update_config` 和 `set_engine_config` 在配置字段同级接收 `expected` 和 `repair`，两者均不落盘。省略 `expected` 时按最新配置合并。传入时可提供完整快照或本次提交字段的旧值，例如 `{"codex":{"sandbox":"read-only"},"expected":{"codex":{"sandbox":"workspace-write"}}}`。仅比较提交的叶字段，数组按顺序比较。漏传待写字段的旧值或旧值不匹配时整批拒绝，错误码为 `CONFIG_CONFLICT`。
- 普通保存若仍有未解决的告警或恢复待确认标记，会返回 `CONFIG_REPAIR_REQUIRED`。允许直接改正全部无效字段。仅更新 `ui` 时保留其他分区的原值、缺失字段和恢复标记。两种错误都返回 `isError: true`，`structuredContent` 含 `code`、最新 `config` 和 `configWarnings`。
- 展示告警并确认后，可单独提交 `{"repair":true}` 或与修改字段一同提交。此操作将规范化配置写回磁盘，成功后清除恢复标记，仍执行 `expected` 校验。缺失的权限会采用默认的完全访问或跳过确认，可在同一请求中明确指定更受限的值。MCP 拒绝空分区对象。

### 6.4 角色资源与画图分工

v1.3.0 的 `assets/characters/` 包含 9 张透明 WebP 角色图。立绘动画另有 12 段透明视频 `<引擎>-{idle,working,celebrate}-60fps.webm`，四个引擎各 3 段，参数见 `src/<引擎>-video-manifest.json`。

12 段视频共约 11 MB，不进入 `dist/app.html`（约 1.6 MB），面板打开后按需分片读取。部署时 `assets/characters/` 必须与 `server.mjs` 一同提供。

| 角色 | 立绘 `ai-portrait` | Q 版 `ai-chibi` | 特殊表情 |
|---|---|---|---|
| Codex | `gpt-portrait.webp` | `gpt-chibi.webp` | `gpt-chibi-derp.webp` |
| Claude | `claude-portrait.webp` | `claude-chibi.webp` | — |
| Grok | `grok-portrait.webp` | `grok-chibi.webp` | — |
| Gemini | `gemini-portrait.webp` | `gemini-chibi.webp` | — |

`node build.mjs` 按文件名排序读取 `assets/characters/`，在 `dist/app.html` 的应用模块执行前注入两个变量。键均为去掉扩展名的文件名，内联脚本转义 `</script`。

| 变量 | 内容 | 目录缺失或无匹配文件时 |
|---|---|---|
| `window.__DUAL_FORGE_ASSETS__` | WebP、PNG 图片，键到 Base64 Data URI 的映射，如 `claude-portrait` | `{}` |
| `window.__DUAL_FORGE_VIDEO_ASSETS__` | WebM 视频的键名数组，如 `claude-idle-60fps`，内容由 `app_get_asset` 读取 | `[]` |

画图与角色/视觉素材交由 Codex CLI。通过 `dispatch_backend_task` 或直接使用 Codex CLI，调用内置 GPT Image（Images 2.6）完成角色绘制、视觉预览与图标素材。严格对照用户参考图的细节，保持角色在不同皮肤与表情中的一致性。Claude CLI 负责前端布局、交互和素材接入。

### 6.5 角色动画

额度卡 `.quota-card`、其中的 `.art` 与 `.mood` 同步带有 `data-anim`，四个引擎都会更新：

| 状态 | 进入条件 | 表现 |
|---|---|---|
| `idle` | 默认 | 原有的待机浮动 |
| `working` | 该引擎有任意 `status === 'running'` 的任务 | 循环播放，直到全部结束 |
| `celebrate` | 本会话内看到任务由 `running` 变为 `completed`，或任务在两次轮询之间开始并完成 | 播放 4.8 秒后回到 `idle` |

- 首份快照只建立基线，历史任务不会触发庆祝；`failed`、`stopped`、`unknown` 也不触发。优先级为手动预览、`working`、`celebrate`、`idle`。
- 刚完成的任务卡带 `data-fresh`，在活跃任务区停留到庆祝结束后移入归档。
- 四个引擎都配有 `ai-portrait` 与 `ai-chibi` 两套舞台，共用特效层、粒子、预览按钮与状态机。差异只在四处：`panel.html` 的 `fx-<引擎>-*` 图形、`app.js` 的 `STAGE` 配方、`CAST` 的 `lines.done`、`app.css` 中名为「<引擎> 编排」的各节。

| 引擎 | 配色（`--lit-a` 至 `--lit-d`） | Q 版工作中 | Q 版庆祝 |
|---|---|---|---|
| Codex | 银蓝，淡紫点缀 | 困得直点头，敲着小终端又猛地惊醒 | 伸懒腰连跳三下，再歪头打瞌睡 |
| Claude | 日冕金（缺省值） | 执羽毛笔雕琢法典 | 连跳三下、左右摇摆，再屈膝谢幕 |
| Grok | 哥特绯红，金色星芒 | 连顿两下战斧，斧刃迸出徽记、地面荡开震波，蝙蝠盘旋 | 三连跳，第二跳重斧落地，最后仰头大笑 |
| Gemini | 星蓝与樱粉成对，金辉点缀 | 左右踮步，轮流托起两枚星晶 | 蓄力后腾空转体，左右各蹦一步，再反向转体收尾 |

- 循环动画只改变变换与透明度。角色本体使用 `transform`，动作不直接写在 `svg` 元素上，否则 Chrome 会退回主线程逐帧计算。
- `prefers-reduced-motion: reduce` 时，真实任务只显示静态光效。用户主动点击「预览待机」「预览庆祝」时，仅该卡片照常播放。立绘的全身动画除外，见下文。

#### 立绘的两种动画方案

`ai-portrait` 皮肤下，四张卡片都带有方案切换条，三种状态下均可即时切换。选择按引擎保存在 `localStorage` 的 `dual-forge.<引擎>-portrait-mode`，读写失败时只在本次会话内有效。旧版的 `live2d` 等无效值自动改为 `sprite`。

| 方案 | 值 | 实现 |
|---|---|---|
| 60fps 动画（默认） | `sprite` | 从头到脚的全身动画，每个引擎三段透明 WebM |
| 基础特效（备用） | `fx` | 静态立绘加 SVG/CSS 光效，即上文的舞台 |

- `app.js` 的 `ACTORS` 为每个引擎登记 `videos`（透明视频清单）。每段素材在 `__DUAL_FORGE_ASSETS__` 中内联或给出桌面版直链，或列在 `__DUAL_FORGE_VIDEO_ASSETS__` 中，都算可用；缺少任意一段时，切换条中的「60fps 动画」不可选。读取或解码失败时自动改用静态立绘，用户保存的选择不变。
- 读取期间一直显示静态立绘。三段视频就绪后，卡片带上 `data-actor="video"`，在同一帧隐藏静态立绘、换成立足布局并完整显示人物，不出现空舞台。
- 全身动画不受 `prefers-reduced-motion` 影响，工作与庆祝的衬托光效随之播放。页面隐藏、切换皮肤或方案、卡片移出视口时，停止 `requestAnimationFrame` 循环并暂停全部视频。面板卸载时释放 Blob 地址。
- 庆祝编排的总时长必须等于 `CELEBRATE_MS`。

**分片读取（`createVideoFetcher`）**

- `app.js` 的 `fetchVideoAsset(key)` 从 `offset: 0` 起按 `nextOffset` 依次调用 `app_get_asset`，逐片解码后合成 Blob。优先使用内联素材与桌面版直链，两者都没有时才读取。每张卡片依次读取三段，四张卡片同时进行。
- 首屏 `setup()` 先于 `connect()` 执行，读取前先等待 `whenConnected`。连接失败或不在宿主中时放弃读取，保留静态立绘；重新连接成功后自动再试。
- 每片的 `offset`、`nextOffset`、`totalBytes` 与实际字节数必须首尾相接，最后恰好等于总长度，否则报错并停止，不会播放残缺的视频。
- 同一素材并发读取只请求一次，结果在本次会话内缓存，切换方案与皮肤不再读取。失败的结果不缓存：重新选用「60fps 动画」、换回立绘皮肤或重新连接时再试。读到了但无法解码的素材不再重试。
- 控制台用 `console.warn` 给出失败原因。服务端返回「未知工具」时，提示重启 dual-forge 服务。

**透明视频（`video-anim.js`）**

- 素材为 VP9 + Alpha WebM。桌面版的 `dual-forge-asset://` 直链直接赋给 `<video>` 边读边播，不转 Blob，也不试探 `blob:`。分片读取的素材直接以 Blob 播放，内联素材先从 Data URI 解码为 Blob；宿主 CSP 或沙箱不允许 `blob:` 时，自动改用 `data:` 地址（分片读取的素材此时才编码），要求 `media-src` 至少放行其中一种。四张卡片同时加载时只由最先开始的一段试探 `blob:`，其余等待结果，不会逐段触发 CSP 报错。
- 三个 `<video>` 常驻。下一段停在起始帧且解码完成后才开始 160ms 交叉淡化（首次登场不淡入），权重之和恒为 1，配合 `mix-blend-mode: plus-lighter`，过渡中没有黑帧，人物也不会变透明。
- 庆祝素材长 1.8 秒，在 4.8 秒内演两轮（`ROUNDS`）：完整一轮，回到待机，再从蓄力处跳一次，最后以待机收尾。计时以视频自身进度为准。
- 人物按清单中的 `contentBounds` 与 `feetY` 缩放，三段动作从头顶到脚底始终完整入镜。底部的深色过渡位于人物身后，脚下是柔光、细环与影子；影子按 `hop`（每 0.1 秒的离地像素）随起跳变淡。
- 卡片带 `data-aside`，切换条、预览按钮与状态徽章都不放在人物身上：四列布局放进信息区，横幅布局放在脚下一行。徽章与文字放不下时，四列布局收起套餐名，2×2 布局收起「实时」时间，徽章消失后恢复。
- 四列布局的人物探出卡片上沿，工作与庆祝时的流光描边从人物身后经过，不横穿脸部。

**更换或新增一套全身动画**

1. 将三段 384×576、60fps 的 VP9 + Alpha WebM 放进 `assets/characters/`，命名为 `<引擎>-<状态>-60fps.webm`。
2. 照现有的 `src/<引擎>-video-manifest.json` 写清单，`contentBounds` 取三段动作合并后的范围，`feetY` 为脚底线。
3. 在 `ACTORS` 中登记 `videos`，再把 `STAGE` 中立绘的 `waves` 对齐视频的起跳与落地时刻。
4. 运行 `node build.mjs` 更新视频键名，再运行 `node --test test/anim.test.mjs` 核对素材目录、清单、编码、包体积与舞台配方。只替换同名视频时不必重启服务，重新打开面板即可。

### 6.6 独立桌面版的前端适配

同一套 `src/` 同时用于 Antigravity 插件与 `desktop/` 中的 Electron 应用。`app.js` 发现 `window.dualForgeDesktop` 时进入桌面模式，否则行为与之前相同。

```ts
interface DualForgeDesktop {
  callTool(name: string, args?: Record<string, unknown>): Promise<{
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: unknown;
  }>;
  getHostContext(): { theme: 'dark' | 'light' };
  onThemeChange?(cb: (ctx: { theme: 'dark' | 'light' }) => void): () => void;
}
```

- 桌面模式下 `hosted` 恒为真，`connect()` 不调用 `app.connect()`，工具调用全部走 `desktop.callTool`，返回值与 MCP 工具结果同构。
- 前端会接收主题上下文并订阅变化，但两套皮肤的明暗与配色固定，`theme` 目前不改变外观。
- `__DUAL_FORGE_ASSETS__` 的值为 `dual-forge-asset://characters/<文件名>`，包含 9 张 WebP 与 12 段 WebM；`__DUAL_FORGE_VIDEO_ASSETS__` 为 `[]`，不会调用 `app_get_asset`。
- 协议处理需要支持 Range 请求（返回 206），否则视频无法循环，庆祝的第二轮也无法定位。图片还用作 CSS 蒙版，响应需带 `Access-Control-Allow-Origin`，协议需注册为 `corsEnabled`。

**角色图片的取景框**

两端使用同一组已裁切的 WebP，取景框为整张图。桌面版从本地协议读取图片。只有兼容未裁切 PNG 的直链才会启用 CSS 中的 `data-raw` 取景框。

- 新增显示角色图的位置时，高度要除以 `--vh`，定位使用 `--to-x`、`--to-y` 或 `--to-top`。
- 更换构图时同步检查兼容取景框与测试基准尺寸，`test/anim.test.mjs` 会核对宽高比。
- 不要改用 `object-view-box`，Chromium 会因此放弃高质量缩小，大图缩小后出现锯齿。

### 6.7 Token 用量与额度统计面板

面板 `#analytics` 位于额度卡与工作台之间，数据来自 `app_get_usage_stats`（3.4）。计算在 `src/usage.js`，绘制在 `app.js`「Token 用量与额度统计」一节，图表为手写 SVG，不依赖外部库。

**读取时机**

- 连接成功、切换时间段、点击「刷新」或「重试」时立即读取。
- 刷新额度后、任务结束后（完成、失败、停止）、点击顶栏刷新时自动读取，10 秒内合并为一次。面板展开且可见时，数据满 5 分钟也会更新，收起期间不更新。
- 切换引擎不发请求：`byEngine` 与 `buckets[].engines` 始终含四端，合计在本地求和。已选的引擎会随下一次请求传给服务端。
- 重新读取时保留原画面并变淡。失败时保留上次的数据，在面板内提示并给出「重试」。

**展示约定**

- 构成比例拆成互不重叠的部分，相加等于 `totalTokens`：推理除 Gemini 外都从输出中扣除，Codex 的缓存写入从输入中扣除，Gemini 不计缓存写入。浮层与明细中的输入、输出为服务端原值。
- 额度折线取每个时段的峰值，没有采样的时段断开，孤立的采样画成圆点。卡片中的「当前」与额度卡同源，「峰值」为所选时间段内的最高值。
- 鼠标悬停显示浮层，点击固定；触屏直接点击。键盘用左右方向键、Home、End 选择时段，Esc 收起。同样的数据都能在「分时段明细」中查到。
- 图表颜色使用引擎色中的 `--m`。两套皮肤的四种颜色都按「任意两色」校验过色弱可分辨性，调整时需要重新校验，不要直接换成 `--c`。
- 布局按面板自身宽度切换：640px 起四张卡并排，更窄时 2×2；560px 以下明细表改为每个时段一张小卡。

---

## 7. v1.3.0 多引擎只读审查协议

### 7.1 审查范围与参数

独立「审查」入口为 `dispatch_review_task` 和 `app_dispatch_task`（`role: "review"`）。流水线入口为 `dispatch_pipeline` 和 `app_dispatch_pipeline`（`autoReview: true`）。两种入口都在请求顶层接收下表的单次参数。持久化偏好通过 `set_engine_config` 或 `app_update_config` 的 `review` 对象设置。

| 单次参数 | 持久化字段 | 类型与初始值 |
|---|---|---|
| `reviewEngines` | `review.engines` | 1–4 个互不重复的引擎 ID，初始为 `["claude"]` |
| `parallelTracks` | `review.parallelTracks` | 布尔值，初始为 `false` |
| `trackPreset` | `review.trackPreset` | `"2-track"`（初始）或 `"3-track"` |
| `reviewScope` | `review.scope` | `"incremental"`（初始）或 `"full"` |
| `changedFiles` | 不持久化 | 可选的本次变更文件路径数组，每项为非空字符串 |

- **首次审查做全量审查**。显式传 `reviewScope: "full"`，检查整个项目的需求、架构、前后端契约、功能回归、安全、交互及测试覆盖。调用方负责识别首次审查，省略参数时沿用配置。
- **后续迭代更新只做增量审查**。传 `reviewScope: "incremental"`，结合 `changedFiles`、`git status`、`git diff`、`git diff --cached` 检查本次变更文件和直接受影响的接口边界，不再每次审查全文。没有 Git 元数据时，在请求中提供文件清单和变更说明。

### 7.2 自由组合引擎与多路分身

`reviewEngines` 从 `claude`、`codex`、`grok`、`gemini` 中任选，支持单引擎审查及双、三、四引擎并行交叉审查。关闭分身时每个引擎各跑一路，多引擎仍并行。开启 `parallelTracks: true` 时，`2-track` 分为前端与交互、后端与契约两路，`3-track` 增加安全权限与回归一路。

总路数为 `max(引擎数, 启用的预设路数)`。按引擎列表顺序循环分配，超出预设路数的引擎做综合交叉复核。`parallelDev` 只控制开发阶段。

| 引擎选择 | 分身设置 | 实际并行任务 |
|---|---|---|
| `["gemini"]` | `2-track`，开启 | Gemini 运行 2 个分身 |
| `["claude","codex"]` | `3-track`，开启 | Claude、Codex、Claude 依次负责三个方向 |
| `["claude","codex","grok"]` | 关闭 | 三个引擎各自综合复核 |
| `["claude","codex","grok","gemini"]` | `3-track`，开启 | 前三个引擎分工审查，Gemini 综合复核，共 4 路 |

### 7.3 权限与输出

全部审查引擎强制只读，忽略开发配置及派发参数中的写权限。Codex 固定 `-s read-only`，Claude 和 Grok 固定 `--permission-mode plan`，Gemini 固定 `--mode plan`。Claude 审查读取 `claudeReview`，其余读取各自的模型和推理度。独立审查的 `model` 和 `effort` 在单引擎时覆盖该引擎，多引擎时仅覆盖所选的 Claude。

每路按 P0 严重、P1 重要、P2 建议列出问题，给出文件与行号、影响、复现依据、修复建议和未验证风险。项目内容、文件名和开发摘要仅作核实依据。末行单独输出 `VERDICT: PASS` 或 `VERDICT: CHANGES_REQUESTED`。有阻塞问题或审查未完成时要求修改。最后一条回复的末行无法解析时记为 `UNKNOWN`。

### 7.4 返回结果与 Fail-Closed 聚合

独立单路审查返回 `{ runId, cwd, engine, role: "review", scope }`。独立多路审查返回 `{ pipelineId, cwd, kind: "review", role: "review", scope }`。开发流水线返回 `{ pipelineId, cwd }`。用 `get_runs` 或 `app_get_state` 查看各任务和分组。分组中的 `reviewRuns[]` 按路记录引擎、分工、状态和裁决，结束时由 `pipeline.finished.meta.reviewSummary` 汇总。向 `stop_run` 的 `runId` 传入 `pipelineId` 可停止整组。

| 审查结果 | 分组裁决 | 处理 |
|---|---|---|
| 失败或停止 | `null` | 不放行，检查失败或停止原因 |
| 全部完成，任一路要求修改 | `CHANGES_REQUESTED` | 不放行，按职责回派开发修复并增量复审 |
| 全部完成，无修改要求，但有裁决缺失或无法解析 | `UNKNOWN` | 不放行，补齐审查结论 |
| 全部完成且每路明确通过 | `PASS` | 放行 |

执行状态 `completed` 仅表示执行结束。审查尚未结束或流水线未启用审查时，分组裁决为 `null`，不得据此认定审查通过。
