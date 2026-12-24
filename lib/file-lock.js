/**
 * 跨进程文件锁：O_EXCL 原子创建锁文件，写入 pid/token/host，并在持有期间心跳刷新 mtime。
 * - 活跃持有者：进程存活且心跳未超过 staleMs，任何竞争者都不会回收；
 * - 进程已退出：同一主机上可通过 pid 探测立即回收；
 * - 仅当无法确认持有者存活（pid/主机不可用或心跳长期停止）且超过 staleMs 时才回收。
 */
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, stat, unlink, utimes } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

const DEFAULT_WAIT_MS = 30000;
const DEFAULT_STALE_MS = 300000;
const DEFAULT_POLL_MS = 15;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 同一数据文件的全局写入锁路径。 */
export function dataLockPath(dataFile) {
  return `${dataFile}.lock`;
}

/** 同一数据文件下按卡片 ID 区分的新会话/人工操作锁路径。 */
export function taskCardLockPath(dataFile, cardId) {
  const digest = createHash('sha256').update(String(cardId)).digest('hex').slice(0, 16);
  return `${dataFile}.card-${digest}.lock`;
}

/** 判断锁记录里的 pid 是否仍在本机存活；EPERM 说明进程存在但无权发信号，也按存活处理。 */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'EPERM') return true;
    if (error?.code === 'ESRCH') return false;
    return null;
  }
}

/**
 * 回收过期锁时，把已搬走的锁文件放回原处。
 *
 * 必须用 link 而不是 rename：rename 在目标已存在时会静默替换，若此时第三个进程
 * 已经重新建立了活跃锁，回滚就会把这个新锁覆盖成过期内容，导致回收者与对方同时
 * 认为自己持有锁，互斥保证失效。link 在目标已存在时返回 EEXIST，正好放弃回滚。
 *
 * @param {string} stalePath 已被搬走的锁文件路径
 * @param {string} lockPath 原锁路径
 * @param {string} before 搬走前读到的锁内容
 * @returns {Promise<'restored'|'kept'|'skipped'>} 放回成功 / 目标已被占用而保留 / 无需回滚
 */
export async function restoreMovedLock(stalePath, lockPath, before) {
  let moved;
  try {
    moved = await readFile(stalePath, 'utf8');
  } catch {
    return 'skipped';
  }
  if (moved === before) return 'skipped';
  try {
    await link(stalePath, lockPath);
    return 'restored';
  } catch {
    // EEXIST：已有进程重新立了锁，保留它；其他错误同样放弃回滚以免破坏互斥。
    return 'kept';
  }
}

async function reapStaleLock(lockPath, staleMs) {
  let before;
  let info;
  try {
    info = await stat(lockPath);
    before = await readFile(lockPath, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  let lock = null;
  try { lock = JSON.parse(before); } catch { /* 旧版或损坏锁仅按 mtime 判断 */ }
  const age = Date.now() - info.mtimeMs;
  const sameHost = !lock?.host || lock.host === hostname();
  const ownerAlive = lock && sameHost ? isProcessAlive(lock.pid) : null;
  if (ownerAlive === true) return false;
  if (ownerAlive === null && age <= staleMs) return false;
  if (ownerAlive === false && age <= staleMs) {
    // 持有进程已退出：无需等待 staleMs，但仍通过重命名原子接管避免双删。
  } else if (age <= staleMs) {
    return false;
  }
  const stalePath = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    await rename(lockPath, stalePath);
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  try {
    await restoreMovedLock(stalePath, lockPath, before);
  } finally {
    await unlink(stalePath).catch(() => {});
  }
  return true;
}

async function acquireLock(lockPath, { waitMs, staleMs, busyMessage, pollMs }) {
  const deadline = Date.now() + Math.max(0, waitMs);
  const token = `${process.pid}-${randomUUID()}`;
  await mkdir(dirname(lockPath), { recursive: true });
  let transientMissingRetries = 0;
  for (;;) {
    let handle;
    try {
      handle = await open(lockPath, 'wx');
    } catch (error) {
      let contention = error?.code === 'EEXIST';
      if (contention) transientMissingRetries = 0;
      // Windows 在锁文件恰被另一进程创建/删除时可能返回 EPERM/EBUSY 而非 EEXIST；
      // 仅当锁文件确实存在时按竞争重试，真实权限错误仍原样抛出。
      if (!contention && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
        try {
          await stat(lockPath);
          contention = true;
          transientMissingRetries = 0;
        } catch (statError) {
          if (statError?.code !== 'ENOENT') throw error;
          // 另一进程恰在本进程 open 与 stat 之间释放了锁时也会看到 EPERM + ENOENT；
          // 仅做有限次快速重试，真实的目录权限错误仍原样抛出，不会拖到等待超时。
          transientMissingRetries += 1;
          if (transientMissingRetries <= 5) {
            await sleep(pollMs);
            continue;
          }
          throw error;
        }
      }
      if (!contention) throw error;
      const reaped = await reapStaleLock(lockPath, staleMs);
      if (reaped) continue;
      if (Date.now() >= deadline) {
        throw new Error(busyMessage || `等待任务卡片数据文件锁超时：${lockPath}`);
      }
      await sleep(pollMs);
      continue;
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, host: hostname(), token, at: Date.now() }), 'utf8');
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
      throw error;
    }
    await handle.close();
    return { lockPath, token };
  }
}

async function releaseLock({ lockPath, token }) {
  try {
    let lock = null;
    try {
      lock = JSON.parse(await readFile(lockPath, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return;
    }
    if (!lock || lock.token !== token) return;
    await unlink(lockPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

/** 持有锁期间周期性刷新 mtime；发现锁已被替换（token 不匹配）立即停止心跳。 */
function startHeartbeat(lockPath, token, intervalMs) {
  const timer = setInterval(async () => {
    try {
      const lock = JSON.parse(await readFile(lockPath, 'utf8'));
      if (lock.token !== token) {
        clearInterval(timer);
        return;
      }
      const now = new Date();
      await utimes(lockPath, now, now);
    } catch {
      clearInterval(timer);
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

/**
 * 在跨进程锁内运行 task；waitMs=0 时遇锁立即按 busyMessage 拒绝。
 * 持有期间持续心跳，长任务不会因超过 staleMs 被误回收；任务结束只删除 token 仍属于自己的锁。
 */
export async function withFileLock(lockPath, task, options = {}) {
  const waitMs = Number.isFinite(options.waitMs) ? Math.max(0, options.waitMs) : DEFAULT_WAIT_MS;
  const staleMs = Number.isFinite(options.staleMs) ? Math.max(1000, options.staleMs) : DEFAULT_STALE_MS;
  const pollMs = Number.isFinite(options.pollMs) ? Math.max(1, Math.floor(options.pollMs)) : DEFAULT_POLL_MS;
  const heartbeatMs = Number.isFinite(options.heartbeatMs)
    ? Math.max(100, Math.floor(options.heartbeatMs))
    : Math.max(250, Math.min(10000, Math.floor(staleMs / 3)));
  const lock = await acquireLock(lockPath, {
    waitMs,
    staleMs,
    busyMessage: typeof options.busyMessage === 'string' ? options.busyMessage : '',
    pollMs,
  });
  const heartbeat = startHeartbeat(lock.lockPath, lock.token, heartbeatMs);
  try {
    return await task();
  } finally {
    clearInterval(heartbeat);
    await releaseLock(lock);
  }
}
