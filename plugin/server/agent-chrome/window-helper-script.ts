/** window-helper.ps1, kept as a string so the plugin can write it out wherever it is loaded from. */
export const WINDOW_HELPER_SCRIPT = String.raw`
# Agent Chrome's Windows helper. Reads one JSON command per line on stdin and answers one JSON line
# on stdout: { id, ok, result } or { id, ok: false, error }.
#
#   find     { title }            the visible top-level window with exactly this title: its handle,
#                                 whether it's minimised, its DPI, and the screen position of its
#                                 page area (Chrome's render widget), all in physical pixels
#   info     { hwnd }             the same for a window handle, or null if it has closed
#   pidOf    { title }            the process that owns the window with exactly this title, or null
#   windowsOf { pid }             handles of the process's visible top-level Chrome windows
#   inUse    { dir }              whether a running Chrome has this user data folder open (Chrome's
#                                 own single-instance message window is named after the folder)
#   restore  { hwnd, quiet }      un-minimise; with quiet, without activating it
#   activate { hwnd }             bring to the front with keyboard focus
#   present  { hwnd }             hand the window to the person at the PC: restore it if minimised,
#                                 maximise it if it covers under 60% of its monitor's work area either
#                                 way, bring it to the front and flash its taskbar button; answers
#                                 its title and what was done
#   foreground {}                 the foreground window, its process, and the time (ms tick)
#   settle   { pid, previous, since }
#                                 stop the process's windows flashing in the taskbar, and if one of
#                                 them has taken the foreground and nobody has touched the keyboard
#                                 or mouse since tick 'since', give the foreground back to 'previous'
#   keys     { hwnd, keys }       press a keyboard shortcut as real keyboard input (SendInput), only
#                                 if the window is in front; keys are virtual-key codes, pressed in
#                                 order and released in reverse. Browser and extension shortcuts
#                                 (1Password's autofill) only answer real keyboard input.
#   post     { hwnd, steps }      play mouse moves, buttons and wheel notches as window messages;
#                                 steps are { at, op: move|down|up|wheel|hwheel, x, y, delta } in screen
#                                 pixels (every step has x and y) and ms from the start
#
# Mouse input goes in as posted window messages, not SendInput, so the real cursor doesn't move,
# the window doesn't need to be in front, and Chrome handles it like a real mouse (coalesced,
# predicted and frame-aligned events), which input sent over CDP isn't.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class AgentWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x, y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int l, t, r, b; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr p);
  [DllImport("user32.dll", EntryPoint = "GetWindowThreadProcessId")] static extern uint GetWindowProcess(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags, uCount, dwTimeout; }
  [DllImport("user32.dll")] static extern bool FlashWindowEx(ref FLASHWINFO f);
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize, dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO i);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);

  static void Key(ushort vk, bool down) {
    var i = new INPUT { type = 1 };
    i.u.ki.wVk = vk; i.u.ki.wScan = (ushort)MapVirtualKey(vk, 0); i.u.ki.dwFlags = down ? 0u : 0x0002u;
    SendInput(1, new[] { i }, Marshal.SizeOf(typeof(INPUT)));
  }

  /** Presses vks in order and releases them in reverse, with a person's timing. */
  public static void Keys(IntPtr h, ushort[] vks) {
    if (GetForegroundWindow() != h) throw new Exception("The window isn't in front, so the shortcut wasn't sent.");
    var rnd = new Random();
    foreach (var vk in vks) { Key(vk, true); System.Threading.Thread.Sleep(40 + rnd.Next(60)); }
    for (int i = vks.Length - 1; i >= 0; i--) { System.Threading.Thread.Sleep(50 + rnd.Next(70)); Key(vks[i], false); }
  }

  public static IntPtr Foreground() { return GetForegroundWindow(); }

  public static uint Pid(IntPtr h) { uint pid; GetWindowProcess(h, out pid); return pid; }

  public static bool Shown(IntPtr h) { return IsWindow(h) && IsWindowVisible(h); }

  /** Visible, titled top-level Chrome windows of one process. */
  public static long[] WindowsOf(uint pid) {
    var found = new System.Collections.Generic.List<long>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || Pid(h) != pid) return true;
      var c = new StringBuilder(256);
      GetClassName(h, c, 256);
      var t = new StringBuilder(8);
      if (c.ToString() == "Chrome_WidgetWin_1" && GetWindowText(h, t, 8) > 0) found.Add((long)h);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }

  public static void StopFlashing(IntPtr h) {
    var f = new FLASHWINFO { hwnd = h, dwFlags = 0 };
    f.cbSize = (uint)Marshal.SizeOf(f);
    FlashWindowEx(ref f);
  }

  /** True if someone has used the keyboard or mouse since 'since' (a GetTickCount value). */
  public static bool InputSince(uint since) {
    var i = new LASTINPUTINFO();
    i.cbSize = (uint)Marshal.SizeOf(i);
    GetLastInputInfo(ref i);
    return unchecked((int)(i.dwTime - since)) > 0;
  }

  public static void Init() { SetProcessDpiAwarenessContext((IntPtr)(-4)); timeBeginPeriod(1); }

  public static IntPtr Find(string title) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var s = new StringBuilder(512);
      GetWindowText(h, s, 512);
      if (s.ToString() == title) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  /** Screen position of the page area: the largest visible render widget inside the window. */
  public static int[] ContentOrigin(IntPtr top) {
    IntPtr best = IntPtr.Zero; long area = 0;
    EnumChildWindows(top, (h, l) => {
      var c = new StringBuilder(256);
      GetClassName(h, c, 256);
      if (c.ToString() == "Chrome_RenderWidgetHostHWND" && IsWindowVisible(h)) {
        RECT r; GetClientRect(h, out r);
        long a = (long)(r.r - r.l) * (r.b - r.t);
        if (a > area) { area = a; best = h; }
      }
      return true;
    }, IntPtr.Zero);
    if (best == IntPtr.Zero) return null;
    var p = new POINT(); ClientToScreen(best, ref p);
    return new[] { p.x, p.y };
  }

  public static bool Activate(IntPtr h) {
    uint fg = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero), me = GetCurrentThreadId();
    AttachThreadInput(fg, me, true);
    BringWindowToTop(h);
    bool ok = SetForegroundWindow(h);
    AttachThreadInput(fg, me, false);
    return ok;
  }

  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public uint cbSize; public RECT monitor, work; public uint flags; }
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO i);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);

  public static string Title(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }

  /** True if the window covers under 60% of its monitor's work area across or down. */
  public static bool Small(IntPtr h) {
    RECT r; if (!GetWindowRect(h, out r)) return false;
    var i = new MONITORINFO(); i.cbSize = (uint)Marshal.SizeOf(i);
    if (!GetMonitorInfo(MonitorFromWindow(h, 2), ref i)) return false;
    double w = i.work.r - i.work.l, ht = i.work.b - i.work.t;
    return (r.r - r.l) < 0.6 * w || (r.b - r.t) < 0.6 * ht;
  }

  /** Flashes the window's caption and taskbar button a few times, whether or not it's in front. */
  public static void Flash(IntPtr h, uint times) {
    var f = new FLASHWINFO { hwnd = h, dwFlags = 3, uCount = times, dwTimeout = 0 };
    f.cbSize = (uint)Marshal.SizeOf(f);
    FlashWindowEx(ref f);
  }

  public static bool InFront(IntPtr h) { return GetForegroundWindow() == h; }

  static IntPtr ClientPoint(IntPtr h, int x, int y) {
    var p = new POINT { x = x, y = y }; ScreenToClient(h, ref p);
    return (IntPtr)(((p.y & 0xffff) << 16) | (p.x & 0xffff));
  }

  /** ops: 0 move, 1 left down, 2 left up, 3 wheel. */
  public static int Play(IntPtr h, double[] at, int[] op, int[] x, int[] y, int[] delta) {
    var sw = Stopwatch.StartNew();
    int buttons = 0;
    for (int i = 0; i < at.Length; i++) {
      while (sw.Elapsed.TotalMilliseconds < at[i]) { if (at[i] - sw.Elapsed.TotalMilliseconds > 2) System.Threading.Thread.Sleep(1); }
      IntPtr point = ClientPoint(h, x[i], y[i]);
      switch (op[i]) {
        case 0: PostMessage(h, 0x0200, (IntPtr)buttons, point); break;
        case 1: buttons = 1; PostMessage(h, 0x0201, (IntPtr)1, point); break;
        case 2: buttons = 0; PostMessage(h, 0x0202, IntPtr.Zero, point); break;
        // WM_MOUSEWHEEL: delta in the high word of wParam, screen coordinates in lParam.
        case 3: PostMessage(h, 0x020A, (IntPtr)((delta[i] << 16) | buttons), (IntPtr)(((y[i] & 0xffff) << 16) | (x[i] & 0xffff))); break;
        // WM_MOUSEHWHEEL: the same, positive for right.
        case 4: PostMessage(h, 0x020E, (IntPtr)((delta[i] << 16) | buttons), (IntPtr)(((y[i] & 0xffff) << 16) | (x[i] & 0xffff))); break;
      }
    }
    return at.Length;
  }
}
'@
[AgentWin]::Init()

function Reply($id, $ok, $value) {
  $obj = if ($ok) { @{ id = $id; ok = $true; result = $value } } else { @{ id = $id; ok = $false; error = "$value" } }
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $id = $null
  try {
    $cmd = $line | ConvertFrom-Json
    $id = $cmd.id
    switch ($cmd.cmd) {
      'find' {
        $h = [AgentWin]::Find([string]$cmd.title)
        if ($h -eq [IntPtr]::Zero) { Reply $id $true $null; break }
        $origin = [AgentWin]::ContentOrigin($h)
        Reply $id $true @{ hwnd = [int64]$h; minimized = [AgentWin]::IsIconic($h); dpi = [int][AgentWin]::GetDpiForWindow($h); origin = $origin }
      }
      'info' {
        $h = [IntPtr][int64]$cmd.hwnd
        if (-not [AgentWin]::Shown($h)) { Reply $id $true $null; break }
        Reply $id $true @{ hwnd = [int64]$h; minimized = [AgentWin]::IsIconic($h); dpi = [int][AgentWin]::GetDpiForWindow($h); origin = [AgentWin]::ContentOrigin($h) }
      }
      'pidOf' {
        $h = [AgentWin]::Find([string]$cmd.title)
        if ($h -eq [IntPtr]::Zero) { Reply $id $true $null } else { Reply $id $true ([int64][AgentWin]::Pid($h)) }
      }
      'windowsOf' { Reply $id $true @([AgentWin]::WindowsOf([uint32]$cmd.pid)) }
      'inUse' { Reply $id $true ([AgentWin]::FindWindowEx([IntPtr](-3), [IntPtr]::Zero, 'Chrome_MessageWindow', [string]$cmd.dir) -ne [IntPtr]::Zero) }
      'foreground' {
        $h = [AgentWin]::Foreground()
        Reply $id $true @{ hwnd = [int64]$h; pid = [int64][AgentWin]::Pid($h); tick = [int64][AgentWin]::GetTickCount() }
      }
      'settle' {
        $owner = [uint32]$cmd.pid
        foreach ($w in [AgentWin]::WindowsOf($owner)) { [AgentWin]::StopFlashing([IntPtr]$w) }
        $fg = [AgentWin]::Foreground()
        $ours = ($fg -ne [IntPtr]::Zero) -and ([AgentWin]::Pid($fg) -eq $owner)
        $gaveBack = $false
        if ($ours -and $cmd.previous) {
          $prev = [IntPtr][int64]$cmd.previous
          if ([AgentWin]::Shown($prev) -and [AgentWin]::Pid($prev) -ne $owner -and -not [AgentWin]::InputSince([uint32]$cmd.since)) {
            $gaveBack = [AgentWin]::Activate($prev)
          }
        }
        Reply $id $true @{ tookForeground = $ours; gaveBack = $gaveBack }
      }
      'restore' {
        $h = [IntPtr][int64]$cmd.hwnd
        # SW_SHOWNOACTIVATE (4) restores without taking the foreground; SW_RESTORE (9) activates.
        [AgentWin]::ShowWindow($h, $(if ($cmd.quiet) { 4 } else { 9 })) | Out-Null
        Start-Sleep -Milliseconds 300
        Reply $id $true @{ minimized = [AgentWin]::IsIconic($h) }
      }
      'keys' {
        [AgentWin]::Keys([IntPtr][int64]$cmd.hwnd, [uint16[]]@($cmd.keys))
        Reply $id $true @{ sent = $true }
      }
      'activate' { Reply $id $true @{ activated = [AgentWin]::Activate([IntPtr][int64]$cmd.hwnd) } }
      'present' {
        $h = [IntPtr][int64]$cmd.hwnd
        if (-not [AgentWin]::Shown($h)) { throw 'The window has closed.' }
        $restored = $false; $maximized = $false
        if ([AgentWin]::IsIconic($h)) {
          # SW_RESTORE (9) brings it back to its last size.
          [AgentWin]::ShowWindow($h, 9) | Out-Null; $restored = $true
          Start-Sleep -Milliseconds 300
        }
        if (-not [AgentWin]::IsZoomed($h) -and [AgentWin]::Small($h)) {
          # SW_MAXIMIZE (3).
          [AgentWin]::ShowWindow($h, 3) | Out-Null; $maximized = $true
          Start-Sleep -Milliseconds 300
        }
        [AgentWin]::Activate($h) | Out-Null
        Start-Sleep -Milliseconds 200
        if (-not [AgentWin]::InFront($h)) { [AgentWin]::Activate($h) | Out-Null; Start-Sleep -Milliseconds 200 }
        [AgentWin]::Flash($h, 6)
        Reply $id $true @{ title = [AgentWin]::Title($h); foreground = [AgentWin]::InFront($h); restored = $restored; maximized = $maximized }
      }
      'post' {
        $h = [IntPtr][int64]$cmd.hwnd
        if (-not [AgentWin]::IsWindow($h)) { throw 'The window has closed.' }
        if ([AgentWin]::IsIconic($h)) { throw 'The window is minimised.' }
        $steps = @($cmd.steps)
        $ops = @{ move = 0; down = 1; up = 2; wheel = 3; hwheel = 4 }
        $at = [double[]]($steps | ForEach-Object { [double]$_.at })
        $op = [int[]]($steps | ForEach-Object { $ops[[string]$_.op] })
        $x = [int[]]($steps | ForEach-Object { [int]$_.x })
        $y = [int[]]($steps | ForEach-Object { [int]$_.y })
        $d = [int[]]($steps | ForEach-Object { [int]$_.delta })
        Reply $id $true @{ played = [AgentWin]::Play($h, $at, $op, $x, $y, $d) }
      }
      default { throw "Unknown command '$($cmd.cmd)'" }
    }
  } catch {
    Reply $id $false $_.Exception.Message
  }
}
`;
