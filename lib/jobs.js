/**
 * 多需求并发「做功课」后台作业队列（持久化到 <DSH_HOME>/makeit/work-jobs.json）：
 * - 每个点子对应一个独立 WorkJob，拥有自己的需求、语音转写草稿、附件处理清单、联网功课与澄清历史；
 * - 队列调度：同时处于 processing 的作业数不超过 maxConcurrentJobs（默认 3，可配），其余保持 queued 排队；
 * - 等待用户回答澄清问题（needs_clarification）或确认最终需求（review）时不占执行槽；
 * - 页面关闭/刷新不影响宿主进程内作业继续运行；重开页面通过 list/get 恢复全部进度与结果；
 * - 重启宿主时若发现上次仍处于 processing/queued 的作业，自动重置为 queued 重新排队执行。
 */
import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { dataLockPath, taskCardLockPath, withFileLock } from './file-lock.js';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  combineAnswersIntoRequirement,
  normalizeClarifyHistory,
  normalizeClarifyIntent,
  normalizeClarifyAssumptions,
} from './clarify.js';
import { cleanText, MAX_REQUIREMENT_CHARS, MAX_TITLE_CHARS } from './store.js';

export const WORK_JOB_ACTIVE_STATUSES = new Set(['queued', 'processing']);
export const WORK_JOB_VISIBLE_STATUSES = new Set(['queued', 'processing', 'needs_clarification', 'review', 'done', 'cancelled', 'error']);

function nowDefault() { return Date.now(); }

/** 按客户端同口径统计澄清轮数与题数：rounds=轮数，questions=各轮 questions 数组长度之和（兼容对象题与字符串题）。 */
function clarifyStatsFromHistory(history) {
  const rounds = Array.isArray(history) ? history.length : 0;
  let questions = 0;
  for (const round of Array.isArray(history) ? history : []) {
    if (round && typeof round === 'object' && Array.isArray(round.questions)) {
      questions += round.questions.length;
    }
  }
  return { rounds, questions };
}

export function jobFilePath(dataFile) {
  const base = dataFile && typeof dataFile === 'string' ? dataFile : join(process.env.DSH_HOME || '.', 'makeit', 'cards.json');
  return join(dirname(base), 'work-jobs.json');
}

export function compactWorkJob(job) {
  return {
    id: job.id,
    title: job.title,
    requirement: job.requirement,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    progressMessage: job.progressMessage || '',
    attachments: job.attachments || null,
    attachmentSummary: job.attachments ? {
      counts: job.attachments.counts || {},
      items: (job.attachments.items || []).map(item => ({
        name: item.name, kind: item.kind, size: item.size, status: item.status,
        reason: item.reason || '', summary: item.summary || '', truncated: item.truncated === true,
      })),
    } : null,
    transcriptions: (job.transcriptions || []).map(t => ({
      id: t.id, name: t.name, text: t.confirmedText || t.text || '', rawText: t.text || '',
      engine: t.engine || '', status: t.status || '', error: t.error || '', updatedAt: t.updatedAt || 0,
    })),
    research: job.research || null,
    clarifyHistory: job.clarifyHistory || [],
    round: job.round || 0,
    maxRounds: job.maxRounds || 3,
    questions: job.questions || [],
    questionItems: job.questionItems || [],
    refinedRequirement: job.refinedRequirement || '',
    summary: job.summary || '',
    intent: job.intent ? normalizeClarifyIntent(job.intent) : normalizeClarifyIntent(null),
    assumptions: normalizeClarifyAssumptions(job.assumptions),
    recommendedSkills: job.recommendedSkills || [],
    skillRecommendations: Array.isArray(job.skillRecommendations) ? job.skillRecommendations : [],
    error: job.error || '',
    warnings: job.warnings || [],
    cardId: job.cardId || '',
    sessionId: job.sessionId || '',
    startError: job.startError || '',
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt || 0,
    finishedAt: job.finishedAt || 0,
  };
}

async function readJobs(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const { jobs } = JSON.parse(raw);
  if (!Array.isArray(jobs)) throw new Error('后台队列格式无效，已停止写入');
  return jobs;
}

export class WorkJobManager {
  #jobs = new Map();
  #queue = [];
  #running = new Map(); // id -> { abort: AbortController }
  #writeChain = Promise.resolve();
  #now;
  #getConcurrency;
  #hooks = {};
  #started = false;
  #disposed = false;
  #pumpTimer = null;

  constructor({ file, getConcurrency = () => 3, now = nowDefault } = {}) {
    this.file = typeof file === 'function' ? file : () => file;
    this.#getConcurrency = getConcurrency;
    this.#now = now;
  }

  configureHooks(hooks) {
    Object.assign(this.#hooks, hooks || {});
  }

  /** 从磁盘恢复作业列表；上次仍在 queued/processing 的重置为 queued 待继续跑（页面刷新不触发此路径）。 */
  async load() {
    for (const job of await readJobs(this.file())) {
      if (!job || typeof job.id !== 'string') continue;
      if (job.status === 'processing') {
        job.status = 'queued';
        job.stage = 'queued';
        job.progress = 5;
        job.progressMessage = '宿主重启后已自动恢复排队，将继续处理';
        this.#queue.push(job.id);
      } else if (job.status === 'queued') {
        this.#queue.push(job.id);
      }
      // 若附件尚未处理过，原始附件暂存在内存外无法恢复时明确提示。
      this.#jobs.set(job.id, job);
    }
  }

  start() {
    if (this.#started) return;
    this.#started = true;
    this.#pumpTimer = setInterval(() => this.pump(), 2000);
    if (typeof this.#pumpTimer.unref === 'function') this.#pumpTimer.unref();
    void this.load().then(() => this.pump()).catch(error => this.#reportError(error));
  }

  dispose() {
    this.#disposed = true;
    if (this.#pumpTimer) clearInterval(this.#pumpTimer);
    for (const entry of this.#running.values()) entry.abort.abort();
  }

  #reportError(error) {
    console.warn('[MakeIt] 后台队列读写失败', error.message);
  }

  // 只合并当前作业。持锁重读避免另一个宿主写入的作业被旧内存快照覆盖。
  #persist(job) {
    const target = this.file();
    const snapshot = structuredClone(job);
    const task = () => withFileLock(dataLockPath(target), async () => {
      const jobs = await readJobs(target);
      const index = jobs.findIndex(item => item.id === job.id);
      const current = jobs[index];
      // 同一对象在本进程内排队写入，必须等前一笔落盘后再取基线。
      const revision = job.revision || 0;
      if ((current?.revision || 0) !== revision ||
          (current?.cardId && current.cardId !== snapshot.cardId)) {
        throw new Error('后台任务已在其他窗口更新，请重新加载后重试');
      }
      snapshot.revision = revision + 1;
      if (index < 0) jobs.push(snapshot);
      else jobs[index] = snapshot;
      const tmp = target + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(tmp, JSON.stringify({ version: 1, updatedAt: this.#now(), jobs }, null, 2) + '\n', 'utf8');
        await rename(tmp, target);
        job.revision = snapshot.revision;
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
    });
    const result = this.#writeChain.then(task);
    this.#writeChain = result.catch(() => {});
    return result;
  }

  #touch(job, patch = {}) {
    Object.assign(job, patch, { updatedAt: this.#now() });
    return job;
  }

  list() {
    return [...this.#jobs.values()]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(compactWorkJob);
  }

  get(id) {
    const job = this.#jobs.get(String(id || ''));
    if (!job) throw new Error(`做功课任务不存在：${id}`);
    return job;
  }

  getCompact(id) {
    return compactWorkJob(this.get(id));
  }

  stats() {
    let running = 0;
    let queued = 0;
    let waitingUser = 0;
    for (const job of this.#jobs.values()) {
      if (job.status === 'processing') running += 1;
      else if (job.status === 'queued') queued += 1;
      else if (job.status === 'needs_clarification' || job.status === 'review') waitingUser += 1;
    }
    return { running, queued, waitingUser, maxConcurrent: this.#concurrency() };
  }

  #concurrency() {
    const n = Number(this.#getConcurrency());
    return Number.isFinite(n) ? Math.max(1, Math.min(12, Math.floor(n))) : 3;
  }

  #jobTimeoutMs() {
    return 150000;
  }

  inboxDir(jobId) {
    return join(dirname(this.file()), 'job-inbox', jobId);
  }

  /** 把前端上传的 base64 附件落盘到 inbox 临时目录，仅把 path 引用交给作业（避免大 JSON 反复读写）。 */
  async #stageInboxAttachments(jobId, attachments) {
    const list = Array.isArray(attachments) ? attachments.slice(0, 100) : [];
    if (!list.length) return [];
    const dir = this.inboxDir(jobId);
    await mkdir(dir, { recursive: true });
    const staged = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i] || {};
      const safeName = String(item.name || `file-${i}`).replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 180);
      const filePath = join(dir, `${String(i).padStart(3, '0')}-${safeName}`);
      let size = Number(item.size) || 0;
      if (typeof item.data === 'string' && item.data) {
        const buf = Buffer.from(item.data.replace(/^data:[^,]*,/, ''), 'base64');
        await writeFile(filePath, buf);
        size = buf.length;
      }
      staged.push({ name: item.name || safeName, mediaType: item.mediaType || item.type || '', size, path: filePath });
    }
    return staged;
  }

  cleanupInbox(jobId) {
    return rm(this.inboxDir(jobId), { recursive: true, force: true }).catch(() => {});
  }

  /** 前端后台队列建作业入口（兼容别名）。 */
  async createStaged(input = {}) {
    return this.create(input);
  }

  async create(input = {}) {
    const requirement = cleanText(input.requirement, { field: '需求描述', max: MAX_REQUIREMENT_CHARS, required: true });
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, MAX_TITLE_CHARS) : '';
    const job = {
      id: `job-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      title,
      requirement,
      contextSessionId: typeof input.sessionId === 'string' ? input.sessionId.trim().slice(0, 300) : '',
      status: 'queued',
      stage: 'queued',
      progress: 0,
      progressMessage: '已加入做功课队列，等待调度',
      attachmentsInput: Array.isArray(input.attachments) ? input.attachments : [],
      attachments: input.attachmentResult && typeof input.attachmentResult === 'object' ? input.attachmentResult : null,
      transcriptions: normalizeTranscriptions(input.transcriptions),
      research: null,
      clarifyHistory: [],
      round: 0,
      maxRounds: Number.isInteger(input.maxRounds) ? input.maxRounds : undefined,
      language: input.language === 'en' ? 'en' : (input.language === 'zh' ? 'zh' : undefined),
      skillRecommendations: [],
      questions: [],
      questionItems: [],
      refinedRequirement: '',
      summary: '',
      intent: normalizeClarifyIntent(null),
      assumptions: [],
      recommendedSkills: [],
      error: '',
      warnings: [],
      cardId: '',
      sessionId: '',
      launchOptions: input.launchOptions && typeof input.launchOptions === 'object' ? input.launchOptions : {},
      autoStart: input.autoStart === true,
      forceFinalize: false,
      createdAt: this.#now(),
      updatedAt: this.#now(),
      startedAt: 0,
      finishedAt: 0,
    };
    this.#jobs.set(job.id, job);
    if (Array.isArray(input.attachments) && input.attachments.length > 0 && !input.attachmentResult) {
      job.attachmentsInput = await this.#stageInboxAttachments(job.id, input.attachments);
    }
    try { await this.#persist(job); }
    catch (error) {
      this.#jobs.delete(job.id);
      await this.cleanupInbox(job.id);
      throw error;
    }
    this.#queue.push(job.id);
    this.pump();
    return this.getCompact(job.id);
  }

  /** 提交某轮澄清答案并重新排队做功课（多选数组或字符串均支持）。 */
  async submitAnswers(id, { answers = {}, selectedOptions = {}, customAnswers = {}, note = '', forceFinalize = false } = {}) {
    const job = this.get(id);
    if (job.cardId) throw new Error('任务已建卡，请在卡片中操作');
    if (job.status !== 'needs_clarification') throw new Error('当前任务不在等待回答阶段，无法提交澄清答案');
    const items = Array.isArray(job.questionItems) && job.questionItems.length > 0
      ? job.questionItems
      : (job.questions || []).map((q, i) => ({ id: `q${i + 1}`, question: q }));
    const cleanAnswers = {};
    for (const item of items) {
      const selected = Array.isArray(selectedOptions?.[item.id]) ? selectedOptions[item.id] : [];
      const custom = typeof customAnswers?.[item.id] === 'string' ? customAnswers[item.id].trim() : '';
      const single = answers?.[item.id];
      const parts = [];
      if (selected.length) parts.push(selected.filter(Boolean).join('、'));
      if (typeof single === 'string' && single.trim()) {
        for (const seg of single.split('；')) {
          if (seg.trim() && !parts.some(p => p.includes(seg.trim()))) parts.push(seg.trim());
        }
      }
      if (custom) parts.push(`补充：${custom}`);
      cleanAnswers[item.id] = parts.join('；').slice(0, 4000);
    }
    const noteText = String(note || '').trim().slice(0, 4000);
    if (!Object.values(cleanAnswers).some(Boolean) && !noteText && !forceFinalize) {
      throw new Error('请至少选择或填写一个问题的回答');
    }
    const round = {
      questions: items.map(item => ({ id: item.id, question: item.question })),
      answers: cleanAnswers,
      ...(Object.keys(selectedOptions || {}).length ? { selectedOptions } : {}),
      ...(noteText ? { note: noteText } : {}),
    };
    const history = [...(job.clarifyHistory || []), round];
    this.#touch(job, {
      clarifyHistory: history,
      status: 'queued',
      stage: 'queued',
      progress: 10,
      progressMessage: forceFinalize ? '已提交，正在跳过剩余提问并整合最终需求…' : '已提交回答，排队进行下一轮分析…',
      forceFinalize: forceFinalize === true,
      error: '',
      questions: [],
      questionItems: [],
    });
    this.#queue = this.#queue.filter(jobId => jobId !== job.id);
    this.#queue.push(job.id);
    await this.#persist(job);
    this.pump();
    return this.getCompact(job.id);
  }

  /** 跳过剩余问题直接生成最终需求（或按推荐选项自动作答）。 */
  async skipToFinalize(id, { useRecommended = false } = {}) {
    const job = this.get(id);
    if (job.status !== 'needs_clarification') throw new Error('当前任务不在澄清提问阶段');
    const items = job.questionItems || [];
    if (useRecommended) {
      const selectedOptions = {};
      for (const item of items) {
        if (Number.isInteger(item.recommended) && Array.isArray(item.options) && item.options[item.recommended]) {
          selectedOptions[item.id] = [item.options[item.recommended].label];
        }
      }
      return this.submitAnswers(id, { selectedOptions, forceFinalize: true });
    }
    return this.submitAnswers(id, { answers: {}, forceFinalize: true });
  }

  async cancel(id) {
    const job = this.get(id);
    if (job.cardId) throw new Error('任务已建卡，请在卡片中操作');
    this.#queue = this.#queue.filter(jobId => jobId !== id);
    const running = this.#running.get(id);
    if (running) running.abort.abort();
    this.#touch(job, {
      status: 'cancelled',
      stage: 'cancelled',
      progressMessage: '已取消本次做功课（你填写的需求与已确认内容已保留）',
      finishedAt: this.#now(),
    });
    await this.#persist(job);
    return this.getCompact(id);
  }

  /** 把已取消/失败的作业重新排队。 */
  async retry(id) {
    const job = this.get(id);
    if (job.cardId) throw new Error('任务已建卡，请在卡片中操作');
    if (job.status === 'processing' || job.status === 'queued') throw new Error('该任务正在执行或排队中');
    this.#touch(job, {
      status: 'queued',
      stage: 'queued',
      progress: 5,
      progressMessage: '已重新加入队列',
      error: '',
      forceFinalize: false,
      finishedAt: 0,
    });
    this.#queue = this.#queue.filter(jobId => jobId !== id);
    this.#queue.push(job.id);
    await this.#persist(job);
    this.pump();
    return this.getCompact(job.id);
  }

  async updateDraft(id, { requirement, refinedRequirement, title, transcriptions } = {}) {
    const job = this.get(id);
    if (job.cardId) throw new Error('任务已建卡，请在卡片中操作');
    if (job.status === 'processing' || job.status === 'queued') throw new Error('任务正在做功课，请等待完成后再编辑草稿');
    const patch = {};
    if (typeof requirement === 'string' && requirement.trim()) patch.requirement = cleanText(requirement, { field: '需求描述', max: MAX_REQUIREMENT_CHARS, required: true });
    if (typeof refinedRequirement === 'string') patch.refinedRequirement = refinedRequirement.slice(0, MAX_REQUIREMENT_CHARS);
    if (typeof title === 'string') patch.title = title.trim().slice(0, MAX_TITLE_CHARS);
    if (Array.isArray(transcriptions)) patch.transcriptions = normalizeTranscriptions(transcriptions);
    this.#touch(job, patch);
    await this.#persist(job);
    return this.getCompact(job.id);
  }

  /** 用户确认最终需求后创建任务卡片（可选立即开启执行会话）。 */
  async createCardFromJob(id, input = {}) {
    const job = this.get(id);
    const target = this.file();
    return withFileLock(taskCardLockPath(target, job.id), async () => {
      await this.#writeChain;
      const saved = (await readJobs(target)).find(item => item.id === job.id);
      if (!saved) throw new Error('后台任务不存在，请重新加载');
      const { operations } = input;
      if (!operations?.create) throw new Error('当前环境无法创建卡片');
      // 建卡和队列落盘之间宿主可能退出。用 workJobId 找回卡片，绝不再次启动。
      const cards = operations.list ? await operations.list({ includeDeleted: true }) : [];
      const card = cards.find(c => c.workJobId === job.id && !c.parentId);
      if (saved.cardId || card) {
        if (!card || (saved.cardId && card.id !== saved.cardId)) throw new Error('此任务已建卡，请检查原卡片');
        Object.assign(job, saved);
        if (!saved.cardId) {
          this.#touch(job, {
            status: 'done', stage: 'done', progress: 100, progressMessage: '已找回创建的任务卡片',
            cardId: card.id, sessionId: card.sessionId || '', finishedAt: this.#now(),
          });
          await this.#persist(job);
        }
        return { job: this.getCompact(job.id), card, sessionId: job.sessionId || null, startError: job.startError || '' };
      }
      if (saved.revision !== job.revision) throw new Error('后台任务已更改，请重新加载后确认');
      return this.#confirm(job, input);
    });
  }

  async #confirm(job, { requirement, confirmedTranscriptions, overrides = {}, operations }) {
    if (job.status === 'processing' || job.status === 'queued') throw new Error('做功课尚未完成，请稍候再确认创建');
    if (job.status === 'cancelled') throw new Error('该做功课任务已取消；请先点击重试恢复后再创建卡片');
    const baseText = cleanText(
      (typeof requirement === 'string' && requirement.trim()) ? requirement : (job.refinedRequirement || job.requirement),
      { field: '确认后的需求', max: MAX_REQUIREMENT_CHARS, required: true },
    );
    // 若用户传入了本次确认/修改后的转写文本，将它们一并作为已确认转写并入需求上下文。
    let finalRequirement = baseText;
    const transList = Array.isArray(confirmedTranscriptions) ? confirmedTranscriptions : [];
    const confirmedTexts = transList
      .filter(item => !item?.status || item.status === 'confirmed')
      .map(item => String(item?.text ?? item?.confirmedText ?? '').trim())
      .filter(Boolean);
    if (confirmedTexts.length) {
      const block = ['', '【用户已确认的语音转写内容】', ...confirmedTexts.map((t, i) => `${i + 1}. ${t}`)].join('\n');
      if (!finalRequirement.includes(confirmedTexts[0])) {
        finalRequirement = (finalRequirement + block).slice(0, MAX_REQUIREMENT_CHARS);
      }
    }
    const options = await operations.create({
      title: overrides.title || job.title || undefined,
      requirement: finalRequirement,
      originalRequirement: job.requirement,
      clarified: (job.clarifyHistory && job.clarifyHistory.length > 0) || finalRequirement !== job.requirement,
      start: overrides.start === true,
      research: job.research || undefined,
      notDoing: Array.isArray(overrides.notDoing)
        ? overrides.notDoing
        : (job.intent && Array.isArray(job.intent.notDoing) ? job.intent.notDoing : []),
      clarifyStats: clarifyStatsFromHistory(job.clarifyHistory),
      skills: Array.isArray(overrides.skills) ? overrides.skills : (job.recommendedSkills || []),
      skillRecommendations: Array.isArray(job.skillRecommendations) ? job.skillRecommendations : [],
      directiveMode: overrides.directiveMode || 'none',
      directiveText: overrides.directiveText || '',
      attachments: job.attachments || null,
      ...job.launchOptions,
      ...(overrides.launch || {}),
      workJobId: job.id,
    });
    this.#touch(job, {
      status: 'done',
      stage: 'done',
      progress: 100,
      progressMessage: options.startError ? `已创建任务卡片，但执行会话启动失败：${options.startError}` : (options.sessionId ? '已创建任务卡片并开启新会话执行' : '已创建任务卡片'),
      cardId: options.card?.id || '',
      sessionId: options.sessionId || '',
      startError: options.startError || '',
      refinedRequirement: finalRequirement,
      finishedAt: this.#now(),
    });
    await this.#persist(job);
    return { job: this.getCompact(job.id), card: options.card || null, sessionId: options.sessionId || null, startError: options.startError || '' };
  }

  /** 调度：补足空闲执行槽，从 FIFO 队列取出作业异步执行。 */
  pump() {
    if (this.#disposed) return;
    const max = this.#concurrency();
    while (this.#running.size < max && this.#queue.length > 0) {
      const nextId = this.#queue.shift();
      const job = this.#jobs.get(nextId);
      if (!job || job.status !== 'queued') continue;
      const abort = new AbortController();
      // 单次做功课最长执行预算（默认 150 秒），超时自动降级收敛而不是无限占用并发槽。
      const budgetTimer = setTimeout(() => abort.abort(), this.#jobTimeoutMs());
      budgetTimer.unref?.();
      this.#running.set(job.id, { abort, budgetTimer });
      void this.#runJob(job, abort.signal)
        .catch(error => {
          if (abort.signal.aborted) return;
          this.#touch(job, {
            status: 'error',
            stage: 'error',
            error: error instanceof Error ? error.message : String(error),
            progressMessage: '做功课过程中出现异常（已保留原始需求，可重试或直接创建卡片）',
            finishedAt: this.#now(),
          });
          return this.#persist(job).catch(e => this.#reportError(e));
        })
        .finally(() => {
          const entry = this.#running.get(job.id);
          if (entry?.budgetTimer) clearTimeout(entry.budgetTimer);
          this.#running.delete(job.id);
          this.pump();
        });
    }
    if (this.#running.size < max && this.#queue.length > 0) this.pump();
  }

  async #runJob(job, signal) {
    this.#touch(job, {
      status: 'processing',
      stage: job.attachmentsInput.length > 0 && !job.attachments ? 'attachments' : 'research',
      progress: Math.max(5, job.progress || 0),
      progressMessage: '开始做功课…',
      startedAt: job.startedAt || this.#now(),
      error: '',
    });
    await this.#persist(job);

    const hooks = this.#hooks;
    const checkAbort = () => {
      if (signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    };
    try {
      // 1) 附件解析（若尚未处理且有输入附件）
      if (Array.isArray(job.attachmentsInput) && job.attachmentsInput.length > 0 && !job.attachments) {
        this.#touch(job, { stage: 'attachments', progress: 12, progressMessage: `正在解析 ${job.attachmentsInput.length} 个附件（图片/文档/压缩包）…` });
        await this.#persist(job);
        checkAbort();
        if (typeof hooks.processAttachments === 'function') {
          const result = await hooks.processAttachments(job.attachmentsInput, {
            signal,
            sessionId: job.contextSessionId || undefined,
            onItemUpdate: item => {
              const current = job.progress || 12;
              job.progressMessage = `附件处理中：${item.name} → ${item.status === 'ok' ? '已解析' : item.status}（${item.reason || item.summary || ''}）`;
              job.progress = Math.min(35, current + 2);
              void this.#persist(job).catch(error => this.#reportError(error));
            },
          });
          this.#touch(job, { attachments: result, stage: 'research', progress: 38, progressMessage: '附件处理完成，进入联网检索做功课' });
          job.attachmentsInput = [];
          try { await this.cleanupInbox(job.id); } catch { /* 忽略清理异常 */ }
          await this.#persist(job);
        }
      }
      checkAbort();

      // 2) 合并已确认转写草稿（用户在转写确认框修改后保存到 job.transcriptions 的 confirmedText）
      const confirmedTrans = (job.transcriptions || [])
        .filter(t => t && t.status === 'confirmed' && String(t.confirmedText || '').trim())
        .map(t => String(t.confirmedText).trim());
      let effectiveRequirement = job.requirement;
      if (confirmedTrans.length && !effectiveRequirement.includes(confirmedTrans[0])) {
        effectiveRequirement = `${effectiveRequirement}\n\n【用户确认的语音转写补充】\n${confirmedTrans.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
      }
      const attachmentContext = job.attachments?.contextText || '';

      // 3) 联网做功课（首轮且未有关闭时执行；答案轮复用 research）
      let research = job.research;
      if (!research && typeof hooks.runResearch === 'function') {
        this.#touch(job, { stage: 'research', progress: 45, progressMessage: '正在多路联网检索并交叉验证来源…' });
        await this.#persist(job);
        research = await hooks.runResearch({
          requirement: effectiveRequirement,
          title: job.title,
          signal,
          sessionId: job.contextSessionId || undefined,
        });
        checkAbort();
        this.#touch(job, { research, progress: 70, progressMessage: research?.status === 'ok' ? '联网功课已完成，正在分析需求边界' : '联网功课已降级/跳过，继续分析需求' });
        await this.#persist(job);
      }

      // 4) 澄清或整合（模型不可用/关闭时自动整合附件与转写）
      checkAbort();
      this.#touch(job, { stage: 'clarify', progress: 80, progressMessage: '正在分析需求边界与澄清问题…' });
      await this.#persist(job);
      const history = normalizeClarifyHistory(job.clarifyHistory || [], {
        maxRounds: job.maxRounds || 3,
        maxQuestions: 12,
      });
      const result = typeof hooks.runClarify === 'function'
        ? await hooks.runClarify({
            requirement: effectiveRequirement,
            title: job.title,
            history,
            research,
            attachmentContext,
            forceFinalize: job.forceFinalize === true,
            signal,
            maxRounds: job.maxRounds || undefined,
            language: job.language,
            sessionId: job.contextSessionId || undefined,
          })
        : { status: 'clear', refinedRequirement: combineAnswersIntoRequirement(effectiveRequirement, history), summary: '已完成需求整理' };

      checkAbort();
      if (result && result.status === 'needs_clarification') {
        this.#touch(job, {
          status: 'needs_clarification',
          stage: 'awaiting_answers',
          progress: 90,
          progressMessage: '做功课已就绪，等待你回答澄清问题',
          questions: result.questions || [],
          questionItems: result.questionItems || [],
          round: result.round || history.length + 1,
          maxRounds: result.maxRounds || job.maxRounds || 3,
          refinedRequirement: '',
          recommendedSkills: result.recommendedSkills || job.recommendedSkills || [],
          skillRecommendations: result.skillRecommendations || job.skillRecommendations || [],
          intent: normalizeClarifyIntent(result.intent),
          assumptions: normalizeClarifyAssumptions(result.assumptions),
          autoRounds: result.autoRounds === true,
          forceFinalize: false,
        });
      } else {
        // 附件随卡片单独保存，启动时由 attachmentsPromptLines 统一渲染。
        const refined = result?.refinedRequirement || effectiveRequirement;
        this.#touch(job, {
          status: 'review',
          stage: 'awaiting_confirm',
          progress: 100,
          progressMessage: result?.disabled ? '已生成需求确认稿（自动澄清已关闭，已合并补充内容）' : '需求整理完成，请确认后创建任务卡片',
          refinedRequirement: refined,
          summary: result?.summary || '',
          intent: normalizeClarifyIntent(result?.intent),
          assumptions: normalizeClarifyAssumptions(result?.assumptions),
          recommendedSkills: result?.recommendedSkills || job.recommendedSkills || [],
          skillRecommendations: result?.skillRecommendations || job.skillRecommendations || [],
          round: result?.round || history.length,
          forceFinalize: false,
        });
      }
      await this.#persist(job);
    } catch (error) {
      if (signal.aborted || error?.code === 'cancelled' || error?.message === 'cancelled') {
        if (job.status !== 'cancelled') {
          // 非用户主动取消（超时预算耗尽）时自动降级整合进入 review，不阻塞后续流程。
          if (job.status === 'processing' && signal.aborted) {
            this.#touch(job, {
              status: 'review',
              stage: 'awaiting_confirm',
              progress: 100,
              progressMessage: '联网/模型分析超出单次时间预算，已自动降级为保留原始需求与附件草稿（可直接确认或修改）',
              refinedRequirement: job.refinedRequirement || combineAnswersIntoRequirement(job.requirement, job.clarifyHistory || []),
              summary: '部分智能分析因超时降级，原始需求、附件与已确认转写均已完整保留。',
              finishedAt: this.#now(),
            });
          } else {
            this.#touch(job, { status: 'cancelled', stage: 'cancelled', progressMessage: '做功课已取消，原始输入已保留', finishedAt: this.#now() });
          }
        }
      } else {
        this.#touch(job, {
          status: 'error',
          stage: 'error',
          error: error instanceof Error ? error.message : String(error),
          progressMessage: '做功课失败（原始需求已保留，可重试或直接确认创建）',
          refinedRequirement: job.refinedRequirement || job.requirement,
          finishedAt: this.#now(),
        });
      }
      await this.#persist(job);
    }
  }
}

function normalizeTranscriptions(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 50).map(item => {
    const raw = item && typeof item === 'object' ? item : {};
    return {
      id: String(raw.id || randomUUID().slice(0, 8)),
      name: String(raw.name || '语音转写').slice(0, 200),
      text: String(raw.text ?? raw.rawText ?? '').slice(0, 20000),
      confirmedText: String(raw.confirmedText ?? raw.text ?? '').slice(0, 20000),
      engine: String(raw.engine || '').slice(0, 100),
      status: String(raw.status || 'draft'),
      error: String(raw.error || '').slice(0, 500),
      updatedAt: Number(raw.updatedAt) || Date.now(),
    };
  });
}
