/**
 * 常驻 LSP 会话池：把 lsp-client.js 的 LspClient 变成后台常驻进程（TS / Pyright / gopls / rust-analyzer 等），
 * 每次 edit_file 后只发 didChange 并等待最新 publishDiagnostics（毫秒级），而不是每次冷启动一个语言服务器。
 *   - 池按 (command, args, rootDir) 复用进程；同一文件首次 didOpen，之后 didChange 递增 version；
 *   - didChange 会作废旧诊断（见 LspClient.waitDiagnostics），保证返回的是本次编辑后的最新报错；
 *   - 进程异常退出后自动从池中移除，下次调用重新拉起；
 *   - 进程退出时统一关闭（stopAllResidents）。
 * 配置：config.lsp.resident === false 时退回一次性 collectDiagnostics。
 */

const fs = require('fs');
const path = require('path');
const { LspClient, findServerFor, formatDiagnostics } = require('./lsp-client');

const pool = new Map(); // key -> { client, ready, docs: Map<abs, version>, lastUsed, rootDir }
let exitHooked = false;

function poolKey(server, rootDir) {
  return [server.command, (server.args || []).join(' '), path.resolve(rootDir)].join('|');
}

function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  try { process.once('exit', () => { stopAllResidents(); }); } catch (e) { /* ignore */ }
}

function acquire(server, rootDir, timeoutMs) {
  const key = poolKey(server, rootDir);
  let entry = pool.get(key);
  if (entry && entry.client.exited) { pool.delete(key); entry = null; }
  if (!entry) {
    const client = new LspClient({ command: server.command, args: server.args || [], cwd: rootDir, timeoutMs: timeoutMs || 4000 });
    entry = { key, client, docs: new Map(), lastUsed: Date.now(), rootDir, server };
    entry.ready = client.initialize().catch((e) => { try { pool.delete(key); } catch (e2) { /* ignore */ } throw e; });
    // 避免未处理的 rejection 警告：真正 await 时再抛出
    entry.ready.catch(() => {});
    pool.set(key, entry);
    hookExit();
  }
  entry.lastUsed = Date.now();
  return entry;
}

/**
 * 常驻模式诊断：复用已启动的语言服务器，只发 didOpen / didChange。
 * @returns {Promise<{ok:boolean, skipped?:boolean, resident?:boolean, diagnostics:any[], text:string, error?:string}>}
 */
async function residentDiagnostics(opts = {}) {
  const file = path.resolve(opts.file || '');
  const servers = (opts.servers || (opts.config && opts.config.servers) || []).filter(Boolean);
  if (opts.enabled === false || !servers.length) return { ok: true, skipped: true, diagnostics: [], text: '' };
  const srv = findServerFor(file, servers);
  if (!srv) return { ok: true, skipped: true, diagnostics: [], text: '' };
  let text = opts.text;
  if (text == null) { try { text = fs.readFileSync(file, 'utf-8'); } catch (e) { return { ok: false, error: '读取文件失败', diagnostics: [], text: '' }; } }
  const rootDir = path.resolve(opts.rootDir || path.dirname(file));
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 4000;
  try {
    const entry = acquire(srv, rootDir, timeoutMs);
    await entry.ready;
    const ver = (entry.docs.get(file) || 0) + 1;
    if (ver === 1) entry.client.didOpen(file, text, srv.languageId);
    else entry.client.didChange(file, text, ver);
    entry.docs.set(file, ver);
    const items = await entry.client.waitDiagnostics(file, timeoutMs);
    return { ok: true, resident: true, diagnostics: items, text: formatDiagnostics(file, items) };
  } catch (e) {
    // 常驻失败（服务器启动失败 / 崩溃）：调用方可以回退一次性模式
    const key = poolKey(srv, rootDir);
    const dead = pool.get(key);
    if (dead && dead.client.exited) pool.delete(key);
    return { ok: false, error: String(e && e.message || e), diagnostics: [], text: '' };
  }
}

/** 主动关闭某个文件的常驻会话（例如项目切换 / 测试清理） */
function closeResident(server, rootDir) {
  const key = poolKey(server, rootDir);
  const entry = pool.get(key);
  if (!entry) return;
  pool.delete(key);
  try { entry.client.stop(); } catch (e) { /* ignore */ }
}

/** 关闭所有常驻语言服务器进程（同步尽力而为） */
function stopAllResidents() {
  for (const [key, entry] of Array.from(pool.entries())) {
    pool.delete(key);
    try { if (entry.client.proc && !entry.client.exited) entry.client.proc.kill(); } catch (e) { /* ignore */ }
    try { entry.client.exited = true; } catch (e) { /* ignore */ }
  }
}

/** 当前常驻会话列表（诊断 / 测试用） */
function listResidents() {
  return Array.from(pool.values()).map(e => ({ command: e.server.command, rootDir: e.rootDir, docs: e.docs.size, exited: !!e.client.exited, lastUsed: e.lastUsed }));
}

module.exports = { residentDiagnostics, closeResident, stopAllResidents, listResidents, poolKey };
