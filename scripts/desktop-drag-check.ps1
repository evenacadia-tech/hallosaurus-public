param([int]$AppProcess, [int]$ClientX, [int]$ClientY)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HalloDrag {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window, ref Point point);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flag);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
}
'@

[void][HalloDrag]::SetThreadDpiAwarenessContext([IntPtr](-4))
$app = Get-Process -Id $AppProcess
if ($app.ProcessName -ne 'Hallosaurus' -or $app.MainWindowTitle -notlike '*Hallosaurus*') { throw 'Das isolierte Testfenster ist nicht im Vordergrund verfügbar.' }
$window = $app.MainWindowHandle
$before = [HalloDrag+Rect]::new()
$cursor = [HalloDrag+Point]::new()
$start = [HalloDrag+Point]::new()
$start.X = $ClientX
$start.Y = $ClientY
if (-not [HalloDrag]::GetWindowRect($window, [ref]$before) -or -not [HalloDrag]::GetCursorPos([ref]$cursor) -or
    -not [HalloDrag]::ClientToScreen($window, [ref]$start)) { throw 'Der Desktop ist für diese Zeigerprobe nicht verfügbar.' }
if ([HalloDrag]::GetAsyncKeyState(1) -lt 0) { throw 'Die linke Maustaste ist bereits gedrückt.' }
$foreground = [HalloDrag]::GetForegroundWindow()
$pressed = $false
try {
  [void][HalloDrag]::SetForegroundWindow($window)
  Start-Sleep -Milliseconds 100
  $hit = [HalloDrag]::GetAncestor([HalloDrag]::WindowFromPoint($start), 2)
  if ($hit -ne $window) { throw 'Vor der Ziehfläche liegt ein anderes Fenster.' }
  if (-not [HalloDrag]::SetCursorPos($start.X, $start.Y)) { throw 'Der Mauszeiger ist nicht erreichbar.' }
  [HalloDrag]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
  $pressed = $true
  Start-Sleep -Milliseconds 160
  foreach ($offset in @(9, 18, 27, 36, 45, 54)) {
    [void][HalloDrag]::SetCursorPos(($start.X + $offset), $start.Y)
    Start-Sleep -Milliseconds 55
  }
  [HalloDrag]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
  $pressed = $false
  Start-Sleep -Milliseconds 110
  $after = [HalloDrag+Rect]::new()
  if (-not [HalloDrag]::GetWindowRect($window, [ref]$after)) { throw 'Die neue Fensterposition ist nicht lesbar.' }
  $distance = $after.Left - $before.Left
  if ($distance -lt 35 -or $distance -gt 65) { throw "Beim Ziehen am Gehäuse bewegte sich das Fenster um $distance Pixel." }
  Write-Output "Das native Fenster bewegte sich beim Ziehen am Gehäuse um $distance Pixel."
} finally {
  if ($pressed) { [HalloDrag]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero) }
  [void][HalloDrag]::SetWindowPos($window, [IntPtr]::Zero, $before.Left, $before.Top, 0, 0, 21)
  [void][HalloDrag]::SetCursorPos($cursor.X, $cursor.Y)
  if ($foreground -ne [IntPtr]::Zero -and $foreground -ne $window) { [void][HalloDrag]::SetForegroundWindow($foreground) }
}
