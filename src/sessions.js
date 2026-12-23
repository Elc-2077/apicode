/**
 * 会话历史持久化：把 REPL 对话（模型上下文 + 用于回放的纯文本记录）存到本地，
 * 供 /history 命令查看并恢复历史对话继续聊。
 *
 * 存储位置：~/.api-usage-tracker/sessions/<id>.json
 * 每条会话：
 *   { id, title, model, cwd, createdAt, updatedAt, messages, display }
 *   - messages：Agent 原始消息数组（OpenAI / Anthropic 格式），恢复时直接装回 Agent
 *   - display：[{ role: 'user'|'assistant'|'tool'|'reasoning', text }]，只用于 /history 回放展示
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_SESSIONS = 200;
const MAX_FILE_BYTES = 8 * 1024 * 1024; // 单条会话上限 8MB（含图片 base64 时避免写爆磁盘）

// 每次现算（经 src/paths.js：APICODE_HOME > 兼容旧 ~/.api-usage-tracker > ~/.apicode）
function sessionDir() { return require('./paths').dataPath('sessions'); }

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

function sessionFile(id) {
  const safe = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe) return null;
  return path.join(sessionDir(), safe + '.json');
}

function saveSession(session) {
  if (!session || !session.id) return false;
  if (!ensureDir()) return false;
  const file = sessionFile(session.id);
  if (!file) return false;
  const payload = {
    id: session.id,
    title: session.title || makeTitle(''),
    model: session.model || '',
    cwd: session.cwd || '',
    createdAt: session.createdAt || Date.now(),
    updatedAt: session.updatedAt || Date.now(),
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
  try {
    fs.writeFileSync(file, json, 'utf8');
    pruneSessions();
    return true;
  } catch (e) {
    return false;
  }
}

function loadSession(id) {
  const file = sessionFile(id);
  if (!file) return null;
  try {
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || !data.id) return null;
    if (!Array.isArray(data.messages)) data.messages = [];
    if (!Array.isArray(data.display)) data.display = [];
    return data;
  } catch (e) {
    return null;
  }
}

/** 列出历史会话（按更新时间倒序），只返回摘要字段 */
function listSessions(limit) {
  let names = [];
  const dir = sessionDir();
  try {
    if (!fs.existsSync(dir)) return [];
    names = fs.readdirSync(dir).filter(n => n.endsWith('.json'));
  } catch (e) {
    return [];
  }
  const out = [];
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(dir, name));
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (!data || !data.id) continue;
      const msgs = Array.isArray(data.display) ? data.display : [];
      out.push({
        id: data.id,
        title: data.title || '（空对话）',
        model: data.model || '',
        cwd: data.cwd || '',
        createdAt: data.createdAt || st.mtimeMs,
        updatedAt: data.updatedAt || st.mtimeMs,
        turns: msgs.filter(m => m.role === 'user').length,
        preview: msgs.length ? String(msgs[msgs.length - 1].text || '').replace(/\s+/g, ' ').slice(0, 48) : ''
      });
    } catch (e) { /* 跳过损坏文件 */ }
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const lim = limit > 0 ? limit : 50;
  return out.slice(0, lim);
}

function pruneSessions() {
  try {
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
  saveSession,
  loadSession,
  listSessions,
  findSession,
  latestSession,
  exportSession,
  importSession,
  formatTime
};
