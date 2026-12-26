// Windows x64, .NET Framework 4.x. No service, elevation or desktop switching.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static partial class Runner
{
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting
    {
        public long userTime, kernelTime, periodUser, periodKernel;
        public uint faults, total, active, terminated;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupEx
    {
        public int size;
        public IntPtr reserved;
        public string desktop;
        public IntPtr title;
        public int x, y, width, height, charsX, charsY, fill, flags;
        public short show, reservedSize;
        public IntPtr reserved2, stdin, stdout, stderr, attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits
    {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minSet, maxSet;
        public uint processLimit;
        public UIntPtr affinity;
        public uint priority, scheduling;
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
        public UIntPtr processMem, jobMem, peakProcessMem, peakJobMem;
    }
    [DllImport("user32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
    [DllImport("user32", SetLastError = true)] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32", SetLastError = true)] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32", SetLastError = true)] static extern IntPtr GetThreadDesktop(uint tid);
    [DllImport("user32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetUserObjectInformationW(IntPtr obj, int kind, StringBuilder value, int bytes, out int needed);
    [DllImport("user32", SetLastError = true)]
    static extern bool GetUserObjectInformationW(IntPtr obj, int kind, out int value, int bytes, out int needed);
    [DllImport("kernel32")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32", SetLastError = true)] static extern IntPtr GetStdHandle(int code);
    [DllImport("kernel32", SetLastError = true)] static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy, uint access, bool inherit, uint options);
    [DllImport("kernel32", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32")] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, int size, IntPtr returned);
    [DllImport("kernel32", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr prev, IntPtr result);
    [DllImport("kernel32")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string exe, StringBuilder argv, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr env, string cwd, ref StartupEx startup, out ProcessInfo process);
    [DllImport("kernel32", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr process, uint timeout);
    [DllImport("kernel32", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);

    static void Require(bool ok, string stage)
    {
        if (ok) return;
        int code = Marshal.GetLastWin32Error();
        throw new InvalidOperationException(stage + " (Win32 " + code + "): " + new Win32Exception(code).Message);
    }

    static string Name(IntPtr obj)
    {
        var text = new StringBuilder(256);
        int needed;
        Require(GetUserObjectInformationW(obj, 2, text, 512, out needed), "Query desktop or station");
        return text.ToString();
    }

    // UOI_IO checks the supplied desktop, without opening the input desktop.
    static bool PrivateDesktop(IntPtr desk, string expected)
    {
        int active, needed;
        return desk != IntPtr.Zero && Name(desk) == expected &&
            GetUserObjectInformationW(desk, 6, out active, sizeof(int), out needed) && active == 0;
    }

    // Win32 argv quoting: backslashes are special only before a quote or the end.
    static string Quote(string value)
    {
        var s = new StringBuilder("\"");
        int n = 0;
        foreach (char c in value)
        {
            if (c == '\\') { n++; continue; }
            s.Append('\\', c == '"' ? 2 * n + 1 : n).Append(c);
            n = 0;
        }
        return s.Append('\\', 2 * n).Append('"').ToString();
    }

    static ProcessInfo Launch(string exe, string command, string desktop, IntPtr job)
    {
        var info = new StartupEx { size = Marshal.SizeOf(typeof(StartupEx)), desktop = @"WinSta0\" + desktop, flags = 0x100 }; // USESTDHANDLES, never hide the target
        var self = GetCurrentProcess();
        var handles = new IntPtr[4];
        IntPtr list = IntPtr.Zero, values = IntPtr.Zero, bytes = IntPtr.Zero;
        bool initialized = false;
        try
        {
            for (int i = 0; i < 3; i++)
                Require(DuplicateHandle(self, GetStdHandle(-10 - i), self, out handles[i], 0, true, 2), "Duplicate stdio " + i);
            info.stdin = handles[0]; info.stdout = handles[1]; info.stderr = handles[2];
            handles[3] = job;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes);
            Require(bytes.ToInt64() > 0, "Size attribute list");
            list = Marshal.AllocHGlobal(bytes);
            Require(InitializeProcThreadAttributeList(list, 2, 0, ref bytes), "Initialize attribute list");
            initialized = true;
            values = Marshal.AllocHGlobal(4 * IntPtr.Size);
            Marshal.Copy(handles, 0, values, 4);
            // HANDLE_LIST: no inherited desktop or Job handles. JOB_LIST assigns
            // atomically: even a cancellation during CreateProcess leaves no orphan.
            Require(UpdateProcThreadAttribute(list, 0, (IntPtr)0x20002, values, (IntPtr)(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "Limit inherited handles");
            Require(UpdateProcThreadAttribute(list, 0, (IntPtr)0x2000d, values + 3 * IntPtr.Size, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "Attach job");
            info.attributes = list;
            var line = new StringBuilder(Quote(exe) + " -NoLogo -NoProfile -NonInteractive -Command " + Quote(command));
            if (line.Length >= 32767) throw new ArgumentException("Command too long; invoke a script file instead.");
            ProcessInfo child;
            Require(CreateProcessW(exe, line, IntPtr.Zero, IntPtr.Zero, true, 0x80000, IntPtr.Zero, null, ref info, out child), "Start private pwsh with Job");
            return child;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list);
            Marshal.FreeHGlobal(values);
            for (int i = 0; i < 3; i++) if (handles[i] != IntPtr.Zero) CloseHandle(handles[i]);
        }
    }

    static string stage = "args", reason = "runner", cleanup = "none";

    static int ActiveProcesses(IntPtr job)
    {
        Accounting info;
        return QueryInformationJobObject(job, 1, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero) ? (int)info.active : -1;
    }

    // Closing the last job handle remains the unconditional kill-on-close fallback.
    static void Reap(IntPtr job, bool timedOut)
    {
        int count = ActiveProcesses(job);
        if (count == 0 && !timedOut) return;
        if (!TerminateJobObject(job, timedOut ? 124u : 1u))
        {
            cleanup = "failed";
            Require(!timedOut, "Terminate timed-out job");
            return;
        }
        var timer = Stopwatch.StartNew();
        int remaining;
        while ((remaining = ActiveProcesses(job)) > 0 && timer.ElapsedMilliseconds < 200) Thread.Sleep(5);
        cleanup = remaining < 0 || count < 0 ? "unknown" : remaining > 0 ? "pending:" + remaining : "terminated:" + count;
    }

    static int Run(string exe, uint timeout, string desktop, string preview)
    {
        string command = Environment.GetEnvironmentVariable("MULTIVERSE_COMMAND");
        if (String.IsNullOrWhiteSpace(command)) throw new ArgumentException("Missing MULTIVERSE_COMMAND");
        Environment.SetEnvironmentVariable("MULTIVERSE_COMMAND", null);
        Environment.SetEnvironmentVariable("MULTIVERSE_DESKTOP", desktop);
        Environment.SetEnvironmentVariable("MULTIVERSE_RUNNER", typeof(Runner).Assembly.Location);
        // Verify an actual descendant on this desktop before running any test code.
        const string preamble = "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
            "& $env:MULTIVERSE_RUNNER --check; if (!$?) { exit 125 }; " +
            "Remove-Item Env:MULTIVERSE_RUNNER; $global:LASTEXITCODE = 0; ";
        stage = "desktop";
        IntPtr desk = CreateDesktopW(desktop, IntPtr.Zero, IntPtr.Zero, 0, 0xc3, IntPtr.Zero);
        Require(desk != IntPtr.Zero, "CreateDesktop");
        IntPtr job = IntPtr.Zero;
        try
        {
            if (!PrivateDesktop(desk, desktop)) throw new InvalidOperationException("Expected an inactive private desktop");
            stage = "job";
            job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
            Require(job != IntPtr.Zero, "CreateJobObject");
            var limits = new ExtendedLimits { flags = 0x2000 }; // KILL_ON_JOB_CLOSE, no breakaway
            Require(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))), "Set kill-on-close");
            stage = "launch";
            // A successful --check signals this event before any user code runs.
            // Exit 125 alone cannot distinguish an application from setup failure.
            using (var verified = new EventWaitHandle(false, EventResetMode.ManualReset, @"Local\" + desktop + "-verified"))
            {
                var child = Launch(exe, preamble + command, desktop, job);
                CloseHandle(child.thread);
                try
                {
                    stage = "wait";
                    StartPreview(preview, desktop, desk, job);
                    uint waited = WaitForSingleObject(child.process, timeout);
                    if (waited == 258)
                    {
                        Reap(job, true);
                        reason = "timeout";
                        Console.Error.WriteLine("[multiverse] timeout after {0} ms; terminated test job. The limit covers the whole batch including shell setup; split the batch, resume unfinished items from receipts, or set a larger timeoutMs.", timeout);
                        return 124;
                    }
                    Require(waited == 0, "Wait for test shell");
                    int code;
                    Require(GetExitCodeProcess(child.process, out code), "Read shell exit code");
                    if (code == 125 && !verified.WaitOne(0)) stage = "check";
                    else reason = "shell";
                    return code;
                }
                finally { CloseHandle(child.process); }
            }
        }
        finally
        {
            if (job != IntPtr.Zero)
            {
                try { if (cleanup == "none") Reap(job, false); }
                finally { CloseHandle(job); }
            }
            CloseDesktop(desk);
        }
    }

    static int Main(string[] args)
    {
        var clock = Stopwatch.StartNew();
        bool check = args.Length == 1 && args[0] == "--check";
        bool quiet = Environment.GetEnvironmentVariable("MULTIVERSE_QUIET") == "1";
        string preview = Environment.GetEnvironmentVariable("MULTIVERSE_PREVIEW");
        string shortId = "unknown";
        int exit = 125;
        try
        {
            Environment.SetEnvironmentVariable("MULTIVERSE_PREVIEW", null);
            Environment.SetEnvironmentVariable("MULTIVERSE_QUIET", null);
            Guid id = Guid.Empty; uint ms;
            if (!check)
            {
                if (args.Length != 3 || !Guid.TryParseExact(args[2], "N", out id))
                    throw new ArgumentException("Expected: <absolute pwsh.exe> <timeout ms> <run GUID>");
                shortId = id.ToString("N").Substring(0, 8);
            }
            stage = "station";
            if (!String.Equals(Name(GetProcessWindowStation()), "WinSta0", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Interactive WinSta0 required");
            if (check)
            {
                string expected = Environment.GetEnvironmentVariable("MULTIVERSE_DESKTOP");
                if (expected == null || !expected.StartsWith("Multiverse-", StringComparison.Ordinal) ||
                    !Guid.TryParseExact(expected.Substring("Multiverse-".Length), "N", out id) ||
                    !PrivateDesktop(GetThreadDesktop(GetCurrentThreadId()), expected))
                    throw new InvalidOperationException("Desktop verification failed; refusing to start tests");
                using (var verified = EventWaitHandle.OpenExisting(@"Local\" + expected + "-verified")) verified.Set();
                return 0;
            }
            stage = "args";
            if (!Path.IsPathRooted(args[0]) || !String.Equals(Path.GetFileName(args[0]), "pwsh.exe", StringComparison.OrdinalIgnoreCase) ||
                !UInt32.TryParse(args[1], out ms) || ms == 0 || ms > 3600000)
                throw new ArgumentException("Expected: <absolute pwsh.exe> <timeout ms> <run GUID>");
            exit = Run(args[0], ms, "Multiverse-" + id.ToString("N"), preview);
            return exit;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("[multiverse] " + e.Message);
            return 125;
        }
        finally
        {
            if (!check && (!quiet || reason != "shell" || cleanup != "none"))
                Console.Error.WriteLine("[multiverse] run={0} stage={1} elapsedMs={2} reason={3} exit={4} cleanup={5}",
                    shortId, stage, clock.ElapsedMilliseconds, reason, exit, cleanup);
        }
    }
}
