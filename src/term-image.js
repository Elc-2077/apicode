/**
 * 终端内联图片显示：iTerm2 / Kitty 图形协议原生输出，Sixel 走本机 img2sixel / chafa。
 *
 *   - iTerm2 协议（OSC 1337）：iTerm2、WezTerm、Konsole、VS Code 终端等支持
 *   - Kitty 图形协议（APC G）：kitty、Ghostty、WezTerm 等支持
 *   - Sixel：xterm（sixel）、foot、mlterm、Windows Terminal（较新版本）等支持；需要外部编码器
 *     img2sixel（libsixel）或 chafa
 *
 * 检测：detectImageProtocol(env) → 'iterm' | 'kitty' | 'sixel' | null
 * 用法：displayImage(filePath, { width, height, out }) → { shown, protocol } | renderImage(filePath, opts)
 * 可用 APICODE_INLINE_IMAGES=0 关闭；APICODE_IMAGE_PROTOCOL=iterm|kitty|sixel 强制指定。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function detectImageProtocol(env = process.env, isTTY = true) {
  if (env.APICODE_IMAGE_PROTOCOL) {
    const p = String(env.APICODE_IMAGE_PROTOCOL).toLowerCase();
    if (['iterm', 'kitty', 'sixel'].includes(p)) return p;
  }
  if (env.APICODE_INLINE_IMAGES === '0' || env.APICODE_INLINE_IMAGES === 'false') return null;
  if (env.NO_COLOR && !env.APICODE_IMAGE_PROTOCOL) { /* 仍允许图片，除非显式关闭 */ }
  const term = String(env.TERM || '').toLowerCase();
  const termProgram = String(env.TERM_PROGRAM || '').toLowerCase();
  const lc = String(env.LC_TERMINAL || '').toLowerCase();
  if (env.KITTY_WINDOW_ID || term.includes('kitty') || env.GHOSTTY_RESOURCES_DIR) return 'kitty';
  if (termProgram === 'iterm.app' || lc === 'iterm2' || termProgram === 'wezterm' || termProgram === 'vscode' || env.WT_SESSION) return 'iterm';
  if (term.includes('sixel') || term.includes('foot') || term.includes('mlterm') || termProgram === 'ghostty') return 'sixel';
  return null;
}

/** iTerm2 OSC 1337 内联图片序列 */
function itermImage(filePath, opts = {}) {
  const buf = fs.readFileSync(filePath);
  const b64 = buf.toString('base64');
  const name = Buffer.from(path.basename(filePath)).toString('base64');
  const parts = [`name=${name}`, `size=${buf.length}`, 'inline=1', 'preserveAspectRatio=1'];
  if (opts.width) parts.push(`width=${opts.width}`);
  if (opts.height) parts.push(`height=${opts.height}`);
  return `\x1b]1337;File=${parts.join(';')}:${b64}\x07`;
}

/** Kitty 图形协议（f=100 表示 PNG），按 4096 字节分块 */
function kittyImage(filePath, opts = {}) {
  const buf = fs.readFileSync(filePath);
  const b64 = buf.toString('base64');
  const chunks = [];
  for (let i = 0; i < b64.length; i += 4096) chunks.push(b64.slice(i, i + 4096));
  if (!chunks.length) chunks.push('');
  const out = [];
  for (let i = 0; i < chunks.length; i++) {
    const more = i < chunks.length - 1 ? 1 : 0;
    const ctrl = [`a=T`, `f=100`, `m=${more}`];
    if (i === 0) {
      if (opts.width) ctrl.push(`c=${Math.max(1, Math.floor(Number(opts.width)))}`);
      if (opts.height) ctrl.push(`r=${Math.max(1, Math.floor(Number(opts.height)))}`);
      ctrl.push('q=2');
    }
    out.push(`\x1b_G${ctrl.join(',')};${chunks[i]}\x1b\\`);
  }
  return out.join('');
}

/** 用外部工具生成 sixel 序列（img2sixel 优先，其次 chafa）；不可用返回 null */
function sixelImage(filePath, opts = {}) {
  const width = Number(opts.width) > 0 ? Math.floor(Number(opts.width)) : 0;
  const tryRun = (cmd, args) => {
    try {
      const r = spawnSync(cmd, args, { encoding: 'buffer', timeout: 15000, windowsHide: true });
      if (r && r.status === 0 && r.stdout && r.stdout.length) return r.stdout.toString('utf8');
    } catch (e) { /* ignore */ }
    return null;
  };
  let s = tryRun('img2sixel', width ? ['-w', String(width), filePath] : [filePath]);
  if (s) return s;
  s = tryRun('chafa', ['-f', 'sixel', '--size', `${width || 80}x${Math.floor(Number(opts.height)) || 40}`, filePath]);
  return s || null;
}

/** 生成指定协议的转义序列；不支持时返回 null */
function renderImage(filePath, opts = {}) {
  const abs = path.resolve(String(filePath || ''));
  if (!fs.existsSync(abs)) return null;
  const protocol = opts.protocol || detectImageProtocol(opts.env || process.env, opts.isTTY !== false);
  if (!protocol) return null;
  try {
    if (protocol === 'iterm') return { protocol, data: itermImage(abs, opts) };
    if (protocol === 'kitty') return { protocol, data: kittyImage(abs, opts) };
    if (protocol === 'sixel') { const d = sixelImage(abs, opts); return d ? { protocol, data: d } : null; }
  } catch (e) { return null; }
  return null;
}

/**
 * 在终端输出内联图片（非 TTY 或协议不支持时不输出）。
 * @returns {{shown:boolean, protocol:string|null}}
 */
function displayImage(filePath, opts = {}) {
  const out = opts.out || process.stdout;
  if (!out || typeof out.write !== 'function') return { shown: false, protocol: null };
  if (opts.isTTY === false || (opts.isTTY === undefined && out.isTTY === false)) return { shown: false, protocol: null };
  const r = renderImage(filePath, opts);
  if (!r) return { shown: false, protocol: null };
  try { out.write('\n' + r.data + '\n'); } catch (e) { return { shown: false, protocol: null }; }
  return { shown: true, protocol: r.protocol };
}

module.exports = { detectImageProtocol, itermImage, kittyImage, sixelImage, renderImage, displayImage };
