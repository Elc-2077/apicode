/**
 * Jupyter Notebook 执行：通过本机 jupyter（nbconvert）执行 .ipynb 的全部单元格并把输出写回文件。
 *
 * 依赖本机已安装的 jupyter（pip install nbconvert ipykernel，或 conda）。
 * 支持：
 *   executeNotebook(file, { timeout, kernel, cwd }) → { ok, path, executed, outputs:[{cell,type,text}], error }
 *   summarizeOutputs(nb) → 紧凑的单元格输出文本（给模型看）
 * 也可单独使用 `python -m jupyter` / `jupyter`。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function findJupyter(opts = {}) {
  const candidates = [];
  if (opts.jupyter) candidates.push([opts.jupyter, []]);
  candidates.push(['jupyter', []], ['python', ['-m', 'jupyter']], ['python3', ['-m', 'jupyter']], ['py', ['-m', 'jupyter']]);
  for (const [cmd, prefix] of candidates) {
    try {
      const r = spawnSync(cmd, prefix.concat(['--version']), { encoding: 'utf-8', timeout: 5000, windowsHide: true, shell: process.platform === 'win32' });
      if (r && r.status === 0) return { cmd, prefix };
    } catch (e) { /* ignore */ }
  }
  return null;
}

/** 从执行后的 notebook JSON 中提取单元格输出摘要 */
function summarizeOutputs(nb, opts = {}) {
  const maxPerCell = opts.maxPerCell || 2000;
  const out = [];
  const cells = Array.isArray(nb && nb.cells) ? nb.cells : [];
  cells.forEach((cell, idx) => {
    if (!cell || cell.cell_type !== 'code') return;
    const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source || '');
    const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
    if (!outputs.length) return;
    const parts = [];
    for (const o of outputs) {
      if (o.output_type === 'stream') {
        const t = Array.isArray(o.text) ? o.text.join('') : String(o.text || '');
        if (t.trim()) parts.push((o.name === 'stderr' ? '[stderr] ' : '') + t.trim());
      } else if (o.output_type === 'error') {
        parts.push(`[${o.ename || 'Error'}] ${o.evalue || ''}`);
      } else if (o.output_type === 'execute_result' || o.output_type === 'display_data') {
        const d = o.data || {};
        if (d['text/plain']) parts.push(Array.isArray(d['text/plain']) ? d['text/plain'].join('').trim() : String(d['text/plain']).trim());
        else if (d['image/png']) parts.push('[图片输出 image/png]');
      }
    }
    if (parts.length) {
      let text = parts.join('\n');
      if (text.length > maxPerCell) text = text.slice(0, maxPerCell) + '…';
      out.push({ cell: idx, source: src.split(/\r?\n/)[0].slice(0, 80), text });
    }
  });
  return out;
}

function formatNotebookOutputs(items) {
  if (!items || !items.length) return '（执行完成，但没有单元格输出）';
  return items.map(o => `--- 单元格 #${o.cell}${o.source ? '：' + o.source : ''} ---\n${o.text}`).join('\n');
}

/**
 * 执行 notebook（原地写回输出）。
 * @param {string} file
 * @param {{timeout?:number, kernel?:string, cwd?:string, jupyter?:string, python?:string}} opts
 * @returns {{ok:boolean, path:string, executed:boolean, outputs:Array, text:string, error?:string, command?:string}}
 */
function executeNotebook(file, opts = {}) {
  const abs = path.resolve(String(file || ''));
  if (!fs.existsSync(abs)) return { ok: false, path: abs, executed: false, outputs: [], text: '', error: `文件不存在：${abs}` };
  let nb;
  try { nb = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (e) { return { ok: false, path: abs, executed: false, outputs: [], text: '', error: '解析 notebook 失败：' + e.message }; }
  if (!Array.isArray(nb.cells)) return { ok: false, path: abs, executed: false, outputs: [], text: '', error: '不是有效的 notebook（缺少 cells）' };
  const jup = findJupyter(opts);
  if (!jup) return { ok: false, path: abs, executed: false, outputs: [], text: '', error: '未找到 jupyter（请先 pip install nbconvert ipykernel）' };
  const timeout = Math.max(1, Number(opts.timeout) || 120);
  const tmp = path.join(path.dirname(abs), '.' + path.basename(abs, '.ipynb') + '.apicode-exec.ipynb');
  const args = jup.prefix.concat(['nbconvert', '--to', 'notebook', '--execute', '--ExecutePreprocessor.timeout=' + timeout, '--output', tmp, abs]);
  if (opts.kernel) args.push('--ExecutePreprocessor.kernel_name=' + opts.kernel);
  const r = spawnSync(jup.cmd, args, { cwd: opts.cwd || path.dirname(abs), encoding: 'utf-8', timeout: (timeout + 30) * 1000, windowsHide: true, shell: process.platform === 'win32' });
  const command = jup.cmd + ' ' + args.join(' ');
  try {
    if (r.status === 0 && fs.existsSync(tmp)) {
      const executed = JSON.parse(fs.readFileSync(tmp, 'utf8'));
      // 保留原文件元数据，只回写单元格输出与执行计数
      nb.cells = executed.cells || nb.cells;
      fs.writeFileSync(abs, JSON.stringify(nb, null, 1) + '\n', 'utf8');
      const outputs = summarizeOutputs(nb, opts);
      return { ok: true, path: abs, executed: true, outputs, text: formatNotebookOutputs(outputs), command };
    }
    const errText = String((r.stderr || r.stdout || (r.error && r.error.message) || '执行失败')).trim().slice(0, 2000);
    return { ok: false, path: abs, executed: false, outputs: [], text: '', error: errText, command };
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  }
}

module.exports = { findJupyter, executeNotebook, summarizeOutputs, formatNotebookOutputs };
