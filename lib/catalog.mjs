import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';

const execute = promisify(execFile);
const windows = process.platform === 'win32';
const codexDir = join(homedir(), '.codex');
export const codexEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
export const grokEfforts = [
  ['low', '低'], ['medium', '中'], ['high', '高 · 默认'], ['xhigh', '超高']
].map(([id, label]) => ({ id, label }));
export const geminiEfforts = [
  ['low', '低'], ['medium', '中'], ['high', '高 · 默认'], ['xhigh', '超高'], ['max', '极限']
].map(([id, label]) => ({ id, label }));
export const claudeEfforts = [
  ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '超高 · 默认'], ['max', '极限']
].map(([id, label]) => ({ id, label }));
export const claudeModels = [
  { id: 'claude-opus-5-6', name: 'Opus 5.6 · 默认' },
  ...['Opus', 'Sonnet', 'Haiku', 'Fable'].map(name => ({
    id: name.toLowerCase(), name, description: '最新 ' + name + ' 别名'
  }))
];

export function readCodexModels(file = join(codexDir, 'models_cache.json')) {
  try {
    const models = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).models;
    const result = [], hidden = [];
    for (const m of models) {
      if (typeof m?.slug !== 'string' || !m.slug.trim()) continue;
      const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
      const efforts = [...new Set(levels.map(l => l?.effort ?? l)
        .filter(e => typeof e === 'string' && /^[a-z][a-z0-9_-]*$/.test(e)))];
      if (!efforts.length) efforts.push(...codexEfforts);
      (m.visibility === 'hide' ? hidden : result).push({
        id: m.slug, name: typeof m.display_name === 'string' && m.display_name || m.slug,
        description: typeof m.description === 'string' ? m.description : '',
        defaultEffort: efforts.includes(m.default_reasoning_level) ? m.default_reasoning_level
          : efforts.includes('high') ? 'high' : efforts[0],
        efforts
      });
    }
    if (result.length) return result;
    if (hidden.length) return hidden;
  } catch { /* Missing or incomplete cache during a CLI refresh. */ }
  return ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-astra']
    .map(id => ({ id, name: id, defaultEffort: 'high', efforts: [...codexEfforts] }));
}

// Batch files need cmd.exe. Only allow simple argv tokens through its second parser.
// The prompt is always passed separately through stdin.
export function invocation(binary, args, win = windows) {
  if (!win || !/\.(cmd|bat)$/i.test(binary)) return { binary, args, options: {} };
  if (/["%!\r\n\0]/.test(binary)) throw new Error('批处理路径含不安全字符');
  const tokens = args.map(arg => {
    if (arg === '') return '""';
    if (/^model_reasoning_effort="[a-z0-9_-]+"$/.test(arg)) return arg.replaceAll('"', '\\"');
    if (!/^[\w./:@+,\[\]=-]+$/.test(arg)) throw new Error('批处理参数含不安全字符');
    return arg;
  });
  return {
    binary: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', '""' + binary + '" ' + tokens.join(' ') + '"'],
    options: { windowsVerbatimArguments: true }
  };
}

async function output(binary, args, timeout = 5000) {
  try {
    const cmd = invocation(binary, args);
    const result = await execute(cmd.binary, cmd.args, {
      ...cmd.options, windowsHide: true, timeout, maxBuffer: 65536
    });
    return result.stdout.trim() || result.stderr.trim();
  } catch { return ''; }
}

function configuredCodex(dir) {
  try {
    const text = readFileSync(join(dir, 'config.toml'), 'utf8');
    const match = text.match(/^\s*CODEX_CLI_PATH\s*=\s*(?:'([^']+)'|"((?:\\.|[^"\\])+)")/m);
    return match?.[1] || (match && JSON.parse('"' + match[2] + '"'));
  } catch { return ''; }
}

const cliName = engine => engine === 'gemini' ? 'agy' : engine;

async function* candidates(engine, env, dir, run) {
  yield env[engine.toUpperCase() + '_BIN'];
  const name = cliName(engine);
  if (engine === 'gemini') {
    yield env.AGY_BIN;
    if (windows && env.LOCALAPPDATA) yield join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
  }
  if (engine === 'grok' && windows) {
    yield join(env.USERPROFILE || homedir(), '.grok', 'bin', 'grok.exe');
  }
  if (engine === 'codex') {
    if (windows) {
      const app = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation']);
      if (app) yield join(app, 'app', 'resources', 'codex.exe');
    }
    yield configuredCodex(dir);
  }
  if (windows) {
    const extensions = engine === 'gemini' ? ['', '.exe', '.cmd', '.bat'] : (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';')
      .filter(ext => /^\.(com|exe|bat|cmd)$/.test(ext));
    if (engine === 'grok') extensions.push('');
    for (const entry of (env.PATH ?? env.Path ?? '').split(';')) {
      const folder = entry.trim().replace(/^"(.*)"$/, '$1');
      if (!folder) continue;
      for (const ext of extensions) {
        const file = join(folder, name + ext);
        try {
          if (statSync(file, { throwIfNoEntry: false })?.isFile()) yield file;
        } catch { /* Inaccessible PATH entry. */ }
      }
    }
  } else {
    yield* (await run('which', [name])).split(/\r?\n/);
  }
  yield name;
}

export async function detectCli(engine, { env = process.env, dir = codexDir, run = output } = {}) {
  const seen = new Set();
  for await (const binary of candidates(engine, env, dir, run)) {
    if (!binary || seen.has(binary)) continue;
    seen.add(binary);
    const version = await run(binary, ['--version']);
    if (version) return { binary, available: true, version: version.split(/\r?\n/)[0] };
  }
  return { binary: cliName(engine), available: false, version: '' };
}

// Share concurrent probes and avoid launching CLIs on every UI poll.
export function cachedProbe(probe = detectCli, now = Date.now) {
  const cache = new Map();
  return (engine, background = false) => {
    const current = cache.get(engine);
    if (current && now() < current.expires) {
      return background && current.value ? current.value : current.pending;
    }
    const entry = { expires: Infinity, value: current?.value };
    entry.pending = probe(engine).then(cli => {
      entry.value = cli;
      entry.expires = now() + (cli.available ? 300000 : 10000);
      return cli;
    }, error => {
      cache.delete(engine);
      throw error;
    });
    cache.set(engine, entry);
    if (background && entry.value) {
      entry.pending.catch(() => {}); // The next poll retries a failed background probe.
      return entry.value;
    }
    return entry.pending;
  };
}

function grokModels(output = '') {
  const ids = [...stripVTControlCharacters(output).matchAll(/^[ \t]*[-*][ \t]+(\S+?)(?:[ \t]+\(default\))?[ \t]*\r?$/gm)]
    .map(match => match[1]);
  const models = new Set(['grok-4.7', ...(ids.length ? ids : ['grok-4.6', 'grok-4.5'])]);
  return [...models].map(id => id === 'grok-4.7' ? { id, name: id + ' · 默认', default: true } : { id, name: id });
}

const defaultGemini = 'gemini-4-neon-high';
function geminiModels(output = '') {
  const models = new Map();
  const text = stripVTControlCharacters(output);
  if (!/sign in|authentication required|^\s*error\b/im.test(text)) {
    for (const line of text.split(/\r?\n/)) {
      const match = /^(gemini-[\w.-]+)[ \t]+(.+)$/i.exec(line.trim());
      if (match) models.set(match[1], match[2]);
    }
  }
  if (!models.size) {
    for (const id of [defaultGemini, 'gemini-4-neon-xhigh', 'gemini-4-neon-medium',
      'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-3.8-flash-high',
      'gemini-3.8-flash-medium', 'gemini-3.1-pro-high']) models.set(id, id);
  }
  return [...models].map(([id, name]) => ({ id, name, ...(id === defaultGemini && { default: true }) }))
    .sort((a, b) => Number(b.id === defaultGemini) - Number(a.id === defaultGemini));
}

function modelReader(parse, timeout) {
  const cache = new Map();
  return async (binary, { run = output, now = Date.now, background = false } = {}) => {
    if (!binary) return parse();
    let entry = cache.get(binary);
    if (!entry || now() >= entry.expires) {
      entry = { expires: Infinity, models: entry?.models ?? parse() };
      cache.set(binary, entry);
      entry.pending = Promise.resolve().then(() => run(binary, ['models'], timeout)).then(parse)
        .catch(() => parse()).then(models => {
          entry.expires = now() + 300000;
          entry.models = models;
          return models;
        });
    }
    return background ? entry.models : entry.pending;
  };
}
export const readGrokModels = modelReader(grokModels);
export const readGeminiModels = modelReader(geminiModels, 15000);

const probe = cachedProbe();
export async function getBinaries({ probeClaude = true, background = false } = {}) {
  const [codex, claude, grok, gemini] = await Promise.all([
    probe('codex', background), probeClaude ? probe('claude', background) : null,
    probe('grok', background), probe('gemini', background)
  ]);
  return { codex, claude, grok, gemini };
}

export async function getCatalog({ background = false } = {}) {
  const { codex, claude, grok, gemini } = await getBinaries({ background });
  const [models, agyModels] = await Promise.all([
    readGrokModels(grok.available && grok.binary, { background }),
    readGeminiModels(gemini.available && gemini.binary, { background })
  ]);
  return {
    codex: { ...codex, models: readCodexModels() },
    claude: { ...claude, models: claudeModels, efforts: claudeEfforts },
    grok: { ...grok, models, efforts: grokEfforts },
    gemini: { ...gemini, models: agyModels, efforts: geminiEfforts }
  };
}
