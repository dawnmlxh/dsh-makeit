/**
 * Host 侧辅助模型调用：走 DSH 公开的 llm.stream。
 * 路由优先级：显式选择的模型 → 当前会话模型 → 宿主默认模型 → 模型目录兜底；
 * 仅用于澄清、判定、重排、功课、预测、自进化提案等辅助调用，不改变会话记录。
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

/** 归一化模型路由对象（仅保留非空 provider/model）。 */
function normalizeSelection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const provider = cleanRouteText(value.provider);
  const model = cleanRouteText(value.model);
  return provider && model ? { provider, model } : null;
}

function getLlmService(ctx) {
  try {
    return ctx.get?.('llm') ?? ctx.llm;
  } catch {
    return undefined;
  }
}

function getOptionalService(ctx, name) {
  try {
    return ctx.get?.(name) ?? (ctx && typeof ctx === 'object' ? ctx[name] : undefined);
  } catch {
    return undefined;
  }
}

/** 读取 agentDefaultModel 当前声明（未校验 provider 是否注册）；缺失/非法返回 null。 */
export function readDefaultSelection(ctx) {
  try {
    const selector = ctx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel;
    const selection = selector?.currentSelection?.();
    const normalized = normalizeSelection(selection);
    if (normalized) return normalized;
  } catch {
    // 配置缺失或服务尚未就绪时按不可用处理。
  }
  return null;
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

/** 在已注册 provider 中解析 provider：精确 id 优先，其次兼容 dsh- 前缀/包名别名。 */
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

/** 用宿主已注册 provider 校验并归一化路由；宿主未提供 provider 列表时保守信任。 */
function validateRouteAgainstProviders(ctx, route) {
  const normalized = normalizeSelection(route);
  if (!normalized) return null;
  const entries = readProviderEntries(getLlmService(ctx));
  if (entries === null) return normalized;
  if (entries.length === 0) return null;
  const provider = matchProviderId(normalized.provider, entries);
  return provider ? { provider, model: normalized.model } : null;
}

/**
 * 读取并校验 agentDefaultModel 的默认路由：provider 已注册时返回 id（兼容别名），
 * 宿主明确提供了 provider 列表但没有可用 provider 时返回 null；未提供列表的宿主/测试桩保守信任选择。
 */
export function resolveDefaultRoute(ctx) {
  const selection = readDefaultSelection(ctx);
  if (!selection) return null;
  return validateRouteAgainstProviders(ctx, selection);
}

function routeFromSelectionState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.prototype.hasOwnProperty.call(value, 'next') || Object.prototype.hasOwnProperty.call(value, 'lastUsed')) {
    return normalizeSelection(value.next) ?? normalizeSelection(value.lastUsed);
  }
  return normalizeSelection(value);
}

function modelFromAgent(agent) {
  if (!agent || typeof agent !== 'object') return null;
  try {
    const current = typeof agent.model?.current === 'function' ? agent.model.current() : null;
    const normalized = normalizeSelection(current);
    if (normalized) return normalized;
  } catch {
    // agent.model 尚未就绪时继续尝试其它会话模型来源。
  }
  return null;
}

/** 同步读取当前会话模型：live Agent.model.current() → Session 投影 → requestHeader。 */
function readSessionModelSync(ctx, sessionId) {
  const id = cleanRouteText(sessionId);
  if (!id) return null;
  const agents = getOptionalService(ctx, 'agents');
  const liveAgent = typeof agents?.get === 'function' ? agents.get(id) : undefined;
  const fromAgent = modelFromAgent(liveAgent);
  if (fromAgent) return fromAgent;

  const sessions = getOptionalService(ctx, 'sessions');
  const session = typeof sessions?.get === 'function' ? sessions.get(id) : undefined;
  if (!session) return null;
  const projections = getOptionalService(ctx, 'sessionProjections');
  if (projections && typeof projections.getProjections === 'function') {
    try {
      const block = projections.getProjections(session, ['modelSelection']);
      const fromProjection = routeFromSelectionState(block?.values?.modelSelection ?? block?.modelSelection);
      if (fromProjection) return fromProjection;
    } catch {
      // 投影读取失败时继续尝试缓存或请求头。
    }
  }
  const header = session.header && typeof session.header === 'object' ? session.header : session;
  if (projections && typeof projections.getProjectionsFromCache === 'function' && header) {
    try {
      const block = projections.getProjectionsFromCache(header, ['modelSelection']);
      const fromCache = routeFromSelectionState(block?.values?.modelSelection ?? block?.modelSelection);
      if (fromCache) return fromCache;
    } catch {
      // 缓存不可用时继续尝试 requestHeader。
    }
  }
  try {
    const requestHeader = typeof session.requestHeader === 'function' ? session.requestHeader() : null;
    const fromHeader = normalizeSelection(requestHeader?.config);
    if (fromHeader) return fromHeader;
  } catch {
    // requestHeader 不可用时按无模型处理。
  }
  return null;
}

/** 从会话日志事件推导最后使用的模型（model/selection 或 request/header）。 */
function modelFromSessionEvents(events) {
  let current = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'model/selection') {
      const normalized = normalizeSelection(event.data);
      if (normalized) current = normalized;
    } else if (event.type === 'request/header') {
      const normalized = normalizeSelection(event.data?.header?.config ?? event.data?.config);
      if (normalized) current = normalized;
    }
  }
  return current;
}

async function resolveSessionModelRaw(ctx, sessionId) {
  const sync = readSessionModelSync(ctx, sessionId);
  if (sync) return sync;
  const id = cleanRouteText(sessionId);
  if (!id) return null;

  const controller = getOptionalService(ctx, 'sessionController');
  if (typeof controller?.resolveAgent === 'function') {
    try {
      const found = await controller.resolveAgent(id);
      const route = modelFromAgent(found?.agent ?? found)
        ?? routeFromSelectionState(found?.modelSelection ?? found?.selection);
      if (route) return route;
    } catch {
      // 会话无法恢复时继续尝试只读日志。
    }
  }

  const sessionQuery = getOptionalService(ctx, 'sessionQuery');
  if (typeof sessionQuery?.readSession === 'function') {
    try {
      const snapshot = await sessionQuery.readSession(id);
      const fromEvents = modelFromSessionEvents(snapshot?.events);
      if (fromEvents) return fromEvents;
      const fromProjection = routeFromSelectionState(
        snapshot?.projections?.modelSelection
        ?? snapshot?.projections?.values?.modelSelection,
      );
      if (fromProjection) return fromProjection;
    } catch {
      // 日志不可读时按无会话模型处理。
    }
  }
  return null;
}

/** 读取当前会话模型路由并校验宿主 provider（不可用时返回 null，由调用方走回退链）。 */
export async function resolveSessionModelRoute(ctx, sessionId) {
  const raw = await resolveSessionModelRaw(ctx, sessionId);
  if (!raw) return null;
  return validateRouteAgainstProviders(ctx, raw);
}

function catalogTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function routeKey(route) {
  return route ? `${route.provider}\u0000${route.model}` : '';
}

/** 解析宿主模型目录中的可用 provider/model（优先同名模型，跳过已尝试路由），用于回退链兜底。 */
async function resolveFallbackCatalogRoute(llm, { preferredModels = [], exclude = [] } = {}) {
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
  const tried = new Set((Array.isArray(exclude) ? exclude : []).map(routeKey));
  for (const preferred of Array.isArray(preferredModels) ? preferredModels : []) {
    if (!preferred) continue;
    for (const provider of providers) {
      if (!provider.models.includes(preferred)) continue;
      const route = { provider: provider.id, model: preferred };
      if (!tried.has(routeKey(route))) return route;
    }
  }
  for (const provider of providers) {
    for (const model of provider.models) {
      const route = { provider: provider.id, model };
      if (!tried.has(routeKey(route))) return route;
    }
  }
  return null;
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

function unavailableMessage({ purpose = 'clarify', provider = '', scope = 'default' } = {}) {
  const label = purposeModelLabel(purpose);
  const detail = provider ? `（提供方 "${provider}" 未注册适配器）` : '';
  if (scope === 'configured') return `当前所选模型不可用，请到设置里重新选择${label}${detail}`;
  if (scope === 'session') return `当前会话模型不可用，请到设置里选择${label}${detail}`;
  if (scope === 'all') return `当前会话模型和默认模型均不可用，请到设置里选择${label}${detail}`;
  return `当前默认模型不可用，请到设置里选择${label}${detail}`;
}

function modelUnavailableError(options = {}) {
  const error = new Error(unavailableMessage(options));
  error.code = 'MODEL_UNAVAILABLE';
  return error;
}

/**
 * 创建一次性的模型文本生成器（供澄清、判定、重排、功课、预测、提案等复用）。
 * options.getRoute 返回显式选择的 provider/model；留空时按当前会话模型 → 宿主默认 → 模型目录兜底。
 */
export function createModelRunner(ctx, { getRoute, purpose = 'clarify' } = {}) {
  const resolveConfiguredRoute = () => {
    let selected;
    try {
      selected = typeof getRoute === 'function' ? getRoute() : undefined;
    } catch {
      selected = undefined;
    }
    return normalizeSelection(selected);
  };

  return {
    available(sessionId) {
      const llm = getLlmService(ctx);
      if (typeof llm?.stream !== 'function') return false;
      if (resolveConfiguredRoute()) return true;
      if (sessionId && readSessionModelSync(ctx, sessionId)) return true;
      if (resolveDefaultRoute(ctx)) return true;
      const entries = readProviderEntries(llm);
      return Array.isArray(entries) && entries.length > 0;
    },

    /**
     * 调用辅助模型并返回拼接后的纯文本。
     * 路由按「显式设置 → 当前会话模型 → 宿主默认模型 → 模型目录兜底」顺序尝试，全部失败时给出可操作中文提示。
     * @param {{system: string, user: string, maxTokens?: number, timeoutMs?: number, sessionId?: string, onUsage?: (usage: object | null) => void}} input
     * @returns {Promise<{text: string, route: string, usage?: object}>}
     */
    async generate({ system, user, maxTokens = 800, timeoutMs = 30000, sessionId, imageAttachment = null, externalSignal = null, onUsage = null } = {}) {
      const llm = getLlmService(ctx);
      if (typeof llm?.stream !== 'function') throw new Error('LLM 服务不可用');
      const rawDefault = readDefaultSelection(ctx);
      const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;

      const providerLabelScope = source => {
        if (source === 'configured') return 'configured';
        if (source === 'session') return 'session';
        if (source === 'catalog') return sessionId ? 'all' : 'default';
        return 'default';
      };

      const attempt = async (route, source) => {
        const timeoutSignal = AbortSignal.timeout(limitMs);
        const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
        const unavailable = () => modelUnavailableError({
          purpose,
          provider: route.provider,
          scope: providerLabelScope(source),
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
      };

      const configuredRoute = resolveConfiguredRoute();
      const attempted = [];
      let lastError = null;
      let defaultError = null;
      const tryRoute = async (route, source) => {
        const normalized = normalizeSelection(route);
        if (!normalized) return null;
        const key = routeKey(normalized);
        if (attempted.some(item => item.key === key)) return null;
        attempted.push({ key, route: normalized, source });
        try {
          return await attempt(normalized, source);
        } catch (error) {
          if (externalSignal?.aborted) throw error;
          lastError = error;
          return null;
        }
      };

      if (configuredRoute) {
        const configuredIsDefault = rawDefault
          && configuredRoute.provider === rawDefault.provider
          && configuredRoute.model === rawDefault.model;
        const output = await tryRoute(configuredRoute, configuredIsDefault ? 'default' : 'configured');
        if (output) return output;
        // 显式选择的模型失败时不静默改用其它模型，直接返回可操作错误。
        if (lastError?.code === 'MODEL_UNAVAILABLE') throw lastError;
        if (lastError) throw lastError;
        throw modelUnavailableError({ purpose, provider: configuredRoute.provider, scope: configuredIsDefault ? 'default' : 'configured' });
      }

      let sessionRoute = null;
      if (sessionId) {
        try {
          sessionRoute = await resolveSessionModelRoute(ctx, sessionId);
        } catch {
          sessionRoute = null;
        }
        const output = await tryRoute(sessionRoute, 'session');
        if (output) return output;
      }

      const defaultRoute = resolveDefaultRoute(ctx);
      {
        const previousError = lastError;
        const output = await tryRoute(defaultRoute, 'default');
        if (output) return output;
        if (lastError !== previousError) defaultError = lastError;
      }

      const preferredModels = [];
      if (sessionRoute?.model) preferredModels.push(sessionRoute.model);
      if (defaultRoute?.model) preferredModels.push(defaultRoute.model);
      if (rawDefault?.model) preferredModels.push(rawDefault.model);
      const catalogRoute = await resolveFallbackCatalogRoute(llm, {
        preferredModels,
        exclude: attempted.map(item => item.route),
      });
      {
        const output = await tryRoute(catalogRoute, 'catalog');
        if (output) return output;
      }

      if (!sessionId && defaultError?.code === 'MODEL_UNAVAILABLE') throw defaultError;
      if (!sessionId && lastError?.code === 'MODEL_UNAVAILABLE') throw lastError;
      const scope = sessionId ? 'all' : 'default';
      throw modelUnavailableError({
        purpose,
        provider: sessionId ? '' : (defaultRoute?.provider || rawDefault?.provider || ''),
        scope,
      });
    },
  };
}
