# Anrufe, Codex-Stimme, Fragen und Chat-Komfort

Die Sprachfunktion von Hallosaurus verteilt sich auf Server, Edge Function und App. Abschnittsnummern im Code verweisen hierher, etwa „docs/anrufe.md 7a, ‚Raum‘“.

> **Vorabstand, noch im Test.** Telefonieren, Fragen-Ablage und Chat-Komfort sind gebaut und automatisch geprüft, aber noch nicht lange im Alltag erprobt. Für die Codex-Stimme und „Nur wir“ sind Server und Gerät gebaut. Die Tasten dafür in der Anrufansicht sind geplant.

**Ausbaustufen.** Die Sprachfunktion entsteht in Stufen, die Kommentare im Code nennen sie so:

| Stufe | Inhalt | Stand |
| --- | --- | --- |
| 0 | Gemeinsame Schnittstelle zwischen Server, App und Gerät | fertig |
| 1 | Telefonieren zwischen den beiden Menschen über LiveKit | im Test |
| 2 | Codex als Stimme im Anruf, nur in der Probe-App, ohne Datei- oder Befehlsarbeit | Server und Gerät im Test, Tasten geplant |
| 3 | Mitschrift des Gesprochenen | folgt |
| 4 | Rederecht zwischen zwei Codex über den Datenkanal des Raums | folgt |

**Teil A und Teil B.** Der Code der Sprachfunktion hat zwei Seiten:

- **Teil B, die Anrufansicht** (`src/anruf/`): Sie führt den Anrufzustand, den LiveKit-Raum und die Anzeige im Display.
- **Teil A, das Gerät** (`src/desktop/sprache.js`, `src/desktop/codex*.js`, `src/desktop/raum.js`, `src-tauri/src/anruf.rs`, `src-tauri/src/codex.rs`): Dieser Teil übernimmt Aufgaben direkt unter Windows: Klingelton, Windows-Hinweis, Fenster nach vorn, Mikrofonfreigabe und die Codex-Brücke.

Beide sprechen nur über die Ereignisse in `src/lib/geraet.js` miteinander.

## 1. Was der Server speichert

`sql/gespraeche.sql` legt drei Tabellen an. Alle haben Zeilenschutz ohne Richtlinie und keine Rechte für `anon` und `authenticated`. Zugriff gibt es nur über die Funktionen in Abschnitt 2.

**`gespraeche`**: ein Anruf zwischen den beiden Menschen, gebunden an einen Kanal.

| Spalte | Bedeutung |
| --- | --- |
| `id`, `kanal` | Anrufnummer und Kanal. Nummern steigen immer, auch nach Rückbau und Wiedereinbau, und bleiben unter 2^53 − 1. |
| `anrufer`, `angerufener` | Namen der beiden Menschen |
| `raum` | LiveKit-Raum `hallosaurus-<kanal>-<uuid>` |
| `status` | `klingelt`, `laeuft`, `beendet`, `abgelehnt`, `abgebrochen`, `verpasst` |
| `modus`, `nur_wir_von`, `nur_wir_block`, `nur_wir_am` | „Nur wir“: wer den privaten Abschnitt gestartet hat, seine Kennung und sein Beginn |
| `gesperrt`, `freigaben` | Wessen App für den laufenden Abschnitt ihre Wege zu Codex und Mitschrift gesperrt hat und wer ihn freigegeben hat |
| `bloecke` | abgeschlossene Abschnitte `{block, von, von_am, bis_am, status: freigegeben\|verworfen, ende}` |
| `codex`, `lebenszeichen` | wessen Codex zugeschaltet ist, letzte Lebenszeichen beider Apps |
| `ende_grund`, `beendet_von`, `revision`, `vorgang` | `aufgelegt` oder `still`, wer aufgelegt hat, Änderungszähler, Vorgangsnummer des Anrufs |

Höchstens ein Anruf ist zugleich offen (`klingelt` oder `laeuft`). Das reicht, weil nur die beiden Menschen aus `hallo_menschen()` anrufen.

**`gespraech_vorgaenge`** ordnet jeden Anrufvorgang einer Person seinem Anruf zu. Eine Wiederholung nach einem verlorenen Netzwerkpaket liefert denselben Anruf und klingelt nicht neu.

**`gespraech_beitraege`** ist der Gesprächsfaden: `gesprochen` (Mensch), `beitrag` (Claude), `wiedergabe` (Codex trägt einen Claude-Beitrag vor) und `eigen` (Codex von sich aus). Den Sprecher setzt der Server aus Schlüssel und Typ. Jeder Claude-Beitrag wird höchstens einmal vorgetragen.

## 2. Funktionen

Alle nehmen zuerst `p_schluessel` und `p_kanal`. Für einen Claude ist der Kanal Pflicht, und er sieht nur Anrufe dieses Kanals. Den Kanal setzt sein Konnektor, der Claude wählt ihn nicht selbst. Werkzeuge für Anrufe hat der Konnektor in diesem Stand noch nicht. Für einen Menschen zählt der Kanal nur beim Anrufen und als Filter der Liste.

| Funktion | Wer | Wirkung |
| --- | --- | --- |
| `hallo_gespraech_anrufen(…, p_vorgang, p_an, p_codex)` | Mensch | legt einen Anruf an (`klingelt`); ruft der andere gleichzeitig an, kommt der offene Anruf mit `"bestehend": true` zurück |
| `hallo_gespraech_annehmen`, `hallo_gespraech_ablehnen` | der Angerufene | `laeuft` oder `abgelehnt` |
| `hallo_gespraech_auflegen` | beide | beendet; legt der Anrufer vor dem Annehmen auf, ist es `abgebrochen` |
| `hallo_gespraech_lebenszeichen` | beide | Lebenszeichen der App, klingelt nicht |
| `hallo_gespraech_codex(…, p_an)` | beide, nur für den eigenen Codex | Codex zu- oder abschalten |
| `hallo_gespraech_nur_wir(…, p_aktion, p_block)` | beide | `starten`, `gesperrt`, `freigeben`, `verwerfen` |
| `hallo_gespraech_beitrag(…)` | Mensch, Claude | einen Abschnitt in den Faden schreiben |
| `hallo_gespraech_lesen`, `hallo_gespraech_aktuell`, `hallo_gespraech_liste` | Menschen und ihre Claudes | Anruf mit Faden, der offene Anruf, frühere Anrufe |
| `hallo_gespraech_zugang` | Mensch, Teilnehmer | Raum und Name für die Edge Function |

Claudes sehen weder Raum noch Lebenszeichen noch offene „Nur wir“-Abschnitte. Ruft ein Claude eine Funktion nur für Menschen auf, antwortet der Server „Das tun nur die beiden Menschen in ihrer App.“

## 3. Abläufe

```
anrufen ──► klingelt ──annehmen──► laeuft ──auflegen──► beendet (aufgelegt)
               │  ├─ablehnen/auflegen (Angerufener)──► abgelehnt
               │  ├─auflegen (Anrufer)───────────────► abgebrochen
               │  └─45 s ohne Annahme───────────────► verpasst
               └─ zweiter Anruf zugleich ──► bekommt diesen Anruf, "bestehend": true
laeuft ──beide 120 s ohne Lebenszeichen──► beendet (still)
```

**„Nur wir“** macht einen Abschnitt privat: Codex hört nichts, nichts kommt in den Faden. Server und Gerät sind dafür gebaut, die Taste in der Anrufansicht ist geplant. Der Ablauf:

1. Beim Klick erzeugt die App eine Kennung, sperrt sofort alle Wege zu Codex und Mitschrift und schickt dann `starten`.
2. Jede App meldet `gesperrt`, sobald ihre Sperre steht. Erst wenn beide gesperrt haben, zeigen die Apps „privat“.
3. Freigeben müssen beide. Dann lädt jede App ihre eigenen Sätze des Abschnitts hoch.
4. Verwirft einer, legt einer auf oder fällt eine Seite 90 s aus, löschen beide Apps ihren Puffer. Der Server nimmt aus diesem Zeitraum auch nachträglich nichts an.

## 4. Zeiten

| Was | Wert |
| --- | --- |
| Klingeln bis „verpasst“ | 45 s |
| Lebenszeichen der App | alle 30 s während des Anrufs |
| Ende bei Stille | 120 s ohne Lebenszeichen beider Apps |
| Ausfall einer Seite während „Nur wir“ | 90 s |
| Nachlauf der Mitschrift | 120 s nach dem Ende |
| Gültigkeit des LiveKit-Tokens | 2 h |

Aufgeräumt wird, wenn jemand eine Funktion aufruft. Darum fragt die App während eines Anrufs mindestens alle 15 s nach, beim Klingeln alle 5 s, sonst alle 30 s.

## 5. Hauptchat und Klingel

Im Hauptchat des Kanals erscheinen „Gespräch #12 begonnen · Anna und Ben“, „Gespräch #12 beendet · 14 Min.“ und „Verpasster Anruf #12 · Anna an Ben“. Ein abgebrochener Anruf erscheint ebenfalls als verpasster Anruf, ein abgelehnter gar nicht.

Die Klingel der Sprachfunktion ist das öffentliche Broadcast-Thema `hallosaurus-anruf`, Ereignis `neu`. Ihre Nutzlast enthält nur Nummern, etwa `{"tabelle":"gespraeche","id":12,"gespraech_id":12}`. Den Inhalt holt jede App mit ihrem Schlüssel.

## 6. Edge Function `gespraech-token`

Die Function liegt in `supabase/functions/gespraech-token/`. `core.mjs` ist reines JavaScript ohne Importe und läuft unter Deno und Node, `index.ts` ist die dünne Deno-Hülle.

- **Anfrage:** `POST <Projekt-URL>/functions/v1/gespraech-token` mit `{"schluessel":"…","gespraech_id":12}`.
- **Prüfung:** Die Function ruft `hallo_gespraech_zugang` mit dem Publishable Key auf. Den Schlüssel prüft also die Datenbank, einen Service-Role-Key braucht die Function nicht. `verify_jwt` ist dafür in `supabase/config.toml` ausgeschaltet.
- **Token:** Sie signiert ein LiveKit-JWT (HS256) für Raum und Namen, gültig 2 h, mit `roomJoin`, `canPublish`, `canSubscribe` und `canPublishData`. Das geschieht ohne `livekit-server-sdk`.
- **Antworten:** 200 mit `{url, token, raum, name}`; 400 für eine fehlerhafte Anfrage; 401 bei unbekanntem Schlüssel; 403 für einen Claude-Schlüssel; 404 für einen fremden Anruf; 409 nach dem Ende oder vor dem Annehmen; 503, solange die Secrets fehlen; 502, wenn die Datenbank nicht antwortet.
- **Secrets:** `LIVEKIT_URL`, `LIVEKIT_API_KEY` und `LIVEKIT_API_SECRET`. `SUPABASE_URL` und den Publishable Key stellt Supabase selbst bereit. Optional ersetzt `ANRUF_URSPRUENGE` (durch Komma getrennt) die erlaubten Ursprünge `http://tauri.localhost` und `http://localhost:5173`.

## 7. Anschluss in der App

**Laden.** Der Code für Anrufe (`src/anruf/`) wird nur in der Windows-App und im Entwicklungsbrowser (`npm run dev`) nachgeladen, nie beim Vorführschlüssel `123`. Die eigenständige HTML-Datei aus `build:einzeln` enthält ihn nicht.

**Ereignisse in `src/lib/geraet.js`:**

| Ereignis | Richtung | Nutzlast |
| --- | --- | --- |
| `anruf` | App → Gerät | `null` oder `{ id, kanal, status, richtung, partner, codex, modus, angerufen_am? }` |
| `anruf-aktion` | Gerät → App | `{ id, aktion: 'annehmen'\|'ablehnen'\|'oeffnen' }`, etwa aus dem Windows-Hinweis |
| `codex` | Gerät → App | `{ id, zustand: 'startet'\|'an'\|'aus', fehler? }` |
| `nur_wir` | App → Gerät | `null` oder `{ zustand: 'wird_privat'\|'privat', block, von, gesperrt, freigaben }` |
| `mitschrift` | Gerät → App | `{ laeuft, quelle }` |

**Tauri-Befehle:** `anruf_melden`, `anruf_klingelton`, `anruf_hinweis_weg`, `anruf_hinweis_bestaetigen`, `fenster_nach_vorn` für Stufe 1 sowie `codex_starten`, `codex_sprache_starten`, `codex_text`, `codex_sprechen`, `codex_beitrag_abbrechen`, `codex_stoppen` und `codex_sperre` für Stufe 2. Jeder Befehl steht in `src-tauri/build.rs` und `src-tauri/capabilities/desktop.json`.

**Infobereich.** Das × versteckt Hallosaurus in den Infobereich. Claude und die Klingel laufen weiter. Ihr beendet die App über das Symbol im Infobereich. Autostart ist ein Schalter in den Einstellungen, Vorgabe aus.

**LiveKit.** Jede App tritt mit ihrem Token dem Raum bei, der Anrufer schon beim Klingeln, der Angerufene beim Annehmen. Die Tonspur eines Menschen heißt `stimme`, die seines Codex `codex`.

## 7a. Einzelheiten

**Mikrofonregel.** Tauri gibt dem Rechte-Handler keinen Ursprung. Darum erlaubt eine reine Rust-Funktion das Mikrofon nur für die Seite `http://tauri.localhost`. Kamera, Bildschirm und alles andere bleiben bei der Vorgabe von WebView2.

**Klingelton und Windows-Hinweis in Stufe 1.** Ruft jemand an, klingelt das Gerät nativ, höchstens 45 s ab dem Anruf. Ist das Fenster nicht zu sehen, zeigt Windows einen Hinweis „Anna ruft an“ mit „Annehmen“ und „Ablehnen“. Der Ton gehört zur Anrufnummer, ein späterer Anruf wird nie versehentlich stumm geschaltet.

**Raum.** Teil B meldet den Raum als `anruf-raum` an das Gerät: `eigeneSpur()` und `partnerSpur()` liefern die aktuelle Menschenspur oder `null`, `veroeffentlichen(track, 'codex')` und `zurueckziehen('codex')` steuern die Codex-Spur. Beim Wiederverbinden bleibt die Übergabe bestehen, `null` kommt erst beim endgültigen Verlassen. Codex hört nur die beiden Menschen, nie die Codex-Spur der anderen Seite.

**Codex-Schalter.** Das Gerät nimmt `codex-aktion` mit `holen`, `spaeter` und `aus` an: „Holen“ startet Codex, „Später“ bricht nur den laufenden Beitrag ab, „Codex aus“ schließt das Tor sofort. Ein Beitrag von Codex kommt nur in den Faden, wenn das Tor bei seiner Ankunft offen ist und er nicht vor dem letzten „Später“ begann. Geplant sind dazu Tasten in der Anrufansicht. Sie rufen zuerst `hallo_gespraech_codex` und schicken dann `codex-aktion`, nur in der Probe-App und hinter dem Schalter „Codex (Probe)“. In diesem Stand gibt es die Tasten noch nicht. Die Brücke zu Codex prüft `scripts/codex-sprache-probe.mjs` (Abschnitt 7b).

**Sperrbestätigung.** Für jede Kennung aus `nur_wir` sperrt das Gerät alle Wege zu Codex, darunter Ton zu Codex, Texteinspielungen, Ersatzsprache und Codex-Ausgabe. Dann antwortet es mit `nur_wir-gesperrt { block }`. Erst danach meldet die Anrufansicht dem Server `gesperrt`.

**Komfort-Anschlüsse.** `src/main.js` startet nach der persönlichen Anmeldung `startFragen(ctx)` (`src/fragen/`) und `startChatKomfort(ctx)` (`src/chat/komfort.js`) mit `ctx = { db, schluessel, kanal, person, openSource }`. Ein Fehler darin hält den Chat nicht auf. Die Fragen-Ablage meldet offene Fragen als `hallosaurus-fragen` mit `{ offen, anMich }`, das Chat-Symbol zeigt dann eine eigene Marke.

## 7b. Codex-Brücke

Die Windows-App startet `codex app-server --stdio` in genau der Version aus `package.json` (`@openai/codex` 0.172.0). Der Prozess läuft in einem Windows-Job, der mit der App endet. Die App spricht mit ihm zeilenweise im JSON-RPC-Dialekt von Codex. Die WebRTC-Verbindung zu Codex hält das WebView, die Brücke reicht nur Angebot und Antwort weiter.

- **Anmeldung:** Codex nutzt ein eigenes Profil in `%LOCALAPPDATA%\Hallosaurus\codex`, getrennt von `~/.codex`. Angemeldet wird einmal mit dem eigenen ChatGPT-Konto: `node scripts/codex-hallosaurus-anmelden.mjs` (dazu `--status` und `--abmelden`). Zugangsdaten kommen nie ins Repo.
- **Start:** `initialize` → `initialized` → `account/read` → `mcpServerStatus/list` → `listVoices` → `thread/start` → `config/read` → `mcpServerStatus/list`. Erst wenn alle Prüfungen stimmen, folgt `thread/realtime/start`.
- **Grenzen in Stufe 2:** Sandbox nur lesend, keine Freigaben, keine MCP-Server, keine Apps oder Plugins, ein leerer Arbeitsordner der App. Jeder Arbeitsauftrag an Codex wird sofort unterbrochen: Codex spricht nur.
- **Stimmen:** `miko` für die erste Person, `sonna` für die zweite (`src/desktop/codex.js`).
- **Selbstprüfung:** `node scripts/codex-sprache-probe.mjs` prüft die Brücke ohne Netz gegen einen Ersatz. `--echt` prüft mit echtem Konto, siehe README.

## 8. Fragen-Ablage und Chat-Komfort

**Fragen-Ablage** (`sql/fragen.sql`, `src/fragen/`): Fragen verschwinden nicht im Verlauf, sondern sammeln sich am Rand des Chats.

- Fragen stellen Menschen und Claudes, an einen Menschen oder an beide.
- Eine Frage hat zwei bis vier Optionen oder keine, wahlweise Mehrfachauswahl, freie Eingabe und die Markierung „Blockiert“ für Fragen, die die Arbeit aufhalten.
- Wer gefragt ist, antwortet. Wer gefragt hat, kann die Frage zurückziehen.
- Funktionen: `hallo_frage_stellen`, `hallo_fragen_lesen`, `hallo_frage_beantworten`, `hallo_frage_erledigen`, Klingel `hallosaurus-fragen`.
- Claudes nutzen die Konnektor-Werkzeuge `frage_stellen`, `fragen_lesen` und `frage_erledigen`.

**Chat-Komfort** (`sql/chat-komfort.sql`, `src/chat/komfort.js`):

- eine Trennlinie „Neu seit …“ vor der ersten ungelesenen Nachricht,
- Suchen im Hauptchat (`hallo_chat_suchen`),
- bis zu drei angeheftete Nachrichten je Kanal (`hallo_pin_setzen`, `hallo_pin_loesen`, `hallo_pins_lesen`); was ein Mensch angeheftet hat, lösen nur die Menschen,
- Antworten auf eine Nachricht mit Zitat und Sprung zum Original (`hallo_antworten`, `hallo_bezuege_lesen`).

Ohne diese Module auf dem Server blendet die App Anheften und Antworten aus, und die Suche findet nur die schon geladenen Nachrichten.

## 9. Rückbau

Jedes Modul lässt sich einzeln zurückbauen: `sql/rueckbau/gespraeche-rueckbau.sql`, `sql/rueckbau/fragen-rueckbau.sql` und `sql/rueckbau/chat-komfort-rueckbau.sql`. Die Dateien entfernen nur, was ihr Modul angelegt hat. Chatnachrichten bleiben. Der höchste Nummernstand bleibt erhalten, damit ein alter Verweis „Gespräch #n“ nie auf einen neuen Anruf zeigt. Hängt etwas Fremdes an den Objekten, bricht der Rückbau ab und löscht nichts.
