import { lstat, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { ListToolsRequestSchema, CallToolRequestSchema, ListResourcesRequestSchema,
  ReadResourceRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { getCatalog, claudeEfforts, geminiEfforts, grokEfforts } from './lib/catalog.mjs';
import { createConfig, sandboxes, permissionModes, grokPermissionModes, geminiPermissionModes, uiThemes,
  reviewEngines, reviewTrackPresets, reviewScopes } from './lib/config.mjs';
import { usageStatsSchema, usageSummary } from './lib/analytics.mjs';
import { createQuotaManager } from './lib/quota.mjs';
import { createStore, eventBudget } from './lib/store.mjs';
import { createRunner } from './lib/runner.mjs';

const APP_URI = 'ui://dual-forge/app.html';
const assetDir = new URL('./assets/characters/', import.meta.url);
const assetKey = /^[a-z0-9-]+$/;
const assetCache = new Map();
const CHUNK_BYTES = 384 * 1024;
const appPath = process.env.DUAL_FORGE_APP_HTML || fileURLToPath(new URL('./dist/app.html', import.meta.url));
const resource = {
  uri: APP_URI, name: 'AI 娘派遣所', mimeType: 'text/html;profile=mcp-app',
  _meta: { ui: { prefersBorder: false } }
};
const openMeta = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'AI 娘派遣所', hideFloatingComposer: true },
      { type: 'global', title: 'AI 娘派遣所' }
    ]
  }
};
const server = new Server({ name: 'dual-forge', version: '1.3.0' }, { capabilities: { tools: {}, resources: {} } });
const config = createConfig(), store = createStore();
const quota = createQuotaManager({ analytics: store.analytics });
const runner = createRunner({ config, store, quota });
const validator = new AjvJsonSchemaValidator();
const tools = [], actions = new Map();
const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const choice = values => ({ type: 'string', enum: values });
const string = { type: 'string' }, text = { type: 'string', pattern: '\\S' }, bool = { type: 'boolean' };
const role = choice(['backend', 'frontend', 'review', 'grok', 'gemini']);
const limit = { type: 'integer', minimum: 0, default: 400 };
const cwd = { ...string, description: '项目绝对路径，留空时使用配置中的默认工作目录' };
const model = text, effort = text, sandbox = choice(sandboxes), permissionMode = choice(permissionModes);
const claudeEffort = choice(claudeEfforts.map(entry => entry.id));
const claude = { model, effort: claudeEffort, permissionMode };
const grok = { model, effort: choice(grokEfforts.map(entry => entry.id)), permissionMode: choice(grokPermissionModes) };
const gemini = { model, effort: choice(geminiEfforts.map(entry => entry.id)), permissionMode: choice(geminiPermissionModes) };
const review = {
  engines: { type: 'array', items: choice(reviewEngines), uniqueItems: true, minItems: 1, maxItems: 4 },
  parallelTracks: bool, trackPreset: choice(reviewTrackPresets), scope: choice(reviewScopes)
};
const reviewOptions = {
  reviewEngines: review.engines, parallelTracks: bool, trackPreset: review.trackPreset, reviewScope: review.scope,
  changedFiles: { type: 'array', items: text }
};
const codex = { model, effort, sandbox };
const section = fields => ({ ...object(fields), minProperties: 1 });
const configFields = { codex: section(codex), claudeFrontend: section(claude), claudeReview: section(claude),
  grok: section(grok), gemini: section(gemini), review: section(review), ui: section({ theme: choice(uiThemes) }), defaultCwd: string };
const settings = object({ ...configFields,
  expected: { ...section(configFields), description: '本次修改字段的预期旧值，可传完整配置快照' },
  repair: { ...bool, description: '确认配置告警并写回规范化配置，可不传修改字段' }
});
const common = { prompt: text, title: string, cwd };
const pipeline = object({
  title: string, cwd, backendPrompt: text, frontendPrompt: text, reviewPrompt: text,
  ...reviewOptions, parallelDev: bool, autoReview: bool, codexModel: model, codexEffort: effort,
  geminiPrompt: text, geminiModel: model, geminiEffort: gemini.effort,
  grokPrompt: text, grokModel: model, grokEffort: grok.effort,
  claudeFrontendModel: model, claudeFrontendEffort: claudeEffort,
  claudeReviewModel: model, claudeReviewEffort: claudeEffort
});
const stop = object({ runId: text }, ['runId']);

function register(name, description, inputSchema, action, meta) {
  if (name.startsWith('app_')) meta = { ui: { visibility: ['app'] } };
  tools.push({ name, description, inputSchema, ...(meta && { _meta: meta }) });
  actions.set(name, { action, validate: validator.getValidator(inputSchema) });
}
async function engineConfig({ background = false } = {}) {
  const catalog = await getCatalog({ background });
  const { config: settings, warnings } = config.loadWithWarnings();
  return { catalog, config: settings, configWarnings: warnings };
}
async function snapshot(includeEvents, filters = {}) {
  const [settings, report] = await Promise.all([
    engineConfig({ background: true }), quota.getQuota({ background: true })
  ]);
  return { ...settings, quota: report, ...store.snapshot({ ...filters, includeEvents }) };
}
async function dispatch(options) {
  const { done, ...task } = await runner.dispatchTask(options);
  return { ...task, role: options.role };
}
async function startPipeline(options) {
  const { pipelineId, cwd } = await runner.dispatchPipeline(options);
  return { pipelineId, cwd };
}
const save = ({ expected, repair, ...patch }) => ({ config: config.update(patch, { expected, repair }) });
const stopRun = ({ runId }) => runner.stopRun(runId);

register('open_dual_forge', '打开AI 娘派遣所', object(), () => snapshot(false), openMeta);
const probeClaude = { ...bool, default: false, description: '显式启用时发送一次 Haiku 请求，会消耗少量 Claude 额度' };
register('get_quota', '查询 Codex、Claude、Grok 和 Gemini 的 5 小时与周额度及重置时间',
  object({ refresh: bool, probeClaude }), args => quota.getQuota(args));
for (const name of ['get_usage_stats', 'app_get_usage_stats']) {
  register(name, '按时间段统计四引擎的 Token、费用、任务数和额度历史', usageStatsSchema,
    args => store.analytics.getStats({ ...args, currentQuota: quota.currentQuota() }));
}
register('app_refresh_quota', '立即刷新额度，默认沿用 Claude 事件缓存',
  object({ probeClaude }), args => quota.getQuota({ ...args, refresh: true }));
register('get_engine_config', '查询当前配置、CLI 版本、模型与推理度目录', object(), engineConfig);
register('set_engine_config', '合并并持久化默认配置', settings, save);
const taskOptions = { ...codex, permissionMode: choice([...new Set([
  ...permissionModes, ...grokPermissionModes, ...geminiPermissionModes
])]), ...reviewOptions };
for (const [key, description, fields] of [
  ['backend', '派发 Codex 后端开发任务', codex], ['frontend', '派发 Claude 前端开发任务', claude],
  ['review', '只读审查，默认增量。可选全量、多引擎交叉审查或并行分轨。分组返回 pipelineId', taskOptions],
  ['grok', '派发 Grok 开发任务', grok], ['gemini', '通过 agy 派发 Gemini 协作任务', gemini]
]) {
  register('dispatch_' + key + '_task', description, object({ ...common, ...fields },
    ['prompt']), args => dispatch({ ...args, role: key }));
}
register('dispatch_pipeline', '至少指定一个开发任务，默认串行开发，成功后自动审查', pipeline, startPipeline);
const filters = { engine: choice(reviewEngines), role, runId: text, limit,
  beforeEventId: { ...text, description: '传入当前页第一条事件的 ID，继续读取更早的事件' } };
register('get_runs', '查询任务与流水线，includeEvents 为 true 时附带事件，统计为日志全量计数', object({
  ...filters, includeEvents: { ...bool, default: false }
}), args => store.snapshot({ includeEvents: false, ...args }));
register('stop_run', '按任务 ID 或流水线 ID 停止执行', stop, stopRun);
register('clear_logs', '无活动任务时清空全部日志', object(), store.clear);
register('app_get_state', '读取面板状态与筛选后的事件', object(filters), args => snapshot(true, args));
register('app_get_asset', '按原始字节偏移量分片读取 WebM 素材，使用 nextOffset 续读',
  object({ key: { type: 'string', pattern: assetKey.source }, offset: { type: 'integer', minimum: 0 } }, ['key']), getAsset);
register('app_get_event_detail', '按 ID 读取完整事件。超大记录依次用 nextOffset 作为 offset 读取并拼接 jsonChunk',
  object({ eventId: text, offset: { type: 'integer', minimum: 0 } }, ['eventId']), eventDetail);
register('app_update_config', '保存面板配置', settings, save);
register('app_dispatch_task', '派发开发或只读审查任务', object({ ...common, role, ...taskOptions },
  ['role', 'prompt']), dispatch);
register('app_dispatch_pipeline', '启动流水线', pipeline, startPipeline);
register('app_stop_run', '停止任务或流水线', stop, stopRun);
register('app_clear_logs', '清空日志', object(), store.clear);

const bytes = value => Buffer.byteLength(JSON.stringify(value));
const maxResponse = 1000 * 1024;

async function getAsset({ key, offset = 0 }) {
  if (!assetKey.test(key)) throw new Error('非法素材键名');
  const file = new URL(key + '.webm', assetDir);
  let entry = assetCache.get(key);
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw new Error('未知素材 ' + key);
    if (!entry || entry.mtimeMs !== info.mtimeMs || entry.buf.length !== info.size) {
      entry = { mtimeMs: info.mtimeMs, buf: await readFile(file) };
      assetCache.set(key, entry);
    }
  } catch (error) {
    assetCache.delete(key);
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('未知素材 ' + key);
    throw error;
  }
  const { buf } = entry;
  if (buf.length ? offset >= buf.length : offset > 0) throw new Error('素材读取位置超出范围');
  const end = Math.min(offset + CHUNK_BYTES, buf.length);
  return {
    key, mimeType: 'video/webm', assetChunk: buf.subarray(offset, end).toString('base64'),
    offset, nextOffset: end < buf.length ? end : null, totalBytes: buf.length
  };
}

function eventDetail({ eventId, offset = 0 }) {
  const event = store.getEventDetail(eventId);
  const json = JSON.stringify(event);
  if (!offset && Buffer.byteLength(json) < maxResponse - 1024) return { event };
  if (offset >= json.length) throw new Error('事件读取位置超出范围');
  // JSON text can expand again when quoted inside structuredContent.
  const jsonChunk = json.slice(offset, offset + 240000);
  const next = offset + jsonChunk.length;
  return { eventId, jsonChunk, nextOffset: next < json.length ? next : null };
}

function response(data, runId) {
  function summary() {
    if (data.buckets) return usageSummary(data);
    if (data.runs && !data.catalog) {
      return JSON.stringify({
        stats: data.stats,
        pipelines: data.pipelines.slice(0, 15).map(({ pipelineId, kind, status, reviewScope, verdict, reviewRuns }) =>
          ({ pipelineId, kind, status, reviewScope, verdict, reviewRuns })),
        runs: data.runs.slice(0, 15).map(r => ({
          runId: r.runId, title: r.title, engine: r.engine, role: r.role, status: r.status,
          model: r.model, effort: r.effort, elapsedSeconds: r.elapsedSeconds, progress: r.progress,
          verdict: r.verdict, lastMessage: r.lastMessage?.slice(0, 160)
        }))
      });
    }
    if (data.runs) return 'runs: ' + data.runs.length + ', events: ' + data.events.length;
    if (data.event) return 'event: ' + data.event.id;
    if (data.jsonChunk) return 'event: ' + data.eventId;
    if (data.assetChunk !== undefined) return 'asset: ' + data.key;
    if (data.catalog) return JSON.stringify({ config: data.config, configWarnings: data.configWarnings,
      codex: data.catalog.codex.available, claude: data.catalog.claude.available, grok: data.catalog.grok.available,
      gemini: data.catalog.gemini.available });
    return JSON.stringify(data);
  }
  const pack = () => ({ content: [{ type: 'text', text: summary() }], structuredContent: data });
  let excess = bytes(pack()) - maxResponse;
  if (excess > 0 && data.events?.length) {
    // A single event can exceed the entire transport budget. Keep its ID discoverable.
    const event = data.events[0];
    if (bytes(event) > eventBudget) {
      const { id, _ts, _run_id, _pipeline_id, _role, _engine, type, status } = event;
      data.events[0] = { id, _ts, _run_id, _pipeline_id, _role, _engine, type, status,
        meta: { detailDeferred: true, originalLength: event.detail?.length } };
      excess = bytes(pack()) - maxResponse;
    }
  }
  // Keep current work and the selected task. Evict old summaries before recent events.
  for (const key of ['runs', 'pipelines', 'events']) {
    if (excess <= 0) return pack();
    const entries = data[key];
    if (!entries?.length) continue;
    if (key === 'events') {
      while (entries.length && excess > 0) excess -= bytes(entries.shift());
    } else {
      for (let i = entries.length - 1; i >= 0 && excess > 0; i--) {
        const entry = entries[i];
        if (entry.status === 'running' || (runId && [entry.runId, entry.pipelineId].includes(runId))) continue;
        excess -= bytes(entry);
        entries.splice(i, 1);
      }
    }
  }
  if (excess <= 0) return pack();
  throw new Error('响应超出 1 MiB，请缩小查询范围');
}

server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    const tool = actions.get(params.name);
    if (!tool) throw new Error('未知工具 ' + params.name);
    const args = params.arguments ?? {};
    const check = tool.validate(args);
    if (!check.valid) throw new Error('参数错误 ' + check.errorMessage);
    return response(await tool.action(args), args.runId);
  } catch (error) {
    const result = { isError: true, content: [{ type: 'text', text: error.message.slice(0, 2000) }] };
    if (error.config) {
      result.structuredContent = { code: error.code, config: error.config, configWarnings: error.configWarnings };
    }
    return result;
  }
});
server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [resource] }));
server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
  if (params.uri !== APP_URI) throw new McpError(ErrorCode.InvalidParams, '未知 UI 资源');
  try {
    const { uri, mimeType, _meta } = resource;
    return { contents: [{ uri, mimeType, _meta, text: await readFile(appPath, 'utf8') }] };
  } catch (error) {
    throw new McpError(ErrorCode.InternalError, '无法读取面板，请运行 npm run build 或设置 DUAL_FORGE_APP_HTML。' + error.message);
  }
});

server.onclose = () => { quota.shutdown(); void runner.shutdown(); };
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void server.close());
process.stdin.once('end', () => void server.close());
await server.connect(new StdioServerTransport());
