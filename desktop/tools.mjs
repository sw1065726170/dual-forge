// Panel-only counterpart of server.mjs. Keep the schemas and response budget in sync.
import Ajv from 'ajv';
import { getCatalog, claudeEfforts, geminiEfforts, grokEfforts } from './app-lib/catalog.mjs';
import { createConfig, sandboxes, permissionModes, grokPermissionModes, geminiPermissionModes, uiThemes,
  reviewEngines, reviewTrackPresets, reviewScopes } from './app-lib/config.mjs';
import { usageStatsSchema, usageSummary } from './app-lib/analytics.mjs';
import { createQuotaManager } from './app-lib/quota.mjs';
import { createStore, eventBudget } from './app-lib/store.mjs';
import { createRunner } from './app-lib/runner.mjs';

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
const taskOptions = { ...codex, permissionMode: choice([...new Set([
  ...permissionModes, ...grokPermissionModes, ...geminiPermissionModes
])]), ...reviewOptions };
const filters = { engine: choice(reviewEngines), role, runId: text, limit,
  beforeEventId: { ...text, description: '传入当前页第一条事件的 ID，继续读取更早的事件' } };
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const maxResponse = 1000 * 1024;

function response(data, runId) {
  function summary() {
    if (data.buckets) return usageSummary(data);
    if (data.runs) return 'runs: ' + data.runs.length + ', events: ' + data.events.length;
    if (data.event) return 'event: ' + data.event.id;
    if (data.jsonChunk) return 'event: ' + data.eventId;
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

export function createTools() {
  const config = createConfig(), store = createStore();
  const quota = createQuotaManager({ analytics: store.analytics });
  const runner = createRunner({ config, store, quota });
  const ajv = new Ajv({ strict: false, validateSchema: false, allErrors: true });
  const actions = new Map();
  function register(name, schema, action) {
    actions.set(name, { validate: ajv.compile(schema), action });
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

  register('app_refresh_quota', object({ probeClaude: { ...bool, default: false } }),
    args => quota.getQuota({ ...args, refresh: true }));
  register('app_get_usage_stats', usageStatsSchema,
    args => store.analytics.getStats({ ...args, currentQuota: quota.currentQuota() }));
  register('app_get_state', object(filters), args => snapshot(true, args));
  register('app_get_event_detail',
    object({ eventId: text, offset: { type: 'integer', minimum: 0 } }, ['eventId']), eventDetail);
  register('app_update_config', settings, save);
  register('app_dispatch_task', object({ ...common, role, ...taskOptions }, ['role', 'prompt']), dispatch);
  register('app_dispatch_pipeline', pipeline, startPipeline);
  register('app_stop_run', stop, stopRun);
  register('app_clear_logs', object(), store.clear);

  async function call(name, args) {
    try {
      const tool = actions.get(name);
      if (!tool) throw new Error('未知工具 ' + name);
      args ??= {};
      if (!tool.validate(args)) throw new Error('参数错误 ' + ajv.errorsText(tool.validate.errors));
      return response(await tool.action(args), args.runId);
    } catch (error) {
      const result = { isError: true, content: [{ type: 'text', text: String(error.message ?? error).slice(0, 2000) }] };
      if (error.config) {
        result.structuredContent = { code: error.code, config: error.config, configWarnings: error.configWarnings };
      }
      return result;
    }
  }
  function shutdown() {
    quota.shutdown();
    return runner.shutdown();
  }
  return { call, shutdown };
}
