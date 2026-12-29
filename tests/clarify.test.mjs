import test from 'node:test';
import assert from 'node:assert/strict';
import { clarifyRequirement, parseClarifyOutput, buildClarifyPrompt, normalizeClarifyHistory, combineAnswersIntoRequirement } from '../lib/clarify.js';

test('vague requirement asks clarification questions and parses fenced model JSON', async () => {
  const result = await clarifyRequirement({
    requirement: '做个计算器',
    generate: async () => ({
      text: '```json\n{"clear":false,"questions":[{"id":"q1","question":"给谁用、在哪个平台运行？"},{"id":"q2","question":"需要哪些运算和功能边界？"}],"refinedRequirement":"","summary":""}\n```',
      route: 'test/model',
    }),
  });
  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.round, 1);
  assert.equal(result.questions.length, 2);
  assert.match(result.questions[0], /平台/);
  assert.equal(result.model, 'test/model');
});

test('clarification with answers yields a refined requirement and marks clarified', async () => {
  const history = [{ questions: ['平台？', '功能？'], answer: '网页版，四则运算，不需要历史记录' }];
  let seenPrompt;
  const result = await clarifyRequirement({
    requirement: '做个计算器',
    title: '计算器',
    history,
    generate: async args => {
      seenPrompt = args;
      return {
        text: JSON.stringify({
          clear: true,
          questions: [],
          refinedRequirement: '做一个网页版计算器，只支持四则运算，不保存历史记录，验收时验证各运算结果正确。',
          summary: '网页版四则运算计算器，无历史记录。',
        }),
      };
    },
  });
  assert.equal(result.status, 'clear');
  assert.equal(result.clarified, true);
  assert.match(result.refinedRequirement, /网页版计算器/);
  assert.match(result.refinedRequirement, /不保存历史记录/);
  assert.match(result.summary, /无历史记录/);
  assert.match(seenPrompt.user, /网页版，四则运算，不需要历史记录/);
  assert.match(seenPrompt.system, /第 2\/3 轮/);
});

test('last allowed round forces convergence even if model still asks questions', async () => {
  const history = [
    { questions: ['平台？'], answer: '网页' },
    { questions: ['功能？'], answer: '四则运算' },
  ];
  let mustFinalizeSeen = false;
  const result = await clarifyRequirement({
    requirement: '做个计算器',
    history,
    generate: async args => {
      mustFinalizeSeen = /必须返回 clear=true/.test(args.system) && /最后一轮/.test(args.user);
      return { text: JSON.stringify({ clear: false, questions: ['还要历史记录吗？'], refinedRequirement: '', summary: '' }) };
    },
  });
  assert.equal(mustFinalizeSeen, true);
  assert.equal(result.status, 'clear');
  assert.equal(result.round, 3);
  assert.equal(result.clarified, true);
  assert.match(result.refinedRequirement, /做个计算器/);
  assert.match(result.refinedRequirement, /用户回答：网页/);
  assert.match(result.refinedRequirement, /用户回答：四则运算/);
});

test('already answered max rounds finalizes deterministically without calling model', async () => {
  const history = [
    { questions: ['a'], answer: '1' },
    { questions: ['b'], answer: '2' },
    { questions: ['c'], answer: '3' },
  ];
  let called = false;
  const result = await clarifyRequirement({
    requirement: '原始需求',
    history,
    generate: async () => { called = true; return '{}'; },
  });
  assert.equal(called, false);
  assert.equal(result.status, 'clear');
  assert.equal(result.clarified, true);
  assert.match(result.refinedRequirement, /用户回答：3/);
});

test('model failure fails open with original requirement and skipped flag', async () => {
  const result = await clarifyRequirement({
    requirement: '做一个页面',
    generate: async () => { throw new Error('model offline'); },
  });
  assert.equal(result.status, 'clear');
  assert.equal(result.skipped, true);
  assert.equal(result.refinedRequirement, '做一个页面');
  assert.equal(result.clarified, false);
  assert.match(result.reason, /model offline/);
});

test('clarification parser defaults to up to 6 questions and respects explicit maxQuestions', () => {
  const parsed = parseClarifyOutput('前言 {"clear":false,"questions":["a","b","c","d",{"question":"e"}],"refinedRequirement":"","summary":""} 后记');
  assert.equal(parsed.clear, false);
  assert.deepEqual(parsed.questions, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(parseClarifyOutput('{"clear":false,"questions":["a","b","c","d"]}', 3).questions, ['a', 'b', 'c']);
  assert.throws(() => parseClarifyOutput('{"questions":[]}'), /clear/);
  assert.throws(() => parseClarifyOutput('not json'), /JSON/);
});

test('history normalization keeps only answered rounds and prompt includes requirements', () => {
  const normalized = normalizeClarifyHistory([
    { questions: ['q1'], answer: 'a1' },
    { questions: ['q2'], answer: '' },
    { questions: [], answer: 'a3' },
    'bad',
  ]);
  assert.deepEqual(normalized, [{ questions: ['q1'], answer: 'a1' }]);
  const prompt = buildClarifyPrompt({ requirement: '需求', title: '标题', history: normalized, round: 2, mustFinalize: false });
  assert.match(prompt.user, /标题/);
  assert.match(prompt.user, /a1/);
  assert.match(prompt.system, /上限 3）|上限 6）/);
  assert.match(prompt.system, /不读取用户工作区、记忆或本机文件/);
  assert.match(prompt.system, /不要声称自己没有访问权限/);
});

test('empty requirement is rejected before any model call', async () => {
  let called = false;
  await assert.rejects(
    () => clarifyRequirement({ requirement: '   ', generate: async () => { called = true; return '{}'; } }),
    /需求描述不能为空/,
  );
  assert.equal(called, false);
});

test('custom clarification round and question limits flow through prompt, parsing and history', async () => {
  const history = [{ questions: ['平台？', '功能？', '保存记录吗？', '支持小数吗？'], answer: '网页版，四则运算，不保存历史，支持小数' }];
  let seenPrompt;
  let seenMaxTokens;
  const result = await clarifyRequirement({
    requirement: '做个计算器',
    history,
    maxRounds: 3,
    maxQuestions: 4,
    generate: async args => {
      seenPrompt = args;
      seenMaxTokens = args.maxTokens;
      return {
        text: JSON.stringify({
          clear: false,
          questions: ['q1', 'q2', 'q3', 'q4', 'q5'],
          refinedRequirement: '',
          summary: '',
        }),
      };
    },
  });
  assert.ok(seenMaxTokens >= 3200);
  assert.match(seenPrompt.system, /上限 4）/);
  assert.match(seenPrompt.user, /第 2 轮 \/ 最多 3 轮/);
  assert.match(seenPrompt.user, /支持小数吗/);
  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.round, 2);
  assert.equal(result.maxRounds, 3);
  assert.deepEqual(result.questions, ['q1', 'q2', 'q3', 'q4']);
});

test('custom maxRounds forces convergence on the configured final round', async () => {
  const history = [{ questions: ['平台？'], answer: '网页版' }];
  let mustFinalizeSeen = false;
  const result = await clarifyRequirement({
    requirement: '做一个只读页面',
    history,
    maxRounds: 2,
    maxQuestions: 2,
    generate: async args => {
      mustFinalizeSeen = /必须返回 clear=true/.test(args.system) && /第 2 轮 \/ 最多 2 轮/.test(args.user);
      return { text: JSON.stringify({ clear: false, questions: ['还需确认吗？'], refinedRequirement: '', summary: '' }) };
    },
  });
  assert.equal(mustFinalizeSeen, true);
  assert.equal(result.status, 'clear');
  assert.equal(result.round, 2);
  assert.equal(result.clarified, true);
  assert.match(result.refinedRequirement, /网页版/);
});

test('clarification parser keeps options, recommended, and why while dropping out-of-range recommendations', () => {
  const parsed = parseClarifyOutput(JSON.stringify({
    clear: false,
    questions: [
      {
        id: 'style',
        question: '成品更接近哪种风格？',
        why: '资料没有约定视觉风格，会影响页面结构。',
        options: [{ label: '极简工具' }, { label: '编辑杂志' }, { label: '卡片看板' }, { label: '其他' }, { label: '第五个丢弃' }],
        recommended: 1,
      },
      {
        id: 'scope',
        question: '需要移动端吗？',
        options: [{ label: '是' }, { label: '否' }],
        recommended: 9,
      },
    ],
    refinedRequirement: '',
    summary: '',
  }), 3);
  assert.deepEqual(parsed.questions, ['成品更接近哪种风格？', '需要移动端吗？']);
  assert.equal(parsed.questionItems[0].id, 'style');
  assert.equal(parsed.questionItems[0].why, '资料没有约定视觉风格，会影响页面结构。');
  assert.equal(parsed.questionItems[0].options.length, 4);
  assert.equal(parsed.questionItems[0].recommended, 1);
  assert.equal(parsed.questionItems[1].recommended, undefined);
  assert.equal(parsed.questionItems[1].why, undefined);
});

test('clarification prompt uses research to ask only unresolved trade-offs and honors forceFinalize', async () => {
  let seenPrompt;
  const research = {
    status: 'ok',
    dossier: {
      howItIsDone: ['通常做成单页工具'],
      deliverable: '浏览器可打开的搜索页',
      howToRun: '本地起服务打开页面',
      acceptance: ['能搜索'],
      openQuestions: ['品牌配色'],
    },
  };
  const result = await clarifyRequirement({
    requirement: '做一个搜索页',
    research,
    history: [{ questions: ['平台？'], answer: '网页' }],
    generate: async args => {
      seenPrompt = args;
      return {
        text: JSON.stringify({
          clear: false,
          questions: [{
            id: 'color', question: '配色偏好？', why: '资料未给出品牌色',
            options: [{ label: '深色' }, { label: '浅色' }], recommended: 0,
          }],
          refinedRequirement: '', summary: '',
        }),
      };
    },
  });
  assert.match(seenPrompt.system, /只问功课资料里查不到的取舍/);
  assert.match(seenPrompt.user, /前期功课摘要/);
  assert.match(seenPrompt.user, /浏览器可打开的搜索页/);
  assert.match(seenPrompt.user, /品牌配色/);
  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.questionItems[0].why, '资料未给出品牌色');
  assert.equal(result.questionItems[0].recommended, 0);

  let finalizeSeen = false;
  const forced = await clarifyRequirement({
    requirement: '做一个搜索页',
    research,
    history: [{ questions: ['平台？'], answer: '网页' }],
    forceFinalize: true,
    generate: async args => {
      finalizeSeen = /必须返回 clear=true/.test(args.system);
      return { text: JSON.stringify({ clear: false, questions: ['还需要问吗？'], refinedRequirement: '', summary: '' }) };
    },
  });
  assert.equal(finalizeSeen, true);
  assert.equal(forced.status, 'clear');
  assert.match(forced.refinedRequirement, /网页/);
});

test('clarify history preserves per-question answers, note-only rounds and truncates note', () => {
  const history = normalizeClarifyHistory([{
    questions: [{ id: 'color', question: '配色？' }, { id: 'scope', question: '范围？' }],
    answers: [{ id: 'color', answer: '深色' }],
    note: '还要支持导出，' + '补充'.repeat(2100),
  }]);
  assert.equal(history.length, 1);
  assert.equal(history[0].answers[0].answer, '深色');
  assert.equal(history[0].answers[1].answer, '');
  assert.equal(history[0].note.length, 4000);

  const noteOnly = normalizeClarifyHistory([{
    questions: [{ id: 'scope', question: '范围？' }],
    answers: [],
    note: '只补充范围',
  }]);
  assert.equal(noteOnly.length, 1);
  assert.equal(noteOnly[0].note, '只补充范围');

  const prompt = buildClarifyPrompt({
    requirement: '做页面',
    history: history.slice(0, 1).map(round => ({ ...round, note: '还要支持导出' })),
    round: 2,
    mustFinalize: false,
  });
  assert.match(prompt.user, /用户补充：还要支持导出/);
  const merged = combineAnswersIntoRequirement('做页面', [{ ...history[0], note: '还要支持导出' }]);
  assert.match(merged, /深色/);
  assert.match(merged, /用户补充：还要支持导出/);
});

test('forceFinalize with no new answers converges without fabricating answers', async () => {
  const emptyRound = normalizeClarifyHistory([{ questions: [{ id: 'q1', question: '范围？' }], answers: [] }]);
  assert.deepEqual(emptyRound, []);

  let calls = 0;
  const forced = await clarifyRequirement({
    requirement: '原始需求',
    history: [],
    forceFinalize: true,
    maxRounds: 3,
    generate: async () => {
      calls += 1;
      return JSON.stringify({
        clear: false,
        questions: [{ id: 'q1', question: '还问范围吗？', options: [{ label: '仅本地' }], recommended: 0 }],
        refinedRequirement: '', summary: '',
      });
    },
  });
  assert.equal(calls, 1);
  assert.equal(forced.status, 'clear');
  assert.equal(forced.refinedRequirement, '原始需求');

  const failedModel = await clarifyRequirement({
    requirement: '原始需求',
    history: [],
    forceFinalize: true,
    generate: async () => { throw new Error('model down'); },
  });
  assert.equal(failedModel.status, 'clear');
  assert.equal(failedModel.refinedRequirement, '原始需求');
});

test('existing selections and note are kept during forced convergence', async () => {
  const forced = await clarifyRequirement({
    requirement: '做页面',
    history: [{
      questions: [{ id: 'color', question: '配色？' }, { id: 'scope', question: '范围？' }],
      answers: [{ id: 'color', answer: '深色' }],
      note: '需要导出',
    }],
    forceFinalize: true,
    generate: async () => JSON.stringify({ clear: false, questions: ['还需要问吗？'], refinedRequirement: '', summary: '' }),
  });
  assert.equal(forced.status, 'clear');
  assert.match(forced.refinedRequirement, /深色/);
  assert.match(forced.refinedRequirement, /需要导出/);
});

test('clarify prompt includes attachment context beyond 12000 characters', () => {
  const marker = '附件尾部标记-ATTACHMENT-TAIL';
  const prompt = buildClarifyPrompt({
    requirement: '分析附件',
    round: 1,
    mustFinalize: false,
    attachmentContext: `${'甲'.repeat(13000)}${marker}`,
  });
  assert.ok(prompt.user.includes(marker));
});

test('light clarification prompt enforces research-first one round and at most three questions', () => {
  const zh = buildClarifyPrompt({
    requirement: '做个页面',
    round: 1,
    mustFinalize: false,
    autoRounds: true,
    maxRounds: 6,
    maxQuestions: 6,
    mode: 'light',
  });
  assert.match(zh.system, /这是轻量澄清：你最多只能问 1 轮、最多 3 个问题/);
  assert.match(zh.system, /不耐烦/);
  assert.match(zh.system, /宁少勿滥/);
  assert.doesNotMatch(zh.system, /建议提出 4–/);
  assert.doesNotMatch(zh.system, /自动轮数模式/);
  assert.match(zh.user, /最多 2 轮/);

  const en = buildClarifyPrompt({
    requirement: 'Build a page',
    language: 'en',
    round: 1,
    mustFinalize: false,
    autoRounds: true,
    maxRounds: 6,
    maxQuestions: 6,
    mode: 'light',
  });
  assert.match(en.system, /Light clarification: you may ask at most 1 round and at most 3 questions/);
  assert.match(en.system, /impatient/);
  assert.match(en.user, /safety cap 2/);

  const thorough = buildClarifyPrompt({ requirement: '做个页面', round: 1, mustFinalize: false });
  assert.doesNotMatch(thorough.system, /这是轻量澄清/);
  assert.match(thorough.system, /本轮最多提 6 个问题（上限 6）/);
  assert.match(thorough.system, /impact/);
  assert.doesNotMatch(thorough.system, /建议提出 4–/);
});

test('thorough clarification prompt enforces question and answer quality', () => {
  const zh = buildClarifyPrompt({
    requirement: '做个页面',
    round: 2,
    mustFinalize: false,
    autoRounds: true,
    maxRounds: 8,
    maxQuestions: 6,
    mode: 'thorough',
  });
  assert.match(zh.system, /本轮最多提 6 个问题（上限 6）/);
  assert.match(zh.system, /只问『不回答就会做错或返工』/);
  assert.match(zh.system, /不回答就会做错或返工/);
  assert.match(zh.system, /按影响从高到低排序/);
  assert.match(zh.system, /禁止凑数/);
  assert.match(zh.system, /一题只问一件事/);
  assert.match(zh.system, /impact/);
  assert.match(zh.system, /recommendReason/);
  assert.match(zh.system, /detail/);
  assert.match(zh.system, /禁止「其他 \/ 都要 \/ 看情况 \/ 随便」/);
  assert.match(zh.system, /只针对该点追问 1 个更具体的问题/);
  assert.match(zh.system, /确认题/);
  assert.match(zh.system, /我理解你是 X，对吗？/);
  assert.match(zh.system, /按推荐继续/);
  assert.match(zh.system, /都行 \/ 随便 \/ 你决定 \/ 都可以/);
  assert.match(zh.system, /非推荐项/);
  assert.match(zh.system, /不得被默认值或推荐覆盖/);
  assert.match(zh.system, /已对齐：/);
  assert.match(zh.system, /采用推荐的假设：/);
  assert.doesNotMatch(zh.system, /4–6/);

  const en = buildClarifyPrompt({
    requirement: 'Build a page',
    language: 'en',
    round: 2,
    mustFinalize: false,
    autoRounds: true,
    maxRounds: 8,
    maxQuestions: 6,
    mode: 'thorough',
  });
  assert.match(en.system, /Ask at most 6 questions this round/);
  assert.match(en.system, /ask exactly one thing/);
  assert.match(en.system, /impact/);
  assert.match(en.system, /recommendReason/);
  assert.match(en.system, /detail/);
  assert.match(en.system, /confirmation question/);
  assert.match(en.system, /whatever \/ either \/ you decide \/ up to you/);
  assert.match(en.system, /non-recommended option/);
  assert.match(en.system, /Aligned:/);

  const light = buildClarifyPrompt({
    requirement: '做个页面',
    round: 1,
    mustFinalize: false,
    maxQuestions: 6,
    mode: 'light',
  });
  assert.match(light.system, /本轮最多提 3 个问题（上限 3）/);
  assert.match(light.system, /只针对该点追问 1 个更具体的问题/);
  assert.match(light.system, /一题只问一件事/);
});

test('clarification parser accepts impact, recommendReason and option detail with truncation', () => {
  const longImpact = '影'.repeat(260);
  const longReason = '荐'.repeat(260);
  const longDetail = '详'.repeat(150);
  const parsed = parseClarifyOutput(JSON.stringify({
    clear: false,
    questions: [
      {
        id: 'q1',
        question: '交付形态？',
        why: '确定入口',
        impact: longImpact,
        recommendReason: ` ${longReason} `,
        options: [{ label: '网页', detail: ` ${longDetail} ` }, '命令行工具'],
        recommended: 0,
      },
      {
        id: 'q2',
        question: '旧格式？',
        options: ['A', 'B'],
        recommended: 2,
      },
    ],
    refinedRequirement: '',
    summary: '',
  }));
  const first = parsed.questionItems[0];
  assert.equal(first.why, '确定入口');
  assert.equal(first.impact, '影'.repeat(200));
  assert.equal(first.impact.length, 200);
  assert.equal(first.recommendReason, '荐'.repeat(200));
  assert.equal(first.recommendReason.length, 200);
  assert.deepEqual(first.options, [
    { label: '网页', detail: '详'.repeat(120) },
    { label: '命令行工具' },
  ]);
  assert.equal(first.recommended, 0);
  const second = parsed.questionItems[1];
  assert.equal(second.impact, undefined);
  assert.equal(second.recommendReason, undefined);
  assert.equal(second.recommended, undefined);
  assert.deepEqual(second.options, [{ label: 'A' }, { label: 'B' }]);
});

test('light clarification asks at most three questions in the first round and omits auto round metadata', async () => {
  let seenSystem = '';
  const result = await clarifyRequirement({
    requirement: '做一个桌面工具',
    mode: 'light',
    autoRounds: true,
    maxRounds: 6,
    maxQuestions: 6,
    generate: async args => {
      seenSystem = args.system;
      return {
        text: JSON.stringify({
          clear: false,
          questions: ['问题一？', '问题二？', '问题三？', '问题四？', '问题五？', '问题六？'],
          refinedRequirement: '',
          summary: '',
        }),
        route: 'test/model',
      };
    },
  });
  assert.match(seenSystem, /这是轻量澄清/);
  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.round, 1);
  assert.deepEqual(result.questions, ['问题一？', '问题二？', '问题三？']);
  assert.equal(Object.hasOwn(result, 'autoRounds'), false);
  assert.equal(Object.hasOwn(result, 'maxRounds'), false);
});

test('light clarification converges immediately when clear and after one answered round', async () => {
  let seenSystem = '';
  const clear = await clarifyRequirement({
    requirement: '做一个计算器',
    mode: 'light',
    generate: async args => {
      seenSystem = args.system;
      return {
        text: JSON.stringify({
          clear: true,
          questions: [],
          refinedRequirement: '做一个网页版计算器',
          summary: '边界清晰',
        }),
      };
    },
  });
  assert.match(seenSystem, /这是轻量澄清/);
  assert.equal(clear.status, 'clear');
  assert.equal(clear.refinedRequirement, '做一个网页版计算器');
  assert.equal(Object.hasOwn(clear, 'autoRounds'), false);
  assert.equal(Object.hasOwn(clear, 'maxRounds'), false);

  let mustFinalizeSeen = false;
  const forced = await clarifyRequirement({
    requirement: '做一个网页',
    mode: 'light',
    history: [{ questions: ['平台？'], answer: '浏览器' }],
    generate: async args => {
      mustFinalizeSeen = /最后一轮/.test(args.system) && /第 2 轮/.test(args.system);
      return { text: JSON.stringify({ clear: false, questions: ['还要问吗？'], refinedRequirement: '', summary: '' }) };
    },
  });
  assert.equal(mustFinalizeSeen, true);
  assert.equal(forced.status, 'clear');
  assert.equal(forced.round, 2);
  assert.equal(Object.hasOwn(forced, 'autoRounds'), false);
  assert.equal(Object.hasOwn(forced, 'maxRounds'), false);
  assert.match(forced.refinedRequirement, /浏览器/);
});

test('light clarification finalizes deterministically once two rounds are answered', async () => {
  let called = false;
  const result = await clarifyRequirement({
    requirement: '原始需求',
    mode: 'light',
    history: [
      { questions: ['平台？'], answer: '网页' },
      { questions: ['范围？'], answer: '只读' },
    ],
    generate: async () => {
      called = true;
      return '{}';
    },
  });
  assert.equal(called, false);
  assert.equal(result.status, 'clear');
  assert.equal(result.round, 2);
  assert.equal(Object.hasOwn(result, 'autoRounds'), false);
  assert.equal(Object.hasOwn(result, 'maxRounds'), false);
  assert.match(result.refinedRequirement, /用户回答：网页/);
  assert.match(result.refinedRequirement, /用户回答：只读/);
});
