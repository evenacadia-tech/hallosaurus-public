import { db } from '../lib/supabase.js'
import { parseMd } from '../lib/markdown.js'
import { identity } from '../lib/identity.js'
import { seite } from '../lib/personen.js'
import { KANAELE, kanal, kanalDaten } from './kanaele.js'
import { captureDraft, clearSentDraft } from './drafts.js'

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

  c.appendChild(messageRow(msg))

  // Only auto-scroll if user was at bottom
  if (atBottom || isNew) c.scrollTop = c.scrollHeight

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
  meta.append(sender, time)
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
    meta.append(mark)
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
// another channel counts as unread there until that channel is opened.
const MSG_CAP = 1000
const kanalStand = new Map(KANAELE.map(k => [k.id, { lastId: 0, msgs: [], ungelesen: 0, history: 'loading' }]))
let fetching = Promise.resolve()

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
  if (st.msgs.length > MSG_CAP) st.msgs.shift()
}

function fetchNew(id, myName, callbacks) {
  fetching = fetching.then(async () => {
    const st = kanalStand.get(id)
    for (;;) {
      const { data, error } = await db.rpc('hallo_lesen', { p_schluessel: identity.key, p_nach_id: st.lastId, p_anzahl: 100, p_kanal: id })
      st.history = error || !data ? 'error' : 'ready'
      if (error || !data) { showEmptyChannel(id); return }
      for (const m of data) {
        if (m.id <= st.lastId) continue
        merken(id, m)
        if (id === kanal.id) appendMsg(m, myName, true, callbacks)
        else if (m.user_name !== myName) {
          st.ungelesen++
          callbacks.onUnread?.(id, st.ungelesen)
          callbacks.onNewMessage?.(m)
        }
      }
      if (data.length < 100) { showEmptyChannel(id); return }
    }
  }).catch(e => console.error('Fetch failed:', e))
  return fetching
}

export async function loadHistory(myName, callbacks) {
  await Promise.all(KANAELE.map(async k => {
    const { data, error } = await db.rpc('hallo_lesen', { p_schluessel: identity.key, p_nach_id: 0, p_anzahl: 200, p_kanal: k.id })
    kanalStand.get(k.id).history = error || !data ? 'error' : 'ready'
    if (data) data.forEach(m => merken(k.id, m))
  }))
  showChannel(kanal.id, myName, callbacks)
}

/** Puts the messages of channel id on screen and clears its unread count. */
export function showChannel(id, myName, callbacks) {
  const c = document.getElementById('messages')
  if (!c) return
  c.innerHTML = ''
  lastDay = null
  seenIds.clear()
  const st = kanalStand.get(id)
  st.ungelesen = 0
  callbacks?.onUnread?.(id, 0)
  const vorher = c.style.scrollBehavior
  c.style.scrollBehavior = 'auto'
  st.msgs.forEach(m => appendMsg(m, myName, false, callbacks))
  showEmptyChannel(id)
  c.scrollTop = c.scrollHeight
  c.style.scrollBehavior = vorher
}

/** A message that lives only on this screen (demo key): kept with its channel. */
export function localMsg(msg, myName) {
  kanalStand.get(kanal.id).msgs.push(msg)
  appendMsg(msg, myName, true)
}

// The doorbell only carries the message number; content is fetched with the key.
// Each channel has its own doorbell.
export function startRealtime(myName, callbacks) {
  for (const k of KANAELE) {
    db.channel(k.klingel)
      .on('broadcast', { event: 'neu' }, () => { fetchNew(k.id, myName, callbacks); callbacks.onBell?.(k.id) })
      .subscribe(status => { if (status === 'SUBSCRIBED') fetchNew(k.id, myName, callbacks) })
  }
  setInterval(() => KANAELE.forEach(k => fetchNew(k.id, myName, callbacks)), 30000)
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
    const { error } = await db.rpc('hallo_schreiben', { p_schluessel: identity.key, p_text: txt, p_kanal: draft.channel })
    if (error) throw error
    clearSentDraft(draft)
  } catch (e) {
    console.error('Send failed:', e)
    // Don't clear input on failure so user can retry
  } finally {
    if (btn) btn.disabled = false
    if (attach) attach.disabled = false
  }
}
