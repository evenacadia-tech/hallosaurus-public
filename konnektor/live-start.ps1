# Startet Claude Code im Projektordner mit dem Hallosaurus-Kanal aus verbindung.json:
# neue Nachrichten kommen sofort in die Sitzung (Claude-Code-Funktion Channels).
# Gestartet von der Desktop-Verknuepfung "Hallosaurus <kanal> live". Nur ASCII,
# weil Windows PowerShell 5.1 Skripte ohne BOM als ANSI liest.
param([string]$Projekt = (Join-Path $PSScriptRoot '..\..'))
$projektPfad = Resolve-Path $Projekt
Set-Location $projektPfad
$kanal = (Get-Content -Raw (Join-Path $PSScriptRoot 'verbindung.json') | ConvertFrom-Json).kanal
$Host.UI.RawUI.WindowTitle = "Hallosaurus $kanal live"

if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
  Write-Host 'Claude Code (claude) wurde nicht gefunden. Bitte Claude Code installieren und neu versuchen.'
  Read-Host 'Enter schliesst das Fenster'
  exit 1
}

# Start-Process setzt die Argumente ohne Anfuehrungszeichen zusammen; Pfade mit
# Leerzeichen brauchen sie selbst.
$helfer = Join-Path $PSScriptRoot 'abfrage-bestaetigen.ps1'
Start-Process -NoNewWindow -FilePath powershell.exe -ArgumentList "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$helfer`""
# Opus mit Aufwand xhigh wie in der Windows-App. Anders als die App setzt die Live-Sitzung
# keinen --permission-mode: Sie nimmt Nachrichten aus dem Chat an, darum gelten für sie
# die Berechtigungseinstellungen von Claude Code im Projekt.
$argumente = @('--model', 'opus', '--effort', 'xhigh', '--dangerously-load-development-channels', "server:hallosaurus-$kanal")
& claude @argumente
