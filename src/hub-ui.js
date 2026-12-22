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
const pluginCreate = require('./plugin-create');
const {
  ACCENT, GREEN, YELLOW,
  MIN_W, MIN_H, FPS,
  itemKey, kindLabel, filterItems, layoutFor, actionOptions, renderHub
} = require('./hub-ui-render');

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
      create: null,
      confirm: null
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

    // 安装前先获取预览（文件 diff / 哈希 / 签名），有 opts.previewInstall 时进入确认面板
    const startInstall = (global) => {
      const it = state.items[state.sel];
      if (!it || typeof opts.install !== 'function') return;
      if (typeof opts.previewInstall !== 'function') { doInstall(global); return; }
      const which = global ? '全局' : '当前项目';
      setStatus(`正在校验 ${it.name} 并生成安装预览 …`, YELLOW);
      state.mode = 'confirm';
      state.confirm = { global: !!global, loading: true, error: '', preview: null };
      const cf = state.confirm;
      Promise.resolve()
        .then(() => opts.previewInstall(it, { global: !!global }))
        .then((r) => {
          if (state.confirm !== cf) return;
          cf.loading = false;
          if (r && r.ok && r.preview) { cf.preview = r.preview; return; }
          cf.error = (r && r.error) || '无法获取安装预览';
          setStatus('❌ 安装前检查失败：' + cf.error, ACCENT);
        })
        .catch((e) => { if (state.confirm === cf) { cf.loading = false; cf.error = String(e && e.message || e); setStatus('❌ 安装前检查失败：' + cf.error, ACCENT); } });
    };
    const cancelInstall = () => { state.confirm = null; state.mode = 'list'; };
    const confirmInstallNow = () => {
      const cf = state.confirm;
      if (!cf || cf.loading) return;
      if (cf.error) { cancelInstall(); return; }
      const g = !!cf.global;
      state.confirm = null;
      state.mode = 'list';
      doInstall(g);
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
      if (id === 'install-project') { state.mode = 'list'; startInstall(false); return; }
      if (id === 'install-global') { state.mode = 'list'; startInstall(true); return; }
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
      if (id === 'btn:install') { startInstall(false); return; }
      if (id === 'confirm:go') { confirmInstallNow(); return; }
      if (id === 'confirm:back') { cancelInstall(); return; }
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
        if (state.mode === 'confirm') state.confirm = null;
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
        if (state.mode !== 'list' && state.mode !== 'search') { if (state.mode === 'confirm') state.confirm = null; state.mode = 'list'; return; }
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
      if (key === 'CHAR' && ch === 'q' && mode !== 'search' && mode !== 'create' && mode !== 'confirm') { quit(false); return; }

      if (mode === 'confirm') {
        if (key === 'ENTER' || (key === 'CHAR' && ch === 'y')) { confirmInstallNow(); return; }
        if (key === 'ESC' || (key === 'CHAR' && ch === 'n')) { cancelInstall(); return; }
        return;
      }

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
        if (ch === 'i') { startInstall(false); return; }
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

module.exports = Object.assign({}, require('./hub-ui-render'), {
  playHub
});
