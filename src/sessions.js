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

const SESSION_DIR = path.join(os.homedir(), '.api-usage-tracker', 'sessions');
const MAX_SESSIONS = 200;
const MAX_FILE_BYTES = 8 * 1024 * 1024; // 单条会话上限 8MB（含图片 base64 时避免写爆磁盘）

function ensureDir() {
  try {
    if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });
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
  return path.join(SESSION_DIR, safe + '.json');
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
  try {
    if (!fs.existsSync(SESSION_DIR)) return [];
    names = fs.readdirSync(SESSION_DIR).filter(n => n.endsWith('.json'));
  } catch (e) {
    return [];
  }
  const out = [];
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(SESSION_DIR, name));
      const data = JSON.parse(fs.readFileSync(path.join(SESSION_DIR, name), 'utf8'));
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

function formatTime(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

module.exports = {
  SESSION_DIR,
  newSessionId,
  makeTitle,
  saveSession,
  loadSession,
  listSessions,
  formatTime
};
