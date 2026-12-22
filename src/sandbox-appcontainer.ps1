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
if (-not $TempDir) {
  $safe = ($Name -replace '[^A-Za-z0-9._-]', '_')
  $TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("apicode-ac-" + $safe)
}
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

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
    if (memoryMB <= 0 && processLimit <= 0) return IntPtr.Zero;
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

  public static int Run(string app, string commandText, string cwd, string sidString, bool allowNetwork, int memoryMB, int processLimit, int timeoutSec) {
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
    if (job != IntPtr.Zero) AssignProcessToJobObject(job, pi.hProcess);
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    CloseHandle(inW);

    Task<string> outTask = Task.Run(delegate { return ReadAll(outR); });
    Task<string> errTask = Task.Run(delegate { return ReadAll(errR); });

    uint waitMs = (timeoutSec > 0) ? (uint)(timeoutSec * 1000) : 0xFFFFFFFF;
    uint w = WaitForSingleObject(pi.hProcess, waitMs);
    bool timedOut = (w == 0x00000102); // WAIT_TIMEOUT
    if (timedOut) {
      if (job != IntPtr.Zero) TerminateJobObject(job, 1);
      try { WaitForSingleObject(pi.hProcess, 2000); } catch {}
    }
    uint code = 0;
    GetExitCodeProcess(pi.hProcess, out code);
    CloseHandle(pi.hProcess);
    if (job != IntPtr.Zero) { TerminateJobObject(job, 1); CloseHandle(job); }

    string outText = "";
    string errText = "";
    try { outText = outTask.Result; } catch {}
    try { errText = errTask.Result; } catch {}

    Stream so = Console.OpenStandardOutput();
    Stream se = Console.OpenStandardError();
    WriteBytes(so, outText);
    if (timedOut) WriteBytes(se, errText + "\napicode 沙箱：命令超时（" + timeoutSec + "s），已终止整个进程树\n");
    else WriteBytes(se, errText);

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

# ── 跨进程互斥：多个沙箱同时初始化时，icacls /grant 是读-改-写，并发会互相覆盖 ACE，
#    导致某个 AppContainer SID 丢失授权（沙箱内启动 node 报“拒绝访问”）。用命名 Mutex 串行化。
$aclMutex = New-Object System.Threading.Mutex -ArgumentList $false, 'apicode-appcontainer-acl-setup'
$aclLocked = $false
try {
  try { $aclLocked = $aclMutex.WaitOne(120000) } catch [System.Threading.AbandonedMutexException] { $aclLocked = $true }

  $sid = [ApicodeAppContainer]::EnsureProfile($Name)

  # ── ACL：只把项目根 + 专用临时目录授予该 AppContainer SID ──
  $root = (Resolve-Path -LiteralPath $ProjectRoot).Path
  $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'

  function Grant-Icacls([string]$path, [string]$perm) {
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
      try {
        & $icacls $path /grant "*${sid}:${perm}" /Q /C *> $null
        if ($LASTEXITCODE -eq 0) { return $true }
      } catch { }
    }
    return $false
  }

  # 1) 项目根（含子目录 / 文件继承）：读 + 写
  Grant-Icacls $root '(OI)(CI)M' | Out-Null
  # 2) 临时目录：读 + 写
  Grant-Icacls $TempDir '(OI)(CI)M' | Out-Null
  # 3) 祖先目录不授予任何权限：AppContainer 令牌带 SeChangeNotifyPrivilege（绕过遍历检查），
  #    只要目标目录本身授权即可；这样不会触碰用户主目录等大目录的 ACL（否则一次授权要几十秒）。

  # 4) 系统目录（System32 / Program Files）默认已对 ALL APPLICATION PACKAGES 可读可执行，无需授权。
  #    若 node 安装在用户目录下（如 nvm），由上层 Node 进程通过 -NodeDir 传入，补授予只读 + 执行。
  if ($NodeDir -and (Test-Path -LiteralPath $NodeDir)) {
    $nd = (Resolve-Path -LiteralPath $NodeDir).Path
    Grant-Icacls $nd '(OI)(CI)RX' | Out-Null
    # 确保 node 目录在 PATH 中，沙箱内直接调用 node 也能找到（CI runner 的 PATH 可能未包含）
    if ($env:PATH -notlike "*$nd*") { $env:PATH = "$nd;$env:PATH" }
  }
} finally {
  if ($aclLocked) { try { $aclMutex.ReleaseMutex() } catch { } }
  $aclMutex.Dispose()
}

$env:TEMP = $TempDir
$env:TMP = $TempDir

$app = $env:ComSpec
if (-not $app) { $app = 'cmd.exe' }
$allowNet = $false
if ($AllowNetwork) { $allowNet = $true }

# 统一输出为 UTF-8，避免中文 Windows 下 GBK 输出在 Node 端乱码
$code = [ApicodeAppContainer]::Run($app, $CommandText, (Resolve-Path -LiteralPath $WorkingDirectory).Path, $sid, $allowNet, $MemoryMB, $ProcessLimit, $TimeoutSec)
exit $code
