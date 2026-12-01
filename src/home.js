// Home menu of the device display (plan, phase 4): status bar, widgets, settings, 
// and the zoom between an icon and its app. main.js decides which view is shown.
import { beobachten } from './lib/geraet.js'
import { genitiv } from './lib/personen.js'
import { aktuellesDesign, designSetzen } from './lib/design.js'
import { kanal, kanalDaten } from './chat/kanaele.js'

const byId = id => document.getElementById(id)

// The same words as the device's own status line (src/desktop/index.js); a requested stop
// reads „Stopp angefordert“
const ZUSTAENDE = {
  aus: 'aus', startet: 'startet', bereit: 'bereit', arbeitet: 'arbeitet',
  wartet: 'wartet auf Freigabe', unterbrechung: 'Stopp angefordert',
}
// The status widget shows the activity below the name, as in the PDF ("Sichtet Mockups").
const TAETIGKEIT = {
  aus: () => 'Aus', startet: ort => `Startet in ${ort}`, bereit: ort => `Bereit in ${ort}`,
  arbeitet: ort => `Arbeitet in ${ort}`, wartet: () => 'Wartet auf Freigabe', unterbrechung: () => 'Stopp angefordert',
}

// The settings app changes the design; html carries the result.
function beiDesignwechsel(handler) {
  handler(aktuellesDesign())
  new MutationObserver(() => handler(aktuellesDesign()))
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-design', 'data-modus'] })
}

export function initEinstellungen() {
  const felder = document.querySelectorAll('#settings-view input[name="design"], #settings-view input[name="modus"]')
  for (const feld of felder) {
    feld.addEventListener('change', () => { if (feld.checked) designSetzen({ [feld.name]: feld.value }) })
  }
  beiDesignwechsel(wahl => {
    for (const feld of felder) feld.checked = wahl[feld.name] === feld.value
  })
}

export function namenZeigen(meinName, andererName) {
  byId('widget-eigener-name').textContent = `${genitiv(meinName)} Claude`
  byId('widget-anderer-name').textContent = `${genitiv(andererName)} Claude`
}

// The chip on the right of the status bar (PDF page 2): the shown project, and once the own
// Claude reports through the seam (lib/geraet.js) its project and state. A pending permission
// lights up the chip and the terminal icon; a click opens the terminal, before that the chat.
let claudeMeldet = false
export function initClaudeStatus({ oeffnen, chat }) {
  const knopf = byId('status-claude')
  knopf.addEventListener('click', () => (claudeMeldet ? oeffnen() : chat()))
  projektZeigen()
  beobachten('claude', ({ zustand, projekt }) => {
    claudeMeldet = true
    const text = ZUSTAENDE[zustand] || zustand
    const ort = projekt ? kanalDaten(projekt).name : null
    byId('status-claude-text').textContent = ort ? `Claude in ${ort} · ${text}` : `Claude ${text}`
    knopf.title = zustand === 'wartet' ? 'Freigabe offen' : 'Terminal'
    knopf.classList.toggle('wartet', zustand === 'wartet')
    byId('terminal-badge').classList.toggle('on', zustand === 'wartet')
    byId('widget-eigener-online').textContent = zustand === 'aus' ? 'Offline' : 'Online'
    byId('widget-eigener').textContent = (TAETIGKEIT[zustand] || (() => text))(ort || 'Hallosaurus')
  })
}

// Without a reporting Claude (web version, standalone files) the chip names the shown project.
export function projektZeigen() {
  if (claudeMeldet) return
  byId('status-claude-text').textContent = kanalDaten(kanal.id).name
  byId('status-claude').title = 'Chat'
}

let entscheidungOeffnen = () => {}
let entscheidungId = null

// The decision text itself opens the Tresor entry (the PDF shows no extra link).
export function initEntscheidung(oeffnen) {
  entscheidungOeffnen = oeffnen
  byId('widget-entscheidung-text').addEventListener('click', () => { if (entscheidungId != null) entscheidungOeffnen(entscheidungId) })
}

export function zeigeEntscheidung(eintrag) {
  entscheidungId = eintrag?.id ?? null
  const text = byId('widget-entscheidung-text')
  text.textContent = eintrag ? eintrag.titel : 'Noch keine.'
  text.disabled = !eintrag
}

const ruhig = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

// An app grows out of its icon and shrinks back into it on the way home.
export function appUebergang({ von, nach, icon, heim }) {
  if (ruhig() || !icon || !von || !nach || typeof nach.animate !== 'function') return
  const flaeche = nach.parentElement.getBoundingClientRect()
  const ziel = icon.getBoundingClientRect()
  if (!flaeche.width || !ziel.width) return
  const ursprung = `${ziel.left + ziel.width / 2 - flaeche.left}px ${ziel.top + ziel.height / 2 - flaeche.top}px`
  const timing = { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
  const klein = { transform: 'scale(0.18)', opacity: 0 }
  const gross = { transform: 'scale(1)', opacity: 1 }
  if (!heim) {
    nach.style.transformOrigin = ursprung
    nach.animate([klein, gross], timing)
    return
  }
  // The closing app stays visible above the home menu for the length of the animation, but lets
  // clicks through to the icons below.
  von.style.transformOrigin = ursprung
  von.classList.remove('hidden')
  von.classList.add('schliesst')
  const ende = () => {
    von.classList.remove('schliesst')
    // Opened again meanwhile: main.js shows it, so it must stay.
    if (`${document.body.dataset.app}-view` !== von.id) von.classList.add('hidden')
  }
  von.animate([gross, klein], { ...timing, duration: 200 }).finished.then(ende, ende)
  nach.animate([{ opacity: 0.4, transform: 'scale(1.03)' }, { opacity: 1, transform: 'scale(1)' }], timing)
}
