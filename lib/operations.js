/**
 * 任务卡片业务操作：面板 HTTP API 与 Agent 工具共用同一套实现。
 */
import {
  MAX_FEEDBACK_CHARS,
  MAX_REQUIREMENT_CHARS,
  MAX_SUMMARY_CHARS,
  MAX_TITLE_CHARS,
  buildInitialPrompt,
  buildRevisionPrompt,
  cleanText,
  normalizeClarifyStats,
  normalizeNotDoing,
  normalizeReworkCategoryCounts,
} from './store.js';
import { taskCardLockPath, withFileLock } from './file-lock.js';
import { selectPromptRules } from './evolution.js';
import { buildPromptTokenMetadata, createUsageTracker, normalizePromptTokenMetadata } from './token-count.js';
import { normalizeRetroNote, parseRetroResponse } from './retro.js';

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 把任务卡片投影成给 Agent 的精简结构。 */
export function publicCard(card) {
  return {
    id: card.id,
    title: card.title,
    requirement: card.requirement,
    completed: card.completed === true,
    machineVerified: card.machineVerified === true,
    humanApproved: card.humanApproved === true,
    overridden: card.completed === true && card.machineVerified !== true,
    rejectedCount: card.rejectedCount ?? 0,
    priority: card.priority ?? 'normal',
    dueDate: card.dueDate ?? '',
    archived: card.archived === true,
    launchTarget: card.launchTarget === 'subagent' ? 'subagent' : 'session',
    workspaceId: typeof card.workspaceId === 'string' && card.workspaceId ? card.workspaceId : 'auto',
    agentPreset: typeof card.agentPreset === 'string' ? card.agentPreset : '',
    permissionPreset: typeof card.permissionPreset === 'string' ? card.permissionPreset : '',
    sessionModelProvider: typeof card.sessionModelProvider === 'string' ? card.sessionModelProvider : '',
    sessionModelName: typeof card.sessionModelName === 'string' ? card.sessionModelName : '',
    parentSessionId: typeof card.parentSessionId === 'string' ? card.parentSessionId : '',
    parentId: typeof card.parentId === 'string' ? card.parentId : '',
    stepIndex: Number.isInteger(card.stepIndex) && card.stepIndex >= 0 ? card.stepIndex : 0,
    sessions: Array.isArray(card.sessions) ? card.sessions : [],
    research: card.research ?? null,
    notDoing: normalizeNotDoing(card.notDoing),
    clarifyStats: normalizeClarifyStats(card.clarifyStats),
    reworkBrief: card.reworkBrief ?? null,
    reworkCategoryCounts: normalizeReworkCategoryCounts(card.reworkCategoryCounts),
    retroNote: normalizeRetroNote(card.retroNote),
    acceptanceItems: Array.isArray(card.acceptanceItems) ? card.acceptanceItems : [],
    // 技能与执行模式：编辑卡片时要能读回已选项，否则表单会显示成空。
    skills: Array.isArray(card.skills) ? card.skills : [],
    directiveMode: typeof card.directiveMode === 'string' ? card.directiveMode : 'none',
    directiveText: typeof card.directiveText === 'string' ? card.directiveText : '',
    directiveStatus: typeof card.directiveStatus === 'string' ? card.directiveStatus : '',
    attachments: card.attachments && typeof card.attachments === 'object' ? card.attachments : null,
    workJobId: typeof card.workJobId === 'string' ? card.workJobId : '',
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    completedAt: typeof card.completedAt === 'number' ? card.completedAt : null,
    ...(card.completed === true && card.completionSummary ? { completionSummary: card.completionSummary } : {}),
    ...(card.lastFeedback ? { lastFeedback: card.lastFeedback } : {}),
    ...(normalizePromptTokenMetadata(card.lastPromptTokenMetadata) ? { lastPromptTokenMetadata: normalizePromptTokenMetadata(card.lastPromptTokenMetadata) } : {}),
  };
}

/** 轻度投影自动感知结果：列表摘要只携带判定展示所需的小字段。 */
function compactAutoCheck(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    status: typeof value.status === 'string' ? value.status : '',
    at: Number.isFinite(value.at) ? value.at : 0,
    ...(typeof value.sessionId === 'string' && value.sessionId ? { sessionId: value.sessionId } : {}),
    ...(Number.isInteger(value.seq) ? { seq: value.seq } : {}),
    ...(typeof value.reason === 'string' && value.reason ? { reason: value.reason } : {}),
    ...(typeof value.summary === 'string' && value.summary ? { summary: value.summary } : {}),
    ...(typeof value.model === 'string' && value.model ? { model: value.model } : {}),
  };
}

/** 轻量列表投影：只保留列表、搜索与详情懒加载所需的索引字段，不携带重内容。 */
export function listCard(card) {
  const research = card.research && typeof card.research === 'object' ? card.research : null;
  const brief = card.reworkBrief && typeof card.reworkBrief === 'object' ? card.reworkBrief : null;
  const acceptanceItems = Array.isArray(card.acceptanceItems) ? card.acceptanceItems : [];
  return {
    id: card.id,
    title: card.title,
    requirement: card.requirement,
    completed: card.completed === true,
    machineVerified: card.machineVerified === true,
    humanApproved: card.humanApproved === true,
    overridden: card.completed === true && card.machineVerified !== true,
    rejectedCount: Number.isInteger(card.rejectedCount) ? card.rejectedCount : 0,
    priority: card.priority ?? 'normal',
    dueDate: card.dueDate ?? '',
    archived: card.archived === true,
    launchTarget: card.launchTarget === 'subagent' ? 'subagent' : 'session',
    workspaceId: typeof card.workspaceId === 'string' && card.workspaceId ? card.workspaceId : 'auto',
    agentPreset: typeof card.agentPreset === 'string' ? card.agentPreset : '',
    permissionPreset: typeof card.permissionPreset === 'string' ? card.permissionPreset : '',
    sessionModelProvider: typeof card.sessionModelProvider === 'string' ? card.sessionModelProvider : '',
    sessionModelName: typeof card.sessionModelName === 'string' ? card.sessionModelName : '',
    parentSessionId: typeof card.parentSessionId === 'string' ? card.parentSessionId : '',
    parentId: typeof card.parentId === 'string' ? card.parentId : '',
    stepIndex: Number.isInteger(card.stepIndex) && card.stepIndex >= 0 ? card.stepIndex : 0,
    sessions: Array.isArray(card.sessions) ? card.sessions : [],
    completionSummary: typeof card.completionSummary === 'string' ? card.completionSummary : '',
    completionSource: typeof card.completionSource === 'string' ? card.completionSource : '',
    lastFeedback: typeof card.lastFeedback === 'string' ? card.lastFeedback : '',
    ...(normalizePromptTokenMetadata(card.lastPromptTokenMetadata) ? { lastPromptTokenMetadata: normalizePromptTokenMetadata(card.lastPromptTokenMetadata) } : {}),
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    revision: Number.isInteger(card.revision) && card.revision >= 1 ? card.revision : 1,
    deletedAt: typeof card.deletedAt === 'number' ? card.deletedAt : null,
    completedAt: typeof card.completedAt === 'number' ? card.completedAt : null,
    // 列表摘要也带上技能、模式与明确不做，卡片上可以直接显示本次用了什么。
    skills: Array.isArray(card.skills) ? card.skills : [],
    notDoing: normalizeNotDoing(card.notDoing),
    clarifyStats: normalizeClarifyStats(card.clarifyStats),
    directiveMode: typeof card.directiveMode === 'string' ? card.directiveMode : 'none',
    directiveStatus: typeof card.directiveStatus === 'string' ? card.directiveStatus : '',
    attachments: card.attachments && typeof card.attachments === 'object' ? {
      counts: card.attachments.counts || {},
      itemCount: Array.isArray(card.attachments.items) ? card.attachments.items.length : 0,
      items: (Array.isArray(card.attachments.items) ? card.attachments.items : []).slice(0, 30).map(item => ({
        name: item.name, kind: item.kind, size: item.size, status: item.status, reason: item.reason || '', summary: item.summary || '',
      })),
    } : null,
    workJobId: typeof card.workJobId === 'string' ? card.workJobId : '',
    observation: card.observation && typeof card.observation === 'object' ? card.observation : null,
    autoCheck: compactAutoCheck(card.autoCheck),
    research: research ? {
      status: research.status,
      at: Number.isFinite(research.at) ? research.at : 0,
      ...(typeof research.reason === 'string' && research.reason ? { reason: research.reason } : {}),
      sourceCount: Array.isArray(research.sources) ? research.sources.length : 0,
    } : null,
    reworkBrief: brief ? {
      issueCount: Array.isArray(brief.issues) ? brief.issues.length : 0,
    } : null,
    reworkCategoryCounts: normalizeReworkCategoryCounts(card.reworkCategoryCounts),
    retroNote: normalizeRetroNote(card.retroNote),
    acceptance: {
      total: acceptanceItems.length,
      checked: acceptanceItems.filter(item => item && item.humanChecked === true).length,
    },
  };
}

export class TaskCardOperations {
  #busy = new Set();
  #lockWaitMs;
  #lockStaleMs;
  #lockPollMs;
  #discardSession;
  #deleteSessions;
  #generateReworkBrief;
  #generateRetroNote;
  #resolvePromptRoute;
  #evolution;

  /**
   * @param {object} deps
   * @param {import('./store.js').TaskCardStore} deps.store 任务卡片仓库
   * @param {(args: {cardId: string, title: string, prompt: string, target: 'session' | 'subagent', sessionId?: string, workspaceId?: string, cwd?: string, agentPreset?: string, permissionPreset?: string}) => Promise<{sessionId: string}>} [deps.startSession] 新会话/子智能体启动器
   * @param {(sessionId: string, context?: object) => Promise<unknown>} [deps.stopSession] 启动前停止该卡片上一关联会话的回调
   * @param {(sessionId: string) => Promise<unknown>} [deps.discardSession] 清理已创建但未能关联到卡片的会话（停止并归档）；清理失败时回退为关联到卡片
   * @param {(args: {card: object, sessionIds: string[], protectedSessionIds: string[]}) => Promise<object>} [deps.deleteSessions] 永久删除卡片关联的 DSH 会话日志与缓存
   * @param {(args: {card: object, feedback: string, onUsage?: (usage: object | null) => void}) => Promise<object | null>} [deps.generateReworkBrief] 读取上一轮会话与模型，生成一次性返工单
   * @param {(args: {card: object, feedback?: string, trigger: 'approve' | 'revise' | 'reject', sessionId?: string}) => Promise<object | string | null>} [deps.generateRetroNote] 生成轻量回顾 { items: [{area, text}] } 或原始模型文本
   * @param {(card: object) => ({provider: string, model: string} | null) | Promise<{provider: string, model: string} | null>} [deps.resolvePromptRoute] 解析最终提示词实际要发送到的模型路由
   */
  constructor({ store, startSession, stopSession, discardSession, deleteSessions, generateReworkBrief, generateRetroNote, resolvePromptRoute, evolution = null, lockWaitMs = 120000, lockStaleMs = 300000, lockPollMs = 25 }) {
    this.store = store;
    this.startSession = startSession;
    this.stopSession = stopSession;
    this.#discardSession = typeof discardSession === 'function' ? discardSession : undefined;
    this.#deleteSessions = typeof deleteSessions === 'function' ? deleteSessions : undefined;
    this.#generateReworkBrief = typeof generateReworkBrief === 'function' ? generateReworkBrief : undefined;
    this.#generateRetroNote = typeof generateRetroNote === 'function' ? generateRetroNote : undefined;
    this.#resolvePromptRoute = typeof resolvePromptRoute === 'function' ? resolvePromptRoute : undefined;
    this.#evolution = evolution && typeof evolution === 'object' ? evolution : null;
    this.#lockWaitMs = Number.isFinite(lockWaitMs) ? Math.max(0, lockWaitMs) : 120000;
    this.#lockStaleMs = Number.isFinite(lockStaleMs) ? Math.max(1000, lockStaleMs) : 300000;
    this.#lockPollMs = Number.isFinite(lockPollMs) ? Math.max(1, Math.floor(lockPollMs)) : 25;
  }

  /** 列出所有任务卡片。 */
  async list({ includeDeleted = false } = {}) {
    return this.store.list({ includeDeleted });
  }

  async #assertSplitGates(card) {
    if (!card || typeof card.id !== 'string' || !card.id) return;
    const cards = await this.store.list({ includeDeleted: false });
    const children = cards.filter(item => item && item.id !== card.id && item.parentId === card.id);
    if (children.length > 0) {
      throw new Error(`这张卡已经拆成 ${children.length} 步，请从子卡按顺序做`);
    }
    const byId = new Map(cards.map(item => [item.id, item]));
    const seen = new Set();
    for (let step = card; step?.parentId; step = byId.get(step.parentId)) {
      if (seen.has(step.id)) throw new Error('任务卡片的父子关系存在循环，请检查拆分步骤');
      seen.add(step.id);
      const blocking = cards.filter(item => item.parentId === step.parentId
          && !item.archived && !item.completed && item.stepIndex < step.stepIndex)
        .sort((left, right) => left.stepIndex - right.stepIndex)[0];
      if (blocking) {
        throw new Error(`第 ${blocking.stepIndex} 步还没完成（${blocking.title}），先把前一步做完再开始这一步。`);
      }
      if (!byId.has(step.parentId)) throw new Error('父卡不存在或在回收站中，请先恢复父卡');
    }
  }

  async #activePromptRules(target) {
    try {
      if (!this.#evolution || typeof this.#evolution.listRules !== 'function') return [];
      return selectPromptRules(await this.#evolution.listRules(), target);
    } catch {
      return [];
    }
  }

  async #applyRetroNote(card, { feedback = '', trigger = 'approve', sessionId } = {}) {
    if (!this.#generateRetroNote || !card || typeof card.id !== 'string') return card;
    try {
      const generated = await this.#generateRetroNote({ card, feedback, trigger, sessionId });
      const parsed = typeof generated === 'string' ? parseRetroResponse(generated) : generated;
      const items = Array.isArray(parsed?.items) ? parsed.items : [];
      if (items.length === 0) return card;
      if (typeof this.store.setRetroNote !== 'function') return card;
      const updated = await this.store.setRetroNote(card.id, { at: Date.now(), items },
        trigger === 'approve' ? { approvalEventId: card.approvalEventId } : {});
      return updated || card;
    } catch {
      // 回顾属于增强信息，模型或写入失败不得阻塞提交/验收主流程。
      return card;
    }
  }

  async #acceptanceRules() {
    try {
      const rules = await this.#evolution?.listRules?.();
      return (Array.isArray(rules) ? rules : [])
        .filter(rule => rule && rule.status === 'active' && rule.enforce === 'acceptance')
        .sort((left, right) => String(left.id).localeCompare(String(right.id)))
        .map(rule => ({ id: rule.id, text: rule.text }));
    } catch {
      return [];
    }
  }

  async #recordRuleHits(ids) {
    for (const ruleId of ids ?? []) {
      try {
        await this.#evolution?.recordRuleHit?.(ruleId);
      } catch {
        // 命中统计失败不影响建卡或返工。
      }
    }
  }

  async #applyAcceptanceRules(cardId) {
    try {
      const active = await this.#acceptanceRules();
      if (active.length === 0) return this.requireCard(cardId);
      if (typeof this.store.applyAcceptanceRules !== 'function') return this.requireCard(cardId);
      const result = await this.store.applyAcceptanceRules(cardId, active);
      await this.#recordRuleHits(result.attachedRuleIds);
      return result.card;
    } catch {
      return this.requireCard(cardId);
    }
  }

  /** 读取单张任务卡片，不存在时抛错。 */
  async requireCard(id) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key) throw new Error('任务卡片 ID 不能为空');
    const card = await this.store.get(key);
    if (!card) throw new Error(`任务卡片不存在：${key}`);
    return card;
  }

  /** 读取单张卡片完整详情（活动卡片或回收站卡片），不走全量列表排序。 */
  async getDetail(id) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key) throw new Error('任务卡片 ID 不能为空');
    const card = typeof this.store.getAny === 'function'
      ? await this.store.getAny(key)
      : await this.store.get(key);
    if (!card) throw new Error(`任务卡片不存在：${key}`);
    return card;
  }

  async #launch(card, prompt, { workspaceId, cwd, sessionId: contextSessionId } = {}) {
    if (typeof this.startSession !== 'function') throw new Error('当前环境不支持自动新建会话');
    const target = card.launchTarget === 'subagent' ? 'subagent' : 'session';
    const previous = Array.isArray(card.sessions) && card.sessions.length > 0
      ? card.sessions[card.sessions.length - 1]
      : '';
    // 同一张卡片启动下一轮前，先停止上一轮仍运行的会话，避免一个任务同时跑两个会话。
    if (previous && typeof this.stopSession === 'function') {
      await this.stopSession(previous, { cardId: card.id, target });
    }
    const effectiveWorkspaceId = typeof workspaceId === 'string' && workspaceId.length > 0
      ? workspaceId
      : (typeof card.workspaceId === 'string' && card.workspaceId.length > 0 ? card.workspaceId : 'auto');
    const effectiveSessionId = target === 'subagent'
      ? (typeof card.parentSessionId === 'string' && card.parentSessionId.length > 0 ? card.parentSessionId : contextSessionId)
      : contextSessionId;
    const result = await this.startSession({
      cardId: card.id,
      title: card.title,
      prompt,
      target,
      ...(typeof effectiveSessionId === 'string' && effectiveSessionId.length > 0 ? { sessionId: effectiveSessionId } : {}),
      ...(target === 'session' ? { workspaceId: effectiveWorkspaceId } : {}),
      ...(typeof cwd === 'string' && cwd.length > 0 ? { cwd } : {}),
      ...(typeof card.agentPreset === 'string' && card.agentPreset.length > 0 ? { agentPreset: card.agentPreset } : {}),
      ...(typeof card.permissionPreset === 'string' && card.permissionPreset.length > 0 ? { permissionPreset: card.permissionPreset } : {}),
      ...(target === 'session' && typeof card.sessionModelProvider === 'string' && card.sessionModelProvider.length > 0
        && typeof card.sessionModelName === 'string' && card.sessionModelName.length > 0
        ? { modelProvider: card.sessionModelProvider, modelName: card.sessionModelName }
        : {}),
      // 只有具体会话能承载目标/计划模式；子智能体不传。
      ...(target === 'session' && (card.directiveMode === 'goal' || card.directiveMode === 'plan')
        ? {
            directiveMode: card.directiveMode,
            directiveText: String(card.directiveText || '').trim()
              || (card.directiveMode === 'goal' ? String(card.requirement || '').trim().slice(0, 2000) : ''),
          }
        : {}),
    });
    const sessionId = result?.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('新会话创建失败：未返回会话 ID');
    }
    // 记录执行模式是否真的进入了；失败时卡片会显示，避免静默降级。
    if ((card.directiveMode === 'goal' || card.directiveMode === 'plan')
      && result && result.directive && typeof result.directive === 'object') {
      const status = result.directive.ok === true ? 'ok' : 'failed';
      if (status !== card.directiveStatus) {
        try {
          await this.store.setDirectiveStatus(card.id, status);
        } catch {
          // 状态回写失败不影响会话本身，下一次 start 会重新尝试。
        }
      }
    }
    return sessionId;
  }

  /**
   * 同一张卡片的变更操作互斥执行：进程内 Set + 跨进程 O_EXCL 卡片锁。
   * 锁覆盖完整操作（含异步启动会话），已有操作在途时直接拒绝，避免多个 store/宿主实例并发启动。
   * 空的 ID 不在这里校验，交给原有业务校验给出明确错误。
   */
  async #exclusive(id, task, { waitMs = this.#lockWaitMs, requireUnchanged = false } = {}) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key) return task();
    if (this.#busy.has(key)) throw new Error('该任务卡片正在处理另一项操作，请稍后重试');
    this.#busy.add(key);
    try {
      // start/revise 在等待前记录版本；拿到锁后若卡片已被另一实例更新，则拒绝基于过期意图重复启动。
      const expected = requireUnchanged ? await this.store.get(key) : null;
      return await withFileLock(taskCardLockPath(this.store.file, key), async () => {
        if (requireUnchanged) {
          const latest = await this.store.get(key);
          if (latest?.revision !== expected?.revision) {
            throw new Error('该任务卡片已被另一项操作更新，请刷新后重试');
          }
        }
        return task();
      }, {
        waitMs,
        staleMs: this.#lockStaleMs,
        pollMs: this.#lockPollMs,
        busyMessage: '该任务卡片正在处理另一项操作，请稍后重试',
      });
    } finally {
      this.#busy.delete(key);
    }
  }

  /** 新建任务卡片；可选立即开启一个新会话执行首轮任务。 */
  async create({ title, requirement, originalRequirement, clarified, start = false, workspaceId, cwd, sessionId, launchTarget, agentPreset, permissionPreset, sessionModelProvider, sessionModelName, parentSessionId, parentId = '', stepIndex = 0, research, requirementAcceptance = [], notDoing = [], clarifyStats, skills = [], skillRecommendations = [], directiveMode = 'none', directiveText = '', attachments = null, workJobId = '', usageTracker } = {}) {
    const card = await this.store.create({
      title,
      requirement,
      originalRequirement,
      clarified,
      launchTarget,
      workspaceId,
      agentPreset,
      permissionPreset,
      sessionModelProvider,
      sessionModelName,
      parentSessionId,
      parentId,
      stepIndex,
      research,
      requirementAcceptance,
      notDoing,
      clarifyStats,
      skills,
      skillRecommendations,
      directiveMode,
      directiveText,
      attachments,
      workJobId,
    });
    if (this.#evolution) await this.#applyAcceptanceRules(card.id);
    if (!start) return { card: await this.requireCard(card.id), sessionId: null };
    const result = await this.start(card.id, {
      workspaceId,
      cwd,
      sessionId,
      ...(usageTracker ? { usageTracker } : {}),
    });
    return {
      card: result.card,
      sessionId: result.sessionId,
      ...(result.startError ? { startError: result.startError } : {}),
      ...(result.promptTokenMetadata ? { promptTokenMetadata: result.promptTokenMetadata } : {}),
    };
  }

  /** 与父卡启动及返工共享卡锁。重复确认等待首个事务结束后复用同一组子卡。 */
  async split(id, steps) {
    const key = cleanText(id, { field: '父卡 ID', max: 300, required: true });
    const rules = await this.#acceptanceRules();
    const result = await withFileLock(taskCardLockPath(this.store.file, key), () => this.store.split(key, steps, rules), {
      waitMs: this.#lockWaitMs,
      staleMs: this.#lockStaleMs,
      pollMs: this.#lockPollMs,
    });
    await this.#recordRuleHits(result.attachedRuleIds);
    return result.cards;
  }

  /** 编辑卡片内容与计划信息；全部字段通过同一互斥队列避免与其他操作交错。 */
  async update({ id, title, requirement, priority, dueDate, launchTarget, workspaceId, agentPreset, permissionPreset, sessionModelProvider, sessionModelName, parentSessionId } = {}) {
    return this.#exclusive(id, async () => ({
      card: await this.store.update(id, { title, requirement, priority, dueDate, launchTarget, workspaceId, agentPreset, permissionPreset, sessionModelProvider, sessionModelName, parentSessionId }),
    }));
  }

  /** 归档或恢复卡片；archived 必须是布尔值，避免缺字段被误当成恢复。 */
  async archive({ id, archived } = {}) {
    if (typeof archived !== 'boolean') throw new Error('archived 必须是布尔值');
    return this.#exclusive(id, async () => ({
      card: await this.store.archive(id, archived),
    }));
  }

  /** 删除卡片并返回被删除的记录。 */
  async delete({ id } = {}) {
    return this.#exclusive(id, async () => {
      const card = await this.store.delete(id);
      return { deleted: true, id: card.id, card, message: `已移入回收站：${card.title}` };
    });
  }

  /** 从回收站恢复卡片。 */
  async restoreDeleted({ id } = {}) {
    return this.#exclusive(id, async () => {
      const card = await this.store.restore(id);
      return { card, message: `已从回收站恢复：${card.title}` };
    });
  }

  /**
   * 永久删除回收站中的卡片（不可恢复）。
   * 若卡片有关联 DSH 会话，先删除会话日志/子智能体会话/缓存，成功后再移除卡片；
   * 会话删除失败时保留卡片，便于用户关闭占用会话后重试。
   */
  async purge({ id } = {}) {
    return this.#exclusive(id, async () => {
      const existing = typeof this.store.getAny === 'function' ? await this.store.getAny(id) : null;
      let sessionDeletion = null;
      if (existing && typeof existing.deletedAt === 'number' && this.#deleteSessions) {
        const sessions = Array.isArray(existing.sessions)
          ? [...new Set(existing.sessions.filter(sessionId => typeof sessionId === 'string' && sessionId.length > 0))]
          : [];
        if (sessions.length > 0) {
          const allCards = await this.store.list({ includeDeleted: true });
          const referencedByOthers = new Set();
          for (const other of allCards) {
            if (!other || other.id === existing.id) continue;
            for (const sessionId of Array.isArray(other.sessions) ? other.sessions : []) {
              if (typeof sessionId === 'string' && sessionId.length > 0) referencedByOthers.add(sessionId);
            }
          }
          const protectedSessionIds = sessions.filter(sessionId => referencedByOthers.has(sessionId));
          const deletableSessionIds = sessions.filter(sessionId => !referencedByOthers.has(sessionId));
          const result = deletableSessionIds.length > 0
            ? await this.#deleteSessions({
                card: existing,
                sessionIds: deletableSessionIds,
                protectedSessionIds,
              })
            : { deleted: [], missing: [], skipped: [], removedDirs: 0, removedCaches: 0, removedPaths: 0 };
          sessionDeletion = {
            ...result,
            skippedShared: protectedSessionIds,
            skipped: [...new Set([...(Array.isArray(result.skipped) ? result.skipped : []), ...protectedSessionIds])],
          };
        }
      }
      const card = await this.store.purge(id);
      const deletedSessions = Array.isArray(sessionDeletion?.deleted) ? sessionDeletion.deleted.length : 0;
      return {
        deleted: true,
        purged: true,
        id: card.id,
        card,
        ...(sessionDeletion ? { sessionDeletion } : {}),
        message: deletedSessions > 0
          ? `已永久删除卡片及其 ${deletedSessions} 个关联会话：${card.title}`
          : `已永久删除：${card.title}`,
      };
    });
  }

  /** 为未完成的卡片生成提示词并开启一个新会话；已有反馈时按返工提示词生成。 */
  async start(id, { workspaceId, cwd, sessionId, usageTracker } = {}) {
    return this.#exclusive(id, () => this.#start(id, {
      workspaceId,
      cwd,
      sessionId,
      ...(usageTracker ? { usageTracker } : {}),
    }), { requireUnchanged: true });
  }

  /**
   * 启动失败后的会话归属兜底：先停止并归档已创建但未成功关联的会话；
   * 若宿主没有清理能力或清理失败，则退而把该会话关联到卡片，绝不让它无人跟踪而丢失。
   * @returns {Promise<{kind: 'discarded' | 'attached' | 'orphan', card?: object, message: string}>}
   */
  async #cleanupOrAttach(card, prompt, sessionId, promptTokenMetadata) {
    const metadataField = promptTokenMetadata ? { promptTokenMetadata } : {};
    let cleanupError = null;
    if (this.#discardSession) {
      try {
        await this.#discardSession(sessionId);
        return { kind: 'discarded', message: `已停止并归档未关联的新会话 ${sessionId}` };
      } catch (error) {
        cleanupError = error;
      }
    } else {
      cleanupError = new Error('当前环境未提供会话清理能力');
    }
    try {
      const updated = await this.store.attachSession(card.id, { sessionId, prompt, ...metadataField });
      return {
        kind: 'attached',
        card: updated,
        message: `未能清理新会话 ${sessionId}（${errorMessage(cleanupError)}），已改为关联到任务卡片`,
      };
    } catch (attachError) {
      return {
        kind: 'orphan',
        message: `会话 ${sessionId} 既未能清理（${errorMessage(cleanupError)}）也未能关联（${errorMessage(attachError)}），请手动处理`,
      };
    }
  }

  /** 记录启动失败：保留本次生成的提示词，并把清理/补挂结果并入返回给用户的错误说明。 */
  async #failedLaunch(cardId, prompt, error, details = [], { clearReworkPending = true, promptTokenMetadata } = {}) {
    let message = errorMessage(error);
    if (details.length > 0) message = `${message}；${details.join('；')}`;
    try {
      await this.store.setLastPrompt(cardId, prompt, promptTokenMetadata);
    } catch (promptError) {
      message = `${message}；保存提示词失败：${errorMessage(promptError)}`;
    }
    if (clearReworkPending) {
      try {
        await this.store.clearReworkPending(cardId);
      } catch (pendingError) {
        message = `${message}；清除返工等待状态失败：${errorMessage(pendingError)}`;
      }
    }
    let updated;
    try {
      updated = await this.requireCard(cardId);
    } catch (cardError) {
      throw new Error(`${message}；读取任务卡片失败：${errorMessage(cardError)}`);
    }
    return {
      card: updated,
      prompt,
      sessionId: null,
      startError: message,
      ...(promptTokenMetadata ? { promptTokenMetadata } : {}),
    };
  }

  /** 启动或关联失败时，确保已经创建出来的会话要么被清理，要么被卡片跟踪，不留下孤儿。 */
  async #launchAndAttach(card, prompt, { workspaceId, cwd, sessionId: contextSessionId, promptTokenMetadata } = {}) {
    const metadataField = promptTokenMetadata ? { promptTokenMetadata } : {};
    let sessionId;
    try {
      sessionId = await this.#launch(card, prompt, { workspaceId, cwd, sessionId: contextSessionId });
    } catch (error) {
      const createdSessionId = typeof error?.createdSessionId === 'string'
        ? error.createdSessionId
        : (typeof error?.sessionId === 'string' ? error.sessionId : '');
      if (!createdSessionId) return this.#failedLaunch(card.id, prompt, error, [], metadataField);
      // 会话已经创建（可能已接收提示词）：优先补挂到卡片，让它可追踪、可停止，而不是先归档丢弃。
      try {
        await this.store.attachSession(card.id, { sessionId: createdSessionId, prompt, ...metadataField });
        return await this.#failedLaunch(card.id, prompt, error, [
          `已将会话 ${createdSessionId} 关联到任务卡片，可继续查看或停止它`,
        ], { clearReworkPending: false, ...metadataField });
      } catch (attachError) {
        const recovery = await this.#cleanupOrAttach(card, prompt, createdSessionId, promptTokenMetadata);
        return this.#failedLaunch(card.id, prompt, error, [
          `会话 ${createdSessionId} 关联失败（${errorMessage(attachError)}）`,
          recovery.message,
        ], { clearReworkPending: recovery.kind !== 'attached', ...metadataField });
      }
    }
    try {
      const updated = await this.store.attachSession(card.id, { sessionId, prompt, ...metadataField });
      return { card: updated, prompt, sessionId, ...metadataField };
    } catch (firstError) {
      // 数据锁短暂争用等瞬时失败先重试一次；仍然失败才回滚会话，避免误伤已经正常启动的会话。
      try {
        const updated = await this.store.attachSession(card.id, { sessionId, prompt, ...metadataField });
        return { card: updated, prompt, sessionId, ...metadataField };
      } catch (error) {
        const recovery = await this.#cleanupOrAttach(card, prompt, sessionId, promptTokenMetadata);
        if (recovery.kind === 'attached') {
          return { card: recovery.card, prompt, sessionId, ...metadataField };
        }
        return this.#failedLaunch(card.id, prompt, error, [recovery.message], metadataField);
      }
    }
  }

  /** 解析最终提示词要发送到的模型路由并生成独立计数元数据；任何失败都不影响提示词生成。 */
  async #promptTokenMetadata(prompt, card, usageTracker) {
    let route = null;
    try {
      // 卡片明确指定的会话模型优先；子智能体不接收卡片的会话模型，仍按默认路由解析。
      const cardModel = card && card.launchTarget !== 'subagent'
        && typeof card.sessionModelProvider === 'string' && card.sessionModelProvider.trim()
        && typeof card.sessionModelName === 'string' && card.sessionModelName.trim()
        ? { provider: card.sessionModelProvider.trim(), model: card.sessionModelName.trim() }
        : null;
      route = cardModel ?? (this.#resolvePromptRoute ? await this.#resolvePromptRoute(card) : null);
    } catch {
      route = null;
    }
    try {
      const built = await buildPromptTokenMetadata({
        prompt,
        provider: route && typeof route.provider === 'string' ? route.provider : '',
        model: route && typeof route.model === 'string' ? route.model : '',
        usageTracker,
      });
      return normalizePromptTokenMetadata(built.metadata) ?? { prompt_token_error: '分词计数失败', model_usage_error: '模型未返回 usage' };
    } catch {
      return { prompt_token_error: '分词计数失败', model_usage_error: '模型未返回 usage' };
    }
  }

  /** 在没有并发冲突的前提下生成提示词、启动会话并关联回卡片。 */
  async #start(id, { workspaceId, cwd, sessionId: contextSessionId, usageTracker } = {}) {
    const card = await this.requireCard(id);
    if (card.archived) throw new Error('已归档的任务卡片不能开始或返工；请先恢复归档');
    if (card.completed) throw new Error('任务已完成；如不满意请提交反馈取消勾选后再返工');
    await this.#assertSplitGates(card);
    const tracker = usageTracker ?? createUsageTracker();
    const prompt = card.lastFeedback
      ? buildRevisionPrompt(card, card.lastFeedback)
      : buildInitialPrompt(card);
    const promptTokenMetadata = await this.#promptTokenMetadata(prompt, card, tracker);
    return this.#launchAndAttach(card, prompt, { workspaceId, cwd, sessionId: contextSessionId, promptTokenMetadata });
  }

  /** Agent 调用：验收通过后勾选完成。旧会话在返工新会话开启后不能再次勾选。 */
  async complete({ id, summary, sessionId } = {}) {
    return this.#exclusive(id, () => this.#complete({ id, summary, sessionId }));
  }

  /** 在互斥保护下校验最新会话并写入完成结果。 */
  async #complete({ id, summary, sessionId } = {}) {
    const text = cleanText(summary, { field: '完成说明', max: MAX_SUMMARY_CHARS, required: true });
    const card = await this.requireCard(id);
    if (typeof sessionId === 'string' && sessionId.length > 0 && card.sessions.length > 0) {
      const latestSession = card.sessions[card.sessions.length - 1];
      if (latestSession !== sessionId) {
        throw new Error('该任务已开启返工新会话，请只在最新关联会话中验证并勾选完成。');
      }
    }
    const updated = await this.store.complete(id, { summary: text, sessionId, by: 'agent' });
    return { card: updated, message: `已记录 Agent 验收通过：${updated.title}（等待用户在面板勾选人工终审后才会变为完成）。完成说明：${updated.completionSummary}` };
  }

  /** 用户勾选最终确认：模型未验收时按人工覆写完成并留痕。 */
  async approve({ id, sessionId } = {}) {
    const { card, fresh } = await this.#exclusive(id, async () => {
      const previous = await this.requireCard(id);
      return { card: await this.store.approve(id), fresh: !previous.humanApproved };
    });
    // 签收已落盘且卡锁已释放。复盘由后台补充，不能阻塞撤签或返工。
    if (fresh) void this.#applyRetroNote(card, { trigger: 'approve', sessionId });
    return {
      card,
      message: card.overridden
        ? `模型/Agent 尚未验收，已由用户人工覆写完成：${card.title}`
        : `已通过人工终审：${card.title}`,
    };
  }

  /** 用户取消完成（不返工）：保留机器验收记录，可重新勾选确认。 */
  async unapprove({ id } = {}) {
    return this.#exclusive(id, async () => {
      const card = await this.store.unapprove(id);
      return { card, message: `已取消人工确认：${card.title}` };
    });
  }

  /** 用户逐条勾选/取消勾选验收点；不改完成状态机其它字段。 */
  async setAcceptance({ id, itemId, checked } = {}) {
    return this.#exclusive(id, async () => {
      const wantChecked = checked === true;
      const card = await this.store.setAcceptanceCheck(id, itemId, wantChecked);
      const item = (Array.isArray(card.acceptanceItems) ? card.acceptanceItems : [])
        .find(entry => entry.id === (typeof itemId === 'string' ? itemId.trim() : ''));
      const label = item ? item.text.slice(0, 40) : '';
      return {
        card,
        message: `${wantChecked ? '已确认验收点' : '已取消验收点'}：${label}`,
      };
    });
  }

  /** Agent 为某条验收点挂上可核对证据；支持对象入参与 (id, itemId, evidence) 位置入参。 */
  async setAcceptanceEvidence(idOrInput, itemId, evidence) {
    const input = idOrInput && typeof idOrInput === 'object' && !Array.isArray(idOrInput)
      ? idOrInput
      : { id: idOrInput, itemId, evidence };
    const { id, itemId: targetItemId, evidence: evidenceText } = input;
    return this.#exclusive(id, async () => {
      const card = await this.store.setAcceptanceEvidence(id, targetItemId, evidenceText, input.sessionId);
      const item = (Array.isArray(card.acceptanceItems) ? card.acceptanceItems : [])
        .find(entry => entry.id === (typeof targetItemId === 'string' ? targetItemId.trim() : ''));
      return {
        card,
        message: `已记录验收点证据：${item ? item.text.slice(0, 40) : String(targetItemId ?? '')}`,
      };
    });
  }

  /** Agent 调用：检查不通过时取消勾选并记录原因。 */
  async reject({ id, feedback, sessionId } = {}) {
    return this.#exclusive(id, () => this.#reject({ id, feedback, sessionId }));
  }

  /** 在互斥保护下取消勾选并记录未通过原因。 */
  async #reject({ id, feedback, sessionId } = {}) {
    const text = cleanText(feedback, { field: '未通过原因', max: MAX_FEEDBACK_CHARS, required: true });
    const updated = await this.store.reopen(id, { feedback: text, sessionId, by: 'agent' });
    const card = await this.#applyRetroNote(updated, { feedback: text, trigger: 'reject', sessionId });
    return { card, message: `已取消勾选并记录未通过原因：${text}` };
  }

  /**
   * 用户不满意 / 检查不通过：取消勾选 -> 依据原始需求与反馈生成新提示词 -> 新建会话并发送。
   * 新会话创建或发送失败时卡片保持未勾选，且保留生成好的提示词与失败原因。
   */
  async revise({ id, feedback, workspaceId, cwd, sessionId } = {}) {
    return this.#exclusive(id, () => this.#revise({ id, feedback, workspaceId, cwd, sessionId }), { requireUnchanged: true });
  }

  /** 在互斥保护下取消勾选、生成返工提示词并启动新会话。 */
  async #revise({ id, feedback, workspaceId, cwd, sessionId: contextSessionId } = {}) {
    const text = cleanText(feedback, { field: '不满意反馈', max: MAX_FEEDBACK_CHARS, required: true });
    const existing = await this.requireCard(id);
    await this.#assertSplitGates(existing);
    const priorAcceptance = (Array.isArray(existing.acceptanceItems) ? existing.acceptanceItems : []).map(item => ({
      text: item.text,
      source: item.source,
      humanChecked: item.humanChecked === true,
      machineVerdict: item.machineVerdict || '',
    }));
    const reopened = await this.store.reopen(id, { feedback: text, by: 'user', markReworkPending: true });
    const usageTracker = createUsageTracker();
    let cardForPrompt = reopened;
    if (this.#generateReworkBrief) {
      let brief = null;
      try {
        const rules = await this.#activePromptRules('rework');
        brief = await this.#generateReworkBrief({
          card: reopened,
          feedback: text,
          priorAcceptance,
          rules,
          onUsage: usage => usageTracker.record(usage),
        });
      } catch {
        brief = null;
      }
      if (brief) cardForPrompt = await this.store.setReworkBrief(reopened.id, brief);
    }
    if (this.#evolution) cardForPrompt = await this.#applyAcceptanceRules(cardForPrompt.id);
    const prompt = buildRevisionPrompt(cardForPrompt, text);
    const promptTokenMetadata = await this.#promptTokenMetadata(prompt, cardForPrompt, usageTracker);
    const result = await this.#launchAndAttach(cardForPrompt, prompt, {
      workspaceId,
      cwd,
      sessionId: contextSessionId,
      promptTokenMetadata,
    });
    if (!result || !result.card) return result;
    const card = await this.#applyRetroNote(result.card, {
      feedback: text,
      trigger: 'revise',
      sessionId: contextSessionId,
    });
    return { ...result, card };
  }
}

export { MAX_FEEDBACK_CHARS, MAX_REQUIREMENT_CHARS, MAX_SUMMARY_CHARS, MAX_TITLE_CHARS };
