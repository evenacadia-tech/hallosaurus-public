param([int]$AppProcess, [string]$Points)
# Checks which window Windows hits at client points of the Hallosaurus window.
# Points: "x,y,own;x,y,own" in physical client pixels; own=1 expects Hallosaurus, own=0 the desktop
# or another window behind it (transparent corners and side gutters outside the casing).
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HalloHit {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window, ref Point point);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flag);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);
  [DllImport("user32.dll")] public static extern int GetWindowRgn(IntPtr window, IntPtr region);
  [DllImport("gdi32.dll")] public static extern bool PtInRegion(IntPtr region, int x, int y);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr handle);
}
'@

[void][HalloHit]::SetThreadDpiAwarenessContext([IntPtr](-4))
$app = Get-Process -Id $AppProcess
if ($app.ProcessName -ne 'Hallosaurus' -or $app.MainWindowTitle -notlike '*Hallosaurus*') { throw 'Das isolierte Testfenster ist nicht verfügbar.' }
$window = $app.MainWindowHandle
$foreground = [HalloHit]::GetForegroundWindow()
try {
  # While someone works at the PC Windows may refuse the foreground; topmost for the probe keeps
  # other windows from covering the casing (no move, no size, no activation).
  [void][HalloHit]::SetForegroundWindow($window)
  [void][HalloHit]::SetWindowPos($window, [IntPtr](-1), 0, 0, 0, 0, 0x13)
  Start-Sleep -Milliseconds 150
  # The window region decides the shape; a point inside it belongs to Hallosaurus even when a
  # window of another program lies on top at that moment. Outside it must never hit Hallosaurus.
  $region = [HalloHit]::CreateRectRgn(0, 0, 0, 0)
  if ([HalloHit]::GetWindowRgn($window, $region) -le 1) { [void][HalloHit]::DeleteObject($region); throw 'Hallosaurus hat keine Fensterform gesetzt.' }
  $wrong = @()
  $covered = 0
  foreach ($entry in $Points -split ';') {
    $x, $y, $own = $entry -split ','
    $point = [HalloHit+Point]::new()
    $point.X = [int]$x
    $point.Y = [int]$y
    if (-not [HalloHit]::ClientToScreen($window, [ref]$point)) { throw 'Der Prüfpunkt ist nicht umrechenbar.' }
    $hit = [HalloHit]::GetAncestor([HalloHit]::WindowFromPoint($point), 2)
    $inside = [HalloHit]::PtInRegion($region, [int]$x, [int]$y)
    if ($own -eq '1') {
      if (-not $inside) { $wrong += "($x,$y) liegt nicht in der Gehäuseform" }
      elseif ($hit -ne $window) { $covered++ }
    } elseif ($inside -or $hit -eq $window) { $wrong += "($x,$y) trifft Hallosaurus statt des Desktops" }
  }
  [void][HalloHit]::DeleteObject($region)
  if ($wrong.Count) { throw "Falscher Treffer: $($wrong -join '; ')" }
  if ($covered) { Write-Output "$covered Gehäusepunkte lagen in der Form, waren aber von einem anderen Fenster verdeckt." }
  Write-Output "Ecken und Seitenrand treffen den Desktop, Gehäuse und Display treffen Hallosaurus ($(($Points -split ';').Count) Punkte)."
} finally {
  [void][HalloHit]::SetWindowPos($window, [IntPtr](-2), 0, 0, 0, 0, 0x13)
  if ($foreground -ne [IntPtr]::Zero -and $foreground -ne $window) { [void][HalloHit]::SetForegroundWindow($foreground) }
}
