import { App } from '@modelcontextprotocol/ext-apps';
import { MODES, createActors, createModeStore } from './actors.js';
import { createCastMotion } from './anim.js';
import claudeVideos from './claude-video-manifest.json';
import codexVideos from './codex-video-manifest.json';
import geminiVideos from './gemini-video-manifest.json';
import grokVideos from './grok-video-manifest.json';
import {
  GRANULARITIES, PARTS, QUOTA_FIELDS, RANGES, axisLabels, barPath, chartFrame, composition, createRunWatch, createUsageFeed, formatPercent, formatTokens,
  hasQuota, hasTokens, labelSpan, ledger, lineRuns, niceScale, placeTip, stackBars, sumEngines, usageSummary
} from './usage.js';
import { createVideoFetcher, isDirectUrl } from './video-anim.js';

/* ───────────── 常量 ───────────── */

const ROLES = {
  backend: { label: '后端', task: '后端任务', title: '后端开发', engine: 'codex', config: 'codex', icon: 'backend' },
  frontend: { label: '前端', task: '前端任务', title: '前端开发', engine: 'claude', config: 'claudeFrontend', icon: 'frontend' },
  review: { label: '审查', task: '审查任务', title: '项目审查', engine: 'claude', config: 'claudeReview', icon: 'review' },
  grok: { label: 'Grok 协作', task: '协作任务', title: 'Grok 开发', engine: 'grok', config: 'grok', icon: 'grok' },
  gemini: { label: 'Gemini 协作', task: '协作任务', title: 'Gemini 协作', engine: 'gemini', config: 'gemini', icon: 'gemini' }
};
const ENGINES = { codex: 'Codex', claude: 'Claude', grok: 'Grok', gemini: 'Gemini' };
const CONFIG_KEYS = Object.values(ROLES).map(role => role.config);
// 服务端的执行顺序：开发阶段依次为后端、前端、Grok、Gemini，最后审查。
const STAGES = ['backend', 'frontend', 'grok', 'gemini', 'review'];
// 流水线中可选的协作阶段，表单与卡片都只在安排后才突出显示。
const EXTRA_STAGES = ['grok', 'gemini'];
// 角色名已含引擎名时不再重复。审查可由任意引擎执行，因此引擎单独传入。
const roleTitle = (role, engine) => role.label.startsWith(ENGINES[engine]) ? role.label : role.label + ' · ' + ENGINES[engine];
const roleShort = role => EXTRA_STAGES.includes(role.engine) ? '协作' : role.label;

// 审查策略。分轨名称、引擎轮换与路数的规则和服务端 runner 一致，用于派发前预告分工。
const REVIEW_ENGINES = ['claude', 'codex', 'grok', 'gemini'];
const TRACKS = ['前端与交互审查', '后端与契约审查', '安全权限与回归审查'], CROSS_TRACK = '综合交叉复核';
const TRACK_COUNTS = { '2-track': 2, '3-track': 3 };
const SCOPES = { incremental: '增量', full: '全量' };
const REVIEW_DEFAULTS = { engines: ['claude'], parallelTracks: false, trackPreset: '2-track', scope: 'incremental' };
const reviewSection = engine => engine === 'claude' ? 'claudeReview' : engine;
const trackCount = review => review.parallelTracks ? TRACK_COUNTS[review.trackPreset] : 0;
function reviewPlan(review) {
  const { engines } = review, tracks = trackCount(review), count = Math.max(tracks, engines.length);
  return Array.from({ length: count }, (_, i) => ({ engine: engines[i % engines.length],
    track: i < tracks ? TRACKS[i] : count > 1 ? CROSS_TRACK : '' }));
}
// 例如「3 引擎增量审查」「Claude 2 路分身增量审查」「Claude 全量审查」。
function reviewName(review) {
  const { engines, scope } = review, tracks = trackCount(review);
  return (engines.length > 1 ? engines.length + ' 引擎' : ENGINES[engines[0]] + ' ')
    + (tracks ? (engines.length > 1 ? ' ' : '') + tracks + ' 路分身' : '') + SCOPES[scope] + '审查';
}
// 配置卡收起时的摘要，例如「3 引擎 · 增量」「Claude · 2 路分身 · 全量」。
function reviewBrief(review) {
  const { engines, scope } = review, tracks = trackCount(review);
  return [engines.length > 1 ? engines.length + ' 引擎' : ENGINES[engines[0]], tracks && tracks + ' 路分身', SCOPES[scope]].filter(Boolean).join(' · ');
}
const PROMPT_HINTS = {
  backend: '描述接口、数据、业务逻辑或脚本要求',
  frontend: '描述页面、交互与视觉要求',
  review: '说明审查范围或重点关注的风险',
  grok: '描述要交给 Grok 的功能、测试、脚本或独立模块',
  gemini: '描述要交给 Gemini 的调研、文档、测试或独立模块'
};
const STATUS = { running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止', unknown: '未知' };
const VERDICTS = {
  PASS: { text: '审查通过', code: 'PASS', tone: 'ok' },
  CHANGES_REQUESTED: { text: '需要修改', code: 'CHANGES_REQUESTED', tone: 'warn' },
  UNKNOWN: { text: '未给出结论', code: '', tone: 'idle' }
};
const EFFORT_NAMES = { none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '极限', ultra: '顶级', persistent: '持久' };
// 与服务端 codexEfforts 一致，仅在模型不在缓存中时使用。
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const BYPASS_NOTE = '跳过全部权限确认，可执行任意命令';
const ACCESS = {
  codex: {
    key: 'sandbox',
    label: '沙箱模式',
    options: [['danger-full-access', '完全访问'], ['workspace-write', '仅工作区写'], ['read-only', '只读']],
    notes: { 'danger-full-access': '不受沙箱限制，可执行任意命令' }
  },
  claude: {
    key: 'permissionMode',
    label: '权限模式',
    options: [['bypassPermissions', '跳过全部确认'], ['acceptEdits', '自动接受编辑'], ['auto', '自动判断'],
      ['plan', '只读规划'], ['dontAsk', '不询问'], ['manual', '手动确认']],
    notes: { bypassPermissions: BYPASS_NOTE }
  },
  grok: {
    key: 'permissionMode',
    label: '权限模式',
    options: [['plan', '只读规划'], ['default', '标准确认'], ['acceptEdits', '自动接受编辑'], ['auto', '自动判断'],
      ['dontAsk', '不询问'], ['bypassPermissions', '跳过全部确认']],
    notes: { bypassPermissions: BYPASS_NOTE }
  },
  gemini: {
    key: 'permissionMode',
    label: '权限模式',
    options: [['plan', '只读规划'], ['default', '标准确认'], ['accept-edits', '自动接受编辑'], ['auto', '自动判断'],
      ['bypassPermissions', '跳过全部确认']],
    notes: { bypassPermissions: BYPASS_NOTE }
  }
};
const accessLabel = (spec, id) => spec.options.find(option => option[0] === id)?.[1] ?? id;
const KEY_TYPES = new Set(['agent.message', 'tool.call', 'tool.result', 'error', 'warning', 'raw.stderr',
  'dispatch.finished', 'pipeline.finished']);
// 服务端已排除这两类内部事件，这里再挡一次，避免旧版服务端把它们带进事件流。
const HIDDEN_TYPES = new Set(['raw.stdout', 'progress']);
const visibleEvents = events => events.filter(event => !HIDDEN_TYPES.has(event.type));
const SKINS = ['ai-portrait', 'ai-chibi'];
// 各形态按顺序尝试素材键名，缺失或解码失败时换下一个，全部不可用则显示引擎图标。
const CAST = {
  codex: { name: 'GPT 娘', duty: '后端', icon: 'backend', looks: { chibi: ['gpt-chibi', 'gpt-portrait'],
    derp: ['gpt-chibi-derp', 'gpt-chibi', 'gpt-portrait'], portrait: ['gpt-portrait', 'gpt-chibi'] },
  lines: { busy: '再写一行就睡…', done: '搞定啦，可以去补觉了…', idle: '有活再叫我…', offline: '找不到 CLI…' } },
  claude: { name: 'Claude 娘', duty: '前端 / 审查', icon: 'frontend',
    looks: { chibi: ['claude-chibi', 'claude-portrait'], portrait: ['claude-portrait', 'claude-chibi'] },
    lines: { busy: '规范核查中…', done: '大功告成，优雅收官！', idle: '随时待命。', offline: '还没连上我。' } },
  grok: { name: '洛可', duty: '协作', icon: 'grok', looks: { chibi: ['grok-chibi', 'grok-portrait'], portrait: ['grok-portrait', 'grok-chibi'] },
    lines: { busy: '杂鱼快点干活！', done: '哼哼，杂鱼看傻了吧？', idle: '杂鱼，没活了？', offline: '居然找不到我？' } },
  gemini: { name: 'Gemini 娘', duty: '协作 / 审查', icon: 'gemini',
    looks: { chibi: ['gemini-chibi', 'gemini-portrait'], portrait: ['gemini-portrait', 'gemini-chibi'] },
    lines: { busy: '本小姐认真处理中…', done: '锵~ 本小姐完美收工！', idle: '哼哼~ 有活就叫本小姐！', offline: '没找到 agy CLI 呀…', login: '终端还没登 agy 呀…' } }
};
// 角色舞台的配方，决定任务进行中与完成时的专属动画。图形是 panel.html 中的 fx-*，动作编排在 app.css「角色动画」。
// sigil 是背后的光轮，由外到内逐层反向旋转；props 是只在工作时出现的道具，可附带位置；drift 与 burst 是粒子的种类和数量；
// waves 是庆祝时三波粒子的时刻（秒）：Q 版对齐 CSS 编排的起跳与落地，立绘对齐视频的两次起跳与中间的落地。
const STAGE = {
  codex: {
    chibi: {
      sigil: ['fx-codex-ring', 'fx-codex-bloom'], props: ['doze', 'doze', 'doze', 'term'], orbit: 6,
      drift: { star: 6, petal: 5, code: 3, brace: 1, dust: 4 }, waves: [.74, 1.66, 2.4],
      burst: { petal: 13, star: 12, ribbon: 9, dust: 9 }, rain: { petal: 6, ribbon: 4, star: 6 }
    },
    portrait: {
      sigil: ['fx-codex-chart', 'fx-codex-crystal'], props: [], orbit: 0,
      drift: { dust: 14, star: 8, bokeh: 4, petal: 2 }, waves: [.42, 1.1, 2.72],
      burst: { petal: 11, star: 15, dust: 14 }, rain: { petal: 9, star: 11, dust: 7 }
    }
  },
  claude: {
    chibi: {
      sigil: ['fx-claude-ring', 'fx-claude-corona'], props: ['leaf', 'leaf', 'leaf', 'quill'], orbit: 6,
      drift: { star: 6, petal: 5, code: 2, brace: 1, dust: 4 }, waves: [.44, 1.12, 1.74],
      burst: { petal: 14, star: 10, ribbon: 11, dust: 9 }, rain: { petal: 7, ribbon: 5, star: 4 }
    },
    portrait: {
      sigil: ['fx-claude-orrery', 'fx-claude-sunstar'], props: [], orbit: 0,
      drift: { dust: 13, star: 6, bokeh: 4, petal: 3 }, waves: [.36, 1.1, 2.66],
      burst: { petal: 13, star: 12, dust: 14 }, rain: { petal: 13, star: 7, dust: 6 }
    }
  },
  grok: {
    chibi: {
      sigil: ['fx-grok-ring', 'fx-grok-rose'], orbit: 6,
      props: ['rune', 'quake', ['bat', { px: .37, py: -.2 }], ['bat', { px: -.41, py: .13 }], ['bat', { px: .4, py: .17 }]],
      drift: { star: 7, petal: 6, code: 2, dust: 4 }, waves: [.44, 1.68, 2.5],
      burst: { petal: 14, star: 12, ribbon: 8, dust: 9 }, rain: { petal: 8, ribbon: 3, star: 6 }
    },
    portrait: {
      sigil: ['fx-grok-window', 'fx-grok-blades'], props: [], orbit: 0,
      drift: { dust: 13, star: 8, bokeh: 4, petal: 3 }, waves: [.5, 1.1, 2.8],
      burst: { petal: 13, star: 14, dust: 12 }, rain: { petal: 12, star: 9, dust: 6 }
    }
  },
  gemini: {
    chibi: {
      sigil: ['fx-gemini-ring', 'fx-gemini-bloom'], props: [['gem', { px: -.34 }], ['gem', { px: .34 }]], orbit: 6,
      drift: { star: 8, petal: 6, brace: 1, dust: 5 }, waves: [.5, 1.5, 2.5],
      burst: { star: 15, petal: 12, ribbon: 8, dust: 9 }, rain: { star: 8, petal: 6, ribbon: 3 }
    },
    portrait: {
      sigil: ['fx-gemini-orbit', 'fx-gemini-polaris'], props: [], orbit: 0,
      drift: { dust: 14, star: 9, bokeh: 4, petal: 2 }, waves: [.42, 1.2, 2.72],
      burst: { star: 17, petal: 9, dust: 14 }, rain: { star: 13, petal: 7, dust: 7 }
    }
  }
};
// 立绘的全身动画素材，均为从头到脚的 60fps 透明视频，WebM 在 assets/characters/，清单由各引擎的 *-video-manifest.json 给出。
const ACTORS = { codex: { videos: codexVideos }, claude: { videos: claudeVideos }, grok: { videos: grokVideos }, gemini: { videos: geminiVideos } };
// 两种立绘动画方案。窄卡片只显示 b 中的文字。
const MODE_LABELS = {
  sprite: { text: ['', '60fps', ' 动画'], hint: '从头到脚的全身动画，每秒 60 帧' },
  fx: { text: ['基础', '特效'], hint: '静态立绘配合光效，备用方案' }
};
// 各种粒子的图形，没有列出的种类（光尘、光斑、震波）由样式绘制。带引擎名的是专属图形。
const SHAPES = { star: () => 'fx-star', code: () => 'fx-code', brace: () => 'fx-brace', ribbon: () => 'fx-ribbon',
  petal: engine => 'fx-' + engine + '-petal', leaf: engine => 'fx-' + engine + '-page', quill: engine => 'fx-' + engine + '-quill',
  doze: engine => 'fx-' + engine + '-doze', term: engine => 'fx-' + engine + '-term', bat: engine => 'fx-' + engine + '-bat',
  rune: engine => 'fx-' + engine + '-rune', gem: engine => 'fx-' + engine + '-gem' };
const DERP_USAGE = 85;     // Codex 任一窗口的用量超过该百分比时，GPT 娘自动降智
const DERP_LINES = { failed: '呜哇…翻车了', stopped: '被叫停啦…', quota: '额度快烧干…', click: '脑袋空空…' };
const CUSTOM = '__custom__';
const PAGE = 400;
const POLL_ACTIVE = 1500, POLL_IDLE = 5000;
// 历史归档展开后先列出的条数，其余由「显示全部」展开。
const ARCHIVE_SHORT = { pipelines: 2, runs: 5 };
const LIST_LIMIT = 80;     // 服务端快照的 runLimit，达到后更早的记录不会返回

/* ───────────── DOM 工具（只使用 textContent 与安全 DOM API）───────────── */

const $ = id => document.getElementById(id);
const refs = root => Object.fromEntries([...root.querySelectorAll('[data-f]')].map(el => [el.dataset.f, el]));

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'data') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.filter(child => child !== null && child !== undefined && child !== ''));
  return el;
}

// 命名空间取自页面内的图标集，源码中不出现任何 URL 字面量。
const ns = document.querySelector('.sprite').namespaceURI;
function sprite(id, className) {
  const svg = document.createElementNS(ns, 'svg'), use = document.createElementNS(ns, 'use');
  if (className) svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}
const icon = name => sprite('i-' + name, 'icon');
const setIcon = (svg, name) => setAttr(svg.firstElementChild, 'href', '#i-' + name);

function setText(el, value) {
  const text = String(value ?? '');
  if (el.textContent !== text) el.textContent = text;
}
function setAttr(el, name, value) {
  if (value === null || value === undefined) el.removeAttribute(name);
  else if (el.getAttribute(name) !== String(value)) el.setAttribute(name, value);
}
function setMessage(el, text) {
  setText(el, text || '');
  el.hidden = !text;
}

/* 展开与收起的状态只记在本机。宿主可能禁用沙箱内的 localStorage，读写失败时仅本次会话有效。 */
const foldKey = name => 'dual-forge:fold:' + name;
function savedFold(name) {
  try { return localStorage.getItem(foldKey(name)) !== 'closed'; }
  catch { return true; }
}
function saveFold(name, open) {
  try { localStorage.setItem(foldKey(name), open ? 'open' : 'closed'); }
  catch { /* 不影响展开与收起 */ }
}
// 标题按钮控制正文的显隐，收起后显示摘要。area 为响应点击的范围，默认只有按钮本身。
function setupFold(name, { button, body, summary, area = button }) {
  const show = open => {
    body.hidden = !open;
    summary.hidden = open;
    setAttr(button, 'aria-expanded', open);
  };
  show(savedFold(name));
  area.addEventListener('click', () => {
    const open = body.hidden;
    show(open);
    saveFold(name, open);
  });
}

// 仅在选项真的变化时重建，避免轮询关闭用户正打开的下拉框。
function setOptions(select, groups, value) {
  const signature = JSON.stringify(groups);
  if (select._signature !== signature && document.activeElement === select && select._signature) {
    if (!select._deferred) {
      select._deferred = true;
      select.addEventListener('blur', () => { select._deferred = false; render(); }, { once: true });
    }
    return;
  }
  if (select._signature !== signature) {
    select._signature = signature;
    const option = item => h('option', { value: item.value }, item.label);
    select.replaceChildren(...groups.map(item => item.items
      ? h('optgroup', { label: item.label }, ...item.items.map(option)) : option(item)));
  }
  if (select.value !== value) select.value = value;
}

// 先移除再按序插入，未变化的节点不会移动，焦点、滚动与展开状态得以保留。
function reconcile(parent, items, cache, key, create) {
  const wanted = new Set(items.map(key));
  for (const child of [...parent.children]) if (!wanted.has(child.dataset.key)) child.remove();
  let cursor = parent.firstElementChild;
  for (const item of items) {
    const id = key(item);
    let entry = cache.get(id);
    if (!entry) {
      entry = create(item);
      entry.el.dataset.key = id;
      cache.set(id, entry);
    }
    entry.update?.(item);
    if (entry.el === cursor) cursor = cursor.nextElementSibling;
    else parent.insertBefore(entry.el, cursor);
  }
}
function prune(cache, ids) {
  for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
}

/* ───────────── 格式化 ───────────── */

const number = value => Number(value || 0).toLocaleString('en-US');
const pad = value => String(value).padStart(2, '0');
const firstLine = text => String(text ?? '').trim().split(/\r?\n/, 1)[0].slice(0, 300);
const lastLine = text => String(text ?? '').trim().split(/\r?\n/).at(-1).trim().slice(0, 300);
// 多行 Markdown 压成一行纯文本，用于任务卡摘要。
const plainPreview = text => String(text ?? '').slice(0, 600).replace(/^[ \t]*(?:#{1,6}|>|[-*+])[ \t]+/gm, '').replace(/[*`]/g, '')
  .replace(/\s+/g, ' ').trim().slice(0, 200);
const baseName = path => String(path || '').split(/[\\/]/).filter(Boolean).at(-1) || path || '';
const versionNumber = text => /\d+\.\d+[\w.-]*/.exec(text || '')?.[0] ?? (text || '');
// 路径规则取决于服务端系统：优先看探测到的 CLI 路径，都没有时再参考本机。
function onWindows() {
  const binary = Object.keys(ENGINES).map(engine => state?.catalog?.[engine]?.binary ?? '')
    .find(path => /^(?:[a-zA-Z]:)?[\\/]/.test(path));
  return binary ? !binary.startsWith('/') : /Windows/i.test(navigator.userAgent);
}
// 与服务端 validateCwd 一致：Windows 只接受盘符绝对路径与 UNC 路径，\foo 依赖当前盘符，不算绝对路径。
const isAbsolutePath = path => onWindows()
  ? /^[a-zA-Z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(path) : path.startsWith('/');
const examplePath = () => onWindows() ? 'C:\\path\\to\\project' : '/path/to/project';
const pathError = path => !path || isAbsolutePath(path) ? '' : onWindows()
  ? '请填写带盘符的绝对路径或 UNC 路径，例如 C:\\path\\to\\project 或 \\\\server\\share'
  : '请填写以 / 开头的绝对路径，例如 ' + examplePath();
// 资源管理器「复制为路径」会带上引号。
const cleanPath = value => value.trim().replace(/^"(.*)"$/, '$1').trim();

function clock(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
  return date.toDateString() === new Date().toDateString() ? time
    : pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + time;
}
function duration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 10) return seconds.toFixed(1) + '秒';
  const total = Math.round(seconds);
  if (total < 60) return total + '秒';
  if (total < 3600) return Math.floor(total / 60) + '分' + pad(total % 60) + '秒';
  return Math.floor(total / 3600) + '小时' + pad(Math.floor(total % 3600 / 60)) + '分';
}
const liveDuration = since => duration(Math.max(0, Math.round((Date.now() - Date.parse(since)) / 1000)));
function compact(value) {
  if (value < 1000) return String(value);
  const [scaled, unit] = value < 999950 ? [value / 1000, 'k'] : [value / 1e6, 'M'];
  return scaled.toFixed(1).replace(/\.0$/, '') + unit;
}
const cost = value => '$' + (value < 0.1 ? value.toFixed(4) : value.toFixed(2));
function pretty(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? JSON.stringify(value, null, 2) : text;
  } catch { return text; }
}

/* ───────────── 状态 ───────────── */

// 独立桌面版由 preload 注入的桥接对象提供工具调用与主题；在 Antigravity 中不存在，经 MCP 宿主通信。
const desktop = window.dualForgeDesktop ?? null;
const app = new App({ name: 'Dual Forge', version: '1.3.0' });
const hosted = !!desktop || window.parent !== window;
let state = null;
let connected = false, stopped = false;
let loadError = '';
let configEpoch = 0, quotaEpoch = 0;
let windowSize = PAGE;     // 面板保留的事件条数，每次「加载更早」增加一页
let loadedScope = null;    // state.events 所属的服务端筛选范围，与 scopeKey() 不同说明正在切换
let older = false;         // 当前范围内是否还有更早的事件
let newestFirst = true;
let unseen = 0;
let expandAll = { pipelines: false, runs: false };
const filter = { engine: '', role: '', type: '', run: '' };
const expandedEventIds = new Set();
const eventCards = new Map(), runCards = new Map(), pipelineCards = new Map();

// 交给服务端的筛选条件。空值必须整项省略，服务端会拒绝空字符串；事件类型只在本地筛选。
const scope = () => Object.fromEntries(Object.entries({ runId: filter.run, engine: filter.engine, role: filter.role })
  .filter(([, value]) => value));
const scopeKey = () => JSON.stringify(scope());
const ALL = '{}';

const pipelineRunning = () => !!state?.pipelines.some(p => p.status === 'running');
const isActive = () => !!state && (state.stats.activeRunCount > 0 || pipelineRunning());

/* ───────────── 工具调用 ───────────── */

function parseResult(res) {
  // 配置冲突与待确认的告警会附带 code、最新 config 与 configWarnings，由调用方决定如何处理。
  if (res?.isError) throw Object.assign(new Error(res.content?.[0]?.text || '调用失败'), res.structuredContent);
  return res?.structuredContent ?? JSON.parse(res?.content?.[0]?.text || '{}');
}
async function callTool(name, args = {}) {
  if (!connected) throw new Error('尚未连接到 MCP 宿主，无法执行此操作');
  return parseResult(await (desktop ? desktop.callTool(name, args) : app.callServerTool({ name, arguments: args })));
}

/* 首屏的 setup() 先于 connect() 执行，此时开始的素材读取要等连接成功，不能因为尚未连接就放弃。
   连接失败时通知已有的等待者改用静态立绘，并为下次重试重新开始等待。 */
let linked, unlinked, whenConnected;
function awaitLink() {
  whenConnected = new Promise((done, fail) => { linked = done; unlinked = fail; });
  whenConnected.catch(() => {});     // 没有等待者时不算未处理的异常
}
awaitLink();
const fetchVideoAsset = createVideoFetcher({ whenConnected: () => whenConnected, call: (name, args) => {
  if (stopped) throw new Error('面板已关闭，停止读取素材');
  return callTool(name, args);
} });

async function withBusy(button, task) {
  if (button.getAttribute('aria-busy') === 'true') return;
  button.setAttribute('aria-busy', 'true');
  try { return await task(); }
  catch (error) { toast(error.message || String(error), 'error'); }
  finally { button.removeAttribute('aria-busy'); }
}

function toast(text, tone = 'ok', action) {
  const el = h('div', { class: 'toast', data: { tone }, role: tone === 'error' ? 'alert' : null },
    icon(tone === 'error' ? 'alert' : 'check'), h('p', {}, text));
  let timer;
  const close = () => { clearTimeout(timer); el.remove(); };
  const arm = () => { timer = setTimeout(close, tone === 'error' ? 9000 : 4500); };
  if (action) el.append(h('button', { type: 'button', class: 'link', onclick: () => { close(); action.run(); } }, action.label));
  el.append(h('button', { type: 'button', class: 'toast-close', 'aria-label': '关闭通知', onclick: close }, icon('x')));
  el.addEventListener('pointerenter', () => clearTimeout(timer));
  el.addEventListener('pointerleave', arm);
  $('toasts').append(el);
  while ($('toasts').children.length > 4) $('toasts').firstElementChild.remove();
  arm();
}

async function copyText(text, button) {
  let done = false;
  try {
    await navigator.clipboard.writeText(text);
    done = true;
  } catch {
    // 宿主 iframe 可能未授予剪贴板权限，退回选区复制。
    const area = h('textarea', { class: 'offscreen', readonly: true, 'aria-hidden': 'true' });
    area.value = text;
    document.body.append(area);
    area.select();
    try { done = document.execCommand('copy'); } catch { /* 由下方提示处理 */ }
    area.remove();
    button.focus({ preventScroll: true });
  }
  if (!done) return toast('复制失败，请手动选择文本复制', 'error');
  const label = button.querySelector('span');
  setText(label, '已复制');
  clearTimeout(button._timer);
  button._timer = setTimeout(() => setText(label, '复制'), 1600);
}
const copyButton = text => {
  const button = h('button', { type: 'button', class: 'copy', onclick: () => copyText(typeof text === 'function' ? text() : text, button) },
    icon('copy'), h('span', {}, '复制'));
  return button;
};

/* ───────────── 双模式主题 ───────────── */

let skin = SKINS[0];
let skinChoice = null;     // 用户刚选择、服务端尚未确认的主题；保存失败时保留，仅作本地预览

function applySkin(next) {
  skin = next;
  document.documentElement.dataset.skin = next;
  for (const input of $('skins').querySelectorAll('input')) input.checked = input.value === next;
  for (const face of fixedFaces) face.sync();
  renderCast();
}
// 每次收到状态都会调用。保存期间旧的轮询结果不会把界面切回去。
function syncSkin() {
  const saved = state?.config?.ui?.theme, next = skinChoice ?? (SKINS.includes(saved) ? saved : SKINS[0]);
  if (next !== skin) applySkin(next);
}
async function chooseSkin(next) {
  skinChoice = next;
  applySkin(next);
  render();     // 任务卡与事件流的头像随主题更换
  try {
    const { config } = await callTool('app_update_config', { ui: { theme: next } });
    if (skinChoice !== next) return;     // 期间又切换过，以最后一次选择的结果为准
    skinChoice = null;
    configEpoch++;
    if (state && config) state.config = { ...state.config, ui: config.ui ?? { theme: next } };
  } catch (error) {
    if (skinChoice === next) toast('主题已切换，但没有保存成功，下次打开会恢复原样：' + (error.message || error), 'error');
  }
}

/* ───────────── 四位角色 ───────────── */

const ASSETS = window.__DUAL_FORGE_ASSETS__ ?? {}, VIDEO_KEYS = window.__DUAL_FORGE_VIDEO_ASSETS__ ?? [];
const portraits = {};      // 额度卡上的角色、对话气泡与状态标签，按引擎索引
const fixedFaces = [];     // 顶栏徽标、状态胶囊与配置速览中的头像，切换主题时统一更新
// reason 是自动降智的原因；override 是用户点击后的选择，原因变化时失效。
const derp = { reason: '', override: null };

// 两端使用同一组 WebP。仅旧版未裁切 PNG 直链需要额外换算取景框。
function figure(look, engine, alt = '') {
  const box = h('span', { class: 'figure', data: { look } });
  const queue = CAST[engine].looks[look].filter(key => isDirectUrl(ASSETS[key]) || String(ASSETS[key] ?? '').startsWith('data:image/'));
  (function next() {
    const key = queue.shift();
    box.toggleAttribute('data-missing', !key);
    box.replaceChildren(key ? h('img', { alt, src: ASSETS[key], draggable: 'false', data: { art: key, ...(isDirectUrl(ASSETS[key]) && ASSETS[key].endsWith('.png') ? { raw: '' } : {}) }, onerror: next })
      : icon(CAST[engine].icon));
  })();
  return box;
}

// 头像只放当前主题需要的一张图，主题或表情变化时再替换，长事件流也不会堆积多余的图片。
function createAvatar(engine, className = 'face') {
  const el = h('span', { class: className, 'aria-hidden': 'true', data: { engine } });
  let current = '', mood = false;
  // 换主题时不带参数调用，沿用上次的表情。
  const sync = (dizzy = mood) => {
    mood = dizzy;
    const look = skin === 'ai-portrait' ? 'portrait' : dizzy && CAST[engine]?.looks.derp ? 'derp' : 'chibi';
    if (look === current) return;
    current = look;
    el.replaceChildren(CAST[engine] ? figure(look, engine) : icon('pipeline'));
  };
  sync();
  return { el, sync };
}
function setupFaces() {
  for (const slot of document.querySelectorAll('[data-face]')) {
    const face = createAvatar(slot.dataset.face);
    fixedFaces.push(face);
    slot.replaceWith(face.el);
  }
  // 合影徽标：Codex 与 Grok 在后，Claude 与 Gemini 在前。
  for (const engine of ['grok', 'codex', 'gemini', 'claude']) {
    const face = createAvatar(engine, 'member');
    fixedFaces.push(face);
    $('emblem-cast').append(face.el);
  }
}

// 额度卡同时放入全部形态，由样式按主题显示其中一个，切换时无需重新解码。
function createPortrait(engine, f, card) {
  const looks = alt => Object.keys(CAST[engine].looks).map(look => figure(look, engine, alt));
  const art = engine === 'codex'
    ? h('button', { type: 'button', class: 'art', onclick: () => {
      derp.override = !art.hasAttribute('data-derp');
      renderCast();
    } }, ...looks(''))
    : h('div', { class: 'art' }, ...looks(CAST[engine].name));
  portraits[engine] = { card, art, mood: f.mood, line: f.line, state: f.state };
  f.sheet.querySelector('.frame').before(art);
  Object.assign(portraits[engine], createStage(engine, f.sheet, portraits[engine]));
}

/* ───────────── 角色舞台（额度卡上的动画）─────────────
   由后到前：fx-back 光轮与光束 → art 角色 → fx-front 粒子 → rim 流金描边 → cue 预览按钮；宽屏时 rim 退到角色身后。
   这里只搭节点，播放与否由 .quota-card 的 data-anim 决定，动作都写在 app.css「角色动画」。 */

const motion = createCastMotion(Object.keys(ENGINES));
const calmQuery = matchMedia('(prefers-reduced-motion: reduce)');

// 低差异序列：散布均匀、每次一致，不必手写坐标。salt 选择互不相关的分量。
const STRIDES = [.618034, .754878, .56984, .414214, .732051, .236068];
const scatter = (i, salt, min, max) => min + ((i + 1) * STRIDES[salt] + salt * .173) % 1 * (max - min);
const kindsOf = counts => {
  const kinds = Object.entries(counts).flatMap(([kind, count]) => Array.from({ length: count }, (_, i) => [(i + .5) / count, kind]));
  return kinds.sort((a, b) => a[0] - b[0]).map(item => item[1]);     // 各种类交错排列
};
function particle(engine, kind, vars = {}) {
  const el = h('i', { class: 'p', data: { kind } }, SHAPES[kind] && sprite(SHAPES[kind](engine)));
  for (const [name, value] of Object.entries(vars)) el.style.setProperty('--' + name, value);
  return el;
}
// 坐标以 --u（角色尺寸）为单位，原点在角色中心。
const round = value => Math.round(value * 1000) / 1000;
const SIZES = { star: [.06, .115], petal: [.075, .115], code: [.09, .11], brace: [.09, .1], ribbon: [.12, .17], dust: [.022, .045], bokeh: [.11, .2] };

// 工作时环绕升腾的微粒。离身体近的放到角色背后，不挡脸。
function driftLayer(engine, counts) {
  const back = [], front = [];
  kindsOf(counts).forEach((kind, i) => {
    const side = i % 2 ? 1 : -1, x = side * scatter(i, 0, .2, .6), time = scatter(i, 3, 3.6, 6);
    (Math.abs(x) < .33 || x > .42 ? back : front).push(particle(engine, kind, {
      px: round(x), py: round(scatter(i, 1, .16, .5)), rise: round(scatter(i, 2, .55, .95)), sway: round(scatter(i, 4, -.09, .09)),
      size: round(scatter(i, 5, ...SIZES[kind])), spin: Math.round(scatter(i, 2, -220, 220)) + 'deg',
      time: round(time) + 's', delay: round(-time * scatter(i, 1, 0, 1)) + 's'
    }));
  });
  return { back, front };
}
// 庆祝时迸发的粒子，分三波。
function burstLayer(engine, counts, waves) {
  const back = [], front = [], kinds = kindsOf(counts);
  kinds.forEach((kind, i) => {
    const wave = i % 5 < 3 ? 0 : i % 5 - 2, angle = i * 2.39996 + .4, reach = scatter(i, 1, .46, .9) * (wave ? .82 : 1);
    (i % 4 ? front : back).push(particle(engine, kind, {
      px: round(Math.cos(angle) * reach), py: round(Math.sin(angle) * reach * .78 - .12), fall: round(scatter(i, 2, .22, .5)),
      sway: round(scatter(i, 4, -.12, .12)), size: round(scatter(i, 5, ...SIZES[kind])), spin: Math.round(scatter(i, 3, 260, 760) * (i % 2 ? 1 : -1)) + 'deg',
      time: round(scatter(i, 0, 2.1, 2.9)) + 's', delay: round(waves[wave] + scatter(i, 5, 0, .12)) + 's'
    }));
  });
  return { back, front };
}
// 庆祝时自上而下飘落的花瓣，横向以整张卡片为范围。data-mid 标出会经过人物的花瓣，全身动画方案不显示它们。
const rainLayer = (engine, counts) => h('div', { class: 'fx-rain' }, ...kindsOf(counts).map((kind, i) => {
  const px = scatter(i, 0, .02, .98), petal = particle(engine, kind, {
    px: round(px), py: round(scatter(i, 2, .7, 1.15)), sway: round(scatter(i, 4, -.16, .16)),
    size: round(scatter(i, 5, ...SIZES[kind]) * .9), spin: Math.round(scatter(i, 3, 180, 540) * (i % 2 ? 1 : -1)) + 'deg',
    time: round(scatter(i, 1, 2.1, 2.8)) + 's', delay: round(.6 + (i * 5 % 13) / 13 * 1.4) + 's'
  });
  petal.toggleAttribute('data-mid', px > .2 && px < .8);
  return petal;
}));

const CUES = {
  working: { word: '待机', icon: 'start', on: ['退出', '预览', 'stop'], hint: '循环播放任务进行中的动画', stop: '点击退出待机预览' },
  celebrate: { word: '庆祝', icon: 'cheer', on: ['重播', '庆祝', 'refresh'], hint: '播放一次任务完成的动画', stop: '正在播放，点击从头重播，按 Esc 退出' }
};
function createStage(engine, sheet, { card, art }) {
  const layer = place => h('div', { class: 'fx fx-' + place, 'aria-hidden': 'true' }), back = layer('back'), front = layer('front');
  for (const [look, recipe] of Object.entries(STAGE[engine])) {
    const group = (name, ...nodes) => h('div', { class: name, data: { look } }, ...nodes);
    const sigil = () => h('span', { class: 'sigil' }, ...recipe.sigil.map(id => h('i', {}, sprite(id))));
    const orbit = () => h('span', { class: 'orbit' }, ...Array.from({ length: recipe.orbit }, (_, i) => {
      const mote = h('i', {}, h('b'));
      mote.style.setProperty('--n', i);
      return mote;
    }));
    const drift = driftLayer(engine, recipe.drift), burst = burstLayer(engine, recipe.burst, recipe.waves);
    back.append(
      group('fx-work', h('i', { class: 'glow' }), h('i', { class: 'rays' }), sigil(), orbit(), ...drift.back),
      group('fx-burst', h('i', { class: 'glow' }), h('i', { class: 'rays' }), sigil(), ...recipe.waves.map((delay, i) => {
        const wave = h('i', { class: 'wave' });
        wave.style.setProperty('--delay', delay + 's');
        wave.style.setProperty('--n', i);
        return wave;
      }), ...burst.back));
    front.append(
      group('fx-work', orbit(), ...drift.front, ...recipe.props.map((prop, i) => {
        const [kind, place] = [prop].flat();
        return particle(engine, kind, { n: i, ...place });
      })),
      group('fx-burst', recipe.rain && rainLayer(engine, recipe.rain), ...burst.front));
  }

  // lens 是固定的取景框，裁切边缘不会跟着晃动；pose 只负责切换动作时的衔接；动作本身作用于 .figure。
  // 图片前后各加一层：aura 是轮廓外的光晕，gleam 是以角色剪影为蒙版的流光。
  const figures = [...art.querySelectorAll('.figure')];
  for (const box of figures) {
    const img = box.querySelector('img');
    if (!img) continue;
    const aura = img.cloneNode(), gleam = h('span', { class: 'gleam', data: { ...img.dataset } }, h('i'));
    aura.className = 'aura';
    aura.alt = '';
    gleam.style.maskImage = 'url("' + img.src + '")';
    const fit = () => { if (img.naturalHeight) gleam.style.aspectRatio = img.naturalWidth + ' / ' + img.naturalHeight; };
    img.addEventListener('load', fit);
    fit();
    box.prepend(aura);
    box.append(gleam);
  }
  const pose = h('span', { class: 'pose' }, ...figures);
  art.append(h('span', { class: 'lens' }, pose));
  art.toggleAttribute('data-stage', true);

  const cues = {}, cue = h('div', { class: 'cue', role: 'group', 'aria-label': CAST[engine].name + '动画预览',
    onkeydown: event => { if (event.key === 'Escape' && motion.view(engine).preview) playCue(engine, ''); } });
  for (const kind of Object.keys(CUES)) {
    cues[kind] = h('button', { type: 'button', data: { cue: kind }, onclick: () => playCue(engine, kind) });
    cue.append(cues[kind]);
  }
  art.before(back);
  // data-actor 在视频就绪后出现，隐藏静态立绘，舞台随之改为立足布局；素材还在读取时保持静态立绘。
  const actors = createActors({ card, lens: art.querySelector('.lens'), assets: ASSETS, videoKeys: VIDEO_KEYS, fetchAsset: fetchVideoAsset, ...ACTORS[engine],
    onChange: live => setAttr(card, 'data-actor', live ? 'video' : null) });
  const stage = { pose, cues, sheet, actors, mode: createModeStore(engine) };
  card.toggleAttribute('data-aside', true);     // 按钮与徽章不放在人物身上，两种方案下位置一致
  // 保存的方案缺少素材时退回基础特效，但不改动用户的选择。
  const start = actors.available(stage.mode.get()) ? stage.mode.get() : 'fx';
  actors.setMode(start);
  sheet.append(front, h('span', { class: 'rim', 'aria-hidden': 'true' }, h('i')), cue, createModeSwitch(engine, stage, start));
  sheet.querySelector('.mood').append(h('span', { class: 'mood-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
    h('span', { class: 'mood-stars', 'aria-hidden': 'true' }, sprite('fx-star'), sprite('fx-star'), sprite('fx-star')));
  return stage;
}
function createModeSwitch(engine, { actors, mode: store }, start) {
  const options = MODES.map(mode => {
    const { text, hint } = MODE_LABELS[mode], [lead, name, tail] = text, ready = actors.available(mode);
    return h('label', { title: ready ? text.join('') + '：' + hint : text.join('') + '：缺少素材，无法使用' },
      h('input', { type: 'radio', name: engine + '-mode', value: mode, checked: start === mode, disabled: !ready, 'aria-label': text.join('') }),
      h('span', {}, lead && h('em', {}, lead), h('b', {}, name), tail && h('em', {}, tail)));
  });
  return h('div', { class: 'modes', role: 'radiogroup', 'aria-label': CAST[engine].name + '立绘动画方案', onchange: event => {
    store.set(event.target.value);
    actors.setMode(event.target.value);
    renderCast();
  } }, ...options);
}
function playCue(engine, kind) {
  motion.preview(engine, kind);
  renderCast();
}
function renderCues(cues, { preview, running }, still) {
  for (const [kind, button] of Object.entries(cues)) {
    const spec = CUES[kind], on = preview === kind, idle = kind === 'working' && running && !on;
    const signature = [on, idle, still].join();
    if (button._signature === signature) continue;
    button._signature = signature;
    button.toggleAttribute('data-on', on);
    setAttr(button, 'aria-disabled', idle ? 'true' : null);
    // 窄卡片只显示 b 中的两个字，完整名称始终留给读屏软件与悬浮提示。
    button.replaceChildren(icon(on ? spec.on[2] : spec.icon), ...(on
      ? [h('b', {}, spec.on[0]), h('em', {}, spec.on[1])] : [h('em', {}, '预览'), h('b', {}, spec.word)]));
    setAttr(button, 'aria-label', on ? spec.on[0] + spec.word + '预览' : '预览' + spec.word);
    setAttr(button, 'title', idle ? '任务进行中，正在播放待机动画' : on ? spec.stop
      : spec.hint + (calmQuery.matches && still ? '。系统已关闭动画效果，预览仍会完整播放，真实任务只显示静态光效' : ''));
  }
}

// 角色当前的姿势：衔接变换与动作变换的合成结果。
function stance(pose) {
  const matrix = el => new DOMMatrix(getComputedStyle(el).transform);
  const figure = [...pose.children].find(el => el.offsetWidth > 0);
  return String(figure ? matrix(pose).multiply(matrix(figure)) : matrix(pose));
}
// 切换动作。take 变化说明要从头播放，先退回 idle 再进入，让一次性动画重新开始。
function playAnim(portrait, { anim, take, preview }) {
  const { card, art, mood, sheet, pose } = portrait, targets = [card, art, mood];
  const replay = anim === 'celebrate' && take !== portrait.take;
  portrait.take = take;
  if (card.dataset.anim === anim && !replay) return setAttr(card, 'data-preview', preview || null);
  const from = stance(pose);
  setAttr(card, 'data-preview', preview || null);
  if (replay) {
    for (const el of targets) el.dataset.anim = 'idle';
    for (const burst of sheet.querySelectorAll('.fx-burst')) burst.replaceWith(burst.cloneNode(true));
    void card.offsetWidth;
  }
  for (const el of targets) el.dataset.anim = anim;
  // 从切换前的姿势过渡到新动作，角色不会瞬移。立即指定开始时间，否则首帧还没有生效，会闪回原位。
  if (calmQuery.matches && !preview) return;
  for (const blend of pose.getAnimations()) blend.cancel();
  pose.animate([{ transform: from }, { transform: 'none' }], { duration: 480, easing: 'cubic-bezier(.3, 0, .3, 1)' }).startTime = document.timeline.currentTime;
}

// 庆祝与谢幕的结束时间比每秒一次的 tick 更精确，单独计时。
let curtain;
function scheduleCurtain() {
  clearTimeout(curtain);
  const wait = motion.wait();
  if (wait !== null) curtain = setTimeout(() => {
    renderCast();
    if (state) keepScroll(renderProgress);
  }, wait + 20);
}

// 返回自动降智的原因，附带任务 ID，同一任务只触发一次。
function derpReason() {
  const last = state?.runs.filter(run => run.engine === 'codex').reduce((a, b) => a && a.startedAt > b.startedAt ? a : b, null);
  if (last?.status === 'failed' || last?.status === 'stopped') return last.status + ':' + last.runId;
  return peakUsage(state?.quota?.codex) > DERP_USAGE ? 'quota' : '';
}
function renderCast() {
  const reason = derpReason();
  if (reason !== derp.reason) Object.assign(derp, { reason, override: null });
  const chibi = skin === 'ai-chibi', dizzy = chibi && (derp.override ?? !!reason);
  for (const [engine, portrait] of Object.entries(portraits)) {
    const { art, mood, line, state: label, cues, actors, mode } = portrait, act = motion.view(engine);
    const running = state?.runs.filter(run => run.engine === engine && run.status === 'running').length ?? 0;
    const offline = state?.catalog?.[engine]?.available === false, silly = engine === 'codex' && dizzy;
    const { lines } = CAST[engine];
    playAnim(portrait, act);
    actors.play(act.anim, act.take);
    actors.setEnabled(!chibi);
    // 全身动画不受系统的减弱动态影响，按钮说明随之变化。
    renderCues(cues, act, chibi || mode.get() === 'fx');
    art.toggleAttribute('data-derp', silly);
    art.toggleAttribute('data-busy', running > 0);
    if (engine === 'codex') {
      art.disabled = !chibi;
      setAttr(art, 'aria-label', chibi ? 'GPT 娘，点击切换降智彩蛋' : 'GPT 娘');
      setAttr(art, 'aria-pressed', chibi ? dizzy : null);
      setAttr(art, 'title', chibi ? dizzy ? '点一下，帮 GPT 娘恢复清醒' : '点一下，看看 GPT 娘降智' : null);
    }
    const dazed = silly && (DERP_LINES[reason.split(':')[0]] ?? DERP_LINES.click);
    // 工作与庆祝（含预览）时换上对应台词，工作时的省略号由跳动的光点代替。
    if (act.anim !== 'idle') {
      const party = act.anim === 'celebrate';
      setText(line, party ? lines.done : (dazed || lines.busy).replace(/…$/, ''));
      setMessage(label, party ? '圆满完成' : '干活中' + (running > 1 ? ' ×' + running : ''));
      setAttr(mood, 'data-state', party ? 'done' : 'busy');
      continue;
    }
    const locked = !offline && signedOut(state?.quota?.[engine]);
    setText(line, dazed || (offline ? lines.offline : locked ? lines.login ?? lines.idle : lines.idle));
    setMessage(label, offline ? 'CLI 离线' : locked ? '待登录' : '');
    setAttr(mood, 'data-state', offline ? 'offline' : locked ? 'login' : null);
  }
  scheduleCurtain();
}

/* ───────────── 引擎字段（配置卡片与单次覆盖共用）───────────── */

function createEngineFields(host, { role, engine = ROLES[role].engine, section = ROLES[role].config, inherit = false, access = true, onChange }) {
  const accessSpec = ACCESS[engine], accessKey = accessSpec.key;
  const customizable = engine !== 'codex';     // 其余引擎接受列表之外的模型名
  host.append($('tpl-engine-fields').content.cloneNode(true));
  const f = refs(host);
  const value = { model: '', effort: '', access: '' };
  let custom = false, autoEffort = false, base = null, catalogIds = '';
  let replaced = '';      // 仅默认配置使用：换模型后被自动替换掉的推理度，非空表示当前推理度不是用户选的

  if (access) setText(f.accessLabel, accessSpec.label);
  else f.accessField.remove();

  const models = () => state?.catalog?.[engine]?.models ?? [];
  const resolvedModel = () => value.model || (inherit && !custom && base?.model) || '';
  const modelInfo = () => models().find(model => model.id === resolvedModel());
  const listed = id => models().some(model => model.id === id);
  // 某个模型支持的推理度。只有 Codex 随模型而定。
  const levelsOf = model => customizable ? state.catalog[engine].efforts.map(item => item.id)
    : models().find(item => item.id === model)?.efforts ?? CODEX_EFFORTS;
  const supports = ({ model, effort }) => levelsOf(model).includes(effort);
  function efforts() {
    if (customizable) return state.catalog[engine].efforts.map(item => ({ value: item.id, label: item.id + ' · ' + item.label }));
    const info = modelInfo();
    return levelsOf(resolvedModel()).map(id => ({ value: id,
      label: id + (EFFORT_NAMES[id] ? ' · ' + EFFORT_NAMES[id] : '') + (id === info?.defaultEffort ? '（模型默认）' : '') }));
  }
  function defaultEffort(ids) {
    const info = modelInfo();
    if (info?.defaultEffort && ids.includes(info.defaultEffort)) return info.defaultEffort;
    return ids.includes('high') ? 'high' : ids[0];
  }
  // 用户换模型后原推理度不可用时，先选一个可用的并记下原值，换回支持它的模型时恢复。
  function adaptEffort() {
    const levels = levelsOf(value.model), wanted = replaced || value.effort, fits = levels.includes(wanted);
    value.effort = fits ? wanted : levels.includes(base.effort) ? base.effort : defaultEffort(levels);
    replaced = fits ? '' : wanted;
  }

  function update() {
    if (!state?.config) return;
    base = state.config[section];

    const list = models().map(model => ({ value: model.id, label: model.name.startsWith(model.id) ? model.name : model.name + ' · ' + model.id }));
    if (inherit) list.unshift({ value: '', label: '跟随配置 · ' + base.model });
    // 目录可能先返回内置列表，稍后才换成 CLI 的真实列表。手动输入的模型出现在新列表中时改为直接选中。
    const ids = models().map(model => model.id).join('\n');
    if (ids !== catalogIds && document.activeElement !== f.custom) {
      catalogIds = ids;
      if (custom && listed(value.model)) custom = false;
    }
    // 已选或已保存的模型不在列表中时补上一项，避免下拉框变空。
    for (const id of new Set([!custom && value.model, !inherit && base.model])) {
      if (id && !listed(id)) list.push({ value: id, label: id + (customizable ? '（不在模型列表中）' : '（不在模型缓存中）') });
    }
    if (customizable) list.push({ value: CUSTOM, label: '自定义模型…' });
    setOptions(f.model, list, custom ? CUSTOM : value.model);
    f.model.disabled = false;
    f.custom.hidden = !custom;

    const options = efforts(), levels = options.map(item => item.value);
    const canInherit = inherit && levels.includes(base.effort);
    if (inherit) {
      if (autoEffort && canInherit) { value.effort = ''; autoEffort = false; }
      if (value.effort ? !levels.includes(value.effort) : !canInherit) {
        autoEffort = true;
        value.effort = defaultEffort(levels);
      }
    // 默认配置中的不兼容来自外部更新或目录变化，原样显示，由用户决定，不能自动换成其他值。
    } else if (!levels.includes(value.effort)) options.push({ value: value.effort, label: value.effort + '（当前模型不支持）' });
    if (canInherit) options.unshift({ value: '', label: '跟随配置 · ' + base.effort });
    setOptions(f.effort, options, value.effort);
    f.effort.disabled = false;

    if (access) {
      const choices = accessSpec.options.map(([id, label]) => ({ value: id, label: label + ' · ' + id }));
      if (inherit) choices.unshift({ value: '', label: '跟随配置 · ' + accessLabel(accessSpec, base[accessKey]) });
      setOptions(f.access, choices, value.access);
      f.access.disabled = false;
      const note = accessSpec.notes[value.access || base[accessKey]];
      setMessage(f.accessNote, inherit ? '' : note);
    }
    setMessage(f.modelNote, inherit ? '' : modelInfo()?.description);
    setMessage(f.effortNote, replaced && value.model + ' 不支持 ' + replaced + '，已自动改为 ' + value.effort);
  }

  function changed() {
    update();
    onChange?.();
  }
  f.model.addEventListener('change', () => {
    const settled = !inherit && supports(value);
    custom = f.model.value === CUSTOM;
    value.model = custom ? f.custom.value.trim() : f.model.value;
    // 已经提示过不兼容的推理度必须由用户选择，再换模型也不代为决定。
    if (settled) adaptEffort();
    setMessage(f.modelError, '');
    changed();
    if (custom) f.custom.focus();
  });
  f.custom.addEventListener('input', () => {
    value.model = f.custom.value.trim();
    setMessage(f.modelError, '');
    changed();
  });
  f.effort.addEventListener('change', () => {
    value.effort = f.effort.value;
    autoEffort = false;
    replaced = '';
    changed();
  });
  f.access?.addEventListener('change', () => {
    value.access = f.access.value;
    changed();
  });

  return {
    update,
    // 只写入给出的字段，其余保留用户正在编辑的内容。
    set(config) {
      if ('model' in config) {
        value.model = config.model;
        custom = false;
        f.custom.value = listed(config.model) ? '' : config.model;     // 改选「自定义模型」时可接着编辑
        setMessage(f.modelError, '');
      }
      if ('effort' in config) value.effort = config.effort;
      if ('model' in config || 'effort' in config) replaced = '';
      if (accessKey in config) value.access = config[accessKey];
      update();
    },
    supports,
    // 当前推理度是换模型时自动选的，不是用户的选择。
    effortReplaced: () => !!replaced,
    // 标出与模型不兼容的推理度，传入空值则清除。
    markEffort(text) { setMessage(f.effortError, text); },
    revealEffort(focus) {
      host.closest('details')?.setAttribute('open', '');
      if (focus) f.effort.focus();
    },
    // 空字符串表示跟随配置，读取时整项省略，避免触发服务端的非空校验。
    read() {
      const result = {};
      if (value.model) result.model = value.model;
      if (value.effort) result.effort = value.effort;
      if (access && value.access) result[accessKey] = value.access;
      return result;
    },
    validate() {
      const message = custom && !value.model ? '请输入模型名称，或改选列表中的模型'
        : value.model.startsWith('-') ? '模型名称不能以 - 开头' : '';
      setMessage(f.modelError, message);
      if (message) {
        host.closest('details')?.setAttribute('open', '');
        f.custom.focus();
      }
      return !message;
    },
    describe() {
      if (!base) return '';
      const parts = [resolvedModel() || '未填写模型', value.effort || base.effort];
      if (access) parts.push(accessLabel(accessSpec, value.access || base[accessKey]));
      return parts.join(' · ');
    },
    overridden: () => custom || !!(value.model || value.effort || value.access)
  };
}

/* ───────────── 审查选项（配置抽屉、审查与流水线标签页共用）───────────── */

const reviewOf = config => ({ ...REVIEW_DEFAULTS, ...config?.review });
// 引擎顺序决定各分轨由谁负责，因此顺序不同也视为不同的策略。
const reviewKey = ({ engines, parallelTracks, trackPreset, scope }) => [engines, parallelTracks, trackPreset, scope].join('|');
const sameReview = (a, b) => reviewKey(a) === reviewKey(b);

let reviewForms = 0;
// inherit：派发表单在用户改动之前始终跟随已保存的默认策略。files：是否提供变更文件清单。
function createReviewOptions(host, { inherit = false, files = false, onChange } = {}) {
  host.append($('tpl-review').content.cloneNode(true));
  const f = refs(host), radios = [...host.querySelectorAll('input[type="radio"]')], group = 'review-' + ++reviewForms;
  let value = { ...REVIEW_DEFAULTS }, defaults = null, touched = false;
  for (const input of radios) {
    input.name = group + '-' + input.dataset.field;
    input.addEventListener('change', () => change({ [input.dataset.field]: input.value }));
  }
  const picks = REVIEW_ENGINES.map(engine => {
    const face = createAvatar(engine);
    fixedFaces.push(face);
    const button = h('button', { type: 'button', class: 'pick', data: { engine }, onclick: () => toggle(engine) },
      face.el, h('span', {}, ENGINES[engine]), icon('check'));
    f.engines.append(button);
    return [engine, button];
  });

  function toggle(engine) {
    const on = value.engines.includes(engine);
    if (on && value.engines.length === 1) return setMessage(f.engineError, '至少保留一个审查引擎，可先选中其他引擎');
    change({ engines: on ? value.engines.filter(item => item !== engine) : [...value.engines, engine] });
  }
  function change(patch) {
    value = { ...value, ...patch };
    touched = !defaults || !sameReview(value, defaults);
    draw();
    onChange?.();
  }
  function draw() {
    const plan = reviewPlan(value);
    setMessage(f.engineError, '');
    for (const [engine, button] of picks) setAttr(button, 'aria-pressed', value.engines.includes(engine));
    f.parallel.checked = value.parallelTracks;
    f.presets.hidden = !value.parallelTracks;
    for (const input of radios) input.checked = value[input.dataset.field] === input.value;
    f.filesField.hidden = !files || value.scope !== 'incremental';
    f.reset.hidden = !inherit || !touched;
    f.assign.hidden = plan.length < 2;
    setText(f.assignTitle, '将并行启动 ' + plan.length + ' 路审查');
    f.plan.replaceChildren(...plan.map(({ engine, track }) => h('li', { data: { engine } }, h('b', {}, ENGINES[engine]), track)));
  }
  f.parallel.addEventListener('change', () => change({ parallelTracks: f.parallel.checked }));
  f.reset.addEventListener('click', () => change(defaults));
  draw();

  const fileList = () => f.filesField.hidden ? [] : [...new Set(f.files.value.split(/[\n,，]/).map(cleanPath).filter(Boolean))];
  return {
    set(review) {
      value = { ...review, engines: [...review.engines] };
      draw();
    },
    follow(review) {
      if (defaults && sameReview(defaults, review)) return;
      defaults = review;
      if (touched) touched = !sameReview(value, review);
      else value = review;
      draw();
    },
    read: () => value,
    // 清单仅在增量审查时提交。留空时整项省略，由审查引擎自行查看 git diff。
    args() {
      const { engines, parallelTracks, trackPreset, scope } = value, changedFiles = fileList();
      return { reviewEngines: engines, parallelTracks, trackPreset, reviewScope: scope, ...(changedFiles.length && { changedFiles }) };
    },
    clearFiles: sent => { if (f.files.value === sent) f.files.value = ''; },
    filesText: () => f.files.value
  };
}

/* ───────────── 默认配置 ───────────── */

const configFields = {};
let configReview;          // 默认审查策略
let configBaseline = null;   // 表单所依据的已保存配置，本地改动与外部更新都相对它计算
let configSaving = false;    // 保存期间由保存流程更新配置，轮询结果不参与
let confirmKey = '';         // 用户已看到提示、再次点击即可执行的那组冲突与告警
// 以下两项按「分区.字段」记录 [分区, 字段]。
const absorbed = new Map();   // 已自动载入表单的外部更新，保存、重置或看过后收起面板才清空，改动字段不影响
const disputed = new Map();   // 本地与别处改成了不同的值，尚未决定采用哪一个

// 服务端对审查一律强制只读，审查引擎的权限模式不起作用，因此不在面板中编辑，也不会提交。
const accessKeyOf = role => role.config === 'claudeReview' ? null : ACCESS[role.engine].key;
const SECTIONS = { codex: '后端引擎', claudeFrontend: '前端引擎', claudeReview: '审查引擎', grok: 'Grok 协作', gemini: 'Gemini 协作',
  review: '默认审查策略', defaultCwd: '默认工作目录' };
const roleOfSection = key => Object.values(ROLES).find(role => role.config === key);
const FIELDS = { model: '模型', effort: '推理度', sandbox: '沙箱模式', permissionMode: '权限模式',
  engines: '审查引擎', parallelTracks: '多路分身', trackPreset: '分身路数', scope: '审查范围' };

// 面板可编辑的部分。
const editable = config => ({
  ...Object.fromEntries(Object.values(ROLES).map(role => {
    const { model, effort, ...rest } = config[role.config], key = accessKeyOf(role);
    return [role.config, { model, effort, ...(key && { [key]: rest[key] }) }];
  })),
  review: reviewOf(config), defaultCwd: config.defaultCwd
});
const readConfig = () => ({
  ...Object.fromEntries(CONFIG_KEYS.map(key => [key, configFields[key].read()])),
  review: configReview.read(), defaultCwd: cleanPath($('config-cwd').value)
});

// 引擎顺序决定分轨，因此数组按顺序比较。
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// 配置与增量都按字段读写，默认工作目录没有下级字段，记为空字符串。
function* leaves(config) {
  for (const key of Object.keys(SECTIONS)) {
    if (!(key in config)) continue;
    if (key === 'defaultCwd') yield [key, '', config[key]];
    else for (const [field, value] of Object.entries(config[key])) yield [key, field, value];
  }
}
const leafId = (key, field) => key + '.' + field;
const leafName = (key, field) => SECTIONS[key] + (field && ' · ' + FIELDS[field]);
const hasLeaf = (config, key, field) => key in config && (!field || field in config[key]);
const leafAt = (config, key, field) => field ? config[key][field] : config[key];
function putLeaf(config, key, field, value) {
  if (field) (config[key] ??= {})[field] = value;
  else config[key] = value;
}
const hasChanges = diff => Object.keys(diff).length > 0;
const quoted = names => names.map(name => '「' + name + '」').join('');
const sectionNames = items => [...new Set([...items].map(([key]) => SECTIONS[key]))];

// 用户尚未保存的字段，结构与配置一致，没有变化的分区不出现。
// 存在冲突的字段即使改回原值，也与当前生效的值不同，仍算未保存。
function localChanges() {
  const local = {};
  if (!configBaseline) return local;
  const form = readConfig(), saved = editable(state.config);
  for (const [key, field, base] of leaves(configBaseline)) {
    const mine = leafAt(form, key, field);
    if (!same(mine, base) || (disputed.has(leafId(key, field)) && !same(mine, leafAt(saved, key, field)))) putLeaf(local, key, field, mine);
  }
  return local;
}

function setSection(key, values) {
  if (key === 'defaultCwd') {
    $('config-cwd').value = values;
    setMessage($('config-cwd-error'), '');
  } else if (key === 'review') configReview.set({ ...configReview.read(), ...values });
  else configFields[key].set(values);
}
// 整份表单换成已保存的配置，用于首次加载、保存成功与手动重置。
function syncConfigForm() {
  configBaseline = editable(state.config);
  for (const key of Object.keys(SECTIONS)) setSection(key, configBaseline[key]);
  absorbed.clear();
  disputed.clear();
  confirmKey = '';
}
// 换模型时自动选的推理度不是用户的选择，遇到外部更新时让位。
const isReplaced = (key, field) => field === 'effort' && configFields[key].effortReplaced();
// 收到新配置或表单改动后调用。用户没有改动的字段跟随外部更新，改动过的字段保持原样，两边改成不同值的留给保存时确认。
function followConfig() {
  if (!configBaseline) return;
  const saved = editable(state.config), local = localChanges(), incoming = {};
  for (const [key, field, base] of leaves(configBaseline)) {
    const id = leafId(key, field), theirs = leafAt(saved, key, field), mine = hasLeaf(local, key, field) && !isReplaced(key, field);
    if (!same(base, theirs) && mine && !same(leafAt(local, key, field), theirs)) {
      disputed.set(id, [key, field]);
      absorbed.delete(id);
      continue;
    }
    disputed.delete(id);
    if (same(base, theirs)) continue;
    putLeaf(configBaseline, key, field, theirs);
    if (mine) continue;     // 本地已是相同的值
    putLeaf(incoming, key, field, theirs);
    absorbed.set(id, [key, field]);
  }
  for (const key of Object.keys(incoming)) setSection(key, incoming[key]);
}
// 采用服务端返回的最新配置，保存流程中的读取、保存结果与拒绝保存的错误都经过这里。
function adoptConfig({ config, configWarnings }) {
  configEpoch++;
  state.config = config;
  state.configWarnings = configWarnings ?? [];
  followConfig();
}
function configEdited() {
  followConfig();
  renderConfigStatus();
}
function configValue(key, field, value) {
  if (key === 'defaultCwd') return value || '空';
  if (field === 'engines') return value.map(engine => ENGINES[engine]).join('、');
  if (field === 'parallelTracks') return value ? '开启' : '关闭';
  if (field === 'trackPreset') return TRACK_COUNTS[value] + ' 路';
  if (field === 'scope') return SCOPES[value];
  const spec = ACCESS[roleOfSection(key).engine];
  return field === spec.key ? accessLabel(spec, value) : value;
}

// 一次待提交的内容：改动的字段、这些字段的旧值，以及推理度由面板自动替换的分区。取出后不随表单变化。
function takeDraft() {
  const patch = structuredClone(localChanges()), base = {};
  for (const [key, field] of leaves(patch)) putLeaf(base, key, field, structuredClone(leafAt(configBaseline, key, field)));
  return { patch, base, replaced: new Set(CONFIG_KEYS.filter(key => isReplaced(key, 'effort'))) };
}
// 把待提交内容与最新配置比较，得出仍需提交的字段、同一字段的冲突，以及模型与推理度不兼容的分区。
function settleDraft({ patch: draft, base, replaced }) {
  const saved = editable(state.config), patch = {}, conflicts = [], mismatches = [];
  for (const [key, field, mine] of leaves(draft)) {
    const theirs = leafAt(saved, key, field);
    if (same(mine, theirs)) continue;
    if (!same(theirs, leafAt(base, key, field))) {
      if (field === 'effort' && replaced.has(key)) continue;
      conflicts.push({ id: JSON.stringify([key, field, mine, theirs]), name: leafName(key, field), theirs: configValue(key, field, theirs) });
    }
    putLeaf(patch, key, field, mine);
  }
  for (const key of CONFIG_KEYS) {
    if (!patch[key] || !('model' in patch[key] || 'effort' in patch[key])) continue;
    const { model, effort } = { ...saved[key], ...patch[key] };
    if (!configFields[key].supports({ model, effort })) mismatches.push({ key, text: model + ' 不支持推理度 ' + effort });
  }
  return { patch, conflicts, mismatches };
}
// 各引擎的权限。修复配置文件会把容错后的权限写回，因此需要用户看到并确认。
const accessLeaves = config => [...leaves(config)].filter(([key, field]) => CONFIG_KEYS.includes(key) && field === accessKeyOf(roleOfSection(key)));
// 覆盖冲突或修复配置文件都要再次点击确认。确认只对当时看到的内容有效，冲突、告警或权限有变化即作废。
function confirmationKey(conflicts) {
  const warnings = state.configWarnings;
  return conflicts.length || warnings.length
    ? JSON.stringify([conflicts.map(item => item.id), warnings, warnings.length ? accessLeaves(editable(state.config)) : []]) : '';
}

function renderConfigStatus() {
  if (!state?.config) return;
  const { patch: local, conflicts, mismatches } = settleDraft(takeDraft()), dirty = hasChanges(local), warnings = state.configWarnings;
  const armed = !!confirmKey && !mismatches.length && confirmKey === confirmationKey(conflicts);
  if (!armed) confirmKey = '';
  const lines = [], repairs = armed && warnings.length > 0;
  for (const { key, text } of mismatches) lines.push('「' + SECTIONS[key] + '」的模型与推理度冲突，' + text + '，请选择兼容的值后再保存');
  if (dirty && !armed) lines.push('有未保存的更改' + (conflicts.length || mismatches.length || absorbed.size ? '' : '，派发仍使用已保存的配置'));
  if (conflicts.length) lines.push(conflicts.map(item => '「' + item.name + '」已在别处改为 ' + item.theirs).join('，') + (armed ? '' : '，保存前会请你确认'));
  if (absorbed.size) {
    // 载入之后又被用户改动的字段会按用户的值保存，不能说成保留。
    const mine = [...absorbed.values()].filter(([key, field]) => hasLeaf(local, key, field)), kept = absorbed.size > mine.length;
    lines.push('配置已在别处更新（' + sectionNames(absorbed.values()).join('、') + '）'
      + (mine.length ? '，其中' + quoted(mine.map(([key, field]) => leafName(key, field))) + '将改为你的值' + (kept ? '，其余保存时会保留' : '')
        : mismatches.length ? '' : dirty || armed ? '，保存时会保留' : '，已自动载入'));
  }
  if (repairs) {
    lines.push('配置文件有 ' + warnings.length + ' 处问题：' + warnings.slice(0, 3).join('；') + (warnings.length > 3 ? '；其余见页面上方的告警' : ''));
    lines.push('修复后的权限为 ' + accessLeaves(editable(state.config)).map(([key, field, value]) =>
      SECTIONS[key] + ' ' + configValue(key, field, hasLeaf(local, key, field) ? local[key][field] : value)).join('、'));
  } else if (warnings.length) lines.push('点「保存默认配置」核对并修复配置文件');
  if (armed) {
    lines.push('再次点击将' + [conflicts.length && '以你的值覆盖', repairs && '写回并修复配置文件'].filter(Boolean).join('，并')
      + (conflicts.length ? '，点「重置」则采用别处的值' : ''));
  }
  setText($('config-status'), lines.join('。'));
  $('config-status').toggleAttribute('data-armed', armed);
  setText($('config-save'), !armed ? '保存默认配置' : repairs ? conflicts.length ? '覆盖并修复' : '确认修复' : '覆盖并保存');
  $('config-save').toggleAttribute('data-armed', armed);
  for (const key of CONFIG_KEYS) configFields[key].markEffort(mismatches.find(item => item.key === key)?.text);
  $('config-dot').hidden = !dirty;
  setAttr($('config-toggle'), 'title', dirty ? '模型与推理度配置（有未保存的更改）' : '模型与推理度配置');
  renderCardSummaries(local);
}

/* 配置卡：收起时标题右侧显示当前生效的配置；有未保存的更改时改为显示新值并加标记。 */
const RISK_TAGS = { 'danger-full-access': '完全访问', bypassPermissions: '跳过确认' };
const configCards = () => [...document.querySelectorAll('.engine-card')];
// 摘要相同但细节不同时（例如只换了引擎或顺序）使用完整说明，避免新旧两边看起来一样。
const reviewDetail = ({ engines, parallelTracks, trackPreset, scope }) => [engines.map(engine => ENGINES[engine]).join('、'),
  parallelTracks ? TRACK_COUNTS[trackPreset] + ' 路分身' : '未分身（预设 ' + TRACK_COUNTS[trackPreset] + ' 路）', SCOPES[scope]].join(' · ');
function cardSummary(key, saved, next) {
  if (key === 'review') {
    const brief = reviewBrief(next.review);
    return { parts: [!same(next.review, saved.review) && brief === reviewBrief(saved.review) ? reviewDetail(next.review) : brief],
      before: reviewDetail(saved.review), after: reviewDetail(next.review) };
  }
  const role = roleOfSection(key), field = accessKeyOf(role), spec = ACCESS[role.engine], now = saved[key], then = next[key];
  const full = value => [value.model || '未填写模型', value.effort, field && accessLabel(spec, value[field])].filter(Boolean).join(' · ');
  const summary = { parts: [then.model || '未填写模型', then.effort], before: full(now), after: full(then) };
  if (!field) return summary;
  if (RISK_TAGS[then[field]]) return { ...summary, risk: RISK_TAGS[then[field]], riskNote: spec.notes[then[field]] };
  if (then[field] === now[field]) return summary;
  summary.parts.push(accessLabel(spec, then[field]));
  // 改为较安全的权限但尚未保存时，生效的仍是高危权限，标记不能提前消失。
  if (RISK_TAGS[now[field]]) Object.assign(summary, { risk: '当前仍' + RISK_TAGS[now[field]], riskNote: spec.notes[now[field]] + '。保存后才会改为新的权限' });
  return summary;
}
function renderCardSummaries(local) {
  // 显示保存之后的结果：已保存的配置叠加本地改动。
  const saved = editable(state.config), next = { ...saved };
  for (const key of Object.keys(local)) next[key] = key === 'defaultCwd' ? local[key] : { ...saved[key], ...local[key] };
  for (const card of configCards()) {
    const key = card.dataset.card, now = card.querySelector('.card-now'), dirty = key in local;
    const { parts, before, after, risk, riskNote } = cardSummary(key, saved, next);
    const signature = JSON.stringify([dirty, parts, before, after, risk]);
    if (now._signature === signature) continue;
    now._signature = signature;
    now.toggleAttribute('data-dirty', dirty);
    setAttr(now, 'title', dirty && after !== before ? after + '（未保存，当前生效：' + before + '）' : before);
    now.replaceChildren(h('span', { class: 'now-main' }, dirty ? h('em', { role: 'img', 'aria-label': '未保存' }) : null, h('b', {}, parts[0]),
      ...parts.slice(1).flatMap(text => [h('i', {}, ' · '), h('span', {}, text)])),
    ...risk ? [h('span', { class: 'card-risk', title: riskNote }, icon('alert'), risk)] : []);
  }
}
function renderFoldAll() {
  setText($('config-fold-all'), configCards().some(card => card.open) ? '全部收起' : '全部展开');
}
function setupConfigCards() {
  for (const card of configCards()) {
    const name = 'card-' + card.dataset.card;
    card.open = savedFold(name);
    // toggle 事件异步触发，页面初次解析时也会来一次，因此只在状态有变化时写入。
    card.addEventListener('toggle', () => {
      if (card.open !== savedFold(name)) saveFold(name, card.open);
      renderFoldAll();
    });
  }
  $('config-fold-all').addEventListener('click', () => {
    const open = !configCards().some(card => card.open);
    for (const card of configCards()) card.open = open;
    renderFoldAll();
  });
  renderFoldAll();
}

// 服务端对损坏或无效的配置项容错，但不会自行写回，需要用户核对后确认修复。
function renderConfigWarnings() {
  const el = $('config-warning'), warnings = state.configWarnings, signature = warnings.join('\n');
  el.hidden = !warnings.length;
  if (el._signature === signature) return;
  el._signature = signature;
  setText($('config-warning-title'), '配置文件有 ' + warnings.length + ' 处问题，当前使用容错后的配置');
  $('config-warning-list').replaceChildren(...warnings.map(text => h('li', {}, text)));
}

// 只提交改动过的字段，并附上用户看到的旧值，由服务端在写入时比较。旧值已变则整批拒绝，不会覆盖别处的更新。
// 修复时一并提交用户确认过的权限，确认之后别处再改动权限，同样会被拒绝。
function configRequest(patch, repair) {
  const saved = editable(state.config), request = structuredClone(patch), expected = {};
  if (repair) for (const [key, field, value] of accessLeaves(saved)) if (!hasLeaf(request, key, field)) putLeaf(request, key, field, value);
  for (const [key, field] of leaves(request)) putLeaf(expected, key, field, leafAt(saved, key, field));
  return { ...request, expected, ...(repair && { repair: true }) };
}
// 返回结果说明。需要用户先处理冲突、告警或不兼容的推理度时不写入，返回空字符串。
async function submitDraft(draft, confirmed) {
  function hold({ conflicts, mismatches }) {
    confirmKey = mismatches.length ? '' : confirmationKey(conflicts);
    for (const { key } of mismatches) configFields[key].revealEffort();
    return '';
  }
  try {
    // 先取最新配置再比较，轮询间隔内的外部更新与新告警也能识别。
    adoptConfig(await callTool('app_get_state', { limit: 0 }));
    const settled = settleDraft(draft), { patch } = settled, key = confirmationKey(settled.conflicts);
    if (settled.mismatches.length || (key && key !== confirmed)) return hold(settled);
    const repair = state.configWarnings.length > 0;
    if (!repair && !hasChanges(patch)) return '没有需要保存的更改';
    const { config } = await callTool('app_update_config', configRequest(patch, repair));
    // 已提交的字段以保存结果为新基线；点击保存之后又改动的内容继续保留为未保存。
    const saved = editable(config);
    for (const [key, field] of leaves(patch)) {
      putLeaf(configBaseline, key, field, leafAt(saved, key, field));
      disputed.delete(leafId(key, field));
      absorbed.delete(leafId(key, field));
    }
    adoptConfig({ config });
    confirmKey = '';
    const kept = sectionNames(absorbed.values());
    absorbed.clear();
    if (!hasChanges(localChanges())) syncConfigForm();
    return (hasChanges(patch) ? '默认配置已保存' + (repair ? '，配置文件已修复' : '') : '配置文件已修复')
      + (kept.length ? '，' + quoted(kept) + '在别处的更新已保留' : '');
  } catch (error) {
    // 读取之后配置又有变化，服务端拒绝写入并返回最新配置，按同样的规则请用户确认。
    if (!error.config) throw error;
    adoptConfig(error);
    return hold(settleDraft(draft));
  }
}
async function saveConfig(event) {
  if (!state?.config) return toast('还没有读取到配置，请稍后再试', 'error');
  const invalidCwd = pathError(cleanPath($('config-cwd').value));
  if (invalidCwd) return fail($('config-cwd-error'), $('config-cwd'), invalidCwd);
  if (!Object.values(configFields).every(fields => fields.validate())) return;
  if (confirmKey && event.detail > 1) return;     // 双击的第二下不算确认
  // 从这里起只处理点击时的内容。等待响应期间的新改动留在表单中，由下一次保存提交。
  const draft = takeDraft(), confirmed = confirmKey, [mismatch] = settleDraft(draft).mismatches;
  if (mismatch) return configFields[mismatch.key].revealEffort(true);
  await withBusy($('config-save'), async () => {
    let message;
    configSaving = $('config-reset').disabled = true;
    try { message = await submitDraft(draft, confirmed); }
    catch (error) {
      void refresh();     // 写入结果不明或参数已过期，重新读取以显示实际生效的配置
      throw error;
    } finally {
      configSaving = $('config-reset').disabled = false;
      render();
    }
    if (message) return toast(message);
    // 没有写入的原因显示在按钮旁，不弹通知，以免挡住按钮。等待期间表单又有改动、原因已不成立时才另行说明。
    if (!confirmKey && !settleDraft(takeDraft()).mismatches.length) toast('配置刚在别处更新，本次没有写入，请核对后再次保存', 'error');
  });
}

function toggleConfig(open = $('config').hidden) {
  $('config').hidden = !open;
  for (const id of ['config-toggle', 'config-close']) setAttr($(id), 'aria-expanded', open);
  if (open) return $('config').scrollIntoView({ block: 'nearest' });
  if (!hasChanges(localChanges())) absorbed.clear();
  renderConfigStatus();
}

function setupConfig() {
  for (const [role, spec] of Object.entries(ROLES)) {
    configFields[spec.config] = createEngineFields(document.querySelector('[data-config="' + spec.config + '"]'),
      { role, access: !!accessKeyOf(spec), onChange: configEdited });
  }
  configReview = createReviewOptions($('config-review'), { onChange: configEdited });
  setupConfigCards();
  $('config-toggle').addEventListener('click', () => toggleConfig());
  $('config-close').addEventListener('click', () => {
    toggleConfig(false);
    $('config-toggle').focus({ preventScroll: true });     // 按钮随面板隐藏，焦点交还给顶栏的开关
  });
  $('config-save').addEventListener('click', saveConfig);
  // 按住回车会连续触发点击，不能当成再次确认。
  $('config-save').addEventListener('keydown', event => { if (event.repeat) event.preventDefault(); });
  $('config-warning-open').addEventListener('click', () => {
    toggleConfig(true);
    $('config').focus({ preventScroll: true });
  });
  $('config-reset').addEventListener('click', () => {
    if (!state?.config) return;
    syncConfigForm();
    renderConfigStatus();
  });
  $('config-cwd').addEventListener('input', () => {
    setMessage($('config-cwd-error'), '');
    configEdited();
  });
}

/* ───────────── 派发表单 ───────────── */

const taskForms = {};
let pipelineForm;

function onSubmitKey(root, submit) {
  root.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
    event.preventDefault();
    submit();
  });
}
function fail(errorEl, input, message) {
  setMessage(errorEl, message);
  input.focus();
}
// 返回要提交的目录，空字符串表示使用已保存的默认目录；校验未通过时提示并返回 null。
function readCwd(f) {
  const cwd = cleanPath(f.cwd.value);
  const message = !cwd && state?.config && !state.config.defaultCwd
    ? '请填写项目目录的绝对路径，例如 ' + examplePath() + '；也可先在「配置」中保存默认工作目录' : pathError(cwd);
  if (!message) return cwd;
  fail(f.cwdError, f.cwd, message);
  return null;
}
function renderCwd(f) {
  if (!state?.config) return;
  setText(f.cwdHint, state.config.defaultCwd ? '可选' : '必填');
  setAttr(f.cwd, 'placeholder', state.config.defaultCwd || '例如 ' + examplePath());
}
function dispatched(message, id) {
  toast(message, 'ok', { label: '查看日志', run: () => { focusRun(id); jump('stream'); } });
  void refresh();
}
function engineWarning(el, engines) {
  const missing = engines.filter(engine => state?.catalog?.[engine]?.available === false).map(engine => ENGINES[engine]);
  setMessage(el, missing.length ? '未检测到 ' + missing.join('、') + ' CLI，派发会失败。请安装或检查 PATH。' : '');
}

function createTaskForm(role) {
  const pane = $('pane-' + role), spec = ROLES[role], reviewing = role === 'review';
  pane.append($('tpl-task').content.cloneNode(true));
  const f = refs(pane);
  // 审查选项与覆盖控件嵌套在同一面板内，先取引用再挂载，避免字段重名。
  const review = reviewing ? createReviewOptions(f.review, { inherit: true, files: true, onChange: update }) : null;
  if (!reviewing) f.review.remove();
  // 审查可由任意引擎执行，每个引擎各备一组覆盖控件，只显示当前生效的那一组。
  const overrides = new Map((reviewing ? REVIEW_ENGINES : [spec.engine]).map(engine => {
    const box = h('div', { class: 'engine-fields', data: { engine } });
    f.override.append(box);
    return [engine, { box, fields: createEngineFields(box, { role, engine, section: reviewing ? reviewSection(engine) : spec.config,
      inherit: true, access: !reviewing, onChange: updateSummary }) }];
  }));
  f.prompt.placeholder = PROMPT_HINTS[role];
  f.title.placeholder = spec.title;
  setText(f.submitText, '派发给 ' + ENGINES[spec.engine]);

  // 服务端只接受一组单次覆盖：单引擎审查时作用于该引擎，多引擎时只作用于 Claude。
  function target() {
    if (!reviewing) return spec.engine;
    const { engines } = review.read();
    return engines.length === 1 ? engines[0] : engines.includes('claude') ? 'claude' : null;
  }
  function updateSummary() {
    const engine = target(), fields = overrides.get(engine)?.fields;
    f.overrideBox.hidden = !fields;
    if (!fields) return;
    for (const [key, { box }] of overrides) box.hidden = key !== engine;
    setText(f.overrideTitle, reviewing ? '单次覆盖 ' + ENGINES[engine] : '单次覆盖模型与推理度');
    setText(f.overrideSummary, fields.describe());
    setAttr(f.overrideSummary, 'data-active', fields.overridden() ? 'true' : null);
  }
  function update() {
    if (reviewing && state?.config) review.follow(reviewOf(state.config));
    for (const { fields } of overrides.values()) fields.update();
    updateSummary();
    if (reviewing) setText(f.submitText, '启动 ' + reviewName(review.read()));
    engineWarning(f.warning, reviewing ? review.read().engines : [spec.engine]);
    renderCwd(f);
  }
  async function submit() {
    const prompt = f.prompt.value, title = f.title.value.trim();
    if (!prompt.trim()) return fail(f.promptError, f.prompt, '请输入指令');
    const cwd = readCwd(f), fields = overrides.get(target())?.fields;
    if (cwd === null || (fields && !fields.validate())) return;
    const args = { role, prompt, ...fields?.read(), ...review?.args() };
    const message = reviewing ? reviewName(review.read()) + '已启动' : spec.task + '已派发给 ' + ENGINES[spec.engine];
    const fileText = review?.filesText();
    if (title) args.title = title;
    if (cwd) args.cwd = cwd;
    await withBusy(f.submit, async () => {
      // 多路审查返回分组的 pipelineId，单路任务返回 runId。
      const { runId, pipelineId } = await callTool('app_dispatch_task', args);
      if (f.prompt.value === prompt) f.prompt.value = '';
      if (f.title.value.trim() === title) f.title.value = '';
      if (args.changedFiles) review.clearFiles(fileText);     // 全量审查不提交清单，保留已填写的内容
      dispatched(message, runId ?? pipelineId);
    });
  }
  f.prompt.addEventListener('input', () => setMessage(f.promptError, ''));
  f.cwd.addEventListener('input', () => setMessage(f.cwdError, ''));
  f.submit.addEventListener('click', submit);
  onSubmitKey(pane, submit);

  return { update };
}

function createPipelineForm() {
  const pane = $('pane-pipeline'), f = refs(pane);
  const devRoles = STAGES.filter(role => role !== 'review');
  const review = createReviewOptions(f.review, { inherit: true, files: true, onChange: updateScope });
  const overrides = {};
  for (const [role, { config }] of Object.entries(ROLES)) {
    overrides[role] = createEngineFields(pane.querySelector('[data-override="' + config + '"]'),
      { role, inherit: true, access: false, onChange: updateSummary });
  }
  let cwdTouched = false;

  const planned = () => devRoles.filter(role => f[role + 'Prompt'].value.trim());
  const reviewers = () => f.autoReview.checked ? review.read().engines : [];
  // 本次实际参与的配置分区：填写了指令的开发阶段，以及开启自动审查时选中的审查引擎。
  // 审查引擎沿用各自的配置，因此只参与审查的引擎也接受单次覆盖。
  const activeSections = () => new Set([...planned().map(role => ROLES[role].config), ...reviewers().map(reviewSection)]);

  // 没有参与的分区不会提交覆盖值，单独标明，不算作已覆盖。
  function updateSummary() {
    const sections = activeSections(), stages = planned(), used = [], idle = [];
    for (const [role, { label, engine, config }] of Object.entries(ROLES)) {
      if (!overrides[role].overridden()) continue;
      if (sections.has(config)) used.push(stages.includes(role) ? label : ENGINES[engine] + ' 审查');
      else idle.push(label);
    }
    setText(f.overrideSummary, [used.length && '已覆盖 ' + used.join('、'), idle.length && idle.join('、') + ' 本次不生效']
      .filter(Boolean).join('；') || '跟随配置');
    setAttr(f.overrideSummary, 'data-active', used.length ? 'true' : null);
  }
  // 收起后仍会提交已填写的内容，因此在标题行标明。
  function updateExtras() {
    for (const role of EXTRA_STAGES) {
      const length = f[role + 'Prompt'].value.trim().length;
      setText(f[role + 'Filled'], length ? '已填写 ' + number(length) + ' 字' : '未安排');
      f[role + 'Stage'].toggleAttribute('data-empty', !length);
    }
  }
  // 填写指令、切换自动审查或审查引擎都会改变参与范围，CLI 提示与覆盖摘要一起更新。
  function updateScope() {
    engineWarning(f.warning, [...new Set([...planned().map(role => ROLES[role].engine), ...reviewers()])]);
    updateSummary();
  }
  function updateReview() {
    f.reviewStage.toggleAttribute('data-empty', !f.autoReview.checked);
    f.reviewBody.hidden = !f.autoReview.checked;
    updateScope();
  }
  async function submit() {
    const title = f.title.value.trim();
    const prompts = Object.fromEntries(STAGES.map(role => [role,
      role === 'review' && !f.autoReview.checked ? '' : f[role + 'Prompt'].value]));
    if (!planned().length) {
      return fail(f.promptError, f.backendPrompt, '请至少填写一项开发指令：后端、前端、Grok 协作或 Gemini 协作');
    }
    const cwd = readCwd(f);
    if (cwd === null) return;

    const args = { parallelDev: f.parallelDev.checked, autoReview: f.autoReview.checked, ...(f.autoReview.checked && review.args()) };
    if (cwd) args.cwd = cwd;
    if (title) args.title = title;
    const sections = activeSections(), fileText = review.filesText();
    for (const [role, { config }] of Object.entries(ROLES)) {
      if (prompts[role].trim()) args[role + 'Prompt'] = prompts[role];
      if (!sections.has(config)) continue;
      if (!overrides[role].validate()) return;
      const { model, effort } = overrides[role].read();
      if (model) args[config + 'Model'] = model;
      if (effort) args[config + 'Effort'] = effort;
    }
    await withBusy(f.submit, async () => {
      const { pipelineId } = await callTool('app_dispatch_pipeline', args);
      for (const role of Object.keys(ROLES)) {
        const field = f[role + 'Prompt'];
        if (prompts[role] && field.value === prompts[role]) field.value = '';
      }
      if (args.changedFiles) review.clearFiles(fileText);
      updateExtras();
      updateScope();
      if (f.title.value.trim() === title) f.title.value = '';
      dispatched('流水线已启动', pipelineId);
    });
  }
  for (const role of devRoles) {
    f[role + 'Prompt'].addEventListener('input', () => {
      setMessage(f.promptError, '');
      updateExtras();
      updateScope();
    });
  }
  for (const role of EXTRA_STAGES) {
    f[role + 'Details'].addEventListener('toggle', () => {
      if (f[role + 'Details'].open) f[role + 'Prompt'].focus({ preventScroll: true });
    });
  }
  f.cwd.addEventListener('input', () => {
    cwdTouched = true;
    setMessage(f.cwdError, '');
  });
  f.autoReview.addEventListener('change', updateReview);
  f.submit.addEventListener('click', submit);
  onSubmitKey(pane, submit);
  updateReview();

  return {
    update() {
      if (state?.config) review.follow(reviewOf(state.config));
      for (const fields of Object.values(overrides)) fields.update();
      updateExtras();
      updateScope();
      renderCwd(f);
      // 用户改过后不再跟随默认目录。
      if (!cwdTouched && state?.config && f.cwd.value !== state.config.defaultCwd) f.cwd.value = state.config.defaultCwd;
    }
  };
}

// 选中状态与方向键由派发区和统计图表共用，show(tab, active) 负责切换各自的内容。
function setupTabs(list, show) {
  const tabs = [...list.querySelectorAll('[role="tab"]')];
  function select(tab, focus) {
    for (const item of tabs) {
      const active = item === tab;
      item.setAttribute('aria-selected', String(active));
      item.tabIndex = active ? 0 : -1;
      show(item, active);
    }
    if (focus) tab.focus();
  }
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', event => {
      const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(tabs[(next + tabs.length) % tabs.length], true);
    });
  }
}

/* ───────────── 顶部状态 ───────────── */

function renderHeader() {
  for (const engine of Object.keys(ENGINES)) {
    const info = state.catalog?.[engine];
    if (!info) continue;
    const el = $('engine-' + engine), f = refs(el);
    el.dataset.state = info.available ? 'online' : 'offline';
    setText(f.status, info.available ? '在线' : '离线');
    setText(f.version, info.available ? versionNumber(info.version) : '未检测到');
    setText(f.tipState, ENGINES[engine] + ' CLI ' + (info.available ? '在线' : '不可用'));
    setText(f.tipVersion, (info.version ? '版本 ' + info.version + '，' : '') + '累计任务 ' + number(state.stats[engine + 'Runs']));
    setText(f.tipBinary, info.binary);
  }
  const active = state.stats.activeRunCount;
  const counts = Object.keys(ENGINES).map(engine => [engine, state.stats[engine + 'Runs'] ?? 0]);
  const total = state.stats.totalRuns ?? counts.reduce((sum, [, count]) => sum + count, 0);
  const tally = '累计 ' + number(total) + ' 个任务（' + counts.map(([engine, count]) => ENGINES[engine] + ' ' + number(count)).join('，') + '），跳到活跃任务';
  setText($('metric-runs').querySelector('b'), number(total));
  setAttr($('metric-runs'), 'aria-label', tally);
  setAttr($('metric-runs'), 'title', tally);
  setText($('metric-active').querySelector('b'), number(active));
  $('metric-active').dataset.active = String(active > 0);
  setAttr($('metric-active'), 'aria-label', '运行 ' + number(active) + ' 个任务，跳到活跃任务');
  setText($('metric-events').querySelector('b'), number(state.stats.totalEvents));
  setAttr($('metric-events'), 'aria-label', '事件 ' + number(state.stats.totalEvents) + ' 条，跳到事件流');
}

// 配置速览：同一引擎的多个角色配置相同时合并为一行，不同时逐行列出。
function renderBrief() {
  if (!state?.config) return;
  for (const row of document.querySelectorAll('.brief-row')) {
    const groups = new Map();
    for (const role of Object.values(ROLES)) {
      if (role.engine !== row.dataset.engine) continue;
      const { model, effort } = state.config[role.config], key = model + '\n' + effort;
      groups.set(key, [...groups.get(key) ?? [], roleShort(role)]);
    }
    const lines = refs(row).lines, signature = JSON.stringify([...groups]);
    if (lines._signature === signature) continue;
    lines._signature = signature;
    lines.replaceChildren(...[...groups].map(([key, names]) => {
      const [model, effort] = key.split('\n');
      return h('span', { class: 'brief-line', title: model + ' · ' + effort }, h('code', {}, model),
        h('small', {}, h('b', {}, effort), names.join(' / ')));
    }));
  }
}
function setupBrief() {
  setText($('brief-summary'), Object.keys(ENGINES).length + ' 引擎 · 点击展开');
  setupFold('brief', { button: $('brief-toggle'), body: $('brief-body'), summary: $('brief-summary'), area: $('brief-head') });
  for (const row of document.querySelectorAll('.brief-row')) {
    row.addEventListener('click', () => {
      toggleConfig(true);
      const card = document.querySelector('.engine-card[data-role="' + row.dataset.open + '"]'), select = card.querySelector('select');
      card.open = true;
      card.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      (select.disabled ? card.querySelector('summary') : select).focus({ preventScroll: true });
      card.setAttribute('data-target', '');
      clearTimeout(card._timer);
      card._timer = setTimeout(() => card.removeAttribute('data-target'), 2400);
    });
  }
}

function renderNotice() {
  let text = '', tone = 'warn', retry = false;
  if (!hosted) text = '未检测到 MCP 宿主。请在 Antigravity 中打开「AI 娘派遣所」，此页面单独打开时无法读取状态或派发任务。';
  else if (loadError) {
    text = (connected ? '状态更新失败：' : '无法连接 MCP 宿主：') + loadError
      + (state?.updatedAt ? '（显示的是 ' + clock(state.updatedAt) + ' 的数据）' : '');
    tone = 'error';
    retry = true;
  }
  $('notice').hidden = !text;
  $('notice').dataset.tone = tone;
  setText($('notice-text'), text);
  $('notice-retry').hidden = !retry;
}

/* ───────────── 四端额度监控 ───────────── */

const WINDOWS = {
  fiveHour: { name: '5h 额度', short: '5h', label: '5 小时额度' },
  weekly: { name: '周额度', short: '周', label: '周额度' }
};
const SOURCES = {
  live: ['实时', '刚从 CLI 实时读取'],
  session: ['会话', '实时读取不可用，取自最近一次 Codex 会话记录'],
  event: ['事件', '取自最近一次 Claude 任务或探测返回的额度事件'],
  cache: ['缓存', '上次成功读取后保存的额度，可能已变化'],
  none: ['未采集', '还没有读取到额度']
};
const LIMITED = new Set(['limited', 'exceeded', 'rejected']);
const LEVEL_TAGS = { warn: '预警', bad: '高危' };
const levelOf = percent => percent >= 90 ? 'bad' : percent >= 70 ? 'warn' : 'ok';
const quotaCards = {};
const countdowns = new Set();     // 每项对应一个倒计时文本节点，由 tick 每秒更新
const secondsLeft = epoch => epoch - Math.floor(Date.now() / 1000);

function resetClock(epoch) {
  const date = new Date(epoch * 1000), day = new Date();
  const time = pad(date.getHours()) + ':' + pad(date.getMinutes());
  if (date.toDateString() === day.toDateString()) return time;
  day.setDate(day.getDate() + 1);
  if (date.toDateString() === day.toDateString()) return '明天 ' + time;
  return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + time;
}
// 返回 [主体, 秒]。一天以上精确到小时；窄卡片会隐藏秒，因此单独返回。补零保证每秒跳动时宽度不变。
function remaining(seconds) {
  const days = Math.floor(seconds / 86400), hours = Math.floor(seconds % 86400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60), rest = pad(seconds % 60) + '秒';
  if (days) return [days + '天 ' + pad(hours) + '小时', ''];
  if (hours) return [hours + '小时 ' + pad(minutes) + '分', ' ' + rest];
  return [minutes ? minutes + '分 ' + rest : seconds % 60 + '秒', ''];
}

// 进度条：立绘主题在末端显示四角星，Q 版主题显示各引擎的吉祥物滑块。
function createMeter(el, engine) {
  const knob = h('span', { class: 'knob' }, sprite('knob-' + engine));
  el.classList.add('meter');
  el.append(h('i'), knob);
  return percent => el.style.setProperty('--v', Math.min(100, Math.max(0, percent)) / 100);
}

function createWindow(host, engine, key) {
  const spec = WINDOWS[key];
  host.append($('tpl-window').content.cloneNode(true));
  const f = refs(host), setMeter = createMeter(f.meter, engine);
  const main = document.createTextNode(''), rest = document.createTextNode(''), lead = document.createTextNode('');
  const write = (node, value) => { if (node.data !== value) node.data = value; };
  f.left.append(lead, h('b', {}, main), h('b', { class: 'sec' }, rest));
  setText(f.name, spec.name);
  setAttr(f.name, 'title', spec.label);
  setAttr(f.meter, 'aria-label', ENGINES[engine] + ' ' + spec.label);
  let epoch = null;

  // 只改写文本节点与到期标记，不请求服务端，也不影响卡片尺寸。
  function countdown() {
    if (epoch === null) return;
    const left = secondsLeft(epoch), expired = left <= 0;
    host.toggleAttribute('data-expired', expired);
    if (expired) f.tag.hidden = true;
    const [text, seconds] = expired ? ['窗口已重置', ''] : remaining(left);
    write(lead, expired ? '' : '还有 ');
    write(main, text);
    write(rest, seconds);
    // 「刷新额度」不会读取 Claude，到期后要指向能更新它的按钮。
    setText(f.at, expired ? engine === 'claude' ? '点探测同步' : '点刷新同步' : resetClock(epoch) + ' 重置');
  }
  countdowns.add(countdown);

  return (data, empty) => {
    const percent = data?.usedPercent, known = Number.isFinite(percent), level = known ? levelOf(percent) : '';
    host.toggleAttribute('data-empty', !known);
    host.removeAttribute('data-expired');
    host.dataset.level = level;
    setText(f.percent, known ? percent : '');
    setMeter(known ? percent : 0);
    const tag = LIMITED.has(data?.status) ? '已限流' : LEVEL_TAGS[level] ?? '';
    setText(f.hint, known ? '已用' : empty.hint);
    setText(f.tag, tag);
    f.tag.hidden = !tag;
    const signature = known ? '' : empty.lines.join('\n');
    if (f.void._signature !== signature) {
      f.void._signature = signature;
      f.void.replaceChildren(...(known ? [] : empty.lines.map(line => h('span', {}, line))));
    }
    setAttr(f.void, 'title', known ? null : empty.title || null);
    setAttr(f.meter, 'aria-valuenow', known ? percent : null);
    setAttr(f.meter, 'aria-valuetext', known ? '已用 ' + percent + '%' + (tag && '，' + tag) : empty.lines.join('，'));
    epoch = known && Number.isFinite(data.resetsAtEpoch) ? data.resetsAtEpoch : null;
    if (epoch !== null) return countdown();
    write(lead, known ? '重置时间未知' : '');
    write(main, '');
    write(rest, '');
    setText(f.at, '');
  };
}

// CLI 的字段结构可能变化，只展示能识别的内容。
function payAsYouGoText(value) {
  if (value === null || value === undefined || value === false) return '';
  if (typeof value !== 'object') return '按量付费' + (value === true ? '已开启' : '：' + value);
  const mode = { unlimited: '不设上限', limited: '有上限', disabled: '未开启', off: '未开启' }[value.mode] ?? value.mode;
  const used = Number.isFinite(value.usedCents) ? '已用 $' + (value.usedCents / 100).toFixed(2) : '';
  const limit = Number.isFinite(value.limitCents) ? '上限 $' + (value.limitCents / 100).toFixed(2) : '';
  const parts = [mode, limit, used].filter(Boolean);
  return parts.length ? '按量付费 ' + parts.join('，') : '';
}
// agy 未登录时服务端不报错，只在 note 中给出登录提示；此前读到的额度仍会保留。
const signedOut = quota => !!quota && !quota.error && /登录/.test(quota.note ?? '');
// 服务端在读取状态时会顺带读取 Codex、Grok 与 Gemini，既无数据也无说明表示仍在进行。
const quotaReading = (engine, quota) => !quota.offline
  && (quota.pending || (engine !== 'claude' && !quota.available && !quota.error && !signedOut(quota)));

// 说明本次读取的问题，正常时返回空字符串。Codex 退回会话记录时即使没有 error，也不算实时刷新成功。
// 有 error 但来源是 live 或 event 时，数据可能是新的（如仅缓存写入失败），不能说成沿用历史数据。
function quotaProblem(quota) {
  if (!quota.error && quota.source !== 'session') return '';
  const text = quota.source === 'session' ? '实时刷新失败，已改用最近会话数据'
    : !quota.available ? '额度读取失败'
    : quota.source === 'cache' ? '实时刷新失败，已保留历史数据' : '额度刷新异常';
  return text + (quota.error ? '：' + quota.error : '');
}

function createQuotaCard(engine) {
  const el = h('li', { class: 'quota-card', data: { engine } });
  el.append($('tpl-quota').content.cloneNode(true));
  const f = refs(el);
  const windows = Object.keys(WINDOWS).map(key => [key, createWindow(el.querySelector('[data-window="' + key + '"]'), engine, key)]);
  f.scene.replaceWith(sprite('scene-' + engine));
  f.motif.setAttribute('fill', 'url(#motif-' + engine + ')');
  createPortrait(engine, f, el);
  setText(f.name, ENGINES[engine]);
  setAttr(f.name, 'title', CAST[engine].name);
  setText(f.duty, CAST[engine].duty);
  $('quota-body').append(el);

  return quota => {
    const reading = quotaReading(engine, quota), [source, hint] = SOURCES[quota.source] ?? [quota.source, ''];
    const plan = quota.plan ? quota.plan[0].toUpperCase() + quota.plan.slice(1) : '';
    setMessage(f.plan, plan);
    setAttr(f.plan, 'title', plan || null);
    f.source.dataset.source = quota.source;
    setText(f.source, reading ? '读取中' : source + (quota.updatedAt ? ' ' + clock(quota.updatedAt).slice(0, -3) : ''));
    setAttr(f.source, 'title', hint + (quota.updatedAt ? '，更新于 ' + new Date(quota.updatedAt).toLocaleString('zh-CN') : ''));

    // 缺少 5h 窗口的原因直接写在虚线框里，不在说明行重复。
    const login = signedOut(quota);
    const noWindow = quota.available && !quota.fiveHour && (quota.note || engine !== 'claude');
    const missing = { hint: '', lines: [reading ? '正在读取' : quota.available ? '本次未返回' : login ? '登录后显示' : '暂无数据'] };
    const byWeek = engine === 'grok' || /按周/.test(quota.note ?? '');
    const never = { hint: '不适用', lines: [byWeek ? '按周计费' : '当前方案', '无 5h 窗'], title: login ? '' : quota.note };
    for (const [key, update] of windows) update(quota[key], key === 'fiveHour' && noWindow ? never : missing);

    const notes = [];
    if (quota.offline) notes.push('在宿主中打开后显示额度');
    else if (quota.error) notes.push(quotaProblem(quota));
    else if (!quota.available && !reading && engine === 'claude') notes.push('尚未采集。点「探测 Claude 额度」读取，运行一次 Claude 任务后也会自动更新。');
    else if (quota.note && (login || !noWindow) && !reading) notes.push(quota.note);
    const payAsYouGo = payAsYouGoText(quota.extra?.payAsYouGo);
    if (payAsYouGo && !quota.error) notes.push(payAsYouGo);
    setMessage(f.note, notes.join(' · '));
    setAttr(f.note, 'title', quota.error ? f.note.textContent : null);
    f.note.toggleAttribute('data-error', !!quota.error);
    f.note.toggleAttribute('data-login', login);
  };
}

// 取未到期窗口的最高用量；已到期的百分比属于上一周期，不参与用量与预警。
const measured = quota => Object.keys(WINDOWS).map(key => quota?.[key]).filter(item => Number.isFinite(item?.usedPercent));
function peakUsage(quota) {
  const current = measured(quota).filter(item => !Number.isFinite(item.resetsAtEpoch) || secondsLeft(item.resetsAtEpoch) > 0);
  return current.length ? Math.max(...current.map(item => item.usedPercent)) : null;
}
function quotaSummary(quota) {
  const used = peakUsage(quota);
  return used === null ? [measured(quota).length ? '已重置' : '—', ''] : [used + '%', levelOf(used)];
}
function renderQuota() {
  $('quota').hidden = !state.quota;
  if (!state.quota) return;
  for (const engine of Object.keys(ENGINES)) if (state.quota[engine]) quotaCards[engine](state.quota[engine]);
  renderQuotaSummary();
  renderUsageQuota();
}
// tick 也会调用，窗口到期时无需等待下一次轮询。
function renderQuotaSummary() {
  if (!state?.quota) return;
  const summary = Object.keys(ENGINES).filter(engine => state.quota[engine])
    .map(engine => [engine, ...quotaSummary(state.quota[engine])]);
  const signature = JSON.stringify(summary);
  if ($('quota-summary')._signature === signature) return;
  $('quota-summary')._signature = signature;
  $('quota-summary').replaceChildren(...summary.map(([engine, text, level]) => h('span', { data: { engine, level } },
    ENGINES[engine] + ' ', h('b', {}, text))));
}

const usageText = quota => Object.entries(WINDOWS).filter(([key]) => quota[key])
  .map(([key, { short }]) => short + ' 已用 ' + quota[key].usedPercent + '%').join('，');
// 服务端把单个引擎的失败写在 error 字段里而不是抛出，需要逐个检查才能给出准确反馈。
async function refreshQuota(probeClaude) {
  const button = $(probeClaude ? 'quota-probe' : 'quota-refresh'), label = button.querySelector('[data-label]');
  const use = button.querySelector('use'), glyph = use.getAttribute('href');
  await withBusy(button, async () => {
    const text = [...label.childNodes];
    button.style.width = button.offsetWidth + 'px';     // 换成进行中文案时保持按钮宽度
    label.replaceChildren(probeClaude ? '探测中…' : '刷新中…');
    use.setAttribute('href', '#i-refresh');
    let report;
    try { report = await callTool('app_refresh_quota', { probeClaude }); }
    finally {
      label.replaceChildren(...text);
      use.setAttribute('href', glyph);
      button.style.width = '';
    }
    quotaEpoch++;
    if (state) {
      state.quota = report;
      renderQuota();
      renderCast();
    }
    usageFeed.touch();     // 新的额度采样计入统计
    // 探测 Claude 时服务端会一并刷新另外三端；单独刷新时 Claude 未参与，不提它之前的错误。
    const failed = [], done = [], skipped = [];
    for (const engine of Object.keys(ENGINES)) {
      if (engine === 'claude' && !probeClaude) continue;
      const problem = quotaProblem(report[engine]);
      if (problem) failed.push(ENGINES[engine] + ' ' + problem);
      else if (signedOut(report[engine])) skipped.push(ENGINES[engine] + ' 未更新：' + report[engine].note);
      else done.push(ENGINES[engine]);
    }
    const success = !done.length ? '' : probeClaude && done.includes('Claude')
      ? 'Claude 额度已更新，' + usageText(report.claude) : done.join('、') + ' 额度已刷新';
    const summary = [...failed, success, ...skipped].filter(Boolean).join('；');
    if (failed.length) throw new Error(summary);
    toast(summary);
  });
}

function setupQuota() {
  for (const engine of Object.keys(ENGINES)) {
    quotaCards[engine] = createQuotaCard(engine);
    quotaCards[engine]({ pending: hosted, offline: !hosted, source: 'none' });
  }
  $('quota-refresh').addEventListener('click', () => refreshQuota(false));
  $('quota-probe').addEventListener('click', () => refreshQuota(true));
  setupFold('quota', { button: $('quota-toggle'), body: $('quota-body'), summary: $('quota-summary') });
}

/* ───────────── Token 用量与额度统计 ─────────────
   计算都在 usage.js，这里只负责绘制。图表按实际像素宽度绘制，面板宽度变化时重画，文字不会被拉伸。 */

const usageFeed = createUsageFeed({
  fetch: ({ range, engine }) => callTool('app_get_usage_stats', { range, ...engine && { engine }, tzOffsetMinutes: new Date().getTimezoneOffset() }),
  changed: () => renderUsage()
});
const usage = usageFeed.view;      // range、engine、stats、error、loading
const sawFinish = createRunWatch();
const usageCards = {};
const chart = { view: 'tokens', window: 'fiveHour', frame: null, cursor: null, at: '', pinned: false };     // at 为所指时段的 startAt
const usageOpen = () => !$('analytics-body').hidden;
const usageScope = () => usage.engine ? [usage.engine] : Object.keys(ENGINES);
const drawn = (tag, attrs = {}, ...children) => {
  const el = document.createElementNS(ns, tag);
  for (const [name, value] of Object.entries(attrs)) if (value !== null && value !== undefined) el.setAttribute(name, value);
  el.append(...children);
  return el;
};
const tokens = value => h('b', { title: number(value) + ' Token' }, formatTokens(value));

function pressed(group, value) {
  for (const button of group.children) setAttr(button, 'aria-pressed', button.dataset.value === value);
}
function setPercent(el, value, missing, title) {
  const known = Number.isFinite(value);
  setText(el, known ? formatPercent(value) : missing);
  setAttr(el, 'data-level', known ? levelOf(value) : null);
  setAttr(el, 'title', known ? null : title);
}

function createUsageCard(engine) {
  const el = h('li', { class: 'usage-card', data: { engine } });
  el.append($('tpl-usage-card').content.cloneNode(true));
  const f = refs(el), face = createAvatar(engine);
  fixedFaces.push(face);
  f.face.replaceWith(face.el);
  setText(f.pick, ENGINES[engine]);
  // 整张卡都能点；键盘用户使用卡内的名称按钮，其点击会冒泡到这里。选中文字时不切换。
  el.addEventListener('click', () => {
    if (getSelection().isCollapsed) pickUsageEngine(usage.engine === engine ? '' : engine);
  });
  $('usage-cards').append(el);

  return {
    update(totals) {
      const focused = usage.engine === engine;
      setAttr(f.pick, 'aria-pressed', focused);
      setAttr(f.pick, 'title', focused ? '恢复显示全部引擎' : '只看 ' + ENGINES[engine]);
      el.toggleAttribute('data-muted', !!usage.engine && !focused);
      setText(f.total, totals ? formatTokens(totals.totalTokens) : '—');
      setAttr(f.total, 'title', totals ? number(totals.totalTokens) + ' Token' : null);
      setText(f.runs, totals ? number(totals.runCount) + ' 次任务' : '');
      setMessage(f.cost, totals?.costUsd > 0 ? '估算 ' + cost(totals.costUsd) : '');
      const parts = totals ? composition(engine, totals) : [], signature = JSON.stringify(parts);
      if (f.mix._signature !== signature) {
        f.mix._signature = signature;
        f.mix.replaceChildren(...parts.map(({ key, share }) => h('i', { data: { part: key }, style: 'flex-grow:' + share })));
        setAttr(f.mix, 'aria-label', parts.length ? 'Token 构成：' + parts.map(({ key, share }) => PARTS[key] + ' ' + formatPercent(share * 100)).join('，') : '还没有 Token 用量');
        f.parts.replaceChildren(...parts.map(({ key, value, share }) => {
          const note = { input: '不含缓存读取', output: engine !== 'gemini' && totals.reasoningTokens ? '不含推理，上报的输出共 ' + number(totals.outputTokens) : '' }[key];
          return h('li', { data: { part: key }, title: PARTS[key] + ' ' + number(value) + '，占 ' + formatPercent(share * 100) + (note ? '（' + note + '）' : '') },
            h('span', {}, PARTS[key]), h('b', {}, formatTokens(value)));
        }));
      }
      // 整段时间都没有采样时，峰值列合并为一格说明；只缺一个窗口时该格留短横线。
      const summary = totals?.quotaSummary, bare = summary?.sampleCount === 0;
      for (const [key, field] of Object.entries(QUOTA_FIELDS)) {
        setPercent(f['peak' + key[0].toUpperCase() + key.slice(1)], summary?.[field.peak], '—', '本时段没有采到' + WINDOWS[key].label);
      }
      if (bare) setText(f.peakFiveHour, '暂无\n采样');
      f.peakFiveHour.rowSpan = bare ? 2 : 1;
      f.peakFiveHour.toggleAttribute('data-bare', bare);
      f.peakWeekly.hidden = bare;
    },
    // 当前额度随轮询更新，与上方额度卡同源；窗口到期后的百分比属于上一周期，不再显示。
    quota(quota) {
      for (const key of Object.keys(WINDOWS)) {
        const item = quota?.[key], over = Number.isFinite(item?.resetsAtEpoch) && secondsLeft(item.resetsAtEpoch) <= 0;
        setPercent(f['now' + key[0].toUpperCase() + key.slice(1)], over ? null : item?.usedPercent, over ? '已重置' : '—',
          over ? '窗口已重置，刷新额度后更新' : quota?.available ? '当前方案没有返回' + WINDOWS[key].label : '还没有读取到额度');
      }
    }
  };
}

function renderUsageQuota() {
  for (const engine of Object.keys(ENGINES)) usageCards[engine].quota(state?.quota?.[engine] ?? usage.stats?.byEngine[engine].currentQuota);
}

function renderUsage() {
  const { stats, error, loading } = usage, engines = usageScope();
  pressed($('usage-ranges'), usage.range);
  pressed($('usage-engines'), usage.engine);
  // 重新读取时保留上一次的画面，仅整体变淡，不闪烁也不改变高度。
  setAttr($('usage-content'), 'aria-busy', loading);
  setAttr($('usage-refresh'), 'aria-busy', loading ? true : null);
  $('usage-error').hidden = !error;
  setText($('usage-error-text'), error ? '统计读取失败：' + error + (stats ? '（仍显示 ' + clock(stats.generatedAt).slice(0, -3) + ' 读取的' + RANGES[stats.range].label + '数据）' : '') : '');
  setText($('analytics-summary'), stats ? usageSummary(stats, usage.engine, ENGINES) : loading ? '正在读取统计' : error ? '统计读取失败' : hosted ? '' : '未连接');

  const totals = stats && sumEngines(stats.byEngine, engines);
  setText($('usage-sum'), totals ? formatTokens(totals.totalTokens) : '—');
  setAttr($('usage-sum'), 'title', totals ? number(totals.totalTokens) + ' Token' : null);
  $('usage-facts').replaceChildren(...[(usage.engine ? ENGINES[usage.engine] + ' ' : '') + '总 Token', totals && number(totals.runCount) + ' 次任务',
    totals?.costUsd > 0 && '估算 ' + cost(totals.costUsd), totals?.durationMs > 0 && '耗时 ' + duration(totals.durationMs / 1000)].filter(Boolean).map(text => h('span', {}, text)));
  setText($('usage-meta'), stats ? GRANULARITIES[stats.granularity] + ' · ' + stats.buckets.length + ' 个时段 · 更新于 ' + clock(stats.generatedAt).slice(0, -3) : '');
  for (const engine of Object.keys(ENGINES)) usageCards[engine].update(stats?.byEngine[engine]);
  renderUsageQuota();
  renderChart();
  renderLedger();
}

function pickUsageEngine(engine) {
  usage.engine = engine;
  renderUsage();
}

/* 图表 */

const quotaField = () => QUOTA_FIELDS[chart.window];
const bucketIndex = () => usage.stats?.buckets.findIndex(bucket => bucket.startAt === chart.at) ?? -1;

function renderChart() {
  const { stats } = usage, engines = usageScope(), byTokens = chart.view === 'tokens';
  $('usage-windows').hidden = byTokens;
  pressed($('usage-windows'), chart.window);
  $('usage-legend').replaceChildren(...engines.map(engine => {
    const bare = stats && !byTokens && !hasQuota(stats, [engine], chart.window);
    return h('li', { data: { engine, mark: byTokens ? 'bar' : 'line' } }, ENGINES[engine], bare ? h('small', {}, '暂无采样') : null);
  }));
  const ready = !!stats && (byTokens ? hasTokens(stats, engines) : hasQuota(stats, engines, chart.window));
  $('usage-plot').hidden = !ready;
  $('usage-empty').hidden = ready;
  if (ready) drawChart();
  else {
    hideTip();
    renderUsageEmpty(engines);
  }
}

function renderUsageEmpty(engines) {
  const { stats, error, loading } = usage, action = $('usage-empty-action');
  let title = '', text = '', next = null;
  if (!stats) {
    title = !hosted ? '未连接' : error ? '暂时没有统计数据' : '正在读取统计';
    text = !hosted ? '在宿主中打开后显示用量与额度统计。' : error && !loading ? '其他功能不受影响，可以稍后重试。' : '';
  } else {
    const name = (usage.engine ? ENGINES[usage.engine] + ' ' : '') + (stats.range === 'all' ? '' : RANGES[stats.range].label);
    const wider = stats.range === 'all' ? null : { label: '查看全部时间', run: () => usageFeed.pick('all') };
    if (chart.view === 'tokens') {
      title = name + '还没有 Token 用量';
      text = '任务完成后，用量会按时段累计到这里。';
      next = wider;
    } else {
      const other = chart.window === 'weekly' ? 'fiveHour' : 'weekly';
      title = name + '没有采到' + WINDOWS[chart.window].label;
      text = '刷新额度或运行任务后会自动记录。部分套餐只有周额度。';
      next = hasQuota(stats, engines, other) ? { label: '查看' + WINDOWS[other].label, run: () => pickQuotaWindow(other) } : wider;
    }
  }
  setText($('usage-empty-title'), title);
  setText($('usage-empty-text'), text);
  action.hidden = !next;
  setText(action, next?.label);
  action.onclick = next?.run ?? null;
}

function drawChart() {
  const plot = $('usage-plot'), width = plot.clientWidth;
  if (!width || !usage.stats) return;     // 面板收起时没有宽度，展开后由 ResizeObserver 触发绘制
  const { buckets } = usage.stats, engines = usageScope(), byTokens = chart.view === 'tokens', height = width < 560 ? 190 : 224;
  const field = quotaField().max, scale = byTokens
    ? niceScale(Math.max(...buckets.map(bucket => sumEngines(bucket.engines, engines).totalTokens)), 4)
    : { max: 100, ticks: [0, 25, 50, 75, 100] };
  const tickText = scale.ticks.map(value => byTokens ? formatTokens(value) : value + '%');
  const labelWidth = labelSpan(buckets.map(bucket => bucket.label));
  const frame = chart.frame = chartFrame({ width, height, count: buckets.length,
    left: labelSpan(tickText) + 10, right: Math.max(6, labelWidth / 2 - width / buckets.length / 2 + 4) });

  const grid = scale.ticks.map((value, i) => {
    const y = Math.round(frame.y(value / scale.max)) + .5;
    return drawn('g', { class: 'usage-tick', 'data-kind': !value ? 'base' : byTokens ? null : 'ref' },
      drawn('line', { x1: frame.left, x2: frame.right, y1: y, y2: y }), drawn('text', { x: frame.left - 8, y: y + 4, 'text-anchor': 'end' }, tickText[i]));
  });
  const labels = axisLabels(buckets.length, frame.band, labelWidth + 10).map(i =>
    drawn('text', { x: frame.center(i), y: height - 6, 'text-anchor': 'middle' }, buckets[i].label));
  const marks = byTokens
    ? stackBars(buckets, engines, frame, scale.max).map(segments => drawn('g', { class: 'usage-stack' },
      ...segments.map(segment => drawn('path', { d: barPath(segment), 'data-engine': segment.engine }))))
    : engines.map(engine => {
      const runs = lineRuns(buckets.map(bucket => bucket.engines[engine][field])), dense = frame.band < 11;
      const at = ({ i, value }) => [frame.center(i), frame.y(Math.min(100, value) / 100)].map(round);
      return drawn('g', { class: 'usage-line', 'data-engine': engine },
        ...runs.filter(run => run.length > 1).map(run => drawn('path', { d: 'M' + run.map(point => at(point).join(' ')).join('L') })),
        ...runs.flatMap(run => run.map(point => {
          const [cx, cy] = at(point);
          return drawn('circle', { cx, cy, r: dense && run.length > 1 ? 2.2 : 4 });
        })));
    });
  chart.cursor = drawn('rect', { class: 'usage-cursor', y: frame.top, height: frame.floor - frame.top, rx: 4, visibility: 'hidden' });
  plot.replaceChildren(drawn('svg', { width, height, viewBox: '0 0 ' + width + ' ' + height, 'aria-hidden': 'true', 'data-view': chart.view },
    chart.cursor, drawn('g', {}, ...grid), drawn('g', { class: 'usage-axis' }, ...labels), ...marks));

  setAttr(plot, 'aria-valuemax', buckets.length);
  setAttr(plot, 'aria-label', (byTokens ? 'Token 用量' : WINDOWS[chart.window].label + '趋势') + '，用左右方向键选择时段');
  // 数据更新后时段会前移，仍指向原来的时段；已移出范围时收起浮层。
  const index = bucketIndex();
  if (index >= 0 && !$('usage-tip').hidden) return showTip(index);
  hideTip();
  setAttr(plot, 'aria-valuenow', buckets.length);
  setAttr(plot, 'aria-valuetext', '未选择时段，共 ' + buckets.length + ' 个');
}

const bucketTitle = (stats, i) => stats.buckets[i].key + (stats.granularity === 'week' ? ' 起一周' : '') + (i === stats.buckets.length - 1 ? '（进行中）' : '');

// 所指时段的明细。行是引擎，列随视图变化；没有数据的格子留短横线。
function tipContent(stats, i) {
  const bucket = stats.buckets[i], engines = usageScope(), byTokens = chart.view === 'tokens';
  const cell = value => h('td', { data: value ? {} : { zero: '' } }, value ? formatTokens(value) : '—');
  const percent = value => h('td', { data: { level: Number.isFinite(value) ? levelOf(value) : '' } }, Number.isFinite(value) ? formatPercent(value) : '—');
  const totals = sumEngines(bucket.engines, engines), { max, last } = quotaField();
  const facts = byTokens ? [number(totals.runCount) + ' 次任务', totals.costUsd > 0 && '估算 ' + cost(totals.costUsd)].filter(Boolean).join(' · ') : WINDOWS[chart.window].label;
  return [
    h('p', { class: 'usage-tip-head' }, h('time', {}, bucketTitle(stats, i)), h('span', {}, facts)),
    byTokens && h('p', { class: 'usage-tip-sum' }, h('b', {}, number(totals.totalTokens)), ' Token'),
    h('table', {}, h('thead', {}, h('tr', {}, ...(byTokens ? ['引擎', '合计', '输入', '缓存', '输出', '推理'] : ['引擎', '峰值', '末次', '采样'])
      .map(name => h('th', { scope: 'col' }, name)))),
    h('tbody', {}, ...engines.map(engine => {
      const item = bucket.engines[engine];
      return h('tr', { data: { engine } }, h('th', { scope: 'row' }, ENGINES[engine]), ...(byTokens
        ? [item.totalTokens, item.inputTokens, item.cacheReadTokens + item.cacheWriteTokens, item.outputTokens, item.reasoningTokens].map(cell)
        : [percent(item[max]), percent(item[last]), h('td', {}, item.quotaSamples ? item.quotaSamples + ' 次' : '暂无')]));
    })))
  ].filter(Boolean);
}
function spokenBucket(stats, i) {
  const bucket = stats.buckets[i], engines = usageScope(), { max, last } = quotaField();
  const lines = chart.view === 'tokens'
    ? ['总 Token ' + number(sumEngines(bucket.engines, engines).totalTokens), ...engines.filter(engine => bucket.engines[engine].totalTokens)
      .map(engine => ENGINES[engine] + ' ' + number(bucket.engines[engine].totalTokens))]
    : engines.map(engine => ENGINES[engine] + ' ' + (Number.isFinite(bucket.engines[engine][max])
      ? '峰值 ' + formatPercent(bucket.engines[engine][max]) + '、末次 ' + formatPercent(bucket.engines[engine][last]) : '暂无采样'));
  return bucketTitle(stats, i) + '，' + lines.join('，');
}

function showTip(i) {
  const { stats } = usage, { frame, cursor } = chart, tip = $('usage-tip'), stage = $('usage-panel');
  chart.at = stats.buckets[i].startAt;
  for (const [name, value] of Object.entries({ x: frame.left + frame.band * i, width: frame.band, visibility: 'visible' })) cursor.setAttribute(name, value);
  tip.replaceChildren(...tipContent(stats, i));
  tip.hidden = false;
  tip.toggleAttribute('data-pinned', chart.pinned);
  setAttr($('usage-plot'), 'aria-valuenow', i + 1);
  setAttr($('usage-plot'), 'aria-valuetext', spokenBucket(stats, i));
  const box = stage.getBoundingClientRect();
  const { side, left, top } = placeTip({ stage: { width: stage.clientWidth, height: stage.clientHeight }, tip: { width: tip.offsetWidth, height: tip.offsetHeight + 6 },
    x: frame.center(i), band: frame.band, room: innerHeight - box.bottom, head: box.top });
  tip.dataset.side = side;
  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
}
function hideTip() {
  chart.pinned = false;
  chart.at = '';
  chart.cursor?.setAttribute('visibility', 'hidden');
  $('usage-tip').hidden = true;
}

function pickQuotaWindow(key) {
  chart.window = key;
  renderChart();
}

function setupChart() {
  const plot = $('usage-plot'), indexAt = event => chart.frame.at(event.clientX - plot.getBoundingClientRect().left);
  setupTabs($('usage-tabs'), (tab, active) => {
    if (!active) return;
    chart.view = tab.dataset.view;
    setAttr($('usage-panel'), 'aria-labelledby', tab.id);
    renderChart();
  });
  plot.addEventListener('pointermove', event => {
    if (event.pointerType !== 'touch' && chart.frame && !chart.pinned) showTip(indexAt(event));
  });
  plot.addEventListener('pointerleave', () => { if (!chart.pinned) hideTip(); });
  // 点击固定浮层，再次点击同一时段、点别处或按 Esc 收起。触屏没有悬停，点击就是查看。
  plot.addEventListener('click', event => {
    const i = indexAt(event), same = chart.pinned && i === bucketIndex();
    if (same) return hideTip();
    chart.pinned = true;
    showTip(i);
  });
  plot.addEventListener('keydown', event => {
    if (event.key === 'Escape') return hideTip();
    const { buckets } = usage.stats, last = buckets.length - 1, now = bucketIndex();
    const latest = buckets.findLastIndex(bucket => usageScope().some(engine => chart.view === 'tokens'
      ? bucket.engines[engine].totalTokens : Number.isFinite(bucket.engines[engine][quotaField().max])));
    const next = { ArrowLeft: now - 1, ArrowDown: now - 1, ArrowRight: now + 1, ArrowUp: now + 1, Home: 0, End: last, Enter: now, ' ': now }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    chart.pinned = true;
    showTip(now < 0 && !['Home', 'End'].includes(event.key) ? latest : Math.min(last, Math.max(0, next)));
  });
  // 点击已固定的浮层（如选取其中的数字）也会让图表失去焦点，此时没有新的焦点目标，保留浮层。
  plot.addEventListener('blur', event => { if (event.relatedTarget || !chart.pinned) hideTip(); });
  document.addEventListener('pointerdown', event => {
    if (chart.pinned && !$('usage-panel').contains(event.target)) hideTip();
  });
  let width = 0;
  new ResizeObserver(([{ contentRect }]) => {
    if (Math.round(contentRect.width) === width) return;
    width = Math.round(contentRect.width);
    if (!plot.hidden) drawChart();
  }).observe($('usage-panel'));
}

/* 明细表：展开时才生成。窄面板改为每个时段一张小卡，因此显式标注表格角色。 */

function renderLedger() {
  const { stats } = usage, engines = usageScope(), rows = stats ? ledger(stats, engines) : [];
  $('usage-ledger').hidden = !rows.length;
  setText($('usage-ledger-count'), rows.length);
  if (!rows.length || !$('usage-ledger').open) return;
  // 跨年时保留年份，否则只写月日，完整时间在提示中。
  const [first, last] = [stats.buckets[0].key, stats.buckets.at(-1).key], from = first.slice(0, 4) === last.slice(0, 4) ? 5 : 0;
  const head = name => h('th', { role: 'columnheader', scope: 'col' }, name);
  const cell = (label, props, ...children) => h('td', { role: 'cell', ...props, data: { ...props.data, label } }, ...children);
  const table = h('table', { role: 'table' },
    h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' }, ...['时间段', '总 Token', ...engines.map(engine => ENGINES[engine]), '费用'].map(head))),
    h('tbody', { role: 'rowgroup' }, ...rows.map(bucket => {
      const totals = sumEngines(bucket.engines, engines);
      return h('tr', { role: 'row' },
        h('th', { role: 'rowheader', scope: 'row', title: bucket.key }, bucket.key.slice(from)),
        cell('总 Token', { class: 'sum' }, totals.totalTokens ? tokens(totals.totalTokens) : '—'),
        ...engines.map(engine => {
          const item = bucket.engines[engine], peaks = Object.entries(QUOTA_FIELDS).filter(([, field]) => Number.isFinite(item[field.max]));
          return cell(ENGINES[engine], { class: 'share', data: { engine } }, item.totalTokens ? tokens(item.totalTokens) : '—',
            !peaks.length ? null : h('small', {}, ...peaks.map(([key, field]) => h('span', { title: WINDOWS[key].label + '峰值', data: { level: levelOf(item[field.max]) } },
              key === 'fiveHour' ? '5h 峰 ' : '周峰 ', formatPercent(item[field.max])))));
        }),
        cell('费用', { class: 'cost' }, totals.costUsd > 0 ? cost(totals.costUsd) : '—'));
    })));
  const { scrollTop } = $('usage-scroll');
  $('usage-scroll').replaceChildren(table);
  $('usage-scroll').scrollTop = scrollTop;
}

function setupUsage() {
  for (const engine of Object.keys(ENGINES)) usageCards[engine] = createUsageCard(engine);
  const choose = (id, run) => $(id).addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button) run(button.dataset.value);
  });
  choose('usage-ranges', range => { if (range !== usage.range || usage.error) void usageFeed.pick(range); });
  choose('usage-engines', pickUsageEngine);
  choose('usage-windows', pickQuotaWindow);
  for (const id of ['usage-refresh', 'usage-retry']) $(id).addEventListener('click', () => { if (!usage.loading) void usageFeed.load(); });
  $('usage-ledger').addEventListener('toggle', renderLedger);
  setupChart();
  setupFold('analytics', { button: $('analytics-toggle'), body: $('analytics-body'), summary: $('analytics-summary') });
  $('analytics-toggle').addEventListener('click', refreshStaleUsage);
  renderUsage();
}
// 收起时不更新，展开或重新可见时补上。
function refreshStaleUsage() {
  if (connected && usageOpen() && usageFeed.stale()) usageFeed.touch();
}

/* ───────────── 流水线与任务 ───────────── */

// 仍在运行但不归本服务实例管理，只能在启动它的窗口中停止。
const isExternal = item => item.status === 'running' && !item.canStop;
function setBadge(el, item) {
  const external = isExternal(item), label = external ? '外部实例运行中' : STATUS[item.status] ?? item.status;
  if (el.textContent === label) return;
  el.dataset.status = item.status;
  el.toggleAttribute('data-external', external);
  setAttr(el, 'title', external ? '由另一个协作台实例启动，请在启动它的窗口中停止' : null);
  el.replaceChildren(h('i', { 'aria-hidden': 'true' }), label);
}
function verdictBadge(verdict) {
  const spec = VERDICTS[verdict];
  if (!spec) return null;
  return h('span', { class: 'verdict', data: { tone: spec.tone } },
    icon(spec.tone === 'ok' ? 'check' : 'alert'), spec.text, spec.code && h('code', {}, spec.code));
}
function setVerdict(slot, verdict) {
  if (slot.dataset.verdict === (verdict ?? '')) return;
  slot.dataset.verdict = verdict ?? '';
  slot.replaceChildren(...[verdictBadge(verdict)].filter(Boolean));
}
function setElapsed(el, item) {
  if (item.status === 'running') el.dataset.since = item.startedAt;
  else delete el.dataset.since;
  const seconds = item.elapsedSeconds ?? (Date.parse(item.updatedAt) - Date.parse(item.startedAt)) / 1000;
  setText(el, item.status === 'running' ? liveDuration(item.startedAt) : duration(seconds));
}
function stopButton(id, label, done) {
  const button = h('button', { type: 'button', class: 'btn btn-small btn-stop', onclick: () => withBusy(button, async () => {
    await callTool('app_stop_run', { runId: id });
    toast(done);
    await refresh();
  }) }, icon('stop'), h('span', {}, label));
  return button;
}

const groupName = item => item.kind === 'review' ? '并行审查' : '流水线';
const scopeBadge = scope => SCOPES[scope]
  ? h('span', { class: 'scope', data: { scope }, title: scope === 'full' ? '审查整个项目' : '只审查本次更新的部分' }, SCOPES[scope] + '审查') : null;

// 一路审查：引擎、分轨、实时状态与独立裁决，点击后只看这一路。流水线卡、并行审查组与聚合报告共用。
function createRoute({ runId, engine }) {
  const face = createAvatar(engine), track = h('small'), result = h('span', { class: 'route-state' });
  const button = h('button', { type: 'button', class: 'route', data: { engine }, title: '只看这一路的日志', onclick: () => focusRun(runId) },
    face.el, h('span', { class: 'route-name' }, h('b', {}, ENGINES[engine] ?? engine), track), result);
  let drawn;
  return { el: h('li', {}, button), face, update(item) {
    face.sync(engine === 'codex' && ['failed', 'stopped'].includes(item.status));
    setAttr(button, 'aria-pressed', filter.run === runId);
    setText(track, item.track || '综合审查');
    const signature = item.status + '|' + (item.verdict ?? '');
    if (signature === drawn) return;
    drawn = signature;
    result.replaceChildren(item.status === 'completed' && verdictBadge(item.verdict)
      || h('span', { class: 'badge', data: { status: item.status } }, h('i', { 'aria-hidden': 'true' }), STATUS[item.status] ?? item.status));
  } };
}

// 全栈流水线与并行审查组共用一种卡片：前者先列开发阶段，后者只有各路审查。
function createPipeline(first) {
  const reviewOnly = first.kind === 'review';
  const f = {
    title: h('strong'), badge: h('span', { class: 'badge' }), verdict: h('span', { class: 'slot' }), note: h('span', { class: 'card-note' }),
    elapsed: h('span', { class: 'num' }), cwd: h('span', { class: 'path' }), crew: h('span'), scope: h('span', { class: 'slot' }),
    routes: h('ul', { class: 'routes', 'aria-label': '各路审查' }), stages: {}
  };
  const routes = new Map();
  const link = name => h('span', { class: 'step-link', 'aria-hidden': 'true' }, icon(name));
  const devLink = () => link(first.parallelDev ? 'parallel' : 'chevron');
  const step = role => {
    const status = h('small'), detail = h('em', {}, role === 'review' || EXTRA_STAGES.includes(role) ? '' : ' · ' + ENGINES[ROLES[role].engine]);
    const button = h('button', { type: 'button', class: 'step', data: { role }, onclick: () => {
      // 多路审查时按角色筛选整个阶段，单路时直接定位到该任务。
      if (button.hasAttribute('data-group')) setFilter({ run: first.pipelineId, engine: '', role });
      else if (button.dataset.run) focusRun(button.dataset.run);
    } }, icon(ROLES[role].icon), h('span', {}, h('b', {}, EXTRA_STAGES.includes(role) ? ENGINES[role] : ROLES[role].label, detail), status));
    f.stages[role] = { button, status, detail };
    return button;
  };
  const stop = stopButton(first.pipelineId, reviewOnly ? '停止整组' : '停止流水线', reviewOnly ? '整组审查已停止' : '流水线已停止');
  const all = h('button', { type: 'button', class: 'link', onclick: () => focusRun(first.pipelineId) }, '查看全部日志');
  // 服务端在协作阶段开始后才会记录，在此之前整格隐藏。
  const extras = Object.fromEntries(reviewOnly ? [] : EXTRA_STAGES.map(role => [role, [devLink(), step(role)]]));
  const steps = reviewOnly ? null : h('div', { class: 'steps' }, step('backend'), devLink(), step('frontend'), ...Object.values(extras).flat(), link('chevron'), step('review'));
  const el = h('li', { class: 'pipeline', data: { role: reviewOnly ? 'review' : 'pipeline', kind: first.kind ?? 'pipeline' } },
    h('div', { class: 'card-head' }, h('span', { class: 'kind' }, icon(reviewOnly ? 'review' : 'pipeline'), reviewOnly ? '并行审查组' : '全栈流水线'), f.scope, f.badge),
    h('div', { class: 'card-title' }, f.title),
    h('div', { class: 'meta' }, f.elapsed, f.crew,
      reviewOnly ? null : h('span', {}, first.parallelDev ? '并行开发' : '串行开发'),
      reviewOnly || first.autoReview ? null : h('span', {}, '不审查'), f.cwd),
    steps, f.routes,
    h('div', { class: 'card-foot' }, f.verdict, f.note, all, stop));

  return { el, update(item) {
    const reviews = item.reviewRuns ?? [], many = reviewOnly || reviews.length > 1, done = item.status === 'completed';
    const verdict = done ? item.verdict ?? item.stages.review?.verdict : undefined;
    setText(f.title, item.title);
    setAttr(f.title, 'title', item.title);
    setBadge(f.badge, item);
    setElapsed(f.elapsed, item);
    setText(f.cwd, baseName(item.cwd));
    setAttr(f.cwd, 'title', item.cwd);
    if (f.scope.dataset.scope !== (item.reviewScope ?? '')) {
      f.scope.dataset.scope = item.reviewScope ?? '';
      f.scope.replaceChildren(...[scopeBadge(item.reviewScope)].filter(Boolean));
    }
    setText(f.crew, reviews.length && many ? crewText(reviews) : '');
    // 单路审查已由阶段格说明，只在多路时逐路列出。
    f.routes.hidden = !many;
    if (many) reconcile(f.routes, reviews, routes, entry => entry.runId, createRoute);
    setVerdict(f.verdict, verdict);
    const ended = reviews.filter(entry => entry.status !== 'running').length;
    setMessage(f.note, !many || !reviews.length ? '' : item.status === 'running'
      ? '已完成 ' + ended + '/' + reviews.length + ' 路，全部结束后汇总裁决' : verdictNote(item.status, verdict, reviews));
    stop.hidden = !item.canStop;
    setAttr(all, 'aria-pressed', filter.run === item.pipelineId && !filter.role);
    for (const [role, parts] of Object.entries(extras)) for (const part of parts) part.hidden = !item.stages[role];
    for (const [role, { button, status, detail }] of Object.entries(f.stages)) {
      const stage = item.stages[role], group = role === 'review' && many;
      button.dataset.status = stage?.status ?? 'none';
      button.disabled = !stage?.runId;
      if (stage?.runId) button.dataset.run = stage.runId;
      button.toggleAttribute('data-group', group);
      if (role === 'review') setText(detail, group ? ' · ' + reviews.length + ' 路' : reviews.length ? ' · ' + (ENGINES[reviews[0].engine] ?? '') : '');
      setAttr(button, 'aria-pressed', !!stage?.runId && (group ? filter.run === item.pipelineId && filter.role === role : filter.run === stage.runId));
      setAttr(button, 'title', stage?.runId ? '只看此阶段的日志' : null);
      setText(status, stage ? STATUS[stage.status] ?? stage.status : missingStage(item, role));
    }
  } };
}
// 服务端只记录已开始的阶段，未开始与未安排需要由流水线进度推断。
function missingStage(item, role) {
  if (role === 'review' && !item.autoReview) return '已关闭';
  // 串行时后面的阶段已开始、并行时任一开发阶段已开始，都说明本阶段没有安排。
  const later = STAGES.slice(STAGES.indexOf(role) + 1).some(name => item.stages[name]);
  const siblings = item.parallelDev && role !== 'review' && STAGES.some(name => item.stages[name]);
  if (item.status === 'completed' || later || siblings) return '未安排';
  return item.status === 'running' ? '未开始' : '未执行';
}

// 统一整理后端给出的进度。旧版服务端没有 progress 字段时，按任务状态给出保守值。
function progressOf(item) {
  const p = item.progress ?? {}, running = item.status === 'running';
  const percent = item.status === 'completed' ? 100 : Math.min(100, Math.max(0, Math.round(Number(p.percent) || 0)));
  const tool = running && p.currentTool ? toolName(p.currentTool) : '';
  // 服务端的默认文案与图标重复，改写为完整句子；任务自带的阶段说明原样显示，并附上工具名。
  const plain = !p.label || p.label === '调用 ' + p.currentTool + '…';
  const others = tool && p.activeTools > 1 ? ' +' + (p.activeTools - 1) : '';
  const label = tool ? (plain ? '正在调用工具 ' + tool : p.label + ' · ' + tool) + others : p.label || STATUS[item.status] || item.status;
  const glyph = { completed: 'check', failed: 'x', stopped: 'stop' }[item.status]
    ?? (tool ? 'terminal' : { thinking: 'think', responding: 'message', starting: 'link' }[p.phase] ?? 'pulse');
  const done = p.todoDone || 0, total = p.todoTotal || 0;
  return { percent, label, glyph, tokens: p.thinkingTokens || 0, total,
    step: total ? running ? ['第 ', Math.min(done + 1, total) + '/' + total, ' 步'] : ['完成 ', done + '/' + total, ' 步']
      : ['已执行 ', number(p.completedSteps || 0), ' 步'],
    flowing: running && (item.progress ? p.indeterminate === true : true) };
}

// 分组内的审查任务由服务端命名为「组名 · 引擎 · 分轨」，窄卡片会截掉最有区分度的结尾，因此把分轨提到前面。
function runTitle({ title, engine, track }) {
  const tail = ' · ' + engine + ' · ' + track;
  return track && title.endsWith(tail) ? track + ' · ' + title.slice(0, -tail.length) : title;
}

function createRun(first) {
  const role = ROLES[first.role] ?? ROLES.backend, engine = CAST[first.engine] ? first.engine : role.engine;
  const duty = (SCOPES[first.reviewScope] ?? '') + roleShort(role);
  const f = {
    badge: h('span', { class: 'badge' }), about: h('small', {}, '约'), percent: h('b'), glyph: icon('pulse'), label: h('span'),
    elapsed: h('span', { class: 'num' }), clock: h('span', { class: 'run-clock num', 'aria-hidden': 'true' }),
    step: h('b'), stepLead: h('span'), stepTail: h('span'), tokens: h('b'), cost: h('b'),
    model: h('code'), last: h('span'), verdict: h('div', { class: 'slot' })
  };
  // 按钮的点击区铺满整张卡片；进度条放在按钮之外，否则读屏软件会忽略它的语义。
  const title = h('button', { type: 'button', class: 'run-title', onclick: () => {
    filter.run === first.runId ? setFilter({ run: '' }) : focusRun(first.runId);
  } });
  const bar = h('div', { class: 'big', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100 });
  const setMeter = createMeter(bar, engine), face = createAvatar(engine);
  const tokens = h('span', { class: 'fact' }, '思考 ', f.tokens, ' tokens');
  const price = h('span', { class: 'fact' }, '费用 ', f.cost);
  const stop = stopButton(first.runId, '停止', '任务已停止');
  const spark = h('span', { class: 'run-fx', 'aria-hidden': 'true' }, sprite('fx-star'), sprite('fx-star'), sprite('fx-star'));
  const el = h('li', { class: 'run', data: { role: first.role, engine } },
    h('div', { class: 'run-art' }, face.el, spark, f.clock),
    h('div', { class: 'run-head' }, title,
      h('span', { class: 'run-sub', title: roleTitle(role, engine) + (first.track ? ' · ' + first.track : '') }, h('span', {}, duty), f.elapsed),
      h('span', { class: 'run-percent' }, f.about, f.percent, h('i', {}, '%'))),
    stop, f.badge, bar,
    h('div', { class: 'run-bottom' },
      h('span', { class: 'stage' }, f.glyph, f.label),
      h('p', { class: 'run-facts' }, h('span', { class: 'fact' }, f.stepLead, f.step, f.stepTail), tokens, price)),
    h('p', { class: 'run-last' }, f.model, f.last), f.verdict);

  return { el, update(item) {
    const p = progressOf(item);
    el.dataset.status = item.status;
    el.toggleAttribute('data-selected', filter.run === item.runId);
    el.toggleAttribute('data-fresh', lingers(item));
    face.sync(engine === 'codex' && ['failed', 'stopped'].includes(item.status));
    setText(title, runTitle(item));
    setAttr(title, 'aria-pressed', filter.run === item.runId);
    setAttr(title, 'title', item.title + (item.cwd ? '\n目录 ' + item.cwd : '') + '\n点击只看此任务的事件');
    // 运行与终止状态已由进度行说明，徽章只用来标记需要额外解释的情况。
    setBadge(f.badge, item);
    f.badge.hidden = !isExternal(item) && item.status !== 'unknown';
    setElapsed(f.elapsed, item);
    setElapsed(f.clock, item);

    // 没有清单时进度只是按步数和推理量估算的，明确标出「约」。
    f.about.hidden = !p.flowing;
    setText(f.percent, p.percent);
    setAttr(f.percent.parentElement, 'title', p.flowing ? '没有任务清单，进度按已执行步数与推理量估算' : null);
    setText(f.label, p.label);
    setAttr(f.label, 'title', p.label);
    setIcon(f.glyph, p.glyph);
    el.toggleAttribute('data-flow', p.flowing);
    setMeter(p.percent);
    bar.style.setProperty('--n', p.total > 1 && p.total <= 16 ? p.total : 8);
    setAttr(bar, 'aria-label', item.title + ' 的进度');
    setAttr(bar, 'aria-valuenow', p.percent);
    setAttr(bar, 'aria-valuetext', (p.flowing ? '约 ' : '') + p.percent + '%，' + p.label);

    setText(f.stepLead, p.step[0]);
    setText(f.step, p.step[1]);
    setText(f.stepTail, p.step[2]);
    tokens.hidden = !p.tokens;
    setText(f.tokens, compact(p.tokens));
    setText(f.model, [item.model, item.effort].filter(Boolean).join(' · '));
    price.hidden = !(item.costUsd > 0);
    setText(f.cost, item.costUsd > 0 ? cost(item.costUsd) : '');

    setText(f.last, plainPreview(item.lastMessage));
    setVerdict(f.verdict, item.status === 'completed' ? item.verdict : undefined);
    stop.hidden = !item.canStop;
  } };
}

// 服务端按 updatedAt 排序，并行任务会不断互换位置；这里改用开始时间以保持稳定。
const isRunning = item => item.status === 'running';
const byStart = (a, b) => (b.status === 'running') - (a.status === 'running') || b.startedAt.localeCompare(a.startedAt);

// 刚完成的任务卡在原位停留到庆祝结束，头像的完成反馈才看得到。
const lingers = item => motion.fresh(item.runId);

// 主区域只放运行中的流水线与任务，结束后移入默认折叠的历史归档。
function renderProgress() {
  let active = 0, archived = 0;
  for (const [name, items, cache, key, create] of [
    ['pipelines', state.pipelines, pipelineCards, item => item.pipelineId, createPipeline],
    ['runs', state.runs, runCards, item => item.runId, createRun]
  ]) {
    const onStage = item => isRunning(item) || lingers(item);
    const sorted = [...items].sort(byStart), running = sorted.filter(onStage), ended = sorted.filter(item => !onStage(item));
    const short = ARCHIVE_SHORT[name], archive = 'archive-' + name;
    // 收起时仍保留正在筛选的那一条，否则看不出事件流属于哪张卡片。
    const visible = expandAll[name] ? ended : ended.filter((item, index) => index < short || key(item) === filter.run);
    prune(cache, new Set(items.map(key)));
    reconcile($(name), running, cache, key, create);
    reconcile($(archive), visible, cache, key, create);
    $(archive + '-block').hidden = !ended.length;
    setText($(archive + '-count'), number(ended.length));
    $(archive + '-more').hidden = ended.length <= short;
    setText($(archive + '-more'), expandAll[name] ? '收起'
      : (items.length >= LIST_LIMIT ? '显示最近 ' : '显示全部 ') + number(ended.length) + ' 条');
    active += running.length;
    archived += ended.length;
  }
  const running = state.runs.filter(isRunning).length;
  setText($('runs-count'), running ? number(running) + ' 进行中' : '0');
  $('runs-empty').hidden = active > 0;
  $('archive').hidden = !archived;
  setText($('archive-count'), number(archived));
}

/* ───────────── 事件内容 ───────────── */

// 极简 Markdown：全部以文本节点构造，链接保持纯文本。
function inline(text) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).filter(Boolean).map(part =>
    part.length > 2 && part.startsWith('`') && part.endsWith('`') ? h('code', {}, part.slice(1, -1))
      : part.length > 4 && part.startsWith('**') && part.endsWith('**') ? h('strong', {}, part.slice(2, -2)) : part);
}
function table(lines) {
  const divider = /^[\s|:-]+$/, head = divider.test(lines[1] ?? '');
  const rows = lines.filter(line => !divider.test(line)).map((line, index) => h('tr', {},
    ...line.trim().slice(1, -1).split('|').map(cell => h(head && index === 0 ? 'th' : 'td', {}, ...inline(cell.trim())))));
  return h('div', { class: 'md-table' }, h('table', {}, ...rows));
}
function markdown(text) {
  const root = h('div', { class: 'md' });
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  let para = [];
  const flush = () => {
    if (para.length) root.append(h('p', {}, ...inline(para.join('\n'))));
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let match;
    if ((match = /^\s*(`{3,}|~{3,})/.exec(line))) {
      flush();
      const body = [];
      while (++i < lines.length && !lines[i].trim().startsWith(match[1])) body.push(lines[i]);
      root.append(h('pre', {}, h('code', {}, body.join('\n'))));
    } else if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      const body = [line];
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) body.push(lines[++i]);
      root.append(table(body));
    } else if ((match = VERDICT_LINE.exec(line))) {
      flush();
      const verdict = match[1].toUpperCase();
      root.append(h('p', { class: 'md-verdict', data: { verdict } }, h('span', {}, ...inline(line.trim())), verdictBadge(verdict)));
    } else if ((match = /^\s*#{1,6}\s+(.+)/.exec(line))) {
      flush();
      root.append(h('p', { class: 'md-h' }, ...inline(match[1].replace(/\s#+\s*$/, ''))));
    } else if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flush();
      root.append(h('hr'));
    } else if ((match = /^(\s*)([-*+]|\d+[.)])\s+(.*)/.exec(line))) {
      flush();
      const item = h('div', { class: 'md-li' }, h('span', {}, /\d/.test(match[2]) ? match[2] : '•'), h('div', {}, ...inline(match[3])));
      item.style.setProperty('--depth', Math.min(4, Math.floor(match[1].replace(/\t/g, '  ').length / 2)));
      root.append(item);
    } else if ((match = /^\s*>\s?(.*)/.exec(line))) {
      flush();
      root.append(h('p', { class: 'md-quote' }, ...inline(match[1])));
    } else if (!line.trim()) flush();
    else para.push(line);
  }
  flush();
  return root;
}

const TOOL_NAMES = { command_execution: '执行命令', file_change: '文件变更', web_search: '网络搜索', mcp_tool_call: 'MCP 工具' };
const toolName = name => TOOL_NAMES[name] ?? name ?? '';
const SUMMARY_KEYS = ['command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt'];

// 参数预览可能在 2000 字符处截断而不再是合法 JSON，此时按键名提取。
function inputSummary(text) {
  let value;
  try { value = JSON.parse(text); }
  catch {
    const match = /"(?:command|cmd|file_path|path|pattern|query)"\s*:\s*("(?:\\.|[^"\\])*")/.exec(text);
    try { return firstLine(match ? JSON.parse(match[1]) : text); } catch { return firstLine(text); }
  }
  if (Array.isArray(value)) return value.map(item => item?.path ?? item?.content).filter(Boolean).join('，') || firstLine(text);
  for (const key of SUMMARY_KEYS) if (typeof value?.[key] === 'string') return firstLine(value[key]);
  return firstLine(text);
}
// Claude 的工具返回不带工具名，按 item_id 回查对应的调用。
function resultTool(event) {
  if (event.meta?.tool_name) return toolName(event.meta.tool_name);
  const id = event.meta?.item_id;
  const call = id && state.events.find(item => item.type === 'tool.call' && item._run_id === event._run_id && item.meta?.item_id === id);
  return toolName(call?.meta?.tool_name);
}

const chip = (label, value) => h('span', { class: 'chip' }, label && h('i', {}, label), h('b', {}, value));

// 用量明细，[名称, 数值] 列表。
function usageItems(meta) {
  const cached = meta.cache_read_input_tokens ?? meta.cached_input_tokens ?? meta.cache_read_tokens;
  return [['输入', number(meta.input_tokens)], cached > 0 && ['缓存', number(cached)], ['输出', number(meta.output_tokens)],
    meta.cost_usd > 0 && ['费用', cost(meta.cost_usd)], meta.duration_ms > 0 && ['耗时', duration(meta.duration_ms / 1000)]].filter(Boolean);
}
const usageChips = meta => h('span', { class: 'chips' }, ...usageItems(meta).map(([label, value]) => chip(label, value)));

// 超大事件只返回 ID 与类型，标题需要后备名称。
const TYPE_NAMES = { thinking: '思考', 'tool.call': '工具调用', usage: '用量', 'session.init': '会话信息', 'dispatch.started': '任务',
  'pipeline.started': '全栈流水线', error: '执行错误', warning: '警告' };
const FINISHED = { completed: '完成', failed: '失败', stopped: '已停止' };

// 每种事件给出图标、标题、单行预览、附加标记与可展开正文。
function describeEvent(event) {
  const meta = event.meta ?? {}, detail = event.detail ?? '', role = ROLES[event._role];
  const title = event.title || TYPE_NAMES[event.type] || event.type;
  const run = state.runs.find(item => item.runId === event._run_id);
  switch (event.type) {
    case 'agent.message': return { kind: 'message', icon: 'message', title: (ENGINES[event._engine] ?? '模型') + ' 回复', message: detail };
    case 'thinking': return { kind: 'thinking', icon: 'think', title: detail ? '思考' : title, preview: firstLine(detail), body: detail };
    case 'tool.call': return { kind: 'tool', icon: 'terminal', title: toolName(meta.tool_name) || title,
      preview: inputSummary(meta.input_preview ?? detail), mono: true, body: pretty(meta.input_preview ?? detail) };
    case 'tool.result': {
      const failed = meta.is_error || event.status === 'failed', output = meta.output_preview ?? detail;
      const code = Number.isInteger(meta.exit_code) ? 'exit ' + meta.exit_code : '';
      const running = event.status === 'running';
      return { kind: 'result', icon: failed ? 'x' : running ? 'result' : 'check', tone: failed ? 'bad' : '', title: (resultTool(event) || '工具') + (failed ? ' 失败' : ' 返回'),
        badges: [!running && h('span', { class: 'exit', data: { tone: failed ? 'bad' : 'ok' } }, failed ? '失败' : '成功', code && h('code', {}, code))],
        preview: running ? firstLine(output) : (/^\s*[[{]/.test(output) ? inputSummary(output) : firstLine(output)) || '无输出', mono: true, body: pretty(output) };
    }
    case 'usage': return meta.rate_limit_info || !('input_tokens' in meta)
      ? { kind: 'usage', icon: 'usage', title, preview: detail, mono: true, body: pretty(detail) }
      : { kind: 'usage', icon: 'usage', tone: meta.is_error ? 'bad' : '', title: '用量', extra: [usageChips(meta)] };
    case 'session.init': return { kind: 'session', icon: 'link', title, preview: [meta.model, detail].filter(Boolean).join(' · '), mono: true };
    case 'dispatch.started': return { kind: 'milestone', icon: role?.icon ?? 'start', title: '开始 ' + (meta.task_title || title),
      extra: [scopeBadge(meta.reviewScope), h('span', { class: 'chips' }, chip('', [meta.model, meta.effort].filter(Boolean).join(' · ')))],
      body: [meta.prompt_preview ?? detail, meta.cwd && '目录 ' + meta.cwd].filter(Boolean).join('\n\n') };
    case 'dispatch.finished': return { kind: 'milestone', icon: event.status === 'completed' ? 'flag' : event.status === 'stopped' ? 'stop' : 'x',
      tone: { completed: 'ok', failed: 'bad' }[event.status], title: '任务' + (FINISHED[event.status] ?? '结束'),
      // detail 是失败时的末尾输出或孤儿任务的回收原因，真正的报错通常在最后一行。
      preview: [lastLine(detail), run?.title].filter(Boolean).join(' · '), body: detail,
      extra: [h('span', { class: 'chips' }, meta.elapsed_seconds > 0 ? chip('耗时', duration(meta.elapsed_seconds)) : null,
        meta.exit_code ? chip('退出码', String(meta.exit_code)) : null,
        meta.childStillAlive ? chip('子进程', '可能仍在运行（PID ' + meta.childPid + '）') : null)],
      verdict: event.status === 'completed' ? meta.verdict : undefined };
    case 'pipeline.started': return meta.kind === 'review'
      ? { kind: 'milestone', icon: 'review', title: '并行审查启动', preview: meta.task_title || event.title, extra: [scopeBadge(meta.reviewScope)] }
      : { kind: 'milestone', icon: 'pipeline', title: '流水线启动', preview: meta.task_title || event.title,
        extra: [h('span', { class: 'chips' }, chip('', meta.parallelDev ? '并行开发' : '串行开发'), chip('', meta.autoReview === false ? '不审查' : '自动审查'))] };
    // 审查阶段可能同时有多路，用引擎与分轨区分。
    case 'pipeline.stage': return { kind: 'stage', icon: 'flag', tone: { completed: 'ok', failed: 'bad' }[event.status],
      title: (ROLES[meta.stage]?.label ?? '阶段') + (meta.stage === 'review' ? '' : '阶段') + (STATUS[event.status] ?? ''),
      preview: [meta.stage === 'review' && ENGINES[meta.engine], meta.track, event.title].filter(Boolean).join(' · '),
      verdict: meta.stage === 'review' && event.status === 'completed' ? meta.verdict : undefined };
    case 'pipeline.finished': return { kind: 'milestone', icon: 'pipeline', tone: { completed: 'ok', failed: 'bad' }[event.status],
      title: groupName(meta) + (FINISHED[event.status] ?? '结束'), preview: [firstLine(detail), event.title].filter(Boolean).join(' · '),
      body: detail, verdict: event.status === 'completed' ? meta.verdict : undefined };
    case 'error': return { kind: 'error', icon: 'alert', tone: 'bad', title, text: detail };
    case 'warning': return { kind: 'warning', icon: 'alert', tone: 'warn', title, preview: firstLine(detail), body: pretty(detail) };
    case 'raw.stderr': return { kind: 'error', icon: 'alert', tone: 'bad', title: '标准错误', preview: firstLine(detail), mono: true, body: detail };
    default: return { kind: 'raw', icon: 'text', title, preview: firstLine(detail), mono: true, body: pretty(detail) };
  }
}
// 内容不完整的事件一律显示为可展开卡片，展开后可加载全文。
function describe(event) {
  const spec = describeEvent(event), { truncated, detailDeferred } = event.meta ?? {};
  if (!truncated && !detailDeferred) return spec;
  const body = spec.body ?? spec.message ?? spec.text ?? event.detail ?? '';
  return { ...spec, partial: true, message: undefined, text: undefined, body,
    preview: detailDeferred ? '内容较大，展开后可加载全文' : spec.preview || firstLine(body) };
}

function rawView(event) {
  if (event.raw === undefined || event.raw === null) return null;
  const view = h('details', { class: 'raw' }, h('summary', {}, icon('chevron'), '原始 JSON'));
  view.addEventListener('toggle', () => {
    if (view.open && view.children.length === 1) {
      const text = JSON.stringify(event.raw, null, 2);
      view.append(h('div', { class: 'code' }, copyButton(text), h('pre', { tabindex: '0' }, text)));
    }
  });
  return view;
}

// 超大事件会分段返回 JSON 文本，按 nextOffset 依次读取并拼接。
async function fetchEvent(eventId) {
  let json = '', offset = 0;
  for (;;) {
    const data = await callTool('app_get_event_detail', offset ? { eventId, offset } : { eventId });
    if (data.event) return data.event;
    json += data.jsonChunk;
    if (data.nextOffset === null || data.nextOffset === undefined) return JSON.parse(json);
    if (!(data.nextOffset > offset)) throw new Error('事件分段位置无效，无法继续读取');
    offset = data.nextOffset;
  }
}

function detailPanel(event, spec, onLoad) {
  const pre = h('pre', { tabindex: '0' }, spec.body);
  const code = h('div', { class: 'code' }, copyButton(() => pre.textContent), pre);
  const panel = h('div', { class: 'ev-detail' }, code, rawView(event) ?? '');
  if (!spec.partial) return panel;

  code.hidden = !spec.body;
  const { originalLength } = event.meta;
  const note = h('span', { role: 'status' }, (spec.body ? '仅显示开头部分' : '内容较大，未随事件流返回')
    + (originalLength ? '，全文共 ' + number(originalLength) + ' 字符' : ''));
  const button = h('button', { type: 'button', class: 'btn btn-small', onclick: () => withBusy(button, async () => {
    const full = await fetchEvent(event.id);
    pre.textContent = pretty(full.detail || JSON.stringify(full));
    code.hidden = false;
    setText(note, '已加载全文，共 ' + number((full.detail || pre.textContent).length) + ' 字符');
    button.remove();
    const raw = event.raw === undefined && rawView(full);
    if (raw) panel.append(raw);
    pre.focus({ preventScroll: true });
    onLoad(describeEvent(full));
  }) }, icon('text'), h('span', {}, '加载全文'));
  code.after(h('div', { class: 'ev-load' }, note, button));
  return panel;
}

/* ───────────── 审查报告卡片 ───────────── */

const VERDICT_LINE = /^[\s*`]*VERDICT\s*[:：]\s*(PASS|CHANGES_REQUESTED)[\s*`]*$/i;
const verdictIn = text => {
  const line = String(text ?? '').split(/\r?\n/).findLast(item => VERDICT_LINE.test(item));
  return line ? VERDICT_LINE.exec(line)[1].toUpperCase() : '';
};
const finishOf = runId => state.events.findLast(item => item.type === 'dispatch.finished' && item._run_id === runId);
// 服务端最终采纳的结论：任务必须已完成。较早的任务可能不在列表里，此时以结束事件为准。
function adoptedVerdict(runId) {
  const run = state.runs.find(item => item.runId === runId);
  if (run) return run.status === 'completed' ? run.verdict ?? '' : '';
  const finish = finishOf(runId);
  return finish?.status === 'completed' ? finish.meta?.verdict ?? '' : '';
}
// 每个任务只有一张报告卡：优先用写有结论的那条回复；它不在已加载范围内时，改用结束事件。
const reportMessage = (runId, verdict) => state.events.findLast(item => item.type === 'agent.message' && item._run_id === runId
  && !item.meta?.truncated && !item.meta?.detailDeferred && verdictIn(item.detail) === verdict);
function reportOf(event) {
  if (event.type === 'pipeline.finished') return digestOf(event);
  const message = event.type === 'agent.message', runId = event._run_id;
  if (event._role !== 'review' || !(message || event.type === 'dispatch.finished')) return null;
  const verdict = message ? adoptedVerdict(runId) : event.status === 'completed' ? event.meta?.verdict : '';
  if (verdict !== 'PASS' && verdict !== 'CHANGES_REQUESTED') return null;
  const source = reportMessage(runId, verdict);
  if (message ? source?.id !== event.id : source) return null;

  const run = state.runs.find(item => item.runId === runId), finish = message ? finishOf(runId) : event;
  const usage = state.events.findLast(item => item.type === 'usage' && item._run_id === runId && 'input_tokens' in (item.meta ?? {}))?.meta;
  const text = message ? event.detail.split(/\r?\n/).filter(line => !VERDICT_LINE.test(line)).join('\n').trim() : '';
  const elapsed = run?.elapsedSeconds ?? finish?.meta?.elapsed_seconds;
  return { verdict, text, title: run ? runTitle(run) : '', summary: plainPreview(text || run?.lastMessage?.replace(/[*`\s]*VERDICT\s*[:：].*$/is, '')),
    chips: [elapsed > 0 && ['耗时', duration(elapsed)], ...(usage ? usageItems(usage).filter(([label]) => label !== '耗时')
      : run?.costUsd > 0 ? [['费用', cost(run.costUsd)]] : [])].filter(Boolean) };
}

function reportCard(event, report, time, cut) {
  const spec = VERDICTS[report.verdict], { id } = event;
  const body = h('div', { class: 'report-body' });
  const summary = h('p', { class: 'report-text' }, report.summary || '报告没有附带摘要。');
  const toggle = h('button', { type: 'button', class: 'link', onclick: () => {
    setExpanded(id, !expandedEventIds.has(id));
    apply();
  } });
  const apply = () => {
    const open = expandedEventIds.has(id);
    card.toggleAttribute('data-open', open);
    if (open && !body.childElementCount) body.append(markdown(report.text));
    body.hidden = !open;
    summary.hidden = open;
    setAttr(toggle, 'aria-expanded', open);
    setText(toggle, open ? '收起报告' : '展开完整报告');
  };
  const card = h('div', { class: 'report', data: { tone: spec.tone } }, cut.el,
    h('div', { class: 'ev-head' }, icon('review'), h('span', { class: 'ev-title' }, '审查报告'),
      h('span', { class: 'report-for', title: report.title }, report.title), time),
    h('div', { class: 'stamp-row' },
      h('b', { class: 'stamp' }, icon(spec.tone === 'ok' ? 'check' : 'alert'), h('span', {}, 'VERDICT: '), h('span', {}, report.verdict)),
      h('span', { class: 'stamp-note' }, spec.text)),
    summary,
    h('span', { class: 'chips' }, ...report.chips.map(([label, value]) => chip(label, value))),
    report.text && h('div', { class: 'report-foot' }, toggle, copyButton(event.detail)), body);
  apply();
  return card;
}

/* ───────────── 聚合审查报告 ───────────── */

const toneOf = verdict => VERDICTS[verdict]?.tone ?? 'bad';
// 只有全部审查完成且都给出 PASS 时，聚合裁决才是 PASS；其余情况一律不视为通过。
function verdictNote(status, verdict, routes) {
  if (status !== 'completed') return '审查没有全部完成，不视为通过';
  if (verdict === 'PASS') return routes.length > 1 ? '全部 ' + routes.length + ' 路均已通过' : '审查已通过';
  if (verdict === 'CHANGES_REQUESTED') return routes.filter(item => item.verdict === verdict).length + ' 路要求修改';
  return '有审查未给出结论，不视为通过';
}
function crewText(routes) {
  const engines = new Set(routes.map(item => item.engine)).size;
  return engines + ' 引擎 · ' + routes.length + ' 路';
}
// 流水线或并行审查组的收尾事件。没有执行到审查阶段时 reviewSummary 为空，仍按普通里程碑显示。
function digestOf(event) {
  const { reviewSummary: routes, verdict, reviewScope } = event.meta ?? {};
  if (!Array.isArray(routes) || !routes.length) return null;
  const engines = new Set(routes.map(item => item.engine)).size;
  return { routes, status: event.status, scope: reviewScope, verdict: event.status === 'completed' ? verdict ?? 'UNKNOWN' : '',
    name: engines > 1 ? '多引擎聚合审查报告' : routes.length > 1 ? '多路分身聚合审查报告' : '流水线审查报告', title: event.title };
}
function digestCard(event, digest, time, faces) {
  const { verdict, routes, status } = digest, tone = toneOf(verdict), id = event._pipeline_id || event._run_id;
  const rows = routes.map(item => {
    const row = createRoute(item);
    row.update(item);
    faces.push(row.face);
    return row.el;
  });
  return h('div', { class: 'digest', data: { tone } },
    h('div', { class: 'ev-head' }, icon('review'), h('span', { class: 'ev-title' }, digest.name),
      h('span', { class: 'report-for', title: digest.title }, digest.title), time),
    h('div', { class: 'stamp-row' },
      h('b', { class: 'stamp' }, icon(tone === 'ok' ? 'check' : 'alert'),
        ...(verdict ? [h('span', {}, 'VERDICT: '), h('span', {}, verdict)] : [h('span', {}, '未形成裁决')])),
      h('span', { class: 'stamp-note' }, verdict ? VERDICTS[verdict]?.text ?? verdict : '审查' + (STATUS[status] ?? '未完成'))),
    h('ul', { class: 'routes' }, ...rows),
    h('div', { class: 'digest-foot' }, scopeBadge(digest.scope), h('span', {}, crewText(routes) + '，' + verdictNote(status, verdict, routes)),
      h('button', { type: 'button', class: 'link', onclick: () => focusRun(id) }, '查看全部日志')));
}

// 只有服务端采纳的结论才显示徽章：任务已完成且与任务结论一致，否则保留原文。
function updateVerdicts(event, content) {
  const adopted = adoptedVerdict(event._run_id);
  for (const line of content.querySelectorAll('.md-verdict')) {
    line.firstElementChild.hidden = adopted === line.dataset.verdict;
    line.lastElementChild.hidden = adopted !== line.dataset.verdict;
  }
}

/* ───────────── 事件卡片 ───────────── */

// 工具仍在执行：所属任务在运行，且还没有收到同一调用的最终返回。每次重绘事件流前重建索引。
let returnedCalls = new Set(), latestOfRun = new Map();
function indexCalls() {
  returnedCalls = new Set();
  latestOfRun = new Map();
  for (const event of state.events) {
    latestOfRun.set(event._run_id, event.id);
    if (event.type === 'tool.result' && event.status !== 'running' && event.meta?.item_id) returnedCalls.add(event._run_id + ':' + event.meta.item_id);
  }
}
function isLive(event) {
  if (event.type !== 'tool.call' && !(event.type === 'tool.result' && event.status === 'running')) return false;
  if (state.runs.find(item => item.runId === event._run_id)?.status !== 'running') return false;
  const id = event.meta?.item_id;
  return id ? !returnedCalls.has(event._run_id + ':' + id) : latestOfRun.get(event._run_id) === event.id;
}

function createEvent(event) {
  const spec = describe(event), { id } = event;
  const time = h('time', { datetime: event._ts, title: new Date(event._ts).toLocaleString('zh-CN') }, clock(event._ts));
  const main = h('div', { class: 'ev-main' }), node = createAvatar(event._engine, 'face node');
  const el = h('li', { class: 'ev', data: { engine: event._engine, role: event._role } }, node.el, main);
  const live = h('span', { class: 'live', hidden: true }, '运行中', h('i'), h('i'), h('i'));
  const title = h('span', { class: 'ev-title' }, spec.title);
  const preview = h('span', { class: 'ev-preview' + (spec.mono ? ' mono' : '') }, spec.preview ?? '');
  const head = [icon(spec.icon), title, live, ...(spec.badges ?? []).filter(Boolean), preview,
    VERDICTS[spec.verdict] && verdictBadge(spec.verdict), ...(spec.extra ?? [])].filter(Boolean);
  let content = null, drawn, faces = [];     // faces：卡片内除轨道节点外的头像，换主题时一并更新

  function draw(report) {
    el.dataset.kind = report ? 'report' : spec.kind;
    el.dataset.tone = report ? toneOf(report.verdict) : spec.tone ?? '';
    content = null;
    faces = [];
    main.replaceChildren();
    if (report?.routes) return main.append(digestCard(event, report, time, faces));
    if (report) {
      const cut = createAvatar(CAST[event._engine] ? event._engine : 'claude', 'cutin');
      faces.push(cut);
      return main.append(reportCard(event, report, time, cut));
    }

    if (spec.message !== undefined) {
      const text = spec.message, long = text.length > 700 || text.split('\n').length > 12;
      content = markdown(text);
      main.append(h('div', { class: 'ev-head' }, ...head, copyButton(text), time), content);
      if (!long) return;
      const body = content, toggle = h('button', { type: 'button', class: 'link ev-more', onclick: () => {
        setExpanded(id, !expandedEventIds.has(id));
        apply();
      } });
      const apply = () => {
        const open = expandedEventIds.has(id);
        body.toggleAttribute('data-clamped', !open);
        setAttr(toggle, 'aria-expanded', open);
        setText(toggle, open ? '收起' : '展开全文');
      };
      apply();
      return main.append(toggle);
    }

    if (spec.body || spec.partial) {
      let panel;
      const button = h('button', { type: 'button', class: 'ev-head', onclick: () => {
        setExpanded(id, !expandedEventIds.has(id));
        apply();
      } }, ...head, time, icon('chevron'));
      const apply = () => {
        const open = expandedEventIds.has(id);
        if (open && !panel) {
          panel = detailPanel(event, spec, full => {
            setText(title, full.title);
            setText(preview, full.preview || firstLine(full.message ?? full.text));
          });
          button.after(panel);
        }
        if (panel) panel.hidden = !open;
        setAttr(button, 'aria-expanded', open);
      };
      main.append(button);
      apply();
    } else main.append(h('div', { class: 'ev-head' }, ...head, time));

    if (spec.text) main.append(h('p', { class: 'ev-text' }, spec.text));
  }

  return { el, update() {
    const report = reportOf(event), signature = JSON.stringify(report);
    if (signature !== drawn) {
      drawn = signature;
      draw(report);
    }
    // 头像表情：任务失败、停止或报错时，Codex 换成降智版。
    node.sync(event.status === 'failed' || event.type === 'error' || (event.type === 'dispatch.finished' && event.status === 'stopped'));
    for (const face of faces) face.sync();
    live.hidden = !isLive(event);
    if (content) updateVerdicts(event, content);
  } };
}
function setExpanded(id, open) {
  if (open) expandedEventIds.add(id);
  else expandedEventIds.delete(id);
}

/* ───────────── 事件流：筛选、增量更新与滚动保持 ───────────── */

function matchesType(event) {
  switch (filter.type) {
    case 'key': return KEY_TYPES.has(event.type);
    case 'message': return event.type === 'agent.message';
    case 'tool': return event.type.startsWith('tool.');
    case 'error': return event.type === 'error' || event.type === 'raw.stderr'
      || (event.type === 'tool.result' && !!event.meta?.is_error)
      || (event.type.endsWith('.finished') && event.status === 'failed');
    default: return true;
  }
}
const matches = event => (!filter.engine || event._engine === filter.engine) && (!filter.role || event._role === filter.role)
  && (!filter.run || [event._run_id, event._pipeline_id || event.meta?.pipeline_id].includes(filter.run)) && matchesType(event);
const filtering = () => Object.values(filter).some(Boolean);

// 先用已加载的事件即时响应，再向服务端拉取该范围的事件。
function setFilter(patch) {
  const before = scopeKey();
  Object.assign(filter, patch);
  unseen = 0;
  if (scopeKey() !== before) {
    windowSize = PAGE;
    void refresh();
  }
  if (!state) return renderFilters();
  renderFilters();
  renderProgress();
  renderStream();
  $('stream-scroll').scrollTop = newestFirst ? 0 : $('stream-scroll').scrollHeight;
}
// 引擎与角色筛选可能与目标任务冲突，选中任务时一并放开。
const focusRun = id => setFilter({ run: id, engine: '', role: '' });

function renderFilters() {
  for (const group of document.querySelectorAll('[data-filter]')) {
    for (const button of group.children) setAttr(button, 'aria-pressed', filter[group.dataset.filter] === button.dataset.value);
  }
  $('filter-reset').hidden = !filtering();
  renderCounts();
  const options = [...state?.pipelines ?? [], ...state?.runs ?? []].sort(byStart).map(item => ({
    running: isRunning(item), value: item.runId ?? item.pipelineId,
    label: '[' + (STATUS[item.status] ?? item.status) + '] ' + (item.runId ? '' : groupName(item) + ' · ') + item.title + ' · ' + clock(item.startedAt).slice(0, -3)
  }));
  const groups = [{ value: '', label: '全部任务' }];
  for (const [label, running] of [['运行中', true], ['历史归档', false]]) {
    const items = options.filter(item => item.running === running);
    if (items.length) groups.push({ label, items });
  }
  // 从流水线阶段选中的较早任务可能还不在列表中。
  if (filter.run && !groups.some(group => group.items?.some(item => item.value === filter.run))) {
    groups.push({ value: filter.run, label: '已选任务 ' + filter.run.slice(0, 8) });
  }
  setOptions($('filter-run'), groups, filter.run);
}

// 各引擎的事件数取自未筛选时已加载的事件；筛选期间服务端只返回该范围，沿用筛选前的计数。
let engineCounts = null;
function renderCounts() {
  if (state && loadedScope === ALL) {
    engineCounts = { '': state.events.length };
    for (const engine of Object.keys(ENGINES)) engineCounts[engine] = state.events.filter(event => event._engine === engine).length;
  }
  for (const button of document.querySelector('[data-filter="engine"]').children) {
    setText(button.querySelector('b'), engineCounts ? number(engineCounts[button.dataset.value]) : '');
    setAttr(button, 'title', engineCounts ? '最近加载的 ' + number(engineCounts['']) + ' 条事件中的数量' : null);
  }
}

let streamKey = '', newestId = '';
// 返回新到达且符合筛选的事件数，「加载更早」补入的旧事件不计入。
function renderStream() {
  const { events, stats } = state;
  const key = [events[0]?.id, events.at(-1)?.id, events.length, newestFirst, skin, ...Object.values(filter),
    ...state.runs.map(run => run.status + (run.verdict ?? ''))].join('|');
  const shown = events.filter(matches);
  let added = 0;
  if (key !== streamKey) {
    streamKey = key;
    if (newestId) {
      const last = events.findIndex(event => event.id === newestId);
      added = events.slice(last + 1).filter(matches).length;
    }
    newestId = events.at(-1)?.id ?? '';
    const ids = new Set(events.map(event => event.id));
    prune(eventCards, ids);
    for (const id of expandedEventIds) if (!ids.has(id)) expandedEventIds.delete(id);
    indexCalls();
    reconcile($('events'), newestFirst ? [...shown].reverse() : shown, eventCards, event => event.id, createEvent);
  }
  // 总数是全部日志的计数，只与未筛选的事件流可比。
  setText($('stream-count'), events.length ? (shown.length < events.length ? number(shown.length) + ' / ' : '') + number(events.length)
    + (loadedScope === ALL && stats.totalEvents > events.length ? '（共 ' + number(stats.totalEvents) + '）' : '') : '');
  renderEmpty(shown.length);
  $('stream-foot').hidden = !older || loadedScope !== scopeKey();
  setText($('foot-text'), '已加载最近 ' + number(events.length) + ' 条');
  return added;
}

function renderEmpty(shown) {
  $('stream-empty').hidden = shown > 0;
  if (shown) return;
  const total = state.stats.totalEvents;
  const loading = total > 0 && (loadedScope !== scopeKey() || !filtering()), filtered = total > 0 && !loading;
  setText($('empty-title'), loading ? '正在读取事件' : filtered ? '没有符合筛选条件的事件' : '还没有事件');
  setText($('empty-text'), loading ? '' : filtered
    ? older ? '已加载的 ' + number(state.events.length) + ' 条事件中没有此类型，可继续加载更早的事件。' : '调整或清除筛选后再查看。'
    : '派发后，思考、工具调用与回复会实时出现在这里。Codex、Claude、Grok、Gemini 从左到右各走一条轨道。');
  $('empty-action').hidden = !filtered;
  setText($('empty-action'), '清除筛选');
}

// 清空按钮在有活跃任务时保留可点击，以便给出原因。
let clearTimer;
function disarmClear() {
  clearTimeout(clearTimer);
  $('clear').removeAttribute('data-armed');
  setText($('clear').querySelector('span'), '清空日志');
}
function renderClear() {
  const reason = !state ? '尚未读取到日志' : isActive() ? '有运行中的任务或流水线，结束后才能清空日志'
    : !state.stats.totalEvents ? '日志已为空' : '';
  setAttr($('clear'), 'aria-disabled', reason ? 'true' : null);
  setAttr($('clear'), 'title', reason || '清空全部事件日志');
  if (reason) disarmClear();
  return reason;
}
async function onClear() {
  const reason = renderClear();
  if (reason) return toast(reason, 'error');
  if (!$('clear').hasAttribute('data-armed')) {
    $('clear').setAttribute('data-armed', '');
    setText($('clear').querySelector('span'), '确认清空？');
    clearTimer = setTimeout(disarmClear, 3000);
    return;
  }
  disarmClear();
  await withBusy($('clear'), async () => {
    await callTool('app_clear_logs');
    expandedEventIds.clear();
    filter.run = '';
    windowSize = PAGE;
    unseen = 0;
    toast('日志已清空');
    await refresh();
  });
}

// 事件流在各种宽度下都有自己的滚动区，页面高度不随事件数增长，宿主也就不会不断撑高 iframe。
const scrollBox = () => $('stream-scroll');
const viewport = () => scrollBox().getBoundingClientRect();
function atLiveEdge() {
  const box = scrollBox(), view = viewport(), list = $('events').getBoundingClientRect();
  return newestFirst ? list.top >= view.top - 4 : list.bottom <= view.bottom + 80 || box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
}
function readingInView(view) {
  const selection = document.getSelection();
  if (selection && !selection.isCollapsed && $('events').contains(selection.anchorNode)) return true;
  for (const id of expandedEventIds) {
    const el = eventCards.get(id)?.el;
    if (!el?.isConnected) continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > view.top && rect.top < view.bottom) return true;
  }
  return false;
}
// 更新前记住视口内第一张卡片，更新后补偿位移。停在最新处时跟随，除非用户正在阅读展开内容。
function keepScroll(update) {
  const view = viewport(), edge = atLiveEdge(), follow = edge && !readingInView(view);
  let anchor, before = 0;
  if (!follow) {
    for (const el of $('events').children) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom <= view.top + 1) continue;
      if (rect.top < view.bottom) { anchor = el; before = rect.top; }
      break;
    }
  }
  const first = !$('events').childElementCount;
  const added = update();
  const box = scrollBox();
  if (anchor?.isConnected) {
    const delta = anchor.getBoundingClientRect().top - before;
    if (Math.abs(delta) > 0.5) box.scrollTop += delta;
  } else if (follow && !newestFirst && added) box.scrollTop = box.scrollHeight;
  unseen = follow || first ? 0 : unseen + added;
  renderFresh();
}
function renderFresh() {
  $('fresh').hidden = !unseen;
  setText($('fresh'), unseen + ' 条新事件');
  $('fresh').dataset.direction = newestFirst ? 'up' : 'down';
}
function toLiveEdge() {
  unseen = 0;
  renderFresh();
  scrollBox().scrollTop = newestFirst ? 0 : scrollBox().scrollHeight;
}
function onScroll() {
  if (unseen && atLiveEdge()) {
    unseen = 0;
    renderFresh();
  }
}
const jump = id => $(id).scrollIntoView({ block: 'start' });

function setupStream() {
  for (const group of document.querySelectorAll('[data-filter]')) {
    group.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (button) setFilter({ [group.dataset.filter]: button.dataset.value });
    });
  }
  const reset = () => setFilter({ engine: '', role: '', type: '', run: '' });
  $('filter-run').addEventListener('change', event => event.target.value ? focusRun(event.target.value) : setFilter({ run: '' }));
  $('filter-reset').addEventListener('click', reset);
  $('empty-action').addEventListener('click', reset);
  $('sort').addEventListener('click', () => {
    newestFirst = !newestFirst;
    setText($('sort').querySelector('span'), newestFirst ? '最新在上' : '最早在上');
    if (state) renderStream();
    toLiveEdge();
  });
  $('clear').addEventListener('click', onClear);
  $('fresh').addEventListener('click', toLiveEdge);
  $('load-more').addEventListener('click', () => withBusy($('load-more'), loadOlder));
  for (const name of ['pipelines', 'runs']) {
    $('archive-' + name + '-more').addEventListener('click', () => {
      expandAll = { ...expandAll, [name]: !expandAll[name] };
      renderProgress();
    });
  }
  $('stream-scroll').addEventListener('scroll', onScroll, { passive: true });
}

/* ───────────── 渲染与轮询 ───────────── */

function render() {
  renderNotice();
  if (!state) return;
  syncSkin();
  renderHeader();
  renderBrief();
  renderQuota();
  renderCast();
  renderConfigWarnings();
  for (const fields of Object.values(configFields)) fields.update();
  renderConfigStatus();
  for (const form of Object.values(taskForms)) form.update();
  pipelineForm.update();
  renderFilters();
  renderClear();
  keepScroll(() => {
    renderProgress();
    return renderStream();
  });
}

function applyState(data) {
  if (!data?.catalog || !data.config || !Array.isArray(data.runs)) throw new Error('服务端返回的状态不完整');
  const first = !state;
  if (!data.stats.totalEvents) filter.run = '';
  // 列表只含最近的任务，所选的较早任务需要保留，否则卡片与筛选项会消失。
  const selected = item => filter.run && [item.runId, item.pipelineId].includes(filter.run);
  const list = (key, id) => [...new Map([...(state?.[key] ?? []).filter(selected), ...data[key] ?? []]
    .map(item => [item[id], item])).values()];
  state = { ...state, ...data, events: visibleEvents(data.events ?? state?.events ?? []), configWarnings: data.configWarnings ?? [],
    runs: list('runs', 'runId'), pipelines: list('pipelines', 'pipelineId') };
  motion.observe(state.runs);
  if (sawFinish(state.runs)) usageFeed.touch();     // 任务结束后用量才入账
  if (first) syncConfigForm();
  else followConfig();
  render();
}

// 服务端按条数与体积双重截断，返回条数不足也可能还有更早的事件，因此用单条查询确认。
const hasEarlier = async (query, id) => !!id
  && (await callTool('app_get_state', { ...query, beforeEventId: id, limit: 1 })).events.length > 0;

// 最新一页与已加载的事件首尾相接时合并，保留用户加载过的更早事件；接不上则只用最新一页，避免中间缺口。
function mergeEvents(loaded, latest) {
  const overlap = loaded.findIndex(event => event.id === latest[0]?.id);
  return (overlap > 0 ? [...loaded.slice(0, overlap), ...latest] : latest).slice(-windowSize);
}

async function pullState() {
  const query = scope(), key = scopeKey(), scoped = key !== ALL, epoch = configEpoch, quotaAt = quotaEpoch;
  const [data, overview] = await Promise.all([
    callTool('app_get_state', { ...query, limit: PAGE }),
    // 筛选也会缩小任务与流水线列表，进度区与下拉框另取一份不带事件的全量快照。
    scoped ? callTool('app_get_state', { limit: 0 }) : null
  ]);
  const swapped = key !== loadedScope;
  const earlier = scoped && swapped && await hasEarlier(query, data.events[0]?.id);
  // 期间切换了筛选，丢弃结果，由 refresh 按新范围重取。
  if (stopped || key !== scopeKey()) return;
  loadError = '';
  if (query.runId && !query.engine && !query.role && !data.runs.length && !data.pipelines.length) {
    filter.run = '';      // 所选任务已不在日志中
    return;
  }

  const loaded = loadedScope === key ? state.events : [], events = mergeEvents(loaded, visibleEvents(data.events));
  if (!scoped) older = data.stats.totalEvents > events.length;
  else if (swapped) older = earlier;
  // 日志只追加，首条事件变化说明窗口已前移。
  else older = events.length > 0 && (older || (loaded.length > 0 && events[0].id !== loaded[0].id));
  loadedScope = key;
  if (swapped) newestId = '';

  const next = { ...data, ...overview, events };
  if (query.runId) {
    next.runs = [...data.runs, ...overview.runs];
    next.pipelines = [...data.pipelines, ...overview.pipelines];
  }
  if (configSaving || epoch !== configEpoch) Object.assign(next, { config: state.config, configWarnings: state.configWarnings });
  // 手动刷新期间发出的读取可能带回更早的额度。
  if (quotaAt !== quotaEpoch) next.quota = state.quota;
  applyState(next);
  if (swapped) $('stream-scroll').scrollTop = newestFirst ? 0 : $('stream-scroll').scrollHeight;
}

async function loadOlder() {
  const query = scope(), key = scopeKey(), id = state?.events[0]?.id;
  if (!id || loadedScope !== key) return;
  windowSize += PAGE;     // 先放宽窗口，避免请求期间的轮询移走首条事件
  const { events } = await callTool('app_get_state', { ...query, beforeEventId: id, limit: PAGE });
  const earlier = await hasEarlier(query, events[0]?.id);
  if (key !== scopeKey() || key !== loadedScope || state.events[0]?.id !== id) return;
  state.events = [...visibleEvents(events), ...state.events];
  older = earlier;
  keepScroll(renderStream);
}

let timer, ticker, inflight = null, again = false;
function stopPolling() {
  stopped = true;
  clearTimeout(timer);
  clearInterval(ticker);
  usageFeed.stop();
}
function schedule() {
  clearTimeout(timer);
  if (stopped || !connected || document.hidden) return;
  const reading = state?.quota && Object.keys(ENGINES).some(engine => state.quota[engine] && quotaReading(engine, state.quota[engine]));
  timer = setTimeout(refresh, !loadError && (isActive() || reading) ? POLL_ACTIVE : POLL_IDLE);
}
// 同一时刻只有一轮状态读取；期间的刷新请求合并为紧随其后的一轮。
function refresh() {
  if (!connected || stopped) return Promise.resolve();
  if (inflight) {
    again = true;
    return inflight;
  }
  clearTimeout(timer);
  inflight = (async () => {
    do {
      again = false;
      const key = scopeKey();
      try {
        await pullState();
      } catch (error) {
        console.error(error);
        loadError = error.message || String(error);
        renderNotice();
        again = false;
      }
      if (key !== scopeKey()) again = true;
    } while (again && !stopped);
  })().finally(() => {
    inflight = null;
    schedule();
  });
  return inflight;
}

function tick() {
  if (document.hidden) return;
  for (const el of document.querySelectorAll('[data-since]')) setText(el, liveDuration(el.dataset.since));
  for (const update of countdowns) update();
  refreshStaleUsage();
  renderQuotaSummary();
  renderCast();
}

/* ───────────── 宿主连接 ───────────── */

// 两套主题各自固定明暗与配色，不采用宿主的主题与样式变量，只处理安全区。
function applyHost(context) {
  for (const [side, value] of Object.entries(context?.safeAreaInsets ?? {})) {
    document.documentElement.style.setProperty('--safe-' + side, (value || 0) + 'px');
  }
}

app.ontoolresult = result => {
  try {
    const data = { ...parseResult(result) };
    // open_dual_forge 的快照不含事件，保留已加载的事件流。
    if (!data.events?.length && data.stats?.totalEvents) delete data.events;
    applyState(data);
  } catch (error) {
    loadError = error.message;
    renderNotice();
  }
};
app.onhostcontextchanged = applyHost;
function releaseActors() {
  for (const { actors } of Object.values(portraits)) actors.destroy();
}
app.onteardown = async () => {
  stopPolling();
  releaseActors();
  return {};
};
app.onerror = error => console.error(error);

async function connect() {
  if (!hosted) return unlinked(new Error('未在 MCP 宿主中打开，无法读取动画素材'));
  try {
    if (!desktop) await app.connect();
    connected = true;
    linked();
    for (const { actors } of Object.values(portraits)) actors.retry();     // 上次连接失败时改用静态立绘的，重新加载
    loadError = '';
    applyHost(desktop ? desktop.getHostContext?.() ?? { theme: 'dark' } : app.getHostContext());
    desktop?.onThemeChange?.(applyHost);
    void usageFeed.load();
    await refresh();
  } catch (error) {
    if (!connected) {
      unlinked(error);
      awaitLink();
    }
    console.error(error);
    loadError = error.message || String(error);
    renderNotice();
  }
}

function setup() {
  setupFaces();
  setupConfig();
  setupBrief();
  setupQuota();
  setupUsage();
  $('skins').addEventListener('change', event => chooseSkin(event.target.value));
  applySkin(skin);
  setupTabs($('dispatch').querySelector('.tabs'), (tab, active) => { $(tab.getAttribute('aria-controls')).hidden = !active; });
  for (const role of Object.keys(ROLES)) taskForms[role] = createTaskForm(role);
  pipelineForm = createPipelineForm();
  setupStream();
  renderFilters();
  renderClear();
  renderNotice();
  if (!hosted) {
    setText($('empty-title'), '未连接');
    setText($('empty-text'), '在宿主中打开后，事件会显示在这里。');
    for (const engine of Object.keys(ENGINES)) setText(refs($('engine-' + engine)).status, '未连接');
  }
  $('refresh').addEventListener('click', () => withBusy($('refresh'), () => {
    if (!connected) return connect();
    usageFeed.touch();
    return refresh();
  }));
  $('notice-retry').addEventListener('click', () => withBusy($('notice-retry'), () => connected ? refresh() : connect()));
  $('metric-active').addEventListener('click', () => jump('progress'));
  $('metric-runs').addEventListener('click', () => jump('progress'));
  $('metric-events').addEventListener('click', () => jump('stream'));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else {
      tick();
      void refresh();
    }
  });
  window.addEventListener('pagehide', event => { if (!event.persisted) releaseActors(); });
  ticker = setInterval(tick, 1000);
}

setup();
void connect();
