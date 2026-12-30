import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { claudeEfforts, codexEfforts, geminiEfforts, grokEfforts, readCodexModels } from './catalog.mjs';
import { withConfigWriter } from './config-lock.mjs';

export const dataDir = () => resolve(process.env.PLUGIN_DATA || './data');
export const sandboxes = ['danger-full-access', 'workspace-write', 'read-only'];
export const permissionModes = ['bypassPermissions', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'manual'];
export const grokPermissionModes = ['plan', 'default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
export const geminiPermissionModes = ['plan', 'default', 'accept-edits', 'auto', 'bypassPermissions'];
export const reviewEngines = ['claude', 'codex', 'grok', 'gemini'];
export const reviewTrackPresets = ['2-track', '3-track'];
export const reviewScopes = ['incremental', 'full'];
export const reviewSection = engine => engine === 'claude' ? 'claudeReview' : engine;
export const uiThemes = ['ai-chibi', 'ai-portrait'];
export const defaults = {
  codex: { model: 'gpt-6.3-astra', effort: 'high', sandbox: 'danger-full-access' },
  claudeFrontend: { model: 'claude-opus-5-6', effort: 'xhigh', permissionMode: 'bypassPermissions' },
  claudeReview: { model: 'claude-opus-5-6', effort: 'xhigh', permissionMode: 'plan' },
  grok: { model: 'grok-4.7', effort: 'high', permissionMode: 'acceptEdits' },
  gemini: { model: 'gemini-4-neon-high', effort: 'high', permissionMode: 'auto' },
  review: { engines: ['claude'], parallelTracks: false, trackPreset: '2-track', scope: 'incremental' },
  ui: { theme: 'ai-portrait' },
  defaultCwd: ''
};

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const engineOptions = {
  gemini: { name: 'Gemini', modes: geminiPermissionModes, efforts: geminiEfforts },
  grok: { name: 'Grok', modes: grokPermissionModes, efforts: grokEfforts },
  claude: { name: 'Claude', modes: permissionModes, efforts: claudeEfforts }
};
const requiredPermissions = [['codex', 'sandbox'], ['claudeFrontend', 'permissionMode']];

function fields(object, template, prefix, invalid) {
  if (!isObject(object)) {
    invalid((prefix || '配置') + '必须是对象');
    return {};
  }
  const known = {};
  for (const key of Object.keys(object)) {
    if (!Object.hasOwn(template, key)) invalid('未知配置字段 ' + prefix + key);
    else known[key] = object[key];
  }
  return known;
}

export const isUnc = path => /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(path);
export function validateCwd(path) {
  const absolute = value => process.platform === 'win32'
    ? /^[A-Za-z]:[\\/]/.test(value) || isUnc(value) : isAbsolute(value);
  if (typeof path !== 'string' || path.includes('\0') || (path && !absolute(path))) {
    throw new Error('cwd 必须是绝对路径或空字符串');
  }
}

export function mergeConfig(base, patch) {
  return applyConfig(base, patch, message => { throw new Error(message); });
}

// Compare only submitted leaves. Full snapshots and projected old values are
// equivalent. A missing old value cannot authorize an unconditional write.
function conflictingField(base, patch, expected) {
  if (!expected || !isObject(patch)) return;
  for (const [key, block] of Object.entries(patch)) {
    if (key === 'defaultCwd') {
      if (expected[key] !== base[key]) return key;
    } else if (isObject(block) && Object.hasOwn(defaults, key)) {
      for (const field of Object.keys(block)) {
        if (Object.hasOwn(defaults[key], field) && !isDeepStrictEqual(expected[key]?.[field], base[key][field])) {
          return key + '.' + field;
        }
      }
    }
  }
}

// The panel can recover invalid fields. Strict callers throw on validation errors.
function applyConfig(base, patch, invalid) {
  const config = structuredClone({ ...defaults, ...base });
  for (const [key, value] of Object.entries(fields(patch, defaults, '', invalid))) {
    if (key === 'defaultCwd') {
      try {
        validateCwd(value);
        config.defaultCwd = value;
      } catch (error) { invalid('defaultCwd 无效，' + error.message); }
      continue;
    }
    const block = { ...defaults[key], ...base[key], ...fields(value, defaults[key], key + '.', invalid) };
    if (key === 'review') {
      const { engines } = block;
      if (!Array.isArray(engines) || !engines.length || engines.length > reviewEngines.length ||
          new Set(engines).size !== engines.length || !Array.from(engines).every(engine => reviewEngines.includes(engine))) {
        invalid('review.engines 必须是非空且无重复的引擎数组');
        block.engines = defaults.review.engines;
      }
      for (const [field, valid] of [
        ['parallelTracks', typeof block.parallelTracks === 'boolean'],
        ['trackPreset', reviewTrackPresets.includes(block.trackPreset)],
        ['scope', reviewScopes.includes(block.scope)]
      ]) {
        if (!valid) {
          invalid('无效的 review.' + field);
          block[field] = defaults.review[field];
        }
      }
      config.review = structuredClone(block);
      continue;
    }
    if (key === 'ui') {
      if (!uiThemes.includes(block.theme)) {
        invalid('无效的 ui.theme，支持 ' + uiThemes.join('、'));
        block.theme = defaults.ui.theme;
      }
      config.ui = block;
      continue;
    }
    if (typeof block.model !== 'string' || !block.model.trim() || /^\s*-|[\0\r\n]/.test(block.model)) {
      invalid(key + '.model 必须是非空模型名称');
      block.model = defaults[key].model;
    }
    block.model = block.model.trim();
    if (key === 'codex') {
      if (!sandboxes.includes(block.sandbox)) {
        invalid('无效的 codex.sandbox');
        block.sandbox = defaults.codex.sandbox;
      }
      const model = readCodexModels().find(m => m.id === block.model);
      const efforts = model?.efforts ?? codexEfforts;
      if (!efforts.includes(block.effort)) {
        invalid('无效的 Codex effort，' + block.model + ' 支持 ' + efforts.join('、'));
        block.effort = efforts.includes(defaults.codex.effort) ? defaults.codex.effort : model.defaultEffort;
      }
    } else {
      const { name, modes, efforts } = engineOptions[key] ?? engineOptions.claude;
      if (!modes.includes(block.permissionMode)) {
        invalid('无效的 ' + key + '.permissionMode');
        block.permissionMode = defaults[key].permissionMode;
      }
      if (!efforts.some(e => e.id === block.effort)) {
        invalid('无效的 ' + name + ' effort（' + key + '）');
        block.effort = defaults[key].effort;
      }
    }
    config[key] = block;
  }
  return config;
}

export function writeJsonAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function createConfig(dir = dataDir()) {
  const path = join(dir, 'config.json');
  const pending = path + '.recovery-pending';
  const confirm = '请先检查并保存配置后再派发';
  function readOptional(file) {
    try { return readFileSync(file, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  function readSaved() {
    const text = readOptional(path);
    if (text !== undefined) return JSON.parse(text.replace(/^\uFEFF/, ''));
  }
  function loadStrict(requiredSections, reviewOverrides = {}) {
    let saved, recovering;
    try {
      saved = readSaved();
      // Check after reading config, including ENOENT during backup/rebuild.
      recovering = readOptional(pending) !== undefined;
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error('config.json 已损坏，' + confirm, { cause: error });
      throw Object.assign(new Error('读取配置失败，' + error.message, { cause: error }), { code: error.code });
    }
    if (recovering) throw new Error('config.json 损坏恢复尚未确认，' + confirm);
    if (saved !== undefined && !isObject(saved)) throw new Error('配置必须是对象，' + confirm);

    const selected = {};
    const keys = new Set([...requiredSections, 'defaultCwd']);
    // Resolve reviewers and validate their settings from the same file snapshot.
    let base = defaults;
    if (keys.delete('review')) {
      if (saved && Object.hasOwn(saved, 'review')) base = mergeConfig(base, { review: saved.review });
      base = mergeConfig(base, { review: reviewOverrides });
      for (const engine of base.review.engines) keys.add(reviewSection(engine));
    }
    for (const key of keys) {
      if (saved && Object.hasOwn(saved, key)) selected[key] = saved[key];
    }
    const config = mergeConfig(base, selected);
    if (saved === undefined) return config;
    // Never infer unrestricted permissions from a partial file.
    for (const [section, field] of requiredPermissions) {
      if (requiredSections.includes(section) && saved[section]?.[field] === undefined) {
        throw new Error(`缺少 ${section}.${field}，${confirm}`);
      }
    }
    return config;
  }
  function backupCorrupt() {
    const backup = path + '.corrupt.' + Date.now() + '.bak';
    // Persist the guard before rename can leave config.json temporarily absent.
    writeFileSync(pending, backup, { mode: 0o600 });
    renameSync(path, backup);
  }
  function normalize(saved, warnings) {
    if (saved === undefined) return structuredClone(defaults);
    const config = applyConfig(defaults, saved, message => warnings.push(message + '，已忽略该配置项'));
    for (const [section, field] of requiredPermissions) {
      if (isObject(saved) && (!Object.hasOwn(saved, section) ||
          (isObject(saved[section]) && saved[section][field] === undefined))) {
        warnings.push(`缺少 ${section}.${field}，${confirm}`);
      }
    }
    return config;
  }
  function readConfig({ forUpdate = false, locked = forUpdate } = {}) {
    const warnings = [];
    let saved, damaged = false, recovering = false;
    try {
      saved = readSaved();
    } catch (error) {
      if (error instanceof SyntaxError && forUpdate) {
        // Even recovery must wait until the caller's preconditions pass.
        damaged = true;
        warnings.push('config.json 已损坏，' + confirm);
      } else if (error instanceof SyntaxError) {
        try {
          // A concurrent writer may have replaced the bad file while we waited.
          if (!locked) return withConfigWriter(dir, () => readConfig({ locked: true }));
          backupCorrupt();
          save(defaults);
        } catch (cause) {
          warnings.push('无法完成配置备份或重建，已使用默认配置，' + cause.message);
        }
      } else {
        if (forUpdate) throw error;
        warnings.push('无法读取配置，已使用默认配置，' + error.message);
      }
    }
    try {
      const backup = readOptional(pending);
      if (backup !== undefined) {
        recovering = true;
        const detail = existsSync(backup) ? '已备份到 ' + backup : '恢复尚未确认';
        warnings.push('config.json 已损坏，' + detail + '，' + confirm);
      }
    } catch (error) {
      if (forUpdate) throw error;
      warnings.push('无法读取配置恢复状态，' + error.message);
    }
    const config = normalize(saved, warnings);
    return forUpdate ? { config, warnings, saved, damaged, recovering } : { config, warnings };
  }
  const loadWithWarnings = () => readConfig();
  const load = () => loadWithWarnings().config;
  const save = config => writeJsonAtomic(path, config);
  function update(patch, { expected, repair = false } = {}) {
    if (typeof repair !== 'boolean') throw new Error('repair 必须是布尔值');
    if (expected !== undefined && !isObject(expected)) throw new Error('expected 必须是对象');
    return withConfigWriter(dir, () => updateLocked(patch, expected, repair));
  }
  function updateLocked(patch, expected, repair) {
    const { config: base, warnings, saved, damaged, recovering } = readConfig({ forUpdate: true });
    function reject(code, message) {
      throw Object.assign(new Error(message), { code, config: base, configWarnings: warnings });
    }
    const conflict = conflictingField(base, patch, expected);
    if (conflict) reject('CONFIG_CONFLICT', `配置冲突，${conflict} 的当前值与预期不符`);
    let config = mergeConfig(base, patch);
    // Only validated fields count as an explicit save. Empty sections are no-ops.
    const keys = Object.keys(patch).filter(key => key === 'defaultCwd' || Object.keys(patch[key]).length);
    if (!repair && !keys.length) return config;
    if (!repair && keys.length === 1 && keys[0] === 'ui') {
      // Panel fallbacks must never repair execution settings or confirm recovery.
      if (saved !== undefined && !isObject(saved)) reject('CONFIG_REPAIR_REQUIRED', '配置必须是对象，' + confirm);
      if (damaged) backupCorrupt();
      save({ ...(saved ?? defaults), ui: config.ui });
      return config;
    }
    if (!repair && warnings.length) {
      // Allow a direct correction only if the patch itself fixes every issue
      // on disk, without relying on any of the panel's fallback values.
      const raw = { ...saved }, remaining = [];
      for (const key of keys) {
        raw[key] = key === 'defaultCwd' ? patch[key] : { ...raw[key], ...patch[key] };
      }
      config = normalize(raw, remaining);
      if (damaged || recovering || !isObject(saved) || remaining.length) {
        reject('CONFIG_REPAIR_REQUIRED', '配置存在未确认的告警，请检查后使用 repair: true 显式修复');
      }
    }
    if (damaged) backupCorrupt();
    save(config);
    rmSync(pending, { force: true });
    return config;
  }
  return { load, loadWithWarnings, loadStrict, update };
}
