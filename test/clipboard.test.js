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

test('clipboard: 非 Windows 平台返回 unsupported', { skip: process.platform === 'win32' ? 'Windows 上走真实剪贴板' : false }, () => {
  assert.deepStrictEqual(clip.readClipboard(), { type: 'unsupported' });
  assert.deepStrictEqual(clip.readClipboardImage(), { type: 'unsupported' });
});

test('clipboard: 导出函数齐全', () => {
  for (const k of ['readClipboard', 'parseClipboardOutput', 'readClipboardImage', 'parseClipboardImageOutput']) {
    assert.strictEqual(typeof clip[k], 'function', k);
  }
});
