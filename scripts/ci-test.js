#!/usr/bin/env node
/**
 * CI 测试入口：与 `npm test` 等价地运行 node --test，
 * 失败时把失败用例名 / 位置 / 错误摘要以 GitHub Actions `::error::` annotation 输出，
 * 这样在 job 日志不可下载（需管理员权限）时也能通过公开的 check-run annotations API 定位失败用例。
 * 本地开发仍直接使用 `npm test`。
 */
const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MAX_ANNOTATIONS = 10;

function escapeData(s) {
  return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** 从 TAP 输出中提取失败的叶子用例（跳过 failureType=subtestsFailed 的父用例） */
function parseTap(text) {
  const lines = String(text).split(/\r?\n/);
  const failures = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)not ok \d+ - (.*)$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const name = m[2];
    const block = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== '...' && lines[j].trim() !== '---') j++;
    if (lines[j] && lines[j].trim() === '---') {
      j++;
      while (j < lines.length && lines[j].trim() !== '...') block.push(lines[j++]);
    }
    const body = block.join('\n');
    const failureType = (/failureType:\s*'?([\w]+)'?/.exec(body) || [])[1] || '';
    if (failureType === 'subtestsFailed') continue;
    const location = (/location:\s*'?(.+?)'?\s*$/m.exec(body) || [])[1] || '';
    let error = '';
    const errBlock = /^\s*error:\s*\|-?\s*$/m.exec(body);
    if (errBlock) {
      const start = body.indexOf('\n', errBlock.index) + 1;
      const rest = body.slice(start).split('\n');
      const baseIndent = (rest.find(l => l.trim()) || '').match(/^\s*/)[0].length;
      const out = [];
      for (const l of rest) {
        if (l.trim() && l.match(/^\s*/)[0].length < baseIndent) break;
        if (/^\s{2,}[\w]+:\s/.test(l) && l.match(/^\s*/)[0].length < baseIndent) break;
        out.push(l.trim() ? l.slice(baseIndent) : '');
      }
      error = out.join('\n').trim();
    } else {
      error = (/^\s*error:\s*(.+)$/m.exec(body) || [])[1] || '';
    }
    failures.push({ name: name.trim(), location: location.trim(), error });
  }
  return failures;
}

function annotationsFor(failures) {
  const out = [];
  for (const f of failures.slice(0, MAX_ANNOTATIONS)) {
    const loc = f.location ? f.location.replace(/^.*?([\\/]test[\\/][^:]+:\d+:\d+)$/, '$1') : '';
    const msg = [loc, f.error].filter(Boolean).join(' — ').slice(0, 2000) || '测试失败';
    out.push(`::error title=${escapeData(f.name.slice(0, 200))}::${escapeData(msg)}`);
  }
  if (failures.length > MAX_ANNOTATIONS) {
    out.push(`::error title=more-test-failures::${escapeData(`另有 ${failures.length - MAX_ANNOTATIONS} 个失败用例未列出，详见 job 日志`)}`);
  }
  return out;
}

function main() {
  const child = spawn(process.execPath, ['--test', '--test-reporter=tap', 'test/*.test.js'], {
    cwd: ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; process.stdout.write(d); });
  child.stderr.on('data', (d) => { err += d; process.stderr.write(d); });
  child.on('error', (e) => { console.error(e); process.exit(1); });
  child.on('close', (code) => {
    if (code !== 0) {
      const failures = parseTap(out);
      for (const line of annotationsFor(failures)) console.log(line);
    }
    process.exit(code === null ? 1 : code);
  });
}

if (require.main === module) main();
module.exports = { parseTap, annotationsFor, escapeData };
