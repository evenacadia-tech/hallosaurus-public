import { KANAELE } from '../chat/kanaele.js'
import { aufrufen } from './native.js'

export const projektName = id => KANAELE.find(k => k.id === id)?.name || 'Unbekanntes Projekt'

function element(tag, klasse, text) {
  const node = document.createElement(tag)
  if (klasse) node.className = klasse
  if (text) node.textContent = text
  return node
}

function knopf(text, klasse = '') {
  const node = element('button', klasse, text)
  node.type = 'button'
  return node
}

// "Welches Projekt?" (plan, step 1). Resolves with the checked target { folderId, projekt, pfad }
// or with null when the person keeps the current state. Cancelling the folder dialog keeps
// the question open. With `laufend` (the running target) a switch needs a confirmation first.
export function projektWaehlen({ laufend = null, meldung = '', retryTarget = null } = {}) {
  return new Promise(resolve => {
    const opener = document.activeElement
    const overlay = element('div', 'geraet-projektwahl')
    overlay.tabIndex = -1
    overlay.lang = 'de'
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.setAttribute('aria-labelledby', 'geraet-projektwahl-titel')
    const karte = element('div', 'geraet-karte')
    const titel = element('h2', '', 'Welches Projekt?')
    titel.id = 'geraet-projektwahl-titel'
    const header = element('div', 'geraet-frage-kopf')
    const close = knopf('×', 'geraet-frage-schliessen')
    close.setAttribute('aria-label', 'Projektwahl schließen')
    header.append(titel, close)
    const liste = element('div', 'geraet-vorschlaege')
    const ordner = knopf('Ordner auswählen', 'geraet-ordner')
    const status = element('p', 'geraet-meldung')
    status.setAttribute('role', 'status')
    const erneut = knopf('Erneut')
    const weiter = knopf('Wechseln', 'geraet-primaer')
    const zurueck = knopf(laufend ? 'Abbrechen' : 'Ohne Claude fortfahren')
    const aktionen = element('div', 'geraet-aktionen')
    aktionen.append(erneut, weiter, zurueck)
    karte.append(header, liste, ordner, status, aktionen)
    overlay.append(karte)
    // Keep the display and chin out of the focus order. The casing's stop and window keys
    // must still work while a session is running, including during a project switch.
    const background = [...document.body.children, document.querySelector('.geraet-status')].filter(node => node && !node.inert)
    for (const node of background) node.inert = true
    document.body.append(overlay)
    // Clicking an inert surface can still blur its neighbour onto the body in WebView2.
    overlay.addEventListener('focusout', event => {
      if (event.relatedTarget) return
      queueMicrotask(() => {
        if (overlay.isConnected && document.hasFocus() && document.activeElement === document.body) overlay.focus()
      })
    })

    let kandidat = retryTarget
    let beschaeftigt = false
    erneut.hidden = !retryTarget
    weiter.hidden = true
    status.textContent = meldung

    const fertig = wert => {
      document.removeEventListener('keydown', handleKey, true)
      overlay.remove()
      for (const node of background) node.inert = false
      if (!wert) {
        const app = document.body.dataset.app
        const fallback = app === 'home' ? '#nav-terminal' : app === 'terminal' ? '.geraet-wechseln' : '#' + app + '-view h1'
        const target = opener !== document.body && opener?.getClientRects().length ? opener : document.querySelector(fallback)
        target?.focus()
      }
      resolve(wert)
    }
    function handleKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (!beschaeftigt) fertig(null)
        return
      }
      if (event.key !== 'Tab') return
      const buttons = [...overlay.querySelectorAll('button:enabled')].filter(node => node.getClientRects().length)
      const next = buttons.indexOf(document.activeElement) + (event.shiftKey ? -1 : 1)
      if (next < 0 || next >= buttons.length || !overlay.contains(document.activeElement)) {
        event.preventDefault()
        const target = event.shiftKey ? buttons.at(-1) : buttons[0]
        ;(target || overlay).focus()
      }
    }
    document.addEventListener('keydown', handleKey, true)
    close.addEventListener('click', () => fertig(null))
    const sperren = an => {
      beschaeftigt = an
      if (an) overlay.focus()
      for (const b of overlay.querySelectorAll('button')) b.disabled = an
    }

    async function pruefen(ziel) {
      const trigger = document.activeElement
      kandidat = ziel
      erneut.hidden = true
      weiter.hidden = true
      status.textContent = 'Prüfe Ordner …'
      sperren(true)
      try {
        await aufrufen('check_folder', { folderId: ziel.folderId })
      } catch (error) {
        status.textContent = error.meldung
        erneut.hidden = error.code !== 'seat_busy'
        sperren(false)
        const next = erneut.hidden ? trigger : erneut
        ;(next.getClientRects().length ? next : ordner).focus()
        return
      }
      sperren(false)
      if (laufend && ziel.folderId === laufend.folderId) { fertig(null); return }
      if (!laufend) { fertig(ziel); return }
      status.textContent = `${projektName(laufend.projekt)} beenden, ${projektName(ziel.projekt)} starten?`
      weiter.hidden = false
      weiter.focus()
    }

    erneut.addEventListener('click', () => { if (kandidat) pruefen(kandidat) })
    weiter.addEventListener('click', () => { if (kandidat) fertig(kandidat) })
    zurueck.addEventListener('click', () => fertig(null))
    ordner.addEventListener('click', async () => {
      if (beschaeftigt) return
      sperren(true)
      let ziel
      try {
        ziel = await aufrufen('pick_folder')
      } catch (error) {
        status.textContent = error.meldung
        return
      } finally {
        sperren(false)
        ordner.focus()
      }
      if (ziel) pruefen(ziel)
    })

    sperren(true)
    aufrufen('suggestions')
      .then(vorschlaege => {
        for (const ziel of vorschlaege) {
          const eintrag = knopf('', 'geraet-vorschlag')
          eintrag.append(element('strong', '', projektName(ziel.projekt)), element('span', '', ziel.pfad))
          if (laufend && ziel.folderId === laufend.folderId) eintrag.setAttribute('aria-current', 'true')
          eintrag.addEventListener('click', () => { if (!beschaeftigt) pruefen(ziel) })
          liste.append(eintrag)
        }
        if (!vorschlaege.length && !meldung) status.textContent = 'Noch kein Ordner verbunden.'
        ;(liste.firstElementChild || ordner).classList.add('geraet-primaer')
      })
      .catch(error => { status.textContent = [meldung, error.meldung].filter(Boolean).join(' ') })
      .finally(() => {
        sperren(false)
        const first = retryTarget ? erneut : liste.querySelector('button') || ordner
        first.focus()
      })
  })
}
