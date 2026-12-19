/**
 * Computer Use（桌面控制）：截屏 + 鼠标 + 键盘。
 * 不依赖第三方包，按平台调用系统自带能力：
 *   - Windows：PowerShell + System.Drawing / user32
 *   - macOS：screencapture / cliclick（鼠标键盘缺失时给出安装提示）
 *   - Linux：scrot 或 ImageMagick import / xdotool
 * 用于需要操作非浏览器桌面程序（IDE、模拟器、桌面应用）的场景。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function has(bin) {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try { return spawnSync(cmd, [bin], { encoding: 'utf-8', timeout: 3000 }).status === 0; } catch (e) { return false; }
}

function runPowerShell(script, timeout = 20000) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf-8', timeout });
  if (r.error) return { ok: false, error: r.error.message };
  if (r.status !== 0) return { ok: false, error: String(r.stderr || r.stdout || `退出码 ${r.status}`).trim().slice(0, 500) };
  return { ok: true, stdout: String(r.stdout || '').trim() };
}

function outPath(p) {
  const file = path.resolve(p || path.join(os.tmpdir(), `apicode-screen-${Date.now()}.png`));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

/** 截取整个屏幕（或指定区域），返回图片路径 */
function screenshot(filePath, opts = {}) {
  const out = outPath(filePath);
  if (process.platform === 'win32') {
    const x = Number(opts.x) || 0, y = Number(opts.y) || 0;
    const w = Number(opts.width) || 0, h = Number(opts.height) || 0;
    const ps = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ` +
      `$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; ` +
      `$x=${x};$y=${y};$w=${w > 0 ? w : '$b.Width'};$h=${h > 0 ? h : '$b.Height'}; ` +
      `$bmp=New-Object System.Drawing.Bitmap $w,$h; $g=[System.Drawing.Graphics]::FromImage($bmp); ` +
      `$g.CopyFromScreen($b.Left+$x,$b.Top+$y,0,0,$bmp.Size); $bmp.Save('${out.replace(/'/g, "''")}'); $g.Dispose(); $bmp.Dispose(); Write-Output "$($b.Width)x$($b.Height)"`;
    const r = runPowerShell(ps);
    if (!r.ok || !fs.existsSync(out)) return { ok: false, error: '截屏失败: ' + (r.error || '未生成文件') };
    return { ok: true, path: out, screen: r.stdout };
  }
  if (process.platform === 'darwin') {
    const args = ['-x'];
    if (opts.x != null && opts.y != null && opts.width && opts.height) args.push('-R', `${opts.x},${opts.y},${opts.width},${opts.height}`);
    args.push(out);
    const r = spawnSync('screencapture', args, { encoding: 'utf-8', timeout: 15000 });
    if (r.status !== 0 || !fs.existsSync(out)) return { ok: false, error: '截屏失败: ' + String(r.stderr || '').slice(0, 300) };
    return { ok: true, path: out };
  }
  // linux
  const tool = has('scrot') ? ['scrot', ['-o', out]] : (has('import') ? ['import', ['-window', 'root', out]] : null);
  if (!tool) return { ok: false, error: 'Linux 截屏需要安装 scrot 或 ImageMagick（import）' };
  const r = spawnSync(tool[0], tool[1], { encoding: 'utf-8', timeout: 15000 });
  if (r.status !== 0 || !fs.existsSync(out)) return { ok: false, error: '截屏失败: ' + String(r.stderr || '').slice(0, 300) };
  return { ok: true, path: out };
}

/** 鼠标移动 / 点击 / 滚动 */
function mouse(action, opts = {}) {
  const x = Math.round(Number(opts.x) || 0), y = Math.round(Number(opts.y) || 0);
  const button = opts.button === 'right' ? 'right' : (opts.button === 'middle' ? 'middle' : 'left');
  if (process.platform === 'win32') {
    const downUp = (flagDown, flagUp) => `Add-Type @"
using System; using System.Runtime.InteropServices;
public class M { [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e); [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra); }
"@; [M]::SetCursorPos(${x}, ${y}) | Out-Null; `;
    let body;
    if (action === 'move') body = `[M]::SetCursorPos(${x}, ${y}) | Out-Null`;
    else if (action === 'click' || action === 'double_click') {
      const down = button === 'right' ? '0x0008' : (button === 'middle' ? '0x0020' : '0x0002');
      const up = button === 'right' ? '0x0010' : (button === 'middle' ? '0x0040' : '0x0004');
      const n = action === 'double_click' ? 2 : 1;
      body = `[M]::SetCursorPos(${x}, ${y}) | Out-Null; Start-Sleep -Milliseconds 30; ` + Array.from({ length: n }, () => `[M]::mouse_event(${down},0,0,0,[UIntPtr]::Zero); [M]::mouse_event(${up},0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 60`).join('; ');
    } else if (action === 'scroll') {
      const amount = Math.round(Number(opts.amount) || 3);
      const flag = amount < 0 ? '0x0800' : '0x0800';
      body = `[M]::SetCursorPos(${x}, ${y}) | Out-Null; for($i=0;$i -lt ${Math.abs(amount)};$i++){ [M]::mouse_event(${flag},0,0,${amount < 0 ? 120 : -120},[UIntPtr]::Zero) }`;
    } else return { ok: false, error: `不支持的鼠标动作: ${action}` };
    const r = runPowerShell(downUp + body);
    return r.ok ? { ok: true, action, x, y } : { ok: false, error: r.error };
  }
  // macOS / Linux：cliclick / xdotool
  let bin = null, args = [];
  if (process.platform === 'darwin') {
    if (!has('cliclick')) return { ok: false, error: 'macOS 鼠标控制需要安装 cliclick（brew install cliclick）' };
    bin = 'cliclick';
    if (action === 'move') args = [`m:${x},${y}`];
    else if (action === 'click') args = [`c:${x},${y}`];
    else if (action === 'double_click') args = [`dc:${x},${y}`];
    else if (action === 'scroll') args = [`w:${Math.round(Number(opts.amount) || 3) * 100}`];
    else return { ok: false, error: `不支持的鼠标动作: ${action}` };
  } else {
    if (!has('xdotool')) return { ok: false, error: 'Linux 鼠标控制需要安装 xdotool' };
    bin = 'xdotool';
    if (action === 'move') args = ['mousemove', String(x), String(y)];
    else if (action === 'click') args = ['mousemove', String(x), String(y), 'click', button === 'right' ? '3' : (button === 'middle' ? '2' : '1')];
    else if (action === 'double_click') args = ['mousemove', String(x), String(y), 'click', '--repeat', '2', '1'];
    else if (action === 'scroll') args = ['mousemove', String(x), String(y), 'click', '--repeat', String(Math.abs(Math.round(Number(opts.amount) || 3))), (Number(opts.amount) || 3) < 0 ? '5' : '4'];
    else return { ok: false, error: `不支持的鼠标动作: ${action}` };
  }
  const r = spawnSync(bin, args, { encoding: 'utf-8', timeout: 10000 });
  return r.status === 0 ? { ok: true, action, x, y } : { ok: false, error: String(r.stderr || '').slice(0, 300) || '鼠标操作失败' };
}

/** 输入文本 */
function typeText(text, opts = {}) {
  const s = String(text == null ? '' : text);
  if (process.platform === 'win32') {
    const b64 = Buffer.from(s, 'utf16le').toString('base64');
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $t=[System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${b64}')); ` +
      (opts.paste === false
        ? `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($t -replace '([+^%~(){}\\[\\]])','{$1}')`
        : `Set-Clipboard -Value $t; Start-Sleep -Milliseconds 60; [System.Windows.Forms.SendKeys]::SendWait('^v')`);
    const r = runPowerShell(ps);
    return r.ok ? { ok: true, typed: s.length } : { ok: false, error: r.error };
  }
  if (process.platform === 'darwin') {
    if (has('cliclick')) {
      const r = spawnSync('cliclick', ['t:' + s], { encoding: 'utf-8', timeout: 10000 });
      return r.status === 0 ? { ok: true, typed: s.length } : { ok: false, error: String(r.stderr || '').slice(0, 300) };
    }
    const r = spawnSync('osascript', ['-e', `tell application "System Events" to keystroke ${JSON.stringify(s)}`], { encoding: 'utf-8', timeout: 10000 });
    return r.status === 0 ? { ok: true, typed: s.length } : { ok: false, error: String(r.stderr || '').slice(0, 300) };
  }
  if (!has('xdotool')) return { ok: false, error: 'Linux 键盘控制需要安装 xdotool' };
  const r = spawnSync('xdotool', ['type', '--delay', '12', '--', s], { encoding: 'utf-8', timeout: 30000 });
  return r.status === 0 ? { ok: true, typed: s.length } : { ok: false, error: String(r.stderr || '').slice(0, 300) };
}

/** 按键组合，如 "ctrl+c" / "enter" / "alt+tab" / "win" */
function pressKey(combo) {
  const raw = String(combo || '').trim();
  if (!raw) return { ok: false, error: '缺少按键组合' };
  if (process.platform === 'win32') {
    const map = { enter: 13, tab: 9, esc: 27, escape: 27, backspace: 8, delete: 46, up: 38, down: 40, left: 37, right: 39, home: 36, end: 35, space: 32, win: 91, ctrl: 17, control: 17, alt: 18, shift: 16, f1: 112, f2: 113, f3: 114, f4: 115, f5: 116, f11: 122, f12: 123 };
    const parts = raw.toLowerCase().split('+').map(p => p.trim()).filter(Boolean);
    const vks = parts.map(p => map[p] || (/^[a-z0-9]$/.test(p) ? p.toUpperCase().charCodeAt(0) : 0));
    if (vks.some(v => !v)) return { ok: false, error: `无法识别的按键: ${raw}` };
    const seq = vks.map(v => `[M]::keybd_event(${v},0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 30`).join('; ');
    const rel = vks.slice().reverse().map(v => `[M]::keybd_event(${v},0,2,[UIntPtr]::Zero); Start-Sleep -Milliseconds 20`).join('; ');
    const ps = `Add-Type @"
using System; using System.Runtime.InteropServices;
public class M { [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra); }
"@; ${seq}; ${rel}`;
    const r = runPowerShell(ps);
    return r.ok ? { ok: true, key: raw } : { ok: false, error: r.error };
  }
  if (process.platform === 'darwin') {
    if (!has('cliclick')) return { ok: false, error: 'macOS 按键控制需要安装 cliclick' };
    const r = spawnSync('cliclick', ['kd:' + raw.replace(/\+/g, ' '), 'ku:' + raw.replace(/\+/g, ' ')], { encoding: 'utf-8', timeout: 10000 });
    return r.status === 0 ? { ok: true, key: raw } : { ok: false, error: String(r.stderr || '').slice(0, 300) };
  }
  if (!has('xdotool')) return { ok: false, error: 'Linux 按键控制需要安装 xdotool' };
  const r = spawnSync('xdotool', ['key', '--clearmodifiers', raw], { encoding: 'utf-8', timeout: 10000 });
  return r.status === 0 ? { ok: true, key: raw } : { ok: false, error: String(r.stderr || '').slice(0, 300) };
}

module.exports = { screenshot, mouse, typeText, pressKey, has };
