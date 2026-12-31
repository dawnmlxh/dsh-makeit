import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clarifyRequirement,
  buildClarifyPrompt,
  buildSkillRankPrompt,
  parseClarifyOutput,
  parseSkillRecommendations,
} from '../lib/clarify.js';
import { researchRequirement, parseResearchQueries, fallbackSearchQueries } from '../lib/research.js';
import { readSettings, validateSettingsPatch } from '../lib/settings.js';
import { skillRootCandidates, scanSkills } from '../lib/skills-scan.js';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('autoRounds mode does not force clear on round 3 and lets the model decide rounds', async () => {
  const history = [1, 2].map(i => ({ questions: [`q${i}`], answer: `a${i}` }));
  let promptSeen = '';
  const round3 = await clarifyRequirement({
    requirement: '做一个复杂的跨平台记账工具',
    history,
    autoRounds: true,
    maxRounds: 3,
    generate: async args => {
      promptSeen = args.system;
      return JSON.stringify({
        clear: false,
        suggestedMaxRounds: 5,
        questions: ['数据同步冲突如何处理？', '支持哪些导出格式？', '多设备离线权限怎么设计？', '非目标功能有哪些？'],
        refinedRequirement: '',
        summary: '',
      });
    },
  });
  assert.equal(round3.status, 'needs_clarification');
  assert.equal(round3.round, 3);
  assert.equal(round3.maxRounds, 5);
  assert.equal(round3.autoRounds, true);
  assert.doesNotMatch(promptSeen, /你必须返回 clear=true/);

  // Round 4 still allowed to ask (past the old hard limit of 3)
  const round4 = await clarifyRequirement({
    requirement: '做一个复杂的跨平台记账工具',
    history: [...history, { questions: ['q3'], answer: 'a3' }, { questions: ['q4a'], answer: 'a4a' }].slice(0, 3),
    autoRounds: true,
    maxRounds: 3,
    generate: async () => JSON.stringify({
      clear: false,
      suggestedMaxRounds: 5,
      questions: ['新边界问题A？', '新边界问题B？', '新边界问题C？', '新边界问题D？'],
    }),
  });
  assert.equal(round4.status, 'needs_clarification');
  assert.equal(round4.round, 4);

  // Manual mode still forces at configured round
  const manual = await clarifyRequirement({
    requirement: '原始需求',
    history,
    autoRounds: false,
    maxRounds: 3,
    generate: async args => {
      assert.match(args.system, /必须返回 clear=true/);
      return JSON.stringify({ clear: false, questions: ['还问吗？'] });
    },
  });
  assert.equal(manual.status, 'clear');
  assert.equal(manual.round, 3);
});

test('autoRounds converges when model repeats earlier questions to avoid pointless loops', async () => {
  const result = await clarifyRequirement({
    requirement: '做个工具',
    autoRounds: true,
    history: [{ questions: ['目标平台是什么？'], answer: '网页' }],
    generate: async () => JSON.stringify({ clear: false, questions: ['目标平台是什么？'] }),
  });
  assert.equal(result.status, 'clear');
  assert.match(result.refinedRequirement, /网页/);
});

test('default parser limit stays 6 and first-round output is capped at 3', async () => {
  const settings = readSettings(undefined);
  assert.equal(settings.clarifyMaxQuestions, 6);
  assert.equal(settings.clarifyAutoRounds, true);
  assert.equal(settings.uiLanguage, 'auto');

  const parsed = parseClarifyOutput(JSON.stringify({
    clear: false,
    questions: ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7'],
  }));
  assert.equal(parsed.questions.length, 6);
  assert.deepEqual(parseClarifyOutput(JSON.stringify({ clear: false, questions: ['1','2','3','4','5','6','7','8'] }), 8).questions.length, 8);

  const prompt = buildClarifyPrompt({ requirement: '做网页', round: 1, mustFinalize: false, maxQuestions: 6 });
  assert.match(prompt.system, /本轮最多提 3 个问题（上限 3）/);
  assert.match(prompt.system, /按影响从高到低排序/);
  assert.match(prompt.system, /明确不做的范围/);
});

test('skill recommendations carry score, tag and reason, up to 15, from descriptions', async () => {
  const skills = Array.from({ length: 20 }, (_, i) => ({
    name: `skill-${i + 1}`,
    description: `用途说明 ${i + 1}`,
  }));
  const skillRecommendations = skills.slice(0, 12).map((s, i) => ({
    name: s.name, score: 100 - i * 3, tag: i < 5 ? '核心' : '辅助', reason: `用于${i + 1}`,
  }));
  skillRecommendations.push({ name: 'not-in-catalog', score: 99, tag: '假', reason: '' });
  const parsed = parseClarifyOutput(JSON.stringify({
    clear: true, refinedRequirement: '做页面', summary: 'ok', skillRecommendations,
  }), 6, skills.map(s => s.name));
  assert.equal(parsed.skillRecommendations.length, 12);
  assert.equal(parsed.recommendedSkills.length, 12);
  assert.equal(parsed.skillRecommendations[0].score, 100);
  assert.equal(parsed.skillRecommendations[0].tag, '核心');
  assert.match(parsed.skillRecommendations[0].reason, /用于/);

  // Prompt must include descriptions, not just names
  const prompt = buildClarifyPrompt({
    requirement: '处理 Word', round: 1, mustFinalize: true, availableSkills: skills,
  });
  assert.match(prompt.user, /skill-1：用途说明 1/);
  assert.match(prompt.system, /score/);
  assert.match(prompt.system, /reason/);

  // Legacy string array still works
  const legacy = parseClarifyOutput('{"clear":true,"refinedRequirement":"x","recommendedSkills":["a","b"]}');
  assert.deepEqual(legacy.recommendedSkills, ['a', 'b']);

  const rank = buildSkillRankPrompt({ requirement: '做网页', skills, language: 'en' });
  assert.match(rank.system, /score/);
  assert.match(rank.user, /skill-1/);
  assert.ok(parseSkillRecommendations([{ name: 'skill-1', score: 140 }], ['skill-1'])[0].score === 100);
});

test('English UI language produces English clarify prompt, summary and skip reasons', async () => {
  const prompt = buildClarifyPrompt({ requirement: 'build a dashboard', round: 1, mustFinalize: false, language: 'en', maxQuestions: 6 });
  assert.match(prompt.system, /Ask at most 3 questions this round \(hard cap 3\)/);
  assert.match(prompt.system, /sort by impact high to low/);
  assert.match(prompt.system, /non-goals/);

  const res = await clarifyRequirement({
    requirement: 'build a dashboard',
    language: 'en',
    generate: async () => { throw new Error('network down'); },
  });
  assert.equal(res.skipped, true);
  assert.match(res.summary, /temporarily unavailable/);
});

test('research requirement retries failed query generation, parses bare arrays, and falls back to keyword search', async () => {
  // Case 1: bare array output succeeds on 1st try
  assert.deepEqual(parseResearchQueries('["react dashboard design", "react dashboard design", "kpi cards"]', 5), ['react dashboard design', 'kpi cards']);

  // Case 2: first 2 attempts throw ("cancelled" / bad JSON), 3rd succeeds
  let calls = 0;
  const ok = await researchRequirement({
    requirement: '做一个报销网页',
    maxQueries: 3,
    web: {
      searchReady: async () => true,
      search: async () => ({ sources: [{ url: 'https://example.com/a', title: 'A', snippet: 'expense dashboard' }] }),
    },
    generate: async args => {
      if (args.purpose === 'research_queries') {
        calls += 1;
        if (calls === 1) throw new Error('模型连接被上游中断');
        if (calls === 2) return { text: '抱歉，我无法生成' };
        return { text: '{"queries":["expense reimbursement web design"]}' };
      }
      return { text: JSON.stringify({ howItIsDone: ['上传 Excel'], deliverable: '报销网页', howToRun: '打开 index.html', acceptance: ['能汇总'] }) };
    },
  });
  assert.equal(calls, 3);
  assert.equal(ok.status, 'ok');
  assert.deepEqual(ok.queries, ['expense reimbursement web design']);

  // Case 3: all 3 attempts fail -> keyword fallback still searches and synthesizes
  const searches = [];
  const fallback = await researchRequirement({
    requirement: '做一个本地记账小工具',
    title: '记账小工具',
    maxQueries: 3,
    web: {
      searchReady: async () => true,
      search: async req => { searches.push(req.query); return { sources: [{ url: 'https://example.com/b', snippet: 'local ledger' }] }; },
    },
    generate: async args => {
      if (args.purpose === 'research_queries') throw new Error('模型调用被上游中断');
      return { text: JSON.stringify({ howItIsDone: ['本地存储'], deliverable: '记账页', howToRun: '直接打开', acceptance: ['离线可用'] }) };
    },
  });
  assert.equal(searches.length, 3);
  assert.ok(searches.every(Boolean));
  assert.equal(fallback.status, 'ok');
  assert.equal(fallback.warnings.length, 1);
  assert.match(fallback.warnings[0], /关键词直接检索/);
  assert.ok(fallbackSearchQueries({ requirement: 'React 报销页面', title: '报销', maxQueries: 2 }).length === 2);

  // Case 4: English failure reasons
  const enFail = await researchRequirement({
    requirement: 'build an app', language: 'en',
    web: { searchReady: async () => true, search: async () => { throw new Error('timeout'); } },
    generate: async args => args.purpose === 'research_queries' ? { text: '["q1"]' } : { text: '{}' },
  });
  assert.equal(enFail.status, 'error');
  assert.match(enFail.reason, /Web search failed/);
});

test('skillRootCandidates includes workspace .dsh/skills first and scanSkills finds project skills', async t => {
  const root = await mkdtemp(join(tmpdir(), 'makeit-skills-ws-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = join(root, 'workspace');
  const skillDir = join(ws, '.dsh', 'skills', 'my-ws-skill');
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: my-ws-skill\ndescription: 工作区专属技能\n---\n');
  const roots = skillRootCandidates({}, join(root, 'home'), ws);
  assert.equal(roots[0].path, join(ws, '.dsh', 'skills'));
  const found = await scanSkills({ env: {}, home: join(root, 'home'), cwd: ws });
  assert.equal(found.some(s => s.name === 'my-ws-skill' && s.description === '工作区专属技能'), true);
});

test('extractJsonObject repairs unescaped quotes/newlines and clarifyRequirement retries once on broken JSON', async () => {
  const { extractJsonObject } = await import('../lib/json-util.js');
  const broken = '{"clear":false,"questions":[{"id":"q1","question":"要支持"多选"吗？\n还是单选？"}],"refinedRequirement":""}';
  const repaired = extractJsonObject(broken);
  assert.equal(repaired.clear, false);
  assert.match(repaired.questions[0].question, /多选/);

  let calls = 0;
  const res = await clarifyRequirement({
    requirement: '做一个报销网页',
    generate: async () => {
      calls += 1;
      if (calls === 1) return '模型在思考但没有输出 JSON';
      return '{"clear":false,"questions":["平台？","数据存哪？","范围不做什么？","怎么验收？","给谁用？","权限呢？"],"refinedRequirement":""}';
    },
  });
  assert.equal(calls, 2);
  assert.equal(res.status, 'needs_clarification');
  assert.deepEqual(res.questions, ['平台？', '数据存哪？', '范围不做什么？']);
});
