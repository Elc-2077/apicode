// 常驻 LSP 会话池测试：复用同一语言服务器进程，didChange 后旧诊断作废、只返回本次编辑后的最新诊断
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LspClient } = require('../src/lsp-client');
const session = require('../src/lsp-session');

function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-lsp-')); }

// 极简假 LSP 服务器：initialize 计数，didOpen / didChange 时按文本里的 ERROR 行发布诊断
const FAKE_SERVER = `
let buf = Buffer.alloc(0);
let initCount = 0;
let docText = '';
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf-8');
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'utf-8'), body]));
}
function publish(uri) {
  const lines = docText.split(/\\r?\\n/);
  const diags = [];
  lines.forEach((l, i) => { if (l.includes('ERROR')) diags.push({ range: { start: { line: i, character: 0 }, end: { line: i, character: 5 } }, severity: 1, message: 'boom ' + i + ' pid=' + process.pid + ' init=' + initCount }); });
  send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: diags } });
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const header = buf.slice(0, idx).toString('utf-8');
    const m = /content-length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.slice(idx + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString('utf-8'));
    buf = buf.slice(idx + 4 + len);
    if (msg.method === 'initialize') { initCount++; send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }); }
    else if (msg.method === 'shutdown') send({ jsonrpc: '2.0', id: msg.id, result: null });
    else if (msg.method === 'exit') process.exit(0);
    else if (msg.method === 'textDocument/didOpen') { docText = msg.params.textDocument.text; publish(msg.params.textDocument.uri); }
    else if (msg.method === 'textDocument/didChange') { docText = msg.params.contentChanges[0].text; publish(msg.params.textDocument.uri); }
  }
});
`;

function makeServer() {
  const dir = tmpDir('apicode-lsp-srv-');
  const file = path.join(dir, 'fake-lsp.js');
  fs.writeFileSync(file, FAKE_SERVER, 'utf8');
  return { extensions: ['.ts'], command: process.execPath, args: [file], languageId: 'typescript', name: 'fake' };
}

test('lsp-session: 常驻模式复用同一进程，didChange 后返回最新诊断（旧报错不残留）', async () => {
  const root = tmpDir('apicode-lsp-proj-');
  const target = path.join(root, 'a.ts');
  fs.writeFileSync(target, 'const a = 1;\nERROR here\n', 'utf8');
  const servers = [makeServer()];
  try {
    const r1 = await session.residentDiagnostics({ file: target, rootDir: root, servers, timeoutMs: 5000 });
    assert.equal(r1.ok, true);
    assert.equal(r1.resident, true);
    assert.equal(r1.diagnostics.length, 1);
    assert.ok(r1.text.includes('boom 1'));
    const pid1 = /pid=(\d+)/.exec(r1.diagnostics[0].message)[1];
    const init1 = /init=(\d+)/.exec(r1.diagnostics[0].message)[1];
    assert.equal(init1, '1');

    // 再次调用（模拟 edit_file 后）：走 didChange，同一进程，旧诊断被替换
    fs.writeFileSync(target, 'const a = 2;\nconst b = 3;\n', 'utf8');
    const r2 = await session.residentDiagnostics({ file: target, rootDir: root, servers, timeoutMs: 5000 });
    assert.equal(r2.ok, true);
    assert.equal(r2.diagnostics.length, 0, '修好后不应残留上一次的报错');
    assert.equal(r2.text, '');

    // 又改坏了：仍然是同一个进程（init=1），但返回新的报错
    fs.writeFileSync(target, 'ok\nok\nERROR again\n', 'utf8');
    const r3 = await session.residentDiagnostics({ file: target, rootDir: root, servers, timeoutMs: 5000 });
    assert.equal(r3.diagnostics.length, 1);
    assert.ok(r3.diagnostics[0].message.includes('boom 2'));
    assert.ok(r3.diagnostics[0].message.includes('pid=' + pid1), '应复用同一语言服务器进程');
    assert.ok(r3.diagnostics[0].message.includes('init=1'), '不应重新 initialize');
    assert.ok(session.listResidents().some(e => e.docs === 1));
  } finally {
    session.stopAllResidents();
  }
});

test('lsp-session: 无匹配服务器 / 关闭时跳过；stopAllResidents 清理进程', async () => {
  const root = tmpDir('apicode-lsp-proj-');
  const r = await session.residentDiagnostics({ file: path.join(root, 'x.rs'), rootDir: root, servers: [makeServer()] });
  assert.equal(r.skipped, true);
  const r2 = await session.residentDiagnostics({ file: path.join(root, 'x.ts'), rootDir: root, servers: [], enabled: false });
  assert.equal(r2.skipped, true);
  session.stopAllResidents();
  assert.equal(session.listResidents().length, 0);
});

test('lsp-client: waitDiagnostics 在 didChange 后等待新的 publish（不立即返回旧结果）', async () => {
  const dir = tmpDir('apicode-lsp-srv-');
  const file = path.join(dir, 'fake-lsp.js');
  fs.writeFileSync(file, FAKE_SERVER, 'utf8');
  const target = path.join(dir, 'b.ts');
  const client = new LspClient({ command: process.execPath, args: [file], cwd: dir, timeoutMs: 3000 });
  try {
    await client.initialize();
    client.didOpen(target, 'ERROR one\n', 'typescript');
    const first = await client.waitDiagnostics(target, 3000);
    assert.equal(first.length, 1);
    // 内容改好：旧结果必须作废，等服务器 publish 新的空诊断
    client.didChange(target, 'all good\n', 2);
    const second = await client.waitDiagnostics(target, 3000);
    assert.equal(second.length, 0);
  } finally {
    await client.stop();
  }
});
