/**
 * 固定底部输入框 REPL 的纯渲染层（不碰终端、不读写 stdio）
 *
 * renderFrame(st) 接收一份完整的状态快照，返回：
 *   { rows: string[], hits: Hit[] }
 *   - rows：长度为 H 的终端行文本（每行都带背景色并补齐到 W 列，可直接整行覆盖）
 *   - hits：可点击区域的 1-based 矩形 { x1, y1, x2, y2, kind, payload }，
 *           控制器拿它做鼠标命中测试（输入框定位光标 / 面板条目 / 状态栏按钮 / 确认按钮）
 *
 * 画面分区（从上到下）：
 *   0 .. dockTop-1     对话正文视口（可滚动；面板/确认卡片浮在它底部）
 *   dockTop            输入框上边框（apicode 字标 + 缓慢扫光）
 *   dockTop+1          输入行（> 提示符 + 文本 + 光标块）
 *   dockTop+2          输入框下边框
 *   dockTop+3          会话统计条（固定显示本次会话的 token / 费用，灰色高亮）
 *   dockTop+4 (=H-1)   状态栏（可点击：model / style / help / clear，右侧是忙碌动画或滚动提示）
 *
 * 动效全部是「时间 → 画面」的纯函数，st.animate=false 时输出静态终态
 * （APICODE_NO_ANIM / --no-anim / 非 TTY 走降级路径，不空转定时器）。
 */

const {
  RESET, stripAnsi, visWidth, clipPlain, clipAnsi, bgSeq, fgSeq, mixHex, styleText, colorLevel
} = require('./ansi');
const { inputView } = require('./input-model');
const wordmark = require('../wordmark');

// ─────────────────────────── 调色板（lusion 风格：深黑底 + 橙 / 青高对比） ───────────────────────────

const PAL = {
  bg: '#0b0c10',
  panel: '#11131a',
  panelAlt: '#0e1016',
  inputBg: '#0f1118',
  bar: '#0a0b0f',
  chip: '#161923',
  border: '#2a3040',
  borderDim: '#1c212c',
  text: '#e9e7e2',
  dim: '#7a8394',
  faint: '#4a5263',
  accent: '#ff6a2b',
  accent2: '#ffb347',
  cyan: '#5ce1e6',
  magenta: '#c05cff',
  green: '#3ddc97',
  red: '#ff4d5e',
  yellow: '#ffd166',
  dark: '#0b0c10'
};

const DOCK_H = 5;           // 上边框 / 输入行 / 下边框 / 会话统计条 / 状态栏
const FIELD_LEFT = 5;       // 输入框文本区起始列（1-based）：│ 空格 > 空格 ……
const FIELD_RIGHT_PAD = 2;  // 文本区右侧固定占位：空格 + │
const MAX_PANEL_BODY = 8;
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// ─────────────────────────── 缓动 ───────────────────────────

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const easeOutCubic = (x) => 1 - Math.pow(1 - clamp01(x), 3);
const easeInOutCubic = (x) => {
  x = clamp01(x);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};
const easeOutExpo = (x) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp01(x)));

/** 面板最多可见的正文行数（不含提示行），随终端高度收敛 */
function panelBodyRows(termHeight) {
  const h = termHeight || 24;
  return Math.max(2, Math.min(MAX_PANEL_BODY, h - DOCK_H - 4));
}

// ─────────────────────────── 行绘制基础 ───────────────────────────

/**
 * 把一组带样式的片段拼成恰好 cols 列宽的一行（多余补背景色空格，超出按列裁剪）。
 * seg: { t, fg?, bg?, bold?, dim? }
 */
function plainFill(text, cols, bg) {
  void bg;
  let s = stripAnsi(String(text || ''));
  if (visWidth(s) > cols) s = clipPlain(s, cols).text;
  return s + ' '.repeat(Math.max(0, cols - visWidth(s)));
}

function paint(segs, cols, baseBg) {
  cols = Math.max(0, cols | 0);
  if (colorLevel() <= 0) {
    let all = '';
    for (const seg of segs) if (seg && seg.t) all += String(seg.t);
    return plainFill(all, cols, baseBg);
  }
  let out = bgSeq(baseBg);
  let used = 0;
  for (const seg of segs) {
    if (!seg || !seg.t) continue;
    const remain = cols - used;
    if (remain <= 0) break;
    // 片段里可能已经嵌了 ANSI（如边框扫光的逐字着色），必须按可见列裁剪
    const raw = String(seg.t);
    const clipped = visWidth(raw) > remain ? clipAnsi(raw, remain) : raw;
    const cw = visWidth(clipped);
    if (!cw) continue;
    let pre = RESET + bgSeq(seg.bg || baseBg);
    if (seg.fg) pre += fgSeq(seg.fg);
    if (seg.bold) pre += '\x1b[1m';
    if (seg.dim) pre += '\x1b[2m';
    out += pre + clipped;
    used += cw;
  }
  if (used < cols) out += RESET + bgSeq(baseBg) + ' '.repeat(cols - used);
  out += RESET;
  return out;
}

function blankRow(cols, bg) {
  if (colorLevel() <= 0) return ' '.repeat(Math.max(0, cols));
  return bgSeq(bg) + ' '.repeat(Math.max(0, cols)) + RESET;
}

/** 正文行：保留它自己的 chalk 颜色，补上全局深色背景和右侧填充 */
function paintTranscript(line, cols, bg) {
  if (colorLevel() <= 0) return plainFill(line, cols, bg);
  const clipped = clipAnsi(line, cols);
  const w = visWidth(clipped);
  let out = bgSeq(bg) + clipped;
  if (w < cols) out += RESET + bgSeq(bg) + ' '.repeat(cols - w);
  return out + RESET;
}

/** 从片段列表里求总显示宽 */
function segsWidth(segs) {
  let w = 0;
  for (const s of segs) if (s && s.t) w += visWidth(s.t);
  return w;
}

// ─────────────────────────── 输入框 ───────────────────────────

function drawTopBorder(W, st, t) {
  const busy = !!st.busy;
  const act = clamp01(st.activity || 0);
  const edge = mixHex(PAL.border, PAL.accent, act * 0.55);
  const title = 'APICODE';
  const segs = [{ t: '╭─ ', fg: edge }];
  const sweepColor = busy ? PAL.cyan : PAL.accent2;

  // 字标（流水灯）：橙色竖块标记 + 逐字流动的彩色 APICODE（纯文本仍是 ▌APICODE）
  const pulse = st.animate ? 0.5 + 0.5 * Math.sin(t * 1.9) : 0.5;
  const markColor = mixHex(PAL.accent, sweepColor, busy ? 0.3 + 0.4 * pulse : 0.15 * pulse);
  segs.push({ t: '▌', fg: markColor, bold: true });
  const titleSegs = wordmark.flowSegs(title, { t, animate: st.animate, bold: true, span: 12, speed: 0.9 });
  for (const s of titleSegs) segs.push(s);
  segs.push({ t: ' ', fg: edge });

  // 边框填充线：一道柔光沿上边框来回扫（三角波折返，端点是缓入缓出而非瞬移）
  const titleCols = 1 + title.length;   // 竖块 + 字标
  const fillW = Math.max(0, W - 3 - titleCols - 1 - 1);
  let fill = '';
  if (fillW > 0) {
    let p = -999;
    if (st.animate) {
      const speed = busy ? 30 : 11;
      const span = W + 30;
      const raw = ((t * speed) % (2 * span));
      p = raw <= span ? raw - 15 : (2 * span - raw) - 15;
    }
    for (let c = 0; c < fillW; c++) {
      const col = 4 + titleCols + 1 + c;
      let colHex = PAL.borderDim;
      if (p > -900) {
        const d = Math.abs(col - p);
        const k = Math.max(0, 1 - d / 10);
        if (k > 0.01) colHex = mixHex(PAL.borderDim, sweepColor, k * k * 0.9);
      }
      fill += fgSeq(colHex) + '─';
    }
    fill += RESET;
  }
  segs.push({ t: fill });
  segs.push({ t: '╮', fg: edge });
  return paint(segs, W, PAL.bg);
}

function drawBottomBorder(W, st) {
  const act = clamp01(st.activity || 0);
  const edge = mixHex(PAL.border, PAL.accent, act * 0.55);
  const mid = mixHex(PAL.borderDim, PAL.accent, act * 0.28);
  const fillW = Math.max(0, W - 2);
  if (colorLevel() <= 0) return '╰' + '─'.repeat(fillW) + '╯';
  return bgSeq(PAL.bg) + fgSeq(edge) + '╰' + fgSeq(mid) + '─'.repeat(fillW) + fgSeq(edge) + '╯' + RESET;
}

function drawInputRow(W, st, t) {
  const fieldW = Math.max(4, W - FIELD_LEFT - FIELD_RIGHT_PAD);
  const act = clamp01(st.activity || 0);
  const edge = mixHex(PAL.border, PAL.accent, act * 0.55);
  const segs = [
    { t: '│', fg: edge, bg: PAL.inputBg },
    { t: ' ', bg: PAL.inputBg }
  ];

  if (st.busy && !st.busyInput) {
    const fi = Math.floor(t * 14) % SPINNER.length;
    const sp = st.animate ? SPINNER[fi] : SPINNER[0];
    segs.push({ t: sp, fg: PAL.cyan, bg: PAL.inputBg, bold: true });
    const label = (st.busy.label || '处理中') + ' ' + (st.busy.elapsed || '0.0') + 's  ·  Esc 中断';
    segs.push({ t: ' ', bg: PAL.inputBg });
    segs.push({ t: label, fg: PAL.dim, bg: PAL.inputBg, dim: true });
    segs.push({ t: ' '.repeat(fieldW), bg: PAL.inputBg });
  } else {
    const inp = st.input || { text: '', caret: 0, scrollCol: 0 };
    const vim = inp.vimMode === 'normal';
    segs.push({ t: vim ? 'N' : '>', fg: vim ? PAL.green : (act > 0.25 ? PAL.accent : PAL.accent2), bg: PAL.inputBg, bold: true });
    segs.push({ t: ' ', bg: PAL.inputBg });

    const text = inp.text || '';
    const view = inputView(text, inp.caret || 0, fieldW, inp.scrollCol || 0);
    const showCaret = st.caretVisible !== false;

    if (text === '' && st.placeholder) {
      if (showCaret) segs.push({ t: ' ', bg: PAL.accent, fg: PAL.dark });
      segs.push({ t: ' ', bg: PAL.inputBg });
      segs.push({ t: st.placeholder, fg: PAL.faint, bg: PAL.inputBg });
    } else {
      if (view.before) segs.push({ t: view.before, fg: PAL.text, bg: PAL.inputBg });
      if (view.at) {
        if (showCaret) segs.push({ t: view.at, fg: PAL.dark, bg: PAL.accent, bold: true });
        else segs.push({ t: view.at, fg: PAL.text, bg: PAL.inputBg });
      } else if (showCaret) {
        segs.push({ t: ' ', bg: PAL.accent });
      }
      if (view.after) segs.push({ t: view.after, fg: PAL.text, bg: PAL.inputBg });
    }
  }
  segs.push({ t: ' ', bg: PAL.inputBg });
  segs.push({ t: '│', fg: edge, bg: PAL.inputBg });
  return paint(segs, W, PAL.bg);
}

// ─────────────────────────── 状态栏（可点击 chips） ───────────────────────────

function statusChips(st) {
  const s = st.status || {};
  const model = String(s.model || '').length > 26 ? String(s.model).slice(0, 25) + '…' : String(s.model || '');
  const chips = [
    { id: 'model', action: '/model', label: ` model: ${model} ` },
    { id: 'style', action: '/style', label: ` style: ${s.styleName || 'Code'} ` }
  ];
  if (s.reasoning && s.reasoning !== 'off') {
    chips.push({ id: 'think', action: '/think', label: ` think: ${s.reasoning} ` });
  }
  if (s.mode && s.mode !== 'default') {
    chips.push({ id: 'mode', action: '/mod', label: ` mode: ${s.mode} ` });
  }
  chips.push(
    { id: 'help', action: '/help', label: ' help ' },
    { id: 'clear', action: '/clear', label: ' clear ' }
  );
  return chips;
}

function drawStatusRow(W, st, hits, t) {
  const y = st.H; // 1-based 最后一行
  const s = st.status || {};
  const hov = st.chipsHover || {};
  const segs = [];
  let col = 1; // 1-based
  for (const chip of statusChips(st)) {
    const cw = visWidth(chip.label);
    if (col + cw - 1 > W) break;   // 窄终端：放不下的 chip 不画，也不记命中区
    const h = clamp01(hov[chip.id] || 0);
    const bg = mixHex(PAL.chip, PAL.accent, h * 0.85);
    const fg = h > 0.45 ? PAL.dark : mixHex('#9aa3b2', PAL.dark, h);
    segs.push({ t: chip.label, fg, bg, bold: h > 0.45 });
    hits.push({ x1: col, y1: y, x2: col + cw - 1, y2: y, kind: 'chip', payload: chip.id });
    col += cw;
    segs.push({ t: ' ', fg: PAL.dim, bg: PAL.bar });
    col += 1;
  }
  // 右侧信息：忙碌动画 / 滚动提示 / 默认按键提示。宽度不够逐级降级（先丢修饰，再丢文案）
  const sp = st.animate ? SPINNER[Math.floor(t * 14) % SPINNER.length] : SPINNER[0];
  let candidates;
  let rightFg = PAL.faint;
  if (st.busy) {
    const label = st.busy.label || '处理中';
    const el = st.busy.elapsed || '0.0';
    candidates = [
      `${sp} ${label} ${el}s · Esc 中断`,
      `${sp} ${label} ${el}s`,
      `${sp} Esc 中断`,
      sp
    ];
    rightFg = PAL.cyan;
  } else if ((st.scroll || 0) > 0) {
    candidates = [`↑ ${st.scroll} 行 · PgDn 回到底部`, `↑ ${st.scroll} 行`, `↑${st.scroll}`];
    rightFg = PAL.accent2;
  } else {
    candidates = ['Enter 发送 · 输入 / 命令 · PgUp 滚动 · 鼠标可点', 'Enter 发送 · / 命令'];
  }
  // col 是下一个可用列（1-based），可用宽度 = W - col + 1
  const avail = W - col + 1;
  // 会话统计已固定在上一行（drawStatsRow），这里只放最高优先级的右侧提示
  const rightTxt = candidates.find((c) => visWidth(c) <= avail) || null;
  if (rightTxt) {
    const rw = visWidth(rightTxt);
    const gap = W - col + 1 - rw;
    if (gap >= 0) {
      if (gap > 0) segs.push({ t: ' '.repeat(gap), bg: PAL.bar });
      segs.push({ t: rightTxt, fg: rightFg, bg: PAL.bar });
    }
  }
  return paint(segs, W, PAL.bar);
}

// ─────────────────────────── 会话统计条（固定在输入框下方） ───────────────────────────

/**
 * 固定底部统计条：灰色显示本次会话的 token 与费用，橙色显示新版本。
 * 不再写入对话正文，也不会随对话滚动；切换会话 / /clear 后归零。
 */
function drawStatsRow(W, st) {
  const s = st.status || {};
  const tok = s.sessionTokens || '0';
  const cost = s.sessionCost || '0.0000';
  const variants = [
    ` 会话: ${tok} tokens ($${cost}) `,
    ` 会话: ${tok} tokens `,
    ` tok ${tok} ($${cost}) `
  ];
  if (s.update) {
    const { version, status } = s.update;
    const label = status === 'installed' ? `v${version} 已安装 · 重启生效`
      : status === 'installing' ? `正在更新至 v${version}`
      : status === 'failed' ? `v${version} 自动安装失败 · /update`
      : status === 'deferred' ? `新版本 v${version} · 空闲时自动更新`
      : `新版本 v${version} · /update`;
    const short = status === 'installed' ? `v${version} 待重启`
      : status === 'failed' ? `v${version} 安装失败`
      : status === 'installing' ? `更新中 v${version}` : `新版本 v${version}`;
    const compact = ` 会话: ${tok} `;
    const formats = [[variants[0], label], [variants[0], short], [variants[1], label], [variants[1], short],
      [compact, short], [compact, 'v' + version], ['', short], ['', 'v' + version]];
    const [stats, notice] = formats.find(([left, right]) => visWidth(left + right) <= W) || ['', '新版本'];
    return paint([{ t: stats, fg: PAL.dim }, { t: notice, fg: PAL.accent, bold: true }], W, PAL.bar);
  }
  let text = variants[variants.length - 1];
  for (const v of variants) { if (visWidth(v) <= W) { text = v; break; } }
  if (visWidth(text) > W) text = clipPlain(text, W).text;
  const chipW = visWidth(text);
  const segs = [{ t: text, fg: PAL.dim, bg: PAL.bar }];
  if (chipW < W) segs.push({ t: ' '.repeat(W - chipW), bg: PAL.bar });
  return paint(segs, W, PAL.bar);
}

// ─────────────────────────── 候选面板（浮在输入框上方） ───────────────────────────

function panelHintText(p, drawnBody) {
  const items = p.items || [];
  const n = items.length;
  const sel = Math.max(0, p.sel || 0);
  const win = p.win || 0;
  const stop = Math.min(n, win + drawnBody);
  const q = p.query || '';
  const pos = n ? `第 ${Math.min(sel + 1, n)}/${n} 项` : '无匹配';
  const winPos = n > drawnBody ? ` · 窗口 ${win + 1}-${stop}` : '';
  const isPick = typeof p.hint === 'string' && p.hint !== '';
  const counts = isPick ? '' : ` · 匹配技能 ${p.total || 0} 个`;
  const legend = isPick ? p.hint
    : (p.mode === 'file'
      ? '↑↓ 选择 · PgUp/PgDn 翻页 · Enter/Tab 补全路径 · Esc 关闭 · 可点击'
      : `↑↓ 选择 · PgUp/PgDn 翻页 · Home/End 首尾 · Enter ${q ? '加载技能' : '接受'} · Esc 关闭 · 可点击`);
  return ` ${pos}${winPos}${counts} · ${legend}`;
}

function panelRowSegs(item, isSel, i, p) {
  const segs = [{ t: ' ', bg: null }, { t: isSel ? '▶ ' : '  ' }];
  if (!item) return segs;
  if (item.type === 'cmd') {
    segs.push({ t: item.cmd, bold: true, tag: 'cmd' });
    if (item.desc) segs.push({ t: '  ' + item.desc, tag: 'desc' });
    return segs;
  }
  if (item.type === 'file') {
    segs.push({ t: '@' + (item.rel || item.path || ''), bold: isSel, tag: 'label' });
    return segs;
  }
  if (item.type === 'choice') {
    segs.push({ t: item.label, bold: isSel, tag: 'label' });
    if (item.desc) segs.push({ t: '  ' + item.desc, tag: 'desc' });
    return segs;
  }
  const s = item.skill || {};
  segs.push({ t: s.name || '', tag: 'label' });
  const pending = (p.pendingNames || []).includes(s.name);
  const loaded = (p.loadedNames || []).includes(s.name);
  if (pending) segs.push({ t: ' ✓待发送', tag: 'pending' });
  else if (loaded) segs.push({ t: ' ●已在上下文', tag: 'loaded' });
  if (s.description) segs.push({ t: ' — ' + s.description, tag: 'desc' });
  return segs;
}

function drawPanel(W, st, hits, t) {
  const p = st.panel;
  const dockTop = st.H - DOCK_H;             // 0-based 输入框上边框所在行
  const bodyBudget = Math.max(1, p.bodyRows | 0);
  const totalRows = bodyBudget + 1;          // 正文行 + 提示行
  const reveal = clamp01(p.reveal == null ? 1 : p.reveal);
  const drawnRows = st.animate
    ? Math.max(1, Math.min(totalRows, Math.ceil(totalRows * easeOutCubic(reveal))))
    : totalRows;
  const stackStart = totalRows - drawnRows;  // 从底部往上长出来
  const topRow = dockTop - totalRows;        // 0-based
  if (topRow < 0) return;

  const items = p.items || [];
  const win = p.win || 0;
  const hover = p.hoverIndex == null ? -1 : p.hoverIndex;
  const selPosAbs = p.selPosAbs == null ? (p.sel || 0) : p.selPosAbs;

  for (let r = stackStart; r < totalRows; r++) {
    const row = topRow + r;
    if (row < 0 || row >= dockTop) continue;
    const y = row + 1; // 1-based
    if (r === totalRows - 1) {
      const hint = panelHintText(p, bodyBudget);
      st.rows[row] = paint([{ t: hint, fg: PAL.dim, bg: PAL.panel, dim: true }], W, PAL.panel);
      continue;
    }
    const idx = win + r;
    const item = items[idx];
    if (!item) { st.rows[row] = blankRow(W, PAL.panel); continue; }

    // 选中高亮：selPosAbs 是缓动中的浮点下标，临近行吃到渐弱的光晕（像一条滑过去的色带）
    const rel = idx - selPosAbs;
    const dist = Math.abs(rel);
    const glow = Math.max(0, 1 - dist / 1.25);
    const k = st.animate ? easeOutCubic(glow) : (dist < 0.5 && idx === (p.sel || 0) ? 1 : 0);
    const isHover = idx === hover && idx !== (p.sel || 0);
    let bg = PAL.panel;
    if (k > 0.02) bg = mixHex(PAL.panel, PAL.accent, Math.min(1, k));
    else if (isHover) bg = mixHex(PAL.panel, PAL.cyan, 0.16);
    const hot = k > 0.5;
    const isSel = idx === (p.sel || 0);

    const raw = panelRowSegs(item, isSel, idx, p);
    const segs = raw.map(sg => {
      if (sg.t === '▶ ' || sg.t === '  ' || sg.t === ' ') {
        return { t: sg.t, fg: hot ? PAL.dark : PAL.accent, bg, bold: true };
      }
      let fg;
      if (sg.tag === 'cmd') fg = hot ? PAL.dark : PAL.accent2;
      else if (sg.tag === 'label') fg = hot ? PAL.dark : PAL.text;
      else if (sg.tag === 'pending') fg = hot ? PAL.dark : PAL.yellow;
      else if (sg.tag === 'loaded') fg = hot ? PAL.dark : PAL.cyan;
      else fg = hot ? mixHex(PAL.dark, PAL.accent, 0.25) : PAL.dim;
      return { t: sg.t, fg, bg, bold: sg.bold || hot };
    });
    st.rows[row] = paint(segs, W, PAL.panel);
    hits.push({ x1: 1, y1: y, x2: W, y2: y, kind: 'panel-item', payload: idx });
  }
}

// ─────────────────────────── 确认卡片（工具调用 y/n/a 按钮） ───────────────────────────

function confirmLayout(st) {
  const c = st.confirm;
  const dockTop = st.H - DOCK_H;
  // 正文区放不下 3 行预览时逐行压缩（边框+标题+按钮+下边框固定 4 行）
  const maxPreview = Math.max(0, Math.min(3, dockTop - 4));
  const preview = (c.previewLines || []).slice(0, maxPreview);
  const height = 4 + preview.length; // top border + title + preview + buttons + bottom border
  return { preview, height, topRow: dockTop - height };
}

function drawConfirm(W, st, hits, t) {
  const c = st.confirm;
  const { preview, height, topRow } = confirmLayout(st);
  if (topRow < 0) return;
  const base = PAL.panelAlt;
  const y0 = topRow + 1;
  // 上边框
  st.rows[topRow] = paint([{ t: '╭─ 需要确认 ', fg: PAL.yellow, bg: base, bold: true },
    { t: '─'.repeat(Math.max(0, W - 14)), fg: PAL.borderDim, bg: base },
    { t: '╮', fg: PAL.yellow, bg: base }], W, base);
  // 标题
  st.rows[topRow + 1] = paint([
    { t: '│ ', fg: PAL.border, bg: base },
    { t: '🔧 工具调用: ', fg: PAL.yellow, bg: base },
    { t: c.name || '', fg: PAL.text, bg: base, bold: true }
  ], W, base);
  preview.forEach((line, i) => {
    st.rows[topRow + 2 + i] = paint([
      { t: '│ ', fg: PAL.border, bg: base },
      { t: '  ' + String(line), fg: PAL.dim, bg: base, dim: true }
    ], W, base);
  });
  const btnRow = topRow + 2 + preview.length;
  const full = (c.outsideOnce ? [
    { id: 'y', label: '[ 仅本次允许 y ]', short: '[ 仅一次 y ]', mini: '[ y ]' },
    { id: 'n', label: '[ 拒绝 n ]', mini: '[ n ]' }
  ] : [
    { id: 'y', label: '[ 允许 y ]' },
    { id: 'n', label: '[ 拒绝 n ]' },
    { id: 'a', label: '[ 本次全部同意 a ]', short: '[ 全部 a ]', mini: '[ a ]' },
    { id: 's', label: '[ 始终允许 s ]', short: '[ 记住 s ]', mini: '[ s ]' }
  ]).map((b) => {
    b.short = b.short || b.label;
    b.mini = b.mini || b.label;
    return b;
  });
  const fit = (key) => 4 + full.reduce((n, b) => n + visWidth(b[key]) + 2, 0) - 2 <= W;
  const key = fit('label') ? 'label' : fit('short') ? 'short' : 'mini';
  const buttons = full.map((b, i) => ({ id: b.id, label: b[key], idx: i }));
  const segs = [{ t: '│ ', fg: PAL.border, bg: base }, { t: ' ', bg: base }];
  let col = 4; // 1-based：'│'(1) ' '(2) ' '(3) → 按钮从第 4 列开始
  for (const b of buttons) {
    const focused = c.focus === b.idx;
    const hovered = c.hover === b.idx;
    let bg = PAL.chip;
    let fg = PAL.text;
    if (focused) { bg = PAL.accent; fg = PAL.dark; }
    else if (hovered) { bg = mixHex(PAL.chip, PAL.accent, 0.4); fg = PAL.text; }
    segs.push({ t: b.label, fg, bg, bold: focused });
    const bw = visWidth(b.label);
    if (col + bw - 1 <= W) {
      hits.push({ x1: col, y1: btnRow + 1, x2: col + bw - 1, y2: btnRow + 1, kind: 'confirm-btn', payload: b.id });
    }
    col += bw + 2;
    segs.push({ t: '  ', bg: base });
  }
  segs.push({ t: '←/→ 切换 · Enter 确认 · Esc 拒绝', fg: PAL.faint, bg: base });
  st.rows[btnRow] = paint(segs, W, base);
  // 下边框
  st.rows[btnRow + 1] = paint([
    { t: '╰', fg: PAL.yellow, bg: base },
    { t: '─'.repeat(Math.max(0, W - 2)), fg: PAL.borderDim, bg: base },
    { t: '╯', fg: PAL.yellow, bg: base }
  ], W, base);
}

// ─────────────────────────── 横向选择面板（/think、/mod、/update） ───────────────────────────

const EFFORT_STOPS = [PAL.dim, PAL.cyan, PAL.green, PAL.accent2, PAL.accent];
const MODE_STOPS = [PAL.cyan, PAL.green, PAL.accent];

/** 按 0..1 的比例在色带（灰 → 青 → 绿 → 琥珀 → 橙）上取色；传 stops 可换色带（模式浮层用 MODE_STOPS） */
function effortColor(frac, stops) {
  const list = Array.isArray(stops) && stops.length >= 2 ? stops : EFFORT_STOPS;
  const f = clamp01(frac) * (list.length - 1);
  const i = Math.min(list.length - 2, Math.floor(f));
  return mixHex(list[i], list[i + 1], f - i);
}

function centerLabel(text, width) {
  let s = String(text == null ? '' : text);
  if (visWidth(s) > width) s = clipPlain(s, width).text;
  const pad = Math.max(0, width - visWidth(s));
  const left = Math.floor(pad / 2);
  return ' '.repeat(left) + s + ' '.repeat(pad - left);
}

function drawEffort(W, st, hits, t) {
  const e = st.effort;
  if (!e || !e.items || !e.items.length) return;
  const items = e.items;
  const n = items.length;
  const TOTAL = 6; // 上边框 / 档位轨道 / 强度仪表 / 说明 / 提示 / 下边框
  const dockTop = st.H - DOCK_H;
  const topRow = dockTop - TOTAL;
  if (topRow < 0) return;
  const base = PAL.panelAlt;
  const reveal = clamp01(e.reveal == null ? 1 : e.reveal);
  const drawnRows = st.animate
    ? Math.max(1, Math.min(TOTAL, Math.ceil(TOTAL * easeOutCubic(reveal))))
    : TOTAL;
  const stackStart = TOTAL - drawnRows; // 从底部往上揭示
  const sel = Math.max(0, Math.min(n - 1, e.sel | 0));
  const hover = e.hover == null ? -1 : e.hover;
  const posAbs = e.posAbs == null ? sel : e.posAbs;
  const stops = e.kind === 'mode' ? MODE_STOPS : EFFORT_STOPS;
  const icon = e.icon || '✦';
  const title = e.title || '思考强度';
  const subtitle = e.subtitle || 'Reasoning Effort';
  const frac = n > 1 ? sel / (n - 1) : 1;
  const gaugePos = e.gaugePos == null ? frac : clamp01(e.gaugePos);
  const selColor = effortColor(frac, stops);
  const pulse = st.animate ? 0.5 + 0.5 * Math.sin(t * 2.4) : 0;
  const hotColor = mixHex(selColor, PAL.accent2, 0.18 * pulse);
  const innerW = Math.max(4, W - 4); // 边框内可用列：'│ ' ... ' │'

  // 选项和仪表共用左边距，点击范围从边框和空格后的第 3 列开始。
  const compact = e.kind === 'effort' && innerW < n * 11;
  let labels = items.map((it,i) => e.kind === 'update' && innerW < n*8
    ? ['检查','安装','提醒','自动'][i] : String(it.name || it.label || it.id || ''));
  // 七档等宽会切掉较长的名称。优先为每个名称留一格间隔，再均分剩余空间。
  const required = () => labels.reduce((sum,text)=>sum+visWidth(text)+1,0);
  if (compact && required() > innerW) labels = labels.map(x=>x==='persistent' ? '∞' : x);
  if (compact && required() > innerW) labels = labels.map(x=>({medium:'mid',high:'hi',xhigh:'xhi',ultra:'ult'})[x] || x);
  if (compact && required() > innerW) labels = labels.map((x,i)=>String(i+1));
  const extra = Math.max(0,innerW-required());
  const widths = labels.map((text,i)=>compact
    ? visWidth(text)+1+Math.floor(extra/n)+(i<extra%n?1:0)
    : Math.max(4,Math.min(11,Math.floor(innerW/n))));
  const railW = widths.reduce((sum,w)=>sum+w,0);

  for (let r = stackStart; r < TOTAL; r++) {
    const row = topRow + r;
    if (row < 0 || row >= dockTop) continue;

    if (r === 0) {
      const head = `${icon} ${title} · ${subtitle} `;
      const d = Math.max(0, W - 4 - visWidth(head));
      st.rows[row] = paint([
        { t: '╭─ ', fg: selColor, bg: base, bold: true },
        { t: `${icon} ${title}`, fg: hotColor, bg: base, bold: true },
        { t: ` · ${subtitle} `, fg: PAL.dim, bg: base },
        { t: '─'.repeat(d), fg: PAL.borderDim, bg: base },
        { t: '╮', fg: selColor, bg: base }
      ], W, base);
      continue;
    }

    if (r === 1) {
      // 档位轨道：选中档实心高亮（带呼吸），posAbs 缓动让光晕滑过相邻档位
      const segs = [{ t: '│', fg: PAL.border, bg: base }, { t: ' ', bg: base }];
      let x = 3;
      for (let i = 0; i < n; i++) {
        const cellW = widths[i], label = labels[i];
        const dist = Math.abs(i - posAbs);
        const glow = st.animate ? easeOutCubic(Math.max(0, 1 - dist)) : 0;
        const isSel = i === sel;
        const isHover = i === hover && !isSel;
        const col = effortColor(n > 1 ? i / (n - 1) : 1, stops);
        let bg = PAL.panel;
        let fg = PAL.dim;
        let bold = false;
        if (isSel) {
          bg = hotColor;
          fg = PAL.dark;
          bold = true;
        } else if (glow > 0.2) {
          bg = mixHex(PAL.panel, col, Math.min(0.45, glow * 0.45));
          fg = mixHex(PAL.text, col, Math.min(0.6, glow * 0.6));
        } else if (isHover) {
          bg = mixHex(PAL.panel, PAL.cyan, 0.22);
          fg = PAL.cyan;
        }
        const padSelected = isSel && cellW >= visWidth(label) + 2;
        const text = centerLabel(label, cellW - (padSelected ? 2 : 0));
        if (padSelected) {
          segs.push({ t: ' ', bg, fg });
          segs.push({ t: text, bg, fg, bold });
          segs.push({ t: ' ', bg, fg });
        } else {
          segs.push({ t: text, bg, fg, bold });
        }
        hits.push({
          x1: x,
          y1: row + 1,
          x2: x + cellW - 1,
          y2: row + 1,
          kind: 'effort-item',
          payload: i
        });
        x += cellW;
      }
      segs.push({ t: ' '.repeat(1 + Math.max(0, innerW - railW)), bg: base }, { t: '│', fg: PAL.border, bg: base });
      st.rows[row] = paint(segs, W, base);
      continue;
    }

    if (r === 2) {
      // 强度仪表：渐变填充条 + 当前档位 / 百分比
      const it = items[sel] || {};
      const value = e.kind === 'update' ? `${sel + 1}/${n}` : Math.round(frac * 100) + '%';
      const rightTxt = `${it.name || it.id || ''} ${value}`;
      const rightW = visWidth(rightTxt);
      const barW = Math.max(4, Math.min(innerW - rightW - 2, Math.max(12, Math.floor(innerW * 0.56))));
      const filledF = gaugePos * barW;
      const filled = Math.floor(filledF + 1e-6);
      const segs = [{ t: '│', fg: PAL.border, bg: base }, { t: ' ', bg: base }];
      for (let c = 0; c < barW; c++) {
        if (c < filled) {
          const cc = effortColor(((c + 0.5) / barW) * frac, stops);
          segs.push({ t: '━', fg: cc, bg: base, bold: true });
        } else if (c === filled && filledF - filled > 0.05 && frac > 0) {
          segs.push({ t: '╸', fg: effortColor(frac, stops), bg: base, bold: true });
        } else {
          segs.push({ t: '─', fg: PAL.borderDim, bg: base });
        }
      }
      segs.push({ t: '  ', bg: base });
      segs.push({ t: (it.name || it.id || '') + ' ', fg: hotColor, bg: base, bold: true });
      segs.push({ t: value, fg: PAL.dim, bg: base });
      segs.push({ t: ' '.repeat(Math.max(1, innerW - barW - rightW - 1)), bg: base }, { t: '│', fg: PAL.border, bg: base });
      st.rows[row] = paint(segs, W, base);
      continue;
    }

    if (r === 3) {
      const it = items[sel] || {};
      const desc = clipPlain(String(it.desc || ''), innerW - 2).text;
      st.rows[row] = paint([
        { t: '│', fg: PAL.border, bg: base },
        { t: ' ', bg: base },
        { t: '◆ ', fg: hotColor, bg: base, bold: true },
        { t: desc, fg: PAL.text, bg: base },
        { t: ' '.repeat(Math.max(1, innerW - visWidth(desc) - 1)), bg: base },
        { t: '│', fg: PAL.border, bg: base }
      ], W, base);
      continue;
    }

    if (r === 4) {
      const hint = innerW < 58 ? `←/→ · Enter 确认 · 1-${n} · Esc 取消` : `←/→ 或 ↑/↓ ${e.kind === 'update' ? '选择' : '调节'} · Enter 确认 · 1-${n} 直选 · Esc 取消 · 可点击`;
      st.rows[row] = paint([
        { t: '│', fg: PAL.border, bg: base },
        { t: ' ', bg: base },
        { t: clipPlain(hint, innerW).text, fg: PAL.faint, bg: base, dim: true },
        { t: ' '.repeat(1 + Math.max(0, innerW - visWidth(hint))), bg: base },
        { t: '│', fg: PAL.border, bg: base }
      ], W, base);
      continue;
    }

    // r === 5：下边框
    st.rows[row] = paint([
      { t: '╰', fg: selColor, bg: base },
      { t: '─'.repeat(Math.max(0, W - 2)), fg: PAL.borderDim, bg: base },
      { t: '╯', fg: selColor, bg: base }
    ], W, base);
  }
}

// ─────────────────────────── 对话衔接动画（开屏 → 对话） ───────────────────────────

/** 把一行 ANSI 文本里的真彩前景色按 alpha 混向背景色（衔接动画开头淡入用） */
function fadeAnsiRow(line, alpha, bg) {
  const a = clamp01(Number(alpha) || 0);
  if (a >= 0.999) return line;
  return String(line == null ? '' : line).replace(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g, (m, r, g, b) => {
    const hex = '#' + [r, g, b].map((v) => Number(v).toString(16).padStart(2, '0')).join('');
    const c = mixHex(bg, hex, a).replace('#', '');
    return `\x1b[38;2;${parseInt(c.slice(0, 2), 16)};${parseInt(c.slice(2, 4), 16)};${parseInt(c.slice(4, 6), 16)}m`;
  });
}

/**
 * 进入对话时的衔接动画（lusion 风格：缓入缓出、连续无停顿）：
 *   - 开头字标从背景里淡入（接住开屏的淡出，不是硬切）
 *   - 大字字标以「半行」为步长（▀/▄ 双色半块）从屏幕中央滑到页头第 0 行，
 *     页头信息行随字标一起上移；横向从居中收到左侧
 *   - 底部输入区从屏幕下方滑入
 * p ∈ [0,1)，p=1 时由调用方撤掉 intro，画面与正常帧完全一致（颜色相位也一致）。
 * @returns {boolean} 是否接管了这一帧
 */
function applyIntro(W, H, st, rows, hits, t) {
  const it = st.intro;
  if (!it || it.p == null) return false;
  const p = clamp01(Number(it.p) || 0);
  if (p >= 1) return false;
  const bg = PAL.bg;
  const dockTop = H - DOCK_H;
  const base = rows.slice();
  for (let r = 0; r < H; r++) rows[r] = blankRow(W, bg);

  // 亮度：开头 16% 从背景淡入
  const alpha = easeOutCubic(clamp01(p / 0.16));
  // 位移：10% 起步、90% 落定，缓入缓出（起步与落位速度都为 0，没有顿挫）
  const pMove = easeInOutCubic(clamp01((p - 0.10) / 0.80));

  const label = 'APICODE';
  const big = wordmark.bigFits(W, label);
  const headerO = {
    W, t, animate: st.animate, bg, accent: PAL.accent, dim: PAL.faint,
    version: it.version || '', fade: alpha
  };
  const markRows = wordmark.headerSegRows(label, headerO);
  const mh = markRows.length;
  const mw = markRows.reduce((m, r) => Math.max(m, wordmark.segsTextWidth(r)), 0);
  let blockLines = 0;
  const tl = st.tlines || [];
  while (blockLines < tl.length && blockLines < dockTop && stripAnsi(String(tl[blockLines] == null ? '' : tl[blockLines])) !== '') blockLines++;
  blockLines = Math.max(mh, blockLines);

  const centerTop = Math.max(0, Math.floor((dockTop - blockLines) / 2));
  const centerLeft = Math.max(0, Math.floor((W - mw) / 2));
  const left = Math.round(centerLeft * (1 - pMove));
  const topFloat = centerTop * (1 - pMove);
  let infoTop;

  if (alpha <= 0.02) {
    // 还在淡入起点：字标与页头信息都不画（画面保持纯背景）
  } else if (big) {
    // 半行分辨率：顶边按 0.5 行取整，竖向滑动细一倍
    const top2 = Math.round(topFloat * 2) / 2;
    const half = wordmark.bigHalfSegRows(label, Object.assign({}, headerO, { top: top2 }));
    for (let r = 0; r < half.rows.length; r++) {
      const dst = half.start + r;
      if (dst < 0 || dst >= dockTop) continue;
      const segs = left > 0 ? [{ t: ' '.repeat(left) }].concat(half.rows[r]) : half.rows[r];
      rows[dst] = paint(segs, W, bg);
    }
    infoTop = half.start + Math.ceil(mh + half.frac);
  } else {
    const top = Math.round(topFloat);
    for (let r = 0; r < mh; r++) {
      const dst = top + r;
      if (dst < 0 || dst >= dockTop) continue;
      const segs = left > 0 ? [{ t: ' '.repeat(left) }].concat(markRows[r]) : markRows[r];
      rows[dst] = paint(segs, W, bg);
    }
    infoTop = top + mh;
  }
  if (alpha > 0.02) {
    for (let r = mh; r < blockLines; r++) {
      const dst = infoTop + (r - mh);
      if (dst < 0 || dst >= dockTop) continue;
      if (base[r] != null) rows[dst] = fadeAnsiRow(base[r], alpha, bg);
    }
  }

  // 底部输入区从屏幕下方滑入（easeOutCubic）
  const dockP = easeOutCubic(clamp01((p - 0.04) / 0.62));
  if (dockP > 0) {
    const off = Math.round((1 - dockP) * DOCK_H);
    for (let r = 0; r < DOCK_H; r++) {
      const dst = dockTop + r + off;
      if (dst >= 0 && dst < H) rows[dst] = base[dockTop + r];
    }
  }

  hits.length = 0;   // 衔接动画期间不响应点击
  return true;
}

// ─────────────────────────── 主入口 ───────────────────────────

/**
 * @param {object} st 状态快照（见文件头注释；字段缺失时有安全默认值）
 * @returns {{rows:string[], hits:Array}}
 */
/** 任务清单面板占用的行数（0 表示不显示）；正文视口需要先扣掉这部分高度，避免面板盖住对话内容 */
function todoPanelHeight(todos, viewH) {
  if (!Array.isArray(todos) || !todos.length) return 0;
  const maxRows = Math.max(2, Math.min(6, viewH - 1));
  const shown = Math.min(todos.length, maxRows - 1);
  const more = todos.length > shown ? 1 : 0;
  return Math.min(1 + shown + more, Math.max(1, viewH));
}

function drawTodoPanel(W, st, rows, hits, viewH) {
  const todos = st.todos || [];
  const maxRows = Math.max(2, Math.min(6, viewH - 1));
  const done = todos.filter(t => t.status === 'completed').length;
  const lines = [{ text: ` 任务清单 ${done}/${todos.length}`, head: true }];
  const shown = todos.slice(0, maxRows - 1);
  for (const t of shown) {
    const mark = t.status === 'completed' ? '☑' : (t.status === 'in_progress' ? '◐' : '☐');
    const text = (t.content || '').replace(/\s+/g, ' ');
    lines.push({ text: ` ${mark} ${text}`, status: t.status });
  }
  if (todos.length > shown.length) lines.push({ text: ` … 还有 ${todos.length - shown.length} 项（/todo 查看全部）`, more: true });
  const n = todoPanelHeight(todos, viewH);
  const top = viewH - n;
  for (let i = 0; i < n; i++) {
    const ln = lines[i];
    const row = top + i;
    if (row < 0 || row >= viewH) continue;
    const segs = [];
    if (ln.head) segs.push({ t: clipPlain(ln.text, W).text, fg: PAL.accent, bg: PAL.panel, bold: true });
    else if (ln.more) segs.push({ t: clipPlain(ln.text, W).text, fg: PAL.dim, bg: PAL.panel, dim: true });
    else {
      const col = ln.status === 'completed' ? PAL.green : (ln.status === 'in_progress' ? PAL.yellow : PAL.text);
      segs.push({ t: clipPlain(ln.text, W).text, fg: col, bg: PAL.panel });
    }
    rows[row] = paint(segs, W, PAL.panel);
  }
  if (hits) hits.push({ x1: 1, y1: top + 1, x2: W, y2: top + n, kind: 'todo-panel', payload: null });
}

function renderFrame(st) {
  const W = Math.max(24, st.W | 0 || 80);
  const H = Math.max(DOCK_H + 2, st.H | 0 || 24);
  const anim = !!st.animate;
  const t = anim ? ((st.now - (st.t0 || 0)) / 1000) : 0;
  const rows = new Array(H).fill('');
  const hits = [];
  st.rows = rows;   // 浮层（面板 / 确认卡片）与底部区共用同一块行缓冲
  const dockTop = H - DOCK_H; // 0-based
  const wrapHits = { H };

  // 1) 正文视口（有任务清单面板时先在底部给它留出独立行，面板不再覆盖最新对话）
  const tlines = st.tlines || [];
  const viewH = dockTop;
  const panelOpen = !!(st.panel && st.panel.items && st.panel.items.length && st.panel.bodyRows > 0);
  const showTodo = !st.confirm && !(st.effort && st.effort.items && st.effort.items.length) && !panelOpen && Array.isArray(st.todos) && st.todos.length;
  const todoH = showTodo ? todoPanelHeight(st.todos, viewH) : 0;
  const bodyH = Math.max(0, viewH - todoH);
  const total = tlines.length;
  const maxScroll = Math.max(0, total - bodyH);
  const scroll = Math.max(0, Math.min(maxScroll, st.scroll | 0));
  const end = total - scroll;
  const start = Math.max(0, end - bodyH);
  for (let r = 0; r < bodyH; r++) {
    const li = start + r;
    if (li >= 0 && li < total && li < end) rows[r] = paintTranscript(tlines[li], W, PAL.bg);
    else rows[r] = blankRow(W, PAL.bg);
  }
  for (let r = bodyH; r < viewH; r++) rows[r] = blankRow(W, PAL.bg);

  // 2) 浮层：确认卡片 / 候选面板（都画在正文区底部、紧贴输入框上方）
  if (st.confirm) drawConfirm(W, st, hits, t);
  else if (st.effort && st.effort.items && st.effort.items.length) drawEffort(W, st, hits, t);
  else if (st.panel && st.panel.items && st.panel.items.length && st.panel.bodyRows > 0) {
    drawPanel(W, st, hits, t);
  }

  // 2.5) 常驻任务清单面板（todo_write 维护；紧贴输入框上方，有清单时一直显示；占用独立行）
  if (showTodo) drawTodoPanel(W, st, rows, hits, viewH);

  // 3) 底部输入区（5 行：边框 / 输入行 / 下边框 / 会话统计条 / 状态栏）
  rows[dockTop] = drawTopBorder(W, st, t);
  rows[dockTop + 1] = drawInputRow(W, st, t);
  rows[dockTop + 2] = drawBottomBorder(W, st);
  rows[dockTop + 3] = drawStatsRow(W, st);
  rows[dockTop + 4] = drawStatusRow(W, st, hits, t);

  // 4) 输入区命中区域
  if (!st.busy && !st.confirm) {
    const y = dockTop + 1 + 1; // 1-based 输入行
    hits.push({ x1: FIELD_LEFT, y1: y, x2: W - FIELD_RIGHT_PAD, y2: y, kind: 'input', payload: null });
    hits.push({ x1: 1, y1: y - 1, x2: W, y2: y - 1, kind: 'dock-focus', payload: null });
    hits.push({ x1: 1, y1: y + 1, x2: W, y2: y + 1, kind: 'dock-focus', payload: null });
  }

  // 5) 对话衔接动画：覆盖整帧（字标从中央滑到页头 + 输入区从底部滑入）
  if (st.intro && st.intro.p != null && st.intro.p < 1) {
    applyIntro(W, H, st, rows, hits, t);
  }

  void wrapHits;
  return { rows, hits };
}

module.exports = {
  PAL,
  DOCK_H,
  FIELD_LEFT,
  FIELD_RIGHT_PAD,
  MAX_PANEL_BODY,
  SPINNER,
  clamp01,
  easeOutCubic,
  easeInOutCubic,
  easeOutExpo,
  panelBodyRows,
  todoPanelHeight,
  paint,
  blankRow,
  renderFrame,
  drawStatsRow,
  confirmLayout,
  effortColor
};
