# Runs a command on a desktop of its own, which nobody sees and whose windows
# cannot take the keyboard from anybody. What the command starts is there too,
# and ends with it.
# It is in TSUZUNOWA_ASIDE_COMMAND, which keeps its quotes.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class Aside {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup {
    public int size; public string reserved, desktop, title; public int x, y, width, height, columns, rows, fill, flags;
    public short show, more; public IntPtr rest, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)] struct Started { public IntPtr process, thread; public int processId, threadId; }
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long processTime, jobTime; public uint flags; public UIntPtr least, most; public uint active; public UIntPtr affinity; public uint priority, scheduling;
    public ulong a, b, c, d, e, f; public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr security);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcess(string app, StringBuilder command, IntPtr a, IntPtr b, bool inherit, uint flags, IntPtr environment, string folder, ref Startup startup, out Started started);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint time);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  static void Need(bool worked) { if (!worked) throw new Win32Exception(); }
  public static int Run(string command) {
    var name = "tsuzunowa-test-" + System.Diagnostics.Process.GetCurrentProcess().Id;
    var desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    Need(desktop != IntPtr.Zero);
    var job = CreateJobObject(IntPtr.Zero, null);
    Need(job != IntPtr.Zero);
    // Everything in it ends when the last handle to it is closed.
    var limits = new Limits { flags = 0x2000 };
    Need(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))));
    var startup = new Startup { desktop = "winsta0\\" + name, flags = 0x100, input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12) };
    startup.size = Marshal.SizeOf(typeof(Startup));
    foreach (var handle in new[] { startup.input, startup.output, startup.error }) SetHandleInformation(handle, 1, 1);
    Started started;
    // Suspended until it is in the job, and without a window for its console.
    Need(CreateProcess(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, null, ref startup, out started));
    if (!AssignProcessToJobObject(job, started.process)) { TerminateProcess(started.process, 1); throw new Win32Exception(); }
    ResumeThread(started.thread);
    WaitForSingleObject(started.process, 0xFFFFFFFF);
    int code;
    GetExitCodeProcess(started.process, out code);
    CloseDesktop(desktop);
    return code;
  }
}
'@
exit [Aside]::Run($env:TSUZUNOWA_ASIDE_COMMAND)
