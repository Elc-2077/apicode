/**
 * AST 级结构化修改（JavaScript / TypeScript 脚本部分）：用 acorn 解析源码得到真实语法树，
 * 按「符号名」定位函数 / 类 / 方法 / 变量声明所在的精确源码范围，做替换、插入、删除，
 * 不依赖手工构造正则，不会误伤同名文本（注释 / 字符串里的同名文字）。
 *
 * 支持的操作：
 *   list   列出顶层声明与类成员（名称 / 种类 / 起止行）
 *   replace 用新代码整体替换某个符号的声明（函数的完整定义、方法的完整定义、变量声明等）
 *   insert_after / insert_before 在某个符号前后插入代码
 *   delete  删除某个符号声明
 *
 * 局限：TypeScript 的纯类型标注（interface / type / enum 泛型语法）不在 acorn 语法范围内，
 * 解析失败时会明确报错，此时请退回 edit_file（支持模糊匹配与按行替换）。
 */

let acorn = null;
try { acorn = require('acorn'); } catch (e) { acorn = null; }

function parseJs(code) {
  if (!acorn) throw new Error('缺少 acorn 依赖，无法做 AST 解析');
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true };
  const attempts = [
    Object.assign({ sourceType: 'module' }, opts),
    Object.assign({ sourceType: 'script' }, opts),
    Object.assign({ sourceType: 'script', allowAwaitOutsideFunction: true }, opts)
  ];
  let lastErr = null;
  for (const o of attempts) {
    try { return acorn.parse(code, o); } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('无法解析为 JavaScript 语法');
}

function keyName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'PrivateIdentifier') return '#' + node.name;
  if (node.type === 'Literal') return String(node.value);
  return null;
}

function lineInfo(node) {
  return {
    start: node.start,
    end: node.end,
    lineStart: node.loc ? node.loc.start.line : null,
    lineEnd: node.loc ? node.loc.end.line : null
  };
}

/** 收集顶层声明与类成员 */
function listSymbols(code) {
  const ast = parseJs(code);
  const out = [];
  const visitDecl = (node, top) => {
    if (!node) return;
    if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') {
      if (node.declaration) visitDecl(node.declaration, top);
      return;
    }
    if (node.type === 'FunctionDeclaration' && node.id) {
      out.push(Object.assign({ name: node.id.name, kind: 'function', top: !!top }, lineInfo(node)));
    } else if (node.type === 'ClassDeclaration' && node.id) {
      out.push(Object.assign({ name: node.id.name, kind: 'class', top: !!top }, lineInfo(node)));
      for (const el of node.body && node.body.body ? node.body.body : []) {
        if (el.type === 'MethodDefinition') {
          const n = keyName(el.key);
          if (n) out.push(Object.assign({ name: n, kind: 'method', parent: node.id.name, top: false }, lineInfo(el)));
        } else if (el.type === 'PropertyDefinition') {
          const n = keyName(el.key);
          if (n) out.push(Object.assign({ name: n, kind: 'field', parent: node.id.name, top: false }, lineInfo(el)));
        }
      }
    } else if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations || []) {
        if (d.id && d.id.type === 'Identifier') {
          out.push(Object.assign({ name: d.id.name, kind: 'variable', top: !!top }, lineInfo(node)));
        }
      }
    }
  };
  for (const node of ast.body || []) visitDecl(node, true);
  // 也收集类表达式赋值给变量的成员？保持简单，仅上述。
  return out;
}

function pickSymbol(symbols, spec) {
  const name = String(spec.name || spec.symbol || '').trim();
  if (!name) throw new Error('缺少符号名 symbol/name');
  let list = symbols.filter(s => s.name === name);
  if (spec.kind) list = list.filter(s => s.kind === spec.kind);
  if (spec.parent) list = list.filter(s => s.parent === spec.parent);
  if (!list.length) throw new Error(`未找到符号「${name}」${spec.kind ? '（kind=' + spec.kind + '）' : ''}`);
  if (spec.index != null) {
    const i = Number(spec.index);
    if (i >= 0 && i < list.length) return list[i];
    throw new Error(`符号「${name}」的第 ${i} 个匹配不存在（共 ${list.length} 个）`);
  }
  // 优先顶层声明
  list.sort((a, b) => (b.top ? 1 : 0) - (a.top ? 1 : 0));
  return list[0];
}

function opList(code) {
  const syms = listSymbols(code);
  if (!syms.length) return '（未找到顶层声明或类成员）';
  return syms.map(s => {
    const where = s.parent ? `${s.parent}.${s.name}` : s.name;
    return `${s.kind.padEnd(8)} ${where}  (行 ${s.lineStart}-${s.lineEnd})`;
  }).join('\n');
}

function applyOp(code, args) {
  const op = String(args.op || args.operation || 'list').toLowerCase();
  if (op === 'list') return { code, message: opList(code) };
  const symbols = listSymbols(code);
  if (op === 'replace' || op === 'replace_symbol') {
    const sym = pickSymbol(symbols, args);
    const rawNew = args.new_text != null ? args.new_text : (args.text != null ? args.text : args.code);
    const newText = String(rawNew == null ? '' : rawNew);
    if (!newText.trim()) throw new Error('replace 缺少 new_text（也可用 text / code 传入新代码）');
    const next = code.slice(0, sym.start) + newText + code.slice(sym.end);
    // 语法校验：顶层声明替换后整体必须仍可解析；类成员则包进临时类里校验
    try {
      if (sym.kind === 'method' || sym.kind === 'field') parseJs('class __ApicodeCheck {\n' + newText + '\n}');
      else parseJs(next);
    } catch (e) {
      throw new Error('替换后的代码存在语法错误：' + (e && e.message || e));
    }
    return { code: next, message: `已替换 ${sym.parent ? sym.parent + '.' : ''}${sym.name}（行 ${sym.lineStart}-${sym.lineEnd}）` };
  }
  if (op === 'insert_after' || op === 'insert_before') {
    const sym = pickSymbol(symbols, args);
    const rawText = args.text != null ? args.text : (args.new_text != null ? args.new_text : args.code);
    const text = String(rawText == null ? '' : rawText);
    if (!text.trim()) throw new Error(op + ' 缺少 text');
    const eol = code.includes('\r\n') ? '\r\n' : '\n';
    if (op === 'insert_after') {
      const next = code.slice(0, sym.end) + eol + text + code.slice(sym.end);
      return { code: next, message: `已在 ${sym.name} 之后插入代码` };
    }
    const next = code.slice(0, sym.start) + text + eol + code.slice(sym.start);
    return { code: next, message: `已在 ${sym.name} 之前插入代码` };
  }
  if (op === 'delete' || op === 'remove') {
    const sym = pickSymbol(symbols, args);
    let start = sym.start;
    let end = sym.end;
    // 连同该声明所在行一起删掉（保留其它行）
    const lineStartIdx = code.lastIndexOf('\n', start - 1) + 1;
    let lineEndIdx = code.indexOf('\n', end);
    if (lineEndIdx < 0) lineEndIdx = code.length;
    const onlySpaceBefore = /^\s*$/.test(code.slice(lineStartIdx, start));
    const onlySpaceAfter = /^\s*$/.test(code.slice(end, lineEndIdx));
    if (onlySpaceBefore && onlySpaceAfter) { start = lineStartIdx; end = Math.min(code.length, lineEndIdx + 1); }
    const next = code.slice(0, start) + code.slice(end);
    return { code: next, message: `已删除 ${sym.parent ? sym.parent + '.' : ''}${sym.name}` };
  }
  throw new Error('未知操作 op: ' + op + '（支持 list / replace / insert_after / insert_before / delete）');
}

module.exports = { parseJs, listSymbols, applyOp, pickSymbol };
