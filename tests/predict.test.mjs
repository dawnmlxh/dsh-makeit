import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRequirementContinuationPrompt,
  buildFeedbackSuggestionPrompt,
  sanitizeSuggestion,
  predictInput,
} from '../lib/predict.js';

test('buildRequirementContinuationPrompt enforces concise continuation rules and keeps the trailing text', () => {
  const long = `HEAD${'x'.repeat(1995)}TAIL`;
  const zh = buildRequirementContinuationPrompt({ text: long, title: '报销表', language: 'zh' });
  assert.match(zh.system, /MakeIt 面板『原始需求』输入框里正在写的想法/);
  assert.match(zh.system, /1–2 小句、≤40 字、可直接拼接/);
  assert.match(zh.system, /不要复述已有文字/);
  assert.match(zh.system, /不要加引号、不要解释、不要 JSON/);
  assert.match(zh.system, /输出空字符串/);
  assert.ok(zh.user.includes('x'.repeat(1995) + 'TAIL'));
  assert.equal(zh.user.includes('HEAD'), false, 'continuous input keeps the trailing 2000 chars');
  assert.match(zh.user, /报销表/);

  const en = buildRequirementContinuationPrompt({ text: 'Build a dashboard', title: 'Dashboard', language: 'en' });
  assert.match(en.system, /1–2 short clauses/);
  assert.match(en.system, /≤40 characters/);
  assert.match(en.system, /do not repeat existing text/i);
  assert.match(en.system, /empty string/);
  assert.match(en.user, /Build a dashboard/);
  assert.match(en.user, /Dashboard/);
});

test('buildFeedbackSuggestionPrompt includes judge reason, acceptance labels and completion summary', () => {
  const card = {
    title: '报销表页面',
    requirement: '做一个可以拖入 Excel 的报销表',
    completionSummary: '已经实现表格和汇总',
    autoCheck: { reason: '按钮点击没有反应，导出也失败' },
    acceptanceItems: [
      { text: '点击提交按钮有反应', machineVerdict: 'unmet', humanChecked: true },
      { text: '能够导出表格', machineVerdict: '', humanChecked: false },
      ...Array.from({ length: 9 }, (_, index) => ({ text: `额外未满足项${index + 1}`, machineVerdict: 'unmet', humanChecked: false })),
    ],
    lastFeedback: '上一轮按钮还是点不动',
  };
  const zh = buildFeedbackSuggestionPrompt({ card, language: 'zh' });
  assert.match(zh.system, /要给这张任务卡写返工反馈/);
  assert.match(zh.system, /≤60 字/);
  assert.match(zh.system, /不得编造卡片里没有的问题/);
  assert.match(zh.system, /输出空字符串/);
  assert.match(zh.user, /报销表页面/);
  assert.match(zh.user, /做一个可以拖入 Excel 的报销表/);
  assert.match(zh.user, /已经实现表格和汇总/);
  assert.match(zh.user, /按钮点击没有反应，导出也失败/);
  assert.match(zh.user, /\[未满足\] 点击提交按钮有反应/);
  assert.match(zh.user, /\[未勾选\] 能够导出表格/);
  assert.match(zh.user, /上一轮按钮还是点不动/);
  assert.ok(zh.user.includes('额外未满足项7'));
  assert.equal(zh.user.includes('额外未满足项8'), false, 'unmet items cap at 8');

  const en = buildFeedbackSuggestionPrompt({ card, language: 'en' });
  assert.match(en.system, /rework feedback/);
  assert.match(en.system, /≤60 characters/);
  assert.match(en.system, /do not invent problems/i);
  assert.match(en.user, /\[Unmet\]/);
  assert.match(en.user, /\[Unchecked\]/);
});

test('sanitizeSuggestion strips fences, quotes, prefixes, extra lines and caps at 120 chars', () => {
  assert.equal(sanitizeSuggestion('  “用户：请修复按钮”  '), '请修复按钮');
  assert.equal(sanitizeSuggestion('```text\n反馈：第一行\n第二行\n```'), '第一行');
  assert.equal(sanitizeSuggestion('建议："按钮没有反应"'), '按钮没有反应');
  assert.equal(sanitizeSuggestion('\n  \n'), '');
  assert.equal(sanitizeSuggestion('   '), '');
  assert.equal(sanitizeSuggestion(null), '');
  assert.equal(sanitizeSuggestion('a'.repeat(140)).length, 120);
  assert.equal(sanitizeSuggestion('你好    世界\n第二行'), '你好 世界');
});

test('predictInput skips short requirements and propagates request arguments and sanitization', async () => {
  let called = 0;
  const short = await predictInput({
    field: 'requirement',
    text: 'abc',
    generate: async () => { called += 1; return '不应调用'; },
  });
  assert.equal(short, '');
  assert.equal(called, 0);

  let seen = null;
  const suggestion = await predictInput({
    field: 'requirement',
    text: '做一个报销页面',
    title: '报销',
    language: 'zh',
    timeoutMs: 9000,
    sessionId: 'sess-predict',
    generate: async args => {
      seen = args;
      return { text: '用户："，支持拖入 Excel"' };
    },
  });
  assert.equal(suggestion, '，支持拖入 Excel');
  assert.ok(seen);
  assert.equal(seen.maxTokens, 64);
  assert.equal(seen.timeoutMs, 8000);
  assert.equal(seen.purpose, 'predict');
  assert.equal(seen.sessionId, 'sess-predict');
  assert.match(seen.system, /原始需求/);
  assert.match(seen.user, /做一个报销页面/);

  const fromString = await predictInput({
    field: 'requirement',
    text: '做一个报销页面',
    generate: async () => '，可以导出',
  });
  assert.equal(fromString, '，可以导出');
});

test('predictInput uses feedback card context and degrades on failure or timeout without throwing', async () => {
  let feedbackSeen = null;
  const card = {
    title: '反馈卡',
    requirement: '做一个页面',
    autoCheck: { reason: '按钮无响应' },
    acceptanceItems: [{ text: '按钮可点击', machineVerdict: 'unmet', humanChecked: false }],
  };
  const suggestion = await predictInput({
    field: 'feedback',
    text: '',
    card,
    generate: async args => {
      feedbackSeen = args;
      return '按钮还是点不动';
    },
  });
  assert.equal(suggestion, '按钮还是点不动');
  assert.match(feedbackSeen.system, /返工反馈/);
  assert.match(feedbackSeen.user, /按钮无响应/);
  assert.match(feedbackSeen.user, /按钮可点击/);
  assert.equal(feedbackSeen.timeoutMs, 6000);

  assert.equal(await predictInput({
    field: 'requirement',
    text: '做一个页面',
    generate: async () => { throw new Error('model down'); },
  }), '');
  assert.equal(await predictInput({
    field: 'requirement',
    text: '做一个页面',
    generate: async () => { throw new Error('model down later'); },
  }), '');
  assert.equal(await predictInput({
    field: 'requirement',
    text: '做一个页面',
    timeoutMs: 20,
    generate: () => new Promise(() => {}),
  }), '');
  assert.equal(await predictInput({ field: 'other', text: '做一个页面', generate: async () => 'x' }), '');
});
