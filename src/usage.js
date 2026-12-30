/* Token 用量与额度统计的数据部分：格式化、汇总、图表坐标与读取节流，不接触 DOM。
   数据来自 app_get_usage_stats（SPEC 3.4）。byEngine 与 buckets[].engines 始终含全部四端，
   因此切换引擎只在本地换算，不必重新请求；各层合计也由它们求和，不受返回时的 engine 筛选影响。 */

const { ceil, floor, log10, max, min, round } = Math;

export const RANGES = {
  '24h': { label: '近 24 小时', short: '近 24h' },
  '7d': { label: '近 7 天', short: '近 7 天' },
  '30d': { label: '近 30 天', short: '近 30 天' },
  all: { label: '全部', short: '全部时间' }
};
export const GRANULARITIES = { hour: '按小时', day: '按天', week: '按周' };
export const QUOTA_FIELDS = {
  fiveHour: { max: 'quotaFiveHourMax', last: 'quotaFiveHourLast', peak: 'peakFiveHour' },
  weekly: { max: 'quotaWeeklyMax', last: 'quotaWeeklyLast', peak: 'peakWeekly' }
};

/* ───────────── 格式化 ───────────── */

// 12.4M、856K。先按显示精度取整再决定单位，999,950 显示为 1M 而不是 1000K。
export function formatTokens(value) {
  let scaled = max(0, Number(value) || 0), unit = '';
  if (scaled < 1000) return String(round(scaled));
  for (unit of ['K', 'M', 'B', 'T']) {
    scaled /= 1000;
    scaled = scaled < 99.95 ? round(scaled * 10) / 10 : round(scaled);
    if (scaled < 1000) break;
  }
  return scaled + unit;
}
export const formatPercent = value => round(value * 10) / 10 + '%';

/* ───────────── 汇总 ───────────── */

const COUNTERS = ['totalTokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'costUsd', 'runCount', 'durationMs'];

// 所选引擎的合计。groups 为 byEngine 或某个时段的 engines。
export function sumEngines(groups, engines) {
  return Object.fromEntries(COUNTERS.map(key => [key, engines.reduce((sum, engine) => sum + (groups[engine]?.[key] || 0), 0)]));
}

/* 构成比例。各引擎的上报口径不同，这里拆成互不重叠的部分，相加等于 totalTokens：
   推理除 Gemini 外都已计入输出，Codex 的缓存写入已计入输入，Gemini 的总量不含缓存写入。 */
export const PARTS = { input: '输入', cacheRead: '缓存读', cacheWrite: '缓存写', output: '输出', reasoning: '推理' };
export function composition(engine, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens }) {
  const reasoning = engine === 'gemini' ? reasoningTokens : min(reasoningTokens, outputTokens);
  const cacheWrite = engine === 'gemini' ? 0 : engine === 'codex' ? min(cacheWriteTokens, inputTokens) : cacheWriteTokens;
  const values = {
    input: engine === 'codex' ? inputTokens - cacheWrite : inputTokens, cacheRead: cacheReadTokens, cacheWrite,
    output: engine === 'gemini' ? outputTokens : outputTokens - reasoning, reasoning
  };
  const total = Object.values(values).reduce((sum, value) => sum + value, 0);
  return Object.entries(values).filter(([, value]) => value > 0).map(([key, value]) => ({ key, value, share: value / total }));
}

export function usageSummary(stats, engine, names) {
  const engines = engine ? [engine] : Object.keys(names), { totalTokens } = sumEngines(stats.byEngine, engines);
  const active = engines.filter(name => stats.byEngine[name].totalTokens > 0).length;
  return [RANGES[stats.range].short, engine && names[engine], totalTokens ? '总 Token ' + formatTokens(totalTokens) : '暂无用量',
    !engine && active && active + ' 端'].filter(Boolean).join(' · ');
}

const sampled = (item, field) => Number.isFinite(item?.[field]);
export const hasTokens = (stats, engines) => engines.some(engine => stats.byEngine[engine].totalTokens > 0);
export const hasQuota = (stats, engines, key) => stats.buckets.some(bucket =>
  engines.some(engine => sampled(bucket.engines[engine], QUOTA_FIELDS[key].max)));

// 明细表只列有 Token 或额度采样的时段，最近的在前。
export function ledger(stats, engines) {
  return stats.buckets.filter(({ engines: cells }) => engines.some(engine => cells[engine].totalTokens > 0
    || Object.values(QUOTA_FIELDS).some(field => sampled(cells[engine], field.max)))).reverse();
}

/* ───────────── 图表坐标 ───────────── */

// Y 轴刻度取 1、2、2.5、5 的整十倍，最高刻度不低于最大值。
export function niceScale(highest, count = 4) {
  if (!(highest > 0)) return { max: 1, ticks: [0] };
  const rough = highest / count, unit = 10 ** floor(log10(rough));
  const step = max(1, [1, 2, 2.5, 5, 10].find(factor => factor * unit >= rough * (1 - 1e-9)) * unit);
  const steps = ceil(highest / step - 1e-9);
  return { max: steps * step, ticks: Array.from({ length: steps + 1 }, (_, i) => i * step) };
}

// 绘图区。每个时段占一格，center 是格子中线，at 由横坐标反查时段。
export function chartFrame({ width, height, count, left, right = 10, top = 10, bottom = 24 }) {
  const band = max(0, width - left - right) / max(1, count), floorY = height - bottom, tall = floorY - top;
  return {
    left, top, band, width, height, floor: floorY, right: width - right,
    center: i => left + band * (i + .5),
    y: share => floorY - tall * share,
    at: x => min(count - 1, max(0, floor((x - left) / band)))
  };
}

// 12px 坐标文字的宽度估算，略偏大，保证刻度不被裁切、标签不相碰。
export const labelSpan = texts => max(...texts.map(text => [...text].reduce((sum, char) => sum + (/\d/.test(char) ? 7 : /[.:-]/.test(char) ? 4.5 : 11.5), 0)));

/* 堆叠柱。返回每个时段自下而上的色块，相邻色块之间留 2px 空隙；
   极小的非零值至少画 1px，仍能看出这一端有用量。 */
export function stackBars(buckets, engines, frame, highest) {
  const width = min(24, max(1.5, frame.band * .64));
  return buckets.map((bucket, i) => {
    const x = frame.center(i) - width / 2, segments = [];
    let base = frame.floor;
    for (const engine of engines) {
      const value = bucket.engines[engine].totalTokens;
      if (!(value > 0)) continue;
      const tall = max(1, frame.floor - frame.y(value / highest)), gap = segments.length ? min(2, tall / 3) : 0;
      base -= tall;
      segments.push({ engine, value, x, y: base, width, height: tall - gap, top: false });
    }
    if (segments.length) segments.at(-1).top = true;
    return segments;
  });
}

// 顶端圆角、底边平直的柱形。
export function barPath({ x, y, width, height, top }) {
  const r = top ? min(4, width / 2, height) : 0, right = x + width, floorY = y + height;
  const at = (...values) => values.map(value => round(value * 100) / 100).join(' ');
  return 'M' + at(x, floorY) + 'V' + at(y + r) + (r ? 'Q' + at(x, y, x + r, y) : '') + 'H' + at(right - r)
    + (r ? 'Q' + at(right, y, right, y + r) : '') + 'V' + at(floorY) + 'Z';
}

// 折线按连续有采样的时段分段。没有采样的时段断开，不当作 0%；实际的 0% 照常参与。
export function lineRuns(values) {
  const runs = [];
  let open = null;
  for (const [i, value] of values.entries()) {
    if (!Number.isFinite(value)) { open = null; continue; }
    if (!open) runs.push(open = []);
    open.push({ i, value });
  }
  return runs;
}

// X 轴标签放不下时等距抽稀，从最近的时段往前数，保证最后一个时段有标签。
export function axisLabels(count, band, labelWidth) {
  const need = ceil(labelWidth / max(band, .01)), step = [1, 2, 3, 4, 6, 8, 12].find(item => item >= need) ?? need;
  return Array.from({ length: count }, (_, i) => i).filter(i => (count - 1 - i) % step === 0);
}

/* 浮层位置。绘图区足够宽时放在所选时段旁边，否则整体移到图表下方（下方放不下时在上方），都不遮住柱子与折线。 */
export function placeTip({ stage, tip, x, band, room, head }) {
  const reach = band / 2 + 12;
  if (stage.width >= tip.width * 2 + reach * 2) {
    const left = x + reach + tip.width <= stage.width ? x + reach : x - reach - tip.width;
    return { side: 'beside', left, top: 0 };
  }
  const left = min(max(0, x - tip.width / 2), max(0, stage.width - tip.width));
  return room < tip.height && head >= tip.height ? { side: 'above', left, top: -tip.height - 6 } : { side: 'below', left, top: stage.height + 6 };
}

/* ───────────── 读取 ───────────── */

export const FEED_GAP = 10000;       // 自动刷新的最小间隔
export const FEED_STALE = 300000;    // 展开时，数据超过这一时长即自动更新，近 24 小时的窗口随时间前移

const ENGINE_KEYS = ['codex', 'claude', 'grok', 'gemini'];
export const isUsageStats = data => !!RANGES[data?.range] && Array.isArray(data.buckets) && data.buckets.length > 0
  && ENGINE_KEYS.every(engine => data.byEngine?.[engine] && data.buckets.every(bucket => bucket.engines?.[engine]));

function reason(error) {
  const text = error?.message || String(error);
  return /未知工具|unknown tool|tool\b.*not found/i.test(text) ? 'MCP 服务还是旧版本，请重启 dual-forge 服务后重新打开面板' : text;
}

/* 用户操作（load）立即读取，自动触发（touch）在间隔内合并为一次。
   连续切换时间段时以最后一次为准，迟到的旧结果丢弃；失败时保留上次的数据。 */
export function createUsageFeed({ fetch, changed, now = Date.now, later = setTimeout, cancel = clearTimeout }) {
  const view = { range: '24h', engine: '', stats: null, error: '', loading: false };
  let turn = 0, startedAt = -Infinity, timer = null, stopped = false;

  function disarm() {
    if (timer !== null) cancel(timer);
    timer = null;
  }
  async function load() {
    if (stopped) return;
    disarm();
    const mine = ++turn;
    startedAt = now();
    view.loading = true;
    changed();
    let stats = null, error = '';
    try {
      stats = await fetch({ range: view.range, engine: view.engine });
      if (!isUsageStats(stats)) throw new Error('服务端返回的统计数据不完整');
    } catch (cause) {
      error = reason(cause);
    }
    if (mine !== turn || stopped) return;
    Object.assign(view, { loading: false, error }, error ? null : { stats });
    changed();
  }
  function touch() {
    if (stopped || timer !== null) return;
    const wait = startedAt + FEED_GAP - now();
    if (wait <= 0) return void load();
    timer = later(() => { timer = null; void load(); }, wait);
  }
  return {
    view, load, touch,
    pick(range) {
      view.range = range;
      return load();
    },
    stale: () => now() - startedAt >= FEED_STALE,
    stop() {
      stopped = true;
      disarm();
    }
  };
}

/* 判断一份任务快照里有没有新结束的任务。首份快照只建立基线，后来载入的历史任务不算。 */
const FINAL = new Set(['completed', 'failed', 'stopped']);
export function createRunWatch({ now = Date.now } = {}) {
  const known = new Map();
  let since = null;
  return runs => {
    const first = since === null;
    since ??= now();
    let finished = false;
    for (const { runId, status, startedAt } of runs) {
      const before = known.get(runId);
      if (FINAL.has(before)) continue;
      known.set(runId, status);
      if (!first && FINAL.has(status) && (before || Date.parse(startedAt) >= since)) finished = true;
    }
    return finished;
  };
}
