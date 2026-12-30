import { randomUUID } from 'node:crypto';
import { appendFileSync, fstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAnalytics } from './analytics.mjs';
import { createJsonlReader, readBytes } from './jsonl.mjs';
import { dataDir } from './config.mjs';

const descending = (a, b) => b.updatedAt.localeCompare(a.updatedAt);
const roles = ['backend', 'frontend', 'review', 'grok', 'gemini'];
const engineFor = role => role === 'backend' ? 'codex' : ['grok', 'gemini'].includes(role) ? role : 'claude';
export const eventBudget = 800 * 1024;
const clip = (value, length) => typeof value === 'string' ? value.slice(0, length) : '';
const owner = ({ instanceId, serverPid, childPid }) => ({ instanceId, serverPid, childPid });
const visible = type => type !== 'raw.stdout' && type !== 'progress';
const terminalLabels = { completed: '已完成', failed: '执行失败', stopped: '已停止' };
// Track in-flight IDs outside the public snapshot. Codex may update one call repeatedly.
const pendingTools = new WeakMap();

function initialProgress() {
  return {
    phase: 'starting', label: '正在连接…', currentTool: null, completedSteps: 0, activeTools: 0,
    thinkingTokens: 0, todoDone: 0, todoTotal: 0, percent: 8, indeterminate: false
  };
}

function updateProgress(run, { type, title, status }, meta) {
  const p = run.progress;
  if (Object.hasOwn(terminalLabels, run.status)) {
    p.phase = run.status;
    p.label = terminalLabels[run.status];
    p.percent = run.status === 'completed' ? 100 : Math.max(5, p.percent);
    p.indeterminate = false;
    p.currentTool = null;
    p.activeTools = 0;
    pendingTools.delete(run);
    return;
  }

  if (Number.isSafeInteger(meta.todo_total) && meta.todo_total >= 0 &&
      Number.isSafeInteger(meta.todo_done) && meta.todo_done >= 0) {
    p.todoTotal = meta.todo_total;
    p.todoDone = Math.min(meta.todo_done, p.todoTotal);
  }
  if (type === 'tool.call' || (type === 'tool.result' && status !== 'running')) {
    const tools = pendingTools.get(run) ?? new Map();
    if (type === 'tool.call') {
      tools.set(meta.item_id ?? Symbol(), clip(meta.tool_name || title, 100) || '工具');
      pendingTools.set(run, tools);
    } else {
      tools.delete(meta.item_id ?? tools.keys().next().value);
      p.completedSteps++;
      if (!tools.size) pendingTools.delete(run);
    }
    p.activeTools = tools.size;
    p.currentTool = [...tools.values()].at(-1) ?? null;
    p.phase = p.activeTools ? 'tool' : 'thinking';
    p.label = p.activeTools ? '调用 ' + p.currentTool + '…' : '推理中…';
  } else if (type === 'agent.message') {
    p.phase = 'responding';
    p.label = '输出回复…';
  } else if (type === 'thinking' || (type === 'progress' && meta.phase === 'thinking')) {
    p.phase = 'thinking';
    p.label = '推理中…';
    if (Number.isSafeInteger(meta.thinking_tokens) && meta.thinking_tokens >= 0) {
      p.thinkingTokens = Math.max(p.thinkingTokens, meta.thinking_tokens);
    }
  }
  if (type === 'progress' && meta.label) p.label = clip(meta.label, 161) || p.label;
  p.indeterminate = run.status === 'running' && !p.todoTotal;
  const computedPercent = p.todoTotal
    ? Math.round(6 + 90 * p.todoDone / p.todoTotal)
    : Math.round(92 - 84 * 2 ** (-p.completedSteps / 20 - p.thinkingTokens / 20000));
  p.percent = Math.max(p.percent, computedPercent);
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { return process.kill(pid, 0); }
  catch (error) { return error.code !== 'ESRCH'; } // EPERM and unknown errors cannot prove death.
}

function updateStage(pipeline, role, runId, status, engine, track, verdict) {
  if (role === 'review') {
    let entry = pipeline.reviewRuns.find(run => run.runId === runId);
    if (!entry) {
      entry = { runId, engine, track: track ?? null };
      pipeline.reviewRuns.push(entry);
    }
    Object.assign(entry, { status, verdict: verdict ?? null });
    // Older clients only know a single stage. Never expose a partial PASS there.
    if (pipeline.reviewRuns.length > 1) {
      pipeline.stages.review = { runId: pipeline.reviewRuns[0].runId, status: 'running' };
      return;
    }
  }
  pipeline.stages[role] = { runId, status, ...(verdict && { verdict }) };
}

function aggregate(runs, pipelines, event) {
  const { _run_id: runId, _pipeline_id, _ts: time, _engine: engine, _role: role, type } = event;
  const meta = event.meta ?? {};
  const pipelineId = _pipeline_id || meta.pipeline_id;
  if (type.startsWith('pipeline.')) {
    const id = pipelineId || runId;
    const pipeline = pipelines.get(id) ?? {
      pipelineId: id, title: meta.task_title || event.title, cwd: meta.cwd || '',
      parallelDev: !!meta.parallelDev, autoReview: meta.autoReview !== false,
      kind: meta.kind ?? 'pipeline', verdict: null, reviewScope: meta.reviewScope ?? null, reviewRuns: [],
      stages: {}, status: 'running', startedAt: time
    };
    pipeline.updatedAt = time;
    if (type === 'pipeline.started') Object.assign(pipeline, owner(meta), { role, engine });
    if (type === 'pipeline.finished') {
      pipeline.status = event.status;
      pipeline.verdict = event.status === 'completed' ? meta.verdict ?? null : null;
      if (Array.isArray(meta.reviewSummary)) pipeline.reviewRuns = meta.reviewSummary;
      if (pipeline.reviewRuns.length) {
        pipeline.stages.review = { runId: pipeline.reviewRuns[0].runId, status: event.status,
          ...(pipeline.verdict && { verdict: pipeline.verdict }) };
      }
    }
    if (type === 'pipeline.stage' && roles.includes(meta.stage)) {
      updateStage(pipeline, meta.stage, meta.run_id, meta.status ?? event.status,
        meta.engine ?? engine, meta.track, meta.verdict);
    }
    pipelines.set(id, pipeline);
    return;
  }

  const run = runs.get(runId) ?? {
    runId, pipelineId, engine, role, startedAt: time, status: 'unknown',
    title: meta.task_title || event.title || '', cwd: meta.cwd || '',
    ...(role === 'review' && { reviewScope: meta.reviewScope, track: meta.track }),
    model: meta.model || '', effort: meta.effort || '', eventCount: 0, progress: initialProgress()
  };
  if (visible(type)) run.eventCount++;
  run.updatedAt = time;
  if (type === 'dispatch.started') Object.assign(run, owner(meta), { status: 'running' });
  if (type === 'agent.message') run.lastMessage = clip(event.detail, 300);
  if (type === 'usage' && Number.isFinite(meta.cost_usd)) run.costUsd = meta.cost_usd;
  if (type === 'dispatch.finished') {
    run.status = event.status;
    run.exitCode = meta.exit_code;
    run.elapsedSeconds = meta.elapsed_seconds;
    if (run.status === 'completed' && meta.verdict) run.verdict = meta.verdict;
  }
  updateProgress(run, event, meta);
  runs.set(runId, run);
  const pipeline = pipelines.get(pipelineId);
  if (pipeline && roles.includes(role)) {
    pipeline.updatedAt = time;
    updateStage(pipeline, role, runId, run.status, engine, run.track, run.verdict);
  }
}

export function createStore(dir = dataDir(), analytics) {
  const path = join(dir, 'events.jsonl');
  const runs = new Map(), pipelines = new Map(), index = [];
  const localStarts = new Set();
  let managed;
  const log = createJsonlReader(path, indexEvent, () => {
    runs.clear();
    pipelines.clear();
    index.length = 0;
  });
  const { read: withLog, sync } = log;
  // Share the first streaming pass with the event index on upgrades.
  analytics ??= createAnalytics(dir, { scanEvents: visit => withLog(undefined, visit) });

  function append(event) {
    const record = { id: randomUUID(), _ts: new Date().toISOString(), ...event };
    mkdirSync(dir, { recursive: true });
    appendFileSync(path, JSON.stringify(record) + '\n', { mode: 0o600 });
    if (record.type === 'usage') {
      try { analytics.recordUsage(record); }
      catch (error) { console.error('写入用量历史失败', error.message); }
    }
    // Standalone writers may use the legacy format without runner metadata.
    if (!managed && !record.meta?.serverPid && /^(dispatch|pipeline)\.started$/.test(record.type)) {
      localStarts.add(record._run_id);
    }
    if (/^(dispatch|pipeline)\.finished$/.test(record.type)) localStarts.delete(record._run_id);
    return record;
  }

  function indexEvent(event, offset, length) {
    if (typeof event?._run_id !== 'string' || typeof event._ts !== 'string' ||
        typeof event.type !== 'string') return;
    // Normalize legacy events before both aggregation and filter indexing.
    event._role ??= event.meta?.role ?? (event.meta?.kind === 'review' ? 'review' : undefined);
    event._engine ??= event.meta?.engine ?? (event._role && engineFor(event._role));
    aggregate(runs, pipelines, event);
    if (!visible(event.type)) return;
    index.push({ id: event.id || 'line-' + offset, offset, length, engine: event._engine,
      role: event._role, runId: event._run_id, pipelineId: event._pipeline_id || event.meta?.pipeline_id });
  }

  function reconcile(fd) {
    const recovered = new Set();
    function recover(item, id, pipelineId, type) {
      if (item.status !== 'running' || managed?.(id) || (!managed && localStarts.has(id)) ||
          alive(item.serverPid)) return;
      // A crash can leave an unterminated record. Keep recovery on its own line.
      if (!recovered.size && fstatSync(fd).size > log.cursor) appendFileSync(path, '\n');
      const stage = Object.keys(item.stages ?? {})[0];
      const role = item.role || stage || (item.kind === 'review' ? 'review' : 'backend');
      append({
        _run_id: id, _pipeline_id: pipelineId, _role: role,
        _engine: item.engine || (role === 'review' && item.reviewRuns?.[0]?.engine) || engineFor(role),
        type, status: 'stopped', title: item.title, detail: '服务已重启，孤儿任务已回收',
        meta: { ...owner(item), pipeline_id: pipelineId, stopped: true, exit_code: -1,
          ...(item.reviewRuns && { kind: item.kind, reviewScope: item.reviewScope, verdict: null,
            reviewSummary: item.reviewRuns.map(run => recovered.has(run.runId) ? { ...run, status: 'stopped' } : run) }),
          // A PID alone cannot safely identify an orphan after PID reuse.
          childStillAlive: alive(item.childPid) }
      });
      recovered.add(id);
    }
    for (const run of runs.values()) recover(run, run.runId, run.pipelineId, 'dispatch.finished');
    for (const group of pipelines.values()) recover(group, group.pipelineId, group.pipelineId, 'pipeline.finished');
    return recovered;
  }
  const reconcileOrphans = () => withLog(reconcile);

  function attachRunner(isActive) {
    managed = isActive;
    reconcileOrphans();
  }

  function readEvent(fd, item) {
    const event = JSON.parse(readBytes(fd, item.offset, item.length).toString());
    event.id ||= item.id;
    event._role ??= item.role;
    event._engine ??= item.engine;
    return event;
  }

  function getEventDetail(eventId) {
    return withLog(fd => {
      const item = index.findLast(entry => entry.id === eventId);
      if (!item) throw new Error('未找到事件 ' + eventId);
      return readEvent(fd, item);
    });
  }

  function snapshot({ engine, role, runId, beforeEventId, limit = 400, includeEvents = true, runLimit = 80 } = {}) {
    for (const [name, value] of Object.entries({ limit, runLimit })) {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(name + ' 必须是非负整数');
    }
    return withLog(fd => {
      // An external server may have exited since our last poll.
      if (managed && reconcile(fd).size) sync(fd);
      const matches = item => (!engine || item.engine === engine) && (!role || item.role === role)
        && (!runId || item.runId === runId || item.pipelineId === runId);
      const all = [...runs.values()];
      const recent = items => items.reverse().sort(descending)
        .filter((item, i) => i < runLimit || item.status === 'running' || runId)
        .map(item => ({ ...item, canStop: item.status === 'running' && !!managed?.(item.runId ?? item.pipelineId) }));
      const selected = recent(all.filter(matches));
      const ids = new Set(selected.map(run => run.pipelineId));
      const groups = recent([...pipelines.values()].filter(p => matches(p) || ids.has(p.pipelineId)));
      const events = [];
      const end = beforeEventId ? index.findLastIndex(item => item.id === beforeEventId) : index.length;
      if (end < 0) throw new Error('未找到分页事件 ' + beforeEventId);
      let budget = eventBudget;
      for (let i = end - 1; includeEvents && i >= 0 && events.length < limit; i--) {
        const item = index[i];
        if (!matches(item)) continue;
        let event;
        try { event = readEvent(fd, item); }
        catch { continue; } // A different process may have truncated the file.
        if (item.length > 16384) {
          if (!['agent.message', 'dispatch.finished'].includes(event.type) && event.detail?.length > 4096) {
            event.meta = { ...event.meta, truncated: true, originalLength: event.detail.length };
            event.detail = clip(event.detail, 4096);
          } else if (event.type !== 'agent.message' && Object.hasOwn(event, 'raw')) {
            event.meta = { ...event.meta, detailDeferred: true };
          }
          delete event.raw;
        }
        const size = Buffer.byteLength(JSON.stringify(event)) + 1;
        // Keep an oversized record discoverable even if it needs a separate detail request.
        if (size > budget && size <= eventBudget) break;
        budget -= size;
        events.push(event);
        if (budget <= 0) break;
      }
      const stats = {
        activeRunCount: all.filter(r => r.status === 'running').length, totalRuns: all.length, totalEvents: index.length,
        codexRuns: all.filter(r => r.engine === 'codex').length,
        claudeRuns: all.filter(r => r.engine === 'claude').length,
        grokRuns: all.filter(r => r.engine === 'grok').length,
        geminiRuns: all.filter(r => r.engine === 'gemini').length
      };
      return { runs: structuredClone(selected), pipelines: structuredClone(groups),
        events: events.reverse(), stats, updatedAt: new Date().toISOString() };
    });
  }

  function clear() {
    reconcileOrphans();
    const state = snapshot({ includeEvents: false });
    if (state.stats.activeRunCount || state.pipelines.some(p => p.status === 'running')) {
      throw new Error('有运行中的任务或流水线，无法清空日志');
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, '', { mode: 0o600 });
    localStarts.clear();
    log.reset();
    return { cleared: true };
  }
  reconcileOrphans();
  return { analytics, append, snapshot, clear, getEventDetail, reconcileOrphans, attachRunner };
}
