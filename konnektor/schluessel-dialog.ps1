# Kleines Fenster fuer den persoenlichen Hallosaurus-Schluessel: einfuegen, OK.
# Die Eingabe ist verdeckt und geht nur auf die Standardausgabe an einrichten.mjs,
# nie in eine Claude-Unterhaltung. Abbrechen gibt nichts aus.
# HALLO_DIALOG_PROBE=<wert> fuellt das Feld und bestaetigt selbst (nur fuer Tests).
# Nur ASCII (Umlaute als [char]), weil Windows PowerShell 5.1 Skripte ohne BOM als ANSI liest.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$ue = [char]0x00FC; $oe = [char]0x00F6

$f = New-Object System.Windows.Forms.Form
$f.Text = 'Hallosaurus einrichten'
$f.StartPosition = 'CenterScreen'
$f.FormBorderStyle = 'FixedDialog'
$f.MaximizeBox = $false; $f.MinimizeBox = $false
$f.TopMost = $true
$f.ClientSize = New-Object System.Drawing.Size(440, 150)
$f.Font = New-Object System.Drawing.Font('Segoe UI', 10)

$l = New-Object System.Windows.Forms.Label
$l.Text = "F${ue}ge deinen pers${oe}nlichen Hallosaurus-Schl${ue}ssel ein."
$l.SetBounds(16, 16, 410, 24)
$f.Controls.Add($l)

$t = New-Object System.Windows.Forms.TextBox
$t.UseSystemPasswordChar = $true
$t.SetBounds(16, 48, 408, 28)
$f.Controls.Add($t)

$ok = New-Object System.Windows.Forms.Button
$ok.Text = 'OK'; $ok.SetBounds(240, 100, 88, 32)
$ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
$f.Controls.Add($ok); $f.AcceptButton = $ok

$ab = New-Object System.Windows.Forms.Button
$ab.Text = 'Abbrechen'; $ab.SetBounds(336, 100, 88, 32)
$ab.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$f.Controls.Add($ab); $f.CancelButton = $ab

$f.Add_Shown({ $f.Activate(); $t.Focus() })
if ($env:HALLO_DIALOG_PROBE) {
  $f.Add_Shown({ $t.Text = $env:HALLO_DIALOG_PROBE; $ok.PerformClick() })
}
if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK -and $t.Text.Trim()) {
  [Console]::Out.Write($t.Text.Trim())
}
