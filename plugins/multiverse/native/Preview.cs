// Optional, pull-only preview. The worker owns all pipe and drawing operations.
// Never join it: a window may hang in WM_PRINT or a client may stop reading.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static partial class Runner
{
    const int MaxResponse = 512 * 1024;
    const string Unavailable = "{\"status\":\"unavailable\"}";
    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes { public int size; public IntPtr descriptor; public int inherit; }
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int left, top, right, bottom; }
    delegate bool EnumWindow(IntPtr window, IntPtr data);

    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafePipeHandle CreateNamedPipeW(string name, uint mode, uint flags, uint instances, int output, int input, uint timeout, ref SecurityAttributes security);
    [DllImport("kernel32")] static extern bool PeekNamedPipe(SafePipeHandle pipe, IntPtr buffer, int length, IntPtr read, out int available, IntPtr left);
    [DllImport("kernel32")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32")] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("user32")] static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32")] static extern bool EnumDesktopWindows(IntPtr desktop, EnumWindow callback, IntPtr data);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32")] static extern bool GetClientRect(IntPtr window, out Rect rect);
    [DllImport("user32")] static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);

    static void StartPreview(string token, string desktop, IntPtr desk, IntPtr job)
    {
        if (token == null || token.Length != 32 || "Multiverse-" + token == desktop) return;
        foreach (char c in token) if (!(c >= 'a' && c <= 'f' || c >= '0' && c <= '9')) return;
        try
        {
            var worker = new Thread(() => {
                try
                {
                    if (!SetThreadDesktop(desk) || !PrivateDesktop(GetThreadDesktop(GetCurrentThreadId()), desktop)) return;
                    Serve(@"\\.\pipe\multiverse-preview-" + token, desktop, desk, job);
                }
                catch (Exception) { /* A missing pipe must never fail the test. */ }
            });
            worker.IsBackground = true;
            worker.Start();
        }
        catch (Exception) { /* Preview is optional even under resource pressure. */ }
    }

    static void Serve(string path, string desktop, IntPtr desk, IntPtr job)
    {
        var acl = new PipeSecurity();
        using (var identity = WindowsIdentity.GetCurrent())
            acl.AddAccessRule(new PipeAccessRule(identity.User, PipeAccessRights.FullControl, System.Security.AccessControl.AccessControlType.Allow));
        acl.SetAccessRuleProtection(true, false);
        var pinned = GCHandle.Alloc(acl.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
        try
        {
            var sa = new SecurityAttributes { size = Marshal.SizeOf(typeof(SecurityAttributes)), descriptor = pinned.AddrOfPinnedObject() };
            // Single local instance, reject remote clients even with valid credentials.
            // PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_REJECT_REMOTE_CLIENTS.
            int retries = 0;
            for (;;)
            using (var handle = CreateNamedPipeW(path, 0x80003, 8, 1, MaxResponse, 64, 0, ref sa))
            {
                if (handle.IsInvalid)
                {
                    // The previous client may still be closing its end.
                    if (++retries > 50) return;
                    Thread.Sleep(10);
                    continue;
                }
                retries = 0;
                try
                {
                    using (var pipe = new NamedPipeServerStream(PipeDirection.InOut, false, false, handle))
                    {
                        pipe.WaitForConnection();
                        if (!Requested(pipe)) continue;
                        string result;
                        try { result = Frame(desktop, desk, job); }
                        catch (Exception) { result = Unavailable; }
                        var bytes = Encoding.ASCII.GetBytes((result.Length < MaxResponse ? result : Unavailable) + "\n");
                        pipe.Write(bytes, 0, bytes.Length);
                    }
                }
                catch (IOException) { /* A viewer can disconnect at any point. */ }
            }
        }
        finally { pinned.Free(); }
    }

    static bool Requested(NamedPipeServerStream pipe)
    {
        // No unbounded ReadLine or indefinite wait for an incomplete request.
        var clock = Stopwatch.StartNew();
        foreach (char c in "frame\n")
        {
            int available;
            do
            {
                if (clock.ElapsedMilliseconds >= 1000 || !PeekNamedPipe(pipe.SafePipeHandle, IntPtr.Zero, 0, IntPtr.Zero, out available, IntPtr.Zero)) return false;
                if (available == 0) Thread.Sleep(10);
            } while (available == 0);
            if (pipe.ReadByte() != c) return false;
        }
        return true;
    }

    static bool Eligible(IntPtr window, IntPtr job, out uint pid)
    {
        uint tid = GetWindowThreadProcessId(window, out pid);
        if (tid == 0 || pid == 0 || !IsWindowVisible(window) || IsIconic(window)) return false;
        var process = OpenProcess(0x0400, false, pid); // PROCESS_QUERY_INFORMATION for IsProcessInJob
        if (process == IntPtr.Zero) return false;
        try
        {
            bool member;
            return IsProcessInJob(process, job, out member) && member;
        }
        finally { CloseHandle(process); }
    }

    // GetThreadDesktop may return NULL for foreign threads. Verify membership by
    // enumerating the exact HDESK instead, never by global HWND or process alone.
    static bool StillOwned(IntPtr target, uint owner, string desktop, IntPtr desk, IntPtr job)
    {
        if (!PrivateDesktop(desk, desktop)) return false;
        bool found = false;
        EnumDesktopWindows(desk, (window, data) => {
            found = window == target;
            return !found;
        }, IntPtr.Zero);
        uint pid;
        return found && Eligible(target, job, out pid) && pid == owner;
    }

    static string Frame(string desktop, IntPtr desk, IntPtr job)
    {
        if (!PrivateDesktop(desk, desktop) || !PrivateDesktop(GetThreadDesktop(GetCurrentThreadId()), desktop)) return Unavailable;
        IntPtr target = IntPtr.Zero;
        uint owner = 0;
        int width = 0, height = 0;
        bool enumerated = EnumDesktopWindows(desk, (window, data) => {
            try
            {
                uint pid;
                Rect r;
                if (Eligible(window, job, out pid) && GetClientRect(window, out r) &&
                    r.right > 0 && r.bottom > 0 && (long)r.right * r.bottom > (long)width * height)
                {
                    target = window; owner = pid; width = r.right; height = r.bottom;
                }
            }
            catch (Exception) { /* The window may already have gone away. */ }
            return true;
        }, IntPtr.Zero);
        if (target == IntPtr.Zero) return "{\"status\":\"waiting\"}";
        if (!enumerated) return Unavailable;
        if (width > 8192 || height > 8192 || (long)width * height > 16777216) return Unavailable;
        using (var image = new Bitmap(width, height, PixelFormat.Format32bppRgb))
        {
            using (var graphics = Graphics.FromImage(image))
            {
                graphics.Clear(Color.Black);
                var dc = graphics.GetHdc();
                try
                {
                    // Check ownership again on both sides of WM_PRINT in case the
                    // HWND disappears or is reused. Never sample a desktop DC.
                    if (!StillOwned(target, owner, desktop, desk, job) ||
                        !PrintWindow(target, dc, 3) || // PW_CLIENTONLY | PW_RENDERFULLCONTENT
                        !StillOwned(target, owner, desktop, desk, job)) return Unavailable;
                }
                finally { graphics.ReleaseHdc(dc); }
            }
            double scale = Math.Min(1, Math.Min(960.0 / width, 540.0 / height));
            int w = Math.Max(1, (int)(width * scale)), h = Math.Max(1, (int)(height * scale));
            using (var thumbnail = new Bitmap(image, w, h))
            using (var bytes = new MemoryStream())
            {
                if (IsBlack(thumbnail)) return "{\"status\":\"black\"}";
                thumbnail.Save(bytes, ImageFormat.Jpeg);
                return "{\"status\":\"frame\",\"width\":" + w + ",\"height\":" + h + ",\"jpeg\":\"" + Convert.ToBase64String(bytes.ToArray()) + "\"}";
            }
        }
    }

    static bool IsBlack(Bitmap image)
    {
        for (int y = 0; y < image.Height; y += Math.Max(1, image.Height / 64))
        for (int x = 0; x < image.Width; x += Math.Max(1, image.Width / 64))
        {
            Color pixel = image.GetPixel(x, y);
            if (pixel.R > 8 || pixel.G > 8 || pixel.B > 8) return false;
        }
        return true;
    }
}
