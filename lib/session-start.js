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


/** 等待 agent 出现在注册表里的默认上限：超时就降级，不阻塞创建。 */
export const AGENT_READY_TIMEOUT_MS = 3000;
/** 轮询间隔：宿主会在会话启动后很快注册 agent，短间隔足够。 */
const AGENT_READY_POLL_MS = 100;

function sleep(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

/**
 * 等目标会话的 live agent 出现。
 * 复用宿主 `agents` 服务按 sessionId 查询；拿不到服务或超时返回 null，
 * 由调用方降级，不让创建流程失败。
 * @param {object} input
 * @param {{ get?: Function }} input.agents 宿主 agents 服务
 * @param {string} input.sessionId 目标会话
 * @param {number} [input.timeoutMs] 等待上限
 */
export async function waitForAgent({ agents, sessionId, timeoutMs = AGENT_READY_TIMEOUT_MS } = {}) {
  if (!agents || typeof agents.get !== 'function' || typeof sessionId !== 'string' || !sessionId) return null;
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  for (;;) {
    try {
      const agent = agents.get(sessionId);
      if (agent) return agent;
    } catch {
      return null;
    }
    if (Date.now() >= deadline) return null;
    await sleep(AGENT_READY_POLL_MS);
  }
}

/**
 * 让执行会话真正进入所选模式（`/目标` 或 `/计划`）。
 * 优先走权威服务（goals.create / planMode.set）；服务缺失或调用失败时返回失败原因，
 * 调用方据此把意图降级成提示词文字，并在卡片上标记状态。
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function applyDirectiveMode({ agent, mode, text = '', services = {} } = {}) {
  if (mode !== 'goal' && mode !== 'plan') return { ok: true };
  if (!agent) return { ok: false, reason: 'agent 未就绪' };
  const objective = typeof text === 'string' ? text.trim() : '';
  if (mode === 'goal') {
    const goals = services.goals;
    if (!goals || typeof goals.create !== 'function') return { ok: false, reason: '宿主未提供 goals 服务' };
    if (!objective) return { ok: false, reason: '目标模式需要填写目标内容' };
    try {
      goals.create(agent, { objective });
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }
  }
  // 优先直接操作状态机；插件作用域里可能看不到 planMode 服务，
  // 那就退回指令通道，/plan 的 handler 内部做的就是同一件事。
  const planMode = services.planMode;
  if (planMode && typeof planMode.set === 'function') {
    try {
      planMode.set(agent, true);
      const commands = services.commands;
      if (objective && commands && typeof commands.execute === 'function') {
        await commands.execute(agent, `/plan ${objective}`, [], new AbortController().signal);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }
  }
  const commands = services.commands;
  if (!commands || typeof commands.execute !== 'function') {
    return { ok: false, reason: '宿主既未提供 planMode 服务，也没有可执行的指令通道' };
  }
  try {
    const line = objective ? `/plan ${objective}` : '/plan';
    const result = await commands.execute(agent, line, [], new AbortController().signal);
    // execute 在指令名无法解析时返回 undefined。
    if (result === undefined) return { ok: false, reason: '指令 /plan 未被宿主识别' };
    const settled = result && typeof result === 'object' && result.result ? result.result : result;
    if (settled && typeof settled === 'object' && settled.kind === 'error') {
      return { ok: false, reason: `指令 /plan 返回错误：${settled.text || '未知原因'}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}
