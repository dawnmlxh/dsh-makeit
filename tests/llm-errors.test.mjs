import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 动态读取生产 lib/llm.js 并把 dsh-llm 导入替换成本地 stub：
 * 这样测试跑的是当前生产逻辑，生产源码变化会立即反映到断言里。
 */
async function loadLlmModule() {
  const dir = mkdtempSync(join(tmpdir(), 'makeit-llm-test-'));
  const stub = join(dir, 'dsh-llm-stub.mjs').replaceAll(String.fromCharCode(92), '/');
  writeFileSync(stub, `
export class BlockAssembler {
  constructor() { this.chunks = []; this.finish = null; this.text = ''; this._usage = undefined; }
  push(c) {
    this.chunks.push(c);
    if (c.type === 'finish') this.finish = c.reason;
    if (c.type === 'text-delta') this.text += c.text;
    if (c.type === 'usage') this._usage = c.usage;
  }
  get usage() { return this._usage; }
  blocks() { return [{ type: 'text', text: this.text }]; }
}
export function createUserMessage(x) { return x; }
`);
  const source = readFileSync(fileURLToPath(new URL('../lib/llm.js', import.meta.url)), 'utf8');
  const code = source.replace("'@deepseek-ai/dsh-llm'", JSON.stringify('file:///' + stub));
  assert.notEqual(code, source, '测试必须替换掉真实的 dsh-llm 导入，避免依赖宿主运行时');
  const mod = join(dir, 'llm-under-test.mjs').replaceAll(String.fromCharCode(92), '/');
  writeFileSync(mod, code);
  return import('file:///' + mod);
}

async function loadRunner(streamImpl, options = {}) {
  const m = await loadLlmModule();
  const ctx = options.ctx || { get: () => ({ stream: streamImpl, resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }) }) };
  return m.createModelRunner(ctx, options.runnerOptions || { getRoute: () => ({ provider: 'p', model: 'm' }) });
}

test('llm runner distinguishes upstream abort, timeout, max-tokens and surfaces failure message', async () => {
  const r1 = await loadRunner(async function* () {
    yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'gateway EOF after 12s' } } };
  });
  await assert.rejects(() => r1.generate({ user: 'hi' }), /gateway EOF after 12s/);

  const r2 = await loadRunner(async function* () {
    yield { type: 'finish', reason: { kind: 'aborted' } };
  });
  await assert.rejects(() => r2.generate({ user: 'hi' }), /模型连接被上游中断/);

  const r3 = await loadRunner(async function* () {
    yield { type: 'finish', reason: { kind: 'max-tokens' } };
  });
  await assert.rejects(() => r3.generate({ user: 'hi', maxTokens: 500 }), /maxTokens=500/);

  const r4 = await loadRunner(async function* () {
    yield { type: 'text-delta', index: 0, text: '{"queries":["a"]}' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const ok = await r4.generate({ user: 'hi' });
  assert.match(ok.text, /queries/);
});

test('resolveDefaultRoute validates registered providers and resolves dsh- alias branches', async () => {
  const m = await loadLlmModule();
  const selection = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' };
  const makeCtx = (providers, selected = selection) => ({
    get(name) {
      if (name === 'agentDefaultModel') return selected ? { currentSelection: () => selected } : undefined;
      if (name === 'llm') return { listProviders: () => providers };
      return undefined;
    },
  });

  assert.deepEqual(
    m.resolveDefaultRoute(makeCtx([{ id: 'dsh-opencode-go', name: 'DSH OpenCode Go' }])),
    { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' },
  );
  // 宿主 provider 以去掉 dsh- 前缀的 id 注册时，按别名解析到实际注册 id。
  assert.deepEqual(
    m.resolveDefaultRoute(makeCtx([{ id: 'opencode-go', name: 'dsh-opencode-go' }])),
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  );
  // 反向别名：默认用短 id，adapter 注册在 dsh- 前缀 id。
  assert.deepEqual(
    m.resolveDefaultRoute(makeCtx([{ id: 'dsh-opencode-go', name: 'DSH OpenCode Go' }], {
      provider: 'opencode-go', model: 'deepseek-v4.1-flash',
    })),
    { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' },
  );
  assert.equal(m.resolveDefaultRoute(makeCtx([{ id: 'other', name: 'Other' }])), null);
  assert.equal(m.resolveDefaultRoute(makeCtx([])), null);
  assert.equal(m.resolveDefaultRoute(makeCtx([{ id: 'dsh-opencode-go' }], null)), null);
  // 宿主没有提供 provider 列表时保守信任默认选择。
  const noListCtx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => selection };
      if (name === 'llm') return {};
      return undefined;
    },
  };
  assert.deepEqual(m.resolveDefaultRoute(noListCtx), { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' });
});

test('llm runner falls back to an available catalog model when the default provider is unregistered', async () => {
  const m = await loadLlmModule();
  const calls = [];
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }) };
      }
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'fallback', name: 'Fallback' }],
          listModels: async provider => (provider === 'fallback' ? [{ id: 'model-a', name: 'Model A' }] : []),
          resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
          stream(options) {
            calls.push(options);
            return (async function* () {
              yield { type: 'text-delta', index: 0, text: '{"ok":true}' };
              yield { type: 'finish', reason: { kind: 'stop' } };
            })();
          },
        };
      }
      return undefined;
    },
  };
  const runner = m.createModelRunner(ctx, { getRoute: () => null });
  assert.equal(runner.available(), true);
  const result = await runner.generate({ user: 'hi' });
  assert.equal(result.text, '{"ok":true}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, 'fallback');
  assert.equal(calls[0].model, 'model-a');
});

test('llm runner maps missing default adapter failures to actionable Chinese guidance', async () => {
  const m = await loadLlmModule();
  const makeCtx = stream => ({
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }) };
      }
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'dsh-opencode-go', name: 'DSH OpenCode Go' }],
          listModels: async () => [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek Flash' }],
          resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
          stream,
        };
      }
      return undefined;
    },
  });
  const routed = ctx => m.createModelRunner(ctx, {
    purpose: 'clarify',
    getRoute: () => m.resolveDefaultRoute(ctx),
  });
  const finishFailure = routed(makeCtx(() => (async function* () {
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: 'no adapter registered for provider "dsh-opencode-go"' } },
    };
  })()));
  await assert.rejects(
    () => finishFailure.generate({ user: 'hi' }),
    error => {
      assert.match(error.message, /当前默认模型不可用，请到设置里选择需求澄清模型/);
      assert.match(error.message, /dsh-opencode-go/);
      assert.doesNotMatch(error.message, /no adapter registered for provider/i);
      return true;
    },
  );
  const thrownFailure = routed(makeCtx(() => {
    throw Object.assign(new Error('no adapter registered for provider "dsh-opencode-go"'), { code: 'NO_ADAPTER' });
  }));
  await assert.rejects(
    () => thrownFailure.generate({ user: 'hi' }),
    /当前默认模型不可用，请到设置里选择需求澄清模型/,
  );
  const noDefault = routed({
    get(name) {
      if (name === 'llm') return { stream: () => (async function* () {})(), listProviders: () => [] };
      return undefined;
    },
  });
  await assert.rejects(
    () => noDefault.generate({ user: 'hi' }),
    /当前默认模型不可用，请到设置里选择需求澄清模型/,
  );
});

test('resolveSessionModelRoute reads live agent, session projections, controller resume and session events', async () => {
  const m = await loadLlmModule();
  const llm = {
    listProviders: () => [
      { id: 'session-provider', name: 'Session Provider' },
      { id: 'projection-provider', name: 'Projection Provider' },
      { id: 'controller-provider', name: 'Controller Provider' },
      { id: 'event-provider', name: 'Event Provider' },
    ],
  };
  const makeCtx = services => ({ get: name => services[name] });

  const fromAgent = await m.resolveSessionModelRoute(makeCtx({
    llm,
    agents: { get: id => (id === 's-agent' ? { model: { current: () => ({ provider: 'session-provider', model: 'session-model' }) } } : undefined) },
  }), 's-agent');
  assert.deepEqual(fromAgent, { provider: 'session-provider', model: 'session-model' });

  const fromProjection = await m.resolveSessionModelRoute(makeCtx({
    llm,
    sessions: { get: id => (id === 's-projection' ? { id: 's-projection' } : undefined) },
    sessionProjections: {
      getProjections: (session, keys) => {
        assert.deepEqual(keys, ['modelSelection']);
        return {
          values: {
            modelSelection: {
              lastUsed: { provider: 'old-provider', model: 'old-model' },
              next: { provider: 'projection-provider', model: 'projection-model' },
            },
          },
        };
      },
    },
  }), 's-projection');
  assert.deepEqual(fromProjection, { provider: 'projection-provider', model: 'projection-model' });

  const fromController = await m.resolveSessionModelRoute(makeCtx({
    llm,
    sessionController: {
      resolveAgent: async () => ({ agent: { model: { current: () => ({ provider: 'controller-provider', model: 'controller-model' }) } } }),
    },
  }), 's-controller');
  assert.deepEqual(fromController, { provider: 'controller-provider', model: 'controller-model' });

  const fromEvents = await m.resolveSessionModelRoute(makeCtx({
    llm,
    sessionQuery: {
      readSession: async () => ({
        events: [
          { type: 'request/header', data: { header: { config: { provider: 'event-provider', model: 'first-model' } } } },
          { type: 'model/selection', data: { provider: 'event-provider', model: 'second-model' } },
        ],
      }),
    },
  }), 's-events');
  assert.deepEqual(fromEvents, { provider: 'event-provider', model: 'second-model' });

  const unavailableProvider = await m.resolveSessionModelRoute(makeCtx({
    llm,
    agents: { get: () => ({ model: { current: () => ({ provider: 'missing-provider', model: 'missing-model' }) } }) },
  }), 's-missing');
  assert.equal(unavailableProvider, null);
  assert.equal(await m.resolveSessionModelRoute(makeCtx({ llm }), ''), null);
});

test('llm runner tries current session model, then host default, then catalog fallback', async () => {
  const m = await loadLlmModule();
  const calls = [];
  const makeCtx = (stream, { sessionSelection, defaultSelection } = {}) => ({
    get(name) {
      if (name === 'agentDefaultModel') {
        return defaultSelection ? { currentSelection: () => defaultSelection } : undefined;
      }
      if (name === 'agents') {
        return {
          get: id => (id === 'sess-current' && sessionSelection
            ? { model: { current: () => sessionSelection } }
            : undefined),
        };
      }
      if (name === 'llm') {
        return {
          listProviders: () => [
            { id: 'session-provider', name: 'Session Provider' },
            { id: 'default-provider', name: 'Default Provider' },
            { id: 'fallback-provider', name: 'Fallback Provider' },
          ],
          listModels: async provider => ([
            provider === 'session-provider' ? { id: 'session-model' } : null,
            provider === 'default-provider' ? { id: 'default-model' } : null,
            provider === 'fallback-provider' ? { id: 'fallback-model' } : null,
          ].filter(Boolean)),
          resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
          stream(options) {
            calls.push(`${options.provider}/${options.model}`);
            return stream(options);
          },
        };
      }
      return undefined;
    },
  });
  const okStream = label => () => (async function* () {
    yield { type: 'text-delta', index: 0, text: label };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();

  const configuredFirst = m.createModelRunner(makeCtx(okStream('configured-ok'), {
    sessionSelection: { provider: 'session-provider', model: 'session-model' },
    defaultSelection: { provider: 'default-provider', model: 'default-model' },
  }), { getRoute: () => ({ provider: 'default-provider', model: 'default-model' }) });
  assert.equal((await configuredFirst.generate({ user: 'hi', sessionId: 'sess-current' })).text, 'configured-ok');
  assert.deepEqual(calls, ['default-provider/default-model']);
  calls.length = 0;

  const sessionFirst = m.createModelRunner(makeCtx(okStream('session-ok'), {
    sessionSelection: { provider: 'session-provider', model: 'session-model' },
    defaultSelection: { provider: 'default-provider', model: 'default-model' },
  }), { getRoute: () => null });
  assert.equal((await sessionFirst.generate({ user: 'hi', sessionId: 'sess-current' })).text, 'session-ok');
  assert.deepEqual(calls, ['session-provider/session-model']);
  calls.length = 0;

  const defaultFallback = m.createModelRunner(makeCtx(options => (async function* () {
    if (options.provider === 'session-provider') {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '403 account unavailable' } } };
      return;
    }
    yield { type: 'text-delta', index: 0, text: 'default-ok' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })(), {
    sessionSelection: { provider: 'session-provider', model: 'session-model' },
    defaultSelection: { provider: 'default-provider', model: 'default-model' },
  }), { getRoute: () => null });
  assert.equal((await defaultFallback.generate({ user: 'hi', sessionId: 'sess-current' })).text, 'default-ok');
  assert.deepEqual(calls, ['session-provider/session-model', 'default-provider/default-model']);
  calls.length = 0;

  const catalogFallback = m.createModelRunner(makeCtx(options => (async function* () {
    if (options.provider !== 'fallback-provider') {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '403 account unavailable' } } };
      return;
    }
    yield { type: 'text-delta', index: 0, text: 'catalog-ok' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })(), {
    sessionSelection: { provider: 'session-provider', model: 'session-model' },
    defaultSelection: { provider: 'default-provider', model: 'default-model' },
  }), { getRoute: () => null });
  assert.equal((await catalogFallback.generate({ user: 'hi', sessionId: 'sess-current' })).text, 'catalog-ok');
  assert.deepEqual(calls, [
    'session-provider/session-model',
    'default-provider/default-model',
    'fallback-provider/fallback-model',
  ]);
  calls.length = 0;

  const allFail = m.createModelRunner(makeCtx(() => (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: '403 account unavailable' } } };
  })(), {
    sessionSelection: { provider: 'session-provider', model: 'session-model' },
    defaultSelection: { provider: 'default-provider', model: 'default-model' },
  }), { getRoute: () => null });
  await assert.rejects(
    () => allFail.generate({ user: 'hi', sessionId: 'sess-current' }),
    error => {
      assert.match(error.message, /当前会话模型和默认模型均不可用，请到设置里选择需求澄清模型/);
      assert.doesNotMatch(error.message, /403|account unavailable/i);
      return true;
    },
  );
});

test('llm runner reports real usage through onUsage and returns it on success', async () => {
  const seen = [];
  const usage = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, totalTokens: 12 };
  const r1 = await loadRunner(async function* () {
    yield { type: 'text-delta', index: 0, text: 'ok' };
    yield { type: 'usage', usage };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const ok = await r1.generate({ user: 'hi', onUsage: entry => seen.push(entry) });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], usage);
  assert.deepEqual(ok.usage, usage);
  assert.equal(ok.text, 'ok');

  // 失败路径（max-tokens）在抛出前也必须把已收到的 usage 交给流程累加器。
  const seenFail = [];
  const r2 = await loadRunner(async function* () {
    yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 1 } };
    yield { type: 'finish', reason: { kind: 'max-tokens' } };
  });
  await assert.rejects(() => r2.generate({ user: 'hi', onUsage: entry => seenFail.push(entry) }), /maxTokens/);
  assert.deepEqual(seenFail, [{ inputTokens: 4, outputTokens: 1 }]);

  // 模型未返回 usage 时明确上报 null，让流程能区分“没调用”和“未返回 usage”。
  const seenNone = [];
  const r3 = await loadRunner(async function* () {
    yield { type: 'text-delta', index: 0, text: 'ok' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  await r3.generate({ user: 'hi', onUsage: entry => seenNone.push(entry) });
  assert.deepEqual(seenNone, [null]);

  // usage 收集是旁路：回调抛错不能影响正文返回。
  const ok2 = await r1.generate({ user: 'hi', onUsage: () => { throw new Error('collector boom'); } });
  assert.equal(ok2.text, 'ok');
});
