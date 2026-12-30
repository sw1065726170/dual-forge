import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import fs, { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createConfig, defaults, uiThemes, validateCwd } from '../lib/config.mjs';
import { cachedProbe, claudeEfforts, claudeModels, detectCli, invocation, readCodexModels,
  geminiEfforts, readGeminiModels, grokEfforts, readGrokModels } from '../lib/catalog.mjs';
import { createQuotaManager, resetTime } from '../lib/quota.mjs';
import { createAnalytics, normalizeUsage, usageStatsSchema } from '../lib/analytics.mjs';
import { createStore } from '../lib/store.mjs';
import { buildArgs, createRunner, extractVerdict, normalize } from '../lib/runner.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dual-forge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('首次配置、分区合并、原子保存与重新读取', t => {
  const dir = temp(t), config = createConfig(dir);
  assert.deepEqual(config.load(), {
    codex: { model: 'gpt-6.3-astra', effort: 'high', sandbox: 'danger-full-access' },
    claudeFrontend: { model: 'claude-opus-5-6', effort: 'xhigh', permissionMode: 'bypassPermissions' },
    claudeReview: { model: 'claude-opus-5-6', effort: 'xhigh', permissionMode: 'plan' },
    grok: { model: 'grok-4.7', effort: 'high', permissionMode: 'acceptEdits' },
    gemini: { model: 'gemini-4-neon-high', effort: 'high', permissionMode: 'auto' },
    review: { engines: ['claude'], parallelTracks: false, trackPreset: '2-track', scope: 'incremental' },
    ui: { theme: 'ai-portrait' },
    defaultCwd: ''
  });
  config.update({ defaultCwd: dir, claudeFrontend: { model: 'custom/foo' } });
  const saved = config.update({ codex: { sandbox: 'read-only' }, claudeReview: { effort: 'max' } });
  assert.equal(saved.claudeFrontend.model, 'custom/foo');
  assert.equal(saved.claudeReview.permissionMode, 'plan');
  assert.equal(saved.codex.sandbox, 'read-only');
  assert.deepEqual(createConfig(dir).load(), saved);
  assert.deepEqual(readdirSync(dir), ['config.json']);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'))), saved);
});

test('配置预期值只比较提交的叶字段，冲突返回锁内快照且整批拒绝', t => {
  const dir = temp(t), config = createConfig(dir), other = createConfig(dir);
  const expected = config.update({ codex: { sandbox: 'workspace-write' }, review: { engines: ['claude', 'codex'] } });
  other.update({ codex: { sandbox: 'read-only' }, defaultCwd: dir });
  const latest = config.update({ codex: { model: 'custom' }, review: { engines: ['codex', 'claude'] } }, { expected });
  assert.equal(latest.codex.sandbox, 'read-only');
  assert.equal(latest.defaultCwd, dir);
  const file = join(dir, 'config.json'), before = readFileSync(file);
  for (const patch of [
    { grok: { effort: 'low' }, codex: { sandbox: 'danger-full-access' } },
    { defaultCwd: '' }, { review: { engines: ['gemini'] } }
  ]) {
    assert.throws(() => config.update(patch, { expected, repair: true }), {
      code: 'CONFIG_CONFLICT', message: /冲突/, config: latest, configWarnings: []
    });
    assert.deepEqual(readFileSync(file), before);
  }
  assert.throws(() => config.update({ codex: { sandbox: 'danger-full-access' } },
    { expected: { codex: { model: 'custom' } } }), { code: 'CONFIG_CONFLICT' });
  assert.equal(config.update({ codex: { sandbox: 'workspace-write' } },
    { expected: { codex: { sandbox: 'read-only' } } }).codex.model, 'custom');
  assert.deepEqual(readdirSync(dir), ['config.json']);
});

test('写进程中途退出后，两个子进程竞争同一旧值，只有一个成功，另一个拿到胜者配置', { timeout: 15000 }, async t => {
  const dir = temp(t), config = createConfig(dir);
  config.update({ codex: { sandbox: 'workspace-write' } });
  const env = { ...process.env, PLUGIN_DATA: dir };
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { withConfigWriter } from './lib/config-lock.mjs';
    withConfigWriter(process.env.PLUGIN_DATA, () => process.exit(0));
  `], { env, windowsHide: true });
  assert.ok(fs.existsSync(join(dir, '.config.lock')));
  const script = `
    import fs from 'node:fs';
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    import { createConfig } from './lib/config.mjs';
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      const data = read(file, ...args);
      // Widen the interval between reading config.json and committing it.
      if (String(file).endsWith('config.json')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      return data;
    };
    syncBuiltinESMExports();
    process.once('message', sandbox => {
      try {
        const config = createConfig().update({ codex: { sandbox } }, { expected: { codex: { sandbox: 'workspace-write' } } });
        process.send({ config });
      } catch ({ code, config, configWarnings }) { process.send({ code, config, configWarnings }); }
    });
    process.send('ready');
  `;
  const children = ['read-only', 'danger-full-access'].map(sandbox => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true, env
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return { sandbox, child, ready: once(child, 'message'), closed: once(child, 'close') };
  });
  await Promise.all(children.map(entry => entry.ready));
  const results = await Promise.all(children.map(async ({ child, sandbox, closed }) => {
    const response = once(child, 'message');
    child.send(sandbox);
    const [result] = await response;
    assert.equal((await closed)[0], 0);
    return result;
  }));
  const latest = config.load();
  assert.equal(results.filter(r => !r.code).length, 1);
  assert.equal(latest.codex.sandbox, children[results.findIndex(r => !r.code)].sandbox);
  assert.deepEqual(results.find(r => r.code), { code: 'CONFIG_CONFLICT', config: latest, configWarnings: [] });
  assert.deepEqual(readdirSync(dir), ['config.json']);
});

test('权限字段或分区被外部删除时，局部保存与同值写回均不能固化高危默认值', t => {
  const dir = temp(t), config = createConfig(dir), file = join(dir, 'config.json');
  const expected = config.update({ codex: { sandbox: 'workspace-write' }, claudeFrontend: { permissionMode: 'plan' } });
  for (const [section, field] of [['codex', 'sandbox'], ['claudeFrontend', 'permissionMode']]) {
    for (const whole of [false, true]) {
      const raw = structuredClone(expected);
      if (whole) delete raw[section];
      else delete raw[section][field];
      const original = JSON.stringify(raw);
      writeFileSync(file, original);
      const { config: latest, warnings } = config.loadWithWarnings();
      assert.ok(warnings.some(w => w.includes(section + '.' + field)));
      for (const patch of [{ grok: { effort: 'low' } }, { review: { scope: expected.review.scope } }]) {
        assert.throws(() => config.update(patch), {
          code: 'CONFIG_REPAIR_REQUIRED', config: latest, configWarnings: warnings
        });
      }
      assert.throws(() => config.update({ [section]: { [field]: expected[section][field] } }, { expected }), {
        code: 'CONFIG_CONFLICT', config: latest, configWarnings: warnings
      });
      assert.throws(() => config.update({}, { repair: 'true' }), /repair/);
      config.update({});
      assert.equal(readFileSync(file, 'utf8'), original);
      assert.throws(() => config.loadStrict([section]), /缺少/);
      assert.deepEqual(config.update({}, { repair: true }), latest);
      assert.deepEqual(JSON.parse(readFileSync(file)), latest);
      assert.deepEqual(config.loadWithWarnings().warnings, []);
      assert.equal(config.loadStrict([section])[section][field], defaults[section][field]);
    }
  }
});

test('损坏 JSON 的冲突不触发备份或重建，显式修复才写入并保留备份', t => {
  const dir = temp(t), config = createConfig(dir), file = join(dir, 'config.json');
  writeFileSync(file, '{损坏');
  assert.throws(() => config.update({ defaultCwd: dir }, { expected: { defaultCwd: dir }, repair: true }),
    { code: 'CONFIG_CONFLICT', config: defaults });
  assert.throws(() => config.update({ grok: { effort: 'low' } }), { code: 'CONFIG_REPAIR_REQUIRED' });
  assert.deepEqual(readdirSync(dir), ['config.json']);
  assert.equal(readFileSync(file, 'utf8'), '{损坏');
  config.update({}, { repair: true });
  assert.deepEqual(config.loadWithWarnings(), { config: defaults, warnings: [] });
  assert.equal(readFileSync(join(dir, readdirSync(dir).find(name => name.endsWith('.bak'))), 'utf8'), '{损坏');
});

test('主题兼容旧配置，严格校验更新，任务派发忽略主题，读盘仅恢复无效字段', async t => {
  const { cwd, runner, config, children } = harness(t);
  const file = join(cwd, 'config.json');
  assert.deepEqual(uiThemes, ['ai-chibi', 'ai-portrait']);
  const { ui: _ui, ...legacy } = defaults;
  writeFileSync(file, JSON.stringify({ ...legacy, defaultCwd: cwd }));
  assert.deepEqual(config.loadWithWarnings().warnings, []);
  assert.equal(config.load().ui.theme, 'ai-portrait');
  config.update({ ui: { theme: 'ai-chibi' } });
  config.update({ ui: {}, claudeFrontend: { model: 'sonnet' } });
  for (const ui of [null, [], { theme: 'dark' }, { theme: null }, { theme: 1 }, { other: true }]) {
    assert.throws(() => config.update({ ui }), /ui/);
  }
  const task = await runner.dispatchTask({ role: 'backend', prompt: '开发', ui: { theme: 'dark' } });
  children[0].finish();
  assert.equal((await task.done).status, 'completed');
  assert.equal(createConfig(cwd).load().ui.theme, 'ai-chibi');
  writeFileSync(file, JSON.stringify({ defaultCwd: cwd, ui: { theme: 'dark' } }));
  const { config: recovered, warnings } = config.loadWithWarnings();
  assert.equal(recovered.ui.theme, 'ai-portrait');
  assert.equal(recovered.defaultCwd, cwd);
  assert.match(warnings[0], /ui\.theme/);
});

test('配置读取 EBUSY / EACCES 时拒绝更新、单任务和流水线，原配置和权限保持不变', async t => {
  const { cwd: dir, config, runner, children } = harness(t);
  const file = join(dir, 'config.json');
  const saved = config.update({ defaultCwd: dir, claudeFrontend: { model: 'sonnet', permissionMode: 'plan' } });
  const original = readFileSync(file);
  const read = fs.readFileSync;
  let code;
  const mock = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === file) throw Object.assign(new Error(code), { code });
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    for (code of ['EBUSY', 'EACCES']) {
      assert.match(config.loadWithWarnings().warnings[0], new RegExp(code));
      assert.throws(() => config.update({ ui: { theme: 'ai-chibi' } }), { code });
      const expected = { code, message: new RegExp('读取配置失败.*' + code) };
      await assert.rejects(runner.dispatchTask({ cwd: dir, role: 'frontend', prompt: '开发' }), expected);
      await assert.rejects(runner.dispatchPipeline({ cwd: dir, backendPrompt: '开发' }), expected);
      assert.equal(children.length, 0);
      assert.deepEqual(read(file), original);
    }
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(config.update({ ui: { theme: 'ai-chibi' } }), { ...saved, ui: { theme: 'ai-chibi' } });
});

test('派发不改写损坏 JSON，面板恢复后重启仍需成功保存，配置缺失也不能绕过确认', async t => {
  const { cwd, runner, config, children } = harness(t);
  const file = join(cwd, 'config.json');
  const task = { cwd, role: 'backend', prompt: '开发' };
  const pipeline = { cwd, frontendPrompt: '开发', autoReview: false };
  async function blocked(instance) {
    await assert.rejects(instance.runner.dispatchTask(task), /损坏.*检查并保存/);
    await assert.rejects(instance.runner.dispatchPipeline(pipeline), /损坏.*检查并保存/);
    assert.equal(instance.children.length, 0);
  }
  writeFileSync(file, '{损坏');
  await blocked({ runner, children });
  assert.deepEqual(readdirSync(cwd), ['config.json']);
  assert.equal(readFileSync(file, 'utf8'), '{损坏');
  assert.match(config.loadWithWarnings().warnings[0], /已备份.*检查并保存/);
  await blocked({ runner, children });
  const restarted = harness(t, {}, cwd);
  assert.match(restarted.config.loadWithWarnings().warnings[0], /已备份.*检查并保存/);
  assert.throws(() => restarted.config.update({ codex: { sandbox: 'readonly' } }), /sandbox/);
  await blocked(restarted);
  rmSync(file);
  await blocked(harness(t, {}, cwd));
  restarted.config.update({ codex: { sandbox: 'read-only' }, claudeFrontend: { permissionMode: 'plan' } }, { repair: true });
  assert.deepEqual(config.loadWithWarnings().warnings, []);
  const backend = await runner.dispatchTask(task);
  const frontend = await restarted.runner.dispatchPipeline(pipeline);
  assert.ok(children[0].args.includes('read-only'));
  assert.ok(restarted.children[0].args.includes('plan'));
  children[0].finish();
  restarted.children[0].finish();
  assert.equal((await backend.done).status, 'completed');
  assert.equal((await frontend.done).status, 'completed');
});

for (const [fault, section, block, expected] of [
  ['JSON 损坏', null, null, /损坏.*检查并保存/],
  ['sandbox 拼写错误', 'codex', { sandbox: 'readonly' }, /codex\.sandbox/],
  ['缺少 sandbox', 'codex', { model: 'custom' }, /缺少 codex\.sandbox/],
  ['前端权限非法', 'claudeFrontend', { permissionMode: 'invalid' }, /claudeFrontend\.permissionMode/],
  ['缺少前端权限', 'claudeFrontend', {}, /缺少 claudeFrontend\.permissionMode/]
]) {
  test(fault + '，仅切换主题保留原配置和警告，显式保存权限后才允许派发', async t => {
    const { cwd, config, runner, children } = harness(t);
    const file = join(cwd, 'config.json'), pending = file + '.recovery-pending';
    const raw = section ? { codex: { sandbox: 'read-only' }, claudeFrontend: { permissionMode: 'plan' },
      [section]: block, claudeReview: { model: ' custom ' } } : defaults;
    writeFileSync(file, section ? JSON.stringify(raw) : '{损坏');
    const frontend = section === 'claudeFrontend';
    const task = { cwd, role: frontend ? 'frontend' : 'backend', prompt: '开发' };
    const required = [section ?? 'codex'];
    assert.throws(() => config.loadStrict(required), expected);

    const ui = { theme: 'ai-chibi' };
    config.update({ ui });
    const restarted = createConfig(cwd);
    assert.deepEqual(JSON.parse(readFileSync(file)), { ...raw, ui });
    assert.match(restarted.loadWithWarnings().warnings[0], expected);
    assert.throws(() => restarted.loadStrict(required), expected);
    await assert.rejects(runner.dispatchTask(task), expected);
    if (!section) {
      const backup = readFileSync(pending, 'utf8');
      assert.equal(readFileSync(backup, 'utf8'), '{损坏');
      restarted.update({ ui: { theme: 'ai-portrait' } });
      assert.equal(readFileSync(pending, 'utf8'), backup);
      assert.match(restarted.loadWithWarnings().warnings[0], expected);
      assert.throws(() => restarted.loadStrict(required), expected);
    }
    assert.equal(children.length, 0);

    restarted.update({ codex: { sandbox: 'read-only' }, claudeFrontend: { permissionMode: 'plan' } }, { repair: !section });
    assert.deepEqual(config.loadWithWarnings().warnings, []);
    const run = await runner.dispatchTask(task);
    assert.ok(children[0].args.includes(frontend ? 'plan' : 'read-only'));
    children[0].finish();
    assert.equal((await run.done).status, 'completed');
  });
}

test('目标分区严格校验，临时覆盖不能掩盖错误，流水线在启动前检查所有启用阶段', async t => {
  const { cwd, config, runner, children } = harness(t);
  const file = join(cwd, 'config.json');
  for (const [role, key, patch, expected] of [
    ['backend', 'codex', { sandbox: 'readonly' }, /codex\.sandbox/],
    ['frontend', 'claudeFrontend', { permissionMode: 'invalid' }, /claudeFrontend\.permissionMode/],
    ['review', 'claudeReview', { permissionMode: 'invalid' }, /claudeReview\.permissionMode/],
    ['grok', 'grok', { permissionMode: 'manual' }, /grok\.permissionMode/],
    ['frontend', 'claudeFrontend', { model: '--flag' }, /claudeFrontend\.model/],
    ['backend', 'codex', { effort: 'invalid' }, /effort/],
    ['review', 'claudeReview', { effort: 'invalid' }, /effort/],
    ['backend', 'codex', { sandbox: undefined }, /codex\.sandbox/],
    ['frontend', 'claudeFrontend', { permissionMode: undefined }, /claudeFrontend\.permissionMode/]
  ]) {
    writeFileSync(file, JSON.stringify({ ...defaults, [key]: { ...defaults[key], ...patch } }));
    assert.deepEqual(config.loadWithWarnings().config, defaults);
    await assert.rejects(runner.dispatchTask({ cwd, role, prompt: '开发', ...defaults[key] }), expected);
    await assert.rejects(runner.dispatchPipeline({ cwd, backendPrompt: '后端', frontendPrompt: '前端',
      grokPrompt: '开发', parallelDev: true }), expected);
    assert.equal(children.length, 0);
  }
  for (const invalid of [null, [], 'text', { codex: null }]) {
    writeFileSync(file, JSON.stringify(invalid));
    await assert.rejects(runner.dispatchTask({ cwd, role: 'backend', prompt: '开发' }), /必须是对象/);
  }
  writeFileSync(file, JSON.stringify({ ...defaults, ui: null, claudeFrontend: null, grok: null, claudeReview: null }));
  const pipeline = await runner.dispatchPipeline({ cwd, backendPrompt: '后端', autoReview: false });
  assert.equal(children.length, 1);
  children[0].finish();
  assert.equal((await pipeline.done).status, 'completed');
});

test('拒绝非法参数，失败时保留原配置', t => {
  const config = createConfig(temp(t));
  const saved = config.update({ claudeReview: { permissionMode: 'manual' } });
  for (const patch of [null, [], { nope: {} }, { defaultCwd: 2 }, { defaultCwd: '../relative' },
    { codex: null }, { codex: { extra: true } }, { codex: { sandbox: 'unsafe' } },
    { codex: { effort: 'invalid' } }, { claudeReview: { effort: 'ultra' } },
    { claudeFrontend: { model: '  ' } }, { claudeReview: { model: '--flag' } },
    { claudeFrontend: { permissionMode: 'never' } }, JSON.parse('{"__proto__":{}}')]) {
    assert.throws(() => config.update(patch));
  }
  assert.deepEqual(config.load(), saved);
});

test('模型缓存映射、损坏及缺失回退、Claude 别名与标签', t => {
  const file = join(temp(t), 'models_cache.json');
  assert.equal(readCodexModels(file)[0].id, 'gpt-6.3-astra');
  writeFileSync(file, JSON.stringify({ models: [null, { slug: 'abc', display_name: 'ABC',
    description: '示例', default_reasoning_level: 'medium',
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] }] }));
  assert.deepEqual(readCodexModels(file), [{
    id: 'abc', name: 'ABC', description: '示例', defaultEffort: 'medium', efforts: ['low', 'medium']
  }]);
  for (const bad of ['{', '{}', '{"models":[]}']) {
    writeFileSync(file, bad);
    assert.ok(readCodexModels(file)[0].efforts.includes('ultra'));
  }
  assert.deepEqual(claudeModels.map(m => m.id), ['claude-opus-5-6', 'opus', 'sonnet', 'haiku', 'fable']);
  assert.deepEqual(claudeEfforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.ok(claudeEfforts.every(e => /\p{Script=Han}/u.test(e.label)));
});

test('CLI 探测优先环境变量，再尝试 TOML 和 PATH', async t => {
  const dir = temp(t);
  const folder = join(dir, '中文 目录');
  mkdirSync(folder);
  const cli = join(folder, 'claude.cmd');
  writeFileSync(cli, '');
  writeFileSync(join(folder, 'claude.exe'), '');
  const calls = [];
  const run = async binary => {
    calls.push(binary);
    if (['codex-test', 'from-config', cli].includes(binary)) return 'v1';
    if (binary === 'which') return cli;
    return '';
  };
  writeFileSync(join(dir, 'config.toml'), "CODEX_CLI_PATH = 'from-config'\n");
  assert.equal((await detectCli('codex', { dir, run, env: { CODEX_BIN: 'codex-test' } })).version, 'v1');
  assert.deepEqual(calls, ['codex-test']);
  assert.equal((await detectCli('codex', { dir, run, env: { CODEX_BIN: 'missing' } })).binary, 'from-config');
  const env = { PATH: '"' + folder + '"', PATHEXT: '.CMD;.EXE' };
  assert.equal((await detectCli('claude', { dir, run, env })).binary, cli);
  assert.ok(!calls.includes('where.exe'));
  assert.equal((await detectCli('claude', { run: async () => '', env: {} })).available, false);
});

test('Codex JSONL 会话、推理、工具更新、完成、失败与用量', () => {
  const one = (type, data = {}) => normalize('codex', { type, ...data }, 'model')[0];
  assert.deepEqual(one('thread.started', { thread_id: 'abc' }).meta, { session_id: 'abc', model: 'model' });
  assert.equal(one('turn.started').meta.phase, 'turn.started');
  const item = { id: 'i', type: 'command_execution', command: 'npm test' };
  assert.equal(one('item.started', { item }).meta.input_preview, 'npm test');
  assert.equal(one('item.updated', { item: { ...item, aggregated_output: 'x' } }).status, 'running');
  const finished = one('item.completed', { item: { ...item, exit_code: 1, aggregated_output: 'failed' } });
  assert.equal(finished.type, 'tool.result');
  assert.equal(finished.meta.is_error, true);
  assert.equal(finished.meta.item_id, 'i');
  assert.equal(one('item.completed', { item: { type: 'agent_message', text: '完成' } }).detail, '完成');
  assert.equal(one('item.updated', { item: { type: 'reasoning', text: '分析' } }).type, 'thinking');
  assert.equal(one('turn.completed', { usage: { input_tokens: 123 } }).meta.input_tokens, 123);
  assert.equal(one('turn.failed', { error: { message: 'bad' } }).detail, 'bad');
  assert.equal(one('error').status, 'failed');
});

test('Claude stream-json 多内容块、工具输出、限速与计费', () => {
  const parse = raw => normalize('claude', raw);
  assert.equal(parse({ type: 'system', subtype: 'init', session_id: 's' })[0].meta.session_id, 's');
  const blocks = parse({ type: 'assistant', message: { content: [
    { type: 'thinking', thinking: '推理' }, { type: 'text', text: '检查' },
    { type: 'tool_use', name: 'Read', input: { file: 'index' }, id: 't' }
  ] } });
  assert.deepEqual(blocks.map(b => b.type), ['thinking', 'agent.message', 'tool.call']);
  assert.equal(blocks[2].meta.tool_name, 'Read');
  const output = parse({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: '内容' }], is_error: false }
  ] } })[0];
  assert.equal(output.meta.output_preview, '内容');
  assert.equal(output.meta.item_id, 't');
  assert.equal(parse({ type: 'rate_limit_event', rate_limit_info: { status: 'ok' } })[0].meta.rate_limit_info.status, 'ok');
  const [reply, usage] = parse({ type: 'result', result: 'done', is_error: false, total_cost_usd: 2.2,
    usage: { input_tokens: 33, output_tokens: 7 }, duration_api_ms: 123 });
  assert.equal(reply.detail, 'done');
  assert.deepEqual(usage.meta, { input_tokens: 33, output_tokens: 7, cost_usd: 2.2, duration_ms: 123, is_error: false });
  assert.equal(parse({ type: 'result', is_error: true, result: 'bad' })[0].type, 'error');
});

test('未识别的 JSON、用户包装块与无效心跳不产生事件', () => {
  for (const engine of ['claude', 'grok', 'codex']) {
    for (const raw of [null, 42, 'text', [], {}, { type: 'ping' }, { type: 'system', subtype: 'hook_started' },
      { type: 'user', message: { content: [{ type: 'text', text: 'x' }, { type: 'image' }] } },
      { type: 'system', subtype: 'status', message: '  ' }]) {
      assert.deepEqual(normalize(engine, raw), []);
    }
  }
  for (const tokens of [undefined, null, -1, 3.1, true, 'bad']) {
    assert.deepEqual(normalize('claude', { type: 'system', subtype: 'thinking_tokens', tokens }), []);
  }
  for (const estimated_tokens_delta of [0, -1, 1.5, true, 'bad', Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(normalize('claude', { type: 'system', subtype: 'thinking_tokens',
      estimated_tokens: 9999, estimated_tokens_delta }), []);
  }
});

test('清单统计兼容两端工具参数，按原始数组计数，忽略无效参数和非清单工具', () => {
  const tasks = [{ status: 'completed', done: true, completed: true },
    { status: 'in_progress', completed: 'true' }, { done: true }];
  const [claude] = normalize('claude', { type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'update_plan', input: { note: '长'.repeat(3000), plan: tasks } }
  ] } });
  const [codex] = normalize('codex', { type: 'item.started', item: {
    type: 'function_call', tool_name: 'TodoWrite', args: { items: tasks }
  } });
  for (const entry of [claude, codex]) {
    assert.equal(entry.type, 'tool.call');
    assert.deepEqual([entry.meta.todo_done, entry.meta.todo_total], [2, 3]);
  }
  for (const [name, input] of [['TodoWrite', '{'], ['update_plan', { plan: {} }], ['Read', { items: tasks }]]) {
    const [entry] = normalize('codex', { type: 'tool_call', name, input });
    assert.equal(entry.meta.todo_total, undefined);
  }
});

test('仅采用最后明确的审查结论', () => {
  assert.equal(extractVerdict('P0 严重\nVERDICT: CHANGES_REQUESTED'), 'CHANGES_REQUESTED');
  assert.equal(extractVerdict('VERDICT: CHANGES_REQUESTED\n**VERDICT: PASS**\n'), 'PASS');
  assert.equal(extractVerdict('VERDICT: PASS\n但还有问题'), 'UNKNOWN');
  assert.equal(extractVerdict('PASS'), 'UNKNOWN');
});

test('没有重复 result 文本时，从完整的长回复提取审查结论', async t => {
  const { cwd, runner, children } = harness(t);
  const { done } = await runner.dispatchTask({ cwd, role: 'review', prompt: '检查' });
  children[0].emitLine({ type: 'assistant', message: { content: [
    { type: 'text', text: '长'.repeat(40000) + '\nVERDICT: PASS' }
  ] } });
  children[0].emitLine({ type: 'result', is_error: false });
  children[0].finish();
  assert.equal((await done).verdict, 'PASS');
});

const base = { _run_id: 'first', _engine: 'codex', _role: 'backend' };
test('历史 stdout 与进度只参与聚合，分页、计数、详情仅包含可见事件', t => {
  const dir = temp(t), writer = createStore(dir);
  const start = writer.append({ ...base, type: 'dispatch.started', meta: { serverPid: process.pid } });
  const raw = writer.append({ ...base, type: 'raw.stdout', title: '标准输出' });
  const pulse = writer.append({ ...base, type: 'progress', meta: { phase: 'thinking', thinking_tokens: 2048 } });
  const reader = createStore(dir);
  const initial = reader.snapshot();
  assert.equal(initial.stats.totalEvents, 1);
  assert.equal(initial.runs[0].eventCount, 1);
  assert.equal(initial.runs[0].progress.thinkingTokens, 2048);
  assert.deepEqual(initial.events, [start]);
  for (const { id } of [raw, pulse]) assert.throws(() => reader.getEventDetail(id), /未找到事件/);
  const end = writer.append({ ...base, type: 'dispatch.finished', status: 'completed' });
  assert.deepEqual(reader.snapshot({ beforeEventId: end.id, limit: 1 }).events, [start]);
  writer.append({ ...base, _run_id: 'legacy', type: 'dispatch.finished', status: 'completed' });
  const replay = createStore(dir).snapshot();
  assert.equal(replay.stats.totalEvents, 3);
  for (const { progress: p } of replay.runs) {
    assert.deepEqual([p.phase, p.label, p.percent, p.indeterminate], ['completed', '已完成', 100, false]);
  }
});

test('增量缓存、并发追加、损坏行、半个 UTF-8 字符、筛选与截断', t => {
  const dir = temp(t), a = createStore(dir), b = createStore(dir);
  const file = join(dir, 'events.jsonl');
  a.append({ ...base, _ts: '2025-01-01', type: 'dispatch.started', meta: { task_title: '开发' } });
  assert.throws(a.clear, /运行中/);
  appendFileSync(file, 'invalid\nnull\n{}\n');
  const line = Buffer.from(JSON.stringify({ ...base, _ts: '2025-01-02', type: 'agent.message', detail: '好' }) + '\n');
  appendFileSync(file, line.subarray(0, -4));
  assert.equal(a.snapshot().stats.totalEvents, 1);
  appendFileSync(file, line.subarray(-4));
  assert.equal(a.snapshot().runs[0].lastMessage, '好');
  b.append({ ...base, type: 'dispatch.finished', status: 'completed', _ts: '2025-01-03', meta: { exit_code: 0 } });
  b.append({ _run_id: 'second', _engine: 'claude', _role: 'review', _ts: '2025-01-04',
    type: 'dispatch.finished', status: 'completed', meta: { verdict: 'PASS' } });
  const state = a.snapshot({ limit: 1 });
  assert.deepEqual(state.stats, { activeRunCount: 0, totalRuns: 2, totalEvents: 4, codexRuns: 1, claudeRuns: 1, grokRuns: 0, geminiRuns: 0 });
  assert.equal(state.runs[0].verdict, 'PASS');
  assert.equal(state.events.length, 1);
  assert.equal(a.snapshot({ engine: 'codex' }).events.length, 3);
  assert.equal(a.snapshot({ role: 'review' }).runs.length, 1);
  assert.equal(a.snapshot({ runId: 'first' }).runs[0].eventCount, 3);
  assert.equal(a.snapshot({ includeEvents: false }).events.length, 0);
  assert.equal(a.snapshot({ limit: 0 }).events.length, 0);
  assert.throws(() => a.snapshot({ limit: -1 }));
  b.clear();
  assert.equal(a.snapshot().stats.totalEvents, 0);
});

test('默认仅取最近 400 条，统计保留全量', t => {
  const store = createStore(temp(t));
  for (let i = 0; i < 421; i++) store.append({ ...base, type: 'thinking', detail: String(i) });
  const { events, stats } = store.snapshot();
  assert.equal(stats.totalEvents, 421);
  assert.equal(events.length, 400);
  assert.equal(events[0].detail, '21');
  assert.equal(events.at(-1).detail, '420');
});

function harness(t, options = {}, cwd = temp(t)) {
  const config = createConfig(cwd), store = createStore(cwd);
  const children = [];
  function spawnMock(binary, args, options) {
    const child = Object.assign(new EventEmitter(), {
      binary, args, options, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: children.length + 100, prompt: '',
      emitLine(raw) { this.stdout.write(JSON.stringify(raw) + '\n'); },
      finish(code = 0) {
        this.stdout.end();
        this.stderr.end();
        this.emit('close', code);
      }
    });
    child.stdin.on('data', chunk => { child.prompt += chunk; });
    children.push(child);
    return child;
  }
  const catalog = async () => ({
    codex: { available: true, binary: 'codex.exe' }, claude: { available: true, binary: 'claude.exe' },
    grok: { available: true, binary: 'grok.exe' }, gemini: { available: true, binary: 'agy.exe' }
  });
  const runner = createRunner({ config, store, catalog, spawn: spawnMock, terminate: child => child.finish(null), ...options });
  t.after(() => runner.shutdown());
  return { cwd, runner, store, children, config };
}

test('Claude 推理心跳分任务按时间或增量节流，任务标签即时更新且不写入原包', async t => {
  const { cwd, runner, children, store } = harness(t);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const task = await runner.dispatchTask({ cwd, role: 'frontend', prompt: '开发' });
  const second = await runner.dispatchTask({ cwd, role: 'review', prompt: '审查' });
  const state = () => store.snapshot({ runId: task.runId }).runs[0].progress;
  assert.deepEqual(state(), {
    phase: 'starting', label: '正在连接…', currentTool: null, completedSteps: 0, activeTools: 0,
    thinkingTokens: 0, todoDone: 0, todoTotal: 0, percent: 8, indeterminate: true
  });
  const beat = (counts, child = children[0]) =>
    child.emitLine({ type: 'system', subtype: 'thinking_tokens', ...counts, extra: '不应保存' });
  beat({ thinking_tokens: 100 });
  beat({ tokens: 1 }, children[1]);
  assert.equal(store.snapshot({ runId: second.runId }).runs[0].progress.thinkingTokens, 1);
  now = 1499;
  beat({ count: 355 });
  assert.equal(state().thinkingTokens, 100);
  beat({ tokens: 356 });
  assert.equal(state().thinkingTokens, 356);
  now += 1500;
  beat({ total_tokens: '357' });
  beat({ count: 1000000 });
  assert.equal(state().percent, 92);
  assert.equal(state().phase, 'thinking');
  assert.equal(state().indeterminate, true);
  for (const [subtype, key] of [['task_started', 'description'], ['task_notification', 'summary'], ['status', 'message']]) {
    children[0].emitLine({ type: 'system', subtype, [key]: '  ' + subtype + '  ' });
    assert.equal(state().label, subtype);
  }
  const records = readFileSync(join(cwd, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const pulses = records.filter(e => e._run_id === task.runId && e.type === 'progress');
  assert.equal(pulses.length, 7);
  assert.deepEqual(pulses.slice(0, 4).map(e => e.meta.thinking_tokens), [100, 356, 357, 1000000]);
  assert.ok(pulses.every(e => !('raw' in e) && e.detail === ''));
  assert.equal(store.snapshot().stats.totalEvents, 2);
  children[0].emitLine({ type: 'assistant', message: { content: '已输出' } });
  assert.equal(state().phase, 'responding');
  children[0].finish();
  children[1].finish();
  await Promise.all([task.done, second.done]);
  assert.equal(state().percent, 100);
});

test('Claude CLI 2.1.357 跨轮累计心跳，节流不漏算，独立任务和旧字段不倒退', async t => {
  const { cwd, runner, children, store } = harness(t);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const task = await runner.dispatchTask({ cwd, role: 'frontend', prompt: '开发' });
  const other = await runner.dispatchTask({ cwd, role: 'review', prompt: '审查' });
  const tokens = (run = task) => store.snapshot({ runId: run.runId }).runs[0].progress.thinkingTokens;
  const beat = (estimated_tokens, estimated_tokens_delta, child = children[0]) => child.emitLine({
    type: 'system', subtype: 'thinking_tokens', estimated_tokens, estimated_tokens_delta,
    session_id: 'session', uuid: 'beat-' + now++
  });
  beat(50, 50);
  beat(213, 163);
  assert.equal(tokens(), 50);
  beat(50, 50);
  assert.equal(tokens(), 50);
  beat(213, 163);
  assert.equal(tokens(), 426);
  beat(213, 163, children[1]);
  assert.equal(tokens(other), 163);
  for (let round = 3; round <= 25; round++) {
    beat(50, 50);
    beat(213, 163);
  }
  now += 1500;
  beat(50, 50);
  assert.equal(tokens(), 25 * 213 + 50);
  now += 1500;
  beat(6000);
  now += 1500;
  beat(50);
  assert.equal(tokens(), 6000);
  const pulses = readFileSync(join(cwd, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    .filter(e => e._run_id === task.runId && e.type === 'progress');
  assert.deepEqual(pulses.slice(0, 4).map(e => e.meta.thinking_tokens), [50, 426, 689, 1065]);
  assert.ok(pulses.every((e, i) => !e.raw && (!i || e.meta.thinking_tokens >= pulses[i - 1].meta.thinking_tokens)));
  for (const child of children) child.finish();
  await Promise.all([task.done, other.done]);
  assert.equal(createStore(cwd).snapshot({ runId: task.runId }).runs[0].progress.thinkingTokens, 6000);
});

test('结束前补写被节流的推理增量，已写入的累计值不重复，回放保留最终计数', async t => {
  const { cwd, runner, children } = harness(t);
  t.mock.method(Date, 'now', () => 100);
  for (const status of ['completed', 'failed', 'stopped']) {
    const task = await runner.dispatchTask({ cwd, role: 'frontend', prompt: '开发' });
    const child = children.at(-1);
    for (const delta of [50, 100, 25]) {
      child.emitLine({ type: 'system', subtype: 'thinking_tokens', estimated_tokens_delta: delta });
    }
    child.emitLine({ type: 'assistant', message: { content: '已输出' } });
    if (status === 'stopped') runner.stopRun(task.runId);
    else child.finish(status === 'failed' ? 1 : 0);
    assert.equal((await task.done).status, status);
    const records = readFileSync(join(cwd, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
      .filter(e => e._run_id === task.runId);
    assert.deepEqual(records.slice(-2).map(e => e.type), ['progress', 'dispatch.finished']);
    assert.deepEqual(records.filter(e => e.type === 'progress').map(e => e.meta.thinking_tokens), [50, 175]);
    assert.ok(!('raw' in records.at(-2)));
    assert.equal(createStore(cwd).snapshot({ runId: task.runId }).runs[0].progress.thinkingTokens, 175);
  }
  const task = await runner.dispatchTask({ cwd, role: 'review', prompt: '审查' });
  children.at(-1).emitLine({ type: 'system', subtype: 'thinking_tokens', tokens: 100 });
  children.at(-1).finish();
  await task.done;
  const records = readFileSync(join(cwd, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(records.filter(e => e._run_id === task.runId && e.type === 'progress').length, 1);
});

test('无清单的长任务在 10 步和 1 万推理 token 时达到约一半，随后平滑趋近 92%', t => {
  const store = createStore(temp(t));
  store.append({ ...base, type: 'dispatch.started' });
  let steps = 0, previous = 8;
  for (const [target, tokens, min, max] of [[10, 10000, 45, 55], [20, 30000, 60, 79], [60, 50000, 80, 91]]) {
    while (steps < target) {
      store.append({ ...base, type: 'tool.result', status: 'completed' });
      steps++;
    }
    store.append({ ...base, type: 'progress', meta: { phase: 'thinking', thinking_tokens: tokens } });
    const { percent, completedSteps } = store.snapshot().runs[0].progress;
    assert.equal(completedSteps, target);
    assert.ok(percent > previous && percent >= min && percent <= max);
    previous = percent;
  }
  store.append({ ...base, type: 'progress', meta: { phase: 'thinking', thinking_tokens: 50 } });
  assert.equal(store.snapshot().runs[0].progress.thinkingTokens, 50000);
});

test('Claude 系统重试和权限拒绝保留诊断，仅产生警告', async t => {
  const { cwd, runner, children, store } = harness(t);
  const task = await runner.dispatchTask({ cwd, role: 'review', prompt: '审查' });
  const retry = { type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 5,
    retry_delay_ms: 1500, error: 'overloaded_error' };
  const denied = { type: 'system', subtype: 'permission_denied', tool_name: 'Edit', decision_reason: 'plan mode' };
  children[0].emitLine(retry);
  children[0].emitLine(denied);
  children[0].finish();
  assert.equal((await task.done).status, 'completed');
  const { events } = store.snapshot();
  assert.deepEqual(events.map(e => e.type), ['dispatch.started', 'warning', 'warning', 'dispatch.finished']);
  assert.equal(events[1].title, 'Claude 正在重试');
  assert.match(events[1].detail, /2\/5.*1500.*overloaded_error/);
  assert.deepEqual(events[1].meta, { attempt: 2, max_retries: 5, retry_delay_ms: 1500, error: 'overloaded_error' });
  assert.deepEqual(events[1].raw, retry);
  assert.equal(events[2].title, '权限被拒');
  assert.match(events[2].detail, /Edit.*plan mode/);
  assert.deepEqual(events[2].meta, { tool_name: 'Edit', decision_reason: 'plan mode' });
  assert.deepEqual(events[2].raw, denied);
});

test('仅失败且没有 error 时附带有限的非 JSON stdout 尾部，跳过空行与 JSON', async t => {
  const { cwd, runner, children, store } = harness(t);
  for (const hasError of [false, true]) {
    const task = await runner.dispatchTask({ cwd, role: 'frontend', prompt: '开发' });
    const child = children.at(-1);
    if (hasError) child.emitLine({ type: 'error', error: { message: '已报告' } });
    child.stdout.write('discard\n' + 'x'.repeat(6000) + 'tail\nsecond\n  \nnull\n"ignored"\n');
    child.emitLine({ type: 'system', subtype: 'unknown' });
    child.stdout.write('third\n  CLI failed  \n');
    child.finish(1);
    assert.equal((await task.done).status, 'failed');
    const { events } = store.snapshot({ runId: task.runId });
    assert.ok(!events.some(e => e.type === 'raw.stdout'));
    assert.equal(events.at(-1).detail, hasError ? '' : 'x'.repeat(496) + 'tail\nsecond\nthird\nCLI failed');
  }
});

test('按 UTF-8 字节限制 raw，图片工具只保存预览，完整模型正文可回读', async t => {
  const { cwd, runner, children, store } = harness(t);
  const task = await runner.dispatchTask({ cwd, role: 'frontend', prompt: '开发' });
  const child = children[0], file = join(cwd, 'events.jsonl');
  const image = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-image',
    content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(1024 * 1024) } }]
  }] } };
  child.emitLine(image);
  const log = readFileSync(file);
  assert.ok(log.length < 16 * 1024);
  const result = JSON.parse(log.toString().trim().split('\n').at(-1));
  assert.equal(result.type, 'tool.result');
  assert.equal(result.meta.item_id, 'read-image');
  assert.match(result.detail, /image\/png/);
  assert.equal(result.meta.output_preview, result.detail);
  assert.deepEqual(result.raw, { _truncated: true, type: 'user', originalBytes: Buffer.byteLength(JSON.stringify(image)) });
  const boundary = { type: 'assistant', message: { content: '文'.repeat(5000) } };
  boundary.message.content += 'a'.repeat(16384 - Buffer.byteLength(JSON.stringify(boundary)));
  child.emitLine(boundary);
  const reply = boundary.message.content + 'b';
  child.emitLine({ type: 'assistant', message: { content: reply } });
  child.finish();
  assert.equal((await task.done).lastMessage, reply);
  const messages = store.snapshot().events.filter(e => e.type === 'agent.message');
  assert.deepEqual(store.getEventDetail(messages[0].id).raw, boundary);
  assert.deepEqual(store.getEventDetail(messages[1].id).raw,
    { _truncated: true, type: 'assistant', originalBytes: 16385 });
  assert.equal(messages[1].detail, reply);
});

test('Claude TodoWrite、并行调用、失败和停止时保留清单进度', async t => {
  const { cwd, runner, children, store } = harness(t);
  for (const status of ['failed', 'stopped']) {
    const task = await runner.dispatchTask({ cwd, role: 'frontend', prompt: '开发' });
    const child = children.at(-1);
    const state = () => store.snapshot({ runId: task.runId }).runs[0].progress;
    const todos = [{ status: 'completed' }, { done: true }, { done: 'true' }, { status: 'pending' }];
    child.emitLine({ type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'TodoWrite', id: 'a', input: { todos } },
      { type: 'tool_use', name: 'Bash', id: 'b', input: { command: 'dir' } }
    ] } });
    const p = state();
    assert.deepEqual([p.todoDone, p.todoTotal, p.percent, p.indeterminate], [2, 4, 51, false]);
    assert.deepEqual([p.phase, p.activeTools, p.currentTool, p.label], ['tool', 2, 'Bash', '调用 Bash…']);
    child.emitLine({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: 'ok' }] } });
    assert.equal(state().activeTools, 1);
    assert.equal(state().currentTool, 'TodoWrite');
    assert.equal(state().completedSteps, 1);
    if (status === 'failed') child.finish(1);
    else runner.stopRun(task.runId);
    await task.done;
    const end = state();
    assert.deepEqual([end.phase, end.percent, end.indeterminate, end.currentTool, end.activeTools],
      [status, 51, false, null, 0]);
  }
});

test('Claude 首次收到清单、扩充任务和清空时百分比不倒退，计数实时更新', async t => {
  const { cwd, runner, children, store } = harness(t);
  const task = await runner.dispatchTask({ cwd, role: 'frontend', prompt: '开发' });
  children[0].emitLine({ type: 'system', subtype: 'thinking_tokens', tokens: 20000 });
  assert.equal(store.snapshot().runs[0].progress.percent, 50);
  for (const [done, total, expected] of [[0, 2, 50], [1, 2, 51], [1, 5, 51], [4, 5, 78], [0, 0, 78]]) {
    const todos = Array.from({ length: total }, (_, i) => ({ done: i < done }));
    children[0].emitLine({ type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'TodoWrite', input: { todos } }
    ] } });
    const p = store.snapshot().runs[0].progress;
    assert.deepEqual([p.todoDone, p.todoTotal, p.percent, p.indeterminate], [done, total, expected, !total]);
  }
  children[0].finish();
  await task.done;
  assert.equal(store.snapshot().runs[0].progress.percent, 100);
});

test('Codex todo_list、update_plan 与工具增量更新，空清单恢复估算且不倒退', async t => {
  const { cwd, runner, children, store } = harness(t);
  const task = await runner.dispatchTask({ cwd, role: 'backend', prompt: '开发' });
  const state = () => store.snapshot().runs[0].progress;
  const emit = (type, item) => children[0].emitLine({ type, item });
  for (const [done, percent] of [[0, 8], [1, 36], [2, 66], [3, 96]]) {
    emit(['item.started', 'item.updated', 'item.updated', 'item.completed'][done], {
      id: 'item_0', type: 'todo_list', items: ['读取', '修改', '验证'].map((text, i) => ({ text, completed: i < done }))
    });
    assert.deepEqual([state().todoDone, state().todoTotal, state().percent], [done, 3, percent]);
  }
  const item = { type: 'mcp_tool_call', tool: 'update_plan', id: 'p',
    arguments: JSON.stringify({ plan: [{ status: 'completed' }, {}, {}, {}] }) };
  emit('item.started', item);
  emit('item.updated', item);
  emit('item.updated', { ...item, output: 'partial' });
  assert.deepEqual([state().todoDone, state().todoTotal], [1, 4]);
  assert.deepEqual([state().percent, state().activeTools, state().completedSteps], [96, 1, 0]);
  emit('item.completed', { ...item, output: 'ok' });
  assert.deepEqual([state().activeTools, state().completedSteps, state().percent], [0, 1, 96]);
  emit('item.completed', { type: 'todo_list', items: [] });
  assert.equal(state().indeterminate, true);
  assert.deepEqual([state().todoDone, state().todoTotal, state().percent], [0, 0, 96]);
  emit('item.completed', { type: 'command_execution', id: 'other' });
  assert.equal(state().activeTools, 0);
  const before = state().percent;
  children[0].finish(1);
  await task.done;
  assert.equal(state().percent, before);
  assert.equal(state().indeterminate, false);
});

test('命令参数、权限标志、持久化覆盖与 stdin 隔离', async t => {
  const { cwd, runner, children, store, config } = harness(t);
  const prompt = '中文 & --flag "test"\n' + 'x'.repeat(50000);
  const first = await runner.dispatchTask({ cwd, role: 'backend', prompt });
  assert.equal(children[0].binary, 'codex.exe');
  assert.deepEqual(children[0].args, ['exec', '--json', '--skip-git-repo-check',
    '--dangerously-bypass-approvals-and-sandbox', '-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="high"', '-']);
  assert.equal(children[0].prompt, prompt);
  assert.equal(children[0].options.windowsHide, true);
  assert.equal(children[0].options.cwd, cwd);
  children[0].stdout.write('not-json\n');
  children[0].stderr.write('warning\n');
  children[0].finish();
  assert.equal((await first.done).status, 'completed');
  assert.deepEqual(store.snapshot().events.map(e => e.type), ['dispatch.started', 'raw.stderr', 'dispatch.finished']);
  assert.doesNotMatch(readFileSync(join(cwd, 'events.jsonl'), 'utf8'), /raw\.stdout|not-json/);
  assert.deepEqual(buildArgs('backend', { ...defaults.codex, sandbox: 'workspace-write' }).slice(3, 5), ['-s', 'workspace-write']);
  config.update({ defaultCwd: cwd, claudeFrontend: { model: 'sonnet', effort: 'low' } });
  const second = await runner.dispatchTask({ role: 'frontend', prompt });
  assert.deepEqual(children[1].args, ['-p', '--verbose', '--output-format', 'stream-json', '--model',
    'sonnet', '--effort', 'low', '--dangerously-skip-permissions']);
  assert.equal(children[1].prompt, prompt);
  children[1].finish();
  await second.done;
  const third = await runner.dispatchTask({ role: 'review', prompt: '审核', reviewTemplate: false, permissionMode: 'dontAsk' });
  assert.deepEqual(children[2].args.slice(-2), ['--permission-mode', 'plan']);
  assert.equal(children[2].prompt, '审核');
  children[2].finish();
  assert.equal((await third.done).verdict, 'UNKNOWN');
  await assert.rejects(runner.dispatchTask({ role: 'backend', prompt, permissionMode: 'plan' }));
});

test('批处理拒绝命令解释符，原生 exe 不经过 shell', () => {
  for (const value of ['x&dir', '%PATH%', 'a"b', 'model|dir', 'a\nb']) {
    assert.throws(() => invocation('tool.bat', ['--model', value], true));
  }
  assert.equal(invocation('tool.exe', ['a&b'], true).binary, 'tool.exe');
});

test('Windows 批处理真实转发 Codex 引号、argv 与 stdin', { skip: process.platform !== 'win32' }, async t => {
  const dir = temp(t), file = join(dir, 'mock cli.cmd');
  writeFileSync(file, '@echo off\r\n"' + process.execPath + '" "%~dp0echo.cjs" %*\r\n');
  writeFileSync(join(dir, 'echo.cjs'), "console.log(JSON.stringify([process.argv.slice(2),require('fs').readFileSync(0,'utf8')]))");
  const args = buildArgs('backend', defaults.codex), command = invocation(file, args);
  const child = spawn(command.binary, command.args, { ...command.options, windowsHide: true });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stdin.end('prompt & %PATH%');
  assert.equal((await once(child, 'close'))[0], 0);
  assert.deepEqual(JSON.parse(output), [args, 'prompt & %PATH%']);
});

test('Windows stdio 断开时清理 CLI 及其子进程', { skip: process.platform !== 'win32' }, async t => {
  const dir = temp(t), cli = join(dir, 'mock.cmd');
  writeFileSync(cli, '@echo off\r\nif "%1"=="--version" (echo mock-v1 & exit /b 0)\r\n"' +
    process.execPath + '" "%~dp0mock.cjs"\r\n');
  writeFileSync(join(dir, 'mock.cjs'), [
    "const child = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},10000)'], {windowsHide:true});",
    "console.log(JSON.stringify({type:'thread.started',thread_id:process.pid+','+child.pid}));"
  ].join('\n'));
  const client = new Client({ name: 'cleanup-test', version: '1.0.0' });
  const store = createStore(dir);
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve('server.mjs')],
    env: { ...process.env, PLUGIN_DATA: dir, CODEX_BIN: cli, CLAUDE_BIN: process.execPath, GROK_BIN: process.execPath, GEMINI_BIN: process.execPath }
  }));
  let pids;
  try {
    const probe = await client.callTool({ name: 'get_engine_config', arguments: {} });
    assert.equal(probe.structuredContent.catalog.codex.binary, cli);
    assert.equal(probe.structuredContent.catalog.codex.version, 'mock-v1');
    const task = await client.callTool({ name: 'dispatch_backend_task', arguments: { prompt: 'test', cwd: dir } });
    assert.ok(task.structuredContent?.runId, task.content[0].text);
    for (let i = 0; i < 100 && !pids; i++) {
      await delay(25);
      pids = store.snapshot().events.find(e => e.type === 'session.init')?.meta.session_id.split(',').map(Number);
    }
    assert.equal(pids?.length, 2);
    for (const pid of pids) assert.equal(process.kill(pid, 0), true);
  } finally { await client.close(); }
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(store.snapshot().runs[0].status, 'stopped');
});

test('串行后端、前端、自动审查并聚合结论和费用', async t => {
  const { cwd, runner, children, store } = harness(t);
  const { pipelineId, done } = await runner.dispatchPipeline({ cwd, backendPrompt: '接口', frontendPrompt: '面板',
    reviewPrompt: '特别检查兼容性', codexModel: 'custom', codexEffort: 'low', claudeReviewModel: 'opus' });
  assert.equal(children.length, 1);
  assert.ok(children[0].args.includes('custom'));
  assert.ok(children[0].args.includes('model_reasoning_effort="low"'));
  assert.throws(store.clear, /运行中/);
  children[0].emitLine({ type: 'item.completed', item: { type: 'agent_message', text: '接口已完成' } });
  children[0].finish();
  await tick();
  assert.equal(children.length, 2);
  children[1].emitLine({ type: 'result', result: '面板已完成' });
  children[1].finish();
  await tick();
  const review = children[2];
  assert.ok(review.args.includes('opus'));
  assert.deepEqual(review.args.slice(-2), ['--permission-mode', 'plan']);
  for (const part of ['P0 严重', 'P1 重要', 'P2 建议', 'VERDICT: PASS', 'VERDICT: CHANGES_REQUESTED',
    '特别检查兼容性', '接口已完成', '面板已完成']) assert.ok(review.prompt.includes(part), part);
  review.emitLine({ type: 'result', total_cost_usd: 1.25, result: 'P1 重要\nVERDICT: CHANGES_REQUESTED' });
  review.finish();
  assert.deepEqual(await done, { pipelineId, status: 'completed', verdict: 'CHANGES_REQUESTED' });
  const state = store.snapshot({ runId: pipelineId });
  assert.equal(state.stats.totalRuns, 3);
  assert.equal(state.runs.find(r => r.role === 'review').costUsd, 1.25);
  assert.equal(state.pipelines[0].stages.review.verdict, 'CHANGES_REQUESTED');
  assert.equal(state.pipelines[0].status, 'completed');
  assert.ok(state.events.every(e => e._pipeline_id === pipelineId && e.id && e._ts));
  store.clear();
});

test('并行开发等待两个结果，协议失败时跳过审查', async t => {
  const { cwd, runner, children, store } = harness(t);
  const { done } = await runner.dispatchPipeline({ cwd, backendPrompt: 'b', frontendPrompt: 'f', parallelDev: true });
  assert.equal(store.snapshot().stats.activeRunCount, 2);
  children[0].emitLine({ type: 'turn.failed', error: { message: '失败' } });
  children[0].finish(0);
  await tick();
  assert.equal(store.snapshot().pipelines[0].status, 'running');
  children[1].finish();
  assert.equal((await done).status, 'failed');
  assert.equal(children.length, 2);
  assert.equal(store.snapshot().pipelines[0].stages.backend.status, 'failed');
});

test('禁用自动审查、参数预检、开发失败与启动异常', async t => {
  const { cwd, runner, children } = harness(t);
  await assert.rejects(runner.dispatchPipeline({ cwd }));
  await assert.rejects(runner.dispatchPipeline({ cwd, backendPrompt: 'b', claudeReviewEffort: 'invalid' }));
  assert.equal(children.length, 0);
  const first = await runner.dispatchPipeline({ cwd, frontendPrompt: 'f', autoReview: false });
  children[0].finish();
  assert.equal((await first.done).status, 'completed');
  const second = await runner.dispatchPipeline({ cwd, backendPrompt: 'b', frontendPrompt: 'f' });
  children[1].finish(2);
  assert.equal((await second.done).status, 'failed');
  assert.equal(children.length, 2);
  const third = await runner.dispatchTask({ cwd, role: 'frontend', prompt: 'f' });
  children[2].emitLine({ type: 'result', is_error: true, result: 'error' });
  children[2].finish(0);
  assert.equal((await third.done).status, 'failed');
  const fourth = await runner.dispatchTask({ cwd, role: 'review', prompt: 'r' });
  children[3].pid = undefined;
  children[3].emit('error', new Error('ENOENT'));
  assert.equal((await fourth.done).status, 'failed');
});

test('停止单个任务、并行流水线与 shutdown，禁止后续阶段', async t => {
  const { cwd, runner, children, store } = harness(t);
  const first = await runner.dispatchTask({ cwd, role: 'backend', prompt: 'b' });
  runner.stopRun(first.runId);
  assert.equal((await first.done).status, 'stopped');
  assert.throws(() => runner.stopRun(first.runId));
  const group = await runner.dispatchPipeline({ cwd, backendPrompt: 'b', frontendPrompt: 'f', parallelDev: true });
  assert.equal(runner.stopRun(group.pipelineId).runIds.length, 2);
  assert.equal((await group.done).status, 'stopped');
  const serial = await runner.dispatchPipeline({ cwd, backendPrompt: 'b', frontendPrompt: 'f' });
  await runner.shutdown();
  assert.equal((await serial.done).status, 'stopped');
  assert.equal(children.length, 4);
  assert.equal(store.snapshot().stats.activeRunCount, 0);
  await assert.rejects(runner.dispatchTask({ cwd, role: 'backend', prompt: 'b' }), /关闭/);
});

test('构建在模块前注入有序的图片映射和 WebM 键名，兼容缺失目录、空目录和两种模板', t => {
  const root = temp(t), dir = join(root, 'assets/characters');
  copyFileSync(resolve('build.mjs'), join(root, 'build.mjs'));
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'junction');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'src/app.js'), 'window.test = "</ScRiPt>";');
  writeFileSync(join(root, 'src/app.css'), '');
  writeFileSync(join(root, 'assets/logo.svg'), '<svg/>');
  const panel = join(root, 'src/panel.html');
  writeFileSync(panel, '<main><!--logo--></main>');
  function build() {
    execFileSync(process.execPath, ['build.mjs'], { cwd: root, windowsHide: true, stdio: 'pipe' });
    const html = readFileSync(join(root, 'dist/app.html'), 'utf8');
    assert.ok(Buffer.byteLength(html) < 10 * 1024 * 1024);
    assert.doesNotMatch(html, /data:video\/webm/i);
    const match = html.match(/<script>window\.__DUAL_FORGE_ASSETS__=(.*?);window\.__DUAL_FORGE_VIDEO_ASSETS__=(.*?);<\/script><script type="module">/);
    assert.ok(match);
    assert.equal(html.match(/<\/script/gi).length, 2);
    return [match[1], JSON.parse(match[2])];
  }
  assert.deepEqual(build(), ['{}', []]);
  mkdirSync(dir);
  assert.deepEqual(build(), ['{}', []]);
  writeFileSync(panel, '<html><head></head><body><!--logo--></body></html>');
  mkdirSync(join(dir, 'folder.png'));
  writeFileSync(join(dir, 'ignored.jpg'), 'ignored');
  writeFileSync(join(dir, 'gpt-chibi-derp.webp'), Buffer.from([255, 0, 1]));
  writeFileSync(join(dir, 'grok-portrait.PNG'), 'grok');
  writeFileSync(join(dir, 'claude-chibi.png'), 'image');
  const expected = JSON.stringify({
    'claude-chibi': 'data:image/png;base64,aW1hZ2U=',
    'gpt-chibi-derp': 'data:image/webp;base64,/wAB',
    'grok-portrait': 'data:image/png;base64,Z3Jvaw=='
  });
  assert.deepEqual(build(), [expected, []]);
  writeFileSync(join(dir, 'codex-idle-60fps.webm'), 'video');
  writeFileSync(join(dir, 'claude-chibi.webm'), 'video');
  assert.deepEqual(build(), [expected, ['claude-chibi', 'codex-idle-60fps']]);

  const output = join(root, 'dist/app.html'), previous = readFileSync(output);
  const padding = '界'.repeat(3500000);
  writeFileSync(join(root, 'src/app.css'), padding);
  assert.throws(build, error => {
    const message = error.stderr.toString();
    assert.ok(message.includes(String(previous.length + Buffer.byteLength(padding))));
    assert.match(message, /10485760/);
    return true;
  });
  assert.deepEqual(readFileSync(output), previous);
});

test('app_get_asset 按原始字节分片还原 WebM，限制响应大小并拒绝非法键与越界偏移', async t => {
  const root = temp(t), dir = join(root, 'assets/characters');
  mkdirSync(dir, { recursive: true });
  copyFileSync(resolve('server.mjs'), join(root, 'server.mjs'));
  for (const folder of ['lib', 'node_modules']) symlinkSync(resolve(folder), join(root, folder), 'junction');
  const key = 'claude-celebrate-60fps', file = join(dir, key + '.webm');
  const original = readFileSync(resolve('assets/characters', key + '.webm'));
  const chunkBytes = 384 * 1024;
  assert.ok(original.length > chunkBytes);
  writeFileSync(file, original);
  const client = new Client({ name: 'asset-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, 'server.mjs')],
    env: { ...process.env, PLUGIN_DATA: root, HOME: root, USERPROFILE: root }
  }));
  t.after(() => client.close());
  const call = args => client.callTool({ name: 'app_get_asset', arguments: args });
  const chunks = [];
  for (let offset = 0; offset < original.length; offset += chunkBytes) {
    const result = await call(offset ? { key, offset } : { key });
    assert.ok(!result.isError, result.content[0].text);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1000 * 1024);
    assert.equal(result.content[0].text, 'asset: ' + key);
    const data = result.structuredContent;
    assert.equal(data.key, key);
    assert.equal(data.mimeType, 'video/webm');
    assert.equal(data.totalBytes, original.length);
    assert.equal(data.offset, offset);
    const end = offset + chunkBytes;
    assert.equal(data.nextOffset, end < original.length ? end : null);
    if (data.nextOffset !== null) {
      assert.equal(data.assetChunk.length, 524288);
      assert.ok(!data.assetChunk.includes('='));
    }
    chunks.push(data.assetChunk);
  }
  assert.deepEqual(Buffer.from(chunks.join(''), 'base64'), original);
  async function rejected(args, message) {
    const result = await call(args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
  }
  for (const bad of ['', '../escape', '..\\escape', 'a/b', '%2e%2e', 'A', 'file.webm', 'a_b']) {
    await rejected({ key: bad }, /参数错误/);
  }
  await rejected({}, /参数错误/);
  await rejected({ key: 'missing' }, /未知素材 missing/);
  for (const offset of [-1, 0.5]) await rejected({ key, offset }, /参数错误/);
  for (const offset of [original.length, original.length + 1]) {
    await rejected({ key, offset }, /素材读取位置超出范围/);
  }

  // 同一进程中替换文件，验证缓存失效与空文件边界。
  writeFileSync(file, '');
  const empty = await call({ key, offset: 0 });
  assert.equal(empty.content[0].text, 'asset: ' + key);
  assert.deepEqual(empty.structuredContent, {
    key, mimeType: 'video/webm', assetChunk: '', offset: 0, nextOffset: null, totalBytes: 0
  });
  await rejected({ key, offset: 1 }, /素材读取位置超出范围/);
});

test('stdio MCP 握手、24 个工具、UI 元数据、路径覆盖、参数与 1 MiB 上限', async t => {
  const dir = temp(t);
  const file = join(dir, 'resource.txt');
  writeFileSync(file, 'UI resource test');
  const store = createStore(dir);
  const large = '长文本"'.repeat(1100);
  for (let i = 0; i < 120; i++) store.append({ ...base, type: 'thinking', title: String(i), detail: large });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve('server.mjs')],
    env: { ...process.env, PLUGIN_DATA: dir, DUAL_FORGE_APP_HTML: file,
      HOME: dir, USERPROFILE: dir, CODEX_BIN: process.execPath, CLAUDE_BIN: process.execPath, GROK_BIN: process.execPath, GEMINI_BIN: process.execPath }
  });
  const client = new Client({ name: 'backend-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    assert.equal(client.getServerVersion().version, '1.3.0');
    for (const file of ['package.json', 'plugin.json', 'package-lock.json']) {
      assert.equal(JSON.parse(readFileSync(file)).version, '1.3.0');
    }
    assert.equal(JSON.parse(readFileSync('package-lock.json')).packages[''].version, '1.3.0');
    const { tools } = await client.listTools();
    assert.equal(tools.length, 24);
    for (const name of ['get_quota', 'dispatch_grok_task', 'dispatch_gemini_task', 'app_refresh_quota']) {
      assert.ok(tools.some(tool => tool.name === name));
    }
    const apps = tools.filter(tool => tool.name.startsWith('app_'));
    assert.equal(apps.length, 10);
    assert.ok(apps.some(tool => tool.name === 'app_get_asset'));
    assert.ok(apps.some(tool => tool.name === 'app_get_event_detail'));
    for (const tool of apps) assert.deepEqual(tool._meta.ui.visibility, ['app']);
    const meta = tools.find(tool => tool.name === 'open_dual_forge')._meta;
    assert.equal(meta.ui.resourceUri, 'ui://dual-forge/app.html');
    assert.deepEqual(meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: 'AI 娘派遣所', hideFloatingComposer: true },
      { type: 'global', title: 'AI 娘派遣所' }
    ]);
    const { resources } = await client.listResources();
    assert.equal(resources[0].mimeType, 'text/html;profile=mcp-app');
    const { contents } = await client.readResource({ uri: meta.ui.resourceUri });
    assert.equal(contents[0]._meta.ui.prefersBorder, false);
    assert.equal(contents[0].text, 'UI resource test');
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    for (const name of ['set_engine_config', 'app_update_config']) {
      const schema = tools.find(tool => tool.name === name).inputSchema;
      for (const [key, field] of Object.entries(schema.properties)) {
        if (field.type !== 'object') continue;
        assert.equal(field.minProperties, 1, key);
        const result = await call(name, { ui: { theme: 'ai-chibi' }, [key]: {} });
        assert.equal(result.isError, true, key);
      }
    }
    assert.equal((await call('app_get_state', { limit: -1 })).isError, true);
    assert.equal((await call('get_runs', { bad: true })).isError, true);
    assert.equal((await call('open_dual_forge')).structuredContent.events.length, 0);
    const state = await call('app_get_state');
    assert.ok(Buffer.byteLength(JSON.stringify(state)) < 1024 * 1024);
    assert.equal(state.structuredContent.events.at(-1).title, '119');
    assert.equal(state.structuredContent.stats.totalEvents, 120);
    assert.equal(state.structuredContent.config.ui.theme, 'ai-portrait');
    for (const [name, theme] of [['set_engine_config', 'ai-chibi'], ['app_update_config', 'ai-portrait']]) {
      assert.deepEqual(tools.find(tool => tool.name === name).inputSchema.properties.ui.properties.theme.enum, uiThemes);
      assert.equal((await call(name, { ui: { theme } })).structuredContent.config.ui.theme, theme);
      assert.equal((await call(name, { ui: { theme: 'other' } })).isError, true);
      assert.equal(createConfig(dir).load().ui.theme, theme);
      assert.equal((await call('app_get_state', { limit: 0 })).structuredContent.config.ui.theme, theme);
    }
    assert.equal((await call('app_update_config', { defaultCwd: dir })).structuredContent.config.defaultCwd, dir);
    assert.equal((await call('get_engine_config')).structuredContent.config.defaultCwd, dir);
    for (const name of ['set_engine_config', 'app_update_config']) {
      const expected = { codex: { sandbox: 'workspace-write' } };
      const local = createConfig(dir);
      local.update(expected);
      const latest = local.update({ codex: { sandbox: 'read-only' } });
      const conflict = await call(name, { codex: { sandbox: 'danger-full-access' }, expected });
      assert.equal(conflict.isError, true);
      assert.match(conflict.content[0].text, /冲突.*codex\.sandbox/);
      assert.deepEqual(conflict.structuredContent, { code: 'CONFIG_CONFLICT', config: latest, configWarnings: [] });
      assert.deepEqual(local.load(), latest);
      delete latest.codex.sandbox;
      writeFileSync(join(dir, 'config.json'), JSON.stringify(latest));
      const blocked = await call(name, { grok: { effort: 'low' } });
      const { config, warnings } = local.loadWithWarnings();
      assert.equal(blocked.isError, true);
      assert.deepEqual(blocked.structuredContent, { code: 'CONFIG_REPAIR_REQUIRED', config, configWarnings: warnings });
      assert.match(warnings[0], /codex\.sandbox/);
      assert.equal((await call(name, { repair: 'true' })).isError, true);
      assert.deepEqual((await call(name, { repair: true })).structuredContent.config, config);
      assert.deepEqual(local.loadWithWarnings().warnings, []);
      const updated = await call(name, { ...expected, expected: config });
      assert.equal(updated.structuredContent.config.codex.sandbox, 'workspace-write');
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'))), updated.structuredContent.config);
    }
    assert.equal((await call('clear_logs')).structuredContent.cleared, true);
  } finally { await client.close(); }
});

test('Codex 非致命警告和重连后正常退出，继续前端及审查', async t => {
  const { cwd, runner, store, children } = harness(t);
  const group = await runner.dispatchPipeline({ cwd, backendPrompt: '后端', frontendPrompt: '前端' });
  const child = children[0];
  child.emitLine({ type: 'item.completed', item: { type: 'error', message: '模型配置警告' } });
  child.emitLine({ type: 'error', message: '重连', will_retry: true });
  child.emitLine({ type: 'error', message: '断流' });
  child.emitLine({ type: 'turn.completed' });
  child.finish();
  await tick();
  assert.equal(children.length, 2);
  children[1].finish();
  await tick();
  assert.equal(children.length, 3);
  children[2].emitLine({ type: 'result', result: 'VERDICT：PASS', is_error: false });
  children[2].finish();
  assert.deepEqual(await group.done, { pipelineId: group.pipelineId, status: 'completed', verdict: 'PASS' });
  const state = store.snapshot();
  assert.ok(state.runs.every(r => r.status === 'completed'));
  assert.ok(state.events.some(e => e.type === 'warning' && e.detail === '模型配置警告'));
  assert.ok(state.events.some(e => e.raw?.will_retry));
});

test('失败、停止的审查不采纳 PASS，多次 error 不会中断服务', async t => {
  const { cwd, runner, store, children } = harness(t);
  assert.equal(extractVerdict('**VERDICT ： CHANGES_REQUESTED**'), 'CHANGES_REQUESTED');
  for (const mode of ['exit', 'result', 'stop']) {
    const task = await runner.dispatchTask({ cwd, role: 'review', prompt: '审查' });
    const child = children.at(-1);
    child.emitLine({ type: 'assistant', message: { content: 'VERDICT: PASS' } });
    child.emitLine({ type: 'result', is_error: mode === 'result' });
    if (mode === 'stop') runner.stopRun(task.runId);
    else child.finish(mode === 'exit' ? 1 : 0);
    child.emit('error', new Error('late'));
    child.emit('error', new Error('again'));
    const result = await task.done;
    assert.equal(result.status, mode === 'stop' ? 'stopped' : 'failed');
    assert.equal(result.verdict, undefined);
    assert.equal(store.snapshot({ runId: task.runId }).runs[0].verdict, undefined);
  }
});

test('启动回收死 PID 与旧格式任务，补写终态，停止和清空前再次对账', t => {
  const dir = temp(t), prior = createStore(dir);
  const meta = { instanceId: 'dead', serverPid: 2147483647, childPid: process.pid };
  prior.append({ ...base, _run_id: 'group', _pipeline_id: 'group', type: 'pipeline.started', meta });
  prior.append({ ...base, _pipeline_id: 'group', type: 'dispatch.started', meta });
  prior.append({ ...base, _run_id: 'legacy', type: 'dispatch.started' });
  appendFileSync(join(dir, 'events.jsonl'), '{"broken');
  const store = createStore(dir);
  const runner = createRunner({ config: createConfig(dir), store });
  const state = store.snapshot();
  assert.equal(state.stats.activeRunCount, 0);
  assert.ok(state.runs.every(run => run.status === 'stopped' && !run.canStop && run.exitCode === -1));
  assert.equal(state.pipelines[0].status, 'stopped');
  assert.equal(state.pipelines[0].stages.backend.status, 'stopped');
  const end = state.events.find(e => e.type === 'dispatch.finished' && e._run_id === 'first');
  assert.equal(end.detail, '服务已重启，孤儿任务已回收');
  assert.equal(end.meta.stopped, true);
  assert.equal(end.meta.childStillAlive, true);
  assert.equal(store.reconcileOrphans().size, 0);
  prior.append({ ...base, _run_id: 'late', type: 'dispatch.started', meta });
  assert.equal(runner.stopRun('late').recovered, true);
  prior.append({ ...base, _run_id: 'later', type: 'dispatch.started', meta });
  assert.deepEqual(store.clear(), { cleared: true });
  assert.equal(store.snapshot().stats.totalEvents, 0);
});

test('共享目录的另一个实例不能停止活跃任务或清空日志', async t => {
  const { cwd, runner, store, children, config } = harness(t);
  const group = await runner.dispatchPipeline({ cwd, backendPrompt: '开发', autoReview: false });
  const local = store.snapshot();
  assert.equal(local.runs[0].canStop, true);
  assert.equal(local.pipelines[0].canStop, true);
  for (const e of local.events.slice(0, 2)) {
    assert.ok(e.meta.instanceId);
    assert.equal(e.meta.serverPid, process.pid);
    assert.equal(e.meta.childPid, children[0].pid);
  }
  const other = createStore(cwd);
  const second = createRunner({ config, store: other });
  assert.throws(() => second.stopRun(group.pipelineId), /未找到/);
  assert.throws(other.clear, /运行中/);
  const external = other.snapshot();
  assert.equal(external.stats.activeRunCount, 1);
  assert.equal(external.runs[0].canStop, false);
  assert.equal(external.pipelines[0].canStop, false);
  children[0].finish();
  await group.done;
  assert.ok(other.clear().cleared);
});

test('按字段容错、保留有效配置，更新和派发仍严格校验并列出可用 effort', async t => {
  const { cwd, config, runner, children } = harness(t);
  writeFileSync(join(cwd, 'config.json'), JSON.stringify({
    unknown: 1, defaultCwd: 'relative',
    codex: { model: 'custom-demo', sandbox: 'read-only', effort: 'bad', extra: true },
    claudeReview: { model: '--flag', effort: 'low', permissionMode: 'manual' },
    claudeFrontend: null
  }));
  const { config: settings, warnings } = config.loadWithWarnings();
  assert.equal(warnings.length, 6);
  assert.equal(settings.defaultCwd, '');
  assert.deepEqual(settings.codex, { model: 'custom-demo', sandbox: 'read-only', effort: 'high' });
  assert.deepEqual(settings.claudeReview, { model: defaults.claudeReview.model, effort: 'low', permissionMode: 'manual' });
  assert.deepEqual(settings.claudeFrontend, defaults.claudeFrontend);
  const expected = /low、medium、high、xhigh、max、ultra、persistent/;
  assert.throws(() => config.update({ codex: { effort: 'bad' } }), expected);
  await assert.rejects(runner.dispatchTask({ role: 'backend', prompt: 'test', cwd }), /codex\.extra/);
  assert.throws(() => config.update({ codex: { effort: 'persistent' } }), { code: 'CONFIG_REPAIR_REQUIRED' });
  config.update({ codex: { effort: 'persistent' } }, { repair: true });
  assert.deepEqual(config.loadWithWarnings().warnings, []);
  await assert.rejects(runner.dispatchTask({ role: 'backend', prompt: 'test', cwd, effort: 'bad' }), expected);
  assert.equal(children.length, 0);
});

test('更新损坏配置时，备份失败保护原文件，备份成功后允许从默认值更新', t => {
  const dir = temp(t), config = createConfig(dir), file = join(dir, 'config.json');
  const patch = { ui: { theme: 'ai-chibi' } };
  writeFileSync(file, '{损坏');
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  mkdirSync(file + '.corrupt.100.bak');
  assert.throws(() => config.update(patch), /rename/);
  assert.equal(readFileSync(file, 'utf8'), '{损坏');
  now++;
  assert.deepEqual(config.update(patch), { ...defaults, ...patch });
  assert.equal(readFileSync(file + '.corrupt.101.bak', 'utf8'), '{损坏');
  assert.deepEqual(config.load(), { ...defaults, ...patch });
});

test('损坏 JSON 先备份再重建，警告持续到显式修复', t => {
  const cwd = temp(t), config = createConfig(cwd);
  const file = join(cwd, 'config.json');
  writeFileSync(file, '{损坏');
  assert.deepEqual(config.load(), defaults);
  assert.match(config.loadWithWarnings().warnings[0], /已备份/);
  const backup = readdirSync(cwd).filter(name => /^config\.json\.corrupt\.\d+\.bak$/.test(name));
  assert.equal(backup.length, 1);
  assert.equal(readFileSync(join(cwd, backup[0]), 'utf8'), '{损坏');
  assert.deepEqual(JSON.parse(readFileSync(file)), defaults);
  assert.throws(() => config.update({ defaultCwd: cwd }), { code: 'CONFIG_REPAIR_REQUIRED' });
  config.update({ defaultCwd: cwd }, { repair: true });
  assert.deepEqual(config.loadWithWarnings().warnings, []);
});

test('隐藏模型过滤、全隐藏回退与内置 persistent', t => {
  const file = join(temp(t), 'models_cache.json');
  assert.ok(readCodexModels(file)[0].efforts.includes('persistent'));
  const hidden = { slug: 'internal', visibility: 'hide' };
  writeFileSync(file, JSON.stringify({ models: [hidden, { slug: 'public' }] }));
  assert.deepEqual(readCodexModels(file).map(m => m.id), ['public']);
  writeFileSync(file, JSON.stringify({ models: [hidden] }));
  assert.deepEqual(readCodexModels(file).map(m => m.id), ['internal']);
});

test('CLI 按引擎共享探测，成功缓存 300 秒、失败缓存 10 秒', async () => {
  let time = 0;
  const calls = [];
  const probe = cachedProbe(async engine => {
    calls.push(engine);
    return { available: engine === 'codex' };
  }, () => time);
  const poll = () => Promise.all([probe('codex'), probe('claude'), probe('claude')]);
  await poll();
  time = 9999;
  await poll();
  assert.deepEqual(calls, ['codex', 'claude']);
  time = 10000;
  await poll();
  assert.deepEqual(calls, ['codex', 'claude', 'claude']);
  time = 300000;
  await poll();
  assert.deepEqual(calls.slice(-2), ['codex', 'claude']);
});

test('未指定工作目录拒绝派发，单任务和流水线返回实际目录', async t => {
  const { cwd, config, runner, children } = harness(t);
  const task = { role: 'backend', prompt: '开发' };
  const pipeline = { backendPrompt: '开发', autoReview: false };
  await assert.rejects(runner.dispatchTask(task), /请先指定工作目录/);
  await assert.rejects(runner.dispatchPipeline({ ...pipeline, cwd: '' }), /请先指定工作目录/);
  assert.equal(children.length, 0);
  config.update({ defaultCwd: cwd });
  const first = await runner.dispatchTask(task);
  assert.equal(first.cwd, cwd);
  assert.equal(children[0].options.cwd, cwd);
  children[0].finish();
  await first.done;
  const second = await runner.dispatchPipeline(pipeline);
  assert.equal(second.cwd, cwd);
  assert.equal(children[1].options.cwd, cwd);
  children[1].finish();
  await second.done;
});

test('Windows 拒绝盘符相对路径和批处理 UNC 目录', { skip: process.platform !== 'win32' }, async t => {
  for (const path of ['\\foo', '/foo', 'C:foo', '\\\\host']) assert.throws(() => validateCwd(path));
  const share = '\\\\host\\share';
  for (const path of [share, 'C:/foo', 'D:\\foo']) validateCwd(path);
  const { runner, children } = harness(t, {
    catalog: async () => ({ codex: { binary: 'codex.CMD', available: true } })
  });
  await assert.rejects(runner.dispatchTask({ cwd: share, role: 'backend', prompt: 'test' }), /UNC/);
  assert.equal(children.length, 0);
});

test('强杀未收到 close 时允许重试，超时只写一次终态', async t => {
  let attempts = 0;
  const { runner, children, cwd, store } = harness(t, { stopTimeoutMs: 40, terminate() {
    if (++attempts === 1) throw new Error('暂时无法终止');
  } });
  const task = await runner.dispatchTask({ cwd, role: 'backend', prompt: 'test' });
  runner.stopRun(task.runId);
  runner.stopRun(task.runId);
  assert.equal(attempts, 2);
  assert.equal((await task.done).status, 'stopped');
  assert.ok(children[0].stdout.destroyed && children[0].stderr.destroyed);
  children[0].finish();
  assert.equal(store.snapshot().events.filter(e => e.type === 'dispatch.finished').length, 1);
});

test('真实 CLI 已 exit 但孙进程持有管道，排空超时按主进程退出码结束', { timeout: 5000 }, async t => {
  let child, grandchildPid;
  const script = [
    "const sub = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},3500)'],",
    "{stdio:['ignore', 'inherit', 'inherit'], cwd:require('node:os').tmpdir(), detached:true, windowsHide:true});",
    "console.log(JSON.stringify({type:'thread.started',thread_id:String(sub.pid)}));",
    "sub.unref();"
  ].join('\n');
  const { cwd, runner, store } = harness(t, {
    drainTimeoutMs: 80,
    spawn: (_file, _args, options) => (child = spawn(process.execPath, ['-e', script], options)),
    terminate() {}
  });
  t.after(() => {
    if (grandchildPid) {
      try { process.kill(grandchildPid); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  });
  const task = await runner.dispatchTask({ cwd, role: 'backend', prompt: 'test' });
  assert.equal((await once(child, 'exit'))[0], 0);
  const started = Date.now();
  assert.equal((await task.done).status, 'completed');
  const elapsed = Date.now() - started;
  grandchildPid = Number(store.snapshot().events.find(e => e.type === 'session.init').meta.session_id);
  assert.ok(elapsed >= 50 && elapsed < 2000, '等待孙进程退出耗时 ' + elapsed);
  assert.ok(process.kill(grandchildPid, 0));
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
});

test('长报告和结束正文保留全文，其他长事件有截断标记并可按 ID 读取', t => {
  const store = createStore(temp(t));
  const detail = '审查发现'.repeat(1700) + '\nVERDICT: PASS';
  for (const type of ['agent.message', 'dispatch.finished', 'thinking']) {
    store.append({ ...base, type, detail, raw: { detail }, meta: { keep: true } });
  }
  const { runs, events } = store.snapshot();
  assert.equal(runs[0].lastMessage.length, 300);
  for (const e of events.slice(0, 2)) {
    assert.equal(e.detail, detail);
    assert.equal(e.raw, undefined);
    assert.equal(e.meta.truncated, undefined);
  }
  const clipped = events.at(-1);
  assert.equal(clipped.detail.length, 4096);
  assert.deepEqual(clipped.meta, { keep: true, truncated: true, originalLength: detail.length });
  const full = store.getEventDetail(clipped.id);
  assert.equal(full.detail, detail);
  assert.equal(full.raw.detail, detail);
  assert.throws(() => store.getEventDetail('missing'), /未找到事件/);
});

test('MCP 读取历史任务和详情，活跃任务常驻，事件优先，默认查询不附带事件', async t => {
  const dir = temp(t), store = createStore(dir);
  writeFileSync(join(dir, 'config.json'), '{"codex":{"effort":"invalid"}}');
  store.append({ ...base, _run_id: 'active', _ts: '2024', type: 'dispatch.started', meta: { serverPid: process.pid } });
  const old = store.append({ ...base, _ts: '2025', type: 'thinking', detail: '旧记录'.repeat(2500) });
  const lines = [];
  for (let i = 0; i < 100; i++) {
    const run = { _ts: String(3000 + i), _run_id: 'run-' + i, _engine: 'claude', _role: 'review' };
    lines.push({ ...run, type: 'dispatch.started', title: '历史'.repeat(600), meta: { model: 'opus', effort: 'high' } },
      { ...run, type: 'agent.message', detail: '报告'.repeat(1100) },
      { ...run, type: 'dispatch.finished', status: 'completed', meta: { elapsed_seconds: 12, verdict: 'PASS' } });
  }
  appendFileSync(join(dir, 'events.jsonl'), lines.map(item => JSON.stringify(item)).join('\n') + '\n');
  const state = store.snapshot({ includeEvents: false });
  assert.equal(state.runs.length, 81);
  assert.equal(state.runs.at(-1).runId, 'active');
  assert.equal(store.snapshot({ runLimit: 0, runId: 'first' }).runs[0].runId, 'first');
  const client = new Client({ name: 'history-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve('server.mjs')],
    env: { ...process.env, PLUGIN_DATA: dir, HOME: dir, USERPROFILE: dir,
      CODEX_BIN: process.execPath, CLAUDE_BIN: process.execPath, GROK_BIN: process.execPath, GEMINI_BIN: process.execPath }
  }));
  try {
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    const result = await call('app_get_state');
    const data = result.structuredContent;
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024);
    assert.ok(result.content[0].text.length < 80);
    assert.equal(data.stats.totalRuns, 102);
    assert.ok(data.runs.some(run => run.runId === 'active' && !run.canStop));
    assert.ok(data.events.length > 200);
    assert.equal(data.events.at(-1)._run_id, 'run-99');
    const earlier = await call('app_get_state', { beforeEventId: data.events[0].id });
    const historyPage = earlier.structuredContent.events;
    assert.equal(historyPage[0]._run_id, 'active');
    assert.equal(new Set([...historyPage, ...data.events].map(e => e.id)).size, data.stats.totalEvents);
    assert.equal(historyPage.length + data.events.length, data.stats.totalEvents);
    assert.match(data.configWarnings[0], /effort/);
    assert.deepEqual((await call('get_engine_config')).structuredContent.configWarnings, data.configWarnings);
    const runsResult = await call('get_runs');
    assert.equal(runsResult.structuredContent.events.length, 0);
    const summary = JSON.parse(runsResult.content[0].text);
    assert.deepEqual(summary.stats, data.stats);
    assert.equal(summary.runs.length, 15);
    assert.deepEqual(summary.runs.map(r => r.runId), runsResult.structuredContent.runs.slice(0, 15).map(r => r.runId));
    assert.deepEqual(summary.runs[0], {
      runId: 'run-99', title: '历史'.repeat(600), engine: 'claude', role: 'review', status: 'completed',
      model: 'opus', effort: 'high', elapsedSeconds: 12, verdict: 'PASS', lastMessage: '报告'.repeat(80),
      progress: runsResult.structuredContent.runs[0].progress
    });
    assert.equal(summary.runs[0].progress.percent, 100);
    assert.ok(Buffer.byteLength(JSON.stringify(runsResult)) < 1024 * 1024);
    store.append({ ...base, _run_id: 'active', type: 'progress', meta: { phase: 'thinking', thinking_tokens: 2048 } });
    const live = await call('get_runs', { runId: 'active', includeEvents: true });
    const liveSummary = JSON.parse(live.content[0].text);
    assert.equal(liveSummary.runs.length, 1);
    assert.equal(liveSummary.runs[0].progress.thinkingTokens, 2048);
    assert.equal(liveSummary.stats.totalEvents, data.stats.totalEvents);
    assert.deepEqual(live.structuredContent.events.map(event => event.type), ['dispatch.started']);
    assert.equal((await call('get_runs', { includeEvents: true, limit: 1 })).structuredContent.events.length, 1);
    const filters = { runId: 'first', role: 'backend', engine: 'codex' };
    const history = (await call('app_get_state', filters)).structuredContent;
    assert.equal(history.events.length, 1);
    assert.equal(history.events[0].meta.truncated, true);
    assert.equal(history.runs[0].runId, 'first');
    for (const mismatch of [{ role: 'review' }, { engine: 'claude' }]) {
      assert.equal((await call('app_get_state', { ...filters, ...mismatch })).structuredContent.events.length, 0);
    }
    const full = await call('app_get_event_detail', { eventId: history.events[0].id });
    assert.deepEqual(full.structuredContent.event, old);
    assert.equal((await call('app_get_event_detail', { eventId: 'missing' })).isError, true);
    const report = store.append({ ...base, type: 'agent.message', detail: '中文报告'.repeat(95000) + '\nVERDICT: PASS' });
    const view = await call('app_get_state', filters);
    const reference = view.structuredContent.events.at(-1);
    assert.equal(reference.id, report.id);
    assert.equal(reference.meta.detailDeferred, true);
    const previous = await call('app_get_state', { ...filters, beforeEventId: reference.id });
    assert.equal(previous.structuredContent.events[0].id, old.id);
    let json = '', offset = 0;
    do {
      const page = await call('app_get_event_detail', { eventId: reference.id, offset });
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1024 * 1024);
      json += page.structuredContent.jsonChunk;
      offset = page.structuredContent.nextOffset;
    } while (offset);
    assert.deepEqual(JSON.parse(json), report);
  } finally { await client.close(); }
});

test('外部进程无权限探测时保持 running，确认进程消失后自动恢复', t => {
  const cwd = temp(t), store = createStore(cwd);
  createRunner({ store, config: createConfig(cwd) });
  const serverPid = 1234567;
  let code = 'EPERM';
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, serverPid);
    assert.equal(signal, 0);
    throw Object.assign(new Error(code), { code });
  });
  store.append({ ...base, type: 'dispatch.started', meta: { serverPid } });
  const state = store.snapshot();
  assert.equal(state.stats.activeRunCount, 1);
  assert.equal(state.runs[0].canStop, false);
  assert.throws(store.clear, /运行中/);
  code = 'ESRCH';
  assert.equal(store.snapshot().runs[0].status, 'stopped');
  assert.ok(store.clear().cleared);
});

test('同步 spawn 异常也写入启动与失败记录，不启动后续阶段', async t => {
  const { cwd, runner, store } = harness(t, { spawn() { throw new Error('spawn failed'); } });
  const group = await runner.dispatchPipeline({ cwd, backendPrompt: '开发', frontendPrompt: '界面' });
  assert.equal((await group.done).status, 'failed');
  const state = store.snapshot();
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].status, 'failed');
  assert.equal(state.events[0].type, 'pipeline.started');
  assert.equal(state.events[1].meta.childPid, null);
  assert.ok(state.events.some(e => e.detail === 'spawn failed'));
});

test('v1.0 配置静默补齐 Grok，支持分区更新和逐字段容错', t => {
  const dir = temp(t), file = join(dir, 'config.json'), config = createConfig(dir);
  const { grok, ...legacy } = defaults;
  writeFileSync(file, JSON.stringify(legacy));
  assert.deepEqual(config.loadWithWarnings(), { config: defaults, warnings: [] });
  config.update({ grok: { permissionMode: 'default', model: 'grok-custom' } });
  config.update({ grok: { effort: 'xhigh' } });
  assert.deepEqual(createConfig(dir).load().grok, { model: 'grok-custom', effort: 'xhigh', permissionMode: 'default' });
  for (const bad of [{ permissionMode: 'manual' }, { model: '--bad' }, { effort: 'max' }, { sandbox: 'read-only' }]) {
    assert.throws(() => config.update({ grok: bad }));
  }
  writeFileSync(file, JSON.stringify({ ...legacy, grok: { permissionMode: 'manual', effort: 'max', model: 'test' } }));
  const result = config.loadWithWarnings();
  assert.deepEqual(result.config.grok, { ...grok, model: 'test' });
  assert.equal(result.warnings.length, 2);
});

test('Grok CLI 优先 GROK_BIN，然后用户目录和 PATH', async t => {
  const dir = temp(t), home = join(dir, '.grok', 'bin', 'grok.exe');
  const env = { USERPROFILE: dir, PATH: dir, GROK_BIN: 'custom' };
  const run = async binary => binary === 'which' ? 'grok' : 'v1\nmore';
  assert.deepEqual(await detectCli('grok', { env, run }), { binary: 'custom', available: true, version: 'v1' });
  delete env.GROK_BIN;
  if (process.platform === 'win32') {
    assert.equal((await detectCli('grok', { env, run })).binary, home);
    const path = join(dir, 'grok.exe');
    writeFileSync(path, '');
    assert.equal((await detectCli('grok', { env, run: async b => b === path ? 'v2' : '' })).binary, path);
  }
  assert.deepEqual(await detectCli('grok', { env, run: async () => '' }),
    { binary: 'grok', available: false, version: '' });
});

test('grok models 去重、默认模型置顶、推理度、300 秒并发缓存和失败回退', async () => {
  let calls = 0, time = 0;
  const run = async (binary, args) => {
    calls++;
    assert.deepEqual(args, ['models']);
    if (calls > 1) throw new Error('offline');
    return 'Available models:\n - default\r\n - custom/x\n  * grok-4.7 (default)\n - custom/x';
  };
  const read = () => readGrokModels('grok-test', { run, now: () => time });
  const [models, second] = await Promise.all([read(), read()]);
  assert.deepEqual(models, second);
  assert.deepEqual(models.map(m => m.id), ['grok-4.7', 'default', 'custom/x']);
  assert.equal(models[0].default, true);
  time = 299999;
  await read();
  assert.equal(calls, 1);
  time++;
  assert.deepEqual((await read()).map(m => m.id), ['grok-4.7', 'grok-4.6', 'grok-4.5']);
  assert.equal(calls, 2);
  assert.deepEqual(grokEfforts.map(e => [e.id, e.label]),
    [['low', '低'], ['medium', '中'], ['high', '高 · 默认'], ['xhigh', '超高']]);
});

test('Grok 参数与 stdin 隔离，推理分段合并，工具、用量与最终回复去重', async t => {
  const { cwd, runner, store, children } = harness(t);
  const prompt = '第一行\n--hello & "test"';
  const task = await runner.dispatchTask({ role: 'grok', cwd, prompt });
  const child = children[0];
  assert.equal(child.binary, 'grok.exe');
  assert.equal(child.options.cwd, cwd);
  assert.deepEqual(child.args, ['-p', '--output-format', 'stream-json', '--model', 'grok-4.7',
    '--reasoning-effort', 'high', '--permission-mode', 'acceptEdits']);
  assert.equal(child.prompt, prompt);
  child.emitLine({ type: 'system', subtype: 'init', session_id: 'g-1' });
  child.emitLine({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });
  child.emitLine({ type: 'retry', subtype: 'starting', attempt: 2, is_resume: false });
  for (const delta of ['先', '检查']) child.emitLine({ type: 'thinking', subtype: 'delta', delta });
  child.emitLine({ type: 'thinking', subtype: 'completed', thinking: '先检查' });
  child.emitLine({ type: 'thinking', subtype: 'delta', text: '读文件' });
  child.emitLine({ type: 'assistant', message: { content: [
    { type: 'thinking', thinking: '分析' }, { type: 'tool_use', id: 'a', name: 'read', input: { x: 1 } }
  ] } });
  child.emitLine({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'A' }] } });
  child.emitLine({ type: 'tool_call', subtype: 'started', call_id: 'call-1', tool_call: {
    shellToolCall: { args: { command: 'ls' } }, startedAtMs: '1700000000000' } });
  child.emitLine({ type: 'tool_call', subtype: 'completed', call_id: 'call-1', tool_call: {
    shellToolCall: { args: { command: 'ls' }, result: { success: {
      command: 'ls', stdout: 'a.rs\n', outputTruncated: false, outputTotalBytes: '5'
    }, isBackground: false } }, startedAtMs: '1700000000000', completedAtMs: '1700000000000' } });
  child.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: '完整回复' }] } });
  child.emitLine({ type: 'result', result: '不同的摘要', is_error: false, duration_ms: 88,
    usage: { inputTokens: 21, outputTokens: 9, reasoningTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 1 } });
  child.finish();
  assert.equal((await task.done).status, 'completed');
  const { events, stats, runs } = store.snapshot({ role: 'grok', engine: 'grok' });
  assert.equal(stats.grokRuns, 1);
  assert.equal(runs[0].lastMessage, '完整回复');
  assert.equal(events[1].meta.session_id, 'g-1');
  assert.deepEqual(events.filter(e => e.type === 'thinking').map(e => e.detail), ['先检查', '读文件', '分析']);
  assert.ok(!events.some(e => e.type === 'raw.stdout'));
  assert.equal(events.find(e => e.type === 'warning').meta.attempt, 2);
  const tools = events.filter(e => e.type.startsWith('tool.'));
  assert.deepEqual(tools.map(e => e.meta.item_id), ['a', 'a', 'call-1', 'call-1']);
  assert.deepEqual(tools.map(e => e.type), ['tool.call', 'tool.result', 'tool.call', 'tool.result']);
  assert.equal(tools[2].meta.tool_name, 'shellToolCall');
  assert.deepEqual(JSON.parse(tools[2].detail), { command: 'ls' });
  assert.equal(tools[3].status, 'completed');
  assert.equal(tools[3].meta.exit_code, null);
  assert.equal(tools[3].detail, 'a.rs\n');
  assert.equal(events.filter(e => e.type === 'agent.message').length, 1);
  const usage = events.find(e => e.type === 'usage').meta;
  assert.deepEqual([usage.input_tokens, usage.output_tokens, usage.reasoning_tokens, usage.cache_read_tokens,
    usage.cache_write_tokens, usage.duration_ms], [21, 9, 7, 3, 1, 88]);
});

test('Grok stream-json 读取、函数参数预览和通用 tool_result 兼容', () => {
  const args = { path: '/path/to/project/src/main.rs', offset: 1, limit: 20 };
  const [read] = normalize('grok', { type: 'tool_call', subtype: 'completed', call_id: 'call-2',
    tool_call: { readToolCall: { args, result: { success: {
      content: 'fn main() {}\n', totalLines: 1, path: args.path } } } } });
  assert.equal(read.meta.tool_name, 'readToolCall');
  assert.equal(read.detail, 'fn main() {}\n');
  const [edit] = normalize('grok', { type: 'tool_call', subtype: 'started', call_id: 'call-3',
    tool_call: { startedAtMs: '1700000000000', function: { name: 'edit', arguments: '{ "path" : "a.rs" }' } } });
  assert.equal(edit.meta.tool_name, 'edit');
  assert.equal(edit.detail, '{"path":"a.rs"}');
  const [generic] = normalize('grok', { type: 'tool_result', tool_call_id: 'call-3', output: 'ok', exit_code: 0 });
  assert.equal(generic.meta.item_id, 'call-3');
  assert.equal(generic.detail, 'ok');
  assert.equal(generic.status, 'completed');
});

test('Grok completed 的 failure、error、spawnError 和非零退出码均标为失败', () => {
  const shell = { args: { command: 'npm test' } };
  for (const [key, body, output, code] of [
    ['shellToolCall', { ...shell, result: { failure: { command: 'npm test', exitCode: 1, stdout: 'failed' },
      isBackground: false } }, 'failed', 1],
    ['shellToolCall', { ...shell, result: { failure: { signal: 'SIGKILL' } } }, '{"signal":"SIGKILL"}', null],
    ['shellToolCall', { ...shell, result: { spawnError: { command: 'npm test', error: 'refused' } } }, 'refused', null],
    ['shellToolCall', { ...shell, result: { success: { exitCode: -1, stdout: 'timeout' } } }, 'timeout', -1],
    ['readToolCall', { result: { error: { errorMessage: 'missing' } } }, 'missing', null],
    ['editToolCall', { result: { error: 'denied' } }, 'denied', null],
    ['function', { name: 'edit', arguments: '{}', result: { error: 'denied' } }, 'denied', null]
  ]) {
    const [entry] = normalize('grok', { type: 'tool_call', subtype: 'completed', call_id: 'call-3',
      tool_call: { [key]: body, completedAtMs: '1700000000000' } });
    assert.equal(entry.type, 'tool.result');
    assert.equal(entry.status, 'failed');
    assert.equal(entry.meta.is_error, true);
    assert.equal(entry.meta.exit_code, code);
    assert.equal(entry.meta.tool_name, body.name ?? key);
    assert.equal(entry.meta.item_id, 'call-3');
    assert.equal(entry.detail, output);
  }
});

test('Grok 单阶段流水线在退出码为零时识别失败，保留末尾的推理片段', async t => {
  const { cwd, runner, children, store } = harness(t);
  const group = await runner.dispatchPipeline({ cwd, grokPrompt: 'test' });
  children[0].emitLine({ type: 'result', is_error: true, result: '无权限' });
  children[0].emitLine({ type: 'thinking', subtype: 'delta', delta: '尾部' });
  children[0].finish();
  assert.equal((await group.done).status, 'failed');
  const { pipelines, events } = store.snapshot();
  assert.equal(pipelines[0].stages.grok.status, 'failed');
  assert.ok(events.some(e => e.type === 'error' && e.detail === '无权限'));
  assert.ok(events.some(e => e.type === 'thinking' && e.detail === '尾部'));
  assert.equal(children.length, 1);
});

test('三引擎并行开发，审查等待 Grok 结束并收到 result 补发的摘要', async t => {
  const { cwd, runner, children, store } = harness(t);
  const group = await runner.dispatchPipeline({ cwd, backendPrompt: 'api', frontendPrompt: 'ui', grokPrompt: 'test',
    grokModel: 'custom', grokEffort: 'medium', parallelDev: true });
  assert.equal(children.length, 3);
  assert.deepEqual(children[2].args.slice(3, 7), ['--model', 'custom', '--reasoning-effort', 'medium']);
  children[0].finish();
  children[1].finish();
  await tick();
  assert.equal(children.length, 3);
  children[2].emitLine({ type: 'result', result: '测试已通过' });
  children[2].finish();
  await tick();
  assert.match(children[3].prompt, /测试已通过/);
  children[3].finish();
  assert.equal((await group.done).status, 'completed');
  assert.equal(store.snapshot().pipelines[0].stages.grok.status, 'completed');
});

test('16 KiB 以上工具事件仅删除 raw 也可加载全文', t => {
  const store = createStore(temp(t)), raw = { output: '中'.repeat(6000) };
  const record = store.append({ ...base, type: 'tool.result', detail: '简短预览', meta: { item_id: 'id' }, raw });
  const event = store.snapshot().events[0];
  assert.equal(event.raw, undefined);
  assert.equal(event.meta.item_id, 'id');
  assert.equal(event.meta.detailDeferred, true);
  assert.deepEqual(store.getEventDetail(record.id).raw, raw);
});

const epoch = 1800000000;
const iso = new Date(epoch * 1000).toISOString();
const limitInfo = { unifiedWindows: {
  five_hour: { utilization: 0.1526, resetsAt: epoch, status: 'allowed' },
  seven_day: { utilization: 0.7, resetsAt: iso }
} };
const rateLimits = { primary: { windowDurationMins: 300, usedPercent: 12.37, resetsAt: epoch },
  secondary: { windowDurationMins: 10080, usedPercent: 55, resetsAt: epoch * 1000 }, planType: 'plus' };
const grokUsage = { period: 'weekly', plan: 'Premium', usedPercent: 2.123, resetsAt: iso,
  payAsYouGo: { mode: 'unlimited', usedCents: 0 } };

test('重置时间兼容秒、毫秒、ISO 与无效输入', () => {
  for (const input of [epoch, epoch * 1000, iso]) {
    assert.deepEqual(resetTime(input), { resetsAt: iso, resetsAtEpoch: epoch });
  }
  assert.equal(resetTime(epoch * 1000 + 999).resetsAtEpoch, epoch);
  for (const input of [null, undefined, Infinity, 'invalid']) {
    assert.deepEqual(resetTime(input), { resetsAt: null, resetsAtEpoch: null });
  }
});

function quotaHarness(t, options = {}) {
  const dataDir = temp(t), sessionsDir = join(dataDir, 'sessions'), calls = [];
  const getCatalog = async () => Object.fromEntries(['codex', 'grok', 'claude', ...(options.agy ? ['gemini'] : [])]
    .map(engine => [engine, { binary: engine, available: true }]));
  function spawn(binary, args, spawnOptions) {
    const child = Object.assign(new EventEmitter(), {
      binary, args, spawnOptions, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      prompt: '', messages: [],
      line(data) { this.stdout.write(JSON.stringify(data) + '\n'); },
      close(code = 0) { this.stdout.end(); this.emit('close', code); }
    });
    calls.push(child);
    child.stdin.on('data', chunk => {
      child.prompt += chunk;
      if (binary !== 'codex' || options.hang) return;
      const msg = JSON.parse(chunk);
      child.messages.push(msg);
      if (msg.method === 'initialize') queueMicrotask(() => child.line({ id: msg.id, result: {} }));
      if (msg.method === 'account/rateLimits/read') queueMicrotask(() => child.line(options.codexError
        ? { id: msg.id, error: { message: 'offline' } } : { id: msg.id, result: { rateLimits: options.limits ?? rateLimits } }));
    });
    child.stdin.on('finish', () => {
      if (options.hang) return;
      if (binary === 'gemini') return options.agy(child);
      if (binary === 'grok') {
        if (options.grokStderr) child.stderr.write(options.grokStderr);
        child.stdout.write(JSON.stringify(options.usage ?? grokUsage, null, 2));
        child.close(options.grokExit);
      }
      if (binary === 'claude') {
        if (args[0] === 'auth') {
          child.line(options.auth ?? { planTier: 'pro' });
          return child.close(options.authExit);
        }
        child.line({ type: 'system', subtype: 'init' });
        child.line({ type: 'rate_limit_event', rate_limit_info: limitInfo });
      }
    });
    return child;
  }
  const deps = { dataDir, sessionsDir, spawn, getCatalog, terminate(child) { child.killed = true; child.close(null); },
    now: options.now, timeouts: options.timeouts };
  const quota = createQuotaManager(deps);
  t.after(() => quota.shutdown());
  return { quota, calls, deps, sessionsDir, file: join(dataDir, 'quota-cache.json') };
}

test('Codex RPC 握手和立即关闭，Grok 周额度、额外计费及重置时间', async t => {
  const { quota, calls } = quotaHarness(t);
  const { codex, grok, claude } = await quota.getQuota();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ['app-server']);
  assert.deepEqual(calls[0].messages.map(m => m.method), ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.equal(calls[0].messages[0].params.clientInfo.version, '1.3.0');
  assert.ok(calls[0].killed);
  assert.equal(codex.source, 'live');
  assert.equal(codex.plan, 'plus');
  assert.deepEqual(codex.fiveHour, { usedPercent: 12.4, windowMinutes: 300, resetsAt: iso, resetsAtEpoch: epoch });
  assert.deepEqual(codex.weekly, { usedPercent: 55, windowMinutes: 10080, resetsAt: iso, resetsAtEpoch: epoch });
  assert.deepEqual(calls[1].args, ['usage', '--json']);
  assert.equal(grok.plan, 'Premium');
  assert.equal(grok.fiveHour, null);
  assert.equal(grok.note, '当前方案按周计费（无 5h 窗口）');
  assert.deepEqual(grok.weekly, { usedPercent: 2.1, windowMinutes: 10080, resetsAt: iso, resetsAtEpoch: epoch });
  assert.deepEqual(grok.extra.payAsYouGo, grokUsage.payAsYouGo);
  assert.equal(claude.source, 'none');
});

test('Codex RPC 失败时跳过不完整行并按实际窗口长度映射最新会话', async t => {
  const { quota, sessionsDir } = quotaHarness(t, { codexError: true });
  const dir = join(sessionsDir, '2026', '12', '23');
  mkdirSync(dir, { recursive: true });
  const line = (value, timestamp) => JSON.stringify({ timestamp, payload: { rate_limits: value } }) + '\n';
  const winner = join(dir, 'rollout-1.jsonl');
  const newest = '2026-12-23T04:11:00.321Z';
  writeFileSync(winner, line({
    primary: { window_minutes: 10080, used_percent: 0, resets_at: epoch },
    secondary: { window_minutes: 300, used_percent: 99, resets_at: epoch }, plan_type: 'pro'
  }, newest) + line(rateLimits, '2026-12-23T04:00:00Z') + line(null) + '{"payload":');
  utimesSync(winner, 1, 1);
  // The newest event must still be considered outside the ten most recent mtimes.
  const previous = join(sessionsDir, '2026', '12', '22');
  mkdirSync(previous, { recursive: true });
  for (let i = 0; i < 10; i++) {
    writeFileSync(join(previous, 'rollout-' + i + '.jsonl'), line(rateLimits, '2026-12-22T04:00:00Z'));
  }
  writeFileSync(join(dir, 'rollout-2.jsonl'), line(rateLimits, '2026-12-23T04:10:00Z') +
    line(rateLimits, 'invalid') + line(rateLimits) + line({}, '2026-12-23T04:12:00Z'));
  const { codex } = await quota.getQuota();
  assert.equal(codex.source, 'session');
  assert.equal(codex.updatedAt, newest);
  assert.equal(codex.error, 'offline');
  assert.equal(codex.fiveHour.usedPercent, 99);
  assert.equal(codex.weekly.usedPercent, 0);
  assert.equal(codex.weekly.resetsAt, iso);
  assert.equal(codex.plan, 'pro');
});

test('Codex 实时 90% 后 61 秒 RPC 失败，旧或同时间的 33% 不得覆盖缓存', async t => {
  let time = epoch * 1000;
  const options = { now: () => time, limits: { primary: { ...rateLimits.primary, usedPercent: 90 } } };
  const { quota, sessionsDir, file } = quotaHarness(t, options);
  const { codex: live } = await quota.getQuota();
  assert.equal(live.source, 'live');
  assert.equal(live.fiveHour.usedPercent, 90);
  assert.equal(live.updatedAt, iso);
  options.codexError = true;
  mkdirSync(sessionsDir);
  for (const offset of [-1000, 0, 1000]) {
    time += 61000;
    const timestamp = new Date(epoch * 1000 + offset).toISOString();
    writeFileSync(join(sessionsDir, 'rollout-test.jsonl'), JSON.stringify({ timestamp,
      payload: { rate_limits: { primary: { window_minutes: 300, used_percent: 33 } } } }));
    const { codex } = await quota.getQuota();
    assert.equal(codex.source, offset > 0 ? 'session' : 'cache');
    assert.equal(codex.error, 'offline');
    assert.equal(codex.fiveHour.usedPercent, offset > 0 ? 33 : 90);
    assert.equal(codex.updatedAt, offset > 0 ? timestamp : iso);
    const disk = JSON.parse(readFileSync(file)).codex;
    assert.equal(disk.error, 'offline');
    assert.equal(disk.updatedAt, codex.updatedAt);
    assert.equal(disk.fiveHour.usedPercent, codex.fiveHour.usedPercent);
  }
  options.codexError = false;
  const { codex: recovered } = await quota.getQuota({ refresh: true });
  assert.equal(recovered.source, 'live');
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.updatedAt, new Date(time).toISOString());
  assert.equal(JSON.parse(readFileSync(file)).codex.error, undefined);
});

test('缓存无法写盘时保留实时查询的错误原因和回退数据', async t => {
  const { quota, sessionsDir, file } = quotaHarness(t, { codexError: true });
  mkdirSync(file);
  mkdirSync(sessionsDir);
  writeFileSync(join(sessionsDir, 'rollout-test.jsonl'), JSON.stringify({
    timestamp: iso, payload: { rate_limits: rateLimits }
  }));
  const { codex, grok } = await quota.getQuota();
  assert.equal(codex.error, 'offline');
  assert.equal(codex.updatedAt, iso);
  assert.match(codex.warning, /无法保存额度缓存/);
  assert.equal(grok.error, undefined);
  assert.match(grok.warning, /无法保存额度缓存/);
});

test('Grok 退出失败或响应无效时保留 stderr 末尾诊断', async t => {
  for (const grokExit of [1, 0]) {
    const { quota } = quotaHarness(t, { grokExit, usage: {},
      grokStderr: 'prefix' + 'x'.repeat(5000) + '\n\x1b[31mAccess denied\x1b[0m\n' });
    const { grok } = await quota.getQuota();
    assert.match(grok.error, grokExit ? /退出码 1/ : /未返回有效额度/);
    assert.match(grok.error, /Access denied$/);
    assert.ok(grok.error.length < 600);
  }
});

test('Grok 兼容 fiveHour / five_hour / windows，百分比限制在 0~100', async t => {
  const short = { usedPercent: 101.2, resetsAt: epoch };
  for (const usage of [{ ...grokUsage, fiveHour: short }, { ...grokUsage, five_hour: short },
    { windows: { five_hour: short, weekly: grokUsage } },
    { windows: [{ ...short, period: 'five_hour' }, grokUsage] }]) {
    const { quota } = quotaHarness(t, { usage });
    const { grok } = await quota.getQuota();
    assert.equal(grok.fiveHour.usedPercent, 100);
    assert.equal(grok.weekly.usedPercent, 2.1);
    assert.equal(grok.note, undefined);
  }
});

test('Claude 任务事件立即落盘，重启后沿用缓存且普通刷新不探测', async t => {
  const { quota, file, calls, deps } = quotaHarness(t);
  const { runner, children, cwd } = harness(t, { quota });
  quota.recordClaudeRateLimit(limitInfo, 'Pro');
  const task = await runner.dispatchTask({ cwd, role: 'review', prompt: 'review' });
  const info = structuredClone(limitInfo);
  info.unifiedWindows.seven_day.utilization = 0.2356;
  children[0].emitLine({ type: 'rate_limit_event', rate_limit_info: info });
  const { claude } = JSON.parse(readFileSync(file));
  assert.equal(claude.plan, 'Pro');
  assert.equal(claude.source, 'event');
  assert.deepEqual(claude.fiveHour, { usedPercent: 15.3, status: 'allowed', windowMinutes: 300,
    resetsAt: iso, resetsAtEpoch: epoch });
  assert.equal(claude.weekly.usedPercent, 23.6);
  assert.deepEqual(readdirSync(deps.dataDir), ['quota-cache.json']);
  children[0].finish();
  await task.done;
  const other = createQuotaManager(deps);
  const report = await other.getQuota({ refresh: true, probeClaude: false });
  assert.equal(report.claude.source, 'cache');
  assert.equal(report.claude.weekly.usedPercent, 23.6);
  assert.ok(!calls.some(c => c.binary === 'claude'));
  other.shutdown();
});

test('Claude 被动事件自动补全套餐，按小时去重，失败保留已有套餐且不更新额度时间', async t => {
  let time = epoch * 1000;
  const fixtureEmail = ['fixture', 'example.invalid'].join('@');
  const options = { now: () => time, auth: { subscriptionType: 'max', email: fixtureEmail } };
  const { quota, calls, file } = quotaHarness(t, options);
  quota.recordClaudeRateLimit(limitInfo);
  const authCalls = () => calls.filter(c => c.binary === 'claude');
  const reports = await Promise.all(Array.from({ length: 5 }, () => quota.getQuota()));
  assert.ok(reports.every(r => r.claude.plan === 'Max'));
  assert.deepEqual(authCalls().map(c => c.args), [['auth', 'status']]);
  assert.ok(!readFileSync(file, 'utf8').includes(fixtureEmail));
  time += 3599999;
  await quota.getQuota({ refresh: true });
  assert.equal(authCalls().length, 1);
  time++;
  options.auth = { planTier: 'pro', subscriptionType: 'max' };
  const { claude } = await quota.getQuota();
  assert.equal(claude.plan, 'Pro');
  assert.equal(claude.updatedAt, iso);
  assert.equal(authCalls().length, 2);
  time += 3600000;
  options.authExit = 1;
  options.auth = { planTier: 'max' };
  assert.deepEqual((await quota.getQuota()).claude, claude);
  assert.equal(authCalls().length, 3);
  assert.ok(authCalls().every(c => c.args[0] === 'auth'));
});

test('仅显式 probeClaude 执行一次 Haiku 探测，请求参数、stdin 和缓存正确', async t => {
  const { quota, calls, file } = quotaHarness(t);
  await quota.getQuota({ refresh: true });
  assert.equal(calls.length, 2);
  const [report] = await Promise.all([quota.getQuota({ probeClaude: true }), quota.getQuota({ probeClaude: true })]);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.at(-1).args, ['auth', 'status']);
  const probe = calls.find(c => c.args[0] === '-p');
  assert.equal(probe.binary, 'claude');
  assert.equal(probe.spawnOptions.cwd, tmpdir());
  assert.deepEqual(probe.args, ['-p', '--verbose', '--output-format', 'stream-json', '--model', 'haiku',
    '--effort', 'low', '--permission-mode', 'plan', '--no-session-persistence', '--safe-mode', '--tools', '']);
  assert.equal(probe.prompt, '.');
  assert.ok(probe.killed);
  assert.equal(report.claude.weekly.usedPercent, 70);
  assert.equal(report.claude.plan, 'Pro');
  assert.deepEqual(JSON.parse(readFileSync(file)).claude, report.claude);
  await quota.getQuota();
  assert.equal(calls.length, 4);
});

test('额度按引擎并发去重、60 秒过期、落盘缓存与强制刷新', async t => {
  let time = epoch * 1000;
  const { quota, deps, calls } = quotaHarness(t, { now: () => time });
  await Promise.all(Array.from({ length: 20 }, () => quota.getQuota()));
  assert.equal(calls.length, 2);
  time += 59999;
  const other = createQuotaManager(deps);
  assert.equal((await other.getQuota()).grok.source, 'cache');
  other.shutdown();
  await quota.getQuota();
  assert.equal(calls.length, 2);
  time++;
  await quota.getQuota();
  assert.equal(calls.length, 4);
  await Promise.all([quota.getQuota({ refresh: true }), quota.getQuota({ refresh: true })]);
  assert.equal(calls.length, 6);
  assert.ok(calls.every(c => c.binary !== 'claude'));
});

test('后台轮询立即返回，超时终止进程，失败限频并保留最近成功数据', async t => {
  const options = { timeouts: { grok: 50, codex: 50, claude: 50 } };
  const { quota, calls } = quotaHarness(t, options);
  await quota.getQuota();
  options.hang = true;
  const cached = await quota.getQuota({ background: true, refresh: true, probeClaude: true });
  assert.equal(cached.grok.source, 'live');
  const report = await quota.getQuota({ probeClaude: true });
  assert.equal(calls.length, 5);
  assert.ok(calls.slice(2).every(child => child.killed));
  assert.match(report.claude.error, /超时/);
  assert.equal(report.codex.source, 'cache');
  assert.equal(report.grok.weekly.usedPercent, 2.1);
  await quota.getQuota();
  assert.equal(calls.length, 5);
});

test('额度缓存损坏可恢复，关闭服务清理在途探测', async t => {
  const { quota, file, deps, calls } = quotaHarness(t, { hang: true });
  writeFileSync(file, '{broken');
  const other = createQuotaManager(deps);
  const pending = other.getQuota({ probeClaude: true });
  await tick();
  other.shutdown();
  await pending;
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.killed));
  quota.recordClaudeRateLimit(limitInfo);
  assert.equal(JSON.parse(readFileSync(file)).claude.available, true);
});

test('MCP 端到端查询四端额度、强制刷新、Grok 和 Gemini 派发、筛选、统计与并行审查', async t => {
  const dir = temp(t), win = process.platform === 'win32';
  const cli = join(dir, win ? 'mock.cmd' : 'mock');
  const script = join(dir, 'mock.cjs');
  const log = join(dir, 'calls.jsonl');
  writeFileSync(cli, win ? '@echo off\r\n"' + process.execPath + '" "%~dp0mock.cjs" %*\r\n'
    : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n', { mode: 0o700 });
  writeFileSync(script, [
    'const args = process.argv.slice(2);',
    'const send = data => console.log(JSON.stringify(data));',
    "require('node:fs').appendFileSync(" + JSON.stringify(log) + ", JSON.stringify(args) + '\\n');",
    "if (args[0] === '--version') console.log('mock-v1');",
    "else if (args[0] === 'models') console.log('- grok-test\\n* grok-4.7 (default)');",
    "else if (args[0] === 'usage') send(" + JSON.stringify(grokUsage) + ');',
    "else if (args[0] === 'auth' && args[1] === 'status') send({planTier:'pro'});",
    "else if (args[0] === 'app-server') {",
    "  require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    '    const {id,method} = JSON.parse(line);',
    "    if (method === 'initialize') send({id,result:{}});",
    "    if (method === 'account/rateLimits/read') send({id,result:{rateLimits:" + JSON.stringify(rateLimits) + '}});',
    '  });',
    "} else if (args[0] === '--input-format') {",
    "  const {message} = JSON.parse(require('node:fs').readFileSync(0,'utf8'));",
    "  send({event:'result',result:{status:'SUCCESS',response:args.includes('plan')?'VERDICT: PASS':message.content}});",
    "} else if (args[0] === '-p') {",
    "  const prompt = require('node:fs').readFileSync(0,'utf8');",
    "  if (args.includes('--tools') && args.at(-1) === '' && prompt === '.')",
    "    send({type:'rate_limit_event',rate_limit_info:" + JSON.stringify(limitInfo) + '});',
    "  else send({type:'result',result:prompt,is_error:false,usage:{outputTokens:42}});",
    '}'
  ].join('\n'));
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const client = new Client({ name: 'quota-test', version: '1.1.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve('server.mjs')],
    env: { ...process.env, PLUGIN_DATA: dir, CODEX_BIN: cli, CLAUDE_BIN: cli, GROK_BIN: cli, GEMINI_BIN: cli,
      USERPROFILE: dir, HOME: dir }
  }));
  t.after(() => client.close());
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  }
  const report = await call('get_quota');
  assert.equal(report.codex.source, 'live');
  assert.equal(report.grok.weekly.usedPercent, 2.1);
  assert.equal(report.claude.available, false);
  await Promise.all(Array.from({ length: 10 }, () => call('app_get_state')));
  assert.equal(calls().filter(args => args[0] === 'usage').length, 2);
  assert.equal(calls().filter(args => args[0] === 'app-server').length, 1);
  assert.equal(calls().filter(args => args[0] === '-p').length, 0);
  const refreshed = await call('app_refresh_quota', { probeClaude: true });
  assert.equal(refreshed.claude.fiveHour.usedPercent, 15.3);
  assert.equal(refreshed.claude.plan, 'Pro');
  assert.equal(calls().filter(args => args[0] === 'usage').length, 4);
  assert.equal(calls().filter(args => args.includes('--tools')).length, 1);
  const grok = { effort: 'low', model: 'grok-test', permissionMode: 'default' };
  assert.deepEqual((await call('set_engine_config', { grok, defaultCwd: dir })).config.grok, grok);
  await call('app_update_config', { grok: { effort: 'medium' } });
  const { runId } = await call('dispatch_grok_task', { prompt: '测试\nstdin & %PATH%' });
  const filter = { engine: 'grok', role: 'grok' };
  const wait = async () => {
    for (let i = 0; i < 100; i++) {
      const state = await call('get_runs', filter);
      if (!state.stats.activeRunCount && !state.pipelines.some(p => p.status === 'running')) return state;
      await delay(25);
    }
    assert.fail('任务未结束');
  };
  const first = (await wait()).runs[0];
  assert.equal(first.runId, runId);
  assert.equal(first.lastMessage, '测试\nstdin & %PATH%');
  assert.equal(first.effort, 'medium');
  assert.equal(first.model, 'grok-test');
  const usage = await call('get_usage_stats', { engine: 'grok' });
  assert.equal(usage.totals.totalTokens, 42);
  assert.equal(usage.byEngine.grok.quotaSummary.peakWeekly, 2.1);
  assert.equal(usage.byEngine.claude.quotaSummary.latestWeekly, 70);
  assert.equal(history(dir, 'usage')[0].model, 'grok-test');
  await call('app_dispatch_task', { role: 'grok', prompt: 'panel', permissionMode: 'default' });
  for (const name of ['dispatch_pipeline', 'app_dispatch_pipeline']) {
    await call(name, { grokPrompt: 'pipeline', grokEffort: 'high', grokModel: 'grok-4.7', autoReview: false });
  }
  await wait();
  const state = await call('app_get_state', filter);
  assert.equal(state.stats.grokRuns, 4);
  assert.equal(state.quota.claude.weekly.usedPercent, 70);
  assert.equal(state.catalog.grok.models[1].id, 'grok-test');
  assert.equal(state.pipelines.length, 2);
  assert.ok(state.pipelines.every(p => p.stages.grok.status === 'completed'));
  assert.equal(calls().filter(args => args.includes('--tools')).length, 1);
  assert.equal(calls().filter(args => args[0] === 'models').length, 2);
  assert.equal(report.gemini.weekly.usedPercent, 2.1);
  const settings = await client.callTool({ name: 'get_engine_config', arguments: {} });
  assert.equal(JSON.parse(settings.content[0].text).gemini, true);
  assert.equal(settings.structuredContent.catalog.gemini.version, 'mock-v1');
  const gemini = { effort: 'max', model: 'gemini-custom', permissionMode: 'accept-edits' };
  const review = { engines: ['gemini'], parallelTracks: false, trackPreset: '2-track', scope: 'full' };
  assert.deepEqual((await call('set_engine_config', { gemini, review })).config.gemini, gemini);
  assert.deepEqual((await call('app_update_config', { gemini, review })).config.review, review);
  await call('dispatch_gemini_task', { prompt: 'gemini & %PATH%' });
  await call('app_dispatch_task', { role: 'gemini', prompt: 'app', permissionMode: 'accept-edits' });
  const single = await call('dispatch_review_task', { prompt: '审查' });
  assert.deepEqual(single, { runId: single.runId, cwd: dir, engine: 'gemini', role: 'review', scope: 'full' });
  const params = { reviewEngines: ['gemini'], parallelTracks: true, trackPreset: '2-track',
    changedFiles: ['a.js'], reviewScope: 'incremental' };
  const groups = [];
  for (const [name, args] of [
    ['dispatch_review_task', { prompt: '审查' }], ['app_dispatch_task', { role: 'review', prompt: '检查' }],
    ['dispatch_pipeline', { geminiPrompt: '实现', geminiEffort: 'low' }],
    ['app_dispatch_pipeline', { geminiPrompt: '开发', geminiModel: 'gemini-test' }]
  ]) {
    const { pipelineId } = await call(name, { ...args, ...params });
    assert.ok(pipelineId);
    groups.push(pipelineId);
  }
  await wait();
  const reviews = await call('get_runs', { engine: 'gemini', role: 'review' });
  assert.equal(reviews.runs.length, 9);
  assert.ok(reviews.runs.every(r => r.verdict === 'PASS'));
  assert.deepEqual(new Set(reviews.pipelines.map(p => p.pipelineId)), new Set(groups));
  assert.ok(reviews.pipelines.every(p => p.verdict === 'PASS' && p.reviewRuns.length === 2 && p.reviewScope === 'incremental'));
  const agy = await call('app_get_state', { engine: 'gemini', role: 'gemini' });
  assert.equal(agy.stats.geminiRuns, 13);
  assert.ok(agy.runs.some(r => r.lastMessage === 'gemini & %PATH%'));
});

test('串行流水线按后端、前端、Grok 顺序执行，并在启动前校验 Grok 参数', async t => {
  const { cwd, runner, children, store } = harness(t);
  const options = { cwd, backendPrompt: 'A', frontendPrompt: 'B', grokPrompt: 'C', autoReview: false };
  await assert.rejects(runner.dispatchPipeline({ ...options, grokEffort: 'max' }), /Grok effort/);
  assert.equal(children.length, 0);
  const group = await runner.dispatchPipeline(options);
  for (const [i, prompt] of ['A', 'B', 'C'].entries()) {
    assert.equal(children.length, i + 1);
    assert.equal(children[i].prompt, prompt);
    children[i].finish();
    await tick();
  }
  assert.equal((await group.done).status, 'completed');
  assert.equal(store.snapshot().pipelines[0].stages.grok.status, 'completed');
});

test('CLI 目录异常仍回退 Codex 会话，单端失败不清空 Claude 缓存', async t => {
  const dataDir = temp(t);
  const session = { timestamp: iso, payload: { rate_limits: rateLimits } };
  writeFileSync(join(dataDir, 'rollout-new.jsonl'), JSON.stringify(session));
  const quota = createQuotaManager({ dataDir, sessionsDir: dataDir, getCatalog: async () => { throw new Error('offline'); } });
  quota.recordClaudeRateLimit(limitInfo);
  const report = await quota.getQuota();
  assert.equal(report.codex.source, 'session');
  assert.equal(report.grok.error, 'offline');
  assert.equal(report.claude.source, 'event');
  report.claude.weekly.usedPercent = 123;
  assert.equal((await quota.getQuota()).claude.weekly.usedPercent, 70);
  quota.shutdown();
});

test('CLI 版本缓存过期时轮询先返回上次结果，同一版本只探测一次', async () => {
  let time = 0, calls = 0, finish;
  const probe = cachedProbe(async () => {
    calls++;
    if (calls === 1) return { available: true, version: 'v1' };
    return new Promise(resolve => { finish = resolve; });
  }, () => time);
  await probe('grok');
  time = 300000;
  const first = probe('grok', true), second = probe('grok', true);
  assert.equal(calls, 2);
  finish({ available: true, version: 'v2' });
  assert.equal((await first).version, 'v1');
  assert.equal((await second).version, 'v1');
  assert.equal((await probe('grok')).version, 'v2');
});

test('Gemini 探测依次使用 GEMINI_BIN、AGY_BIN、本地安装、PATH 和 agy', async t => {
  const dir = temp(t), seen = [];
  const env = { GEMINI_BIN: 'custom', AGY_BIN: 'override', LOCALAPPDATA: dir, PATH: dir };
  const local = join(dir, 'agy', 'bin', 'agy.exe');
  const path = join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  writeFileSync(path, '');
  const run = async (binary, args) => {
    if (binary === 'which') {
      assert.deepEqual(args, ['agy']);
      return path;
    }
    assert.deepEqual(args, ['--version']);
    seen.push(binary);
    return binary === path ? '1.5.22\nextra' : '';
  };
  assert.deepEqual(await detectCli('gemini', { env, run }), { binary: path, version: '1.5.22', available: true });
  assert.deepEqual(seen, ['custom', 'override', ...(process.platform === 'win32' ? [local] : []), path]);
  assert.deepEqual(await detectCli('gemini', { env, run: async () => '' }),
    { binary: 'agy', version: '', available: false });
});

test('agy 1.6.4 models 允许冷启动，解析 Tab 列、过滤第三方并置顶默认模型', async () => {
  let timeout;
  const models = await readGeminiModels('agy-1.6.4', { run: async (binary, args, ms) => {
    timeout = ms;
    return 'Fetching available models...\r\nclaude-opus\tClaude Opus\r\n' +
      'gemini-helium-low\tGemini Helium (Low)\r\ngemini-4-neon-high\tGemini Neon (High)\r\n';
  } });
  assert.equal(timeout, 15000);
  assert.deepEqual(models, [
    { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)', default: true },
    { id: 'gemini-helium-low', name: 'Gemini Helium (Low)' }
  ]);
});

test('agy models 显示名与去重、并发缓存、后台刷新、报错和未登录回退', async () => {
  let time = 0, calls = 0;
  const run = async (binary, args) => {
    assert.deepEqual(args, ['models']);
    if (++calls > 1) throw new Error('offline');
    return 'Models:\r\n  gemini-4-neon-high           Gemini Neon (High)\r\n' +
      'gemini-3.8-flash-high   Gemini Flash\n' + 'gemini-3.8-flash-high   Gemini Flash';
  };
  const read = background => readGeminiModels('agy-cache', { run, now: () => time, background });
  const [one, two] = await Promise.all([read(), read()]);
  assert.deepEqual(one, two);
  assert.deepEqual(one, [{ id: 'gemini-4-neon-high', name: 'Gemini Neon (High)', default: true },
    { id: 'gemini-3.8-flash-high', name: 'Gemini Flash' }]);
  time = 299999;
  await read();
  assert.equal(calls, 1);
  time++;
  assert.deepEqual(await read(true), one);
  const fallback = await read();
  assert.equal(calls, 2);
  assert.deepEqual(fallback.map(m => m.id), ['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium',
    'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.1-pro-high']);
  assert.equal(fallback[0].default, true);
  for (const output of ['', 'Error: failed', 'Please sign in to view available models']) {
    assert.deepEqual(await readGeminiModels('agy-' + output, { run: async () => output }), fallback);
  }
  assert.deepEqual(geminiEfforts.map(e => e.label), ['低', '中', '高 · 默认', '超高', '极限']);
});

test('v1.2 配置补齐 Gemini 和审查默认值，分区更新与非法字段校验', t => {
  const dir = temp(t), file = join(dir, 'config.json'), config = createConfig(dir);
  const { gemini, review, ...legacy } = defaults;
  writeFileSync(file, JSON.stringify(legacy));
  assert.deepEqual(config.loadWithWarnings(), { config: defaults, warnings: [] });
  const saved = config.update({ gemini: { permissionMode: 'accept-edits', effort: 'max' },
    review: { engines: ['gemini', 'codex'], parallelTracks: true, trackPreset: '3-track', scope: 'full' } });
  assert.equal(saved.gemini.model, gemini.model);
  for (const block of [{ model: '' }, { model: '--help' }, { effort: 'ultra' }, { permissionMode: 'acceptEdits' },
    { sandbox: 'read-only' }]) assert.throws(() => config.update({ gemini: block }));
  for (const block of [{ engines: [] }, { engines: 'codex' }, { engines: ['gemini', 'gemini'] },
    { engines: ['other'] }, { parallelTracks: 1 }, { trackPreset: '4-track' }, { scope: 'all' }, { custom: true }]) {
    assert.throws(() => config.update({ review: block }), /review/);
  }
  assert.deepEqual(config.load(), saved);
  writeFileSync(file, JSON.stringify({ ...legacy, review: { ...saved.review, engines: [] }, gemini: { effort: 'unknown' } }));
  const { config: recovered, warnings } = config.loadWithWarnings();
  assert.equal(warnings.length, 2);
  assert.deepEqual(recovered.review, { ...saved.review, engines: review.engines });
  assert.deepEqual(recovered.gemini, gemini);
});

test('仅 ui 保存不覆盖原始 Gemini 和审查分区，不确认 recovery-pending', async t => {
  const { cwd, config, runner, children } = harness(t);
  const file = join(cwd, 'config.json'), pending = file + '.recovery-pending';
  const saved = { gemini: { effort: 'bad', permissionMode: 'plan' }, review: { engines: [] }, future: 1 };
  writeFileSync(file, JSON.stringify(saved));
  writeFileSync(pending, 'guard');
  config.update({ ui: { theme: 'ai-chibi' } });
  assert.deepEqual(JSON.parse(readFileSync(file)), { ...saved, ui: { theme: 'ai-chibi' } });
  assert.equal(readFileSync(pending, 'utf8'), 'guard');
  for (const role of ['gemini', 'review']) {
    await assert.rejects(runner.dispatchTask({ cwd, role, prompt: 'test' }), /恢复尚未确认/);
  }
  assert.equal(children.length, 0);
});

test('Gemini 五种权限模式和 NDJSON stdin 隔离，按 step_index 合并交错回复且去重', async t => {
  const { cwd, runner, children, store } = harness(t);
  for (const permissionMode of ['plan', 'default', 'accept-edits', 'auto', 'bypassPermissions']) {
    const flags = permissionMode === 'default' ? [] : permissionMode === 'bypassPermissions'
      ? ['--dangerously-skip-permissions'] : ['--mode', permissionMode];
    assert.deepEqual(buildArgs('gemini', { ...defaults.gemini, permissionMode }), ['--input-format', 'stream-json',
      '--output-format', 'stream-json', ...(permissionMode === 'plan' ? [] : ['--disable-slash-commands']),
      '--model', defaults.gemini.model, '--effort', 'high', ...flags]);
  }
  const prompt = '中文 "%PATH%" & \n' + '长'.repeat(50000);
  const task = await runner.dispatchTask({ cwd, role: 'gemini', prompt });
  const [child] = children;
  assert.equal(child.binary, 'agy.exe');
  assert.deepEqual(child.args, buildArgs('gemini', defaults.gemini));
  assert.equal(child.prompt, JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
  for (const [step_index, state, text_delta] of [[0, 'ACTIVE', '前'], [1, 'ACTIVE', '后'],
    [0, 'DONE', '端'], [1, 'ACTIVE', '端'], [1, 'DONE', '']]) {
    child.emitLine({ event: 'step_update', step_update: { step_type: 'agent_response', state, step_index, text_delta } });
  }
  child.emitLine({ event: 'result', result: { status: 'SUCCESS', response: '后端' } });
  child.finish();
  assert.equal((await task.done).lastMessage, '后端');
  const { events, stats } = store.snapshot({ engine: 'gemini', role: 'gemini' });
  assert.deepEqual(events.filter(e => e.type === 'agent.message').map(e => e.detail), ['前端', '后端']);
  assert.equal(stats.geminiRuns, 1);
  assert.equal(events[0].title, 'Gemini 协作');
});

test('Gemini init、增长心跳、工具调用与失败、单条 DONE、result 用量和错误', () => {
  const parse = (raw, prior) => normalize('gemini', raw, 'fallback', prior);
  const step = (data, prior) => parse({ event: 'step_update', step_update: data }, prior);
  const [init] = parse({ event: 'init', conversation_id: 'conv', init: { model: 'neon' } });
  assert.equal(init.title, 'Gemini 已连接');
  assert.deepEqual(init.meta, { session_id: 'conv', model: 'neon' });
  assert.equal(parse({ event: 'init' })[0].meta.model, 'fallback');
  for (const thinking_tokens of [0, -1, 2, 3.5, '8', Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(step({ usage: { thinking_tokens } }, 2), []);
  }
  const tool = { step_type: 'tool', step_index: 0, tool_info: { name: 'read', parameters: { file: 'abc' } } };
  const [progress, call] = step({ ...tool, state: 'ACTIVE', usage: { thinking_tokens: 35 } });
  assert.equal(progress.meta.thinking_tokens, 35);
  assert.equal(call.type, 'tool.call');
  assert.equal(call.meta.tool_name, 'read');
  assert.equal(call.detail, '{"file":"abc"}');
  const [done] = step({ ...tool, state: 'DONE', tool_name: 'read', tool_info: { output: 'ok' } });
  assert.equal(done.type, 'tool.result');
  assert.equal(done.meta.item_id, call.meta.item_id);
  assert.equal(done.meta.tool_name, 'read');
  assert.equal(done.detail, 'ok');
  for (const error of ['bad', { message: 'bad' }]) {
    const [failed] = step({ ...tool, state: 'DONE', tool_info: { error } });
    assert.equal(failed.meta.is_error, true);
    assert.equal(failed.detail, 'bad');
  }
  assert.equal(step({ step_type: 'agent_response', state: 'DONE', text_delta: '单条' })[0].detail, '单条');
  const usage = { input_tokens: 123, output_tokens: 10, thinking_tokens: 9, cache_read_tokens: 21 };
  const [stats, message] = parse({ event: 'result', result: { usage, duration_seconds: 1.2346, response: 'ok', status: 'SUCCESS' } });
  assert.deepEqual(stats.meta, { ...usage, cost_usd: 0, duration_ms: 1235, is_error: false });
  assert.equal(message.detail, 'ok');
  const [failure, error] = parse({ event: 'result', result: { status: 'ERROR', error: 'offline' } });
  assert.equal(failure.meta.is_error, true);
  assert.equal(error.type, 'error');
  assert.equal(error.detail, 'offline');
  assert.deepEqual(parse({ event: 'other' }), []);
});

test('agy 1.6.4 usage 从 command.data.groups 选择 Gemini 的 buckets 并换算剩余比例', async t => {
  const buckets = [
    { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly',
      remaining_fraction: 0.2682, reset_time: '2030-01-07T00:00:00Z' },
    { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h',
      remaining_fraction: 0.6931, reset_time: '2030-01-01T05:00:00Z' }
  ];
  const { quota } = quotaHarness(t, { agy(child) {
    const groups = [
      { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 0.95 }] },
      { name: 'Gemini Models', buckets }
    ];
    child.line({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
    child.close();
  } });
  const { gemini } = await quota.getQuota({ refresh: true });
  assert.equal(gemini.source, 'live');
  assert.deepEqual(gemini.fiveHour, { usedPercent: 30.7, windowMinutes: 300,
    resetsAt: '2030-01-01T05:00:00.000Z', resetsAtEpoch: 1893474000 });
  assert.deepEqual(gemini.weekly, { usedPercent: 73.2, windowMinutes: 10080,
    resetsAt: '2030-01-07T00:00:00.000Z', resetsAtEpoch: 1893974400 });
  buckets[0].remaining_fraction = -0.01;
  buckets[1].remaining_fraction = 1.01;
  const refreshed = await quota.getQuota({ refresh: true });
  assert.equal(refreshed.gemini.weekly.usedPercent, 100);
  assert.equal(refreshed.gemini.fiveHour.usedPercent, 0);
});

test('agy usage --json 优先 Gemini Pro 分组，兼容剩余百分比、utilization 和 reset_time', async t => {
  const { quota, calls } = quotaHarness(t, { agy(child) {
    child.line({ plan: 'Basic', models: [
      { name: 'Claude', fiveHour: { usedPercent: 99 } },
      { name: 'Gemini Flash', weekly: { usedPercent: 77 } },
      { name: 'Gemini Pro', plan: 'Ultra', windows: [
        { period: '5h', remainingPercent: 85, reset_time: epoch },
        { type: '7d', utilization: 0.345, resets_at: iso }
      ] }
    ] });
    child.close();
  } });
  const { gemini } = await quota.getQuota();
  assert.deepEqual(calls.filter(c => c.binary === 'gemini').map(c => c.args), [['usage', '--json']]);
  assert.equal(gemini.source, 'live');
  assert.equal(gemini.plan, 'Ultra');
  assert.deepEqual(gemini.fiveHour, { usedPercent: 15, windowMinutes: 300, resetsAt: iso, resetsAtEpoch: epoch });
  assert.deepEqual(gemini.weekly, { usedPercent: 34.5, windowMinutes: 10080, resetsAt: iso, resetsAtEpoch: epoch });
});

test('agy 旧版仅在命令或参数不支持时回退 /usage，解析 JSON 包装和多种窗口字段', async t => {
  for (const [stream, error] of [['stdout', 'unknown command "usage"'], ['stderr', 'Error: unexpected argument "usage".'],
    ['stderr', 'unknown flag: --json']]) {
    const { quota, calls } = quotaHarness(t, { agy(child) {
      if (child.args[0] === 'usage') {
        child[stream].write(error);
        return child.close(2);
      }
      child.line({ result: { response: JSON.stringify({ plan: 'Pro', groups: {
        other: { weekly: { used_percent: 1 } }, gemini: { five_hour: { remaining_percent: 40 }, weekly: { remaining: 23 } }
      } }) } });
      child.close();
    } });
    const { gemini } = await quota.getQuota();
    assert.deepEqual(calls.filter(c => c.binary === 'gemini').map(c => c.args),
      [['usage', '--json'], ['-p', '/usage', '--output-format', 'json']]);
    assert.equal(gemini.fiveHour.usedPercent, 60);
    assert.equal(gemini.weekly.usedPercent, 77);
    assert.equal(gemini.plan, 'Pro');
  }
});

test('agy 未登录或无有效窗口不重试、不泄漏授权信息、不影响其他引擎', async t => {
  for (const data of ['Please sign in', 'authentication required', 'https://accounts.google.com/oauth/callback', '{}']) {
    const { quota, calls } = quotaHarness(t, { agy(child) {
      if (data === '{}') { child.line({}); child.close(); }
      else child.stderr.write(data);
    }, timeouts: { gemini: 500 } });
    const report = await quota.getQuota({ probeClaude: true });
    assert.equal(calls.filter(c => c.binary === 'gemini').length, 1);
    assert.equal(report.gemini.note, data === '{}' ? 'Gemini 额度查询失败，未返回有效窗口' : '请在终端运行 agy 完成登录后采集额度');
    assert.equal(report.gemini.available, false);
    assert.equal(report.gemini.error, undefined);
    for (const key of ['codex', 'grok', 'claude']) assert.equal(report[key].available, true);
  }
});

test('agy 1.6.4 审查启用 plan，带或不带审查模板都不以斜杠命令开头', async t => {
  const { cwd, runner, children } = harness(t);
  for (const reviewTemplate of [true, false]) {
    const prompt = '  /review 检查兼容性';
    const task = await runner.dispatchTask({ cwd, role: 'review', reviewEngines: ['gemini'], reviewTemplate, prompt });
    const child = children.at(-1);
    assert.deepEqual(child.args.slice(-2), ['--mode', 'plan']);
    assert.ok(!child.args.includes('--disable-slash-commands'));
    const { content } = JSON.parse(child.prompt).message;
    assert.doesNotMatch(content, /^\s*\//);
    assert.ok(content.endsWith(prompt));
    finishReview(child);
    await task.done;
  }
});

test('单路审查默认增量并注入清单，全量可通过配置选择，临时权限无法解锁', async t => {
  const { cwd, config, runner, children, store } = harness(t);
  const task = { role: 'review', cwd, prompt: '查兼容性', changedFiles: ['lib/a.mjs', 'b c.js'] };
  const single = await runner.dispatchTask(task);
  assert.equal(single.role, 'review');
  assert.equal(single.engine, 'claude');
  assert.equal(single.scope, 'incremental');
  for (const part of ['本次更新/变更部分', 'git status', 'git diff', 'git diff --cached', '直接受影响的接口边界',
    '本次变更文件清单', ...task.changedFiles, 'P0', 'P1', 'P2', 'VERDICT: PASS', 'VERDICT: CHANGES_REQUESTED']) {
    assert.ok(children[0].prompt.includes(part), part);
  }
  children[0].finish();
  await single.done;
  config.update({ review: { engines: ['gemini'], scope: 'full' }, gemini: { permissionMode: 'bypassPermissions' } });
  const full = await runner.dispatchTask({ ...task, permissionMode: 'auto' });
  assert.equal(full.engine, 'gemini');
  assert.equal(full.scope, 'full');
  const text = JSON.parse(children[1].prompt).message.content;
  assert.match(text, /只读审查整个项目/);
  assert.match(text, /本次变更文件清单/);
  assert.doesNotMatch(text, /git diff/);
  assert.deepEqual(children[1].args.slice(-2), ['--mode', 'plan']);
  children[1].finish();
  await full.done;
  assert.equal(store.snapshot().pipelines.length, 0);
});

function finishReview(child, verdict = 'PASS', status = 'SUCCESS') {
  const text = verdict === 'UNKNOWN' ? '无结论' : 'VERDICT: ' + verdict;
  if (child.binary === 'agy.exe') child.emitLine({ event: 'result', result: { status, response: text } });
  else if (child.binary === 'codex.exe') child.emitLine({ type: 'item.completed', item: { type: 'agent_message', text } });
  else child.emitLine({ type: 'result', result: text });
  child.finish();
}

const trackNames = ['前端与交互审查', '后端与契约审查', '安全权限与回归审查'];
for (const n of [2, 3]) {
  test('同引擎 ' + n + '-track 并行分身，快照、完成事件和重启回放一致', async t => {
    const { cwd, config, runner, children, store } = harness(t);
    config.update({ review: { parallelTracks: true, trackPreset: n + '-track' } });
    const { pipelineId, done } = await runner.dispatchTask({ cwd, role: 'review', prompt: '审查' });
    assert.equal(children.length, n);
    const [group] = store.snapshot({ runId: pipelineId }).pipelines;
    assert.equal(group.kind, 'review');
    assert.equal(group.reviewScope, 'incremental');
    assert.deepEqual(group.reviewRuns.map(r => r.track), trackNames.slice(0, n));
    for (const [i, child] of children.entries()) {
      assert.equal(child.binary, 'claude.exe');
      assert.ok(child.prompt.includes(trackNames[i]));
    }
    finishReview(children.at(-1));
    await tick();
    assert.equal(store.snapshot().pipelines[0].stages.review.status, 'running');
    for (const child of children.slice(0, -1)) finishReview(child);
    assert.equal((await done).verdict, 'PASS');
    const { pipelines: [final], events } = createStore(cwd).snapshot();
    assert.equal(final.verdict, 'PASS');
    assert.equal(final.stages.review.verdict, 'PASS');
    assert.deepEqual(final.reviewRuns, group.reviewRuns.map(r => ({ ...r, status: 'completed', verdict: 'PASS' })));
    assert.deepEqual(events.at(-1).meta.reviewSummary, final.reviewRuns);
    assert.equal(events.at(-1).meta.verdict, 'PASS');
  });
}

const allEngines = ['claude', 'codex', 'grok', 'gemini'];
for (const n of [2, 3, 4]) {
  test(n + ' 引擎交叉审查独立使用各自模型并强制只读，裁决按变更、未知、通过排序', async t => {
    const { cwd, config, runner, children, store } = harness(t);
    config.update({ claudeReview: { model: 'my-claude', permissionMode: 'bypassPermissions' },
      codex: { model: 'my-codex', sandbox: 'danger-full-access' },
      grok: { model: 'my-grok', permissionMode: 'bypassPermissions' },
      gemini: { model: 'my-gemini', permissionMode: 'bypassPermissions' } });
    const reviewEngines = allEngines.slice(0, n);
    const group = await runner.dispatchTask({ cwd, role: 'review', prompt: '审查', reviewEngines,
      permissionMode: 'bypassPermissions', sandbox: 'danger-full-access', reviewScope: 'full' });
    assert.equal(children.length, n);
    const expected = ['PASS', 'PASS', 'UNKNOWN', 'CHANGES_REQUESTED'];
    for (const [i, child] of children.entries()) {
      const engine = reviewEngines[i];
      assert.ok(child.args.includes('my-' + engine));
      const flag = { claude: '--permission-mode', codex: '-s', grok: '--permission-mode', gemini: '--mode' }[engine];
      assert.equal(child.args[child.args.indexOf(flag) + 1], engine === 'codex' ? 'read-only' : 'plan');
      assert.doesNotMatch(child.args.join(' '), /bypass|dangerously/);
      finishReview(child, expected[i]);
    }
    assert.equal((await group.done).verdict, expected[n - 1]);
    const [pipeline] = store.snapshot().pipelines;
    assert.deepEqual(pipeline.reviewRuns.map(r => r.engine), reviewEngines);
    assert.deepEqual(pipeline.reviewRuns.map(r => r.verdict), expected.slice(0, n));
    assert.equal(pipeline.verdict, expected[n - 1]);
    assert.equal(pipeline.stages.review.verdict, pipeline.verdict);
  });
}

test('多引擎分轨轮询与额外复核，进程数为引擎数和分轨数的较大值', async t => {
  for (const [engines, count] of [[2, 3], [4, 2], [4, 3]]) {
    const { cwd, runner, store, children } = harness(t);
    const selected = allEngines.slice(0, engines);
    const group = await runner.dispatchTask({ cwd, role: 'review', prompt: '检查', reviewEngines: selected,
      parallelTracks: true, trackPreset: count + '-track' });
    const { reviewRuns } = store.snapshot().pipelines[0];
    assert.equal(children.length, Math.max(engines, count));
    assert.equal(reviewRuns.length, children.length);
    for (const [i, run] of reviewRuns.entries()) {
      assert.equal(run.engine, selected[i % engines]);
      assert.equal(run.track, i < count ? trackNames[i] : '综合交叉复核');
      assert.ok(children[i].prompt.includes(run.track));
      finishReview(children[i]);
    }
    assert.equal((await group.done).verdict, 'PASS');
  }
});

test('四引擎开发完成后并行审查，注入开发摘要和增量清单，Gemini ERROR 阻止采纳 PASS', async t => {
  const { cwd, runner, store, children } = harness(t);
  const group = await runner.dispatchPipeline({ cwd, backendPrompt: 'b', frontendPrompt: 'f', grokPrompt: 'g',
    geminiPrompt: 'a', geminiModel: 'gemini-custom', geminiEffort: 'max', parallelDev: true,
    reviewEngines: ['codex', 'gemini'], changedFiles: ['lib/example.mjs'], reviewPrompt: '查回归' });
  assert.equal(children.length, 4);
  for (const child of children.slice(0, 3)) child.finish();
  await tick();
  assert.equal(children.length, 4);
  const agy = children[3];
  assert.ok(agy.args.includes('gemini-custom') && agy.args.includes('max'));
  agy.emitLine({ event: 'result', result: { status: 'SUCCESS', response: '已补齐测试' } });
  agy.finish();
  await tick();
  assert.equal(children.length, 6);
  for (const child of children.slice(4)) {
    for (const text of ['已补齐测试', '查回归', 'lib/example.mjs', 'git diff']) assert.ok(child.prompt.includes(text));
  }
  children[5].emitLine({ event: 'step_update', step_update: {
    state: 'DONE', step_type: 'agent_response', text_delta: 'VERDICT: PASS' } });
  finishReview(children[5], 'PASS', 'ERROR');
  await tick();
  assert.equal(store.snapshot().pipelines[0].status, 'running');
  finishReview(children[4]);
  assert.deepEqual(await group.done, { pipelineId: group.pipelineId, status: 'failed', verdict: undefined });
  const { pipelines: [pipeline], events } = store.snapshot();
  assert.equal(pipeline.kind, 'pipeline');
  assert.equal(pipeline.stages.gemini.status, 'completed');
  assert.equal(pipeline.stages.review.status, 'failed');
  assert.equal(pipeline.verdict, null);
  assert.deepEqual(pipeline.reviewRuns.map(r => r.verdict), ['PASS', null]);
  assert.equal(events.at(-1).meta.reviewSummary[1].status, 'failed');
  assert.ok(events.some(e => e.type === 'error' && e.detail === 'ERROR'));
});

test('stopRun(pipelineId) 停止所有并行子审查，保留已完成分路并拒绝部分 PASS', async t => {
  for (const completed of [0, 1]) {
    const { cwd, runner, children, store } = harness(t);
    const group = await runner.dispatchTask({ cwd, role: 'review', prompt: '检查', reviewEngines: allEngines });
    if (completed) finishReview(children[0]);
    const ids = store.snapshot().pipelines[0].reviewRuns.map(r => r.runId);
    assert.deepEqual(runner.stopRun(group.pipelineId).runIds, ids.slice(completed));
    assert.equal((await group.done).status, 'stopped');
    const { stats, pipelines: [pipeline], events } = store.snapshot();
    assert.equal(stats.activeRunCount, 0);
    assert.equal(pipeline.verdict, null);
    assert.equal(pipeline.stages.review.status, 'stopped');
    assert.ok(pipeline.reviewRuns.slice(completed).every(r => r.status === 'stopped' && r.verdict === null));
    assert.deepEqual(pipeline.reviewRuns, events.at(-1).meta.reviewSummary);
  }
});

test('并行审查参数与选中分区预检在所有开发进程之前，未使用分区不影响派发', async t => {
  const { cwd, runner, children } = harness(t);
  const options = { cwd, backendPrompt: '开发' };
  for (const invalid of [{ reviewEngines: [] }, { reviewEngines: ['codex', 'codex'] }, { reviewEngines: ['other'] },
    { parallelTracks: 1 }, { reviewScope: 'other' }, { trackPreset: '4-track' }, { changedFiles: 'a' },
    { changedFiles: [' '] }, { changedFiles: [4] }]) {
    await assert.rejects(runner.dispatchPipeline({ ...options, ...invalid }));
  }
  writeFileSync(join(cwd, 'config.json'), JSON.stringify({ ...defaults,
    review: { engines: ['claude', 'gemini'] }, gemini: { permissionMode: 'invalid' } }));
  await assert.rejects(runner.dispatchPipeline(options), /gemini.permissionMode/);
  assert.equal(children.length, 0);
  const task = await runner.dispatchTask({ cwd, role: 'review', prompt: '审查', reviewEngines: ['grok'] });
  finishReview(children[0]);
  assert.equal((await task.done).verdict, 'PASS');
});

test('旧 Gemini 孤儿任务回收时保留引擎标识', t => {
  const dir = temp(t);
  createStore(dir).append({ _run_id: 'orphan', _role: 'gemini', type: 'dispatch.started', meta: {} });
  const { events, runs } = createStore(dir).snapshot();
  assert.equal(events.at(-1)._engine, 'gemini');
  assert.equal(runs[0].status, 'stopped');
});

test('Gemini 分组缺少周窗口时不拼接其他模型的数据，普通失败不触发 /usage', async t => {
  let offline = false;
  const { quota, calls } = quotaHarness(t, { agy(child) {
    if (offline) {
      child.stderr.write('connection failed');
      return child.close(1);
    }
    child.line({ plan_type: 'Pro', model_groups: [
      { group_name: 'Gemini Pro', windows: { '5h': { used_percent: 36, resetsAt: epoch } } },
      { group_name: 'Other', windows: { '5h': { usedPercent: 0 }, weekly: { usedPercent: 73 } } }
    ] });
    child.close();
  } });
  const { gemini } = await quota.getQuota();
  assert.equal(gemini.fiveHour.usedPercent, 36);
  assert.equal(gemini.fiveHour.resetsAt, iso);
  assert.equal(gemini.weekly, null);
  assert.equal(gemini.plan, 'Pro');
  offline = true;
  const refreshed = await quota.getQuota({ refresh: true });
  assert.equal(refreshed.gemini.source, 'cache');
  assert.equal(refreshed.gemini.fiveHour.usedPercent, 36);
  assert.ok(!calls.some(c => c.args.includes('/usage')));
});

test('Gemini 审查正文 PASS 不能替代 SUCCESS，协议错误不会被后续成功覆盖', async t => {
  const { cwd, runner, children, store } = harness(t);
  const success = { event: 'result', result: { status: 'SUCCESS', response: 'VERDICT: PASS' } };
  for (const packets of [[], [{ event: 'result', result: { error: 'offline' } }],
    [{ event: 'result', result: { response: 'VERDICT: PASS' } }],
    [{ event: 'result', result: { status: 'SUCCESS', error: 'incomplete' } }],
    [{ event: 'error', error: 'protocol' }, success],
    [{ event: 'result', result: { status: 'ERROR' } }, success]]) {
    const task = await runner.dispatchTask({ cwd, role: 'review', reviewEngines: ['gemini'], prompt: '审查' });
    const child = children.at(-1);
    child.emitLine({ event: 'step_update', step_update: {
      step_type: 'agent_response', state: 'DONE', text_delta: 'VERDICT: PASS' } });
    for (const packet of packets) child.emitLine(packet);
    child.finish();
    const result = await task.done;
    assert.equal(result.status, 'failed', JSON.stringify(packets));
    assert.equal(result.verdict, undefined);
    const { runs, events } = store.snapshot({ runId: task.runId });
    assert.equal(runs[0].verdict, undefined);
    assert.ok(events.some(e => e.type === 'error'));
    assert.equal(events.at(-1).status, 'failed');
  }
});

test('Gemini 交错回复必须全部结束，空 ACTIVE 也会阻止审查组通过', async t => {
  const { cwd, runner, children, store } = harness(t);
  for (const closed of [false, true]) {
    const group = await runner.dispatchTask({ cwd, role: 'review', reviewEngines: ['gemini', 'codex'], prompt: '审查' });
    const [agy, codex] = children.slice(-2);
    const step = (step_index, state, text_delta = '') => agy.emitLine({ event: 'step_update',
      step_update: { step_type: 'agent_response', step_index, state, text_delta } });
    step(0, 'ACTIVE');
    step(1, 'ACTIVE', 'VERDICT: ');
    step(1, 'DONE', 'PASS');
    if (closed) step(0, 'DONE');
    agy.emitLine({ event: 'result', result: { status: 'SUCCESS' } });
    agy.finish();
    finishReview(codex);
    const result = await group.done;
    assert.equal(result.status, closed ? 'completed' : 'failed');
    assert.equal(result.verdict, closed ? 'PASS' : undefined);
    const [pipeline] = store.snapshot({ runId: group.pipelineId }).pipelines;
    assert.equal(pipeline.reviewRuns[0].verdict, closed ? 'PASS' : null);
  }
});

test('Gemini 开发缺少成功终态或收到损坏的协议行时不启动后续审查', async t => {
  for (const malformed of [false, true]) {
    const { cwd, runner, children } = harness(t);
    const group = await runner.dispatchPipeline({ cwd, geminiPrompt: '开发' });
    if (malformed) {
      children[0].stdout.write('{"event":\n');
      children[0].emitLine({ event: 'result', result: { status: 'SUCCESS' } });
    }
    children[0].finish();
    await tick();
    assert.equal(children.length, 1);
    assert.equal((await group.done).status, 'failed');
  }
});

test('Grok 审查独立提取最终裁决，正文和 result 冲突时始终要求修改', async t => {
  const { cwd, runner, children, store } = harness(t);
  const pass = 'VERDICT: PASS', changes = 'VERDICT: CHANGES_REQUESTED';
  for (const [body, final, expected] of [[pass, changes, 'CHANGES_REQUESTED'], [changes, pass, 'CHANGES_REQUESTED'],
    ['审查完成', pass, 'PASS'], ['审查完成', changes, 'CHANGES_REQUESTED'], [pass, '摘要', 'PASS']]) {
    const group = await runner.dispatchTask({ cwd, role: 'review', reviewEngines: ['grok', 'claude'], prompt: '检查' });
    const [grok, claude] = children.slice(-2);
    grok.emitLine({ type: 'assistant', message: { content: body } });
    grok.emitLine({ type: 'result', result: '结论\n' + final });
    grok.finish();
    finishReview(claude);
    assert.equal((await group.done).verdict, expected);
    const { pipelines, runs, events } = store.snapshot({ runId: group.pipelineId, engine: 'grok' });
    assert.equal(pipelines[0].reviewRuns[0].verdict, expected);
    assert.equal(runs[0].verdict, expected);
    assert.deepEqual(events.filter(e => e.type === 'agent.message').map(e => e.detail), [body]);
  }
});

test('pipeline.started 写入失败也要等已启动的子进程关闭，退出码为零仍报告失败', async t => {
  const stopped = [];
  const { cwd, runner, children, store } = harness(t, { terminate: child => stopped.push(child) });
  const append = store.append;
  store.append = event => {
    if (event.type === 'pipeline.started') throw new Error('EBUSY');
    return append(event);
  };
  const group = await runner.dispatchPipeline({ cwd, backendPrompt: '开发' });
  await tick();
  assert.equal(stopped[0], children[0]);
  assert.equal(children[0].prompt, '');
  assert.equal(store.snapshot().pipelines[0].canStop, true);
  children[0].finish(0);
  assert.equal((await group.done).status, 'failed');
  const { events } = store.snapshot();
  assert.equal(events.at(-1).type, 'pipeline.finished');
  assert.equal(events.find(e => e.type === 'dispatch.finished').status, 'failed');
});

test('串行流水线阶段日志 EBUSY 时停止子进程并等到终态才报告失败', async t => {
  const stopped = [];
  const { cwd, runner, children, store } = harness(t, { terminate: child => stopped.push(child) });
  const append = store.append;
  store.append = event => {
    if (event.type === 'pipeline.stage' && event.status === 'running') throw new Error('EBUSY');
    return append(event);
  };
  const group = await runner.dispatchPipeline({ cwd, backendPrompt: '开发', frontendPrompt: '不得启动' });
  await tick();
  assert.deepEqual(stopped, [children[0]]);
  assert.equal(store.snapshot().pipelines[0].canStop, true);
  children[0].finish(null);
  assert.equal((await group.done).status, 'failed');
  assert.equal(children.length, 1);
  const { events, stats } = store.snapshot();
  assert.equal(stats.activeRunCount, 0);
  assert.deepEqual(events.slice(-2).map(e => e.type), ['dispatch.finished', 'pipeline.finished']);
  assert.match(events.at(-1).detail, /EBUSY/);
});

test('并行审查阶段日志异常时保留整组停止能力，等待最晚关闭的子进程并更新摘要', async t => {
  const stopped = [];
  const { cwd, runner, children, store } = harness(t, { terminate: child => stopped.push(child) });
  const append = store.append;
  store.append = event => {
    if (event.type === 'pipeline.stage' && event.status === 'running' && event._engine === 'grok') throw new Error('EBUSY');
    return append(event);
  };
  const group = await runner.dispatchTask({ cwd, role: 'review', reviewEngines: ['grok', 'claude'], prompt: '检查' });
  finishReview(children[1]);
  await tick();
  assert.deepEqual(stopped, [children[0]]);
  const [pipeline] = store.snapshot().pipelines;
  assert.equal(pipeline.canStop, true);
  assert.deepEqual(runner.stopRun(group.pipelineId).runIds, [pipeline.reviewRuns[0].runId]);
  assert.equal(stopped.length, 2);
  assert.ok(!store.snapshot().events.some(e => e.type === 'pipeline.finished'));
  children[0].finish(null);
  assert.equal((await group.done).status, 'stopped');
  const { events, pipelines } = store.snapshot();
  assert.equal(events.at(-1).type, 'pipeline.finished');
  assert.equal(events.filter(e => e.type === 'dispatch.finished').length, 2);
  assert.deepEqual(pipelines[0].reviewRuns.map(r => [r.status, r.verdict]), [['stopped', null], ['completed', 'PASS']]);
  assert.equal(pipelines[0].verdict, null);
});

test('空分区、ui 和有效的 false 字段都不能代替显式确认恢复', async t => {
  const { cwd, config, runner, children } = harness(t);
  const file = join(cwd, 'config.json'), pending = file + '.recovery-pending';
  const saved = { gemini: { model: 'custom' }, future: 1 };
  writeFileSync(file, JSON.stringify(saved));
  writeFileSync(pending, 'guard');
  for (const key of Object.keys(defaults).filter(key => key !== 'defaultCwd' && key !== 'ui')) {
    config.update({ [key]: {} });
    config.update({ ui: { theme: 'ai-chibi' }, [key]: {}, review: {} });
    assert.equal(readFileSync(pending, 'utf8'), 'guard');
    assert.deepEqual(JSON.parse(readFileSync(file)), { ...saved, ui: { theme: 'ai-chibi' } });
    await assert.rejects(runner.dispatchPipeline({ cwd, backendPrompt: '开发' }), /恢复尚未确认/);
  }
  assert.throws(() => config.update({ review: { unknown: 1 } }), /未知配置字段/);
  assert.equal(readFileSync(pending, 'utf8'), 'guard');
  const patch = { gemini: {}, review: { parallelTracks: false } };
  assert.throws(() => config.update(patch), { code: 'CONFIG_REPAIR_REQUIRED' });
  assert.equal(readFileSync(pending, 'utf8'), 'guard');
  config.update(patch, { repair: true });
  assert.equal(fs.existsSync(pending), false);
  const task = await runner.dispatchTask({ cwd, role: 'review', prompt: '审查' });
  finishReview(children[0]);
  assert.equal((await task.done).verdict, 'PASS');
});

test('明确 groups 仅采纳 Gemini 父分组，无有效窗口时返回不可用或保留原缓存', async t => {
  const other = { name: 'Claude and GPT models', buckets: [{ id: 'gemini-5h', window: '5h', usedPercent: 97 }] };
  let groups = [other, { name: 'Pro', weekly: { usedPercent: 80 } }];
  const { quota, calls, file } = quotaHarness(t, { agy(child) {
    child.line({ fiveHour: { usedPercent: 88 }, command: { data: { groups } } });
    child.close();
  } });
  const read = async () => (await quota.getQuota({ refresh: true })).gemini;
  const empty = await read();
  assert.equal(empty.available, false);
  assert.equal(empty.fiveHour, null);
  assert.equal(empty.weekly, null);
  groups.push({ name: 'Gemini Pro', buckets: [{ window: '5h', usedPercent: 26 }] });
  const live = await read();
  assert.equal(live.source, 'live');
  assert.equal(live.fiveHour.usedPercent, 26);
  for (groups of [[], [other], [other, { name: 'Gemini', buckets: [{ window: '5h' }] }]]) {
    const cached = await read();
    assert.equal(cached.source, 'cache');
    assert.equal(cached.updatedAt, live.updatedAt);
    assert.deepEqual(cached.fiveHour, live.fiveHour);
    assert.equal(cached.weekly, null);
    assert.doesNotMatch(cached.note, /登录/);
    assert.deepEqual(JSON.parse(readFileSync(file)).gemini.fiveHour, live.fiveHour);
  }
  assert.ok(!calls.some(c => c.args.includes('/usage')));
});

test('Gemini 桶去掉显示名后仍继承父分组，ID 和名称仅标识 5h 与周窗口', async t => {
  for (const buckets of [
    [{ id: 'gemini-5h', window: '5h' }, { id: 'gemini-weekly', window: 'weekly' }],
    [{ id: 'gemini-5h' }, { name: 'Gemini Weekly Limit Remaining' }],
    [{ name: 'Five Hour Limit Remaining' }, { id: 'gemini-weekly' }]
  ]) {
    const { quota } = quotaHarness(t, { agy(child) {
      child.line({ groups: [
        { name: 'Gemini Flash', buckets: [{ window: 'weekly', usedPercent: 99 }] },
        { name: 'Gemini Pro', buckets: buckets.map((bucket, i) => ({ ...bucket, usedPercent: 20 + i })) }
      ] });
      child.close();
    } });
    const { gemini } = await quota.getQuota();
    assert.equal(gemini.fiveHour.usedPercent, 20);
    assert.equal(gemini.weekly.usedPercent, 21);
  }
});

function mockAuthUrl(base = 'https://example.org/authorize') {
  const url = new URL(base);
  url.searchParams.set('token', 'fixture-secret');
  return url.href;
}

test('agy 区域、代理和普通失败不回退、不提示登录，也不回显 URL 或 token', async t => {
  for (const error of ['Unsupported region', 'not supported', 'unsupported proxy', 'usage of agy', 'command not found']) {
    const { quota, calls, file } = quotaHarness(t, { agy(child) {
      child.stderr.write(error + ' ' + mockAuthUrl());
      child.close(1);
    } });
    const { gemini } = await quota.getQuota();
    assert.equal(calls.filter(c => c.binary === 'gemini').length, 1);
    assert.equal(gemini.available, false);
    assert.match(gemini.note, /失败/);
    assert.doesNotMatch(JSON.stringify(gemini) + readFileSync(file, 'utf8'), /登录|example\.org|secret/);
  }
});

test('agy 登录提示不沿用到下一次进程异常，异常中的授权信息不进入报告或缓存', async t => {
  let first = true;
  const { quota, file } = quotaHarness(t, { agy(child) {
    if (first) child.stderr.write('authentication required');
    else child.emit('error', new Error(mockAuthUrl()));
  } });
  assert.match((await quota.getQuota()).gemini.note, /登录/);
  first = false;
  const { gemini } = await quota.getQuota({ refresh: true });
  assert.match(gemini.error, /查询失败/);
  assert.doesNotMatch(JSON.stringify(gemini), /登录|example\.org|secret/);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /example\.org|secret/);
});

test('agy 明确不支持 --json 时只回退一次，按回退结果区分未登录与查询失败', async t => {
  for (const login of [true, false]) {
    const { quota, calls } = quotaHarness(t, { agy(child) {
      if (child.args[0] === 'usage') child.stderr.write('--json is not supported');
      else child.stdout.write(login ? 'Please sign in ' + mockAuthUrl('https://accounts.google.com/oauth/') : 'unsupported proxy');
      child.close(1);
    } });
    const { gemini } = await quota.getQuota();
    assert.deepEqual(calls.filter(c => c.binary === 'gemini').map(c => c.args),
      [['usage', '--json'], ['-p', '/usage', '--output-format', 'json']]);
    assert.equal(gemini.note.includes('登录'), login);
    assert.doesNotMatch(JSON.stringify(gemini), /https|secret/);
  }
});

test('缺失 _engine 的旧日志在任务、事件筛选、详情和回收终态中使用相同的角色映射', t => {
  const dir = temp(t), writer = createStore(dir);
  const mapping = { backend: 'codex', frontend: 'claude', review: 'claude', grok: 'grok', gemini: 'gemini' };
  for (const role of Object.keys(mapping)) {
    writer.append({ _run_id: role, _role: role, type: 'dispatch.started' });
  }
  const store = createStore(dir);
  for (const [role, engine] of Object.entries(mapping)) {
    const { runs, events } = store.snapshot({ role, engine });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].engine, engine);
    assert.equal(runs[0].status, 'stopped');
    assert.deepEqual(events.map(e => e.type), ['dispatch.started', 'dispatch.finished']);
    assert.deepEqual(events.map(e => e._engine), [engine, engine]);
    assert.equal(store.getEventDetail(events[0].id)._engine, engine);
  }
});

test('Gemini 审查组只写入 pipeline.started 后崩溃，回收和重放保留初始身份', t => {
  const dir = temp(t);
  createStore(dir).append({ _run_id: 'group', _pipeline_id: 'group', _role: 'review', _engine: 'gemini',
    type: 'pipeline.started', status: 'running', meta: { kind: 'review' } });
  for (let i = 0; i < 2; i++) {
    const store = createStore(dir);
    const { pipelines, events } = store.snapshot({ role: 'review', engine: 'gemini' });
    assert.equal(pipelines[0].role, 'review');
    assert.equal(pipelines[0].engine, 'gemini');
    assert.equal(pipelines[0].status, 'stopped');
    assert.deepEqual(events.map(e => e.type), ['pipeline.started', 'pipeline.finished']);
    assert.equal(events.at(-1)._role, 'review');
    assert.equal(events.at(-1)._engine, 'gemini');
    assert.equal(store.snapshot({ engine: 'codex' }).events.length, 0);
  }
});

test('buildArgs 按显式审查角色锁定四引擎权限，不改变开发配置', () => {
  for (const engine of allEngines) {
    const settings = { ...defaults[engine === 'claude' ? 'claudeReview' : engine],
      permissionMode: 'bypassPermissions', sandbox: 'danger-full-access' };
    const args = buildArgs(engine, settings, 'review');
    const flag = engine === 'codex' ? '-s' : engine === 'gemini' ? '--mode' : '--permission-mode';
    assert.ok(args.includes(flag));
    assert.equal(args[args.indexOf(flag) + 1], engine === 'codex' ? 'read-only' : 'plan');
    assert.doesNotMatch(args.join(' '), /bypass|danger/i);
    assert.match(buildArgs(engine, settings).join(' '), /bypass|danger/i);
  }
});

test('SPEC 第 3 节两处审查入口均说明忽略权限覆盖且强制只读', () => {
  const section = readFileSync('SPEC.md', 'utf8').split('## 3. MCP')[1].split('\n## 4.')[0];
  for (const tool of ['dispatch_review_task', 'app_dispatch_task']) {
    const row = section.split('\n').find(line => line.startsWith('| `' + tool + '` |'));
    assert.match(row.split('|').at(-2), /忽略.*sandbox.*permissionMode.*强制只读/);
  }
});

const usageEvent = (engine, meta, extra = {}) => ({
  type: 'usage', id: engine, _engine: engine, _role: 'review', _run_id: engine, _ts: iso, meta, ...extra
});
const history = (dir, name) => readFileSync(join(dir, name + '-history.jsonl'), 'utf8').trim()
  .split('\n').filter(Boolean).map(line => JSON.parse(line));

test('用量账本区分四端缓存、推理和费用，保留零值并排除纯速率限制', t => {
  const dir = temp(t), store = createStore(dir);
  const codex = usageEvent('codex', { input_tokens: 1202575, cached_input_tokens: 1143648,
    cache_read_tokens: 1, cache_write_input_tokens: 9, reasoning_output_tokens: 37, output_tokens: 70,
    cost_usd: 0.0123, duration_ms: 245.9, model: 'test' });
  store.append(codex);
  store.append(codex);
  store.append(usageEvent('claude', { input_tokens: 7, cache_read_input_tokens: 20, cache_creation_input_tokens: 4,
    output_tokens: 15, output_tokens_details: { thinking_tokens: 6 }, thinking_tokens: 2 }));
  store.append(usageEvent('grok', { inputTokens: 3, outputTokens: 7, cacheReadTokens: 11,
    cacheWriteTokens: 2, reasoningTokens: 4 }));
  const [entry] = normalize('gemini', { event: 'result', result: { status: 'SUCCESS',
    usage: { input_tokens: 50, output_tokens: 9, thinking_tokens: 10, cache_read_tokens: 30, cache_write_tokens: 5 } } });
  store.append(usageEvent('gemini', entry.meta));
  store.append(usageEvent('claude', { rate_limit_info: limitInfo }, { id: 'limit', title: '速率限制' }));
  store.append(usageEvent('claude', {}, { id: 'empty', title: '速率限制' }));
  const rows = history(dir, 'usage');
  assert.deepEqual(rows[0], { id: 'codex', ts: iso, engine: 'codex', role: 'review', runId: 'codex', model: 'test',
    inputTokens: 58927, outputTokens: 70, cacheReadTokens: 1143648, cacheWriteTokens: 9, reasoningTokens: 37,
    totalTokens: 1202645, costUsd: 0.0123, durationMs: 245 });
  assert.deepEqual(rows.slice(1).map(row => [row.engine, row.inputTokens, row.outputTokens, row.cacheReadTokens,
    row.cacheWriteTokens, row.reasoningTokens, row.totalTokens]), [
    ['claude', 7, 15, 20, 4, 6, 46], ['grok', 3, 7, 11, 2, 4, 23], ['gemini', 20, 9, 30, 5, 10, 69]
  ]);
  assert.equal(normalizeUsage(usageEvent('gemini', { input_tokens: 2, cache_read_tokens: 8,
    thinking_tokens: 3, output_tokens: 1 })).totalTokens, 14);
  assert.equal(normalizeUsage(usageEvent('claude', { input_tokens: 0, rate_limit_info: limitInfo })).totalTokens, 0);
  assert.equal(normalizeUsage(usageEvent('codex', { input_tokens: 2, cache_read_tokens: 8 })).totalTokens, 2);
  const invalid = normalizeUsage(usageEvent('grok', { input_tokens: -2, output_tokens: Infinity,
    reasoning_tokens: NaN, cost_usd: -1, duration_ms: Infinity }));
  for (const value of Object.values(invalid).filter(value => typeof value === 'number')) assert.equal(value, 0);
});

test('首次回填与事件索引共用一轮分块扫描，忽略坏行、重复 ID，重启不再扫描', t => {
  const dir = temp(t), file = join(dir, 'events.jsonl');
  const start = { ...base, _ts: iso, type: 'dispatch.started', meta: { model: 'legacy' } };
  const token = usageEvent('codex', { input_tokens: 42 }, { ...base, _engine: undefined });
  const limit = usageEvent('claude', { rate_limit_info: { ...limitInfo, planTier: 'pro' } }, { title: '速率限制' });
  const long = { ...base, type: 'agent.message', _ts: iso, detail: '分块'.repeat(120000) };
  writeFileSync(file, 'invalid\nnull\n' + [start, long, token, token, limit,
    { ...base, _ts: iso, type: 'dispatch.finished', status: 'completed' }].map(row => JSON.stringify(row)).join('\n') + '\n');
  const original = fs.readFileSync;
  const guard = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    assert.notEqual(path, file);
    return original(path, ...args);
  });
  const read = t.mock.method(fs, 'readSync');
  syncBuiltinESMExports();
  try {
    const store = createStore(dir);
    assert.equal(store.snapshot({ includeEvents: false }).stats.totalEvents, 6);
    assert.equal(read.mock.calls.filter(({ arguments: args }) => args[4] === 0 && args[3]).length, 1);
    assert.ok(read.mock.calls.every(({ arguments: args }) => args[3] <= 256 * 1024));
  } finally {
    guard.mock.restore();
    read.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(history(dir, 'usage').length, 1);
  assert.equal(history(dir, 'usage')[0].model, 'legacy');
  assert.deepEqual(history(dir, 'quota'), [{ engine: 'claude', ts: iso, source: 'event', plan: 'Pro',
    fiveHourPercent: 15.3, fiveHourResetsAt: iso, weeklyPercent: 70, weeklyResetsAt: iso }]);
  const analytics = createAnalytics(dir, { now: () => Date.parse(iso), scanEvents: () => assert.fail('重复回填') });
  assert.equal(analytics.getStats().totals.totalTokens, 42);
  assert.equal(analytics.getStats().byEngine.claude.quotaSummary.sampleCount, 1);
  const empty = temp(t);
  writeFileSync(join(empty, 'events.jsonl'), 'bad\n');
  createAnalytics(empty);
  createAnalytics(empty, { scanEvents: () => assert.fail('空账本重复回填') });
  assert.deepEqual(history(empty, 'usage'), []);
});

test('额度账本只用有效缓存初始化，跨实例按引擎节流，任一窗口变化立即追加', t => {
  const dir = temp(t);
  let time = Date.parse(iso);
  const now = () => time;
  writeFileSync(join(dir, 'quota-history.jsonl'), '');
  writeFileSync(join(dir, 'quota-cache.json'), JSON.stringify({
    grok: { engine: 'grok', available: true, updatedAt: iso, weekly: { usedPercent: 0 } },
    claude: { engine: 'claude', available: false, updatedAt: iso, weekly: { usedPercent: 4 } },
    codex: { engine: 'codex', available: true, updatedAt: iso, fiveHour: {} }
  }));
  const analytics = createAnalytics(dir, { now }), other = createAnalytics(dir, { now });
  const manager = createQuotaManager({ dataDir: dir, now, analytics });
  t.after(manager.shutdown);
  manager.recordClaudeRateLimit(limitInfo);
  time += 899999;
  other.recordQuota('grok', { weekly: { usedPercent: 0 } }, 'live');
  manager.recordClaudeRateLimit(limitInfo, 'Pro');
  assert.equal(history(dir, 'quota').length, 2);
  time++;
  other.recordQuota('grok', { weekly: { usedPercent: 0 } }, 'live');
  manager.recordClaudeRateLimit(limitInfo);
  for (const key of ['five_hour', 'seven_day']) {
    time++;
    manager.recordClaudeRateLimit({ unifiedWindows: { [key]: { utilization: 0.5 } } });
  }
  analytics.recordQuota('gemini', {}, 'live');
  assert.deepEqual(history(dir, 'quota').map(q => [q.engine, q.source, q.fiveHourPercent, q.weeklyPercent]), [
    ['grok', 'cache', null, 0], ['claude', 'event', 15.3, 70], ['grok', 'live', null, 0],
    ['claude', 'event', 15.3, 70], ['claude', 'event', 50, 70], ['claude', 'event', 50, 50]
  ]);
  const stats = other.getStats({ currentQuota: manager.currentQuota() });
  assert.equal(stats.byEngine.claude.currentQuota.weekly.usedPercent, 50);
  assert.equal(stats.byEngine.grok.quotaSummary.avgFiveHour, null);
  assert.equal(stats.byEngine.grok.quotaSummary.avgWeekly, 0);
  assert.equal(stats.byEngine.claude.quotaSummary.sampleCount, 4);
});

test('本地小时、日、周自然边界，过滤保留四端，任务去重且额度按采样时间聚合', t => {
  const dir = temp(t), now = () => Date.parse('2026-12-27T16:42:00Z');
  const analytics = createAnalytics(dir, { now });
  const stats = (range, extra) => analytics.getStats({ range, tzOffsetMinutes: -480, ...extra });
  assert.equal(stats('all').buckets.length, 1);
  assert.equal(stats('all').buckets[0].key, '2026-12-28');
  function add(id, ts, engine = 'codex') {
    analytics.recordUsage(usageEvent(engine, { input_tokens: 4, output_tokens: 2, cost_usd: 0.25, duration_ms: 30 },
      { id, _ts: ts }));
  }
  add('before', '2026-12-26T16:59:59.999Z');
  add('first', '2026-12-26T17:00:00Z');
  add('last', '2026-12-27T16:00:00Z');
  add('other', '2026-12-27T16:30:00Z', 'grok');
  add('future', '2026-12-27T16:45:00Z');
  for (const [minute, five, week] of [[30, 20, null], [10, 40, 8], [20, null, 12]]) {
    analytics.recordQuota('codex', { updatedAt: '2026-12-27T16:' + minute + ':00Z',
      fiveHour: { usedPercent: five }, weekly: { usedPercent: week } }, 'live');
  }
  const result = stats('24h', { engine: 'codex' });
  assert.equal(result.engine, 'codex');
  assert.equal(result.granularity, 'hour');
  assert.equal(result.buckets.length, 24);
  assert.equal(result.buckets[0].key, '2026-12-27 01:00');
  assert.equal(result.buckets[0].totalTokens, 6);
  assert.deepEqual(result.totals, { totalTokens: 12, inputTokens: 8, outputTokens: 4, cacheReadTokens: 0,
    cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.5, runCount: 1, durationMs: 60 });
  const last = result.buckets.at(-1);
  assert.equal(last.label, '00:00');
  assert.equal(last.totalTokens, 6);
  assert.equal(last.costUsd, 0.25);
  assert.equal(last.runCount, 1);
  assert.equal(last.engines.grok.totalTokens, 6);
  assert.equal(result.byEngine.grok.totalTokens, 6);
  assert.deepEqual(Object.keys(result.byEngine), ['codex', 'claude', 'grok', 'gemini']);
  assert.deepEqual(result.byEngine.codex.quotaSummary, { peakFiveHour: 40, avgFiveHour: 30,
    peakWeekly: 12, avgWeekly: 10, latestFiveHour: 20, latestWeekly: 12, sampleCount: 3 });
  const q = last.engines.codex;
  assert.deepEqual([q.quotaFiveHourMax, q.quotaWeeklyMax, q.quotaFiveHourLast, q.quotaWeeklyLast, q.quotaSamples],
    [40, 12, 20, 12, 3]);
  assert.equal(stats().totals.totalTokens, 18);
  const half = stats('24h', { tzOffsetMinutes: -330 }).buckets.at(-1);
  assert.equal(half.startAt, '2026-12-27T16:30:00.000Z');
  assert.equal(half.totalTokens, 6);
  for (const [range, count] of [['7d', 7], ['30d', 30]]) {
    const daily = stats(range);
    assert.equal(daily.granularity, 'day');
    assert.equal(daily.buckets.length, count);
    assert.equal(daily.buckets.at(-1).startAt, '2026-12-27T16:00:00.000Z');
    assert.equal(daily.buckets.at(-2).endAt, daily.buckets.at(-1).startAt);
    assert.equal(daily.totals.totalTokens, 24);
    assert.equal(stats(range, { tzOffsetMinutes: 300 }).buckets.at(-1).startAt, '2026-12-27T05:00:00.000Z');
  }
  add('90', '2026-09-29T16:00:00Z');
  assert.equal(stats('all').buckets.length, 90);
  analytics.recordQuota('gemini', { updatedAt: '2026-09-29T15:59:59Z', weekly: { usedPercent: 25 } }, 'live');
  const weekly = stats('all');
  assert.equal(weekly.granularity, 'week');
  assert.equal(weekly.buckets[0].key, '2026-09-28');
  assert.equal(weekly.buckets[0].engines.gemini.quotaWeeklyLast, 25);
  assert.equal(weekly.buckets.at(-1).totalTokens, 12);
  assert.equal(weekly.totals.totalTokens, 30);
});

test('账本增量读取支持 UTF-8 半行、截断、替换和 ID 去重，清理事件后重启仍保留统计', t => {
  const dir = temp(t), a = createStore(dir), b = createStore(dir);
  const file = join(dir, 'usage-history.jsonl');
  const read = () => a.analytics.getStats().totals.totalTokens;
  assert.equal(read(), 0);
  const event = b.append({ ...base, type: 'usage', meta: { input_tokens: 3 } });
  assert.equal(read(), 3);
  a.append(event);
  assert.equal(history(dir, 'usage').length, 1);
  const row = { ...history(dir, 'usage')[0], id: 'more', model: '中文' };
  const bytes = Buffer.from(JSON.stringify(row) + '\n');
  const split = bytes.indexOf('中') + 1;
  appendFileSync(file, bytes.subarray(0, split));
  assert.equal(read(), 3);
  appendFileSync(file, bytes.subarray(split));
  assert.equal(read(), 6);
  appendFileSync(file, bytes);
  assert.equal(read(), 6);
  writeFileSync(file, bytes);
  assert.equal(read(), 3);
  const replacement = join(dir, 'new.jsonl');
  writeFileSync(replacement, JSON.stringify({ ...row, totalTokens: 8 }) + '\n');
  fs.renameSync(replacement, file);
  assert.equal(read(), 8);
  b.clear();
  assert.equal(a.snapshot().stats.totalEvents, 0);
  assert.equal(createStore(dir).analytics.getStats().totals.totalTokens, 8);
});

test('MCP 公开和面板用量工具与桌面桥接同构，共享两本账和额度缓存', async t => {
  const dir = temp(t);
  const client = new Client({ name: 'analytics-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve('server.mjs')], env: { ...process.env, PLUGIN_DATA: dir }
  }));
  t.after(() => client.close());
  // 独立运行根目录测试时没有桌面构建产物。将桥接层的 app-lib 引用指向同一份源码。
  const bridge = new URL('../desktop/tools.mjs', import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === bridge && specifier.startsWith('./app-lib/')) {
        specifier = '../lib/' + specifier.slice('./app-lib/'.length);
      }
      return nextResolve(specifier, context);
    }
  });
  const { createTools } = await import(bridge).finally(() => hook.deregister());
  const old = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = dir;
  let desktop;
  try { desktop = createTools(); }
  finally {
    if (old === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = old;
  }
  t.after(desktop.shutdown);
  const { tools } = await client.listTools();
  const publicTool = tools.find(tool => tool.name === 'get_usage_stats');
  assert.equal(publicTool._meta?.ui?.visibility, undefined);
  assert.deepEqual(publicTool.inputSchema, usageStatsSchema);
  assert.deepEqual(tools.find(tool => tool.name === 'app_get_usage_stats').inputSchema, publicTool.inputSchema);
  const calls = [
    args => client.callTool({ name: 'get_usage_stats', arguments: args }),
    args => client.callTool({ name: 'app_get_usage_stats', arguments: args }),
    args => desktop.call('app_get_usage_stats', args)
  ];
  for (const call of calls) {
    assert.equal((await call({})).structuredContent.buckets.length, 24);
    for (const args of [{ range: '1d' }, { engine: 'x' }, { tzOffsetMinutes: 841 }, { tzOffsetMinutes: -841 },
      { tzOffsetMinutes: 1.5 }, { currentQuota: {} }]) assert.equal((await call(args)).isError, true);
  }
  const store = createStore(dir);
  const quota = createQuotaManager({ dataDir: dir, analytics: store.analytics });
  t.after(quota.shutdown);
  quota.recordClaudeRateLimit(limitInfo, 'Pro');
  store.append({ ...base, type: 'usage', meta: { input_tokens: 15, cached_input_tokens: 10 } });
  let expected;
  for (const call of calls) {
    const reply = await call({ range: '7d', engine: 'codex', tzOffsetMinutes: -480 });
    assert.ok(!reply.isError, reply.content[0].text);
    const { generatedAt, ...stats } = reply.structuredContent;
    assert.ok(Number.isFinite(Date.parse(generatedAt)));
    assert.equal(stats.byEngine.claude.quotaSummary.latestWeekly, 70);
    assert.equal(stats.byEngine.claude.currentQuota.fiveHour.usedPercent, 15.3);
    assert.equal(stats.totals.totalTokens, 15);
    assert.equal(JSON.parse(reply.content[0].text).totals.inputTokens, 5);
    expected ??= stats;
    assert.deepEqual(stats, expected);
  }
  assert.ok((await desktop.call('app_clear_logs')).structuredContent.cleared);
  assert.equal((await calls[0]({ range: 'all' })).structuredContent.totals.totalTokens, 15);
});
