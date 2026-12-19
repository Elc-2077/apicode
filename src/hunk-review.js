/**
 * 内联 diff 评审：把一次文件改动拆成 hunk（补丁块），用户可以逐块「接受 / 拒绝」。
 *
 * 设计：文件在 AI 编辑后已经是新内容（全部接受状态）。
 *   - 拒绝某块：从旧文本出发，只应用其余「已接受」的块，重建文件内容（其余拒绝的块保持旧内容）
 *   - 接受已拒绝的块：重新纳入
 * 这样无论按什么顺序点击、拒绝多少块，结果都由「旧文本 + 已接受块」确定，不受行号偏移影响。
 */

const { parseUnifiedDiff, unifiedDiff, applyUnifiedDiff } = require('./diff');

/** 为一次改动构建 change set：{ path, absPath, oldText, newText, diff, hunks, accepted[] } */
function buildChangeSet(input = {}) {
  const relPath = String(input.path || input.label || 'file');
  const oldText = String(input.oldText == null ? '' : input.oldText).replace(/\r\n/g, '\n');
  const newText = String(input.newText == null ? '' : input.newText).replace(/\r\n/g, '\n');
  const diff = unifiedDiff(oldText, newText, { label: relPath, maxLines: 100000 });
  const parsed = parseUnifiedDiff(diff);
  const hunks = (parsed[0] && parsed[0].hunks) || [];
  return {
    path: relPath,
    absPath: input.absPath ? String(input.absPath) : '',
    oldText,
    newText,
    diff,
    hunks,
    accepted: hunks.map(() => true)
  };
}

/** 把选中的 hunks 拼回标准 unified diff 文本 */
function hunksPatch(path, hunks) {
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  for (const h of hunks || []) {
    lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const l of h.lines || []) lines.push(l.type + l.text);
  }
  return lines.join('\n') + '\n';
}

/** 根据每块的接受状态（默认取 change.accepted）从旧文本重建最终文本 */
function applyHunkDecisions(change, accepted) {
  const flags = Array.isArray(accepted) ? accepted : change.accepted;
  if (!flags.some(Boolean)) return { ok: true, content: change.oldText };
  if (flags.every(Boolean)) return { ok: true, content: change.newText };
  const selected = change.hunks.filter((h, i) => flags[i]);
  if (!selected.length) return { ok: true, content: change.oldText };
  return applyUnifiedDiff(change.oldText, hunksPatch(change.path, selected));
}

function hunkStats(hunk) {
  let add = 0, del = 0;
  for (const l of (hunk && hunk.lines) || []) {
    if (l.type === '+') add++;
    else if (l.type === '-') del++;
  }
  return { add, del };
}

/** 按当前接受状态统计有效增删行数 */
function changeStats(change) {
  let add = 0, del = 0, rejected = 0;
  const flags = change.accepted || [];
  (change.hunks || []).forEach((h, i) => {
    if (!flags[i]) { rejected++; return; }
    const s = hunkStats(h);
    add += s.add; del += s.del;
  });
  return { add, del, rejected, total: (change.hunks || []).length };
}

module.exports = { buildChangeSet, applyHunkDecisions, hunksPatch, hunkStats, changeStats };
