const test = require('node:test');
const assert = require('node:assert/strict');
const Dock = require('../src/repl-dock-ui');
const ansi = require('../src/tui/ansi');
const { PAL, DOCK_H } = require('../src/tui/dock-renderer');
const { listReasoningLevels } = require('../src/reasoning');
const { listModes } = require('../src/modes');

const panels = [
  ['effort', listReasoningLevels()],
  ['mode', listModes()],
  ['update', ['检查版本', '立即更新', '仅提醒', '自动更新'].map(name => ({ id: name, name }))]
];

test('/think、/mod、/update 的选项和仪表左对齐，点击文字命中对应选项', async () => {
  for (const width of [40, 48, 72, 86, 128, 160]) {
    const term = { width, height: 25 };
    const ui = new Dock({}, { term, out: { write() {} }, intro: false, animate: false });
    try {
      for (const [kind, items] of panels) {
        for (const item of items) {
          const pending = ui.pickEffort(items, items[0].id, { kind });
          const y = term.height - DOCK_H - 4;
          const rail = ansi.stripAnsi(ui._lastRows[y - 1]);
          const gauge = ansi.stripAnsi(ui._lastRows[y]);
          assert.match(gauge, /^│ ─/);
          assert.equal(ui._lastHits.find(h => h.kind === 'effort-item').x1, 3);
          assert.equal(ansi.visWidth(rail), width);
          assert.ok(rail.endsWith(' │'));
          const label = rail.indexOf(item.id==='persistent' && width===40 ? '∞' : item.name);
          assert.ok(label >= 0);
          const x = ansi.visWidth(rail.slice(0, label)) + 1;
          ui._handleMouse('MOUSE_LEFT_BUTTON_PRESSED', { x, y });
          assert.equal(ui.effortState, null);
          assert.equal((await pending).id, item.id);
        }
      }
    } finally {
      ui.cleanup();
    }
  }
});

test('开启动画时，切换结束后相邻档位恢复普通背景', async t => {
  const level = ansi.colorLevel();
  t.after(() => ansi.setColorLevel(level));
  const ui = new Dock({}, { term: { width: 128, height: 25 }, out: { write() {} }, intro: false, animate: true });
  t.after(() => ui.cleanup());
  ansi.setColorLevel(3);
  const items = listReasoningLevels();
  const pending = ui.pickEffort(items, 'off');
  ui.effortState.reveal = 1;
  const normalCells = () => {
    ui._renderNow();
    const rail = ui._lastRows.at(-DOCK_H - 5);
    return rail.split(ansi.bgSeq(PAL.panel)).length - 1;
  };
  assert.equal(normalCells(), items.length - 1);
  ui._handleKey('RIGHT', null, {});
  ui.effortState.posAbs = 0.5;
  assert.ok(normalCells() < items.length - 1);
  ui.effortState.posAbs = 1;
  assert.equal(normalCells(), items.length - 1);
  ui._handleKey('ENTER', null, {});
  assert.equal((await pending).id, 'low');
});


test('窄终端的七个档位没有重叠，点击两端都命中对应选项', async t => {
  const ui = new Dock({}, {term:{width:32,height:25}, out:{write(){}}, intro:false, animate:false});
  t.after(()=>ui.cleanup());
  const levels=listReasoningLevels();
  for (const item of levels) {
    for (const edge of ['x1','x2']) {
      const pending=ui.pickEffort(levels,'persistent',{kind:'effort'});
      const hits=ui._lastHits.filter(h=>h.kind==='effort-item');
      assert.equal(hits.length,7);
      assert.ok(hits.every((h,i)=>h.x1>=(i?hits[i-1].x2+1:3) && h.x2<=30));
      const hit=hits[levels.indexOf(item)];
      ui._handleMouse('MOUSE_LEFT_BUTTON_PRESSED',{x:hit[edge],y:hit.y1});
      assert.equal(ui.effortState,null);
      assert.equal((await pending).id,item.id);
    }
  }
});
