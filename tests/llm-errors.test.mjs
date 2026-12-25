import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 动态读取生产 lib/llm.js 并把 dsh-llm 导入替换成本地 stub：
 * 这样测试跑的是当前生产逻辑，生产源码变化会立即反映到断言里。
 */
async function loadRunner(streamImpl) {
  const dir = mkdtempSync(join(tmpdir(), 'makeit-llm-test-'));
  const stub = join(dir, 'dsh-llm-stub.mjs').replaceAll(String.fromCharCode(92), '/');
  writeFileSync(stub, `
export class BlockAssembler {
  constructor() { this.chunks = []; this.finish = null; this.text = ''; this._usage = undefined; }
  push(c) {
    this.chunks.push(c);
    if (c.type === 'finish') this.finish = c.reason;
    if (c.type === 'text-delta') this.text += c.text;
    if (c.type === 'usage') this._usage = c.usage;
  }
  get usage() { return this._usage; }
  blocks() { return [{ type: 'text', text: this.text }]; }
}
export function createUserMessage(x) { return x; }
`);
  const source = readFileSync(fileURLToPath(new URL('../lib/llm.js', import.meta.url)), 'utf8');
  const code = source.replace("'@deepseek-ai/dsh-llm'", JSON.stringify('file:///' + stub));
  assert.notEqual(code, source, '测试必须替换掉真实的 dsh-llm 导入，避免依赖宿主运行时');
  const mod = join(dir, 'llm-under-test.mjs').replaceAll(String.fromCharCode(92), '/');
  writeFileSync(mod, code);
  const m = await import('file:///' + mod);
  return m.createModelRunner(
    { get: () => ({ stream: streamImpl, resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }) }) },
    { getRoute: () => ({ provider: 'p', model: 'm' }) },
  );
}

test('llm runner distinguishes upstream abort, timeout, max-tokens and surfaces failure message', async () => {
  const r1 = await loadRunner(async function* () {
    yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'gateway EOF after 12s' } } };
  });
  await assert.rejects(() => r1.generate({ user: 'hi' }), /gateway EOF after 12s/);

  const r2 = await loadRunner(async function* () {
    yield { type: 'finish', reason: { kind: 'aborted' } };
  });
  await assert.rejects(() => r2.generate({ user: 'hi' }), /模型连接被上游中断/);

  const r3 = await loadRunner(async function* () {
    yield { type: 'finish', reason: { kind: 'max-tokens' } };
  });
  await assert.rejects(() => r3.generate({ user: 'hi', maxTokens: 500 }), /maxTokens=500/);

  const r4 = await loadRunner(async function* () {
    yield { type: 'text-delta', index: 0, text: '{"queries":["a"]}' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const ok = await r4.generate({ user: 'hi' });
  assert.match(ok.text, /queries/);
});

test('llm runner reports real usage through onUsage and returns it on success', async () => {
  const seen = [];
  const usage = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, totalTokens: 12 };
  const r1 = await loadRunner(async function* () {
    yield { type: 'text-delta', index: 0, text: 'ok' };
    yield { type: 'usage', usage };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const ok = await r1.generate({ user: 'hi', onUsage: entry => seen.push(entry) });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], usage);
  assert.deepEqual(ok.usage, usage);
  assert.equal(ok.text, 'ok');

  // 失败路径（max-tokens）在抛出前也必须把已收到的 usage 交给流程累加器。
  const seenFail = [];
  const r2 = await loadRunner(async function* () {
    yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 1 } };
    yield { type: 'finish', reason: { kind: 'max-tokens' } };
  });
  await assert.rejects(() => r2.generate({ user: 'hi', onUsage: entry => seenFail.push(entry) }), /maxTokens/);
  assert.deepEqual(seenFail, [{ inputTokens: 4, outputTokens: 1 }]);

  // 模型未返回 usage 时明确上报 null，让流程能区分“没调用”和“未返回 usage”。
  const seenNone = [];
  const r3 = await loadRunner(async function* () {
    yield { type: 'text-delta', index: 0, text: 'ok' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  await r3.generate({ user: 'hi', onUsage: entry => seenNone.push(entry) });
  assert.deepEqual(seenNone, [null]);

  // usage 收集是旁路：回调抛错不能影响正文返回。
  const ok2 = await r1.generate({ user: 'hi', onUsage: () => { throw new Error('collector boom'); } });
  assert.equal(ok2.text, 'ok');
});
