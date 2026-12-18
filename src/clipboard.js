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

module.exports = { readClipboard, parseClipboardOutput };
