// 面板交互测试的环境：在最小 DOM 中运行完整的 src/app.js 与 src/panel.html，服务端由内存中的假实现代替，不需要浏览器。
// 只实现面板用到的 DOM 接口，不计算布局与样式，视觉效果仍需在浏览器中验收。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { build } from 'esbuild';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const ENGINES = ['codex', 'claude', 'grok', 'gemini'];

/* ───────────── 最小 DOM ───────────── */

const VOID = new Set(['input', 'br', 'img', 'meta', 'link', 'hr']);
const kebab = name => 'data-' + name.replace(/[A-Z]/g, char => '-' + char.toLowerCase());
const camel = name => name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase());

class Text {
  constructor(data) { this.data = String(data); this.parentNode = null; }
  get textContent() { return this.data; }
  cloneNode() { return new Text(this.data); }
  remove() { detach(this); }
}
function detach(node) {
  const list = node.parentNode?.childNodes;
  if (list) list.splice(list.indexOf(node), 1);
  node.parentNode = null;
}

// 选择器只支持空格分隔的后代关系，每一段由标签、#id、.class 与 [属性="值"] 组成。
const parsed = new Map();
function parseSelector(selector) {
  if (!parsed.has(selector)) {
    parsed.set(selector, selector.trim().split(/\s+(?![^[]*\])/).map(part => {
      const rest = part.replace(/^[a-z][\w-]*|[#.][\w-]+|\[[\w-]+(?:="[^"]*")?\]/gi, '');
      assert.equal(rest, '', '测试用的 DOM 不支持选择器 ' + selector);
      return { tag: /^[a-z][\w-]*/i.exec(part)?.[0], id: /#([\w-]+)/.exec(part.replace(/\[.*?\]/g, ''))?.[1],
        classes: [...part.replace(/\[.*?\]/g, '').matchAll(/\.([\w-]+)/g)].map(match => match[1]),
        attrs: [...part.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].map(match => [match[1], match[2]]) };
    }));
  }
  return parsed.get(selector);
}
const fits = (el, { tag, id, classes, attrs }) => (!tag || el.localName === tag) && (!id || el.id === id)
  && classes.every(name => el.classList.contains(name))
  && attrs.every(([name, value]) => el.hasAttribute(name) && (value === undefined || el.getAttribute(name) === value));

class Element {
  constructor(document, localName, namespaceURI = 'html') {
    Object.assign(this, { ownerDocument: document, localName, namespaceURI, childNodes: [], parentNode: null, attributes: new Map(), listeners: new Map() });
    this.props = new Map();
    this.styles = new Map();
    this.style = { setProperty: (name, value) => this.styles.set(name, String(value)), getPropertyValue: name => this.styles.get(name) ?? '', removeProperty: name => this.styles.delete(name) };
    this.dataset = new Proxy({}, {
      get: (_, name) => typeof name === 'string' ? this.getAttribute(kebab(name)) ?? undefined : undefined,
      set: (_, name, value) => { this.setAttribute(kebab(name), value); return true; },
      has: (_, name) => this.hasAttribute(kebab(name)),
      deleteProperty: (_, name) => { this.removeAttribute(kebab(name)); return true; },
      ownKeys: () => [...this.attributes.keys()].filter(name => name.startsWith('data-')).map(camel),
      getOwnPropertyDescriptor: (_, name) => this.hasAttribute(kebab(name)) ? { value: this.dataset[name], enumerable: true, configurable: true } : undefined
    });
    const names = () => (this.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
    const write = list => this.setAttribute('class', list.join(' '));
    this.classList = { contains: name => names().includes(name), add: (...list) => write([...new Set([...names(), ...list])]),
      remove: (...list) => write(names().filter(name => !list.includes(name))) };
    if (localName === 'template') this.content = new Element(document, '#fragment');
    this.scrollTop = this.scrollHeight = this.clientHeight = this.offsetWidth = 0;
  }

  // 属性
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.reflect(name, () => this.attributes.delete(name)); }
  setAttribute(name, value) { this.reflect(name, () => this.attributes.set(name, String(value))); }
  toggleAttribute(name, on = !this.hasAttribute(name)) {
    if (on !== this.hasAttribute(name)) on ? this.setAttribute(name, '') : this.removeAttribute(name);
    return on;
  }
  // details 的 toggle 事件与浏览器一样异步触发。
  reflect(name, apply) {
    const before = this.hasAttribute(name);
    apply();
    if (name === 'open' && this.localName === 'details' && before !== this.hasAttribute(name)) queueMicrotask(() => this.fire('toggle', { bubbles: false }));
  }
  get id() { return this.getAttribute('id') ?? ''; }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value) { this.setAttribute('class', value); }

  // 表单
  get type() { return this.getAttribute('type') ?? ''; }
  get options() { return this.querySelectorAll('option'); }
  get checked() { return this.props.get('checked') ?? this.hasAttribute('checked'); }
  set checked(value) { this.props.set('checked', !!value); }
  get value() {
    if (this.localName !== 'select') return this.props.get('value') ?? (this.localName === 'textarea' ? this.textContent : this.getAttribute('value') ?? '');
    // 与浏览器一致：选项里没有这个值时读到空字符串，界面显示为空白。
    const values = this.options.map(option => option.getAttribute('value')), chosen = this.props.get('value');
    return chosen === undefined ? values[0] ?? '' : values.includes(chosen) ? chosen : '';
  }
  set value(value) { this.props.set('value', String(value)); }

  // 节点树
  get children() { return this.childNodes.filter(node => node instanceof Element); }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] ?? null; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  get nextElementSibling() { const list = this.parentNode?.children ?? []; return list[list.indexOf(this) + 1] ?? null; }
  get parentElement() { return this.parentNode; }
  get isConnected() { return this.ownerDocument.documentElement.contains(this); }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(...String(value) ? [String(value)] : []); }
  insert(index, nodes) {
    for (const item of nodes) {
      for (const node of item?.localName === '#fragment' ? [...item.childNodes] : [item instanceof Element || item instanceof Text ? item : new Text(item)]) {
        if (node.parentNode === this && this.childNodes.indexOf(node) < index) index--;
        detach(node);
        node.parentNode = this;
        this.childNodes.splice(index++, 0, node);
      }
    }
  }
  append(...nodes) { this.insert(this.childNodes.length, nodes); }
  prepend(...nodes) { this.insert(0, nodes); }
  before(...nodes) { this.parentNode.insert(this.parentNode.childNodes.indexOf(this), nodes); }
  after(...nodes) { this.parentNode.insert(this.parentNode.childNodes.indexOf(this) + 1, nodes); }
  insertBefore(node, next) { next ? next.before(node) : this.append(node); }
  replaceWith(...nodes) { this.before(...nodes); this.remove(); }
  replaceChildren(...nodes) {
    for (const node of [...this.childNodes]) detach(node);
    if (this.localName === 'select') this.props.delete('value');     // 选项重建后默认选中第一项
    this.append(...nodes);
  }
  remove() { detach(this); }
  contains(node) { for (; node; node = node.parentNode) if (node === this) return true; return false; }
  cloneNode(deep) {
    const copy = new Element(this.ownerDocument, this.localName, this.namespaceURI);
    for (const [name, value] of this.attributes) copy.attributes.set(name, value);
    if (deep) copy.append(...this.childNodes.map(node => node.cloneNode(true)));
    return copy;
  }
  matches(selector) {
    const parts = parseSelector(selector);
    if (!fits(this, parts.at(-1))) return false;
    let index = parts.length - 2;
    for (let el = this.parentNode; el && index >= 0; el = el.parentNode) if (fits(el, parts[index])) index--;
    return index < 0;
  }
  closest(selector) { for (let el = this; el; el = el.parentNode) if (el.matches(selector)) return el; return null; }
  *descendants() { for (const child of this.children) { yield child; yield* child.descendants(); } }
  querySelectorAll(selector) { return [...this.descendants()].filter(el => el.matches(selector)); }
  querySelector(selector) { for (const el of this.descendants()) if (el.matches(selector)) return el; return null; }

  // 事件与交互
  addEventListener(type, run, { once } = {}) { this.listeners.set(type, [...this.listeners.get(type) ?? [], { run, once }]); }
  removeEventListener(type, run) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter(item => item.run !== run)); }
  fire(type, { bubbles = true, ...init } = {}) {
    const event = { type, target: this, detail: 0, preventDefault() {}, ...init };
    for (let el = this; el; el = bubbles ? el.parentNode : null) {
      for (const item of [...el.listeners.get(type) ?? []]) {
        if (item.once) el.removeEventListener(type, item.run);
        item.run.call(el, event);
      }
    }
  }
  click(init) {
    if (this.localName !== 'input') return this.fire('click', init);
    this.checked = this.type === 'radio' || !this.checked;
    if (this.type === 'radio') {
      for (const other of this.ownerDocument.querySelectorAll('input[type="radio"]')) if (other !== this && other.name === this.name) other.checked = false;
    }
    this.fire('change');
  }
  focus() {
    if (this.ownerDocument.activeElement === this) return;
    this.ownerDocument.activeElement?.blur();
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement !== this) return;
    this.ownerDocument.activeElement = null;
    this.fire('blur', { bubbles: false });
  }
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 }; }
  getAnimations() { return []; }
  animate() { return {}; }
}
for (const name of ['hidden', 'disabled', 'open']) {
  Object.defineProperty(Element.prototype, name, { get() { return this.hasAttribute(name); }, set(on) { this.toggleAttribute(name, !!on); } });
}
for (const name of ['src', 'alt', 'name']) {
  Object.defineProperty(Element.prototype, name, { get() { return this.getAttribute(name) ?? ''; }, set(value) { this.setAttribute(name, value); } });
}

function parseHTML(document, html) {
  const root = document.documentElement, stack = [root];
  const inside = el => el.localName === 'template' ? el.content : el;
  const decode = text => text.replace(/&(lt|gt|quot|nbsp|amp);/g, (_, name) => ({ lt: '<', gt: '>', quot: '"', nbsp: '\u00a0', amp: '&' })[name]);
  for (const [token, close, open, attrs, end] of html.matchAll(/<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([\w-]+)>|<([\w-]+)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|[^<]+/gi)) {
    if (close) {
      if (close === 'html') continue;
      assert.equal(stack.pop().localName, close, 'panel.html 的标签没有正确闭合');
    } else if (open) {
      const el = open === 'html' ? root : new Element(document, open, open === 'svg' || stack.at(-1).namespaceURI === 'svg' ? 'svg' : 'html');
      for (const [, name, value] of attrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) el.setAttribute(name, decode(value ?? ''));
      if (el === root) continue;
      inside(stack.at(-1)).append(el);
      if (!end && !VOID.has(open)) stack.push(el);
    } else if (!token.startsWith('<')) inside(stack.at(-1)).append(decode(token));
  }
  assert.equal(stack.length, 1, 'panel.html 的标签没有全部闭合');
}
function createDocument(html) {
  const document = { hidden: false, activeElement: null, timeline: { currentTime: 0 }, getSelection: () => null, addEventListener() {}, removeEventListener() {} };
  document.documentElement = new Element(document, 'html');
  Object.assign(document, {
    createElement: name => new Element(document, name), createElementNS: (space, name) => new Element(document, name, space), createTextNode: data => new Text(data),
    querySelector: selector => document.documentElement.querySelector(selector), querySelectorAll: selector => document.documentElement.querySelectorAll(selector),
    getElementById: id => document.querySelector('#' + id)
  });
  parseHTML(document, html);
  document.body = document.querySelector('body');
  return document;
}

/* ───────────── 面板与假服务端 ───────────── */

let bundled;
const bundle = () => bundled ??= build({
  entryPoints: [src + 'app.js'], bundle: true, write: false, format: 'iife', target: 'es2022', logLevel: 'silent',
  plugins: [{ name: 'panel', setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ path, importer }) => path === '@modelcontextprotocol/ext-apps' ? { path, namespace: 'stub' }
      : { path: resolve(importer ? dirname(importer) : '', path), namespace: 'local' });
    builder.onLoad({ filter: /.*/, namespace: 'local' }, ({ path }) => ({ contents: readFileSync(path, 'utf8'), loader: path.endsWith('.json') ? 'json' : 'js' }));
    builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export class App {}' }));
  } }]
}).then(result => result.outputFiles[0].text);

const efforts = ['low', 'medium', 'high', 'xhigh'].map(id => ({ id, label: id }));
export const models = (...ids) => ids.map(id => ({ id, name: id }));
export const snapshot = () => ({
  catalog: {
    codex: { available: true, binary: 'C:\\path\\to\\codex.exe', version: '1.0', models: ['gpt-a', 'gpt-b'].map(id => ({ id, name: id, defaultEffort: 'high', efforts: ['low', 'medium', 'high'] })) },
    claude: { available: true, binary: 'C:\\path\\to\\claude.exe', version: '1.0', models: models('opus', 'sonnet'), efforts },
    grok: { available: true, binary: 'C:\\path\\to\\grok.exe', version: '1.0', models: models('grok-a', 'grok-b'), efforts },
    gemini: { available: true, binary: 'C:\\path\\to\\agy.exe', version: '1.0', models: models('gemini-a', 'gemini-b'), efforts }
  },
  config: {
    codex: { model: 'gpt-a', effort: 'high', sandbox: 'danger-full-access' },
    claudeFrontend: { model: 'opus', effort: 'xhigh', permissionMode: 'bypassPermissions' },
    claudeReview: { model: 'opus', effort: 'xhigh', permissionMode: 'plan' },
    grok: { model: 'grok-a', effort: 'high', permissionMode: 'acceptEdits' },
    gemini: { model: 'gemini-a', effort: 'high', permissionMode: 'auto' },
    review: { engines: ['claude'], parallelTracks: false, trackPreset: '2-track', scope: 'incremental' },
    ui: { theme: 'ai-portrait' }, defaultCwd: 'C:\\path\\to\\project'
  },
  configWarnings: [], quota: null, runs: [], pipelines: [], events: [],
  stats: { activeRunCount: 0, totalRuns: 0, totalEvents: 0 }, updatedAt: '2026-12-28T00:00:00Z'
});

// server 是服务端的当前状态，测试可直接修改来模拟外部更新；调用 refresh() 相当于下一次轮询。
export async function openPanel(change = () => {}) {
  const server = snapshot(), calls = [], errors = [];
  change(server);
  const merge = patch => {
    for (const [key, value] of Object.entries(patch)) server.config[key] = typeof value === 'object' ? { ...server.config[key], ...value } : value;
  };
  // 与 lib/config.mjs 的规则一致：先比较预期旧值，再校验模型与推理度，有告警时必须显式修复。
  function update({ expected, repair, ...patch }) {
    const reject = (code, message) => {
      throw Object.assign(new Error(message), { code, config: server.config, configWarnings: server.configWarnings });
    };
    for (const [key, value] of Object.entries(patch)) {
      for (const field of key === 'defaultCwd' ? [''] : Object.keys(value)) {
        const [was, now] = [expected, server.config].map(config => field ? config?.[key]?.[field] : config?.[key]);
        if (expected && !isDeepStrictEqual(was, now)) reject('CONFIG_CONFLICT', '配置冲突，' + key + (field && '.' + field) + ' 的当前值与预期不符');
      }
    }
    const codex = { ...server.config.codex, ...patch.codex }, efforts = server.catalog.codex.models.find(model => model.id === codex.model)?.efforts;
    if (patch.codex && efforts && !efforts.includes(codex.effort)) throw new Error('无效的 Codex effort，' + codex.model + ' 支持 ' + efforts.join('、'));
    if (server.configWarnings.length && !repair) reject('CONFIG_REPAIR_REQUIRED', '配置存在未确认的告警，请检查后使用 repair: true 显式修复');
    merge(patch);
    server.configWarnings = [];
    return { config: server.config };
  }
  const tools = {
    app_get_state: () => server, app_update_config: update,
    app_dispatch_task: () => ({ runId: 'run-1' }), app_dispatch_pipeline: () => ({ pipelineId: 'pipeline-1' })
  };
  const document = createDocument(readFileSync(src + 'panel.html', 'utf8')), storage = new Map([['dual-forge:fold:analytics', 'closed']]);
  const window = {
    document, addEventListener() {}, localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    __DUAL_FORGE_ASSETS__: Object.fromEntries(['gpt', 'claude', 'grok', 'gemini'].flatMap(name => [name + '-portrait', name + '-chibi']).concat('gpt-chibi-derp').map(key => [key, 'data:image/png;base64,'])),
    dualForgeDesktop: { async callTool(name, args) {
      calls.push([name, structuredClone(args)]);
      const reply = tools[name] ?? assert.fail('没有准备工具 ' + name);
      try { return { structuredContent: structuredClone(await reply(args)) }; }
      catch (error) {
        // 与 server.mjs 相同：只有附带最新配置的错误才有 structuredContent。
        const { code, config, configWarnings } = error;
        return { isError: true, content: [{ type: 'text', text: error.message }], ...config && { structuredContent: structuredClone({ code, config, configWarnings }) } };
      }
    } }
  };
  window.parent = window;
  class Observer { observe() {} disconnect() {} }
  const globals = {
    window, document, localStorage: window.localStorage, navigator: { userAgent: 'Windows' }, matchMedia: () => ({ matches: false }),
    ResizeObserver: Observer, IntersectionObserver: Observer, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    getComputedStyle: () => ({ transform: 'none' }), DOMMatrix: class { multiply() { return this; } },
    // 不自动轮询，由测试决定何时刷新。
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    console: { error: error => errors.push(error), warn() {}, log() {} }
  };
  new Function(...Object.keys(globals), await bundle())(...Object.values(globals));

  const $ = id => document.getElementById(id), settle = () => new Promise(done => setImmediate(done));
  const find = (scope, selector) => (typeof scope === 'string' ? $(scope) : scope).querySelector(selector) ?? assert.fail('找不到 ' + scope + ' ' + selector);
  const panel = {
    server, tools, calls, $, find, settle,
    text: id => $(id).textContent,
    // 取出某个工具收到的参数。
    sent: name => calls.filter(call => call[0] === name).map(call => call[1]),
    field: (host, name) => find(host, '[data-f="' + name + '"]'),
    config: (section, name) => find($('config'), '[data-config="' + section + '"] [data-f="' + name + '"]'),
    // 按用户的操作修改控件：焦点先移到下拉框，且只能选现有选项。
    choose(select, value) {
      select.focus();
      assert.ok(select.options.some(option => option.getAttribute('value') === value), '没有选项 ' + value);
      select.value = value;
      select.fire('change');
    },
    type(input, value) { input.value = value; input.fire('input'); },
    async click(target, init) { (typeof target === 'string' ? $(target) : target).click(init); await settle(); },
    async refresh() { await panel.click('refresh'); assert.deepEqual(errors, []); },
    summary: section => find(document.documentElement, '.engine-card[data-card="' + section + '"] .card-now')
  };
  await settle();
  assert.deepEqual(errors, []);
  assert.deepEqual(ENGINES.map(engine => $('engine-' + engine).dataset.state), ENGINES.map(engine => server.catalog[engine].available ? 'online' : 'offline'), '面板没有读到首份状态');
  return panel;
}
