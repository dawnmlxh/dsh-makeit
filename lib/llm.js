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

function cleanRouteText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 读取 agentDefaultModel 当前声明（未校验 provider 是否注册）；缺失/非法返回 null。 */
export function readDefaultSelection(ctx) {
  try {
    const selector = ctx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel;
    const selection = selector?.currentSelection?.();
    if (selection) {
      const provider = cleanRouteText(selection.provider);
      const model = cleanRouteText(selection.model);
      if (provider && model) return { provider, model };
    }
  } catch {
    // 配置缺失或服务尚未就绪时按不可用处理。
  }
  return null;
}

function getLlmService(ctx) {
  try {
    return ctx.get?.('llm') ?? ctx.llm;
  } catch {
    return undefined;
  }
}

/** 读取宿主 llm 已注册的 provider 列表；同步数组才可用于路由校验，否则返回 null（未知）。 */
function readProviderEntries(llm) {
  if (!llm || typeof llm.listProviders !== 'function') return null;
  try {
    const entries = llm.listProviders();
    return Array.isArray(entries) ? entries : null;
  } catch {
    return null;
  }
}

function providerIdOf(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return cleanRouteText(entry.id ?? entry.provider);
}

/** 在已注册 provider 中解析默认 provider：精确 id 优先，其次兼容 dsh- 前缀/包名别名。 */
function matchProviderId(provider, entries) {
  const ids = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = providerIdOf(entry);
    if (id && !ids.includes(id)) ids.push(id);
  }
  if (ids.includes(provider)) return provider;
  const byLower = new Map(ids.map(id => [id.toLowerCase(), id]));
  const lower = provider.toLowerCase();
  if (byLower.has(lower)) return byLower.get(lower);
  const aliases = provider.startsWith('dsh-') ? [provider.slice(4)] : [`dsh-${provider}`];
  for (const alias of aliases) {
    const hit = byLower.get(alias.toLowerCase());
    if (hit) return hit;
  }
  for (const entry of entries) {
    const id = providerIdOf(entry);
    if (!id) continue;
    for (const label of [entry.name, entry.displayName]) {
      const text = cleanRouteText(label);
      if (text && text.toLowerCase() === lower) return id;
    }
  }
  return '';
}

/**
 * 读取并校验 agentDefaultModel 的默认路由：provider 已注册时返回 id（兼容别名），
 * 宿主明确提供了 provider 列表但没有可用 provider 时返回 null；未提供列表的宿主/测试桩保守信任选择。
 */
export function resolveDefaultRoute(ctx) {
  const selection = readDefaultSelection(ctx);
  if (!selection) return null;
  const entries = readProviderEntries(getLlmService(ctx));
  if (entries === null) return selection;
  if (entries.length === 0) return null;
  const provider = matchProviderId(selection.provider, entries);
  return provider ? { provider, model: selection.model } : null;
}

function catalogTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 解析宿主模型目录中第一个可用（或与默认模型同名）的 provider/model，用于默认路由失效时的无感兜底。 */
async function resolveFallbackCatalogRoute(llm, { preferredModel = '' } = {}) {
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return null;
  let rawProviders;
  try {
    rawProviders = await catalogTimeout(Promise.resolve(llm.listProviders()), 4000, '读取模型提供方超时');
  } catch {
    return null;
  }
  const providers = [];
  const seen = new Set();
  for (const entry of Array.isArray(rawProviders) ? rawProviders : []) {
    const id = providerIdOf(entry);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let rawModels;
    try {
      rawModels = await catalogTimeout(Promise.resolve(llm.listModels(id)), 4000, `读取 ${id} 模型目录超时`);
    } catch {
      continue;
    }
    const models = (Array.isArray(rawModels) ? rawModels : [])
      .map(model => (model && typeof model.id === 'string' ? model.id : ''))
      .filter(Boolean);
    if (models.length > 0) providers.push({ id, models });
  }
  if (providers.length === 0) return null;
  if (preferredModel) {
    for (const provider of providers) {
      if (provider.models.includes(preferredModel)) return { provider: provider.id, model: preferredModel };
    }
  }
  const first = providers[0];
  return { provider: first.id, model: first.models[0] };
}

/** 判断错误链是否表示宿主未注册该 provider 的 adapter。 */
function isNoAdapterFailure(value) {
  if (!value) return false;
  if (typeof value === 'string') return /no adapter registered for provider/i.test(value) || value === 'NO_ADAPTER';
  if (typeof value !== 'object') return false;
  if (value.code === 'NO_ADAPTER') return true;
  if (typeof value.message === 'string' && /no adapter registered for provider/i.test(value.message)) return true;
  if (value.failure && isNoAdapterFailure(value.failure)) return true;
  return false;
}

function purposeModelLabel(purpose) {
  return purpose === 'judge' ? '完成判定模型' : '需求澄清模型';
}

function unavailableMessage({ purpose = 'clarify', provider = '', isDefault = true } = {}) {
  const label = purposeModelLabel(purpose);
  const detail = provider ? `（提供方 "${provider}" 未注册适配器）` : '';
  return isDefault
    ? `当前默认模型不可用，请到设置里选择${label}${detail}`
    : `当前所选模型不可用，请到设置里重新选择${label}${detail}`;
}

function modelUnavailableError(options) {
  const error = new Error(unavailableMessage(options));
  error.code = 'MODEL_UNAVAILABLE';
  return error;
}

/**
 * 创建一次性的模型文本生成器（供澄清与感知判断复用）。
 * options.getRoute 可返回插件设置中选择的 provider/model；留空时回退 DSH 默认模型。
 */
export function createModelRunner(ctx, { getRoute, purpose = 'clarify' } = {}) {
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
      const llm = getLlmService(ctx);
      if (typeof llm?.stream !== 'function') return false;
      if (resolveRoute() !== null) return true;
      // 默认模型声明存在但其 provider 尚未注册时，generate 会尝试从宿主模型目录兜底一个可用模型；
      // 只有宿主至少注册了一个 provider 时才认为还有可调用通道。
      if (!readDefaultSelection(ctx)) return false;
      const entries = readProviderEntries(llm);
      return Array.isArray(entries) && entries.length > 0;
    },

    /**
     * 调用所选模型（或 DSH 默认模型）并返回拼接后的纯文本。
     * @param {{system: string, user: string, maxTokens?: number, timeoutMs?: number, sessionId?: string, onUsage?: (usage: object | null) => void}} input
     * @returns {Promise<{text: string, route: string, usage?: object}>}
     */
    async generate({ system, user, maxTokens = 800, timeoutMs = 30000, sessionId, imageAttachment = null, externalSignal = null, onUsage = null } = {}) {
      const llm = getLlmService(ctx);
      if (typeof llm?.stream !== 'function') throw new Error('LLM 服务不可用');
      let route = resolveRoute();
      let usedFallback = false;
      if (!route) {
        const rawDefault = readDefaultSelection(ctx);
        if (rawDefault) {
          const fallback = await resolveFallbackCatalogRoute(llm, { preferredModel: rawDefault.model });
          if (fallback) {
            route = fallback;
            usedFallback = true;
          }
        }
      }
      if (!route) {
        const rawDefault = readDefaultSelection(ctx);
        throw modelUnavailableError({ purpose, provider: rawDefault?.provider || '', isDefault: true });
      }
      const resolvedDefault = resolveDefaultRoute(ctx);
      const rawDefault = readDefaultSelection(ctx);
      const routeIsDefault = usedFallback
        || Boolean(resolvedDefault && route.provider === resolvedDefault.provider && route.model === resolvedDefault.model)
        || Boolean(rawDefault && route.provider === rawDefault.provider && route.model === rawDefault.model);
      const unavailable = () => modelUnavailableError({
        purpose,
        provider: route.provider,
        isDefault: routeIsDefault,
      });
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
        if (isNoAdapterFailure(error)) throw unavailable();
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
        if (isNoAdapterFailure(finish.failure) || isNoAdapterFailure(failureDetail)) throw unavailable();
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
