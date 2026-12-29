import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createAttachmentRegistry, DEFAULT_ATTACHMENT_LIMITS } from '../lib/attachments.js';
import { TaskCardStore, normalizeCardAttachments } from '../lib/store.js';
import { TaskCardOperations } from '../lib/operations.js';
import { createTaskCardsHandler } from '../lib/http.js';
import { WorkJobManager } from '../lib/jobs.js';

test('processBatch merges host image limits into limitsApplied', async () => {
  const reg = createAttachmentRegistry({
    hostAttachments: { config: { maxImageBytes: 1024 * 1024, maxImagesPerMessage: 3, maxMessageImageBytes: 2 * 1024 * 1024 } },
  });
  const batch = await reg.processBatch([
    { name: 'a.txt', data: Buffer.from('hello').toString('base64') },
    { name: 'b.txt', data: Buffer.from('world').toString('base64') },
  ], { limits: { ...DEFAULT_ATTACHMENT_LIMITS, maxFileBytes: 5 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 } });
  assert.equal(batch.limitsApplied.maxImageBytes, 1024 * 1024);
  assert.equal(batch.limitsApplied.maxImagesPerBatch, 3);
  assert.equal(batch.limitsApplied.maxMessageImageBytes, 2 * 1024 * 1024);
  assert.equal(batch.limitsApplied.maxFileBytes, 5 * 1024 * 1024);
  assert.equal(batch.items.every(i => i.status === 'ok'), true);
});

test('long text attachments expose retained/original chars and default single limit is 20000', async () => {
  assert.equal(DEFAULT_ATTACHMENT_LIMITS.maxSingleContextChars, 20000);
  const reg = createAttachmentRegistry();
  const text = '长'.repeat(10000);
  const batch = await reg.processBatch([
    { name: 'long.md', data: Buffer.from(text).toString('base64') },
  ], { limits: { ...DEFAULT_ATTACHMENT_LIMITS, maxSingleContextChars: 6000, maxTotalContextChars: 24000 } });
  const item = batch.items[0];
  assert.equal(item.status, 'ok');
  assert.equal(item.truncated, true);
  assert.ok(item.text.startsWith('长'.repeat(6000)));
  assert.match(item.text, /单附件正文超过 6000 字符预算，已截断/);
  assert.equal(item.summary, '已提取正文 6000 / 10000 字符（已截断）');
  assert.equal(item.meta.originalChars, 10000);
  assert.equal(item.meta.retainedChars, 6000);
  assert.ok(batch.contextText.includes('[已截断]'));

  // 默认 20000 字符一档能完整保留这段 10000 字符 Markdown。
  const full = await reg.processBatch([
    { name: 'full.md', data: Buffer.from(text).toString('base64') },
  ]);
  assert.equal(full.items[0].truncated, false);
  assert.equal(full.items[0].text, text);
  assert.equal(full.items[0].summary, '已提取正文 10000 字符');
});

test('context budget truncation reports retained/original and store preserves long attachment text', async () => {
  const reg = createAttachmentRegistry();
  const first = '甲'.repeat(20000);
  const second = '乙'.repeat(10000);
  const batch = await reg.processBatch([
    { name: 'first.txt', data: Buffer.from(first).toString('base64') },
    { name: 'second.txt', data: Buffer.from(second).toString('base64') },
  ], { limits: { ...DEFAULT_ATTACHMENT_LIMITS, maxSingleContextChars: 20000, maxTotalContextChars: 25000 } });
  const secondItem = batch.items[1];
  assert.equal(secondItem.truncated, true);
  assert.match(secondItem.summary, /^已提取正文 \d+ \/ 10000 字符（上下文预算截断）$/);
  assert.equal(secondItem.meta.originalChars, 10000);
  assert.ok(secondItem.meta.retainedChars < 10000);
  assert.ok(batch.contextText.includes('上下文预算截断'));
  assert.ok(batch.contextText.includes('second.txt（类型：text') && batch.contextText.includes('[已截断]'));

  const longText = '文'.repeat(30000);
  const normalized = normalizeCardAttachments({
    items: [{ name: 'long.md', kind: 'text', status: 'ok', text: longText, summary: '已提取正文 30000 字符' }],
    contextText: 'c'.repeat(70000),
    counts: { ok: 1 },
  });
  assert.equal(normalized.items[0].text.length, 30000);
  assert.equal(normalized.contextText.length, 70000);
});

test('processBatch rejects images beyond host maxImagesPerMessage per item without blocking other files', async () => {
  const reg = createAttachmentRegistry({ hostAttachments: { config: { maxImagesPerMessage: 2 } } });
  const png = Buffer.from('not-a-real-png').toString('base64');
  const batch = await reg.processBatch([
    { name: '1.png', data: png, mediaType: 'image/png' },
    { name: '2.png', data: png, mediaType: 'image/png' },
    { name: '3.png', data: png, mediaType: 'image/png' },
    { name: 'ok.txt', data: Buffer.from('still works').toString('base64') },
  ], { limits: { ...DEFAULT_ATTACHMENT_LIMITS, maxFileBytes: 5 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 } });
  assert.match(batch.items[2].reason, /图片数量超过上限（2 张）/);
  assert.equal(batch.items[2].status, 'failed');
  assert.equal(batch.items[3].status, 'ok');
  assert.equal(batch.items[3].text, 'still works');
});

test('create HTTP action forwards processed attachments to the persisted card', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-drag-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let tick = 0;
  let id = 0;
  const store = new TaskCardStore({
    file: join(dir, 'cards.json'),
    now: () => 1_700_000_000_000 + (++tick) * 1000,
    idFactory: () => `tc-drag-${++id}`,
  });
  const ops = new TaskCardOperations({ store });
  const handler = createTaskCardsHandler(ops);
  const request = body => new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
    req.method = 'POST';
    req.url = '/makeit/api';
    req.headers = { host: '127.0.0.1:51711', 'content-type': 'application/json' };
    let status = 0;
    let payload = '';
    const res = {
      writeHead(code) { status = code; },
      setHeader() {},
      end(chunk) {
        if (chunk !== undefined) payload += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        let json = null;
        try { json = payload ? JSON.parse(payload) : null; } catch { json = null; }
        resolve({ status, json });
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
  const attachments = {
    items: [{ name: 'notes.txt', kind: 'text', mediaType: 'text/plain', size: 5, status: 'ok', text: 'hello', summary: '已提取正文' }],
    contextText: '【附件上下文清单】\n1. notes.txt（类型：text，大小：5 B，状态：ok）\n\n【附件：notes.txt】\nhello',
    counts: { ok: 1 },
  };
  const res = await request({ action: 'create', title: '带附件的任务', requirement: '请读取附件', attachments });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  const stored = await store.get(res.json.card.id);
  assert.equal(stored.attachments.items.length, 1);
  assert.equal(stored.attachments.items[0].name, 'notes.txt');
  assert.ok(stored.attachments.contextText.includes('【附件：notes.txt】'));
});

test('createStaged persists processed attachmentResult into job.attachments without raw re-staging', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-drag-jobs-'));
  const manager = new WorkJobManager({ file: join(dir, 'work-jobs.json'), getConcurrency: () => 1 });
  try {
    const job = await manager.createStaged({
      requirement: '带附件需求',
      title: '带附件作业',
      attachments: [],
      attachmentResult: {
        items: [{ name: 'a.txt', kind: 'text', status: 'ok', text: 'hello' }],
        contextText: '【附件：a.txt】\nhello',
        counts: { ok: 1 },
      },
    });
    await manager.cancel(job.id).catch(() => {});
    const saved = JSON.parse(await readFile(join(dir, 'work-jobs.json'), 'utf8'));
    const savedJobs = Array.isArray(saved) ? saved : (saved.jobs || []);
    const savedJob = savedJobs.find(j => j.id === job.id);
    assert.ok(savedJob, 'job persisted');
    assert.ok(savedJob.attachments, 'attachments result persisted on job');
    assert.equal(savedJob.attachments.items[0].name, 'a.txt');
    assert.equal(savedJob.attachments.contextText, '【附件：a.txt】\nhello');
    assert.equal((savedJob.attachmentsInput || []).length, 0, 'no raw base64 re-staging');
  } finally {
    manager.dispose();
    // 等待取消/写盘链收尾，避免与临时目录清理竞争（ENOTEMPTY）
    await new Promise(resolve => setTimeout(resolve, 200));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
