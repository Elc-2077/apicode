/**
 * REPL 底部固定输入框界面（全屏备用屏 TUI） —— 控制器
 *
 * 职责：接管终端输入（键盘 + 鼠标），维护对话正文 / 输入行 / 候选面板 / 确认卡片状态，
 * 按帧调用 src/tui/dock-renderer.js 的 renderFrame()，只重写发生变化的行（差分刷新）。
 * 业务逻辑（发消息、工具调用、命令处理）全部留在 bin/cli.js，通过 opts 回调注入：
 *
 *   opts.commands       斜杠命令列表 [{cmd, desc}]（与旧界面一致，用于 / 面板）
 *   opts.skills()       返回当前技能列表（config.skills）
 *   opts.pendingNames() / opts.loadedNames()   面板状态标记
 *   opts.onSubmit(text) 用户回车提交（普通消息或 / 命令）；返回 Promise 时界面不阻塞输入处理
 *   opts.onAbort()      处理中按 Esc（cli 负责 abortController.abort()）
 *   opts.onAcceptItem(item)  斜杠面板选中了某条（cli 负责填命令或 queueSkill）
 *
 * 与旧 REPLFixedUI 的兼容面：config / styleId / uiPrefix / sessionStats / inputBuffer 属性，
 * setUiStyle / init / printHeader / printStats / drawInputLine / print / updateStats /
 * showError / showInfo / cleanup 方法；另外新增 stream/endStream/setBusy/setBusyLabel/
 * confirm/pick 供新链路使用。非 TTY 时 bin/cli.js 仍走旧的 REPLFixedUI。
 *
 * 备用屏退出与光标恢复只在 cleanup() 里做一次（幂等）；Ctrl+C / /quit / 异常路径都要调它。
 */

const chalk = require('chalk');
const fs = require('fs');
const hunkReview = require('./hunk-review');
const toolRuns = require('./tui/tool-runs');
const { styleTag, uiPrefixFor, DEFAULT_STYLE } = require('./styles');
const skillPanel = require('./skill-panel');
const fileCompletion = require('./tui/file-completion');
const { shouldAnimate } = require('./boot-anim');
const {
  RESET, SYNC_ON, SYNC_OFF, wrapAnsi, clipPlain, styleText, visWidth
} = require('./tui/ansi');
const { InputModel, caretFromVisual, inputView } = require('./tui/input-model');
const { normalizeDroppedText, quotePath } = require('./file-drop');
const { readClipboard, readClipboardImage } = require('./clipboard');
const { normalizeReasoningEffort } = require('./reasoning');
const { normalizeMode } = require('./modes');
const { PasteStore, PASTE_FOLD_THRESHOLD } = require('./paste-fold');
const wordmark = require('./wordmark');
const {
  PAL, DOCK_H, FIELD_LEFT, FIELD_RIGHT_PAD, panelBodyRows, todoPanelHeight, renderFrame, confirmLayout
} = require('./tui/dock-renderer');

const FRAME_MS = 33;          // 动画帧间隔（约 30fps）
const INTRO_FRAME_MS = 16;    // 对话衔接动画期间提高帧率（约 60fps），滑动更跟手
const WORDMARK_MS = 60;       // 页头流水灯字标的刷新间隔（约 16fps）
const INTRO_MS = 1400;        // 进入对话的衔接动画时长
const WHEEL_LINES = 3;
const HOVER_CHIPS = ['model', 'style', 'think', 'mode', 'help', 'clear'];
const CONFIRM_IDS = ['y', 'n', 'a', 's'];

// 输入框占位提示（纯 ASCII / 中文，宽度由 visWidth 统一计算）
const PLACEHOLDER = '输入消息，Enter 发送 · / 命令 · @ 文件补全 · Ctrl+J 换行';

class REPLDockUI {
  constructor(config, opts = {}) {
    this.config = config || {};
    this.opts = Object.assign({
      commands: [],
      skills: () => [],
      pendingNames: () => [],
      loadedNames: () => [],
      onSubmit: async () => {},
      onAbort: () => {},
      onAcceptItem: () => {},
      fileCompletions: null,
      todos: () => [],
      vim: false,
      intro: true
    }, opts);

    this.styleId = (config && config.style) || DEFAULT_STYLE;
    this.uiPrefix = uiPrefixFor(this.styleId);
    this.sessionStats = {
      inputTokens: 0, outputTokens: 0, totalTokens: 0,
      cacheCreationTokens: 0, cacheReadTokens: 0, cost: 0, messageCount: 0
    };

    // 终端依赖（测试可注入假的 term / out / now / exit）
    this.term = opts.term || require('terminal-kit').terminal;
    this.out = opts.out || process.stdout;
    this.now = opts.now || Date.now;
    this.exit = opts.exit || ((code) => process.exit(code));
    this.animate = opts.animate !== undefined ? !!opts.animate : shouldAnimate();

    // ── 状态 ──
    this.input = new InputModel();
    this.transcript = [];     // 逻辑行（可能含 ANSI；不含换行）
    this._wrapCache = [];     // 每条逻辑行对应的折行结果 { src, lines }
    this._wrapped = [];       // 折行后的所有可见行
    this._wrapDirty = true;
    this._textVersion = 0;
    this._builtVersion = -1;
    this._lastWrapCount = 0;
    this._streamOpen = false;
    // 思考链折叠块：transcript 里放 { __reasoning: id } 占位，展开时才把内容折成可见行
    this._blocks = new Map();
    this._wrappedMeta = [];
    this._reasoning = null;
    this._reasoningSeq = 0;
    this._runSeq = 0;
    this._unkeyed = []; // 兼容没有调用 ID 的旧接口
    this._activeTools = new Map(); // 并行工具调用：调用 id → 未结束的工具块
    this._toolSeq = 0;

    this.scroll = 0;          // 距底部滚动的行数（0 = 跟随最新）
    this.busy = null;         // { label, startedAt, elapsed }
    this.activity = 0;        // 刚敲过键的余温（0..1，用于输入框描边高亮）
    this.lastKeyAt = 0;
    this.inputScroll = 0;     // 输入框水平滚动起点（显示列）
    this.chipsHover = { model: 0, style: 0, think: 0, mode: 0, help: 0, clear: 0 };
    this.chipTarget = { model: 0, style: 0, think: 0, mode: 0, help: 0, clear: 0 };
    this.reasoningEffort = normalizeReasoningEffort(this.config.reasoningEffort);
    this.mode = normalizeMode(this.config.mode);
    // 粘贴折叠：占位符 → 完整文本（发送时展开）
    this._pastes = new PasteStore();

    this.panel = {
      items: [], sel: -1, win: 0, dismissed: false, total: 0, query: '',
      mode: 'slash', hint: '', reveal: 0, selPosAbs: 0, hoverIndex: -1, atRange: null
    };
    // vim 模式：insert（默认）/ normal（Esc 进入，i/a/A/I/o/O 返回）
    this.vim = !!opts.vim;
    this.vimMode = 'insert';
    this._vimPending = '';
    this._pickResolve = null;

    this._suspended = false;  // 全屏子界面（如 /hub）占用屏幕时暂停渲染与按键处理
    this.effortState = null;  // { items, sel, hover, posAbs, gaugePos, reveal, resolve }
    this._effortResolve = null;
    this._pasteBuf = '';
    this._inPaste = false;
    this._pastePending = '';
    this._onStdinData = (chunk) => this._interceptStdin(chunk);

    this.confirmState = null; // { name, previewLines, focus, hover, resolve }

    this._lastRows = null;
    this._lastHits = [];
    this._lastW = 0;
    this._lastH = 0;
    this._lastNow = 0;
    this._timer = null;
    this._inited = false;
    this._cleaned = false;
    this._dirty = true;
    this._busyLabelDefault = '处理中';

    // 流水灯字标（页头）+ 进入对话的衔接动画
    this._t0 = this.now();
    this._hasWordmark = false;
    this._wordmarkBucket = -1;
    this._wordmarkForce = false;
    this._timerMs = 0;
    this.intro = null;

    // 绑定监听器（removeListener 需要同一引用）
    this._onKey = (name, matches, data) => this._handleKey(name, matches, data);
    this._onMouse = (name, data) => this._handleMouse(name, data);
    this._onResizeEv = () => this._handleResize();
  }

  // ─────────────────────────── 兼容属性 ───────────────────────────

  get inputBuffer() { return this.input.text; }
  set inputBuffer(v) {
    this.input.setText(String(v == null ? '' : v));
    this.inputScroll = 0;
    this._dirty = true;
  }

  // ─────────────────────────── 生命周期 ───────────────────────────

  init() {
    if (this._inited) return;
    this._inited = true;
    this._cleaned = false;
    // 进备用屏、隐藏硬件光标（光标由我们自己画成色块）；鼠标开启「按键 + 移动」上报
    // 开启 bracketed paste（\x1b[?2004h）：拖拽文件 / 粘贴时终端会用 200~ … 201~ 包裹，由 _handleRawStdin 解析
    this.out.write('\x1b[?1049h\x1b[?2004h\x1b[2J\x1b[H\x1b[?25l');
    this._setTerminalTitle('idle');
    try {
      this.term.grabInput({ mouse: 'motion' });
    } catch (e) {
      try { this.term.grabInput(true); } catch (e2) { /* 忽略：非交互终端 */ }
    }
    // 接管 stdin 的 data 事件：先把 bracketed-paste 帧（\x1b[200~ … \x1b[201~）剥出来自己处理，
    // 剩下的字节再转交 terminal-kit 原本的 onStdin，否则 terminal-kit 会把整块粘贴当未知序列丢掉。
    try {
      const stdin = this.term.stdin;
      if (stdin && typeof stdin.on === 'function') {
        const orig = this.term.onStdin;
        if (typeof orig === 'function' && typeof stdin.removeListener === 'function') {
          stdin.removeListener('data', orig);
          this._origOnStdin = orig;
        }
        stdin.on('data', this._onStdinData);
      }
    } catch (e) { /* ignore */ }
    this.term.on('key', this._onKey);
    this.term.on('mouse', this._onMouse);
    this.term.on('resize', this._onResizeEv);
    this.lastKeyAt = this.now();
    this._t0 = this.now();
    this.printHeader();
    if (this.animate && this.opts.intro !== false) {
      let version = '';
      try { version = require('../package.json').version; } catch (e) { version = ''; }
      this.intro = { startedAt: this.now(), dur: INTRO_MS, p: 0, version };
    }
    this._renderNow();
    this._setFrameRate(this.intro ? INTRO_FRAME_MS : FRAME_MS);
  }

  /** 设置渲染定时器间隔（衔接动画期间用高帧率，结束后回到 30fps） */
  _setFrameRate(ms) {
    if (this._timer && this._timerMs === ms) return;
    if (this._timer) clearInterval(this._timer);
    this._timerMs = ms;
    this._timer = setInterval(() => this._tick(), ms);
    if (this._timer && this._timer.unref) this._timer.unref();
  }

  /** 结束衔接动画：画面交还给正常帧，帧率降回常态，并强制重算页头字标（颜色相位无缝接上） */
  _endIntro() {
    if (!this.intro) return;
    this.intro = null;
    this._wordmarkForce = true;
    this._touchText();
    this._dirty = true;
    this._setFrameRate(FRAME_MS);
  }

  /**
   * 让出屏幕给全屏子界面（/hub、/plugin 全屏市场）：
   * 停掉渲染定时器并忽略按键 / stdin / 鼠标；子界面结束后调用 resume() 重绘全部内容。
   */
  suspend() {
    if (this._cleaned) return;
    this._suspended = true;
    if (this._timer) { clearInterval(this._timer); this._timer = null; this._timerMs = 0; }
  }

  /** 从全屏子界面返回：清屏并按当前状态重绘整个界面，恢复正常帧率 */
  resume() {
    if (this._cleaned) return;
    this._suspended = false;
    this._lastRows = null;
    this._dirty = true;
    try { this.out.write('\x1b[0m\x1b[2J\x1b[H\x1b[?25l\x1b[?1003h\x1b[?1006h'); } catch (e) { /* ignore */ }
    this._setFrameRate(this.intro ? INTRO_FRAME_MS : FRAME_MS);
    this._renderNow();
  }

  cleanup() {
    if (this._cleaned) return;
    this._cleaned = true;
    this.opts.onCleanup?.();
    this._suspended = false;
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    try { this.term.removeListener('key', this._onKey); } catch (e) { /* ignore */ }
    try { this.term.removeListener('mouse', this._onMouse); } catch (e) { /* ignore */ }
    try { this.term.removeListener('resize', this._onResizeEv); } catch (e) { /* ignore */ }
    try {
      if (this.term.stdin && typeof this.term.stdin.removeListener === 'function') this.term.stdin.removeListener('data', this._onStdinData);
    } catch (e) { /* ignore */ }
    // 归还 terminal-kit 自己的 onStdin
    try {
      if (this._origOnStdin && this.term.stdin && typeof this.term.stdin.on === 'function') {
        this.term.stdin.on('data', this._origOnStdin);
      }
    } catch (e) { /* ignore */ }
    this._origOnStdin = null;
    this.intro = null;
    this._timerMs = 0;
    try { this.term.grabInput(false); } catch (e) { /* ignore */ }
    try {
      this.out.write('\x1b[?2004l' + RESET + '\x1b[?25h\x1b[?1049l');
    } catch (e) { /* ignore */ }
    // 退出后保留标签页标题里的 apicode 标识
    try {
      if (this.out && typeof this.out.write === 'function') this.out.write('\x1b]0;✳ apicode\x07');
    } catch (e) { /* ignore */ }
    this._lastRows = null;
    const pendingConfirm = this.confirmState;
    this.confirmState = null;
    if (pendingConfirm && typeof pendingConfirm.resolve === 'function') {
      try { pendingConfirm.resolve('n'); } catch (e) { /* ignore */ }
    }
    const pr = this._pickResolve;
    this._pickResolve = null;
    if (typeof pr === 'function') { try { pr(null); } catch (e) { /* ignore */ } }
    const er = this._effortResolve;
    this._effortResolve = null;
    this.effortState = null;
    if (typeof er === 'function') { try { er(null); } catch (e) { /* ignore */ } }
  }

  // ─────────────────────────── 粘贴 / 拖拽文件（bracketed paste） ───────────────────────────

  /**
   * stdin 数据入口：剥出 bracketed paste 负载交给 _insertPasted，其余字节原样转给 terminal-kit。
   * 跨 chunk 被拆开的起始 / 结束标记都能拼接识别。
   */
  _interceptStdin(chunk) {
    if (this._cleaned || this._suspended) return;
    // 排障开关：APICODE_INPUT_DEBUG=1 时把「非单字符」的原始 stdin 片段记到
    // ~/.api-usage-tracker/input-debug.log（拖拽时看有没有字节进来；普通单键输入不记录）
    if (process.env.APICODE_INPUT_DEBUG) {
      try {
        const sDbg = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
        if (sDbg.length > 1 || sDbg.includes('\x1b')) {
          const fsD = require('fs'), pathD = require('path');
          const fD = require('./paths').dataPath('input-debug.log');
          fsD.mkdirSync(pathD.dirname(fD), { recursive: true });
          fsD.appendFileSync(fD, new Date().toISOString() + ' ' + JSON.stringify(sDbg) + '\n');
        }
      } catch (e) { /* ignore */ }
    }
    const rest = this._handleRawStdin(chunk);
    if (rest && rest.length && typeof this._origOnStdin === 'function') {
      try { this._origOnStdin(rest); } catch (e) { /* ignore */ }
    }
  }

  /** 解析 bracketed paste 帧；返回不属于粘贴帧、应交给 terminal-kit 的剩余字节（Buffer） */
  _handleRawStdin(chunk) {
    if (this._cleaned) return Buffer.alloc(0);
    const s0 = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
    if (!s0) return Buffer.alloc(0);
    const START = '\x1b[200~';
    const END = '\x1b[201~';
    let s = this._pastePending + s0;
    this._pastePending = '';
    let forward = '';
    for (let guard = 0; guard < 16; guard++) {
      if (this._inPaste) {
        const combined = this._pasteBuf + s;
        const e = combined.indexOf(END);
        if (e < 0) { this._pasteBuf = combined; return Buffer.from(forward, 'utf8'); }
        const payload = combined.slice(0, e);
        this._pasteBuf = '';
        this._inPaste = false;
        s = combined.slice(e + END.length);
        this._insertPasted(payload);
        continue;
      }
      const b = s.indexOf(START);
      if (b < 0) {
        // 跨 chunk 拆开的起始标记：只缓存可能是标记前缀的尾巴，前面的字节照常转交
        let keep = 0;
        for (let k = Math.min(START.length - 1, s.length); k > 0; k--) {
          if (START.startsWith(s.slice(-k))) { keep = k; break; }
        }
        if (keep) { this._pastePending = s.slice(-keep); forward += s.slice(0, -keep); }
        else forward += s;
        s = '';
        break;
      }
      forward += s.slice(0, b);
      this._inPaste = true;
      this._pasteBuf = '';
      s = s.slice(b + START.length);
    }
    return Buffer.from(forward, 'utf8');
  }

  _insertPasted(raw) {
    let text = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').replace(/\n+$/g, '').trim();
    if (!text) return;
    // 拖入的文件路径（可能带引号 / file://）规范化为绝对路径；普通文本原样插入
    let isDroppedFile = false;
    try {
      const norm = normalizeDroppedText(text, { cwd: process.cwd() });
      if (norm && typeof norm.text === 'string') text = norm.text;
      if (norm && Array.isArray(norm.paths) && norm.paths.length > 0) isDroppedFile = true;
    } catch (e) { /* ignore */ }
    // 一次性粘贴超过 50 字的普通文本：输入框里折叠成 [Past text for N lines]，发送时再展开为完整内容
    // （拖入的文件路径不折叠，保持路径可见）
    if (!isDroppedFile && text.length > PASTE_FOLD_THRESHOLD) {
      const r = this._pastes.add(text, PASTE_FOLD_THRESHOLD);
      this.input.insert(r.text);
      this._afterInputChange();
      return;
    }
    text = text.replace(/\n/g, ' ');
    this.input.insert(text);
    this._afterInputChange();
  }

  /**
   * 从系统剪贴板挂入文件（管理员权限下终端收不到拖放，改用剪贴板）：
   * 资源管理器 Ctrl+C 复制的文件列表优先；否则按普通文本粘贴（路径会被规范化）。
   */
  pasteClipboard() {
    let res;
    try { res = readClipboard(); } catch (e) { res = { type: 'error', message: e && e.message ? e.message : String(e) }; }
    if (res.type === 'files' && res.files.length) {
      const text = res.files.map(quotePath).join(' ');
      this.input.insert(text);
      this._afterInputChange();
      this.showInfo(`已从剪贴板附加 ${res.files.length} 个文件：${res.files.map(f => f.split(/[\\/]/).pop()).join('、')}（可直接输入问题，回车让 AI 读取代码）`);
      return { ok: true, type: 'files', count: res.files.length, files: res.files };
    }
    if (res.type === 'text' && res.text) {
      this._insertPasted(res.text);
      return { ok: true, type: 'text', count: 0 };
    }
    if (res.type === 'unsupported') { this.showError('当前平台不支持读取剪贴板'); return { ok: false }; }
    if (res.type === 'error') { this.showError('读取剪贴板失败: ' + res.message); return { ok: false }; }
    // 没有文件/文本时尝试读取剪贴板图片（截图后直接 Ctrl+V 粘贴）
    let img;
    try { img = readClipboardImage(); } catch (e) { img = { type: 'error', message: e && e.message ? e.message : String(e) }; }
    if (img && img.type === 'image') {
      const hint = `请用 read_image 查看这张剪贴板图片：${img.file} `;
      this.input.insert(hint);
      this._afterInputChange();
      this.showInfo(`已从剪贴板粘贴图片（${Math.round(img.bytes / 1024)} KB）→ ${img.file}`);
      return { ok: true, type: 'image', file: img.file, bytes: img.bytes };
    }
    this.showInfo('剪贴板里没有文件、文本或图片（先在资源管理器 Ctrl+C 复制文件，或截图后按 Ctrl+V / 输入 /attach）');
    return { ok: false };
  }

  // ─────────────────────────── 正文输出（供 cli 调用） ───────────────────────────

  printHeader() {
    // lusion 风格页头：大字彩色流水灯字标（终端够宽 5 行大字，不够宽退回单行流水灯），
    // 下面跟信息行 + 细横线 + 输入提示。字标放进 transcript 的 { __wordmark } 占位块，
    // 由 _syncWrapped 按时间重算颜色（流水灯持续流动）。
    let version = '';
    try { version = require('../package.json').version; } catch (e) { version = ''; }
    const ruleW = Math.max(16, Math.min(52, this._termWidth() - 4));
    this.transcript.push({ __wordmark: true, version });
    this._wrapCache.push(null);
    this._hasWordmark = true;
    this._touchText();
    const infoLine = styleText('AI 对话 CLI', { fg: PAL.dim }) +
      styleText('  ·  模型 ', { fg: PAL.dim }) +
      styleText(String(this.config.model || ''), { fg: PAL.accent2, bold: true }) +
      (version ? styleText('  v' + version, { fg: PAL.faint }) : '');
    const hint = styleText('输入 ', { fg: PAL.dim }) + styleText('/help', { fg: PAL.accent }) + styleText(' 查看命令', { fg: PAL.dim });
    const hintW = visWidth('输入 /help 查看命令');
    const lines = [infoLine];
    if (ruleW >= hintW + 6) {
      // 提示放在细横线的右侧（与横线同一行），左侧用横线填满
      lines.push(styleText('─'.repeat(ruleW - hintW - 1), { fg: PAL.faint }) + ' ' + hint);
    } else {
      lines.push(styleText('─'.repeat(ruleW), { fg: PAL.faint }));
      lines.push(hint);
    }
    lines.push('');
    this._splitPush(lines.join('\n'));
    this._afterAppend();
    this._dirty = true;
  }

  /** 页头字标行：与衔接动画共用 wordmark.headerRows，保证落点一致 */
  _wordmarkLines(entry, W, t) {
    return wordmark.headerRows('APICODE', {
      W, t, animate: this.animate, bg: PAL.bg, accent: PAL.accent, dim: PAL.faint,
      version: (entry && entry.version) || ''
    });
  }

  print(text) {
    this.endReasoning();
    this._closeStream();
    // 含代码围栏的正文按 Markdown 渲染（语法高亮 / 彩色 diff）
    try {
      if (typeof text === 'string' && text.includes('```')) text = require('./tui/markdown').renderMarkdown(text);
    } catch (e) { /* 渲染失败保持原文 */ }
    this._splitPush(text);
    this._afterAppend();
    this._dirty = true;
  }

  /** 流式输出（AI 正文 / 推理 / 提示）：追加到当前未结束的行，遇 \n 换行 */
  stream(text) {
    this.endReasoning();
    text = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    if (!text) return;
    if (!this._streamOpen) {
      this.transcript.push('');
      this._streamOpen = true;
    }
    const parts = text.split('\n');
    const last = this.transcript.length - 1;
    this.transcript[last] += parts[0];
    for (let i = 1; i < parts.length; i++) this.transcript.push(parts[i]);
    this._wrapCache.length = Math.min(this._wrapCache.length, this.transcript.length);
    for (let i = last; i < this.transcript.length; i++) this._wrapCache[i] = null;
    this._touchText();
    this._afterAppend();
    this._dirty = true;
  }

  /** 结束流式输出：把未闭合的行收尾，保证后续 print 从新行开始 */
  endStream() {
    this.endReasoning();
    this._closeStream();
    this._afterAppend();
    this._dirty = true;
  }

  /**
   * 思考链（模型推理过程）：默认折叠成一行摘要，点击摘要行展开 / 收起。
   * 连续的推理片段合并进同一个块；正文 / 工具调用 / 提示开始输出时自动收尾（endReasoning）。
   */
  streamReasoning(text) {
    text = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    if (!text) return;
    this._closeStream();
    let blk = this._reasoning;
    if (!blk || blk.done) {
      const id = 'r' + (++this._reasoningSeq);
      blk = { id, text: '', lines: [], expanded: false, done: false, idx: this.transcript.length };
      this._blocks.set(id, blk);
      this.transcript.push({ __reasoning: id });
      this._wrapCache.push(null);
      this._reasoning = blk;
    }
    blk.text += text;
    const trimmed = blk.text.replace(/\n+$/, '');
    blk.lines = trimmed ? trimmed.split('\n') : [];
    this._invalidateBlock(blk);
    this._afterAppend();
    this._dirty = true;
  }

  endReasoning() {
    const blk = this._reasoning;
    if (!blk || blk.done) return;
    blk.done = true;
    if (!blk.text.trim()) {
      // 空推理块：从 transcript 里摘掉占位，不留空摘要
      const idx = blk.idx;
      if (idx >= 0 && idx < this.transcript.length && this.transcript[idx] && this.transcript[idx].__reasoning === blk.id) {
        this.transcript.splice(idx, 1);
        this._wrapCache.splice(idx, 1);
        for (const b of this._blocks.values()) if (b.idx > idx) b.idx--;
      }
      this._blocks.delete(blk.id);
      this._reasoning = null;
      this._touchText();
      return;
    }
    this._invalidateBlock(blk);
    this._afterAppend();
    this._dirty = true;
  }

  // 每段连续调用只有一个占位块。正文、思考或下一轮消息会隔开批次。
  startTool(ev = {}) {
    const name = ev.name || '工具';
    let argsText;
    try { argsText = typeof ev.args === 'string' ? ev.args : JSON.stringify(ev.args ?? {}, null, 2); }
    catch { argsText = String(ev.args); }
    if (name === 'browser_flow') argsText = require('./browser-flow').preview(ev.args || {});
    this._closeStream();
    this.endReasoning();
    let run = this._blocks.get(this.transcript.at(-1)?.__run);
    if (!run || run.closed) {
      const id = 'g' + (++this._runSeq);
      run = { id, kind: 'run', idx: this.transcript.length, calls: [], pending: 0, failed: 0, expanded: false };
      this._blocks.set(id, run);
      this.transcript.push({ __run: id });
      this._wrapCache.push(null);
    }
    const id = 't' + (++this._toolSeq);
    const blk = { id, kind: 'tool', name, argsText, resultText: '', done: false, expanded: false,
      idx: run.idx, runId: run.id };
    run.calls.push(blk);
    run.pending++;
    this._blocks.set(id, blk);
    if (ev.id == null) this._unkeyed.push(blk);
    else {
      const key = String(ev.id);
      if (!this._activeTools.has(key)) this._activeTools.set(key, []);
      this._activeTools.get(key).push(blk);
    }
    this._invalidateBlock(run);
    this._afterAppend();
    this._dirty = true;
  }

  endTool(ev = {}) {
    // 有 ID 时只匹配该调用。过期、重复及并行乱序回包不能写到别的调用上。
    const key = ev.id == null ? null : String(ev.id);
    const queue = key == null ? this._unkeyed : this._activeTools.get(key);
    if (!queue?.length) return;
    const i = ev.name ? queue.findIndex(b => b.name === ev.name) : 0;
    if (i < 0) return;
    const [blk] = queue.splice(i, 1);
    if (key != null && !queue.length) this._activeTools.delete(key);
    blk.resultText = String(ev && ev.result != null ? ev.result : '');
    blk.diffs = Array.isArray(ev && ev.diffs) ? ev.diffs : null;
    if (blk.diffs && blk.diffs.length) {
      // 内联 diff 评审：为每条改动构建可逐块接受 / 拒绝的 change set
      blk.changes = blk.diffs.map(d => {
        if (!d || d.oldText == null || d.newText == null) return null;
        try { return hunkReview.buildChangeSet({ path: d.path, absPath: d.absPath, oldText: d.oldText, newText: d.newText }); } catch (e) { return null; }
      });
      let add = 0, del = 0;
      for (const d of blk.diffs) {
        for (const l of String((d && d.diff) || '').split('\n')) {
          if (l.startsWith('+') && !l.startsWith('+++')) add++;
          else if (l.startsWith('-') && !l.startsWith('---')) del++;
        }
      }
      blk.diffStat = { add, del };
      blk.rev = 0;
    }
    blk.done = true;
    blk.failed = /^(?:❌|⛔|⏱|命令退出码|中断)/.test(blk.resultText);
    const run = this._blocks.get(blk.runId);
    run.pending--;
    if (blk.failed) run.failed++;
    this._invalidateBlock(blk);
    this._afterAppend();
    this._dirty = true;
  }

  _toolLines(blk, W) {
    const out = [toolRuns.summary(blk, W)];
    blk._hits = [];
    if (!blk.expanded) return out;
    // 进入单个工具的详情后才计算可点击的差异行。
    if (blk.diffs && blk.diffs.length) {
      const bodyW = Math.max(4, W - 2);
      const prefix = styleText('│ ', { fg: PAL.faint });
      let rowsLeft = blk.showAll ? Infinity : 80;
      let truncated = false;
      const hits = [];
      blk._hits = hits;
      const pushLine = (styled) => {
        const wrapped = wrapAnsi(styled, bodyW);
        for (const l of wrapped) { out.push(prefix + l); rowsLeft--; }
      };
      for (let di = 0; di < blk.diffs.length; di++) {
        const d = blk.diffs[di];
        if (truncated || rowsLeft <= 0) { truncated = true; break; }
        const change = blk.changes ? blk.changes[di] : null;
        if (change && change.hunks && change.hunks.length) {
          const stats = hunkReview.changeStats(change);
          pushLine(styleText(`✎ ${d.path || change.path} `, { fg: PAL.text, bold: true }) +
            styleText(`+${stats.add}`, { fg: PAL.green }) + styleText(' ', { fg: PAL.faint }) + styleText(`-${stats.del}`, { fg: PAL.red }) +
            (stats.rejected ? styleText(`  · 已拒绝 ${stats.rejected}/${stats.total} 块`, { fg: PAL.faint }) : ''));
          for (let j = 0; j < change.hunks.length; j++) {
            if (rowsLeft <= 0) { truncated = true; break; }
            const h = change.hunks[j];
            const acc = change.accepted[j] !== false;
            const accText = acc ? '[接受✓]' : '[接受]';
            const rejText = acc ? '[拒绝]' : '[拒绝✓]';
            const hdr = `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`;
            const hdrIdx = out.length;
            let col = 0;
            const payload = { blkId: blk.id, file: di, hunk: j };
            hits.push({ line: hdrIdx, x1: 3 + col, x2: 3 + col + visWidth(accText) - 1, kind: 'hunk-accept', payload });
            col += visWidth(accText) + 1;
            hits.push({ line: hdrIdx, x1: 3 + col, x2: 3 + col + visWidth(rejText) - 1, kind: 'hunk-reject', payload });
            pushLine(styleText(accText, acc ? { fg: PAL.green, bold: true } : { fg: PAL.dim }) + ' ' +
              styleText(rejText, acc ? { fg: PAL.dim } : { fg: PAL.red, bold: true }) + ' ' +
              styleText(hdr, { fg: PAL.cyan }));
            for (const l of h.lines) {
              if (rowsLeft <= 0) { truncated = true; break; }
              const raw = l.type + l.text;
              const styled = !acc ? styleText(raw, { fg: PAL.faint })
                : l.type === '+' ? styleText(raw, { fg: PAL.green })
                  : l.type === '-' ? styleText(raw, { fg: PAL.red })
                    : styleText(raw, { fg: PAL.dim });
              pushLine(styled);
            }
            if (truncated) break;
          }
          if (truncated) break;
          continue;
        }
        // 无 change set（旧事件）：按原始 diff 行渲染
        const lines = String((d && d.diff) || '').split('\n').filter(l => !l.startsWith('--- ') && !l.startsWith('+++ '));
        let add = 0, del = 0;
        for (const l of lines) {
          if (l.startsWith('+')) add++;
          else if (l.startsWith('-')) del++;
        }
        out.push(prefix + styleText(`✎ ${(d && d.path) || 'file'} `, { fg: PAL.text, bold: true }) +
          styleText(`+${add}`, { fg: PAL.green }) + styleText(' ', { fg: PAL.faint }) + styleText(`-${del}`, { fg: PAL.red }));
        for (const raw of lines) {
          if (rowsLeft <= 0) { truncated = true; break; }
          const styled = raw.startsWith('@@') ? styleText(raw, { fg: PAL.cyan })
            : raw.startsWith('+') ? styleText(raw, { fg: PAL.green })
              : raw.startsWith('-') ? styleText(raw, { fg: PAL.red })
                : styleText(raw, { fg: PAL.dim });
          const wrapped = wrapAnsi(styled, bodyW);
          for (const l of wrapped) {
            if (rowsLeft <= 0) { truncated = true; break; }
            out.push(prefix + l);
            rowsLeft--;
          }
        }
      }
      if (truncated) {
        hits.push({ line: out.length, x1: 1, x2: W, kind: 'tool-more', payload: blk.id });
        out.push(prefix + styleText('… 改动较长，已折叠，点击显示全部', { fg: PAL.cyan }));
      }
    }
    if (blk.expanded) {
      const bodyW = Math.max(4, W - 2);
      const prefix = styleText('│ ', { fg: PAL.faint });
      const pushText = (label, text) => {
        out.push(prefix + styleText(label, { fg: PAL.dim }));
        const rows = toolRuns.plain(text).split('\n');
        const maxRows = blk.showAll ? Infinity : 30;
        const shown = rows.slice(0, maxRows);
        for (const raw of shown) {
          if (!raw) { out.push(prefix); continue; }
          const wrapped = wrapAnsi(styleText(raw, { fg: PAL.dim }), bodyW);
          for (const l of wrapped) out.push(prefix + l);
        }
        if (rows.length > maxRows) {
          blk._hits.push({ line: out.length, x1: 1, x2: W, kind: 'tool-more', payload: blk.id });
          out.push(prefix + styleText('… 共 ' + rows.length + ' 行，点击显示全部', { fg: PAL.cyan }));
        }
      };
      pushText('参数：', blk.argsText);
      pushText('结果：', blk.done ? (blk.resultText || '(无输出)') : '执行中…');
    }
    return out;
  }

  _invalidateBlock(blk) {
    if (blk && blk.idx >= 0) this._wrapCache[blk.idx] = null;
    this._touchText();
  }

  _reasoningLines(blk, W) {
    const arrow = blk.expanded ? '▾' : '▸';
    const label = blk.done ? '思考过程' : '思考中';
    const act = blk.expanded ? '点击收起' : '点击展开';
    const sum = styleText(arrow + ' ', { fg: PAL.accent, bold: true }) +
      styleText(`${label} · ${blk.lines.length} 行`, { fg: PAL.dim }) +
      styleText(' · ' + act, { fg: PAL.faint });
    const out = [sum];
    if (blk.expanded) {
      const bodyW = Math.max(4, W - 2);
      const prefix = styleText('│ ', { fg: PAL.faint });
      for (const raw of blk.lines) {
        if (!raw) { out.push(prefix); continue; }
        const wrapped = wrapAnsi(styleText(raw, { fg: PAL.dim }), bodyW);
        for (const l of wrapped) out.push(prefix + l);
      }
    }
    return out;
  }

  toggleReasoning(id) {
    const blk = this._blocks.get(id);
    if (!blk) return false;
    const W = this._termWidth();
    const H = this._termHeight();
    const before = this._wrapped.length;
    blk.expanded = !blk.expanded;
    this._invalidateBlock(blk);
    this._syncWrapped(W);
    const delta = this._wrapped.length - before;
    // 回看历史时展开/收起：保持视口顶部内容不动，滚动量随行数一起调
    this._lastWrapCount = this._wrapped.length;
    if (delta && blk.kind && blk.expanded) {
      // 长批次原本位于屏幕底部时，单纯保持顶行会让所有新内容都落到屏幕外。
      // 向下露出列表或详情，保留父标题，方便立即点第二级或收起。
      const at = this._wrappedMeta.findIndex(m => m?.kind === 'reasoning-toggle' && m.id === id);
      const height = Math.max(1,H-DOCK_H-this._todoPanelRows(H));
      const end = Math.max(before-this.scroll, at+Math.min(height,delta+1));
      this.scroll = Math.max(0,Math.min(this._maxScroll(W,H),this._wrapped.length-end));
    } else if (delta && this.scroll > 0) {
      this.scroll = Math.max(0, Math.min(this._maxScroll(W, H), this.scroll + delta));
    }
    this._dirty = true;
    return true;
  }

  /**
   * 内联 diff 评审：接受 / 拒绝某个 hunk。
   * 拒绝 = 从旧文本出发只应用其余已接受的块，并立即写回文件；接受 = 重新纳入。
   */
  _hunkDecision(payload, accept) {
    if (!payload) return false;
    const blk = this._blocks.get(payload.blkId);
    if (!blk || !Array.isArray(blk.changes)) return false;
    const change = blk.changes[payload.file];
    if (!change || !change.hunks || !change.hunks[payload.hunk]) return false;
    const flags = change.accepted.slice();
    flags[payload.hunk] = accept !== false;
    const res = hunkReview.applyHunkDecisions(change, flags);
    if (!res || !res.ok) {
      if (this._toast) this._toast('无法应用该块：' + ((res && res.error) || '未知错误'));
      return false;
    }
    if (change.absPath) {
      try {
        fs.writeFileSync(change.absPath, res.content, 'utf-8');
      } catch (e) {
        if (this._toast) this._toast('写回文件失败：' + e.message);
        return false;
      }
    }
    change.accepted = flags;
    blk.rev = (blk.rev || 0) + 1;
    // 统计整条工具调用的有效增删
    let add = 0, del = 0;
    for (const c of blk.changes) {
      if (!c) continue;
      const s = hunkReview.changeStats(c);
      add += s.add; del += s.del;
    }
    blk.diffStat = { add, del };
    this._invalidateBlock(blk);
    this._dirty = true;
    return true;
  }

  /**
   * 统计条已固定在输入框下方（dock-renderer.drawStatsRow），显示会话 token / 费用和可用更新；
   * 不再写入对话正文（不会随对话滚动），这里只触发重绘。
   */
  printStats() {
    this._dirty = true;
  }

  setSessionUpdate(update) {
    this.sessionUpdate = update;
    this._dirty = true;
  }

  updateStats(sessionStats) {
    this.sessionStats = Object.assign({}, sessionStats);
    this._dirty = true;
  }

  showError(message) {
    this.print(styleText('错误: ', { fg: PAL.red, bold: true }) + styleText(String(message), { fg: PAL.red }));
  }

  showInfo(message) {
    this.print(styleText(this.uiPrefix + '信息: ', { fg: PAL.cyan, bold: true }) + styleText(String(message), { fg: PAL.cyan }));
  }

  drawInputLine() {
    // 输入行常驻底部，由帧循环重绘；这里只标脏
    this._dirty = true;
  }

  updateInput(text) {
    this.input.setText(text);
    this._dirty = true;
  }

  setUiStyle(id) {
    this.styleId = id || DEFAULT_STYLE;
    this.config.style = this.styleId;
    this.uiPrefix = uiPrefixFor(this.styleId);
    this._dirty = true;
  }

  setReasoningEffort(level) {
    this.reasoningEffort = normalizeReasoningEffort(level);
    this.config.reasoningEffort = this.reasoningEffort;
    if (this.effortState?.kind === 'effort') this._jumpEffort(this.effortState.items.findIndex(x => x.id === this.reasoningEffort));
    this._dirty = true;
  }

  setMode(mode) {
    this.mode = normalizeMode(mode);
    this.config.mode = this.mode;
    if (this.effortState?.kind === 'mode') this._jumpEffort(this.effortState.items.findIndex(x => x.id === this.mode));
    this._dirty = true;
  }

  // ─────────────────────────── 忙碌 / 确认 / 二级选择 ───────────────────────────

  setBusy(on, label) {
    if (!on) {
      for (const [id, calls] of this._activeTools) {
        while (calls.length) this.endTool({ id, result: '中断，未收到执行结果' });
      }
      while (this._unkeyed.length) this.endTool({ result: '中断，未收到执行结果' });
      const last = this._blocks.get(this.transcript.at(-1)?.__run);
      if (last) last.closed = true;
    }
    if (on) {
      this.busy = { label: label || this._busyLabelDefault, startedAt: this.now(), elapsed: '0.0' };
      this._hidePanel();
      this._setTerminalTitle('busy', this.busy.label);
    } else {
      this.busy = null;
      this._setTerminalTitle('idle');
    }
    this._dirty = true;
  }

  // ─────────────────────────── 终端标题 / 完成通知 ───────────────────────────

  /** 写 OSC 0 设置终端标签页标题（Windows Terminal / iTerm2 / xterm 等均支持） */
  _setTerminalTitle(mode, label) {
    if (!this.out || typeof this.out.write !== 'function') return;
    const model = String(this.config.model || '').trim();
    let text;
    if (mode === 'busy') text = `✳ apicode · ${label || '处理中'}…`;
    else if (mode === 'done') text = '✓ apicode · 任务完成';
    else if (mode === 'attention') text = 'apicode · ' + label;
    else if (mode === 'error') text = '⚠ apicode · 已中断';
    else text = model ? `✳ apicode · ${model}` : '✳ apicode';
    this._titleText = text;
    try { this.out.write(`\x1b]0;${text.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120)}\x07`); } catch (e) { /* 输出流已关闭 */ }
  }

  /** 任务完成提示：终端响铃 + OSC 9 / OSC 777 系统通知 + 标题切换为「任务完成」 */
  notifyDone(opts = {}) {
    const ok = opts.ok !== false;
    const aborted = !!opts.aborted;
    const attention = opts.status === 'pending' ? '结果待核实' : opts.status === 'unverified' ? '待验证' : '';
    if (aborted) { this._setTerminalTitle('error'); return; }
    if (this.config.notifyOnComplete === false || process.env.APICODE_NO_NOTIFY === '1') {
      this._setTerminalTitle(attention ? 'attention' : ok ? 'idle' : 'error', attention);
      return;
    }
    const secs = Number(opts.elapsedMs) > 0 ? (Number(opts.elapsedMs) / 1000).toFixed(1) : '';
    const msg = attention ? 'apicode ' + attention + '，输入 /progress 查看详情' : ok ? `apicode 任务已完成${secs ? ` · 用时 ${secs}s` : ''}` : 'apicode 任务出错，请查看终端';
    this._setTerminalTitle(attention ? 'attention' : ok ? 'done' : 'error', attention);
    const safe = msg.replace(/[\x00-\x1f\x7f;]/g, ' ').slice(0, 160);
    try {
      this.out.write(`\x07\x1b]9;${safe}\x07\x1b]777;notify;apicode;${safe}\x07`);
    } catch (e) { /* ignore */ }
    if (typeof this.opts.onNotify === 'function') {
      try { this.opts.onNotify({ ok, elapsedMs: Number(opts.elapsedMs) || 0, message: msg }); } catch (e) { /* ignore */ }
    }
  }

  setBusyLabel(label) {
    if (this.busy) { this.busy.label = label || this._busyLabelDefault; this._dirty = true; }
  }

  /**
   * 危险工具确认（Promise：'y' | 'n' | 'a'）。
   * 画成浮在输入框上方的卡片，按钮可点击；键盘 y/n/a、←→ 切换 + Enter、Esc = 拒绝。
   */
  confirm(req) {
    return new Promise((resolve) => {
      const previewLines = String((req && req.preview) || '').split('\n').slice(0, 3);
      this._hidePanel();
      this.confirmState = {
        name: (req && req.name) || '',
        previewLines,
        focus: 0,
        hover: -1,
        resolve
      };
      this._dirty = true;
      this._renderNow();
    });
  }

  /** 二级选择面板（/style、/model）：返回 Promise<item|null> */
  pick(items, hint) {
    this._hidePanel();
    if (!items || !items.length) return Promise.resolve(null);
    return new Promise((resolve) => {
      this._pickResolve = resolve;
      this.panel.mode = 'pick';
      this.panel.items = items.slice();
      this.panel.query = '';
      this.panel.total = items.length;
      this.panel.sel = 0;
      this.panel.win = 0;
      this.panel.hint = hint || '';
      this.panel.dismissed = false;
      this.panel.reveal = 0;
      this.panel.selPosAbs = 0;
      this.panel.hoverIndex = -1;
      this._dirty = true;
      this._renderNow();
    });
  }

  /**
   * 思考强度 / 运行模式专用选择器（Claude Code CLI 风格浮层：档位轨道 + 仪表 + 说明）。
   * items: [{ id, name?, label?, desc? }]；currentId 为当前档位 id。
   * meta 可选：{ kind:'mode' 或 'update', title:'运行模式', subtitle:'Agent Mode', icon:'◈' }，用于复用同一套动效渲染模式选择。
   * 键盘 ←/→/↑/↓/Home/End/Tab 调节、1-9 直选确认、Enter 确认、Esc 取消；鼠标悬停/点击/滚轮。
   * @returns {Promise<object|null>} 选中的 item；取消返回 null
   */
  pickEffort(items, currentId, meta) {
    if (this.effortState) this._resolveEffort(null);
    this._hidePanel();
    if (this._pickResolve) this._resolvePick(null);
    const m = meta && typeof meta === 'object' ? meta : {};
    const list = (Array.isArray(items) ? items : []).map(it => ({
      id: it && it.id != null ? String(it.id) : '',
      name: (it && (it.name || it.label || it.id)) || '',
      desc: (it && it.desc) || ''
    }));
    if (!list.length) return Promise.resolve(null);
    return new Promise((resolve) => {
      let start = list.findIndex(it => it.id === String(currentId == null ? '' : currentId));
      if (start < 0) start = 0;
      const frac = list.length > 1 ? start / (list.length - 1) : 1;
      this._effortResolve = resolve;
      this.effortState = {
        items: list,
        sel: start,
        hover: -1,
        posAbs: start,
        gaugePos: frac,
        reveal: 0,
        kind: m.kind || 'effort',
        title: m.title || '',
        subtitle: m.subtitle || '',
        icon: m.icon || ''
      };
      this._dirty = true;
      this._renderNow();
    });
  }

  _effortFrac(i) {
    const e = this.effortState;
    if (!e) return 0;
    const n = e.items.length;
    return n > 1 ? i / (n - 1) : 1;
  }

  _moveEffort(delta) {
    const e = this.effortState;
    if (!e) return;
    const n = e.items.length;
    e.sel = Math.max(0, Math.min(n - 1, e.sel + delta));
    this._dirty = true;
  }

  _jumpEffort(to) {
    const e = this.effortState;
    if (!e) return;
    e.sel = Math.max(0, Math.min(e.items.length - 1, to));
    this._dirty = true;
  }

  _acceptEffort() {
    const e = this.effortState;
    if (!e) return;
    const it = e.items[Math.max(0, Math.min(e.items.length - 1, e.sel))] || null;
    this._resolveEffort(it);
  }

  _resolveEffort(item) {
    const r = this._effortResolve;
    this._effortResolve = null;
    this.effortState = null;
    this._dirty = true;
    if (typeof r === 'function') r(item || null);
  }

  /** @returns {boolean} true = 按键已被强度浮层消费 */
  _handleEffortKey(name, ch, isChar) {
    const e = this.effortState;
    if (!e) return false;
    switch (name) {
      case 'LEFT': case 'UP': case 'SHIFT_TAB': this._moveEffort(-1); return true;
      case 'RIGHT': case 'DOWN': case 'TAB': this._moveEffort(1); return true;
      case 'HOME': this._jumpEffort(0); return true;
      case 'END': this._jumpEffort(e.items.length - 1); return true;
      case 'ENTER': this._acceptEffort(); return true;
      case 'ESCAPE': this._resolveEffort(null); return true;
      case 'CTRL_C': this._quit(); return true;
      default: break;
    }
    if (isChar && /^[1-9]$/.test(ch)) {
      const it = e.items[Number(ch) - 1];
      if (it) { e.sel = Number(ch) - 1; this._resolveEffort(it); }
      return true;
    }
    return true; // 其他按键一律吞掉，避免误输入到输入框
  }

  // ─────────────────────────── 内部：文本与折行 ───────────────────────────

  _termWidth() {
    const w = this.term && this.term.width;
    return Math.max(24, Number.isFinite(w) && w > 0 ? Math.floor(w) : 80);
  }

  _termHeight() {
    const h = this.term && this.term.height;
    return Math.max(DOCK_H + 2, Number.isFinite(h) && h > 0 ? Math.floor(h) : 24);
  }

  _splitPush(text) {
    const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    const parts = src.split('\n');
    for (const p of parts) this.transcript.push(p);
    while (this._wrapCache.length < this.transcript.length) this._wrapCache.push(null);
    this._touchText();
  }

  _closeStream() {
    if (!this._streamOpen) return;
    this._streamOpen = false;
    if (this.transcript.length && this.transcript[this.transcript.length - 1] !== '') {
      this.transcript.push('');
      this._wrapCache.push(null);
    }
    if (this._wrapCache.length > this.transcript.length) this._wrapCache.length = this.transcript.length;
    this._touchText();
  }

  _touchText() {
    this._textVersion = (this._textVersion || 0) + 1;
  }

  /** 折行缓存同步（只对改过的逻辑行重新折行）+ 滚动锚定（往上翻着看时新内容不跳走） */
  _afterAppend() {
    const W = this._termWidth();
    this._syncWrapped(W);
    const count = this._wrapped.length;
    const prev = this._lastWrapCount || 0;
    if (this.scroll > 0 && count > prev) this.scroll += (count - prev);
    this._lastWrapCount = count;
    this._wrapDirty = false;
  }

  _syncWrapped(W) {
    if (this._wrapWidth !== W) {
      this._wrapWidth = W;
      this._wrapCache = [];
      this._wrapped = [];
      this._builtVersion = -1;
    }
    if (this._builtVersion === this._textVersion && this._wrapped) return;
    // 逻辑行变短（pop / 清空）时裁掉多余缓存
    if (this._wrapCache.length > this.transcript.length) this._wrapCache.length = this.transcript.length;
    const flat = [];
    const meta = [];
    for (let i = 0; i < this.transcript.length; i++) {
      const src = this.transcript[i];
      let ent = this._wrapCache[i];
      // 页头流水灯字标：颜色随时间流动，按 WORDMARK_MS 分桶重算
      if (src && typeof src === 'object' && src.__wordmark) {
        const t = this.animate ? (this.now() - (this._t0 || this.now())) / 1000 : 0;
        const bucket = this.animate ? Math.floor(this.now() / WORDMARK_MS) : 0;
        const key = bucket + '|' + W + '|' + (src.version || '') + (this._wordmarkForce ? '|f' : '');
        if (!ent || ent.src !== src || ent.key !== key) {
          ent = { src, key, lines: this._wordmarkLines(src, W, t) };
          this._wrapCache[i] = ent;
        }
        for (const l of ent.lines) { flat.push(l); meta.push(null); }
        continue;
      }
      if (src && typeof src === 'object' && src.__reasoning) {
        const blk = this._blocks.get(src.__reasoning);
        const key = blk ? `${blk.done ? 1 : 0}|${blk.expanded ? 1 : 0}|${blk.text}` : '';
        if (!ent || ent.src !== src || ent.key !== key) {
          ent = { src, key, lines: blk ? this._reasoningLines(blk, W) : [] };
          this._wrapCache[i] = ent;
        }
        for (let k = 0; k < ent.lines.length; k++) {
          flat.push(ent.lines[k]);
          meta.push(k === 0 && blk ? { kind: 'reasoning-toggle', id: blk.id } : null);
        }
        continue;
      }
      if (src && src.__run) {
        if (!ent || ent.src !== src) {
          const run = this._blocks.get(src.__run);
          ent = { src, ...toolRuns.renderRun(run, W, this._toolLines) };
          this._wrapCache[i] = ent;
        }
        for (let k = 0; k < ent.lines.length; k++) {
          flat.push(ent.lines[k]);
          meta.push(ent.meta[k]);
        }
        continue;
      }
      if (!ent || ent.src !== src) {
        ent = { src, lines: wrapAnsi(src, W) };
        this._wrapCache[i] = ent;
      }
      for (const l of ent.lines) { flat.push(l); meta.push(null); }
    }
    this._wrapped = flat;
    this._wrappedMeta = meta;
    this._builtVersion = this._textVersion;
  }

  /** 任务清单面板占用的正文行数（显示条件与 renderFrame 保持一致）；正文视口需扣掉这部分高度 */
  _todoPanelRows(H) {
    if (this.confirmState || this.effortState) return 0;
    const p = this.panel;
    if (p && p.items && p.items.length) return 0;
    const todos = typeof this.opts.todos === 'function' ? (this.opts.todos() || []) : [];
    if (!Array.isArray(todos) || !todos.length) return 0;
    return todoPanelHeight(todos, H - DOCK_H);
  }

  _maxScroll(W, H) {
    const viewH = Math.max(0, H - DOCK_H - this._todoPanelRows(H));
    return Math.max(0, this._wrapped.length - viewH);
  }

  // ─────────────────────────── 内部：渲染 ───────────────────────────

  _dirtyNow() { this._dirty = true; }

  _tick() {
    if (this._cleaned || this._suspended) return;
    const now = this.now();
    const dt = Math.max(0, Math.min(0.2, (now - (this._lastNow || now)) / 1000));
    this._lastNow = now;

    // 动画量一律指数缓动（帧率无关），目标值变化后平滑收敛
    const k = (tau) => (dt <= 0 ? 1 : 1 - Math.exp(-dt / tau));
    this.activity = Math.max(0, this.activity - this.activity * k(0.35) - dt * 0.15);
    if (this.activity < 0.01) this.activity = 0;

    for (const id of HOVER_CHIPS) {
      const target = this.chipTarget[id] || 0;
      const cur = this.chipsHover[id] || 0;
      this.chipsHover[id] = Math.abs(target - cur) < 0.01 ? target : cur + (target - cur) * k(0.07);
    }
    const p = this.panel;
    if (p.items.length) {
      p.reveal = Math.min(1, p.reveal + (1 - p.reveal) * k(0.06));
      if (p.reveal > 0.995) p.reveal = 1;
      if (p.sel >= 0) {
        const d = p.sel - p.selPosAbs;
        p.selPosAbs = Math.abs(d) < 0.01 ? p.sel : p.selPosAbs + d * k(0.05);
      }
    }
    const e = this.effortState;
    if (e) {
      e.reveal = Math.min(1, e.reveal + (1 - e.reveal) * k(0.06));
      if (e.reveal > 0.995) e.reveal = 1;
      const d = e.sel - e.posAbs;
      e.posAbs = Math.abs(d) < 0.01 ? e.sel : e.posAbs + d * k(0.05);
      const gf = this._effortFrac(e.sel);
      const dg = gf - e.gaugePos;
      e.gaugePos = Math.abs(dg) < 0.002 ? gf : e.gaugePos + dg * k(0.05);
    }
    if (this.busy) {
      this.busy.elapsed = ((now - this.busy.startedAt) / 1000).toFixed(1);
    }

    // 对话衔接动画：p 从 0 走到 1 后撤掉 intro，画面交还给正常帧
    if (this.intro) {
      const ip = (now - this.intro.startedAt) / this.intro.dur;
      if (ip >= 1) this._endIntro();
      else this.intro.p = Math.max(0, ip);
    }
    // 页头流水灯：按分桶节流地触发一次重排（_syncWrapped 只重算字标那几行）
    if (this.animate && this._hasWordmark) {
      const b = Math.floor(now / WORDMARK_MS);
      if (b !== this._wordmarkBucket) { this._wordmarkBucket = b; this._touchText(); }
    }

    if (this.animate || this._dirty) this._renderNow();
    this._wordmarkForce = false;
  }

  _renderNow() {
    if (this._cleaned || this._suspended) return;
    const W = this._termWidth();
    const H = this._termHeight();
    const now = this.now();

    this._syncWrapped(W);
    this.scroll = Math.max(0, Math.min(this._maxScroll(W, H), this.scroll));

    // 输入视图（水平滚动、光标位置）
    const fieldW = Math.max(4, W - FIELD_LEFT - FIELD_RIGHT_PAD);
    const iv = inputView(this.input.text, this.input.caret, fieldW, this.inputScroll);
    this.inputScroll = iv.scrollCol;

    // 光标闪烁：敲键后 480ms 常亮，之后 530ms 亮 / 530ms 灭
    let caretVisible = true;
    if ((this.busy && !this.opts.allowBusyInput?.()) || this.confirmState || this._pickResolve || this.effortState) caretVisible = false;
    else if (this.animate) {
      const dt = now - this.lastKeyAt;
      caretVisible = dt < 480 || Math.floor((dt - 480) / 530) % 2 === 0;
    }

    // 面板窗口：保证选中项在可见窗口内
    const p = this.panel;
    let panelState = null;
    if (p.items.length && !this.confirmState && !this.effortState) {
      const bodyRows = panelBodyRows(H);
      if (p.sel < 0) p.sel = 0;
      if (p.sel < p.win) p.win = p.sel;
      else if (p.sel >= p.win + bodyRows) p.win = p.sel - bodyRows + 1;
      const maxWin = Math.max(0, p.items.length - 1);
      p.win = Math.max(0, Math.min(maxWin, p.win));
      panelState = {
        items: p.items,
        sel: p.sel,
        win: p.win,
        bodyRows,
        hint: p.hint,
        query: p.query,
        total: p.total,
        pendingNames: this.opts.pendingNames() || [],
        loadedNames: this.opts.loadedNames() || [],
        reveal: this.animate ? p.reveal : 1,
        selPosAbs: this.animate ? p.selPosAbs : p.sel,
        hoverIndex: p.hoverIndex,
        mode: p.mode
      };
    }

    let confirmView = null;
    if (this.confirmState) {
      confirmView = {
        name: this.confirmState.name,
        previewLines: this.confirmState.previewLines,
        focus: this.confirmState.focus,
        hover: this.confirmState.hover
      };
    }

    let effortView = null;
    if (this.effortState && !this.confirmState) {
      const e = this.effortState;
      effortView = {
        items: e.items,
        sel: e.sel,
        hover: e.hover,
        reveal: this.animate ? e.reveal : 1,
        posAbs: this.animate ? e.posAbs : e.sel,
        gaugePos: this.animate ? e.gaugePos : this._effortFrac(e.sel),
        kind: e.kind,
        title: e.title,
        subtitle: e.subtitle,
        icon: e.icon
      };
    }

    const s = this.sessionStats;
    const st = {
      W, H, now, t0: this._t0, animate: this.animate,
      tlines: this._wrapped,
      scroll: this.scroll,
      input: { text: String(this.input.text).replace(/\n/g, '↵'), caret: this.input.caret, scrollCol: this.inputScroll, vimMode: this.vim ? this.vimMode : null },
      placeholder: this.busy && this.opts.allowBusyInput?.() ? (this.opts.busyHint?.() || 'Enter 排队 · /steer 追加要求') : PLACEHOLDER,
      todos: typeof this.opts.todos === 'function' ? (this.opts.todos() || []) : [],
      busy: this.busy,
      busyInput: !!this.busy && !!this.opts.allowBusyInput?.(),
      activity: this.activity,
      caretVisible,
      panel: panelState,
      confirm: confirmView,
      effort: effortView,
      intro: this.intro ? { p: this.intro.p, version: this.intro.version || '' } : null,
      chipsHover: this.chipsHover,
      status: {
        model: this.config.model || '',
        styleName: styleTag(this.styleId),
        reasoning: this.reasoningEffort,
        mode: this.mode,
        sessionTokens: (s.totalTokens || 0).toLocaleString(),
        sessionCost: (s.cost || 0).toFixed(4),
        update: this.sessionUpdate,
        scroll: this.scroll
      }
    };

    // 确认卡片太矮放不下时（极小终端）最少也要保证按钮行可见：压缩预览行
    if (confirmView) {
      const lay = confirmLayout(st);
      if (lay.topRow < 0) {
        st.confirm = Object.assign({}, confirmView, { previewLines: [] });
      }
    }

    const frame = renderFrame(st);
    const rows = frame.rows;

    // 正文里的可点击行（折叠的思考链摘要）：按当前视口把折行下标映射回屏幕行号
    // 任务清单面板占用的底部行不属于正文视口，不注册热区（避免点到面板却触发了下面折叠行的展开/收起）
    const tHits = [];
    const viewH = Math.max(0, H - DOCK_H - this._todoPanelRows(H));
    const totalL = this._wrapped.length;
    const tScroll = Math.max(0, Math.min(Math.max(0, totalL - viewH), this.scroll));
    const tEnd = totalL - tScroll;
    const tStart = Math.max(0, tEnd - viewH);
    for (let r = 0; r < viewH; r++) {
      const li = tStart + r;
      if (li < 0 || li >= totalL || li >= tEnd) continue;
      const m = this._wrappedMeta[li];
      if (m && m.kind === 'reasoning-toggle') {
        tHits.push({ x1: 1, y1: r + 1, x2: W, y2: r + 1, kind: 'reasoning-toggle', payload: m.id });
      }
      if (m && Array.isArray(m.hits)) {
        for (const h of m.hits) tHits.push({ x1: h.x1, y1: r + 1, x2: h.x2, y2: r + 1, kind: h.kind, payload: h.payload });
      }
    }

    const last = this._lastRows;
    let outBuf = '';
    if (!last || last.length !== rows.length || this._lastW !== W || this._lastH !== H) {
      outBuf += '\x1b[0m\x1b[2J';
    }
    for (let r = 0; r < rows.length; r++) {
      if (last && last[r] === rows[r]) continue;
      // 行宽已等于终端宽度时无需先擦除整行（\x1b[2K 会让旧行先闪成空白）；仅内容不足 W 列时才擦
      const needErase = visWidth(rows[r]) < W ? '\x1b[2K' : '';
      outBuf += `\x1b[${r + 1};1H${needErase}${rows[r]}`;
    }
    if (outBuf) {
      // 同步输出：同一帧的多行改写合并刷新，避免动画/悬停重绘时闪烁
      try { this.out.write(SYNC_ON + outBuf + SYNC_OFF); } catch (e) { /* 输出流已关闭 */ }
    }
    this._lastRows = rows;
    // 任务清单面板只是展示、不响应点击；不能让它盖住正文底部折叠行的点击热区
    const frameHits = (frame.hits || []).filter(h => h.kind !== 'todo-panel');
    this._lastHits = tHits.length ? tHits.concat(frameHits) : frameHits;
    this._lastW = W;
    this._lastH = H;
    this._dirty = false;
    this._wrapDirty = false;
  }

  _hitTest(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const hits = this._lastHits || [];
    for (let i = hits.length - 1; i >= 0; i--) {
      const h = hits[i];
      if (x >= h.x1 && x <= h.x2 && y >= h.y1 && y <= h.y2) return h;
    }
    return null;
  }

  // ─────────────────────────── 键盘 ───────────────────────────

  _handleKey(name, matches, data) {
    if (this._cleaned || this._suspended) return;
    const now = this.now();
    this.lastKeyAt = now;
    this.activity = 1;
    this._dirty = true;

    const cp = data && typeof data.codepoint === 'number' ? data.codepoint
      : (data && data.isCharacter && typeof data.code === 'number' ? data.code : null);
    const ch = cp !== null && cp !== undefined ? String.fromCodePoint(cp) : '';
    const isChar = !!(data && data.isCharacter && !data.isControl);

    // 0) 对话衔接动画进行中：任意按键立即结束衔接（不吞按键，照常处理）
    if (this.intro) this._endIntro();

    // 1) 确认卡片优先
    if (this.confirmState) {
      this._handleConfirmKey(name, ch, isChar);
      return;
    }

    // 1.5) 思考强度浮层（/think）
    if (this.effortState) {
      this._handleEffortKey(name, ch, isChar);
      return;
    }

    // 网络请求期间可编辑输入。确认卡片和其他忙碌状态仍独占输入。
    if (this.busy) {
      if (name === 'ESCAPE') { this.opts.onAbort(); return; }
      if (name === 'CTRL_C') { this._quit(); return; }
      if (!this.opts.allowBusyInput?.()) return;
    }

    // 3) 候选面板（斜杠搜索 / 二级选择）
    if (this.panel.items.length > 0) {
      if (this._handlePanelKey(name, ch, isChar)) return;
    }

    // 3.5) vim normal 模式
    if (this.vim && this.vimMode === 'normal') {
      if (this._handleVimNormal(name, ch, isChar)) return;
    }

    // 4) 编辑键
    switch (name) {
      case 'CTRL_C': this._quit(); return;
      case 'ESCAPE':
        if (this.vim) { this.vimMode = 'normal'; this._vimPending = ''; this._dirty = true; return; }
        break;
      case 'CTRL_J':
      case 'SHIFT_ENTER': this.input.insertNewline(); this._afterInputChange(); return;
      case 'CTRL_L': this._lastRows = null; this._renderNow(); return;
      case 'ENTER': this._submitInput(); return;
      case 'BACKSPACE': this.input.backspace(); this._afterInputChange(); return;
      case 'DELETE':
      case 'CTRL_D': this.input.deleteForward(); this._afterInputChange(); return;
      case 'LEFT':
      case 'SHIFT_LEFT': this.input.moveLeft(); this._afterCaretMove(); return;
      case 'RIGHT':
      case 'SHIFT_RIGHT': this.input.moveRight(); this._afterCaretMove(); return;
      case 'CTRL_LEFT':
      case 'ALT_LEFT': this.input.moveWordLeft(); this._afterCaretMove(); return;
      case 'CTRL_RIGHT':
      case 'ALT_RIGHT': this.input.moveWordRight(); this._afterCaretMove(); return;
      case 'HOME':
      case 'CTRL_A':
      case 'SHIFT_HOME': this.input.home(); this._afterCaretMove(); return;
      case 'END':
      case 'CTRL_E':
      case 'SHIFT_END': this.input.end(); this._afterCaretMove(); return;
      case 'CTRL_K': this.input.killToEnd(); this._afterInputChange(); return;
      case 'CTRL_U': this.input.killToStart(); this._afterInputChange(); return;
      case 'CTRL_W': this.input.deleteWordBefore(); this._afterInputChange(); return;
      case 'CTRL_V': this.pasteClipboard(); return;
      case 'UP':
        if (this.input.text.includes('\n') && this.input.moveLineUp()) { this._afterCaretMove(); return; }
        this.input.historyPrev(); this._afterCaretMove(); return;
      case 'DOWN':
        if (this.input.text.includes('\n') && this.input.moveLineDown()) { this._afterCaretMove(); return; }
        this.input.historyNext(); this._afterCaretMove(); return;
      case 'PAGE_UP': { const h = this._termHeight(); this._scrollBy(Math.max(1, h - DOCK_H - this._todoPanelRows(h) - 1)); return; }
      case 'PAGE_DOWN': { const h = this._termHeight(); this._scrollBy(-Math.max(1, h - DOCK_H - this._todoPanelRows(h) - 1)); return; }
      default: break;
    }

    // 5) 普通字符
    if (isChar && ch) {
      if (this.panel.mode === 'pick' && this._pickResolve && /^[1-9]$/.test(ch)) {
        const it = this.panel.items[Number(ch) - 1];
        if (it) { this._acceptPanelItem(it); return; }
      }
      this.input.insert(ch);
      this._refreshPanel();
      this._dirty = true;
    }
  }

  /** 切换 vim 模式（/vim 命令或 config.vim） */
  toggleVim(force) {
    this.vim = force === undefined ? !this.vim : !!force;
    this.vimMode = 'insert';
    this._vimPending = '';
    this._dirty = true;
    return this.vim;
  }

  /** vim normal 模式按键处理；返回 true 表示已消费 */
  _handleVimNormal(name, ch, isChar) {
    const m = this.input;
    const pending = this._vimPending;
    this._vimPending = '';
    if (pending) {
      if (pending === 'd') {
        if (ch === 'd') { m.deleteLine(); this._afterInputChange(); return true; }
        if (ch === 'w') { m.deleteWordBefore(); this._afterInputChange(); return true; }
        if (ch === D) { m.killToEnd(); this._afterInputChange(); return true; }
        return true;
      }
      if (pending === 'c') {
        if (ch === 'c') {
          const b = m.lineBounds();
          m.text = m.text.slice(0, b.start) + m.text.slice(b.end);
          m.caret = b.start;
          this.vimMode = 'insert';
          this._afterInputChange();
          return true;
        }
        return true;
      }
      if (pending === 'g') {
        if (ch === 'g') { m.caret = 0; this._afterCaretMove(); return true; }
        return true;
      }
      return true;
    }
    switch (name) {
      case 'ENTER': this._submitInput(); return true;
      case 'ESCAPE': this._vimPending = ''; this._dirty = true; return true;
      case 'LEFT': m.moveLeft(); this._afterCaretMove(); return true;
      case 'RIGHT': m.moveRight(); this._afterCaretMove(); return true;
      case 'UP': m.moveLineUp(); this._afterCaretMove(); return true;
      case 'DOWN': m.moveLineDown(); this._afterCaretMove(); return true;
      case 'HOME': m.home(); this._afterCaretMove(); return true;
      case 'END': m.end(); this._afterCaretMove(); return true;
      case 'BACKSPACE': m.moveLeft(); this._afterCaretMove(); return true;
      case 'DELETE': m.deleteForward(); this._afterInputChange(); return true;
      case 'CTRL_C': this._quit(); return true;
      default: break;
    }
    if (!isChar || !ch) return false;
    switch (ch) {
      case 'i': this.vimMode = 'insert'; this._dirty = true; return true;
      case 'a': m.moveRight(); this.vimMode = 'insert'; this._dirty = true; return true;
      case 'A': m.end(); this.vimMode = 'insert'; this._dirty = true; return true;
      case 'I': m.home(); this.vimMode = 'insert'; this._dirty = true; return true;
      case 'o': m.end(); m.insertNewline(); this.vimMode = 'insert'; this._afterInputChange(); return true;
      case 'O': m.home(); m.insertNewline(); m.moveLineUp(); this.vimMode = 'insert'; this._afterInputChange(); return true;
      case 'h': m.moveLeft(); this._afterCaretMove(); return true;
      case 'l': m.moveRight(); this._afterCaretMove(); return true;
      case 'j': m.moveLineDown(); this._afterCaretMove(); return true;
      case 'k': m.moveLineUp(); this._afterCaretMove(); return true;
      case '0': m.home(); this._afterCaretMove(); return true;
      case D: m.end(); this._afterCaretMove(); return true;
      case 'w': m.moveWordRight(); this._afterCaretMove(); return true;
      case 'b': m.moveWordLeft(); this._afterCaretMove(); return true;
      case 'x': m.deleteForward(); this._afterInputChange(); return true;
      case 'X': m.backspace(); this._afterInputChange(); return true;
      case 'D': m.killToEnd(); this._afterInputChange(); return true;
      case 'C': m.killToEnd(); this.vimMode = 'insert'; this._afterInputChange(); return true;
      case 'd': case 'c': case 'g': this._vimPending = ch; this._dirty = true; return true;
      default: return true;   // normal 模式下其他字符不插入文本
    }
  }

  _afterInputChange() {
    this.inputScroll = this.inputScroll; // 视图自行校正
    this._refreshPanel();
    this._dirty = true;
  }

  _afterCaretMove() {
    // 光标移动不改变面板查询词，但输入框需重绘
    this._dirty = true;
  }

  _submitInput() {
    const raw = this.input.text;
    if (!raw.trim()) return;
    // 面板打开且不是完整的可执行命令 → 交给面板接受（光标在命令中间也按整串判断）
    if (!this.busy && this.panel.items.length > 0 && !this._isCommandForm(raw)) {
      const it = this.panel.items[Math.max(0, this.panel.sel)];
      if (it) { this._acceptPanelItem(it); return; }
    }
    // 粘贴折叠占位符展开回完整文本（发送的永远是完整粘贴内容）
    let text = this._pastes.expand(raw.trim());
    this._pastes.clear();
    // 拖拽文件进输入框 / 粘贴文件路径：把存在的本地路径规范成绝对路径（含空格时加引号）
    try {
      const dropped = normalizeDroppedText(text, { cwd: process.cwd() });
      if (dropped.paths.length) text = dropped.text;
    } catch (e) { /* 规范化失败就按原文提交 */ }
    this.input.pushHistory(text);
    this.input.clear();
    this.inputScroll = 0;
    this.panel.dismissed = false;
    this._hidePanel();
    this.scroll = 0;
    this._dirty = true;
    this._dispatch(text);
  }

  _dispatch(text) {
    // onSubmit 可能同步也可能异步；异常统一打到正文区，绝不让一次提交崩掉界面
    let p;
    try { p = this.opts.onSubmit(text); } catch (e) { this.showError(e && e.message ? e.message : String(e)); return; }
    if (p && typeof p.catch === 'function') {
      p.catch((e) => this.showError(e && e.message ? e.message : String(e)));
    }
  }

  _quit() {
    this.cleanup();
    try {
      this.term.clear();
      this.term.cyan('\n再见！\n\n');
    } catch (e) { /* ignore */ }
    this.exit(0);
  }

  // ─────────────────────────── 确认卡片按键 ───────────────────────────

  _handleConfirmKey(name, ch, isChar) {
    const c = this.confirmState;
    if (!c) return;
    if (isChar) {
      const low = ch.toLowerCase();
      if (low === 'y' || low === 'n' || low === 'a' || low === 's') { this._resolveConfirm(low); return; }
    }
    switch (name) {
      case 'LEFT': case 'UP': case 'SHIFT_TAB':
        c.focus = (c.focus + CONFIRM_IDS.length - 1) % CONFIRM_IDS.length; this._dirty = true; return;
      case 'RIGHT': case 'DOWN': case 'TAB':
        c.focus = (c.focus + 1) % CONFIRM_IDS.length; this._dirty = true; return;
      case 'ENTER':
        this._resolveConfirm(CONFIRM_IDS[c.focus]); return;
      case 'ESCAPE':
        this._resolveConfirm('n'); return;
      case 'CTRL_C':
        this._quit(); return;
      default: return;
    }
  }

  _resolveConfirm(id) {
    const c = this.confirmState;
    if (!c) return;
    this.confirmState = null;
    this._dirty = true;
    if (typeof c.resolve === 'function') c.resolve(id);
  }

  // ─────────────────────────── 候选面板 ───────────────────────────

  _isCommandForm(buf) {
    const low = String(buf || '').toLowerCase().trim();
    if (low === '/skills all') return true;
    // 完整的斜杠命令，或「已知命令 + 空格 + 参数」（如 /mod auto、/think high、/style neko）
    return (this.opts.commands || []).some((c) => {
      const cmd = String(c.cmd).toLowerCase();
      return low === cmd || low.startsWith(cmd + ' ');
    });
  }

  _refreshPanel() {
    if (this.busy && !this._pickResolve) { this._hidePanel(); return; }
    const text = this.input.text;
    const p = this.panel;
    if (this._pickResolve) return;             // 二级选择进行中，输入不会流到这里
    if (!text.startsWith('/')) {
      // @ 文件补全
      const at = typeof this.opts.fileCompletions === 'function' ? fileCompletion.atQuery(text, this.input.caret) : null;
      if (at) {
        if (p.dismissed && text === p.dismissedText) { this._hidePanel(); return; }
        p.dismissed = false;
        let items = [];
        try { items = this.opts.fileCompletions(at.query) || []; } catch (e) { items = []; }
        const wasFile = p.items.length > 0 && p.mode === 'file';
        p.mode = 'file';
        p.hint = '';
        p.query = at.query;
        p.atRange = { start: at.start, end: at.end };
        p.items = items;
        p.total = items.length;
        p.sel = items.length ? 0 : -1;
        p.win = 0;
        p.hoverIndex = -1;
        if (!wasFile) { p.reveal = 0; p.selPosAbs = Math.max(0, p.sel); }
        this._dirty = true;
        return;
      }
      p.dismissed = false;
      this._hidePanel();
      return;
    }
    // Esc 收起后：输入内容没变就保持收起，继续编辑（内容变化）则重新打开
    if (p.dismissed && text === p.dismissedText) {
      this._hidePanel();
      return;
    }
    if (p.dismissed) p.dismissed = false;
    if (this._isCommandForm(text)) {
      this._hidePanel();
      return;
    }
    const query = text.slice(1).trim();
    const wasOpen = p.items.length > 0 && p.mode === 'slash';
    const r = skillPanel.buildItems({
      skills: this.opts.skills() || [],
      commands: this.opts.commands || [],
      query
    });
    p.mode = 'slash';
    p.hint = '';
    p.query = query;
    p.items = r.items;
    p.total = r.total;
    p.sel = r.items.length ? 0 : -1;
    p.win = 0;
    p.hoverIndex = -1;
    if (!wasOpen) { p.reveal = 0; p.selPosAbs = Math.max(0, p.sel); }
    else if (p.sel >= 0 && p.selPosAbs < 0) p.selPosAbs = 0;
    this._dirty = true;
  }

  _hidePanel() {
    const p = this.panel;
    if (!p.items.length && p.mode === 'slash' && !p.hint) { p.sel = -1; p.win = 0; return; }
    p.items = [];
    p.sel = -1;
    p.win = 0;
    p.total = 0;
    p.query = '';
    p.mode = 'slash';
    p.atRange = null;
    p.hint = '';
    p.reveal = 0;
    p.selPosAbs = 0;
    p.hoverIndex = -1;
    this._dirty = true;
  }

  _moveSel(delta) {
    const p = this.panel;
    const n = p.items.length;
    if (!n) return;
    const bodyRows = panelBodyRows(this._termHeight());
    p.sel = Math.max(0, Math.min(n - 1, (p.sel < 0 ? 0 : p.sel) + delta));
    if (p.sel < p.win) p.win = p.sel;
    else if (p.sel >= p.win + bodyRows) p.win = p.sel - bodyRows + 1;
    this._dirty = true;
  }

  _jumpSel(to) {
    const p = this.panel;
    const n = p.items.length;
    if (!n) return;
    const bodyRows = panelBodyRows(this._termHeight());
    p.sel = Math.max(0, Math.min(n - 1, to));
    if (p.sel < p.win) p.win = p.sel;
    else if (p.sel >= p.win + bodyRows) p.win = Math.max(0, p.sel - bodyRows + 1);
    this._dirty = true;
  }

  /** @returns {boolean} true = 按键已被面板消费 */
  _handlePanelKey(name, ch, isChar) {
    const p = this.panel;
    const bodyRows = panelBodyRows(this._termHeight());
    switch (name) {
      case 'UP': this._moveSel(-1); return true;
      case 'DOWN': this._moveSel(1); return true;
      case 'PAGE_UP': this._moveSel(-bodyRows); return true;
      case 'PAGE_DOWN': this._moveSel(bodyRows); return true;
      case 'HOME': this._jumpSel(0); return true;
      case 'END': this._jumpSel(p.items.length - 1); return true;
      case 'TAB': case 'SHIFT_TAB':
        this._acceptPanelItem(p.items[Math.max(0, p.sel)]);
        return true;
      case 'ESCAPE': {
        const wasPick = p.mode === 'pick';
        if (wasPick) {
          this._hidePanel();
          this._resolvePick(null);
          return true;
        }
        p.dismissed = true;
        p.dismissedText = this.input.text;
        this._hidePanel();
        return true;
      }
      case 'ENTER': {
        if (p.mode === 'pick') {
          this._acceptPanelItem(p.items[Math.max(0, p.sel)]);
          return true;
        }
        if (!this._isCommandForm(this.input.text)) {
          this._acceptPanelItem(p.items[Math.max(0, p.sel)]);
          return true;
        }
        return false; // 完整命令：留给提交逻辑
      }
      default: break;
    }
    if (isChar && p.mode === 'pick') {
      if (/^[1-9]$/.test(ch)) {
        const it = p.items[Number(ch) - 1];
        if (it) { this._acceptPanelItem(it); return true; }
        return true;
      }
      // 其他字符：收起二级面板（视为取消），字符继续走正常输入
      this._hidePanel();
      this._resolvePick(null);
      return false;
    }
    return false;
  }

  _acceptPanelItem(item) {
    if (!item) return;
    const wasPick = this.panel.mode === 'pick';
    const wasFile = this.panel.mode === 'file';
    const atRange = this.panel.atRange;
    this._hidePanel();
    if (wasPick) { this._resolvePick(item); return; }
    if (wasFile && item.type === 'file' && atRange) {
      const ins = '@' + String(item.rel || item.path || '').replace(/\\/g, '/') + ' ';
      const t = this.input.text;
      this.input.text = t.slice(0, atRange.start) + ins + t.slice(atRange.end);
      this.input.caret = atRange.start + ins.length;
      this.panel.dismissed = false;
      this._dirty = true;
      this._refreshPanel();
      return;
    }
    this.panel.dismissed = false;
    try { this.opts.onAcceptItem(item); } catch (e) { this.showError(e && e.message ? e.message : String(e)); }
    this._refreshPanel();
    this._dirty = true;
  }

  _resolvePick(item) {
    const r = this._pickResolve;
    this._pickResolve = null;
    this._dirty = true;
    if (typeof r === 'function') r(item);
  }

  // ─────────────────────────── 鼠标 ───────────────────────────

  _setHoverChip(id) {
    let changed = false;
    for (const cid of HOVER_CHIPS) {
      const v = cid === id ? 1 : 0;
      if (this.chipTarget[cid] !== v) { this.chipTarget[cid] = v; changed = true; }
    }
    return changed;
  }

  _handleMouse(name, data) {
    if (this._cleaned || this._suspended || !data) return;
    const x = data.x, y = data.y;
    if (name === 'MOUSE_WHEEL_UP' || name === 'MOUSE_WHEEL_DOWN') {
      const up = name === 'MOUSE_WHEEL_UP';
      const hit = this._hitTest(x, y);
      if (this.effortState) {
        this._moveEffort(up ? -1 : 1);   // 强度浮层上滚轮 = 切换档位
      } else if (hit && hit.kind === 'panel-item' && this.panel.items.length && !this.busy && !this.confirmState) {
        this._moveSel(up ? -1 : 1);   // 面板上滚轮 = 上下移动选中项
      } else {
        this._scrollBy(up ? WHEEL_LINES : -WHEEL_LINES);  // 正文上滚 = 回看更早内容
      }
      return;
    }
    if (name === 'MOUSE_MOTION' || name === 'MOUSE_LEFT_DRAG') {
      this._hoverAt(x, y);
      return;
    }
    if (name === 'MOUSE_LEFT_BUTTON_PRESSED' || name === 'MOUSE_LEFT_BUTTON') {
      this._clickAt(x, y);
    }
  }

  _hoverAt(x, y) {
    const hit = this._hitTest(x, y);
    if (this._setHoverChip(hit && hit.kind === 'chip' ? hit.payload : null)) this._dirty = true;

    // 面板悬停行
    const p = this.panel;
    const hoverIdx = hit && hit.kind === 'panel-item' ? hit.payload : -1;
    if (hoverIdx !== p.hoverIndex) { p.hoverIndex = hoverIdx; this._dirty = true; }

    // 确认按钮悬停
    if (this.confirmState) {
      const hb = hit && hit.kind === 'confirm-btn' ? CONFIRM_IDS.indexOf(hit.payload) : -1;
      if (hb !== this.confirmState.hover) { this.confirmState.hover = hb; this._dirty = true; }
    }

    // 强度浮层档位悬停
    if (this.effortState) {
      const eh = hit && hit.kind === 'effort-item' ? hit.payload : -1;
      if (eh !== this.effortState.hover) { this.effortState.hover = eh; this._dirty = true; }
    }
  }

  _clickAt(x, y) {
    const hit = this._hitTest(x, y);
    this.activity = 1;
    this.lastKeyAt = this.now();

    // 确认按钮
    if (this.confirmState) {
      if (hit && hit.kind === 'confirm-btn') this._resolveConfirm(hit.payload);
      return;
    }
    // 思考强度浮层：点档位 = 选中并确认
    if (this.effortState) {
      if (hit && hit.kind === 'effort-item') {
        this._jumpEffort(hit.payload);
        this._acceptEffort();
      }
      return;
    }
    // 折叠的思考链摘要：点击展开 / 收起（流式思考中也允许点开）
    if (hit && hit.kind === 'reasoning-toggle') {
      this.toggleReasoning(hit.payload);
      return;
    }
    if (hit && hit.kind === 'tool-more') {
      const blk = this._blocks.get(hit.payload);
      if (blk?.expanded) {
        blk.showAll = true;
        this._invalidateBlock(blk);
        this._afterAppend();
        this._dirty = true;
      }
      return;
    }
    // 内联 diff 的 hunk 评审：点「接受 / 拒绝」立即生效（不需要等当前回合结束）
    if (hit && (hit.kind === 'hunk-accept' || hit.kind === 'hunk-reject')) {
      this._hunkDecision(hit.payload, hit.kind === 'hunk-accept');
      return;
    }
    if (this.busy) return;

    if (hit && hit.kind === 'panel-item') {
      const p = this.panel;
      if (p.items.length) {
        p.sel = Math.max(0, Math.min(p.items.length - 1, hit.payload));
        this._acceptPanelItem(p.items[p.sel]);
      }
      return;
    }
    if (hit && hit.kind === 'chip') {
      const action = { model: '/model', style: '/style', think: '/think', mode: '/mod', help: '/help', clear: '/clear' }[hit.payload];
      if (action) {
        this.input.clear();
        this.inputScroll = 0;
        this.panel.dismissed = false;
        this._hidePanel();
        this.scroll = 0;
        this._dirty = true;
        this._dispatch(action);
      }
      return;
    }
    if (hit && hit.kind === 'input') {
      // 点击输入框：按显示列定位光标（考虑水平滚动）
      const clickCol = x - FIELD_LEFT + this.inputScroll;
      const caret = caretFromVisual(this.input.text, Math.max(0, clickCol));
      this.input.caret = caret;
      this.input.histPos = -1;
      this._dirty = true;
      return;
    }
    if (hit && hit.kind === 'dock-focus') {
      // 点边框：焦点回到行尾
      this.input.caret = this.input.text.length;
      this._dirty = true;
      return;
    }
    // 点在正文空白处：清掉悬停态
    this._setHoverChip(null);
    this.panel.hoverIndex = -1;
    this._dirty = true;
  }

  // ─────────────────────────── 滚动 / 尺寸 ───────────────────────────

  _scrollBy(delta) {
    const W = this._termWidth();
    const H = this._termHeight();
    const max = this._maxScroll(W, H);
    this.scroll = Math.max(0, Math.min(max, this.scroll + delta));
    this._dirty = true;
  }

  _handleResize() {
    if (this._cleaned) return;
    // 尺寸变化：折行缓存全部失效（宽度变了），滚动位置在下一次 render 里重新夹紧
    this._wrapCache = [];
    this._wrapped = [];
    this._wrapWidth = 0;
    this._wrapDirty = true;
    this._builtVersion = -1;
    this._lastRows = null;
    this._dirty = true;
    this._renderNow();
  }
}

module.exports = REPLDockUI;
