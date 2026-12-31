/**
 * dsh-makeit（做出来 / MakeIt）Host half（深寻 Harness 插件）：
 * - 注册 makeit 工具，让 Agent 读取/创建任务卡片、提供证据并报验；
 * - 监听宿主 session/event，回合正常结束后独立复核，最终由用户签收；
 * - 提供 /makeit/api 给卡片 UI：现有会话列表/纳入感知、需求澄清、新建/返工；
 * - 「不满意 / 检查不通过」时取消勾选、按原始需求反馈生成新提示词，创建新会话并发送。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { execFile } from 'node:child_process';
import z from '@deepseek-ai/schemastery';
import {
  TaskCardStore, MAX_FEEDBACK_CHARS, MAX_REQUIREMENT_CHARS, MAX_SUMMARY_CHARS, MAX_TITLE_CHARS,
  cleanText, buildInitialPromptText, normalizeNotDoing, normalizeCardAttachments,
  normalizeAcceptanceItems, syncAcceptanceItems,
} from './lib/store.js';
import { countPromptTokensDetailed } from './lib/token-count.js';
import { predictInput } from './lib/predict.js';
import { TaskCardOperations, publicCard, listCard } from './lib/operations.js';
import { createTaskCardsHandler } from './lib/http.js';
import { createModelRunner, resolveDefaultRoute, resolveSessionModelRoute } from './lib/llm.js';
import { configureAndPromptCreatedSession, waitForAgent, applyDirectiveMode } from './lib/session-start.js';
import { scanSkills } from './lib/skills-scan.js';
import { rankSkillsForPrompt, normalizeSkillRecommendationCount } from './lib/skill-rank.js';
import {
  clarifyRequirement,
  combineAnswersIntoRequirement,
  normalizeClarifyHistory,
  normalizeUiLanguage,
  buildReframePrompt,
  parseReframeResponse,
} from './lib/clarify.js';
import { buildRetroPrompt, parseRetroResponse } from './lib/retro.js';
import {
  buildSplitPlanPrompt,
  parseSplitPlanResponse,
} from './lib/split.js';
import { researchRequirement, normalizeResearch, researchCacheKey, runMultiRoundResearch } from './lib/research.js';
import { createSttService } from './lib/stt.js';
import { createAttachmentRegistry, readHostAttachmentLimits } from './lib/attachments.js';
import { WorkJobManager } from './lib/jobs.js';
import { generateReworkBrief } from './lib/rework.js';
import { deriveAcceptanceItems } from './lib/acceptance.js';
import { analyzeSessionEvents, judgeCompletion } from './lib/judge.js';
import { SessionPerceptor } from './lib/perception.js';
import {
  ENTRY_LOCATIONS,
  CLARIFY_MODES,
  SETTING_DEFAULTS,
  SETTING_RULES,
  readSettings,
  validateSettingsPatch,
  resolveDataFilePath,
} from './lib/settings.js';
import { listModelCatalog, checkModelSelection, selectedModelRoute, createModelCatalogCache } from './lib/model-catalog.js';
import { listWebSearchProviders, createResearchWeb } from './lib/web-providers.js';
import { deleteDshSessions } from './lib/session-delete.js';
import { EvolutionStore, selectPromptRules } from './lib/evolution.js';
import { extractJsonObject } from './lib/json-util.js';

export const name = 'dsh-makeit';
export const inject = ['tools', 'webServer'];

/** 按澄清模式计算本次澄清策略：light 固定最多 1 轮、最多 3 题；thorough 沿用可配置轮数/题数。 */
export function clarifyPolicy(active, input) {
  const settings = active && typeof active === 'object' ? active : {};
  const positive = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);
  if (settings.clarifyMode === 'thorough') {
    const autoRounds = typeof settings.clarifyAutoRounds === 'boolean'
      ? settings.clarifyAutoRounds
      : SETTING_DEFAULTS.clarifyAutoRounds;
    return {
      mode: 'thorough',
      autoRounds: autoRounds && input?.autoRounds !== false,
      maxRounds: positive(settings.clarifyMaxRounds, SETTING_DEFAULTS.clarifyMaxRounds),
      maxQuestions: positive(settings.clarifyMaxQuestions, SETTING_DEFAULTS.clarifyMaxQuestions),
    };
  }
  return {
    mode: 'light',
    autoRounds: false,
    maxRounds: 2,
    maxQuestions: Math.min(3, positive(settings.clarifyMaxQuestions, SETTING_DEFAULTS.clarifyMaxQuestions)),
  };
}

/**
 * 插件设置 schema：DSH 用它校验 profile 配置并生成设置项目。
 * 每个字段都是 volatile，保存后通过活引用就地生效，不重启插件。
 */
export const Config = z.object({
  clarifyEnabled: z.boolean().default(SETTING_DEFAULTS.clarifyEnabled).volatile(),
  clarifyMode: z.union(CLARIFY_MODES).default(SETTING_DEFAULTS.clarifyMode).volatile(),
  clarifyAutoRounds: z.boolean().default(SETTING_DEFAULTS.clarifyAutoRounds).volatile(),
  clarifyMaxRounds: z.number().step(1)
    .min(SETTING_RULES.clarifyMaxRounds.min)
    .max(SETTING_RULES.clarifyMaxRounds.max)
    .default(SETTING_DEFAULTS.clarifyMaxRounds)
    .volatile(),
  clarifyMaxQuestions: z.number().step(1)
    .min(SETTING_RULES.clarifyMaxQuestions.min)
    .max(SETTING_RULES.clarifyMaxQuestions.max)
    .default(SETTING_DEFAULTS.clarifyMaxQuestions)
    .volatile(),
  autoJudgeEnabled: z.boolean().default(SETTING_DEFAULTS.autoJudgeEnabled).volatile(),
  existingPageSize: z.number().step(1)
    .min(SETTING_RULES.existingPageSize.min)
    .max(SETTING_RULES.existingPageSize.max)
    .default(SETTING_DEFAULTS.existingPageSize)
    .volatile(),
  pollIntervalMs: z.number().step(1)
    .min(SETTING_RULES.pollIntervalMs.min)
    .max(SETTING_RULES.pollIntervalMs.max)
    .default(SETTING_DEFAULTS.pollIntervalMs)
    .volatile(),
  modelTimeoutMs: z.number().step(1)
    .min(SETTING_RULES.modelTimeoutMs.min)
    .max(SETTING_RULES.modelTimeoutMs.max)
    .default(SETTING_DEFAULTS.modelTimeoutMs)
    .volatile(),
  defaultStartNewSession: z.boolean().default(SETTING_DEFAULTS.defaultStartNewSession).volatile(),
  dataFile: z.string().default(SETTING_DEFAULTS.dataFile).volatile(),
  modelProvider: z.string().default(SETTING_DEFAULTS.modelProvider).volatile(),
  modelName: z.string().default(SETTING_DEFAULTS.modelName).volatile(),
  judgeModelProvider: z.string().default(SETTING_DEFAULTS.judgeModelProvider).volatile(),
  judgeModelName: z.string().default(SETTING_DEFAULTS.judgeModelName).volatile(),
  researchEnabled: z.boolean().default(SETTING_DEFAULTS.researchEnabled).volatile(),
  researchMaxQueries: z.number().step(1)
    .min(SETTING_RULES.researchMaxQueries.min)
    .max(SETTING_RULES.researchMaxQueries.max)
    .default(SETTING_DEFAULTS.researchMaxQueries)
    .volatile(),
  researchMaxSources: z.number().step(1)
    .min(SETTING_RULES.researchMaxSources.min)
    .max(SETTING_RULES.researchMaxSources.max)
    .default(SETTING_DEFAULTS.researchMaxSources)
    .volatile(),
  researchSearchProvider: z.string().default(SETTING_DEFAULTS.researchSearchProvider).volatile(),
  entryLocation: z.union(ENTRY_LOCATIONS).default(SETTING_DEFAULTS.entryLocation).volatile(),
  uiLanguage: z.union(['auto', 'zh', 'en']).default(SETTING_DEFAULTS.uiLanguage).volatile(),
  floatCardEnabled: z.boolean().default(SETTING_DEFAULTS.floatCardEnabled).volatile(),
  inputPredictionEnabled: z.boolean().default(SETTING_DEFAULTS.inputPredictionEnabled).volatile(),
  defaultAgentPreset: z.string().default(SETTING_DEFAULTS.defaultAgentPreset).volatile(),
  defaultPermissionPreset: z.string().default(SETTING_DEFAULTS.defaultPermissionPreset).volatile(),
  defaultWorkspaceId: z.string().default(SETTING_DEFAULTS.defaultWorkspaceId).volatile(),
  maxConcurrentJobs: z.number().step(1)
    .min(SETTING_RULES.maxConcurrentJobs.min)
    .max(SETTING_RULES.maxConcurrentJobs.max)
    .default(SETTING_DEFAULTS.maxConcurrentJobs)
    .volatile(),
  sttEngine: z.string().default(SETTING_DEFAULTS.sttEngine).volatile(),
  sttProviderId: z.string().default(SETTING_DEFAULTS.sttProviderId).volatile(),
  sttLanguage: z.string().default(SETTING_DEFAULTS.sttLanguage).volatile(),
  sttCommand: z.string().default(SETTING_DEFAULTS.sttCommand).volatile(),
  sttPythonPath: z.string().default(SETTING_DEFAULTS.sttPythonPath).volatile(),
  sttModelDir: z.string().default(SETTING_DEFAULTS.sttModelDir).volatile(),
  visionBaseUrl: z.string().default(SETTING_DEFAULTS.visionBaseUrl).volatile(),
  visionModel: z.string().default(SETTING_DEFAULTS.visionModel).volatile(),
  visionApiKey: z.string().default(SETTING_DEFAULTS.visionApiKey).volatile(),
  sttTimeoutMs: z.number().step(1)
    .min(SETTING_RULES.sttTimeoutMs.min)
    .max(SETTING_RULES.sttTimeoutMs.max)
    .default(SETTING_DEFAULTS.sttTimeoutMs)
    .volatile(),
  attachmentPython: z.string().default(SETTING_DEFAULTS.attachmentPython).volatile(),
  attachmentMaxFileMB: z.number().step(1)
    .min(SETTING_RULES.attachmentMaxFileMB.min)
    .max(SETTING_RULES.attachmentMaxFileMB.max)
    .default(SETTING_DEFAULTS.attachmentMaxFileMB)
    .volatile(),
  attachmentMaxTotalMB: z.number().step(1)
    .min(SETTING_RULES.attachmentMaxTotalMB.min)
    .max(SETTING_RULES.attachmentMaxTotalMB.max)
    .default(SETTING_DEFAULTS.attachmentMaxTotalMB)
    .volatile(),
  attachmentContextChars: z.number().step(1)
    .min(SETTING_RULES.attachmentContextChars.min)
    .max(SETTING_RULES.attachmentContextChars.max)
    .default(SETTING_DEFAULTS.attachmentContextChars)
    .volatile(),
  attachmentMaxSingleChars: z.number().step(1)
    .min(SETTING_RULES.attachmentMaxSingleChars.min)
    .max(SETTING_RULES.attachmentMaxSingleChars.max)
    .default(SETTING_DEFAULTS.attachmentMaxSingleChars)
    .volatile(),
  researchMaxRounds: z.number().step(1)
    .min(SETTING_RULES.researchMaxRounds.min)
    .max(SETTING_RULES.researchMaxRounds.max)
    .default(SETTING_DEFAULTS.researchMaxRounds)
    .volatile(),
  researchTimeoutMs: z.number().step(1)
    .min(SETTING_RULES.researchTimeoutMs.min)
    .max(SETTING_RULES.researchTimeoutMs.max)
    .default(SETTING_DEFAULTS.researchTimeoutMs)
    .volatile(),
  skillRecommendationCount: z.number().step(1)
    .min(SETTING_RULES.skillRecommendationCount.min)
    .max(SETTING_RULES.skillRecommendationCount.max)
    .default(SETTING_DEFAULTS.skillRecommendationCount)
    .volatile(),
});

// defineTool 使用作者态 value schema：属性级 required 布尔值会编译成父级 required 数组；
// type:'json' 表示任意 JSON（含 null），适合 research/reworkBrief/observation/autoCheck 等可空字段。
const PUBLIC_CARD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    requirement: { type: 'string', required: true },
    completed: { type: 'boolean', required: true },
    machineVerified: { type: 'boolean', required: true },
    humanApproved: { type: 'boolean', required: true },
    overridden: { type: 'boolean', required: true },
    rejectedCount: { type: 'number', required: true },
    priority: { type: 'string', required: true },
    dueDate: { type: 'string', required: true },
    archived: { type: 'boolean', required: true },
    launchTarget: { type: 'string', required: true },
    workspaceId: { type: 'string', required: true },
    agentPreset: { type: 'string', required: true },
    permissionPreset: { type: 'string', required: true },
    sessionModelProvider: { type: 'string', required: true },
    sessionModelName: { type: 'string', required: true },
    parentSessionId: { type: 'string', required: true },
    parentId: { type: 'string', required: true },
    stepIndex: { type: 'integer', required: true },
    sessions: { type: 'array', required: true, items: { type: 'string' } },
    requiresNewSession: { type: 'boolean' },
    research: { type: 'json', required: true },
    reworkBrief: { type: 'json', required: true },
    reworkCategoryCounts: { type: 'json' },
    retroNote: { type: 'json' },
    acceptanceItems: { type: 'json' },
    acceptance: { type: 'json' },
    createdAt: { type: 'number', required: true },
    updatedAt: { type: 'number', required: true },
    completionSummary: { type: 'string' },
    lastFeedback: { type: 'string' },
    completionSource: { type: 'string' },
    revision: { type: 'integer' },
    deletedAt: { type: 'json' },
    completedAt: { type: 'json' },
    observation: { type: 'json' },
    autoCheck: { type: 'json' },
    skills: { type: 'array', required: true, items: { type: 'string' } },
    notDoing: { type: 'json' },
    clarifyStats: { type: 'json' },
    directiveMode: { type: 'string', required: true },
    directiveText: { type: 'string', required: true },
    directiveStatus: { type: 'string', required: true },
    attachments: { type: 'json' },
    workJobId: { type: 'string' },
    lastPromptTokenMetadata: { type: 'json' },
  },
};

const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    message: { type: 'string', required: true },
    card: PUBLIC_CARD_SCHEMA,
    // listCard 不携带执行模式正文，单卡仍须返回 directiveText。
    cards: {
      type: 'array',
      items: {
        ...PUBLIC_CARD_SCHEMA,
        properties: { ...PUBLIC_CARD_SCHEMA.properties, directiveText: { type: 'string' } },
      },
    },
    sessionId: { type: 'string' },
    prompt: { type: 'string' },
    promptTokenMetadata: { type: 'json' },
    startError: { type: 'string' },
  },
};

function statusLabel(card) {
  if (card.completed) return card.machineVerified ? '已完成' : '已完成（人工覆写）';
  if (card.requiresNewSession) return '需求已修改，需开启新会话';
  if (card.machineVerified) return '待人工确认';
  switch (card.autoCheck?.status) {
    case 'pending': return '已报验，待独立复核';
    case 'evaluating': return '复核中';
    case 'incomplete': return '复核未通过';
    case 'uncertain': return '待核实';
    case 'skipped': return '已跳过自动判断';
    case 'error': return '自动判断出错';
  }
  return card.rejectedCount > 0 ? '待返工' : '进行中';
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function clipEnvText(value, max = 120) {
  const text = String(value ?? '').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** 执行一条短命令并收集 stdout/stderr；超时或启动失败都作为结果返回，不抛错。 */
function runEnvironmentCommand(command, args, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      execFile(command, args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      }, (error, stdout, stderr) => {
        finish({
          ok: !error,
          error,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        });
      });
    } catch (error) {
      finish({ ok: false, error, stdout: '', stderr: '' });
    }
  });
}

/**
 * 检测本机能力（Python 文档解析库、ffmpeg、本地语音转写、视觉接口）。
 * 逐项独立 try/catch 与超时，返回固定形状，永不抛错。
 */
export async function environmentCheck({ settings = SETTING_DEFAULTS, sttService = null } = {}) {
  const active = settings && typeof settings === 'object' ? { ...SETTING_DEFAULTS, ...settings } : { ...SETTING_DEFAULTS };
  const safe = async (task, fallbackDetail) => {
    try {
      return await task();
    } catch {
      return { ok: false, detail: fallbackDetail };
    }
  };

  const checkPython = async () => {
    const configured = typeof active.attachmentPython === 'string' ? active.attachmentPython.trim() : '';
    const python = configured || 'python';
    const result = await runEnvironmentCommand(
      python,
      ['-c', "import importlib.util as u; print(('docx' if u.find_spec('docx') else '-') + ' ' + ('fitz' if u.find_spec('fitz') else '-'))"],
      5000,
    );
    if (!result.ok) {
      const message = errorMessage(result.error || result.stderr || '');
      const missing = result.error?.code === 'ENOENT'
        || /ENOENT|not recognized|no such file|找不到|不是内部或外部命令/i.test(message);
      if (missing) {
        return { ok: false, detail: '未找到 Python，可在设置里填写解释器路径（DOCX 仍有纯 Node 兜底）' };
      }
      return { ok: false, detail: `Python 检测失败：${clipEnvText(message || '未知错误', 120)}` };
    }
    const firstLine = String(result.stdout || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
    const tokens = firstLine.split(/\s+/).filter(Boolean);
    const hasDocx = tokens.includes('docx');
    const hasFitz = tokens.includes('fitz');
    return {
      ok: hasDocx || hasFitz,
      detail: `python-docx ${hasDocx ? '✓' : '✗'}${hasDocx ? '' : '（pip install python-docx）'} · pymupdf ${hasFitz ? '✓' : '✗'}${hasFitz ? '' : '（pip install pymupdf）'}`,
    };
  };

  const checkFfmpeg = async () => {
    const configured = typeof process.env.MAKEIT_FFMPEG === 'string' ? process.env.MAKEIT_FFMPEG.trim() : '';
    const command = configured || 'ffmpeg';
    const result = await runEnvironmentCommand(command, ['-version'], 5000);
    if (!result.ok) return { ok: false, detail: '未找到 ffmpeg' };
    const firstLine = String(result.stdout || result.stderr || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
    return { ok: true, detail: clipEnvText(firstLine || 'ffmpeg 可用', 120) };
  };

  const checkWhisper = async () => {
    const service = sttService || createSttService(null, () => active);
    const caps = service.capabilities();
    const engine = (Array.isArray(caps?.engines) ? caps.engines : []).find(item => item && item.id === 'local-whisper');
    if (engine && engine.available === true) {
      const python = engine.python || active.sttPythonPath || 'python';
      const modelDir = engine.modelDir || active.sttModelDir || 'small';
      return { ok: true, detail: `本地 faster-whisper 可用（Python: ${python}，模型: ${modelDir}）`.slice(0, 160) };
    }
    return { ok: false, detail: clipEnvText((engine && engine.reason) || '未找到本地 faster-whisper', 160) };
  };

  const checkVision = async () => {
    const baseRaw = typeof active.visionBaseUrl === 'string' ? active.visionBaseUrl.trim() : '';
    const model = typeof active.visionModel === 'string' ? active.visionModel.trim() : '';
    let baseUrl = '';
    if (baseRaw && model) {
      try {
        const parsed = new URL(baseRaw);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') baseUrl = baseRaw.replace(/\/+$/, '');
      } catch {
        baseUrl = '';
      }
    }
    if (!baseUrl || !model) return { ok: false, detail: '未配置' };
    const headers = {};
    const apiKey = typeof active.visionApiKey === 'string' ? active.visionApiKey.trim() : '';
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    try {
      const response = await fetch(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(2500) });
      if (response && response.ok) return { ok: true, detail: `已配置：${model}（接口可用）` };
      return { ok: false, detail: `已配置：${model}（接口不可达）` };
    } catch {
      return { ok: false, detail: `已配置：${model}（接口不可达）` };
    }
  };

  const [python, ffmpeg, whisper, vision] = await Promise.all([
    safe(checkPython, 'Python 检测失败'),
    safe(checkFfmpeg, '未找到 ffmpeg'),
    safe(checkWhisper, '本地语音转写检测失败'),
    safe(checkVision, '视觉接口检测失败'),
  ]);
  return { ok: true, python, ffmpeg, whisper, vision };
}

function workspaceMissing(error) {
  if (error?.code === 'workspace/not-found') return true;
  const message = String(error?.message ?? '');
  return /workspace/i.test(message) && /not found/i.test(message);
}

function getOptionalService(ctx, serviceName) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined;
  } catch {
    return undefined;
  }
}

/** 读取宿主当前健康的 Agent 预设目录（用于“模式”下拉）。 */
async function loadAgentPresets(ctx) {
  const service = getOptionalService(ctx, 'agentPresets');
  if (!service) return { presets: [], error: '当前 DSH 环境缺少 agentPresets 服务' };
  try {
    const roster = typeof service.remoteExportList === 'function'
      ? await service.remoteExportList()
      : (typeof service.list === 'function' ? { presets: await service.list() } : null);
    if (!roster || !Array.isArray(roster.presets)) throw new Error('预设目录返回格式无效');
    const presets = roster.presets
      .filter(preset => preset && typeof preset.id === 'string' && preset.id.length > 0 && !preset.broken)
      .map(preset => ({
        id: preset.id,
        name: typeof preset.name === 'string' && preset.name.trim() ? preset.name.trim() : preset.id,
        ...(typeof preset.description === 'string' && preset.description.trim() ? { description: preset.description.trim() } : {}),
        isDefault: preset.isDefault === true,
      }));
    return { presets, error: '' };
  } catch (error) {
    return { presets: [], error: errorMessage(error) };
  }
}

/** 读取宿主权限预设目录（只读；保存/启动时校验所选键是否存在）。 */
function loadPermissionCatalog(ctx) {
  const service = getOptionalService(ctx, 'permissionPresets');
  if (!service || typeof service.catalog !== 'function') {
    return { options: [], defaultPreset: '', error: '当前 DSH 环境缺少 permissionPresets 服务' };
  }
  try {
    const catalog = service.catalog();
    const options = (Array.isArray(catalog?.options) ? catalog.options : [])
      .filter(option => option && typeof option.value === 'string' && option.value.length > 0)
      .map(option => ({
        value: option.value,
        name: typeof option.name === 'string' && option.name.trim() ? option.name.trim() : option.value,
        ...(typeof option.description === 'string' && option.description.trim() ? { description: option.description.trim() } : {}),
      }));
    return {
      options,
      defaultPreset: typeof catalog?.defaultPreset === 'string' ? catalog.defaultPreset : '',
      error: '',
    };
  } catch (error) {
    return { options: [], defaultPreset: '', error: errorMessage(error) };
  }
}

/** 读取宿主已登记的具名工作区目录。 */
function loadWorkspaceCatalog(ctx) {
  const registry = getOptionalService(ctx, 'workspaceRegistry');
  if (!registry || typeof registry.list !== 'function') {
    return { options: [], error: '当前 DSH 环境缺少 workspaceRegistry 服务' };
  }
  try {
    const options = registry.list()
      .filter(workspace => workspace && typeof workspace.id === 'string')
      .map(workspace => ({
        id: workspace.id,
        title: typeof workspace.title === 'string' && workspace.title.trim() ? workspace.title.trim() : workspace.id,
        path: typeof workspace.path === 'string' ? workspace.path : '',
      }));
    return { options, error: '' };
  } catch (error) {
    return { options: [], error: errorMessage(error) };
  }
}

function workspaceIdOfSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return '';
  const registry = getOptionalService(ctx, 'workspaceRegistry');
  if (!registry || typeof registry.list !== 'function') return '';
  try {
    const match = registry.list().find(workspace => Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId));
    return match && typeof match.id === 'string' ? match.id : '';
  } catch {
    return '';
  }
}

function currentSessionLaunchInfo(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const live = getOptionalService(ctx, 'sessions')?.get?.(sessionId);
  let permissionPreset = '';
  if (live) {
    try {
      permissionPreset = getOptionalService(ctx, 'permissionPresets')?.current?.(live) ?? '';
    } catch {
      permissionPreset = '';
    }
  }
  return {
    sessionId,
    workspaceId: workspaceIdOfSession(ctx, sessionId),
    permissionPreset: typeof permissionPreset === 'string' ? permissionPreset : '',
  };
}

async function listParentSessionOptions(ctx) {
  const sessionService = getOptionalService(ctx, 'sessions');
  const projections = getOptionalService(ctx, 'sessionProjections');
  const agents = getOptionalService(ctx, 'agents');
  const registry = getOptionalService(ctx, 'workspaceRegistry');
  const permissions = getOptionalService(ctx, 'permissionPresets');
  const archived = new Set(Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : []);
  const liveSessions = typeof sessionService?.list === 'function' ? sessionService.list() : [];
  const keys = typeof projections?.summaryKeys === 'function'
    ? projections.summaryKeys()
    : ['title', 'permissions'];
  const items = [];
  for (const session of Array.isArray(liveSessions) ? liveSessions : []) {
    const header = session?.header ?? session;
    if (!header || typeof header.id !== 'string' || archived.has(header.id)) continue;
    if (header.origin === 'subagent' || header.origin === 'side') continue;
    let title = '';
    let permissionPreset = '';
    if (projections && typeof projections.getProjections === 'function') {
      try {
        const block = projections.getProjections(session, keys);
        const value = block?.values ?? block;
        if (typeof value?.title === 'string') title = value.title.trim();
        if (value?.permissions && typeof value.permissions.currentValue === 'string') permissionPreset = value.permissions.currentValue;
      } catch {
        // 投影不可用时只保留会话 ID 兜底。
      }
    }
    if (!title) title = `会话 ${header.id.slice(-8)}`;
    const agent = typeof agents?.get === 'function' ? agents.get(header.id) : undefined;
    if (!permissionPreset && agent && typeof permissions?.current === 'function') {
      try {
        permissionPreset = permissions.current(agent.session) || '';
      } catch {
        permissionPreset = '';
      }
    }
    const running = agent?.status === 'running';
    items.push({
      sessionId: header.id,
      title: title.slice(0, 120),
      cwd: typeof header.cwd === 'string' ? header.cwd : '',
      running,
      permissionPreset,
      updatedAt: typeof header.createdAt === 'number' ? header.createdAt : 0,
    });
  }
  items.sort((left, right) => Number(right.running) - Number(left.running) || right.updatedAt - left.updatedAt);
  return items.slice(0, 16);
}

async function launchOptionsFor(ctx, active, sessionId) {
  const agents = await loadAgentPresets(ctx);
  const permissions = loadPermissionCatalog(ctx);
  const workspaces = loadWorkspaceCatalog(ctx);
  const parentSessions = await listParentSessionOptions(ctx);
  const subagents = getOptionalService(ctx, 'subagents');
  return {
    agentPresets: agents.presets,
    permissionPresets: {
      options: permissions.options,
      defaultPreset: permissions.defaultPreset,
      ...(permissions.error ? { error: permissions.error } : {}),
    },
    workspaces: workspaces.options,
    defaults: {
      agentPreset: active.defaultAgentPreset,
      permissionPreset: active.defaultPermissionPreset,
      workspaceId: active.defaultWorkspaceId,
    },
    current: currentSessionLaunchInfo(ctx, sessionId),
    parentSessions,
    subagentsAvailable: Boolean(
      subagents
      && typeof subagents.startActivation === 'function'
      && typeof subagents.getProvider === 'function'
      && subagents.getProvider('spawn'),
    ),
    ...((agents.error || workspaces.error) ? { warnings: [agents.error, workspaces.error].filter(Boolean) } : {}),
  };
}

async function validateLaunchSelections(ctx, { agentPreset, permissionPreset, workspaceId }) {
  const preset = typeof agentPreset === 'string' ? agentPreset.trim() : '';
  if (preset) {
    const agents = await loadAgentPresets(ctx);
    if (agents.error) throw new Error(`无法读取会话模式目录：${agents.error}`);
    if (!agents.presets.some(item => item.id === preset)) throw new Error(`所选会话模式不存在或不可用：${preset}`);
  }
  const permission = typeof permissionPreset === 'string' ? permissionPreset.trim() : '';
  if (permission) {
    const catalog = loadPermissionCatalog(ctx);
    if (catalog.error) throw new Error(`无法读取会话权限目录：${catalog.error}`);
    if (!catalog.options.some(item => item.value === permission)) throw new Error(`所选会话权限不存在或不可用：${permission}`);
  }
  const workspace = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : 'auto';
  if (workspace !== 'auto' && workspace !== 'none') {
    const workspaces = loadWorkspaceCatalog(ctx);
    if (workspaces.error) throw new Error(`无法读取工作区目录：${workspaces.error}`);
    if (!workspaces.options.some(item => item.id === workspace)) throw new Error(`所选工作区不存在或已移除：${workspace}`);
  }
}

/**
 * 保存设置前校验本次实际改动的默认新会话配置。
 * 历史配置指向的 preset/workspace/permission 可能已从宿主消失；若未改动就跳过校验，
 * 避免这些陈旧默认值把保存其他设置（如模型、搜索提供方）一起卡死。
 */
async function validateLaunchDefaults(ctx, settings, current = {}) {
  const previous = current && typeof current === 'object' ? current : {};
  const preset = typeof settings.defaultAgentPreset === 'string' ? settings.defaultAgentPreset.trim() : '';
  const previousPreset = typeof previous.defaultAgentPreset === 'string' ? previous.defaultAgentPreset.trim() : '';
  if (preset && preset !== previousPreset) {
    const agents = await loadAgentPresets(ctx);
    if (agents.error) throw new Error(`无法校验默认会话模式：${agents.error}`);
    if (!agents.presets.some(item => item.id === preset)) throw new Error(`默认会话模式不存在或不可用：${preset}`);
  }
  const permission = typeof settings.defaultPermissionPreset === 'string' ? settings.defaultPermissionPreset.trim() : '';
  const previousPermission = typeof previous.defaultPermissionPreset === 'string' ? previous.defaultPermissionPreset.trim() : '';
  if (permission && permission !== previousPermission) {
    const catalog = loadPermissionCatalog(ctx);
    if (catalog.error) throw new Error(`无法校验默认会话权限：${catalog.error}`);
    if (!catalog.options.some(item => item.value === permission)) throw new Error(`默认会话权限不存在或不可用：${permission}`);
  }
  const normalizeWorkspace = value => {
    const text = typeof value === 'string' ? value.trim() : '';
    return text || 'auto';
  };
  const workspace = normalizeWorkspace(settings.defaultWorkspaceId);
  const previousWorkspace = normalizeWorkspace(previous.defaultWorkspaceId);
  if (workspace !== 'auto' && workspace !== 'none' && workspace !== previousWorkspace) {
    const workspaces = loadWorkspaceCatalog(ctx);
    if (workspaces.error) throw new Error(`无法校验默认工作区：${workspaces.error}`);
    if (!workspaces.options.some(item => item.id === workspace)) throw new Error(`默认工作区不存在或已移除：${workspace}`);
  }
}

function resolveLaunchWorkspace(ctx, workspaceId, sessionId, cwd) {
  const requested = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : 'auto';
  const dir = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined;
  if (requested === 'none') return { workspaceId: undefined, cwd: dir };
  if (requested === 'auto') {
    const inherited = workspaceIdOfSession(ctx, sessionId);
    return { workspaceId: inherited || undefined, cwd: inherited ? undefined : dir };
  }
  return { workspaceId: requested, cwd: undefined };
}

/**
 * 在新建会话之前校验模型选择：目录里不存在或缺少选择能力时直接拒绝，
 * 避免会话创建后才失败并在卡片上挂出空会话。
 */
async function validateSessionModelSelection(ctx, controller, { modelProvider, modelName }) {
  const provider = typeof modelProvider === 'string' ? modelProvider.trim() : '';
  const model = typeof modelName === 'string' ? modelName.trim() : '';
  if (!provider && !model) return;
  const selection = await checkModelSelection(getOptionalService(ctx, 'llm'), provider, model);
  if (!selection.ok) throw new Error(`会话模型：${selection.error}`);
  if (typeof controller?.selectModel !== 'function') {
    throw new Error('当前 DSH 环境不支持为新会话选择模型');
  }
}

/**
 * 启动任务的新执行载体：普通新会话（可选择工作区、模式、权限），
 * 或在当前会话之下派发子智能体（模式可选，权限由宿主按父会话继承）。
 */
async function startSession(ctx, { prompt, target = 'session', sessionId: contextSessionId, workspaceId, cwd, agentPreset, permissionPreset, modelProvider, modelName, title, directiveMode = 'none', directiveText = '' }) {
  if (target === 'subagent') {
    return startSubagent(ctx, {
      prompt,
      parentSessionId: contextSessionId,
      agentPreset,
      title,
    });
  }
  const controller = ctx.get('sessionController');
  if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
    throw new Error('当前 DSH 环境缺少会话控制服务，无法新建会话');
  }
  await validateLaunchSelections(ctx, { agentPreset, permissionPreset, workspaceId });
  await validateSessionModelSelection(ctx, controller, { modelProvider, modelName });
  const selection = resolveLaunchWorkspace(ctx, workspaceId, contextSessionId, cwd);
  const request = {};
  if (selection.workspaceId) request.workspaceId = selection.workspaceId;
  if (selection.cwd && !selection.workspaceId) request.cwd = selection.cwd;
  const preset = typeof agentPreset === 'string' ? agentPreset.trim() : '';
  if (preset) request.agentPreset = preset;
  let created;
  try {
    created = await controller.create(request);
  } catch (error) {
    if (request.workspaceId && workspaceMissing(error)) throw new Error(`所选工作区已不可用：${request.workspaceId}`);
    throw error;
  }
  const newSessionId = created?.sessionId;
  if (typeof newSessionId !== 'string' || newSessionId.length === 0) {
    throw new Error('创建新会话失败：未返回会话 ID');
  }
  const configured = await configureAndPromptCreatedSession({
    sessionId: newSessionId,
    prompt,
    controller,
    permissionPreset: typeof permissionPreset === 'string' ? permissionPreset : '',
    permissionPresets: getOptionalService(ctx, 'permissionPresets'),
    modelProvider: typeof modelProvider === 'string' ? modelProvider : '',
    modelName: typeof modelName === 'string' ? modelName : '',
  });

  // 提示词发出后再设置执行模式：目标/计划都是「已开始的会话」上的状态。
  let directive = { ok: false, reason: '' };
  if (directiveMode === 'goal' || directiveMode === 'plan') {
    const agent = await waitForAgent({ agents: getOptionalService(ctx, 'agents'), sessionId: newSessionId });
    directive = await applyDirectiveMode({
      agent,
      mode: directiveMode,
      text: directiveText,
      services: {
        goals: getOptionalService(ctx, 'goals'),
        planMode: getOptionalService(ctx, 'planMode'),
        commands: getOptionalService(ctx, 'commands'),
      },
    });
    if (!directive.ok) {
      ctx.logger?.warn?.(`dsh-makeit: 未能进入 ${directiveMode} 模式（${directive.reason || '未知原因'}），已降级为提示词说明`);
    }
  }
  return { ...configured, directive };
}

/** 在当前会话的 Agent 之下启动本地子智能体；权限由宿主从父会话继承（子无法自行提权）。 */
async function startSubagent(ctx, { prompt, parentSessionId, agentPreset, title }) {
  if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) {
    throw new Error('启动子智能体需要绑定一个当前会话；请先在会话中打开本面板并重试');
  }
  const preset = typeof agentPreset === 'string' ? agentPreset.trim() : '';
  if (preset) {
    const agents = await loadAgentPresets(ctx);
    if (agents.error) throw new Error(`无法读取会话模式目录：${agents.error}`);
    if (!agents.presets.some(item => item.id === preset)) throw new Error(`所选会话模式不存在或不可用：${preset}`);
  }
  const controller = getOptionalService(ctx, 'sessionController');
  if (!controller || typeof controller.resolveAgent !== 'function') {
    throw new Error('当前 DSH 环境缺少会话控制服务，无法定位父会话');
  }
  let resolved;
  try {
    resolved = await controller.resolveAgent(parentSessionId);
  } catch (error) {
    throw new Error(`无法定位当前会话：${errorMessage(error)}`);
  }
  if (!resolved || !resolved.agent) {
    throw new Error(`无法在当前会话下启动子智能体：${resolved?.error?.message || '当前会话不可用'}`);
  }
  const subagents = getOptionalService(ctx, 'subagents');
  if (!subagents || typeof subagents.startActivation !== 'function' || typeof subagents.getProvider !== 'function') {
    throw new Error('当前 DSH 环境缺少子智能体服务，无法派发');
  }
  if (!subagents.getProvider('spawn')) {
    throw new Error('当前 DSH 环境未提供可用的子智能体 spawn 提供方');
  }
  let started;
  try {
    started = await subagents.startActivation({
      provider: 'spawn',
      label: (typeof title === 'string' && title.trim()) ? title.trim().slice(0, 120) : '任务卡片任务',
      ...(preset ? { agentPreset: preset } : {}),
      prompt: [{ type: 'text', text: prompt }],
      parent: resolved.agent,
      signal: new AbortController().signal,
      delivery: 'parent',
    });
  } catch (error) {
    throw new Error(`启动子智能体失败：${errorMessage(error)}`);
  }
  const childId = started?.childId;
  if (typeof childId !== 'string' || childId.length === 0) {
    throw new Error('启动子智能体失败：未返回子会话 ID');
  }
  return { sessionId: childId };
}

/**
 * 在同一张卡片开启下一轮前停止上一轮仍运行的会话（保留其历史；仅中断正在运行的回合）。
 * 本进程会话直接取消并等待空闲；不在本进程时读取共享会话日志，
 * 若仍有未结束回合（会话在另一 DSH 进程中运行）则拒绝继续，避免跨实例接管正在运行的任务。
 */
async function stopSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { stopped: false };
  const agents = getOptionalService(ctx, 'agents');
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
  if (agent) {
    if (agent.status !== 'running') return { stopped: false };
    agent.cancel({ kind: 'user' });
    let timer;
    try {
      await Promise.race([
        Promise.resolve(typeof agent.whenIdle === 'function' ? agent.whenIdle() : undefined),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('上一轮会话未能在 5 秒内停止；已取消本次启动，请稍后重试')), 5000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return { stopped: true };
  }
  const subagents = getOptionalService(ctx, 'subagents');
  if (subagents && typeof subagents.interruptByUser === 'function') {
    try {
      subagents.interruptByUser(sessionId);
      return { stopped: true };
    } catch {
      // 不是本进程里的可中断子智能体：按未运行处理。
    }
  }
  const sessionQuery = getOptionalService(ctx, 'sessionQuery');
  if (sessionQuery && typeof sessionQuery.readSession === 'function') {
    try {
      const snapshot = await sessionQuery.readSession(sessionId);
      const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
      if (analyzeSessionEvents(events).inProgress) {
        throw new Error('上一轮会话仍在另一个 DSH 进程中运行，当前进程无法停止它；请等待该会话结束或先在原窗口停止后再试');
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('另一个 DSH 进程')) throw error;
      // 会话日志不可读（已删除/旧会话等）时保持原有降级：无法确认运行中则按未运行处理。
    }
  }
  return { stopped: false };
}

/**
 * 停止并归档一个已创建但无法关联到卡片的会话。
 * 宿主没有公开的会话删除接口；归档会将其从普通会话列表隐藏并停止在途工作，防止继续作为孤儿运行。
 */
async function discardSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { discarded: false };
  const registry = getOptionalService(ctx, 'workspaceRegistry');
  if (!registry || typeof registry.archiveSession !== 'function') {
    throw new Error('当前 DSH 环境不支持归档会话，无法清理未关联的新会话');
  }
  await registry.archiveSession(sessionId, { stopActivity: true });
  return { discarded: true };
}

function summarizeList(cards) {
  if (cards.length === 0) return '当前没有任务卡片。';
  const lines = cards.map(card => `- [${card.id}] ${card.title} — ${statusLabel(card)}，关联会话 ${card.sessions.length} 个`);
  return `找到 ${cards.length} 张任务卡片：\n${lines.join('\n')}`;
}

function summarizeCard(card) {
  const parts = [`任务卡片 ${card.id}：${card.title}（${statusLabel(card)}）`, `原始需求：${card.requirement}`];
  const check = card.autoCheck;
  if (card.completed && card.completionSummary) parts.push(`完成说明：${card.completionSummary}`);
  else if (check?.summary) parts.push(`${['pending', 'skipped'].includes(check.status) ? '报验摘要' : '复核摘要'}：${check.summary}`);
  if (!card.completed && check?.reason && check.status !== 'pending') parts.push(`复核说明：${check.reason}`);
  if (card.lastFeedback) parts.push(`最近反馈：${card.lastFeedback}`);
  if (card.sessions.length > 0) parts.push(`关联会话：${card.sessions.join(', ')}`);
  const acceptanceItems = Array.isArray(card.acceptanceItems) ? card.acceptanceItems : [];
  if (acceptanceItems.length > 0) {
    parts.push('验收点：');
    for (const item of acceptanceItems) {
      const flags = `${item.humanChecked === true ? '已勾选' : '未勾选'} · ${item.machineVerdict || '未核对'}`;
      const evidence = item.agentEvidence ? `；证据：${item.agentEvidence}` : '';
      parts.push(`- [${item.id}] ${item.text}（${flags}${evidence}）`);
    }
  }
  return parts.join('\n');
}

/** 在生成结果文本末尾附上独立一行可解析 JSON 计数元数据；只做文本展示，绝不拼进提示词正文。 */
function withPromptTokenMetadataLine(message, metadata) {
  if (!metadata || typeof metadata !== 'object') return message;
  try {
    const approx = metadata.prompt_token_approx === true && typeof metadata.prompt_token_count === 'number'
      ? `\n提示词 Token：≈${metadata.prompt_token_count}（估算）`
      : '';
    return `${message}${approx}\n${JSON.stringify(metadata)}`;
  } catch {
    return message;
  }
}

/** Agent 提交证据、报验或记录异议，机器复核和用户签收另行处理。 */
export function createTaskCardsTool(operations, acceptanceDeriver) {
  return defineTool({
    name: 'makeit',
    description:
      '管理跨会话任务卡片（显示在 DSH 左侧栏「任务卡片」面板，跨会话持久保存）。'
      + 'action: list 列出全部卡片；get 查看一张卡片；create 新建卡片（可传 start=true 立即开启新会话）；'
      + 'start 按当前需求开启新会话。需求修改后（requiresNewSession=true）必须先 start，已关联的卡片只能在最新会话中提交证据、报验或提出异议。'
      + 'evidence 按验收点 ID 逐项记录可核对的证据（命令输出、截图路径、页面现象）。'
      + 'complete 只提交报验（autoCheck.status=pending）。逐项验证通过并补齐证据后再调用，summary 必须说明交付内容和实际验证结果。'
      + '关联会话的回合正常结束后，自动判断器依据本轮实际工具输出独立复核。执行者自述和 makeit 回显不能作为独立证据。'
      + '最终由用户在面板签收，缺少独立验证或自动判断关闭时可人工覆写并留痕。'
      + 'reject 记录检查未通过的原因（feedback），用户签收后只追加异议，保留签收结果。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: '操作：list | get | create | start | evidence | complete | reject。',
      },
      id: {
        type: 'string',
        description: `任务卡片 ID（get / start / evidence / complete / reject 必填）。`,
      },
      itemId: {
        type: 'string',
        description: 'evidence 必填：验收点 ID（如 a1）。',
      },
      evidence: {
        type: 'string',
        description: 'evidence 必填：可核对证据（运行的命令与输出摘要、截图文件路径、页面现象），最多 500 字。',
      },
      title: {
        type: 'string',
        description: `卡片标题（create 可选；省略时取需求首行；最多 ${MAX_TITLE_CHARS} 字符）。`,
      },
      requirement: {
        type: 'string',
        description: `原始需求/任务描述（create 必填；最多 ${MAX_REQUIREMENT_CHARS} 字符）。`,
      },
      summary: {
        type: 'string',
        description: `complete 必填：报验摘要，说明交付内容、验证步骤和实际结果（最多 ${MAX_SUMMARY_CHARS} 字符）。`,
      },
      feedback: {
        type: 'string',
        description: `reject 必填：检查未通过的具体原因（最多 ${MAX_FEEDBACK_CHARS} 字符）。`,
      },
      start: {
        type: 'boolean',
        description: 'create 是否立即创建新会话执行任务，默认 false。',
      },
      workspaceId: {
        type: 'string',
        description: 'create(start=true) 或 start 可选：新会话挂载的工作区 ID；省略则使用默认工作目录。',
      },
      cwd: {
        type: 'string',
        description: 'create(start=true) 或 start 可选：新会话的工作目录（workspaceId 缺失时使用）。',
      },
    },
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '') }],
    },
    async execute(args, exec) {
      // 会话身份只取宿主上下文。store 在写锁内校验最新绑定，兼容从未绑定的旧卡。
      const agent = exec?.agent;
      const sessionId = agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id;
      const execSessionId = typeof sessionId === 'string' ? sessionId.trim() || undefined : undefined;
      const action = args.action;

      if (action === 'list') {
        const cards = await operations.list();
        return { ok: true, cards: cards.map(listCard), message: summarizeList(cards) };
      }

      if (action === 'get') {
        const card = await operations.requireCard(args.id);
        return {
          ok: true,
          card: publicCard(card),
          message: withPromptTokenMetadataLine(summarizeCard(card), card.lastPromptTokenMetadata),
        };
      }

      if (action === 'create') {
        let requirementAcceptance = [];
        if (typeof acceptanceDeriver === 'function') {
          try {
            const derived = await acceptanceDeriver({ requirement: args.requirement, title: args.title, sessionId: execSessionId });
            requirementAcceptance = Array.isArray(derived) ? derived : [];
          } catch {
            requirementAcceptance = [];
          }
        }
        const result = await operations.create({
          title: args.title,
          requirement: args.requirement,
          requirementAcceptance,
          start: args.start === true,
          workspaceId: args.workspaceId,
          cwd: args.cwd,
        });
        const card = result.card;
        const lines = [`已创建任务卡片 ${card.id}：${card.title}`];
        if (typeof result.sessionId === 'string') lines.push(`已启动新会话并发送提示词：${result.sessionId}`);
        if (result.startError) lines.push(`但新会话启动失败：${result.startError}`);
        return {
          ok: true,
          card: publicCard(card),
          message: withPromptTokenMetadataLine(lines.join('。'), result.promptTokenMetadata),
          ...(typeof result.sessionId === 'string' ? { sessionId: result.sessionId } : {}),
          ...(result.promptTokenMetadata ? { promptTokenMetadata: result.promptTokenMetadata } : {}),
          ...(result.startError ? { startError: result.startError } : {}),
        };
      }

      if (action === 'start') {
        const result = await operations.start(args.id, { workspaceId: args.workspaceId, cwd: args.cwd });
        const lines = [];
        if (typeof result.sessionId === 'string') {
          lines.push(`已为任务卡片 ${result.card.id} 启动新会话 ${result.sessionId} 并发送提示词。`);
        } else {
          lines.push(`任务卡片 ${result.card.id} 的提示词已生成，但启动新会话失败：${result.startError ?? '未知错误'}`);
        }
        return {
          ok: true,
          card: publicCard(result.card),
          message: withPromptTokenMetadataLine(lines.join(''), result.promptTokenMetadata),
          ...(typeof result.sessionId === 'string' ? { sessionId: result.sessionId } : {}),
          ...(typeof result.prompt === 'string' ? { prompt: result.prompt } : {}),
          ...(result.promptTokenMetadata ? { promptTokenMetadata: result.promptTokenMetadata } : {}),
          ...(result.startError ? { startError: result.startError } : {}),
        };
      }

      if (action === 'evidence') {
        const result = await operations.setAcceptanceEvidence({
          id: args.id,
          itemId: args.itemId,
          evidence: args.evidence,
          sessionId: execSessionId,
        });
        return { ok: true, card: publicCard(result.card), message: summarizeCard(result.card) };
      }

      if (action === 'complete') {
        const result = await operations.complete({ id: args.id, summary: args.summary, sessionId: execSessionId });
        return { ok: true, card: publicCard(result.card), message: result.message };
      }

      if (action === 'reject') {
        const result = await operations.reject({ id: args.id, feedback: args.feedback, sessionId: execSessionId });
        return { ok: true, card: publicCard(result.card), message: result.message };
      }

      throw new Error(`未知操作：${String(action)}（可用：list、get、create、start、evidence、complete、reject）`);
    },
  });
}

export function apply(ctx, config = {}) {
  const logWarn = message => {
    try {
      ctx.logger?.('dsh-makeit')?.warn?.(String(message));
    } catch {
      // 日志不可用时忽略。
    }
  };
  /** 每次读取活引用，设置保存后所有消费方立即使用新值。 */
  const currentSettings = () => readSettings(config);
  const store = new TaskCardStore({ file: () => resolveDataFilePath(currentSettings().dataFile) });
  // 本地自进化数据（$DSH_HOME/makeit/evolution/ 独立目录，与卡片数据文件解耦）。
  const evolution = new EvolutionStore();
  /** 读取 active 且目标匹配的软规则（enforce='prompt'）；失败静默返回 []，不阻塞主流程。 */
  const activePromptRules = async target => {
    try {
      return selectPromptRules(await evolution.listRules(), target);
    } catch {
      return [];
    }
  };
  const operations = new TaskCardOperations({
    store,
    evolution,
    startSession: request => startSession(ctx, request),
    stopSession: sessionId => stopSession(ctx, sessionId),
    discardSession: sessionId => discardSession(ctx, sessionId),
    deleteSessions: ({ sessionIds, protectedSessionIds }) => deleteDshSessions(ctx, sessionIds, { protectedSessionIds }),
    // 卡片显式指定的会话模型由 operations 优先解析；其余情况（含子智能体）回退到 DSH 默认路由。
    resolvePromptRoute: () => resolveDefaultRoute(ctx),
    generateReworkBrief: async ({ card, feedback, priorAcceptance = [], rules = [], onUsage }) => {
      const active = currentSettings();
      const sessionQuery = getOptionalService(ctx, 'sessionQuery');
      if (!sessionQuery || typeof sessionQuery.readSession !== 'function') return null;
      return generateReworkBrief({
        card,
        feedback,
        priorAcceptance,
        rules: Array.isArray(rules) ? rules : await activePromptRules('rework'),
        readSession: sessionId => sessionQuery.readSession(sessionId),
        generate: args => judgeGenerate({ ...args, ...(onUsage ? { onUsage } : {}) }),
        timeoutMs: active.modelTimeoutMs,
        now: Date.now,
      });
    },
    generateRetroNote: async ({ card, feedback = '', sessionId } = {}) => {
      try {
        const active = currentSettings();
        const targetSessionId = (typeof sessionId === 'string' && sessionId.trim())
          || (Array.isArray(card?.sessions) && card.sessions.length > 0 ? card.sessions[card.sessions.length - 1] : '');
        if (typeof clarifyGenerate !== 'function' || !clarifyModel.available(targetSessionId)) return null;
        const promptCard = card && typeof card === 'object'
          ? { ...card, ...(feedback ? { lastFeedback: feedback } : {}) }
          : { title: '', requirement: '', lastFeedback: feedback };
        const language = normalizeUiLanguage(active.uiLanguage, 'zh');
        const prompt = buildRetroPrompt({ card: promptCard, language });
        const generated = await clarifyGenerate({
          ...prompt,
          maxTokens: 900,
          timeoutMs: active.modelTimeoutMs,
          purpose: 'retro',
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        });
        const text = typeof generated === 'string' ? generated : generated?.text;
        return parseRetroResponse(text);
      } catch {
        return null;
      }
    },
  });

  // 需求澄清与自动完成判断分别使用独立模型通道（都基于 agentDefaultModel + llm.stream）。
  const getLlm = () => {
    try {
      return ctx.get?.('llm') ?? ctx.llm;
    } catch {
      return undefined;
    }
  };
  const modelCatalogCache = createModelCatalogCache(async () => {
    const catalog = await listModelCatalog(getLlm());
    return { ...catalog, defaultRoute: resolveDefaultRoute(ctx) };
  });
  const loadModelCatalog = async ({ refresh = false, sessionId } = {}) => {
    const catalog = await modelCatalogCache.get({ refresh });
    const sessionRoute = await resolveSessionModelRoute(ctx, sessionId);
    return { ...catalog, defaultRoute: resolveDefaultRoute(ctx), sessionRoute };
  };
  const emptyModelCatalog = () => ({
    providers: [],
    errors: [],
    defaultRoute: resolveDefaultRoute(ctx),
    sessionRoute: null,
  });
  const configuredAuxRoute = purpose => selectedModelRoute(currentSettings(), null, purpose);
  const clarifyModel = createModelRunner(ctx, {
    purpose: 'clarify',
    getRoute: () => configuredAuxRoute('clarify'),
  });
  const judgeModel = createModelRunner(ctx, {
    purpose: 'judge',
    getRoute: () => configuredAuxRoute('judge'),
  });
  let cachedSessionHint = { id: '', at: 0 };
  const resolveSessionHint = async requested => {
    if (typeof requested === 'string' && requested.trim()) return requested.trim();
    if (cachedSessionHint.id && Date.now() - cachedSessionHint.at < 60000) return cachedSessionHint.id;
    // 部分网关适配器（如 trae）要求 sessionId 必须对应真实会话，sessionId 为 null 会挂起至超时取消。
    // 因此辅助模型调用在调用方未提供 sessionId 时，借用当前最近活跃的会话 ID 作为路由上下文。
    try {
      const sq = getOptionalService(ctx, 'sessionQuery');
      const list = sq && typeof sq.listSessions === 'function' ? await sq.listSessions() : [];
      const headers = Array.isArray(list) ? list : (Array.isArray(list?.items) ? list.items : []);
      const idOf = item => {
        if (!item || typeof item !== 'object') return '';
        const raw = item.sessionId || item.id || item.header?.id || item.header?.sessionId || '';
        return typeof raw === 'string' && raw.startsWith('session-') ? raw : '';
      };
      // 优先挑选活跃非插件会话（避免选一个正在被其它长任务占用的会话导致排队）
      const candidates = headers.map(idOf).filter(Boolean);
      const chosen = candidates.find(id => !id.includes('mnemon') && !id.includes('clarify')) || candidates[0] || '';
      if (chosen) {
        cachedSessionHint = { id: chosen, at: Date.now() };
        return chosen;
      }
    } catch {}
    return undefined;
  };
  const clarifyGenerate = async args => {
    const sessionId = await resolveSessionHint(args?.sessionId);
    return clarifyModel.generate({ ...args, ...(sessionId ? { sessionId } : {}) });
  };
  const judgeGenerate = args => judgeModel.generate(args);

  const reframe = async ({ requirement, dossier, language, sessionId } = {}) => {
    try {
      const active = currentSettings();
      const requirementText = cleanText(requirement, { field: '需求描述', max: MAX_REQUIREMENT_CHARS, required: true });
      if (typeof clarifyGenerate !== 'function' || !clarifyModel.available(sessionId)) {
        throw new Error(sessionId
          ? '当前会话模型和默认模型均不可用，请到设置里选择需求澄清模型'
          : '当前默认模型不可用，请到设置里选择需求澄清模型');
      }
      const lang = normalizeUiLanguage(language, normalizeUiLanguage(active.uiLanguage, 'zh'));
      const prompt = buildReframePrompt({
        requirement: requirementText,
        dossier: dossier && typeof dossier === 'object' && !Array.isArray(dossier) ? dossier : null,
        language: lang,
      });
      const generated = await clarifyGenerate({
        ...prompt,
        maxTokens: 1800,
        timeoutMs: active.modelTimeoutMs,
        purpose: 'reframe',
        ...(sessionId ? { sessionId } : {}),
      });
      const text = typeof generated === 'string' ? generated : generated?.text;
      const parsed = parseReframeResponse(text);
      if (parsed.framings.length === 0
        && parsed.terms.length === 0
        && parsed.analogies.length === 0
        && parsed.blindSpots.length === 0
        && !parsed.rewritten) {
        throw new Error('换个说法没有拿到可用内容，请重试');
      }
      return { ok: true, ...parsed };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const splitPlan = async ({ id, requirement, title, language, sessionId } = {}) => {
    try {
      const active = currentSettings();
      const cardId = typeof id === 'string' && id.trim() ? id.trim() : '';
      let requirementText = '';
      let titleText = typeof title === 'string' ? title.trim() : '';
      if (cardId) {
        const card = await operations.getDetail(cardId);
        requirementText = card.requirement;
        if (!titleText) titleText = card.title;
      } else {
        requirementText = cleanText(requirement, { field: '需求描述', max: MAX_REQUIREMENT_CHARS, required: true });
      }
      if (typeof clarifyGenerate !== 'function' || !clarifyModel.available(sessionId)) {
        throw new Error(sessionId
          ? '当前会话模型和默认模型均不可用，请到设置里选择需求澄清模型'
          : '当前默认模型不可用，请到设置里选择需求澄清模型');
      }
      const lang = normalizeUiLanguage(language, normalizeUiLanguage(active.uiLanguage, 'zh'));
      const prompt = buildSplitPlanPrompt({ requirement: requirementText, title: titleText, language: lang });
      const generated = await clarifyGenerate({
        ...prompt,
        maxTokens: 1600,
        timeoutMs: active.modelTimeoutMs,
        purpose: 'split_plan',
        ...(sessionId ? { sessionId } : {}),
      });
      const text = typeof generated === 'string' ? generated : generated?.text;
      const parsed = parseSplitPlanResponse(text);
      if (parsed.steps.length === 0) throw new Error('没有拿到可用的分步步骤，请重试');
      return { ok: true, steps: parsed.steps };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const splitAccept = async ({ id, steps, language, sessionId } = {}) => {
    try {
      const parentId = typeof id === 'string' ? id.trim() : '';
      if (!parentId) throw new Error('父卡 ID 不能为空');
      const cards = await operations.split(parentId, steps);
      return { ok: true, cards: cards.map(listCard) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const EVOLUTION_CATEGORY_LABELS = {
    requirement: '需求理解错',
    verification: '没验证或没说清怎么验',
    incomplete_fix: '返工没修全',
    ux: '界面或体验',
    scope: '范围跑偏',
    data: '数据没存住',
    performance: '性能',
    other: '其他',
  };
  const EVOLUTION_PROMPT_TARGETS = ['clarify', 'research', 'judge', 'rework'];

  /** 复盘类别 ≥2 且没有 pending 提案/active 规则时，用澄清模型生成改进提案并落盘。 */
  const evolutionGenerateProposals = async (sessionId) => {
    try {
      if (typeof clarifyGenerate !== 'function' || !clarifyModel.available(sessionId)) {
        return { ok: false, error: '未配置澄清模型，无法生成改进建议' };
      }
      const active = currentSettings();
      const lang = normalizeUiLanguage(active.uiLanguage, 'zh');
      const allCards = await store.list({ includeDeleted: false });
      const cards = (Array.isArray(allCards) ? allCards : [])
        .filter(card => card && card.archived !== true && typeof card.deletedAt !== 'number');
      const categories = await evolution.aggregateCategories(cards);
      const state = await evolution.getState();
      const pendingCategories = new Set(state.proposals
        .filter(proposal => proposal && proposal.status === 'pending' && proposal.category)
        .map(proposal => proposal.category));
      const activeRuleCategories = new Set(state.rules
        .filter(rule => rule && rule.status === 'active' && rule.category)
        .map(rule => rule.category));
      const existingProposalIds = new Set(state.proposals.map(proposal => proposal.id));
      const targets = categories.filter(item => item.count >= 2
        && !pendingCategories.has(item.category)
        && !activeRuleCategories.has(item.category));
      const created = [];
      for (const item of targets) {
        const category = item.category;
        const issueSummaries = [];
        const relatedTitles = [];
        const relatedCardIds = [];
        for (const card of cards) {
          const counts = card.reworkCategoryCounts && typeof card.reworkCategoryCounts === 'object'
            ? card.reworkCategoryCounts
            : {};
          const issues = card.reworkBrief && Array.isArray(card.reworkBrief.issues) ? card.reworkBrief.issues : [];
          const matching = issues.filter(issue => issue && issue.category === category);
          if ((Number.isInteger(counts[category]) && counts[category] > 0) || matching.length > 0) {
            if (typeof card.id === 'string' && card.id && !relatedCardIds.includes(card.id) && relatedCardIds.length < 5) {
              relatedCardIds.push(card.id);
            }
            const title = typeof card.title === 'string' ? card.title.trim() : '';
            if (title && !relatedTitles.includes(title) && relatedTitles.length < 5) relatedTitles.push(title.slice(0, 120));
          }
          for (const issue of matching) {
            const title = typeof issue.title === 'string' ? issue.title.trim() : '';
            const detail = typeof issue.detail === 'string' ? issue.detail.trim() : '';
            const summary = `${title}${title && detail ? '：' : ''}${detail}`.trim().slice(0, 160);
            if (summary && !issueSummaries.includes(summary) && issueSummaries.length < 10) issueSummaries.push(summary);
          }
        }
        const categoryLabel = EVOLUTION_CATEGORY_LABELS[category] || category;
        const system = lang === 'en'
          ? [
              'You are the retrospective assistant for dsh-makeit. Based on the repeatedly corrected category and historical rework issues, draft one actionable rule to prevent it from happening again.',
              'Output ONLY one JSON object: {"ruleText":"…","enforce":"acceptance|prompt","promptTargets":["clarify","research","judge","rework"],"rationale":"…"}.',
              'Rule requirements: ≤80 characters (or ≤80 Chinese characters), target only this category, and must be checkable or executable; if it can be expressed as one acceptance point (user-visible behavior/deliverable requirement), use acceptance; otherwise use prompt and choose targets (clarification rule → clarify; research requirement → research; judge check → judge; rework requirement → rework); never name specific cards or users; do not write vague advice like "check carefully".',
            ].join('\n')
          : [
              '你是 dsh-makeit 的复盘助手，根据「反复被纠正的类别 + 历史返工问题」，起草一条可执行的规则防止以后再犯。',
              '只输出一个 JSON 对象：{"ruleText":"…","enforce":"acceptance|prompt","promptTargets":["clarify","research","judge","rework"],"rationale":"…"}。',
              '规则要求：≤80 字、只针对这一类问题、必须可检查或可执行；若能用一条验收点表达（用户可见的行为/交付要求）就用 acceptance；否则用 prompt 并选目标（澄清规则→clarify；功课要求→research；判定要查→judge；返工要求→rework）；不得点名具体卡片或用户；不要写泛泛的「仔细检查」。',
            ].join('\n');
        const user = lang === 'en'
          ? [
              `Repeatedly corrected category: ${category} (${categoryLabel}), total ${item.count}`,
              'Historical rework issues:',
              ...(issueSummaries.length > 0 ? issueSummaries.map((text, index) => `${index + 1}. ${text}`) : ['(none)']),
              'Related card titles:',
              ...(relatedTitles.length > 0 ? relatedTitles.map(title => `- ${title}`) : ['(none)']),
            ].join('\n')
          : [
              `反复被纠正的类别：${category}（${categoryLabel}，共 ${item.count} 次）`,
              '历史返工问题：',
              ...(issueSummaries.length > 0 ? issueSummaries.map((text, index) => `${index + 1}. ${text}`) : ['（无）']),
              '相关卡片标题：',
              ...(relatedTitles.length > 0 ? relatedTitles.map(title => `- ${title}`) : ['（无）']),
            ].join('\n');
        let parsed = null;
        let lastError = null;
        for (let attempt = 1; attempt <= 2 && !parsed; attempt += 1) {
          try {
            const generated = await clarifyGenerate({
              system,
              user,
              maxTokens: 500,
              timeoutMs: active.modelTimeoutMs,
              purpose: 'evolution_proposal',
              sessionId,
            });
            const text = typeof generated === 'string' ? generated : generated?.text;
            const value = extractJsonObject(text);
            const ruleText = typeof value.ruleText === 'string' ? value.ruleText.trim().slice(0, 120) : '';
            if (!ruleText) throw new Error('提案缺少 ruleText');
            const enforce = value.enforce === 'acceptance' || value.enforce === 'prompt' ? value.enforce : 'prompt';
            const rawTargets = Array.isArray(value.promptTargets) ? value.promptTargets : [];
            let promptTargets = [...new Set(rawTargets.filter(target => EVOLUTION_PROMPT_TARGETS.includes(target)))];
            if (enforce === 'acceptance') promptTargets = [];
            else if (promptTargets.length === 0) promptTargets = ['judge'];
            parsed = {
              ruleText,
              enforce,
              promptTargets,
              rationale: typeof value.rationale === 'string' ? value.rationale.trim().slice(0, 200) : '',
            };
          } catch (error) {
            lastError = error;
          }
        }
        if (!parsed) return { ok: false, error: errorMessage(lastError) || '生成改进建议失败' };
        const saved = await evolution.saveProposal({
          category,
          count: item.count,
          cardIds: relatedCardIds,
          ruleText: parsed.ruleText,
          enforce: parsed.enforce,
          promptTargets: parsed.promptTargets,
          rationale: parsed.rationale,
        });
        if (saved && saved.status === 'pending' && !existingProposalIds.has(saved.id)) created.push(saved.id);
      }
      return { ok: true, created, proposals: await evolution.listProposals() };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  };

  const predictor = async ({ field, text, title, cardId, language, sessionId } = {}) => {
    try {
      const active = currentSettings();
      if (active.inputPredictionEnabled === false) return '';
      if (typeof clarifyGenerate !== 'function' || !clarifyModel.available(sessionId)) return '';
      const lang = normalizeUiLanguage(language, active.uiLanguage);
      let card = null;
      if (field === 'feedback') {
        if (typeof cardId !== 'string' || !cardId.trim()) return '';
        card = await operations.requireCard(cardId.trim());
      }
      return await predictInput({
        field: field === 'feedback' ? 'feedback' : 'requirement',
        text: typeof text === 'string' ? text : '',
        title: typeof title === 'string' ? title : '',
        card,
        language: lang,
        generate: clarifyGenerate,
        timeoutMs: active.modelTimeoutMs,
        sessionId: typeof sessionId === 'string' && sessionId ? sessionId : undefined,
      });
    } catch {
      return '';
    }
  };
  const promptPreviewTokens = async draft => {
    try {
      const input = draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : {};
      const asText = value => (typeof value === 'string' ? value : '');
      const title = asText(input.title).slice(0, MAX_TITLE_CHARS);
      const requirement = asText(input.requirement).slice(0, MAX_REQUIREMENT_CHARS);
      const research = input.research && typeof input.research === 'object' && !Array.isArray(input.research)
        ? input.research
        : null;
      const skills = (Array.isArray(input.skills) ? input.skills : [])
        .filter(item => typeof item === 'string' && item.trim())
        .slice(0, 20)
        .map(item => item.trim().slice(0, 120));
      const notDoing = normalizeNotDoing(input.notDoing);
      const directiveMode = ['none', 'goal', 'plan'].includes(input.directiveMode) ? input.directiveMode : 'none';
      const directiveText = asText(input.directiveText).slice(0, 2000);
      const sessionModelProvider = asText(input.sessionModelProvider).trim();
      const sessionModelName = asText(input.sessionModelName).trim();
      const launchTarget = input.launchTarget === 'subagent' ? 'subagent' : 'session';
      // 草稿尚无验收点 ID 时，按建卡规则为已有的功课和需求验收点编号。
      const acceptanceItems = normalizeAcceptanceItems(input.acceptanceItems);
      const prompt = buildInitialPromptText({
        id: 'tc-preview-00000000-00000000',
        title,
        requirement,
        acceptanceItems: acceptanceItems.length ? acceptanceItems
          : syncAcceptanceItems({ research, requirementAcceptance: input.requirementAcceptance }),
        attachments: normalizeCardAttachments(input.attachments),
        notDoing,
        research,
        skills,
        skillRecommendations: input.skillRecommendations,
        directiveMode,
        directiveText,
      });
      const route = launchTarget !== 'subagent' && sessionModelProvider && sessionModelName
        ? { provider: sessionModelProvider, model: sessionModelName }
        : resolveDefaultRoute(ctx);
      const detailed = await countPromptTokensDetailed(prompt, route || {});
      return {
        ok: true,
        prompt_token_count: detailed.count,
        prompt_token_approx: detailed.approx === true,
        prompt_preview: prompt.slice(0, 8000),
        prompt_preview_truncated: prompt.length > 8000,
      };
    } catch {
      return { ok: false, error: '分词计数失败' };
    }
  };
  const researchCache = new Map();
  const trimResearchCache = () => {
    const now = Date.now();
    for (const [key, entry] of researchCache) {
      if (!entry || entry.expiresAt <= now) researchCache.delete(key);
    }
    while (researchCache.size >= 64) {
      const first = researchCache.keys().next().value;
      if (first === undefined) break;
      researchCache.delete(first);
    }
  };
  const resolveResearch = async (input, { cacheOnly = false } = {}) => {
    const active = currentSettings();
    const language = normalizeUiLanguage(input?.language, active.uiLanguage);
    const limits = {
      maxQueries: active.researchMaxQueries,
      maxSources: active.researchMaxSources,
    };
    if (!active.researchEnabled) {
      return normalizeResearch({
        status: 'skipped',
        queries: [],
        sources: [],
        dossier: {
          howItIsDone: [], referenceDesigns: [], deliverable: '', howToRun: '', acceptance: [], openQuestions: [],
        },
        reason: '建卡前自动联网做功课已在设置中关闭',
        at: Date.now(),
      }, limits);
    }
    const requirement = cleanText(input?.requirement, {
      field: '需求描述',
      max: MAX_REQUIREMENT_CHARS,
      required: true,
    });
    const title = typeof input?.title === 'string' ? input.title.trim().slice(0, MAX_TITLE_CHARS) : '';
    const provider = typeof active.researchSearchProvider === 'string' ? active.researchSearchProvider.trim() : '';
    const sessionId = typeof input?.sessionId === 'string' && input.sessionId ? input.sessionId : undefined;
    const runtimeRoute = resolveDefaultRoute(ctx);
    const sessionRoute = sessionId ? await resolveSessionModelRoute(ctx, sessionId) : null;
    const clarifyRoute = selectedModelRoute(active, null, 'clarify') ?? sessionRoute ?? runtimeRoute;
    const key = researchCacheKey({ requirement, title, provider, clarifyRoute, ...limits });
    const cached = researchCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return normalizeResearch(cached.value, limits) ?? cached.value;
    }
    if (cached) researchCache.delete(key);
    if (cacheOnly) return undefined;
    const llmProvider = active.modelProvider || clarifyRoute?.provider;
    const rules = await activePromptRules('research');
    const result = await researchRequirement({
      requirement,
      title,
      web: createResearchWeb(ctx, provider),
      generate: clarifyGenerate,
      timeoutMs: active.modelTimeoutMs,
      maxQueries: limits.maxQueries,
      maxSources: limits.maxSources,
      llmProvider,
      language,
      rules,
      sessionId,
      now: Date.now,
    });
    const normalized = normalizeResearch(result, limits) ?? result;
    trimResearchCache();
    researchCache.set(key, {
      value: normalized,
      expiresAt: Date.now() + (normalized.status === 'error' ? 60_000 : 10 * 60_000),
    });
    return normalized;
  };
  const acceptanceDeriver = async ({ requirement, title, language, sessionId } = {}) => {
    try {
      if (typeof clarifyGenerate !== 'function' || !clarifyModel.available(sessionId)) return [];
      const active = currentSettings();
      return await deriveAcceptanceItems({
        requirement,
        title,
        generate: clarifyGenerate,
        language: normalizeUiLanguage(language, active.uiLanguage),
        timeoutMs: active.modelTimeoutMs,
        sessionId,
      });
    } catch {
      return [];
    }
  };

  const clarifier = async input => {
    const active = currentSettings();
    const research = await resolveResearch(input);
    const language = normalizeUiLanguage(input?.language, active.uiLanguage);
    if (!active.clarifyEnabled) {
      const requirement = cleanText(input?.requirement, {
        field: '需求描述',
        max: MAX_REQUIREMENT_CHARS,
        required: true,
      });
      const history = normalizeClarifyHistory(input?.history, {
        maxRounds: active.clarifyMaxRounds,
        maxQuestions: active.clarifyMaxQuestions,
      });
      return {
        status: 'clear',
        refinedRequirement: history.length > 0 ? combineAnswersIntoRequirement(requirement, history) : requirement,
        summary: history.length > 0
          ? (language === 'en'
            ? 'Automatic clarification is off in settings; kept the original requirement and merged your answers.'
            : '自动需求澄清已在设置中关闭；已保留原始需求并合并已填写的回答。')
          : (language === 'en'
            ? 'Automatic clarification is off in settings; kept the original requirement.'
            : '自动需求澄清已在设置中关闭，已保留原始需求。'),
        round: history.length + 1,
        clarified: history.length > 0,
        disabled: true,
        research,
      };
    }
    // 技能清单带简介与触发条件：让模型基于用途评价打分，而不只是猜名字。
    let availableSkills = [];
    try {
      availableSkills = await scanSkills();
    } catch {
      availableSkills = [];
    }
    const policy = clarifyPolicy(active, input);
    const rules = await activePromptRules('clarify');
    const result = await clarifyRequirement({
      ...input,
      research,
      availableSkills,
      language,
      mode: policy.mode,
      autoRounds: policy.autoRounds,
      maxRounds: policy.maxRounds,
      maxQuestions: policy.maxQuestions,
      rules,
      ...(input?.forceFinalize === true ? { forceFinalize: true } : {}),
      timeoutMs: active.modelTimeoutMs,
      generate: clarifyGenerate,
    });
    return { ...result, research };
  };

  /**
   * 最终提示词生成阶段的本机技能推荐：读取 SKILL.md 正文做本地检索，
   * 再由当前对话模型为候选生成理由与重排；模型失败时降级为本地评分。
   * 返回全量 items（全部保留）、当前展示窗口 window 与兼容旧前端的推荐字段。
   */
  const skillRanker = async ({ requirement, language, offset, count, sessionId } = {}) => {
    const active = currentSettings();
    const lang = normalizeUiLanguage(language, active.uiLanguage);
    let skills = [];
    try {
      skills = await scanSkills({ includeContent: true });
    } catch {
      skills = [];
    }
    const visibleCount = normalizeSkillRecommendationCount(count ?? active.skillRecommendationCount);
    if (skills.length === 0) {
      return {
        items: [], window: [], total: 0, count: visibleCount, offset: 0,
        reranked: false, rerankError: '', language: lang,
        skillRecommendations: [], recommendedSkills: [],
      };
    }
    const result = await rankSkillsForPrompt({
      requirement: String(requirement ?? ''),
      skills,
      language: lang,
      generate: clarifyModel.available(sessionId) ? clarifyGenerate : null,
      count: visibleCount,
      offset,
      timeoutMs: active.modelTimeoutMs,
      sessionId,
    });
    const skillRecommendations = result.window.map(item => ({
      name: item.name,
      score: item.score,
      tag: item.tag,
      reason: item.reason,
      scenarios: item.scenarios,
      installed: item.installed,
      compatible: item.compatible,
      compatibilityReason: item.compatibilityReason,
      risk: item.risk,
      riskReasons: item.riskReasons,
      source: item.source,
      path: item.path,
      matchScore: item.matchScore,
      reasonSource: item.reasonSource,
    }));
    return {
      ...result,
      skillRecommendations,
      recommendedSkills: skillRecommendations.map(item => item.name),
    };
  };

  /** 技能详情按需读取：点击“详情”时才读正文，避免把 300 份 SKILL.md 全量塞进列表响应。 */
  const skillDetail = async ({ name } = {}) => {
    const wanted = typeof name === 'string' ? name.trim() : '';
    if (!wanted) throw new Error('缺少技能名');
    let skills = [];
    try {
      skills = await scanSkills({ includeContent: true });
    } catch {
      skills = [];
    }
    const skill = skills.find(item => item.name === wanted);
    if (!skill) throw new Error(`本机技能目录中找不到：${wanted}`);
    return {
      skill: {
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        source: skill.source,
        path: skill.path,
        meta: skill.meta || {},
        body: String(skill.body || '').slice(0, 6000),
      },
    };
  };
  const judge = async ({ card, analysis, events, sessionId }) => {
    const active = currentSettings();
    if (!active.autoJudgeEnabled) {
      return {
        status: 'skipped',
        reason: '自动判断已在设置中关闭。用户可在面板逐项确认后人工覆写完成，或重新开启自动判断，等待下一回合正常结束后复核。',
        summary: '',
      };
    }
    const rules = await activePromptRules('judge');
    return judgeCompletion({
      card,
      analysis,
      events,
      sessionId,
      timeoutMs: active.modelTimeoutMs,
      generate: judgeGenerate,
      rules,
    });
  };

  const perceptor = new SessionPerceptor({
    store,
    readSession: sessionId => {
      const sessionQuery = getOptionalService(ctx, 'sessionQuery');
      if (!sessionQuery || typeof sessionQuery.readSession !== 'function') {
        throw new Error('当前 DSH 环境缺少会话查询服务（sessionQuery）');
      }
      return sessionQuery.readSession(sessionId);
    },
    readTitle: sessionId => {
      const sessionQuery = getOptionalService(ctx, 'sessionQuery');
      return sessionQuery && typeof sessionQuery.readTitle === 'function'
        ? sessionQuery.readTitle(sessionId)
        : undefined;
    },
    readTitles: sessionIds => {
      const sessionQuery = getOptionalService(ctx, 'sessionQuery');
      return sessionQuery && typeof sessionQuery.readTitleSnapshots === 'function'
        ? sessionQuery.readTitleSnapshots(sessionIds)
        : undefined;
    },
    pageSize: () => currentSettings().existingPageSize,
    // 优先读宿主投影缓存里的标题（零 I/O），只对最终候选会话生效；未命中再退到 readTitleSnapshots。
    readCachedProjection: header => {
      const sessionProjections = getOptionalService(ctx, 'sessionProjections');
      if (!sessionProjections || typeof sessionProjections.getProjectionsFromCache !== 'function') return undefined;
      const keys = typeof sessionProjections.summaryKeys === 'function'
        ? sessionProjections.summaryKeys()
        : ['title'];
      let block = sessionProjections.getProjectionsFromCache(header, keys);
      if (block === undefined) {
        block = sessionProjections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true });
      }
      if (block === undefined) return undefined;
      const title = block?.values?.title;
      return typeof title === 'string' && title.trim().length > 0 ? title : null;
    },
    listSessions: () => {
      const sessionQuery = getOptionalService(ctx, 'sessionQuery');
      return sessionQuery && typeof sessionQuery.listSessions === 'function'
        ? sessionQuery.listSessions()
        : [];
    },
    isArchived: sessionId => {
      try {
        const registry = ctx.get('workspaceRegistry');
        return Array.isArray(registry?.archivedSessionIds) && registry.archivedSessionIds.includes(sessionId);
      } catch {
        return false;
      }
    },
    judge,
    warn: logWarn,
  });

  const settingsService = {
    async get({ refresh = false, sessionId } = {}) {
      const entry = ctx.fiber?.entry;
      const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined;
      const writable = Boolean(entry && editor && typeof editor.edit === 'function');
      const cached = modelCatalogCache.peek();
      // 设置本身不等待模型目录：命中缓存就顺带返回，否则后台预取，目录由独立动作加载。
      if (!cached) {
        void loadModelCatalog({ sessionId }).catch(() => {});
      }
      const sessionRoute = await resolveSessionModelRoute(ctx, sessionId);
      const catalogBase = cached || emptyModelCatalog();
      return {
        settings: currentSettings(),
        defaults: { ...SETTING_DEFAULTS },
        writable,
        modelCatalog: { ...catalogBase, defaultRoute: resolveDefaultRoute(ctx), sessionRoute },
        searchProviders: listWebSearchProviders(ctx).providers,
        ...(!cached ? { modelCatalogPending: true } : {}),
        ...(writable ? {} : { reason: '当前 DSH 环境缺少配置编辑器或插件条目，无法在面板内保存设置。' }),
      };
    },
    async modelCatalog({ refresh = false, sessionId } = {}) {
      return { modelCatalog: await loadModelCatalog({ refresh: refresh === true, sessionId }) };
    },
    async save(patch) {
      const entry = ctx.fiber?.entry;
      const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined;
      if (!entry || !editor || typeof editor.edit !== 'function') {
        throw new Error('当前 DSH 环境不支持在面板内保存设置（缺少配置编辑器或插件条目）');
      }
      // editor.edit 的 change 回调是同步的：先按当前配置生成候选并校验变更过的模型选择，再串行写入。
      const current = currentSettings();
      const candidate = validateSettingsPatch(patch, current);
      for (const [label, providerKey, modelKey] of [
        ['需求澄清模型', 'modelProvider', 'modelName'],
        ['完成判定模型', 'judgeModelProvider', 'judgeModelName'],
      ]) {
        if ((candidate[providerKey] || '') === (current[providerKey] || '')
          && (candidate[modelKey] || '') === (current[modelKey] || '')) continue;
        const selection = await checkModelSelection(getLlm(), candidate[providerKey], candidate[modelKey]);
        if (!selection.ok) throw new Error(`${label}：${selection.error}`);
      }
      if ((candidate.researchSearchProvider || '') !== (current.researchSearchProvider || '') && candidate.researchSearchProvider) {
        const catalog = listWebSearchProviders(ctx);
        if (catalog.error) throw new Error(`无法读取联网搜索提供方目录：${catalog.error}`);
        if (!catalog.providers.some(provider => provider.id === candidate.researchSearchProvider)) {
          throw new Error(`联网搜索提供方不存在或未注册：${candidate.researchSearchProvider}`);
        }
      }
      await validateLaunchDefaults(ctx, candidate, current);
      await editor.edit(entry, raw => {
        const base = raw && typeof raw === 'object' ? raw : {};
        const next = validateSettingsPatch(patch, readSettings(base));
        return { ...base, ...next };
      });
      modelCatalogCache.invalidate();
      void loadModelCatalog().catch(() => {});
      return {
        settings: currentSettings(),
        defaults: { ...SETTING_DEFAULTS },
        writable: true,
        modelCatalogPending: true,
        searchProviders: listWebSearchProviders(ctx).providers,
      };
    },
  };
  // ===== 语音转写、附件解析与后台多需求并发做功课能力（独立适配层） =====
  const sttService = createSttService(ctx, () => currentSettings());
  const hostAttachments = getOptionalService(ctx, 'attachments');
  const visionRunner = createModelRunner(ctx, {
    getRoute: () => configuredAuxRoute('clarify'),
  });
  const attachmentRegistry = createAttachmentRegistry({
    hostAttachments,
    python: currentSettings().attachmentPython || undefined,
    vision: async ({ buffer, mediaType, attachmentRef, signal, sessionId }) => {
      const active = currentSettings();
      const timeoutMs = Math.max(60000, active.modelTimeoutMs, 90000);
      // 1) 若显式选择的澄清模型或当前会话模型支持 image 输入，优先走宿主多模态 llm.stream
      let hostVisionAvailable = false;
      try {
        const llm = getLlm();
        const route = configuredAuxRoute('clarify')
          ?? await resolveSessionModelRoute(ctx, sessionId)
          ?? resolveDefaultRoute(ctx);
        if (route && typeof llm?.resolveModelInfo === 'function') {
          const info = await Promise.resolve(llm.resolveModelInfo(route.provider, route.model));
          hostVisionAvailable = Array.isArray(info?.inputModalities) && info.inputModalities.includes('image');
        }
      } catch { hostVisionAvailable = false; }
      if (hostVisionAvailable && attachmentRef) {
        try {
          const res = await visionRunner.generate({
            system: '你是图片理解助手。请仔细观察图片，准确提取其中的关键文字（逐字转写）、界面布局/结构、图表或界面信息，并用清晰中文总结要点。不要编造看不清的文字。',
            user: '请描述并转写这张图片中的关键文字、结构与界面信息，作为用户需求的参考资料。',
            imageAttachment: attachmentRef,
            maxTokens: 1200,
            timeoutMs: Math.min(timeoutMs, 60000),
            externalSignal: signal || null,
            sessionId,
          });
          if (res?.text) return res.text;
        } catch { /* 宿主视觉失败时继续尝试配置的 OpenAI 兼容视觉引擎 */ }
      }
      // 2) 可替换外部/本地视觉引擎（默认读取本机 Ollama OpenAI 兼容接口，与宿主多模态解耦）
      const baseUrl = String(active.visionBaseUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
      const model = active.visionModel || 'qwen3.5:4b';
      const b64 = Buffer.from(buffer).toString('base64');
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(active.visionApiKey ? { authorization: `Bearer ${active.visionApiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: '请仔细观察这张图片：1) 逐字转写图中全部关键文字（含标题、按钮、代码或标注）；2) 说明界面/图表的布局结构。只输出转写与结构描述，不要臆造。' },
              { type: 'image_url', image_url: { url: `data:${mediaType || 'image/png'};base64,${b64}` } },
            ],
          }],
          max_tokens: 900,
          temperature: 0,
          stream: false,
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`外部视觉引擎 HTTP ${response.status}（${baseUrl}）：${detail.slice(0, 200)}`);
      }
      const data = await response.json();
      return String(data?.choices?.[0]?.message?.content || '').trim();
    },
  });
  const attachmentLimits = active => ({
    ...readHostAttachmentLimits(hostAttachments),
    maxFileBytes: active.attachmentMaxFileMB * 1024 * 1024,
    maxTotalBytes: active.attachmentMaxTotalMB * 1024 * 1024,
    maxTotalContextChars: active.attachmentContextChars,
    maxSingleContextChars: active.attachmentMaxSingleChars,
  });
  const workJobs = new WorkJobManager({
    file: () => {
      const cardsPath = resolveDataFilePath(currentSettings().dataFile);
      const idx = Math.max(cardsPath.lastIndexOf('/'), cardsPath.lastIndexOf('\\'));
      return `${idx >= 0 ? cardsPath.slice(0, idx + 1) : ''}work-jobs.json`;
    },
    getConcurrency: () => currentSettings().maxConcurrentJobs,
  });
  workJobs.configureHooks({
    processAttachments: async (items, { signal, onItemUpdate, sessionId }) => {
      const active = currentSettings();
      return attachmentRegistry.processBatch(items, {
        signal,
        limits: attachmentLimits(active),
        onItemUpdate,
        sessionId,
      });
    },
    runResearch: async ({ requirement, title, signal, language, sessionId }) => {
      const active = currentSettings();
      if (!active.researchEnabled) {
        return normalizeResearch({
          status: 'skipped', queries: [], sources: [],
          dossier: { howItIsDone: [], referenceDesigns: [], deliverable: '', howToRun: '', acceptance: [], openQuestions: [] },
          reason: '建卡前自动联网做功课已在设置中关闭', at: Date.now(),
        });
      }
      const provider = active.researchSearchProvider || '';
      const runtimeRoute = resolveDefaultRoute(ctx);
      const sessionRoute = sessionId ? await resolveSessionModelRoute(ctx, sessionId) : null;
      const effectiveRoute = configuredAuxRoute('clarify') ?? sessionRoute ?? runtimeRoute;
      const rules = await activePromptRules('research');
      return runMultiRoundResearch({
        requirement,
        title,
        web: createResearchWeb(ctx, provider),
        generate: clarifyGenerate,
        timeoutMs: active.modelTimeoutMs,
        maxQueries: active.researchMaxQueries,
        maxSources: active.researchMaxSources,
        maxRounds: active.researchMaxRounds,
        budgetTimeoutMs: Math.max(active.researchTimeoutMs, active.modelTimeoutMs * 2),
        llmProvider: active.modelProvider || effectiveRoute?.provider,
        language: normalizeUiLanguage(language, active.uiLanguage),
        sessionId,
        signal,
        rules,
      });
    },
    runClarify: async ({ requirement, title, history, research, attachmentContext, forceFinalize, signal, language, sessionId }) => {
      const active = currentSettings();
      let availableSkills = [];
      try {
        availableSkills = await scanSkills();
      } catch { availableSkills = []; }
      const policy = clarifyPolicy(active);
      const rules = await activePromptRules('clarify');
      return clarifyRequirement({
        requirement,
        title,
        history,
        research,
        attachmentContext,
        forceFinalize,
        signal,
        availableSkills,
        language: normalizeUiLanguage(language, active.uiLanguage),
        mode: policy.mode,
        autoRounds: policy.autoRounds,
        maxRounds: policy.maxRounds,
        maxQuestions: policy.maxQuestions,
        rules,
        sessionId,
        timeoutMs: active.modelTimeoutMs,
        generate: (args) => clarifyGenerate(signal ? { ...args, signal } : args),
      });
    },
  });
  ctx.effect(() => {
    workJobs.start();
    return () => workJobs.dispose();
  }, 'dsh-makeit: concurrent work job queue');

  const evolutionHandlers = {
    state: async () => {
      const cards = await store.list({ includeDeleted: false });
      const categories = await evolution.aggregateCategories(cards);
      const state = await evolution.getState();
      const recentRetro = (Array.isArray(cards) ? cards : [])
        .filter(card => card && card.retroNote && Array.isArray(card.retroNote.items) && card.retroNote.items.length > 0)
        .slice()
        .sort((left, right) => (Number(right.retroNote.at) || 0) - (Number(left.retroNote.at) || 0))
        .slice(0, 10)
        .map(card => ({
          cardId: card.id,
          title: card.title,
          at: Number.isFinite(card.retroNote.at) ? card.retroNote.at : 0,
          items: card.retroNote.items.map(item => ({ area: item.area, text: item.text })),
        }));
      return { categories, proposals: state.proposals, rules: state.rules, recentRetro };
    },
    generateProposals: ({ sessionId } = {}) => evolutionGenerateProposals(sessionId),
    acceptProposal: async ({ id } = {}) => {
      const key = typeof id === 'string' ? id.trim() : '';
      const proposals = await evolution.listProposals();
      const proposal = proposals.find(item => item.id === key);
      if (!proposal) throw new Error(`提案不存在：${key}`);
      if (proposal.status !== 'pending') throw new Error('只有待处理的提案可以采纳');
      const rule = await evolution.createRule({
        text: proposal.ruleText,
        category: proposal.category,
        enforce: proposal.enforce,
        promptTargets: proposal.promptTargets,
        evidence: proposal.cardIds,
        sourceProposalId: proposal.id,
      });
      await evolution.updateProposalStatus(proposal.id, 'accepted', rule.id);
      return {
        rule,
        proposals: await evolution.listProposals(),
        rules: await evolution.listRules(),
      };
    },
    dismissProposal: async ({ id } = {}) => {
      const key = typeof id === 'string' ? id.trim() : '';
      const proposals = await evolution.listProposals();
      const proposal = proposals.find(item => item.id === key);
      if (!proposal) throw new Error(`提案不存在：${key}`);
      if (proposal.status !== 'pending') throw new Error('只有待处理的提案可以忽略');
      await evolution.updateProposalStatus(proposal.id, 'dismissed');
      return { proposals: await evolution.listProposals(), rules: await evolution.listRules() };
    },
    updateRule: async ({ id, patch } = {}) => {
      const rule = await evolution.updateRule(id, patch && typeof patch === 'object' ? patch : {});
      return { rule, rules: await evolution.listRules() };
    },
    deleteRule: async ({ id } = {}) => {
      await evolution.deleteRule(id);
      return { rules: await evolution.listRules() };
    },
  };

  const handler = createTaskCardsHandler(operations, {
    warn: logWarn,
    clarifier,
    perceptor,
    settings: settingsService,
    launchOptions: ({ sessionId }) => launchOptionsFor(ctx, currentSettings(), sessionId),
    researchResolver: input => resolveResearch(input, { cacheOnly: true }),
    acceptanceDeriver,
    predictor,
    promptPreviewTokens,
    skillCatalog: async () => ({ skills: await scanSkills() }),
    skillRanker,
    skillDetail,
    reframe,
    splitPlan,
    splitAccept,
    stt: sttService,
    environmentCheck: () => environmentCheck({ settings: currentSettings(), sttService }),
    evolution: evolutionHandlers,
    attachments: {
      processBatch: (items, opts = {}) => {
        const active = currentSettings();
        return attachmentRegistry.processBatch(items, { ...opts, limits: attachmentLimits(active) });
      },
    },
    workJobs,
  });
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/makeit/api', handler }), 'dsh-makeit: HTTP API');
  ctx.effect(() => ctx.tools.register(createTaskCardsTool(operations, acceptanceDeriver)), 'dsh-makeit: makeit tool');

  // 会话感知：监听所有会话回合事件；卸载时解除监听并丢弃迟到的判断结果。
  ctx.effect(() => {
    const offSessionEvents = ctx.on('session/event', (session, event) => {
      Promise.resolve(perceptor.onSessionEvent(session, event)).catch(error => {
        logWarn(`session event handling failed: ${errorMessage(error)}`);
      });
    });
    const reconcileTimer = setTimeout(() => {
      perceptor.reconcile().catch(error => logWarn(`session reconcile failed: ${errorMessage(error)}`));
    }, 1000);
    return () => {
      try {
        offSessionEvents?.();
      } catch {
        // 忽略解除监听失败。
      }
      clearTimeout(reconcileTimer);
      perceptor.dispose();
    };
  }, 'dsh-makeit: session perception');
}

// 导出给复用方（模块内部仍保留对 DSH 运行时的扩展入口）。
export { buildInitialPrompt, buildRevisionPrompt, TaskCardStore } from './lib/store.js';
export { TaskCardOperations, publicCard, listCard } from './lib/operations.js';
export { createTaskCardsHandler } from './lib/http.js';
export { clarifyRequirement, buildClarifyPrompt, parseClarifyOutput, buildReframePrompt, parseReframeResponse } from './lib/clarify.js';
export { buildRetroPrompt, parseRetroResponse, normalizeRetroNote } from './lib/retro.js';
export { buildSplitPlanPrompt, parseSplitPlanResponse, validateSplitSteps } from './lib/split.js';
export { judgeCompletion, analyzeSessionEvents, buildJudgePrompt, parseJudgeOutput, extractHumanPrompts, lastExplicitTaskAction } from './lib/judge.js';
export { SessionPerceptor } from './lib/perception.js';
export { EvolutionStore } from './lib/evolution.js';
