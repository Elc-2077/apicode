/**
 * 开屏动画（lusion.co 风格：近黑底、大字彩色流水灯字标、缓入缓出的位移与淡入淡出）
 *
 * 与旧 splash.js（15 秒圆环扫描 + 长按确认 + 语音）不同，这里是一段 2 秒左右的轻量开屏：
 *   - 在**备用屏**里播放（ESC[?1049h），不往主屏 / 对话记录里写任何一帧
 *   - 大字 APICODE 流水灯字标：从下方缓动升起 + 淡入，色带持续横向流动
 *   - 字标下方一条强调色细线从中心向两侧展开，随后淡入「AI 对话 CLI · vX.Y.Z」
 *   - 结尾整体淡出后归还主屏；任意键可立即跳过，Ctrl+C 退出
 *
 * 画面是「时间 t → 行数组」的纯函数 renderSplash(t, W, H, o)，播放器只负责时钟与终端开关。
 * 非 TTY / --no-anim / APICODE_NO_ANIM=1 / APICODE_NO_SPLASH=1 / 终端过小 → 不播放。
 * 时长：--splash-duration <秒> > APICODE_SPLASH_DURATION > 默认 2.0s。
 */

const ansi = require('./tui/ansi');
const wordmark = require('./wordmark');

const BG = '#0b0c10';
const ACCENT = '#ff6a2b';
const DIM = '#7a8394';
const FAINT = '#4a5263';
const DUR_DEFAULT = 2.0;
const MIN_W = 80;
const MIN_H = 24;
const FPS = 30;

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const easeOutCubic = (x) => 1 - Math.pow(1 - clamp01(x), 3);
const easeOutExpo = (x) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp01(x)));
const easeInOutCubic = (x) => {
  x = clamp01(x);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};

/** 是否允许播放开屏动画（非 TTY / 显式关闭 → false） */
function animAllowed() {
  if (process.env.APICODE_NO_ANIM === '1' || process.env.APICODE_NO_SPLASH === '1') return false;
  const argv = process.argv.slice(2);
  if (argv.includes('--no-anim') || argv.includes('--no-animation') || argv.includes('--no-splash')) return false;
  return true;
}

/** 解析开屏时长（秒）：显式参数 > --splash-duration > APICODE_SPLASH_DURATION > 默认 2.0 */
function resolveDuration(opts = {}) {
  const ok = (n) => Number.isFinite(n) && n >= 0.3 && n <= 15;
  if (ok(Number(opts.duration))) return Number(opts.duration);
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--splash-duration' && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      if (ok(n)) return n;
    } else if (argv[i].startsWith('--splash-duration=')) {
      const n = Number(argv[i].split('=')[1]);
      if (ok(n)) return n;
    }
  }
  const env = Number(process.env.APICODE_SPLASH_DURATION);
  if (ok(env)) return env;
  return DUR_DEFAULT;
}

/** 行渲染：分段 → 恰好 W 列、带背景色的一行（颜色等级 0 时输出纯文本） */
function paintRow(segs, W, bg) {
  if (ansi.colorLevel() <= 0) {
    let s = '';
    for (const x of segs) if (x && x.t) s += x.t;
    s = ansi.clipPlain(s, W).text;
    return s + ' '.repeat(Math.max(0, W - ansi.visWidth(s)));
  }
  let out = ansi.bgSeq(bg);
  let used = 0;
  for (const x of segs) {
    if (!x || !x.t) continue;
    const remain = W - used;
    if (remain <= 0) break;
    const t = ansi.visWidth(x.t) > remain ? ansi.clipAnsi(x.t, remain) : x.t;
    if (x.fg) {
      out += ansi.RESET + ansi.bgSeq(x.bg || bg) + ansi.fgSeq(x.fg) + (x.bold ? '\x1b[1m' : '') + t;
    } else {
      out += t;
    }
    used += ansi.visWidth(t);
  }
  if (used < W) out += ' '.repeat(W - used);
  out += ansi.RESET;
  return out;
}

function padSegs(segs, W) {
  const w = wordmark.segsTextWidth(segs);
  const left = Math.max(0, Math.floor((W - w) / 2));
  const right = Math.max(0, W - w - left);
  return (left ? [{ t: ' '.repeat(left) }] : []).concat(segs, right ? [{ t: ' '.repeat(right) }] : []);
}

/**
 * 开屏动画纯函数：返回 H 行、每行恰好 W 列的 ANSI 字符串数组。
 * @param {number} t 秒（0..duration）
 * @param {number} W 列
 * @param {number} H 行
 * @param {{duration?:number, version?:string}} [o]
 * @returns {string[]}
 */
function renderSplash(t, W, H, o = {}) {
  W = Math.max(1, W | 0);
  H = Math.max(1, H | 0);
  const dur = resolveDuration({ duration: o.duration });
  const time = Math.max(0, Math.min(dur, Number(t) || 0));
  const bg = o.bg || BG;
  const rows = new Array(H).fill(null).map(() => paintRow([{ t: ' '.repeat(W) }], W, bg));

  // 结尾淡出
  const fadeOut = 1 - easeInOutCubic(clamp01((time - (dur - 0.42)) / 0.42));
  const fadeIn = easeOutCubic(clamp01(time / 0.5));
  const alpha = fadeIn * fadeOut;
  if (alpha <= 0.01) return rows;

  const big = wordmark.bigFits(W, 'APICODE') && H >= 12;
  const version = o.version ? String(o.version) : '';

  // 字标：从下方缓动升起（easeOutExpo），流水灯色带随时间流动。
  // 大字用半行分辨率升起（▀/▄ 双色半块），比整行跳动顺滑一倍。
  const riseF = (1 - easeOutExpo(clamp01(time / 0.6))) * 4;
  const markH = big ? wordmark.BIG_H : 1;
  const blockH = markH + 4; // 字标 + 细线 + 标语
  const centerTop = Math.max(0, Math.floor((H - blockH) / 2));
  let top;
  if (big) {
    const half = wordmark.bigHalfSegRows('APICODE', {
      top: Math.round((centerTop + riseF) * 2) / 2, t: time, animate: true, fade: alpha, bg, accent: ACCENT
    });
    for (let r = 0; r < half.rows.length; r++) {
      const y = half.start + r;
      if (y < 0 || y >= H) continue;
      rows[y] = paintRow(padSegs(half.rows[r], W), W, bg);
    }
    top = centerTop + Math.round(riseF);
  } else {
    const markRows = [wordmark.flowSegs('APICODE', { t: time, animate: true, fade: alpha, bg, bold: true, span: 9, speed: 0.8 })];
    top = centerTop + Math.round(riseF);
    for (let r = 0; r < 1; r++) {
      const y = top + r;
      if (y < 0 || y >= H) continue;
      rows[y] = paintRow(padSegs(markRows[r], W), W, bg);
    }
  }

  // 强调色细线：从中心向两侧展开
  const lineP = easeOutExpo(clamp01((time - 0.22) / 0.55));
  const lineW = Math.round(lineP * Math.min(44, Math.max(8, W - 12)));
  if (lineW > 0 && fadeOut > 0.02) {
    const lc = ansi.mixHex(bg, ACCENT, 0.85 * fadeOut);
    const y = top + markH + 1;
    if (y >= 0 && y < H) {
      rows[y] = paintRow(padSegs([{ t: '─'.repeat(lineW), fg: lc }], W), W, bg);
    }
  }

  // 标语：AI 对话 CLI · 版本（淡入）
  const tagA = easeOutCubic(clamp01((time - 0.42) / 0.45)) * fadeOut;
  if (tagA > 0.02) {
    const y = top + markH + 2;
    if (y >= 0 && y < H) {
      const segs = [{ t: 'AI 对话 CLI', fg: ansi.mixHex(bg, DIM, tagA) }];
      if (version) segs.push({ t: '  ·  ', fg: ansi.mixHex(bg, FAINT, tagA) }, { t: 'v' + version, fg: ansi.mixHex(bg, ACCENT, tagA) });
      rows[y] = paintRow(padSegs(segs, W), W, bg);
    }
  }
  return rows;
}

/**
 * 播放开屏动画（Promise）。不满足条件时直接 resolve(false)。
 * @param {{version?:string, out?:object, inp?:object, duration?:number, fps?:number}} [opts]
 * @returns {Promise<boolean>} 是否实际播放了动画
 */
function playSplash(opts = {}) {
  const out = opts.out || process.stdout;
  const inp = opts.inp || process.stdin;
  const dur = resolveDuration(opts);
  const cols = Number(out.columns) || 0;
  const rowsN = Number(out.rows) || 0;
  if (!out.isTTY || !animAllowed() || ansi.colorLevel() <= 0 || cols < MIN_W || rowsN < MIN_H) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let W = cols, H = rowsN;
    let done = false, timer = null, startedAt = Date.now(), skip = false, lastRows = null;
    const write = (s) => { try { out.write(s); } catch (e) { /* 输出流已关闭 */ } };
    const cleanup = () => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      try { inp.removeListener('data', onKey); } catch (e) { /* ignore */ }
      try { if (inp.isTTY && typeof inp.setRawMode === 'function') inp.setRawMode(false); } catch (e) { /* ignore */ }
      try { inp.pause && inp.pause(); } catch (e) { /* ignore */ }
      process.removeListener('exit', cleanup);
      write('\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l');
    };
    const finish = () => { cleanup(); resolve(true); };
    const onKey = (buf) => {
      const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
      if (s.includes('\x03')) { cleanup(); process.exit(130); }
      skip = true;
    };
    const frame = () => {
      if (done) return;
      if (out.columns !== W || out.rows !== H) { W = out.columns; H = out.rows; lastRows = null; }
      const elapsed = (Date.now() - startedAt) / 1000;
      if (skip || elapsed >= dur) return finish();
      let rows;
      try { rows = renderSplash(elapsed, W, H, { duration: dur, version: opts.version }); }
      catch (e) { return finish(); }
      if (rows.length !== H) return finish();
      let buf = '';
      if (!lastRows || lastRows.length !== H) buf += '\x1b[0m\x1b[2J';
      for (let r = 0; r < H; r++) {
        if (lastRows && lastRows[r] === rows[r]) continue;
        // 每行恰好 W 列、自带完整底色，直接覆盖即可；不再先擦成空白再重画（那会在终端里闪一下）
        const needErase = ansi.visWidth(rows[r]) < W ? '\x1b[2K' : '';
        buf += `\x1b[${r + 1};1H${needErase}${rows[r]}`;
      }
      // 同步输出：整帧多行改动合并为一次刷新
      if (buf) write(ansi.SYNC_ON + buf + ansi.SYNC_OFF);
      lastRows = rows;
    };
    write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[0m\x1b[2J');
    process.on('exit', cleanup);
    try {
      if (inp.isTTY && typeof inp.setRawMode === 'function') inp.setRawMode(true);
      if (typeof inp.resume === 'function') inp.resume();
      inp.on('data', onKey);
    } catch (e) { /* ignore */ }
    timer = setInterval(frame, Math.round(1000 / (opts.fps || FPS)));
    if (timer && timer.unref) timer.unref();
    frame();
  });
}

module.exports = {
  BG, ACCENT, DUR_DEFAULT, MIN_W, MIN_H,
  animAllowed,
  resolveDuration,
  renderSplash,
  playSplash
};
