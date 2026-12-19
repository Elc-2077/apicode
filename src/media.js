/**
 * 多模态输入：按文件内容/扩展名识别 图像 / PDF / 音频 / 视频，并转换成各协议的内容块。
 *
 * 支持情况：
 *   - 图像（PNG/JPEG/GIF/WebP）：OpenAI（image_url data URL）与 Anthropic（image 块）都原生支持
 *   - PDF：Anthropic 用 document 块；OpenAI 用 file 块（data URL，需模型支持）
 *   - 音频（mp3/wav/m4a/ogg/flac）：OpenAI 用 input_audio 块（需 gpt-4o-audio 类模型）；Anthropic 暂不支持
 *   - 视频（mp4/mov/webm/mkv）：主流对话模型尚不接受视频输入，返回说明文本（可改用 ffmpeg 抽帧后读图）
 */

const fs = require('fs');
const path = require('path');

const LIMITS = { image: 20 * 1024 * 1024, pdf: 20 * 1024 * 1024, audio: 25 * 1024 * 1024, video: 50 * 1024 * 1024 };

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const AUDIO_MIME = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.aac': 'audio/aac' };
const VIDEO_MIME = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo' };

function sniff(buffer) {
  if (!buffer || buffer.length < 4) return null;
  const b = buffer;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (b.slice(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WAVE') return 'audio/wav';
  if (b.slice(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
  if (b.slice(0, 4).toString('ascii') === 'fLaC') return 'audio/flac';
  if (b.slice(0, 3).toString('ascii') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (b.slice(4, 8).toString('ascii') === 'ftyp') {
    const brand = b.slice(8, 12).toString('ascii');
    if (/^(qt|m4a|M4A)/.test(brand)) return brand.startsWith('qt') ? 'video/quicktime' : 'audio/mp4';
    return 'video/mp4';
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  return null;
}

function kindForMime(mime) {
  if (!mime) return 'unknown';
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return 'unknown';
}

/** 只按扩展名判断（不做 IO） */
function detectByExt(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (IMAGE_MIME[ext]) return { kind: 'image', mime: IMAGE_MIME[ext], ext };
  if (ext === '.pdf') return { kind: 'pdf', mime: 'application/pdf', ext };
  if (AUDIO_MIME[ext]) return { kind: 'audio', mime: AUDIO_MIME[ext], ext };
  if (VIDEO_MIME[ext]) return { kind: 'video', mime: VIDEO_MIME[ext], ext };
  return null;
}

/**
 * 读取媒体文件。
 * @returns {{ok:true, kind:string, mime:string, data:string, bytes:number, name:string}|{ok:false, error:string}}
 */
function readMediaFile(filePath, opts = {}) {
  let st;
  try { st = fs.statSync(filePath); } catch (e) { return { ok: false, error: `文件不存在或无法读取: ${filePath}` }; }
  if (!st.isFile()) return { ok: false, error: `不是文件: ${filePath}` };
  const buffer = fs.readFileSync(filePath);
  const detected = sniff(buffer);
  const byExt = detectByExt(filePath);
  if (!detected && !byExt) return { ok: false, error: `不支持的文件类型: ${path.basename(filePath)}（支持 图像/PDF/音频/视频）` };
  const mime = detected || byExt.mime;
  const kind = kindForMime(mime);
  const limit = LIMITS[kind] || 20 * 1024 * 1024;
  if (st.size > limit) return { ok: false, error: `${kind} 文件过大（${st.size} 字节，上限 ${limit} 字节）` };
  return { ok: true, kind, mime, data: buffer.toString('base64'), bytes: st.size, name: path.basename(filePath) };
}

function audioFormat(mime) {
  if (/mpeg|mp3/.test(mime)) return 'mp3';
  if (/wav/.test(mime)) return 'wav';
  if (/mp4|m4a/.test(mime)) return 'm4a';
  if (/ogg/.test(mime)) return 'ogg';
  if (/flac/.test(mime)) return 'flac';
  if (/aac/.test(mime)) return 'aac';
  return 'mp3';
}

/** 转成 OpenAI Chat Completions 的 user content 块；不支持的类型返回 null */
function toOpenAIPart(media) {
  if (!media || !media.ok) return null;
  if (media.kind === 'image') return { type: 'image_url', image_url: { url: `data:${media.mime};base64,${media.data}` } };
  if (media.kind === 'pdf') return { type: 'file', file: { filename: media.name || 'document.pdf', file_data: `data:application/pdf;base64,${media.data}` } };
  if (media.kind === 'audio') return { type: 'input_audio', input_audio: { data: media.data, format: audioFormat(media.mime) } };
  return null;
}

/** 转成 Anthropic content 块；不支持的类型返回 null */
function toAnthropicPart(media) {
  if (!media || !media.ok) return null;
  if (media.kind === 'image') return { type: 'image', source: { type: 'base64', media_type: media.mime, data: media.data } };
  if (media.kind === 'pdf') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: media.data } };
  return null;
}

/** 给不支持该媒体类型的协议生成说明文本 */
function unsupportedText(media, who) {
  if (!media || !media.ok) return '';
  if (media.kind === 'video') return `[视频文件 ${media.name || ''}（${media.mime}，${media.bytes} 字节）无法直接输入给${who || ''}模型；可用 video_frames 工具（底层调用 ffmpeg 抽帧）抽帧后再用 read_image 逐帧查看]`;
  return `[${media.kind} 文件 ${media.name || ''}（${media.mime}，${media.bytes} 字节）不被${who || ''}模型直接支持]`;
}

module.exports = { sniff, kindForMime, detectByExt, readMediaFile, toOpenAIPart, toAnthropicPart, unsupportedText, audioFormat, LIMITS, IMAGE_MIME, AUDIO_MIME, VIDEO_MIME };
