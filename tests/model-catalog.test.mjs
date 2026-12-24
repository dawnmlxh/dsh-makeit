import test from 'node:test';
import assert from 'node:assert/strict';
import {
  listModelCatalog,
  checkModelSelection,
  selectedModelRoute,
  createModelCatalogCache,
  MODEL_CATALOG_TTL_MS,
  MODEL_CATALOG_FAILURE_TTL_MS,
} from '../lib/model-catalog.js';

test('selectedModelRoute prefers a complete configured model pair and falls back to the DSH default', () => {
  const fallback = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' };
  assert.deepEqual(selectedModelRoute({ modelProvider: 'deepseek', modelName: 'deepseek-chat' }, fallback), {
    provider: 'deepseek',
    model: 'deepseek-chat',
  });
  assert.deepEqual(selectedModelRoute({ modelProvider: '', modelName: '' }, fallback), fallback);
  assert.deepEqual(selectedModelRoute({ modelProvider: 'deepseek', modelName: '' }, fallback), fallback);
  assert.equal(selectedModelRoute({ modelProvider: '', modelName: '' }, null), null);
});

test('selectedModelRoute resolves clarification and completion judgment models independently', () => {
  const fallback = { provider: 'dsh-default', model: 'default-model' };
  const settings = {
    modelProvider: 'clarify-provider',
    modelName: 'clarify-model',
    judgeModelProvider: 'judge-provider',
    judgeModelName: 'judge-model',
  };
  assert.deepEqual(selectedModelRoute(settings, fallback, 'clarify'), { provider: 'clarify-provider', model: 'clarify-model' });
  assert.deepEqual(selectedModelRoute(settings, fallback, 'judge'), { provider: 'judge-provider', model: 'judge-model' });
  assert.deepEqual(selectedModelRoute({ ...settings, judgeModelProvider: '', judgeModelName: '' }, fallback, 'judge'), fallback);
  assert.deepEqual(selectedModelRoute({ ...settings, modelProvider: '', modelName: '' }, fallback, 'clarify'), fallback);
  assert.deepEqual(selectedModelRoute({ modelProvider: 'clarify-provider', modelName: 'clarify-model' }, fallback, 'judge'), fallback);
});

test('listModelCatalog normalizes providers and models, preserving order and isolating failures', async () => {
  const llm = {
    listProviders: () => [
      { id: 'alpha', name: 'Alpha AI' },
      { id: 'beta', name: 'Beta' },
      { id: 'alpha', name: 'Duplicate route should be ignored' },
      { id: 'gamma' },
    ],
    listModels: async provider => {
      if (provider === 'alpha') {
        return [
          { id: 'm1', name: 'Model One', description: '  fast  ' },
          { id: 'm1', name: 'duplicate should be ignored' },
          { id: '', name: 'invalid' },
          { id: 'm2', name: '  ' },
        ];
      }
      if (provider === 'beta') throw new Error('catalog down');
      return [];
    },
  };
  const catalog = await listModelCatalog(llm);
  assert.deepEqual(catalog.providers.map(item => item.id), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(catalog.providers[0], {
    id: 'alpha',
    name: 'Alpha AI',
    models: [
      { id: 'm1', name: 'Model One', description: 'fast' },
      { id: 'm2', name: 'm2' },
    ],
  });
  assert.equal(catalog.providers[1].models.length, 0);
  assert.match(catalog.providers[1].error, /catalog down/);
  assert.deepEqual(catalog.providers[2], { id: 'gamma', name: 'gamma', models: [] });
  assert.deepEqual(catalog.errors, [{ provider: 'beta', message: 'catalog down' }]);
  assert.equal(catalog.defaultRoute, null);
});

test('listModelCatalog reports missing services and per-provider timeouts without throwing', async () => {
  const missing = await listModelCatalog(null);
  assert.deepEqual(missing.providers, []);
  assert.ok(missing.errors.length > 0);
  assert.match(missing.errors[0].message, /LLM 服务不可用/);

  const hanging = {
    listProviders: () => [{ id: 'slow', name: 'Slow' }],
    listModels: () => new Promise(() => {}),
  };
  const started = Date.now();
  const timed = await listModelCatalog(hanging, { timeoutMs: 30 });
  assert.ok(Date.now() - started < 2000);
  assert.equal(timed.providers[0].id, 'slow');
  assert.equal(timed.providers[0].models.length, 0);
  assert.match(timed.providers[0].error, /超时/);
  assert.equal(timed.errors.length, 1);
});

test('checkModelSelection validates the pair and requires catalog membership', async () => {
  const calls = [];
  const llm = {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'other', name: 'Other' }],
    listModels: async provider => {
      calls.push(provider);
      if (provider === 'deepseek') return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }];
      throw new Error('offline');
    },
  };
  assert.deepEqual(await checkModelSelection(llm, '', ''), { ok: true });
  assert.equal((await checkModelSelection(llm, 'deepseek', '')).ok, false);
  assert.match((await checkModelSelection(llm, 'deepseek', '')).error, /同时填写或同时留空/);
  assert.equal((await checkModelSelection(llm, 'deepseek', 'deepseek-chat')).ok, true);
  assert.deepEqual(calls, ['deepseek']);

  const unknownProvider = await checkModelSelection(llm, 'nope', 'deepseek-chat');
  assert.equal(unknownProvider.ok, false);
  assert.match(unknownProvider.error, /模型提供方不可用/);

  const unknownModel = await checkModelSelection(llm, 'deepseek', 'missing-model');
  assert.equal(unknownModel.ok, false);
  assert.match(unknownModel.error, /不在提供方 deepseek 的可用目录中/);

  const catalogFailure = await checkModelSelection(llm, 'other', 'm1');
  assert.equal(catalogFailure.ok, false);
  assert.match(catalogFailure.error, /无法验证模型选择.*offline/);

  const missingService = await checkModelSelection(null, 'deepseek', 'deepseek-chat');
  assert.equal(missingService.ok, false);
  assert.match(missingService.error, /缺少模型目录服务/);
});

test('model catalog cache honors success TTL, invalidate and explicit refresh', async () => {
  assert.equal(MODEL_CATALOG_TTL_MS, 60000);
  assert.equal(MODEL_CATALOG_FAILURE_TTL_MS, 5000);
  let clock = 0;
  let loads = 0;
  const value = {
    providers: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }],
    errors: [],
    defaultRoute: null,
  };
  const cache = createModelCatalogCache(async () => {
    loads += 1;
    return value;
  }, { now: () => clock, ttlMs: 100, failureTtlMs: 20 });
  assert.equal(await cache.get(), value);
  assert.equal(await cache.get(), value);
  assert.equal(loads, 1);
  assert.equal(cache.peek(), value);
  clock = 99;
  assert.equal(await cache.get(), value);
  assert.equal(loads, 1);
  clock = 100;
  assert.equal(await cache.get(), value);
  assert.equal(loads, 2);
  cache.invalidate();
  assert.equal(cache.peek(), null);
  assert.equal(await cache.get(), value);
  assert.equal(loads, 3);
  assert.equal(await cache.get({ refresh: true }), value);
  assert.equal(loads, 4);
  assert.equal(await cache.get(), value);
  assert.equal(loads, 4);
});

test('model catalog cache caches failures and partial-error results for the short TTL', async () => {
  let clock = 0;
  let loads = 0;
  let fail = true;
  const value = { providers: [{ id: 'p', name: 'P', models: [] }], errors: [], defaultRoute: null };
  const throwing = createModelCatalogCache(async () => {
    loads += 1;
    if (fail) throw new Error('catalog down');
    return value;
  }, { now: () => clock, ttlMs: 60000, failureTtlMs: 50 });
  await assert.rejects(() => throwing.get(), /catalog down/);
  await assert.rejects(() => throwing.get(), /catalog down/);
  assert.equal(loads, 1);
  clock = 49;
  await assert.rejects(() => throwing.get(), /catalog down/);
  assert.equal(loads, 1);
  clock = 50;
  fail = false;
  assert.equal(await throwing.get(), value);
  assert.equal(loads, 2);

  let resultLoads = 0;
  let resultClock = 0;
  const failedResult = { providers: [], errors: [{ provider: 'llm', message: 'down' }], defaultRoute: null };
  const failingResult = createModelCatalogCache(async () => {
    resultLoads += 1;
    return failedResult;
  }, { now: () => resultClock, ttlMs: 60000, failureTtlMs: 20 });
  assert.equal(await failingResult.get(), failedResult);
  resultClock = 19;
  await failingResult.get();
  assert.equal(resultLoads, 1);
  resultClock = 20;
  await failingResult.get();
  assert.equal(resultLoads, 2);
});

test('model catalog cache shares in-flight loads and drops stale in-flight results after invalidate', async () => {
  let loads = 0;
  let resolveLoad;
  const cache = createModelCatalogCache(() => {
    loads += 1;
    return new Promise(resolve => { resolveLoad = resolve; });
  }, { now: () => 0 });
  const first = cache.get();
  const second = cache.get();
  assert.equal(first, second);
  assert.equal(loads, 1);
  const value = { providers: [{ id: 'p', name: 'P', models: [] }], errors: [], defaultRoute: null };
  resolveLoad(value);
  assert.equal(await first, value);
  assert.equal(await second, value);
  assert.equal(cache.peek(), value);

  const resolvers = [];
  const stale = createModelCatalogCache(() => new Promise(resolve => { resolvers.push(resolve); }), { now: () => 0 });
  const oldRequest = stale.get();
  stale.invalidate();
  const newRequest = stale.get();
  assert.equal(resolvers.length, 2);
  resolvers[0]({ providers: [], errors: [{ provider: 'old', message: 'stale' }], defaultRoute: null });
  await oldRequest;
  assert.equal(stale.peek(), null);
  const fresh = { providers: [{ id: 'new', name: 'New', models: [] }], errors: [], defaultRoute: null };
  resolvers[1](fresh);
  assert.equal(await newRequest, fresh);
  assert.equal(stale.peek().providers[0].id, 'new');
});
