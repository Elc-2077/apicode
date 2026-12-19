/**
 * apicode Hub 全屏界面（lusion.co 风格）：REPL 里的 /hub 与命令行 apicode -hub 使用。
 *
 * 不再挤在聊天输入框上方的选择面板里，而是切到整屏（备用屏）渲染：
 *   - 大字 HUB 流水灯字标 + 中心展开强调线 + 微动光点背景
 *   - 左侧列表：插件 / 技能、版本、贡献者、提交时间、简要内容
 *   - 右侧详情面板：完整描述、贡献者、提交时间（GitHub 最新提交）、提交说明、标签、目录、文件、安装状态
 *   - 键位：↑↓ / j k 选择 · Enter 操作 · i 安装到当前项目 · u 卸载 · s 搜索 · t 分类 · r 刷新 · p 发布提示 · q / Esc 退出
 *
 * renderHub() 是纯函数（state + 时间 → H 行 ANSI 字符串），playHub() 负责备用屏、原始按键与异步加载 / 安装。
 */

const ansi = require('./tui/ansi');
const wordmark = require('./wordmark');

const BG = '#0b0c10';
const PANEL = '#11141c';
const PANEL_SEL = '#1a2231';
const ACCENT = '#ff6a2b';
const CYAN = '#5ce1e6';
const MAGENTA = '#c05cff';
const GREEN = '#3ddc97';
const YELLOW = '#ffd166';
const TEXT = '#e9e7e2';
const DIM = '#7a8394';
const FAINT = '#4a5263';

const MIN_W = 64;
const MIN_H = 18;
const FPS = 30;
const TITLE = 'HUB';
const SUBTITLE = 'APICODE HUB';
const MARKETPLACE_LABEL = 'PLUGIN MARKETPLACE  ·  github.com/Elc-2077/apicode/marketplace';

/* ───────────────────────── 小工具 ───────────────────────── */

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const easeOutCubic = (x) => 1 - Math.pow(1 - clamp01(x), 3);
const easeOutExpo = (x) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp01(x)));
const easeInOutCubic = (x) => {
  x = clamp01(x);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};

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
    } else if (x.bg) {
      out += ansi.RESET + ansi.bgSeq(x.bg) + t;
    } else {
      out += t;
    }
    used += ansi.visWidth(t);
  }
  if (used < W) out += ' '.repeat(W - used);
  out += ansi.RESET;
  return out;
}

function padCenter(segs, W) {
  const w = wordmark.segsTextWidth(segs);
  const left = Math.max(0, Math.floor((W - w) / 2));
  const right = Math.max(0, W - w - left);
  return (left ? [{ t: ' '.repeat(left) }] : []).concat(segs, right ? [{ t: ' '.repeat(right) }] : []);
}

function wrapByWidth(text, maxW) {
  const out = [];
  let cur = '';
  let cw = 0;
  for (const ch of String(text == null ? '' : text)) {
    if (ch === '\n') { out.push(cur); cur = ''; cw = 0; continue; }
    const w = ansi.visWidth(ch);
    if (cw + w > maxW && cur) { out.push(cur); cur = ''; cw = 0; }
    cur += ch; cw += w;
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

function parseTime(v) {
  if (!v) return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? 0 : t;
}

function relativeTime(v, nowMs) {
  const t = parseTime(v);
  if (!t) return '';
  const diff = Math.max(0, (nowMs || Date.now()) - t);
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return m + ' 分钟前';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' 小时前';
  const d = Math.floor(h / 24);
  if (d < 30) return d + ' 天前';
  const mo = Math.floor(d / 30);
  if (mo < 12) return mo + ' 个月前';
  return Math.floor(d / 365) + ' 年前';
}

function formatDateTime(v) {
  const t = parseTime(v);
  if (!t) return '';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function itemKey(it) {
  return (it && it.type === 'skill' ? 'skill:' : 'plugin:') + (it && it.name || '');
}

function kindLabel(it) {
  return it && it.type === 'skill' ? '技能' : '插件';
}

function itemAuthor(it) {
  return (it && it.author && String(it.author).trim()) || '匿名';
}

function itemUpdated(it, index) {
  return (it && (it.updatedAt || it.commitAt)) || (index && index.updatedAt) || '';
}

/** 按分类 + 关键字过滤（搜索时用正在输入的 input，否则用已确认的 query） */
function filterItems(items, state) {
  const type = state.type || '';
  const q = String(state.mode === 'search' ? state.input : state.query || '').trim().toLowerCase();
  return (Array.isArray(items) ? items : []).filter((it) => {
    if (!it) return false;
    if (type && (it.type || 'plugin') !== type) return false;
    if (!q) return true;
    const hay = [it.name, it.description, it.author, (Array.isArray(it.tags) ? it.tags.join(' ') : '')].join(' ').toLowerCase();
    return hay.includes(q);
  });
}

/** 版面：标题区行号、列表区起始行与高度（renderHub 与 playHub 共用，保证滚动窗口一致） */
function layoutFor(W, H, bigTitle = true) {
  const big = bigTitle !== false && wordmark.bigFits(W, TITLE) && H >= 26;
  let y = 1;
  if (big) y = 1 + wordmark.BIG_H + 1;
  else y = 1 + 2;
  const lineY = y; y += 1;
  const subY = y; y += 1;
  const listTop = y + 1;
  const listH = Math.max(0, H - 2 - listTop);
  return { big, lineY, subY, listTop, listH };
}

/* ───────────────────────── 详情 / 操作菜单 ───────────────────────── */

function buildDetailRows(item, width, state, now, fade, opts = {}) {
  const out = [];
  const c = (hex, k) => ansi.mixHex(BG, hex, (k == null ? 1 : k) * fade);
  width = Math.max(12, width | 0);
  if (!item) { out.push([{ t: '（没有选中条目）', fg: c(DIM) }]); return out; }
  const key = itemKey(item);
  const commit = state.commitCache && state.commitCache[key];
  const installed = !!(state.installed && state.installed.has && state.installed.has(item.name));
  out.push([
    { t: 'DETAIL  ' + kindLabel(item), fg: c(itTypeColor(item)), bold: true },
    { t: '  ·  ' + (installed ? '已安装' : '未安装'), fg: installed ? c(GREEN) : c(FAINT) }
  ]);
  out.push([]);
  out.push([
    { t: item.name, fg: c(TEXT), bold: true },
    ...(item.version ? [{ t: '  v' + item.version, fg: c(ACCENT), bold: true }] : [])
  ]);
  out.push([]);
  const descW = Math.max(10, width - 1);
  for (const ln of wrapByWidth(item.description || '（没有描述）', descW)) out.push([{ t: ln, fg: c(TEXT, 0.95) }]);
  out.push([]);
  out.push([{ t: '─'.repeat(Math.min(width, 46)), fg: c(FAINT) }]);

  const addKV = (label, value, colHex) => {
    const lw = 10;
    const parts = wrapByWidth(String(value == null || value === '' ? '—' : value), Math.max(8, width - lw));
    for (let i = 0; i < parts.length; i++) {
      const segs = [];
      if (i === 0) segs.push({ t: label, fg: c(DIM) }, { t: ' '.repeat(Math.max(1, lw - ansi.visWidth(label))) });
      else segs.push({ t: ' '.repeat(lw) });
      segs.push({ t: parts[i], fg: c(colHex || TEXT, 0.95) });
      out.push(segs);
    }
  };
  const author = (commit && commit.author) || itemAuthor(item);
  const whenRaw = (commit && commit.date) || itemUpdated(item, state.index);
  const rel = relativeTime(whenRaw, now);
  addKV('贡献者', author, TEXT);
  addKV('提交时间', whenRaw ? (formatDateTime(whenRaw) + (rel ? `（${rel}）` : '')) : '—', TEXT);
  if (commit && commit.message) addKV('提交说明', String(commit.message).split('\n')[0], TEXT);
  if (Array.isArray(item.tags) && item.tags.length) addKV('标签', item.tags.join(' · '), CYAN);
  if (item.path) addKV('目录', 'marketplace/' + item.path, DIM);
  if (Array.isArray(item.files) && item.files.length) addKV('文件', item.files.join(', '), DIM);
  addKV('状态', installed ? '已安装' : '未安装', installed ? GREEN : DIM);
  return out;
}

function itTypeColor(it) {
  return it && it.type === 'skill' ? CYAN : ACCENT;
}

function actionOptions(item, state) {
  const installed = !!(state.installed && state.installed.has && state.installed.has(item && item.name));
  return [
    { id: 'install-project', label: '安装到当前项目', desc: '装入 .apicode/，仅当前项目生效' },
    { id: 'install-global', label: '安装到全局', desc: '装入 ~/.api-usage-tracker/，所有项目可用' },
    { id: 'uninstall', label: installed ? '卸载已安装的同名条目' : '卸载（当前未安装）', desc: '从项目或全局目录移除' },
    { id: 'detail', label: '查看完整详情', desc: '贡献者 / 提交时间 / 提交说明 / 文件清单' },
    { id: 'back', label: '返回列表', desc: '' }
  ];
}

function buildActionRows(item, width, state, fade) {
  const out = [];
  const c = (hex, k) => ansi.mixHex(BG, hex, (k == null ? 1 : k) * fade);
  if (!item) return [[{ t: '（没有选中条目）', fg: c(DIM) }]];
  out.push([{ t: 'ACTION', fg: c(ACCENT), bold: true }, { t: '  ·  ' + item.name, fg: c(TEXT), bold: true }]);
  out.push([]);
  const opts = actionOptions(item, state);
  const sel = Math.max(0, Math.min(opts.length - 1, state.actionSel || 0));
  opts.forEach((op, i) => {
    const on = i === sel;
    const segs = [];
    segs.push({ t: on ? '▌ ' : '  ', fg: on ? c(ACCENT) : undefined, bold: on });
    segs.push({ t: op.label, fg: on ? c(TEXT) : c(DIM), bold: on });
    if (op.desc) segs.push({ t: '  ' + op.desc, fg: c(FAINT) });
    out.push(segs);
    out.push([]);
  });
  return out;
}

/* ───────────────────────── 主渲染 ───────────────────────── */

/**
 * 渲染一帧 Hub 界面。纯函数。
 * @param {object} state
 * @param {number} t 秒（用于流水灯 / 光点 / 选中脉冲 / 状态渐隐）
 * @param {number} W 列
 * @param {number} H 行
 * @returns {string[]} 长度 H，每行恰好 W 列的 ANSI 字符串
 */
function renderHub(state, t, W, H) {
  W = Math.max(1, W | 0);
  H = Math.max(1, H | 0);
  const bg = BG;
  const time = Math.max(0, Number(t) || 0);
  const rows = new Array(H).fill(null).map(() => paintRow([{ t: ' '.repeat(W) }], W, bg));
  if (W < 24 || H < 6) return rows;

  const now = state.nowMs || Date.now();
  const enterT = Number(state.enterAt) || 0;
  const enterP = easeOutCubic(clamp01((time - enterT) / 0.55));
  const fade = enterP;
  const c = (hex, k) => ansi.mixHex(bg, hex, (k == null ? 1 : k) * fade);

  // 背景：缓慢漂移的细网格光点（lusion 式微动背景）
  if (ansi.colorLevel() > 0 && W >= 50 && H >= 14) {
    const dot = '·';
    const shift = Math.floor(time * 2.5) % 7;
    for (let gy = 1; gy < H - 1; gy += 3) {
      let line = '';
      for (let gx = 0; gx < W; gx++) {
        const cx = gx + shift;
        const lit = ((cx * 7 + gy * 13) % 43 === 0) || ((cx * 3 + gy * 5) % 71 === 0);
        line += lit ? dot : ' ';
      }
      rows[gy] = paintRow([{ t: line, fg: ansi.mixHex(bg, '#2a3040', 0.5 * fade) }], W, bg);
    }
  }

  const lay = layoutFor(W, H, true);
  let y = 1;

  // ── 标题字标 ──
  if (lay.big) {
    const riseF = (1 - easeOutExpo(clamp01((time - enterT) / 0.55))) * 3;
    const half = wordmark.bigHalfSegRows(TITLE, {
      top: Math.round((y + riseF) * 2) / 2, t: time, animate: true, fade, bg, accent: ACCENT
    });
    for (let r = 0; r < half.rows.length; r++) {
      const yy = half.start + r;
      if (yy < 0 || yy >= H) continue;
      rows[yy] = paintRow(padCenter(half.rows[r], W), W, bg);
    }
  } else {
    const flow = wordmark.flowSegs(SUBTITLE, { t: time, animate: true, fade, bg, bold: true, span: 14, speed: 0.8 });
    rows[y] = paintRow(padCenter([{ t: '▌ ', fg: c(ACCENT), bold: true }].concat(flow), W), W, bg);
  }

  // ── 强调线（从中心展开）──
  const lineP = easeOutExpo(clamp01((time - enterT - 0.15) / 0.5));
  const lineW = Math.round(lineP * Math.min(58, Math.max(10, W - 16)));
  if (lineW > 0 && lay.lineY >= 0 && lay.lineY < H && fade > 0.02) {
    rows[lay.lineY] = paintRow(padCenter([{ t: '─'.repeat(lineW), fg: ansi.mixHex(bg, ACCENT, 0.85 * fade) }], W), W, bg);
  }

  // ── 副标题 + 分类 / 条数（或搜索框）──
  const items = Array.isArray(state.items) ? state.items : [];
  const typeLabel = state.type === 'plugin' ? '插件' : state.type === 'skill' ? '技能' : '全部';
  if (lay.subY >= 0 && lay.subY < H) {
    if (state.mode === 'search') {
      const inputSegs = [
        { t: ' 搜索 ', fg: BG, bg: c(ACCENT), bold: true },
        { t: ' ' + String(state.input || ''), fg: c(TEXT), bold: true },
        { t: '▌', fg: c(ACCENT), bold: true },
        { t: '  ·  ' + items.length + ' 个结果  ·  Enter 确认  Esc 取消', fg: c(DIM) }
      ];
      rows[lay.subY] = paintRow(padCenter(inputSegs, W), W, bg);
    } else {
      const left = [
        { t: ' ' + SUBTITLE + ' ', fg: BG, bg: c(ACCENT), bold: true },
        { t: '  ' + MARKETPLACE_LABEL, fg: c(DIM) }
      ];
      const right = [
        { t: ' 分类 ', fg: c(FAINT) },
        { t: ' ' + typeLabel + ' ', fg: c(TEXT), bold: true },
        { t: '  ' + items.length + ' 个条目 ', fg: c(DIM) }
      ];
      const lw = wordmark.segsTextWidth(left);
      const rw = wordmark.segsTextWidth(right);
      let segs;
      if (lw + rw + 3 <= W) {
        const pad = Math.max(1, W - 2 - lw - rw);
        segs = [{ t: '  ' }].concat(left, [{ t: ' '.repeat(pad) }], right);
      } else {
        segs = [{ t: ' ' }].concat(left, [{ t: '  · ' + items.length + ' 个', fg: c(DIM) }]);
      }
      rows[lay.subY] = paintRow(segs, W, bg);
    }
  }

  // ── 主区域 ──
  const listTop = lay.listTop;
  const listH = lay.listH;
  const leftPad = W >= 90 ? 3 : 2;
  const twoCol = W >= 112 && listH >= 8;
  const colB = twoCol ? Math.max(38, Math.floor((W - leftPad) * 0.40)) : 0;
  const colA = twoCol ? W - colB : W;
  const leftW = twoCol ? colA : W;
  const paintedLeft = new Set();
  const put = (yy, leftSegs, leftBg) => {
    if (yy < 0 || yy >= H) return;
    rows[yy] = paintRow(leftSegs, leftW, leftBg || bg);
    paintedLeft.add(yy);
  };

  const sel = Math.max(0, Math.min(items.length - 1, Number(state.sel) || 0));
  const rowH = 2;
  const visible = Math.max(1, Math.floor(listH / rowH));
  const maxScroll = Math.max(0, items.length - visible);
  const scrollTop = Math.max(0, Math.min(maxScroll, Number(state.scrollTop) || 0));
  const showList = state.mode !== 'detail';
  const detailed = state.mode === 'detail' ? (state.detailItem || items[sel]) : null;

  if (showList) {
    const listW = colA - leftPad - 1;
    // 空状态
    if (!items.length) {
      const msg = state.loading
        ? '正在从 GitHub 拉取 marketplace/index.json …'
        : (state.error ? '获取市场索引失败：' + state.error : '没有条目（按 t 切换分类，或按 s 清空搜索）');
      put(listTop + 1, [{ t: ' '.repeat(leftPad) }, { t: msg, fg: c(state.error ? ACCENT : DIM), bold: !state.error }]);
    }
    for (let j = 0; j < visible; j++) {
      const idx = scrollTop + j;
      const it = items[idx];
      if (!it) break;
      const on = idx === sel;
      const yy = listTop + j * rowH;
      if (yy >= H - 2) break;
      const pulse = on ? 0.82 + 0.18 * Math.sin(time * 4 + idx) : 0;
      const rowBg = on ? ansi.mixHex(bg, PANEL_SEL, 0.92 * fade) : bg;
      const slide = Math.round((1 - enterP) * 8);

      // 第一行：序号 · 类型 · 名称 · 版本 ... 右侧 贡献者 · 更新时间
      const metaText = `${itemAuthor(it)} · ${relativeTime(itemUpdated(it, state.index), now) || '未知时间'}`;
      const leftSegs = [];
      leftSegs.push({ t: ' '.repeat(leftPad + slide) });
      leftSegs.push({ t: on ? '▌ ' : '  ', fg: on ? ansi.mixHex(bg, ACCENT, pulse) : undefined, bold: on });
      leftSegs.push({ t: String(idx + 1).padStart(2, '0') + ' ', fg: c(FAINT) });
      leftSegs.push({ t: kindLabel(it), fg: c(itTypeColor(it)), bold: true });
      leftSegs.push({ t: '  ' + it.name, fg: on ? c(TEXT) : c(TEXT, 0.9), bold: true });
      if (it.version) leftSegs.push({ t: '  v' + it.version, fg: c(DIM) });
      let lw = wordmark.segsTextWidth(leftSegs);
      const availW = colA - 1;
      const metaW = ansi.visWidth(metaText);
      const metaSegs = [{ t: metaText, fg: on ? c(CYAN, 0.9) : c(DIM) }];
      if (lw + metaW + 3 <= availW) {
        leftSegs.push({ t: ' '.repeat(availW - lw - metaW - 1) });
        leftSegs.push(...metaSegs);
      } else if (lw + 3 <= availW) {
        // 放不下右侧元信息：放第二行末尾
      }
      put(yy, leftSegs, rowBg);

      // 第二行：简要内容（超出宽度折行/截断）
      const descRaw = String(it.description || '').replace(/\s+/g, ' ').trim();
      const descRoom = Math.max(8, listW - 4);
      let desc = descRaw;
      if (ansi.visWidth(desc) > descRoom) desc = ansi.clipPlain(desc, descRoom - 1).text + '…';
      const line2 = [{ t: ' '.repeat(leftPad + 4 + slide) }, { t: desc || '（没有描述）', fg: on ? c(TEXT, 0.85) : c(DIM) }];
      if (!twoCol && lw + metaW + 3 > availW) line2.push({ t: '  ' + metaText, fg: c(FAINT) });
      put(yy + 1, line2, rowBg);
    }
  }

  // ── 右侧栏（宽屏）或全屏详情 ──
  if (!twoCol && showList) {
    // 窄屏：列表下方给选中项一行贡献者 / 时间提示（详情按 Enter）
    // （列表行里已经带 desc + meta，这里不再重复）
  } else if (showList && twoCol) {
    const rightW = colB - 4;
    let rightRows;
    if (state.mode === 'action') rightRows = buildActionRows(items[sel], rightW, state, fade);
    else rightRows = buildDetailRows(items[sel], rightW, state, now, fade, { compact: true });
    for (let i = 0; i < rightRows.length; i++) {
      const yy = listTop + i;
      if (yy >= H - 2) break;
      if (!paintedLeft.has(yy)) rows[yy] = paintRow([{ t: ' '.repeat(colA) }], colA, bg);
      rows[yy] = rows[yy] + paintRow([{ t: '  ' }].concat(rightRows[i]), colB, bg);
    }
  }

  if (state.mode === 'detail' && detailed) {
    const dRows = buildDetailRows(detailed, W - leftPad * 2 - 2, state, now, fade);
    const startY = listTop;
    for (let i = 0; i < dRows.length && startY + i < H - 2; i++) {
      rows[startY + i] = paintRow([{ t: ' '.repeat(leftPad + 2) }].concat(dRows[i]), W, bg);
    }
  } else if (state.mode === 'action' && !twoCol) {
    const aRows = buildActionRows(items[sel], W - leftPad * 2 - 2, state, fade);
    for (let i = 0; i < aRows.length && listTop + i < H - 2; i++) {
      rows[listTop + i] = paintRow([{ t: ' '.repeat(leftPad + 2) }].concat(aRows[i]), W, bg);
    }
  }

  // ── 状态提示（安装结果 / 发布提示等，4 秒渐隐）──
  if (state.status) {
    const age = time - (Number(state.statusAt) || 0);
    if (age >= 0 && age < 4.5) {
      const a = age > 3.5 ? 1 - (age - 3.5) : 1;
      const col = ansi.mixHex(bg, state.statusColor || ACCENT, a * fade);
      const msg = ' ' + String(state.status) + ' ';
      const seg = ansi.visWidth(msg) > W - 4 ? ansi.clipPlain(msg, W - 5).text + '…' : msg;
      rows[H - 2] = paintRow(padCenter([{ t: seg.trim(), fg: col, bold: true }], W), W, bg);
    }
  }

  // ── 底部键位提示 ──
  let hint;
  if (state.mode === 'search') hint = '输入关键字过滤 · Enter 确认 · Esc 取消 · Backspace 删除';
  else if (state.mode === 'action') hint = '↑↓ 选择 · Enter 确认 · Esc 返回列表 · q 退出';
  else if (state.mode === 'detail') hint = '任意键返回列表 · q 退出';
  else hint = '↑↓ 选择 · Enter 操作 · i 安装 · u 卸载 · s 搜索 · t 分类 · r 刷新 · p 发布 · q 退出';
  if (H - 1 >= 0) {
    const hw = ansi.visWidth(hint);
    const hSegs = hw > W - 4 ? [{ t: ansi.clipPlain(hint, W - 5).text + '…', fg: c(FAINT) }] : [{ t: hint, fg: c(FAINT) }];
    rows[H - 1] = paintRow(padCenter(hSegs, W), W, bg);
  }
  return rows;
}

/* ───────────────────────── 交互驱动 ───────────────────────── */

const ACTION_COUNT = 5;

/**
 * 全屏 Hub 主循环。
 * @param {{
 *   out?:object, inp?:object, items?:Array, type?:string, installed?:string[],
 *   loadCatalog?:Function, install?:Function, uninstall?:Function, getInstalled?:Function, fetchCommit?:Function,
 *   altScreen?:boolean, minW?:number, minH?:number, force?:boolean, fps?:number
 * }} opts
 * @returns {Promise<{ok:boolean, reason?:string, cancelled?:boolean, installed?:string[]}>}
 */
function playHub(opts = {}) {
  const out = opts.out || process.stdout;
  const inp = opts.inp || process.stdin;
  const cols = Number(out.columns) || 0;
  const rowsN = Number(out.rows) || 0;
  const minW = Number(opts.minW) > 0 ? Number(opts.minW) : MIN_W;
  const minH = Number(opts.minH) > 0 ? Number(opts.minH) : MIN_H;
  if (opts.force !== true && (!out.isTTY || ansi.colorLevel() <= 0 || cols < minW || rowsN < minH)) {
    return Promise.resolve({ ok: false, reason: 'not-tty' });
  }
  const altScreen = opts.altScreen !== false;

  return new Promise((resolve) => {
    let W = cols || 80;
    let H = rowsN || 24;
    let done = false;
    let timer = null;
    let lastRows = null;
    const startMs = Date.now();
    const write = (s) => { try { out.write(s); } catch (e) { /* 输出流已关闭 */ } };

    const state = {
      allItems: Array.isArray(opts.items) ? opts.items.slice() : [],
      items: [],
      index: null,
      sel: 0,
      scrollTop: 0,
      mode: 'list',
      query: '',
      input: '',
      type: opts.type === 'plugin' || opts.type === 'skill' ? opts.type : '',
      loading: true,
      error: '',
      status: '',
      statusColor: ACCENT,
      statusAt: -99,
      enterAt: 0,
      installed: new Set(Array.isArray(opts.installed) ? opts.installed : []),
      commitCache: {},
      actionSel: 0,
      nowMs: Date.now(),
      detailItem: null
    };
    const pendingEnrich = new Set();
    const elapsed = () => (Date.now() - startMs) / 1000;

    const setStatus = (text, colorHex) => {
      state.status = String(text || '');
      state.statusColor = colorHex || ACCENT;
      state.statusAt = elapsed();
    };

    const listVisible = () => {
      const lay = layoutFor(W, H, true);
      return Math.max(1, Math.floor(lay.listH / 2));
    };
    const ensureVisible = () => {
      const visible = listVisible();
      if (state.sel < state.scrollTop) state.scrollTop = state.sel;
      else if (state.sel >= state.scrollTop + visible) state.scrollTop = state.sel - visible + 1;
      if (state.scrollTop < 0) state.scrollTop = 0;
    };

    const requestEnrich = () => {
      const it = state.items[state.sel];
      if (!it || typeof opts.fetchCommit !== 'function') return;
      const key = itemKey(it);
      if (Object.prototype.hasOwnProperty.call(state.commitCache, key)) return;
      if (pendingEnrich.has(key)) return;
      pendingEnrich.add(key);
      Promise.resolve()
        .then(() => opts.fetchCommit(it))
        .then((info) => { state.commitCache[key] = info || null; })
        .catch(() => { state.commitCache[key] = null; })
        .finally(() => { pendingEnrich.delete(key); });
    };

    const refilter = (resetSel) => {
      state.items = filterItems(state.allItems, state);
      if (resetSel) { state.sel = 0; state.scrollTop = 0; }
      const max = Math.max(0, state.items.length - 1);
      state.sel = Math.max(0, Math.min(max, state.sel || 0));
      ensureVisible();
      requestEnrich();
    };

    const refreshInstalled = () => {
      if (typeof opts.getInstalled !== 'function') return;
      try {
        const list = opts.getInstalled();
        if (Array.isArray(list)) state.installed = new Set(list);
      } catch (e) { /* ignore */ }
    };

    const refresh = (force) => {
      if (typeof opts.loadCatalog !== 'function') { state.loading = false; return Promise.resolve(); }
      state.loading = true;
      state.error = '';
      return Promise.resolve()
        .then(() => opts.loadCatalog({ force: force === true }))
        .then((r) => {
          if (r && r.ok) {
            state.allItems = Array.isArray(r.items) ? r.items : [];
            state.index = r.index || null;
            state.error = '';
          } else {
            state.error = (r && r.error) || '加载失败';
          }
        })
        .catch((e) => { state.error = String(e && e.message || e); })
        .then(() => { state.loading = false; refilter(true); });
    };

    const doInstall = (global) => {
      const it = state.items[state.sel];
      if (!it || typeof opts.install !== 'function') return Promise.resolve();
      const which = global ? '全局' : '当前项目';
      setStatus(`正在安装 ${it.name} 到${which} …`, YELLOW);
      return Promise.resolve()
        .then(() => opts.install(it, { global: !!global }))
        .then((r) => {
          if (r && r.ok) {
            setStatus(`✅ 已安装${kindLabel(it)} ${it.name}${it.version ? '@' + it.version : ''}（${which}）`, GREEN);
            refreshInstalled();
          } else {
            setStatus('❌ 安装失败：' + ((r && r.error) || '未知错误'), ACCENT);
          }
        })
        .catch((e) => setStatus('❌ 安装失败：' + String(e && e.message || e), ACCENT));
    };

    const doUninstall = () => {
      const it = state.items[state.sel];
      if (!it || typeof opts.uninstall !== 'function') return Promise.resolve();
      setStatus(`正在卸载 ${it.name} …`, YELLOW);
      return Promise.resolve()
        .then(() => opts.uninstall(it))
        .then((r) => {
          if (r && r.ok) { setStatus(`✅ 已卸载 ${it.name}`, GREEN); refreshInstalled(); }
          else setStatus('❌ 卸载失败：' + ((r && r.error) || '未知错误'), ACCENT);
        })
        .catch((e) => setStatus('❌ 卸载失败：' + String(e && e.message || e), ACCENT));
    };

    const quit = (cancelled) => {
      cleanup();
      resolve({ ok: true, cancelled: !!cancelled, installed: Array.from(state.installed) });
    };

    const moveSel = (delta) => {
      if (!state.items.length) return;
      state.sel = Math.max(0, Math.min(state.items.length - 1, state.sel + delta));
      ensureVisible();
      requestEnrich();
    };

    const cycleType = () => {
      state.type = state.type === '' ? 'plugin' : state.type === 'plugin' ? 'skill' : '';
      refilter(true);
    };

    const runAction = (id) => {
      if (id === 'install-project') { state.mode = 'list'; doInstall(false); return; }
      if (id === 'install-global') { state.mode = 'list'; doInstall(true); return; }
      if (id === 'uninstall') { state.mode = 'list'; doUninstall(); return; }
      if (id === 'detail') { state.detailItem = state.items[state.sel] || null; state.mode = 'detail'; return; }
      state.mode = 'list';
    };

    const handleKey = (key, ch) => {
      const mode = state.mode;
      if (key === 'CTRL_C') { quit(true); return; }
      if (key === 'CHAR' && ch === 'q' && mode !== 'search') { quit(false); return; }

      if (mode === 'search') {
        if (key === 'ENTER') {
          state.query = state.input;
          state.mode = 'list';
          refilter(true);
          return;
        }
        if (key === 'ESC') {
          state.input = state.query;
          state.mode = 'list';
          refilter(false);
          return;
        }
        if (key === 'BACKSPACE') {
          state.input = Array.from(String(state.input || '')).slice(0, -1).join('');
          refilter(true);
          return;
        }
        if (key === 'CHAR' && ch && ch >= ' ') {
          state.input = String(state.input || '') + ch;
          refilter(true);
        }
        return;
      }

      if (mode === 'detail') {
        if (key === 'ESC' || key === 'ENTER' || key === 'CHAR' || key === 'BACKSPACE') state.mode = 'list';
        return;
      }

      if (mode === 'action') {
        const it = state.items[state.sel];
        const opts = actionOptions(it, state);
        const n = Array.isArray(opts) ? opts.length : ACTION_COUNT;
        if (key === 'UP' || (key === 'CHAR' && ch === 'k')) { state.actionSel = (Math.max(0, state.actionSel || 0) - 1 + n) % n; return; }
        if (key === 'DOWN' || (key === 'CHAR' && ch === 'j')) { state.actionSel = ((Math.max(0, state.actionSel || 0) + 1) % n); return; }
        if (key === 'ENTER') {
          const op = opts[Math.max(0, Math.min(n - 1, state.actionSel || 0))];
          if (op) runAction(op.id);
          return;
        }
        if (key === 'ESC') { state.mode = 'list'; return; }
        return;
      }

      // list 模式
      if (key === 'UP' || (key === 'CHAR' && ch === 'k')) { moveSel(-1); return; }
      if (key === 'DOWN' || (key === 'CHAR' && ch === 'j')) { moveSel(1); return; }
      if (key === 'PAGEUP' || key === '5~') { moveSel(-Math.max(1, listVisible() - 1)); return; }
      if (key === 'PAGEDOWN' || key === '6~') { moveSel(Math.max(1, listVisible() - 1)); return; }
      if (key === 'HOME') { state.sel = 0; ensureVisible(); requestEnrich(); return; }
      if (key === 'END') { state.sel = Math.max(0, state.items.length - 1); ensureVisible(); requestEnrich(); return; }
      if (key === 'ENTER') {
        if (state.items[state.sel]) { state.mode = 'action'; state.actionSel = 0; }
        return;
      }
      if (key === 'ESC') { quit(false); return; }
      if (key === 'CHAR') {
        if (ch === 's') { state.mode = 'search'; state.input = state.query || ''; return; }
        if (ch === 't') { cycleType(); return; }
        if (ch === 'r') { setStatus('正在刷新市场索引 …', YELLOW); refresh(true).then(() => setStatus('已刷新市场索引', GREEN)); return; }
        if (ch === 'i') { doInstall(false); return; }
        if (ch === 'u') { doUninstall(); return; }
        if (ch === 'p') { setStatus('发布：在终端运行 apicode hub publish <本地插件或技能目录> [--direct]（需要 GITHUB_TOKEN）', YELLOW); return; }
        if (ch === 'd') { state.detailItem = state.items[state.sel] || null; state.mode = 'detail'; return; }
      }
      if (key === 'TAB') { cycleType(); return; }
    };

    const feed = (chunk) => {
      const s = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
      if (!s) return;
      let i = 0;
      while (i < s.length && !done) {
        const ch = s[i];
        if (ch === '\x1b') {
          const rest = s.slice(i);
          let m;
          if ((m = /^\x1b\[<[0-9;]*[Mm]/.exec(rest))) { i += m[0].length; continue; }          // 鼠标上报：忽略
          if ((m = /^\x1b\[(A|B|H|F)/.exec(rest))) { handleKey({ A: 'UP', B: 'DOWN', H: 'HOME', F: 'END' }[m[1]]); i += m[0].length; continue; }
          if ((m = /^\x1b\[(5~|6~)/.exec(rest))) { handleKey(m[1] === '5~' ? 'PAGEUP' : 'PAGEDOWN'); i += m[0].length; continue; }
          if ((m = /^\x1bO(A|B|H|F)/.exec(rest))) { handleKey({ A: 'UP', B: 'DOWN', H: 'HOME', F: 'END' }[m[1]]); i += m[0].length; continue; }
          if ((m = /^\x1b\[[0-9;?]*[A-Za-z~]/.exec(rest))) { i += m[0].length; continue; }
          handleKey('ESC'); i += 1; continue;
        }
        if (ch === '\r' || ch === '\n') { handleKey('ENTER'); i++; continue; }
        if (ch === '\x7f' || ch === '\b') { handleKey('BACKSPACE'); i++; continue; }
        if (ch === '\t') { handleKey('TAB'); i++; continue; }
        if (ch === '\x03') { handleKey('CTRL_C'); i++; continue; }
        if (ch === '\x0e') { handleKey('DOWN'); i++; continue; }
        if (ch === '\x10') { handleKey('UP'); i++; continue; }
        if (ch >= ' ') { handleKey('CHAR', ch); i++; continue; }
        i++;
      }
    };
    const onData = (chunk) => feed(chunk);

    const cleanup = () => {
      if (done) return;
      done = true;
      if (timer) { clearInterval(timer); timer = null; }
      try { inp.removeListener('data', onData); } catch (e) { /* ignore */ }
      try {
        if (inp.isTTY && typeof inp.setRawMode === 'function') inp.setRawMode(!!opts._wasRaw);
      } catch (e) { /* ignore */ }
      try { process.removeListener('exit', onExit); } catch (e) { /* ignore */ }
      let seq = '\x1b[0m\x1b[?7h\x1b[?25h';
      if (altScreen) seq += '\x1b[?1049l';
      else seq += '\x1b[2J\x1b[H';
      write(seq);
    };
    const onExit = () => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      try { write('\x1b[0m\x1b[?7h\x1b[?25h' + (altScreen ? '\x1b[?1049l' : '')); } catch (e) { /* ignore */ }
    };

    const frame = () => {
      if (done) return;
      if (out.columns !== W || out.rows !== H) {
        W = Number(out.columns) || W;
        H = Number(out.rows) || H;
        lastRows = null;
      }
      const t = elapsed();
      state.nowMs = Date.now();
      let rowsArr;
      try { rowsArr = renderHub(state, t, W, H); } catch (e) { return; }
      if (!Array.isArray(rowsArr) || rowsArr.length !== H) return;
      let buf = '';
      if (!lastRows || lastRows.length !== H) buf += '\x1b[0m\x1b[2J';
      for (let r = 0; r < H; r++) {
        if (lastRows && lastRows[r] === rowsArr[r]) continue;
        const needErase = ansi.visWidth(rowsArr[r]) < W ? '\x1b[2K' : '';
        buf += `\x1b[${r + 1};1H${needErase}${rowsArr[r]}`;
      }
      if (buf) write(ansi.SYNC_ON + buf + ansi.SYNC_OFF);
      lastRows = rowsArr;
    };

    // 启动：进入全屏 → 监听按键 → 首次加载
    try { opts._wasRaw = !!(inp.isTTY && inp.isRaw); } catch (e) { opts._wasRaw = false; }
    write(altScreen ? '\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[0m\x1b[2J' : '\x1b[?25l\x1b[?7l\x1b[0m\x1b[2J');
    process.on('exit', onExit);
    try {
      if (inp.isTTY && typeof inp.setRawMode === 'function') inp.setRawMode(true);
      if (typeof inp.resume === 'function') inp.resume();
      inp.on('data', onData);
    } catch (e) { /* ignore */ }

    state.enterAt = 0;
    refreshInstalled();
    refilter(false);
    refresh(false);
    timer = setInterval(frame, Math.round(1000 / (Number(opts.fps) > 0 ? Number(opts.fps) : FPS)));
    frame();
  });
}

module.exports = {
  BG, ACCENT, CYAN, GREEN, YELLOW, TEXT, DIM, FAINT, MIN_W, MIN_H,
  relativeTime, formatDateTime, filterItems, layoutFor, wrapByWidth,
  buildDetailRows, buildActionRows, actionOptions, renderHub, playHub
};
