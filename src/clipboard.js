/**
 * Windows 剪贴板读取：让「管理员权限的终端」也能像拖拽一样挂入文件。
 *
 * 背景：Windows 的 UIPI 会阻止普通权限的资源管理器向管理员权限的终端拖放文件，
 * 终端层收不到任何数据，程序无法接管拖拽本身；但剪贴板不受这个限制。
 * 在资源管理器里 Ctrl+C 复制文件（或右键「复制为路径」）后，Ctrl+V / `/attach`
 * 即可读取剪贴板里的文件列表并插入路径。
 *
 * 实现：powershell.exe + System.Windows.Forms.Clipboard（STA），输出 UTF-8。
 * 非 Windows 平台直接返回 unsupported。
 */

const { spawnSync } = require('child_process');

const PS_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Windows.Forms',
  'try {',
  '  $files = [System.Windows.Forms.Clipboard]::GetFileDropList()',
  '  if ($files -and $files.Count -gt 0) {',
  "    Write-Output 'FILES'",
  '    foreach ($f in $files) { if ($f) { Write-Output $f } }',
  '  } else {',
  '    $t = [System.Windows.Forms.Clipboard]::GetText()',
  "    if ($t) { Write-Output 'TEXT'; Write-Output $t }",
  '  }',
  "} catch { Write-Output 'ERROR'; Write-Output $_.Exception.Message }"
].join('; ');

/**
 * 解析 powershell 输出（纯函数，便于单测）。
 * @param {string} stdout
 * @returns {{type:'files', files:string[]}|{type:'text', text:string}|{type:'empty'}|{type:'error', message:string}}
 */
function parseClipboardOutput(stdout) {
  const raw = String(stdout == null ? '' : stdout).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const nl = raw.indexOf('\n');
  const head = (nl >= 0 ? raw.slice(0, nl) : raw).trim();
  const rest = nl >= 0 ? raw.slice(nl + 1) : '';
  if (head === 'FILES') {
    const files = rest.split('\n').map(s => s.trim()).filter(Boolean);
    return files.length ? { type: 'files', files } : { type: 'empty' };
  }
  if (head === 'TEXT') {
    const text = rest.replace(/\n+$/, '');
    return text ? { type: 'text', text } : { type: 'empty' };
  }
  if (head === 'ERROR') return { type: 'error', message: rest.trim() || '读取剪贴板失败' };
  return { type: 'empty' };
}

/** 读取系统剪贴板：优先文件列表（CF_HDROP），其次文本 */
function readClipboard(opts = {}) {
  if (process.platform !== 'win32') return { type: 'unsupported' };
  const timeout = opts.timeout > 0 ? opts.timeout : 4000;
  let r;
  try {
    r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', PS_SCRIPT], {
      encoding: 'utf8',
      timeout,
      windowsHide: true
    });
  } catch (e) {
    return { type: 'error', message: e && e.message ? e.message : String(e) };
  }
  if (r.error) return { type: 'error', message: r.error.message || String(r.error) };
  if (r.status !== 0 && !r.stdout) {
    const err = String(r.stderr || '').trim().split('\n')[0];
    return { type: 'error', message: err || ('powershell 退出码 ' + r.status) };
  }
  return parseClipboardOutput(r.stdout);
}

const IMAGE_PS_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  'try {',
  '  $img = [System.Windows.Forms.Clipboard]::GetImage()',
  '  if ($img -ne $null) {',
  "    $p = Join-Path $env:TEMP ('apicode-clip-' + [guid]::NewGuid().ToString('N') + '.png')",
  '    $img.Save($p, [System.Drawing.Imaging.ImageFormat]::Png)',
  "    Write-Output 'IMAGE'; Write-Output $p",
  "  } else { Write-Output 'EMPTY' }",
  "} catch { Write-Output 'ERROR'; Write-Output $_.Exception.Message }"
].join('; ');

/**
 * 解析剪贴板图片脚本输出（纯函数，便于单测）。
 * @returns {{type:'image', file:string}|{type:'empty'}|{type:'error', message:string}}
 */
function parseClipboardImageOutput(stdout) {
  const raw = String(stdout == null ? '' : stdout).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const nl = raw.indexOf('\n');
  const head = (nl >= 0 ? raw.slice(0, nl) : raw).trim();
  const rest = nl >= 0 ? raw.slice(nl + 1).trim() : '';
  if (head === 'IMAGE' && rest) return { type: 'image', file: rest.split('\n')[0].trim() };
  if (head === 'ERROR') return { type: 'error', message: rest || '读取剪贴板图片失败' };
  return { type: 'empty' };
}

/**
 * 读取剪贴板中的图片（截图粘贴）：保存为临时 PNG，返回路径与 base64。
 * 仅 Windows 支持；非 Windows 返回 unsupported。
 */
function readClipboardImage(opts = {}) {
  if (process.platform !== 'win32') return { type: 'unsupported' };
  const timeout = opts.timeout > 0 ? opts.timeout : 6000;
  let r;
  try {
    r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', IMAGE_PS_SCRIPT], { encoding: 'utf8', timeout, windowsHide: true });
  } catch (e) {
    return { type: 'error', message: e && e.message ? e.message : String(e) };
  }
  if (r.error) return { type: 'error', message: r.error.message || String(r.error) };
  if (r.status !== 0 && !r.stdout) {
    const err = String(r.stderr || '').trim().split('\n')[0];
    return { type: 'error', message: err || ('powershell 退出码 ' + r.status) };
  }
  const parsed = parseClipboardImageOutput(r.stdout);
  if (parsed.type !== 'image') return parsed;
  try {
    const fs = require('fs');
    const data = fs.readFileSync(parsed.file);
    return { type: 'image', file: parsed.file, mime: 'image/png', bytes: data.length, data: data.toString('base64') };
  } catch (e) {
    return { type: 'error', message: '读取剪贴板图片文件失败: ' + e.message };
  }
}

module.exports = { readClipboard, parseClipboardOutput, readClipboardImage, parseClipboardImageOutput };
