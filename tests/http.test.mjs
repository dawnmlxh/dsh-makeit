import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { TaskCardStore } from '../lib/store.js';
import { TaskCardOperations } from '../lib/operations.js';
import { listCard } from '../lib/operations.js';
import { createTaskCardsHandler } from '../lib/http.js';

async function setup(t, startSession) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let tick = 0;
  let id = 0;
  const store = new TaskCardStore({
    file: join(dir, 'cards.json'),
    now: () => 1_700_000_000_000 + (++tick) * 1000,
    idFactory: () => `tc-http-${++id}`,
  });
  const ops = new TaskCardOperations({ store, startSession });
  const handler = createTaskCardsHandler(ops);
  return { ops, store, handler };
}

async function passReview(store, { card }) {
  assert.equal(card.autoCheck.status, 'pending');
  assert.equal(card.machineVerified, false);
  const check = { sessionId: card.autoCheck.sessionId, seq: 1, evaluationId: 'review-1' };
  await store.applyAutoCheck(card.id, { ...check, status: 'evaluating', expectedRevision: card.revision });
  const reviewed = await store.applyAutoCheck(card.id, {
    ...check, status: 'complete', reason: '判定依据', summary: '自动摘要', model: 'judge/model-a',
    acceptance: card.acceptanceItems.map(item => ({ id: item.id, verdict: 'met', evidence: `复核通过：${item.text}` })),
  });
  assert.equal(reviewed.machineVerified, true);
  assert.equal(reviewed.completed, false);
}

function request(handler, { method = 'GET', body, headers = {}, url } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
  const req = Readable.from(chunks);
  req.method = method;
  req.url = url || '/makeit/api';
  req.headers = {
    host: '127.0.0.1:51711',
    ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    ...headers,
  };
  return new Promise((resolve, reject) => {
    let status = 0;
    let payload = '';
    const res = {
      writeHead(code) {
        status = code;
      },
      setHeader() {},
      end(chunk) {
        if (chunk !== undefined) payload += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        let json = null;
        try {
          json = payload ? JSON.parse(payload) : null;
        } catch {
          json = null;
        }
        resolve({ status, json, text: payload });
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

test('GET returns persisted cards and rejects cross-origin reads', async t => {
  const { ops, handler } = await setup(t, async () => ({ sessionId: 'sess-x' }));
  const empty = await request(handler);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { ok: true, cards: [] });

  await ops.create({ title: '任务一', requirement: '需求一' });
  const listed = await request(handler);
  assert.equal(listed.json.cards.length, 1);
  assert.equal(listed.json.cards[0].title, '任务一');

  const evil = await request(handler, { headers: { origin: 'http://evil.example' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.json.ok, false);
});

test('list projection hides heavy fields and detail returns full cards including trash', async t => {
  const { ops, store } = await setup(t, async () => ({ sessionId: 'unused' }));
  const handler = createTaskCardsHandler(ops, {
    perceptor: { decorateCards: cards => cards.map(card => ({ ...card, observation: { phase: 'running' } })) },
  });
  const created = await store.create({
    title: '投影卡片',
    requirement: '完整需求',
    sessionId: 'sess-projection',
    research: {
      status: 'ok', at: 123, queries: ['q'],
      sources: [{ url: 'https://example.com/a', title: 'A', snippet: 'snippet' }],
      dossier: { deliverable: '成品', acceptance: ['验收'], referenceDesigns: [] },
    },
  });
  await store.attachSession(created.id, { sessionId: 'sess-projection', prompt: '最近提示词' });
  await store.setReworkBrief(created.id, {
    scope: '返工范围',
    issues: [{ severity: 'blocker', title: '问题', detail: '详情' }],
    acceptance: ['验收点'],
  });
  await store.setAcceptanceEvidence(created.id, 'a1', '已复核初版页面', 'sess-projection');
  await store.setAcceptanceEvidence(created.id, 'a2', '返工后刷新页面已保留数据', 'sess-projection');
  const submitted = await ops.complete({ id: created.id, summary: '完成说明', sessionId: 'sess-projection' });
  const pending = (await request(handler)).json.cards[0];
  assert.equal(pending.autoCheck.status, 'pending');
  assert.equal(pending.autoCheck.summary, '完成说明');
  assert.equal(pending.machineVerified, false);
  await passReview(store, submitted);

  const listed = await request(handler);
  assert.equal(listed.status, 200);
  const item = listed.json.cards[0];
  assert.equal(item.title, '投影卡片');
  assert.equal(item.observation.phase, 'running');
  assert.deepEqual(item.research, { status: 'ok', at: 123, sourceCount: 1 });
  assert.deepEqual(item.reworkBrief, { issueCount: 1 });
  assert.equal(item.autoCheck.status, 'complete');
  assert.equal(item.autoCheck.sessionId, 'sess-projection');
  assert.equal(item.autoCheck.seq, 1);
  assert.equal(item.autoCheck.reason, '判定依据');
  assert.equal(item.autoCheck.summary, '自动摘要');
  assert.equal(item.autoCheck.model, 'judge/model-a');
  assert.equal(typeof item.autoCheck.at, 'number');
  assert.equal(item.completionSource, 'auto_judge');
  for (const key of ['lastPrompt', 'history']) assert.equal(Object.hasOwn(item, key), false, key);
  for (const key of ['queries', 'sources', 'dossier']) assert.equal(Object.hasOwn(item.research, key), false, key);
  for (const key of ['issues', 'acceptance', 'scope']) assert.equal(Object.hasOwn(item.reworkBrief, key), false, key);

  const detail = await request(handler, { method: 'POST', body: { action: 'detail', id: created.id } });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.card.lastPrompt, '最近提示词');
  assert.ok(Array.isArray(detail.json.card.history) && detail.json.card.history.length > 0);
  assert.ok(detail.json.card.autoCheck);
  assert.equal(detail.json.card.research.dossier.deliverable, '成品');
  assert.equal(detail.json.card.reworkBrief.issues[0].title, '问题');
  assert.equal(detail.json.card.observation.phase, 'running');

  await ops.delete({ id: created.id });
  const trashDetail = await request(handler, { method: 'POST', body: { action: 'detail', id: created.id } });
  assert.equal(trashDetail.status, 200);
  assert.ok(trashDetail.json.card.deletedAt > 0);
  assert.equal(trashDetail.json.card.id, created.id);

  const missing = await request(handler, { method: 'POST', body: { action: 'detail', id: 'missing' } });
  assert.equal(missing.status, 400);
  assert.match(missing.json.error, /任务卡片不存在/);

  const legacy = listCard({ id: 'legacy-1', title: '旧卡', requirement: '旧需求' });
  assert.equal(legacy.research, null);
  assert.equal(legacy.reworkBrief, null);
  assert.equal(legacy.deletedAt, null);
  assert.equal(legacy.completedAt, null);
  // 技能与执行模式要能从列表与公开投影读回，否则编辑卡片时表单是空的。
  assert.deepEqual(legacy.skills, []);
  assert.equal(legacy.directiveMode, 'none');
  assert.equal(legacy.directiveStatus, '');
  assert.equal(legacy.revision, 1);
  assert.equal(legacy.autoCheck, null);
  const projected = listCard({
    id: 'legacy-2',
    title: '旧卡 2',
    requirement: '旧需求 2',
    completionSource: 'agent_tool',
    autoCheck: {
      status: 'complete', at: 42, sessionId: 'sess-1', seq: 3,
      reason: '理由', summary: '摘要', model: 'judge/m', extra: 'drop-me',
    },
  });
  assert.deepEqual(projected.autoCheck, {
    status: 'complete', at: 42, sessionId: 'sess-1', seq: 3, reason: '理由', summary: '摘要', model: 'judge/m',
  });
  assert.equal(Object.hasOwn(projected.autoCheck, 'extra'), false);
  assert.equal(projected.completionSource, 'agent_tool');
  // 完成时间透传到列表投影：有值是数字，没值是 null，浮层据此显示完成时间。
  assert.equal(projected.completedAt, null);
  const withSkills = listCard({ id: 'sk-1', title: '带技能', requirement: '需求', skills: ['a', 'b'], directiveMode: 'plan', directiveStatus: 'ok' });
  assert.deepEqual(withSkills.skills, ['a', 'b']);
  assert.equal(withSkills.directiveMode, 'plan');
  assert.equal(withSkills.directiveStatus, 'ok');
  assert.equal(listCard({ id: 'done-1', title: '已做', completed: true, completedAt: 1700000000000 }).completedAt, 1700000000000);
  assert.equal(listCard({ id: 'done-2', title: '已做', completedAt: null }).completedAt, null);
});

test('detail reads a single card without listing all cards and still resolves trash', async t => {
  const { ops, store } = await setup(t, async () => ({ sessionId: 'unused' }));
  let listCalls = 0;
  const originalList = ops.list.bind(ops);
  ops.list = async (...args) => {
    listCalls += 1;
    return originalList(...args);
  };
  const handler = createTaskCardsHandler(ops, {
    perceptor: { decorateCards: cards => cards.map(card => ({ ...card, observation: { phase: 'running' } })) },
  });
  const created = await store.create({ title: '单卡详情', requirement: '只按 id 读取' });
  const active = await request(handler, { method: 'POST', body: { action: 'detail', id: created.id } });
  assert.equal(active.status, 200);
  assert.equal(active.json.card.id, created.id);
  assert.equal(active.json.card.observation.phase, 'running');
  assert.equal(listCalls, 0);

  await ops.delete({ id: created.id });
  const trashed = await request(handler, { method: 'POST', body: { action: 'detail', id: created.id } });
  assert.equal(trashed.status, 200);
  assert.ok(trashed.json.card.deletedAt > 0);
  assert.equal(listCalls, 0);

  const blank = await request(handler, { method: 'POST', body: { action: 'detail', id: '   ' } });
  assert.equal(blank.status, 400);
  assert.match(blank.json.error, /任务卡片 ID 不能为空/);
  const missing = await request(handler, { method: 'POST', body: { action: 'detail', id: 'missing-id' } });
  assert.equal(missing.status, 400);
  assert.match(missing.json.error, /任务卡片不存在：missing-id/);
});

test('POST create validates same-origin and JSON content type', async t => {
  const { handler } = await setup(t, async () => ({ sessionId: 'sess-x' }));

  const crossOrigin = await request(handler, {
    method: 'POST',
    body: { action: 'create', title: 'x', requirement: 'y' },
    headers: { origin: 'http://evil.example' },
  });
  assert.equal(crossOrigin.status, 403);

  const wrongType = await request(handler, {
    method: 'POST',
    body: { action: 'create', title: 'x', requirement: 'y' },
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal(wrongType.status, 415);

  const created = await request(handler, {
    method: 'POST',
    body: { action: 'create', title: '任务', requirement: '原始需求' },
    headers: { origin: 'http://127.0.0.1:51711' },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.ok, true);
  assert.equal(created.json.card.title, '任务');
  assert.equal(created.json.card.completed, false);
  assert.equal(created.json.sessionId, null);

  const bad = await request(handler, { method: 'POST', body: { action: 'create', requirement: '  ' } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /需求描述不能为空/);

  const unknown = await request(handler, { method: 'POST', body: { action: 'tick' } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.error, '未知操作');
});

test('POST create persists only server-resolved research fields and ignores client research', async t => {
  const { ops } = await setup(t, async () => ({ sessionId: 'unused' }));
  let resolverInput = null;
  const trustedResearch = {
    status: 'ok',
    queries: ['q1', 'q2'],
    sources: [{ url: 'https://example.com/a', title: 'A', snippet: 'S', unknown: 'drop' }],
    dossier: {
      deliverable: '可打开的搜索页',
      howToRun: '打开本地地址',
      acceptance: ['能搜索'],
      referenceDesigns: [{ what: '参考', sourceUrl: 'https://example.com/a' }],
      unknown: 'drop',
    },
    at: 456,
    unknownField: 'drop',
  };
  const handler = createTaskCardsHandler(ops, {
    researchResolver: async input => {
      resolverInput = input;
      return trustedResearch;
    },
  });
  const created = await request(handler, {
    method: 'POST',
    body: {
      action: 'create',
      title: '带功课的任务',
      requirement: '做一个搜索页',
      sessionId: 'sess-create',
      research: {
        status: 'ok',
        queries: ['forged'],
        sources: [{ url: 'https://evil.example/x', title: '伪造', snippet: '伪造' }],
        dossier: { deliverable: '伪造的功课' },
        at: 999,
      },
    },
  });
  assert.equal(created.status, 200);
  assert.deepEqual(resolverInput, { requirement: '做一个搜索页', title: '带功课的任务', sessionId: 'sess-create' });
  const card = (await ops.requireCard(created.json.card.id));
  assert.equal(card.research.status, 'ok');
  assert.deepEqual(card.research.queries, ['q1', 'q2']);
  assert.equal(card.research.sources[0].url, 'https://example.com/a');
  assert.equal(card.research.sources[0].unknown, undefined);
  assert.equal(card.research.unknownField, undefined);
  assert.equal(card.research.dossier.deliverable, '可打开的搜索页');
  assert.deepEqual(card.research.dossier.referenceDesigns, [{ what: '参考', sourceUrl: 'https://example.com/a' }]);
  assert.equal(created.json.card.research.status, 'ok');
  assert.equal(JSON.stringify(card.research).includes('evil.example'), false);
});

test('POST create resolves research with originalRequirement after clarify refinement', async t => {
  const { ops } = await setup(t, async () => ({ sessionId: 'unused' }));
  let resolverInput = null;
  const handler = createTaskCardsHandler(ops, {
    researchResolver: async input => {
      resolverInput = input;
      return {
        status: 'ok',
        queries: ['q1'],
        sources: [{ url: 'https://example.com/a', title: 'A', snippet: 'S' }],
        dossier: { deliverable: '可打开的搜索页', referenceDesigns: [] },
        at: 123,
      };
    },
  });
  const created = await request(handler, {
    method: 'POST',
    body: {
      action: 'create',
      title: '澄清后的任务',
      requirement: '完整清晰的需求',
      originalRequirement: '  原始模糊需求  ',
      clarified: true,
      sessionId: 'sess-refined',
    },
  });
  assert.equal(created.status, 200);
  assert.deepEqual(resolverInput, {
    requirement: '原始模糊需求',
    title: '澄清后的任务',
    sessionId: 'sess-refined',
  });
  assert.equal(created.json.card.requirement, '完整清晰的需求');
  assert.equal(created.json.card.originalRequirement, '原始模糊需求');
  assert.equal(created.json.card.research.status, 'ok');
});

test('POST create persists notDoing on the card and exposes it in card output', async t => {
  const { ops } = await setup(t);
  const handler = createTaskCardsHandler(ops, {});
  const created = await request(handler, {
    method: 'POST',
    body: {
      action: 'create',
      title: '明确不做',
      requirement: '做一个页面',
      notDoing: [' 不做登录 ', '', ' 不接支付 ', 5],
    },
  });
  assert.equal(created.status, 200, created.text);
  assert.deepEqual(created.json.card.notDoing, ['不做登录', '不接支付']);
  const stored = await ops.requireCard(created.json.card.id);
  assert.deepEqual(stored.notDoing, ['不做登录', '不接支付']);
});

test('POST create derives requirement acceptance when research has no acceptance items', async t => {
  const { ops } = await setup(t, async () => ({ sessionId: 'unused' }));
  const derivedInputs = [];
  const handler = createTaskCardsHandler(ops, {
    researchResolver: async () => ({
      status: 'ok', queries: [], sources: [], dossier: { deliverable: '可打开的页面', acceptance: [] }, at: 1,
    }),
    acceptanceDeriver: async input => {
      derivedInputs.push(input);
      return ['页面能打开', '按钮能点'];
    },
  });
  const created = await request(handler, {
    method: 'POST',
    body: {
      action: 'create',
      title: '兜底验收',
      requirement: '做一个页面',
      language: 'zh',
      sessionId: 'sess-derive',
    },
  });
  assert.equal(created.status, 200, created.text);
  assert.deepEqual(derivedInputs, [{
    requirement: '做一个页面',
    title: '兜底验收',
    language: 'zh',
    sessionId: 'sess-derive',
  }]);
  assert.deepEqual(created.json.card.acceptanceItems.map(item => ({ text: item.text, source: item.source })), [
    { text: '页面能打开', source: 'requirement' },
    { text: '按钮能点', source: 'requirement' },
  ]);
  const stored = await ops.requireCard(created.json.card.id);
  assert.deepEqual(stored.requirementAcceptance, ['页面能打开', '按钮能点']);
});

test('POST create skips acceptance derivation when research already has acceptance items', async t => {
  const { ops } = await setup(t, async () => ({ sessionId: 'unused' }));
  let derivedCalls = 0;
  const handler = createTaskCardsHandler(ops, {
    researchResolver: async () => ({
      status: 'ok', queries: [], sources: [], dossier: { deliverable: '搜索页', acceptance: ['能搜索'] }, at: 1,
    }),
    acceptanceDeriver: async () => {
      derivedCalls += 1;
      return ['不应使用'];
    },
  });
  const created = await request(handler, {
    method: 'POST',
    body: { action: 'create', title: '有功课验收点', requirement: '做一个搜索页' },
  });
  assert.equal(created.status, 200, created.text);
  assert.equal(derivedCalls, 0);
  assert.deepEqual(created.json.card.acceptanceItems.map(item => ({ text: item.text, source: item.source })), [
    { text: '能搜索', source: 'research' },
  ]);
});

test('POST create still succeeds with empty acceptance when derivation throws or returns non-array', async t => {
  const { ops } = await setup(t, async () => ({ sessionId: 'unused' }));
  const throwingHandler = createTaskCardsHandler(ops, {
    acceptanceDeriver: async () => { throw new Error('derive model down'); },
  });
  const created = await request(throwingHandler, {
    method: 'POST',
    body: { action: 'create', title: '派生失败', requirement: '需求仍能建卡' },
  });
  assert.equal(created.status, 200, created.text);
  assert.deepEqual(created.json.card.acceptanceItems, []);

  const nonArrayHandler = createTaskCardsHandler(ops, {
    acceptanceDeriver: async () => 'not-an-array',
  });
  const second = await request(nonArrayHandler, {
    method: 'POST',
    body: { action: 'create', title: '派生非数组', requirement: '需求仍能建卡二' },
  });
  assert.equal(second.status, 200, second.text);
  assert.deepEqual(second.json.card.acceptanceItems, []);
});

test('POST create with start sends prompt via starter; revise unchecks and starts a session', async t => {
  const calls = [];
  const { ops, store, handler } = await setup(t, async args => {
    calls.push(args);
    return { sessionId: `sess-${calls.length}` };
  });

  const created = await request(handler, {
    method: 'POST',
    body: { action: 'create', title: '新任务', requirement: '做一个界面', start: true, workspaceId: 'ws-9' },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.sessionId, 'sess-1');
  assert.deepEqual(created.json.card.sessions, ['sess-1']);
  assert.equal(calls[0].workspaceId, 'ws-9');
  assert.match(calls[0].prompt, /做一个界面/);
  const id = created.json.card.id;

  await passReview(store, await ops.complete({ id, summary: '已完成初版', sessionId: 'sess-1' }));
  assert.equal((await ops.approve({ id })).card.completed, true);
  const revised = await request(handler, {
    method: 'POST',
    body: { action: 'revise', id, feedback: '颜色太浅', workspaceId: 'ws-9' },
  });
  assert.equal(revised.status, 200);
  assert.equal(revised.json.ok, true);
  assert.equal(revised.json.sessionId, 'sess-2');
  assert.equal(revised.json.card.completed, false);
  assert.equal(revised.json.card.machineVerified, false);
  assert.equal(revised.json.card.humanApproved, false);
  assert.equal(revised.json.card.rejectedCount, 1);
  assert.deepEqual(revised.json.card.sessions, ['sess-1', 'sess-2']);
  assert.match(revised.json.prompt, /做一个界面/);
  assert.match(revised.json.prompt, /颜色太浅/);
  assert.equal(revised.json.card.lastPrompt, revised.json.prompt);

  // 面板签收走 approve，不能通过 HTTP 代替执行者报验。
  const forbiddenTick = await request(handler, { method: 'POST', body: { action: 'complete', id, summary: '手工勾选' } });
  assert.equal(forbiddenTick.status, 400);
  assert.equal((await ops.list())[0].completed, false);
});

test('POST start and error paths handle malformed input', async t => {
  const { handler } = await setup(t, async () => { throw new Error('no controller'); });
  const created = await request(handler, { method: 'POST', body: { action: 'create', title: 'T', requirement: 'R' } });
  const started = await request(handler, { method: 'POST', body: { action: 'start', id: created.json.card.id } });
  assert.equal(started.status, 200);
  assert.equal(started.json.sessionId, null);
  assert.equal(started.json.startError, 'no controller');
  assert.equal(started.json.card.completed, false);

  const invalidJson = await request(handler, { method: 'POST', body: '{"action":' });
  assert.equal(invalidJson.status, 400);
  assert.match(invalidJson.json.error, /JSON/);

  const tooLarge = await request(handler, {
    method: 'POST',
    body: JSON.stringify({ action: 'create', requirement: 'x'.repeat(300 * 1024) }),
  });
  assert.equal(tooLarge.status, 413);

  const notObject = await request(handler, { method: 'POST', body: [1, 2, 3] });
  assert.equal(notObject.status, 400);
});

test('POST clarify / existingSessions / importSession route through injected services', async t => {
  const { ops, store } = await setup(t, async () => ({ sessionId: 'unused' }));
  let seenClarify = null;
  let seenExisting = null;
  const fakePerceptor = {
    decorateCards: cards => cards.map(card => ({ ...card, observation: { phase: 'idle', updatedAt: 1, seq: 0 } })),
    listExistingSessions: async args => {
      seenExisting = args;
      const page = Number.isFinite(Number(args?.page)) && Number(args.page) > 0 ? Math.floor(Number(args.page)) : 1;
      const query = typeof args?.query === 'string' ? args.query : '';
      return {
        sessions: [{ sessionId: 'sess-existing', title: '已有会话', cwd: 'D:/work', live: false }],
        total: 11,
        page,
        pageSize: 10,
        totalPages: 2,
        query,
      };
    },
    importSession: async sessionId => {
      if (sessionId !== 'sess-existing') throw new Error(`会话不存在：${sessionId}`);
      const card = await store.create({
        title: '从现有会话导入',
        requirement: '把现有会话里的任务记录下来',
        originalRequirement: '把现有会话里的任务记录下来',
      });
      await store.attachSession(card.id, { sessionId });
      return store.get(card.id);
    },
  };
  const handler = createTaskCardsHandler(ops, {
    clarifier: async args => {
      seenClarify = args;
      return { status: 'needs_clarification', questions: ['需要哪个平台？'], round: 1, model: 'test/model' };
    },
    perceptor: fakePerceptor,
  });

  const clarified = await request(handler, {
    method: 'POST',
    body: { action: 'clarify', requirement: '做个东西', title: '小工具', history: [], sessionId: 'sess-current' },
  });
  assert.equal(clarified.status, 200);
  assert.equal(clarified.json.status, 'needs_clarification');
  assert.deepEqual(clarified.json.questions, ['需要哪个平台？']);
  assert.equal(seenClarify.requirement, '做个东西');
  assert.equal(seenClarify.title, '小工具');
  assert.equal(seenClarify.sessionId, 'sess-current');

  const listed = await request(handler, {
    method: 'POST',
    body: { action: 'existingSessions', page: 2, query: '已有' },
  });
  assert.equal(listed.status, 200);
  assert.deepEqual(seenExisting, { page: 2, query: '已有' });
  assert.equal(listed.json.sessions.length, 1);
  assert.equal(listed.json.sessions[0].sessionId, 'sess-existing');
  assert.equal(listed.json.page, 2);
  assert.equal(listed.json.pageSize, 10);
  assert.equal(listed.json.total, 11);
  assert.equal(listed.json.totalPages, 2);
  assert.equal(listed.json.query, '已有');

  const imported = await request(handler, { method: 'POST', body: { action: 'importSession', sessionId: 'sess-existing' } });
  assert.equal(imported.status, 200);
  assert.equal(imported.json.ok, true);
  assert.deepEqual(imported.json.card.sessions, ['sess-existing']);
  assert.equal(imported.json.card.observation.phase, 'idle');

  const badImport = await request(handler, { method: 'POST', body: { action: 'importSession', sessionId: 'nope' } });
  assert.equal(badImport.status, 400);
  assert.match(badImport.json.error, /会话不存在/);

  const cards = await request(handler);
  assert.equal(cards.json.cards.length, 1);
  assert.equal(cards.json.cards[0].observation.phase, 'idle');

  const created = await request(handler, {
    method: 'POST',
    body: { action: 'create', title: '澄清后的任务', requirement: '完整清晰的需求', originalRequirement: '原始模糊需求', clarified: true },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.card.originalRequirement, '原始模糊需求');
  assert.equal(created.json.card.clarified, true);
});

test('POST clarify reports a disabled service cleanly', async t => {
  const { handler } = await setup(t, async () => ({ sessionId: 'unused' }));
  const res = await request(handler, { method: 'POST', body: { action: 'clarify', requirement: '做个东西' } });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /未启用需求澄清/);
  const sessions = await request(handler, { method: 'POST', body: { action: 'existingSessions' } });
  assert.equal(sessions.status, 200);
  assert.deepEqual(sessions.json.sessions, []);
  assert.equal(sessions.json.page, 1);
  assert.equal(sessions.json.pageSize, 10);
  assert.equal(sessions.json.totalPages, 1);
});

test('POST settings / saveSettings route through the injected settings service', async t => {
  const { ops, handler: baseHandler } = await setup(t, async () => ({ sessionId: 'unused' }));
  const current = { pollIntervalMs: 3500, autoJudgeEnabled: true };
  const seen = [];
  const getCalls = [];
  const catalogCalls = [];
  const catalog = { providers: [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }] }], errors: [], defaultRoute: null };
  const handler = createTaskCardsHandler(ops, {
    settings: {
      get: options => {
        getCalls.push(options);
        return { settings: current, defaults: { pollIntervalMs: 3500 }, writable: true };
      },
      modelCatalog: options => {
        catalogCalls.push(options);
        return { modelCatalog: catalog };
      },
      save: async patch => {
        seen.push(patch);
        current.pollIntervalMs = patch.pollIntervalMs;
        current.autoJudgeEnabled = patch.autoJudgeEnabled;
        return { settings: { ...current }, defaults: { pollIntervalMs: 3500 }, writable: true };
      },
    },
  });

  const read = await request(handler, { method: 'POST', body: { action: 'settings' } });
  assert.equal(read.status, 200);
  assert.equal(read.json.writable, true);
  assert.equal(read.json.settings.pollIntervalMs, 3500);
  assert.deepEqual(getCalls.at(-1), { refresh: false });
  const refreshed = await request(handler, { method: 'POST', body: { action: 'settings', refresh: true } });
  assert.equal(refreshed.status, 200);
  assert.deepEqual(getCalls.at(-1), { refresh: true });

  const catalogRead = await request(handler, { method: 'POST', body: { action: 'modelCatalog', refresh: true } });
  assert.equal(catalogRead.status, 200);
  assert.deepEqual(catalogCalls.at(-1), { refresh: true });
  assert.equal(catalogRead.json.modelCatalog.providers[0].id, 'p1');

  const saved = await request(handler, {
    method: 'POST',
    body: { action: 'saveSettings', settings: { pollIntervalMs: 8000, autoJudgeEnabled: false } },
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(seen, [{ pollIntervalMs: 8000, autoJudgeEnabled: false }]);
  assert.equal(saved.json.settings.pollIntervalMs, 8000);
  assert.equal(saved.json.settings.autoJudgeEnabled, false);

  const disabled = await request(baseHandler, { method: 'POST', body: { action: 'settings' } });
  assert.equal(disabled.status, 400);
  assert.match(disabled.json.error, /未启用任务卡片设置/);
});

test('POST update, archive and delete manage card lifecycle through HTTP', async t => {
  const { ops, store, handler } = await setup(t, async () => ({ sessionId: 'sess-http' }));
  const created = await request(handler, {
    method: 'POST',
    body: { action: 'create', title: '旧任务', requirement: '旧需求' },
  });
  assert.equal(created.status, 200);
  const id = created.json.card.id;

  const updated = await request(handler, {
    method: 'POST',
    body: {
      action: 'update',
      id,
      title: '新任务',
      requirement: '新需求',
      priority: 'high',
      dueDate: '2026-12-31',
    },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.card.title, '新任务');
  assert.equal(updated.json.card.requirement, '新需求');
  assert.equal(updated.json.card.requiresNewSession, true);
  assert.equal(updated.json.card.priority, 'high');
  assert.equal(updated.json.card.dueDate, '2026-12-31');
  assert.equal(updated.json.card.archived, false);
  assert.equal(updated.json.card.history.at(-1).kind, 'updated');

  const partial = await request(handler, {
    method: 'POST',
    body: { action: 'update', id, priority: 'low' },
  });
  assert.equal(partial.status, 200);
  assert.equal(partial.json.card.title, '新任务');
  assert.equal(partial.json.card.requirement, '新需求');
  assert.equal(partial.json.card.priority, 'low');
  assert.equal(partial.json.card.dueDate, '2026-12-31');

  const badDate = await request(handler, {
    method: 'POST',
    body: { action: 'update', id, dueDate: '2026-02-30' },
  });
  assert.equal(badDate.status, 400);
  assert.match(badDate.json.error, /截止日期格式无效/);

  const badPriority = await request(handler, {
    method: 'POST',
    body: { action: 'update', id, priority: 'now' },
  });
  assert.equal(badPriority.status, 400);
  assert.match(badPriority.json.error, /优先级必须是/);

  const missingBoolean = await request(handler, {
    method: 'POST',
    body: { action: 'archive', id },
  });
  assert.equal(missingBoolean.status, 400);
  assert.match(missingBoolean.json.error, /archived 必须是布尔值/);

  const archived = await request(handler, {
    method: 'POST',
    body: { action: 'archive', id, archived: true },
  });
  assert.equal(archived.status, 200);
  assert.equal(archived.json.card.archived, true);
  assert.equal(typeof archived.json.card.archivedAt, 'number');
  assert.equal(archived.json.card.completed, false);
  const listedArchived = await request(handler);
  assert.equal(listedArchived.json.cards[0].archived, true);

  const restored = await request(handler, {
    method: 'POST',
    body: { action: 'archive', id, archived: false },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.card.archived, false);
  assert.equal(restored.json.card.archivedAt, null);

  assert.equal((await request(handler)).json.cards[0].requiresNewSession, true);
  const started = await request(handler, { method: 'POST', body: { action: 'start', id } });
  assert.equal(started.status, 200, started.text);
  assert.equal(started.json.sessionId, 'sess-http');
  assert.equal(started.json.card.requiresNewSession, false);
  await passReview(store, await ops.complete({ id, summary: '新需求已验证', sessionId: started.json.sessionId }));
  const approved = await request(handler, { method: 'POST', body: { action: 'approve', id } });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.card.overridden, false);
  const blockedRequirement = await request(handler, {
    method: 'POST',
    body: { action: 'update', id, requirement: '完成后不能直接改需求' },
  });
  assert.equal(blockedRequirement.status, 400);
  assert.match(blockedRequirement.json.error, /已完成的任务卡片不能直接修改需求/);
  const afterBlocked = await ops.requireCard(id);
  assert.equal(afterBlocked.requirement, '新需求');
  assert.equal(afterBlocked.completed, true);

  const completedTitle = await request(handler, {
    method: 'POST',
    body: { action: 'update', id, title: '完成后改名', dueDate: '2027-01-01' },
  });
  assert.equal(completedTitle.status, 200);
  assert.equal(completedTitle.json.card.title, '完成后改名');
  assert.equal(completedTitle.json.card.completed, true);
  assert.equal(completedTitle.json.card.dueDate, '2027-01-01');

  const deleted = await request(handler, {
    method: 'POST',
    body: { action: 'delete', id },
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.deleted, true);
  assert.equal(deleted.json.id, id);
  const gone = await request(handler);
  assert.deepEqual(gone.json, { ok: true, cards: [] });

  const missingDelete = await request(handler, {
    method: 'POST',
    body: { action: 'delete', id },
  });
  assert.equal(missingDelete.status, 400);
  assert.match(missingDelete.json.error, /任务卡片不存在/);
});

test('launchOptions action and launch fields flow through HTTP actions', async t => {
  const started = [];
  const { store, ops } = await setup(t, async args => { started.push(args); return { sessionId: `sess-http-${started.length}` }; });
  const handler = createTaskCardsHandler(ops, {
    launchOptions: async ({ sessionId }) => ({
      agentPresets: [{ id: 'standard', isDefault: true }, { id: 'chat' }],
      permissionPresets: { options: [{ value: 'read-only' }, { value: 'danger-full-access' }], defaultPreset: 'workspace-write' },
      workspaces: [{ id: 'ws-1', title: '项目', path: 'D:/p' }],
      defaults: { agentPreset: 'standard', permissionPreset: 'read-only', workspaceId: 'ws-1' },
      current: { sessionId, workspaceId: 'ws-1', permissionPreset: 'danger-full-access' },
      subagentsAvailable: true,
    }),
  });
  const options = await request(handler, { method: 'POST', body: { action: 'launchOptions', sessionId: 'sess-ctx' } });
  assert.equal(options.status, 200);
  assert.equal(options.json.current.permissionPreset, 'danger-full-access');
  assert.equal(options.json.defaults.workspaceId, 'ws-1');

  const created = await request(handler, {
    method: 'POST',
    body: {
      action: 'create', title: '带配置', requirement: '做一件事', start: true,
      launchTarget: 'session', workspaceId: 'ws-1', agentPreset: 'chat', permissionPreset: 'read-only',
      sessionModelProvider: 'p1', sessionModelName: 'm1', sessionId: 'sess-ctx',
    },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.card.workspaceId, 'ws-1');
  assert.equal(created.json.card.agentPreset, 'chat');
  assert.equal(created.json.card.permissionPreset, 'read-only');
  assert.equal(created.json.card.sessionModelProvider, 'p1');
  assert.equal(created.json.card.sessionModelName, 'm1');
  assert.equal(started[0].workspaceId, 'ws-1');
  assert.equal(started[0].agentPreset, 'chat');
  assert.equal(started[0].permissionPreset, 'read-only');
  assert.equal(started[0].modelProvider, 'p1');
  assert.equal(started[0].modelName, 'm1');
  assert.equal(started[0].sessionId, 'sess-ctx');

  const cleared = await request(handler, {
    method: 'POST',
    body: {
      action: 'update', id: created.json.card.id, agentPreset: '', permissionPreset: '',
      sessionModelProvider: '', sessionModelName: '',
    },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.card.agentPreset, '');
  assert.equal(cleared.json.card.permissionPreset, '');
  assert.equal(cleared.json.card.sessionModelProvider, '');
  assert.equal(cleared.json.card.sessionModelName, '');
});

test('soft delete, restore and purge manage the recycle bin through HTTP', async t => {
  const { ops, store, handler } = await setup(t);
  const created = await request(handler, {
    method: 'POST',
    body: { action: 'create', title: '回收站卡片', requirement: '删除后仍保留历史' },
  });
  const id = created.json.card.id;
  await passReview(store, await ops.complete({ id, summary: '完成过', sessionId: 'sess-trash' }));

  const deleted = await request(handler, {
    method: 'POST',
    body: { action: 'delete', id },
  });
  assert.equal(deleted.status, 200);
  assert.equal(typeof deleted.json.card.deletedAt, 'number');
  assert.equal(deleted.json.card.machineVerified, true);
  assert.match(deleted.json.message, /移入回收站/);
  const activeOnly = await request(handler);
  assert.deepEqual(activeOnly.json.cards, []);
  const withTrash = await request(handler, { url: '/makeit/api?includeDeleted=1' });
  assert.equal(withTrash.status, 200);
  assert.equal(withTrash.json.cards.length, 1);
  assert.equal(typeof withTrash.json.cards[0].deletedAt, 'number');
  const trashDetail = await request(handler, { method: 'POST', body: { action: 'detail', id } });
  assert.equal(trashDetail.status, 200);
  assert.equal(trashDetail.json.card.deletedAt, withTrash.json.cards[0].deletedAt);
  assert.ok(trashDetail.json.card.history.some(entry => entry.kind === 'machine_verified'));

  const restored = await request(handler, {
    method: 'POST',
    body: { action: 'restoreDeleted', id },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.card.deletedAt, null);
  assert.equal(restored.json.card.machineVerified, true);
  assert.match(restored.json.message, /从回收站恢复/);
  const afterRestore = await request(handler);
  assert.equal(afterRestore.json.cards.length, 1);

  await request(handler, { method: 'POST', body: { action: 'delete', id } });
  const purged = await request(handler, {
    method: 'POST',
    body: { action: 'purge', id },
  });
  assert.equal(purged.status, 200);
  assert.equal(purged.json.deleted, true);
  assert.equal(purged.json.purged, true);
  const afterPurge = await request(handler, { url: '/makeit/api?includeDeleted=1' });
  assert.deepEqual(afterPurge.json.cards, []);

  const missingPurge = await request(handler, { method: 'POST', body: { action: 'purge', id } });
  assert.equal(missingPurge.status, 400);
  assert.match(missingPurge.json.error, /回收站中没有任务卡片/);
});

test('POST approve without machine verification completes as a recorded human override', async t => {
  const { ops } = await setup(t);
  const handler = createTaskCardsHandler(ops);
  const created = await request(handler, {
    method: 'POST',
    body: { action: 'create', title: '模型没判', requirement: '用户可以直接确认完成' },
  });
  assert.equal(created.status, 200);
  const id = created.json.card.id;

  const approved = await request(handler, {
    method: 'POST',
    body: { action: 'approve', id },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.card.completed, true);
  assert.equal(approved.json.card.humanApproved, true);
  assert.equal(approved.json.card.machineVerified, false);
  assert.equal(approved.json.card.overridden, true);
  assert.match(approved.json.message, /人工覆写完成/);

  const unapproved = await request(handler, {
    method: 'POST',
    body: { action: 'unapprove', id },
  });
  assert.equal(unapproved.status, 200);
  assert.equal(unapproved.json.card.completed, false);
  assert.equal(unapproved.json.card.overridden, false);
  assert.equal(unapproved.json.card.machineVerified, false);

  const archived = await request(handler, {
    method: 'POST',
    body: { action: 'archive', id, archived: true },
  });
  assert.equal(archived.status, 200);
  assert.equal(archived.json.card.archived, true);
  const blocked = await request(handler, {
    method: 'POST',
    body: { action: 'approve', id },
  });
  assert.equal(blocked.status, 400);
  assert.match(blocked.json.error, /已归档的任务卡片不能人工确认完成；请先恢复归档/);
  const still = await ops.requireCard(id);
  assert.equal(still.completed, false);
  assert.equal(still.humanApproved, false);
  assert.equal(still.overridden, false);
});

test('setAcceptance updates detail items, list counts and gates approve through HTTP', async t => {
  const { store, handler } = await setup(t, async () => ({ sessionId: 'unused' }));
  const card = await store.create({
    title: '验收点 HTTP',
    requirement: '需求',
    research: { status: 'ok', dossier: { deliverable: '页面', acceptance: ['页面能打开', '按钮可用'] } },
  });

  const listed = await request(handler);
  assert.equal(listed.status, 200);
  const summary = listed.json.cards.find(item => item.id === card.id);
  assert.deepEqual(summary.acceptance, { total: 2, checked: 0 });
  assert.equal(Object.hasOwn(summary, 'acceptanceItems'), false);
  assert.equal(JSON.stringify(summary).includes('按钮可用'), false);

  const detail = await request(handler, { method: 'POST', body: { action: 'detail', id: card.id } });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.card.acceptanceItems.length, 2);
  assert.equal(detail.json.card.acceptanceItems[0].text, '页面能打开');
  assert.equal(detail.json.card.acceptanceItems[1].source, 'research');

  const checked = await request(handler, {
    method: 'POST',
    body: { action: 'setAcceptance', id: card.id, itemId: 'a1', checked: true },
  });
  assert.equal(checked.status, 200);
  assert.equal(checked.json.card.acceptanceItems[0].humanChecked, true);
  assert.match(checked.json.message, /已确认验收点：页面能打开/);

  const rejected = await request(handler, { method: 'POST', body: { action: 'approve', id: card.id } });
  assert.equal(rejected.status, 400);
  assert.match(rejected.json.error, /还有 1 个验收点未勾选/);
  assert.match(rejected.json.error, /验收点/);

  const listedAfter = await request(handler);
  assert.deepEqual(listedAfter.json.cards.find(item => item.id === card.id).acceptance, { total: 2, checked: 1 });

  const checkedSecond = await request(handler, {
    method: 'POST',
    body: { action: 'setAcceptance', id: card.id, itemId: 'a2', checked: true },
  });
  assert.equal(checkedSecond.status, 200);
  const approved = await request(handler, { method: 'POST', body: { action: 'approve', id: card.id } });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.card.completed, true);
  assert.ok(approved.json.card.acceptanceItems.every(item => item.humanChecked === true));
});

test('setAcceptanceEvidence HTTP action records evidence and returns 400 for invalid input or state', async t => {
  const { store, handler } = await setup(t, async () => ({ sessionId: 'unused' }));
  const card = await store.create({
    title: '验收证据 HTTP',
    requirement: '需求',
    research: { status: 'ok', dossier: { deliverable: '页面', acceptance: ['页面能打开', '按钮可用'] } },
  });

  const first = await request(handler, {
    method: 'POST',
    body: { action: 'setAcceptanceEvidence', id: card.id, itemId: 'a1', evidence: '  运行 node --test 通过，见截图 shot.png  ' },
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.card.acceptanceItems[0].agentEvidence, '运行 node --test 通过，见截图 shot.png');
  assert.equal(first.json.card.acceptanceItems[1].agentEvidence, '');
  assert.equal(first.json.card.revision, card.revision + 1);
  assert.equal(first.json.card.history.at(-1).kind, 'evidence_added');
  assert.match(first.json.card.history.at(-1).note, /^a1：/);
  assert.match(first.json.message, /已记录验收点证据/);

  const detail = await request(handler, { method: 'POST', body: { action: 'detail', id: card.id } });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.card.acceptanceItems[0].agentEvidence, '运行 node --test 通过，见截图 shot.png');

  const empty = await request(handler, {
    method: 'POST',
    body: { action: 'setAcceptanceEvidence', id: card.id, itemId: 'a1', evidence: '   ' },
  });
  assert.equal(empty.status, 400);
  assert.match(empty.json.error, /证据不能为空/);

  const missingItem = await request(handler, {
    method: 'POST',
    body: { action: 'setAcceptanceEvidence', id: card.id, itemId: 'a9', evidence: '输出' },
  });
  assert.equal(missingItem.status, 400);
  assert.match(missingItem.json.error, /验收点不存在：a9/);

  await store.archive(card.id, true);
  const archived = await request(handler, {
    method: 'POST',
    body: { action: 'setAcceptanceEvidence', id: card.id, itemId: 'a1', evidence: '归档后的证据' },
  });
  assert.equal(archived.status, 400);
  assert.match(archived.json.error, /已归档的任务卡片不能修改验收点；请先恢复归档/);
  await store.archive(card.id, false);

  await store.setAcceptanceCheck(card.id, 'a1', true);
  await store.setAcceptanceCheck(card.id, 'a2', true);
  await store.approve(card.id);
  const completed = await request(handler, {
    method: 'POST',
    body: { action: 'setAcceptanceEvidence', id: card.id, itemId: 'a1', evidence: '完成后的证据' },
  });
  assert.equal(completed.status, 400);
  assert.match(completed.json.error, /已完成的任务卡片不能修改验收点；请先取消完成确认/);
});

test('predictInput returns predictor suggestion, falls back to requirement and never returns 400', async t => {
  const { ops } = await setup(t);
  const calls = [];
  const handler = createTaskCardsHandler(ops, {
    predictor: async input => {
      calls.push(input);
      return input.field === 'feedback' ? '请先修复按钮点击无反应' : '，支持拖拽上传';
    },
  });
  const requirement = await request(handler, {
    method: 'POST',
    body: {
      action: 'predictInput',
      field: 'unexpected',
      text: '做一个页面',
      title: '  页面标题  ',
      cardId: 'card-1',
      language: 'zh',
      sessionId: 'sess-predict',
    },
  });
  assert.equal(requirement.status, 200, requirement.text);
  assert.equal(requirement.json.ok, true);
  assert.equal(requirement.json.suggestion, '，支持拖拽上传');
  assert.deepEqual(calls[0], {
    field: 'requirement',
    text: '做一个页面',
    title: '页面标题',
    cardId: 'card-1',
    language: 'zh',
    sessionId: 'sess-predict',
  });

  const feedback = await request(handler, {
    method: 'POST',
    body: { action: 'predictInput', field: 'feedback', text: '', cardId: 'card-1' },
  });
  assert.equal(feedback.status, 200, feedback.text);
  assert.equal(feedback.json.suggestion, '请先修复按钮点击无反应');
  assert.equal(calls[1].field, 'feedback');
  assert.equal(calls[1].cardId, 'card-1');

  const withoutPredictor = createTaskCardsHandler(ops);
  const empty = await request(withoutPredictor, {
    method: 'POST',
    body: { action: 'predictInput', field: 'requirement', text: '做一个页面' },
  });
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json, { ok: true, suggestion: '' });

  const throwing = createTaskCardsHandler(ops, {
    predictor: async () => { throw new Error('predictor failed'); },
  });
  const failed = await request(throwing, {
    method: 'POST',
    body: { action: 'predictInput', field: 'requirement', text: '做一个页面' },
  });
  assert.equal(failed.status, 200, failed.text);
  assert.deepEqual(failed.json, { ok: true, suggestion: '' });
});

test('environmentCheck action returns stub shape, and ok:false without stub or on error', async t => {
  const { ops } = await setup(t);
  const shape = {
    ok: true,
    python: { ok: true, detail: 'python-docx ✓ · pymupdf ✗（pip install pymupdf）' },
    ffmpeg: { ok: true, detail: 'ffmpeg version 7.0' },
    whisper: { ok: false, detail: '未找到本地 faster-whisper' },
    vision: { ok: true, detail: '已配置：qwen3.5:4b（接口可用）' },
  };
  const stubHandler = createTaskCardsHandler(ops, { environmentCheck: async () => shape });
  const stub = await request(stubHandler, { method: 'POST', body: { action: 'environmentCheck' } });
  assert.equal(stub.status, 200, stub.text);
  assert.deepEqual(stub.json, shape);

  const noStubHandler = createTaskCardsHandler(ops, {});
  const noStub = await request(noStubHandler, { method: 'POST', body: { action: 'environmentCheck' } });
  assert.equal(noStub.status, 200, noStub.text);
  assert.equal(noStub.json.ok, false);
  assert.match(noStub.json.error, /本机能力检测不可用/);

  const throwingHandler = createTaskCardsHandler(ops, {
    environmentCheck: async () => { throw new Error('检查脚本异常'); },
  });
  const failed = await request(throwingHandler, { method: 'POST', body: { action: 'environmentCheck' } });
  assert.equal(failed.status, 200, failed.text);
  assert.equal(failed.json.ok, false);
  assert.match(failed.json.error, /检查脚本异常/);
});

test('parsed attachments have a separate bounded budget for create and preview only', async t => {
  const { handler } = await setup(t);
  const headers = { 'x-makeit-attachments': '1' };
  const attachments = { items: Array.from('甲乙丙丁', ch => ({ name: ch + '.txt', text: ch.repeat(20000) })),
    contextText: '正文'.repeat(12000) };
  const draft = { requirement: '汇总附件', attachments };
  const create = { action: 'create', ...draft };
  const post = body => request(handler, { method: 'POST', headers, body });
  assert.equal((await request(handler, { method: 'POST', body: create })).status, 413);
  assert.ok((await post(create)).json.card.id);
  assert.equal((await post({ action: 'previewPrompt', draft })).status, 200);
  assert.equal((await post({ ...create, extra: 'a'.repeat(256 * 1024) })).status, 413);
  assert.equal((await post({ ...create, action: 'delete' })).status, 400);
});

test('previewPrompt forwards draft and keeps failures as HTTP 200 ok:false', async t => {
  const { ops } = await setup(t);
  const drafts = [];
  const handler = createTaskCardsHandler(ops, {
    promptPreviewTokens: async draft => {
      drafts.push(draft);
      if (draft.requirement === 'throw') throw new Error('preview failed');
      if (draft.requirement === 'false') return { ok: false, error: '分词计数失败' };
      return {
        ok: true,
        prompt_token_count: 123,
        prompt_token_approx: true,
        prompt_preview: 'PREVIEW BODY',
        prompt_preview_truncated: true,
      };
    },
  });
  const ok = await request(handler, {
    method: 'POST',
    body: { action: 'previewPrompt', draft: { title: 'T', requirement: '做一个页面' } },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.prompt_token_count, 123);
  assert.equal(ok.json.prompt_token_approx, true);
  assert.equal(ok.json.prompt_preview, 'PREVIEW BODY');
  assert.equal(ok.json.prompt_preview_truncated, true);
  assert.deepEqual(drafts[0], { title: 'T', requirement: '做一个页面' });

  const missingDraft = await request(handler, {
    method: 'POST',
    body: { action: 'previewPrompt' },
  });
  assert.equal(missingDraft.status, 200, missingDraft.text);
  assert.deepEqual(drafts.at(-1), {});

  const failed = await request(handler, {
    method: 'POST',
    body: { action: 'previewPrompt', draft: { requirement: 'throw' } },
  });
  assert.equal(failed.status, 200, failed.text);
  assert.equal(failed.json.ok, false);
  assert.match(failed.json.error, /preview failed/);

  const returnedFalse = await request(handler, {
    method: 'POST',
    body: { action: 'previewPrompt', draft: { requirement: 'false' } },
  });
  assert.equal(returnedFalse.status, 200, returnedFalse.text);
  assert.deepEqual(returnedFalse.json, { ok: false, error: '分词计数失败' });

  const noHandler = createTaskCardsHandler(ops);
  const missing = await request(noHandler, {
    method: 'POST',
    body: { action: 'previewPrompt', draft: { requirement: 'x' } },
  });
  assert.equal(missing.status, 200, missing.text);
  assert.equal(missing.json.ok, false);
  assert.equal(typeof missing.json.error, 'string');
});

test('evolution HTTP actions forward arguments, preserve ok flags and handle missing or failing handlers', async t => {
  const { ops } = await setup(t, async () => ({ sessionId: 'sess-evo' }));
  const calls = [];
  const evolution = {
    state: async () => ({ categories: [{ category: 'verification', count: 2 }], proposals: [], rules: [] }),
    generateProposals: async () => ({ ok: true, created: ['p-1'], proposals: [{ id: 'p-1' }] }),
    acceptProposal: async (payload) => {
      calls.push(['accept', payload.id]);
      return { rule: { id: 'r-1' }, proposals: [], rules: [{ id: 'r-1' }] };
    },
    dismissProposal: async (payload) => {
      calls.push(['dismiss', payload.id]);
      return { proposals: [], rules: [] };
    },
    updateRule: async (payload) => {
      calls.push(['update', payload.id, payload.patch]);
      return { rules: [{ id: payload.id, ...payload.patch }] };
    },
    deleteRule: async (payload) => {
      calls.push(['delete', payload.id]);
      return { rules: [] };
    },
  };
  const handler = createTaskCardsHandler(ops, { evolution });

  const state = await request(handler, { method: 'POST', body: { action: 'evolutionState' } });
  assert.equal(state.status, 200, state.text);
  assert.equal(state.json.ok, true);
  assert.deepEqual(state.json.categories, [{ category: 'verification', count: 2 }]);

  const generated = await request(handler, { method: 'POST', body: { action: 'evolutionGenerateProposals' } });
  assert.equal(generated.status, 200, generated.text);
  assert.equal(generated.json.ok, true);
  assert.deepEqual(generated.json.created, ['p-1']);

  const accepted = await request(handler, { method: 'POST', body: { action: 'evolutionAcceptProposal', id: 'p-1' } });
  assert.equal(accepted.json.ok, true);
  assert.equal(accepted.json.rule.id, 'r-1');
  assert.deepEqual(calls.at(-1), ['accept', 'p-1']);

  const dismissed = await request(handler, { method: 'POST', body: { action: 'evolutionDismissProposal', id: 'p-2' } });
  assert.equal(dismissed.json.ok, true);
  assert.deepEqual(calls.at(-1), ['dismiss', 'p-2']);

  const updated = await request(handler, {
    method: 'POST',
    body: { action: 'evolutionUpdateRule', id: 'r-1', patch: { status: 'disabled' } },
  });
  assert.equal(updated.json.ok, true);
  assert.equal(updated.json.rules[0].status, 'disabled');
  assert.deepEqual(calls.at(-1), ['update', 'r-1', { status: 'disabled' }]);

  const updatedBadPatch = await request(handler, {
    method: 'POST',
    body: { action: 'evolutionUpdateRule', id: 'r-1', patch: 'bad' },
  });
  assert.equal(updatedBadPatch.json.ok, true);
  assert.deepEqual(calls.at(-1), ['update', 'r-1', {}]);

  const deleted = await request(handler, { method: 'POST', body: { action: 'evolutionDeleteRule', id: 'r-1' } });
  assert.equal(deleted.json.ok, true);
  assert.deepEqual(calls.at(-1), ['delete', 'r-1']);

  const failing = createTaskCardsHandler(ops, {
    evolution: {
      acceptProposal: async () => { throw new Error('提案不存在'); },
      generateProposals: async () => ({ ok: false, error: '未配置澄清模型' }),
    },
  });
  const failed = await request(failing, { method: 'POST', body: { action: 'evolutionAcceptProposal', id: 'nope' } });
  assert.equal(failed.status, 200, failed.text);
  assert.deepEqual(failed.json, { ok: false, error: '提案不存在' });
  const failedGenerate = await request(failing, { method: 'POST', body: { action: 'evolutionGenerateProposals' } });
  assert.equal(failedGenerate.status, 200, failedGenerate.text);
  assert.deepEqual(failedGenerate.json, { ok: false, error: '未配置澄清模型' });

  const missing = await request(createTaskCardsHandler(ops), { method: 'POST', body: { action: 'evolutionState' } });
  assert.equal(missing.status, 200, missing.text);
  assert.deepEqual(missing.json, { ok: false, error: '本地自进化不可用' });

  const individual = createTaskCardsHandler(ops, {
    evolutionState: async () => ({ categories: [], proposals: [], rules: [] }),
  });
  const individualState = await request(individual, { method: 'POST', body: { action: 'evolutionState' } });
  assert.equal(individualState.json.ok, true);
  assert.deepEqual(individualState.json.categories, []);
});

test('reframe HTTP action forwards requirement, dossier, language and sessionId and preserves ok flags', async t => {
  const { ops } = await setup(t, async () => ({ sessionId: 'sess-reframe' }));
  const calls = [];
  const handler = createTaskCardsHandler(ops, {
    reframe: async payload => {
      calls.push(payload);
      return {
        ok: true,
        framings: [{ label: '说法', problem: '问题', signal: '信号' }],
        terms: [],
        analogies: [],
        blindSpots: [],
        rewritten: '重写后的需求',
      };
    },
  });
  const dossier = { terms: [{ term: '幂等', plain: '重复结果一致', askFor: '重复提交不新增' }] };
  const ok = await request(handler, {
    method: 'POST',
    body: {
      action: 'reframe',
      requirement: '做个保存功能',
      dossier,
      language: 'zh',
      sessionId: 'sess-ctx',
    },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.ok, true);
  assert.deepEqual(ok.json.framings, [{ label: '说法', problem: '问题', signal: '信号' }]);
  assert.equal(ok.json.rewritten, '重写后的需求');
  assert.deepEqual(calls[0], {
    requirement: '做个保存功能',
    dossier,
    language: 'zh',
    sessionId: 'sess-ctx',
  });

  const arrayDossier = await request(handler, {
    method: 'POST',
    body: { action: 'reframe', requirement: '需求', dossier: [{ x: 1 }] },
  });
  assert.equal(arrayDossier.status, 200, arrayDossier.text);
  assert.equal(arrayDossier.json.ok, true);
  assert.equal(calls[1].dossier, null);
  assert.equal(calls[1].sessionId, undefined);

  const failing = createTaskCardsHandler(ops, {
    reframe: async () => ({ ok: false, error: '当前默认模型不可用，请到设置里选择需求澄清模型' }),
  });
  const unavailable = await request(failing, {
    method: 'POST',
    body: { action: 'reframe', requirement: '需求' },
  });
  assert.equal(unavailable.status, 200, unavailable.text);
  assert.deepEqual(unavailable.json, {
    ok: false,
    error: '当前默认模型不可用，请到设置里选择需求澄清模型',
  });

  const throwing = createTaskCardsHandler(ops, {
    reframe: async () => { throw new Error('模型调用失败'); },
  });
  const thrown = await request(throwing, {
    method: 'POST',
    body: { action: 'reframe', requirement: '需求' },
  });
  assert.equal(thrown.status, 200, thrown.text);
  assert.deepEqual(thrown.json, { ok: false, error: '模型调用失败' });

  const missing = await request(createTaskCardsHandler(ops), {
    method: 'POST',
    body: { action: 'reframe', requirement: '需求' },
  });
  assert.equal(missing.status, 200, missing.text);
  assert.equal(missing.json.ok, false);
  assert.match(missing.json.error, /换个说法/);
});

test('splitPlan and splitAccept HTTP actions forward arguments and keep failures as HTTP 200 ok:false', async t => {
  const { ops } = await setup(t, async () => ({ sessionId: 'sess-split' }));
  const calls = [];
  const handler = createTaskCardsHandler(ops, {
    splitPlan: async payload => {
      calls.push(['plan', payload]);
      return { ok: true, steps: [{ title: '第一步', deliverable: '交付一', acceptance: '验收一' }] };
    },
    splitAccept: async payload => {
      calls.push(['accept', payload]);
      return { ok: true, cards: [{ id: 'child-1', title: '子卡一' }, { id: 'child-2', title: '子卡二' }] };
    },
  });
  const planned = await request(handler, {
    method: 'POST',
    body: { action: 'splitPlan', id: 'parent-1', language: 'zh', sessionId: 'sess-ctx' },
  });
  assert.equal(planned.status, 200, planned.text);
  assert.equal(planned.json.ok, true);
  assert.equal(planned.json.steps.length, 1);
  assert.deepEqual(calls[0], ['plan', {
    id: 'parent-1',
    requirement: undefined,
    language: 'zh',
    sessionId: 'sess-ctx',
  }]);

  const requirementOnly = await request(handler, {
    method: 'POST',
    body: { action: 'splitPlan', requirement: '大需求', language: 'en' },
  });
  assert.equal(requirementOnly.status, 200, requirementOnly.text);
  assert.equal(calls[1][1].requirement, '大需求');
  assert.equal(calls[1][1].language, 'en');
  assert.equal(calls[1][1].sessionId, undefined);

  const steps = [{ title: '一', deliverable: '交付', acceptance: '验收' }];
  const accepted = await request(handler, {
    method: 'POST',
    body: { action: 'splitAccept', id: 'parent-1', steps, language: 'zh', sessionId: 'sess-ctx' },
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.ok, true);
  assert.equal(accepted.json.cards.length, 2);
  assert.deepEqual(calls.at(-1), ['accept', {
    id: 'parent-1',
    steps,
    language: 'zh',
    sessionId: 'sess-ctx',
  }]);

  const failing = createTaskCardsHandler(ops, {
    splitPlan: async () => ({ ok: false, error: '当前默认模型不可用，请到设置里选择需求澄清模型' }),
    splitAccept: async () => ({ ok: false, error: '分步数量必须是 1–5 步' }),
  });
  const failedPlan = await request(failing, {
    method: 'POST',
    body: { action: 'splitPlan', requirement: '大需求' },
  });
  assert.equal(failedPlan.status, 200, failedPlan.text);
  assert.deepEqual(failedPlan.json, { ok: false, error: '当前默认模型不可用，请到设置里选择需求澄清模型' });
  const failedAccept = await request(failing, {
    method: 'POST',
    body: { action: 'splitAccept', id: 'parent-1', steps: [] },
  });
  assert.equal(failedAccept.status, 200, failedAccept.text);
  assert.deepEqual(failedAccept.json, { ok: false, error: '分步数量必须是 1–5 步' });

  const throwing = createTaskCardsHandler(ops, {
    splitPlan: async () => { throw new Error('分步规划异常'); },
    splitAccept: async () => { throw new Error('拆分异常'); },
  });
  const thrownPlan = await request(throwing, { method: 'POST', body: { action: 'splitPlan', requirement: 'x' } });
  assert.equal(thrownPlan.status, 200, thrownPlan.text);
  assert.deepEqual(thrownPlan.json, { ok: false, error: '分步规划异常' });
  const thrownAccept = await request(throwing, { method: 'POST', body: { action: 'splitAccept', id: 'p', steps: [] } });
  assert.equal(thrownAccept.status, 200, thrownAccept.text);
  assert.deepEqual(thrownAccept.json, { ok: false, error: '拆分异常' });

  const missing = createTaskCardsHandler(ops);
  const missingPlan = await request(missing, { method: 'POST', body: { action: 'splitPlan', requirement: 'x' } });
  const missingAccept = await request(missing, { method: 'POST', body: { action: 'splitAccept', id: 'p', steps: [] } });
  assert.equal(missingPlan.status, 200, missingPlan.text);
  assert.equal(missingPlan.json.ok, false);
  assert.match(missingPlan.json.error, /分步拆卡/);
  assert.equal(missingAccept.status, 200, missingAccept.text);
  assert.equal(missingAccept.json.ok, false);
  assert.match(missingAccept.json.error, /分步拆卡/);
});

test('create HTTP action forwards clarifyStats to the persisted card', async t => {
  const { store, handler } = await setup(t, async () => ({ sessionId: 'sess-clarify-stats' }));
  const created = await request(handler, {
    method: 'POST',
    body: {
      action: 'create',
      title: '澄清统计卡',
      requirement: '做一个页面',
      clarifyStats: { rounds: 2, questions: 5 },
    },
  });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.ok, true);
  assert.deepEqual(created.json.card.clarifyStats, { rounds: 2, questions: 5 });
  const stored = await store.get(created.json.card.id);
  assert.deepEqual(stored.clarifyStats, { rounds: 2, questions: 5 });
  const listed = await request(handler);
  assert.equal(listed.status, 200, listed.text);
  assert.deepEqual(listed.json.cards.find(card => card.id === created.json.card.id).clarifyStats, { rounds: 2, questions: 5 });
});
