#!/usr/bin/env node
// Beobachter für Sitzungen ohne Live-Kanal, etwa in der Claude-Desktop-App. Claude
// startet ihn mit dem Werkzeug Monitor; jede Zeile auf stdout landet sofort in der
// Sitzung, auch mitten in der Arbeit. Er hört auf die Klingel wie kanal.mjs, fragt
// zur Sicherheit alle 30 Sekunden nach und teilt den Lesestand der Sitzung mit
// hinweis.mjs, damit nichts doppelt kommt. Ein Lebenszeichen im Sitzungsstand sagt
// dem Hook, dass der Beobachter läuft. Auf jedem Rechner antwortet nur eine Sitzung
// (antwortenUebernehmen in chat.mjs): Hält schon eine andere den Platz, endet der
// Beobachter sofort; löst ihn eine Sitzung mit Live-Kanal ab, endet er ebenfalls.
//   node werkzeuge/hallosaurus/beobachten.mjs [Sitzungs-ID]
// Ohne Argument gilt CLAUDE_CODE_SESSION_ID, die Claude Code seinen Werkzeugen mitgibt.
import { createClient } from '@supabase/supabase-js'
import {
  verbindungLesen, zugangLesen, lesen, gesehenLesen, gesehenMerken, kanalSitzung,
  jsonLesen, sitzungsDatei, sitzungMerken, zeile, antwortenderLesen, antwortenUebernehmen, KLINGEL, KANAL,
} from './chat.mjs'

const ABFRAGE_MS = 30_000
const NACHHOLEN_HOECHSTENS = 15

const melden = text => process.stdout.write(`${text}\n`)
const log = (...a) => console.error(`[hallosaurus-${KANAL}-beobachter]`, ...a)

const roh = process.argv[2] || process.env.CLAUDE_CODE_SESSION_ID
const sitzung = roh ? String(roh).replace(/[^\w.-]/g, '_') : ''
const NICHT_NOETIG = a => `Hallosaurus-Beobachter (${KANAL}): Auf diesem Rechner antwortet schon eine andere Sitzung (`
  + (a && a.art === 'kanal' ? 'mit Live-Kanal' : 'mit Beobachter') + '). Dieser Beobachter ist nicht nötig. Nicht neu starten.'
const zugang = zugangLesen()
let verbindung = null
try { verbindung = verbindungLesen() } catch (fehler) { log(fehler.message) }

if (!zugang || !verbindung) {
  melden(`Hallosaurus-Beobachter (${KANAL}): Auf diesem Rechner ist der Kanal nicht eingerichtet (werkzeuge/hallosaurus/README.md). Nicht neu starten.`)
  process.exitCode = 1
} else if (!sitzung) {
  melden(`Hallosaurus-Beobachter (${KANAL}): Sitzungs-ID fehlt. Neu starten mit node werkzeuge/hallosaurus/beobachten.mjs <Sitzungs-ID>.`)
  process.exitCode = 1
} else {
  const datei = sitzungsDatei(sitzung)
  const stand = jsonLesen(datei, null)
  const kanal = stand ? stand.kanal === true : kanalSitzung()
  if (kanal) {
    melden(`Hallosaurus-Beobachter (${KANAL}): Diese Sitzung hat den Live-Kanal, der Beobachter ist nicht nötig. Nicht neu starten.`)
  } else if (!(await antwortenUebernehmen(sitzung, 'beobachter'))) {
    melden(NICHT_NOETIG(antwortenderLesen()))
  } else {
    await beobachten(datei, stand)
  }
}

async function beobachten(datei, stand) {
  let nach = Number(stand?.id) || gesehenLesen()
  let erster = true
  let gestoert = false
  let kette = Promise.resolve()

  async function abholenJetzt() {
    // Hat der Hook inzwischen weiter geliefert, gilt sein Stand.
    nach = Math.max(nach, Number(jsonLesen(datei, null)?.id) || 0)
    if (nach === 0) {
      // Erster Lauf auf diesem Rechner: nur den Stand merken, keine alte Geschichte.
      const letzte = await lesen(verbindung, zugang.schluessel, 0, 1)
      nach = letzte.at(-1)?.id ?? 0
    }
    const neu = []
    for (;;) {
      const teil = await lesen(verbindung, zugang.schluessel, nach, 200)
      neu.push(...teil)
      if (teil.length) nach = teil.at(-1).id
      if (teil.length < 200) break
    }
    const fremd = neu.filter(m => m.user_name !== zugang.name)
    const ausgelassen = erster ? Math.max(fremd.length - NACHHOLEN_HOECHSTENS, 0) : 0
    const zeilen = fremd.slice(ausgelassen).map(zeile)
    if (ausgelassen) zeilen.unshift(`(${ausgelassen} ältere ausgelassen; Werkzeug lesen zeigt sie)`)
    if (zeilen.length) melden(`Hallosaurus ${KANAL}:\n${zeilen.join('\n')}`)
    // Erst melden, dann merken: Endet der Beobachter dazwischen, kommt eine
    // Nachricht im schlimmsten Fall doppelt, aber nie gar nicht.
    sitzungMerken(datei, { kanal: false, id: nach })
    gesehenMerken(nach)
    erster = false
    if (gestoert) { gestoert = false; melden(`Hallosaurus-Beobachter (${KANAL}): wieder erreichbar.`) }
  }

  const abholen = () => {
    kette = kette.then(abholenJetzt).catch(fehler => {
      log('Abholen fehlgeschlagen:', fehler.message)
      if (!gestoert) { gestoert = true; melden(`Hallosaurus-Beobachter (${KANAL}): Server gerade nicht erreichbar (${fehler.message}); er versucht es weiter.`) }
    })
    return kette
  }

  const db = createClient(verbindung.url, verbindung.oeffentlich, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
  db.channel(KLINGEL)
    .on('broadcast', { event: 'neu' }, () => abholen())
    .subscribe(status => {
      if (status === 'SUBSCRIBED') abholen()
      else if (status !== 'CLOSED') log('Klingel:', status)
    })
  // Lebenszeichen auch dann, wenn der Server gerade nicht antwortet: Der Hook
  // soll dann keinen zweiten Beobachter anstoßen.
  const lebenszeichen = () => {
    try { sitzungMerken(datei, { kanal: false, beobachter: Date.now() }) } catch (fehler) { log(fehler.message) }
  }
  lebenszeichen()
  const takt = setInterval(async () => {
    lebenszeichen()
    if (!(await antwortenUebernehmen(sitzung, 'beobachter'))) {
      // Eine Sitzung mit Live-Kanal hat übernommen: still enden, ohne process.exit
      // (unter Windows bricht Node sonst mit offener Verbindung ab, siehe hinweis.mjs).
      clearInterval(takt)
      melden(NICHT_NOETIG(antwortenderLesen()))
      db.removeAllChannels().catch(() => {})
      return
    }
    abholen()
  }, ABFRAGE_MS)
  await abholen()
}
