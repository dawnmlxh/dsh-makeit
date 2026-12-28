import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../index.js';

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
