import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TaskCardStore } from '../lib/store.js';
import { TaskCardOperations } from '../lib/operations.js';
import { restoreMovedLock, withFileLock } from '../lib/file-lock.js';

const execFileAsync = promisify(execFile);
const storeUrl = new URL('../lib/store.js', import.meta.url).href;
const operationsUrl = new URL('../lib/operations.js', import.meta.url).href;

async function makeSharedFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-shared-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'cards.json');
}

test('two store instances sharing one data file keep every concurrent create', async t => {
  const file = await makeSharedFile(t);
  let tick = 0;
  const now = () => 1_700_100_000_000 + (++tick);
  let idA = 0;
  let idB = 0;
  const storeA = new TaskCardStore({ file, now, idFactory: () => `tc-a-${++idA}` });
  const storeB = new TaskCardStore({ file, now, idFactory: () => `tc-b-${++idB}` });

  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => {
    const store = index % 2 === 0 ? storeA : storeB;
    return store.create({ title: `并发卡片 ${index}`, requirement: `并发写入需求 ${index}` });
  }));
  assert.equal(results.length, 12);

  const cards = await storeA.list();
  assert.equal(cards.length, 12);
  assert.deepEqual(cards.map(card => card.title).sort(), Array.from({ length: 12 }, (_, index) => `并发卡片 ${index}`).sort());

  const viaB = await storeB.list();
  assert.equal(viaB.length, 12);
});

test('two operations instances sharing one data file launch only one session for concurrent start', async t => {
  const file = await makeSharedFile(t);
  const storeA = new TaskCardStore({ file, idFactory: () => 'tc-shared-start' });
  const storeB = new TaskCardStore({ file });
  const created = await storeA.create({ title: '跨实例启动', requirement: '同一张卡只开一个会话' });

  let launched = 0;
  const startSession = async () => {
    const current = ++launched;
    await new Promise(resolve => setTimeout(resolve, 80));
    return { sessionId: `sess-cross-${current}` };
  };
  const opsA = new TaskCardOperations({ store: storeA, startSession });
  const opsB = new TaskCardOperations({ store: storeB, startSession });

  const results = await Promise.allSettled([
    opsA.start(created.id),
    opsB.start(created.id),
  ]);
  assert.equal(launched, 1);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.filter(result => result.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /另一项操作/);

  const card = await storeA.get(created.id);
  assert.deepEqual(card.sessions, ['sess-cross-1']);
});

test('two operations instances do not both rework the same card concurrently', async t => {
  const file = await makeSharedFile(t);
  const storeA = new TaskCardStore({ file, idFactory: () => 'tc-shared-revise' });
  const storeB = new TaskCardStore({ file });
  const created = await storeA.create({ title: '跨实例返工', requirement: '同一次返工只开一个会话' });
  const storeLocked = await storeA.complete(created.id, { summary: '旧结果', sessionId: 'sess-old' });

  let launched = 0;
  const startSession = async () => {
    const current = ++launched;
    await new Promise(resolve => setTimeout(resolve, 80));
    return { sessionId: `sess-rework-${current}` };
  };
  const opsA = new TaskCardOperations({ store: storeA, startSession });
  const opsB = new TaskCardOperations({ store: storeB, startSession });

  const results = await Promise.allSettled([
    opsA.revise({ id: storeLocked.id, feedback: '第一处问题' }),
    opsB.revise({ id: storeLocked.id, feedback: '第二处问题' }),
  ]);
  assert.equal(launched, 1);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const card = await storeA.get(created.id);
  assert.equal(card.rejectedCount, 1);
  assert.equal(card.sessions.length, 2);
});

test('two real OS processes writing one data file keep every card', async t => {
  const file = await makeSharedFile(t);
  const script = [
    "const { TaskCardStore } = await import(process.env.STORE_URL);",
    "const store = new TaskCardStore({ file: process.env.CARDS_FILE });",
    "const worker = process.env.WORKER_ID;",
    "await Promise.all(Array.from({ length: 5 }, (_, i) => store.create({ title: `${worker}-${i}`, requirement: `req-${worker}-${i}` })));",
    "console.log('done');",
  ].join('\n');
  const run = worker => execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, STORE_URL: storeUrl, CARDS_FILE: file, WORKER_ID: worker },
    timeout: 30000,
  });
  await Promise.all([run('child-a'), run('child-b')]);
  const cards = await new TaskCardStore({ file }).list();
  assert.equal(cards.length, 10);
  assert.deepEqual(cards.map(card => card.title).sort(), Array.from({ length: 5 }, (_, i) => [`child-a-${i}`, `child-b-${i}`]).flat().sort());
});

test('two real OS processes cannot start the same card, and the loser revalidates after waiting', async t => {
  const file = await makeSharedFile(t);
  const store = new TaskCardStore({ file, idFactory: () => 'tc-child-start' });
  const created = await store.create({ title: '真实进程并发启动', requirement: '只能开一个会话' });
  const script = [
    "const { TaskCardStore } = await import(process.env.STORE_URL);",
    "const { TaskCardOperations } = await import(process.env.OPS_URL);",
    "const store = new TaskCardStore({ file: process.env.CARDS_FILE });",
    "let launched = 0;",
    "const ops = new TaskCardOperations({ store, lockWaitMs: 15000, startSession: async () => { launched += 1; await new Promise(r => setTimeout(r, 700)); return { sessionId: `sess-${process.env.WORKER_ID}` }; } });",
    "try { await ops.start(process.env.CARD_ID); console.log(JSON.stringify({ ok: true, launched })); }",
    "catch (error) { console.log(JSON.stringify({ ok: false, launched, error: error.message })); }",
  ].join('\n');
  const run = worker => execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, STORE_URL: storeUrl, OPS_URL: operationsUrl, CARDS_FILE: file, CARD_ID: created.id, WORKER_ID: worker },
    timeout: 30000,
  });
  const [a, b] = await Promise.all([run('child-a'), run('child-b')]);
  const results = [JSON.parse(a.stdout.trim()), JSON.parse(b.stdout.trim())];
  assert.equal(results.filter(r => r.launched === 1).length, 1);
  assert.equal(results.filter(r => r.ok === false).length, 1);
  assert.match(results.find(r => r.ok === false).error, /另一项操作/);
  const card = await store.get(created.id);
  assert.equal(card.sessions.length, 1);
});

test('heartbeat keeps a long-held lock alive past lockStaleMs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = join(dir, 'cards.json.lock');
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const holder = withFileLock(lockPath, async () => {
    started();
    await gate;
    return 'held';
  }, { lockStaleMs: 1000, heartbeatMs: 200, waitMs: 5000 });
  await entered;
  await new Promise(resolve => setTimeout(resolve, 1400));
  let contenderAcquired = false;
  const contender = withFileLock(lockPath, async () => {
    contenderAcquired = true;
    return 'contender';
  }, { lockStaleMs: 1000, heartbeatMs: 200, waitMs: 5000 });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(contenderAcquired, false);
  release();
  assert.equal(await holder, 'held');
  assert.equal(await contender, 'contender');
  assert.equal(contenderAcquired, true);
});

test('restoreMovedLock refuses to overwrite a lock another process just recreated', async t => {
  // 回归：过期锁回收的回滚分支曾用 rename，会静默覆盖第三个进程刚建立的活跃锁。
  // 这里直接调用真实导出函数，断言它不得覆盖已有锁。
  const { writeFile, readFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'makeit-restore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stalePath = join(dir, 'moved.stale');
  const lockPath = join(dir, 'cards.json.lock');

  // 场景1：搬走的内容与搬走前读到的不同（说明期间锁被换过），
  // 且此时第三个进程已建立新锁 —— 回滚必须放弃，不能覆盖。
  await writeFile(stalePath, 'LOCK-OF-B', 'utf8');
  await writeFile(lockPath, 'LOCK-OF-C-ACTIVE', 'utf8');
  const outcome = await restoreMovedLock(stalePath, lockPath, 'LOCK-OF-ORIGINAL');
  assert.equal(outcome, 'kept', '目标被占用时应放弃回滚');
  assert.equal(await readFile(lockPath, 'utf8'), 'LOCK-OF-C-ACTIVE',
    '活跃锁必须保持原样，不得被过期锁覆盖');

  // 场景2：目标为空（无人重建）时回滚应成功，回收流程本身不受影响。
  await rm(lockPath, { force: true });
  const restored = await restoreMovedLock(stalePath, lockPath, 'LOCK-OF-ORIGINAL');
  assert.equal(restored, 'restored');
  assert.equal(await readFile(lockPath, 'utf8'), 'LOCK-OF-B');

  // 场景3：内容与搬走前一致，说明就是同一个锁，无需回滚。
  await writeFile(stalePath, 'SAME', 'utf8');
  const skipped = await restoreMovedLock(stalePath, lockPath, 'SAME');
  assert.equal(skipped, 'skipped');
});
