# Bestaetigt die Startwarnung von --dangerously-load-development-channels
# ("I am using this for local development") in DIESEM Konsolenfenster: liest den
# sichtbaren Text des eigenen Fensters, und sobald die Warnung samt Auswahl dasteht,
# legt es einen Enter-Tastendruck direkt in den Eingabepuffer dieser Konsole.
# Andere Fenster bekommen nie etwas, auch wenn der Fokus woanders liegt. Erscheint
# die Warnung nicht binnen 90 Sekunden, endet es ohne Tastendruck.
# Laeuft als Kindprozess von live-start.ps1 in derselben Konsole. Nur ASCII,
# weil Windows PowerShell 5.1 Skripte ohne BOM als ANSI liest.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class HalloKonsole {
  [StructLayout(LayoutKind.Sequential)] struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)] struct SMALL_RECT { public short L; public short T; public short R; public short B; }
  [StructLayout(LayoutKind.Sequential)] struct CSBI { public COORD Size; public COORD Cursor; public ushort Attr; public SMALL_RECT Win; public COORD Max; }
  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)] struct KEY_EVENT_RECORD {
    [FieldOffset(0)] public int Down; [FieldOffset(4)] public ushort Repeat; [FieldOffset(6)] public ushort Vk;
    [FieldOffset(8)] public ushort Scan; [FieldOffset(10)] public char Ch; [FieldOffset(12)] public uint Ctrl; }
  [StructLayout(LayoutKind.Explicit)] struct INPUT_RECORD { [FieldOffset(0)] public ushort Type; [FieldOffset(4)] public KEY_EVENT_RECORD Key; }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleScreenBufferInfo(IntPtr h, out CSBI info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ReadConsoleOutputCharacterW(IntPtr h, StringBuilder text, uint length, COORD start, out uint read);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool WriteConsoleInputW(IntPtr h, INPUT_RECORD[] records, uint count, out uint written);

  static IntPtr Oeffnen(string name) {
    IntPtr h = CreateFileW(name, 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (h == new IntPtr(-1)) throw new InvalidOperationException(name + " nicht erreichbar");
    return h;
  }

  public static string Sichtbar() {
    IntPtr h = Oeffnen("CONOUT$");
    try {
      CSBI i;
      if (!GetConsoleScreenBufferInfo(h, out i)) return "";
      int breite = i.Size.X, hoehe = i.Win.B - i.Win.T + 1;
      var sb = new StringBuilder(breite * hoehe + 1);
      uint gelesen;
      COORD start; start.X = 0; start.Y = i.Win.T;
      ReadConsoleOutputCharacterW(h, sb, (uint)(breite * hoehe), start, out gelesen);
      return sb.ToString();
    } finally { CloseHandle(h); }
  }

  public static void Enter() {
    IntPtr h = Oeffnen("CONIN$");
    try {
      var r = new INPUT_RECORD[2];
      for (int k = 0; k < 2; k++) {
        r[k].Type = 1;
        r[k].Key.Down = k == 0 ? 1 : 0; r[k].Key.Repeat = 1; r[k].Key.Vk = 0x0D; r[k].Key.Scan = 0x1C; r[k].Key.Ch = '\r';
      }
      uint geschrieben;
      WriteConsoleInputW(h, r, 2, out geschrieben);
    } finally { CloseHandle(h); }
  }
}
'@

$ende = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $ende) {
  Start-Sleep -Milliseconds 300
  try { $text = ([HalloKonsole]::Sichtbar()) -replace '\s', '' } catch { continue }
  if ($text -match 'Iamusingthisforlocaldevelopment' -and $text -match 'WARNING') {
    Start-Sleep -Milliseconds 400
    [HalloKonsole]::Enter()
    exit 0
  }
}
exit 1
