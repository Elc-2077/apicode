param(
  [Parameter(Mandatory=$true)][string]$CommandText,
  [string]$WorkingDirectory = (Get-Location).Path,
  [string]$ProjectRoot = '',
  [string]$Name = 'apicode.sandbox',
  [string]$TempDir = '',
  [switch]$AllowNetwork,
  [int]$MemoryMB = 0,
  [int]$ProcessLimit = 0,
  [int]$TimeoutSec = 0,
  [int]$TimeoutMs = 0,
  [switch]$WaitForStart,
  [switch]$NoProjectGrant,
  [string]$NodeDir = ''
)

# Windows 文件系统级沙箱：AppContainer（零依赖，Win10 1803+ / Win11）
#
#   - 子进程运行在 AppContainer 里：默认对用户目录 / 其他进程文件没有任何访问权限，
#     只有显式授予该 AppContainer SID 的目录（项目根 + 专用临时目录）可读写；
#   - 默认没有网络能力（不授予 internetClient 能力 SID）；-AllowNetwork 时才放开；
#   - 同时放进 Job Object：进程数 / 单进程内存上限，关闭即杀掉整棵进程树；
#   - 环境变量继承上层 createSandbox 清洗后的结果（密钥类变量已被剔除）。
#
# 由 src/sandbox.js 以 powershell -File 调用，stdout/stderr 原样透传（UTF-8），退出码同子进程。

$ErrorActionPreference = 'Stop'

if (-not $ProjectRoot) { $ProjectRoot = $WorkingDirectory }

$typeCode = @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.IO;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class ApicodeAppContainer {
  [StructLayout(LayoutKind.Sequential)] public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags;
    public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;
    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
  [StructLayout(LayoutKind.Sequential)] public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)] public struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid; public IntPtr Capabilities; public uint CapabilityCount; public uint Reserved; }

  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS {
    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name, string displayName, string description, IntPtr capabilities, uint count, out IntPtr sid);
  [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr str);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool CreateWellKnownSid(int wellKnownSidType, IntPtr domainSid, IntPtr sid, ref int cbSid);
  [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr LocalFree(IntPtr h);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CreatePipe(out IntPtr r, out IntPtr w, ref SECURITY_ATTRIBUTES sa, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr h, int mask, int flags);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr retSize);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint len);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);

  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern uint GetFinalPathNameByHandleW(IntPtr file, StringBuilder path, uint length, uint flags);

  // 授权前解析目录联接和短文件名。
  public static string DirectoryPath(string path) {
    SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
    IntPtr h = CreateFileW(path, 0, 7, ref sa, 3, 0x02000000, IntPtr.Zero);
    if (h == new IntPtr(-1)) throw new Exception("Cannot open directory: " + Marshal.GetLastWin32Error());
    try {
      StringBuilder buf = new StringBuilder(32768);
      uint n = GetFinalPathNameByHandleW(h, buf, (uint)buf.Capacity, 0);
      if (n == 0 || n >= buf.Capacity) throw new Exception("Cannot resolve directory");
      string p = buf.ToString();
      if (!p.StartsWith(@"\\?\") || p.StartsWith(@"\\?\UNC\")) throw new Exception("Expected a local path");
      return p.Substring(4);
    } finally { CloseHandle(h); }
  }

  // 创建（或复用）AppContainer 配置文件，返回 SID 字符串
  public static string EnsureProfile(string name) {
    IntPtr sid;
    int hr = CreateAppContainerProfile(name, name, "apicode sandbox", IntPtr.Zero, 0, out sid);
    if (hr != 0) {
      hr = DeriveAppContainerSidFromAppContainerName(name, out sid);
      if (hr != 0) throw new Exception("CreateAppContainerProfile/Derive failed: 0x" + hr.ToString("X8"));
    }
    IntPtr str;
    if (!ConvertSidToStringSidW(sid, out str)) throw new Exception("ConvertSidToStringSidW failed: " + Marshal.GetLastWin32Error());
    try { return Marshal.PtrToStringUni(str); } finally { LocalFree(str); }
  }

  static IntPtr InternetClientSid() {
    int size = 68; // SECURITY_MAX_SID_SIZE
    IntPtr buf = Marshal.AllocHGlobal(size);
    if (!CreateWellKnownSid(1, IntPtr.Zero, buf, ref size)) { Marshal.FreeHGlobal(buf); return IntPtr.Zero; } // WinCapabilityInternetClientSid
    return buf;
  }

  static IntPtr MakeJob(int memoryMB, int processLimit) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject failed");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = 0x2000; // KILL_ON_JOB_CLOSE
    if (processLimit > 0) { info.BasicLimitInformation.LimitFlags |= 0x0008; info.BasicLimitInformation.ActiveProcessLimit = (uint)processLimit; }
    if (memoryMB > 0) { info.BasicLimitInformation.LimitFlags |= 0x0100; info.ProcessMemoryLimit = (UIntPtr)((ulong)memoryMB * 1024UL * 1024UL); }
    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr ptr = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, ptr, false);
      if (!SetInformationJobObject(job, 9, ptr, (uint)size)) { CloseHandle(job); throw new Exception("SetInformationJobObject failed: " + Marshal.GetLastWin32Error()); }
    } finally { Marshal.FreeHGlobal(ptr); }
    return job;
  }

  static string Decode(byte[] b) {
    // 优先按 UTF-8 严格解码（Node 等现代工具输出）；失败则按系统 ANSI 代码页（中文 Windows 下是 GBK，cmd 内建命令输出）
    try { return new UTF8Encoding(false, true).GetString(b); }
    catch { return Encoding.Default.GetString(b); }
  }

  static string ReadAll(IntPtr h) {
    using (FileStream fs = new FileStream(new SafeFileHandle(h, true), FileAccess.Read)) {
      using (MemoryStream ms = new MemoryStream()) { fs.CopyTo(ms); return Decode(ms.ToArray()); }
    }
  }

  static void WriteBytes(Stream s, string text) {
    if (string.IsNullOrEmpty(text)) return;
    byte[] b = Encoding.UTF8.GetBytes(text);
    s.Write(b, 0, b.Length);
    s.Flush();
  }

  public static int Run(string app, string commandText, string cwd, string sidString, bool allowNetwork, int memoryMB, int processLimit, int timeoutMs, bool waitForStart) {
    // 1) SID
    IntPtr sid;
    if (!ConvertStringSidToSidW(sidString, out sid)) throw new Exception("ConvertStringSidToSidW failed: " + Marshal.GetLastWin32Error());

    // 2) 能力（默认无 → 无网络）
    IntPtr capSid = IntPtr.Zero;
    IntPtr capArray = IntPtr.Zero;
    if (allowNetwork) {
      capSid = InternetClientSid();
      if (capSid != IntPtr.Zero) {
        SID_AND_ATTRIBUTES sa = new SID_AND_ATTRIBUTES();
        sa.Sid = capSid; sa.Attributes = 0x4; // SE_GROUP_ENABLED
        capArray = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES)));
        Marshal.StructureToPtr(sa, capArray, false);
      }
    }

    // 3) 管道
    SECURITY_ATTRIBUTES saPipe = new SECURITY_ATTRIBUTES();
    saPipe.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
    saPipe.bInheritHandle = true;
    IntPtr outR, outW, errR, errW, inR, inW;
    if (!CreatePipe(out outR, out outW, ref saPipe, 0)) throw new Exception("CreatePipe(stdout) failed");
    if (!CreatePipe(out errR, out errW, ref saPipe, 0)) throw new Exception("CreatePipe(stderr) failed");
    if (!CreatePipe(out inR, out inW, ref saPipe, 0)) throw new Exception("CreatePipe(stdin) failed");
    SetHandleInformation(outR, 1, 0); SetHandleInformation(errR, 1, 0); SetHandleInformation(inW, 1, 0);

    // 4) 属性列表：SECURITY_CAPABILITIES（AppContainer）
    IntPtr attrSize = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
    IntPtr attrList = Marshal.AllocHGlobal(attrSize);
    if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize)) throw new Exception("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
    SECURITY_CAPABILITIES sc = new SECURITY_CAPABILITIES();
    sc.AppContainerSid = sid;
    sc.Capabilities = capArray;
    sc.CapabilityCount = (capArray == IntPtr.Zero) ? 0u : 1u;
    IntPtr scPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
    Marshal.StructureToPtr(sc, scPtr, false);
    if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)0x00020009, scPtr, (IntPtr)Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)), IntPtr.Zero, IntPtr.Zero))
      throw new Exception("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());

    STARTUPINFOEX si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
    si.StartupInfo.dwFlags = 0x00000100; // STARTF_USESTDHANDLES
    si.StartupInfo.hStdInput = inR;
    si.StartupInfo.hStdOutput = outW;
    si.StartupInfo.hStdError = errW;
    si.lpAttributeList = attrList;

    IntPtr job = MakeJob(memoryMB, processLimit);
    StringBuilder cmd = new StringBuilder();
    cmd.Append("\"").Append(app).Append("\" /d /s /c \"").Append(commandText).Append("\"");
    PROCESS_INFORMATION pi;
    uint flags = 0x00080000 | 0x08000000 | 0x00000400 | 0x00000004; // EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED
    bool ok = CreateProcessW(app, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, cwd, ref si, out pi);
    int lastErr = Marshal.GetLastWin32Error();
    // 父进程关闭子端句柄（无论成功与否）
    CloseHandle(outW); CloseHandle(errW); CloseHandle(inR);
    if (!ok) {
      CloseHandle(outR); CloseHandle(errR); CloseHandle(inW);
      if (job != IntPtr.Zero) CloseHandle(job);
      throw new Exception("CreateProcessW(AppContainer) failed: " + lastErr);
    }
    // 父进程完成运行记录后才放行。未收到 go 就退出时，挂起的命令不会执行。
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
      int error = Marshal.GetLastWin32Error();
      TerminateProcess(pi.hProcess, 1);
      throw new Exception("AssignProcessToJobObject failed: " + error);
    }
    if (waitForStart) {
      WriteBytes(Console.OpenStandardError(), "APICODE_READY\n");
      if (Console.ReadLine() != "go") { TerminateJobObject(job, 1); return 125; }
    }
    if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
      TerminateJobObject(job, 1);
      throw new Exception("ResumeThread failed");
    }
    CloseHandle(pi.hThread);
    CloseHandle(inW);

    Task<string> outTask = Task.Run(delegate { return ReadAll(outR); });
    Task<string> errTask = Task.Run(delegate { return ReadAll(errR); });

    uint waitMs = (timeoutMs > 0) ? (uint)timeoutMs : 0xFFFFFFFF;
    uint w = WaitForSingleObject(pi.hProcess, waitMs);
    bool timedOut = (w == 0x00000102); // WAIT_TIMEOUT
    if (timedOut) {
      if (job != IntPtr.Zero) TerminateJobObject(job, 1);
      try { WaitForSingleObject(pi.hProcess, 2000); } catch {}
    }
    uint code = 0;
    if (!timedOut && (w != 0 || !GetExitCodeProcess(pi.hProcess, out code)))
      throw new Exception("Cannot read command exit status");
    CloseHandle(pi.hProcess);
    if (job != IntPtr.Zero) { TerminateJobObject(job, 1); CloseHandle(job); }

    string outText = "";
    string errText = "";
    try { outText = outTask.Result; } catch {}
    try { errText = errTask.Result; } catch {}

    Stream so = Console.OpenStandardOutput();
    Stream se = Console.OpenStandardError();
    if (waitForStart) WriteBytes(se, timedOut ? "APICODE_TIMEOUT\n" : "APICODE_EXIT\n");
    WriteBytes(so, outText);
    WriteBytes(se, errText);
    if (!waitForStart && timedOut) WriteBytes(se, "\napicode 沙箱：命令超时，已终止整个进程树\n");

    // 清理
    DeleteProcThreadAttributeList(attrList);
    Marshal.FreeHGlobal(attrList); Marshal.FreeHGlobal(scPtr);
    if (capArray != IntPtr.Zero) Marshal.FreeHGlobal(capArray);
    if (capSid != IntPtr.Zero) Marshal.FreeHGlobal(capSid);
    try { FreeSid(sid); } catch {}
    return timedOut ? 124 : (int)code;
  }

  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool ConvertStringSidToSidW(string str, out IntPtr sid);
}
"@

Add-Type -TypeDefinition $typeCode -Language CSharp

# 不向用户主目录、系统目录、运行时和编辑器安装目录传播权限。
function Test-ProtectedRoot([string]$dir) {
  if ($dir -eq [IO.Path]::GetPathRoot($dir)) { return $true }
  $prefix = $dir.TrimEnd('\') + '\'
  $profileDir = [Environment]::GetFolderPath('UserProfile')
  foreach ($path in @($profileDir, $env:USERPROFILE, $env:APPDATA, $env:LOCALAPPDATA, $env:PUBLIC,
      $env:ProgramData, [IO.Path]::GetTempPath(), $NodeDir, (Join-Path $env:LOCALAPPDATA 'Programs'))) {
    if ($path -and [IO.Directory]::Exists($path)) {
      $p = [ApicodeAppContainer]::DirectoryPath($path)
      if ($p -eq $dir -or $p.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
  }
  foreach ($path in @($env:SystemRoot, $env:ProgramFiles, $env:ProgramW6432, ${env:ProgramFiles(x86)})) {
    if ($path -and ($dir -eq $path -or $dir.StartsWith(($path + '\'), [StringComparison]::OrdinalIgnoreCase))) { return $true }
  }
  for ($p = [IO.DirectoryInfo]::new($dir); $p; $p = $p.Parent) {
    if ([IO.File]::Exists((Join-Path $p.FullName 'Code.exe'))) { return $true }
  }
  return $false
}

$root = [ApicodeAppContainer]::DirectoryPath($ProjectRoot)
$limited = $NoProjectGrant -or (Test-ProtectedRoot $root)
# 老 SID 可能已被授予主目录或编辑器的权限，不能复用。
if ($limited) { $Name += '.limited' } else { $Name += '.project' }
if (-not $TempDir) {
  $safe = ($Name -replace '[^A-Za-z0-9._-]', '_')
  $TempDir = Join-Path ([IO.Path]::GetTempPath()) ("apicode-ac-" + $safe)
}
[void][IO.Directory]::CreateDirectory($TempDir)
$resolvedTemp = [ApicodeAppContainer]::DirectoryPath($TempDir)
if ($resolvedTemp -ne [IO.Path]::GetFullPath($TempDir).TrimEnd('\') -or (Test-ProtectedRoot $resolvedTemp)) {
  throw 'Unsafe AppContainer temporary directory'
}
$TempDir = $resolvedTemp

# 用实际 ACL 判断是否需要授权，避免重复触发子树权限传播。
function Grant-Access([string]$path, [bool]$directory) {
  $rights = [Security.AccessControl.FileSystemRights]::ReadAndExecute
  if ($directory) { $rights = [Security.AccessControl.FileSystemRights]::Modify }
  $item = if ($directory) { [IO.DirectoryInfo]::new($path) } else { [IO.FileInfo]::new($path) }
  $acl = if ($PSVersionTable.PSVersion.Major -ge 6) { [IO.FileSystemAclExtensions]::GetAccessControl($item) } else { $item.GetAccessControl() }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -ne 'Allow' -or ($rule.FileSystemRights -band $rights) -ne $rights) { continue }
    if (([int]$rule.PropagationFlags -band 2) -ne 0) { continue }
    if ($directory) {
      if ($rule.IdentityReference.Value -eq $sid -and [int]$rule.InheritanceFlags -eq 3 -and [int]$rule.PropagationFlags -eq 0) { return }
    } elseif ($rule.IdentityReference.Value -in @($sid, 'S-1-15-2-1')) { return }
  }
  $perm = if ($directory) { '(OI)(CI)M' } else { 'RX' }
  $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
  & $icacls $path /grant ('*' + $sid + ':' + $perm) /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'AppContainer permission setup failed' }
}

$aclMutex = New-Object System.Threading.Mutex -ArgumentList $false, 'apicode-appcontainer-acl-setup'
$aclLocked = $false
try {
  try { $aclLocked = $aclMutex.WaitOne(8000) } catch [System.Threading.AbandonedMutexException] { $aclLocked = $true }
  if (-not $aclLocked) { throw 'AppContainer setup busy' }
  $sid = [ApicodeAppContainer]::EnsureProfile($Name)
  if (-not $limited) { Grant-Access $root $true }
  Grant-Access $TempDir $true
  if ($NodeDir) {
    $nodeExe = Join-Path $NodeDir 'node.exe'
    if ([IO.File]::Exists($nodeExe) -and -not ([IO.File]::GetAttributes($nodeExe) -band [IO.FileAttributes]::ReparsePoint)) {
      Grant-Access $nodeExe $false
      if (($env:PATH -split ';') -notcontains $NodeDir) { $env:PATH = "$NodeDir;$env:PATH" }
    }
  }
} finally {
  if ($aclLocked) { $aclMutex.ReleaseMutex() }
  $aclMutex.Dispose()
}

$env:TEMP = $TempDir
$env:TMP = $TempDir

$app = $env:ComSpec
if (-not $app) { $app = 'cmd.exe' }
$allowNet = $false
if ($AllowNetwork) { $allowNet = $true }

# 统一输出为 UTF-8，避免中文 Windows 下 GBK 输出在 Node 端乱码
if ($TimeoutSec -gt 0 -and ($TimeoutMs -le 0 -or $TimeoutSec * 1000 -lt $TimeoutMs)) { $TimeoutMs = $TimeoutSec * 1000 }
$code = [ApicodeAppContainer]::Run($app, $CommandText, (Resolve-Path -LiteralPath $WorkingDirectory).Path, $sid, $allowNet, $MemoryMB, $ProcessLimit, $TimeoutMs, [bool]$WaitForStart)
exit $code
