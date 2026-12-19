/**
 * 视觉回归验证（visual regression）：
 *   - 纯 JS PNG 解码 / 编码（zlib，无额外依赖）
 *   - 与基线截图逐像素对比，输出差异比例、差异区域与高亮 diff 图
 *   - 基线存放在项目 .apicode/visual/<name>.png；可 approve 更新基线
 *   - 页面截图复用 browser.js（Chrome DevTools Protocol）
 *
 * 工具：visual_check / visual_approve；CLI：apicode visual <test|approve|list>
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ───────────────────────── PNG 编解码 ───────────────────────── */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 解码 8 位非隔行 PNG（支持灰度 / RGB / 调色板 / 灰度+Alpha / RGBA），返回 { width, height, data: RGBA Buffer } */
function decodePNG(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf || []);
  if (buf.length < 8 || !buf.slice(0, 8).equals(PNG_SIG)) throw new Error('不是有效的 PNG 文件');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.slice(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!width || !height) throw new Error('PNG 缺少 IHDR');
  if (interlace !== 0) throw new Error('不支持隔行（interlaced）PNG');
  if (bitDepth !== 8) throw new Error('仅支持 8 位 PNG（当前 ' + bitDepth + ' 位）');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error('不支持的 PNG 颜色类型：' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = channels;
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const line = Buffer.from(raw.slice(rp, rp + stride)); rp += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 255;
      line[x] = v;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 6) { out[o] = line[x * 4]; out[o + 1] = line[x * 4 + 1]; out[o + 2] = line[x * 4 + 2]; out[o + 3] = line[x * 4 + 3]; }
      else if (colorType === 2) { out[o] = line[x * 3]; out[o + 1] = line[x * 3 + 1]; out[o + 2] = line[x * 3 + 2]; out[o + 3] = 255; }
      else if (colorType === 0) { const g = line[x]; out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = 255; }
      else if (colorType === 4) { const g = line[x * 2]; out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = line[x * 2 + 1]; }
      else if (colorType === 3) {
        const idx = line[x];
        const p = palette ? idx * 3 : 0;
        out[o] = palette ? palette[p] : 0; out[o + 1] = palette ? palette[p + 1] : 0; out[o + 2] = palette ? palette[p + 2] : 0;
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = line;
  }
  return { width, height, data: out };
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

/** 把 RGBA 数据编码为 PNG Buffer */
function encodePNG(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer ? rgba.buffer : rgba).copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/* ───────────────────────── 对比 ───────────────────────── */

/**
 * 逐像素对比两张 PNG。pixelThreshold：单通道差异超过该值才算不同（默认 16）。
 * 返回 { ok, changed, width, height, total, diffPixels, ratio, bbox, diffPng }
 */
function diffImages(baseBuf, curBuf, opts = {}) {
  const base = Buffer.isBuffer(baseBuf) && baseBuf.length > 8 && baseBuf.slice(0, 8).equals(PNG_SIG) ? decodePNG(baseBuf) : decodePNG(baseBuf);
  const cur = Buffer.isBuffer(curBuf) && curBuf.length > 8 && curBuf.slice(0, 8).equals(PNG_SIG) ? decodePNG(curBuf) : decodePNG(curBuf);
  if (base.width !== cur.width || base.height !== cur.height) {
    return { ok: false, error: `尺寸不同：基线 ${base.width}x${base.height}，当前 ${cur.width}x${cur.height}`, base: { width: base.width, height: base.height }, cur: { width: cur.width, height: cur.height } };
  }
  const W = base.width, H = base.height;
  const thr = opts.pixelThreshold != null ? Number(opts.pixelThreshold) : 16;
  const diffData = Buffer.alloc(W * H * 4);
  let diffPixels = 0;
  let minX = W, minY = H, maxX = -1, maxY = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const dr = Math.abs(base.data[o] - cur.data[o]);
      const dg = Math.abs(base.data[o + 1] - cur.data[o + 1]);
      const db = Math.abs(base.data[o + 2] - cur.data[o + 2]);
      const da = Math.abs(base.data[o + 3] - cur.data[o + 3]);
      const diff = Math.max(dr, dg, db, da) > thr;
      if (diff) {
        diffPixels++;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        diffData[o] = 255; diffData[o + 1] = 40; diffData[o + 2] = 40; diffData[o + 3] = 255;
      } else {
        // 未变化区域：当前图变暗作为背景
        diffData[o] = Math.round(cur.data[o] * 0.35);
        diffData[o + 1] = Math.round(cur.data[o + 1] * 0.35);
        diffData[o + 2] = Math.round(cur.data[o + 2] * 0.35);
        diffData[o + 3] = 255;
      }
    }
  }
  const total = W * H;
  const ratio = total ? diffPixels / total : 0;
  const bbox = diffPixels ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null;
  const maxRatio = opts.threshold != null ? Number(opts.threshold) : 0.001;
  const changed = diffPixels > 0 && ratio > maxRatio;
  return {
    ok: true, changed, width: W, height: H, total, diffPixels, ratio,
    maxRatio, bbox,
    diffPng: encodePNG(W, H, diffData)
  };
}

/* ───────────────────────── 基线管理 ───────────────────────── */

function visualDir(rootDir) {
  return path.join(path.resolve(rootDir || process.cwd()), '.apicode', 'visual');
}

function safeName(name) {
  return String(name || 'snapshot').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[.-]+|-+$/g, '') || 'snapshot';
}

function baselinePath(rootDir, name) {
  return path.join(visualDir(rootDir), safeName(name) + '.png');
}

/**
 * 对比并更新基线。
 * @param {{rootDir:string, name:string, png:Buffer, threshold?:number, pixelThreshold?:number, update?:boolean}} opts
 */
function checkVisual(opts = {}) {
  const rootDir = opts.rootDir || process.cwd();
  const name = safeName(opts.name);
  const dir = visualDir(rootDir);
  const baseFile = baselinePath(rootDir, name);
  const png = Buffer.isBuffer(opts.png) ? opts.png : Buffer.from(opts.png || []);
  const cur = decodePNG(png); // 校验格式
  fs.mkdirSync(dir, { recursive: true });
  const latestFile = path.join(dir, name + '.latest.png');
  const diffFile = path.join(dir, name + '.diff.png');
  const metaFile = path.join(dir, name + '.json');
  if (opts.update === true || !fs.existsSync(baseFile)) {
    const status = fs.existsSync(baseFile) ? 'updated' : 'baseline-created';
    fs.writeFileSync(baseFile, png);
    try { fs.writeFileSync(latestFile, png); } catch (e) { /* ignore */ }
    try { fs.writeFileSync(metaFile, JSON.stringify({ name, width: cur.width, height: cur.height, updatedAt: new Date().toISOString() }, null, 2)); } catch (e) { /* ignore */ }
    return { ok: true, status, changed: false, created: status === 'baseline-created', width: cur.width, height: cur.height, baseline: baseFile, latest: latestFile, diffPath: '', ratio: 0, diffPixels: 0, total: cur.width * cur.height };
  }
  const baseBuf = fs.readFileSync(baseFile);
  const r = diffImages(baseBuf, png, { threshold: opts.threshold, pixelThreshold: opts.pixelThreshold });
  fs.writeFileSync(latestFile, png);
  if (!r.ok) {
    return { ok: false, status: 'size-mismatch', changed: true, error: r.error, baseline: baseFile, latest: latestFile, diffPath: '', ratio: 1, diffPixels: 0, total: 0 };
  }
  if (r.changed) { fs.writeFileSync(diffFile, r.diffPng); } else { try { if (fs.existsSync(diffFile)) fs.unlinkSync(diffFile); } catch (e) { /* ignore */ } }
  return {
    ok: !r.changed, status: r.changed ? 'changed' : 'unchanged', changed: r.changed,
    width: r.width, height: r.height, total: r.total, diffPixels: r.diffPixels, ratio: r.ratio,
    bbox: r.bbox, threshold: r.maxRatio,
    baseline: baseFile, latest: latestFile, diffPath: r.changed ? diffFile : ''
  };
}

/** 用最近一次截图更新基线 */
function approveVisual(rootDir, name) {
  const n = safeName(name);
  const latest = path.join(visualDir(rootDir), n + '.latest.png');
  if (!fs.existsSync(latest)) return { ok: false, error: '没有可批准的最近截图（先运行一次 visual_check）' };
  const png = fs.readFileSync(latest);
  const cur = decodePNG(png);
  fs.writeFileSync(baselinePath(rootDir, n), png);
  try { fs.unlinkSync(path.join(visualDir(rootDir), n + '.diff.png')); } catch (e) { /* ignore */ }
  return { ok: true, status: 'approved', name: n, width: cur.width, height: cur.height, baseline: baselinePath(rootDir, n) };
}

function listVisuals(rootDir) {
  const dir = visualDir(rootDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.png') && !f.endsWith('.latest.png') && !f.endsWith('.diff.png')).map(f => {
    const name = f.slice(0, -4);
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8')); } catch (e) { meta = null; }
    const diff = path.join(dir, name + '.diff.png');
    return { name, baseline: path.join(dir, f), width: meta && meta.width, height: meta && meta.height, updatedAt: meta && meta.updatedAt, hasDiff: fs.existsSync(diff), diffPath: fs.existsSync(diff) ? diff : '' };
  });
}

/** 用浏览器截取页面并做视觉对比（页面截图通过 browser.js 的 Chrome DevTools Protocol） */
async function checkPageVisual(opts = {}) {
  const browser = require('./browser');
  const b = await browser.getBrowser();
  const target = opts.url || opts.file;
  if (!target) return { ok: false, status: 'error', error: '需要 url 或 file' };
  const url = /^[a-z]+:\/\//i.test(target) ? target : (/^file:\/\//i.test(target) ? target : 'file://' + path.resolve(opts.rootDir || process.cwd(), target).replace(/\\/g, '/'));
  const nav = await b.goto(url, { settleMs: opts.settleMs });
  if (nav && nav.ok === false) return { ok: false, status: 'error', error: nav.error || '打开页面失败' };
  if (opts.selector && typeof b.eval === 'function') {
    try { await b.eval(`(() => { const el = document.querySelector(${JSON.stringify(opts.selector)}); if (el) el.scrollIntoView({ block: 'start' }); })()`); } catch (e) { /* ignore */ }
  }
  const tmp = path.join(visualDir(opts.rootDir || process.cwd()), '.capture-' + Date.now() + '.png');
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  const shot = await b.screenshot(tmp, { fullPage: opts.fullPage === true });
  const png = fs.readFileSync(shot);
  try { fs.unlinkSync(shot); } catch (e) { /* ignore */ }
  const r = checkVisual({ rootDir: opts.rootDir, name: opts.name || 'page', png, threshold: opts.threshold, pixelThreshold: opts.pixelThreshold, update: opts.update === true });
  return Object.assign({ url, title: nav && nav.title || '' }, r);
}

function formatVisualResult(r) {
  if (r.status === 'baseline-created') return `📸 已创建视觉基线 ${r.name || ''}（${r.width}x${r.height}）→ ${r.baseline}`;
  if (r.status === 'updated') return `📸 已更新视觉基线 ${r.name || ''}（${r.width}x${r.height}）→ ${r.baseline}`;
  if (r.status === 'size-mismatch') return `❌ 视觉对比失败：${r.error}`;
  if (r.status === 'approved') return `✅ 已批准新基线 ${r.name}（${r.width}x${r.height}）→ ${r.baseline}`;
  if (r.changed) return `❌ 视觉回归：${r.diffPixels}/${r.total} 像素不同（${(r.ratio * 100).toFixed(2)}%，阈值 ${(r.threshold * 100).toFixed(2)}%）${r.bbox ? ` · 区域 x=${r.bbox.x} y=${r.bbox.y} ${r.bbox.width}x${r.bbox.height}` : ''}\n   基线：${r.baseline}\n   当前：${r.latest}\n   差异图：${r.diffPath}`;
  return `✅ 视觉一致（差异 ${r.diffPixels} 像素，${(r.ratio * 100).toFixed(3)}%）`;
}

module.exports = {
  decodePNG, encodePNG, diffImages, visualDir, baselinePath, checkVisual, approveVisual, listVisuals, checkPageVisual, formatVisualResult, safeName
};
