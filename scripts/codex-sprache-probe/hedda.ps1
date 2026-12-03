# Speaks the questions of scripts/codex-sprache-probe.mjs --echt into WAV files with the Windows voice
# "Microsoft Hedda Desktop" (System.Speech, Windows PowerShell 5.1). -Liste is a UTF-8 JSON array of
# { datei, text }. Writes nothing else and plays nothing.
param([Parameter(Mandatory = $true)] [string] $Liste)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$fragen = Get-Content -LiteralPath $Liste -Raw -Encoding UTF8 | ConvertFrom-Json
$sprecher = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $hedda = $sprecher.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Name -eq 'Microsoft Hedda Desktop' }
  if (-not $hedda) { throw 'Die Windows-Stimme "Microsoft Hedda Desktop" ist nicht installiert.' }
  $sprecher.SelectVoice('Microsoft Hedda Desktop')
  $sprecher.Rate = -1
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(48000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  foreach ($frage in @($fragen)) {
    $sprecher.SetOutputToWaveFile([string] $frage.datei, $format)
    $sprecher.Speak([string] $frage.text)
    $sprecher.SetOutputToNull()
  }
} finally {
  $sprecher.Dispose()
}
