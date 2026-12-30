/**
 * 本地自进化存储：复盘类别 → 改进提案 → 用户采纳成规则。
 * 纯 Node JSON 文件（rules.json / proposals.json），复用跨进程文件锁与原子写；
 * 运行时只读写数据文件，绝不修改插件源码或提示词模板。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withFileLock } from './file-lock.js';
import { defaultDataDir } from './store.js';
import { REWORK_CATEGORIES } from './rework.js';

export const PROMPT_TARGETS = ['clarify', 'research', 'judge', 'rework'];
export const ENFORCE_TYPES = ['acceptance', 'prompt'];
export const PROPOSAL_STATUSES = ['pending', 'accepted', 'dismissed'];
export const RULE_STATUSES = ['active', 'disabled'];
const MAX_RULE_TEXT_CHARS = 120;
const MAX_RATIONALE_CHARS = 200;
const MAX_EVIDENCE_CARDS = 10;
const MAX_PROPOSAL_CARDS = 5;

/** 默认数据目录：$DSH_HOME/makeit/evolution/（无 DSH_HOME 时 ~/.dsh/makeit/evolution/）。 */
export function defaultEvolutionDir() {
  return join(defaultDataDir(), 'evolution');
}

function textOf(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeCategory(value) {
  return typeof value === 'string' && REWORK_CATEGORIES.includes(value) ? value : null;
}

function normalizeEnforce(value) {
  return ENFORCE_TYPES.includes(value) ? value : 'prompt';
}

function normalizePromptTargets(value, enforce) {
  if (enforce !== 'prompt') return [];
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    if (typeof item === 'string' && PROMPT_TARGETS.includes(item) && !out.includes(item)) out.push(item);
  }
  return out.length > 0 ? out : ['judge'];
}

function normalizeCardIds(value, limit) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || out.includes(id)) continue;
    out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}

function normalizeRule(raw, fallback = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const text = textOf(raw.text, MAX_RULE_TEXT_CHARS);
  if (!id || !text) return null;
  const enforce = ENFORCE_TYPES.includes(raw.enforce) ? raw.enforce : 'prompt';
  const createdAt = Number.isFinite(raw.createdAt) && raw.createdAt >= 0
    ? raw.createdAt
    : (Number.isFinite(fallback.createdAt) ? fallback.createdAt : 0);
  const hits = Number.isInteger(raw.hits) && raw.hits >= 0 ? raw.hits : 0;
  const rule = {
    id,
    text,
    category: normalizeCategory(raw.category),
    enforce,
    promptTargets: normalizePromptTargets(raw.promptTargets, enforce),
    evidence: normalizeCardIds(raw.evidence, MAX_EVIDENCE_CARDS),
    createdAt,
    status: RULE_STATUSES.includes(raw.status) ? raw.status : 'active',
    hits,
  };
  const sourceProposalId = typeof raw.sourceProposalId === 'string' ? raw.sourceProposalId.trim() : '';
  if (sourceProposalId) rule.sourceProposalId = sourceProposalId;
  return rule;
}

function normalizeProposal(raw, fallback = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const ruleText = textOf(raw.ruleText, MAX_RULE_TEXT_CHARS);
  if (!id || !ruleText) return null;
  const enforce = ENFORCE_TYPES.includes(raw.enforce) ? raw.enforce : 'prompt';
  const count = Number.isFinite(raw.count) && raw.count >= 0 ? Math.floor(raw.count) : 0;
  const createdAt = Number.isFinite(raw.createdAt) && raw.createdAt >= 0
    ? raw.createdAt
    : (Number.isFinite(fallback.createdAt) ? fallback.createdAt : 0);
  const proposal = {
    id,
    category: normalizeCategory(raw.category),
    count,
    cardIds: normalizeCardIds(raw.cardIds, MAX_PROPOSAL_CARDS),
    ruleText,
    enforce,
    promptTargets: normalizePromptTargets(raw.promptTargets, enforce),
    rationale: textOf(raw.rationale, MAX_RATIONALE_CHARS),
    status: PROPOSAL_STATUSES.includes(raw.status) ? raw.status : 'pending',
    createdAt,
  };
  const acceptedRuleId = typeof raw.acceptedRuleId === 'string' ? raw.acceptedRuleId.trim() : '';
  if (acceptedRuleId) proposal.acceptedRuleId = acceptedRuleId;
  return proposal;
}

export class EvolutionStore {
  #dir;
  #rulesFile;
  #proposalsFile;
  #lockFile;
  #now;
  #serial = Promise.resolve();

  constructor({ dir = defaultEvolutionDir(), now = () => Date.now() } = {}) {
    this.#dir = dir;
    this.#rulesFile = join(dir, 'rules.json');
    this.#proposalsFile = join(dir, 'proposals.json');
    this.#lockFile = join(dir, 'evolution.lock');
    this.#now = typeof now === 'function' ? now : () => Date.now();
  }

  get dir() {
    return this.#dir;
  }

  get rulesFile() {
    return this.#rulesFile;
  }

  get proposalsFile() {
    return this.#proposalsFile;
  }

  /** 单进程串行 + 跨进程文件锁；不存在的数据文件在首次访问时懒创建。 */
  #withLock(task) {
    const run = this.#serial.then(() => withFileLock(this.#lockFile, async () => {
      await mkdir(this.#dir, { recursive: true });
      await this.#ensureFile(this.#rulesFile, 'rules');
      await this.#ensureFile(this.#proposalsFile, 'proposals');
      return task();
    }, { waitMs: 30000, staleMs: 300000, pollMs: 15 }));
    this.#serial = run.then(() => undefined, () => undefined);
    return run;
  }

  async #ensureFile(file, key) {
    try {
      await readFile(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') return;
      await this.#writeList(file, key, []);
    }
  }

  async #writeList(file, key, list) {
    await mkdir(this.#dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, [key]: list }, null, 2)}\n`, 'utf8');
    try {
      await rename(tmp, file);
    } catch (error) {
      try {
        await unlink(tmp);
      } catch {
        // 临时文件清理失败不掩盖原始写入错误。
      }
      throw error;
    }
  }

  async #readList(file, key) {
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      return [];
    }
    if (!raw.trim()) return [];
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 坏 JSON 容错为空结构，不崩溃；下一次写入会覆盖为有效 JSON。
      return [];
    }
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed[key])) return parsed[key];
    return [];
  }

  async #readAll() {
    const rawRules = await this.#readList(this.#rulesFile, 'rules');
    const rawProposals = await this.#readList(this.#proposalsFile, 'proposals');
    return {
      rules: rawRules.map(item => normalizeRule(item)).filter(Boolean),
      proposals: rawProposals.map(item => normalizeProposal(item)).filter(Boolean),
    };
  }

  #newId(prefix, taken) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const id = `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
      if (!taken.has(id)) return id;
    }
    return `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }

  async listRules() {
    return this.#withLock(async () => (await this.#readAll()).rules);
  }

  async listProposals() {
    return this.#withLock(async () => (await this.#readAll()).proposals);
  }

  async getState() {
    return this.#withLock(() => this.#readAll());
  }

  /**
   * 保存提案；同 category 已有 pending 提案或 active 规则时去重并返回已有项。
   */
  async saveProposal(proposal = {}) {
    const now = this.#now();
    const explicitId = typeof proposal.id === 'string' ? proposal.id.trim() : '';
    const draft = normalizeProposal({
      ...proposal,
      id: explicitId || '__pending__',
      createdAt: Number.isFinite(proposal.createdAt) ? proposal.createdAt : now,
    });
    if (!draft || !draft.ruleText) throw new Error('提案规则文本不能为空');
    return this.#withLock(async () => {
      const state = await this.#readAll();
      if (draft.category) {
        const pending = state.proposals.find(item => item.status === 'pending' && item.category === draft.category);
        if (pending) return pending;
        const activeRule = state.rules.find(item => item.status === 'active' && item.category === draft.category);
        if (activeRule) return activeRule;
      }
      const taken = new Set(state.proposals.map(item => item.id));
      const proposalOut = {
        ...draft,
        id: explicitId && !taken.has(explicitId) ? explicitId : this.#newId('p', taken),
      };
      const proposals = [...state.proposals, proposalOut];
      await this.#writeList(this.#proposalsFile, 'proposals', proposals);
      return proposalOut;
    });
  }

  async updateProposalStatus(id, status, acceptedRuleId) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!PROPOSAL_STATUSES.includes(status)) throw new Error(`无效的提案状态：${String(status)}`);
    return this.#withLock(async () => {
      const state = await this.#readAll();
      const proposal = state.proposals.find(item => item.id === key);
      if (!proposal) throw new Error(`提案不存在：${key}`);
      proposal.status = status;
      if (typeof acceptedRuleId === 'string' && acceptedRuleId.trim()) proposal.acceptedRuleId = acceptedRuleId.trim();
      await this.#writeList(this.#proposalsFile, 'proposals', state.proposals);
      return proposal;
    });
  }

  async deleteProposal(id) {
    const key = typeof id === 'string' ? id.trim() : '';
    return this.#withLock(async () => {
      const state = await this.#readAll();
      const index = state.proposals.findIndex(item => item.id === key);
      if (index < 0) throw new Error(`提案不存在：${key}`);
      const [removed] = state.proposals.splice(index, 1);
      await this.#writeList(this.#proposalsFile, 'proposals', state.proposals);
      return removed;
    });
  }

  async createRule({ text, category, enforce, promptTargets, evidence, sourceProposalId } = {}) {
    const cleanText = textOf(text, MAX_RULE_TEXT_CHARS);
    if (!cleanText) throw new Error('规则文本不能为空');
    const now = this.#now();
    return this.#withLock(async () => {
      const state = await this.#readAll();
      const taken = new Set(state.rules.map(item => item.id));
      const rule = normalizeRule({
        id: this.#newId('r', taken),
        text: cleanText,
        category,
        enforce: normalizeEnforce(enforce),
        promptTargets,
        evidence,
        sourceProposalId,
        createdAt: now,
        status: 'active',
        hits: 0,
      });
      const rules = [...state.rules, rule];
      await this.#writeList(this.#rulesFile, 'rules', rules);
      return rule;
    });
  }

  /** 仅允许更新 text / enforce / promptTargets / status；其它字段保持不变。 */
  async updateRule(id, patch = {}) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('规则更新内容必须是对象');
    return this.#withLock(async () => {
      const state = await this.#readAll();
      const rule = state.rules.find(item => item.id === key);
      if (!rule) throw new Error(`规则不存在：${key}`);
      if (patch.text !== undefined) {
        const nextText = textOf(patch.text, MAX_RULE_TEXT_CHARS);
        if (!nextText) throw new Error('规则文本不能为空');
        rule.text = nextText;
      }
      if (patch.enforce !== undefined) {
        if (!ENFORCE_TYPES.includes(patch.enforce)) throw new Error(`无效的执行方式：${String(patch.enforce)}`);
        rule.enforce = patch.enforce;
      }
      if (patch.promptTargets !== undefined) {
        rule.promptTargets = Array.isArray(patch.promptTargets) ? patch.promptTargets : [];
      }
      rule.promptTargets = normalizePromptTargets(rule.promptTargets, rule.enforce);
      if (patch.status !== undefined) {
        if (!RULE_STATUSES.includes(patch.status)) throw new Error(`无效的规则状态：${String(patch.status)}`);
        rule.status = patch.status;
      }
      await this.#writeList(this.#rulesFile, 'rules', state.rules);
      return rule;
    });
  }

  async deleteRule(id) {
    const key = typeof id === 'string' ? id.trim() : '';
    return this.#withLock(async () => {
      const state = await this.#readAll();
      const index = state.rules.findIndex(item => item.id === key);
      if (index < 0) throw new Error(`规则不存在：${key}`);
      const [removed] = state.rules.splice(index, 1);
      await this.#writeList(this.#rulesFile, 'rules', state.rules);
      return removed;
    });
  }

  async recordRuleHit(id) {
    const key = typeof id === 'string' ? id.trim() : '';
    return this.#withLock(async () => {
      const state = await this.#readAll();
      const rule = state.rules.find(item => item.id === key);
      if (!rule) throw new Error(`规则不存在：${key}`);
      rule.hits = (Number.isInteger(rule.hits) && rule.hits >= 0 ? rule.hits : 0) + 1;
      await this.#writeList(this.#rulesFile, 'rules', state.rules);
      return rule;
    });
  }

  /**
   * 汇总未归档、未删除卡片的 reworkCategoryCounts，按 count 降序（同计数按固定类别顺序）。
   */
  async aggregateCategories(cards) {
    const totals = new Map(REWORK_CATEGORIES.map(category => [category, 0]));
    for (const card of Array.isArray(cards) ? cards : []) {
      if (!card || typeof card !== 'object') continue;
      if (card.archived === true || typeof card.deletedAt === 'number') continue;
      const counts = card.reworkCategoryCounts && typeof card.reworkCategoryCounts === 'object'
        && !Array.isArray(card.reworkCategoryCounts)
        ? card.reworkCategoryCounts
        : null;
      if (!counts) continue;
      for (const category of REWORK_CATEGORIES) {
        const count = counts[category];
        if (Number.isInteger(count) && count > 0) totals.set(category, totals.get(category) + count);
      }
    }
    return [...totals.entries()]
      .filter(([, count]) => count > 0)
      .map(([category, count], index) => ({ category, count, index }))
      .sort((left, right) => right.count - left.count || left.index - right.index)
      .map(({ category, count }) => ({ category, count }));
  }
}

/** 从全部规则中筛选可注入指定提示词目标（clarify/research/judge/rework）的 active 软规则，按 id 排序。 */
export function selectPromptRules(rules, target) {
  if (!PROMPT_TARGETS.includes(target)) return [];
  return (Array.isArray(rules) ? rules : [])
    .filter(rule => rule
      && rule.status === 'active'
      && rule.enforce === 'prompt'
      && Array.isArray(rule.promptTargets)
      && rule.promptTargets.includes(target))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)))
    .map(rule => ({ id: rule.id, text: rule.text }));
}

export { MAX_RULE_TEXT_CHARS, MAX_RATIONALE_CHARS, MAX_EVIDENCE_CARDS, MAX_PROPOSAL_CARDS };
