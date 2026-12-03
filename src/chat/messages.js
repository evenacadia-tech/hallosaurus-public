import { db } from '../lib/supabase.js'
import { parseMd } from '../lib/markdown.js'
import { identity } from '../lib/identity.js'
import { seite } from '../lib/personen.js'
import { KANAELE, kanal, kanalDaten, lesestand } from './kanaele.js'
import { captureDraft, clearSentDraft, antwortErledigt, antwortVorgang } from './drafts.js'

// Chat comfort (komfort.js) listens here: 'verlauf' once a channel's history is loaded,
// 'gezeigt' after a channel is drawn, 'neu' for fetched messages and 'geholt' after each fetch.
export const chatEreignisse = new EventTarget()
const melde = (name, detail) => chatEreignisse.dispatchEvent(new CustomEvent(name, { detail }))
const schmuck = new Set()
/** fn(row, msg) runs for every message drawn into the chat list. */
export function schmueckeZeilen(fn) { schmuck.add(fn) }

let lastDay = null
const seenIds = new Set()
const SEEN_CAP = 500

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
}

function fmtDay(ts) {
  const d = new Date(ts), t = new Date(), y = new Date(t)
  y.setDate(t.getDate() - 1)
  if (d.toDateString() === t.toDateString()) return 'Heute'
  if (d.toDateString() === y.toDateString()) return 'Gestern'
  return d.toLocaleDateString('de-DE', { day: 'numeric', month: 'long' })
}

function renderAttachment(bub, msg) {
  const type = msg.attachment_type || ''
  const raw = msg.attachment_url.split('/').pop()
  const fname = msg.attachment_name || decodeURIComponent(raw.replace(/^\d+_/, ''))
  const isMd = /\.(md|markdown)$/i.test(fname) || type === 'text/markdown'

  if (type.startsWith('image/')) {
    const img = document.createElement('img')
    img.src = msg.attachment_url
    img.className = 'msg-img'
    img.alt = fname
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'msg-image-open'
    open.title = 'Bild in Originalgröße öffnen'
    open.setAttribute('aria-label', fname + ' in Originalgröße öffnen')
    open.onclick = () => window.open(msg.attachment_url, '_blank', 'noopener')
    open.append(img)
    bub.appendChild(open)
  } else if (isMd) {
    const title = document.createElement('div')
    title.className = 'msg-md-title'
    title.textContent = fname
    const mdDiv = document.createElement('div')
    mdDiv.className = 'msg-md'
    mdDiv.appendChild(title)
    const body = document.createElement('div')
    body.textContent = 'Wird geladen …'
    mdDiv.appendChild(body)
    mdDiv.onclick = () => window.open(msg.attachment_url, '_blank')
    bub.appendChild(mdDiv)
    fetch(msg.attachment_url).then(r => r.text()).then(txt => {
      body.innerHTML = parseMd(txt)
    }).catch(() => {
      body.textContent = 'Laden fehlgeschlagen.'
    })
  } else {
    const a = document.createElement('a')
    a.href = msg.attachment_url
    a.target = '_blank'
    a.className = 'msg-file-link'
    a.textContent = fname
    bub.appendChild(a)
  }
  if (msg.message) {
    const cap = document.createElement('div')
    cap.className = 'msg-caption'
    cap.textContent = msg.message
    bub.appendChild(cap)
  }
}

export function appendMsg(msg, myName, isNew = false, callbacks = {}) {
  // Deduplicate
  if (msg.id && seenIds.has(msg.id)) return
  if (msg.id) {
    seenIds.add(msg.id)
    if (seenIds.size > SEEN_CAP) { const first = seenIds.values().next().value; seenIds.delete(first) }
  }

  const c = document.getElementById('messages')
  if (!c) return
  c.querySelector('.chat-empty')?.remove()

  // Track scroll position — only auto-scroll if user is near bottom
  const atBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 60
  const mine = msg.user_name === myName
  const day = fmtDay(msg.created_at)

  if (day !== lastDay) {
    lastDay = day
    const div = document.createElement('div')
    div.className = 'msg-day-divider'
    div.textContent = day
    c.appendChild(div)
  }

  const row = messageRow(msg)
  for (const fn of schmuck) fn(row, msg)
  c.appendChild(row)

  // Follow the end only for a reader who is there. Lines written elsewhere under one's name
  // (the end of a call, an answered question) leave a reader above where they are; what is
  // sent from this input comes into view through zumEigenen.
  if (atBottom) c.scrollTop = c.scrollHeight

  if (isNew && !mine) {
    callbacks.onNewMessage?.(msg)
  }
}

export function messageRow(msg) {
  const row = document.createElement('div')
  row.className = `msg-row ${rowClass(msg)}`
  row.dataset.messageId = String(msg.id)
  row.tabIndex = -1

  const content = document.createElement('div')
  content.className = 'msg-content'

  const sender = document.createElement('div')
  sender.className = 'msg-sender'
  sender.textContent = (msg.art === 'claude' ? '✦ ' : '') + msg.user_name
  const meta = document.createElement('div')
  meta.className = 'msg-meta'
  const time = document.createElement('time')
  time.className = 'msg-time'
  time.dateTime = new Date(msg.created_at).toISOString()
  time.textContent = fmtTime(msg.created_at)
  const aktionen = document.createElement('div')
  aktionen.className = 'msg-aktionen'
  meta.append(sender, time, aktionen)
  content.append(meta)

  const bub = document.createElement('div')
  bub.className = 'msg-text'

  if (msg.attachment_url) {
    renderAttachment(bub, msg)
  } else {
    bub.textContent = msg.message
  }

  content.appendChild(bub)
  if (identity.key && !msg.denkrunde_id && msg.message?.trim()) {
    const mark = document.createElement('button')
    mark.type = 'button'
    mark.className = 'msg-passage'
    mark.innerHTML = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M5.5 3.5h9v13l-4.5-3-4.5 3z" stroke-linejoin="round"/></svg>'
    mark.title = 'Für Stilbeispiele markieren'
    mark.setAttribute('aria-label', 'Für Stilbeispiele markieren')
    // Preserve the highlighted sentence when focus moves from the chat to the button.
    let excerpt = ''
    const selected = () => {
      const selection = window.getSelection()
      return selection?.rangeCount && bub.contains(selection.getRangeAt(0).commonAncestorContainer)
        ? selection.toString().trim() : ''
    }
    mark.addEventListener('pointerdown', () => { excerpt = selected() })
    mark.addEventListener('click', () => {
      const passage = selected() || excerpt
      excerpt = ''
      document.dispatchEvent(new CustomEvent('hallosaurus:passage', {
        detail: { message: msg, excerpt: passage && msg.message.includes(passage) ? passage : msg.message },
      }))
    })
    aktionen.append(mark)
  }
  
  row.appendChild(content)
  return row
}

// Claude messages sit on their human's side but are marked as Claude.
function rowClass(msg) {
  const side = seite(msg.user_name)
  return msg.art === 'claude' ? `claude ${side}` : side
}

// Every channel keeps its own messages; only the chosen one is on screen. A message in
// another channel counts as unread there until that channel is seen in the chat.
const MSG_CAP = 1000
const VERLAUF = 200 // newest messages loaded per channel at sign-in
const kanalStand = new Map(KANAELE.map(k => [k.id, { lastId: 0, msgs: [], ungelesen: 0, history: 'loading', luecke: false }]))
let fetching = Promise.resolve()
const chatSichtbar = () => document.body.classList.contains('view-chat')

function showEmptyChannel(channel) {
  const state = kanalStand.get(channel)
  if (channel !== kanal.id || state.msgs.length) return
  const box = document.getElementById('messages')
  let hint = box.querySelector('.chat-empty')
  if (!hint) {
    hint = document.createElement('p')
    hint.className = 'chat-empty'
    hint.setAttribute('role', 'status')
    box.append(hint)
  }
  const name = kanalDaten(channel).name
  let text = `Noch keine Nachrichten in ${name}. Schreib unten die erste Nachricht.`
  if (identity.key && state.history === 'loading') text = `Nachrichten in ${name} werden geladen …`
  if (state.history === 'error') text = `Nachrichten in ${name} konnten nicht geladen werden. Wir versuchen es erneut.`
  if (hint.textContent !== text) hint.textContent = text
}

function merken(id, m) {
  const st = kanalStand.get(id)
  st.lastId = Math.max(st.lastId, Number(m.id) || 0)
  st.msgs.push(m)
  if (st.msgs.length > MSG_CAP && Number(st.msgs.shift().id) > (lesestand(id) ?? Infinity)) st.luecke = true
}

// The server reads older messages only upwards from a number, in pages.
const SEITE = 500
const NACHLADEN_HOECHSTENS = 3000

/** The messages of channel id after number nach and below number oben; null on failure or beyond grenze. */
async function lesenZwischen(id, nach, oben, grenze) {
  const alle = []
  for (;;) {
    const { data, error } = await db.rpc('hallo_lesen', { p_schluessel: identity.key, p_nach_id: nach, p_anzahl: SEITE, p_kanal: id })
    if (error || !data) return null
    alle.push(...data.filter(m => Number(m.id) < oben))
    if (alle.length > grenze) return null
    if (data.length < SEITE || Number(data.at(-1).id) >= oben) return alle
    nach = Number(data.at(-1).id)
  }
}

// Unread messages from before the loaded history are fetched too, as far as the list has room,
// so that marker and counts start at the first unread message.
async function nachholen(id) {
  const st = kanalStand.get(id)
  const stand = lesestand(id)
  const oben = Number(st.msgs[0]?.id)
  if (stand === null || st.msgs.length < VERLAUF || !(oben > stand + 1)) return
  const alt = await lesenZwischen(id, Math.max(stand, 1), oben, NACHLADEN_HOECHSTENS)
  const platz = MSG_CAP - st.msgs.length
  st.luecke = !alt || alt.length > platz
  if (alt && platz > 0) st.msgs.unshift(...alt.slice(-platz))
}

function fetchNew(id, myName, callbacks) {
  fetching = fetching.then(async () => {
    const st = kanalStand.get(id)
    for (;;) {
      const { data, error } = await db.rpc('hallo_lesen', { p_schluessel: identity.key, p_nach_id: st.lastId, p_anzahl: 100, p_kanal: id })
      st.history = error || !data ? 'error' : 'ready'
      if (error || !data) { showEmptyChannel(id); return }
      const frisch = data.filter(m => m.id > st.lastId)
      for (const m of frisch) {
        merken(id, m)
        const offen = id === kanal.id
        if (offen) appendMsg(m, myName, true, callbacks)
        // The open channel goes on counting while a count still waits to be seen.
        if (m.user_name !== myName && (!offen || st.ungelesen)) {
          callbacks.onUnread?.(id, ++st.ungelesen)
          if (!offen) callbacks.onNewMessage?.(m)
        }
      }
      if (frisch.length) melde('neu', { kanal: id, nachrichten: frisch })
      if (data.length < 100) { showEmptyChannel(id); melde('geholt', { kanal: id }); return }
    }
  }).catch(e => console.error('Fetch failed:', e))
  return fetching
}

// A double sign-in (the key form sent twice) runs main.js's start twice; the history is
// loaded once per sign-in, and a failed load may be started again.
let verlaufLauf = null
export function loadHistory(myName, callbacks) {
  verlaufLauf ??= verlaufLaden(myName, callbacks).catch(error => { verlaufLauf = null; throw error })
  return verlaufLauf
}

async function verlaufLaden(myName, callbacks) {
  await Promise.all(KANAELE.map(async k => {
    const { data, error } = await db.rpc('hallo_lesen', { p_schluessel: identity.key, p_nach_id: 0, p_anzahl: VERLAUF, p_kanal: k.id })
    kanalStand.get(k.id).history = error || !data ? 'error' : 'ready'
    if (data) {
      data.forEach(m => merken(k.id, m))
      await nachholen(k.id).catch(e => console.error('Loading unread messages failed:', e))
      melde('verlauf', { kanal: k.id })
    }
  }))
  // Channels not on screen show what arrived while the app was closed.
  for (const k of KANAELE) {
    const stand = lesestand(k.id)
    if (k.id === kanal.id || stand === null) continue
    const st = kanalStand.get(k.id)
    st.ungelesen = st.msgs.filter(m => Number(m.id) > stand && m.user_name !== myName).length
    callbacks.onUnread?.(k.id, st.ungelesen)
  }
  showChannel(kanal.id, myName, callbacks)
}

let ansicht = { myName: null, callbacks: {} }

/** Puts the messages of channel id on screen; switched in the chat, its unread count clears. */
export function showChannel(id, myName, callbacks) {
  ansicht = { myName, callbacks }
  if (chatSichtbar()) kanalGesehen(id)
  zeichnen(id)
  melde('gezeigt', { kanal: id })
}

/** Clears the unread count of channel id: its messages are on screen in the chat. */
export function kanalGesehen(id = kanal.id) {
  kanalStand.get(id).ungelesen = 0
  ansicht.callbacks?.onUnread?.(id, 0)
}

// Draws the channel anew and shows its end. With halten, used when older messages join, the
// message at the top of the view and the unread marker stay put, so nothing counts as seen.
function zeichnen(id, halten = false) {
  const c = document.getElementById('messages')
  if (!c) return
  const zeile = nummer => c.querySelector(`[data-message-id="${nummer}"]`)
  const kante = c.getBoundingClientRect().top
  const oben = halten ? [...c.querySelectorAll('[data-message-id]')].find(r => r.getBoundingClientRect().bottom > kante) : null
  const lage = oben?.getBoundingClientRect().top
  const marke = halten ? c.querySelector('.msg-neu-trenner') : null
  const markeVor = marke?.nextElementSibling?.dataset.messageId
  c.innerHTML = ''
  lastDay = null
  seenIds.clear()
  const vorher = c.style.scrollBehavior
  c.style.scrollBehavior = 'auto'
  kanalStand.get(id).msgs.forEach(m => appendMsg(m, ansicht.myName, false, ansicht.callbacks))
  showEmptyChannel(id)
  if (markeVor) zeile(markeVor)?.before(marke)
  c.scrollTop = c.scrollHeight
  const wieder = oben && zeile(oben.dataset.messageId)
  if (wieder) c.scrollTop += wieder.getBoundingClientRect().top - lage
  c.style.scrollBehavior = vorher
}

/** The loaded messages of a channel, oldest first. */
export const nachrichten = id => kanalStand.get(id)?.msgs ?? []
export const verlaufBereit = id => kanalStand.get(id)?.history === 'ready'
/** True when unread messages older than the loaded ones had no room in the list. */
export const ungeleseneFehlen = id => kanalStand.get(id)?.luecke === true

/** Makes message number ziel part of the channel's list; false when the list has no room that far back. */
export function ladeBis(id, ziel) {
  const lauf = fetching.then(async () => {
    const st = kanalStand.get(id)
    if (st.msgs.some(m => Number(m.id) === ziel)) return true
    const oben = Number(st.msgs[0]?.id) || Infinity
    const platz = MSG_CAP - st.msgs.length
    if (ziel >= oben || platz < 1) return false
    const treffer = await db.rpc('hallo_beleg_lesen', { p_schluessel: identity.key, p_kanal: id, p_id: ziel })
    const erste = treffer.data?.[0]
    if (treffer.error || !erste || erste.denkrunde_id) return false
    const danach = await lesenZwischen(id, ziel, oben, platz - 1)
    if (!danach) return false
    st.msgs.unshift(erste, ...danach)
    if (id === kanal.id) zeichnen(id, true)
    return true
  }).catch(e => { console.error('Loading older messages failed:', e); return false })
  fetching = lauf
  return lauf
}

/** A message that lives only on this screen (demo key): kept with its channel. */
export function localMsg(msg, myName) {
  kanalStand.get(kanal.id).msgs.push(msg)
  zumEigenen(kanal.id)
  appendMsg(msg, myName, true)
}

/** After sending from this input the reader goes to the end, where the own message is or arrives. */
export function zumEigenen(channel) {
  if (channel !== kanal.id) return
  const c = document.getElementById('messages')
  c?.scrollTo({ top: c.scrollHeight, behavior: 'instant' })
}

// The doorbell only carries the message number; content is fetched with the key.
// Each channel has its own doorbell.
let holer = () => {}
let laeuten = null // one set of doorbells and one polling loop, however often main.js starts
export function startRealtime(myName, callbacks) {
  holer = id => fetchNew(id, myName, callbacks)
  const erste = laeuten === null
  laeuten = id => callbacks.onBell?.(id)
  if (!erste) return
  for (const k of KANAELE) {
    db.channel(k.klingel)
      .on('broadcast', { event: 'neu' }, () => { holer(k.id); laeuten(k.id) })
      .subscribe(status => { if (status === 'SUBSCRIBED') holer(k.id) })
  }
  setInterval(() => KANAELE.forEach(k => holer(k.id)), 30000)
}

export async function send(myName) {
  const inp = document.getElementById('msg-input')
  const btn = document.getElementById('send-btn')
  const attach = document.getElementById('attach-btn')
  if (!inp || btn?.disabled) return
  const draft = captureDraft()
  const txt = draft.text.trim()
  if (!txt) return

  // Disable button to prevent double-click
  if (btn) btn.disabled = true
  if (attach) attach.disabled = true

  try {
    const { error } = draft.antwort
      ? await db.rpc('hallo_antworten', { p_schluessel: identity.key, p_text: txt, p_kanal: draft.channel,
        p_antwort_auf: draft.antwort.id, p_vorgang: antwortVorgang(draft) })
      : await db.rpc('hallo_schreiben', { p_schluessel: identity.key, p_text: txt, p_kanal: draft.channel })
    if (error) throw error
    clearSentDraft(draft)
    antwortErledigt(draft)
    zumEigenen(draft.channel)
    // The doorbell may be slow or missing; one's own message should appear right away.
    holer(draft.channel)
  } catch (e) {
    console.error('Send failed:', e)
    // Don't clear input on failure so user can retry
    melde('fehler', { text: 'Nicht gesendet: ' + (e?.message || 'Bitte versuche es erneut.') })
  } finally {
    if (btn) btn.disabled = false
    if (attach) attach.disabled = false
  }
}
