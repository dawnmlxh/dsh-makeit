import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskCardStore } from '../lib/store.js';
import { TaskCardOperations } from '../lib/operations.js';
import { SessionPerceptor } from '../lib/perception.js';
import { createTaskCardsTool } from '../index.js';

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-integrity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TaskCardStore({ file: join(dir, 'cards.json'), ...options });
  const calls = [];
  const ops = new TaskCardOperations({
    store,
    startSession: async input => {
      calls.push(input);
      return { sessionId: 'run-' + calls.length };
    },
  });
  return { store, ops, calls };
}

test('an old session cannot replace evidence or reject an approved rework', async t => {
  const { store, ops } = await fixture(t);
  const { card, sessionId: first } = await ops.create({ requirement: '核对报表', requirementAcceptance: ['核对行数'], start: true });
  const { id } = card;
  const { sessionId: second } = await ops.revise({ id, feedback: '再检查一次' });
  const tool = createTaskCardsTool(ops);
  const send = (sessionId, args) => tool.execute({ id, ...args }, { agent: { session: { id: sessionId } } });
  const evidence = (sessionId, text) => send(sessionId, { action: 'evidence', itemId: 'a1', evidence: text });
  await assert.rejects(send(second, { action: 'complete', summary: '完成' }), /a1.*缺少证据/);
  assert.equal((await store.get(id)).machineVerified, false);
  await evidence(second, '4 行');
  await send(second, { action: 'complete', summary: '逐行复核' });
  await ops.setAcceptance({ id, itemId: 'a1', checked: true });
  const checked = await store.get(id);
  await assert.rejects(evidence(first, '3 行'), /最新关联会话/);
  await evidence(second, ' 4 行 ');
  assert.deepEqual(await store.get(id), checked);
  await evidence(second, '5 行');
  const changed = await store.get(id);
  assert.equal(changed.acceptanceItems[0].humanChecked, false);
  assert.equal(changed.acceptanceItems[0].humanCheckedAt, null);
  assert.equal(changed.machineVerified, false);
  await send(second, { action: 'complete', summary: '补录后复核共 5 行' });
  await ops.setAcceptance({ id, itemId: 'a1', checked: true });
  const approved = await ops.approve({ id });
  await assert.rejects(send(first, { action: 'reject', feedback: '旧版少了一行' }), /最新关联会话/);
  assert.deepEqual(await store.get(id), approved.card);
});

test('direct verification needs evidence for every item, manual override remains possible', async t => {
  const { store } = await fixture(t);
  const { id } = await store.create({ requirement: '页面', requirementAcceptance: ['能打开', '能保存'] });
  await store.setAcceptanceEvidence(id, 'a1', '打开正常');
  await assert.rejects(store.complete(id, { summary: '我完成了' }), /a2 缺少证据/);
  await store.setAcceptanceCheck(id, 'a1', true);
  await store.setAcceptanceCheck(id, 'a2', true);
  const manual = await store.approve(id);
  assert.equal(manual.overridden, true);
  assert.equal(manual.machineVerified, false);
});

test('a requirement edit invalidates all writers until a genuinely new session attaches', async t => {
  const { store, ops } = await fixture(t);
  const { card: { id }, sessionId } = await ops.create({ requirement: '旧版', start: true });
  await store.applyAcceptanceRules(id, [{ id: 'rule', text: '核对行数' }]);
  await ops.reject({ id, sessionId, feedback: '只针对旧版的反馈' });
  await ops.setAcceptanceEvidence({ id, sessionId, itemId: 'a1', evidence: '旧版有 3 行' });
  await ops.complete({ id, sessionId, summary: '旧报验' });
  await store.applyAutoCheck(id, { sessionId, seq: 8, status: 'evaluating' });
  await ops.update({ id, requirement: '新版' });
  const reloaded = new TaskCardStore({ file: store.file });
  const edited = await reloaded.get(id);
  assert.equal(edited.requiresNewSession, true);
  assert.deepEqual(edited.sessions, [sessionId]);
  assert.ok(edited.history.some(e => e.kind === 'submitted' && e.note === '旧报验'));
  assert.equal(edited.acceptanceItems[0].agentEvidence, '');
  for (const sid of [sessionId, undefined, 'another']) {
    await assert.rejects(ops.setAcceptanceEvidence({ id, sessionId: sid, itemId: 'a1', evidence: '4 行' }), /新会话/);
    await assert.rejects(ops.complete({ id, sessionId: sid, summary: '迟到' }), /新会话/);
    await assert.rejects(ops.reject({ id, sessionId: sid, feedback: '迟到' }), /新会话/);
  }
  await assert.rejects(reloaded.attachSession(id, { sessionId }), /新会话/);
  for (const status of ['complete', 'evaluating', 'error', 'skipped']) {
    assert.deepEqual(await reloaded.applyAutoCheck(id, { sessionId, seq: 8, status }), edited);
  }
  let reads = 0;
  await new SessionPerceptor({ store: reloaded, readSession: () => { reads++; } }).reconcile();
  assert.equal(reads, 0);
  const failed = new TaskCardOperations({ store, startSession: async () => { throw new Error('启动失败'); } });
  assert.equal((await failed.start(id)).card.requiresNewSession, true);
  const fresh = await ops.start(id);
  assert.equal(fresh.card.requiresNewSession, false);
  assert.doesNotMatch(fresh.prompt, /只针对旧版的反馈/);
  assert.deepEqual(fresh.card.sessions, [sessionId, fresh.sessionId]);
  await assert.rejects(ops.reject({ id, feedback: '无会话' }), /最新关联会话/);
  await ops.setAcceptanceEvidence({ id, sessionId: fresh.sessionId, itemId: 'a1', evidence: '4 行' });
  const result = await ops.complete({ id, sessionId: fresh.sessionId, summary: '新版报验' });
  assert.equal(result.card.autoCheck.status, 'pending');
  assert.equal(result.card.machineVerified, false);
});

test('signed summary and evidence survive current-session dissent and a late positive verdict', async t => {
  const { store, ops } = await fixture(t);
  const { id } = await store.create({ requirement: '核对', sessionId: 's', requirementAcceptance: ['行数'] });
  const input = { id, sessionId: 's' };
  await ops.setAcceptanceEvidence({ ...input, itemId: 'a1', evidence: '共 4 行' });
  await store.complete(id, { sessionId: 's', summary: '签收摘要' });
  await ops.setAcceptance({ id, itemId: 'a1', checked: true });
  await store.applyAutoCheck(id, { sessionId: 's', seq: 4, status: 'evaluating' });
  const { card: signed } = await ops.approve({ id });
  assert.deepEqual((await ops.complete({ ...input, summary: '新摘要' })).card, signed);
  assert.deepEqual(await store.applyAutoCheck(id, { sessionId: 's', seq: 4, status: 'complete', summary: '迟到' }), signed);
  const { card: dissent } = await ops.reject({ ...input, feedback: '应有 5 行' });
  assert.equal(dissent.history.at(-1).kind, 'agent_dissent');
  assert.deepEqual(dissent.history.slice(0, -1), signed.history);
  assert.deepEqual({ ...dissent, history: signed.history, revision: signed.revision, updatedAt: signed.updatedAt }, signed);
});

test('a changed requirement updates the default goal but preserves a customized goal', async t => {
  const { ops, calls } = await fixture(t);
  for (const directiveText of ['', '导出 CSV', '保留已有格式']) {
    const { card } = await ops.create({ requirement: '导出 CSV', directiveMode: 'goal', directiveText });
    // 即使需求曾与自定义目标一致，也不能因此把它永久切换为自动模式。
    await ops.update({ id: card.id, requirement: '保留已有格式' });
    await ops.update({ id: card.id, requirement: '生成 PDF' });
    await ops.start(card.id);
    assert.equal(calls.at(-1).directiveText, directiveText === '保留已有格式' ? directiveText : '生成 PDF');
  }
});

const plan = ['导入', '汇总'].map(title => ({ title, deliverable: title + '页', acceptance: title + '可用' }));
test('a split is atomic even if allocating a later child fails', async t => {
  const ids = ['parent', 'one'];
  const { store, ops } = await fixture(t, { idFactory: () => ids.shift() || 'one' });
  const { id } = await store.create({ requirement: '制作报表' });
  const before = await readFile(store.file, 'utf8');
  await assert.rejects(ops.split(id, plan), /无法生成唯一/);
  assert.equal(await readFile(store.file, 'utf8'), before);
});

test('two instances confirm one split, retrying reuses IDs and does not count rule hits twice', async t => {
  const { store } = await fixture(t);
  const { id } = await store.create({ requirement: '制作报表' });
  const hits = [];
  const evolution = {
    listRules: async () => [{ id: 'r1', enforce: 'acceptance', status: 'active', text: '验收部署' }],
    recordRuleHit: async id => hits.push(id),
  };
  const a = new TaskCardOperations({ store, evolution });
  const b = new TaskCardOperations({ store: new TaskCardStore({ file: store.file }), evolution });
  const [left, right] = await Promise.all([a.split(id, plan), b.split(id, plan)]);
  assert.deepEqual(left, right);
  assert.deepEqual(left.map(c => c.stepIndex), [1, 2]);
  for (const [index, card] of left.entries()) {
    assert.deepEqual(card.requirementAcceptance, [plan[index].acceptance]);
    assert.deepEqual(card.acceptanceItems.map(item => [item.source, item.text]),
      [['requirement', plan[index].acceptance], ['rule', '验收部署']]);
  }
  assert.deepEqual(hits, ['r1', 'r1']);
  assert.equal((await store.list()).length, 3);
  await assert.rejects(a.split(id, plan.slice(1)), /已经拆分/);
  await store.delete(left[0].id);
  await assert.rejects(a.split(id, plan), /回收站/);
  assert.equal((await store.list({ includeDeleted: true })).length, 3);
});

test('nested start and rework obey ancestors even when an earlier step is reopened', async t => {
  const { store, ops, calls } = await fixture(t);
  const { id } = await store.create({ requirement: '制作报表' });
  const [first, second] = await ops.split(id, plan);
  const [nested] = await ops.split(second.id, plan);
  await assert.rejects(ops.start(nested.id), /第 1 步还没完成/);
  assert.equal(calls.length, 0);
  await assert.rejects(ops.approve({ id: first.id }), /验收点未勾选/);
  await ops.setAcceptance({ id: first.id, itemId: 'a1', checked: true });
  await ops.approve({ id: first.id });
  await ops.start(nested.id);
  await ops.unapprove({ id: first.id });
  await assert.rejects(ops.revise({ id: nested.id, feedback: '修改' }), /第 1 步还没完成/);
  assert.equal(calls.length, 1);
  assert.equal((await store.get(nested.id)).rejectedCount, 0);
});

test('approval returns before the retrospective and a later approval wins even at the same timestamp', { timeout: 4000 }, async t => {
  const { store } = await fixture(t, { now: () => 1234 });
  const { id } = await store.create({ requirement: '制作报表' });
  const first = Promise.withResolvers();
  const staleFinished = Promise.withResolvers();
  const apply = store.setRetroNote.bind(store);
  store.setRetroNote = async (id, note, options) => {
    const card = await apply(id, note, options);
    if (note.items[0].text === '旧回顾') staleFinished.resolve();
    return card;
  };
  let count = 0;
  const ops = new TaskCardOperations({
    store,
    generateRetroNote: async () => ++count === 1 ? first.promise : { items: [{ area: 'checks', text: '新回顾' }] },
  });
  await ops.approve({ id });
  await ops.unapprove({ id });
  await ops.approve({ id });
  assert.equal((await store.get(id)).retroNote.items[0].text, '新回顾');
  first.resolve({ items: [{ area: 'checks', text: '旧回顾' }] });
  await staleFinished.promise;
  assert.equal((await store.get(id)).retroNote.items[0].text, '新回顾');
});
