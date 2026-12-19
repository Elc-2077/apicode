const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { executeTool } = require('../src/agent-tools');
const { runHooks } = require('../src/hooks');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-sec-'));
}

// 最小可用的 PNG 头（media.readMediaFile 只做魔数识别）
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PDF_BYTES = Buffer.from('%PDF-1.4\n%fake\n', 'utf8');

test('security: 路径边界校验（项目外路径默认阻止，allowOutside 放行）', async () => {
  const rootDir = tmpDir();
  const outside = path.join(os.tmpdir(), 'apicode-outside-' + Date.now() + '.txt');
  const ctx = { rootDir, readFiles: new Set(), mode: 'auto' };
  const r = await executeTool('write_file', { path: '../' + path.basename(outside), content: 'x' }, ctx);
  assert.ok(r.includes('路径越界'), r);
  assert.ok(!fs.existsSync(outside));
  const r2 = await executeTool('read_file', { path: outside }, ctx);
  assert.ok(r2.includes('路径越界'), r2);

  // allowOutside=true 时放行
  const r3 = await executeTool('write_file', { path: outside, content: 'hi' }, Object.assign({}, ctx, { allowOutside: true }));
  assert.ok(r3.includes('已写入'), r3);
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'hi');
  fs.unlinkSync(outside);

  // 权限规则 allow:write_file(../*) 可越过边界
  const rel = '../' + path.basename(outside) + '2';
  const r4 = await executeTool('write_file', { path: rel, content: 'ok' }, Object.assign({}, ctx, { permissions: { allow: ['write_file(../*)'] } }));
  assert.ok(r4.includes('已写入'), r4);
  fs.unlinkSync(path.resolve(rootDir, rel));

  // 边界内的路径正常
  const r5 = await executeTool('write_file', { path: 'inside.txt', content: 'in' }, ctx);
  assert.ok(r5.includes('已写入'), r5);
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'inside.txt'), 'utf8'), 'in');
});

test('security: 先读后写（已存在文件必须先 read_file，新文件可直接写）', async () => {
  const rootDir = tmpDir();
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'old\n', 'utf8');
  const readFiles = new Set();
  const ctx = { rootDir, readFiles, mode: 'auto' };
  const r = await executeTool('write_file', { path: 'a.txt', content: 'new' }, ctx);
  assert.ok(r.includes('先读后写'), r);
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'a.txt'), 'utf8'), 'old\n');
  const r2 = await executeTool('edit_file', { path: 'a.txt', old_string: 'old', new_string: 'new' }, ctx);
  assert.ok(r2.includes('先读后写'), r2);
  // 新文件不需要先读
  const r3 = await executeTool('write_file', { path: 'new.txt', content: 'fresh' }, ctx);
  assert.ok(r3.includes('已写入'), r3);
  // 读之后就可以写
  const rd = await executeTool('read_file', { path: 'a.txt' }, ctx);
  assert.ok(rd.includes('old'));
  const r4 = await executeTool('edit_file', { path: 'a.txt', old_string: 'old', new_string: 'new' }, ctx);
  assert.ok(r4.includes('已编辑'), r4);
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'a.txt'), 'utf8'), 'new\n');
  // 关闭先读后写
  fs.writeFileSync(path.join(rootDir, 'b.txt'), 'b', 'utf8');
  const r5 = await executeTool('write_file', { path: 'b.txt', content: 'B' }, { rootDir, readFiles: new Set(), mode: 'auto', requireReadBeforeWrite: false });
  assert.ok(r5.includes('已写入'), r5);
});

test('security: 权限规则 deny / allow / ask 与记住选择', async () => {
  const rootDir = tmpDir();
  fs.writeFileSync(path.join(rootDir, 'secret.txt'), 's', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'src.txt'), 's', 'utf8');
  const readFiles = new Set();
  const ctx = { rootDir, readFiles, mode: 'default', confirm: async () => { throw new Error('不应弹确认'); } };

  // deny 直接阻止，不弹确认
  const r = await executeTool('write_file', { path: 'secret.txt', content: 'x' }, Object.assign({}, ctx, { permissions: { deny: ['write_file(secret.txt)'] } }));
  assert.ok(r.includes('权限规则拒绝'), r);
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'secret.txt'), 'utf8'), 's');

  // allow 跳过确认（默认模式下危险工具本来要确认；先读后写仍然生效）
  await executeTool('read_file', { path: 'src.txt' }, ctx);
  let asked = 0;
  const r2 = await executeTool('write_file', { path: 'src.txt', content: 'y' }, Object.assign({}, ctx, { confirm: async () => { asked++; return false; }, permissions: { allow: ['write_file(src.txt)'] } }));
  assert.ok(r2.includes('已写入'), r2);
  assert.strictEqual(asked, 0);

  // ask 即使在 auto 模式也弹确认
  let askArgs = null;
  const r3 = await executeTool('write_file', { path: 'src.txt', content: 'z' }, Object.assign({}, ctx, { mode: 'auto', confirm: async (a) => { askArgs = a; return { approved: false }; }, permissions: { ask: ['write_file(src.txt)'] } }));
  assert.ok(r3.includes('用户拒绝'), r3);
  assert.ok(askArgs && askArgs.rule && askArgs.rule.action === 'ask');
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'src.txt'), 'utf8'), 'y');
});

test('security: 确认框返回 remember / allow_always 时写入 config.json 与内存规则', async () => {
  const rootDir = tmpDir();
  const configFile = path.join(rootDir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ apis: [] }), 'utf8');
  fs.writeFileSync(path.join(rootDir, 'x.txt'), '1', 'utf8');
  const readFiles = new Set();
  const permissions = { allow: [] };
  let remembered = null;
  const ctx = {
    rootDir, readFiles, mode: 'default', configFile, permissions,
    confirm: async () => ({ approved: true, remember: true }),
    onRemember: (rule) => { remembered = rule; }
  };
  await executeTool('read_file', { path: 'x.txt' }, ctx);
  const r = await executeTool('write_file', { path: 'x.txt', content: '2' }, ctx);
  assert.ok(r.includes('已写入'), r);
  assert.ok(remembered && remembered.startsWith('write_file('), String(remembered));
  const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.ok(Array.isArray(saved.permissions.allow) && saved.permissions.allow.length === 1, JSON.stringify(saved));
  assert.ok(permissions.allow.length === 1);
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'x.txt'), 'utf8'), '2');
  // 第二次调用：内存规则 allow，不再需要确认
  let asked = 0;
  const r2 = await executeTool('write_file', { path: 'x.txt', content: '3' }, Object.assign({}, ctx, { confirm: async () => { asked++; return false; } }));
  assert.ok(r2.includes('已写入'), r2);
  assert.strictEqual(asked, 0);
  // 字符串形式 'remember'
  fs.writeFileSync(path.join(rootDir, 'y.txt'), '1', 'utf8');
  const readY = new Set();
  await executeTool('read_file', { path: 'y.txt' }, { rootDir, readFiles: readY, mode: 'auto' });
  const r3 = await executeTool('write_file', { path: 'y.txt', content: '2' }, { rootDir, readFiles: readY, mode: 'default', confirm: async () => 'remember' });
  assert.ok(r3.includes('已写入'), r3);
});

test('security: PreToolUse hook 拦截 / PostToolUse 附加上下文', async () => {
  const rootDir = tmpDir();
  const hooks = {
    PreToolUse: [{ matcher: 'write_file', command: 'node -e "console.log(JSON.stringify({decision:\'deny\',reason:\'禁止写入\'}))"' }],
    PostToolUse: [{ matcher: 'read_file', command: 'node -e "console.log(JSON.stringify({additionalContext:\'POST-CTX\'}))"' }]
  };
  const ctx = { rootDir, readFiles: new Set(), mode: 'auto', hooks };
  const r = await executeTool('write_file', { path: 'z.txt', content: 'x' }, ctx);
  assert.ok(r.includes('PreToolUse hook 拦截'), r);
  assert.ok(r.includes('禁止写入'));
  assert.ok(!fs.existsSync(path.join(rootDir, 'z.txt')));

  fs.writeFileSync(path.join(rootDir, 'r.txt'), 'content', 'utf8');
  const r2 = await executeTool('read_file', { path: 'r.txt' }, ctx);
  assert.ok(r2.includes('content'));
  assert.ok(r2.includes('POST-CTX'), r2);

  // runHooks 直接测试：UserPromptSubmit 附加上下文
  const r3 = await runHooks({
    UserPromptSubmit: [{ command: 'node -e "console.log(JSON.stringify({additionalContext:\'EXTRA\'}))"' }]
  }, 'UserPromptSubmit', { prompt: 'hi', cwd: rootDir });
  assert.strictEqual(r3.blocked, false);
  assert.ok(r3.contexts.includes('EXTRA'));
});

test('security: edit_file 精确 / 模糊 / 按行回退 / 不唯一', async () => {
  const rootDir = tmpDir();
  const file = path.join(rootDir, 'code.js');
  const readFiles = new Set();
  const ctx = { rootDir, readFiles, mode: 'auto' };
  fs.writeFileSync(file, 'function a() {\n    return 1;\n}\nfunction b() { return 2; }\n', 'utf8');
  await executeTool('read_file', { path: 'code.js' }, ctx);

  // 精确替换
  let r = await executeTool('edit_file', { path: 'code.js', old_string: 'return 2;', new_string: 'return 3;' }, ctx);
  assert.ok(r.includes('已编辑'), r);
  assert.ok(fs.readFileSync(file, 'utf8').includes('return 3;'));

  // 模糊替换（缩进不一致）
  r = await executeTool('edit_file', { path: 'code.js', old_string: 'function a() {\n  return 1;\n}', new_string: 'function a() { return 10; }' }, ctx);
  assert.ok(r.includes('空白模糊匹配'), r);
  assert.ok(fs.readFileSync(file, 'utf8').includes('function a() { return 10; }'));

  // 按行号替换（old_string 找不到时回退）
  r = await executeTool('edit_file', { path: 'code.js', old_string: '不存在的原文', new_string: '// line2', start_line: 2, end_line: 2 }, ctx);
  assert.ok(r.includes('按行'), r);
  assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n')[1], '// line2');

  // 只给 start_line（old_string 为空）
  r = await executeTool('edit_file', { path: 'code.js', start_line: 1, new_string: '// header' }, ctx);
  assert.ok(r.includes('按行 1-1'), r);
  assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n')[0], '// header');

  // 行号越界
  r = await executeTool('edit_file', { path: 'code.js', start_line: 99, new_string: 'x' }, ctx);
  assert.ok(r.includes('超出'), r);

  // 不唯一
  fs.writeFileSync(file, 'x;\nx;\n', 'utf8');
  await executeTool('read_file', { path: 'code.js' }, ctx);
  r = await executeTool('edit_file', { path: 'code.js', old_string: 'x;', new_string: 'y;' }, ctx);
  assert.ok(r.includes('不唯一'), r);
  r = await executeTool('edit_file', { path: 'code.js', old_string: 'x;', new_string: 'y;', replace_all: true }, ctx);
  assert.ok(r.includes('已编辑'), r);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'y;\ny;\n');

  // 完全找不到
  r = await executeTool('edit_file', { path: 'code.js', old_string: 'zzz', new_string: 'q' }, ctx);
  assert.ok(r.includes('未找到'), r);
});

test('security: batch_edit 模糊匹配、原子性（任一失败则全部不落盘）', async () => {
  const rootDir = tmpDir();
  const readFiles = new Set();
  const ctx = { rootDir, readFiles, mode: 'auto' };
  fs.writeFileSync(path.join(rootDir, 'a.js'), 'function f() {\n    return 1;\n}\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'b.js'), 'const b = 2;\n', 'utf8');
  await executeTool('read_file', { path: 'a.js' }, ctx);
  await executeTool('read_file', { path: 'b.js' }, ctx);

  // 一项失败 → 全部不落盘
  let r = await executeTool('batch_edit', {
    edits: [
      { path: 'a.js', old_string: 'const b = 2;', new_string: 'x' }, // 在 a.js 中找不到
      { path: 'b.js', old_string: 'const b = 2;', new_string: 'const b = 3;' }
    ]
  }, ctx);
  assert.ok(r.includes('未找到'), r);
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'b.js'), 'utf8'), 'const b = 2;\n');

  // 模糊匹配 + 写新文件
  r = await executeTool('batch_edit', {
    edits: [{ path: 'a.js', old_string: 'function f() {\n  return 1;\n}', new_string: 'function f() {\n  return 9;\n}' }],
    writes: [{ path: 'c.js', content: 'const c = 1;\n' }]
  }, ctx);
  assert.ok(r.includes('批量编辑完成'), r);
  assert.ok(fs.readFileSync(path.join(rootDir, 'a.js'), 'utf8').includes('return 9'));
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'c.js'), 'utf8'), 'const c = 1;\n');

  // 按行号
  r = await executeTool('batch_edit', { edits: [{ path: 'b.js', start_line: 1, end_line: 1, new_string: 'const b = 42;' }] }, ctx);
  assert.ok(r.includes('批量编辑完成'), r);
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'b.js'), 'utf8'), 'const b = 42;\n');

  // 空
  r = await executeTool('batch_edit', {}, ctx);
  assert.ok(r.includes('至少一项'), r);
});

test('security: read_image 返回图像 / PDF / 视频媒体块', async () => {
  const rootDir = tmpDir();
  fs.writeFileSync(path.join(rootDir, 'p.png'), PNG_BYTES);
  fs.writeFileSync(path.join(rootDir, 'd.pdf'), PDF_BYTES);
  fs.writeFileSync(path.join(rootDir, 'v.mp4'), Buffer.from('xxxxftypisom0000', 'ascii'));
  const ctx = { rootDir, readFiles: new Set(), mode: 'auto' };
  const img = JSON.parse(await executeTool('read_image', { path: 'p.png' }, ctx));
  assert.strictEqual(img.type, 'image');
  assert.strictEqual(img.source.media_type, 'image/png');
  assert.ok(img.source.data && img.source.data.length > 0);
  const pdf = JSON.parse(await executeTool('read_image', { path: 'd.pdf' }, ctx));
  assert.strictEqual(pdf.type, 'media');
  assert.strictEqual(pdf.kind, 'pdf');
  assert.strictEqual(pdf.source.media_type, 'application/pdf');
  const vid = await executeTool('read_image', { path: 'v.mp4' }, ctx);
  assert.ok(typeof vid === 'string' && vid.includes('ffmpeg') || (vid && vid.includes && vid.includes('视频')));
  const missing = await executeTool('read_image', { path: 'nope.png' }, ctx);
  assert.ok(typeof missing === 'string' && missing.includes('❌'));
});
