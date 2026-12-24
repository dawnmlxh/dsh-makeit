import test from 'node:test';
import assert from 'node:assert/strict';
import { configureAndPromptCreatedSession } from '../lib/session-start.js';

test('created session error carries sessionId when setting permission fails', async () => {
  let promptCalls = 0;
  await assert.rejects(
    () => configureAndPromptCreatedSession({
      sessionId: 'sess-created',
      prompt: '任务提示词',
      controller: { prompt: async () => { promptCalls += 1; } },
      permissionPreset: 'read-only',
      permissionPresets: { setPreset: () => { throw new Error('preset denied'); } },
    }),
    error => {
      assert.equal(error.sessionId, 'sess-created');
      assert.equal(error.createdSessionId, 'sess-created');
      assert.match(error.message, /新会话 sess-created 已创建，但设置会话权限失败：preset denied/);
      return true;
    },
  );
  assert.equal(promptCalls, 0);
});

test('created session error carries sessionId when sending the prompt fails', async () => {
  const presetCalls = [];
  await assert.rejects(
    () => configureAndPromptCreatedSession({
      sessionId: 'sess-prompt',
      prompt: '任务提示词',
      controller: { prompt: async () => { throw new Error('transport closed'); } },
      permissionPreset: 'workspace-write',
      permissionPresets: { setPreset: args => presetCalls.push(args) },
    }),
    error => {
      assert.equal(error.sessionId, 'sess-prompt');
      assert.equal(error.createdSessionId, 'sess-prompt');
      assert.match(error.message, /新会话 sess-prompt 已创建，但发送提示词失败：transport closed/);
      return true;
    },
  );
  assert.deepEqual(presetCalls, [{ sessionId: 'sess-prompt', preset: 'workspace-write' }]);
});

test('missing permission service also preserves the created sessionId', async () => {
  await assert.rejects(
    () => configureAndPromptCreatedSession({
      sessionId: 'sess-no-service',
      prompt: '任务提示词',
      controller: { prompt: async () => {} },
      permissionPreset: 'read-only',
      permissionPresets: undefined,
    }),
    error => error.sessionId === 'sess-no-service'
      && /缺少 permissionPresets 服务/.test(error.message),
  );
});

test('configureAndPromptCreatedSession sets permission before sending the prompt', async () => {
  const order = [];
  const result = await configureAndPromptCreatedSession({
    sessionId: 'sess-ok',
    prompt: '完整提示词',
    controller: {
      prompt: async (request, signal) => {
        order.push(`prompt:${request.sessionId}:${request.content[0].text}`);
        assert.equal(signal.aborted, false);
      },
    },
    permissionPreset: 'read-only',
    permissionPresets: {
      setPreset: args => order.push(`preset:${args.sessionId}:${args.preset}`),
    },
  });
  assert.deepEqual(result, { sessionId: 'sess-ok' });
  assert.deepEqual(order, ['preset:sess-ok:read-only', 'prompt:sess-ok:完整提示词']);
});

test('configureAndPromptCreatedSession selects the requested model before permission and prompt', async () => {
  const order = [];
  const result = await configureAndPromptCreatedSession({
    sessionId: 'sess-model',
    prompt: '带模型的提示词',
    controller: {
      selectModel: async args => {
        order.push(`model:${args.sessionId}:${args.provider}/${args.model}`);
      },
      prompt: async request => {
        order.push(`prompt:${request.sessionId}`);
      },
    },
    modelProvider: 'dsh-opencode-go',
    modelName: 'deepseek-v4.1-flash',
    permissionPreset: 'read-only',
    permissionPresets: {
      setPreset: args => order.push(`preset:${args.sessionId}:${args.preset}`),
    },
  });
  assert.deepEqual(result, { sessionId: 'sess-model' });
  assert.deepEqual(order, [
    'model:sess-model:dsh-opencode-go/deepseek-v4.1-flash',
    'preset:sess-model:read-only',
    'prompt:sess-model',
  ]);
});

test('created session error carries sessionId when selecting the model fails', async () => {
  let promptCalls = 0;
  await assert.rejects(
    () => configureAndPromptCreatedSession({
      sessionId: 'sess-model-fail',
      prompt: '任务提示词',
      controller: {
        selectModel: async () => { throw new Error('model unavailable'); },
        prompt: async () => { promptCalls += 1; },
      },
      modelProvider: 'p1',
      modelName: 'm1',
    }),
    error => {
      assert.equal(error.sessionId, 'sess-model-fail');
      assert.equal(error.createdSessionId, 'sess-model-fail');
      assert.match(error.message, /新会话 sess-model-fail 已创建，但设置会话模型失败：model unavailable/);
      return true;
    },
  );
  assert.equal(promptCalls, 0);
});
