# Writes a line whenever a window of the given process, or of one it started,
# comes to the front. Of the windows of others it only says that one did. It
# ends with its input.
param([int]$Root)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class Front {
  delegate void Seen(IntPtr hook, uint kind, IntPtr window, int target, int child, uint thread, uint time);
  delegate bool Each(IntPtr window, IntPtr more);
  [StructLayout(LayoutKind.Sequential)] struct Message { public IntPtr window; public uint id; public IntPtr first, second; public uint time; public int x, y; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Entry {
    public uint size, usage, id; public IntPtr heap; public uint module, threads, parent; public int priority; public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
  }
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, Seen seen, uint process, uint thread, uint flags);
  [DllImport("user32.dll")] static extern int GetMessage(out Message message, IntPtr window, uint first, uint last);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint what, uint process);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")] static extern bool First(IntPtr all, ref Entry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")] static extern bool Next(IntPtr all, ref Entry entry);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static readonly HashSet<uint> ours = new HashSet<uint>();
  static readonly Dictionary<uint, string> names = new Dictionary<uint, string>();
  static readonly HashSet<string> seenNames = new HashSet<string>();
  static volatile bool ended;
  // Windows gives the number of a program that has ended to another one, so the
  // one that started this has to be older.
  static bool Starts(uint parent, uint one) {
    try {
      using (var first = Process.GetProcessById((int)parent))
      using (var second = Process.GetProcessById((int)one)) return first.StartTime <= second.StartTime;
    } catch (Exception) { return false; }
  }
  // One that was seen stays ours after the program that started it has ended.
  static void Look() {
    var all = CreateToolhelp32Snapshot(2, 0);
    var entry = new Entry { size = (uint)Marshal.SizeOf(typeof(Entry)) };
    var parents = new Dictionary<uint, uint>();
    if (First(all, ref entry)) do { parents[entry.id] = entry.parent; names[entry.id] = entry.name; } while (Next(all, ref entry));
    CloseHandle(all);
    ours.RemoveWhere(one => !parents.ContainsKey(one));
    for (var more = true; more;) {
      more = false;
      foreach (var one in parents) if (!ours.Contains(one.Key) && ours.Contains(one.Value) && Starts(one.Value, one.Key)) more = ours.Add(one.Key);
    }
    foreach (var one in parents.Keys) if (ours.Contains(one)) seenNames.Add(names[one]);
  }
  static void Check(IntPtr window) {
    uint process;
    GetWindowThreadProcessId(window, out process);
    Look();
    if (!ours.Contains(process)) return;
    var kind = new StringBuilder(128);
    GetClassName(window, kind, 128);
    Console.WriteLine("taken " + DateTime.Now.ToString("HH:mm:ss.fff") + " " + (names.ContainsKey(process) ? names[process] : "?") + " " + kind);
  }
  [DllImport("user32.dll")] static extern IntPtr SetTimer(IntPtr window, IntPtr id, uint every, IntPtr call);
  public static void Watch(uint root) {
    ours.Add(root);
    Seen seen = (hook, kind, window, target, child, thread, time) => { Console.WriteLine("changed"); Check(window); };
    if (SetWinEventHook(3, 3, IntPtr.Zero, seen, 0, 0, 0) == IntPtr.Zero) throw new Exception("The front window cannot be watched.");
    new System.Threading.Thread(() => { Console.In.ReadToEnd(); ended = true; }) { IsBackground = true }.Start();
    SetTimer(IntPtr.Zero, IntPtr.Zero, 500, IntPtr.Zero);
    Console.WriteLine("ready");
    Message message;
    while (!ended && GetMessage(out message, IntPtr.Zero, 0, 0) > 0) Look();
    Console.WriteLine("programs " + string.Join(" ", seenNames));
    GC.KeepAlive(seen);
  }
}
'@
[Front]::Watch($Root)
