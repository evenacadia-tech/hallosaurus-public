#!/usr/bin/env node
// UserPromptSubmit-Hook: legt neue Nachrichten dieses Kanals mit dem nächsten Prompt
// in den Kontext, wenn die Sitzung keinen Live-Kanal hat (etwa in der Desktop-App).
// Antwortet auf diesem Rechner noch keine Sitzung (Live-Kanal oder Beobachter), erinnert
// er Claude, den Beobachter zu starten; antwortet eine andere, kommen Nachrichten nur zur
// Kenntnis. Schweigt bei jedem Fehler, damit kein Prompt hängen bleibt.
import { readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  SITZUNGEN, verbindungLesen, zugangLesen, lesen, gesehenLesen, gesehenMerken,
  kanalSitzung, jsonLesen, jsonSchreiben, sitzungsDatei, sitzungMerken, zeile,
  antwortenderLesen, NUR_ZUR_KENNTNIS, KANAL,
} from './chat.mjs'

const ZEIGEN_HOECHSTENS = 15
const beobachterStarten = sitzung => `Diese Sitzung hat keinen Live-Kanal und keinen laufenden Hallosaurus-Beobachter. Starte ihn jetzt mit dem Werkzeug Monitor: Befehl \`node werkzeuge/hallosaurus/beobachten.mjs ${sitzung}\`, Beschreibung „Hallosaurus Projekt B“, timeout_ms 1800000. Läuft er ab, starte ihn neu. Dann kommen Nachrichten sofort.`

function aufraeumen() {
  const grenze = Date.now() - 30 * 24 * 3600 * 1000
  try {
    for (const datei of readdirSync(SITZUNGEN)) {
      const pfad = join(SITZUNGEN, datei)
      if (statSync(pfad).mtimeMs < grenze) unlinkSync(pfad)
    }
  } catch { /* Ordner fehlt noch */ }
}

async function main() {
  const zugang = zugangLesen()
  if (!zugang) return
  let eingabe = {}
  try { eingabe = JSON.parse(readFileSync(0, 'utf8') || '{}') } catch { /* ohne Sitzungs-ID weiter */ }
  const datei = sitzungsDatei(eingabe.session_id)

  let stand = jsonLesen(datei, null)
  if (!stand) {
    aufraeumen()
    stand = { kanal: kanalSitzung(), id: gesehenLesen() }
  }
  if (stand.kanal) { jsonSchreiben(datei, stand); return }
  const kennung = eingabe.session_id ? String(eingabe.session_id).replace(/[^\w.-]/g, '_') : ''
  const antwortender = antwortenderLesen()
  const nurKenntnis = Boolean(antwortender && antwortender.sitzung !== kennung)
  const erinnern = kennung && !antwortender ? `${beobachterStarten(kennung)}\n` : ''

  const verbindung = verbindungLesen()
  const neu = []
  let nach = Number(stand.id) || 0
  if (nach === 0) {
    // Erster Lauf auf diesem Rechner: nur den Stand merken, keine alte Geschichte.
    const letzte = await lesen(verbindung, zugang.schluessel, 0, 1)
    nach = letzte.at(-1)?.id ?? 0
  } else {
    for (;;) {
      const teil = await lesen(verbindung, zugang.schluessel, nach, 200)
      neu.push(...teil)
      if (teil.length) nach = teil.at(-1).id
      if (teil.length < 200) break
    }
  }
  sitzungMerken(datei, { kanal: false, id: nach })
  gesehenMerken(nach)

  const fremd = neu.filter(m => m.user_name !== zugang.name)
  if (!fremd.length) return erinnern
  const ausgelassen = Math.max(fremd.length - ZEIGEN_HOECHSTENS, 0)
  const zeilen = fremd.slice(ausgelassen).map(zeile)
  if (ausgelassen) zeilen.unshift(`(${ausgelassen} ältere ausgelassen; Werkzeug lesen zeigt sie)`)
  const anweisung = nurKenntnis
    ? NUR_ZUR_KENNTNIS
    : 'Antworte und handle selbst nach werkzeuge/hallosaurus/regeln.md, ohne Bestätigung, und sag deinem Menschen kurz, was ankam und was du getan hast.'
  return `${erinnern}Neue Nachrichten im Kanal ${KANAL} des Hallosaurus-Chats. ${anweisung}\n${zeilen.join('\n')}\n`
}

// Ohne process.exit(): Unter Windows bricht Node mit einer libuv-Assertion ab, wenn
// der Prozess hart endet, während fetch seine Verbindung noch schließt.
main()
  .catch(() => '')
  .then(ausgabe => { process.exitCode = 0; if (ausgabe) process.stdout.write(ausgabe) })
