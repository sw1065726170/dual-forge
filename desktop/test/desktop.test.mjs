import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHandler, files, page, assetURL } from '../protocol.mjs';
import { fixture, root } from './fixture.mjs';

test('Only the panel and 21 exact, byte-identical asset routes are readable', async () => {
  const serve = createHandler(join(root, 'dist/index.html'), join(root, 'resources/characters'));
  const request = (url, range, method = 'GET') =>
    serve({ url, method, headers: new Headers(range ? { Range: range } : {}) });
  const html = await (await request(page)).text();
  assert.equal(files.length, 21);
  for (const name of files) {
    assert(html.includes(assetURL(name)));
    const original = readFileSync(join(root, '..', 'assets/characters', name));
    const result = await request(assetURL(name));
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('content-type'), name.endsWith('.webp') ? 'image/webp' : 'video/webm');
    assert(original.equals(Buffer.from(await result.arrayBuffer())));
  }
  for (const name of ['../app/index.html', 'foo/../claude-chibi.webp', '%2e%2e%2fmain.mjs',
    'claude-chibi.webp?x=1', 'unknown.webp', 'claude-chibi.webp:foo', 'test\\file', '']) {
    assert.equal((await request(assetURL(name))).status, 404);
  }
  assert.equal((await request(page.replace('index.html', 'main.mjs'))).status, 404);
  const url = assetURL(files.at(-1));
  assert.equal((await request(url, null, 'POST')).status, 405);
  const head = await request(url, null, 'HEAD');
  assert.equal(head.body, null);
  const size = Number(head.headers.get('content-length'));
  const original = readFileSync(join(root, 'resources/characters', files.at(-1)));
  for (const [range, start, end] of [['0-63', 0, 63], ['-7', size - 7, size - 1],
    ['31-', 31, size - 1], ['1-99999999', 1, size - 1]]) {
    const result = await request(url, 'bytes=' + range);
    assert.equal(result.status, 206);
    assert.equal(result.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + size);
    assert(original.subarray(start, end + 1).equals(Buffer.from(await result.arrayBuffer())));
  }
  for (const range of ['-0', '-', '1-0', size + '-', '0-1,4-5', 'abc']) {
    const result = await request(url, 'bytes=' + range);
    assert.equal(result.status, 416);
    assert.equal(result.headers.get('content-range'), 'bytes */' + size);
  }
});

test('Panel config saves return conflicts and require explicit repair for missing permissions', async t => {
  const { env } = fixture();
  Object.assign(process.env, env);
  const { createTools } = await import('../tools.mjs');
  const { call, shutdown } = createTools();
  t.after(shutdown);
  const save = args => call('app_update_config', args);
  const expected = { codex: { sandbox: 'workspace-write' } };
  await save(expected);
  const { config } = (await save({ codex: { sandbox: 'read-only' }, expected })).structuredContent;
  const conflict = await save({ codex: { sandbox: 'danger-full-access' }, expected });
  assert.equal(conflict.isError, true);
  assert.deepEqual(conflict.structuredContent, { code: 'CONFIG_CONFLICT', config, configWarnings: [] });
  const file = join(env.PLUGIN_DATA, 'config.json');
  assert.deepEqual(JSON.parse(readFileSync(file)), config);
  delete config.codex.sandbox;
  writeFileSync(file, JSON.stringify(config));
  const blocked = await save({ grok: { effort: 'low' } });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.code, 'CONFIG_REPAIR_REQUIRED');
  assert.match(blocked.structuredContent.configWarnings[0], /codex\.sandbox/);
  assert.deepEqual(JSON.parse(readFileSync(file)), config);
  const repaired = await save({ repair: true });
  assert.deepEqual(repaired.structuredContent.config, blocked.structuredContent.config);
  assert.deepEqual(JSON.parse(readFileSync(file)), repaired.structuredContent.config);
});

test('Panel tools reject invalid inputs, preserve event IDs and chunk large details', async t => {
  const { env } = fixture();
  Object.assign(process.env, env);
  const { createTools } = await import('../tools.mjs');
  const { createStore } = await import('../app-lib/store.mjs');
  const { call, shutdown } = createTools();
  t.after(shutdown);
  for (const [name, args] of Object.entries({
    app_get_state: { limit: -1 }, app_refresh_quota: { probeClaude: 'false' },
    app_get_event_detail: { eventId: ' ' }, app_update_config: { ui: { theme: 'dark' } },
    app_dispatch_task: { role: 'unknown', prompt: 'test' }, app_dispatch_pipeline: { parallelDev: 1 },
    app_stop_run: {}, app_clear_logs: { force: true }
  })) {
    const error = await call(name, args);
    assert.equal(error.isError, true);
    assert.match(error.content[0].text, /^参数错误/);
  }
  assert.match((await call('app_get_asset')).content[0].text, /^未知工具/);
  const event = createStore().append({ type: 'agent.message', _run_id: 'large', _engine: 'codex',
    _role: 'backend', detail: '测试大小'.repeat(120000) });
  const state = await call('app_get_state');
  assert(Buffer.byteLength(JSON.stringify(state)) < 1024 ** 2);
  assert.equal(state.structuredContent.events[0].id, event.id);
  assert.equal(state.structuredContent.events[0].meta.detailDeferred, true);
  let offset = 0, json = '';
  do {
    const res = await call('app_get_event_detail', { eventId: event.id, offset });
    assert(Buffer.byteLength(JSON.stringify(res)) < 1024 ** 2);
    json += res.structuredContent.jsonChunk;
    offset = res.structuredContent.nextOffset;
  } while (offset !== null);
  assert.deepEqual(JSON.parse(json), event);
});
