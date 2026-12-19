/**
 * apicode Hub 全屏界面（lusion.co 风格）：REPL 里的 /hub 与命令行 apicode -hub 使用。
 *
 * 不再挤在聊天输入框上方的选择面板里，而是切到整屏（备用屏）渲染：
 *   - 大字 HUB 流水灯字标 + 中心展开强调线 + 微动光点背景
 *   - 左侧列表：插件 / 技能、版本、贡献者、提交时间、简要内容
 *   - 右侧详情面板：完整描述、贡献者、提交时间（GitHub 最新提交）、提交说明、标签、目录、文件、安装状态
 *   - 键位：↑↓ / j k 选择 · Enter 操作 · i 安装到当前项目 · u 卸载 · s 搜索 · t 分类 · r 刷新 · p 发布 · q / Esc 退出
 *   - 鼠标：底部按钮栏（搜索 / 分类 / 刷新 / 安装 / 发布 / 退出）、单击条目选中、双击打开操作菜单、点击菜单项执行
 *   - 发布面板：选择本地插件目录、点击（或空格）勾选要发布的文件，点击「发布所选」提交 PR
 *
 * renderHub() 是纯函数（state + 时间 → H 行 ANSI 字符串），playHub() 负责备用屏、原始按键与异步加载 / 安装。
 */

const ansi = require('./tui/ansi');
const wordmark = require('./wordmark');
const pluginCreate = require('./plugin-create');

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

/* ───────────────────────── 发布面板 ───────────────────────── */

function formatSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

function publishButtons(pub) {
  const busy = !!(pub && pub.busy);
  return [
    { id: 'pub:all', label: '全选', key: 'a' }, { id: 'pub:none', label: '全不选', key: 'n' },
    { id: 'pub:invert', label: '反选', key: 'i' },
    { id: 'pub:go', label: busy ? '发布中…' : '发布所选', key: 'Enter' },
    { id: 'pub:back', label: '返回', key: 'Esc' }
  ];
}

/** 发布模式主区域：目录选择 + 文件勾选列表（行号从 listTop 开始，全部可点击） */
function renderPublishRows(state, ctx) {
  const { H, listTop, leftPad, fade, c, put, addHit, colA } = ctx;
  const pub = state.publish || {};
  const x0 = leftPad + 1;
  let yy = listTop;
  put(yy++, [{ t: ' '.repeat(x0) }, { t: 'PUBLISH', fg: c(ACCENT), bold: true }, { t: '  ·  选择要发布的本地插件 / 技能与文件', fg: c(DIM) }]);
  if (pub.loading) {
    put(yy++, [{ t: ' '.repeat(x0) }, { t: '正在扫描本地插件目录 …', fg: c(DIM) }]);
    return;
  }
  const dirs = Array.isArray(pub.dirs) ? pub.dirs : [];
  if (!dirs.length) {
    put(yy++, [{ t: ' '.repeat(x0) }, { t: '没有找到可发布的插件目录：目录里需要 apicode-plugin.json 或 SKILL.md', fg: c(ACCENT), bold: true }]);
    put(yy++, [{ t: ' '.repeat(x0) }, { t: '在插件目录里运行 apicode -hub，或用 apicode hub publish <目录> 发布', fg: c(DIM) }]);
    return;
  }
  // 目录切换按钮（chips）
  {
    const segs = [{ t: ' '.repeat(x0) }, { t: '目录  ', fg: c(DIM) }];
    let cx = x0 + 6;
    dirs.forEach((d, i) => {
      const label = ' ' + (d.label || d.name || d.dir || ('目录 ' + (i + 1))) + ' ';
      const w = ansi.visWidth(label);
      if (cx + w > colA - 1) return;
      const on = i === (pub.dirIdx || 0);
      segs.push({ t: label, fg: on ? c(BG) : c(TEXT), bg: on ? c(ACCENT) : c(PANEL), bold: on });
      addHit('pub:dir', i, cx, cx + w - 1, yy);
      cx += w;
      segs.push({ t: ' ' }); cx += 1;
    });
    put(yy++, segs);
  }
  // 选中目录信息
  const info = pub.info;
  if (pub.error && !(info && info.ok)) {
    put(yy++, [{ t: ' '.repeat(x0) }, { t: '无法读取：' + pub.error, fg: c(ACCENT) }]);
    return;
  }
  if (info && info.ok) {
    const files = Array.isArray(pub.files) ? pub.files : [];
    const checkedN = files.filter(f => f.checked).length;
    put(yy++, [
      { t: ' '.repeat(x0) },
      { t: (info.type === 'skill' ? '技能' : '插件') + ' ' + info.name + (info.version ? '@' + info.version : ''), fg: c(itTypeColor(info)), bold: true },
      { t: '  ·  ' + (info.author || '匿名') + '  ·  共 ' + files.length + ' 个文件  ·  已选 ' + checkedN + ' 个', fg: c(DIM) }
    ]);
  }
  yy++;
  // 文件列表（可滚动）
  const files = Array.isArray(pub.files) ? pub.files : [];
  const filesTop = yy;
  const visible = Math.max(1, H - 2 - filesTop);
  const fileSel = Math.max(0, Math.min(files.length - 1, Number(pub.fileSel) || 0));
  let scroll = Math.max(0, Number(pub.fileScroll) || 0);
  if (fileSel < scroll) scroll = fileSel;
  if (fileSel >= scroll + visible) scroll = fileSel - visible + 1;
  scroll = Math.max(0, Math.min(Math.max(0, files.length - visible), scroll));
  if (pub.fileScroll !== scroll) pub.fileScroll = scroll;
  for (let j = 0; j < visible; j++) {
    const idx = scroll + j;
    const f = files[idx];
    if (!f) break;
    const on = idx === fileSel;
    const rowBg = on ? ansi.mixHex(BG, PANEL_SEL, 0.9 * fade) : BG;
    const box = f.checked ? '[x]' : '[ ]';
    const segs = [
      { t: ' '.repeat(x0) },
      { t: box + ' ', fg: f.checked ? c(GREEN) : c(FAINT), bold: true },
      { t: f.rel, fg: f.checked ? c(TEXT) : c(DIM), bold: on },
      { t: '  ' + (f.size != null ? formatSize(f.size) : ''), fg: c(FAINT) }
    ];
    const yy2 = filesTop + j;
    put(yy2, segs, rowBg);
    addHit('pub:file', idx, 0, colA - 1, yy2);
  }
  if (!files.length) put(filesTop, [{ t: ' '.repeat(x0) }, { t: '（目录里没有可发布的文件）', fg: c(DIM) }]);
}

/* ───────────────────────── 创建面板 ───────────────────────── */

function createButtons() {
  return [{ id: 'create:go', label: '创建', key: 'Enter' }, { id: 'create:back', label: '返回', key: 'Esc' }];
}

/** 创建模式主区域：名称 / 类型 / 模板 / 描述，均可鼠标点击 */
function renderCreateRows(state, ctx) {
  const { H, listTop, leftPad, fade, c, put, addHit, colA } = ctx;
  const cr = state.create || {};
  const x0 = leftPad + 1;
  const field = cr.field === 'desc' ? 'desc' : 'name';
  const type = cr.type === 'skill' ? 'skill' : 'plugin';
  const template = cr.template || (type === 'skill' ? 'skill' : 'tool');
  let yy = listTop;
  put(yy++, [{ t: ' '.repeat(x0) }, { t: 'CREATE', fg: c(ACCENT), bold: true }, { t: '  ·  创建你自己的插件 / 技能，创建后回到聊天区继续制作', fg: c(DIM) }]);
  yy++;
  // 名称输入框
  {
    const on = field === 'name';
    const val = String(cr.name || '');
    const segs = [
      { t: ' '.repeat(x0) },
      { t: '名称  ', fg: on ? c(TEXT) : c(DIM), bold: on },
      { t: ' ' + val + (on ? '▌' : '') + ' ', fg: c(TEXT), bg: c(on ? PANEL_SEL : PANEL), bold: true },
      { t: '  小写字母 / 数字 / - _（创建目录与命令名）', fg: c(FAINT) }
    ];
    put(yy, segs, BG);
    addHit('create:field', 'name', 0, colA - 1, yy);
    yy++;
  }
  // 类型按钮
  {
    const segs = [{ t: ' '.repeat(x0) }, { t: '类型  ', fg: c(DIM) }];
    let cx = x0 + 6;
    for (const [id, label] of [['plugin', ' 插件 '], ['skill', ' 技能 ']]) {
      const on = type === id;
      const w = ansi.visWidth(label);
      segs.push({ t: label, fg: on ? c(BG) : c(TEXT), bg: on ? c(ACCENT) : c(PANEL), bold: true });
      addHit('create:type', id, cx, cx + w - 1, yy);
      cx += w;
      segs.push({ t: ' ' }); cx += 1;
    }
    put(yy, segs, BG);
    yy++;
  }
  // 模板按钮（仅插件）
  if (type === 'plugin') {
    const segs = [{ t: ' '.repeat(x0) }, { t: '模板  ', fg: c(DIM) }];
    let cx = x0 + 6;
    for (const tpl of pluginCreate.TEMPLATES) {
      const label = ' ' + tpl.label + ' ';
      const w = ansi.visWidth(label);
      if (cx + w > colA - 1) break;
      const on = template === tpl.id;
      segs.push({ t: label, fg: on ? c(BG) : c(TEXT), bg: on ? c(ACCENT) : c(PANEL), bold: true });
      addHit('create:template', tpl.id, cx, cx + w - 1, yy);
      cx += w;
      segs.push({ t: ' ' }); cx += 1;
    }
    put(yy, segs, BG);
    yy++;
  } else {
    put(yy, [{ t: ' '.repeat(x0) }, { t: '模板  技能：SKILL.md（Markdown 指令）', fg: c(FAINT) }], BG);
    yy++;
  }
  // 描述输入框
  {
    const on = field === 'desc';
    const val = String(cr.desc || '');
    const maxW = Math.max(10, colA - x0 - 14);
    const shown = ansi.visWidth(val) > maxW ? ansi.clipPlain(val, maxW).text : val;
    const segs = [
      { t: ' '.repeat(x0) },
      { t: '描述  ', fg: on ? c(TEXT) : c(DIM), bold: on },
      { t: ' ' + shown + (on ? '▌' : '') + ' ', fg: c(TEXT), bg: c(on ? PANEL_SEL : PANEL) },
      { t: '  一句话说明插件用途', fg: c(FAINT) }
    ];
    put(yy, segs, BG);
    addHit('create:field', 'desc', 0, colA - 1, yy);
    yy++;
  }
  yy++;
  // 预览
  const nm = pluginCreate.normalizeName(cr.name) || 'my-plugin';
  const files = type === 'skill' ? 'SKILL.md、README.md' : 'apicode-plugin.json、index.js、README.md';
  put(yy++, [{ t: ' '.repeat(x0) }, { t: '将创建  ', fg: c(DIM) }, { t: './' + nm + '/', fg: c(TEXT), bold: true }, { t: '  ·  ' + files, fg: c(DIM) }]);
  put(yy++, [{ t: ' '.repeat(x0) }, { t: '创建后 Hub 会关闭并回到聊天区，可直接告诉 apicode 你的需求让它编写；完成后用 /publish 发布到插件市场或自己使用', fg: c(FAINT) }]);
  if (cr.error) put(yy++, [{ t: ' '.repeat(x0) }, { t: '❌ ' + cr.error, fg: c(ACCENT), bold: true }]);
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
  // 可点击区域（鼠标命中测试用）：由 playHub 传入 state.hits 数组并在此填充
  const hits = Array.isArray(state.hits) ? state.hits : null;
  if (hits) hits.length = 0;
  const addHit = (id, arg, x0, x1, y0, y1) => {
    if (!hits) return;
    const ya = y0 == null ? y1 : y0, yb = y1 == null ? y0 : y1;
    if (x1 >= x0 && yb >= ya) hits.push({ id, arg, x0, x1, y0: ya, y1: yb });
  };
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
  const showList = state.mode !== 'detail' && state.mode !== 'publish' && state.mode !== 'create';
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
      addHit('item', idx, 0, colA - 1, yy, yy + 1);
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
    if (state.mode === 'action') {
      const n = actionOptions(items[sel], state).length;
      for (let k = 0; k < n; k++) addHit('action', k, colA, W - 1, listTop + 2 + k * 2);
    }
  }

  if (state.mode === 'publish') {
    renderPublishRows(state, { W, H, listTop, leftPad, fade, c, put, addHit, colA });
  } else if (state.mode === 'create') {
    renderCreateRows(state, { W, H, listTop, leftPad, fade, c, put, addHit, colA });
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
    const n = actionOptions(items[sel], state).length;
    for (let k = 0; k < n; k++) addHit('action', k, leftPad + 2, W - 1, listTop + 2 + k * 2);
  }

  // ── 状态提示（安装结果 / 发布提示等，4 秒渐隐）或键位提示 ──
  let hint;
  if (state.mode === 'search') hint = '输入关键字过滤 · Enter 确认 · Esc 取消 · Backspace 删除';
  else if (state.mode === 'action') hint = '↑↓ 选择 · Enter 确认 · Esc 返回列表 · q 退出';
  else if (state.mode === 'detail') hint = '任意键或点击「返回」回到列表 · q 退出';
  else if (state.mode === 'publish') hint = '点击文件或空格勾选 · ←→ 切换目录 · a 全选 · n 全不选 · i 反选 · Enter 发布 · Esc 返回';
  else if (state.mode === 'create') hint = '输入文字编辑当前字段 · 点击字段 / Tab 切换 · 点击类型与模板 · Enter 创建 · Esc 返回';
  else hint = '点击条目选择（双击操作）· ↑↓ 选择 · Enter 操作 · s 搜索 · p 发布 · q 退出';
  let statusShown = false;
  if (state.status) {
    const age = time - (Number(state.statusAt) || 0);
    if (age >= 0 && age < 4.5) {
      const a = age > 3.5 ? 1 - (age - 3.5) : 1;
      const col = ansi.mixHex(bg, state.statusColor || ACCENT, a * fade);
      const msg = ' ' + String(state.status) + ' ';
      const seg = ansi.visWidth(msg) > W - 4 ? ansi.clipPlain(msg, W - 5).text + '…' : msg;
      rows[H - 2] = paintRow(padCenter([{ t: seg.trim(), fg: col, bold: true }], W), W, bg);
      statusShown = true;
    }
  }
  if (!statusShown && H - 2 >= 0) {
    const hw = ansi.visWidth(hint);
    const hSegs = hw > W - 4 ? [{ t: ansi.clipPlain(hint, W - 5).text + '…', fg: c(FAINT) }] : [{ t: hint, fg: c(FAINT) }];
    rows[H - 2] = paintRow(padCenter(hSegs, W), W, bg);
  }

  // ── 底部按钮栏（可鼠标点击）──
  if (H - 1 >= 0) {
    let btns;
    if (state.mode === 'search') btns = [{ id: 'btn:back', label: '取消', key: 'Esc' }, { id: 'btn:enter', label: '确认搜索', key: 'Enter' }];
    else if (state.mode === 'action' || state.mode === 'detail') btns = [{ id: 'btn:back', label: '返回列表', key: 'Esc' }];
    else if (state.mode === 'publish') btns = publishButtons(state.publish);
    else if (state.mode === 'create') btns = createButtons();
    else btns = [
      { id: 'btn:search', label: '搜索', key: 's' }, { id: 'btn:type', label: '分类', key: 't' },
      { id: 'btn:refresh', label: '刷新', key: 'r' }, { id: 'btn:install', label: '安装', key: 'i' },
      { id: 'btn:create', label: '创建', key: 'n' }, { id: 'btn:publish', label: '发布', key: 'p' }, { id: 'btn:quit', label: '退出', key: 'q' }
    ];
    const fmt = (b, withKey) => ` ${b.label}${withKey && b.key ? ' ' + b.key : ''} `;
    let withKey = true;
    let labels = btns.map(b => fmt(b, true));
    let total = labels.reduce((n, s) => n + ansi.visWidth(s), 0) + (btns.length - 1);
    if (total > W - 2) {
      withKey = false;
      labels = btns.map(b => fmt(b, false));
      total = labels.reduce((n, s) => n + ansi.visWidth(s), 0) + (btns.length - 1);
    }
    let startX = Math.max(0, Math.floor((W - total) / 2));
    const segs = [{ t: ' '.repeat(startX) }];
    let cx = startX;
    for (let k = 0; k < btns.length; k++) {
      if (cx >= W) break;
      const lab = labels[k];
      const w = ansi.visWidth(lab);
      const room = Math.min(w, W - cx);
      const isGo = btns[k].id === 'pub:go' || btns[k].id === 'create:go';
      segs.push({ t: room < w ? ansi.clipPlain(lab, room).text : lab, fg: c(isGo ? BG : TEXT), bg: c(isGo ? ACCENT : PANEL), bold: true });
      addHit(btns[k].id, null, cx, cx + room - 1, H - 1);
      cx += w;
      if (k < btns.length - 1) { segs.push({ t: ' ', bg: c(BG) }); cx += 1; }
    }
    rows[H - 1] = paintRow(segs, W, bg);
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
      detailItem: null,
      hits: [],
      publish: null,
      create: null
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

    /* ── 发布面板 ── */
    const openPublish = () => {
      state.mode = 'publish';
      state.publish = { loading: true, dirs: [], dirIdx: 0, dir: '', info: null, files: [], fileSel: 0, fileScroll: 0, busy: false, error: '' };
      const pub = state.publish;
      Promise.resolve()
        .then(() => (typeof opts.scanPublishDirs === 'function' ? opts.scanPublishDirs() : []))
        .then((dirs) => {
          if (state.publish !== pub) return;
          pub.loading = false;
          pub.dirs = Array.isArray(dirs) ? dirs : [];
          if (pub.dirs.length) selectPublishDir(0);
        })
        .catch((e) => { if (state.publish === pub) { pub.loading = false; pub.error = String(e && e.message || e); } });
    };
    const selectPublishDir = (i) => {
      const pub = state.publish;
      if (!pub || !pub.dirs[i]) return;
      pub.dirIdx = i; pub.dir = pub.dirs[i].dir; pub.info = null; pub.files = []; pub.fileSel = 0; pub.fileScroll = 0; pub.error = '';
      let insp = null;
      try { insp = typeof opts.inspectPublishDir === 'function' ? opts.inspectPublishDir(pub.dir) : null; } catch (e) { insp = { ok: false, error: String(e && e.message || e) }; }
      if (insp && insp.ok) {
        pub.info = insp;
        const sizes = insp.sizes || {};
        pub.files = (insp.files || []).map(rel => ({ rel, checked: true, size: sizes[rel] }));
      } else {
        pub.error = (insp && insp.error) || '无法读取目录';
      }
    };
    const publishFiles = () => {
      const pub = state.publish;
      return pub && Array.isArray(pub.files) ? pub.files : [];
    };
    const togglePublishFile = (i) => {
      const f = publishFiles()[i];
      if (f) f.checked = !f.checked;
    };
    const setAllPublishFiles = (fn) => { publishFiles().forEach((f, i) => { f.checked = !!fn(f, i); }); };
    const doPublish = () => {
      const pub = state.publish;
      if (!pub || pub.busy) return Promise.resolve();
      if (!pub.info || !pub.info.ok) { setStatus('❌ 没有可发布的目录', ACCENT); return Promise.resolve(); }
      const selected = pub.files.filter(f => f.checked).map(f => f.rel);
      if (!selected.length) { setStatus('❌ 请至少勾选一个文件', ACCENT); return Promise.resolve(); }
      if (pub.info.type === 'plugin') {
        const need = ['apicode-plugin.json'];
        const miss = need.filter(n => !selected.includes(n));
        if (miss.length) { setStatus('❌ 必须勾选：' + miss.join('、'), ACCENT); return Promise.resolve(); }
      } else if (!selected.includes('SKILL.md')) {
        setStatus('❌ 必须勾选：SKILL.md', ACCENT); return Promise.resolve();
      }
      if (typeof opts.publish !== 'function') { setStatus('❌ 当前环境不支持发布', ACCENT); return Promise.resolve(); }
      pub.busy = true;
      setStatus(`正在发布 ${pub.info.name}（${selected.length} 个文件）…`, YELLOW);
      return Promise.resolve()
        .then(() => opts.publish(pub.dir, { files: selected, type: pub.info.type, name: pub.info.name }))
        .then((r) => {
          pub.busy = false;
          if (r && r.ok) {
            setStatus(`✅ 已发布 ${pub.info.name}${r.version ? '@' + r.version : ''}：${r.prUrl || r.branch || r.commit || '已提交'}`, GREEN);
            if (state.publish === pub) state.mode = 'list';
            refresh(true);
          } else {
            const msg = '❌ 发布失败：' + ((r && r.error) || '未知错误');
            pub.result = msg;
            setStatus(msg, ACCENT);
          }
        })
        .catch((e) => { pub.busy = false; setStatus('❌ 发布失败：' + String(e && e.message || e), ACCENT); });
    };

    /* ── 创建面板 ── */
    const openCreate = () => {
      state.mode = 'create';
      state.create = { name: '', desc: '', type: 'plugin', template: 'tool', field: 'name', error: '' };
    };
    const doCreate = () => {
      const cr = state.create;
      if (!cr) return;
      const name = pluginCreate.normalizeName(cr.name);
      if (!name) { cr.error = '请先输入名称'; setStatus('❌ 请先输入名称', ACCENT); return; }
      const bad = pluginCreate.validateName(name);
      if (bad) { cr.error = '名称不合法：' + bad; setStatus('❌ 名称不合法：' + bad, ACCENT); return; }
      if (typeof opts.createPlugin !== 'function') { cr.error = '当前环境不支持创建'; return; }
      let r;
      try { r = opts.createPlugin({ name, desc: cr.desc, type: cr.type === 'skill' ? 'skill' : 'plugin', template: cr.template }); } catch (e) { r = { ok: false, error: String(e && e.message || e) }; }
      if (!r || !r.ok) { cr.error = (r && r.error) || '创建失败'; setStatus('❌ 创建失败：' + cr.error, ACCENT); return; }
      cleanup();
      resolve({ ok: true, cancelled: false, installed: Array.from(state.installed), created: r });
    };

    /* ── 鼠标点击 ── */
    let lastClick = { idx: -1, at: 0 };
    const dispatchClick = (hit) => {
      if (!hit) return;
      const id = hit.id;
      if (id === 'item') {
        const idx = hit.arg;
        if (!state.items[idx]) return;
        const now = Date.now();
        const dbl = state.sel === idx && lastClick.idx === idx && now - lastClick.at < 450;
        lastClick = { idx, at: now };
        if (dbl) { state.mode = 'action'; state.actionSel = 0; return; }
        if (state.sel !== idx) { state.sel = idx; ensureVisible(); requestEnrich(); }
        return;
      }
      if (id === 'action') {
        const opts2 = actionOptions(state.items[state.sel], state);
        const op = opts2[hit.arg];
        if (op) { state.actionSel = hit.arg; runAction(op.id); }
        return;
      }
      if (id === 'btn:search') { state.mode = 'search'; state.input = state.query || ''; return; }
      if (id === 'btn:type') { cycleType(); return; }
      if (id === 'btn:refresh') { setStatus('正在刷新市场索引 …', YELLOW); refresh(true).then(() => setStatus('已刷新市场索引', GREEN)); return; }
      if (id === 'btn:install') { doInstall(false); return; }
      if (id === 'btn:uninstall') { doUninstall(); return; }
      if (id === 'btn:publish') { openPublish(); return; }
      if (id === 'btn:create') { openCreate(); return; }
      if (id === 'btn:quit') { quit(false); return; }
      if (id === 'create:field') { if (state.create) state.create.field = hit.arg === 'desc' ? 'desc' : 'name'; return; }
      if (id === 'create:type') { if (state.create) { state.create.type = hit.arg === 'skill' ? 'skill' : 'plugin'; if (state.create.type === 'skill') state.create.template = 'skill'; else if (state.create.template === 'skill') state.create.template = 'tool'; } return; }
      if (id === 'create:template') { if (state.create) state.create.template = hit.arg; return; }
      if (id === 'create:go') { doCreate(); return; }
      if (id === 'create:back') { state.mode = 'list'; return; }
      if (id === 'btn:back') {
        if (state.mode === 'search') state.input = state.query;
        state.mode = 'list';
        if (state.mode === 'list' && state.detailItem) state.detailItem = null;
        return;
      }
      if (id === 'btn:enter') { handleKey('ENTER'); return; }
      if (id === 'pub:dir') { selectPublishDir(hit.arg); return; }
      if (id === 'pub:file') {
        togglePublishFile(hit.arg);
        if (state.publish) state.publish.fileSel = hit.arg;
        return;
      }
      if (id === 'pub:all') { setAllPublishFiles(() => true); return; }
      if (id === 'pub:none') { setAllPublishFiles(() => false); return; }
      if (id === 'pub:invert') { setAllPublishFiles((f) => !f.checked); return; }
      if (id === 'pub:go') { doPublish(); return; }
      if (id === 'pub:back') { state.mode = 'list'; return; }
    };
    const handleMouse = (b, x, y, press) => {
      if (b === 64 || b === 65) { // 滚轮
        const d = b === 64 ? -3 : 3;
        if (state.mode === 'list') moveSel(d);
        else if (state.mode === 'publish' && state.publish && state.publish.files && state.publish.files.length) {
          state.publish.fileSel = Math.max(0, Math.min(state.publish.files.length - 1, (state.publish.fileSel || 0) + d));
        }
        return;
      }
      if (!press) return;
      if ((b & 32) || (b & 64)) return; // 移动 / 扩展滚轮忽略
      if (b === 2) { // 右键：返回列表 / 退出
        if (state.mode !== 'list' && state.mode !== 'search') { state.mode = 'list'; return; }
        return;
      }
      if (b !== 0) return;
      const hits = Array.isArray(state.hits) ? state.hits : [];
      for (let i = hits.length - 1; i >= 0; i--) {
        const h = hits[i];
        if (x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1) { dispatchClick(h); return; }
      }
    };

    const handleKey = (key, ch) => {
      const mode = state.mode;
      if (key === 'CTRL_C') { quit(true); return; }
      if (key === 'CHAR' && ch === 'q' && mode !== 'search' && mode !== 'create') { quit(false); return; }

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

      if (mode === 'create') {
        const cr = state.create;
        if (!cr) { state.mode = 'list'; return; }
        if (key === 'ESC') { state.mode = 'list'; return; }
        if (key === 'ENTER') { doCreate(); return; }
        if (key === 'TAB' || key === 'UP' || key === 'DOWN') { cr.field = cr.field === 'desc' ? 'name' : 'desc'; return; }
        if (key === 'BACKSPACE') { const f = cr.field === 'desc' ? 'desc' : 'name'; cr[f] = Array.from(String(cr[f] || '')).slice(0, -1).join(''); cr.error = ''; return; }
        if (key === 'CHAR' && ch && ch >= ' ') {
          const f = cr.field === 'desc' ? 'desc' : 'name';
          cr[f] = String(cr[f] || '') + ch;
          cr.error = '';
        }
        return;
      }

      if (mode === 'publish') {
        const pub = state.publish;
        if (!pub) { state.mode = 'list'; return; }
        const files = Array.isArray(pub.files) ? pub.files : [];
        if (key === 'UP' || (key === 'CHAR' && ch === 'k')) { if (files.length) pub.fileSel = Math.max(0, (pub.fileSel || 0) - 1); return; }
        if (key === 'DOWN' || (key === 'CHAR' && ch === 'j')) { if (files.length) pub.fileSel = Math.min(files.length - 1, (pub.fileSel || 0) + 1); return; }
        if (key === 'LEFT' || (key === 'CHAR' && ch === '[')) { if (pub.dirs && pub.dirs.length) selectPublishDir((pub.dirIdx - 1 + pub.dirs.length) % pub.dirs.length); return; }
        if (key === 'RIGHT' || (key === 'CHAR' && ch === ']')) { if (pub.dirs && pub.dirs.length) selectPublishDir((pub.dirIdx + 1) % pub.dirs.length); return; }
        if (key === 'ENTER') { doPublish(); return; }
        if (key === 'ESC') { state.mode = 'list'; return; }
        if (key === 'CHAR') {
          if (ch === ' ') { togglePublishFile(pub.fileSel || 0); return; }
          if (ch === 'a') { setAllPublishFiles(() => true); return; }
          if (ch === 'n') { setAllPublishFiles(() => false); return; }
          if (ch === 'i') { setAllPublishFiles((f) => !f.checked); return; }
        }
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
        if (ch === 'p') { openPublish(); return; }
        if (ch === 'n') { openCreate(); return; }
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
          if ((m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest))) {                               // SGR 鼠标
            handleMouse(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - 1, m[4] === 'M');
            i += m[0].length; continue;
          }
          if ((m = /^\x1b\[(A|B|C|D|H|F)/.exec(rest))) { handleKey({ A: 'UP', B: 'DOWN', C: 'RIGHT', D: 'LEFT', H: 'HOME', F: 'END' }[m[1]]); i += m[0].length; continue; }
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
      let seq = '\x1b[0m\x1b[?1000l\x1b[?1006l\x1b[?7h\x1b[?25h';
      if (altScreen) seq += '\x1b[?1049l';
      else seq += '\x1b[2J\x1b[H';
      write(seq);
    };
    const onExit = () => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      try { write('\x1b[0m\x1b[?1000l\x1b[?1006l\x1b[?7h\x1b[?25h' + (altScreen ? '\x1b[?1049l' : '')); } catch (e) { /* ignore */ }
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
    const mouseOn = opts.mouse !== false;
    write((altScreen ? '\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[0m\x1b[2J' : '\x1b[?25l\x1b[?7l\x1b[0m\x1b[2J') + (mouseOn ? '\x1b[?1000h\x1b[?1006h' : ''));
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
  buildDetailRows, buildActionRows, actionOptions, renderHub, renderPublishRows, publishButtons, renderCreateRows, createButtons, playHub
};
