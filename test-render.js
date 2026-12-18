/**
 * 开屏动画的渲染验证脚本（临时，不入库）
 *
 * 为什么需要：开屏是纯观感层，跑真机只能靠肉眼；但「有没有超宽行」「圆环有没有越界」
 * 「各阶段有没有画出来」「非 TTY 降级对不对」这些是能自动查的。
 *
 * 动画本体 src/splash.js 的 render(T, W, H) 是纯函数（时间 → 字符屏幕缓冲），
 * 所以这里直接按「尺寸 × 时间点」铺开渲染，量每一行的显示列宽并断言。
 * 不需要假 TTY、不用等真实播放。
 */
const path = require('path');

const SPLASH = require(path.join(__dirname, 'src', 'splash.js'));
const BOOT = require(path.join(__dirname, 'src', 'boot-anim.js'));

/** 从字符屏幕缓冲取出第 y 行可见文本（'' 是 CJK 的第二个占位格，拼接时天然跳过） */
function lineAt(S, y) {
  let s = '';
  for (let x = 0; x < S.w; x++) s += S.ch[y * S.w + x];
  return s;
}

function frameLines(S) {
  const lines = [];
  for (let y = 0; y < S.h; y++) lines.push(lineAt(S, y));
  return lines;
}

let failures = 0;
function check(ok, label) {
  console.log(`${ok ? '✓' : '✗'} ${label}`);
  if (!ok) failures++;
}

/** 尺寸 × 时间点：行宽、行数、不抛异常 */
function checkLayouts() {
  const sizes = [[80, 30], [100, 40], [120, 40], [160, 50], [200, 60], [80, 24], [60, 20]];
  const step = 0.25;
  let over = 0;
  let maxOver = 0;
  let checked = 0;

  for (const [cols, rows] of sizes) {
    for (let T = 0; T <= SPLASH.TOTAL + 1e-9; T += step) {
      let S;
      try {
        S = SPLASH.render(T, cols, rows, { version: '1.3.1' });
      } catch (e) {
        check(false, `${cols}x${rows} T=${T.toFixed(2)} 抛异常: ${e.message}`);
        return;
      }
      checked++;
      if (S.w !== cols || S.h !== rows) {
        check(false, `${cols}x${rows} T=${T.toFixed(2)} 缓冲尺寸 ${S.w}x${S.h}`);
        return;
      }
      for (const line of frameLines(S)) {
        const w = BOOT.glyphWidth(line);
        if (w > cols) {
          // 全角字符落在最后一列时，缓冲会多占一格（终端会发生物理折行）
          over++;
          maxOver = Math.max(maxOver, w - cols);
        }
      }
    }
  }
  check(over === 0, `${checked} 帧全部渲染，超宽行 ${over} 条` + (maxOver ? `（最多超出 ${maxOver} 列）` : ''));
}

/** 关键阶段的文案必须出现（规格验收：七阶段顺序、品牌文字、核验通过） */
function checkStages() {
  const at = (T, cols = 120, rows = 40) => frameLines(SPLASH.render(T, cols, rows, { version: '1.3.1' })).join('\n');
  const has = (T, needle, label) => check(at(T).includes(needle), label);

  has(0.6, 'APICode', 'T=0.6 左上角品牌名');
  has(1.0, 'REV 1.3.1', 'T=1.0 版本号已接入包版本');
  has(1.6, '需要访问许可', 'T=1.6 阶段二：访问授权');
  has(2.6, 'GRANT ACCESS', 'T=2.6 授权按钮英文');
  has(3.9, '身份资料确认', 'T=3.9 阶段三：身份确认');
  has(5.5, '接收访问需求', 'T=5.5 阶段四：接收需求');
  has(5.5, 'APICODE', 'T=5.5 品牌字标');
  has(7.0, '开始读取权限', 'T=7.0 阶段五：圆环扫描');
  has(9.5, '读取完毕', 'T=9.5 扫描读取完毕');
  has(9.5, '核验通过', 'T=9.5 扫描核验通过');
  has(11.5, 'APICODE HARNESS', 'T=11.5 阶段六：品牌欢迎界面');
  has(12.4, '欢迎访问 APICode', 'T=12.4 欢迎语');

  // 品牌合规：不得出现 DeepSeek 字样
  let leak = false;
  for (let T = 0; T <= SPLASH.TOTAL; T += 0.5) {
    if (at(T).toLowerCase().includes('deepseek')) leak = true;
  }
  check(!leak, '全程无 DeepSeek 字样');
}

/** 圆环在扫描阶段确实画出了盲文点（不是空转） */
function checkRing() {
  const S = SPLASH.render(8.5, 120, 40, { version: '1.3.1' });
  const braille = S.ch.filter((c) => {
    const cp = String(c).codePointAt(0);
    return cp >= 0x2800 && cp <= 0x28ff;
  }).length;
  check(braille > 60, `T=8.5 圆环盲文点格 ${braille} 个（> 60）`);
}

/** 降级路径：非 TTY 只打一行纯文本，绝不灌色块 */
async function checkFallback() {
  const chunks = [];
  const fakeOut = { columns: 120, rows: 40, isTTY: false, write(s) { chunks.push(String(s)); return true; } };
  await BOOT.bootScreen({ version: '1.3.1', out: fakeOut });
  const out = chunks.join('');
  check(out === 'APICode v1.3.1 · AI 对话 CLI\n', '非 TTY 输出一行纯文本');

  // 终端小于 80×30：同样走降级（真播放也只会画「终端太小」十几秒）
  chunks.length = 0;
  process.env.APICODE_NO_ANIM = '';
  const small = { columns: 70, rows: 24, isTTY: true, write(s) { chunks.push(String(s)); return true; } };
  const savedIsTTY = process.stdout.isTTY;
  const savedWrite = process.stdout.write;
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    // bootScreen 用 opts.out 判定尺寸，但 shouldAnimate 读 process.stdout.isTTY
    await BOOT.bootScreen({ version: '1.3.1', out: small });
  } finally {
    Object.defineProperty(process.stdout, 'isTTY', { value: savedIsTTY, configurable: true });
    process.stdout.write = savedWrite;
  }
  check(chunks.join('') === 'APICode v1.3.1 · AI 对话 CLI\n', '终端 70×24 时降级为一行纯文本');
}

/** 对外契约：ui-fx 依赖的导出还在且类型不变 */
function checkContract() {
  const keys = ['glyphWidth', 'clipG', 'clipLine', 'padTo', 'padLeftTo', 'centerIn', 'shouldAnimate', 'bootScreen', 'colors'];
  const missing = keys.filter((k) => BOOT[k] === undefined);
  check(missing.length === 0, `对外导出齐全${missing.length ? '（缺 ' + missing.join(', ') + '）' : ''}`);
  const colorKeys = ['frame', 'dim', 'ok', 'warm', 'text', 'ghost'];
  check(colorKeys.every((k) => typeof BOOT.colors[k] === 'function'), 'colors 六个键都是函数');
  check(BOOT.glyphWidth('APICode') === 7 && BOOT.glyphWidth('身份') === 4, 'glyphWidth 对英文/CJK 判定正确');
}

async function main() {
  delete process.env.COLORTERM;
  checkLayouts();
  checkStages();
  checkRing();
  checkContract();
  await checkFallback();
  console.log(failures === 0 ? '\n全部通过' : `\n失败 ${failures} 项`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
