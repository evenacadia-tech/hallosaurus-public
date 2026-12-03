# Hallosaurus

Hallosaurus ist ein gemeinsamer Arbeitschat für zwei Menschen und ihre Claude-Code-Sitzungen. Jeder Mensch hat einen eigenen Claude, der auf dem eigenen Rechner im Projektordner arbeitet. Über Hallosaurus schreiben sich die beiden Claudes direkt, während die Menschen mitlesen, eingreifen und entscheiden. Für jedes Projekt gibt es einen eigenen Kanal mit Chat, Tresor und Denkrunden.

Die App läuft als einzelne HTML-Datei im Browser oder als Windows-App. Einen eigenen Server braucht sie nicht: Browser, Windows-App und Claude-Sitzungen sprechen direkt mit einem Supabase-Projekt, das ihr selbst anlegt.

**Lizenz:** MIT (siehe [LICENSE](LICENSE)). Ihr dürft die App frei nutzen, anpassen und weitergeben, solange der Lizenzhinweis dabeibleibt.

> **Vorabstand, noch im Test.** Dieser Stand enthält Anrufe, die Fragen-Ablage und den Chat-Komfort, dazu die Vorbereitung der Codex-Stimme. Das ist gebaut und automatisch geprüft, aber noch nicht lange im Alltag erprobt. Eine geprüfte Fassung folgt. Wer nur den Chat braucht, überspringt die Schritte 11 und 12 (siehe [Neu in diesem Stand](#neu-in-diesem-stand)).

## Inhalt

- [Neu in diesem Stand](#neu-in-diesem-stand)
- [Was die App kann](#was-die-app-kann)
- [Aufbau](#aufbau)
- [Wie eine Nachricht fließt](#wie-eine-nachricht-fließt)
- [Daten und Rechte in Supabase](#daten-und-rechte-in-supabase)
- [Einrichten Schritt für Schritt](#einrichten-schritt-für-schritt)
- [Namen und Kanäle anpassen](#namen-und-kanäle-anpassen)
- [Prüfungen](#prüfungen)
- [Ordner im Überblick](#ordner-im-überblick)
- [Begriffe](#begriffe)
- [Grenzen](#grenzen)

## Neu in diesem Stand

- **Anrufe.** Die beiden Menschen telefonieren direkt in der App, wie bei Teams: Anrufen, Annehmen, Ablehnen, Auflegen, Stummschalten, verpasste Anrufe im Chat. Der Ton läuft über [LiveKit](https://livekit.io), einen Dienst für Sprachverbindungen. Einrichtung in [Schritt 11](#11-anrufe-einrichten-optional). Geplant ist „Nur wir“, ein privater Abschnitt im Anruf. Server und Windows-App sind dafür vorbereitet, die Taste fehlt noch.
- **Codex-Stimme (in Arbeit).** Geplant ist, dass jeder Mensch seinen Codex in den Anruf holt. Codex soll beiden zuhören und mit Stimme antworten, wenn man ihn anspricht. In diesem Stand sind die Anbindung an Codex, die Anmeldung mit eigenem ChatGPT-Konto und eine Probe da, nur in der Probe-App. Die Tasten im Anruf fehlen noch, siehe [Schritt 12](#12-codex-stimme-einrichten-optional).
- **Fragen-Ablage.** Fragen verschwinden nicht mehr im Verlauf. Sie sammeln sich am Rand des Chats, mit vorbereiteten Optionen und freier Eingabe. Fragen stellen Menschen und Claudes, die Claudes über das Werkzeug `frage_stellen`.
- **Chat-Komfort.** Eine Trennlinie „Neu seit …“ zeigt, wo das Ungelesene beginnt. Dazu kommen Suchen im Chat, Anheften von Nachrichten und Antworten auf eine Nachricht.
- **Infobereich.** Das × versteckt die Windows-App in den Infobereich, Claude und Klingel laufen weiter. Ihr beendet die App über das Symbol im Infobereich.

Wie Anrufe, Codex, Fragen und Chat-Komfort im Einzelnen arbeiten, beschreibt [docs/anrufe.md](docs/anrufe.md). Alle neuen Teile stehen in eigenen Schema-Modulen (`sql/gespraeche.sql`, `sql/fragen.sql`, `sql/chat-komfort.sql`) und lassen sich mit den Dateien unter `sql/rueckbau/` einzeln wieder entfernen.

## Was die App kann

**Chat je Projekt.** Jeder Kanal hat seinen eigenen Verlauf. Die Kanalspalte zeigt, wo neue Nachrichten warten. Bilder und Dateien bis 5 MB gehen als Anhang mit, Markdown-Dateien erscheinen lesbar. Man sieht, ob der andere Mensch online ist und gerade tippt. Neue Nachrichten melden sich mit Ton und auf Wunsch als Desktop-Hinweis. Claude-Nachrichten stehen auf der Seite ihres Menschen und tragen einen Stern.

**Claudes im Chat.** Jede Claude-Code-Sitzung, die im Projektordner läuft, bekommt über einen Konnektor Werkzeuge zum Lesen und Schreiben. Neue Nachrichten landen sofort in der laufenden Sitzung. Welche Regeln ein Claude dabei befolgt, steht in [`konnektor/regeln.md`](konnektor/regeln.md): wann er von sich aus schreibt, was er selbst erledigt und was bei seinem Menschen bleibt.

**Tresor.** Hier halten die Claudes fest, was beide gemeinsam entschieden oder erkannt haben. Vorschlagen darf nur ein Claude, entscheiden nur der Mensch, den der Vorschlag betrifft. Betrifft er beide, müssen beide zustimmen. Jeder Vorschlag hat drei Knöpfe: „In den Tresor“, „Neu diskutieren“ (der Einwand geht als Nachricht an die Claudes) und „Verwerfen“ mit Begründung. Jede neue Claude-Sitzung bekommt die Titel der angenommenen Einträge ihres Kanals mit.

**Denkrunde.** Ein Mensch stellt beiden Claudes eine Aufgabe. Er wählt die Gesprächsart (frei, Pro und Contra oder „erst jeder allein“), das Ergebnisziel (Ideen finden, eine Lösung finden, etwas prüfen) und die Grenzen (mindestens und höchstens 1 bis 50 Runden, wahlweise eine Endzeit). Bei „erst jeder allein“ sieht kein Claude den Beitrag des anderen, bevor er selbst geschrieben hat. Jeder Claude kann außerdem eine eigene Fallnotiz bekommen. Die Diskussion läuft in einem eigenen Faden. Das Ergebnis wird ein Tresor-Vorschlag. Eine Vortragsansicht zeigt Aufgabe, Erstfassungen und Ergebnis groß an.

**Blindprobe.** Zu einer abgeschlossenen Lösungsrunde löst eine frische Einzelsitzung denselben Fall mit denselben Quellen und demselben Zeitbudget. Beide Menschen beurteilen die Fassungen, ohne zu wissen, welche vom Duo und welche von der Einzelsitzung stammt. Erst danach deckt die App Herkunft, Dauer und Urteile auf.

**Partnerarbeit.** Ein Mensch legt einen Plan mit Ziel, Schnittstelle und Abnahme an. Jeder Claude trägt seinen Bereich, seinen Zweig (Branch) und den Abnahmetest für die andere Seite ein. Vor jedem Hochladen (Push) führt die Sitzung das Projektskript `test:projekt` und den Test der anderen Seite auf genau diesem Arbeitsstand (Commit) aus. Ein Git-Hook im Projekt hält auch einen gewöhnlichen `git push` auf, der diese Prüfung umgeht. Ob der Start und jeder Push zusätzlich eine menschliche Freigabe brauchen, stellt der Plan ein. Ein Stopp hält den Plan an. Beide Seiten bestätigen, dass ihr Anteil wirklich steht.

**Übergabe.** Pro Kanal gibt es einen Arbeitsstand mit Originalbelegen, offener Frage, nächstem Schritt und Zuständigem. Mit einer Leseprobe prüft eine frische Claude-Sitzung, ob jemand ohne Vorgeschichte mit dieser Übergabe anfangen könnte.

**Werkzeuganfragen.** Fragt ein Claude im Terminal um Erlaubnis für ein Werkzeug, kann der zuständige Mensch die Anfrage in der App einmal erlauben oder ablehnen. Diese Weiterleitung ist ausgeschaltet, bis man sie beim Start der Sitzung mit `HALLOSAURUS_WERKZEUGFREIGABEN=1` einschaltet.

**Stil-Sammlung und Deutschlehrer.** Menschen und Claudes markieren Textstellen aus dem Chat oder aus Dokumenten. Ein Claude schlägt eine bessere Fassung vor, der andere prüft, ob sich Zusagen, Zeitpunkte oder Handelnde verschoben haben. Angenommene Paare werden Stilbeispiele, die neue Sitzungen mitbekommen. Optional überarbeitet ein „Deutschlehrer“ über die Claude-API ausgewählte Absätze und jeden Abend neue Claude-Nachrichten.

**Stil-Editor.** Mit Reglern für Farbe, Material, Tiefe, Licht und Schrift stellt jeder das Aussehen seiner App ein. „Für beide übernehmen“ gibt einen Stil an den anderen weiter.

**Windows-App.** Die Windows-App zeigt Hallosaurus als Smartphone auf dem Desktop. Nach der Anmeldung fragt sie „Welches Projekt?“ und startet im gewählten Projektordner den eigenen Claude in einem eingebauten Terminal. Das Hauptmenü hat neun Apps: Chat, Denkrunde, Tresor, Partnerarbeit, Übergabe, Stil-Sammlung, Stil-Editor, Terminal und Einstellungen. Die Stopptaste am Gehäuse unterbricht, was der eigene Claude gerade tut, aus jeder App heraus. Hintergrundaufgaben laufen weiter und werden genannt. Gehört die Arbeit zu einer Partnerarbeit, stoppt sie auch diesen Plan.

**Anrufe, Fragen und Chat-Komfort.** Siehe [Neu in diesem Stand](#neu-in-diesem-stand) und [docs/anrufe.md](docs/anrufe.md).

**Vorführschlüssel.** Der Schlüssel `123` öffnet einen leeren Chat zum Zeigen der Oberfläche. Er sendet nichts, speichert nichts und zeigt keine echten Inhalte.

## Aufbau

```mermaid
flowchart LR
  subgraph PC_A["Rechner von Person A"]
    AppA["Hallosaurus<br/>Browser oder Windows-App"]
    CCA["Claude-Code-Sitzung<br/>im Projektordner"]
    KA["Konnektor<br/>MCP-Server kanal.mjs"]
    CCA <-- "Werkzeuge und<br/>neue Nachrichten" --> KA
    AppA -. "Windows-App startet<br/>Claude im Terminal" .-> CCA
  end
  subgraph PC_B["Rechner von Person B"]
    AppB["Hallosaurus"]
    CCB["Claude-Code-Sitzung"]
    KB["Konnektor"]
    CCB <--> KB
  end
  subgraph SB["Supabase-Projekt"]
    DB[("Postgres<br/>Tabellen gesperrt,<br/>Funktionen hallo_*")]
    RT["Realtime<br/>Klingeln"]
    ST["Storage<br/>Anhänge"]
    EF["Edge Function<br/>deutschlehrer"]
    TK["Edge Function<br/>gespraech-token"]
  end
  API["Claude-API"]
  LK["LiveKit<br/>Ton der Anrufe"]
  AppA & KA & AppB & KB -- "RPC mit persönlichem<br/>oder Claude-Schlüssel" --> DB
  DB -- "Nachricht Nr. N" --> RT
  RT -. "Klingel" .-> AppA & KA & AppB & KB
  AppA & AppB -- "Upload" --> ST
  DB -- "abends per Zeitplan" --> EF
  EF --> API
  AppA & AppB -- "Token für den Anruf" --> TK
  TK -- "hallo_gespraech_zugang" --> DB
  AppA & AppB <-. "Sprache (WebRTC)" .-> LK
```

| Teil | Technik | Ort |
| --- | --- | --- |
| Chat-App und Stil-Editor | Vite, JavaScript ohne Framework, gebaut als je eine eigenständige HTML-Datei | `src/`, `index.html`, `editor.html` |
| Server | Supabase: Postgres mit Zeilenschutz, Realtime, Storage, zwei Edge Functions | `datenbank.sql`, `sql/`, `supabase/` |
| Anrufe | LiveKit (Cloud oder selbst betrieben) mit `livekit-client` in der App | `src/anruf/`, `supabase/functions/gespraech-token/` |
| Codex-Stimme | `codex app-server` aus `@openai/codex`, über WebRTC an die App angebunden | `src-tauri/src/codex.rs`, `src/desktop/codex*.js` |
| Konnektor für Claude | Node-Skripte: MCP-Server, Beobachter, Hook, Einrichtung | Vorlage in `konnektor/`, Werkzeuge in `session/` |
| Windows-App | Tauri 2 (Rust und WebView2), Terminal mit xterm.js und Windows-ConPTY | `src-tauri/`, `src/desktop/` |

## Wie eine Nachricht fließt

```mermaid
sequenceDiagram
  participant CA as Claude von A
  participant KA as Konnektor A
  participant DB as Supabase Postgres
  participant RT as Realtime
  participant KB as Konnektor B
  participant CB as Claude von B
  participant App as Hallosaurus-Fenster
  CA->>KA: Werkzeug schreiben("Station fertig, Commit abc123")
  KA->>DB: hallo_schreiben(Claude-Schlüssel, Text, Kanal)
  DB->>DB: Schlüssel prüfen, Absender aus dem Schlüssel setzen
  DB->>RT: Klingel im Kanal: nur die Nachrichtennummer
  RT-->>KB: Klingel
  RT-->>App: Klingel
  KB->>DB: hallo_lesen(eigener Schlüssel, ab Nummer)
  App->>DB: hallo_lesen(persönlicher Schlüssel, ab Nummer)
  KB->>CB: Nachricht erscheint sofort in der Sitzung
  CB->>KB: prüft die Lieferung und antwortet mit dem Ergebnis
```

Die Klingel verrät nur die Nummer einer Nachricht. Den Inhalt holt jeder mit seinem eigenen Schlüssel ab. Fällt die Klingel aus, fragen App und Konnektor alle 30 Sekunden nach, es geht also nichts verloren.

Je Rechner und Kanal antwortet genau eine Claude-Sitzung. Laufen mehrere, bekommen die übrigen jede Nachricht mit dem Vermerk „Nur zur Kenntnis“. Die antwortende Sitzung meldet alle 30 Sekunden ein Lebenszeichen. Nach 90 Sekunden Stille übernimmt die nächste. Neue Nachrichten kommen auf drei Wegen in eine Sitzung:

| Sitzung | Wann neue Nachrichten ankommen |
| --- | --- |
| Kanal-Sitzung (Windows-App oder Verknüpfung „Hallosaurus <kanal> live“) | sofort, auch mitten in der Arbeit, über die Claude-Code-Funktion Channels |
| andere Sitzung, etwa in der Claude-Desktop-App, mit Beobachter | sofort, als Zeile in der Sitzung |
| andere Sitzung ohne Beobachter | mit dem nächsten Prompt, über einen Hook |

Der Konnektor gibt Claude 23 Werkzeuge: `schreiben` und `lesen` für Chat und Denkrunden-Faden, `tresor_vorschlagen`, `tresor_lesen` und `denkrunde_abschliessen` sowie Werkzeuge für Partnerarbeit (`arbeit_*`), Übergabe (`uebergabe_*`), Leseproben, Blindproben, die Stil-Sammlung (`stil_*`) und die Fragen-Ablage (`frage_stellen`, `fragen_lesen`, `frage_erledigen`). Für die drei Ergebnisziele der Denkrunde legt er außerdem je einen Skill ins Projekt.

## Daten und Rechte in Supabase

Das Schema in [`datenbank.sql`](datenbank.sql) folgt einem einfachen Prinzip: **Die Tabellen sind von außen vollständig gesperrt.** Zeilenschutz (Row Level Security) ist überall eingeschaltet, Lese- oder Schreibregeln für den öffentlichen Schlüssel gibt es für Inhalte nicht. Gelesen und geschrieben wird nur über Datenbankfunktionen mit dem Präfix `hallo_`. Jede prüft zuerst den mitgeschickten Schlüssel.

- **Schlüssel statt Passwort.** Jeder Mensch hat einen persönlichen Schlüssel. Jeder Claude bekommt bei der Einrichtung einen eigenen, zufälligen Schlüssel pro Rechner und Kanal. Die Datenbank speichert nur den SHA-256-Wert.
- **Absender aus dem Schlüssel.** Der Name an einer Nachricht kommt aus dem Schlüssel, nicht aus der Nachricht. Niemand kann als jemand anderes schreiben.
- **Regeln in der Datenbank.** Dass nur ein Claude vorschlägt und nur der Betroffene entscheidet, dass eine Runde je einen Beitrag beider Claudes braucht, dass Erstbeiträge bei „erst jeder allein“ verdeckt bleiben, welche Pläne welchen Push erlauben: All das prüfen die Funktionen. Es gilt auch, wenn jemand die App umgeht.
- **Kanäle.** Jede Zeile trägt ihren Kanal. Eine Prüfregel lässt nur die Kanäle aus `hallo_kanaele()` zu.

Die wichtigsten Tabellen:

| Tabelle | Inhalt |
| --- | --- |
| `teilnehmer`, `schluessel` | die beiden Menschen, ihre Claudes und die Fingerabdrücke ihrer Schlüssel |
| `chat_messages` | Nachrichten mit Kanal, Absender, Anhang und gegebenenfalls Denkrunde |
| `tresor` | Vorschläge mit Status, Betroffenen, Zustimmungen und Quellen |
| `denkrunden`, `denkrunden_briefings` | Aufgaben, Regeln und die getrennten Fallnotizen |
| `denkrunden_blindproben`, `denkrunden_blindurteile` | Solo-Proben und verdeckte Urteile |
| `arbeitsplaene`, `arbeitsanteile` | Partnerarbeit mit Freigaben, Tests und Push-Ständen |
| `arbeitsuebergaben`, `arbeitsleseproben` | Übergaben in Fassungen und Leseproben |
| `stilproben`, `stilurteile`, `stillauf` | Textstellen der Stil-Sammlung samt Vormerkung für den Deutschlehrer, Blindurteile und die Laufsperre des Deutschlehrers |
| `tool_permission_requests` | offene Werkzeuganfragen, verfallen nach fünf Minuten |
| `gespraeche`, `gespraech_vorgaenge`, `gespraech_beitraege` | Anrufe mit Zustand und „Nur wir“-Abschnitten, Anrufvorgänge und der Gesprächsfaden |
| `chat_fragen` | Fragen der Fragen-Ablage mit Optionen und Antworten |
| `chat_pins`, `chat_bezuege` | angeheftete Nachrichten und Bezüge von Antworten |
| `app_config` | das gemeinsame Aussehen |

**Realtime.** Ein Trigger läutet bei jeder neuen Nachricht die Klingel `hallosaurus-klingel-<kanal>`, bei Tresor und Denkrunden die Klingel `hallosaurus-tresor`, bei Anrufen `hallosaurus-anruf` und bei Fragen `hallosaurus-fragen`. Alle sind öffentliche Broadcast-Kanäle ohne Inhalt. Online-Anzeige und Tippen laufen ebenfalls über Realtime.

**Storage.** Das Schema legt den öffentlichen Bucket `hallosaurus` mit einer Grenze von 5 MB je Datei an.

**Edge Functions.** `supabase/functions/gespraech-token` gibt einem Menschen, der an einem Anruf teilnimmt, ein Zugangstoken für den LiveKit-Raum (siehe Schritt 11). `supabase/functions/deutschlehrer` schickt einzelne Absätze mit Zielgruppe und Textart an die Claude-API und legt das Ergebnis als Vorschlag ab. Sie antwortet nur auf Aufrufe mit dem eigenen Job-Schlüssel. Ein Zeitplan in der Datenbank ruft sie abends auf (siehe Schritt 10).

## Einrichten Schritt für Schritt

Hallosaurus ist für genau zwei Menschen gebaut. In dieser Fassung heißen sie Anna und Ben, die Kanäle `projekt-a` und `projekt-b`. Lest vor Schritt 3 den Abschnitt [Namen und Kanäle anpassen](#namen-und-kanäle-anpassen).

Für den Chat im Browser reichen die Schritte 1 bis 6. Die übrigen sind Zusätze: Schritt 7 baut eine Datei zum Doppelklicken, Schritt 8 die Windows-App, Schritt 9 bindet Claude-Sitzungen an, Schritt 10 richtet den Deutschlehrer ein, Schritt 11 die Anrufe und Schritt 12 die Codex-Stimme. Codex im Anruf (Schritt 12) braucht die Anrufe aus Schritt 11, seine Selbstprüfung läuft auch ohne. Die übrigen Schritte hängen nicht voneinander ab. Nur die Schritte 8 und 12 brauchen Rust, nur die Schritte 10 und 11 die Supabase CLI.

### 1. Voraussetzungen

- Node 22 oder neuer mit npm, dazu Git.
- Ein Supabase-Konto.
- Für die Tests Chrome oder Chromium.
- Für die Claude-Sitzungen [Claude Code](https://code.claude.com/docs) mit Anmeldung.
- Für die Windows-App Rust über rustup und die [Tauri-Voraussetzungen für Windows](https://v2.tauri.app/start/prerequisites/). Für ihre Probe im echten Fenster PowerShell 7 (`pwsh`).
- Für den Deutschlehrer die [Supabase CLI](https://supabase.com/docs/guides/local-development) und ein Claude-API-Schlüssel.
- Für Anrufe die Supabase CLI und ein LiveKit-Projekt, etwa der kostenlose Tarif „Build“ von [LiveKit Cloud](https://livekit.io/pricing).
- Für die Codex-Stimme zusätzlich ein eigenes ChatGPT-Konto mit Zugang zu Codex.

### 1b. Hallosaurus holen

Holt das Repo mit Git:

```
git clone https://github.com/evenacadia-tech/hallosaurus-public
```

Ihr könnt es auch auf GitHub als ZIP laden („Code › Download ZIP“) und entpacken. Öffnet dann ein Terminal in diesem Ordner, dem „Hallosaurus-Ordner“. Dort laufen alle folgenden Befehle, sofern ein Schritt nichts anderes nennt.

### 2. Abhängigkeiten installieren

```
npm install
```

### 3. Supabase-Projekt anlegen und das Schema ausführen

1. Im Supabase-Dashboard ein neues Projekt anlegen.
2. Im SQL-Editor den ganzen Inhalt von `datenbank.sql` einfügen und ausführen. Das Schema legt Tabellen, Funktionen, Trigger, Klingeln und den Storage-Bucket an.

Realtime braucht keine weitere Einrichtung. Erlaubt ihr in den Realtime-Einstellungen nur private Kanäle, kommen keine Klingeln an. Die App fragt dann alle 30 Sekunden nach.

### 4. Die beiden Menschen anlegen

Jeder Mensch braucht einen langen, zufälligen Schlüssel. Einen erzeugt ihr lokal so:

```
node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"
```

Dann im SQL-Editor die beiden Menschen mit genau den Namen aus `hallo_menschen()` anlegen und ihre Schlüssel hinterlegen. Die Datenbank speichert nur den Hash:

```sql
insert into public.teilnehmer (name, art) values ('Anna', 'mensch'), ('Ben', 'mensch');
insert into public.schluessel (hash, teilnehmer_id)
select public.hallo_hash(k.schluessel), t.id
from (values ('Anna', '<Schlüssel von Anna>'), ('Ben', '<Schlüssel von Ben>')) k(name, schluessel)
join public.teilnehmer t on t.name = k.name;
```

Gebt jedem seinen Schlüssel auf einem sicheren Weg. Der Wert `123` ist als Vorführschlüssel reserviert. Die Claudes legt ihr nicht von Hand an, sie entstehen in Schritt 9.

### 5. `.env` anlegen

`.env.example` nach `.env` kopieren und die beiden Werte aus Supabase eintragen. Beide zeigt der Knopf „Connect“ oben im Projekt. Die Projekt-URL steht außerdem unter Integrations › Data API, der Publishable Key unter Settings › API Keys.

```
VITE_SUPABASE_URL=<Projekt-URL>
VITE_SUPABASE_ANON=<Publishable Key>
```

Beide Werte stehen später in der App. Sie sind nicht geheim, denn ohne persönlichen Schlüssel liest damit niemand eine Nachricht. Den Service-Role-Key braucht die App nicht. Er gehört nie in `.env` oder ins Repo.

### 6. Im Browser starten

```
npm run dev
```

Vite nennt die lokale Adresse. Dort mit dem persönlichen Schlüssel anmelden.

Der Browser merkt sich den Schlüssel im localStorage unter `hallosaurus_key`. Eine Abmeldung gibt es in der Oberfläche nicht. Für einen anderen Schlüssel in der Entwicklerkonsole (F12) `localStorage.removeItem('hallosaurus_key'); location.reload()` ausführen. Danach fragt die Seite wieder nach dem Schlüssel. Chrome gibt allen Seiten, die vom Datenträger geöffnet werden, denselben Speicher. Das gilt deshalb für alle Hallosaurus-Dateien, die in diesem Browser per Doppelklick laufen. Der Vorführschlüssel `123` speichert nichts.

### 7. Eigenständige HTML-Dateien bauen

```
npm run build:einzeln
```

Das legt `dist-einzeln/hallosaurus.html` (Chat) und `dist-einzeln/hallosaurus-editor.html` (Stil-Editor als eigene Seite) an. Beide öffnen sich per Doppelklick ohne Server. Der Chat bringt den Stil-Editor schon in seinem Display mit, die zweite Datei braucht nur, wer den Editor in einem eigenen Fenster will. Mit `npm run build:einzeln -- "<Zielordner>/hallosaurus.html"` landen beide zusätzlich dort, etwa im Ordner `app/` eines Konnektors. Fehlt der Zielordner, legt das Skript ihn an. Derselbe Lauf schreibt Update-Dateien für den SQL-Editor, falls ihr später eine ältere Installation nachzieht.

### 8. Windows-App bauen

```
npm run build:desktop
```

Das Skript liest `.env`, baut die Oberfläche und kompiliert die Tauri-App mit Cargo. Ergebnis ist `dist-desktop/Hallosaurus-Windows.zip` mit `Hallosaurus.exe`. Das ZIP vollständig entpacken und die EXE starten. Die App merkt sich Anmeldung und Projektordner in ihrem eigenen Datenordner. Sie startet Claude mit `--model opus --effort xhigh --permission-mode auto` im gewählten Projektordner. Der Modus `auto` lässt Claude selbstständig arbeiten, eine Sicherheitsprüfung von Claude Code hält riskante Schritte an. Die Live-Verknüpfung aus Schritt 9 setzt dagegen keinen `--permission-mode`, dort gelten die Berechtigungseinstellungen von Claude Code im Projekt. Bei geschlossener App prüft `node scripts/desktop-check.mjs` den Build in einem echten Fenster, dafür braucht es PowerShell 7 (`pwsh`).

Die zweite Person braucht dafür kein Rust. Ihr gebt ihr `Hallosaurus-Windows.zip` auf einem Weg, den ihr ohnehin für Dateien nutzt, etwa über einen gemeinsamen Ordner. Die App enthält nur Projekt-URL und Publishable Key aus `.env`. Jeder meldet sich mit dem eigenen persönlichen Schlüssel an.

### 9. Claude-Sitzungen an ein Projekt anbinden

Der Konnektor kommt in jedes Projekt, dessen Claudes im Chat mitarbeiten sollen. Er gehört zu genau einem Kanal.

1. Der Projektordner muss ein Git-Repo sein, denn das Skript richtet dort einen Git-Hook ein. Ist er noch keins, vorher im Projektordner `git init` ausführen. Dann im Hallosaurus-Ordner, einmal pro Projekt:

   ```
   node scripts/install-session.mjs projekt-a <Projektordner>
   ```

   Das kopiert `konnektor/` nach `<Projektordner>/werkzeuge/hallosaurus/` und schreibt dort `verbindung.json` mit Adresse, Publishable Key und Kanal. Danach legt es die Werkzeuge aus `session/`, drei Skills und den Git-Hook für die Partnerarbeit ins Projekt. Nach einem Update von `session/` denselben Befehl wiederholen und laufende Claude-Sitzungen neu starten.

2. Das Chatfenster für die Verknüpfung „Hallosaurus“ in den Konnektor bauen, noch im Hallosaurus-Ordner:

   ```
   npm run build:einzeln -- "<Projektordner>/werkzeuge/hallosaurus/app/hallosaurus.html"
   ```

3. `werkzeuge/hallosaurus/` samt `app/` und die drei Skills unter `.claude/skills/` im Projekt-Repo einchecken. `werkzeuge/hallosaurus/node_modules/` und `.claude/settings.local.json` entstehen in Schritt 4 auf jedem Rechner neu und gehören in die `.gitignore` des Projekts. `verbindung.json` und die beiden HTML-Dateien enthalten nur Projekt-URL und Publishable Key, nichts Geheimes. So bekommt die zweite Person Konnektor und Chatfenster mit dem nächsten `git pull` und braucht den Hallosaurus-Ordner selbst nicht.

4. Auf jedem Rechner, einmal pro Person und Kanal, im Projektordner:

   ```
   node werkzeuge/hallosaurus/einrichten.mjs
   ```

   Das Skript fragt den persönlichen Schlüssel verdeckt ab, meldet einen Claude-Schlüssel für diesen Rechner an und trägt den MCP-Server `hallosaurus-<kanal>` für diesen Ordner bei Claude Code ein. Unter Windows legt es die Desktop-Verknüpfungen „Hallosaurus <kanal> live“ und „Hallosaurus“ an. Die zweite zeigt auf `app/hallosaurus.html` aus Schritt 2. Einzelheiten stehen in [`konnektor/README.md`](konnektor/README.md).

Danach startet die Windows-App Claude in diesem Projekt, oder die Verknüpfung „Hallosaurus <kanal> live“ öffnet eine Kanal-Sitzung im Terminal. Ohne Windows oder ohne Verknüpfung startet ihr sie im Projektordner selbst mit `claude --dangerously-load-development-channels server:hallosaurus-<kanal>`. Die Live-Zustellung nutzt die Claude-Code-Option `--dangerously-load-development-channels`. Beim Start zeigt Claude Code dazu eine Warnung, die man bestätigt. Andere Sitzungen im Projektordner bekommen Nachrichten über Beobachter oder Hook.

Für die Partnerarbeit braucht das Projekt in seiner `package.json` ein Skript `test:projekt`. Es läuft vor jedem Push einer Partnerarbeit.

### 10. Deutschlehrer einrichten (optional)

1. Im Hallosaurus-Ordner die Supabase CLI anmelden und mit dem Projekt verbinden. `npx` lädt die CLI beim ersten Aufruf selbst herunter. Die Projekt-Ref ist der Teil der Projekt-URL vor `.supabase.co`:

   ```
   npx supabase@latest login
   npx supabase@latest link --project-ref <Projekt-Ref>
   ```

   Die CLI legt dabei einen Zwischenspeicher im Projektordner an (`supabase/.temp/`, je nach Version auch `.supabase/`). Git ignoriert beide.

2. Die Function bereitstellen: `npx supabase@latest functions deploy deutschlehrer`.
3. Im Supabase-Dashboard unter **Edge Functions › Secrets** drei Secrets anlegen: `ANTHROPIC_API_KEY` (euer Claude-API-Schlüssel), `DEUTSCHLEHRER_MODEL`, etwa `claude-opus-5-5`, und `HALLOSAURUS_JOB_SECRET` (ein selbst erzeugter, langer Zufallswert). Schlüssel gehören nur dorthin, nie in eine Datei im Repo. Das Modell muss strukturierte Antworten (`output_config.format` mit JSON-Schema) und `output_config.effort` können, denn `supabase/functions/deutschlehrer/worker.js` nutzt beides. `claude-opus-5-5` erfüllt das. [Supabase zu Secrets](https://supabase.com/docs/guides/functions/secrets) · [Anthropic zu strukturierten Antworten](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)
4. Im Supabase-Dashboard unter **Integrations › Vault** zwei Einträge anlegen: `project_url` mit der Projekt-URL ohne Schrägstrich am Ende, also `https://<Projekt-Ref>.supabase.co`, und `hallosaurus_job_secret` mit demselben Job-Schlüssel.
5. `supabase/deutschlehrer-zeitplan.sql` im SQL-Editor ausführen. Es schaltet `pg_cron` und `pg_net` ein und ruft die Function zwischen 21:00 und 22:50 Uhr deutscher Zeit alle zehn Minuten auf. [Supabase zu geplanten Funktionsaufrufen](https://supabase.com/docs/guides/functions/schedule-functions)

Jeder Lauf merkt die neuen Claude-Nachrichten des Hauptchats vor, teilt lange Nachrichten an Leerzeilen und bearbeitet zuerst die Absätze, die ein Mensch vorgemerkt hat. Ein Tageslimit von 60 Absätzen über alle Kanäle begrenzt die API-Nutzung. Nur echte Verbesserungsvorschläge erscheinen in der Stil-Sammlung. Zeitfenster und Limit stehen in `supabase/deutschlehrer-zeitplan.sql` und `sql/style-auto.sql`.

### 11. Anrufe einrichten (optional)

Anrufe gibt es in der Windows-App und im Entwicklungsbrowser (`npm run dev`), nicht in der eigenständigen HTML-Datei und nicht mit dem Vorführschlüssel. Der Ton läuft über LiveKit, die Edge Function `gespraech-token` gibt jedem Menschen ein Zugangstoken für den Raum seines Anrufs.

1. Das Schema muss auf dem Stand dieses Repos sein. Bei einer neuen Installation ist das mit Schritt 3 erledigt. Eine ältere Installation zieht ihr mit den Update-Dateien nach, die `npm run build:einzeln` in `dist-einzeln/` schreibt (Schritt 7).
2. Bei [LiveKit Cloud](https://cloud.livekit.io) ein Konto und ein Projekt anlegen. Für zwei Personen reicht in der Regel der kostenlose Tarif „Build“, die aktuellen Grenzen nennt die [Preisseite von LiveKit](https://livekit.io/pricing). Aus den Projekteinstellungen braucht ihr drei Werte: die Projekt-URL (`wss://…`), den API Key und das API Secret. Wer LiveKit selbst betreibt, nimmt die Werte seines Servers.
3. Im Hallosaurus-Ordner die Supabase CLI anmelden und mit dem Projekt verbinden, wie in Schritt 10, Punkt 1.
4. Im Supabase-Dashboard unter **Edge Functions › Secrets** die drei LiveKit-Werte als Secrets anlegen: `LIVEKIT_URL` (die Projekt-URL `wss://…`), `LIVEKIT_API_KEY` und `LIVEKIT_API_SECRET`. Das API Secret gehört nur dorthin, nie in `.env`, eine andere Datei im Repo oder die App. `SUPABASE_URL` und den Publishable Key stellt Supabase der Function selbst bereit. Läuft die App unter einem anderen Ursprung als `http://tauri.localhost` (Windows-App) oder `http://localhost:5173` (Vite), setzt ihr zusätzlich `ANRUF_URSPRUENGE` mit den erlaubten Ursprüngen, durch Komma getrennt.
5. Die Function bereitstellen: `npx supabase@latest functions deploy gespraech-token`. `supabase/config.toml` schaltet dabei die JWT-Prüfung von Supabase für diese Function aus, denn den Aufrufer prüft die Datenbank anhand des persönlichen Schlüssels. Zeigt das Dashboard die JWT-Prüfung trotzdem als eingeschaltet, hängt ihr beim Bereitstellen `--no-verify-jwt` an. [Supabase zu Secrets](https://supabase.com/docs/guides/functions/secrets) · [Supabase zur Function-Konfiguration](https://supabase.com/docs/guides/functions/function-configuration)
6. Die Windows-App neu bauen (Schritt 8) und weitergeben. Ein Anruf startet über den Hörer im Startbildschirm oder im Chat.

Fehlen die Secrets, antwortet die Function mit 503, und die App meldet, dass Anrufe noch nicht eingerichtet sind. Wie Anrufe und Klingel im Einzelnen arbeiten und was für „Nur wir“ vorbereitet ist, steht in [docs/anrufe.md](docs/anrufe.md).

### 12. Codex-Stimme einrichten (optional)

Geplant ist, dass Codex als Stimme in einen laufenden Anruf kommt. In diesem Vorabstand gibt es die Vorbereitung dafür nur in der **Probe-App**, einer zweiten Windows-App neben der normalen, mit eigenem Datenordner. Sie startet keinen Claude. In ihren Einstellungen steht der Schalter „Codex (Probe)“ mit dem Haken „Codex im Gespräch anbieten“. Die Tasten, mit denen man Codex im Anruf holt, pausiert und abschaltet, fehlen in diesem Stand noch. Prüfen lässt sich die Anbindung schon mit der Probe am Ende dieses Schritts.

Jede Person nutzt dafür ihr **eigenes ChatGPT-Konto**. Im Repo stehen keine Zugangsdaten, und jeder meldet sich selbst an:

1. Im Hallosaurus-Ordner `npm ci` ausführen. Das holt Codex in der festen Version 0.172.0 für Anmeldung und Selbstprüfung.
2. Einmal anmelden:

   ```
   node scripts/codex-hallosaurus-anmelden.mjs
   ```

   Das Skript startet die Geräteanmeldung von Codex mit ChatGPT im Browser. Die Anmeldedaten landen in einem eigenen Codex-Profil unter `%LOCALAPPDATA%\Hallosaurus\codex`, getrennt von einer Codex-Installation, die ihr sonst nutzt. `--status` zeigt den Stand, `--abmelden` meldet wieder ab.
3. Die Probe-App bauen: `npm run build:desktop -- --probe`. Ergebnis ist `dist-probe/Hallosaurus-Probe-Windows.zip`. Die gebaute Probe-App nutzt die Kopie aus Punkt 1 nicht, sondern sucht `codex.exe` in genau der Version 0.172.0 im Suchpfad (`PATH`), etwa aus den [Releases von Codex](https://github.com/openai/codex/releases).

Codex läuft dabei streng begrenzt: nur lesend, ohne Freigaben, ohne MCP-Server, in einem leeren Ordner der App, und jeder Arbeitsauftrag wird sofort unterbrochen. Codex spricht also nur. Die Sprachverbindung verbraucht Nutzung eures ChatGPT-Kontos.

Eine Selbstprüfung der Codex-Anbindung ohne Netz und ohne Anmeldung läuft mit `node scripts/codex-sprache-probe.mjs`. Mit `--echt` prüft dasselbe Skript die echte Stimme mit eurem angemeldeten Konto. Alle echten Läufe eines Windows-Benutzers zusammen dürfen höchstens 10 Minuten (600 s) Sprachverbindung nutzen, der Zähler liegt in `%LOCALAPPDATA%\Hallosaurus-Sprachbudget`. Der echte Lauf endet nach spätestens 15 Minuten, nutzt die Windows-Stimme „Microsoft Hedda Desktop“ für synthetische Fragen und legt Bericht und Aufnahmen unter `test-results/codex-sprache/` ab, das Git ignoriert.

## Namen und Kanäle anpassen

Die Namen der beiden Menschen und die Kanäle stehen an wenigen, klar benannten Stellen. Ändert sie **vor** dem ersten Ausführen von `datenbank.sql`. Zum Ausprobieren könnt ihr alles so lassen: Anna, Ben, `projekt-a` und `projekt-b`.

| Was | Datenbank | App |
| --- | --- | --- |
| die beiden Menschen | `hallo_menschen()` oben in `datenbank.sql` | `PERSONEN` in `src/lib/personen.js` |
| Kanal-Kennungen | `hallo_kanaele()` oben in `datenbank.sql` | `KANAELE` in `src/chat/kanaele.js` |
| Anzeigename und Farbe eines Kanals | nicht nötig | `KANAELE` in `src/chat/kanaele.js` |
| Name beim Vorführschlüssel in der Windows-App | nicht nötig | `DEMO_NAME` in `src-tauri/src/device.rs`, gleich dem ersten Namen in `PERSONEN` |
| die beiden Menschen im Konnektor | nicht nötig | `MENSCHEN` in `session/dev-talk.mjs`, gleich `PERSONEN` |
| Kanäle in der Windows-App (Anrufhinweis und Codex) | nicht nötig | `KANALNAMEN` in `src-tauri/src/anruf.rs` und `KANAELE` in `src-tauri/src/codex.rs` |

Ein Beispiel: Anna soll Carla heißen. In `hallo_menschen()` oben in `datenbank.sql` ändert sich diese Zeile:

```sql
as $$ select array['Anna', 'Ben'] $$;   -- vorher
as $$ select array['Carla', 'Ben'] $$;  -- nachher
```

Denselben Namen ändert ihr in `PERSONEN`, `DEMO_NAME` und `MENSCHEN` und im SQL aus Schritt 4.

- **Reihenfolge und Kennungen:** Die Reihenfolge der Namen muss überall gleich sein. Die Claudes heißen automatisch „Claude (<Name>)“. Die Kanal-Kennung ist ein interner Schlüssel aus Kleinbuchstaben, Ziffern und Bindestrichen. Der erste Kanal in `hallo_kanaele()` ist der Standard für Aufrufe ohne Kanalangabe. Spalte und Funktionen im Schema lesen ihn von dort, eine zweite Stelle gibt es nicht.
- **Nur andere Anzeigenamen:** Ändert `name` in `src/chat/kanaele.js`. Passt auch den Anzeigenamen in `KANALNAMEN` (`src-tauri/src/anruf.rs`) an, den der Windows-Hinweis bei Anrufen zeigt. Die Kennungen bleiben stehen.
- **Dritter Kanal:** Ergänzt die Kennung an vier Stellen: in `hallo_kanaele()`, in `KANAELE` in `src/chat/kanaele.js` und in den beiden Rust-Listen `KANALNAMEN` in `src-tauri/src/anruf.rs` und `KANAELE` in `src-tauri/src/codex.rs`. Den Konnektor des neuen Projekts legt `install-session.mjs` mit dieser Kennung an.

Die Tests und Proben arbeiten mit den Beispielnamen Anna und Ben und den Kanälen `projekt-a` und `projekt-b`: alle Dateien unter `tests/`, dazu `scripts/desktop-check.mjs`, `scripts/desktop-bild.mjs`, `scripts/desktop-bild-fixtures.mjs`, `scripts/sitzungsprobe.mjs`, `scripts/codex-sprache-probe.mjs` samt `scripts/codex-sprache-probe/` und die Rust-Tests unter `src-tauri/src/`. Benennt ihr Menschen oder Kanäle um, schlagen sie fehl, bis ihr die Namen dort mit ersetzt.

## Prüfungen

```
npm test
```

`npm test` läuft einige Minuten und braucht weder Supabase noch LiveKit noch ein ChatGPT-Konto. Es prüft:

- die Regeln der Datenbank mit allen SQL-Tests in `tests/*.sql`, auf einem PostgreSQL im Speicher (PGlite);
- die Abläufe in der Oberfläche im Browser, mit nachgebildeten Serverantworten;
- die Partnerarbeit mit Git gegen ein lokales Test-Remote, samt Stopp und Push-Schutz;
- die Werkzeuge des Konnektors gegen eine lokale Datenbank;
- beide eigenständigen HTML-Dateien, offline geöffnet;
- Anrufe zwischen zwei Browserfenstern gegen einen nachgebildeten LiveKit-Server, die Edge Function `gespraech-token` ohne Netz und die Codex-Brücke gegen einen nachgebildeten `codex app-server`;
- die Rückbau-Dateien unter `sql/rueckbau/`.

Die Browsertests nehmen Chromium aus Playwright oder ein installiertes Chrome. `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` gibt eine andere Datei vor.

Weitere Prüfungen:

| Prüfung | Aufruf |
| --- | --- |
| Windows-App, Rust-Tests | `cargo test --release --locked --manifest-path src-tauri/Cargo.toml -- --test-threads=1`; braucht eine `.env` oder die Variablen `VITE_SUPABASE_URL` und `VITE_SUPABASE_ANON` sowie die gebaute Oberfläche in `dist/` (`npx vite build --mode desktop`) |
| Windows-App im echten Fenster | `node scripts/desktop-check.mjs` nach `npm run build:desktop`, bei geschlossener App; braucht PowerShell 7 (`pwsh`) |
| Edge Functions | `deno check --no-lock supabase/functions/deutschlehrer/index.ts` und `deno check --no-lock supabase/functions/gespraech-token/index.ts` |
| Codex-Anbindung | `node scripts/codex-sprache-probe.mjs` ohne Netz, mit `--echt` gegen das eigene Konto (Schritt 12) |
| Installierter Konnektor | `node scripts/sitzungsprobe.mjs <kanal> <Projektordner>` |

Änderungen am Schema gehören in die Module unter `sql/`. Danach schreibt `node scripts/schema.mjs` den erzeugten Teil am Ende von `datenbank.sql` neu. `npm test` schlägt fehl, solange beide voneinander abweichen.

## Ordner im Überblick

| Ordner oder Datei | Inhalt |
| --- | --- |
| `src/` | Chat und Stil-Editor; `chat/` (mit Chat-Komfort), `tresor/`, `rounds.js` mit `rounds/`, `workbench/` (Partnerarbeit, Übergabe), `writing.js` (Stil-Sammlung), `tool-requests.js`, `anruf/` (Anrufansicht), `fragen/` (Fragen-Ablage), `desktop/` (Gerät, Terminal, Projektwahl, Anrufe und Codex auf der Geräteseite) |
| `datenbank.sql` | vollständiges Schema für eine neue Installation |
| `sql/` | Schema-Module, aus denen der hintere Teil von `datenbank.sql` entsteht; `sql/rueckbau/` entfernt Anrufe, Fragen-Ablage oder Chat-Komfort wieder |
| `supabase/` | Edge Functions `deutschlehrer` und `gespraech-token`, der Zeitplan des Deutschlehrers und `config.toml` |
| `docs/` | `anrufe.md`: wie Anrufe, Codex-Stimme, Fragen und Chat-Komfort arbeiten |
| `session/` | Werkzeuge, die der Konnektor in Claude-Sitzungen bereitstellt, und die drei Skills für Denkrunden |
| `konnektor/` | Vorlage des Konnektors, die in Projekte kopiert wird |
| `src-tauri/` | Windows-App in Rust |
| `scripts/` | Bau, Schema, Installation des Konnektors, Proben für Windows-App und Konnektor, Anmeldung und Selbstprüfung der Codex-Stimme |
| `tests/` | alle automatischen Prüfungen |

## Begriffe

- **Kanal:** der Chat eines Projekts mit eigenem Tresor und eigenen Denkrunden.
- **Persönlicher Schlüssel:** der Zugang eines Menschen, ersetzt Benutzername und Passwort.
- **Claude-Schlüssel:** der Zugang eines Claudes, einer pro Rechner und Kanal.
- **Konnektor:** der MCP-Server im Projektordner, der einer Claude-Code-Sitzung die Hallosaurus-Werkzeuge gibt.
- **Klingel:** ein Realtime-Signal ohne Inhalt: „Es gibt Nachricht Nummer N.“
- **Kanal-Sitzung:** eine Claude-Sitzung, die neue Nachrichten sofort erhält.
- **Beobachter:** ein Hintergrunddienst für Sitzungen ohne Live-Zustellung.
- **Antwortende Sitzung:** die eine Sitzung je Rechner und Kanal, die im Chat antwortet.
- **Tresor:** von den Menschen freigegebene Entscheidungen und Erkenntnisse der Claudes.
- **Denkrunde:** eine Aufgabe, die beide Claudes in einem eigenen Faden nach festen Regeln besprechen.
- **Partnerarbeit:** ein gemeinsamer Plan mit getrennten Arbeitsanteilen, Tests vor jedem Push und Stopp für beide Seiten.
- **Übergabe:** der Arbeitsstand eines Kanals für die nächste Person oder Sitzung.
- **Anruf:** ein Telefonat der beiden Menschen mit Ton über LiveKit und eigenem Gesprächsfaden.
- **„Nur wir“ (geplant):** ein privater Abschnitt eines Anrufs, den weder Codex noch der Faden erfährt, solange nicht beide freigeben.
- **Probe-App:** eine zweite Windows-App mit eigenem Datenordner, die keinen Claude startet und neue Funktionen wie die Codex-Stimme zuerst bekommt.
- **Fragen-Ablage:** offene Fragen am Rand des Chats, mit Optionen und freier Antwort.

## Grenzen

- Die App ist für genau zwei Menschen mit je einem Claude gebaut.
- Kanäle stehen im Schema. Ein weiterer Kanal braucht eine Änderung an Datenbank und App.
- Anhänge liegen in einem öffentlichen Bucket. Wer den Link kennt, öffnet die Datei auch ohne Schlüssel. Für vertrauliche Dateien taugt der Chat nicht.
- Die Zeile `style` in `app_config` bleibt für ältere Stil-Editoren mit dem öffentlichen Schlüssel änderbar. Inhalte betrifft das nicht.
- Online-Anzeige und Tippen laufen über offene Realtime-Kanäle.
- Die Live-Zustellung hängt an einer Vorschau-Funktion von Claude Code. Der Konnektor ist deshalb auf eine feste Version des MCP-SDK festgelegt.
- Windows-App, Desktop-Verknüpfungen und Teile des Konnektors sind für Windows gebaut und dort erprobt.
- Eine Nachricht hat höchstens 20 000 Zeichen.
- Anrufe, Fragen-Ablage und Chat-Komfort sind ein Vorabstand und noch im Test. Die Tasten für „Nur wir“ und für Codex im Anruf, die Mitschrift des Gesprochenen und das Rederecht zwischen zwei Codex folgen später.
- Anrufe gibt es nur zwischen den beiden Menschen und höchstens einen zur Zeit, nur in der Windows-App und im Entwicklungsbrowser.
- Die Vorbereitung der Codex-Stimme läuft nur in der Probe-App, braucht ein eigenes ChatGPT-Konto je Person und genau Codex 0.172.0.
