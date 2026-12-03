# Probe self-test: starts dist-probe\Hallosaurus-Probe.exe with HALLOSAURUS_PROBE_SELFTEST
# beside the running real app. The probe checks getUserMedia without a prompt and × → hidden →
# shown → "Hallosaurus beenden" by itself, writes the JSON result and exits with 0.
# Only the probe's own PID is ever stopped. Usage (PowerShell):
#   pwsh -File scripts/probe-selbsttest.ps1 -Exe dist-probe\Hallosaurus-Probe.exe -Ergebnis $env:TEMP\probe-selbsttest.json
# It passes only with a live microphone track, with the real app running before and after under
# the same PID, and when the probe never took the focus.
param([Parameter(Mandatory = $true)][string]$Exe, [Parameter(Mandatory = $true)][string]$Ergebnis)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ProbeVordergrund {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
}
"@
# Only the canonical probe of this worktree starts, and only as the build packed it: a mixed-up
# path to the real app would bring the real app to the front through its single-instance hook
#. The result file lives under %TEMP% and is JSON.
$kanonisch = [IO.Path]::GetFullPath((Join-Path (Split-Path $PSScriptRoot -Parent) 'dist-probe\Hallosaurus-Probe.exe'))
$exePfad = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Exe)
if ($exePfad -ne $kanonisch -or -not (Test-Path -LiteralPath $exePfad -PathType Leaf)) {
  "ABBRUCH: -Exe muss $kanonisch sein, nicht $exePfad."; exit 2
}
$zip = Join-Path (Split-Path $kanonisch -Parent) 'Hallosaurus-Probe-Windows.zip'
if (-not (Test-Path -LiteralPath $zip -PathType Leaf)) { "ABBRUCH: $zip fehlt; erst npm run build:desktop -- --probe --testbackend."; exit 2 }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archiv = [IO.Compression.ZipFile]::OpenRead($zip)
try {
  $eintrag = $archiv.Entries | Where-Object { $_.FullName -eq 'Hallosaurus-Probe.exe' } | Select-Object -First 1
  if (-not $eintrag) { "ABBRUCH: Hallosaurus-Probe.exe fehlt in $zip."; exit 2 }
  $strom = $eintrag.Open()
  try { $gepackt = (Get-FileHash -InputStream $strom -Algorithm SHA256).Hash } finally { $strom.Dispose() }
} finally { $archiv.Dispose() }
$gebaut = (Get-FileHash -LiteralPath $exePfad -Algorithm SHA256).Hash
if ($gebaut -ne $gepackt) { "ABBRUCH: $exePfad stimmt nicht mit dem Build in $zip ueberein."; exit 2 }
$temp = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') + '\'
$Ergebnis = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Ergebnis)
if (-not $Ergebnis.StartsWith($temp, [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetExtension($Ergebnis) -ne '.json') {
  "ABBRUCH: -Ergebnis muss eine .json-Datei unter $temp sein."; exit 2
}
"Probe: $exePfad (SHA256 $gebaut, wie im Build-Archiv)"
$echt = @(Get-Process -Name 'Hallosaurus' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id } | Sort-Object)
$vorher = [ProbeVordergrund]::GetForegroundWindow()
"Echte App PID(s) vorher: $($echt -join ', '); Vordergrund vorher: $vorher (PID $([ProbeVordergrund]::Pid($vorher)))"
if (Test-Path -LiteralPath $Ergebnis) { Remove-Item -LiteralPath $Ergebnis }
$env:HALLOSAURUS_PROBE_SELFTEST = $Ergebnis
$p = Start-Process -FilePath $exePfad -PassThru
Remove-Item Env:HALLOSAURUS_PROBE_SELFTEST
"Probe gestartet: PID $($p.Id)"
$uhr = [Diagnostics.Stopwatch]::StartNew()
$beendet = $false
# Watches the foreground every 50 ms for the whole run: no window of the probe may get it.
$probeVorn = 0
try {
  while (-not $p.HasExited -and $uhr.Elapsed.TotalSeconds -lt 30) {
    if ([ProbeVordergrund]::Pid([ProbeVordergrund]::GetForegroundWindow()) -eq $p.Id) { $probeVorn++ }
    Start-Sleep -Milliseconds 50
  }
  # HasExited reads the exit code, which Windows sets before the process object is signalled
  # while its threads still wind down; WaitForExit(0) right after can then still say false.
  $beendet = $p.HasExited -and $p.WaitForExit(5000)
  "Probe beendet von selbst: $beendet nach $([int]$uhr.Elapsed.TotalSeconds) s, Exitcode: $(if ($beendet) { $p.ExitCode } else { '-' })"
  if (Test-Path -LiteralPath $Ergebnis) { "ERGEBNIS:"; Get-Content -LiteralPath $Ergebnis -Raw } else { "KEIN ERGEBNIS" }
} finally {
  if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; "Probe per eigener PID beendet." }
}
$nachher = [ProbeVordergrund]::GetForegroundWindow()
$echtNachher = @(Get-Process -Name 'Hallosaurus' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id } | Sort-Object)
"Vordergrund nachher: $nachher (PID $([ProbeVordergrund]::Pid($nachher))), gleich: $($nachher -eq $vorher), Probe im Vordergrund gesehen: $probeVorn mal"
"Echte App PID(s) nachher: $($echtNachher -join ', ')"
"Probe-Prozesse uebrig: $(@(Get-Process -Name 'Hallosaurus-Probe' -ErrorAction SilentlyContinue).Count)"

# Verdict. Every condition must hold; a missing microphone or a missing real app is a failure,
# because then the test proves nothing about either.
$daten = if (Test-Path -LiteralPath $Ergebnis) { Get-Content -LiteralPath $Ergebnis -Raw | ConvertFrom-Json } else { $null }
$fenster = $daten.fenster
$pruefungen = [ordered]@{
  'Probe endet von selbst mit 0'           = $beendet -and $p.ExitCode -eq 0
  'Ergebnisdatei der Probe'                = $null -ne $daten -and $daten.app -eq 'de.hallosaurus.probe'
  'Mikrofonspur live ohne Abfrage'         = $daten.ton.ok -eq $true
  'Schliessen versteckt das Fenster'       = $fenster.versteckt_nach_schliessen -eq $true
  'Oeffnen zeigt es wieder'                = $fenster.wieder_sichtbar -eq $true
  'Probe nie aktives Fenster'              = $fenster.aktiv.vorher -eq $false -and $fenster.aktiv.nach_oeffnen -eq $false
  'Probe nie im Vordergrund'               = $probeVorn -eq 0 -and $fenster.vordergrund.vorher -eq $false -and $fenster.vordergrund.nach_oeffnen -eq $false
  'Echte App lief vorher'                  = $echt.Count -ge 1
  'Echte App unveraendert (gleiche PID)'   = $echt.Count -ge 1 -and ($echt -join ',') -eq ($echtNachher -join ',')
}
$pruefungen.GetEnumerator() | ForEach-Object { "  $(if ($_.Value) { 'ok  ' } else { 'FEHLT' }) $($_.Key)" }
$bestanden = -not ($pruefungen.Values -contains $false)
"SELBSTTEST: $(if ($bestanden) { 'bestanden' } else { 'NICHT bestanden' })$(if ($daten.ton.fehler) { " (Mikrofon: $($daten.ton.fehler))" })"
if (-not $bestanden) { exit 1 }
