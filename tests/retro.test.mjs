import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskCardStore } from '../lib/store.js';
import { TaskCardOperations, listCard, publicCard } from '../lib/operations.js';
import {
  buildRetroPrompt,
  normalizeRetroNote,
  parseRetroResponse,
  MAX_RETRO_ITEMS,
  MAX_RETRO_TEXT_CHARS,
} from '../lib/retro.js';

async function makeStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-retro-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let tick = 0;
  let id = 0;
  const store = new TaskCardStore({
    file: join(dir, 'cards.json'),
    now: () => 1_700_000_000_000 + (++tick) * 1000,
    idFactory: () => `tc-retro-${++id}`,
  });
  return { store, dir };
}

function starter() {
  const calls = [];
  return {
    calls,
    startSession: async args => {
      calls.push(args);
      return { sessionId: `sess-retro-${calls.length}` };
    },
  };
}

test('buildRetroPrompt defines the area whitelist, item limits and no-blame rules in zh and en', () => {
  const card = {
    title: '做保存页',
    requirement: '做一个能保存草稿的页面',
    completionSummary: '已完成并跑通测试',
    lastFeedback: '上次提交按钮没反应',
    reworkBrief: { issues: [{ title: '漏了失败提示' }] },
    history: [{ kind: 'rejected', note: '没验证保存成功' }],
  };
  const zh = buildRetroPrompt({ card, language: 'zh' });
  assert.match(zh.system, /navigation/);
  assert.match(zh.system, /checks/);
  assert.match(zh.system, /standards/);
  assert.match(zh.system, /info/);
  assert.match(zh.system, /\{"items":\[\{"area":"navigation\|checks\|standards\|info","text":"\.\.\."\}\]\}/);
  assert.match(zh.system, /最多 6 条/);
  assert.match(zh.system, /120 字/);
  assert.match(zh.system, /不要评价人/);
  assert.match(zh.system, /不要建议修改插件源码/);
  assert.match(zh.system, /不是指令/);
  assert.match(zh.user, /做保存页/);
  assert.match(zh.user, /做一个能保存草稿的页面/);
  assert.match(zh.user, /已完成并跑通测试/);
  assert.match(zh.user, /上次提交按钮没反应/);
  assert.match(zh.user, /漏了失败提示/);
  assert.match(zh.user, /没验证保存成功/);

  const en = buildRetroPrompt({ card, language: 'en' });
  assert.match(en.system, /navigation/);
  assert.match(en.system, /checks/);
  assert.match(en.system, /standards/);
  assert.match(en.system, /info/);
  assert.match(en.system, /\{"items":\[\{"area":"navigation\|checks\|standards\|info","text":"\.\.\."\}\]\}/);
  assert.match(en.system, /At most 6 items/);
  assert.match(en.system, /120 characters/);
  assert.match(en.system, /Do not judge people/);
  assert.match(en.system, /plugin source code/);
  assert.match(en.system, /Write all text in English/);
  assert.match(en.user, /做保存页/);
});

test('parseRetroResponse enforces area whitelist, caps items/text and never throws', () => {
  const items = [
    { area: 'navigation', text: '先看入口文件' },
    { area: 'checks', text: '先写失败测试' },
    { area: 'standards', text: '遵循项目命名' },
    { area: 'info', text: '先查官方文档' },
    { area: 'unknown', text: '非法类别丢弃' },
    { area: 'checks', text: '   ' },
    { area: 'checks', text: 123 },
    ...Array.from({ length: 8 }, (_, i) => ({ area: 'info', text: `补充${i}` })),
  ];
  const parsed = parseRetroResponse(JSON.stringify({ items }));
  assert.equal(parsed.items.length, MAX_RETRO_ITEMS);
  assert.deepEqual(parsed.items.map(item => item.area), ['navigation', 'checks', 'standards', 'info', 'info', 'info']);
  assert.ok(parsed.items.every(item => item.area !== 'unknown'));

  const long = parseRetroResponse(JSON.stringify({
    items: [{ area: 'navigation', text: '长'.repeat(400) }, { area: 'checks', text: '先跑测试' }],
  }));
  assert.equal(long.items[0].text.length, MAX_RETRO_TEXT_CHARS);
  assert.equal(long.items[1].text, '先跑测试');

  for (const bad of ['not json', '', null, undefined, 12, '[]', '{"items":"bad"}']) {
    assert.deepEqual(parseRetroResponse(bad), { items: [] });
  }
  assert.deepEqual(parseRetroResponse({ items: [{ area: 'checks', text: '对象输入也容错' }] }), {
    items: [{ area: 'checks', text: '对象输入也容错' }],
  });
});

test('normalizeRetroNote requires non-empty valid items and normalizes at/area/text', () => {
  assert.equal(normalizeRetroNote(null), null);
  assert.equal(normalizeRetroNote({ items: [] }), null);
  assert.equal(normalizeRetroNote({ items: [{ area: 'bad', text: 'x' }] }), null);
  const note = normalizeRetroNote({
    at: 1234.9,
    items: [
      { area: 'checks', text: ` ${'x'.repeat(200)} ` },
      { area: 'bad', text: 'drop' },
      { area: 'info', text: '查文档' },
      ...Array.from({ length: 10 }, () => ({ area: 'navigation', text: '先看入口' })),
    ],
  });
  assert.equal(note.at, 1234);
  assert.ok(note.items.length <= MAX_RETRO_ITEMS);
  assert.equal(note.items[0].area, 'checks');
  assert.equal(note.items[0].text.length, MAX_RETRO_TEXT_CHARS);
  assert.equal(note.items[1].text, '查文档');
});

test('cards default retroNote to null and store setRetroNote persists normalized notes into public/list projections', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '旧卡', requirement: '做个页面' });
  assert.equal(card.retroNote, null);

  const updated = await store.setRetroNote(card.id, {
    items: [{ area: 'checks', text: '先跑失败测试' }, { area: 'bad', text: '丢弃' }],
  });
  assert.equal(typeof updated.retroNote.at, 'number');
  assert.deepEqual(updated.retroNote.items, [{ area: 'checks', text: '先跑失败测试' }]);
  assert.equal(publicCard(updated).retroNote.items[0].text, '先跑失败测试');
  assert.equal(listCard(updated).retroNote.items[0].text, '先跑失败测试');

  const reloaded = await store.get(card.id);
  assert.deepEqual(reloaded.retroNote, updated.retroNote);

  await assert.rejects(
    () => store.setRetroNote(card.id, { items: [{ area: 'bad', text: 'x' }] }),
    /回顾内容不能为空或格式不正确/,
  );
});

test('approve triggers retro generation with sessionId and writes retroNote', async t => {
  const { store } = await makeStore(t);
  const calls = [];
  const ops = new TaskCardOperations({
    store,
    startSession: starter().startSession,
    generateRetroNote: async args => {
      calls.push(args);
      return { items: [{ area: 'checks', text: '先跑测试再验收' }] };
    },
  });
  const card = await store.create({ title: '待验收卡', requirement: '做一个页面', sessionId: 'sess-old' });
  const approved = await ops.approve({ id: card.id, sessionId: 'sess-current' });
  assert.equal(approved.card.completed, true);
  assert.equal(approved.card.retroNote, null);
  assert.equal((await store.get(card.id)).retroNote.items[0].text, '先跑测试再验收');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].trigger, 'approve');
  assert.equal(calls[0].sessionId, 'sess-current');
  assert.equal(calls[0].card.id, card.id);
  assert.match(approved.message, /人工/);
});

test('revise and reject trigger retro generation with feedback and trigger names', async t => {
  const { store } = await makeStore(t);
  const calls = [];
  const { startSession } = starter();
  const ops = new TaskCardOperations({
    store,
    startSession,
    generateRetroNote: async args => {
      calls.push(args);
      return JSON.stringify({ items: [{ area: 'info', text: '先查需求来源' }] });
    },
  });
  const card = await store.create({ title: '返工卡', requirement: '做一个页面', sessionId: 'sess-old' });
  await store.complete(card.id, { summary: '已完成', sessionId: 'sess-old' });

  const revised = await ops.revise({ id: card.id, feedback: '按钮没反应', sessionId: 'sess-revise' });
  assert.equal(revised.card.retroNote.items[0].text, '先查需求来源');
  assert.equal(calls.at(-1).trigger, 'revise');
  assert.equal(calls.at(-1).feedback, '按钮没反应');
  assert.equal(calls.at(-1).sessionId, 'sess-revise');

  const rejected = await ops.reject({ id: card.id, feedback: '测试没跑', sessionId: revised.sessionId });
  assert.equal(rejected.card.retroNote.items[0].text, '先查需求来源');
  assert.equal(calls.at(-1).trigger, 'reject');
  assert.equal(calls.at(-1).feedback, '测试没跑');
  assert.equal(calls.at(-1).sessionId, revised.sessionId);
});

test('retro generation failures never block approve, revise or reject and leave retroNote unchanged', async t => {
  const { store } = await makeStore(t);
  const ops = new TaskCardOperations({
    store,
    startSession: starter().startSession,
    generateRetroNote: async () => {
      throw new Error('模型不可用');
    },
  });
  const card = await store.create({ title: '失败不阻塞', requirement: '做一个页面', sessionId: 'sess-old' });
  const approved = await ops.approve({ id: card.id });
  assert.equal(approved.card.completed, true);
  assert.equal(approved.card.retroNote, null);

  const revoked = await store.unapprove(card.id);
  assert.equal(revoked.completed, false);
  const rejected = await ops.reject({ id: card.id, feedback: '检查失败', sessionId: 'sess-old' });
  assert.equal(rejected.card.completed, false);
  assert.equal(rejected.card.retroNote, null);

  const revised = await ops.revise({ id: card.id, feedback: '再来一版', sessionId: 'sess-old' });
  assert.ok(revised.card);
  assert.equal(revised.card.retroNote, null);
});

test('retro failures also tolerate empty items, invalid JSON and store write errors', async t => {
  const { store } = await makeStore(t);
  let reply = { items: [] };
  const ops = new TaskCardOperations({
    store,
    startSession: starter().startSession,
    generateRetroNote: async () => reply,
  });
  const first = await store.create({ title: '空回顾', requirement: '做一个页面' });
  const empty = await ops.approve({ id: first.id });
  assert.equal(empty.card.retroNote, null);

  reply = 'not-json';
  const second = await store.create({ title: '坏 JSON', requirement: '做一个页面' });
  const badJson = await ops.approve({ id: second.id });
  assert.equal(badJson.card.retroNote, null);

  store.setRetroNote = async () => {
    throw new Error('磁盘写入失败');
  };
  reply = { items: [{ area: 'checks', text: '仍然不阻塞' }] };
  const third = await store.create({ title: '写失败', requirement: '做一个页面' });
  const writeFailed = await ops.approve({ id: third.id });
  assert.equal(writeFailed.card.completed, true);
  assert.equal(writeFailed.card.retroNote, null);
});
