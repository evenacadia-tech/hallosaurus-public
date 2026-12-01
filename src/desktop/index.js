import { melden, beobachten } from '../lib/geraet.js'
import { identity } from '../lib/identity.js'
import { aufrufen, kanalOeffnen } from './native.js'
import { terminalAnlegen } from './terminal.js'
import { projektName, projektWaehlen } from './projektwahl.js'

const ZUSTAENDE = {
  aus: 'aus',
  startet: 'startet',
  bereit: 'bereit',
  arbeitet: 'arbeitet',
  wartet: 'Freigabe nötig',
  unterbrechung: 'Stopp angefordert',
}

function element(tag, klasse, text) {
  const node = document.createElement(tag)
  node.className = klasse
  if (text) node.textContent = text
  return node
}

// The own Claude inside the device: project choice, terminal and stop key (plan, steps 1, 2
// and 4). The shell learns about it only through src/lib/geraet.js.
export function geraetStarten({ status, stopp }) {
  const view = document.getElementById('terminal-view')
  const kopf = element('div', 'geraet-terminal-kopf')
  const ort = element('span', 'geraet-terminal-ort', 'Kein Projekt aktiv')
  const wechseln = element('button', 'geraet-wechseln', 'Projekt auswählen')
  wechseln.type = 'button'
  const flaeche = element('div', 'geraet-terminal')
  const back = view.querySelector('.app-back')
  flaeche.addEventListener('keydown', event => {
    if (event.key !== 'F9' || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey || event.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    back.click()
  }, true)
  // Stop leaves background tasks running; the feedback names them.
  const hintergrundZeile = element('p', 'geraet-hintergrund')
  hintergrundZeile.setAttribute('role', 'status')
  hintergrundZeile.hidden = true
  const fehlerZeile = element('p', 'geraet-fehler')
  fehlerZeile.setAttribute('role', 'alert')
  fehlerZeile.hidden = true
  kopf.append(ort, wechseln)
  view.querySelector('.terminal-hinweis').replaceWith(kopf, fehlerZeile, hintergrundZeile, flaeche)

  let launch = null // { launchId, generation } of the running session
  let ziel = null // { folderId, projekt, pfad } of the running or starting session
  let zustand = 'aus'
  let hinweis = ''
  let hintergrund = []
  let zugelassen = false
  let waehltGerade = false
  let eingaben = Promise.resolve()

  // A rejected keystroke or resize must be visible, otherwise typing seems to do nothing.
  const fehlerZeigen = error => { fehlerZeile.textContent = error.meldung; fehlerZeile.hidden = false }
  function showIoError(owner, error) {
    // Resizes and queued input can reach Rust before the console exists or after it ends.
    if (launch !== owner || error.code === 'stale_launch') return
    fehlerZeigen(error)
  }
  const term = terminalAnlegen(flaeche, {
    // Keystrokes must reach claude.exe in order, so every write waits for the previous one.
    eingabe(data) {
      const aktuell = launch
      if (!aktuell) return
      eingaben = eingaben
        .then(() => { if (launch === aktuell) return aufrufen('write', { launch: aktuell, data }) })
        .then(() => { if (launch === aktuell) fehlerZeile.hidden = true }, error => showIoError(aktuell, error))
    },
    groesse(cols, rows) {
      const aktuell = launch
      if (aktuell) aufrufen('resize', { launch: aktuell, cols, rows }).catch(error => showIoError(aktuell, error))
    },
  })

  function anzeigen() {
    // Visible texts stay short.
    const name = ziel ? projektName(ziel.projekt) : ''
    status.textContent = ziel ? `${name} · ${hinweis || ZUSTAENDE[zustand] || zustand}` : 'Kein Projekt'
    status.classList.toggle('geraet-wartet', zustand === 'wartet')
    status.dataset.zustand = zustand // LED in the chin
    status.title = zustand === 'wartet' ? 'Freigabe im Terminal' : 'Terminal'
    if (ziel && zustand === 'startet') status.title = 'Falls Claude nachfragt, im Terminal bestätigen.'
    // Stop acts only while Claude works or waits; idle, it would only look broken.
    stopp.disabled = !launch || !['arbeitet', 'wartet'].includes(zustand)
    stopp.title = stopp.disabled ? 'Stopp · Claude ruht' : 'Stopp'
    ort.textContent = ziel ? `${name} · ${ziel.pfad}` : 'Kein Projekt aktiv'
    wechseln.textContent = launch ? 'Projekt wechseln' : 'Projekt auswählen'
    kopf.classList.toggle('ohne-projekt', !ziel)
    flaeche.hidden = !ziel
    back.title = ziel ? 'Zurück (Strg+Umschalt+F9)' : 'Zurück'
    back.setAttribute('aria-label', back.title)
    if (ziel) back.setAttribute('aria-keyshortcuts', 'Control+Shift+F9')
    else back.removeAttribute('aria-keyshortcuts')
    const laufend = launch ? hintergrund : []
    hintergrundZeile.hidden = !laufend.length
    hintergrundZeile.textContent = laufend.length ? `Läuft weiter: ${laufend.join(', ')}` : ''
    if (laufend.length) status.title += ` · ${hintergrundZeile.textContent}`
    melden('claude', { zustand, projekt: ziel?.projekt ?? null })
  }

  function statusVerarbeiten(eigener, nachricht) {
    if (!eigener || launch !== eigener) return
    if (nachricht.launchId !== eigener.launchId || nachricht.generation !== eigener.generation) return
    zustand = nachricht.zustand
    hinweis = nachricht.hinweis || ''
    if (Array.isArray(nachricht.hintergrund)) hintergrund = nachricht.hintergrund.filter(text => typeof text === 'string')
    if (zustand === 'aus') {
      launch = null
      term.zeile('\r\n[Claude beendet]')
    }
    anzeigen()
  }

  // Starts Claude in a checked folder. Returns null on success, otherwise the message to show.
  async function starten(neu) {
    flaeche.hidden = false
    melden('oeffnen', { app: 'terminal' })
    await new Promise(requestAnimationFrame)
    term.anpassen()
    let eigener = null
    let bestaetigt = 0
    let geplant = false
    const ausgabe = kanalOeffnen(daten => {
      if (!eigener || launch !== eigener) return
      const bytes = new Uint8Array(daten)
      // Flow control: confirm parsed bytes cumulatively, at most one call per task.
      term.schreiben(bytes, () => {
        bestaetigt += bytes.length
        if (geplant) return
        geplant = true
        setTimeout(() => {
          geplant = false
          if (launch === eigener) aufrufen('ack', { launch: eigener, totalBytes: bestaetigt }).catch(() => {})
        }, 0)
      })
    })
    const statusKanal = kanalOeffnen(nachricht => statusVerarbeiten(eigener, nachricht))
    try {
      eigener = await aufrufen('attach', { output: ausgabe, status: statusKanal })
      launch = eigener
      ziel = neu
      zustand = 'startet'
      hinweis = ''
      hintergrund = []
      anzeigen()
      await aufrufen('start', { launch: eigener, folderId: neu.folderId, cols: term.cols, rows: term.rows })
      if (launch === eigener) {
        fehlerZeile.hidden = true
        // Apply the latest size now that the native console exists.
        aufrufen('resize', { launch: eigener, cols: term.cols, rows: term.rows }).catch(error => showIoError(eigener, error))
      }
    } catch (error) {
      if (launch === eigener) launch = null
      ziel = null
      zustand = 'aus'
      hinweis = ''
      anzeigen()
      fehlerZeigen(error)
      return error.meldung
    }
    melden('projekt', { id: neu.projekt })
    return null
  }

  async function waehlen() {
    if (waehltGerade) return
    waehltGerade = true
    let meldung = ''
    let retryTarget = null
    try {
      for (;;) {
        const neu = await projektWaehlen({ laufend: launch ? ziel : null, meldung, retryTarget })
        if (!neu) return
        if (launch) {
          const alt = launch
          launch = null
          zustand = 'aus'
          anzeigen()
          await aufrufen('close', { launch: alt }).catch(() => {})
        }
        meldung = await starten(neu)
        if (!meldung) return
        retryTarget = neu
      }
    } finally {
      waehltGerade = false
    }
  }

  async function freischalten() {
    try {
      // The key travels as the raw IPC body, so it never sits in a JSON argument structure.
      await aufrufen('authorize', new TextEncoder().encode(identity.key))
    } catch (error) {
      ort.textContent = error.meldung
      return
    }
    zugelassen = true
    waehlen()
  }

  status.addEventListener('click', () => melden('oeffnen', { app: 'terminal' }))
  stopp.addEventListener('click', () => {
    const owner = launch
    if (owner) aufrufen('stop', { launch: owner }).catch(error => {
      if (launch === owner) { hinweis = error.meldung; anzeigen() }
    })
  })
  wechseln.addEventListener('click', () => (zugelassen ? waehlen() : freischalten()))

  beobachten('app', ({ app }) => {
    if (app === 'terminal') requestAnimationFrame(() => {
      if (document.body.dataset.app !== 'terminal') return
      if (!flaeche.hidden) { term.anpassen(); term.fokus() }
      else if (!wechseln.hidden) wechseln.focus()
    })
  })

  let angemeldet = false
  beobachten('angemeldet', ({ demo }) => {
    if (angemeldet) return
    angemeldet = true
    if (demo) {
      ort.textContent = 'Vorführzugang ohne Claude'
      wechseln.hidden = true
      return
    }
    freischalten()
  })

  anzeigen()
}
