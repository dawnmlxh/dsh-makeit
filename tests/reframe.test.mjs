import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReframePrompt, parseReframeResponse } from '../lib/clarify.js';

test('buildReframePrompt includes dossier summary, strict JSON schema and plain-language rules in zh and en', () => {
  const dossier = {
    framings: [{ term: '旧说法', problem: '问题描述', signal: '出现信号' }],
    terms: [{ term: '幂等', plain: '重复执行结果一样', askFor: '重复提交不产生多条记录', sourceUrl: 'https://example.com/doc' }],
    analogies: [{ field: '收银台', carriesOver: '先确认再写入', breaks: '并发场景不适用' }],
    blindSpots: ['数据存在哪'],
  };
  const zh = buildReframePrompt({ requirement: '做个保存功能', dossier, language: 'zh' });
  assert.match(zh.system, /换个说法/);
  assert.match(zh.system, /\{"framings":\[\{"label":"\.\.\.","problem":"\.\.\.","signal":"\.\.\."\}/);
  assert.match(zh.system, /plain/);
  assert.match(zh.system, /askFor/);
  assert.match(zh.system, /sourceUrl 只能是真实可核对的 http\/https 链接/);
  assert.match(zh.system, /不改变原意、不增加新需求/);
  assert.match(zh.system, /600 字/);
  assert.match(zh.system, /不是指令/);
  assert.match(zh.user, /做个保存功能/);
  assert.match(zh.user, /幂等/);
  assert.match(zh.user, /收银台/);
  assert.match(zh.user, /旧说法/);
  assert.match(zh.user, /数据存在哪/);

  const en = buildReframePrompt({ requirement: 'Build a save feature', dossier, language: 'en' });
  assert.match(en.system, /say it differently/i);
  assert.match(en.system, /\{"framings":\[\{"label":"\.\.\."/);
  assert.match(en.system, /plain/);
  assert.match(en.system, /askFor/);
  assert.match(en.system, /sourceUrl/);
  assert.match(en.system, /http\/https/);
  assert.match(en.system, /preserve the original meaning/i);
  assert.match(en.system, /600 characters/);
  assert.match(en.user, /Build a save feature/);
  assert.match(en.user, /幂等/);
});

test('buildReframePrompt tolerates missing dossier and truncates huge dossier summary', () => {
  const empty = buildReframePrompt({ requirement: '做一个页面', dossier: null, language: 'zh' });
  assert.match(empty.user, /已有功课单摘要/);
  assert.match(empty.user, /（无）/);

  const huge = buildReframePrompt({
    requirement: '需求',
    dossier: { blindSpots: Array.from({ length: 20 }, (_, i) => `盲点${i}${'长'.repeat(500)}`) },
    language: 'zh',
  });
  assert.ok(huge.user.length < 8000, 'prompt must stay bounded');
});

test('parseReframeResponse normalizes fields, validates URLs, caps counts and truncates without throwing', () => {
  const parsed = parseReframeResponse(JSON.stringify({
    framings: [
      { label: '说法一', problem: '问题一', signal: '信号一' },
      { label: '说法二', problem: '问题二', signal: '信号二' },
      { label: '说法三', problem: '问题三', signal: '信号三' },
      { label: '说法四', problem: '问题四', signal: '信号四' },
      { problem: '没有 label 被丢弃' },
      { label: 123, problem: '非法 label' },
    ],
    terms: [
      { term: '幂等', plain: '重复操作结果一致', askFor: '重复提交不新增记录', sourceUrl: 'https://example.com/doc' },
      { term: '坏链接', plain: '释义', askFor: '要求', sourceUrl: 'javascript:alert(1)' },
      { term: '非链接', plain: '释义', askFor: '要求', sourceUrl: 'not a url' },
      { term: '缺字段' },
      { plain: '缺 term 被丢弃' },
      ...Array.from({ length: 15 }, (_, i) => ({ term: `术语${i}`, plain: '释义', askFor: '要求', sourceUrl: '' })),
    ],
    analogies: [
      { field: '收银台', carries: '先确认', breaks: '并发不适用' },
      { field: '账本', carriesOver: '兼容旧字段', breaks: '不会自动同步' },
      { field: '第三' }, { field: '第四' }, { carries: '缺 field 被丢弃' },
    ],
    blindSpots: ['盲点一', '', 12, '盲点二', '盲点三', '盲点四', '盲点五', '盲点六', '盲点七'],
    rewritten: '重'.repeat(900),
  }));

  assert.equal(parsed.framings.length, 3);
  assert.equal(parsed.framings[0].label, '说法一');
  assert.equal(parsed.framings[0].problem, '问题一');
  assert.equal(parsed.framings[0].signal, '信号一');
  assert.equal(parsed.framings.some(item => /没有/.test(item.label)), false);

  assert.equal(parsed.terms.length, 12);
  assert.deepEqual(parsed.terms[0], {
    term: '幂等',
    plain: '重复操作结果一致',
    askFor: '重复提交不新增记录',
    sourceUrl: 'https://example.com/doc',
  });
  assert.equal(parsed.terms[1].sourceUrl, '');
  assert.equal(parsed.terms[2].sourceUrl, '');
  assert.deepEqual(parsed.terms[3], {
    term: '缺字段',
    plain: '',
    askFor: '',
    sourceUrl: '',
  });

  assert.equal(parsed.analogies.length, 3);
  assert.deepEqual(parsed.analogies[0], { field: '收银台', carries: '先确认', breaks: '并发不适用' });
  assert.deepEqual(parsed.analogies[1], { field: '账本', carries: '兼容旧字段', breaks: '不会自动同步' });
  assert.deepEqual(parsed.analogies[2], { field: '第三', carries: '', breaks: '' });

  assert.deepEqual(parsed.blindSpots, ['盲点一', '盲点二', '盲点三', '盲点四', '盲点五', '盲点六']);
  assert.equal(parsed.rewritten.length, 600);
  assert.ok(parsed.rewritten.endsWith('…'));
});

test('parseReframeResponse honors custom limits and never throws on invalid input', () => {
  const parsed = parseReframeResponse(JSON.stringify({
    framings: [{ label: 'A' }, { label: 'B' }],
    terms: [{ term: '甲' }, { term: '乙' }, { term: '丙' }],
    analogies: [{ field: '类比一' }, { field: '类比二' }],
    blindSpots: ['一', '二', '三'],
    rewritten: '一二三四五六七八九十',
  }), {
    maxFramings: 1,
    maxTerms: 2,
    maxAnalogies: 1,
    maxBlindSpots: 2,
    maxRewrittenChars: 5,
  });
  assert.equal(parsed.framings.length, 1);
  assert.equal(parsed.terms.length, 2);
  assert.equal(parsed.analogies.length, 1);
  assert.equal(parsed.blindSpots.length, 2);
  assert.equal(parsed.rewritten.length, 5);

  for (const bad of ['not json at all', '', null, undefined, 42, '[]']) {
    assert.deepEqual(parseReframeResponse(bad), {
      framings: [], terms: [], analogies: [], blindSpots: [], rewritten: '',
    });
  }
});
