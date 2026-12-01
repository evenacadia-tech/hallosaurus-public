param([Parameter(Mandatory)][int]$AppProcess)
$ErrorActionPreference = 'Stop'

Add-Type -Name Window -Namespace HalloTest -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(IntPtr className, string title);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
'@

$app = Get-Process -Id $AppProcess
$window = [HalloTest.Window]::FindWindow([IntPtr]::Zero, 'Hallosaurus')
$ownerId = [uint32]0
[void][HalloTest.Window]::GetWindowThreadProcessId($window, [ref]$ownerId)
if ($ownerId -ne $app.Id -or -not [HalloTest.Window]::IsIconic($window)) {
    throw 'Das Hauptfenster des Testprozesses muss vor dem zweiten Start minimiert sein.'
}

function Get-AppInstances {
    Get-Process -Name $app.ProcessName | Where-Object { $_.SessionId -eq $app.SessionId -and $_.Path -eq $app.Path }
}

$before = @(Get-AppInstances)
if ($before.Count -ne 1) { throw "Vor dem zweiten Start laufen $($before.Count) Instanzen." }
$second = Start-Process -FilePath $app.Path -PassThru
try {
    if (-not $second.WaitForExit(12000)) { throw 'Der zweite Prozess ist weiter aktiv.' }
    if ($second.ExitCode -ne 0) { throw "Der zweite Start meldet Exitcode $($second.ExitCode)." }
    $after = @(Get-AppInstances)
    if ($after.Count -ne 1 -or $after[0].Id -ne $app.Id) {
        throw "Nach dem zweiten Start laufen die Prozesse $($after.Id -join ', ')."
    }
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    while ([HalloTest.Window]::IsIconic($window) -or [HalloTest.Window]::GetForegroundWindow() -ne $window) {
        if ($deadline.Elapsed.TotalSeconds -ge 5) {
            $foreground = [HalloTest.Window]::GetForegroundWindow()
            $foregroundId = [uint32]0
            [void][HalloTest.Window]::GetWindowThreadProcessId($foreground, [ref]$foregroundId)
            throw "Hauptfenster $window, minimiert: $([HalloTest.Window]::IsIconic($window)). Vordergrundfenster $foreground gehört zu PID $foregroundId."
        }
        Start-Sleep -Milliseconds 50
    }
    "Zweitstart (PID $($second.Id), Exit $($second.ExitCode)): vorher $($before.Count), danach $($after.Count) Hallosaurus-Prozess (PID $AppProcess). Dasselbe Hauptfenster ist wiederhergestellt und im Vordergrund."
} finally {
    if (-not $second.HasExited) { $second.Kill() }
    $second.Dispose()
}
