/**
 * 会话历史持久化：把 REPL 对话（模型上下文 + 用于回放的纯文本记录）存到本地，
 * 供 /history 命令查看并恢复历史对话继续聊。
 *
 * 存储：
 *   - 优先写入统一状态库 <APICODE_HOME>/state.db 的 sessions 表（SQLite WAL，多窗口并发安全）；
 *   - node:sqlite 不可用时（或 APICODE_STATE_STORE=json）回退到 <数据目录>/sessions/<id>.json；
 *   - 旧的 JSON 会话文件在首次读取时自动导入状态库，不丢历史。
 * 每条会话：
 *   { id, title, model, cwd, createdAt, updatedAt, messages, display }
 *   - messages：Agent 原始消息数组（OpenAI / Anthropic 格式），恢复时直接装回 Agent
 *   - display：[{ role: 'user'|'assistant'|'tool'|'reasoning', text }]，只用于 /history 回放展示
 */

const fs = require('fs');
const path = require('path');
const stateStore = require('./state-store');

const MAX_SESSIONS = 200;
const MAX_FILE_BYTES = 8 * 1024 * 1024; // 单条会话上限 8MB（含图片 base64 时避免写爆磁盘）

// 每次现算（经 src/paths.js：APICODE_HOME > 兼容旧 ~/.api-usage-tracker > ~/.apicode）
function sessionDir() { return require('./paths').dataPath('sessions'); }

function getStore() {
  try { return stateStore.open(); } catch (e) { return null; }
}

function ensureDir() {
  try {
    const dir = sessionDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return true;
  } catch (e) {
    return false;
  }
}

function newSessionId(now) {
  const d = new Date(now == null ? Date.now() : now);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${rand}`;
}

function makeTitle(text) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!s) return '（空对话）';
  return s.length > 36 ? s.slice(0, 36) + '…' : s;
}

function safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function sessionFile(id) {
  const safe = safeId(id);
  if (!safe) return null;
  return path.join(sessionDir(), safe + '.json');
}

function normalizeSession(data) {
  if (!data || !data.id) return null;
  if (!Array.isArray(data.messages)) data.messages = [];
  if (!Array.isArray(data.display)) data.display = [];
  return data;
}

/** 读取旧 JSON 会话文件（状态库不可用或首次导入时用） */
function readSessionFile(id) {
  const file = sessionFile(id);
  if (!file) return null;
  try {
    if (!fs.existsSync(file)) return null;
    return normalizeSession(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (e) {
    return null;
  }
}

/** 列出 sessions/ 目录里的全部 JSON 会话（旧文件） */
function scanSessionFiles() {
  const out = [];
  let names = [];
  const dir = sessionDir();
  try {
    if (!fs.existsSync(dir)) return out;
    names = fs.readdirSync(dir).filter(n => n.endsWith('.json'));
  } catch (e) {
    return out;
  }
  for (const name of names) {
    try {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      const data = normalizeSession(JSON.parse(fs.readFileSync(full, 'utf8')));
      if (!data) continue;
      out.push({ data, mtime: st.mtimeMs });
    } catch (e) { /* 跳过损坏文件 */ }
  }
  return out;
}

function historyStatus(progress) {
  if (!progress) return '历史对话';
  const state = progress.state;
  if (state?.tests?.failed?.length || state?.builds?.failed?.length) return '验证失败';
  if (state?.uncertain?.length || progress.operations?.length) return '待核实';
  if (state?.phase === '待验证' || state?.phase === '待继续') return state.phase;
  if (progress.interrupted) return '已中断';
  return state?.plan?.phase === '完成' ? '已完成' : '对话';
}

function summarize(data, fallbackTime) {
  const msgs = Array.isArray(data.display) ? data.display : [];
  return {
    id: data.id,
    title: data.title || '（空对话）',
    model: data.model || '',
    cwd: data.cwd || '',
    createdAt: data.createdAt || fallbackTime || 0,
    updatedAt: data.updatedAt || fallbackTime || 0,
    interrupted: !!data.progress?.interrupted,
    status: historyStatus(data.progress),
    turns: msgs.filter(m => m.role === 'user').length,
    preview: msgs.length ? String(msgs[msgs.length - 1].text || '').replace(/\s+/g, ' ').slice(0, 48) : ''
  };
}

function saveSession(session, { checkpoint = false } = {}) {
  if (!session || !session.id) return false;
  const payload = {
    id: String(session.id),
    title: session.title || makeTitle(''),
    model: session.model || '',
    cwd: session.cwd || '',
    createdAt: session.createdAt || Date.now(),
    updatedAt: session.updatedAt || Date.now(),
    progress: session.progress || undefined,
    messages: Array.isArray(session.messages) ? session.messages : [],
    display: Array.isArray(session.display) ? session.display.slice(-400) : []
  };
  let json;
  try { json = JSON.stringify(payload); } catch (e) { return false; }
  if (Buffer.byteLength(json, 'utf8') > MAX_FILE_BYTES) {
    // 太大：丢掉最老的 display 行再试；仍超限则放弃写入
    payload.display = payload.display.slice(-40);
    try { json = JSON.stringify(payload); } catch (e) { return false; }
    if (Buffer.byteLength(json, 'utf8') > MAX_FILE_BYTES) return false;
  }
  // 1) 统一状态库（SQLite WAL）：多窗口并发写不会互相覆盖
  const store = getStore();
  if (store) {
    try {
      store.putSession(payload);
      if (!checkpoint) pruneSessions();
      return true;
    } catch (e) { /* 写入失败回退 JSON 文件 */ }
  }
  if (!ensureDir()) return false;
  const file = sessionFile(payload.id);
  if (!file) return false;
  try {
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, file);
    if (!checkpoint) pruneSessions();
    return true;
  } catch (e) {
    return false;
  }
}

function loadSession(id) {
  const safe = safeId(id);
  if (!safe) return null;
  const store = getStore();
  if (store) {
    try {
      const rec = store.getSession(safe);
      if (rec) return normalizeSession(rec);
    } catch (e) { /* 继续尝试旧文件 */ }
  }
  const data = readSessionFile(safe);
  if (data && store) {
    // 旧 JSON 会话首次读取时导入状态库（保留原文件不删）
    try { store.putSession(data); } catch (e) { /* ignore */ }
  }
  return data;
}

/** 列出历史会话（按更新时间倒序），只返回摘要字段 */
function listSessions(limit) {
  const out = [];
  const store = getStore();
  if (store) {
    let records = [];
    try { records = store.listSessions(); } catch (e) { records = []; }
    const seen = new Set(records.map(r => r && r.id).filter(Boolean));
    // 旧 JSON 会话文件：尚未进入状态库的，导入后一起参与排序
    for (const { data, mtime } of scanSessionFiles()) {
      if (seen.has(data.id)) continue;
      seen.add(data.id);
      try { store.putSession(data); } catch (e) { /* ignore */ }
      records.push(data);
    }
    for (const r of records) {
      if (!r || !r.id) continue;
      out.push(summarize(r, r.updatedAt || 0));
    }
  } else {
    for (const { data, mtime } of scanSessionFiles()) out.push(summarize(data, mtime));
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const lim = limit > 0 ? limit : 50;
  return out.slice(0, lim);
}

function pruneSessions() {
  try {
    const store = getStore();
    if (store) {
      const all = store.listSessions().filter(s => s && s.id);
      all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      for (const s of all.slice(MAX_SESSIONS)) {
        try { store.deleteSession(s.id); } catch (e) { /* ignore */ }
      }
      return;
    }
    const list = listSessions(MAX_SESSIONS + 50);
    for (const s of list.slice(MAX_SESSIONS)) {
      const f = sessionFile(s.id);
      if (f && fs.existsSync(f)) fs.unlinkSync(f);
    }
  } catch (e) { /* ignore */ }
}

/** 按 id / id 前缀 / 'last' 查找会话（找不到返回 null） */
function findSession(query) {
  const q = String(query == null ? '' : query).trim();
  if (!q || q === 'last' || q === 'latest') {
    const list = listSessions(1);
    return list.length ? loadSession(list[0].id) : null;
  }
  const direct = loadSession(q);
  if (direct) return direct;
  const list = listSessions(200);
  const hit = list.find(s => String(s.id).startsWith(q));
  return hit ? loadSession(hit.id) : null;
}

/** 最近一次会话（可按 cwd 过滤） */
function latestSession(cwd) {
  const list = listSessions(50);
  if (!cwd) return list.length ? loadSession(list[0].id) : null;
  const want = path.resolve(cwd);
  const hit = list.find(s => s.cwd && path.resolve(s.cwd) === want) || list[0];
  return hit ? loadSession(hit.id) : null;
}

/** 导出会话为 JSON 字符串（用于迁移 / 备份） */
function exportSession(id) {
  const s = loadSession(id);
  if (!s) return null;
  return JSON.stringify({ format: 'apicode-session', version: 1, session: s }, null, 2);
}

/** 导入会话：接受 JSON 字符串或对象；id 冲突时生成新 id。返回保存后的会话或 null */
function importSession(input, opts = {}) {
  let obj = input;
  if (typeof input === 'string') {
    try { obj = JSON.parse(input); } catch (e) { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  const s = obj.session && typeof obj.session === 'object' ? obj.session : obj;
  if (!Array.isArray(s.messages) && !Array.isArray(s.display)) return null;
  const session = {
    id: s.id && !loadSession(s.id) ? String(s.id) : newSessionId(),
    title: s.title || makeTitle((s.display && s.display[0] && s.display[0].text) || ''),
    model: s.model || '',
    cwd: opts.cwd || s.cwd || '',
    createdAt: s.createdAt || Date.now(),
    updatedAt: Date.now(),
    messages: Array.isArray(s.messages) ? s.messages : [],
    display: Array.isArray(s.display) ? s.display : []
  };
  return saveSession(session) ? session : null;
}

function formatTime(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

module.exports = {
  sessionDir,
  // 兼容旧读取方式：每次访问现算当前会话目录
  get SESSION_DIR() { return sessionDir(); },
  newSessionId,
  makeTitle,
  historyStatus,
  saveSession,
  loadSession,
  listSessions,
  findSession,
  latestSession,
  exportSession,
  importSession,
  formatTime
};
