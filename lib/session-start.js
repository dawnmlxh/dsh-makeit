/**
 * 新会话创建后的配置与提示词发送：权限设置或发送失败时，在错误对象上保留已创建的会话 ID，
 * 供上层把会话关联到任务卡片，避免留下无人跟踪的孤儿会话。纯 Node 模块，依赖通过参数注入。
 */
import { randomUUID } from 'node:crypto';
import { errorMessage } from './json-util.js';

/** 给已创建会话之后发生的失败打上会话 ID，交给上层关联到卡片。 */
export function withCreatedSessionId(error, sessionId) {
  const wrapped = new Error(errorMessage(error), { cause: error });
  wrapped.createdSessionId = sessionId;
  wrapped.sessionId = sessionId;
  return wrapped;
}

/**
 * 在已经创建的新会话上设置权限预设并发送提示词。
 * @param {object} input
 * @param {string} input.sessionId 已创建的会话 ID
 * @param {string} input.prompt 要发送的提示词
 * @param {{ prompt: Function }} input.controller 会话控制器
 * @param {string} [input.permissionPreset] 权限预设；空字符串表示不设置
 * @param {{ setPreset?: Function } | undefined} input.permissionPresets 权限预设服务
 * @param {string} [input.modelProvider] 新会话模型提供方；留空表示跟随 DSH 默认模型
 * @param {string} [input.modelName] 新会话模型 ID；与 modelProvider 必须成对出现
 * @returns {Promise<{sessionId: string}>}
 */
export async function configureAndPromptCreatedSession({
  sessionId,
  prompt,
  controller,
  permissionPreset = '',
  permissionPresets,
  modelProvider = '',
  modelName = '',
} = {}) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('创建新会话失败：未返回会话 ID');
  }
  const provider = typeof modelProvider === 'string' ? modelProvider.trim() : '';
  const model = typeof modelName === 'string' ? modelName.trim() : '';
  if (Boolean(provider) !== Boolean(model)) {
    throw withCreatedSessionId(new Error('会话模型提供方与会话模型必须同时填写或同时留空'), sessionId);
  }
  if (provider && model) {
    if (typeof controller.selectModel !== 'function') {
      throw withCreatedSessionId(new Error('当前 DSH 环境不支持为新会话选择模型'), sessionId);
    }
    try {
      await controller.selectModel({ sessionId, provider, model });
    } catch (error) {
      throw withCreatedSessionId(
        new Error(`新会话 ${sessionId} 已创建，但设置会话模型失败：${errorMessage(error)}`),
        sessionId,
      );
    }
  }
  const permission = typeof permissionPreset === 'string' ? permissionPreset.trim() : '';
  if (permission) {
    if (!permissionPresets || typeof permissionPresets.setPreset !== 'function') {
      throw withCreatedSessionId(
        new Error('当前 DSH 环境缺少 permissionPresets 服务，无法设置会话权限'),
        sessionId,
      );
    }
    try {
      permissionPresets.setPreset({ sessionId, preset: permission });
    } catch (error) {
      throw withCreatedSessionId(
        new Error(`新会话 ${sessionId} 已创建，但设置会话权限失败：${errorMessage(error)}`),
        sessionId,
      );
    }
  }
  const requestId = `makeit-${randomUUID()}`;
  try {
    await controller.prompt(
      {
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      },
      new AbortController().signal,
    );
  } catch (error) {
    throw withCreatedSessionId(
      new Error(`新会话 ${sessionId} 已创建，但发送提示词失败：${errorMessage(error)}`),
      sessionId,
    );
  }
  return { sessionId };
}
