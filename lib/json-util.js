/** 小工具：从模型输出中提取第一个完整 JSON 对象；以及统一错误文案。 */

/** 提取文本中第一个平衡的 JSON 对象（自动忽略 Markdown 代码围栏与前后说明）。 */
export function extractJsonObject(text) {
  if (typeof text !== 'string') throw new Error('模型输出为空');
  const start = text.indexOf('{');
  if (start < 0) throw new Error('模型输出中没有 JSON 对象');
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
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const value = JSON.parse(text.slice(start, index + 1));
          if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('不是 JSON 对象');
          return value;
        } catch (error) {
          throw new Error(`模型输出的 JSON 无法解析：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
  throw new Error('模型输出的 JSON 未闭合');
}

export function errorMessage(error) {
  return error instanceof Error && error.message ? error.message : String(error ?? '未知错误');
}
