import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskCardStore, buildInitialPrompt } from '../lib/store.js';
import { waitForAgent, applyDirectiveMode } from '../lib/session-start.js';

async function makeStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-skill-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return new TaskCardStore({ file: join(dir, 'cards.json') });
}

test('card stores skills and directive fields, dedupes and rejects invalid modes', async t => {
  const store = await makeStore(t);
  const card = await store.create({
    title: '带技能',
    requirement: '需求',
    skills: ['b', 'a', 'b', ''],
    directiveMode: 'goal',
    directiveText: '  做网页  ',
  });
  assert.deepEqual(card.skills, ['b', 'a']);
  assert.equal(card.directiveMode, 'goal');
  assert.equal(card.directiveText, '做网页');
  assert.equal(card.directiveStatus, '');

  const fallback = await store.create({ title: 'T', requirement: 'R', directiveMode: 'hack', skills: 'nope' });
  assert.equal(fallback.directiveMode, 'none');
  assert.deepEqual(fallback.skills, []);

  // 目标模式未填目标文本时，自动回退到最终需求（并受 2000 字上限约束）。
  const goalDefault = await store.create({ title: 'T', requirement: '最终需求正文', directiveMode: 'goal', directiveText: '  ' });
  assert.equal(goalDefault.directiveMode, 'goal');
  assert.equal(goalDefault.directiveText, '最终需求正文');
});

test('initial prompt includes skills and directive intent only when needed', async t => {
  const store = await makeStore(t);
  const plain = buildInitialPrompt(await store.create({ title: 'T', requirement: 'R' }));
  assert.equal(plain.includes('优先参考的技能'), false);
  assert.equal(plain.includes('执行模式'), false);

  const withSkill = buildInitialPrompt(await store.create({ title: 'T', requirement: 'R', skills: ['ai-word-automation'] }));
  assert.equal(withSkill.includes('【本次执行优先参考的技能】'), true);
  assert.equal(withSkill.includes('ai-word-automation'), true);

  const withGoal = buildInitialPrompt(await store.create({
    title: 'T', requirement: 'R', directiveMode: 'goal', directiveText: '做完报销网页',
  }));
  assert.equal(withGoal.includes('【执行模式：目标】'), true);
  assert.equal(withGoal.includes('做完报销网页'), true);
});

test('setDirectiveStatus records ok/failed and ignores other values', async t => {
  const store = await makeStore(t);
  const card = await store.create({ title: 'T', requirement: 'R', directiveMode: 'plan' });
  assert.equal((await store.setDirectiveStatus(card.id, 'ok')).directiveStatus, 'ok');
  assert.equal((await store.setDirectiveStatus(card.id, 'weird')).directiveStatus, '');
});

test('waitForAgent returns the live agent or null on timeout/missing service', async () => {
  assert.equal(await waitForAgent({ agents: undefined, sessionId: 's1' }), null);
  const agents = { get: id => (id === 'live' ? { id } : undefined) };
  assert.deepEqual(await waitForAgent({ agents, sessionId: 'live' }), { id: 'live' });
  const started = Date.now();
  assert.equal(await waitForAgent({ agents: { get: () => undefined }, sessionId: 'none', timeoutMs: 150 }), null);
  assert.ok(Date.now() - started >= 100, '应等待到时超时');
});

test('applyDirectiveMode calls goals.create for goal and planMode.set for plan', async () => {
  const agent = { id: 's1' };
  const created = [];
  const goalsOk = await applyDirectiveMode({
    agent,
    mode: 'goal',
    text: '目标内容',
    services: { goals: { create: (a, req) => { created.push({ a, req }); return {}; } } },
  });
  assert.deepEqual(goalsOk, { ok: true });
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].req, { objective: '目标内容' });

  const sets = [];
  const planOk = await applyDirectiveMode({
    agent,
    mode: 'plan',
    services: { planMode: { set: (a, v) => { sets.push({ a, v }); return 'committed'; } } },
  });
  assert.deepEqual(planOk, { ok: true });
  assert.deepEqual(sets[0], { a: agent, v: true });

  // 缺服务与缺 agent 都降级为失败原因，不抛错
  const noGoals = await applyDirectiveMode({ agent, mode: 'goal', text: 'x', services: {} });
  assert.equal(noGoals.ok, false);
  assert.match(noGoals.reason, /goals/);
  const noAgent = await applyDirectiveMode({ agent: null, mode: 'plan', services: {} });
  assert.equal(noAgent.ok, false);
  assert.match(noAgent.reason, /agent/);

  // goal 模式必须带内容
  const emptyGoal = await applyDirectiveMode({
    agent, mode: 'goal', text: '', services: { goals: { create: () => ({}) } },
  });
  assert.equal(emptyGoal.ok, false);
});
