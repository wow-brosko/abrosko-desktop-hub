using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// GUI-subsystem runner for the colocated start-hub-connector.ps1, run with the fixed system
// Windows PowerShell and no console window. It accepts no arguments.
//
// Run(): one launch; returns the child's exit code (generic contract).
// Supervise(): always-on contract used by Main. Any return of the script, including exit code 0,
// is unexpected and triggers a bounded local relaunch. Explicit stop is the scheduler ending this
// process (closing the task action); the per-launch Job Object (kill-on-close, no breakaway) then ends
// the script and all its descendants. One supervisor per user session
// (named mutex); a relaunch is delayed by RestartDelayMs; a run lasting at least StableMs resets the
// failure budget, otherwise MaxConsecutiveFailures consecutive short runs end supervision with 72.
// Exit codes: 64 arguments supplied, 66 script missing, 69 PowerShell missing, 70 start failure,
// 71 unexpected failure, 72 restart budget exhausted, 73 another supervisor is running.
public static class ConsoleFreeRunner
{
    public const string ScriptName = "start-hub-connector.ps1";
    public const string SingletonName = "Local\\ABroskoConsoleFreeRunnerSupervisor";
    public const int DefaultMaxConsecutiveFailures = 5;
    public const int DefaultRestartDelayMs = 15000;
    public const int DefaultStableMs = 120000;

    private static int Prepare(string baseDirectory, out string script, out string shell)
    {
        script = Path.Combine(Path.GetFullPath(baseDirectory), ScriptName);
        shell = null;
        if (!File.Exists(script)) return 66;
        string root = Environment.GetEnvironmentVariable("SystemRoot");
        if (string.IsNullOrEmpty(root)) return 69;
        shell = Path.Combine(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        return File.Exists(shell) ? 0 : 69;
    }

    // Ownership: every launch gets its own Job Object (kill-on-close, no breakaway flags, so the
    // script and all descendants stay inside). The shell is created suspended with CREATE_NO_WINDOW
    // and joins the job before its first instruction runs, so it cannot spawn outside the job. If any
    // step fails, only that one just-created process handle is terminated and the launch fails (70).
    // The job handle closing (normal return, or this process ending for any reason) kills the tree.
    // Only handles created here are used; no process enumeration or by-name/by-id operations.
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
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
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string directory, ref STARTUPINFO startup, out PROCESS_INFORMATION process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static int Launch(string script, string shell)
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        bool created = false;
        try
        {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; // no BREAKAWAY_OK / SILENT_BREAKAWAY
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                throw new Win32Exception(Marshal.GetLastWin32Error());

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            StringBuilder command = new StringBuilder("\"" + shell + "\" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"" + script + "\"");
            if (!CreateProcessW(shell, command, IntPtr.Zero, IntPtr.Zero, false, CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                IntPtr.Zero, Directory.GetCurrentDirectory(), ref si, out pi))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            created = true;

            // Fail closed: a shell that cannot be placed in the job is never resumed.
            if (!AssignProcessToJobObject(job, pi.hProcess)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (ResumeThread(pi.hThread) == 0xFFFFFFFF) throw new Win32Exception(Marshal.GetLastWin32Error());
            created = false; // running and owned by the job from here on

            WaitForSingleObject(pi.hProcess, INFINITE);
            uint code;
            if (!GetExitCodeProcess(pi.hProcess, out code)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return unchecked((int)code);
        }
        finally
        {
            if (created && pi.hProcess != IntPtr.Zero) TerminateProcess(pi.hProcess, 70); // never-resumed child only
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            CloseHandle(job); // kill-on-close: ends the script and every descendant
        }
    }

    public static int Run(string[] args, string baseDirectory)
    {
        try
        {
            if (args != null && args.Length != 0) return 64;
            string script, shell;
            int prepared = Prepare(baseDirectory, out script, out shell);
            if (prepared != 0) return prepared;
            return Launch(script, shell);
        }
        catch (Win32Exception) { return 70; }
        catch (Exception) { return 71; }
    }

    public static int Supervise(string[] args, string baseDirectory, string singletonName, int maxConsecutiveFailures, int restartDelayMs, int stableMs)
    {
        try
        {
            if (args != null && args.Length != 0) return 64;
            if (maxConsecutiveFailures < 1 || restartDelayMs < 0 || stableMs < 1) return 71;
            bool created;
            using (Mutex gate = new Mutex(true, singletonName, out created))
            {
                bool owned = created;
                if (!owned)
                {
                    try { owned = gate.WaitOne(0); }
                    catch (AbandonedMutexException) { owned = true; }
                }
                if (!owned) return 73;
                try
                {
                    string script, shell;
                    int prepared = Prepare(baseDirectory, out script, out shell);
                    if (prepared != 0) return prepared;
                    int failures = 0;
                    while (true)
                    {
                        Stopwatch lifetime = Stopwatch.StartNew();
                        Launch(script, shell); // exit code deliberately ignored: any return is unexpected
                        if (lifetime.ElapsedMilliseconds >= stableMs) failures = 0;
                        else if (++failures >= maxConsecutiveFailures) return 72;
                        Thread.Sleep(restartDelayMs);
                    }
                }
                finally { gate.ReleaseMutex(); }
            }
        }
        catch (Win32Exception) { return 70; }
        catch (Exception) { return 71; }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        return Supervise(args, AppDomain.CurrentDomain.BaseDirectory, SingletonName, DefaultMaxConsecutiveFailures, DefaultRestartDelayMs, DefaultStableMs);
    }
}
