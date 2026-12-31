import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { createTaskCardsTool, SessionPerceptor, TaskCardOperations, TaskCardStore } from '../index.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-submission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TaskCardStore({ file: join(dir, 'cards.json') });
  let run = 0;
  const ops = new TaskCardOperations({ store, startSession: async () => ({ sessionId: `run-${++run}` }) });
  const derive = t.mock.fn(async () => ['导出 CSV']);
  const tool = createTaskCardsTool(ops, derive);
  const call = async (args, agent) => {
    const result = await tool.execute(args, { agent });
    // 直接调用 execute 不经过宿主的返回值校验，按宿主 schema 补验单卡和列表。
    assert.deepEqual(validateJsonSchemaValue(tool.output.schema, result), []);
    return result;
  };
  const created = await call({ action: 'create', requirement: '导出 CSV', start: true }, { session: { header: { id: 'origin' } } });
  assert.equal(derive.mock.calls[0].arguments[0].sessionId, 'origin');
  assert.deepEqual(created.card.sessions, ['run-1']);
  return { store, ops, call, id: created.card.id, agent: { session: { id: created.sessionId } } };
}

test('makeit submission waits for a verified turn, then preserves the signed review on dissent', async t => {
  const { store, ops, call, id, agent } = await fixture(t);
  const output = 'csv-export: 12 tests passed';
  await call({ action: 'evidence', id, itemId: 'a1', evidence: output }, agent);
  const args = { action: 'complete', id, summary: '导出用例已运行' };
  const submitted = await call(args, agent);
  assert.equal(submitted.card.machineVerified, false);
  assert.equal(submitted.card.completed, false);
  assert.equal(submitted.card.autoCheck.status, 'pending');
  assert.equal(submitted.card.autoCheck.summary, args.summary);
  assert.match(submitted.message, /报验/);
  assert.match((await call({ action: 'list' })).message, /待独立复核/);
  assert.match((await call({ action: 'get', id })).message, /报验摘要：导出用例已运行/);

  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, data: { callId: 'run', name: 'shell', arguments: '{"command":"node --test"}' } },
    { type: 'tool/result', seq: 3, data: { message: { role: 'tool', toolCallId: 'run', content: [{ type: 'text', text: output }] } } },
    { type: 'tool/call', seq: 4, data: { callId: 'submit', name: 'makeit', arguments: JSON.stringify(args) } },
    { type: 'tool/result', seq: 5, data: { message: { role: 'tool', toolCallId: 'submit', content: [{ type: 'text', text: submitted.message }] } } },
    { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const perceptor = new SessionPerceptor({
    store,
    readSession: async () => ({ events }),
    judge: async () => ({
      status: 'complete', summary: 'CSV 导出通过复核',
      acceptance: [{ id: 'a1', verdict: 'met', evidence: output }],
    }),
  });
  t.after(() => perceptor.dispose());
  await perceptor.onSessionEvent(agent.session, events.at(-1));
  const reviewed = await call({ action: 'get', id });
  assert.equal(reviewed.card.machineVerified, true);
  assert.equal(reviewed.card.completed, false);
  assert.match(reviewed.message, /待人工确认/);
  assert.match(reviewed.message, /CSV 导出通过复核/);
  await ops.setAcceptance({ id, itemId: 'a1', checked: true });
  await ops.approve({ id });
  const dissent = await call({ action: 'reject', id, feedback: '还需检查编码' }, agent);
  assert.match(dissent.message, /追加异议/);
  assert.equal(dissent.card.completed, true);
  assert.equal(dissent.card.completionSummary, 'CSV 导出通过复核');
  assert.deepEqual(dissent.card.autoCheck, reviewed.card.autoCheck);
  assert.equal((await store.get(id)).history.at(-1).kind, 'agent_dissent');
});

test('get and list require a fresh session after edits and only the host can identify it', async t => {
  const { ops, call, id, agent } = await fixture(t);
  await ops.update({ id, requirement: '改为导出 PDF' });
  const detail = await call({ action: 'get', id });
  assert.equal(detail.card.requiresNewSession, true);
  assert.match(detail.message, /需开启新会话/);
  assert.equal((await call({ action: 'list' })).cards[0].requiresNewSession, true);
  const args = { action: 'complete', id, summary: '已验证 PDF' };
  await assert.rejects(call(args, agent), /需求已修改.*新会话/);
  const started = await call({ action: 'start', id }, agent);
  assert.deepEqual(started.card.sessions, ['run-1', 'run-2']);
  assert.equal(started.card.requiresNewSession, false);
  assert.equal((await call({ action: 'list' })).cards[0].requiresNewSession, false);
  const spoofed = { ...args, sessionId: started.sessionId };
  await assert.rejects(call(spoofed, agent), /最新关联会话/);
  await assert.rejects(call(spoofed), /最新关联会话/);
  const submitted = await call(args, { id: started.sessionId });
  assert.equal(submitted.card.autoCheck.sessionId, started.sessionId);
  assert.equal(submitted.card.autoCheck.status, 'pending');
});
