/**
 * Host 侧辅助模型调用：走 DSH 公开的 llm.stream 与默认模型选择。
 * 仅用于需求澄清与任务完成判断，不改变任何会话的对话记录。
 */
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';

function lowestReasoningEffort(info) {
  const efforts = info?.reasoning?.efforts;
  if (!Array.isArray(efforts)) return undefined;
  const ids = efforts
    .map(entry => (entry !== null && typeof entry === 'object' ? entry.id : undefined))
    .filter(id => typeof id === 'string' && id.length > 0);
  if (ids.length === 0) return undefined;
  const order = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  let best;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const id of ids) {
    const rank = order.indexOf(id);
    if (rank >= 0 && rank < bestRank) {
      best = id;
      bestRank = rank;
    }
  }
  return best ?? ids[0];
}

/** 读取 agentDefaultModel 服务的当前默认路由；不可用时返回 null。 */
export function resolveDefaultRoute(ctx) {
  try {
    const selector = ctx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel;
    const selection = selector?.currentSelection?.();
    if (
      selection
      && typeof selection.provider === 'string' && selection.provider
      && typeof selection.model === 'string' && selection.model
    ) {
      return { provider: selection.provider, model: selection.model };
    }
  } catch {
    // 配置缺失或服务尚未就绪时按不可用处理。
  }
  return null;
}

/**
 * 创建一次性的模型文本生成器（供澄清与感知判断复用）。
 * options.getRoute 可返回插件设置中选择的 provider/model；留空时回退 DSH 默认模型。
 */
export function createModelRunner(ctx, { getRoute } = {}) {
  /** 每次调用时解析路由，设置变更后下一次模型调用立即使用新选择。 */
  const resolveRoute = () => {
    let selected;
    try {
      selected = typeof getRoute === 'function' ? getRoute() : undefined;
    } catch {
      selected = undefined;
    }
    if (selected && typeof selected.provider === 'string' && selected.provider && typeof selected.model === 'string' && selected.model) {
      return { provider: selected.provider, model: selected.model };
    }
    return resolveDefaultRoute(ctx);
  };
  return {
    available() {
      const llm = ctx.get?.('llm') ?? ctx.llm;
      return typeof llm?.stream === 'function' && resolveRoute() !== null;
    },

    /**
     * 调用所选模型（或 DSH 默认模型）并返回拼接后的纯文本。
     * @param {{system: string, user: string, maxTokens?: number, timeoutMs?: number, sessionId?: string, onUsage?: (usage: object | null) => void}} input
     * @returns {Promise<{text: string, route: string, usage?: object}>}
     */
    async generate({ system, user, maxTokens = 800, timeoutMs = 30000, sessionId, imageAttachment = null, externalSignal = null, onUsage = null } = {}) {
      const llm = ctx.get?.('llm') ?? ctx.llm;
      if (typeof llm?.stream !== 'function') throw new Error('LLM 服务不可用');
      const route = resolveRoute();
      if (!route) throw new Error('未找到可用模型：请先在任务卡片设置中选择模型，或配置 DSH 默认模型');
      const assembler = new BlockAssembler();
      let usageReported = false;
      /** 把本次调用收到的真实 usage（或缺失标记）交给流程累加器；旁路失败不影响主流程。 */
      const reportUsage = () => {
        if (usageReported || typeof onUsage !== 'function') return;
        usageReported = true;
        try {
          onUsage(assembler.usage ?? null);
        } catch {
          // usage 收集只是旁路元数据，不能影响提示词生成与模型调用。
        }
      };
      const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;
      const timeoutSignal = AbortSignal.timeout(limitMs);
      const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
      // 辅助调用优选模型支持的最低推理等级：默认高推理会拖延并吃光输出预算。
      let reasoningEffort;
      try {
        if (typeof llm.resolveModelInfo === 'function') {
          const info = await Promise.resolve(llm.resolveModelInfo(route.provider, route.model));
          if (imageAttachment && Array.isArray(info?.inputModalities) && !info.inputModalities.includes('image')) {
            throw new Error(`所选模型 ${route.model} 不支持图片输入（inputModalities=${info.inputModalities.join(',')}），请在设置中配置视觉模型`);
          }
          reasoningEffort = lowestReasoningEffort(info);
        }
      } catch (error) {
        if (imageAttachment && /不支持图片/.test(String(error?.message))) throw error;
        reasoningEffort = undefined;
      }
      const content = imageAttachment
        ? [{ type: 'text', text: String(user ?? '') }, { type: 'image', attachment: imageAttachment }]
        : [{ type: 'text', text: String(user ?? '') }];
      try {
        const stream = llm.stream({
          provider: route.provider,
          model: route.model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
          messages: [createUserMessage({
            content,
            source: { kind: 'plugin:dsh-makeit:llm', form: 'catalog' },
          })],
          system: String(system ?? ''),
          maxTokens,
          temperature: 0,
          signal,
        });
        for await (const chunk of stream) assembler.push(chunk);
      } catch (error) {
        // 失败/中断前可能已收到 usage 分片，同样要计入本次流程。
        reportUsage();
        const name = error && typeof error === 'object' ? error.name : '';
        if (externalSignal?.aborted) throw new Error('模型调用已被取消');
        if (timeoutSignal.aborted || name === 'AbortError' || name === 'TimeoutError') {
          throw new Error(`模型调用超时或被中断（${Math.round(limitMs / 1000)} 秒）`);
        }
        throw error;
      }
      // 流正常结束（包括 finish 为 error/max-tokens 的情况）时先记下本次真实 usage，再做结果校验。
      reportUsage();
      if (timeoutSignal.aborted) {
        throw new Error(`模型调用超时（${Math.round(limitMs / 1000)} 秒）`);
      }
      const finish = assembler.finish;
      const failureDetail = finish?.failure?.message || finish?.failure?.code || '';
      if (finish && finish.kind === 'error') {
        throw new Error(`模型调用失败：${failureDetail || '未知错误'}`);
      }
      if (finish && finish.kind === 'aborted') {
        if (externalSignal?.aborted) throw new Error('模型调用已被取消');
        throw new Error(failureDetail
          ? `模型调用被上游中断：${failureDetail}`
          : `模型连接被上游中断（${route.provider}/${route.model} 返回取消，常见于网关断流或推理超时）`);
      }
      if (finish && finish.kind === 'max-tokens') {
        throw new Error(`模型输出达到 maxTokens=${maxTokens} 被截断（推理模型可能把预算耗在思考上）`);
      }
      const text = assembler.blocks()
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('')
        .trim();
      if (!text) throw new Error('模型返回为空');
      return { text, route: `${route.provider}/${route.model}`, ...(assembler.usage ? { usage: assembler.usage } : {}) };
    },
  };
}
