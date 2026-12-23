/**
 * apicode Hub 全屏界面的纯渲染层（与交互驱动 src/hub-ui.js 分离）：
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
  const integN = item.integrity && typeof item.integrity === 'object' ? Object.keys(item.integrity).length : 0;
  addKV('完整性', integN ? `SHA-256 哈希白名单（${integN} 个文件）` : '未提供哈希（安装时不可验证）', integN ? GREEN : ACCENT);
  addKV('签名', item.signature && item.signature.keyId ? `已签名（${item.signature.alg || 'ed25519'} · ${item.signature.keyId}）` : '未签名', item.signature ? CYAN : DIM);
  addKV('状态', installed ? '已安装' : '未安装', installed ? GREEN : DIM);
  return out;
}

/** 安装确认面板：展示文件 diff（+ 新增 / ~ 修改 / = 不变）、哈希与签名状态 */
function renderConfirmRows(state, ctx) {
  const { H, listTop, leftPad, fade, c, put, addHit, colA } = ctx;
  const cf = state.confirm || {};
  const p = cf.preview || {};
  const x0 = leftPad + 1;
  let yy = listTop;
  const kind = p.type === 'skill' ? '技能' : '插件';
  const scope = p.targetScope === 'global' ? '全局' : '当前项目';
  put(yy++, [
    { t: ' '.repeat(x0) },
    { t: 'CONFIRM', fg: c(ACCENT), bold: true },
    { t: '  ·  安装' + kind + ' ', fg: c(DIM) },
    { t: (p.name || '') + (p.version ? '@' + p.version : ''), fg: c(TEXT), bold: true },
    { t: ' → ' + scope, fg: c(GREEN), bold: true }
  ]);
  if (cf.loading) {
    put(yy++, [{ t: ' '.repeat(x0) }, { t: '正在下载并校验文件（SHA-256 / 签名）…', fg: c(DIM) }]);
    return;
  }
  if (cf.error) {
    put(yy++, [{ t: ' '.repeat(x0) }, { t: '❌ ' + cf.error, fg: c(ACCENT), bold: true }]);
    return;
  }
  const files = Array.isArray(p.files) ? p.files : [];
  const cnt = { new: 0, modified: 0, unchanged: 0 };
  for (const f of files) cnt[f.changed] = (cnt[f.changed] || 0) + 1;
  put(yy++, [
    { t: ' '.repeat(x0) },
    { t: (p.author || '匿名') + '  ·  ', fg: c(DIM) },
    { t: '完整性 ' + (files.length && files.every(f => /^sha256-/.test(String(f.integrity || ''))) ? '✓ SHA-256' : '✗ 缺失'), fg: files.length && files.every(f => /^sha256-/.test(String(f.integrity || ''))) ? c(GREEN) : c(ACCENT), bold: true },
    { t: '  ·  ', fg: c(FAINT) },
    { t: p.signed ? '签名 ✓ ' + (p.signatureKeyId || '') : '签名 未签名', fg: p.signed ? c(CYAN) : c(DIM), bold: !!p.signed }
  ]);
  put(yy++, [{ t: ' '.repeat(x0) }, { t: '目标目录  ' + (p.targetDir || ''), fg: c(DIM) }]);
  put(yy++, [
    { t: ' '.repeat(x0) },
    { t: `文件 ${files.length} 个：`, fg: c(TEXT) },
    { t: `+ 新增 ${cnt.new || 0}  `, fg: c(GREEN) },
    { t: `~ 修改 ${cnt.modified || 0}  `, fg: c(YELLOW) },
    { t: `= 不变 ${cnt.unchanged || 0}`, fg: c(DIM) },
    ...(p.existing && p.existingVersion ? [{ t: '  ·  已装版本 ' + p.existingVersion, fg: c(FAINT) }] : [])
  ]);
  yy++;
  const visible = Math.max(1, H - 4 - yy);
  const shown = files.slice(0, visible);
  for (const f of shown) {
    const mark = f.changed === 'new' ? { t: '+ ', fg: c(GREEN), bold: true } : f.changed === 'modified' ? { t: '~ ', fg: c(YELLOW), bold: true } : { t: '= ', fg: c(FAINT) };
    const sha = String(f.integrity || '').replace(/^sha256-/, '').slice(0, 10);
    put(yy++, [
      { t: ' '.repeat(x0 + 2) }, mark,
      { t: f.rel, fg: f.changed === 'unchanged' ? c(DIM) : c(TEXT), bold: f.changed !== 'unchanged' },
      { t: '  ' + formatSize(f.bytes), fg: c(FAINT) },
      { t: sha ? '  sha256:' + sha + '…' : '  （无哈希）', fg: c(FAINT) }
    ]);
  }
  if (files.length > shown.length) put(yy++, [{ t: ' '.repeat(x0 + 2) }, { t: `… 还有 ${files.length - shown.length} 个文件`, fg: c(FAINT) }]);
}

function itTypeColor(it) {
  return it && it.type === 'skill' ? CYAN : ACCENT;
}

function actionOptions(item, state) {
  const installed = !!(state.installed && state.installed.has && state.installed.has(item && item.name));
  return [
    { id: 'install-project', label: '安装到当前项目', desc: '装入 .apicode/，仅当前项目生效' },
    { id: 'install-global', label: '安装到全局', desc: `装入 ${require('./paths').displayDir()}/，所有项目可用` },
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
  const showList = state.mode !== 'detail' && state.mode !== 'publish' && state.mode !== 'create' && state.mode !== 'confirm';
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
  } else if (state.mode === 'confirm') {
    renderConfirmRows(state, { W, H, listTop, leftPad, fade, c, put, addHit, colA });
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
  else if (state.mode === 'confirm') hint = '安装前确认：Enter / y 确认安装 · Esc / n 取消';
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
    else if (state.mode === 'confirm') btns = [{ id: 'confirm:go', label: '确认安装', key: 'Enter' }, { id: 'confirm:back', label: '取消', key: 'Esc' }];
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

module.exports = {
  BG, PANEL, PANEL_SEL, ACCENT, CYAN, MAGENTA, GREEN, YELLOW, TEXT, DIM, FAINT,
  MIN_W, MIN_H, FPS, TITLE, SUBTITLE, MARKETPLACE_LABEL,
  clamp01, easeOutCubic, easeOutExpo, easeInOutCubic, paintRow, padCenter, wrapByWidth,
  parseTime, relativeTime, formatDateTime, itemKey, kindLabel, itemAuthor, itemUpdated,
  filterItems, layoutFor, itTypeColor, formatSize, actionOptions, buildDetailRows, buildActionRows,
  publishButtons, renderPublishRows, createButtons, renderCreateRows, renderConfirmRows, renderHub
};
