import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createAnalytics } from '../lib/analytics.mjs';
import { createConfig } from '../lib/config.mjs';
import { MODES, createActors, createModeStore, playable } from '../src/actors.js';
import { CELEBRATE_MS, createCastMotion } from '../src/anim.js';
import {
  FEED_GAP, FEED_STALE, PARTS, QUOTA_FIELDS, RANGES, axisLabels, barPath, chartFrame, composition, createRunWatch, createUsageFeed, formatPercent, formatTokens,
  hasQuota, hasTokens, isUsageStats, labelSpan, ledger, lineRuns, niceScale, placeTip, stackBars, sumEngines, usageSummary
} from '../src/usage.js';
import { FADE_MS, ROUNDS, createVideo, createVideoFetcher, crossfade, isDirectUrl, isInline, liftAt, videoAssets, videoCue } from '../src/video-anim.js';
import { models, openPanel } from './panel.mjs';

const T0 = Date.parse('2026-12-24T12:00:00Z');
function setup() {
  const clock = { at: T0 };
  const motion = createCastMotion(['codex', 'claude', 'grok', 'gemini'], { now: () => clock.at });
  const run = (runId, status, { engine = 'claude', startedAt = clock.at } = {}) => ({ runId, engine, status, startedAt: new Date(startedAt).toISOString() });
  return { clock, motion, run, anim: (engine = 'claude') => motion.view(engine).anim };
}

test('首份快照中的历史任务不庆祝，运行中的任务直接进入 working', () => {
  const { motion, run, anim } = setup();
  motion.observe([run('a', 'completed', { startedAt: T0 - 9e5 }), run('b', 'running', { engine: 'grok' })]);
  assert.equal(anim(), 'idle');
  assert.equal(anim('grok'), 'working');
  assert.equal(motion.wait(), null);
  assert.equal(motion.fresh('a'), false);
});

test('运行转为完成时庆祝，到时回到 idle，重复快照不重播', () => {
  const { clock, motion, run, anim } = setup();
  motion.observe([run('a', 'running')]);
  assert.equal(anim(), 'working');
  clock.at += 6e4;
  motion.observe([run('a', 'completed', { startedAt: T0 })]);
  assert.equal(anim(), 'celebrate');
  assert.equal(anim('codex'), 'idle');
  assert.equal(motion.fresh('a'), true);
  assert.equal(motion.wait(), CELEBRATE_MS);
  const { take } = motion.view('claude');
  clock.at += 1500;
  motion.observe([run('a', 'completed', { startedAt: T0 })]);
  assert.equal(motion.view('claude').take, take);
  assert.equal(motion.wait(), CELEBRATE_MS - 1500);
  clock.at += CELEBRATE_MS - 1500;
  assert.equal(anim(), 'idle');
  assert.equal(motion.fresh('a'), false);
});

test('失败、停止与未知状态不庆祝', () => {
  for (const status of ['failed', 'stopped', 'unknown']) {
    const { motion, run, anim } = setup();
    motion.observe([run('a', 'running')]);
    motion.observe([run('a', status)]);
    assert.equal(anim(), 'idle', status);
  }
});

test('两次轮询之间开始并完成的短任务会庆祝，后来载入的历史任务不会', () => {
  const { clock, motion, run, anim } = setup();
  motion.observe([]);
  clock.at += 5000;
  motion.observe([run('old', 'completed', { startedAt: T0 - 1 })]);
  assert.equal(anim(), 'idle');
  motion.observe([run('old', 'completed', { startedAt: T0 - 1 }), run('quick', 'completed', { startedAt: T0 + 2000 })]);
  assert.equal(anim(), 'celebrate');
});

test('迟到的旧快照不会让同一任务再次庆祝', () => {
  const { clock, motion, run, anim } = setup();
  motion.observe([run('a', 'running')]);
  motion.observe([run('a', 'completed')]);
  clock.at += CELEBRATE_MS;
  motion.observe([run('a', 'running')]);
  motion.observe([run('a', 'completed')]);
  assert.equal(anim(), 'idle');
});

test('还有任务在运行时保持 working，庆祝期间的新任务立即接管', () => {
  const { clock, motion, run, anim } = setup();
  motion.observe([run('a', 'running'), run('b', 'running')]);
  motion.observe([run('a', 'completed'), run('b', 'running')]);
  assert.equal(anim(), 'working');
  assert.equal(motion.fresh('a'), true);
  motion.observe([run('a', 'completed'), run('b', 'completed')]);
  assert.equal(anim(), 'celebrate');
  clock.at += 1000;
  motion.observe([run('a', 'completed'), run('b', 'completed'), run('c', 'running')]);
  assert.equal(anim(), 'working');
  motion.observe([run('c', 'failed')]);
  assert.equal(anim(), 'idle');
});

test('连续完成时重置庆祝并延长到最后一次', () => {
  const { clock, motion, run, anim } = setup();
  motion.observe([run('a', 'running')]);
  motion.observe([run('a', 'completed')]);
  const { take } = motion.view('claude');
  clock.at += 3000;
  motion.observe([run('a', 'completed'), run('b', 'completed')]);
  assert.equal(motion.view('claude').take, take + 1);
  clock.at += CELEBRATE_MS - 1;
  assert.equal(anim(), 'celebrate');
});

test('预览：待机可开关，庆祝可重播并自动结束，真实任务接管', () => {
  const { clock, motion, run, anim } = setup();
  motion.observe([]);
  motion.preview('claude', 'working');
  assert.deepEqual([anim(), motion.view('claude').preview], ['working', 'working']);
  assert.equal(motion.wait(), null);
  motion.preview('claude', 'working');
  assert.equal(anim(), 'idle');

  motion.preview('claude', 'celebrate');
  const { take } = motion.view('claude');
  clock.at += 4000;
  motion.preview('claude', 'celebrate');
  assert.equal(motion.view('claude').take, take + 1);
  clock.at += 4000;
  assert.equal(anim(), 'celebrate');
  clock.at += 800;
  assert.deepEqual([anim(), motion.view('claude').preview], ['idle', '']);

  motion.preview('claude', 'working');
  motion.observe([run('a', 'running')]);
  assert.deepEqual([anim(), motion.view('claude').preview], ['working', '']);
  motion.preview('claude', 'working');
  assert.equal(motion.view('claude').preview, '');
  motion.preview('claude', 'celebrate');
  assert.equal(anim(), 'celebrate');
  motion.preview('claude', '');
  assert.equal(anim(), 'working');
});

/* ───────────── 立绘动画方案 ───────────── */

const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const source = name => readFileSync(new URL('../src/' + name, import.meta.url), 'utf8');
const ENGINES = ['codex', 'claude', 'grok', 'gemini'];
const manifests = Object.fromEntries(ENGINES.map(engine => [engine, json('../src/' + engine + '-video-manifest.json')])), videos = manifests.codex;
const filmAssets = manifest => Object.fromEntries(videoAssets(manifest).map(key => [key, 'data:video/webm;base64,AAAA']));
const directAssets = manifest => Object.fromEntries(videoAssets(manifest).map(key => [key, 'dual-forge-asset://characters/' + key + '.webm']));
const FRAME = 1 / 60;

test('方案只有全身动画与基础特效，默认全身动画，各引擎分别记忆，存储不可用时使用内存', () => {
  const data = new Map(), storage = () => ({ getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) });
  assert.deepEqual(MODES, ['sprite', 'fx']);
  const codex = createModeStore('codex', storage);
  assert.equal(codex.get(), 'sprite');
  assert.equal(data.size, 0, '没有选择过时不写入');
  codex.set('fx');
  assert.equal(createModeStore('codex', storage).get(), 'fx');
  assert.equal(createModeStore('claude', storage).get(), 'sprite');
  codex.set('live2d');
  assert.equal(codex.get(), 'fx');

  const denied = createModeStore('codex', () => { throw new Error('SecurityError'); });
  assert.equal(denied.get(), 'sprite');
  denied.set('fx');
  assert.equal(denied.get(), 'fx');
});

test('旧版保存的 live2d 与损坏的值自动迁移为全身动画', () => {
  for (const old of ['live2d', 'broken', '']) {
    const data = new Map([['dual-forge.claude-portrait-mode', old]]);
    const store = createModeStore('claude', () => ({ getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }));
    assert.equal(store.get(), 'sprite');
    assert.equal(data.get('dual-forge.claude-portrait-mode'), 'sprite');
  }
});

test('Live2D 与精灵表的代码、清单和素材已全部移除', () => {
  const src = new URL('../src/', import.meta.url);
  for (const file of ['live2d-rig.js', 'claude-live2d-manifest.json', 'sprite-anim.js', 'claude-sprite-manifest.json']) assert.equal(existsSync(new URL(file, src)), false, file);
  for (const file of ['app.js', 'actors.js', 'video-anim.js', 'app.css', 'panel.html']) assert.doesNotMatch(source(file), /live2d-|l2d|sprite-anim|sprite-manifest|spriteFrame|<canvas/i, file);
});

test('素材目录恰好是 9 张角色图与四人的 12 段视频，视频均为带 Alpha 的 VP9', () => {
  const dir = new URL('../assets/characters/', import.meta.url), names = readdirSync(dir);
  const images = [...['gpt', 'claude', 'grok', 'gemini'].flatMap(who => [who + '-chibi.webp', who + '-portrait.webp']), 'gpt-chibi-derp.webp'];
  const films = ENGINES.flatMap(engine => videoAssets(manifests[engine]).map(key => key + '.webm'));
  assert.equal(films.length, 12);
  assert.deepEqual(names.sort(), [...images, ...films].sort());
  for (const name of films) {
    const head = readFileSync(new URL(name, dir)).subarray(0, 4096);
    assert.equal(head.toString('hex', 0, 4), '1a45dfa3', name);
    assert.ok(head.includes('V_VP9'), name);
    assert.ok(head.includes(Buffer.from([0x53, 0xc0, 0x81, 0x01])), name + ' 缺少 AlphaMode');
  }
});

for (const engine of ENGINES) test(engine + ' 为全身素材：三段齐全，头顶到双脚都在画面内，清单与动作基准一致', () => {
  const { contentBounds: box, feetY, clips, ...rest } = manifests[engine];
  assert.deepEqual(rest, { engine, fullBody: true, width: 384, height: 576, fps: 60 });
  assert.deepEqual(Object.entries(clips).map(([name, { asset, frames, loop }]) => [name, asset, frames, loop]),
    [['idle', 80, true], ['working', 64, true], ['celebrate', 108, false]].map(([name, frames, loop]) => [name, engine + '-' + name + '-60fps', frames, loop]));
  // 四周留有空白说明素材本身没有裁切；脚底线统一为 544，动作允许越过它几个像素。
  const [left, top, right, bottom] = [box.x * 384, box.y * 576, (box.x + box.width) * 384, (box.y + box.height) * 576];
  assert.ok(left >= 8 && top >= 6 && right <= 376 && bottom <= 560, [left, top, right, bottom].join());
  assert.equal(Math.round(feetY * 576), 544);
  assert.ok(bottom >= 543 && bottom - top > 500, '人物应从头到脚');
  const { hop } = clips.celebrate;
  assert.deepEqual([hop[0], hop.at(-1)], [0, 0]);
  // 发布版直接对照四位角色的取景参数与庆祝动作基准，不依赖制作目录。
  const [bounds, lift] = {
    claude: [[0.036458, 0.027778, 0.927083, 0.918403], [0, 0, 0, 25, 34, 38, 36, 33, 31, 25, 9, 0, 0]],
    codex: [[0.041667, 0.024306, 0.903646, 0.921875], [0, 0, 0, 10, 28, 37, 42, 41, 37, 30, 19, 8, 0]],
    gemini: [[0.088542, 0.015625, 0.830729, 0.930556], [0, 0, 0, 7, 25, 36, 45, 46, 46, 39, 26, 9, 0]],
    grok: [[0.072917, 0.017361, 0.885417, 0.928819], [0, 0, 0, 0, 21, 34, 40, 38, 31, 19, 7, 0, 0]]
  }[engine];
  assert.deepEqual([box.x, box.y, box.width, box.height], bounds);
  assert.deepEqual(hop, lift);
  assert.equal(feetY, 0.944444);
});

test('三段素材齐全才能使用全身动画', () => {
  for (const engine of ENGINES) {
    const assets = filmAssets(manifests[engine]);
    assert.equal(playable(manifests[engine], assets), true);
    for (const key of Object.keys(assets)) {
      assert.equal(playable(manifests[engine], { ...assets, [key]: undefined }), false, key);
      assert.equal(playable(manifests[engine], { ...assets, [key]: 'data:image/webp;base64,AAAA' }), false, key);
      assert.equal(playable(manifests[engine], { ...assets, [key]: undefined }, [key]), true, '内联与分片读取可以混用');
    }
    const keys = Object.keys(assets);
    assert.equal(playable(manifests[engine], {}, keys), true);
    for (const key of keys) assert.equal(playable(manifests[engine], {}, keys.filter(other => other !== key)), false, key);
  }
});

test('打包后的面板不超过 10 MiB，不含内联视频，视频键名覆盖四份清单', () => {
  const html = readFileSync(new URL('../dist/app.html', import.meta.url));
  assert.ok(html.length <= 10 * 1024 * 1024, html.length + ' 字节');
  assert.equal(html.includes('data:video/webm;base64,'), false);
  const keys = JSON.parse(html.toString().match(/window\.__DUAL_FORGE_VIDEO_ASSETS__=(\[.*?\]);/)[1]);
  assert.deepEqual(keys, ENGINES.flatMap(engine => videoAssets(manifests[engine])).sort());
  for (const engine of ENGINES) assert.equal(playable(manifests[engine], {}, keys), true, engine);
});

/* ───────────── 分片读取 ───────────── */

const CHUNK = 384 * 1024;
const film = key => readFileSync(new URL('../assets/characters/' + key + '.webm', import.meta.url));
// 与 server.mjs 的 app_get_asset 返回相同的分片；tamper 可以改动某一片，模拟各种损坏。
function assetServer({ read = film, tamper = piece => piece } = {}) {
  const calls = [];
  return { calls, call: async (name, { key, offset }) => {
    assert.equal(name, 'app_get_asset');
    calls.push([key, offset]);
    await new Promise(next => setImmediate(next));
    const all = read(key), end = Math.min(offset + CHUNK, all.length);
    return tamper({ key, mimeType: 'video/webm', assetChunk: all.subarray(offset, end).toString('base64'), offset, nextOffset: end < all.length ? end : null, totalBytes: all.length });
  } };
}
const linked = async () => {};
const contents = async blob => Buffer.from(await blob.arrayBuffer());

for (const native of [true, false]) test('按 nextOffset 顺序读取分片，还原出与原文件一致的视频' + (native ? '（fromBase64）' : '（atob 回退）'), async t => {
  const kept = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
  t.after(() => { delete Uint8Array.fromBase64; if (kept) Object.defineProperty(Uint8Array, 'fromBase64', kept); });
  Object.defineProperty(Uint8Array, 'fromBase64', { configurable: true, value: native ? text => new Uint8Array(Buffer.from(text, 'base64')) : undefined });
  const key = 'claude-celebrate-60fps', { calls, call } = assetServer(), blob = await createVideoFetcher({ whenConnected: linked, call })(key);
  assert.equal(blob.type, 'video/webm');
  assert.ok((await contents(blob)).equals(film(key)));
  assert.deepEqual(calls, [0, 1, 2, 3].map(i => [key, i * CHUNK]));
});

test('分片长度恰好整除、只有一片时都能正常收尾', async () => {
  for (const size of [1, CHUNK, CHUNK * 2]) {
    const { calls, call } = assetServer({ read: () => Buffer.alloc(size, 7) });
    assert.equal((await createVideoFetcher({ whenConnected: linked, call })('any')).size, size);
    assert.equal(calls.length, Math.ceil(size / CHUNK));
  }
});

test('截断、错位、提前结束、中途换文件与空分片都会报错，不会拼出残缺的视频', async () => {
  const key = 'claude-idle-60fps', faults = {
    末片截断: piece => piece.nextOffset === null ? { ...piece, assetChunk: piece.assetChunk.slice(0, -400) } : piece,
    首片截断: piece => piece.offset ? piece : { ...piece, assetChunk: piece.assetChunk.slice(0, -400) },
    提前结束: piece => ({ ...piece, nextOffset: null }),
    位置错乱: piece => piece.offset ? { ...piece, offset: 0 } : piece,
    跳过一段: piece => piece.offset ? piece : { ...piece, nextOffset: CHUNK + 3 },
    总长变化: piece => piece.offset ? { ...piece, totalBytes: piece.totalBytes + 1 } : piece,
    空分片: piece => ({ ...piece, assetChunk: '', nextOffset: piece.offset })
  };
  for (const [name, tamper] of Object.entries(faults)) {
    const { calls, call } = assetServer({ tamper });
    await assert.rejects(createVideoFetcher({ whenConnected: linked, call })(key), /素材 claude-idle-60fps 不完整/, name);
    assert.ok(calls.length <= 2, name + ' 应立即停止');
  }
});

test('同一素材并发读取只请求一次并缓存，失败不缓存，下次可以重试', async () => {
  const { calls, call } = assetServer();
  let broken = true;
  const fetchAsset = createVideoFetcher({ whenConnected: linked, call: (...args) => broken ? Promise.reject(new Error('连接中断')) : call(...args) });
  const failed = await Promise.allSettled([fetchAsset('grok-working-60fps'), fetchAsset('grok-working-60fps')]);
  assert.deepEqual(failed.map(result => result.reason?.message), ['连接中断', '连接中断']);
  broken = false;
  const [a, b, other] = await Promise.all(['grok-working-60fps', 'grok-working-60fps', 'grok-idle-60fps'].map(fetchAsset));
  assert.equal(a, b);
  assert.notEqual(a, other);
  assert.equal(calls.length, 4);
  assert.equal(await fetchAsset('grok-working-60fps'), a);
  assert.equal(calls.length, 4, '再次使用时不重复读取');
});

test('读取前等待宿主连接，连接失败时不发请求，重新连接后可以继续', async () => {
  const { calls, call } = assetServer();
  let whenConnected, settle;
  const wait = () => { whenConnected = new Promise((done, fail) => { settle = { done, fail }; }); };
  const fetchAsset = createVideoFetcher({ whenConnected: () => whenConnected, call });
  wait();
  const first = fetchAsset('grok-working-60fps');
  await new Promise(next => setTimeout(next, 20));
  assert.equal(calls.length, 0, '连接之前不调用工具');
  settle.fail(new Error('宿主拒绝连接'));
  await assert.rejects(first, /宿主拒绝连接/);
  assert.equal(calls.length, 0);
  wait();
  const second = fetchAsset('grok-working-60fps');
  settle.done();
  assert.equal((await second).size, film('grok-working-60fps').length);
});

test('旧版服务没有 app_get_asset 时提示重启，其他错误原样抛出', async () => {
  const attempt = message => createVideoFetcher({ whenConnected: linked, call: async () => { throw new Error(message); } })('codex-idle-60fps');
  for (const message of ['未知工具 app_get_asset', 'MCP error -32602: Tool app_get_asset not found', 'Unknown tool: app_get_asset']) await assert.rejects(attempt(message), /没有 app_get_asset 工具，请重启 dual-forge 服务/);
  await assert.rejects(attempt('未知素材 codex-idle-60fps'), { message: '未知素材 codex-idle-60fps' });
});

test('接入真实的 server.mjs，12 段视频都能完整读回', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dual-forge-anim-')), client = new Client({ name: 'anim-test', version: '1.0.0' });
  t.after(async () => { await client.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))],
    env: { ...process.env, PLUGIN_DATA: dir, HOME: dir, USERPROFILE: dir } }));
  const fetchAsset = createVideoFetcher({ whenConnected: linked, call: async (name, args) => {
    const { isError, content, structuredContent } = await client.callTool({ name, arguments: args });
    if (isError) throw new Error(content[0].text);
    return structuredContent;
  } });
  await Promise.all(ENGINES.flatMap(engine => videoAssets(manifests[engine])).map(async key => assert.ok((await contents(await fetchAsset(key))).equals(film(key)), key)));
  await assert.rejects(fetchAsset('missing'), /未知素材 missing/);
});

/* ───────────── 透明视频演员 ───────────── */

test('庆祝节奏：两轮动作之间回到待机，在 4.8 秒内收尾，每轮都在播完前开始淡出', () => {
  for (const manifest of Object.values(manifests)) {
    const beats = [], length = manifest.clips.celebrate.frames / manifest.fps;
    for (let ms = 0; ms < CELEBRATE_MS; ms += 5) {
      const cue = videoCue('celebrate', ms, manifest);
      if (cue.clip === 'celebrate') assert.ok(cue.at < length - FADE_MS / 1000 + 1e-9);
      if (beats.at(-1)?.[0] === cue.clip) beats.at(-1)[1] += 5;
      else beats.push([cue.clip, 5]);
    }
    assert.deepEqual(beats.map(beat => beat[0]), ['celebrate', 'idle', 'celebrate', 'idle']);
    assert.ok(beats[0][1] >= 1600 && beats[1][1] >= 500 && beats[1][1] <= 1000 && beats[2][1] >= 1300 && beats[3][1] >= 500, beats.join(' '));
    // 第二轮从蓄力处接入，此时双脚还没有离地。
    assert.equal(liftAt(manifest.clips.celebrate.hop, ROUNDS[1].from), 0);
  }
  assert.equal(videoCue('celebrate', 2000, videos).next, ROUNDS[1].from);
  assert.deepEqual(videoCue('working', 9e5, videos), { clip: 'working', round: 0 });
});

test('交叉淡化：权重之和恒为 1，中途改变目标也连续', () => {
  let weights = crossfade({ idle: 0, working: 0, celebrate: 0 }, 'idle', 1);
  const step = FRAME * 1000 / FADE_MS, sum = () => Object.values(weights).reduce((a, b) => a + b, 0);
  assert.equal(sum(), 1);
  for (const [lead, frames] of [['working', 5], ['celebrate', 4], ['idle', 11]]) for (let i = 0; i < frames; i++) {
    const before = weights;
    weights = crossfade(weights, lead, step);
    assert.ok(Math.abs(sum() - 1) < 1e-9);
    for (const name of Object.keys(weights)) assert.ok(Math.abs(weights[name] - before[name]) <= step + 1e-9);
  }
  assert.deepEqual(weights, { idle: 1, working: 0, celebrate: 0 });
});

test('起跳高度按素材进度插值，落地为 0，最高点为 1', () => {
  for (const [engine, { clips: { celebrate: { hop } } }] of Object.entries(manifests)) {
    const peak = hop.indexOf(Math.max(...hop)) / 10;
    assert.deepEqual([liftAt(hop, 0), liftAt(hop, peak), liftAt(hop, 1.5)], [0, 1, 0], engine);
    assert.ok(liftAt(hop, .45) > liftAt(hop, .4) && liftAt(hop, .45) < liftAt(hop, .5), engine);
  }
  assert.equal(liftAt(undefined, .6), 0);
});

// 只实现引擎用到的部分：媒体时间由测试推进，跳转需要一帧才能完成。
class FakeVideo {
  constructor(name) { Object.assign(this, { name, style: {}, paused: true, ended: false, seeking: false, readyState: 4, loop: false, time: 0, plays: 0, removed: false }); }
  get currentTime() { return this.time; }
  set currentTime(value) { Object.assign(this, { time: value, seeking: true, ended: false }); }
  get opacity() { return Number(this.style.opacity ?? 0); }
  play() { this.plays++; this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
  removeAttribute() { this.removed = true; }
  tick(dt, length) {
    if (this.seeking) { this.seeking = false; return; }
    if (this.paused) return;
    this.time += dt;
    if (this.time < length) return;
    if (this.loop) this.time %= length;
    else Object.assign(this, { time: length, ended: true, paused: true });
  }
}
const element = () => ({ style: { setProperty(name, value) { this[name] = value; } }, dataset: {}, children: [], setAttribute() {}, append(...nodes) { this.children.push(...nodes); }, remove() { this.gone = true; } });
async function stageVideo(t, load = async () => '') {
  const kept = globalThis.document;
  globalThis.document = { createElement: element };
  t.after(() => { globalThis.document = kept; });
  const films = {}, host = element();
  const actor = await createVideo({ manifest: videos, assets: {}, host, load, screen: name => films[name] = new FakeVideo(name) });
  const seen = [];
  // 每帧断言：淡化中的画面已经解码、没有停在末帧、权重之和不超过 1。
  function run(seconds, { stall } = {}) {
    for (let at = 0; at < seconds; at += FRAME) {
      actor.render(FRAME);
      const visible = Object.values(films).filter(film => film.opacity > 0);
      for (const film of visible) assert.ok(!film.seeking && film.readyState >= 2, film.name + ' 尚未就绪就已显示');
      const top = visible.sort((a, b) => b.opacity - a.opacity)[0]?.name;
      if (top && seen.at(-1) !== top) seen.push(top);
      for (const film of Object.values(films)) film.tick(stall ?? FRAME, videos.clips[film.name].frames / videos.fps);
    }
  }
  return { actor, films, host, run, seen, active: () => Object.values(films).filter(film => !film.paused).map(film => film.name) };
}

test('视频演员：只有显示中的素材在播放，切换时淡化并把退场的素材倒回起点', async t => {
  const { actor, films, host, run, seen, active } = await stageVideo(t);
  assert.deepEqual([films.idle.loop, films.working.loop, films.celebrate.loop], [true, true, false]);
  assert.deepEqual([host.style['--tall'], host.style['--under'], host.style['--w']], [530, 32, 384]);
  actor.play('idle');
  actor.render(0);
  assert.equal(films.idle.opacity, 1, '登场即完整显示，与静态立绘交接时没有空舞台');
  assert.deepEqual(active(), [], '启动前不播放');
  actor.setRunning(true);
  run(.5);
  assert.equal(films.idle.opacity, 1);
  assert.deepEqual(active(), ['idle']);
  actor.play('working');
  run(.08);
  assert.ok(films.working.opacity > .3 && films.working.opacity < .8 && Math.abs(films.working.opacity + films.idle.opacity - 1) < .01);
  assert.deepEqual(active(), ['idle', 'working']);
  run(.3);
  assert.deepEqual([active(), films.idle.currentTime, films.idle.opacity], [['working'], 0, 0]);
  assert.deepEqual(seen, ['idle', 'working']);
});

test('视频演员：庆祝演两轮后停在待机，重播时先退回待机再从头开始', async t => {
  const { actor, films, run, seen } = await stageVideo(t);
  actor.play('working');
  actor.setRunning(true);
  run(.5);
  actor.play('celebrate');
  run(CELEBRATE_MS / 1000);
  assert.deepEqual(seen, ['working', 'celebrate', 'idle', 'celebrate', 'idle']);
  assert.deepEqual([films.idle.opacity, films.celebrate.paused, films.celebrate.currentTime], [1, true, 0]);
  actor.play('idle');
  run(.3);
  assert.equal(seen.length, 5, '回到待机时没有跳变');

  seen.length = 0;
  actor.play('celebrate');
  run(.9);
  actor.play('celebrate');
  run(.4);
  assert.ok(films.celebrate.currentTime < .3, '重播从头开始');
  assert.deepEqual(seen, ['idle', 'celebrate', 'idle', 'celebrate']);
});

test('视频演员：页面卡顿使素材进度领先时，庆祝仍以素材进度收尾，不会长时间停在末帧', async t => {
  const { actor, films, run } = await stageVideo(t);
  actor.play('celebrate');
  actor.setRunning(true);
  run(.1);
  run(.25, { stall: FRAME * 8 });
  run(.25);
  assert.deepEqual([films.celebrate.opacity, films.idle.opacity], [0, 1]);
});

test('视频演员：暂停时全部停止，恢复后从原位继续；素材损坏时整体报错；卸载后释放资源', async t => {
  const { actor, films, host, run, active } = await stageVideo(t);
  actor.play('working');
  actor.setRunning(true);
  run(.4);
  actor.setRunning(false);
  const at = films.working.currentTime;
  assert.deepEqual(active(), []);
  run(.2);
  assert.deepEqual([active(), films.working.currentTime], [[], at]);
  actor.setRunning(true);
  assert.deepEqual(active(), ['working']);
  actor.destroy();
  assert.ok(Object.values(films).every(film => film.paused && film.removed) && host.children[0].gone);
  assert.doesNotThrow(() => actor.render(FRAME));
  await assert.rejects(stageVideo(t, async () => { throw new Error('损坏'); }), /损坏/);
});

// 模拟浏览器环境。verdict 决定某个地址能否解码。
function browser(t, verdict = () => true) {
  const kept = Object.fromEntries(['document', 'FileReader', 'IntersectionObserver', 'requestAnimationFrame', 'cancelAnimationFrame'].map(key => [key, globalThis[key]]));
  t.after(() => Object.assign(globalThis, kept));
  const films = [], listeners = {}, queue = new Map(), tried = [], env = { films, listeners, queue, tried, look: null };
  let serial = 0;
  Object.assign(globalThis, {
    document: { hidden: false, addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: type => { delete listeners[type]; },
      createElement: tag => {
        if (tag !== 'video') return element();
        const film = new FakeVideo(String(films.length));
        film.load = () => {
          if (film.removed || !film.src) return;
          tried.push(film.src.slice(0, 5));
          const good = verdict(film.src);
          setTimeout(() => good ? film.onloadeddata?.() : film.onerror?.());
        };
        films.push(film);
        return film;
      } },
    FileReader: class {
      async readAsDataURL(blob) {
        this.result = 'data:' + blob.type + ';base64,' + (await contents(blob)).toString('base64');
        this.onload();
      }
    },
    IntersectionObserver: class { constructor(fn) { env.look = seen => fn([{ isIntersecting: seen }]); } observe() {} disconnect() {} },
    requestAnimationFrame: fn => { queue.set(++serial, fn); return serial; },
    cancelAnimationFrame: id => queue.delete(id)
  });
  return env;
}
const settle = async done => { for (let i = 0; i < 200 && !done(); i++) await new Promise(next => setTimeout(next)); assert.ok(done(), '等待超时'); };

for (const engine of ENGINES) test(engine + ' 舞台生命周期：备用方案、Q 版、离开视口、页面隐藏时停止，恢复后继续', async t => {
  const env = browser(t), { films, listeners, queue } = env, changes = [];
  const actors = createActors({ card: element(), lens: element(), assets: filmAssets(manifests[engine]), videos: manifests[engine], onChange: change => changes.push(change) });
  const playing = () => films.filter(film => !film.paused).length;
  assert.deepEqual(MODES.map(actors.available), [true, true]);
  actors.setMode('sprite');
  assert.equal(films.length, 0, '启用前不加载');
  actors.setEnabled(true);
  assert.equal(changes.at(-1), false, '加载中保留静态立绘');
  await settle(() => changes.at(-1));
  assert.deepEqual([films.length, playing(), queue.size], [3, 1, 1]);

  const hide = value => { document.hidden = value; listeners.visibilitychange(); };
  for (const [name, stop, resume] of [['离开视口', () => env.look(false), () => env.look(true)], ['页面隐藏', () => hide(true), () => hide(false)],
    ['备用方案', () => actors.setMode('fx'), () => actors.setMode('sprite')], ['Q 版', () => actors.setEnabled(false), () => actors.setEnabled(true)]]) {
    stop();
    assert.deepEqual([playing(), queue.size], [0, 0], name);
    resume();
    assert.deepEqual([playing(), queue.size], [1, 1], name + '恢复');
  }
  assert.equal(films.length, 3, '恢复时不重复加载');
  actors.destroy();
  assert.deepEqual([playing(), queue.size, listeners.visibilitychange], [0, 0, undefined]);
});

test('缺少素材或无法解码时改用静态立绘，不留下空舞台', async t => {
  browser(t, () => false);
  const warn = t.mock.method(console, 'warn', () => {}), changes = [];
  const stage = (assets, more) => createActors({ card: element(), lens: element(), assets, videos, onChange: change => changes.push(change), ...more });
  // 列出了键名却没有读取方式，同样视为缺少素材。
  for (const more of [{}, { videoKeys: videoAssets(videos) }]) {
    const bare = stage({}, more);
    bare.setMode('sprite');
    bare.setEnabled(true);
    assert.deepEqual([MODES.map(bare.available), changes.at(-1)], [[false, true], false]);
  }
  const broken = stage(filmAssets(videos));
  broken.setMode('sprite');
  broken.setEnabled(true);
  await settle(() => warn.mock.callCount());
  assert.deepEqual([broken.available('sprite'), changes.includes(true)], [false, false]);
  broken.setMode('fx');
  broken.setMode('sprite');
  await new Promise(next => setTimeout(next, 20));
  assert.equal(warn.mock.callCount(), 1, '无法解码的素材不再重试');
});

test('分片读取的素材正常登场，切换方案与皮肤不重复读取；内联素材优先', async t => {
  const { films } = browser(t), { calls, call } = assetServer(), changes = [];
  const [first, ...rest] = videoAssets(videos), assets = { [first]: 'data:video/webm;base64,AAAA' };
  const actors = createActors({ card: element(), lens: element(), assets, videos, videoKeys: [first, ...rest], onChange: change => changes.push(change),
    fetchAsset: createVideoFetcher({ whenConnected: linked, call }) });
  assert.equal(actors.available('sprite'), true);
  actors.setMode('sprite');
  assert.equal(calls.length, 0, '启用前不读取');
  actors.setEnabled(true);
  await settle(() => changes.at(-1));
  assert.deepEqual([...new Set(calls.map(([key]) => key))], rest);
  const count = calls.length;
  for (const toggle of [() => actors.setMode('fx'), () => actors.setMode('sprite'), () => actors.setEnabled(false), () => actors.setEnabled(true)]) toggle();
  assert.deepEqual([changes.at(-1), films.length, calls.length], [true, 3, count]);
  actors.destroy();
});

test('分片读取失败时保留静态立绘，重新选用、换回皮肤或重新连接后再试', async t => {
  browser(t);
  const warn = t.mock.method(console, 'warn', () => {}), changes = [], { call } = assetServer();
  let working = false;
  const start = () => {
    const actors = createActors({ card: element(), lens: element(), assets: {}, videos, videoKeys: videoAssets(videos), onChange: change => changes.push(change),
      fetchAsset: createVideoFetcher({ whenConnected: linked, call: (...args) => working ? call(...args) : Promise.reject(new Error('未知工具 app_get_asset')) }) });
    actors.setMode('sprite');
    actors.setEnabled(true);
    return actors;
  };
  for (const again of [actors => { actors.setMode('fx'); actors.setMode('sprite'); }, actors => { actors.setEnabled(false); actors.setEnabled(true); }, actors => actors.retry()]) {
    working = false;
    const before = warn.mock.callCount(), actors = start();
    await settle(() => warn.mock.callCount() > before);
    assert.match(warn.mock.calls.at(-1).arguments[0], /^角色动画加载失败，已改用静态立绘 codex：.*请重启 dual-forge 服务/);
    assert.deepEqual([changes.at(-1), actors.available('sprite')], [false, true]);
    actors.play('working', 0);
    assert.equal(warn.mock.callCount(), before + 1, '状态刷新不会反复重试');
    working = true;
    again(actors);
    await settle(() => changes.at(-1));
    actors.destroy();
  }
});

test('面板在读取途中关闭时不再登场，也不报错', async t => {
  const { films } = browser(t), warn = t.mock.method(console, 'warn', () => {}), changes = [];
  let fail;
  const actors = createActors({ card: element(), lens: element(), assets: {}, videos, videoKeys: videoAssets(videos), onChange: change => changes.push(change),
    fetchAsset: () => new Promise((done, no) => { fail = no; }) });
  actors.setMode('sprite');
  actors.setEnabled(true);
  actors.destroy();
  fail(new Error('面板已关闭'));
  await new Promise(next => setTimeout(next, 20));
  assert.deepEqual([warn.mock.callCount(), changes.includes(true), films.every(video => video.removed)], [0, false, true]);
});

test('宿主不放行 blob: 时，四人同时加载只试探一次，其余直接使用 data: 地址', async t => {
  const { tried } = browser(t, src => !src.startsWith('blob:')), fresh = await import('../src/video-anim.js?probe');
  await Promise.all(ENGINES.map(engine => fresh.createVideo({ manifest: manifests[engine], assets: filmAssets(manifests[engine]), host: element() })));
  assert.deepEqual([tried.filter(kind => kind === 'blob:').length, tried.filter(kind => kind === 'data:').length], [1, 12]);
});

test('宿主不放行 blob: 时，分片读取的视频编码为 data: 地址，内容不变', async t => {
  const sources = [], { tried } = browser(t, src => { sources.push(src); return !src.startsWith('blob:'); }), fresh = await import('../src/video-anim.js?probe-remote');
  const resolveAsset = fresh.createVideoFetcher({ whenConnected: linked, call: assetServer().call });
  await fresh.createVideo({ manifest: videos, resolveAsset, host: element() });
  assert.deepEqual(tried, ['blob:', 'data:', 'data:', 'data:']);
  assert.deepEqual(sources.slice(1), videoAssets(videos).map(key => 'data:video/webm;base64,' + film(key).toString('base64')));
});

/* ───────────── 独立桌面版 ───────────── */

test('只有 dual-forge-asset:// 开头的地址算桌面版直链', () => {
  assert.equal(isDirectUrl('dual-forge-asset://characters/claude-idle-60fps.webm'), true);
  for (const source of ['data:video/webm;base64,AAAA', 'blob:null/1', 'https://example.com/dual-forge-asset://a.webm', 'dual-forge-asset:a.webm', ' dual-forge-asset://a.webm', '', null, undefined, new Blob([])]) {
    assert.equal(isDirectUrl(source), false, String(source));
  }
  assert.equal(isInline('dual-forge-asset://characters/claude-idle-60fps.webm'), false);
});

test('直链素材齐全即可使用全身动画，也可以与内联、分片读取混用', () => {
  for (const engine of ENGINES) {
    const manifest = manifests[engine], assets = directAssets(manifest), [first, second] = Object.keys(assets);
    assert.equal(playable(manifest, assets, []), true, engine);
    assert.equal(playable(manifest, { ...assets, [first]: undefined }, []), false, engine);
    assert.equal(playable(manifest, { ...assets, [first]: 'https://example.com/a.webm' }, []), false, engine);
    assert.equal(playable(manifest, { ...assets, [first]: undefined, [second]: 'data:video/webm;base64,AAAA' }, [first]), true, engine);
  }
});

test('直链视频直接交给浏览器播放，不读取分片，不试探 blob:，也没有需要释放的地址', async t => {
  const sources = [], { films } = browser(t, src => { sources.push(src); return true; }), changes = [], assets = directAssets(videos);
  const create = t.mock.method(URL, 'createObjectURL'), revoke = t.mock.method(URL, 'revokeObjectURL'), fetchAsset = t.mock.fn(async () => { throw new Error('不应读取分片'); });
  const actors = createActors({ card: element(), lens: element(), assets, videos, videoKeys: [], fetchAsset, onChange: change => changes.push(change) });
  assert.deepEqual(MODES.map(actors.available), [true, true]);
  actors.setMode('sprite');
  actors.setEnabled(true);
  await settle(() => changes.at(-1));
  assert.deepEqual(sources, Object.values(assets));
  actors.destroy();
  assert.ok(films.length === 3 && films.every(film => film.removed));
  assert.deepEqual([fetchAsset, create, revoke].map(fn => fn.mock.callCount()), [0, 0, 0]);
});

test('直链不占用 blob: 的试探，之后的分片素材仍会先试 blob:', async t => {
  const { tried } = browser(t), fresh = await import('../src/video-anim.js?probe-direct');
  await fresh.createVideo({ manifest: videos, assets: directAssets(videos), host: element() });
  await fresh.createVideo({ manifest: videos, resolveAsset: async () => new Blob(['film']), host: element() });
  assert.deepEqual(tried, [...Array(3).fill('dual-'), ...Array(3).fill('blob:')]);
});

test('直链视频损坏时保留静态立绘', async t => {
  browser(t, () => false);
  const warn = t.mock.method(console, 'warn', () => {}), changes = [];
  const actors = createActors({ card: element(), lens: element(), assets: directAssets(videos), videos, onChange: change => changes.push(change) });
  actors.setMode('sprite');
  actors.setEnabled(true);
  await settle(() => warn.mock.callCount());
  assert.deepEqual([actors.available('sprite'), changes.includes(true)], [false, false]);
});

// 取出 app.js 中宿主连接的真实代码，在模拟的页面里执行。
function hostLink({ desktop, framed = false, snapshot = async () => {} }) {
  const code = source('app.js'), log = [], pick = pattern => code.match(pattern)?.[0] ?? assert.fail('app.js 中找不到 ' + pattern);
  const parts = [/^const desktop = .*;$/m, /^const hosted = .*;$/m, ...['parseResult', 'callTool', 'applyHost', 'connect'].map(name => new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?\\n\\}', 'm'))].map(pick);
  const window = { dualForgeDesktop: desktop }, root = {}, note = name => () => { log.push(name); };
  window.parent = framed ? {} : window;
  const app = {
    connect: async () => { log.push('app.connect'); }, getHostContext: () => ({ safeAreaInsets: { top: 7 } }),
    callServerTool: async request => { log.push(request); return { structuredContent: { from: 'mcp' } }; }
  };
  const link = new Function('window', 'app', 'document', 'portraits', 'linked', 'unlinked', 'awaitLink', 'refresh', 'renderNotice', 'usageFeed', 'console',
    "let connected = false, loadError = '上次的错误';\n" + parts.join('\n') + '\nreturn { hosted, callTool, connect, status: () => ({ connected, loadError }) };'
  )(window, app, { documentElement: { style: { setProperty: (name, value) => { root[name] = value; } } } },
    { claude: { actors: { retry: note('retry') } }, codex: { actors: { retry: note('retry') } } },
    note('linked'), note('unlinked'), note('awaitLink'), async () => { log.push('refresh'); await snapshot(); }, note('renderNotice'), { load: note('usage') }, { error() {} });
  return { ...link, log, root };
}

test('桌面版经 dualForgeDesktop 连接与调用工具，不连接 MCP 宿主', async () => {
  const calls = [], themes = [];
  const link = hostLink({ desktop: {
    async callTool(name, args) {
      calls.push([name, args]);
      if (name === 'broken') return { isError: true, content: [{ type: 'text', text: '工具出错' }] };
      return name === 'text' ? { content: [{ type: 'text', text: '{"from":"text"}' }] } : { structuredContent: { from: 'desktop' } };
    },
    getHostContext: () => ({ theme: 'light' }), onThemeChange(cb) { themes.push(cb); return () => {}; }
  } });
  assert.equal(link.hosted, true, '不在 iframe 中也视为已有宿主');
  await assert.rejects(link.callTool('app_get_state'), /尚未连接/);
  await link.connect();
  assert.deepEqual(link.log, ['linked', 'retry', 'retry', 'usage', 'refresh']);
  assert.deepEqual(link.status(), { connected: true, loadError: '' });
  assert.equal(themes.length, 1);
  assert.doesNotThrow(() => themes[0]({ theme: 'dark' }));
  assert.deepEqual(await link.callTool('app_get_state', { limit: 5 }), { from: 'desktop' });
  assert.deepEqual(await link.callTool('text'), { from: 'text' });
  await assert.rejects(link.callTool('broken'), { message: '工具出错' });
  assert.deepEqual(calls, [['app_get_state', { limit: 5 }], ['text', {}], ['broken', {}]]);
});

test('桌面版没有提供主题接口时照常连接，刷新失败时给出提示', async () => {
  const bare = hostLink({ desktop: { callTool: async () => ({}) } });
  await bare.connect();
  assert.deepEqual(bare.status(), { connected: true, loadError: '' });
  const failed = hostLink({ desktop: { callTool: async () => ({}), getHostContext: () => ({ theme: 'dark' }) }, snapshot: async () => { throw new Error('读取失败'); } });
  await failed.connect();
  assert.deepEqual([failed.status(), failed.log.at(-1)], [{ connected: true, loadError: '读取失败' }, 'renderNotice']);
});

test('没有 dualForgeDesktop 时行为不变：在 iframe 中经 MCP 宿主通信，单独打开时不连接', async () => {
  const plugin = hostLink({ framed: true });
  await plugin.connect();
  assert.deepEqual(plugin.log, ['app.connect', 'linked', 'retry', 'retry', 'usage', 'refresh']);
  assert.equal(plugin.root['--safe-top'], '7px');
  assert.deepEqual(await plugin.callTool('app_get_state', { limit: 1 }), { from: 'mcp' });
  assert.deepEqual(plugin.log.at(-1), { name: 'app_get_state', arguments: { limit: 1 } });
  const alone = hostLink({});
  assert.equal(alone.hosted, false);
  await alone.connect();
  assert.deepEqual([alone.log, alone.status().connected], [['unlinked'], false]);
});

test('9 张原版 PNG 都登记了取景框，换算后的宽高比与 WebP 一致', () => {
  const css = source('app.css'), dir = new URL('../assets/characters/', import.meta.url);
  // 原始画布尺寸只用于验证取景框，无需保留原图。
  const sizes = {
    'claude-chibi': [1199, 1312],
    'claude-portrait': [1024, 1536],
    'gemini-chibi': [1254, 1254],
    'gemini-portrait': [1027, 1531],
    'gpt-chibi-derp': [1181, 1331],
    'gpt-chibi': [1198, 1313],
    'gpt-portrait': [1054, 1492],
    'grok-chibi': [1254, 1254],
    'grok-portrait': [1024, 1536]
  };
  const keys = readdirSync(dir).filter(name => name.endsWith('.webp')).map(name => name.slice(0, -5));
  assert.equal(keys.length, 9);
  // 每处图片的高度都要除以 --vh，否则 PNG 会偏大或偏小。
  const heights = [...css.matchAll(/^.*(?:\bimg|img, \.gleam\)) \{[^}]*?\bheight: ([^;}]+)/gm)].map(match => match[1].trim());
  assert.ok(heights.length >= 9, heights.join(' | '));
  for (const height of heights) assert.match(height, /\/ var\(--vh\)\)$/);
  assert.doesNotMatch(css, /object-view-box:/, '会使缩小后的图片出现锯齿');
  for (const key of keys) {
    const rule = css.match(new RegExp('^\\[data-raw\\]\\[data-art="' + key + '"\\] \\{ --vx: (\\S+); --vy: (\\S+); --vw: (\\S+); --vh: (\\S+); ', 'm'));
    assert.ok(rule, key + ' 缺少取景框');
    const [x, y, w, h] = rule.slice(1).map(Number);
    assert.ok(x > -.1 && y > -.1 && x + w > .8 && y + h > .75, key);
    const [width, height] = sizes[key], webp = readFileSync(new URL(key + '.webp', dir));
    assert.equal(webp.toString('latin1', 12, 16), 'VP8X', key);
    const ratio = width * w / (height * h), wanted = (webp.readUIntLE(24, 3) + 1) / (webp.readUIntLE(27, 3) + 1);
    assert.ok(Math.abs(ratio / wanted - 1) < .003, key + ' ' + ratio + ' ≠ ' + wanted);
  }
});

/* ───────────── 四人的舞台 ───────────── */

const literal = (name, code) => new Function('return (' + code.match(new RegExp('^const ' + name + ' = (\\{[\\s\\S]*?\\n?\\s?\\});', 'm'))[1] + ')')();

test('四个引擎都登记了全身视频、庆祝台词与两套舞台配方，用到的图形齐全', () => {
  const app = source('app.js'), panel = source('panel.html'), css = source('app.css');
  const stage = literal('STAGE', app), cast = literal('CAST', app), shapes = literal('SHAPES', app);
  assert.deepEqual([Object.keys(cast), Object.keys(stage)], [ENGINES, ENGINES]);
  for (const engine of ENGINES) {
    assert.ok(app.includes("import " + engine + "Videos from './" + engine + "-video-manifest.json'"), engine);
    assert.ok(new RegExp('const ACTORS = .*\\b' + engine + ': \\{ videos: ' + engine + 'Videos \\}').test(app), engine);
    for (const line of ['busy', 'done', 'idle', 'offline']) assert.ok(cast[engine].lines[line], engine + ' ' + line);
    assert.deepEqual(Object.keys(stage[engine]), ['chibi', 'portrait']);
    for (const [look, { sigil, props, drift, burst, rain, waves }] of Object.entries(stage[engine])) {
      assert.deepEqual([sigil.length, waves.length], [2, 3], engine + ' ' + look);
      const kinds = new Set([...props.map(prop => [prop].flat()[0]), ...Object.keys({ ...drift, ...burst, ...rain })]);
      for (const kind of kinds) if (!shapes[kind]) assert.ok(css.includes('[data-kind="' + kind + '"]'), kind + ' 既没有图形也没有样式');
      for (const id of [...sigil, ...[...kinds].filter(kind => shapes[kind]).map(kind => shapes[kind](engine))]) assert.ok(panel.includes('<symbol id="' + id + '"'), id);
    }
    // Claude 使用样式中的缺省配色，其余三人各有一套。
    if (engine !== 'claude') for (const skin of ['', '\\[data-skin="ai-chibi"\\] ']) assert.ok(new RegExp('^' + skin + ':is\\(\\.quota-card, \\.run\\)\\[data-engine="' + engine + '"\\] \\{ --lit-a: .*--lit-b: .*--lit-c: .*--lit-d: ', 'm').test(css), engine + ' 配色');
  }
  const drawn = [...panel.matchAll(/<symbol id="(fx-[a-z-]+)"/g)].map(match => match[1]);
  assert.deepEqual(drawn.filter(id => !app.includes("'" + id + "'") && !ENGINES.some(engine => Object.values(shapes).some(shape => shape(engine) === id))), [], '没有闲置的图形');
});

test('角色专属的关键帧都有定义，也都在使用', () => {
  const css = source('app.css'), names = text => [...new Set(text.match(new RegExp('\\b(?:' + ENGINES.join('|') + ')-[a-z]+', 'g')))].sort();
  const defined = [...css.matchAll(/@keyframes ([a-z-]+)/g)].map(match => match[1]);
  assert.equal(new Set(defined).size, defined.length, '没有重名');
  assert.deepEqual(names(defined.join(' ')), names([...css.matchAll(/animation(?:-name)?:([^;}]+)/g)].map(match => match[1]).join(' ')));
});

/* ───────────── Token 用量与额度统计 ───────────── */

const NAMES = { codex: 'Codex', claude: 'Claude', grok: 'Grok', gemini: 'Gemini' };
const HOUR = 3600000, NOW = Date.parse('2026-12-27T06:30:00Z');
const ago = hours => new Date(NOW - hours * HOUR).toISOString();
// 用真实的后端聚合生成统计，前端换算与服务端口径不一致时测试会失败。
function statsOf(t, { usage = [], quotas = [] } = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dual-forge-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const analytics = createAnalytics(dir, { now: () => NOW });
  for (const [i, { engine, hours, ...meta }] of usage.entries()) analytics.recordUsage({ id: 'u' + i, _ts: ago(hours), _engine: engine, _run_id: 'run-' + i, type: 'usage', meta });
  for (const { engine, hours, five, week } of quotas) analytics.recordQuota(engine, { available: true, updatedAt: ago(hours),
    fiveHour: five === undefined ? null : { usedPercent: five }, weekly: week === undefined ? null : { usedPercent: week } }, 'live');
  return analytics.getStats({ tzOffsetMinutes: -480, ...options });
}
const USAGE = [
  { engine: 'codex', hours: 1, input_tokens: 1000, cached_input_tokens: 700, cache_write_input_tokens: 100, output_tokens: 300, reasoning_output_tokens: 120 },
  { engine: 'claude', hours: 1, input_tokens: 50, cache_read_input_tokens: 9000, cache_creation_input_tokens: 600, output_tokens: 400, thinking_tokens: 150, cost_usd: 1.25, duration_ms: 4000 },
  { engine: 'claude', hours: 5, input_tokens: 10, output_tokens: 20 },
  { engine: 'grok', hours: 5, input_tokens: 200, cache_read_tokens: 800, cache_write_tokens: 40, output_tokens: 90, reasoning_tokens: 30 },
  { engine: 'gemini', hours: 9, input_tokens: 500, cache_read_tokens: 300, output_tokens: 80, thinking_tokens: 60 }
];

test('Token 紧凑格式：按显示精度进位，不出现 1000K，小数只在两位整数以内保留', () => {
  const cases = { 0: '0', 999: '999', 1000: '1K', 1250: '1.3K', 12400: '12.4K', 99949: '99.9K', 99950: '100K', 856123: '856K', 999499: '999K', 999500: '1M', 12400000: '12.4M', 218e6: '218M', 1.5e9: '1.5B' };
  for (const [value, text] of Object.entries(cases)) assert.equal(formatTokens(Number(value)), text, value);
  assert.deepEqual([undefined, null, NaN, -5].map(formatTokens), ['0', '0', '0', '0']);
  assert.deepEqual([0, 42, 42.25, 100].map(formatPercent), ['0%', '42%', '42.3%', '100%']);
});

test('构成比例互不重叠：四端各部分相加都等于服务端的 totalTokens', t => {
  const stats = statsOf(t, { usage: USAGE });
  for (const engine of ENGINES) {
    const parts = composition(engine, stats.byEngine[engine]);
    assert.equal(parts.reduce((sum, part) => sum + part.value, 0), stats.byEngine[engine].totalTokens, engine);
    assert.ok(Math.abs(parts.reduce((sum, part) => sum + part.share, 0) - 1) < 1e-9, engine);
    assert.ok(parts.every(part => part.value > 0 && PARTS[part.key]), engine);
  }
  const value = (engine, key) => composition(engine, stats.byEngine[engine]).find(part => part.key === key)?.value;
  assert.deepEqual([value('codex', 'input'), value('codex', 'cacheWrite'), value('codex', 'output'), value('codex', 'reasoning')], [200, 100, 180, 120]);
  assert.deepEqual([value('gemini', 'output'), value('gemini', 'reasoning')], [80, 60], 'Gemini 的推理不在输出之内');
  assert.deepEqual(composition('codex', stats.buckets[0].engines.codex), []);
});

test('切换引擎在本地换算，结果与服务端按 engine 筛选一致', t => {
  const all = statsOf(t, { usage: USAGE });
  assert.deepEqual(sumEngines(all.byEngine, ENGINES), all.totals);
  for (const engine of ENGINES) {
    const only = statsOf(t, { usage: USAGE }, { engine });
    assert.deepEqual(sumEngines(all.byEngine, [engine]), only.totals, engine);
    // 带着筛选取回的数据仍能还原全部四端。
    assert.deepEqual(sumEngines(only.byEngine, ENGINES), all.totals, engine);
    for (const [i, bucket] of all.buckets.entries()) assert.equal(sumEngines(bucket.engines, [engine]).totalTokens, only.buckets[i].totalTokens);
  }
});

test('收起时的一行摘要', t => {
  const stats = statsOf(t, { usage: USAGE });
  assert.equal(usageSummary(stats, '', NAMES), '近 24h · 总 Token ' + formatTokens(stats.totals.totalTokens) + ' · 4 端');
  assert.equal(usageSummary(stats, 'grok', NAMES), '近 24h · Grok · 总 Token 1.1K');
  assert.equal(usageSummary(statsOf(t, {}, { range: '7d' }), '', NAMES), '近 7 天 · 暂无用量');
});

test('Y 轴刻度取整且覆盖最大值，没有用量时只有基线', () => {
  assert.deepEqual(niceScale(3.4e6), { max: 4e6, ticks: [0, 1e6, 2e6, 3e6, 4e6] });
  assert.deepEqual(niceScale(4e6), { max: 4e6, ticks: [0, 1e6, 2e6, 3e6, 4e6] });
  assert.deepEqual(niceScale(3), { max: 3, ticks: [0, 1, 2, 3] });
  assert.deepEqual(niceScale(0), { max: 1, ticks: [0] });
  for (const value of [1, 7, 99, 1234, 87654, 5.01e6, 7.3e8]) {
    const { max, ticks } = niceScale(value);
    assert.ok(max >= value && max < value * 2.5 + 1 && ticks.length <= 6, String(value));
    assert.equal(new Set(ticks.map(formatTokens)).size, ticks.length, '刻度文字不重复 ' + value);
  }
});

test('坐标：格子中线可反查时段，越界时取首尾', () => {
  const frame = chartFrame({ width: 500, height: 200, count: 24, left: 40, right: 20 });
  assert.equal(frame.band, 440 / 24);
  for (let i = 0; i < 24; i++) assert.equal(frame.at(frame.center(i)), i);
  assert.deepEqual([frame.at(-50), frame.at(9999)], [0, 23]);
  assert.deepEqual([frame.y(0), frame.y(1)], [frame.floor, frame.top]);
});

test('堆叠柱：高度与用量成正比，自下而上按固定顺序，留 2px 空隙，只有顶端是圆角', () => {
  const bucket = values => ({ engines: Object.fromEntries(ENGINES.map((engine, i) => [engine, { totalTokens: values[i] }])) });
  const frame = chartFrame({ width: 400, height: 234, count: 4, left: 0, right: 0 });     // 绘图区高 200
  const [full, empty, tiny, one] = stackBars([bucket([50, 25, 0, 25]), bucket([0, 0, 0, 0]), bucket([90, 0.01, 0, 0]), bucket([0, 0, 40, 0])], ENGINES, frame, 100);
  assert.deepEqual(full.map(({ engine }) => engine), ['codex', 'claude', 'gemini']);
  assert.deepEqual(full.map(({ height, y }) => [height, y]), [[100, 110], [48, 60], [48, 10]]);
  assert.equal(full[1].y + full[1].height + 2, full[0].y);
  assert.deepEqual(full.map(({ top }) => top), [false, false, true]);
  assert.deepEqual(empty, []);
  assert.ok(tiny[1].height > 0 && tiny[1].height <= 1, '极小的用量仍然可见');
  assert.deepEqual([one.length, one[0].top, one[0].height], [1, true, 80]);
  assert.ok(full.every(({ x, width }) => width <= 24 && x + width / 2 === frame.center(0)));

  assert.equal(barPath(full[0]).includes('Q'), false);
  assert.equal(barPath({ x: 10, y: 20, width: 20, height: 30, top: true }), 'M10 50V24Q10 20 14 20H26Q30 20 30 24V50Z');
  const narrow = stackBars([bucket([1, 0, 0, 0])], ENGINES, { ...frame, band: .5 }, 1);
  assert.equal(narrow[0][0].width, 1.5);
});

test('折线在没有采样的时段断开，0% 照常参与，孤立的采样保留为单点', () => {
  assert.deepEqual(lineRuns([null, 10, 0, null, undefined, 40, null, 5, 6]).map(run => run.map(({ i, value }) => [i, value])),
    [[[1, 10], [2, 0]], [[5, 40]], [[7, 5], [8, 6]]]);
  assert.deepEqual([lineRuns([]), lineRuns([null, null])], [[], []]);
});

test('X 轴标签等距抽稀，互不重叠，最后一个时段始终有标签', () => {
  for (const count of [1, 7, 24, 30, 90, 150]) for (const width of [240, 700, 1200]) {
    const band = width / count, need = labelSpan(['12-27']) + 10, shown = axisLabels(count, band, need);
    assert.equal(shown.at(-1), count - 1);
    for (let i = 1; i < shown.length; i++) assert.ok((shown[i] - shown[i - 1]) * band >= need - 1e-6, count + ' / ' + width);
  }
  assert.equal(axisLabels(24, 60, 50).length, 24);
  assert.ok(labelSpan(['12.4M', '0']) > labelSpan(['124', '0']));
});

test('浮层不超出图表：宽屏在时段两侧，窄屏移到图表下方，下方放不下时在上方', () => {
  const wide = { width: 1200, height: 220 }, narrow = { width: 300, height: 190 }, tip = { width: 340, height: 180 };
  const at = (stage, x, more) => placeTip({ stage, tip: { ...tip, width: Math.min(tip.width, stage.width) }, x, band: 40, room: 400, head: 600, ...more });
  assert.deepEqual(at(wide, 200), { side: 'beside', left: 232, top: 0 });
  assert.deepEqual(at(wide, 1100), { side: 'beside', left: 728, top: 0 });
  assert.deepEqual(at(narrow, 10), { side: 'below', left: 0, top: 196 });
  assert.equal(at(narrow, 10, { room: 60 }).side, 'above');
  assert.equal(at(narrow, 10, { room: 60, head: 50 }).side, 'below');
  for (let x = 0; x <= 1200; x += 25) {
    const { left } = at(wide, x);
    assert.ok(left >= 0 && left + tip.width <= 1200 && (left > x || left + tip.width < x), '遮住了时段 ' + x);
  }
});

test('明细表只列有数据的时段，最近的在前；只有额度采样的时段也算', t => {
  const stats = statsOf(t, { usage: USAGE, quotas: [{ engine: 'codex', hours: 3, five: 0 }, { engine: 'grok', hours: 7, week: 80 }] });
  const keys = engines => ledger(stats, engines).map(bucket => bucket.label);
  assert.deepEqual(keys(ENGINES), ['13:00', '11:00', '09:00', '07:00', '05:00']);
  assert.deepEqual(keys(['codex']), ['13:00', '11:00']);
  assert.deepEqual([hasQuota(stats, ENGINES, 'fiveHour'), hasQuota(stats, ['grok'], 'fiveHour'), hasQuota(stats, ['grok'], 'weekly')], [true, false, true]);
  assert.deepEqual([hasTokens(stats, ['grok']), hasTokens(statsOf(t), ENGINES)], [true, false]);
  assert.deepEqual(lineRuns(stats.buckets.map(bucket => bucket.engines.codex.quotaFiveHourMax)).map(run => run.map(point => point.value)), [[0]], '实际的 0% 是一个采样点');
});

function feedBench(t, reply) {
  const clock = { at: 0 }, timers = [], requests = [];
  const good = statsOf(t);
  const feed = createUsageFeed({
    fetch: query => { requests.push(query); return (reply ?? (() => Promise.resolve(good)))(requests.length, good); }, changed() {}, now: () => clock.at,
    later: (run, wait) => { const timer = { run, at: clock.at + wait }; timers.push(timer); return timer; }, cancel: timer => { timers.splice(timers.indexOf(timer), 1); }
  });
  const pass = async ms => {
    clock.at += ms;
    for (const timer of timers.filter(item => item.at <= clock.at)) { timers.splice(timers.indexOf(timer), 1); timer.run(); }
    await new Promise(done => setImmediate(done));
  };
  return { feed, requests, timers, pass, good };
}

test('自动刷新按间隔合并，手动操作立即读取，关闭面板后不再请求', async t => {
  const { feed, requests, timers, pass } = feedBench(t);
  await feed.load();
  assert.deepEqual(requests, [{ range: '24h', engine: '' }]);
  for (let i = 0; i < 5; i++) feed.touch();
  assert.deepEqual([requests.length, timers.length], [1, 1], '间隔内只安排一次');
  await pass(FEED_GAP - 1);
  assert.equal(requests.length, 1);
  await pass(1);
  assert.equal(requests.length, 2);
  feed.touch();
  await feed.pick('7d');
  assert.deepEqual([requests.length, requests.at(-1).range, timers.length], [3, '7d', 0], '手动读取会取代已安排的刷新');
  await pass(FEED_GAP);
  assert.equal(requests.length, 3);
  assert.equal(feed.stale(), false);
  await pass(FEED_STALE);
  assert.equal(feed.stale(), true);
  feed.view.engine = 'grok';
  feed.touch();
  await pass(0);
  assert.deepEqual(requests.at(-1), { range: '7d', engine: 'grok' });
  feed.touch();
  feed.stop();
  assert.equal(timers.length, 0);
  feed.touch();
  await feed.load();
  assert.equal(requests.length, 4);
});

test('连续切换时间段以最后一次为准；失败时保留原数据，恢复后清除提示', async t => {
  const waits = [], { feed, good } = feedBench(t, () => new Promise((done, fail) => waits.push({ done, fail })));
  const first = feed.pick('30d'), second = feed.pick('24h');
  waits[1].done(good);
  await second;
  waits[0].done({ ...good, range: '30d' });
  await first;
  assert.deepEqual([feed.view.stats, feed.view.loading], [good, false]);

  const attempts = [['连接断开', '连接断开'], ['未知工具 app_get_usage_stats', /旧版本，请重启 dual-forge 服务/]];
  for (const [message, shown] of attempts) {
    const task = feed.load();
    waits.at(-1).fail(new Error(message));
    await task;
    assert.equal(feed.view.stats, good);
    if (typeof shown === 'string') assert.equal(feed.view.error, shown);
    else assert.match(feed.view.error, shown);
  }
  const partial = feed.load();
  waits.at(-1).done({ range: '24h', buckets: [] });
  await partial;
  assert.match(feed.view.error, /不完整/);
  assert.equal(feed.view.stats, good);
  const again = feed.load();
  waits.at(-1).done(good);
  await again;
  assert.equal(feed.view.error, '');
  assert.deepEqual([isUsageStats(good), isUsageStats(null), isUsageStats({ ...good, byEngine: {} })], [true, false, false]);
});

test('只有新结束的任务触发统计刷新，历史任务与重复快照不触发', () => {
  const clock = { at: T0 }, saw = createRunWatch({ now: () => clock.at });
  const run = (runId, status, startedAt = T0 + 1) => ({ runId, status, startedAt: new Date(startedAt).toISOString() });
  assert.equal(saw([run('old', 'completed', T0 - 9e5), run('a', 'running')]), false);
  assert.equal(saw([run('a', 'running')]), false);
  for (const status of ['completed', 'failed', 'stopped']) {
    saw([run(status, 'running')]);
    assert.equal(saw([run(status, status)]), true, status);
    assert.equal(saw([run(status, status)]), false, '重复快照 ' + status);
  }
  assert.equal(saw([run('quick', 'completed')]), true, '两次轮询之间完成的短任务');
  assert.equal(saw([run('older', 'completed', T0 - 5)]), false, '后来载入的历史任务');
});

test('统计面板紧跟额度卡，锚点与模板字段齐全，图表不引入外部库', () => {
  const app = source('app.js'), panel = source('panel.html'), css = source('app.css');
  const order = ['id="quota-body"', 'id="analytics"', '<main class="workspace">'].map(mark => panel.indexOf(mark));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2]);
  const ids = new Set([...panel.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  const used = [...app.matchAll(/['"]((?:usage|analytics)-[a-z-]+)['"]/g)].map(match => match[1]).filter(id => new RegExp("\\$\\('" + id + "'\\)|choose\\('" + id + "'").test(app));
  assert.ok(used.length > 25);
  for (const id of used) assert.ok(ids.has(id), '缺少 #' + id);
  const values = id => [...panel.match(new RegExp('id="' + id + '"[\\s\\S]*?</div>'))[0].matchAll(/data-value="([^"]*)"/g)].map(match => match[1]);
  assert.deepEqual([values('usage-ranges'), values('usage-engines'), values('usage-windows')], [Object.keys(RANGES), ['', ...ENGINES], Object.keys(QUOTA_FIELDS)]);
  const card = panel.match(/<template id="tpl-usage-card">[\s\S]*?<\/template>/)[0];
  for (const field of ['face', 'pick', 'total', 'runs', 'cost', 'mix', 'parts', 'nowFiveHour', 'nowWeekly', 'peakFiveHour', 'peakWeekly']) assert.ok(card.includes('data-f="' + field + '"'), field);
  assert.match(panel, /<details class="[^"]*usage-ledger" id="usage-ledger" hidden>/, '明细表默认收起');
  assert.match(app, /setupFold\('analytics'/);
  // 图表色在两套皮肤中各有四种。
  const marks = [...css.matchAll(/--m: (#[0-9a-f]{6})/g)].map(match => match[1]);
  assert.deepEqual([marks.length, new Set(marks).size], [8, 8]);
  assert.doesNotMatch(source('usage.js'), /^import /m);
  assert.doesNotMatch(app, /\.innerHTML|insertAdjacentHTML/);
});

test('app_get_usage_stats 的参数与五处触发时机', async () => {
  const app = source('app.js'), calls = [];
  const fetch = new Function('callTool', 'return ' + app.match(/fetch: (\(\{ range, engine \}\) => callTool\(.*\)),\n/)[1])((name, args) => calls.push([name, args]));
  fetch({ range: '24h', engine: '' });
  fetch({ range: 'all', engine: 'gemini' });
  const tzOffsetMinutes = new Date().getTimezoneOffset();
  assert.deepEqual(calls, [['app_get_usage_stats', { range: '24h', tzOffsetMinutes }], ['app_get_usage_stats', { range: 'all', engine: 'gemini', tzOffsetMinutes }]]);
  const body = name => app.match(new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?\\n\\}', 'm'))[0];
  assert.match(body('connect'), /usageFeed\.load\(\)/, '连接成功后');
  assert.match(body('refreshQuota'), /usageFeed\.touch\(\)/, '刷新额度后');
  assert.match(body('applyState'), /if \(sawFinish\(state\.runs\)\) usageFeed\.touch\(\)/, '任务结束后');
  assert.match(body('setupUsage'), /usageFeed\.pick\(range\)[\s\S]*usageFeed\.load\(\)/, '切换时间段与点击刷新');
  assert.match(body('stopPolling'), /usageFeed\.stop\(\)/, '面板关闭时停止');
});

test('面板读取的统计来自真实的 server.mjs，前端认可其结构', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dual-forge-usage-'));
  const client = new Client({ name: 'usage-test', version: '1.0.0' });
  t.after(async () => { await client.close(); rmSync(dir, { recursive: true, force: true }); });
  createAnalytics(dir).recordUsage({ id: 'u', _ts: new Date().toISOString(), _engine: 'claude', _run_id: 'r', type: 'usage', meta: { input_tokens: 3, output_tokens: 4 } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))], env: { ...process.env, PLUGIN_DATA: dir }, stderr: 'ignore' }));
  for (const range of Object.keys(RANGES)) {
    const reply = await client.callTool({ name: 'app_get_usage_stats', arguments: { range, engine: 'claude', tzOffsetMinutes: new Date().getTimezoneOffset() } });
    assert.ok(isUsageStats(reply.structuredContent), range);
    assert.equal(sumEngines(reply.structuredContent.byEngine, ENGINES).totalTokens, 7);
  }
});

/* ───────────── 面板交互：在最小 DOM 中运行完整的 app.js，见 panel.mjs ───────────── */

test('保存配置只提交改动过的字段，不恢复外部已收紧的权限', async () => {
  const panel = await openPanel(), { server } = panel;
  // 面板打开后，外部经 set_engine_config 收紧权限并更换审查策略，面板还没有轮询到。
  server.config.codex.sandbox = 'read-only';
  server.config.claudeFrontend.permissionMode = 'plan';
  server.config.review = { engines: ['claude', 'codex', 'grok'], parallelTracks: true, trackPreset: '3-track', scope: 'full' };
  panel.choose(panel.config('grok', 'effort'), 'low');
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [{ grok: { effort: 'low' }, expected: { grok: { effort: 'high' } } }]);
  assert.equal(server.config.codex.sandbox, 'read-only');
  assert.equal(server.config.claudeFrontend.permissionMode, 'plan');
  assert.deepEqual(server.config.review.engines, ['claude', 'codex', 'grok']);
  // 保存后表单与基线都是最新配置，再次保存没有可提交的内容。
  assert.deepEqual([panel.config('codex', 'access').value, panel.config('grok', 'effort').value], ['read-only', 'low']);
  assert.match(panel.text('toasts'), /后端引擎.*在别处的更新已保留/);
  assert.equal(panel.$('config-dot').hidden, true);
  await panel.click('config-save');
  assert.equal(panel.sent('app_update_config').length, 1);
  // 同一分区改两项也只提交这两项，另一分区与目录互不牵连。
  panel.choose(panel.config('codex', 'model'), 'gpt-b');
  panel.choose(panel.config('codex', 'effort'), 'low');
  panel.type(panel.$('config-cwd'), 'C:\\path\\to\\next');
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config').at(-1), { codex: { model: 'gpt-b', effort: 'low' }, defaultCwd: 'C:\\path\\to\\next',
    expected: { codex: { model: 'gpt-a', effort: 'high' }, defaultCwd: 'C:\\path\\to\\project' } });
});

test('表单没有改动时，外部更新自动载入表单并成为新的基线', async () => {
  const panel = await openPanel(), { server } = panel;
  server.config.codex = { model: 'gpt-b', effort: 'low', sandbox: 'workspace-write' };
  server.config.gemini.model = 'gemini-b';
  server.config.review.scope = 'full';
  server.config.defaultCwd = 'C:\\path\\to\\other';
  await panel.refresh();
  assert.deepEqual(['model', 'effort', 'access'].map(name => panel.config('codex', name).value), ['gpt-b', 'low', 'workspace-write']);
  assert.equal(panel.config('gemini', 'model').value, 'gemini-b');
  assert.equal(panel.find('config-review', '[value="full"]').checked, true);
  assert.equal(panel.$('config-cwd').value, 'C:\\path\\to\\other');
  assert.equal(panel.$('config-dot').hidden, true, '载入外部更新不算本地改动');
  assert.match(panel.text('config-status'), /已在别处更新（后端引擎、Gemini 协作、默认审查策略、默认工作目录）.*已自动载入/);
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), []);
});

test('外部更新与本地改动并存时两条提示同时显示，改动字段不会吞掉外部更新', async () => {
  const panel = await openPanel(), { server } = panel;
  server.config.codex.sandbox = 'read-only';
  await panel.refresh();
  assert.match(panel.text('config-status'), /已在别处更新（后端引擎）/);
  // 先收到外部更新，再改动字段。
  panel.choose(panel.config('grok', 'effort'), 'low');
  assert.match(panel.text('config-status'), /有未保存的更改.*已在别处更新（后端引擎）/);
  // 先有本地改动，再收到另一处外部更新。未改动的字段跟随，改动过的保留。
  server.config.grok.permissionMode = 'plan';
  await panel.refresh();
  assert.match(panel.text('config-status'), /有未保存的更改.*已在别处更新（后端引擎、Grok 协作）/);
  assert.deepEqual([panel.config('grok', 'access').value, panel.config('grok', 'effort').value], ['plan', 'low']);
  // 改回原值后没有未保存的更改，外部更新的提示仍在；重置表示已经看过。
  panel.choose(panel.config('grok', 'effort'), 'high');
  assert.match(panel.text('config-status'), /^配置已在别处更新（后端引擎、Grok 协作）/);
  await panel.click('config-reset');
  assert.equal(panel.text('config-status'), '');
  // 配置警告不会盖住外部更新。没有未保存的更改时，收起面板同样表示已经看过。
  server.config.codex.sandbox = 'workspace-write';
  server.configWarnings = ['无效的 grok.effort，已忽略该配置项'];
  await panel.refresh();
  assert.match(panel.text('config-status'), /已在别处更新（后端引擎）.*修复配置文件/);
  server.configWarnings = [];
  await panel.click('config-toggle');
  await panel.refresh();
  assert.match(panel.text('config-status'), /已在别处更新（后端引擎）/, '打开面板时提示还在');
  await panel.click('config-close');
  assert.equal(panel.text('config-status'), '');
  // 有未保存的更改时收起再打开，两条提示都保留。
  await panel.click('config-toggle');
  panel.choose(panel.config('grok', 'effort'), 'low');
  server.config.gemini.effort = 'low';
  await panel.refresh();
  await panel.click('config-close');
  await panel.click('config-toggle');
  assert.match(panel.text('config-status'), /有未保存的更改.*已在别处更新（Gemini 协作）/);
});

test('同一字段两边都改过时说明冲突，确认后才覆盖，重置则采用别处的值', async () => {
  const panel = await openPanel(), { server } = panel, status = () => panel.text('config-status'), access = panel.config('claudeFrontend', 'access');
  panel.choose(access, 'acceptEdits');
  server.config.claudeFrontend.permissionMode = 'plan';
  server.config.gemini.effort = 'low';
  await panel.refresh();
  assert.equal(access.value, 'acceptEdits', '保留用户正在编辑的值');
  assert.match(status(), /有未保存的更改.*「前端引擎 · 权限模式」已在别处改为 只读规划.*确认/);
  assert.match(status(), /已在别处更新（Gemini 协作）/, '冲突之外的外部更新同时说明');

  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [], '第一次点击只提示');
  assert.equal(panel.text('config-save'), '覆盖并保存');
  await panel.click('config-save', { detail: 2 });
  assert.deepEqual(panel.sent('app_update_config'), [], '双击不算确认');
  // 确认之前别处又改成其他值，先前的提示作废，需要重新确认。
  server.config.claudeFrontend.permissionMode = 'manual';
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), []);
  assert.match(status(), /改为 手动确认.*已在别处更新（Gemini 协作），保存时会保留.*再次点击将以你的值覆盖/, '等待确认时仍说明其他外部更新');
  await panel.click('config-save');
  // 预期旧值是用户确认覆盖的那个值，而不是最初的值。
  assert.deepEqual(panel.sent('app_update_config'), [{ claudeFrontend: { permissionMode: 'acceptEdits' }, expected: { claudeFrontend: { permissionMode: 'manual' } } }]);
  assert.deepEqual([server.config.gemini.effort, status(), panel.text('config-save')], ['low', '', '保存默认配置']);

  panel.choose(access, 'bypassPermissions');
  server.config.claudeFrontend.permissionMode = 'plan';
  await panel.refresh();
  await panel.click('config-reset');
  assert.deepEqual([access.value, status()], ['plan', '']);
  // 两边改成相同的值不算冲突。
  panel.choose(access, 'auto');
  server.config.claudeFrontend.permissionMode = 'auto';
  await panel.refresh();
  assert.deepEqual([panel.$('config-dot').hidden, status()], [true, '']);
});

// 让某个工具停在途中，用来模拟等待响应期间发生的事。during 在服务端处理请求之前执行。
function pause(panel, name) {
  const original = panel.tools[name];
  let release;
  const gate = new Promise(done => { release = done; });
  panel.tools[name] = async args => { await gate; return original(args); };
  return async (during = () => {}) => {
    during();
    panel.tools[name] = original;
    release();
    await panel.settle();
  };
}
const PERMISSIONS = { codex: { sandbox: 'danger-full-access' }, claudeFrontend: { permissionMode: 'bypassPermissions' },
  grok: { permissionMode: 'acceptEdits' }, gemini: { permissionMode: 'auto' } };

test('读取之后、写入之前别处收紧权限：服务端拒绝写入，面板载入最新配置并请用户确认', async () => {
  const panel = await openPanel(server => { server.config.codex.sandbox = 'workspace-write'; }), { server } = panel;
  const access = panel.config('codex', 'access'), status = () => panel.text('config-status');
  panel.choose(access, 'danger-full-access');
  let resume = pause(panel, 'app_update_config');
  await panel.click('config-save');
  await resume(() => { server.config.codex.sandbox = 'read-only'; server.config.gemini.effort = 'low'; });
  assert.deepEqual(panel.sent('app_update_config'), [{ codex: { sandbox: 'danger-full-access' }, expected: { codex: { sandbox: 'workspace-write' } } }]);
  assert.equal(server.config.codex.sandbox, 'read-only', '没有覆盖刚收紧的权限');
  assert.equal(panel.text('toasts'), '', '不提示保存成功');
  assert.deepEqual([access.value, panel.config('gemini', 'effort').value, panel.text('config-save')], ['danger-full-access', 'low', '覆盖并保存']);
  assert.match(status(), /「后端引擎 · 沙箱模式」已在别处改为 只读.*已在别处更新（Gemini 协作）.*再次点击将以你的值覆盖/);
  assert.match(panel.summary('codex').getAttribute('title'), /当前生效：gpt-a · high · 只读/);
  // 确认之后、写入之前别处又改回最初的值：仍然拒绝。此时已没有冲突，改用通知说明没有写入。
  resume = pause(panel, 'app_update_config');
  await panel.click('config-save');
  await resume(() => { server.config.codex.sandbox = 'workspace-write'; });
  assert.equal(server.config.codex.sandbox, 'workspace-write');
  assert.match(panel.text('toasts'), /配置刚在别处更新，本次没有写入/);
  assert.deepEqual([access.value, panel.text('config-save')], ['danger-full-access', '保存默认配置']);
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config').at(-1).expected, { codex: { sandbox: 'workspace-write' } });
  assert.deepEqual([server.config.codex.sandbox, status()], ['danger-full-access', '']);

  // 确认期间换成第三个值，需要按最后看到的值重新确认。
  const mode = panel.config('claudeFrontend', 'access');
  panel.choose(mode, 'auto');
  server.config.claudeFrontend.permissionMode = 'plan';
  await panel.click('config-save');
  resume = pause(panel, 'app_update_config');
  await panel.click('config-save');
  await resume(() => { server.config.claudeFrontend.permissionMode = 'manual'; });
  assert.equal(server.config.claudeFrontend.permissionMode, 'manual');
  assert.match(status(), /改为 手动确认.*再次点击将以你的值覆盖/);
  await panel.click('config-save');
  assert.equal(server.config.claudeFrontend.permissionMode, 'auto');
});

test('拒绝写入的响应没有附带最新配置时，提示原因并重新读取，不影响后续确认', async () => {
  const panel = await openPanel(), { server } = panel;
  panel.choose(panel.config('grok', 'access'), 'bypassPermissions');
  const original = panel.tools.app_update_config;
  panel.tools.app_update_config = () => { server.config.grok.permissionMode = 'plan'; throw new Error('配置冲突，grok.permissionMode 的当前值与预期不符'); };
  await panel.click('config-save');
  await panel.settle();
  panel.tools.app_update_config = original;
  assert.match(panel.text('toasts'), /配置冲突/);
  assert.match(panel.text('config-status'), /「Grok 协作 · 权限模式」已在别处改为 只读规划，保存前会请你确认/);
  await panel.click('config-save');
  assert.equal(server.config.grok.permissionMode, 'plan', '仍需先确认');
  await panel.click('config-save');
  assert.equal(server.config.grok.permissionMode, 'bypassPermissions');
});

test('修复配置文件需要用户确认，传 repair: true 与所见权限，不借用审查范围', async () => {
  const panel = await openPanel(server => { server.configWarnings = ['无效的 grok.effort，已忽略该配置项']; }), { server } = panel;
  const status = () => panel.text('config-status');
  assert.equal(panel.$('config-warning').hidden, false);
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [], '第一次点击只说明问题');
  assert.equal(panel.text('config-save'), '确认修复');
  assert.match(status(), /1 处问题：无效的 grok\.effort.*修复后的权限为 后端引擎 完全访问、前端引擎 跳过全部确认.*再次点击将写回并修复配置文件/);
  await panel.click('config-save', { detail: 2 });
  assert.deepEqual(panel.sent('app_update_config'), [], '双击不算确认');
  let blocked = 0;
  for (const repeat of [false, true]) panel.$('config-save').fire('keydown', { repeat, preventDefault: () => blocked++ });
  assert.equal(blocked, 1, '按住回车时只拦截重复触发的点击');
  // 确认之后、写入之前别处收紧权限，修复同样被拒绝。
  const resume = pause(panel, 'app_update_config');
  await panel.click('config-save');
  await resume(() => { server.config.codex.sandbox = 'read-only'; server.config.review.scope = 'full'; });
  assert.deepEqual(panel.sent('app_update_config'), [{ ...PERMISSIONS, expected: PERMISSIONS, repair: true }]);
  assert.deepEqual([server.config.codex.sandbox, server.configWarnings.length], ['read-only', 1]);
  assert.match(status(), /修复后的权限为 后端引擎 只读/);
  await panel.click('config-save');
  assert.deepEqual([server.config.codex.sandbox, server.config.review.scope, server.configWarnings], ['read-only', 'full', []]);
  assert.deepEqual([panel.$('config-warning').hidden, status(), panel.text('config-save')], [true, '', '保存默认配置']);
  assert.match(panel.text('toasts'), /配置文件已修复/);
});

test('保存前出现新告警或告警变化时停止写入，确认后才修复', async () => {
  const panel = await openPanel(server => { server.config.codex.sandbox = 'workspace-write'; }), { server } = panel, status = () => panel.text('config-status');
  const missing = '缺少 codex.sandbox，请先检查并保存配置后再派发';
  panel.choose(panel.config('grok', 'effort'), 'low');
  // 面板打开后，外部删掉权限字段，服务端按默认值容错为完全访问。
  Object.assign(server.config.codex, { sandbox: 'danger-full-access' });
  server.configWarnings = [missing];
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), []);
  assert.equal(server.config.grok.effort, 'high');
  assert.deepEqual([panel.$('config-warning').hidden, panel.text('config-warning-list')], [false, missing]);
  assert.match(status(), /缺少 codex\.sandbox.*修复后的权限为 后端引擎 完全访问/);
  // 等待确认期间告警有变化，先前的提示作废。
  server.configWarnings = [missing, '无效的 gemini.effort，已忽略该配置项'];
  await panel.refresh();
  assert.equal(panel.text('config-save'), '保存默认配置');
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), []);
  assert.match(status(), /2 处问题/);
  // 提示之后改用更安全的权限，说明随之更新，确认时按用户的选择写回。
  panel.choose(panel.config('codex', 'access'), 'read-only');
  assert.match(status(), /修复后的权限为 后端引擎 只读/);
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [{ ...PERMISSIONS, codex: { sandbox: 'read-only' }, grok: { effort: 'low', permissionMode: 'acceptEdits' },
    expected: { ...PERMISSIONS, grok: { effort: 'high', permissionMode: 'acceptEdits' } }, repair: true }]);
  assert.deepEqual([server.config.codex.sandbox, server.config.grok.effort, status()], ['read-only', 'low', '']);
  // 告警在读取之后才出现时由服务端拒绝，处理方式相同。
  panel.choose(panel.config('grok', 'effort'), 'medium');
  const resume = pause(panel, 'app_update_config');
  await panel.click('config-save');
  await resume(() => { server.configWarnings = [missing]; });
  assert.deepEqual([server.config.grok.effort, panel.text('config-save'), panel.$('config-warning').hidden], ['low', '确认修复', false]);
  await panel.click('config-save');
  assert.deepEqual([server.config.grok.effort, panel.sent('app_update_config').at(-1).repair], ['medium', true]);
});

test('外部更新使模型与推理度不兼容时保留两边的内容，用户选择兼容值后才能保存', async () => {
  const setup = server => { server.catalog.codex.models[1].efforts = ['medium', 'high']; };
  const status = panel => panel.text('config-status'), shown = panel => ['model', 'effort'].map(name => panel.config('codex', name).value);
  // 本地只换模型，外部把推理度改为新模型不支持的值。
  let panel = await openPanel(setup);
  panel.choose(panel.config('codex', 'model'), 'gpt-b');
  panel.server.config.codex.effort = 'low';
  await panel.refresh();
  assert.deepEqual(shown(panel), ['gpt-b', 'low'], '不自动换成其他推理度');
  assert.match(status(panel), /「后端引擎」的模型与推理度冲突，gpt-b 不支持推理度 low，请选择兼容的值/);
  assert.equal(panel.config('codex', 'effortError').hidden, false);
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), []);
  // 改选同样不支持 low 的模型不会代为决定；改回原模型则不再冲突。
  panel.server.catalog.codex.models.push({ id: 'gpt-c', name: 'gpt-c', defaultEffort: 'high', efforts: ['high'] });
  await panel.refresh();
  panel.choose(panel.config('codex', 'model'), 'gpt-c');
  assert.deepEqual(shown(panel), ['gpt-c', 'low']);
  panel.choose(panel.config('codex', 'model'), 'gpt-a');
  assert.equal(panel.$('config-dot').hidden, true);
  panel.choose(panel.config('codex', 'model'), 'gpt-b');
  assert.deepEqual(shown(panel), ['gpt-b', 'high'], '用户主动换模型时可以自动选择');
  assert.match(panel.config('codex', 'effortNote').textContent, /gpt-b 不支持 low，已自动改为 high/);
  panel.choose(panel.config('codex', 'effort'), 'medium');
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [{ codex: { model: 'gpt-b', effort: 'medium' }, expected: { codex: { model: 'gpt-a', effort: 'low' } } }]);

  // 反过来：本地选好推理度，外部换成不支持它的模型。保存前读取时才发现也要拦截。
  panel = await openPanel(setup);
  panel.choose(panel.config('codex', 'effort'), 'low');
  panel.server.config.codex.model = 'gpt-b';
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), []);
  assert.deepEqual([...shown(panel), panel.$('config-dot').hidden], ['gpt-b', 'low', false], '保留本地选择');
  assert.match(status(panel), /gpt-b 不支持推理度 low/);
  panel.choose(panel.config('codex', 'effort'), 'medium');
  assert.equal(panel.config('codex', 'effortError').hidden, true);
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [{ codex: { effort: 'medium' }, expected: { codex: { effort: 'high' } } }]);
  // 读取之后才变得不兼容时由服务端拒绝，重新读取后同样要求用户选择。
  panel = await openPanel(setup);
  panel.choose(panel.config('codex', 'model'), 'gpt-b');
  const resume = pause(panel, 'app_update_config');
  await panel.click('config-save');
  await resume(() => { panel.server.config.codex.effort = 'low'; });
  await panel.settle();
  assert.deepEqual([panel.server.config.codex.model, ...shown(panel)], ['gpt-a', 'gpt-b', 'low']);
  assert.match(panel.text('toasts'), /无效的 Codex effort/);
  assert.match(status(panel), /gpt-b 不支持推理度 low/);
  panel.choose(panel.config('codex', 'effort'), 'medium');
  await panel.click('config-save');
  assert.deepEqual([panel.server.config.codex.model, panel.server.config.codex.effort], ['gpt-b', 'medium']);
  // 没有改动模型与推理度时，不因目录变化阻止保存其他内容，也不产生未保存的更改。
  panel.server.catalog.codex.models[1].efforts = ['high'];
  await panel.refresh();
  assert.deepEqual([...shown(panel), panel.$('config-dot').hidden], ['gpt-b', 'medium', true]);
  panel.choose(panel.config('grok', 'effort'), 'low');
  await panel.click('config-save');
  assert.equal(panel.server.config.grok.effort, 'low');
});

test('换模型时自动替换的推理度不算用户的选择：换回时恢复，遇到外部更新时让位', async () => {
  const panel = await openPanel(server => { server.catalog.codex.models[1].efforts = ['medium', 'high']; server.config.codex.effort = 'low'; });
  const { server } = panel, model = panel.config('codex', 'model'), effort = panel.config('codex', 'effort');
  panel.choose(model, 'gpt-b');
  assert.equal(effort.value, 'high');
  panel.choose(model, 'gpt-a');
  assert.deepEqual([effort.value, panel.$('config-dot').hidden, panel.config('codex', 'effortNote').hidden], ['low', true, true]);
  // 保存前才读到外部改为兼容的推理度：采用外部的值，只提交模型。
  panel.choose(model, 'gpt-b');
  server.config.codex.effort = 'medium';
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [{ codex: { model: 'gpt-b' }, expected: { codex: { model: 'gpt-a' } } }]);
  assert.deepEqual([server.config.codex.effort, effort.value, panel.$('config-dot').hidden], ['medium', 'medium', true]);
  assert.match(panel.text('toasts'), /「后端引擎」在别处的更新已保留/);
  // 没有外部更新时，自动选择的推理度随模型一起提交。
  server.catalog.codex.models[0].efforts = ['low', 'high'];
  await panel.refresh();
  panel.choose(model, 'gpt-a');
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config').at(-1), { codex: { model: 'gpt-a', effort: 'high' }, expected: { codex: { model: 'gpt-b', effort: 'medium' } } });
});

test('点击保存时冻结提交内容，等待期间的新改动留给下一次保存', async () => {
  for (const step of ['app_get_state', 'app_update_config']) {
    const panel = await openPanel(server => { server.config.codex.sandbox = 'read-only'; }), { server } = panel;
    panel.choose(panel.config('grok', 'effort'), 'low');
    panel.choose(panel.config('gemini', 'effort'), 'low');
    const resume = pause(panel, step);
    await panel.click('config-save');
    assert.equal(panel.$('config-reset').disabled, true, '保存期间不能重置');
    await resume(() => {
      panel.choose(panel.config('codex', 'access'), 'danger-full-access');     // 改动另一字段
      panel.choose(panel.config('grok', 'effort'), 'medium');                  // 再次改动同一字段
      panel.choose(panel.config('gemini', 'effort'), 'high');                  // 改回保存前的值
      panel.type(panel.$('config-cwd'), '不是绝对路径');                        // 尚未校验的输入
    });
    assert.deepEqual(panel.sent('app_update_config'), [{ grok: { effort: 'low' }, gemini: { effort: 'low' },
      expected: { grok: { effort: 'high' }, gemini: { effort: 'high' } } }], step);
    assert.equal(server.config.codex.sandbox, 'read-only', step);
    assert.deepEqual([panel.config('codex', 'access').value, panel.config('grok', 'effort').value, panel.config('gemini', 'effort').value, panel.$('config-cwd').value],
      ['danger-full-access', 'medium', 'high', '不是绝对路径'], step);
    assert.deepEqual([panel.$('config-dot').hidden, panel.$('config-reset').disabled], [false, false], step);
    assert.match(panel.text('config-status'), /有未保存的更改/, step);
    panel.type(panel.$('config-cwd'), 'C:\\path\\to\\project');
    await panel.click('config-save');
    assert.deepEqual(panel.sent('app_update_config').at(-1), { codex: { sandbox: 'danger-full-access' }, grok: { effort: 'medium' }, gemini: { effort: 'high' },
      expected: { codex: { sandbox: 'read-only' }, grok: { effort: 'low' }, gemini: { effort: 'low' } } }, step);
    assert.equal(panel.$('config-dot').hidden, true, step);
  }
});

test('保存期间的轮询不改动配置，等待期间冲突原因已不成立时另行说明', async () => {
  const panel = await openPanel(), { server } = panel;
  panel.choose(panel.config('grok', 'effort'), 'low');
  // 服务端已写入但响应未到，此时轮询先返回了新配置，用户又改回了原值。
  const original = panel.tools.app_update_config;
  let release;
  panel.tools.app_update_config = async args => { const saved = original(args); await new Promise(done => { release = done; }); return saved; };
  await panel.click('config-save');
  panel.choose(panel.config('grok', 'effort'), 'high');
  await panel.refresh();
  assert.equal(panel.config('grok', 'effort').value, 'high', '轮询没有改掉用户刚选的值');
  release();
  await panel.settle();
  panel.tools.app_update_config = original;
  assert.deepEqual([server.config.grok.effort, panel.config('grok', 'effort').value, panel.$('config-dot').hidden], ['low', 'high', false]);

  const resume = pause(panel, 'app_get_state');
  await panel.click('config-save');
  await resume(() => { server.config.grok.effort = 'medium'; panel.choose(panel.config('grok', 'effort'), 'medium'); });
  assert.equal(server.config.grok.effort, 'medium');
  assert.equal(panel.sent('app_update_config').length, 1);
  assert.match(panel.text('toasts'), /配置刚在别处更新，本次没有写入/);
});

test('外部更新载入后又被用户改动：提示说明将改为用户的值，保存后不再声称已保留', async () => {
  const panel = await openPanel(), { server } = panel;
  server.config.codex.sandbox = 'read-only';
  server.config.gemini.effort = 'low';
  await panel.refresh();
  panel.choose(panel.config('codex', 'access'), 'danger-full-access');
  assert.match(panel.text('config-status'), /已在别处更新（后端引擎、Gemini 协作），其中「后端引擎 · 沙箱模式」将改为你的值，其余保存时会保留/);
  await panel.click('config-save');
  assert.equal(server.config.codex.sandbox, 'danger-full-access');
  assert.match(panel.text('toasts'), /已保存，「Gemini 协作」在别处的更新已保留/);
  assert.doesNotMatch(panel.text('toasts'), /后端引擎/);
});

test('存在冲突时改回原值仍算未保存，控件、摘要与提示保持一致', async () => {
  const panel = await openPanel(server => { server.config.codex.sandbox = 'read-only'; }), { server } = panel, access = panel.config('codex', 'access');
  panel.choose(access, 'workspace-write');
  server.config.codex.sandbox = 'danger-full-access';
  await panel.refresh();
  panel.choose(access, 'read-only');
  const check = () => {
    assert.deepEqual([access.value, panel.$('config-dot').hidden], ['read-only', false]);
    assert.equal(panel.summary('codex').textContent, 'gpt-a · high · 只读当前仍完全访问');
    assert.match(panel.text('config-status'), /「后端引擎 · 沙箱模式」已在别处改为 完全访问/);
  };
  check();
  await panel.refresh();
  check();
  // 改成与别处相同的值即视为已处理，之后可以正常编辑。
  panel.choose(access, 'danger-full-access');
  assert.deepEqual([panel.$('config-dot').hidden, panel.text('config-status')], [true, '']);
  panel.choose(access, 'read-only');
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [{ codex: { sandbox: 'read-only' }, expected: { codex: { sandbox: 'danger-full-access' } } }]);
});

test('保存失败时刷新摘要与外部更新提示，保留未保存的改动', async () => {
  const panel = await openPanel(), { server } = panel;
  panel.choose(panel.config('grok', 'effort'), 'low');
  server.config.codex.sandbox = 'read-only';
  panel.tools.app_update_config = () => { throw new Error('等待配置写入锁超时'); };
  await panel.click('config-save');
  await panel.settle();
  assert.match(panel.text('toasts'), /等待配置写入锁超时/);
  assert.deepEqual([panel.config('codex', 'access').value, panel.summary('codex').querySelector('.card-risk')], ['read-only', null]);
  assert.match(panel.text('config-status'), /有未保存的更改.*已在别处更新（后端引擎）/);
  assert.deepEqual([panel.config('grok', 'effort').value, panel.$('config-reset').disabled, panel.$('config-save').hasAttribute('aria-busy')], ['low', false, false]);
});

test('面板经真实的 server.mjs 保存：参数符合校验，冲突与缺失权限都先确认再写入', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dual-forge-config-')), file = join(dir, 'config.json');
  const client = new Client({ name: 'config-test', version: '1.0.0' });
  t.after(async () => { await client.close(); rmSync(dir, { recursive: true, force: true }); });
  const config = createConfig(dir), saved = () => JSON.parse(readFileSync(file, 'utf8'));
  config.update({ codex: { sandbox: 'workspace-write' }, claudeFrontend: { permissionMode: 'plan' } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))], env: { ...process.env, PLUGIN_DATA: dir }, stderr: 'ignore' }));
  const latest = () => { const { config: value, warnings } = config.loadWithWarnings(); return { config: value, configWarnings: warnings }; };
  const panel = await openPanel(server => Object.assign(server, latest())), state = panel.server;
  panel.tools.app_get_state = () => Object.assign(state, latest());
  let before = () => {};
  panel.tools.app_update_config = async args => {
    before();
    before = () => {};
    const { isError, content, structuredContent } = await client.callTool({ name: 'app_update_config', arguments: args });
    if (isError) throw Object.assign(new Error(content[0].text), structuredContent);
    return structuredContent;
  };
  // 等待真实进程响应，直到保存按钮恢复。
  const save = async () => {
    await panel.click('config-save');
    while (panel.$('config-save').hasAttribute('aria-busy')) await new Promise(done => setTimeout(done, 5));
    assert.equal(panel.$('toasts').querySelector('[data-tone="error"]'), null, panel.text('toasts'));
  };
  panel.choose(panel.config('codex', 'access'), 'danger-full-access');
  await panel.click(panel.find('config-review', '[value="full"]'));
  before = () => config.update({ codex: { sandbox: 'read-only' } });
  await save();
  assert.deepEqual([saved().codex.sandbox, saved().review.scope, panel.text('config-save')], ['read-only', 'incremental', '覆盖并保存']);
  await save();
  assert.deepEqual([saved().codex.sandbox, saved().review.scope], ['danger-full-access', 'full']);

  // 外部在写入前删掉前端权限字段：拒绝写入，确认之前文件保持原样。
  panel.choose(panel.config('grok', 'effort'), 'low');
  before = () => { const raw = saved(); delete raw.claudeFrontend.permissionMode; writeFileSync(file, JSON.stringify(raw)); };
  await save();
  assert.deepEqual([saved().claudeFrontend.permissionMode, saved().grok.effort, panel.text('config-save')], [undefined, 'high', '确认修复']);
  assert.throws(() => config.loadStrict(['claudeFrontend']), /缺少 claudeFrontend\.permissionMode/);
  panel.choose(panel.config('claudeFrontend', 'access'), 'plan');
  await save();
  assert.deepEqual([saved().claudeFrontend.permissionMode, saved().grok.effort, config.loadWithWarnings().warnings], ['plan', 'low', []]);
  // 没有改动，只修复无效字段。
  writeFileSync(file, JSON.stringify({ ...saved(), gemini: { ...saved().gemini, effort: 'bad' } }));
  await save();
  await save();
  assert.deepEqual([config.loadWithWarnings().warnings, saved().codex.sandbox, saved().claudeFrontend.permissionMode], [[], 'danger-full-access', 'plan']);
});

test('只改权限也写入折叠卡的摘要，高危权限始终带标记', async () => {
  const panel = await openPanel(), now = panel.summary('codex'), risk = section => panel.summary(section).querySelector('.card-risk')?.textContent;
  assert.deepEqual([now.textContent, risk('claudeFrontend'), risk('grok')], ['gpt-a · high完全访问', '跳过确认', undefined]);
  panel.choose(panel.config('codex', 'access'), 'read-only');
  assert.equal(now.hasAttribute('data-dirty'), true);
  assert.equal(now.textContent, 'gpt-a · high · 只读当前仍完全访问', '保存之前生效的仍是高危权限');
  assert.equal(now.getAttribute('title'), 'gpt-a · high · 只读（未保存，当前生效：gpt-a · high · 完全访问）');
  panel.choose(panel.config('grok', 'access'), 'bypassPermissions');
  assert.equal(risk('grok'), '跳过确认');
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [{ codex: { sandbox: 'read-only' }, grok: { permissionMode: 'bypassPermissions' },
    expected: { codex: { sandbox: 'danger-full-access' }, grok: { permissionMode: 'acceptEdits' } } }]);
  assert.deepEqual([now.textContent, now.hasAttribute('data-dirty')], ['gpt-a · high', false]);
});

test('模型目录刷新后各引擎的下拉框都不变空，自定义模型出现在新目录中时改为直接选中', async () => {
  const panel = await openPanel(), { server } = panel, override = panel.find('pane-pipeline', '[data-override="grok"] [data-f="model"]');
  const sections = { codex: 'codex', claudeFrontend: 'claude', grok: 'grok', gemini: 'gemini' };
  panel.choose(override, 'grok-b');
  panel.choose(panel.config('claudeReview', 'model'), '__custom__');
  panel.type(panel.config('claudeReview', 'custom'), 'opus-next');
  panel.config('claudeReview', 'custom').blur();
  const before = Object.keys(sections).map(section => panel.config(section, 'model').value);
  for (const engine of ['codex', 'claude', 'grok', 'gemini']) server.catalog[engine].models = models(engine + '-new', 'opus-next');
  await panel.refresh();
  assert.deepEqual(Object.keys(sections).map(section => panel.config(section, 'model').value), before, '已选模型补为一项');
  for (const section of Object.keys(sections)) {
    const select = panel.config(section, 'model');
    assert.ok(select.options.some(option => option.getAttribute('value') === select.value && /不在模型.*中/.test(option.textContent)), section);
  }
  assert.equal(override.value, 'grok-b', '单次覆盖同样补项');
  assert.equal(panel.config('claudeReview', 'model').value, 'opus-next');
  assert.equal(panel.config('claudeReview', 'custom').hidden, true);
  // 目录更新不算本地改动，只提交用户输入的模型。
  await panel.click('config-save');
  assert.deepEqual(panel.sent('app_update_config'), [{ claudeReview: { model: 'opus-next' }, expected: { claudeReview: { model: 'opus' } } }]);
});

test('变更文件清单只在随请求提交后清空，全量审查保留已填写的内容，流水线同样可以填写', async () => {
  const panel = await openPanel(), { $ } = panel;
  const send = async (pane, tool, prompt) => {
    panel.type(panel.field(pane, prompt), '请处理');
    await panel.click(panel.field(pane, 'submit'));
    return panel.sent(tool).at(-1);
  };
  for (const [pane, tool, prompt] of [['pane-review', 'app_dispatch_task', 'prompt'], ['pane-pipeline', 'app_dispatch_pipeline', 'backendPrompt']]) {
    const files = panel.field(pane, 'files'), scope = value => panel.find(pane, '[data-field="scope"][value="' + value + '"]');
    assert.equal(panel.field(pane, 'filesField').hidden, false, pane);
    panel.type(files, 'src/a.js, src/b.js\nsrc/a.js');
    await panel.click(scope('full'));
    assert.equal(panel.field(pane, 'filesField').hidden, true, pane);
    const full = await send(pane, tool, prompt);
    assert.deepEqual([full.reviewScope, 'changedFiles' in full], ['full', false], pane);
    assert.equal(files.value, 'src/a.js, src/b.js\nsrc/a.js', pane + ' 全量审查没有提交清单，不清空');
    await panel.click(scope('incremental'));
    assert.deepEqual((await send(pane, tool, prompt)).changedFiles, ['src/a.js', 'src/b.js'], pane);
    assert.equal(files.value, '', pane + ' 提交后清空');
  }
  // 关闭自动审查时整组审查参数都不提交，清单保留。
  panel.type(panel.field('pane-pipeline', 'files'), 'src/c.js');
  await panel.click(panel.field('pane-pipeline', 'autoReview'));
  assert.equal('changedFiles' in await send('pane-pipeline', 'app_dispatch_pipeline', 'backendPrompt'), false);
  assert.equal(panel.field('pane-pipeline', 'files').value, 'src/c.js');
  assert.equal($('toasts').querySelector('[data-tone="error"]'), null);
});

test('流水线的覆盖摘要只把实际参与的分区算作已覆盖，与提交的参数一致', async () => {
  const panel = await openPanel(), pane = 'pane-pipeline', output = panel.field(pane, 'overrideSummary');
  const override = (section, name, value) => panel.choose(panel.find(pane, '[data-override="' + section + '"] [data-f="' + name + '"]'), value);
  const active = () => output.hasAttribute('data-active'), pick = engine => panel.find(pane, '.pick[data-engine="' + engine + '"]');
  assert.deepEqual([output.textContent, active()], ['跟随配置', false]);
  override('codex', 'effort', 'low');
  assert.deepEqual([output.textContent, active()], ['后端 本次不生效', false], '还没有填写后端指令');
  panel.type(panel.field(pane, 'backendPrompt'), '写接口');
  assert.deepEqual([output.textContent, active()], ['已覆盖 后端', true]);
  override('claudeReview', 'effort', 'low');
  override('grok', 'effort', 'low');
  assert.equal(output.textContent, '已覆盖 后端、Claude 审查；Grok 协作 本次不生效');
  // 只参与审查的引擎同样接受覆盖；取消 Claude 或关闭自动审查后，审查的覆盖不再生效。
  await panel.click(pick('grok'));
  await panel.click(pick('claude'));
  assert.equal(output.textContent, '已覆盖 后端、Grok 审查；审查 本次不生效');
  await panel.click(panel.field(pane, 'submit'));
  const sent = panel.sent('app_dispatch_pipeline')[0];
  assert.deepEqual(Object.keys(sent).filter(key => key.endsWith('Effort')).sort(), ['codexEffort', 'grokEffort']);
  // 派发后指令清空，摘要随之更新。
  assert.equal(output.textContent, '已覆盖 Grok 审查；后端、审查 本次不生效');
  await panel.click(panel.field(pane, 'autoReview'));
  assert.deepEqual([output.textContent, active()], ['后端、审查、Grok 协作 本次不生效', false]);
});

test('G2 皮肤：聚合报告保留 Codex 的失败表情，Gemini 离线与未登录的台词不同', async () => {
  const quota = { engine: 'gemini', available: false, plan: '', fiveHour: null, weekly: null, source: 'none', updatedAt: null };
  const route = (engine, status) => ({ runId: engine, engine, status, track: '前端与交互审查', verdict: null });
  const panel = await openPanel(server => {
    server.config.ui.theme = 'ai-chibi';
    server.quota = { gemini: { ...quota, note: '请在终端运行 agy 完成登录后采集额度' } };
    server.events = [{ id: 'e1', _ts: server.updatedAt, _engine: 'codex', _role: 'review', _run_id: 'group', _pipeline_id: 'group', type: 'pipeline.finished', status: 'failed',
      title: '并行审查', meta: { reviewScope: 'incremental', reviewSummary: [route('codex', 'failed'), route('claude', 'completed')] } }];
    server.stats.totalEvents = 1;
  });
  const looks = () => panel.$('events').querySelectorAll('.route .figure').map(el => el.dataset.look);
  assert.deepEqual(looks(), ['derp', 'chibi']);
  panel.server.stats.totalEvents = 2;
  await panel.refresh();
  assert.deepEqual(looks(), ['derp', 'chibi'], '重绘后保持不变');

  const mood = name => panel.field(panel.find('quota-body', '[data-engine="gemini"]'), name).textContent;
  const login = [mood('line'), mood('state')];
  panel.server.catalog.gemini = { ...panel.server.catalog.gemini, available: false, version: '' };
  panel.server.quota.gemini = { ...quota, error: '未找到可用的 gemini CLI' };
  await panel.refresh();
  const offline = [mood('line'), mood('state')];
  assert.match(login.join(), /登.*待登录/);
  assert.match(offline.join(), /没找到.*离线/);
  assert.doesNotMatch(offline.join(), /登/);
});
