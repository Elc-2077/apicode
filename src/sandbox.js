/**
 * 命令沙箱：给 run_shell / run_build / run_tests 的 shell 命令套一层隔离。
 *
 * 平台策略（按可用性自动降级）：
 *   - Linux：bwrap（bubblewrap）存在时，只读绑定 /usr /bin /lib 等系统目录，可写绑定项目根与 /tmp，
 *     共享网络默认关闭（--unshare-net）；找不到 bwrap 时退化为「软沙箱」。
 *   - macOS：sandbox-exec 存在时，用 seatbelt profile 允许读全部、写仅限项目根与临时目录。
 *   - Windows：PowerShell 可用时优先使用「AppContainer 沙箱」（win-appcontainer，文件系统级隔离）：
 *     子进程运行在 AppContainer 里，对用户目录 / 其他进程文件没有任何访问权限，只有项目根与专用临时目录被
 *     显式授予读写 ACL；默认没有网络能力（不授予 internetClient 能力 SID，config.sandboxNetwork=true 才放开）；
 *     同时放进 Job Object 限制进程数 / 单进程内存。不支持 AppContainer 或显式关闭文件系统隔离时，
 *     退化为「Job Object 沙箱」（win-job，只限制进程/内存，不做文件系统隔离）；PowerShell 不可用时退化为软沙箱。
 *
 * 软沙箱（所有平台均可通过 mode='soft' 启用）：不改变进程权限，只做环境变量清洗 + 危险命令模式检查。
 *
 * 配置：config.sandbox = 'auto'（默认）| 'on' | 'off' | 'soft'
 *   - off：不包装
 *   - soft：只做环境清洗 + 模式检查
 *   - on：必须使用系统级沙箱；不可用时拒绝执行
 *   - auto：有系统级沙箱就用，否则退化为 soft
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SECRET_ENV_RE = /(API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|COOKIE|SESSION)/i;

const DANGEROUS_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*f[a-zA-Z]*\s+(\/|~|\$HOME)(\/|\*|\s|$)/,
  /\brm\s+-rf\s+--no-preserve-root/,
  /\bmkfs(\.\w+)?\b/,
  /\bdd\s+if=.*of=\/dev\//,
  /\b(shutdown|reboot|halt|poweroff)\b/,
  /\b(format|diskpart|fdisk|parted)\b/i,
  // Windows del / rd 删除整个盘根：/s 与 /q 等开关顺序、大小写均可，目标必须是盘根（C:\、C:\*、C:\*.*）
  // 不能误伤普通路径（如 del /s C:\temp\a.txt）
  /\bdel\s+(?=(?:[^|&;]*?\s)?\/[a-z]*s[a-z]*(?:\s|$))(?:\/[a-z]+\s+)*"?[a-z]:\\(?:\*\.?\*?)?(?:"|\s|$)/i,
  /\b(?:rd|rmdir)\s+(?=(?:[^|&;]*?\s)?\/[a-z]*s[a-z]*(?:\s|$))(?:\/[a-z]+\s+)*"?[a-z]:\\(?:\*\.?\*?)?(?:"|\s|$)/i,
  /\breg\s+delete\s+HK(LM|CU)\b/i,
  /\b:\(\)\s*\{\s*:\|:&\s*\};:/,
  />\s*\/dev\/(sd|nvme|hd)[a-z]/,
  /\bchmod\s+-R\s+777\s+\/(\s|$)/,
  /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh|powershell|pwsh)\b/i
];

function isDangerousCommand(command) {
  const s = String(command || '');
  for (const re of DANGEROUS_PATTERNS) {
    if (re.test(s)) return { dangerous: true, pattern: re.source };
  }
  return { dangerous: false, pattern: '' };
}

/** 环境变量清洗：去掉密钥类变量，保留 PATH 等必要项 */
function sanitizeEnv(env) {
  const src = env || process.env;
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (SECRET_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function whichSync(bin, env) {
  const pathVar = (env || process.env).PATH || '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (e) { /* ignore */ }
    }
  }
  return null;
}

const _probeCache = new Map();

/**
 * 实际探测系统级沙箱是否可用（Linux 上 bwrap 存在但禁用 user namespace 时会失败；
 * macOS 上 sandbox-exec 也可能被策略禁用）。opts.probe 可注入替代实现（测试用）。
 */
function probeSandboxTool(kind, toolPath, opts = {}) {
  if (typeof opts.probe === 'function') {
    try { return !!opts.probe(kind, toolPath); } catch (e) { return false; }
  }
  if (process.env.APICODE_SANDBOX_NO_PROBE === '1') return true;
  const key = kind + '|' + toolPath;
  if (_probeCache.has(key)) return _probeCache.get(key);
  let ok = false;
  try {
    if (kind === 'bwrap') {
      const r = spawnSync(toolPath, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/bin/true'], { timeout: 3000, stdio: 'ignore', windowsHide: true });
      ok = r.status === 0;
    } else if (kind === 'sandbox-exec') {
      const r = spawnSync(toolPath, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { timeout: 3000, stdio: 'ignore', windowsHide: true });
      ok = r.status === 0;
    }
  } catch (e) { ok = false; }
  _probeCache.set(key, ok);
  return ok;
}

/** 探测当前平台可用的系统级沙箱工具 */
function detectSandboxTools(opts = {}) {
  const platform = opts.platform || process.platform;
  const which = opts.which || whichSync;
  const doProbe = opts.probe !== undefined || process.env.APICODE_SANDBOX_NO_PROBE !== '1';
  if (platform === 'linux') {
    const bwrap = which('bwrap');
    if (!bwrap) return { kind: 'none', path: '', platform, reason: '未找到 bwrap（可安装 bubblewrap）' };
    if (doProbe && !probeSandboxTool('bwrap', bwrap, opts)) return { kind: 'none', path: bwrap, platform, reason: 'bwrap 探测失败（可能未启用 user namespace，可设置 APICODE_SANDBOX_NO_PROBE=1 跳过探测）' };
    return { kind: 'bwrap', path: bwrap, platform };
  }
  if (platform === 'darwin') {
    const se = which('sandbox-exec') || '/usr/bin/sandbox-exec';
    let ok = !!which('sandbox-exec');
    try { ok = ok || fs.existsSync('/usr/bin/sandbox-exec'); } catch (e) { /* ignore */ }
    if (!ok) return { kind: 'none', path: '', platform, reason: '未找到 sandbox-exec' };
    if (doProbe && !probeSandboxTool('sandbox-exec', se, opts)) return { kind: 'none', path: se, platform, reason: 'sandbox-exec 探测失败（可能被系统策略禁用）' };
    return { kind: 'sandbox-exec', path: se, platform };
  }
  if (platform === 'win32') {
    const ps = which('powershell') || which('powershell.exe') || which('pwsh');
    if (!ps) return { kind: 'none', path: '', platform, reason: '未找到 PowerShell' };
    // Win10 1803+ / Win11 支持 AppContainer（userenv!CreateAppContainerProfile）；可用环境变量或 opts 强制退回 Job Object
    const noFs = opts.winFsIsolation === false || process.env.APICODE_SANDBOX_WIN_FS === '0';
    return { kind: noFs ? 'win-job' : 'win-appcontainer', path: ps, platform };
  }
  return { kind: 'none', path: '', platform, reason: '当前平台没有可用的系统级沙箱' };
}

// Windows 的沙箱包装器由 runShellAsync 单独控制准备和运行阶段。
// 直接 wrap() 的调用方不需要写入 stdin，保留旧接口。
function windowsLimits(args, opts) {
  if (Number(opts.memoryMB) > 0) args.push('-MemoryMB', String(Math.floor(Number(opts.memoryMB))));
  if (Number(opts.processLimit) > 0) args.push('-ProcessLimit', String(Math.floor(Number(opts.processLimit))));
  if (Number(opts.timeoutSec) > 0) args.push('-TimeoutSec', String(Math.floor(Number(opts.timeoutSec))));
  if (opts.handshake) args.push('-WaitForStart', '-TimeoutMs', String(Math.ceil(opts.timeoutMs)));
  return args;
}

/** 构造 Windows Job Object 沙箱的 PowerShell 参数（纯函数，便于测试） */
function winJobArgs(command, opts = {}) {
  const script = opts.scriptPath || path.join(__dirname, 'sandbox-win.ps1');
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-CommandText', String(command),
    '-WorkingDirectory', opts.cwd || opts.rootDir || process.cwd()
  ];
  return windowsLimits(args, opts);
}

/** AppContainer 名称：按项目根哈希隔离，每个项目一个独立 SID */
function appContainerName(rootDir) {
  const abs = path.resolve(rootDir || process.cwd());
  const norm = process.platform === 'win32' ? abs.toLowerCase() : abs;
  return 'apicode.sandbox.' + crypto.createHash('sha1').update(norm).digest('hex').slice(0, 10);
}

// Electron 扩展宿主的 execPath 指向 Code.exe。它不属于命令所需的 Node 运行时。
function windowsNodeDir(exe = process.execPath, electron = process.versions.electron) {
  return exe && !electron && /^node\.exe$/i.test(path.win32.basename(exe)) ? path.win32.dirname(exe) : '';
}

function realDirectory(dir) {
  try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); }
}

function protectedWindowsRoot(dir) {
  const root = realDirectory(dir).toLowerCase();
  if (root === path.parse(root).root) return true;
  const ancestors = [os.homedir(), os.tmpdir(), process.env.USERPROFILE, process.env.APPDATA,
    process.env.LOCALAPPDATA, process.env.ProgramData, process.env.PUBLIC, process.env.SystemRoot,
    process.env.ProgramFiles, process.env['ProgramFiles(x86)'], path.dirname(process.execPath)];
  return ancestors.filter(Boolean).some(p => {
    const target = realDirectory(p).toLowerCase();
    return target === root || target.startsWith(root + path.sep);
  });
}

/** 构造 Windows AppContainer（文件系统级隔离）沙箱的 PowerShell 参数（纯函数，便于测试） */
function winAppContainerArgs(command, opts = {}) {
  const script = opts.scriptPath || path.join(__dirname, 'sandbox-appcontainer.ps1');
  const root = path.resolve(opts.rootDir || opts.cwd || process.cwd());
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-CommandText', String(command),
    '-WorkingDirectory', opts.cwd || root,
    '-ProjectRoot', root,
    '-Name', opts.name || appContainerName(root)
  ];
  if (opts.allowNetwork === true) args.push('-AllowNetwork');
  if (protectedWindowsRoot(root)) args.push('-NoProjectGrant');
  const nodeDir = opts.nodeDir !== undefined ? opts.nodeDir : windowsNodeDir();
  if (nodeDir) args.push('-NodeDir', nodeDir);
  if (opts.tempDir) args.push('-TempDir', opts.tempDir);
  return windowsLimits(args, opts);
}

/** 生成 macOS seatbelt profile：读不限，写仅限项目根与临时目录；默认禁止网络（allowNetwork=true 放开） */
function seatbeltProfile(rootDir, opts = {}) {
  const root = String(rootDir || process.cwd()).replace(/\\/g, '/').replace(/"/g, '\\"');
  const tmp = String(opts.tmpDir || os.tmpdir() || '/tmp').replace(/\\/g, '/').replace(/"/g, '\\"');
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (subpath "/private/tmp") (subpath "/tmp") (subpath "/private/var/folders") (literal "/dev/null") (literal "/dev/dtracehelper"))',
    `(allow file-write* (subpath "${root}"))`
  ];
  if (tmp && tmp !== '/tmp' && tmp !== '/private/tmp' && !tmp.startsWith('/private/var/folders')) lines.push(`(allow file-write* (subpath "${tmp}"))`);
  if (opts.allowNetwork !== true) lines.push('(deny network*)');
  return lines.join(' ');
}

/** 构造 bwrap 参数（纯函数，便于测试）：只读根文件系统 + 项目根 / 临时目录可写 + 独立 IPC/UTS/PID，默认无网络 */
function bwrapArgs(command, opts = {}) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const tmpDir = opts.tmpDir || os.tmpdir();
  const args = ['--die-with-parent', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-ipc', '--unshare-uts', '--unshare-pid'];
  // 只读根之上，把项目根与临时目录重新绑定为可写
  args.push('--bind', rootDir, rootDir);
  args.push('--bind', tmpDir, tmpDir);
  if (opts.allowNetwork !== true) args.push('--unshare-net');
  args.push('--chdir', opts.cwd || rootDir);
  args.push('--', '/bin/sh', '-c', String(command));
  return args;
}

/**
 * 决定本次命令的沙箱包装方式。
 * @param {{mode?:string, rootDir?:string, platform?:string, which?:Function, hasBwrap?:boolean, hasSandboxExec?:boolean}} opts
 * @returns {{mode:string, kind:'bwrap'|'sandbox-exec'|'soft'|'none', wrap:(command:string, cwd?:string)=>{command:string, args:string[]|null, shell:boolean, env:object}, reason:string}}
 */
function createSandbox(opts = {}) {
  const mode = String(opts.mode || 'auto').toLowerCase();
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const platform = opts.platform || process.platform;
  let kind = 'none';
  if (mode !== 'off') {
    if (mode === 'soft') kind = 'soft';
    else {
      const det = (opts.hasBwrap !== undefined || opts.hasSandboxExec !== undefined || opts.hasWinJob !== undefined || opts.hasWinAppContainer !== undefined)
        ? { kind: (opts.hasBwrap && platform === 'linux') ? 'bwrap' : (opts.hasSandboxExec && platform === 'darwin') ? 'sandbox-exec' : ((opts.hasWinAppContainer && platform === 'win32') ? 'win-appcontainer' : ((opts.hasWinJob && platform === 'win32') ? 'win-job' : 'none')), path: '', reason: '' }
        : detectSandboxTools({ platform, which: opts.which, probe: opts.probe, winFsIsolation: opts.winFsIsolation });
      if (det.kind !== 'none') kind = det.kind;
      else if (mode === 'on') return { mode, kind: 'none', reason: '当前平台没有可用的系统级沙箱（bwrap / sandbox-exec / PowerShell AppContainer）' + (det.reason ? '：' + det.reason : '') + '，sandbox=on 拒绝执行', wrap: (c) => ({ command: c, args: null, shell: true, env: process.env, refused: true }) };
      else kind = 'soft';
    }
  }
  const baseEnv = opts.env || process.env;
  const env = kind === 'none' ? baseEnv : sanitizeEnv(baseEnv);
  return {
    mode,
    kind,
    reason: kind === 'none' ? '沙箱已关闭' : kind === 'soft' ? '使用软沙箱（环境变量清洗 + 危险命令模式检查）' : '使用系统级沙箱 ' + kind + (kind === 'win-job' ? '（Job Object：进程数/内存限制 + 进程树终止）' : kind === 'win-appcontainer' ? '（AppContainer：文件系统白名单' + (opts.allowNetwork === true ? '，允许网络' : '，无网络') + ' + Job Object 限制）' : ''),
    wrap(command, cwd, run = {}) {
      const cmd = String(command);
      const work = cwd || rootDir;
      if (kind === 'bwrap') {
        const args = bwrapArgs(cmd, { rootDir, cwd: work, allowNetwork: opts.allowNetwork === true, tmpDir: opts.tmpDir });
        const exe = (opts.bwrapPath || 'bwrap');
        return { command: exe, args, shell: false, env, sandboxed: true };
      }
      if (kind === 'sandbox-exec') {
        const profile = seatbeltProfile(rootDir, { allowNetwork: opts.allowNetwork === true, tmpDir: opts.tmpDir });
        return { command: opts.sandboxExecPath || '/usr/bin/sandbox-exec', args: ['-p', profile, '/bin/sh', '-c', cmd], shell: false, env, sandboxed: true };
      }
      const handshake = run.handshake === true && Number(run.timeoutMs) > 0;
      const limits = { memoryMB: opts.memoryMB, processLimit: opts.processLimit,
        timeoutSec: opts.timeoutSec, handshake, timeoutMs: run.timeoutMs };
      if (kind === 'win-appcontainer') {
        const args = winAppContainerArgs(cmd, {
          cwd: work, rootDir, scriptPath: opts.winAppContainerScript,
          allowNetwork: opts.allowNetwork === true, nodeDir: opts.nodeDir, tempDir: opts.tempDir,
          ...limits
        });
        return { command: opts.powershellPath || 'powershell.exe', args, shell: false, env, sandboxed: true, handshake };
      }
      if (kind === 'win-job') {
        const args = winJobArgs(cmd, {
          cwd: work, scriptPath: opts.winSandboxScript,
          ...limits
        });
        return { command: opts.powershellPath || 'powershell.exe', args, shell: false, env, sandboxed: true, handshake };
      }
      // soft / none：仍是 shell 字符串
      return { command: cmd, args: null, shell: true, env, sandboxed: false };
    }
  };
}

module.exports = { windowsNodeDir, protectedWindowsRoot, createSandbox, bwrapArgs, seatbeltProfile, winJobArgs, winAppContainerArgs, appContainerName, sanitizeEnv, isDangerousCommand, detectSandboxTools, probeSandboxTool, SECRET_ENV_RE, DANGEROUS_PATTERNS };
