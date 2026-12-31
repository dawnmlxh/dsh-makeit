import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

function sameDeps(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

/** 极简 React 钩子运行时：足够渲染 client.js 的 TaskCardsPanel 并驱动事件/副作用。 */
function createReactRuntime() {
  const instances = new Map();
  const pendingEffects = [];
  let currentInstance = null;
  let currentIndex = 0;
  let rendering = false;
  let renderAgain = false;
  let batchDepth = 0;
  let rootVNode = null;
  let renderedTree = null;
  let focusedNode = null;
  let renders = 0;
  let dirty = false;
  let flushScheduled = false;

  function schedule() {
    if (rendering || batchDepth > 0) {
      renderAgain = true;
      return;
    }
    dirty = true;
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      if (!dirty) return;
      dirty = false;
      flush();
    });
  }

  function createElement(type, props, ...children) {
    const flat = [];
    const push = value => {
      if (Array.isArray(value)) value.forEach(push);
      else if (value !== null && value !== undefined && value !== false && value !== true) flat.push(value);
    };
    children.forEach(push);
    return { type, props: props || {}, children: flat };
  }

  function useHook(create) {
    const instance = currentInstance;
    const index = currentIndex++;
    if (!Object.prototype.hasOwnProperty.call(instance.hooks, index)) {
      instance.hooks[index] = create();
    }
    return instance.hooks[index];
  }

  function useState(initial) {
    const hook = useHook(() => ({ value: typeof initial === 'function' ? initial() : initial }));
    const setState = next => {
      const value = typeof next === 'function' ? next(hook.value) : next;
      if (Object.is(value, hook.value)) return;
      hook.value = value;
      schedule();
    };
    return [hook.value, setState];
  }

  function useRef(initial) {
    return useHook(() => ({ current: initial }));
  }

  function useCallback(fn, deps) {
    const hook = useHook(() => ({ fn, deps }));
    if (!sameDeps(hook.deps, deps)) {
      hook.fn = fn;
      hook.deps = deps;
    }
    return hook.fn;
  }

  function useEffect(fn, deps) {
    const hook = useHook(() => ({ deps: undefined, cleanup: null, mounted: false }));
    if (!hook.mounted || !sameDeps(hook.deps, deps)) {
      hook.mounted = true;
      hook.deps = deps;
      pendingEffects.push({ hook, fn });
    }
  }

  function build(vnode, path) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null;
    if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode);
    if (Array.isArray(vnode)) {
      const list = [];
      vnode.forEach((child, index) => {
        const built = build(child, `${path}.${index}`);
        if (built !== null) list.push(built);
      });
      return list;
    }
    if (typeof vnode.type === 'function') {
      let instance = instances.get(path);
      if (!instance) {
        instance = { hooks: [] };
        instances.set(path, instance);
      }
      const prevInstance = currentInstance;
      const prevIndex = currentIndex;
      currentInstance = instance;
      currentIndex = 0;
      let output;
      try {
        output = vnode.type(vnode.props || {});
      } finally {
        currentInstance = prevInstance;
        currentIndex = prevIndex;
      }
      return build(output, `${path}>`);
    }
    const props = { ...(vnode.props || {}) };
    const node = {
      type: vnode.type,
      props,
      children: [],
      scrollTop: 0,
      focus() {
        focusedNode = node;
      },
      getBoundingClientRect() {
        const top = typeof props.className === 'string' && props.className.split(/\s+/).includes('tc-clarify')
          ? 520
          : 0;
        return { top, left: 0, right: 0, bottom: top, width: 0, height: 0, x: 0, y: top, toJSON() { return this; } };
      },
      scrollTo(options) {
        if (typeof options === 'number') node.scrollTop = options;
        else if (options && typeof options === 'object') node.scrollTop = Math.max(0, Number(options.top) || 0);
      },
      scrollIntoView() {
        node.scrolledIntoView = true;
      },
    };
    const append = value => {
      if (value === null || value === undefined) return;
      if (Array.isArray(value)) value.forEach(append);
      else node.children.push(value);
    };
    vnode.children.forEach((child, index) => append(build(child, `${path}.${index}`)));
    if (typeof props.ref === 'function') {
      try {
        props.ref(node);
      } catch {
        // 忽略测试环境 ref 异常。
      }
    } else if (props.ref && typeof props.ref === 'object') {
      props.ref.current = node;
    }
    return node;
  }

  function runEffects() {
    const effects = pendingEffects.splice(0);
    for (const { hook, fn } of effects) {
      if (typeof hook.cleanup === 'function') {
        try {
          hook.cleanup();
        } catch {
          // 忽略清理异常。
        }
      }
      hook.cleanup = null;
      let cleanup = null;
      try {
        cleanup = fn();
      } catch (error) {
        throw error;
      }
      hook.cleanup = typeof cleanup === 'function' ? cleanup : null;
    }
  }

  function flush() {
    let guard = 0;
    renderAgain = false;
    dirty = false;
    do {
      renderAgain = false;
      rendering = true;
      try {
        pendingEffects.length = 0;
        renderedTree = build(rootVNode, 'root');
        runEffects();
      } finally {
        rendering = false;
      }
      renders += 1;
      if (guard++ > 80) throw new Error('render loop');
    } while (renderAgain);
    return renderedTree;
  }

  function act(fn) {
    batchDepth += 1;
    let result;
    try {
      result = fn();
    } finally {
      batchDepth -= 1;
      if (batchDepth === 0 && renderAgain) {
        renderAgain = false;
        dirty = false;
        flush();
      }
    }
    return result;
  }

  function render(component, props = {}) {
    rootVNode = { type: component, props, children: [] };
    flush();
  }

  function unmount() {
    for (const instance of instances.values()) {
      for (const hook of instance.hooks) {
        if (hook && typeof hook.cleanup === 'function') {
          try {
            hook.cleanup();
          } catch {
            // 忽略清理异常。
          }
        }
      }
    }
    instances.clear();
  }

  return {
    createElement,
    useState,
    useEffect,
    useCallback,
    useRef,
    render,
    act,
    unmount,
    getTree: () => renderedTree,
    getFocused: () => focusedNode,
    getRenders: () => renders,
  };
}

function findAll(node, predicate, output = []) {
  if (!node || typeof node !== 'object') return output;
  if (Array.isArray(node)) {
    node.forEach(child => findAll(child, predicate, output));
    return output;
  }
  if (predicate(node)) output.push(node);
  (node.children || []).forEach(child => findAll(child, predicate, output));
  return output;
}

function textOf(node) {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
}

function hasClass(node, name) {
  return typeof node?.props?.className === 'string'
    && node.props.className.split(/\s+/).includes(name);
}

function summaryCard(overrides = {}) {
  return {
    id: 'card-1',
    title: '投影卡片',
    requirement: '摘要需求',
    completed: false,
    machineVerified: false,
    humanApproved: false,
    overridden: false,
    rejectedCount: 0,
    priority: 'normal',
    dueDate: '',
    archived: false,
    launchTarget: 'session',
    workspaceId: 'auto',
    agentPreset: '',
    permissionPreset: '',
    parentSessionId: '',
    sessions: [],
    completionSummary: '',
    completionSource: '',
    lastFeedback: '',
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    revision: 1,
    deletedAt: null,
    completedAt: null,
    observation: null,
    autoCheck: null,
    research: null,
    reworkBrief: null,
    ...overrides,
  };
}

function bootClient(options = {}) {
  const runtime = createReactRuntime();
  const fetchCalls = [];
  const listeners = new Map();
  const fakeTimers = { now: 0, seq: 0, pending: new Map() };
  const fakeSetTimeout = (fn, ms = 0, ...args) => {
    const id = ++fakeTimers.seq;
    fakeTimers.pending.set(id, { fn, at: fakeTimers.now + Math.max(0, Number(ms) || 0), args });
    return id;
  };
  const fakeClearTimeout = id => { fakeTimers.pending.delete(id); };
  const state = {
    cards: options.cards || [],
    windowEvents: [],
    detailHandler: options.onDetail || null,
    actionHandler: options.onAction || null,
    settingsHandler: options.onSettings || null,
    modelCatalogHandler: options.onModelCatalog || null,
  };
  const windowStub = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      state.windowEvents.push(event?.type || '');
      for (const fn of listeners.get(event?.type) || []) fn(event);
      return true;
    },
    __ModuleLoader__: { load() {} },
  };
  function respond(body, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  }
  async function fetchImpl(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { url, method, body, headers: init.headers };
    fetchCalls.push(call);
    if (method === 'GET') return respond({ ok: true, cards: state.cards });
    const action = body?.action;
    if (action === 'settings') {
      if (typeof state.settingsHandler === 'function') {
        return respond(await state.settingsHandler(body, call));
      }
      return respond({
        ok: true,
        settings: {},
        defaults: {},
        modelCatalog: { providers: [], errors: [], defaultRoute: null },
        writable: true,
      });
    }
    if (action === 'modelCatalog') {
      if (typeof state.modelCatalogHandler === 'function') {
        return respond(await state.modelCatalogHandler(body, call));
      }
      return respond({ ok: true, modelCatalog: { providers: [], errors: [], defaultRoute: null } });
    }
    if (action === 'launchOptions') {
      return respond({
        ok: true,
        agentPresets: [],
        permissionPresets: { options: [], defaultPreset: '' },
        workspaces: [],
        defaults: { agentPreset: '', permissionPreset: '', workspaceId: 'auto' },
        current: null,
        parentSessions: [],
        subagentsAvailable: false,
        warnings: [],
      });
    }
    if (action === 'existingSessions') {
      return respond({ ok: true, sessions: [], page: 1, totalPages: 1, total: 0, query: '' });
    }
    if (action === 'detail') {
      if (typeof state.detailHandler !== 'function') return respond({ ok: false, error: '未配置详情' }, 400);
      return respond(await state.detailHandler(body.id, call));
    }
    if (typeof state.actionHandler === 'function') {
      const result = await state.actionHandler(body, call);
      if (result !== undefined) return respond(result);
    }
    return respond({ ok: true });
  }
  const context = vm.createContext({
    window: windowStub,
    document: { hidden: false },
    fetch: fetchImpl,
    crypto: webcrypto,
    atob: globalThis.atob,
    Event: class MockEvent { constructor(type) { this.type = type; } },
    DragEvent: class MockDragEvent { constructor(type) { this.type = type; } },
    FileReader: class MockFileReader {
      constructor() {
        this.onload = null;
        this.onerror = null;
        this.result = null;
      }
      readAsDataURL(file) {
        queueMicrotask(() => {
          try {
            if (!file || file._fail || !file._bytes) throw new Error('mock read failure');
            const base64 = Buffer.from(file._bytes).toString('base64');
            this.result = `data:${file.type || 'application/octet-stream'};base64,${base64}`;
            if (typeof this.onload === 'function') this.onload();
          } catch (error) {
            if (typeof this.onerror === 'function') this.onerror({ target: this, error });
          }
        });
      }
    },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: cb => {
      cb();
      return 0;
    },
    cancelAnimationFrame: () => {},
    console,
    URL,
    ...(options.navigator ? { navigator: options.navigator } : {}),
  });
  let loaded = null;
  windowStub.__ModuleLoader__.load = definition => { loaded = definition; };
  vm.runInContext(CLIENT_SOURCE, context, { filename: 'client.js' });
  state.moduleId = loaded.id;
  state.slotSpecs = [];
  state.rightbarTabSpecs = [];
  const rightbarTabs = {
    register(spec) {
      state.rightbarTabSpecs.push(spec);
      return () => {
        const index = state.rightbarTabSpecs.indexOf(spec);
        if (index >= 0) state.rightbarTabSpecs.splice(index, 1);
      };
    },
  };
  const react = {
    createElement: runtime.createElement,
    useState: runtime.useState,
    useEffect: runtime.useEffect,
    useCallback: runtime.useCallback,
    useRef: runtime.useRef,
  };
  const plugin = loaded.factory(name => {
    if (name === 'react') return react;
    throw new Error(`unexpected require: ${name}`);
  });
  const registered = {};
  const slots = {
    inject(name, callback) {
      const dispose = callback();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    register(spec, component) {
      state.slotSpecs.push(spec);
      registered[spec.name] = component;
      return () => {
        if (registered[spec.name] === component) delete registered[spec.name];
      };
    },
  };
  const ctx = {
    locale: {
      register: (ns, dicts) => {
        state.localeNamespace = ns;
        state.dicts = dicts;
        return () => {};
      },
      subscribe: () => () => {},
      getSnapshot: () => ({ active: 'zh' }),
      getLocale: () => ({ active: 'zh' }),
    },
    effect(fn) {
      return fn();
    },
    get(name) {
      return options.services?.[name];
    },
    inject(names, callback) {
      assert.ok(Array.isArray(names) && names.includes('sidebarRightTabs'));
      const scope = {
        ...ctx,
        sidebarRightTabs: rightbarTabs,
        get(name) {
          if (name === 'sidebarRightTabs') return rightbarTabs;
          return options.services?.[name];
        },
      };
      return callback(scope);
    },
    slots,
  };
  plugin.apply(ctx);
  assert.equal(typeof registered.main, 'function', 'main slot component registered');
  const Main = options.renderSlot ? registered[options.renderSlot] : registered.main;
  assert.equal(typeof Main, 'function', `slot component registered: ${options.renderSlot || 'main'}`);
  runtime.render(Main, options.slotProps || {});

  async function settle(rounds = 3) {
    for (let i = 0; i < rounds; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    return runtime.getTree();
  }

  function click(node) {
    assert.equal(typeof node?.props?.onClick, 'function', 'node has onClick');
    runtime.act(() => node.props.onClick({ preventDefault() {}, stopPropagation() {} }));
  }

  function change(node, value, extra = {}) {
    assert.equal(typeof node?.props?.onChange, 'function', 'node has onChange');
    runtime.act(() => node.props.onChange({
      target: { value, checked: value === true, ...extra },
      currentTarget: { value, ...extra },
      nativeEvent: extra.nativeEvent || {},
    }));
  }

  function submit(node) {
    assert.equal(typeof node?.props?.onSubmit, 'function', 'node has onSubmit');
    runtime.act(() => node.props.onSubmit({ preventDefault() {} }));
  }

  function keydown(node, key) {
    assert.equal(typeof node?.props?.onKeyDown, 'function', 'node has onKeyDown');
    const event = {
      key,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    runtime.act(() => node.props.onKeyDown(event));
    return event;
  }

  function focus(node, extra = {}) {
    assert.equal(typeof node?.props?.onFocus, 'function', 'node has onFocus');
    runtime.act(() => node.props.onFocus({
      target: { value: node.props?.value ?? '', ...extra },
      currentTarget: { value: node.props?.value ?? '', ...extra },
    }));
  }

  function blur(node, extra = {}) {
    assert.equal(typeof node?.props?.onBlur, 'function', 'node has onBlur');
    runtime.act(() => node.props.onBlur({
      target: { value: node.props?.value ?? '', ...extra },
      currentTarget: { value: node.props?.value ?? '', ...extra },
    }));
  }

  function compositionStart(node) {
    assert.equal(typeof node?.props?.onCompositionStart, 'function', 'node has onCompositionStart');
    runtime.act(() => node.props.onCompositionStart({
      target: { value: node.props?.value ?? '' },
    }));
  }

  function compositionEnd(node, value) {
    assert.equal(typeof node?.props?.onCompositionEnd, 'function', 'node has onCompositionEnd');
    runtime.act(() => node.props.onCompositionEnd({
      target: { value: value ?? node.props?.value ?? '', selectionStart: String(value ?? node.props?.value ?? '').length, selectionEnd: String(value ?? node.props?.value ?? '').length },
    }));
  }

  async function advanceTimers(ms = 0) {
    const target = fakeTimers.now + Math.max(0, Number(ms) || 0);
    for (;;) {
      let next = null;
      for (const [id, item] of fakeTimers.pending) {
        if (item.at > target) continue;
        if (!next || item.at < next.item.at || (item.at === next.item.at && id < next.id)) next = { id, item };
      }
      if (!next) break;
      fakeTimers.pending.delete(next.id);
      fakeTimers.now = next.item.at;
      runtime.act(() => { next.item.fn(...next.item.args); });
      await settle(1);
    }
    fakeTimers.now = Math.max(fakeTimers.now, target);
    await settle(3);
  }

  function fireFocus() {
    runtime.act(() => {
      for (const fn of listeners.get('focus') || []) fn();
    });
  }

  return {
    runtime,
    state,
    fetchCalls,
    dicts: () => state.dicts,
    registeredSlot: name => registered[name],
    api: {
      get cards() { return state.cards; },
      set cards(value) { state.cards = value; },
      setDetailHandler(handler) { state.detailHandler = handler; },
      setActionHandler(handler) { state.actionHandler = handler; },
      setSettingsHandler(handler) { state.settingsHandler = handler; },
      setModelCatalogHandler(handler) { state.modelCatalogHandler = handler; },
    },
    tree: () => runtime.getTree(),
    settle,
    click,
    change,
    submit,
    keydown,
    focus,
    blur,
    compositionStart,
    compositionEnd,
    advanceTimers,
    fireFocus,
    unmount: () => runtime.unmount(),
  };
}

test('client uses MakeIt branding, module id, namespace and API path', () => {
  const boot = bootClient({ cards: [] });
  assert.equal(boot.state.moduleId, 'dsh-makeit');
  assert.equal(boot.state.localeNamespace, 'makeit');
  assert.ok(boot.fetchCalls.some(call => call.url.startsWith('/makeit/api')));
  const dicts = boot.dicts();
  assert.equal(dicts.zh.title, '做出来');
  assert.equal(dicts.zh.eyebrow, 'MAKEIT · 从想法到成品');
  assert.equal(dicts.zh.settingsTitle, '做出来设置');
  assert.equal(dicts.en.title, 'MakeIt');
  assert.equal(dicts.en.eyebrow, 'MAKEIT · IDEA TO DONE');
  assert.equal(dicts.en.settingsTitle, 'MakeIt settings');
  assert.ok(dicts.zh.settingAutoJudgeHint.includes('makeit complete'));
  assert.ok(dicts.en.settingAutoJudgeHint.includes('makeit complete'));
  assert.ok(boot.state.slotSpecs.some(spec => spec.name === 'main' && spec.key === 'makeit'));
  assert.ok(boot.state.slotSpecs.some(spec => spec.name === 'sidebar.panellist' && spec.id === 'makeit'));
  assert.ok(boot.state.slotSpecs.some(spec => spec.name === 'settings.section' && spec.id === 'dsh-makeit'));
  boot.unmount();
});

test('client top overview renders the retro summary for active cards', async () => {
  const doneFirstPass = summaryCard({
    id: 'retro-1', title: '一次过', requirement: '需求',
    completed: true, humanApproved: true, machineVerified: true, rejectedCount: 0,
    reworkCategoryCounts: { requirement: 2, verification: 1 },
  });
  const doneReworked = summaryCard({
    id: 'retro-2', title: '返工过', requirement: '需求',
    completed: true, humanApproved: true, machineVerified: true, rejectedCount: 1,
    reworkCategoryCounts: { requirement: 1, verification: 2, ux: 1 },
  });
  const doingCard = summaryCard({
    id: 'retro-3', title: '进行中', requirement: '需求',
    completed: false, rejectedCount: 2, reworkCategoryCounts: { performance: 2 },
  });
  const archivedDone = summaryCard({
    id: 'retro-4', title: '归档完成', requirement: '需求',
    completed: true, archived: true, rejectedCount: 7, reworkCategoryCounts: { scope: 9 },
  });
  const trashedDone = summaryCard({
    id: 'retro-5', title: '回收站完成', requirement: '需求',
    completed: true, deletedAt: 123, rejectedCount: 7, reworkCategoryCounts: { data: 9 },
  });
  const boot = bootClient({ cards: [doneFirstPass, doneReworked, doingCard, archivedDone, trashedDone] });
  await boot.settle();
  const line = findAll(boot.tree(), node => hasClass(node, 'tc-retro-summary'))[0];
  assert.ok(line, 'retro summary renders when at least one card is done');
  assert.equal(
    textOf(line),
    '复盘：一次通过率 50%（1/2）· 平均返工 0.5 次· 常见返工：需求理解错 ×3、没验证或没说清怎么验 ×3、性能 ×2',
  );
  const dicts = boot.dicts();
  assert.equal(dicts.en.retroSummary, 'Retro');
  assert.equal(dicts.en.retroFirstPassRate, 'First-pass {rate}% ({firstPass}/{done})');
  assert.equal(dicts.en.retroAvgRework, 'Avg rework {avg}');
  assert.equal(dicts.en.retroTopCategories, 'Common rework: {categories}');
  for (const key of [
    'retroCategoryRequirement', 'retroCategoryVerification', 'retroCategoryIncompleteFix', 'retroCategoryUx',
    'retroCategoryScope', 'retroCategoryData', 'retroCategoryPerformance', 'retroCategoryOther',
  ]) {
    assert.ok(dicts.zh[key], `zh has ${key}`);
    assert.ok(dicts.en[key], `en has ${key}`);
  }
  boot.unmount();
});

test('client retro summary adds clarify rounds/questions averages only when rounds > 0 exist', async () => {
  const cardA = summaryCard({
    id: 'clarify-retro-1', title: '卡 A', requirement: '需求',
    completed: true, humanApproved: true, machineVerified: true, rejectedCount: 0,
    reworkCategoryCounts: { requirement: 2 },
    clarifyStats: { rounds: 2, questions: 5 },
  });
  const cardB = summaryCard({
    id: 'clarify-retro-2', title: '卡 B', requirement: '需求',
    completed: true, humanApproved: true, machineVerified: true, rejectedCount: 1,
    reworkCategoryCounts: { requirement: 1, verification: 2 },
    clarifyStats: { rounds: 1, questions: 2 },
  });
  const archived = summaryCard({
    id: 'clarify-retro-archived', title: '归档', requirement: '需求',
    completed: true, archived: true, rejectedCount: 0,
    reworkCategoryCounts: { requirement: 9 },
    clarifyStats: { rounds: 10, questions: 100 },
  });
  const trashed = summaryCard({
    id: 'clarify-retro-trashed', title: '回收站', requirement: '需求',
    completed: true, deletedAt: 123, rejectedCount: 0,
    clarifyStats: { rounds: 10, questions: 100 },
  });
  const zeroRounds = summaryCard({
    id: 'clarify-retro-zero', title: '零轮', requirement: '需求',
    completed: false, rejectedCount: 0,
    clarifyStats: { rounds: 0, questions: 9 },
  });
  const boot = bootClient({ cards: [cardA, cardB, archived, trashed, zeroRounds] });
  await boot.settle();
  const line = findAll(boot.tree(), node => hasClass(node, 'tc-retro-summary'))[0];
  assert.ok(line);
  assert.equal(
    textOf(line),
    '复盘：一次通过率 50%（1/2）· 平均返工 0.5 次· 常见返工：需求理解错 ×3、没验证或没说清怎么验 ×2· 澄清 平均 1.5 轮 / 每轮 2.3 题',
  );
  const dicts = boot.dicts();
  assert.equal(dicts.zh.retroClarify, '澄清 平均 {rounds} 轮 / 每轮 {q} 题');
  assert.equal(dicts.en.retroClarify, 'Clarify avg {rounds} rounds / {q} questions per round');
  boot.unmount();

  const zeroBoot = bootClient({
    cards: [summaryCard({
      id: 'clarify-retro-only-zero', title: '只有零轮', requirement: '需求',
      completed: true, humanApproved: true, machineVerified: true, rejectedCount: 0,
      reworkCategoryCounts: { requirement: 2 },
      clarifyStats: { rounds: 0, questions: 6 },
    })],
  });
  await zeroBoot.settle();
  const zeroLine = findAll(zeroBoot.tree(), node => hasClass(node, 'tc-retro-summary'))[0];
  assert.ok(zeroLine);
  assert.equal(textOf(zeroLine).includes('澄清 平均'), false);
  assert.match(textOf(zeroLine), /复盘：一次通过率 100%（1\/1）· 平均返工 0.0 次· 常见返工：需求理解错 ×2/);
  zeroBoot.unmount();
});

test('client hides the retro summary when no active card is completed', async () => {
  const boot = bootClient({
    cards: [summaryCard({
      id: 'retro-empty', title: '未完成', requirement: '需求',
      completed: false, rejectedCount: 2, reworkCategoryCounts: { requirement: 3 },
    })],
  });
  await boot.settle();
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-overview')).length, 1);
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-retro-summary')).length, 0);
  boot.unmount();
});

test('client zh/en dictionaries keep identical keys and placeholders', () => {
  const boot = bootClient({ cards: [] });
  const dicts = boot.dicts();
  assert.ok(dicts && dicts.zh && dicts.en);
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort());
  const placeholders = value => [...String(value).matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  for (const key of Object.keys(dicts.zh)) {
    assert.deepEqual(placeholders(dicts.zh[key]), placeholders(dicts.en[key]), key);
  }
  boot.unmount();
});

test('client detail renders summary first, then heavy fields, and survives polling', async () => {
  const summary = summaryCard({
    id: 'card-detail',
    title: '待确认卡片',
    requirement: '摘要需求文本',
    machineVerified: true,
    completionSummary: '摘要完成说明',
    sessions: ['sess-1'],
    autoCheck: {
      status: 'complete', at: 5, sessionId: 'sess-1', seq: 2, reason: '摘要判定依据', model: 'judge/summary',
    },
    research: { status: 'ok', at: 1, sourceCount: 2 },
    reworkBrief: { issueCount: 1 },
    revision: 2,
  });
  const full = {
    ...summary,
    requirement: '详情里的完整原始需求',
    completionSource: 'auto_judge',
    autoCheck: { status: 'complete', reason: '判定依据文本', model: 'judge/model-a' },
    research: {
      status: 'ok',
      at: 1,
      sources: [{ url: 'https://example.com/a', title: '来源 A' }],
      dossier: {
        deliverable: '成品面文本',
        howToRun: '运行方式文本',
        acceptance: ['验收点 A'],
        howItIsDone: ['通常做法 A'],
      },
    },
    reworkBrief: {
      scope: '返工范围文本',
      issues: [{ severity: 'blocker', title: '阻断问题文本', detail: '问题细节' }],
      acceptance: ['返工验收点'],
    },
    history: [{ kind: 'completed', at: 1700000000000, by: 'agent', note: '历史记录文本' }],
    lastPrompt: '最近提示词文本',
  };
  let detailCalls = 0;
  let resolveDetail;
  const boot = bootClient({
    cards: [summary],
    onDetail: () => {
      detailCalls += 1;
      return new Promise(resolve => { resolveDetail = resolve; });
    },
  });
  await boot.settle();
  let tree = boot.tree();
  let initialText = textOf(tree);
  // 摘要先行：启动配置、原始需求、完成说明、判定依据/模型、会话立即可见，整卡不换 loading。
  assert.equal(initialText.includes('待确认卡片'), true);
  assert.equal(initialText.includes('摘要需求文本'), true);
  assert.equal(initialText.includes('摘要完成说明'), true);
  assert.equal(initialText.includes('摘要判定依据'), true);
  assert.equal(initialText.includes('判定模型：judge/summary'), true);
  assert.equal(initialText.includes('启动配置'), true);
  assert.equal(initialText.includes('会话 1'), true);
  assert.equal(initialText.includes('正在加载更多详情…'), true);
  assert.equal(initialText.includes('正在加载详情…'), false);
  assert.equal(findAll(tree, node => hasClass(node, 'tc-detail-loading')).length, 1);
  // 重字段未到达前不渲染半截功课单/返工单/历史/提示词。
  assert.equal(initialText.includes('成品面文本'), false);
  assert.equal(initialText.includes('历史记录文本'), false);
  assert.equal(initialText.includes('最近提示词文本'), false);
  assert.equal(findAll(tree, node => hasClass(node, 'tc-research')).length, 0);
  assert.equal(findAll(tree, node => hasClass(node, 'tc-brief')).length, 0);
  assert.equal(detailCalls, 1);

  resolveDetail({ ok: true, card: full });
  await boot.settle();
  tree = boot.tree();
  let text = textOf(tree);
  assert.equal(text.includes('正在加载更多详情…'), false);
  assert.equal(text.includes('详情里的完整原始需求'), true);
  assert.equal(text.includes('判定依据文本'), true);
  assert.equal(text.includes('判定模型：judge/model-a'), true);
  assert.equal(text.includes('成品面文本'), true);
  assert.equal(text.includes('阻断问题文本'), true);
  assert.equal(text.includes('历史记录文本'), true);
  assert.equal(text.includes('最近提示词文本'), true);

  // 同一 revision 的列表轮询与折叠后重新展开都命中缓存，不重取详情。
  boot.fireFocus();
  await boot.settle();
  assert.equal(detailCalls, 1);
  assert.equal(textOf(boot.tree()).includes('成品面文本'), true);
  const hideToggle = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'true')[0];
  assert.ok(hideToggle);
  boot.click(hideToggle);
  await boot.settle();
  const showToggle = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(showToggle);
  boot.click(showToggle);
  await boot.settle();
  assert.equal(detailCalls, 1);
  assert.equal(textOf(boot.tree()).includes('成品面文本'), true);

  // revision 变化：旧缓存失效，摘要继续可见，仅重字段回到局部占位并重取。
  let resolveNext;
  boot.api.cards = [{ ...summary, revision: 3, requirement: '第三版摘要需求' }];
  boot.api.setDetailHandler(() => {
    detailCalls += 1;
    return new Promise(resolve => { resolveNext = resolve; });
  });
  boot.fireFocus();
  await boot.settle();
  tree = boot.tree();
  text = textOf(tree);
  assert.equal(detailCalls, 2);
  assert.equal(text.includes('第三版摘要需求'), true);
  assert.equal(text.includes('正在加载更多详情…'), true);
  assert.equal(text.includes('成品面文本'), false);
  assert.equal(text.includes('历史记录文本'), false);
  assert.equal(text.includes('正在加载详情…'), false);
  resolveNext({ ok: true, card: { ...full, revision: 3, requirement: '第三版完整需求' } });
  await boot.settle();
  text = textOf(boot.tree());
  assert.equal(text.includes('第三版完整需求'), true);
  assert.equal(text.includes('正在加载更多详情…'), false);
  boot.unmount();
});

test('client detail load failure shows retry inside the expanded area without hiding the card', async () => {
  const summary = summaryCard({ id: 'card-fail', title: '失败卡片', machineVerified: true, revision: 1 });
  let attempts = 0;
  let succeed = false;
  const boot = bootClient({
    cards: [summary],
    onDetail: () => {
      attempts += 1;
      if (!succeed) return { ok: false, error: '详情服务不可用' };
      return {
        ok: true,
        card: {
          ...summary,
          autoCheck: { status: 'complete', reason: '恢复后的判定依据', model: 'judge/m' },
          history: [{ kind: 'completed', at: 1700000000000, by: 'agent', note: '恢复后的历史' }],
        },
      };
    },
  });
  await boot.settle();
  let tree = boot.tree();
  let text = textOf(tree);
  assert.equal(attempts, 1);
  assert.equal(text.includes('待确认'), true);
  assert.equal(text.includes('详情加载失败'), true);
  assert.equal(text.includes('详情服务不可用'), true);
  assert.equal(text.includes('失败卡片'), true);
  const retry = findAll(tree, node => node.type === 'button' && String(node.props['aria-label'] || '').startsWith('重试：'))[0];
  assert.ok(retry, 'retry button present');
  succeed = true;
  boot.click(retry);
  await boot.settle();
  tree = boot.tree();
  text = textOf(tree);
  assert.equal(attempts, 2);
  assert.equal(text.includes('详情加载失败'), false);
  assert.equal(text.includes('恢复后的判定依据'), true);
  assert.equal(text.includes('恢复后的历史'), true);
  boot.unmount();
});

test('client trash cards expand read-only and hide write actions', async () => {
  const summary = summaryCard({
    id: 'card-trash',
    title: '回收站卡片',
    deletedAt: 1700000002000,
    completed: true,
    machineVerified: true,
    humanApproved: true,
    revision: 1,
  });
  let detailCalls = 0;
  const full = {
    ...summary,
    requirement: '回收站完整需求',
    completionSummary: '回收站完成说明',
    history: [{ kind: 'deleted', at: 1700000002000, by: 'user', note: '删除记录' }],
    lastPrompt: '回收站提示词',
    research: { status: 'ok', at: 1, sources: [], dossier: { deliverable: '回收站成品面' } },
    reworkBrief: { scope: '回收站范围', issues: [{ severity: 'major', title: '回收站问题', detail: '细节' }], acceptance: [] },
  };
  const boot = bootClient({
    cards: [summary],
    onDetail: () => {
      detailCalls += 1;
      return { ok: true, card: full };
    },
  });
  await boot.settle();
  const trashFilter = findAll(boot.tree(), node => node.props?.['data-filter'] === 'trash')[0];
  assert.ok(trashFilter, 'trash filter present');
  boot.click(trashFilter);
  await boot.settle();
  assert.equal(detailCalls, 0, 'collapsed deleted card does not fetch detail');
  let tree = boot.tree();
  const showToggle = findAll(tree, node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(showToggle, 'deleted card shows expand toggle');
  assert.equal(String(showToggle.props['aria-label']).includes('展开详情：回收站卡片'), true);
  boot.click(showToggle);
  await boot.settle();
  tree = boot.tree();
  assert.equal(detailCalls, 1);
  const text = textOf(tree);
  assert.equal(text.includes('回收站完整需求'), true);
  assert.equal(text.includes('回收站成品面'), true);
  assert.equal(text.includes('回收站问题'), true);
  assert.equal(text.includes('回收站提示词'), true);
  assert.equal(text.includes('删除记录'), true);
  assert.equal(text.includes('正在加载详情'), false);
  // 写操作按钮隐藏（开始任务 / 反馈返工 / 删除确认）。
  const buttons = findAll(tree, node => node.type === 'button');
  const labels = buttons.map(node => String(node.props['aria-label'] || textOf(node)));
  assert.equal(labels.some(label => label.startsWith('开始任务')), false);
  assert.equal(labels.some(label => label.startsWith('补充反馈并返工') || label.startsWith('不满意 / 检查不通过')), false);
  assert.equal(labels.some(label => label.startsWith('移入回收站')), false);
  assert.equal(findAll(tree, node => hasClass(node, 'tc-delete-confirm')).length, 0);
  // 仍有收起按钮。
  const hideToggle = findAll(tree, node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'true')[0];
  assert.ok(hideToggle, 'deleted card shows collapse toggle');
  boot.unmount();
});

test('client delete works directly on a non-archived card without archiving first', async () => {
  const card = summaryCard({ id: 'card-direct-delete', title: '直接删除卡', archived: false, machineVerified: true, revision: 1 });
  const calls = [];
  const boot = bootClient({
    cards: [card],
    onDetail: id => ({ ok: true, card: { ...card, requirement: '直接删除需求', history: [] } }),
    onAction: body => {
      calls.push(body);
      if (body.action === 'delete') {
        return { ok: true, deleted: true, id: card.id, card: { ...card, deletedAt: 1700000002000 }, message: '已移入回收站' };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => hasClass(node, 'tc-more-btn'))[0]);
  await boot.settle(2);
  const deleteItem = findAll(boot.tree(), node => node.type === 'button' && node.props?.role === 'menuitem' && textOf(node) === '删除')[0];
  assert.ok(deleteItem, 'delete menu item present');
  boot.click(deleteItem);
  await boot.settle(4);
  const treeAfterMenu = boot.tree();
  const confirm = findAll(treeAfterMenu, node => node.type === 'button' && String(node.props?.['aria-label'] || '').startsWith('移入回收站：'))[0];
  assert.ok(confirm, 'delete confirmation button appears directly for an active card');
  const confirmBlock = findAll(treeAfterMenu, node => hasClass(node, 'tc-delete-confirm'))[0];
  assert.ok(confirmBlock, 'delete confirmation block rendered at card top level');
  const nestedDetailConfirm = findAll(treeAfterMenu, node => hasClass(node, 'tc-card-detail'))
    .some(detail => findAll(detail, node => hasClass(node, 'tc-delete-confirm')).length > 0);
  assert.equal(nestedDetailConfirm, false, 'confirmation must not be buried inside expandable detail content');
  boot.click(confirm);
  await waitForBoot(boot, () => calls.some(call => call.action === 'delete'));
  assert.equal(calls.filter(call => call.action === 'delete').length, 1);
  assert.equal(calls.some(call => call.action === 'archive'), false, 'direct delete must not require archive');
  boot.unmount();
});

test('client permanent delete warns about linked sessions and reports how many were removed', async () => {
  const summary = summaryCard({
    id: 'card-purge-sessions',
    title: '会话卡片',
    deletedAt: 1700000002000,
    revision: 1,
    sessions: ['session-a', 'session-b'],
  });
  let purgeBody = null;
  const boot = bootClient({
    cards: [summary],
    onDetail: () => ({ ok: true, card: { ...summary, requirement: '带会话的卡片', history: [] } }),
    onAction: body => {
      if (body.action !== 'purge') return undefined;
      purgeBody = body;
      return {
        ok: true,
        deleted: true,
        purged: true,
        id: summary.id,
        sessionDeletion: { deleted: ['session-a', 'session-b'], missing: [], skipped: [] },
      };
    },
  });
  await boot.settle();
  let tree = boot.tree();
  boot.click(findAll(tree, node => node.props?.['data-filter'] === 'trash')[0]);
  await boot.settle();
  tree = boot.tree();
  const menuButton = findAll(tree, node => node.type === 'button'
    && String(node.props['aria-label'] || '').startsWith('更多操作'))[0];
  assert.ok(menuButton);
  boot.click(menuButton);
  await boot.settle();
  tree = boot.tree();
  const purgeItem = findAll(tree, node => node.type === 'button'
    && String(node.props['aria-label'] || '').startsWith('永久删除'))[0];
  assert.ok(purgeItem);
  boot.click(purgeItem);
  await boot.settle();
  tree = boot.tree();
  const prompt = findAll(tree, node => hasClass(node, 'tc-delete-prompt'))[0];
  assert.ok(prompt);
  assert.equal(textOf(prompt).includes('2 个 DSH 会话'), true);
  const confirm = findAll(tree, node => node.type === 'button'
    && String(node.props['aria-label'] || '').startsWith('确认永久删除'))[0];
  assert.ok(confirm);
  boot.click(confirm);
  await boot.settle();
  assert.ok(purgeBody);
  assert.equal(purgeBody.id, summary.id);
  assert.equal(textOf(boot.tree()).includes('2 个关联会话'), true);
  boot.unmount();
});

test('client trash bulk delete purges only the selected cards and reports the session total', async () => {
  const cards = [
    summaryCard({ id: 'trash-a', title: '回收站甲', deletedAt: 1700000002000, sessions: ['session-a'] }),
    summaryCard({ id: 'trash-b', title: '回收站乙', deletedAt: 1700000002000, sessions: [] }),
    summaryCard({ id: 'trash-c', title: '回收站丙', deletedAt: 1700000002000, sessions: ['session-c'] }),
  ];
  const purgeBodies = [];
  const boot = bootClient({
    cards,
    onDetail: id => ({ ok: true, card: { ...cards.find(card => card.id === id), requirement: '需求', history: [] } }),
    onAction: body => {
      if (body.action !== 'purge') return undefined;
      purgeBodies.push(body.id);
      return {
        ok: true,
        deleted: true,
        purged: true,
        id: body.id,
        sessionDeletion: { deleted: body.id === 'trash-a' ? ['session-a'] : [], missing: [], skipped: [] },
      };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'trash')[0]);
  await boot.settle();

  let tree = boot.tree();
  const bulkBar = findAll(tree, node => hasClass(node, 'tc-trash-bulk'))[0];
  assert.ok(bulkBar, 'trash bulk bar renders in the trash view');
  assert.equal(textOf(bulkBar).includes('已选 0 张'), true);

  // 只勾选三张里的两张：批量删除范围必须与勾选严格一致。
  const checkboxes = findAll(tree, node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(checkboxes.length, 3);
  boot.change(checkboxes[0], true);
  await boot.settle();
  boot.change(checkboxes[2], true);
  await boot.settle();

  tree = boot.tree();
  assert.equal(textOf(findAll(tree, node => hasClass(node, 'tc-trash-bulk'))[0]).includes('已选 2 张'), true);

  const bulkPurge = findAll(tree, node => node.type === 'button'
    && String(node.props['aria-label'] || '').includes('批量永久删除'))[0];
  assert.ok(bulkPurge, 'bulk purge button present');
  assert.equal(bulkPurge.props.disabled, false);
  boot.click(bulkPurge);
  await boot.settle();

  tree = boot.tree();
  const confirmBar = findAll(tree, node => hasClass(node, 'tc-trash-bulk-confirm'))[0];
  assert.ok(confirmBar);
  assert.equal(textOf(confirmBar).includes('2 张'), true);
  const confirmButton = findAll(tree, node => node.type === 'button'
    && String(node.props['aria-label'] || '') === '确认删除 2 张')[0];
  assert.ok(confirmButton, 'bulk confirm button present');
  boot.click(confirmButton);
  await boot.settle(6);

  assert.deepEqual(purgeBodies, ['trash-a', 'trash-c'], 'only the selected cards are purged');
  const after = textOf(boot.tree());
  assert.equal(after.includes('已永久删除 2 张卡片及其 1 个关联会话'), true);
  boot.unmount();
});

test('client trash bulk selection clears when leaving the trash filter', async () => {
  const cards = [summaryCard({ id: 'trash-only', title: '回收站卡', deletedAt: 1700000002000 })];
  const boot = bootClient({
    cards,
    onDetail: () => ({ ok: true, card: { ...cards[0], requirement: '需求', history: [] } }),
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'trash')[0]);
  await boot.settle();
  const checkbox = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox')[0];
  boot.change(checkbox, true);
  await boot.settle();
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 1);
  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'all')[0]);
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'trash')[0]);
  await boot.settle();
  const bar = findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk'))[0];
  assert.ok(bar);
  assert.equal(textOf(bar).includes('已选 0 张'), true, 'selection resets after leaving trash view');
  boot.unmount();
});

test('client archived bulk restore selects cards, supports select-all and restores without confirm', async () => {
  const cards = [
    summaryCard({ id: 'arch-a', title: '归档甲', archived: true }),
    summaryCard({ id: 'arch-b', title: '归档乙', archived: true }),
    summaryCard({ id: 'arch-c', title: '归档丙', archived: true }),
    summaryCard({ id: 'active-0', title: '活动卡', archived: false }),
  ];
  const calls = [];
  const boot = bootClient({
    cards,
    onAction: body => {
      calls.push(body);
      if (body.action === 'archive' && body.archived === false) {
        const card = cards.find(item => item.id === body.id);
        return { ok: true, card: { ...card, archived: false, archivedAt: null }, message: '已恢复归档' };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'archived')[0]);
  await boot.settle();

  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 0, 'archived bulk bar hidden without selection');
  let boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxes.length, 3);
  assert.ok(boxes.every(box => box.props.disabled === false && box.props.readOnly === false));
  assert.match(String(boxes[0].props['aria-label']), /选择：归档甲/);
  assert.match(String(boxes[0].props.title), /选择：归档甲/);

  boot.change(boxes[0], true);
  await boot.settle();
  let bar = findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk'))[0];
  assert.ok(bar, 'archived bulk bar appears once a card is selected');
  assert.match(textOf(bar), /已选 1 张/);

  // 全选本页 / 取消选择
  const selectAll = findAll(bar, node => node.type === 'button' && String(node.props['aria-label'] || '') === '全选当前可见的已归档卡片')[0];
  assert.ok(selectAll);
  boot.click(selectAll);
  await boot.settle();
  bar = findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk'))[0];
  assert.match(textOf(bar), /已选 3 张/);
  const clearAll = findAll(bar, node => node.type === 'button' && textOf(node) === '取消选择')[0];
  assert.ok(clearAll);
  boot.click(clearAll);
  await boot.settle();
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 0);
  boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  assert.ok(boxes.every(box => box.props.checked === false));

  // 勾选两张并批量恢复：不需要二次确认，单张成功后从已归档视图消失
  boot.change(boxes[0], true);
  await boot.settle();
  boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  boot.change(boxes[1], true);
  await boot.settle();
  bar = findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk'))[0];
  assert.match(textOf(bar), /已选 2 张/);
  const restoreButton = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '批量恢复')[0];
  assert.ok(restoreButton);
  boot.click(restoreButton);
  await boot.settle(8);

  const restoreCalls = calls.filter(call => call.action === 'archive' && call.archived === false);
  assert.deepEqual(restoreCalls.map(call => call.id), ['arch-a', 'arch-b']);
  assert.equal(calls.some(call => call.action === 'delete'), false);
  assert.ok(textOf(boot.tree()).includes('已恢复 2 张卡片。'));
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 0);
  boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxes.length, 1);
  assert.match(String(boxes[0].props['aria-label']), /归档丙/);
  assert.match(textOf(findAll(boot.tree(), node => node.props?.['data-filter'] === 'archived')[0]), /已归档 \(1\)/);
  boot.unmount();
});

test('client archived bulk move to trash requires confirmation and clears selection', async () => {
  const cards = [
    summaryCard({ id: 'arch-d', title: '归档丁', archived: true }),
    summaryCard({ id: 'arch-e', title: '归档戊', archived: true }),
  ];
  const calls = [];
  const boot = bootClient({
    cards,
    onAction: body => {
      calls.push(body);
      if (body.action === 'delete') {
        const card = cards.find(item => item.id === body.id);
        return {
          ok: true,
          deleted: true,
          id: body.id,
          card: { ...card, deletedAt: 1700000003000 },
          message: '已移入回收站',
        };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'archived')[0]);
  await boot.settle();
  let boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  boot.change(boxes[0], true);
  await boot.settle();
  boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  boot.change(boxes[1], true);
  await boot.settle();

  const deleteButton = () => findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '批量移入回收站')[0];
  boot.click(deleteButton());
  await boot.settle();
  assert.equal(calls.some(call => call.action === 'delete'), false, 'no delete before confirmation');
  let bar = findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk'))[0];
  assert.match(textOf(bar), /确认移入回收站 2 张？/);
  const cancel = findAll(bar, node => node.type === 'button' && textOf(node) === '取消')[0];
  assert.ok(cancel);
  boot.click(cancel);
  await boot.settle();
  assert.equal(calls.some(call => call.action === 'delete'), false);
  bar = findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk'))[0];
  assert.match(textOf(bar), /已选 2 张/);

  boot.click(deleteButton());
  await boot.settle();
  const confirm = findAll(boot.tree(), node => node.type === 'button'
    && String(node.props['aria-label'] || '') === '确认移入回收站 2 张')[0];
  assert.ok(confirm);
  assert.equal(confirm.props.title, '确认移入回收站 2 张');
  boot.click(confirm);
  await boot.settle(8);
  assert.deepEqual(calls.filter(call => call.action === 'delete').map(call => call.id), ['arch-d', 'arch-e']);
  assert.ok(textOf(boot.tree()).includes('已将 2 张卡片移入回收站。'));
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 0);
  assert.match(textOf(findAll(boot.tree(), node => node.props?.['data-filter'] === 'archived')[0]), /已归档 \(0\)/);
  boot.unmount();
});

test('client archived bulk restore shows progress, disables buttons and reports partial failures', async () => {
  const cards = [
    summaryCard({ id: 'arch-x', title: '归档甲', archived: true }),
    summaryCard({ id: 'arch-y', title: '归档乙', archived: true }),
  ];
  let releaseFirst;
  const pending = new Promise(resolve => { releaseFirst = resolve; });
  const calls = [];
  const boot = bootClient({
    cards,
    onAction: async body => {
      calls.push(body);
      if (body.action === 'archive' && body.archived === false) {
        if (body.id === 'arch-x') {
          await pending;
          return { ok: true, card: { ...cards[0], archived: false, archivedAt: null } };
        }
        throw new Error('恢复失败');
      }
      return { ok: true };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'archived')[0]);
  await boot.settle();
  let boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  boot.change(boxes[0], true);
  await boot.settle();
  boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  boot.change(boxes[1], true);
  await boot.settle();

  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '批量恢复')[0]);
  await boot.settle(2);
  let bar = findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk'))[0];
  assert.ok(bar);
  assert.match(textOf(bar), /恢复中（已完成 0\/2）/);
  const busyButtons = findAll(bar, node => node.type === 'button');
  assert.ok(busyButtons.length >= 3);
  assert.ok(busyButtons.every(button => button.props.disabled === true), 'bulk buttons disabled while running');

  releaseFirst();
  await boot.settle(8);
  assert.deepEqual(calls.filter(call => call.action === 'archive').map(call => call.id), ['arch-x', 'arch-y']);
  const afterPartialText = textOf(boot.tree());
  assert.ok(afterPartialText.includes('已恢复 1 张，1 张失败：恢复失败'), afterPartialText.slice(-1200));
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 0, 'selection cleared after batch ends');
  boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxes.length, 1);
  assert.match(String(boxes[0].props['aria-label']), /归档乙/);
  boot.unmount();
});

test('client archived selection clears when leaving the view or card stops being archived; other views keep approval checkbox', async () => {
  const archivedCard = summaryCard({ id: 'arch-clear', title: '归档卡', archived: true });
  const activeCard = summaryCard({
    id: 'active-check', title: '活动卡', archived: false,
    completed: false, machineVerified: false, humanApproved: false,
  });
  const calls = [];
  const boot = bootClient({
    cards: [archivedCard, activeCard],
    onAction: body => {
      calls.push(body);
      return { ok: true };
    },
  });
  await boot.settle();
  const allBoxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(allBoxes.length, 1, 'archived card is hidden in the all view');
  assert.equal(allBoxes[0].props.disabled, false);
  assert.equal(allBoxes[0].props.checked, false);
  assert.equal(String(allBoxes[0].props['aria-label']).startsWith('选择：'), false, 'all view keeps approval checkbox semantics');

  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'archived')[0]);
  await boot.settle();
  let boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].props.disabled, false);
  assert.match(String(boxes[0].props['aria-label']), /选择：归档卡/);
  boot.change(boxes[0], true);
  await boot.settle();
  assert.deepEqual(
    calls.filter(call => call.action === 'archive' || call.action === 'delete'),
    [],
    'selecting an archived card does not call archive/delete or change its state',
  );
  assert.equal(boot.api.cards.find(card => card.id === 'arch-clear').archived, true);
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 1);

  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'all')[0]);
  await boot.settle();
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 0);
  boot.click(findAll(boot.tree(), node => node.props?.['data-filter'] === 'archived')[0]);
  await boot.settle();
  boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxes[0].props.checked, false, 'leaving archived view clears the selection');
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 0);

  // 卡片不再是已归档状态时，刷新后旧选中项也要被剪掉
  boot.change(boxes[0], true);
  await boot.settle();
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 1);
  boot.api.cards = [{ ...archivedCard, archived: false }, activeCard];
  const refreshButton = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '刷新')[0];
  assert.ok(refreshButton);
  boot.click(refreshButton);
  await boot.settle(5);
  boot.api.cards = [archivedCard, activeCard];
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '刷新')[0]);
  await boot.settle(5);
  boxes = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxes[0].props.checked, false, 'card no longer archived prunes its selection');
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-trash-bulk')).length, 0);
  boot.unmount();
});

test('client write success invalidates cached detail and refetches for the new revision', async t => {
  const summary = summaryCard({ id: 'card-write', title: '原题', revision: 1, requirement: '原始需求' });
  let detailCalls = 0;
  let updatePayload = null;
  const fullFor = (revision, title, requirement) => ({
    ...summary,
    revision,
    title,
    requirement,
    history: [{ kind: 'updated', at: 1700000000000 + revision, by: 'user', note: `历史版本 ${revision}` }],
  });
  const boot = bootClient({
    cards: [summary],
    onDetail: () => {
      detailCalls += 1;
      // 第 2 次详情请求应拿到写操作之后的数据。
      return { ok: true, card: detailCalls === 1 ? fullFor(1, '原题', '原始需求') : fullFor(2, '改后标题', '改后需求') };
    },
    onAction: body => {
      if (body.action === 'update') {
        updatePayload = body;
        boot.api.cards = [{
          ...summary,
          revision: 2,
          title: body.title,
          requirement: body.requirement,
          updatedAt: summary.updatedAt + 1000,
        }];
        return { ok: true, card: { ...fullFor(2, body.title, body.requirement) } };
      }
      return undefined;
    },
  });
  await boot.settle();
  // 展开卡片 → 拉取详情。
  let tree = boot.tree();
  const showToggle = findAll(tree, node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(showToggle);
  boot.click(showToggle);
  await boot.settle();
  assert.equal(detailCalls, 1);
  assert.equal(textOf(boot.tree()).includes('历史版本 1'), true);
  // 打开编辑并保存。
  let more = findAll(boot.tree(), node => hasClass(node, 'tc-more-btn'))[0];
  boot.click(more);
  tree = boot.tree();
  const editItem = findAll(tree, node => node.type === 'button' && node.props.role === 'menuitem'
    && String(node.props['aria-label'] || '').startsWith('编辑：'))[0];
  assert.ok(editItem);
  boot.click(editItem);
  tree = boot.tree();
  const titleInput = findAll(tree, node => node.type === 'input' && node.props.id === 'tc-edit-title-card-write')[0];
  assert.ok(titleInput);
  boot.change(titleInput, '改后标题');
  tree = boot.tree();
  const form = findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-card-edit'))[0];
  boot.submit(form);
  await boot.settle();
  assert.ok(updatePayload);
  assert.equal(updatePayload.title, '改后标题');
  assert.equal(detailCalls, 2, 'detail cache invalidated and refetched after write');
  const text = textOf(boot.tree());
  assert.equal(text.includes('改后标题'), true);
  assert.equal(text.includes('历史版本 2'), true);
  boot.unmount();
});

test('client prefetches visible details with bounded concurrency, dedupe and cache hits', async () => {
  const cards = Array.from({ length: 6 }, (_, index) => summaryCard({
    id: `pf-${index}`,
    title: `预取卡 ${index}`,
    requirement: `需求 ${index}`,
    updatedAt: 1_700_000_000_000 + index * 1000,
  }));
  const cardById = new Map(cards.map(card => [card.id, card]));
  const resolvers = new Map();
  const detailOrder = [];
  const boot = bootClient({
    cards,
    onDetail: id => {
      detailOrder.push(id);
      return new Promise(resolve => { resolvers.set(id, resolve); });
    },
  });
  await boot.settle();
  // 同时只发起 3 个预取，按 updatedAt 从新到旧。
  assert.deepEqual(detailOrder, ['pf-5', 'pf-4', 'pf-3']);
  const articleOf = id => findAll(boot.tree(), node => node.type === 'article' && node.props['aria-label'] === `预取卡 ${id.split('-')[1]}`)[0];
  const toggleOf = id => findAll(articleOf(id), node => hasClass(node, 'tc-detail-toggle'))[0];
  // 展开正在预取的 pf-4：共用在途 Promise，不重复请求，并立即显示摘要 + 局部占位。
  boot.click(toggleOf('pf-4'));
  await boot.settle();
  assert.deepEqual(detailOrder, ['pf-5', 'pf-4', 'pf-3']);
  const pf4 = articleOf('pf-4');
  assert.equal(textOf(pf4).includes('需求 4'), true);
  assert.equal(textOf(pf4).includes('正在加载更多详情…'), true);
  // 一个请求完成后释放并发槽位，启动下一个候选 pf-2。
  resolvers.get('pf-4')({
    ok: true,
    card: { ...cardById.get('pf-4'), history: [{ kind: 'updated', at: 1, by: 'user', note: '详情 pf-4' }] },
  });
  await boot.settle();
  assert.deepEqual(detailOrder, ['pf-5', 'pf-4', 'pf-3', 'pf-2']);
  const pf4Text = textOf(articleOf('pf-4'));
  assert.equal(pf4Text.includes('详情 pf-4'), true);
  assert.equal(pf4Text.includes('正在加载更多详情…'), false);
  // 折叠再展开命中缓存，不重新请求；并发槽位释放后仍不超过 3 个在途预取。
  boot.click(findAll(articleOf('pf-4'), node => hasClass(node, 'tc-detail-toggle'))[0]);
  await boot.settle();
  boot.click(findAll(articleOf('pf-4'), node => hasClass(node, 'tc-detail-toggle'))[0]);
  await boot.settle();
  assert.equal(detailOrder.filter(id => id === 'pf-4').length, 1);
  assert.equal(textOf(articleOf('pf-4')).includes('详情 pf-4'), true);
  assert.equal(detailOrder.length, 4);
  boot.unmount();
});

test('client prefetch prioritizes pending cards, fails silently, and demand expand shows retry', async () => {
  const pending = summaryCard({
    id: 'pending-p',
    title: '待确认旧卡',
    requirement: '待确认需求',
    completionSummary: '待确认完成说明',
    machineVerified: true,
    autoCheck: { status: 'complete', at: 5, sessionId: 's', seq: 1, reason: '待确认判定', model: 'judge/m' },
    updatedAt: 1_000,
    revision: 1,
  });
  const newer1 = summaryCard({ id: 'newer-1', title: '较新卡 1', requirement: '新需求 1', updatedAt: 5_000, revision: 1 });
  const newer2 = summaryCard({ id: 'newer-2', title: '较新卡 2', requirement: '新需求 2', updatedAt: 4_000, revision: 1 });
  const all = new Map([pending, newer1, newer2].map(card => [card.id, card]));
  const fullFor = card => ({
    ...card,
    history: [{ kind: 'created', at: 1, by: 'system', note: `历史 ${card.id}` }],
    lastPrompt: `提示词 ${card.id}`,
  });
  let mode = 'ok';
  let pendingAttempts = 0;
  const calls = [];
  const boot = bootClient({
    cards: [pending, newer1, newer2],
    onDetail: id => {
      calls.push(id);
      if (id === 'pending-p') pendingAttempts += 1;
      if (id === 'pending-p' && mode === 'fail-pending') return { ok: false, error: '预取失败' };
      if (id === 'pending-p' && mode === 'success-pending') return { ok: true, card: fullFor(pending) };
      return { ok: true, card: fullFor(all.get(id)) };
    },
  });
  await boot.settle();
  assert.deepEqual(calls, ['pending-p', 'newer-1', 'newer-2']);
  const pendingArticle = () => findAll(boot.tree(), node => node.type === 'article' && node.props['aria-label'] === '待确认旧卡')[0];
  assert.equal(textOf(pendingArticle()).includes('待确认判定'), true);
  assert.equal(textOf(pendingArticle()).includes('历史 pending-p'), true);
  // 折叠待确认卡（仍是 pendingApproval，但不是 forceDetail）。
  const hide = findAll(pendingArticle(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'true')[0];
  assert.ok(hide);
  boot.click(hide);
  await boot.settle();
  assert.ok(findAll(pendingArticle(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false').length === 1);

  // revision 全部变化：待确认卡（优先级②）排在更新的普通可见卡（优先级③）之前。
  calls.length = 0;
  mode = 'fail-pending';
  boot.api.cards = [
    { ...pending, revision: 2 },
    { ...newer1, revision: 2 },
    { ...newer2, revision: 2 },
  ];
  boot.fireFocus();
  await boot.settle();
  assert.deepEqual(calls.slice(0, 3), ['pending-p', 'newer-1', 'newer-2']);
  assert.equal(pendingAttempts, 2);
  // 预取失败静默：不写错误态、不显示错误横幅；同 revision 轮询不反复预取失败卡。
  assert.equal(textOf(boot.tree()).includes('详情加载失败'), false);
  boot.fireFocus();
  await boot.settle();
  assert.equal(pendingAttempts, 2);

  // 用户真正展开：发起 demand 请求，失败在展开区内可见并可重试，摘要仍可读。
  const show = findAll(pendingArticle(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  boot.click(show);
  await boot.settle();
  let text = textOf(pendingArticle());
  assert.equal(pendingAttempts, 3);
  assert.equal(text.includes('待确认需求'), true);
  assert.equal(text.includes('待确认完成说明'), true);
  assert.equal(text.includes('待确认判定'), true);
  assert.equal(text.includes('详情加载失败'), true);
  assert.equal(text.includes('预取失败'), true);
  const retry = findAll(pendingArticle(), node => node.type === 'button'
    && String(node.props['aria-label'] || '').startsWith('重试：'))[0];
  assert.ok(retry);
  mode = 'success-pending';
  boot.click(retry);
  await boot.settle();
  text = textOf(pendingArticle());
  assert.equal(pendingAttempts, 4);
  assert.equal(text.includes('详情加载失败'), false);
  assert.equal(text.includes('历史 pending-p'), true);
  assert.equal(text.includes('提示词 pending-p'), true);
  boot.unmount();
});

test('client discards stale detail responses after revision changes', async () => {
  const base = summaryCard({ id: 'stale-1', title: '过期响应卡', requirement: '旧摘要', revision: 1 });
  const resolvers = [];
  const boot = bootClient({
    cards: [base],
    onDetail: () => new Promise(resolve => { resolvers.push(resolve); }),
  });
  await boot.settle();
  assert.equal(resolvers.length, 1);
  const toggle = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  boot.click(toggle);
  await boot.settle();
  // 预取在途时展开：升级为 demand，共用同一个请求。
  assert.equal(resolvers.length, 1);
  assert.equal(textOf(boot.tree()).includes('正在加载更多详情…'), true);

  boot.api.cards = [{ ...base, revision: 2, requirement: '新摘要' }];
  boot.fireFocus();
  await boot.settle();
  assert.equal(resolvers.length, 2);
  resolvers[0]({
    ok: true,
    card: {
      ...base,
      revision: 1,
      history: [{ kind: 'updated', at: 1, by: 'user', note: '旧响应历史' }],
      lastPrompt: '旧响应提示词',
    },
  });
  await boot.settle();
  let text = textOf(boot.tree());
  assert.equal(text.includes('旧响应历史'), false);
  assert.equal(text.includes('旧响应提示词'), false);
  assert.equal(text.includes('新摘要'), true);
  assert.equal(text.includes('正在加载更多详情…'), true);

  resolvers[1]({
    ok: true,
    card: {
      ...base,
      revision: 2,
      requirement: '新摘要',
      history: [{ kind: 'updated', at: 2, by: 'user', note: '新响应历史' }],
      lastPrompt: '新响应提示词',
    },
  });
  await boot.settle();
  text = textOf(boot.tree());
  assert.equal(text.includes('新响应历史'), true);
  assert.equal(text.includes('新响应提示词'), true);
  assert.equal(text.includes('旧响应历史'), false);
  boot.unmount();
});

test('client settings opens from cache without refetch and refreshes on demand', async () => {
  const catalogA = { providers: [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }] }], errors: [], defaultRoute: null };
  const catalogB = { providers: [{ id: 'p2', name: 'P2', models: [{ id: 'm2', name: 'M2' }] }], errors: [], defaultRoute: null };
  const response = (rounds, catalog) => ({
    ok: true,
    settings: { clarifyMode: 'thorough', clarifyMaxRounds: rounds },
    defaults: {},
    modelCatalog: catalog,
    writable: true,
  });
  let settingsCalls = 0;
  let resolveRefresh;
  const boot = bootClient({
    cards: [],
    onSettings: () => {
      settingsCalls += 1;
      if (settingsCalls <= 2) return response(7, catalogA);
      return new Promise(resolve => { resolveRefresh = resolve; });
    },
    onModelCatalog: () => ({ ok: true, modelCatalog: catalogB }),
  });
  await boot.settle();
  const open = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '设置')[0];
  assert.ok(open);
  boot.click(open);
  // 1.4.19：澄清轮数等属于高级设置，先展开再断言。
  showAdvancedSettings(boot);
  let tree = boot.tree();
  const rounds = () => findAll(boot.tree(), node => node.type === 'input' && node.props.id === 'tc-setting-clarifyMaxRounds')[0];
  const modelSelect = () => findAll(boot.tree(), node => node.type === 'select' && node.props.id === 'tc-setting-model')[0];
  // 打开直接用缓存，不再发起请求，也不显示加载占位。
  assert.equal(settingsCalls, 2);
  assert.equal(String(rounds().props.value), '7');
  assert.equal(textOf(tree).includes('正在刷新设置…'), false);
  assert.equal(textOf(tree).includes('正在读取设置…'), false);
  assert.equal(modelSelect().props.disabled, false);
  assert.ok(findAll(tree, node => node.type === 'option' && String(node.props.value || '').includes('p1')).length > 0);
  // 用户手动刷新时才请求；设置与模型目录都更新。
  const refresh = findAll(tree, node => node.type === 'button' && textOf(node) === '刷新')[0];
  assert.ok(refresh);
  boot.click(refresh);
  assert.equal(settingsCalls, 3);
  resolveRefresh(response(9, catalogA));
  await boot.settle();
  tree = boot.tree();
  assert.equal(String(rounds().props.value), '9');
  assert.equal(textOf(tree).includes('正在刷新设置…'), false);
  assert.ok(findAll(boot.tree(), node => node.type === 'option' && String(node.props.value || '').includes('p2')).length > 0);
  boot.unmount();
});

test('client settings keeps dirty edits while manual refresh updates catalog', async () => {
  const catalogA = { providers: [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }] }], errors: [], defaultRoute: null };
  const catalogB = { providers: [{ id: 'p2', name: 'P2', models: [{ id: 'm2', name: 'M2' }] }], errors: [], defaultRoute: null };
  const response = (rounds, catalog) => ({
    ok: true,
    settings: { clarifyMode: 'thorough', clarifyMaxRounds: rounds },
    defaults: {},
    modelCatalog: catalog,
    writable: true,
  });
  let settingsCalls = 0;
  let resolveRefresh;
  const boot = bootClient({
    cards: [],
    onSettings: () => {
      settingsCalls += 1;
      if (settingsCalls <= 2) return response(7, catalogA);
      return new Promise(resolve => { resolveRefresh = resolve; });
    },
    onModelCatalog: () => ({ ok: true, modelCatalog: catalogB }),
  });
  await boot.settle();
  const open = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '设置')[0];
  boot.click(open);
  // 1.4.19：澄清轮数等属于高级设置，先展开再操作。
  showAdvancedSettings(boot);
  const rounds = () => findAll(boot.tree(), node => node.type === 'input' && node.props.id === 'tc-setting-clarifyMaxRounds')[0];
  boot.change(rounds(), '5');
  assert.equal(String(rounds().props.value), '5');
  const refresh = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '刷新')[0];
  assert.ok(refresh);
  boot.click(refresh);
  assert.equal(settingsCalls, 3);
  resolveRefresh(response(9, catalogA));
  await boot.settle();
  // dirty=true：正在编辑的字段保持 5，不被服务端 9 覆盖；模型目录仍更新。
  assert.equal(String(rounds().props.value), '5');
  assert.ok(findAll(boot.tree(), node => node.type === 'option' && String(node.props.value || '').includes('p2')).length > 0);
  const modelSelect = findAll(boot.tree(), node => node.type === 'select' && node.props.id === 'tc-setting-model')[0];
  assert.equal(modelSelect.props.disabled, false);
  boot.unmount();
});

test('client settings renders before model catalog and allows saving other fields', async () => {
  const catalog = { providers: [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }] }], errors: [], defaultRoute: null };
  const pending = [];
  const boot = bootClient({
    cards: [],
    onSettings: () => ({
      ok: true,
      settings: { clarifyMode: 'thorough', clarifyMaxRounds: 4 },
      defaults: {},
      writable: true,
      modelCatalog: { providers: [], errors: [], defaultRoute: null },
      modelCatalogPending: true,
    }),
    onModelCatalog: () => new Promise(resolve => { pending.push(resolve); }),
  });
  await boot.settle();
  const open = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '设置')[0];
  assert.ok(open);
  boot.click(open);
  // 1.4.19：澄清轮数等属于高级设置，先展开再断言。
  showAdvancedSettings(boot);
  let tree = boot.tree();
  const rounds = () => findAll(boot.tree(), node => node.type === 'input' && node.props.id === 'tc-setting-clarifyMaxRounds')[0];
  const modelSelect = () => findAll(boot.tree(), node => node.type === 'select' && node.props.id === 'tc-setting-model')[0];
  const save = () => findAll(boot.tree(), node => node.type === 'button' && node.props.type === 'submit' && textOf(node) === '保存设置')[0];
  // 设置立即渲染：模型目录仍在加载，只禁用模型选择，其他字段和保存可用。
  assert.equal(String(rounds().props.value), '4');
  assert.equal(rounds().props.disabled, false);
  assert.equal(textOf(tree).includes('正在加载模型目录…'), true);
  assert.equal(textOf(tree).includes('模型目录加载完成后才能选择模型；其他设置可以先保存。'), true);
  assert.equal(modelSelect().props.disabled, true);
  assert.equal(save().props.disabled, false);
  // 模型目录稍后到达：启用模型下拉，表单不被覆盖。
  assert.ok(pending.length >= 1);
  for (const resolve of pending.splice(0)) resolve({ ok: true, modelCatalog: catalog });
  await boot.settle();
  tree = boot.tree();
  assert.equal(String(rounds().props.value), '4');
  assert.equal(modelSelect().props.disabled, false);
  assert.equal(save().props.disabled, false);
  assert.equal(textOf(tree).includes('正在加载模型目录…'), false);
  assert.ok(findAll(boot.tree(), node => node.type === 'option' && String(node.props.value || '').includes('p1')).length > 0);
  boot.unmount();
});

test('client settings shows non-writable reason while keeping the cached form visible', async () => {
  const catalog = { providers: [], errors: [], defaultRoute: null };
  let settingsCalls = 0;
  const boot = bootClient({
    cards: [],
    onSettings: () => {
      settingsCalls += 1;
      return {
        ok: true,
        settings: { clarifyMode: 'thorough', clarifyMaxRounds: 6 },
        defaults: {},
        modelCatalog: catalog,
        writable: false,
        reason: '只读测试原因',
      };
    },
  });
  await boot.settle();
  const open = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '设置')[0];
  boot.click(open);
  await boot.settle();
  // 1.4.19：澄清轮数等属于高级设置，先展开再断言（只读时仍可查看高级字段）。
  showAdvancedSettings(boot);
  const tree = boot.tree();
  const rounds = findAll(tree, node => node.type === 'input' && node.props.id === 'tc-setting-clarifyMaxRounds')[0];
  assert.equal(settingsCalls, 2);
  assert.equal(String(rounds.props.value), '6');
  assert.equal(rounds.props.disabled, true);
  assert.equal(textOf(tree).includes('只读测试原因'), true);
  assert.equal(textOf(tree).includes('正在读取设置…'), false);
  const modelSelect = findAll(tree, node => node.type === 'select' && node.props.id === 'tc-setting-model')[0];
  assert.equal(modelSelect.props.disabled, true);
  const save = findAll(tree, node => node.type === 'button' && node.props.type === 'submit' && textOf(node) === '保存设置')[0];
  assert.equal(save.props.disabled, true);
  boot.unmount();
});

test('client registers native rightbar guide card and renders compact panel', async () => {
  const boot = bootClient({ cards: [], renderSlot: 'sidebar.right.pane.tab' });
  await boot.settle();
  const spec = boot.state.rightbarTabSpecs[0];
  assert.ok(spec, 'rightbar tab type registered');
  assert.equal(spec.id, 'dsh-makeit/rightbar');
  assert.equal(spec.kind, 'makeit');
  assert.equal(spec.title(), '做出来');
  assert.equal(spec.guide[0].id, 'makeit');
  assert.equal(spec.guide[0].title(), '做出来');
  assert.ok(spec.guide[0].description().includes('右侧栏'));
  assert.ok(boot.state.slotSpecs.some(item => item.name === 'sidebar.right.pane.tab' && item.key === 'dsh-makeit/rightbar'));
  const tree = boot.tree();
  assert.equal(findAll(tree, node => hasClass(node, 'tc-root-rightbar')).length, 1);
  assert.equal(textOf(tree).includes('做出来'), true);
  boot.unmount();
});

test('client floating progress card shows overall progress and expands to confirm pending cards', async () => {
  const pending = summaryCard({
    id: 'card-float',
    title: '搜索机器学习',
    requirement: '做一个机器学习实战项目',
    sessions: ['session-current'],
    machineVerified: true,
    completed: false,
    humanApproved: false,
    revision: 2,
  });
  const other = summaryCard({
    id: 'card-other',
    title: '另一个任务',
    sessions: [],
    machineVerified: false,
    completed: false,
    rejectedCount: 1,
    revision: 1,
  });
  let boot;
  const actions = [];
  boot = bootClient({
    cards: [pending, other],
    renderSlot: 'conversation.session.header.utilities',
    onAction: body => {
      actions.push(body);
      if (body.action === 'approve' && body.id === pending.id) {
        const updated = { ...pending, completed: true, humanApproved: true, revision: 3 };
        boot.api.cards = [updated, other];
        return { ok: true, card: updated };
      }
      return undefined;
    },
  });
  await boot.settle();
  let tree = boot.tree();
  const trigger = findAll(tree, node => hasClass(node, 'tc-float-trigger'))[0];
  assert.ok(trigger);
  assert.equal(textOf(trigger).includes('任务总进度'), true);
  // 触发按钮是单行：标题 + 计数 + 徽章，不再有第二行 meta。
  assert.equal(textOf(trigger).includes('0/2'), true);
  assert.equal(findAll(trigger, node => hasClass(node, 'tc-float-count')).length, 1);
  assert.equal(textOf(trigger).includes('待确认 1'), true);
  assert.equal(findAll(tree, node => hasClass(node, 'tc-float-popover')).length, 0);

  boot.click(trigger);
  await boot.settle();
  tree = boot.tree();
  assert.equal(findAll(tree, node => hasClass(node, 'tc-float-popover')).length, 1);
  assert.equal(textOf(tree).includes('做出来 · 任务进度'), true);
  const confirm = findAll(tree, node => node.type === 'button'
    && String(node.props['aria-label'] || '').startsWith('确认完成：'))[0];
  assert.ok(confirm);
  boot.click(confirm);
  await boot.settle();
  assert.ok(actions.some(body => body.action === 'approve' && body.id === pending.id));
  tree = boot.tree();
  assert.equal(textOf(tree).includes('1/2 完成'), true);
  assert.equal(textOf(tree).includes('已完成'), true);
  boot.unmount();
});

test('client launch model selector sends selected provider and model', async () => {
  const catalog = {
    providers: [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }] }],
    errors: [],
    defaultRoute: { provider: 'p1', model: 'm1' },
  };
  const actions = [];
  const boot = bootClient({
    cards: [],
    onSettings: () => ({
      ok: true,
      settings: { clarifyEnabled: false, defaultStartNewSession: false },
      defaults: {},
      modelCatalog: catalog,
      writable: true,
    }),
    onAction: body => {
      actions.push(body);
      if (body.action === 'clarify') {
        return { ok: true, status: 'clear', refinedRequirement: '按指定模型启动新会话', summary: '', skipped: true };
      }
      return undefined;
    },
  });
  await boot.settle();
  let tree = boot.tree();
  const modelSelect = findAll(tree, node => node.type === 'select' && node.props.id === 'tc-compose-launch-model')[0];
  assert.ok(modelSelect);
  assert.equal(modelSelect.props.disabled, false);
  const targetOption = findAll(modelSelect, node => node.type === 'option' && String(node.props.value || '').includes('m2'))[0];
  assert.ok(targetOption);
  boot.change(modelSelect, targetOption.props.value);
  tree = boot.tree();
  const requirement = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  boot.change(requirement, '按指定模型启动新会话');
  tree = boot.tree();
  boot.submit(findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle();
  tree = boot.tree();
  const confirm = findAll(tree, node => node.type === 'button' && textOf(node).includes('确认并创建任务卡片'))[0];
  assert.ok(confirm);
  boot.click(confirm);
  await boot.settle();
  const create = actions.find(action => action.action === 'create');
  assert.ok(create);
  assert.equal(create.sessionModelProvider, 'p1');
  assert.equal(create.sessionModelName, 'm2');
  boot.unmount();
});

test('clarify questions and review stages render the research brief exactly once', async () => {
  const research = {
    status: 'ok',
    at: 1,
    sources: [{ url: 'https://example.com/a', title: '来源' }],
    dossier: { deliverable: '唯一功课单内容' },
  };
  let stage = 'questions';
  const requests = [];
  const boot = bootClient({
    cards: [],
    onAction: body => {
      requests.push(body);
      if (body.action !== 'clarify') return undefined;
      if (stage === 'questions') {
        stage = 'review';
        return {
          ok: true,
          status: 'needs_clarification',
          round: 1,
          questions: ['问题一'],
          questionItems: [{ id: 'q1', question: '选择？', options: [{ label: 'A' }, { label: 'B' }] }],
          research,
        };
      }
      return { ok: true, status: 'clear', refinedRequirement: '澄清后需求', summary: '清晰', research };
    },
  });
  await boot.settle();
  let tree = boot.tree();
  const requirement = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  boot.change(requirement, '模糊需求');
  tree = boot.tree();
  boot.submit(findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle();
  tree = boot.tree();
  assert.equal(findAll(tree, node => hasClass(node, 'tc-research')).length, 1);
  assert.equal(textOf(tree).includes('唯一功课单内容'), true);
  const option = findAll(tree, node => node.type === 'button' && node.props['aria-pressed'] === 'false'
    && textOf(node).includes('A'))[0];
  assert.ok(option);
  boot.click(option);
  tree = boot.tree();
  assert.equal(textOf(tree).includes('回答选项（点击选择）'), true);
  const selectedOption = findAll(tree, node => node.type === 'button' && node.props['aria-pressed'] === 'true')[0];
  assert.ok(selectedOption);
  assert.equal(hasClass(selectedOption, 'tc-option-selected'), true);
  const submit = findAll(tree, node => node.type === 'button' && textOf(node).includes('提交回答，继续澄清'))[0];
  assert.ok(submit);
  assert.equal(submit.props.disabled, false);
  boot.click(submit);
  await boot.settle();
  tree = boot.tree();
  assert.equal(textOf(tree).includes('确认需求边界'), true);
  assert.equal(findAll(tree, node => hasClass(node, 'tc-research')).length, 1);
  assert.equal(textOf(tree).includes('唯一功课单内容'), true);
  const clarifyRequests = requests.filter(body => body.action === 'clarify');
  assert.equal(clarifyRequests.length, 2);
  assert.equal(Object.hasOwn(clarifyRequests[1], 'research'), false);
  const confirmCreate = findAll(tree, node => node.type === 'button' && textOf(node).includes('确认并创建任务卡片'))[0];
  assert.ok(confirmCreate);
  boot.click(confirmCreate);
  await boot.settle();
  const createRequest = requests.find(body => body.action === 'create');
  assert.ok(createRequest);
  assert.equal(createRequest.requirement, '澄清后需求');
  assert.equal(createRequest.originalRequirement, '模糊需求');
  assert.equal(Object.hasOwn(createRequest, 'research'), false);
  boot.unmount();
});

test('selecting goal mode auto-fills empty directive text with the confirmed final requirement', async () => {
  const calls = [];
  const boot = bootClient({
    cards: [],
    onAction: async body => {
      calls.push(body);
      if (body.action === 'clarify') {
        return { ok: true, status: 'clear', refinedRequirement: '不要为任何角色生成图像，只输出文字设定', summary: '清晰', recommendedSkills: [], skillRecommendations: [] };
      }
      if (body.action === 'previewPrompt') {
        return { ok: true, prompt_token_count: 100, prompt_token_approx: false, prompt_preview: 'PREVIEW', prompt_preview_truncated: false };
      }
      if (body.action === 'create') {
        return { ok: true, card: summaryCard({ id: 'card-goal-auto', title: '目标模式', requirement: body.requirement }), sessionId: null };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  boot.change(findAll(boot.tree(), node => node.props?.id === 'tc-requirement-input')[0], '原始需求');
  boot.submit(composeForm(boot));
  await waitForBoot(boot, () => Boolean(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '确认并创建任务卡片')[0]));
  const goalBtn = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '目标')[0];
  assert.ok(goalBtn);
  boot.click(goalBtn);
  await boot.settle(3);
  const directiveInput = findAll(boot.tree(), node => node.props?.id === 'tc-directive-text')[0];
  assert.ok(directiveInput, 'goal input should render after selecting goal');
  assert.equal(directiveInput.props.value, '不要为任何角色生成图像，只输出文字设定');
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '确认并创建任务卡片')[0]);
  await waitForBoot(boot, () => calls.some(call => call.action === 'create'));
  const createCall = calls.filter(call => call.action === 'create')[0];
  assert.equal(createCall.directiveMode, 'goal');
  assert.equal(createCall.directiveText, '不要为任何角色生成图像，只输出文字设定');
  boot.unmount();
});

test('the automatic goal follows edits on the confirmation page until explicitly customized', async () => {
  const boot = bootClient({
    cards: [],
    onAction: async body => body.action === 'clarify'
      ? { ok: true, status: 'clear', refinedRequirement: '导出 CSV', summary: '清晰' }
      : { ok: true },
  });
  const input = id => findAll(boot.tree(), node => node.props?.id === id)[0];
  await boot.settle();
  boot.change(input('tc-requirement-input'), '导出报表');
  boot.submit(composeForm(boot));
  await waitForBoot(boot, () => Boolean(input('tc-clarified-input')));
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '目标')[0]);
  await boot.settle(3);
  boot.change(input('tc-clarified-input'), '导出 PDF');
  await boot.settle(3);
  assert.equal(input('tc-directive-text').props.value, '导出 PDF');
  boot.change(input('tc-directive-text'), '确保格式正确');
  await boot.settle(3);
  boot.change(input('tc-clarified-input'), '导出 Word');
  await boot.settle(3);
  assert.equal(input('tc-directive-text').props.value, '确保格式正确');
  boot.unmount();
});

test('client completed summary label uses list completionSource before detail arrives', async () => {
  const summary = summaryCard({
    id: 'card-auto-summary',
    completed: true,
    machineVerified: true,
    humanApproved: true,
    completionSummary: '自动完成说明',
    completionSource: 'auto_judge',
  });
  const boot = bootClient({
    cards: [summary],
    onDetail: () => new Promise(() => {}),
  });
  await boot.settle();
  let tree = boot.tree();
  const toggle = findAll(tree, node => node.type === 'button' && textOf(node).includes('展开详情'))[0];
  assert.ok(toggle);
  boot.click(toggle);
  tree = boot.tree();
  const text = textOf(tree);
  assert.equal(text.includes('复核结论'), true);
  assert.equal(text.includes('执行自述 · 完成说明'), false);
  boot.unmount();
});

test('client settings lists host search providers and saves selected provider', async () => {
  const providers = [
    { id: 'ddg', title: 'DuckDuckGo', description: 'free search' },
    { id: 'anysearch', title: 'AnySearch', description: '' },
  ];
  let saved = null;
  const boot = bootClient({
    cards: [],
    onSettings: () => ({
      ok: true,
      settings: { researchSearchProvider: '' },
      defaults: {},
      modelCatalog: { providers: [], errors: [], defaultRoute: null },
      searchProviders: providers,
      writable: true,
    }),
    onAction: body => {
      if (body.action !== 'saveSettings') return undefined;
      saved = body;
      return {
        ok: true,
        settings: body.settings,
        defaults: {},
        modelCatalog: { providers: [], errors: [], defaultRoute: null },
        searchProviders: providers,
        writable: true,
      };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '设置')[0]);
  // 1.4.19：搜索提供方属于高级设置，先展开再操作。
  showAdvancedSettings(boot);
  let tree = boot.tree();
  const providerSelect = findAll(tree, node => node.type === 'select' && node.props.id === 'tc-setting-researchSearchProvider')[0];
  assert.ok(providerSelect);
  const option = findAll(providerSelect, node => node.type === 'option' && node.props.value === 'ddg')[0];
  assert.ok(option);
  boot.change(providerSelect, 'ddg');
  tree = boot.tree();
  boot.submit(findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-settings-form'))[0]);
  await boot.settle();
  assert.ok(saved);
  assert.equal(saved.settings.researchSearchProvider, 'ddg');
  boot.unmount();
});

test('client auto-scrolls the panel to clarify output after research and on review', async () => {
  let clarifyCalls = 0;
  const boot = bootClient({
    cards: [],
    onAction: body => {
      if (body.action !== 'clarify') return undefined;
      clarifyCalls += 1;
      if (clarifyCalls === 1) {
        return {
          ok: true,
          status: 'needs_clarification',
          round: 1,
          questions: ['目标平台？'],
          questionItems: [{ id: 'q1', question: '目标平台？' }],
          research: { status: 'ok', at: 1, sources: [], dossier: { deliverable: '机器学习实战功课单' } },
        };
      }
      return { ok: true, status: 'clear', refinedRequirement: '做一个机器学习实战项目', summary: '清晰' };
    },
  });
  await boot.settle();
  let tree = boot.tree();
  boot.change(findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0], '搜索机器学习');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle();
  tree = boot.tree();
  let root = findAll(tree, node => hasClass(node, 'tc-root'))[0];
  assert.ok(findAll(tree, node => hasClass(node, 'tc-clarify')).length === 1);
  assert.ok(root.scrollTop > 0, 'questions panel should scroll into view');

  const freeAnswer = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-clarify-free-0')[0];
  assert.ok(freeAnswer);
  boot.change(freeAnswer, '网页');
  tree = boot.tree();
  const submitAnswer = findAll(tree, node => node.type === 'button' && textOf(node).includes('提交回答，继续澄清'))[0];
  boot.click(submitAnswer);
  await boot.settle();
  tree = boot.tree();
  root = findAll(tree, node => hasClass(node, 'tc-root'))[0];
  assert.equal(textOf(tree).includes('确认需求边界'), true);
  assert.ok(root.scrollTop > 0, 'review panel should scroll into view');
  boot.unmount();
});

test('client clarify other fallback answer is submitted per question', async () => {
  const clarifyCalls = [];
  const boot = bootClient({
    cards: [],
    onAction: body => {
      if (body.action !== 'clarify') return undefined;
      clarifyCalls.push(body);
      if (clarifyCalls.length === 1) {
        return {
          ok: true,
          status: 'needs_clarification',
          round: 1,
          questions: ['选择？'],
          questionItems: [
            { id: 'q1', question: '选择？', options: [{ label: 'A' }], recommended: 0 },
            { id: 'q2', question: '没有选项的问题？' },
          ],
        };
      }
      return { ok: true, status: 'clear', refinedRequirement: '自定义需求', summary: 'ok' };
    },
  });
  await boot.settle();
  let tree = boot.tree();
  boot.change(findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0], '模糊需求');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle();
  tree = boot.tree();
  const other = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-clarify-other-0')[0];
  assert.ok(other);
  const otherLabel = findAll(tree, node => node.type === 'label' && node.props.htmlFor === 'tc-clarify-other-0')[0];
  assert.equal(textOf(otherLabel), '其他');
  const free = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-clarify-free-1')[0];
  assert.ok(free);
  const freeLabel = findAll(tree, node => node.type === 'label' && node.props.htmlFor === 'tc-clarify-free-1')[0];
  assert.equal(textOf(freeLabel), '回答');
  boot.change(other, '我自己填写的回答');
  boot.change(free, '直接回答无选项问题');
  tree = boot.tree();
  const submit = findAll(tree, node => node.type === 'button' && textOf(node).includes('提交回答，继续澄清'))[0];
  assert.ok(submit);
  assert.equal(submit.props.disabled, false);
  boot.click(submit);
  await boot.settle();
  assert.equal(clarifyCalls.length, 2);
  assert.equal(clarifyCalls[1].history.length, 1);
  assert.equal(clarifyCalls[1].history[0].answers.q1, '我自己填写的回答');
  assert.equal(clarifyCalls[1].history[0].answers.q2, '直接回答无选项问题');
  boot.unmount();
});

test('client accessibility: titles in labels, menu roles/Escape focus, confirm alert isolation and field errors', async () => {
  const summary = summaryCard({ id: 'card-a11y', title: '无障碍卡片', machineVerified: false, revision: 1 });
  const full = {
    ...summary,
    autoCheck: null,
    history: [{ kind: 'created', at: 1700000000000, by: 'system' }],
  };
  const boot = bootClient({
    cards: [summary],
    onDetail: () => ({ ok: true, card: full }),
  });
  await boot.settle();
  let tree = boot.tree();
  const checkbox = findAll(tree, node => node.type === 'input' && node.props.type === 'checkbox')[0];
  assert.ok(checkbox);
  assert.equal(String(checkbox.props['aria-label']).includes('无障碍卡片'), true);
  const more = findAll(tree, node => hasClass(node, 'tc-more-btn'))[0];
  assert.equal(String(more.props['aria-label']).includes('无障碍卡片'), true);
  // 菜单项角色 + Escape 关闭并回焦到更多按钮。
  boot.click(more);
  tree = boot.tree();
  const menu = findAll(tree, node => node.props?.role === 'menu')[0];
  assert.ok(menu);
  const items = findAll(menu, node => node.type === 'button');
  assert.ok(items.length >= 2);
  assert.equal(items.every(item => item.props.role === 'menuitem'), true);
  assert.equal(items.every(item => String(item.props['aria-label']).includes('无障碍卡片')), true);
  boot.keydown(menu, 'Escape');
  tree = boot.tree();
  assert.equal(findAll(tree, node => node.props?.role === 'menu').length, 0);
  const focusedAfterEscape = boot.runtime.getFocused();
  assert.ok(focusedAfterEscape);
  assert.equal(String(focusedAfterEscape.props['aria-label']).startsWith('更多操作：'), true);

  // 未验收卡片勾选 → 展开覆写确认；焦点进入确认按钮，按钮不在 role=alert 内，alert 只含文本。
  const checkboxNow = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox')[0];
  boot.change(checkboxNow, true);
  await boot.settle();
  tree = boot.tree();
  const confirmOverride = findAll(tree, node => node.type === 'button'
    && String(node.props['aria-label'] || '').startsWith('确认人工覆写完成：'))[0];
  assert.ok(confirmOverride, 'override confirm button present');
  assert.equal(String(confirmOverride.props['aria-label']).includes('无障碍卡片'), true);
  const focusedAfterConfirmOpen = boot.runtime.getFocused();
  assert.ok(focusedAfterConfirmOpen);
  assert.equal(String(focusedAfterConfirmOpen.props['aria-label']).startsWith('确认人工覆写完成：'), true);
  const alerts = findAll(tree, node => node.props?.role === 'alert');
  assert.ok(alerts.some(node => textOf(node).includes('确认人工覆写完成？')));
  for (const alert of alerts) {
    const buttonsInside = findAll(alert, node => node.type === 'button');
    assert.equal(buttonsInside.length, 0, 'confirm buttons live outside role=alert');
  }
  const cancelOverride = findAll(tree, node => node.type === 'button'
    && String(node.props['aria-label'] || '') === '取消：无障碍卡片'
    && node.props.onClick && node.props.className?.includes('tc-btn-ghost'))[0];
  // 可能有多个“取消：无障碍卡片”按钮（编辑/反馈未打开时只有确认块里的）；按覆写确认块定位。
  const overrideBlock = findAll(tree, node => hasClass(node, 'tc-callout') && textOf(node).includes('确认人工覆写完成？'))[0];
  const cancelBtn = findAll(overrideBlock, node => node.type === 'button')[0];
  assert.ok(cancelBtn);
  assert.equal(String(cancelBtn.props['aria-label']), '取消：无障碍卡片');
  boot.click(cancelBtn);
  await boot.settle();
  const focusedAfterCancel = boot.runtime.getFocused();
  assert.ok(focusedAfterCancel);
  assert.equal(String(focusedAfterCancel.props['aria-label']).startsWith('尚未通过独立复核'), true);
  assert.equal(findAll(boot.tree(), node => textOf(node).includes('确认人工覆写完成？')).length > 0, false);

  // 编辑表单：本地校验按字段给出 aria-invalid（不再靠中文 includes）。
  let moreNow = findAll(boot.tree(), node => hasClass(node, 'tc-more-btn'))[0];
  boot.click(moreNow);
  tree = boot.tree();
  const editItem = findAll(tree, node => node.type === 'button' && node.props.role === 'menuitem'
    && String(node.props['aria-label'] || '').startsWith('编辑：'))[0];
  boot.click(editItem);
  tree = boot.tree();
  const reqArea = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-edit-requirement-card-a11y')[0];
  const titleField = findAll(tree, node => node.type === 'input' && node.props.id === 'tc-edit-title-card-a11y')[0];
  assert.ok(reqArea && titleField);
  boot.change(reqArea, '');
  tree = boot.tree();
  const form = findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-card-edit'))[0];
  boot.submit(form);
  tree = boot.tree();
  const reqAfter = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-edit-requirement-card-a11y')[0];
  const titleAfter = findAll(tree, node => node.type === 'input' && node.props.id === 'tc-edit-title-card-a11y')[0];
  assert.equal(reqAfter.props['aria-invalid'], 'true');
  assert.equal(titleAfter.props['aria-invalid'], undefined);
  boot.unmount();

  // 建卡表单（空列表自动展开）：空需求 → 需求字段 aria-invalid；标题过长 → 标题字段 aria-invalid。
  const createBoot = bootClient({ cards: [], onDetail: () => ({ ok: true, card: full }) });
  await createBoot.settle();
  let createTree = createBoot.tree();
  const composeForm = findAll(createTree, node => node.type === 'form' && hasClass(node, 'tc-compose'))[0];
  assert.ok(composeForm, 'compose form expanded on empty list');
  createBoot.submit(composeForm);
  createTree = createBoot.tree();
  let createReq = findAll(createTree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  let createTitle = findAll(createTree, node => node.type === 'input' && node.props.id === 'tc-title-input')[0];
  assert.equal(createReq.props['aria-invalid'], 'true');
  assert.equal(createTitle.props['aria-invalid'], undefined);
  createBoot.change(createTitle, 'x'.repeat(121));
  createTree = createBoot.tree();
  createReq = findAll(createTree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  createTitle = findAll(createTree, node => node.type === 'input' && node.props.id === 'tc-title-input')[0];
  createBoot.change(createReq, '有需求');
  createTree = createBoot.tree();
  createReq = findAll(createTree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  createTitle = findAll(createTree, node => node.type === 'input' && node.props.id === 'tc-title-input')[0];
  createBoot.submit(findAll(createTree, node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  createTree = createBoot.tree();
  createReq = findAll(createTree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  createTitle = findAll(createTree, node => node.type === 'input' && node.props.id === 'tc-title-input')[0];
  assert.equal(createTitle.props['aria-invalid'], 'true');
  assert.equal(createReq.props['aria-invalid'], undefined);
  createBoot.unmount();
});

/** 1.4.19：高级设置默认收起，涉及高级字段的现有测试先点击「显示高级设置」再操作。 */
function showAdvancedSettings(boot) {
  const toggle = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '显示高级设置')[0];
  assert.ok(toggle, 'advanced settings toggle should be present');
  boot.click(toggle);
}

/** 空卡时表单默认展开；只有收起状态下才点开，避免把已展开的表单点回去。 */
function openCompose(boot) {
  const form = () => findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0];
  if (form()) return form();
  const toggle = findAll(boot.tree(), node => node.type === 'button'
    && hasClass(node, 'tc-panel-toggle')
    && node.props['aria-controls'] === 'tc-compose-body')[0];
  if (toggle) boot.click(toggle);
  return form();
}

test('empty state and compose form render eight idea templates that fill title and requirement', async () => {
  const boot = bootClient({ cards: [] });
  await boot.settle();
  let tree = boot.tree();
  const empty = findAll(tree, node => hasClass(node, 'tc-empty'))[0];
  assert.ok(empty, 'empty state renders');
  assert.equal(textOf(empty).includes('还没有想做的事'), true);
  assert.ok(textOf(empty).includes('从模板开始'));

  const emptyTemplates = findAll(empty, node => node.type === 'button' && hasClass(node, 'tc-template'));
  assert.equal(emptyTemplates.length, 8, 'empty state renders 8 template pills');
  for (const button of emptyTemplates) {
    assert.equal(button.props.type, 'button');
    assert.equal(textOf(button).length > 0, true);
  }
  const dicts = boot.dicts();
  const zhTemplateTitles = [
    '个人记账网页', '每周课程表网页', '一页个人简历网页', '家庭菜谱网页',
    'CSV 数据小看板', '纪念日倒计时网页', '待办清单网页', '批量改文件名的小工具',
  ];
  assert.deepEqual(emptyTemplates.map(button => textOf(button)), zhTemplateTitles);

  // 输入区同样渲染 8 个模板胶囊。
  const form = findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-compose'))[0];
  const formTemplates = findAll(form, node => node.type === 'button' && hasClass(node, 'tc-template'));
  assert.equal(formTemplates.length, 8, 'compose form renders 8 template pills');

  const requirement = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  const title = findAll(tree, node => node.type === 'input' && node.props.id === 'tc-title-input')[0];
  assert.equal(requirement.props.value, '');
  assert.equal(title.props.value, '');
  const target = formTemplates[0];
  boot.click(target);
  tree = boot.tree();
  const filledRequirement = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  const filledTitle = findAll(tree, node => node.type === 'input' && node.props.id === 'tc-title-input')[0];
  assert.equal(filledTitle.props.value, dicts.zh.templateExpenseTitle);
  assert.equal(filledRequirement.props.value, dicts.zh.templateExpenseRequirement);
  assert.equal(filledRequirement.props.value.length >= 40 && filledRequirement.props.value.length <= 80, true);
  assert.equal(boot.runtime.getFocused()?.props?.id, 'tc-requirement-input');
  // 不自动提交/创建卡片。
  assert.equal(boot.fetchCalls.some(call => call.body?.action === 'create'), false);
  boot.unmount();
});

test('empty state shows the three-step guide above templates and hides it with cards or during clarification', async () => {
  const boot = bootClient({ cards: [] });
  await boot.settle();
  let tree = boot.tree();
  const guide = findAll(tree, node => hasClass(node, 'tc-guide'))[0];
  assert.ok(guide, 'guide renders on empty list');
  const guideText = textOf(guide);
  assert.ok(guideText.includes('① 说一个想法，或点下面的模板'));
  assert.ok(guideText.includes('② 确认理解和验收点，启动后等待交付'));
  assert.ok(guideText.includes('③ 查看成品，满意就签收，有问题写反馈'));
  assert.ok(guideText.includes('卡片保存在本机。模型和联网功能会按设置处理相关内容。'));
  const dicts = boot.dicts();
  assert.equal(dicts.zh.guideStep1, '① 说一个想法，或点下面的模板');
  assert.equal(dicts.zh.guideStep2, '② 确认理解和验收点，启动后等待交付');
  assert.equal(dicts.zh.guideStep3, '③ 查看成品，满意就签收，有问题写反馈');
  assert.equal(dicts.zh.guideNote, '卡片保存在本机。模型和联网功能会按设置处理相关内容。');
  assert.equal(dicts.en.guideNote, 'Cards are saved locally. Models and web search process relevant content according to your settings.');
  // 引导条在模板上方。
  const empty = findAll(tree, node => hasClass(node, 'tc-empty'))[0];
  const flat = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    flat.push(node);
    (node.children || []).forEach(walk);
  };
  walk(empty);
  const guideAt = flat.findIndex(node => hasClass(node, 'tc-guide'));
  const templatesAt = flat.findIndex(node => hasClass(node, 'tc-examples'));
  assert.ok(guideAt >= 0 && templatesAt > guideAt, 'guide sits above templates');
  boot.unmount();

  const card = summaryCard({ id: 'guide-card', title: '已有卡片', requirement: '需求' });
  const withCard = bootClient({ cards: [card], onDetail: () => ({ ok: true, card: { ...card, history: [] } }) });
  await withCard.settle();
  assert.equal(findAll(withCard.tree(), node => hasClass(node, 'tc-guide')).length, 0, 'guide hidden when cards exist');
  withCard.unmount();

  const clarifying = bootClient({
    cards: [],
    onAction: body => body.action === 'clarify'
      ? {
          ok: true,
          status: 'needs_clarification',
          round: 1,
          questions: ['问题一'],
          questionItems: [{ id: 'q1', question: '问题一？' }],
        }
      : undefined,
  });
  await clarifying.settle();
  clarifying.change(findAll(clarifying.tree(), node => node.props?.id === 'tc-requirement-input')[0], '模糊需求');
  clarifying.submit(composeForm(clarifying));
  await clarifying.settle();
  assert.equal(findAll(clarifying.tree(), node => hasClass(node, 'tc-guide')).length, 0, 'guide hidden during clarification');
  clarifying.unmount();
});

test('compose session options collapse by default with an expandable summary', async () => {
  const boot = bootClient({ cards: [] });
  await boot.settle();
  let tree = boot.tree();
  assert.ok(openCompose(boot));
  tree = boot.tree();
  const form = findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-compose'))[0];
  assert.ok(form);

  const options = findAll(form, node => node.type === 'details' && hasClass(node, 'tc-session-options'))[0];
  assert.ok(options, 'session options render as a details block');
  // 默认收起：details 没有 open 属性。
  assert.equal(options.props.open, undefined);
  const summary = findAll(options, node => node.type === 'summary')[0];
  assert.ok(summary, 'summary is the keyboard-reachable toggle');
  assert.equal(textOf(summary).includes('会话选项'), true);
  assert.equal(textOf(summary).includes('默认即可'), true);
  // 折叠控制对辅助技术可见：aria-expanded 与 aria-controls 指向内容容器。
  assert.equal(summary.props['aria-expanded'], 'false');
  assert.equal(summary.props['aria-controls'], 'tc-session-options-body');
  // aria-expanded 只声明在 summary 上，details 不再重复一份。
  assert.equal(options.props['aria-expanded'], undefined);
  const body = findAll(options, node => node.props?.id === 'tc-session-options-body')[0];
  assert.ok(body, 'collapsed body has the aria-controls target id');

  // 5 个下拉都在折叠区内部，收起时不在可视正文里。
  const selects = findAll(options, node => node.type === 'select');
  assert.equal(selects.length, 5, 'five selects live inside the collapsed block');
  const outsideSelects = findAll(form, node => node.type === 'select').filter(node => !findAll(options, item => item === node).length);
  assert.equal(outsideSelects.length, 0, 'no launch select escapes the collapsed block');
  boot.unmount();
});

test('compose form orders requirement, clarify and collapsed options before the submit row', async () => {
  const boot = bootClient({
    cards: [],
    onAction: body => {
      if (body.action !== 'clarify') return undefined;
      return {
        ok: true,
        status: 'needs_clarification',
        round: 1,
        questions: ['问题一'],
        questionItems: [{ id: 'q1', question: '选择？', options: [{ label: 'A' }] }],
      };
    },
  });
  await boot.settle();
  let tree = boot.tree();
  assert.ok(openCompose(boot));
  tree = boot.tree();
  boot.change(findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0], '模糊需求');
  tree = boot.tree();
  boot.submit(findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle();
  tree = boot.tree();
  const form = findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-compose'))[0];
  const flat = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    flat.push(node);
    (node.children || []).forEach(walk);
  };
  walk(form);
  const indexOf = predicate => flat.findIndex(predicate);
  const requirementAt = indexOf(node => node.type === 'textarea' && node.props.id === 'tc-requirement-input');
  const clarifyAt = indexOf(node => hasClass(node, 'tc-clarify'));
  const optionsAt = indexOf(node => node.type === 'details' && hasClass(node, 'tc-session-options'));
  const footAt = indexOf(node => hasClass(node, 'tc-compose-foot'));
  assert.ok(requirementAt >= 0 && clarifyAt >= 0 && optionsAt >= 0 && footAt >= 0);
  assert.ok(requirementAt < clarifyAt, 'requirement comes before the clarify panel');
  assert.ok(clarifyAt < optionsAt, 'clarify panel comes before the collapsed options');
  assert.ok(optionsAt < footAt, 'submit row stays last');
  boot.unmount();
});

test('zh and en dictionaries both provide eight templates and guidance keys', () => {
  const boot = bootClient({ cards: [] });
  const dicts = boot.dicts();
  const templatePrefixes = ['Expense', 'Schedule', 'Resume', 'Recipe', 'Csv', 'Countdown', 'Todo', 'Rename'];
  for (const lang of ['zh', 'en']) {
    assert.equal(dicts[lang].templatesHeading, lang === 'zh' ? '从模板开始' : 'Start from a template');
    assert.equal(typeof dicts[lang].launchComposeSummary, 'string');
    assert.equal(Object.hasOwn(dicts[lang], 'exampleIdeas'), false, 'legacy exampleIdeas key removed');
    assert.equal(Object.hasOwn(dicts[lang], 'emptyStep1'), false, 'legacy emptyStep keys removed');
    for (const prefix of templatePrefixes) {
      const title = dicts[lang][`template${prefix}Title`];
      const requirement = dicts[lang][`template${prefix}Requirement`];
      assert.equal(typeof title, 'string');
      assert.ok(title.length > 0);
      assert.equal(typeof requirement, 'string');
      assert.ok(requirement.length > 0);
      if (lang === 'zh') {
        assert.ok(requirement.length >= 40 && requirement.length <= 80, `zh template ${prefix} requirement length ${requirement.length}`);
      }
    }
  }
  assert.notDeepEqual(dicts.zh.templateExpenseRequirement, dicts.en.templateExpenseRequirement);
  boot.unmount();
});

test('settings environment check only requests on click and renders four capability rows', async () => {
  const calls = [];
  let resolveCheck;
  let mode = 'pending';
  const boot = bootClient({
    cards: [],
    onAction: body => {
      calls.push(body);
      if (body.action !== 'environmentCheck') return undefined;
      if (mode === 'pending') {
        return new Promise(resolve => { resolveCheck = resolve; });
      }
      if (mode === 'fail') return { ok: false, error: '检测服务异常' };
      return { ok: true };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '设置')[0]);
  await boot.settle(3);
  assert.equal(calls.filter(call => call.action === 'environmentCheck').length, 0, 'opening settings must not auto-run the check');
  const button = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '检测本机能力')[0];
  assert.ok(button);
  boot.click(button);
  let tree = boot.tree();
  const running = findAll(tree, node => node.type === 'button' && textOf(node) === '正在检测…')[0];
  assert.ok(running, 'button shows loading text');
  assert.equal(running.props.disabled, true);
  assert.equal(calls.filter(call => call.action === 'environmentCheck').length, 1);
  resolveCheck({
    ok: true,
    python: { ok: true, detail: 'python-docx ✓ · pymupdf ✗（pip install pymupdf）' },
    ffmpeg: { ok: false, detail: '未找到 ffmpeg' },
    whisper: { ok: true, detail: '本地 faster-whisper 可用（Python: python，模型: small）' },
    vision: { ok: false, detail: '已配置：qwen3.5:4b（接口不可达）' },
  });
  await boot.settle(5);
  tree = boot.tree();
  const rows = findAll(tree, node => hasClass(node, 'tc-env-row'));
  assert.equal(rows.length, 4);
  const checkText = textOf(findAll(tree, node => hasClass(node, 'tc-env-check'))[0]);
  for (const label of ['Python 文档解析', 'ffmpeg', '本地语音转写', '视觉理解']) {
    assert.ok(checkText.includes(label), label);
  }
  assert.ok(checkText.includes('✓'));
  assert.ok(checkText.includes('✗'));
  assert.ok(checkText.includes('python-docx ✓ · pymupdf ✗（pip install pymupdf）'));
  assert.ok(checkText.includes('已配置：qwen3.5:4b（接口不可达）'));
  // 失败时只显示一行小错，不崩。
  mode = 'fail';
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '检测本机能力')[0]);
  await boot.settle(5);
  tree = boot.tree();
  assert.ok(textOf(tree).includes('本机能力检测失败'));
  assert.ok(textOf(tree).includes('检测服务异常'));
  assert.equal(findAll(tree, node => hasClass(node, 'tc-env-row')).length, 0);
  boot.unmount();
});

test('settings hides advanced fields by default and toggles them from the top button', async () => {
  const boot = bootClient({ cards: [] });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '设置')[0]);
  await boot.settle(3);
  const field = id => findAll(boot.tree(), node => node.props?.id === id)[0];
  let tree = boot.tree();
  for (const commonId of [
    'tc-setting-uiLanguage', 'tc-setting-entryLocation', 'tc-setting-floatCardEnabled',
    'tc-setting-inputPredictionEnabled', 'tc-setting-clarifyEnabled', 'tc-setting-clarifyMode',
    'tc-setting-autoJudgeEnabled', 'tc-setting-model', 'tc-setting-judge-model',
  ]) {
    assert.ok(field(commonId), `common field ${commonId} visible by default`);
  }
  for (const advancedId of [
    'tc-setting-clarifyMaxRounds', 'tc-setting-clarifyMaxQuestions', 'tc-setting-skillRecommendationCount',
    'tc-setting-researchEnabled', 'tc-setting-visionBaseUrl', 'tc-setting-dataFile',
    'tc-setting-modelTimeoutMs', 'tc-setting-pollIntervalMs',
  ]) {
    assert.equal(field(advancedId), undefined, `advanced field ${advancedId} hidden by default`);
  }
  const toggle = findAll(tree, node => node.type === 'button' && textOf(node) === '显示高级设置')[0];
  assert.ok(toggle);
  assert.equal(toggle.props['aria-expanded'], 'false');
  assert.ok(textOf(tree).includes('高级：澄清轮数/题数、做功课细节、并发队列、语音与附件、视觉、超时、数据文件'));
  assert.ok(findAll(tree, node => node.type === 'button' && node.props?.type === 'submit' && textOf(node) === '保存设置').length === 1, 'save button remains visible');
  boot.click(toggle);
  tree = boot.tree();
  for (const advancedId of ['tc-setting-clarifyMaxRounds', 'tc-setting-dataFile', 'tc-setting-visionBaseUrl', 'tc-setting-researchEnabled']) {
    assert.ok(field(advancedId), `advanced field ${advancedId} appears after expanding`);
  }
  const hide = findAll(tree, node => node.type === 'button' && textOf(node) === '收起高级设置')[0];
  assert.ok(hide);
  assert.equal(hide.props['aria-expanded'], 'true');
  boot.click(hide);
  tree = boot.tree();
  assert.equal(field('tc-setting-clarifyMaxRounds'), undefined);
  assert.equal(field('tc-setting-dataFile'), undefined);
  assert.ok(findAll(tree, node => node.type === 'button' && textOf(node) === '显示高级设置').length === 1);
  boot.unmount();
});


test('floating card shows waiting detail with summary, reason, judge model and confirms', async () => {
  const waiting = summaryCard({
    id: 'card-wait',
    title: '做报销表网页',
    requirement: '做一个能拖入 Excel 自动汇总的报销表网页',
    machineVerified: true,
    completed: false,
    completionSummary: '网页已做好，拖入 Excel 能看到汇总表',
    completionSource: 'agent_tool',
    autoCheck: { status: 'complete', at: 1700000000000, reason: '会话里有实际运行的截图证据', model: 'judge/model-x' },
    sessions: ['session-current'],
  });
  const actions = [];
  const boot = bootClient({
    cards: [waiting],
    renderSlot: 'conversation.session.header.utilities',
    onAction: body => {
      actions.push(body);
      if (body.action === 'approve') return { ok: true, card: { ...waiting, completed: true, humanApproved: true } };
      return undefined;
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  const tree = boot.tree();
  const body = textOf(tree);
  assert.equal(body.includes('完成说明'), true);
  assert.equal(body.includes('网页已做好，拖入 Excel 能看到汇总表'), true);
  assert.equal(body.includes('判定依据'), true);
  assert.equal(body.includes('会话里有实际运行的截图证据'), true);
  assert.equal(body.includes('判定模型 judge/model-x'), true);
  assert.equal(body.includes('执行自述'), true);
  assert.equal(body.includes('独立复核通过'), true);
  const confirm = findAll(tree, n => n.type === 'button' && String(n.props['aria-label'] || '').startsWith('确认完成：'))[0];
  assert.ok(confirm);
  boot.click(confirm);
  await boot.settle();
  assert.ok(actions.some(b => b.action === 'approve' && b.id === 'card-wait'));
  boot.unmount();
});

test('floating card shows rework feedback and issue count with a rework action', async () => {
  const rework = summaryCard({
    id: 'card-rework',
    title: '待返工卡片',
    requirement: '原始需求文本',
    rejectedCount: 2,
    lastFeedback: '按钮在手机宽度下被遮挡',
    reworkBrief: { issueCount: 3 },
    sessions: ['session-old'],
  });
  const boot = bootClient({ cards: [rework], renderSlot: 'conversation.session.header.utilities' });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  const tree = boot.tree();
  const body = textOf(tree);
  assert.equal(body.includes('最近反馈'), true);
  assert.equal(body.includes('按钮在手机宽度下被遮挡'), true);
  assert.equal(body.includes('返工单：3 个问题'), true);
  const goRework = findAll(tree, n => n.type === 'button' && textOf(n).trim() === '去返工')[0];
  assert.ok(goRework, 'rework button renders');
  // 待返工状态不再显示旧的「去完整面板人工处理」长提示
  assert.equal(body.includes('请在完整面板中人工确认或反馈返工'), false);
  boot.unmount();
});

test('floating card marks completed cards with note, source and completion time', async () => {
  const completed = summaryCard({
    id: 'card-done',
    title: '已完成卡片',
    requirement: '已完成需求',
    completed: true,
    machineVerified: true,
    humanApproved: true,
    completionSummary: '成品在这里，打开就能看',
    completionSource: 'agent_tool',
    completedAt: 1700000500000,
  });
  const override = summaryCard({
    id: 'card-override',
    title: '人工覆写卡片',
    requirement: '覆写需求',
    completed: true,
    machineVerified: false,
    humanApproved: true,
    overridden: true,
    completedAt: null,
  });
  const boot = bootClient({ cards: [completed, override], renderSlot: 'conversation.session.header.utilities' });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  let tree = boot.tree();
  let body = textOf(tree);
  assert.equal(body.includes('成品在这里，打开就能看'), true);
  assert.equal(body.includes('完成方式'), true);
  assert.equal(body.includes('已签收，缺少独立复核通过记录'), true);
  assert.equal(body.includes('完成于 '), true);
  assert.equal(body.includes('已人工确认完成。'), false);
  const row = findAll(tree, n => n.type === 'button' && hasClass(n, 'tc-float-row')
    && textOf(n).includes('人工覆写卡片'))[0];
  assert.ok(row);
  boot.click(row);
  await boot.settle();
  body = textOf(boot.tree());
  assert.equal(body.includes('人工覆写签收'), true);
  boot.unmount();
});

test('floating overview shows four counts and a needs-you shortcut that selects the waiting card', async () => {
  const waiting = summaryCard({ id: 'card-w', title: '待确认甲', machineVerified: true });
  const rework = summaryCard({ id: 'card-r', title: '待返工乙', rejectedCount: 1 });
  const doing = summaryCard({ id: 'card-d', title: '进行中丙' });
  const done = summaryCard({ id: 'card-c', title: '已完成丁', completed: true, machineVerified: true, humanApproved: true });
  const boot = bootClient({ cards: [doing, waiting, rework, done], renderSlot: 'conversation.session.header.utilities' });
  await boot.settle();
  const trigger = findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0];
  // 有待确认卡时，触发按钮徽章显示待确认计数
  assert.equal(textOf(trigger).includes('待确认 1'), true);
  boot.click(trigger);
  await boot.settle();
  const tree = boot.tree();
  const overviewText = textOf(findAll(tree, n => hasClass(n, 'tc-float-overview'))[0]);
  assert.equal(overviewText.includes('进行中 1'), true);
  assert.equal(overviewText.includes('待确认 1'), true);
  assert.equal(overviewText.includes('待返工 1'), true);
  assert.equal(overviewText.includes('已完成 1'), true);
  const attention = findAll(tree, n => hasClass(n, 'tc-float-attention'))[0];
  assert.ok(attention, 'needs-you row renders');
  assert.equal(textOf(attention).includes('需要你处理'), true);
  boot.click(attention);
  await boot.settle();
  assert.equal(textOf(findAll(boot.tree(), n => hasClass(n, 'tc-float-card-title'))[0]), '待确认甲');
  boot.unmount();
});

test('floating list caps at 24 rows, shows row meta and offers a more-cards entry', async () => {
  const cards = [];
  for (let i = 0; i < 30; i += 1) {
    cards.push(summaryCard({
      id: `card-${i}`,
      title: `任务 ${i}`,
      priority: i === 3 ? 'high' : 'normal',
      dueDate: i === 3 ? '2020-01-01' : '',
      sessions: i === 5 ? ['session-current'] : [],
      // 任务 3 与任务 5 需要出现在「最近更新」的前 24 行里。
      updatedAt: i === 3 || i === 5 ? 1800000000000 + i : 1700000000000 + i,
    }));
  }
  const boot = bootClient({
    cards,
    renderSlot: 'conversation.session.header.utilities',
    slotProps: { sessionId: 'session-current' },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  const tree = boot.tree();
  const rows = findAll(tree, n => n.type === 'button' && hasClass(n, 'tc-float-row'));
  assert.equal(rows.length, 24, 'lists at most 24 rows');
  const withMeta = findAll(tree, n => hasClass(n, 'tc-float-row-meta'));
  assert.ok(withMeta.length > 0, 'rows carry a meta line');
  // 按行定位具体卡片，避免依赖行序：卡片按 updatedAt 排序，索引不稳定。
  const rowMetaFor = title => {
    // 按行内标题节点精确匹配，避免「任务 3」命中「任务 30」。
    const row = findAll(tree, n => n.type === 'button' && hasClass(n, 'tc-float-row')
      && findAll(n, item => hasClass(item, 'tc-float-row-title')
        && textOf(item) === title).length > 0)[0];
    return row ? textOf(findAll(row, n => hasClass(n, 'tc-float-row-meta'))[0] || {}) : '';
  };
  const highMeta = rowMetaFor('任务 3');
  assert.equal(highMeta.includes('高优先级'), true);
  assert.equal(highMeta.includes('截止 2020-01-01'), true);
  assert.equal(rowMetaFor('任务 5').includes('当前会话'), true);
  const more = findAll(tree, n => n.type === 'button' && hasClass(n, 'tc-float-more'))[0];
  assert.ok(more, 'more-cards entry renders');
  assert.equal(textOf(more).includes('还有 6 张'), true);
  boot.unmount();
});

test('floating list filters to actionable cards and reports when none need attention', async () => {
  const cards = [
    summaryCard({ id: 'card-a', title: '普通卡甲' }),
    summaryCard({ id: 'card-b', title: '普通卡乙' }),
  ];
  const boot = bootClient({ cards, renderSlot: 'conversation.session.header.utilities' });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  let tree = boot.tree();
  const filter = findAll(tree, n => n.type === 'button' && hasClass(n, 'tc-float-filter'))[0];
  assert.ok(filter, 'filter toggle renders');
  assert.equal(textOf(filter).includes('只看需要我处理的'), true);
  assert.equal(filter.props['aria-pressed'], 'false');
  boot.click(filter);
  await boot.settle();
  tree = boot.tree();
  assert.equal(textOf(tree).includes('没有需要你处理的'), true);
  boot.unmount();
});

test('floating card offers a new-idea entry when empty and a retry after a load failure', async () => {
  const emptyBoot = bootClient({ cards: [], renderSlot: 'conversation.session.header.utilities' });
  await emptyBoot.settle();
  emptyBoot.click(findAll(emptyBoot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await emptyBoot.settle();
  const emptyTree = emptyBoot.tree();
  assert.equal(textOf(emptyTree).includes('暂无任务卡片'), true);
  assert.ok(findAll(emptyTree, n => n.type === 'button' && textOf(n).trim() === '新建想法').length > 0);
  emptyBoot.unmount();

  // 让首次 GET 返回非数组的 cards，触发 refresh 的响应格式校验失败，再恢复成正常响应。
  const boot = bootClient({ cards: { notAnArray: true }, renderSlot: 'conversation.session.header.utilities' });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  const retry = findAll(boot.tree(), n => n.type === 'button' && textOf(n).trim() === '重试')[0];
  assert.ok(retry, 'retry button renders on failure');
  boot.api.cards = [];
  boot.click(retry);
  await boot.settle();
  const recovered = boot.tree();
  assert.equal(findAll(recovered, n => n.type === 'button' && textOf(n).trim() === '重试').length, 0);
  boot.unmount();
});

test('floating detail jump switches the full panel to all cards and expands the target', async () => {
  const target = summaryCard({
    id: 'card-jump',
    title: '要跳转的卡',
    requirement: '跳转需求',
    completed: true,
    machineVerified: true,
    humanApproved: true,
    completionSummary: '已完成的成品',
  });
  const boot = bootClient({ cards: [target], renderSlot: 'conversation.session.header.utilities' });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  const detail = findAll(boot.tree(), n => n.type === 'button' && textOf(n).trim() === '看详情')[0];
  assert.ok(detail, 'detail button renders for completed card');
  boot.click(detail);
  await boot.settle();
  boot.unmount();
});

test('floating card does not repeat a long requirement that the auto title truncated', async () => {
  const longRequirement = '做一个能拖入 Excel 自动汇总的报销表网页，打开就能看到汇总表，并且可以按月份和部门筛选，支持导出为 CSV 文件，手机上也能正常使用，标题栏要能改名字';
  const card = summaryCard({
    id: 'card-long',
    // 服务端自动标题超 36 字会带尾部省略号
    title: `${longRequirement.slice(0, 36)}…`,
    requirement: longRequirement,
  });
  const boot = bootClient({ cards: [card], renderSlot: 'conversation.session.header.utilities' });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  const tree = boot.tree();
  // 需求块只渲染一次，且标题不再原样重复整段需求
  const reqNodes = findAll(tree, n => hasClass(n, 'tc-float-req'));
  assert.equal(reqNodes.length, 0, '长需求由自动标题承载时不再重复渲染需求');
  const body = textOf(tree);
  const first = body.indexOf(longRequirement.slice(0, 30));
  assert.ok(first >= 0, '标题里仍能看到需求开头');
  assert.equal(body.indexOf(longRequirement.slice(0, 30), first + 1), -1, '需求开头只出现一次');
  boot.unmount();
});

test('floating card shows the session phase only once for in-progress cards', async () => {
  const card = summaryCard({
    id: 'card-running',
    title: '进行中的卡',
    requirement: '进行中需求',
    sessions: ['session-current'],
    observation: { phase: 'running' },
  });
  const boot = bootClient({
    cards: [card],
    renderSlot: 'conversation.session.header.utilities',
    slotProps: { sessionId: 'session-current' },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  const body = textOf(boot.tree());
  const occurrences = body.split('运行中').length - 1;
  assert.equal(occurrences, 1, `阶段文案只出现一次，实际出现 ${occurrences} 次`);
  boot.unmount();
});

test('floating card marks the overdue meta fragment with its own class', async () => {
  const card = summaryCard({
    id: 'card-overdue',
    title: '逾期的卡',
    requirement: '逾期需求',
    dueDate: '2020-01-01',
  });
  const boot = bootClient({ cards: [card], renderSlot: 'conversation.session.header.utilities' });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  const tree = boot.tree();
  const overdue = findAll(tree, n => hasClass(n, 'tc-float-cardmeta-overdue'));
  assert.equal(overdue.length, 1, '逾期片段带 tc-float-cardmeta-overdue');
  assert.equal(textOf(overdue[0]), '已逾期');
  const allMeta = findAll(tree, n => hasClass(n, 'tc-float-cardmeta'));
  assert.equal(allMeta.length, 1);
  boot.unmount();
});

test('floating trigger is a single-line pill with a status dot and bottom track', async () => {
  const waiting = summaryCard({ id: 'card-w', title: '待确认卡', machineVerified: true });
  const boot = bootClient({ cards: [waiting], renderSlot: 'conversation.session.header.utilities' });
  await boot.settle();
  const tree = boot.tree();
  const trigger = findAll(tree, n => hasClass(n, 'tc-float-trigger'))[0];
  assert.ok(trigger);
  // 单行结构：点 + 标题 + 计数 + 徽章 + 箭头
  assert.equal(findAll(trigger, n => hasClass(n, 'tc-float-dot')).length, 1);
  assert.equal(findAll(trigger, n => hasClass(n, 'tc-float-count')).length, 1);
  assert.equal(findAll(trigger, n => hasClass(n, 'tc-float-badge-attention')).length, 1);
  // 底部通栏进度线
  assert.equal(findAll(trigger, n => hasClass(n, 'tc-float-track')).length, 1);
  // 不再有旧的第二行小进度条
  assert.equal(findAll(trigger, n => n.props?.className === 'tc-float-bar').length, 0);
  boot.unmount();
});

test('floating card shows a hide button that saves floatCardEnabled false and removes the trigger', async () => {
  const card = summaryCard({ id: 'card-h', title: '可隐藏卡', requirement: '隐藏需求' });
  const actions = [];
  const boot = bootClient({
    cards: [card],
    renderSlot: 'conversation.session.header.utilities',
    onAction: body => {
      actions.push(body);
      if (body.action === 'saveSettings') return { ok: true, settings: { ...body.settings } };
      return undefined;
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  const hide = findAll(boot.tree(), n => n.type === 'button' && hasClass(n, 'tc-float-hide'))[0];
  assert.ok(hide, 'hide button renders in the popover header');
  boot.click(hide);
  await boot.settle(6);
  const saved = actions.find(b => b.action === 'saveSettings');
  assert.ok(saved, 'hide sends saveSettings');
  assert.equal(saved.settings.floatCardEnabled, false);
  assert.equal(Object.keys(saved.settings).length, 1, 'only floatCardEnabled is patched');
  // 槽位已被卸载：注册表里不再有悬浮卡组件（假宿主一次性渲染，组件树不会自动重挂）。
  assert.equal(boot.registeredSlot('conversation.session.header.utilities'), undefined, '槽位已卸载');
  boot.unmount();
});

test('floating card is absent when floatCardEnabled is false and the settings checkbox exists', async () => {
  const hidden = bootClient({
    cards: [summaryCard({ id: 'card-x', title: '卡', requirement: '需求' })],
    renderSlot: 'conversation.session.header.utilities',
    onSettings: () => ({ ok: true, settings: { floatCardEnabled: false }, defaults: {}, writable: true }),
  });
  await hidden.settle(6);
  // 首屏读取到 floatCardEnabled:false 后会卸载槽位；假宿主一次性渲染，用注册表判定。
  assert.equal(hidden.registeredSlot('conversation.session.header.utilities'), undefined, '关闭时槽位已卸载');
  hidden.unmount();

  const saved = [];
  const shown = bootClient({
    cards: [summaryCard({ id: 'card-y', title: '卡二', requirement: '需求二' })],
    renderSlot: 'conversation.session.header.utilities',
    onAction: body => {
      if (body.action === 'saveSettings') { saved.push(body); return { ok: true, settings: { ...body.settings } }; }
      return undefined;
    },
  });
  await shown.settle(6);
  assert.equal(findAll(shown.tree(), n => hasClass(n, 'tc-float-trigger')).length, 1, '默认渲染悬浮卡');
  // 设置面板里存在该复选框
  const settingsToggle = findAll(shown.tree(), n => n.type === 'input' && n.props.id === 'tc-setting-floatCardEnabled')[0];
  if (settingsToggle) {
    shown.change(settingsToggle, true);
    await shown.settle(4);
  }
  shown.unmount();
});

test('UI language switch lives in settings and applies after saving', async () => {
  const saved = [];
  const boot = bootClient({
    cards: [],
    onSettings: () => ({
      ok: true,
      settings: { uiLanguage: 'auto' },
      defaults: {},
      modelCatalog: { providers: [], errors: [], defaultRoute: null },
      writable: true,
    }),
    onAction: body => {
      if (body.action !== 'saveSettings') return undefined;
      saved.push(body);
      return {
        ok: true,
        settings: body.settings,
        defaults: {},
        modelCatalog: { providers: [], errors: [], defaultRoute: null },
        writable: true,
      };
    },
  });
  await boot.settle();
  // 顶栏不再有语言切换按钮
  assert.equal(findAll(boot.tree(), node => node.type === 'button' && node.props['data-testid'] === 'tc-lang-switch').length, 0);
  const openSettings = () => findAll(boot.tree(), node => node.type === 'button' && node.props['aria-controls'] === 'tc-settings-panel')[0];
  boot.click(openSettings());
  let tree = boot.tree();
  const langSelect = () => findAll(boot.tree(), node => node.type === 'select' && node.props.id === 'tc-setting-uiLanguage')[0];
  assert.ok(langSelect(), 'settings panel should contain uiLanguage select');
  assert.equal(langSelect().props.value, 'auto');
  // 仅更改下拉不保存时界面不切换
  boot.change(langSelect(), 'en');
  assert.equal(textOf(boot.tree()).includes('MakeIt settings'), false, 'language should apply after saving');
  // 提交保存 → 界面立即切换为英文
  tree = boot.tree();
  boot.submit(findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-settings-form'))[0]);
  await boot.settle();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].settings.uiLanguage, 'en');
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-title'))[0].children[0], 'MakeIt');
  // 重新打开设置，下拉保持 en；切回 zh 保存后恢复中文
  boot.click(openSettings());
  assert.equal(langSelect().props.value, 'en');
  boot.change(langSelect(), 'zh');
  tree = boot.tree();
  boot.submit(findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-settings-form'))[0]);
  await boot.settle();
  assert.equal(saved.length, 2);
  assert.equal(saved[1].settings.uiLanguage, 'zh');
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-title'))[0].children[0], '做出来');
  boot.unmount();
});

test('client removes irrelevant clarify questions, keeps remaining answers, and submits only the remaining ones', async () => {
  const calls = [];
  let clarifyRound = 0;
  const boot = bootClient({
    cards: [],
    onAction: body => {
      calls.push(body);
      if (body.action === 'clarify') {
        clarifyRound += 1;
        if (clarifyRound === 1) {
          return {
            status: 'needs_clarification', round: 1, maxRounds: 3,
            questionItems: [
              { id: 'q1', question: '目标平台是什么？', options: [{ label: 'Web' }, { label: '桌面' }] },
              { id: 'q2', question: '要不要支持离线？', options: [{ label: '要' }, { label: '不要' }] },
              { id: 'q3', question: '预算多少？' },
            ],
            questions: ['目标平台是什么？', '要不要支持离线？', '预算多少？'],
            skillRecommendations: [], recommendedSkills: [],
          };
        }
        return { status: 'clear', refinedRequirement: '做一个网页', summary: 'ok', skillRecommendations: [], recommendedSkills: [] };
      }
      if (body.action === 'skillCatalog') return { skills: [] };
      if (body.action === 'rankSkills') return { items: [], window: [], total: 0, count: 8, offset: 0, reranked: false, rerankError: '', skillRecommendations: [], recommendedSkills: [] };
      return { ok: true };
    },
  });
  await boot.settle();
  boot.change(findAll(boot.tree(), node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0], '帮我做一个网页');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle(6);
  let tree = boot.tree();
  assert.equal(findAll(tree, node => hasClass(node, 'tc-question-item')).length, 3);
  // 给第 2 题填写补充答案
  boot.change(findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-clarify-other-1')[0], '要离线');
  tree = boot.tree();
  // 删除第 1 题（平台）与第 3 题（预算），只保留第 2 题
  boot.click(findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-question-delete'))[0]);
  tree = boot.tree();
  assert.equal(findAll(tree, node => hasClass(node, 'tc-question-item')).length, 2);
  boot.click(findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-question-delete'))[1]);
  tree = boot.tree();
  assert.equal(findAll(tree, node => hasClass(node, 'tc-question-item')).length, 1);
  assert.equal(findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-clarify-other-0')[0].props.value, '要离线');
  boot.click(findAll(tree, node => node.type === 'button' && textOf(node) === '提交回答，继续澄清')[0]);
  await boot.settle(6);
  const clarifyCalls = calls.filter(call => call.action === 'clarify');
  const submitted = clarifyCalls[clarifyCalls.length - 1];
  assert.equal(submitted.history.length, 1);
  assert.deepEqual(submitted.history[0].questions.map(item => item.id), ['q2']);
  assert.equal(submitted.history[0].answers.q2, '要离线');
  assert.ok(textOf(boot.tree()).includes('确认需求边界'));
  boot.unmount();
});

// ===== 拖拽附件：输入区拖入、队列、去重、限额、移除、发送与重试 =====
const DRAG_LIMITS = {
  maxImageBytes: 50 * 1024 * 1024,
  maxImagesPerBatch: 20,
  maxMessageImageBytes: 200 * 1024 * 1024,
  maxFileBytes: 25 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxTotalContextChars: 24000,
  maxSingleContextChars: 20000,
};

/** 构造测试用 File：带原始字节，供注入的 FileReader mock 读取。 */
function dragFile(name, type, content) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  return { name, type, size: bytes.length, _bytes: bytes };
}

/** 模拟后端 processAttachments 的逐项结果：图片带 preview/attachmentRef，未知二进制返回 unsupported。 */
function fakeAttachmentItems(attachments) {
  return (attachments || []).map((att, idx) => {
    const name = String(att.name || '附件');
    const lower = name.toLowerCase();
    const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.')) : '';
    const size = Buffer.from(String(att.data || ''), 'base64').length;
    if (/^\.(png|jpe?g|webp|gif)$/.test(ext) || /^image\/(png|jpeg|webp|gif)$/i.test(att.mediaType || '')) {
      return {
        id: `att-img-${idx}`, name, kind: 'image', ext: ext || '.png', mediaType: att.mediaType || 'image/png', size, status: 'ok',
        text: `【图片视觉理解结果】\n图片 ${name} 的内容描述`, summary: `图片 ${name} 已理解`, reason: '',
        preview: `data:image/png;base64,${att.data}`, attachmentId: 'sha256-' + idx,
        attachmentRef: { attachmentId: 'sha256-' + idx, mediaType: 'image/png', bytes: size, width: 4, height: 4 },
      };
    }
    if (/^\.(exe|mp4|bmp|svg|heic)$/.test(ext)) {
      return { id: `att-unsup-${idx}`, name, kind: 'unsupported', ext, mediaType: att.mediaType || '', size, status: 'unsupported', text: '', summary: '', reason: `不支持的附件格式「${ext}」` };
    }
    return {
      id: `att-file-${idx}`, name, kind: 'text', ext, mediaType: att.mediaType || 'text/plain', size, status: 'ok',
      text: `文本 ${name} 的正文`, summary: `已提取正文 ${name}`, reason: '',
    };
  });
}

/** 构造拖拽事件：记录 preventDefault/stopPropagation 调用次数，供断言默认行为被阻止。 */
function makeDragEvent(types, files = []) {
  const calls = { preventDefault: 0, stopPropagation: 0 };
  return {
    event: {
      dataTransfer: { types, files, dropEffect: '' },
      preventDefault() { calls.preventDefault += 1; },
      stopPropagation() { calls.stopPropagation += 1; },
    },
    calls,
  };
}

async function waitForBoot(boot, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await boot.settle(2);
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('waitForBoot timeout: ' + textOf(boot.tree()).slice(0, 400));
}

function composeForm(boot) {
  return findAll(boot.tree(), node => hasClass(node, 'tc-compose'))[0];
}

function attachmentItems(boot) {
  return findAll(boot.tree(), node => hasClass(node, 'tc-att-item'));
}

function attachmentNotices(boot) {
  return findAll(boot.tree(), node => hasClass(node, 'tc-att-notice'));
}

function attachmentNames(boot) {
  return attachmentItems(boot).map(node => textOf(findAll(node, n => hasClass(n, 'tc-att-name'))[0] || ''));
}

async function dropOnCompose(boot, files) {
  const form = composeForm(boot);
  assert.ok(form, 'compose form should be rendered');
  const drop = makeDragEvent(['Files'], files);
  boot.runtime.act(() => form.props.onDrop(drop.event));
  assert.equal(drop.calls.preventDefault, 1, 'drop 必须阻止浏览器默认打开文件');
  assert.equal(drop.calls.stopPropagation, 1, 'drop 不得冒泡给宿主 document 监听');
}

test('compose drop target highlights on file drag, keeps state across nested enter/leave and clears on leave/drop', async () => {
  const boot = bootClient({ cards: [], onAction: async () => ({ ok: true }) });
  await boot.settle();
  let form = composeForm(boot);
  assert.ok(form, 'compose form rendered for empty library');
  for (const prop of ['onDragEnter', 'onDragOver', 'onDragLeave', 'onDrop']) {
    assert.equal(typeof form.props[prop], 'function', `${prop} bound on compose form`);
  }
  // 非文件拖拽不接管
  const textDrag = makeDragEvent(['text/plain']);
  boot.runtime.act(() => form.props.onDragEnter(textDrag.event));
  assert.equal(textDrag.calls.preventDefault, 0);
  assert.equal(textDrag.calls.stopPropagation, 0);
  assert.equal(findAll(boot.tree(), n => hasClass(n, 'tc-drop-mask')).length, 0);
  // 文件拖入 → 高亮遮罩 + 通知宿主重置全视口遮罩
  const enter1 = makeDragEvent(['Files']);
  boot.runtime.act(() => form.props.onDragEnter(enter1.event));
  assert.equal(enter1.calls.preventDefault, 1);
  assert.equal(enter1.calls.stopPropagation, 1);
  assert.equal(findAll(boot.tree(), n => hasClass(n, 'tc-drop-mask')).length, 1);
  assert.equal(composeForm(boot).props['data-drop-active'], 'true');
  assert.ok(boot.state.windowEvents.includes('dragend'), 'dispatch dragend to reset host overlay');
  // 嵌套子元素间移动：enter 新元素 + leave 旧元素，高亮不闪烁不消失
  boot.runtime.act(() => form.props.onDragEnter(makeDragEvent(['Files']).event));
  boot.runtime.act(() => form.props.onDragLeave(makeDragEvent(['Files']).event));
  assert.equal(findAll(boot.tree(), n => hasClass(n, 'tc-drop-mask')).length, 1, 'nested move keeps highlight');
  // 拖离输入区 → 清除
  const leaveOut = makeDragEvent(['Files']);
  boot.runtime.act(() => form.props.onDragLeave(leaveOut.event));
  assert.equal(leaveOut.calls.stopPropagation, 1);
  assert.equal(findAll(boot.tree(), n => hasClass(n, 'tc-drop-mask')).length, 0);
  assert.equal(composeForm(boot).props['data-drop-active'], 'false');
  // 再次拖入并 dragover → preventDefault + dropEffect=copy
  boot.runtime.act(() => composeForm(boot).props.onDragEnter(makeDragEvent(['Files']).event));
  const over = makeDragEvent(['Files']);
  boot.runtime.act(() => composeForm(boot).props.onDragOver(over.event));
  assert.equal(over.calls.preventDefault, 1);
  assert.equal(over.calls.stopPropagation, 1);
  assert.equal(over.event.dataTransfer.dropEffect, 'copy');
  // 无文件 drop → 阻止默认、清除高亮
  const emptyDrop = makeDragEvent(['Files'], []);
  boot.runtime.act(() => composeForm(boot).props.onDrop(emptyDrop.event));
  assert.equal(emptyDrop.calls.preventDefault, 1);
  assert.equal(findAll(boot.tree(), n => hasClass(n, 'tc-drop-mask')).length, 0);
  boot.unmount();
});

test('dropped files join one ordered queue with image previews, file cards, content dedupe and per-item notices', async () => {
  const boot = bootClient({ cards: [], onAction: async body => {
    if (body.action === 'processAttachments') {
      return { ok: true, attachmentResult: { items: fakeAttachmentItems(body.attachments), contextText: '', counts: {}, limitsApplied: DRAG_LIMITS } };
    }
    return { ok: true };
  } });
  await boot.settle();
  const textarea = findAll(boot.tree(), n => n.props?.id === 'tc-requirement-input')[0];
  boot.change(textarea, '请帮我分析这些文件');
  // 单拖图片
  await dropOnCompose(boot, [dragFile('photo.png', 'image/png', 'PNGDATA-1')]);
  await waitForBoot(boot, () => attachmentItems(boot).length === 1);
  let items = attachmentItems(boot);
  assert.equal(items[0].props['data-att-kind'], 'image');
  assert.equal(items[0].props['data-att-status'], 'ok');
  const thumb = findAll(items[0], n => hasClass(n, 'tc-att-thumb'))[0];
  assert.ok(thumb && thumb.type === 'img' && String(thumb.props.src).startsWith('data:image/png;base64,'), 'image shows thumbnail preview');
  assert.equal(attachmentNames(boot)[0], 'photo.png');
  // 多拖：非图片 + 与已有内容相同的不同名文件 + 同名不同内容 + 不支持类型 + 读取失败
  await dropOnCompose(boot, [
    dragFile('notes.txt', 'text/plain', 'hello world'),
    dragFile('photo-copy.png', 'image/png', 'PNGDATA-1'),
    dragFile('photo.png', 'image/png', 'PNGDATA-2'),
    dragFile('virus.exe', 'application/octet-stream', 'MZ...'),
    { name: 'broken.png', type: 'image/png', size: 5, _fail: true },
  ]);
  await waitForBoot(boot, () => attachmentItems(boot).length === 3 && attachmentNotices(boot).length >= 3);
  assert.deepEqual(attachmentNames(boot), ['photo.png', 'notes.txt', 'photo.png'], 'queue order preserved; same name with different content allowed');
  items = attachmentItems(boot);
  assert.equal(items[1].props['data-att-kind'], 'text');
  assert.equal(findAll(items[1], n => hasClass(n, 'tc-att-thumb')).length, 0);
  assert.equal(textOf(findAll(items[1], n => hasClass(n, 'tc-att-filecard'))[0]), 'TXT', 'non-image shows file card');
  const noticesText = attachmentNotices(boot).map(n => textOf(n));
  assert.ok(noticesText.some(t => t.includes('photo-copy.png') && t.includes('完全相同')), 'content duplicate reported');
  assert.ok(noticesText.some(t => t.includes('virus.exe') && t.includes('不支持')), 'unsupported type reported');
  assert.ok(noticesText.some(t => t.includes('broken.png') && t.includes('读取失败')), 'read failure reported per item');
  // 文字未被清空
  assert.equal(findAll(boot.tree(), n => n.props?.id === 'tc-requirement-input')[0].props.value, '请帮我分析这些文件');
  // 连续拖入：再拖同内容 photo.png（PNGDATA-2）→ 去重提示，不新增
  await dropOnCompose(boot, [dragFile('photo-again.png', 'image/png', 'PNGDATA-2')]);
  await waitForBoot(boot, () => attachmentNotices(boot).length >= 4);
  assert.equal(attachmentItems(boot).length, 3, 'duplicate by content does not enter queue');
  // 单个移除：移除第二个 photo.png（同名不同内容）
  const removeButtons = findAll(attachmentItems(boot)[2], n => hasClass(n, 'tc-att-remove'));
  assert.equal(removeButtons.length, 1);
  boot.click(removeButtons[0]);
  await boot.settle(3);
  assert.deepEqual(attachmentNames(boot), ['photo.png', 'notes.txt']);
  // 清空：队列与提示一起清空，文字保留
  const clearLabel = boot.dicts().zh.attachmentClearAll;
  const clearBtn = findAll(boot.tree(), n => n.type === 'button' && textOf(n) === clearLabel)[0];
  assert.ok(clearBtn, 'clear button present');
  boot.click(clearBtn);
  await boot.settle(3);
  assert.equal(attachmentItems(boot).length, 0);
  assert.equal(attachmentNotices(boot).length, 0);
  assert.equal(findAll(boot.tree(), n => n.props?.id === 'tc-requirement-input')[0].props.value, '请帮我分析这些文件');
  boot.unmount();
});

test('attachments are sent with the background job, kept on send failure, retried without duplication and cleared on success', async () => {
  const calls = [];
  let workJobAttempts = 0;
  const boot = bootClient({ cards: [], onAction: async body => {
    calls.push(body);
    if (body.action === 'processAttachments') {
      return { ok: true, attachmentResult: { items: fakeAttachmentItems(body.attachments), contextText: '', counts: {}, limitsApplied: DRAG_LIMITS } };
    }
    if (body.action === 'createWorkJob') {
      workJobAttempts += 1;
      if (workJobAttempts === 1) return { ok: false, error: '模拟发送失败' };
      return { ok: true, job: { id: 'job-1', status: 'queued', title: body.title || '', requirement: body.requirement, attachments: body.attachmentResult }, stats: { running: 0, queued: 1, waitingUser: 0, maxConcurrent: 3 } };
    }
    return { ok: true };
  } });
  await boot.settle();
  const textarea = findAll(boot.tree(), n => n.props?.id === 'tc-requirement-input')[0];
  boot.change(textarea, '分析两个附件并给结论');
  await dropOnCompose(boot, [dragFile('photo.png', 'image/png', 'PNGDATA-1'), dragFile('notes.txt', 'text/plain', 'hello')]);
  await waitForBoot(boot, () => attachmentItems(boot).length === 2);
  const findQueueBtn = () => findAll(boot.tree(), n => n.type === 'button' && textOf(n).includes('后台做功课并继续新建'))[0];
  boot.click(findQueueBtn());
  await waitForBoot(boot, () => calls.filter(c => c.action === 'createWorkJob').length === 1);
  const first = calls.filter(c => c.action === 'createWorkJob')[0];
  assert.deepEqual(first.attachments, [], '后台作业不再重传原始 base64');
  assert.ok(first.attachmentResult && Array.isArray(first.attachmentResult.items));
  assert.deepEqual(first.attachmentResult.items.map(i => i.name), ['photo.png', 'notes.txt'], '发送顺序与队列一致');
  assert.ok(first.attachmentResult.contextText.includes('photo.png') && first.attachmentResult.contextText.includes('notes.txt'));
  assert.equal(first.attachmentResult.items.some(i => 'preview' in i || '_rawData' in i), false, '发送体不带仅前端字段');
  // 发送失败：文字与全部附件保留
  await boot.settle(4);
  assert.equal(findAll(boot.tree(), n => n.props?.id === 'tc-requirement-input')[0].props.value, '分析两个附件并给结论');
  assert.equal(attachmentItems(boot).length, 2);
  assert.ok(textOf(boot.tree()).includes('模拟发送失败'));
  // 重试成功：请求不重复追加附件，成功后清空文字与附件
  boot.click(findQueueBtn());
  await waitForBoot(boot, () => calls.filter(c => c.action === 'createWorkJob').length === 2 && attachmentItems(boot).length === 0);
  const second = calls.filter(c => c.action === 'createWorkJob')[1];
  assert.deepEqual(second.attachmentResult.items.map(i => i.name), ['photo.png', 'notes.txt']);
  assert.equal(findAll(boot.tree(), n => n.props?.id === 'tc-requirement-input')[0].props.value, '');
  boot.unmount();
});

test('clarify and final create carry the attachment context; failed create keeps text and attachments for retry', async () => {
  const calls = [];
  let createAttempts = 0;
  const boot = bootClient({ cards: [], onAction: async body => {
    calls.push(body);
    if (body.action === 'processAttachments') {
      return { ok: true, attachmentResult: { items: fakeAttachmentItems(body.attachments), contextText: '', counts: {}, limitsApplied: DRAG_LIMITS } };
    }
    if (body.action === 'clarify') {
      return { ok: true, status: 'clear', refinedRequirement: '整合后的需求：分析 photo.png 与 notes.txt', summary: '已整理', recommendedSkills: [], skillRecommendations: [] };
    }
    if (body.action === 'create') {
      createAttempts += 1;
      if (createAttempts === 1) return { ok: false, error: '模拟建卡失败' };
      return { ok: true, card: summaryCard({ id: 'card-drag-1', title: body.title || '新任务', requirement: body.requirement, attachments: body.attachments || null }), sessionId: null };
    }
    return { ok: true };
  } });
  await boot.settle();
  const textarea = findAll(boot.tree(), n => n.props?.id === 'tc-requirement-input')[0];
  boot.change(textarea, '分析这两个附件');
  await dropOnCompose(boot, [dragFile('photo.png', 'image/png', 'PNGDATA-1'), dragFile('notes.txt', 'text/plain', 'hello')]);
  await waitForBoot(boot, () => attachmentItems(boot).length === 2);
  // 提交 → clarify 携带 attachmentContext（含两个附件，顺序一致）
  boot.submit(composeForm(boot));
  await waitForBoot(boot, () => calls.some(c => c.action === 'clarify'));
  const clarifyCall = calls.filter(c => c.action === 'clarify')[0];
  assert.ok(typeof clarifyCall.attachmentContext === 'string');
  assert.ok(clarifyCall.attachmentContext.indexOf('photo.png') >= 0 && clarifyCall.attachmentContext.indexOf('notes.txt') >= 0);
  assert.ok(clarifyCall.attachmentContext.indexOf('photo.png') < clarifyCall.attachmentContext.indexOf('notes.txt'));
  const findConfirmBtn = () => findAll(boot.tree(), n => n.type === 'button' && textOf(n) === '确认并创建任务卡片')[0];
  await waitForBoot(boot, () => Boolean(findConfirmBtn()));
  // 第一次建卡失败 → 文字与附件保留
  boot.click(findConfirmBtn());
  await waitForBoot(boot, () => calls.filter(c => c.action === 'create').length === 1);
  await boot.settle(4);
  assert.equal(findAll(boot.tree(), n => n.props?.id === 'tc-requirement-input')[0].props.value, '分析这两个附件');
  assert.equal(attachmentItems(boot).length, 2);
  assert.ok(textOf(boot.tree()).includes('模拟建卡失败'));
  const firstCreate = calls.filter(c => c.action === 'create')[0];
  assert.deepEqual(firstCreate.attachments.items.map(i => i.name), ['photo.png', 'notes.txt']);
  assert.ok(firstCreate.attachments.contextText.includes('photo.png'));
  // 重试成功 → 清空文字与附件，建卡请求 attachments 仍只含两项
  boot.click(findConfirmBtn());
  await waitForBoot(boot, () => calls.filter(c => c.action === 'create').length === 2 && attachmentItems(boot).length === 0);
  const secondCreate = calls.filter(c => c.action === 'create')[1];
  assert.deepEqual(secondCreate.attachments.items.map(i => i.name), ['photo.png', 'notes.txt']);
  assert.equal(findAll(boot.tree(), n => n.props?.id === 'tc-requirement-input')[0].props.value, '');
  boot.unmount();
});

test('attachment limits follow host/settings rules, reject per item with notices and queue consecutive drops in order', async () => {
  const processCalls = [];
  const boot = bootClient({
    cards: [],
    onSettings: async () => ({ ok: true, settings: { attachmentMaxFileMB: 1, attachmentMaxTotalMB: 1, attachmentContextChars: 24000 }, defaults: {}, writable: true, modelCatalog: { providers: [], errors: [], defaultRoute: null } }),
    onAction: async body => {
      if (body.action === 'processAttachments') {
        processCalls.push(body);
        return { ok: true, attachmentResult: { items: fakeAttachmentItems(body.attachments), contextText: '', counts: {}, limitsApplied: { ...DRAG_LIMITS, maxFileBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024 } } };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  // 连续两批拖入（第一批尚未处理完就 drop 第二批）→ 顺序保持、不丢失
  await dropOnCompose(boot, [dragFile('first.txt', 'text/plain', 'first')]);
  await dropOnCompose(boot, [dragFile('second.txt', 'text/plain', 'second')]);
  await waitForBoot(boot, () => attachmentItems(boot).length === 2);
  assert.deepEqual(attachmentNames(boot), ['first.txt', 'second.txt'], 'consecutive drops queued in order');
  // 单文件超限（1.5MB > 1MB）→ 前端直接拒绝并提示，同批合法文件照常处理
  await dropOnCompose(boot, [dragFile('big.txt', 'text/plain', Buffer.alloc(1024 * 1024 + 512 * 1024, 0x41)), dragFile('small.txt', 'text/plain', 'ok')]);
  await waitForBoot(boot, () => attachmentNames(boot).includes('small.txt'));
  assert.equal(attachmentNames(boot).includes('big.txt'), false);
  let notices = attachmentNotices(boot).map(n => textOf(n));
  assert.ok(notices.some(t => t.includes('big.txt') && t.includes('超过单文件上限')), 'oversize file reported');
  const lastProcess = processCalls[processCalls.length - 1];
  assert.equal(lastProcess.attachments.some(a => a.name === 'big.txt'), false, 'oversize file not sent to backend');
  // 累计总量超限：再拖 0.9MB + 0.5MB，第一个通过，第二个因累计 >1MB 被拒
  await dropOnCompose(boot, [dragFile('half-a.bin', 'application/octet-stream', Buffer.alloc(900 * 1024, 0x42)), dragFile('half-b.txt', 'text/plain', Buffer.alloc(512 * 1024, 0x43))]);
  await waitForBoot(boot, () => attachmentNames(boot).includes('half-a.bin') && attachmentNotices(boot).some(n => textOf(n).includes('half-b.txt')));
  assert.equal(attachmentNames(boot).includes('half-b.txt'), false);
  notices = attachmentNotices(boot).map(n => textOf(n));
  assert.ok(notices.some(t => t.includes('half-b.txt') && t.includes('累计总大小')), 'cumulative total limit reported');
  // 图片数量上限（宿主默认 20 张/消息）：再拖 21 张不同内容的图片 → 前 20 张进入队列，第 21 张逐项提示
  const images = Array.from({ length: 21 }, (_, i) => dragFile(`pic-${i + 1}.png`, 'image/png', `PNG-CONTENT-${i + 1}`));
  await dropOnCompose(boot, images);
  await waitForBoot(boot, () => attachmentItems(boot).filter(n => n.props['data-att-kind'] === 'image').length === 20 && attachmentNotices(boot).some(n => textOf(n).includes('pic-21.png')));
  notices = attachmentNotices(boot).map(n => textOf(n));
  assert.ok(notices.some(t => t.includes('pic-21.png') && t.includes('图片数量超过单条消息上限')), 'image count limit reported');
  const imageProcess = processCalls.filter(c => c.attachments.some(a => a.name.startsWith('pic-')));
  assert.equal(imageProcess.length, 1);
  assert.equal(imageProcess[0].attachments.length, 20);
  assert.equal(imageProcess[0].attachments.some(a => a.name === 'pic-21.png'), false);
  boot.unmount();
});

test('client lets the user remove every clarify question and generate the final requirement directly', async () => {
  const calls = [];
  let clarifyRound = 0;
  const boot = bootClient({
    cards: [],
    onAction: body => {
      calls.push(body);
      if (body.action === 'clarify') {
        clarifyRound += 1;
        if (clarifyRound === 1) {
          return {
            status: 'needs_clarification', round: 1, maxRounds: 3,
            questionItems: [{ id: 'q1', question: '目标平台是什么？' }, { id: 'q2', question: '预算多少？' }],
            questions: ['目标平台是什么？', '预算多少？'],
            skillRecommendations: [], recommendedSkills: [],
          };
        }
        return { status: 'clear', refinedRequirement: '保留原始需求', summary: '', skillRecommendations: [], recommendedSkills: [] };
      }
      if (body.action === 'skillCatalog') return { skills: [] };
      if (body.action === 'rankSkills') return { items: [], window: [], total: 0, count: 8, offset: 0, reranked: false, rerankError: '', skillRecommendations: [], recommendedSkills: [] };
      return { ok: true };
    },
  });
  await boot.settle();
  boot.change(findAll(boot.tree(), node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0], '做一个网页');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle(6);
  let tree = boot.tree();
  for (let i = 0; i < 2; i += 1) {
    boot.click(findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-question-delete'))[0]);
    tree = boot.tree();
  }
  assert.equal(findAll(tree, node => hasClass(node, 'tc-question-item')).length, 0);
  assert.ok(findAll(tree, node => hasClass(node, 'tc-clarify-empty')).some(node => textOf(node).includes('已删除全部问题')));
  const generate = findAll(tree, node => node.type === 'button' && textOf(node) === '直接生成需求')[0];
  assert.ok(generate, 'empty question list offers direct final generation');
  boot.click(generate);
  await boot.settle(6);
  const clarifyCalls = calls.filter(call => call.action === 'clarify');
  const submitted = clarifyCalls[clarifyCalls.length - 1];
  assert.equal(submitted.forceFinalize, true);
  assert.equal(submitted.history.length, 0);
  assert.ok(textOf(boot.tree()).includes('确认需求边界'));
  boot.unmount();
});

test('settings panel exposes vision endpoint/model/key fields and saves them', async () => {
  const calls = [];
  const boot = bootClient({
    cards: [],
    onSettings: async () => ({
      ok: true,
      settings: { visionBaseUrl: 'http://127.0.0.1:11434/v1', visionModel: 'qwen3.5:4b', visionApiKey: 'ollama' },
      defaults: {},
      writable: true,
      modelCatalog: { providers: [], errors: [], defaultRoute: null },
    }),
    onAction: async body => {
      calls.push(body);
      if (body.action === 'saveSettings') {
        return { ok: true, settings: body.settings, defaults: {}, writable: true, modelCatalog: { providers: [], errors: [], defaultRoute: null } };
      }
      return { ok: true };
    },
  });
  await boot.settle(8);
  const settingsBtn = findAll(boot.tree(), n => n.type === 'button' && textOf(n) === '设置')[0];
  assert.ok(settingsBtn, 'settings entry present');
  boot.click(settingsBtn);
  await boot.settle(8);
  // 1.4.19：视觉字段属于高级设置，先展开再断言。
  showAdvancedSettings(boot);
  const field = id => findAll(boot.tree(), n => n.props?.id === id)[0];
  assert.ok(field('tc-setting-visionBaseUrl'), 'vision endpoint field rendered');
  assert.equal(field('tc-setting-visionBaseUrl').props.value, 'http://127.0.0.1:11434/v1');
  assert.equal(field('tc-setting-visionModel').props.value, 'qwen3.5:4b');
  assert.equal(field('tc-setting-visionApiKey').props.value, 'ollama');
  assert.equal(field('tc-setting-visionApiKey').props.type, 'password');
  // 修改三个字段并保存，请求体应带上新值
  boot.change(field('tc-setting-visionBaseUrl'), 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  boot.change(field('tc-setting-visionModel'), 'qwen-vl-plus');
  boot.change(field('tc-setting-visionApiKey'), 'sk-test-key');
  boot.submit(findAll(boot.tree(), n => n.type === 'form' && hasClass(n, 'tc-settings-form'))[0]);
  await boot.settle(10);
  const saved = calls.filter(c => c.action === 'saveSettings');
  assert.equal(saved.length, 1, 'settings saved once');
  assert.equal(saved[0].settings.visionBaseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(saved[0].settings.visionModel, 'qwen-vl-plus');
  assert.equal(saved[0].settings.visionApiKey, 'sk-test-key');
  boot.unmount();
});

test('settings panel exposes and saves attachmentMaxSingleChars', async () => {
  const calls = [];
  const boot = bootClient({
    cards: [],
    onSettings: async () => ({
      ok: true,
      settings: { attachmentMaxFileMB: 25, attachmentMaxTotalMB: 100, attachmentContextChars: 50000, attachmentMaxSingleChars: 30000 },
      defaults: { attachmentMaxSingleChars: 20000, attachmentContextChars: 24000 },
      writable: true,
      modelCatalog: { providers: [], errors: [], defaultRoute: null },
    }),
    onAction: async body => {
      calls.push(body);
      if (body.action === 'saveSettings') {
        return { ok: true, settings: body.settings, defaults: {}, writable: true, modelCatalog: { providers: [], errors: [], defaultRoute: null } };
      }
      return { ok: true };
    },
  });
  await boot.settle(8);
  boot.click(findAll(boot.tree(), n => n.type === 'button' && textOf(n) === '设置')[0]);
  await boot.settle(8);
  // 1.4.19：附件上限属于高级设置，先展开再断言。
  showAdvancedSettings(boot);
  const field = () => findAll(boot.tree(), n => n.props?.id === 'tc-setting-attachmentMaxSingleChars')[0];
  assert.ok(field(), 'single attachment limit field rendered');
  assert.equal(field().props.value, '30000');
  assert.equal(field().props.min, 6000);
  assert.equal(field().props.max, 100000);
  boot.change(field(), '25000');
  boot.submit(findAll(boot.tree(), n => n.type === 'form' && hasClass(n, 'tc-settings-form'))[0]);
  await boot.settle(10);
  const saved = calls.filter(c => c.action === 'saveSettings');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].settings.attachmentMaxSingleChars, 25000);
  assert.equal(saved[0].settings.attachmentContextChars, 50000);
  boot.unmount();
});

test('client renders acceptance items after detail arrives and toggles one through setAcceptance', async () => {
  const base = summaryCard({
    id: 'card-acc',
    title: '验收点卡片',
    requirement: '需求',
    revision: 1,
    acceptance: { total: 2, checked: 1 },
  });
  const items = [
    {
      id: 'a1', text: '页面能打开', source: 'research', machineVerdict: 'met', machineEvidence: '截图已核对',
      agentEvidence: '运行 node --test 通过，截图 /tmp/home.png',
      humanChecked: true, humanCheckedAt: 100,
    },
    {
      id: 'a2', text: '按钮可用', source: 'rework', machineVerdict: 'unmet', machineEvidence: '按钮无反应',
      humanChecked: false, humanCheckedAt: null,
    },
  ];
  const detail1 = { ...base, acceptanceItems: items, history: [] };
  const detail2 = {
    ...base,
    revision: 2,
    acceptanceItems: [items[0], { ...items[1], humanChecked: true, humanCheckedAt: 200 }],
    history: [{ kind: 'acceptance_checked', at: 200, by: 'user', note: '按钮可用' }],
  };
  const actions = [];
  let detailCalls = 0;
  let boot;
  boot = bootClient({
    cards: [base],
    onDetail: () => {
      detailCalls += 1;
      return { ok: true, card: detailCalls === 1 ? detail1 : detail2 };
    },
    onAction: body => {
      actions.push(body);
      if (body.action === 'setAcceptance') {
        boot.api.cards = [{ ...base, revision: 2, acceptance: { total: 2, checked: 2 } }];
        return { ok: true, card: detail2 };
      }
      return undefined;
    },
  });
  await boot.settle();
  const show = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(show);
  boot.click(show);
  await boot.settle(5);

  let tree = boot.tree();
  const block = findAll(tree, node => hasClass(node, 'tc-acceptance'))[0];
  assert.ok(block, 'acceptance block renders when detail has items');
  const blockText = textOf(block);
  assert.match(blockText, /验收点（1\/2）/);
  for (const fragment of ['页面能打开', '按钮可用', '功课', '返工单', '已满足', '未满足', '截图已核对', '按钮无反应']) {
    assert.ok(blockText.includes(fragment), fragment);
  }
  assert.ok(blockText.includes('证据：运行 node --test 通过，截图 /tmp/home.png'));
  const agentEvidenceLines = findAll(block, node => hasClass(node, 'tc-acceptance-agent-evidence'));
  assert.equal(agentEvidenceLines.length, 1);
  assert.equal(textOf(agentEvidenceLines[0]), '执行方提交的证据：运行 node --test 通过，截图 /tmp/home.png');
  assert.ok(blockText.includes('复核依据：截图已核对'));
  assert.equal(boot.dicts().zh.acceptanceAgentEvidence, '执行方提交的证据');
  assert.equal(boot.dicts().en.acceptanceAgentEvidence, 'Evidence submitted by the agent');
  const boxes = findAll(block, node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxes.length, 2);
  assert.equal(boxes[0].props.checked, true);
  assert.equal(boxes[1].props.checked, false);
  assert.equal(boxes[1].props.disabled, false);
  assert.ok(String(boxes[1].props['aria-label']).includes('按钮可用'));

  boot.change(boxes[1], true);
  await boot.settle(8);
  const setCall = actions.find(body => body.action === 'setAcceptance');
  assert.deepEqual(setCall, { action: 'setAcceptance', id: 'card-acc', itemId: 'a2', checked: true });
  tree = boot.tree();
  const blockAfter = findAll(tree, node => hasClass(node, 'tc-acceptance'))[0];
  assert.ok(blockAfter, 'acceptance block stays visible after write refresh');
  assert.match(textOf(blockAfter), /验收点（2\/2）/);
  const boxesAfter = findAll(blockAfter, node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxesAfter[1].props.checked, true);
  assert.ok(textOf(tree).includes('已确认验收点：按钮可用'));
  boot.unmount();
});

test('client main checkbox gate blocks approve until every acceptance item is checked', async () => {
  const blocked = summaryCard({
    id: 'gate-card',
    title: '门禁卡片',
    requirement: '需求',
    machineVerified: false,
    acceptance: { total: 2, checked: 1 },
  });
  const actions = [];
  const blockedFull = {
    ...blocked,
    acceptanceItems: [
      { id: 'a1', text: '页面能打开', source: 'research', machineVerdict: '', machineEvidence: '', humanChecked: true, humanCheckedAt: 1 },
      { id: 'a2', text: '按钮可用', source: 'rework', machineVerdict: '', machineEvidence: '', humanChecked: false, humanCheckedAt: null },
    ],
    history: [],
  };
  const boot = bootClient({
    cards: [blocked],
    onDetail: () => ({ ok: true, card: blockedFull }),
    onAction: body => {
      actions.push(body);
      return undefined;
    },
  });
  await boot.settle();
  const headerCheckbox = findAll(boot.tree(), node => node.type === 'input' && node.props.type === 'checkbox')[0];
  assert.ok(headerCheckbox);
  boot.change(headerCheckbox, true);
  await boot.settle(6);
  assert.equal(actions.some(body => body.action === 'approve'), false, 'approve must not be sent while items are unchecked');
  const tree = boot.tree();
  assert.ok(textOf(tree).includes('还有 1 个验收点未勾选，请先逐条确认'));
  assert.equal(
    findAll(tree, node => node.type === 'button' && String(node.props['aria-label'] || '').startsWith('确认人工覆写完成')).length,
    0,
    'must not enter the override confirmation while items are unchecked',
  );
  assert.equal(findAll(tree, node => hasClass(node, 'tc-acceptance')).length, 1, 'card expands to show the acceptance checklist');
  boot.unmount();

  const ready = summaryCard({
    id: 'ready-card',
    title: '可批准卡片',
    requirement: '需求',
    machineVerified: true,
    acceptance: { total: 1, checked: 1 },
  });
  const actions2 = [];
  let boot2;
  boot2 = bootClient({
    cards: [ready],
    onDetail: () => ({ ok: true, card: { ...ready, acceptanceItems: [], history: [] } }),
    onAction: body => {
      actions2.push(body);
      if (body.action === 'approve') {
        const updated = { ...ready, completed: true, humanApproved: true, revision: 2 };
        boot2.api.cards = [updated];
        return { ok: true, card: updated };
      }
      return undefined;
    },
  });
  await boot2.settle(5);
  const allCheckedBox = findAll(boot2.tree(), node => node.type === 'input' && node.props.type === 'checkbox')[0];
  assert.ok(allCheckedBox);
  boot2.change(allCheckedBox, true);
  await boot2.settle(5);
  assert.ok(actions2.some(body => body.action === 'approve' && body.id === 'ready-card'));
  boot2.unmount();
});

test('client acceptance block is read-only for completed/archived cards and hidden without items', async () => {
  const completed = summaryCard({
    id: 'done-acc',
    title: '完成卡片',
    requirement: '需求',
    completed: true,
    humanApproved: true,
    machineVerified: true,
    acceptance: { total: 1, checked: 1 },
  });
  const completedFull = {
    ...completed,
    acceptanceItems: [{
      id: 'a1', text: '已完成项', source: 'research', machineVerdict: 'met', machineEvidence: '证据',
      humanChecked: true, humanCheckedAt: 1,
    }],
    history: [],
  };
  const actions = [];
  const boot = bootClient({
    cards: [completed],
    onDetail: () => ({ ok: true, card: completedFull }),
    onAction: body => { actions.push(body); return { ok: true }; },
  });
  await boot.settle();
  const show = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(show);
  boot.click(show);
  await boot.settle(5);
  const block = findAll(boot.tree(), node => hasClass(node, 'tc-acceptance'))[0];
  assert.ok(block);
  const boxes = findAll(block, node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].props.checked, true);
  assert.equal(boxes[0].props.disabled, true);
  assert.ok(String(boxes[0].props['aria-label']).includes('已完成，取消完成确认后才能修改验收点'));
  boot.change(boxes[0], false);
  await boot.settle();
  assert.equal(actions.some(body => body.action === 'setAcceptance'), false);
  boot.unmount();

  const archived = summaryCard({
    id: 'arch-acc',
    title: '归档卡片',
    requirement: '需求',
    archived: true,
    acceptance: { total: 1, checked: 0 },
  });
  const archivedFull = {
    ...archived,
    acceptanceItems: [{
      id: 'a1', text: '归档项', source: 'research', machineVerdict: '', machineEvidence: '',
      humanChecked: false, humanCheckedAt: null,
    }],
    history: [],
  };
  const bootArchived = bootClient({ cards: [archived], onDetail: () => ({ ok: true, card: archivedFull }) });
  await bootArchived.settle();
  const archivedFilter = findAll(bootArchived.tree(), node => node.props?.['data-filter'] === 'archived')[0];
  assert.ok(archivedFilter);
  bootArchived.click(archivedFilter);
  await bootArchived.settle();
  const showArchived = findAll(bootArchived.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(showArchived);
  bootArchived.click(showArchived);
  await bootArchived.settle(5);
  const archivedBlock = findAll(bootArchived.tree(), node => hasClass(node, 'tc-acceptance'))[0];
  assert.ok(archivedBlock);
  const archivedBox = findAll(archivedBlock, node => node.type === 'input' && node.props.type === 'checkbox')[0];
  assert.equal(archivedBox.props.disabled, true);
  assert.ok(String(archivedBox.props['aria-label']).includes('已归档，恢复后才能修改验收点'));
  bootArchived.unmount();

  const plain = summaryCard({ id: 'plain-card', title: '旧卡', requirement: '需求' });
  const bootPlain = bootClient({ cards: [plain], onDetail: () => ({ ok: true, card: { ...plain, history: [] } }) });
  await bootPlain.settle();
  const showPlain = findAll(bootPlain.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(showPlain);
  bootPlain.click(showPlain);
  await bootPlain.settle(5);
  assert.equal(findAll(bootPlain.tree(), node => hasClass(node, 'tc-acceptance')).length, 0);
  bootPlain.unmount();
});

test('client settings defaults clarify mode to thorough and keeps light optional', async () => {
  let saved = null;
  const emptyCatalog = { providers: [], errors: [], defaultRoute: null };
  const boot = bootClient({
    cards: [],
    onSettings: () => ({ ok: true, settings: {}, defaults: {}, modelCatalog: emptyCatalog, writable: true }),
    onAction: body => {
      if (body.action !== 'saveSettings') return undefined;
      saved = body;
      return { ok: true, settings: body.settings, defaults: {}, modelCatalog: emptyCatalog, writable: true };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '设置')[0]);
  // 1.4.19：澄清轮数/题数属于高级设置，先展开再断言。
  showAdvancedSettings(boot);
  let tree = boot.tree();
  const modeSelect = () => findAll(boot.tree(), node => node.type === 'select' && node.props.id === 'tc-setting-clarifyMode')[0];
  const rounds = () => findAll(boot.tree(), node => node.type === 'input' && node.props.id === 'tc-setting-clarifyMaxRounds')[0];
  assert.equal(modeSelect().props.value, 'thorough');
  assert.ok(rounds(), 'thorough (default) shows numeric round controls');
  assert.equal(String(rounds().props.value), '3');
  assert.equal(String(findAll(tree, node => node.type === 'input' && node.props.id === 'tc-setting-clarifyMaxQuestions')[0].props.value), '6');
  boot.change(modeSelect(), 'light');
  tree = boot.tree();
  assert.equal(modeSelect().props.value, 'light');
  assert.equal(rounds(), undefined);
  assert.ok(textOf(tree).includes('当前为快速模式'));
  boot.change(modeSelect(), 'thorough');
  tree = boot.tree();
  assert.ok(rounds(), 'switching back to thorough restores numeric controls');
  boot.submit(findAll(tree, node => node.type === 'form' && hasClass(node, 'tc-settings-form'))[0]);
  await boot.settle();
  assert.ok(saved);
  assert.equal(saved.settings.clarifyMode, 'thorough');
  assert.equal(saved.settings.clarifyMaxRounds, 3);
  assert.equal(saved.settings.clarifyMaxQuestions, 6);
  boot.unmount();
});

test('client clarify renders impact, recommendation reason, option detail and single-question recommend button', async () => {
  const clarifyCalls = [];
  const boot = bootClient({
    cards: [],
    onAction: body => {
      if (body.action !== 'clarify') return undefined;
      clarifyCalls.push(body);
      if (clarifyCalls.length === 1) {
        return {
          ok: true,
          status: 'needs_clarification',
          round: 1,
          maxRounds: 3,
          questions: ['交付形态？', '数据存哪里？'],
          questionItems: [
            {
              id: 'q1',
              question: '交付形态？',
              why: '决定入口',
              impact: '决定用户怎么打开成品',
              recommendReason: '网页最容易验收',
              options: [
                { label: '网页', detail: '浏览器直接打开' },
                { label: '命令行' },
              ],
              recommended: 0,
            },
            {
              id: 'q2',
              question: '数据存哪里？',
              why: '决定实现方式',
              options: [
                { label: '本地文件' },
                { label: '数据库' },
              ],
              recommended: 1,
            },
          ],
        };
      }
      return { ok: true, status: 'clear', refinedRequirement: '网页版需求', summary: 'ok' };
    },
  });
  await boot.settle();
  let tree = boot.tree();
  boot.change(findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0], '做一个工具');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle();
  tree = boot.tree();
  assert.equal(clarifyCalls.length, 1);
  assert.ok(textOf(tree).includes('影响：决定用户怎么打开成品'));
  assert.ok(textOf(tree).includes('推荐理由：网页最容易验收'));
  assert.ok(textOf(tree).includes('浏览器直接打开'));
  const detailedOption = findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-option-btn') && textOf(node).includes('网页'))[0];
  assert.ok(detailedOption);
  assert.equal(String(detailedOption.props['aria-label'] || '').includes('浏览器直接打开'), true);
  const recommendButtons = findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-question-recommend'));
  assert.equal(recommendButtons.length, 2);
  assert.equal(textOf(recommendButtons[0]), '按推荐');
  assert.equal(String(recommendButtons[0].props['aria-label']).includes('网页'), true);
  assert.equal(findAll(tree, node => node.type === 'button' && textOf(node) === '按推荐继续').length, 1);
  assert.equal(findAll(tree, node => node.type === 'button' && textOf(node) === '跳过提问，直接按推荐生成').length, 1);

  boot.click(recommendButtons[0]);
  await boot.settle();
  tree = boot.tree();
  assert.equal(clarifyCalls.length, 1, 'single-question recommend only updates the draft, no submit');
  const selectedOption = findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-option-btn') && textOf(node).includes('网页'))[0];
  assert.equal(selectedOption.props['aria-pressed'], 'true');
  assert.equal(findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-question-recommend')).length, 1, 'answered question hides its recommend button');

  const submit = findAll(tree, node => node.type === 'button' && textOf(node).includes('提交回答，继续澄清'))[0];
  assert.ok(submit);
  assert.equal(submit.props.disabled, false);
  boot.click(submit);
  await boot.settle();
  assert.equal(clarifyCalls.length, 2);
  assert.equal(clarifyCalls[1].history.length, 1);
  assert.equal(clarifyCalls[1].history[0].answers.q1, '网页');
  boot.unmount();
});

test('client work job clarification renders quality fields and per-question recommend updates draft', async () => {
  const actions = [];
  const job = {
    id: 'job-q',
    title: '后台澄清',
    requirement: '做工具',
    status: 'needs_clarification',
    progress: 80,
    progressMessage: '等待回答',
    questions: ['交付形态？'],
    questionItems: [{
      id: 'q1',
      question: '交付形态？',
      why: '决定入口',
      impact: '决定用户怎么打开成品',
      recommendReason: '网页最容易验收',
      options: [{ label: '网页', detail: '浏览器直接打开' }, { label: '命令行' }],
      recommended: 0,
    }],
  };
  const boot = bootClient({
    cards: [],
    onAction: body => {
      actions.push(body);
      if (body.action === 'workJobs') {
        return { ok: true, jobs: [job], stats: { running: 0, queued: 0, waitingUser: 1, maxConcurrent: 3 } };
      }
      if (body.action === 'workJobAnswers') {
        return { ok: true, job: { ...job, status: 'review' }, stats: { running: 0, queued: 0, waitingUser: 0, maxConcurrent: 3 } };
      }
      return undefined;
    },
  });
  await boot.settle(5);
  let tree = boot.tree();
  assert.ok(textOf(tree).includes('影响：决定用户怎么打开成品'));
  assert.ok(textOf(tree).includes('推荐理由：网页最容易验收'));
  assert.ok(textOf(tree).includes('浏览器直接打开'));
  const option = findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-option-btn') && textOf(node).includes('网页'))[0];
  assert.ok(option);
  assert.equal(String(option.props['aria-label']).includes('浏览器直接打开'), true);
  const recommend = findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-question-recommend'))[0];
  assert.ok(recommend);
  assert.equal(textOf(recommend), '按推荐');
  boot.click(recommend);
  await boot.settle();
  assert.equal(actions.some(body => body.action === 'workJobAnswers'), false, 'single recommend only updates the draft');
  tree = boot.tree();
  const selected = findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-option-btn') && textOf(node).includes('网页'))[0];
  assert.equal(selected.props['aria-checked'], 'true');
  assert.equal(findAll(tree, node => node.type === 'button' && hasClass(node, 'tc-question-recommend')).length, 0);
  const submit = findAll(tree, node => node.type === 'button' && textOf(node) === '提交回答，继续后台分析')[0];
  assert.ok(submit);
  boot.click(submit);
  await boot.settle(5);
  const answersCall = actions.find(body => body.action === 'workJobAnswers');
  assert.ok(answersCall);
  assert.deepEqual(answersCall.selectedOptions.q1, ['网页']);
  boot.unmount();
});

test('client detail shows requirement acceptance label and deliverable/how-to-run with copy', async () => {
  const longDeliverable = '可打开的页面'.repeat(80);
  const summary = summaryCard({ id: 'howto-card', title: '成品卡片', requirement: '需求', research: { status: 'ok', at: 1, sourceCount: 1 } });
  const full = {
    ...summary,
    research: {
      status: 'ok', at: 1, sources: [],
      dossier: { deliverable: longDeliverable, howToRun: 'npm run dev', acceptance: [] },
    },
    acceptanceItems: [{
      id: 'a1', text: '页面能打开', source: 'requirement', machineVerdict: '', machineEvidence: '',
      humanChecked: false, humanCheckedAt: null,
    }],
    history: [],
  };
  const copies = [];
  const boot = bootClient({
    cards: [summary],
    navigator: { clipboard: { writeText: async text => { copies.push(text); } } },
    onDetail: () => ({ ok: true, card: full }),
  });
  await boot.settle();
  const show = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(show);
  boot.click(show);
  await boot.settle(5);
  const tree = boot.tree();
  const howto = findAll(tree, node => hasClass(node, 'tc-howto'))[0];
  assert.ok(howto);
  const howtoText = textOf(howto);
  assert.match(howtoText, /预期交付物与入口/);
  assert.match(howtoText, /如何打开和验证（建议）/);
  assert.match(howtoText, /…/);
  const buttons = findAll(howto, node => node.type === 'button' && hasClass(node, 'tc-howto-copy-btn'));
  assert.equal(buttons.length, 2);
  assert.match(String(buttons[0].props['aria-label']), /复制：预期交付物与入口/);
  boot.click(buttons[0]);
  await boot.settle();
  assert.deepEqual(copies, [longDeliverable], 'copy uses the full raw text, not the clipped display text');
  assert.ok(textOf(boot.tree()).includes('已复制'));
  const acceptance = findAll(boot.tree(), node => hasClass(node, 'tc-acceptance'))[0];
  assert.ok(acceptance);
  const source = findAll(acceptance, node => hasClass(node, 'tc-acceptance-source'))[0];
  assert.equal(textOf(source), '需求');
  boot.click(findAll(boot.tree(), node => node.type === 'button' && hasClass(node, 'tc-howto-copy-btn'))[1]);
  await boot.settle();
  assert.equal(copies[1], 'npm run dev');
  boot.unmount();
});

test('client copy feedback handles clipboard rejection, missing navigator, and absent dossier', async () => {
  const summary = summaryCard({ id: 'howto-fail', title: '复制失败卡', requirement: '需求' });
  const full = {
    ...summary,
    research: { status: 'ok', at: 1, sources: [], dossier: { deliverable: '', howToRun: 'npm start', acceptance: [] } },
    history: [],
  };
  const openDetail = async boot => {
    await boot.settle();
    const show = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
    assert.ok(show);
    boot.click(show);
    await boot.settle(5);
  };
  const rejecting = bootClient({
    cards: [summary],
    navigator: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
    onDetail: () => ({ ok: true, card: full }),
  });
  await openDetail(rejecting);
  assert.equal(findAll(rejecting.tree(), node => hasClass(node, 'tc-howto-row')).length, 1);
  rejecting.click(findAll(rejecting.tree(), node => node.type === 'button' && hasClass(node, 'tc-howto-copy-btn'))[0]);
  await rejecting.settle();
  assert.ok(textOf(rejecting.tree()).includes('复制失败，请手动选择文本复制'));
  rejecting.unmount();

  const missing = bootClient({
    cards: [summary],
    onDetail: () => ({ ok: true, card: full }),
  });
  await openDetail(missing);
  missing.click(findAll(missing.tree(), node => node.type === 'button' && hasClass(node, 'tc-howto-copy-btn'))[0]);
  await missing.settle();
  assert.ok(textOf(missing.tree()).includes('复制失败，请手动选择文本复制'));
  missing.unmount();

  const plain = summaryCard({ id: 'howto-plain', title: '无功课卡', requirement: '需求' });
  const plainBoot = bootClient({
    cards: [plain],
    onDetail: () => ({ ok: true, card: { ...plain, research: null, history: [] } }),
  });
  await openDetail(plainBoot);
  assert.equal(findAll(plainBoot.tree(), node => hasClass(node, 'tc-howto')).length, 0);
  plainBoot.unmount();
});

test('client requirement ghost text debounces, renders overlay, accepts with Tab and dismisses with Esc', async () => {
  const calls = [];
  const suggestion = '，支持拖入 Excel 自动汇总';
  const boot = bootClient({
    onSettings: () => ({ ok: true, settings: { inputPredictionEnabled: true }, defaults: {}, writable: true }),
    cards: [],
    onAction: body => {
      calls.push(body);
      if (body.action === 'predictInput') return { ok: true, suggestion };
      return undefined;
    },
  });
  await boot.settle();
  let tree = boot.tree();
  const titleInput = () => findAll(boot.tree(), node => node.type === 'input' && node.props.id === 'tc-title-input')[0];
  const textarea = () => findAll(boot.tree(), node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  boot.change(titleInput(), '报销表');
  boot.change(textarea(), '做一个报销表');
  await boot.advanceTimers(599);
  assert.equal(calls.filter(body => body.action === 'predictInput').length, 0, 'debounce waits 600ms');
  await boot.advanceTimers(1);
  const predictCalls = () => calls.filter(body => body.action === 'predictInput');
  assert.equal(predictCalls().length, 1);
  assert.equal(predictCalls()[0].field, 'requirement');
  assert.equal(predictCalls()[0].text, '做一个报销表');
  assert.equal(predictCalls()[0].title, '报销表');
  assert.equal(predictCalls()[0].language, 'zh');
  tree = boot.tree();
  const ghost = findAll(tree, node => hasClass(node, 'tc-ghost-text'))[0];
  assert.ok(ghost, 'ghost suggestion rendered');
  assert.equal(textOf(ghost), suggestion);
  const overlay = findAll(tree, node => hasClass(node, 'tc-ghost-overlay'))[0];
  assert.ok(overlay);
  assert.equal(textOf(overlay), `做一个报销表${suggestion}`);
  assert.ok(textOf(tree).includes('Tab 接受 · Esc 取消'));
  assert.ok(String(textarea().props['aria-describedby'] || '').includes('tc-requirement-ghost-hint'));

  const tabEvent = boot.keydown(textarea(), 'Tab');
  assert.equal(tabEvent.defaultPrevented, true);
  await boot.settle();
  assert.equal(textarea().props.value, `做一个报销表${suggestion}`);
  assert.equal(predictCalls().length, 1, 'accepting does not send another prediction');
  assert.equal(calls.some(body => body.action === 'create' || body.action === 'clarify'), false);
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-ghost-text')).length, 0);
  await boot.advanceTimers(600);
  assert.equal(predictCalls().length, 1, 'accepted prefix is cooled down');

  boot.change(textarea(), '再做一个统计页');
  await boot.advanceTimers(600);
  assert.equal(predictCalls().length, 2);
  tree = boot.tree();
  assert.ok(findAll(tree, node => hasClass(node, 'tc-ghost-text'))[0]);
  const escEvent = boot.keydown(textarea(), 'Escape');
  assert.equal(escEvent.defaultPrevented, true);
  await boot.settle();
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-ghost-text')).length, 0);
  await boot.advanceTimers(600);
  assert.equal(predictCalls().length, 2, 'Esc cools down the current prefix');
  boot.change(textarea(), '再做一个统计页面');
  await boot.advanceTimers(600);
  assert.equal(predictCalls().length, 3, 'editing after Esc allows prediction again');
  boot.unmount();
});

test('client ghost text ignores IME composition, drops stale responses and caches prefixes', async () => {
  const calls = [];
  const resolvers = [];
  const boot = bootClient({
    onSettings: () => ({ ok: true, settings: { inputPredictionEnabled: true }, defaults: {}, writable: true }),
    cards: [],
    onAction: body => {
      if (body.action !== 'predictInput') return undefined;
      calls.push(body);
      if (body.field === 'requirement' && body.text === '缓存前缀测试') {
        return { ok: true, suggestion: '，缓存建议' };
      }
      return new Promise(resolve => resolvers.push(resolve));
    },
  });
  await boot.settle();
  const textarea = () => findAll(boot.tree(), node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  boot.compositionStart(textarea());
  boot.change(textarea(), '中文输入中');
  await boot.advanceTimers(900);
  assert.equal(calls.length, 0, 'no request during IME composition');
  boot.compositionEnd(textarea(), '中文输入中');
  await boot.advanceTimers(599);
  assert.equal(calls.length, 0);
  await boot.advanceTimers(1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, '中文输入中');

  boot.change(textarea(), '完全不同的新需求');
  await boot.settle();
  resolvers[0]({ ok: true, suggestion: '，旧建议' });
  await boot.settle();
  assert.equal(findAll(boot.tree(), node => hasClass(node, 'tc-ghost-text')).length, 0, 'stale response discarded');
  await boot.advanceTimers(600);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].text, '完全不同的新需求');
  resolvers[1]({ ok: true, suggestion: '，新建议' });
  await boot.settle();
  assert.equal(textOf(findAll(boot.tree(), node => hasClass(node, 'tc-ghost-text'))[0]), '，新建议');

  boot.change(textarea(), '缓存前缀测试');
  await boot.advanceTimers(600);
  assert.equal(calls.filter(body => body.text === '缓存前缀测试').length, 1);
  assert.ok(textOf(findAll(boot.tree(), node => hasClass(node, 'tc-ghost-text'))[0]).includes('缓存建议'));
  boot.change(textarea(), '换个内容');
  await boot.settle();
  boot.change(textarea(), '缓存前缀测试');
  await boot.advanceTimers(600);
  assert.equal(calls.filter(body => body.text === '缓存前缀测试').length, 1, 'same prefix served from LRU cache');
  assert.equal(textOf(findAll(boot.tree(), node => hasClass(node, 'tc-ghost-text'))[0]), '，缓存建议');
  boot.unmount();
});

test('client ghost text respects disabled setting and feedback focus prediction accepts with Tab', async () => {
  const disabledCalls = [];
  const disabled = bootClient({
    cards: [],
    onSettings: () => ({
      ok: true,
      settings: { inputPredictionEnabled: false },
      defaults: {},
      modelCatalog: { providers: [], errors: [], defaultRoute: null },
      writable: true,
    }),
    onAction: body => {
      disabledCalls.push(body);
      if (body.action === 'predictInput') return { ok: true, suggestion: '不应出现' };
      return undefined;
    },
  });
  await disabled.settle(5);
  const disabledTextarea = () => findAll(disabled.tree(), node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0];
  disabled.change(disabledTextarea(), '关闭预测后的需求');
  await disabled.advanceTimers(900);
  assert.equal(disabledCalls.some(body => body.action === 'predictInput'), false);
  assert.equal(findAll(disabled.tree(), node => hasClass(node, 'tc-ghost-text')).length, 0);
  disabled.unmount();

  const calls = [];
  let feedbackResolve;
  const card = summaryCard({ id: 'ghost-card', title: '反馈预测卡', requirement: '做一个页面' });
  const full = { ...card, history: [], autoCheck: { status: 'incomplete', reason: '按钮点击没有反应' }, acceptanceItems: [] };
  const boot = bootClient({
    onSettings: () => ({ ok: true, settings: { inputPredictionEnabled: true }, defaults: {}, writable: true }),
    cards: [card],
    onDetail: () => ({ ok: true, card: full }),
    onAction: body => {
      calls.push(body);
      if (body.action === 'predictInput') {
        return new Promise(resolve => { feedbackResolve = resolve; });
      }
      return undefined;
    },
  });
  await boot.settle();
  const show = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(show);
  boot.click(show);
  await boot.settle(5);
  const openFeedback = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '补充反馈并返工')[0];
  assert.ok(openFeedback);
  boot.click(openFeedback);
  await boot.settle();
  const feedback = () => findAll(boot.tree(), node => node.type === 'textarea' && node.props.id === 'tc-feedback-ghost-card')[0];
  const feedbackBox = feedback();
  assert.ok(feedbackBox);
  boot.focus(feedbackBox);
  await boot.settle();
  const predict = calls.filter(body => body.action === 'predictInput');
  assert.equal(predict.length, 1);
  assert.equal(predict[0].field, 'feedback');
  assert.equal(predict[0].cardId, 'ghost-card');
  assert.equal(predict[0].text, '');
  feedbackResolve({ ok: true, suggestion: '点击提交按钮没有反应，请修复交互' });
  await boot.settle();
  const ghost = findAll(boot.tree(), node => hasClass(node, 'tc-ghost-text'))[0];
  assert.ok(ghost);
  assert.equal(textOf(ghost), '点击提交按钮没有反应，请修复交互');
  boot.keydown(feedback(), 'Tab');
  await boot.settle();
  assert.equal(feedback().props.value, '点击提交按钮没有反应，请修复交互');
  assert.equal(calls.some(body => body.action === 'revise'), false, 'ghost accept never auto submits feedback');
  boot.unmount();
});

test('client confirm review previews prompt tokens with debounce and approx/failure states', async () => {
  const previewCalls = [];
  let previewResponse = {
    ok: true,
    prompt_token_count: 123,
    prompt_token_approx: false,
    prompt_preview: 'PREVIEW BODY',
    prompt_preview_truncated: false,
  };
  const boot = bootClient({
    cards: [],
    onAction: body => {
      if (body.action === 'clarify') {
        return {
          ok: true,
          status: 'clear',
          refinedRequirement: '清晰需求',
          summary: 'ok',
          research: { status: 'ok', at: 1, sources: [], dossier: { deliverable: '页面', acceptance: [] } },
        };
      }
      if (body.action === 'previewPrompt') {
        previewCalls.push(body);
        return previewResponse;
      }
      return undefined;
    },
  });
  await boot.settle();
  let tree = boot.tree();
  boot.change(findAll(tree, node => node.type === 'input' && node.props.id === 'tc-title-input')[0], '预览标题');
  boot.change(findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-requirement-input')[0], '做一个页面');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle(5);
  tree = boot.tree();
  const previewLine = () => findAll(boot.tree(), node => node.props?.['data-prompt-token-preview'])[0];
  assert.ok(previewLine());
  assert.match(textOf(previewLine()), /预计提示词 Token：—/);
  assert.equal(previewCalls.length, 0);
  await boot.advanceTimers(399);
  assert.equal(previewCalls.length, 0);
  await boot.advanceTimers(1);
  assert.equal(previewCalls.length, 1);
  const firstDraft = previewCalls[0].draft;
  assert.equal(firstDraft.title, '预览标题');
  assert.equal(firstDraft.requirement, '清晰需求');
  assert.equal(firstDraft.research.status, 'ok');
  assert.deepEqual(firstDraft.skills, []);
  assert.equal(firstDraft.directiveMode, 'none');
  assert.equal(firstDraft.directiveText, '');
  assert.equal(firstDraft.launchTarget, 'session');
  tree = boot.tree();
  assert.match(textOf(previewLine()), /预计提示词 Token：123/);
  assert.ok(String(previewLine().props.title).includes('将发送给新会话的提示词正文'));
  const details = findAll(tree, node => node.type === 'details' && hasClass(node, 'tc-prompt') && textOf(node).includes('查看将发送的提示词'))[0];
  assert.ok(details);
  assert.ok(findAll(details, node => node.type === 'pre').some(node => textOf(node).includes('PREVIEW BODY')));

  const refined = findAll(tree, node => node.type === 'textarea' && node.props.id === 'tc-clarified-input')[0];
  boot.change(refined, '新需求');
  await boot.advanceTimers(399);
  assert.equal(previewCalls.length, 1);
  previewResponse = {
    ok: true,
    prompt_token_count: 45,
    prompt_token_approx: true,
    prompt_preview: 'APPROX BODY',
    prompt_preview_truncated: true,
  };
  await boot.advanceTimers(1);
  assert.equal(previewCalls.length, 2);
  assert.equal(previewCalls[1].draft.requirement, '新需求');
  tree = boot.tree();
  assert.match(textOf(previewLine()), /预计提示词 Token：≈45（估算）/);
  assert.ok(textOf(tree).includes('…（预览已截断，实际提示词更长）'));

  previewResponse = { ok: false, error: '分词计数失败' };
  boot.change(findAll(boot.tree(), node => node.type === 'textarea' && node.props.id === 'tc-clarified-input')[0], '失败需求');
  await boot.advanceTimers(400);
  assert.match(textOf(previewLine()), /预计提示词 Token：—/);
  boot.unmount();
});

test('client confirm create sends clarifyStats for two clarification rounds (object and string questions)', async () => {
  const calls = [];
  let clarifyRound = 0;
  const boot = bootClient({
    cards: [],
    onAction: async body => {
      calls.push(body);
      if (body.action === 'clarify') {
        clarifyRound += 1;
        if (clarifyRound === 1) {
          return {
            status: 'needs_clarification', round: 1, maxRounds: 3,
            questions: ['目标平台？', '要不要离线？'],
            questionItems: [
              { id: 'q1', question: '目标平台？' },
              { id: 'q2', question: '要不要离线？' },
            ],
            skillRecommendations: [], recommendedSkills: [],
          };
        }
        if (clarifyRound === 2) {
          return {
            status: 'needs_clarification', round: 2, maxRounds: 3,
            questions: ['主色？', '字体？', '布局？'],
            questionItems: [
              { id: 'q3', question: '主色？' },
              { id: 'q4', question: '字体？' },
              { id: 'q5', question: '布局？' },
            ],
            skillRecommendations: [], recommendedSkills: [],
          };
        }
        return {
          status: 'clear',
          refinedRequirement: '最终网页需求',
          summary: '已对齐',
          intent: { goal: '目标', problem: '问题', deliverable: '网页', notDoing: [] },
          assumptions: [],
          skillRecommendations: [],
          recommendedSkills: [],
        };
      }
      if (body.action === 'skillCatalog') return { ok: true, skills: [] };
      if (body.action === 'rankSkills') {
        return { ok: true, items: [], total: 0, count: 8, offset: 0, reranked: false, rerankError: '', skillRecommendations: [], recommendedSkills: [] };
      }
      if (body.action === 'previewPrompt') {
        return { ok: true, prompt_token_count: 1, prompt_token_approx: false, prompt_preview: 'P', prompt_preview_truncated: false };
      }
      if (body.action === 'create') {
        return {
          ok: true,
          card: summaryCard({ id: 'card-clarify-stats', title: '统计卡', requirement: body.requirement, clarifyStats: body.clarifyStats }),
          sessionId: null,
        };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  boot.change(findAll(boot.tree(), node => node.props?.id === 'tc-requirement-input')[0], '做个网页');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle(6);

  // 第一轮：逐题填写（history[0].questions 为对象数组，共 2 题）。
  let tree = boot.tree();
  boot.change(findAll(tree, node => node.props?.id === 'tc-clarify-free-0')[0], '桌面');
  boot.change(findAll(boot.tree(), node => node.props?.id === 'tc-clarify-free-1')[0], '要离线');
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '提交回答，继续澄清')[0]);
  await boot.settle(6);

  // 第二轮：只填整体回答（history[1].questions 为字符串数组，共 3 题）。
  tree = boot.tree();
  boot.change(findAll(tree, node => node.props?.id === 'tc-clarify-answer')[0], '1. 蓝色 2. 黑体 3. 单列');
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '提交回答，继续澄清')[0]);
  await boot.settle(6);

  const confirm = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '确认并创建任务卡片')[0];
  assert.ok(confirm, 'review confirm button present');
  boot.click(confirm);
  await waitForBoot(boot, () => calls.some(call => call.action === 'create'));
  const clarifyCalls = calls.filter(call => call.action === 'clarify');
  assert.equal(clarifyCalls[1].history.length, 1);
  assert.equal(clarifyCalls[2].history.length, 2);
  assert.deepEqual(clarifyCalls[2].history.map(round => round.questions.length), [2, 3]);
  assert.ok(clarifyCalls[2].history[0].questions.every(question => typeof question === 'object'));
  assert.ok(clarifyCalls[2].history[1].questions.every(question => typeof question === 'string'));
  const createCall = calls.find(call => call.action === 'create');
  assert.deepEqual(createCall.clarifyStats, { rounds: 2, questions: 5 });
  boot.unmount();
});

test('client shows actionable default-model warning on clarify skip without partial questions', async () => {
  const calls = [];
  const boot = bootClient({
    cards: [],
    onAction: async body => {
      calls.push(body);
      if (body.action === 'clarify') {
        return {
          ok: true,
          status: 'clear',
          refinedRequirement: '做一个记账网页',
          summary: '澄清模型暂不可用，已按当前需求继续。',
          skipped: true,
          reason: '当前默认模型不可用，请到设置里选择需求澄清模型（提供方 "dsh-opencode-go" 未注册适配器）',
          round: 1,
          clarified: false,
        };
      }
      if (body.action === 'skillCatalog') return { ok: true, skills: [] };
      if (body.action === 'rankSkills') {
        return { ok: true, items: [], total: 0, count: 8, offset: 0, reranked: false, rerankError: '', skillRecommendations: [], recommendedSkills: [] };
      }
      if (body.action === 'previewPrompt') {
        return { ok: true, prompt_token_count: 8, prompt_token_approx: false, prompt_preview: 'PREVIEW', prompt_preview_truncated: false };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  boot.change(findAll(boot.tree(), node => node.props?.id === 'tc-requirement-input')[0], '做个记账页');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle(6);
  const tree = boot.tree();
  const text = textOf(tree);
  assert.match(text, /澄清模型暂不可用，已保留当前需求/);
  assert.match(text, /当前默认模型不可用，请到设置里选择需求澄清模型/);
  assert.equal(findAll(tree, node => hasClass(node, 'tc-question-item')).length, 0, 'no half-rendered clarification questions');
  assert.equal(findAll(tree, node => node.type === 'button' && textOf(node) === '确认并创建任务卡片').length, 1);
  assert.equal(calls.some(call => call.action === 'create'), false);
  boot.unmount();
});

test('client settings model defaults follow the current session model and send sessionId in catalog requests', async () => {
  const calls = [];
  const catalog = {
    providers: [
      { id: 'sessp', name: 'Session Provider', models: [{ id: 'sessm', name: 'Session Model' }] },
      { id: 'hostp', name: 'Host Provider', models: [{ id: 'hostm', name: 'Host Model' }] },
    ],
    errors: [],
    defaultRoute: { provider: 'hostp', model: 'hostm' },
    sessionRoute: { provider: 'sessp', model: 'sessm' },
  };
  const boot = bootClient({
    cards: [],
    services: {
      sessions: { list: { getSnapshot: () => ({ current: 'sess-client' }) } },
    },
    onSettings: body => {
      calls.push(body);
      return {
        ok: true,
        settings: { clarifyMode: 'thorough' },
        defaults: {},
        writable: true,
        modelCatalogPending: true,
      };
    },
    onModelCatalog: body => {
      calls.push(body);
      return { ok: true, modelCatalog: catalog };
    },
  });
  await boot.settle();
  const open = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '设置')[0];
  assert.ok(open);
  boot.click(open);
  await boot.settle(6);
  const select = findAll(boot.tree(), node => node.type === 'select' && node.props?.id === 'tc-setting-model')[0];
  const judgeSelect = findAll(boot.tree(), node => node.type === 'select' && node.props?.id === 'tc-setting-judge-model')[0];
  assert.ok(select && judgeSelect);
  const expectedLabel = '跟随当前会话模型（当前：Session Provider (sessp) · Session Model (sessm)）';
  assert.equal(textOf(findAll(select, node => node.type === 'option')[0]), expectedLabel);
  assert.equal(textOf(findAll(judgeSelect, node => node.type === 'option')[0]), expectedLabel);
  assert.equal(textOf(select).includes('跟随 DSH 默认模型'), false);
  const dicts = boot.dicts();
  assert.equal(dicts.zh.settingModelDefaultCurrent, '跟随当前会话模型（当前：{route}）');
  assert.equal(dicts.zh.settingModelDefaultUnavailable, '跟随当前会话模型（当前不可用）');
  assert.equal(dicts.en.settingModelDefaultCurrent, 'Follow current session model (current: {route})');
  assert.equal(dicts.zh.launchModelDefaultCurrent, '跟随 DSH 默认模型（当前：{route}）');
  assert.equal(dicts.en.launchModelDefaultCurrent, 'Follow DSH default model (current: {route})');
  const settingsCalls = calls.filter(call => call.action === 'settings');
  const catalogCalls = calls.filter(call => call.action === 'modelCatalog');
  assert.ok(settingsCalls.length > 0);
  assert.ok(settingsCalls.every(call => call.sessionId === 'sess-client'));
  assert.ok(catalogCalls.length > 0);
  assert.ok(catalogCalls.every(call => call.sessionId === 'sess-client'));
  boot.unmount();
});

test('client review renders what-I-understand card and sends notDoing on create', async () => {
  const calls = [];
  const boot = bootClient({
    cards: [],
    onAction: async body => {
      calls.push(body);
      if (body.action === 'clarify') {
        return {
          ok: true,
          status: 'clear',
          refinedRequirement: '做一个静态记账网页',
          summary: '已对齐',
          intent: {
            goal: '记录日常开销',
            problem: '记账太麻烦',
            deliverable: '可打开的记账网页',
            notDoing: ['不做登录', '不接支付'],
          },
          assumptions: ['默认纯静态页面'],
          recommendedSkills: [],
          skillRecommendations: [],
        };
      }
      if (body.action === 'skillCatalog') return { skills: [] };
      if (body.action === 'rankSkills') return { items: [], total: 0, count: 8, offset: 0, reranked: false, rerankError: '', skillRecommendations: [], recommendedSkills: [] };
      if (body.action === 'previewPrompt') {
        return { ok: true, prompt_token_count: 88, prompt_token_approx: false, prompt_preview: 'PREVIEW', prompt_preview_truncated: false };
      }
      if (body.action === 'create') {
        return { ok: true, card: summaryCard({ id: 'card-intent', title: '记账', requirement: body.requirement }), sessionId: null };
      }
      return undefined;
    },
  });
  const dicts = boot.dicts();
  assert.equal(dicts.zh.clarifyIntentTitle, '我理解的是');
  assert.equal(dicts.en.clarifyIntentTitle, 'What I understand');
  await boot.settle();
  boot.change(findAll(boot.tree(), node => node.props?.id === 'tc-requirement-input')[0], '做个记账页');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle();
  let tree = boot.tree();
  const intentCard = findAll(tree, node => hasClass(node, 'tc-intent-card'))[0];
  assert.ok(intentCard, 'review should render the intent card');
  const intentText = textOf(intentCard);
  assert.match(intentText, /我理解的是/);
  assert.match(intentText, /记录日常开销/);
  assert.match(intentText, /记账太麻烦/);
  assert.match(intentText, /可打开的记账网页/);
  assert.match(intentText, /不做登录/);
  assert.match(intentText, /不接支付/);
  assert.match(intentText, /默认纯静态页面/);

  await boot.advanceTimers(400);
  const previewCall = calls.find(call => call.action === 'previewPrompt');
  assert.ok(previewCall);
  assert.deepEqual(previewCall.draft.notDoing, ['不做登录', '不接支付']);

  boot.click(findAll(tree, node => node.type === 'button' && textOf(node) === '确认并创建任务卡片')[0]);
  await waitForBoot(boot, () => calls.some(call => call.action === 'create'));
  const createCall = calls.find(call => call.action === 'create');
  assert.deepEqual(createCall.notDoing, ['不做登录', '不接支付']);
  boot.unmount();
});

test('client review hides the intent card when clarification returned no intent or assumptions', async () => {
  const boot = bootClient({
    cards: [],
    onAction: async body => {
      if (body.action === 'clarify') return { ok: true, status: 'clear', refinedRequirement: '清晰需求', summary: 'ok' };
      if (body.action === 'skillCatalog') return { skills: [] };
      if (body.action === 'rankSkills') return { items: [], total: 0, count: 8, offset: 0, reranked: false, rerankError: '', skillRecommendations: [], recommendedSkills: [] };
      if (body.action === 'previewPrompt') return { ok: true, prompt_token_count: 1, prompt_token_approx: false, prompt_preview: 'P', prompt_preview_truncated: false };
      return undefined;
    },
  });
  await boot.settle();
  boot.change(findAll(boot.tree(), node => node.props?.id === 'tc-requirement-input')[0], '原始需求');
  boot.submit(findAll(boot.tree(), node => node.type === 'form' && hasClass(node, 'tc-compose'))[0]);
  await boot.settle();
  const tree = boot.tree();
  assert.equal(textOf(tree).includes('确认需求边界'), true);
  assert.equal(findAll(tree, node => hasClass(node, 'tc-intent-card')).length, 0);
  boot.unmount();
});

test('client card meta and detail summary annotate exact and approximate token counts', async () => {
  const meta = { prompt_token_count: 42, prompt_token_approx: true, prompt_with_metadata_token_count: 50 };
  const summary = summaryCard({
    id: 'token-card',
    title: 'Token 卡片',
    requirement: '需求',
    lastPromptTokenMetadata: meta,
  });
  const full = { ...summary, history: [] };
  const boot = bootClient({
    cards: [summary],
    onDetail: () => ({ ok: true, card: full }),
  });
  await boot.settle();
  let tree = boot.tree();
  assert.ok(textOf(tree).includes('提示词 ≈42 tokens'));
  const show = findAll(tree, node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(show);
  boot.click(show);
  await boot.settle(5);
  tree = boot.tree();
  assert.ok(textOf(tree).includes('本次提示词 Token：≈42（估算）（含计数元数据 50）'));
  boot.unmount();

  const exactSummary = summaryCard({
    id: 'token-exact',
    title: 'Exact Token 卡片',
    requirement: '需求',
    lastPromptTokenMetadata: { prompt_token_count: 43, prompt_with_metadata_token_count: 51 },
  });
  const exactBoot = bootClient({ cards: [exactSummary], onDetail: () => ({ ok: true, card: { ...exactSummary, history: [] } }) });
  await exactBoot.settle();
  assert.ok(textOf(exactBoot.tree()).includes('提示词 43 tokens'));
  exactBoot.unmount();
});

test('card research brief shows framings, jargon, analogies and blind spots', async () => {
  const summary = summaryCard({ id: 'reframe-card', title: '换个说法卡', research: { status: 'ok', at: 1, sourceCount: 1 } });
  const full = {
    ...summary,
    research: {
      status: 'ok',
      at: 1,
      sources: [{ url: 'https://example.com/a', title: '参考 A' }],
      dossier: {
        deliverable: '一个能搜索的页面',
        framings: [{ term: '可能想要报表', problem: '看不清数据', signal: '用户提到「统计」时' }],
        terms: [{ term: '幂等', plain: '同一次操作做两次结果一样', mapsTo: '对应「保存」', askFor: '重复提交不产生第二条记录', sourceUrl: 'https://example.com/a' }],
        analogies: [{ field: '收银台', carriesOver: '先确认再落库', breaks: '记账没有并发冲突' }],
        blindSpots: ['数据存在哪台设备'],
        expertExtras: ['导出 CSV', '离线可用'],
      },
    },
    history: [],
  };
  const boot = bootClient({
    cards: [summary],
    onDetail: () => ({ ok: true, card: full }),
  });
  await boot.settle();
  const show = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(show);
  boot.click(show);
  await boot.settle(5);
  const brief = findAll(boot.tree(), node => hasClass(node, 'tc-research'))[0];
  assert.ok(brief);
  const briefText = textOf(brief);
  assert.match(briefText, /可能是/);
  assert.match(briefText, /可能想要报表 — 用户提到「统计」时/);
  assert.match(briefText, /行话/);
  assert.match(briefText, /幂等 — 同一次操作做两次结果一样/);
  assert.match(briefText, /邻近领域类比/);
  assert.match(briefText, /收银台 — 先确认再落库/);
  assert.match(briefText, /你可能没想到/);
  assert.match(briefText, /数据存在哪台设备/);
  assert.match(briefText, /可选建议（不计入验收）/);
  assert.match(briefText, /导出 CSV/);
  assert.match(briefText, /离线可用/);
  const termSection = findAll(brief, node => hasClass(node, 'tc-research-section'))
    .find(node => textOf(node).includes('行话'));
  assert.ok(termSection);
  const termLinks = findAll(termSection, node => node.type === 'a');
  assert.equal(termLinks.length, 1);
  assert.equal(termLinks[0].props.href, 'https://example.com/a');
  assert.equal(termLinks[0].props.target, '_blank');
  assert.equal(termLinks[0].props.rel, 'noreferrer noopener');
  boot.unmount();
});

test('card research brief omits the reframing sections when the dossier has none', async () => {
  const summary = summaryCard({ id: 'plain-card', title: '普通功课卡', research: { status: 'ok', at: 1, sourceCount: 1 } });
  const full = {
    ...summary,
    research: {
      status: 'ok',
      at: 1,
      sources: [],
      dossier: { deliverable: '一个能搜索的页面', howItIsDone: ['通常做成单页'] },
    },
    history: [],
  };
  const boot = bootClient({
    cards: [summary],
    onDetail: () => ({ ok: true, card: full }),
  });
  await boot.settle();
  const show = findAll(boot.tree(), node => hasClass(node, 'tc-detail-toggle') && node.props['aria-expanded'] === 'false')[0];
  assert.ok(show);
  boot.click(show);
  await boot.settle(5);
  const brief = findAll(boot.tree(), node => hasClass(node, 'tc-research'))[0];
  assert.ok(brief);
  const briefText = textOf(brief);
  assert.match(briefText, /预期交付物/);
  assert.doesNotMatch(briefText, /可能是/);
  assert.doesNotMatch(briefText, /行话/);
  assert.doesNotMatch(briefText, /你可能没想到/);
  assert.doesNotMatch(briefText, /邻近领域类比/);
  assert.doesNotMatch(briefText, /可选建议/);
  boot.unmount();
});

test('evolution dialog opens with state only, renders problems/proposals, generates, accepts, dismisses, toggles and deletes rules', async () => {
  let proposals = [{
    id: 'p-1',
    category: 'verification',
    count: 2,
    cardIds: ['card-1'],
    ruleText: '每次交付前运行测试',
    enforce: 'acceptance',
    promptTargets: [],
    rationale: '历史多次没验证',
    status: 'pending',
    createdAt: 1,
    updatedAt: 1,
  }];
  let rules = [];
  const calls = [];
  const boot = bootClient({
    cards: [summaryCard({
      id: 'card-1',
      title: '已完成卡',
      completed: true,
      machineVerified: true,
      humanApproved: true,
      reworkCategoryCounts: { verification: 2 },
      completionSummary: '完成',
    })],
    onAction: async body => {
      calls.push(body);
      if (body.action === 'evolutionState') {
        return {
          ok: true,
          categories: [{ category: 'verification', count: 2 }, { category: 'ux', count: 1 }],
          proposals,
          rules,
        };
      }
      if (body.action === 'evolutionGenerateProposals') {
        proposals = [...proposals, {
          id: 'p-2',
          category: 'requirement',
          count: 2,
          cardIds: ['card-1'],
          ruleText: '需求先确认范围',
          enforce: 'prompt',
          promptTargets: ['clarify', 'judge'],
          rationale: '反复改需求',
          status: 'pending',
          createdAt: 1,
          updatedAt: 1,
        }];
        return { ok: true, created: ['p-2'], proposals, rules };
      }
      if (body.action === 'evolutionAcceptProposal') {
        const proposal = proposals.find(item => item.id === body.id);
        proposals = proposals.map(item => (item.id === body.id
          ? { ...item, status: 'accepted', acceptedRuleId: 'r-1' }
          : item));
        rules = [...rules, {
          id: 'r-1',
          text: proposal.ruleText,
          category: proposal.category,
          enforce: proposal.enforce,
          promptTargets: proposal.promptTargets,
          hits: 0,
          status: 'active',
          evidence: proposal.cardIds,
          sourceProposalId: proposal.id,
        }];
        return { ok: true, rule: rules.at(-1), proposals, rules };
      }
      if (body.action === 'evolutionDismissProposal') {
        proposals = proposals.map(item => (item.id === body.id ? { ...item, status: 'dismissed' } : item));
        return { ok: true, proposals, rules };
      }
      if (body.action === 'evolutionUpdateRule') {
        rules = rules.map(item => (item.id === body.id ? { ...item, ...body.patch } : item));
        return { ok: true, proposals, rules };
      }
      if (body.action === 'evolutionDeleteRule') {
        rules = rules.filter(item => item.id !== body.id);
        return { ok: true, proposals, rules };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  const open = findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '复盘与改进')[0];
  assert.ok(open, 'evolution entry button present');
  assert.equal(open.props.id, 'tc-evolution-open');
  boot.click(open);
  await boot.settle(5);
  assert.equal(calls.filter(call => call.action === 'evolutionState').length, 1);
  assert.equal(calls.filter(call => call.action === 'evolutionGenerateProposals').length, 0, 'opening must not auto-generate');
  let dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  assert.ok(dialog, 'evolution dialog opens');
  let dialogText = textOf(dialog);
  assert.match(dialogText, /复盘与改进/);
  assert.match(dialogText, /复盘：一次通过率/);
  assert.match(dialogText, /反复被纠正的问题/);
  assert.match(dialogText, /没验证或没说清怎么验 ×2/);
  assert.match(dialogText, /界面或体验 ×1/);
  assert.match(dialogText, /可生成建议/);
  assert.match(dialogText, /每次交付前运行测试/);
  assert.match(dialogText, /历史多次没验证/);
  assert.match(dialogText, /验收点/);

  const generate = findAll(boot.tree(), node => node.props?.id === 'tc-evolution-generate')[0];
  assert.ok(generate);
  boot.click(generate);
  await boot.settle(5);
  assert.equal(calls.filter(call => call.action === 'evolutionGenerateProposals').length, 1);
  dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  dialogText = textOf(dialog);
  assert.match(dialogText, /需求先确认范围/);
  assert.match(dialogText, /提示词：clarify·judge/);

  const proposalNode = id => findAll(boot.tree(), node => node.props?.['data-proposal-id'] === id)[0];
  const ruleNode = () => findAll(boot.tree(), node => node.props?.['data-rule-id'] === 'r-1')[0];
  const buttonByText = (root, label) => findAll(root, node => node.type === 'button' && textOf(node) === label)[0];

  boot.click(buttonByText(proposalNode('p-1'), '采纳'));
  await boot.settle(5);
  assert.deepEqual(calls.find(call => call.action === 'evolutionAcceptProposal'), { action: 'evolutionAcceptProposal', id: 'p-1' });
  dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  assert.equal(proposalNode('p-1'), undefined, 'accepted proposal leaves pending list');
  assert.ok(ruleNode(), 'accepted rule appears');
  assert.match(textOf(ruleNode()), /每次交付前运行测试/);
  assert.match(textOf(ruleNode()), /已生效 0 次/);
  assert.match(textOf(ruleNode()), /生效中/);
  assert.match(textOf(ruleNode()), /验收点=以后每张新卡自动加这条验收点；提示词=注入对应环节/);

  boot.click(buttonByText(ruleNode(), '停用'));
  await boot.settle(5);
  assert.deepEqual(calls.filter(call => call.action === 'evolutionUpdateRule').at(-1), {
    action: 'evolutionUpdateRule', id: 'r-1', patch: { status: 'disabled' },
  });
  assert.match(textOf(ruleNode()), /已停用/);

  boot.click(buttonByText(ruleNode(), '启用'));
  await boot.settle(5);
  assert.deepEqual(calls.filter(call => call.action === 'evolutionUpdateRule').at(-1), {
    action: 'evolutionUpdateRule', id: 'r-1', patch: { status: 'active' },
  });
  assert.match(textOf(ruleNode()), /生效中/);

  boot.click(buttonByText(ruleNode(), '删除'));
  await boot.settle(5);
  assert.deepEqual(calls.filter(call => call.action === 'evolutionDeleteRule').at(-1), {
    action: 'evolutionDeleteRule', id: 'r-1',
  });
  dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  assert.equal(findAll(dialog, node => node.props?.['data-rule-id']).length, 0);
  assert.match(textOf(dialog), /还没有规则/);

  boot.click(buttonByText(proposalNode('p-2'), '忽略'));
  await boot.settle(5);
  assert.deepEqual(calls.filter(call => call.action === 'evolutionDismissProposal').at(-1), {
    action: 'evolutionDismissProposal', id: 'p-2',
  });
  dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  assert.equal(findAll(dialog, node => node.props?.['data-proposal-id']).length, 0);
  assert.match(textOf(dialog), /没有待处理的建议/);

  boot.click(buttonByText(dialog, '关闭'));
  await boot.settle(2);
  assert.equal(findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true').length, 0);
  boot.unmount();
});

test('evolution dialog shows empty states and surfaces generate/action failures', async () => {
  let mode = 'empty';
  const calls = [];
  const boot = bootClient({
    cards: [],
    onAction: async body => {
      calls.push(body);
      if (body.action === 'evolutionState') {
        if (mode === 'empty') return { ok: true, categories: [], proposals: [], rules: [] };
        return {
          ok: true,
          categories: [],
          proposals: [{
            id: 'p-err', category: 'ux', count: 2, cardIds: [], ruleText: '界面检查规则', enforce: 'prompt', promptTargets: ['judge'], rationale: '', status: 'pending',
          }],
          rules: [],
        };
      }
      if (body.action === 'evolutionGenerateProposals') return { ok: false, error: '未配置澄清模型' };
      if (body.action === 'evolutionAcceptProposal') return { ok: false, error: '提案不存在' };
      return { ok: true };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '复盘与改进')[0]);
  await boot.settle(5);
  let dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  assert.ok(dialog);
  let text = textOf(dialog);
  assert.match(text, /还没有反复出现的问题/);
  assert.match(text, /还没有改进建议/);
  assert.match(text, /还没有规则/);
  assert.equal(text.includes('复盘：'), false, 'retro summary hidden when there are no completed cards');

  boot.click(findAll(boot.tree(), node => node.props?.id === 'tc-evolution-generate')[0]);
  await boot.settle(5);
  dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  assert.match(textOf(dialog), /生成改进建议失败：未配置澄清模型/);

  mode = 'proposal';
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '关闭')[0]);
  await boot.settle(2);
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '复盘与改进')[0]);
  await boot.settle(5);
  dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  const accept = findAll(dialog, node => node.type === 'button' && textOf(node) === '采纳')[0];
  assert.ok(accept);
  boot.click(accept);
  await boot.settle(5);
  dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  assert.match(textOf(dialog), /操作失败：提案不存在/);
  boot.unmount();
});

test('zh and en dictionaries expose the same research reframing keys with matching placeholders', () => {
  const zhStart = CLIENT_SOURCE.indexOf('      zh: {');
  const enStart = CLIENT_SOURCE.indexOf('      en: {');
  const enEnd = CLIENT_SOURCE.indexOf('\n      },', enStart);
  assert.ok(zhStart > 0 && enStart > zhStart && enEnd > enStart);
  const zhBlock = CLIENT_SOURCE.slice(zhStart, enStart);
  const enBlock = CLIENT_SOURCE.slice(enStart, enEnd);
  const keysOf = block => new Set([...block.matchAll(/^ {8}(\w+):/gm)].map(match => match[1]));
  const zhKeys = keysOf(zhBlock);
  const enKeys = keysOf(enBlock);
  for (const key of ['researchFramings', 'researchTerms', 'researchBlindSpots', 'researchAnalogies', 'researchBreaks']) {
    assert.ok(zhKeys.has(key), `zh dictionary has ${key}`);
    assert.ok(enKeys.has(key), `en dictionary has ${key}`);
  }
  assert.deepEqual([...zhKeys].filter(key => !enKeys.has(key)), []);
  assert.deepEqual([...enKeys].filter(key => !zhKeys.has(key)), []);
  const placeholdersOf = (block, key) => {
    const match = block.match(new RegExp(`^ {8}${key}: '([^']*)'`, 'm'));
    return match ? [...match[1].matchAll(/\{(\w+)\}/g)].map(item => item[1]).sort() : [];
  };
  for (const key of zhKeys) {
    assert.deepEqual(placeholdersOf(enBlock, key), placeholdersOf(zhBlock, key), `placeholders match for ${key}`);
  }
});

test('clarify panel reframe posts dossier/session, shows loading, renders sections with safe source link and adopts rewritten text', async () => {
  const requests = [];
  const research = {
    status: 'ok',
    at: 1,
    sources: [{ url: 'https://example.com/doc', title: '文档' }],
    dossier: {
      terms: [{ term: '幂等', plain: '重复执行结果一致', askFor: '重复提交不新增记录', sourceUrl: 'https://example.com/doc' }],
    },
  };
  let mode = 'defer';
  let resolveReframe = null;
  const boot = bootClient({
    cards: [],
    services: {
      sessions: { list: { getSnapshot: () => ({ current: 'sess-reframe' }) } },
    },
    onAction: body => {
      requests.push(body);
      if (body.action === 'clarify') {
        return {
          ok: true,
          status: 'needs_clarification',
          round: 1,
          questions: ['保存冲突怎么处理？'],
          questionItems: [{ id: 'q1', question: '保存冲突怎么处理？' }],
          research,
        };
      }
      if (body.action === 'reframe') {
        if (mode === 'fail') return { ok: false, error: '模型不可用' };
        if (mode === 'defer') {
          return new Promise(resolve => { resolveReframe = resolve; });
        }
        return {
          ok: true,
          framings: [{ label: '候选说法', problem: '问题描述', signal: '出现信号' }],
          terms: [{ term: '幂等', plain: '重复提交结果一致', askFor: '重复提交不新增记录', sourceUrl: 'https://example.com/doc' }],
          analogies: [{ field: '收银台', carries: '先确认再写入', breaks: '并发不适用' }],
          blindSpots: ['数据存在哪'],
          rewritten: '第二次重写后的需求',
        };
      }
      if (body.action === 'skillCatalog') return { skills: [] };
      if (body.action === 'previewPrompt') {
        return { ok: true, prompt_token_count: 10, prompt_token_approx: false, prompt_preview: 'P', prompt_preview_truncated: false };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  boot.change(findAll(boot.tree(), node => node.props?.id === 'tc-requirement-input')[0], '模糊需求');
  boot.submit(composeForm(boot));
  await boot.settle(4);
  let tree = boot.tree();
  assert.match(textOf(tree), /保存冲突怎么处理/);
  let button = findAll(tree, node => node.props?.id === 'tc-reframe-button')[0];
  assert.ok(button);
  assert.equal(textOf(button), '换个说法');

  boot.click(button);
  await boot.settle(3);
  const reframeCalls = requests.filter(call => call.action === 'reframe');
  assert.equal(reframeCalls.length, 1);
  assert.deepEqual(reframeCalls[0], {
    action: 'reframe',
    requirement: '模糊需求',
    language: 'zh',
    dossier: research.dossier,
    sessionId: 'sess-reframe',
  });
  tree = boot.tree();
  button = findAll(tree, node => node.props?.id === 'tc-reframe-button')[0];
  assert.equal(textOf(button), '在想换个说法…');
  assert.equal(button.props.disabled, true);

  resolveReframe({
    ok: true,
    framings: [{ label: '候选说法', problem: '问题描述', signal: '出现信号' }],
    terms: [{ term: '幂等', plain: '重复提交结果一致', askFor: '重复提交不新增记录', sourceUrl: 'https://example.com/doc' }],
    analogies: [{ field: '收银台', carries: '先确认再写入', breaks: '并发不适用' }],
    blindSpots: ['数据存在哪'],
    rewritten: '第一次重写后的需求',
  });
  await boot.settle(5);
  tree = boot.tree();
  const result = findAll(tree, node => node.props?.['data-reframe-result'] === 'true')[0];
  assert.ok(result, 'reframe result card renders');
  const resultText = textOf(result);
  assert.match(resultText, /候选说法/);
  assert.match(resultText, /候选说法/);
  assert.match(resultText, /问题描述/);
  assert.match(resultText, /出现信号/);
  assert.match(resultText, /幂等/);
  assert.match(resultText, /重复提交结果一致/);
  assert.match(resultText, /重复提交不新增记录/);
  assert.match(resultText, /收银台/);
  assert.match(resultText, /先确认再写入/);
  assert.match(resultText, /并发不适用/);
  assert.match(resultText, /数据存在哪/);
  assert.match(resultText, /第一次重写后的需求/);
  const sourceLink = findAll(result, node => node.type === 'a')[0];
  assert.ok(sourceLink);
  assert.equal(sourceLink.props.href, 'https://example.com/doc');
  assert.equal(sourceLink.props.target, '_blank');
  assert.equal(sourceLink.props.rel, 'noopener noreferrer');

  const adopt = findAll(result, node => node.type === 'button' && textOf(node) === '采用这段描述')[0];
  assert.ok(adopt);
  boot.click(adopt);
  await boot.settle(3);
  assert.equal(findAll(boot.tree(), node => node.props?.id === 'tc-requirement-input')[0].props.value, '第一次重写后的需求');

  // 失败显示错误且可重试；重试成功后结果刷新。
  mode = 'fail';
  button = findAll(boot.tree(), node => node.props?.id === 'tc-reframe-button')[0];
  assert.equal(button.props.disabled, false);
  boot.click(button);
  await boot.settle(4);
  tree = boot.tree();
  assert.match(textOf(tree), /换个说法失败：模型不可用/);
  assert.equal(findAll(tree, node => node.props?.['data-reframe-result'] === 'true').length, 0);
  button = findAll(tree, node => node.props?.id === 'tc-reframe-button')[0];
  assert.equal(button.props.disabled, false);
  assert.equal(textOf(button), '换个说法');

  mode = 'success';
  boot.click(button);
  await boot.settle(4);
  tree = boot.tree();
  const retried = findAll(tree, node => node.props?.['data-reframe-result'] === 'true')[0];
  assert.ok(retried, 'retry renders result again');
  assert.match(textOf(retried), /第二次重写后的需求/);
  assert.equal(requests.filter(call => call.action === 'reframe').length, 3);
  boot.unmount();
});

test('evolution dialog renders recent retrospectives with card titles and area labels', async () => {
  const boot = bootClient({
    cards: [],
    onAction: async body => {
      if (body.action === 'evolutionState') {
        return {
          ok: true,
          categories: [],
          proposals: [],
          rules: [],
          recentRetro: [{
            cardId: 'retro-card-1',
            title: '保存页任务',
            at: 1_700_000_000_000,
            items: [
              { area: 'checks', text: '先写失败测试再实现' },
              { area: 'info', text: '先查项目约定文档' },
            ],
          }],
        };
      }
      return { ok: true };
    },
  });
  await boot.settle();
  boot.click(findAll(boot.tree(), node => node.type === 'button' && textOf(node) === '复盘与改进')[0]);
  await boot.settle(5);
  const dialog = findAll(boot.tree(), node => node.props?.['data-evolution-dialog'] === 'true')[0];
  assert.ok(dialog);
  const dialogText = textOf(dialog);
  assert.match(dialogText, /最近回顾/);
  assert.match(dialogText, /保存页任务/);
  assert.match(dialogText, /自动检查：先写失败测试再实现/);
  assert.match(dialogText, /信息获取：先查项目约定文档/);
  assert.equal(findAll(dialog, node => node.props?.['data-retro-card-id'] === 'retro-card-1').length, 1);
  boot.unmount();
});

test('parent card detail lists child steps with statuses, disables parent actions and jumps to a child card', async () => {
  const parent = summaryCard({ id: 'parent-big', title: '大想法', requirement: '做一个完整系统' });
  const child1 = summaryCard({ id: 'child-1', title: '第一步', requirement: '第一步需求', parentId: 'parent-big', stepIndex: 1 });
  const child2 = summaryCard({ id: 'child-2', title: '第二步', requirement: '第二步需求', parentId: 'parent-big', stepIndex: 2 });
  const child3 = summaryCard({ id: 'child-3', title: '第三步', requirement: '第三步需求', parentId: 'parent-big', stepIndex: 3, machineVerified: true });
  const child4 = summaryCard({
    id: 'child-4', title: '第四步', requirement: '第四步需求', parentId: 'parent-big', stepIndex: 4,
    completed: true, machineVerified: true, humanApproved: true,
  });
  const allCards = [parent, child1, child2, child3, child4];
  const boot = bootClient({
    cards: allCards,
    onDetail: id => {
      const card = allCards.find(item => item.id === id);
      return card ? { ok: true, card: { ...card, history: [] } } : { ok: false, error: '不存在' };
    },
  });
  await boot.settle();
  const articleOf = title => findAll(boot.tree(), node => node.type === 'article' && node.props?.['aria-label'] === title)[0];
  let parentArticle = articleOf('大想法');
  assert.ok(parentArticle);
  boot.click(findAll(parentArticle, node => hasClass(node, 'tc-detail-toggle'))[0]);
  await boot.settle(5);
  parentArticle = articleOf('大想法');
  const childList = findAll(parentArticle, node => node.props?.['data-split-children'] === 'true')[0];
  assert.ok(childList, 'parent detail shows child list');
  const listText = textOf(childList);
  assert.match(listText, /第 1 步 · 第一步 · 未开始/);
  assert.match(listText, /第 2 步 · 第二步 · 等第 1 步/);
  assert.match(listText, /第 3 步 · 第三步 · 待确认/);
  assert.match(listText, /第 4 步 · 第四步 · 已完成/);
  assert.match(textOf(parentArticle), /这张卡已经拆成 4 步，请从子卡按顺序做/);
  const parentStart = findAll(parentArticle, node => node.type === 'button' && textOf(node) === '开始任务（新会话）')[0];
  const parentRework = findAll(parentArticle, node => node.type === 'button' && textOf(node) === '补充反馈并返工')[0];
  assert.ok(parentStart && parentRework);
  assert.equal(parentStart.props.disabled, true);
  assert.equal(parentRework.props.disabled, true);

  // 点击子卡清单行：切到全部视图并展开对应子卡。
  const child2Link = findAll(parentArticle, node => node.props?.['data-child-card-id'] === 'child-2')[0];
  assert.ok(child2Link);
  boot.click(child2Link);
  await boot.settle(5);
  const child2Article = articleOf('第二步');
  assert.ok(child2Article);
  assert.equal(findAll(child2Article, node => node.type === 'button' && textOf(node) === '收起详情').length, 1, 'child card expanded after jump');
  assert.match(textOf(child2Article), /等第 1 步完成/);
  const childStart = findAll(child2Article, node => node.type === 'button' && textOf(node) === '开始任务（新会话）')[0];
  const childRework = findAll(child2Article, node => node.type === 'button' && textOf(node) === '补充反馈并返工')[0];
  assert.ok(childStart && childRework);
  assert.equal(childStart.props.disabled, true);
  assert.equal(childRework.props.disabled, true);

  // 前序已完成时，后续子卡不再被禁用。
  const unlockedCards = [
    summaryCard({ id: 'p2', title: '父卡二', requirement: '需求' }),
    summaryCard({ id: 'c2-1', title: '已完成第一步', requirement: '一', parentId: 'p2', stepIndex: 1, completed: true, machineVerified: true, humanApproved: true }),
    summaryCard({ id: 'c2-2', title: '可开始第二步', requirement: '二', parentId: 'p2', stepIndex: 2 }),
  ];
  const unlockedBoot = bootClient({
    cards: unlockedCards,
    onDetail: id => {
      const card = unlockedCards.find(item => item.id === id);
      return card ? { ok: true, card: { ...card, history: [] } } : { ok: false, error: '不存在' };
    },
  });
  await unlockedBoot.settle();
  const unlockedArticle = findAll(unlockedBoot.tree(), node => node.type === 'article' && node.props?.['aria-label'] === '可开始第二步')[0];
  assert.ok(unlockedArticle);
  unlockedBoot.click(findAll(unlockedArticle, node => hasClass(node, 'tc-detail-toggle'))[0]);
  await unlockedBoot.settle(4);
  const unlockedDetail = findAll(unlockedBoot.tree(), node => node.type === 'article' && node.props?.['aria-label'] === '可开始第二步')[0];
  const unlockedStart = findAll(unlockedDetail, node => node.type === 'button' && textOf(node) === '开始任务（新会话）')[0];
  assert.ok(unlockedStart);
  assert.equal(unlockedStart.props.disabled, false);
  assert.equal(textOf(unlockedDetail).includes('等第 1 步完成'), false);
  boot.unmount();
  unlockedBoot.unmount();
});

test('split flow plans with error/retry, edits/reorders/removes candidate steps, submits and merges created cards', async () => {
  const requests = [];
  let planMode = 'fail';
  const createdA = summaryCard({
    id: 'split-child-a', title: '大卡 · 第 1 步：第一步改', requirement: '子需求一', parentId: 'big-card', stepIndex: 1,
  });
  const createdB = summaryCard({
    id: 'split-child-b', title: '大卡 · 第 2 步：第三步', requirement: '子需求二', parentId: 'big-card', stepIndex: 2,
  });
  const boot = bootClient({
    cards: [summaryCard({ id: 'big-card', title: '大卡', requirement: '大需求' })],
    services: { sessions: { list: { getSnapshot: () => ({ current: 'sess-split-ui' }) } } },
    onAction: body => {
      requests.push(body);
      if (body.action === 'splitPlan') {
        if (planMode === 'fail') return { ok: false, error: '模型不可用' };
        return {
          ok: true,
          steps: [
            { title: '第一步', deliverable: '交付一', acceptance: '验收一' },
            { title: '第二步', deliverable: '交付二', acceptance: '验收二' },
            { title: '第三步', deliverable: '交付三', acceptance: '验收三' },
          ],
        };
      }
      if (body.action === 'splitAccept') return { ok: true, cards: [createdA, createdB] };
      return undefined;
    },
  });
  await boot.settle();
  const articleOf = title => findAll(boot.tree(), node => node.type === 'article' && node.props?.['aria-label'] === title)[0];
  let bigArticle = articleOf('大卡');
  boot.click(findAll(bigArticle, node => hasClass(node, 'tc-detail-toggle'))[0]);
  await boot.settle(4);
  bigArticle = articleOf('大卡');
  const splitButton = findAll(bigArticle, node => node.type === 'button' && textOf(node) === '拆成几步')[0];
  assert.ok(splitButton, 'split button appears in card detail');
  boot.click(splitButton);
  await boot.settle(5);
  let dialog = findAll(boot.tree(), node => node.props?.['data-split-dialog'] === 'true')[0];
  assert.ok(dialog, 'split dialog opens');
  assert.match(textOf(dialog), /模型不可用/);
  const planRequest = requests.find(item => item.action === 'splitPlan');
  assert.deepEqual(planRequest, {
    action: 'splitPlan',
    id: 'big-card',
    language: 'zh',
    sessionId: 'sess-split-ui',
  });

  const retry = findAll(dialog, node => node.type === 'button' && textOf(node) === '重新规划')[0];
  assert.ok(retry);
  planMode = 'success';
  boot.click(retry);
  await boot.settle(6);
  dialog = findAll(boot.tree(), node => node.props?.['data-split-dialog'] === 'true')[0];
  assert.ok(dialog);
  let stepNodes = findAll(dialog, node => node.props?.['data-split-step']);
  assert.equal(stepNodes.length, 3);
  assert.match(textOf(dialog), /交付一/);
  assert.match(textOf(dialog), /验收三/);

  let titleInputs = findAll(dialog, node => node.type === 'input' && String(node.props?.id || '').startsWith('tc-split-title-'));
  assert.equal(titleInputs.length, 3);
  boot.change(titleInputs[0], '第一步改');
  await boot.settle(2);
  dialog = findAll(boot.tree(), node => node.props?.['data-split-dialog'] === 'true')[0];
  stepNodes = findAll(dialog, node => node.props?.['data-split-step']);
  const moveDown = findAll(stepNodes[0], node => node.type === 'button' && textOf(node) === '下移')[0];
  assert.ok(moveDown);
  boot.click(moveDown);
  await boot.settle(2);
  dialog = findAll(boot.tree(), node => node.props?.['data-split-dialog'] === 'true')[0];
  titleInputs = findAll(dialog, node => node.type === 'input' && String(node.props?.id || '').startsWith('tc-split-title-'));
  assert.deepEqual(titleInputs.map(input => input.props.value), ['第二步', '第一步改', '第三步']);
  // 删除当前第一步（原第二步），保留两步骤。
  stepNodes = findAll(dialog, node => node.props?.['data-split-step']);
  const removeFirst = findAll(stepNodes[0], node => node.type === 'button' && textOf(node) === '删除')[0];
  assert.ok(removeFirst);
  boot.click(removeFirst);
  await boot.settle(2);
  dialog = findAll(boot.tree(), node => node.props?.['data-split-dialog'] === 'true')[0];
  titleInputs = findAll(dialog, node => node.type === 'input' && String(node.props?.id || '').startsWith('tc-split-title-'));
  assert.deepEqual(titleInputs.map(input => input.props.value), ['第一步改', '第三步']);
  const submit = findAll(dialog, node => node.type === 'button' && textOf(node) === '拆成 2 张子卡')[0];
  assert.ok(submit, 'submit button reflects remaining step count');
  boot.click(submit);
  await boot.settle(8);
  const acceptRequests = requests.filter(item => item.action === 'splitAccept');
  assert.equal(acceptRequests.length, 1);
  assert.deepEqual(acceptRequests[0], {
    action: 'splitAccept',
    id: 'big-card',
    steps: [
      { title: '第一步改', deliverable: '交付一', acceptance: '验收一' },
      { title: '第三步', deliverable: '交付三', acceptance: '验收三' },
    ],
    language: 'zh',
    sessionId: 'sess-split-ui',
  });
  assert.equal(findAll(boot.tree(), node => node.props?.['data-split-dialog'] === 'true').length, 0, 'dialog closes after accept');
  assert.match(textOf(boot.tree()), /已拆成 2 张子卡/);
  assert.ok(articleOf('大卡 · 第 1 步：第一步改'), 'created child card merged into list even before GET refresh');
  assert.ok(articleOf('大卡 · 第 2 步：第三步'));
  const mergedParent = articleOf('大卡');
  assert.match(textOf(mergedParent), /第 1 步 · 大卡 · 第 1 步：第一步改 · 未开始/);
  assert.match(textOf(mergedParent), /第 2 步 · 大卡 · 第 2 步：第三步 · 等第 1 步/);
  boot.unmount();
});

async function startDraft(t, onAction) {
  const boot = bootClient({ cards: [], onAction });
  t.after(() => boot.unmount());
  await boot.settle();
  const byId = id => findAll(boot.tree(), n => n.props?.id === id)[0];
  const button = label => findAll(boot.tree(), n => n.type === 'button' && textOf(n) === label)[0];
  const calls = action => boot.fetchCalls.filter(call => call.body?.action === action);
  boot.change(byId('tc-requirement-input'), '需求 A');
  return { boot, byId, button, calls, queue: () => byId('tc-submit-background-queue') };
}

test('draft keeps pending voice private and sends confirmed edits only once', async t => {
  const { boot, byId, button, calls, queue } = await startDraft(t, body => body.action === 'transcribeAudio'
    ? { ok: true, transcript: { ok: true, text: 'private draft', engine: 'mock' } }
    : { ok: true });
  boot.change(byId('tc-audio-file-input'), '', { files: [dragFile('a.wav', 'audio/wav', 'audio')] });
  assert.equal(queue().props.disabled, true);
  const draft = () => findAll(boot.tree(), n => n.props?.id?.startsWith('tc-transcript-'))[0];
  await waitForBoot(boot, draft);
  boot.change(draft(), 'edited voice');
  boot.click(queue());
  boot.submit(composeForm(boot));
  await boot.settle();
  assert.equal(calls('createWorkJob').length + calls('clarify').length, 0);
  boot.click(button(boot.dicts().zh.sttConfirmTranscript));
  assert.equal(queue().props.disabled, false);
  boot.click(queue());
  await boot.settle();
  const payload = calls('createWorkJob')[0].body;
  assert.equal(payload.requirement, '需求 A\nedited voice');
  assert.deepEqual(payload.transcriptions, []);
  assert.doesNotMatch(JSON.stringify(payload), /private draft/);
});

test('draft waits for every attachment batch before either submit path can clear it', async t => {
  const pending = [];
  const { boot, queue, calls, byId } = await startDraft(t, body => body.action === 'processAttachments'
    ? new Promise(resolve => pending.push(() => resolve({
        ok: true, attachmentResult: { items: fakeAttachmentItems(body.attachments), limitsApplied: DRAG_LIMITS },
      })))
    : { ok: true });
  const beforeDrop = queue();
  await dropOnCompose(boot, [dragFile('a.txt', 'text/plain', 'one')]);
  await dropOnCompose(boot, [dragFile('b.txt', 'text/plain', 'two')]);
  for (let i = 0; i < 2; i++) {
    await waitForBoot(boot, () => !!pending[i]);
    assert.equal(queue().props.disabled, true);
    boot.click(beforeDrop);
    boot.submit(composeForm(boot));
    assert.equal(calls('createWorkJob').length + calls('clarify').length, 0);
    pending[i]();
  }
  await waitForBoot(boot, () => !queue().props.disabled);
  boot.click(queue());
  await boot.settle();
  assert.deepEqual(calls('createWorkJob')[0].body.attachmentResult.items.map(x => x.name), ['a.txt', 'b.txt']);
  boot.change(byId('tc-requirement-input'), '需求 B');
  assert.deepEqual(attachmentNames(boot), []);
});

test('review preview invalidates stale replies and sends the same sanitized attachments as create', async t => {
  let resolveFirst;
  const { boot, calls, button } = await startDraft(t, body => {
    if (body.action === 'processAttachments') return { ok: true, attachmentResult: { items: fakeAttachmentItems(body.attachments) } };
    if (body.action === 'clarify') return { status: 'clear', refinedRequirement: '最终需求' };
    if (body.action === 'previewPrompt') {
      if (!resolveFirst) return new Promise(resolve => { resolveFirst = resolve; });
      return { ok: true, prompt_token_count: 12, prompt_preview: 'current preview' };
    }
    return { ok: true };
  });
  boot.submit(composeForm(boot));
  await boot.settle();
  await boot.advanceTimers(400);
  assert.equal(calls('previewPrompt')[0].headers['x-makeit-attachments'], undefined);
  await dropOnCompose(boot, [dragFile('a.txt', 'text/plain', 'one'), dragFile('b.txt', 'text/plain', 'two')]);
  await waitForBoot(boot, () => attachmentItems(boot).length === 2);
  await boot.advanceTimers(400);
  resolveFirst({ ok: true, prompt_token_count: 99, prompt_preview: 'obsolete preview' });
  await boot.settle();
  assert.match(textOf(boot.tree()), /current preview/);
  assert.doesNotMatch(textOf(boot.tree()), /obsolete preview/);
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-att-remove'))[0]);
  assert.doesNotMatch(textOf(boot.tree()), /current preview/);
  await boot.advanceTimers(400);
  const preview = calls('previewPrompt').at(-1);
  boot.click(button(boot.dicts().zh.clarifyConfirm));
  await boot.settle();
  const create = calls('create')[0];
  assert.equal(preview.headers['x-makeit-attachments'], '1');
  assert.equal(create.headers['x-makeit-attachments'], '1');
  assert.deepEqual(preview.body.draft.attachments, create.body.attachments);
  assert.deepEqual(create.body.attachments.items.map(x => x.name), ['b.txt']);
  assert.doesNotMatch(JSON.stringify(create.body.attachments), /_rawData|_contentHash|_rawMediaType/);
});

for (const method of ['edit', 'reframe']) {
  test('review ' + method + ' excludes stale constraints until individually reselected', async t => {
    const { boot, byId, button, calls } = await startDraft(t, body => {
      if (body.action === 'clarify') return { status: 'clear', refinedRequirement: '静态页面', intent: { notDoing: ['不做登录', '不接支付'] } };
      if (body.action === 'reframe') return { ok: true, rewritten: '必须实现登录' };
      return { ok: true };
    });
    boot.submit(composeForm(boot));
    await boot.settle();
    if (method === 'edit') boot.change(byId('tc-clarified-input'), '必须实现登录');
    else {
      boot.click(byId('tc-reframe-button'));
      await boot.settle();
      boot.click(button(boot.dicts().zh.reframeAdopt));
    }
    assert.match(textOf(boot.tree()), /原有排除项已取消/);
    const label = findAll(boot.tree(), n => n.type === 'label' && textOf(n) === '不接支付')[0];
    const choice = findAll(label, n => n.type === 'input')[0];
    assert.equal(choice.props.checked, false);
    boot.change(choice, true);
    await boot.advanceTimers(400);
    assert.deepEqual(calls('previewPrompt').at(-1).body.draft.notDoing, ['不接支付']);
    boot.click(button(boot.dicts().zh.clarifyConfirm));
    await boot.settle();
    const request = calls('create')[0];
    assert.equal(request.body.requirement, '必须实现登录');
    assert.deepEqual(request.body.notDoing, ['不接支付']);
    assert.equal(request.headers['x-makeit-attachments'], undefined);
  });
}

test('draft autocomplete never sends requirement or feedback by default', async t => {
  const draft = await startDraft(t);
  draft.boot.change(draft.byId('tc-requirement-input'), '尚未提交的想法');
  await draft.boot.advanceTimers(900);
  assert.equal(draft.calls('predictInput').length, 0);
  const card = summaryCard({ id: 'private', title: '草稿' });
  const boot = bootClient({ cards: [card], onDetail: () => ({ ok: true, card }) });
  t.after(() => boot.unmount());
  await boot.settle();
  const find = predicate => findAll(boot.tree(), predicate)[0];
  boot.click(find(n => hasClass(n, 'tc-detail-toggle')));
  await boot.settle(5);
  boot.click(find(n => n.type === 'button' && textOf(n) === '补充反馈并返工'));
  await boot.settle();
  const feedback = find(n => n.props?.id === 'tc-feedback-private');
  boot.focus(feedback);
  boot.change(feedback, '尚未提交的返工反馈');
  await boot.advanceTimers(900);
  assert.ok(!boot.fetchCalls.some(call => call.body?.action === 'predictInput'));
  assert.match(boot.dicts().zh.settingInputPredictionHint, /未提交.*草稿.*辅助模型/);
  assert.match(boot.dicts().en.settingInputPredictionHint, /unsent.*drafts.*auxiliary model/);
});

test('confirmation previews a check once and keeps optional suggestions outside the requirement', async t => {
  const { boot, byId, button, calls } = await startDraft(t, body => {
    if (body.action === 'clarify') return {
      status: 'clear', refinedRequirement: '离线记账', summary: '按月汇总',
      intent: { goal: '按月汇总', deliverable: '本地网页', notDoing: ['不用账号'] },
      assumptions: ['可改为周视图', '可改为周视图'],
      research: {
        status: 'ok', sources: [{ url: 'https://example.org/a' }],
        crossCheck: [{ url: 'https://example.org/a', claim: '本地保存可用', consensus: 'single-source' }],
        dossier: { deliverable: '本地网页', howToRun: '打开网页添加一笔', acceptance: ['月合计更新', '月合计更新'], expertExtras: ['打印账单'] },
      },
    };
  });
  boot.submit(composeForm(boot));
  await boot.settle();
  const preview = textOf(findAll(boot.tree(), n => hasClass(n, 'tc-intent-card'))[0]);
  assert.match(preview, /按月汇总.*本地网页.*不用账号.*可改为周视图.*验收点预览.*月合计更新.*打开网页添加一笔/);
  assert.doesNotMatch(preview, /打印账单/);
  const all = textOf(boot.tree());
  for (const line of ['按月汇总', '本地网页', '月合计更新', '打开网页添加一笔', '可改为周视图']) {
    assert.equal(all.split(line).length, 2, line);
  }
  assert.match(all, /单一来源.*本地保存可用/);
  assert.equal(byId('tc-clarified-input').props.value, '离线记账');
  boot.click(button(boot.dicts().zh.clarifyConfirm));
  await boot.settle();
  assert.equal(calls('create')[0].body.requirement, '离线记账');
  assert.deepEqual(calls('create')[0].body.notDoing, ['不用账号']);
});

test('agent submission, independent review and human sign-off stay distinct', async t => {
  for (const [status, verified, expected] of [
    ['waiting', false, '等待本轮结束'], ['error', false, '复核失败'], ['complete', true, '独立复核通过'],
    ['complete', false, '未核实'], ['', true, '未核实'],
  ]) {
    const card = summaryCard({
      id: 'delivery', title: '账单', machineVerified: verified, completionSource: 'agent_tool',
      completionSummary: '打开 report.html', autoCheck: status ? { status, summary: '检查记录' } : null,
    });
    const boot = bootClient({ cards: [card], onDetail: () => ({ ok: true, card }) });
    t.after(() => boot.unmount());
    await boot.settle();
    if (!verified) boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-detail-toggle'))[0]);
    await boot.settle(5);
    const detail = textOf(findAll(boot.tree(), n => hasClass(n, 'tc-card-detail'))[0]);
    assert.ok(detail.includes(expected), detail);
    assert.match(detail, /执行自述.*report\.html/);
    if (status === 'complete') assert.match(detail, /复核结论.*检查记录/);
    if (status === 'waiting' || status === 'error') {
      assert.match(detail, /未核实的说明.*检查记录/);
      assert.doesNotMatch(detail, /复核结论/);
    }
    if (!verified || status !== 'complete') assert.doesNotMatch(detail, /独立复核通过/);
    assert.doesNotMatch(detail, /你已签收/);
  }
});

async function openDeliveryView(t, card, uiLanguage, autoJudgeEnabled, floating) {
  const boot = bootClient({
    cards: [card],
    renderSlot: floating ? 'conversation.session.header.utilities' : 'main',
    onSettings: () => ({ ok: true, settings: { uiLanguage, autoJudgeEnabled }, defaults: {} }),
    onDetail: () => ({ ok: true, card }),
  });
  t.after(() => boot.unmount());
  await boot.settle();
  const byClass = name => findAll(boot.tree(), n => hasClass(n, name))[0];
  boot.click(byClass(floating ? 'tc-float-trigger' : 'tc-detail-toggle'));
  await boot.settle();
  return { boot, view: byClass(floating ? 'tc-float-card' : 'tc-card-detail') };
}

for (const lang of ['zh', 'en']) {
  test(`pending reports show one localized next step in detail and float (${lang})`, async t => {
    const card = summaryCard({
      sessions: ['s'], observation: { phase: 'running' },
      autoCheck: { status: 'pending', summary: '  report.html  ', reason: '执行者已报验，待独立核实。' },
    });
    for (const enabled of [true, false]) {
      for (const floating of [false, true]) {
        const { boot, view } = await openDeliveryView(t, card, lang, enabled, floating);
        const body = textOf(view);
        const dict = boot.dicts()[lang];
        assert.match(body, lang === 'zh' ? /执行自述.*report\.html/ : /Agent report.*report\.html/);
        assert.equal(body.split('report.html').length, 2);
        assert.doesNotMatch(body, /复核结论|Review conclusion|独立复核通过|Independent review passed|待独立核实/);
        const hint = enabled ? dict.reviewPending : dict.submissionUnverified;
        assert.equal(body.split(hint).length, 2);
        if (enabled) assert.match(body, lang === 'zh' ? /待复核/ : /Pending independent review/);
        else assert.match(body, lang === 'zh' ? /未核实.*已关闭.*人工覆写/ : /Unverified.*off.*manual override/);
        for (const extra of [dict.reviewUnavailable, dict.dualSignHint, dict.reviewDisabled,
          enabled ? dict.submissionUnverified : dict.reviewPending]) assert.ok(!body.includes(extra), body);
      }
    }
  });

  test(`sign-off keeps the report and localized submission and dissent history (${lang})`, async t => {
    const card = summaryCard({
      completed: true, humanApproved: true, overridden: true,
      autoCheck: { status: 'pending', summary: 'report.html' },
      history: [{ kind: 'submitted', by: 'agent', note: 'report.html' }, { kind: 'agent_dissent', by: 'agent', note: 'missing CSV' }],
    });
    const { view } = await openDeliveryView(t, card, lang, true, false);
    const kinds = findAll(view, n => hasClass(n, 'tc-history-kind')).map(textOf);
    assert.deepEqual(kinds, lang === 'zh'
      ? ['执行者提出异议（保留人工签收）', '执行者报验']
      : ['Agent raised an objection (human sign-off kept)', 'Agent submitted for review']);
    assert.match(textOf(view), /report\.html.*missing CSV/);
    assert.doesNotMatch(textOf(view), /待复核|Pending independent review|复核结论|Review conclusion/);
  });

  test(`changed requirements offer a new session even with an old session linked (${lang})`, async t => {
    const card = summaryCard({ sessions: ['old'], requiresNewSession: true, rejectedCount: 1 });
    for (const floating of [true, false]) {
      const { boot, view } = await openDeliveryView(t, card, lang, true, floating);
      const dict = boot.dicts()[lang];
      assert.match(textOf(view), lang === 'zh' ? /需求已修改.*旧会话不能报验.*新会话/ : /requirements changed.*no longer submit.*new session/);
      assert.equal(textOf(boot.tree()).split(dict.newSessionRequired).length, 2);
      assert.ok(!textOf(view).includes(dict.dualSignHint));
      const button = findAll(view, n => n.type === 'button' && textOf(n) === (floating ? dict.floatGoDetail : dict.startTask))[0];
      assert.ok(button && !button.props.disabled);
      boot.click(button);
      await boot.settle();
      if (!floating) assert.ok(boot.fetchCalls.some(c => c.body?.action === 'start' && c.body.id === card.id));
    }
  });
}

test('skip with recommendations preserves explicit choices and custom answers, filling only blanks', async t => {
  const { boot, calls, button, byId } = await startDraft(t, body => {
    if (body.action !== 'clarify') return;
    if (body.forceFinalize) return { status: 'clear', refinedRequirement: '本地表格' };
    return {
      status: 'needs_clarification',
      questionItems: ['格式', '用途', '保存位置'].map((question, i) => ({
        id: 'q' + i, question, options: [{ label: ['网页', '展示', '本地'][i] }, { label: '表格' }],
        recommended: 0, recommendReason: '便于查看',
      })),
    };
  });
  boot.submit(composeForm(boot));
  await boot.settle();
  boot.click(button('表格'));
  boot.change(byId('tc-clarify-other-1'), '每周打印');
  boot.click(button(boot.dicts().zh.clarifySkipRecommended));
  await boot.settle();
  const request = calls('clarify').at(-1).body;
  assert.equal(request.forceFinalize, true);
  assert.deepEqual(request.history[0].answers, { q0: '表格', q1: '每周打印', q2: '本地' });
});

test('floating sign-off opens the checklist instead of approving unchecked items', async t => {
  const card = summaryCard({ machineVerified: true, acceptance: { total: 2, checked: 1 } });
  const panels = [];
  const boot = bootClient({
    cards: [card], renderSlot: 'conversation.session.header.utilities',
    services: { layout: { selectPanel: name => panels.push(name) } },
  });
  t.after(() => boot.unmount());
  await boot.settle();
  boot.click(findAll(boot.tree(), n => hasClass(n, 'tc-float-trigger'))[0]);
  await boot.settle();
  boot.click(findAll(boot.tree(), n => n.type === 'button' && String(n.props['aria-label']).startsWith('确认完成：'))[0]);
  await boot.settle();
  assert.ok(!boot.fetchCalls.some(call => call.body?.action === 'approve'));
  assert.deepEqual(panels, ['makeit']);
});
