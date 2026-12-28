/**
 * 输入框智能补全（ghost text）纯 Node 模块：
 * 为原始需求续写与返工反馈下一句预测构造提示词、清洗模型输出。
 * 任何异常/超时都降级为空字符串，不影响建卡与返工流程。
 */
function clipText(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  return text.length > max ? text.slice(0, max) : text;
}

function isEnglish(language) {
  return String(language || '').toLowerCase().startsWith('en');
}

/** 构造原始需求输入框续写提示词。 */
export function buildRequirementContinuationPrompt({ text = '', title = '', language = 'zh' } = {}) {
  const en = isEnglish(language);
  const system = en
    ? "You are helping the user complete an idea they are typing in the MakeIt panel's 'Original requirement' input. Output ONLY the continuation that should immediately follow the existing text (1–2 short clauses, ≤40 characters, directly appendable); do not repeat existing text; do not add quotes, explanations, or JSON; output an empty string if the existing text is complete or cannot be continued naturally."
    : '你在帮用户补全 MakeIt 面板『原始需求』输入框里正在写的想法。只输出要紧跟在现有文字后面的续写内容（1–2 小句、≤40 字、可直接拼接）；不要复述已有文字；不要加引号、不要解释、不要 JSON；如果现有文字已完整或无法自然续写，输出空字符串。';
  const raw = typeof text === 'string' ? text : String(text ?? '');
  const draft = raw.length > 2000 ? raw.slice(-2000) : raw;
  const heading = clipText(typeof title === 'string' ? title.trim() : '', 200);
  const lines = en
    ? ['【Original requirement draft】', draft]
    : ['【原始需求草稿】', draft];
  if (heading) lines.push('', en ? '【Title (reference)】' : '【标题（参考）】', heading);
  return { system, user: lines.join('\n') };
}

/** 构造返工反馈输入框下一句预测提示词。 */
export function buildFeedbackSuggestionPrompt({ card = {}, language = 'zh' } = {}) {
  const en = isEnglish(language);
  const system = en
    ? 'The user is writing rework feedback for this task card in the MakeIt panel. Based on the judge reason, unmet/unchecked acceptance points and completion summary, write the single most likely concrete feedback sentence the user would say next (≤60 characters, output just the sentence itself, no quotes/explanation; do not invent problems not present on the card; output an empty string if none fits).'
    : '用户在 MakeIt 面板要给这张任务卡写返工反馈。根据判定理由、未满足/未勾选的验收点和完成说明，写出用户接下来最可能说的一句具体反馈（≤60 字，直接输出这句话本身，不要引号/解释；不得编造卡片里没有的问题；无法给出就输出空字符串）。';
  const source = card && typeof card === 'object' ? card : {};
  const title = clipText(typeof source.title === 'string' ? source.title.trim() : '', 200);
  const requirement = clipText(typeof source.requirement === 'string' ? source.requirement.trim() : '', 800);
  const completionSummary = clipText(typeof source.completionSummary === 'string' ? source.completionSummary.trim() : '', 500);
  const reason = clipText(
    source.autoCheck && typeof source.autoCheck === 'object' && typeof source.autoCheck.reason === 'string'
      ? source.autoCheck.reason.trim()
      : '',
    500,
  );
  const lineText = item => clipText(
    item && typeof item === 'object' && typeof item.text === 'string' ? item.text.trim() : '',
    200,
  );
  const acceptance = Array.isArray(source.acceptanceItems) ? source.acceptanceItems : [];
  const unmet = acceptance
    .filter(item => item && item.machineVerdict === 'unmet')
    .map(lineText)
    .filter(Boolean)
    .slice(0, 8);
  const unchecked = acceptance
    .filter(item => item && item.humanChecked !== true)
    .map(lineText)
    .filter(Boolean)
    .slice(0, 8);
  const lastFeedback = clipText(typeof source.lastFeedback === 'string' ? source.lastFeedback.trim() : '', 500);

  const lines = en
    ? ['【Task card title】', title || 'Untitled task', '', '【Original requirement】', requirement]
    : ['【任务卡片标题】', title || '未命名任务', '', '【原始需求】', requirement];
  if (completionSummary) lines.push('', en ? '【Completion summary】' : '【完成说明】', completionSummary);
  if (reason) lines.push('', en ? '【Judge reason】' : '【判定理由】', reason);
  if (unmet.length > 0 || unchecked.length > 0) {
    lines.push('', en ? '【Acceptance points】' : '【验收点】');
    for (const item of unmet) lines.push(`- ${en ? '[Unmet]' : '[未满足]'} ${item}`);
    for (const item of unchecked) lines.push(`- ${en ? '[Unchecked]' : '[未勾选]'} ${item}`);
  }
  if (lastFeedback) lines.push('', en ? '【Previous rework feedback】' : '【上一次的返工反馈】', lastFeedback);
  return { system, user: lines.join('\n') };
}

/** 清洗补全输出：去代码块/首尾引号/取首行/压缩空白/去前缀/截断 120 字。 */
export function sanitizeSuggestion(text) {
  if (typeof text !== 'string') return '';
  let value = text.trim();
  if (!value) return '';
  value = value.replace(/^```[a-zA-Z0-9_-]*\s*\r?\n?/, '').replace(/\r?\n?```$/, '').trim();
  const quotePattern = /^["'“”‘’`「」『』]+|["'“”‘’`「」『』]+$/g;
  value = value.replace(quotePattern, '').trim();
  value = value.split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  value = value.replace(/\s+/g, ' ').trim();
  value = value.replace(/^(?:(?:用户|反馈|续写|建议|预测|User|Feedback|Suggestion|Prediction)\s*[:：]\s*)+/i, '').trim();
  value = value.replace(quotePattern, '').trim();
  return value.slice(0, 120).trim();
}

/** 按字段预测输入补全；任何异常/超时/空输入都返回空字符串。 */
export async function predictInput({
  field,
  text = '',
  title = '',
  card = null,
  language = 'zh',
  generate,
  timeoutMs,
  sessionId,
} = {}) {
  if (field !== 'requirement' && field !== 'feedback') return '';
  if (typeof generate !== 'function') return '';
  const rawText = typeof text === 'string' ? text : '';
  if (field === 'requirement' && rawText.trim().length < 4) return '';
  const prompt = field === 'requirement'
    ? buildRequirementContinuationPrompt({ text: rawText, title, language })
    : buildFeedbackSuggestionPrompt({ card: card || {}, language });
  const rawTimeout = Number(timeoutMs);
  const effectiveTimeout = Math.min(Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 6000, 8000);
  let timer;
  try {
    const generated = await Promise.race([
      Promise.resolve(generate({
        ...prompt,
        maxTokens: 64,
        timeoutMs: effectiveTimeout,
        purpose: 'predict',
        sessionId,
      })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('predict timeout')), effectiveTimeout);
      }),
    ]);
    const output = typeof generated === 'string' ? generated : generated?.text;
    return sanitizeSuggestion(output);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}
