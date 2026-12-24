/**
 * DSH 会话永久删除辅助。
 *
 * DSH 宿主没有公开的会话删除 API；这里按社区插件验证过的顺序清理：
 * 停止运行中的 Agent → flush 并 detach 活会话 → 确认持久化写租约空闲 →
 * 删除会话日志目录与投影缓存 → 从工作区记账摘除，并连带删除子智能体会话（不碰 fork）。
 * 不解绑当前进程仍持有的写租约；仍在运行或打开的会话会明确报错，避免与活跃写者竞争。
 */
import { access, readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BUSY_RE = /own|busy|lock|hold|writer|active|claim/i;
const DEFAULT_BUSY_RETRIES = 12;
const DEFAULT_BUSY_BASE_MS = 20;
const DEFAULT_BUSY_MAX_MS = 200;
const DEFAULT_STOP_WAIT_MS = 10000;

function dshHomeDir() {
  const home = process.env.DSH_HOME?.trim();
  return home && home.length > 0 ? home : join(homedir(), '.dsh');
}

function getOptionalService(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function bareSessionId(sessionId) {
  return sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
}

function idVariants(sessionId) {
  const variants = new Set([sessionId]);
  const bare = bareSessionId(sessionId);
  variants.add(bare);
  variants.add(`session-${bare}`);
  return [...variants].filter(Boolean);
}

async function pathKind(target) {
  try {
    const info = await stat(target);
    return info.isDirectory() ? 'dir' : 'file';
  } catch {
    return '';
  }
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/** 扫描 <DSH_HOME>/sessions 下的会话目录（按项目编码分目录，兼容裸 ID 与 session- 前缀）。 */
async function findSessionDirs(sessionId, home) {
  const root = join(home, 'sessions');
  let top;
  try {
    top = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const variants = idVariants(sessionId);
  const found = [];
  for (const entry of top) {
    if (!entry.isDirectory()) continue;
    for (const variant of variants) {
      const nested = join(root, entry.name, variant);
      if (await pathKind(nested) === 'dir') found.push(nested);
    }
  }
  for (const variant of variants) {
    const direct = join(root, variant);
    if (await pathKind(direct) === 'dir' && !found.includes(direct)) found.push(direct);
  }
  return found;
}

/** 扫描 <DSH_HOME>/storages/*\/sessions 下的投影缓存行，避免删除日志后留下幽灵会话。 */
async function findSessionCaches(sessionId, home) {
  const root = join(home, 'storages');
  let stores;
  try {
    stores = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const variants = idVariants(sessionId);
  const names = new Set(variants.flatMap(variant => [variant, `${variant}.json`]));
  const found = [];
  for (const store of stores) {
    if (!store.isDirectory()) continue;
    const dir = join(root, store.name, 'sessions');
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (names.has(entry.name)) found.push(join(dir, entry.name));
    }
  }
  return found;
}

async function listSessionHeaders(ctx) {
  const query = getOptionalService(ctx, 'sessionQuery');
  if (query && typeof query.listSessions === 'function') {
    try {
      const records = await query.listSessions();
      if (Array.isArray(records)) {
        const headers = records
          .map(record => (record && typeof record === 'object' && record.header ? record.header : record))
          .filter(header => header && typeof header.id === 'string' && header.id.length > 0);
        if (headers.length > 0) return headers;
      }
    } catch {
      // 退化到 persistence 列表
    }
  }
  const persistence = getOptionalService(ctx, 'sessionPersistence');
  if (persistence && typeof persistence.list === 'function') {
    try {
      const snapshots = await persistence.list({});
      if (Array.isArray(snapshots)) {
        return snapshots
          .map(snapshot => (snapshot && typeof snapshot === 'object' ? snapshot.header : undefined))
          .filter(header => header && typeof header.id === 'string' && header.id.length > 0);
      }
    } catch {
      // 没有可列会话的服务
    }
  }
  return [];
}

/** 只收集 origin=subagent 的后代；fork 是独立对话，不随父会话一起删除。 */
function collectSubagentDescendants(headers, rootIds) {
  const byParent = new Map();
  for (const header of headers) {
    if (header.origin !== 'subagent' || typeof header.parentSession !== 'string') continue;
    const parentKey = bareSessionId(header.parentSession);
    const list = byParent.get(parentKey);
    if (list) list.push(header);
    else byParent.set(parentKey, [header]);
  }
  const roots = new Set((Array.isArray(rootIds) ? rootIds : []).map(bareSessionId));
  const seen = new Set(roots);
  const queue = [...roots];
  const found = [];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of byParent.get(current) || []) {
      const key = bareSessionId(child.id);
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(child.id);
      queue.push(key);
    }
  }
  return found;
}

async function quiesceAgent(ctx, sessionId, { stopWaitMs = DEFAULT_STOP_WAIT_MS } = {}) {
  let quiesced = false;
  const agents = getOptionalService(ctx, 'agents');
  for (const variant of idVariants(sessionId)) {
    const agent = agents && typeof agents.get === 'function' ? agents.get(variant) : undefined;
    if (!agent) continue;
    quiesced = true;
    try {
      if (typeof agent.cancel === 'function') agent.cancel({ kind: 'user' });
    } catch {
      // 已经在收尾
    }
    if (typeof agent.whenIdle === 'function') {
      let timer;
      try {
        await Promise.race([
          Promise.resolve(agent.whenIdle()),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('等待会话停止超时')), stopWaitMs);
          }),
        ]);
      } catch {
        // 超时后继续检查写租约，由租约校验拒绝仍在写入的会话
      } finally {
        clearTimeout(timer);
      }
    }
  }
  if (!quiesced) {
    const subagents = getOptionalService(ctx, 'subagents');
    if (subagents && typeof subagents.interruptByUser === 'function') {
      for (const variant of idVariants(sessionId)) {
        try {
          subagents.interruptByUser(variant);
        } catch {
          // 不是本进程里的子智能体
        }
      }
    }
  }
  return quiesced;
}

async function flushAndDetach(ctx, sessionId) {
  let flushed = false;
  let detached = false;
  const sessions = getOptionalService(ctx, 'sessions');
  if (sessions) {
    for (const variant of idVariants(sessionId)) {
      const live = typeof sessions.get === 'function' ? sessions.get(variant) : undefined;
      if (!live) continue;
      if (typeof sessions.flush === 'function') {
        try {
          await sessions.flush(live);
          flushed = true;
        } catch {
          // 日志随后会被删除
        }
      }
      try {
        const entered = sessions.store && typeof sessions.store.get === 'function'
          ? sessions.store.get(variant)
          : undefined;
        if (entered && typeof entered.detach === 'function') {
          entered.detach();
          detached = true;
        }
      } catch {
        // 以磁盘清理和持久化校验为准
      }
    }
  }
  const persistence = getOptionalService(ctx, 'sessionPersistence');
  const retirements = persistence && persistence.retirements;
  if (retirements && typeof retirements.get === 'function') {
    for (const variant of idVariants(sessionId)) {
      try {
        const retirement = retirements.get(variant);
        if (retirement && typeof retirement.then === 'function') await retirement;
      } catch {
        // 没有可等待的 retirement
      }
    }
  }
  return { flushed, detached };
}

function isBusyError(error) {
  return BUSY_RE.test(errorText(error));
}

/**
 * 确认没有活跃写者，返回值区分三种结论：
 * - 'free'：能取得写租约并已释放，可以安全删除；
 * - 'unavailable'：宿主缺少 sessionPersistence 服务或缺少 open()，无法确认（兼容旧环境，允许继续）；
 * - 抛错：确认仍在被写入，或出现无法归类的错误。
 *
 * 无法归类的错误必须抛错而不是静默放行：写租约检查是删除前的唯一互斥守卫，
 * 一旦因为宿主改了报错文案或出现意外 I/O 错误而被当成「空闲」，就会在活跃写者
 * 仍在落盘时删掉会话文件。
 */
async function assertNoActiveWriter(ctx, sessionId, {
  busyRetries = DEFAULT_BUSY_RETRIES,
  busyBaseMs = DEFAULT_BUSY_BASE_MS,
  busyMaxMs = DEFAULT_BUSY_MAX_MS,
} = {}) {
  const persistence = getOptionalService(ctx, 'sessionPersistence');
  if (!persistence || typeof persistence.open !== 'function') return 'unavailable';
  const attempts = Number.isInteger(busyRetries) && busyRetries > 0 ? busyRetries : DEFAULT_BUSY_RETRIES;
  const base = Number.isFinite(busyBaseMs) && busyBaseMs >= 0 ? busyBaseMs : DEFAULT_BUSY_BASE_MS;
  const cap = Number.isFinite(busyMaxMs) && busyMaxMs >= 0 ? busyMaxMs : DEFAULT_BUSY_MAX_MS;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let handle = null;
    let busy = false;
    try {
      handle = await persistence.open(sessionId, 'write');
    } catch (error) {
      if (isBusyError(error)) busy = true;
      else {
        // 既不是已知的 busy 文案，也不是可确认的空闲：保留原始错误并拒绝删除。
        lastError = error;
        break;
      }
    } finally {
      try {
        if (handle && typeof handle.close === 'function') await handle.close();
      } catch {
        // 释放租约失败不影响后面的磁盘清理
      }
    }
    if (!busy) return 'free';
    if (attempt < attempts) {
      const delay = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
      if (delay > 0) await sleep(delay);
    }
  }
  if (lastError) {
    throw new Error(`无法确认会话写租约是否空闲，为避免删除正在写入的会话已中止：${sessionId}（${errorText(lastError)}）`);
  }
  throw new Error(`会话当前仍在 DSH 中打开或运行，无法永久删除：${sessionId}；请先关闭该会话或等待当前回合结束`);
}

async function detachFromWorkspace(ctx, sessionId) {
  const workspace = getOptionalService(ctx, 'workspaceRegistry');
  if (!workspace) return false;
  const variants = idVariants(sessionId);
  let touched = false;
  if (typeof workspace.list === 'function') {
    try {
      const entries = await workspace.list();
      for (const entry of Array.isArray(entries) ? entries : []) {
        const sessionIds = Array.isArray(entry?.sessionIds) ? entry.sessionIds : [];
        if (!variants.some(variant => sessionIds.includes(variant))) continue;
        try {
          if (typeof entry.detachSession === 'function') {
            await entry.detachSession(sessionId);
            touched = true;
          }
        } catch {
          // 继续清理其余入口与内存映射
        }
      }
    } catch {
      // registry 不可用
    }
  }
  for (const mapName of ['sessionPaths', 'headers']) {
    const map = workspace[mapName];
    if (!map || typeof map.delete !== 'function') continue;
    for (const variant of variants) {
      try {
        if (typeof map.has === 'function' ? map.has(variant) : true) {
          map.delete(variant);
          touched = true;
        }
      } catch {
        // 私有映射缺失
      }
    }
  }
  if (Array.isArray(workspace.archivedSessionIds)) {
    for (const variant of variants) {
      const index = workspace.archivedSessionIds.indexOf(variant);
      if (index >= 0) {
        workspace.archivedSessionIds.splice(index, 1);
        touched = true;
      }
    }
  }
  return touched;
}

async function retireSessionFiles(sessionId, home) {
  const dirs = await findSessionDirs(sessionId, home);
  const caches = await findSessionCaches(sessionId, home);
  const targets = [...new Set([...dirs, ...caches])];
  let removedDirs = 0;
  let removedCaches = 0;
  for (const target of targets) {
    const kind = await pathKind(target);
    if (!kind) continue;
    try {
      await rm(target, { recursive: true, force: true });
    } catch {
      throw new Error(`无法删除会话文件：${target}`);
    }
    if (!(await pathExists(target))) {
      if (kind === 'dir') removedDirs += 1;
      else removedCaches += 1;
    }
  }
  await new Promise(resolve => setImmediate(resolve));
  for (const leftover of await findSessionDirs(sessionId, home)) {
    try {
      await rm(leftover, { recursive: true, force: true });
      if (!(await pathExists(leftover))) removedDirs += 1;
    } catch {
      throw new Error(`无法删除会话目录：${leftover}`);
    }
  }
  const leftoverDirs = await findSessionDirs(sessionId, home);
  if (leftoverDirs.length > 0) throw new Error(`会话目录未能完全删除：${sessionId}`);
  const remainingCaches = await findSessionCaches(sessionId, home);
  if (remainingCaches.length > 0) throw new Error(`会话缓存未能完全删除：${sessionId}`);
  return { removedDirs, removedCaches, removedPaths: removedDirs + removedCaches };
}

async function deleteOneSession(ctx, sessionId, home, options) {
  const existedBefore = (await findSessionDirs(sessionId, home)).length > 0
    || (await findSessionCaches(sessionId, home)).length > 0;
  await quiesceAgent(ctx, sessionId, options);
  const { flushed, detached } = await flushAndDetach(ctx, sessionId);
  // 写租约守卫此前只 await 不取结果，等于从未真正参与决策；这里消费返回值：
  // 'free' 才是确认空闲，'unavailable' 表示宿主没提供该服务（旧环境），照旧继续。
  const writerState = await assertNoActiveWriter(ctx, sessionId, options);
  const files = await retireSessionFiles(sessionId, home);
  const persistence = getOptionalService(ctx, 'sessionPersistence');
  if (persistence && typeof persistence.stat === 'function') {
    const after = await persistence.stat(sessionId).catch(() => undefined);
    if (after) throw new Error(`会话删除后仍被持久化服务识别：${sessionId}`);
  }
  const workspaceDetached = await detachFromWorkspace(ctx, sessionId);
  const missing = !existedBefore && !flushed && !detached && !workspaceDetached && files.removedPaths === 0;
  return { missing, flushed, detached, workspaceDetached, writerState, ...files };
}

/**
 * 永久删除一组 DSH 会话及其 subagent 后代；不会删除 fork 或其他卡片仍引用的会话。
 * 任一目标失败时抛错并保留卡片，调用方应把错误展示给用户后允许重试。
 *
 * @param {object} ctx 插件上下文
 * @param {string[]} sessionIds 要删除的会话 ID 列表
 * @param {object} [options]
 * @param {string} [options.home] 覆盖 DSH_HOME（默认取进程环境或 ~/.dsh）
 * @param {Iterable<string>} [options.protectedSessionIds] 其他卡片仍引用的会话 ID，不删除
 */
export async function deleteDshSessions(ctx, sessionIds, options = {}) {
  const home = typeof options.home === 'string' && options.home.trim() ? options.home.trim() : dshHomeDir();
  const input = Array.isArray(sessionIds) ? sessionIds : [];
  const requested = [];
  const seenBare = new Set();
  for (const raw of input) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const id = raw.trim();
    if (!SESSION_ID_RE.test(id)) throw new Error(`不支持的会话 ID：${id}`);
    const bare = bareSessionId(id);
    if (seenBare.has(bare)) continue;
    seenBare.add(bare);
    requested.push(id);
  }
  if (requested.length === 0) {
    return { deleted: [], missing: [], skipped: [], removedDirs: 0, removedCaches: 0, removedPaths: 0 };
  }
  const protectedBare = new Set(
    [...(options.protectedSessionIds || [])]
      .filter(id => typeof id === 'string' && id.length > 0)
      .map(bareSessionId),
  );
  const headers = await listSessionHeaders(ctx);
  const roots = requested.filter(id => !protectedBare.has(bareSessionId(id)));
  const descendants = collectSubagentDescendants(headers, roots);
  const targets = [];
  const queuedBare = new Set();
  for (const id of [...requested, ...descendants]) {
    const bare = bareSessionId(id);
    if (queuedBare.has(bare)) continue;
    queuedBare.add(bare);
    targets.push(id);
  }
  const skipped = [];
  const toDelete = [];
  for (const id of targets) {
    if (protectedBare.has(bareSessionId(id))) skipped.push(id);
    else toDelete.push(id);
  }
  const deleted = [];
  const missing = [];
  const errors = [];
  // 记录每个会话的写租约结论，调用方据此判断本次删除是否经过互斥确认。
  const writerStates = {};
  let removedDirs = 0;
  let removedCaches = 0;
  let removedPaths = 0;
  for (const id of toDelete) {
    try {
      const result = await deleteOneSession(ctx, id, home, options);
      if (result.missing) missing.push(id);
      else deleted.push(id);
      if (typeof result.writerState === 'string') writerStates[id] = result.writerState;
      removedDirs += result.removedDirs;
      removedCaches += result.removedCaches;
      removedPaths += result.removedPaths;
    } catch (error) {
      errors.push(`${id}：${errorText(error)}`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`删除关联会话失败：${errors.join('；')}`);
  }
  return { deleted, missing, skipped, removedDirs, removedCaches, removedPaths, writerStates };
}
