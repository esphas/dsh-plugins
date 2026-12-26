// Run only as a child of the test shell. Check the desktop BEFORE showing forms.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

internal static class WindowProbe
{
    [DllImport("kernel32")] static extern uint GetCurrentThreadId();
    [DllImport("user32")] static extern IntPtr GetThreadDesktop(uint id);
    [DllImport("user32")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr obj, int kind, StringBuilder name, int bytes, out int needed);
    [DllImport("user32")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32")] static extern int ChoosePixelFormat(IntPtr dc, byte[] descriptor);
    [DllImport("gdi32")] static extern bool SetPixelFormat(IntPtr dc, int format, byte[] descriptor);
    [DllImport("gdi32")] static extern bool SwapBuffers(IntPtr dc);
    [DllImport("opengl32")] static extern IntPtr wglCreateContext(IntPtr dc);
    [DllImport("opengl32")] static extern bool wglMakeCurrent(IntPtr dc, IntPtr context);
    [DllImport("opengl32")] static extern bool wglDeleteContext(IntPtr context);
    [DllImport("opengl32")] static extern void glClearColor(float r, float g, float b, float a);
    [DllImport("opengl32")] static extern void glClear(uint mask);
    [DllImport("opengl32")] static extern void glReadPixels(int x,int y,int w,int h,uint format,uint type,[Out] byte[] pixels);
    [DllImport("opengl32")] static extern IntPtr glGetString(uint name);

    static string Name(IntPtr desktop)
    {
        var value = new StringBuilder(256); int length;
        if (!GetUserObjectInformationW(desktop, 2, value, 512, out length)) throw new Exception("desktop name");
        return value.ToString();
    }

    static void CheckDesktop()
    {
        string actual = Name(GetThreadDesktop(GetCurrentThreadId()));
        if (!actual.StartsWith("Multiverse-") || actual != Environment.GetEnvironmentVariable("MULTIVERSE_DESKTOP")) throw new Exception("wrong desktop");
        IntPtr input = OpenInputDesktop(0, false, 1);
        try { if (Name(input) == actual) throw new Exception("on active desktop"); }
        finally { CloseDesktop(input); }
    }

    [STAThread]
    static int Main()
    {
        try
        {
            CheckDesktop();
            using (var form = new Form { ClientSize = new Size(256, 128) })
            using (var popup = new Form { Text = "multiverse probe" })
            {
                form.Show(); popup.Show(form); Application.DoEvents(); CheckDesktop();
                if (!form.Visible || !popup.Visible) throw new Exception("windows not visible");
                popup.Close();
                IntPtr dc = GetDC(form.Handle);
                var pfd = new byte[40]; pfd[0]=40; pfd[2]=1; pfd[4]=0x25; pfd[9]=24;
                if (!SetPixelFormat(dc, ChoosePixelFormat(dc,pfd), pfd)) throw new Exception("pixel format");
                IntPtr gl = wglCreateContext(dc);
                if (gl == IntPtr.Zero || !wglMakeCurrent(dc,gl)) throw new Exception("WGL context");
                Console.WriteLine("OpenGL: " + Marshal.PtrToStringAnsi(glGetString(0x1F01)));
                var pixel = new byte[4];
                for (int i=0; i<12; i++)
                {
                    glClearColor(i%2, 0, 1-i%2, 1); glClear(0x4000);
                    glReadPixels(1,1,1,1,0x1908,0x1401,pixel);
                    if (pixel[0] != (i%2)*255 || pixel[2] != (1-i%2)*255 || !SwapBuffers(dc)) throw new Exception("stale frame");
                    Application.DoEvents(); CheckDesktop();
                }
                wglMakeCurrent(IntPtr.Zero,IntPtr.Zero); wglDeleteContext(gl); ReleaseDC(form.Handle,dc);
                Console.WriteLine("PASS popup and 12 frames");
            }
            return 0;
        }
        catch (Exception e) { Console.Error.WriteLine(e); return 1; }
    }
}
