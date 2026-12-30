/* 角色动画状态机：只处理数据，不接触 DOM，四个引擎共用。
   idle      待机
   working   该引擎有任意任务在运行，循环播放
   celebrate 本会话内看着它从运行变为完成，播放一次后回到 idle
   优先级：手动预览 > 运行中 > 庆祝 > 待机。 */

export const CELEBRATE_MS = 4800;     // 与 app.css 中庆祝编排的总时长一致

const FINAL = new Set(['completed', 'failed', 'stopped']);

export function createCastMotion(engines, { now = Date.now, duration = CELEBRATE_MS } = {}) {
  const cast = Object.fromEntries(engines.map(engine =>
    [engine, { running: false, until: 0, preview: '', previewUntil: 0, take: 0 }]));
  const known = new Map();        // 任务 ID 到最近一次看到的状态
  const applause = new Map();     // 刚完成的任务到反馈结束时间
  let since = null;               // 首次收到快照的时间，此前完成的任务都算历史

  // 每收到一份任务快照调用一次。首份快照只建立基线，不触发庆祝。
  function observe(runs) {
    const at = now(), first = since === null;
    if (first) since = at;
    for (const { runId, engine, status, startedAt } of runs) {
      const before = known.get(runId);
      if (FINAL.has(before)) continue;     // 迟到的旧快照不会让已结束的任务再完成一次
      known.set(runId, status);
      if (first || status !== 'completed') continue;
      // 短任务可能在两次轮询之间开始并完成，此时以开始时间判断；后来才载入的历史任务早于 since。
      if (before ? before !== 'running' : !(Date.parse(startedAt) >= since)) continue;
      applause.set(runId, at + duration);
      const actor = cast[engine];
      if (actor) Object.assign(actor, { until: at + duration, preview: '', take: actor.take + 1 });
    }
    for (const [engine, actor] of Object.entries(cast)) {
      const running = runs.some(run => run.engine === engine && run.status === 'running');
      if (running && !actor.running) actor.preview = '';     // 真实任务接管预览
      if (running) actor.until = 0;
      actor.running = running;
    }
  }

  // take 每次开演加一，数值变化表示需要从头播放。
  function view(engine) {
    const actor = cast[engine], at = now();
    if (actor.preview === 'celebrate' && at >= actor.previewUntil) actor.preview = '';
    const anim = actor.preview || (actor.running ? 'working' : at < actor.until ? 'celebrate' : 'idle');
    return { anim, preview: actor.preview, running: actor.running, take: actor.take };
  }

  // 待机预览再次点击即退出，真实任务运行时无需预览；庆祝预览每次点击都重播。
  function preview(engine, kind) {
    const actor = cast[engine];
    if (kind === 'celebrate') Object.assign(actor, { preview: kind, previewUntil: now() + duration, take: actor.take + 1 });
    else actor.preview = kind && kind !== actor.preview && !actor.running ? kind : '';
  }

  const fresh = runId => now() < (applause.get(runId) ?? 0);

  // 距离下一次自动切换的毫秒数，没有时返回 null。
  function wait() {
    const at = now(), ends = [...applause.values()];
    for (const actor of Object.values(cast)) ends.push(actor.until, actor.preview === 'celebrate' ? actor.previewUntil : 0);
    const next = Math.min(...ends.filter(end => end > at));
    return Number.isFinite(next) ? next - at : null;
  }

  return { observe, view, preview, fresh, wait };
}
