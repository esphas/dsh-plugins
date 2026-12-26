// Only run inside the fixture Job. Fail before creating a window on any other desktop.
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

internal sealed class PreviewProbe : Form
{
    [DllImport("kernel32")] static extern uint GetCurrentThreadId();
    [DllImport("user32")] static extern IntPtr GetThreadDesktop(uint id);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr obj, int kind, StringBuilder name, int bytes, out int needed);
    [DllImport("user32")] static extern bool GetUserObjectInformationW(IntPtr obj, int kind, out int value, int bytes, out int needed);

    static void VerifyDesktop(string expected)
    {
        IntPtr desktop = GetThreadDesktop(GetCurrentThreadId());
        var name = new StringBuilder(256);
        int needed, active;
        Guid id;
        if (!expected.StartsWith("Multiverse-", StringComparison.Ordinal) || !Guid.TryParseExact(expected.Substring(11), "N", out id) ||
            !GetUserObjectInformationW(desktop, 2, name, 512, out needed) || name.ToString() != expected ||
            expected != Environment.GetEnvironmentVariable("MULTIVERSE_DESKTOP") ||
            !GetUserObjectInformationW(desktop, 6, out active, 4, out needed) || active != 0 ||
            Environment.GetEnvironmentVariable("MULTIVERSE_PREVIEW") != null || Environment.GetEnvironmentVariable("MULTIVERSE_QUIET") != null)
            throw new Exception("Not a private fixture desktop or leaked runner environment");
    }

    static void VerifyFrame(string path, Color expected)
    {
        using (var image = new Bitmap(path))
        {
            Color c = image.GetPixel(image.Width / 2, image.Height / 2);
            if (image.Width != 960 || image.Height != 540 || Math.Abs(c.R - expected.R) > 10 || Math.Abs(c.G - expected.G) > 10 || Math.Abs(c.B - expected.B) > 10)
                throw new Exception("Wrong decoded frame " + image.Size + " " + c);
        }
    }

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            VerifyDesktop(args[0]);
            using (var form = new PreviewProbe { FormBorderStyle = FormBorderStyle.None, ClientSize = new Size(1280, 720), BackColor = Color.Red })
            using (var popup = new Form { ClientSize = new Size(200, 100), BackColor = Color.Green })
            {
                form.Show(); popup.Show(form); form.Refresh();
                Console.WriteLine("ready red");
                if (args.Length > 1) System.Threading.Thread.Sleep(30000); // never pump WM_PRINT or other requests
                while (!File.Exists("done"))
                {
                    Application.DoEvents();
                    if (form.BackColor == Color.Red && File.Exists("blue"))
                    {
                        VerifyFrame("red.jpg", Color.Red);
                        form.BackColor = Color.Blue; form.Refresh();
                        Console.WriteLine("ready blue");
                    }
                    if (form.BackColor == Color.Blue && File.Exists("black"))
                    {
                        VerifyFrame("blue.jpg", Color.Blue);
                        form.BackColor = Color.Black; form.Refresh();
                        Console.WriteLine("ready black");
                    }
                    System.Threading.Thread.Sleep(10);
                }
            }
            return 0;
        }
        catch (Exception e) { Console.Error.WriteLine(e); return 1; }
    }
}
