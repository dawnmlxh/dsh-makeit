// Ghost text behavior modeled after r13v/use-prediction (MIT).
window.__ModuleLoader__.load({
  id: 'dsh-makeit',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const wrappedSelect = (props, ...children) => h('span', { className: 'tc-select-wrap' }, h('select', props, ...children));
    const { useState, useEffect, useCallback, useRef } = React;

    const NS = 'makeit';
    const API_URL = '/makeit/api';
    const RIGHTBAR_TAB_ID = 'dsh-makeit/rightbar';
    const RIGHTBAR_TAB_KIND = 'makeit';
    const MAX_DETAIL_CACHE = 100;
    const PREFETCH_CONCURRENCY = 3;
    const PREFETCH_VISIBLE_LIMIT = 24;
    const DEFAULT_SETTINGS = {
      clarifyEnabled: true,
      clarifyMode: 'thorough',
      clarifyAutoRounds: true,
      clarifyMaxRounds: 3,
      clarifyMaxQuestions: 6,
      autoJudgeEnabled: true,
      existingPageSize: 10,
      pollIntervalMs: 3500,
      modelTimeoutMs: 30000,
      defaultStartNewSession: true,
      dataFile: '',
      modelProvider: '',
      modelName: '',
      judgeModelProvider: '',
      judgeModelName: '',
      researchEnabled: true,
      inputPredictionEnabled: false,
      researchMaxQueries: 3,
      researchMaxSources: 5,
      researchSearchProvider: '',
      maxConcurrentJobs: 3,
      sttEngine: 'auto',
      sttProviderId: '',
      sttLanguage: 'auto',
      sttCommand: '',
      sttPythonPath: '',
      sttModelDir: '',
      visionBaseUrl: 'http://127.0.0.1:11434/v1',
      visionModel: 'qwen3.5:4b',
      visionApiKey: 'ollama',
      sttTimeoutMs: 120000,
      attachmentPython: '',
      attachmentMaxFileMB: 25,
      attachmentMaxTotalMB: 100,
      attachmentContextChars: 24000,
      attachmentMaxSingleChars: 20000,
      researchMaxRounds: 2,
      researchTimeoutMs: 45000,
      skillRecommendationCount: 8,
      entryLocation: 'both',
      uiLanguage: 'auto',
      defaultAgentPreset: '',
      defaultPermissionPreset: '',
      defaultWorkspaceId: 'auto',
    };
    const SETTING_BOOLEAN_KEYS = ['clarifyEnabled', 'clarifyAutoRounds', 'autoJudgeEnabled', 'defaultStartNewSession', 'researchEnabled', 'inputPredictionEnabled'];
    const SETTING_INTEGER_KEYS = ['clarifyMaxRounds', 'clarifyMaxQuestions', 'existingPageSize', 'pollIntervalMs', 'modelTimeoutMs', 'researchMaxQueries', 'researchMaxSources', 'maxConcurrentJobs', 'sttTimeoutMs', 'attachmentMaxFileMB', 'attachmentMaxTotalMB', 'attachmentContextChars', 'attachmentMaxSingleChars', 'researchMaxRounds', 'researchTimeoutMs', 'skillRecommendationCount'];
    const SETTING_STRING_KEYS = ['sttEngine', 'sttProviderId', 'sttLanguage', 'sttCommand', 'sttPythonPath', 'sttModelDir', 'attachmentPython', 'visionBaseUrl', 'visionModel', 'visionApiKey'];
    /** 宿主贴图（@deepseek-ai/dsh-attachment）支持的栅格图片 MIME；与宿主 ImageMediaType 白名单一致。 */
    const HOST_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    const HOST_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
    /** 默认附件限额：图片沿用宿主默认（50MB/张、20 张/消息、200MB/消息），其余沿用插件设置默认值。 */
    const DEFAULT_ATTACHMENT_LIMITS = {
      maxImageBytes: 50 * 1024 * 1024,
      maxImagesPerBatch: 20,
      maxMessageImageBytes: 200 * 1024 * 1024,
      maxFileBytes: 25 * 1024 * 1024,
      maxTotalBytes: 100 * 1024 * 1024,
      maxTotalContextChars: 24000,
      maxSingleContextChars: 20000,
    };

    /** 判断浏览器 File 是否走宿主图片附件路径（按 MIME 或扩展名，与后端 classify 判定保持一致）。 */
    function attachmentIsImageFile(file) {
      const type = String(file?.type || '').toLowerCase();
      if (HOST_IMAGE_MIME_TYPES.includes(type)) return true;
      const name = String(file?.name || '').toLowerCase();
      return HOST_IMAGE_EXTENSIONS.some(ext => name.endsWith(ext));
    }

    /** 用插件设置覆盖默认限额；后端返回 limitsApplied（已合并宿主图片策略）后以其为准。 */
    function attachmentLimitsFromSettings(settings, previous) {
      const base = previous && typeof previous === 'object' ? previous : DEFAULT_ATTACHMENT_LIMITS;
      const maxFileMB = Number(settings?.attachmentMaxFileMB) > 0 ? Number(settings.attachmentMaxFileMB) : 25;
      const maxTotalMB = Number(settings?.attachmentMaxTotalMB) > 0 ? Number(settings.attachmentMaxTotalMB) : 100;
      const maxContextChars = Number(settings?.attachmentContextChars) > 0 ? Number(settings.attachmentContextChars) : 24000;
      const maxSingleChars = Number(settings?.attachmentMaxSingleChars) > 0 ? Number(settings.attachmentMaxSingleChars) : 20000;
      return {
        ...base,
        maxFileBytes: Math.round(maxFileMB * 1024 * 1024),
        maxTotalBytes: Math.round(maxTotalMB * 1024 * 1024),
        maxTotalContextChars: Math.round(maxContextChars),
        maxSingleContextChars: Math.round(maxSingleChars),
      };
    }

    /** 人类可读的附件大小（与插件既有列表一致）。 */
    function formatAttachmentSize(bytes) {
      const size = Number(bytes) || 0;
      if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
      return `${(size / 1024).toFixed(1)} KB`;
    }

    /**
     * 按「已有队列 + 本批」累计校验候选文件的大小、数量与类型限额。
     * 规则与后端 processBatch 一致，累计范围覆盖已有队列，避免连续拖入绕过单条消息的图片数量/总大小上限。
     */
    function checkAttachmentCandidates(files, existingItems, limits) {
      const active = { ...DEFAULT_ATTACHMENT_LIMITS, ...(limits || {}) };
      const items = Array.isArray(existingItems) ? existingItems : [];
      let imageCount = items.filter(item => item && item.kind === 'image').length;
      let imageBytes = items.filter(item => item && item.kind === 'image').reduce((sum, item) => sum + (Number(item.size) || 0), 0);
      let totalBytes = items.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
      const results = [];
      for (const file of files) {
        const name = String(file?.name || '未命名文件');
        const size = Math.max(0, Number(file?.size) || 0);
        if (attachmentIsImageFile(file)) {
          if (size > active.maxImageBytes) {
            results.push({ ok: false, name, reason: `图片大小 ${formatAttachmentSize(size)} 超过单张上限 ${formatAttachmentSize(active.maxImageBytes)}` });
            continue;
          }
          if (imageCount + 1 > active.maxImagesPerBatch) {
            results.push({ ok: false, name, reason: `图片数量超过单条消息上限（最多 ${active.maxImagesPerBatch} 张）` });
            continue;
          }
          if (imageBytes + size > active.maxMessageImageBytes) {
            results.push({ ok: false, name, reason: `图片累计大小超过上限 ${formatAttachmentSize(active.maxMessageImageBytes)}` });
            continue;
          }
          if (totalBytes + size > active.maxTotalBytes) {
            results.push({ ok: false, name, reason: `附件累计总大小超过上限 ${formatAttachmentSize(active.maxTotalBytes)}` });
            continue;
          }
          imageCount += 1;
          imageBytes += size;
          totalBytes += size;
          results.push({ ok: true, name, file, image: true });
          continue;
        }
        if (size > active.maxFileBytes) {
          results.push({ ok: false, name, reason: `文件大小 ${formatAttachmentSize(size)} 超过单文件上限 ${formatAttachmentSize(active.maxFileBytes)}` });
          continue;
        }
        if (totalBytes + size > active.maxTotalBytes) {
          results.push({ ok: false, name, reason: `附件累计总大小超过上限 ${formatAttachmentSize(active.maxTotalBytes)}` });
          continue;
        }
        totalBytes += size;
        results.push({ ok: true, name, file, image: false });
      }
      return results;
    }

    /**
     * 按当前保留的附件重新生成上下文文本，规则与后端 processBatch 的预算分配一致。
     * 单个移除/清空后重新组装，保证被移除附件不会残留在后续消息里。
     */
    function assembleAttachmentContext(items, limits) {
      const list = Array.isArray(items) ? items : [];
      const maxTotal = Number(limits?.maxTotalContextChars) > 0 ? Number(limits.maxTotalContextChars) : DEFAULT_ATTACHMENT_LIMITS.maxTotalContextChars;
      const maxSingle = Number(limits?.maxSingleContextChars) > 0 ? Number(limits.maxSingleContextChars) : DEFAULT_ATTACHMENT_LIMITS.maxSingleContextChars;
      const manifestLines = list.map((item, index) =>
        `${index + 1}. ${item.name}（类型：${item.kind}，大小：${item.size} B，状态：${item.status}${item.reason ? `，说明：${item.reason}` : ''}）${item.truncated ? ' [已截断]' : ''}`);
      const header = ['【附件上下文清单】', ...manifestLines].join('\n');
      let budget = Math.max(1000, maxTotal) - header.length;
      const contextBlocks = [];
      for (const item of list) {
        const content = item.text || item.summary || '';
        if (!String(content).trim()) continue;
        const label = `【附件：${item.name}】`;
        if (budget <= label.length + 20) {
          contextBlocks.push(`${label}\n[因上下文总预算耗尽，本附件正文未展开；处理状态见上方清单]`);
          continue;
        }
        const allowed = Math.min(budget - label.length - 1, maxSingle * 2);
        const body = content.length > allowed
          ? `${content.slice(0, allowed)}\n…[上下文预算截断：已保留前 ${allowed} 字符，完整文件请执行会话按引用读取]`
          : content;
        contextBlocks.push(`${label}\n${body}`);
        budget -= label.length + 1 + body.length + 2;
      }
      return `${header}\n\n${contextBlocks.join('\n\n')}`;
    }

    /** 可随消息发送/保存的合法附件：ok 与 empty（扫描件 PDF、暂无视觉描述的图片）保留，failed/unsupported 不进入消息。 */
    function isSendableAttachmentItem(item) {
      return Boolean(item) && (item.status === 'ok' || item.status === 'empty');
    }

    /** 由当前队列组装发送给后端的结果（items + 重新计算的 contextText + counts），并去掉仅前端使用的字段。 */
    function buildAttachmentResult(items, limits) {
      const valid = (Array.isArray(items) ? items : []).filter(isSendableAttachmentItem);
      if (valid.length === 0) return null;
      const counts = {};
      for (const item of valid) counts[item.status] = (counts[item.status] || 0) + 1;
      return {
        items: valid.map(item => {
          const copy = { ...item };
          delete copy._rawData;
          delete copy._rawMediaType;
          delete copy._contentHash;
          delete copy.preview;
          delete copy.attachmentRef;
          return copy;
        }),
        contextText: assembleAttachmentContext(valid, limits),
        counts,
      };
    }

    /** 归一化澄清 intent：字段缺失/非法回落为空字符串/空数组，与后端 limits 一致。 */
    function normalizeClientIntent(value) {
      const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      const textField = key => (typeof source[key] === 'string' ? source[key].trim().slice(0, 300) : '');
      const list = Array.isArray(source.notDoing)
        ? source.notDoing
            .filter(item => typeof item === 'string')
            .map(item => item.trim().slice(0, 120))
            .filter(Boolean)
            .slice(0, 5)
        : [];
      return { goal: textField('goal'), problem: textField('problem'), deliverable: textField('deliverable'), notDoing: list };
    }

    /** 归一化澄清 assumptions：最多 5 条、每条 ≤120 字。 */
    function normalizeClientAssumptions(value) {
      if (!Array.isArray(value)) return [];
      return value
        .filter(item => typeof item === 'string')
        .map(item => item.trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 5);
    }

    const ENTRY_LOCATION_VALUES = ['both', 'sidebar', 'settings'];
    const CLARIFY_MODES = ['light', 'thorough'];
    const UI_LANGUAGE_VALUES = ['auto', 'zh', 'en'];
    let sharedUiLanguageOverride = ''; // '' means follow DSH locale
    let sharedAutoJudgeEnabled = DEFAULT_SETTINGS.autoJudgeEnabled;
    const sharedUiListeners = new Set();
    function setSharedUiSettings({ uiLanguage, autoJudgeEnabled }) {
      sharedUiLanguageOverride = uiLanguage === 'auto' ? '' : uiLanguage;
      sharedAutoJudgeEnabled = autoJudgeEnabled;
      for (const fn of [...sharedUiListeners]) { try { fn(); } catch {} }
    }
    const LAUNCH_TARGETS = ['session', 'subagent'];
    const LAUNCH_TARGET_SUBAGENT = 'subagent';
    const LAUNCH_DEFAULTS = {
      launchTarget: 'session',
      workspaceId: 'auto',
      agentPreset: '',
      permissionPreset: '',
      sessionModelProvider: '',
      sessionModelName: '',
      parentSessionId: '',
    };
    const STATUS_FILTERS = ['all', 'doing', 'pending', 'rework', 'done', 'archived', 'trash'];
    const PRIORITY_VALUES = ['high', 'normal', 'low'];
    const HISTORY_KIND_KEYS = {
      created: 'historyCreated',
      submitted: 'historySubmitted',
      agent_dissent: 'historyAgentDissent',
      completed: 'historyCompleted',
      rejected: 'historyRejected',
      session: 'historySession',
      auto_unchecked: 'historyAutoUnchecked',
      updated: 'historyUpdated',
      archived: 'historyArchived',
      unarchived: 'historyUnarchived',
      machine_verified: 'historyMachineVerified',
      human_approved: 'historyHumanApproved',
      human_unapproved: 'historyHumanUnapproved',
      human_overridden: 'historyHumanOverridden',
      auto_dissent: 'historyAutoDissent',
      deleted: 'historyDeleted',
      restored: 'historyRestored',
      acceptance_checked: 'historyAcceptanceChecked',
      acceptance_unchecked: 'historyAcceptanceUnchecked',
      evidence_added: 'historyEvidenceAdded',
    };
    const HISTORY_ACTOR_KEYS = {
      system: 'historyBySystem',
      user: 'historyByUser',
      agent: 'historyByAgent',
      auto_judge: 'historyByAuto',
    };
    /** 8 个想法模板：标题与需求文案走词典，点击后同时填入 form.title 与 form.requirement。 */
    const IDEA_TEMPLATES = [
      { id: 'expense', titleKey: 'templateExpenseTitle', requirementKey: 'templateExpenseRequirement' },
      { id: 'schedule', titleKey: 'templateScheduleTitle', requirementKey: 'templateScheduleRequirement' },
      { id: 'resume', titleKey: 'templateResumeTitle', requirementKey: 'templateResumeRequirement' },
      { id: 'recipe', titleKey: 'templateRecipeTitle', requirementKey: 'templateRecipeRequirement' },
      { id: 'csv', titleKey: 'templateCsvTitle', requirementKey: 'templateCsvRequirement' },
      { id: 'countdown', titleKey: 'templateCountdownTitle', requirementKey: 'templateCountdownRequirement' },
      { id: 'todo', titleKey: 'templateTodoTitle', requirementKey: 'templateTodoRequirement' },
      { id: 'rename', titleKey: 'templateRenameTitle', requirementKey: 'templateRenameRequirement' },
    ];
    /** 复盘 Top 类别：固定 8 个类别 key 与词典键，同计数按此顺序稳定排序。 */
    const RETRO_CATEGORY_KEYS = [
      ['requirement', 'retroCategoryRequirement'],
      ['verification', 'retroCategoryVerification'],
      ['incomplete_fix', 'retroCategoryIncompleteFix'],
      ['ux', 'retroCategoryUx'],
      ['scope', 'retroCategoryScope'],
      ['data', 'retroCategoryData'],
      ['performance', 'retroCategoryPerformance'],
      ['other', 'retroCategoryOther'],
    ];
    const EMPTY_MODEL_CATALOG = { providers: [], errors: [], defaultRoute: null, sessionRoute: null };
    const EMPTY_LAUNCH_OPTIONS = {
      agentPresets: [],
      permissionPresets: [],
      permissionDefaultPreset: '',
      workspaces: [],
      defaults: { agentPreset: '', permissionPreset: '', workspaceId: 'auto' },
      current: null,
      parentSessions: [],
      subagentsAvailable: false,
      warnings: [],
    };
    const BUILTIN_PRESET_NAMES = {
      standard: { zh: '标准模式', en: 'Standard' },
      chat: { zh: '聊天模式', en: 'Chat' },
      ptc: { zh: 'PTC 模式', en: 'PTC' },
      minimal: { zh: '极简模式', en: 'Minimal' },
      cordis: { zh: '创造模式', en: 'Creator' },
    };
    const BUILTIN_PERMISSION_NAMES = {
      'read-only': { zh: '只读', en: 'Read only' },
      'workspace-write': { zh: '工作区可写', en: 'Workspace write' },
      'danger-full-access': { zh: '完全访问', en: 'Full access' },
      auto: { zh: '自动审批（Flash）', en: 'Auto-approve (Flash)' },
      'auto-approve': { zh: '自动审批（Flash）', en: 'Auto-approve (Flash)' },
    };

    /**
     * 客户端摘要投影：与服务端 listCard 保持一致，写操作返回完整卡片时也只把摘要放进列表，
     * 完整详情统一留在 detailCache。列表头部、筛选与搜索只依赖这些字段。
     */
    function summarizeCard(card) {
      if (!card || typeof card !== 'object') return null;
      const research = card.research && typeof card.research === 'object' ? card.research : null;
      const brief = card.reworkBrief && typeof card.reworkBrief === 'object' ? card.reworkBrief : null;
      const auto = card.autoCheck && typeof card.autoCheck === 'object' ? card.autoCheck : null;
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
        requiresNewSession: card.requiresNewSession === true,
        completionSummary: typeof card.completionSummary === 'string' ? card.completionSummary : '',
        completionSource: typeof card.completionSource === 'string' ? card.completionSource : '',
        lastFeedback: typeof card.lastFeedback === 'string' ? card.lastFeedback : '',
        createdAt: card.createdAt,
        updatedAt: card.updatedAt,
        revision: Number.isInteger(card.revision) && card.revision >= 1 ? card.revision : 1,
        deletedAt: typeof card.deletedAt === 'number' ? card.deletedAt : null,
        observation: card.observation && typeof card.observation === 'object' ? card.observation : null,
        autoCheck: auto ? {
          status: typeof auto.status === 'string' ? auto.status : '',
          at: Number.isFinite(auto.at) ? auto.at : 0,
          ...(typeof auto.sessionId === 'string' && auto.sessionId ? { sessionId: auto.sessionId } : {}),
          ...(Number.isInteger(auto.seq) ? { seq: auto.seq } : {}),
          ...(typeof auto.reason === 'string' && auto.reason ? { reason: auto.reason } : {}),
          ...(typeof auto.summary === 'string' && auto.summary ? { summary: auto.summary } : {}),
          ...(typeof auto.model === 'string' && auto.model ? { model: auto.model } : {}),
        } : null,
        research: research ? {
          status: research.status,
          at: Number.isFinite(research.at) ? research.at : 0,
          ...(typeof research.reason === 'string' && research.reason ? { reason: research.reason } : {}),
          sourceCount: Array.isArray(research.sources) ? research.sources.length : 0,
        } : null,
        reworkBrief: brief ? {
          issueCount: Array.isArray(brief.issues) ? brief.issues.length : 0,
        } : null,
        reworkCategoryCounts: card.reworkCategoryCounts && typeof card.reworkCategoryCounts === 'object'
          && !Array.isArray(card.reworkCategoryCounts)
          ? card.reworkCategoryCounts
          : {},
        acceptance: acceptanceProgress(card),
      };
    }

    /** 读取验收点总进度：优先用列表摘要的 acceptance，回退到详情里的 acceptanceItems。 */
    function acceptanceProgress(card) {
      const raw = card && card.acceptance && typeof card.acceptance === 'object' ? card.acceptance : null;
      if (raw) {
        const total = Number.isInteger(raw.total) && raw.total > 0 ? raw.total : 0;
        const checkedRaw = Number.isInteger(raw.checked) && raw.checked > 0 ? raw.checked : 0;
        return { total, checked: Math.min(total, checkedRaw) };
      }
      const items = Array.isArray(card?.acceptanceItems) ? card.acceptanceItems : [];
      return {
        total: items.length,
        checked: items.filter(item => item && item.humanChecked === true).length,
      };
    }

    // 历史卡片也可能有 machineVerified，只有明确的复核记录才显示独立通过。
    function deliveryInfo(card, text, autoJudgeEnabled) {
      const passed = card.machineVerified === true && card.autoCheck?.status === 'complete';
      const checkSummary = typeof card.autoCheck?.summary === 'string' ? card.autoCheck.summary.trim() : '';
      const pending = card.autoCheck?.status === 'pending';
      const completion = typeof card.completionSummary === 'string' ? card.completionSummary.trim() : '';
      const summary = pending ? checkSummary || completion : completion;
      const summaryLabel = pending || card.completionSource === 'agent_tool' ? text.agentSummaryLabel
        : card.completionSource === 'auto_judge' ? text.autoJudgeSummaryLabel : text.floatSummaryLabel;
      const hasVerdict = ['complete', 'incomplete', 'uncertain'].includes(card.autoCheck?.status);
      const checkLabel = hasVerdict ? text.autoJudgeSummaryLabel : text.unverifiedNote;
      let hint = '';
      if (!card.completed && !card.archived && typeof card.deletedAt !== 'number') {
        if (card.requiresNewSession) hint = text.newSessionRequired;
        else if (pending) hint = autoJudgeEnabled ? text.reviewPending : text.submissionUnverified;
      }
      return { passed, summary, summaryLabel, hint, checkLabel, checkSummary: checkSummary === summary ? '' : checkSummary };
    }

    /** 把服务端返回的设置补全为已知字段，忽略非法类型以免表单渲染出 NaN。 */
    function normalizeSettings(value) {
      const source = value && typeof value === 'object' ? value : {};
      const result = { ...DEFAULT_SETTINGS };
      for (const key of SETTING_BOOLEAN_KEYS) {
        if (typeof source[key] === 'boolean') result[key] = source[key];
      }
      for (const key of SETTING_INTEGER_KEYS) {
        if (Number.isInteger(source[key]) && source[key] > 0) result[key] = source[key];
      }
      if (typeof source.dataFile === 'string') result.dataFile = source.dataFile;
      for (const [providerKey, modelKey] of [['modelProvider', 'modelName'], ['judgeModelProvider', 'judgeModelName']]) {
        const provider = typeof source[providerKey] === 'string' ? source[providerKey].trim() : '';
        const model = typeof source[modelKey] === 'string' ? source[modelKey].trim() : '';
        if (provider && model) {
          result[providerKey] = provider;
          result[modelKey] = model;
        }
      }
      if (ENTRY_LOCATION_VALUES.includes(source.entryLocation)) result.entryLocation = source.entryLocation;
      if (CLARIFY_MODES.includes(source.clarifyMode)) result.clarifyMode = source.clarifyMode;
      if (UI_LANGUAGE_VALUES.includes(source.uiLanguage)) result.uiLanguage = source.uiLanguage;
      if (typeof source.researchSearchProvider === 'string') result.researchSearchProvider = source.researchSearchProvider.trim();
      for (const key of SETTING_STRING_KEYS) {
        if (typeof source[key] === 'string') result[key] = source[key].trim();
      }
      if (typeof source.defaultAgentPreset === 'string') result.defaultAgentPreset = source.defaultAgentPreset.trim();
      if (typeof source.defaultPermissionPreset === 'string') result.defaultPermissionPreset = source.defaultPermissionPreset.trim();
      if (typeof source.defaultWorkspaceId === 'string' && source.defaultWorkspaceId.trim()) {
        result.defaultWorkspaceId = source.defaultWorkspaceId.trim();
      }
      return result;
    }

    /** 设置对象 → 受控表单状态（数字统一转字符串，允许用户清空后重新输入）。 */
    function settingsToForm(settings) {
      const value = normalizeSettings(settings);
      const form = {
        clarifyEnabled: value.clarifyEnabled === true,
        clarifyMode: value.clarifyMode,
        autoJudgeEnabled: value.autoJudgeEnabled === true,
        defaultStartNewSession: value.defaultStartNewSession === true,
        researchEnabled: value.researchEnabled === true,
        dataFile: value.dataFile,
        modelProvider: value.modelProvider,
        modelName: value.modelName,
        judgeModelProvider: value.judgeModelProvider,
        judgeModelName: value.judgeModelName,
        entryLocation: value.entryLocation,
        uiLanguage: value.uiLanguage,
        researchSearchProvider: value.researchSearchProvider,
        defaultAgentPreset: value.defaultAgentPreset,
        defaultPermissionPreset: value.defaultPermissionPreset,
        defaultWorkspaceId: value.defaultWorkspaceId,
      };
      for (const key of SETTING_BOOLEAN_KEYS) form[key] = value[key] === true;
      for (const key of SETTING_INTEGER_KEYS) form[key] = String(value[key]);
      for (const key of SETTING_STRING_KEYS) form[key] = value[key];
      return form;
    }

    /** 受控表单状态 → 保存请求体；数字边界交给服务端统一校验并返回中文原因。 */
    function formToSettings(form) {
      const payload = {
        clarifyEnabled: form.clarifyEnabled === true,
        clarifyMode: CLARIFY_MODES.includes(form.clarifyMode) ? form.clarifyMode : 'thorough',
        autoJudgeEnabled: form.autoJudgeEnabled === true,
        defaultStartNewSession: form.defaultStartNewSession === true,
        researchEnabled: form.researchEnabled === true,
        dataFile: typeof form.dataFile === 'string' ? form.dataFile.trim() : '',
        modelProvider: typeof form.modelProvider === 'string' ? form.modelProvider.trim() : '',
        modelName: typeof form.modelName === 'string' ? form.modelName.trim() : '',
        judgeModelProvider: typeof form.judgeModelProvider === 'string' ? form.judgeModelProvider.trim() : '',
        judgeModelName: typeof form.judgeModelName === 'string' ? form.judgeModelName.trim() : '',
        entryLocation: ENTRY_LOCATION_VALUES.includes(form.entryLocation) ? form.entryLocation : 'both',
        uiLanguage: UI_LANGUAGE_VALUES.includes(form.uiLanguage) ? form.uiLanguage : 'auto',
        researchSearchProvider: typeof form.researchSearchProvider === 'string' ? form.researchSearchProvider.trim() : '',
        defaultAgentPreset: typeof form.defaultAgentPreset === 'string' ? form.defaultAgentPreset.trim() : '',
        defaultPermissionPreset: typeof form.defaultPermissionPreset === 'string' ? form.defaultPermissionPreset.trim() : '',
        defaultWorkspaceId: typeof form.defaultWorkspaceId === 'string' && form.defaultWorkspaceId.trim()
          ? form.defaultWorkspaceId.trim()
          : 'auto',
      };
      for (const key of SETTING_BOOLEAN_KEYS) payload[key] = form[key] === true;
      for (const key of SETTING_INTEGER_KEYS) payload[key] = Number(form[key]);
      for (const key of SETTING_STRING_KEYS) payload[key] = typeof form[key] === 'string' ? form[key].trim() : '';
      return payload;
    }

    /** 清洗服务端返回的模型目录，只保留页面渲染需要的字段。 */
    function normalizeModelCatalog(value) {
      const source = value && typeof value === 'object' ? value : {};
      const providers = (Array.isArray(source.providers) ? source.providers : []).map(provider => {
        if (!provider || typeof provider.id !== 'string' || !provider.id) return null;
        const models = (Array.isArray(provider.models) ? provider.models : [])
          .filter(model => model && typeof model.id === 'string' && model.id.length > 0)
          .map(model => ({
            id: model.id,
            name: typeof model.name === 'string' && model.name.trim() ? model.name.trim() : model.id,
          }));
        return {
          id: provider.id,
          name: typeof provider.name === 'string' && provider.name.trim() ? provider.name.trim() : provider.id,
          models,
          ...(typeof provider.error === 'string' && provider.error ? { error: provider.error } : {}),
        };
      }).filter(Boolean);
      const errors = (Array.isArray(source.errors) ? source.errors : [])
        .filter(item => item && typeof item.provider === 'string' && typeof item.message === 'string')
        .map(item => ({ provider: item.provider, message: item.message }));
      const normalizeRoute = route => (
        route && typeof route.provider === 'string' && route.provider && typeof route.model === 'string' && route.model
          ? { provider: route.provider, model: route.model }
          : null
      );
      const defaultRoute = normalizeRoute(source.defaultRoute);
      const sessionRoute = normalizeRoute(source.sessionRoute);
      return { providers, errors, defaultRoute, sessionRoute };
    }

    /** 清洗宿主 web 搜索提供方目录，保留下拉渲染需要的 id/title/description。 */
    function normalizeSearchProviders(value) {
      const seen = new Set();
      const result = [];
      for (const item of Array.isArray(value) ? value : []) {
        if (!item || typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id)) continue;
        seen.add(item.id);
        result.push({
          id: item.id,
          title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : item.id,
          description: typeof item.description === 'string' ? item.description : '',
        });
      }
      return result;
    }

    /** 模型选择的 option value 用 JSON 数组编码，避免 provider/model 含分隔符时冲突。 */
    function encodeModelRoute(provider, model) {
      return `route:${JSON.stringify([provider, model])}`;
    }

    function decodeModelRoute(value) {
      if (typeof value !== 'string' || !value.startsWith('route:')) return null;
      try {
        const parsed = JSON.parse(value.slice(6));
        if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') return null;
        return { provider: parsed[0], model: parsed[1] };
      } catch {
        return null;
      }
    }

    /** 清洗宿主返回的启动选项目录，保留下拉框渲染需要的字段。 */
    function normalizeLaunchOptions(value) {
      const source = value && typeof value === 'object' ? value : {};
      const agentPresets = (Array.isArray(source.agentPresets) ? source.agentPresets : [])
        .filter(preset => preset && typeof preset.id === 'string' && preset.id.length > 0)
        .map(preset => ({
          id: preset.id,
          name: typeof preset.name === 'string' && preset.name.trim() ? preset.name.trim() : preset.id,
          description: typeof preset.description === 'string' ? preset.description.trim() : '',
          isDefault: preset.isDefault === true,
        }));
      const permissionSource = source.permissionPresets && typeof source.permissionPresets === 'object'
        ? source.permissionPresets
        : {};
      const permissionPresets = (Array.isArray(permissionSource.options) ? permissionSource.options : [])
        .filter(option => option && typeof option.value === 'string' && option.value.length > 0)
        .map(option => ({
          value: option.value,
          name: typeof option.name === 'string' && option.name.trim() ? option.name.trim() : option.value,
          description: typeof option.description === 'string' ? option.description.trim() : '',
        }));
      const workspaces = (Array.isArray(source.workspaces) ? source.workspaces : [])
        .filter(workspace => workspace && typeof workspace.id === 'string' && workspace.id.length > 0)
        .map(workspace => ({
          id: workspace.id,
          title: typeof workspace.title === 'string' && workspace.title.trim() ? workspace.title.trim() : workspace.id,
          path: typeof workspace.path === 'string' ? workspace.path : '',
        }));
      const defaults = source.defaults && typeof source.defaults === 'object' ? source.defaults : {};
      const currentSource = source.current && typeof source.current === 'object' && typeof source.current.sessionId === 'string'
        ? source.current
        : null;
      return {
        agentPresets,
        permissionPresets,
        permissionDefaultPreset: typeof permissionSource.defaultPreset === 'string' ? permissionSource.defaultPreset : '',
        workspaces,
        defaults: {
          agentPreset: typeof defaults.agentPreset === 'string' ? defaults.agentPreset : '',
          permissionPreset: typeof defaults.permissionPreset === 'string' ? defaults.permissionPreset : '',
          workspaceId: typeof defaults.workspaceId === 'string' && defaults.workspaceId ? defaults.workspaceId : 'auto',
        },
        current: currentSource ? {
          sessionId: currentSource.sessionId,
          workspaceId: typeof currentSource.workspaceId === 'string' ? currentSource.workspaceId : '',
          permissionPreset: typeof currentSource.permissionPreset === 'string' ? currentSource.permissionPreset : '',
        } : null,
        parentSessions: (Array.isArray(source.parentSessions) ? source.parentSessions : [])
          .filter(item => item && typeof item.sessionId === 'string' && item.sessionId.length > 0)
          .map(item => ({
            sessionId: item.sessionId,
            title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : item.sessionId,
            cwd: typeof item.cwd === 'string' ? item.cwd : '',
            running: item.running === true,
            permissionPreset: typeof item.permissionPreset === 'string' ? item.permissionPreset : '',
            updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
          })),
        subagentsAvailable: source.subagentsAvailable === true,
        warnings: (Array.isArray(source.warnings) ? source.warnings : []).filter(item => typeof item === 'string' && item),
      };
    }

    function builtinLabel(map, id, lang) {
      return map[id] ? map[id][lang] || map[id].zh : '';
    }

    function agentPresetLabel(catalog, id, lang) {
      if (!id) return '';
      const found = catalog.agentPresets.find(item => item.id === id);
      if (found && found.name && found.name !== id) return found.name;
      return builtinLabel(BUILTIN_PRESET_NAMES, id, lang) || found?.name || id;
    }

    function permissionPresetLabel(catalog, id, lang) {
      if (!id) return '';
      const found = catalog.permissionPresets.find(item => item.value === id);
      if (found && found.name && found.name !== id) return found.name;
      return builtinLabel(BUILTIN_PERMISSION_NAMES, id, lang) || found?.name || id;
    }

    function workspaceLabel(catalog, id, lang) {
      if (!id || id === 'auto') return '';
      if (id === 'none') return '';
      const found = catalog.workspaces.find(item => item.id === id);
      return found ? found.title : '';
    }

    function cleanLaunchForm(value) {
      const source = value && typeof value === 'object' ? value : {};
      return {
        launchTarget: source.launchTarget === 'subagent' ? 'subagent' : 'session',
        workspaceId: typeof source.workspaceId === 'string' && source.workspaceId ? source.workspaceId : 'auto',
        agentPreset: typeof source.agentPreset === 'string' ? source.agentPreset : '',
        permissionPreset: typeof source.permissionPreset === 'string' ? source.permissionPreset : '',
        sessionModelProvider: typeof source.sessionModelProvider === 'string' ? source.sessionModelProvider : '',
        sessionModelName: typeof source.sessionModelName === 'string' ? source.sessionModelName : '',
        parentSessionId: typeof source.parentSessionId === 'string' ? source.parentSessionId : '',
      };
    }

    function preferredParentSessionId(catalog) {
      if (catalog.current?.sessionId) return catalog.current.sessionId;
      return catalog.parentSessions[0]?.sessionId || '';
    }

    const DICTS = {
      zh: {
        title: '做出来',
        rightbarGuideDescription: '在右侧栏管理任务：澄清需求、执行、人工签收与返工',
        eyebrow: 'MAKEIT · 从想法到成品',
        subtitle: '说一个想法，AI 先查资料、问清边界，再开新会话把看得见的成品做出来。你看成品说行或不行，不满意就写反馈让它一次改完。',
        refresh: '刷新',
        refreshing: '刷新中…',
        retry: '重试',
        listLabel: '任务卡片列表',
        loading: '正在加载任务卡片…',
        loadFailed: '加载任务卡片失败',
        detailMoreLoading: '正在加载更多详情…',
        detailLoadFailed: '详情加载失败',
        actionFailed: '操作失败',
        closeNotice: '关闭',
        composeTitle: '说说你想做的东西',
        composeHint: '说说你想拿到什么。需求清楚就直接确认，有关键取舍才提问。',
        composeShow: '展开',
        composeHide: '收起',
        composeShowAria: '展开新建任务表单',
        composeHideAria: '收起新建任务表单',
        titleLabel: '标题（可选）',
        titlePlaceholder: '例如：给爸妈做一个记账小网页',
        requirementLabel: '原始需求',
        requirementPlaceholder: '例如：做一个能拖入 Excel 自动汇总的报销表网页，打开就能看到汇总表。越具体越准。',
        startNowLabel: '创建后立即开始做',
        startNowHint: '勾选后会新建会话并发送首轮任务提示词',
        create: '创建任务卡片',
        creating: '创建中…',
        errRequirementRequired: '请先填写原始需求。',
        errTitleTooLong: '标题不能超过 120 个字符。',
        statusDone: '已完成',
        statusRework: '待返工',
        statusDoing: '进行中',
        statusDeleted: '已删除',
        statusPendingConfirm: '待确认',
        approveHint: '查看成品并核对验收点，满意后勾选签收',
        awaitMachineHint: '尚未通过独立复核，勾选后需确认人工覆写',
        archivedCheckboxHint: '请先恢复归档，再勾选完成',
        deletedCheckboxHint: '卡片在回收站，请先恢复后再操作',
        unapproveHint: '取消人工完成确认（不启动返工会话）',
        dualSignHint: '回合结束后独立复核。请查看成品并逐项核对，满意后勾选签收。未通过复核时可确认人工覆写。',
        machineVerifiedPending: '请查看成品，逐项核对后勾选签收。',
        machineVerifiedLabel: '独立复核通过',
        reviewUnavailable: '未核实 · 尚无通过记录',
        reviewPending: '执行者已报验，待复核。',
        submissionUnverified: '未核实。自动复核已关闭。核对成品和验收点后，可勾选签收并确认人工覆写。',
        newSessionRequired: '需求已修改，旧会话不能报验。请开启新会话继续。',
        unverifiedNote: '未核实的说明',
        reviewDisabled: '独立复核已关闭。请自行核对成品和验收点，满意后可勾选并确认人工覆写。',
        signOffLabel: '你已签收',
        judgeReasonLabel: '判定依据',
        judgeModelLabel: '判定模型',
        overriddenBadge: '人工覆写',
        overriddenLabel: '人工覆写完成',
        overriddenHint: '你已手动签收。如需返工，请先取消勾选并填写反馈。',
        overrideConfirmLabel: '确认人工覆写完成？',
        overrideConfirmPrompt: '尚未通过独立复核。确认后将记录为人工覆写完成。再次点击复选框可取消签收。',
        confirmOverride: '确认人工覆写完成',
        confirmingOverride: '正在记录…',
        dissentLabel: '模型后续异议（仅供参考）',
        dissentFrozenNote: '你的人工确认已冻结完成状态，不会被自动撤销；如需返工，请先取消勾选并填写反馈。',
        noticeApproved: '已签收，任务已完成。',
        noticeOverridden: '已记录人工覆写签收。',
        noticeUnapproved: '已取消完成确认，未启动返工。',
        noticeAcceptanceChecked: '已确认验收点：{text}',
        noticeAcceptanceUnchecked: '已取消验收点：{text}',
        acceptanceHeading: '验收点（{checked}/{total}）',
        acceptanceCheckboxAria: '验收点：{text}',
        acceptanceSourceResearch: '功课',
        acceptanceSourceRequirement: '需求',
        acceptanceSourceRework: '返工单',
        acceptanceAgentEvidence: '执行方提交的证据',
        acceptanceReviewEvidence: '复核依据',
        acceptanceVerdictMet: '复核已满足',
        acceptanceVerdictUnmet: '复核未满足',
        acceptanceVerdictUncertain: '复核未确定',
        acceptanceVerdictNone: '未核实',
        acceptanceGatePrompt: '还有 {count} 个验收点未勾选，请先逐条确认',
        acceptanceDisabledCompleted: '已完成，取消完成确认后才能修改验收点',
        acceptanceDisabledArchived: '已归档，恢复后才能修改验收点',
        acceptanceDisabledDeleted: '卡片在回收站，恢复后才能修改验收点',
        acceptanceHowToDeliverable: '预期交付物与入口',
        acceptanceHowToRun: '如何打开和验证（建议）',
        acceptanceHowToCopy: '复制',
        acceptanceHowToCopied: '已复制',
        acceptanceHowToCopyFailed: '复制失败，请手动选择文本复制',
        historyAcceptanceChecked: '确认验收点',
        historyAcceptanceUnchecked: '取消确认验收点',
        historyEvidenceAdded: '挂上验收证据',
        historyMachineVerified: '机器验收记录',
        historySubmitted: '执行者报验',
        historyAgentDissent: '执行者提出异议（保留人工签收）',
        historyHumanApproved: '用户签收',
        historyHumanOverridden: '人工覆写签收',
        historyHumanUnapproved: '人工取消完成',
        historyAutoDissent: '模型后续异议（未撤销人工确认）',
        historyDeleted: '移入回收站',
        historyRestored: '从回收站恢复',
        checkboxHint: '勾选签收，未通过复核时需确认人工覆写',
        requirementHeading: '原始需求',
        lastFeedbackLabel: '最近反馈',
        agentSummaryLabel: '执行自述 · 完成说明',
        createdAtLabel: '创建于',
        reworkCountLabel: '返工次数',
        sessionsLabel: '关联会话',
        noSessions: '尚无会话',
        sessionLabel: '会话',
        openSessionHint: '点击打开对应会话',
        rejectCompleted: '不满意 / 检查不通过',
        rejectIncomplete: '补充反馈并返工',
        startTask: '开始任务（新会话）',
        starting: '正在开启…',
        splitButton: '拆成几步',
        splitDialogTitle: '拆成几步：{title}',
        splitDialogIntro: '候选步骤（2–5 步，可改标题、删除或上下移动）',
        splitPlanning: '正在规划步骤…',
        splitPlanFailed: '分步规划失败',
        splitPlanEmpty: '没有拿到可用的分步步骤，请重试',
        splitRetry: '重新规划',
        splitStepHeading: '第 {step} 步',
        splitTitleLabel: '步骤标题（≤40 字）',
        splitTitlePlaceholder: '这一票的短标题',
        splitDeliverableLabel: '本步交付',
        splitAcceptanceLabel: '本步验收',
        splitMoveUp: '上移',
        splitMoveDown: '下移',
        splitRemove: '删除',
        splitSubmit: '拆成 {count} 张子卡',
        splitSubmitting: '正在拆分…',
        splitAccepted: '已拆成 {count} 张子卡，请按顺序完成。',
        splitStepsEmpty: '至少保留 1 步',
        splitStepsIncomplete: '每一步的标题、交付和验收都不能为空',
        splitChildrenHeading: '子卡清单',
        splitChildRow: '第 {step} 步 · {title} · {status}',
        splitStatusNotStarted: '未开始',
        splitStatusWaiting: '等第 {step} 步',
        splitStatusPending: '待确认',
        splitStatusDone: '已完成',
        splitWaitPrevious: '等第 {step} 步完成',
        splitParentBlocked: '这张卡已经拆成 {count} 步，请从子卡按顺序做',
        splitStepBadge: '第 {step} 步',
        splitClose: '关闭',
        feedbackPromptCompleted: '哪里不满意？',
        feedbackPromptIncomplete: '哪里没做好或需要调整？',
        feedbackPlaceholder: '写出具体问题和期望，例如：手机宽度下按钮被遮挡；没有运行测试就勾选了完成……',
        submitFeedback: '提交反馈并开启返工新会话',
        submitting: '正在提交…',
        cancel: '取消',
        errFeedbackRequired: '请先填写哪里不满意。',
        lastPrompt: '最近一次发送给新会话的提示词',
        promptTokensSummary: '本次提示词 Token：{count}（含计数元数据 {total}）',
        promptTokensSummaryApprox: '本次提示词 Token：≈{count}（估算）（含计数元数据 {total}）',
        promptTokensShort: '提示词 {count} tokens',
        promptTokensShortApprox: '提示词 ≈{count} tokens',
        promptTokenPreview: '预计提示词 Token：{count}',
        promptTokenPreviewApprox: '预计提示词 Token：≈{count}（估算）',
        promptTokenPreviewHint: '将发送给新会话的提示词正文（按所选/默认会话模型的分词器统计；估算模型带 ≈）；不含系统消息与工具定义',
        promptPreviewToggle: '查看将发送的提示词',
        promptPreviewTruncated: '…（预览已截断，实际提示词更长）',
        emptyTitle: '还没有想做的事',
        emptyBody: '把想做的事写下来：AI 会先查资料、问清边界，再开始做；做出来你看成品决定行不行。也可以直接点下面的模板开始。',
        guideStep1: '① 说一个想法，或点下面的模板',
        guideStep2: '② 确认理解和验收点，启动后等待交付',
        guideStep3: '③ 查看成品，满意就签收，有问题写反馈',
        guideNote: '卡片保存在本机。模型和联网功能会按设置处理相关内容。',
        templatesHeading: '从模板开始',
        templateExpenseTitle: '个人记账网页',
        templateExpenseRequirement: '做一个个人记账网页：能记一笔支出（金额、分类、备注、日期），按月显示明细并自动合计；数据保存在浏览器本地，刷新不丢失；告诉我怎么打开和验证。',
        templateScheduleTitle: '每周课程表网页',
        templateScheduleRequirement: '做一个每周课程表网页：能录入课程（名称、星期、节次、地点），按周显示课表，并支持打印；告诉我怎么打开、录入和验证。',
        templateResumeTitle: '一页个人简历网页',
        templateResumeRequirement: '做一页可直接打印成 A4 的个人简历网页：能填写姓名、简介、技能和项目经历，排版清晰；告诉我怎么打开、填写和验证打印效果。',
        templateRecipeTitle: '家庭菜谱网页',
        templateRecipeRequirement: '做一个家庭菜谱网页：能记录菜名、食材、步骤和耗时，并支持按食材搜索；告诉我怎么打开、添加菜谱和验证搜索结果。',
        templateCsvTitle: 'CSV 数据小看板',
        templateCsvRequirement: '做一个 CSV 数据小看板：拖入 CSV 文件后自动识别表头，画出柱状图或折线图并显示汇总数字；告诉我怎么打开和验证。',
        templateCountdownTitle: '纪念日倒计时网页',
        templateCountdownRequirement: '做一个纪念日倒计时网页：能添加事件和日期，显示距今还剩多少天，并把最近的事件置顶；告诉我怎么打开、添加和验证。',
        templateTodoTitle: '待办清单网页',
        templateTodoRequirement: '做一个待办清单网页：支持新增、删除、修改和勾选待办事项，按日期分组显示，刷新页面后数据不丢失；告诉我怎么打开和验证。',
        templateRenameTitle: '批量改文件名的小工具',
        templateRenameRequirement: '做一个批量改文件名的小工具：选择一个文件夹，按规则预览改名结果，确认后再执行，并写清怎么运行和验证。',
        noticeCreatedStarted: '已创建任务卡片并开启新会话。',
        noticeCreatedNoStart: '已创建任务卡片。之后可以点击「开始任务（新会话）」。',
        noticeStarted: '已开启新会话并发送任务提示词。',
        noticeStartFailed: '新会话启动失败：',
        noticeReviseStarted: '已取消勾选，并根据反馈重新生成提示词、开启返工新会话。',
        noticeReviseFailed: '已取消勾选并保留新提示词，但新会话启动失败：',
        noticeOpenUnavailable: '未能自动跳转到新会话，请在左侧会话列表手动打开：',
        analyzing: '分析需求中…',
        clarifyHeading: '需求澄清',
        clarifyIntro: '只需回答影响交付、重要偏好或权限的问题。可以删除无关问题，也可以保留已填答案并按推荐补齐。',
        clarifyOptionsLabel: '回答选项（点击选择）',
        clarifyOtherLabel: '其他',
        clarifyOtherPlaceholder: '以上选项不合适时，可在这里自行填写回答',
        clarifyFreeAnswerLabel: '回答',
        clarifyFreeAnswerPlaceholder: '在这里填写你的回答',
        clarifyAnswerLabel: '补充说明（可选）',
        clarifyAnswerPlaceholder: '可补充整体说明；未选选项时也可在这里按题号逐条回答（如「1. … 2. …」）。',
        clarifySubmit: '提交回答，继续澄清',
        clarifySubmitting: '正在分析需求…',
        clarifyCancel: '取消澄清',
        clarifyErrAnswer: '请先回答上面的问题。',
        clarifyErrRefined: '澄清后的需求不能为空。',
        clarifyDeleteQuestion: '删除问题',
        clarifyNoQuestions: '已删除全部问题。可以点击下方「直接生成需求」继续，或取消后重新填写。',
        clarifyGenerateFinal: '直接生成需求',
        clarifyContinueHint: '请先完成上方需求澄清',
        clarifyReviewHeading: '确认需求边界',
        clarifyReviewIntro: '请核对目标、交付物和验收方式。可在下方正文中修改默认选择，确认后才会创建卡片。',
        clarifyReviewLabel: '确认后的需求（可继续修改）',
        clarifyIntentTitle: '我理解的是',
        clarifyIntentGoal: '目标',
        clarifyIntentProblem: '要解决的问题',
        clarifyIntentDeliverable: '交付物与入口',
        clarifyIntentNotDoing: '明确不做',
        clarifyIntentAssumptions: '默认选择（可改）',
        clarifyChecks: '验收点预览',
        clarifyHowTo: '建议验证方式',
        clarifyExpected: '预期交付物（参考）',
        clarifyConfirm: '确认并创建任务卡片',
        reframe: '换个说法',
        reframing: '在想换个说法…',
        reframeFailed: '换个说法失败',
        reframeFramings: '候选说法',
        reframeTerms: '行话',
        reframeAnalogies: '邻域类比',
        reframeBlindSpots: '你可能没想到',
        reframeRewritten: '换了个说法',
        reframeAdopt: '采用这段描述',
        reframeSource: '来源',
        skillPickerLabel: '本机技能推荐（按匹配度排序）',
        skillRecommendedTitle: '本机技能推荐',
        skillOthersTitle: '其他技能（{count} 个）',
        skillSearchPlaceholder: '搜索技能名、说明或命中词…',
        skillChosenHint: '已选 {count} 个；不确定就留空。',
        skillSummaryLabel: '本次展示 {shown} / 共 {total} 个本机技能；换一批可轮换下一组。',
        skillNextBatch: '换一批',
        skillFilterAll: '全部',
        skillFilterRecommended: '推荐优先',
        skillFilterAttention: '需注意',
        skillFilterSelected: '已勾选',
        skillBadgeInstalled: '已安装',
        skillBadgeIncompatible: '不兼容',
        skillBadgeHighRisk: '高风险',
        skillBadgeLocalReason: '本地评分',
        skillBadgeModelReason: '模型重评',
        skillScenariosLabel: '适用场景',
        skillSourceLabel: '来源',
        skillSourceProject: '项目',
        skillSourceUser: '用户',
        skillSourceBundled: '内置',
        skillDetailToggle: '查看详情',
        skillDetailHide: '收起详情',
        skillDetailLoading: '正在读取技能正文…',
        skillDetailFailed: '读取技能详情失败',
        skillDetailPath: '技能文件',
        skillDetailBody: 'SKILL.md 正文（节选）',
        skillOpenInstall: '在技能管理中查看',
        skillRiskNote: '安全提示（静态扫描，不替代人工审查）',
        skillIncompatibleNote: '不兼容原因',
        skillRerankFallback: '模型重排未生效，当前显示本地检索评分。',
        skillEmpty: '本机技能目录没有可扫描的 SKILL.md。',
        skillNoMatch: '没有符合当前筛选的技能；可清空搜索或切换到「全部」。',
        skillEmptyRequirement: '先填写需求，确认页会按需求对本机技能打分并排序。',
        skillInstallHint: '本机已有技能均已安装；管理与安装入口沿用 DSH 现有页面，本插件不自行实现安装流程。',
        skillAutoSelected: '已按 80 分及以上自动勾选 {count} 个；可随时调整。',
        directiveLabel: '执行模式',
        directiveNone: '不需要',
        directiveNoneHint: '按普通任务执行，不额外进入目标或计划模式。',
        directiveGoal: '目标',
        directiveGoalHint: '让执行会话建立一个跨轮持续的目标，适合多轮才能做完的长任务。',
        directivePlan: '计划',
        directivePlanHint: '让执行会话先进入计划模式，出计划后再动手。',
        directiveGoalPlaceholder: '例如：把报销表网页做到能拖入 Excel 并显示汇总表',
        directivePlanPlaceholder: '例如：先列出要改的文件与验证方式，等我确认再动手',
        directiveFailedNote: '上次未能进入所选模式，本次已按提示词要求执行。',
        clarifySkipped: '澄清模型暂不可用，已保留当前需求；你可以直接修改并确认创建。',
        clarifyWhy: '为什么问',
        clarifyImpact: '影响',
        clarifyRecommendReason: '推荐理由',
        clarifyRecommended: '推荐',
        clarifyUseRecommended: '按推荐',
        clarifyContinueRecommended: '按推荐继续',
        clarifySkipRecommended: '跳过提问，直接按推荐生成',
        researchHeading: '功课单',
        researchStatusOk: '已完成联网功课',
        researchStatusSkipped: '未执行联网功课',
        researchStatusError: '联网功课失败，已降级继续',
        researchingBadge: '正在整理需求…',
        researchHow: '通常怎么做',
        researchRefs: '参考设计与来源',
        researchDeliverable: '预期交付物',
        researchFindings: '来源核对',
        researchSingle: '单一来源',
        researchConflicting: '存在分歧',
        researchMultiple: '多来源',
        researchHowToRun: '建议验证方式',
        researchAcceptance: '验收参考',
        researchOpenQuestions: '资料留下的问题',
        researchExpertExtras: '可选建议（不计入验收）',
        researchSources: '来源',
        researchFramings: '可能是',
        researchTerms: '行话',
        researchBlindSpots: '你可能没想到',
        researchAnalogies: '邻近领域类比',
        researchBreaks: '到哪不成立',
        sttEntryLabel: '语音输入',
        sttRecordStart: '录音',
        sttRecordStop: '停止录音',
        sttUploadLabel: '选择音频文件转写',
        sttRecordingHint: '正在录音…说完点击「停止录音」即自动转写',
        sttTranscribing: '正在语音识别…',
        sttPanelTitle: '语音识别结果（请校对确认后注入需求）',
        sttConfirmTranscript: '确认转写并追加到需求',
        sttCancelTranscript: '丢弃这条转写',
        sttEngineLabel: '语音识别引擎',
        sttEngineAuto: '自动（优先宿主 speechToText，缺失时用本地引擎）',
        sttEngineHost: '宿主统一语音服务 (speechToText)',
        sttEngineLocal: '本地 faster-whisper 离线识别',
        sttEngineExternal: '外部 STT 命令（可替换引擎）',
        sttHostMissingNote: '宿主未挂载 speechToText；可在下方切换本地/外部引擎，或安装宿主 voice-input bundle。',
        sttHostReadyNote: '宿主统一语音服务 speechToText 已就绪。',
        settingSttCommand: '外部 STT 命令（{input} 为音频路径）',
        settingSttPythonPath: '本地 STT Python 路径',
        settingSttModelDir: '本地 Whisper 模型目录',
        attachmentEntryLabel: '添加附件（图片 / PDF / DOCX / TXT / ZIP）',
        attachmentProcessing: '附件解析中…',
        attachmentClearAll: '清空附件',
        attachmentListTitle: '附件处理状态与清单（建卡前确认）',
        attachmentStatusOk: '已解析',
        attachmentStatusEmpty: '内容为空/扫描件',
        attachmentStatusFailed: '失败',
        attachmentStatusUnsupported: '不支持',
        attachmentStatusCancelled: '已取消',
        multiSelectHint: '可多选（可同时点选多个组合适用的选项），并可在下方补充自定义说明',
        jobQueueTitle: '并行做功课任务',
        jobQueueEmpty: '还没有进行中的点子。提交一个点子后，它会在后台做功课；你可以立刻继续提交下一个（默认同时做 3 个，其余排队）。',
        jobStatusQueued: '排队中',
        jobStatusProcessing: '做功课中',
        jobStatusNeedsClarification: '待你回答澄清',
        jobStatusReview: '待确认需求',
        jobStatusDone: '已建卡',
        jobStatusCancelled: '已取消',
        jobStatusError: '出错（可重试）',
        jobAnswerSubmit: '提交回答，继续后台分析',
        jobConfirmCreate: '确认需求并创建卡片',
        jobCancelBtn: '取消',
        jobRetryBtn: '重试',
        jobRemoveFromList: '知道了',
        settingMaxConcurrentJobs: '同时做功课的最大任务数',
        settingMaxConcurrentJobsHint: '超出后自动排队；页面刷新或关闭不影响后台继续执行',
        settingSttTimeoutMs: '语音识别超时（毫秒）',
        settingAttachmentMaxFileMB: '附件单文件上限（MB）',
        settingAttachmentMaxTotalMB: '附件总量上限（MB）',
        settingAttachmentContextChars: '附件上下文预算（字符）',
        settingAttachmentMaxSingleChars: '附件单文件正文上限（字符）',
        settingVisionLabel: '图片识别（视觉理解）',
        settingVisionHint: '图片会先交给上方「需求澄清使用的模型」（若它支持图片输入且宿主附件服务可用）；否则调用这里的 OpenAI 兼容视觉接口。保存后立即生效。',
        settingVisionBaseUrl: '图片识别接口地址（OpenAI 兼容）',
        settingVisionBaseUrlHint: '例如本机 Ollama：http://127.0.0.1:11434/v1；云端接口通常以 /v1 结尾。',
        settingVisionModel: '图片识别模型',
        settingVisionModelHint: '例如 qwen3.5:4b、qwen-vl-plus；留空恢复默认。',
        settingVisionApiKey: '图片识别 API Key',
        settingVisionApiKeyHint: '本机 Ollama 可填 ollama；云端填对应 API Key（保存在本机插件配置中）。',
        settingResearchMaxRounds: '做功课检索轮次预算',
        settingResearchMaxRoundsHint: '默认自动多路检索并交叉对比来源；设为 1 可减少轮次，搜索失败自动降级不阻塞流程',
        statusNotStarted: '待开工',
        reworkHeading: '一次性返工单',
        reworkScope: '本轮范围',
        reworkAcceptance: '验收点',
        severityBlocker: '阻断',
        severityMajor: '主要',
        severityMinor: '次要',
        settingResearchEnabled: '建卡前自动联网做功课',
        settingResearchEnabledHint: '先用检索整理通常做法、成品面与验收点；搜索或模型失败只降级提示，不阻塞创建',
        settingResearchMaxQueries: '最多检索式数量',
        settingResearchMaxSources: '最多来源数量',
        settingResearchProvider: '联网功课搜索提供方',
        settingResearchProviderDefault: '跟随 DSH 宿主设置',
        settingResearchProviderUnknown: '{id}（当前未注册）',
        settingResearchProviderHint: '默认跟随 DSH 当前 web 搜索提供方；也可以选择宿主已注册的搜索提供方（包括其他搜索插件注册的引擎）。',
        cardDetailsShow: '展开详情',
        cardDetailsHide: '收起详情',
        moreActions: '更多操作',
        newTaskAction: '新建任务',
        observeAction: '感知会话',
        existingHeading: '感知现有会话',
        existingShow: '展开',
        existingHide: '收起',
        existingShowAria: '展开感知现有会话列表',
        existingHideAria: '收起感知现有会话列表',
        existingHint: '选择一个尚未归档的现有会话纳入卡片：插件会读取会话内容和回合状态自动判断完成度；运行中的会话在回合结束后判断。支持搜索与翻页，每页 {pageSize} 个；已归档会话不会被读取。',
        existingLoading: '正在读取现有会话…',
        existingEmpty: '没有发现尚未关联的未归档现有会话。',
        existingSearchLabel: '搜索现有会话',
        existingSearchPlaceholder: '搜索标题、工作目录或会话 ID',
        existingSearchClear: '清空',
        existingSearchEmpty: '没有匹配搜索条件的现有会话。',
        existingPagerLabel: '现有会话分页',
        existingPageInfo: '第 {page} / {totalPages} 页 · 共 {total} 个会话',
        existingPagePrev: '上一页',
        existingPageNext: '下一页',
        existingFailed: '读取现有会话失败',
        existingImport: '纳入感知',
        existingImporting: '正在感知…',
        existingRunning: '运行中',
        existingLive: '活跃',
        existingNoTitle: '未命名会话',
        existingCreatedAt: '创建于',
        noticeImportedCompleted: '已把现有会话纳入任务卡片，并判断任务已完成。',
        noticeImportedWaiting: '已把现有会话纳入任务卡片；会话仍在运行，回合结束后会自动判断。',
        noticeImportedObserving: '已把现有会话纳入任务卡片，正在监听后续回合自动判断。',
        autoJudgeSummaryLabel: '复核结论',
        perceiveLabel: '独立复核',
        perceiveResultLabel: '复核结论',
        perceiveEvaluating: '正在复核本轮结果…',
        perceiveWaiting: '会话仍在运行，等待本轮结束。',
        perceiveSkipped: '本轮没有可复核的新结果。',
        perceiveError: '复核失败，未核实。',
        perceiveIncomplete: '未通过。',
        perceiveUncertain: '未核实。',
        perceiveRunning: '关联会话运行中',
        clarifyDisabled: '自动需求澄清已在设置中关闭，已直接使用你填写的原始需求；可以修改后确认创建。',
        settings: '设置',
        settingsTitle: '做出来设置',
        settingsIntro: '调整需求澄清、自动感知和界面行为。保存后立即生效并持久化到当前 DSH profile。',
        settingsLoading: '正在读取设置…',
        settingsRefreshing: '正在刷新设置…',
        settingsLoadFailed: '读取设置失败',
        settingsUnavailable: '当前环境无法在面板内保存设置，下面显示的是当前生效值。',
        settingsSave: '保存设置',
        settingsSaving: '保存中…',
        settingsCancel: '取消',
        settingsReset: '恢复默认值',
        settingsResetNote: '已填入默认值，点击「保存设置」后生效。',
        settingsSaved: '设置已保存并立即生效。',
        settingShowAdvanced: '显示高级设置',
        settingHideAdvanced: '收起高级设置',
        settingAdvancedHint: '高级：澄清轮数/题数、做功课细节、并发队列、语音与附件、视觉、超时、数据文件',
        envCheckButton: '检测本机能力',
        envCheckRunning: '正在检测…',
        envCheckPython: 'Python 文档解析',
        envCheckFfmpeg: 'ffmpeg',
        envCheckWhisper: '本地语音转写',
        envCheckVision: '视觉理解',
        envCheckFailed: '本机能力检测失败',
        evolutionOpen: '复盘与改进',
        evolutionTitle: '复盘与改进',
        evolutionProblems: '反复被纠正的问题',
        evolutionGenerate: '生成改进建议',
        evolutionGenerating: '正在生成…',
        evolutionProposals: '改进建议',
        evolutionRules: '生效规则',
        evolutionAccept: '采纳',
        evolutionDismiss: '忽略',
        evolutionEnable: '启用',
        evolutionDisable: '停用',
        evolutionDelete: '删除',
        evolutionEnforceAcceptance: '验收点',
        evolutionEnforcePrompt: '提示词',
        evolutionHits: '已生效 {count} 次',
        evolutionEvidenceCards: '历史 {count} 张卡',
        evolutionEmptyProposals: '还没有改进建议',
        evolutionEmptyRules: '还没有规则',
        evolutionRecentRetro: '最近回顾',
        evolutionEmptyRetro: '还没有回顾',
        retroAreaNavigation: '导航',
        retroAreaChecks: '自动检查',
        retroAreaStandards: '编码标准',
        retroAreaInfo: '信息获取',
        evolutionGenerateFailed: '生成改进建议失败',
        evolutionNoPending: '没有待处理的建议',
        evolutionNoProblems: '还没有反复出现的问题',
        evolutionClose: '关闭',
        evolutionCanGenerate: '可生成建议',
        evolutionRuleHint: '验收点=以后每张新卡自动加这条验收点；提示词=注入对应环节',
        evolutionStatusActive: '生效中',
        evolutionStatusDisabled: '已停用',
        evolutionActionFailed: '操作失败',
        settingsSectionClarify: '需求澄清',
        settingsSectionPerceive: '自动感知与刷新',
        settingsSectionGeneral: '任务与数据',
        settingsSectionModel: '辅助模型',
        settingsSectionUi: '界面与入口',
        settingClarifyEnabled: '创建前自动澄清需求',
        settingClarifyEnabledHint: '关闭后点击创建会直接进入需求确认，不调用模型追问。',
        settingInputPrediction: '输入框智能补全',
        settingInputPredictionHint: '默认关闭。开启后，未提交的需求和返工反馈草稿可能发送至辅助模型。Tab 接受补全，Esc 取消。关闭后不发送预测请求。',
        ghostAcceptHint: 'Tab 接受 · Esc 取消',
        settingClarifyMode: '需求澄清方式',
        clarifyModeLight: '快速模式（功课优先）：最多 1 轮、每轮 ≤3 题，只问影响成品面的取舍',
        clarifyModeThorough: '多轮问答（默认）· 首轮最多 3 题，按需追问',
        settingClarifyModeHint: '需求清楚时不提问。容易调整的细节采用可修改的默认选择。',
        settingClarifyLightHint: '当前为快速模式（功课优先）：最多 1 轮、每轮 ≤3 题；切到「多轮问答」可调自动轮数、最多轮数与每轮问题数。',
        settingClarifyAutoRounds: '自动选择澄清轮数',
        settingClarifyAutoRoundsHint: '开启后由模型按需求复杂度决定问几轮（安全上限 8 轮），不会在固定第 3 轮强行结束；关闭后严格按下方最多轮数。',
        settingUiLanguage: '插件界面语言',
        settingUiLanguageHint: '选择「跟随系统」则与 DSH 全局语言一致，也可单独指定中文或 English。',
        uiLanguageAuto: '跟随系统（Auto）',
        langZh: '中文',
        langEn: 'EN',
        roundAutoLabel: '第 {round} 轮（轮数自动决定）',
        skillScoreLabel: '{score} 分',
        skillRerankBusy: '正在按确认需求评价技能…',
        skillShowAll: '展开全部 {count} 个相关候选',
        skillCollapse: '收起候选列表',
        settingClarifyRounds: '手动最多澄清轮数（1–15）',
        settingClarifyQuestions: '每轮最多问题数（1–12，首轮不超过 3）',
        settingSkillRecommendationCount: '技能推荐默认展示数量（1–50）',
        settingSkillRecommendationCountHint: '确认页一次展示多少个本机技能候选；换一批会轮换到下一组，其余候选仍可搜索或在「全部」中查看。',
        settingAutoJudge: '回合结束后自动判断完成度',
        settingAutoJudgeHint: '执行方调用 makeit complete 只提交结果。开启后在回合结束时独立复核。关闭或复核失败时仍可人工覆写签收。',
        settingPageSize: '现有会话每页数量（1–50）',
        settingPollMs: '任务列表刷新间隔（毫秒，1000–60000）',
        settingTimeoutMs: '辅助模型调用超时（毫秒，5000–300000）',
        settingDefaultStart: '新建时默认勾选「立即开新会话」',
        settingDefaultStartHint: '只决定填写新任务时复选框的初始状态。',
        settingModelLabel: '需求澄清使用的模型',
        settingModelHint: '创建任务前的澄清追问调用该模型（需支持文本生成）；选择「跟随当前会话模型」则使用当前对话正在使用的模型，取不到时回退 DSH 默认模型。',
        settingJudgeModelLabel: '完成判定使用的模型',
        settingJudgeModelHint: '会话回合结束后的完成度判定调用该模型，可独立于澄清模型选择；留空跟随当前会话模型，取不到时回退 DSH 默认模型。',
        settingModelDefaultCurrent: '跟随当前会话模型（当前：{route}）',
        settingModelDefaultUnavailable: '跟随当前会话模型（当前不可用）',
        settingModelUnavailableOption: '{route}（当前目录中不可用）',
        settingModelCatalogLoading: '正在加载模型目录…',
        settingModelCatalogLoadingHint: '模型目录加载完成后才能选择模型；其他设置可以先保存。',
        settingModelCatalogError: '部分提供方的模型目录读取失败：',
        settingModelNoOptions: '当前没有可选的模型目录；仍可跟随当前会话模型（不可用时回退 DSH 默认模型）。',
        settingEntryLocation: '做出来入口显示位置',
        settingEntryLocationHint: '选择入口出现在侧边栏、DSH 设置页，或两边同时显示；原生右侧栏的「做出来」小卡片始终可用，不受此项影响。保存后立即迁移并持久化。',
        settingFloatCardEnabled: '在对话页右上角显示悬浮进度卡',
        settingFloatCardEnabledHint: '关闭后对话页右上角不再显示进度悬浮卡，仍可在完整面板与右侧栏查看任务；回到这里可重新打开。',
        settingEntryBoth: '侧边栏与设置页（both）',
        settingEntrySidebar: '仅侧边栏（sidebar）',
        settingEntrySettings: '仅设置页（settings）',
        settingDataFile: '数据文件路径',
        settingDataFileHint: '留空使用默认位置（$DSH_HOME/makeit/cards.json；旧版默认数据在首次读取时自动复制到新默认位置）；非空必须是绝对路径。更改后新读写使用新文件，不迁移原数据。',
        settingDataFilePlaceholder: '留空使用默认数据文件',
        settingsSectionLaunch: '新会话默认值',
        launchPresetUnavailable: '不可用',
        settingDefaultAgentPreset: '默认模式',
        settingDefaultPermissionPreset: '默认会话权限',
        settingDefaultWorkspaceId: '默认工作区',
        settingLaunchHint: '只用于预填新建任务卡片；每张卡片仍可在创建或编辑时单独修改。',
        settingFollowDefault: '跟随 DSH 默认',
        launchSectionTitle: '会话选项',
        launchSectionHint: '创建、开始或返工都按此配置执行',
        launchLoading: '正在读取会话选项…',
        launchComposeSummary: '会话选项 · 默认即可（点开可改执行方式、工作区、模式、权限、模型）',
        launchTargetLabel: '执行方式',
        launchTargetSession: '新会话',
        launchTargetSubagent: '当前会话的子智能体',
        launchParentLabel: '父会话',
        launchParentEmpty: '选择要挂载的父会话',
        launchWorkspaceLabel: '工作区',
        launchWorkspaceAuto: '跟随当前会话',
        launchWorkspaceNone: '未指定（宿主默认）',
        launchModeLabel: '模式',
        launchModeDefault: '跟随 DSH 默认',
        launchPermissionLabel: '会话权限',
        launchModelLabel: '模型',
        launchModelInherit: '模型沿用父会话',
        launchModelDefaultCurrent: '跟随 DSH 默认模型（当前：{route}）',
        launchModelDefaultUnavailable: '跟随 DSH 默认模型（当前不可用）',
        launchPermissionDefault: '跟随 DSH 默认',
        launchConfigSummaryPrefix: '启动配置',
        launchTargetSubagentBadge: '子智能体',
        launchInheritWorkspace: '继承父会话工作区',
        launchInheritPermission: '继承父会话权限',
        launchSubagentNeedsSession: '需先打开一个会话，才能在它下面派发子智能体。',
        launchSubagentUnavailable: '当前 DSH 环境不支持子智能体。',
        launchSubagentPermissionFull: '权限继承自当前会话：完全访问。子智能体继承完全权限，审批策略固定为 never。',
        launchSubagentPermissionLimited: '权限继承自当前会话：{permission}。仅当父会话为完全访问时，子智能体才能继承完全权限。',
        launchSubagentNoSession: '权限继承自当前会话；仅当父会话为完全访问时，子智能体才能继承完全权限。',
        launchSubagentModeNote: '子智能体运行在父会话下，共用父会话工作区；可为它单独选择模式。',
        launchWorkspaceUnknown: '工作区 {id}',
        launchModeUnknown: '模式 {id}',
        launchPermissionUnknown: '权限 {id}',
        launchCatalogHint: '未列出的模式或权限会随宿主变化隐藏；设置会保存并持续校验。',
        errLaunchSubagent: '当前无法在会话下派发子智能体，请先打开一个会话。',
        progressTitle: '任务进度',
        progressAria: '任务卡片完成进度',
        progressValue: '已完成 {done} / {total} · {percent}%',
        progressMeta: '进行中 {doing} · 待确认 {pending} · 待返工 {rework} · 已完成 {done}',
        retroSummary: '复盘',
        retroFirstPassRate: '一次通过率 {rate}%（{firstPass}/{done}）',
        retroAvgRework: '平均返工 {avg} 次',
        retroTopCategories: '常见返工：{categories}',
        retroClarify: '澄清 平均 {rounds} 轮 / 每轮 {q} 题',
        retroCategoryRequirement: '需求理解错',
        retroCategoryVerification: '没验证或没说清怎么验',
        retroCategoryIncompleteFix: '返工没修全',
        retroCategoryUx: '界面或体验',
        retroCategoryScope: '范围跑偏',
        retroCategoryData: '数据没存住',
        retroCategoryPerformance: '性能',
        retroCategoryOther: '其他',
        filterAria: '按状态筛选任务卡片',
        filterAll: '全部',
        filterDoing: '进行中',
        filterPending: '待确认',
        filterRework: '待返工',
        filterDone: '已完成',
        filterArchived: '已归档',
        filterTrash: '回收站',
        searchLabel: '搜索任务卡片',
        searchPlaceholder: '搜索标题、需求或反馈',
        sortLabel: '排序方式',
        sortUpdated: '最近更新',
        sortCreated: '最新创建',
        sortDue: '截止日期',
        sortTitle: '标题',
        filterEmpty: '没有符合条件的任务卡片。',
        filterReset: '清除筛选',
        priorityLabel: '优先级',
        priorityHigh: '高优先级',
        priorityNormal: '普通优先级',
        priorityLow: '低优先级',
        dueDateEditLabel: '截止日期（可选）',
        dueDateMeta: '截止 {date}',
        overdueLabel: '已逾期',
        archivedBadge: '已归档',
        editCard: '编辑',
        saveEdit: '保存修改',
        savingEdit: '保存中…',
        editRequirementLabel: '需求（Agent 执行与自动判断的依据）',
        editRequirementCompletedHint: '已完成卡片不能修改需求；可先取消完成确认（无需返工）后再修改。',
        errEditRequirementRequired: '需求描述不能为空。',
        errEditTitleTooLong: '标题不能超过 120 个字符。',
        errEditCompletedRequirement: '已完成的任务卡片不能直接修改需求；请先取消完成确认。',
        archiveCard: '归档',
        unarchiveCard: '恢复',
        deleteCard: '删除',
        deleteConfirmPrompt: '删除后移入回收站，可在回收站恢复。确认删除这张卡片？',
        deleteConfirm: '移入回收站',
        deleting: '删除中…',
        restoreCard: '从回收站恢复',
        purgeCard: '永久删除',
        purgeConfirmPrompt: '永久删除后无法恢复，确认删除这张卡片？',
        purgeConfirmPromptSessions: '将永久删除这张卡片，并永久删除它关联的 {count} 个 DSH 会话（含子智能体会话与日志）；无法恢复，确认继续？',
        purgeConfirm: '确认永久删除',
        purging: '永久删除中…',
        noticeUpdated: '任务卡片已更新。',
        noticeArchived: '已归档任务卡片，可在「已归档」中查看或恢复。',
        noticeUnarchived: '已恢复任务卡片。',
        noticeDeleted: '已移入回收站。',
        noticeRestoredDeleted: '已从回收站恢复任务卡片。',
        noticePurged: '已永久删除任务卡片。',
        noticePurgedSessions: '已永久删除任务卡片及其 {count} 个关联会话。',
        trashBulkSelect: '选择',
        trashBulkSelectAll: '全选本页',
        trashBulkSelectAllAria: '全选当前可见的回收站卡片',
        trashBulkClear: '取消选择',
        trashBulkSelected: '已选 {count} 张',
        trashBulkPurge: '删除所选',
        trashBulkPurgeAria: '批量永久删除，已选 {count} 张卡片',
        trashBulkConfirmPrompt: '将永久删除所选 {count} 张卡片及其关联会话，无法恢复。确认继续？',
        trashBulkConfirm: '确认删除 {count} 张',
        trashBulkPurging: '删除中 {done}/{total}…',
        trashBulkCancel: '取消',
        noticeBulkPurged: '已永久删除 {count} 张卡片。',
        noticeBulkPurgedSessions: '已永久删除 {count} 张卡片及其 {sessions} 个关联会话。',
        noticeBulkPurgePartial: '已永久删除 {done} 张，{failed} 张失败：{reason}',
        archivedBulkSelect: '选择',
        archivedBulkSelectAria: '选择已归档任务卡片',
        archivedBulkSelectAll: '全选本页',
        archivedBulkSelectAllAria: '全选当前可见的已归档卡片',
        archivedBulkClear: '取消选择',
        archivedBulkSelected: '已选 {count} 张',
        archivedBulkRestore: '批量恢复',
        archivedBulkRestoreAria: '批量恢复已选 {count} 张卡片',
        archivedBulkDelete: '批量移入回收站',
        archivedBulkDeleteAria: '批量移入回收站，已选 {count} 张卡片',
        archivedBulkConfirmPrompt: '确认移入回收站 {count} 张？',
        archivedBulkConfirm: '确认移入回收站 {count} 张',
        archivedBulkCancel: '取消',
        archivedBulkRestoring: '恢复中（已完成 {done}/{total}）…',
        archivedBulkDeleting: '移入回收站中（已完成 {done}/{total}）…',
        noticeBulkRestored: '已恢复 {count} 张卡片。',
        noticeBulkRestorePartial: '已恢复 {done} 张，{failed} 张失败：{reason}',
        noticeBulkArchivedDeleted: '已将 {count} 张卡片移入回收站。',
        noticeBulkArchivedDeletePartial: '已移入回收站 {done} 张，{failed} 张失败：{reason}',
        floatTitle: '做出来 · 任务进度',
        floatOverallTitle: '任务总进度',
        floatEmpty: '暂无任务卡片',
        floatLoading: '正在加载任务进度…',
        floatOpenFull: '打开完整面板',
        floatHide: '隐藏',
        floatHideAria: '隐藏悬浮进度卡（可在设置里重新打开）',
        floatClose: '关闭任务进度浮层',
        floatConfirm: '确认完成',
        floatConfirming: '确认中…',
        floatConfirmAria: '确认完成：{title}',
        floatWaiting: '待确认',
        floatRework: '待返工',
        floatWaitingCount: '待确认 {count}',
        floatReworkCount: '待返工 {count}',
        floatInProgress: '进行中',
        floatCompleted: '已完成',
        floatDoneCount: '{done}/{total} 完成',
        floatSessions: '关联会话 {count} 个',
        floatCompletedNote: '已人工确认完成。',
        floatListHeading: '切换任务',
        floatLoadFailed: '任务进度加载失败：{message}',
        floatActionFailed: '操作失败：{message}',
        floatExpandAria: '展开任务进度浮层',
        floatPopoverAria: '任务进度浮层',
        floatAttention: '需要你处理：{parts}',
        floatSummaryLabel: '完成说明',
        floatReasonLabel: '判定依据',
        floatJudgeModel: '判定模型 {model}',
        floatSourceAuto: '自动判定',
        floatSourceAgent: 'Agent 自报',
        floatFeedbackLabel: '最近反馈',
        floatBriefIssues: '返工单：{count} 个问题',
        floatGoDetail: '看详情',
        floatGoRework: '去返工',
        floatGoStart: '去开始',
        floatNotStarted: '还没开始',
        floatPhaseRunning: '运行中',
        floatPhaseIdle: '空闲',
        floatPhaseFailed: '失败',
        floatCompletedBy: '完成方式',
        floatCompletedAuto: '独立复核通过，已签收',
        floatCompletedAgent: '已签收，缺少独立复核通过记录',
        floatCompletedOverride: '人工覆写签收',
        floatCompletedAt: '完成时间：{time}',
        floatCompletedAtShort: '完成于 {time}',
        floatUpdatedAt: '更新于 {time}',
        floatOnlyAction: '只看需要我处理的',
        floatNoAction: '没有需要你处理的',
        floatMoreCards: '还有 {count} 张 · 打开完整面板查看',
        floatRetry: '重试',
        floatNewIdea: '新建想法',
        floatCurrentSession: '当前会话',
        floatDueShort: '截止 {date}',
        floatOverdueShort: '已逾期',
        cardHistory: '任务历史（{count}）',
        historyCreated: '创建',
        historyCompleted: '完成',
        historyRejected: '未通过 / 返工',
        historySession: '关联会话',
        historyAutoUnchecked: '自动取消勾选',
        historyUpdated: '编辑',
        historyArchived: '归档',
        historyUnarchived: '恢复',
        historyBySystem: '系统',
        historyByUser: '用户',
        historyByAgent: 'Agent',
        historyByAuto: '自动判断',
      },
      en: {
        title: 'MakeIt',
        rightbarGuideDescription: 'Manage tasks in the right sidebar: clarify, execute, sign off, and rework',
        eyebrow: 'MAKEIT · IDEA TO DONE',
        subtitle: 'Describe an idea. The AI researches it, asks what the boundaries are, then opens a new session and builds something you can actually see. You look at the result and say yes or no; if not, write what is wrong and it fixes everything in one pass.',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        retry: 'Retry',
        listLabel: 'Task cards',
        loading: 'Loading task cards…',
        loadFailed: 'Failed to load task cards',
        detailMoreLoading: 'Loading more details…',
        detailLoadFailed: 'Failed to load details',
        actionFailed: 'Action failed',
        closeNotice: 'Dismiss',
        composeTitle: 'Describe what you want built',
        composeHint: 'Describe the result you want. Clear requests go straight to confirmation. Only key decisions need answers.',
        composeShow: 'Expand',
        composeHide: 'Collapse',
        composeShowAria: 'Expand new task form',
        composeHideAria: 'Collapse new task form',
        titleLabel: 'Title (optional)',
        titlePlaceholder: 'e.g. A small expense page for my parents',
        requirementLabel: 'Original requirement',
        requirementPlaceholder: 'e.g. Build a web page that sums up an expense sheet when I drag an Excel file onto it, and shows the totals right away. More specific means more accurate.',
        startNowLabel: 'Start building right after creating',
        startNowHint: 'Creates a new session and sends the first task prompt',
        create: 'Create task card',
        creating: 'Creating…',
        errRequirementRequired: 'Enter the original requirement first.',
        errTitleTooLong: 'The title must be at most 120 characters.',
        statusDone: 'Done',
        statusRework: 'Rework',
        statusDoing: 'In progress',
        statusDeleted: 'Deleted',
        statusPendingConfirm: 'Awaiting your confirmation',
        approveHint: 'Inspect the result and check each item, then tick to sign off',
        awaitMachineHint: 'No independent pass recorded. Tick to confirm a manual override',
        archivedCheckboxHint: 'Restore from archive before ticking completion',
        deletedCheckboxHint: 'This card is in the trash; restore it before acting on it',
        unapproveHint: 'Revoke human completion sign-off (no rework session)',
        dualSignHint: 'Independent review runs at the end of the turn. Inspect the result and check each item before signing off. You can confirm a manual override without a pass.',
        machineVerifiedPending: 'Inspect the result and check each item before signing off.',
        machineVerifiedLabel: 'Independent review passed',
        reviewUnavailable: 'Unverified · No independent pass recorded',
        reviewPending: 'Submitted by the agent. Pending independent review.',
        submissionUnverified: 'Unverified. Automatic review is off. Check the result and acceptance items, then confirm a manual override.',
        newSessionRequired: 'The requirements changed. Previous sessions can no longer submit for review. Start a new session to continue.',
        unverifiedNote: 'Unverified note',
        reviewDisabled: 'Independent review is off. Check the result and each item, then tick and confirm a manual override if satisfied.',
        signOffLabel: 'You signed off',
        judgeReasonLabel: 'Judgment reason',
        judgeModelLabel: 'Judged by',
        overriddenBadge: 'Human override',
        overriddenLabel: 'Human override completion',
        overriddenHint: 'You signed off manually. To request rework, untick the card and add feedback.',
        overrideConfirmLabel: 'Confirm human override completion?',
        overrideConfirmPrompt: 'No independent pass is recorded. Confirm to sign off with a manual override. Untick the card to revoke it.',
        confirmOverride: 'Confirm human override',
        confirmingOverride: 'Recording…',
        dissentLabel: 'Later model dissent (for reference only)',
        dissentFrozenNote: 'Your human sign-off is frozen and will not be revoked automatically. To request rework, untick first and add feedback.',
        noticeApproved: 'Signed off. Task complete.',
        noticeOverridden: 'Manual sign-off recorded.',
        noticeUnapproved: 'Human sign-off revoked without starting rework.',
        noticeAcceptanceChecked: 'Acceptance point checked: {text}',
        noticeAcceptanceUnchecked: 'Acceptance point unchecked: {text}',
        acceptanceHeading: 'Acceptance points ({checked}/{total})',
        acceptanceCheckboxAria: 'Acceptance point: {text}',
        acceptanceSourceResearch: 'Research',
        acceptanceSourceRequirement: 'Requirement',
        acceptanceSourceRework: 'Rework brief',
        acceptanceAgentEvidence: 'Evidence submitted by the agent',
        acceptanceReviewEvidence: 'Review evidence',
        acceptanceVerdictMet: 'Met in review',
        acceptanceVerdictUnmet: 'Unmet in review',
        acceptanceVerdictUncertain: 'Review inconclusive',
        acceptanceVerdictNone: 'Unverified',
        acceptanceGatePrompt: '{count} acceptance point(s) are still unchecked; confirm each one first',
        acceptanceDisabledCompleted: 'Completed; revoke completion sign-off before changing acceptance points',
        acceptanceDisabledArchived: 'Archived; restore before changing acceptance points',
        acceptanceDisabledDeleted: 'In Trash; restore before changing acceptance points',
        acceptanceHowToDeliverable: 'Expected deliverable and entry point',
        acceptanceHowToRun: 'Suggested steps to open and verify',
        acceptanceHowToCopy: 'Copy',
        acceptanceHowToCopied: 'Copied',
        acceptanceHowToCopyFailed: 'Copy failed — select the text and copy manually',
        historyAcceptanceChecked: 'Acceptance point checked',
        historyAcceptanceUnchecked: 'Acceptance point unchecked',
        historyEvidenceAdded: 'Acceptance evidence added',
        historyMachineVerified: 'Machine check recorded',
        historySubmitted: 'Agent submitted for review',
        historyAgentDissent: 'Agent raised an objection (human sign-off kept)',
        historyHumanApproved: 'User signed off',
        historyHumanOverridden: 'Manual override sign-off',
        historyHumanUnapproved: 'Human revoked',
        historyAutoDissent: 'Later model dissent (human sign-off kept)',
        historyDeleted: 'Moved to Trash',
        historyRestored: 'Restored from Trash',
        checkboxHint: 'Completion state (human sign-off; a tick without model verification records a human override)',
        requirementHeading: 'Original requirement',
        lastFeedbackLabel: 'Latest feedback',
        agentSummaryLabel: 'Agent report',
        createdAtLabel: 'Created',
        reworkCountLabel: 'Rework rounds',
        sessionsLabel: 'Sessions',
        noSessions: 'No session yet',
        sessionLabel: 'Session',
        openSessionHint: 'Open this session',
        rejectCompleted: 'Not satisfied / Check failed',
        rejectIncomplete: 'Add feedback and rework',
        startTask: 'Start task (new session)',
        starting: 'Starting…',
        splitButton: 'Split into steps',
        splitDialogTitle: 'Split into steps: {title}',
        splitDialogIntro: 'Candidate steps (2–5 steps; edit titles, remove or reorder)',
        splitPlanning: 'Planning steps…',
        splitPlanFailed: 'Failed to plan steps',
        splitPlanEmpty: 'No usable steps returned; please retry',
        splitRetry: 'Plan again',
        splitStepHeading: 'Step {step}',
        splitTitleLabel: 'Step title (≤40 chars)',
        splitTitlePlaceholder: 'Short title for this step',
        splitDeliverableLabel: 'Step deliverable',
        splitAcceptanceLabel: 'Step acceptance',
        splitMoveUp: 'Move up',
        splitMoveDown: 'Move down',
        splitRemove: 'Remove',
        splitSubmit: 'Create {count} subtasks',
        splitSubmitting: 'Splitting…',
        splitAccepted: 'Created {count} subtasks; complete them in order.',
        splitStepsEmpty: 'Keep at least 1 step',
        splitStepsIncomplete: 'Each step needs a title, deliverable and acceptance check',
        splitChildrenHeading: 'Subtasks',
        splitChildRow: 'Step {step} · {title} · {status}',
        splitStatusNotStarted: 'Not started',
        splitStatusWaiting: 'Waiting for step {step}',
        splitStatusPending: 'Awaiting sign-off',
        splitStatusDone: 'Done',
        splitWaitPrevious: 'Wait for step {step} to finish',
        splitParentBlocked: 'This card is split into {count} steps; work through the subtasks in order',
        splitStepBadge: 'Step {step}',
        splitClose: 'Close',
        feedbackPromptCompleted: 'What is wrong with it?',
        feedbackPromptIncomplete: 'What is missing or needs to change?',
        feedbackPlaceholder: 'Describe the problem and expectation, e.g. buttons overlap on mobile; completion was ticked without running tests…',
        submitFeedback: 'Submit feedback and start rework session',
        submitting: 'Submitting…',
        cancel: 'Cancel',
        errFeedbackRequired: 'Describe what you are unsatisfied with first.',
        lastPrompt: 'Prompt sent to the latest new session',
        promptTokensSummary: 'Prompt tokens: {count} (with count metadata: {total})',
        promptTokensSummaryApprox: 'Prompt tokens: ≈{count} (approx.) (with count metadata: {total})',
        promptTokensShort: 'Prompt {count} tokens',
        promptTokensShortApprox: 'Prompt ≈{count} tokens',
        promptTokenPreview: 'Estimated prompt tokens: {count}',
        promptTokenPreviewApprox: 'Estimated prompt tokens: ≈{count} (approx.)',
        promptTokenPreviewHint: 'Prompt body to be sent to the new session (counted with the selected/default session model tokenizer; approximate models use ≈); excludes system messages and tool definitions',
        promptPreviewToggle: 'View the prompt to be sent',
        promptPreviewTruncated: '… (preview truncated; the actual prompt is longer)',
        emptyTitle: 'Nothing on your list yet',
        emptyBody: 'Write down what you want built: the AI researches it first, asks about the boundaries, then builds it; you look at the result and decide whether it is good enough. Or start from a template below.',
        guideStep1: '① Describe an idea, or pick a template below',
        guideStep2: '② Confirm the scope and checks, then start and wait for delivery',
        guideStep3: '③ Inspect the result, then sign off or give feedback',
        guideNote: 'Cards are saved locally. Models and web search process relevant content according to your settings.',
        templatesHeading: 'Start from a template',
        templateExpenseTitle: 'Personal expense page',
        templateExpenseRequirement: 'Build a personal expense web page: add an expense (amount, category, note, date), list details by month with an automatic total, keep data in the browser so it survives refresh, and tell me how to open and verify it.',
        templateScheduleTitle: 'Weekly class timetable page',
        templateScheduleRequirement: 'Build a weekly timetable web page: enter classes (name, weekday, period, room), display the week and support printing; tell me how to open, enter data and verify it.',
        templateResumeTitle: 'One-page resume page',
        templateResumeRequirement: 'Build a one-page resume web page printable as A4: fill in name, bio, skills and project experience with clean layout; tell me how to open, fill it and verify the print result.',
        templateRecipeTitle: 'Family recipe page',
        templateRecipeRequirement: 'Build a family recipe web page: record dish name, ingredients, steps and time, and search by ingredient; tell me how to open it, add recipes and verify search.',
        templateCsvTitle: 'CSV mini dashboard',
        templateCsvRequirement: 'Build a small CSV dashboard: drop in a CSV file, auto-detect headers, draw bar or line charts and show summary numbers; tell me how to open and verify it.',
        templateCountdownTitle: 'Anniversary countdown page',
        templateCountdownRequirement: 'Build an anniversary countdown web page: add events and dates, show how many days remain and pin the nearest event on top; tell me how to open, add events and verify it.',
        templateTodoTitle: 'Todo list page',
        templateTodoRequirement: 'Build a todo list web page: add, delete, edit and check off items, group by date, and keep data after refresh; tell me how to open and verify it.',
        templateRenameTitle: 'Batch file renamer',
        templateRenameRequirement: 'Build a small batch file renaming tool: pick a folder, preview renames by rule, execute after confirmation, and explain clearly how to run and verify it.',
        noticeCreatedStarted: 'Task card created and a new session started.',
        noticeCreatedNoStart: 'Task card created. Use “Start task (new session)” when you are ready.',
        noticeStarted: 'New session started with the task prompt.',
        noticeStartFailed: 'Could not start the new session: ',
        noticeReviseStarted: 'Card unchecked; the prompt was regenerated from your feedback and a rework session started.',
        noticeReviseFailed: 'Card unchecked and the new prompt was kept, but starting a new session failed: ',
        noticeOpenUnavailable: 'Could not switch to the new session automatically; open it from the session list: ',
        analyzing: 'Analyzing request…',
        clarifyHeading: 'Requirement clarification',
        clarifyIntro: 'Answer only what affects the outcome, important preferences or permissions. Remove irrelevant questions or keep your answers and use recommendations for the rest.',
        clarifyOptionsLabel: 'Answer options (click to choose)',
        clarifyOtherLabel: 'Other',
        clarifyOtherPlaceholder: 'If the options above do not fit, write your own answer here',
        clarifyFreeAnswerLabel: 'Answer',
        clarifyFreeAnswerPlaceholder: 'Write your answer here',
        clarifyAnswerLabel: 'Additional notes (optional)',
        clarifyAnswerPlaceholder: 'Add overall notes; if you did not pick options, answer by number here (e.g. “1. … 2. …”).',
        clarifySubmit: 'Submit answers and continue',
        clarifySubmitting: 'Analyzing request…',
        clarifyCancel: 'Cancel clarification',
        clarifyErrAnswer: 'Answer the questions above first.',
        clarifyErrRefined: 'The clarified requirement cannot be empty.',
        clarifyDeleteQuestion: 'Remove question',
        clarifyNoQuestions: 'All questions were removed. Choose "Generate requirement" below to continue, or cancel and edit the request.',
        clarifyGenerateFinal: 'Generate requirement',
        clarifyContinueHint: 'Finish the clarification above first',
        clarifyReviewHeading: 'Confirm the requirement boundary',
        clarifyReviewIntro: 'Check the goal, deliverable and verification steps. Edit the requirement below to change defaults. Confirm to create the card.',
        clarifyReviewLabel: 'Confirmed requirement (editable)',
        clarifyIntentTitle: 'What I understand',
        clarifyIntentGoal: 'Goal',
        clarifyIntentProblem: 'Problem to solve',
        clarifyIntentDeliverable: 'Deliverable and entry point',
        clarifyIntentNotDoing: 'Explicitly not doing',
        clarifyIntentAssumptions: 'Defaults you can change',
        clarifyChecks: 'Acceptance preview',
        clarifyHowTo: 'Suggested verification',
        clarifyExpected: 'Suggested deliverable',
        clarifyConfirm: 'Confirm and create task card',
        reframe: 'Say it differently',
        reframing: 'Thinking of another way to say it…',
        reframeFailed: 'Could not reframe',
        reframeFramings: 'Candidate framings',
        reframeTerms: 'Jargon',
        reframeAnalogies: 'Neighbouring analogies',
        reframeBlindSpots: 'What you may not have considered',
        reframeRewritten: 'Rewritten requirement',
        reframeAdopt: 'Use this description',
        reframeSource: 'Source',
        skillPickerLabel: 'Local skill recommendations (sorted by match)',
        skillRecommendedTitle: 'Local skill recommendations',
        skillOthersTitle: 'Other skills ({count})',
        skillSearchPlaceholder: 'Search skill name, description or matched terms…',
        skillChosenHint: '{count} selected; leave empty if unsure.',
        skillSummaryLabel: 'Showing {shown} of {total} local skills; “Next batch” rotates to the next group.',
        skillNextBatch: 'Next batch',
        skillFilterAll: 'All',
        skillFilterRecommended: 'Recommended first',
        skillFilterAttention: 'Needs attention',
        skillFilterSelected: 'Selected',
        skillBadgeInstalled: 'Installed',
        skillBadgeIncompatible: 'Incompatible',
        skillBadgeHighRisk: 'High risk',
        skillBadgeLocalReason: 'Local score',
        skillBadgeModelReason: 'Model re-ranked',
        skillScenariosLabel: 'Use when',
        skillSourceLabel: 'Source',
        skillSourceProject: 'Project',
        skillSourceUser: 'User',
        skillSourceBundled: 'Bundled',
        skillDetailToggle: 'View details',
        skillDetailHide: 'Hide details',
        skillDetailLoading: 'Reading skill content…',
        skillDetailFailed: 'Could not read skill details',
        skillDetailPath: 'Skill file',
        skillDetailBody: 'SKILL.md content (excerpt)',
        skillOpenInstall: 'Open in skill manager',
        skillRiskNote: 'Safety note (static scan, not a substitute for review)',
        skillIncompatibleNote: 'Why incompatible',
        skillRerankFallback: 'Model re-ranking did not take effect; showing local retrieval scores.',
        skillEmpty: 'No SKILL.md files were found in the local skill directories.',
        skillNoMatch: 'No skill matches this filter. Clear the search or switch to All.',
        skillEmptyRequirement: 'Enter a requirement first; the review step scores local skills against it.',
        skillInstallHint: 'Local skills are already installed. Management and installation stay in the existing DSH pages; this plugin does not implement installation.',
        skillAutoSelected: 'Auto-selected {count} skills scoring 80 or above; adjust as needed.',
        directiveLabel: 'Execution mode',
        directiveNone: 'None',
        directiveNoneHint: 'Run as an ordinary task without an extra goal or plan mode.',
        directiveGoal: 'Goal',
        directiveGoalHint: 'Have the run establish a goal that persists across turns; suited to long tasks.',
        directivePlan: 'Plan',
        directivePlanHint: 'Have the run enter plan mode and produce a plan before acting.',
        directiveGoalPlaceholder: 'e.g. Get the expense page to accept an Excel drop and show totals',
        directivePlanPlaceholder: 'e.g. List the files to change and how to verify, wait for my OK',
        directiveFailedNote: 'The selected mode could not be entered last time; this run follows the prompt instead.',
        clarifySkipped: 'The clarification model is unavailable, so the current requirement was kept. You can edit it and confirm creation.',
        clarifyWhy: 'Why ask',
        clarifyImpact: 'Impact',
        clarifyRecommendReason: 'Why recommended',
        clarifyRecommended: 'Recommended',
        clarifyUseRecommended: 'Use recommended',
        clarifyContinueRecommended: 'Continue with recommendations',
        clarifySkipRecommended: 'Skip questions and use recommendations',
        researchHeading: 'Research brief',
        researchStatusOk: 'Web research complete',
        researchStatusSkipped: 'Web research skipped',
        researchStatusError: 'Web research failed; continued with fallback',
        researchingBadge: 'Preparing your requirement…',
        researchHow: 'Common approach',
        researchRefs: 'Reference designs and sources',
        researchDeliverable: 'Deliverable',
        researchFindings: 'Source checks',
        researchSingle: 'Single source',
        researchConflicting: 'Conflicting sources',
        researchMultiple: 'Multiple sources',
        researchHowToRun: 'Suggested verification',
        researchAcceptance: 'Suggested checks',
        researchOpenQuestions: 'Open questions from sources',
        researchExpertExtras: 'Optional suggestions (outside acceptance)',
        researchSources: 'Sources',
        researchFramings: 'Possibly',
        researchTerms: 'Jargon',
        researchBlindSpots: 'You may not have thought of',
        researchAnalogies: 'Neighbouring field analogies',
        researchBreaks: 'Where it breaks',
        sttEntryLabel: 'Voice input',
        sttRecordStart: 'Record',
        sttRecordStop: 'Stop recording',
        sttUploadLabel: 'Upload audio file',
        sttRecordingHint: 'Recording… click Stop recording to transcribe',
        sttTranscribing: 'Transcribing audio…',
        sttPanelTitle: 'Transcript (review and edit before adding to requirement)',
        sttConfirmTranscript: 'Confirm and append to requirement',
        sttCancelTranscript: 'Discard transcript',
        sttEngineLabel: 'Speech-to-text engine',
        sttEngineAuto: 'Auto (prefer host speechToText, fallback to local)',
        sttEngineHost: 'Host speechToText service',
        sttEngineLocal: 'Local faster-whisper (offline)',
        sttEngineExternal: 'External STT command',
        sttHostMissingNote: 'Host speechToText is not mounted; switch to local/external engine below or enable host voice-input bundle.',
        sttHostReadyNote: 'Host speechToText service is ready.',
        settingSttCommand: 'External STT command ({input} = audio path)',
        settingSttPythonPath: 'Local STT Python path',
        settingSttModelDir: 'Local Whisper model directory',
        attachmentEntryLabel: 'Add attachments (images / PDF / DOCX / TXT / ZIP)',
        attachmentProcessing: 'Processing attachments…',
        attachmentClearAll: 'Clear attachments',
        attachmentListTitle: 'Attachment processing status & manifest (confirm before creating)',
        attachmentStatusOk: 'Processed',
        attachmentStatusEmpty: 'Empty / scanned',
        attachmentStatusFailed: 'Failed',
        attachmentStatusUnsupported: 'Unsupported',
        attachmentStatusCancelled: 'Cancelled',
        multiSelectHint: 'Multiple choices allowed (combine options as needed), plus custom notes below',
        jobQueueTitle: 'Parallel research jobs',
        jobQueueEmpty: 'No active idea jobs. Submit an idea and it researches in the background while you start another (3 concurrent by default, others queued).',
        jobStatusQueued: 'Queued',
        jobStatusProcessing: 'Researching',
        jobStatusNeedsClarification: 'Needs your answers',
        jobStatusReview: 'Ready for confirmation',
        jobStatusDone: 'Card created',
        jobStatusCancelled: 'Cancelled',
        jobStatusError: 'Error (retryable)',
        jobAnswerSubmit: 'Submit answers and continue',
        jobConfirmCreate: 'Confirm requirement and create card',
        jobCancelBtn: 'Cancel',
        jobRetryBtn: 'Retry',
        jobRemoveFromList: 'Dismiss',
        settingMaxConcurrentJobs: 'Max concurrent research jobs',
        settingMaxConcurrentJobsHint: 'Extra jobs queue automatically; closing or refreshing the page does not stop them',
        settingSttTimeoutMs: 'STT timeout (ms)',
        settingAttachmentMaxFileMB: 'Max size per attachment (MB)',
        settingAttachmentMaxTotalMB: 'Max total attachment size (MB)',
        settingAttachmentContextChars: 'Attachment context budget (chars)',
        settingAttachmentMaxSingleChars: 'Single attachment text limit (chars)',
        settingVisionLabel: 'Image recognition (vision)',
        settingVisionHint: 'Images go to the clarification model above first when it accepts image input and host attachments are available; otherwise the OpenAI-compatible vision endpoint below is used. Changes take effect after saving.',
        settingVisionBaseUrl: 'Vision endpoint (OpenAI-compatible)',
        settingVisionBaseUrlHint: 'For example local Ollama: http://127.0.0.1:11434/v1; cloud endpoints usually end with /v1.',
        settingVisionModel: 'Vision model',
        settingVisionModelHint: 'For example qwen3.5:4b or qwen-vl-plus; leave empty to restore the default.',
        settingVisionApiKey: 'Vision API key',
        settingVisionApiKeyHint: 'Use ollama for local Ollama, or your provider key for cloud endpoints (stored in the local plugin config).',
        settingResearchMaxRounds: 'Research round budget',
        settingResearchMaxRoundsHint: 'Multi-source search and cross-check by default; failures degrade without blocking creation',
        statusNotStarted: 'Not started',
        reworkHeading: 'One-shot rework brief',
        reworkScope: 'Scope',
        reworkAcceptance: 'Acceptance points',
        severityBlocker: 'Blocker',
        severityMajor: 'Major',
        severityMinor: 'Minor',
        settingResearchEnabled: 'Run web research before creating a card',
        settingResearchEnabledHint: 'Collect common approach, deliverable and acceptance points first; failures degrade with a notice and never block creation',
        settingResearchMaxQueries: 'Maximum search queries',
        settingResearchMaxSources: 'Maximum sources',
        settingResearchProvider: 'Research search provider',
        settingResearchProviderDefault: 'Follow DSH host setting',
        settingResearchProviderUnknown: '{id} (not registered now)',
        settingResearchProviderHint: 'By default this follows the DSH web search provider; you can also pick any search provider registered on the host, including engines registered by other search plugins.',
        cardDetailsShow: 'Show details',
        cardDetailsHide: 'Hide details',
        moreActions: 'More actions',
        newTaskAction: 'New task',
        observeAction: 'Observe sessions',
        existingHeading: 'Observe existing sessions',
        existingShow: 'Expand',
        existingHide: 'Collapse',
        existingShowAria: 'Expand existing sessions list',
        existingHideAria: 'Collapse existing sessions list',
        existingHint: 'Bring an existing, non-archived session under a card: the plugin reads its transcript and turn state to judge completion automatically; running sessions are judged when the turn ends. Search or page through all remaining sessions ({pageSize} per page); archived sessions are never read.',
        existingLoading: 'Reading existing sessions…',
        existingEmpty: 'No unlinked, non-archived existing sessions found.',
        existingSearchLabel: 'Search existing sessions',
        existingSearchPlaceholder: 'Search title, working directory, or session ID',
        existingSearchClear: 'Clear',
        existingSearchEmpty: 'No existing sessions match the search.',
        existingPagerLabel: 'Existing session pages',
        existingPageInfo: 'Page {page} / {totalPages} · {total} sessions',
        existingPagePrev: 'Previous',
        existingPageNext: 'Next',
        existingFailed: 'Failed to read existing sessions',
        existingImport: 'Observe',
        existingImporting: 'Observing…',
        existingRunning: 'Running',
        existingLive: 'Active',
        existingNoTitle: 'Untitled session',
        existingCreatedAt: 'Created',
        noticeImportedCompleted: 'Existing session linked to a new task card and judged complete.',
        noticeImportedWaiting: 'Existing session linked to a task card; it is still running and will be judged when the turn ends.',
        noticeImportedObserving: 'Existing session linked to a task card; watching subsequent turns for automatic judgment.',
        autoJudgeSummaryLabel: 'Review conclusion',
        perceiveLabel: 'Independent review',
        perceiveResultLabel: 'Review conclusion',
        perceiveEvaluating: 'Reviewing the result…',
        perceiveWaiting: 'Waiting for this turn to end.',
        perceiveSkipped: 'No new result to review.',
        perceiveError: 'Review failed. Unverified. ',
        perceiveIncomplete: 'Did not pass. ',
        perceiveUncertain: 'Unverified. ',
        perceiveRunning: 'Linked session in progress',
        clarifyDisabled: 'Automatic clarification is off in Settings; the original requirement is used directly. Edit it if needed, then confirm creation.',
        settings: 'Settings',
        settingsTitle: 'MakeIt settings',
        settingsIntro: 'Tune clarification, automatic perception, and UI behavior. Saved changes apply immediately and persist in the active DSH profile.',
        settingsLoading: 'Loading settings…',
        settingsRefreshing: 'Refreshing settings…',
        settingsLoadFailed: 'Could not load settings',
        settingsUnavailable: 'This environment cannot save settings here; the active values are shown below.',
        settingsSave: 'Save settings',
        settingsSaving: 'Saving…',
        settingsCancel: 'Cancel',
        settingsReset: 'Restore defaults',
        settingsResetNote: 'Defaults filled in; click “Save settings” to apply them.',
        settingsSaved: 'Settings saved and applied.',
        settingShowAdvanced: 'Show advanced settings',
        settingHideAdvanced: 'Hide advanced settings',
        settingAdvancedHint: 'Advanced: clarification rounds/questions, research details, concurrency queue, speech & attachments, vision, timeouts, data file',
        envCheckButton: 'Check local capabilities',
        envCheckRunning: 'Checking…',
        envCheckPython: 'Python document parsing',
        envCheckFfmpeg: 'ffmpeg',
        envCheckWhisper: 'Local speech-to-text',
        envCheckVision: 'Vision understanding',
        envCheckFailed: 'Local capability check failed',
        evolutionOpen: 'Retro & improvements',
        evolutionTitle: 'Retro & improvements',
        evolutionProblems: 'Repeatedly corrected issues',
        evolutionGenerate: 'Generate suggestions',
        evolutionGenerating: 'Generating…',
        evolutionProposals: 'Suggestions',
        evolutionRules: 'Active rules',
        evolutionAccept: 'Accept',
        evolutionDismiss: 'Dismiss',
        evolutionEnable: 'Enable',
        evolutionDisable: 'Disable',
        evolutionDelete: 'Delete',
        evolutionEnforceAcceptance: 'Acceptance',
        evolutionEnforcePrompt: 'Prompt',
        evolutionHits: 'Applied {count} times',
        evolutionEvidenceCards: '{count} past cards',
        evolutionEmptyProposals: 'No suggestions yet',
        evolutionEmptyRules: 'No rules yet',
        evolutionRecentRetro: 'Recent retrospectives',
        evolutionEmptyRetro: 'No retrospectives yet',
        retroAreaNavigation: 'Navigation',
        retroAreaChecks: 'Automated checks',
        retroAreaStandards: 'Coding standards',
        retroAreaInfo: 'Information gathering',
        evolutionGenerateFailed: 'Failed to generate suggestions',
        evolutionNoPending: 'No pending suggestions',
        evolutionNoProblems: 'No repeated issues yet',
        evolutionClose: 'Close',
        evolutionCanGenerate: 'Suggestion available',
        evolutionRuleHint: 'Acceptance = automatically add this acceptance point to every new card; Prompt = inject into the selected stages',
        evolutionStatusActive: 'Active',
        evolutionStatusDisabled: 'Disabled',
        evolutionActionFailed: 'Action failed',
        settingsSectionClarify: 'Requirement clarification',
        settingsSectionPerceive: 'Automatic perception and refresh',
        settingsSectionGeneral: 'Tasks and data',
        settingsSectionModel: 'Assistant model',
        settingsSectionUi: 'Interface and entry point',
        settingClarifyEnabled: 'Clarify requirements before creating',
        settingClarifyEnabledHint: 'When off, Create goes straight to requirement confirmation without model questions.',
        settingInputPrediction: 'Input autocomplete',
        settingInputPredictionHint: 'Off by default. When enabled, unsent requirement and rework feedback drafts may be sent to the auxiliary model. Tab accepts, Esc dismisses. No prediction requests are sent when off.',
        ghostAcceptHint: 'Tab to accept · Esc to cancel',
        settingClarifyMode: 'Clarification mode',
        clarifyModeLight: 'Quick mode (research-first): at most 1 round and up to 3 questions, only trade-offs affecting the deliverable',
        clarifyModeThorough: 'Multi-round (default) · Up to 3 initial questions, then only essential follow-ups',
        settingClarifyModeHint: 'No questions for clear requests. Reversible details use defaults you can change.',
        settingClarifyLightHint: 'Currently quick mode (research-first): at most 1 round and up to 3 questions. Switch to "Multi-round Q&A" to tune auto rounds, max rounds, and questions per round.',
        settingClarifyAutoRounds: 'Auto-select clarification rounds',
        settingClarifyAutoRoundsHint: 'The model decides how many rounds are needed (safety cap 8) and never stops just because round 3 arrived. Turn off to use the fixed max below.',
        settingUiLanguage: 'Plugin UI language',
        settingUiLanguageHint: 'Follow DSH global language by default, or force Chinese / English for this panel.',
        uiLanguageAuto: 'Follow system (Auto)',
        langZh: '中文',
        langEn: 'EN',
        roundAutoLabel: 'Round {round} (auto rounds)',
        skillScoreLabel: '{score}/100',
        skillRerankBusy: 'Re-ranking skills for the confirmed requirement…',
        skillShowAll: 'Show all {count} candidates',
        skillCollapse: 'Collapse candidate list',
        settingClarifyRounds: 'Manual maximum clarification rounds (1–15)',
        settingClarifyQuestions: 'Questions per round (1–12, first round capped at 3)',
        settingSkillRecommendationCount: 'Default number of skill candidates (1–50)',
        settingSkillRecommendationCountHint: 'How many local skill candidates the review step shows at once; “Next batch” rotates to the next group, and every candidate remains searchable under All.',
        settingAutoJudge: 'Judge completion when a turn ends',
        settingAutoJudgeHint: 'makeit complete only submits a result. When enabled, independent review runs at turn end. Manual sign-off remains available if review is off or fails.',
        settingPageSize: 'Existing sessions per page (1–50)',
        settingPollMs: 'Task list refresh interval (ms, 1000–60000)',
        settingTimeoutMs: 'Assistant model timeout (ms, 5000–300000)',
        settingDefaultStart: 'Pre-check “start a new session” for new tasks',
        settingDefaultStartHint: 'Only controls the initial state of the checkbox when composing a task.',
        settingModelLabel: 'Model for requirement clarification',
        settingModelHint: 'Clarification questions before creating a task call this model (choose a text-generation model). Choose “Follow current session model” to use the model of the current conversation, falling back to the DSH default when unavailable.',
        settingJudgeModelLabel: 'Model for completion judgment',
        settingJudgeModelHint: 'Turn-end completion checks call this model, independently of the clarification model. Leave empty to follow the current session model, falling back to the DSH default when unavailable.',
        settingModelDefaultCurrent: 'Follow current session model (current: {route})',
        settingModelDefaultUnavailable: 'Follow current session model (currently unavailable)',
        settingModelUnavailableOption: '{route} (not in the current catalog)',
        settingModelCatalogLoading: 'Loading model catalog…',
        settingModelCatalogLoadingHint: 'Wait for the model catalog before choosing models; other settings can be saved now.',
        settingModelCatalogError: 'Some provider catalogs failed to load: ',
        settingModelNoOptions: 'No selectable model catalog is available right now; you can still follow the current session model (falling back to the DSH default when unavailable).',
        settingEntryLocation: 'MakeIt entry location',
        settingEntryLocationHint: 'Show the entry in the sidebar, the DSH Settings page, or both. The MakeIt card in the native right sidebar is always available regardless of this setting. The change applies immediately and persists.',
        settingFloatCardEnabled: 'Show the floating progress card in the conversation header',
        settingFloatCardEnabledHint: 'When off, the conversation header no longer shows the floating progress card; tasks remain available in the full panel and right sidebar. Turn it back on here.',
        settingEntryBoth: 'Sidebar and Settings page (both)',
        settingEntrySidebar: 'Sidebar only (sidebar)',
        settingEntrySettings: 'Settings page only (settings)',
        settingDataFile: 'Data file path',
        settingDataFileHint: 'Leave empty for the default ($DSH_HOME/makeit/cards.json; legacy default data is copied to the new default location on first read); otherwise use an absolute path. New reads and writes switch immediately without migrating existing data.',
        settingDataFilePlaceholder: 'Leave empty for the default data file',
        settingsSectionLaunch: 'New session defaults',
        launchPresetUnavailable: 'Unavailable',
        settingDefaultAgentPreset: 'Default mode',
        settingDefaultPermissionPreset: 'Default session permission',
        settingDefaultWorkspaceId: 'Default workspace',
        settingLaunchHint: 'These only prefill new task cards; each card can override them while creating or editing.',
        settingFollowDefault: 'Follow DSH default',
        launchSectionTitle: 'Session options',
        launchSectionHint: 'Applied when creating, starting, or reworking this task',
        launchLoading: 'Loading session options…',
        launchComposeSummary: 'Session options · defaults are fine (open to change target, workspace, mode, permission, model)',
        launchTargetLabel: 'Runs as',
        launchTargetSession: 'New session',
        launchTargetSubagent: 'Subagent under current session',
        launchParentLabel: 'Parent session',
        launchParentEmpty: 'Choose a parent session',
        launchWorkspaceLabel: 'Workspace',
        launchWorkspaceAuto: 'Follow current session',
        launchWorkspaceNone: 'Unspecified (host default)',
        launchModeLabel: 'Mode',
        launchModeDefault: 'Follow DSH default',
        launchPermissionLabel: 'Session permission',
        launchModelLabel: 'Model',
        launchModelInherit: 'Model inherited from the parent session',
        launchModelDefaultCurrent: 'Follow DSH default model (current: {route})',
        launchModelDefaultUnavailable: 'Follow DSH default model (currently unavailable)',
        launchPermissionDefault: 'Follow DSH default',
        launchConfigSummaryPrefix: 'Launch config',
        launchTargetSubagentBadge: 'Subagent',
        launchInheritWorkspace: 'Inherits parent workspace',
        launchInheritPermission: 'Inherits parent permission',
        launchSubagentNeedsSession: 'Open a session first to spawn a subagent under it.',
        launchSubagentUnavailable: 'Subagents are not available in this DSH environment.',
        launchSubagentPermissionFull: 'Inherited from this session: Full access. The subagent inherits full access, with approval policy pinned to never.',
        launchSubagentPermissionLimited: 'Inherited from this session: {permission}. A subagent can inherit full access only when its parent is Full access.',
        launchSubagentNoSession: 'Inherited from the current session; a subagent can inherit full access only when its parent is Full access.',
        launchSubagentModeNote: 'The subagent runs under the parent session and shares its workspace; its mode can still be chosen separately.',
        launchWorkspaceUnknown: 'Workspace {id}',
        launchModeUnknown: 'Mode {id}',
        launchPermissionUnknown: 'Permission {id}',
        launchCatalogHint: 'Modes or permissions missing from the host catalog are hidden; saved values stay validated.',
        errLaunchSubagent: 'A subagent needs an open current session first.',
        progressTitle: 'Task progress',
        progressAria: 'Task card completion progress',
        progressValue: '{done} of {total} done · {percent}%',
        progressMeta: 'In progress {doing} · Pending {pending} · Rework {rework} · Done {done}',
        retroSummary: 'Retro',
        retroFirstPassRate: 'First-pass {rate}% ({firstPass}/{done})',
        retroAvgRework: 'Avg rework {avg}',
        retroTopCategories: 'Common rework: {categories}',
        retroClarify: 'Clarify avg {rounds} rounds / {q} questions per round',
        retroCategoryRequirement: 'Requirement misunderstanding',
        retroCategoryVerification: 'No verification / unclear how to verify',
        retroCategoryIncompleteFix: 'Rework incomplete',
        retroCategoryUx: 'UI/UX',
        retroCategoryScope: 'Scope drift',
        retroCategoryData: 'Data not persisted',
        retroCategoryPerformance: 'Performance',
        retroCategoryOther: 'Other',
        filterAria: 'Filter task cards by status',
        filterAll: 'All',
        filterDoing: 'In progress',
        filterPending: 'Pending sign-off',
        filterRework: 'Rework',
        filterDone: 'Done',
        filterArchived: 'Archived',
        filterTrash: 'Trash',
        searchLabel: 'Search task cards',
        searchPlaceholder: 'Search titles, requirements, or feedback',
        sortLabel: 'Sort by',
        sortUpdated: 'Recently updated',
        sortCreated: 'Newest created',
        sortDue: 'Due date',
        sortTitle: 'Title',
        filterEmpty: 'No task cards match the current filters.',
        filterReset: 'Clear filters',
        priorityLabel: 'Priority',
        priorityHigh: 'High priority',
        priorityNormal: 'Normal priority',
        priorityLow: 'Low priority',
        dueDateEditLabel: 'Due date (optional)',
        dueDateMeta: 'Due {date}',
        overdueLabel: 'Overdue',
        archivedBadge: 'Archived',
        editCard: 'Edit',
        saveEdit: 'Save changes',
        savingEdit: 'Saving…',
        editRequirementLabel: 'Requirement (basis for agent execution and automatic judgment)',
        editRequirementCompletedHint: 'Completed cards cannot change the requirement; revoke the completion sign-off first (no rework needed).',
        errEditRequirementRequired: 'The requirement cannot be empty.',
        errEditTitleTooLong: 'The title must be at most 120 characters.',
        errEditCompletedRequirement: 'A completed card cannot change its requirement directly; revoke the completion sign-off first.',
        archiveCard: 'Archive',
        unarchiveCard: 'Restore',
        deleteCard: 'Delete',
        deleteConfirmPrompt: 'The card will be moved to Trash and can be restored from there. Delete this card?',
        deleteConfirm: 'Move to Trash',
        deleting: 'Deleting…',
        restoreCard: 'Restore from Trash',
        purgeCard: 'Delete permanently',
        purgeConfirmPrompt: 'This cannot be undone. Permanently delete this card?',
        purgeConfirmPromptSessions: 'This will permanently delete this card and its {count} linked DSH session(s), including subagent sessions and logs. This cannot be undone. Continue?',
        purgeConfirm: 'Delete permanently',
        purging: 'Deleting permanently…',
        noticeUpdated: 'Task card updated.',
        noticeArchived: 'Task card archived. View or restore it under Archived.',
        noticeUnarchived: 'Task card restored.',
        noticeDeleted: 'Task card moved to Trash.',
        noticeRestoredDeleted: 'Task card restored from Trash.',
        noticePurged: 'Task card permanently deleted.',
        noticePurgedSessions: 'Task card and {count} linked session(s) permanently deleted.',
        trashBulkSelect: 'Select',
        trashBulkSelectAll: 'Select all',
        trashBulkSelectAllAria: 'Select all visible trash cards',
        trashBulkClear: 'Clear selection',
        trashBulkSelected: '{count} selected',
        trashBulkPurge: 'Delete selected',
        trashBulkPurgeAria: 'Bulk permanent delete, {count} card(s) selected',
        trashBulkConfirmPrompt: 'This will permanently delete {count} selected card(s) and their linked sessions. This cannot be undone. Continue?',
        trashBulkConfirm: 'Delete {count}',
        trashBulkPurging: 'Deleting {done}/{total}…',
        trashBulkCancel: 'Cancel',
        noticeBulkPurged: 'Permanently deleted {count} card(s).',
        noticeBulkPurgedSessions: 'Permanently deleted {count} card(s) and {sessions} linked session(s).',
        noticeBulkPurgePartial: 'Permanently deleted {done}; {failed} failed: {reason}',
        archivedBulkSelect: 'Select',
        archivedBulkSelectAria: 'Select archived task cards',
        archivedBulkSelectAll: 'Select all',
        archivedBulkSelectAllAria: 'Select all visible archived cards',
        archivedBulkClear: 'Clear selection',
        archivedBulkSelected: '{count} selected',
        archivedBulkRestore: 'Restore selected',
        archivedBulkRestoreAria: 'Bulk restore {count} selected card(s)',
        archivedBulkDelete: 'Move selected to trash',
        archivedBulkDeleteAria: 'Bulk move to trash, {count} card(s) selected',
        archivedBulkConfirmPrompt: 'Move {count} selected card(s) to trash?',
        archivedBulkConfirm: 'Move {count} to trash',
        archivedBulkCancel: 'Cancel',
        archivedBulkRestoring: 'Restoring ({done}/{total} done)…',
        archivedBulkDeleting: 'Moving to trash ({done}/{total} done)…',
        noticeBulkRestored: 'Restored {count} card(s).',
        noticeBulkRestorePartial: 'Restored {done}; {failed} failed: {reason}',
        noticeBulkArchivedDeleted: 'Moved {count} card(s) to trash.',
        noticeBulkArchivedDeletePartial: 'Moved {done} to trash; {failed} failed: {reason}',
        floatTitle: 'MakeIt · Task progress',
        floatOverallTitle: 'Overall progress',
        floatEmpty: 'No task cards yet',
        floatLoading: 'Loading task progress…',
        floatOpenFull: 'Open full panel',
        floatHide: 'Hide',
        floatHideAria: 'Hide the floating progress card (turn it back on in settings)',
        floatClose: 'Close task progress popover',
        floatConfirm: 'Confirm done',
        floatConfirming: 'Confirming…',
        floatConfirmAria: 'Confirm done: {title}',
        floatWaiting: 'Pending',
        floatRework: 'Rework',
        floatWaitingCount: 'Pending {count}',
        floatReworkCount: 'Rework {count}',
        floatInProgress: 'In progress',
        floatCompleted: 'Completed',
        floatDoneCount: '{done}/{total} done',
        floatSessions: '{count} linked session(s)',
        floatCompletedNote: 'Confirmed done by a human.',
        floatListHeading: 'Switch task',
        floatLoadFailed: 'Failed to load task progress: {message}',
        floatActionFailed: 'Action failed: {message}',
        floatExpandAria: 'Open task progress popover',
        floatPopoverAria: 'Task progress popover',
        floatAttention: 'Needs you: {parts}',
        floatSummaryLabel: 'Completion note',
        floatReasonLabel: 'Reason',
        floatJudgeModel: 'Judge model {model}',
        floatSourceAuto: 'Automatic',
        floatSourceAgent: 'Reported by agent',
        floatFeedbackLabel: 'Latest feedback',
        floatBriefIssues: 'Rework brief: {count} issue(s)',
        floatGoDetail: 'Details',
        floatGoRework: 'Start rework',
        floatGoStart: 'Start it',
        floatNotStarted: 'Not started yet',
        floatPhaseRunning: 'Running',
        floatPhaseIdle: 'Idle',
        floatPhaseFailed: 'Failed',
        floatCompletedBy: 'Completed by',
        floatCompletedAuto: 'Review passed, signed off',
        floatCompletedAgent: 'Signed off, no independent pass recorded',
        floatCompletedOverride: 'Manual override sign-off',
        floatCompletedAt: 'Completed {time}',
        floatCompletedAtShort: 'completed {time}',
        floatUpdatedAt: 'Updated {time}',
        floatOnlyAction: 'Only what needs me',
        floatNoAction: 'Nothing waiting on you',
        floatMoreCards: '{count} more · open the full panel',
        floatRetry: 'Retry',
        floatNewIdea: 'New idea',
        floatCurrentSession: 'Current session',
        floatDueShort: 'Due {date}',
        floatOverdueShort: 'Overdue',
        cardHistory: 'History ({count})',
        historyCreated: 'Created',
        historyCompleted: 'Completed',
        historyRejected: 'Rejected / rework',
        historySession: 'Session linked',
        historyAutoUnchecked: 'Auto-unchecked',
        historyUpdated: 'Edited',
        historyArchived: 'Archived',
        historyUnarchived: 'Restored',
        historyBySystem: 'System',
        historyByUser: 'User',
        historyByAgent: 'Agent',
        historyByAuto: 'Auto-judge',
      },
    };

    const CSS = [
      ".tc-root{--tc-line:var(--dsw-alias-border-l1);--tc-line-strong:var(--dsw-alias-border-l2);--tc-text:var(--dsw-alias-label-primary);--tc-sub:var(--dsw-alias-label-secondary);--tc-surface:var(--dsw-alias-bg-layer-1);--tc-brand:var(--dsw-alias-brand-primary);--tc-radius-panel:16px;height:100%;min-height:0;overflow-y:auto;overflow-x:hidden;box-sizing:border-box;background:var(--dsw-alias-bg-base);color:var(--tc-text);font-size:14px;line-height:1.5;letter-spacing:normal;-webkit-font-smoothing:antialiased;}",
      ".tc-root *{box-sizing:border-box;}",
      ".tc-root h1,.tc-root h2,.tc-root p{margin:0;letter-spacing:normal;}",
      ".tc-root button:focus-visible,.tc-root input:focus-visible,.tc-root textarea:focus-visible,.tc-root select:focus-visible,.tc-root summary:focus-visible,.tc-root a:focus-visible{outline:2px solid var(--tc-brand);outline-offset:2px;}",
      ".tc-spacer{flex:1 1 auto;}",
      ".tc-muted{font-size:12px;line-height:1.5;color:var(--tc-sub);}",
      ".tc-field{display:flex;flex-direction:column;gap:8px;min-width:0;}",
      ".tc-label{display:block;font-size:12px;font-weight:500;line-height:1.5;color:var(--tc-sub);}",
      ".tc-input,.tc-textarea{display:block;width:100%;min-width:0;border:1px solid var(--tc-line-strong);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--tc-text);padding:8px 12px;font:inherit;font-size:14px;line-height:1.5;transition:border-color 160ms ease,background-color 160ms ease;}",
      ".tc-ghost-field{position:relative;display:block;min-width:0;}",
      ".tc-ghost-overlay{position:absolute;inset:0;z-index:1;pointer-events:none;overflow:hidden;white-space:pre-wrap;overflow-wrap:anywhere;box-sizing:border-box;padding:8px 12px;border:1px solid transparent;border-radius:8px;font:inherit;font-size:14px;line-height:1.5;color:var(--tc-sub);opacity:.6;}",
      ".tc-ghost-text{color:var(--tc-sub);opacity:.6;}",
      ".tc-ghost-hint{margin:4px 0 0;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-input{height:40px;}",
      ".tc-textarea{min-height:88px;resize:vertical;}",
      ".tc-input::placeholder,.tc-textarea::placeholder{color:var(--tc-sub);opacity:1;}",
      ".tc-input:hover:not(:disabled),.tc-textarea:hover:not(:disabled){border-color:color-mix(in srgb,var(--tc-brand) 35%,var(--tc-line-strong));}",
      ".tc-input:focus,.tc-textarea:focus{border-color:var(--tc-brand);}",
      ".tc-input:focus-visible,.tc-textarea:focus-visible{border-color:var(--tc-brand);outline:2px solid var(--tc-brand);outline-offset:2px;}",
      ".tc-input:disabled,.tc-textarea:disabled{background:var(--dsw-alias-bg-layer-2);border-color:var(--tc-line);color:var(--tc-sub);cursor:not-allowed;opacity:1;}",
      ".tc-input[aria-invalid=\"true\"],.tc-textarea[aria-invalid=\"true\"]{border-color:var(--dsw-alias-state-error-primary);}",
      ".tc-card-search::-webkit-search-cancel-button,.tc-existing-search::-webkit-search-cancel-button{-webkit-appearance:none;display:none;}",
      ".tc-select-wrap{position:relative;display:block;width:100%;min-width:0;}",
      ".tc-select-wrap::after{content:\"\";position:absolute;right:16px;top:50%;width:8px;height:8px;border-right:1.5px solid var(--tc-sub);border-bottom:1.5px solid var(--tc-sub);transform:translateY(-70%) rotate(45deg);pointer-events:none;}",
      ".tc-select-wrap:has(.tc-settings-select:disabled)::after{opacity:.6;}",
      ".tc-settings-select{width:100%;height:40px;padding:0 32px 0 12px;appearance:none;-webkit-appearance:none;cursor:pointer;}",
      ".tc-settings-select option,.tc-settings-select optgroup{background:var(--dsw-alias-bg-layer-1);color:var(--tc-text);}",
      ".tc-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:36px;padding:0 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--tc-surface);color:var(--tc-text);font:inherit;font-size:13px;font-weight:500;line-height:1.2;white-space:nowrap;cursor:pointer;appearance:none;-webkit-appearance:none;transition:background-color 160ms ease,border-color 160ms ease,color 160ms ease,transform 120ms ease-out;}",
      ".tc-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);border-color:var(--tc-line-strong);color:var(--tc-text);}",
      ".tc-btn:active:not(:disabled){transform:translateY(1px);}",
      ".tc-btn:disabled{background:transparent;border-color:var(--tc-line);color:var(--tc-sub);cursor:not-allowed;opacity:1;transform:none;}",
      ".tc-btn[aria-busy=\"true\"]{cursor:progress;}",
      ".tc-btn-primary{background:var(--tc-brand);border-color:var(--tc-brand);color:var(--dsw-alias-bg-base);font-weight:600;}",
      ".tc-btn-primary:hover:not(:disabled){background:color-mix(in srgb,var(--tc-brand) 88%,var(--tc-sub));border-color:color-mix(in srgb,var(--tc-brand) 88%,var(--tc-sub));color:var(--dsw-alias-bg-base);}",
      ".tc-btn-primary:disabled{background:var(--dsw-alias-bg-layer-2);border-color:var(--tc-line);color:var(--tc-sub);}",
      ".tc-btn-ghost{background:transparent;border-color:var(--tc-line);color:var(--tc-sub);}",
      ".tc-btn-ghost:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);border-color:var(--tc-line-strong);color:var(--tc-text);}",
      ".tc-btn-warn{background:transparent;border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 34%,var(--tc-line));color:var(--tc-text);}",
      ".tc-btn-warn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 46%,var(--tc-line-strong));color:var(--tc-text);}",
      ".tc-btn-danger{background:transparent;border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,var(--tc-line));color:var(--tc-text);}",
      ".tc-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,var(--tc-line-strong));color:var(--tc-text);}",
      ".tc-btn-danger-solid{background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-bg-base);font-weight:600;}",
      ".tc-btn-danger-solid:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 88%,var(--tc-sub));border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 88%,var(--tc-sub));color:var(--dsw-alias-bg-base);}",
      ".tc-switch{display:inline-flex;align-items:center;gap:8px;font-size:13px;line-height:1.5;color:var(--tc-text);cursor:pointer;user-select:none;}",
      ".tc-switch input{flex:0 0 auto;width:16px;height:16px;margin:0;accent-color:var(--tc-brand);}",
      ".tc-switch input:disabled{cursor:not-allowed;}",
      ".tc-inline-error{font-size:12px;line-height:1.5;color:var(--tc-text);border-left:2px solid var(--dsw-alias-state-error-primary);padding:4px 0 4px 8px;overflow-wrap:anywhere;}",
      ".tc-inline-note{font-size:12px;line-height:1.5;color:var(--tc-sub);border-left:2px solid var(--tc-line-strong);padding:4px 0 4px 8px;overflow-wrap:anywhere;}",
      ".tc-setting-hint{display:block;font-size:12px;line-height:1.5;color:var(--tc-sub);overflow-wrap:anywhere;}",
      ".tc-source-link{color:var(--tc-brand);text-decoration:underline;overflow-wrap:anywhere;}",
      ".tc-shell{width:100%;max-width:980px;min-width:0;margin:0 auto;padding:16px 24px 48px;}",
      ".tc-header{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;padding-bottom:12px;margin-bottom:12px;border-bottom:1px solid var(--tc-line);}",
      ".tc-heading{flex:1 1 auto;min-width:0;max-width:100%;}",
      ".tc-eyebrow{display:block;margin-bottom:4px;font-size:12px;font-weight:600;line-height:1.5;color:var(--tc-sub);letter-spacing:normal;}",
      ".tc-title{margin:0 0 4px;font-size:24px;font-weight:600;line-height:1.2;color:var(--tc-text);}",
      ".tc-subtitle{max-width:700px;font-size:13px;line-height:1.6;color:var(--tc-sub);overflow-wrap:anywhere;}",
      ".tc-header-actions{display:flex;flex:0 0 auto;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;max-width:100%;}",
      ".tc-header-actions .tc-btn{min-height:34px;padding:0 12px;font-size:12px;}",
      ".tc-banner{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:12px;padding:8px 12px;border:1px solid var(--tc-line);border-left:2px solid var(--tc-line-strong);border-radius:8px;background:var(--tc-surface);color:var(--tc-text);font-size:13px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-banner-info{border-left-color:var(--tc-brand);}",
      ".tc-banner-error{border-left-color:var(--dsw-alias-state-error-primary);}",
      ".tc-banner .tc-btn{min-height:30px;padding:0 8px;flex:0 0 auto;}",
      ".tc-overview{display:flex;flex-direction:column;gap:4px;margin-bottom:12px;padding:12px 16px;border:1px solid var(--tc-line);border-radius:var(--tc-radius-panel);background:var(--tc-surface);}",
      ".tc-overview-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:8px;}",
      ".tc-overview-title{font-size:13px;font-weight:600;line-height:1.4;color:var(--tc-text);}",
      ".tc-overview-value{font-size:13px;font-weight:500;line-height:1.4;color:var(--tc-text);font-variant-numeric:tabular-nums;}",
      ".tc-progress{height:6px;border:0;border-radius:8px;background:color-mix(in srgb,var(--tc-sub) 14%,transparent);overflow:hidden;}",
      ".tc-progress-fill{display:block;height:100%;border-radius:inherit;background:var(--tc-brand);transition:width 200ms ease-out;}",
      ".tc-overview-meta{font-size:12px;line-height:1.5;color:var(--tc-sub);font-variant-numeric:tabular-nums;}",
      ".tc-retro-summary{margin:0;font-size:12px;line-height:1.5;color:var(--tc-sub);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;}",
      ".tc-toolbar{display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:12px;min-width:0;}",
      ".tc-filters{display:flex;flex:0 1 auto;flex-wrap:wrap;align-items:center;gap:4px;max-width:100%;min-width:0;padding:4px;border:1px solid var(--tc-line);border-radius:8px;background:var(--tc-surface);}",
      ".tc-filter-btn{display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:0 8px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--tc-sub);font:inherit;font-size:12px;font-weight:500;line-height:1.2;white-space:nowrap;cursor:pointer;transition:background-color 160ms ease,color 160ms ease,border-color 160ms ease;}",
      ".tc-filter-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--tc-text);}",
      ".tc-filter-btn.tc-filter-active{border-color:var(--tc-line-strong);background:var(--dsw-alias-bg-layer-2);color:var(--tc-text);}",
      ".tc-toolbar-controls{display:flex;flex:1 1 280px;align-items:center;gap:8px;min-width:0;}",
      ".tc-card-search-row{display:flex;flex:1 1 auto;align-items:center;gap:8px;min-width:0;}",
      ".tc-card-search{flex:1 1 auto;width:auto;min-width:0;height:34px;padding:4px 12px;font-size:13px;}",
      ".tc-toolbar-controls > .tc-select-wrap{flex:0 0 132px;width:132px;}",
      ".tc-card-sort{height:34px;padding:4px 32px 4px 12px;font-size:13px;}",
      ".tc-search-clear{min-height:34px;padding:0 12px;font-size:12px;}",
      ".tc-list{display:flex;flex-direction:column;gap:8px;min-width:0;}",
      ".tc-card{display:flex;flex-direction:column;gap:8px;min-width:0;padding:16px;border:1px solid var(--tc-line);border-radius:var(--tc-radius-panel);background:var(--tc-surface);transition:border-color 160ms ease;}",
      ".tc-card:hover{border-color:var(--tc-line-strong);}",
      ".tc-card-done,.tc-card-archived{border-style:solid;background:var(--tc-surface);}",
      ".tc-card-head{display:flex;align-items:flex-start;gap:12px;min-width:0;}",
      ".tc-checkbox{appearance:none;-webkit-appearance:none;flex:0 0 auto;display:inline-grid;place-content:center;width:20px;height:20px;margin:0;border:1.5px solid var(--tc-line-strong);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-bg-base);cursor:pointer;opacity:1;transition:border-color 160ms ease,background-color 160ms ease;}",
      ".tc-checkbox:checked{border-color:var(--tc-brand);background:var(--tc-brand);color:var(--dsw-alias-bg-base);}",
      ".tc-checkbox:checked::after{content:\"\";width:10px;height:5px;border-left:2px solid currentColor;border-bottom:2px solid currentColor;transform:translateY(-1px) rotate(-45deg);}",
      ".tc-checkbox:hover:not(:disabled){border-color:var(--tc-brand);}",
      ".tc-checkbox:disabled{border-color:var(--tc-line);background:var(--dsw-alias-bg-layer-2);color:var(--tc-sub);cursor:not-allowed;}",
      ".tc-checkbox:disabled:checked{border-color:var(--tc-line-strong);background:var(--dsw-alias-bg-layer-2);color:var(--tc-sub);}",
      ".tc-card-main{display:flex;flex:1 1 auto;flex-direction:column;gap:4px;min-width:0;}",
      ".tc-card-title{margin:0;color:var(--tc-text);font-size:16px;font-weight:600;line-height:1.4;overflow-wrap:anywhere;}",
      ".tc-card-meta{display:flex;flex-wrap:wrap;gap:4px 8px;color:var(--tc-sub);font-size:12px;font-weight:500;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-meta-priority-high{color:var(--tc-text);font-weight:600;}",
      ".tc-meta-priority-low{color:var(--tc-sub);}",
      ".tc-meta-due{font-variant-numeric:tabular-nums;}",
      ".tc-meta-due-overdue{color:var(--tc-text);font-weight:600;text-decoration:underline;text-decoration-color:var(--dsw-alias-state-error-primary);text-underline-offset:4px;}",
      ".tc-meta-override{border-left:2px solid var(--tc-brand);padding-left:4px;color:var(--tc-text);font-weight:600;}",
      ".tc-card-summary-requirement{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;margin:0;overflow:hidden;overflow-wrap:anywhere;color:var(--tc-sub);font-size:13px;line-height:1.6;}",
      ".tc-card-tools{display:flex;flex:0 0 auto;align-items:center;gap:4px;}",
      ".tc-pill{display:inline-flex;flex:0 0 auto;align-items:center;min-height:24px;padding:2px 8px;border:1px solid var(--tc-line);border-left:2px solid var(--tc-line-strong);border-radius:8px;background:transparent;color:var(--tc-text);font-size:12px;font-weight:600;line-height:1.4;white-space:nowrap;}",
      ".tc-pill-doing{border-left-color:var(--tc-line-strong);color:var(--tc-text);}",
      ".tc-pill-done{border-left-color:var(--dsw-alias-state-success-primary);color:var(--tc-text);}",
      ".tc-pill-rework{border-left-color:var(--dsw-alias-state-warn-primary);color:var(--tc-text);}",
      ".tc-pill-pending{border-left-color:var(--tc-brand);color:var(--tc-text);}",
      ".tc-pill-trash{border-left-color:var(--dsw-alias-state-error-primary);color:var(--tc-text);}",
      ".tc-more-btn{min-width:30px;min-height:30px;padding:0 8px;font-size:16px;line-height:1;}",
      ".tc-more-menu{display:flex;flex-wrap:wrap;gap:8px;min-width:0;padding:8px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);}",
      ".tc-more-menu .tc-btn{min-height:32px;padding:0 8px;font-size:12px;}",
      ".tc-detail-toggle{align-self:flex-start;min-height:30px;padding:0 8px;font-size:12px;}",
      ".tc-card-detail{display:flex;flex-direction:column;gap:12px;min-width:0;padding-top:12px;border-top:1px solid var(--tc-line);}",
      ".tc-detail-loading{margin:0;color:var(--tc-sub);font-size:12px;line-height:1.5;}",
      ".tc-detail-error{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}",
      ".tc-detail-error .tc-inline-error{flex:1 1 auto;min-width:0;}",
      ".tc-section{display:flex;flex-direction:column;gap:8px;min-width:0;}",
      ".tc-card-launch{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-card-launch-label{flex:0 0 auto;color:var(--tc-sub);font-size:12px;font-weight:600;line-height:1.5;}",
      ".tc-card-launch-value{min-width:0;overflow-wrap:anywhere;}",
      ".tc-requirement{margin:0;padding:8px 12px;max-height:170px;overflow-y:auto;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--tc-text);font-size:13px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;}",
      ".tc-callout{padding:8px 12px;border:1px solid var(--tc-line);border-left:2px solid var(--tc-line-strong);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--tc-text);font-size:13px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;}",
      ".tc-callout-label{display:block;margin-bottom:4px;color:var(--tc-sub);font-size:12px;font-weight:600;line-height:1.5;letter-spacing:normal;}",
      ".tc-callout-pending{border-left-color:var(--tc-brand);background:var(--dsw-alias-bg-base);}",
      ".tc-callout-warn{border-left-color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-base);}",
      ".tc-callout-success{border-left-color:var(--dsw-alias-state-success-primary);background:var(--dsw-alias-bg-base);}",
      ".tc-callout-info{border-left-color:var(--tc-brand);background:var(--dsw-alias-bg-base);}",
      ".tc-callout-error{border-left-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-base);}",
      ".tc-howto{display:flex;flex-direction:column;gap:8px;min-width:0;padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);}",
      ".tc-howto-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0;}",
      ".tc-howto-copy{display:flex;flex:1 1 auto;flex-direction:column;gap:4px;min-width:0;color:var(--tc-text);font-size:13px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-howto-label{font-size:12px;font-weight:600;line-height:1.5;color:var(--tc-sub);}",
      ".tc-howto-text{min-width:0;overflow-wrap:anywhere;}",
      ".tc-howto-copy-btn{flex:0 0 auto;min-height:28px;padding:0 8px;font-size:12px;}",
      ".tc-acceptance{display:flex;flex-direction:column;gap:8px;min-width:0;padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);}",
      ".tc-acceptance-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 8px;min-width:0;}",
      ".tc-acceptance-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none;min-width:0;}",
      ".tc-acceptance-item{display:flex;align-items:flex-start;gap:8px;min-width:0;}",
      ".tc-acceptance-copy{display:flex;flex:1 1 auto;flex-direction:column;gap:4px;min-width:0;}",
      ".tc-acceptance-line{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;color:var(--tc-text);font-size:13px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-acceptance-text{min-width:0;overflow-wrap:anywhere;}",
      ".tc-acceptance-source{color:var(--tc-sub);font-size:12px;line-height:1.4;}",
      ".tc-acceptance-verdict{min-height:20px;padding:0 4px;border-left:1px solid var(--tc-line);font-size:12px;}",
      ".tc-acceptance-verdict-met{border-color:var(--dsw-alias-state-success-primary);color:var(--tc-text);}",
      ".tc-acceptance-verdict-unmet{border-color:var(--dsw-alias-state-error-primary);color:var(--tc-text);}",
      ".tc-acceptance-verdict-uncertain{border-color:var(--dsw-alias-state-warn-primary);color:var(--tc-text);}",
      ".tc-acceptance-verdict-none{border-color:var(--tc-line);color:var(--tc-sub);}",
      ".tc-acceptance-evidence{margin:0;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-completion-rule{color:var(--tc-sub);font-size:12px;line-height:1.6;}",
      ".tc-live-note{padding:4px 0 4px 8px;border-left:2px solid var(--tc-brand);color:var(--tc-text);font-size:12px;line-height:1.5;}",
      ".tc-sessions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}",
      ".tc-chip{display:inline-flex;align-items:center;max-width:100%;min-height:28px;padding:4px 8px;border:1px solid var(--tc-line);border-radius:8px;background:transparent;color:var(--tc-text);font:inherit;font-size:12px;font-weight:500;line-height:1.4;cursor:pointer;transition:background-color 160ms ease,border-color 160ms ease;}",
      ".tc-chip:hover{border-color:var(--tc-line-strong);background:var(--dsw-alias-bg-layer-2);}",
      ".tc-card-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}",
      ".tc-split-hint{margin:0;padding:4px 0 4px 8px;border-left:2px solid var(--tc-line-strong);color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-split-children{display:flex;flex-direction:column;gap:6px;min-width:0;}",
      ".tc-split-child-list{display:flex;flex-direction:column;gap:4px;margin:0;padding:0;list-style:none;}",
      ".tc-split-child-item{display:flex;min-width:0;}",
      ".tc-split-child-link{display:flex;flex:1 1 auto;min-width:0;padding:6px 8px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--tc-text);font-size:12px;line-height:1.5;text-align:left;cursor:pointer;overflow-wrap:anywhere;}",
      ".tc-split-steps{display:flex;flex-direction:column;gap:10px;margin:0;padding:0;list-style:none;}",
      ".tc-split-step{display:flex;flex-direction:column;gap:6px;padding:10px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);min-width:0;}",
      ".tc-split-step-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}",
      ".tc-split-step-field{margin:0;font-size:12px;line-height:1.5;color:var(--tc-sub);overflow-wrap:anywhere;}",
      ".tc-split-step-actions{display:flex;flex-wrap:wrap;gap:6px;}",
      ".tc-delete-prompt{padding-left:8px;border-left:2px solid var(--dsw-alias-state-error-primary);color:var(--tc-text);font-size:13px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-trash-bulk{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:8px;padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--tc-surface);min-width:0;}",
      ".tc-trash-bulk-count{color:var(--tc-sub);font-size:12px;line-height:1.4;white-space:nowrap;}",
      ".tc-trash-bulk-confirm{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}",
      ".tc-feedback{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);}",
      ".tc-feedback-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;}",
      ".tc-override-confirm-actions{margin-top:4px;}",
      ".tc-card-edit{display:flex;flex-direction:column;gap:12px;min-width:0;padding:12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);}",
      ".tc-edit-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;}",
      ".tc-edit-title-field{grid-column:1 / -1;}",
      ".tc-compose,.tc-existing,.tc-settings{display:flex;flex-direction:column;gap:12px;min-width:0;padding:16px 20px;margin-bottom:12px;border:1px solid var(--tc-line);border-radius:var(--tc-radius-panel);background:var(--tc-surface);}",
      ".tc-compose-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 16px;padding-bottom:12px;margin-bottom:0;border-bottom:1px solid var(--tc-line);}",
      ".tc-compose-heading{display:flex;flex:1 1 0;flex-wrap:wrap;align-items:baseline;gap:4px 12px;min-width:0;}",
      ".tc-compose-title{margin:0;color:var(--tc-text);font-size:15px;font-weight:600;line-height:1.4;}",
      ".tc-compose-hint{color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-compose-body,.tc-existing-body{display:flex;flex-direction:column;gap:12px;min-width:0;}",
      ".tc-compose-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;}",
      ".tc-panel-toggle{flex:0 0 auto;min-height:32px;padding:0 12px;font-size:12px;}",
      ".tc-panel-collapsed .tc-compose-head{padding-bottom:0;border-bottom:0;margin-bottom:0;}",
      ".tc-launch{display:flex;flex-direction:column;gap:8px;min-width:0;}",
      ".tc-launch-compose{padding-top:12px;border-top:1px solid var(--tc-line);}",
      ".tc-launch-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 12px;}",
      ".tc-launch-title{color:var(--tc-text);font-size:12px;font-weight:600;line-height:1.5;}",
      ".tc-launch-hint{color:var(--tc-sub);font-size:12px;line-height:1.5;}",
      ".tc-launch-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px 12px;min-width:0;}",
      ".tc-launch-grid-subagent{grid-template-columns:repeat(3,minmax(0,1fr));}",
      ".tc-launch-field{min-width:0;gap:8px;}",
      ".tc-launch-field-model{grid-column:1 / -1;}",
      ".tc-launch-note{color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-launch-warn{padding-left:8px;border-left:2px solid var(--dsw-alias-state-warn-primary);color:var(--tc-text);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-existing-search-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0;}",
      ".tc-existing-search{flex:1 1 200px;width:auto;min-width:0;}",
      ".tc-existing-loading{margin:0;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-existing-pager{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;min-width:0;}",
      ".tc-existing-page-info{color:var(--tc-sub);font-size:12px;line-height:1.5;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;}",
      ".tc-existing-pager-actions{display:flex;align-items:center;gap:8px;margin-left:auto;flex-wrap:wrap;}",
      ".tc-existing-pager-actions .tc-btn{min-height:32px;padding:0 12px;font-size:12px;}",
      ".tc-session-row{display:flex;align-items:center;gap:12px;min-width:0;padding:8px 0;border-bottom:1px solid var(--tc-line);}",
      ".tc-session-row:last-child{border-bottom:0;}",
      ".tc-session-row-main{display:flex;flex:1 1 auto;flex-direction:column;gap:4px;min-width:0;}",
      ".tc-session-title{color:var(--tc-text);font-size:13px;font-weight:500;line-height:1.5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
      ".tc-session-meta{color:var(--tc-sub);font-size:12px;line-height:1.5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
      ".tc-session-row .tc-btn{flex:0 0 auto;min-height:32px;padding:0 12px;font-size:12px;}",
      ".tc-empty{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:24px 32px;text-align:left;border:1px solid var(--tc-line);border-radius:var(--tc-radius-panel);background:var(--tc-surface);color:var(--tc-sub);min-width:0;}",
      ".tc-empty-compact{padding:16px 20px;}",
      ".tc-empty-title{margin:0;color:var(--tc-text);font-size:15px;font-weight:600;line-height:1.4;}",
      ".tc-empty-body{margin:0;max-width:560px;color:var(--tc-sub);font-size:13px;line-height:1.6;overflow-wrap:anywhere;}",
      ".tc-empty-steps{display:flex;flex-direction:column;gap:4px;margin:4px 0 0;padding:0;list-style:none;color:var(--tc-sub);font-size:13px;line-height:1.6;overflow-wrap:anywhere;}",
      ".tc-empty-actions{display:flex;flex-wrap:wrap;justify-content:flex-start;gap:8px;margin-top:4px;}",
      ".tc-examples{display:flex;flex-direction:column;gap:8px;min-width:0;margin-top:4px;}",
      ".tc-examples-list{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px;min-width:0;}",
      ".tc-guide{display:flex;flex-direction:column;gap:4px;min-width:0;}",
      ".tc-guide-steps{display:flex;flex-wrap:wrap;gap:4px 12px;margin:0;padding:0;list-style:none;font-size:12px;line-height:1.5;color:var(--tc-sub);}",
      ".tc-guide-note{margin:0;font-size:12px;line-height:1.5;color:var(--tc-sub);}",
      ".tc-env-check{display:flex;flex-direction:column;gap:6px;min-width:0;}",
      ".tc-env-list{display:flex;flex-direction:column;gap:4px;margin:0;padding:0;list-style:none;font-size:12px;line-height:1.5;color:var(--tc-sub);}",
      ".tc-env-row{display:flex;gap:6px;min-width:0;overflow-wrap:anywhere;}",
      ".tc-env-mark{flex:0 0 auto;}",
      ".tc-env-copy{display:flex;flex-direction:column;min-width:0;overflow-wrap:anywhere;}",
      ".tc-env-detail{font-size:12px;line-height:1.5;color:var(--tc-sub);}",
      ".tc-settings-advanced-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}",
      ".tc-evo-overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:16px;background:color-mix(in srgb,var(--tc-text) 28%,transparent);}",
      ".tc-evo-dialog{display:flex;flex-direction:column;gap:12px;width:min(760px,100%);max-height:86vh;overflow:auto;padding:16px;border:1px solid var(--tc-line);border-radius:16px;background:var(--tc-surface);color:var(--tc-text);min-width:0;}",
      ".tc-evo-head{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0;}",
      ".tc-evo-title{margin:0;font-size:15px;font-weight:600;line-height:1.4;}",
      ".tc-evo-section{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);}",
      ".tc-evo-section-head{display:flex;align-items:center;flex-wrap:wrap;gap:8px;justify-content:space-between;min-width:0;}",
      ".tc-evo-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none;min-width:0;}",
      ".tc-evo-item{display:flex;flex-direction:column;gap:4px;min-width:0;padding:8px 10px;border:1px solid var(--tc-line);border-radius:8px;background:var(--tc-surface);}",
      ".tc-evo-item-head{display:flex;align-items:flex-start;flex-wrap:wrap;gap:6px 8px;min-width:0;}",
      ".tc-evo-item-text{flex:1 1 220px;min-width:0;font-size:13px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-evo-meta{font-size:12px;line-height:1.5;color:var(--tc-sub);overflow-wrap:anywhere;}",
      ".tc-evo-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-width:0;}",
      ".tc-evo-error{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere;}",
      ".tc-skill-picker{gap:8px;}",
      ".tc-skill-group{display:flex;flex-direction:column;gap:4px;min-width:0;max-height:220px;overflow:auto;}",
      ".tc-skill-group-title{font-size:12px;font-weight:600;line-height:1.4;color:var(--tc-sub);}",
      ".tc-skill-row{display:flex;align-items:flex-start;gap:8px;min-width:0;padding:4px 8px;border:1px solid var(--tc-line);border-radius:8px;cursor:pointer;}",
      ".tc-skill-row:hover{border-color:var(--tc-line-strong);background:var(--dsw-alias-bg-layer-2);}",
      ".tc-skill-row input{margin-top:2px;flex:0 0 auto;}",
      ".tc-skill-copy{display:flex;flex-direction:column;gap:2px;min-width:0;}",
      ".tc-skill-name{font-size:13px;font-weight:600;line-height:1.4;color:var(--tc-text);overflow-wrap:anywhere;}",
      ".tc-skill-headline{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;}",
      ".tc-skill-score{font-size:12px;font-weight:600;line-height:1.3;padding:0 4px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--tc-text);}",
      ".tc-skill-tag{font-size:12px;line-height:1.3;padding:0 4px;border-radius:8px;border:1px solid var(--tc-line);color:var(--tc-sub);}",
      ".tc-skill-reason{font-size:12px;line-height:1.5;color:var(--tc-text);overflow-wrap:anywhere;}",
      ".tc-skill-recommended-row{border-color:var(--tc-line-strong);background:var(--dsw-alias-bg-layer-2);}",
      ".tc-skill-desc{font-size:12px;line-height:1.45;color:var(--tc-sub);overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}",
      ".tc-skill-picker-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;}",
      ".tc-skill-next{min-height:30px;padding:0 8px;font-size:12px;}",
      ".tc-skill-controls{display:flex;flex-direction:column;gap:8px;min-width:0;}",
      ".tc-skill-filters{display:flex;flex-wrap:wrap;gap:4px;min-width:0;}",
      ".tc-skill-filter{min-height:28px;padding:0 8px;font-size:12px;border:1px solid var(--tc-line);}",
      ".tc-skill-filter-active{border-color:var(--tc-line-strong);background:var(--dsw-alias-bg-layer-2);color:var(--tc-text);font-weight:600;}",
      ".tc-skill-list{display:flex;flex-direction:column;gap:8px;min-width:0;}",
      ".tc-skill-card{display:flex;flex-direction:column;gap:8px;min-width:0;padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--tc-surface);}",
      ".tc-skill-card-selected{border-color:var(--tc-line-strong);background:var(--dsw-alias-bg-layer-2);}",
      ".tc-skill-card-incompatible,.tc-skill-card-risk{border-left:2px solid var(--dsw-alias-state-warn-primary);}",
      ".tc-skill-card-head{display:flex;align-items:flex-start;gap:8px;min-width:0;}",
      ".tc-skill-check{display:flex;flex:0 0 auto;align-items:center;gap:4px;padding-top:2px;cursor:pointer;}",
      ".tc-skill-check input{margin:0;flex:0 0 auto;}",
      ".tc-skill-rank{font-size:12px;font-weight:600;line-height:1.4;color:var(--tc-sub);font-variant-numeric:tabular-nums;}",
      ".tc-skill-card-main{display:flex;flex:1 1 auto;flex-direction:column;gap:4px;min-width:0;}",
      ".tc-skill-meta{display:flex;flex-wrap:wrap;gap:4px 8px;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-skill-flag{font-size:12px;line-height:1.3;padding:0 4px;border-radius:8px;border:1px solid var(--tc-line);color:var(--tc-sub);font-weight:500;}",
      ".tc-skill-flag-incompatible{border-color:var(--dsw-alias-state-warn-primary);color:var(--tc-text);}",
      ".tc-skill-flag-highrisk{border-color:var(--dsw-alias-state-error-primary);color:var(--tc-text);}",
      ".tc-skill-scenarios{margin:0;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-skill-scenarios-label{font-weight:600;color:var(--tc-sub);}",
      ".tc-skill-warning{margin:0;padding-left:8px;border-left:2px solid var(--dsw-alias-state-warn-primary);color:var(--tc-text);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-skill-warning-risk{border-left-color:var(--dsw-alias-state-error-primary);}",
      ".tc-skill-card-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}",
      ".tc-skill-detail-btn{min-height:28px;padding:0 8px;font-size:12px;}",
      ".tc-skill-path{min-width:0;flex:1 1 160px;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-skill-detail{padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);min-width:0;}",
      ".tc-skill-detail-path,.tc-skill-detail-when{margin:0 0 4px;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-skill-detail-body{margin:0;max-height:220px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--tc-text);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.6;}",
      ".tc-skill-show-all{align-self:flex-start;min-height:30px;padding:0 8px;font-size:12px;}",
      ".tc-example{align-self:auto;max-width:100%;min-height:32px;padding:4px 12px;border:1px solid var(--tc-line);border-left:1px solid var(--tc-line);text-align:left;white-space:normal;overflow-wrap:anywhere;font-family:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color 160ms ease,border-color 160ms ease,transform 120ms ease-out;}",
      ".tc-example:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);border-color:var(--tc-line-strong);}",
      ".tc-example:active:not(:disabled){transform:translateY(1px);}",
      ".tc-example:disabled{color:var(--tc-sub);cursor:not-allowed;}",
      ".tc-session-options{display:flex;flex-direction:column;min-width:0;gap:0;padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--tc-text);font-size:12px;line-height:1.5;}",
      ".tc-session-options[open]{gap:8px;}",
      ".tc-session-options>summary{display:list-item;cursor:pointer;user-select:none;color:var(--tc-sub);font-size:12px;font-weight:600;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-session-options>summary:hover{color:var(--tc-text);}",
      ".tc-session-options>.tc-launch{margin-top:4px;}",
      ".tc-clarify{display:flex;flex-direction:column;gap:12px;min-width:0;padding:12px;border:1px solid var(--tc-line);border-left:2px solid var(--tc-brand);border-radius:8px;background:var(--dsw-alias-bg-base);}",
      ".tc-clarify-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 12px;}",
      ".tc-clarify-title{margin:0;color:var(--tc-text);font-size:13px;font-weight:600;line-height:1.5;}",
      ".tc-clarify-intro{margin:0;color:var(--tc-sub);font-size:13px;line-height:1.6;overflow-wrap:anywhere;}",
      ".tc-questions{display:flex;flex-direction:column;gap:8px;margin:0;padding-left:20px;color:var(--tc-text);font-size:13px;line-height:1.6;min-width:0;}",
      ".tc-questions li::marker{color:var(--tc-sub);font-weight:600;}",
      ".tc-question-item{margin:0;min-width:0;}",
      ".tc-question-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0;}",
      ".tc-question-head .tc-question-text{flex:1 1 auto;min-width:0;}",
      ".tc-question-delete{flex:0 0 auto;min-height:28px;padding:0 8px;font-size:12px;white-space:nowrap;}",
      ".tc-clarify-empty{margin:0;padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--tc-sub);font-size:13px;line-height:1.6;overflow-wrap:anywhere;}",
      ".tc-question-text{color:var(--tc-text);font-weight:600;overflow-wrap:anywhere;}",
      ".tc-question-why{margin:4px 0 8px;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-question-impact{margin:0 0 8px;}",
      ".tc-question-reason{margin:4px 0 0;color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-question-recommend-row{display:flex;align-items:center;margin-top:4px;}",
      ".tc-question-recommend{min-height:28px;padding:0 8px;font-size:12px;}",
      ".tc-option-group{display:flex;flex-direction:column;gap:4px;margin-top:8px;min-width:0;}",
      ".tc-option-label{color:var(--tc-sub);font-size:12px;font-weight:600;line-height:1.4;}",
      ".tc-option-list{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px;min-width:0;padding:8px;border:1px solid var(--tc-line-strong);border-radius:8px;background:var(--dsw-alias-bg-layer-1);}",
      ".tc-option-btn{display:inline-flex;align-items:center;gap:8px;min-height:36px;max-width:100%;padding:5px 12px;border:1px solid color-mix(in srgb,var(--tc-line-strong) 55%,var(--tc-text));border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--tc-text);font:inherit;font-size:13px;font-weight:500;line-height:1.4;text-align:left;white-space:normal;overflow-wrap:anywhere;cursor:pointer;transition:background-color 160ms ease,border-color 160ms ease,transform 120ms ease-out;}",
      ".tc-option-btn::before{content:\"\";flex:0 0 auto;width:12px;height:12px;border:1.5px solid color-mix(in srgb,var(--tc-line-strong) 45%,var(--tc-text));border-radius:8px;background:transparent;}",
      ".tc-option-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);border-color:var(--tc-line-strong);}",
      ".tc-option-btn:hover:not(:disabled)::before{border-color:var(--tc-brand);}",
      ".tc-option-btn:active:not(:disabled){transform:translateY(1px);}",
      ".tc-option-btn:disabled{background:var(--dsw-alias-bg-base);border-color:var(--tc-line);color:var(--tc-sub);cursor:not-allowed;opacity:1;}",
      ".tc-option-btn:disabled::before{border-color:var(--tc-line);}",
      ".tc-option-selected{border-color:var(--tc-brand);border-width:2px;padding:4px 11px;background:color-mix(in srgb,var(--tc-brand) 10%,var(--dsw-alias-bg-base));font-weight:600;}",
      ".tc-option-selected::before{border-color:var(--tc-brand);background:var(--tc-brand);}",
      ".tc-option-recommended{display:inline-flex;align-items:center;flex:0 0 auto;min-height:20px;padding:0 4px;border:1px solid var(--tc-line-strong);border-left:2px solid var(--tc-brand);border-radius:8px;background:transparent;color:var(--tc-text);font-size:12px;font-weight:600;line-height:1.4;}",
      ".tc-option-copy{display:flex;flex-direction:column;gap:2px;min-width:0;}",
      ".tc-option-detail{font-size:12px;font-weight:400;line-height:1.4;color:var(--tc-sub);overflow-wrap:anywhere;}",
      ".tc-other-answer,.tc-free-answer{display:flex;flex-direction:column;gap:4px;margin-top:8px;min-width:0;}",
      ".tc-media-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px;min-width:0;}",
      ".tc-media-note{color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-stt-review,.tc-attachment-panel,.tc-jobs-panel{display:flex;flex-direction:column;gap:8px;min-width:0;margin-top:12px;padding:12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);}",
      ".tc-stt-review{border-left:2px solid var(--tc-brand);}",
      ".tc-stt-head,.tc-job-head,.tc-att-row{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;min-width:0;}",
      ".tc-att-row{padding:8px 0;border-bottom:1px solid var(--tc-line);}",
      ".tc-att-row:last-child{border-bottom:none;}",
      ".tc-att-name{font-weight:600;color:var(--tc-text);font-size:13px;overflow-wrap:anywhere;flex:1 1 200px;}",
      ".tc-att-badge{font-size:12px;color:var(--tc-text);padding:2px 8px;border:1px solid var(--tc-line);border-radius:8px;}",
      ".tc-att-badge-ok{border-color:var(--dsw-alias-state-success-primary);}",
      ".tc-att-badge-failed,.tc-att-badge-error{border-color:var(--dsw-alias-state-error-primary);}",
      ".tc-att-reason{color:var(--tc-sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-compose{position:relative;}",
      ".tc-compose.tc-drop-active{border-color:var(--tc-brand);}",
      ".tc-drop-mask{position:absolute;inset:0;z-index:5;display:flex;align-items:center;justify-content:center;padding:16px;border:2px dashed var(--tc-brand);border-radius:var(--tc-radius-panel);background:color-mix(in srgb,var(--tc-brand) 10%,var(--dsw-alias-bg-base));pointer-events:none;transition:opacity 160ms ease;}",
      ".tc-drop-card{display:flex;flex-direction:column;align-items:center;gap:8px;max-width:100%;padding:16px 24px;border:1px solid var(--tc-line-strong);border-radius:16px;background:var(--tc-surface);color:var(--tc-text);text-align:center;}",
      ".tc-drop-title{font-size:15px;font-weight:600;line-height:1.4;}",
      ".tc-drop-desc{font-size:12px;line-height:1.5;color:var(--tc-sub);}",
      ".tc-att-item{gap:8px 12px;}",
      ".tc-att-item .tc-att-reason{flex:1 1 100%;}",
      ".tc-att-thumb{flex:0 0 48px;width:48px;height:48px;object-fit:cover;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-layer-2);}",
      ".tc-att-filecard{flex:0 0 48px;display:flex;align-items:center;justify-content:center;width:48px;height:48px;border:1px solid var(--tc-line-strong);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--tc-text);font-size:12px;font-weight:600;line-height:1.2;overflow:hidden;text-overflow:ellipsis;}",
      ".tc-att-size{flex:0 0 auto;color:var(--tc-sub);font-size:12px;line-height:1.5;white-space:nowrap;}",
      ".tc-att-remove{flex:0 0 auto;min-height:32px;padding:0 8px;}",
      ".tc-att-notices{display:flex;flex-direction:column;gap:4px;margin-top:8px;min-width:0;}",
      ".tc-att-notice{padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--tc-text);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-att-notice-duplicate{border-color:var(--dsw-alias-state-warn-primary);}",
      ".tc-att-notice-rejected,.tc-att-notice-read-failed{border-color:var(--dsw-alias-state-error-primary);}",
      ".tc-jobs-list{display:flex;flex-direction:column;gap:8px;min-width:0;}",
      ".tc-job-item{padding:12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:8px;min-width:0;}",
      ".tc-job-item.tc-job-active{border-left:2px solid var(--tc-brand);}",
      ".tc-job-title{margin:0;color:var(--tc-text);font-size:13px;font-weight:600;line-height:1.5;overflow-wrap:anywhere;flex:1 1 240px;}",
      ".tc-job-progress{font-size:12px;color:var(--tc-sub);line-height:1.5;}",
      ".tc-job-question{padding:8px 0;border-top:1px solid var(--tc-line);display:flex;flex-direction:column;gap:4px;}",
      ".tc-option-btn[aria-checked=\"true\"]{border-color:var(--tc-brand);border-width:2px;padding:4px 11px;background:color-mix(in srgb,var(--tc-brand) 10%,var(--dsw-alias-bg-base));font-weight:600;}",
      "@media (prefers-reduced-motion:reduce){.tc-root .tc-media-bar *,.tc-root .tc-jobs-panel *,.tc-root .tc-stt-review *{transition:none !important;animation:none !important;}}",
      ".tc-other-input{min-height:44px;padding:6px 12px;font-size:13px;}",
      ".tc-clarify-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;}",
      ".tc-reframe-block{display:flex;flex-direction:column;align-items:flex-start;gap:8px;min-width:0;}",
      ".tc-reframe-result{display:flex;flex-direction:column;gap:10px;width:100%;min-width:0;padding:10px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--tc-surface);}",
      ".tc-reframe-section{display:flex;flex-direction:column;gap:4px;min-width:0;}",
      ".tc-reframe-section-title{margin:0;font-size:12px;font-weight:600;color:var(--tc-sub);}",
      ".tc-reframe-list{display:flex;flex-direction:column;gap:6px;margin:0;padding-left:18px;font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-reframe-item{display:flex;flex-direction:column;gap:2px;min-width:0;}",
      ".tc-reframe-term{font-weight:600;}",
      ".tc-reframe-desc{color:var(--tc-sub);}",
      ".tc-reframe-source{color:var(--tc-brand);text-decoration:underline;overflow-wrap:anywhere;}",
      ".tc-reframe-rewritten-text{margin:0;font-size:13px;line-height:1.6;overflow-wrap:anywhere;}",
      ".tc-retro-items{padding-left:16px;list-style:disc;}",
      ".tc-intent-card{display:flex;flex-direction:column;gap:6px;min-width:0;padding:10px 12px;border:1px solid var(--tc-line);border-left:2px solid var(--tc-brand);border-radius:8px;background:var(--dsw-alias-bg-base);}",
      ".tc-intent-title{font-size:13px;font-weight:600;}",
      ".tc-intent-row{display:flex;gap:8px;min-width:0;font-size:12px;line-height:1.5;}",
      ".tc-intent-label{flex:0 0 auto;min-width:72px;color:var(--tc-sub);}",
      ".tc-intent-value{min-width:0;overflow-wrap:anywhere;}",
      ".tc-intent-list{margin:0;padding-left:16px;min-width:0;overflow-wrap:anywhere;}",
      ".tc-badge{display:inline-flex;align-self:flex-start;align-items:center;min-height:24px;padding:2px 8px;border:1px solid var(--tc-line);border-left:2px solid var(--tc-brand);border-radius:8px;background:transparent;color:var(--tc-text);font-size:12px;font-weight:600;line-height:1.4;}",
      ".tc-badge-research,.tc-badge-pending{border-left-color:var(--tc-brand);color:var(--tc-text);}",
      ".tc-research,.tc-brief{display:flex;flex-direction:column;min-width:0;padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--tc-text);font-size:12px;line-height:1.5;}",
      ".tc-research summary,.tc-brief summary{display:list-item;cursor:pointer;user-select:none;color:var(--tc-text);font-size:13px;font-weight:600;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-research[open],.tc-brief[open]{gap:4px;}",
      ".tc-research-section{display:flex;flex-direction:column;gap:4px;margin-top:8px;min-width:0;}",
      ".tc-research-list{display:flex;flex-direction:column;gap:4px;margin:4px 0 0;padding-left:20px;color:var(--tc-text);font-size:13px;line-height:1.6;overflow-wrap:anywhere;}",
      ".tc-research-text{margin:8px 0 0;color:var(--tc-text);font-size:13px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;}",
      ".tc-brief{border-left:2px solid var(--dsw-alias-state-warn-primary);}",
      ".tc-brief-issues{display:flex;flex-direction:column;gap:8px;max-height:360px;margin:8px 0 0;padding:0 4px 0 20px;overflow-y:auto;color:var(--tc-text);font-size:13px;line-height:1.6;overflow-wrap:anywhere;}",
      ".tc-brief-issues li{min-width:0;overflow-wrap:anywhere;}",
      ".tc-severity{display:inline-flex;align-items:center;margin-right:4px;padding:2px 8px;border:1px solid var(--tc-line);border-left:2px solid var(--tc-line-strong);border-radius:8px;background:transparent;color:var(--tc-text);font-size:12px;font-weight:600;line-height:1.4;white-space:nowrap;}",
      ".tc-severity-blocker{border-left-color:var(--dsw-alias-state-error-primary);}",
      ".tc-severity-major{border-left-color:var(--dsw-alias-state-warn-primary);}",
      ".tc-severity-minor{border-left-color:var(--tc-line-strong);}",
      ".tc-prompt{display:flex;flex-direction:column;min-width:0;padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--tc-sub);font-size:12px;line-height:1.5;}",
      ".tc-prompt summary{cursor:pointer;user-select:none;color:var(--tc-text);font-size:13px;font-weight:600;line-height:1.5;}",
      ".tc-prompt pre{margin:8px 0 0;padding:8px 12px;max-height:240px;overflow:auto;border:1px solid var(--tc-line);border-radius:8px;background:var(--tc-surface);color:var(--tc-text);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;}",
      ".tc-history-list{display:flex;flex-direction:column;gap:8px;max-height:360px;margin:8px 0 0;padding:0;overflow-y:auto;list-style:none;}",
      ".tc-history-item{min-width:0;padding:8px 12px;border:1px solid var(--tc-line);border-radius:8px;background:var(--tc-surface);color:var(--tc-text);font-size:12px;line-height:1.6;}",
      ".tc-history-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;}",
      ".tc-history-kind{color:var(--tc-text);font-weight:600;}",
      ".tc-history-time,.tc-history-by{color:var(--tc-sub);}",
      ".tc-history-note{margin:4px 0 0;color:var(--tc-text);white-space:pre-wrap;overflow-wrap:anywhere;}",
      ".tc-history-session{margin:4px 0 0;color:var(--tc-sub);overflow-wrap:anywhere;}",
      ".tc-settings-form{display:flex;flex-direction:column;gap:12px;min-width:0;}",
      ".tc-settings-group{display:flex;flex-direction:column;gap:12px;min-width:0;margin:0;padding:12px 16px 16px;border:1px solid var(--tc-line);border-radius:8px;}",
      ".tc-settings-legend{padding:0 4px;color:var(--tc-sub);font-size:12px;font-weight:600;line-height:1.5;letter-spacing:normal;}",
      ".tc-settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;min-width:0;}",
      ".tc-settings-grid-3{grid-template-columns:repeat(3,minmax(0,1fr));}",
      ".tc-setting{display:flex;flex-direction:column;gap:8px;min-width:0;}",
      ".tc-setting-toggle{display:flex;align-items:flex-start;gap:8px;min-width:0;cursor:pointer;}",
      ".tc-setting-toggle input{flex:0 0 auto;width:16px;height:16px;margin:2px 0 0;accent-color:var(--tc-brand);}",
      ".tc-setting-toggle input:disabled{cursor:not-allowed;}",
      ".tc-setting-toggle-copy{display:flex;flex-direction:column;gap:4px;min-width:0;}",
      ".tc-setting-toggle-label{color:var(--tc-text);font-size:13px;line-height:1.5;overflow-wrap:anywhere;}",
      ".tc-settings-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0;}",
      ".tc-settings-error-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px;}",
      "@media (max-width:920px){.tc-launch-grid,.tc-launch-grid-subagent{grid-template-columns:repeat(2,minmax(0,1fr));}.tc-settings-grid-3{grid-template-columns:repeat(2,minmax(0,1fr));}}",
      "@media (max-width:640px){.tc-shell{padding:8px 14px 40px;}.tc-title{font-size:22px;margin-bottom:0;}.tc-header{flex-wrap:nowrap;align-items:center;gap:8px 12px;padding-bottom:4px;margin-bottom:4px;}.tc-heading{flex:1 1 0;}.tc-subtitle{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}.tc-header-actions{flex:0 0 auto;justify-content:flex-end;flex-wrap:wrap;gap:4px;}.tc-header-actions .tc-btn{min-height:32px;padding:0 8px;font-size:12px;}.tc-overview,.tc-card,.tc-compose,.tc-existing,.tc-settings{padding:16px;}.tc-overview{padding:8px 12px;margin-bottom:4px;}.tc-empty{padding:16px 20px;}.tc-launch-grid,.tc-launch-grid-subagent,.tc-settings-grid,.tc-settings-grid-3,.tc-edit-grid{grid-template-columns:1fr;}.tc-toolbar{align-items:center;gap:8px;margin-bottom:4px;}.tc-filters{flex:1 1 100%;flex-wrap:nowrap;overflow-x:auto;}.tc-filters::-webkit-scrollbar{display:none;}.tc-filter-btn{flex:0 0 auto;min-height:28px;}.tc-toolbar-controls{flex:1 1 100%;flex-wrap:nowrap;}.tc-toolbar-controls > .tc-select-wrap{flex:0 0 108px;width:108px;min-width:108px;}.tc-card-search-row{flex:1 1 auto;width:auto;}.tc-card-head{gap:8px;}.tc-card-tools{gap:4px;}.tc-session-row{align-items:flex-start;flex-wrap:wrap;}.tc-existing-pager{align-items:flex-start;}.tc-clarify-actions,.tc-feedback-actions{justify-content:flex-start;}}",
      ".tc-root-rightbar{--tc-radius-panel:8px;}",
      ".tc-root-rightbar .tc-shell{padding:10px 12px 32px;}",
      ".tc-root-rightbar .tc-header{flex-wrap:wrap;align-items:center;gap:8px;padding-bottom:8px;margin-bottom:8px;}",
      ".tc-root-rightbar .tc-heading{flex:1 1 100%;}",
      ".tc-root-rightbar .tc-eyebrow,.tc-root-rightbar .tc-subtitle{display:none;}",
      ".tc-root-rightbar .tc-title{font-size:20px;margin-bottom:0;}",
      ".tc-root-rightbar .tc-header-actions{flex:1 1 100%;justify-content:flex-start;gap:4px;}",
      ".tc-root-rightbar .tc-header-actions .tc-btn{min-height:32px;padding:0 8px;font-size:12px;}",
      ".tc-root-rightbar .tc-overview{padding:8px 12px;margin-bottom:8px;}",
      ".tc-root-rightbar .tc-overview-meta{font-size:11px;}",
      ".tc-root-rightbar .tc-toolbar{align-items:center;gap:6px;margin-bottom:8px;}",
      ".tc-root-rightbar .tc-filters{flex:1 1 100%;flex-wrap:nowrap;overflow-x:auto;max-width:100%;scrollbar-width:none;}",
      ".tc-root-rightbar .tc-filters::-webkit-scrollbar{display:none;}",
      ".tc-root-rightbar .tc-filter-btn{flex:0 0 auto;}",
      ".tc-root-rightbar .tc-toolbar-controls{flex:1 1 100%;flex-wrap:nowrap;gap:6px;}",
      ".tc-root-rightbar .tc-toolbar-controls > .tc-select-wrap{flex:0 0 108px;width:108px;min-width:108px;}",
      ".tc-root-rightbar .tc-card{padding:12px;gap:6px;}",
      ".tc-root-rightbar .tc-card-head{gap:8px;}",
      ".tc-root-rightbar .tc-card-title{font-size:15px;}",
      ".tc-root-rightbar .tc-card-detail{padding-top:8px;gap:8px;}",
      ".tc-root-rightbar .tc-compose,.tc-root-rightbar .tc-existing,.tc-root-rightbar .tc-settings{padding:12px;margin-bottom:8px;}",
      ".tc-root-rightbar .tc-empty{padding:16px;}",
      ".tc-root-rightbar .tc-launch-grid,.tc-root-rightbar .tc-launch-grid-subagent,.tc-root-rightbar .tc-settings-grid,.tc-root-rightbar .tc-settings-grid-3,.tc-root-rightbar .tc-edit-grid{grid-template-columns:1fr;}",
      ".tc-root-rightbar .tc-settings-group{padding:10px 12px 12px;}",
      ".tc-root-rightbar .tc-option-btn{font-size:12px;}",
      ".tc-root-rightbar .tc-other-input{font-size:12px;}",
      ".tc-root-rightbar .tc-clarify-actions,.tc-root-rightbar .tc-feedback-actions{justify-content:flex-start;}",
      "@media (prefers-reduced-motion:reduce){.tc-root *,.tc-root *::before,.tc-root *::after{transition:none !important;animation:none !important;}}",
    ].join('\n');

    const FLOAT_CSS = [
      ".tc-float-root{--tc-line:var(--dsw-alias-border-l1);--tc-line-strong:var(--dsw-alias-border-l2);--tc-text:var(--dsw-alias-label-primary);--tc-sub:var(--dsw-alias-label-secondary);--tc-surface:var(--dsw-alias-bg-layer-1);--tc-brand:var(--dsw-alias-brand-primary);--tc-warn:var(--dsw-alias-state-warn-primary);position:relative;display:inline-flex;font:inherit;color:var(--tc-text);text-align:left;min-width:0;}",
      ".tc-float-trigger{position:relative;overflow:hidden;display:flex;align-items:center;gap:6px;width:auto;max-width:min(30vw,260px);min-width:96px;padding:5px 8px 7px;border:1px solid var(--tc-line);border-radius:10px;background:var(--tc-surface);color:var(--tc-text);font:inherit;text-align:left;cursor:pointer;}",
      ".tc-float-trigger:hover{border-color:var(--tc-line-strong);}",
      ".tc-float-trigger:focus-visible{outline:2px solid var(--tc-brand);outline-offset:2px;}",
      ".tc-float-top{display:flex;align-items:center;gap:6px;min-width:0;width:100%;}",
      ".tc-float-dot{flex:0 0 auto;width:6px;height:6px;border-radius:50%;background:var(--tc-sub);}",
      ".tc-float-dot-waiting{background:var(--tc-brand);}",
      ".tc-float-dot-rework{background:var(--tc-warn);}",
      ".tc-float-dot-sub{background:var(--tc-sub);}",
      ".tc-float-dot-done{background:var(--tc-line-strong);}",
      ".tc-float-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:600;line-height:1.3;color:var(--tc-text);}",
      ".tc-float-count{flex:0 0 auto;font-size:11px;line-height:1.3;color:var(--tc-sub);font-variant-numeric:tabular-nums;}",
      ".tc-float-badge{display:inline-flex;align-items:center;flex:0 0 auto;font-size:11px;line-height:1.2;padding:1px 5px;border:1px solid var(--tc-line);border-radius:6px;color:var(--tc-text);white-space:nowrap;}",
      ".tc-float-badge-attention{border-color:color-mix(in srgb,var(--tc-brand) 45%,transparent);background:color-mix(in srgb,var(--tc-brand) 12%,transparent);}",
      ".tc-float-chevron{flex:0 0 auto;width:0;height:0;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid var(--tc-sub);transform:translateY(1px);transition:transform 120ms ease-out;}",
      ".tc-float-chevron-open{transform:translateY(-2px) rotate(180deg);}",
      ".tc-float-track{position:absolute;left:0;right:0;bottom:0;height:2px;background:color-mix(in srgb,var(--tc-sub) 18%,transparent);}",
      ".tc-float-track-fill{display:block;height:100%;background:var(--tc-brand);}",
      ".tc-float-popover{position:fixed;top:62px;right:16px;z-index:1200;display:flex;flex-direction:column;gap:10px;width:min(380px,calc(100vw - 24px));max-height:calc(100vh - 86px);overflow:auto;padding:12px;border:1px solid var(--tc-line-strong);border-radius:10px;background:var(--tc-surface);color:var(--tc-text);font:inherit;font-size:12px;line-height:1.45;text-align:left;box-sizing:border-box;}",
      ".tc-float-popover-head{position:sticky;top:-12px;z-index:1;display:flex;align-items:center;justify-content:space-between;gap:8px;margin:-12px -12px 0;padding:10px 12px;border-bottom:1px solid var(--tc-line);background:var(--tc-surface);}",
      ".tc-float-popover-title{font-size:13px;font-weight:600;line-height:1.4;color:var(--tc-text);}",
      ".tc-float-head-actions{display:flex;align-items:center;gap:4px;flex:0 0 auto;}",
      ".tc-float-btn{display:inline-flex;align-items:center;justify-content:center;min-height:26px;padding:0 8px;border:1px solid var(--tc-line);border-radius:7px;background:transparent;color:var(--tc-text);font:inherit;font-size:11px;font-weight:500;line-height:1.2;cursor:pointer;white-space:nowrap;}",
      ".tc-float-btn:hover:not(:disabled){border-color:var(--tc-line-strong);background:var(--dsw-alias-bg-layer-2);}",
      ".tc-float-btn:focus-visible{outline:2px solid var(--tc-brand);outline-offset:2px;}",
      ".tc-float-btn:disabled{color:var(--tc-sub);cursor:not-allowed;}",
      ".tc-float-btn-primary{border-color:var(--tc-brand);background:var(--tc-brand);color:var(--dsw-alias-bg-base);font-weight:600;}",
      ".tc-float-btn-primary:hover:not(:disabled){background:color-mix(in srgb,var(--tc-brand) 88%,var(--tc-sub));border-color:color-mix(in srgb,var(--tc-brand) 88%,var(--tc-sub));}",
      ".tc-float-hide{color:var(--tc-sub);}",
      ".tc-float-close{width:24px;height:24px;min-height:24px;padding:0;font-size:15px;line-height:1;color:var(--tc-sub);}",
      ".tc-float-overview{display:flex;flex-direction:column;gap:5px;padding:8px 10px;border:0;border-radius:8px;background:var(--dsw-alias-bg-layer-2);}",
      ".tc-float-overview-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;}",
      ".tc-float-overview-title{font-size:12px;font-weight:600;color:var(--tc-text);}",
      ".tc-float-overview-meta{font-size:11px;color:var(--tc-sub);font-variant-numeric:tabular-nums;white-space:nowrap;}",
      ".tc-float-overview .tc-float-bar{flex:1 1 auto;width:100%;height:5px;}",
      ".tc-float-bar{height:4px;border-radius:4px;background:color-mix(in srgb,var(--tc-sub) 18%,transparent);overflow:hidden;}",
      ".tc-float-bar-fill{display:block;height:100%;border-radius:inherit;background:var(--tc-brand);}",
      ".tc-float-card{position:relative;display:flex;flex-direction:column;gap:6px;padding:8px 10px 9px 10px;border:0;border-top:1px solid var(--tc-line);border-radius:0;background:transparent;min-width:0;}",
      ".tc-float-card::before{content:\"\";position:absolute;left:0;top:8px;bottom:9px;width:2px;border-radius:2px;background:transparent;}",
      ".tc-float-card-waiting::before{background:var(--tc-brand);}",
      ".tc-float-card-rework::before{background:var(--tc-warn);}",
      ".tc-float-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0;}",
      ".tc-float-card-title{flex:1 1 auto;min-width:0;font-size:13px;font-weight:600;line-height:1.4;color:var(--tc-text);overflow-wrap:anywhere;}",
      ".tc-float-card-badge{display:inline-flex;align-items:center;gap:5px;flex:0 0 auto;}",
      ".tc-float-req{margin:0;font-size:12px;line-height:1.5;color:var(--tc-sub);overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}",
      ".tc-float-note{margin:0;font-size:11px;line-height:1.45;color:var(--tc-sub);overflow-wrap:anywhere;}",
      ".tc-float-meta{font-size:11px;line-height:1.45;color:var(--tc-sub);overflow-wrap:anywhere;}",
      ".tc-float-card-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}",
      ".tc-float-cardmeta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;font-size:11px;line-height:1.4;color:var(--tc-sub);font-variant-numeric:tabular-nums;}",
      ".tc-float-cardmeta-overdue{color:var(--dsw-alias-state-error-primary);font-weight:600;}",
      ".tc-float-block{display:flex;flex-direction:column;gap:2px;min-width:0;}",
      ".tc-float-block-label{font-size:11px;font-weight:600;line-height:1.4;color:var(--tc-sub);}",
      ".tc-float-block-text{margin:0;font-size:12px;line-height:1.5;color:var(--tc-text);overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;}",
      ".tc-float-block-text-2{-webkit-line-clamp:2;}",
      ".tc-float-block-text-3{-webkit-line-clamp:3;}",
      ".tc-float-source{display:inline-flex;align-items:center;font-size:11px;line-height:1.3;padding:0 5px;border:1px solid var(--tc-line);border-radius:5px;color:var(--tc-sub);white-space:nowrap;}",
      ".tc-float-inline-meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;font-size:11px;line-height:1.4;color:var(--tc-sub);overflow-wrap:anywhere;}",
      ".tc-float-attention{display:flex;align-items:center;gap:6px;width:100%;min-height:28px;padding:5px 8px;border:1px solid color-mix(in srgb,var(--tc-brand) 35%,transparent);border-radius:7px;background:color-mix(in srgb,var(--tc-brand) 10%,transparent);color:var(--tc-text);font:inherit;font-size:11px;font-weight:600;line-height:1.3;text-align:left;cursor:pointer;white-space:normal;overflow-wrap:anywhere;}",
      ".tc-float-attention:hover{background:color-mix(in srgb,var(--tc-brand) 16%,transparent);}",
      ".tc-float-attention:focus-visible{outline:2px solid var(--tc-brand);outline-offset:2px;}",
      ".tc-float-attention-text{flex:1 1 auto;min-width:0;}",
      ".tc-float-attention-go{flex:0 0 auto;color:var(--tc-sub);font-size:11px;}",
      ".tc-float-list-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;}",
      ".tc-float-list-heading{font-size:11px;font-weight:600;color:var(--tc-sub);line-height:1.4;}",
      ".tc-float-filter{display:inline-flex;align-items:center;gap:5px;min-height:22px;padding:0 7px;border:1px solid var(--tc-line);border-radius:6px;background:transparent;color:var(--tc-sub);font:inherit;font-size:11px;line-height:1.3;cursor:pointer;white-space:nowrap;}",
      ".tc-float-filter:hover{border-color:var(--tc-line-strong);color:var(--tc-text);}",
      ".tc-float-filter:focus-visible{outline:2px solid var(--tc-brand);outline-offset:2px;}",
      ".tc-float-filter[aria-pressed='true']{border-color:var(--tc-brand);color:var(--tc-text);font-weight:600;}",
      ".tc-float-list{display:flex;flex-direction:column;gap:0;min-width:0;}",
      ".tc-float-row{position:relative;display:flex;flex-direction:column;align-items:stretch;gap:2px;width:100%;min-width:0;padding:6px 8px;border:0;border-top:1px solid var(--tc-line);border-radius:0;background:transparent;color:var(--tc-text);font:inherit;font-size:12px;line-height:1.35;text-align:left;cursor:pointer;}",
      ".tc-float-row:hover{background:var(--dsw-alias-bg-layer-2);}",
      ".tc-float-row:focus-visible{outline:2px solid var(--tc-brand);outline-offset:-2px;}",
      ".tc-float-row-selected{background:var(--dsw-alias-bg-layer-2);}",
      ".tc-float-row-selected::before{content:\"\";position:absolute;left:0;top:0;bottom:0;width:2px;background:var(--tc-brand);}",
      ".tc-float-row-main{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;}",
      ".tc-float-row-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      ".tc-float-row-status{flex:0 0 auto;font-size:11px;color:var(--tc-sub);white-space:nowrap;}",
      ".tc-float-row-meta{display:block;font-size:11px;line-height:1.4;color:var(--tc-sub);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;}",
      ".tc-float-more{display:flex;width:100%;justify-content:center;min-height:24px;padding:2px 8px;border:1px dashed var(--tc-line);border-radius:6px;background:transparent;color:var(--tc-sub);font:inherit;font-size:11px;line-height:1.3;cursor:pointer;white-space:normal;}",
      ".tc-float-more:hover{border-color:var(--tc-line-strong);color:var(--tc-text);}",
      ".tc-float-more:focus-visible{outline:2px solid var(--tc-brand);outline-offset:2px;}",
      ".tc-float-error{margin:0;padding:4px 0 4px 8px;border-left:2px solid var(--dsw-alias-state-error-primary);font-size:11px;line-height:1.45;color:var(--tc-text);overflow-wrap:anywhere;}",
      ".tc-float-error-wrap{display:flex;flex-direction:column;gap:6px;min-width:0;}",
      "@media (max-width:900px){.tc-float-trigger{max-width:40vw;min-width:88px;}.tc-float-meta{font-size:11px;}}",
      "@media (prefers-reduced-motion:reduce){.tc-float-root *,.tc-float-root *::before{transition:none !important;animation:none !important;}}",
    ].join('\n');

    function errorMessage(error) {
      if (error instanceof Error && error.message) return error.message;
      return String(error ?? 'Unknown error');
    }

    function fillTemplate(template, values) {
      return String(template ?? '').replace(/\{(\w+)\}/g, (match, key) => (
        key in values ? String(values[key]) : match
      ));
    }

    function activeLocaleId(locale) {
      try {
        const snapshot = locale?.getSnapshot?.() ?? locale?.getLocale?.();
        return String(snapshot?.active ?? snapshot?.current ?? '').toLowerCase();
      } catch {
        return '';
      }
    }

    function effectiveLocaleId(locale) {
      return sharedUiLanguageOverride || activeLocaleId(locale);
    }

    function dictFor(locale) {
      return effectiveLocaleId(locale).startsWith('en') ? DICTS.en : DICTS.zh;
    }

    function formatTime(ms, lang) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
      try {
        return new Date(ms).toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
      } catch {
        return '';
      }
    }

    /** 以浏览器本地时区生成 YYYY-MM-DD，用于和截止日期做无时区偏差的比较。 */
    function localDateKey(date = new Date()) {
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }

    async function apiRequest(method, body, query = '') {
      const init = {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      };
      if (method === 'POST') {
        init.headers['content-type'] = 'application/json';
        if (body && (body.action === 'transcribeAudio' || body.action === 'createWorkJob' || body.action === 'processAttachments')) {
          init.headers['x-makeit-upload'] = '1';
        }
        if ((body?.action === 'create' && body.attachments?.items?.length)
          || (body?.action === 'previewPrompt' && body.draft?.attachments?.items?.length)) {
          init.headers['x-makeit-attachments'] = '1';
        }
        init.body = JSON.stringify(body ?? {});
      }
      const response = await fetch(query ? `${API_URL}?${query}` : API_URL, init);
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!response.ok || !data || data.ok === false) {
        const detail = data && typeof data.error === 'string' && data.error ? data.error : `HTTP ${response.status}`;
        throw new Error(detail);
      }
      return data;
    }

    function openSessionById(ctx, sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
      try {
        const uiWorkspace = ctx.get('uiWorkspace');
        if (uiWorkspace && typeof uiWorkspace.openSession === 'function') {
          uiWorkspace.openSession(sessionId);
          return true;
        }
        const sessions = ctx.get('sessions');
        if (sessions && typeof sessions.open === 'function') {
          sessions.open(sessionId);
          return true;
        }
      } catch {
        return false;
      }
      return false;
    }

    /** 取当前会话所属工作区（若当前会话未归属工作区且只有一个工作区，则用唯一工作区）。 */
    function browserContext(ctx) {
      const result = {};
      try {
        const sessions = ctx.get('sessions');
        const sessionSnapshot = sessions?.list?.getSnapshot?.();
        const current = typeof sessionSnapshot?.current === 'string' ? sessionSnapshot.current : null;
        if (current) result.sessionId = current;
        const workspaces = ctx.get('workspaces');
        const workspaceSnapshot = workspaces?.list?.getSnapshot?.();
        const items = Array.isArray(workspaceSnapshot?.items) ? workspaceSnapshot.items : [];
        if (current) {
          const owner = items.find(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(current));
          if (owner && typeof owner.workspaceId === 'string') result.workspaceId = owner.workspaceId;
        }
        if (!result.workspaceId && items.length === 1 && typeof items[0]?.workspaceId === 'string') {
          result.workspaceId = items[0].workspaceId;
        }
      } catch {
        // 浏览器环境不满足时交给 Host 使用默认工作目录。
      }
      return result;
    }

    function TaskCardsIcon({ size = 18 }) {
      const edge = typeof size === 'number' && Number.isFinite(size) ? size : 18;
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('rect', { x: 3, y: 2.5, width: 14, height: 15, rx: 2.5 }),
      h('path', { d: 'M6.4 7.3l1.25 1.25 2.05-2.25' }),
      h('path', { d: 'M11.5 7.35h2.2' }),
      h('path', { d: 'M6.4 12.1l1.25 1.25 2.05-2.25' }),
      h('path', { d: 'M11.5 12.15h2.2' }));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale;

        ctx.effect(() => locale.register(NS, { zh: DICTS.zh, en: DICTS.en }), 'dsh-makeit: dictionaries');

        function slotLabel() {
          return dictFor(locale).title;
        }

        /**
         * 输入框 ghost text 辅助 hook（内联实现，无外部依赖）。
         * 行为契约参考 r13v/use-prediction（MIT）：防抖、过期响应丢弃、IME 组合保护、
         * 仅光标在末尾且无选区时显示、Tab 接受、Esc 取消并冷却、LRU 缓存 ≤30 条。
         */
        function useGhostText({
          value,
          onAccept,
          request,
          enabled,
          debounce = 600,
          minChars = 4,
          immediateWhenEmpty = false,
          inputRef = null,
          scopeKey = '',
        }) {
          const [ghost, setGhost] = useState('');
          const seqRef = useRef(0);
          const cacheRef = useRef(new Map());
          const timerRef = useRef(null);
          const valueRef = useRef(value);
          const requestRef = useRef(request);
          const enabledRef = useRef(enabled);
          const onAcceptRef = useRef(onAccept);
          const composingRef = useRef(false);
          const focusedRef = useRef(!immediateWhenEmpty);
          const selectionAtEndRef = useRef(true);
          const dismissedRef = useRef(null);
          const lastValueRef = useRef(value);
          const immediateFiredRef = useRef(false);
          valueRef.current = value;
          requestRef.current = request;
          enabledRef.current = enabled;
          onAcceptRef.current = onAccept;

          const cancelPending = () => {
            clearTimeout(timerRef.current);
            timerRef.current = null;
            seqRef.current += 1;
          };
          const hideGhost = () => {
            cancelPending();
            setGhost('');
          };
          const syncSelection = event => {
            const target = event?.target;
            if (!target) return;
            const len = String(typeof target.value === 'string' ? target.value : (valueRef.current ?? '')).length;
            if (typeof target.selectionStart === 'number' && typeof target.selectionEnd === 'number') {
              selectionAtEndRef.current = target.selectionStart === len && target.selectionEnd === len;
            }
            if (!selectionAtEndRef.current) hideGhost();
          };
          const caretAtEnd = () => {
            const node = inputRef?.current;
            if (node && typeof node.selectionStart === 'number' && typeof node.selectionEnd === 'number') {
              const len = String(valueRef.current ?? '').length;
              return node.selectionStart === len && node.selectionEnd === len;
            }
            return selectionAtEndRef.current !== false;
          };
          const requestMeta = text => {
            try {
              const meta = typeof requestRef.current === 'function' ? requestRef.current(text) : null;
              return meta && typeof meta === 'object' ? meta : {};
            } catch {
              return {};
            }
          };
          const cacheKeyFor = (text, meta) => `${meta.field ?? ''}|${meta.cardId ?? ''}|${meta.sessionId ?? ''}|${text}`;
          const remember = (key, suggestion) => {
            if (!suggestion) return;
            const map = cacheRef.current;
            if (map.has(key)) map.delete(key);
            map.set(key, suggestion);
            while (map.size > 30) {
              const first = map.keys().next().value;
              if (first === undefined) break;
              map.delete(first);
            }
          };
          const requestNow = async text => {
            const meta = requestMeta(text);
            const cacheKey = cacheKeyFor(text, meta);
            const cached = cacheRef.current.get(cacheKey);
            if (typeof cached === 'string' && cached) {
              if (enabledRef.current && valueRef.current === text && caretAtEnd()) setGhost(cached);
              return;
            }
            if (!enabledRef.current || composingRef.current) return;
            const seq = ++seqRef.current;
            try {
              const data = await apiRequest('POST', { action: 'predictInput', ...meta });
              if (seq !== seqRef.current) return;
              if (!enabledRef.current || composingRef.current) return;
              if (valueRef.current !== text) return;
              if (!caretAtEnd()) return;
              const suggestion = data && typeof data.suggestion === 'string' ? data.suggestion.trim() : '';
              if (!suggestion) {
                setGhost('');
                return;
              }
              remember(cacheKey, suggestion);
              setGhost(suggestion);
            } catch {
              if (seq === seqRef.current) setGhost('');
            }
          };
          const schedule = text => {
            clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => {
              timerRef.current = null;
              if (!enabledRef.current || composingRef.current) return;
              if (String(valueRef.current ?? '') !== text) return;
              void requestNow(text);
            }, debounce);
          };
          const accept = () => {
            const suggestion = ghost;
            if (!suggestion) return;
            const current = String(valueRef.current ?? '');
            const meta = requestMeta(current);
            remember(cacheKeyFor(current, meta), suggestion);
            cancelPending();
            setGhost('');
            const next = `${current}${suggestion}`;
            dismissedRef.current = next;
            try {
              onAcceptRef.current?.(next);
            } catch {
              // 调用方异常不影响输入框继续使用。
            }
            const focusEnd = () => {
              try {
                const node = inputRef?.current;
                if (node && typeof node.setSelectionRange === 'function') {
                  const len = next.length;
                  node.setSelectionRange(len, len);
                }
              } catch {
                // 忽略选区设置失败。
              }
            };
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusEnd);
            else setTimeout(focusEnd, 0);
          };
          const dismiss = () => {
            const current = String(valueRef.current ?? '');
            const shouldCooldown = Boolean(ghost) || timerRef.current !== null;
            cancelPending();
            setGhost('');
            if (shouldCooldown) dismissedRef.current = current;
          };
          useEffect(() => {
            clearTimeout(timerRef.current);
            timerRef.current = null;
            seqRef.current += 1;
            setGhost('');
            const current = String(value ?? '');
            if (lastValueRef.current !== current) {
              lastValueRef.current = current;
              immediateFiredRef.current = false;
              if (dismissedRef.current !== current) dismissedRef.current = null;
            }
            if (!enabled) {
              immediateFiredRef.current = false;
              return undefined;
            }
            if (composingRef.current || !focusedRef.current) return undefined;
            if (dismissedRef.current === current) return undefined;
            if (!caretAtEnd()) return undefined;
            if (immediateWhenEmpty && current === '' && !immediateFiredRef.current) {
              immediateFiredRef.current = true;
              void requestNow(current);
              return undefined;
            }
            if (current.trim().length < minChars) return undefined;
            schedule(current);
            return () => {
              clearTimeout(timerRef.current);
              timerRef.current = null;
            };
          }, [value, enabled, scopeKey]);
          useEffect(() => () => {
            clearTimeout(timerRef.current);
            timerRef.current = null;
            seqRef.current += 1;
          }, []);
          const textareaHandlers = {
            onKeyDown: event => {
              const key = typeof event?.key === 'string' ? event.key : '';
              if (key === 'Tab' && ghost) {
                event.preventDefault();
                accept();
                return;
              }
              if (key === 'Escape') {
                if (ghost || timerRef.current !== null) {
                  event.preventDefault();
                  dismiss();
                }
                return;
              }
              if (key && !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(key)) {
                if (ghost || timerRef.current !== null) hideGhost();
              }
            },
            onFocus: event => {
              focusedRef.current = true;
              syncSelection(event);
              if (!enabledRef.current) return;
              const current = String(valueRef.current ?? '');
              if (dismissedRef.current === current) return;
              if (immediateWhenEmpty && current === '' && !immediateFiredRef.current) {
                immediateFiredRef.current = true;
                clearTimeout(timerRef.current);
                timerRef.current = null;
                void requestNow(current);
                return;
              }
              if (current.trim().length >= minChars && timerRef.current === null && !ghost) schedule(current);
            },
            onBlur: () => {
              focusedRef.current = false;
              composingRef.current = false;
              immediateFiredRef.current = false;
              hideGhost();
            },
            onCompositionStart: () => {
              composingRef.current = true;
              hideGhost();
            },
            onCompositionEnd: event => {
              composingRef.current = false;
              syncSelection(event);
              if (!enabledRef.current) return;
              const current = String(typeof event?.target?.value === 'string' ? event.target.value : (valueRef.current ?? ''));
              if (dismissedRef.current === current) return;
              if (current.trim().length >= minChars) schedule(current);
              else if (immediateWhenEmpty && current === '' && focusedRef.current && !immediateFiredRef.current) {
                immediateFiredRef.current = true;
                void requestNow(current);
              }
            },
            onSelect: event => {
              syncSelection(event);
            },
            onPaste: () => {
              if (ghost || timerRef.current !== null) hideGhost();
            },
            onScroll: () => {},
            onChange: event => {
              syncSelection(event);
            },
          };
          return {
            ghost,
            hintVisible: Boolean(ghost),
            textareaHandlers,
            accept,
            dismiss,
            syncSelection,
          };
        }

        function TaskCardsPanel({ onEntryLocation, compact = false } = {}) {
          const [, setLocaleTick] = useState(0);
          useEffect(() => {
            const bump = () => setLocaleTick(tick => tick + 1);
            const off = locale && typeof locale.subscribe === 'function' ? locale.subscribe(bump) : undefined;
            sharedUiListeners.add(bump);
            return () => {
              sharedUiListeners.delete(bump);
              if (typeof off === 'function') off();
            };
          }, []);
          const lang = effectiveLocaleId(locale).startsWith('en') ? 'en' : 'zh';
          const text = DICTS[lang];

          const [cards, setCards] = useState([]);
          const [loading, setLoading] = useState(true);
          const [loadError, setLoadError] = useState('');
          const [actionError, setActionError] = useState('');
          const [refreshing, setRefreshing] = useState(false);
          const [notice, setNotice] = useState('');
          const [form, setForm] = useState({ title: '', requirement: '', start: true });
          // ===== 语音转写状态 =====
          const [sttCaps, setSttCaps] = useState(null);
          const [sttEngineChoice, setSttEngineChoice] = useState('auto');
          const [recording, setRecording] = useState(false);
          const [sttBusy, setSttBusy] = useState(false);
          const [sttError, setSttError] = useState('');
          const [sttNotice, setSttNotice] = useState('');
          const [transcriptDrafts, setTranscriptDrafts] = useState([]);
          const mediaRecorderRef = useRef(null);
          const audioChunksRef = useRef([]);
          const audioFileInputRef = useRef(null);
          // ===== 附件入口与本地处理状态 =====
          const [attachmentsDraft, setAttachmentsDraft] = useState([]); // 已解析项（含 base64 原始 data 供后台作业使用）
          const [attachmentBusy, setAttachmentBusy] = useState(false);
          const [attachmentError, setAttachmentError] = useState('');
          const [attachmentNotices, setAttachmentNotices] = useState([]); // 去重 / 读取失败 / 限额 / 不支持的逐项提示
          const [dropActive, setDropActive] = useState(false); // 拖拽悬停在输入区时的高亮遮罩
          const attachmentFileInputRef = useRef(null);
          const attachmentsDraftRef = useRef([]); // 队列的同步镜像，供串行处理与发送读取最新值
          const attachmentLimitsRef = useRef(attachmentLimitsFromSettings(DEFAULT_SETTINGS, null));
          const attachmentQueueRef = useRef([]); // 待处理的文件队列：连续拖入按顺序排队
          const attachmentPumpRef = useRef(false);
          const dropDepthRef = useRef(0); // 嵌套子元素 dragenter/dragleave 计数，避免高亮闪烁
          // ===== 后台多需求并行做功课队列 =====
          const [workJobs, setWorkJobs] = useState([]);
          const [workJobStats, setWorkJobStats] = useState({ running: 0, queued: 0, waitingUser: 0, maxConcurrent: 3 });
          const [jobDrafts, setJobDrafts] = useState({}); // jobId -> { selected: {qid:[labels]}, custom: {qid:str}, note: str, refined: str, error: str }
          const [jobActionBusy, setJobActionBusy] = useState({});
          const [formError, setFormError] = useState('');
          const [formErrorField, setFormErrorField] = useState('');
          const [creating, setCreating] = useState(false);
          const [busyCardId, setBusyCardId] = useState(null);
          const [feedbackCardId, setFeedbackCardId] = useState(null);
          const [feedbackText, setFeedbackText] = useState('');
          const [feedbackError, setFeedbackError] = useState('');
          const [clarify, setClarify] = useState(null);
          const [reframeLoading, setReframeLoading] = useState(false);
          const [reframeResult, setReframeResult] = useState(null);
          const [reframeError, setReframeError] = useState('');
          const reframeSeqRef = useRef(0);
          const [promptPreview, setPromptPreview] = useState(null);
          const [clarifyAnswer, setClarifyAnswer] = useState('');
          const [clarifyAnswers, setClarifyAnswers] = useState({});
          const [clarifyOtherAnswers, setClarifyOtherAnswers] = useState({});
          const [research, setResearch] = useState(null);
          const [clarifyBusy, setClarifyBusy] = useState(false);
          const [clarifyError, setClarifyError] = useState('');
          const [existingSessions, setExistingSessions] = useState([]);
          const [existingLoading, setExistingLoading] = useState(true);
          const [existingError, setExistingError] = useState('');
          const [existingOpen, setExistingOpen] = useState(false);
          const [existingQueryInput, setExistingQueryInput] = useState('');
          const [existingAppliedQuery, setExistingAppliedQuery] = useState('');
          const [existingPage, setExistingPage] = useState(1);
          const [existingTotal, setExistingTotal] = useState(0);
          const [existingTotalPages, setExistingTotalPages] = useState(1);
          const [importingId, setImportingId] = useState(null);
          const [settingsOpen, setSettingsOpen] = useState(false);
          const [settings, setSettings] = useState(DEFAULT_SETTINGS);
          const [settingsDefaults, setSettingsDefaults] = useState(DEFAULT_SETTINGS);
          const [settingsWritable, setSettingsWritable] = useState(false);
          const [settingsUnavailable, setSettingsUnavailable] = useState('');
          const [settingsLoading, setSettingsLoading] = useState(true);
          const [settingsLoaded, setSettingsLoaded] = useState(false);
          const [settingsLoadError, setSettingsLoadError] = useState('');
          const [settingsForm, setSettingsForm] = useState(() => settingsToForm(DEFAULT_SETTINGS));
          const [modelCatalog, setModelCatalog] = useState(EMPTY_MODEL_CATALOG);
          const [modelCatalogReady, setModelCatalogReady] = useState(false);
          const [webSearchProviders, setWebSearchProviders] = useState([]);
          const [launchCatalog, setLaunchCatalog] = useState(EMPTY_LAUNCH_OPTIONS);
          const [launchLoading, setLaunchLoading] = useState(true);
          const [launchError, setLaunchError] = useState('');
          const [launchForm, setLaunchForm] = useState(() => cleanLaunchForm({
            launchTarget: 'session',
            workspaceId: DEFAULT_SETTINGS.defaultWorkspaceId,
            agentPreset: DEFAULT_SETTINGS.defaultAgentPreset,
            permissionPreset: DEFAULT_SETTINGS.defaultPermissionPreset,
          }));
          const [settingsSaving, setSettingsSaving] = useState(false);
          const [settingsFormError, setSettingsFormError] = useState('');
          const [settingsResetNote, setSettingsResetNote] = useState(false);
          /** 高级设置仅组件内展开状态，默认收起、不持久化。 */
          const [showAdvancedSettings, setShowAdvancedSettings] = useState(false);
          const [envCheckBusy, setEnvCheckBusy] = useState(false);
          const [envCheckResult, setEnvCheckResult] = useState(null);
          const [envCheckError, setEnvCheckError] = useState('');
          const [evolutionOpen, setEvolutionOpen] = useState(false);
          const [evolutionState, setEvolutionState] = useState({
            loading: false, loaded: false, categories: [], proposals: [], rules: [], recentRetro: [], error: '',
          });
          const [evolutionGenerating, setEvolutionGenerating] = useState(false);
          const [evolutionActionBusy, setEvolutionActionBusy] = useState('');
          const [evolutionActionError, setEvolutionActionError] = useState('');
          const aliveRef = useRef(true);
          const startTouchedRef = useRef(false);
          const launchTouchedRef = useRef(false);
          const existingRequestRef = useRef(0);
          const cardRequestRef = useRef(0);
          const launchRequestRef = useRef(0);
          const settingsRequestRef = useRef(0);
          const modelCatalogRequestRef = useRef(0);
          const modelCatalogBusyRef = useRef(false);
          const bulkPurgingRef = useRef(false);
          const archivedBulkActionRef = useRef(false);
          const existingViewRef = useRef({ page: 1, query: '' });
          const feedbackInputRef = useRef(null);
          const requirementInputRef = useRef(null);
          const feedbackGhostOverlayRef = useRef(null);
          const requirementGhostOverlayRef = useRef(null);
          const rootRef = useRef(null);
          const clarifyRef = useRef(null);
          const lastClarifyScrollRef = useRef('');
          const promptPreviewSeqRef = useRef(0);
          const detailCacheRef = useRef({});
          const detailSeqRef = useRef(new Map());
          const detailRequestsRef = useRef(new Map());
          const detailPrefetchFailuresRef = useRef(new Set());
          const detailStampRef = useRef(0);
          const prefetchInFlightRef = useRef(0);
          const cardsRef = useRef([]);
          const settingsDirtyRef = useRef(false);
          const checkboxRefs = useRef({});
          const moreButtonRefs = useRef({});
          const confirmOverrideButtonRefs = useRef({});
          const confirmDeleteButtonRefs = useRef({});
          const confirmPurgeButtonRefs = useRef({});
          const confirmFocusKeyRef = useRef('');
          const [detailCache, setDetailCache] = useState({});
          const [prefetchTick, setPrefetchTick] = useState(0);
          const [statusFilter, setStatusFilter] = useState('all');
          const [cardQuery, setCardQuery] = useState('');
          const [sortBy, setSortBy] = useState('updated');
          const [composeOpen, setComposeOpen] = useState(null);
          // 新建表单里的会话选项折叠区：默认收起，展开状态由 details 的 toggle 同步。
          const [launchOptionsOpen, setLaunchOptionsOpen] = useState(false);
          // 确认页的技能与执行模式草稿：只在澄清完成后使用，创建成功后清空。
          const [skillCatalog, setSkillCatalog] = useState([]);
          const [skillReranking, setSkillReranking] = useState(false);
          const [skillExpandAll, setSkillExpandAll] = useState(false);
          const [skillDraft, setSkillDraft] = useState([]);
          const [skillQuery, setSkillQuery] = useState('');
          // 最终提示词生成阶段的技能评分结果：全量保留，按设置项数量分页展示，可换一批。
          const [skillItems, setSkillItems] = useState([]);
          const [skillBatchOffset, setSkillBatchOffset] = useState(0);
          const [skillFilter, setSkillFilter] = useState('all');
          const [skillMeta, setSkillMeta] = useState({ reranked: false, rerankError: '', total: 0, language: 'zh' });
          const [skillAutoSelectedCount, setSkillAutoSelectedCount] = useState(0);
          const [skillDetail, setSkillDetail] = useState({});
          const [directiveDraft, setDirectiveDraft] = useState('none');
          const [directiveTextDraft, setDirectiveTextDraft] = useState('');
          /** 目标模式的默认目标文本：输入框为空时使用确认后的最终需求（受 directiveText 2000 字上限约束）。 */
          const defaultGoalText = () => String(
            (clarify && clarify.stage === 'review' ? clarify.refinedRequirement : '') || form.requirement || '',
          ).trim().slice(0, 2000);
          const effectiveDirectiveText = (mode = directiveDraft) => {
            const typed = String(directiveTextDraft || '').trim();
            if (typed) return typed;
            return mode === 'goal' ? defaultGoalText() : '';
          };
          const [cardExpanded, setCardExpanded] = useState({});
          const [cardMenuId, setCardMenuId] = useState(null);
          const [splitTarget, setSplitTarget] = useState(null);
          const [splitSteps, setSplitSteps] = useState([]);
          const [splitLoading, setSplitLoading] = useState(false);
          const [splitSubmitting, setSplitSubmitting] = useState(false);
          const [splitError, setSplitError] = useState('');
          const splitSeqRef = useRef(0);
          const [editCardId, setEditCardId] = useState(null);
          const [editForm, setEditForm] = useState({
            title: '',
            requirement: '',
            priority: 'normal',
            dueDate: '',
            ...LAUNCH_DEFAULTS,
          });
          const [editError, setEditError] = useState('');
          const [editErrorField, setEditErrorField] = useState('');
          const [confirmDeleteId, setConfirmDeleteId] = useState(null);
          const [confirmPurgeId, setConfirmPurgeId] = useState(null);
          // 回收站多选：选中集合与批量删除确认/进度。
          const [trashSelection, setTrashSelection] = useState([]);
          const [trashBulkConfirming, setTrashBulkConfirming] = useState(false);
          const [trashBulkProgress, setTrashBulkProgress] = useState(null);
          // 已归档视图多选：选中集合、批量恢复/移入回收站确认与进度。
          const [archivedSelection, setArchivedSelection] = useState([]);
          const [archivedBulkConfirming, setArchivedBulkConfirming] = useState(false);
          const [archivedBulkProgress, setArchivedBulkProgress] = useState(null);
          const [confirmOverrideId, setConfirmOverrideId] = useState(null);

          // 列表最新快照同步到 ref，供详情响应校验 revision/卡片是否仍在列表中。
          cardsRef.current = cards;

          // 回收站多选只在回收站视图内有意义：离开视图或卡片已不在回收站时，剪掉过期选中项。
          useEffect(() => {
            if (statusFilter !== 'trash') {
              setTrashSelection(previous => (previous.length > 0 ? [] : previous));
              setTrashBulkConfirming(false);
              return;
            }
            const alive = new Set(cards
              .filter(card => card && typeof card.deletedAt === 'number')
              .map(card => card.id));
            setTrashSelection(previous => {
              const next = previous.filter(id => alive.has(id));
              return next.length === previous.length ? previous : next;
            });
          }, [statusFilter, cards]);

          // 已归档多选只在已归档视图内有意义：离开视图或卡片不再是活动已归档卡时剪掉过期选中项。
          useEffect(() => {
            if (statusFilter !== 'archived') {
              setArchivedSelection(previous => (previous.length > 0 ? [] : previous));
              setArchivedBulkConfirming(false);
              return;
            }
            const alive = new Set(cards
              .filter(card => card && card.archived === true && typeof card.deletedAt !== 'number')
              .map(card => card.id));
            setArchivedSelection(previous => {
              const next = previous.filter(id => alive.has(id));
              return next.length === previous.length ? previous : next;
            });
          }, [statusFilter, cards]);

          // 设置在首次加载或保存后同步入口槽位；本面板在“设置页”位置也复用。
          useEffect(() => {
            if (typeof onEntryLocation === 'function') onEntryLocation(settings.entryLocation);
            // 设置里开关悬浮卡后立即生效，不需要重载插件。
            syncFloatCard(settings.floatCardEnabled !== false);
          }, [onEntryLocation, settings.entryLocation, settings.floatCardEnabled]);

          // 浮层点了「看详情 / 去返工 / 去开始」：等卡片到位后切回「全部」、清空搜索并展开目标卡。
          useEffect(() => {
            if (!pendingFocusCardId) return;
            if (!Array.isArray(cards) || cards.length === 0) return;
            const target = cards.find(card => card && card.id === pendingFocusCardId);
            pendingFocusCardId = '';
            if (!target) return;
            setStatusFilter('all');
            setCardQuery('');
            setCardExpanded(previous => ({ ...previous, [target.id]: true }));
          }, [cards]);

          // 功课/澄清输出出现或进入下一轮时，自动滚到输出区，避免长表单下用户手动找。
          const clarifyScrollKey = !clarify
            ? ''
            : (clarify.stage === 'questions'
                ? `questions:${clarify.round || 0}`
                : `review:${clarify.skipped ? 'skipped' : 'ready'}`);
          useEffect(() => {
            if (!clarifyScrollKey) {
              lastClarifyScrollRef.current = '';
              return undefined;
            }
            const schedule = typeof requestAnimationFrame === 'function'
              ? requestAnimationFrame
              : callback => setTimeout(callback, 0);
            const cancel = typeof cancelAnimationFrame === 'function'
              ? cancelAnimationFrame
              : clearTimeout;
            const handle = schedule(() => {
              lastClarifyScrollRef.current = clarifyScrollKey;
              const root = rootRef.current;
              const target = clarifyRef.current;
              if (!root || !target) return;
              const reduceMotion = typeof window !== 'undefined'
                && typeof window.matchMedia === 'function'
                && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
              const behavior = reduceMotion ? 'auto' : 'smooth';
              if (typeof root.scrollTo === 'function'
                && typeof root.getBoundingClientRect === 'function'
                && typeof target.getBoundingClientRect === 'function') {
                const rootRect = root.getBoundingClientRect();
                const targetRect = target.getBoundingClientRect();
                const top = root.scrollTop + targetRect.top - rootRect.top - 12;
                root.scrollTo({ top: Math.max(0, top), behavior });
                return;
              }
              if (typeof target.scrollIntoView === 'function') {
                target.scrollIntoView({ behavior, block: 'start' });
              }
            });
            return () => {
              if (typeof cancel === 'function') cancel(handle);
            };
          }, [clarifyScrollKey, skillReranking]);

          // 技能目录：进入澄清确认页时拉一次；已拉过就不重复请求。
          const skillCatalogLoadedRef = useRef(false);
          const skillRerankSeqRef = useRef(0);
          /**
           * 请求本机技能评分：后端读 SKILL.md 正文做本地检索，再由当前对话模型重排。
           * 返回全量 items（全部保留、不兼容/高风险靠后）；这里只负责保存结果与按需自动勾选。
           */
          const rerankSkillsForRequirement = useCallback(async (requirement, { autoSelectCore = false, offset = 0 } = {}) => {
            const seq = ++skillRerankSeqRef.current;
            setSkillReranking(true);
            try {
              const context = browserContext(ctx);
              const data = await apiRequest('POST', {
                action: 'rankSkills',
                requirement: String(requirement || '').slice(0, 20000),
                offset: Number.isFinite(Number(offset)) ? Number(offset) : 0,
                count: Number(settings.skillRecommendationCount) || 8,
                language: effectiveLocaleId(locale).startsWith('en') ? 'en' : 'zh',
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
              });
              if (seq !== skillRerankSeqRef.current) return;
              if (data && Array.isArray(data.items)) {
                setSkillItems(data.items);
                setSkillBatchOffset(Number.isFinite(Number(data.offset)) ? Number(data.offset) : 0);
                setSkillMeta({
                  reranked: data.reranked === true,
                  rerankError: typeof data.rerankError === 'string' ? data.rerankError : '',
                  total: Number.isInteger(data.total) ? data.total : data.items.length,
                  language: data.language === 'en' ? 'en' : 'zh',
                });
                setClarify(previous => previous && previous.stage === 'review'
                  ? {
                      ...previous,
                      skillRecommendations: Array.isArray(data.skillRecommendations) ? data.skillRecommendations : previous.skillRecommendations,
                      recommendedSkills: Array.isArray(data.recommendedSkills) ? data.recommendedSkills : previous.recommendedSkills,
                      skillItems: data.items,
                    }
                  : previous);
                if (autoSelectCore) {
                  let core = data.items
                    .filter(item => item && item.installed !== false && item.compatible !== false && item.risk !== 'high' && Number(item.score) >= 80)
                    .map(item => item.name);
                  // 没有达到 80 分的候选时，自动勾选最高分且 ≥55 的正常技能，避免推荐了却一个都没选。
                  if (core.length === 0) {
                    const best = data.items.find(item => item && item.installed !== false && item.compatible !== false && item.risk !== 'high' && Number(item.score) >= 55);
                    if (best) core = [best.name];
                  }
                  setSkillDraft(core);
                  setSkillAutoSelectedCount(core.length);
                }
              }
            } catch (error) {
              // 请求失败时保留澄清阶段已有的推荐结果，并给出可理解的降级提示。
              if (seq === skillRerankSeqRef.current) {
                setSkillMeta(previous => ({
                  ...previous,
                  reranked: false,
                  rerankError: `${effectiveLocaleId(locale).startsWith('en') ? 'Skill ranking request failed: ' : '技能推荐请求失败：'}${errorMessage(error)}`,
                }));
              }
            } finally {
              if (seq === skillRerankSeqRef.current) setSkillReranking(false);
            }
          }, [settings.skillRecommendationCount]);

          /** 技能详情按需读取：只在用户展开某条详情时读该技能的 SKILL.md 正文。 */
          const loadSkillDetail = useCallback(async name => {
            if (!name) return;
            setSkillDetail(previous => {
              const current = previous[name];
              if (current && (current.loading || current.skill)) return previous;
              return { ...previous, [name]: { loading: true, error: '', skill: null } };
            });
            try {
              const data = await apiRequest('POST', { action: 'skillDetail', name });
              if (data && data.skill) {
                setSkillDetail(previous => ({ ...previous, [name]: { loading: false, error: '', skill: data.skill } }));
              } else {
                setSkillDetail(previous => ({ ...previous, [name]: { loading: false, error: 'empty', skill: null } }));
              }
            } catch (error) {
              setSkillDetail(previous => ({ ...previous, [name]: { loading: false, error: errorMessage(error), skill: null } }));
            }
          }, []);
          const ensureSkillCatalog = useCallback(async () => {
            if (skillCatalogLoadedRef.current) return;
            skillCatalogLoadedRef.current = true;
            try {
              const data = await apiRequest('POST', { action: 'skillCatalog' });
              if (!aliveRef.current) return;
              if (data && Array.isArray(data.skills)) setSkillCatalog(data.skills);
            } catch {
              // 拉不到清单时只失去可勾选列表，不影响创建。
              skillCatalogLoadedRef.current = false;
            }
          }, []);

          // 进入澄清确认页时把技能清单拉起来；失败静默，不阻塞确认。
          useEffect(() => {
            if (clarify && clarify.stage === 'review') void ensureSkillCatalog();
          }, [clarify, ensureSkillCatalog]);

          /** 拉取后台做功课作业列表；页面重新打开/刷新后从这里恢复进度与结果。 */
          const loadWorkJobs = useCallback(async () => {
            try {
              const data = await apiRequest('POST', { action: 'workJobs' });
              if (!aliveRef.current) return;
              if (Array.isArray(data.jobs)) setWorkJobs(data.jobs);
              if (data.stats && typeof data.stats === 'object') setWorkJobStats(data.stats);
            } catch {
              // 旧版后端未挂 workJobs 时静默降级为传统单需求内联流程。
            }
          }, []);

          useEffect(() => {
            void loadWorkJobs();
            apiRequest('POST', { action: 'sttCapabilities' })
              .then(data => {
                if (!aliveRef.current) return;
                if (data && Array.isArray(data.engines)) setSttCaps(data);
              })
              .catch(() => {});
            const timer = setInterval(() => {
              if (!document || document.hidden !== true) void loadWorkJobs();
            }, 1500);
            return () => clearInterval(timer);
          }, [loadWorkJobs]);

          const readFileAsBase64 = file => new Promise((resolvePromise, reject) => {
            if (typeof FileReader !== 'function') {
              reject(new Error('当前环境不支持读取本地文件'));
              return;
            }
            const reader = new FileReader();
            reader.onload = () => {
              const result = String(reader.result || '');
              resolvePromise(result.includes(',') ? result.slice(result.indexOf(',') + 1) : result);
            };
            reader.onerror = () => reject(new Error(`读取文件失败：${file?.name || ''}`));
            reader.readAsDataURL(file);
          });

          /** 把语音文件/录音数据交给宿主侧 STT；成功后进入可见可编辑的确认框，绝不直接覆盖需求。 */
          const submitAudioForTranscription = async ({ data, name, mediaType }) => {
            setSttError('');
            setSttNotice('');
            if (!data) {
              setSttBusy(false);
              setSttError(lang === 'en' ? 'Audio is empty; please record again or choose a valid audio file.' : '音频数据为空，请重新录音或选择有效的音频文件');
              return;
            }
            setSttBusy(true);
            try {
              const res = await apiRequest('POST', {
                action: 'transcribeAudio',
                data,
                name: name || 'voice.wav',
                mediaType: mediaType || 'audio/wav',
                providerId: settings.sttProviderId || undefined,
                language: settings.sttLanguage || 'auto',
                timeoutMs: settings.sttTimeoutMs || 120000,
              });
              if (!aliveRef.current) return;
              const tr = res && res.transcript ? res.transcript : null;
              if (tr && tr.ok && String(tr.text || '').trim()) {
                const id = `tr-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
                setTranscriptDrafts(prev => [...prev, { id, name: name || '语音', text: tr.text, engine: tr.engine || '', status: 'pending' }]);
                setSttNotice(lang === 'en'
                  ? `Transcribed with ${tr.engine || 'STT'}; review/edit the text below and click Confirm before adding to requirement.`
                  : `已通过 ${tr.engine || '语音引擎'} 转写；请在下方校对修改，点击「确认转写并追加到需求」后才会进入需求。`);
              } else {
                setSttError((tr && tr.error) ? tr.error : '语音识别未返回有效文本');
              }
            } catch (error) {
              if (aliveRef.current) setSttError(errorMessage(error));
            } finally {
              if (aliveRef.current) setSttBusy(false);
            }
          };

          const toggleRecording = async () => {
            if (inputsLocked || sttBusy) return;
            setSttError('');
            setSttNotice('');
            if (recording) {
              const recorder = mediaRecorderRef.current;
              setSttBusy(true);
              if (recorder && recorder.state !== 'inactive') recorder.stop();
              setRecording(false);
              return;
            }
            try {
              const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
              const RecorderClass = typeof MediaRecorder !== 'undefined' ? MediaRecorder : (typeof window !== 'undefined' ? window.MediaRecorder : undefined);
              if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function' || !RecorderClass) {
                setSttError(lang === 'en'
                  ? 'This browser/webview does not support microphone recording; please use "Upload audio file" instead.'
                  : '当前浏览器/内嵌窗口不支持麦克风录音（权限或 MediaRecorder 不可用），请改用右侧「选择音频文件转写」。');
                return;
              }
              setSttBusy(true);
              const stream = await mediaDevices.getUserMedia({ audio: true });
              if (!aliveRef.current) {
                stream.getTracks?.().forEach(track => track.stop());
                return;
              }
              const recorder = new RecorderClass(stream);
              audioChunksRef.current = [];
              recorder.ondataavailable = event => {
                if (event && event.data && event.data.size > 0) audioChunksRef.current.push(event.data);
              };
              recorder.onstop = () => {
                try { stream.getTracks?.().forEach(track => track.stop()); } catch { /* 忽略 */ }
                if (!aliveRef.current) return;
                setRecording(false);
                const chunks = audioChunksRef.current || [];
                audioChunksRef.current = [];
                if (!chunks.length) {
                  setSttBusy(false);
                  setSttError('录音为空（未采集到音频数据），请检查麦克风后重试');
                  return;
                }
                const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
                readFileAsBase64(blob)
                  .then(data => submitAudioForTranscription({ data, name: `recording-${Date.now()}.webm`, mediaType: blob.type }))
                  .catch(error => {
                    setSttBusy(false);
                    setSttError(errorMessage(error));
                  });
              };
              mediaRecorderRef.current = recorder;
              recorder.start();
              setSttBusy(false);
              setRecording(true);
            } catch (error) {
              setSttBusy(false);
              setRecording(false);
              setSttError(`无法启动麦克风录音：${errorMessage(error)}（可改用音频文件转写，或检查系统麦克风权限）`);
            }
          };

          const handleAudioFileChange = async event => {
            const file = event?.target?.files?.[0];
            if (event?.target) event.target.value = '';
            if (!file || inputsLocked || sttBusy || recording) return;
            setSttBusy(true);
            try {
              const data = await readFileAsBase64(file);
              if (!aliveRef.current) return;
              await submitAudioForTranscription({ data, name: file.name, mediaType: file.type || 'application/octet-stream' });
            } catch (error) {
              setSttBusy(false);
              setSttError(errorMessage(error));
            }
          };

          /** 同步更新附件队列与 ref，保证连续拖入、移除、发送读到的是同一份最新队列。 */
          const updateAttachmentsDraft = updater => {
            const next = typeof updater === 'function' ? updater(attachmentsDraftRef.current) : updater;
            attachmentsDraftRef.current = Array.isArray(next) ? next : [];
            if (aliveRef.current) setAttachmentsDraft(attachmentsDraftRef.current);
            return attachmentsDraftRef.current;
          };

          /** 追加逐项提示（去重/读取失败/限额/不支持）；不清空用户已输入的文字与已有附件。 */
          const pushAttachmentNotices = notices => {
            if (!notices || notices.length === 0) return;
            if (aliveRef.current) setAttachmentNotices(prev => [...prev, ...notices]);
          };

          /** 计算内容指纹：优先 SHA-256（对解码后的字节），不可用时退化为 base64 全量比较键。 */
          const hashAttachmentData = async data => {
            try {
              const subtle = globalThis.crypto && globalThis.crypto.subtle;
              if (subtle && typeof subtle.digest === 'function' && typeof atob === 'function') {
                const binary = atob(data);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
                const digest = await subtle.digest('SHA-256', bytes);
                return 'sha256:' + Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
              }
            } catch {
              // 退化到 base64 比较键
            }
            return 'b64:' + data;
          };

          /** 把点击选择或拖入的文件追加到串行处理队列；连续拖入不会互相覆盖或丢失。 */
          const enqueueAttachmentFiles = files => {
            if (attachmentsLocked) return;
            const list = Array.from(files || []).filter(Boolean);
            if (list.length === 0) return;
            attachmentQueueRef.current = [...attachmentQueueRef.current, ...list];
            if (!attachmentPumpRef.current) void pumpAttachmentQueue();
          };

          /** 串行消费附件队列：每批最多 100 个（后端单次上限），批内逐项读取、限额校验、内容去重。 */
          async function pumpAttachmentQueue() {
            if (attachmentPumpRef.current) return;
            attachmentPumpRef.current = true;
            if (aliveRef.current) setAttachmentBusy(true);
            try {
              while (attachmentQueueRef.current.length > 0) {
                if (!aliveRef.current) break;
                const batch = attachmentQueueRef.current.splice(0, 100);
                await processAttachmentBatch(batch);
              }
            } finally {
              attachmentPumpRef.current = false;
              if (aliveRef.current) setAttachmentBusy(false);
            }
          }

          /** 处理一批候选文件：读取失败/超限/重复/后端不支持都只跳过该项并提示，合法项按顺序进入同一附件队列。 */
          async function processAttachmentBatch(files) {
            const settingsLimits = attachmentLimitsFromSettings(settings, attachmentLimitsRef.current);
            attachmentLimitsRef.current = settingsLimits;
            const checks = checkAttachmentCandidates(files, attachmentsDraftRef.current, settingsLimits);
            const notices = [];
            const payloadFiles = [];
            const existingHashes = new Set(attachmentsDraftRef.current.map(item => item && item._contentHash).filter(Boolean));
            const batchHashes = new Map();
            for (const check of checks) {
              if (!check.ok) {
                notices.push({ name: check.name, kind: 'rejected', reason: check.reason });
                continue;
              }
              let data = '';
              try {
                data = await readFileAsBase64(check.file);
              } catch (error) {
                notices.push({ name: check.name, kind: 'read-failed', reason: `读取失败：${errorMessage(error)}` });
                continue;
              }
              const hash = await hashAttachmentData(data);
              if (existingHashes.has(hash)) {
                const existing = attachmentsDraftRef.current.find(item => item && item._contentHash === hash);
                notices.push({ name: check.name, kind: 'duplicate', reason: `内容与已添加的「${existing?.name || '同名附件'}」完全相同，已跳过` });
                continue;
              }
              if (batchHashes.has(hash)) {
                notices.push({ name: check.name, kind: 'duplicate', reason: `内容与本批已添加的「${batchHashes.get(hash)}」完全相同，已跳过` });
                continue;
              }
              batchHashes.set(hash, check.name);
              payloadFiles.push({ name: check.name, size: Number(check.file.size) || 0, mediaType: check.file.type || '', data, _contentHash: hash });
            }
            pushAttachmentNotices(notices);
            if (payloadFiles.length === 0) return;
            try {
              const context = browserContext(ctx);
              const res = await apiRequest('POST', {
                action: 'processAttachments',
                attachments: payloadFiles.map(file => ({ name: file.name, size: file.size, mediaType: file.mediaType, data: file.data })),
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
              });
              if (!aliveRef.current) return;
              const processed = res?.attachmentResult?.items || [];
              if (res?.attachmentResult?.limitsApplied && typeof res.attachmentResult.limitsApplied === 'object') {
                attachmentLimitsRef.current = { ...attachmentLimitsRef.current, ...res.attachmentResult.limitsApplied };
              }
              const accepted = [];
              const rejectedNotices = [];
              payloadFiles.forEach((payload, idx) => {
                const item = processed[idx];
                if (!item) {
                  rejectedNotices.push({ name: payload.name, kind: 'rejected', reason: '附件处理失败：服务端未返回结果' });
                  return;
                }
                if (item.status === 'unsupported' || item.status === 'failed' || item.status === 'cancelled') {
                  rejectedNotices.push({ name: item.name || payload.name, kind: 'rejected', reason: item.reason || item.summary || '附件处理失败' });
                  return;
                }
                accepted.push({
                  ...item,
                  // 保留宿主附件引用与缩略图用于预览；原始 base64 只留在浏览器内存，供后台作业与重试使用
                  _rawData: payload.data,
                  _rawMediaType: payload.mediaType || '',
                  _contentHash: payload._contentHash,
                });
              });
              if (accepted.length > 0) updateAttachmentsDraft(prev => [...prev, ...accepted]);
              pushAttachmentNotices(rejectedNotices);
            } catch (error) {
              if (aliveRef.current) setAttachmentError(`附件处理失败：${errorMessage(error)}（不影响直接输入纯文本需求）`);
              pushAttachmentNotices(payloadFiles.map(file => ({ name: file.name, kind: 'rejected', reason: `附件处理请求失败：${errorMessage(error)}` })));
            }
          }

          /** 点击选择入口：与拖拽共用同一队列与同一处理链路。 */
          const handleAttachmentFileChange = event => {
            const files = event?.target?.files ? Array.from(event.target.files) : [];
            if (event?.target) event.target.value = '';
            if (!files.length) return;
            enqueueAttachmentFiles(files);
          };

          /** 移除队列中的单个附件；后续发送只使用当前保留项。 */
          const removeAttachment = idx => {
            if (attachmentsLocked) return;
            updateAttachmentsDraft(prev => prev.filter((_, i) => i !== idx));
          };

          /** 清空附件队列与提示；不清空已输入的文字。 */
          const clearAttachments = () => {
            if (attachmentsLocked || attachmentPumpRef.current) return;
            updateAttachmentsDraft([]);
            setAttachmentNotices([]);
            setAttachmentError('');
          };

          /** 只接管携带文件的拖拽；页面内文本拖拽保持原样。 */
          const dragTransferHasFiles = event => {
            const dt = event?.dataTransfer;
            if (!dt) return false;
            try {
              return Array.from(dt.types || []).includes('Files');
            } catch {
              return false;
            }
          };
          /** 通知宿主拖拽结束：宿主在 window 上监听 dragend 重置全视口遮罩，避免我们接管 drop 后遮罩残留。 */
          const resetHostDragOverlay = () => {
            try {
              if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                const evt = typeof DragEvent === 'function' ? new DragEvent('dragend') : new Event('dragend');
                window.dispatchEvent(evt);
              }
            } catch {
              // 宿主不支持 DragEvent 时忽略：不影响插件自身的拖拽状态
            }
          };
          const onComposeDragEnter = event => {
            if (!dragTransferHasFiles(event)) return;
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (typeof event.stopPropagation === 'function') event.stopPropagation();
            dropDepthRef.current += 1;
            if (dropDepthRef.current === 1) {
              resetHostDragOverlay();
              if (!attachmentsLocked && aliveRef.current) setDropActive(true);
            }
          };
          const onComposeDragOver = event => {
            if (!dragTransferHasFiles(event)) return;
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (typeof event.stopPropagation === 'function') event.stopPropagation();
            try {
              if (event.dataTransfer) event.dataTransfer.dropEffect = attachmentsLocked ? 'none' : 'copy';
            } catch {
              // 只读 dataTransfer 时忽略
            }
          };
          const onComposeDragLeave = event => {
            if (!dragTransferHasFiles(event)) return;
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (typeof event.stopPropagation === 'function') event.stopPropagation();
            dropDepthRef.current = Math.max(0, dropDepthRef.current - 1);
            if (dropDepthRef.current === 0 && aliveRef.current) setDropActive(false);
          };
          const onComposeDrop = event => {
            if (!dragTransferHasFiles(event)) return;
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (typeof event.stopPropagation === 'function') event.stopPropagation();
            dropDepthRef.current = 0;
            if (aliveRef.current) setDropActive(false);
            resetHostDragOverlay();
            if (attachmentsLocked) return;
            const files = event.dataTransfer && event.dataTransfer.files ? Array.from(event.dataTransfer.files) : [];
            if (files.length > 0) enqueueAttachmentFiles(files);
          };

          const updateJobDraft = (jobId, updater) => {
            setJobDrafts(prev => ({ ...prev, [jobId]: updater(prev[jobId] || {}) }));
          };

          const runJobAction = async (jobId, payload, extra = {}) => {
            setJobActionBusy(prev => ({ ...prev, [jobId]: true }));
            updateJobDraft(jobId, d => ({ ...d, error: '' }));
            try {
              const data = await apiRequest('POST', { action: 'workJob' + payload.suffix, id: jobId, ...payload.body });
              if (!aliveRef.current) return data;
              if (data.job) {
                setWorkJobs(prev => {
                  const rest = prev.filter(j => j.id !== data.job.id);
                  return [data.job, ...rest].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
                });
                if (payload.suffix === 'Answers' || payload.suffix === 'Skip') {
                  updateJobDraft(jobId, () => ({ selected: {}, custom: {}, note: '' }));
                }
              }
              if (data.stats) setWorkJobStats(data.stats);
              if (data.card) {
                applyCard(data.card);
                void loadCards();
                setNotice(lang === 'en'
                  ? `Card created${data.sessionId ? ` and execution session started (${data.sessionId})` : ''}: ${data.card.title}`
                  : `已创建任务卡片${data.sessionId ? '并已开启新会话执行' : ''}：${data.card.title}`);
              }
              if (extra.onSuccess) extra.onSuccess(data);
              return data;
            } catch (error) {
              updateJobDraft(jobId, d => ({ ...d, error: errorMessage(error) }));
              return null;
            } finally {
              if (aliveRef.current) setJobActionBusy(prev => ({ ...prev, [jobId]: false }));
            }
          };

          /** 把当前表单中的点子（含附件、已确认转写）投递到后台并发做功课队列，表单立即清空可继续输入下一点子。 */
          const submitToBackgroundQueue = async event => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            if (inputsLocked || mediaPending || attachmentPumpRef.current) return;
            requirementGhost.dismiss();
            const requirement = form.requirement.trim();
            if (!requirement) {
              setFormError(text.errRequirementRequired);
              setFormErrorField('requirement');
              return;
            }
            setCreating(true);
            setFormError('');
            setFormErrorField('');
            setNotice('');
            try {
              // 直接提交已处理结果，后台作业不再重复解析；内容与当前附件队列、预览顺序一致
              const attachmentResult = buildAttachmentResult(attachmentsDraftRef.current, attachmentLimitsRef.current);
              const launchConfig = cleanLaunchForm(launchForm);
              const context = browserContext(ctx);
              const data = await apiRequest('POST', {
                action: 'createWorkJob',
                title: form.title.trim(),
                requirement,
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
                attachments: [],
                attachmentResult,
                // 用户确认时已把编辑后的转写追加到 requirement，不能再传一次或提交待确认草稿。
                transcriptions: [],
                language: lang,
                ...(settings.clarifyAutoRounds === false ? { maxRounds: settings.clarifyMaxRounds || 3 } : {}),
                launchOptions: {
                  ...launchConfig,
                  ...(Array.isArray(skillDraft) && skillDraft.length ? { skills: skillDraft } : {}),
                  ...(directiveDraft && directiveDraft !== 'none' ? { directiveMode: directiveDraft, directiveText: effectiveDirectiveText(directiveDraft) } : {}),
                },
              });
              if (!aliveRef.current) return;
              if (data.job) setWorkJobs(prev => [data.job, ...prev.filter(j => j.id !== data.job.id)]);
              if (data.stats) setWorkJobStats(data.stats);
              setForm(previous => ({ ...previous, title: '', requirement: '', start: settings.defaultStartNewSession }));
              setTranscriptDrafts([]);
              updateAttachmentsDraft([]);
              setAttachmentNotices([]);
              setAttachmentError('');
              setSttNotice('');
              setSttError('');
              setNotice(lang === 'en'
                ? 'Submitted to the background research queue. You can keep writing the next idea right now.'
                : '已提交到后台做功课队列（最多同时处理设置的数量，其余自动排队）。你现在可以继续填写下一个点子！');
            } catch (error) {
              if (aliveRef.current) {
                setFormError(`提交后台做功课失败：${errorMessage(error)}`);
              }
            } finally {
              if (aliveRef.current) setCreating(false);
            }
          };

          const loadCards = useCallback(async () => {
            const requestId = cardRequestRef.current + 1;
            cardRequestRef.current = requestId;
            try {
              const data = await apiRequest('GET', undefined, 'includeDeleted=1');
              if (!aliveRef.current || cardRequestRef.current !== requestId) return;
              const nextCards = Array.isArray(data.cards) ? data.cards : [];
              cardsRef.current = nextCards;
              setCards(nextCards);
              setLoadError('');
            } catch (error) {
              if (!aliveRef.current || cardRequestRef.current !== requestId) return;
              setLoadError(errorMessage(error));
            } finally {
              if (aliveRef.current && cardRequestRef.current === requestId) setLoading(false);
            }
          }, []);

          /** 单独加载模型目录；设置读取与保存不再等待它，失败时展示错误并允许保存其他设置。 */
          const loadModelCatalog = useCallback(async ({ refresh = false } = {}) => {
            if (modelCatalogBusyRef.current && !refresh) return null;
            const requestId = modelCatalogRequestRef.current + 1;
            modelCatalogRequestRef.current = requestId;
            modelCatalogBusyRef.current = true;
            try {
              const context = browserContext(ctx);
              const data = await apiRequest('POST', {
                action: 'modelCatalog',
                ...(refresh ? { refresh: true } : {}),
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
              });
              if (!aliveRef.current || modelCatalogRequestRef.current !== requestId) return null;
              const catalog = normalizeModelCatalog(data.modelCatalog);
              setModelCatalog(catalog);
              setModelCatalogReady(true);
              return catalog;
            } catch (error) {
              if (!aliveRef.current || modelCatalogRequestRef.current !== requestId) return null;
              setModelCatalog({
                providers: [],
                errors: [{ provider: 'llm', message: errorMessage(error) }],
                defaultRoute: null,
                sessionRoute: null,
              });
              setModelCatalogReady(true);
              return null;
            } finally {
              if (modelCatalogRequestRef.current === requestId) modelCatalogBusyRef.current = false;
            }
          }, []);

          /**
           * 读取当前生效设置、默认值与是否可保存；失败时保留已有缓存值供界面继续工作。
           * 表单已有用户修改（dirty）时只更新模型目录/可写状态/错误信息，绝不清空正在编辑的字段。
           */
          const loadSettings = useCallback(async ({ refresh = false, silent = false, applyCatalog = true } = {}) => {
            const requestId = settingsRequestRef.current + 1;
            settingsRequestRef.current = requestId;
            if (!silent) setSettingsLoading(true);
            setSettingsLoadError('');
            try {
              const context = browserContext(ctx);
              const data = await apiRequest('POST', {
                action: 'settings',
                ...(refresh ? { refresh: true } : {}),
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
              });
              if (!aliveRef.current || settingsRequestRef.current !== requestId) return null;
              const next = normalizeSettings(data.settings);
              setSharedUiSettings(next);
              const defaults = normalizeSettings(data.defaults);
              setSettings(next);
              setSettingsDefaults(defaults);
              if (applyCatalog) {
                if (data.modelCatalogPending === true) {
                  void loadModelCatalog({ refresh });
                } else if (data.modelCatalog) {
                  setModelCatalog(normalizeModelCatalog(data.modelCatalog));
                  setModelCatalogReady(true);
                } else {
                  void loadModelCatalog({ refresh });
                }
              }
              if (Array.isArray(data.searchProviders)) setWebSearchProviders(normalizeSearchProviders(data.searchProviders));
              setSettingsLoaded(true);
              const writable = data.writable === true;
              setSettingsWritable(writable);
              setSettingsUnavailable(!writable && typeof data.reason === 'string' ? data.reason : '');
              setSettingsLoadError('');
              setSettingsLoading(false);
              if (!settingsDirtyRef.current) {
                setSettingsForm(settingsToForm(next));
                setSettingsResetNote(false);
                setSettingsFormError('');
              }
              if (!startTouchedRef.current) {
                setForm(previous => ({ ...previous, start: next.defaultStartNewSession === true }));
              }
              return next;
            } catch (error) {
              if (aliveRef.current && settingsRequestRef.current === requestId) {
                setSettingsLoadError(errorMessage(error));
                setSettingsLoading(false);
              }
              return null;
            }
          }, [loadModelCatalog]);

          const loadExistingSessions = useCallback(async ({ page = 1, query = '' } = {}) => {
            const requestedPage = Number.isFinite(Number(page)) ? Math.max(1, Math.floor(Number(page))) : 1;
            const requestedQuery = typeof query === 'string' ? query.trim() : '';
            const requestId = existingRequestRef.current + 1;
            existingRequestRef.current = requestId;
            existingViewRef.current = { page: requestedPage, query: requestedQuery };
            setExistingLoading(true);
            try {
              const data = await apiRequest('POST', {
                action: 'existingSessions',
                page: requestedPage,
                query: requestedQuery,
              });
              if (!aliveRef.current || existingRequestRef.current !== requestId) return;
              const nextTotalPages = Number.isFinite(Number(data.totalPages))
                ? Math.max(1, Math.floor(Number(data.totalPages)))
                : 1;
              const nextPage = Number.isFinite(Number(data.page))
                ? Math.min(Math.max(1, Math.floor(Number(data.page))), nextTotalPages)
                : requestedPage;
              const nextQuery = typeof data.query === 'string' ? data.query : requestedQuery;
              setExistingSessions(Array.isArray(data.sessions) ? data.sessions : []);
              setExistingTotal(Number.isFinite(Number(data.total)) ? Math.max(0, Math.floor(Number(data.total))) : 0);
              setExistingPage(nextPage);
              setExistingTotalPages(nextTotalPages);
              setExistingAppliedQuery(nextQuery);
              existingViewRef.current = { page: nextPage, query: nextQuery };
              setExistingError('');
            } catch (error) {
              if (!aliveRef.current || existingRequestRef.current !== requestId) return;
              setExistingSessions([]);
              setExistingTotal(0);
              setExistingTotalPages(1);
              setExistingError(errorMessage(error));
            } finally {
              if (aliveRef.current && existingRequestRef.current === requestId) setExistingLoading(false);
            }
          }, []);

          const loadLaunchOptions = useCallback(async () => {
            const requestId = launchRequestRef.current + 1;
            launchRequestRef.current = requestId;
            setLaunchLoading(true);
            try {
              const context = browserContext(ctx);
              const data = await apiRequest('POST', {
                action: 'launchOptions',
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
              });
              if (!aliveRef.current || launchRequestRef.current !== requestId) return;
              const next = normalizeLaunchOptions(data);
              setLaunchCatalog(next);
              setLaunchError('');
              if (!launchTouchedRef.current) {
                setLaunchForm(cleanLaunchForm({
                  launchTarget: 'session',
                  workspaceId: next.defaults.workspaceId,
                  agentPreset: next.defaults.agentPreset,
                  permissionPreset: next.defaults.permissionPreset,
                  parentSessionId: preferredParentSessionId(next),
                }));
              }
            } catch (error) {
              if (aliveRef.current && launchRequestRef.current === requestId) setLaunchError(errorMessage(error));
            } finally {
              if (aliveRef.current && launchRequestRef.current === requestId) setLaunchLoading(false);
            }
          }, []);

          const reloadExistingSessions = useCallback(
            () => loadExistingSessions(existingViewRef.current),
            [loadExistingSessions],
          );

          useEffect(() => {
            aliveRef.current = true;
            void loadCards();
            void loadExistingSessions({ page: 1, query: '' });
            void loadSettings();
            void loadLaunchOptions();
            const onFocus = () => { void loadCards(); };
            window.addEventListener('focus', onFocus);
            return () => {
              aliveRef.current = false;
              window.removeEventListener('focus', onFocus);
            };
          }, [loadCards, loadExistingSessions, loadSettings, loadLaunchOptions]);

          // 任务列表轮询间隔来自设置；修改后只重建计时器，不重置现有会话的搜索与页码。
          useEffect(() => {
            const pollMs = Number.isInteger(settings.pollIntervalMs) && settings.pollIntervalMs >= 1000
              ? settings.pollIntervalMs
              : DEFAULT_SETTINGS.pollIntervalMs;
            const timer = setInterval(() => {
              if (!document.hidden && aliveRef.current) void loadCards();
            }, pollMs);
            return () => clearInterval(timer);
          }, [loadCards, settings.pollIntervalMs]);

          // 搜索输入防抖：停止输入 300ms 后再请求，结果从第 1 页开始。
          useEffect(() => {
            const trimmed = existingQueryInput.trim();
            if (trimmed === existingAppliedQuery) return undefined;
            const timer = setTimeout(() => {
              if (!aliveRef.current) return;
              setExistingPage(1);
              void loadExistingSessions({ page: 1, query: trimmed });
            }, 300);
            return () => clearTimeout(timer);
          }, [existingQueryInput, existingAppliedQuery, loadExistingSessions]);

          useEffect(() => {
            if (!notice) return undefined;
            const timer = setTimeout(() => {
              if (aliveRef.current) setNotice('');
            }, 15000);
            return () => clearTimeout(timer);
          }, [notice]);

          useEffect(() => {
            if (!feedbackCardId) return undefined;
            let frame = 0;
            try {
              frame = requestAnimationFrame(() => {
                try {
                  feedbackInputRef.current?.focus();
                } catch {
                  // 忽略聚焦失败。
                }
              });
            } catch {
              // requestAnimationFrame 不可用时忽略。
            }
            return () => {
              try {
                cancelAnimationFrame(frame);
              } catch {
                // 忽略取消失败。
              }
            };
          }, [feedbackCardId]);

          useEffect(() => {
            const seq = ++promptPreviewSeqRef.current;
            setPromptPreview(null);
            if (!clarify || clarify.stage !== 'review' || !clarify.refinedRequirement.trim() || attachmentBusy) return undefined;
            const attachmentResult = buildAttachmentResult(attachmentsDraft, attachmentLimitsRef.current);
            const previewResearch = clarify.research && typeof clarify.research === 'object'
              ? clarify.research
              : (research && typeof research === 'object' ? research : null);
            const draft = {
              title: form.title.trim(),
              requirement: clarify.refinedRequirement.trim(),
              ...(attachmentResult ? { attachments: attachmentResult } : {}),
              notDoing: clarify.intent?.notDoing || [],
              ...(previewResearch ? { research: previewResearch } : {}),
              skills: Array.isArray(skillDraft) ? skillDraft : [],
              directiveMode: directiveDraft,
              directiveText: effectiveDirectiveText(directiveDraft),
              sessionModelProvider: launchForm.sessionModelProvider,
              sessionModelName: launchForm.sessionModelName,
              launchTarget: launchForm.launchTarget,
            };
            const timer = setTimeout(async () => {
              try {
                const data = await apiRequest('POST', { action: 'previewPrompt', draft });
                if (!aliveRef.current || promptPreviewSeqRef.current !== seq) return;
                if (data && data.ok !== false && typeof data.prompt_token_count === 'number' && Number.isFinite(data.prompt_token_count)) {
                  setPromptPreview({
                    count: data.prompt_token_count,
                    approx: data.prompt_token_approx === true,
                    preview: typeof data.prompt_preview === 'string' ? data.prompt_preview : '',
                    truncated: data.prompt_preview_truncated === true,
                  });
                } else {
                  setPromptPreview(null);
                }
              } catch {
                if (aliveRef.current && promptPreviewSeqRef.current === seq) setPromptPreview(null);
              }
            }, 400);
            return () => clearTimeout(timer);
          }, [
            clarify?.stage,
            clarify?.refinedRequirement,
            clarify?.intent,
            clarify?.research,
            research,
            attachmentsDraft,
            attachmentBusy,
            form.title,
            skillDraft,
            directiveDraft,
            directiveTextDraft,
            launchForm.sessionModelProvider,
            launchForm.sessionModelName,
            launchForm.launchTarget,
            lang,
          ]);

          const cardRevisionOf = card => (card && Number.isInteger(card.revision) && card.revision >= 1 ? card.revision : 1);

          const updateDetailEntry = useCallback((key, entry) => {
            const previous = detailCacheRef.current;
            const next = { ...previous };
            if (entry) {
              const stamp = previous[key]?.stamp ?? entry.stamp ?? (detailStampRef.current += 1);
              next[key] = { ...entry, stamp };
            } else {
              delete next[key];
            }
            const keys = Object.keys(next);
            if (keys.length > MAX_DETAIL_CACHE) {
              keys.sort((a, b) => (next[a].stamp || 0) - (next[b].stamp || 0));
              for (const staleKey of keys.slice(0, keys.length - MAX_DETAIL_CACHE)) delete next[staleKey];
            }
            detailCacheRef.current = next;
            setDetailCache(next);
          }, []);

          /**
           * 读取/预取单卡详情：同一 `${id}:${revision}` 共用唯一在途 Promise。
           * 预取失败静默并记住失败 key，用户展开（demand=true）时失败才写入错误态；
           * 请求 token + 当前列表 revision 双重校验，过期响应直接丢弃。
           */
          const requestDetail = useCallback((id, revision, { force = false, demand = false } = {}) => {
            if (typeof id !== 'string' || !id) return null;
            const requestedRevision = Number.isInteger(revision) && revision >= 1 ? revision : 1;
            const key = `${id}:${requestedRevision}`;
            const cached = detailCacheRef.current[key];
            const pending = detailRequestsRef.current.get(key);
            if (!force) {
              if (cached && cached.status === 'ready') return Promise.resolve(cached.card);
              if (pending) {
                if (demand && !pending.demand) {
                  pending.demand = true;
                  detailPrefetchFailuresRef.current.delete(key);
                  if (!cached || cached.status !== 'ready') {
                    updateDetailEntry(key, {
                      id, revision: requestedRevision, status: 'loading', demand: true, card: null, error: '',
                    });
                  }
                }
                return pending.promise;
              }
              if (cached && cached.status === 'error') return Promise.resolve(null);
              if (!demand && detailPrefetchFailuresRef.current.has(key)) return Promise.resolve(null);
            }
            const token = (detailSeqRef.current.get(key) || 0) + 1;
            detailSeqRef.current.set(key, token);
            detailPrefetchFailuresRef.current.delete(key);
            const countedPrefetch = !demand && !force;
            if (countedPrefetch) prefetchInFlightRef.current += 1;
            if (demand || force) {
              updateDetailEntry(key, {
                id, revision: requestedRevision, status: 'loading', demand: true, card: null, error: '',
              });
            }
            const record = { token, demand: demand || force, promise: null };
            const requestPromise = (async () => {
              try {
                const data = await apiRequest('POST', { action: 'detail', id });
                if (detailRequestsRef.current.get(key)?.token === token) detailRequestsRef.current.delete(key);
                if (!aliveRef.current || detailSeqRef.current.get(key) !== token) return null;
                const latest = cardsRef.current.find(card => card.id === id);
                if (!latest || cardRevisionOf(latest) !== requestedRevision) {
                  if (detailCacheRef.current[key]) updateDetailEntry(key, null);
                  return null;
                }
                const card = data && data.card && typeof data.card === 'object' ? data.card : null;
                if (!card) {
                  if (record.demand) {
                    updateDetailEntry(key, {
                      id, revision: requestedRevision, status: 'error', demand: true, card: null, error: '',
                    });
                  } else {
                    detailPrefetchFailuresRef.current.add(key);
                    if (detailCacheRef.current[key]?.status === 'loading') updateDetailEntry(key, null);
                  }
                  return null;
                }
                updateDetailEntry(key, {
                  id, revision: requestedRevision, status: 'ready', demand: record.demand, card, error: '',
                });
                return card;
              } catch (error) {
                if (detailRequestsRef.current.get(key)?.token === token) detailRequestsRef.current.delete(key);
                if (!aliveRef.current || detailSeqRef.current.get(key) !== token) return null;
                const message = errorMessage(error);
                if (record.demand) {
                  updateDetailEntry(key, {
                    id, revision: requestedRevision, status: 'error', demand: true, card: null, error: message,
                  });
                } else {
                  detailPrefetchFailuresRef.current.add(key);
                  if (detailCacheRef.current[key]?.status === 'loading') updateDetailEntry(key, null);
                }
                return null;
              } finally {
                if (countedPrefetch) {
                  prefetchInFlightRef.current = Math.max(0, prefetchInFlightRef.current - 1);
                  if (aliveRef.current) setPrefetchTick(tick => tick + 1);
                }
              }
            })();
            record.promise = requestPromise;
            detailRequestsRef.current.set(key, record);
            return requestPromise;
          }, [updateDetailEntry]);

          const invalidateCardDetail = useCallback(id => {
            if (typeof id !== 'string' || !id) return;
            const prefix = `${id}:`;
            const previous = detailCacheRef.current;
            const next = { ...previous };
            let changed = false;
            for (const key of Object.keys(previous)) {
              if (!key.startsWith(prefix)) continue;
              delete next[key];
              changed = true;
              detailSeqRef.current.set(key, (detailSeqRef.current.get(key) || 0) + 1);
            }
            for (const key of [...detailRequestsRef.current.keys()]) {
              if (!key.startsWith(prefix)) continue;
              detailSeqRef.current.set(key, (detailSeqRef.current.get(key) || 0) + 1);
              detailRequestsRef.current.delete(key);
            }
            for (const key of [...detailPrefetchFailuresRef.current]) {
              if (key.startsWith(prefix)) detailPrefetchFailuresRef.current.delete(key);
            }
            if (changed) {
              detailCacheRef.current = next;
              setDetailCache(next);
            }
          }, []);

          const applyCard = useCallback(card => {
            if (!card || typeof card.id !== 'string') return;
            invalidateCardDetail(card.id);
            const summary = summarizeCard(card);
            if (!summary) return;
            setCards(previous => {
              const rest = previous.filter(item => item.id !== summary.id);
              const next = [summary, ...rest].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
              cardsRef.current = next;
              return next;
            });
          }, [invalidateCardDetail]);

          const bindControlRef = (mapRef, id) => node => {
            if (node) mapRef.current[id] = node;
            else delete mapRef.current[id];
          };

          const focusLater = element => {
            if (!element || typeof element.focus !== 'function') return;
            const run = () => {
              try {
                element.focus();
              } catch {
                // 忽略聚焦失败。
              }
            };
            try {
              if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
              else run();
            } catch {
              run();
            }
          };

          // 就地确认块出现后把焦点移入确认按钮；同一次打开只聚焦一次，避免轮询抢走焦点。
          useEffect(() => {
            const active = confirmOverrideId
              ? { key: `override:${confirmOverrideId}`, id: confirmOverrideId, refs: confirmOverrideButtonRefs }
              : confirmDeleteId
                ? { key: `delete:${confirmDeleteId}`, id: confirmDeleteId, refs: confirmDeleteButtonRefs }
                : confirmPurgeId
                  ? { key: `purge:${confirmPurgeId}`, id: confirmPurgeId, refs: confirmPurgeButtonRefs }
                  : null;
            if (!active) {
              confirmFocusKeyRef.current = '';
              return;
            }
            if (confirmFocusKeyRef.current === active.key) return;
            const card = cards.find(item => item.id === active.id);
            if (!card) return;
            const button = active.refs.current[active.id];
            if (!button || typeof button.focus !== 'function') return;
            confirmFocusKeyRef.current = active.key;
            try {
              button.focus();
            } catch {
              // 忽略聚焦失败。
            }
          }, [confirmOverrideId, confirmDeleteId, confirmPurgeId, cards]);

          const refreshNow = useCallback(async () => {
            setRefreshing(true);
            const tasks = [loadCards(), reloadExistingSessions(), loadLaunchOptions()];
            if (settingsOpen) {
              tasks.push(loadSettings({ refresh: true, applyCatalog: false }));
              tasks.push(loadModelCatalog({ refresh: true }));
            }
            await Promise.all(tasks);
            if (aliveRef.current) setRefreshing(false);
          }, [loadCards, reloadExistingSessions, loadLaunchOptions, settingsOpen, loadSettings, loadModelCatalog]);

          /** 手动点击后才请求本机能力检测；失败显示一行小错，不阻塞设置面板。 */
          const runEnvironmentCheck = async () => {
            if (envCheckBusy) return;
            setEnvCheckBusy(true);
            setEnvCheckError('');
            try {
              const data = await apiRequest('POST', { action: 'environmentCheck' });
              if (!aliveRef.current) return;
              if (data && data.ok === true) {
                setEnvCheckResult(data);
                setEnvCheckError('');
              } else {
                setEnvCheckResult(null);
                setEnvCheckError(typeof data?.error === 'string' && data.error ? data.error : '');
              }
            } catch (error) {
              if (aliveRef.current) {
                setEnvCheckResult(null);
                setEnvCheckError(errorMessage(error));
              }
            } finally {
              if (aliveRef.current) setEnvCheckBusy(false);
            }
          };

          const loadEvolutionState = async () => {
            setEvolutionState(previous => ({ ...previous, loading: true, error: '' }));
            try {
              const data = await apiRequest('POST', { action: 'evolutionState' });
              if (!aliveRef.current) return;
              if (data && data.ok === true) {
                setEvolutionState({
                  loading: false,
                  loaded: true,
                  categories: Array.isArray(data.categories) ? data.categories : [],
                  proposals: Array.isArray(data.proposals) ? data.proposals : [],
                  rules: Array.isArray(data.rules) ? data.rules : [],
                  recentRetro: Array.isArray(data.recentRetro) ? data.recentRetro : [],
                  error: '',
                });
              } else {
                setEvolutionState(previous => ({
                  ...previous,
                  loading: false,
                  loaded: true,
                  error: typeof data?.error === 'string' && data.error ? data.error : '',
                }));
              }
            } catch (error) {
              if (aliveRef.current) {
                setEvolutionState(previous => ({
                  ...previous, loading: false, loaded: true, error: errorMessage(error),
                }));
              }
            }
          };

          /** 打开对话框只读取状态，不自动调用生成；生成仅在用户点击按钮后触发。 */
          const openEvolution = () => {
            setEvolutionOpen(true);
            setEvolutionActionError('');
            void loadEvolutionState();
          };

          const closeEvolution = () => {
            setEvolutionOpen(false);
            setEvolutionActionError('');
          };

          const generateEvolutionProposals = async () => {
            if (evolutionGenerating) return;
            setEvolutionGenerating(true);
            setEvolutionActionError('');
            try {
              const context = browserContext(ctx);
              const data = await apiRequest('POST', {
                action: 'evolutionGenerateProposals',
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
              });
              if (!aliveRef.current) return;
              if (data && data.ok === true) {
                setEvolutionState(previous => ({
                  ...previous,
                  loading: false,
                  loaded: true,
                  proposals: Array.isArray(data.proposals) ? data.proposals : previous.proposals,
                  rules: Array.isArray(data.rules) ? data.rules : previous.rules,
                  error: '',
                }));
                if (!Array.isArray(data.proposals)) await loadEvolutionState();
              } else {
                const detail = typeof data?.error === 'string' && data.error ? `：${data.error}` : '';
                setEvolutionActionError(`${text.evolutionGenerateFailed}${detail}`);
              }
            } catch (error) {
              if (aliveRef.current) {
                setEvolutionActionError(`${text.evolutionGenerateFailed}：${errorMessage(error)}`);
              }
            } finally {
              if (aliveRef.current) setEvolutionGenerating(false);
            }
          };

          const runEvolutionAction = async (busyKey, action, payload = {}) => {
            if (evolutionActionBusy) return;
            setEvolutionActionBusy(busyKey);
            setEvolutionActionError('');
            try {
              const data = await apiRequest('POST', { action, ...payload });
              if (!aliveRef.current) return;
              if (data && data.ok === true) {
                const hasList = Array.isArray(data.proposals) || Array.isArray(data.rules);
                if (hasList) {
                  setEvolutionState(previous => ({
                    ...previous,
                    loading: false,
                    loaded: true,
                    ...(Array.isArray(data.proposals) ? { proposals: data.proposals } : {}),
                    ...(Array.isArray(data.rules) ? { rules: data.rules } : {}),
                    error: '',
                  }));
                } else {
                  await loadEvolutionState();
                }
              } else {
                const detail = typeof data?.error === 'string' && data.error ? `：${data.error}` : '';
                setEvolutionActionError(`${text.evolutionActionFailed}${detail}`);
              }
            } catch (error) {
              if (aliveRef.current) setEvolutionActionError(`${text.evolutionActionFailed}：${errorMessage(error)}`);
            } finally {
              if (aliveRef.current) setEvolutionActionBusy('');
            }
          };

          /** 打开设置前用当前缓存值立即渲染表单并重置 dirty；关闭或取消时丢弃未保存修改。 */
          const toggleSettings = () => {
            if (settingsOpen) {
              setSettingsOpen(false);
              setShowAdvancedSettings(false);
              settingsDirtyRef.current = false;
              setSettingsFormError('');
              setSettingsResetNote(false);
              return;
            }
            settingsDirtyRef.current = false;
            setSettingsForm(settingsToForm(settings));
            setSettingsFormError('');
            setSettingsResetNote(false);
            setSettingsLoadError('');
            setSettingsOpen(true);
            // 缓存已就绪时打开设置不再重复请求；只有首次加载、失败或模型目录未就绪时才补请求。
            if (!settingsLoaded) {
              if (!settingsLoading) void loadSettings();
            } else if (!modelCatalogReady) {
              void loadModelCatalog();
            }
            void loadLaunchOptions();
          };

          const setSettingsField = (key, value) => {
            settingsDirtyRef.current = true;
            setSettingsForm(previous => ({ ...previous, [key]: value }));
            setSettingsResetNote(false);
            if (settingsFormError) setSettingsFormError('');
          };

          const selectModelRoute = (providerKey, modelKey, value) => {
            settingsDirtyRef.current = true;
            const decoded = decodeModelRoute(value);
            setSettingsForm(previous => ({
              ...previous,
              [providerKey]: decoded ? decoded.provider : '',
              [modelKey]: decoded ? decoded.model : '',
            }));
            setSettingsResetNote(false);
            if (settingsFormError) setSettingsFormError('');
          };

          const resetSettingsForm = () => {
            if (settingsSaving) return;
            settingsDirtyRef.current = true;
            setSettingsForm(settingsToForm(settingsDefaults));
            setSettingsFormError('');
            setSettingsResetNote(true);
          };

          /** 保存设置到当前 DSH profile；成功后就地应用新值并刷新依赖设置的列表。 */
          const saveSettings = async event => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            if (settingsSaving || !settingsWritable) return;
            setSettingsSaving(true);
            setSettingsFormError('');
            setSettingsResetNote(false);
            try {
              const data = await apiRequest('POST', {
                action: 'saveSettings',
                settings: formToSettings(settingsForm),
              });
              if (!aliveRef.current) return;
              settingsRequestRef.current += 1;
              const next = normalizeSettings(data.settings);
              setSharedUiSettings(next);
              const defaults = normalizeSettings(data.defaults);
              setSettings(next);
              setSettingsDefaults(defaults);
              if (data.modelCatalogPending === true || !data.modelCatalog) {
                void loadModelCatalog({ refresh: true });
              } else {
                setModelCatalog(normalizeModelCatalog(data.modelCatalog));
                setModelCatalogReady(true);
              }
              setSettingsLoaded(true);
              if (Array.isArray(data.searchProviders)) setWebSearchProviders(normalizeSearchProviders(data.searchProviders));
              setSettingsWritable(data.writable === true);
              setSettingsUnavailable('');
              setSettingsForm(settingsToForm(next));
              settingsDirtyRef.current = false;
              setSettingsLoadError('');
              setSettingsOpen(false);
              setNotice(dictFor(locale).settingsSaved);
              if (!startTouchedRef.current) {
                setForm(previous => ({ ...previous, start: next.defaultStartNewSession === true }));
              }
              void loadExistingSessions({
                page: existingViewRef.current.page,
                query: existingViewRef.current.query,
              });
              void loadLaunchOptions();
              void loadCards();
            } catch (error) {
              if (aliveRef.current) setSettingsFormError(errorMessage(error));
            } finally {
              if (aliveRef.current) setSettingsSaving(false);
            }
          };

          const showOpenResult = (noticeText, sessionId) => {
            const opened = openSessionById(ctx, sessionId);
            setNotice(opened ? noticeText : `${noticeText} ${text.noticeOpenUnavailable}${sessionId}`);
          };

          const importExistingSession = async session => {
            if (importingId) return;
            setImportingId(session.sessionId);
            setNotice('');
            setExistingError('');
            try {
              const data = await apiRequest('POST', { action: 'importSession', sessionId: session.sessionId });
              if (!aliveRef.current) return;
              const card = data.card;
              if (card) applyCard(card);
              if (card && card.completed === true) {
                setNotice(text.noticeImportedCompleted);
              } else if (card && (card.autoCheck?.status === 'waiting' || card.observation?.phase === 'running')) {
                setNotice(text.noticeImportedWaiting);
              } else if (card && card.autoCheck?.status === 'error') {
                setNotice(`${text.noticeImportedObserving} ${text.perceiveError}${card.autoCheck.reason || ''}`);
              } else {
                setNotice(text.noticeImportedObserving);
              }
              void loadCards();
              void reloadExistingSessions();
            } catch (error) {
              if (aliveRef.current) setExistingError(errorMessage(error));
            } finally {
              if (aliveRef.current) setImportingId(null);
            }
          };

          const performCreate = async (requirementText, options = {}) => {
            if (creating || mediaPending || attachmentPumpRef.current) return;
            const requirement = String(requirementText ?? '').trim();
            const title = form.title.trim();
            if (!requirement) {
              setFormError(text.errRequirementRequired);
              setFormErrorField('requirement');
              return;
            }
            if (title.length > 120) {
              setFormError(text.errTitleTooLong);
              setFormErrorField('title');
              return;
            }
            const context = browserContext(ctx);
            const launchConfig = cleanLaunchForm(launchForm);
            if (launchConfig.launchTarget === 'subagent') {
              const parentSessionId = launchConfig.parentSessionId || preferredParentSessionId(launchCatalog);
              if (!parentSessionId || !launchCatalog.subagentsAvailable) {
                setFormError(text.errLaunchSubagent);
                setFormErrorField('launch');
                return;
              }
              launchConfig.parentSessionId = parentSessionId;
              launchConfig.workspaceId = 'auto';
              launchConfig.permissionPreset = '';
              launchConfig.sessionModelProvider = '';
              launchConfig.sessionModelName = '';
            }
            setCreating(true);
            setFormError('');
            setFormErrorField('');
            setNotice('');
            try {
              const attachmentResult = buildAttachmentResult(attachmentsDraftRef.current, attachmentLimitsRef.current);
              const clarifyHistory = clarify && Array.isArray(clarify.history) ? clarify.history : [];
              const clarifyStats = {
                rounds: clarifyHistory.length,
                questions: clarifyHistory.reduce((sum, round) => (
                  sum + (round && typeof round === 'object' && Array.isArray(round.questions) ? round.questions.length : 0)
                ), 0),
              };
              const payload = {
                action: 'create',
                language: lang,
                requirement,
                originalRequirement: typeof options.originalRequirement === 'string' && options.originalRequirement.trim()
                  ? options.originalRequirement.trim()
                  : requirement,
                clarified: options.clarified === true,
                notDoing: Array.isArray(options.notDoing) ? options.notDoing : [],
                clarifyStats,
                start: form.start,
                ...launchConfig,
                ...(Array.isArray(skillDraft) && skillDraft.length > 0 ? { skills: skillDraft } : {}),
                ...(Array.isArray(skillItems) && skillItems.length > 0
                  ? { skillRecommendations: skillItems.slice(0, Math.min(20, Math.max(1, Number(settings.skillRecommendationCount) || 8))) }
                  : {}),
                ...(directiveDraft !== 'none'
                  ? {
                      directiveMode: directiveDraft,
                      ...(effectiveDirectiveText(directiveDraft)
                        ? { directiveText: effectiveDirectiveText(directiveDraft) }
                        : {}),
                    }
                  : {}),
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
                ...(attachmentResult ? { attachments: attachmentResult } : {}),
              };
              if (title) payload.title = title;
              const data = await apiRequest('POST', payload);
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              setForm(previous => ({
                ...previous,
                title: '',
                requirement: '',
                start: settings.defaultStartNewSession === true,
              }));
              updateAttachmentsDraft([]);
              setAttachmentNotices([]);
              setAttachmentError('');
              startTouchedRef.current = false;
              launchTouchedRef.current = false;
              setLaunchForm(cleanLaunchForm({
                launchTarget: 'session',
                workspaceId: launchCatalog.defaults.workspaceId,
                agentPreset: launchCatalog.defaults.agentPreset,
                permissionPreset: launchCatalog.defaults.permissionPreset,
                parentSessionId: preferredParentSessionId(launchCatalog),
              }));
              setClarify(null);
              setClarifyAnswer('');
              setClarifyAnswers({});
              setClarifyOtherAnswers({});
              setResearch(null);
              setClarifyError('');
              setSkillDraft([]);
              setSkillQuery('');
              setSkillItems([]);
              setSkillBatchOffset(0);
              setSkillFilter('all');
              setSkillExpandAll(false);
              setSkillAutoSelectedCount(0);
              setSkillDetail({});
              setSkillMeta({ reranked: false, rerankError: '', total: 0, language: 'zh' });
              setDirectiveDraft('none');
              setDirectiveTextDraft('');
              if (typeof data.sessionId === 'string' && data.sessionId) {
                if (data.startError) setNotice(`${text.noticeStartFailed}${data.startError}`);
                else showOpenResult(text.noticeCreatedStarted, data.sessionId);
              } else if (data.startError) {
                setNotice(`${text.noticeStartFailed}${data.startError}`);
              } else {
                setNotice(text.noticeCreatedNoStart);
              }
              void loadCards();
              void reloadExistingSessions();
            } catch (error) {
              if (aliveRef.current) {
                setFormError(errorMessage(error));
                setFormErrorField('');
              }
            } finally {
              if (aliveRef.current) setCreating(false);
            }
          };

          /** 取某题合法推荐项 label；缺失/越界/空标签返回空串。 */
          const recommendedLabelFor = item => {
            const options = Array.isArray(item?.options) ? item.options : [];
            if (!Number.isInteger(item?.recommended) || item.recommended < 0 || item.recommended >= options.length) return '';
            const option = options[item.recommended];
            return option && typeof option.label === 'string' ? option.label.trim() : '';
          };

          /** 把题目列表标准化，兼容旧的纯字符串 questions 与新 questionItems（含 why/impact/recommendReason/options/recommended）。 */
          const normalizeClarifyItems = data => {
            if (Array.isArray(data.questionItems) && data.questionItems.length > 0) {
              return data.questionItems
                .filter(item => item && typeof item.question === 'string')
                .map((item, index) => ({
                  id: typeof item.id === 'string' && item.id ? item.id : `q${index + 1}`,
                  question: item.question,
                  ...(typeof item.why === 'string' && item.why ? { why: item.why } : {}),
                  ...(typeof item.impact === 'string' && item.impact ? { impact: item.impact } : {}),
                  ...(typeof item.recommendReason === 'string' && item.recommendReason ? { recommendReason: item.recommendReason } : {}),
                  ...(Array.isArray(item.options) && item.options.length > 0
                    ? {
                        options: item.options
                          .filter(option => option && typeof option.label === 'string' && option.label)
                          .slice(0, 4)
                          .map(option => ({
                            label: option.label,
                            ...(typeof option.detail === 'string' && option.detail.trim() ? { detail: option.detail.trim() } : {}),
                          })),
                      }
                    : {}),
                  ...(Number.isInteger(item.recommended) ? { recommended: item.recommended } : {}),
                }));
            }
            return (Array.isArray(data.questions) ? data.questions : []).map((question, index) => ({
              id: `q${index + 1}`,
              question: String(question),
            }));
          };

          const applyClarifyData = (data, { requirement, history, previousSkills = null, previousRecs = [] }) => {
            reframeSeqRef.current += 1;
            setReframeLoading(false);
            setReframeResult(null);
            setReframeError('');
            if (data.research && typeof data.research === 'object') setResearch(data.research);
            const items = normalizeClarifyItems(data);
            const incomingRecs = Array.isArray(data.skillRecommendations) ? data.skillRecommendations : [];
            const mergedRecs = incomingRecs.length > 0
              ? incomingRecs
              : previousRecs;
            const mergedNames = Array.isArray(data.recommendedSkills) && data.recommendedSkills.length > 0
              ? data.recommendedSkills
              : (previousSkills || []);
            if (data.status === 'needs_clarification' && items.length > 0) {
              setClarify({
                stage: 'questions',
                round: Number.isInteger(data.round) && data.round > 0 ? data.round : history.length + 1,
                maxRounds: Number.isInteger(data.maxRounds) && data.maxRounds > 0 ? data.maxRounds : undefined,
                autoRounds: data.autoRounds === true,
                items,
                questions: items.map(item => item.question),
                history,
                skillRecommendations: mergedRecs,
                recommendedSkills: mergedNames,
              });
              setClarifyAnswers({});
              setClarifyOtherAnswers({});
              setClarifyAnswer('');
              return;
            }
            setClarify({
              stage: 'review',
              refinedRequirement: typeof data.refinedRequirement === 'string' && data.refinedRequirement.trim()
                ? data.refinedRequirement
                : requirement,
              summary: typeof data.summary === 'string' ? data.summary : '',
              skipped: data.skipped === true,
              note: typeof data.reason === 'string' ? data.reason : '',
              history,
              intent: normalizeClientIntent(data.intent),
              assumptions: normalizeClientAssumptions(data.assumptions),
              skillRecommendations: mergedRecs,
              recommendedSkills: mergedNames,
            });
            setSkillExpandAll(false);
            setSkillItems([]);
            setSkillBatchOffset(0);
            setSkillFilter('all');
            setSkillAutoSelectedCount(0);
            setSkillDetail({});
            setSkillMeta({ reranked: false, rerankError: '', total: 0, language: lang === 'en' ? 'en' : 'zh' });
            setClarifyAnswers({});
            setClarifyOtherAnswers({});
            setClarifyAnswer('');
            // 进入确认页时，用整合后的完整需求重新评价技能（不局限于首轮原始需求）。
            void ensureSkillCatalog();
            void rerankSkillsForRequirement(
              typeof data.refinedRequirement === 'string' && data.refinedRequirement.trim() ? data.refinedRequirement : requirement,
              { autoSelectCore: !Array.isArray(skillDraft) || skillDraft.length === 0 },
            );
          };

          const requestReframe = async () => {
            if (reframeLoading) return;
            const requirement = clarify && clarify.stage === 'review'
              ? String(clarify.refinedRequirement ?? '').trim()
              : form.requirement.trim();
            if (!requirement) return;
            const seq = reframeSeqRef.current + 1;
            reframeSeqRef.current = seq;
            setReframeLoading(true);
            setReframeResult(null);
            setReframeError('');
            try {
              const context = browserContext(ctx);
              const dossier = research && typeof research === 'object'
                && research.dossier && typeof research.dossier === 'object'
                ? research.dossier
                : undefined;
              const data = await apiRequest('POST', {
                action: 'reframe',
                requirement,
                language: lang,
                ...(dossier ? { dossier } : {}),
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
              });
              if (!aliveRef.current || seq !== reframeSeqRef.current) return;
              setReframeResult({
                framings: Array.isArray(data.framings) ? data.framings : [],
                terms: Array.isArray(data.terms) ? data.terms : [],
                analogies: Array.isArray(data.analogies) ? data.analogies : [],
                blindSpots: Array.isArray(data.blindSpots) ? data.blindSpots : [],
                rewritten: typeof data.rewritten === 'string' ? data.rewritten : '',
              });
            } catch (error) {
              if (aliveRef.current && seq === reframeSeqRef.current) {
                setReframeError(errorMessage(error) || text.reframeFailed);
              }
            } finally {
              if (aliveRef.current && seq === reframeSeqRef.current) setReframeLoading(false);
            }
          };

          // 正文变更后，旧范围只能由用户逐条重新选入。预览与创建都只读当前 intent。
          const editReviewRequirement = value => {
            setClarify(previous => {
              if (!previous || previous.stage !== 'review') return previous;
              if (previous.refinedRequirement.trim() === value.trim()) return { ...previous, refinedRequirement: value };
              return {
                ...previous,
                refinedRequirement: value,
                previousExclusions: previous.previousExclusions ?? previous.intent.notDoing,
                intent: { ...previous.intent, notDoing: [] },
              };
            });
            if (clarifyError) setClarifyError('');
          };

          const adoptReframe = rewritten => {
            const next = typeof rewritten === 'string' ? rewritten.trim() : '';
            if (!next) return;
            if (clarify && clarify.stage === 'review') {
              editReviewRequirement(next);
              setForm(previous => ({ ...previous, requirement: next }));
              return;
            }
            setForm(previous => ({ ...previous, requirement: next }));
            if (formError) {
              setFormError('');
              setFormErrorField('');
            }
          };

          const submitCreate = async event => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            if (inputsLocked || mediaPending || attachmentPumpRef.current) return;
            requirementGhost.dismiss();
            const requirement = form.requirement.trim();
            const title = form.title.trim();
            if (!requirement) {
              setFormError(text.errRequirementRequired);
              setFormErrorField('requirement');
              try {
                requirementInputRef.current?.focus();
              } catch {
                // 忽略聚焦失败。
              }
              return;
            }
            if (title.length > 120) {
              setFormError(text.errTitleTooLong);
              setFormErrorField('title');
              return;
            }
            setClarifyBusy(true);
            setResearch(null);
            setClarifyAnswers({});
            setClarifyOtherAnswers({});
            setClarifyError('');
            setFormError('');
            setFormErrorField('');
            setNotice('');
            try {
              const attachmentResult = buildAttachmentResult(attachmentsDraftRef.current, attachmentLimitsRef.current);
              const data = await apiRequest('POST', {
                action: 'clarify',
                requirement,
                title,
                history: [],
                language: lang,
                ...(attachmentResult ? { attachmentContext: attachmentResult.contextText } : {}),
                ...browserContext(ctx),
              });
              if (!aliveRef.current) return;
              applyClarifyData(data, { requirement, history: [] });
            } catch (error) {
              if (aliveRef.current) {
                setFormError(errorMessage(error));
                setFormErrorField('');
              }
            } finally {
              if (aliveRef.current) setClarifyBusy(false);
            }
          };

          /**
           * 删除当前轮里与需求无关的澄清问题：只改本地待提交的问题列表与对应答案，
           * 不写入历史；被删问题不会出现在本轮提交的 history 中。
           */
          const removeClarifyQuestion = itemId => {
            if (clarifyBusy || creating) return;
            setClarify(previous => {
              if (!previous || previous.stage !== 'questions') return previous;
              const currentItems = Array.isArray(previous.items) && previous.items.length > 0
                ? previous.items
                : normalizeClarifyItems({ questions: previous.questions });
              const nextItems = currentItems.filter(item => item.id !== itemId);
              if (nextItems.length === currentItems.length) return previous;
              return { ...previous, items: nextItems, questions: nextItems.map(item => item.question) };
            });
            setClarifyAnswers(previous => {
              if (!Object.prototype.hasOwnProperty.call(previous, itemId)) return previous;
              const next = { ...previous };
              delete next[itemId];
              return next;
            });
            setClarifyOtherAnswers(previous => {
              if (!Object.prototype.hasOwnProperty.call(previous, itemId)) return previous;
              const next = { ...previous };
              delete next[itemId];
              return next;
            });
            if (clarifyError) setClarifyError('');
          };

          const submitClarifyAnswer = async ({ recommendedOnly = false, forceFinalize = false } = {}) => {
            if (clarifyBusy || creating || !clarify || clarify.stage !== 'questions') return;
            const items = Array.isArray(clarify.items) && clarify.items.length > 0
              ? clarify.items
              : normalizeClarifyItems({ questions: clarify.questions });
            const answers = {};
            let anyPerQuestion = false;
            for (const item of items) {
              const chosenRaw = clarifyAnswers[item.id];
              const chosenText = Array.isArray(chosenRaw) ? chosenRaw.filter(Boolean).join('、') : String(chosenRaw || '').trim();
              const custom = String(clarifyOtherAnswers[item.id] ?? '').trim();
              let value = chosenText && custom ? `${chosenText}；补充：${custom}` : (custom || chosenText);
              if (recommendedOnly && !value) value = recommendedLabelFor(item);
              answers[item.id] = value;
              if (value) anyPerQuestion = true;
            }
            const fallback = clarifyAnswer.trim();
            let round = null;
            if (anyPerQuestion) {
              const unanswered = items.filter(item => !String(answers[item.id] || '').trim());
              let note = '';
              if (fallback) {
                if (!recommendedOnly && unanswered.length === 1) answers[unanswered[0].id] = fallback.slice(0, 4000);
                else note = fallback.slice(0, 4000);
              }
              if (!Object.values(answers).some(value => String(value).trim())) anyPerQuestion = false;
              else {
                round = {
                  questions: items.map(item => ({ id: item.id, question: item.question })),
                  answers,
                  ...(note ? { note } : {}),
                };
              }
            }
            if (!anyPerQuestion && fallback) {
              if (forceFinalize) {
                round = {
                  questions: items.map(item => ({ id: item.id, question: item.question })),
                  answers: {},
                  note: fallback.slice(0, 4000),
                };
              } else {
                round = { questions: items.map(item => item.question), answer: fallback };
              }
            } else if (!anyPerQuestion && !forceFinalize) {
              setClarifyError(text.clarifyErrAnswer);
              return;
            }
            const history = round ? [...clarify.history, round] : [...clarify.history];
            setClarifyBusy(true);
            setClarifyError('');
            try {
              const attachmentResult = buildAttachmentResult(attachmentsDraftRef.current, attachmentLimitsRef.current);
              const data = await apiRequest('POST', {
                action: 'clarify',
                requirement: form.requirement.trim(),
                title: form.title.trim(),
                history,
                language: lang,
                ...(attachmentResult ? { attachmentContext: attachmentResult.contextText } : {}),
                ...(forceFinalize ? { forceFinalize: true } : {}),
                ...browserContext(ctx),
              });
              if (!aliveRef.current) return;
              applyClarifyData(data, {
                requirement: form.requirement.trim(),
                history,
                previousSkills: clarify.recommendedSkills,
                previousRecs: clarify.skillRecommendations,
              });
            } catch (error) {
              if (aliveRef.current) setClarifyError(errorMessage(error));
            } finally {
              if (aliveRef.current) setClarifyBusy(false);
            }
          };

          const cancelClarify = () => {
            if (clarifyBusy || creating) return;
            requirementGhost.dismiss();
            setClarify(null);
            reframeSeqRef.current += 1;
            setReframeLoading(false);
            setReframeResult(null);
            setReframeError('');
            setClarifyAnswer('');
            setClarifyAnswers({});
            setClarifyOtherAnswers({});
            setClarifyError('');
            setResearch(null);
            setSkillItems([]);
            setSkillBatchOffset(0);
            setSkillFilter('all');
            setSkillExpandAll(false);
            setSkillAutoSelectedCount(0);
            setSkillDetail({});
            setSkillMeta({ reranked: false, rerankError: '', total: 0, language: 'zh' });
          };

          const confirmClarify = async () => {
            if (!clarify || clarify.stage !== 'review' || creating || clarifyBusy) return;
            const refined = String(clarify.refinedRequirement ?? '').trim();
            if (!refined) {
              setClarifyError(text.clarifyErrRefined);
              return;
            }
            setClarifyError('');
            const original = form.requirement.trim();
            const clarified = clarify.history.length > 0 || refined !== original;
            const notDoing = normalizeClientIntent(clarify.intent).notDoing;
            await performCreate(refined, { originalRequirement: original, clarified, notDoing });
          };

          const splitChildrenOfCard = card => {
            if (!card || typeof card.id !== 'string' || !card.id || !Array.isArray(cards)) return [];
            return cards
              .filter(item => item
                && item.id !== card.id
                && item.parentId === card.id
                && typeof item.deletedAt !== 'number')
              .slice()
              .sort((left, right) => (Number(left.stepIndex) || 0) - (Number(right.stepIndex) || 0));
          };

          const splitBlockerForCard = card => {
            if (!card || typeof card.parentId !== 'string' || !card.parentId || !Array.isArray(cards)) return null;
            const currentStep = Number.isInteger(card.stepIndex) && card.stepIndex >= 0 ? card.stepIndex : 0;
            return cards
              .filter(item => item
                && item.id !== card.id
                && item.parentId === card.parentId
                && typeof item.deletedAt !== 'number'
                && item.archived !== true
                && item.completed !== true
                && (Number.isInteger(item.stepIndex) && item.stepIndex >= 0 ? item.stepIndex : 0) < currentStep)
              .slice()
              .sort((left, right) => (Number(left.stepIndex) || 0) - (Number(right.stepIndex) || 0))[0] || null;
          };

          const focusChildCard = childId => {
            if (typeof childId !== 'string' || !childId) return;
            setStatusFilter('all');
            setCardQuery('');
            setCardExpanded(previous => ({ ...previous, [childId]: true }));
          };

          const closeSplitDialog = () => {
            splitSeqRef.current += 1;
            setSplitTarget(null);
            setSplitSteps([]);
            setSplitLoading(false);
            setSplitSubmitting(false);
            setSplitError('');
          };

          const startSplitPlan = async (cardId, cardTitle = '') => {
            if (typeof cardId !== 'string' || !cardId) return;
            const seq = splitSeqRef.current + 1;
            splitSeqRef.current = seq;
            setSplitTarget({ id: cardId, title: cardTitle });
            setSplitSteps([]);
            setSplitError('');
            setSplitLoading(true);
            try {
              const context = browserContext(ctx);
              const data = await apiRequest('POST', {
                action: 'splitPlan',
                id: cardId,
                language: lang,
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
              });
              if (!aliveRef.current || seq !== splitSeqRef.current) return;
              const steps = Array.isArray(data.steps)
                ? data.steps.slice(0, 5).map(step => ({
                    title: typeof step?.title === 'string' ? step.title.trim() : '',
                    deliverable: typeof step?.deliverable === 'string' ? step.deliverable.trim() : '',
                    acceptance: typeof step?.acceptance === 'string' ? step.acceptance.trim() : '',
                  })).filter(step => step.title || step.deliverable || step.acceptance)
                : [];
              if (steps.length === 0) throw new Error(text.splitPlanEmpty);
              setSplitSteps(steps);
            } catch (error) {
              if (aliveRef.current && seq === splitSeqRef.current) {
                setSplitError(errorMessage(error) || text.splitPlanFailed);
              }
            } finally {
              if (aliveRef.current && seq === splitSeqRef.current) setSplitLoading(false);
            }
          };

          const updateSplitStep = (index, patch) => {
            setSplitSteps(previous => previous.map((step, stepIndex) => (
              stepIndex === index ? { ...step, ...patch } : step
            )));
          };

          const moveSplitStep = (index, direction) => {
            setSplitSteps(previous => {
              const target = index + direction;
              if (index < 0 || target < 0 || index >= previous.length || target >= previous.length) return previous;
              const next = previous.slice();
              const [moved] = next.splice(index, 1);
              next.splice(target, 0, moved);
              return next;
            });
          };

          const removeSplitStep = index => {
            setSplitSteps(previous => previous.filter((_, stepIndex) => stepIndex !== index));
          };

          const submitSplitAccept = async () => {
            if (splitSubmitting || splitLoading || !splitTarget) return;
            if (splitSteps.length < 1) {
              setSplitError(text.splitStepsEmpty);
              return;
            }
            if (splitSteps.some(step => !step.title.trim() || !step.deliverable.trim() || !step.acceptance.trim())) {
              setSplitError(text.splitStepsIncomplete);
              return;
            }
            const target = splitTarget;
            const payloadSteps = splitSteps.map(step => ({
              title: step.title.trim(),
              deliverable: step.deliverable.trim(),
              acceptance: step.acceptance.trim(),
            }));
            setSplitSubmitting(true);
            setSplitError('');
            try {
              const context = browserContext(ctx);
              const data = await apiRequest('POST', {
                action: 'splitAccept',
                id: target.id,
                steps: payloadSteps,
                language: lang,
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
              });
              if (!aliveRef.current) return;
              const created = Array.isArray(data.cards) ? data.cards : [];
              const count = created.length > 0 ? created.length : payloadSteps.length;
              await loadCards();
              if (!aliveRef.current) return;
              if (created.length > 0) {
                setCards(previous => {
                  const incoming = created.filter(item => item && typeof item.id === 'string');
                  const incomingIds = new Set(incoming.map(item => item.id));
                  const next = [...incoming, ...previous.filter(item => !incomingIds.has(item.id))]
                    .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0));
                  cardsRef.current = next;
                  return next;
                });
              }
              setNotice(fillTemplate(text.splitAccepted, { count }));
              closeSplitDialog();
            } catch (error) {
              if (aliveRef.current) setSplitError(errorMessage(error) || text.splitPlanFailed);
            } finally {
              if (aliveRef.current) setSplitSubmitting(false);
            }
          };

          const startTask = async card => {
            if (busyCardId) return;
            const children = splitChildrenOfCard(card);
            if (children.length > 0) {
              setActionError(fillTemplate(text.splitParentBlocked, { count: children.length }));
              return;
            }
            const blocker = splitBlockerForCard(card);
            if (blocker) {
              setActionError(fillTemplate(text.splitWaitPrevious, { step: blocker.stepIndex }));
              return;
            }
            const context = browserContext(ctx);
            const cardParentId = card.parentSessionId || preferredParentSessionId(launchCatalog);
            if (card.launchTarget === 'subagent' && (!cardParentId || !launchCatalog.subagentsAvailable)) {
              setNotice(text.errLaunchSubagent);
              return;
            }
            setBusyCardId(card.id);
            setNotice('');
            setActionError('');
            try {
              const data = await apiRequest('POST', {
                action: 'start',
                id: card.id,
                ...(card.launchTarget === 'subagent'
                  ? { sessionId: cardParentId }
                  : (context.sessionId ? { sessionId: context.sessionId } : {})),
              });
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              if (typeof data.sessionId === 'string' && data.sessionId) {
                showOpenResult(text.noticeStarted, data.sessionId);
              } else {
                setNotice(`${text.noticeStartFailed}${data.startError || ''}`);
              }
              void loadCards();
              void reloadExistingSessions();
            } catch (error) {
              if (aliveRef.current) setActionError(errorMessage(error));
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          const toggleFeedback = card => {
            if (feedbackCardId === card.id) {
              setFeedbackCardId(null);
              setFeedbackText('');
              setFeedbackError('');
              return;
            }
            const children = splitChildrenOfCard(card);
            if (children.length > 0) {
              setActionError(fillTemplate(text.splitParentBlocked, { count: children.length }));
              return;
            }
            const blocker = splitBlockerForCard(card);
            if (blocker) {
              setActionError(fillTemplate(text.splitWaitPrevious, { step: blocker.stepIndex }));
              return;
            }
            setEditCardId(null);
            setEditError('');
            setEditErrorField('');
            setConfirmDeleteId(null);
            setConfirmPurgeId(null);
            setConfirmOverrideId(null);
            setFeedbackCardId(card.id);
            setFeedbackText('');
            setFeedbackError('');
            setNotice('');
          };

          const submitFeedback = async card => {
            if (busyCardId) return;
            const children = splitChildrenOfCard(card);
            if (children.length > 0) {
              setFeedbackError(fillTemplate(text.splitParentBlocked, { count: children.length }));
              return;
            }
            const blocker = splitBlockerForCard(card);
            if (blocker) {
              setFeedbackError(fillTemplate(text.splitWaitPrevious, { step: blocker.stepIndex }));
              return;
            }
            feedbackGhost.dismiss();
            const feedback = feedbackText.trim();
            if (!feedback) {
              setFeedbackError(text.errFeedbackRequired);
              return;
            }
            const context = browserContext(ctx);
            const cardParentId = card.parentSessionId || preferredParentSessionId(launchCatalog);
            if (card.launchTarget === 'subagent' && (!cardParentId || !launchCatalog.subagentsAvailable)) {
              setFeedbackError(text.errLaunchSubagent);
              return;
            }
            setBusyCardId(card.id);
            setFeedbackError('');
            setNotice('');
            try {
              const data = await apiRequest('POST', {
                action: 'revise',
                id: card.id,
                feedback,
                ...(card.launchTarget === 'subagent'
                  ? { sessionId: cardParentId }
                  : (context.sessionId ? { sessionId: context.sessionId } : {})),
              });
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              setFeedbackCardId(null);
              setFeedbackText('');
              if (typeof data.sessionId === 'string' && data.sessionId) {
                showOpenResult(text.noticeReviseStarted, data.sessionId);
              } else {
                setNotice(`${text.noticeReviseFailed}${data.startError || ''}`);
              }
              void loadCards();
              void reloadExistingSessions();
            } catch (error) {
              if (aliveRef.current) setFeedbackError(errorMessage(error));
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          /** 打开卡片的行内编辑表单，并关闭同一卡片上其他展开区域。 */
          const openEdit = card => {
            if (busyCardId) return;
            setFeedbackCardId(null);
            setFeedbackText('');
            setFeedbackError('');
            setConfirmDeleteId(null);
            setConfirmPurgeId(null);
            setConfirmOverrideId(null);
            setEditCardId(card.id);
            setEditForm({
              title: typeof card.title === 'string' ? card.title : '',
              requirement: typeof card.requirement === 'string' ? card.requirement : '',
              priority: PRIORITY_VALUES.includes(card.priority) ? card.priority : 'normal',
              dueDate: typeof card.dueDate === 'string' ? card.dueDate : '',
              launchTarget: card.launchTarget === 'subagent' ? 'subagent' : 'session',
              workspaceId: typeof card.workspaceId === 'string' && card.workspaceId ? card.workspaceId : 'auto',
              agentPreset: typeof card.agentPreset === 'string' ? card.agentPreset : '',
              permissionPreset: typeof card.permissionPreset === 'string' ? card.permissionPreset : '',
              sessionModelProvider: typeof card.sessionModelProvider === 'string' ? card.sessionModelProvider : '',
              sessionModelName: typeof card.sessionModelName === 'string' ? card.sessionModelName : '',
              parentSessionId: typeof card.parentSessionId === 'string' && card.parentSessionId
                ? card.parentSessionId
                : preferredParentSessionId(launchCatalog),
            });
            setEditError('');
            setEditErrorField('');
            setNotice('');
          };

          const cancelEdit = () => {
            if (busyCardId) return;
            setEditCardId(null);
            setEditError('');
            setEditErrorField('');
          };

          const setEditField = (key, value) => {
            setEditForm(previous => ({ ...previous, [key]: value }));
            if (editError) setEditError('');
            if (editErrorField) setEditErrorField('');
          };

          /** 保存标题、需求、优先级与截止日期；已完成卡片的需求字段保持只读。 */
          const saveEdit = async card => {
            if (busyCardId) return;
            const title = editForm.title.trim();
            const requirement = editForm.requirement.trim();
            if (!requirement) {
              setEditError(text.errEditRequirementRequired);
              setEditErrorField('requirement');
              return;
            }
            if (title.length > 120) {
              setEditError(text.errEditTitleTooLong);
              setEditErrorField('title');
              return;
            }
            if (card.completed === true && requirement !== card.requirement) {
              setEditError(text.errEditCompletedRequirement);
              setEditErrorField('requirement');
              return;
            }
            const priority = PRIORITY_VALUES.includes(editForm.priority) ? editForm.priority : 'normal';
            const dueDate = editForm.dueDate.trim();
            const editLaunch = cleanLaunchForm(editForm);
            if (editLaunch.launchTarget === 'subagent') {
              editLaunch.parentSessionId = editLaunch.parentSessionId || preferredParentSessionId(launchCatalog);
              editLaunch.workspaceId = 'auto';
              editLaunch.permissionPreset = '';
              editLaunch.sessionModelProvider = '';
              editLaunch.sessionModelName = '';
            }
            setBusyCardId(card.id);
            setEditError('');
            setEditErrorField('');
            setNotice('');
            try {
              const data = await apiRequest('POST', {
                action: 'update',
                id: card.id,
                title,
                requirement,
                priority,
                dueDate,
                ...editLaunch,
              });
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              setEditCardId(null);
              setNotice(text.noticeUpdated);
              void loadCards();
            } catch (error) {
              if (aliveRef.current) {
                setEditError(errorMessage(error));
                setEditErrorField('');
              }
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          /** 归档或恢复卡片；归档后仍可用「已归档」筛选找回。 */
          const toggleArchive = async card => {
            if (busyCardId) return;
            const archived = card.archived !== true;
            setBusyCardId(card.id);
            setNotice('');
            setActionError('');
            try {
              const data = await apiRequest('POST', { action: 'archive', id: card.id, archived });
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              if (editCardId === card.id) {
                setEditCardId(null);
                setEditError('');
                setEditErrorField('');
              }
              if (feedbackCardId === card.id) {
                setFeedbackCardId(null);
                setFeedbackText('');
                setFeedbackError('');
              }
              setConfirmDeleteId(null);
              setConfirmPurgeId(null);
              setConfirmOverrideId(null);
              setNotice(archived ? text.noticeArchived : text.noticeUnarchived);
              void loadCards();
            } catch (error) {
              if (aliveRef.current) setActionError(errorMessage(error));
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          const requestDelete = card => {
            if (busyCardId) return;
            setEditCardId(null);
            setEditError('');
            setEditErrorField('');
            setFeedbackCardId(null);
            setFeedbackText('');
            setFeedbackError('');
            setConfirmOverrideId(null);
            setConfirmPurgeId(null);
            setConfirmDeleteId(card.id);
            setNotice('');
          };

          const cancelDelete = () => {
            if (busyCardId) return;
            const id = confirmDeleteId;
            setConfirmDeleteId(null);
            if (id) focusLater(moreButtonRefs.current[id]);
          };

          /** 二次确认后把卡片移入回收站（软删除），历史完整保留。 */
          const deleteCard = async card => {
            if (busyCardId) return;
            setBusyCardId(card.id);
            setNotice('');
            setActionError('');
            try {
              const data = await apiRequest('POST', { action: 'delete', id: card.id });
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              setConfirmDeleteId(null);
              setConfirmPurgeId(null);
              setConfirmOverrideId(null);
              setEditCardId(null);
              setEditError('');
              setEditErrorField('');
              setFeedbackCardId(null);
              setFeedbackText('');
              setFeedbackError('');
              setCardExpanded(previous => {
                if (!Object.prototype.hasOwnProperty.call(previous, card.id)) return previous;
                const next = { ...previous };
                delete next[card.id];
                return next;
              });
              setNotice(text.noticeDeleted);
              void loadCards();
            } catch (error) {
              if (aliveRef.current) setActionError(errorMessage(error));
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          const requestPurge = card => {
            if (busyCardId) return;
            setEditCardId(null);
            setEditError('');
            setEditErrorField('');
            setFeedbackCardId(null);
            setFeedbackText('');
            setFeedbackError('');
            setConfirmDeleteId(null);
            setConfirmOverrideId(null);
            setConfirmPurgeId(card.id);
            setNotice('');
          };

          const cancelPurge = () => {
            if (busyCardId) return;
            const id = confirmPurgeId;
            setConfirmPurgeId(null);
            if (id) focusLater(moreButtonRefs.current[id]);
          };

          /** 从回收站恢复卡片，保留原完成/归档状态与历史。 */
          const restoreDeletedCard = async card => {
            if (busyCardId) return;
            setBusyCardId(card.id);
            setNotice('');
            setActionError('');
            try {
              const data = await apiRequest('POST', { action: 'restoreDeleted', id: card.id });
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              setConfirmPurgeId(null);
              setNotice(text.noticeRestoredDeleted);
              void loadCards();
            } catch (error) {
              if (aliveRef.current) setActionError(errorMessage(error));
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          /** 永久删除回收站中的卡片（不可恢复）。 */
          const purgeCard = async card => {
            if (busyCardId) return;
            setBusyCardId(card.id);
            setNotice('');
            setActionError('');
            try {
              const result = await apiRequest('POST', { action: 'purge', id: card.id });
              if (!aliveRef.current) return;
              setCards(previous => {
                const next = previous.filter(item => item.id !== card.id);
                cardsRef.current = next;
                return next;
              });
              setCardExpanded(previous => {
                if (!Object.prototype.hasOwnProperty.call(previous, card.id)) return previous;
                const next = { ...previous };
                delete next[card.id];
                return next;
              });
              invalidateCardDetail(card.id);
              setConfirmPurgeId(null);
              setConfirmDeleteId(null);
              setConfirmOverrideId(null);
              if (editCardId === card.id) {
                setEditCardId(null);
                setEditError('');
                setEditErrorField('');
              }
              if (feedbackCardId === card.id) {
                setFeedbackCardId(null);
                setFeedbackText('');
                setFeedbackError('');
              }
              const purgedSessionCount = Array.isArray(result?.sessionDeletion?.deleted)
                ? result.sessionDeletion.deleted.length
                : 0;
              setNotice(purgedSessionCount > 0
                ? fillTemplate(text.noticePurgedSessions, { count: purgedSessionCount })
                : text.noticePurged);
              void loadCards();
            } catch (error) {
              if (aliveRef.current) setActionError(errorMessage(error));
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          /**
           * 切换一张卡片的多选状态（仅回收站视图使用）。
           */
          const toggleTrashSelection = id => {
            if (typeof id !== 'string' || id.length === 0) return;
            setTrashSelection(previous => (previous.includes(id)
              ? previous.filter(item => item !== id)
              : [...previous, id]));
          };

          /** 切换一张已归档卡片的多选状态（仅已归档视图使用）。 */
          const toggleArchivedSelection = id => {
            if (typeof id !== 'string' || id.length === 0) return;
            setArchivedBulkConfirming(false);
            setArchivedSelection(previous => (previous.includes(id)
              ? previous.filter(item => item !== id)
              : [...previous, id]));
          };

          /**
           * 已归档视图批量操作：恢复或移入回收站。
           * 逐张调用现有 archive/delete 接口；单张失败不中断，最后汇总成功/失败数并清空选择。
           */
          const bulkArchivedCards = async (ids, action = 'restore') => {
            if (archivedBulkActionRef.current) return;
            const targets = Array.isArray(ids)
              ? ids.filter(id => typeof id === 'string' && id.length > 0)
              : [];
            if (targets.length === 0) return;
            const restore = action === 'restore';
            archivedBulkActionRef.current = true;
            setNotice('');
            setActionError('');
            setArchivedBulkProgress({ action: restore ? 'restore' : 'delete', done: 0, total: targets.length });
            const succeeded = [];
            let firstError = '';
            try {
              for (let index = 0; index < targets.length; index += 1) {
                const id = targets[index];
                try {
                  if (restore) {
                    await apiRequest('POST', { action: 'archive', id, archived: false });
                  } else {
                    await apiRequest('POST', { action: 'delete', id });
                  }
                  if (!aliveRef.current) return;
                  succeeded.push(id);
                } catch (error) {
                  if (!firstError) firstError = errorMessage(error).replace(/^Error:\s*/i, '');
                }
                if (!aliveRef.current) return;
                setArchivedBulkProgress({
                  action: restore ? 'restore' : 'delete',
                  done: index + 1,
                  total: targets.length,
                });
              }
            } finally {
              archivedBulkActionRef.current = false;
            }
            if (!aliveRef.current) return;
            setArchivedBulkProgress(null);
            setArchivedBulkConfirming(false);
            setArchivedSelection([]);
            if (succeeded.length > 0) {
              const succeededSet = new Set(succeeded);
              const deletedAt = Date.now();
              setCards(previous => {
                const next = restore
                  ? previous.map(item => (succeededSet.has(item.id)
                    ? { ...item, archived: false, archivedAt: null }
                    : item))
                  : previous.map(item => (succeededSet.has(item.id)
                    ? { ...item, deletedAt }
                    : item));
                cardsRef.current = next;
                return next;
              });
              setCardExpanded(previous => {
                let changed = false;
                const next = { ...previous };
                for (const id of succeeded) {
                  if (Object.prototype.hasOwnProperty.call(next, id)) {
                    delete next[id];
                    changed = true;
                  }
                }
                return changed ? next : previous;
              });
              for (const id of succeeded) invalidateCardDetail(id);
              if (succeededSet.has(confirmDeleteId)) setConfirmDeleteId(null);
              if (succeededSet.has(editCardId)) {
                setEditCardId(null);
                setEditError('');
                setEditErrorField('');
              }
              if (succeededSet.has(feedbackCardId)) {
                setFeedbackCardId(null);
                setFeedbackText('');
                setFeedbackError('');
              }
            }
            const failedCount = targets.length - succeeded.length;
            if (failedCount > 0) {
              setNotice('');
              setActionError(fillTemplate(
                restore ? text.noticeBulkRestorePartial : text.noticeBulkArchivedDeletePartial,
                { done: succeeded.length, failed: failedCount, reason: firstError },
              ));
            } else {
              setNotice(fillTemplate(
                restore ? text.noticeBulkRestored : text.noticeBulkArchivedDeleted,
                { count: succeeded.length },
              ));
            }
          };

          /**
           * 批量永久删除回收站卡片。
           * 逐张复用单卡 purge 接口，因此「会话被其他卡片引用时跳过」的保护逻辑天然一致；
           * 单张失败不中断整批，最后汇总成功/失败数与关联会话数。
           */
          const bulkPurgeCards = async ids => {
            if (bulkPurgingRef.current) return;
            const targets = Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id.length > 0) : [];
            if (targets.length === 0) return;
            bulkPurgingRef.current = true;
            setNotice('');
            setActionError('');
            setTrashBulkProgress({ done: 0, total: targets.length });
            const removedIds = [];
            let sessionCount = 0;
            let firstError = '';
            try {
              for (let index = 0; index < targets.length; index += 1) {
                const id = targets[index];
                try {
                  const result = await apiRequest('POST', { action: 'purge', id });
                  if (!aliveRef.current) return;
                  removedIds.push(id);
                  if (Array.isArray(result?.sessionDeletion?.deleted)) {
                    sessionCount += result.sessionDeletion.deleted.length;
                  }
                } catch (error) {
                  if (!firstError) firstError = errorMessage(error);
                }
                if (!aliveRef.current) return;
                setTrashBulkProgress({ done: index + 1, total: targets.length });
              }
            } finally {
              bulkPurgingRef.current = false;
            }
            if (!aliveRef.current) return;
            setTrashBulkProgress(null);
            setTrashBulkConfirming(false);
            if (removedIds.length > 0) {
              const removedSet = new Set(removedIds);
              setCards(previous => {
                const next = previous.filter(item => !removedSet.has(item.id));
                cardsRef.current = next;
                return next;
              });
              setTrashSelection(previous => previous.filter(id => !removedSet.has(id)));
              setCardExpanded(previous => {
                let changed = false;
                const next = { ...previous };
                for (const id of removedIds) {
                  if (Object.prototype.hasOwnProperty.call(next, id)) {
                    delete next[id];
                    changed = true;
                  }
                }
                return changed ? next : previous;
              });
              for (const id of removedIds) invalidateCardDetail(id);
              if (removedIds.includes(confirmPurgeId)) setConfirmPurgeId(null);
              if (removedIds.includes(editCardId)) {
                setEditCardId(null);
                setEditError('');
                setEditErrorField('');
              }
              if (removedIds.includes(feedbackCardId)) {
                setFeedbackCardId(null);
                setFeedbackText('');
                setFeedbackError('');
              }
            }
            const failedCount = targets.length - removedIds.length;
            if (failedCount > 0) {
              setNotice('');
              setActionError(fillTemplate(text.noticeBulkPurgePartial, {
                done: removedIds.length,
                failed: failedCount,
                reason: firstError,
              }));
            } else if (sessionCount > 0) {
              setNotice(fillTemplate(text.noticeBulkPurgedSessions, {
                count: removedIds.length,
                sessions: sessionCount,
              }));
            } else {
              setNotice(fillTemplate(text.noticeBulkPurged, { count: removedIds.length }));
            }
            void loadCards();
          };

          /** 模型未验收时，复选框不直接提交，先在卡片内展开就地确认。 */
          const requestOverride = card => {
            if (busyCardId) return;
            setEditCardId(null);
            setEditError('');
            setEditErrorField('');
            setFeedbackCardId(null);
            setFeedbackText('');
            setFeedbackError('');
            setConfirmDeleteId(null);
            setConfirmPurgeId(null);
            setConfirmOverrideId(card.id);
            setActionError('');
            setNotice('');
          };

          const cancelOverride = () => {
            if (busyCardId) return;
            const id = confirmOverrideId;
            setConfirmOverrideId(null);
            if (id) focusLater(checkboxRefs.current[id]);
          };

          /** 有验收点未勾选时：展开卡片并提示，不进入人工覆写确认、不调用 approve。 */
          const blockAcceptanceApproval = (card, count) => {
            setConfirmOverrideId(null);
            setCardExpanded(previous => ({ ...previous, [card.id]: true }));
            setNotice(fillTemplate(text.acceptanceGatePrompt, { count }));
            setActionError('');
          };

          /** 人工终审勾选：模型已验收时直接确认；未验收时需就地二次确认后按人工覆写留痕。 */
          const approveCard = async (card, { confirmedOverride = false } = {}) => {
            if (busyCardId) return;
            const progress = acceptanceProgress(card);
            if (progress.total > 0 && progress.checked < progress.total) {
              blockAcceptanceApproval(card, progress.total - progress.checked);
              return;
            }
            if (card.machineVerified !== true && !confirmedOverride) {
              requestOverride(card);
              return;
            }
            setBusyCardId(card.id);
            setActionError('');
            try {
              const sessionId = browserContext(ctx).sessionId;
              const data = await apiRequest('POST', {
                action: 'approve',
                id: card.id,
                ...(sessionId ? { sessionId } : {}),
              });
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              setConfirmOverrideId(null);
              const overridden = data.card
                ? (data.card.overridden === true || (data.card.completed === true && data.card.machineVerified !== true))
                : card.machineVerified !== true;
              setNotice(overridden ? text.noticeOverridden : text.noticeApproved);
              void loadCards();
            } catch (error) {
              if (aliveRef.current) setActionError(errorMessage(error));
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          /** 取消人工确认（不启动返工）；保留机器验收结果，之后可重新勾选。 */
          const unapproveCard = async card => {
            if (busyCardId) return;
            setBusyCardId(card.id);
            setActionError('');
            try {
              const data = await apiRequest('POST', { action: 'unapprove', id: card.id });
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              setConfirmOverrideId(null);
              setNotice(text.noticeUnapproved);
              void loadCards();
            } catch (error) {
              if (aliveRef.current) setActionError(errorMessage(error));
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          /** 人工逐条勾选/取消勾选验收点：成功后更新摘要与列表，失败在卡片上方显示错误。 */
          const toggleAcceptance = async (card, item) => {
            if (busyCardId || !item) return;
            const nextChecked = item.humanChecked !== true;
            setBusyCardId(card.id);
            setActionError('');
            try {
              const data = await apiRequest('POST', {
                action: 'setAcceptance',
                id: card.id,
                itemId: item.id,
                checked: nextChecked,
              });
              if (!aliveRef.current) return;
              if (data.card) applyCard(data.card);
              const label = String(item.text || '').slice(0, 40);
              setNotice(data.message || fillTemplate(
                nextChecked ? text.noticeAcceptanceChecked : text.noticeAcceptanceUnchecked,
                { text: label },
              ));
              void loadCards();
            } catch (error) {
              if (aliveRef.current) setActionError(errorMessage(error));
            } finally {
              if (aliveRef.current) setBusyCardId(null);
            }
          };

          const copyHowToText = value => {
            const fail = () => {
              if (aliveRef.current) setActionError(text.acceptanceHowToCopyFailed);
            };
            try {
              if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
                fail();
                return;
              }
              Promise.resolve(navigator.clipboard.writeText(String(value || ''))).then(
                () => {
                  if (aliveRef.current) {
                    setActionError('');
                    setNotice(text.acceptanceHowToCopied);
                  }
                },
                fail,
              );
            } catch {
              fail();
            }
          };

          const resetCardFilters = () => {
            setStatusFilter('all');
            setCardQuery('');
            setSortBy('updated');
          };

          const setLaunchField = (key, value) => {
            launchTouchedRef.current = true;
            setLaunchForm(previous => {
              const next = { ...previous, [key]: value };
              if (key === 'launchTarget' && value === 'subagent') {
                next.workspaceId = 'auto';
                next.permissionPreset = '';
                next.sessionModelProvider = '';
                next.sessionModelName = '';
                next.parentSessionId = next.parentSessionId || preferredParentSessionId(launchCatalog);
              }
              return next;
            });
            if (formError) setFormError('');
            if (formErrorField) setFormErrorField('');
          };

          const setEditLaunchField = (key, value) => {
            setEditForm(previous => {
              const next = { ...previous, [key]: value };
              if (key === 'launchTarget' && value === 'subagent') {
                next.workspaceId = 'auto';
                next.permissionPreset = '';
                next.sessionModelProvider = '';
                next.sessionModelName = '';
                next.parentSessionId = next.parentSessionId || preferredParentSessionId(launchCatalog);
              }
              return next;
            });
            if (editError) setEditError('');
            if (editErrorField) setEditErrorField('');
          };

          const renderLaunchFields = ({ value, onChange, idPrefix, showHeading = false }) => {
            const config = cleanLaunchForm(value);
            const isSubagent = config.launchTarget === 'subagent';
            const canUseSubagent = launchCatalog.subagentsAvailable && launchCatalog.parentSessions.length > 0;
            const parentSessionId = config.parentSessionId || preferredParentSessionId(launchCatalog);
            const selectedParent = launchCatalog.parentSessions.find(session => session.sessionId === parentSessionId);
            const defaultAgentId = (launchCatalog.agentPresets.find(preset => preset.isDefault) || {}).id || '';
            const defaultAgent = agentPresetLabel(launchCatalog, defaultAgentId, lang);
            const defaultPermission = permissionPresetLabel(launchCatalog, launchCatalog.permissionDefaultPreset, lang);
            const withCurrent = (label, current) => (current ? `${label} · ${current}` : label);
            const agentOptions = [
              h('option', { key: 'default', value: '' }, withCurrent(text.launchModeDefault, defaultAgent)),
              ...launchCatalog.agentPresets.map(preset => h('option', { key: preset.id, value: preset.id }, agentPresetLabel(launchCatalog, preset.id, lang))),
            ];
            if (config.agentPreset && !launchCatalog.agentPresets.some(preset => preset.id === config.agentPreset)) {
              agentOptions.push(h('option', { key: `missing-${config.agentPreset}`, value: config.agentPreset },
                withCurrent(fillTemplate(text.launchModeUnknown, { id: config.agentPreset }), text.launchPresetUnavailable)));
            }
            const permissionOptions = [
              h('option', { key: 'default', value: '' }, withCurrent(text.launchPermissionDefault, defaultPermission)),
              ...launchCatalog.permissionPresets.map(option =>
                h('option', { key: option.value, value: option.value }, permissionPresetLabel(launchCatalog, option.value, lang))),
            ];
            if (config.permissionPreset && !launchCatalog.permissionPresets.some(option => option.value === config.permissionPreset)) {
              permissionOptions.push(h('option', { key: `missing-${config.permissionPreset}`, value: config.permissionPreset },
                withCurrent(fillTemplate(text.launchPermissionUnknown, { id: config.permissionPreset }), text.launchPresetUnavailable)));
            }
            const currentWorkspaceTitle = workspaceLabel(launchCatalog, launchCatalog.current?.workspaceId, lang);
            const workspaceOptions = [
              h('option', { key: 'auto', value: 'auto' }, withCurrent(text.launchWorkspaceAuto, currentWorkspaceTitle)),
              h('option', { key: 'none', value: 'none' }, text.launchWorkspaceNone),
              ...launchCatalog.workspaces.map(workspace =>
                h('option', { key: workspace.id, value: workspace.id }, workspace.title)),
            ];
            if (config.workspaceId !== 'auto' && config.workspaceId !== 'none'
              && !launchCatalog.workspaces.some(workspace => workspace.id === config.workspaceId)) {
              workspaceOptions.push(h('option', { key: `missing-${config.workspaceId}`, value: config.workspaceId },
                withCurrent(fillTemplate(text.launchWorkspaceUnknown, { id: config.workspaceId }), text.launchPresetUnavailable)));
            }
            const selectedAgent = launchCatalog.agentPresets.find(preset => preset.id === config.agentPreset);
            const selectedPermission = launchCatalog.permissionPresets.find(option => option.value === config.permissionPreset);
            const currentPermission = selectedParent?.permissionPreset
              || (parentSessionId === launchCatalog.current?.sessionId ? launchCatalog.current?.permissionPreset : '')
              || '';
            const inheritPermission = currentPermission === 'danger-full-access'
              ? text.launchSubagentPermissionFull
              : currentPermission
                ? fillTemplate(text.launchSubagentPermissionLimited, {
                    permission: permissionPresetLabel(launchCatalog, currentPermission, lang),
                  })
                : text.launchSubagentNoSession;
            const fields = [
              h('div', { key: 'target', className: 'tc-field tc-launch-field' },
                h('label', { className: 'tc-label', htmlFor: `${idPrefix}-launch-target` }, text.launchTargetLabel),
                wrappedSelect({
                  id: `${idPrefix}-launch-target`,
                  className: 'tc-input tc-settings-select',
                  value: config.launchTarget,
                  onChange: event => onChange('launchTarget', event.target.value),
                },
                  h('option', { value: 'session' }, text.launchTargetSession),
                  h('option', { value: 'subagent', disabled: !canUseSubagent }, text.launchTargetSubagent))),
            ];
            if (isSubagent) {
              const parentOptions = [];
              if (!parentSessionId) parentOptions.push(h('option', { key: 'empty', value: '' }, text.launchParentEmpty));
              for (const session of launchCatalog.parentSessions) {
                parentOptions.push(h('option', { key: session.sessionId, value: session.sessionId },
                  session.running ? `${session.title} · ${text.existingRunning}` : session.title));
              }
              if (parentSessionId && !launchCatalog.parentSessions.some(session => session.sessionId === parentSessionId)) {
                parentOptions.push(h('option', { key: `missing-${parentSessionId}`, value: parentSessionId }, parentSessionId));
              }
              fields.push(h('div', { key: 'parent', className: 'tc-field tc-launch-field' },
                h('label', { className: 'tc-label', htmlFor: `${idPrefix}-launch-parent` }, text.launchParentLabel),
                wrappedSelect({
                  id: `${idPrefix}-launch-parent`,
                  className: 'tc-input tc-settings-select',
                  value: parentSessionId,
                  onChange: event => onChange('parentSessionId', event.target.value),
                }, parentOptions)));
            }
            if (!isSubagent) {
              fields.push(h('div', { key: 'workspace', className: 'tc-field tc-launch-field' },
                h('label', { className: 'tc-label', htmlFor: `${idPrefix}-launch-workspace` }, text.launchWorkspaceLabel),
                wrappedSelect({
                  id: `${idPrefix}-launch-workspace`,
                  className: 'tc-input tc-settings-select',
                  value: config.workspaceId,
                  onChange: event => onChange('workspaceId', event.target.value),
                }, workspaceOptions)));
            }
            fields.push(h('div', { key: 'mode', className: 'tc-field tc-launch-field' },
              h('label', { className: 'tc-label', htmlFor: `${idPrefix}-launch-mode` }, text.launchModeLabel),
              wrappedSelect({
                id: `${idPrefix}-launch-mode`,
                className: 'tc-input tc-settings-select',
                value: config.agentPreset,
                onChange: event => onChange('agentPreset', event.target.value),
              }, agentOptions)));
            if (!isSubagent) {
              fields.push(h('div', { key: 'permission', className: 'tc-field tc-launch-field' },
                h('label', { className: 'tc-label', htmlFor: `${idPrefix}-launch-permission` }, text.launchPermissionLabel),
                wrappedSelect({
                  id: `${idPrefix}-launch-permission`,
                  className: 'tc-input tc-settings-select',
                  value: config.permissionPreset,
                  onChange: event => onChange('permissionPreset', event.target.value),
                }, permissionOptions)));
              const selectedModelValue = config.sessionModelProvider && config.sessionModelName
                ? encodeModelRoute(config.sessionModelProvider, config.sessionModelName)
                : '';
              const modelOptions = [h('option', { key: 'default', value: '' }, launchDefaultRouteLabel)];
              if (selectedModelValue && !findCatalogModel(config.sessionModelProvider, config.sessionModelName)) {
                const provider = modelCatalog.providers.find(item => item.id === config.sessionModelProvider);
                const route = `${provider ? providerTitle(provider) : config.sessionModelProvider} · ${config.sessionModelName}`;
                modelOptions.push(h('option', { key: 'missing', value: selectedModelValue },
                  fillTemplate(text.settingModelUnavailableOption, { route })));
              }
              for (const provider of catalogProviders) {
                modelOptions.push(h('optgroup', { key: provider.id, label: providerTitle(provider) },
                  provider.models.map(model => h('option', {
                    key: `${provider.id}/${model.id}`,
                    value: encodeModelRoute(provider.id, model.id),
                  }, modelTitle(model)))));
              }
              fields.push(h('div', { key: 'model', className: 'tc-field tc-launch-field tc-launch-field-model' },
                h('label', { className: 'tc-label', htmlFor: `${idPrefix}-launch-model` }, text.launchModelLabel),
                wrappedSelect({
                  id: `${idPrefix}-launch-model`,
                  className: 'tc-input tc-settings-select',
                  value: selectedModelValue,
                  disabled: !modelCatalogReady,
                  title: !modelCatalogReady ? text.settingModelCatalogLoading : undefined,
                  onChange: event => {
                    const decoded = decodeModelRoute(event.target.value);
                    onChange('sessionModelProvider', decoded ? decoded.provider : '');
                    onChange('sessionModelName', decoded ? decoded.model : '');
                  },
                }, modelOptions)));
            }
            const notes = [];
            if (isSubagent) {
              notes.push(h('p', { key: 'inherit', className: 'tc-launch-note' },
                `${text.launchInheritWorkspace} · ${inheritPermission} · ${text.launchModelInherit}`));
              notes.push(h('p', { key: 'mode-note', className: 'tc-launch-note' },
                selectedAgent?.description ? `${text.launchSubagentModeNote} ${selectedAgent.description}` : text.launchSubagentModeNote));
              if (!canUseSubagent) {
                notes.push(h('p', { key: 'unavailable', className: 'tc-launch-warn' },
                  launchCatalog.subagentsAvailable ? text.launchSubagentNeedsSession : text.launchSubagentUnavailable));
              }
            } else {
              const descriptions = [selectedAgent?.description, selectedPermission?.description].filter(Boolean);
              if (descriptions.length > 0) notes.push(h('p', { key: 'desc', className: 'tc-launch-note' }, descriptions.join(' · ')));
            }
            if (launchError) notes.push(h('p', { key: 'error', className: 'tc-inline-error', role: 'alert' }, launchError));
            return h('div', { className: `tc-launch${showHeading ? ' tc-launch-compose' : ''}` },
              showHeading
                ? h('div', { className: 'tc-launch-head' },
                    h('span', { className: 'tc-launch-title' }, text.launchSectionTitle),
                    h('span', { className: 'tc-launch-hint' }, launchLoading ? text.launchLoading : text.launchSectionHint))
                : null,
              h('div', { className: `tc-launch-grid${isSubagent ? ' tc-launch-grid-subagent' : ''}` }, fields),
              ...notes);
          };

          const describeCardLaunch = card => {
            const config = cleanLaunchForm(card);
            const mode = agentPresetLabel(launchCatalog, config.agentPreset, lang) || text.settingFollowDefault;
            const parts = [];
            if (config.launchTarget === 'subagent') {
              const parent = launchCatalog.parentSessions.find(session => session.sessionId === config.parentSessionId);
              parts.push(text.launchTargetSubagentBadge, `${text.launchModeLabel} ${mode}`, text.launchInheritPermission, text.launchModelInherit);
              if (parent) parts.push(`${text.launchParentLabel} ${parent.title}`);
            } else {
              const permission = permissionPresetLabel(launchCatalog, config.permissionPreset, lang) || text.settingFollowDefault;
              const workspace = config.workspaceId === 'auto'
                ? text.launchWorkspaceAuto
                : config.workspaceId === 'none'
                  ? text.launchWorkspaceNone
                  : (workspaceLabel(launchCatalog, config.workspaceId, lang) || fillTemplate(text.launchWorkspaceUnknown, { id: config.workspaceId }));
              const selectedModel = config.sessionModelProvider && config.sessionModelName
                ? findCatalogModel(config.sessionModelProvider, config.sessionModelName)
                  ? `${providerTitle(findCatalogModel(config.sessionModelProvider, config.sessionModelName).provider)} · ${modelTitle(findCatalogModel(config.sessionModelProvider, config.sessionModelName).model)}`
                  : `${config.sessionModelProvider} · ${config.sessionModelName}`
                : text.settingFollowDefault;
              parts.push(text.launchTargetSession, `${text.launchModelLabel} ${selectedModel}`, `${text.launchModeLabel} ${mode}`, `${text.launchPermissionLabel} ${permission}`, `${text.launchWorkspaceLabel} ${workspace}`);
            }
            return h('div', { className: 'tc-card-launch' },
              h('span', { className: 'tc-card-launch-label' }, text.launchConfigSummaryPrefix),
              h('span', { className: 'tc-card-launch-value', title: parts.join(' · ') }, parts.join(' · ')));
          };

          /** 点击模板后同时填入标题与原始需求并聚焦需求框；不自动提交，也不清空其它字段。 */
          const applyIdeaTemplate = template => {
            const title = String(text[template.titleKey] || '').trim();
            const requirement = String(text[template.requirementKey] || '').trim();
            if (!requirement) return;
            setForm(previous => ({ ...previous, ...(title ? { title } : {}), requirement }));
            if (!composeExpanded) setComposeOpen(true);
            if (formError) setFormError('');
            if (formErrorField) setFormErrorField('');
            try {
              requirementInputRef.current?.focus();
            } catch {
              // 忽略聚焦失败。
            }
          };

          /** 模板起点：一排 8 个可点胶囊，空态与输入区共用，可换行。 */
          function renderIdeaTemplates() {
            return h('div', { className: 'tc-examples tc-templates', 'data-templates': 'true' },
              h('span', { className: 'tc-label' }, text.templatesHeading),
              h('div', { className: 'tc-examples-list tc-templates-list' },
                IDEA_TEMPLATES.map(template => h('button', {
                  key: template.id,
                  type: 'button',
                  className: 'tc-btn tc-badge tc-example tc-template',
                  'data-template': template.id,
                  disabled: inputsLocked,
                  title: text[template.requirementKey],
                  onClick: () => applyIdeaTemplate(template),
                }, text[template.titleKey]))));
          }

          /** 语音转文字与附件统一入口 + 转写校对确认框 + 附件处理状态清单。 */
          function renderMediaTools() {
            const attachStatusLabel = status => {
              const map = {
                ok: text.attachmentStatusOk,
                empty: text.attachmentStatusEmpty,
                failed: text.attachmentStatusFailed,
                unsupported: text.attachmentStatusUnsupported,
                cancelled: text.attachmentStatusCancelled,
                pending: text.attachmentProcessing,
              };
              return map[status] || status;
            };
            const sttBadge = sttCaps && sttCaps.hostMounted ? text.sttHostReadyNote : text.sttHostMissingNote;
            return h('div', { className: 'tc-media-tools' },
              h('div', { className: 'tc-media-bar', role: 'group', 'aria-label': text.sttEntryLabel },
                h('button', {
                  type: 'button',
                  id: 'tc-voice-record-btn',
                  className: `tc-btn tc-btn-ghost${recording ? ' tc-option-selected' : ''}`,
                  disabled: inputsLocked || sttBusy || (attachmentBusy && !recording),
                  'aria-pressed': recording ? 'true' : 'false',
                  onClick: () => { void toggleRecording(); },
                }, recording ? text.sttRecordStop : `🎙 ${text.sttRecordStart}`),
                h('button', {
                  type: 'button',
                  id: 'tc-voice-upload-btn',
                  className: 'tc-btn tc-btn-ghost',
                  disabled: inputsLocked || sttBusy || recording,
                  onClick: () => audioFileInputRef.current?.click?.(),
                }, text.sttUploadLabel),
                h('input', {
                  ref: audioFileInputRef,
                  id: 'tc-audio-file-input',
                  type: 'file',
                  accept: 'audio/*,.wav,.mp3,.webm,.ogg,.m4a,.flac,.aac',
                  style: { display: 'none' },
                  onChange: event => { void handleAudioFileChange(event); },
                }),
                sttBusy ? h('span', { className: 'tc-media-note', role: 'status' }, text.sttTranscribing) : null,
                recording ? h('span', { className: 'tc-media-note', role: 'status' }, text.sttRecordingHint) : null,
                h('span', { className: 'tc-media-note' }, `STT: ${settings.sttEngine || sttEngineChoice || 'auto'}`)),
              h('div', { className: 'tc-media-bar', role: 'group', 'aria-label': text.attachmentEntryLabel },
                h('button', {
                  type: 'button',
                  id: 'tc-attachment-upload-btn',
                  className: 'tc-btn tc-btn-ghost',
                  disabled: attachmentsLocked || attachmentBusy || sttBusy,
                  onClick: () => attachmentFileInputRef.current?.click?.(),
                }, attachmentBusy ? text.attachmentProcessing : `📎 ${text.attachmentEntryLabel}`),
                h('input', {
                  ref: attachmentFileInputRef,
                  id: 'tc-attachment-file-input',
                  type: 'file',
                  multiple: true,
                  accept: '.png,.jpg,.jpeg,.webp,.gif,.txt,.md,.markdown,.pdf,.docx,.zip,.json,.csv',
                  style: { display: 'none' },
                  onChange: event => { void handleAttachmentFileChange(event); },
                }),
                attachmentsDraft.length > 0
                  ? h('button', {
                      type: 'button',
                      className: 'tc-btn tc-btn-ghost',
                      disabled: attachmentsLocked || attachmentBusy,
                      onClick: clearAttachments,
                    }, text.attachmentClearAll)
                  : null),
              h('div', { className: 'tc-media-note' }, sttBadge),
              sttError ? h('div', { className: 'tc-inline-error', role: 'alert', id: 'tc-stt-error' }, sttError) : null,
              sttNotice ? h('div', { className: 'tc-inline-note', role: 'status' }, sttNotice) : null,
              attachmentError ? h('div', { className: 'tc-inline-error', role: 'alert', id: 'tc-attachment-error' }, attachmentError) : null,
              attachmentNotices.length > 0
                ? h('div', { className: 'tc-att-notices', 'data-testid': 'attachment-notices' },
                    ...attachmentNotices.map((notice, idx) => h('div', {
                      key: `${notice.kind}-${idx}`,
                      className: `tc-att-notice tc-att-notice-${notice.kind}`,
                      'data-notice-kind': notice.kind,
                      role: notice.kind === 'duplicate' ? 'status' : 'alert',
                    }, `${notice.name}：${notice.reason}`)))
                : null,
              transcriptDrafts.length > 0
                ? h('div', { className: 'tc-stt-review' },
                    h('div', { className: 'tc-stt-head' }, h('strong', null, text.sttPanelTitle)),
                    ...transcriptDrafts.map(item => h('div', { key: item.id, className: 'tc-stt-item' },
                      h('div', { className: 'tc-att-row' },
                        h('span', { className: 'tc-att-name' }, `${item.name} (${item.engine || 'STT'})`),
                        h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-ghost',
                          onClick: () => {
                            const edited = String(item.text || '').trim();
                            if (edited) {
                              setForm(prev => ({
                                ...prev,
                                requirement: prev.requirement.trim() ? `${prev.requirement.trim()}\n${edited}` : edited,
                              }));
                            }
                            setTranscriptDrafts(prev => prev.filter(d => d.id !== item.id));
                          },
                        }, text.sttConfirmTranscript),
                        h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-ghost',
                          onClick: () => setTranscriptDrafts(prev => prev.filter(d => d.id !== item.id)),
                        }, text.sttCancelTranscript)),
                      h('textarea', {
                        id: `tc-transcript-${item.id}`,
                        className: 'tc-textarea',
                        rows: 3,
                        value: item.text,
                        'aria-label': text.sttPanelTitle,
                        onChange: event => {
                          const value = event.target.value;
                          setTranscriptDrafts(prev => prev.map(d => d.id === item.id ? { ...d, text: value } : d));
                        },
                      }))))
                : null,
              attachmentsDraft.length > 0
                ? h('div', { className: 'tc-attachment-panel', 'data-testid': 'attachment-status-list' },
                    h('div', { className: 'tc-stt-head' }, h('strong', null, text.attachmentListTitle)),
                    ...attachmentsDraft.map((item, idx) => {
                      const isImage = item.kind === 'image';
                      const previewSrc = isImage && typeof item.preview === 'string' && item.preview ? item.preview : '';
                      const extLabel = String(item.ext || '').replace(/^\./, '').toUpperCase() || String(item.kind || 'FILE').toUpperCase();
                      return h('div', {
                        key: item.id || `${item.name}-${idx}`,
                        className: 'tc-att-row tc-att-item',
                        'data-att-status': item.status,
                        'data-att-index': idx,
                        'data-att-kind': item.kind || 'file',
                      },
                        previewSrc
                          ? h('img', { className: 'tc-att-thumb', src: previewSrc, alt: item.name, width: 48, height: 48 })
                          : h('span', { className: 'tc-att-filecard', 'aria-hidden': 'true' }, extLabel),
                        h('span', { className: 'tc-att-name' }, item.name),
                        h('span', { className: 'tc-att-size' }, formatAttachmentSize(item.size)),
                        h('span', { className: `tc-att-badge tc-att-badge-${item.status}` }, attachStatusLabel(item.status)),
                        h('span', { className: 'tc-att-reason' }, item.reason || item.summary || ''),
                        h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-ghost tc-att-remove',
                          'aria-label': `${lang === 'en' ? 'Remove attachment' : '移除附件'} ${item.name}`,
                          title: lang === 'en' ? 'Remove' : '移除',
                          disabled: attachmentsLocked,
                          onClick: () => removeAttachment(idx),
                        }, '✕'));
                    }))
                : null);
          }

          /** 后台并行做功课任务列表：展示状态/进度/附件清单/多选澄清/确认建卡。 */
          function renderWorkJobsPanel() {
            const activeJobs = workJobs.filter(job => job.status !== 'done' || job.cardId);
            const visible = (activeJobs.length ? activeJobs : workJobs).slice(0, 20);
            const statusText = status => ({
              queued: text.jobStatusQueued,
              processing: text.jobStatusProcessing,
              needs_clarification: text.jobStatusNeedsClarification,
              review: text.jobStatusReview,
              done: text.jobStatusDone,
              cancelled: text.jobStatusCancelled,
              error: text.jobStatusError,
            }[status] || status);

            const renderJobQuestion = (job, item, qIdx) => {
              const draft = jobDrafts[job.id] || {};
              const selectedMap = draft.selected || {};
              const customMap = draft.custom || {};
              const selectedList = Array.isArray(selectedMap[item.id]) ? selectedMap[item.id] : [];
              const hasOptions = Array.isArray(item.options) && item.options.length > 0;
              const recommendedLabel = recommendedLabelFor(item);
              const itemAnswered = selectedList.length > 0 || Boolean(String(customMap[item.id] ?? '').trim());
              return h('div', { key: `${job.id}-${item.id}-${qIdx}`, className: 'tc-job-question', 'data-question-id': item.id },
                h('div', { className: 'tc-question-text' }, `${qIdx + 1}. ${item.question}`),
                item.why ? h('div', { className: 'tc-media-note' }, `${text.clarifyWhy}：${item.why}`) : null,
                item.impact ? h('div', { className: 'tc-media-note tc-question-impact' }, `${text.clarifyImpact}：${item.impact}`) : null,
                hasOptions
                  ? h('div', { className: 'tc-option-group' },
                      h('span', { className: 'tc-option-label' }, text.multiSelectHint),
                      h('div', { className: 'tc-option-list', role: 'group', 'aria-label': item.question },
                        item.options.map((opt, optIdx) => {
                          const active = selectedList.includes(opt.label);
                          const optDetail = typeof opt.detail === 'string' ? opt.detail.trim() : '';
                          return h('button', {
                            key: `${item.id}-opt-${optIdx}`,
                            type: 'button',
                            role: 'checkbox',
                            'aria-checked': active ? 'true' : 'false',
                            ...(optDetail ? { 'aria-label': `${opt.label}：${optDetail}` } : {}),
                            className: `tc-option-btn${active ? ' tc-option-selected' : ''}`,
                            disabled: jobActionBusy[job.id] === true,
                            onClick: () => {
                              updateJobDraft(job.id, d => {
                                const prevSelected = d.selected || {};
                                const arr = Array.isArray(prevSelected[item.id]) ? prevSelected[item.id] : [];
                                const next = arr.includes(opt.label) ? arr.filter(x => x !== opt.label) : [...arr, opt.label];
                                return { ...d, selected: { ...prevSelected, [item.id]: next } };
                              });
                            },
                          },
                          h('span', { className: 'tc-option-copy' },
                            h('span', { className: 'tc-option-text' }, opt.label),
                            // detail 缺失时不渲染占位节点，避免多出空白行。
                            optDetail ? h('span', { className: 'tc-option-detail' }, optDetail) : null),
                          item.recommended === optIdx ? h('span', { className: 'tc-option-recommended' }, text.clarifyRecommended) : null);
                        })),
                      item.recommendReason ? h('div', { className: 'tc-media-note tc-question-reason' }, `${text.clarifyRecommendReason}：${item.recommendReason}`) : null,
                      recommendedLabel && !itemAnswered
                        ? h('div', { className: 'tc-question-recommend-row' },
                            h('button', {
                              type: 'button',
                              className: 'tc-btn tc-btn-ghost tc-question-recommend',
                              disabled: jobActionBusy[job.id] === true,
                              'aria-label': `${text.clarifyUseRecommended}：${recommendedLabel}`,
                              onClick: () => {
                                updateJobDraft(job.id, d => ({
                                  ...d,
                                  selected: { ...(d.selected || {}), [item.id]: [recommendedLabel] },
                                }));
                              },
                            }, text.clarifyUseRecommended))
                        : null)
                  : null,
                h('label', { className: 'tc-label', htmlFor: `tc-job-custom-${job.id}-${item.id}` },
                  hasOptions ? text.clarifyOtherLabel : text.clarifyFreeAnswerLabel),
                h('input', {
                  id: `tc-job-custom-${job.id}-${item.id}`,
                  className: 'tc-input',
                  type: 'text',
                  value: customMap[item.id] || '',
                  placeholder: hasOptions ? text.clarifyOtherPlaceholder : text.clarifyFreeAnswerPlaceholder,
                  onChange: event => {
                    const val = event.target.value;
                    updateJobDraft(job.id, d => ({ ...d, custom: { ...(d.custom || {}), [item.id]: val } }));
                  },
                }));
            };

            const renderJobItem = job => {
              const draft = jobDrafts[job.id] || {};
              const showPreview = (job.status === 'review' || job.status === 'error')
                && (typeof draft.refined !== 'string' || draft.refined === (job.refinedRequirement || job.requirement));
              const busy = jobActionBusy[job.id] === true;
              const attachmentItems = job.attachmentSummary?.items || [];
              return h('div', {
                key: job.id,
                className: `tc-job-item${job.status === 'processing' || job.status === 'queued' ? ' tc-job-active' : ''}`,
                'data-job-id': job.id,
                'data-job-status': job.status,
              },
                h('div', { className: 'tc-job-head' },
                  h('h3', { className: 'tc-job-title' }, job.title || job.requirement.slice(0, 60)),
                  h('span', { className: `tc-att-badge tc-att-badge-${job.status}` }, statusText(job.status)),
                  job.status === 'queued' || job.status === 'processing'
                    ? h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-ghost',
                        disabled: busy,
                        onClick: () => { void runJobAction(job.id, { suffix: 'Cancel', body: {} }); },
                      }, text.jobCancelBtn)
                    : null,
                  job.status === 'cancelled' || job.status === 'error'
                    ? h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-ghost',
                        disabled: busy,
                        onClick: () => { void runJobAction(job.id, { suffix: 'Retry', body: {} }); },
                      }, text.jobRetryBtn)
                    : null),
                h('div', { className: 'tc-job-progress', role: 'status' },
                  `${job.progress || 0}% · ${job.progressMessage || ''}${job.error ? ` · ${job.error}` : ''}`),
                attachmentItems.length > 0
                  ? h('div', { className: 'tc-att-list' },
                      attachmentItems.map((a, i) => h('div', { key: `${a.name}-${i}`, className: 'tc-att-reason' },
                        `附件 ${a.name}：${a.status}${a.reason ? `（${a.reason}）` : ''}`)))
                  : null,
                job.research && job.research.status === 'ok'
                  ? renderResearchBlock(job.research, showPreview)
                  : null,
                job.status === 'needs_clarification'
                  ? h('div', { className: 'tc-job-questions' },
                      (job.questionItems && job.questionItems.length ? job.questionItems : (job.questions || []).map((q, i) => ({ id: `q${i + 1}`, question: q })))
                        .map((item, idx) => renderJobQuestion(job, item, idx)),
                      h('div', { className: 'tc-field' },
                        h('label', { className: 'tc-label', htmlFor: `tc-job-note-${job.id}` }, text.clarifyAnswerLabel),
                        h('textarea', {
                          id: `tc-job-note-${job.id}`,
                          className: 'tc-textarea',
                          rows: 2,
                          value: draft.note || '',
                          placeholder: text.clarifyAnswerPlaceholder,
                          onChange: event => updateJobDraft(job.id, d => ({ ...d, note: event.target.value })),
                        })),
                      h('div', { className: 'tc-clarify-actions' },
                        h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-ghost',
                          disabled: busy,
                          onClick: () => { void runJobAction(job.id, { suffix: 'Skip', body: {} }); },
                        }, lang === 'en' ? 'Skip remaining questions' : '跳过剩余提问直接整合'),
                        h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-primary',
                          disabled: busy,
                          onClick: () => {
                            const selectedOptions = draft.selected || {};
                            const customAnswers = draft.custom || {};
                            void runJobAction(job.id, {
                              suffix: 'Answers',
                              body: {
                                selectedOptions,
                                customAnswers,
                                note: draft.note || '',
                              },
                            });
                          },
                        }, busy ? text.clarifySubmitting : text.jobAnswerSubmit)))
                  : null,
                job.status === 'review' || job.status === 'error'
                  ? h('div', { className: 'tc-field' },
                      (Array.isArray(job.skillRecommendations) && job.skillRecommendations.length > 0)
                        ? h('div', { className: 'tc-skill-group', 'data-job-skills': job.id },
                            h('span', { className: 'tc-skill-group-title' }, text.skillRecommendedTitle),
                            ...job.skillRecommendations.map(rec => {
                              const draftSel = Array.isArray(draft.skills) ? draft.skills : (job.recommendedSkills || []);
                              const checked = draftSel.includes(rec.name);
                              return h('label', { key: rec.name, className: 'tc-skill-row' },
                                h('input', {
                                  type: 'checkbox',
                                  checked,
                                  onChange: () => updateJobDraft(job.id, d => {
                                    const cur = new Set(Array.isArray(d.skills) ? d.skills : (job.recommendedSkills || []));
                                    if (cur.has(rec.name)) cur.delete(rec.name); else cur.add(rec.name);
                                    return { ...d, skills: [...cur] };
                                  }),
                                }),
                                h('span', { className: 'tc-skill-copy' },
                                  h('span', { className: 'tc-skill-headline' },
                                    h('span', { className: 'tc-skill-name' }, rec.name),
                                    h('span', { className: 'tc-skill-score' }, fillTemplate(text.skillScoreLabel, { score: rec.score })),
                                    rec.tag ? h('span', { className: 'tc-skill-tag' }, rec.tag) : null),
                                  rec.reason ? h('span', { className: 'tc-skill-reason' }, rec.reason) : null));
                            }))
                        : null,
                      showPreview ? renderIntentCard(job.intent, job.assumptions, job.research) : null,
                      h('label', { className: 'tc-label', htmlFor: `tc-job-refined-${job.id}` }, text.clarifyReviewLabel),
                      h('textarea', {
                        id: `tc-job-refined-${job.id}`,
                        className: 'tc-textarea',
                        rows: 5,
                        value: typeof draft.refined === 'string' ? draft.refined : (job.refinedRequirement || job.requirement),
                        onChange: event => updateJobDraft(job.id, d => ({ ...d, refined: event.target.value })),
                      }),
                      h('div', { className: 'tc-clarify-actions' },
                        h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-primary',
                          disabled: busy || job.status === 'cancelled',
                          onClick: () => {
                            const req = typeof draft.refined === 'string' ? draft.refined : (job.refinedRequirement || job.requirement);
                            void runJobAction(job.id, {
                              suffix: 'CreateCard',
                              body: {
                                requirement: req,
                                overrides: {
                                  start: settings.defaultStartNewSession !== false,
                                  ...(Array.isArray(draft.skills) ? { skills: draft.skills } : {}),
                                },
                              },
                            });
                          },
                        }, text.jobConfirmCreate)))
                  : null,
                draft.error ? h('div', { className: 'tc-inline-error', role: 'alert' }, draft.error) : null);
            };

            return h('section', { className: 'tc-jobs-panel', 'aria-label': text.jobQueueTitle },
              h('div', { className: 'tc-stt-head' },
                h('strong', null, `${text.jobQueueTitle}（${lang === 'en' ? 'running' : '运行'} ${workJobStats.running || 0}/${workJobStats.maxConcurrent || settings.maxConcurrentJobs || 3} · ${lang === 'en' ? 'queued' : '排队'} ${workJobStats.queued || 0} · ${lang === 'en' ? 'waiting' : '待处理'} ${workJobStats.waitingUser || 0}）`)),
              visible.length === 0
                ? h('p', { className: 'tc-media-note' }, text.jobQueueEmpty)
                : h('div', { className: 'tc-jobs-list' }, visible.map(renderJobItem)));
          }

          /** 空首屏三步引导：仅在无卡片且不在澄清/确认/创建流程中显示。 */
          function renderEmptyGuide() {
            if (clarify || clarifyBusy || creating) return null;
            return h('div', { className: 'tc-guide', 'data-empty-guide': 'true' },
              h('ol', { className: 'tc-guide-steps' },
                h('li', { key: 'step1' }, text.guideStep1),
                h('li', { key: 'step2' }, text.guideStep2),
                h('li', { key: 'step3' }, text.guideStep3)),
              h('p', { className: 'tc-guide-note' }, text.guideNote));
          }

          function renderEmptyState() {
            return h('div', { className: 'tc-empty' },
              h('p', { className: 'tc-empty-title' }, text.emptyTitle),
              h('p', { className: 'tc-empty-body' }, text.emptyBody),
              renderEmptyGuide(),
              renderIdeaTemplates());
          }

          /** 仅在确认页提升功课中的验收参考，不把它们拼接进用户正文。 */
          function renderIntentCard(intentValue, assumptionsValue, research) {
            const intent = normalizeClientIntent(intentValue);
            const dossier = research?.status === 'ok' ? research.dossier : null;
            const seen = new Set();
            const unique = value => {
              const line = typeof value === 'string' ? value.trim() : '';
              if (!line || seen.has(line)) return '';
              seen.add(line);
              return line;
            };
            const goal = unique(intent.goal);
            const deliverable = unique(intent.deliverable || dossier?.deliverable);
            const problem = unique(intent.problem);
            const exclusions = intent.notDoing.map(unique).filter(Boolean);
            const checks = Array.isArray(dossier?.acceptance) ? dossier.acceptance.map(unique).filter(Boolean) : [];
            const howTo = unique(dossier?.howToRun);
            const assumptions = normalizeClientAssumptions(assumptionsValue).map(unique).filter(Boolean);
            if (seen.size === 0) return null;
            const row = (label, value) => (value
              ? h('div', { className: 'tc-intent-row' },
                  h('span', { className: 'tc-intent-label' }, label),
                  h('span', { className: 'tc-intent-value' }, value))
              : null);
            const listRow = (label, items) => (items.length > 0
              ? h('div', { className: 'tc-intent-row' },
                  h('span', { className: 'tc-intent-label' }, label),
                  h('ul', { className: 'tc-intent-list' }, ...items.map((item, index) => h('li', { key: `${label}-${index}` }, item))))
              : null);
            return h('div', { className: 'tc-intent-card', 'data-intent-card': 'true' },
              h('div', { className: 'tc-intent-title' }, text.clarifyIntentTitle),
              row(text.clarifyIntentGoal, goal),
              row(text.clarifyIntentProblem, problem),
              row(intent.deliverable ? text.clarifyIntentDeliverable : text.clarifyExpected, deliverable),
              listRow(text.clarifyIntentNotDoing, exclusions),
              listRow(text.clarifyIntentAssumptions, assumptions),
              listRow(text.clarifyChecks, checks),
              row(text.clarifyHowTo, howTo));
          }

          /** 功课单可折叠块：来源与参考设计用真实外链，所有内容均来自服务端已校验字段。 */
          function renderResearchBlock(research, reviewing = false) {
            if (!research || typeof research !== 'object') return null;
            const dossier = research.dossier && typeof research.dossier === 'object' ? research.dossier : {};
            const statusLabel = research.status === 'ok'
              ? text.researchStatusOk
              : research.status === 'error' ? text.researchStatusError : text.researchStatusSkipped;
            const previewed = reviewing && research.status === 'ok';
            const openByDefault = research.status === 'skipped' || research.status === 'error';
            const list = (items, heading) => (Array.isArray(items) && items.length > 0
              ? h('div', { className: 'tc-research-section' },
                  h('span', { className: 'tc-label' }, heading),
                  h('ul', { className: 'tc-research-list' }, items.map((item, index) => h('li', { key: index }, String(item)))))
              : null);
            const sources = (Array.isArray(research.sources) ? research.sources : [])
              .filter(source => typeof source?.url === 'string' && /^https?:\/\//i.test(source.url));
            const references = Array.isArray(dossier.referenceDesigns) ? dossier.referenceDesigns : [];
            const linkFor = (url, label) => (/^https?:\/\//i.test(String(url || ''))
              ? h('a', { href: url, target: '_blank', rel: 'noreferrer noopener', className: 'tc-source-link' }, label || url)
              : null);
            const sourceNumbers = new Map(sources.map((source, index) => [source.url, index + 1]));
            const findings = (Array.isArray(research.crossCheck) ? research.crossCheck : [])
              .filter(item => typeof item?.claim === 'string' && item.claim.trim())
              .map((item, index) => {
                const links = [...new Set([item.url, ...(Array.isArray(item.supportedBy) ? item.supportedBy : [])])]
                  .filter(url => sourceNumbers.has(url));
                let label = text.acceptanceVerdictNone;
                if (links.length && item.consensus !== 'unverified') {
                  if (item.consensus === 'conflicting') label = text.researchConflicting;
                  else label = links.length > 1 && item.consensus === 'verified' ? text.researchMultiple : text.researchSingle;
                }
                return h('li', { key: index }, `${label} · ${item.claim} `,
                  links.map(url => h('span', { key: url }, linkFor(url, `[${sourceNumbers.get(url)}]`))));
              });
            // 「换个说法」四组字段：只在功课单真的有内容时渲染对应小节。
            const framings = (Array.isArray(dossier.framings) ? dossier.framings : [])
              .filter(item => item && String(item.term || '').trim());
            const terms = (Array.isArray(dossier.terms) ? dossier.terms : [])
              .filter(item => item && String(item.term || '').trim());
            const analogies = (Array.isArray(dossier.analogies) ? dossier.analogies : [])
              .filter(item => item && String(item.field || '').trim());
            const blindSpots = (Array.isArray(dossier.blindSpots) ? dossier.blindSpots : [])
              .filter(item => String(item || '').trim());
            const expertExtras = (Array.isArray(dossier.expertExtras) ? dossier.expertExtras : [])
              .filter(item => typeof item === 'string' && item.trim());
            return h('details', { className: 'tc-research', open: openByDefault ? true : undefined },
              h('summary', null, `${text.researchHeading} · ${statusLabel}`),
              research.reason ? h('p', { className: 'tc-inline-note' }, research.reason) : null,
              findings.length ? h('div', { className: 'tc-research-section' },
                h('span', { className: 'tc-label' }, text.researchFindings),
                h('ul', { className: 'tc-research-list' }, findings)) : null,
              !previewed && dossier.deliverable
                ? h('div', { className: 'tc-research-section' },
                    h('span', { className: 'tc-label' }, text.researchDeliverable),
                    h('p', { className: 'tc-research-text' }, dossier.deliverable))
                : null,
              !previewed && dossier.howToRun
                ? h('div', { className: 'tc-research-section' },
                    h('span', { className: 'tc-label' }, text.researchHowToRun),
                    h('p', { className: 'tc-research-text' }, dossier.howToRun))
                : null,
              framings.length > 0
                ? h('div', { className: 'tc-research-section' },
                    h('span', { className: 'tc-label' }, text.researchFramings),
                    h('ul', { className: 'tc-research-list' }, framings.map((item, index) => h('li', { key: index },
                      String(item.term).trim(),
                      item.signal ? ` — ${String(item.signal).trim()}` : null))))
                : null,
              terms.length > 0
                ? h('div', { className: 'tc-research-section' },
                    h('span', { className: 'tc-label' }, text.researchTerms),
                    h('ul', { className: 'tc-research-list' }, terms.map((item, index) => h('li', { key: index },
                      String(item.term).trim(),
                      item.plain ? ` — ${String(item.plain).trim()}` : null,
                      item.sourceUrl ? ' ' : null,
                      linkFor(item.sourceUrl, item.sourceUrl)))))
                : null,
              analogies.length > 0
                ? h('div', { className: 'tc-research-section' },
                    h('span', { className: 'tc-label' }, text.researchAnalogies),
                    h('ul', { className: 'tc-research-list' }, analogies.map((item, index) => h('li', { key: index },
                      String(item.field).trim(),
                      item.carriesOver ? ` — ${String(item.carriesOver).trim()}` : null,
                      item.breaks ? `（${text.researchBreaks}：${String(item.breaks).trim()}）` : null))))
                : null,
              blindSpots.length > 0
                ? h('div', { className: 'tc-research-section' },
                    h('span', { className: 'tc-label' }, text.researchBlindSpots),
                    h('ul', { className: 'tc-research-list' }, blindSpots.map((item, index) => h('li', { key: index }, String(item).trim()))))
                : null,
              list(dossier.howItIsDone, text.researchHow),
              !previewed ? list(dossier.acceptance, text.researchAcceptance) : null,
              list(dossier.openQuestions, text.researchOpenQuestions),
              list(expertExtras, text.researchExpertExtras),
              references.length > 0
                ? h('div', { className: 'tc-research-section' },
                    h('span', { className: 'tc-label' }, text.researchRefs),
                    h('ul', { className: 'tc-research-list' }, references.map((item, index) => h('li', { key: index },
                      `${item.what} `,
                      linkFor(item.sourceUrl, item.sourceUrl)))))
                : null,
              sources.length > 0
                ? h('div', { className: 'tc-research-section' },
                    h('span', { className: 'tc-label' }, text.researchSources),
                    h('ul', { className: 'tc-research-list' }, sources.map((source, index) => h('li', { key: source.url || index },
                      linkFor(source.url, `[${index + 1}] ${source.title || source.url}`)))))
                : null);
          }

          function renderCard(card) {
            // 列表摘要只驱动卡片头部、状态与筛选/搜索；展开区全部内容来自 detailCache 的完整详情。
            const completed = card.completed === true;
            const machineVerified = card.machineVerified === true;
            const deleted = typeof card.deletedAt === 'number';
            const pendingApproval = !deleted && !completed && machineVerified;
            const overridden = !deleted && completed && !machineVerified;
            const archived = !deleted && card.archived === true;
            const sessionList = Array.isArray(card.sessions) ? card.sessions : [];
            const reworkCount = Number(card.rejectedCount) || 0;
            const notStarted = !completed && !pendingApproval && !deleted && reworkCount === 0 && sessionList.length === 0;
            const statusKey = deleted
              ? 'statusDeleted'
              : (completed ? 'statusDone' : (pendingApproval ? 'statusPendingConfirm' : (reworkCount > 0 ? 'statusRework' : (notStarted ? 'statusNotStarted' : 'statusDoing'))));
            const statusClass = deleted
              ? 'tc-pill-trash'
              : (completed ? 'tc-pill-done' : (pendingApproval ? 'tc-pill-pending' : (reworkCount > 0 ? 'tc-pill-rework' : 'tc-pill-doing')));
            const busy = busyCardId === card.id;
            const editing = editCardId === card.id;
            const feedbackOpen = feedbackCardId === card.id;
            const confirmDelete = confirmDeleteId === card.id && !deleted;
            const confirmPurge = confirmPurgeId === card.id && deleted;
            const confirmOverride = confirmOverrideId === card.id && !machineVerified && !completed && !archived && !deleted;
            const expanded = Object.prototype.hasOwnProperty.call(cardExpanded, card.id)
              ? cardExpanded[card.id] === true
              : pendingApproval;
            const forceDetail = expanded || editing || confirmOverride || feedbackOpen;
            const menuOpen = cardMenuId === card.id;
            const created = formatTime(card.createdAt, lang);
            const priority = PRIORITY_VALUES.includes(card.priority) ? card.priority : 'normal';
            const linkedSessionCount = Array.isArray(card.sessions) ? card.sessions.length : 0;
            const cardStepIndex = Number.isInteger(card.stepIndex) && card.stepIndex >= 0 ? card.stepIndex : 0;
            const cardChildCards = splitChildrenOfCard(card);
            const cardChildCount = cardChildCards.length;
            const cardBlocker = splitBlockerForCard(card);
            const parentBlockedMsg = cardChildCount > 0
              ? fillTemplate(text.splitParentBlocked, { count: cardChildCount })
              : '';
            const stepBlockedMsg = cardBlocker
              ? fillTemplate(text.splitWaitPrevious, { step: cardBlocker.stepIndex })
              : '';
            const splitBlocked = Boolean(parentBlockedMsg || stepBlockedMsg);
            const splitBlockedMsg = parentBlockedMsg || stepBlockedMsg;
            const splitChildStatusText = child => {
              if (child.completed === true) return text.splitStatusDone;
              if (child.machineVerified === true) return text.splitStatusPending;
              const blocker = splitBlockerForCard(child);
              if (blocker) return fillTemplate(text.splitStatusWaiting, { step: blocker.stepIndex });
              return text.splitStatusNotStarted;
            };
            const splitChildrenBlock = cardChildCount > 0
              ? h('div', { className: 'tc-split-children', 'data-split-children': 'true' },
                  h('span', { className: 'tc-label' }, text.splitChildrenHeading),
                  h('ul', { className: 'tc-split-child-list' }, cardChildCards.map(child => {
                    const childStep = Number.isInteger(child.stepIndex) && child.stepIndex >= 0 ? child.stepIndex : 0;
                    return h('li', { key: child.id, className: 'tc-split-child-item' },
                      h('button', {
                        type: 'button',
                        className: 'tc-split-child-link',
                        'data-child-card-id': child.id,
                        onClick: () => focusChildCard(child.id),
                      }, fillTemplate(text.splitChildRow, {
                        step: childStep,
                        title: String(child.title || ''),
                        status: splitChildStatusText(child),
                      })));
                  })))
              : null;
            const priorityText = priority === 'high' ? text.priorityHigh : (priority === 'low' ? text.priorityLow : text.priorityNormal);
            const dueDate = typeof card.dueDate === 'string' ? card.dueDate : '';
            const overdue = dueDate.length > 0 && !completed && !archived && !deleted && dueDate < localDateKey();
            const summaryRevision = Number.isInteger(card.revision) && card.revision >= 1 ? card.revision : 1;
            const cachedDetail = detailCache[`${card.id}:${summaryRevision}`] || null;
            const detailCard = cachedDetail && cachedDetail.status === 'ready'
              && cachedDetail.card && typeof cachedDetail.card === 'object'
              ? cachedDetail.card
              : null;
            const titleShown = editing && editForm.title.trim() ? editForm.title.trim() : card.title;
            const canToggleApproval = !archived && !deleted && !busy;
            // 回收站/已归档视图下，卡片的勾选框改为多选：选中后由上方批量操作条统一处理。
            const trashSelectable = deleted && statusFilter === 'trash' && !busy && trashBulkProgress === null;
            const archivedSelectable = archived && !deleted && statusFilter === 'archived' && !busy && archivedBulkProgress === null;
            const selectable = trashSelectable || archivedSelectable;
            const selected = selectable && (archivedSelectable
              ? archivedSelection.includes(card.id)
              : trashSelection.includes(card.id));
            const checkboxHint = archivedSelectable
              ? text.archivedBulkSelect
              : deleted
                ? (statusFilter === 'trash' ? `${text.trashBulkSelect}：${card.title}` : text.deletedCheckboxHint)
                : completed
                  ? text.unapproveHint
                  : archived ? text.archivedCheckboxHint : pendingApproval ? text.approveHint : text.awaitMachineHint;
            const withTitle = label => `${label}：${card.title}`;

            const handleMenuEscape = event => {
              if (!event || event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              setCardMenuId(null);
              focusLater(moreButtonRefs.current[card.id]);
            };

            const promptTokenMeta = card.lastPromptTokenMetadata && typeof card.lastPromptTokenMetadata === 'object'
              ? card.lastPromptTokenMetadata
              : null;
            const promptTokenCount = promptTokenMeta && typeof promptTokenMeta.prompt_token_count === 'number'
              && Number.isFinite(promptTokenMeta.prompt_token_count)
              ? promptTokenMeta.prompt_token_count
              : null;
            const promptTokenApprox = promptTokenMeta?.prompt_token_approx === true;
            const header = h('div', { className: 'tc-card-head' },
              h('input', {
                type: 'checkbox',
                className: `tc-checkbox${canToggleApproval || selectable ? ' tc-checkbox-action' : ''}`,
                checked: selectable ? selected : (completed && !deleted),
                readOnly: selectable ? false : !canToggleApproval,
                disabled: selectable ? false : !canToggleApproval,
                ref: bindControlRef(checkboxRefs, card.id),
                'aria-label': withTitle(checkboxHint),
                title: withTitle(checkboxHint),
                onChange: () => {
                  if (selectable) {
                    if (archivedSelectable) toggleArchivedSelection(card.id);
                    else toggleTrashSelection(card.id);
                    return;
                  }
                  if (completed) {
                    void unapproveCard(card);
                    return;
                  }
                  const progress = acceptanceProgress(card);
                  if (progress.total > 0 && progress.checked < progress.total) {
                    blockAcceptanceApproval(card, progress.total - progress.checked);
                    return;
                  }
                  void approveCard(card);
                },
              }),
              h('div', { className: 'tc-card-main' },
                h('h2', { className: 'tc-card-title' }, titleShown),
                h('div', { className: 'tc-card-meta' },
                  created ? h('span', null, `${text.createdAtLabel} ${created}`) : null,
                  cardStepIndex > 0
                    ? h('span', { className: 'tc-meta-step' }, fillTemplate(text.splitStepBadge, { step: cardStepIndex }))
                    : null,
                  promptTokenCount !== null
                    ? h('span', { className: 'tc-meta-prompt-tokens' },
                        fillTemplate(promptTokenApprox ? text.promptTokensShortApprox : text.promptTokensShort, { count: promptTokenCount }))
                    : null,
                  overridden ? h('span', { className: 'tc-meta-override' }, text.overriddenBadge) : null,
                  priority !== 'normal' ? h('span', { className: `tc-meta-priority-${priority}` }, priorityText) : null,
                  dueDate.length > 0
                    ? h('span', { className: `tc-meta-due${overdue ? ' tc-meta-due-overdue' : ''}` },
                        `${fillTemplate(text.dueDateMeta, { date: dueDate })}${overdue ? ` · ${text.overdueLabel}` : ''}`)
                    : null,
                  reworkCount > 0 ? h('span', null, `${text.reworkCountLabel} ${reworkCount}`) : null,
                  archived ? h('span', null, text.archivedBadge) : null),
                h('p', { className: 'tc-card-summary-requirement' }, card.requirement)),
              h('div', { className: 'tc-card-tools' },
                h('span', { className: `tc-pill ${statusClass}` }, text[statusKey]),
                h('button', {
                  type: 'button',
                  className: 'tc-btn tc-btn-ghost tc-more-btn',
                  'aria-label': withTitle(text.moreActions),
                  'aria-haspopup': 'menu',
                  'aria-expanded': menuOpen ? 'true' : 'false',
                  ref: bindControlRef(moreButtonRefs, card.id),
                  disabled: busy,
                  onClick: () => setCardMenuId(menuOpen ? null : card.id),
                  onKeyDown: event => { if (menuOpen) handleMenuEscape(event); },
                }, '⋯')));

            const menu = menuOpen ? h('div', {
              className: 'tc-more-menu',
              role: 'menu',
              'aria-label': withTitle(text.moreActions),
              onKeyDown: handleMenuEscape,
            },
              !deleted && !archived && !completed && !editing && cardChildCount === 0 ? h('button', {
                type: 'button', role: 'menuitem', className: 'tc-btn tc-btn-ghost',
                disabled: busy || splitLoading || splitSubmitting,
                'aria-label': withTitle(text.splitButton),
                onClick: () => { setCardMenuId(null); void startSplitPlan(card.id, card.title); },
              }, text.splitButton) : null,
              !deleted && !editing ? h('button', {
                type: 'button', role: 'menuitem', className: 'tc-btn tc-btn-ghost', disabled: busy,
                'aria-label': withTitle(text.editCard),
                onClick: () => { setCardMenuId(null); openEdit(card); },
              }, text.editCard) : null,
              !deleted ? h('button', {
                type: 'button', role: 'menuitem', className: 'tc-btn tc-btn-ghost', disabled: busy,
                'aria-label': withTitle(archived ? text.unarchiveCard : text.archiveCard),
                onClick: () => { setCardMenuId(null); void toggleArchive(card); },
              }, archived ? text.unarchiveCard : text.archiveCard) : null,
              !deleted ? h('button', {
                type: 'button', role: 'menuitem', className: 'tc-btn tc-btn-danger', disabled: busy,
                'aria-label': withTitle(text.deleteCard),
                onClick: () => {
                  setCardMenuId(null);
                  requestDelete(card);
                },
              }, text.deleteCard) : null,
              deleted ? h('button', {
                type: 'button', role: 'menuitem', className: 'tc-btn tc-btn-primary', disabled: busy,
                'aria-label': withTitle(text.restoreCard),
                onClick: () => { setCardMenuId(null); void restoreDeletedCard(card); },
              }, text.restoreCard) : null,
              deleted ? h('button', {
                type: 'button', role: 'menuitem', className: 'tc-btn tc-btn-danger', disabled: busy,
                'aria-label': withTitle(text.purgeCard),
                onClick: () => {
                  setCardMenuId(null);
                  requestPurge(card);
                },
              }, text.purgeCard) : null
            ) : null;

            if (editing) {
              return h('article', {
                key: card.id,
                className: 'tc-card tc-card-editing',
                'aria-label': card.title,
                'aria-busy': busy ? 'true' : undefined,
              },
                header,
                menu,
                h('form', {
                  className: 'tc-card-edit',
                  noValidate: true,
                  'aria-describedby': editError ? 'tc-edit-error' : undefined,
                  onSubmit: event => {
                    if (event && typeof event.preventDefault === 'function') event.preventDefault();
                    void saveEdit(card);
                  },
                },
                  h('div', { className: 'tc-edit-grid' },
                    h('div', { className: 'tc-field tc-edit-title-field' },
                      h('label', { className: 'tc-label', htmlFor: `tc-edit-title-${card.id}` }, text.titleLabel),
                      h('input', {
                        id: `tc-edit-title-${card.id}`,
                        className: 'tc-input',
                        type: 'text',
                        value: editForm.title,
                        maxLength: 120,
                        placeholder: text.titlePlaceholder,
                        disabled: busy,
                        'aria-invalid': editErrorField === 'title' ? 'true' : undefined,
                        autoFocus: true,
                        onChange: event => setEditField('title', event.target.value),
                      })),
                    h('div', { className: 'tc-field' },
                      h('label', { className: 'tc-label', htmlFor: `tc-edit-priority-${card.id}` }, text.priorityLabel),
                      wrappedSelect({
                        id: `tc-edit-priority-${card.id}`,
                        className: 'tc-input tc-settings-select',
                        value: editForm.priority,
                        disabled: busy,
                        onChange: event => setEditField('priority', event.target.value),
                      },
                        h('option', { value: 'high' }, text.priorityHigh),
                        h('option', { value: 'normal' }, text.priorityNormal),
                        h('option', { value: 'low' }, text.priorityLow))),
                    h('div', { className: 'tc-field' },
                      h('label', { className: 'tc-label', htmlFor: `tc-edit-due-${card.id}` }, text.dueDateEditLabel),
                      h('input', {
                        id: `tc-edit-due-${card.id}`,
                        className: 'tc-input',
                        type: 'text',
                        value: editForm.dueDate,
                        placeholder: 'YYYY-MM-DD',
                        disabled: busy,
                        'aria-invalid': editErrorField === 'dueDate' ? 'true' : undefined,
                        onChange: event => setEditField('dueDate', event.target.value),
                      }))),
                  h('div', { className: 'tc-field' },
                    h('label', { className: 'tc-label', htmlFor: `tc-edit-requirement-${card.id}` }, text.editRequirementLabel),
                    h('textarea', {
                      id: `tc-edit-requirement-${card.id}`,
                      className: 'tc-textarea',
                      rows: 4,
                      value: editForm.requirement,
                      disabled: busy || completed,
                      'aria-invalid': editErrorField === 'requirement' ? 'true' : undefined,
                      onChange: event => setEditField('requirement', event.target.value),
                    }),
                    completed ? h('p', { className: 'tc-setting-hint' }, text.editRequirementCompletedHint) : null),
                  renderLaunchFields({ value: editForm, onChange: setEditLaunchField, idPrefix: 'tc-edit', showHeading: true }),
                  editError ? h('div', { id: 'tc-edit-error', className: 'tc-inline-error', role: 'alert' }, editError) : null,
                  h('div', { className: 'tc-feedback-actions' },
                    h('button', {
                      type: 'button', className: 'tc-btn tc-btn-ghost', disabled: busy,
                      'aria-label': withTitle(text.cancel), onClick: cancelEdit,
                    }, text.cancel),
                    h('button', {
                      type: 'submit', className: 'tc-btn tc-btn-primary', disabled: busy,
                      'aria-busy': busy ? 'true' : undefined,
                      'aria-label': withTitle(busy ? text.savingEdit : text.saveEdit),
                    }, busy ? text.savingEdit : text.saveEdit))));
            }

            let detailBody = null;
            if (forceDetail && !editing) {
              // 摘要先行：先渲染列表摘要里已有的字段；重字段等 detail 到达后补齐，不在整卡上换 loading。
              const view = detailCard || card;
              const heavyReady = Boolean(detailCard);
              const detailCompleted = view.completed === true;
              const detailDeleted = typeof view.deletedAt === 'number';
              const detailArchived = !detailDeleted && view.archived === true;
              const detailSessions = Array.isArray(view.sessions) ? view.sessions : [];
              const detailHistory = Array.isArray(view.history) ? view.history : [];
              const detailAuto = view.autoCheck && typeof view.autoCheck === 'object' ? view.autoCheck : null;
              const detailPending = !detailDeleted && !detailCompleted && view.machineVerified === true;
              const detailOverridden = !detailDeleted && detailCompleted && view.machineVerified !== true;
              const historyKindLabel = kind => text[HISTORY_KIND_KEYS[kind]] || String(kind);
              const historyActorLabel = by => text[HISTORY_ACTOR_KEYS[by]] || String(by);
              let detailAutoCallout = null;
              if (!detailCompleted && detailAuto) {
                  if (detailAuto.status === 'evaluating') detailAutoCallout = { tone: 'info', label: text.perceiveLabel, body: text.perceiveEvaluating };
                  else if (detailAuto.status === 'waiting') detailAutoCallout = { tone: 'info', label: text.perceiveLabel, body: detailAuto.reason || text.perceiveWaiting };
                  else if (detailAuto.status === 'skipped') detailAutoCallout = { tone: 'info', label: text.perceiveLabel, body: detailAuto.reason || text.perceiveSkipped };
                  else if (detailAuto.status === 'error') detailAutoCallout = { tone: 'error', label: text.perceiveLabel, body: `${text.perceiveError}${detailAuto.reason || ''}` };
                  else if (detailAuto.status === 'incomplete') detailAutoCallout = { tone: 'warn', label: text.perceiveResultLabel, body: `${text.perceiveIncomplete}${detailAuto.reason || ''}` };
                  else if (detailAuto.status === 'uncertain') detailAutoCallout = { tone: 'warn', label: text.perceiveResultLabel, body: `${text.perceiveUncertain}${detailAuto.reason || ''}` };
                }
                const detailAutoDissent = detailCompleted && detailAuto && (detailAuto.status === 'incomplete' || detailAuto.status === 'uncertain');
                const delivery = deliveryInfo(view, text, settings.autoJudgeEnabled);
                const reviewLines = [];
                const separator = lang === 'en' ? ': ' : '：';
                if (delivery.checkSummary) reviewLines.push(`${delivery.checkLabel}${separator}${delivery.checkSummary}`);
                if (delivery.passed && detailAuto.reason) reviewLines.push(`${text.judgeReasonLabel}${separator}${detailAuto.reason}`);
                if (delivery.passed && detailAuto.model) reviewLines.push(`${text.judgeModelLabel}${separator}${detailAuto.model}`);
                const showReview = delivery.passed || reviewLines.length > 0 || detailPending
                  || (detailCompleted && !detailOverridden) || (delivery.summary && !detailAutoCallout && !delivery.hint);
                const signHint = delivery.hint || (detailPending ? text.machineVerifiedPending
                  : settings.autoJudgeEnabled ? text.dualSignHint : text.reviewDisabled);
                const detailShowLiveNote = !detailCompleted && !detailDeleted && !delivery.hint
                  && view.observation?.phase === 'running'
                  && (!detailAuto || !['evaluating', 'waiting'].includes(detailAuto.status));
                const feedbackId = `tc-feedback-${card.id}`;

                const checkboxRow = confirmOverride && !detailDeleted && !detailCompleted && !detailArchived
                  ? h('div', { className: 'tc-callout tc-callout-pending' },
                      h('div', { role: 'alert' },
                        h('span', { className: 'tc-callout-label' }, text.overrideConfirmLabel),
                        text.overrideConfirmPrompt),
                      h('div', { className: 'tc-feedback-actions tc-override-confirm-actions' },
                        h('button', {
                          type: 'button', className: 'tc-btn tc-btn-ghost', disabled: busy,
                          'aria-label': withTitle(text.cancel), onClick: cancelOverride,
                        }, text.cancel),
                        h('button', {
                          type: 'button', className: 'tc-btn tc-btn-primary', disabled: busy,
                          'aria-busy': busy ? 'true' : undefined,
                          ref: bindControlRef(confirmOverrideButtonRefs, card.id),
                          'aria-label': withTitle(busy ? text.confirmingOverride : text.confirmOverride),
                          onClick: () => { void approveCard(card, { confirmedOverride: true }); },
                        }, busy ? text.confirmingOverride : text.confirmOverride)))
                  : null;

                const feedbackBlock = feedbackOpen && !detailDeleted && !detailArchived
                  ? h('div', { className: 'tc-feedback' },
                      h('label', { className: 'tc-label', htmlFor: feedbackId }, detailCompleted ? text.feedbackPromptCompleted : text.feedbackPromptIncomplete),
                      h('div', { className: 'tc-ghost-field' },
                        h('textarea', {
                          id: feedbackId, ref: feedbackInputRef, className: 'tc-textarea', rows: 3, value: feedbackText,
                          placeholder: feedbackGhost.ghost ? '' : text.feedbackPlaceholder, disabled: busy,
                          ...feedbackGhost.textareaHandlers,
                          onScroll: event => {
                            feedbackGhost.textareaHandlers.onScroll?.(event);
                            if (feedbackGhostOverlayRef.current) {
                              feedbackGhostOverlayRef.current.scrollTop = Number(event?.target?.scrollTop) || 0;
                            }
                          },
                          'aria-invalid': feedbackError ? 'true' : undefined,
                          'aria-describedby': [
                            feedbackError ? `tc-feedback-error-${card.id}` : '',
                            feedbackGhost.hintVisible ? `tc-feedback-ghost-${card.id}` : '',
                          ].filter(Boolean).join(' ') || undefined,
                          onChange: event => {
                            feedbackGhost.syncSelection(event);
                            setFeedbackText(event.target.value);
                            if (feedbackError) setFeedbackError('');
                          },
                        }),
                        feedbackGhost.ghost
                          ? h('div', { className: 'tc-ghost-overlay', 'aria-hidden': 'true', ref: feedbackGhostOverlayRef },
                              h('span', { style: { visibility: 'hidden' } }, feedbackText),
                              h('span', { className: 'tc-ghost-text' }, feedbackGhost.ghost))
                          : null),
                      feedbackGhost.hintVisible
                        ? h('div', { id: `tc-feedback-ghost-${card.id}`, className: 'tc-ghost-hint', role: 'status', 'aria-live': 'polite' }, text.ghostAcceptHint)
                        : null,
                      feedbackError ? h('div', { id: `tc-feedback-error-${card.id}`, className: 'tc-inline-error', role: 'alert' }, feedbackError) : null,
                      h('div', { className: 'tc-feedback-actions' },
                        h('button', {
                          type: 'button', className: 'tc-btn tc-btn-ghost', disabled: busy,
                          'aria-label': withTitle(text.cancel), onClick: () => toggleFeedback(card),
                        }, text.cancel),
                        h('button', {
                          type: 'button', className: 'tc-btn tc-btn-primary', disabled: busy,
                          'aria-busy': busy ? 'true' : undefined,
                          'aria-label': withTitle(busy ? text.submitting : text.submitFeedback),
                          onClick: () => { void submitFeedback(card); },
                        }, busy ? text.submitting : text.submitFeedback)))
                  : null;

                const actions = detailDeleted ? null : h('div', { className: 'tc-card-actions' },
                  (!detailArchived && !detailCompleted && (detailSessions.length === 0 || view.requiresNewSession))
                    ? h('button', {
                        type: 'button', className: 'tc-btn tc-btn-primary', disabled: busy || splitBlocked,
                        'aria-busy': busy ? 'true' : undefined,
                        'aria-label': withTitle(busy ? text.starting : text.startTask),
                        title: splitBlockedMsg || undefined,
                        onClick: () => { void startTask(card); },
                      }, busy ? text.starting : text.startTask)
                    : null,
                  !detailArchived ? h('button', {
                    type: 'button', className: 'tc-btn tc-btn-warn', disabled: busy || splitBlocked,
                    'aria-expanded': feedbackOpen ? 'true' : 'false',
                    'aria-label': withTitle(detailCompleted ? text.rejectCompleted : text.rejectIncomplete),
                    title: splitBlockedMsg || undefined,
                    onClick: () => toggleFeedback(card),
                  }, detailCompleted ? text.rejectCompleted : text.rejectIncomplete) : null,
                  (!detailArchived && !detailCompleted && !detailDeleted && cardChildCount === 0)
                    ? h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-ghost',
                        disabled: busy || splitLoading || splitSubmitting,
                        'aria-label': withTitle(text.splitButton),
                        onClick: () => { void startSplitPlan(card.id, card.title); },
                      }, splitLoading && splitTarget && splitTarget.id === card.id ? text.splitPlanning : text.splitButton)
                    : null);

                const brief = view.reworkBrief && typeof view.reworkBrief === 'object' ? view.reworkBrief : null;
                const briefBlock = brief && Array.isArray(brief.issues) && brief.issues.length > 0
                  ? h('details', { className: 'tc-brief' },
                      h('summary', null, text.reworkHeading),
                      brief.scope ? h('p', { className: 'tc-research-text' }, `${text.reworkScope}：${brief.scope}`) : null,
                      h('ol', { className: 'tc-brief-issues' }, brief.issues.map((issue, index) => {
                        const sevKey = issue.severity === 'blocker' ? 'severityBlocker' : issue.severity === 'major' ? 'severityMajor' : 'severityMinor';
                        return h('li', { key: index },
                          h('span', { className: `tc-severity tc-severity-${issue.severity || 'major'}` }, text[sevKey]),
                          h('strong', null, `${issue.title}：`), issue.detail);
                      })),
                      Array.isArray(brief.acceptance) && brief.acceptance.length > 0
                        ? h('p', { className: 'tc-research-text' }, `${text.reworkAcceptance}：${brief.acceptance.join('；')}`)
                        : null)
                  : null;

              const howToDossier = view.research && typeof view.research === 'object'
                && view.research.dossier && typeof view.research.dossier === 'object'
                ? view.research.dossier
                : null;
              const howToDeliverable = howToDossier && typeof howToDossier.deliverable === 'string'
                ? howToDossier.deliverable.trim()
                : '';
              const howToRun = howToDossier && typeof howToDossier.howToRun === 'string'
                ? howToDossier.howToRun.trim()
                : '';
              const clipHowTo = value => (value.length > 300 ? `${value.slice(0, 300)}…` : value);
              const renderHowToLine = (label, raw) => (raw
                ? h('div', { className: 'tc-howto-row' },
                    h('div', { className: 'tc-howto-copy' },
                      h('span', { className: 'tc-howto-label' }, `${label}：`),
                      h('span', { className: 'tc-howto-text' }, clipHowTo(raw))),
                    h('button', {
                      type: 'button',
                      className: 'tc-btn tc-btn-ghost tc-howto-copy-btn',
                      'aria-label': `${text.acceptanceHowToCopy}：${label}`,
                      onClick: () => copyHowToText(raw),
                    }, text.acceptanceHowToCopy))
                : null);
              const howToBlock = heavyReady && howToDossier && (howToDeliverable || howToRun)
                ? h('div', { className: 'tc-howto' },
                    renderHowToLine(text.acceptanceHowToDeliverable, howToDeliverable),
                    renderHowToLine(text.acceptanceHowToRun, howToRun))
                : null;
              const acceptanceItems = Array.isArray(view.acceptanceItems) ? view.acceptanceItems : [];
              const acceptanceChecked = acceptanceItems.filter(item => item && item.humanChecked === true).length;
              const acceptanceDisabledReason = detailDeleted
                ? text.acceptanceDisabledDeleted
                : detailArchived
                  ? text.acceptanceDisabledArchived
                  : detailCompleted
                    ? text.acceptanceDisabledCompleted
                    : '';
              const acceptanceEditable = !acceptanceDisabledReason && !busy;
              const verdictLabelFor = verdict => verdict === 'met'
                ? text.acceptanceVerdictMet
                : verdict === 'unmet'
                  ? text.acceptanceVerdictUnmet
                  : verdict === 'uncertain'
                    ? text.acceptanceVerdictUncertain
                    : text.acceptanceVerdictNone;
              const acceptanceBlock = heavyReady && acceptanceItems.length > 0
                ? h('div', { className: 'tc-acceptance', 'data-acceptance': 'true' },
                    h('div', { className: 'tc-acceptance-head' },
                      h('span', { className: 'tc-label' }, fillTemplate(text.acceptanceHeading, {
                        checked: acceptanceChecked,
                        total: acceptanceItems.length,
                      }))),
                    h('ul', { className: 'tc-acceptance-list' }, acceptanceItems.map((item, index) => {
                      const entry = item && typeof item === 'object' ? item : {};
                      const verdict = entry.machineVerdict === 'met' || entry.machineVerdict === 'unmet' || entry.machineVerdict === 'uncertain'
                        ? entry.machineVerdict
                        : '';
                      const sourceLabel = entry.source === 'rework'
                        ? text.acceptanceSourceRework
                        : entry.source === 'requirement'
                          ? text.acceptanceSourceRequirement
                          : text.acceptanceSourceResearch;
                      const itemText = String(entry.text || '');
                      const aria = `${fillTemplate(text.acceptanceCheckboxAria, { text: itemText })}${acceptanceDisabledReason ? `（${acceptanceDisabledReason}）` : ''}`;
                      const title = acceptanceDisabledReason ? `${itemText}（${acceptanceDisabledReason}）` : itemText;
                      return h('li', { key: entry.id || `${card.id}-acceptance-${index}`, className: 'tc-acceptance-item' },
                        h('input', {
                          type: 'checkbox',
                          className: 'tc-checkbox',
                          checked: entry.humanChecked === true,
                          disabled: !acceptanceEditable,
                          'aria-label': aria,
                          title,
                          onChange: () => { if (acceptanceEditable) void toggleAcceptance(card, entry); },
                        }),
                        h('div', { className: 'tc-acceptance-copy' },
                          h('div', { className: 'tc-acceptance-line' },
                            h('span', { className: 'tc-acceptance-text' }, itemText),
                            h('span', { className: 'tc-acceptance-source' }, sourceLabel),
                            h('span', { className: `tc-pill tc-acceptance-verdict tc-acceptance-verdict-${verdict || 'none'}` }, verdictLabelFor(verdict))),
                          entry.agentEvidence
                            ? h('p', { className: 'tc-acceptance-evidence tc-acceptance-agent-evidence' },
                                `${text.acceptanceAgentEvidence}${lang === 'en' ? ': ' : '：'}${String(entry.agentEvidence)}`)
                            : null,
                          entry.machineEvidence
                            ? h('p', { className: 'tc-acceptance-evidence' }, `${text.acceptanceReviewEvidence}${separator}${String(entry.machineEvidence)}`)
                            : null));
                    })))
                : null;

              const heavyBlock = heavyReady
                ? [renderResearchBlock(view.research, false), briefBlock]
                : [cachedDetail && cachedDetail.status === 'error'
                    ? h('div', { className: 'tc-detail-error', role: 'alert' },
                        h('span', { className: 'tc-inline-error' },
                          `${text.detailLoadFailed}${cachedDetail.error ? `：${cachedDetail.error}` : ''}`),
                        h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-ghost',
                          disabled: busy,
                          'aria-label': withTitle(text.retry),
                          onClick: () => requestDetail(card.id, summaryRevision, { force: true, demand: true }),
                        }, text.retry))
                    : h('p', { className: 'tc-detail-loading tc-detail-more', role: 'status' }, text.detailMoreLoading)];

              detailBody = h('div', { className: 'tc-card-detail' },
                  checkboxRow,
                  delivery.summary ? h('div', { className: 'tc-callout tc-callout-info' },
                    h('span', { className: 'tc-callout-label' }, delivery.summaryLabel), delivery.summary) : null,
                  showReview ? h('div', { className: `tc-callout tc-callout-${delivery.passed ? 'success' : 'info'}` },
                    h('span', { className: 'tc-callout-label' }, delivery.passed ? text.machineVerifiedLabel : text.reviewUnavailable),
                    reviewLines.join('\n')) : null,
                  detailOverridden
                    ? h('div', { className: 'tc-callout tc-callout-pending' },
                        h('span', { className: 'tc-callout-label' }, text.overriddenLabel), text.overriddenHint)
                    : detailCompleted && !detailDeleted ? h('div', { className: 'tc-completion-rule' }, text.signOffLabel) : null,
                  (!detailCompleted && !detailDeleted && view.lastFeedback)
                    ? h('div', { className: 'tc-callout tc-callout-warn' },
                        h('span', { className: 'tc-callout-label' }, text.lastFeedbackLabel), view.lastFeedback)
                    : null,
                  detailAutoCallout ? h('div', { className: `tc-callout tc-callout-${detailAutoCallout.tone}` },
                    h('span', { className: 'tc-callout-label' }, detailAutoCallout.label), detailAutoCallout.body) : null,
                  detailAutoDissent ? h('div', { className: 'tc-callout tc-callout-warn', role: 'status' },
                    h('span', { className: 'tc-callout-label' }, text.dissentLabel),
                    `${detailAuto.status === 'incomplete' ? text.perceiveIncomplete : text.perceiveUncertain}${detailAuto.reason || ''}\n${text.dissentFrozenNote}`) : null,
                  detailShowLiveNote ? h('div', { className: 'tc-live-note', role: 'status' }, text.perceiveRunning) : null,
                  !detailCompleted && !detailDeleted ? h('div', { className: 'tc-completion-rule' }, signHint) : null,
                  howToBlock,
                  acceptanceBlock,
                  h('div', { className: 'tc-section' },
                    h('div', { className: 'tc-label' }, text.requirementHeading),
                    h('p', { className: 'tc-requirement' }, view.requirement)),
                  describeCardLaunch(view),
                  splitChildrenBlock,
                  splitBlockedMsg ? h('p', { className: 'tc-split-hint', role: 'status' }, splitBlockedMsg) : null,
                  h('div', { className: 'tc-sessions' },
                    h('span', { className: 'tc-label' }, text.sessionsLabel),
                    detailSessions.length === 0
                      ? h('span', { className: 'tc-muted' }, text.noSessions)
                      : detailSessions.map((sessionId, index) => h('button', {
                          key: sessionId, type: 'button', className: 'tc-chip',
                          'aria-label': `${text.openSessionHint}：${sessionId}`,
                          title: `${text.openSessionHint}：${sessionId}`,
                          onClick: () => { if (!openSessionById(ctx, sessionId)) setNotice(`${text.noticeOpenUnavailable}${sessionId}`); },
                        }, `${text.sessionLabel} ${index + 1}`))),
                  actions,
                  feedbackBlock,
                  ...heavyBlock,
                  // 生成结果摘要：展开卡片即可看到本次提示词的 Token 数，完整元数据 JSON 仍只附在提示词正文末尾。
                  heavyReady && view.lastPromptTokenMetadata && typeof view.lastPromptTokenMetadata === 'object'
                    && typeof view.lastPromptTokenMetadata.prompt_token_count === 'number'
                    ? h('div', { className: 'tc-muted', 'data-prompt-token-summary': 'true' },
                        fillTemplate(view.lastPromptTokenMetadata.prompt_token_approx === true
                          ? text.promptTokensSummaryApprox
                          : text.promptTokensSummary, {
                          count: view.lastPromptTokenMetadata.prompt_token_count,
                          total: typeof view.lastPromptTokenMetadata.prompt_with_metadata_token_count === 'number'
                            ? view.lastPromptTokenMetadata.prompt_with_metadata_token_count : '—',
                        }))
                    : null,
                  heavyReady && view.lastPrompt
                    ? h('details', { className: 'tc-prompt' },
                        h('summary', null, text.lastPrompt),
                        h('pre', null, view.lastPrompt),
                        view.lastPromptTokenMetadata && typeof view.lastPromptTokenMetadata === 'object'
                          ? h('pre', { className: 'tc-prompt-metadata', 'data-prompt-token-metadata': 'true' }, JSON.stringify(view.lastPromptTokenMetadata))
                          : null)
                    : null,
                  heavyReady && detailHistory.length > 0
                    ? h('details', { className: 'tc-prompt tc-history' },
                        h('summary', null, fillTemplate(text.cardHistory, { count: detailHistory.length })),
                        h('ul', { className: 'tc-history-list' }, detailHistory.slice().reverse().map((entry, index) => h('li', {
                          key: `${entry.at ?? 0}-${index}`, className: 'tc-history-item',
                        },
                          h('div', { className: 'tc-history-head' },
                            h('span', { className: 'tc-history-kind' }, historyKindLabel(entry.kind)),
                            formatTime(entry.at, lang) ? h('span', { className: 'tc-history-time' }, formatTime(entry.at, lang)) : null,
                            entry.by ? h('span', { className: 'tc-history-by' }, historyActorLabel(entry.by)) : null),
                          typeof entry.note === 'string' && entry.note.length > 0 ? h('p', { className: 'tc-history-note' }, entry.note) : null,
                          typeof entry.sessionId === 'string' && entry.sessionId.length > 0
                            ? h('p', { className: 'tc-history-session', title: entry.sessionId }, `${text.sessionLabel} ${entry.sessionId.slice(0, 8)}`)
                            : null))))
                    : null);
            }

            return h('article', {
              key: card.id,
              className: `tc-card${completed ? ' tc-card-done' : ''}${archived ? ' tc-card-archived' : ''}`,
              'aria-label': card.title,
              'aria-busy': busy ? 'true' : undefined,
            },
              header,
              menu,
              !forceDetail && !completed && !archived && !deleted && card.requiresNewSession
                ? h('div', { className: 'tc-completion-rule' }, text.newSessionRequired) : null,
              confirmDelete ? h('div', { className: 'tc-card-actions tc-delete-confirm' },
                h('span', { className: 'tc-delete-prompt', role: 'alert' }, text.deleteConfirmPrompt),
                h('span', { className: 'tc-spacer' }),
                h('button', {
                  type: 'button', className: 'tc-btn tc-btn-ghost', disabled: busy,
                  'aria-label': withTitle(text.cancel), onClick: cancelDelete,
                }, text.cancel),
                h('button', {
                  type: 'button', className: 'tc-btn tc-btn-danger-solid', disabled: busy,
                  'aria-busy': busy ? 'true' : undefined,
                  ref: bindControlRef(confirmDeleteButtonRefs, card.id),
                  'aria-label': withTitle(busy ? text.deleting : text.deleteConfirm),
                  onClick: () => { void deleteCard(card); },
                }, busy ? text.deleting : text.deleteConfirm)) : null,
              confirmPurge ? h('div', { className: 'tc-card-actions tc-delete-confirm' },
                h('span', { className: 'tc-delete-prompt', role: 'alert' },
                  linkedSessionCount > 0
                    ? fillTemplate(text.purgeConfirmPromptSessions, { count: linkedSessionCount })
                    : text.purgeConfirmPrompt),
                h('span', { className: 'tc-spacer' }),
                h('button', {
                  type: 'button', className: 'tc-btn tc-btn-ghost', disabled: busy,
                  'aria-label': withTitle(text.cancel), onClick: cancelPurge,
                }, text.cancel),
                h('button', {
                  type: 'button', className: 'tc-btn tc-btn-danger-solid', disabled: busy,
                  'aria-busy': busy ? 'true' : undefined,
                  ref: bindControlRef(confirmPurgeButtonRefs, card.id),
                  'aria-label': withTitle(busy ? text.purging : text.purgeConfirm),
                  onClick: () => { void purgeCard(card); },
                }, busy ? text.purging : text.purgeConfirm)) : null,
              !forceDetail && !editing ? h('button', {
                type: 'button', className: 'tc-btn tc-btn-ghost tc-detail-toggle',
                'aria-expanded': 'false',
                'aria-label': withTitle(text.cardDetailsShow),
                onClick: () => setCardExpanded(previous => ({ ...previous, [card.id]: true })),
              }, text.cardDetailsShow) : null,
              detailBody,
              forceDetail && !editing ? h('button', {
                type: 'button', className: 'tc-btn tc-btn-ghost tc-detail-toggle',
                'aria-expanded': 'true',
                'aria-label': withTitle(text.cardDetailsHide),
                onClick: () => setCardExpanded(previous => ({ ...previous, [card.id]: false })),
              }, text.cardDetailsHide) : null);
          }
          const clarifyActive = Boolean(clarify);
          // 有任务卡片时默认收起新建表单，先让任务列表进入首屏；无卡片或用户主动展开时显示完整表单。
          const composeExpanded = composeOpen === null ? (!loading && cards.length === 0) : composeOpen;
          const inputsLocked = creating || clarifyBusy || clarifyActive;
          const attachmentsLocked = creating || clarifyBusy || clarify?.stage === 'questions';
          const mediaPending = attachmentBusy || recording || sttBusy || transcriptDrafts.length > 0;
          const requirementGhost = useGhostText({
            value: form.requirement,
            onAccept: next => setForm(previous => ({ ...previous, requirement: next })),
            request: text => ({ field: 'requirement', text, title: form.title, language: lang, ...(browserContext(ctx).sessionId ? { sessionId: browserContext(ctx).sessionId } : {}) }),
            enabled: settings.inputPredictionEnabled === true && !inputsLocked && !creating,
            debounce: 600,
            minChars: 4,
            immediateWhenEmpty: false,
            inputRef: requirementInputRef,
            scopeKey: 'requirement',
          });
          const feedbackGhost = useGhostText({
            value: feedbackText,
            onAccept: next => setFeedbackText(next),
            request: text => ({ field: 'feedback', cardId: feedbackCardId || '', text, language: lang, ...(browserContext(ctx).sessionId ? { sessionId: browserContext(ctx).sessionId } : {}) }),
            enabled: settings.inputPredictionEnabled === true && Boolean(feedbackCardId) && busyCardId == null,
            debounce: 600,
            minChars: 1,
            immediateWhenEmpty: true,
            inputRef: feedbackInputRef,
            scopeKey: feedbackCardId || '',
          });
          const startLocked = creating || clarifyBusy || (clarifyActive && clarify.stage !== 'review');
          const roundText = (round, auto) => (auto ? fillTemplate(text.roundAutoLabel, { round }) : (lang === 'en' ? `Round ${round}` : `第 ${round} 轮`));

          /**
           * 最终提示词生成阶段的技能推荐面板：
           * - 全量候选来自后端本机 SKILL.md 检索与模型重排（不截断、不丢不兼容/高风险技能）；
           * - 默认只展示设置项指定数量的一批，可“换一批”轮换；搜索/筛选时查全量；
           * - 每条显示分数、理由、适用场景、来源与状态标记，勾选后写入最终提示词。
           */
          const renderSkillPicker = () => {
            const chosen = new Set(Array.isArray(skillDraft) ? skillDraft : []);
            const hasScored = Array.isArray(skillItems) && skillItems.length > 0;
            // rankSkills 返回前不展示未评分目录（避免把 0 分旧清单误当结果）；请求失败时退回目录供手动选择。
            const all = hasScored
              ? skillItems
              : (skillReranking
                  ? []
                  : (Array.isArray(skillCatalog) ? skillCatalog.map(skill => ({
                      ...skill,
                      score: 0,
                      matchScore: 0,
                      tag: '',
                      reason: '',
                      scenarios: [],
                      installed: true,
                      compatible: true,
                      risk: 'low',
                      riskReasons: [],
                      reasonSource: 'local',
                      matchedTerms: [],
                    })) : []));
            const batchSize = Math.max(1, Math.min(50, Number(settings.skillRecommendationCount) || 8));
            const rankByName = new Map(all.map((item, index) => [item.name, index + 1]));
            const query = String(skillQuery || '').trim().toLowerCase();
            const matches = item => {
              if (query) {
                const haystack = [
                  item.name,
                  item.description,
                  item.summary,
                  item.reason,
                  ...(Array.isArray(item.scenarios) ? item.scenarios : []),
                  ...(Array.isArray(item.matchedTerms) ? item.matchedTerms : []),
                  ...(Array.isArray(item.riskReasons) ? item.riskReasons : []),
                ].filter(Boolean).join(' ').toLowerCase();
                if (!haystack.includes(query)) return false;
              }
              if (skillFilter === 'recommended') {
                return item.installed !== false && item.compatible !== false && item.risk !== 'high' && Number(item.score) >= 60;
              }
              if (skillFilter === 'attention') return item.compatible === false || item.risk === 'high';
              if (skillFilter === 'selected') return chosen.has(item.name);
              return true;
            };
            const filtered = all.filter(matches);
            const browsing = Boolean(query) || skillFilter !== 'all' || skillExpandAll;
            let shown = filtered;
            if (!browsing && all.length > 0) {
              const start = ((skillBatchOffset % all.length) + all.length) % all.length;
              shown = [];
              for (let i = 0; i < Math.min(batchSize, all.length); i += 1) shown.push(all[(start + i) % all.length]);
            }
            const toggle = name => setSkillDraft(previous => {
              const next = new Set(Array.isArray(previous) ? previous : []);
              if (next.has(name)) next.delete(name); else next.add(name);
              return [...next];
            });
            const nextBatch = () => {
              if (skillReranking || creating || clarifyBusy || all.length === 0) return;
              const nextOffset = (skillBatchOffset + batchSize) % all.length;
              setSkillExpandAll(false);
              setSkillFilter('all');
              setSkillQuery('');
              setSkillBatchOffset(nextOffset);
              const requirementText = String(clarify?.refinedRequirement || form.requirement || '').trim();
              if (requirementText) void rerankSkillsForRequirement(requirementText, { offset: nextOffset });
            };
            const filterButton = (id, label) => h('button', {
              key: id,
              type: 'button',
              className: `tc-btn tc-btn-ghost tc-skill-filter${skillFilter === id ? ' tc-skill-filter-active' : ''}`,
              'aria-pressed': skillFilter === id ? 'true' : 'false',
              onClick: () => { setSkillFilter(id); setSkillExpandAll(false); },
            }, label);
            const sourceLabel = value => ({
              project: text.skillSourceProject,
              user: text.skillSourceUser,
              bundled: text.skillSourceBundled,
            }[value] || value || '—');
            const renderSkillCard = item => {
              const detail = skillDetail[item.name];
              const detailOpen = Boolean(detail);
              const flags = [{ key: 'installed', label: text.skillBadgeInstalled, cls: 'tc-skill-flag-installed' }];
              if (item.compatible === false) flags.push({ key: 'incompatible', label: text.skillBadgeIncompatible, cls: 'tc-skill-flag-incompatible' });
              if (item.risk === 'high') flags.push({ key: 'high-risk', label: text.skillBadgeHighRisk, cls: 'tc-skill-flag-highrisk' });
              return h('div', {
                key: item.name,
                className: `tc-skill-card${chosen.has(item.name) ? ' tc-skill-card-selected' : ''}${item.compatible === false ? ' tc-skill-card-incompatible' : ''}${item.risk === 'high' ? ' tc-skill-card-risk' : ''}`,
                'data-skill-name': item.name,
              },
                h('div', { className: 'tc-skill-card-head' },
                  h('label', { className: 'tc-skill-check' },
                    h('input', {
                      type: 'checkbox',
                      checked: chosen.has(item.name),
                      disabled: creating || clarifyBusy,
                      'aria-label': `${text.skillPickerLabel}: ${item.name}`,
                      onChange: () => toggle(item.name),
                    }),
                    h('span', { className: 'tc-skill-rank' }, `#${rankByName.get(item.name) || 0}`)),
                  h('div', { className: 'tc-skill-card-main' },
                    h('div', { className: 'tc-skill-headline' },
                      h('span', { className: 'tc-skill-name' }, item.name),
                      h('span', { className: 'tc-skill-score' }, fillTemplate(text.skillScoreLabel, { score: item.score })),
                      item.tag ? h('span', { className: 'tc-skill-tag' }, item.tag) : null,
                      ...flags.map(flag => h('span', { key: flag.key, className: `tc-skill-flag ${flag.cls}` }, flag.label))),
                    h('div', { className: 'tc-skill-meta' },
                      h('span', null, `${text.skillSourceLabel}: ${sourceLabel(item.source)}`),
                      h('span', { className: 'tc-skill-reason-source' },
                        item.reasonSource === 'model' ? text.skillBadgeModelReason : text.skillBadgeLocalReason),
                      Array.isArray(item.matchedTerms) && item.matchedTerms.length > 0
                        ? h('span', null, `${lang === 'en' ? 'Matched' : '命中'}: ${item.matchedTerms.join(' / ')}`)
                        : null),
                    (item.summary || item.description)
                      ? h('p', { className: 'tc-skill-desc' }, item.summary || item.description)
                      : null,
                    item.reason ? h('p', { className: 'tc-skill-reason' }, item.reason) : null,
                    Array.isArray(item.scenarios) && item.scenarios.length > 0
                      ? h('p', { className: 'tc-skill-scenarios' },
                          h('span', { className: 'tc-skill-scenarios-label' }, `${text.skillScenariosLabel}: `),
                          item.scenarios.join(' · '))
                      : null,
                    item.compatible === false && item.compatibilityReason
                      ? h('p', { className: 'tc-skill-warning' }, `${text.skillIncompatibleNote}: ${item.compatibilityReason}`)
                      : null,
                    item.risk === 'high' && Array.isArray(item.riskReasons) && item.riskReasons.length > 0
                      ? h('p', { className: 'tc-skill-warning tc-skill-warning-risk' }, `${text.skillRiskNote}: ${item.riskReasons.join('；')}`)
                      : null,
                    h('div', { className: 'tc-skill-card-actions' },
                      h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-ghost tc-skill-detail-btn',
                        'aria-expanded': detailOpen ? 'true' : 'false',
                        onClick: () => {
                          if (detailOpen) {
                            setSkillDetail(previous => {
                              const next = { ...previous };
                              delete next[item.name];
                              return next;
                            });
                          } else {
                            void loadSkillDetail(item.name);
                          }
                        },
                      }, detailOpen ? text.skillDetailHide : text.skillDetailToggle),
                      item.path ? h('span', { className: 'tc-skill-path', title: item.path }, item.path) : null),
                    detailOpen
                      ? h('div', { className: 'tc-skill-detail' },
                          detail.loading ? h('p', { className: 'tc-setting-hint' }, text.skillDetailLoading) : null,
                          detail.error ? h('p', { className: 'tc-inline-note' }, `${text.skillDetailFailed}: ${detail.error}`) : null,
                          detail.skill
                            ? h('div', { className: 'tc-skill-detail-body-wrap' },
                                h('p', { className: 'tc-skill-detail-path' }, `${text.skillDetailPath}: ${detail.skill.path}`),
                                detail.skill.whenToUse
                                  ? h('p', { className: 'tc-skill-detail-when' }, `${text.skillScenariosLabel}: ${detail.skill.whenToUse}`)
                                  : null,
                                h('pre', { className: 'tc-skill-detail-body' }, detail.skill.body || ''))
                            : null)
                      : null)));
            };
            return h('div', { className: 'tc-field tc-skill-picker' },
              h('div', { className: 'tc-skill-picker-head' },
                h('span', { className: 'tc-label' }, text.skillPickerLabel),
                h('button', {
                  type: 'button',
                  className: 'tc-btn tc-btn-ghost tc-skill-next',
                  disabled: skillReranking || creating || clarifyBusy || all.length === 0,
                  onClick: nextBatch,
                }, text.skillNextBatch)),
              skillReranking
                ? h('span', { className: 'tc-setting-hint', role: 'status' }, text.skillRerankBusy)
                : null,
              hasScored
                ? h('span', { className: 'tc-setting-hint' },
                    fillTemplate(text.skillSummaryLabel, { shown: shown.length, total: all.length }))
                : null,
              skillMeta.rerankError && !skillReranking
                ? h('span', { className: 'tc-inline-note', role: 'status' }, `${text.skillRerankFallback} ${skillMeta.rerankError}`)
                : null,
              h('div', { className: 'tc-skill-controls' },
                h('input', {
                  id: 'tc-skill-search',
                  className: 'tc-input',
                  type: 'text',
                  value: skillQuery,
                  placeholder: text.skillSearchPlaceholder,
                  disabled: creating || clarifyBusy,
                  onChange: event => setSkillQuery(event.target.value),
                }),
                h('div', { className: 'tc-skill-filters', role: 'group', 'aria-label': text.skillPickerLabel },
                  filterButton('all', text.skillFilterAll),
                  filterButton('recommended', text.skillFilterRecommended),
                  filterButton('attention', text.skillFilterAttention),
                  filterButton('selected', text.skillFilterSelected))),
              all.length === 0
                ? (skillReranking
                    ? null
                    : h('span', { className: 'tc-setting-hint' }, hasScored ? text.skillEmpty : text.skillEmptyRequirement))
                : null,
              all.length > 0 && shown.length === 0
                ? h('span', { className: 'tc-setting-hint' }, text.skillNoMatch)
                : null,
              shown.length > 0
                ? h('div', { className: 'tc-skill-list' }, ...shown.map(renderSkillCard))
                : null,
              all.length > 0 && !browsing && all.length > batchSize
                ? h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost tc-skill-show-all',
                    onClick: () => setSkillExpandAll(true),
                  }, fillTemplate(text.skillShowAll, { count: all.length }))
                : null,
              skillExpandAll && all.length > batchSize
                ? h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost tc-skill-show-all',
                    onClick: () => setSkillExpandAll(false),
                  }, text.skillCollapse)
                : null,
              skillAutoSelectedCount > 0
                ? h('span', { className: 'tc-setting-hint' }, fillTemplate(text.skillAutoSelected, { count: skillAutoSelectedCount }))
                : null,
              chosen.size > 0
                ? h('span', { className: 'tc-setting-hint' },
                    `${fillTemplate(text.skillChosenHint, { count: chosen.size })}${lang === 'en' ? ' Selected: ' : '已选：'}${[...chosen].slice(0, 6).join(lang === 'en' ? ', ' : '、')}${chosen.size > 6 ? '…' : ''}`)
                : null,
              h('span', { className: 'tc-setting-hint' }, text.skillInstallHint));
          };

          /** 执行模式：目标与计划二选一，参数写进同一个输入框。 */
          const renderDirectivePicker = () => {
            const mode = directiveDraft;
            const options = [
              { value: 'none', label: text.directiveNone, hint: text.directiveNoneHint },
              { value: 'goal', label: text.directiveGoal, hint: text.directiveGoalHint },
              { value: 'plan', label: text.directivePlan, hint: text.directivePlanHint },
            ];
            const current = options.find(item => item.value === mode) || options[0];
            return h('div', { className: 'tc-field' },
              h('span', { className: 'tc-label' }, text.directiveLabel),
              h('div', { className: 'tc-option-list' },
                ...options.map(item => h('button', {
                  key: item.value,
                  type: 'button',
                  className: `tc-option-btn${mode === item.value ? ' tc-option-selected' : ''}`,
                  'aria-pressed': mode === item.value ? 'true' : 'false',
                  disabled: creating || clarifyBusy,
                  onClick: () => setDirectiveDraft(item.value),
                }, item.label))),
              h('span', { className: 'tc-setting-hint' }, current.hint),
              mode !== 'none'
                ? h('input', {
                    id: 'tc-directive-text',
                    className: 'tc-input',
                    type: 'text',
                    // 默认目标随最终需求变化，仅把用户实际编辑过的文字存入草稿。
                    value: directiveTextDraft || (mode === 'goal' ? defaultGoalText() : ''),
                    placeholder: mode === 'goal' ? text.directiveGoalPlaceholder : text.directivePlanPlaceholder,
                    disabled: creating || clarifyBusy,
                    onChange: event => setDirectiveTextDraft(event.target.value),
                  })
                : null);
          };

          let reframeBlock = null;
          if (clarify) {
            const sections = [];
            if (reframeResult) {
              const framings = Array.isArray(reframeResult.framings) ? reframeResult.framings : [];
              const terms = Array.isArray(reframeResult.terms) ? reframeResult.terms : [];
              const analogies = Array.isArray(reframeResult.analogies) ? reframeResult.analogies : [];
              const blindSpots = Array.isArray(reframeResult.blindSpots) ? reframeResult.blindSpots : [];
              if (framings.length > 0) {
                sections.push(h('div', { key: 'framings', className: 'tc-reframe-section' },
                  h('h4', { className: 'tc-reframe-section-title' }, text.reframeFramings),
                  h('ul', { className: 'tc-reframe-list' }, framings.map((item, index) => h('li', {
                    key: `framing-${index}`,
                    className: 'tc-reframe-item',
                  },
                    h('strong', { className: 'tc-reframe-term' }, String(item?.label || '')),
                    item?.problem ? h('span', { className: 'tc-reframe-desc' }, String(item.problem)) : null,
                    item?.signal ? h('span', { className: 'tc-reframe-desc' }, String(item.signal)) : null)))));
              }
              if (terms.length > 0) {
                sections.push(h('div', { key: 'terms', className: 'tc-reframe-section' },
                  h('h4', { className: 'tc-reframe-section-title' }, text.reframeTerms),
                  h('ul', { className: 'tc-reframe-list' }, terms.map((item, index) => h('li', {
                    key: `term-${index}`,
                    className: 'tc-reframe-item',
                  },
                    h('strong', { className: 'tc-reframe-term' }, String(item?.term || '')),
                    item?.plain ? h('span', { className: 'tc-reframe-desc' }, String(item.plain)) : null,
                    item?.askFor ? h('span', { className: 'tc-reframe-desc' }, String(item.askFor)) : null,
                    typeof item?.sourceUrl === 'string' && item.sourceUrl
                      ? h('a', {
                          className: 'tc-reframe-source',
                          href: item.sourceUrl,
                          target: '_blank',
                          rel: 'noopener noreferrer',
                        }, text.reframeSource)
                      : null)))));
              }
              if (analogies.length > 0) {
                sections.push(h('div', { key: 'analogies', className: 'tc-reframe-section' },
                  h('h4', { className: 'tc-reframe-section-title' }, text.reframeAnalogies),
                  h('ul', { className: 'tc-reframe-list' }, analogies.map((item, index) => h('li', {
                    key: `analogy-${index}`,
                    className: 'tc-reframe-item',
                  },
                    h('strong', { className: 'tc-reframe-term' }, String(item?.field || '')),
                    item?.carries ? h('span', { className: 'tc-reframe-desc' }, String(item.carries)) : null,
                    item?.breaks ? h('span', { className: 'tc-reframe-desc' }, String(item.breaks)) : null)))));
              }
              if (blindSpots.length > 0) {
                sections.push(h('div', { key: 'blindSpots', className: 'tc-reframe-section' },
                  h('h4', { className: 'tc-reframe-section-title' }, text.reframeBlindSpots),
                  h('ul', { className: 'tc-reframe-list' }, blindSpots.map((spot, index) => h('li', {
                    key: `blindSpot-${index}`,
                    className: 'tc-reframe-item',
                  }, String(spot))))));
              }
              if (reframeResult.rewritten) {
                sections.push(h('div', { key: 'rewritten', className: 'tc-reframe-section tc-reframe-rewritten' },
                  h('h4', { className: 'tc-reframe-section-title' }, text.reframeRewritten),
                  h('p', { className: 'tc-reframe-rewritten-text' }, reframeResult.rewritten),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-primary tc-reframe-adopt',
                    disabled: clarifyBusy || creating,
                    onClick: () => adoptReframe(reframeResult.rewritten),
                  }, text.reframeAdopt)));
              }
            }
            reframeBlock = h('div', { className: 'tc-reframe-block' },
              h('button', {
                id: 'tc-reframe-button',
                type: 'button',
                className: 'tc-btn tc-btn-ghost',
                disabled: reframeLoading || clarifyBusy || creating,
                'aria-busy': reframeLoading ? 'true' : undefined,
                onClick: () => { void requestReframe(); },
              }, reframeLoading ? text.reframing : text.reframe),
              reframeError
                ? h('div', { className: 'tc-inline-error', role: 'alert' }, `${text.reframeFailed}：${reframeError}`)
                : null,
              reframeResult
                ? h('div', { className: 'tc-reframe-result', 'data-reframe-result': 'true' }, ...sections)
                : null);
          }

          let clarifyPanel = null;
          if (clarify) {
            if (clarify.stage === 'questions') {
              const items = Array.isArray(clarify.items) && clarify.items.length > 0
                ? clarify.items
                : normalizeClarifyItems({ questions: clarify.questions });
              const hasTyped = Object.values(clarifyAnswers).some(value => String(value || '').trim().length > 0)
                || Object.values(clarifyOtherAnswers).some(value => String(value || '').trim().length > 0)
                || clarifyAnswer.trim().length > 0;
              const hasRecommended = items.some(recommendedLabelFor);
              clarifyPanel = h('div', { className: 'tc-clarify', ref: clarifyRef },
                h('div', { className: 'tc-clarify-head' },
                  h('span', { className: 'tc-clarify-title' }, text.clarifyHeading),
                  h('span', { className: 'tc-label' }, roundText(clarify.round, clarify.autoRounds))),
                h('p', { className: 'tc-clarify-intro' }, text.clarifyIntro),
                research ? renderResearchBlock(research) : null,
                reframeBlock,
                h('ol', { className: 'tc-questions' }, items.map((item, itemIndex) => {
                  const selectedRaw = clarifyAnswers[item.id];
                  const selectedList = Array.isArray(selectedRaw) ? selectedRaw : (selectedRaw ? [String(selectedRaw)] : []);
                  const hasOptions = Array.isArray(item.options) && item.options.length > 0;
                  const recommendedLabel = recommendedLabelFor(item);
                  const itemAnswered = selectedList.length > 0 || Boolean(String(clarifyOtherAnswers[item.id] ?? '').trim());
                  const answerId = `tc-clarify-${hasOptions ? 'other' : 'free'}-${itemIndex}`;
                  return h('li', { key: item.id, className: 'tc-question-item' },
                    h('div', { className: 'tc-question-head' },
                      h('div', { className: 'tc-question-text' }, item.question),
                      h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-ghost tc-question-delete',
                        disabled: clarifyBusy || creating,
                        'aria-label': `${text.clarifyDeleteQuestion}：${item.question}`,
                        title: text.clarifyDeleteQuestion,
                        onClick: () => removeClarifyQuestion(item.id),
                      }, text.clarifyDeleteQuestion)),
                    item.why ? h('p', { className: 'tc-question-why' }, `${text.clarifyWhy}：${item.why}`) : null,
                    item.impact ? h('p', { className: 'tc-question-why tc-question-impact' }, `${text.clarifyImpact}：${item.impact}`) : null,
                    hasOptions
                      ? h('div', { className: 'tc-option-group' },
                          h('span', { className: 'tc-option-label' }, `${text.clarifyOptionsLabel} · ${lang === 'en' ? 'multi-select' : '可多选'}`),
                          h('div', {
                            className: 'tc-option-list',
                            role: 'group',
                            'aria-label': `${text.clarifyOptionsLabel}：${item.question}`,
                          }, item.options.map((option, index) => {
                            const recommended = item.recommended === index;
                            const selectedOption = selectedList.includes(option.label);
                            const optDetail = typeof option.detail === 'string' ? option.detail.trim() : '';
                            return h('button', {
                              key: `${item.id}-${index}`,
                              type: 'button',
                              className: `tc-option-btn${selectedOption ? ' tc-option-selected' : ''}`,
                              'aria-pressed': selectedOption ? 'true' : 'false',
                              ...(optDetail ? { 'aria-label': `${option.label}：${optDetail}` } : {}),
                              disabled: clarifyBusy || creating,
                              onClick: () => {
                                setClarifyAnswers(previous => {
                                  const cur = Array.isArray(previous[item.id])
                                    ? previous[item.id]
                                    : (previous[item.id] ? [String(previous[item.id])] : []);
                                  const next = cur.includes(option.label)
                                    ? cur.filter(label => label !== option.label)
                                    : [...cur, option.label];
                                  return { ...previous, [item.id]: next };
                                });
                                if (clarifyError) setClarifyError('');
                              },
                            },
                            h('span', { className: 'tc-option-copy' },
                              h('span', { className: 'tc-option-text' }, option.label),
                              // detail 缺失时不渲染占位节点，避免留下空白占位。
                              optDetail ? h('span', { className: 'tc-option-detail' }, optDetail) : null),
                            recommended
                              ? h('span', { className: 'tc-option-recommended' }, text.clarifyRecommended)
                              : null);
                          })),
                          item.recommendReason ? h('p', { className: 'tc-question-reason' }, `${text.clarifyRecommendReason}：${item.recommendReason}`) : null,
                          recommendedLabel && !itemAnswered
                            ? h('div', { className: 'tc-question-recommend-row' },
                                h('button', {
                                  type: 'button',
                                  className: 'tc-btn tc-btn-ghost tc-question-recommend',
                                  disabled: clarifyBusy || creating,
                                  'aria-label': `${text.clarifyUseRecommended}：${recommendedLabel}`,
                                  onClick: () => {
                                    setClarifyAnswers(previous => ({ ...previous, [item.id]: [recommendedLabel] }));
                                    if (clarifyError) setClarifyError('');
                                  },
                                }, text.clarifyUseRecommended))
                            : null)
                      : null,
                    h('div', { className: hasOptions ? 'tc-other-answer' : 'tc-free-answer' },
                      h('label', { className: 'tc-label', htmlFor: answerId },
                        hasOptions ? text.clarifyOtherLabel : text.clarifyFreeAnswerLabel),
                      h('textarea', {
                        id: answerId,
                        className: 'tc-textarea tc-other-input',
                        rows: 2,
                        value: String(clarifyOtherAnswers[item.id] ?? ''),
                        placeholder: hasOptions ? text.clarifyOtherPlaceholder : text.clarifyFreeAnswerPlaceholder,
                        disabled: clarifyBusy || creating,
                        onChange: event => {
                          const value = event.target.value;
                          setClarifyOtherAnswers(previous => ({ ...previous, [item.id]: value }));
                          if (clarifyError) setClarifyError('');
                        },
                      })));
                })),
                items.length === 0
                  ? h('p', { className: 'tc-clarify-empty', role: 'status' }, text.clarifyNoQuestions)
                  : null,
                h('div', { className: 'tc-field' },
                  h('label', { className: 'tc-label', htmlFor: 'tc-clarify-answer' }, text.clarifyAnswerLabel),
                  h('textarea', {
                    id: 'tc-clarify-answer',
                    className: 'tc-textarea',
                    rows: 3,
                    value: clarifyAnswer,
                    placeholder: text.clarifyAnswerPlaceholder,
                    disabled: clarifyBusy || creating,
                    onChange: event => {
                      setClarifyAnswer(event.target.value);
                      if (clarifyError) setClarifyError('');
                    },
                  })),
                clarifyError ? h('div', { className: 'tc-inline-error', role: 'alert' }, clarifyError) : null,
                h('div', { className: 'tc-clarify-actions' },
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost',
                    disabled: clarifyBusy || creating,
                    onClick: cancelClarify,
                  }, text.clarifyCancel),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost',
                    disabled: clarifyBusy || creating,
                    onClick: () => { void submitClarifyAnswer({ recommendedOnly: true, forceFinalize: true }); },
                  }, items.length === 0 ? text.clarifyGenerateFinal : text.clarifySkipRecommended),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost',
                    disabled: clarifyBusy || creating || !hasRecommended,
                    onClick: () => { void submitClarifyAnswer({ recommendedOnly: true }); },
                  }, text.clarifyContinueRecommended),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-primary',
                    disabled: clarifyBusy || creating || !hasTyped,
                    'aria-busy': clarifyBusy ? 'true' : undefined,
                    onClick: () => { void submitClarifyAnswer(); },
                  }, clarifyBusy ? text.clarifySubmitting : text.clarifySubmit)));
            } else {
              clarifyPanel = h('div', { className: 'tc-clarify', ref: clarifyRef },
                h('div', { className: 'tc-clarify-head' },
                  h('span', { className: 'tc-clarify-title' }, text.clarifyReviewHeading)),
                h('p', { className: 'tc-clarify-intro' }, text.clarifyReviewIntro),
                clarify.skipped
                  ? h('p', { className: 'tc-inline-note' }, `${text.clarifySkipped}${clarify.note ? `（${clarify.note.slice(0, 160)}）` : ''}`)
                  : null,
                (clarify.summary && !clarify.skipped && !clarify.previousExclusions
                  && ![clarify.refinedRequirement, clarify.intent.goal, clarify.intent.problem, clarify.intent.deliverable].includes(clarify.summary.trim()))
                  ? h('p', { className: 'tc-clarify-intro' }, clarify.summary)
                  : null,
                reframeBlock,
                !clarify.previousExclusions ? renderIntentCard(clarify.intent, clarify.assumptions, research) : null,
                renderSkillPicker(),
                renderDirectivePicker(),
                h('div', { className: 'tc-field' },
                  h('label', { className: 'tc-label', htmlFor: 'tc-clarified-input' }, text.clarifyReviewLabel),
                  h('textarea', {
                    id: 'tc-clarified-input',
                    className: 'tc-textarea',
                    rows: 5,
                    value: clarify.refinedRequirement,
                    disabled: creating || clarifyBusy,
                    onChange: event => editReviewRequirement(event.target.value),
                  }),
                  clarify.previousExclusions?.length > 0
                    ? h('fieldset', { className: 'tc-field', disabled: creating || clarifyBusy },
                        h('legend', { className: 'tc-label' }, lang === 'en'
                          ? 'The requirement changed. Select any previous exclusions that still apply.'
                          : '需求已修改，原有排除项已取消。请勾选仍然适用的条目。'),
                        ...[...new Set(clarify.previousExclusions)].map(item => h('label', { className: 'tc-switch', key: item },
                          h('input', {
                            type: 'checkbox',
                            checked: clarify.intent.notDoing.includes(item),
                            onChange: event => {
                              const checked = event.target.checked;
                              setClarify(previous => {
                                if (previous?.stage !== 'review') return previous;
                                const rest = previous.intent.notDoing.filter(value => value !== item);
                                return { ...previous, intent: { ...previous.intent, notDoing: checked ? [...rest, item] : rest } };
                              });
                            },
                          }), item)))
                    : null,
                  h('div', {
                    className: 'tc-muted tc-prompt-preview-meta',
                    'data-prompt-token-preview': 'true',
                    title: text.promptTokenPreviewHint,
                  }, promptPreview && typeof promptPreview.count === 'number'
                    ? fillTemplate(promptPreview.approx ? text.promptTokenPreviewApprox : text.promptTokenPreview, { count: promptPreview.count })
                    : fillTemplate(text.promptTokenPreview, { count: '—' })),
                  promptPreview && typeof promptPreview.preview === 'string'
                    ? h('details', { className: 'tc-prompt' },
                        h('summary', null, text.promptPreviewToggle),
                        h('pre', null, promptPreview.preview),
                        promptPreview.truncated ? h('div', { className: 'tc-muted' }, text.promptPreviewTruncated) : null)
                    : null),
                clarifyError ? h('div', { className: 'tc-inline-error', role: 'alert' }, clarifyError) : null,
                h('div', { className: 'tc-clarify-actions' },
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost',
                    disabled: clarifyBusy || creating,
                    onClick: cancelClarify,
                  }, text.clarifyCancel),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-primary',
                    disabled: clarifyBusy || creating || mediaPending || !String(clarify.refinedRequirement || '').trim(),
                    'aria-busy': creating ? 'true' : undefined,
                    onClick: () => { void confirmClarify(); },
                  }, creating ? text.creating : text.clarifyConfirm)));
            }
          }

          const existingBusy = Boolean(importingId) || existingLoading;
          const existingPageInfo = fillTemplate(text.existingPageInfo, {
            page: existingPage,
            totalPages: existingTotalPages,
            total: existingTotal,
          });
          const existingEmptyText = existingAppliedQuery ? text.existingSearchEmpty : text.existingEmpty;
          const existingPanel = h('section', {
            className: `tc-existing${existingOpen ? '' : ' tc-panel-collapsed'}`,
            'aria-label': text.existingHeading,
          },
            h('div', { className: 'tc-compose-head' },
              h('div', { className: 'tc-compose-heading' },
                h('h2', { className: 'tc-compose-title' }, text.existingHeading),
                h('span', { className: 'tc-compose-hint' }, fillTemplate(text.existingHint, { pageSize: settings.existingPageSize }))),
              h('button', {
                type: 'button',
                className: 'tc-btn tc-btn-ghost tc-panel-toggle',
                'aria-expanded': existingOpen ? 'true' : 'false',
                'aria-controls': 'tc-existing-body',
                'aria-label': existingOpen ? text.existingHideAria : text.existingShowAria,
                disabled: Boolean(importingId),
                onClick: () => setExistingOpen(open => !open),
              }, existingOpen ? text.existingHide : text.existingShow)),
            existingOpen
              ? h('div', { id: 'tc-existing-body', className: 'tc-existing-body' },
                  h('div', { className: 'tc-existing-search-row' },
                    h('input', {
                      id: 'tc-existing-search',
                      type: 'search',
                      className: 'tc-input tc-existing-search',
                      value: existingQueryInput,
                      maxLength: 100,
                      autoComplete: 'off',
                      placeholder: text.existingSearchPlaceholder,
                      'aria-label': text.existingSearchLabel,
                      onChange: event => setExistingQueryInput(event.target.value),
                    }),
                    existingQueryInput.length > 0
                      ? h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-ghost',
                          onClick: () => setExistingQueryInput(''),
                        }, text.existingSearchClear)
                      : null),
                  existingError
                    ? h('div', { className: 'tc-inline-error', role: 'alert' }, `${text.existingFailed}：${existingError}`)
                    : null,
                  existingLoading && existingSessions.length === 0
                    ? h('p', { className: 'tc-existing-loading' }, text.existingLoading)
                    : existingSessions.length === 0
                      ? (existingError ? null : h('p', { className: 'tc-existing-loading' }, existingEmptyText))
                      : existingSessions.map(session => {
                          const metaParts = [];
                          if (session.running === true || session.phase === 'running') metaParts.push(text.existingRunning);
                          else if (session.live === true) metaParts.push(text.existingLive);
                          if (session.cwd) metaParts.push(session.cwd);
                          return h('div', { key: session.sessionId, className: 'tc-session-row' },
                            h('div', { className: 'tc-session-row-main' },
                              h('span', {
                                className: 'tc-session-title',
                                title: session.title || session.sessionId,
                              }, session.title || `${text.existingNoTitle} ${String(session.sessionId).slice(0, 8)}`),
                              metaParts.length > 0
                                ? h('span', { className: 'tc-session-meta', title: metaParts.join(' · ') }, metaParts.join(' · '))
                                : null),
                            h('button', {
                              type: 'button',
                              className: 'tc-btn tc-btn-ghost',
                              disabled: existingBusy,
                              onClick: () => { void importExistingSession(session); },
                            }, importingId === session.sessionId ? text.existingImporting : text.existingImport));
                        }),
                  existingTotal > 0 && existingSessions.length > 0
                    ? h('nav', { className: 'tc-existing-pager', 'aria-label': text.existingPagerLabel },
                        h('span', { className: 'tc-existing-page-info', 'aria-live': 'polite' },
                          existingLoading ? text.existingLoading : existingPageInfo),
                        h('div', { className: 'tc-existing-pager-actions' },
                          h('button', {
                            type: 'button',
                            className: 'tc-btn tc-btn-ghost',
                            disabled: existingBusy || existingPage <= 1,
                            onClick: () => {
                              const target = Math.max(1, existingPage - 1);
                              if (target !== existingPage) void loadExistingSessions({ page: target, query: existingAppliedQuery });
                            },
                          }, text.existingPagePrev),
                          h('button', {
                            type: 'button',
                            className: 'tc-btn tc-btn-ghost',
                            disabled: existingBusy || existingPage >= existingTotalPages,
                            onClick: () => {
                              const target = Math.min(existingTotalPages, existingPage + 1);
                              if (target !== existingPage) void loadExistingSessions({ page: target, query: existingAppliedQuery });
                            },
                          }, text.existingPageNext)))
                    : null)
              : null);

          const settingsFieldDisabled = settingsSaving || (settingsLoaded && !settingsWritable);
          const modelSelectDisabled = settingsFieldDisabled || !modelCatalogReady;
          const settingsSaveDisabled = settingsFieldDisabled || !settingsWritable;
          const toggleSettingField = (key, label, hint) => h('label', {
            className: 'tc-setting-toggle',
            htmlFor: `tc-setting-${key}`,
          },
            h('input', {
              id: `tc-setting-${key}`,
              type: 'checkbox',
              checked: settingsForm[key] === true,
              disabled: settingsFieldDisabled,
              onChange: event => setSettingsField(key, event.target.checked),
            }),
            h('span', { className: 'tc-setting-toggle-copy' },
              h('span', { className: 'tc-setting-toggle-label' }, label),
              h('span', { className: 'tc-setting-hint' }, hint)));
          const numberSettingField = (key, label, min, max) => h('div', { className: 'tc-setting' },
            h('label', { className: 'tc-label', htmlFor: `tc-setting-${key}` }, label),
            h('input', {
              id: `tc-setting-${key}`,
              className: 'tc-input',
              type: 'number',
              min,
              max,
              step: 1,
              inputMode: 'numeric',
              value: settingsForm[key],
              disabled: settingsFieldDisabled,
              onChange: event => setSettingsField(key, event.target.value),
            }));
          const textSettingField = (key, label, hint, options = {}) => h('div', { className: 'tc-setting' },
            h('label', { className: 'tc-label', htmlFor: `tc-setting-${key}` }, label),
            h('input', {
              id: `tc-setting-${key}`,
              className: 'tc-input',
              type: options.type || 'text',
              value: settingsForm[key] || '',
              placeholder: options.placeholder,
              disabled: settingsFieldDisabled,
              autoComplete: 'off',
              spellCheck: false,
              onChange: event => setSettingsField(key, event.target.value),
            }),
            hint ? h('span', { className: 'tc-setting-hint' }, hint) : null);

          const providerTitle = provider => (
            provider.name && provider.name !== provider.id ? `${provider.name} (${provider.id})` : provider.id
          );
          const modelTitle = model => (
            model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id
          );
          const catalogProviders = modelCatalog.providers.filter(provider => provider.models.length > 0);
          const findCatalogModel = (providerId, modelId) => {
            const provider = modelCatalog.providers.find(item => item.id === providerId);
            if (!provider) return null;
            const model = provider.models.find(item => item.id === modelId);
            return model ? { provider, model } : null;
          };
          const defaultModel = modelCatalog.defaultRoute
            ? findCatalogModel(modelCatalog.defaultRoute.provider, modelCatalog.defaultRoute.model)
            : null;
          const launchDefaultRouteLabel = modelCatalog.defaultRoute
            ? fillTemplate(text.launchModelDefaultCurrent, {
                route: defaultModel
                  ? `${providerTitle(defaultModel.provider)} · ${modelTitle(defaultModel.model)}`
                  : `${modelCatalog.defaultRoute.provider} / ${modelCatalog.defaultRoute.model}`,
              })
            : text.launchModelDefaultUnavailable;
          const sessionModel = modelCatalog.sessionRoute
            ? findCatalogModel(modelCatalog.sessionRoute.provider, modelCatalog.sessionRoute.model)
            : null;
          const sessionRouteLabel = modelCatalog.sessionRoute
            ? fillTemplate(text.settingModelDefaultCurrent, {
                route: sessionModel
                  ? `${providerTitle(sessionModel.provider)} · ${modelTitle(sessionModel.model)}`
                  : `${modelCatalog.sessionRoute.provider} / ${modelCatalog.sessionRoute.model}`,
              })
            : text.settingModelDefaultUnavailable;
          /** 构造一个按用途独立的模型下拉；选项来自同一模型目录，选中值写回对应字段对。 */
          const buildModelSelectField = ({ id, label, hint, providerKey, modelKey }) => {
            const providerId = settingsForm[providerKey];
            const modelId = settingsForm[modelKey];
            const selectedValue = providerId && modelId ? encodeModelRoute(providerId, modelId) : '';
            let missingOption = null;
            if (selectedValue && !findCatalogModel(providerId, modelId)) {
              const provider = modelCatalog.providers.find(item => item.id === providerId);
              const route = `${provider ? providerTitle(provider) : providerId} · ${modelId}`;
              missingOption = h('option', { value: selectedValue },
                fillTemplate(text.settingModelUnavailableOption, { route }));
            }
            return h('div', { className: 'tc-setting' },
              h('label', { className: 'tc-label', htmlFor: id }, label),
              wrappedSelect({
                id,
                className: 'tc-input tc-settings-select',
                value: selectedValue,
                disabled: modelSelectDisabled,
                title: !modelCatalogReady ? text.settingModelCatalogLoading : undefined,
                onChange: event => selectModelRoute(providerKey, modelKey, event.target.value),
              },
                h('option', { value: '' }, sessionRouteLabel),
                missingOption,
                catalogProviders.map(provider => h('optgroup', {
                  key: provider.id,
                  label: providerTitle(provider),
                }, provider.models.map(model => h('option', {
                  key: `${provider.id}/${model.id}`,
                  value: encodeModelRoute(provider.id, model.id),
                }, modelTitle(model)))))),
              h('span', { className: 'tc-setting-hint' }, hint));
          };
          const clarifyModelField = buildModelSelectField({
            id: 'tc-setting-model',
            label: text.settingModelLabel,
            hint: text.settingModelHint,
            providerKey: 'modelProvider',
            modelKey: 'modelName',
          });
          const judgeModelField = buildModelSelectField({
            id: 'tc-setting-judge-model',
            label: text.settingJudgeModelLabel,
            hint: text.settingJudgeModelHint,
            providerKey: 'judgeModelProvider',
            modelKey: 'judgeModelName',
          });
          const modelCatalogNotes = [
            catalogProviders.length === 0
              ? h('span', { key: 'no-options', className: 'tc-setting-hint' }, text.settingModelNoOptions)
              : null,
            modelCatalog.errors.length > 0
              ? h('span', { key: 'errors', className: 'tc-inline-note' },
                  `${text.settingModelCatalogError}${modelCatalog.errors.map(item => `${item.provider}：${item.message}`).join('；')}`)
              : null,
          ];
          const entryLocationField = h('div', { className: 'tc-setting' },
            h('label', { className: 'tc-label', htmlFor: 'tc-setting-entryLocation' }, text.settingEntryLocation),
            wrappedSelect({
              id: 'tc-setting-entryLocation',
              className: 'tc-input tc-settings-select',
              value: settingsForm.entryLocation,
              disabled: settingsFieldDisabled,
              onChange: event => setSettingsField('entryLocation', event.target.value),
            },
              h('option', { value: 'both' }, text.settingEntryBoth),
              h('option', { value: 'sidebar' }, text.settingEntrySidebar),
              h('option', { value: 'settings' }, text.settingEntrySettings)),
            h('span', { className: 'tc-setting-hint' }, text.settingEntryLocationHint));

          const floatCardField = h('label', {
            className: 'tc-setting-toggle',
            htmlFor: 'tc-setting-floatCardEnabled',
          },
            h('input', {
              id: 'tc-setting-floatCardEnabled',
              type: 'checkbox',
              checked: settingsForm.floatCardEnabled !== false,
              disabled: settingsFieldDisabled,
              onChange: event => setSettingsField('floatCardEnabled', event.target.checked),
            }),
            h('span', { className: 'tc-setting-toggle-copy' },
              h('span', { className: 'tc-setting-toggle-label' }, text.settingFloatCardEnabled),
              h('span', { className: 'tc-setting-hint' }, text.settingFloatCardEnabledHint)));

          const selectSettingField = (key, label, options, hint) => h('div', { className: 'tc-setting' },
            h('label', { className: 'tc-label', htmlFor: `tc-setting-${key}` }, label),
            wrappedSelect({
              id: `tc-setting-${key}`,
              className: 'tc-input tc-settings-select',
              value: settingsForm[key],
              disabled: settingsFieldDisabled,
              onChange: event => setSettingsField(key, event.target.value),
            }, options),
            hint ? h('span', { className: 'tc-setting-hint' }, hint) : null);

          const defaultAgentId = (launchCatalog.agentPresets.find(preset => preset.isDefault) || {}).id || '';
          const defaultAgentLabel = agentPresetLabel(launchCatalog, defaultAgentId, lang);
          const defaultPermissionId = launchCatalog.permissionDefaultPreset;
          const defaultPermissionLabel = permissionPresetLabel(launchCatalog, defaultPermissionId, lang);
          const currentWorkspaceTitle = workspaceLabel(launchCatalog, launchCatalog.current?.workspaceId, lang);
          const withCurrent = (label, current) => (current ? `${label} · ${current}` : label);
          const settingAgentOptions = [
            h('option', { key: 'default', value: '' }, withCurrent(text.settingFollowDefault, defaultAgentLabel)),
            ...launchCatalog.agentPresets.map(preset =>
              h('option', { key: preset.id, value: preset.id }, agentPresetLabel(launchCatalog, preset.id, lang))),
          ];
          if (settingsForm.defaultAgentPreset && !launchCatalog.agentPresets.some(preset => preset.id === settingsForm.defaultAgentPreset)) {
            settingAgentOptions.push(h('option', { key: `missing-${settingsForm.defaultAgentPreset}`, value: settingsForm.defaultAgentPreset },
              withCurrent(fillTemplate(text.launchModeUnknown, { id: settingsForm.defaultAgentPreset }), text.launchPresetUnavailable)));
          }
          const settingPermissionOptions = [
            h('option', { key: 'default', value: '' }, withCurrent(text.settingFollowDefault, defaultPermissionLabel)),
            ...launchCatalog.permissionPresets.map(option =>
              h('option', { key: option.value, value: option.value }, permissionPresetLabel(launchCatalog, option.value, lang))),
          ];
          if (settingsForm.defaultPermissionPreset
            && !launchCatalog.permissionPresets.some(option => option.value === settingsForm.defaultPermissionPreset)) {
            settingPermissionOptions.push(h('option', { key: `missing-${settingsForm.defaultPermissionPreset}`, value: settingsForm.defaultPermissionPreset },
              withCurrent(fillTemplate(text.launchPermissionUnknown, { id: settingsForm.defaultPermissionPreset }), text.launchPresetUnavailable)));
          }
          const settingWorkspaceOptions = [
            h('option', { key: 'auto', value: 'auto' }, withCurrent(text.launchWorkspaceAuto, currentWorkspaceTitle)),
            h('option', { key: 'none', value: 'none' }, text.launchWorkspaceNone),
            ...launchCatalog.workspaces.map(workspace =>
              h('option', { key: workspace.id, value: workspace.id }, workspace.title)),
          ];
          if (settingsForm.defaultWorkspaceId !== 'auto' && settingsForm.defaultWorkspaceId !== 'none'
            && !launchCatalog.workspaces.some(workspace => workspace.id === settingsForm.defaultWorkspaceId)) {
            settingWorkspaceOptions.push(h('option', { key: `missing-${settingsForm.defaultWorkspaceId}`, value: settingsForm.defaultWorkspaceId },
              withCurrent(fillTemplate(text.launchWorkspaceUnknown, { id: settingsForm.defaultWorkspaceId }), text.launchPresetUnavailable)));
          }
          const settingResearchProviderOptions = [
            h('option', { key: 'default', value: '' }, text.settingResearchProviderDefault),
            ...webSearchProviders.map(provider => h('option', { key: provider.id, value: provider.id },
              provider.title && provider.title !== provider.id ? `${provider.title} (${provider.id})` : provider.id)),
          ];
          if (settingsForm.researchSearchProvider
            && !webSearchProviders.some(provider => provider.id === settingsForm.researchSearchProvider)) {
            settingResearchProviderOptions.push(h('option', {
              key: `missing-${settingsForm.researchSearchProvider}`,
              value: settingsForm.researchSearchProvider,
            }, fillTemplate(text.settingResearchProviderUnknown, { id: settingsForm.researchSearchProvider })));
          }

          let settingsPanel = null;
          if (settingsOpen) {
            settingsPanel = h('section', {
              id: 'tc-settings-panel',
              className: 'tc-settings',
              'aria-label': text.settingsTitle,
            },
              h('div', { className: 'tc-compose-head' },
                h('h2', { className: 'tc-compose-title' }, text.settingsTitle),
                h('span', { className: 'tc-compose-hint' }, text.settingsIntro)),
              settingsLoading
                ? h('p', { className: 'tc-existing-loading', role: 'status' }, settingsLoaded ? text.settingsRefreshing : text.settingsLoading)
                : null,
              settingsLoadError
                ? h('div', { className: 'tc-inline-error tc-settings-error-row', role: 'alert' },
                    h('span', null, `${text.settingsLoadFailed}：${settingsLoadError}`),
                    h('button', {
                      type: 'button',
                      className: 'tc-btn tc-btn-ghost',
                      onClick: () => {
                        void loadSettings({ refresh: true, applyCatalog: false });
                        void loadModelCatalog({ refresh: true });
                      },
                    }, text.retry))
                : null,
              h('form', {
                className: 'tc-settings-form',
                onSubmit: saveSettings,
                noValidate: true,
                'aria-describedby': settingsFormError ? 'tc-settings-error' : undefined,
              },
                settingsLoaded && !settingsWritable
                  ? h('p', { className: 'tc-inline-note', role: 'status' }, settingsUnavailable || text.settingsUnavailable)
                  : null,
                h('div', { className: 'tc-settings-advanced-bar' },
                  h('button', {
                    type: 'button',
                    id: 'tc-settings-advanced-toggle',
                    className: 'tc-btn tc-btn-ghost',
                    'aria-expanded': showAdvancedSettings ? 'true' : 'false',
                    onClick: () => setShowAdvancedSettings(previous => !previous),
                  }, showAdvancedSettings ? text.settingHideAdvanced : text.settingShowAdvanced),
                  h('span', { className: 'tc-setting-hint' }, text.settingAdvancedHint)),
                h('fieldset', { className: 'tc-settings-group' },
                  h('legend', { className: 'tc-settings-legend' }, text.settingsSectionUi),
                  selectSettingField('uiLanguage', text.settingUiLanguage, [
                    h('option', { key: 'auto', value: 'auto' }, text.uiLanguageAuto),
                    h('option', { key: 'zh', value: 'zh' }, '中文'),
                    h('option', { key: 'en', value: 'en' }, 'English'),
                  ], text.settingUiLanguageHint),
                  entryLocationField,
                  floatCardField,
                  toggleSettingField('inputPredictionEnabled', text.settingInputPrediction, text.settingInputPredictionHint)),
                h('fieldset', { className: 'tc-settings-group' },
                  h('legend', { className: 'tc-settings-legend' }, text.settingsSectionClarify),
                  toggleSettingField('clarifyEnabled', text.settingClarifyEnabled, text.settingClarifyEnabledHint),
                  selectSettingField('clarifyMode', text.settingClarifyMode, [
                    h('option', { key: 'light', value: 'light' }, text.clarifyModeLight),
                    h('option', { key: 'thorough', value: 'thorough' }, text.clarifyModeThorough),
                  ], text.settingClarifyModeHint),
                  settingsForm.clarifyMode === 'light'
                    ? h('span', { className: 'tc-setting-hint' }, text.settingClarifyLightHint)
                    : null,
                  ...(showAdvancedSettings
                    ? [
                        ...(settingsForm.clarifyMode === 'thorough'
                          ? [
                              toggleSettingField('clarifyAutoRounds', text.settingClarifyAutoRounds, text.settingClarifyAutoRoundsHint),
                              h('div', { className: 'tc-settings-grid' },
                                numberSettingField('clarifyMaxRounds', text.settingClarifyRounds, 1, 15),
                                numberSettingField('clarifyMaxQuestions', text.settingClarifyQuestions, 1, 12)),
                            ]
                          : []),
                        numberSettingField('skillRecommendationCount', text.settingSkillRecommendationCount, 1, 50),
                        h('span', { className: 'tc-setting-hint' }, text.settingSkillRecommendationCountHint),
                      ]
                    : [])),
                h('fieldset', { className: 'tc-settings-group' },
                  h('legend', { className: 'tc-settings-legend' }, text.settingsSectionModel),
                  !modelCatalogReady
                    ? h('p', { className: 'tc-setting-hint', role: 'status' }, text.settingModelCatalogLoading)
                    : null,
                  clarifyModelField,
                  judgeModelField,
                  modelCatalogNotes,
                  ...(showAdvancedSettings
                    ? [
                        h('div', { className: 'tc-setting' },
                          h('span', { className: 'tc-settings-legend' }, text.settingVisionLabel),
                          h('span', { className: 'tc-setting-hint' }, text.settingVisionHint)),
                        textSettingField('visionBaseUrl', text.settingVisionBaseUrl, text.settingVisionBaseUrlHint, { placeholder: 'http://127.0.0.1:11434/v1' }),
                        textSettingField('visionModel', text.settingVisionModel, text.settingVisionModelHint, { placeholder: 'qwen3.5:4b' }),
                        textSettingField('visionApiKey', text.settingVisionApiKey, text.settingVisionApiKeyHint, { type: 'password', placeholder: 'ollama' }),
                      ]
                    : [])),
                ...(showAdvancedSettings
                  ? [h('fieldset', { className: 'tc-settings-group' },
                      h('legend', { className: 'tc-settings-legend' }, text.settingsSectionLaunch),
                      h('span', { className: 'tc-setting-hint' }, text.settingLaunchHint),
                      h('div', { className: 'tc-settings-grid tc-settings-grid-3' },
                        selectSettingField('defaultWorkspaceId', text.settingDefaultWorkspaceId, settingWorkspaceOptions),
                        selectSettingField('defaultAgentPreset', text.settingDefaultAgentPreset, settingAgentOptions),
                        selectSettingField('defaultPermissionPreset', text.settingDefaultPermissionPreset, settingPermissionOptions)),
                      launchError ? h('span', { className: 'tc-inline-note' }, launchError) : null)]
                  : []),
                h('fieldset', { className: 'tc-settings-group' },
                  h('legend', { className: 'tc-settings-legend' }, text.settingsSectionPerceive),
                  toggleSettingField('autoJudgeEnabled', text.settingAutoJudge, text.settingAutoJudgeHint),
                  h('div', { className: 'tc-env-check' },
                    h('button', {
                      type: 'button',
                      id: 'tc-env-check-btn',
                      className: 'tc-btn tc-btn-ghost',
                      disabled: envCheckBusy,
                      'aria-busy': envCheckBusy ? 'true' : undefined,
                      onClick: () => { void runEnvironmentCheck(); },
                    }, envCheckBusy ? text.envCheckRunning : text.envCheckButton),
                    envCheckError
                      ? h('p', { className: 'tc-inline-error tc-env-error', role: 'alert' },
                          `${text.envCheckFailed}${envCheckError ? `：${envCheckError}` : ''}`)
                      : null,
                    envCheckResult
                      ? h('ul', { className: 'tc-env-list' },
                          [
                            ['python', text.envCheckPython],
                            ['ffmpeg', text.envCheckFfmpeg],
                            ['whisper', text.envCheckWhisper],
                            ['vision', text.envCheckVision],
                          ].map(([key, label]) => {
                            const entry = envCheckResult[key] && typeof envCheckResult[key] === 'object'
                              ? envCheckResult[key]
                              : {};
                            const ok = entry.ok === true;
                            return h('li', { key, className: 'tc-env-row', 'data-env-item': key },
                              h('span', { className: 'tc-env-mark', 'aria-hidden': 'true' }, ok ? '✓' : '✗'),
                              h('span', { className: 'tc-env-copy' },
                                h('span', { className: 'tc-env-label' }, label),
                                entry.detail
                                  ? h('span', { className: 'tc-env-detail' }, `：${String(entry.detail)}`)
                                  : null));
                          }))
                      : null),
                  ...(showAdvancedSettings
                    ? [
                        toggleSettingField('researchEnabled', text.settingResearchEnabled, text.settingResearchEnabledHint),
                        h('div', { className: 'tc-settings-grid' },
                          numberSettingField('researchMaxQueries', text.settingResearchMaxQueries, 1, 5),
                          numberSettingField('researchMaxSources', text.settingResearchMaxSources, 1, 10)),
                        h('div', { className: 'tc-settings-grid' },
                          numberSettingField('researchMaxRounds', text.settingResearchMaxRounds, 1, 4),
                          numberSettingField('maxConcurrentJobs', text.settingMaxConcurrentJobs, 1, 12)),
                        h('span', { className: 'tc-setting-hint' }, `${text.settingResearchMaxRoundsHint}。${text.settingMaxConcurrentJobsHint}`),
                        selectSettingField('researchSearchProvider', text.settingResearchProvider, settingResearchProviderOptions, text.settingResearchProviderHint),
                        h('span', { className: 'tc-settings-legend' }, text.sttEngineLabel),
                        selectSettingField('sttEngine', text.sttEngineLabel, [
                          h('option', { key: 'auto', value: 'auto' }, text.sttEngineAuto),
                          h('option', { key: 'host', value: 'host' }, text.sttEngineHost),
                          h('option', { key: 'local-whisper', value: 'local-whisper' }, text.sttEngineLocal),
                          h('option', { key: 'external-command', value: 'external-command' }, text.sttEngineExternal),
                        ], settings.sttEngine === 'host' ? text.sttEngineHost : text.sttHostMissingNote),
                        h('div', { className: 'tc-settings-grid' },
                          h('div', { className: 'tc-setting' },
                            h('label', { className: 'tc-label', htmlFor: 'tc-setting-sttCommand' }, text.settingSttCommand),
                            h('input', { id: 'tc-setting-sttCommand', className: 'tc-input', type: 'text', value: settingsForm.sttCommand || '', disabled: settingsFieldDisabled, onChange: e => setSettingsField('sttCommand', e.target.value) })),
                          numberSettingField('sttTimeoutMs', text.settingSttTimeoutMs, 5000, 600000)),
                        h('div', { className: 'tc-settings-grid' },
                          h('div', { className: 'tc-setting' },
                            h('label', { className: 'tc-label', htmlFor: 'tc-setting-sttPythonPath' }, text.settingSttPythonPath),
                            h('input', { id: 'tc-setting-sttPythonPath', className: 'tc-input', type: 'text', value: settingsForm.sttPythonPath || '', disabled: settingsFieldDisabled, onChange: e => setSettingsField('sttPythonPath', e.target.value) })),
                          h('div', { className: 'tc-setting' },
                            h('label', { className: 'tc-label', htmlFor: 'tc-setting-sttModelDir' }, text.settingSttModelDir),
                            h('input', { id: 'tc-setting-sttModelDir', className: 'tc-input', type: 'text', value: settingsForm.sttModelDir || '', disabled: settingsFieldDisabled, onChange: e => setSettingsField('sttModelDir', e.target.value) }))),
                        h('div', { className: 'tc-settings-grid' },
                          numberSettingField('attachmentMaxFileMB', text.settingAttachmentMaxFileMB, 1, 500),
                          numberSettingField('attachmentMaxTotalMB', text.settingAttachmentMaxTotalMB, 5, 2000)),
                        h('div', { className: 'tc-settings-grid' },
                          numberSettingField('attachmentMaxSingleChars', text.settingAttachmentMaxSingleChars, 6000, 100000),
                          numberSettingField('attachmentContextChars', text.settingAttachmentContextChars, 2000, 100000)),
                        h('div', { className: 'tc-settings-grid' },
                          numberSettingField('existingPageSize', text.settingPageSize, 1, 50),
                          numberSettingField('pollIntervalMs', text.settingPollMs, 1000, 60000),
                          numberSettingField('modelTimeoutMs', text.settingTimeoutMs, 5000, 300000)),
                      ]
                    : [])),
                ...(showAdvancedSettings
                  ? [h('fieldset', { className: 'tc-settings-group' },
                      h('legend', { className: 'tc-settings-legend' }, text.settingsSectionGeneral),
                      toggleSettingField('defaultStartNewSession', text.settingDefaultStart, text.settingDefaultStartHint),
                      h('div', { className: 'tc-setting' },
                        h('label', { className: 'tc-label', htmlFor: 'tc-setting-dataFile' }, text.settingDataFile),
                        h('input', {
                          id: 'tc-setting-dataFile',
                          className: 'tc-input',
                          type: 'text',
                          value: settingsForm.dataFile,
                          placeholder: text.settingDataFilePlaceholder,
                          disabled: settingsFieldDisabled,
                          autoComplete: 'off',
                          spellCheck: false,
                          onChange: event => setSettingsField('dataFile', event.target.value),
                        }),
                        h('span', { className: 'tc-setting-hint' }, text.settingDataFileHint)))]
                  : []),
                settingsResetNote
                  ? h('p', { className: 'tc-inline-note', role: 'status' }, text.settingsResetNote)
                  : null,
                settingsFormError
                  ? h('div', { id: 'tc-settings-error', className: 'tc-inline-error', role: 'alert' }, settingsFormError)
                  : null,
                !modelCatalogReady
                  ? h('p', { className: 'tc-setting-hint', role: 'status' }, text.settingModelCatalogLoadingHint)
                  : null,
                h('div', { className: 'tc-settings-actions' },
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost',
                    disabled: settingsSaving || !settingsWritable,
                    onClick: resetSettingsForm,
                  }, text.settingsReset),
                  h('span', { className: 'tc-spacer' }),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost',
                    disabled: settingsSaving,
                    onClick: toggleSettings,
                  }, text.settingsCancel),
                  h('button', {
                    type: 'submit',
                    className: 'tc-btn tc-btn-primary',
                    disabled: settingsSaveDisabled,
                    'aria-busy': settingsSaving ? 'true' : undefined,
                  }, settingsSaving ? text.settingsSaving : text.settingsSave))));
          }

          const isDeletedCard = card => typeof card.deletedAt === 'number';
          const activeCards = cards.filter(card => !isDeletedCard(card) && card.archived !== true);
          const archivedCards = cards.filter(card => !isDeletedCard(card) && card.archived === true);
          const deletedCards = cards.filter(isDeletedCard);
          const doneCount = activeCards.filter(card => card.completed === true).length;
          const pendingCount = activeCards.filter(card => card.completed !== true && card.machineVerified === true).length;
          const reworkCount = activeCards.filter(card => card.completed !== true && card.machineVerified !== true && Number(card.rejectedCount) > 0).length;
          const doingCount = activeCards.length - doneCount - pendingCount - reworkCount;
          const progressPercent = activeCards.length > 0 ? Math.round((doneCount / activeCards.length) * 100) : 0;
          // 复盘：基于未归档、未删除卡片；仅界面展示，不参与筛选/进度条逻辑。
          const doneCards = activeCards.filter(card => card.completed === true);
          const retroDone = doneCards.length;
          const retroFirstPass = doneCards.filter(card => (Number(card.rejectedCount) || 0) === 0).length;
          const retroRate = retroDone > 0 ? Math.round((retroFirstPass / retroDone) * 100) : null;
          const retroReworkSum = doneCards.reduce((sum, card) => sum + (Number(card.rejectedCount) || 0), 0);
          const retroAvg = retroDone > 0 ? (retroReworkSum / retroDone).toFixed(1) : null;
          const retroCategoryTotals = {};
          for (const card of activeCards) {
            const counts = card && card.reworkCategoryCounts && typeof card.reworkCategoryCounts === 'object'
              && !Array.isArray(card.reworkCategoryCounts)
              ? card.reworkCategoryCounts
              : null;
            if (!counts) continue;
            for (const [key] of RETRO_CATEGORY_KEYS) {
              const count = Number(counts[key]);
              if (Number.isFinite(count) && count > 0) {
                retroCategoryTotals[key] = (retroCategoryTotals[key] || 0) + count;
              }
            }
          }
          const retroTopCategories = RETRO_CATEGORY_KEYS
            .map(([key, labelKey], index) => ({ key, labelKey, index, count: retroCategoryTotals[key] || 0 }))
            .filter(item => item.count >= 2)
            .sort((left, right) => right.count - left.count || left.index - right.index)
            .slice(0, 3);
          // 澄清统计：只统计存在 clarifyStats.rounds > 0 的活动卡片；无此类卡片时整段不显示。
          let retroClarifyCount = 0;
          let retroClarifyRoundsSum = 0;
          let retroClarifyQuestionsSum = 0;
          for (const card of activeCards) {
            const stats = card && card.clarifyStats && typeof card.clarifyStats === 'object' && !Array.isArray(card.clarifyStats)
              ? card.clarifyStats
              : null;
            const rounds = stats ? Number(stats.rounds) : 0;
            if (!Number.isFinite(rounds) || rounds <= 0) continue;
            const questions = Number(stats.questions);
            retroClarifyCount += 1;
            retroClarifyRoundsSum += rounds;
            retroClarifyQuestionsSum += Number.isFinite(questions) && questions > 0 ? questions : 0;
          }
          const retroClarifyAvgRounds = retroClarifyCount > 0 ? (retroClarifyRoundsSum / retroClarifyCount).toFixed(1) : null;
          const retroClarifyAvgQuestions = retroClarifyCount > 0 && retroClarifyRoundsSum > 0
            ? (retroClarifyQuestionsSum / retroClarifyRoundsSum).toFixed(1)
            : null;
          const retroText = retroDone > 0
            ? `${text.retroSummary}${lang === 'en' ? ': ' : '：'}${fillTemplate(text.retroFirstPassRate, {
                rate: retroRate,
                firstPass: retroFirstPass,
                done: retroDone,
              })}· ${fillTemplate(text.retroAvgRework, { avg: retroAvg })}${
                retroTopCategories.length > 0
                  ? `· ${fillTemplate(text.retroTopCategories, {
                      categories: retroTopCategories
                        .map(item => `${text[item.labelKey]} ×${item.count}`)
                        .join(lang === 'en' ? ', ' : '、'),
                    })}`
                  : ''
              }${
                retroClarifyAvgRounds !== null && retroClarifyAvgQuestions !== null
                  ? `· ${fillTemplate(text.retroClarify, { rounds: retroClarifyAvgRounds, q: retroClarifyAvgQuestions })}`
                  : ''
              }`
            : '';
          const filterCounts = {
            all: activeCards.length,
            doing: doingCount,
            pending: pendingCount,
            rework: reworkCount,
            done: doneCount,
            archived: archivedCards.length,
            trash: deletedCards.length,
          };
          const filterLabels = {
            all: text.filterAll,
            doing: text.filterDoing,
            pending: text.filterPending,
            rework: text.filterRework,
            done: text.filterDone,
            archived: text.filterArchived,
            trash: text.filterTrash,
          };
          const normalizedQuery = cardQuery.trim().toLowerCase();
          let visibleCards = cards.filter(card => {
            if (statusFilter === 'trash') return isDeletedCard(card);
            if (isDeletedCard(card)) return false;
            if (statusFilter === 'archived') return card.archived === true;
            if (card.archived === true) return false;
            if (statusFilter === 'pending') return card.completed !== true && card.machineVerified === true;
            if (statusFilter === 'doing') return card.completed !== true && card.machineVerified !== true && !(Number(card.rejectedCount) > 0);
            if (statusFilter === 'rework') return card.completed !== true && card.machineVerified !== true && Number(card.rejectedCount) > 0;
            if (statusFilter === 'done') return card.completed === true;
            return true;
          });
          if (normalizedQuery.length > 0) {
            visibleCards = visibleCards.filter(card => [
              card.title,
              card.requirement,
              card.completionSummary,
              card.lastFeedback,
              card.id,
            ].some(value => String(value ?? '').toLowerCase().includes(normalizedQuery)));
          }
          visibleCards = visibleCards.slice().sort((a, b) => {
            if (sortBy === 'created') {
              return (b.createdAt || 0) - (a.createdAt || 0) || (b.updatedAt || 0) - (a.updatedAt || 0);
            }
            if (sortBy === 'title') {
              return String(a.title || '').localeCompare(String(b.title || ''), lang === 'en' ? 'en' : 'zh-CN');
            }
            if (sortBy === 'due') {
              const left = typeof a.dueDate === 'string' ? a.dueDate : '';
              const right = typeof b.dueDate === 'string' ? b.dueDate : '';
              if (left === '' && right === '') return (b.updatedAt || 0) - (a.updatedAt || 0);
              if (left === '') return 1;
              if (right === '') return -1;
              return left.localeCompare(right) || (b.updatedAt || 0) - (a.updatedAt || 0);
            }
            return (b.updatedAt || 0) - (a.updatedAt || 0) || (b.createdAt || 0) - (a.createdAt || 0);
          });

          // 详情按 `${id}:${revision}` 缓存：清理过期缓存/在途请求，先满足当前展开/确认卡片，
          // 再按「展开/确认 → 待确认 → 可见卡前 24 张(updatedAt)」优先级做后台预取（并发 3、去重、失败静默）。
          useEffect(() => {
            if (!aliveRef.current) return;
            const revisions = new Map();
            const activeKeys = new Set();
            for (const card of cards) {
              const revision = cardRevisionOf(card);
              revisions.set(card.id, revision);
              activeKeys.add(`${card.id}:${revision}`);
            }
            const previousCache = detailCacheRef.current;
            let cacheChanged = false;
            const nextCache = {};
            for (const [key, entry] of Object.entries(previousCache)) {
              if (activeKeys.has(key)) {
                nextCache[key] = entry;
              } else {
                detailSeqRef.current.set(key, (detailSeqRef.current.get(key) || 0) + 1);
                cacheChanged = true;
              }
            }
            if (cacheChanged) {
              detailCacheRef.current = nextCache;
              setDetailCache(nextCache);
            }
            for (const key of [...detailRequestsRef.current.keys()]) {
              if (activeKeys.has(key)) continue;
              detailSeqRef.current.set(key, (detailSeqRef.current.get(key) || 0) + 1);
              detailRequestsRef.current.delete(key);
            }
            for (const key of [...detailPrefetchFailuresRef.current]) {
              if (!activeKeys.has(key)) detailPrefetchFailuresRef.current.delete(key);
            }

            const isDeleted = card => typeof card.deletedAt === 'number';
            const isPendingApproval = card => !isDeleted(card)
              && card.completed !== true && card.machineVerified === true;
            const isForceDetail = card => {
              const expanded = Object.prototype.hasOwnProperty.call(cardExpanded, card.id)
                ? cardExpanded[card.id] === true
                : isPendingApproval(card);
              return expanded || editCardId === card.id || feedbackCardId === card.id
                || confirmOverrideId === card.id;
            };

            // ① 当前可见且展开/就地确认的卡片：复用/升级在途预取并显示局部 loading。
            for (const card of visibleCards) {
              if (!isForceDetail(card)) continue;
              requestDetail(card.id, revisions.get(card.id) || 1, { demand: true });
            }

            // 后台预取候选按优先级去重：展开/确认 → 待确认 → 当前筛选结果按 updatedAt 前 24 张。
            const candidates = [];
            const seen = new Set();
            const addCandidate = card => {
              if (!card || typeof card.id !== 'string') return;
              const key = `${card.id}:${revisions.get(card.id) || 1}`;
              if (seen.has(key)) return;
              seen.add(key);
              candidates.push(card);
            };
            for (const card of visibleCards) {
              if (!isDeleted(card) && isForceDetail(card)) addCandidate(card);
            }
            for (const card of cards.filter(isPendingApproval)
              .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) addCandidate(card);
            for (const card of visibleCards.filter(card => !isDeleted(card))
              .slice()
              .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
              .slice(0, PREFETCH_VISIBLE_LIMIT)) addCandidate(card);
            for (const card of candidates) {
              if (prefetchInFlightRef.current >= PREFETCH_CONCURRENCY) break;
              if (isDeleted(card)) continue;
              const revision = revisions.get(card.id) || 1;
              const key = `${card.id}:${revision}`;
              if (detailCacheRef.current[key]
                || detailRequestsRef.current.has(key)
                || detailPrefetchFailuresRef.current.has(key)) continue;
              requestDetail(card.id, revision);
            }
          }, [cards, detailCache, visibleCards, cardExpanded, editCardId, feedbackCardId, confirmOverrideId, prefetchTick, requestDetail]);

          const progressValueText = fillTemplate(text.progressValue, {
            done: doneCount,
            total: activeCards.length,
            percent: progressPercent,
          });
          const overview = activeCards.length > 0
            ? h('section', { className: 'tc-overview', 'aria-label': text.progressTitle },
                h('div', { className: 'tc-overview-head' },
                  h('h2', { className: 'tc-overview-title' }, text.progressTitle),
                  h('span', { className: 'tc-overview-value' }, progressValueText)),
                h('div', {
                  className: 'tc-progress',
                  role: 'progressbar',
                  'aria-label': text.progressAria,
                  'aria-valuemin': 0,
                  'aria-valuemax': 100,
                  'aria-valuenow': progressPercent,
                  'aria-valuetext': progressValueText,
                }, h('span', { className: 'tc-progress-fill', style: { width: `${progressPercent}%` } })),
                h('p', { className: 'tc-overview-meta' },
                  fillTemplate(text.progressMeta, { doing: doingCount, pending: pendingCount, rework: reworkCount, done: doneCount })),
                retroText
                  ? h('p', { className: 'tc-overview-meta tc-retro-summary', 'data-retro-summary': 'true' }, retroText)
                  : null)
            : null;

          const toolbar = cards.length > 0
            ? h('div', { className: 'tc-toolbar' },
                h('div', { className: 'tc-filters', role: 'group', 'aria-label': text.filterAria },
                  STATUS_FILTERS.map(key => h('button', {
                    key,
                    type: 'button',
                    className: `tc-filter-btn${statusFilter === key ? ' tc-filter-active' : ''}`,
                    'aria-pressed': statusFilter === key ? 'true' : 'false',
                    'data-filter': key,
                    onClick: () => setStatusFilter(key),
                  }, `${filterLabels[key]} (${filterCounts[key]})`))),
                h('div', { className: 'tc-toolbar-controls' },
                  h('div', { className: 'tc-card-search-row' },
                    h('input', {
                      id: 'tc-card-search',
                      type: 'search',
                      className: 'tc-input tc-card-search',
                      value: cardQuery,
                      maxLength: 100,
                      autoComplete: 'off',
                      placeholder: text.searchPlaceholder,
                      'aria-label': text.searchLabel,
                      onChange: event => setCardQuery(event.target.value),
                    }),
                    cardQuery.length > 0
                      ? h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-ghost tc-search-clear',
                          onClick: () => setCardQuery(''),
                        }, text.existingSearchClear)
                      : null),
                  wrappedSelect({
                    id: 'tc-card-sort',
                    className: 'tc-input tc-settings-select tc-card-sort',
                    value: sortBy,
                    'aria-label': text.sortLabel,
                    onChange: event => setSortBy(event.target.value),
                  },
                    h('option', { value: 'updated' }, text.sortUpdated),
                    h('option', { value: 'created' }, text.sortCreated),
                    h('option', { value: 'due' }, text.sortDue),
                    h('option', { value: 'title' }, text.sortTitle))))
            : null;

          /**
           * 回收站批量操作条：只在回收站视图且存在可删卡片时出现。
           * 选择与删除都走这套条，卡片上只负责切换勾选，避免把危险动作分散到每张卡里。
           */
          const trashBulkIds = statusFilter === 'trash' ? visibleCards.map(card => card.id) : [];
          const selectedTrashIds = trashBulkIds.filter(id => trashSelection.includes(id));
          const bulkBusy = trashBulkProgress !== null;
          const trashBulkBar = statusFilter === 'trash' && trashBulkIds.length > 0
            ? h('div', { className: 'tc-trash-bulk', role: 'group', 'aria-label': text.trashBulkSelect },
                bulkBusy
                  ? h('span', { className: 'tc-trash-bulk-count', role: 'status' },
                      fillTemplate(text.trashBulkPurging, {
                        done: trashBulkProgress.done,
                        total: trashBulkProgress.total,
                      }))
                  : h('span', { className: 'tc-trash-bulk-count' },
                      fillTemplate(text.trashBulkSelected, { count: selectedTrashIds.length })),
                h('span', { className: 'tc-spacer' }),
                trashBulkConfirming && !bulkBusy
                  ? h('div', { className: 'tc-trash-bulk-confirm' },
                      h('span', { className: 'tc-trash-bulk-count', role: 'alert' },
                        fillTemplate(text.trashBulkConfirmPrompt, { count: selectedTrashIds.length })),
                      h('button', {
                        type: 'button', className: 'tc-btn tc-btn-ghost',
                        onClick: () => setTrashBulkConfirming(false),
                      }, text.trashBulkCancel),
                      h('button', {
                        type: 'button', className: 'tc-btn tc-btn-danger-solid',
                        'aria-label': fillTemplate(text.trashBulkConfirm, { count: selectedTrashIds.length }),
                        onClick: () => { void bulkPurgeCards(selectedTrashIds); },
                      }, fillTemplate(text.trashBulkConfirm, { count: selectedTrashIds.length })))
                  : h('div', { className: 'tc-trash-bulk-confirm' },
                      h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-ghost',
                        disabled: bulkBusy,
                        'aria-label': text.trashBulkSelectAllAria,
                        onClick: () => setTrashSelection(previous => (
                          trashBulkIds.every(id => previous.includes(id)) ? [] : trashBulkIds.slice()
                        )),
                      }, trashBulkIds.every(id => selectedTrashIds.includes(id))
                        ? text.trashBulkClear
                        : text.trashBulkSelectAll),
                      h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-danger',
                        disabled: bulkBusy || selectedTrashIds.length === 0,
                        'aria-label': fillTemplate(text.trashBulkPurgeAria, { count: selectedTrashIds.length }),
                        onClick: () => setTrashBulkConfirming(true),
                      }, text.trashBulkPurge)))
            : null;

          /**
           * 已归档批量操作条：复用回收站批量条样式，仅在已归档视图且已有选中卡片（或批量操作执行中）时出现。
           */
          const archivedBulkIds = statusFilter === 'archived' ? visibleCards.map(card => card.id) : [];
          const selectedArchivedIds = archivedBulkIds.filter(id => archivedSelection.includes(id));
          const archivedBulkBusy = archivedBulkProgress !== null;
          const allArchivedSelected = archivedBulkIds.length > 0
            && archivedBulkIds.every(id => selectedArchivedIds.includes(id));
          const archivedBulkBar = statusFilter === 'archived' && (selectedArchivedIds.length > 0 || archivedBulkBusy)
            ? h('div', { className: 'tc-trash-bulk', role: 'group', 'aria-label': text.archivedBulkSelectAria },
                h('span', { className: 'tc-trash-bulk-count', role: archivedBulkBusy ? 'status' : undefined },
                  archivedBulkBusy
                    ? fillTemplate(
                        archivedBulkProgress.action === 'restore'
                          ? text.archivedBulkRestoring
                          : text.archivedBulkDeleting,
                        { done: archivedBulkProgress.done, total: archivedBulkProgress.total },
                      )
                    : fillTemplate(text.archivedBulkSelected, { count: selectedArchivedIds.length })),
                h('span', { className: 'tc-spacer' }),
                archivedBulkConfirming && !archivedBulkBusy
                  ? h('div', { className: 'tc-trash-bulk-confirm' },
                      h('span', { className: 'tc-trash-bulk-count', role: 'alert' },
                        fillTemplate(text.archivedBulkConfirmPrompt, { count: selectedArchivedIds.length })),
                      h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-ghost',
                        'aria-label': text.archivedBulkCancel,
                        title: text.archivedBulkCancel,
                        onClick: () => setArchivedBulkConfirming(false),
                      }, text.archivedBulkCancel),
                      h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-danger-solid',
                        'aria-label': fillTemplate(text.archivedBulkConfirm, { count: selectedArchivedIds.length }),
                        title: fillTemplate(text.archivedBulkConfirm, { count: selectedArchivedIds.length }),
                        onClick: () => { void bulkArchivedCards(selectedArchivedIds, 'delete'); },
                      }, fillTemplate(text.archivedBulkConfirm, { count: selectedArchivedIds.length })))
                  : h('div', { className: 'tc-trash-bulk-confirm' },
                      h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-ghost',
                        disabled: archivedBulkBusy,
                        'aria-label': text.archivedBulkSelectAllAria,
                        title: text.archivedBulkSelectAllAria,
                        onClick: () => setArchivedSelection(allArchivedSelected ? [] : archivedBulkIds.slice()),
                      }, allArchivedSelected ? text.archivedBulkClear : text.archivedBulkSelectAll),
                      h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-ghost',
                        disabled: archivedBulkBusy || selectedArchivedIds.length === 0,
                        'aria-label': fillTemplate(text.archivedBulkRestoreAria, { count: selectedArchivedIds.length }),
                        title: fillTemplate(text.archivedBulkRestoreAria, { count: selectedArchivedIds.length }),
                        onClick: () => {
                          setArchivedBulkConfirming(false);
                          void bulkArchivedCards(selectedArchivedIds, 'restore');
                        },
                      }, text.archivedBulkRestore),
                      h('button', {
                        type: 'button',
                        className: 'tc-btn tc-btn-danger',
                        disabled: archivedBulkBusy || selectedArchivedIds.length === 0,
                        'aria-label': fillTemplate(text.archivedBulkDeleteAria, { count: selectedArchivedIds.length }),
                        title: fillTemplate(text.archivedBulkDeleteAria, { count: selectedArchivedIds.length }),
                        onClick: () => setArchivedBulkConfirming(true),
                      }, text.archivedBulkDelete)))
            : null;
          const bulkBar = trashBulkBar || archivedBulkBar;

          const evolutionCategoryLabel = category => {
            const entry = RETRO_CATEGORY_KEYS.find(([key]) => key === category);
            return entry ? (text[entry[1]] || category) : category;
          };
          const retroAreaLabel = area => {
            if (area === 'navigation') return text.retroAreaNavigation;
            if (area === 'checks') return text.retroAreaChecks;
            if (area === 'standards') return text.retroAreaStandards;
            if (area === 'info') return text.retroAreaInfo;
            return String(area || '');
          };
          const recentRetroEntries = Array.isArray(evolutionState.recentRetro) ? evolutionState.recentRetro : [];
          const evolutionDialog = evolutionOpen
            ? h('div', {
                className: 'tc-evo-overlay',
                onClick: event => { if (event.target === event.currentTarget) closeEvolution(); },
              },
                h('div', {
                  className: 'tc-evo-dialog',
                  role: 'dialog',
                  'aria-modal': 'true',
                  'aria-label': text.evolutionTitle,
                  'data-evolution-dialog': 'true',
                },
                  h('div', { className: 'tc-evo-head' },
                    h('h2', { className: 'tc-evo-title' }, text.evolutionTitle),
                    h('button', {
                      type: 'button',
                      className: 'tc-btn tc-btn-ghost',
                      onClick: closeEvolution,
                    }, text.evolutionClose)),
                  retroText ? h('p', { className: 'tc-overview-meta' }, retroText) : null,
                  evolutionState.loading
                    ? h('p', { className: 'tc-setting-hint', role: 'status' }, text.loading)
                    : null,
                  evolutionState.error
                    ? h('p', { className: 'tc-evo-error', role: 'alert' }, evolutionState.error)
                    : null,
                  evolutionActionError
                    ? h('p', { className: 'tc-evo-error', role: 'alert' }, evolutionActionError)
                    : null,
                  h('div', { className: 'tc-evo-section', 'data-evolution-retros': 'true' },
                    h('span', { className: 'tc-label' }, text.evolutionRecentRetro),
                    recentRetroEntries.length === 0
                      ? h('p', { className: 'tc-setting-hint' }, text.evolutionEmptyRetro)
                      : h('ul', { className: 'tc-evo-list' }, recentRetroEntries.map(entry => {
                          const items = Array.isArray(entry?.items) ? entry.items : [];
                          const key = String(entry?.cardId || entry?.id || entry?.title || '');
                          return h('li', {
                            key,
                            className: 'tc-evo-item',
                            'data-retro-card-id': key,
                          },
                            h('div', { className: 'tc-evo-item-head' },
                              h('span', { className: 'tc-evo-item-text' }, String(entry?.title || ''))),
                            items.length > 0
                              ? h('ul', { className: 'tc-evo-list tc-retro-items' }, items.map((item, index) => h('li', {
                                  key: `${key}-${index}`,
                                  className: 'tc-evo-meta',
                                }, `${retroAreaLabel(item?.area)}：${String(item?.text || '')}`)))
                              : null);
                        }))),
                  h('div', { className: 'tc-evo-section' },
                    h('div', { className: 'tc-evo-section-head' },
                      h('span', { className: 'tc-label' }, text.evolutionProblems),
                      h('button', {
                        type: 'button',
                        id: 'tc-evolution-generate',
                        className: 'tc-btn tc-btn-ghost',
                        disabled: evolutionGenerating,
                        'aria-busy': evolutionGenerating ? 'true' : undefined,
                        onClick: () => { void generateEvolutionProposals(); },
                      }, evolutionGenerating ? text.evolutionGenerating : text.evolutionGenerate)),
                    evolutionState.categories.length > 0
                      ? h('ul', { className: 'tc-evo-list' }, evolutionState.categories.map(item => h('li', {
                          key: item.category,
                          className: 'tc-evo-item',
                        },
                          h('div', { className: 'tc-evo-item-head' },
                            h('span', { className: 'tc-evo-item-text' },
                              `${evolutionCategoryLabel(item.category)} ×${Number(item.count) || 0}`),
                            Number(item.count) >= 2
                              ? h('span', { className: 'tc-pill tc-badge' }, text.evolutionCanGenerate)
                              : null))))
                      : h('p', { className: 'tc-setting-hint' }, text.evolutionNoProblems)),
                  h('div', { className: 'tc-evo-section' },
                    h('span', { className: 'tc-label' }, text.evolutionProposals),
                    (() => {
                      const pending = evolutionState.proposals.filter(proposal => proposal && proposal.status === 'pending');
                      if (pending.length === 0) {
                        return h('p', { className: 'tc-setting-hint' },
                          evolutionState.proposals.length > 0 ? text.evolutionNoPending : text.evolutionEmptyProposals);
                      }
                      return h('ul', { className: 'tc-evo-list' }, pending.map(proposal => {
                        const enforceText = proposal.enforce === 'acceptance'
                          ? text.evolutionEnforceAcceptance
                          : `${text.evolutionEnforcePrompt}：${(Array.isArray(proposal.promptTargets) && proposal.promptTargets.length > 0
                              ? proposal.promptTargets
                              : ['judge']).join('·')}`;
                        return h('li', { key: proposal.id, className: 'tc-evo-item', 'data-proposal-id': proposal.id },
                          h('div', { className: 'tc-evo-item-head' },
                            h('span', { className: 'tc-evo-item-text' }, String(proposal.ruleText || '')),
                            h('span', { className: 'tc-pill tc-badge' }, enforceText)),
                          h('p', { className: 'tc-evo-meta' },
                            `${evolutionCategoryLabel(proposal.category)} · ${fillTemplate(text.evolutionEvidenceCards, { count: Number(proposal.count) || 0 })}`),
                          proposal.rationale ? h('p', { className: 'tc-evo-meta' }, String(proposal.rationale)) : null,
                          h('div', { className: 'tc-evo-actions' },
                            h('button', {
                              type: 'button',
                              className: 'tc-btn tc-btn-primary',
                              disabled: Boolean(evolutionActionBusy),
                              onClick: () => {
                                void runEvolutionAction(`accept:${proposal.id}`, 'evolutionAcceptProposal', { id: proposal.id });
                              },
                            }, text.evolutionAccept),
                            h('button', {
                              type: 'button',
                              className: 'tc-btn tc-btn-ghost',
                              disabled: Boolean(evolutionActionBusy),
                              onClick: () => {
                                void runEvolutionAction(`dismiss:${proposal.id}`, 'evolutionDismissProposal', { id: proposal.id });
                              },
                            }, text.evolutionDismiss)));
                      }));
                    })()),
                  h('div', { className: 'tc-evo-section' },
                    h('span', { className: 'tc-label' }, text.evolutionRules),
                    evolutionState.rules.length === 0
                      ? h('p', { className: 'tc-setting-hint' }, text.evolutionEmptyRules)
                      : h('ul', { className: 'tc-evo-list' }, evolutionState.rules.map(rule => {
                          const enforceText = rule.enforce === 'acceptance'
                            ? text.evolutionEnforceAcceptance
                            : `${text.evolutionEnforcePrompt}：${(Array.isArray(rule.promptTargets) && rule.promptTargets.length > 0
                                ? rule.promptTargets
                                : ['judge']).join('·')}`;
                          const active = rule.status === 'active';
                          return h('li', { key: rule.id, className: 'tc-evo-item', 'data-rule-id': rule.id },
                            h('div', { className: 'tc-evo-item-head' },
                              h('span', { className: 'tc-evo-item-text' }, String(rule.text || '')),
                              h('span', { className: 'tc-pill tc-badge' }, enforceText),
                              h('span', { className: 'tc-pill tc-badge' }, active ? text.evolutionStatusActive : text.evolutionStatusDisabled)),
                            h('p', { className: 'tc-evo-meta' },
                              `${fillTemplate(text.evolutionHits, { count: Number.isInteger(rule.hits) ? rule.hits : 0 })} · ${evolutionCategoryLabel(rule.category)}`),
                            h('p', { className: 'tc-evo-meta' }, text.evolutionRuleHint),
                            h('div', { className: 'tc-evo-actions' },
                              h('button', {
                                type: 'button',
                                className: 'tc-btn tc-btn-ghost',
                                disabled: Boolean(evolutionActionBusy),
                                onClick: () => {
                                  void runEvolutionAction(`toggle:${rule.id}`, 'evolutionUpdateRule', {
                                    id: rule.id,
                                    patch: { status: active ? 'disabled' : 'active' },
                                  });
                                },
                              }, active ? text.evolutionDisable : text.evolutionEnable),
                              h('button', {
                                type: 'button',
                                className: 'tc-btn tc-btn-ghost',
                                disabled: Boolean(evolutionActionBusy),
                                onClick: () => {
                                  void runEvolutionAction(`delete:${rule.id}`, 'evolutionDeleteRule', { id: rule.id });
                                },
                              }, text.evolutionDelete)));
                        })))))
            : null;

          const splitDialog = splitTarget
            ? h('div', {
                className: 'tc-evo-overlay',
                onClick: event => {
                  if (event.target === event.currentTarget && !splitSubmitting) closeSplitDialog();
                },
              },
                h('div', {
                  className: 'tc-evo-dialog tc-split-dialog',
                  role: 'dialog',
                  'aria-modal': 'true',
                  'aria-label': text.splitButton,
                  'data-split-dialog': 'true',
                },
                  h('div', { className: 'tc-evo-head' },
                    h('h2', { className: 'tc-evo-title' }, fillTemplate(text.splitDialogTitle, {
                      title: splitTarget.title || '',
                    })),
                    h('button', {
                      type: 'button',
                      className: 'tc-btn tc-btn-ghost',
                      disabled: splitSubmitting,
                      onClick: closeSplitDialog,
                    }, text.splitClose)),
                  splitLoading
                    ? h('p', { className: 'tc-setting-hint', role: 'status' }, text.splitPlanning)
                    : null,
                  splitError
                    ? h('p', { className: 'tc-inline-error', role: 'alert' }, splitError)
                    : null,
                  !splitLoading && splitSteps.length > 0
                    ? h('p', { className: 'tc-setting-hint' }, text.splitDialogIntro)
                    : null,
                  !splitLoading && splitSteps.length > 0
                    ? h('ol', { className: 'tc-split-steps' }, splitSteps.map((step, index) => {
                        const stepNumber = index + 1;
                        const titleId = `tc-split-title-${index}`;
                        return h('li', {
                          key: `split-step-${index}`,
                          className: 'tc-split-step',
                          'data-split-step': String(stepNumber),
                        },
                          h('div', { className: 'tc-split-step-head' },
                            h('span', { className: 'tc-label' }, fillTemplate(text.splitStepHeading, { step: stepNumber }))),
                          h('label', { className: 'tc-label', htmlFor: titleId }, text.splitTitleLabel),
                          h('input', {
                            id: titleId,
                            className: 'tc-input',
                            type: 'text',
                            value: step.title,
                            maxLength: 40,
                            placeholder: text.splitTitlePlaceholder,
                            disabled: splitSubmitting,
                            onChange: event => updateSplitStep(index, { title: event.target.value }),
                          }),
                          h('p', { className: 'tc-split-step-field' },
                            h('span', { className: 'tc-label' }, text.splitDeliverableLabel),
                            `${lang === 'en' ? ': ' : '：'}${step.deliverable}`),
                          h('p', { className: 'tc-split-step-field' },
                            h('span', { className: 'tc-label' }, text.splitAcceptanceLabel),
                            `${lang === 'en' ? ': ' : '：'}${step.acceptance}`),
                          h('div', { className: 'tc-split-step-actions' },
                            h('button', {
                              type: 'button',
                              className: 'tc-btn tc-btn-ghost',
                              disabled: splitSubmitting || index === 0,
                              onClick: () => moveSplitStep(index, -1),
                            }, text.splitMoveUp),
                            h('button', {
                              type: 'button',
                              className: 'tc-btn tc-btn-ghost',
                              disabled: splitSubmitting || index === splitSteps.length - 1,
                              onClick: () => moveSplitStep(index, 1),
                            }, text.splitMoveDown),
                            h('button', {
                              type: 'button',
                              className: 'tc-btn tc-btn-ghost',
                              disabled: splitSubmitting,
                              onClick: () => removeSplitStep(index),
                            }, text.splitRemove)));
                      }))
                    : null,
                  h('div', { className: 'tc-feedback-actions' },
                    splitError && !splitLoading && splitSteps.length === 0
                      ? h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-ghost',
                          disabled: splitSubmitting,
                          onClick: () => {
                            if (splitTarget) void startSplitPlan(splitTarget.id, splitTarget.title);
                          },
                        }, text.splitRetry)
                      : null,
                    h('button', {
                      type: 'button',
                      className: 'tc-btn tc-btn-ghost',
                      disabled: splitSubmitting,
                      onClick: closeSplitDialog,
                    }, text.splitClose),
                    !splitLoading && splitSteps.length > 0
                      ? h('button', {
                          type: 'button',
                          className: 'tc-btn tc-btn-primary',
                          disabled: splitSubmitting,
                          'aria-busy': splitSubmitting ? 'true' : undefined,
                          onClick: () => { void submitSplitAccept(); },
                        }, splitSubmitting ? text.splitSubmitting : fillTemplate(text.splitSubmit, { count: splitSteps.length }))
                      : null)))
            : null;

          return h('div', { className: compact ? 'tc-root tc-root-rightbar' : 'tc-root', ref: rootRef },
            h('style', null, CSS),
            h('div', { className: 'tc-shell' },
              h('header', { className: 'tc-header' },
                h('div', { className: 'tc-heading' },
                  h('span', { className: 'tc-eyebrow' }, text.eyebrow),
                  h('h1', { className: 'tc-title' }, text.title),
                  h('p', { className: 'tc-subtitle' }, text.subtitle)),
                h('div', { className: 'tc-header-actions' },
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-primary',
                    'aria-expanded': composeExpanded ? 'true' : 'false',
                    'aria-controls': 'tc-compose-body',
                    onClick: () => setComposeOpen(!composeExpanded),
                  }, text.newTaskAction),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost',
                    'aria-expanded': existingOpen ? 'true' : 'false',
                    'aria-controls': 'tc-existing-body',
                    onClick: () => setExistingOpen(!existingOpen),
                  }, text.observeAction),
                  h('button', {
                    type: 'button',
                    id: 'tc-evolution-open',
                    className: 'tc-btn tc-btn-ghost',
                    onClick: openEvolution,
                  }, text.evolutionOpen),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost',
                    'aria-expanded': settingsOpen ? 'true' : 'false',
                    'aria-controls': 'tc-settings-panel',
                    onClick: toggleSettings,
                  }, text.settings),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost',
                    disabled: refreshing,
                    'aria-busy': refreshing ? 'true' : undefined,
                    title: text.refresh,
                    onClick: () => { void refreshNow(); },
                  }, refreshing ? text.refreshing : text.refresh))),
              settingsPanel,
              notice
                ? h('div', { className: 'tc-banner tc-banner-info', role: 'status', 'aria-live': 'polite' },
                    h('span', null, notice))
                : null,
              loadError
                ? h('div', { className: 'tc-banner tc-banner-error', role: 'alert' },
                    h('span', null, `${text.loadFailed}：${loadError}`),
                    h('button', {
                      type: 'button',
                      className: 'tc-btn tc-btn-ghost',
                      disabled: refreshing,
                      onClick: () => { void refreshNow(); },
                    }, text.retry))
                : null,
              actionError
                ? h('div', { className: 'tc-banner tc-banner-error', role: 'alert' },
                    h('span', null, `${text.actionFailed}：${actionError}`),
                    h('button', {
                      type: 'button',
                      className: 'tc-btn tc-btn-ghost',
                      onClick: () => setActionError(''),
                    }, text.closeNotice))
                : null,
              overview,
              composeExpanded ? h('form', {
                className: `tc-compose${composeExpanded ? '' : ' tc-panel-collapsed'}${dropActive ? ' tc-drop-active' : ''}`,
                onSubmit: submitCreate,
                onDragEnter: onComposeDragEnter,
                onDragOver: onComposeDragOver,
                onDragLeave: onComposeDragLeave,
                onDrop: onComposeDrop,
                'data-drop-active': dropActive ? 'true' : 'false',
                noValidate: true,
                'aria-describedby': formError ? 'tc-create-error' : undefined,
              },
                h('div', { className: 'tc-compose-head' },
                  h('div', { className: 'tc-compose-heading' },
                    h('h2', { className: 'tc-compose-title' }, text.composeTitle),
                    h('span', { className: 'tc-compose-hint' }, text.composeHint)),
                  h('button', {
                    type: 'button',
                    className: 'tc-btn tc-btn-ghost tc-panel-toggle',
                    'aria-expanded': composeExpanded ? 'true' : 'false',
                    'aria-controls': 'tc-compose-body',
                    'aria-label': composeExpanded ? text.composeHideAria : text.composeShowAria,
                    disabled: inputsLocked,
                    onClick: () => setComposeOpen(!composeExpanded),
                  }, composeExpanded ? text.composeHide : text.composeShow)),
                composeExpanded
                  ? h('div', { id: 'tc-compose-body', className: 'tc-compose-body' },
                      h('div', { className: 'tc-field' },
                        h('label', { className: 'tc-label', htmlFor: 'tc-title-input' }, text.titleLabel),
                        h('input', {
                          id: 'tc-title-input',
                          className: 'tc-input',
                          type: 'text',
                          value: form.title,
                          maxLength: 120,
                          placeholder: text.titlePlaceholder,
                          disabled: inputsLocked,
                          'aria-invalid': formErrorField === 'title' ? 'true' : undefined,
                          onChange: event => {
                            const value = event.target.value;
                            setForm(previous => ({ ...previous, title: value }));
                            if (formError) setFormError('');
                            if (formErrorField) setFormErrorField('');
                          },
                        })),
                      h('div', { className: 'tc-field' },
                        h('label', { className: 'tc-label', htmlFor: 'tc-requirement-input' }, text.requirementLabel),
                        h('div', { className: 'tc-ghost-field' },
                          h('textarea', {
                            id: 'tc-requirement-input',
                            ref: requirementInputRef,
                            className: 'tc-textarea',
                            rows: 4,
                            value: form.requirement,
                            placeholder: text.requirementPlaceholder,
                            disabled: inputsLocked,
                            ...requirementGhost.textareaHandlers,
                            onScroll: event => {
                              requirementGhost.textareaHandlers.onScroll?.(event);
                              if (requirementGhostOverlayRef.current) {
                                requirementGhostOverlayRef.current.scrollTop = Number(event?.target?.scrollTop) || 0;
                              }
                            },
                            'aria-invalid': formErrorField === 'requirement' ? 'true' : undefined,
                            'aria-describedby': requirementGhost.hintVisible ? 'tc-requirement-ghost-hint' : undefined,
                            onChange: event => {
                              requirementGhost.syncSelection(event);
                              const value = event.target.value;
                              setForm(previous => ({ ...previous, requirement: value }));
                              if (formError) setFormError('');
                              if (formErrorField) setFormErrorField('');
                            },
                          }),
                          requirementGhost.ghost
                            ? h('div', { className: 'tc-ghost-overlay', 'aria-hidden': 'true', ref: requirementGhostOverlayRef },
                                h('span', { style: { visibility: 'hidden' } }, form.requirement),
                                h('span', { className: 'tc-ghost-text' }, requirementGhost.ghost))
                            : null),
                        requirementGhost.hintVisible
                          ? h('div', { id: 'tc-requirement-ghost-hint', className: 'tc-ghost-hint', role: 'status', 'aria-live': 'polite' }, text.ghostAcceptHint)
                          : null,
                        renderMediaTools(),
                        h('div', { className: 'tc-media-bar' },
                          h('button', {
                            type: 'button',
                            id: 'tc-submit-background-queue',
                            className: 'tc-btn tc-btn-ghost',
                            disabled: inputsLocked || mediaPending || form.requirement.trim().length === 0,
                            onClick: event => { void submitToBackgroundQueue(event); },
                          }, `🚀 ${lang === 'en' ? 'Background research & keep writing' : '后台做功课并继续新建'}`),
                          h('span', { className: 'tc-media-note' }, text.settingMaxConcurrentJobsHint)),
                        renderIdeaTemplates()),
                      (clarifyBusy && !research && !clarify)
                        ? h('div', { className: 'tc-badge tc-badge-research', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, text.researchingBadge)
                        : null,
                      research && !(clarify && clarify.stage === 'questions') ? renderResearchBlock(research, clarify?.stage === 'review' && !clarify.previousExclusions) : null,
                      clarifyPanel,
                      h('details', {
                        className: 'tc-session-options',
                        'data-launch-collapse': 'true',
                        onToggle: event => {
                          const next = event?.currentTarget?.open === true;
                          if (next !== launchOptionsOpen) setLaunchOptionsOpen(next);
                        },
                      },
                        h('summary', {
                          id: 'tc-session-options-summary',
                          'aria-expanded': launchOptionsOpen ? 'true' : 'false',
                          'aria-controls': 'tc-session-options-body',
                          'aria-label': text.launchComposeSummary,
                        }, text.launchComposeSummary),
                        h('div', { id: 'tc-session-options-body', className: 'tc-session-options-body' },
                          renderLaunchFields({
                          value: launchForm,
                          onChange: setLaunchField,
                          idPrefix: 'tc-compose',
                          showHeading: false,
                        }))),
                      formError ? h('div', { id: 'tc-create-error', className: 'tc-inline-error', role: 'alert' }, formError) : null,
                      h('div', { className: 'tc-compose-foot' },
                        h('label', { className: 'tc-switch', title: text.startNowHint },
                          h('input', {
                            type: 'checkbox',
                            checked: form.start,
                            disabled: startLocked,
                            onChange: event => {
                              startTouchedRef.current = true;
                              setForm(previous => ({ ...previous, start: event.target.checked }));
                            },
                          }),
                          h('span', null, text.startNowLabel)),
                        clarifyActive
                          ? h('span', { className: 'tc-muted' }, text.clarifyContinueHint)
                          : h('button', {
                              type: 'submit',
                              className: 'tc-btn tc-btn-primary',
                              disabled: inputsLocked || mediaPending || form.requirement.trim().length === 0,
                              'aria-busy': (creating || clarifyBusy) ? 'true' : undefined,
                            }, (creating || clarifyBusy) ? text.analyzing : text.create)))
                  : null,
                  dropActive
                    ? h('div', { className: 'tc-drop-mask', 'data-testid': 'attachment-drop-mask', role: 'status', 'aria-live': 'polite' },
                        h('div', { className: 'tc-drop-card' },
                          h('strong', { className: 'tc-drop-title' }, lang === 'en' ? 'Drop files to add attachments' : '松开鼠标，把文件添加到附件'),
                          h('span', { className: 'tc-drop-desc' }, lang === 'en'
                            ? 'PNG / JPEG / WebP / GIF images and TXT / MD / PDF / DOCX / ZIP or other text files. Files with identical content are skipped.'
                            : '支持 PNG / JPEG / WebP / GIF 图片，以及 TXT / MD / PDF / DOCX / ZIP 等文本文件；内容完全相同的附件会自动去重')))
                    : null)
                : null,
              renderWorkJobsPanel(),
              existingOpen ? existingPanel : null,
              h('section', { className: 'tc-list', 'aria-label': text.listLabel },
                toolbar,
                bulkBar,
                loading && cards.length === 0
                  ? h('div', { className: 'tc-empty', role: 'status' }, text.loading)
                  : cards.length === 0
                    ? (loadError ? null : renderEmptyState())
                    : visibleCards.length === 0
                      ? h('div', { className: 'tc-empty tc-empty-compact', role: 'status' },
                          h('p', { className: 'tc-empty-body' }, text.filterEmpty),
                          h('div', { className: 'tc-empty-actions' },
                            h('button', {
                              type: 'button',
                              className: 'tc-btn tc-btn-ghost',
                              onClick: resetCardFilters,
                            }, text.filterReset),
                            statusFilter !== 'archived' && statusFilter !== 'trash' && archivedCards.length > 0
                              ? h('button', {
                                  type: 'button',
                                  className: 'tc-btn tc-btn-ghost',
                                  onClick: () => {
                                    setStatusFilter('archived');
                                    setCardQuery('');
                                  },
                                }, `${text.filterArchived} (${archivedCards.length})`)
                              : null))
                      : visibleCards.map(renderCard))),
            evolutionDialog,
            splitDialog);
        }

        const FLOAT_POLL_MS = 5000;

        function floatStatusInfo(card, text) {
          if (card.completed === true) return { key: 'completed', label: text.floatCompleted };
          if (card.machineVerified === true) return { key: 'waiting', label: text.floatWaiting };
          if (Number(card.rejectedCount) > 0) return { key: 'rework', label: text.floatRework };
          return { key: 'progress', label: text.floatInProgress };
        }

        /** 浮层跳转时记下要定位的卡片；完整面板挂载后据此把筛选切回「全部」并展开该卡。 */
        let pendingFocusCardId = '';

        /** 会话观察阶段的可读文案；没有 observation 或未知阶段时返回空串。 */
        function floatPhaseLabel(card, text) {
          const phase = card && card.observation && typeof card.observation === 'object' ? card.observation.phase : '';
          if (phase === 'running') return text.floatPhaseRunning;
          if (phase === 'idle') return text.floatPhaseIdle;
          if (phase === 'failed') return text.floatPhaseFailed;
          return '';
        }

        /**
         * 卡片头部元信息：优先级、截止、更新时间。
         * 每项是 { text, overdue }，逾期项带标记，渲染时单独加类。
         */
        function floatCardMetaParts(card, text, lang) {
          const parts = [];
          if (card.priority === 'high') parts.push({ text: text.priorityHigh });
          else if (card.priority === 'low') parts.push({ text: text.priorityLow });
          const due = typeof card.dueDate === 'string' ? card.dueDate.trim() : '';
          if (due) {
            parts.push({ text: fillTemplate(text.floatDueShort, { date: due }) });
            // 逾期单独成一项并带警示类，不与截止日期挤在同一个片段里。
            if (due < localDateKey() && card.completed !== true && card.archived !== true) {
              parts.push({ text: text.floatOverdueShort, overdue: true });
            }
          }
          const updated = formatTime(card.updatedAt, lang);
          if (updated) parts.push({ text: fillTemplate(text.floatUpdatedAt, { time: updated }) });
          return parts;
        }

        /** 对话页右上角悬浮的紧凑进度卡；点击在右上角展开浮层，不离开当前对话。 */
        function FloatProgressCard({ sessionId } = {}) {
          const [, setLocaleTick] = useState(0);
          useEffect(() => {
            const bump = () => setLocaleTick(tick => tick + 1);
            const off = locale && typeof locale.subscribe === 'function' ? locale.subscribe(bump) : undefined;
            sharedUiListeners.add(bump);
            return () => {
              sharedUiListeners.delete(bump);
              if (typeof off === 'function') off();
            };
          }, []);
          const lang = effectiveLocaleId(locale).startsWith('en') ? 'en' : 'zh';
          const text = DICTS[lang];
          const [cards, setCards] = useState([]);
          const [loaded, setLoaded] = useState(false);
          const [error, setError] = useState('');
          const [open, setOpen] = useState(false);
          const [selectedId, setSelectedId] = useState('');
          const [busyId, setBusyId] = useState('');
          const [onlyAction, setOnlyAction] = useState(false);
          const [hidingFloat, setHidingFloat] = useState(false);
          const aliveRef = useRef(true);
          const rootRef = useRef(null);

          const refresh = useCallback(async () => {
            try {
              const response = await fetch(API_URL, {
                method: 'GET',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { accept: 'application/json' },
              });
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              const data = await response.json();
              if (!aliveRef.current) return;
              if (!data || data.ok !== true || !Array.isArray(data.cards)) throw new Error('响应格式异常');
              setCards(data.cards);
              setLoaded(true);
              setError('');
            } catch (failure) {
              if (!aliveRef.current) return;
              setLoaded(true);
              setError(fillTemplate(text.floatLoadFailed, { message: errorMessage(failure) }));
            }
          }, [text.floatLoadFailed]);

          useEffect(() => {
            aliveRef.current = true;
            void refresh();
            const timer = setInterval(() => {
              if (typeof document === 'undefined' || !document.hidden) void refresh();
            }, FLOAT_POLL_MS);
            return () => {
              aliveRef.current = false;
              clearInterval(timer);
            };
          }, [refresh]);

          useEffect(() => {
            setSelectedId('');
          }, [sessionId]);

          useEffect(() => {
            if (!open) return undefined;
            const onKeyDown = event => {
              if (event && event.key === 'Escape') setOpen(false);
            };
            const onPointerDown = event => {
              const root = rootRef.current;
              if (!root || !event || !event.target) return;
              if (typeof root.contains === 'function' && !root.contains(event.target)) setOpen(false);
            };
            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
              document.addEventListener('keydown', onKeyDown);
              document.addEventListener('pointerdown', onPointerDown);
              return () => {
                document.removeEventListener('keydown', onKeyDown);
                document.removeEventListener('pointerdown', onPointerDown);
              };
            }
            return undefined;
          }, [open]);

          /** 打开完整面板；带 cardId 时记下来，等面板挂载后定位并展开那张卡。 */
          const openFullPanel = cardId => {
            pendingFocusCardId = typeof cardId === 'string' && cardId ? cardId : '';
            try {
              const layout = (typeof ctx.get === 'function' ? ctx.get('layout') : undefined) ?? ctx.layout;
              if (layout && typeof layout.selectPanel === 'function') layout.selectPanel('makeit');
            } catch {
              // 宿主未暴露 layout 服务时由入口按钮负责导航
            }
            setOpen(false);
          };

          const confirmCard = async card => {
            if (!card || busyId) return;
            const progress = acceptanceProgress(card);
            if (progress.checked < progress.total) {
              openFullPanel(card.id);
              return;
            }
            setBusyId(card.id);
            setError('');
            try {
              const response = await fetch(API_URL, {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { accept: 'application/json', 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'approve', id: card.id }),
              });
              const data = await response.json().catch(() => ({}));
              if (!response.ok || !data || data.ok !== true) {
                throw new Error(data && typeof data.error === 'string' ? data.error : `HTTP ${response.status}`);
              }
              if (!aliveRef.current) return;
              setCards(previous => previous.map(item => (item.id === card.id
                ? { ...item, ...(data.card && typeof data.card === 'object' ? data.card : {}), completed: true, humanApproved: true }
                : item)));
              setBusyId('');
              void refresh();
            } catch (failure) {
              if (!aliveRef.current) return;
              setBusyId('');
              setError(fillTemplate(text.floatActionFailed, { message: errorMessage(failure) }));
            }
          };

          /**
           * 从浮层里直接隐藏悬浮卡：只把 floatCardEnabled 置 false，不改其它设置。
           * 保存成功后立即卸载槽位，浮层随之消失；失败把原因显示在浮层错误区。
           */
          const hideFloatCard = async () => {
            if (hidingFloat) return;
            setHidingFloat(true);
            setError('');
            try {
              const response = await fetch(API_URL, {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { accept: 'application/json', 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'saveSettings', settings: { floatCardEnabled: false } }),
              });
              const data = await response.json().catch(() => ({}));
              if (!response.ok || !data || data.ok !== true) {
                throw new Error(data && typeof data.error === 'string' ? data.error : `HTTP ${response.status}`);
              }
              setHidingFloat(false);
              setOpen(false);
              syncFloatCard(false);
            } catch (failure) {
              if (!aliveRef.current) return;
              setHidingFloat(false);
              setError(fillTemplate(text.floatActionFailed, { message: errorMessage(failure) }));
            }
          };

          const activeCards = cards.filter(card => card && card.archived !== true && typeof card.deletedAt !== 'number');
          const total = activeCards.length;
          const isWaiting = card => card.completed !== true && card.machineVerified === true;
          const isRework = card => card.completed !== true && card.machineVerified !== true && Number(card.rejectedCount) > 0;
          const isDoing = card => card.completed !== true && card.machineVerified !== true && Number(card.rejectedCount) === 0;
          const done = activeCards.filter(card => card.completed === true).length;
          const waiting = activeCards.filter(isWaiting).length;
          const rework = activeCards.filter(isRework).length;
          const doing = activeCards.filter(isDoing).length;
          const percent = total > 0 ? Math.round((done / total) * 100) : 0;
          const firstWaiting = activeCards.find(isWaiting) || null;
          const firstRework = activeCards.find(isRework) || null;
          const currentCard = activeCards.find(card => Array.isArray(card.sessions) && sessionId && card.sessions.includes(sessionId)) || null;
          // 默认选中顺序：上次选中 → 当前会话关联卡 → 第一张待确认 → 第一张待返工 → 第一张进行中。
          const selectedCard = activeCards.find(card => card.id === selectedId)
            || currentCard
            || firstWaiting
            || firstRework
            || activeCards[0]
            || null;
          const selectedStatus = selectedCard ? floatStatusInfo(selectedCard, text) : null;
          const triggerTitle = !loaded ? text.floatLoading : currentCard ? currentCard.title : total > 0 ? text.floatOverallTitle : text.floatEmpty;
          // 徽章优先级：待确认 > 待返工 > 当前卡状态 > 百分比。
          const triggerBadge = waiting > 0
            ? fillTemplate(text.floatWaitingCount, { count: waiting })
            : rework > 0
              ? fillTemplate(text.floatReworkCount, { count: rework })
              : currentCard
                ? floatStatusInfo(currentCard, text).label
                : total > 0 ? `${percent}%` : '—';
          const triggerMeta = fillTemplate(text.floatDoneCount, { done, total })
            + (waiting > 0 ? ` · ${text.floatWaiting} ${waiting}` : '')
            + (rework > 0 ? ` · ${text.floatRework} ${rework}` : '');
          // 状态点颜色按卡片状态取：待确认 brand、待返工 warn、进行中 sub、已完成 line-strong。
          const dotClassFor = card => {
            if (!card) return 'tc-float-dot-sub';
            if (card.completed === true) return 'tc-float-dot-done';
            if (card.machineVerified === true) return 'tc-float-dot-waiting';
            if (Number(card.rejectedCount) > 0) return 'tc-float-dot-rework';
            return 'tc-float-dot-sub';
          };
          const triggerDotClass = waiting > 0
            ? 'tc-float-dot-waiting'
            : rework > 0
              ? 'tc-float-dot-rework'
              : dotClassFor(currentCard);
          // 触发按钮是单行：当前会话卡优先显示卡标题，否则显示总进度标题。
          const triggerHead = !loaded ? text.floatLoading : currentCard ? currentCard.title : text.floatOverallTitle;
          const triggerCount = `${done}/${total}`;
          // 「需要你处理」只列非零项；两项都是 0 时整行不显示。
          const attentionParts = [];
          if (waiting > 0) attentionParts.push(`${text.floatWaiting} ${waiting}`);
          if (rework > 0) attentionParts.push(`${text.floatRework} ${rework}`);
          const needsAction = card => isWaiting(card) || isRework(card);
          const listedCards = onlyAction ? activeCards.filter(needsAction) : activeCards;


          /** 渲染一行「标签 + 文本」块；文本为空时整块不输出。 */
          const floatBlock = (label, value, clamp) => {
            const body = typeof value === 'string' ? value.trim() : '';
            if (!body) return null;
            return h('div', { className: 'tc-float-block' },
              h('span', { className: 'tc-float-block-label' }, label),
              h('p', { className: `tc-float-block-text tc-float-block-text-${clamp}` }, body));
          };

          /** 选中卡片的详情块：按状态只显示「要不要动手」相关的信息。 */
          const renderSelectedCard = card => {
            const status = floatStatusInfo(card, text);
            const sessions = Array.isArray(card.sessions) ? card.sessions : [];
            const phase = card.requiresNewSession ? '' : floatPhaseLabel(card, text);
            const auto = card.autoCheck && typeof card.autoCheck === 'object' ? card.autoCheck : null;
            const briefIssues = card.reworkBrief && typeof card.reworkBrief === 'object' ? Number(card.reworkBrief.issueCount) || 0 : 0;
            // 标题通常由需求截取而来，重复时不再渲染需求，避免同一句话出现两遍。
            const requirement = typeof card.requirement === 'string' ? card.requirement.trim() : '';
            const title = typeof card.title === 'string' ? card.title.trim() : '';
            // 自动标题超过 36 字会带尾部省略号，比对前缀前先剥掉它，否则长需求会重复显示两遍。
            const titleStem = title.replace(/…$/, '');
            const showRequirement = requirement.length > 0
              && requirement !== title
              && !(titleStem && requirement.startsWith(titleStem));
            const metaParts = floatCardMetaParts(card, text, lang);
            const detailButton = h('button', {
              type: 'button',
              className: 'tc-float-btn',
              onClick: () => openFullPanel(card.id),
            }, text.floatGoDetail);

            const body = [];
            const delivery = deliveryInfo(card, text, sharedAutoJudgeEnabled);
            body.push(floatBlock(delivery.summaryLabel, delivery.summary, 3));
            body.push(floatBlock(delivery.checkLabel, delivery.checkSummary, 3));
            if (!delivery.hint && !card.completed && !isWaiting(card) && (delivery.summary || delivery.checkSummary)) {
              body.push(h('p', { className: 'tc-float-note' }, text.reviewUnavailable));
            }
            if (delivery.hint) {
              body.push(h('p', { className: 'tc-float-note' }, delivery.hint));
              body.push(h('div', { className: 'tc-float-card-actions' }, detailButton));
            } else if (isWaiting(card)) {
              body.push(floatBlock(text.floatReasonLabel, auto && auto.reason, 2));
              const sourceBits = [];
              if (auto && auto.model) sourceBits.push(fillTemplate(text.floatJudgeModel, { model: auto.model }));
              sourceBits.push(delivery.passed ? text.machineVerifiedLabel : text.reviewUnavailable);
              body.push(h('div', { className: 'tc-float-inline-meta' }, sourceBits.map((bit, index) => h('span', { key: index }, bit))));
              body.push(h('div', { className: 'tc-float-card-actions' },
                h('button', {
                  type: 'button',
                  className: 'tc-float-btn tc-float-btn-primary',
                  disabled: busyId === card.id,
                  'aria-label': fillTemplate(text.floatConfirmAria, { title: card.title }),
                  onClick: () => { void confirmCard(card); },
                }, busyId === card.id ? text.floatConfirming : text.floatConfirm),
                detailButton));
            } else if (isRework(card)) {
              body.push(floatBlock(text.floatFeedbackLabel, card.lastFeedback, 2));
              if (briefIssues > 0) {
                body.push(h('div', { className: 'tc-float-inline-meta' },
                  h('span', { className: 'tc-float-source' }, fillTemplate(text.floatBriefIssues, { count: briefIssues }))));
              }
              body.push(h('div', { className: 'tc-float-card-actions' },
                h('button', {
                  type: 'button',
                  className: 'tc-float-btn tc-float-btn-primary',
                  onClick: () => openFullPanel(card.id),
                }, text.floatGoRework)));
            } else if (card.completed === true) {
              // 完成方式与完成时间合并成一行，避免两行堆叠。
              const finishedAt = typeof card.completedAt === 'number' && card.completedAt > 0 ? card.completedAt : card.updatedAt;
              const finishedText = formatTime(finishedAt, lang);
              const source = card.overridden || !card.machineVerified ? text.floatCompletedOverride
                : delivery.passed ? text.floatCompletedAuto : text.floatCompletedAgent;
              const doneBits = [`${text.floatCompletedBy}：${source}`];
              if (finishedText) doneBits.push(fillTemplate(text.floatCompletedAtShort, { time: finishedText }));
              body.push(h('div', { className: 'tc-float-inline-meta' }, h('span', null, doneBits.join(' · '))));
              body.push(h('div', { className: 'tc-float-card-actions' }, detailButton));
            } else if (sessions.length > 0) {
              // 阶段只在下方会话行后缀里出现一次，这里不再重复。
              body.push(h('p', { className: 'tc-float-note' }, text.floatInProgress));
            } else {
              body.push(h('p', { className: 'tc-float-note' }, text.floatNotStarted));
              body.push(h('div', { className: 'tc-float-card-actions' },
                h('button', {
                  type: 'button',
                  className: 'tc-float-btn',
                  onClick: () => openFullPanel(card.id),
                }, text.floatGoStart)));
            }

            const cardTone = card.completed === true ? 'done'
              : card.machineVerified === true ? 'waiting'
                : Number(card.rejectedCount) > 0 ? 'rework'
                  : 'doing';
            return h('div', { className: `tc-float-card tc-float-card-${cardTone}` },
              h('div', { className: 'tc-float-card-head' },
                h('span', { className: 'tc-float-card-title' }, card.title),
                h('span', { className: 'tc-float-card-badge' },
                  h('span', { className: `tc-float-dot ${dotClassFor(card)}`, 'aria-hidden': 'true' }),
                  h('span', { className: 'tc-float-badge' }, status.label))),
              metaParts.length > 0
                ? h('div', { className: 'tc-float-cardmeta' }, metaParts.map((part, index) => h('span', {
                    key: index,
                    className: part.overdue ? 'tc-float-cardmeta-overdue' : undefined,
                  }, part.text)))
                : null,
              showRequirement ? h('p', { className: 'tc-float-req' }, requirement) : null,
              sessions.length > 0
                ? h('div', { className: 'tc-float-meta' }, fillTemplate(text.floatSessions, { count: sessions.length }) + (phase ? ` · ${phase}` : ''))
                : null,
              ...body);
          };

          const popover = open ? h('div', {
            id: 'tc-float-popover',
            className: 'tc-float-popover',
            role: 'dialog',
            'aria-label': text.floatPopoverAria,
          },
            h('div', { className: 'tc-float-popover-head' },
              h('span', { className: 'tc-float-popover-title' }, text.floatTitle),
              h('div', { className: 'tc-float-head-actions' },
                h('button', {
                  type: 'button',
                  className: 'tc-float-btn',
                  onClick: openFullPanel,
                }, text.floatOpenFull),
                h('button', {
                  type: 'button',
                  className: 'tc-float-btn tc-float-hide',
                  'aria-label': text.floatHideAria,
                  title: text.floatHideAria,
                  disabled: hidingFloat,
                  onClick: () => { void hideFloatCard(); },
                }, text.floatHide),
                h('button', {
                  type: 'button',
                  className: 'tc-float-btn tc-float-close',
                  'aria-label': text.floatClose,
                  onClick: () => setOpen(false),
                }, '×'))),
            h('div', { className: 'tc-float-overview' },
              h('div', { className: 'tc-float-overview-head' },
                h('span', { className: 'tc-float-overview-title' }, text.floatOverallTitle),
                h('span', { className: 'tc-float-overview-meta' }, fillTemplate(text.floatDoneCount, { done, total }))),
              h('div', {
                className: 'tc-float-bar',
                role: 'progressbar',
                'aria-valuemin': 0,
                'aria-valuemax': total || 1,
                'aria-valuenow': done,
                'aria-label': text.floatOverallTitle,
              }, h('span', { className: 'tc-float-bar-fill', style: { width: `${percent}%` } })),
              h('div', { className: 'tc-float-meta' },
                `${text.floatInProgress} ${doing} · ${text.floatWaiting} ${waiting} · ${text.floatRework} ${rework} · ${text.floatCompleted} ${done}`),
              attentionParts.length > 0
                ? h('button', {
                    type: 'button',
                    className: 'tc-float-attention',
                    onClick: () => {
                      const target = firstWaiting || firstRework;
                      if (target) setSelectedId(target.id);
                      setOpen(true);
                    },
                  },
                    h('span', { className: 'tc-float-attention-text' }, fillTemplate(text.floatAttention, { parts: attentionParts.join(' · ') })),
                    h('span', { className: 'tc-float-attention-go', 'aria-hidden': 'true' }, '›'))
                : null),
            selectedCard
              ? renderSelectedCard(selectedCard)
              : h('div', { className: 'tc-float-block' },
                  h('p', { className: 'tc-float-note' }, text.floatEmpty),
                  h('button', {
                    type: 'button',
                    className: 'tc-float-btn tc-float-btn-primary',
                    onClick: () => openFullPanel(),
                  }, text.floatNewIdea)),
            activeCards.length > 1 || onlyAction
              ? h('div', { className: 'tc-float-list-wrap' },
                  h('div', { className: 'tc-float-list-head' },
                    h('span', { className: 'tc-float-list-heading' }, text.floatListHeading),
                    h('button', {
                      type: 'button',
                      className: 'tc-float-filter',
                      'aria-pressed': onlyAction ? 'true' : 'false',
                      onClick: () => setOnlyAction(value => !value),
                    }, text.floatOnlyAction)),
                  listedCards.length > 0
                    ? h('div', { className: 'tc-float-list' }, listedCards.slice(0, 24).map(card => {
                        const status = floatStatusInfo(card, text);
                        const selected = Boolean(selectedCard && selectedCard.id === card.id);
                        const rowMeta = [];
                        const updated = formatTime(card.updatedAt, lang);
                        if (updated) rowMeta.push(fillTemplate(text.floatUpdatedAt, { time: updated }));
                        const due = typeof card.dueDate === 'string' ? card.dueDate.trim() : '';
                        if (due) rowMeta.push(fillTemplate(text.floatDueShort, { date: due }));
                        if (card.priority === 'high') rowMeta.push(text.priorityHigh);
                        if (sessionId && Array.isArray(card.sessions) && card.sessions.includes(sessionId)) {
                          rowMeta.push(text.floatCurrentSession);
                        }
                        return h('button', {
                          key: card.id,
                          type: 'button',
                          className: `tc-float-row${selected ? ' tc-float-row-selected' : ''}`,
                          'aria-pressed': selected ? 'true' : 'false',
                          onClick: () => setSelectedId(card.id),
                        },
                          h('span', { className: 'tc-float-row-main' },
                            h('span', { className: 'tc-float-row-title' }, card.title),
                            h('span', { className: 'tc-float-row-status' }, status.label)),
                          rowMeta.length > 0 ? h('span', { className: 'tc-float-row-meta' }, rowMeta.join(' · ')) : null);
                      }))
                    : h('p', { className: 'tc-float-note' }, text.floatNoAction),
                  listedCards.length > 24
                    ? h('button', {
                        type: 'button',
                        className: 'tc-float-more',
                        onClick: () => openFullPanel(),
                      }, fillTemplate(text.floatMoreCards, { count: listedCards.length - 24 }))
                    : null)
              : null,
            error
              ? h('div', { className: 'tc-float-error-wrap' },
                  h('p', { className: 'tc-float-error', role: 'alert' }, error),
                  h('button', {
                    type: 'button',
                    className: 'tc-float-btn',
                    onClick: () => { void refresh(); },
                  }, text.floatRetry))
              : null)
            : null;

          return h('div', { className: 'tc-float-root', ref: rootRef },
            h('style', null, FLOAT_CSS),
            h('button', {
              type: 'button',
              className: 'tc-float-trigger',
              'aria-expanded': open ? 'true' : 'false',
              'aria-controls': 'tc-float-popover',
              'aria-label': text.floatExpandAria,
              onClick: () => setOpen(previous => !previous),
            },
              h('span', { className: 'tc-float-top' },
                h('span', { className: `tc-float-dot ${triggerDotClass}`, 'aria-hidden': 'true' }),
                h('span', { className: 'tc-float-title' }, triggerHead),
                h('span', { className: 'tc-float-count' }, triggerCount),
                h('span', { className: `tc-float-badge${waiting > 0 ? ' tc-float-badge-attention' : ''}` }, triggerBadge),
                h('span', { className: `tc-float-chevron${open ? ' tc-float-chevron-open' : ''}` })),
              // 底部通栏进度线：贴住圆角，替代原来的小进度条。
              h('span', { className: 'tc-float-track', 'aria-hidden': 'true' },
                h('span', { className: 'tc-float-track-fill', style: { width: `${percent}%` } }))),
            popover);
        }

        let disposeSidebar = null;
        let disposeMain = null;
        let disposeSettingsSection = null;
        let disposeFloatCard = null;
        let currentLocation = null;
        let mainMountCount = 0;
        let placementClosed = false;

        function MainTaskCardsView(props) {
          useEffect(() => {
            mainMountCount += 1;
            return () => { mainMountCount = Math.max(0, mainMountCount - 1); };
          }, []);
          return h(TaskCardsPanel, { ...props, onEntryLocation: syncEntryLocation });
        }

        function SettingsTaskCardsView(props) {
          return h(TaskCardsPanel, { ...props, onEntryLocation: syncEntryLocation });
        }

        function RightbarTaskCardsView(props) {
          return h(TaskCardsPanel, { ...props, compact: true, onEntryLocation: syncEntryLocation });
        }

        /** 把「做出来」注册成 DSH 原生右侧栏的 tab 与引导页小卡片；旧宿主没有服务时静默跳过。 */
        function registerRightbarTab() {
          if (typeof ctx.inject !== 'function') return;
          try {
            ctx.inject(['sidebarRightTabs'], sctx => {
              sctx.effect(() => {
                const tabs = typeof sctx.get === 'function' ? sctx.get('sidebarRightTabs') : sctx.sidebarRightTabs;
                if (!tabs || typeof tabs.register !== 'function') return undefined;
                const disposeType = tabs.register({
                  id: RIGHTBAR_TAB_ID,
                  kind: RIGHTBAR_TAB_KIND,
                  priority: 'extension',
                  title: () => dictFor(locale).title,
                  guide: [{
                    id: 'makeit',
                    order: 55,
                    title: () => dictFor(locale).title,
                    description: () => dictFor(locale).rightbarGuideDescription,
                    icon: TaskCardsIcon,
                  }],
                });
                let disposeBody = null;
                try {
                  disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
                    name: 'sidebar.right.pane.tab',
                    key: RIGHTBAR_TAB_ID,
                  }, RightbarTaskCardsView));
                } catch (error) {
                  if (typeof disposeType === 'function') disposeType();
                  throw error;
                }
                return () => {
                  if (typeof disposeBody === 'function') disposeBody();
                  if (typeof disposeType === 'function') disposeType();
                };
              }, 'dsh-makeit: rightbar tab');
            });
          } catch {
            // 旧版 DSH 没有 sidebarRightTabs 服务，左侧栏与设置页入口不受影响。
          }
        }

        /** 正在显示任务卡片主面板时切回会话区域，避免注销入口后留下空白页。 */
        const resetOwnedMainPanel = () => {
          if (mainMountCount <= 0) return;
          try {
            const layout = (typeof ctx.get === 'function' ? ctx.get('layout') : undefined) ?? ctx.layout;
            if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(null);
          } catch {
            // 宿主未暴露 layout 服务时由外壳自行处理失效面板。
          }
        };

        /** 按设置挂载或注销侧栏、主面板与设置页入口；位置变更不需重载插件。 */
        function syncEntryLocation(value) {
          if (placementClosed) return;
          const next = ENTRY_LOCATION_VALUES.includes(value) ? value : 'both';
          if (currentLocation === next) return;
          const previous = currentLocation;
          currentLocation = next;
          const wantSidebar = next === 'both' || next === 'sidebar';
          const wantSettings = next === 'both' || next === 'settings';
          if (wantSidebar && !disposeSidebar) {
            disposeMain = ctx.slots.inject('main', () => ctx.slots.register({
              name: 'main',
              key: 'makeit',
            }, MainTaskCardsView));
            disposeSidebar = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
              name: 'sidebar.panellist',
              id: 'makeit',
              order: 16,
              label: slotLabel,
            }, TaskCardsIcon));
          } else if (!wantSidebar) {
            if (previous === 'both' || previous === 'sidebar') resetOwnedMainPanel();
            if (disposeSidebar) {
              try { disposeSidebar(); } catch {}
              disposeSidebar = null;
            }
            if (disposeMain) {
              try { disposeMain(); } catch {}
              disposeMain = null;
            }
          }
          if (wantSettings && !disposeSettingsSection) {
            try {
              disposeSettingsSection = ctx.slots.inject('settings.section', () => ctx.slots.register({
                name: 'settings.section',
                id: 'dsh-makeit',
                order: 40,
                label: () => dictFor(locale).title,
              }, SettingsTaskCardsView));
            } catch {
              disposeSettingsSection = null;
            }
          } else if (!wantSettings && disposeSettingsSection) {
            try { disposeSettingsSection(); } catch {}
            disposeSettingsSection = null;
          }
        }

        ctx.effect(() => {
          let stopped = false;
          syncEntryLocation('both');
          // 首屏读一次持久化位置，避免必须打开面板后才知道入口该出现在哪里。
          void (async () => {
            try {
              const startupContext = browserContext(ctx);
              const response = await fetch(API_URL, {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { accept: 'application/json', 'content-type': 'application/json' },
                body: JSON.stringify({
                  action: 'settings',
                  ...(startupContext.sessionId ? { sessionId: startupContext.sessionId } : {}),
                }),
              });
              if (!response.ok) return;
              const data = await response.json();
              if (!stopped && data && data.ok && data.settings) {
                setSharedUiSettings(normalizeSettings(data.settings));
                syncEntryLocation(data.settings.entryLocation);
                syncFloatCard(data.settings.floatCardEnabled !== false);
              }
            } catch {
              // API 暂不可用时保留默认双入口；面板内的设置加载会再次同步。
            }
          })();
          return () => {
            stopped = true;
            placementClosed = true;
            if (currentLocation === 'both' || currentLocation === 'sidebar') resetOwnedMainPanel();
            if (disposeSidebar) {
              try { disposeSidebar(); } catch {}
              disposeSidebar = null;
            }
            if (disposeMain) {
              try { disposeMain(); } catch {}
              disposeMain = null;
            }
            if (disposeSettingsSection) {
              try { disposeSettingsSection(); } catch {}
              disposeSettingsSection = null;
            }
          };
        }, 'dsh-makeit: entry placement');

        /**
         * 按设置挂载/卸载对话页右上角的悬浮进度卡。
         * 关闭时立即 dispose，重新打开时重新注册，不需要重载插件。
         * @param {boolean} enabled 是否显示悬浮卡
         */
        function syncFloatCard(enabled) {
          const want = enabled !== false;
          if (!want) {
            if (disposeFloatCard) {
              const dispose = disposeFloatCard;
              disposeFloatCard = null;
              try {
                if (typeof dispose === 'function') dispose();
              } catch {
                // 卸载失败不影响其他入口。
              }
            }
            return;
          }
          if (disposeFloatCard) return;
          if (!ctx.slots || typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') return;
          try {
            disposeFloatCard = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
              name: 'conversation.session.header.utilities',
              id: 'dsh-makeit/float-progress',
              order: 15,
              inject: sessionId => ({ sessionId }),
            }, FloatProgressCard));
          } catch {
            // 不支持的宿主只失去悬浮卡，不影响其他入口。
            disposeFloatCard = null;
          }
        }

        registerRightbarTab();
        // 默认先挂载，避免首屏设置读取完成前空一拍。
        syncFloatCard(true);
      },
    };
  },
});
