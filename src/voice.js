/**
 * 语音输入：把音频文件转写成文本（OpenAI 兼容 /audio/transcriptions，如 whisper-1 / gpt-4o-transcribe），
 * 以及可选的麦克风录音（ffmpeg / sox / arecord，取决于本机装了什么）。
 *
 * 配置（config.json）：
 *   "audio": { "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-...", "model": "whisper-1", "language": "zh" }
 * 未配置 audio 时回退到主 API 配置的 baseUrl / apiKey（如果该端点支持音频转写）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const DEFAULT_MODEL = 'whisper-1';

function whichBin(bin) {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf-8', timeout: 3000, windowsHide: true });
    if (r.status === 0 && String(r.stdout || '').trim()) return String(r.stdout).trim().split(/\r?\n/)[0];
  } catch (e) { /* ignore */ }
  return null;
}

/** 解析音频 API 配置：优先 config.audio，其次主配置 */
function resolveAudioConfig(config) {
  const a = config && config.audio && typeof config.audio === 'object' ? config.audio : {};
  const baseUrl = String(a.baseUrl || (config && config.baseUrl) || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const apiKey = a.apiKey || (config && config.apiKey) || '';
  const model = a.model || DEFAULT_MODEL;
  return { baseUrl, apiKey, model, language: a.language || '' };
}

/**
 * 转写音频文件。
 * @param {string} file 音频文件路径（mp3/wav/m4a/webm/ogg 等）
 * @param {{config?:object, audio?:object, language?:string, prompt?:string, fetchImpl?:Function, timeoutMs?:number}} opts
 * @returns {Promise<{ok:boolean, text?:string, error?:string, model?:string}>}
 */
async function transcribeFile(file, opts = {}) {
  const abs = path.resolve(String(file || ''));
  let stat;
  try { stat = fs.statSync(abs); } catch (e) { return { ok: false, error: `音频文件不存在：${abs}` }; }
  if (!stat.isFile()) return { ok: false, error: `不是文件：${abs}` };
  if (stat.size > 25 * 1024 * 1024) return { ok: false, error: '音频文件超过 25MB 上限，请先切分或压缩' };
  const cfg = Object.assign({}, resolveAudioConfig(opts.config), opts.audio || {});
  if (!cfg.apiKey) return { ok: false, error: '缺少音频 API Key（config.json 的 audio.apiKey 或主配置 apiKey）' };
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, error: '当前 Node 不支持 fetch' };
  try {
    const buf = fs.readFileSync(abs);
    const form = new FormData();
    form.append('file', new Blob([buf]), path.basename(abs));
    form.append('model', cfg.model);
    if (opts.language || cfg.language) form.append('language', opts.language || cfg.language);
    if (opts.prompt) form.append('prompt', String(opts.prompt));
    const res = await fetchImpl(cfg.baseUrl + '/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.apiKey },
      body: form,
      signal: opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined
    });
    const raw = await res.text();
    if (!res.ok) return { ok: false, error: `音频转写失败：HTTP ${res.status} ${raw.slice(0, 300)}`, model: cfg.model };
    let text = '';
    try { const j = JSON.parse(raw); text = j && j.text != null ? String(j.text) : raw; } catch (e) { text = raw; }
    return { ok: true, text: text.trim(), model: cfg.model };
  } catch (e) {
    return { ok: false, error: `音频转写请求失败：${e && e.message ? e.message : e}`, model: cfg.model };
  }
}

/**
 * 麦克风录音到文件（需要 ffmpeg / sox / arecord 之一）。
 * @returns {Promise<{ok:boolean, path?:string, error?:string}>}
 */
function recordAudio(seconds = 5, outFile, opts = {}) {
  const secs = Math.max(1, Math.min(120, Number(seconds) || 5));
  const out = outFile || path.join(os.tmpdir(), `apicode-voice-${Date.now()}.wav`);
  const which = opts.which || whichBin;
  const run = (cmd, args) => new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      let err = '';
      child.stderr.on('data', (c) => { if (err.length < 4000) err += c.toString(); });
      const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, (secs + 5) * 1000);
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
      child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? { ok: true, path: out } : { ok: false, error: err.trim().slice(0, 300) || `录音进程退出码 ${code}` }); });
    } catch (e) { resolve({ ok: false, error: e.message }); }
  });
  if (which('ffmpeg')) {
    if (process.platform === 'win32') return run('ffmpeg', ['-y', '-f', 'dshow', '-i', `audio=${opts.device || 'Microphone'}`, '-t', String(secs), out]);
    if (process.platform === 'darwin') return run('ffmpeg', ['-y', '-f', 'avfoundation', '-i', `:${opts.device || '0'}`, '-t', String(secs), out]);
    return run('ffmpeg', ['-y', '-f', 'pulse', '-i', opts.device || 'default', '-t', String(secs), out]);
  }
  if (which('sox')) return run('sox', ['-d', out, 'trim', '0', String(secs)]);
  if (which('arecord')) return run('arecord', ['-d', String(secs), '-f', 'S16_LE', '-r', '16000', out]);
  return Promise.resolve({ ok: false, error: '未找到录音工具（ffmpeg / sox / arecord）；也可以直接把音频文件路径传给 /voice' });
}

module.exports = { DEFAULT_MODEL, resolveAudioConfig, transcribeFile, recordAudio, whichBin };
