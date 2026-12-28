/**
 * 提示词正文 token 计数与元数据构造。
 *
 * 设计约束：
 * - 只统计最终发送给模型的提示词正文；元数据只作为独立 JSON 行返回/展示，绝不拼进正文。
 * - 按实际模型路由选择对应分词器，不写死单一模型；元数据不包含模型名或分词器名称。
 * - 分词器不可用、加载或计数失败时降级：不抛错，缺失对应数字字段并附固定中文原因。
 * - prompt_with_metadata_token_count 严格按一次性口径计算：先构造不含该字段的元数据行，
 *   对“正文 + 该行”计数一次后写入结果，绝不迭代重算。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_TOKENIZER_DIR = join(PLUGIN_ROOT, 'tokenizers');

const ERROR_UNAVAILABLE = '当前模型没有可用的分词器';
const ERROR_LOAD_FAILED = '分词器加载失败';
const ERROR_COUNT_FAILED = '分词计数失败';
const ERROR_NO_MODEL_CALL = '本次生成流程未调用模型';
const ERROR_NO_USAGE = '模型未返回 usage';
const ERROR_PARTIAL_USAGE = '部分模型调用未返回 usage';

/** 有公开 HF tokenizer.json 的模型族映射：按需下载缓存，失败时降级估算。 */
export const HF_FAMILY_REPOS = Object.freeze([
  { family: 'llama', regex: /llama/i, repo: 'NousResearch/Meta-Llama-3.1-8B-Instruct' },
  { family: 'mistral', regex: /mistral/i, repo: 'mistralai/Mistral-Small-3.1-24B-Instruct-2503' },
  { family: 'glm', regex: /glm/i, repo: 'THUDM/GLM-4-9B-0414' },
]);

/** 各模型家族对应的 tokenizer 目录与远程回退源；内置文件缺失时才按需下载并缓存。 */
const TOKENIZER_SOURCES = {
  deepseek: {
    dir: 'deepseek-v3',
    repo: 'deepseek-ai/DeepSeek-V3',
    cacheDir: 'deepseek-v3',
  },
  'deepseek-v41': {
    dir: 'deepseek-v4.1',
    repo: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    cacheDir: 'deepseek-v4.1',
  },
  qwen: {
    dir: 'qwen2.5',
    repo: 'Qwen/Qwen2.5-7B-Instruct',
    cacheDir: 'qwen2.5',
  },
};
for (const entry of HF_FAMILY_REPOS) {
  TOKENIZER_SOURCES[entry.family] = {
    dir: entry.family,
    repo: entry.repo,
    cacheDir: entry.family,
  };
}

const tokenizerCache = new Map();
const gptTokenizerCache = new Map();
const REMOTE_TOKENIZER_FAILURE_TTL_MS = 10 * 60 * 1000;
/** family -> expireAt（毫秒时间戳）：只记录远端/加载失败，不缓存估算计数结果。 */
const tokenizerFailureUntil = new Map();

function isTokenizerFailureCached(family) {
  const expireAt = tokenizerFailureUntil.get(family);
  if (expireAt === undefined) return false;
  if (Date.now() < expireAt) return true;
  tokenizerFailureUntil.delete(family);
  return false;
}

function markTokenizerFailure(family) {
  tokenizerFailureUntil.set(family, Date.now() + REMOTE_TOKENIZER_FAILURE_TTL_MS);
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 把一次模型调用的 usage 归一成需求约定的三个数字。
 * DSH 的 TokenUsage 中 inputTokens 是未缓存输入，缓存读写单独给出；这里合成总 prompt 数。
 * 也兼容直接给出 prompt_tokens / completion_tokens / total_tokens 的 usage。
 */
export function normalizeModelUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const input = nonNegativeInteger(usage.inputTokens);
  const output = nonNegativeInteger(usage.outputTokens);
  if (input !== undefined && output !== undefined) {
    const cacheRead = nonNegativeInteger(usage.cacheReadTokens) ?? 0;
    const cacheWrite = nonNegativeInteger(usage.cacheWriteTokens) ?? 0;
    const promptTokens = input + cacheRead + cacheWrite;
    const totalTokens = nonNegativeInteger(usage.totalTokens) ?? (promptTokens + output);
    return { prompt_tokens: promptTokens, completion_tokens: output, total_tokens: totalTokens };
  }
  const promptTokens = nonNegativeInteger(usage.prompt_tokens);
  const completionTokens = nonNegativeInteger(usage.completion_tokens);
  const totalTokens = nonNegativeInteger(usage.total_tokens);
  if (promptTokens !== undefined && completionTokens !== undefined) {
    return {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens ?? (promptTokens + completionTokens),
    };
  }
  return null;
}

/**
 * 一次生成流程内的 usage 累加器。
 * record(usage) 每调用一次记一次模型调用；usage 缺失时传 null，仍计入调用次数。
 */
export function createUsageTracker() {
  let calls = 0;
  let recorded = 0;
  const totals = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  return {
    record(usage) {
      calls += 1;
      const normalized = normalizeModelUsage(usage);
      if (!normalized) return;
      recorded += 1;
      totals.prompt_tokens += normalized.prompt_tokens;
      totals.completion_tokens += normalized.completion_tokens;
      totals.total_tokens += normalized.total_tokens;
    },
    snapshot() {
      if (calls === 0) return { usage: null, reason: ERROR_NO_MODEL_CALL };
      if (recorded === 0) return { usage: null, reason: ERROR_NO_USAGE };
      return {
        usage: { ...totals },
        reason: recorded < calls ? ERROR_PARTIAL_USAGE : '',
      };
    },
  };
}

/**
 * 解析模型路由对应的 token 计数后端：
 * - exact：OpenAI（gpt-tokenizer 按 encoding）、DeepSeek V4.1/V3、Qwen2.5，以及有 HF 公开 tokenizer 的族；
 * - approx：Claude / Gemini / 未知族（o200k_base 基础计数 × factor，仍带 approx 标记，不抛错）。
 */
export function resolveTokenBackend({ provider, model } = {}) {
  const route = `${provider ?? ''} ${model ?? ''}`.toLowerCase();
  const exact = (family, extra = {}) => ({ family, mode: 'exact', approx: false, ...extra });
  const approx = (family, encoding = 'o200k_base', factor = 1.0) => ({
    family,
    mode: 'approx',
    encoding,
    factor,
    approx: true,
  });
  if (/deepseek/.test(route)) {
    return exact(/v4\.1|v41|1214/.test(route) ? 'deepseek-v41' : 'deepseek');
  }
  if (/qwen|qwq|tongyi|dashscope/.test(route)) return exact('qwen');
  if (/gpt|openai|chatgpt|codex|\bo[134]\b/.test(route)) {
    const cl100k = /gpt-3\.5|gpt-4(?!o|[.\-]?1)|gpt-4-turbo|davinci|text-embedding-3-small|text-embedding-ada/.test(route);
    return exact('openai', { encoding: cl100k ? 'cl100k_base' : 'o200k_base' });
  }
  if (/claude|anthropic/.test(route)) return approx('claude', 'o200k_base', 1.15);
  if (/gemini|google|palm/.test(route)) return approx('gemini', 'o200k_base', 1.0);
  for (const entry of HF_FAMILY_REPOS) {
    if (entry.regex.test(route)) return exact(entry.family);
  }
  return approx('unknown', 'o200k_base', 1.0);
}

/** 兼容旧调用：返回精确分词器家族；近似/无法识别返回空字符串。 */
export function resolveTokenizerFamily({ provider, model } = {}) {
  const backend = resolveTokenBackend({ provider, model });
  return backend.mode === 'exact' ? backend.family : '';
}

function cacheRoot() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh');
  return join(home, 'makeit', 'tokenizers');
}

function candidateDirectories(family) {
  const source = TOKENIZER_SOURCES[family];
  const dirs = [];
  const override = typeof process.env.DSH_MAKEIT_TOKENIZERS_DIR === 'string'
    ? process.env.DSH_MAKEIT_TOKENIZERS_DIR.trim()
    : '';
  if (override) dirs.push(join(override, source.dir));
  dirs.push(join(BUILTIN_TOKENIZER_DIR, source.dir));
  dirs.push(join(cacheRoot(), source.cacheDir));
  return dirs;
}

function tokenizerFilesPresent(dir) {
  return existsSync(join(dir, 'tokenizer.json'));
}

async function downloadFile(url, target) {
  const response = await fetch(url, { signal: AbortSignal.timeout(90000) });
  if (!response.ok) throw new Error(`download failed: ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, buffer);
  await rename(tmp, target);
}

/** 内置文件缺失时按需下载 tokenizer.json / tokenizer_config.json 到用户缓存目录。 */
async function ensureRemoteTokenizer(family) {
  if (isTokenizerFailureCached(family)) {
    throw codedError('TOKENIZER_UNAVAILABLE', 'remote tokenizer temporarily unavailable');
  }
  const source = TOKENIZER_SOURCES[family];
  const dir = join(cacheRoot(), source.cacheDir);
  if (!tokenizerFilesPresent(dir)) {
    const configured = typeof process.env.DSH_MAKEIT_HF_ENDPOINT === 'string'
      ? process.env.DSH_MAKEIT_HF_ENDPOINT.trim().replace(/\/+$/, '')
      : '';
    const endpoints = [...new Set([configured, 'https://hf-mirror.com', 'https://huggingface.co'].filter(Boolean))];
    let lastError;
    for (const endpoint of endpoints) {
      try {
        await mkdir(dir, { recursive: true });
        for (const file of ['tokenizer.json', 'tokenizer_config.json']) {
          const target = join(dir, file);
          if (existsSync(target)) continue;
          await downloadFile(`${endpoint}/${source.repo}/resolve/main/${file}`, target);
        }
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) {
      markTokenizerFailure(family);
      throw lastError;
    }
  }
  tokenizerFailureUntil.delete(family);
  return dir;
}

async function locateTokenizerDirectory(family) {
  for (const dir of candidateDirectories(family)) {
    if (tokenizerFilesPresent(dir)) return dir;
  }
  return ensureRemoteTokenizer(family);
}

async function loadTokenizer(family) {
  const dir = await locateTokenizerDirectory(family);
  const jsonPath = join(dir, 'tokenizer.json');
  const cached = tokenizerCache.get(jsonPath);
  if (cached) return cached;
  const loading = (async () => {
    const jsonText = await readFile(jsonPath, 'utf8');
    const configPath = join(dir, 'tokenizer_config.json');
    const configText = existsSync(configPath) ? await readFile(configPath, 'utf8') : '{}';
    const { Tokenizer } = await import('@huggingface/tokenizers');
    return new Tokenizer(JSON.parse(jsonText), JSON.parse(configText));
  })();
  tokenizerCache.set(jsonPath, loading);
  // 加载失败时清掉缓存，后续流程仍可重试；失败本身由调用方降级处理。
  loading.catch(() => tokenizerCache.delete(jsonPath));
  return loading;
}

function errorReason(error) {
  const code = error && typeof error === 'object' ? error.code : '';
  if (code === 'TOKENIZER_UNAVAILABLE') return ERROR_UNAVAILABLE;
  if (code === 'TOKENIZER_LOAD_FAILED') return ERROR_LOAD_FAILED;
  if (code === 'TOKEN_COUNT_FAILED') return ERROR_COUNT_FAILED;
  return ERROR_COUNT_FAILED;
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function countWithGptTokenizer(text, encoding = 'o200k_base') {
  const key = encoding === 'cl100k_base' ? 'cl100k_base' : 'o200k_base';
  let countTokens = gptTokenizerCache.get(key);
  if (!countTokens) {
    const mod = key === 'cl100k_base'
      ? await import('gpt-tokenizer/encoding/cl100k_base')
      : await import('gpt-tokenizer/encoding/o200k_base');
    countTokens = mod.countTokens || mod.default?.countTokens;
    if (typeof countTokens !== 'function') throw new Error('gpt-tokenizer unavailable');
    gptTokenizerCache.set(key, countTokens);
  }
  const count = countTokens(text);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('invalid token count');
  return count;
}

async function countWithHfTokenizer(text, family) {
  const tokenizer = await loadTokenizer(family);
  // 不加特殊 token，也不传 truncation：只计正文本身，超长文本完整计数。
  const encoded = tokenizer.encode(text, { add_special_tokens: false });
  const count = encoded && Array.isArray(encoded.ids) ? encoded.ids.length : NaN;
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('invalid token count');
  return count;
}

function estimateCharTokens(text) {
  let cjk = 0;
  let ascii = 0;
  for (const ch of text) {
    if (/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/u.test(ch)) cjk += 1;
    else ascii += 1;
  }
  return Math.max(1, Math.ceil(cjk * 0.6 + ascii * 0.3));
}

async function countApproxTokens(text, { encoding = 'o200k_base', factor = 1.0 } = {}) {
  const scale = Number.isFinite(Number(factor)) ? Number(factor) : 1.0;
  try {
    const base = await countWithGptTokenizer(text, encoding);
    return { count: Math.max(1, Math.round(base * scale)), approx: true };
  } catch {
    const base = estimateCharTokens(text);
    return { count: Math.max(1, Math.round(base * scale)), approx: true };
  }
}

/**
 * 统计最终提示词正文的 token 数并标明是否为估算：
 * 按实际模型路由选择精确分词器或近似估算；任何后端失败都降级估算，不因未知模型抛错。
 */
export async function countPromptTokensDetailed(text, { provider, model } = {}) {
  if (typeof text !== 'string') throw codedError('TOKEN_COUNT_FAILED', 'prompt must be a string');
  if (text.length === 0) return { count: 0, approx: false };
  let backend;
  try {
    backend = resolveTokenBackend({ provider, model });
  } catch {
    backend = { family: 'unknown', mode: 'approx', encoding: 'o200k_base', factor: 1.0, approx: true };
  }
  if (backend.mode === 'approx') {
    return countApproxTokens(text, backend);
  }
  if (isTokenizerFailureCached(backend.family)) {
    return countApproxTokens(text, { encoding: backend.encoding || 'o200k_base', factor: 1.0 });
  }
  try {
    const count = backend.family === 'openai'
      ? await countWithGptTokenizer(text, backend.encoding)
      : await countWithHfTokenizer(text, backend.family);
    tokenizerFailureUntil.delete(backend.family);
    return { count, approx: false };
  } catch {
    markTokenizerFailure(backend.family);
    return countApproxTokens(text, { encoding: backend.encoding || 'o200k_base', factor: 1.0 });
  }
}

/**
 * 兼容旧 API：返回数字；内部走 countPromptTokensDetailed，未知模型按估算返回数字而不抛错。
 */
export async function countPromptTokens(text, route = {}) {
  const detailed = await countPromptTokensDetailed(text, route);
  return detailed.count;
}

/** 正文与元数据 JSON 行的固定拼接：正文非空时换行后接元数据行；空正文只保留元数据行。 */
export function joinPromptWithMetadataLine(prompt, metadataLine) {
  const body = typeof prompt === 'string' ? prompt : '';
  const line = typeof metadataLine === 'string' ? metadataLine : '';
  return body.length > 0 ? `${body}\n${line}` : line;
}

/**
 * 生成一次提示词计数的完整元数据（不抛错）。
 * 返回 { metadata, line }；line 是可直接展示/解析的一行 JSON，绝不写入提示词正文。
 */
export async function buildPromptTokenMetadata({ prompt = '', provider, model, usageTracker } = {}) {
  const metadata = {};
  let countError = '';
  try {
    const detailed = await countPromptTokensDetailed(prompt, { provider, model });
    if (Number.isSafeInteger(detailed.count) && detailed.count >= 0) {
      metadata.prompt_token_count = detailed.count;
      if (detailed.approx === true) metadata.prompt_token_approx = true;
    } else {
      countError = ERROR_COUNT_FAILED;
    }
  } catch (error) {
    countError = errorReason(error);
  }
  if (countError) metadata.prompt_token_error = countError;

  let usageSnapshot;
  try {
    usageSnapshot = usageTracker && typeof usageTracker.snapshot === 'function'
      ? usageTracker.snapshot()
      : { usage: null, reason: ERROR_NO_MODEL_CALL };
  } catch {
    usageSnapshot = { usage: null, reason: ERROR_NO_USAGE };
  }
  const normalizedUsage = normalizeModelUsage(usageSnapshot?.usage);
  if (normalizedUsage) {
    metadata.model_usage = normalizedUsage;
    if (usageSnapshot?.reason) metadata.model_usage_error = String(usageSnapshot.reason);
  } else {
    metadata.model_usage_error = String(usageSnapshot?.reason || ERROR_NO_USAGE);
  }

  if (typeof metadata.prompt_token_count === 'number') {
    // 自指一次性口径：这里的元数据行不含 prompt_with_metadata_token_count 字段。
    const baseLine = JSON.stringify(metadata);
    try {
      const combined = await countPromptTokensDetailed(joinPromptWithMetadataLine(prompt, baseLine), { provider, model });
      if (Number.isSafeInteger(combined.count) && combined.count >= 0) {
        metadata.prompt_with_metadata_token_count = combined.count;
      } else {
        metadata.prompt_with_metadata_token_error = ERROR_COUNT_FAILED;
      }
    } catch (error) {
      metadata.prompt_with_metadata_token_error = errorReason(error);
    }
  } else {
    metadata.prompt_with_metadata_token_error = countError || ERROR_COUNT_FAILED;
  }

  // 最终行在写入整体数字段后重新序列化；该数字段本身不再参与计数。
  return { metadata, line: JSON.stringify(metadata) };
}

/** 只保留允许写入卡片/返回给前端的元数据字段，避免任意对象被持久化。 */
export function normalizePromptTokenMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  // 必须保持原始字段顺序：prompt_with_metadata_token_count 是按当时元数据行的 JSON 字节计算的，
  // 重排键会让“正文 + 元数据行”的 token 数漂移，破坏一次性自指口径。
  for (const key of Object.keys(value)) {
    if (key === 'prompt_token_count' || key === 'prompt_with_metadata_token_count') {
      const n = nonNegativeInteger(value[key]);
      if (n !== undefined) out[key] = n;
    } else if (key === 'prompt_token_approx') {
      if (typeof value[key] === 'boolean') out[key] = value[key];
    } else if (key === 'prompt_token_error' || key === 'prompt_with_metadata_token_error' || key === 'model_usage_error') {
      if (typeof value[key] === 'string' && value[key].trim()) out[key] = value[key].trim().slice(0, 200);
    } else if (key === 'model_usage') {
      const usage = normalizeModelUsage(value[key]);
      if (usage) out.model_usage = usage;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export {
  ERROR_UNAVAILABLE,
  ERROR_LOAD_FAILED,
  ERROR_COUNT_FAILED,
  ERROR_NO_MODEL_CALL,
  ERROR_NO_USAGE,
  ERROR_PARTIAL_USAGE,
};
