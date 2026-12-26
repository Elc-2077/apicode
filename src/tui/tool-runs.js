// 工具批次占一条逻辑行。列表只渲染工具名，参数、输出和可操作的 diff 留到第二次点击。
const { clipAnsi, styleText, stripAnsi } = require('./ansi');
const { PAL } = require('./dock-renderer');

function plain(value) {
  return stripAnsi(String(value ?? '')).replace(/\r\n?/g, '\n')
    .replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\t/g, '  ');
}

function summary(item, width) {
  const group = item.kind === 'run';
  const total = group ? item.calls.length : 1;
  const busy = group ? item.pending : Number(!item.done);
  const errors = group ? item.failed : Number(item.failed);
  const arrow = item.expanded ? '▾ ' : '▸ ';
  const name = group ? 'run ' + total + ' shell…' : plain(item.name).replace(/\n/g, ' ');
  let row = styleText((group ? '' : '  ') + arrow, { fg: PAL.accent, bold: true })
    + styleText(name, { fg: group ? PAL.text : PAL.dim, bold: group });
  if (errors) row += styleText(group ? ' · ' + errors + ' 项异常' : ' · 未成功', { fg: PAL.red });
  if (busy) row += styleText(group ? ' · ' + busy + ' 执行中' : ' · 执行中', { fg: PAL.cyan });
  if (!group && item.diffStat) {
    row += styleText('  +' + item.diffStat.add, { fg: PAL.green }) + styleText(' -' + item.diffStat.del, { fg: PAL.red });
  }
  return clipAnsi(row, width);
}

function renderRun(run, width, details) {
  const lines = [], meta = [];
  const header = item => {
    lines.push(summary(item, width));
    meta.push({ kind: 'reasoning-toggle', id: item.id });
  };
  header(run);
  if (run.expanded) for (const call of run.calls) {
    if (!call.expanded) { header(call); continue; }
    const body = details(call, width);
    const start = lines.length;
    for (const line of body) {
      lines.push(clipAnsi(line, width));
      meta.push(null);
    }
    meta[start] = { kind: 'reasoning-toggle', id: call.id };
    for (const { line, ...hit } of call._hits || []) {
      if (line >= body.length || hit.x2 > width) continue;
      const i = start + line;
      if (!meta[i]) meta[i] = { hits: [] };
      meta[i].hits.push(hit);
    }
  }
  return { lines, meta };
}

module.exports = { plain, summary, renderRun };
