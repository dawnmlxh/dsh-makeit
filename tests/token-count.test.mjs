import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HF_FAMILY_REPOS,
  buildPromptTokenMetadata,
  countPromptTokens,
  countPromptTokensDetailed,
  createUsageTracker,
  joinPromptWithMetadataLine,
  normalizeModelUsage,
  normalizePromptTokenMetadata,
  resolveTokenBackend,
  resolveTokenizerFamily,
} from '../lib/token-count.js';
import { countTokens as countO200k } from 'gpt-tokenizer/encoding/o200k_base';
import { countTokens as countCl100k } from 'gpt-tokenizer/encoding/cl100k_base';
import { TaskCardOperations, listCard, publicCard } from '../lib/operations.js';
import { TaskCardStore, buildInitialPrompt, buildInitialPromptText, buildRevisionPrompt } from '../lib/store.js';
import { createTaskCardsTool } from '../index.js';

const DS_ROUTE = { provider: 'workbuddy-global', model: 'deepseek-v4.1-flash-sg' };
const V3_ROUTE = { provider: 'deepseek', model: 'deepseek-chat' };
const QWEN_ROUTE = { provider: 'dashscope', model: 'qwen2.5-7b-instruct' };
const GPT4O_ROUTE = { provider: 'openai', model: 'gpt-4o' };
const GPT4_ROUTE = { provider: 'openai', model: 'gpt-4' };
const CLAUDE_ROUTE = { provider: 'anthropic', model: 'claude-3-7-sonnet' };
const GEMINI_ROUTE = { provider: 'google', model: 'gemini-2.5-pro' };
const UNKNOWN_ROUTE = { provider: 'totally', model: 'totally-unknown-model' };

async function makeOps(t, { resolvePromptRoute = () => DS_ROUTE, startSession, generateReworkBrief } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-token-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let tick = 0;
  let id = 0;
  const store = new TaskCardStore({
    file: join(dir, 'cards.json'),
    now: () => 1_700_000_000_000 + (++tick) * 1000,
    idFactory: () => `tc-token-${++id}`,
  });
  const calls = [];
  const starter = async args => {
    calls.push(args);
    if (startSession) return startSession(args);
    return { sessionId: `sess-token-${calls.length}` };
  };
  const ops = new TaskCardOperations({ store, startSession: starter, resolvePromptRoute, generateReworkBrief });
  return { store, ops, calls, dir };
}

/** 校验一次元数据整体数严格按“不含整体数字段的元数据行”一次性计算。 */
async function assertSelfCountOnce(metadata, prompt, route) {
  const { prompt_with_metadata_token_count: overall, ...base } = metadata;
  assert.equal(typeof overall, 'number');
  const expected = await countPromptTokens(joinPromptWithMetadataLine(prompt, JSON.stringify(base)), route);
  assert.equal(overall, expected);
}

test('resolveTokenBackend maps OpenAI, DeepSeek, Qwen, Claude, Gemini, HF families and unknown models', () => {
  assert.deepEqual(resolveTokenBackend(GPT4O_ROUTE), { family: 'openai', mode: 'exact', approx: false, encoding: 'o200k_base' });
  assert.deepEqual(resolveTokenBackend({ provider: 'openai', model: 'gpt-5' }), { family: 'openai', mode: 'exact', approx: false, encoding: 'o200k_base' });
  assert.deepEqual(resolveTokenBackend({ provider: 'openai', model: 'o3' }), { family: 'openai', mode: 'exact', approx: false, encoding: 'o200k_base' });
  assert.deepEqual(resolveTokenBackend(GPT4_ROUTE), { family: 'openai', mode: 'exact', approx: false, encoding: 'cl100k_base' });
  assert.deepEqual(resolveTokenBackend({ provider: 'openai', model: 'gpt-3.5-turbo' }), { family: 'openai', mode: 'exact', approx: false, encoding: 'cl100k_base' });
  assert.deepEqual(resolveTokenBackend(DS_ROUTE), { family: 'deepseek-v41', mode: 'exact', approx: false });
  assert.deepEqual(resolveTokenBackend({ provider: 'deepseek', model: 'deepseek-v3' }), { family: 'deepseek', mode: 'exact', approx: false });
  assert.deepEqual(resolveTokenBackend({ provider: 'deepseek', model: 'deepseek-r1' }), { family: 'deepseek', mode: 'exact', approx: false });
  assert.deepEqual(resolveTokenBackend(QWEN_ROUTE), { family: 'qwen', mode: 'exact', approx: false });
  assert.deepEqual(resolveTokenBackend({ provider: 'dashscope', model: 'qwen3-32b' }), { family: 'qwen', mode: 'exact', approx: false });
  assert.deepEqual(resolveTokenBackend(CLAUDE_ROUTE), { family: 'claude', mode: 'approx', approx: true, encoding: 'o200k_base', factor: 1.15 });
  assert.deepEqual(resolveTokenBackend(GEMINI_ROUTE), { family: 'gemini', mode: 'approx', approx: true, encoding: 'o200k_base', factor: 1.0 });
  assert.equal(HF_FAMILY_REPOS.find(entry => entry.family === 'llama')?.repo, 'NousResearch/Meta-Llama-3.1-8B-Instruct');
  assert.equal(HF_FAMILY_REPOS.some(entry => entry.family === 'kimi' || /kimi|moonshot/i.test(entry.regex.source)), false);
  assert.deepEqual(resolveTokenBackend({ provider: 'acme', model: 'llama-3.3-70b' }), { family: 'llama', mode: 'exact', approx: false });
  assert.deepEqual(resolveTokenBackend({ provider: 'acme', model: 'mistral-small' }), { family: 'mistral', mode: 'exact', approx: false });
  assert.deepEqual(resolveTokenBackend({ provider: 'acme', model: 'glm-4' }), { family: 'glm', mode: 'exact', approx: false });
  assert.deepEqual(resolveTokenBackend({ provider: 'moonshot', model: 'kimi-k2' }), { family: 'unknown', mode: 'approx', approx: true, encoding: 'o200k_base', factor: 1.0 });
  assert.deepEqual(resolveTokenBackend({ provider: 'moonshot', model: 'moonshot-v1-8k' }), { family: 'unknown', mode: 'approx', approx: true, encoding: 'o200k_base', factor: 1.0 });
  assert.deepEqual(resolveTokenBackend(UNKNOWN_ROUTE), { family: 'unknown', mode: 'approx', approx: true, encoding: 'o200k_base', factor: 1.0 });
  assert.equal(resolveTokenizerFamily(DS_ROUTE), 'deepseek-v41');
  assert.equal(resolveTokenizerFamily(V3_ROUTE), 'deepseek');
  assert.equal(resolveTokenizerFamily(QWEN_ROUTE), 'qwen');
  assert.equal(resolveTokenizerFamily(CLAUDE_ROUTE), '');
  assert.equal(resolveTokenizerFamily({ provider: 'moonshot', model: 'kimi-k2' }), '');
});

test('DeepSeek tokenizer counts empty, multilingual, emoji and very long prompts without truncation', async () => {
  // 下列固定值已用内置 DeepSeek-V4.1 tokenizer.json 实测对账。
  assert.deepEqual(await countPromptTokensDetailed('', DS_ROUTE), { count: 0, approx: false });
  assert.equal(await countPromptTokens('', DS_ROUTE), 0);
  assert.equal(await countPromptTokens('hello world', DS_ROUTE), 2);
  assert.equal(await countPromptTokens('你好，世界！', DS_ROUTE), 4);
  assert.equal(await countPromptTokens('🚀🎉👨‍👩‍👧‍👦', DS_ROUTE), 15);
  assert.equal(await countPromptTokens('中文 English 日本語 한국어 emoji 😀', DS_ROUTE), 10);
  assert.equal(await countPromptTokens('line1\nline2\n\nline3', DS_ROUTE), 8);
  assert.deepEqual(await countPromptTokensDetailed('中文 English 日本語 한국어 emoji 😀', DS_ROUTE), { count: 10, approx: false });

  const long = '这是一段很长的多语言提示词 prompt with English words 和 emoji 🚀。'.repeat(3000);
  assert.equal(long.length, 153000);
  assert.equal(await countPromptTokens(long, DS_ROUTE), 60000);

  const mixed = '中文 English 日本語 한국어 العربية emoji 🚀👨‍👩‍👧‍👦\n第二行';
  const metadata = await buildPromptTokenMetadata({ prompt: mixed, ...DS_ROUTE, usageTracker: createUsageTracker() });
  assert.equal(metadata.metadata.prompt_token_count, await countPromptTokens(mixed, DS_ROUTE));
  assert.equal(Object.hasOwn(metadata.metadata, 'prompt_token_approx'), false);
  await assertSelfCountOnce(metadata.metadata, mixed, DS_ROUTE);
  assert.equal(metadata.line, JSON.stringify(metadata.metadata));
  assert.doesNotMatch(metadata.line, /deepseek|qwen|claude|tiktoken|cl100k|tokenizer/i);
});

test('tokenizer is selected by the actual model route and approximate routes never throw', async () => {
  assert.equal(resolveTokenizerFamily(DS_ROUTE), 'deepseek-v41');
  assert.equal(resolveTokenizerFamily(QWEN_ROUTE), 'qwen');
  assert.equal(resolveTokenizerFamily({ provider: 'x', model: 'claude-3-7-sonnet' }), '');

  // 同一段 emoji 在各模型家族下计数不同，证明没有写死单一 tokenizer。
  assert.equal(await countPromptTokens('🚀🎉👨‍👩‍👧‍👦', DS_ROUTE), 15);
  assert.equal(await countPromptTokens('🚀🎉👨‍👩‍👧‍👦', QWEN_ROUTE), 12);
  assert.equal(await countPromptTokens('中文 English 日本語 한국어 emoji 😀', QWEN_ROUTE), 9);
  assert.equal(await countPromptTokens('🚀🎉👨‍👩‍👧‍👦', V3_ROUTE), 15);

  const claude = await buildPromptTokenMetadata({
    prompt: 'abc',
    ...CLAUDE_ROUTE,
    usageTracker: createUsageTracker(),
  });
  assert.equal(typeof claude.metadata.prompt_token_count, 'number');
  assert.equal(claude.metadata.prompt_token_approx, true);
  assert.equal(Object.hasOwn(claude.metadata, 'prompt_token_error'), false);
  assert.equal(typeof claude.metadata.prompt_with_metadata_token_count, 'number');
  assert.equal(JSON.parse(claude.line).prompt_token_approx, true);
  assert.deepEqual(normalizePromptTokenMetadata(claude.metadata), claude.metadata);
  assert.doesNotMatch(claude.line, /claude|sonnet|anthropic|tokenizer/i);
  await assertSelfCountOnce(claude.metadata, 'abc', CLAUDE_ROUTE);

  const unknown = await countPromptTokensDetailed('做一个页面', UNKNOWN_ROUTE);
  assert.equal(unknown.approx, true);
  assert.ok(unknown.count > 0);
  assert.equal(await countPromptTokens('做一个页面', UNKNOWN_ROUTE), unknown.count);
});

test('OpenAI exact counting uses gpt-tokenizer encodings and approximate families use o200k times factor', async () => {
  const text = '第一行\n第二行 English 😀 日本語 한국어';
  const o200k = countO200k(text);
  const cl100k = countCl100k(text);
  assert.deepEqual(await countPromptTokensDetailed(text, GPT4O_ROUTE), { count: o200k, approx: false });
  assert.deepEqual(await countPromptTokensDetailed(text, { provider: 'openai', model: 'gpt-5' }), { count: o200k, approx: false });
  assert.deepEqual(await countPromptTokensDetailed(text, GPT4_ROUTE), { count: cl100k, approx: false });
  assert.deepEqual(await countPromptTokensDetailed(text, { provider: 'openai', model: 'gpt-3.5-turbo' }), { count: cl100k, approx: false });

  const claude = await countPromptTokensDetailed(text, CLAUDE_ROUTE);
  assert.equal(claude.approx, true);
  assert.equal(claude.count, Math.round(o200k * 1.15));
  assert.ok(claude.count > 0);
  const gemini = await countPromptTokensDetailed(text, GEMINI_ROUTE);
  assert.equal(gemini.approx, true);
  assert.equal(gemini.count, o200k);
  const unknown = await countPromptTokensDetailed(text, UNKNOWN_ROUTE);
  assert.equal(unknown.approx, true);
  assert.equal(unknown.count, o200k);

  const qwen = await countPromptTokensDetailed('中文 English 日本語 한국어 emoji 😀', QWEN_ROUTE);
  assert.deepEqual(qwen, { count: 9, approx: false });

  assert.equal(await countPromptTokensDetailed('', CLAUDE_ROUTE).then(v => v.approx), false);
  await assert.rejects(() => countPromptTokensDetailed(123, CLAUDE_ROUTE));
});

test('prompt_with_metadata_token_count follows the one-pass self-reference rule and is stable across repeats', async () => {
  const prompt = '第一行\n第二行 English 😀 日本語 한국어';
  const tracker = createUsageTracker();
  tracker.record({ inputTokens: 11, outputTokens: 4, cacheReadTokens: 2, totalTokens: 17 });
  const first = await buildPromptTokenMetadata({ prompt, ...DS_ROUTE, usageTracker: tracker });
  assert.equal(first.metadata.prompt_token_count, await countPromptTokens(prompt, DS_ROUTE));
  await assertSelfCountOnce(first.metadata, prompt, DS_ROUTE);
  assert.deepEqual(normalizePromptTokenMetadata(first.metadata), first.metadata);

  const second = await buildPromptTokenMetadata({ prompt, ...DS_ROUTE, usageTracker: tracker });
  const third = await buildPromptTokenMetadata({ prompt, ...DS_ROUTE, usageTracker: tracker });
  assert.equal(second.line, first.line);
  assert.equal(third.line, first.line);

  // 不同流程即使 model_usage 不同，正文与自指整体数字段的计算口径也不漂移。
  const noUsage = await buildPromptTokenMetadata({ prompt, ...DS_ROUTE, usageTracker: createUsageTracker() });
  assert.equal(noUsage.metadata.prompt_token_count, first.metadata.prompt_token_count);
  assert.notEqual(noUsage.metadata.prompt_with_metadata_token_count, first.metadata.prompt_with_metadata_token_count);
  await assertSelfCountOnce(noUsage.metadata, prompt, DS_ROUTE);
});

test('usage normalizes cache fields and accumulates every model call in one flow', async () => {
  assert.deepEqual(
    normalizeModelUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, totalTokens: 20 }),
    { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
  );
  assert.deepEqual(
    normalizeModelUsage({ inputTokens: 10, outputTokens: 5 }),
    { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  );
  assert.deepEqual(
    normalizeModelUsage({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 }),
    { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
  );
  assert.equal(normalizeModelUsage(null), null);

  const empty = createUsageTracker().snapshot();
  assert.equal(empty.usage, null);
  assert.equal(empty.reason, '本次生成流程未调用模型');

  const noUsage = createUsageTracker();
  noUsage.record(null);
  assert.equal(noUsage.snapshot().usage, null);
  assert.equal(noUsage.snapshot().reason, '模型未返回 usage');

  const tracker = createUsageTracker();
  tracker.record({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, totalTokens: 20 });
  tracker.record({ inputTokens: 20, outputTokens: 7 });
  tracker.record(null);
  assert.deepEqual(tracker.snapshot(), {
    usage: { prompt_tokens: 35, completion_tokens: 12, total_tokens: 47 },
    reason: '部分模型调用未返回 usage',
  });

  const metadata = await buildPromptTokenMetadata({ prompt: 'abc', ...DS_ROUTE, usageTracker: tracker });
  assert.deepEqual(metadata.metadata.model_usage, { prompt_tokens: 35, completion_tokens: 12, total_tokens: 47 });
  assert.equal(metadata.metadata.model_usage_error, '部分模型调用未返回 usage');
  await assertSelfCountOnce(metadata.metadata, 'abc', DS_ROUTE);

  const missing = await buildPromptTokenMetadata({ prompt: 'abc', ...DS_ROUTE, usageTracker: createUsageTracker() });
  assert.equal(Object.hasOwn(missing.metadata, 'model_usage'), false);
  assert.equal(missing.metadata.model_usage_error, '本次生成流程未调用模型');
});

test('empty prompt yields zero tokens and complete metadata; empty input is not a failure', async () => {
  const result = await buildPromptTokenMetadata({ prompt: '', ...DS_ROUTE, usageTracker: createUsageTracker() });
  assert.equal(result.metadata.prompt_token_count, 0);
  assert.equal(Object.hasOwn(result.metadata, 'prompt_token_error'), false);
  assert.equal(typeof result.metadata.prompt_with_metadata_token_count, 'number');
  await assertSelfCountOnce(result.metadata, '', DS_ROUTE);
  assert.doesNotThrow(() => JSON.parse(result.line));
});

test('start returns and persists metadata separately from the exact prompt sent to the session', async t => {
  const { store, ops, calls } = await makeOps(t);
  const created = await ops.create({ title: '计数测试', requirement: '中文需求 with English and emoji 😀' });
  assert.equal(created.card.lastPromptTokenMetadata, undefined);

  const result = await ops.start(created.card.id);
  assert.equal(result.sessionId, 'sess-token-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, result.prompt);
  assert.equal(result.prompt, buildInitialPrompt(result.card));
  assert.equal(result.card.lastPrompt, result.prompt);
  assert.equal(result.prompt.includes('prompt_token_count'), false);
  assert.equal(result.prompt.includes('prompt_with_metadata_token_count'), false);
  assert.equal(result.prompt.includes('model_usage'), false);

  const metadata = result.promptTokenMetadata;
  assert.equal(metadata.prompt_token_count, await countPromptTokens(result.prompt, DS_ROUTE));
  await assertSelfCountOnce(metadata, result.prompt, DS_ROUTE);
  assert.equal(Object.hasOwn(metadata, 'model_usage'), false);
  assert.equal(metadata.model_usage_error, '本次生成流程未调用模型');
  assert.deepEqual(result.card.lastPromptTokenMetadata, metadata);
  assert.deepEqual(publicCard(result.card).lastPromptTokenMetadata, metadata);
  assert.deepEqual(listCard(result.card).lastPromptTokenMetadata, metadata);

  // 重复生成同一张卡片不漂移，且不会把元数据行重复拼进正文。
  const again = await ops.start(created.card.id);
  assert.equal(again.prompt, result.prompt);
  assert.deepEqual(again.promptTokenMetadata, metadata);
  assert.equal(again.card.lastPrompt, result.prompt);
  assert.equal((await store.get(created.card.id)).lastPrompt.includes('prompt_token_count'), false);
});

test('a failed session launch still keeps the generated prompt and its metadata', async t => {
  const { ops } = await makeOps(t, {
    startSession: async () => { throw new Error('launch boom'); },
  });
  const created = await ops.create({ title: '失败保留', requirement: '需求正文' });
  const result = await ops.start(created.card.id);
  assert.equal(result.sessionId, null);
  assert.match(result.startError, /launch boom/);
  assert.equal(result.prompt, buildInitialPrompt(result.card));
  assert.equal(result.promptTokenMetadata.prompt_token_count, await countPromptTokens(result.prompt, DS_ROUTE));
  assert.deepEqual(result.card.lastPromptTokenMetadata, result.promptTokenMetadata);
  assert.equal(result.card.lastPrompt, result.prompt);
  assert.equal(result.prompt.includes('prompt_token_count'), false);
});

test('revise accumulates usage from multiple model calls in the same flow and keeps metadata out of the sent prompt', async t => {
  const { ops, calls } = await makeOps(t, {
    generateReworkBrief: async ({ onUsage }) => {
      onUsage({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, totalTokens: 130 });
      onUsage({ inputTokens: 50, outputTokens: 5 });
      onUsage(null);
      return null;
    },
  });
  const created = await ops.create({ title: '返工计数', requirement: '返工时也要计数' });
  const first = await ops.start(created.card.id);
  await ops.complete({ id: created.card.id, summary: '已自验', sessionId: first.sessionId });

  const result = await ops.revise({ id: created.card.id, feedback: '还要补上导出按钮' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].prompt, result.prompt);
  assert.equal(result.prompt, buildRevisionPrompt(result.card, '还要补上导出按钮'));
  assert.equal(result.prompt.includes('prompt_token_count'), false);
  assert.equal(result.prompt.includes('model_usage'), false);
  assert.deepEqual(result.promptTokenMetadata.model_usage, {
    prompt_tokens: 170,
    completion_tokens: 15,
    total_tokens: 185,
  });
  assert.equal(result.promptTokenMetadata.model_usage_error, '部分模型调用未返回 usage');
  assert.equal(result.promptTokenMetadata.prompt_token_count, await countPromptTokens(result.prompt, DS_ROUTE));
  await assertSelfCountOnce(result.promptTokenMetadata, result.prompt, DS_ROUTE);
  assert.deepEqual(result.card.lastPromptTokenMetadata, result.promptTokenMetadata);
});

test('revise without any model call reports a missing usage reason rather than inventing numbers', async t => {
  const { ops } = await makeOps(t);
  const created = await ops.create({ title: '无调用返工', requirement: '直接返工' });
  const result = await ops.revise({ id: created.card.id, feedback: '改一下文案' });
  assert.equal(Object.hasOwn(result.promptTokenMetadata, 'model_usage'), false);
  assert.equal(result.promptTokenMetadata.model_usage_error, '本次生成流程未调用模型');
  assert.equal(result.promptTokenMetadata.prompt_token_count, await countPromptTokens(result.prompt, DS_ROUTE));
});

test('the model selected for the session decides the tokenizer used for counting', async t => {
  const requirement = '多语言与 emoji：🚀🎉👨‍👩‍👧‍👦 中文 English 日本語 한국어';
  const { ops, calls } = await makeOps(t);
  const created = await ops.create({
    title: 'Qwen 路由',
    requirement,
    sessionModelProvider: QWEN_ROUTE.provider,
    sessionModelName: QWEN_ROUTE.model,
  });
  const result = await ops.start(created.card.id);
  assert.equal(calls[0].modelProvider, QWEN_ROUTE.provider);
  assert.equal(calls[0].modelName, QWEN_ROUTE.model);
  const qwenCount = await countPromptTokens(result.prompt, QWEN_ROUTE);
  const deepseekCount = await countPromptTokens(result.prompt, DS_ROUTE);
  assert.notEqual(qwenCount, deepseekCount);
  assert.equal(result.promptTokenMetadata.prompt_token_count, qwenCount);
  assert.equal(result.promptTokenMetadata.prompt_with_metadata_token_count, await countPromptTokens(
    joinPromptWithMetadataLine(result.prompt, JSON.stringify({
      prompt_token_count: result.promptTokenMetadata.prompt_token_count,
      model_usage_error: result.promptTokenMetadata.model_usage_error,
    })),
    QWEN_ROUTE,
  ));
});

test('unknown or approximate models count with approx metadata without interrupting start', async t => {
  const { ops, calls } = await makeOps(t, {
    resolvePromptRoute: () => ({ provider: 'unknown-provider', model: 'claude-3-7-sonnet' }),
  });
  const created = await ops.create({ title: '降级估算', requirement: '估算也要正常生成' });
  const result = await ops.start(created.card.id);
  assert.equal(result.sessionId, 'sess-token-1');
  assert.equal(calls[0].prompt, result.prompt);
  assert.equal(result.prompt, buildInitialPrompt(result.card));
  assert.equal(typeof result.promptTokenMetadata.prompt_token_count, 'number');
  assert.equal(result.promptTokenMetadata.prompt_token_approx, true);
  assert.equal(typeof result.promptTokenMetadata.prompt_with_metadata_token_count, 'number');
  assert.equal(Object.hasOwn(result.promptTokenMetadata, 'prompt_token_error'), false);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(result.promptTokenMetadata)));
});

test('very long prompts are counted and stored without truncation', async t => {
  const { store, ops } = await makeOps(t);
  const requirement = `${'长需求文本 '.repeat(3300)} English 😀`;
  assert.ok(requirement.length <= 20000);
  const created = await ops.create({ title: '超长需求', requirement });
  const result = await ops.start(created.card.id);
  assert.ok(result.prompt.length > 20000);
  assert.equal(result.promptTokenMetadata.prompt_token_count, await countPromptTokens(result.prompt, DS_ROUTE));
  await assertSelfCountOnce(result.promptTokenMetadata, result.prompt, DS_ROUTE);
  assert.equal(result.card.lastPrompt.length, result.prompt.length);

  const longPrompt = '超长文本😀'.repeat(40000);
  const metadata = { prompt_token_count: 123, prompt_with_metadata_token_count: 456, model_usage_error: '本次生成流程未调用模型' };
  await store.setLastPrompt(created.card.id, longPrompt, metadata);
  const saved = await store.get(created.card.id);
  assert.equal(saved.lastPrompt.length, longPrompt.length);
  assert.equal(saved.lastPrompt, longPrompt);
  assert.deepEqual(saved.lastPromptTokenMetadata, metadata);
});

test('makeit tool returns parseable metadata as the last line of the generated result', async t => {
  const { ops } = await makeOps(t);
  const tool = createTaskCardsTool(ops);
  const created = await tool.execute({
    action: 'create',
    title: '工具输出',
    requirement: '生成结果文本末尾也要有计数元数据',
    start: true,
  }, {});
  assert.equal(created.ok, true);
  // 生成结果文本的最后一行就是可解析的元数据 JSON；同一对象也在结构化字段返回。
  const createLine = created.message.trim().split('\n').pop();
  assert.deepEqual(JSON.parse(createLine), created.promptTokenMetadata);
  const row = await ops.requireCard(created.card.id);
  assert.equal(created.promptTokenMetadata.prompt_token_count, await countPromptTokens(row.lastPrompt, DS_ROUTE));
  await assertSelfCountOnce(created.promptTokenMetadata, row.lastPrompt, DS_ROUTE);
  // 元数据只在独立返回行里，正文与发送内容不含它。
  assert.equal(row.lastPrompt.includes('prompt_token_count'), false);
  assert.equal(row.lastPrompt.includes('model_usage'), false);

  const got = await tool.execute({ action: 'get', id: created.card.id }, {});
  const getLine = got.message.trim().split('\n').pop();
  assert.deepEqual(JSON.parse(getLine), created.promptTokenMetadata);
  assert.deepEqual(got.card.lastPromptTokenMetadata, created.promptTokenMetadata);

  const again = await tool.execute({ action: 'start', id: created.card.id }, {});
  const startLine = again.message.trim().split('\n').pop();
  assert.deepEqual(JSON.parse(startLine), again.promptTokenMetadata);
  assert.equal(again.prompt, row.lastPrompt);
  assert.equal(again.prompt.includes('prompt_token_count'), false);
  assert.deepEqual(again.promptTokenMetadata, created.promptTokenMetadata);
});

test('makeit tool evidence action attaches per-item evidence and returns card summary', async t => {
  const { ops } = await makeOps(t);
  const tool = createTaskCardsTool(ops, async () => ['页面能打开', '按钮可用']);
  const created = await tool.execute({
    action: 'create',
    title: '工具证据',
    requirement: '做一个页面',
  }, {});
  assert.equal(created.card.acceptanceItems.length, 2);
  assert.equal(created.card.acceptanceItems[0].agentEvidence, '');

  const res = await tool.execute({
    action: 'evidence',
    id: created.card.id,
    itemId: 'a1',
    evidence: '运行 node --test 通过；截图 /tmp/home.png',
  }, {});
  assert.equal(res.ok, true);
  assert.equal(res.card.acceptanceItems[0].agentEvidence, '运行 node --test 通过；截图 /tmp/home.png');
  assert.equal(res.card.acceptanceItems[1].agentEvidence, '');
  assert.match(res.message, /任务卡片/);
  assert.match(res.message, /验收点/);
  assert.match(res.message, /证据：运行 node --test 通过；截图 \/tmp\/home\.png/);

  const got = await tool.execute({ action: 'get', id: created.card.id }, {});
  assert.equal(got.card.acceptanceItems[0].agentEvidence, '运行 node --test 通过；截图 /tmp/home.png');
  await assert.rejects(
    () => tool.execute({ action: 'evidence', id: created.card.id, itemId: 'a1', evidence: '  ' }, {}),
    /证据不能为空/,
  );
});

test('buildInitialPromptText matches buildInitialPrompt and makeit tool marks approximate metadata in text', async t => {
  const card = {
    id: 'c-preview-match',
    title: '标题',
    requirement: '需求',
    research: null,
    attachments: null,
    skills: ['skill-a'],
    skillRecommendations: [],
    directiveMode: 'none',
    directiveText: '',
    directiveStatus: '',
  };
  assert.equal(buildInitialPrompt(card), buildInitialPromptText({
    id: card.id,
    title: card.title,
    requirement: card.requirement,
    research: card.research,
    attachments: card.attachments,
    skills: card.skills,
    directiveMode: card.directiveMode,
    directiveText: card.directiveText,
  }));

  const { ops } = await makeOps(t, { resolvePromptRoute: () => CLAUDE_ROUTE });
  const tool = createTaskCardsTool(ops);
  const created = await tool.execute({
    action: 'create',
    title: '估算工具输出',
    requirement: '估算模型也要在工具文本中标注',
    start: true,
  }, {});
  assert.equal(created.promptTokenMetadata.prompt_token_approx, true);
  assert.match(created.message, new RegExp(`≈${created.promptTokenMetadata.prompt_token_count}（估算）`));
  const lastLine = created.message.trim().split('\n').pop();
  assert.deepEqual(JSON.parse(lastLine), created.promptTokenMetadata);
});

test('HF remote tokenizer failures are negatively cached for 10 minutes and cleared on success', async () => {
  const home = await mkdtemp(join(tmpdir(), 'makeit-hf-'));
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const originalHome = process.env.DSH_HOME;
  const originalEndpoint = process.env.DSH_MAKEIT_HF_ENDPOINT;
  const originalOverride = process.env.DSH_MAKEIT_TOKENIZERS_DIR;
  const tokenizerJson = await readFile(new URL('../tokenizers/deepseek-v3/tokenizer.json', import.meta.url));
  const tokenizerConfig = await readFile(new URL('../tokenizers/deepseek-v3/tokenizer_config.json', import.meta.url));
  const llamaRoute = { provider: 'acme', model: 'llama-3.1-8b' };
  let fakeNow = 1_800_000_000_000;
  let calls = 0;
  let mode = 'fail';
  const requested = [];

  try {
    process.env.DSH_HOME = home;
    process.env.DSH_MAKEIT_HF_ENDPOINT = 'https://mock.invalid';
    delete process.env.DSH_MAKEIT_TOKENIZERS_DIR;
    Date.now = () => fakeNow;
    globalThis.fetch = async url => {
      calls += 1;
      requested.push(String(url));
      if (mode === 'fail') {
        return { ok: false, status: 403, async arrayBuffer() { return new ArrayBuffer(0); } };
      }
      const body = String(url).endsWith('/tokenizer_config.json') ? tokenizerConfig : tokenizerJson;
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
        },
      };
    };

    const text = 'HF negative cache probe';
    const first = await countPromptTokensDetailed(text, llamaRoute);
    assert.equal(first.approx, true);
    assert.equal(first.count, countO200k(text));
    assert.ok(calls > 0);
    assert.ok(requested.every(url => url.includes('NousResearch/Meta-Llama-3.1-8B-Instruct/resolve/main/')));

    const callsAfterFirst = calls;
    const second = await countPromptTokensDetailed(text, llamaRoute);
    assert.equal(second.approx, true);
    assert.equal(second.count, first.count);
    assert.equal(calls, callsAfterFirst);

    // 10 分钟 TTL 到期后重试；fetch 成功返回有效分词器 -> exact 并清除失败记录。
    fakeNow += 10 * 60 * 1000 + 1;
    mode = 'success';
    const third = await countPromptTokensDetailed(text, llamaRoute);
    assert.equal(third.approx, false);
    assert.ok(calls > callsAfterFirst);
    assert.ok(requested.some(url => url.includes('NousResearch/Meta-Llama-3.1-8B-Instruct/resolve/main/tokenizer.json')));

    // 成功清除负缓存后，即使 fetch 被禁用也命中缓存分词器继续 exact，不发网络请求。
    mode = 'fail';
    const callsAfterThird = calls;
    const fourth = await countPromptTokensDetailed(text, llamaRoute);
    assert.equal(fourth.approx, false);
    assert.equal(calls, callsAfterThird);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    if (originalHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = originalHome;
    if (originalEndpoint === undefined) delete process.env.DSH_MAKEIT_HF_ENDPOINT; else process.env.DSH_MAKEIT_HF_ENDPOINT = originalEndpoint;
    if (originalOverride === undefined) delete process.env.DSH_MAKEIT_TOKENIZERS_DIR; else process.env.DSH_MAKEIT_TOKENIZERS_DIR = originalOverride;
    await rm(home, { recursive: true, force: true });
  }
});
