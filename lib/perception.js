/**
 * 跨会话任务感知器：
 * - 监听会话事件（turn/start、turn/end），维护关联会话的实时运行状态；
 * - 回合正常结束后读取会话日志，由辅助模型判断任务是否完成，并原子地更新卡片勾选；
 * - 支持把现有会话纳入感知（importSession）以及列出未关联的现有会话（listExistingSessions）；
 * - 插件启动时 reconcile 一次，补偿插件未运行期间完成的回合。
 */
import { randomUUID } from 'node:crypto';
import { MAX_REQUIREMENT_CHARS, MAX_TITLE_CHARS, deriveTitle } from './store.js';
import { analyzeSessionEvents, extractHumanPrompts, lastExplicitTaskAction, verifyJudgeEvidence } from './judge.js';
import { errorMessage } from './json-util.js';

const JUDGED_STATUSES = new Set(['complete', 'incomplete', 'uncertain']);
export const EXISTING_SESSIONS_PAGE_SIZE = 10;
const MAX_SESSION_SEARCH_CHARS = 100;
// 实时状态只服务界面展示，按最近写入保留有限会话，避免长期运行累积所有无关会话。
const MAX_LIVE_SESSIONS = 500;

export class SessionPerceptor {
  #store;
  #readSession;
  #readTitle;
  #readTitles;
  #pageSize;
  #readCachedProjection;
  #listSessions;
  #isArchived;
  #judge;
  #now;
  #warn;
  #chains = new Map();
  #live = new Map();
  #disposed = false;

  constructor({
    store,
    readSession,
    readTitle,
    readTitles,
    pageSize,
    readCachedProjection,
    listSessions,
    isArchived,
    judge,
    now = () => Date.now(),
    warn,
  } = {}) {
    if (!store) throw new Error('SessionPerceptor 需要 store');
    this.#store = store;
    this.#readSession = readSession;
    this.#readTitle = readTitle;
    this.#readTitles = readTitles;
    this.#pageSize = typeof pageSize === 'function' ? pageSize : () => EXISTING_SESSIONS_PAGE_SIZE;
    this.#readCachedProjection = readCachedProjection;
    this.#listSessions = listSessions;
    this.#isArchived = isArchived;
    this.#judge = judge;
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#warn = typeof warn === 'function' ? warn : () => {};
  }

  dispose() {
    this.#disposed = true;
    this.#live.clear();
  }

  #safeWarn(message) {
    try {
      this.#warn(message);
    } catch {
      // 日志失败不影响感知主流程。
    }
  }

  /** 写入一条有限容量的实时会话状态；重复写入会移到最新位置，超过上限淘汰最旧条目。 */
  #rememberLive(sessionId, state) {
    this.#live.delete(sessionId);
    this.#live.set(sessionId, state);
    while (this.#live.size > MAX_LIVE_SESSIONS) {
      const oldest = this.#live.keys().next().value;
      if (oldest === undefined) break;
      this.#live.delete(oldest);
    }
  }

  /** 读取宿主工作区注册表的归档状态；无法判断时按未归档处理并记录告警。 */
  #isArchivedSession(sessionId) {
    if (typeof this.#isArchived !== 'function') return false;
    try {
      return this.#isArchived(sessionId) === true;
    } catch (error) {
      this.#safeWarn(`reading archived state failed: ${errorMessage(error)}`);
      return false;
    }
  }

  /** 同一张卡片的评估串行执行，避免同一轮被并发判断多次。 */
  #enqueue(cardId, task) {
    const previous = this.#chains.get(cardId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(() => undefined, () => undefined);
    this.#chains.set(cardId, tail);
    tail.then(() => {
      if (this.#chains.get(cardId) === tail) this.#chains.delete(cardId);
    });
    return run;
  }

  #isEligible(card, sessionId) {
    if (!card || card.id === undefined) return false;
    const sessions = Array.isArray(card.sessions) ? card.sessions : [];
    if (sessions.length === 0 || sessions[sessions.length - 1] !== sessionId) return false;
    if (typeof card.requirement !== 'string' || card.requirement.trim().length === 0) return false;
    // 归档表示不再跟踪该卡片：不读取会话日志、不调用判定模型、不更新 autoCheck/验收。
    if (card.archived === true) return false;
    // 人工终审签署即冻结完成状态，不再对该已完成的卡片发起自动判断。
    if (card.reworkPending || card.requiresNewSession) return false;
    return !card.completed;
  }

  async #loadSnapshot(sessionId) {
    if (typeof this.#readSession !== 'function') throw new Error('当前 DSH 环境缺少会话读取能力');
    return this.#readSession(sessionId);
  }

  /**
   * 处理一条宿主会话事件。调用方可以 await 或 fire-and-forget。
   * 只有正常结束才触发判断；异常结束只收尾本次待复核的报验。
   */
  async onSessionEvent(session, event) {
    if (this.#disposed || !event || typeof event !== 'object') return undefined;
    const sessionId = session?.id ?? session?.header?.id ?? event?.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    const at = typeof event.time === 'number' ? event.time : this.#now();
    if (event.seq > 0 && this.#live.get(sessionId)?.seq > event.seq) return undefined;
    if (event.type === 'turn/start') {
      this.#rememberLive(sessionId, { phase: 'running', updatedAt: at, seq: event.seq ?? 0 });
      return undefined;
    }
    if (event.type !== 'turn/end') return undefined;
    const reason = event.data?.reason?.kind ?? 'unknown';
    this.#rememberLive(sessionId, {
      phase: reason === 'completed' ? 'idle' : 'failed',
      updatedAt: at,
      seq: event.seq ?? 0,
      lastEndReason: reason,
    });

    let cards;
    try {
      cards = await this.#store.list();
    } catch (error) {
      this.#safeWarn(`reading task cards failed: ${errorMessage(error)}`);
      return undefined;
    }
    const targets = cards.filter(card => this.#isEligible(card, sessionId)
      && (reason === 'completed' || card.autoCheck?.status === 'pending'));
    if (targets.length === 0) return undefined;
    const results = await Promise.allSettled(
      targets.map(card => this.#enqueue(card.id, () => reason === 'completed'
        ? this.runEvaluation(card.id, sessionId, { trigger: 'event' })
        : this.#handleInterruptedEnd(card, sessionId, event))),
    );
    for (const result of results) {
      if (result.status === 'rejected') this.#safeWarn(`automatic evaluation failed: ${errorMessage(result.reason)}`);
    }
    return undefined;
  }

  async #handleInterruptedEnd(card, sessionId, event) {
    if (this.#disposed || this.#isArchivedSession(sessionId)) return;
    // 监听可能晚于下一轮报验才启动。快照已有更新的回合时，旧事件无权结束它。
    let latest;
    try {
      const snapshot = await this.#loadSnapshot(sessionId);
      latest = snapshot?.events?.findLast(e => e?.type === 'turn/start' || e?.type === 'turn/end');
    } catch (error) {
      // 宿主可能在中断时已关闭日志，仍可依据实时结束事件收尾，绝不据此通过验收。
      this.#safeWarn(`reading interrupted session failed: ${errorMessage(error)}`);
    }
    const seq = event.seq ?? 0;
    if (latest && (latest.seq > seq || (latest.seq === seq &&
      (latest.type === 'turn/start' || latest.data?.reason?.kind === 'completed')))) return;
    return this.#skipInterrupted(card, sessionId, seq);
  }

  #skipInterrupted(card, sessionId, seq) {
    if (this.#disposed || this.#isArchivedSession(sessionId)) return card;
    const live = this.#live.get(sessionId);
    if (live?.seq > seq || (live?.phase === 'running' && !seq)) return card;
    return this.#store.applyAutoCheck(card.id, {
      sessionId, seq, expectedRevision: card.revision, status: 'skipped', interrupted: true,
      summary: card.autoCheck.summary,
      reason: '本次执行已中断，提交的成果尚未核实。请在原会话继续验证并重新报验，或检查成品后人工确认。',
    });
  }

  /**
   * 评估一张卡片的最新关联会话（应已由 #enqueue 包住或直接 await）。
   * 只读取会话、调用辅助模型并写回感知状态；会话运行中、回合未正常结束或旧会话时不会勾选。
   */
  async runEvaluation(cardId, sessionId, { trigger = 'event', snapshot = null } = {}) {
    if (this.#disposed) return null;
    const card = await this.#store.get(cardId);
    if (!card || !this.#isEligible(card, sessionId)) return card;
    // 归档会话不再读取：即使事件、补偿或导入与归档并发，也不会打开它的日志或调用判断器。
    if (this.#isArchivedSession(sessionId)) return card;

    const snap = snapshot ?? await this.#loadSnapshot(sessionId);
    if (this.#disposed) return null;
    const events = Array.isArray(snap?.events) ? snap.events : [];
    const analysis = analyzeSessionEvents(events);
    const expectedRevision = card.revision;

    if (analysis.inProgress) {
      this.#rememberLive(sessionId, { phase: 'running', updatedAt: this.#now(), seq: analysis.lastSeq });
      if (trigger === 'import') {
        return this.#store.applyAutoCheck(cardId, {
          sessionId,
          expectedRevision,
          seq: analysis.lastSeq,
          status: 'waiting',
          reason: '会话仍在运行，等待回合结束后自动判断。',
        });
      }
      return card;
    }
    if (!analysis.lastTurnEnd) {
      if (trigger === 'import') {
        return this.#store.applyAutoCheck(cardId, {
          sessionId,
          expectedRevision,
          seq: analysis.lastSeq,
          status: 'skipped',
          reason: '这个会话还没有已结束的回合。',
        });
      }
      return card;
    }
    if (analysis.lastTurnEnd.reason !== 'completed') {
      if (card.autoCheck?.status === 'pending') {
        return this.#skipInterrupted(card, sessionId, analysis.lastTurnEnd.seq);
      }
      if (trigger === 'import') {
        return this.#store.applyAutoCheck(cardId, {
          sessionId,
          expectedRevision,
          seq: analysis.lastTurnEnd.seq,
          status: 'skipped',
          reason: `最近回合未正常完成（${analysis.lastTurnEnd.reason}）。`,
        });
      }
      return card;
    }

    const endSeq = analysis.lastTurnEnd.seq;
    if (
      card.autoCheck
      && card.autoCheck.sessionId === sessionId
      && card.autoCheck.seq === endSeq
      && JUDGED_STATUSES.has(card.autoCheck.status)
    ) {
      return card;
    }

    const explicit = lastExplicitTaskAction(analysis.lastTurnExplicitActions, card.id);
    if (explicit?.action === 'reject') {
      if (trigger === 'import') {
        return this.#store.applyAutoCheck(cardId, {
          sessionId,
          expectedRevision,
          seq: endSeq,
          status: 'skipped',
          reason: '执行者已通过 makeit reject 记录未通过。',
        });
      }
      return card;
    }

    const evaluationId = randomUUID();
    const evaluating = await this.#store.applyAutoCheck(cardId, {
      sessionId, seq: endSeq, status: 'evaluating', evaluationId, expectedRevision,
    });
    if (evaluating.autoCheck?.evaluationId !== evaluationId) return evaluating;
    let verdict;
    try {
      if (typeof this.#judge !== 'function') throw new Error('未配置自动完成判断器');
      const reviewCard = card.autoCheck?.status === 'pending'
        ? { ...evaluating, autoCheck: card.autoCheck } : evaluating;
      verdict = await this.#judge({ card: reviewCard, analysis, events, sessionId, trigger });
      if (JUDGED_STATUSES.has(verdict?.status)) {
        verdict = verifyJudgeEvidence(reviewCard, analysis, verdict);
      } else if (!['waiting', 'skipped', 'error'].includes(verdict?.status)) {
        throw new Error('自动完成判断器没有返回有效结果');
      }
    } catch (error) {
      if (this.#disposed) return null;
      return this.#store.applyAutoCheck(cardId, {
        sessionId,
        evaluationId,
        seq: endSeq,
        status: 'error',
        reason: errorMessage(error),
      });
    }
    if (this.#disposed) return null;
    return this.#store.applyAutoCheck(cardId, {
      sessionId,
      evaluationId,
      seq: endSeq,
      status: verdict.status,
      reason: verdict.reason ?? '',
      summary: verdict.summary ?? '',
      model: verdict.model ?? '',
      acceptance: verdict.acceptance ?? [],
    });
  }

  /** 插件启动后补偿评估：处理插件未运行期间已结束但未判断的回合。 */
  async reconcile() {
    if (this.#disposed) return;
    let cards;
    try {
      cards = await this.#store.list();
    } catch (error) {
      this.#safeWarn(`reconcile failed to list cards: ${errorMessage(error)}`);
      return;
    }
    const tasks = [];
    for (const card of cards) {
      const sessions = Array.isArray(card.sessions) ? card.sessions : [];
      const sessionId = sessions[sessions.length - 1];
      if (!sessionId) continue;
      if (card.completed || card.archived === true) continue;
      if (this.#isArchivedSession(sessionId)) continue;
      tasks.push(this.#enqueue(card.id, () => this.runEvaluation(card.id, sessionId, { trigger: 'reconcile' })));
    }
    const results = await Promise.allSettled(tasks);
    for (const result of results) {
      if (result.status === 'rejected') this.#safeWarn(`reconcile evaluation failed: ${errorMessage(result.reason)}`);
    }
  }

  /**
   * 把一个现有会话纳入任务卡片：取首条用户消息作为原始需求，关联会话并立即判断当前完成度。
   * 运行中的会话保持未勾选并记录 waiting，后续由 turn/end 事件触发自动判断。
   */
  async importSession(sessionId) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!id) throw new Error('会话 ID 不能为空');
    if (this.#isArchivedSession(id)) throw new Error('已归档的会话不会被读取，也不能纳入任务卡片');
    const existing = await this.#store.list({ includeDeleted: true });
    const already = existing.find(card => Array.isArray(card.sessions) && card.sessions.includes(id));
    if (already) {
      const where = typeof already.deletedAt === 'number' ? '回收站中的' : '';
      throw new Error(`该会话已经关联${where}任务卡片：${already.title}（${already.id}）${where ? '，请先恢复该卡片' : ''}`);
    }

    const snapshot = await this.#loadSnapshot(id);
    const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
    const prompts = extractHumanPrompts(events);
    if (prompts.length === 0) throw new Error('这个会话里没有找到可识别的用户任务消息');
    let requirement = prompts[0].text.trim();
    if (requirement.length === 0) throw new Error('这个会话的用户任务内容为空');
    if (requirement.length > MAX_REQUIREMENT_CHARS) requirement = requirement.slice(0, MAX_REQUIREMENT_CHARS);

    let title = '';
    if (typeof this.#readTitle === 'function') {
      try {
        const titleSnapshot = await this.#readTitle(id);
        if (typeof titleSnapshot?.title === 'string') title = titleSnapshot.title.trim().slice(0, MAX_TITLE_CHARS);
      } catch (error) {
        this.#safeWarn(`reading session title failed: ${errorMessage(error)}`);
      }
    }
    if (!title) title = deriveTitle(requirement);

    // 创建卡片与关联会话在同一次仓库写入内完成，避免两个并发导入各自创建一张卡片。
    const created = await this.#store.create({
      title,
      requirement,
      originalRequirement: requirement,
      clarified: false,
      sessionId: id,
    });
    const analysis = analyzeSessionEvents(events);
    if (analysis.inProgress) this.#rememberLive(id, { phase: 'running', updatedAt: this.#now(), seq: analysis.lastSeq });
    const card = await this.#enqueue(created.id, () => this.runEvaluation(created.id, id, { trigger: 'import', snapshot }));
    return card ?? await this.#store.get(created.id);
  }

  /** 当前每页条数；设置缺失或超出合理范围时退回默认值 10。 */
  #pageSizeValue() {
    let value;
    try {
      value = Number(this.#pageSize());
    } catch {
      value = NaN;
    }
    return Number.isInteger(value) && value >= 1 && value <= 100 ? value : EXISTING_SESSIONS_PAGE_SIZE;
  }

  /**
   * 分页列出尚未关联的现有普通会话（新到旧）供 UI 一键纳入感知：
   * - 先仅用 header 过滤：非子代理/侧边会话、未关联、未归档；归档会话不会读取标题；
   * - 优先读取宿主零 I/O 的标题投影缓存（readCachedProjection 返回 undefined=未命中、null=无标题、字符串=标题），
   *   仅对缓存未命中的剩余候选批量折叠日志标题；跳过无标题会话（标题服务完全不可用时保留兜底标题）；
   * - query 不区分大小写匹配标题、工作目录或会话 ID；
   * - 每页条数来自 pageSize 设置（默认 10），页码越界时夹回有效范围。
   */
  async listExistingSessions({ page = 1, query = '' } = {}) {
    const normalizedQuery = typeof query === 'string' ? query.trim().slice(0, MAX_SESSION_SEARCH_CHARS) : '';
    const requestedPage = Number.isFinite(Number(page)) ? Math.max(1, Math.floor(Number(page))) : 1;
    const pageSize = this.#pageSizeValue();
    const emptyPage = {
      sessions: [],
      total: 0,
      page: 1,
      pageSize,
      totalPages: 1,
      query: normalizedQuery,
    };
    if (typeof this.#listSessions !== 'function') return emptyPage;
    const records = await this.#listSessions();
    if (!Array.isArray(records)) return emptyPage;
    const cards = await this.#store.list({ includeDeleted: true });
    const linked = new Set(cards.flatMap(card => (Array.isArray(card.sessions) ? card.sessions : [])));
    const candidates = [];
    for (const record of records) {
      const header = record?.header;
      if (!header || typeof header.id !== 'string' || header.id.length === 0) continue;
      if (header.origin === 'subagent' || header.origin === 'side') continue;
      if (linked.has(header.id)) continue;
      if (this.#isArchivedSession(header.id)) continue;
      candidates.push(record);
    }
    if (candidates.length === 0) return emptyPage;

    const titles = new Map();
    const untitled = new Set();
    const uncached = [];
    if (typeof this.#readCachedProjection === 'function') {
      for (const record of candidates) {
        let cached;
        try {
          cached = this.#readCachedProjection(record.header);
        } catch {
          cached = undefined;
        }
        if (cached === undefined) {
          uncached.push(record);
          continue;
        }
        const title = typeof cached === 'string' ? cached.trim() : '';
        if (title) titles.set(record.header.id, title);
        else untitled.add(record.header.id);
      }
    } else {
      uncached.push(...candidates);
    }

    let titleLookupWorked = false;
    if (uncached.length > 0 && typeof this.#readTitles === 'function') {
      try {
        const results = await this.#readTitles(uncached.map(record => record.header.id));
        if (Array.isArray(results)) {
          titleLookupWorked = true;
          for (const result of results) {
            if (result?.status === 'fulfilled' && typeof result.value?.title?.title === 'string') {
              const title = result.value.title.title.trim();
              if (title.length > 0) titles.set(result.sessionId, title);
            }
          }
        }
      } catch (error) {
        this.#safeWarn(`reading session titles failed: ${errorMessage(error)}`);
      }
    }

    const items = [];
    for (const record of candidates) {
      const id = record.header.id;
      if (untitled.has(id)) continue;
      let title = titles.get(id) ?? '';
      if (!title) {
        if (titleLookupWorked) continue;
        title = `未命名会话 ${id.slice(0, 8)}`;
      }
      const live = this.#live.get(id);
      items.push({
        sessionId: id,
        title: title.slice(0, MAX_TITLE_CHARS),
        cwd: typeof record.header.cwd === 'string' ? record.header.cwd : '',
        createdAt: typeof record.header.createdAt === 'number' ? record.header.createdAt : 0,
        live: record.live === true || Boolean(live),
        ...(live?.phase ? { phase: live.phase } : {}),
      });
    }
    const needle = normalizedQuery.toLowerCase();
    const matched = needle.length === 0
      ? items
      : items.filter(item => (
          item.title.toLowerCase().includes(needle)
          || item.cwd.toLowerCase().includes(needle)
          || item.sessionId.toLowerCase().includes(needle)
        ));
    const total = matched.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(requestedPage, totalPages);
    const start = (currentPage - 1) * pageSize;
    return {
      sessions: matched.slice(start, start + pageSize),
      total,
      page: currentPage,
      pageSize,
      totalPages,
      query: normalizedQuery,
    };
  }

  /** 给列表响应附加内存中的实时会话相位（running/idle/failed）；不写盘。 */
  decorateCards(cards) {
    return (Array.isArray(cards) ? cards : []).map(card => {
      const sessions = Array.isArray(card.sessions) ? card.sessions : [];
      const latest = sessions[sessions.length - 1];
      const live = latest ? this.#live.get(latest) : undefined;
      return {
        ...card,
        observation: live
          ? { phase: live.phase, updatedAt: live.updatedAt ?? 0, seq: live.seq ?? 0 }
          : null,
      };
    });
  }
}
