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

test('previewPrompt uses selected session model tokenizer and returns exact/approx previews through real apply()', async t => {
  const { handler } = await bootPlugin(t, {});
  const draft = {
    title: '预览卡',
    requirement: '做一个可拖入 Excel 的报销表网页',
    research: { status: 'ok', dossier: { deliverable: '网页', acceptance: ['能汇总'] } },
    skills: ['skill-a'],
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
      requirement: routeDraft.requirement,
      research: routeDraft.research,
      skills: routeDraft.skills,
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
  assert.equal(exact.json.prompt_preview_truncated, exactExpected.prompt.length > 8000);

  const approxDraft = { ...draft, sessionModelProvider: 'anthropic', sessionModelName: 'claude-3-7-sonnet' };
  const approxExpected = await buildExpected(approxDraft);
  const approx = await request(handler, { action: 'previewPrompt', draft: approxDraft });
  assert.equal(approx.status, 200, approx.text);
  assert.equal(approx.json.ok, true);
  assert.equal(approx.json.prompt_token_approx, true);
  assert.equal(approx.json.prompt_token_count, approxExpected.detailed.count);

  const empty = await request(handler, { action: 'previewPrompt' });
  assert.equal(empty.status, 200, empty.text);
  assert.equal(empty.json.ok, true);
  assert.ok(empty.json.prompt_token_count > 0);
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
