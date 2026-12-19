/**
 * APICode 启动适配层
 *
 * `bootScreen(opts)` 在 TTY + 动画开启 + 终端 ≥ 80×24 时播放 `src/splash-intro.js` 的
 * lusion 风格开屏动画（备用屏内播放，不写入主屏 / 对话记录）；不满足条件时降级成
 * 一行纯文本 `APICode v<版本> · AI 对话 CLI`。
 *
 * 本文件的其余职责（`src/ui-fx.js`、`src/repl-dock-ui.js` 与 `test-render.js` 依赖）：
 *   - 宽度工具：glyphWidth / clipG / clipLine / padTo / padLeftTo / centerIn
 *   - 唯一开关：shouldAnimate()（非 TTY / `--no-anim` / `APICODE_NO_ANIM=1`）
 *   - 语义色 colors（保持原值，供旧调用方使用）
 */

const { charWidth } = require('./term-width');

// ─────────────────────────── 宽度：精确表 ───────────────────────────

/**
 * 界面与 ui-fx 共用的字形宽度。
 *
 * 不用 term-width.dispWidth 的原因：dispWidth 是「保守」测量，把 0x2500–0x27BF 的
 * 制表符 / 方块 / 几何符（─ │ █ ░ ▸ ✔）一律算 2 列。对面板是对的（宁可估宽），
 * 对装饰画是致命的 —— 80 列终端下 51 列的框会被误判成 102 列而「放不下」。
 * 这里按真实渲染给 1 列；CJK / emoji 仍交给 charWidth（那是真 2 列）。
 *
 * 另有一处修正：控制字符（\n \r \t）不占列。charWidth 会把 \n 判成 1 列，
 * 于是「整行含换行」的量宽会多出 1，裁剪时把换行符一并吃掉 —— 多行挤成一行。
 */
function glyphWidth(s) {
  let w = 0;
  for (const ch of String(s || '')) {
    // 空串：全角字符在屏幕缓冲里的“第二格”占位符，不占列
    // （charWidth(undefined) 会回退成 1，整行会被多算 —— 中文越多偏差越大）
    if (!ch) continue;
    const cp = ch.codePointAt(0);
    if (cp === 0x0A || cp === 0x0D || cp === 0x09) continue;   // 换行/回车/制表：不占列
    // 制表符 / 方块元素 / 几何图形 / 装饰符：主流终端真实渲染为 1 列
    if (cp >= 0x2500 && cp <= 0x27BF) { w += 1; continue; }
    if (cp >= 0x2B00 && cp <= 0x2BFF) { w += 1; continue; }
    // 通用标点（— – ‥ ‘ ’ 等）：终端按 1 列渲染，但 term-width 把 U+2014 判成 2 列
    if (cp >= 0x2010 && cp <= 0x2027) { w += 1; continue; }
    // 0x1F300+ 是 emoji，真占 2 列，交给 charWidth 统一处理
    w += charWidth(cp);
  }
  return w;
}

/** 去掉 ANSI 转义序列，只为量宽度 */
function plainOf(s) {
  return String(s || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/** 按精确列宽裁剪（不是字符数），省略号按 1 列计入预算；只裁内容，不含换行 */
function clipG(s, cols) {
  s = String(s || '');
  if (cols <= 0) return '';
  if (glyphWidth(plainOf(s)) <= cols) return s;

  let w = 0;
  let out = '';
  for (const ch of s) {
    const cw = glyphWidth(ch);
    if (w + cw > cols - 1) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

/**
 * 裁剪一行（可带一个尾部换行）。换行符不参与列宽、也绝不会被裁掉 ——
 * clipG 直接把整串（含 \n）裁剪时，换行会被算作 1 列并可能被吃掉，
 * 多行因此挤成一行。所有「整行输出」一律走这里。
 */
function clipLine(s, cols) {
  s = String(s || '');
  if (s.endsWith('\n')) return clipG(s.slice(0, -1), cols) + '\n';
  return clipG(s, cols);
}

/** 按精确列宽右侧补空格（不能用 padEnd：CJK 占 2 列） */
function padTo(s, cols) {
  const w = glyphWidth(plainOf(s));
  return s + ' '.repeat(Math.max(0, cols - w));
}

/** 按精确列宽左侧补空格（居中/右对齐用） */
function padLeftTo(s, cols) {
  const w = glyphWidth(plainOf(s));
  return ' '.repeat(Math.max(0, cols - w)) + s;
}

/** 按精确列宽居中：返回「左补白 + s」 */
function centerIn(s, cols) {
  const w = glyphWidth(plainOf(s));
  return ' '.repeat(Math.max(0, Math.floor((cols - w) / 2))) + s;
}

// ─────────────────────────── 调色板（对外契约）───────────────────────────

/** 对外共享的语义色（保持原值，兼容旧调用方） */
const C = {
  frame: (s) => `\x1b[38;5;51m${s}\x1b[0m`,   // 亮青 —— 边框、标题
  dim: (s) => `\x1b[38;5;30m${s}\x1b[0m`,     // 暗青 —— 分隔线
  ok: (s) => `\x1b[38;5;49m${s}\x1b[0m`,      // 青绿 —— 自检通过
  warm: (s) => `\x1b[38;5;209m${s}\x1b[0m`,   // 橙 —— 数值、进度条
  text: (s) => `\x1b[38;5;252m${s}\x1b[0m`,   // 近白 —— 正文
  ghost: (s) => `\x1b[38;5;240m${s}\x1b[0m`   // 灰 —— 次要信息
};

// ─────────────────────────── 启动 ───────────────────────────

/** 是否应该播放界面动画：非 TTY / 显式跳过 → false */
function shouldAnimate() {
  if (process.env.APICODE_NO_ANIM === '1') return false;
  const argv = process.argv.slice(2);
  if (argv.includes('--no-anim') || argv.includes('--no-animation')) return false;
  if (!process.stdout.isTTY) return false;
  return true;
}

/**
 * 开屏：TTY 且允许动画时播放 lusion 风格开屏动画（备用屏，约 2 秒，任意键跳过），
 * 否则降级成一行纯文本启动标识。保留函数签名（opts.version / opts.out）兼容旧调用方。
 */
async function bootScreen(opts = {}) {
  const version = opts.version || '0.0.0';
  const out = opts.out || process.stdout;
  const cols = Number(out.columns) || 0;
  const rows = Number(out.rows) || 0;
  if (out.isTTY && shouldAnimate() && cols >= 80 && rows >= 24) {
    try {
      const played = await require('./splash-intro').playSplash({ version, out, inp: opts.inp });
      if (played) {
        // 版本更新后：开屏动画结束紧接着播放「更新内容」页（每个版本只展示一次）
        try { await require('./whats-new').maybePlay({ version, out, inp: opts.inp }); } catch (e) { /* 观感层异常忽略 */ }
        return;
      }
    } catch (e) { /* 纯观感层：异常静默降级 */ }
  }
  out.write('APICode v' + version + ' · AI 对话 CLI\n');
}

/** 兼容旧导出：不再播放动画，等同于 bootScreen */
async function playBootAnimation(opts = {}) {
  return bootScreen(opts);
}

module.exports = {
  // 启动
  bootScreen,
  playBootAnimation,
  shouldAnimate,
  // 宽度工具（ui-fx / test-render 依赖）
  glyphWidth,
  plainOf,
  clipG,
  clipLine,
  padTo,
  padLeftTo,
  centerIn,
  // 颜色契约
  colors: C
};
