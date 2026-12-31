# Looks at the windows of the app, on the desktop it runs on. For window.mjs.
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System; using System.Collections.Generic; using System.Drawing; using System.Runtime.InteropServices; using System.Text;
public static class Probe {
  [StructLayout(LayoutKind.Sequential)] public struct Area { public int l, t, r, b; }
  [StructLayout(LayoutKind.Sequential)] public struct Spot { public int x, y; }
  delegate bool Each(IntPtr w, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, Each e, IntPtr p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w, out Area a);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr w, out Area a);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr w, ref Spot s);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Spot s);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr w, IntPtr dc, uint flags);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr w);
  static string Name(IntPtr w) {
    uint pid; GetWindowThreadProcessId(w, out pid); Area a; GetWindowRect(w, out a);
    var t = new StringBuilder(200); GetWindowText(w, t, 200); var c = new StringBuilder(200); GetClassName(w, c, 200);
    return w + "|" + pid + "|" + c + "|" + t + "|" + (IsWindowVisible(w) ? "shown" : "hidden") + "|" + a.l + "," + a.t + "," + (a.r - a.l) + "," + (a.b - a.t);
  }
  public static void Aware() { SetThreadDpiAwarenessContext(new IntPtr(-4)); }
  public static string List(uint pid) {
    Aware(); var found = new List<string>();
    EnumWindows((w, p) => { uint own; GetWindowThreadProcessId(w, out own); if (own == pid) found.Add(GetDpiForWindow(w) + "|" + Name(w)); return true; }, IntPtr.Zero);
    return string.Join("\t", found);
  }
  public static string Children(long top) {
    Aware(); var found = new List<string>();
    EnumChildWindows(new IntPtr(top), (w, p) => { found.Add(Name(w)); return true; }, IntPtr.Zero);
    return string.Join("\t", found);
  }
  public static string Hit(long top, int x, int y) {
    Aware(); var s = new Spot { x = x, y = y }; ClientToScreen(new IntPtr(top), ref s); return Name(WindowFromPoint(s));
  }
  static Bitmap Take(IntPtr w) {
    Area a; GetWindowRect(w, out a); var image = new Bitmap(a.r - a.l, a.b - a.t);
    using (var g = Graphics.FromImage(image)) { var dc = g.GetHdc(); PrintWindow(w, dc, 2); g.ReleaseHdc(dc); } return image;
  }
  public static string Color(long top, int x, int y) { Aware(); using (var i = Take(new IntPtr(top))) { return (i.GetPixel(x, y).ToArgb() & 0xffffff).ToString("x6"); } }
  public static string Save(long top, string path) { Aware(); using (var i = Take(new IntPtr(top))) { i.Save(path); return i.Width + "x" + i.Height; } }
}
'@
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
'ready'
while ($line = [Console]::In.ReadLine()) {
  $p = $line -split '\t'
  $r = switch ($p[0]) {
    list { [Probe]::List($p[1]) }
    children { [Probe]::Children($p[1]) }
    hit { [Probe]::Hit($p[1], $p[2], $p[3]) }
    color { [Probe]::Color($p[1], $p[2], $p[3]) }
    save { [Probe]::Save($p[1], $p[2]) }
  }
  "= " + ($r -join "`t")
}
