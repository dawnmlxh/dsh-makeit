import test from 'node:test';
import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import {
  SETTING_DEFAULTS,
  SETTING_RULES,
  readSettings,
  validateSettingsPatch,
  resolveDataFilePath,
} from '../lib/settings.js';
import { defaultDataFile } from '../lib/store.js';

const ABSOLUTE_DATA_FILE = process.platform === 'win32'
  ? 'D:/data/cards.json'
  : '/tmp/makeit/data/cards.json';

test('readSettings reads plain values and live refs, falling back to defaults', () => {
  assert.deepEqual(readSettings(undefined), SETTING_DEFAULTS);
  assert.deepEqual(readSettings({ unknown: 1 }), SETTING_DEFAULTS);
  assert.equal(SETTING_DEFAULTS.clarifyMode, 'thorough');
  const live = readSettings({
    clarifyEnabled: { get: () => false },
    clarifyMode: { get: () => 'light' },
    clarifyMaxRounds: { get: () => 5 },
    clarifyMaxQuestions: { get: () => 4 },
    autoJudgeEnabled: { get: () => false },
    existingPageSize: { get: () => 25 },
    pollIntervalMs: { get: () => 5000 },
    modelTimeoutMs: { get: () => 60000 },
    defaultStartNewSession: { get: () => false },
    dataFile: { get: () => ABSOLUTE_DATA_FILE },
    modelProvider: { get: () => 'deepseek' },
    modelName: { get: () => 'deepseek-chat' },
    judgeModelProvider: { get: () => 'judge-provider' },
    judgeModelName: { get: () => 'judge-model' },
    entryLocation: { get: () => 'settings' },
  });
  assert.equal(live.clarifyEnabled, false);
  assert.equal(live.clarifyMode, 'light');
  assert.equal(live.clarifyMaxRounds, 5);
  assert.equal(live.clarifyMaxQuestions, 4);
  assert.equal(live.autoJudgeEnabled, false);
  assert.equal(live.existingPageSize, 25);
  assert.equal(live.pollIntervalMs, 5000);
  assert.equal(live.modelTimeoutMs, 60000);
  assert.equal(live.defaultStartNewSession, false);
  assert.equal(live.dataFile, ABSOLUTE_DATA_FILE);
  assert.equal(live.modelProvider, 'deepseek');
  assert.equal(live.modelName, 'deepseek-chat');
  assert.equal(live.judgeModelProvider, 'judge-provider');
  assert.equal(live.judgeModelName, 'judge-model');
  assert.equal(live.entryLocation, 'settings');
});

test('readSettings ignores malformed stored values and keeps the matching default', () => {
  const read = readSettings({
    clarifyEnabled: 'yes',
    clarifyMode: 'aggressive',
    clarifyMaxRounds: 0,
    clarifyMaxQuestions: 99,
    autoJudgeEnabled: null,
    existingPageSize: 1.5,
    pollIntervalMs: 10,
    modelTimeoutMs: 999999,
    defaultStartNewSession: 1,
    dataFile: 42,
    modelProvider: 'only-provider',
    modelName: 99,
    judgeModelProvider: 'only-judge-provider',
    judgeModelName: 99,
    entryLocation: 'somewhere-else',
  });
  assert.deepEqual(read, SETTING_DEFAULTS);
});

test('readSettings keeps a complete model pair and falls back to defaults for a half pair', () => {
  const pair = readSettings({ modelProvider: ' deepseek ', modelName: ' deepseek-chat ' });
  assert.equal(pair.modelProvider, 'deepseek');
  assert.equal(pair.modelName, 'deepseek-chat');
  const half = readSettings({ modelProvider: 'deepseek', modelName: '' });
  assert.equal(half.modelProvider, '');
  assert.equal(half.modelName, '');
  const judgePair = readSettings({ judgeModelProvider: ' deepseek ', judgeModelName: ' judge-chat ' });
  assert.equal(judgePair.judgeModelProvider, 'deepseek');
  assert.equal(judgePair.judgeModelName, 'judge-chat');
  assert.equal(judgePair.modelProvider, '');
  const judgeHalf = readSettings({ judgeModelProvider: 'deepseek', judgeModelName: '' });
  assert.equal(judgeHalf.judgeModelProvider, '');
  assert.equal(judgeHalf.judgeModelName, '');
});

test('validateSettingsPatch merges partial patches and rejects bad values with field names', () => {
  const next = validateSettingsPatch({ autoJudgeEnabled: false, clarifyMaxRounds: 5, dataFile: ABSOLUTE_DATA_FILE });
  assert.equal(next.autoJudgeEnabled, false);
  assert.equal(next.clarifyMaxRounds, 5);
  assert.equal(next.dataFile, ABSOLUTE_DATA_FILE);
  assert.equal(next.clarifyEnabled, true);
  assert.equal(next.existingPageSize, 10);

  const merged = validateSettingsPatch({ autoJudgeEnabled: true }, next);
  assert.equal(merged.autoJudgeEnabled, true);
  assert.equal(merged.clarifyMaxRounds, 5);
  assert.equal(merged.dataFile, ABSOLUTE_DATA_FILE);

  assert.throws(() => validateSettingsPatch(null), /设置必须是/);
  assert.throws(() => validateSettingsPatch([]), /设置必须是/);
  assert.throws(() => validateSettingsPatch({ unknown: 1 }), /未知设置项/);
  assert.throws(() => validateSettingsPatch({ clarifyMaxRounds: 16 }), /最多澄清轮数.*1–15/);
  assert.throws(() => validateSettingsPatch({ clarifyMaxQuestions: 0 }), /每轮最多问题数.*1–12/);
  assert.throws(() => validateSettingsPatch({ clarifyMaxQuestions: 13 }), /每轮最多问题数.*1–12/);
  assert.throws(() => validateSettingsPatch({ existingPageSize: '10' }), /每页数量/);
  assert.throws(() => validateSettingsPatch({ pollIntervalMs: 999 }), /刷新间隔.*1000–60000/);
  assert.throws(() => validateSettingsPatch({ modelTimeoutMs: 300001 }), /模型调用超时.*5000–300000/);
  assert.throws(() => validateSettingsPatch({ attachmentMaxSingleChars: 5999 }), /附件单文件正文上限.*6000–100000/);
  assert.throws(() => validateSettingsPatch({ attachmentMaxSingleChars: 100001 }), /附件单文件正文上限.*6000–100000/);
  assert.throws(() => validateSettingsPatch({ clarifyEnabled: 'true' }), /自动澄清/);
  assert.throws(() => validateSettingsPatch({ clarifyMode: 'aggressive' }), /需求澄清方式必须是 light 或 thorough 之一/);
  assert.throws(() => validateSettingsPatch({ clarifyMode: 1 }), /需求澄清方式必须是 light 或 thorough 之一/);
  assert.throws(() => validateSettingsPatch({ dataFile: 'relative/cards.json' }), /绝对路径/);
  assert.throws(() => validateSettingsPatch({ dataFile: 123 }), /数据文件路径/);
});

test('validateSettingsPatch accepts a complete model pair, keeps it on partial patches, and rejects half pairs', () => {
  const selected = validateSettingsPatch({ modelProvider: ' deepseek ', modelName: ' deepseek-chat ' });
  assert.equal(selected.modelProvider, 'deepseek');
  assert.equal(selected.modelName, 'deepseek-chat');
  assert.equal(selected.clarifyMaxRounds, SETTING_DEFAULTS.clarifyMaxRounds);

  const kept = validateSettingsPatch({ pollIntervalMs: 5000 }, selected);
  assert.equal(kept.pollIntervalMs, 5000);
  assert.equal(kept.modelProvider, 'deepseek');
  assert.equal(kept.modelName, 'deepseek-chat');

  const cleared = validateSettingsPatch({ modelProvider: '', modelName: '' }, selected);
  assert.equal(cleared.modelProvider, '');
  assert.equal(cleared.modelName, '');

  assert.throws(() => validateSettingsPatch({ modelProvider: 'deepseek', modelName: '' }), /同时填写或同时留空/);
  assert.throws(() => validateSettingsPatch({ modelProvider: '', modelName: 'deepseek-chat' }), /同时填写或同时留空/);
  assert.throws(() => validateSettingsPatch({ modelProvider: 42, modelName: 'x' }), /模型提供方必须是字符串/);
  assert.throws(() => validateSettingsPatch({ modelProvider: 'p', modelName: 'x'.repeat(201) }), /模型 ID.*200/);

  const judgeSelected = validateSettingsPatch({ judgeModelProvider: ' deepseek ', judgeModelName: ' judge-chat ' });
  assert.equal(judgeSelected.judgeModelProvider, 'deepseek');
  assert.equal(judgeSelected.judgeModelName, 'judge-chat');
  assert.equal(judgeSelected.modelProvider, '');
  const judgeKept = validateSettingsPatch({ pollIntervalMs: 5000 }, judgeSelected);
  assert.equal(judgeKept.judgeModelProvider, 'deepseek');
  assert.equal(judgeKept.judgeModelName, 'judge-chat');
  assert.throws(() => validateSettingsPatch({ judgeModelProvider: 'deepseek', judgeModelName: '' }), /完成判定模型提供方与模型 ID 必须同时填写或同时留空/);
  assert.throws(() => validateSettingsPatch({ judgeModelProvider: '', judgeModelName: 'judge-chat' }), /同时填写或同时留空/);
  assert.throws(() => validateSettingsPatch({ judgeModelProvider: 42, judgeModelName: 'x' }), /完成判定模型提供方必须是字符串/);
});

test('validateSettingsPatch accepts empty dataFile and every documented bound', () => {
  const low = validateSettingsPatch({
    clarifyMaxRounds: 1,
    clarifyMaxQuestions: 1,
    existingPageSize: 1,
    pollIntervalMs: 1000,
    modelTimeoutMs: 5000,
    attachmentMaxSingleChars: 6000,
    dataFile: '',
  });
  assert.equal(low.clarifyMaxRounds, 1);
  assert.equal(low.pollIntervalMs, 1000);
  assert.equal(low.attachmentMaxSingleChars, 6000);

  const high = validateSettingsPatch({
    clarifyMaxRounds: 15,
    clarifyMaxQuestions: 12,
    existingPageSize: 50,
    pollIntervalMs: 60000,
    modelTimeoutMs: 300000,
    attachmentMaxSingleChars: 100000,
  });
  assert.equal(high.clarifyMaxRounds, 15);
  assert.equal(high.existingPageSize, 50);
  assert.equal(high.pollIntervalMs, 60000);
  assert.equal(high.modelTimeoutMs, 300000);
  assert.equal(high.attachmentMaxSingleChars, 100000);
  assert.equal(SETTING_DEFAULTS.attachmentMaxSingleChars, 20000);

  for (const [key, rule] of Object.entries(SETTING_RULES)) {
    assert.ok(rule.min <= rule.max, `${key} bounds`);
    assert.ok(rule.label.length > 0);
  }
});

test('validateSettingsPatch accepts the three entry locations and rejects anything else', () => {
  for (const location of ['both', 'sidebar', 'settings']) {
    const next = validateSettingsPatch({ entryLocation: ` ${location} ` });
    assert.equal(next.entryLocation, location);
  }
  const kept = validateSettingsPatch({ clarifyMaxRounds: 4 }, { entryLocation: 'settings' });
  assert.equal(kept.entryLocation, 'settings');
  assert.throws(() => validateSettingsPatch({ entryLocation: 'topbar' }), /both、sidebar 或 settings/);
  assert.throws(() => validateSettingsPatch({ entryLocation: true }), /入口显示位置必须是字符串/);
});

test('validateSettingsPatch accepts light and thorough clarification modes and keeps them on partial patches', () => {
  assert.equal(validateSettingsPatch({ clarifyMode: ' light ' }).clarifyMode, 'light');
  const thorough = validateSettingsPatch({ clarifyMode: ' thorough ' });
  assert.equal(thorough.clarifyMode, 'thorough');
  assert.equal(thorough.clarifyAutoRounds, SETTING_DEFAULTS.clarifyAutoRounds);
  const kept = validateSettingsPatch({ clarifyMaxRounds: 4 }, thorough);
  assert.equal(kept.clarifyMode, 'thorough');
  assert.equal(kept.clarifyMaxRounds, 4);
  assert.equal(readSettings({ clarifyMode: ' thorough ' }).clarifyMode, 'thorough');
  assert.equal(readSettings({ clarifyMode: 'bogus' }).clarifyMode, 'thorough');
});

test('resolveDataFilePath uses the default for empty values and resolves configured paths', () => {
  assert.equal(resolveDataFilePath(''), defaultDataFile());
  assert.equal(resolveDataFilePath('   '), defaultDataFile());
  const absolute = process.platform === 'win32' ? 'C:/makeit/custom.json' : '/tmp/makeit/custom.json';
  assert.equal(resolveDataFilePath(absolute), absolute);
  const relative = resolveDataFilePath('relative/cards.json');
  assert.equal(isAbsolute(relative), true);
  assert.match(relative, /relative[\\/]cards\.json$/);
});

test('launch defaults are configurable and validated', () => {
  assert.equal(SETTING_DEFAULTS.defaultWorkspaceId, 'auto');
  assert.equal(SETTING_DEFAULTS.defaultAgentPreset, '');
  assert.equal(SETTING_DEFAULTS.defaultPermissionPreset, '');
  assert.equal(SETTING_DEFAULTS.researchSearchProvider, '');
  assert.equal(validateSettingsPatch({ researchSearchProvider: ' ddg ' }, SETTING_DEFAULTS).researchSearchProvider, 'ddg');
  assert.throws(() => validateSettingsPatch({ researchSearchProvider: 1 }, SETTING_DEFAULTS), /联网搜索提供方必须是字符串/);
  assert.throws(() => validateSettingsPatch({ researchSearchProvider: 'x'.repeat(201) }, SETTING_DEFAULTS), /不能超过 200 个字符/);
  const next = validateSettingsPatch({
    defaultWorkspaceId: 'ws-1', defaultAgentPreset: 'standard', defaultPermissionPreset: 'read-only',
  }, SETTING_DEFAULTS);
  assert.equal(next.defaultWorkspaceId, 'ws-1');
  assert.equal(next.defaultAgentPreset, 'standard');
  assert.equal(next.defaultPermissionPreset, 'read-only');
  assert.equal(validateSettingsPatch({ defaultWorkspaceId: '' }, next).defaultWorkspaceId, 'auto');
  assert.throws(() => validateSettingsPatch({ defaultAgentPreset: 1 }, next), /默认会话模式必须是字符串/);
  assert.throws(() => validateSettingsPatch({ defaultPermissionPreset: {} }, next), /默认会话权限必须是字符串/);
  assert.throws(() => validateSettingsPatch({ defaultWorkspaceId: 3 }, next), /默认工作区必须是字符串/);
  const live = readSettings({ defaultAgentPreset: { get: () => ' chat ' }, defaultWorkspaceId: { get: () => 'none' } });
  assert.equal(live.defaultAgentPreset, 'chat');
  assert.equal(live.defaultWorkspaceId, 'none');
});

test('float card setting defaults to true and rejects non-boolean values', () => {
  assert.equal(SETTING_DEFAULTS.floatCardEnabled, true);
  assert.equal(readSettings(undefined).floatCardEnabled, true);
  // 缺省与非法类型都回落到 true
  assert.equal(readSettings({ floatCardEnabled: 'yes' }).floatCardEnabled, true);
  assert.equal(validateSettingsPatch({ floatCardEnabled: false }, SETTING_DEFAULTS).floatCardEnabled, false);
  assert.throws(() => validateSettingsPatch({ floatCardEnabled: 'yes' }, SETTING_DEFAULTS), /必须是布尔值|布尔/);
  // 补丁合并进完整设置：只有该项改变，其余保持默认
  const patched = validateSettingsPatch({ floatCardEnabled: false }, SETTING_DEFAULTS);
  assert.equal(patched.floatCardEnabled, false);
  assert.equal(patched.clarifyEnabled, SETTING_DEFAULTS.clarifyEnabled);
  assert.equal(patched.entryLocation, SETTING_DEFAULTS.entryLocation);
});

test('input prediction defaults off and respects explicit opt-in only', () => {
  assert.equal(SETTING_DEFAULTS.inputPredictionEnabled, false);
  assert.equal(readSettings(undefined).inputPredictionEnabled, false);
  assert.equal(readSettings({ inputPredictionEnabled: 'yes' }).inputPredictionEnabled, false);
  assert.equal(readSettings({ inputPredictionEnabled: true }).inputPredictionEnabled, true);
  assert.equal(validateSettingsPatch({ inputPredictionEnabled: true }, SETTING_DEFAULTS).inputPredictionEnabled, true);
  assert.throws(() => validateSettingsPatch({ inputPredictionEnabled: 'yes' }, SETTING_DEFAULTS), /输入框智能补全.*布尔/);
  const patched = validateSettingsPatch({ inputPredictionEnabled: false }, SETTING_DEFAULTS);
  assert.equal(patched.inputPredictionEnabled, false);
  assert.equal(patched.floatCardEnabled, SETTING_DEFAULTS.floatCardEnabled);
});
