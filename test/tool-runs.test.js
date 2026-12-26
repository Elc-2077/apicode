const test = require('node:test');
const assert = require('node:assert/strict');
const UI = require('../src/repl-dock-ui');
const { stripAnsi, visWidth } = require('../src/tui/ansi');

function harness(width = 90) {
  const term = { width, height: 38 };
  const ui = new UI({}, { term, out: { write() {} }, animate: false, intro: false });
  function render() {
    ui._renderNow();
    assert.equal(ui._wrapped.length, ui._wrappedMeta.length);
    assert.ok(ui._wrapped.every(line => visWidth(line) <= ui._termWidth()));
    return ui._wrapped.map(stripAnsi);
  }
  function click(id) {
    render();
    const hit = ui._lastHits.find(h => h.payload === id);
    assert.ok(hit, '无法点击 ' + id);
    ui._clickAt(hit.x1, hit.y1);
    return render();
  }
  return { ui, render, click, term };
}

test('两级折叠：同批不同工具、并行乱序、点击后再追加、单独隐藏、跨正文分组', () => {
  const { ui, click, render, term } = harness();
  ui.startTool({ id: 0, name: 'run_shell', args: { command: '秘密内容' } });
  ui.startTool({ id: 1, name: 'read_file', args: { path: 'index.ts' } });
  ui.endTool({ id: 1, result: 'second' });
  ui.endTool({ id: 'stale', result: 'wrong' });
  assert.deepEqual(render(), ['▸ run 2 shell… · 1 执行中']);
  const names = click('g1');
  assert.equal(names.length, 3);
  assert.match(names[1], /run_shell/);
  assert.match(names[2], /read_file/);
  assert.doesNotMatch(names.join(''), /秘密内容|index.ts|second/);
  assert.match(click('t2').join(''), /index.ts.*second/);
  ui.endTool({ id: 0, result: 'first' });
  ui.startTool({ id: '3', name: 'edit_file', args: { path: 'hidden' } });
  ui.endTool({ id: '3', result: '❌ error' });
  const updated = render().join('\n');
  assert.match(updated, /run 3 shell… · 1 项异常/);
  assert.doesNotMatch(updated, /wrong|first|hidden/);
  assert.match(click('t1').join(''), /秘密内容.*first.*second/);
  assert.equal(click('g1').length, 1);
  assert.match(click('g1').join(''), /first.*second/);
  assert.doesNotMatch(click('t2').join(''), /second/);
  for (const w of [30, 48, 119]) { term.width = w; render(); }
  ui.print('下一段');
  ui.startTool({ name: 'read_file' });
  ui.setBusy(false);
  assert.match(render().at(-1), /run 1 shell… · 1 项异常/);
  assert.equal(ui._activeTools.size, 0);
  assert.equal(ui._unkeyed.length, 0);
});

test('长结果与内联审查只能从单项详情进入，收回组后热区消失', () => {
  const { ui, click, render } = harness();
  ui.startTool({ name: 'edit_file', args: {} });
  ui.endTool({ name: 'edit_file', diffs: [{ path: 'file.js', oldText: 'a\n', newText: 'b\n' }],
    result: 'line\n'.repeat(36) + 'end' });
  click('g1');
  assert.ok(!ui._lastHits.some(hit => hit.kind === 'hunk-accept'));
  click('t1');
  assert.ok(ui._lastHits.some(hit => hit.kind === 'hunk-accept'));
  ui.scroll = 0;
  render();
  const more = ui._lastHits.find(h => h.kind === 'tool-more');
  assert.ok(more);
  ui._clickAt(1, more.y1);
  assert.match(render().at(-1), /end/);
  ui.scroll = 100;
  assert.equal(click('g1').length, 1);
  assert.ok(!ui._lastHits.some(hit => hit.kind.startsWith('hunk-')));
});

test('底部超长批次首次展开需显示第一项，二次点击后标题和详情仍可见',()=>{
  const {ui,term,click,render}=harness(66);
  term.height=26;
  for(let i=0;i<50;i++) ui.print('历史行 '+i);
  for(let i=0;i<56;i++) {
    ui.startTool({id:i,name:'read_file',args:{path:'folder'+i+'/index.js'}});
    ui.endTool({id:i,result:'first line\n'.repeat(40)});
  }
  const hit=id=>ui._lastHits.find(h=>h.payload===id);
  render();
  assert.ok(hit('g1'));
  click('g1');
  assert.ok(hit('g1'));
  assert.ok(hit('t1'));
  assert.ok(hit('t2'));
  click('t1');
  assert.ok(hit('t1'));
  assert.ok(hit('t1').y1<term.height-6);
  click('t1');
  assert.ok(hit('t1'));
});
