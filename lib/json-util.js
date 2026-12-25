/** 小工具：从模型输出中提取第一个完整 JSON 对象（带容错修复）；以及统一错误文案。 */

/** 从首个开括号起扫描平衡块（忽略字符串内的括号），返回闭合后的子串或 null。 */
function scanBalanced(text, start, open, close) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

/**
 * 修复大模型常见 JSON 输出错误：
 * - 字符串内部未转义的真实换行 / 回车 / 制表符；
 * - 字符串内部夹带的未转义英文双引号（例如 {"label":"点击"确定"按钮"}）；
 * - 结尾多余尾逗号、末尾漏闭合的字符串引号与对象/数组括号。
 */
export function repairJsonText(raw) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') {
        const rest = raw.slice(i + 1).trimStart();
        const next = rest[0];
        if (next && !',}]:'.includes(next)) {
          out += '\\"';
          continue;
        }
        out += ch;
        inString = false;
        continue;
      }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
    } else {
      out += ch;
      if (ch === '"') inString = true;
    }
  }
  if (inString) out += '"';
  out = out.replace(/,\s*([}\]])/g, '$1');
  let depthObj = 0;
  let depthArr = 0;
  let inStr2 = false;
  let esc2 = false;
  for (const c of out) {
    if (inStr2) {
      if (esc2) esc2 = false;
      else if (c === '\\') esc2 = true;
      else if (c === '"') inStr2 = false;
      continue;
    }
    if (c === '"') inStr2 = true;
    else if (c === '{') depthObj += 1;
    else if (c === '}') depthObj = Math.max(0, depthObj - 1);
    else if (c === '[') depthArr += 1;
    else if (c === ']') depthArr = Math.max(0, depthArr - 1);
  }
  out += ']'.repeat(depthArr) + '}'.repeat(depthObj);
  return out;
}

function parseWithRepair(raw) {
  try {
    return JSON.parse(raw);
  } catch (firstError) {
    try {
      return JSON.parse(repairJsonText(raw));
    } catch {
      throw firstError;
    }
  }
}

/** 提取文本中第一个平衡的 JSON 对象（自动忽略 Markdown 代码围栏与前后说明，并做容错修复）。 */
export function extractJsonObject(text) {
  if (typeof text !== 'string') throw new Error('模型输出为空');
  let searchFrom = 0;
  let lastError = null;
  while (true) {
    const start = text.indexOf('{', searchFrom);
    if (start < 0) break;
    const block = scanBalanced(text, start, '{', '}');
    if (block) {
      try {
        const value = parseWithRepair(block);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      } catch (error) {
        lastError = error;
      }
    } else {
      // 末尾截断的不平衡块也尝试修复
      try {
        const value = JSON.parse(repairJsonText(text.slice(start)));
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      } catch (error) {
        lastError = error;
      }
    }
    searchFrom = start + 1;
  }
  if (lastError) {
    throw new Error(`模型输出的 JSON 无法解析：${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }
  throw new Error('模型输出中没有 JSON 对象');
}

/** 容错解析模型输出的 JSON 对象：支持裸字符串数组包装为 { [arrayKey]: [...] }。 */
export function extractJsonFlexible(text, arrayKey = '') {
  try {
    return extractJsonObject(text);
  } catch (objectError) {
    if (typeof text !== 'string') throw objectError;
    const start = text.indexOf('[');
    if (start < 0) throw objectError;
    const block = scanBalanced(text, start, '[', ']') || text.slice(start);
    try {
      const value = parseWithRepair(block);
      if (!Array.isArray(value) || value.length === 0) throw objectError;
      return arrayKey ? { [arrayKey]: value } : { value };
    } catch {
      throw objectError;
    }
  }
}

export function errorMessage(error) {
  return error instanceof Error && error.message ? error.message : String(error ?? '未知错误');
}
