const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const media = require('../src/media');
const git = require('../src/git-tools');
const web = require('../src/web-tools');

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-test-'));
}

test('media: sniff 魔数识别', () => {
  assert.strictEqual(media.sniff(PNG_1PX), 'image/png');
  assert.strictEqual(media.sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.strictEqual(media.sniff(Buffer.from('GIF89a')), 'image/gif');
  assert.strictEqual(media.sniff(Buffer.from('%PDF-1.7')), 'application/pdf');
  assert.strictEqual(media.sniff(Buffer.from('ID3xxxx')), 'audio/mpeg');
  assert.strictEqual(media.sniff(Buffer.from('OggSxxxx')), 'audio/ogg');
  assert.strictEqual(media.sniff(Buffer.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])), 'video/mp4');
  assert.strictEqual(media.sniff(Buffer.from('nope')), null);
  assert.strictEqual(media.sniff(null), null);
});

test('media: kindForMime / detectByExt', () => {
  assert.strictEqual(media.kindForMime('image/png'), 'image');
  assert.strictEqual(media.kindForMime('application/pdf'), 'pdf');
  assert.strictEqual(media.kindForMime('audio/mpeg'), 'audio');
  assert.strictEqual(media.kindForMime('video/mp4'), 'video');
  assert.strictEqual(media.kindForMime(''), 'unknown');
  assert.deepStrictEqual(media.detectByExt('a.PNG'), { kind: 'image', mime: 'image/png', ext: '.png' });
  assert.strictEqual(media.detectByExt('a.pdf').kind, 'pdf');
  assert.strictEqual(media.detectByExt('a.mp3').kind, 'audio');
  assert.strictEqual(media.detectByExt('a.mp4').kind, 'video');
  assert.strictEqual(media.detectByExt('a.txt'), null);
});

test('media: readMediaFile 与协议转换', () => {
  const dir = tmpDir();
  const png = path.join(dir, 'x.png');
  fs.writeFileSync(png, PNG_1PX);
  const m = media.readMediaFile(png);
  assert.strictEqual(m.ok, true);
  assert.strictEqual(m.kind, 'image');
  assert.strictEqual(m.mime, 'image/png');
  assert.strictEqual(m.name, 'x.png');
  assert.strictEqual(m.bytes, PNG_1PX.length);
  assert.strictEqual(Buffer.from(m.data, 'base64').equals(PNG_1PX), true);
  const oa = media.toOpenAIPart(m);
  assert.strictEqual(oa.type, 'image_url');
  assert.ok(oa.image_url.url.startsWith('data:image/png;base64,'));
  const an = media.toAnthropicPart(m);
  assert.deepStrictEqual(an, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: m.data } });

  const pdf = path.join(dir, 'doc.pdf');
  fs.writeFileSync(pdf, Buffer.from('%PDF-1.4 hello'));
  const mp = media.readMediaFile(pdf);
  assert.strictEqual(mp.kind, 'pdf');
  assert.strictEqual(media.toAnthropicPart(mp).type, 'document');
  assert.strictEqual(media.toOpenAIPart(mp).type, 'file');
  assert.ok(media.toOpenAIPart(mp).file.file_data.startsWith('data:application/pdf;base64,'));

  const wav = path.join(dir, 'a.wav');
  fs.writeFileSync(wav, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(16)]));
  const mw = media.readMediaFile(wav);
  assert.strictEqual(mw.kind, 'audio');
  assert.strictEqual(media.toOpenAIPart(mw).type, 'input_audio');
  assert.strictEqual(media.toOpenAIPart(mw).input_audio.format, 'wav');
  assert.strictEqual(media.toAnthropicPart(mw), null);
  assert.ok(media.unsupportedText(mw, 'Anthropic').includes('audio'));

  const mp4 = path.join(dir, 'v.mp4');
  fs.writeFileSync(mp4, Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom'), Buffer.alloc(16)]));
  const mv = media.readMediaFile(mp4);
  assert.strictEqual(mv.kind, 'video');
  assert.strictEqual(media.toOpenAIPart(mv), null);
  assert.ok(media.unsupportedText(mv, 'OpenAI').includes('ffmpeg'));

  assert.strictEqual(media.readMediaFile(path.join(dir, 'missing.png')).ok, false);
  const txt = path.join(dir, 'a.txt');
  fs.writeFileSync(txt, 'hello');
  assert.strictEqual(media.readMediaFile(txt).ok, false);
});

test('web-tools: htmlToText / extractTitle / decodeEntities / clipText', () => {
  const html = '<html><head><title>Hello &amp; 世界</title><style>.a{}</style></head><body><script>alert(1)</script><h1>Title</h1><p>Hello&nbsp;<b>world</b> &#x4e2d;</p></body></html>';
  assert.strictEqual(web.extractTitle(html), 'Hello & 世界');
  const text = web.htmlToText(html);
  assert.ok(text.includes('Title'));
  assert.ok(text.includes('Hello world 中'));
  assert.ok(!text.includes('alert'));
  assert.ok(!text.includes('.a{}'));
  assert.strictEqual(web.decodeEntities('&lt;a&gt;&#65;&#x42;&unknown;'), '<a>AB&unknown;');
  assert.strictEqual(web.clipText('abcdef', 3), 'abc\n... [已截断，原长 6 字符]');
  assert.strictEqual(web.clipText('abc', 3), 'abc');
});

test('web-tools: webFetch 与 webSearch（注入 fetch）', async () => {
  const html = '<html><head><title>T</title></head><body><p>正文内容</p></body></html>';
  const mockFetch = async (url) => ({
    ok: true, status: 200, url: String(url),
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : '') },
    arrayBuffer: async () => Buffer.from(html, 'utf8')
  });
  const r = await web.webFetch('example.com/page', { fetchImpl: mockFetch });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.url, 'https://example.com/page');
  assert.strictEqual(r.title, 'T');
  assert.ok(r.text.includes('正文内容'));
  const formatted = web.formatFetchResult(r);
  assert.ok(formatted.includes('标题: T'));

  const bad = await web.webFetch('x', { fetchImpl: async () => ({ ok: false, status: 404, url: 'https://x', headers: { get: () => 'text/html' }, arrayBuffer: async () => Buffer.alloc(0) }) });
  assert.strictEqual(bad.ok, false);
  assert.ok(web.formatFetchResult(bad).startsWith('❌'));

  const empty = await web.webFetch('', {});
  assert.strictEqual(empty.ok, false);

  const ddg = '<div class="result__body"><a class="result__a" href="https://example.com/a">标题A</a><a class="result__snippet">摘要A</a></div>'
    + '<div class="result__body"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fb&amp;rut=x">Title B</a><div class="result__snippet">Snippet B</div></div>';
  const parsed = web.parseDuckDuckGoHtml(ddg);
  assert.strictEqual(parsed.length, 2);
  assert.strictEqual(parsed[0].url, 'https://example.com/a');
  assert.strictEqual(parsed[0].title, '标题A');
  assert.strictEqual(parsed[1].url, 'https://example.org/b');
  const sr = web.formatSearchResult({ ok: true, query: 'q', results: parsed });
  assert.ok(sr.includes('1. 标题A') && sr.includes('2. Title B'));
  assert.ok(web.formatSearchResult({ ok: false, error: 'x' }).startsWith('❌'));
  assert.ok(web.formatSearchResult({ ok: true, query: 'q', results: [] }).includes('未找到'));

  const srch = await web.webSearch('hello', {
    fetchImpl: async (url) => ({ ok: true, status: 200, url, headers: { get: () => 'text/html' }, arrayBuffer: async () => Buffer.from(ddg, 'utf8') })
  });
  assert.strictEqual(srch.ok, true);
  assert.strictEqual(srch.results.length, 2);
  const noQ = await web.webSearch('   ', {});
  assert.strictEqual(noQ.ok, false);
});

test('git-tools: 非仓库目录返回错误对象', async () => {
  const dir = tmpDir();
  const st = await git.gitStatus(dir);
  assert.strictEqual(st.ok, false);
  assert.ok(st.error.length > 0);
  const log = await git.gitLog(dir, { limit: 3 });
  assert.strictEqual(log.ok, false);
  const c = await git.gitCommit(dir, { message: '' });
  assert.strictEqual(c.ok, false);
  assert.ok(c.error.includes('message'));
  const b = await git.gitBlame(dir, {});
  assert.strictEqual(b.ok, false);
});
