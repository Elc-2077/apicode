#!/usr/bin/env node
/**
 * 把 scripts/make-demo-gif.ps1 渲染的逐帧 PNG 编码为 docs/demo.gif（GIF89a，循环播放，约 15 秒）。
 *
 * 用法：node scripts/make-demo-gif.js [framesDir] [outFile]
 * 依赖：Windows PowerShell（仅生成 GIF 时需要；GIF 本身已提交到仓库，普通用户无需运行）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const PALETTE = [
  [13, 17, 23], [22, 27, 34], [230, 237, 243], [139, 148, 158],
  [63, 185, 80], [88, 166, 255], [210, 153, 34], [248, 81, 73],
  [57, 197, 207], [188, 140, 255], [48, 54, 61], [126, 231, 135],
  [255, 255, 255], [0, 0, 0], [219, 109, 40], [247, 120, 186]
];

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  let palette = null;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`unsupported png: depth=${bitDepth} interlace=${interlace}`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 3 ? 1 : 0;
  if (!channels) throw new Error('unsupported colorType ' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 3);
  const prev = Buffer.alloc(stride);
  const cur = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[pos++];
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v;
      if (filter === 0) v = rawByte;
      else if (filter === 1) v = rawByte + a;
      else if (filter === 2) v = rawByte + b;
      else if (filter === 3) v = rawByte + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = rawByte + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else throw new Error('bad filter ' + filter);
      cur[x] = v & 0xff;
    }
    for (let x = 0; x < width; x++) {
      let r, g, b;
      if (colorType === 6) { r = cur[x * 4]; g = cur[x * 4 + 1]; b = cur[x * 4 + 2]; }
      else if (colorType === 2) { r = cur[x * 3]; g = cur[x * 3 + 1]; b = cur[x * 3 + 2]; }
      else if (colorType === 3) { const i = cur[x] * 3; r = palette[i]; g = palette[i + 1]; b = palette[i + 2]; }
      else { r = g = b = cur[x]; }
      const o = (y * width + x) * 3;
      out[o] = r; out[o + 1] = g; out[o + 2] = b;
    }
    cur.copy(prev);
  }
  return { width, height, rgb: out };
}

function makeQuantizer() {
  const exact = new Map();
  const cache = new Map();
  for (let i = 0; i < PALETTE.length; i++) {
    const [r, g, b] = PALETTE[i];
    exact.set((r << 16) | (g << 8) | b, i);
  }
  return (rgb, pixelCount) => {
    const out = Buffer.alloc(pixelCount);
    for (let p = 0; p < pixelCount; p++) {
      const r = rgb[p * 3], g = rgb[p * 3 + 1], b = rgb[p * 3 + 2];
      const key = (r << 16) | (g << 8) | b;
      let idx = exact.get(key);
      if (idx === undefined) {
        idx = cache.get(key);
        if (idx === undefined) {
          let best = 0, bestD = Infinity;
          for (let i = 0; i < PALETTE.length; i++) {
            const dr = r - PALETTE[i][0], dg = g - PALETTE[i][1], db = b - PALETTE[i][2];
            const d = dr * dr * 3 + dg * dg * 4 + db * db * 2;
            if (d < bestD) { bestD = d; best = i; }
          }
          idx = best;
          cache.set(key, idx);
        }
      }
      out[p] = idx;
    }
    return out;
  };
}

/** GIF LZW 压缩（最小码长 4，最多 12 位） */
function lzwEncode(indices, minCodeSize) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const out = [];
  let bitBuf = 0, bitCount = 0;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let dict = new Map();
  const emit = (code) => {
    bitBuf |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      out.push(bitBuf & 0xff);
      bitBuf >>= 8;
      bitCount -= 8;
    }
  };
  emit(clearCode);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = prefix * 4096 + k;
    const found = dict.get(key);
    if (found !== undefined) {
      prefix = found;
    } else {
      emit(prefix);
      if (nextCode < 4096) {
        dict.set(key, nextCode++);
        if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
      } else {
        emit(clearCode);
        dict = new Map();
        codeSize = minCodeSize + 1;
        nextCode = eoiCode + 1;
      }
      prefix = k;
    }
  }
  emit(prefix);
  emit(eoiCode);
  if (bitCount > 0) out.push(bitBuf & 0xff);
  return Buffer.from(out);
}

function encodeGif(frames, width, height, delayCs) {
  const chunks = [];
  const header = Buffer.alloc(13);
  header.write('GIF89a', 0, 'ascii');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  header[10] = 0xf3; // GCT 存在，16 色
  header[11] = 0;    // 背景色索引
  header[12] = 0;
  chunks.push(header);
  const gct = Buffer.alloc(16 * 3);
  PALETTE.forEach((c, i) => { gct[i * 3] = c[0]; gct[i * 3 + 1] = c[1]; gct[i * 3 + 2] = c[2]; });
  chunks.push(gct);
  // NETSCAPE2.0 无限循环
  chunks.push(Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0', 'ascii'), 0x03, 0x01, 0x00, 0x00, 0x00]));
  for (let fi = 0; fi < frames.length; fi++) {
    const frame = frames[fi];
    // 12/13 厘秒交替 ≈ 125ms/帧，120 帧正好 15 秒
    const d = delayCs + (fi % 2);
    const gce = Buffer.from([0x21, 0xf9, 0x04, 0x04, d & 0xff, (d >> 8) & 0xff, 0x00, 0x00]);
    chunks.push(gce);
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(0, 1); desc.writeUInt16LE(0, 3);
    desc.writeUInt16LE(width, 5); desc.writeUInt16LE(height, 7);
    desc[9] = 0;
    chunks.push(desc);
    chunks.push(Buffer.from([4]));
    const data = lzwEncode(frame, 4);
    for (let p = 0; p < data.length; p += 255) {
      const block = data.subarray(p, Math.min(p + 255, data.length));
      chunks.push(Buffer.from([block.length]));
      chunks.push(block);
    }
    chunks.push(Buffer.from([0]));
  }
  chunks.push(Buffer.from([0x3b]));
  return Buffer.concat(chunks);
}

function main() {
  const args = process.argv.slice(2);
  const framesDir = args[0] || fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-demo-'));
  const outFile = args[1] || path.join(__dirname, '..', 'docs', 'demo.gif');
  if (!args[0]) {
    const ps1 = path.join(__dirname, 'make-demo-gif.ps1');
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-OutDir', framesDir], { stdio: 'inherit' });
  }
  const files = fs.readdirSync(framesDir).filter(f => /^frame-\d+\.png$/.test(f)).sort();
  if (!files.length) throw new Error('no frames in ' + framesDir);
  const quantize = makeQuantizer();
  const frames = [];
  let width = 0, height = 0;
  for (const f of files) {
    const png = decodePng(fs.readFileSync(path.join(framesDir, f)));
    width = png.width; height = png.height;
    frames.push(quantize(png.rgb, width * height));
  }
  // 120 帧 × 125ms ≈ 15 秒（GIF 延迟单位为 1/100 秒，12/13 交替）
  const gif = encodeGif(frames, width, height, 12);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, gif);
  console.log(`wrote ${outFile} (${frames.length} frames, ${(gif.length / 1024).toFixed(1)} KB)`);
}

if (require.main === module) main();
module.exports = { decodePng, encodeGif, lzwEncode, PALETTE };
