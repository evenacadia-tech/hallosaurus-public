// Call side of the device (part A, docs/anrufe.md 7 and 7a). Loaded only
// in the Windows build (src/desktop.js, mode 'desktop'). The shell (part B, src/anruf/) reports
// the current call as 'anruf' through src/lib/geraet.js; this module rings natively, shows the
// Windows hint while the window is out of sight and passes a choice from the hint back as
// 'anruf-aktion'. Part B checks the call number before it acts.
import { beobachten as geraetBeobachten, melden as geraetMelden } from '../lib/geraet.js'
import { aufrufen as nativAufrufen } from './native.js'
import { codexSteuerung } from './codex.js'
import { echteMedien } from './codex-medien.js'
import { geraetAnmeldung } from './anmeldung.js'

const AKTIONEN = ['annehmen', 'ablehnen', 'oeffnen']
const KLINGEL_MS = 45_000
const TON_WIEDERHOLUNG_MS = 400
// How long an early "Holen" waits for the device's sign-in (index.js) before codex.rs answers.
const ANMELDUNG_FRIST_MS = 15000

// The steering without Tauri, so tests/sprache-geraet.test.mjs drives it with a device fake.
// hinweisNoetig() resolves to true when the window is hidden, minimized or not focused.
export function anrufSteuerung({ beobachten, melden, aufrufen, hinweisNoetig, warnen = () => {}, seite = globalThis.window }) {
  let klingelt = null // the native side confirmed this call's ringtone
  let anrufer = null // latest incoming ringing call, whether the tone succeeded or not
  let wiederholung = null
  let hinweisWahl = null
  let verlaesstSeite = false
  let leermeldung = null
  const gemeldet = new Set() // calls that already had their Windows hint
  const rufen = (befehl, args) => aufrufen(befehl, args).catch(fehler => warnen(befehl, fehler))
  // Ringtone switches go out one after another, so the 'aus' for a replaced call can never
  // overtake the 'an' of the next one on the IPC threads.
  let klingelKette = Promise.resolve()
  function nochmalKlingeln(id) {
    clearTimeout(wiederholung)
    wiederholung = setTimeout(() => {
      wiederholung = null
      if (anrufer?.id !== id) return
      klingelt = null
      klingeln(id, true, anrufer.angerufen_am, true)
    }, TON_WIEDERHOLUNG_MS)
  }
  function klingeln(id, an, angerufenAm, letzterVersuch = false) {
    klingelKette = klingelKette.then(async () => {
      if (verlaesstSeite) return
      if (!an) {
        await rufen('anruf_klingelton', { id, an: false })
        if (klingelt === id) klingelt = null
        return
      }
      if (klingelt === id || (letzterVersuch && anrufer?.id !== id)) return
      const seit = Date.parse(angerufenAm)
      const restMs = Number.isFinite(seit) ? Math.min(KLINGEL_MS, Math.max(0, seit + KLINGEL_MS - Date.now())) : undefined
      try {
        await aufrufen('anruf_klingelton', restMs === undefined ? { id, an: true } : { id, an: true, restMs })
        klingelt = id
      } catch (fehler) {
        warnen('anruf_klingelton', fehler)
        if (!verlaesstSeite && !letzterVersuch && anrufer?.id === id && hinweisWahl !== id) nochmalKlingeln(id)
      }
    })
  }

  // One hint per call, only while the window is out of sight. A call counts as reported only
  // once its hint went out, so hiding or minimizing the window while it rings still shows the
  // hint. A trigger during a running check runs the check again afterwards.
  let prueft = false
  let nochmal = false
  async function hinweisPruefen() {
    if (verlaesstSeite) return
    if (prueft) { nochmal = true; return }
    prueft = true
    try {
      do {
        nochmal = false
        const id = anrufer?.id ?? null
        if (id === null || gemeldet.has(id)) break
        let noetig
        try { noetig = await hinweisNoetig() } catch { noetig = true }
        if (!verlaesstSeite && noetig && anrufer?.id === id && !gemeldet.has(id)) {
          gemeldet.add(id)
          rufen('anruf_melden', { id, von: String(anrufer?.partner ?? ''), kanal: String(anrufer?.kanal ?? '') })
        }
      } while (nochmal)
    } finally {
      prueft = false
    }
  }

  // The shell also clears its state when leaving the page. A null can arrive from an earlier
  // pagehide listener, so decide it in a separate task after all pagehide listeners ran.
  function seitenabbau() {
    verlaesstSeite = true
    clearTimeout(wiederholung)
    clearTimeout(leermeldung)
    wiederholung = null
    leermeldung = null
  }
  function seitenrueckkehr(event) {
    if (!event.persisted) return
    verlaesstSeite = false
    klingelt = anrufer = hinweisWahl = null
    gemeldet.clear()
  }
  seite?.addEventListener('pagehide', seitenabbau, true)
  seite?.addEventListener('pageshow', seitenrueckkehr, true)

  function anrufSetzen(anruf) {
    if (verlaesstSeite) return
    const eingehend = anruf?.status === 'klingelt' && anruf.richtung === 'eingehend' && Number.isSafeInteger(anruf.id) ? anruf.id : null
    const vorher = anrufer?.id ?? null
    anrufer = eingehend === null ? null : anruf
    // Ring once per incoming call; repeated reports of the same call neither restart nor extend
    // it (the native side stops after 45 s anyway). Any other state ends the ringing.
    if (eingehend !== vorher) {
      clearTimeout(wiederholung)
      wiederholung = null
      hinweisWahl = null
      if (vorher !== null) {
        klingeln(vorher, false)
        // The incoming-call hint would stay on screen until clicked.
        if (gemeldet.has(vorher)) rufen('anruf_hinweis_weg', { id: vorher })
      }
      if (eingehend !== null) klingeln(eingehend, true, anruf.angerufen_am)
    }
    hinweisPruefen()
  }
  const anrufAbmelden = beobachten('anruf', anruf => {
    clearTimeout(leermeldung)
    leermeldung = null
    if (verlaesstSeite) return
    if (anruf === null && anrufer) {
      leermeldung = setTimeout(() => {
        leermeldung = null
        anrufSetzen(null)
      }, 0)
    } else {
      anrufSetzen(anruf)
    }
  })

  // A choice from the Windows hint: the shell decides, the window comes to the front.
  async function aktion(nachricht) {
    const id = nachricht?.id
    if (verlaesstSeite || !anrufer || id !== anrufer.id || !AKTIONEN.includes(nachricht.aktion)) return
    if (nachricht.aktion !== 'oeffnen') {
      const { vorgang } = nachricht
      if (!Number.isSafeInteger(vorgang) || vorgang <= 0) return
      // Only a live native receipt can reach the shell. Rust owns the ringing pause and timeout.
      if (await rufen('anruf_hinweis_bestaetigen', { id, vorgang }) !== true ||
          verlaesstSeite || anrufer?.id !== id) return
      hinweisWahl = id
      clearTimeout(wiederholung)
      wiederholung = null
    }
    melden('anruf-aktion', { id, aktion: nachricht.aktion })
    rufen('fenster_nach_vorn')
  }

  // The window was hidden, minimized or lost the focus while a call rings.
  return {
    aktion, fensterGeaendert: hinweisPruefen,
    abmelden() {
      anrufAbmelden()
      anrufer = null
      seitenabbau()
      seite?.removeEventListener('pagehide', seitenabbau, true)
      seite?.removeEventListener('pageshow', seitenrueckkehr, true)
    },
  }
}

// Autostart switch in the settings, off by default. The probe app shows it locked; Rust refuses
// it there as well.
export async function autostartEinhaengen({ aufrufen, probe, ort = document.querySelector('#settings-view .workspace-width') }) {
  if (!ort || document.getElementById('autostart-wahl')) return
  const bereich = document.createElement('section')
  bereich.className = 'einstellung'
  bereich.id = 'autostart-wahl'
  bereich.setAttribute('aria-labelledby', 'autostart-titel')
  const titel = document.createElement('h2')
  titel.id = 'autostart-titel'
  titel.textContent = 'Start'
  const karte = document.createElement('label')
  karte.className = 'modus-karte autostart-karte'
  const schalter = document.createElement('input')
  schalter.type = 'checkbox'
  schalter.id = 'autostart-schalter'
  const text = document.createElement('span')
  text.textContent = 'Mit Windows starten'
  karte.append(schalter, text)
  const hinweis = document.createElement('p')
  hinweis.className = 'workspace-detail'
  hinweis.id = 'autostart-hinweis'
  hinweis.textContent = 'Hallosaurus wartet dann im Infobereich und klingelt bei Anrufen.'
  bereich.append(titel, karte, hinweis)
  const werkzeuge = ort.querySelector('#werkzeuge')
  if (werkzeuge) werkzeuge.before(bereich)
  else ort.append(bereich)

  if (probe) {
    schalter.disabled = true
    hinweis.textContent = 'In der Probe-App bleibt der Autostart aus.'
    return
  }
  schalter.disabled = true
  try {
    schalter.checked = await aufrufen('autostart_lesen')
    schalter.disabled = false
  } catch (fehler) {
    hinweis.textContent = fehler.meldung
  }
  schalter.addEventListener('change', async () => {
    const gewuenscht = schalter.checked
    schalter.disabled = true
    try {
      schalter.checked = await aufrufen('autostart_setzen', { an: gewuenscht })
    } catch (fehler) {
      schalter.checked = !gewuenscht
      hinweis.textContent = fehler.meldung
    } finally {
      schalter.disabled = false
    }
  })
}

// Starts with the first sign-in by a person. The demo key 123 has no voice calls, so it gets
// neither ringing nor hints nor the autostart switch (docs/anrufe.md 7a). The
// page signs in once (src/main.js); another identity needs a reload.
// The switch "Codex (Probe)" (docs/anrufe.md 7a): only in the probe app, off by default. Its
// state is document.documentElement.dataset.codexProbe ('an' | 'aus', set at every start, also in
// the real app) and the window event 'hallosaurus-codex-probe' with detail { an }.
export function codexProbeMelden(an) {
  document.documentElement.dataset.codexProbe = an ? 'an' : 'aus'
  window.dispatchEvent(new CustomEvent('hallosaurus-codex-probe', { detail: { an } }))
}

export function codexSchalterEinhaengen({ steuerung, ort = document.querySelector('#settings-view .workspace-width') }) {
  if (!ort || document.getElementById('codex-probe-wahl')) return
  const bereich = document.createElement('section')
  bereich.className = 'einstellung'
  bereich.id = 'codex-probe-wahl'
  bereich.setAttribute('aria-labelledby', 'codex-probe-titel')
  const titel = document.createElement('h2')
  titel.id = 'codex-probe-titel'
  titel.textContent = 'Codex (Probe)'
  const karte = document.createElement('label')
  karte.className = 'modus-karte autostart-karte'
  const schalter = document.createElement('input')
  schalter.type = 'checkbox'
  schalter.id = 'codex-probe-schalter'
  const text = document.createElement('span')
  text.textContent = 'Codex im Gespräch anbieten'
  karte.append(schalter, text)
  const hinweis = document.createElement('p')
  hinweis.className = 'workspace-detail'
  hinweis.textContent = 'Nur in der Probe-App. Codex hört erst mit, wenn du ihn im Gespräch dazuholst.'
  bereich.append(titel, karte, hinweis)
  const vor = ort.querySelector('#werkzeuge')
  if (vor) vor.before(bereich)
  else ort.append(bereich)
  schalter.addEventListener('change', () => {
    steuerung.schalter(schalter.checked)
    codexProbeMelden(schalter.checked)
  })
}

export function spracheStarten({ beobachten = geraetBeobachten } = {}) {
  let gestartet = false
  beobachten('angemeldet', angemeldet => {
    if (gestartet || !angemeldet || angemeldet.demo) return
    gestartet = true
    starten(angemeldet.name)
  })
}

function starten(person) {
  const tauri = window.__TAURI__
  const fenster = tauri?.window?.getCurrentWindow?.()
  const hinweisNoetig = async () => {
    try {
      const [sichtbar, minimiert, fokus] = await Promise.all([fenster.isVisible(), fenster.isMinimized(), fenster.isFocused()])
      return !sichtbar || minimiert || !fokus
    } catch {
      return document.hidden || !document.hasFocus()
    }
  }
  const steuerung = anrufSteuerung({
    beobachten: geraetBeobachten, melden: geraetMelden, aufrufen: nativAufrufen, hinweisNoetig,
    warnen: (befehl, fehler) => console.warn(befehl, fehler?.meldung ?? fehler, fehler?.detail ?? ''),
  })
  tauri?.event?.listen?.('anruf-aktion', ({ payload }) => steuerung.aktion(payload))
  // Hiding (×), minimizing or leaving the window while a call rings brings its hint.
  fenster?.onFocusChanged?.(() => steuerung.fensterGeaendert())
  document.addEventListener('visibilitychange', () => steuerung.fensterGeaendert())
  autostartEinhaengen({ aufrufen: nativAufrufen, probe: import.meta.env.VITE_PROBE === '1' })

  // Codex in the call (stage 2). Part B waits for 'nur_wir-gesperrt' once codexProbe is set.
  const codex = codexSteuerung({
    beobachten: geraetBeobachten, melden: geraetMelden, aufrufen: nativAufrufen, person,
    anmeldungAbwarten: () => geraetAnmeldung.abwarten(ANMELDUNG_FRIST_MS),
    medien: echteMedien({ aufrufen: nativAufrufen }),
    warnen: (befehl, fehler) => console.warn(befehl, fehler?.meldung ?? fehler, fehler?.detail ?? ''),
  })
  tauri?.event?.listen?.('codex-ereignis', ({ payload }) => codex.ereignis(payload))
  codexProbeMelden(false)
  if (import.meta.env.VITE_PROBE === '1') codexSchalterEinhaengen({ steuerung: codex })
  return steuerung
}
