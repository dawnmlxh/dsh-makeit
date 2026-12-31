import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeCompletion, verifyJudgeEvidence } from '../lib/judge.js';

const card = { id: 'csv', requirement: '导出 CSV', acceptanceItems: [
  { id: 'rows', text: '导出 50 条数据' },
  { id: 'unique', text: '所有 ID 唯一' },
] };

function claimed(rows, unique = rows) {
  return { status: 'complete', reason: rows, summary: '全部达标', acceptance: [
    { id: 'rows', verdict: 'met', evidence: rows },
    { id: 'unique', verdict: 'met', evidence: unique },
  ] };
}

function check(output, rows, unique) {
  const info = { verificationOutputs: [output] };
  const result = verifyJudgeEvidence(card, info, claimed(rows, unique));
  assert.deepEqual(verifyJudgeEvidence(card, info, result), result);
  return result;
}

test('matched shell output containing just a date cannot verify CSV rows or distinct IDs', async () => {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, data: { callId: 'date', name: 'shell', arguments: '{"command":"date"}' } },
    { type: 'tool/result', seq: 3, data: { message: { role: 'tool', toolCallId: 'date',
      content: [{ type: 'text', text: 'Date: 2026-12-31' }] } } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const result = await judgeCompletion({ card, events, generate: async () =>
    JSON.stringify({ ...claimed('有50条「2026」', 'ID 唯一“Date: 2026-12-31”'), verdict: 'complete' }) });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.summary, '');
  assert.deepEqual(result.acceptance.map(a => a.verdict), ['uncertain', 'uncertain']);
});

test('numbers, timestamps and generic claims do not ground even an individual verdict or summary', () => {
  for (const text of ['2026', '2034年1月2日', '生成时间：2034-01-02', '2026-12-31T14:20:01.000Z',
    'Date: 2026-12-31', 'generated at 2034/01/02', 'passed!', '测试通过']) {
    const output = text + '\n无重复';
    const result = check(output, '已核实「' + text + '」', '无重复');
    assert.equal(result.acceptance[0].verdict, 'uncertain', text);
    const noList = verifyJudgeEvidence({}, { verificationOutputs: [output] }, claimed(text));
    assert.equal(noList.status, 'uncertain', text);
  }
});

test('partial numbers and incomplete words are not exact observations', () => {
  const result = check('150 rows, nonunique', '50 rows', 'unique');
  assert.deepEqual(result.acceptance.map(a => a.verdict), ['uncertain', 'uncertain']);
});

test('wrapping the same single observation in different claims cannot prove two checks', () => {
  const result = check('rows=50', '数量正确「rows=50」', '没有重复 "rows=50"');
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(result.acceptance.map(a => a.verdict), ['uncertain', 'uncertain']);
});

test('separate brief observations and combined reports remain valid', () => {
  for (const output of ['rows=50 unique=50', '50 rows, 50 unique IDs', '共50条，无重复', '{"rows":50,"unique":50}']) {
    assert.equal(check(output, output).status, 'complete', output);
  }
  assert.equal(check('共50条，无重复', '导出「50条」', '无重复').status, 'complete');
  assert.equal(check('rows=50 unique=50', 'rows=50', 'unique=50').status, 'complete');
  assert.equal(check('unique=50 rows=50', 'unique=50 rows=50', 'unique=50').status, 'complete');
});
