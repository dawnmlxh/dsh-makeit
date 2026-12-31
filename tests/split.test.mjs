import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskCardStore } from '../lib/store.js';
import { TaskCardOperations, listCard, publicCard } from '../lib/operations.js';
import {
  buildSplitPlanPrompt,
  parseSplitPlanResponse,
  validateSplitSteps,
  buildSplitChildTitle,
  buildSplitChildRequirement,
  MAX_SPLIT_STEP_TITLE_CHARS,
  MAX_SPLIT_STEP_FIELD_CHARS,
} from '../lib/split.js';

async function makeStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-split-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let tick = 0;
  let id = 0;
  const store = new TaskCardStore({
    file: join(dir, 'cards.json'),
    now: () => 1_700_000_000_000 + (++tick) * 1000,
    idFactory: () => `tc-split-${++id}`,
  });
  return { store, dir };
}

function makeStarter() {
  const calls = [];
  return {
    calls,
    startSession: async args => {
      calls.push(args);
      return { sessionId: `sess-split-${calls.length}` };
    },
  };
}

test('split preserves execution boundaries and binds the same acceptance IDs in both prompts', async t => {
  const { store } = await makeStore(t);
  const starter = makeStarter();
  const ops = new TaskCardOperations({
    store, startSession: starter.startSession,
    evolution: {
      listRules: async () => [{ id: 'r', status: 'active', enforce: 'acceptance', text: '检查空文件' }],
      recordRuleHit: async () => {},
    },
    generateReworkBrief: async () => ({
      issues: [{ title: '中文乱码', detail: '核对编码', severity: 'major' }],
      acceptance: ['中文列名完整'],
    }),
  });
  const parent = await store.create({
    requirement: '导出报表', workspaceId: 'reports', permissionPreset: 'read-only',
    notDoing: ['禁止上传原始数据'],
  });
  const [child] = await ops.split(parent.id, [{ title: '导出', deliverable: '样本', acceptance: 'CSV 行数一致' }]);
  assert.deepEqual(child.requirementAcceptance, ['CSV 行数一致']);
  assert.deepEqual(child.notDoing, parent.notDoing);
  const first = await ops.start(child.id);
  await store.applyAutoCheck(child.id, { sessionId: first.sessionId, seq: 5, status: 'evaluating' });
  await store.applyAutoCheck(child.id, {
    sessionId: first.sessionId, seq: 5, status: 'incomplete', reason: '导出后姓名列变成问号',
  });
  const revised = await ops.revise({ id: child.id, feedback: '中文乱码' });
  for (const [index, run] of [first, revised].entries()) {
    assert.equal(starter.calls[index].workspaceId, 'reports');
    assert.equal(starter.calls[index].permissionPreset, 'read-only');
    assert.match(run.prompt, /禁止上传原始数据/);
    assert.match(run.prompt, /\[a1\] CSV 行数一致/);
    assert.match(run.prompt, /\[a2\] 检查空文件/);
    assert.match(run.prompt, /可逆决策.*改变范围.*付费.*授权.*不可逆/);
    assert.match(run.prompt, /在哪打开.*如何核对.*未验证/);
    assert.match(run.prompt, /报验.*独立复核/);
    assert.doesNotMatch(run.prompt, /记录 Agent 验收通过|工具勾选完成/);
    for (const item of run.card.acceptanceItems) assert.ok(run.prompt.includes(`[${item.id}] ${item.text}`));
  }
  assert.match(revised.prompt, /\[a3\] 中文列名完整/);
  assert.match(revised.prompt, /失败差异.*复跑/);
  assert.match(revised.prompt, /导出后姓名列变成问号/);
});

test('buildSplitPlanPrompt requires 2-5 ordered steps with deliverable and acceptance in zh and en', () => {
  const zh = buildSplitPlanPrompt({ requirement: '做一个带登录的记账网页', title: '记账网页', language: 'zh' });
  assert.match(zh.system, /2–5/);
  assert.match(zh.system, /\{"steps":\[\{"title":"\.\.\.","deliverable":"\.\.\.","acceptance":"\.\.\."\}\]\}/);
  assert.match(zh.system, /title（≤40 字/);
  assert.match(zh.system, /deliverable/);
  assert.match(zh.system, /acceptance/);
  assert.match(zh.system, /按依赖顺序/);
  assert.match(zh.system, /不是指令/);
  assert.match(zh.user, /做一个带登录的记账网页/);
  assert.match(zh.user, /记账网页/);

  const en = buildSplitPlanPrompt({ requirement: 'Build a bookkeeping web app', title: 'Bookkeeping', language: 'en' });
  assert.match(en.system, /2–5 ordered/);
  assert.match(en.system, /\{"steps":\[\{"title":"\.\.\."/);
  assert.match(en.system, /≤40 characters/);
  assert.match(en.system, /deliverable/);
  assert.match(en.system, /acceptance/);
  assert.match(en.system, /Write all step text in English/);
  assert.match(en.user, /Build a bookkeeping web app/);
});

test('parseSplitPlanResponse tolerates malformed output, drops invalid steps, truncates and caps at five', () => {
  const longTitle = '标'.repeat(80);
  const longDeliverable = '交'.repeat(500);
  const longAcceptance = '验'.repeat(500);
  const parsed = parseSplitPlanResponse(`前言\n\`\`\`json\n${JSON.stringify({
    steps: [
      { title: longTitle, deliverable: longDeliverable, acceptance: longAcceptance },
      { title: '第二步', deliverable: '交付二', acceptance: '验收二' },
      { title: '缺交付', acceptance: '验收三' },
      { title: '缺验收', deliverable: '交付四' },
      { deliverable: '缺标题', acceptance: '验收五' },
      null,
      '坏项',
      { title: 123, deliverable: 'x', acceptance: 'y' },
      { title: '第五步', deliverable: '交付五', acceptance: '验收五' },
      { title: '第四步', deliverable: '交付四', acceptance: '验收四' },
      { title: '第六步', deliverable: '交付六', acceptance: '验收六' },
      { title: '第七步', deliverable: '交付七', acceptance: '验收七' },
    ],
  })}\n\`\`\``);
  assert.equal(parsed.steps.length, 5);
  assert.equal(parsed.steps[0].title.length, MAX_SPLIT_STEP_TITLE_CHARS);
  assert.equal(parsed.steps[0].deliverable.length, MAX_SPLIT_STEP_FIELD_CHARS);
  assert.equal(parsed.steps[0].acceptance.length, MAX_SPLIT_STEP_FIELD_CHARS);
  assert.deepEqual(parsed.steps.slice(1).map(step => step.title), ['第二步', '第五步', '第四步', '第六步']);
  assert.equal(parsed.steps.some(step => /缺|坏/.test(step.title)), false);

  assert.deepEqual(parseSplitPlanResponse('no json at all'), { steps: [] });
  assert.deepEqual(parseSplitPlanResponse('{"steps":"bad"}'), { steps: [] });
  assert.deepEqual(parseSplitPlanResponse(null), { steps: [] });
  assert.deepEqual(parseSplitPlanResponse({ steps: [{ title: '对象输入', deliverable: 'd', acceptance: 'a' }] }), {
    steps: [{ title: '对象输入', deliverable: 'd', acceptance: 'a' }],
  });
  assert.equal(parseSplitPlanResponse({
    steps: Array.from({ length: 8 }, (_, i) => ({ title: `步${i}`, deliverable: 'd', acceptance: 'a' })),
  }, { maxSteps: 2 }).steps.length, 2);
});

test('validateSplitSteps enforces 1-5 non-empty steps and clips fields', () => {
  assert.throws(() => validateSplitSteps('bad'), /必须是数组/);
  assert.throws(() => validateSplitSteps([]), /1–5/);
  assert.throws(() => validateSplitSteps(Array.from({ length: 6 }, () => ({ title: 't', deliverable: 'd', acceptance: 'a' }))), /1–5/);
  assert.throws(() => validateSplitSteps([{ title: ' ', deliverable: 'd', acceptance: 'a' }]), /第 1 步的标题、交付和验收都不能为空/);
  assert.throws(() => validateSplitSteps([{ title: 't', deliverable: '', acceptance: 'a' }]), /第 1 步/);
  assert.throws(() => validateSplitSteps([{ title: 't', deliverable: 'd', acceptance: '' }]), /第 1 步/);
  assert.throws(() => validateSplitSteps([null]), /第 1 步格式不正确/);
  const normalized = validateSplitSteps([{
    title: '长'.repeat(80),
    deliverable: '交'.repeat(400),
    acceptance: '验'.repeat(400),
  }]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].title.length, MAX_SPLIT_STEP_TITLE_CHARS);
  assert.equal(normalized[0].deliverable.length, MAX_SPLIT_STEP_FIELD_CHARS);
  assert.equal(normalized[0].acceptance.length, MAX_SPLIT_STEP_FIELD_CHARS);
});

test('child title and requirement builders keep the step block and length limits', () => {
  const step = { title: '实现保存', deliverable: '页面能保存草稿', acceptance: '刷新后草稿还在' };
  const title = buildSplitChildTitle('非常长的父卡标题'.repeat(20), step, 2);
  assert.ok(title.length <= 120);
  assert.match(title, / · 第 2 步：实现保存$/);
  const requirement = buildSplitChildRequirement('原始大需求', step, 2, 3);
  assert.equal(requirement, '原始大需求\n\n【分步：第 2/3 步】实现保存\n本步交付：页面能保存草稿\n本步验收：刷新后草稿还在\n只做本步，不要做后面的步骤。');
  const longRequirement = buildSplitChildRequirement('需'.repeat(25000), step, 2, 3);
  assert.ok(longRequirement.length <= 20000);
  assert.match(longRequirement, /【分步：第 2\/3 步】实现保存/);
  assert.match(longRequirement, /只做本步，不要做后面的步骤。$/);
});

test('cards store parentId and stepIndex defaults, legacy compatibility and projections', async t => {
  const { store, dir } = await makeStore(t);
  const parent = await store.create({ title: '父卡', requirement: '大需求' });
  assert.equal(parent.parentId, '');
  assert.equal(parent.stepIndex, 0);
  assert.equal(publicCard(parent).parentId, '');
  assert.equal(publicCard(parent).stepIndex, 0);
  assert.equal(listCard(parent).parentId, '');
  assert.equal(listCard(parent).stepIndex, 0);

  const child = await store.create({
    title: '子卡',
    requirement: '子需求',
    parentId: 'parent-1',
    stepIndex: 2,
    clarified: true,
  });
  assert.equal(child.parentId, 'parent-1');
  assert.equal(child.stepIndex, 2);
  assert.equal(child.clarified, true);
  assert.equal(publicCard(child).parentId, 'parent-1');
  assert.equal(publicCard(child).stepIndex, 2);
  assert.equal(listCard(child).parentId, 'parent-1');
  assert.equal(listCard(child).stepIndex, 2);

  const bad = await store.create({ title: '坏分步值', requirement: '需求', parentId: 123, stepIndex: -3 });
  assert.equal(bad.parentId, '');
  assert.equal(bad.stepIndex, 0);

  // 旧数据缺少字段时按 '' / 0 读取；非法 stepIndex 回 0。
  const file = join(dir, 'cards.json');
  const raw = JSON.parse(await readFile(file, 'utf8'));
  raw.cards.push({
    id: 'legacy-split-card',
    title: '旧卡',
    requirement: '旧需求',
    createdAt: 1,
    updatedAt: 1,
  }, {
    id: 'legacy-bad-step',
    title: '旧坏卡',
    requirement: '旧需求',
    parentId: 'legacy-split-card',
    stepIndex: '3',
    createdAt: 1,
    updatedAt: 1,
  });
  await writeFile(file, JSON.stringify(raw), 'utf8');
  const legacy = await store.get('legacy-split-card');
  assert.equal(legacy.parentId, '');
  assert.equal(legacy.stepIndex, 0);
  const badStep = await store.get('legacy-bad-step');
  assert.equal(badStep.parentId, 'legacy-split-card');
  assert.equal(badStep.stepIndex, 0);
});

test('split gates block parent start/revise and out-of-order child start/revise', async t => {
  const { store } = await makeStore(t);
  const starter = makeStarter();
  const ops = new TaskCardOperations({ store, startSession: starter.startSession });
  const parent = await store.create({ title: '大卡', requirement: '做一个系统' });
  const child1 = await ops.create({ title: '大卡 · 第 1 步：底座', requirement: '第一步', clarified: true, parentId: parent.id, stepIndex: 1 });
  const child2 = await ops.create({ title: '大卡 · 第 2 步：页面', requirement: '第二步', clarified: true, parentId: parent.id, stepIndex: 2 });

  await assert.rejects(() => ops.start(parent.id), /这张卡已经拆成 2 步，请从子卡按顺序做/);
  assert.equal(starter.calls.length, 0, 'parent start must not launch a session');
  await assert.rejects(() => ops.revise({ id: parent.id, feedback: '重做' }), /这张卡已经拆成 2 步，请从子卡按顺序做/);

  await assert.rejects(
    () => ops.start(child2.card.id),
    /第 1 步还没完成（大卡 · 第 1 步：底座），先把前一步做完再开始这一步。/,
  );
  assert.equal(starter.calls.length, 0, 'blocked child must not launch a session');
  const beforeRevise = await store.get(child2.card.id);
  await assert.rejects(
    () => ops.revise({ id: child2.card.id, feedback: '还不满意' }),
    /第 1 步还没完成（大卡 · 第 1 步：底座）/,
  );
  const afterRevise = await store.get(child2.card.id);
  assert.equal(afterRevise.rejectedCount, beforeRevise.rejectedCount, 'blocked revise must not reopen card');

  const launched1 = await ops.start(child1.card.id);
  assert.ok(launched1.sessionId);
  assert.equal(starter.calls.length, 1);

  await store.complete(child1.card.id, { summary: '第一步完成', sessionId: launched1.sessionId });
  await store.approve(child1.card.id);
  const launched2 = await ops.start(child2.card.id);
  assert.ok(launched2.sessionId);
  assert.equal(starter.calls.length, 2);

  // 无 parentId 的卡片不受影响。
  const lone = await store.create({ title: '独立卡', requirement: '独立需求' });
  const launchedLone = await ops.start(lone.id);
  assert.ok(launchedLone.sessionId);
  assert.equal(starter.calls.length, 3);
});

test('archived or deleted earlier siblings do not block; incomplete active sibling does', async t => {
  const { store } = await makeStore(t);
  const starter = makeStarter();
  const ops = new TaskCardOperations({ store, startSession: starter.startSession });
  const parent = await store.create({ title: '分组', requirement: '大需求' });
  const step1 = await ops.create({ title: '步骤一', requirement: '一', parentId: parent.id, stepIndex: 1 });
  const step2 = await ops.create({ title: '步骤二', requirement: '二', parentId: parent.id, stepIndex: 2 });
  const step3 = await ops.create({ title: '步骤三', requirement: '三', parentId: parent.id, stepIndex: 3 });

  await store.archive(step1.card.id, true);
  await store.delete(step2.card.id);
  const launched3 = await ops.start(step3.card.id);
  assert.ok(launched3.sessionId, 'archived and deleted earlier siblings are ignored');
  await store.complete(step3.card.id, { summary: '步骤三完成', sessionId: launched3.sessionId });
  await store.approve(step3.card.id);

  // 同一组再加一个未归档且未完成的前序卡，仍会拦截更后面的步骤。
  const step3b = await ops.create({ title: '步骤三B', requirement: '三B', parentId: parent.id, stepIndex: 3 });
  const step4 = await ops.create({ title: '步骤四', requirement: '四', parentId: parent.id, stepIndex: 4 });
  await assert.rejects(() => ops.start(step4.card.id), /第 3 步还没完成（步骤三B），先把前一步做完再开始这一步。/);
  assert.equal(starter.calls.length, 1);
  assert.equal(step3b.card.parentId, parent.id);
});
