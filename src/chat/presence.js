import { db } from '../lib/supabase.js'
import { KANAELE, kanal } from './kanaele.js'

export function startPresence(myName) {
  const ch = db.channel('hallosaurus-presence', { config: { presence: { key: myName } } })
  ch.on('presence', { event: 'sync' }, () => {
    const online = Object.keys(ch.presenceState()).some(k => k !== myName)
    document.getElementById('dot')?.classList.toggle('online', online)
    const s = document.getElementById('online-status')
    if (s) {
      s.textContent = online ? 'online' : 'offline'
      s.style.color = online ? 'var(--online)' : ''
    }
    document.dispatchEvent(new CustomEvent('hallosaurus:presence', { detail: { online } }))
  }).subscribe(async st => {
    if (st === 'SUBSCRIBED') await ch.track({ user: myName })
  })
}

export function startTyping(myName) {
  let typingTimer = null
  let lastBroadcast = 0
  const typingCh = db.channel('typing-ch')

  typingCh.on('broadcast', { event: 'typing' }, ({ payload }) => {
    if (!payload || payload.user === myName) return
    // Typing shows only in the channel it happens in; older builds send no channel (the default channel).
    if ((payload.kanal || KANAELE[0].id) !== kanal.id) return
    const el = document.getElementById('typing-indicator')
    if (!el) return
    clearTimeout(typingTimer)
    el.innerHTML = `<span></span><span class="tdot"></span><span class="tdot"></span><span class="tdot"></span>`
    el.firstChild.textContent = `${payload.user} schreibt`
    typingTimer = setTimeout(() => { el.innerHTML = '' }, 2500)
  }).subscribe()

  document.getElementById('msg-input')?.addEventListener('input', () => {
    const now = Date.now()
    if (now - lastBroadcast > 1000) {
      typingCh.send({ type: 'broadcast', event: 'typing', payload: { user: myName, kanal: kanal.id } })
      lastBroadcast = now
    }
  })
}
