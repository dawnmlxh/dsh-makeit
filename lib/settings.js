/**
 * 插件设置：默认值、合法性校验、实时读取与数据文件路径解析。
 * 纯 Node 模块，不依赖 DSH 运行时。
 */
import { isAbsolute, resolve } from 'node:path';
import { defaultDataFile } from './store.js';

const MAX_DATA_FILE_CHARS = 1024;
const MAX_MODEL_FIELD_CHARS = 200;
const MAX_LAUNCH_FIELD_CHARS = 200;
const MAX_WORKSPACE_ID_CHARS = 300;

/** 入口显示位置：侧栏与设置页、仅侧栏、仅设置页。 */
export const ENTRY_LOCATIONS = Object.freeze(['both', 'sidebar', 'settings']);
export const DEFAULT_ENTRY_LOCATION = 'both';
export const CLARIFY_MODES = Object.freeze(['light', 'thorough']);
export const UI_LANGUAGES = Object.freeze(['auto', 'zh', 'en']);

/** 全部可配置参数及其默认值。新增字段时同步 Config schema、校验与客户端表单。 */
export const SETTING_DEFAULTS = Object.freeze({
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
  researchMaxQueries: 3,
  researchMaxSources: 5,
  researchSearchProvider: '',
  entryLocation: DEFAULT_ENTRY_LOCATION,
  uiLanguage: 'auto',
  floatCardEnabled: true,
  inputPredictionEnabled: false,
  defaultAgentPreset: '',
  defaultPermissionPreset: '',
  defaultWorkspaceId: 'auto',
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
});

/** 布尔型设置项；其余项由 SETTING_RULES 或 dataFile 分支校验。 */
export const SETTING_BOOLEAN_KEYS = Object.freeze([
  'clarifyEnabled',
  'clarifyAutoRounds',
  'autoJudgeEnabled',
  'defaultStartNewSession',
  'researchEnabled',
  'floatCardEnabled',
  'inputPredictionEnabled',
]);

export const STT_ENGINE_OPTIONS = Object.freeze(['auto', 'host', 'local-whisper', 'external-command']);

/** 整型设置项的合法闭区间与错误文案里使用的字段名。 */
export const SETTING_RULES = Object.freeze({
  clarifyMaxRounds: { min: 1, max: 15, label: '最多澄清轮数' },
  clarifyMaxQuestions: { min: 1, max: 12, label: '每轮最多问题数' },
  existingPageSize: { min: 1, max: 50, label: '现有会话每页数量' },
  pollIntervalMs: { min: 1000, max: 60000, label: '任务列表刷新间隔' },
  modelTimeoutMs: { min: 5000, max: 300000, label: '模型调用超时' },
  researchMaxQueries: { min: 1, max: 5, label: '做功课检索式数量' },
  researchMaxSources: { min: 1, max: 10, label: '做功课最多来源数' },
  maxConcurrentJobs: { min: 1, max: 12, label: '同时做功课的最大任务数' },
  sttTimeoutMs: { min: 5000, max: 600000, label: '语音识别超时' },
  attachmentMaxFileMB: { min: 1, max: 500, label: '附件单文件上限（MB）' },
  attachmentMaxTotalMB: { min: 5, max: 2000, label: '附件总量上限（MB）' },
  attachmentContextChars: { min: 2000, max: 100000, label: '附件上下文预算（字符）' },
  attachmentMaxSingleChars: { min: 6000, max: 100000, label: '附件单文件正文上限（字符）' },
  researchMaxRounds: { min: 1, max: 4, label: '做功课检索轮次预算' },
  researchTimeoutMs: { min: 10000, max: 300000, label: '单轮做功课检索超时' },
  skillRecommendationCount: { min: 1, max: 50, label: '技能推荐默认展示数量' },
});

const BOOLEAN_LABELS = {
  clarifyEnabled: '创建前自动澄清',
  clarifyAutoRounds: '自动选择澄清轮数',
  autoJudgeEnabled: '自动完成判断',
  defaultStartNewSession: '新建时默认开始新会话',
  researchEnabled: '建卡前自动联网做功课',
  floatCardEnabled: '悬浮进度卡',
  inputPredictionEnabled: '输入框智能补全',
};
const MODEL_FIELD_LABELS = {
  modelProvider: '模型提供方',
  modelName: '模型 ID',
  judgeModelProvider: '完成判定模型提供方',
  judgeModelName: '完成判定模型 ID',
};
const MODEL_FIELD_PAIRS = Object.freeze([
  ['modelProvider', 'modelName'],
  ['judgeModelProvider', 'judgeModelName'],
]);
const LAUNCH_FIELD_LABELS = {
  defaultAgentPreset: '默认会话模式',
  defaultPermissionPreset: '默认会话权限',
  defaultWorkspaceId: '默认工作区',
};

/** 读取一个设置值：兼容 volatile 活引用 `.get()` 与普通对象字面量。 */
function readLive(source, key) {
  if (!source || typeof source !== 'object') return undefined;
  const raw = source[key];
  if (raw && typeof raw === 'object' && typeof raw.get === 'function') {
    try {
      return raw.get();
    } catch {
      return undefined;
    }
  }
  return raw;
}

/** 把单个设置值清洗成合法值；类型或范围不合法时退回该字段默认值。 */
function sanitizeSetting(key, value) {
  if (SETTING_BOOLEAN_KEYS.includes(key)) {
    return typeof value === 'boolean' ? value : SETTING_DEFAULTS[key];
  }
  const rule = SETTING_RULES[key];
  if (rule) {
    return Number.isInteger(value) && value >= rule.min && value <= rule.max
      ? value
      : SETTING_DEFAULTS[key];
  }
  if (key === 'dataFile') {
    if (typeof value !== 'string') return SETTING_DEFAULTS.dataFile;
    const text = value.trim();
    return text.length <= MAX_DATA_FILE_CHARS ? text : SETTING_DEFAULTS.dataFile;
  }
  if (key === 'entryLocation') {
    return typeof value === 'string' && ENTRY_LOCATIONS.includes(value.trim())
      ? value.trim()
      : SETTING_DEFAULTS.entryLocation;
  }
  if (key === 'clarifyMode') {
    return typeof value === 'string' && CLARIFY_MODES.includes(value.trim())
      ? value.trim()
      : SETTING_DEFAULTS.clarifyMode;
  }
  if (key === 'uiLanguage') {
    return typeof value === 'string' && UI_LANGUAGES.includes(value.trim())
      ? value.trim()
      : SETTING_DEFAULTS.uiLanguage;
  }
  if (key === 'defaultAgentPreset' || key === 'defaultPermissionPreset') {
    if (typeof value !== 'string') return '';
    const text = value.trim();
    return text.length <= MAX_LAUNCH_FIELD_CHARS ? text : '';
  }
  if (key === 'researchSearchProvider') {
    if (typeof value !== 'string') return '';
    const text = value.trim();
    return text.length <= MAX_LAUNCH_FIELD_CHARS ? text : '';
  }
  if (key === 'defaultWorkspaceId') {
    if (typeof value !== 'string') return 'auto';
    const text = value.trim();
    return text.length > 0 && text.length <= MAX_WORKSPACE_ID_CHARS ? text : 'auto';
  }
  if (key === 'sttEngine') {
    return typeof value === 'string' && STT_ENGINE_OPTIONS.includes(value.trim()) ? value.trim() : SETTING_DEFAULTS.sttEngine;
  }
  if (['sttProviderId', 'sttCommand', 'sttPythonPath', 'sttModelDir', 'attachmentPython', 'visionBaseUrl', 'visionModel', 'visionApiKey'].includes(key)) {
    if (typeof value !== 'string') return SETTING_DEFAULTS[key] || '';
    const max = key === 'sttCommand' ? 1000 : 500;
    const trimmed = value.trim().slice(0, max);
    if (!trimmed && (key === 'visionBaseUrl' || key === 'visionModel')) return SETTING_DEFAULTS[key];
    return trimmed;
  }
  if (key === 'sttLanguage') {
    if (typeof value !== 'string') return 'auto';
    const text = value.trim();
    return text.length > 0 && text.length <= 30 ? text : 'auto';
  }
  return SETTING_DEFAULTS[key];
}

/** 读取当前生效的全部设置；缺失或非法的字段回落到默认值。 */
export function readSettings(source) {
  const result = {};
  for (const key of Object.keys(SETTING_DEFAULTS)) {
    if (MODEL_FIELD_PAIRS.some(pair => pair.includes(key))) continue;
    result[key] = sanitizeSetting(key, readLive(source, key));
  }
  for (const [providerKey, modelKey] of MODEL_FIELD_PAIRS) {
    const rawProvider = readLive(source, providerKey);
    const rawModel = readLive(source, modelKey);
    const provider = typeof rawProvider === 'string' && rawProvider.trim().length <= MAX_MODEL_FIELD_CHARS
      ? rawProvider.trim()
      : '';
    const model = typeof rawModel === 'string' && rawModel.trim().length <= MAX_MODEL_FIELD_CHARS
      ? rawModel.trim()
      : '';
    // 只保存一半的模型路由视为无效配置，成对回落到“跟随 DSH 默认模型”。
    result[providerKey] = provider && model ? provider : '';
    result[modelKey] = provider && model ? model : '';
  }
  result.entryLocation = result.entryLocation || DEFAULT_ENTRY_LOCATION;
  return result;
}

/**
 * 校验并合并一份设置补丁：只接受已知字段，整型字段必须是合法范围内的整数，
 * dataFile 必须是空字符串（使用默认位置）或绝对路径。返回合并后的完整设置。
 */
export function validateSettingsPatch(patch, current = SETTING_DEFAULTS) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('设置必须是 JSON 对象');
  }
  const next = readSettings(current);
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(SETTING_DEFAULTS, key)) throw new Error(`未知设置项：${key}`);
    const value = patch[key];
    if (SETTING_BOOLEAN_KEYS.includes(key)) {
      if (typeof value !== 'boolean') throw new Error(`${BOOLEAN_LABELS[key]}必须是布尔值`);
      next[key] = value;
      continue;
    }
    const rule = SETTING_RULES[key];
    if (rule) {
      if (!Number.isInteger(value) || value < rule.min || value > rule.max) {
        throw new Error(`${rule.label}必须是 ${rule.min}–${rule.max} 之间的整数`);
      }
      next[key] = value;
      continue;
    }
    if (Object.hasOwn(MODEL_FIELD_LABELS, key)) {
      if (typeof value !== 'string') throw new Error(`${MODEL_FIELD_LABELS[key]}必须是字符串`);
      const text = value.trim();
      if (text.length > MAX_MODEL_FIELD_CHARS) {
        throw new Error(`${MODEL_FIELD_LABELS[key]}不能超过 ${MAX_MODEL_FIELD_CHARS} 个字符`);
      }
      next[key] = text;
      continue;
    }
    if (key === 'entryLocation') {
      if (typeof value !== 'string') throw new Error('入口显示位置必须是字符串');
      const location = value.trim();
      if (!ENTRY_LOCATIONS.includes(location)) {
        throw new Error('入口显示位置必须是 both、sidebar 或 settings 之一');
      }
      next.entryLocation = location;
      continue;
    }
    if (key === 'clarifyMode') {
      if (typeof value !== 'string' || !CLARIFY_MODES.includes(value.trim())) {
        throw new Error('需求澄清方式必须是 light 或 thorough 之一');
      }
      next.clarifyMode = value.trim();
      continue;
    }
    if (key === 'uiLanguage') {
      if (typeof value !== 'string' || !UI_LANGUAGES.includes(value.trim())) {
        throw new Error('界面语言必须是 auto、zh 或 en 之一');
      }
      next.uiLanguage = value.trim();
      continue;
    }
    if (key === 'defaultAgentPreset' || key === 'defaultPermissionPreset') {
      if (typeof value !== 'string') throw new Error(`${LAUNCH_FIELD_LABELS[key]}必须是字符串`);
      const text = value.trim();
      if (text.length > MAX_LAUNCH_FIELD_CHARS) {
        throw new Error(`${LAUNCH_FIELD_LABELS[key]}不能超过 ${MAX_LAUNCH_FIELD_CHARS} 个字符`);
      }
      next[key] = text;
      continue;
    }
    if (key === 'researchSearchProvider') {
      if (typeof value !== 'string') throw new Error('联网搜索提供方必须是字符串');
      const text = value.trim();
      if (text.length > MAX_LAUNCH_FIELD_CHARS) {
        throw new Error(`联网搜索提供方不能超过 ${MAX_LAUNCH_FIELD_CHARS} 个字符`);
      }
      next.researchSearchProvider = text;
      continue;
    }
    if (key === 'defaultWorkspaceId') {
      if (typeof value !== 'string') throw new Error('默认工作区必须是字符串');
      const text = value.trim();
      if (text.length > MAX_WORKSPACE_ID_CHARS) {
        throw new Error(`默认工作区 ID 不能超过 ${MAX_WORKSPACE_ID_CHARS} 个字符`);
      }
      next.defaultWorkspaceId = text.length > 0 ? text : 'auto';
      continue;
    }
    if (key === 'sttEngine') {
      if (typeof value !== 'string' || !STT_ENGINE_OPTIONS.includes(value.trim())) {
        throw new Error('语音识别引擎必须是 auto、host、local-whisper 或 external-command');
      }
      next.sttEngine = value.trim();
      continue;
    }
    if (['sttProviderId', 'sttCommand', 'sttPythonPath', 'sttModelDir', 'attachmentPython', 'sttLanguage', 'visionBaseUrl', 'visionModel', 'visionApiKey'].includes(key)) {
      if (typeof value !== 'string') throw new Error(`${key} 必须是字符串`);
      next[key] = key === 'sttLanguage' ? (value.trim() || 'auto') : value.trim();
      continue;
    }
    if (typeof value !== 'string') throw new Error('数据文件路径必须是字符串（留空使用默认位置）');
    const text = value.trim();
    if (text.length > MAX_DATA_FILE_CHARS) {
      throw new Error(`数据文件路径不能超过 ${MAX_DATA_FILE_CHARS} 个字符`);
    }
    if (text.length > 0 && !isAbsolute(text)) {
      throw new Error('数据文件路径必须是绝对路径，或留空使用默认位置');
    }
    next.dataFile = text;
  }
  for (const [providerKey, modelKey] of MODEL_FIELD_PAIRS) {
    if (Boolean(next[providerKey]) !== Boolean(next[modelKey])) {
      throw new Error(providerKey === 'modelProvider'
        ? '模型提供方与模型 ID 必须同时填写或同时留空'
        : '完成判定模型提供方与模型 ID 必须同时填写或同时留空');
    }
  }
  return next;
}

/** 解析实际数据文件路径：留空用宿主默认数据目录，相对路径按进程工作目录解析。 */
export function resolveDataFilePath(configured) {
  const value = typeof configured === 'string' ? configured.trim() : '';
  if (!value) return defaultDataFile();
  return isAbsolute(value) ? value : resolve(value);
}
