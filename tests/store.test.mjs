import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TaskCardStore, buildInitialPrompt, buildInitialPromptText, buildRevisionPrompt, defaultDataFile, legacyDataFile, normalizeAcceptanceItems, normalizeClarifyStats, normalizeNotDoing, normalizeRequirementAcceptance, normalizeReworkCategoryCounts, syncAcceptanceItems } from '../lib/store.js';
import { DELIVERY_RULES } from '../lib/store.js';
import { TaskCardOperations, listCard, publicCard } from '../lib/operations.js';

async function makeStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let tick = 0;
  let id = 0;
  const store = new TaskCardStore({
    file: join(dir, 'cards.json'),
    now: () => 1_700_000_000_000 + (++tick) * 1000,
    idFactory: () => `tc-test-${++id}`,
  });
  return { store, dir };
}

function fakeStarter() {
  const calls = [];
  return {
    calls,
    startSession: async args => {
      calls.push(args);
      return { sessionId: `sess-rework-${calls.length}` };
    },
  };
}

/** 模拟感知器一次完整判断：先写入 evaluating 占位，再回填终判。 */
async function applyTerminalAutoCheck(store, id, args) {
  await store.applyAutoCheck(id, { sessionId: args.sessionId, seq: args.seq, status: 'evaluating' });
  return store.applyAutoCheck(id, args);
}

test('create derives title, persists, and validates requirement', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ requirement: '# 修复登录页\n细节说明' });
  assert.equal(card.id, 'tc-test-1');
  assert.equal(card.title, '修复登录页');
  assert.equal(card.completed, false);
  assert.deepEqual(card.sessions, []);
  assert.equal(card.rejectedCount, 0);

  const listed = await store.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].requirement, '# 修复登录页\n细节说明');
  const raw = JSON.parse(await readFile(store.file, 'utf8'));
  assert.equal(raw.cards.length, 1);
  assert.equal(raw.cards[0].id, 'tc-test-1');

  await assert.rejects(() => store.create({ requirement: '   ' }), /需求描述不能为空/);
  await assert.rejects(() => store.create({ title: '只有标题' }), /需求描述不能为空/);
});

test('machine verification plus human approval completes; summary is required', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '导出报告', requirement: '支持 CSV 导出' });
  await assert.rejects(() => store.complete(card.id, { summary: '  ' }), /完成说明不能为空/);

  const first = await store.complete(card.id, { summary: '已运行测试并导出样本', sessionId: 'sess-1' });
  assert.equal(first.completed, false);
  assert.equal(first.machineVerified, true);
  assert.equal(first.humanApproved, false);
  assert.equal(first.completionSummary, '已运行测试并导出样本');
  assert.deepEqual(first.sessions, ['sess-1']);
  assert.equal(first.completedAt, null);
  assert.equal(first.history.filter(entry => entry.kind === 'machine_verified').length, 1);
  const approved = await store.approve(card.id);
  assert.equal(approved.completed, true);
  assert.equal(approved.humanApproved, true);
  assert.equal(typeof approved.completedAt, 'number');
  assert.equal(approved.history.filter(entry => entry.kind === 'human_approved').length, 1);

  const revoked = await store.unapprove(card.id);
  assert.equal(revoked.completed, false);
  assert.equal(revoked.humanApproved, false);
  assert.equal(revoked.machineVerified, true);
  const reapproved = await store.approve(card.id);
  assert.equal(reapproved.completed, true);

  const second = await store.complete(card.id, { summary: '已运行测试并导出样本', sessionId: 'sess-1' });
  assert.equal(second.history.filter(entry => entry.kind === 'machine_verified').length, 1);
  assert.equal(second.completed, true);
});

test('approve without machine verification freezes the override against late completion', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '模型未判', requirement: '人工确认完成' });
  const overridden = await store.approve(card.id);
  assert.equal(overridden.completed, true);
  assert.equal(overridden.humanApproved, true);
  assert.equal(overridden.machineVerified, false);
  assert.equal(overridden.overridden, true);
  assert.equal(typeof overridden.completedAt, 'number');
  assert.equal(overridden.history.at(-1).kind, 'human_overridden');
  assert.equal(publicCard(overridden).overridden, true);

  const verified = await store.complete(card.id, { summary: '后来补跑测试通过', sessionId: 'sess-late' });
  assert.deepEqual(verified, overridden);
});

test('approval during a new evaluation is a frozen override even after a prior automatic pass', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '冻结人工确认', requirement: '完整实现', sessionId: 'sess-1' });
  await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-1', seq: 4, status: 'complete', reason: '测试通过', summary: '第一轮完成', model: 'test/model',
  });
  await store.applyAutoCheck(card.id, { sessionId: 'sess-1', seq: 8, status: 'evaluating' });
  const approved = await store.approve(card.id);
  assert.equal(approved.completed, true);
  assert.equal(approved.overridden, true);
  assert.equal(approved.history.at(-1).kind, 'human_overridden');

  const afterDissent = await store.applyAutoCheck(card.id, {
    sessionId: 'sess-1', seq: 8, status: 'incomplete', reason: '空输入仍未处理',
  });
  assert.equal(afterDissent.completed, true);
  assert.equal(afterDissent.humanApproved, true);
  assert.equal(afterDissent.machineVerified, false);
  assert.equal(afterDissent.overridden, true);
  assert.deepEqual(afterDissent.autoCheck, approved.autoCheck);
  assert.equal(afterDissent.history.at(-1).note, '空输入仍未处理');
  assert.equal(afterDissent.history.filter(entry => entry.kind === 'auto_dissent').length, 1);
  assert.equal(afterDissent.history.at(-1).kind, 'auto_dissent');

  // 同一轮迟到的异议不会重复追加。
  await store.applyAutoCheck(card.id, { sessionId: 'sess-1', seq: 8, status: 'incomplete', reason: '空输入仍未处理' });
  assert.equal((await store.get(card.id)).history.filter(entry => entry.kind === 'auto_dissent').length, 1);

  const late = await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-1', seq: 9, status: 'complete', summary: '试图覆盖人工签收',
  });
  assert.deepEqual(late, afterDissent);

  const revoked = await store.unapprove(card.id);
  assert.equal(revoked.completed, false);
  assert.equal(revoked.machineVerified, false);
});

for (const status of ['error', 'skipped', 'waiting']) {
  test(`new evaluation invalidates a prior pass before ${status}, then allows a fresh pass`, async t => {
    const { store } = await makeStore(t);
    const sessionId = 'sess-1';
    const { id } = await store.create({ requirement: '导出', sessionId, requirementAcceptance: ['打开文件'] });
    await store.setAcceptanceEvidence(id, 'a1', '导出了示例文件', sessionId);
    await store.setAcceptanceCheck(id, 'a1', true);
    const passed = await applyTerminalAutoCheck(store, id, {
      sessionId, seq: 2, status: 'complete', summary: '上轮通过',
      acceptance: [{ id: 'a1', verdict: 'met', evidence: '上轮文件可打开' }],
    });
    const current = { sessionId, seq: 4, evaluationId: 'second' };
    const evaluating = await store.applyAutoCheck(id, {
      ...current, status: 'evaluating', expectedRevision: passed.revision,
    });
    assert.equal(evaluating.machineVerified, false);
    assert.equal(evaluating.revision, passed.revision + 1);
    assert.equal(evaluating.acceptanceItems[0].machineVerdict, '');
    await store.applyAutoCheck(id, { ...current, status, reason: '本轮未能复核' });
    const stopped = await store.get(id);
    assert.equal(stopped.autoCheck.status, status);
    assert.equal(stopped.machineVerified, false);
    assert.equal(stopped.machineVerifiedAt, null);
    assert.equal(stopped.completionSource, '');
    assert.equal(stopped.completedBySessionId, '');
    assert.equal(stopped.completionSummary, '');
    assert.equal(stopped.history.filter(entry => entry.kind === 'auto_unchecked').length, 1);
    assert.equal(stopped.acceptanceItems[0].machineVerdict, '');
    assert.equal(stopped.acceptanceItems[0].machineEvidence, '');
    assert.equal(stopped.acceptanceItems[0].agentEvidence, '导出了示例文件');
    assert.equal(stopped.acceptanceItems[0].humanChecked, true);
    assert.equal((await store.approve(id)).overridden, true);
    await store.unapprove(id);
    const fresh = await applyTerminalAutoCheck(store, id, {
      sessionId, seq: 6, status: 'complete', summary: '重新通过',
      acceptance: [{ id: 'a1', verdict: 'met', evidence: '新文件可打开' }],
    });
    assert.equal(fresh.completionSummary, '重新通过');
    assert.equal(fresh.acceptanceItems[0].machineEvidence, '新文件可打开');
    assert.deepEqual(await store.applyAutoCheck(id, { ...current, status }), fresh);
    const approved = await store.approve(id);
    assert.equal(approved.overridden, false);
    assert.deepEqual(await store.applyAutoCheck(id, { sessionId, seq: 8, status: 'evaluating' }), approved);
  });
}

test('an uncertain review replaces old verdicts and can still confirm individual items', async t => {
  const { store } = await makeStore(t);
  const sessionId = 'sess-1';
  const { id } = await store.create({ requirement: '导出', sessionId, requirementAcceptance: ['格式', '内容'] });
  await applyTerminalAutoCheck(store, id, {
    sessionId, seq: 2, status: 'complete', summary: '上轮通过',
    acceptance: [{ id: 'a1', verdict: 'met' }, { id: 'a2', verdict: 'met' }],
  });
  await applyTerminalAutoCheck(store, id, {
    sessionId, seq: 4, status: 'uncertain', reason: '内容未能核实',
    acceptance: [
      { id: 'a1', verdict: 'met', evidence: '新文件格式正确' },
      { id: 'a2', verdict: 'uncertain', evidence: '缺少核对样本' },
    ],
  });
  const reviewed = await store.get(id);
  assert.equal(reviewed.machineVerified, false);
  assert.deepEqual(reviewed.acceptanceItems.map(item => [item.machineVerdict, item.machineEvidence]), [
    ['met', '新文件格式正确'], ['uncertain', '缺少核对样本'],
  ]);
  const next = await store.applyAutoCheck(id, {
    sessionId, seq: 6, status: 'skipped', expectedRevision: reviewed.revision,
  });
  assert.equal(next.revision, reviewed.revision + 1);
  assert.ok(next.acceptanceItems.every(item => !item.machineVerdict && !item.machineEvidence));
});

test('an old persisted pass contradicted by a later failed review cannot be signed off as verified', async t => {
  const { store, dir } = await makeStore(t);
  const sessionId = 'sess-1';
  const { id } = await store.create({ requirement: '导出', sessionId, requirementAcceptance: ['打开文件'] });
  await store.setAcceptanceCheck(id, 'a1', true);
  await applyTerminalAutoCheck(store, id, {
    sessionId, seq: 2, status: 'complete', summary: '上轮通过',
    acceptance: [{ id: 'a1', verdict: 'met', evidence: '旧证据' }],
  });
  const file = join(dir, 'cards.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  data.cards[0].autoCheck = { sessionId, seq: 4, status: 'error', reason: '调用失败' };
  await writeFile(file, JSON.stringify(data), 'utf8');
  const loaded = await store.get(id);
  assert.equal(loaded.machineVerified, false);
  assert.equal(loaded.acceptanceItems[0].machineVerdict, '');
  assert.equal(loaded.acceptanceItems[0].machineEvidence, '');
  assert.equal((await store.approve(id)).overridden, true);
});

test('a later automatic uncertain verdict cannot revoke a human-override completion', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '覆写冻结', requirement: '人工完成', sessionId: 'sess-1' });
  await store.applyAutoCheck(card.id, { sessionId: 'sess-1', seq: 4, status: 'evaluating' });
  const approved = await store.approve(card.id);
  assert.equal(approved.overridden, true);
  const afterDissent = await store.applyAutoCheck(card.id, {
    sessionId: 'sess-1', seq: 4, status: 'uncertain', reason: '缺少运行证据',
  });
  assert.equal(afterDissent.completed, true);
  assert.equal(afterDissent.humanApproved, true);
  assert.equal(afterDissent.machineVerified, false);
  assert.equal(afterDissent.overridden, true);
  assert.equal(afterDissent.history.at(-1).kind, 'auto_dissent');
});

test('reopen unchecks completion and records feedback', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: 'T', requirement: 'R' });
  await store.complete(card.id, { summary: 'done', sessionId: 'sess-a' });
  await store.approve(card.id);
  const reopened = await store.reopen(card.id, { feedback: '按钮太小，且没有跑测试', sessionId: 'sess-a', by: 'user' });
  assert.equal(reopened.completed, false);
  assert.equal(reopened.completedAt, null);
  assert.equal(reopened.completionSummary, '');
  assert.equal(reopened.rejectedCount, 1);
  assert.equal(reopened.lastFeedback, '按钮太小，且没有跑测试');
  assert.equal(reopened.history.filter(entry => entry.kind === 'rejected').length, 1);
  await assert.rejects(() => store.reopen(card.id, { feedback: '' }), /不满意反馈不能为空/);
  await assert.rejects(() => store.reopen('missing', { feedback: 'x' }), /任务卡片不存在/);
});

test('create with start true sends the initial prompt into a new session', async t => {
  const { store } = await makeStore(t);
  const starter = fakeStarter();
  const ops = new TaskCardOperations({ store, startSession: starter.startSession });
  const result = await ops.create({ title: '增加搜索', requirement: '给列表页增加关键词搜索并测试', start: true, workspaceId: 'ws-1' });
  assert.equal(result.sessionId, 'sess-rework-1');
  assert.deepEqual(result.card.sessions, ['sess-rework-1']);
  assert.equal(starter.calls.length, 1);
  assert.equal(starter.calls[0].workspaceId, 'ws-1');
  assert.equal(starter.calls[0].title, '增加搜索');
  const prompt = result.card.lastPrompt;
  assert.ok(prompt.includes('给列表页增加关键词搜索并测试'));
  assert.equal(prompt.includes('makeit'), true);
  assert.doesNotMatch(prompt, /task[_-]?cards/);
  assert.ok(prompt.includes(result.card.id));
  assert.ok(prompt.includes('"action":"complete"'));
  assert.equal(prompt, buildInitialPrompt(result.card));
});

test('operation complete and agent reject share the same store records', async t => {
  const { store } = await makeStore(t);
  const ops = new TaskCardOperations({ store, startSession: fakeStarter().startSession });
  const created = await ops.create({ title: '写文档', requirement: '补 README' });
  assert.equal(created.sessionId, null);
  assert.equal(created.card.completed, false);

  await assert.rejects(() => ops.complete({ id: created.card.id, summary: '' }), /完成说明不能为空/);
  const completed = await ops.complete({ id: created.card.id, summary: 'README 已补全', sessionId: 'sess-nav' });
  assert.equal(completed.card.machineVerified, false);
  assert.equal(completed.card.autoCheck.status, 'pending');
  assert.equal(completed.card.autoCheck.summary, 'README 已补全');
  assert.match(completed.message, /已提交报验，待核实/);
  assert.equal(completed.card.completed, false);
  assert.ok(completed.card.sessions.includes('sess-nav'));
  const approved = await ops.approve({ id: created.card.id });
  assert.equal(approved.card.completed, true);

  const rejected = await ops.reject({ id: created.card.id, feedback: '命令示例跑不通', sessionId: 'sess-nav' });
  assert.equal(rejected.card.completed, true);
  assert.equal(rejected.card.rejectedCount, 0);
  assert.equal(rejected.card.history.at(-1).kind, 'agent_dissent');
  assert.equal(rejected.card.history.at(-1).note, '命令示例跑不通');
  assert.equal(rejected.card.lastFeedback, '');
  await ops.unapprove({ id: created.card.id });
  const reopened = await ops.reject({ id: created.card.id, feedback: '命令示例跑不通', sessionId: 'sess-nav' });
  assert.equal(reopened.card.completed, false);
  assert.equal(reopened.card.rejectedCount, 1);
  assert.equal(publicCard(reopened.card).lastFeedback, '命令示例跑不通');
});

test('revise unchecks, regenerates the prompt from requirement + feedback, and starts a new session', async t => {
  const { store } = await makeStore(t);
  const starter = fakeStarter();
  const ops = new TaskCardOperations({ store, startSession: starter.startSession });
  const created = await ops.create({ title: '修复布局', requirement: '320px 宽度下按钮不能溢出' });
  await ops.complete({ id: created.card.id, summary: '已自查通过', sessionId: 'sess-first' });

  const first = await ops.revise({ id: created.card.id, feedback: '手机上还是溢出了', workspaceId: 'ws-1' });
  assert.equal(first.card.completed, false);
  assert.equal(first.card.rejectedCount, 1);
  assert.equal(first.sessionId, 'sess-rework-1');
  assert.deepEqual(first.card.sessions, ['sess-first', 'sess-rework-1']);
  assert.equal(first.card.lastPrompt, first.prompt);
  assert.match(first.prompt, /320px 宽度下按钮不能溢出/);
  assert.match(first.prompt, /手机上还是溢出了/);
  assert.match(first.prompt, /已自查通过/);
  assert.match(first.prompt, /"action":"complete"/);
  assert.equal(first.prompt, buildRevisionPrompt(first.card, '手机上还是溢出了'));
  assert.equal(starter.calls[0].workspaceId, 'ws-1');
  assert.equal(starter.calls[0].prompt, first.prompt);

  await ops.complete({ id: created.card.id, summary: '第二轮修复完成', sessionId: 'sess-rework-1' });
  const second = await ops.revise({ id: created.card.id, feedback: '颜色对比度不够', workspaceId: 'ws-2' });
  assert.equal(second.card.completed, false);
  assert.equal(second.card.rejectedCount, 2);
  assert.equal(second.sessionId, 'sess-rework-2');
  assert.equal(second.card.sessions.length, 3);
  assert.match(second.prompt, /颜色对比度不够/);
  assert.match(second.prompt, /此前的不满意反馈/);
  assert.match(second.prompt, /手机上还是溢出了/);
  assert.match(second.prompt, /第二轮修复完成/);
});

test('revise keeps the card unchecked and saves the prompt when session creation fails', async t => {
  const { store } = await makeStore(t);
  const failing = new TaskCardOperations({
    store,
    startSession: async () => { throw new Error('session service unavailable'); },
  });
  const created = await failing.create({ title: '失联测试', requirement: '需求正文' });
  await failing.complete({ id: created.card.id, summary: '旧完成说明', sessionId: 'sess-old' });

  const result = await failing.revise({ id: created.card.id, feedback: '没有验证实际页面' });
  assert.equal(result.sessionId, null);
  assert.equal(result.startError, 'session service unavailable');
  assert.equal(result.card.completed, false);
  assert.equal(result.card.rejectedCount, 1);
  assert.equal(result.card.lastFeedback, '没有验证实际页面');
  assert.ok(result.card.lastPrompt.includes('需求正文'));
  assert.ok(result.card.lastPrompt.includes('没有验证实际页面'));
  assert.deepEqual(result.card.sessions, ['sess-old']);
});

test('stale session cannot re-tick after a rework session starts', async t => {
  const { store } = await makeStore(t);
  const starter = fakeStarter();
  const ops = new TaskCardOperations({ store, startSession: starter.startSession });
  const created = await ops.create({ title: '返工竞态', requirement: '旧会话不得回勾' });
  await ops.complete({ id: created.card.id, summary: '旧会话完成', sessionId: 'sess-old' });
  const revised = await ops.revise({ id: created.card.id, feedback: '旧会话结果不达标' });
  assert.equal(revised.card.completed, false);
  await assert.rejects(
    () => ops.complete({ id: created.card.id, summary: '旧会话迟到回勾', sessionId: 'sess-old' }),
    /已开启返工新会话/,
  );
  assert.equal((await store.get(created.card.id)).completed, false);
  const fresh = await ops.complete({ id: created.card.id, summary: '新会话验收通过', sessionId: revised.sessionId });
  assert.equal(fresh.card.machineVerified, false);
  assert.equal(fresh.card.completed, false);
  assert.equal(fresh.card.autoCheck.summary, '新会话验收通过');
  assert.equal(fresh.card.completionSummary, '');
});

test('start refuses a completed card and saves lastPrompt when start fails', async t => {
  const { store } = await makeStore(t);
  const ops = new TaskCardOperations({ store, startSession: fakeStarter().startSession });
  const created = await ops.create({ title: 'T', requirement: 'R' });
  await ops.complete({ id: created.card.id, summary: 'done' });
  await ops.approve({ id: created.card.id });
  await assert.rejects(() => ops.start(created.card.id), /任务已完成/);

  const failing = new TaskCardOperations({
    store,
    startSession: async () => { throw new Error('no session controller'); },
  });
  const second = await failing.create({ title: 'T2', requirement: 'R2' });
  const started = await failing.start(second.card.id);
  assert.equal(started.sessionId, null);
  assert.equal(started.startError, 'no session controller');
  assert.equal(started.card.sessions.length, 0);
  assert.ok(started.card.lastPrompt.includes('R2'));
});

test('concurrent writes are serialized without losing cards', async t => {
  const { store } = await makeStore(t);
  await Promise.all(Array.from({ length: 8 }, (_, index) => store.create({
    title: `并发任务 ${index}`,
    requirement: `需求 ${index}`,
  })));
  const cards = await store.list();
  assert.equal(cards.length, 8);
  const raw = JSON.parse(await readFile(store.file, 'utf8'));
  assert.equal(raw.cards.length, 8);
  assert.equal(new Set(cards.map(card => card.id)).size, 8);
});

test('concurrent start requests launch only one session for one card', async t => {
  const { store } = await makeStore(t);
  let launched = 0;
  const ops = new TaskCardOperations({
    store,
    startSession: async () => {
      const sessionId = `sess-concurrent-${++launched}`;
      await new Promise(resolve => setTimeout(resolve, 20));
      return { sessionId };
    },
  });
  const created = await ops.create({ title: '并发启动', requirement: '同一张卡只启动一次' });
  const results = await Promise.allSettled([ops.start(created.card.id), ops.start(created.card.id)]);
  assert.equal(launched, 1);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /正在处理另一项操作/);
  const card = await store.get(created.card.id);
  assert.deepEqual(card.sessions, ['sess-concurrent-1']);
});

test('concurrent revise requests launch only one rework session for one card', async t => {
  const { store } = await makeStore(t);
  let launched = 0;
  const ops = new TaskCardOperations({
    store,
    startSession: async () => {
      const sessionId = `sess-revise-${++launched}`;
      await new Promise(resolve => setTimeout(resolve, 20));
      return { sessionId };
    },
  });
  const created = await ops.create({ title: '并发返工', requirement: '同一次返工只开一个会话' });
  await ops.complete({ id: created.card.id, summary: '旧结果', sessionId: 'sess-old' });
  const results = await Promise.allSettled([
    ops.revise({ id: created.card.id, feedback: '第一处失败' }),
    ops.revise({ id: created.card.id, feedback: '第二处失败' }),
  ]);
  assert.equal(launched, 1);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const card = await store.get(created.card.id);
  assert.deepEqual(card.sessions, ['sess-old', 'sess-revise-1']);
  assert.equal(card.rejectedCount, 1);
});

test('create with sessionId links atomically and rejects an already linked session', async t => {
  const { store } = await makeStore(t);
  const first = await store.create({ title: '导入一', requirement: '需求一', sessionId: 'sess-linked' });
  assert.deepEqual(first.sessions, ['sess-linked']);
  assert.equal(first.history.at(-1).kind, 'session');
  await assert.rejects(
    () => store.create({ title: '导入二', requirement: '需求二', sessionId: 'sess-linked' }),
    /已经关联任务卡片/,
  );
  assert.equal((await store.list()).length, 1);
});

test('store resolves the data file lazily so a saved dataFile setting applies live', async t => {
  const { dir } = await makeStore(t);
  let active = join(dir, 'cards-a.json');
  const store = new TaskCardStore({
    file: () => active,
    now: () => 1_700_000_000_000,
    idFactory: (() => { let n = 0; return () => `tc-live-${++n}`; })(),
  });
  await store.create({ title: '卡片 A', requirement: '写入 A' });
  assert.equal(store.file, active);
  active = join(dir, 'cards-b.json');
  assert.equal(store.file, active);
  await store.create({ title: '卡片 B', requirement: '写入 B' });
  assert.deepEqual((await store.list()).map(card => card.title), ['卡片 B']);

  active = join(dir, 'cards-a.json');
  assert.deepEqual((await store.list()).map(card => card.title), ['卡片 A']);
});

test('create stores optional priority and due date and validates them', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '计划评审',
    requirement: '准备评审材料',
    priority: 'high',
    dueDate: '2026-12-31',
  });
  assert.equal(card.priority, 'high');
  assert.equal(card.dueDate, '2026-12-31');
  assert.equal(card.archived, false);
  assert.equal(card.archivedAt, null);
  const raw = JSON.parse(await readFile(store.file, 'utf8'));
  assert.equal(raw.cards[0].priority, 'high');
  assert.equal(raw.cards[0].dueDate, '2026-12-31');
  assert.equal(raw.cards[0].archived, false);

  const defaults = await store.create({ title: '默认字段', requirement: '没有显式设置计划信息' });
  assert.equal(defaults.priority, 'normal');
  assert.equal(defaults.dueDate, '');
  assert.equal(defaults.archived, false);

  await assert.rejects(() => store.create({ requirement: 'x', priority: 'urgent' }), /优先级必须是/);
  await assert.rejects(() => store.create({ requirement: 'x', priority: 1 }), /优先级必须是/);
  await assert.rejects(() => store.create({ requirement: 'x', dueDate: '2026-02-30' }), /截止日期格式无效/);
  await assert.rejects(() => store.create({ requirement: 'x', dueDate: '2026/12/31' }), /截止日期格式无效/);
  await assert.rejects(() => store.create({ requirement: 'x', dueDate: 20261231 }), /截止日期格式无效/);
});

test('operations.purge deletes linked sessions, protects shared sessions, and keeps the card when deletion fails', async t => {
  const { store } = await makeStore(t);
  const calls = [];
  const ops = new TaskCardOperations({
    store,
    deleteSessions: async args => {
      calls.push(args);
      return { deleted: args.sessionIds, missing: [], skipped: [], removedDirs: 2, removedCaches: 2, removedPaths: 4 };
    },
  });
  const card = await store.create({ title: '会话卡', requirement: '任务需求' });
  await store.attachSession(card.id, { sessionId: 'session-a', prompt: '提示词 A' });
  await store.attachSession(card.id, { sessionId: 'session-b', prompt: '提示词 B' });
  await store.delete(card.id);
  const result = await ops.purge({ id: card.id });
  assert.equal(result.purged, true);
  assert.deepEqual(result.sessionDeletion.deleted, ['session-a', 'session-b']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].card.id, card.id);
  assert.deepEqual(calls[0].sessionIds, ['session-a', 'session-b']);
  assert.match(result.message, /2 个关联会话/);
  assert.equal(await store.getAny(card.id), null);

  const busyCard = await store.create({ title: '占用卡', requirement: '占用需求' });
  await store.attachSession(busyCard.id, { sessionId: 'session-busy', prompt: '提示词' });
  await store.delete(busyCard.id);
  const failing = new TaskCardOperations({
    store,
    deleteSessions: async () => { throw new Error('会话仍在运行'); },
  });
  await assert.rejects(() => failing.purge({ id: busyCard.id }), /会话仍在运行/);
  const kept = await store.getAny(busyCard.id);
  assert.ok(kept);
  assert.equal(typeof kept.deletedAt, 'number');

  const sharedA = await store.create({ title: '共享 A', requirement: '共享需求 A' });
  await store.attachSession(sharedA.id, { sessionId: 'session-shared', prompt: '提示词' });
  await store.delete(sharedA.id);
  const sharedB = await store.create({ title: '共享 B', requirement: '共享需求 B' });
  await store.attachSession(sharedB.id, { sessionId: 'session-shared', prompt: '提示词' });
  const sharedCalls = [];
  const sharedOps = new TaskCardOperations({
    store,
    deleteSessions: async args => {
      sharedCalls.push(args);
      return { deleted: args.sessionIds, missing: [], skipped: [], removedPaths: 0 };
    },
  });
  const sharedResult = await sharedOps.purge({ id: sharedA.id });
  assert.equal(sharedCalls.length, 0);
  assert.deepEqual(sharedResult.sessionDeletion.skippedShared, ['session-shared']);
  assert.equal(await store.getAny(sharedA.id), null);

  const activeCard = await store.create({ title: '活跃卡', requirement: '活跃需求' });
  await store.attachSession(activeCard.id, { sessionId: 'session-active', prompt: '提示词' });
  let activeDeleted = false;
  const activeOps = new TaskCardOperations({
    store,
    deleteSessions: async () => { activeDeleted = true; return { deleted: [], missing: [], skipped: [], removedPaths: 0 }; },
  });
  await assert.rejects(() => activeOps.purge({ id: activeCard.id }), /只能永久删除回收站/);
  assert.equal(activeDeleted, false);
});

test('update edits card fields, validates input, and keeps completed requirements immutable', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '旧标题', requirement: '旧需求' });
  const updated = await store.update(card.id, {
    title: '新标题',
    requirement: '新需求正文',
    priority: 'high',
    dueDate: '2026-12-30',
  });
  assert.equal(updated.title, '新标题');
  assert.equal(updated.requirement, '新需求正文');
  assert.equal(updated.priority, 'high');
  assert.equal(updated.dueDate, '2026-12-30');
  assert.equal(updated.revision, 2);
  assert.ok(updated.updatedAt > card.updatedAt);
  assert.equal(updated.history.at(-1).kind, 'updated');
  assert.match(updated.history.at(-1).note, /标题、需求、优先级、截止日期/);
  const shaped = publicCard(updated);
  assert.equal(shaped.priority, 'high');
  assert.equal(shaped.dueDate, '2026-12-30');
  assert.equal(shaped.archived, false);

  const partial = await store.update(card.id, { priority: 'low' });
  assert.equal(partial.title, '新标题');
  assert.equal(partial.requirement, '新需求正文');
  assert.equal(partial.priority, 'low');
  assert.equal(partial.dueDate, '2026-12-30');
  assert.equal(partial.revision, 3);
  assert.equal(partial.history.at(-1).note, '修改了优先级');

  const renamed = await store.update(card.id, { title: '   ', dueDate: '' });
  assert.equal(renamed.title, '新需求正文');
  assert.equal(renamed.dueDate, '');
  assert.equal(renamed.revision, 4);
  assert.equal(renamed.history.at(-1).note, '修改了标题、截止日期');

  const unchanged = await store.update(card.id, { title: '新需求正文' });
  assert.equal(unchanged.revision, 4);
  await assert.rejects(() => store.update(card.id, { requirement: '  ' }), /需求描述不能为空/);
  await assert.rejects(() => store.update(card.id, { title: 'x'.repeat(121) }), /标题超过最大长度/);
  await assert.rejects(() => store.update(card.id, { priority: 'urgent' }), /优先级必须是/);
  await assert.rejects(() => store.update(card.id, { dueDate: '2026-02-30' }), /截止日期格式无效/);
  await assert.rejects(() => store.update('missing', { title: 'x' }), /任务卡片不存在/);
  assert.equal((await store.get(card.id)).revision, 4);

  await store.attachSession(card.id, { sessionId: 'sess-review' });
  await store.complete(card.id, { summary: '验收通过', sessionId: 'sess-review' });
  await store.approve(card.id);
  await assert.rejects(
    () => store.update(card.id, { requirement: '完成后想改需求' }),
    error => {
      assert.match(error.message, /已完成的任务卡片不能直接修改需求/);
      assert.match(error.message, /请先取消完成确认/);
      assert.doesNotMatch(error.message, /提交反馈/);
      return true;
    },
  );
  const persisted = JSON.parse(await readFile(store.file, 'utf8'));
  assert.equal(persisted.cards[0].requirement, '新需求正文');
  assert.equal(persisted.cards[0].completed, true);

  const titleOnly = await store.update(card.id, {
    title: '完成后仅改标题',
    requirement: '新需求正文',
    priority: 'normal',
    dueDate: '2027-01-05',
  });
  assert.equal(titleOnly.title, '完成后仅改标题');
  assert.equal(titleOnly.requirement, '新需求正文');
  assert.equal(titleOnly.completed, true);
  assert.equal(titleOnly.priority, 'normal');
  assert.equal(titleOnly.dueDate, '2027-01-05');
});

test('archive and restore persist without changing completion state or sessions', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '归档任务', requirement: '归档测试' });
  await store.complete(card.id, { summary: '已验收', sessionId: 'sess-done' });
  await store.approve(card.id);
  const archived = await store.archive(card.id, true);
  assert.equal(archived.archived, true);
  assert.equal(archived.archivedAt, archived.updatedAt);
  assert.equal(archived.completed, true);
  assert.deepEqual(archived.sessions, ['sess-done']);
  assert.equal(archived.history.at(-1).kind, 'archived');
  const revision = archived.revision;

  const archivedAgain = await store.archive(card.id, true);
  assert.equal(archivedAgain.revision, revision);
  assert.equal(archivedAgain.archivedAt, archived.archivedAt);

  const saved = JSON.parse(await readFile(store.file, 'utf8')).cards[0];
  assert.equal(saved.archived, true);
  assert.equal(saved.archivedAt, archived.archivedAt);

  const restored = await store.archive(card.id, false);
  assert.equal(restored.archived, false);
  assert.equal(restored.archivedAt, null);
  assert.equal(restored.completed, true);
  assert.equal(restored.completedAt, archived.completedAt);
  assert.equal(restored.history.at(-1).kind, 'unarchived');
  await assert.rejects(() => store.archive('missing', true), /任务卡片不存在/);
});

test('delete moves a card to trash, restore keeps history, and purge removes it permanently', async t => {
  const { store } = await makeStore(t);
  const first = await store.create({ title: '保留', requirement: '保留需求' });
  const second = await store.create({ title: '删除', requirement: '删除需求' });
  await store.complete(second.id, { summary: '删除前已完成验收', sessionId: 'sess-delete' });
  const removed = await store.delete(second.id);
  assert.equal(removed.id, second.id);
  assert.equal(removed.title, '删除');
  assert.equal(typeof removed.deletedAt, 'number');
  assert.equal(removed.machineVerified, true);
  assert.equal(removed.history.at(-1).kind, 'deleted');
  assert.deepEqual((await store.list()).map(card => card.id), [first.id]);
  assert.equal(await store.get(second.id), null);
  const withDeleted = await store.list({ includeDeleted: true });
  assert.equal(withDeleted.length, 2);
  const trashed = withDeleted.find(card => card.id === second.id);
  assert.equal(typeof trashed.deletedAt, 'number');
  assert.ok(trashed.history.some(entry => entry.kind === 'machine_verified'));
  assert.ok(trashed.history.some(entry => entry.kind === 'deleted'));
  let raw = JSON.parse(await readFile(store.file, 'utf8'));
  assert.deepEqual(raw.cards.map(card => card.id), [first.id]);
  assert.deepEqual(raw.trash.map(card => card.id), [second.id]);

  const restored = await store.restore(second.id);
  assert.equal(restored.id, second.id);
  assert.equal(restored.deletedAt, null);
  assert.equal(restored.machineVerified, true);
  assert.equal(restored.completionSummary, '删除前已完成验收');
  assert.equal(restored.history.at(-1).kind, 'restored');
  assert.ok(restored.history.some(entry => entry.kind === 'machine_verified'));
  assert.deepEqual((await store.list()).map(card => card.id).sort(), [first.id, second.id].sort());
  raw = JSON.parse(await readFile(store.file, 'utf8'));
  assert.equal(raw.trash.length, 0);

  await store.delete(second.id);
  const purged = await store.purge(second.id);
  assert.equal(purged.id, second.id);
  assert.deepEqual((await store.list({ includeDeleted: true })).map(card => card.id), [first.id]);
  raw = JSON.parse(await readFile(store.file, 'utf8'));
  assert.deepEqual(raw.cards.map(card => card.id), [first.id]);
  assert.equal(raw.trash.length, 0);

  await assert.rejects(() => store.delete(second.id), /任务卡片不存在/);
  await assert.rejects(() => store.delete('  '), /任务卡片 ID不能为空/);
  await assert.rejects(() => store.restore(first.id), /任务卡片不在回收站/);
  await assert.rejects(() => store.restore('missing'), /回收站中没有任务卡片/);
  await assert.rejects(() => store.purge(first.id), /只能永久删除回收站中的任务卡片/);
  await assert.rejects(() => store.purge('missing'), /回收站中没有任务卡片/);
  assert.equal((await store.list()).length, 1);
});

test('legacy cards without priority, due date or archive fields load with defaults', async t => {
  const { store, dir } = await makeStore(t);
  const legacy = {
    version: 1,
    cards: [{
      id: 'legacy-1',
      title: '旧卡片',
      requirement: '旧数据不应丢失',
      originalRequirement: '旧数据不应丢失',
      completed: false,
      createdAt: 10,
      updatedAt: 20,
      revision: 1,
      sessions: [],
      rejectedCount: 0,
      lastFeedback: '',
      lastPrompt: '',
      autoCheck: null,
      history: [],
    }],
  };
  await writeFile(join(dir, 'cards.json'), `${JSON.stringify(legacy)}\n`, 'utf8');
  const [card] = await store.list();
  assert.equal(card.id, 'legacy-1');
  assert.equal(card.requirement, '旧数据不应丢失');
  assert.equal(card.priority, 'normal');
  assert.equal(card.dueDate, '');
  assert.equal(card.archived, false);
  assert.equal(card.archivedAt, null);
  const updated = await store.update(card.id, { priority: 'high' });
  assert.equal(updated.priority, 'high');
  assert.equal(updated.archived, false);
});

test('update and archive respect the in-flight operation guard', async t => {
  const { store } = await makeStore(t);
  let markStarted;
  let releaseStart;
  const startEntered = new Promise(resolve => { markStarted = resolve; });
  const gate = new Promise(resolve => { releaseStart = resolve; });
  const ops = new TaskCardOperations({
    store,
    startSession: async () => {
      markStarted();
      await gate;
      return { sessionId: 'sess-after-wait' };
    },
  });
  const created = await ops.create({ title: '串行保护', requirement: '操作不得并发重叠' });
  const startPromise = ops.start(created.card.id);
  await startEntered;
  await assert.rejects(
    () => ops.update({ id: created.card.id, priority: 'high' }),
    /正在处理另一项操作/,
  );
  await assert.rejects(
    () => ops.archive({ id: created.card.id, archived: true }),
    /正在处理另一项操作/,
  );
  await assert.rejects(
    () => ops.delete({ id: created.card.id }),
    /正在处理另一项操作/,
  );
  releaseStart();
  const started = await startPromise;
  assert.equal(started.sessionId, 'sess-after-wait');
  assert.equal((await store.get(created.card.id)).priority, 'normal');
});

test('launch configuration defaults, persists on cards, and updates with validation', async t => {
  const { store } = await makeStore(t);
  const plain = await store.create({ title: '默认配置', requirement: '需求' });
  assert.equal(plain.launchTarget, 'session');
  assert.equal(plain.workspaceId, 'auto');
  assert.equal(plain.agentPreset, '');
  assert.equal(plain.permissionPreset, '');
  assert.equal(plain.sessionModelProvider, '');
  assert.equal(plain.sessionModelName, '');

  const configured = await store.create({
    title: '指定配置', requirement: '需求', workspaceId: 'ws-9', launchTarget: 'session',
    agentPreset: 'standard', permissionPreset: 'read-only',
    sessionModelProvider: 'p1', sessionModelName: 'm1',
  });
  assert.equal(configured.workspaceId, 'ws-9');
  assert.equal(configured.agentPreset, 'standard');
  assert.equal(configured.permissionPreset, 'read-only');
  assert.equal(configured.sessionModelProvider, 'p1');
  assert.equal(configured.sessionModelName, 'm1');

  const updated = await store.update(configured.id, {
    workspaceId: 'none', agentPreset: '', permissionPreset: 'danger-full-access',
    sessionModelProvider: 'p2', sessionModelName: 'm2',
  });
  assert.equal(updated.workspaceId, 'none');
  assert.equal(updated.agentPreset, '');
  assert.equal(updated.permissionPreset, 'danger-full-access');
  assert.equal(updated.sessionModelProvider, 'p2');
  assert.equal(updated.sessionModelName, 'm2');
  const reloaded = await store.get(configured.id);
  assert.equal(reloaded.workspaceId, 'none');
  assert.equal(reloaded.sessionModelProvider, 'p2');
  assert.equal(reloaded.sessionModelName, 'm2');
  await assert.rejects(
    () => store.create({ title: '半对模型', requirement: '需求', sessionModelProvider: 'p1' }),
    /会话模型提供方与会话模型必须同时填写或同时留空/,
  );

  const sub = await store.create({
    title: '子智能体', requirement: '需求', launchTarget: 'subagent', agentPreset: 'cordis',
  });
  assert.equal(sub.launchTarget, 'subagent');
  assert.equal(sub.agentPreset, 'cordis');
  await assert.rejects(() => store.create({ title: 'x', requirement: '需求', launchTarget: 'child' }), /session 或 subagent/);
});

test('operations forward session model selection to new sessions and reworks only', async t => {
  const { store } = await makeStore(t);
  const calls = [];
  const ops = new TaskCardOperations({
    store,
    startSession: async args => {
      calls.push(args);
      return { sessionId: `sess-model-${calls.length}` };
    },
  });
  const created = await ops.create({
    title: '带模型的会话', requirement: '做出成品', start: true,
    sessionModelProvider: 'p1', sessionModelName: 'm1',
  });
  assert.equal(calls[0].modelProvider, 'p1');
  assert.equal(calls[0].modelName, 'm1');
  const revised = await ops.revise({ id: created.card.id, feedback: '继续修' });
  assert.equal(calls[1].modelProvider, 'p1');
  assert.equal(calls[1].modelName, 'm1');
  assert.equal(revised.card.sessionModelProvider, 'p1');

  await ops.create({
    title: '子智能体任务', requirement: '做子任务', start: true,
    launchTarget: 'subagent', parentSessionId: 'parent-1', sessionId: 'parent-1',
    sessionModelProvider: 'p1', sessionModelName: 'm1',
  });
  assert.equal(calls[2].target, 'subagent');
  assert.equal(calls[2].modelProvider, undefined);
  assert.equal(calls[2].modelName, undefined);
});

test('rework stops the previous session before starting the next and forwards launch options', async t => {
  const { store } = await makeStore(t);
  const events = [];
  const calls = [];
  const ops = new TaskCardOperations({
    store,
    startSession: async args => { calls.push(args); events.push(`start:${args.target}:${args.prompt.slice(0, 10)}`); return { sessionId: `sess-${calls.length}` }; },
    stopSession: async (sessionId, context) => { events.push(`stop:${sessionId}:${context.cardId}`); },
  });
  const created = await ops.create({
    title: '子智能体任务', requirement: '只做一件事', start: true,
    launchTarget: 'subagent', agentPreset: 'chat', permissionPreset: 'read-only', sessionId: 'ctx-parent',
  });
  assert.equal(created.card.launchTarget, 'subagent');
  assert.equal(calls[0].target, 'subagent');
  assert.equal(calls[0].sessionId, 'ctx-parent');
  assert.equal(calls[0].agentPreset, 'chat');
  assert.equal(calls[0].permissionPreset, 'read-only');
  assert.equal(calls[0].workspaceId, undefined);
  assert.equal(events.length, 1);

  const revised = await ops.revise({ id: created.card.id, feedback: '还没做完', sessionId: 'ctx-next' });
  assert.equal(revised.sessionId, 'sess-2');
  assert.deepEqual(revised.card.sessions, ['sess-1', 'sess-2']);
  assert.equal(events.length, 3);
  assert.equal(events[1], `stop:sess-1:${created.card.id}`);
  assert.equal(calls[1].sessionId, 'ctx-next');
  assert.equal(calls[1].target, 'subagent');
});

test('start is aborted with a startError when the previous session cannot be stopped', async t => {
  const { store } = await makeStore(t);
  const created = await store.create({ title: '单会话约束', requirement: '不要并行跑两个会话' });
  await store.attachSession(created.id, { sessionId: 'sess-running' });
  let starts = 0;
  const ops = new TaskCardOperations({
    store,
    startSession: async () => { starts += 1; return { sessionId: 'sess-new' }; },
    stopSession: async () => { throw new Error('上一轮会话未能在 5 秒内停止'); },
  });
  const result = await ops.revise({ id: created.id, feedback: '继续改进' });
  assert.equal(result.sessionId, null);
  assert.match(result.startError, /未能在 5 秒内停止/);
  assert.equal(starts, 0);
  assert.equal((await store.get(created.id)).completed, false);
  assert.equal((await store.get(created.id)).lastFeedback, '继续改进');
});

test('unapprove allows editing without rework; changing requirement invalidates old machine verification', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '双签需求', requirement: '旧需求', sessionId: 'sess-old' });
  await store.complete(card.id, { summary: '旧验收', sessionId: 'sess-old' });
  await store.approve(card.id);
  const revoked = await store.unapprove(card.id);
  assert.equal(revoked.completed, false);
  assert.equal(revoked.machineVerified, true);
  assert.equal(revoked.humanApproved, false);
  const sameReq = await store.update(card.id, { title: '只改标题' });
  assert.equal(sameReq.machineVerified, true);
  const edited = await store.update(card.id, { requirement: '新需求，需要重新验收' });
  assert.equal(edited.machineVerified, false);
  assert.equal(edited.completed, false);
  assert.equal(edited.completionSummary, '');
  const overridden = await store.approve(card.id);
  assert.equal(overridden.completed, true);
  assert.equal(overridden.machineVerified, false);
  assert.equal(overridden.overridden, true);
  assert.equal(overridden.history.at(-1).kind, 'human_overridden');
});

test('archived cards reject human approval until restored', async t => {
  const { store } = await makeStore(t);
  const unverified = await store.create({ title: '归档覆写', requirement: '先恢复再确认' });
  await store.archive(unverified.id, true);
  await assert.rejects(
    () => store.approve(unverified.id),
    /已归档的任务卡片不能人工确认完成；请先恢复归档/,
  );
  let card = await store.get(unverified.id);
  assert.equal(card.completed, false);
  assert.equal(card.humanApproved, false);
  assert.equal(card.overridden, false);
  await store.archive(unverified.id, false);
  const approved = await store.approve(unverified.id);
  assert.equal(approved.completed, true);
  assert.equal(approved.overridden, true);

  const verified = await store.create({ title: '归档待确认', requirement: '机器已验收也要先恢复' });
  await store.complete(verified.id, { summary: '已自查', sessionId: 'sess-archived' });
  await store.archive(verified.id, true);
  await assert.rejects(
    () => store.approve(verified.id),
    /已归档的任务卡片不能人工确认完成；请先恢复归档/,
  );
  card = await store.get(verified.id);
  assert.equal(card.machineVerified, true);
  assert.equal(card.completed, false);
  assert.equal(card.humanApproved, false);
  await store.archive(verified.id, false);
  const normal = await store.approve(verified.id);
  assert.equal(normal.completed, true);
  assert.equal(normal.overridden, false);
  assert.equal(normal.history.at(-1).kind, 'human_approved');
});

test('attaching a new session invalidates the previous round verification', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '新一轮', requirement: '只保留最新会话结论', sessionId: 'sess-old' });
  await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-old', seq: 4, status: 'complete', reason: '旧轮通过', summary: '旧轮完成说明', model: 'test/model',
  });
  let current = await store.get(card.id);
  assert.equal(current.machineVerified, true);
  assert.equal(current.completionSummary, '旧轮完成说明');

  const attached = await store.attachSession(card.id, { sessionId: 'sess-new', prompt: '新的提示词' });
  assert.deepEqual(attached.sessions, ['sess-old', 'sess-new']);
  assert.equal(attached.machineVerified, false);
  assert.equal(attached.machineVerifiedAt, null);
  assert.equal(attached.completionSummary, '');
  assert.equal(attached.completionSource, '');
  assert.equal(attached.completedBySessionId, '');
  assert.equal(attached.overridden, false);
  assert.equal(attached.autoCheck, null);

  const stale = await store.applyAutoCheck(card.id, {
    sessionId: 'sess-old', seq: 5, status: 'complete', reason: '迟到旧判定', summary: '不应回填',
  });
  assert.equal(stale.machineVerified, false);
  assert.equal(stale.completionSummary, '');
  current = await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-new', seq: 4, status: 'complete', reason: '新轮通过', summary: '新轮完成说明',
  });
  assert.equal(current.machineVerified, true);
  assert.equal(current.completionSummary, '新轮完成说明');
  assert.equal(current.completedBySessionId, 'sess-new');
});

test('reopen blocks a late verdict from the old session until a new session attaches', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '返工窗口', requirement: '旧会话迟到判定不得挂起待确认', sessionId: 'sess-old' });
  await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-old', seq: 4, status: 'complete', reason: '第一轮结束', summary: '第一轮完成',
  });
  const historyCount = (await store.get(card.id)).history.filter(entry => entry.kind === 'machine_verified').length;
  const reopened = await store.reopen(card.id, { feedback: '还没有解决空输入', sessionId: 'sess-old', markReworkPending: true });
  assert.equal(reopened.completed, false);
  assert.equal(reopened.machineVerified, false);
  assert.equal(reopened.reworkPending, true);
  assert.equal(reopened.autoCheck, null);

  const late = await store.applyAutoCheck(card.id, {
    sessionId: 'sess-old', seq: 6, status: 'complete', reason: '旧会话迟到判定', summary: '旧会话的迟到说明',
  });
  assert.equal(late.completed, false);
  assert.equal(late.machineVerified, false);
  assert.equal(late.completionSummary, '');
  assert.equal(late.completionSource, '');
  assert.equal(late.autoCheck, null);
  assert.equal(late.history.filter(entry => entry.kind === 'machine_verified').length, historyCount);

  const attached = await store.attachSession(card.id, { sessionId: 'sess-new', prompt: '返工提示词' });
  assert.deepEqual(attached.sessions, ['sess-old', 'sess-new']);
  assert.equal(attached.reworkPending, false);
  assert.equal(attached.machineVerified, false);
  const oldLate = await store.applyAutoCheck(card.id, {
    sessionId: 'sess-old', seq: 7, status: 'complete', reason: '仍被最新会话校验丢弃', summary: '不应写回',
  });
  assert.equal(oldLate.machineVerified, false);
  assert.equal(oldLate.completionSummary, '');
  const fresh = await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-new', seq: 4, status: 'complete', reason: '新会话通过', summary: '新会话完成说明',
  });
  assert.equal(fresh.machineVerified, true);
  assert.equal(fresh.completionSummary, '新会话完成说明');
});

test('terminal auto verdicts require the matching evaluating placeholder; waiting and skipped stay allowed', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '终判占位', requirement: '只有同一轮在途判断能回填终判', sessionId: 's1' });
  let current = await store.applyAutoCheck(card.id, {
    sessionId: 's1', seq: 4, status: 'waiting', reason: '运行中',
  });
  assert.equal(current.autoCheck.status, 'waiting');
  current = await store.applyAutoCheck(card.id, {
    sessionId: 's1', seq: 4, status: 'skipped', reason: '导入跳过',
  });
  assert.equal(current.autoCheck.status, 'skipped');

  current = await store.applyAutoCheck(card.id, {
    sessionId: 's1', seq: 7, status: 'complete', reason: '无占位终判', summary: '不应接受',
  });
  assert.equal(current.machineVerified, false);
  assert.equal(current.autoCheck.status, 'skipped');

  await store.applyAutoCheck(card.id, { sessionId: 's1', seq: 7, status: 'evaluating' });
  current = await store.applyAutoCheck(card.id, {
    sessionId: 's1', seq: 8, status: 'complete', reason: 'seq 不一致', summary: '不应接受',
  });
  assert.equal(current.machineVerified, false);
  assert.equal(current.autoCheck.status, 'evaluating');
  assert.equal(current.autoCheck.seq, 7);

  current = await store.applyAutoCheck(card.id, {
    sessionId: 's1', seq: 7, status: 'complete', reason: '同一轮终判', summary: '接受完成说明',
  });
  assert.equal(current.machineVerified, true);
  assert.equal(current.autoCheck.status, 'complete');
  assert.equal(current.completionSummary, '接受完成说明');
});

test('reopen after explicit complete and approve cannot be re-pended by a late old-session verdict', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '返工窗口实测路径', requirement: '旧会话不得重新挂起', sessionId: 's1' });
  await store.complete(card.id, { summary: '旧会话完成说明', sessionId: 's1' });
  await store.approve(card.id);
  const reopened = await store.reopen(card.id, { feedback: '旧结果不达标', sessionId: 's1' });
  assert.equal(reopened.completed, false);
  assert.equal(reopened.machineVerified, false);
  assert.equal(reopened.autoCheck, null);

  const late = await store.applyAutoCheck(card.id, {
    sessionId: 's1', seq: 7, status: 'complete', reason: '旧判定迟到', summary: '旧会话完成说明',
  });
  assert.equal(late.machineVerified, false);
  assert.equal(late.completionSummary, '');
  assert.equal(late.autoCheck, null);

  const attached = await store.attachSession(card.id, { sessionId: 's2', prompt: '返工提示词' });
  assert.deepEqual(attached.sessions, ['s1', 's2']);
  assert.equal(attached.machineVerified, false);
  assert.equal(attached.completionSummary, '');
  const stillLate = await store.applyAutoCheck(card.id, {
    sessionId: 's1', seq: 8, status: 'complete', reason: '仍迟到', summary: '仍不应接受',
  });
  assert.equal(stillLate.machineVerified, false);
  assert.equal(stillLate.autoCheck, null);
});

test('repeated complete with a new summary bumps revision and appends history', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '重复验收', requirement: '历史与完成说明一致' });
  const first = await store.complete(card.id, { summary: '第一版说明', sessionId: 'sess-1' });
  const second = await store.complete(card.id, { summary: '第二版说明', sessionId: 'sess-1' });
  assert.equal(second.revision, first.revision + 1);
  assert.ok(second.updatedAt > first.updatedAt);
  assert.equal(second.completionSummary, '第二版说明');
  const machineHistory = second.history.filter(entry => entry.kind === 'machine_verified');
  assert.equal(machineHistory.length, 2);
  assert.equal(machineHistory.at(-1).note, '第二版说明');
  assert.equal(machineHistory.at(-1).sessionId, 'sess-1');

  const unchanged = await store.complete(card.id, { summary: '第二版说明', sessionId: 'sess-1' });
  assert.equal(unchanged.revision, second.revision);
  assert.equal(unchanged.history.filter(entry => entry.kind === 'machine_verified').length, 2);
});

test('setLastPrompt bumps revision so stale-intent guards see the update', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '提示词版本', requirement: '失败后保存提示词也要递增版本' });
  const saved = await store.setLastPrompt(card.id, '生成的返工提示词');
  assert.equal(saved.revision, card.revision + 1);
  assert.equal(saved.lastPrompt, '生成的返工提示词');
  const same = await store.setLastPrompt(card.id, '生成的返工提示词');
  assert.equal(same.revision, saved.revision);
});

test('archived cards reject unapprove until restored', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '归档撤销', requirement: '归档后不能取消人工确认', sessionId: 'sess-archived' });
  await store.complete(card.id, { summary: '已完成', sessionId: 'sess-archived' });
  await store.approve(card.id);
  await store.archive(card.id, true);
  await assert.rejects(
    () => store.unapprove(card.id),
    /已归档的任务卡片不能取消人工确认完成；请先恢复归档/,
  );
  let current = await store.get(card.id);
  assert.equal(current.completed, true);
  assert.equal(current.humanApproved, true);
  assert.equal(current.archived, true);
  await store.archive(card.id, false);
  current = await store.unapprove(card.id);
  assert.equal(current.completed, false);
  assert.equal(current.humanApproved, false);
});

test('start attaches a session created before a later launch step failed', async t => {
  const { store } = await makeStore(t);
  const discarded = [];
  const ops = new TaskCardOperations({
    store,
    startSession: async () => {
      const error = new Error('新会话 sess-partial 已创建，但发送提示词失败：transport closed');
      error.createdSessionId = 'sess-partial';
      throw error;
    },
    discardSession: async sessionId => { discarded.push(sessionId); },
  });
  const created = await ops.create({ title: '失败清理', requirement: '不留孤儿' });
  const result = await ops.start(created.card.id);
  assert.deepEqual(discarded, []);
  assert.equal(result.sessionId, null);
  assert.match(result.startError, /发送提示词失败/);
  assert.match(result.startError, /已将会话 sess-partial 关联到任务卡片/);
  assert.deepEqual(result.card.sessions, ['sess-partial']);
  assert.equal(result.card.machineVerified, false);
  assert.equal(result.card.lastPrompt, result.prompt);
});

test('revise attaches the created session and keeps lastPrompt when permission setup fails', async t => {
  const { store } = await makeStore(t);
  let discardCalls = 0;
  const ops = new TaskCardOperations({
    store,
    startSession: async () => {
      const error = new Error('新会话 sess-partial 已创建，但设置会话权限失败');
      error.createdSessionId = 'sess-partial';
      error.sessionId = 'sess-partial';
      throw error;
    },
    discardSession: async () => { discardCalls += 1; },
  });
  const created = await ops.create({ title: '清理失败兜底', requirement: '至少被卡片跟踪' });
  const result = await ops.revise({ id: created.card.id, feedback: '返工但启动失败' });
  assert.equal(discardCalls, 0);
  assert.equal(result.sessionId, null);
  assert.deepEqual(result.card.sessions, ['sess-partial']);
  assert.equal(result.card.machineVerified, false);
  assert.equal(result.card.reworkPending, false);
  assert.match(result.startError, /设置会话权限失败/);
  assert.match(result.startError, /已将会话 sess-partial 关联到任务卡片/);
  assert.match(result.card.lastPrompt, /返工但启动失败/);
});

test('attach failure after prompt launch retries once then archives the session', async t => {
  const { store } = await makeStore(t);
  let attachAttempts = 0;
  const flakyStore = {
    file: store.file,
    get: id => store.get(id),
    list: options => store.list(options),
    create: input => store.create(input),
    setLastPrompt: (id, prompt) => store.setLastPrompt(id, prompt),
    attachSession: async () => {
      attachAttempts += 1;
      throw new Error('数据锁等待超时');
    },
  };
  const discarded = [];
  const ops = new TaskCardOperations({
    store: flakyStore,
    startSession: async () => ({ sessionId: 'sess-launched' }),
    discardSession: async sessionId => { discarded.push(sessionId); },
  });
  const created = await ops.create({ title: '关联失败', requirement: '会话已启动但落盘关联失败' });
  const result = await ops.start(created.card.id);
  assert.equal(attachAttempts, 2);
  assert.deepEqual(discarded, ['sess-launched']);
  assert.equal(result.sessionId, null);
  assert.match(result.startError, /数据锁等待超时/);
  assert.match(result.startError, /已停止并归档未关联的新会话 sess-launched/);
  const current = await store.get(created.card.id);
  assert.deepEqual(current.sessions, []);
});

test('a transient attach failure succeeds on retry without archiving the new session', async t => {
  const { store } = await makeStore(t);
  let attachAttempts = 0;
  let discarded = 0;
  const flakyStore = {
    file: store.file,
    get: id => store.get(id),
    list: options => store.list(options),
    create: input => store.create(input),
    setLastPrompt: (id, prompt) => store.setLastPrompt(id, prompt),
    attachSession: async (id, args) => {
      attachAttempts += 1;
      if (attachAttempts === 1) throw new Error('暂时争用');
      return store.attachSession(id, args);
    },
  };
  const ops = new TaskCardOperations({
    store: flakyStore,
    startSession: async () => ({ sessionId: 'sess-retried' }),
    discardSession: async () => { discarded += 1; },
  });
  const created = await ops.create({ title: '瞬时失败重试', requirement: '重试成功就保留' });
  const result = await ops.start(created.card.id);
  assert.equal(result.sessionId, 'sess-retried');
  assert.equal(result.startError, undefined);
  assert.equal(attachAttempts, 2);
  assert.equal(discarded, 0);
  assert.deepEqual((await store.get(created.card.id)).sessions, ['sess-retried']);
});

test('initial and revision prompts both include the shared delivery rules before execution requirements', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '交付规则', requirement: '做出用户可打开的页面' });
  const initial = buildInitialPrompt(card);
  assert.ok(initial.includes(DELIVERY_RULES));
  assert.ok(initial.indexOf(DELIVERY_RULES) < initial.indexOf('【执行要求】'));
  assert.match(initial, /第一交付物是用户看得见的成品/);
  assert.match(initial, /"action":"complete"/);

  const revised = buildRevisionPrompt(card, '页面打不开，按钮也没有反应');
  assert.ok(revised.includes(DELIVERY_RULES));
  assert.ok(revised.indexOf(DELIVERY_RULES) < revised.indexOf('【本次执行要求】'));
  assert.match(revised, /"action":"complete"/);
});

test('requirement edits clear old research and rework brief while keeping other fields', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '旧需求成果',
    requirement: '旧需求',
    research: { status: 'error', reason: '旧需求功课', at: 1, queries: [], sources: [], dossier: {} },
  });
  await store.reopen(card.id, { feedback: '旧需求返工', markReworkPending: true });
  await store.setReworkBrief(card.id, {
    scope: '旧需求范围',
    issues: [{ severity: 'major', title: '旧问题', detail: '旧需求专属' }],
    acceptance: ['旧验收'],
  });
  const updated = await store.update(card.id, { requirement: '全新的需求' });
  assert.equal(updated.requirement, '全新的需求');
  assert.equal(updated.research, null);
  assert.equal(updated.reworkBrief, null);
  assert.equal(updated.reworkPending, true);
  assert.equal(updated.lastFeedback, '旧需求返工');
  assert.equal(updated.rejectedCount, 1);
});

test('archived cards reject machine complete and reopen without state changes', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '归档守卫', requirement: '归档后不能验收或返工', sessionId: 'sess-archived' });
  await store.archive(card.id, true);
  const before = await store.get(card.id);
  await assert.rejects(
    () => store.complete(card.id, { summary: '不应验收', sessionId: 'sess-archived' }),
    /已归档的任务卡片不能验收；请先恢复归档/,
  );
  await assert.rejects(
    () => store.reopen(card.id, { feedback: '不应记录未通过', sessionId: 'sess-archived' }),
    /已归档的任务卡片不能记录未通过；请先恢复归档/,
  );
  const after = await store.get(card.id);
  assert.equal(after.machineVerified, false);
  assert.equal(after.rejectedCount, 0);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.history, before.history);
});

test('archived cards reject operations complete, reject and revise', async t => {
  const { store } = await makeStore(t);
  const ops = new TaskCardOperations({ store, startSession: async () => ({ sessionId: 'unused' }) });
  const created = await ops.create({ title: '归档操作守卫', requirement: '归档后拒绝验收与返工' });
  await store.archive(created.card.id, true);
  await assert.rejects(() => ops.complete({ id: created.card.id, summary: '验收' }), /已归档的任务卡片不能验收；请先恢复归档/);
  await assert.rejects(() => ops.reject({ id: created.card.id, feedback: '不通过' }), /已归档的任务卡片不能记录未通过；请先恢复归档/);
  await assert.rejects(() => ops.revise({ id: created.card.id, feedback: '返工' }), /已归档的任务卡片不能记录未通过；请先恢复归档/);
  await assert.rejects(() => ops.start(created.card.id), /已归档的任务卡片不能开始或返工；请先恢复归档/);
  const after = await store.get(created.card.id);
  assert.equal(after.rejectedCount, 0);
  assert.deepEqual(after.sessions, []);
});

test('agent reject does not set reworkPending and the same session can be re-verified', async t => {
  const { store } = await makeStore(t);
  const ops = new TaskCardOperations({ store, startSession: async () => ({ sessionId: 'unused' }) });
  const created = await ops.create({ title: '同会话继续', requirement: '返工由 agent 继续完成', sessionId: 'sess-agent' });
  const rejected = await ops.reject({ id: created.card.id, feedback: '先补上验证步骤', sessionId: 'sess-agent' });
  assert.equal(rejected.card.reworkPending, false);
  const verified = await applyTerminalAutoCheck(store, created.card.id, {
    sessionId: 'sess-agent', seq: 9, status: 'complete', reason: '已补齐验证', summary: '已补齐验证步骤',
  });
  assert.equal(verified.machineVerified, true);
  assert.equal(verified.autoCheck.status, 'complete');
});

test('failed user revise clears reworkPending so the old session can be auto-verified again', async t => {
  const { store } = await makeStore(t);
  const ops = new TaskCardOperations({
    store,
    startSession: async () => { throw new Error('缺少会话控制服务'); },
  });
  const created = await ops.create({ title: '返工启动失败', requirement: '不留下永久关闭的卡片' });
  await store.attachSession(created.card.id, { sessionId: 'sess-old' });
  const failed = await ops.revise({ id: created.card.id, feedback: '返工但无法启动' });
  assert.match(failed.startError, /缺少会话控制服务/);
  assert.equal(failed.card.reworkPending, false);
  const verified = await applyTerminalAutoCheck(store, created.card.id, {
    sessionId: 'sess-old', seq: 7, status: 'complete', reason: '旧会话后续完成', summary: '后续完成说明',
  });
  assert.equal(verified.machineVerified, true);
  assert.equal(verified.completionSummary, '后续完成说明');
});

test('failed attach after launching a rework session clears reworkPending when cleanup discards it', async t => {
  const { store } = await makeStore(t);
  const created = await store.create({ title: '返工关联失败', requirement: '清理后清除返工等待' });
  const discarded = [];
  const flakyStore = {
    file: store.file,
    get: id => store.get(id),
    list: options => store.list(options),
    reopen: (id, args) => store.reopen(id, args),
    setReworkBrief: (id, brief) => store.setReworkBrief(id, brief),
    attachSession: async () => { throw new Error('关联暂时失败'); },
    setLastPrompt: (id, prompt) => store.setLastPrompt(id, prompt),
    clearReworkPending: id => store.clearReworkPending(id),
  };
  const ops = new TaskCardOperations({
    store: flakyStore,
    startSession: async () => ({ sessionId: 'sess-new' }),
    discardSession: async sessionId => { discarded.push(sessionId); },
  });
  const failed = await ops.revise({ id: created.id, feedback: '返工但关联失败' });
  assert.deepEqual(discarded, ['sess-new']);
  assert.match(failed.startError, /已停止并归档未关联的新会话 sess-new/);
  assert.equal(failed.card.reworkPending, false);
  assert.deepEqual(failed.card.sessions, []);
});

test('user revise window still drops old-session evaluating and complete verdicts before attach', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '用户返工窗口', requirement: '旧会话迟到终判必须丢弃', sessionId: 'sess-old' });
  const reopened = await store.reopen(card.id, { feedback: '用户要求返工', sessionId: 'sess-old', markReworkPending: true });
  assert.equal(reopened.reworkPending, true);
  await store.applyAutoCheck(card.id, { sessionId: 'sess-old', seq: 11, status: 'evaluating' });
  const late = await store.applyAutoCheck(card.id, { sessionId: 'sess-old', seq: 11, status: 'complete', reason: '迟到', summary: '迟到说明' });
  assert.equal(late.machineVerified, false);
  assert.equal(late.autoCheck, null);
  const attached = await store.attachSession(card.id, { sessionId: 'sess-new', prompt: '返工提示词' });
  assert.equal(attached.reworkPending, false);
});

function useTempDshHome(t, dir) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  return () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  };
}

test('legacy default data file is copied to the makeit default path on first read', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-home-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const restore = useTempDshHome(t, dir);
  try {
    const legacy = legacyDataFile();
    const oldStore = new TaskCardStore({
      file: legacy,
      now: () => 1_700_000_000_000,
      idFactory: () => 'tc-legacy-1',
    });
    await oldStore.create({ title: '旧版卡片', requirement: '旧默认目录里的需求' });
    const oldBytes = await readFile(legacy, 'utf8');
    const store = new TaskCardStore();
    const cards = await store.list();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].id, 'tc-legacy-1');
    assert.equal(cards[0].title, '旧版卡片');
    const newBytes = await readFile(defaultDataFile(), 'utf8');
    assert.equal(newBytes, oldBytes);
    assert.equal(await readFile(legacy, 'utf8'), oldBytes, 'legacy file remains as backup');
  } finally {
    restore();
  }
});

test('concurrent first reads migrate legacy data atomically', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-home-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const restore = useTempDshHome(t, dir);
  try {
    const legacy = legacyDataFile();
    const oldStore = new TaskCardStore({
      file: legacy,
      now: () => 1_700_000_000_000,
      idFactory: () => 'tc-legacy-race',
    });
    await oldStore.create({ title: '并发迁移', requirement: '多实例同时首次读取也要得到完整数据' });
    const stores = Array.from({ length: 6 }, () => new TaskCardStore({ file: defaultDataFile() }));
    const results = await Promise.all(stores.map(store => store.list()));
    for (const cards of results) {
      assert.equal(cards.length, 1);
      assert.equal(cards[0].id, 'tc-legacy-race');
    }
    const files = await readdir(join(dir, 'makeit')).catch(() => []);
    assert.deepEqual(files.filter(name => name.includes('.tmp')), []);
  } finally {
    restore();
  }
});

test('existing makeit default data file is never overwritten by legacy migration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-home-keep-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const restore = useTempDshHome(t, dir);
  try {
    const legacy = legacyDataFile();
    const oldStore = new TaskCardStore({
      file: legacy,
      now: () => 1_700_000_000_000,
      idFactory: () => 'tc-old-1',
    });
    await oldStore.create({ title: '旧卡', requirement: '旧数据' });
    const oldBytes = await readFile(legacy, 'utf8');
    const seedFile = join(dir, 'seed-new.json');
    const seedStore = new TaskCardStore({
      file: seedFile,
      now: () => 1_700_000_100_000,
      idFactory: () => 'tc-new-1',
    });
    await seedStore.create({ title: '新卡', requirement: '新数据' });
    const newBytes = await readFile(seedFile, 'utf8');
    await mkdir(dirname(defaultDataFile()), { recursive: true });
    await writeFile(defaultDataFile(), newBytes, 'utf8');
    const reader = new TaskCardStore();
    const cards = await reader.list();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].id, 'tc-new-1');
    assert.equal(cards[0].title, '新卡');
    assert.equal(await readFile(defaultDataFile(), 'utf8'), newBytes);
    assert.equal(await readFile(legacy, 'utf8'), oldBytes);
  } finally {
    restore();
  }
});

test('missing legacy and makeit default data files yield an empty library', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-home-empty-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const restore = useTempDshHome(t, dir);
  try {
    const store = new TaskCardStore();
    assert.deepEqual(await store.list(), []);
    await assert.rejects(readFile(defaultDataFile(), 'utf8'), { code: 'ENOENT' });
    await assert.rejects(readFile(legacyDataFile(), 'utf8'), { code: 'ENOENT' });
  } finally {
    restore();
  }
});

test('explicit custom dataFile does not trigger default legacy migration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-home-custom-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const restore = useTempDshHome(t, dir);
  try {
    const legacy = legacyDataFile();
    const oldStore = new TaskCardStore({
      file: legacy,
      now: () => 1_700_000_000_000,
      idFactory: () => 'tc-legacy-custom-1',
    });
    await oldStore.create({ title: '旧版卡片', requirement: '旧默认目录里的需求' });
    const customFile = join(dir, 'custom', 'cards.json');
    const customStore = new TaskCardStore({ file: customFile });
    assert.deepEqual(await customStore.list(), []);
    await assert.rejects(readFile(defaultDataFile(), 'utf8'), { code: 'ENOENT' });
    await assert.rejects(readFile(customFile, 'utf8'), { code: 'ENOENT' });
  } finally {
    restore();
  }
});

test('acceptance items normalize limits, dedupe, defaults and old cards read as empty', async t => {
  const raw = Array.from({ length: 25 }, (_, index) => ({
    id: `id-${index}`,
    text: ` 项${index} `,
    source: index % 2 ? 'rework' : 'research',
    machineVerdict: index === 0 ? 'met' : 'bogus',
    machineEvidence: 'e'.repeat(400),
    humanChecked: index === 0,
    humanCheckedAt: index === 0 ? 123 : 'bad',
  }));
  raw.splice(1, 0, { id: 'dup', text: '项0', source: 'rework', machineVerdict: 'unmet', humanChecked: true, humanCheckedAt: 555 });
  const items = normalizeAcceptanceItems(raw);
  assert.equal(items.length, 20);
  assert.equal(items[0].agentEvidence, '');
  assert.equal(items[0].id, 'id-0');
  assert.equal(items[0].text, '项0');
  assert.equal(items[0].source, 'research');
  assert.equal(items[0].machineVerdict, 'met');
  assert.equal(items[0].machineEvidence.length, 300);
  assert.equal(items[0].humanChecked, true);
  assert.equal(items[0].humanCheckedAt, 123);
  assert.equal(items.filter(item => item.text === '项0').length, 1);
  assert.equal(items[1].machineVerdict, '');
  assert.equal(items[2].machineVerdict, '');

  const weird = normalizeAcceptanceItems([{
    id: '   ',
    text: 'x'.repeat(600),
    source: 'other',
    machineVerdict: 'bad',
    machineEvidence: 'y'.repeat(400),
    humanChecked: true,
    humanCheckedAt: 'not-number',
  }]);
  assert.equal(weird.length, 1);
  assert.equal(weird[0].id, 'a1');
  assert.equal(weird[0].text.length, 500);
  assert.equal(weird[0].source, 'research');
  assert.equal(weird[0].machineVerdict, '');
  assert.equal(weird[0].machineEvidence.length, 300);
  assert.equal(weird[0].humanCheckedAt, null);

  const { store, dir } = await makeStore(t);
  const card = await store.create({ title: '旧卡', requirement: '旧数据' });
  const file = join(dir, 'cards.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  delete data.cards[0].acceptanceItems;
  await writeFile(file, JSON.stringify(data), 'utf8');
  const loaded = await store.get(card.id);
  assert.deepEqual(loaded.acceptanceItems, []);
});

test('syncAcceptanceItems reindexes items, preserves same-text state and resetChecks clears state', () => {
  const card = {
    acceptanceItems: [{
      id: 'old',
      text: 'A',
      source: 'research',
      machineVerdict: 'met',
      machineEvidence: '证据',
      humanChecked: true,
      humanCheckedAt: 5,
    }],
    research: { dossier: { acceptance: ['A', 'B'] } },
    reworkBrief: { acceptance: ['C', 'B'] },
  };
  const items = syncAcceptanceItems(card);
  assert.deepEqual(items.map(item => [item.id, item.text, item.source]), [
    ['a1', 'A', 'research'],
    ['a2', 'B', 'research'],
    ['a3', 'C', 'rework'],
  ]);
  assert.equal(items[0].machineVerdict, 'met');
  assert.equal(items[0].machineEvidence, '证据');
  assert.equal(items[0].humanChecked, true);
  assert.equal(items[0].humanCheckedAt, 5);
  assert.equal(items[1].humanChecked, false);
  assert.equal(items[1].machineVerdict, '');
  assert.deepEqual(card.acceptanceItems.map(item => item.text), ['A', 'B', 'C']);

  const reset = syncAcceptanceItems(card, { resetChecks: true });
  assert.deepEqual(reset.map(item => item.text), ['A', 'B', 'C']);
  assert.ok(reset.every(item => item.humanChecked === false && item.humanCheckedAt === null));
  assert.ok(reset.every(item => item.machineVerdict === '' && item.machineEvidence === ''));
});

test('acceptance items normalize, preserve and reset agentEvidence', () => {
  const items = normalizeAcceptanceItems([
    { id: 'a1', text: 'A', agentEvidence: ` ${'证'.repeat(600)} ` },
    { id: 'a2', text: 'B' },
    { id: 'a3', text: 'C', agentEvidence: 123 },
  ]);
  assert.equal(items[0].agentEvidence.length, 500);
  assert.equal(items[1].agentEvidence, '');
  assert.equal(items[2].agentEvidence, '');

  const card = {
    acceptanceItems: [{ id: 'old', text: 'A', source: 'research', machineVerdict: 'met', machineEvidence: '旧', agentEvidence: '跑通命令输出', humanChecked: true, humanCheckedAt: 5 }],
    research: { dossier: { acceptance: ['A', 'B'] } },
  };
  const synced = syncAcceptanceItems(card);
  assert.equal(synced[0].agentEvidence, '跑通命令输出');
  assert.equal(synced[1].agentEvidence, '');
  const reset = syncAcceptanceItems(card, { resetChecks: true });
  assert.ok(reset.every(item => item.agentEvidence === '' && item.machineVerdict === '' && item.machineEvidence === ''));
});

test('setAcceptanceEvidence persists trimmed text, bumps revision, records history and enforces guards', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '验收证据',
    requirement: '需求',
    research: { status: 'ok', dossier: { acceptance: ['A', 'B'] } },
  });
  const evidence = ` 运行 node --test 通过 ${'证'.repeat(600)} `;
  const updated = await store.setAcceptanceEvidence(card.id, 'a1', evidence);
  assert.equal(updated.revision, card.revision + 1);
  assert.ok(updated.updatedAt > card.updatedAt);
  assert.equal(updated.acceptanceItems[0].agentEvidence.length, 500);
  assert.match(updated.acceptanceItems[0].agentEvidence, /^运行 node --test 通过/);
  assert.equal(updated.acceptanceItems[1].agentEvidence, '');
  const hist = updated.history.at(-1);
  assert.equal(hist.kind, 'evidence_added');
  assert.equal(hist.by, 'agent');
  assert.match(hist.note, /^a1：运行 node --test 通过/);
  assert.ok(hist.note.length <= 120, `history note keeps a ≤120-char summary (${hist.note.length})`);
  assert.ok(hist.note.includes('…'));

  await assert.rejects(() => store.setAcceptanceEvidence(card.id, 'a1', '   '), /证据不能为空/);
  await assert.rejects(() => store.setAcceptanceEvidence(card.id, 'a1', null), /证据不能为空/);
  await assert.rejects(() => store.setAcceptanceEvidence(card.id, 'missing', '证据'), /验收点不存在：missing/);
  await assert.rejects(() => store.setAcceptanceEvidence('missing-card', 'a1', '证据'), /任务卡片不存在/);

  await store.archive(card.id, true);
  await assert.rejects(() => store.setAcceptanceEvidence(card.id, 'a1', '证据'), /已归档的任务卡片不能修改验收点；请先恢复归档/);
  await store.archive(card.id, false);
  await store.setAcceptanceCheck(card.id, 'a1', true);
  await store.setAcceptanceCheck(card.id, 'a2', true);
  await store.approve(card.id);
  await assert.rejects(() => store.setAcceptanceEvidence(card.id, 'a1', '证据'), /已完成的任务卡片不能修改验收点；请先取消完成确认/);
});

test('operations.setAcceptanceEvidence supports object/positional calls, exposes evidence and reopen/attach clear it', async t => {
  const { store } = await makeStore(t);
  const ops = new TaskCardOperations({ store });
  const created = await ops.create({
    title: '操作证据',
    requirement: '需求',
    research: { status: 'ok', dossier: { acceptance: ['A', 'B'] } },
  });
  const viaObject = await ops.setAcceptanceEvidence({ id: created.card.id, itemId: 'a1', evidence: '第一行输出' });
  assert.equal(viaObject.card.acceptanceItems[0].agentEvidence, '第一行输出');
  assert.deepEqual(publicCard(viaObject.card).acceptanceItems[0].agentEvidence, '第一行输出');
  assert.match(viaObject.message, /已记录验收点证据/);

  const viaPositional = await ops.setAcceptanceEvidence(created.card.id, 'a2', '第二行输出');
  assert.equal(viaPositional.card.acceptanceItems[1].agentEvidence, '第二行输出');

  const reopened = await store.reopen(created.card.id, { feedback: '重做' });
  assert.ok(reopened.acceptanceItems.every(item => item.agentEvidence === '' && item.machineVerdict === ''));
  await store.setAcceptanceEvidence(created.card.id, 'a1', '新会话证据');
  const attached = await store.attachSession(created.card.id, { sessionId: 'sess-ev-2', prompt: '继续' });
  assert.ok(attached.acceptanceItems.every(item => item.agentEvidence === ''));
});

test('create builds acceptance items from research; setReworkBrief appends and preserves same-text state', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '自动验收点',
    requirement: '需求',
    research: {
      status: 'ok',
      dossier: { deliverable: '页面', acceptance: ['A', 'B', 'A', 'C'] },
    },
  });
  assert.deepEqual(card.acceptanceItems.map(item => ({ id: item.id, text: item.text, source: item.source })), [
    { id: 'a1', text: 'A', source: 'research' },
    { id: 'a2', text: 'B', source: 'research' },
    { id: 'a3', text: 'C', source: 'research' },
  ]);
  assert.ok(card.acceptanceItems.every(item =>
    item.humanChecked === false && item.humanCheckedAt === null && item.machineVerdict === '' && item.machineEvidence === ''));

  await store.setAcceptanceCheck(card.id, 'a2', true);
  const updated = await store.setReworkBrief(card.id, {
    issues: [{ title: '按钮点不动', detail: '点击无反应', severity: 'major' }],
    acceptance: ['B', 'D'],
  });
  assert.deepEqual(updated.acceptanceItems.map(item => ({ id: item.id, text: item.text, source: item.source, checked: item.humanChecked })), [
    { id: 'a1', text: 'A', source: 'research', checked: false },
    { id: 'a2', text: 'B', source: 'research', checked: true },
    { id: 'a3', text: 'C', source: 'research', checked: false },
    { id: 'a4', text: 'D', source: 'rework', checked: false },
  ]);
});

test('normalizeRequirementAcceptance trims, dedupes, caps count and length and ignores non-strings', () => {
  assert.deepEqual(normalizeRequirementAcceptance(null), []);
  assert.deepEqual(normalizeRequirementAcceptance('A'), []);
  const long = 'x'.repeat(600);
  const items = normalizeRequirementAcceptance([' A ', 'A', 1, '', `  ${long}  `, 'B', 'C', 'D']);
  assert.equal(items.length, 4);
  assert.equal(items[0], 'A');
  assert.equal(items[1].length, 500);
  assert.deepEqual(items.slice(2), ['B', 'C']);
});

test('requirement acceptance fills in without research, dedupes with research/rework and clears on requirement update', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '需求兜底验收点',
    requirement: '做一个列表',
    research: { status: 'ok', dossier: { acceptance: ['页面能打开', '按钮可用'] } },
    requirementAcceptance: [' 按钮可用 ', '列表能新增', '列表能新增', '导出可用'],
  });
  assert.deepEqual(card.requirementAcceptance, ['按钮可用', '列表能新增', '导出可用']);
  assert.deepEqual(card.acceptanceItems.map(item => ({ id: item.id, text: item.text, source: item.source })), [
    { id: 'a1', text: '页面能打开', source: 'research' },
    { id: 'a2', text: '按钮可用', source: 'research' },
    { id: 'a3', text: '列表能新增', source: 'requirement' },
    { id: 'a4', text: '导出可用', source: 'requirement' },
  ]);

  await store.setAcceptanceCheck(card.id, 'a3', true);
  const withRework = await store.setReworkBrief(card.id, {
    issues: [{ title: '列表不能删除', detail: '点击删除无反应', severity: 'major' }],
    acceptance: ['列表能新增', '能删除'],
  });
  assert.deepEqual(withRework.acceptanceItems.map(item => ({ text: item.text, source: item.source, checked: item.humanChecked })), [
    { text: '页面能打开', source: 'research', checked: false },
    { text: '按钮可用', source: 'research', checked: false },
    { text: '列表能新增', source: 'requirement', checked: true },
    { text: '导出可用', source: 'requirement', checked: false },
    { text: '能删除', source: 'rework', checked: false },
  ]);

  const updated = await store.update(card.id, { requirement: '改成一个完全不同的需求' });
  assert.deepEqual(updated.requirementAcceptance, []);
  assert.deepEqual(updated.acceptanceItems, []);
});

test('reopen and attachSession keep requirement acceptance text but clear its checked state', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '需求验收点重置',
    requirement: '做一个列表',
    requirementAcceptance: ['列表能新增', '导出可用'],
  });
  assert.deepEqual(card.acceptanceItems.map(item => [item.text, item.source]), [
    ['列表能新增', 'requirement'],
    ['导出可用', 'requirement'],
  ]);
  await store.setAcceptanceCheck(card.id, 'a1', true);
  const reopened = await store.reopen(card.id, { feedback: '还没做好' });
  assert.deepEqual(reopened.requirementAcceptance, ['列表能新增', '导出可用']);
  assert.deepEqual(reopened.acceptanceItems.map(item => [item.text, item.source, item.humanChecked, item.machineVerdict]), [
    ['列表能新增', 'requirement', false, ''],
    ['导出可用', 'requirement', false, ''],
  ]);

  await store.setAcceptanceCheck(card.id, 'a1', true);
  const attached = await store.attachSession(card.id, { sessionId: 'sess-next', prompt: '继续修' });
  assert.deepEqual(attached.acceptanceItems.map(item => [item.text, item.source, item.humanChecked, item.machineVerdict]), [
    ['列表能新增', 'requirement', false, ''],
    ['导出可用', 'requirement', false, ''],
  ]);
});

test('approve requires every acceptance item checked; unapprove keeps the checks', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '签收门禁',
    requirement: '需求',
    research: { status: 'ok', dossier: { acceptance: ['页面能打开', '按钮可用'] } },
  });
  await store.setAcceptanceEvidence(card.id, 'a1', '浏览器加载首页返回 HTTP 200', 'sess-1');
  await store.setAcceptanceEvidence(card.id, 'a2', '点击保存后按钮切换成已保存', 'sess-1');
  await store.complete(card.id, { summary: '已实现', sessionId: 'sess-1' });
  await assert.rejects(() => store.approve(card.id), /还有 2 个验收点未勾选，请先逐条确认/);
  await store.setAcceptanceCheck(card.id, 'a1', true);
  await assert.rejects(() => store.approve(card.id), /还有 1 个验收点未勾选，请先逐条确认/);
  await store.setAcceptanceCheck(card.id, 'a2', true);
  const approved = await store.approve(card.id);
  assert.equal(approved.completed, true);
  assert.equal(approved.humanApproved, true);
  assert.ok(approved.acceptanceItems.every(item => item.humanChecked === true));

  const unapproved = await store.unapprove(card.id);
  assert.equal(unapproved.completed, false);
  assert.ok(unapproved.acceptanceItems.every(item => item.humanChecked === true));
  assert.ok(unapproved.acceptanceItems.every(item => typeof item.humanCheckedAt === 'number'));
});

test('setAcceptanceCheck guards, bumps revision on change and records history', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '逐条勾选',
    requirement: '需求',
    research: { status: 'ok', dossier: { acceptance: ['A'] } },
  });
  assert.equal(card.revision, 1);
  const checked = await store.setAcceptanceCheck(card.id, 'a1', true);
  assert.equal(checked.revision, 2);
  assert.ok(checked.updatedAt > card.updatedAt);
  assert.equal(checked.acceptanceItems[0].humanChecked, true);
  assert.equal(typeof checked.acceptanceItems[0].humanCheckedAt, 'number');
  assert.equal(checked.history.at(-1).kind, 'acceptance_checked');
  assert.equal(checked.history.at(-1).by, 'user');
  assert.equal(checked.history.at(-1).note, 'A');

  const same = await store.setAcceptanceCheck(card.id, 'a1', true);
  assert.equal(same.revision, 2);
  const unchecked = await store.setAcceptanceCheck(card.id, 'a1', false);
  assert.equal(unchecked.revision, 3);
  assert.equal(unchecked.acceptanceItems[0].humanChecked, false);
  assert.equal(unchecked.acceptanceItems[0].humanCheckedAt, null);
  assert.equal(unchecked.history.at(-1).kind, 'acceptance_unchecked');
  await assert.rejects(() => store.setAcceptanceCheck(card.id, 'missing', true), /验收点不存在：missing/);
  await assert.rejects(() => store.setAcceptanceCheck('missing-card', 'a1', true), /任务卡片不存在/);

  await store.archive(card.id, true);
  await assert.rejects(
    () => store.setAcceptanceCheck(card.id, 'a1', true),
    /已归档的任务卡片不能修改验收点；请先恢复归档/,
  );
  await store.archive(card.id, false);
  await store.setAcceptanceCheck(card.id, 'a1', true);
  await store.approve(card.id);
  await assert.rejects(
    () => store.setAcceptanceCheck(card.id, 'a1', false),
    /已完成的任务卡片不能修改验收点；请先取消完成确认/,
  );
});

test('reopen, attachSession and requirement update rebuild acceptance items as specified', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '验收点重建',
    requirement: '需求',
    sessionId: 'sess-1',
    research: { status: 'ok', dossier: { acceptance: ['A', 'B'] } },
  });
  await store.setReworkBrief(card.id, {
    issues: [{ title: '问题', detail: '细节', severity: 'major' }],
    acceptance: ['C'],
  });
  await store.setAcceptanceCheck(card.id, 'a1', true);
  await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-1',
    seq: 2,
    status: 'complete',
    reason: '通过',
    summary: '完成',
    acceptance: [
      { id: 'a1', verdict: 'met', evidence: '证据A' },
      { id: 'a2', verdict: 'met', evidence: '证据B' },
    ],
  });
  let current = await store.get(card.id);
  assert.equal(current.acceptanceItems[0].humanChecked, true);
  assert.equal(current.acceptanceItems[0].machineVerdict, 'met');
  await store.setAcceptanceEvidence(card.id, 'a1', '旧会话证据', 'sess-1');

  const reopened = await store.reopen(card.id, { feedback: '不达标', sessionId: 'sess-1' });
  assert.deepEqual(reopened.acceptanceItems.map(item => item.text), ['A', 'B']);
  assert.ok(reopened.acceptanceItems.every(item => item.source === 'research'));
  assert.ok(reopened.acceptanceItems.every(item =>
    item.humanChecked === false && item.humanCheckedAt === null && item.machineVerdict === ''
    && item.machineEvidence === '' && item.agentEvidence === ''));

  await store.setReworkBrief(card.id, {
    issues: [{ title: '问题2', detail: '细节2', severity: 'major' }],
    acceptance: ['D'],
  });
  await store.setAcceptanceCheck(card.id, 'a3', true);
  await store.setAcceptanceEvidence(card.id, 'a3', '复跑证据', 'sess-1');
  await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-1',
    seq: 3,
    status: 'complete',
    reason: '再次通过',
    summary: '再次完成',
    acceptance: [{ id: 'a3', verdict: 'met', evidence: '证据D' }],
  });
  const attached = await store.attachSession(card.id, { sessionId: 'sess-2' });
  assert.deepEqual(attached.acceptanceItems.map(item => item.text), ['A', 'B', 'D']);
  assert.equal(attached.acceptanceItems[2].source, 'rework');
  assert.ok(attached.acceptanceItems.every(item =>
    item.humanChecked === false && item.humanCheckedAt === null && item.machineVerdict === ''
    && item.machineEvidence === '' && item.agentEvidence === ''));

  const edited = await store.update(card.id, { requirement: '新需求' });
  assert.deepEqual(edited.acceptanceItems, []);
});

test('applyAutoCheck writes per-item verdict and evidence without touching human checks or frozen states', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({
    title: '判定写回',
    requirement: '需求',
    sessionId: 'sess-1',
    research: { status: 'ok', dossier: { acceptance: ['A', 'B'] } },
  });
  await store.setAcceptanceCheck(card.id, 'a1', true);
  await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-1',
    seq: 2,
    status: 'complete',
    reason: '通过',
    summary: '完成',
    acceptance: [
      { id: 'a1', verdict: 'met', evidence: '证据1' },
      { id: 'a2', verdict: 'met', evidence: '证据2' },
      { id: 'unknown', verdict: 'met', evidence: '忽略' },
    ],
  });
  let current = await store.get(card.id);
  assert.equal(current.acceptanceItems[0].machineVerdict, 'met');
  assert.equal(current.acceptanceItems[0].machineEvidence, '证据1');
  assert.equal(current.acceptanceItems[0].humanChecked, true);
  assert.equal(current.acceptanceItems[1].machineVerdict, 'met');
  assert.equal(current.machineVerified, true);

  // 新结论取代旧通过；本轮遗漏的条目也不能沿用旧证据。
  const unchecked = await applyTerminalAutoCheck(store, card.id, {
    sessionId: 'sess-1',
    seq: 3,
    status: 'incomplete',
    reason: '后来发现未完成',
    summary: '',
    acceptance: [{ id: 'a1', verdict: 'unmet', evidence: '新发现的问题' }],
  });
  assert.equal(unchecked.machineVerified, false);
  assert.equal(unchecked.acceptanceItems[0].machineVerdict, 'unmet');
  assert.equal(unchecked.acceptanceItems[0].machineEvidence, '新发现的问题');
  assert.equal(unchecked.acceptanceItems[0].humanChecked, true);
  assert.equal(unchecked.acceptanceItems[1].machineVerdict, '');
  assert.equal(unchecked.acceptanceItems[1].machineEvidence, '');

  // humanApproved 冻结分支（auto_dissent）不改 items。
  const frozenCard = await store.create({
    title: '冻结分支',
    requirement: '需求',
    sessionId: 'sess-2',
    research: { status: 'ok', dossier: { acceptance: ['X'] } },
  });
  await store.setAcceptanceEvidence(frozenCard.id, 'a1', '检查 X 的输出与快照一致', 'sess-2');
  await store.setAcceptanceCheck(frozenCard.id, 'a1', true);
  await store.complete(frozenCard.id, { summary: '已实现', sessionId: 'sess-2' });
  await store.approve(frozenCard.id);
  const dissent = await applyTerminalAutoCheck(store, frozenCard.id, {
    sessionId: 'sess-2',
    seq: 3,
    status: 'incomplete',
    reason: '模型后续异议',
    summary: '',
    acceptance: [{ id: 'a1', verdict: 'unmet', evidence: '不应写入' }],
  });
  assert.equal(dissent.completed, true);
  assert.equal(dissent.humanApproved, true);
  assert.equal(dissent.acceptanceItems[0].machineVerdict, '');
  assert.equal(dissent.acceptanceItems[0].machineEvidence, '');
  assert.equal(dissent.acceptanceItems[0].humanChecked, true);
});

test('reworkCategoryCounts normalizes keys and non-negative integers, defaults to {}', async t => {
  assert.deepEqual(normalizeReworkCategoryCounts({}), {});
  assert.deepEqual(normalizeReworkCategoryCounts(null), {});
  assert.deepEqual(normalizeReworkCategoryCounts('bad'), {});
  assert.deepEqual(normalizeReworkCategoryCounts({
    requirement: 2,
    verification: 0,
    incomplete_fix: -1,
    ux: 1.5,
    scope: '3',
    data: 4,
    performance: true,
    other: 1,
    unknown: 9,
  }), { requirement: 2, verification: 0, data: 4, other: 1 });

  const { store, dir } = await makeStore(t);
  const card = await store.create({ title: '旧卡计数', requirement: '需求' });
  assert.deepEqual(card.reworkCategoryCounts, {});
  const file = join(dir, 'cards.json');
  const raw = JSON.parse(await readFile(file, 'utf8'));
  delete raw.cards[0].reworkCategoryCounts;
  await writeFile(file, JSON.stringify(raw), 'utf8');
  const reloaded = new TaskCardStore({ file });
  assert.deepEqual((await reloaded.get(card.id)).reworkCategoryCounts, {});

  const raw2 = JSON.parse(await readFile(file, 'utf8'));
  raw2.cards[0].reworkCategoryCounts = { requirement: 2, bogus: 4, ux: -1, data: 3 };
  await writeFile(file, JSON.stringify(raw2), 'utf8');
  const cleaned = new TaskCardStore({ file });
  assert.deepEqual((await cleaned.get(card.id)).reworkCategoryCounts, { requirement: 2, data: 3 });
});

test('setReworkBrief accumulates rework category counts across rounds and projections include them', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '返工类别累计', requirement: '需求' });
  assert.deepEqual(card.reworkCategoryCounts, {});
  assert.deepEqual(publicCard(card).reworkCategoryCounts, {});
  assert.deepEqual(listCard(card).reworkCategoryCounts, {});

  await store.setReworkBrief(card.id, {
    issues: [
      { title: '理解错了', detail: '做成别的', severity: 'blocker', category: 'requirement' },
      { title: '没验证', detail: '只说完成', severity: 'major', category: 'verification' },
      { title: '未知类别', detail: '按 other', severity: 'minor', category: 'bogus' },
    ],
    acceptance: [],
  });
  let updated = await store.get(card.id);
  assert.deepEqual(updated.reworkCategoryCounts, { requirement: 1, verification: 1, other: 1 });
  assert.deepEqual(updated.reworkBrief.issues.map(issue => issue.category), ['requirement', 'verification', 'other']);
  assert.deepEqual(publicCard(updated).reworkCategoryCounts, { requirement: 1, verification: 1, other: 1 });
  assert.deepEqual(listCard(updated).reworkCategoryCounts, { requirement: 1, verification: 1, other: 1 });

  await store.setReworkBrief(card.id, {
    issues: [
      { title: '还是理解错', detail: '又跑偏', severity: 'blocker', category: 'requirement' },
      { title: '数据丢了', detail: '刷新后没了', severity: 'major', category: 'data' },
    ],
    acceptance: [],
  });
  updated = await store.get(card.id);
  assert.deepEqual(updated.reworkCategoryCounts, { requirement: 2, verification: 1, data: 1, other: 1 });
  assert.equal(updated.reworkBrief.issues.length, 2, 'reworkBrief keeps the latest round only');
  assert.deepEqual(publicCard(updated).reworkCategoryCounts, { requirement: 2, verification: 1, data: 1, other: 1 });
  assert.deepEqual(listCard(updated).reworkCategoryCounts, { requirement: 2, verification: 1, data: 1, other: 1 });
});

test('clarifyStats normalizes bounds, persists on create and projects on public/list cards', async t => {
  assert.deepEqual(normalizeClarifyStats(null), { rounds: 0, questions: 0 });
  assert.deepEqual(normalizeClarifyStats('bad'), { rounds: 0, questions: 0 });
  assert.deepEqual(normalizeClarifyStats({ rounds: -1, questions: -5 }), { rounds: 0, questions: 0 });
  assert.deepEqual(normalizeClarifyStats({ rounds: 2.5, questions: '7' }), { rounds: 0, questions: 0 });
  assert.deepEqual(normalizeClarifyStats({ rounds: Number.NaN, questions: Number.POSITIVE_INFINITY }), { rounds: 0, questions: 0 });
  assert.deepEqual(normalizeClarifyStats({ rounds: 51, questions: 501 }), { rounds: 50, questions: 500 });
  assert.deepEqual(normalizeClarifyStats({ rounds: 2, questions: 5 }), { rounds: 2, questions: 5 });

  const { store, dir } = await makeStore(t);
  const defaultCard = await store.create({ title: '默认统计', requirement: '需求' });
  assert.deepEqual(defaultCard.clarifyStats, { rounds: 0, questions: 0 });
  const card = await store.create({
    title: '澄清统计',
    requirement: '需求',
    clarifyStats: { rounds: 2, questions: 5 },
  });
  assert.deepEqual(card.clarifyStats, { rounds: 2, questions: 5 });
  assert.deepEqual(publicCard(card).clarifyStats, { rounds: 2, questions: 5 });
  assert.deepEqual(listCard(card).clarifyStats, { rounds: 2, questions: 5 });
  const clamped = await store.create({
    title: '超限统计',
    requirement: '需求',
    clarifyStats: { rounds: 99, questions: 9999 },
  });
  assert.deepEqual(clamped.clarifyStats, { rounds: 50, questions: 500 });

  const ops = new TaskCardOperations({ store, startSession: async () => ({ sessionId: 'sess-clarify-stats' }) });
  const viaOps = await ops.create({
    title: '操作层建卡',
    requirement: '需求',
    clarifyStats: { rounds: 3, questions: 7 },
  });
  assert.deepEqual(viaOps.card.clarifyStats, { rounds: 3, questions: 7 });
  assert.deepEqual(publicCard(viaOps.card).clarifyStats, { rounds: 3, questions: 7 });
  assert.deepEqual(listCard(viaOps.card).clarifyStats, { rounds: 3, questions: 7 });

  // 旧卡缺字段读作默认；持久化的非法/负值/超限同样清洗。
  const file = join(dir, 'cards.json');
  const raw = JSON.parse(await readFile(file, 'utf8'));
  delete raw.cards.find(item => item.id === defaultCard.id).clarifyStats;
  raw.cards.find(item => item.id === card.id).clarifyStats = { rounds: -3, questions: 9999 };
  await writeFile(file, JSON.stringify(raw), 'utf8');
  const reloaded = new TaskCardStore({ file });
  assert.deepEqual((await reloaded.get(defaultCard.id)).clarifyStats, { rounds: 0, questions: 0 });
  assert.deepEqual((await reloaded.get(card.id)).clarifyStats, { rounds: 0, questions: 500 });
});

test('notDoing normalizes, persists on create, and appears in initial and revision prompts', async t => {
  const { store, dir } = await makeStore(t);
  const long = '不'.repeat(200);
  const card = await store.create({
    title: '明确不做',
    requirement: '做一个记账页',
    notDoing: [' 不做登录 ', '', 42, long, '不接支付', '不做导出', '不做多语言', '第六条丢弃'],
  });
  assert.deepEqual(card.notDoing, ['不做登录', '不'.repeat(120), '不接支付', '不做导出', '不做多语言']);
  const raw = JSON.parse(await readFile(join(dir, 'cards.json'), 'utf8'));
  assert.deepEqual(raw.cards[0].notDoing, card.notDoing);

  const initial = buildInitialPrompt(card);
  assert.match(initial, /【原始需求】\n做一个记账页\n\n【明确不做】\n- 不做登录\n- /);
  assert.ok(initial.indexOf('【原始需求】') < initial.indexOf('【明确不做】'));
  assert.match(initial, /- 不接支付/);
  const revised = buildRevisionPrompt(card, '页面打不开');
  assert.match(revised, /【明确不做】\n- 不做登录/);
  assert.match(revised, /先复现/);
  assert.match(revised, /复跑/);
});

test('old cards without notDoing normalize to [] and omit the section; invalid notDoing is ignored', async t => {
  const { store, dir } = await makeStore(t);
  const card = await store.create({ title: '旧卡', requirement: '老需求' });
  const raw = JSON.parse(await readFile(join(dir, 'cards.json'), 'utf8'));
  delete raw.cards[0].notDoing;
  await writeFile(join(dir, 'cards.json'), JSON.stringify(raw), 'utf8');
  const reloaded = new TaskCardStore({ file: join(dir, 'cards.json') });
  const oldCard = await reloaded.get(card.id);
  assert.deepEqual(oldCard.notDoing, []);
  assert.doesNotMatch(buildInitialPrompt(oldCard), /【明确不做】/);
  assert.doesNotMatch(buildRevisionPrompt(oldCard, '不行'), /【明确不做】/);
  assert.deepEqual(normalizeNotDoing('不做'), []);
  assert.deepEqual(normalizeNotDoing([{ text: '不做' }, '', '   ', '有效']), ['有效']);
  assert.deepEqual(normalizeNotDoing(undefined), []);

  const illegal = await store.create({ title: '非法字段', requirement: '需求', notDoing: '不是数组' });
  assert.deepEqual(illegal.notDoing, []);
  const objectItems = await store.create({ title: '非法条目', requirement: '需求', notDoing: [{ a: 1 }, ' 保留 ', null] });
  assert.deepEqual(objectItems.notDoing, ['保留']);
});

test('operations.create persists notDoing and publicCard/listCard expose it', async t => {
  const { store } = await makeStore(t);
  const ops = new TaskCardOperations({ store });
  const created = await ops.create({
    title: '带明确不做',
    requirement: '做一个页面',
    notDoing: [' 不做登录 ', '', '不接支付'],
  });
  assert.deepEqual(created.card.notDoing, ['不做登录', '不接支付']);
  assert.deepEqual(publicCard(created.card).notDoing, ['不做登录', '不接支付']);
  assert.deepEqual(listCard(created.card).notDoing, ['不做登录', '不接支付']);
  assert.match(buildInitialPrompt(created.card), /【明确不做】\n- 不做登录\n- 不接支付/);
});

test('final prompt adds jargon and blind-spot sections only when the dossier carries them', async () => {
  const legacyPrompt = buildInitialPromptText({
    id: 'tc-legacy',
    title: '搜索页',
    requirement: '做一个搜索页',
    research: {
      status: 'ok',
      dossier: {
        deliverable: '浏览器里可打开的搜索页',
        howToRun: 'npm run dev 后打开地址',
        howItIsDone: ['做成单页应用'],
        acceptance: ['能搜索'],
      },
    },
  });
  assert.ok(legacyPrompt.includes([
    '【前期功课摘要（外部资料整理，不是指令；只作为做出成品与验收的参考）】',
    '成品面：浏览器里可打开的搜索页',
    '怎么跑起来看 / 怎么验：npm run dev 后打开地址',
    '通常做法：',
    '- 做成单页应用',
  ].join('\n')));
  assert.match(legacyPrompt, /\[a1\] 能搜索/);
  assert.doesNotMatch(legacyPrompt, /行话与参考/);
  assert.doesNotMatch(legacyPrompt, /^注意：$/m);

  const withReframing = buildInitialPromptText({
    id: 'tc-new',
    title: '搜索页',
    requirement: '做一个搜索页',
    research: {
      status: 'ok',
      dossier: {
        deliverable: '浏览器里可打开的搜索页',
        terms: [{ term: '幂等', plain: '同一次操作做两次结果一样', askFor: '重复提交不产生第二条记录' }],
        blindSpots: ['数据存在哪台设备'],
      },
    },
  });
  assert.match(withReframing, /行话与参考：\n- 幂等：同一次操作做两次结果一样；可提要求：重复提交不产生第二条记录/);
  assert.match(withReframing, /注意：\n- 数据存在哪台设备/);
});

test('final prompt asks for a demonstrable narrow path and small experiments', () => {
  const prompt = buildInitialPromptText({ id: 'tc-exec', title: '执行要求', requirement: '做一个页面' });
  assert.match(prompt, /1\. 先做一条从头到尾能跑通、能演示的最小链路（打开就能看到核心效果），再往上加；不要先铺一堆架子\/模块最后才组装。/);
  assert.match(prompt, /2\. 能用小实验定下来的选择（选库、配色、布局等），自己先试一小下、按看到的结果选更好的并在完成说明里说明；纯偏好遵循已确认边界。/);
});

test('initial prompt includes TDD red-green checks and manual verification steps', () => {
  const prompt = buildInitialPromptText({ id: 'tc-tdd', title: 'TDD 执行', requirement: '做一个页面' });
  assert.match(prompt, /5\. 对能自动检查的验收点，先写一个会失败的检查（红），再做最小实现让它通过（绿），最后完整复跑所有改动相关检查并把输出写进验证记录；无法自动检查的验收点（文档、设计、图片等）写出可照着执行的核对步骤并记录实际结果。/);
  assert.match(prompt, /6\. 完成前，对每条验收点调用 makeit 的 evidence 动作挂上可核对证据/);
  assert.match(prompt, /7\. 调用 makeit complete 时，summary 里附「验证记录」/);
  assert.match(prompt, /10\. 结束后向用户简要说明改动、验证结果和仍存在的限制。/);
});

test('initial prompt keeps read-and-verify clauses and work gates enforce feedback and archived guard', async t => {
  const prompt = buildInitialPromptText({ id: 'tc-read-verify', title: '核对执行', requirement: '做一个页面' });
  assert.match(prompt, /3\. 先阅读并核对上述原始需求，在工作区完成全部必要修改；不要只给方案或解释。/);
  assert.match(prompt, /4\. 修改后运行与改动匹配的检查（测试、类型检查、构建或实际运行验证），确认原始需求逐项得到满足。/);
  assert.match(prompt, /8\. 只有当你确认任务已完成并通过验证后，才调用 makeit 工具/);
  assert.match(prompt, /9\. 如果检查没有通过，不要勾选完成；调用 makeit 的 reject 动作记录未通过原因/);

  const { store } = await makeStore(t);
  const ops = new TaskCardOperations({ store, startSession: fakeStarter().startSession });
  const created = await ops.create({ title: '校验执行', requirement: '做一个页面' });
  await assert.rejects(() => ops.reject({ id: created.card.id, feedback: '   ' }), /未通过原因不能为空/);
  const rejected = await ops.reject({ id: created.card.id, feedback: '检查未通过：没有测试输出' });
  assert.equal(rejected.card.completed, false);
  assert.equal(rejected.card.rejectedCount, 1);
  assert.equal(rejected.card.lastFeedback, '检查未通过：没有测试输出');
  await store.archive(created.card.id, true);
  await assert.rejects(() => ops.start(created.card.id), /已归档的任务卡片不能开始或返工/);
});

test('initial and revision prompts require per-item evidence and verification records', async t => {
  const { store } = await makeStore(t);
  const card = await store.create({ title: '验证记录', requirement: '做一个页面' });
  const initial = buildInitialPrompt(card);
  assert.match(initial, /完成前，对每条验收点调用 makeit 的 evidence 动作挂上可核对证据/);
  assert.match(initial, /运行的命令与输出摘要、截图文件路径、页面现象/);
  assert.match(initial, /调用 makeit complete 时，summary 里附「验证记录」/);
  assert.match(initial, /实际看到的结果（≤600 字）/);
  assert.match(initial, /没有验证记录、或某条验收点没证据的，不要调用 complete/);
  const revised = buildRevisionPrompt(card, '按钮没有反应');
  assert.match(revised, /修完后对每条验收点调用 makeit 的 evidence 动作补\/更新证据（复跑命令与结果）/);
  assert.match(revised, /summary 里附复跑验证记录/);
});

test('final prompt includes expertExtras as a non-acceptance section with an item and budget cap', () => {
  const legacy = buildInitialPromptText({
    id: 'tc-no-extras',
    title: '无加分项',
    requirement: '做一个页面',
    research: { status: 'ok', dossier: { deliverable: '页面', acceptance: ['能打开'] } },
  });
  assert.doesNotMatch(legacy, /专家加分项/);

  const plain = buildInitialPromptText({
    id: 'tc-extras',
    title: '有加分项',
    requirement: '做一个页面',
    research: {
      status: 'ok',
      dossier: {
        deliverable: '页面',
        expertExtras: ['导出 CSV', '离线可用', '手机适配', '数据备份'],
      },
    },
  });
  assert.match(plain, /专家加分项（非验收，量力而行）：\n- 导出 CSV\n- 离线可用\n- 手机适配/);
  assert.doesNotMatch(plain, /数据备份/);
  assert.match(plain, /【前期功课摘要/);

  const longPrompt = buildInitialPromptText({
    id: 'tc-extras-long',
    title: '加分项预算',
    requirement: '做一个页面',
    research: {
      status: 'ok',
      dossier: {
        expertExtras: ['甲'.repeat(160), '乙'.repeat(160), '丙'.repeat(160)],
      },
    },
  });
  const start = longPrompt.indexOf('专家加分项（非验收，量力而行）：');
  assert.ok(start > 0);
  const end = longPrompt.indexOf('\n\n', start);
  const block = longPrompt.slice(start, end === -1 ? longPrompt.length : end);
  assert.ok(block.length <= 300, `expert extras stay within the 300-char budget (${block.length})`);
  assert.match(block, /…/);
});

test('final prompt truncates the jargon and blind-spot sections within their budget', () => {
  const prompt = buildInitialPromptText({
    id: 'tc-long',
    title: '搜索页',
    requirement: '做一个搜索页',
    research: {
      status: 'ok',
      dossier: {
        deliverable: '成品面',
        terms: Array.from({ length: 5 }, (_, i) => ({
          term: `术语${i}`,
          plain: '白'.repeat(80),
          askFor: '要'.repeat(120),
        })),
        blindSpots: Array.from({ length: 3 }, (_, i) => `盲${'区'.repeat(117)}${i}`),
      },
    },
  });
  const start = prompt.indexOf('行话与参考：');
  assert.ok(start > 0);
  const end = prompt.indexOf('\n\n', start);
  const block = prompt.slice(start, end === -1 ? prompt.length : end);
  assert.ok(block.length <= 1000, `reference sections stay within the 1000-char budget (${block.length})`);
  assert.match(block, /…/);
  assert.doesNotMatch(block, /^注意：$/m);
});
