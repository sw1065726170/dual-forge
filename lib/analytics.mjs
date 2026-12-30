import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './config.mjs';
import { createJsonlReader } from './jsonl.mjs';
import { claudePlan, windowOf } from './quota.mjs';

const engines = ['codex', 'claude', 'grok', 'gemini'];
const ranges = ['24h', '7d', '30d', 'all'];
const hour = 3600000, day = 24 * hour;
const iso = time => new Date(time).toISOString();
const perEngine = make => Object.fromEntries(engines.map(engine => [engine, make(engine)]));
const positive = n => Number.isFinite(n) && n > 0 ? n : 0;
const integer = n => Math.min(Number.MAX_SAFE_INTEGER, Math.floor(positive(n)));
const string = value => typeof value === 'string' ? value : '';
const line = row => JSON.stringify(row) + '\n';
const mode = 0o600;

export const usageStatsSchema = {
  type: 'object', additionalProperties: false, required: [],
  properties: {
    range: { type: 'string', enum: ranges, default: '24h' },
    engine: { type: 'string', enum: engines },
    tzOffsetMinutes: { type: 'integer', minimum: -840, maximum: 840,
      description: '与 Date.getTimezoneOffset() 同号，例如北京时间为 -480' }
  }
};

export function usageSummary({ buckets, ...stats }) {
  return JSON.stringify({ ...stats, buckets: buckets.map(({ key, totalTokens, costUsd, runCount }) =>
    ({ key, totalTokens, costUsd, runCount })) });
}

function eventEngine(event) {
  const role = event._role ?? event.meta?.role;
  return event._engine ?? event.meta?.engine ?? (role === 'backend' ? 'codex'
    : ['frontend', 'review'].includes(role) ? 'claude' : role);
}

export function normalizeUsage(event, model = '') {
  if (event?.type !== 'usage' || !event.id || !Number.isFinite(Date.parse(event._ts))) return null;
  const engine = eventEngine(event), meta = event.meta ?? {};
  if (!engines.includes(engine)) return null;
  let input = meta.input_tokens, output = meta.output_tokens;
  let read = meta.cache_read_tokens, write = meta.cache_write_tokens, reasoning;
  switch (engine) {
    case 'codex':
      read = meta.cached_input_tokens ?? read;
      write = meta.cache_write_input_tokens ?? write;
      reasoning = meta.reasoning_output_tokens ?? meta.reasoning_tokens;
      break;
    case 'claude':
      read = meta.cache_read_input_tokens ?? read;
      write = meta.cache_creation_input_tokens ?? write;
      reasoning = meta.output_tokens_details?.thinking_tokens ?? meta.thinking_tokens;
      break;
    case 'grok':
      input ??= meta.inputTokens;
      output ??= meta.outputTokens;
      read ??= meta.cacheReadTokens;
      write ??= meta.cacheWriteTokens;
      reasoning = meta.reasoning_tokens ?? meta.reasoningTokens;
      break;
    case 'gemini':
      reasoning = meta.thinking_tokens;
      break;
  }
  // Claude rate-limit notifications share the usage type but have no token counters.
  if ([input, output, read, write, reasoning].every(value => value == null)) return null;
  const rawInput = integer(input), outputTokens = integer(output), reasoningTokens = integer(reasoning);
  const cacheReadTokens = integer(read), cacheWriteTokens = integer(write);
  // inputTokens excludes cache hits. Only Gemini reports thinking outside output.
  const included = engine === 'codex' || (engine === 'gemini' && cacheReadTokens <= rawInput);
  const inputTokens = included ? Math.max(0, rawInput - cacheReadTokens) : rawInput;
  const extra = engine === 'codex' ? 0 : engine === 'gemini'
    ? reasoningTokens + (included ? 0 : cacheReadTokens) : cacheReadTokens + cacheWriteTokens;
  return {
    id: event.id, ts: event._ts, engine, role: string(event._role ?? meta.role),
    runId: string(event._run_id), model: string(meta.model ?? model),
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens,
    totalTokens: integer(rawInput + outputTokens + extra),
    costUsd: positive(meta.cost_usd ?? meta.costUsd), durationMs: integer(meta.duration_ms ?? meta.durationMs)
  };
}

function quotaPoint(engine, data, source, ts) {
  if (!engines.includes(engine) || data?.available === false || !Number.isFinite(Date.parse(ts))) return null;
  const five = windowOf(data?.fiveHour, 300), week = windowOf(data?.weekly, 10080);
  if (!five && !week) return null;
  return { ts, engine, plan: string(data.plan), fiveHourPercent: five?.usedPercent ?? null,
    fiveHourResetsAt: five?.resetsAt ?? null, weeklyPercent: week?.usedPercent ?? null,
    weeklyResetsAt: week?.resetsAt ?? null, source: string(source) };
}

function unchanged(last, row) {
  return last && last.fiveHourPercent === row.fiveHourPercent && last.weeklyPercent === row.weeklyPercent &&
    Math.abs(Date.parse(row.ts) - Date.parse(last.ts)) < 900000;
}

// Serialize the read/check/append sequence across desktop and stdio writers.
// Only writers wait. A dead process must not permanently block future writes.
function withWriter(dir, write) {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, '.analytics.lock'), start = performance.now();
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { writeFileSync(lock, String(process.pid), { flag: 'wx', mode }); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let pid, stale;
      try {
        pid = Number(readFileSync(lock, 'utf8'));
        // A crash between exclusive creation and writing the PID leaves an empty file.
        if (!pid) stale = Date.now() - statSync(lock).mtimeMs > 5000;
      }
      catch (cause) { if (cause.code === 'ENOENT') continue; throw cause; }
      if (pid > 0) {
        try { process.kill(pid, 0); }
        catch (cause) { stale = cause.code === 'ESRCH'; }
      }
      if (stale) { rmSync(lock, { force: true }); continue; }
      if (performance.now() - start > 30000) throw new Error('等待统计账本写入超时');
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  try { return write(); }
  finally { rmSync(lock, { force: true }); }
}

export function createAnalytics(dir = dataDir(), { now = Date.now, scanEvents } = {}) {
  const usagePath = join(dir, 'usage-history.jsonl'), quotaPath = join(dir, 'quota-history.jsonl');
  const events = join(dir, 'events.jsonl'), cache = join(dir, 'quota-cache.json');
  const usage = new Map(), quotas = [], latest = new Map();
  const valid = row => engines.includes(row?.engine) && Number.isFinite(Date.parse(row.ts));
  const usageLog = createJsonlReader(usagePath, row => {
    if (valid(row) && row.id && !usage.has(row.id)) usage.set(row.id, row);
  }, () => usage.clear());
  const quotaLog = createJsonlReader(quotaPath, row => {
    if (!valid(row) || ![row.fiveHourPercent, row.weeklyPercent].some(Number.isFinite)) return;
    quotas.push(row);
    latest.set(row.engine, row);
  }, () => { quotas.length = 0; latest.clear(); });

  function recordUsage(event) {
    const row = normalizeUsage(event);
    if (!row) return;
    withWriter(dir, () => {
      usageLog.read();
      if (!usage.has(row.id)) appendFileSync(usagePath, line(row), { mode });
    });
  }

  function recordQuota(engine, data, source = data?.source) {
    const row = quotaPoint(engine, data, source, data?.updatedAt ?? iso(now()));
    if (!row) return;
    withWriter(dir, () => {
      quotaLog.read();
      if (!unchanged(latest.get(engine), row)) appendFileSync(quotaPath, line(row), { mode });
    });
  }

  function initialize() {
    quotaLog.read();
    const seed = !quotas.length && existsSync(cache);
    const migrate = !existsSync(usagePath) && existsSync(events);
    const temp = usagePath + '.' + randomUUID() + '.tmp';
    const previous = new Map(latest);
    function sample(row) {
      if (!row || unchanged(previous.get(row.engine), row)) return;
      appendFileSync(quotaPath, line(row), { mode });
      previous.set(row.engine, row);
    }
    try {
      if (migrate) {
        // Publish even an empty ledger as the completion marker, only after a full pass.
        writeFileSync(temp, '', { mode, flag: 'wx' });
        const ids = new Set(), models = new Map();
        const known = new Set(quotas.filter(q => q.engine === 'claude').map(q => q.ts));
        const scan = scanEvents ?? (visit => createJsonlReader(events, visit).read());
        scan((event, offset) => {
          const run = event?._run_id;
          if (event?.type === 'dispatch.finished') models.delete(run);
          if (['dispatch.started', 'session.init'].includes(event?.type) && event.meta?.model) {
            models.set(run, event.meta.model);
          }
          if (event?.type !== 'usage') return;
          const row = normalizeUsage({ ...event, id: event.id || 'line-' + offset }, models.get(run));
          if (row && !ids.has(row.id)) {
            appendFileSync(temp, line(row));
            ids.add(row.id);
          }
          const info = event.meta?.rate_limit_info;
          if (!info || eventEngine(event) !== 'claude' || known.has(event._ts)) return;
          const windows = info.unifiedWindows;
          sample(quotaPoint('claude', { plan: claudePlan(info), fiveHour: windows?.five_hour,
            weekly: windows?.seven_day }, 'event', event._ts));
        });
      }
      if (seed) {
        let report;
        try { report = JSON.parse(readFileSync(cache, 'utf8')); } catch { /* Ignore invalid cache. */ }
        for (const engine of engines) {
          const data = report?.[engine];
          if (data?.available && data.engine === engine) sample(quotaPoint(engine, data, 'cache', data.updatedAt));
        }
      }
      if (migrate) renameSync(temp, usagePath);
    } finally {
      if (migrate) rmSync(temp, { force: true });
    }
  }

  const needsSeed = existsSync(cache) && !statSync(quotaPath, { throwIfNoEntry: false })?.size;
  if ((!existsSync(usagePath) && existsSync(events)) || needsSeed) withWriter(dir, initialize);

  function getStats({ range = '24h', engine, tzOffsetMinutes = new Date(now()).getTimezoneOffset(), currentQuota } = {}) {
    if (!ranges.includes(range)) throw new Error('无效的 range');
    if (engine !== undefined && !engines.includes(engine)) throw new Error('无效的 engine');
    if (!Number.isInteger(tzOffsetMinutes) || Math.abs(tzOffsetMinutes) > 840) throw new Error('无效的 tzOffsetMinutes');
    usageLog.read();
    quotaLog.read();
    return aggregate(usage, quotas, now(), range, engine, tzOffsetMinutes, currentQuota);
  }
  return { recordUsage, recordQuota, getStats };
}

function counters() {
  return { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 0, costUsd: 0, runCount: 0 };
}

function aggregate(usage, quotas, now, range, engine, tzOffsetMinutes, currentQuota) {
  const offset = tzOffsetMinutes * 60000;
  const floor = (time, unit) => Math.floor((time - offset) / unit) * unit + offset;
  let step = range === '24h' ? hour : day;
  const last = floor(now, step);
  let start = last;
  if (range === 'all') {
    for (const row of usage.values()) start = Math.min(start, Date.parse(row.ts));
    for (const row of quotas) start = Math.min(start, Date.parse(row.ts));
    start = floor(start, day);
    if (last - start >= 90 * day) {
      step = 7 * day;
      start -= (new Date(start - offset).getUTCDay() + 6) % 7 * day;
    }
  } else start -= (parseInt(range, 10) - 1) * step;
  const granularity = step === hour ? 'hour' : step === day ? 'day' : 'week';
  const totals = { ...counters(), durationMs: 0 };
  const byEngine = perEngine(name => ({
    ...counters(), durationMs: 0, currentQuota: currentQuota?.[name] ?? null,
    quotaSummary: { peakFiveHour: null, avgFiveHour: null, peakWeekly: null, avgWeekly: null,
      latestFiveHour: null, latestWeekly: null, sampleCount: 0 }
  }));
  const buckets = [];
  for (let time = start; time <= last; time += step) {
    const local = iso(time - offset);
    buckets.push({
      key: step === hour ? local.slice(0, 16).replace('T', ' ') : local.slice(0, 10),
      label: step === hour ? local.slice(11, 16) : local.slice(5, 10),
      startAt: iso(time), endAt: iso(time + step), totalTokens: 0, costUsd: 0, runCount: 0,
      engines: perEngine(() => ({ ...counters(), quotaFiveHourMax: null, quotaWeeklyMax: null,
        quotaFiveHourLast: null, quotaWeeklyLast: null, quotaSamples: 0 }))
    });
  }

  const runs = new Map();
  function add(target, row) {
    const ids = runs.get(target) ?? new Set();
    ids.add(row.runId || row.id);
    runs.set(target, ids);
    target.runCount = ids.size;
    target.totalTokens = integer(target.totalTokens + integer(row.totalTokens));
    target.costUsd = Math.min(Number.MAX_VALUE, target.costUsd + positive(row.costUsd));
    if (target.engines) return;
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
      target[key] = integer(target[key] + integer(row[key]));
    }
    if ('durationMs' in target) target.durationMs = integer(target.durationMs + integer(row.durationMs));
  }

  for (const row of usage.values()) {
    const time = Date.parse(row.ts);
    if (time < start || time > now) continue;
    const bucket = buckets[Math.floor((time - start) / step)];
    add(byEngine[row.engine], row);
    add(bucket.engines[row.engine], row);
    if (!engine || engine === row.engine) {
      add(totals, row);
      add(bucket, row);
    }
  }

  // Windows can be missing independently. The last non-null value is ordered by
  // sample time, even when a session fallback or another process appended it late.
  const samples = perEngine(() => ({ FiveHour: { count: 0, sum: 0 }, Weekly: { count: 0, sum: 0 } }));
  const lastTimes = new Map();
  for (const row of quotas) {
    const time = Date.parse(row.ts);
    if (time < start || time > now) continue;
    const summary = byEngine[row.engine].quotaSummary;
    const item = buckets[Math.floor((time - start) / step)].engines[row.engine];
    const times = lastTimes.get(item) ?? {};
    lastTimes.set(item, times);
    summary.sampleCount++;
    item.quotaSamples++;
    for (const [window, value] of [['FiveHour', row.fiveHourPercent], ['Weekly', row.weeklyPercent]]) {
      if (!Number.isFinite(value)) continue;
      const stat = samples[row.engine][window];
      stat.sum += value;
      summary['avg' + window] = stat.sum / ++stat.count;
      summary['peak' + window] = Math.max(summary['peak' + window] ?? 0, value);
      const max = 'quota' + window + 'Max';
      item[max] = Math.max(item[max] ?? 0, value);
      if (time >= (stat.time ?? -Infinity)) {
        stat.time = time;
        summary['latest' + window] = value;
      }
      if (time >= (times[window] ?? -Infinity)) {
        times[window] = time;
        item['quota' + window + 'Last'] = value;
      }
    }
  }
  return { range, granularity, tzOffsetMinutes, engine: engine ?? null, generatedAt: iso(now), totals, byEngine, buckets };
}
