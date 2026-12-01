# Legt die Desktop-Verknuepfungen eines Hallosaurus-Kanals an. Aufruf ueber verknuepfungen.mjs,
# das die Werte als Umgebungsvariablen HALLO_* uebergibt.
# - "Hallosaurus" (Chatfenster mit Kanalauswahl) nur, wenn es noch keine gibt;
#   die eines anderen Projekts zeigt dasselbe Fenster und bleibt.
# - "Hallosaurus <kanal> live" immer (ersetzt eine gleichnamige), ausser mit HALLO_NUR_APP=1.
# Nur ASCII, weil Windows PowerShell 5.1 Skripte ohne BOM als ANSI liest.
$ErrorActionPreference = 'Stop'
$desk = [Environment]::GetFolderPath('Desktop')
$sh = New-Object -ComObject WScript.Shell

$chat = Join-Path $desk 'Hallosaurus.lnk'
if (Test-Path $chat) {
  "Hallosaurus: schon da, bleibt (Kanal $env:HALLO_KANAL in der Kanalspalte waehlen)"
} else {
  $browser = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $browser) { throw 'Weder Chrome noch Edge gefunden' }
  $l = $sh.CreateShortcut($chat)
  $l.TargetPath = $browser
  $l.Arguments = '--app="' + $env:HALLO_URL + '"'
  $l.WorkingDirectory = $env:HALLO_APP
  $l.IconLocation = $env:HALLO_ICO + ',0'
  $l.Description = 'Hallosaurus-Chat mit Kanalauswahl'
  $l.Save()
  "Hallosaurus: $browser"
}
if ($env:HALLO_NUR_APP -eq '1') { return }

$name = "Hallosaurus $env:HALLO_KANAL live"
$l = $sh.CreateShortcut((Join-Path $desk "$name.lnk"))
$l.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$l.Arguments = '-NoLogo -ExecutionPolicy Bypass -File "' + $env:HALLO_START + '" -Projekt "' + $env:HALLO_PROJEKT + '"'
$l.WorkingDirectory = $env:HALLO_PROJEKT
$l.IconLocation = $env:HALLO_ICO + ',0'
$l.Description = "Claude Code im Projekt, Nachrichten des Kanals $env:HALLO_KANAL kommen sofort an"
$l.Save()
"${name}: $env:HALLO_PROJEKT"
