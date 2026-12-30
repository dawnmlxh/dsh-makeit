import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvolutionStore, defaultEvolutionDir, selectPromptRules } from '../lib/evolution.js';
import { TaskCardStore, buildInitialPrompt } from '../lib/store.js';
import { TaskCardOperations, publicCard } from '../lib/operations.js';
import { buildClarifyPrompt } from '../lib/clarify.js';
import { buildResearchDossierPrompt } from '../lib/research.js';
import { buildJudgePrompt, analyzeSessionEvents } from '../lib/judge.js';
import { buildReworkBriefPrompt } from '../lib/rework.js';

async function makeEvolution(t, label = 'evo') {
  const dir = await mkdtemp(join(tmpdir(), `makeit-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let tick = 0;
  const store = new EvolutionStore({ dir, now: () => 1_700_000_000_000 + (++tick) * 1000 });
  return { store, dir };
}

async function makeCardStore(t, label = 'cards') {
  const dir = await mkdtemp(join(tmpdir(), `makeit-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let tick = 0;
  let id = 0;
  return new TaskCardStore({
    file: join(dir, 'cards.json'),
    now: () => 1_700_000_000_000 + (++tick) * 1000,
    idFactory: () => `tc-evo-${++id}`,
  });
}

test('evolution default directory lives under makeit/evolution and files are lazily created', async t => {
  assert.ok(defaultEvolutionDir().endsWith(join('makeit', 'evolution')));
  const { store, dir } = await makeEvolution(t);
  assert.deepEqual(await store.getState(), { rules: [], proposals: [] });
  for (const name of ['rules.json', 'proposals.json']) {
    const raw = JSON.parse(await readFile(join(dir, name), 'utf8'));
    assert.equal(raw.version, 1);
    assert.deepEqual(raw[name === 'rules.json' ? 'rules' : 'proposals'], []);
  }
});

test('evolution tolerates corrupt JSON files and overwrites them on next write', async t => {
  const { store, dir } = await makeEvolution(t);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'rules.json'), '{bad json', 'utf8');
  await writeFile(join(dir, 'proposals.json'), 'null', 'utf8');
  assert.deepEqual(await store.listRules(), []);
  assert.deepEqual(await store.listProposals(), []);
  const rule = await store.createRule({ text: ' 运行测试 ', category: 'verification', enforce: 'prompt', promptTargets: ['judge'] });
  assert.match(rule.id, /^r-[a-z0-9]{8}$/);
  assert.equal(rule.text, '运行测试');
  const reloaded = new EvolutionStore({ dir });
  assert.equal((await reloaded.listRules()).length, 1);
  assert.equal((await reloaded.listRules())[0].text, '运行测试');
});

test('evolution normalizes rule fields, truncates text/targets and persists updates and hits', async t => {
  const { store } = await makeEvolution(t);
  const rule = await store.createRule({
    text: ` ${'规'.repeat(200)} `,
    category: 'bad-category',
    enforce: 'invalid',
    promptTargets: ['clarify', 'judge', 'nope', 'clarify'],
    evidence: ['c1', 'c1', 'c2', '', 5],
    sourceProposalId: ' p-1 ',
  });
  assert.equal(rule.text.length, 120);
  assert.equal(rule.category, null);
  assert.equal(rule.enforce, 'prompt');
  assert.deepEqual(rule.promptTargets, ['clarify', 'judge']);
  assert.deepEqual(rule.evidence, ['c1', 'c2']);
  assert.equal(rule.sourceProposalId, 'p-1');
  assert.equal(rule.status, 'active');
  assert.equal(rule.hits, 0);

  const acceptance = await store.createRule({
    text: '新卡必须能打开页面',
    category: 'ux',
    enforce: 'acceptance',
    promptTargets: ['clarify'],
  });
  assert.equal(acceptance.enforce, 'acceptance');
  assert.deepEqual(acceptance.promptTargets, []);

  const emptyTargets = await store.createRule({ text: '检查输出', enforce: 'prompt', promptTargets: ['invalid'] });
  assert.deepEqual(emptyTargets.promptTargets, ['judge']);
  await assert.rejects(() => store.createRule({ text: '   ' }), /规则文本不能为空/);

  const hit1 = await store.recordRuleHit(rule.id);
  const hit2 = await store.recordRuleHit(rule.id);
  assert.equal(hit1.hits, 1);
  assert.equal(hit2.hits, 2);
  await assert.rejects(() => store.recordRuleHit('missing'), /规则不存在/);

  const updated = await store.updateRule(rule.id, {
    text: ' 新规则文本 ',
    enforce: 'prompt',
    promptTargets: ['rework'],
    status: 'disabled',
  });
  assert.equal(updated.text, '新规则文本');
  assert.deepEqual(updated.promptTargets, ['rework']);
  assert.equal(updated.status, 'disabled');
  assert.equal(updated.id, rule.id);
  assert.equal(updated.hits, 2);
  await assert.rejects(() => store.updateRule(rule.id, { enforce: 'bad' }), /无效的执行方式/);
  await assert.rejects(() => store.updateRule(rule.id, { status: 'bad' }), /无效的规则状态/);
  await assert.rejects(() => store.updateRule('missing', { status: 'active' }), /规则不存在/);

  const reloaded = new EvolutionStore({ dir: store.dir });
  const persisted = (await reloaded.listRules()).find(item => item.id === rule.id);
  assert.equal(persisted.text, '新规则文本');
  assert.equal(persisted.status, 'disabled');
  assert.equal(persisted.hits, 2);

  const removed = await store.deleteRule(rule.id);
  assert.equal(removed.id, rule.id);
  assert.equal((await store.listRules()).some(item => item.id === rule.id), false);
  await assert.rejects(() => store.deleteRule('missing'), /规则不存在/);
});

test('evolution proposals persist, dedupe pending/active categories and support status CRUD', async t => {
  const { store } = await makeEvolution(t);
  const proposal = await store.saveProposal({
    category: 'verification',
    count: 3,
    cardIds: ['c1', 'c2', 'c1', 'c3', 'c4', 'c5', 'c6'],
    ruleText: ` ${'提'.repeat(200)} `,
    enforce: 'acceptance',
    promptTargets: ['judge'],
    rationale: ` ${'因'.repeat(300)} `,
  });
  assert.match(proposal.id, /^p-[a-z0-9]{8}$/);
  assert.equal(proposal.category, 'verification');
  assert.equal(proposal.count, 3);
  assert.deepEqual(proposal.cardIds, ['c1', 'c2', 'c3', 'c4', 'c5']);
  assert.equal(proposal.ruleText.length, 120);
  assert.equal(proposal.enforce, 'acceptance');
  assert.deepEqual(proposal.promptTargets, []);
  assert.equal(proposal.rationale.length, 200);
  assert.equal(proposal.status, 'pending');

  const dup = await store.saveProposal({ category: 'verification', count: 9, ruleText: '重复类别提案' });
  assert.equal(dup.id, proposal.id);
  assert.equal((await store.listProposals()).length, 1);

  const accepted = await store.updateProposalStatus(proposal.id, 'accepted', 'r-12345678');
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.acceptedRuleId, 'r-12345678');
  await assert.rejects(() => store.updateProposalStatus(proposal.id, 'bad'), /无效的提案状态/);
  await assert.rejects(() => store.updateProposalStatus('missing', 'dismissed'), /提案不存在/);

  await store.deleteProposal(proposal.id);
  assert.deepEqual(await store.listProposals(), []);
  await assert.rejects(() => store.deleteProposal(proposal.id), /提案不存在/);

  const p2 = await store.saveProposal({ category: 'ux', count: 2, cardIds: ['c1'], ruleText: '界面要检查空状态', enforce: 'prompt', promptTargets: ['clarify', 'bad'], rationale: 'ok' });
  assert.equal(p2.enforce, 'prompt');
  assert.deepEqual(p2.promptTargets, ['clarify']);
  const dismissed = await store.updateProposalStatus(p2.id, 'dismissed');
  assert.equal(dismissed.status, 'dismissed');

  const rule = await store.createRule({ text: '验证规则', category: 'ux', enforce: 'acceptance', sourceProposalId: 'p-old' });
  assert.equal(rule.status, 'active');
  const dedupedActive = await store.saveProposal({ category: 'ux', count: 4, ruleText: '已有生效规则的新提案' });
  assert.equal(dedupedActive.id, rule.id);
  assert.equal((await store.listProposals()).filter(item => item.category === 'ux').length, 1);
});

test('evolution search and aggregateCategories filters archived/deleted and sorts by count desc', async t => {
  const { store } = await makeEvolution(t);
  const aggregated = await store.aggregateCategories([
    { id: 'c1', reworkCategoryCounts: { requirement: 2, verification: 1 } },
    { id: 'c2', reworkCategoryCounts: { requirement: 1, ux: 3 } },
    { id: 'c3', archived: true, reworkCategoryCounts: { ux: 9, performance: 5 } },
    { id: 'c4', deletedAt: 123, reworkCategoryCounts: { data: 9 } },
    { id: 'c5', reworkCategoryCounts: { bogus: 9, verification: -1, scope: '2' } },
    { id: 'c6', reworkCategoryCounts: { verification: 0 } },
  ]);
  assert.deepEqual(aggregated, [
    { category: 'requirement', count: 3 },
    { category: 'ux', count: 3 },
    { category: 'verification', count: 1 },
  ]);
  assert.deepEqual(await store.aggregateCategories(null), []);

  const rules = [
    { id: 'r-b', text: 'B', status: 'active', enforce: 'prompt', promptTargets: ['judge', 'clarify'] },
    { id: 'r-a', text: 'A', status: 'active', enforce: 'prompt', promptTargets: ['judge'] },
    { id: 'r-c', text: 'C', status: 'disabled', enforce: 'prompt', promptTargets: ['judge'] },
    { id: 'r-d', text: 'D', status: 'active', enforce: 'acceptance', promptTargets: ['judge'] },
    { id: 'r-e', text: 'E', status: 'active', enforce: 'prompt', promptTargets: ['rework'] },
  ];
  assert.deepEqual(selectPromptRules(rules, 'judge'), [
    { id: 'r-a', text: 'A' },
    { id: 'r-b', text: 'B' },
  ]);
  assert.deepEqual(selectPromptRules(rules, 'clarify'), [{ id: 'r-b', text: 'B' }]);
  assert.deepEqual(selectPromptRules(rules, 'research'), []);
  assert.deepEqual(selectPromptRules(rules, 'bad'), []);
});

test('four prompt builders append the project rules section only when rules are present', () => {
  const rules = [{ id: 'r-1', text: '每次交付都要能打开页面' }];
  const expectedBlock = '【项目规则（用户确认，来自复盘，必须遵守）】\n- [r-1] 每次交付都要能打开页面';

  const clarify = buildClarifyPrompt({ requirement: '做一个页面', round: 1, mustFinalize: false, rules });
  const clarifyEmpty = buildClarifyPrompt({ requirement: '做一个页面', round: 1, mustFinalize: false });
  assert.ok(clarify.system.endsWith(expectedBlock));
  assert.equal(clarifyEmpty.system.includes('【项目规则'), false);
  assert.equal(buildClarifyPrompt({ requirement: '做一个页面', round: 1, mustFinalize: false, rules: [] }).system, clarifyEmpty.system);

  const research = buildResearchDossierPrompt({ requirement: '做一个页面', sources: [], rules });
  assert.ok(research.system.endsWith(expectedBlock));
  assert.equal(buildResearchDossierPrompt({ requirement: '做一个页面', sources: [] }).system.includes('【项目规则'), false);

  const analysis = analyzeSessionEvents([]);
  const judge = buildJudgePrompt({ card: { id: 'c1', title: 'T', requirement: 'R' }, analysis, rules });
  assert.ok(judge.system.endsWith(expectedBlock));
  assert.equal(buildJudgePrompt({ card: { id: 'c1', title: 'T', requirement: 'R' }, analysis }).system.includes('【项目规则'), false);

  const rework = buildReworkBriefPrompt({
    card: { id: 'c1', title: 'T', requirement: 'R' },
    feedback: '不行',
    analysis: { prompts: [], trace: '' },
    rules,
  });
  assert.ok(rework.system.endsWith(expectedBlock));
  assert.equal(buildReworkBriefPrompt({
    card: { id: 'c1', title: 'T', requirement: 'R' },
    feedback: '不行',
    analysis: { prompts: [], trace: '' },
  }).system.includes('【项目规则'), false);

  // 字符串数组形式同样支持。
  const stringRule = buildClarifyPrompt({ requirement: 'R', round: 1, mustFinalize: false, rules: ['纯文本规则'] });
  assert.ok(stringRule.system.endsWith('【项目规则（用户确认，来自复盘，必须遵守）】\n- 纯文本规则'));
});

test('hard acceptance rules attach to new cards and rework cards, increment hits, and skip disabled/duplicates', async t => {
  const evo = await makeEvolution(t, 'hard');
  const cards = await makeCardStore(t, 'hard-cards');
  const ops = new TaskCardOperations({
    store: cards,
    evolution: evo.store,
    startSession: async () => ({ sessionId: 'sess-evo-1' }),
  });
  const activeRule = await evo.store.createRule({
    text: '交付前运行测试并贴出结果',
    category: 'verification',
    enforce: 'acceptance',
  });
  const disabledRule = await evo.store.createRule({
    text: '停用规则不应挂载',
    category: 'ux',
    enforce: 'acceptance',
  });
  await evo.store.updateRule(disabledRule.id, { status: 'disabled' });

  const created = await ops.create({ title: '新卡', requirement: '做一个页面' });
  assert.deepEqual(created.card.acceptanceItems.map(item => ({ id: item.id, text: item.text, source: item.source })), [
    { id: 'a1', text: activeRule.text, source: 'rule' },
  ]);
  let rules = await evo.store.listRules();
  assert.equal(rules.find(rule => rule.id === activeRule.id).hits, 1);
  assert.equal(rules.find(rule => rule.id === disabledRule.id).hits, 0);
  assert.deepEqual(publicCard(created.card).acceptanceItems.map(item => item.source), ['rule']);

  // 同文本已在功课验收点里时不重复挂载，也不增加 hits。
  const duplicateCard = await ops.create({
    title: '重复文本',
    requirement: '做一个页面',
    research: { status: 'ok', dossier: { acceptance: ['交付前运行测试并贴出结果'] } },
  });
  assert.equal(duplicateCard.card.acceptanceItems.length, 1);
  assert.equal(duplicateCard.card.acceptanceItems[0].source, 'research');
  rules = await evo.store.listRules();
  assert.equal(rules.find(rule => rule.id === activeRule.id).hits, 1);

  // 返工时软规则传给 rework brief 生成器，验收点硬规则重新挂上并增加 hits。
  await evo.store.updateRule(activeRule.id, { status: 'disabled' });
  const promptRule = await evo.store.createRule({
    text: '返工必须附复跑输出',
    category: 'verification',
    enforce: 'prompt',
    promptTargets: ['rework'],
  });
  await evo.store.createRule({
    text: '澄清规则不传给返工',
    category: 'scope',
    enforce: 'prompt',
    promptTargets: ['clarify'],
  });
  let seenRules = null;
  const reviseOps = new TaskCardOperations({
    store: cards,
    evolution: evo.store,
    startSession: async () => ({ sessionId: 'sess-evo-revise' }),
    generateReworkBrief: async ({ rules: passed }) => {
      seenRules = passed;
      return {
        issues: [{ title: '没跑测试', detail: '只声称完成', severity: 'major', category: 'verification' }],
        scope: '补测试',
        acceptance: ['返工验收点'],
        at: 1,
      };
    },
  });
  const base = await reviseOps.create({ title: '返工卡', requirement: '做一个页面' });
  assert.deepEqual(base.card.acceptanceItems, []);
  const baseRule = await evo.store.createRule({
    text: '返工前必须附测试输出',
    category: 'verification',
    enforce: 'acceptance',
  });
  const revised = await reviseOps.revise({ id: base.card.id, feedback: '没有验证' });
  assert.deepEqual(seenRules, [{ id: promptRule.id, text: promptRule.text }]);
  assert.deepEqual(revised.card.acceptanceItems.map(item => ({ id: item.id, text: item.text, source: item.source })), [
    { id: 'a1', text: '返工验收点', source: 'rework' },
    { id: 'a2', text: baseRule.text, source: 'rule' },
  ]);
  rules = await evo.store.listRules();
  assert.equal(rules.find(rule => rule.id === baseRule.id).hits, 1);
  assert.equal(rules.find(rule => rule.id === activeRule.id).hits, 1);
  assert.ok(buildInitialPrompt(revised.card).includes('做一个页面'));
});

test('acceptance rules honor the 20-item cap and no-rule cards stay unchanged', async t => {
  const evo = await makeEvolution(t, 'cap');
  const cards = await makeCardStore(t, 'cap-cards');
  const ops = new TaskCardOperations({ store: cards, evolution: evo.store, startSession: async () => ({ sessionId: 's' }) });
  for (let index = 0; index < 22; index += 1) {
    await evo.store.createRule({ text: `规则${index}`, category: 'other', enforce: 'acceptance' });
  }
  const researchAcceptance = Array.from({ length: 10 }, (_, index) => `功课验收${index}`);
  const requirementAcceptance = Array.from({ length: 4 }, (_, index) => `兜底验收${index}`);
  const created = await ops.create({
    title: '上限',
    requirement: '需求',
    research: { status: 'ok', dossier: { acceptance: researchAcceptance } },
    requirementAcceptance,
  });
  assert.equal(created.card.acceptanceItems.length, 20);
  const ruleItems = created.card.acceptanceItems.filter(item => item.source === 'rule');
  assert.equal(ruleItems.length, 6);
  assert.deepEqual(created.card.acceptanceItems.map(item => item.id), Array.from({ length: 20 }, (_, index) => `a${index + 1}`));
  const rules = await evo.store.listRules();
  assert.equal(rules.reduce((sum, rule) => sum + rule.hits, 0), 6);

  const plainStore = await makeCardStore(t, 'plain-cards');
  const plainOps = new TaskCardOperations({ store: plainStore, startSession: async () => ({ sessionId: 's' }) });
  const plain = await plainOps.create({ title: '无规则', requirement: '需求' });
  assert.deepEqual(plain.card.acceptanceItems, []);
});
