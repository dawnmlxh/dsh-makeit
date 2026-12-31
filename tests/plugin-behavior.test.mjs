import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply, clarifyPolicy } from '../index.js';
import { buildInitialPromptText, TaskCardStore } from '../lib/store.js';
import { countPromptTokensDetailed } from '../lib/token-count.js';

/** 启动真实 apply() 并通过捕获的 /makeit/api handler 发请求，覆盖设置保存与启动预校验的端到端行为。 */
async function bootPlugin(t, { config = {}, services = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-plugin-behavior-'));
  const liveConfig = { dataFile: join(dir, 'cards.json'), ...config };
  let handler = null;
  const disposers = [];
  const ctx = {
    fiber: { entry: { id: 'dsh-makeit' } },
    logger: () => ({ warn() {} }),
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    on() {
      return () => {};
    },
    get(name) {
      return services[name];
    },
    webServer: {
      register(route) {
        handler = route.handler;
        return () => {};
      },
    },
    tools: {
      register() {
        return () => {};
      },
    },
  };
  apply(ctx, liveConfig);
  t.after(async () => {
    for (const dispose of disposers.reverse()) {
      try { await dispose(); } catch { /* 已释放 */ }
    }
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(typeof handler, 'function', 'apply registered /makeit/api handler');
  return { liveConfig, dir, handler };
}

function request(handler, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = 'POST';
  req.url = '/makeit/api';
  req.headers = { host: '127.0.0.1:51711', 'content-type': 'application/json' };
  return new Promise((resolve, reject) => {
    let status = 0;
    let payload = '';
    const res = {
      writeHead(code) { status = code; },
      setHeader() {},
      end(chunk) {
        if (chunk !== undefined) payload += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        let json = null;
        try { json = payload ? JSON.parse(payload) : null; } catch { json = null; }
        resolve({ status, json, text: payload });
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

test('saveSettings returns 200 when unchanged stale launch defaults are skipped, and rejects a newly changed invalid default', async t => {
  const configEditor = {
    async edit(_entry, change) {
      const base = { ...liveConfig };
      const next = await change(base);
      for (const key of Object.keys(liveConfig)) delete liveConfig[key];
      Object.assign(liveConfig, next);
      return next;
    },
  };
  const { liveConfig, handler } = await bootPlugin(t, {
    config: {
      pollIntervalMs: 3500,
      defaultAgentPreset: 'gone-preset',
      defaultPermissionPreset: 'gone-permission',
      defaultWorkspaceId: 'gone-workspace',
    },
    // 不提供 agentPresets / permissionPresets / workspaceRegistry：
    // 若旧默认值仍触发校验，保存会直接失败。
    services: { configEditor, llm: { listProviders: () => [], listModels: () => [] } },
  });

  const saved = await request(handler, { action: 'saveSettings', settings: { pollIntervalMs: 8000 } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.ok, true);
  assert.equal(saved.json.settings.pollIntervalMs, 8000);
  assert.equal(saved.json.settings.defaultAgentPreset, 'gone-preset');
  assert.equal(saved.json.settings.defaultPermissionPreset, 'gone-permission');
  assert.equal(saved.json.settings.defaultWorkspaceId, 'gone-workspace');
  assert.equal(liveConfig.defaultAgentPreset, 'gone-preset');

  const rejected = await request(handler, { action: 'saveSettings', settings: { defaultAgentPreset: 'new-missing' } });
  assert.equal(rejected.status, 400, rejected.text);
  assert.equal(rejected.json.ok, false);
  assert.match(rejected.json.error, /无法校验默认会话模式/);
  assert.equal(liveConfig.defaultAgentPreset, 'gone-preset');
  assert.equal(liveConfig.pollIntervalMs, 8000);
});

test('start pre-validates the card session model and creates no session when it is invalid', async t => {
  const createCalls = [];
  const selectCalls = [];
  const promptCalls = [];
  const { handler } = await bootPlugin(t, {
    services: {
      llm: {
        listProviders: async () => [{ id: 'real', name: 'Real' }],
        listModels: async provider => (provider === 'real' ? [{ id: 'real-model', name: 'Real Model' }] : []),
      },
      sessionController: {
        create: async () => {
          createCalls.push(true);
          return { sessionId: `sess-${createCalls.length}` };
        },
        selectModel: async args => { selectCalls.push(args); },
        prompt: async () => { promptCalls.push(true); },
      },
    },
  });

  const invalid = await request(handler, {
    action: 'create',
    title: '无效会话模型',
    requirement: '做一个能验收的页面',
    sessionModelProvider: 'ghost',
    sessionModelName: 'ghost-model',
    start: true,
  });
  assert.equal(invalid.status, 200, invalid.text);
  assert.equal(invalid.json.ok, true);
  assert.equal(invalid.json.sessionId, null);
  assert.match(invalid.json.startError, /会话模型：模型提供方不可用：ghost/);
  assert.deepEqual(invalid.json.card.sessions, []);
  assert.equal(createCalls.length, 0, 'invalid session model must not create a session');
  assert.equal(selectCalls.length, 0);
  assert.equal(promptCalls.length, 0);

  // 对照：同一个实例换用有效模型后应正常创建并选择模型，证明上面的 0 次调用不是接线缺失。
  const valid = await request(handler, {
    action: 'create',
    title: '有效会话模型',
    requirement: '做一个能验收的页面',
    sessionModelProvider: 'real',
    sessionModelName: 'real-model',
    start: true,
  });
  assert.equal(valid.status, 200, valid.text);
  assert.equal(valid.json.ok, true);
  assert.equal(valid.json.sessionId, 'sess-1');
  assert.equal(valid.json.startError, undefined);
  assert.equal(createCalls.length, 1);
  assert.deepEqual(selectCalls, [{ sessionId: 'sess-1', provider: 'real', model: 'real-model' }]);
  assert.equal(promptCalls.length, 1);
  assert.deepEqual(valid.json.card.sessions, ['sess-1']);
});

test('clarifyPolicy keeps light and thorough branches unchanged', () => {
  assert.deepEqual(clarifyPolicy({ clarifyMaxQuestions: 6 }), {
    mode: 'light', autoRounds: false, maxRounds: 2, maxQuestions: 3,
  });
  assert.deepEqual(clarifyPolicy({ clarifyMaxQuestions: 2 }), {
    mode: 'light', autoRounds: false, maxRounds: 2, maxQuestions: 2,
  });
  assert.deepEqual(clarifyPolicy({
    clarifyMode: 'thorough', clarifyAutoRounds: true, clarifyMaxRounds: 5, clarifyMaxQuestions: 8,
  }, {}), {
    mode: 'thorough', autoRounds: true, maxRounds: 5, maxQuestions: 8,
  });
  assert.deepEqual(clarifyPolicy({
    clarifyMode: 'thorough', clarifyAutoRounds: true, clarifyMaxRounds: 5, clarifyMaxQuestions: 8,
  }, { autoRounds: false }), {
    mode: 'thorough', autoRounds: false, maxRounds: 5, maxQuestions: 8,
  });
  assert.deepEqual(clarifyPolicy({
    clarifyMode: 'thorough', clarifyAutoRounds: false, clarifyMaxRounds: 4, clarifyMaxQuestions: 6,
  }, {}), {
    mode: 'thorough', autoRounds: false, maxRounds: 4, maxQuestions: 6,
  });
});

test('clarify mode defaults to thorough and saves through real apply() settings', async t => {
  const configEditor = {
    async edit(_entry, change) {
      const base = { ...liveConfig };
      const next = await change(base);
      for (const key of Object.keys(liveConfig)) delete liveConfig[key];
      Object.assign(liveConfig, next);
      return next;
    },
  };
  const { liveConfig, handler } = await bootPlugin(t, {
    config: {},
    services: { configEditor, llm: { listProviders: () => [], listModels: () => [] } },
  });
  const initial = await request(handler, { action: 'settings' });
  assert.equal(initial.status, 200, initial.text);
  assert.equal(initial.json.settings.clarifyMode, 'thorough');

  const saved = await request(handler, {
    action: 'saveSettings',
    settings: { clarifyMode: 'light', clarifyMaxRounds: 5, clarifyMaxQuestions: 7 },
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.settings.clarifyMode, 'light');
  assert.equal(saved.json.settings.clarifyMaxRounds, 5);
  assert.equal(liveConfig.clarifyMode, 'light');

  const back = await request(handler, { action: 'saveSettings', settings: { clarifyMode: 'thorough' } });
  assert.equal(back.status, 200, back.text);
  assert.equal(back.json.settings.clarifyMode, 'thorough');
  assert.equal(liveConfig.clarifyMode, 'thorough');

  const bad = await request(handler, { action: 'saveSettings', settings: { clarifyMode: 'aggressive' } });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.json.error, /需求澄清方式必须是 light 或 thorough 之一/);
  assert.equal(liveConfig.clarifyMode, 'thorough');
});

test('acceptance checklist blocks approve until every item is checked through real apply() + handler', async t => {
  const { dir, handler } = await bootPlugin(t, {});
  let tick = 0;
  const store = new TaskCardStore({
    file: join(dir, 'cards.json'),
    now: () => 1_700_000_000_000 + (++tick) * 1000,
    idFactory: () => 'tc-acceptance',
  });
  const card = await store.create({
    title: '验收点闭环',
    requirement: '做一个可验收的页面',
    research: { status: 'ok', dossier: { deliverable: '页面', acceptance: ['页面能打开', '按钮可用'] } },
  });

  const first = await request(handler, { action: 'setAcceptance', id: card.id, itemId: 'a1', checked: true });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.card.acceptanceItems[0].humanChecked, true);
  assert.equal(first.json.card.acceptanceItems[1].humanChecked, false);

  const blocked = await request(handler, { action: 'approve', id: card.id });
  assert.equal(blocked.status, 400, blocked.text);
  assert.match(blocked.json.error, /还有 1 个验收点未勾选，请先逐条确认/);

  const second = await request(handler, { action: 'setAcceptance', id: card.id, itemId: 'a2', checked: true });
  assert.equal(second.status, 200, second.text);
  const approved = await request(handler, { action: 'approve', id: card.id });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.card.completed, true);
  assert.equal(approved.json.card.acceptanceItems.length, 2);
  assert.ok(approved.json.card.acceptanceItems.every(item => item.humanChecked === true));
});

test('disabled auto judgment explains manual override after a normal turn', async t => {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '生成报表' }] } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const { handler } = await bootPlugin(t, {
    config: { autoJudgeEnabled: false },
    services: { sessionQuery: { readSession: async () => ({ events }) } },
  });
  const imported = await request(handler, { action: 'importSession', sessionId: 'sess-disabled' });
  assert.equal(imported.status, 200, imported.text);
  const { card } = imported.json;
  assert.equal(card.autoCheck.status, 'skipped');
  assert.match(card.autoCheck.reason, /关闭.*人工覆写/);
  assert.equal(card.machineVerified, false);
  const approved = await request(handler, { action: 'approve', id: card.id });
  assert.equal(approved.json.card.overridden, true);
  assert.equal(approved.json.card.history.at(-1).kind, 'human_overridden');
});

test('previewPrompt uses selected session model tokenizer and returns exact/approx previews through real apply()', async t => {
  const { handler } = await bootPlugin(t, {});
  const draft = {
    title: '预览卡',
    attachments: { items: [], contextText: 'attachment-preview-sample' },
    requirement: '做一个可拖入 Excel 的报销表网页',
    research: { status: 'ok', dossier: { deliverable: '网页', acceptance: ['能汇总'] } },
    skills: ['skill-a'],
    skillRecommendations: [{ name: 'skill-a', score: 95, reason: '能解析表格' }],
    directiveMode: 'goal',
    directiveText: '完成页面',
    sessionModelProvider: 'deepseek',
    sessionModelName: 'deepseek-v4.1-flash',
    launchTarget: 'session',
  };
  const buildExpected = async routeDraft => {
    const prompt = buildInitialPromptText({
      id: 'tc-preview-00000000-00000000',
      title: routeDraft.title,
      attachments: routeDraft.attachments,
      requirement: routeDraft.requirement,
      research: routeDraft.research,
      acceptanceItems: [{ id: 'a1', text: '能汇总' }],
      skills: routeDraft.skills,
      skillRecommendations: routeDraft.skillRecommendations,
      directiveMode: routeDraft.directiveMode,
      directiveText: routeDraft.directiveText,
    });
    const detailed = await countPromptTokensDetailed(prompt, {
      provider: routeDraft.sessionModelProvider,
      model: routeDraft.sessionModelName,
    });
    return { prompt, detailed };
  };
  const exactExpected = await buildExpected(draft);
  const exact = await request(handler, { action: 'previewPrompt', draft });
  assert.equal(exact.status, 200, exact.text);
  assert.equal(exact.json.ok, true);
  assert.equal(exact.json.prompt_token_count, exactExpected.detailed.count);
  assert.equal(exact.json.prompt_token_approx, false);
  assert.equal(exact.json.prompt_preview, exactExpected.prompt.slice(0, 8000));
  assert.match(exact.json.prompt_preview, /\[a1\] 能汇总/);
  assert.match(exact.json.prompt_preview, /能解析表格/);
  assert.equal(exact.json.prompt_preview_truncated, exactExpected.prompt.length > 8000);

  const approxDraft = { ...draft, sessionModelProvider: 'anthropic', sessionModelName: 'claude-3-7-sonnet' };
  const approxExpected = await buildExpected(approxDraft);
  const approx = await request(handler, { action: 'previewPrompt', draft: approxDraft });
  assert.equal(approx.status, 200, approx.text);
  assert.equal(approx.json.ok, true);
  assert.equal(approx.json.prompt_token_approx, true);
  assert.equal(approx.json.prompt_token_count, approxExpected.detailed.count);

  const explicit = await request(handler, {
    action: 'previewPrompt',
    draft: { ...draft, acceptanceItems: [{ id: 'a7', text: '按部门汇总' }] },
  });
  assert.match(explicit.json.prompt_preview, /\[a7\] 按部门汇总/);
  assert.doesNotMatch(explicit.json.prompt_preview, /\[a1\] 能汇总/);

  const empty = await request(handler, { action: 'previewPrompt' });
  assert.equal(empty.status, 200, empty.text);
  assert.equal(empty.json.ok, true);
  assert.ok(empty.json.prompt_token_count > 0);
});

test('previewPrompt counts normalized notDoing exactly like buildInitialPromptText', async t => {
  const { handler } = await bootPlugin(t, {});
  const draft = {
    title: '明确不做预览',
    requirement: '做一个可打开的页面',
    notDoing: [' 不做登录 ', '', 3, '不接支付'],
    sessionModelProvider: 'deepseek',
    sessionModelName: 'deepseek-v4.1-flash',
  };
  const expectedPrompt = buildInitialPromptText({
    id: 'tc-preview-00000000-00000000',
    title: draft.title,
    requirement: draft.requirement,
    notDoing: ['不做登录', '不接支付'],
    sessionModelProvider: draft.sessionModelProvider,
    sessionModelName: draft.sessionModelName,
  });
  const detailed = await countPromptTokensDetailed(expectedPrompt, {
    provider: draft.sessionModelProvider,
    model: draft.sessionModelName,
  });
  const preview = await request(handler, { action: 'previewPrompt', draft });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.ok, true);
  assert.equal(preview.json.prompt_token_count, detailed.count);
  assert.equal(preview.json.prompt_token_approx, false);
  assert.equal(preview.json.prompt_preview, expectedPrompt.slice(0, 8000));
  assert.match(preview.json.prompt_preview, /【明确不做】\n- 不做登录\n- 不接支付/);
});

test('evolutionGenerateProposals generates from categories >=2, retries bad JSON, dedupes pending/active, and accepts into a rule', async t => {
  const previousHome = process.env.DSH_HOME;
  const home = await mkdtemp(join(tmpdir(), 'makeit-evo-home-'));
  process.env.DSH_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  let modelCalls = 0;
  const responses = [
    '不是 JSON',
    JSON.stringify({
      ruleText: '每次交付前运行测试并附上输出',
      enforce: 'acceptance',
      promptTargets: ['clarify'],
      rationale: '历史上多次没验证',
    }),
  ];
  const llm = {
    async resolveModelInfo() { return { reasoning: { efforts: [{ id: 'low' }] } }; },
    stream() {
      const text = responses[Math.min(modelCalls, responses.length - 1)];
      modelCalls += 1;
      return (async function* generate() {
        yield { type: 'text-delta', index: 0, text };
      })();
    },
    listProviders: async () => [{ id: 'stub', name: 'Stub' }],
    listModels: async () => [{ id: 'model', name: 'Model' }],
  };
  const { handler, dir } = await bootPlugin(t, {
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'model' }) },
    },
  });
  const store = new TaskCardStore({ file: join(dir, 'cards.json') });
  const c1 = await store.create({ title: '搜索页', requirement: '做一个搜索页' });
  await store.setReworkBrief(c1.id, {
    issues: [
      { title: '没跑测试', detail: '只说完成', severity: 'major', category: 'verification' },
      { title: '没贴输出', detail: '没有命令结果', severity: 'major', category: 'verification' },
    ],
    acceptance: [],
  });
  const c2 = await store.create({ title: '列表页', requirement: '做一个列表页' });
  await store.setReworkBrief(c2.id, {
    issues: [{ title: '没验证', detail: '没有截图', severity: 'major', category: 'verification' }],
    acceptance: [],
  });
  const c3 = await store.create({ title: '样式页', requirement: '做一个样式页' });
  await store.setReworkBrief(c3.id, {
    issues: [{ title: '颜色差', detail: '对比度低', severity: 'minor', category: 'ux' }],
    acceptance: [],
  });

  const generated = await request(handler, { action: 'evolutionGenerateProposals' });
  assert.equal(generated.status, 200, generated.text);
  assert.equal(generated.json.ok, true);
  assert.equal(generated.json.created.length, 1);
  assert.equal(modelCalls, 2, 'bad JSON is retried once');
  assert.equal(generated.json.proposals.length, 1);
  const proposal = generated.json.proposals[0];
  assert.equal(proposal.category, 'verification');
  assert.equal(proposal.count, 3);
  assert.equal(proposal.ruleText, '每次交付前运行测试并附上输出');
  assert.equal(proposal.enforce, 'acceptance');
  assert.deepEqual(proposal.promptTargets, []);
  assert.equal(proposal.rationale, '历史上多次没验证');
  assert.deepEqual([...proposal.cardIds].sort(), [c1.id, c2.id].sort());
  assert.equal(proposal.status, 'pending');

  // 已有 pending 提案：不重复生成，也不调用模型；ux 只有 1 次不提案。
  const again = await request(handler, { action: 'evolutionGenerateProposals' });
  assert.equal(again.json.ok, true);
  assert.deepEqual(again.json.created, []);
  assert.equal(modelCalls, 2);

  const state = await request(handler, { action: 'evolutionState' });
  assert.equal(state.json.ok, true);
  assert.ok(state.json.categories.some(item => item.category === 'verification' && item.count === 3));
  assert.ok(state.json.categories.some(item => item.category === 'ux' && item.count === 1));

  const accepted = await request(handler, { action: 'evolutionAcceptProposal', id: proposal.id });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.ok, true);
  assert.equal(accepted.json.rule.status, 'active');
  assert.equal(accepted.json.rule.enforce, 'acceptance');
  assert.equal(accepted.json.rule.sourceProposalId, proposal.id);
  assert.deepEqual(accepted.json.rule.evidence, proposal.cardIds);
  assert.equal(accepted.json.proposals.find(item => item.id === proposal.id).status, 'accepted');
  assert.equal(accepted.json.proposals.find(item => item.id === proposal.id).acceptedRuleId, accepted.json.rule.id);
  assert.equal(accepted.json.rules.length, 1);

  // 同类已有 active 规则：再次生成不提案。
  const afterAccept = await request(handler, { action: 'evolutionGenerateProposals' });
  assert.deepEqual(afterAccept.json.created, []);
  assert.equal(modelCalls, 2);

  const updated = await request(handler, {
    action: 'evolutionUpdateRule',
    id: accepted.json.rule.id,
    patch: { status: 'disabled' },
  });
  assert.equal(updated.json.ok, true);
  assert.equal(updated.json.rule.status, 'disabled');

  const deleted = await request(handler, { action: 'evolutionDeleteRule', id: accepted.json.rule.id });
  assert.equal(deleted.json.ok, true);
  assert.equal(deleted.json.rules.length, 0);

  // 新卡创建自动挂载 active acceptance 规则；这里规则已删除，不应出现 rule 来源验收点。
  const createdAfterDelete = await request(handler, { action: 'create', title: '无规则新卡', requirement: '做一个页面' });
  assert.equal(createdAfterDelete.status, 200, createdAfterDelete.text);
  assert.equal(createdAfterDelete.json.card.acceptanceItems.some(item => item.source === 'rule'), false);
});

test('evolutionGenerateProposals normalizes overlong output and invalid enums, and fails without a model', async t => {
  const previousHome = process.env.DSH_HOME;
  const home = await mkdtemp(join(tmpdir(), 'makeit-evo-home2-'));
  process.env.DSH_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const llm = {
    stream() {
      return (async function* generate() {
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            ruleText: '规'.repeat(200),
            enforce: 'weird',
            promptTargets: ['clarify', 'bogus'],
            rationale: '因'.repeat(300),
          }),
        };
      })();
    },
  };
  const { handler, dir } = await bootPlugin(t, {
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'model' }) },
    },
  });
  const store = new TaskCardStore({ file: join(dir, 'cards.json') });
  const c1 = await store.create({ title: '卡1', requirement: 'R' });
  await store.setReworkBrief(c1.id, {
    issues: [
      { title: '界面一', detail: '乱', severity: 'minor', category: 'ux' },
      { title: '界面二', detail: '挤', severity: 'minor', category: 'ux' },
    ],
    acceptance: [],
  });
  const generated = await request(handler, { action: 'evolutionGenerateProposals' });
  assert.equal(generated.json.ok, true);
  assert.equal(generated.json.proposals.length, 1);
  const proposal = generated.json.proposals[0];
  assert.equal(proposal.ruleText.length, 120);
  assert.equal(proposal.rationale.length, 200);
  assert.equal(proposal.enforce, 'prompt');
  assert.deepEqual(proposal.promptTargets, ['clarify']);

  const noModelHome = await mkdtemp(join(tmpdir(), 'makeit-evo-home3-'));
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  process.env.DSH_HOME = noModelHome;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(noModelHome, { recursive: true, force: true });
  });
  const noModel = await bootPlugin(t, { services: {} });
  const failed = await request(noModel.handler, { action: 'evolutionGenerateProposals' });
  assert.equal(failed.status, 200, failed.text);
  assert.equal(failed.json.ok, false);
  assert.match(failed.json.error, /未配置澄清模型/);
});

test('processAttachments honors attachmentMaxSingleChars and context budget through real apply()', async t => {
  const configEditor = {
    async edit(_entry, change) {
      const base = { ...liveConfig };
      const next = await change(base);
      for (const key of Object.keys(liveConfig)) delete liveConfig[key];
      Object.assign(liveConfig, next);
      return next;
    },
  };
  const booted = await bootPlugin(t, {
    config: { attachmentMaxSingleChars: 7000, attachmentContextChars: 24000 },
    services: { configEditor, llm: { listProviders: () => [], listModels: () => [] } },
  });
  const { liveConfig, handler } = booted;
  const text = '长'.repeat(9000);
  const res = await request(handler, {
    action: 'processAttachments',
    attachments: [{ name: 'long.md', data: Buffer.from(text).toString('base64') }],
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  const result = res.json.attachmentResult;
  assert.equal(result.limitsApplied.maxSingleContextChars, 7000);
  assert.equal(result.limitsApplied.maxTotalContextChars, 24000);
  const item = result.items[0];
  assert.equal(item.status, 'ok');
  assert.equal(item.truncated, true);
  assert.equal(item.summary, '已提取正文 7000 / 9000 字符（已截断）');
  assert.ok(item.text.startsWith('长'.repeat(7000)));

  const saved = await request(handler, { action: 'saveSettings', settings: { attachmentMaxSingleChars: 8000 } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.settings.attachmentMaxSingleChars, 8000);
  assert.equal(liveConfig.attachmentMaxSingleChars, 8000);
  const res2 = await request(handler, {
    action: 'processAttachments',
    attachments: [{ name: 'long.md', data: Buffer.from(text).toString('base64') }],
  });
  assert.equal(res2.status, 200, res2.text);
  assert.equal(res2.json.attachmentResult.limitsApplied.maxSingleContextChars, 8000);
  assert.equal(res2.json.attachmentResult.items[0].summary, '已提取正文 8000 / 9000 字符（已截断）');
});

test('clarify maps missing default adapter to actionable guidance and recovers after selecting a model', async t => {
  let liveConfig = null;
  const configEditor = {
    async edit(_entry, change) {
      const base = { ...liveConfig };
      const next = await change(base);
      for (const key of Object.keys(liveConfig)) delete liveConfig[key];
      Object.assign(liveConfig, next);
      return next;
    },
  };
  let clarifyCalls = 0;
  const llm = {
    listProviders: () => [
      { id: 'dsh-opencode-go', name: 'DSH OpenCode Go' },
      { id: 'fallback', name: 'Fallback' },
    ],
    listModels: async provider => (provider === 'fallback'
      ? [{ id: 'model-a', name: 'Model A' }]
      : [{ id: 'deepseek-v4.1-flash', name: 'Flash' }]),
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream(options) {
      clarifyCalls += 1;
      const explicitSaved = liveConfig?.modelProvider === 'fallback' && liveConfig?.modelName === 'model-a';
      if (options.provider === 'fallback' && options.model === 'model-a' && explicitSaved) {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: JSON.stringify({ clear: true, refinedRequirement: '已澄清页面', summary: '已对齐' }) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      }
      return (async function* () {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: `no adapter registered for provider "${options.provider}"` } },
        };
      })();
    },
  };
  const booted = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      configEditor,
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }) },
    },
  });
  liveConfig = booted.liveConfig;

  const failed = await request(booted.handler, { action: 'clarify', requirement: '做一个页面', language: 'zh' });
  assert.equal(failed.status, 200, failed.text);
  assert.equal(failed.json.ok, true);
  assert.equal(failed.json.skipped, true);
  assert.equal(failed.json.status, 'clear');
  assert.equal(failed.json.refinedRequirement, '做一个页面');
  assert.match(failed.json.reason, /当前默认模型不可用，请到设置里选择需求澄清模型/);
  assert.match(failed.json.reason, /dsh-opencode-go/);
  assert.doesNotMatch(failed.json.reason, /no adapter registered/i);
  assert.equal(Object.hasOwn(failed.json, 'questions'), false, 'no partial clarification state');
  assert.equal(Object.hasOwn(failed.json, 'questionItems'), false, 'no partial clarification questions');
  assert.equal(clarifyCalls, 2, 'tries default and one catalog fallback before giving up');

  const store = new TaskCardStore({ file: join(booted.dir, 'cards.json') });
  assert.deepEqual(await store.list({ includeDeleted: true }), [], 'failed clarification writes no card');

  const catalog = await request(booted.handler, { action: 'modelCatalog', refresh: true });
  assert.equal(catalog.status, 200, catalog.text);
  assert.equal(catalog.json.ok, true);
  const fallbackProvider = catalog.json.modelCatalog.providers.find(provider => provider.id === 'fallback');
  assert.ok(fallbackProvider, 'settings model catalog lists available providers');
  assert.ok(fallbackProvider.models.some(model => model.id === 'model-a'));
  assert.deepEqual(catalog.json.modelCatalog.defaultRoute, {
    provider: 'dsh-opencode-go',
    model: 'deepseek-v4.1-flash',
  });

  const saved = await request(booted.handler, {
    action: 'saveSettings',
    settings: { modelProvider: 'fallback', modelName: 'model-a' },
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.ok, true);
  assert.equal(saved.json.settings.modelProvider, 'fallback');
  assert.equal(saved.json.settings.modelName, 'model-a');

  const recovered = await request(booted.handler, { action: 'clarify', requirement: '做一个页面', language: 'zh' });
  assert.equal(recovered.status, 200, recovered.text);
  assert.equal(recovered.json.ok, true);
  assert.equal(recovered.json.status, 'clear');
  assert.notEqual(recovered.json.skipped, true);
  assert.equal(recovered.json.refinedRequirement, '已澄清页面');
  assert.equal(clarifyCalls, 3);
});

test('clarify falls back to an available catalog model when default provider is not registered', async t => {
  const seen = [];
  const llm = {
    listProviders: () => [{ id: 'fallback', name: 'Fallback' }],
    listModels: async provider => (provider === 'fallback' ? [{ id: 'model-a', name: 'Model A' }] : []),
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream(options) {
      seen.push({ provider: options.provider, model: options.model });
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ clear: true, refinedRequirement: '兜底完成的页面', summary: 'ok' }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const { handler } = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }) },
    },
  });
  const res = await request(handler, { action: 'clarify', requirement: '做一个页面', language: 'zh' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.status, 'clear');
  assert.notEqual(res.json.skipped, true);
  assert.equal(res.json.refinedRequirement, '兜底完成的页面');
  assert.deepEqual(seen, [{ provider: 'fallback', model: 'model-a' }]);
});

test('clarify gives actionable guidance when neither session, default nor catalog has a usable model', async t => {
  let streamCalled = false;
  const llm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream() {
      streamCalled = true;
      return (async function* () {})();
    },
  };
  const { handler, dir } = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => null },
    },
  });
  const res = await request(handler, { action: 'clarify', requirement: '做一个页面', language: 'zh' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.skipped, true);
  assert.equal(res.json.refinedRequirement, '做一个页面');
  assert.equal(res.json.reason, '当前默认模型不可用，请到设置里选择需求澄清模型');
  assert.equal(streamCalled, false);
  const store = new TaskCardStore({ file: join(dir, 'cards.json') });
  assert.deepEqual(await store.list({ includeDeleted: true }), []);
});

test('clarify follows the current session model instead of the host default', async t => {
  const seen = [];
  const llm = {
    listProviders: () => [
      { id: 'session-provider', name: 'Session Provider' },
      { id: 'host-provider', name: 'Host Provider' },
    ],
    listModels: async provider => (provider === 'session-provider'
      ? [{ id: 'session-model', name: 'Session Model' }]
      : [{ id: 'host-model', name: 'Host Model' }]),
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream(options) {
      seen.push({ provider: options.provider, model: options.model, sessionId: options.sessionId });
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ clear: true, refinedRequirement: '会话模型结果', summary: 'ok' }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const { handler } = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'host-provider', model: 'host-model' }) },
      agents: {
        get: id => (id === 'sess-current'
          ? { model: { current: () => ({ provider: 'session-provider', model: 'session-model' }) } }
          : undefined),
      },
    },
  });
  const catalog = await request(handler, { action: 'modelCatalog', refresh: true, sessionId: 'sess-current' });
  assert.equal(catalog.status, 200, catalog.text);
  assert.equal(catalog.json.ok, true);
  assert.deepEqual(catalog.json.modelCatalog.sessionRoute, { provider: 'session-provider', model: 'session-model' });
  assert.deepEqual(catalog.json.modelCatalog.defaultRoute, { provider: 'host-provider', model: 'host-model' });

  const res = await request(handler, { action: 'clarify', requirement: '做一个页面', language: 'zh', sessionId: 'sess-current' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.notEqual(res.json.skipped, true);
  assert.equal(res.json.refinedRequirement, '会话模型结果');
  assert.deepEqual(seen, [{
    provider: 'session-provider',
    model: 'session-model',
    sessionId: 'sess-current',
  }]);
});

test('clarify falls back from a failing current session model to the host default', async t => {
  const seen = [];
  const llm = {
    listProviders: () => [
      { id: 'session-provider', name: 'Session Provider' },
      { id: 'host-provider', name: 'Host Provider' },
    ],
    listModels: async provider => (provider === 'session-provider'
      ? [{ id: 'session-model', name: 'Session Model' }]
      : [{ id: 'host-model', name: 'Host Model' }]),
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream(options) {
      seen.push(`${options.provider}/${options.model}`);
      if (options.provider === 'session-provider') {
        return (async function* () {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { message: '403: WorkBuddy session account unavailable' } },
          };
        })();
      }
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ clear: true, refinedRequirement: '默认回退结果', summary: 'ok' }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const { handler } = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'host-provider', model: 'host-model' }) },
      agents: {
        get: id => (id === 'sess-current'
          ? { model: { current: () => ({ provider: 'session-provider', model: 'session-model' }) } }
          : undefined),
      },
    },
  });
  const res = await request(handler, { action: 'clarify', requirement: '做一个页面', language: 'zh', sessionId: 'sess-current' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.notEqual(res.json.skipped, true);
  assert.equal(res.json.refinedRequirement, '默认回退结果');
  assert.deepEqual(seen, ['session-provider/session-model', 'host-provider/host-model']);
});

test('clarify falls back to the host default when the session has no model or its provider is unavailable', async t => {
  const seen = [];
  const llm = {
    listProviders: () => [{ id: 'host-provider', name: 'Host Provider' }],
    listModels: async () => [{ id: 'host-model', name: 'Host Model' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream(options) {
      seen.push(`${options.provider}/${options.model}`);
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ clear: true, refinedRequirement: '会话无模型回退', summary: 'ok' }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const { handler } = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'host-provider', model: 'host-model' }) },
      agents: {
        get: id => (id === 'sess-unregistered'
          ? { model: { current: () => ({ provider: 'missing-provider', model: 'missing-model' }) } }
          : undefined),
      },
    },
  });
  const noModel = await request(handler, { action: 'clarify', requirement: '做一个页面', language: 'zh', sessionId: 'sess-empty' });
  assert.equal(noModel.status, 200, noModel.text);
  assert.equal(noModel.json.ok, true);
  assert.notEqual(noModel.json.skipped, true);
  assert.equal(noModel.json.refinedRequirement, '会话无模型回退');
  assert.deepEqual(seen, ['host-provider/host-model']);

  seen.length = 0;
  const unregistered = await request(handler, { action: 'clarify', requirement: '做一个页面', language: 'zh', sessionId: 'sess-unregistered' });
  assert.equal(unregistered.status, 200, unregistered.text);
  assert.equal(unregistered.json.ok, true);
  assert.notEqual(unregistered.json.skipped, true);
  assert.deepEqual(seen, ['host-provider/host-model']);
});

test('clarify reports both session and default unavailable when every model fails', async t => {
  const llm = {
    listProviders: () => [{ id: 'session-provider', name: 'Session Provider' }],
    listModels: async () => [{ id: 'session-model', name: 'Session Model' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream() {
      return (async function* () {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { message: '403: WorkBuddy session account unavailable' } },
        };
      })();
    },
  };
  const { handler, dir } = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => null },
      agents: {
        get: id => (id === 'sess-current'
          ? { model: { current: () => ({ provider: 'session-provider', model: 'session-model' }) } }
          : undefined),
      },
    },
  });
  const res = await request(handler, { action: 'clarify', requirement: '做一个页面', language: 'zh', sessionId: 'sess-current' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.skipped, true);
  assert.equal(res.json.refinedRequirement, '做一个页面');
  assert.equal(res.json.reason, '当前会话模型和默认模型均不可用，请到设置里选择需求澄清模型');
  assert.doesNotMatch(res.json.reason, /403|WorkBuddy|no adapter/i);
  assert.equal(Object.hasOwn(res.json, 'questions'), false);
  assert.equal(Object.hasOwn(res.json, 'questionItems'), false);
  const store = new TaskCardStore({ file: join(dir, 'cards.json') });
  assert.deepEqual(await store.list({ includeDeleted: true }), []);
});

test('reframe follows the current session model, normalizes output and reports unavailable models', async t => {
  const seen = [];
  const llm = {
    listProviders: () => [
      { id: 'session-provider', name: 'Session Provider' },
      { id: 'host-provider', name: 'Host Provider' },
    ],
    listModels: async provider => (provider === 'session-provider'
      ? [{ id: 'session-model', name: 'Session Model' }]
      : [{ id: 'host-model', name: 'Host Model' }]),
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream(options) {
      seen.push({ provider: options.provider, model: options.model, sessionId: options.sessionId });
      return (async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            framings: [{ label: '重复提交问题', problem: '提交两次会多存一条', signal: '用户说「别重复保存」' }],
            terms: [{ term: '幂等', plain: '重复操作结果一致', askFor: '重复提交不新增记录', sourceUrl: 'javascript:alert(1)' }],
            analogies: [{ field: '收银台', carries: '先确认再写入', breaks: '并发场景不同' }],
            blindSpots: ['失败时怎么提示'],
            rewritten: '做一个幂等保存：重复点击保存不新增第二条记录。',
          }),
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const { handler } = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'host-provider', model: 'host-model' }) },
      agents: {
        get: id => (id === 'sess-reframe'
          ? { model: { current: () => ({ provider: 'session-provider', model: 'session-model' }) } }
          : undefined),
      },
    },
  });
  const res = await request(handler, {
    action: 'reframe',
    requirement: '做个保存功能',
    dossier: { terms: [{ term: '幂等', plain: '重复操作结果一致', askFor: '重复提交不新增记录' }] },
    language: 'zh',
    sessionId: 'sess-reframe',
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.deepEqual(res.json.framings, [{ label: '重复提交问题', problem: '提交两次会多存一条', signal: '用户说「别重复保存」' }]);
  assert.deepEqual(res.json.terms, [{
    term: '幂等',
    plain: '重复操作结果一致',
    askFor: '重复提交不新增记录',
    sourceUrl: '',
  }]);
  assert.deepEqual(res.json.analogies, [{ field: '收银台', carries: '先确认再写入', breaks: '并发场景不同' }]);
  assert.deepEqual(res.json.blindSpots, ['失败时怎么提示']);
  assert.equal(res.json.rewritten, '做一个幂等保存：重复点击保存不新增第二条记录。');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].provider, 'session-provider');
  assert.equal(seen[0].model, 'session-model');
  assert.equal(seen[0].sessionId, 'sess-reframe');

  const noModel = await bootPlugin(t, { config: { researchEnabled: false }, services: {} });
  const unavailable = await request(noModel.handler, {
    action: 'reframe',
    requirement: '做一个页面',
    language: 'zh',
  });
  assert.equal(unavailable.status, 200, unavailable.text);
  assert.deepEqual(unavailable.json, {
    ok: false,
    error: '当前默认模型不可用，请到设置里选择需求澄清模型',
  });
  const sessionUnavailable = await request(noModel.handler, {
    action: 'reframe',
    requirement: '做一个页面',
    language: 'zh',
    sessionId: 'sess-missing',
  });
  assert.equal(sessionUnavailable.status, 200, sessionUnavailable.text);
  assert.deepEqual(sessionUnavailable.json, {
    ok: false,
    error: '当前会话模型和默认模型均不可用，请到设置里选择需求澄清模型',
  });
});

test('approve generates retroNote with the current model, persists it and returns recent retros in evolutionState', async t => {
  const llm = {
    listProviders: () => [{ id: 'host-provider', name: 'Host Provider' }],
    listModels: async () => [{ id: 'host-model', name: 'Host Model' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream() {
      return (async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            items: [
              { area: 'checks', text: '先写失败测试再实现' },
              { area: 'invalid', text: '非法类别应丢弃' },
            ],
          }),
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const booted = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'host-provider', model: 'host-model' }) },
    },
  });
  const store = new TaskCardStore({ file: join(booted.dir, 'cards.json') });
  const card = await store.create({ title: '保存页任务', requirement: '做一个保存页', sessionId: 'sess-work' });
  const approved = await request(booted.handler, { action: 'approve', id: card.id, sessionId: 'sess-current' });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.ok, true);
  assert.equal(approved.json.card.completed, true);
  assert.equal(approved.json.card.retroNote, null);
  let reloaded = await store.get(card.id);
  for (let i = 0; i < 100 && !reloaded.retroNote; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    reloaded = await store.get(card.id);
  }
  assert.deepEqual(reloaded.retroNote.items, [{ area: 'checks', text: '先写失败测试再实现' }]);
  assert.equal(typeof reloaded.retroNote.at, 'number');
  const state = await request(booted.handler, { action: 'evolutionState' });
  assert.equal(state.status, 200, state.text);
  assert.equal(state.json.ok, true);
  assert.equal(state.json.recentRetro.length, 1);
  assert.equal(state.json.recentRetro[0].cardId, card.id);
  assert.equal(state.json.recentRetro[0].title, '保存页任务');
  assert.deepEqual(state.json.recentRetro[0].items, [{ area: 'checks', text: '先写失败测试再实现' }]);

  // 无可用模型时回顾生成失败，但人工终审主流程照常成功。
  const noModel = await bootPlugin(t, { config: { researchEnabled: false }, services: {} });
  const store2 = new TaskCardStore({ file: join(noModel.dir, 'cards.json') });
  const card2 = await store2.create({ title: '无模型回顾', requirement: '做一个页面' });
  const approved2 = await request(noModel.handler, { action: 'approve', id: card2.id });
  assert.equal(approved2.status, 200, approved2.text);
  assert.equal(approved2.json.ok, true);
  assert.equal(approved2.json.card.completed, true);
  assert.equal(approved2.json.card.retroNote, null);
});

test('splitPlan uses the current session model and splitAccept creates ordered child cards with gates', async t => {
  const seen = [];
  const llm = {
    listProviders: () => [
      { id: 'session-provider', name: 'Session Provider' },
      { id: 'host-provider', name: 'Host Provider' },
    ],
    listModels: async provider => (provider === 'session-provider'
      ? [{ id: 'session-model', name: 'Session Model' }]
      : [{ id: 'host-model', name: 'Host Model' }]),
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    stream(options) {
      seen.push({ provider: options.provider, model: options.model, sessionId: options.sessionId });
      return (async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            steps: [
              { title: '搭好基础框架', deliverable: '页面能打开并显示空状态', acceptance: '打开首页能看到空状态' },
              { title: '完成保存功能', deliverable: '用户可以保存一条记录', acceptance: '保存后刷新页面记录还在' },
              { title: '缺验收被过滤', deliverable: '没有验收点' },
            ],
          }),
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const booted = await bootPlugin(t, {
    config: { researchEnabled: false },
    services: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'host-provider', model: 'host-model' }) },
      agents: {
        get: id => (id === 'sess-split'
          ? { model: { current: () => ({ provider: 'session-provider', model: 'session-model' }) } }
          : undefined),
      },
    },
  });
  const createdParent = await request(booted.handler, {
    action: 'create',
    title: '大想法',
    requirement: '做一个完整记账系统',
  });
  assert.equal(createdParent.status, 200, createdParent.text);
  const parent = createdParent.json.card;
  assert.equal(parent.parentId, '');
  assert.equal(parent.stepIndex, 0);

  const planned = await request(booted.handler, {
    action: 'splitPlan',
    id: parent.id,
    language: 'zh',
    sessionId: 'sess-split',
  });
  assert.equal(planned.status, 200, planned.text);
  assert.equal(planned.json.ok, true);
  assert.equal(planned.json.steps.length, 2);
  assert.deepEqual(planned.json.steps[0], {
    title: '搭好基础框架',
    deliverable: '页面能打开并显示空状态',
    acceptance: '打开首页能看到空状态',
  });
  const sessionModelCalls = seen.filter(item => item.provider === 'session-provider');
  assert.equal(sessionModelCalls.length, 1);
  assert.equal(sessionModelCalls[0].model, 'session-model');
  assert.equal(sessionModelCalls[0].sessionId, 'sess-split');

  // 只传 requirement 也能规划。
  const byRequirement = await request(booted.handler, {
    action: 'splitPlan',
    requirement: '做一个个人网站',
    language: 'zh',
  });
  assert.equal(byRequirement.status, 200, byRequirement.text);
  assert.equal(byRequirement.json.ok, true);
  assert.equal(seen.length >= 2, true);

  const noModel = await bootPlugin(t, { config: { researchEnabled: false }, services: {} });
  const unavailable = await request(noModel.handler, {
    action: 'splitPlan',
    requirement: '做一个页面',
    language: 'zh',
  });
  assert.equal(unavailable.status, 200, unavailable.text);
  assert.equal(unavailable.json.ok, false);
  assert.match(unavailable.json.error, /当前默认模型不可用，请到设置里选择需求澄清模型/);

  const steps = [
    { title: ' 第一步 ', deliverable: ' 页面骨架 ', acceptance: ' 打开能看到标题 ' },
    { title: '第二步', deliverable: '保存功能', acceptance: '刷新后数据还在' },
  ];
  const accepted = await request(booted.handler, {
    action: 'splitAccept',
    id: parent.id,
    steps,
    language: 'zh',
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.ok, true);
  assert.equal(accepted.json.cards.length, 2);
  const [child1, child2] = accepted.json.cards;
  assert.equal(child1.parentId, parent.id);
  assert.equal(child1.stepIndex, 1);
  assert.equal(child1.title, '大想法 · 第 1 步：第一步');
  assert.match(child1.requirement, /【分步：第 1\/2 步】第一步/);
  assert.match(child1.requirement, /本步交付：页面骨架/);
  assert.match(child1.requirement, /本步验收：打开能看到标题/);
  assert.match(child1.requirement, /只做本步，不要做后面的步骤。/);
  assert.equal(child2.parentId, parent.id);
  assert.equal(child2.stepIndex, 2);
  assert.equal(child2.title, '大想法 · 第 2 步：第二步');

  const store = new TaskCardStore({ file: join(booted.dir, 'cards.json') });
  const storedChild1 = await store.get(child1.id);
  assert.equal(storedChild1.clarified, true);
  assert.equal(storedChild1.parentId, parent.id);
  assert.equal(storedChild1.stepIndex, 1);
  assert.equal(storedChild1.requirement, child1.requirement);

  const blockedParentStart = await request(booted.handler, { action: 'start', id: parent.id });
  assert.equal(blockedParentStart.status, 400, blockedParentStart.text);
  assert.equal(blockedParentStart.json.ok, false);
  assert.equal(blockedParentStart.json.error, '这张卡已经拆成 2 步，请从子卡按顺序做');
  const blockedParentRevise = await request(booted.handler, {
    action: 'revise',
    id: parent.id,
    feedback: '想重做',
  });
  assert.equal(blockedParentRevise.status, 400, blockedParentRevise.text);
  assert.equal(blockedParentRevise.json.error, '这张卡已经拆成 2 步，请从子卡按顺序做');
  const blockedChildStart = await request(booted.handler, { action: 'start', id: child2.id });
  assert.equal(blockedChildStart.status, 400, blockedChildStart.text);
  assert.equal(blockedChildStart.json.error, '第 1 步还没完成（大想法 · 第 1 步：第一步），先把前一步做完再开始这一步。');

  const badSteps = await request(booted.handler, {
    action: 'splitAccept',
    id: parent.id,
    steps: [{ title: '', deliverable: 'd', acceptance: 'a' }],
  });
  assert.equal(badSteps.status, 200, badSteps.text);
  assert.equal(badSteps.json.ok, false);
  assert.match(badSteps.json.error, /第 1 步的标题、交付和验收都不能为空/);
  const tooMany = await request(booted.handler, {
    action: 'splitAccept',
    id: parent.id,
    steps: Array.from({ length: 6 }, (_, i) => ({ title: `步${i}`, deliverable: 'd', acceptance: 'a' })),
  });
  assert.equal(tooMany.status, 200, tooMany.text);
  assert.equal(tooMany.json.ok, false);
  assert.match(tooMany.json.error, /1–5 步/);

  // 已完成 / 已归档 / 回收站 / 不存在的父卡都被拒绝。
  const completedParent = await request(booted.handler, {
    action: 'create',
    title: '已完成父卡',
    requirement: '已完成需求',
  });
  await request(booted.handler, { action: 'approve', id: completedParent.json.card.id });
  const completedSplit = await request(booted.handler, {
    action: 'splitAccept',
    id: completedParent.json.card.id,
    steps: [{ title: '一', deliverable: 'd', acceptance: 'a' }],
  });
  assert.equal(completedSplit.json.ok, false);
  assert.match(completedSplit.json.error, /已完成/);

  const archivedParent = await request(booted.handler, {
    action: 'create',
    title: '已归档父卡',
    requirement: '归档需求',
  });
  await request(booted.handler, { action: 'archive', id: archivedParent.json.card.id, archived: true });
  const archivedSplit = await request(booted.handler, {
    action: 'splitAccept',
    id: archivedParent.json.card.id,
    steps: [{ title: '一', deliverable: 'd', acceptance: 'a' }],
  });
  assert.equal(archivedSplit.json.ok, false);
  assert.match(archivedSplit.json.error, /已归档/);

  const trashedParent = await request(booted.handler, {
    action: 'create',
    title: '回收站父卡',
    requirement: '回收站需求',
  });
  await request(booted.handler, { action: 'delete', id: trashedParent.json.card.id });
  const trashedSplit = await request(booted.handler, {
    action: 'splitAccept',
    id: trashedParent.json.card.id,
    steps: [{ title: '一', deliverable: 'd', acceptance: 'a' }],
  });
  assert.equal(trashedSplit.json.ok, false);
  assert.match(trashedSplit.json.error, /回收站/);

  const missingSplit = await request(booted.handler, {
    action: 'splitAccept',
    id: 'missing-parent',
    steps: [{ title: '一', deliverable: 'd', acceptance: 'a' }],
  });
  assert.equal(missingSplit.json.ok, false);
  assert.match(missingSplit.json.error, /不存在/);
});
