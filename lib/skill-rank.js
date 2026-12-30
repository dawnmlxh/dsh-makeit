/**
 * 本机技能评分模块（dsh-makeit 最终提示词生成阶段）。
 *
 * 设计目标：
 * 1. 只读本机技能目录，读取 SKILL.md 正文而不是只看 240 字简介；
 * 2. 本地 BM25 检索给出可解释的初排与命中词，不把用户需求发到远端；
 * 3. 仅把本地初排靠前的候选交给当前对话模型生成理由并重排；模型失败时本地分仍可用；
 * 4. 全部本机技能都保留在结果里：已安装照常标记，不兼容与高风险只降权靠后并写明原因；
 * 5. 一次展示多少个候选由设置项决定，支持按窗口“换一批”。
 */
import { errorMessage, extractJsonFlexible } from './json-util.js';

export const SKILL_RECOMMENDATION_COUNT_DEFAULT = 8;
export const SKILL_RECOMMENDATION_COUNT_MIN = 1;
export const SKILL_RECOMMENDATION_COUNT_MAX = 50;
/** 模型一次最多重排多少个正常候选；其余候选保留本地分。 */
const MAX_RERANK_CANDIDATES = 48;
/** 每个候选送给模型的正文节选长度。 */
const RERANK_EXCERPT_CHARS = 700;

const EN_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'these', 'those', 'you', 'your', 'yours', 'are', 'was', 'were',
  'is', 'to', 'of', 'in', 'on', 'a', 'an', 'or', 'be', 'as', 'by', 'it', 'at', 'from', 'can', 'will', 'would',
  'could', 'should', 'may', 'might', 'must', 'have', 'has', 'had', 'do', 'does', 'did', 'not', 'no', 'if', 'then',
  'than', 'so', 'such', 'into', 'about', 'over', 'more', 'most', 'other', 'also', 'only', 'just', 'help', 'helps',
  'use', 'using', 'used', 'when', 'how', 'what', 'which', 'who', 'why', 'where', 'there', 'here', 'we', 'our', 'us',
  'they', 'them', 'their', 'its', 'my', 'me', 'i', 'am', 'but', 'any', 'all', 'some', 'one', 'two', 'via', 'per',
  'task', 'tasks', 'user', 'users', 'need', 'needs', 'want', 'wants', 'make', 'build', 'create', 'creating',
  // 英文普通词 "word"（in other words / word list）在技能正文里极常见，不能当作 Microsoft Word 命中；
  // 需求中的 Word 由 docx / docxtpl / python-docx 等实际能力词与中文「文档」同义词承接。
  'word',
]);

const ZH_STOP_GRAMS = new Set([
  '帮我', '帮忙', '我做', '做一', '做一', '一份', '一个', '这个', '那个', '这些', '那些', '我们', '你们', '他们',
  '需要', '可以', '如何', '怎么', '什么', '哪些', '请问', '一下', '进行', '以及', '或者', '还是', '然后', '如果',
  '因为', '所以', '但是', '不过', '已经', '现在', '应该', '能够', '通过', '使用', '利用', '基于', '根据', '对于',
  '关于', '其中', '包括', '例如', '比如', '等等', '这里', '那里', '时候', '方面', '问题', '情况', '内容', '东西',
  '事情', '部分', '方式', '方法', '过程', '结果', '效果', '功能', '实现', '完成', '做个', '来做', '给我', '想要',
  '希望', '我的', '你的', '他的', '它的', '来做', '来做', '做这', '这个', '做一', '一些', '有点', '有点', '让',
]);

/** 中文停用字：含这些字的二元组通常是“帮我 / 做一 / 这份 / 有没有 / 怎么样”等句子碎片。 */
const ZH_STOP_CHARS = /[这那我你他它们的地得了着过吗呢吧啊呀哦嗯么样没有是在和与及或为以于而但并就都也很不要会能可把被让给一个份些点请]/;

const PLATFORM_LABEL = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

/**
 * 轻量中英同义扩展：本机大量技能用英文描述，中文需求只靠中文二元组会漏掉
 * make-resume / docx / xlsx 这类名字与正文全英文的技能。扩展只发生在本地检索，
 * 不会改变用户原始需求，也不会额外调用远端。
 */
const QUERY_SYNONYMS = [
  ['简历', ['resume', 'cv']],
  ['文档', ['docx', 'word', 'document']],
  ['表格', ['xlsx', 'excel', 'spreadsheet']],
  ['演示', ['pptx', 'slides', 'presentation', 'deck']],
  ['幻灯片', ['pptx', 'slides', 'presentation', 'deck']],
  ['网页', ['web', 'frontend', 'html', 'css']],
  ['前端', ['frontend', 'web', 'ui']],
  ['设计', ['design']],
  ['审查', ['review', 'audit']],
  ['评审', ['review', 'audit']],
  ['测试', ['test', 'verify']],
  ['搜索', ['search', 'research']],
  ['检索', ['search', 'research']],
  ['视频', ['video']],
  ['图片', ['image', 'png']],
  ['图像', ['image', 'png']],
  ['记忆', ['memory', 'recall']],
  ['插件', ['plugin']],
  ['技能', ['skill']],
  ['部署', ['deploy', 'release', 'publish']],
  ['性能', ['performance', 'benchmark']],
  ['调试', ['debug', 'diagnose']],
  ['排查', ['debug', 'troubleshoot', 'diagnose']],
  ['重构', ['refactor']],
  ['图表', ['chart', 'diagram']],
  ['架构', ['architecture']],
  ['调研', ['research']],
  ['安全', ['security']],
  ['数据', ['data']],
  ['截图', ['screenshot']],
  ['翻译', ['translate', 'translation']],
  ['总结', ['summarize', 'summary']],
  ['可视化', ['visualization', 'chart']],
  ['报告', ['report']],
  ['日志', ['log']],
  ['分析', ['analyze', 'analysis']],
  ['推荐', ['recommend']],
  ['版本', ['version', 'release']],
  ['安装', ['install']],
  ['发布', ['publish', 'release']],
  ['自动化', ['automation']],
  ['机器人', ['bot']],
  ['语音', ['speech', 'audio', 'stt']],
  ['字幕', ['caption', 'subtitle']],
  ['动画', ['animation', 'motion']],
];

/** 把设置里的候选数量夹到合法范围；非法值回落默认值。 */
export function normalizeSkillRecommendationCount(value, fallback = SKILL_RECOMMENDATION_COUNT_DEFAULT) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(SKILL_RECOMMENDATION_COUNT_MIN, Math.min(SKILL_RECOMMENDATION_COUNT_MAX, Math.round(n)));
}

/** 需求与技能文本共用的分词：英文词 + 中文二元/三元组 + 完整短中文短语。 */
export function tokenizeSkillText(text) {
  const tokens = new Map();
  const add = (token, weight = 1) => {
    if (!token) return;
    tokens.set(token, (tokens.get(token) || 0) + weight);
  };
  const raw = String(text ?? '').toLowerCase();
  for (const match of raw.matchAll(/[a-z0-9][a-z0-9+#._-]{1,}/g)) {
    const word = match[0].replace(/[._-]+$/g, '');
    if (word.length < 2 || EN_STOP_WORDS.has(word)) continue;
    add(word);
  }
  for (const match of raw.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0];
    if (run.length === 1) {
      add(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (ZH_STOP_GRAMS.has(bigram) || ZH_STOP_CHARS.test(bigram)) continue;
      add(bigram);
    }
    if (run.length <= 8 && !ZH_STOP_GRAMS.has(run) && !ZH_STOP_CHARS.test(run)) add(run);
  }
  return tokens;
}

/** 从 SKILL.md 正文里提取 1-3 个适用场景（whenToUse 优先，其次正文小标题）。 */
export function extractSkillScenarios(skill) {
  const out = [];
  const push = value => {
    const text = String(value ?? '').replace(/^[-*•\d.、\s]+/, '').replace(/\s+/g, ' ').trim();
    if (text && text.length >= 2 && !out.includes(text) && out.length < 3) out.push(text.slice(0, 90));
  };
  for (const part of String(skill?.whenToUse ?? '').split(/[;；。\n]+/)) push(part);
  if (out.length === 0) {
    // 只取明确表示“何时用/适用场景”的章节标题，不把“Workflow / Resource map”这类泛标题当场景。
    for (const match of String(skill?.body ?? '').matchAll(/^#{2,3}\s+(.+)$/gm)) {
      const title = match[1].trim();
      if (/适用|场景|何时|触发|use when|when to use|scenario/i.test(title)) push(title);
      if (out.length >= 3) break;
    }
  }
  if (out.length === 0) {
    const description = String(skill?.description ?? '').trim();
    for (const part of description.split(/[。；;]+/)) {
      if (part.trim()) push(part);
      if (out.length >= 2) break;
    }
  }
  return out;
}

/** 生成卡片摘要：description 优先，缺失时取正文首段。 */
export function summarizeSkill(skill) {
  const description = String(skill?.description ?? '').replace(/\s+/g, ' ').trim();
  if (description) return description.slice(0, 200);
  const paragraph = String(skill?.body ?? '').split(/\n\s*\n/).map(line => line.replace(/^#+\s*/, '').trim()).find(line => line.length > 0);
  return paragraph ? paragraph.replace(/\s+/g, ' ').slice(0, 200) : '';
}

/**
 * 静态兼容性判断：只看技能自己声明的平台（frontmatter 的 os/platform/platforms/requires/compatibility）
 * 或正文开头的明确平台限制，不猜测未声明的依赖。当前平台不匹配时标记不兼容，但仍保留在结果里。
 */
export function detectSkillCompatibility(skill, platform = process.platform) {
  const meta = skill?.meta && typeof skill.meta === 'object' ? skill.meta : {};
  const declared = [meta.os, meta.platform, meta.platforms, meta.requires, meta.compatibility]
    .filter(value => typeof value === 'string' && value.trim())
    .join(' ')
    .toLowerCase();
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const isLinux = platform === 'linux';
  const hasWin = /win(?:dows|32)?/.test(declared);
  const hasMac = /macos|darwin|osx/.test(declared);
  const hasLinux = /linux/.test(declared);
  const universal = /\b(?:all|any|universal|cross-platform|\*)\b/.test(declared);
  if (declared && !universal) {
    const targetLabel = PLATFORM_LABEL[platform] || platform;
    const supported = [hasWin ? 'Windows' : '', hasMac ? 'macOS' : '', hasLinux ? 'Linux' : ''].filter(Boolean);
    const currentSupported = isWin ? hasWin : (isMac ? hasMac : (isLinux ? hasLinux : false));
    // 三个平台用同一判据：声明了平台集合、当前平台不在集合内即不兼容。
    // 例如 macOS-only 技能在 Windows 与 Linux 上都必须标不兼容。
    if (supported.length > 0 && !currentSupported) {
      return { compatible: false, compatibilityReason: `技能声明仅支持 ${supported.join(' / ')}，当前为 ${targetLabel}` };
    }
  }
  // 正文开头的明确限制（只在没有 frontmatter 平台声明时检查，避免把引用段落里的示例误判）。
  if (!declared) {
    const head = String(skill?.body ?? '').slice(0, 1500);
    const macOnly = /仅支持\s*(?:macos|mac\b|darwin)|only\s+(?:supports|runs on)\s+(?:macos|mac\b|darwin)/i.test(head);
    const noWindows = /windows\s+(?:is\s+)?not\s+supported|不支持\s*windows/i.test(head);
    if ((macOnly && !isMac) || (noWindows && isWin)) {
      return { compatible: false, compatibilityReason: `技能正文声明不支持当前平台 ${PLATFORM_LABEL[platform] || platform}` };
    }
  }
  return { compatible: true, compatibilityReason: '' };
}

/** 高风险静态提示：只在正文出现明确的危险命令形态时标记，跳过含否定词的行，避免把安全说明误报。 */
export function detectSkillRisk(skill) {
  const patterns = [
    { re: /(?:curl|wget)\b[^\n|]{0,240}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i, reason: '包含把远程脚本直接交给 shell 执行的命令' },
    { re: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+){1,2}(?:\/(?!\w)|\/\*|~(?:\/|\s|$)|\$HOME|\$\{HOME\}|\/etc(?:\/|\s|$)|\/usr(?:\/|\s|$)|\/var(?:\/|\s|$)|[A-Za-z]:\\(?:$|\s))/i, reason: '包含递归删除系统目录或主目录的命令' },
    { re: /(?:~\/\.ssh\/id_[\w.-]+|\bid_rsa\b|~\/\.aws\/credentials|\/etc\/shadow)/i, reason: '涉及读取 SSH/云凭据或系统密码文件' },
    { re: /\bchmod\s+(?:-R\s+)?(?:777|a\+rwx)\s+(?:\/(?!\w)|\/etc|\/usr|\/var|[A-Za-z]:\\)/i, reason: '对系统路径放宽权限到所有人可写' },
    { re: /(?:Invoke-Expression|\biex\b)[^\n]{0,160}(?:https?:|DownloadString|iwr\b|Invoke-WebRequest)|powershell(?:\.exe)?\s+-(?:enc|encodedcommand)\b/i, reason: '包含 PowerShell 下载执行或编码命令' },
    { re: /\b(?:base64\s+(?:-d|--decode)|openssl\s+enc\s+-d)\b[^\n|]{0,160}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i, reason: '包含解码后直接执行隐藏脚本' },
    { re: /bash\s+-i\s+>&\s*\/dev\/tcp\//i, reason: '包含反弹 shell' },
  ];
  const negative = /(不要|禁止|切勿|避免|不得|never|do not|don't|avoid|not run|不要执行)/i;
  const text = [skill?.body, skill?.description, skill?.whenToUse].filter(Boolean).join('\n');
  const reasons = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || negative.test(line)) continue;
    for (const pattern of patterns) {
      if (pattern.re.test(line) && !reasons.includes(pattern.reason)) reasons.push(pattern.reason);
    }
  }
  return { risk: reasons.length > 0 ? 'high' : 'low', riskReasons: reasons };
}

/**
 * 把命中的中文二元组还原成需求原文里的连续短语（如「数据 / 据透 / 透视 / 视表」→「数据透视表」），
 * 英文命中词保持原样。这样推荐理由里展示的是人读得懂的命中词，而不是分词碎片。
 */
function mergeMatchedTerms(tokens, source) {
  const text = String(source ?? '');
  const lower = text.toLowerCase();
  const english = [];
  const spans = [];
  for (const token of tokens) {
    if (/^[a-z0-9]/.test(token)) {
      english.push(token);
      continue;
    }
    if (!/[\u4e00-\u9fff]/.test(token)) continue;
    let from = 0;
    while (from <= lower.length) {
      const index = lower.indexOf(token, from);
      if (index < 0) break;
      spans.push({ start: index, end: index + token.length });
      from = index + 1;
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  const phrases = merged.map(span => text.slice(span.start, span.end)).filter(Boolean);
  return [...new Set([...english, ...phrases])].slice(0, 8);
}

function labelForScore(score, lang) {
  if (lang === 'en') {
    if (score >= 70) return 'Core match';
    if (score >= 50) return 'Supporting';
    if (score >= 30) return 'Related';
    return 'Low match';
  }
  if (score >= 70) return '核心相关';
  if (score >= 50) return '辅助参考';
  if (score >= 30) return '相关';
  return '低相关';
}

function tierOf(item) {
  if (!item.compatible) return 1;
  if (item.risk === 'high') return 2;
  if (item.installed === false) return 3;
  return 0;
}

function compareRanked(left, right) {
  // 本地分每 5 分一档：本地检索决定大档位，模型重排只在同档候选之间生效，
  // 避免模型一次不稳定输出把本地明显更相关的技能挤到后面。
  const bucketOf = item => Math.floor((Number(item.matchScore) || 0) / 5);
  return (tierOf(left) - tierOf(right))
    || (bucketOf(right) - bucketOf(left))
    || (right.score - left.score)
    || (right.matchScore - left.matchScore)
    || left.name.localeCompare(right.name);
}

function buildDocTokens(skill) {
  const combined = new Map();
  const merge = (text, weight) => {
    for (const [token, count] of tokenizeSkillText(text)) {
      combined.set(token, (combined.get(token) || 0) + count * weight);
    }
  };
  merge(skill.name, 4);
  merge(skill.description, 2);
  merge(skill.whenToUse, 2);
  merge(String(skill.body ?? skill.content ?? '').slice(0, 12000), 1);
  return combined;
}

/**
 * 本地全文检索与打分：BM25 风格，加上名称/说明命中加成。
 * 返回全部技能（未过滤），带 matchScore、matchedTerms、本地理由与状态标记；不调用模型。
 */
export function scoreLocalSkills({ requirement = '', skills = [], language = 'zh' } = {}) {
  const lang = String(language).toLowerCase().startsWith('en') ? 'en' : 'zh';
  const list = Array.isArray(skills) ? skills.filter(skill => skill && typeof skill.name === 'string' && skill.name.trim()) : [];
  if (list.length === 0) return [];
  const query = tokenizeSkillText(requirement);
  const requirementText = String(requirement ?? '');
  if (/\bword\b/i.test(requirementText)) query.set('word', 1);
  for (const [chinese, english] of QUERY_SYNONYMS) {
    if (!requirementText.includes(chinese)) continue;
    // 同义扩展词权重高于原始词，让 docx / resume 这类实际能力词主导，而不是泛词命中。
    for (const word of english) query.set(word, (query.get(word) || 0) + 2);
  }
  for (const generic of ['模板', '导出', '填充', '内容', '文件', '任务', '用户', '生成', '处理', '支持']) {
    if (query.has(generic)) query.set(generic, query.get(generic) * 0.5);
  }
  const docs = list.map(skill => {
    const tokens = buildDocTokens(skill);
    let length = 0;
    for (const count of tokens.values()) length += count;
    return { skill, tokens, length };
  });
  const total = docs.length;
  const df = new Map();
  let totalLength = 0;
  for (const doc of docs) {
    totalLength += doc.length;
    for (const token of doc.tokens.keys()) df.set(token, (df.get(token) || 0) + 1);
  }
  const avgLength = total > 0 ? totalLength / total : 1;
  const reqLower = String(requirement ?? '').toLowerCase();
  return docs.map(doc => {
    const { skill } = doc;
    let raw = 0;
    const matched = [];
    for (const [token, queryWeight] of query) {
      const tf = doc.tokens.get(token) || 0;
      if (tf <= 0) continue;
      const frequency = df.get(token) || 1;
      const idf = Math.log(1 + (total - frequency + 0.5) / (frequency + 0.5));
      const gain = queryWeight * idf * (tf * 2.2) / (tf + 1.2 * (1 - 0.75 + 0.75 * doc.length / avgLength));
      raw += gain;
      matched.push({ token, gain });
    }
    const nameLower = skill.name.toLowerCase();
    const nameHit = query.size > 0 && (nameLower.length >= 2 && reqLower.includes(nameLower));
    if (nameHit) raw += 6;
    const descLower = `${skill.description || ''} ${skill.whenToUse || ''}`.toLowerCase();
    let descHits = 0;
    for (const token of query.keys()) {
      if (token.length >= 2 && descLower.includes(token)) descHits += 1;
    }
    raw += Math.min(4, descHits * 0.8);
    const coverage = query.size > 0 ? new Set(matched.map(entry => entry.token)).size / query.size : 0;
    const matchScore = Math.max(0, Math.min(100, Math.round(100 * raw / (raw + 12) * (0.5 + 0.5 * coverage))));
    const compatibility = detectSkillCompatibility(skill);
    const risk = detectSkillRisk(skill);
    const topTerms = mergeMatchedTerms(
      [...new Set(matched.sort((a, b) => b.gain - a.gain).map(entry => entry.token))]
        .filter(token => !(token.length === 1 && /[\u4e00-\u9fff]/.test(token))),
      requirementText,
    );
    const localReason = topTerms.length > 0
      ? (lang === 'en'
        ? `Matched this skill's content on: ${topTerms.join(', ')}.`
        : `技能内容命中「${topTerms.join('、')}」，与当前需求相关。`)
      : (lang === 'en'
        ? 'No direct keyword match in this skill\'s content; kept for completeness.'
        : '技能内容未检索到与当前需求直接相关的词，保留展示。');
    return {
      name: skill.name,
      description: String(skill.description ?? ''),
      summary: summarizeSkill(skill),
      whenToUse: String(skill.whenToUse ?? ''),
      source: String(skill.source ?? 'user'),
      path: String(skill.path ?? ''),
      installed: skill.installed !== false,
      compatible: compatibility.compatible,
      compatibilityReason: compatibility.compatibilityReason,
      risk: risk.risk,
      riskReasons: risk.riskReasons,
      matchScore,
      score: matchScore,
      matchedTerms: topTerms,
      tag: labelForScore(matchScore, lang),
      reason: localReason,
      scenarios: extractSkillScenarios(skill),
      reasonSource: 'local',
    };
  });
}

/** 把本地候选压缩成模型可读的一行摘要，保留正文节选与状态，避免把整份技能全文发给远端。 */
function buildRerankCandidateLines(items, lang) {
  return items.map((item, index) => {
    const flags = [item.installed ? (lang === 'en' ? 'installed' : '已安装') : (lang === 'en' ? 'not installed' : '未安装')];
    if (!item.compatible) flags.push(lang === 'en' ? 'incompatible' : '不兼容');
    if (item.risk === 'high') flags.push(lang === 'en' ? 'high-risk' : '高风险');
    const excerpt = String(item.bodyExcerpt ?? '').replace(/\s+/g, ' ').trim().slice(0, RERANK_EXCERPT_CHARS);
    const lines = [
      `${index + 1}. ${item.name} | ${lang === 'en' ? 'local score' : '本地分'}: ${item.matchScore} | ${flags.join(', ')}`,
      `   ${lang === 'en' ? 'summary' : '摘要'}: ${item.summary || '—'}`,
    ];
    if (item.scenarios.length > 0) lines.push(`   ${lang === 'en' ? 'scenarios' : '适用场景'}: ${item.scenarios.join(' / ')}`);
    if (excerpt) lines.push(`   ${lang === 'en' ? 'SKILL.md excerpt' : 'SKILL.md 正文节选'}: ${excerpt}`);
    return lines.join('\n');
  });
}

/** 构造模型重排提示词：要求基于正文实际内容给出分数、理由与适用场景，禁止只看名字。 */
export function buildSkillRerankPrompt({ requirement = '', items = [], language = 'zh' } = {}) {
  const lang = String(language).toLowerCase().startsWith('en') ? 'en' : 'zh';
  const system = lang === 'en'
    ? [
        'You are a skill-matching evaluator for a local skill library. For each candidate below, read its SKILL.md excerpt and score how well it helps THIS task (0-100 integer).',
        'Rules: use the actual capabilities described in the skill content, not name similarity or a polished description; explain concretely what the skill would do for this task; do not invent names outside the candidate list; installed/incompatible/high-risk flags are facts, never rewrite them; low-risk relevance only gets a low score.',
        'Output ONLY one JSON object: {"items":[{"name":"exact candidate name","score":0,"tag":"Core match|Supporting|Related|Low match","reason":"one concrete sentence tied to this task","scenarios":["1-3 short scenarios"]}]}',
        'Evaluate every candidate exactly once.',
      ].join('\n')
    : [
        '你是本机技能库的匹配评估师。下面每条候选都来自本机 SKILL.md 的本地检索结果；请阅读其正文节选，为本任务给出 0–100 的匹配分、一句具体理由和 1–3 个适用场景。',
        '规则：必须依据技能正文实际写了什么能力来打分，不能因为名字相似或简介漂亮就给高分；理由要具体说明它对本任务能做什么；禁止编造候选以外的名字；已安装/不兼容/高风险是事实标记，不要改写；无关的给低分。',
        '只输出一个 JSON 对象：{"items":[{"name":"逐字来自候选的技能名","score":0,"tag":"核心相关|辅助参考|相关|低相关","reason":"一句具体理由","scenarios":["1-3 个适用场景"]}]}',
        '每个候选恰好评估一次。',
      ].join('\n');
  const user = [
    lang === 'en' ? '【Task requirement】' : '【当前任务需求】',
    String(requirement ?? ''),
    '',
    lang === 'en' ? '【Candidates from local full-text retrieval (evaluate all)】' : '【本地全文检索候选（请全部评估）】',
    ...buildRerankCandidateLines(items, lang),
  ].join('\n');
  return { system, user };
}

/** 解析模型重排输出：容忍 items/recommendations/skillRecommendations 包装，只接受候选内名字。 */
export function parseSkillRerankOutput(text, allowedNames = []) {
  const allowed = new Set(Array.isArray(allowedNames) ? allowedNames : []);
  let value;
  try {
    value = extractJsonFlexible(String(text ?? ''), 'items');
  } catch {
    return [];
  }
  const rawList = Array.isArray(value) ? value
    : (Array.isArray(value.items) ? value.items
      : (Array.isArray(value.recommendations) ? value.recommendations
        : (Array.isArray(value.skillRecommendations) ? value.skillRecommendations : [])));
  const out = [];
  const seen = new Set();
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name || (allowed.size > 0 && !allowed.has(name)) || seen.has(name)) continue;
    const rawScore = Number(entry.score);
    if (!Number.isFinite(rawScore)) continue;
    seen.add(name);
    const scenarios = (Array.isArray(entry.scenarios) ? entry.scenarios : [])
      .filter(item => typeof item === 'string' && item.trim())
      .map(item => item.trim().slice(0, 90))
      .slice(0, 3);
    out.push({
      name,
      score: Math.max(0, Math.min(100, Math.round(rawScore))),
      tag: typeof entry.tag === 'string' ? entry.tag.trim().slice(0, 24) : '',
      reason: typeof entry.reason === 'string' ? entry.reason.trim().slice(0, 320) : '',
      scenarios,
    });
  }
  return out;
}

/** 取一段可用于模型阅读的正文节选（去掉 frontmatter 与多余空行）。 */
function excerptForModel(skill) {
  const body = String(skill.body ?? skill.content ?? '').replace(/\r\n/g, '\n');
  const withoutFrontmatter = body.replace(/^---\n[\s\S]*?\n---\n?/, '');
  return withoutFrontmatter.replace(/\n{3,}/g, '\n\n').trim();
}

function windowOf(items, count, offset) {
  if (items.length === 0) return [];
  const start = ((Math.trunc(Number(offset) || 0) % items.length) + items.length) % items.length;
  const out = [];
  for (let i = 0; i < Math.min(count, items.length); i += 1) out.push(items[(start + i) % items.length]);
  return out;
}

/**
 * 最终提示词生成阶段的技能推荐：本地全文检索 -> 当前对话模型重排（失败降级）-> 全部保留、分层排序。
 * 返回全量 items、当前窗口 window，以及兼容旧前端的 skillRecommendations/recommendedSkills。
 */
export async function rankSkillsForPrompt({
  requirement = '',
  skills = [],
  language = 'zh',
  generate = null,
  count = SKILL_RECOMMENDATION_COUNT_DEFAULT,
  offset = 0,
  timeoutMs = 30000,
  sessionId,
} = {}) {
  const lang = String(language).toLowerCase().startsWith('en') ? 'en' : 'zh';
  const visibleCount = normalizeSkillRecommendationCount(count);
  const localItems = scoreLocalSkills({ requirement, skills, language: lang });
  if (localItems.length === 0) {
    return { items: [], window: [], total: 0, count: visibleCount, offset: 0, reranked: false, rerankError: '', language: lang };
  }
  const byName = new Map(skills.map(skill => [skill.name, skill]));
  for (const item of localItems) item.bodyExcerpt = excerptForModel(byName.get(item.name) || {});
  const maxLocal = Math.max(...localItems.map(item => item.matchScore));
  // 只把本地检索真正有内容命中的候选送模型，避免 24 条低分噪音被模型误抬成推荐。
  const localFloor = Math.max(12, maxLocal * 0.35);
  const candidates = localItems
    .filter(item => item.compatible && item.risk !== 'high' && item.installed !== false && item.matchScore >= localFloor)
    .sort((a, b) => b.matchScore - a.matchScore || a.name.localeCompare(b.name))
    .slice(0, Math.min(24, Math.max(12, visibleCount * 2)));
  let reranked = false;
  let rerankError = '';
  if (maxLocal < 20) {
    rerankError = lang === 'en'
      ? 'No sufficiently relevant local match; showing low-relevance candidates without model re-ranking.'
      : '本地检索未发现足够相关的技能，以下为低相关候选（未调用模型重排）。';
  } else if (candidates.length > 0 && typeof generate === 'function') {
    try {
      const prompt = buildSkillRerankPrompt({ requirement, items: candidates, language: lang });
      const generated = await generate({
        ...prompt,
        purpose: 'skill_rank',
        maxTokens: Math.min(6000, 800 + candidates.length * 100),
        timeoutMs,
        ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      });
      const rawText = typeof generated === 'string' ? generated : generated?.text;
      const parsed = parseSkillRerankOutput(rawText || '', candidates.map(item => item.name));
      const byModel = new Map(parsed.map(item => [item.name, item]));
      for (const candidate of candidates) {
        const model = byModel.get(candidate.name);
        if (!model) continue;
        candidate.modelScore = model.score;
        // 模型重排不能脱离本地内容证据单独抬分：模型分最多比本地分高 15（下限 30），
        // 最终分按本地 75% + 模型 25% 融合；本地全文检索主导排序，模型在相近候选间重排并补理由。
        // 否则一次不稳定的重排会把正文几乎没有命中的技能抬进前几名。
        const modelCeiling = Math.max(30, candidate.matchScore + 15);
        let effectiveModelScore = Math.min(model.score, modelCeiling);
        let mismatch = false;
        // 模型自己写出的理由若明确说「不负责 / 不产出 / 不支持 / 只做…」，说明它并不满足本任务，
        // 不允许这种自相矛盾的高分把候选排到真正对口的技能前面。
        if (/不负责|不直接|不产出|不处理|不涉及|不包含|不支持|不生成|不提供|只能作为|但默认|仅支持|而非|不一致|不匹配|不适合|无法|不能|不保留|不满足/.test(model.reason)) {
          mismatch = true;
          effectiveModelScore = Math.min(effectiveModelScore, Math.min(40, candidate.matchScore));
        }
        candidate.score = Math.max(0, Math.min(100, Math.round(candidate.matchScore * 0.75 + effectiveModelScore * 0.25)));
        // 模型自己判定「不能直接满足」的候选，即使本地关键词命中很高，也封顶 45 分排在真正对口的技能之后。
        if (mismatch) candidate.score = Math.min(candidate.score, 45);
        if (model.reason) candidate.reason = model.reason;
        if (model.scenarios.length > 0) candidate.scenarios = model.scenarios;
        if (model.tag) candidate.tag = model.tag;
        else candidate.tag = labelForScore(candidate.score, lang);
        candidate.reasonSource = 'model';
      }
      reranked = parsed.length > 0;
      if (!reranked) rerankError = lang === 'en' ? 'The model returned no usable skill scores; local scores kept.' : '模型未返回可用的技能评分，已保留本地评分。';
    } catch (error) {
      rerankError = lang === 'en'
        ? `Model re-ranking failed; local scores kept: ${errorMessage(error)}`
        : `模型重排失败，已保留本地评分：${errorMessage(error)}`;
    }
  } else if (candidates.length > 0 && typeof generate !== 'function') {
    rerankError = lang === 'en' ? 'No model channel available; local scores kept.' : '当前没有可用的模型通道，已保留本地评分。';
  }
  // 模型只重排正常候选；不兼容/高风险候选保持本地分与本地理由，并靠后。
  for (const item of localItems) delete item.bodyExcerpt;
  localItems.sort(compareRanked);
  const window = windowOf(localItems, visibleCount, offset);
  return {
    items: localItems,
    window,
    total: localItems.length,
    count: visibleCount,
    offset: ((Math.trunc(Number(offset) || 0) % localItems.length) + localItems.length) % localItems.length,
    reranked,
    rerankError,
    language: lang,
    generatedAt: Date.now(),
  };
}
