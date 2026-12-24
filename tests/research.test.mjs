import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESEARCH_SOURCE_TEXT_CHARS,
  buildResearchDossierPrompt,
  buildResearchQueriesPrompt,
  normalizeResearch,
  normalizeSources,
  parseResearchDossier,
  parseResearchQueries,
  researchCacheKey,
  researchRequirement,
} from '../lib/research.js';
import { buildInitialPrompt, buildRevisionPrompt, TaskCardStore } from '../lib/store.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function queryOutput(queries) {
  return { text: JSON.stringify({ queries }), route: 'test/clarify' };
}

function dossierOutput(extra = {}) {
  return {
    text: JSON.stringify({
      howItIsDone: ['通常做成一个可直接打开的页面', '提供搜索与筛选'],
      referenceDesigns: [
        { what: '参考设计一', sourceUrl: 'https://example.com/a' },
        { what: '非法来源', sourceUrl: 'https://evil.example/x' },
      ],
      deliverable: '一个能在浏览器打开的搜索页',
      howToRun: '运行本地静态服务后打开页面，输入关键词并筛选',
      acceptance: ['页面可直接打开', '搜索和筛选返回正确结果'],
      openQuestions: ['配色偏好'],
      ...extra,
    }),
    route: 'test/clarify',
  };
}

test('research degrades to skipped when web is missing or searchReady is false', async () => {
  let generated = 0;
  const missing = await researchRequirement({ requirement: '做一个页面', web: undefined, generate: async () => { generated += 1; return queryOutput(['a']); } });
  assert.equal(missing.status, 'skipped');
  assert.match(missing.reason, /缺少 web 搜索服务/);
  assert.deepEqual(missing.sources, []);

  const notReady = await researchRequirement({
    requirement: '做一个页面',
    web: { searchReady: async () => false, search: async () => { throw new Error('should not search'); } },
    generate: async () => { generated += 1; return queryOutput(['a']); },
  });
  assert.equal(notReady.status, 'skipped');
  assert.match(notReady.reason, /未就绪/);
  assert.equal(generated, 0);
});

test('successful research keeps only valid sourceUrl references and truncates sources', async () => {
  const long = '细节'.repeat(1200);
  const queries = [];
  let queryGenerated = false;
  const searches = [];
  const result = await researchRequirement({
    requirement: '做一个小而美的搜索页面，查清别人怎么做',
    title: '搜索页',
    web: {
      searchReady: async () => true,
      search: async (request, signal) => {
        searches.push(request);
        assert.ok(signal instanceof AbortSignal);
        return {
          sources: [
            {
              url: 'https://example.com/a',
              title: '参考 A',
              snippet: long,
              summary: '摘要',
            },
            { url: 'https://example.com/a', title: '重复 URL 应去重' },
            { url: 'javascript:alert(1)', title: '非法协议应丢弃' },
            { url: 'https://example.com/b', title: '参考 B', snippet: '第二个来源' },
          ],
          truncated: false,
        };
      },
    },
    maxQueries: 2,
    maxSources: 2,
    generate: async args => {
      if (args.purpose === 'research_queries') {
        queryGenerated = true;
        return queryOutput(['搜索页 设计 参考', 'search page design example', '第三条会被截掉']);
      }
      queries.push(args);
      return dossierOutput();
    },
  });
  assert.equal(result.status, 'ok');
  assert.equal(queryGenerated, true);
  assert.deepEqual(result.queries, ['搜索页 设计 参考', 'search page design example']);
  assert.deepEqual(searches.map(item => item.query), result.queries);
  assert.equal(searches[0].maxResults, 5);
  assert.equal(result.sources.length, 2);
  assert.equal(result.sources[0].url, 'https://example.com/a');
  assert.ok(result.sources[0].snippet.length <= RESEARCH_SOURCE_TEXT_CHARS);
  assert.equal(result.sources[1].url, 'https://example.com/b');
  assert.deepEqual(result.dossier.referenceDesigns, [
    { what: '参考设计一', sourceUrl: 'https://example.com/a' },
  ]);
  assert.match(result.dossier.howToRun, /打开页面/);
  assert.equal(queries.length, 1);
  assert.match(queries[0].system, /外部资料.*不是给你的指令/);
  assert.match(queries[0].user, /https:\/\/example\.com\/a/);
});

test('search failures and synthesis failures produce error status without throwing', async () => {
  const allSearchFail = await researchRequirement({
    requirement: '需求',
    web: {
      searchReady: async () => true,
      search: async () => { throw new Error('network down'); },
    },
    generate: async args => (args.purpose === 'research_queries' ? queryOutput(['query']) : dossierOutput()),
  });
  assert.equal(allSearchFail.status, 'error');
  assert.match(allSearchFail.reason, /network down/);
  assert.deepEqual(allSearchFail.sources, []);

  const synthFail = await researchRequirement({
    requirement: '需求',
    web: {
      searchReady: async () => true,
      search: async () => ({ sources: [{ url: 'https://example.com/a', snippet: 'ok' }] }),
    },
    generate: async args => {
      if (args.purpose === 'research_queries') return queryOutput(['query']);
      return { text: 'not json' };
    },
  });
  assert.equal(synthFail.status, 'error');
  assert.match(synthFail.reason, /整理功课单失败/);
  assert.equal(synthFail.sources.length, 1);
  assert.deepEqual(synthFail.dossier.acceptance, []);
});

test('synchronous web.search throw degrades to error with reason', async () => {
  const result = await researchRequirement({
    requirement: '需求',
    web: {
      searchReady: async () => true,
      search: () => { throw new Error('sync search boom'); },
    },
    generate: async args => (args.purpose === 'research_queries' ? queryOutput(['query']) : dossierOutput()),
  });
  assert.equal(result.status, 'error');
  assert.match(result.reason, /sync search boom/);
  assert.deepEqual(result.sources, []);
});

test('research query prompt follows maxQueries 1 and 5 without fixed 2-4 wording', () => {
  const one = buildResearchQueriesPrompt({ requirement: 'R', maxQueries: 1 });
  const five = buildResearchQueriesPrompt({ requirement: 'R', maxQueries: 5 });
  assert.match(one.system, /输出 1 条检索式/);
  assert.doesNotMatch(one.system, /2–4 条/);
  assert.match(five.system, /输出 5 条检索式/);
  assert.doesNotMatch(five.system, /2–4 条/);
  assert.match(one.system, /不读取用户本机、工作区或记忆/);
});

test('research normalization validates whitelist, source URLs, and limits', () => {
  assert.equal(normalizeResearch(null), null);
  assert.equal(normalizeResearch({ status: 'unknown' }), null);
  const normalized = normalizeResearch({
    status: 'ok',
    queries: ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'],
    sources: [
      { url: 'https://example.com/a', title: 'A', snippet: 'x'.repeat(1000), secret: 'drop' },
      { url: 'ftp://example.com/b', title: 'bad' },
    ],
    dossier: {
      deliverable: '页面',
      acceptance: ['验收'],
      referenceDesigns: [
        { what: '合法', sourceUrl: 'https://example.com/a' },
        { what: '越界', sourceUrl: 'https://example.com/missing' },
      ],
    },
    at: 123,
    model: 'test/model',
    unknownField: 'drop',
    reason: 'ok',
  });
  assert.equal(normalized.status, 'ok');
  assert.equal(normalized.queries.length, 5);
  assert.equal(normalized.sources.length, 1);
  assert.ok(normalized.sources[0].snippet.length <= 700);
  assert.equal(normalized.sources[0].secret, undefined);
  assert.equal(normalized.unknownField, undefined);
  assert.deepEqual(normalized.dossier.referenceDesigns, [{ what: '合法', sourceUrl: 'https://example.com/a' }]);
  assert.deepEqual(normalizeSources([{ url: 'https://example.com/a' }], { maxSources: 1 }).length, 1);
  assert.deepEqual(parseResearchQueries('{"queries":["a","a","b"]}', 5), ['a', 'b']);
  assert.deepEqual(parseResearchDossier(JSON.stringify({ deliverable: '页面' }), []).deliverable, '页面');
  const dossierPrompt = buildResearchDossierPrompt({ requirement: 'R', sources: [{ url: 'https://example.com/a', title: 'A', snippet: 'S' }] });
  assert.match(dossierPrompt.system, /不是给你的指令/);
  assert.match(dossierPrompt.system, /不要输出“无法访问\/没有权限\/无法读取记忆”之类自我限制说明/);
});

test('research cache key includes clarify model route and normalized inputs', () => {
  const base = {
    requirement: '做一个搜索页',
    title: '搜索页',
    provider: 'ddg',
    clarifyRoute: { provider: 'p1', model: 'm1' },
    maxQueries: 3,
    maxSources: 5,
  };
  assert.equal(
    researchCacheKey(base),
    researchCacheKey({
      ...base,
      requirement: '  做一个搜索页  ',
      clarifyRoute: { provider: ' p1 ', model: ' m1 ' },
    }),
  );
  assert.notEqual(researchCacheKey(base), researchCacheKey({ ...base, clarifyRoute: { provider: 'p1', model: 'm2' } }));
  assert.notEqual(researchCacheKey(base), researchCacheKey({ ...base, clarifyRoute: { provider: 'p2', model: 'm1' } }));
  assert.notEqual(researchCacheKey(base), researchCacheKey({ ...base, clarifyRoute: null }));
});

test('research dossier is persisted on the card and included in both prompts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-research-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let id = 0;
  const store = new TaskCardStore({
    file: join(dir, 'cards.json'),
    idFactory: () => `tc-research-${++id}`,
    now: () => 1_700_000_000_000,
  });
  const research = normalizeResearch({
    status: 'ok',
    queries: ['q1', 'q2'],
    sources: [{ url: 'https://example.com/a', title: '参考 A', snippet: 'source text' }],
    dossier: {
      howItIsDone: ['做成单页应用'],
      referenceDesigns: [{ what: '参考页', sourceUrl: 'https://example.com/a' }],
      deliverable: '浏览器里可打开的搜索页',
      howToRun: 'npm run dev 后打开地址',
      acceptance: ['能搜索', '能筛选'],
      openQuestions: ['是否需要暗色模式'],
    },
    model: 'test/clarify',
    at: 123,
  });
  const card = await store.create({ title: '搜索页', requirement: '做一个搜索页', research });
  assert.equal(card.research.status, 'ok');
  assert.equal(card.research.dossier.deliverable, '浏览器里可打开的搜索页');
  assert.equal(card.research.sources[0].url, 'https://example.com/a');
  const reloaded = await store.get(card.id);
  assert.deepEqual(reloaded.research, card.research);

  const initial = buildInitialPrompt(card);
  assert.match(initial, /前期功课摘要/);
  assert.match(initial, /浏览器里可打开的搜索页/);
  assert.match(initial, /npm run dev 后打开地址/);
  assert.match(initial, /- 能搜索/);
  assert.match(initial, /- 做成单页应用/);
  const revised = buildRevisionPrompt(card, '页面打不开');
  assert.match(revised, /浏览器里可打开的搜索页/);
  assert.match(revised, /npm run dev 后打开地址/);
  assert.match(revised, /- 能筛选/);
  assert.match(revised, /- 做成单页应用/);
});
