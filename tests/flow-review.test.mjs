import test from 'node:test';
import assert from 'node:assert/strict';
import { clarifyRequirement } from '../lib/clarify.js';
import { normalizeResearch, runMultiRoundResearch } from '../lib/research.js';
import { buildReworkBriefPrompt } from '../lib/rework.js';

test('first-round questions honor the smaller of the configured limit and three in either language', async () => {
  const questions = ['Format?', 'Audience?', 'Permission?', 'Theme?'].map((question, i) => ({
    id: 'q' + i, question, recommended: 1, options: ['Publish', 'Local'], recommendReason: 'No sharing',
  }));
  for (const [language, maxQuestions, limit] of [['en', 12, 3], ['zh', 2, 2]]) {
    let prompt;
    const result = await clarifyRequirement({
      requirement: 'Report', language, maxQuestions, autoRounds: true,
      generate: async args => {
        prompt = args.system;
        return JSON.stringify({ clear: false, questions });
      },
    });
    assert.match(prompt, new RegExp(language === 'en' ? 'hard cap ' + limit : '上限 ' + limit + '）'));
    assert.match(prompt, language === 'en' ? /reversible default/ : /可撤销的默认选择/);
    assert.match(prompt, language === 'en' ? /never grants authorization/ : /不代表授权/);
    assert.match(prompt, language === 'en' ? /observable result/ : /如何实际验证/);
    assert.deepEqual(result.questions, questions.slice(0, limit).map(item => item.question));
    assert.equal(result.questionItems.length, limit);
    assert.equal(result.questionItems[0].recommended, 1);
    assert.equal(result.questionItems[0].recommendReason, 'No sharing');
  }
});

test('a clear result suppresses stray questions and legacy answers survive fallback in English', async () => {
  const result = await clarifyRequirement({
    requirement: 'Local report', language: 'en',
    generate: async () => JSON.stringify({ clear: true, questions: ['Where?'], refinedRequirement: 'Local report' }),
  });
  assert.equal(result.status, 'clear');
  assert.equal(result.questions, undefined);
  const fallback = await clarifyRequirement({
    requirement: 'Report', mode: 'light', language: 'en',
    history: [{ questions: ['A?', 'B?', 'C?', 'D?'].map((question, i) => ({ id: 'q' + i, question })),
      answers: { q0: 'Local', q3: 'No sharing' } }],
    generate: async () => JSON.stringify({ clear: false, questions: ['Again?'] }),
  });
  assert.equal(fallback.status, 'clear');
  assert.match(fallback.refinedRequirement, /D\?\s+Answer: No sharing/);
  assert.doesNotMatch(fallback.refinedRequirement, /用户回答/);
});

test('repeated questions do not crowd out new decisions or shift a recommendation to a different answer', async () => {
  const result = await clarifyRequirement({
    requirement: 'Report', autoRounds: true, maxQuestions: 3,
    history: [{ questions: ['Format?'], answer: 'PDF' }],
    generate: async () => JSON.stringify({ clear: false, questions: [
      'Format?', 'Audience?', 'Audience？',
      { id: 'share', question: 'Share?', options: ['', 'Local only', 'Publish'], recommended: 1 },
    ] }),
  });
  assert.deepEqual(result.questions, ['Audience?', 'Share?']);
  const share = result.questionItems[1];
  assert.equal(share.id, 'share');
  assert.equal(share.options[share.recommended].label, 'Local only');
});

test('research only counts distinct retrieved sources and separates optional extras from checks', () => {
  const a = 'https://a.example/doc';
  const b = 'https://b.example/doc';
  const unknown = 'https://unknown.example/doc';
  const input = {
    status: 'ok', sources: [{ url: a }, { url: b }, { url: a + '#same' }],
    dossier: { acceptance: ['Open report', ' Open report '], expertExtras: ['Open report', 'Export', 'Export'] },
    crossCheck: [
      { claim: 'One', consensus: 'verified', url: a, supportedBy: [a, a + '#same', unknown] },
      { claim: 'Two', consensus: 'verified', url: a, supportedBy: [a, b, b, unknown] },
      { claim: 'None', consensus: 'verified', url: unknown },
    ],
  };
  const result = normalizeResearch(input);
  assert.deepEqual(result.dossier.acceptance, ['Open report']);
  assert.deepEqual(result.dossier.expertExtras, ['Export']);
  assert.deepEqual(result.crossCheck.map(c => [c.url, c.supportedBy, c.consensus]), [
    [a, [], 'single-source'], [a, [b], 'verified'], ['', [], 'unverified'],
  ]);
  assert.deepEqual(normalizeResearch(result), result);
});

test('English follow-up research focuses on open facts and checks new citations against retrieved sources', async () => {
  const a = 'https://one.example/page';
  const b = 'https://two.example/page';
  let followUp;
  let rounds = 0;
  const result = await runMultiRoundResearch({
    requirement: 'Offline report', language: 'en', maxRounds: 2,
    web: {
      searchReady: async () => true,
      search: async ({ query }) => ({ sources: [{ url: query === 'first' ? a : b, snippet: 'Public reference' }] }),
    },
    generate: async args => {
      if (args.purpose === 'research_queries') return '{"queries":["first"]}';
      if (args.purpose === 'research_followup_queries') {
        followUp = args;
        return '{"queries":["second"]}';
      }
      rounds += 1;
      return JSON.stringify({
        openQuestions: ['Browser support?'], expertExtras: ['Optional theme'],
        crossCheck: [{ claim: 'Offline storage', url: a, supportedBy: [b, 'https://fake.example/'], consensus: 'verified' }],
      });
    },
  });
  assert.equal(rounds, 2);
  assert.match(followUp.system, /public facts/);
  assert.match(followUp.user, /Browser support.*Offline storage/);
  assert.doesNotMatch(followUp.user, /Optional theme/);
  assert.deepEqual(result.crossCheck, [{ claim: 'Offline storage', url: a, supportedBy: [b], consensus: 'verified' }]);
});

test('rework distinguishes a failed check, a regression and a missing verdict from human sign-off', () => {
  const input = {
    card: { id: 'a', title: 'Report', requirement: 'Local report', notDoing: ['No uploads'],
      research: { dossier: { acceptance: ['Open report'], expertExtras: ['Cloud backup'] } } },
    feedback: 'Fix export',
    priorAcceptance: [
      { text: 'Open report', machineVerdict: 'met', humanChecked: false },
      { text: 'Export', machineVerdict: 'unmet', humanChecked: true, machineEvidence: 'Empty file' },
      { text: 'Print' },
    ],
  };
  const zh = buildReworkBriefPrompt(input);
  assert.match(zh.user, /Open report.*回归验证/);
  assert.match(zh.user, /未满足.*Export\s+复核依据：Empty file/);
  assert.match(zh.user, /人工未勾选.*Print/);
  assert.equal(zh.user.split('Open report').length, 2);
  const en = buildReworkBriefPrompt({ ...input, language: 'en' });
  assert.match(en.user, /Open report.*regression check/);
  assert.match(en.user, /Unmet.*Export\s+Review evidence: Empty file/);
  assert.match(en.user, /Unchecked.*Print/);
  assert.match(en.user, /No uploads/);
  assert.doesNotMatch(en.user, /Cloud backup/);
});
