/**
 * 技能目录只读扫描：把本机各技能根目录下的 SKILL.md 汇总成可勾选清单。
 *
 * 为什么自己读目录而不用宿主 skills 服务：`skills.list({ scope })` 的 scope 必须是
 * 一个已存在的 Agent，而新建表单的确认页发生在创建会话之前，那时拿不到 Agent。
 * 这里只做只读扫盘，不触碰宿主状态，因此不受该时序限制。
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** 单个技能条目最多带多少个字符的说明；描述可能很长，列表只用于选择。 */
const MAX_DESCRIPTION_CHARS = 240;
/** 一次扫描最多返回多少条技能，防止异常目录结构拖垮面板。 */
const MAX_SKILLS = 800;
/** 评分模块最多读取的技能正文字符数；保留正文主体，避免异常超大文件拖垮检索。 */
export const MAX_SKILL_CONTENT_CHARS = 12000;

/**
 * 技能根目录候选，按优先级排列；同名技能以先出现的为准。
 * `DSH_HOME` 优先于用户主目录，便于测试和自定义安装。
 */
export function skillRootCandidates(env = process.env, home = homedir(), cwd = '') {
  const dshHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : '';
  const roots = [];
  // 当前工作区的项目级技能目录优先（宿主同样会发现 <workspace>/.dsh/skills）。
  if (typeof cwd === 'string' && cwd.trim()) {
    roots.push({ path: join(cwd.trim(), '.dsh', 'skills'), source: 'project' });
  }
  if (dshHome) {
    // DSH_HOME 可能同时放着宿主内置技能；用目录名区分来源，避免把内置算成项目级。
    const source = /dsh-next-home$/i.test(dshHome) ? 'bundled' : 'project';
    roots.push({ path: join(dshHome, 'skills'), source });
  }
  roots.push({ path: join(home, '.dsh', 'skills'), source: 'project' });
  roots.push({ path: join(home, '.agents', 'skills'), source: 'user' });
  roots.push({ path: join(home, 'dsh-next-home', 'skills'), source: 'bundled' });
  return roots;
}

/** 去掉 YAML 里最常见的引号与块标量包装，取到可用于展示的一行文本。 */
function cleanScalar(value) {
  // 块标量标记（> | >- |- >+ |+）只是 YAML 语法提示，不属于正文。
  const text = String(value ?? '').trim().replace(/^[>|][-+]?\s*/, '');
  if (!text) return '';
  const quoted = /^"(.*)"$/s.exec(text) || /^'(.*)'$/s.exec(text);
  if (quoted) return quoted[1].replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim();
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 解析 SKILL.md 的 frontmatter。只取选择列表需要的最少字段，
 * 不尝试完整实现 YAML：技能文件的 frontmatter 是扁平的 key: value。
 */
export function parseSkillFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text ?? ''));
  if (!match) return null;
  const out = {};
  let currentKey = '';
  for (const rawLine of match[1].split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const pair = /^([a-zA-Z_][a-zA-Z0-9_]*):\s*(.*)$/.exec(rawLine);
    if (pair) {
      currentKey = pair[1];
      out[currentKey] = pair[2];
      continue;
    }
    // 多行块标量（description: |）或缩进续行：追加到当前键。
    if (currentKey && /^\s+/.test(rawLine)) {
      out[currentKey] = `${out[currentKey] ?? ''} ${rawLine.trim()}`.trim();
    }
  }
  const name = cleanScalar(out.name);
  if (!name) return null;
  return {
    name,
    description: cleanScalar(out.description).slice(0, MAX_DESCRIPTION_CHARS),
    whenToUse: cleanScalar(out.whenToUse).slice(0, MAX_DESCRIPTION_CHARS),
  };
}

/**
 * 读取 SKILL.md 的完整 frontmatter 字段与正文。
 * 评分模块需要 os/platform/requires 等字段判断兼容性，也需要正文做本地检索；
 * parseSkillFrontmatter 保持旧返回形状，供选择列表与旧调用方继续使用。
 */
export function parseSkillDocument(text) {
  const raw = String(text ?? '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  const fields = {};
  if (match) {
    let currentKey = '';
    for (const rawLine of match[1].split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      const pair = /^([a-zA-Z_][a-zA-Z0-9_-]*):\s*(.*)$/.exec(rawLine);
      if (pair) {
        currentKey = pair[1];
        fields[currentKey] = pair[2];
        continue;
      }
      if (currentKey && /^\s+/.test(rawLine)) {
        fields[currentKey] = `${fields[currentKey] ?? ''} ${rawLine.trim()}`.trim();
      }
    }
  }
  const meta = {};
  for (const [key, value] of Object.entries(fields)) meta[key] = cleanScalar(value);
  return { meta, body: match ? raw.slice(match[0].length) : raw };
}

/** 判断目录项是否可能是技能目录（有 SKILL.md 就够）。 */
async function readSkillAt(dir, { includeContent = false } = {}) {
  try {
    const file = join(dir, 'SKILL.md');
    const info = await stat(file);
    if (!info.isFile()) return null;
    const text = await readFile(file, 'utf8');
    const parsed = parseSkillFrontmatter(text);
    if (!parsed) return null;
    const base = { ...parsed, path: file, dir };
    if (!includeContent) return base;
    const document = parseSkillDocument(text);
    return {
      ...base,
      meta: document.meta,
      body: document.body.slice(0, MAX_SKILL_CONTENT_CHARS),
      content: text.slice(0, MAX_SKILL_CONTENT_CHARS),
    };
  } catch {
    return null;
  }
}

/**
 * 扫描全部技能根目录，返回去重后的技能清单。
 * 同名技能先出现者胜，与宿主「项目 > 用户 > 内置」的优先级一致。
 * @returns {Promise<Array<{name: string, description: string, whenToUse: string, source: string}>>}
 */
export async function scanSkills({ env = process.env, home = homedir(), cwd = process.cwd(), includeContent = false } = {}) {
  const seen = new Map();
  for (const root of skillRootCandidates(env, home, cwd || process.cwd())) {
    let entries;
    try {
      entries = await readdir(root.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen.size >= MAX_SKILLS) break;
      if (!entry.isDirectory()) continue;
      if (seen.has(entry.name)) continue;
      const skill = await readSkillAt(join(root.path, entry.name), { includeContent });
      if (!skill) continue;
      seen.set(skill.name, {
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        source: root.source,
        path: skill.path,
        dir: skill.dir,
        ...(includeContent ? { meta: skill.meta, body: skill.body, content: skill.content } : {}),
      });
    }
  }
  return [...seen.values()].sort((left, right) => left.name.localeCompare(right.name));
}
