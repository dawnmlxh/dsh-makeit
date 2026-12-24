import test from 'node:test';
import assert from 'node:assert/strict';
import { createResearchWeb, listWebSearchProviders } from '../lib/web-providers.js';

test('listWebSearchProviders reads host providers and normalizes descriptions', () => {
  const ctx = {
    get(name) {
      if (name !== 'web') return undefined;
      return {
        listProviders: () => ({
          search: [
            { id: 'ddg', title: 'DuckDuckGo', description: '免费搜索' },
            { id: 'anysearch', title: 'AnySearch', description: { zh: '中文描述', en: 'English' } },
            { id: 'ddg', title: '重复' },
            { id: '', title: '空 ID' },
            { id: 'deepseek-search-api' },
          ],
          fetch: [{ id: 'http' }],
        }),
      };
    },
  };
  assert.deepEqual(listWebSearchProviders(ctx), {
    providers: [
      { id: 'ddg', title: 'DuckDuckGo', description: '免费搜索' },
      { id: 'anysearch', title: 'AnySearch', description: '中文描述' },
      { id: 'deepseek-search-api', title: '', description: '' },
    ],
    error: '',
  });
  assert.match(listWebSearchProviders({}).error, /缺少 web 搜索服务/);
});

test('createResearchWeb follows host web setting when provider is empty', () => {
  const web = {
    listProviders: () => ({ search: [] }),
    async search() { return { sources: [] }; },
    async searchReady() { return true; },
  };
  const ctx = { get: name => (name === 'web' ? web : undefined) };
  assert.equal(createResearchWeb(ctx, ''), web);
  assert.equal(createResearchWeb(ctx, '   '), web);
  assert.equal(createResearchWeb({}, ''), undefined);
});

test('createResearchWeb routes to another plugin registered provider and caps results', async () => {
  const calls = [];
  const signals = [];
  const provider = {
    id: 'ddg',
    available: () => true,
    ready: async llmProvider => { calls.push(['ready', llmProvider]); return true; },
    search: async (request, signal) => {
      calls.push(['search', request.query, request.maxResults, request.llmProvider]);
      signals.push(signal);
      return {
        sources: [
          { url: 'https://a.example', title: 'A' },
          { url: 'https://b.example', title: 'B' },
          { url: 'https://c.example', title: 'C' },
        ],
      };
    },
  };
  const web = {
    searchProviders: new Map([['ddg', provider]]),
    config: { searchProvider: { get: () => undefined } },
    listProviders: () => ({ search: [{ id: 'ddg', title: 'DuckDuckGo' }] }),
  };
  const ctx = { get: name => (name === 'web' ? web : undefined) };
  const adapter = createResearchWeb(ctx, 'ddg');
  assert.notEqual(adapter, web);
  assert.equal(await adapter.searchReady('p1'), true);
  const controller = new AbortController();
  const result = await adapter.search({ query: 'q', maxResults: 2, llmProvider: 'p1' }, controller.signal);
  assert.deepEqual(result.sources.map(item => item.url), ['https://a.example', 'https://b.example']);
  assert.equal(result.truncated, true);
  assert.deepEqual(calls, [
    ['ready', 'p1'],
    ['search', 'q', 2, 'p1'],
  ]);
  assert.equal(signals[0], controller.signal);
});

test('createResearchWeb reports missing or unavailable providers explicitly', async () => {
  const web = {
    searchProviders: new Map([['off', {
      id: 'off',
      available: () => false,
      search: async () => ({ sources: [] }),
    }]]),
    config: { searchProvider: { get: () => 'other' } },
  };
  const ctx = { get: name => (name === 'web' ? web : undefined) };
  await assert.rejects(() => createResearchWeb(ctx, 'missing').searchReady('p1'), /未注册：missing/);
  await assert.rejects(() => createResearchWeb(ctx, 'off').searchReady('p1'), /当前不可用：off/);
  await assert.rejects(() => createResearchWeb(ctx, 'off').search({ query: 'q' }), /当前不可用：off/);
});

test('createResearchWeb falls back to host search when selected provider matches host config', async () => {
  const calls = [];
  const web = {
    config: { searchProvider: { get: () => 'configured' } },
    search: async request => { calls.push(request.query); return { sources: [] }; },
    searchReady: async () => true,
  };
  const ctx = { get: name => (name === 'web' ? web : undefined) };
  const adapter = createResearchWeb(ctx, 'configured');
  assert.equal(adapter, web);
  await adapter.search({ query: 'hello' });
  assert.deepEqual(calls, ['hello']);
});
