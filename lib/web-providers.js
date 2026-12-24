/**
 * DSH 宿主 web 搜索提供方兼容层：
 * - 列出 ctx.web 上已注册的搜索提供方（含其他搜索插件注册的引擎）；
 * - 按配置的 provider id 调用对应提供方，留空时跟随 DSH 全局 web 搜索设置。
 */
import { errorMessage } from './json-util.js';

function getOptionalService(ctx, serviceName) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined;
  } catch {
    return undefined;
  }
}

/** 读取 DSH 宿主当前已注册的 web 搜索提供方。 */
export function listWebSearchProviders(ctx) {
  const web = getOptionalService(ctx, 'web');
  if (!web) return { providers: [], error: '当前 DSH 环境缺少 web 搜索服务' };
  if (typeof web.listProviders !== 'function') {
    return { providers: [], error: '当前 DSH 环境的 web 服务不支持列出搜索提供方' };
  }
  try {
    const list = web.listProviders();
    const search = Array.isArray(list?.search) ? list.search : [];
    const seen = new Set();
    const providers = [];
    for (const item of search) {
      if (!item || typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id)) continue;
      seen.add(item.id);
      const description = typeof item.description === 'string'
        ? item.description
        : (item.description && typeof item.description === 'object'
          ? (typeof item.description.zh === 'string' ? item.description.zh : (typeof item.description.en === 'string' ? item.description.en : ''))
          : '');
      providers.push({
        id: item.id,
        title: typeof item.title === 'string' ? item.title : '',
        description,
      });
    }
    return { providers, error: '' };
  } catch (error) {
    return { providers: [], error: errorMessage(error) };
  }
}

/**
 * 为联网功课构造 web 适配器：
 * - providerId 为空时直接使用宿主 ctx.web（跟随 DSH 全局搜索设置）；
 * - 指定提供方时优先使用 dsh-web 运行时的已注册提供方实例（兼容其他插件注册的引擎）；
 *   若当前宿主无法按 id 取得实例，则仅当它与宿主当前配置一致时回退到 ctx.web.search。
 */
export function createResearchWeb(ctx, providerId) {
  const web = getOptionalService(ctx, 'web');
  if (!web) return undefined;
  const id = typeof providerId === 'string' ? providerId.trim() : '';
  if (!id) return web;
  const map = web.searchProviders;
  const provider = map && typeof map.get === 'function' ? map.get(id) : null;
  let configuredId;
  try {
    configuredId = web.config?.searchProvider?.get?.();
  } catch {
    configuredId = undefined;
  }
  if (!provider && configuredId === id && typeof web.search === 'function') return web;
  return {
    async searchReady(llmProvider) {
      if (!provider) throw new Error(`所选联网搜索提供方未注册：${id}`);
      if (typeof provider.available === 'function' && provider.available() === false) {
        throw new Error(`所选联网搜索提供方当前不可用：${id}`);
      }
      return typeof provider.ready === 'function' ? await provider.ready(llmProvider) : true;
    },
    async search(request, signal) {
      if (!provider) throw new Error(`所选联网搜索提供方未注册：${id}`);
      if (typeof provider.available === 'function' && provider.available() === false) {
        throw new Error(`所选联网搜索提供方当前不可用：${id}`);
      }
      const result = await provider.search(request, signal);
      const max = request && Number.isInteger(request.maxResults) && request.maxResults >= 1 ? request.maxResults : undefined;
      if (!max || !result || !Array.isArray(result.sources) || result.sources.length <= max) return result;
      return { ...result, sources: result.sources.slice(0, max), truncated: true };
    },
  };
}
