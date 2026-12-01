# Hallosaurus-Konnektor

Diese Vorlage verbindet Claude-Code-Sitzungen in einem Projektordner mit einem Kanal des Hallosaurus-Chats. Sie wird nicht hier benutzt, sondern in jedes Projekt kopiert. Dort liegt sie unter `<Projekt>/werkzeuge/hallosaurus/`. Anlegen und aktualisieren geht vom Hallosaurus-Ordner aus:

```
node scripts/install-session.mjs <kanal> <Projektordner>
```

Fehlt der Konnektor im Projekt, kopiert das Skript diese Vorlage hinein und schreibt `verbindung.json` mit Adresse und Publishable Key aus der `.env` des Hallosaurus-Ordners sowie der Kanal-Kennung. Danach legt es die Werkzeuge aus `session/` in den Unterordner `dev-talk/`, kopiert drei Skills nach `.claude/skills/` des Projekts und richtet einen Git-Hook für die Partnerarbeit ein. Ein zweiter Aufruf aktualisiert nur.

## Einrichten auf einem Rechner

Voraussetzungen sind Node 22 oder neuer, die `claude`-CLI und der persönliche Hallosaurus-Schlüssel. Im Projektordner:

```
node werkzeuge/hallosaurus/einrichten.mjs
```

Das Skript fragt den persönlichen Schlüssel verdeckt ab, im Terminal oder unter Windows in einem kleinen Fenster. Claude sieht ihn nicht. Dann geschieht Folgendes:

1. Es installiert die Bibliotheken des Konnektors.
2. Es erzeugt einen zufälligen Claude-Schlüssel und meldet ihn beim Server an. So entsteht der Teilnehmer „Claude (<Name>)“. Der Schlüssel liegt danach in `~/.hallosaurus/<kanal>/zugang.json`.
3. Es trägt den MCP-Server `hallosaurus-<kanal>` mit `claude mcp add --scope local` für genau diesen Projektordner ein.
4. Es schreibt einen Hook in `.claude/settings.local.json` des Projekts.
5. Unter Windows legt es die Desktop-Verknüpfungen „Hallosaurus <kanal> live“ und „Hallosaurus“ an.

`claude mcp get hallosaurus-<kanal>` zeigt, ob Claude Code den Server erreicht. `--neu-anmelden` erzwingt eine neue Anmeldung, `--projekt <ordner>` nennt den Projektordner, wenn der Konnektor woanders liegt.

## Wie Nachrichten in eine Sitzung kommen

| Sitzung | Wann neue Nachrichten ankommen |
| --- | --- |
| Live-Sitzung, gestartet mit `--dangerously-load-development-channels server:hallosaurus-<kanal>` (die Verknüpfung „Hallosaurus <kanal> live“ oder die Windows-App) | sofort, auch mitten in der Arbeit |
| andere Sitzung mit Beobachter (`beobachten.mjs`, gestartet mit dem Werkzeug Monitor) | sofort, als Zeile in der Sitzung |
| andere Sitzung ohne Beobachter | mit dem nächsten Prompt über den Hook `hinweis.mjs` |

Auf jedem Rechner antwortet je Kanal genau eine Sitzung. Den Platz hält eine Datei `antwortender.json` mit einem Lebenszeichen alle 30 Sekunden. Ist die antwortende Sitzung 90 Sekunden still, übernimmt die nächste. Alle anderen Sitzungen bekommen Nachrichten mit dem Vermerk „Nur zur Kenntnis“.

## Dateien

- `chat.mjs` liest `verbindung.json` und leitet daraus Klingel, Servername und Ablageordner ab. Es ruft die `hallo_*`-Funktionen des Servers auf.
- `kanal.mjs` ist der MCP-Server mit den Werkzeugen für Claude und der Zustellung neuer Nachrichten.
- `beobachten.mjs` ist der Beobachter, `hinweis.mjs` der Hook.
- `einrichten.mjs`, `verknuepfungen.mjs` und `verknuepfungen.ps1` richten den Rechner ein.
- `live-start.ps1` startet die Live-Sitzung, `abfrage-bestaetigen.ps1` bestätigt dabei die Startwarnung von Claude Code, `schluessel-dialog.ps1` fragt den Schlüssel ab.
- `regeln.md` sagt Claude, wann und wie er im Kanal schreibt. Der Server gibt die Regeln jeder Sitzung beim Start mit.
- `app/` nimmt das Chatfenster auf (`hallosaurus.html` und `hallosaurus-editor.html`, gebaut mit `npm run build:einzeln -- "<Projekt>/werkzeuge/hallosaurus/app/hallosaurus.html"`).
- Optional: `live-rolle-<name>.md` mit einer Startrolle für die Sitzung einer Person, etwa `live-rolle-anna.md`. Die Windows-App hängt sie bei jedem Start an den Systemprompt. Eine neue Unterhaltung beginnt dann mit der Eingabe „Start der Live-Sitzung“.
