import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, root } from './fixture.mjs';
import { files, page } from '../protocol.mjs';

const { dir, env } = fixture();
const target = join(root, 'release/win-unpacked');
const exe = join(target, 'DualForge.exe');
const profile = join(dir, 'profile');
const launch = (...args) => spawn(exe, ['--user-data-dir=' + profile, ...args],
  { env, cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
const app = launch('--remote-debugging-port=0');
const closed = once(app, 'exit');
let log = '', ws, id = 0;
app.stderr.on('data', chunk => { log += chunk; });
const calls = new Map();
async function until(fn, reason, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const value = await fn();
    if (value) return value;
    await delay(120);
  } while (Date.now() < end);
  throw new Error(reason);
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => reject(new Error(method + ' timeout')), 15000);
    calls.set(key, message => {
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    ws.send(JSON.stringify({ id: key, method, params }));
  });
}
async function evaluate(expression) {
  const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || 'renderer error');
  return response.result.value;
}
const call = async (name, args = {}) => {
  const result = await evaluate('dualForgeDesktop.callTool("' + name + '",' + JSON.stringify(args) + ')');
  assert(!result.isError, name + ' ' + result.content[0].text);
  assert.equal(result.content[0].type, 'text');
  return result.structuredContent;
};
const events = () => readFileSync(join(env.PLUGIN_DATA, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
try {
  console.log('EXE', exe, 'Test profile', dir);
  const port = await until(() => {
    try { return readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split(/\s/)[0]; }
    catch { return /DevTools listening on ws:\/\/127.0.0.1:(\d+)/.exec(log)?.[1]; }
  }, 'No debug port');
  const pages = async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())
    .filter(target => target.type === 'page' && target.url === page);
  const active = await until(async () => (await pages())[0], 'Panel not opened');
  ws = new WebSocket(active.webSocketDebuggerUrl);
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    calls.get(message.id)?.(message);
    calls.delete(message.id);
    if (message.method === 'Runtime.exceptionThrown') console.error(message.params.exceptionDetails.exception);
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') console.error(message.params.entry.text);
  });
  await once(ws, 'open');
  await send('Runtime.enable');
  await send('Log.enable');
  const initial = await evaluate('({title:document.title, url:location.href, node:typeof require, bridge:Object.keys(dualForgeDesktop), theme:dualForgeDesktop.getHostContext().theme})');
  console.log(initial);
  assert.equal(initial.node, 'undefined');
  assert.equal(initial.title, 'AI 娘派遣所 · Dual Forge');
  assert(['light', 'dark'].includes(initial.theme));
  await evaluate('dualForgeDesktop.onThemeChange(()=>{})()');
  const snapshot = await call('app_get_state');
  for (const engine of ['codex', 'claude', 'gemini', 'grok']) {
    assert.equal(snapshot.catalog[engine].version, 'desktop-fixture 1.0');
  }
  const summary = await evaluate('({assets: Object.keys(window.__DUAL_FORGE_ASSETS__).length, chunks: window.__DUAL_FORGE_VIDEO_ASSETS__.length, notice:document.querySelector("#notice-text").textContent, images:document.images.length, videos:document.querySelectorAll("video").length})');
  console.log(summary);
  assert.equal(summary.assets, 21);
  assert.equal(summary.chunks, 0);
  await until(() => evaluate('document.querySelectorAll("video").length === 12 && [...document.querySelectorAll("video")].every(v=>v.readyState>=2 && !v.error)'), 'Missing decoded WebMs');
  const sources = await evaluate('[...new Set([...document.images,...document.querySelectorAll("video")].map(el=>el.currentSrc))]');
  assert.deepEqual(sources.sort(), files.map(f => 'dual-forge-asset://characters/' + f).sort());
  assert(await evaluate('[...document.images].every(i=>i.naturalWidth>0)'));
  const clip = files.find(f => f.endsWith('.webm'));
  const bytes = readFileSync(join(target, 'resources/characters', clip));
  const range = await evaluate('(async()=>{const r=await fetch("dual-forge-asset://characters/' + clip + '",{headers:{Range:"bytes=123-138"}});return [r.status,r.headers.get("content-range"),...new Uint8Array(await r.arrayBuffer())]})()');
  assert.deepEqual(range, [206, 'bytes 123-138/' + bytes.length, ...bytes.subarray(123, 139)]);
  const playing = await evaluate('[...document.querySelectorAll("video")].filter(v=>!v.paused).length');
  assert(playing > 0, 'idle clips not playing');
  console.log('21 distinct native URLs, 12 WebMs decoded, playing', playing, 'Range', range.slice(0, 2));
  async function checkClips() {
    const results = [];
    const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    for (const clip of document.querySelectorAll('video')) {
      const v = document.createElement('video');
      v.muted = true;
      v.crossOrigin = 'anonymous';
      await new Promise((ok, fail) => {
        v.onerror = () => fail(Error(v.error.message));
        v.onloadeddata = () => { v.currentTime = 0.45; };
        v.onseeked = ok;
        v.src = clip.currentSrc;
      });
      c.clearRect(0, 0, 100, 100);
      c.drawImage(v, 0, 0, 100, 100);
      const alpha = c.getImageData(0, 0, 100, 100).data.filter((_, i) => i % 4 === 3);
      results.push([v.currentTime, Math.min(...alpha), Math.max(...alpha)]);
      v.removeAttribute('src');
      v.load();
    }
    return results;
  }
  const seek = await evaluate('(' + checkClips + ')()');
  assert.deepEqual(seek, Array(12).fill([0.45, 0, 255]));
  console.log('12/12 seek 0.45 s, alpha 0–255');
  const quota = await call('app_refresh_quota');
  assert.equal(quota.codex.fiveHour.usedPercent, 12);
  assert(readFileSync(join(env.PLUGIN_DATA, 'quota-cache.json')).length);
  await evaluate('document.getElementById("refresh").click()');
  await delay(500);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(root, 'release/smoke.png'), Buffer.from(shot.data, 'base64'));

  const second = launch();
  await until(() => second.exitCode !== null, 'Second instance did not exit');
  assert.equal((await pages()).length, 1);
  assert.equal(app.exitCode, null);
  console.log('Single instance OK');
  const config = await call('app_update_config', { defaultCwd: dir });
  assert.equal(config.config.defaultCwd, dir);
  assert.equal(JSON.parse(readFileSync(join(env.PLUGIN_DATA, 'config.json'), 'utf8')).defaultCwd, dir);
  const { createConfig } = await import('../app-lib/config.mjs');
  const { createStore } = await import('../app-lib/store.mjs');
  createConfig(env.PLUGIN_DATA).update({ ui: { theme: 'ai-chibi' } });
  const external = createStore(env.PLUGIN_DATA).append({
    _run_id: 'external', _engine: 'codex', _role: 'backend', type: 'warning', detail: 'shared event'
  });
  const reloaded = await call('app_get_state');
  assert.equal(reloaded.config.ui.theme, 'ai-chibi');
  assert(reloaded.events.some(event => event.id === external.id));
  console.log('External configuration and log updates detected');
  const task = await call('app_dispatch_task', { role: 'backend', prompt: 'test' });
  const evt = await until(() => events().find(e => e._run_id === task.runId && e.type === 'agent.message'), 'Fixture task failed');
  assert.equal((await call('app_get_event_detail', { eventId: evt.id })).event.detail, 'fixture reply');
  assert((await call('app_stop_run', { runId: task.runId })).stopped);
  await until(async () => !(await call('app_get_state')).stats.activeRunCount, 'Task not stopped');
  assert((await call('app_clear_logs')).cleared);
  const pipeline = await call('app_dispatch_pipeline', { backendPrompt: 'test', autoReview: false });
  const running = await until(() => events().find(e => e._pipeline_id === pipeline.pipelineId && e.type === 'dispatch.started'), 'Pipeline failed');
  console.log('All eight IPC tools OK, closing during pipeline', pipeline.pipelineId);
  await send('Page.close');
  await until(() => app.exitCode !== null, 'App shutdown timeout');
  assert.equal((await closed)[0], 0);
  assert(events().some(e => e.type === 'dispatch.finished' && e.meta.stopped));
  assert(events().some(e => e.type === 'pipeline.finished'));
  assert.throws(() => process.kill(running.meta.childPid, 0), { code: 'ESRCH' });
  console.log('Graceful shutdown OK');
} catch (error) {
  console.error(log.slice(-2500));
  if (ws?.readyState === WebSocket.OPEN) {
    console.error(await evaluate('document.body.innerText.slice(0,400)').catch(() => ''));
    await send('Page.close').catch(() => {});
  }
  throw error;
} finally {
  ws?.close();
  if (app.exitCode === null) {
    await Promise.race([closed, delay(3500)]);
    if (app.exitCode === null) app.kill();
  }
}
