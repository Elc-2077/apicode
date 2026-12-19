/**
 * 终端 Markdown 渲染辅助：代码块语法高亮、彩色 diff、可点击文件链接（OSC 8）。
 * 供 TUI 渲染助手消息时使用；全部为纯函数，无副作用。
 */

let chalk = null;
try { chalk = require('chalk'); } catch (e) { chalk = null; }

const KEYWORDS = {
  js: /\b(const|let|var|function|return|if|else|for|while|class|new|await|async|import|export|from|default|try|catch|finally|throw|typeof|instanceof|switch|case|break|continue|do|in|of|this|super|extends|static|yield|null|undefined|true|false)\b/g,
  ts: /\b(const|let|var|function|return|if|else|for|while|class|new|await|async|import|export|from|default|try|catch|finally|throw|typeof|instanceof|switch|case|break|continue|do|in|of|this|super|extends|static|yield|null|undefined|true|false|interface|type|enum|implements|public|private|protected|readonly|as)\b/g,
  py: /\b(def|class|return|if|elif|else|for|while|import|from|as|with|try|except|finally|raise|lambda|yield|None|True|False|and|or|not|in|is|pass|break|continue|async|await)\b/g,
  sh: /\b(if|then|else|fi|for|do|done|while|case|esac|function|echo|export|local|return|exit|cd|set)\b/g,
  go: /\b(func|package|import|return|if|else|for|range|var|const|type|struct|interface|go|defer|chan|map|nil|true|false)\b/g,
  rust: /\b(fn|let|mut|pub|use|mod|struct|enum|impl|trait|return|if|else|match|for|while|loop|in|self|Self|true|false|Ok|Err|Some|None)\b/g,
  json: /\b(true|false|null)\b/g,
  sql: /\b(SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|INDEX|JOIN|LEFT|RIGHT|ON|GROUP|BY|ORDER|LIMIT|AND|OR|NOT|NULL|AS)\b/gi
};
const ALIAS = { javascript: 'js', jsx: 'js', mjs: 'js', cjs: 'js', typescript: 'ts', tsx: 'ts', python: 'py', bash: 'sh', shell: 'sh', zsh: 'sh', golang: 'go', rs: 'rust', jsonc: 'json' };

function normalizeLang(lang) {
  const l = String(lang || '').trim().toLowerCase();
  return ALIAS[l] || l;
}

/** 单行代码高亮：字符串 / 注释 / 数字 / 关键字 / 函数名 */
function highlightLine(line, lang) {
  const s = String(line == null ? '' : line);
  if (!chalk) return s;
  const langKey = normalizeLang(lang);
  // 注释整行
  if (/^\s*(\/\/|#|--|;)/.test(s) && langKey !== 'json') return chalk.gray(s);
  // 用占位符保护字符串，避免关键字规则误伤
  const strings = [];
  let masked = s.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, (m) => { strings.push(m); return `\u0000${strings.length - 1}\u0000`; });
  const kw = KEYWORDS[langKey];
  if (kw) masked = masked.replace(kw, (m) => chalk.magenta(m));
  masked = masked.replace(/\b\d+(\.\d+)?\b/g, (m) => chalk.yellow(m));
  masked = masked.replace(/\b([A-Za-z_$][\w$]*)(?=\s*\()/g, (m) => chalk.cyan(m));
  masked = masked.replace(/\u0000(\d+)\u0000/g, (_, i) => chalk.green(strings[Number(i)] || ''));
  return masked;
}

/** 高亮整段代码，返回着色后的多行字符串 */
function highlightCode(code, lang) {
  return String(code == null ? '' : code).replace(/\r\n/g, '\n').split('\n').map(l => highlightLine(l, lang)).join('\n');
}

/** 渲染 diff 文本（+ 绿 / - 红 / @@ 青） */
function renderDiff(text) {
  return String(text == null ? '' : text).split('\n').map(line => {
    if (!chalk) return line;
    if (line.startsWith('+++') || line.startsWith('---')) return chalk.bold(line);
    if (line.startsWith('@@')) return chalk.cyan(line);
    if (line.startsWith('+')) return chalk.green(line);
    if (line.startsWith('-')) return chalk.red(line);
    return line;
  }).join('\n');
}

/**
 * 渲染 Markdown 文本中的 ``` 代码块（保留其余行原样）。
 * 支持 ```lang 标注；diff 语言自动用 renderDiff。
 */
function renderMarkdown(text) {
  const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inBlock = false, lang = '', buf = [];
  for (const line of lines) {
    const m = /^\s*```\s*([\w+-]*)\s*$/.exec(line);
    if (m) {
      if (!inBlock) { inBlock = true; lang = m[1] || ''; buf = []; }
      else {
        inBlock = false;
        const code = buf.join('\n');
        out.push(lang.toLowerCase() === 'diff' || lang.toLowerCase() === 'patch' ? renderDiff(code) : highlightCode(code, lang));
        lang = ''; buf = [];
      }
      continue;
    }
    if (inBlock) buf.push(line);
    else out.push(line);
  }
  if (inBlock) out.push(highlightCode(buf.join('\n'), lang));
  return out.join('\n');
}

/** OSC 8 终端超链接：点击可在支持的终端中打开文件 */
function fileHyperlink(filePath, label, opts = {}) {
  const p = String(filePath || '').replace(/\\/g, '/');
  const line = opts.line ? `:${opts.line}` : '';
  const url = `file://${p.startsWith('/') ? '' : '/'}${p}${line}`;
  const text = label || (p + line);
  return `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;
}

/** 把文本中的「路径:行号」替换为 OSC 8 可点击链接（仅当 opts.links 不为 false） */
function linkifyPaths(text, opts = {}) {
  if (opts.links === false) return text;
  return String(text == null ? '' : text).replace(/(^|[\s(])((?:\.{0,2}\/)?[\w.-]+\/[\w./-]+\.\w+)(:\d+)?/g, (m, pre, p, ln) => pre + fileHyperlink(p, p + (ln || ''), { line: ln ? ln.slice(1) : undefined }));
}

module.exports = { highlightLine, highlightCode, renderDiff, renderMarkdown, fileHyperlink, linkifyPaths, normalizeLang };
