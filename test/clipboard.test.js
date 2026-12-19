const test = require('node:test');
const assert = require('node:assert');
const clip = require('../src/clipboard');

test('clipboard: parseClipboardOutput 解析文件列表 / 文本 / 空 / 错误', () => {
  assert.deepStrictEqual(clip.parseClipboardOutput('FILES\r\nC:\\a.txt\r\nC:\\b c.txt\r\n'), { type: 'files', files: ['C:\\a.txt', 'C:\\b c.txt'] });
  assert.deepStrictEqual(clip.parseClipboardOutput('TEXT\nhello\nworld\n\n'), { type: 'text', text: 'hello\nworld' });
  assert.deepStrictEqual(clip.parseClipboardOutput('TEXT\n'), { type: 'empty' });
  assert.deepStrictEqual(clip.parseClipboardOutput('FILES\n'), { type: 'empty' });
  assert.deepStrictEqual(clip.parseClipboardOutput('ERROR\nboom'), { type: 'error', message: 'boom' });
  assert.deepStrictEqual(clip.parseClipboardOutput('ERROR'), { type: 'error', message: '读取剪贴板失败' });
  assert.deepStrictEqual(clip.parseClipboardOutput(''), { type: 'empty' });
  assert.deepStrictEqual(clip.parseClipboardOutput(null), { type: 'empty' });
});

test('clipboard: parseClipboardImageOutput 解析截屏路径 / 空 / 错误', () => {
  assert.deepStrictEqual(clip.parseClipboardImageOutput('IMAGE\r\nC:\\Temp\\a.png\r\n'), { type: 'image', file: 'C:\\Temp\\a.png' });
  assert.deepStrictEqual(clip.parseClipboardImageOutput('IMAGE\n'), { type: 'empty' });
  assert.deepStrictEqual(clip.parseClipboardImageOutput('EMPTY'), { type: 'empty' });
  assert.deepStrictEqual(clip.parseClipboardImageOutput('ERROR\nno image'), { type: 'error', message: 'no image' });
  assert.deepStrictEqual(clip.parseClipboardImageOutput(''), { type: 'empty' });
});

test('clipboard: 非 Windows 平台返回合法结果（macOS/Linux 有实现，无工具时 unsupported）', { skip: process.platform === 'win32' ? 'Windows 上走真实剪贴板' : false }, () => {
  // Linux 无 xclip / 无显示时返回 unsupported；macOS runner 的 pbpaste 可用但剪贴板为空，返回 empty
  const r = clip.readClipboard();
  assert.ok(['unsupported', 'empty', 'text', 'files'].includes(r.type), 'readClipboard: ' + JSON.stringify(r));
  const img = clip.readClipboardImage();
  assert.ok(['unsupported', 'empty', 'image', 'error'].includes(img.type), 'readClipboardImage: ' + JSON.stringify(img));
});

test('clipboard: 导出函数齐全', () => {
  for (const k of ['readClipboard', 'parseClipboardOutput', 'readClipboardImage', 'parseClipboardImageOutput']) {
    assert.strictEqual(typeof clip[k], 'function', k);
  }
});

test('clipboard: Unix 下剪贴板工具未安装（ENOENT）时返回 unsupported 而不是 error', () => {
  const enoent = (cmd) => ({ error: Object.assign(new Error(`spawnSync ${cmd} ENOENT`), { code: 'ENOENT' }) });
  const runLinux = (cmd) => enoent(cmd);
  assert.deepStrictEqual(clip.readClipboard({ platform: 'linux', run: runLinux }), { type: 'unsupported' });
  const saved = process.env.DISPLAY;
  try {
    // 图片读取在 Linux 无 xclip 时同样返回 unsupported
    assert.deepStrictEqual(clip.readClipboardImage({ platform: 'linux', run: runLinux }), { type: 'unsupported' });
  } finally { if (saved == null) delete process.env.DISPLAY; }
  assert.deepStrictEqual(clip.readClipboard({ platform: 'darwin', run: runLinux }), { type: 'unsupported' });
  // 工具存在但执行失败仍返回 error
  const errRun = () => ({ error: new Error('xclip: cannot open display') });
  assert.strictEqual(clip.readClipboard({ platform: 'linux', run: errRun }).type, 'error');
});

test('clipboard: Unix 下 xclip 正常返回文本 / 文件列表', () => {
  const run = (cmd, args) => {
    if (args.includes('TARGETS')) return { status: 0, stdout: 'text/plain\ntext/uri-list\n' };
    if (args.includes('text/uri-list')) return { status: 0, stdout: 'file:///tmp/a.txt\nfile:///tmp/b%20c.txt\n' };
    return { status: 0, stdout: 'hello\n' };
  };
  assert.deepStrictEqual(clip.readClipboard({ platform: 'linux', run }), { type: 'files', files: ['/tmp/a.txt', '/tmp/b c.txt'] });
  const runText = (cmd, args) => args.includes('TARGETS') ? { status: 0, stdout: 'text/plain\n' } : { status: 0, stdout: 'hello\n' };
  assert.deepStrictEqual(clip.readClipboard({ platform: 'linux', run: runText }), { type: 'text', text: 'hello' });
});
