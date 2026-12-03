// Codex in a call, device side (part A; docs/anrufe.md 7a,
// "Codex-Schalter", "Sperrbestätigung", "Raum"). This is the steering without browser media, so
// tests/codex-bruecke.test.mjs drives it with fakes; src/desktop/codex-medien.js does WebRTC and
// Web Audio, src/desktop/raum.js reads part B's room hand-over.
//
// Codex hears a mix of the two humans only, and only while it is fully 'an'. Its voice goes
// through one gate (`medien.ausgabe`) to the local speaker and into the room; the gate closes at
// once for "Später", a withdrawn right to speak, "Nur wir" and "Codex aus". The flat Codex
// transcripts have no response ID or matching audio-end proof, so they never enter the thread.
// A silenced utterance stays silenced until `done`; after a lock, a fresh onset is needed. Human
// transcripts never arrive here (codex.rs drops them), and stage 2 sends no human transcript.
import { raumAus } from './raum.js'
import { PERSONEN } from '../lib/personen.js'

// Codex voices of the two people (src/lib/personen.js): Miko for the first, Sonna for the second.
const STIMMEN = { [PERSONEN[0]]: 'miko', [PERSONEN[1]]: 'sonna' }
const PROMPT = `Sprich Deutsch. Du bist Codex in einem Gespräch zwischen ${PERSONEN[0]} und ${PERSONEN[1]}. Antworte kurz, und nur, wenn man dich anspricht.`
const RAUM_FRIST_MS = 15000
const TON_NACHLAUF_MS = 250

export function codexSteuerung({
  beobachten, melden, aufrufen, medien, anmeldungAbwarten, person = PERSONEN[0],
  jetzt = () => new Date(), warnen = () => {}, spurTakt = 1000,
  seite = globalThis.document,
}) {
  let anruf = null // the running call { id, kanal }
  let raum = null // raumAus() of the current hand-over
  let zustand = 'aus' // 'aus' | 'startet' | 'an'
  let schalter = false // "Codex (Probe)"
  let rederecht = true
  let nurWir = null // section id while "Nur wir" locks the five ways
  const fehlendeSperren = new Set() // a failed native lock never confirms this section
  let lauf = 0 // start generation; a newer one makes an older start give up
  let veroeffentlicht = false // the own 'codex' track is in the room
  let tonOffen = false
  let ausgabeHinweis = false
  let aeusserung = null
  let nachlauf = null
  let letzteEinsatzzeit = null
  let raumWartet = null
  // Counts every closing of the gate. A publication or an utterance that began before the last
  // closing never opens the gate.
  let sperren = 0
  let versuche = 0 // publications started; only the newest one may be taken back after a lock
  let sperrGrenze = null
  let spaeterGesperrt = false // "Später" holds the native lock until the next utterance opens
  let spurWache = null // ends the watch on the published track
  let sitzung = null // number of the native session of this start (codex.rs)
  let zuletzt = 0 // highest session number already ended
  let abbau = Promise.resolve() // the running teardown; a new start waits for it

  const id = () => anruf?.id ?? null
  const darfSprechen = () => zustand === 'an' && schalter && rederecht && nurWir === null
  const nichtBereit = () => zustand === 'startet' ? 'Codex startet gerade.' : 'Codex ist ausgeschaltet.'
  const rufen = (befehl, args) => aufrufen(befehl, args).catch(fehler => { warnen(befehl, fehler); throw fehler })

  function zustandMelden(neu, fehler, fuer = id()) {
    zustand = neu
    melden('codex', fehler ? { id: fuer, zustand: neu, fehler } : { id: fuer, zustand: neu })
  }

  // The native side keeps its own lock, so text and stand-in speech stay shut even if this
  // steering failed: 'nur_wir' shuts both, 'spaeter' the stand-in speech.
  function sperreMelden() {
    const grund = nurWir !== null ? 'nur_wir' : spaeterGesperrt ? 'spaeter' : null
    return rufen('codex_sperre', { grund })
  }

  // Way 1: the sound to Codex. The mix holds the two human tracks only, and only while Codex is
  // fully 'an' and "Nur wir" does not run; a starting connection keeps its null sender.
  const eingangSetzen = () => medien.senden(zustand === 'an' && nurWir === null && raum ? raum.menschen() : null)

  function tonSchliessen() {
    clearTimeout(nachlauf)
    nachlauf = null
    if (!tonOffen) return
    tonOffen = false
    medien.ausgabe(false)
  }

  // The gate closes at once and the track leaves the room before the lock is confirmed.
  // The interrupted utterance stays silent, including after its late `done`.
  async function ausgabeSperren() {
    sperren++
    sperrGrenze = jetzt()
    spurLoesen()
    clearTimeout(nachlauf)
    nachlauf = null
    tonOffen = false
    medien.ausgabe(false)
    if (aeusserung) aeusserung.verworfen = true
    veroeffentlicht = false
    await raum?.zurueckziehen()
  }

  // Every output asks part B first and plays only once part B confirmed. As in
  // docs/anrufe.md, every contribution asks again with the same long-lived track:
  // part B publishes a copy, sees a copy LiveKit stopped and publishes anew, and answers false
  // within 5 s if it cannot, so the room stays silent. A lock that came
  // while part B published takes the track back at once.
  async function ausgabeOeffnen({ neu = false, beitrag = null } = {}) {
    tonSchliessen()
    if (!darfSprechen() || !raum) return null
    const stand = sperren
    const versuch = ++versuche
    const meinRaum = raum
    const meinLauf = lauf
    const fuer = id()
    const spur = medien.ausgabeSpur({ neu })
    const ok = await meinRaum.veroeffentlichen(spur).catch(fehler => { warnen('veroeffentlichen', fehler); return false })
    if (stand !== sperren || lauf !== meinLauf || id() !== fuer || raum?.id !== meinRaum.id) {
      if (ok && versuch === versuche && !veroeffentlicht) await meinRaum.zurueckziehen()
      return null
    }
    // Only the newest question decides about the gate.
    if (versuch !== versuche) return null
    if (ok && darfSprechen() && spur.readyState === 'live') {
      veroeffentlicht = true
      spurBeobachten(spur)
      if (beitrag && !beitrag.fertig && !beitrag.verworfen && aeusserung === beitrag) {
        beitrag.offenSeit = jetzt()
        const vorTor = medien.tonBeginn?.(beitrag.offenSeit, { ohneFrist: true })
        beitrag.abgeschnitten = [beitrag.einsatz, vorTor].some(zeit =>
          zeit && zeit < beitrag.offenSeit && (zeit === beitrag.einsatz || zeit >= beitrag.deltaSeit))
        beitrag.spur = spur
        tonOffen = true
        medien.ausgabe(true)
        if (ausgabeHinweis) {
          ausgabeHinweis = false
          zustandMelden('an')
        }
      }
      if (tonOffen && spaeterGesperrt) {
        spaeterGesperrt = false
        sperreMelden().catch(() => { if (zustand === 'an') aus('Codex konnte nicht sicher freigegeben werden.') })
      }
      return spur
    }
    if (veroeffentlicht) {
      veroeffentlicht = false
      spurLoesen()
    }
    if (beitrag && !ausgabeHinweis && darfSprechen()) {
      ausgabeHinweis = true
      zustandMelden('an', 'Der Partner hört Codex gerade nicht.')
    }
    return null
  }

  // Part B publishes a copy, so LiveKit stops only the copy; the original dies only with this
  // device's audio. stop() fires no 'ended', so the watch also reads readyState. A dead original
  // never means silence without a word: a new one is published while Codex may speak, else Codex
  // goes off with the reason, so "Holen" works again. The track itself
  // is never disabled or stopped here.
  function spurBeobachten(spur) {
    spurLoesen()
    const pruefen = () => { if (spur.readyState === 'ended') erneuern() }
    spur.addEventListener?.('ended', pruefen)
    const takt = setInterval(pruefen, spurTakt)
    takt.unref?.() // Node tests only; a browser timer has no unref
    spurWache = () => { clearInterval(takt); spur.removeEventListener?.('ended', pruefen) }
  }

  function spurLoesen() {
    spurWache?.()
    spurWache = null
  }

  async function erneuern() {
    spurLoesen()
    if (!veroeffentlicht) return
    veroeffentlicht = false
    tonSchliessen()
    // What the running utterance said after the loss never reached the partner.
    if (aeusserung) aeusserung.verworfen = true
    const meinLauf = lauf
    const wieder = await ausgabeOeffnen({ neu: true })
    if (!wieder && meinLauf === lauf && darfSprechen()) {
      await aus('Codex ist im Gespräch gerade nicht zu hören. Hol Codex bitte über „Codex holen“ wieder dazu.')
    }
  }

  // A page coming back from 'freeze' may find the copy part B published stopped by LiveKit: part B
  // is asked again with the same track and publishes the copy anew. The utterance that ran
  // through the freeze was not heard whole.
  seite?.addEventListener?.('resume', () => {
    if (!veroeffentlicht) return
    if (aeusserung) aeusserung.verworfen = true
    ausgabeOeffnen()
  })

  async function abbauen(alterRaum, laufenderStopp) {
    sperren++
    spurLoesen()
    clearTimeout(nachlauf)
    nachlauf = null
    tonOffen = false
    ausgabeHinweis = false
    medien.ausgabe(false)
    veroeffentlicht = false
    aeusserung = null
    letzteEinsatzzeit = null
    sperrGrenze = null
    await medien.senden(null).catch(() => {})
    await alterRaum?.zurueckziehen().catch(fehler => warnen('zurueckziehen', fehler))
    const getrennt = await (laufenderStopp ?? rufen('codex_stoppen')).then(() => true, () => false)
    zuletzt = Math.max(zuletzt, sitzung ?? 0)
    sitzung = null
    medien.schliessen()
    return getrennt
  }

  function raumAbwarten() {
    if (raum && raum.id === id()) return Promise.resolve(raum)
    return new Promise((resolve, reject) => {
      const fehlt = { meldung: 'Die Sprachverbindung steht noch nicht. Warte kurz und versuch es noch einmal.' }
      const frist = setTimeout(() => { raumWartet = null; reject(fehlt) }, RAUM_FRIST_MS)
      raumWartet = gefunden => { clearTimeout(frist); raumWartet = null; gefunden ? resolve(gefunden) : reject(fehlt) }
    })
  }

  async function holen(fuer) {
    const vorher = lauf
    // A teardown still under way ends first, so it never closes this start's connection.
    const getrennt = await abbau
    if (fuer !== id() || vorher !== lauf) return
    if (getrennt === false) return zustandMelden('aus', 'Der vorherige Codex ließ sich nicht beenden. Bitte starte Hallosaurus neu.')
    if (zustand !== 'aus') return zustandMelden(zustand)
    if (!schalter) return zustandMelden('aus', 'Codex ist noch ausgeschaltet. Setze in den Einstellungen unter „Codex (Probe)“ den Haken „Codex im Gespräch anbieten“.')
    if (id() === null) return
    const meinLauf = ++lauf
    const aktuell = () => meinLauf === lauf && id() === fuer
    const kanal = anruf.kanal
    zustandMelden('startet')
    try {
      await raumAbwarten()
      if (!aktuell()) return
      // The device may still be signing in. Check this run again before it can start a child.
      await anmeldungAbwarten?.()
      if (!aktuell()) return
      const nummer = await rufen('codex_starten', { kanal })
      if (!aktuell()) {
        if (Number.isSafeInteger(nummer)) await rufen('codex_stoppen', { sitzung: nummer }).catch(() => {})
        return
      }
      sitzung = Number.isSafeInteger(nummer) ? nummer : null
      await sperreMelden()
      if (!aktuell()) return
      await medien.verbinden({
        stimme: STIMMEN[person] ?? 'miko', prompt: PROMPT, realtimeStartInstructions: '', initialItems: [],
      })
      if (!aktuell()) return
      zustandMelden('an')
      await eingangSetzen()
      if (!aktuell()) return
      await ausgabeOeffnen()
    } catch (fehler) {
      if (!aktuell()) return
      await aus(fehler?.meldung ?? 'Codex konnte nicht gestartet werden. Bitte versuch es gleich noch einmal.')
    }
  }

  // "Codex aus", the switch, the end of the call or of the room: silence first, then stop. The
  // report names the call it belongs to, also when a new one began meanwhile. An 'aus'
  // for a Codex that is already off is only confirmed again.
  async function aus(fehler, { fehlerNurImGespraech = false, sofortStoppen = false } = {}) {
    lauf++
    if (zustand === 'aus') return fehler ? undefined : zustandMelden('aus')
    const fuer = id()
    const alterRaum = raum
    const startet = zustand === 'startet'
    zustand = 'aus'
    raumWartet?.(null)
    if (startet) medien.abbrechen('Codex wurde beendet.')
    const stopp = startet || sofortStoppen ? rufen('codex_stoppen', { hart: true }) : null
    stopp?.catch(() => {})
    abbau = abbau.then(() => abbauen(alterRaum, stopp)).catch(fehler => { warnen('abbauen', fehler); return false })
    await abbau
    const bericht = { id: fuer, zustand: 'aus' }
    if (fehler && (!fehlerNurImGespraech || id() === fuer)) bericht.fehler = fehler
    melden('codex', bericht)
  }

  // "Später": only the running contribution ends; Codex stays connected and keeps listening.
  async function spaeter() {
    if (zustand === 'startet') return aus()
    if (zustand !== 'an') return
    spaeterGesperrt = true
    const gesperrt = ausgabeSperren()
    rufen('codex_beitrag_abbrechen').catch(() => {})
    sperreMelden().catch(() => { if (zustand === 'an') aus('Codex konnte nicht sicher pausiert werden.') })
    await gesperrt
  }

  function rederechtSetzen(hat) {
    if (id() === null) return
    rederecht = hat === true
    melden('codex-rederecht', { id: id(), hat: rederecht })
    if (!rederecht) spaeter()
  }

  function transkript(e) {
    if (zustand !== 'an') return
    const zeit = jetzt()
    const einsatz = medien.tonBeginn?.(zeit, { ohneFrist: sperrGrenze !== null }) ?? null
    if (!aeusserung) {
      // A done without any delta of its own is a leftover and never opens the gate.
      if (e.fertig) return
      tonSchliessen()
      // Flat transcripts have no item ID. A lock needs a fresh onset, never one already used.
      const alt = einsatz && letzteEinsatzzeit && einsatz <= letzteEinsatzzeit
      const verworfen = !darfSprechen() || (sperrGrenze !== null && (!einsatz || einsatz < sperrGrenze || alt))
      aeusserung = { einsatz, verworfen, deltaSeit: zeit, text: '', stand: sperren, fuer: id() }
      if (einsatz && !alt) letzteEinsatzzeit = einsatz
      if (!verworfen) ausgabeOeffnen({ beitrag: aeusserung }).catch(fehler => warnen('ausgabe', fehler))
    } else if (!e.fertig && aeusserung.verworfen && einsatz && (!aeusserung.einsatz || einsatz > aeusserung.einsatz)) {
      // If two anonymous answers overlap, neither completion proves which answer was heard.
      letzteEinsatzzeit = einsatz
    }
    if (!e.fertig) {
      if (!aeusserung.verworfen) aeusserung.text += e.text || ''
      return
    }
    const fertig = aeusserung
    fertig.fertig = true
    aeusserung = null
    // Text completion can beat the last audio packet. A matching done gives playback a short
    // tail, but neither a pause nor matching text proves the end of this exact spoken response.
    if (fertig.verworfen || fertig.stand !== sperren || fertig.fuer !== id() || !fertig.offenSeit ||
        fertig.abgeschnitten || fertig.spur?.readyState !== 'live' || !darfSprechen() || !e.text ||
        fertig.text.trim() !== e.text.trim()) {
      tonSchliessen()
      return
    }
    nachlauf = setTimeout(tonSchliessen, TON_NACHLAUF_MS)
    nachlauf.unref?.()
  }

  // Events of one native session only: an event of an ended session never touches a newer one.
  function eigeneSitzung(e) {
    if (!Number.isSafeInteger(e.sitzung)) return true
    if (sitzung !== null) return e.sitzung === sitzung
    return zustand === 'startet' && e.sitzung > zuletzt
  }

  // Events of the native bridge ('codex-ereignis', src-tauri/src/codex.rs).
  function ereignis(e) {
    if (!e || typeof e !== 'object' || !eigeneSitzung(e)) return
    if (e.art === 'sdp') return medien.antwort(e.sdp)
    if (e.art === 'transkript') return transkript(e)
    if (e.art === 'fehler' && e.detail) warnen('codex-ereignis', e)
    if ((e.art === 'fehler' || e.art === 'ende') && zustand === 'startet') {
      return medien.abbrechen(e.art === 'fehler' ? e.meldung : 'Codex hat die Verbindung beendet.')
    }
    if ((e.art === 'fehler' || e.art === 'ende') && zustand === 'an') {
      return aus(e.art === 'fehler' ? e.meldung : 'Codex hat die Verbindung beendet.')
    }
  }

  // A connection that broke after 'an' ends Codex visibly.
  medien.beiTrennung?.(meldung => { if (zustand === 'an') aus(meldung) })

  async function nurWirSperren(block) {
    nurWir = block
    if (zustand === 'startet') aus()
    // Both local gates close in this task. Interrupt without waiting for the room to withdraw its copy.
    const sperrenFertig = Promise.allSettled([eingangSetzen(), ausgabeSperren()])
    const konnteNichtSperren = '„Nur wir“ ließ sich bei Codex nicht sicher sperren. Codex wurde getrennt.'
    const nativ = sperreMelden().then(() => true, () => {
      fehlendeSperren.add(block)
      if (nurWir === block && zustand !== 'aus') aus(konnteNichtSperren, { sofortStoppen: true })
      return false
    })
    if (zustand === 'an') rufen('codex_beitrag_abbrechen').catch(() => {})
    const [sperrenErgebnis, nativGesperrt] = await Promise.all([sperrenFertig, nativ])
    const fehlgeschlagen = sperrenErgebnis.find(ergebnis => ergebnis.status === 'rejected')
    let getrennt = true
    if (fehlgeschlagen || !nativGesperrt) {
      // Wait even when an independent "Codex aus" already started tearing down this connection.
      if (fehlgeschlagen) warnen('nur_wir', fehlgeschlagen.reason)
      if (nurWir === block && zustand !== 'aus') await aus(konnteNichtSperren, { sofortStoppen: true })
      getrennt = await abbau
    }
    if (nativGesperrt && getrennt !== false && !fehlendeSperren.has(block) && nurWir === block) melden('nur_wir-gesperrt', { block })
  }

  async function nurWirLoesen() {
    if (nurWir !== null) sperrGrenze = jetzt()
    nurWir = null
    try { await sperreMelden() } catch {
      if (zustand !== 'aus') await aus('Codex konnte nicht sicher freigegeben werden.')
      return
    }
    if (zustand === 'an') await eingangSetzen().catch(fehler => warnen('nur_wir', fehler))
  }

  const abmelden = [
    beobachten('anruf', a => {
      const laeuft = a?.status === 'laeuft' && Number.isSafeInteger(a.id) ? { id: a.id, kanal: a.kanal } : null
      if (laeuft && laeuft.id === anruf?.id) return
      if (anruf) {
        if (zustand !== 'aus') aus()
        melden('codex-rederecht', null)
      }
      anruf = laeuft
      rederecht = true
      if (raum && raum.id !== id()) raum = null
    }),
    beobachten('anruf-raum', nutzlast => {
      const neu = raumAus(nutzlast)
      if (!neu) {
        raum = null
        raumWartet?.(null)
        // The shell can release the room before it reports a normal hang-up.
        if (zustand !== 'aus') aus('Die Sprachverbindung wurde unterbrochen. Codex wurde getrennt.', { fehlerNurImGespraech: true })
        return
      }
      if (anruf && neu.id !== anruf.id) return
      raum = neu
      raumWartet?.(raum)
      // Tracks came, went or changed (also a reconnect): mix anew once Codex is 'an', the locks
      // still hold; a starting connection keeps its null sender.
      if (zustand === 'an') eingangSetzen().catch(fehler => warnen('anruf-raum', fehler))
    }),
    beobachten('codex-aktion', aktion => {
      if (!aktion || id() === null || aktion.id !== id()) return
      if (aktion.aktion === 'holen') holen(aktion.id)
      else if (aktion.aktion === 'spaeter') spaeter()
      else if (aktion.aktion === 'aus') aus()
    }),
    // Every section id from part B locks all five ways, also while Codex starts or is off; the
    // answer follows once the lock stands, and again for each report of the same id.
    beobachten('nur_wir', nw => (nw ? nurWirSperren(nw.block) : nurWirLoesen())),
  ]

  return {
    ereignis,
    // The "Codex (Probe)" switch; off stops Codex at once without any RPC.
    schalter(an) {
      schalter = an === true
      if (!schalter && zustand !== 'aus') aus()
    },
    // Ways 2 and 3: no text and no stand-in speech while "Nur wir" locks or Codex may not speak.
    text(text) {
      if (nurWir !== null) return Promise.reject({ meldung: 'Während „Nur wir“ kannst du Codex keine Nachricht senden.' })
      if (zustand !== 'an') return Promise.reject({ meldung: nichtBereit() })
      return aufrufen('codex_text', { text })
    },
    sprechen(text) {
      if (!darfSprechen()) {
        let meldung = 'Codex pausiert gerade.'
        if (nurWir !== null) meldung = 'Während „Nur wir“ spricht Codex nicht.'
        else if (zustand !== 'an' || !schalter) meldung = nichtBereit()
        return Promise.reject({ meldung })
      }
      return aufrufen('codex_sprechen', { text })
    },
    // Stage 2 test data: the right to speak and synthetic sentences of the own human.
    rederecht: rederechtSetzen,
    testsatz(text) {
      if (id() !== null) melden('mitschrift-satz', { id: id(), text: String(text), gesprochen_am: jetzt().toISOString() })
    },
    zustand: () => ({ zustand, schalter, rederecht, nurWir, veroeffentlicht }),
    abmelden() { for (const ab of abmelden) ab() },
  }
}
