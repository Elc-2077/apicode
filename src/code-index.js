/**
 * AST / 语义级代码索引。
 *
 * 对 JS / JSX / TS / TSX 使用 TypeScript 编译器 API（ts.createSourceFile）做真正的语法树分析：
 *   - 定义（函数 / 类 / 方法 / 属性 / 变量 / 接口 / 类型别名 / 枚举 / 命名空间），带签名与导出标记
 *   - 引用（读 / 写 / 调用 / 成员访问 / new / 类型 / JSX 组件），带接收者与作用域归属（local / import / member / global）
 *   - 调用图（caller → callee，支持 this.method、obj.method、fn()、new Cls()）
 *   - import / export（ESM 与 CommonJS）
 * 其他语言（Python / Go / Rust / Java / C# / Ruby / PHP / C / C++ / Swift）退化为结构化正则解析（parser: 'regex'），
 * 仍提供定义、调用与引用。
 *
 * 持久化缓存：~/.api-usage-tracker/cache/code-index/<root-hash>.json（按文件 mtime + size 增量复用）。
 *
 * 对外 API：
 *   buildCodeIndex(rootDir, opts)             → { rootDir, files, builtAt, scanned, reused }
 *   extractDefs(text, file, lang)             → 单文件 AST 定义列表（供 repo-map 复用）
 *   findDefinitions(index, name, opts)        → 跳转定义
 *   findReferences(index, name, opts)         → 查找引用
 *   fileOutline(index, file, opts)            → 文件大纲
 *   callGraph(index, name, opts)              → 调用图（出向 / 入向）
 *   formatDefinitions / formatReferences / formatOutline / formatCallGraph
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// 不在普通启动和查看帮助时初始化语法分析器。
let ts;
function hasTypeScript() {
  if (ts === undefined) {
    try { ts = require('typescript'); } catch { ts = null; }
  }
  return !!ts;
}

const IGNORE_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', 'target', 'vendor', '.next', '.nuxt', '.cache', 'coverage', '__pycache__', '.venv', 'venv', '.idea', '.vscode', '.apicode']);
const EXT_LANG = {
  '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js',
  '.ts': 'ts', '.tsx': 'ts', '.mts': 'ts', '.cts': 'ts',
  '.py': 'py', '.go': 'go', '.rs': 'rs', '.java': 'java', '.kt': 'java',
  '.cs': 'csharp', '.rb': 'ruby', '.php': 'php',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp', '.swift': 'swift'
};
const TS_LANGS = new Set(['js', 'ts']);
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'instanceof', 'new', 'delete', 'void', 'await', 'yield', 'throw', 'case', 'do', 'else', 'try', 'with', 'super', 'import', 'require', 'constructor']);

function langFor(file) { return EXT_LANG[path.extname(String(file)).toLowerCase()] || null; }

/* ───────────────────────── TypeScript / JavaScript AST ───────────────────────── */

function scriptKindFor(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function nodePos(sf, node) {
  const s = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { line: s.line + 1, col: s.character + 1 };
}

function hasModifier(node, kind) {
  const mods = node.modifiers;
  if (!mods) return false;
  for (const m of mods) if (m.kind === kind) return true;
  return false;
}

function snippet(sf, node, max) {
  return node.getText(sf).replace(/\s+/g, ' ').trim().slice(0, max || 160);
}

/** 解析 JS/TS 源码，返回 { parser, defs, refs, calls, imports, exports } */
function parseTs(text, file) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const defs = [];
  const refs = [];
  const calls = [];
  const imports = [];
  const exports = [];
  const importLocals = new Map(); // local -> { spec, imported }
  const declared = new Set();
  const fnContainers = new Set(); // 函数 / 方法容器名（用于标记局部变量）

  function addDef(d, node) {
    const pos = nodePos(sf, node);
    const def = {
      name: d.name, kind: d.kind, line: pos.line, col: pos.col, local: d.local === true,
      endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
      container: d.container || '', exported: d.exported === true,
      signature: snippet(sf, node, d.sigLen || 140), text: snippet(sf, node, 160)
    };
    defs.push(def);
    if (d.name) declared.add(d.name);
    return def;
  }

  function bindingNames(nameNode, out) {
    if (!nameNode) return;
    if (nameNode.kind === ts.SyntaxKind.Identifier) { out.push(nameNode.text); return; }
    if (nameNode.kind === ts.SyntaxKind.ObjectBindingPattern || nameNode.kind === ts.SyntaxKind.ArrayBindingPattern) {
      for (const el of nameNode.elements) {
        if (el.kind === ts.SyntaxKind.BindingElement) bindingNames(el.name, out);
        else if (el.name) bindingNames(el.name, out);
      }
    }
  }

  function collectParams(fnNode, container) {
    for (const p of fnNode.parameters || []) {
      const names = [];
      bindingNames(p.name, names);
      for (const n of names) declared.add(n);
      // 带默认值的参数里的表达式是引用
      if (p.initializer) walk(p.initializer, container, false);
    }
  }

  function isFnLike(node) {
    return node && (node.kind === ts.SyntaxKind.ArrowFunction || node.kind === ts.SyntaxKind.FunctionExpression);
  }

  function typeText(node) {
    if (!node || !node.type) return '';
    return node.type.getText(sf).replace(/\s+/g, ' ').slice(0, 80);
  }

  function walk(node, container, inType) {
    if (!node) return;
    const K = ts.SyntaxKind;
    const kind = node.kind;

    // ── 声明 ──
    if (kind === K.FunctionDeclaration) {
      const name = node.name ? node.name.text : (container ? container + '.<anonymous>' : 'default');
      const exported = hasModifier(node, K.ExportKeyword) || hasModifier(node, K.DefaultKeyword);
      if (node.name) {
        fnContainers.add(name);
        addDef({ name, kind: 'function', container: container || '', exported, sigLen: 160 }, node);
        if (exported) exports.push({ name, kind: 'function', line: nodePos(sf, node).line });
      }
      collectParams(node, name);
      if (node.body) walk(node.body, name, false);
      return;
    }
    if (kind === K.ClassDeclaration || kind === K.ClassExpression) {
      const name = node.name ? node.name.text : (container ? container + '.<class>' : 'default');
      const exported = hasModifier(node, K.ExportKeyword) || hasModifier(node, K.DefaultKeyword);
      if (node.name) {
        addDef({ name, kind: 'class', container: container || '', exported, sigLen: 140 }, node);
        if (exported) exports.push({ name, kind: 'class', line: nodePos(sf, node).line });
      }
      if (node.heritageClauses) for (const hc of node.heritageClauses) for (const t of hc.types) {
        if (t.expression && t.expression.kind === K.Identifier) refs.push(Object.assign({ name: t.expression.text, kind: 'extends', receiver: '', resolved: declared.has(t.expression.text) ? 'local' : 'global', text: snippet(sf, t, 120) }, nodePos(sf, t.expression)));
        walk(t, name, true);
      }
      for (const m of node.members) walkClassMember(m, name, exported);
      return;
    }
    if (kind === K.InterfaceDeclaration || kind === K.TypeAliasDeclaration || kind === K.EnumDeclaration) {
      const exported = hasModifier(node, K.ExportKeyword);
      addDef({ name: node.name.text, kind: 'type', container: container || '', exported, sigLen: 140 }, node);
      if (exported) exports.push({ name: node.name.text, kind: 'type', line: nodePos(sf, node).line });
      if (kind === K.InterfaceDeclaration) {
        for (const m of node.members || []) {
          if (m.name && m.name.kind === K.Identifier) {
            addDef({ name: m.name.text, kind: 'property', container: node.name.text, exported: false, sigLen: 120 }, m);
          }
          if (m.type) walk(m.type, node.name.text, true);
        }
      } else if (kind === K.TypeAliasDeclaration) {
        if (node.type) walk(node.type, node.name.text, true);
      } else {
        for (const m of node.members || []) if (m.initializer) walk(m.initializer, node.name.text, false);
      }
      return;
    }
    if (kind === K.ModuleDeclaration) {
      const name = node.name && node.name.text ? node.name.text : '';
      if (name) addDef({ name, kind: 'namespace', container: container || '', exported: hasModifier(node, K.ExportKeyword), sigLen: 100 }, node);
      if (node.body) walk(node.body, name || container, inType);
      return;
    }
    if (kind === K.VariableStatement) {
      const exported = hasModifier(node, K.ExportKeyword);
      for (const decl of node.declarationList.declarations) walkVarDecl(decl, container, exported);
      return;
    }
    if (kind === K.ImportDeclaration) {
      const spec = node.moduleSpecifier && node.moduleSpecifier.text ? node.moduleSpecifier.text : '';
      const imp = { spec, names: [], line: nodePos(sf, node).line };
      const clause = node.importClause;
      if (clause) {
        if (clause.name) { imp.names.push({ imported: 'default', local: clause.name.text }); importLocals.set(clause.name.text, { spec, imported: 'default' }); declared.add(clause.name.text); }
        const nb = clause.namedBindings;
        if (nb && nb.kind === K.NamedImports) {
          for (const el of nb.elements) {
            const imported = (el.propertyName || el.name).text;
            const local = el.name.text;
            imp.names.push({ imported, local });
            importLocals.set(local, { spec, imported });
            declared.add(local);
          }
        } else if (nb && nb.kind === K.NamespaceImport) {
          imp.names.push({ imported: '*', local: nb.name.text });
          importLocals.set(nb.name.text, { spec, imported: '*' });
          declared.add(nb.name.text);
        }
      }
      imports.push(imp);
      return;
    }
    if (kind === K.ExportDeclaration) {
      const spec = node.moduleSpecifier && node.moduleSpecifier.text ? node.moduleSpecifier.text : '';
      const nb = node.exportClause;
      if (nb && nb.kind === K.NamedExports) {
        for (const el of nb.elements) {
          const local = (el.propertyName || el.name).text;
          const exportedName = el.name.text;
          exports.push({ name: exportedName, kind: 'reexport', line: nodePos(sf, el).line });
          if (spec) {
            imports.push({ spec, names: [{ imported: local, local: exportedName }], line: nodePos(sf, node).line, reexport: true });
          }
        }
      } else if (nb && nb.kind === K.NamespaceExport) {
        exports.push({ name: nb.name.text, kind: 'reexport', line: nodePos(sf, node).line });
      } else {
        exports.push({ name: '*', kind: 'reexport', line: nodePos(sf, node).line, spec });
      }
      return;
    }
    if (kind === K.ExportAssignment) {
      const expr = node.expression;
      exports.push({ name: 'default', kind: 'default', line: nodePos(sf, node).line });
      if (expr) walk(expr, container, false);
      return;
    }

    // ── 表达式 ──
    if (kind === K.CallExpression) {
      const callee = node.expression;
      if (callee && callee.kind === K.Identifier) {
        const name = callee.text;
        const pos = nodePos(sf, callee);
        refs.push(Object.assign({ name, kind: 'call', receiver: '', resolved: declared.has(name) ? 'local' : 'global', text: snippet(sf, node, 140) }, pos));
        calls.push(Object.assign({ callee: name, receiver: '', caller: container || '', line: pos.line }, { text: snippet(sf, node, 140) }));
      } else if (callee && callee.kind === K.PropertyAccessExpression) {
        const recv = callee.expression.getText(sf).replace(/\s+/g, ' ').slice(0, 60);
        const name = callee.name.text;
        const pos = nodePos(sf, callee.name);
        refs.push(Object.assign({ name, kind: 'call', receiver: recv, resolved: 'member', text: snippet(sf, node, 140) }, pos));
        calls.push({ callee: name, receiver: recv, caller: container || '', line: pos.line, text: snippet(sf, node, 140) });
        // 接收者表达式本身也是引用：this.cache.set(...) 里的 this.cache
        if (callee.expression.kind === K.PropertyAccessExpression) walk(callee.expression, container, false);
        else if (callee.expression.kind === K.Identifier) {
          const rn = callee.expression.text; const rpos = nodePos(sf, callee.expression);
          if (!KEYWORDS.has(rn)) refs.push(Object.assign({ name: rn, kind: 'read', receiver: '', resolved: declared.has(rn) ? (importLocals.has(rn) ? 'import' : 'local') : 'global', text: snippet(sf, node, 140) }, rpos));
        }
      } else if (callee && callee.kind === K.ElementAccessExpression) {
        // obj['name']() —— 无法静态确定，忽略
      } else if (callee) {
        walk(callee, container, false);
      }
      for (const a of node.arguments || []) walk(a, container, false);
      if (node.typeArguments) for (const t of node.typeArguments) walk(t, container, true);
      return;
    }
    if (kind === K.NewExpression) {
      const callee = node.expression;
      if (callee && callee.kind === K.Identifier) {
        const pos = nodePos(sf, callee);
        refs.push(Object.assign({ name: callee.text, kind: 'new', receiver: '', resolved: declared.has(callee.text) ? 'local' : 'global', text: snippet(sf, node, 140) }, pos));
        calls.push({ callee: callee.text, receiver: '', caller: container || '', line: pos.line, kind: 'new', text: snippet(sf, node, 140) });
      } else walk(callee, container, false);
      for (const a of node.arguments || []) walk(a, container, false);
      return;
    }
    if (kind === K.PropertyAccessExpression) {
      // 只记录最外层（父节点已是 PropertyAccess 时由父节点处理整条链的接收者）
      const recv = node.expression.getText(sf).replace(/\s+/g, ' ').slice(0, 60);
      const name = node.name.text;
      const pos = nodePos(sf, node.name);
      refs.push(Object.assign({ name, kind: 'member', receiver: recv, resolved: 'member', text: snippet(sf, node, 140) }, pos));
      walk(node.expression, container, false);
      return;
    }
    if (kind === K.BinaryExpression) {
      const op = node.operatorToken && node.operatorToken.kind;
      const assign = op === K.EqualsToken || (op >= K.FirstCompoundAssignment && op <= K.LastCompoundAssignment);
      if (assign && node.left && node.left.kind === K.Identifier) {
        const pos = nodePos(sf, node.left);
        refs.push(Object.assign({ name: node.left.text, kind: 'write', receiver: '', resolved: declared.has(node.left.text) ? 'local' : 'global', text: snippet(sf, node, 140) }, pos));
        // module.exports = ... / exports.x = ...（CommonJS 导出）
        if (node.left.text === 'exports' || node.left.text === 'module') { /* 交给下面的赋值检测 */ }
        walk(node.right, container, false);
        return;
      }
      // module.exports.foo = ... / exports.foo = ...
      if (assign && node.left && node.left.kind === K.PropertyAccessExpression) {
        const lt = node.left.expression.getText(sf);
        if (lt === 'module.exports' || lt === 'exports') {
          const expName = node.left.name.text;
          const rhs = node.right;
          const isFn = rhs && (isFnLike(rhs) || rhs.kind === K.FunctionExpression || rhs.kind === K.ClassExpression);
          exports.push({ name: expName, kind: isFn ? (rhs.kind === K.ClassExpression ? 'class' : 'function') : 'property', line: nodePos(sf, node.left).line });
          if (isFn && rhs.kind === K.ClassExpression) {
            const cname = rhs.name ? rhs.name.text : expName;
            addDef({ name: cname, kind: 'class', container: container || '', exported: true, local: fnContainers.has(container), sigLen: 120 }, rhs);
            walk(rhs, cname, false);
          } else if (isFn) {
            const fname = rhs.name && rhs.name.kind === K.Identifier ? rhs.name.text : expName;
            fnContainers.add(fname);
            addDef({ name: fname, kind: 'function', container: container || '', exported: true, local: fnContainers.has(container) && container !== fname, sigLen: 140 }, rhs);
            collectParams(rhs, fname); if (rhs.body) walk(rhs.body, fname, false);
          } else walk(rhs, container, false);
          return;
        }
      }
      // module.exports = { a, b: fn }
      if (assign && node.left && node.left.kind === K.PropertyAccessExpression && node.left.expression.getText(sf) === 'module' && node.left.name.text === 'exports' && node.right && node.right.kind === K.ObjectLiteralExpression) {
        for (const p of node.right.properties) {
          if (p.name && p.name.kind === K.Identifier) {
            exports.push({ name: p.name.text, kind: p.initializer && (isFnLike(p.initializer) || p.initializer.kind === K.FunctionExpression) ? 'function' : 'property', line: nodePos(sf, p).line });
            if (p.initializer && isFnLike(p.initializer)) { collectParams(p.initializer, p.name.text); if (p.initializer.body) walk(p.initializer.body, p.name.text, false); }
            else if (p.initializer) walk(p.initializer, container, false);
          }
        }
        return;
      }
      walk(node.left, container, false);
      walk(node.right, container, false);
      return;
    }
    if (kind === K.VariableDeclaration) {
      walkVarDecl(node, container, false);
      return;
    }
    if (kind === K.ArrowFunction || kind === K.FunctionExpression) {
      const name = node.name && node.name.kind === K.Identifier ? node.name.text : container;
      collectParams(node, name);
      if (node.body) walk(node.body, name, false);
      return;
    }
    if (kind === K.ObjectLiteralExpression) {
      for (const p of node.properties) {
        if (p.kind === K.ShorthandPropertyAssignment) {
          const pos = nodePos(sf, p.name);
          refs.push(Object.assign({ name: p.name.text, kind: 'read', receiver: '', resolved: declared.has(p.name.text) ? 'local' : 'global', text: snippet(sf, p, 120) }, pos));
          if (p.initializer) walk(p.initializer, container, false);
        } else if (p.kind === K.PropertyAssignment) {
          if (p.initializer) walk(p.initializer, container, false);
        } else if (p.kind === K.MethodDeclaration) {
          walkClassMember(p, container, false, true);
        } else if (p.kind === K.SpreadAssignment) {
          if (p.expression) walk(p.expression, container, false);
        }
      }
      return;
    }
    if (kind === K.JsxOpeningElement || kind === K.JsxSelfClosingElement) {
      const tag = node.tagName;
      if (tag && tag.kind === K.Identifier && /^[A-Z]/.test(tag.text)) {
        const pos = nodePos(sf, tag);
        refs.push(Object.assign({ name: tag.text, kind: 'component', receiver: '', resolved: declared.has(tag.text) ? 'local' : 'global', text: snippet(sf, node, 120) }, pos));
        calls.push({ callee: tag.text, receiver: '', caller: container || '', line: pos.line, kind: 'component', text: snippet(sf, node, 120) });
      }
      for (const a of node.attributes && node.attributes.properties ? node.attributes.properties : []) {
        if (a.kind === K.JsxAttribute) { if (a.initializer && a.initializer.kind === K.JsxExpression) walk(a.initializer.expression, container, false); }
        else if (a.kind === K.JsxSpreadAttribute) walk(a.expression, container, false);
      }
      if (kind === K.JsxOpeningElement) for (const c of node.children || []) walk(c, container, false);
      return;
    }
    if (kind === K.JsxExpression) { if (node.expression) walk(node.expression, container, false); return; }
    if (kind === K.Identifier) {
      if (inType) {
        const pos = nodePos(sf, node);
        refs.push(Object.assign({ name: node.text, kind: 'type', receiver: '', resolved: declared.has(node.text) ? 'local' : 'global', text: snippet(sf, node, 100) }, pos));
      } else {
        const parent = node.parent;
        // 作为属性名 / 声明名的不算引用
        const isPropName = parent && (parent.kind === K.PropertyAssignment || parent.kind === K.PropertyAccessExpression || parent.kind === K.MethodDeclaration || parent.kind === K.PropertyDeclaration) && parent.name === node;
        if (!isPropName && !KEYWORDS.has(node.text)) {
          const pos = nodePos(sf, node);
          const res = declared.has(node.text) ? (importLocals.has(node.text) ? 'import' : 'local') : 'global';
          refs.push(Object.assign({ name: node.text, kind: 'read', receiver: '', resolved: res, text: snippet(sf, node.parent || node, 120) }, pos));
        }
      }
      return;
    }
    // 类型节点
    if (kind === K.TypeReference && node.typeName) {
      if (node.typeName.kind === K.Identifier) {
        const pos = nodePos(sf, node.typeName);
        refs.push(Object.assign({ name: node.typeName.text, kind: 'type', receiver: '', resolved: declared.has(node.typeName.text) ? 'local' : 'global', text: snippet(sf, node, 100) }, pos));
      }
      for (const t of node.typeArguments || []) walk(t, container, true);
      return;
    }

    // 默认：递归子节点
    ts.forEachChild(node, (c) => walk(c, container, inType));
  }

  function walkVarDecl(decl, container, exported) {
    const K = ts.SyntaxKind;
    const init = decl.initializer;
    const names = [];
    bindingNames(decl.name, names);
    // CommonJS：const { a, b: c } = require('./x') / const x = require('./x') → 记为 import（别名不是新定义）
    if (init && init.kind === K.CallExpression && init.expression && init.expression.kind === K.Identifier && init.expression.text === 'require'
        && init.arguments && init.arguments.length === 1 && init.arguments[0].kind === K.StringLiteral) {
      const spec = init.arguments[0].text;
      const imp = { spec, names: [], line: nodePos(sf, decl).line, cjs: true };
      if (decl.name.kind === K.ObjectBindingPattern) {
        for (const el of decl.name.elements) {
          if (el.kind !== K.BindingElement) continue;
          const imported = el.propertyName && el.propertyName.kind === K.Identifier ? el.propertyName.text : (el.name && el.name.kind === K.Identifier ? el.name.text : '');
          const local = el.name && el.name.kind === K.Identifier ? el.name.text : imported;
          if (!local) continue;
          imp.names.push({ imported, local });
          importLocals.set(local, { spec, imported });
          declared.add(local);
        }
      } else if (decl.name.kind === K.Identifier) {
        imp.names.push({ imported: 'default', local: decl.name.text });
        importLocals.set(decl.name.text, { spec, imported: 'default' });
        declared.add(decl.name.text);
      }
      imports.push(imp);
      return;
    }
    const fnInit = init && (isFnLike(init) || init.kind === K.FunctionExpression);
    for (const n of names) {
      if (!n) continue;
      const isLocal = fnContainers.has(container);
      if (fnInit && names.length === 1) fnContainers.add(n);
      addDef({ name: n, kind: fnInit && names.length === 1 ? 'function' : 'variable', container: container || '', exported, local: isLocal, sigLen: 150 }, decl);
      if (exported) exports.push({ name: n, kind: fnInit ? 'function' : 'variable', line: nodePos(sf, decl).line });
    }
    if (init) {
      if (fnInit) {
        const fname = names[0] || container;
        fnContainers.add(fname);
        collectParams(init, fname);
        if (init.body) walk(init.body, fname, false);
      } else if (init.kind === K.ClassExpression) {
        walk(init, names[0] || container, false);
      } else {
        walk(init, container, false);
      }
    }
  }

  function walkClassMember(m, clsName, clsExported, isObjMethod) {
    const K = ts.SyntaxKind;
    const container = clsName;
    if (m.kind === K.MethodDeclaration || m.kind === K.GetAccessor || m.kind === K.SetAccessor || m.kind === K.Constructor) {
      let name = m.name && m.name.kind === K.Identifier ? m.name.text : (m.name && m.name.kind === K.StringLiteral ? m.name.text : '');
      if (m.kind === K.Constructor) name = 'constructor';
      if (!name) return;
      const full = clsName + '.' + name;
      fnContainers.add(full);
      const exported = clsExported && !hasModifier(m, K.PrivateKeyword);
      addDef({ name, kind: 'method', container: clsName, exported, sigLen: 140 }, m);
      if (!isObjMethod) {
        for (const p of m.parameters || []) { const ns = []; bindingNames(p.name, ns); for (const n of ns) declared.add(n); if (p.initializer) walk(p.initializer, full, false); }
        if (m.body) walk(m.body, full, false);
      } else {
        collectParams(m, full);
        if (m.body) walk(m.body, full, false);
      }
      return;
    }
    if (m.kind === K.PropertyDeclaration || m.kind === K.PropertySignature) {
      if (m.name && m.name.kind === K.Identifier) {
        addDef({ name: m.name.text, kind: 'property', container: clsName, exported: clsExported && !hasModifier(m, K.PrivateKeyword), sigLen: 120 }, m);
      }
      if (m.initializer) {
        if (isFnLike(m.initializer)) {
          const fname = clsName + '.' + (m.name && m.name.text || '');
          fnContainers.add(fname);
          collectParams(m.initializer, fname);
          if (m.initializer.body) walk(m.initializer.body, fname, false);
        } else walk(m.initializer, clsName, false);
      }
      if (m.type) walk(m.type, clsName, true);
      return;
    }
    if (m.kind === K.IndexSignature) { if (m.type) walk(m.type, clsName, true); return; }
    if (m.kind === K.SemicolonClassElement) return;
    walk(m, clsName, false);
  }

  // 第一遍收集顶层声明名（用于解析顺序无关），第二遍完整遍历
  for (const st of sf.statements) {
    const K = ts.SyntaxKind;
    if (st.kind === K.FunctionDeclaration && st.name) declared.add(st.name.text);
    else if ((st.kind === K.ClassDeclaration || st.kind === K.InterfaceDeclaration || st.kind === K.TypeAliasDeclaration || st.kind === K.EnumDeclaration) && st.name) declared.add(st.name.text);
    else if (st.kind === K.VariableStatement) for (const d of st.declarationList.declarations) { const ns = []; bindingNames(d.name, ns); for (const n of ns) declared.add(n); }
  }
  for (const st of sf.statements) walk(st, '', false);

  // 去重（同一位置同名）
  const seen = new Set();
  const uniqDefs = [];
  for (const d of defs) {
    const key = d.name + '|' + d.kind + '|' + d.container + '|' + d.line;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqDefs.push(d);
  }
  return { parser: 'ast', defs: uniqDefs, refs, calls, imports, exports };
}

/* ───────────────────────── 其他语言：结构化正则 ───────────────────────── */

const GENERIC_PATTERNS = {
  py: [
    { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: 'function' },
    { re: /^\s*class\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*/, kind: 'variable' }
  ],
  go: [
    { re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/, kind: 'function' },
    { re: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, kind: 'type' },
    { re: /^\s*(?:var|const)\s+([A-Za-z_]\w*)/, kind: 'variable' }
  ],
  rs: [
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type)\s+([A-Za-z_]\w*)/, kind: 'type' },
    { re: /^\s*(?:pub\s+)?(?:const|static)\s+([A-Za-z_]\w*)/, kind: 'variable' }
  ],
  java: [
    { re: /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:abstract\s+)?(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:abstract\s+)?(?:[\w<>\[\],.?]+\s+)+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws[^{]+)?\{/, kind: 'method' }
  ],
  csharp: [
    { re: /^\s*(?:public|private|protected|internal)?\s*(?:static\s+)?(?:abstract\s+)?(?:partial\s+)?(?:class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:public|private|protected|internal)?\s*(?:static\s+)?(?:async\s+)?(?:override\s+)?(?:virtual\s+)?[\w<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: 'method' }
  ],
  ruby: [
    { re: /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!]?)/, kind: 'function' },
    { re: /^\s*(?:class|module)\s+([A-Za-z_]\w*)/, kind: 'class' }
  ],
  php: [
    { re: /^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?([A-Za-z_]\w*)\s*\(/, kind: 'function' },
    { re: /^\s*(?:abstract\s+|final\s+)?class\s+([A-Za-z_]\w*)/, kind: 'class' }
  ],
  c: [
    { re: /^\s*(?:static\s+|inline\s+|extern\s+)*[A-Za-z_][\w\s*]*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: 'function' },
    { re: /^\s*(?:typedef\s+)?(?:struct|enum|union)\s+([A-Za-z_]\w*)/, kind: 'type' }
  ],
  cpp: [
    { re: /^\s*(?:static\s+|inline\s+|virtual\s+|explicit\s+)*[A-Za-z_][\w:<>*&\s]*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?\{/, kind: 'function' },
    { re: /^\s*(?:class|struct|enum|namespace)\s+([A-Za-z_]\w*)/, kind: 'class' }
  ],
  swift: [
    { re: /^\s*(?:public|private|internal|open|fileprivate)?\s*(?:static\s+)?(?:override\s+)?func\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(?:public|private|internal|open)?\s*(?:final\s+)?(?:class|struct|enum|protocol|extension)\s+([A-Za-z_]\w*)/, kind: 'class' }
  ]
};
const GENERIC_IMPORT_RES = [
  /^\s*from\s+([A-Za-z0-9_.]+)\s+import\b/,
  /^\s*import\s+(?:\(?\s*)?["']?([A-Za-z0-9_./:-]+)/,
  /^\s*use\s+([A-Za-z0-9_:]+)/,
  /^\s*#include\s+[<"]([^>"]+)[>"]/,
  /^\s*require\s+["']([^"']+)["']/
];

function parseGeneric(text, file, lang) {
  const lines = String(text || '').split(/\r?\n/);
  const pats = GENERIC_PATTERNS[lang] || [];
  const defs = [];
  const calls = [];
  const refs = [];
  const imports = [];
  const exports = [];
  const defNames = new Set();
  const indentOf = (l) => { const m = /^[\t ]*/.exec(l); return m ? m[0].replace(/\t/g, '    ').length : 0; };
  const braceDepth = [];
  let depth = 0;
  let inBlock = false;
  const stack = []; // {name, indent, kind}
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const trimmed = line.trim();
    if (inBlock) { const end = line.indexOf('*/'); if (end < 0) { braceDepth.push(depth); continue; } line = line.slice(end + 2); inBlock = false; }
    if (/^\/\*/.test(trimmed) && !trimmed.includes('*/')) { inBlock = true; braceDepth.push(depth); continue; }
    braceDepth.push(depth);
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) { depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length; continue; }
    for (const re of GENERIC_IMPORT_RES) {
      const m = re.exec(line);
      if (m && m[1] && m[1].length < 200) { imports.push({ spec: m[1], names: [], line: i + 1 }); break; }
    }
    const ind = indentOf(line);
    while (stack.length && ind <= stack[stack.length - 1].indent) stack.pop();
    let matched = null;
    for (const p of pats) {
      const m = p.re.exec(line);
      if (m && m[1] && m[1].length <= 100) { matched = { name: m[1], kind: p.kind }; break; }
    }
    if (matched) {
      const container = stack.length && (matched.kind === 'function' || matched.kind === 'method') ? stack[stack.length - 1].name : '';
      const exported = /^\s*(?:export|pub|public)\b/.test(line);
      defs.push({ name: matched.name, kind: matched.kind, line: i + 1, col: ind + 1, endLine: i + 1, container, exported, signature: trimmed.slice(0, 140), text: trimmed.slice(0, 160) });
      defNames.add(matched.name);
      if (exported) exports.push({ name: matched.name, kind: matched.kind, line: i + 1 });
      if (matched.kind === 'class' || matched.kind === 'type' || matched.kind === 'function' || matched.kind === 'method') stack.push({ name: matched.name, indent: ind, kind: matched.kind });
      continue;
    }
    // 调用：当前容器内出现的 name(
    const caller = stack.length ? stack[stack.length - 1].name : '';
    const cre = /\b([A-Za-z_]\w*)\s*\(/g;
    let cm;
    while ((cm = cre.exec(line))) {
      const callee = cm[1];
      if (KEYWORDS.has(callee) || callee === matched) continue;
      if (new RegExp('(?:def|func|fn|function)\\s+' + callee + '\\b').test(line)) continue;
      calls.push({ callee, receiver: '', caller, line: i + 1, text: trimmed.slice(0, 140) });
      refs.push({ name: callee, kind: 'call', receiver: '', resolved: defNames.has(callee) ? 'local' : 'global', line: i + 1, col: cm.index + 1, text: trimmed.slice(0, 120) });
    }
    depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
  }
  // 非调用引用：对每个定义名做整词扫描（跳过定义行）
  const defLineSet = new Set(defs.map(d => d.line));
  for (const d of defs) {
    if (d.kind === 'variable') continue;
    const re = new RegExp('\\b' + d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'g');
    for (let i = 0; i < lines.length && refs.length < 4000; i++) {
      if (defLineSet.has(i + 1) && defs.some(x => x.line === i + 1 && x.name === d.name)) continue;
      let m;
      while ((m = re.exec(lines[i]))) {
        const after = lines[i].slice(m.index + d.name.length);
        if (/^\s*\(/.test(after)) continue; // 调用已记录
        refs.push({ name: d.name, kind: 'read', receiver: '', resolved: 'local', line: i + 1, col: m.index + 1, text: lines[i].trim().slice(0, 120) });
      }
    }
  }
  return { parser: 'regex', defs, refs: refs.slice(0, 4000), calls: calls.slice(0, 4000), imports, exports };
}

/** 解析单个文件 */
function parseFile(text, file, lang) {
  const l = lang || langFor(file);
  if (!l) return { parser: 'none', defs: [], refs: [], calls: [], imports: [], exports: [] };
  if (TS_LANGS.has(l) && hasTypeScript()) {
    try { return parseTs(String(text || ''), file); } catch (e) { /* 语法错误等退化为正则 */ }
  }
  return parseGeneric(text, file, l);
}

function extractDefs(text, file, lang) {
  return parseFile(text, file, lang).defs;
}

/* ───────────────────────── 索引构建 + 缓存 ───────────────────────── */

function cacheDirFor(opts = {}) {
  return opts.cacheDir || require('./paths').cacheDir('code-index');
}
function rootHash(rootDir) {
  const abs = path.resolve(rootDir || process.cwd());
  const norm = process.platform === 'win32' ? abs.toLowerCase() : abs;
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

function buildCodeIndex(rootDir, opts = {}) {
  const root = path.resolve(rootDir || process.cwd());
  const maxFiles = opts.maxFiles || 4000;
  const useCache = opts.cache !== false;
  const cacheFile = path.join(cacheDirFor(opts), rootHash(root) + '.json');
  let prev = {};
  if (useCache && !opts.force) {
    try { const d = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); if (d && d.files) prev = d.files; } catch (e) { prev = {}; }
  }
  const nextCache = {};
  const files = [];
  let reused = 0;
  const stack = [root];
  while (stack.length && files.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      if (files.length >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (!IGNORE_DIRS.has(ent.name)) stack.push(full); continue; }
      if (!ent.isFile()) continue;
      const lang = langFor(ent.name);
      if (!lang) continue;
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (st.size > 2 * 1024 * 1024) continue;
      const rel = path.relative(root, full).replace(/\\/g, '/');
      const key = path.resolve(full);
      const cached = prev[key];
      if (cached && cached.ctimeMs === st.ctimeMs && cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        reused++;
        files.push(Object.assign({}, cached, { file: full, rel }));
        nextCache[key] = cached;
        continue;
      }
      let text = '';
      try { text = fs.readFileSync(full, 'utf8'); } catch (e) { continue; }
      const parsed = parseFile(text, full, lang);
      const rec = {
        ctimeMs: st.ctimeMs, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, lang, parser: parsed.parser,
        lines: text.split(/\r?\n/).length,
        defs: parsed.defs, refs: parsed.refs, calls: parsed.calls,
        imports: parsed.imports, exports: parsed.exports
      };
      nextCache[key] = rec;
      files.push(Object.assign({}, rec, { file: full, rel }));
    }
  }
  if (useCache && (reused !== files.length || Object.keys(prev).length !== files.length)) {
    try { fs.mkdirSync(path.dirname(cacheFile), { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify({ files: nextCache }), 'utf8'); } catch (e) { /* 缓存写失败忽略 */ }
  }
  return { rootDir: root, files, builtAt: Date.now(), scanned: files.length, reused, astFiles: files.filter(f => f.parser === 'ast').length };
}

/* ───────────────────────── 查询 ───────────────────────── */

function matchFile(f, file) {
  if (!file) return true;
  const want = String(file).replace(/\\/g, '/').toLowerCase();
  const rel = String(f.rel || '').toLowerCase();
  const abs = String(f.file || '').replace(/\\/g, '/').toLowerCase();
  return rel === want || abs === want || abs.endsWith('/' + want) || rel.endsWith('/' + want);
}

/** 跳转到定义：返回 [{file, rel, line, col, kind, container, exported, signature}] */
function findDefinitions(index, name, opts = {}) {
  const q = String(name || '').trim();
  if (!q) return { ok: false, error: '缺少符号名', defs: [] };
  const exact = opts.exact !== false;
  const ql = q.toLowerCase();
  const out = [];
  for (const f of index.files) {
    if (opts.file && !matchFile(f, opts.file)) continue;
    for (const d of f.defs || []) {
      if (opts.kind && d.kind !== opts.kind) continue;
      const nl = d.name.toLowerCase();
      const hit = exact ? nl === ql : (nl === ql || nl.includes(ql));
      if (!hit) continue;
      out.push({ file: f.file, rel: f.rel, lang: f.lang, parser: f.parser, name: d.name, kind: d.kind, line: d.line, col: d.col, container: d.container || '', exported: !!d.exported, signature: d.signature || d.text || '', score: nl === ql ? 0 : 1 });
    }
  }
  out.sort((a, b) => a.score - b.score || a.rel.localeCompare(b.rel) || a.line - b.line);
  const limit = Math.max(1, Math.min(200, opts.limit || 40));
  return { ok: true, query: q, total: out.length, defs: out.slice(0, limit) };
}

/** 查找引用：跨文件按名称精确匹配（可区分调用 / 成员 / 读 / 写 / 类型 / new / 组件） */
function findReferences(index, name, opts = {}) {
  const q = String(name || '').trim();
  if (!q) return { ok: false, error: '缺少符号名', refs: [], defs: [] };
  const out = [];
  for (const f of index.files) {
    if (opts.file && !matchFile(f, opts.file)) continue;
    for (const r of f.refs || []) {
      if (r.name !== q) continue;
      if (opts.kind && r.kind !== opts.kind) continue;
      if (opts.skipMembers && r.kind === 'member') continue;
      out.push({ file: f.file, rel: f.rel, name: r.name, kind: r.kind, line: r.line, col: r.col, receiver: r.receiver || '', resolved: r.resolved || '', text: r.text || '' });
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line || a.col - b.col);
  const limit = Math.max(1, Math.min(500, opts.limit || 80));
  const defs = findDefinitions(index, q, { exact: true, limit: 20 }).defs;
  return { ok: true, query: q, total: out.length, refs: out.slice(0, limit), defs };
}

/** 文件大纲：按容器层级组织 */
function fileOutline(index, file, opts = {}) {
  if (!file) return { ok: false, error: '缺少文件路径', outline: [] };
  const f = index.files.find(x => matchFile(x, file));
  if (!f) return { ok: false, error: `索引里没有文件「${file}」`, outline: [] };
  const maxDepth = opts.depth == null ? 2 : opts.depth;
  const roots = [];
  const map = new Map();
  const sorted = (f.defs || []).filter(d => opts.locals === true || !d.local).sort((a, b) => a.line - b.line);
  for (const d of sorted) {
    const node = { name: d.name, kind: d.kind, line: d.line, endLine: d.endLine, exported: !!d.exported, signature: d.signature || '', children: [] };
    const parentName = d.container;
    const parent = parentName ? map.get(parentName) : null;
    if (parent && maxDepth > 0) parent.children.push(node);
    else roots.push(node);
    if (!parentName || parent) map.set((parentName ? parentName + '.' : '') + d.name, node);
    if (!parent && d.container) {
      // 容器的定义可能在其后（极少见）；挂到根并登记
      map.set(d.container + '.' + d.name, node);
    }
    if (!map.has(d.name) && (d.kind === 'class' || d.kind === 'function' || d.kind === 'type' || d.kind === 'namespace')) map.set(d.name, node);
  }
  return { ok: true, file: f.file, rel: f.rel, lang: f.lang, parser: f.parser, lines: f.lines, imports: (f.imports || []).map(i => i.spec), exports: (f.exports || []).map(e => e.name), outline: roots, total: sorted.length };
}

/** 调用图：从某个函数/方法出发（out 出向调用 / in 被谁调用 / both） */
function callGraph(index, name, opts = {}) {
  const q = String(name || '').trim();
  if (!q) return { ok: false, error: '缺少函数/方法名', nodes: [], edges: [] };
  const direction = opts.direction === 'in' || opts.direction === 'both' ? opts.direction : 'out';
  const maxDepth = Math.max(1, Math.min(4, opts.depth || 2));
  const limit = Math.max(1, Math.min(400, opts.limit || 120));
  const nodes = new Map();
  const edges = [];
  const edgeKeys = new Set();
  const addNode = (n) => { if (n && !nodes.has(n)) nodes.set(n, true); };
  const addEdge = (from, to, info) => {
    const key = from + '->' + to + '|' + (info.rel || '') + ':' + (info.line || 0);
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from, to, rel: info.rel || '', line: info.line || 0, kind: info.kind || 'call', receiver: info.receiver || '', text: info.text || '' });
  };
  const callerMatches = (caller, target) => caller === target || caller.endsWith('.' + target);

  // 索引 caller -> calls
  const outMap = new Map(); // caller -> [{callee, ...}]
  const inMap = new Map();  // callee -> [{caller, ...}]
  for (const f of index.files) {
    for (const c of f.calls || []) {
      if (!c.caller) continue;
      if (!outMap.has(c.caller)) outMap.set(c.caller, []);
      outMap.get(c.caller).push(Object.assign({ rel: f.rel, line: c.line }, c));
      if (!inMap.has(c.callee)) inMap.set(c.callee, []);
      inMap.get(c.callee).push(Object.assign({ rel: f.rel, line: c.line }, c));
    }
  }

  addNode(q);
  if (direction === 'out' || direction === 'both') {
    let frontier = [q];
    for (let d = 0; d < maxDepth && frontier.length; d++) {
      const next = [];
      for (const cur of frontier) {
        for (const [caller, list] of outMap) {
          if (!callerMatches(caller, cur)) continue;
          for (const c of list) {
            if (!c.callee || c.callee === cur) continue;
            addNode(c.callee);
            addEdge(caller, c.callee, c);
            if (edges.length >= limit) break;
            next.push(c.callee);
          }
        }
        if (edges.length >= limit) break;
      }
      frontier = next;
    }
  }
  if (direction === 'in' || direction === 'both') {
    let frontier = [q];
    for (let d = 0; d < maxDepth && frontier.length; d++) {
      const next = [];
      for (const cur of frontier) {
        const list = inMap.get(cur) || [];
        for (const c of list) {
          if (!c.caller) continue;
          addNode(c.caller);
          addEdge(c.caller, cur, c);
          if (edges.length >= limit) break;
          next.push(c.caller);
        }
        if (edges.length >= limit) break;
      }
      frontier = next;
    }
  }
  return { ok: true, root: q, direction, depth: maxDepth, nodes: Array.from(nodes.keys()), edges: edges.slice(0, limit) };
}

/* ───────────────────────── 格式化 ───────────────────────── */

function fmtLoc(rel, line, col) { return col ? `${rel}:${line}:${col}` : `${rel}:${line}`; }

function formatDefinitions(r) {
  if (!r.ok) return `❌ ${r.error}`;
  if (!r.defs.length) return `未找到符号「${r.query}」的定义。`;
  return r.defs.map(d => `${d.kind} ${d.container ? d.container + '.' : ''}${d.name}  ${fmtLoc(d.rel, d.line)}${d.exported ? '  [exported]' : ''}\n    ${d.signature}`).join('\n');
}

function formatReferences(r) {
  if (!r.ok) return `❌ ${r.error}`;
  const head = `「${r.query}」：共 ${r.total} 处引用` + (r.defs.length ? `，定义于 ${r.defs.map(d => fmtLoc(d.rel, d.line)).join(', ')}` : '（未找到定义）');
  if (!r.refs.length) return head + '\n  （没有引用）';
  const lines = [head];
  for (const x of r.refs) {
    const tag = x.kind === 'member' || x.kind === 'call' ? `${x.kind}${x.receiver ? ' ' + x.receiver + '.' + x.name : ''}` : x.kind;
    lines.push(`  ${fmtLoc(x.rel, x.line, x.col)}  [${tag}]  ${x.text}`);
  }
  if (r.total > r.refs.length) lines.push(`  …还有 ${r.total - r.refs.length} 处未显示`);
  return lines.join('\n');
}

function formatOutline(r) {
  if (!r.ok) return `❌ ${r.error}`;
  const lines = [`${r.rel}（${r.lang}, ${r.parser === 'ast' ? 'AST' : '结构化正则'}, ${r.lines} 行, ${r.total} 个符号）`];
  if (r.imports && r.imports.length) lines.push(`  imports: ${r.imports.slice(0, 12).join(', ')}${r.imports.length > 12 ? ' …' : ''}`);
  if (r.exports && r.exports.length) lines.push(`  exports: ${r.exports.slice(0, 20).join(', ')}`);
  const render = (nodes, depth) => {
    for (const n of nodes) {
      const pad = '  '.repeat(depth + 1);
      const sig = n.kind === 'function' || n.kind === 'method' || n.kind === 'class' ? `  ${String(n.signature || '').slice(0, 100)}` : '';
      lines.push(`${pad}${n.kind} ${n.name}  :${n.line}${n.exported ? ' [export]' : ''}${sig}`);
      if (n.children && n.children.length) render(n.children, depth + 1);
    }
  };
  render(r.outline || [], 0);
  return lines.join('\n');
}

function formatCallGraph(r) {
  if (!r.ok) return `❌ ${r.error}`;
  if (!r.edges.length) return `「${r.root}」没有找到调用关系（${r.direction === 'in' ? '被调用' : r.direction === 'out' ? '调用了' : '双向'}）。`;
  const arrow = r.direction === 'in' ? '← 被' : '→';
  const lines = [`调用图（${r.root}，${r.direction}，深度 ${r.depth}）：${r.nodes.length} 个节点，${r.edges.length} 条边`];
  for (const e of r.edges) {
    const loc = e.rel ? `  (${e.rel}:${e.line})` : '';
    lines.push(`  ${e.from} ${arrow} ${e.to}${e.kind === 'new' ? '  [new]' : ''}${e.kind === 'component' ? '  [jsx]' : ''}${loc}`);
  }
  return lines.join('\n');
}

module.exports = {
  hasTypeScript,
  langFor, parseFile, extractDefs,
  buildCodeIndex, findDefinitions, findReferences, fileOutline, callGraph,
  formatDefinitions, formatReferences, formatOutline, formatCallGraph,
  cacheDirFor, rootHash
};
