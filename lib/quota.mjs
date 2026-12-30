import { spawn as spawnChild } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { getBinaries, invocation } from './catalog.mjs';
import { dataDir as defaultDir, writeJsonAtomic } from './config.mjs';
import { killTree } from './runner.mjs';

const ttl = 60000;
const planTtl = 60 * 60 * 1000;
const engines = ['codex', 'claude', 'grok', 'gemini'];
const claudeArgs = ['-p', '--verbose', '--output-format', 'stream-json', '--model', 'haiku',
  '--effort', 'low', '--permission-mode', 'plan', '--no-session-persistence', '--safe-mode', '--tools', ''];

export function resetTime(value) {
  let ms = NaN;
  if (typeof value === 'number') ms = Math.abs(value) < 1e11 ? value * 1000 : value;
  else if (typeof value === 'string' && value.trim()) ms = Date.parse(value);
  const date = new Date(ms);
  if (!Number.isFinite(date.valueOf())) return { resetsAt: null, resetsAtEpoch: null };
  return { resetsAt: date.toISOString(), resetsAtEpoch: Math.floor(ms / 1000) };
}

export function windowOf(data, windowMinutes) {
  if (!data) return null;
  const percent = data.usedPercent ?? data.used_percent ??
    (Number.isFinite(data.utilization) ? data.utilization * 100 : null);
  if (!Number.isFinite(percent)) return null;
  return {
    usedPercent: Math.min(100, Math.max(0, Math.round(percent * 10) / 10)), windowMinutes,
    ...resetTime(data.resetsAt ?? data.resets_at),
    ...(typeof data.status === 'string' && { status: data.status })
  };
}

function codexQuota(limits) {
  const data = { plan: limits?.planType ?? limits?.plan_type ?? '', fiveHour: null, weekly: null };
  for (const item of [limits?.primary, limits?.secondary]) {
    const minutes = item?.windowDurationMins ?? item?.window_minutes ?? item?.window_duration_mins;
    if (minutes === 300) data.fiveHour = windowOf(item, minutes);
    if (minutes === 10080) data.weekly = windowOf(item, minutes);
  }
  if (!data.fiveHour && !data.weekly) throw new Error('Codex 未返回有效额度窗口');
  return data;
}

function grokQuota(data) {
  const windows = data?.windows;
  function find(...keys) {
    for (const key of keys) {
      const value = data?.[key] ?? windows?.[key];
      if (value) return value;
    }
    if (Array.isArray(windows)) {
      const match = windows.find(w => keys.includes(w?.period ?? w?.type));
      if (match) return match;
    }
    return keys.includes(data?.period) ? data : null;
  }
  const fiveHour = windowOf(find('fiveHour', 'five_hour', '5h'), 300);
  const weekly = windowOf(find('weekly', 'seven_day'), 10080);
  if (!fiveHour && !weekly) throw new Error('Grok 未返回有效额度窗口');
  return { plan: data.plan ?? '', fiveHour, weekly,
    ...(!fiveHour && { note: '当前方案按周计费（无 5h 窗口）' }),
    ...(data.payAsYouGo != null && { extra: { payAsYouGo: data.payAsYouGo } }) };
}

const geminiLogin = '请在终端运行 agy 完成登录后采集额度';
const needsLogin = /sign[ -]?in|log[ -]?in|not logged in|authentication required|unauthenticated|oauth[-_/]|accounts\.google\.com/i;
function unsupportedUsage(text) {
  return /\b(?:unknown|unrecognized|unexpected|no such|unsupported) (?:flag|option|argument|(?:sub-?)?command)\b/i.test(text)
    || /\b(?:invalid (?:argument|(?:sub-?)?command)|flag provided but not defined)[:\s'"]+(?:usage|-{1,2}json)\b/i.test(text)
    || /\b(?:unsupported|does not support)[\s:'"]+--json\b|--json\b['"]? (?:flag |option )?(?:is )?(?:not supported|unsupported)\b/i.test(text);
}

function geminiWindow(value, minutes) {
  if (!value) return null;
  const remaining = value.remainingPercent ?? value.remaining_percent ?? value.remaining;
  const usedPercent = value.usedPercent ?? value.used_percent ??
    (Number.isFinite(value.remaining_fraction) ? (1 - value.remaining_fraction) * 100
      : Number.isFinite(value.utilization) ? value.utilization * (value.utilization <= 1 ? 100 : 1)
      : Number.isFinite(remaining) ? 100 - remaining : null);
  return windowOf({ usedPercent, resetsAt: value.resetsAt ?? value.resets_at ?? value.reset_time }, minutes);
}

function geminiPeriod(value) {
  if (typeof value !== 'string') return;
  if (/^(5h|five[_ -]?hours?)$/i.test(value)) return 'fiveHour';
  if (/^(7d|weekly|seven[_ -]?days?)$/i.test(value)) return 'weekly';
}

function bucketPeriod({ id, name }) {
  const label = [id, name].join(' ').replaceAll('_', ' ');
  return geminiPeriod(label.match(/\b(?:5h|five[ -]?hours?|7d|weekly|seven[ -]?days?)\b/i)?.[0]);
}

function geminiQuota(data) {
  // Walk command.data.groups[].buckets[] as well as older /usage and per-model responses.
  const groups = new Map();
  let explicit;
  function visit(node, key = '', group = '', plan = '', depth = 0, parent) {
    if (depth > 10) return;
    if (typeof node === 'string' && /^(result|response|content|data)$/i.test(key)) node = parseLine(node);
    const grouped = /^(groups|modelGroups|model_groups)$/i.test(key);
    if (grouped) explicit ??= [];
    if (!node || typeof node !== 'object') return;
    const tier = node.plan ?? node.planType ?? node.plan_type ?? node.subscriptionTier;
    if (typeof tier === 'string') plan = tier;
    if (grouped) {
      for (const [id, item] of Object.entries(node)) {
        if (!item || typeof item !== 'object') continue;
        const name = [item.displayName, item.display_name, item.name, item.label, item.groupName, item.group_name,
          item.group, item.model, item.modelName, item.model_name, item.id, id]
          .filter(value => typeof value === 'string').join(' ');
        if (!/(?:^|[^a-z])gemini(?:[^a-z]|$)/i.test(name) || /\b(?:claude|gpt)\b/i.test(name)) continue;
        // Each parent owns both windows, even if its buckets have model-like IDs.
        const entry = { plan, fiveHour: null, weekly: null };
        visit(item, '', name, plan, depth + 1, entry);
        if (entry.fiveHour || entry.weekly) explicit.push([name, entry]);
      }
      return;
    }
    const model = node.model ?? node.modelName ?? node.model_name ?? node.group ?? node.groupName ?? node.group_name;
    const label = node.displayName ?? node.display_name ?? node.name ?? node.label ?? node.id;
    const minutes = node.windowMinutes ?? node.window_minutes;
    const kind = minutes === 300 ? 'fiveHour' : minutes === 10080 ? 'weekly'
      : [key, node.period, node.window, node.type, node.duration, label].map(geminiPeriod).find(Boolean)
        ?? (parent && bucketPeriod(node));
    if (!parent) {
      if (typeof model === 'string') group = model;
      else if (typeof label === 'string' && !geminiPeriod(label) && (!kind || /gemini|pro/i.test(label))) group = label;
    }
    if (kind) {
      const window = geminiWindow(node, kind === 'fiveHour' ? 300 : 10080);
      if (window) {
        const entry = parent ?? groups.get(group) ?? { plan, fiveHour: null, weekly: null };
        entry.plan = plan;
        entry[kind] = window;
        if (!parent) groups.set(group, entry);
      }
    }
    const keyed = !Array.isArray(node) && /^(models|quotas)$/i.test(key);
    for (const [name, child] of Object.entries(node)) {
      const useKey = !parent && ((keyed && !geminiPeriod(name)) || /gemini|^pro$/i.test(name));
      visit(child, name, useKey ? name : group, plan, depth + 1, parent);
    }
  }
  visit(data);
  const score = name => (/gemini/i.test(name) ? 2 : 0) + (/(?:^|[^a-z])pro(?:[^a-z]|$)/i.test(name) ? 1 : 0);
  return (explicit ?? [...groups]).sort(([a], [b]) => score(b) - score(a))[0]?.[1];
}

function parseLine(text) {
  try { return JSON.parse(text); } catch { return null; }
}

export function claudePlan(info) {
  const name = [info?.planTier, info?.subscriptionType].find(s => typeof s === 'string' && s.trim());
  return name?.trim().replace(/^./, c => c.toUpperCase()) ?? '';
}

// Inspect recent tails only. Never put prompts or other session content into the cache.
async function sessionQuota(dir) {
  const files = [];
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        const info = await stat(file).catch(() => null);
        if (info) files.push({ file, size: info.size, time: info.mtimeMs });
      }
    }
  }
  await visit(dir);
  // File mtimes can lag writes. Include recent date directories as well.
  const candidates = new Set(files.sort((a, b) => b.file.localeCompare(a.file)).slice(0, 10));
  for (const item of files.sort((a, b) => b.time - a.time).slice(0, 10)) candidates.add(item);
  let latest = null, latestTime = -Infinity;
  for (const { file, size } of candidates) {
    let handle;
    try {
      handle = await open(file, 'r');
      const length = Math.min(size, 1024 * 1024);
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"rate_limits"')) continue;
        const event = parseLine(lines[i]);
        if (!event?.payload?.rate_limits || typeof event.timestamp !== 'string') continue;
        const time = Date.parse(event.timestamp);
        if (!Number.isFinite(time) || time <= latestTime) continue;
        try {
          latest = { ...codexQuota(event.payload.rate_limits), updatedAt: event.timestamp };
          latestTime = time;
        } catch { /* Ignore events without a usable window. */ }
      }
    } catch { /* Rollout removed or locked while scanning. */ }
    finally { await handle?.close(); }
  }
  return latest;
}

function empty(engine) {
  return { engine, available: false, plan: '', fiveHour: null, weekly: null, source: 'none',
    updatedAt: null, note: engine === 'claude' ? '尚未采集，请点击刷新或运行一次任务' : '尚未采集' };
}

export function createQuotaManager({
  dataDir = defaultDir(), getCatalog = getBinaries, sessionsDir = join(homedir(), '.codex', 'sessions'),
  spawn = spawnChild, now = Date.now, terminate = killTree, timeouts = {}, analytics
} = {}) {
  const file = join(dataDir, 'quota-cache.json');
  const cache = Object.fromEntries(engines.map(engine => [engine, empty(engine)]));
  const expires = new Map(), pending = new Map(), children = new Set();
  const timestamp = () => new Date(now()).toISOString();
  let closed = false;

  function loadCache() {
    let disk;
    try { disk = JSON.parse(readFileSync(file, 'utf8')); } catch { return; }
    for (const engine of engines) {
      const item = disk?.[engine];
      const time = Date.parse(item?.updatedAt);
      if (item?.engine !== engine || !item.available || !Number.isFinite(time) ||
          time <= Date.parse(cache[engine].updatedAt)) continue;
      const fiveHour = windowOf(item.fiveHour, 300), weekly = windowOf(item.weekly, 10080);
      if (!fiveHour && !weekly) continue;
      cache[engine] = { ...item, fiveHour, weekly, source: 'cache' };
      expires.set(engine, Math.min(time, now()) + ttl);
    }
  }
  loadCache();
  let planExpiresAt = cache.claude.plan ? Math.min(now(), Date.parse(cache.claude.updatedAt)) + planTtl : 0;
  const report = () => ({ ...structuredClone(cache), updatedAt: timestamp() });
  function currentQuota() {
    loadCache();
    return report();
  }
  function persist(engine, sample = false) {
    try { writeJsonAtomic(file, report()); }
    catch (error) {
      cache[engine].warning = '无法保存额度缓存，' + error.message;
      return structuredClone(cache[engine]);
    }
    if (sample) {
      try { analytics?.recordQuota(engine, cache[engine], cache[engine].source); }
      catch (error) { cache[engine].warning = '无法保存额度历史，' + error.message; }
    }
    return structuredClone(cache[engine]);
  }
  function save(engine, data, source) {
    // A task in another MCP instance may have just updated a different engine.
    loadCache();
    cache[engine] = { engine, available: true, ...data, source, updatedAt: timestamp() };
    return persist(engine, true);
  }

  function recordClaudeRateLimit(info, plan) {
    const windows = info?.unifiedWindows;
    const fiveHour = windowOf(windows?.five_hour, 300);
    const weekly = windowOf(windows?.seven_day, 10080);
    if (!fiveHour && !weekly) return null;
    const tier = plan || claudePlan(info);
    if (tier) planExpiresAt = now() + planTtl;
    return save('claude', { plan: tier || cache.claude.plan,
      fiveHour: fiveHour ?? cache.claude.fiveHour, weekly: weekly ?? cache.claude.weekly }, 'event');
  }

  // JSON-RPC and stream-json can finish before EOF. Grok usage is a multi-line JSON document.
  function run(cli, engine, args, timeout, { input, onLine, onStart, cwd, onOutput } = {}) {
    if (closed) throw new Error('服务正在关闭');
    if (!cli?.binary || cli.available === false) throw new Error('未找到可用的 ' + engine + ' CLI');
    const cmd = invocation(cli.binary, args);
    return new Promise((resolve, reject) => {
      const child = spawn(cmd.binary, cmd.args, { cwd, windowsHide: true, detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', engine === 'grok' || engine === 'gemini' ? 'pipe' : 'ignore'], ...cmd.options });
      let done = false, output = '', stderr = '';
      child.stderr?.setEncoding('utf8').on('error', finish).on('data', chunk => {
        stderr = (stderr + chunk).slice(-2048);
        if (engine === 'gemini' && needsLogin.test(stderr)) finish(null, { login: true });
      });
      const cancel = () => finish(new Error('服务正在关闭'));
      children.add(cancel);
      const timer = setTimeout(() => finish(new Error(engine + ' 额度查询超时')), timeouts[engine] ?? timeout);
      function finish(error, data, exited = false) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        children.delete(cancel);
        if (!exited) {
          child.stdin.destroy();
          try { terminate(child); } catch { child.kill?.(); }
        }
        const detail = engine === 'gemini' ? '' : stripVTControlCharacters(stderr).trim().slice(-512);
        if (error && detail) reject(new Error(error.message + '，' + detail));
        else if (error) reject(error);
        else resolve(data);
      }
      child.on('error', finish);
      child.stdin.on('error', finish);
      child.once('close', code => {
        if (engine === 'gemini') {
          // Unsupported flags and authentication diagnostics can appear on either stream.
          finish(null, { output: stripVTControlCharacters(output), stderr: stripVTControlCharacters(stderr), code }, true);
        } else if (onLine || code !== 0) finish(new Error(engine + ' 未返回额度，退出码 ' + code), null, true);
        else {
          try { finish(null, onOutput ? onOutput(output) : output, true); }
          catch (error) { finish(error, null, true); }
        }
      });
      const send = message => child.stdin.write(JSON.stringify(message) + '\n');
      if (!onLine) {
        child.stdout.setEncoding('utf8').on('error', finish).on('data', chunk => {
          if (done) return;
          output += chunk;
          if (engine === 'gemini' && needsLogin.test(output.slice(-chunk.length - 128))) finish(null, { login: true });
          if (output.length > 1024 * 1024) finish(new Error('额度响应过大'));
        });
      } else {
        createInterface({ input: child.stdout, crlfDelay: Infinity }).on('error', finish).on('line', line => {
          if (done) return;
          try {
            const value = onLine(parseLine(line), send);
            if (value != null) finish(null, value);
          } catch (error) { finish(error); }
        });
      }
      try {
        if (onStart) onStart(send);
        else child.stdin.end(input);
      } catch (error) { finish(error); }
    });
  }

  async function readCodex(catalogPromise) {
    try {
      const { codex: cli } = await catalogPromise;
      const data = await run(cli, 'codex', ['app-server'], 6000, {
        onStart: send => send({ id: 1, method: 'initialize',
          params: { clientInfo: { name: 'dual-forge', title: 'Dual Forge', version: '1.3.0' } } }),
        onLine(message, send) {
          if (message?.id !== 1 && message?.id !== 2) return;
          if (message.error) throw new Error(message.error.message || 'Codex RPC 失败');
          if (message.id === 2) return codexQuota(message.result?.rateLimits);
          send({ method: 'initialized', params: {} });
          send({ id: 2, method: 'account/rateLimits/read', params: {} });
        }
      });
      return save('codex', data, 'live');
    } catch (error) {
      if (closed) throw error;
      const fallback = await sessionQuota(sessionsDir);
      // Another instance may have refreshed the cache while we scanned rollouts.
      loadCache();
      if (fallback && (!cache.codex.available || Date.parse(fallback.updatedAt) > Date.parse(cache.codex.updatedAt))) {
        cache.codex = { engine: 'codex', available: true, ...fallback, source: 'session', error: error.message };
        return persist('codex', true);
      } else if (cache.codex.available) {
        cache.codex = { ...cache.codex, source: 'cache', error: error.message };
      } else throw error;
      return persist('codex');
    }
  }

  async function readGemini(cli) {
    const query = args => run(cli, 'gemini', args, 15000, { cwd: tmpdir() });
    let reply = await query(['usage', '--json']);
    const parse = result => result.code === 0 && geminiQuota(parseLine(result.output.trim()));
    let data = parse(reply);
    if (!data && !reply.login && unsupportedUsage(reply.stderr + '\n' + reply.output)) {
      reply = await query(['-p', '/usage', '--output-format', 'json']);
      data = parse(reply);
    }
    if (data) return save('gemini', data, 'live');
    const { error, ...old } = cache.gemini;
    const note = reply.login ? geminiLogin : 'Gemini 额度查询失败，未返回有效窗口';
    cache.gemini = { ...old, source: old.available ? 'cache' : 'none', note };
  }

  async function collect(engine, catalogPromise) {
    if (engine === 'codex') return readCodex(catalogPromise);
    const cli = (await catalogPromise)[engine];
    if (engine === 'gemini') return readGemini(cli);
    if (engine === 'grok') {
      const data = await run(cli, engine, ['usage', '--json'], 15000, {
        onOutput: text => grokQuota(parseLine(text))
      });
      return save(engine, data, 'live');
    }
    return run(cli, engine, claudeArgs, 15000, {
      input: '.', cwd: tmpdir(),
      onLine: raw => raw?.type === 'rate_limit_event' ? recordClaudeRateLimit(raw.rate_limit_info) : null
    });
  }

  // Fetch only the badge after a usable event. Never cache the account details.
  async function readClaudePlan(catalog) {
    await pending.get('claude');
    if (closed || !cache.claude.available || now() < planExpiresAt) return;
    try {
      const { claude } = await catalog();
      const text = await run(claude, 'claude', ['auth', 'status'], 5000, { cwd: tmpdir() });
      const plan = claudePlan(parseLine(text));
      loadCache();
      if (plan && plan !== cache.claude.plan && now() >= planExpiresAt) {
        cache.claude.plan = plan;
        persist('claude');
      }
    } catch { /* A missing badge must not invalidate the quota windows. */ }
    finally { planExpiresAt = now() + planTtl; }
  }

  async function getQuota({ refresh = false, forceRefresh = false, probeClaude = false, background = false } = {}) {
    if (closed) return report();
    loadCache();
    const needPlan = (probeClaude === true || cache.claude.available) && now() >= planExpiresAt;
    let catalogPromise;
    const catalog = () => catalogPromise ??= Promise.resolve().then(() =>
      getCatalog({ probeClaude: probeClaude === true || needPlan }));
    const jobs = [];
    for (const engine of engines) {
      if (engine === 'claude' && probeClaude !== true) continue;
      if (!pending.has(engine)) {
        if (engine !== 'claude' && !refresh && !forceRefresh && now() < expires.get(engine)) continue;
        const job = collect(engine, catalog()).catch(error => {
          const old = cache[engine];
          const source = old.available ? 'cache' : 'none';
          if (engine === 'gemini') {
            // Process errors can contain authorization details too. Clear stale login prompts.
            const safe = ['gemini 额度查询超时', '未找到可用的 gemini CLI', '额度响应过大'];
            const message = safe.includes(error.message) ? error.message : 'Gemini 额度查询失败';
            cache[engine] = { ...old, source, note: undefined, error: message };
          } else cache[engine] = { ...old, source, error: error.message };
        }).finally(() => {
          // Throttle failed reads too, even on machines with a missing CLI.
          expires.set(engine, now() + ttl);
          pending.delete(engine);
        });
        pending.set(engine, job);
      }
      jobs.push(pending.get(engine));
    }
    if (needPlan && !pending.has('claudePlan')) {
      const job = readClaudePlan(catalog).finally(() => pending.delete('claudePlan'));
      pending.set('claudePlan', job);
    }
    if (pending.has('claudePlan')) jobs.push(pending.get('claudePlan'));
    if (!background) await Promise.all(jobs);
    return report();
  }

  function shutdown() {
    closed = true;
    for (const cancel of children) cancel();
  }
  return { getQuota, currentQuota, recordClaudeRateLimit, shutdown };
}
