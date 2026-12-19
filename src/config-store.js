// 配置存储：JSONC 解析、原子写入、保留注释的增量写回。
//
// 背景：config.json 模板带说明注释，但运行期（控制台/系统指令）会回写白名单、
// 管理员、模型参数等。旧实现直接 JSON.stringify 覆盖整个文件，注释全部丢失。
// 这里在写回时对比新旧对象，只替换真正变化的 JSON 值区间，
// 保留原文的注释、缩进与键顺序；遇到无法安全局部替换的情况自动退回整文件 JSON。
import fs from 'node:fs';

/** 去掉 JSONC 的 // 与 /* *\/ 注释以及尾随逗号（字符串内的内容不受影响）。 */
export function stripJsonComments(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < source.length) out += source[++i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      if (i < source.length) out += '\n';
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    out += ch;
  }
  // 尾随逗号：仅在字符串外移除
  let cleaned = '';
  inString = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (ch === '\\') {
        if (i + 1 < out.length) cleaned += out[++i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

/** 解析 JSONC 文本为对象。 */
export function parseJsonc(text) {
  const cleaned = stripJsonComments(text).trim();
  if (!cleaned) return {};
  return JSON.parse(cleaned);
}

/** 读取并解析配置文件。 */
export function readConfigFile(configPath) {
  return parseJsonc(fs.readFileSync(configPath, 'utf8'));
}

// ── JSONC AST（记录每个值在原文中的区间，用于局部替换）─────────────────────

function parseAst(text) {
  const source = String(text ?? '');
  let i = source.charCodeAt(0) === 0xFEFF ? 1 : 0;
  const len = source.length;

  const fail = (message) => {
    throw new SyntaxError(`JSONC 解析失败：${message}（位置 ${i}）`);
  };
  const skipTrivia = () => {
    for (;;) {
      while (i < len && /\s/.test(source[i])) i++;
      if (source[i] === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < len && source[i] !== '\n') i++;
        continue;
      }
      if (source[i] === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2);
        if (end === -1) fail('未闭合注释');
        i = end + 2;
        continue;
      }
      break;
    }
  };
  const parseString = () => {
    const start = i;
    if (source[i] !== '"') fail('期望字符串');
    i++;
    while (i < len) {
      const ch = source[i++];
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') {
        const raw = source.slice(start, i);
        return { type: 'string', start, end: i, value: JSON.parse(raw) };
      }
    }
    return fail('字符串未闭合');
  };
  const parseValue = () => {
    skipTrivia();
    const ch = source[i];
    if (ch === '{') {
      const start = i;
      i++;
      const props = [];
      const map = {};
      for (;;) {
        skipTrivia();
        if (source[i] === '}') {
          i++;
          break;
        }
        if (i >= len) fail('对象未闭合');
        const keyNode = parseString();
        skipTrivia();
        if (source[i] !== ':') fail('缺少冒号');
        i++;
        const valueNode = parseValue();
        const prop = { key: keyNode.value, keyStart: keyNode.start, valueNode, end: valueNode.end };
        props.push(prop);
        map[prop.key] = valueNode;
        skipTrivia();
        if (source[i] === ',') {
          i++;
          continue;
        }
        if (source[i] === '}') {
          i++;
          break;
        }
        fail('对象缺少逗号或右花括号');
      }
      return { type: 'object', start, end: i, props, map };
    }
    if (ch === '[') {
      const start = i;
      i++;
      const items = [];
      for (;;) {
        skipTrivia();
        if (source[i] === ']') {
          i++;
          break;
        }
        if (i >= len) fail('数组未闭合');
        items.push(parseValue());
        skipTrivia();
        if (source[i] === ',') {
          i++;
          continue;
        }
        if (source[i] === ']') {
          i++;
          break;
        }
        fail('数组缺少逗号或右方括号');
      }
      return { type: 'array', start, end: i, items };
    }
    if (ch === '"') return parseString();
    // number / true / false / null
    const start = i;
    while (i < len && !/[\s,\]}]/.test(source[i])) i++;
    if (i === start) fail('非法值');
    const raw = source.slice(start, i);
    return { type: 'literal', start, end: i, raw, value: JSON.parse(raw) };
  };

  skipTrivia();
  const root = parseValue();
  skipTrivia();
  if (i < len) fail('文件末尾有多余内容');
  return root;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function formatValue(value, indent) {
  const json = JSON.stringify(value, null, 2) ?? 'null';
  return json.split('\n').map((line, index) => (index === 0 ? line : `${indent}${line}`)).join('\n');
}

function lineIndentAt(text, offset) {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const prefix = text.slice(lineStart, offset);
  // 取所在行开头的缩进（而不是要求整段前缀都是空白）：
  // `"users": [` 这类值紧跟键名在行中时，前缀含键名，旧逻辑返回 '' 导致数组元素顶格。
  const match = /^[ \t]*/.exec(prefix);
  return match ? match[0] : '';
}

/**
 * 生成保留原文注释的新 JSONC 文本。
 * 只改动发生变化的值：基本类型/数组整体替换；对象递归到子属性；
 * 对象新增键插入到最后一个属性后；删除键/类型变化时退回整对象替换。
 * 返回 null 表示无法安全生成（调用方退回普通 JSON.stringify）。
 */
export function patchJsoncText(originalText, before, after) {
  if (typeof originalText !== 'string' || !originalText.trim()) return null;
  let ast;
  try {
    ast = parseAst(originalText);
  } catch {
    return null;
  }
  const edits = [];
  let failed = false;

  const replaceNode = (node, value, indent) => {
    edits.push({ start: node.start, end: node.end, text: formatValue(value, indent) });
  };

  const patch = (node, oldVal, newVal) => {
    if (failed || deepEqual(oldVal, newVal)) return;
    if (node.type === 'object' && isPlainObject(oldVal) && isPlainObject(newVal)) {
      const newKeys = Object.keys(newVal);
      const oldKeys = Object.keys(oldVal);
      // 删除键：退化为整体替换该对象值（保留对象外层的注释）
      if (oldKeys.some((key) => !Object.prototype.hasOwnProperty.call(newVal, key))) {
        replaceNode(node, newVal, lineIndentAt(originalText, node.start));
        return;
      }
      for (const prop of node.props) {
        patch(prop.valueNode, oldVal[prop.key], newVal[prop.key]);
      }
      const addedKeys = newKeys.filter((key) => !Object.prototype.hasOwnProperty.call(oldVal, key));
      if (addedKeys.length === 0) return;
      if (node.props.length > 0) {
        const last = node.props[node.props.length - 1];
        const propIndent = lineIndentAt(originalText, last.keyStart)
          || `${lineIndentAt(originalText, node.start)}  `;
        const entries = addedKeys
          .map((key) => `${JSON.stringify(key)}: ${formatValue(newVal[key], propIndent)}`)
          .join(',\n');
        edits.push({ start: last.end, end: last.end, text: `,\n${propIndent}${entries}` });
      } else {
        const objectIndent = lineIndentAt(originalText, node.start);
        const propIndent = `${objectIndent}  `;
        const entries = addedKeys
          .map((key) => `${JSON.stringify(key)}: ${formatValue(newVal[key], propIndent)}`)
          .join(',\n');
        edits.push({ start: node.start + 1, end: node.end - 1, text: `\n${propIndent}${entries}\n${objectIndent}` });
      }
      return;
    }
    replaceNode(node, newVal, lineIndentAt(originalText, node.start));
  };

  try {
    patch(ast, before, after);
  } catch {
    return null;
  }
  if (failed) return null;
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let text = originalText;
  for (const edit of edits) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  // 安全校验：结果必须能解析且与目标对象完全一致
  try {
    if (!deepEqual(parseJsonc(text), after)) return null;
  } catch {
    return null;
  }
  return text;
}

function atomicWrite(filePath, content) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * 原子写回 config.json：优先保留原文件注释，失败则退回标准 JSON 输出。
 * 写盘失败会抛出异常，调用方据此决定不提交运行态。
 */
export function writeConfigFile(configPath, nextConfig) {
  let content = null;
  try {
    const original = fs.readFileSync(configPath, 'utf8');
    const previous = parseJsonc(original);
    content = patchJsoncText(original, previous, nextConfig);
  } catch {
    content = null;
  }
  if (content == null) content = `${JSON.stringify(nextConfig, null, 2)}\n`;
  atomicWrite(configPath, content);
}

/** 读-改-写封装：mutate 接收可修改的配置副本，返回后原子写回。 */
export function updateConfigFile(configPath, mutate) {
  const original = fs.readFileSync(configPath, 'utf8');
  const before = parseJsonc(original);
  const after = structuredClone(before);
  const result = mutate(after);
  writeConfigFile(configPath, after);
  return { config: after, result };
}

export function cloneConfig(value) {
  return structuredClone(value);
}
