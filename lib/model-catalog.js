/**
 * 辅助模型目录读取与模型选择校验。
 * 通过 DSH `llm` 服务列出已注册提供方与各提供方公开的模型；单个提供方失败或超时
 * 不会拖垮整个目录，保存设置时再按目录成员资格校验用户选择。
 */
import { errorMessage } from './json-util.js';

const DEFAULT_TIMEOUT_MS = 4000;
const MAX_MODEL_DESCRIPTION_CHARS = 240;

export const MODEL_CATALOG_TTL_MS = 60000;
export const MODEL_CATALOG_FAILURE_TTL_MS = 5000;

function isModelCatalogFailure(value) {
  if (!value || typeof value !== 'object') return true;
  if (!Array.isArray(value.providers)) return true;
  const errors = Array.isArray(value.errors) ? value.errors : [];
  return errors.length > 0;
}

/**
 * 模型目录内存缓存：成功结果缓存 ttlMs（默认 60s），失败/部分失败缓存 failureTtlMs（默认 5s）。
 * - 并发 get 共用同一在途 Promise；
 * - refresh=true 或 invalidate() 重新读取，旧在途结果不写回缓存；
 * - loadCatalog 抛错时按失败 TTL 缓存错误并重新抛出。
 */
export function createModelCatalogCache(loadCatalog, {
  now = Date.now,
  ttlMs = MODEL_CATALOG_TTL_MS,
  failureTtlMs = MODEL_CATALOG_FAILURE_TTL_MS,
} = {}) {
  if (typeof loadCatalog !== 'function') throw new TypeError('loadCatalog 必须是函数');
  const successTtl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : MODEL_CATALOG_TTL_MS;
  const failureTtl = Number.isFinite(failureTtlMs) && failureTtlMs >= 0 ? failureTtlMs : MODEL_CATALOG_FAILURE_TTL_MS;
  let cached = null;
  let inflight = null;
  let generation = 0;

  function readCache() {
    if (!cached) return null;
    if (now() >= cached.expiresAt) {
      cached = null;
      return null;
    }
    return cached;
  }

  function get({ refresh = false } = {}) {
    if (!refresh) {
      const hit = readCache();
      if (hit) {
        if (hit.ok) return Promise.resolve(hit.value);
        return Promise.reject(hit.error);
      }
      if (inflight) return inflight;
    }
    const requestGeneration = ++generation;
    const activePromise = (async () => {
      try {
        const value = await loadCatalog();
        if (generation === requestGeneration) {
          cached = {
            ok: true,
            value,
            expiresAt: now() + (isModelCatalogFailure(value) ? failureTtl : successTtl),
          };
        }
        return value;
      } catch (error) {
        if (generation === requestGeneration) {
          cached = { ok: false, error, expiresAt: now() + failureTtl };
        }
        throw error;
      } finally {
        if (inflight === activePromise) inflight = null;
      }
    })();
    inflight = activePromise;
    return activePromise;
  }

  function invalidate() {
    generation += 1;
    cached = null;
    inflight = null;
  }

  function peek() {
    const hit = readCache();
    if (!hit) return null;
    return hit.ok ? hit.value : null;
  }

  return { get, invalidate, peek };
}

/** 给一段异步查询加超时；结算后清理计时器，未完成的 Promise 不会导致调用方悬挂。 */
function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function normalizeProviderName(value, fallback) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

/**
 * 按用途选择模型路由：purpose='judge' 使用完成判定模型，其余使用需求澄清模型。
 * 所选用途留空或不成对时回退 DSH 默认模型，互不影响另一用途。
 */
export function selectedModelRoute(settings, fallback, purpose = 'clarify') {
  const judge = purpose === 'judge';
  const providerKey = judge ? 'judgeModelProvider' : 'modelProvider';
  const modelKey = judge ? 'judgeModelName' : 'modelName';
  const provider = typeof settings?.[providerKey] === 'string' ? settings[providerKey].trim() : '';
  const model = typeof settings?.[modelKey] === 'string' ? settings[modelKey].trim() : '';
  if (provider && model) return { provider, model };
  if (fallback && typeof fallback.provider === 'string' && fallback.provider && typeof fallback.model === 'string' && fallback.model) {
    return { provider: fallback.provider, model: fallback.model };
  }
  return null;
}

/** 清洗适配器返回的模型条目：保留顺序、过滤非法项并按 id 去重。 */
function normalizeModels(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const models = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || item.id.length === 0) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const model = { id: item.id, name: normalizeProviderName(item.name, item.id) };
    if (typeof item.description === 'string' && item.description.trim().length > 0) {
      model.description = item.description.trim().slice(0, MAX_MODEL_DESCRIPTION_CHARS);
    }
    models.push(model);
  }
  return models;
}

/**
 * 读取当前 DSH 可用模型目录。
 * 返回 providers（保留注册顺序，每项含 id/name/models，失败项带 error）、errors 与 defaultRoute。
 */
export async function listModelCatalog(llm, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  if (!llm || typeof llm.listProviders !== 'function') {
    return { providers: [], errors: [{ provider: 'llm', message: 'LLM 服务不可用' }], defaultRoute: null };
  }
  let rawProviders;
  try {
    rawProviders = await withTimeout(Promise.resolve(llm.listProviders()), limit, '读取模型提供方超时');
  } catch (error) {
    return {
      providers: [],
      errors: [{ provider: 'llm', message: errorMessage(error).slice(0, 240) }],
      defaultRoute: null,
    };
  }
  const list = Array.isArray(rawProviders) ? rawProviders : [];
  const seen = new Set();
  const unique = [];
  for (const item of list) {
    if (!item || typeof item.id !== 'string' || item.id.length === 0 || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  const providers = await Promise.all(unique.map(async provider => {
    const id = provider.id;
    const name = normalizeProviderName(provider.name, id);
    if (typeof llm.listModels !== 'function') {
      return { id, name, models: [], error: 'LLM 服务缺少 listModels' };
    }
    try {
      const raw = await withTimeout(Promise.resolve(llm.listModels(id)), limit, `读取模型目录超时（${limit} ms）`);
      return { id, name, models: normalizeModels(raw) };
    } catch (error) {
      return { id, name, models: [], error: errorMessage(error).slice(0, 240) };
    }
  }));
  const errors = providers
    .filter(provider => typeof provider.error === 'string' && provider.error.length > 0)
    .map(provider => ({ provider: provider.id, message: provider.error }));
  return { providers, errors, defaultRoute: null };
}

/**
 * 校验一组模型选择：空对表示跟随默认；否则提供方必须已注册且模型在当前目录中。
 * 目录查询失败时拒绝保存，避免把当前无法验证的路由写入配置。
 */
export async function checkModelSelection(llm, provider, model, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const p = typeof provider === 'string' ? provider.trim() : '';
  const m = typeof model === 'string' ? model.trim() : '';
  if (!p && !m) return { ok: true };
  if (!p || !m) return { ok: false, error: '模型提供方与模型 ID 必须同时填写或同时留空' };
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { ok: false, error: '当前 DSH 环境缺少模型目录服务，无法验证所选模型' };
  }
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  let providers;
  try {
    providers = await withTimeout(Promise.resolve(llm.listProviders()), limit, '读取模型提供方超时');
  } catch (error) {
    return { ok: false, error: `无法读取模型提供方：${errorMessage(error)}` };
  }
  if (!Array.isArray(providers) || !providers.some(item => item && item.id === p)) {
    return { ok: false, error: `模型提供方不可用：${p}` };
  }
  let models;
  try {
    models = await withTimeout(Promise.resolve(llm.listModels(p)), limit, `读取 ${p} 的模型目录超时`);
  } catch (error) {
    return { ok: false, error: `无法验证模型选择：${errorMessage(error)}` };
  }
  if (Array.isArray(models) && models.some(item => item && item.id === m)) return { ok: true };
  return { ok: false, error: `模型不在提供方 ${p} 的可用目录中：${m}` };
}
