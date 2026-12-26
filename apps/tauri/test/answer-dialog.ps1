# Answers the file dialog of a program as a person would: puts a path in the
# box for the name and presses the button.
param([int]$Id, [string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Test -Name Win -MemberDefinition @'
public delegate bool Each(IntPtr window, IntPtr more);
[DllImport("user32.dll")] public static extern bool EnumWindows(Each each, IntPtr more);
[DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, Each each, IntPtr more);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int length);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr first, string second);
[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr first, IntPtr second);
[DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")] public static extern IntPtr ReadText(IntPtr window, uint message, IntPtr length, System.Text.StringBuilder text);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr first, IntPtr second);
public static string ClassOf(IntPtr window) {
  var name = new System.Text.StringBuilder(64);
  GetClassName(window, name, 64);
  return name.ToString();
}
public static string TextOf(IntPtr window) {
  var text = new System.Text.StringBuilder(1024);
  ReadText(window, 0x000D, (IntPtr)1024, text);
  return text.ToString();
}
public static IntPtr Dialog(uint id) {
  var found = IntPtr.Zero;
  EnumWindows((window, more) => {
    uint process;
    GetWindowThreadProcessId(window, out process);
    if (process == id && IsWindowVisible(window) && ClassOf(window) == "#32770") found = window;
    return found == IntPtr.Zero;
  }, IntPtr.Zero);
  return found;
}
public static IntPtr NameBox(IntPtr dialog) {
  var found = IntPtr.Zero;
  EnumChildWindows(dialog, (window, more) => {
    if (IsWindowVisible(window) && ClassOf(window) == "Edit") found = window;
    return found == IntPtr.Zero;
  }, IntPtr.Zero);
  return found;
}
'@
foreach ($try in 1..100) {
  $dialog = [Test.Win]::Dialog($Id)
  if ($dialog -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 200
}
if ($dialog -eq [IntPtr]::Zero) { throw 'The dialog did not appear.' }
# It is there a moment before it can be used.
Start-Sleep -Milliseconds 2000
$box = [Test.Win]::NameBox($dialog)
if ($box -eq [IntPtr]::Zero) { throw 'The dialog has no box for a name.' }
# While it is still starting it puts its own name there, over this one.
$kept = 0
foreach ($try in 1..40) {
  if ([Test.Win]::TextOf($box) -eq $Path) { $kept++ } else {
    $kept = 0
    "The dialog has: $([Test.Win]::TextOf($box))"
    # Selects what is there and types over it.
    [Test.Win]::SendMessage($box, 0x00B1, [IntPtr]::Zero, [IntPtr](-1)) | Out-Null
    [Test.Win]::SendMessage($box, 0x00C2, [IntPtr]1, $Path) | Out-Null
  }
  if ($kept -eq 5) { break }
  Start-Sleep -Milliseconds 400
}
if ($kept -lt 5) { throw 'The dialog did not keep the path.' }
[Test.Win]::PostMessage($dialog, 0x0111, [IntPtr]1, [IntPtr]::Zero) | Out-Null
