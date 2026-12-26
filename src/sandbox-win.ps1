param(
  [Parameter(Mandatory=$true)][string]$CommandText,
  [string]$WorkingDirectory = (Get-Location).Path,
  [int]$MemoryMB = 0,
  [int]$ProcessLimit = 0,
  [int]$TimeoutSec = 0,
  [int]$TimeoutMs = 0,
  [switch]$WaitForStart
)

# Windows 系统级沙箱（零依赖）：把子进程放进 Job Object
#   - 进程数上限（ActiveProcessLimit）
#   - 单进程内存上限（ProcessMemoryLimit）
#   - 关闭 Job 即杀掉整棵进程树（KILL_ON_JOB_CLOSE）
# 再配合上层 createSandbox 的环境变量清洗与危险命令检查。

$ErrorActionPreference = 'Stop'

$typeCode = @"
using System;
using System.Runtime.InteropServices;

public static class ApicodeJob {
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr hObject);

  public static IntPtr Create(int memoryMB, int processLimit) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject failed");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = 0x2000; // KILL_ON_JOB_CLOSE
    if (processLimit > 0) {
      info.BasicLimitInformation.LimitFlags |= 0x0008; // ACTIVE_PROCESS
      info.BasicLimitInformation.ActiveProcessLimit = (uint)processLimit;
    }
    if (memoryMB > 0) {
      info.BasicLimitInformation.LimitFlags |= 0x0100; // PROCESS_MEMORY
      info.ProcessMemoryLimit = (UIntPtr)((ulong)memoryMB * 1024UL * 1024UL);
    }
    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr ptr = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, ptr, false);
      if (!SetInformationJobObject(job, 9, ptr, (uint)size)) {
        CloseHandle(job);
        throw new Exception("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
      }
    } finally { Marshal.FreeHGlobal(ptr); }
    return job;
  }

  public static bool Assign(IntPtr job, int pid) {
    IntPtr h = OpenProcess(0x0100 | 0x0001, false, pid); // SET_QUOTA | TERMINATE
    if (h == IntPtr.Zero) return false;
    try { return AssignProcessToJobObject(job, h); }
    finally { CloseHandle(h); }
  }

  public static void Kill(IntPtr job) {
    try { TerminateJobObject(job, 1); } catch {}
    try { CloseHandle(job); } catch {}
  }
}
"@

Add-Type -TypeDefinition $typeCode -Language CSharp

$job = [ApicodeJob]::Create($MemoryMB, $ProcessLimit)
try {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  if (-not $psi.FileName) { $psi.FileName = 'cmd.exe' }
  $psi.Arguments = '/d /s /c "' + $CommandText + '"'
  $psi.WorkingDirectory = $WorkingDirectory
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

  if ($WaitForStart) {
    [Console]::Error.WriteLine('APICODE_READY')
    [Console]::Error.Flush()
    if ([Console]::ReadLine() -ne 'go') { exit 125 }
  }
  $p = [System.Diagnostics.Process]::Start($psi)
  [void][ApicodeJob]::Assign($job, $p.Id)
  try { $p.StandardInput.Close() } catch {}

  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  $finished = $true
  if ($TimeoutSec -gt 0 -and ($TimeoutMs -le 0 -or $TimeoutSec * 1000 -lt $TimeoutMs)) { $TimeoutMs = $TimeoutSec * 1000 }
  if ($TimeoutMs -gt 0) {
    $finished = $p.WaitForExit($TimeoutMs)
  } else {
    $p.WaitForExit()
  }
  if (-not $finished) {
    [ApicodeJob]::Kill($job)
    try { $p.WaitForExit(2000) | Out-Null } catch {}
    if ($WaitForStart) { [Console]::Error.WriteLine('APICODE_TIMEOUT') }
    else { [Console]::Error.WriteLine("apicode sandbox: command timed out") }
    exit 124
  }
  $out = $outTask.GetAwaiter().GetResult()
  $err = $errTask.GetAwaiter().GetResult()
  if ($WaitForStart) { [Console]::Error.WriteLine('APICODE_EXIT') }
  if ($out) { [Console]::Out.Write($out) }
  if ($err) { [Console]::Error.Write($err) }
  exit $p.ExitCode
} finally {
  [ApicodeJob]::Kill($job)
}
