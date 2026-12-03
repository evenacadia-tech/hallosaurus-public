// Chat comfort: the "new since" marker, search, pins and replies.
// The server side is sql/chat-komfort.sql; on a
// server without it, pins and replies stay hidden and search covers the loaded messages.
// main.js starts it with ctx (docs/anrufe.md 7a, "Komfort-Anschlüsse"); of it only openSource is used.
import { db } from '../lib/supabase.js'
import { identity } from '../lib/identity.js'
import { KANAELE, kanal, lesestand, lesestandMerken } from './kanaele.js'
import { chatEreignisse, kanalGesehen, ladeBis, nachrichten, schmueckeZeilen, ungeleseneFehlen, verlaufBereit } from './messages.js'
import { antwortSetzen, antwortZiel, entwurfEreignisse } from './drafts.js'

const byId = id => document.getElementById(id)
const box = () => byId('messages')
const ruhig = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

const SVG = inhalt => '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inhalt + '</svg>'
const ZEICHEN = {
  lupe: SVG('<circle cx="9" cy="9" r="5.5"/><path d="m13.2 13.2 3.8 3.8"/>'),
  antworten: SVG('<path d="M8 5 3.5 9.5 8 14"/><path d="M4 9.5h7.5a5 5 0 0 1 5 5v1"/>'),
  nadel: SVG('<path d="M7 3h6l-.8 5 2.8 3H5l2.8-3z"/><path d="M10 11v6"/>'),
  unten: SVG('<path d="M10 4v11m-5-5 5 5 5-5"/>'),
  zu: SVG('<path d="m5 5 10 10M15 5 5 15"/>'),
}

function element(tag, klasse, text) {
  const node = document.createElement(tag)
  if (klasse) node.className = klasse
  if (text != null) node.textContent = text
  return node
}

function knopf(klasse, zeichen, name, aktion) {
  const node = element('button', klasse)
  node.type = 'button'
  if (zeichen) node.innerHTML = zeichen
  if (name) { node.setAttribute('aria-label', name); node.title = name }
  node.addEventListener('click', aktion)
  return node
}

const kurz = (text, laenge) => {
  const glatt = String(text || 'Anhang').replace(/\s+/g, ' ').trim()
  return glatt.length > laenge ? glatt.slice(0, laenge).trimEnd() + ' …' : glatt
}

function wann(ts, immerMitTag = false) {
  const d = new Date(ts), heute = new Date(), gestern = new Date(heute)
  gestern.setDate(heute.getDate() - 1)
  const uhr = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
  if (d.toDateString() === heute.toDateString()) return immerMitTag ? 'Heute ' + uhr : uhr
  if (d.toDateString() === gestern.toDateString()) return 'Gestern ' + uhr
  return d.toLocaleDateString('de-DE', { day: 'numeric', month: 'long' }) + ' ' + uhr
}

const zeile = id => box().querySelector(`[data-message-id="${CSS.escape(String(id))}"]`)

// --- Server ------------------------------------------------------------------------------

let server = null // true once the comfort RPCs answered, false on a server without them
const fehlt = error => error?.code === 'PGRST202'

async function rpc(name, args) {
  const { data, error } = await db.rpc(name, { p_schluessel: identity.key, ...args })
  if (error) throw error
  return data
}

// Message numbers arrive as JSON numbers. Past 2^53 − 1 they are rounded on the way in and may then
// name another message, so pins, replies, quotes, jumps and paging never use such a number.
const genau = n => Number.isSafeInteger(n) && n > 0
const ungenau = () => melden('Diese Nachrichtennummer ist zu groß, um sie genau zu lesen. Anheften, Antworten und Springen gehen hier nicht.')

// --- Unread marker -----------------------------------------------------------------------

const hoechste = id => nachrichten(id).reduce((max, m) => Math.max(max, Number(m.id) || 0), 0)

// On the first visit everything counts as read.
function erstmals(id) {
  if (identity.key && verlaufBereit(id) && lesestand(id) === null) lesestandMerken(id, hoechste(id))
}
function ersteNeue(id) {
  const stand = lesestand(id)
  if (stand === null) return null
  return nachrichten(id).find(m => Number(m.id) > stand && m.user_name !== identity.name) || null
}

const chatSichtbar = () => document.body.classList.contains('view-chat')
// A dialog on top (the question sheet, a source, a decision) or the project picker hides the conversation.
const verdeckt = () => document.querySelector('dialog[open], .geraet-projektwahl') !== null
// A call has priority (part B): its banner while it rings, its strip while it runs beside the chat,
// body[data-app="anruf"] while its view is open.
const klingelt = () => byId('anruf-banner')?.hidden === false
const imGespraech = () => byId('anruf-leiste')?.hidden === false
const imAnruf = () => document.body.dataset.app === 'anruf'
const amEnde = () => { const c = box(); return c.scrollHeight - c.scrollTop - c.clientHeight < 60 }
let wartet = false // between opening the chat and placing the marker nothing counts as seen
let zurQuelle = false // from an announced jump to a source until the view rests there

function merkeGelesen() {
  if (wartet || zurQuelle || !identity.key || !chatSichtbar() || verdeckt() || suche.offen || !verlaufBereit(kanal.id)) return
  if (document.visibilityState !== 'visible' || !document.hasFocus() || !amEnde()) return
  const neu = hoechste(kanal.id)
  if (neu > (lesestand(kanal.id) ?? -1)) lesestandMerken(kanal.id, neu)
}

/** Places the marker before the first unread message and jumps there. */
function oeffnen() {
  wartet = false
  box().querySelector('.msg-neu-trenner')?.remove()
  if (!identity.key || !chatSichtbar() || !verlaufBereit(kanal.id)) return endeZeigen()
  erstmals(kanal.id)
  const neu = ersteNeue(kanal.id)
  const row = neu && zeile(neu.id)
  if (row) {
    const abgeschnitten = ungeleseneFehlen(kanal.id) && neu === nachrichten(kanal.id)[0]
    const trenner = element('div', 'msg-neu-trenner', abgeschnitten ? 'Neu · Älteres ist auch ungelesen' : 'Neu seit ' + wann(neu.created_at))
    row.before(trenner)
    const c = box()
    if (!zurQuelle) c.scrollTo({ top: c.scrollTop + trenner.getBoundingClientRect().top - c.getBoundingClientRect().top - 8, behavior: 'instant' })
  }
  endeZeigen()
  merkeGelesen()
}

// main.js announces a jump to a source ('hallosaurus-quelle') right before it moves: the search
// gives the messages back at once, where the reader left them, and a chat opened for the jump is not
// scrolled to the marker. The jump starts in the next frame and scrolls smoothly; what the view
// passes on the way does not count as seen, so the hold ends only once the scrolling rests.
let quelleRuht = null
function quelleKommt() {
  zurQuelle = true
  sucheSchliessen()
  requestAnimationFrame(() => requestAnimationFrame(quelleAbwarten))
}
function quelleAbwarten() {
  clearTimeout(quelleRuht)
  quelleRuht = setTimeout(() => { zurQuelle = false; merkeGelesen() }, 300)
}

/** The conversation can be looked at again: the window is back, or what covered it closed. */
function wiederDa() {
  if (!chatSichtbar() || verdeckt() || suche.offen || document.visibilityState !== 'visible') return
  const neu = ersteNeue(kanal.id)
  if (neu && box().querySelector('.msg-neu-trenner')?.nextElementSibling !== zeile(neu.id)) oeffnen()
  else merkeGelesen()
}

const zumEnde = knopf('komfort-zum-ende', ZEICHEN.unten + '<span>Zum Ende</span>', '', () =>
  box().scrollTo({ top: box().scrollHeight, behavior: ruhig() ? 'instant' : 'smooth' }))
zumEnde.hidden = true
let endeSpaeter = null
const ohneEnde = () => !chatSichtbar() || suche.offen || amEnde()
function endeZeigen() {
  clearTimeout(endeSpaeter)
  if (ohneEnde()) zumEnde.hidden = true
  // A smooth scroll to a new message passes through "not at the end"; wait before offering the button.
  else if (zumEnde.hidden) endeSpaeter = setTimeout(() => { zumEnde.hidden = ohneEnde() }, 300)
}

// --- Jumping -----------------------------------------------------------------------------

const meldung = element('p', 'komfort-meldung')
meldung.setAttribute('role', 'status')
meldung.hidden = true
let meldungZeit = null
function melden(text) {
  clearTimeout(meldungZeit)
  meldung.textContent = text
  meldung.hidden = !text
  if (text) { zeigeStelle(meldung); meldungZeit = setTimeout(() => melden(''), 6000) }
}

let quelleOeffnen = null // main.js shows a single message in its source dialog

async function springeZu(nummer) {
  if (!genau(Number(nummer))) return ungenau()
  const id = kanal.id
  sucheSchliessen() // the target lies in the conversation an open search covers
  let row = zeile(nummer)
  if (!row) {
    melden('Ältere Nachrichten werden geladen …')
    const da = await ladeBis(id, Number(nummer))
    // Quotes of the loaded messages go in before the jump, so nothing shifts the target afterwards.
    if (da) await bezuegeLaden(id)
    if (id !== kanal.id) return
    melden('')
    // Whatever took the display while this loaded (a call view, a sheet) keeps it.
    if (!chatSichtbar() || verdeckt()) return
    if (da) row = zeile(nummer)
    // Too far back to load into the conversation: show it on its own, but its modal dialog
    // would take the buttons of a ringing banner or of a running call away.
    else if (quelleOeffnen) {
      if (klingelt() || imGespraech()) return melden('Diese Nachricht ist weit zurück. Nach dem Anruf noch einmal antippen.')
      return quelleOeffnen({ kind: 'message', id: Number(nummer) })
    }
  }
  if (!row) return melden('Diese Nachricht ist hier nicht zu erreichen.')
  const c = box()
  const frei = Math.max(0, (c.clientHeight - row.offsetHeight) / 2)
  c.scrollTo({ top: c.scrollTop + row.getBoundingClientRect().top - c.getBoundingClientRect().top - frei, behavior: 'instant' })
  row.classList.add('msg-treffer')
  clearTimeout(row.komfortZeit)
  row.komfortZeit = setTimeout(() => row.classList.remove('msg-treffer'), 2500)
  row.focus({ preventScroll: true })
}

// --- Pins --------------------------------------------------------------------------------

const pins = new Map()
const pinLauf = new Map()
const leiste = element('div', 'komfort-pins')
leiste.hidden = true
const angeheftet = nummer => genau(nummer) && (pins.get(kanal.id) || []).some(p => Number(p.nachricht_id) === nummer)

async function pinsLaden(id) {
  if (!identity.key || server === false) return
  const lauf = (pinLauf.get(id) || 0) + 1
  pinLauf.set(id, lauf)
  try {
    const rows = await rpc('hallo_pins_lesen', { p_kanal: id }) || []
    if (pinLauf.get(id) !== lauf) return
    const erstmalig = server !== true
    const anders = JSON.stringify(rows) !== JSON.stringify(pins.get(id) || [])
    server = true
    pins.set(id, rows)
    // The first answer may arrive for a channel already left; the open one still needs its actions.
    if (id === kanal.id && anders) pinsZeichnen()
    if (erstmalig || (id === kanal.id && anders)) zeilenNeu()
    if (erstmalig) bezuegeLaden(kanal.id)
  } catch (error) {
    if (fehlt(error)) server = false
    else console.error('Reading pins failed:', error)
  }
}

function pinsZeichnen() {
  const rows = pins.get(kanal.id) || []
  leiste.replaceChildren(...rows.map(p => {
    const eintrag = element('div', 'komfort-pin')
    const sprung = knopf('komfort-pin-sprung', ZEICHEN.nadel, '', () => springeZu(p.nachricht_id))
    sprung.title = 'Angeheftet von ' + p.gesetzt_von
    sprung.append(element('span', 'komfort-pin-text', p.user_name + ': ' + kurz(p.message || 'Anhang', 80)))
    eintrag.append(sprung, knopf('komfort-pin-los', ZEICHEN.zu, 'Lösen', () => pinUmschalten(Number(p.nachricht_id))))
    return eintrag
  }))
  // The strip under the project switch also serves other apps; pins belong to the chat.
  leiste.hidden = !rows.length || !chatSichtbar()
  if (!leiste.hidden) zeigeStelle(leiste)
}

// The shared anchor points start hidden; whoever puts something visible there reveals them.
function zeigeStelle(kind) { kind.parentElement?.removeAttribute('hidden') }

async function pinUmschalten(nummer) {
  if (!genau(nummer)) return ungenau()
  const id = kanal.id
  const imStreifen = leiste.contains(document.activeElement)
  const inZeile = box().contains(document.activeElement)
  try {
    await rpc(angeheftet(nummer) ? 'hallo_pin_loesen' : 'hallo_pin_setzen', { p_kanal: id, p_nachricht: nummer })
    melden('')
  } catch (error) { melden(error.message) }
  await pinsLaden(id)
  // The pressed button was redrawn with the new state; keyboard focus moves to its successor.
  if (id !== kanal.id || document.activeElement !== document.body) return
  if (imStreifen) (leiste.querySelector('button') || byId('msg-input'))?.focus()
  else if (inZeile) zeile(nummer)?.querySelector('.msg-pin')?.focus({ preventScroll: true })
}

// --- Replies -----------------------------------------------------------------------------

const bezuege = new Map() // message number -> its reference, or null for a plain message

async function bezuegeLaden(id) {
  if (!identity.key || server !== true) return
  const offen = nachrichten(id).map(m => Number(m.id)).filter(n => genau(n) && !bezuege.has(n))
  let gefunden = false
  for (let i = 0; i < offen.length; i += 1000) {
    const teil = offen.slice(i, i + 1000)
    try {
      const rows = await rpc('hallo_bezuege_lesen', { p_kanal: id, p_nachrichten: teil }) || []
      for (const n of teil) bezuege.set(n, null)
      for (const r of rows) { bezuege.set(Number(r.nachricht_id), r); gefunden = true }
    } catch (error) { console.error('Reading replies failed:', error); break }
  }
  if (gefunden && id === kanal.id) zeilenNeu()
}

function schmuecke(row, msg) {
  row.querySelectorAll('.msg-aktion, .msg-bezug').forEach(node => node.remove())
  row.classList.remove('msg-angeheftet')
  const nummer = Number(msg.id)
  if (!identity.key || server !== true || !Number.isInteger(nummer) || msg.denkrunde_id) return
  const antworten = knopf('msg-aktion msg-antworten', ZEICHEN.antworten, 'Antworten', () => {
    if (!genau(nummer)) return ungenau()
    antwortSetzen({ id: nummer, name: msg.user_name, anfang: msg.message?.trim() || 'Anhang' })
    byId('msg-input').focus()
  })
  const fest = angeheftet(nummer)
  const pin = knopf('msg-aktion msg-pin', ZEICHEN.nadel, fest ? 'Anheftung lösen' : 'Anheften', () => pinUmschalten(nummer))
  pin.setAttribute('aria-pressed', String(fest))
  row.querySelector('.msg-aktionen').append(antworten, pin)
  row.classList.toggle('msg-angeheftet', fest)
  const bezug = genau(nummer) && bezuege.get(nummer)
  if (!bezug) return
  const zitatLink = knopf('msg-bezug', '', '', () => springeZu(bezug.antwort_auf))
  zitatLink.textContent = `↩ #${bezug.antwort_auf} „${kurz(bezug.anfang, 48)}“`
  zitatLink.title = 'Zur Nachricht von ' + bezug.user_name
  row.querySelector('.msg-text').before(zitatLink)
}

// Away from the end the browser's scroll anchoring keeps the view in place when quotes appear
// above it; setting the position here would also cut off a smooth scroll to the end.
function zeilenNeu() {
  const c = box()
  const unten = chatSichtbar() && amEnde()
  const bekannt = new Map(nachrichten(kanal.id).map(m => [String(m.id), m]))
  for (const row of c.querySelectorAll('[data-message-id]')) {
    const msg = bekannt.get(row.dataset.messageId)
    if (msg) schmuecke(row, msg)
  }
  if (unten) c.scrollTo({ top: c.scrollHeight, behavior: 'instant' })
}

const zitat = element('div', 'komfort-zitat')
zitat.hidden = true
const zitatText = knopf('komfort-zitat-text', '', '', () => { const ziel = antwortZiel(); if (ziel) springeZu(ziel.id) })
zitat.append(zitatText, knopf('komfort-zitat-zu', ZEICHEN.zu, 'Antwort abbrechen', () => { antwortSetzen(null); byId('msg-input')?.focus() }))

function zitatZeichnen() {
  const ziel = identity.key ? antwortZiel() : null
  zitat.hidden = !ziel
  if (!ziel) return
  zeigeStelle(zitat)
  zitatText.textContent = `↩ #${ziel.id} ${ziel.name}: „${kurz(ziel.anfang, 48)}“`
}

// --- Search ------------------------------------------------------------------------------

const suche = { offen: false, lauf: 0, zeit: null, oben: 0, weiter: null }
const lupe = knopf('komfort-lupe', ZEICHEN.lupe, 'Chat durchsuchen', () => suche.offen ? sucheSchliessen() : sucheOeffnen())
lupe.setAttribute('aria-controls', 'komfort-suche')
lupe.setAttribute('aria-expanded', 'false')
const tafel = element('section', 'komfort-suche')
tafel.id = 'komfort-suche'
tafel.setAttribute('aria-label', 'Suche im Chat')
tafel.hidden = true
const feld = element('input', 'komfort-suchfeld')
feld.type = 'search'
feld.placeholder = 'Wort oder Name …'
feld.autocomplete = 'off'
feld.setAttribute('aria-label', 'Suchbegriff')
// The focus returns to the magnifier; under a ringing banner it would be hidden, so the input gets it.
function zurueckAusSuche() {
  sucheSchliessen()
  ;(klingelt() ? byId('msg-input') : lupe)?.focus()
}
const suchKopf = element('div', 'komfort-suche-kopf')
suchKopf.append(feld, knopf('komfort-suche-zu', ZEICHEN.zu, 'Suche schließen', zurueckAusSuche))
const suchStand = element('p', 'komfort-suche-stand')
suchStand.setAttribute('role', 'status')
const trefferListe = element('div', 'komfort-treffer-liste')
tafel.append(suchKopf, suchStand, trefferListe)

function sucheOeffnen() {
  suche.offen = true
  suche.oben = box().scrollTop
  tafel.hidden = false
  lupe.setAttribute('aria-expanded', 'true')
  byId('chat-view').classList.add('suche-offen')
  endeZeigen()
  suchen()
  feld.focus()
}

// Closing returns to where the reader was; after a channel switch, to the end of the new channel.
function sucheSchliessen(zurueck = true) {
  if (!suche.offen) return
  suche.offen = false
  suche.lauf++
  clearTimeout(suche.zeit)
  tafel.hidden = true
  lupe.setAttribute('aria-expanded', 'false')
  byId('chat-view').classList.remove('suche-offen')
  box().scrollTo({ top: zurueck ? suche.oben : box().scrollHeight, behavior: 'instant' })
  endeZeigen()
  // After a switch the marker comes first (oeffnen); only a return to the old place counts as seen.
  if (zurueck) merkeGelesen()
}

// The match with a little of its surroundings, built from text nodes only.
function ausschnitt(ziel, text, wort) {
  const glatt = String(text || 'Anhang').replace(/\s+/g, ' ')
  const stelle = glatt.toLocaleLowerCase('de').indexOf(wort.toLocaleLowerCase('de'))
  if (stelle < 0) { ziel.textContent = kurz(glatt, 110); return }
  const ab = Math.max(0, stelle - 40)
  ziel.append((ab ? '… ' : '') + glatt.slice(ab, stelle), element('mark', '', glatt.slice(stelle, stelle + wort.length)),
    glatt.slice(stelle + wort.length, stelle + wort.length + 70))
}

const mehr = knopf('komfort-mehr', '', '', () => suche.weiter?.())
mehr.textContent = 'Ältere Treffer anzeigen'

function trefferZeigen(treffer, wort) {
  const sortiert = [...treffer.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at) || Number(b.id) - Number(a.id))
  trefferListe.replaceChildren(...sortiert.map(m => {
    const eintrag = knopf('komfort-treffer', '', '', () => springeZu(m.id))
    const text = element('span', 'komfort-treffer-text')
    ausschnitt(text, m.message, wort)
    eintrag.append(element('span', 'komfort-treffer-kopf', (m.art === 'claude' ? '✦ ' : '') + m.user_name + ' · ' + wann(m.created_at, true)), text)
    return eintrag
  }), mehr)
}

const anzahl = n => n === 0 ? 'Kein Treffer' : n === 1 ? '1 Treffer' : n + ' Treffer'
const SUCH_SEITE = 100

// The server answers newest first, a page at a time; vor continues below that message number.
async function serverSuchen(lauf, id, wort, treffer, vor) {
  mehr.disabled = true
  try {
    const rows = await rpc('hallo_chat_suchen', { p_kanal: id, p_text: wort, p_limit: SUCH_SEITE, p_vor_id: vor }) || []
    if (lauf !== suche.lauf) return
    for (const m of rows) treffer.set(String(m.id), m)
    const letzte = rows.length === SUCH_SEITE ? Number(rows.at(-1).id) : null
    const weiter = genau(letzte) ? letzte : null
    suche.weiter = weiter && (() => serverSuchen(lauf, id, wort, treffer, weiter))
    mehr.hidden = !weiter
    trefferZeigen(treffer, wort)
    suchStand.textContent = anzahl(treffer.size) +
      (weiter ? ' · es gibt noch ältere' : letzte === null ? '' : '. Ältere sind hier nicht durchsuchbar.')
  } catch (error) {
    if (lauf !== suche.lauf) return
    if (!fehlt(error)) console.error('Search failed:', error)
    suchStand.textContent = anzahl(treffer.size) + (vor ? '. ' : ' in den geladenen Nachrichten. ') + 'Ältere sind gerade nicht durchsuchbar.'
  } finally {
    mehr.disabled = false
  }
}

function suchen() {
  clearTimeout(suche.zeit)
  const lauf = ++suche.lauf
  const id = kanal.id
  const wort = feld.value.trim()
  suche.weiter = null
  mehr.hidden = true
  if (wort.length < 2) {
    trefferListe.replaceChildren()
    suchStand.textContent = 'Mindestens zwei Zeichen.'
    return
  }
  const klein = wort.toLocaleLowerCase('de')
  const passt = m => [m.message, m.user_name].some(t => String(t || '').toLocaleLowerCase('de').includes(klein))
  const treffer = new Map(nachrichten(id).filter(passt).map(m => [String(m.id), m]))
  trefferZeigen(treffer, wort)
  if (!identity.key) { suchStand.textContent = anzahl(treffer.size); return }
  if (server === false) {
    suchStand.textContent = anzahl(treffer.size) + ' in den geladenen Nachrichten. Ältere sind gerade nicht durchsuchbar.'
    return
  }
  suchStand.textContent = anzahl(treffer.size) + ' · ältere werden gesucht …'
  suche.zeit = setTimeout(() => serverSuchen(lauf, id, wort, treffer, null), 300)
}

// --- Wiring ------------------------------------------------------------------------------

function kanalGezeigt() {
  sucheSchliessen(false)
  melden('')
  pinsZeichnen()
  zitatZeichnen()
  if (chatSichtbar()) oeffnen()
  pinsLaden(kanal.id)
  bezuegeLaden(kanal.id)
}

let gestartet = false

export function startChatKomfort(ctx = {}) {
  if (gestartet || !byId('messages')) return
  gestartet = true
  quelleOeffnen = ctx.openSource || null

  byId('komfort-kopf')?.append(lupe)
  zeigeStelle(lupe)
  byId('komfort-streifen')?.append(leiste, meldung)
  byId('komfort-eingabe')?.append(zitat)
  box().before(tafel)
  const anker = element('div', 'komfort-anker')
  anker.append(zumEnde)
  box().after(anker)

  schmueckeZeilen(schmuecke)
  chatEreignisse.addEventListener('verlauf', e => erstmals(e.detail.kanal))
  chatEreignisse.addEventListener('gezeigt', kanalGezeigt)
  chatEreignisse.addEventListener('neu', e => {
    if (e.detail.kanal !== kanal.id) return
    bezuegeLaden(kanal.id)
    endeZeigen()
    merkeGelesen()
  })
  chatEreignisse.addEventListener('geholt', e => { if (e.detail.kanal === kanal.id) pinsLaden(kanal.id) })
  chatEreignisse.addEventListener('fehler', e => melden(e.detail.text))
  entwurfEreignisse.addEventListener('geaendert', zitatZeichnen)

  box().addEventListener('scroll', () => { if (zurQuelle) quelleAbwarten(); endeZeigen(); merkeGelesen() }, { passive: true })
  window.addEventListener('focus', wiederDa)
  document.addEventListener('visibilitychange', wiederDa)
  document.addEventListener('close', wiederDa, true) // dialog close events do not bubble
  window.addEventListener('hallosaurus-quelle', quelleKommt)

  // main.js shows a view by naming it in body[data-app] and toggling classes, then scrolls the
  // chat to its end in the next frame; the marker is placed right after that.
  let war = chatSichtbar()
  new MutationObserver(() => {
    const ist = chatSichtbar()
    // A call view only lies over the chat (an incoming call opens it): the search stands until
    // the reader goes to another app.
    if (!ist && !imAnruf()) sucheSchliessen()
    if (ist === war) return
    war = ist
    pinsZeichnen()
    if (ist) { kanalGesehen(); wartet = true; requestAnimationFrame(oeffnen) }
    else { melden(''); endeZeigen() }
  }).observe(document.body, { attributes: true, attributeFilter: ['class', 'data-app'] })

  feld.addEventListener('input', suchen)
  // On body, so it runs after the widgets that claim Escape themselves and before main.js,
  // whose document handler would otherwise leave the chat.
  document.body.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || !chatSichtbar() || verdeckt()) return
    if (suche.offen) {
      e.preventDefault()
      zurueckAusSuche()
    } else if (antwortZiel() && (e.target === byId('msg-input') || zitat.contains(e.target))) {
      e.preventDefault()
      antwortSetzen(null)
      byId('msg-input')?.focus()
    }
  })

  // The chat may already be on screen with its history when this starts.
  KANAELE.forEach(k => erstmals(k.id))
  if (nachrichten(kanal.id).length || verlaufBereit(kanal.id)) kanalGezeigt()
}
