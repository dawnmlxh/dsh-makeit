import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteDshSessions } from '../lib/session-delete.js';

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function makeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'makeit-session-delete-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function putSession(home, project, sessionId, withCache = true) {
  const dir = join(home, 'sessions', project, sessionId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'log');
  const cache = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  if (withCache) {
    await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true });
    await writeFile(cache, '{}');
  }
  return { dir, cache };
}

function makeCtx({ headers = [], busyError = null, statResult = undefined } = {}) {
  const calls = {
    cancel: [],
    flush: [],
    detach: [],
    closed: [],
    opened: [],
    workspaceDetached: [],
  };
  const agent = {
    cancel: options => { calls.cancel.push(options); },
    whenIdle: async () => {},
  };
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: id => (id === 'session-root' ? agent : undefined) };
      if (name === 'sessions') {
        return {
          get: id => (id === 'session-root' ? { id } : undefined),
          flush: async session => { calls.flush.push(session.id); },
          store: {
            get: id => (id === 'session-root'
              ? { detach: () => { calls.detach.push(id); } }
              : undefined),
          },
        };
      }
      if (name === 'sessionPersistence') {
        return {
          async open(id, accessMode) {
            calls.opened.push([id, accessMode]);
            if (busyError) throw new Error(busyError);
            return { close: async () => { calls.closed.push(id); } };
          },
          async stat() { return statResult; },
          async list() { return []; },
        };
      }
      if (name === 'sessionQuery') {
        return { listSessions: async () => headers.map(header => ({ header })) };
      }
      if (name === 'workspaceRegistry') {
        const sessionPaths = new Map([['session-root', '/tmp/root'], ['session-child', '/tmp/child']]);
        const headerMap = new Map([['session-root', {}]]);
        return {
          list: async () => [{
            sessionIds: ['session-root', 'session-child'],
            detachSession: async id => { calls.workspaceDetached.push(id); },
          }],
          sessionPaths,
          headers: headerMap,
          archivedSessionIds: ['session-root', 'session-child'],
        };
      }
      return undefined;
    },
  };
  return { ctx, calls };
}

test('deleteDshSessions removes session logs, caches, workspace links, and subagent children but not forks or protected sessions', async t => {
  const home = await makeHome(t);
  const root = await putSession(home, '--project--', 'session-root');
  const child = await putSession(home, '--project--', 'session-child');
  const protectedChild = await putSession(home, '--project--', 'session-child-protected');
  const fork = await putSession(home, '--project--', 'session-fork');
  const headers = [
    { id: 'session-root' },
    { id: 'session-child', origin: 'subagent', parentSession: 'session-root' },
    { id: 'session-child-protected', origin: 'subagent', parentSession: 'session-root' },
    { id: 'session-fork', origin: 'fork', parentSession: 'session-root' },
  ];
  const { ctx, calls } = makeCtx({ headers });
  const result = await deleteDshSessions(ctx, ['session-root'], {
    home,
    protectedSessionIds: ['session-child-protected'],
    busyRetries: 1,
    busyBaseMs: 0,
  });

  assert.deepEqual(result.deleted.sort(), ['session-child', 'session-root']);
  assert.deepEqual(result.skipped, ['session-child-protected']);
  assert.equal(result.removedDirs, 2);
  assert.equal(result.removedCaches, 2);
  assert.equal(await exists(root.dir), false);
  assert.equal(await exists(root.cache), false);
  assert.equal(await exists(child.dir), false);
  assert.equal(await exists(child.cache), false);
  assert.equal(await exists(protectedChild.dir), true);
  assert.equal(await exists(protectedChild.cache), true);
  assert.equal(await exists(fork.dir), true);
  assert.equal(await exists(fork.cache), true);
  assert.equal(calls.cancel.length, 1);
  assert.ok(calls.flush.includes('session-root'));
  assert.ok(calls.detach.includes('session-root'));
  assert.ok(calls.workspaceDetached.includes('session-root'));
  assert.ok(calls.workspaceDetached.includes('session-child'));
  assert.ok(calls.opened.every(([, mode]) => mode === 'write'));
});

test('deleteDshSessions refuses when a persistence write lease is busy', async t => {
  const home = await makeHome(t);
  const root = await putSession(home, '--project--', 'session-busy');
  const { ctx } = makeCtx({ busyError: 'session is busy: writer owns it' });
  await assert.rejects(
    () => deleteDshSessions(ctx, ['session-busy'], { home, busyRetries: 2, busyBaseMs: 0 }),
    /仍在 DSH 中打开或运行/,
  );
  assert.equal(await exists(root.dir), true);
  assert.equal(await exists(root.cache), true);
});

test('deleteDshSessions rejects unsafe ids and verifies persistence removal', async t => {
  const home = await makeHome(t);
  await assert.rejects(
    () => deleteDshSessions({}, ['../escape'], { home }),
    /不支持的会话 ID/,
  );
  const root = await putSession(home, '--project--', 'session-verify');
  const { ctx } = makeCtx({ statResult: { header: { id: 'session-verify' } } });
  await assert.rejects(
    () => deleteDshSessions(ctx, ['session-verify'], { home, busyRetries: 1, busyBaseMs: 0 }),
    /仍被持久化服务识别/,
  );
  assert.equal(await exists(root.dir), false);
});

test('deleteDshSessions refuses to delete when the write lease cannot be confirmed', async t => {
  const home = await makeHome(t);
  // 宿主改了报错文案（不再是 busy/lock 等已知词）时，旧实现会静默放行并删掉会话文件。
  const root = await putSession(home, '--project--', 'session-unknown-error');
  const { ctx } = makeCtx({ busyError: 'SESSION_IN_USE' });
  await assert.rejects(
    () => deleteDshSessions(ctx, ['session-unknown-error'], { home, busyRetries: 1, busyBaseMs: 0 }),
    /无法确认会话写租约是否空闲/,
  );
  assert.equal(await exists(root.dir), true, '无法确认写租约时必须保留会话目录');
  assert.equal(await exists(root.cache), true, '无法确认写租约时必须保留会话缓存');
});

test('deleteDshSessions refuses to delete on an unexpected persistence I/O error', async t => {
  const home = await makeHome(t);
  const root = await putSession(home, '--project--', 'session-io-error');
  const { ctx } = makeCtx({ busyError: 'EACCES: permission denied, open lease' });
  await assert.rejects(
    () => deleteDshSessions(ctx, ['session-io-error'], { home, busyRetries: 1, busyBaseMs: 0 }),
    /无法确认会话写租约是否空闲/,
  );
  assert.equal(await exists(root.dir), true, '意外 I/O 错误时必须保留会话目录');
});

test('deleteDshSessions reports when the host cannot confirm a write lease', async t => {
  const home = await makeHome(t);
  const root = await putSession(home, '--project--', 'session-no-persistence');
  // 宿主完全没有 sessionPersistence：旧环境兼容路径，仍允许删除，但结果里标明未验证。
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: () => undefined };
      if (name === 'sessions') return { get: () => undefined, flush: async () => {}, store: { get: () => undefined } };
      if (name === 'sessionQuery') return { listSessions: async () => [] };
      if (name === 'workspaceRegistry') return { list: async () => [] };
      return undefined;
    },
  };
  const result = await deleteDshSessions(ctx, ['session-no-persistence'], { home });
  assert.deepEqual(result.deleted, ['session-no-persistence']);
  assert.equal(result.writerStates['session-no-persistence'], 'unavailable');
  assert.equal(await exists(root.dir), false);
});
