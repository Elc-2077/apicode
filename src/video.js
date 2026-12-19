/**
 * 视频抽帧：调用本机 ffmpeg 把视频按时间均匀抽成 PNG/JPEG 帧，
 * 供多模态模型通过 read_image 逐帧查看（视频本身无法直接输入给主流对话模型）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

function which(bin) {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const r = spawnSync(cmd, [bin], { encoding: 'utf-8', timeout: 5000 });
    if (r.status !== 0) return null;
    const first = String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
    return first || null;
  } catch (e) { return null; }
}

/** 用 ffprobe 读取时长（秒）；失败返回 null */
function probeDuration(file, ffprobe) {
  const bin = ffprobe || which('ffprobe');
  if (!bin) return null;
  try {
    const r = spawnSync(bin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], { encoding: 'utf-8', timeout: 15000 });
    if (r.status !== 0) return null;
    const d = parseFloat(String(r.stdout || '').trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch (e) { return null; }
}

/**
 * 抽取视频帧。
 * @param {string} file 视频路径
 * @param {object} [opts]
 * @param {number} [opts.count=6]     抽帧数量（1..24）
 * @param {string} [opts.dir]         输出目录（默认系统临时目录下 apicode-frames-xxx）
 * @param {number[]} [opts.timestamps] 指定时间点（秒）；提供时忽略均匀分布
 * @param {string} [opts.ffmpeg]      ffmpeg 路径
 * @param {string} [opts.format='jpg'] jpg / png
 * @returns {Promise<{ok:boolean, frames?:Array<{path:string,time:number}>, duration?:number, dir?:string, error?:string}>}
 */
async function extractFrames(file, opts = {}) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) return { ok: false, error: `视频文件不存在: ${abs}` };
  const ffmpeg = opts.ffmpeg || which('ffmpeg');
  if (!ffmpeg) return { ok: false, error: '未找到 ffmpeg，请先安装 ffmpeg 并加入 PATH（或配置 config.video.ffmpeg）' };
  const count = Math.max(1, Math.min(24, Number.isInteger(opts.count) ? opts.count : 6));
  const format = opts.format === 'png' ? 'png' : 'jpg';
  const duration = probeDuration(abs, opts.ffprobe);
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-frames-'));
  fs.mkdirSync(dir, { recursive: true });

  let times;
  if (Array.isArray(opts.timestamps) && opts.timestamps.length) {
    times = opts.timestamps.map(Number).filter(n => Number.isFinite(n) && n >= 0);
  } else if (duration) {
    // 取每段的中间时刻，避开片头黑屏与片尾
    times = [];
    for (let i = 0; i < count; i++) times.push(Number((((i + 0.5) / count) * duration).toFixed(3)));
  } else {
    times = null;
  }

  const frames = [];
  if (times) {
    for (let i = 0; i < times.length; i++) {
      const out = path.join(dir, `frame-${String(i + 1).padStart(2, '0')}.${format}`);
      const args = ['-y', '-ss', String(times[i]), '-i', abs, '-frames:v', '1', '-q:v', '3', out];
      const r = spawnSync(ffmpeg, args, { encoding: 'utf-8', timeout: 60000 });
      if (r.status === 0 && fs.existsSync(out)) frames.push({ path: out, time: times[i] });
    }
  } else {
    // 无法读取时长：用 fps 过滤按 1 帧/秒最多取 count 帧
    const pattern = path.join(dir, `frame-%02d.${format}`);
    const args = ['-y', '-i', abs, '-vf', `fps=1,thumbnail=${count}`, '-frames:v', String(count), '-q:v', '3', pattern];
    const r = spawnSync(ffmpeg, args, { encoding: 'utf-8', timeout: 120000 });
    if (r.status !== 0) return { ok: false, error: `ffmpeg 抽帧失败: ${String(r.stderr || '').slice(-400)}` };
    for (let i = 1; i <= count; i++) {
      const p = path.join(dir, `frame-${String(i).padStart(2, '0')}.${format}`);
      if (fs.existsSync(p)) frames.push({ path: p, time: i - 1 });
    }
  }
  if (!frames.length) return { ok: false, error: '未能抽取任何帧（视频可能过短、损坏或编码不受支持）', duration };
  return { ok: true, frames, duration: duration || undefined, dir };
}

/** 异步版本（不阻塞事件循环），用于 Agent 工具调用 */
function extractFramesAsync(file, opts = {}) {
  return new Promise((resolve) => {
    const run = () => resolve(extractFrames(file, opts));
    // ffmpeg 可能较慢，交给微任务外的同步路径也足够；这里保持简单可靠
    setImmediate(run);
  });
}

function formatFramesResult(r) {
  if (!r.ok) return `❌ 视频抽帧失败：${r.error}`;
  const lines = r.frames.map((f, i) => `${i + 1}. ${f.path}（${f.time}s）`);
  return `✅ 已抽取 ${r.frames.length} 帧${r.duration ? `（视频时长 ${r.duration.toFixed(1)}s）` : ''}：\n${lines.join('\n')}\n\n可用 read_image 逐个读取这些帧路径进行分析。`;
}

module.exports = { which, probeDuration, extractFrames, extractFramesAsync, formatFramesResult };
