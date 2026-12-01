import { identity } from '../lib/identity.js'
import { kanal, kanalDaten } from '../chat/kanaele.js'
import { byId, button, coalesceReads, counted, dateTime, element, readRows, rpc, showError } from '../lib/workspace.js'

const groups = { offen: 'pending', neu_diskutieren: 'pending', angenommen: 'accepted', verworfen: 'archive', ersetzt: 'archive' }
const states = { offen: 'Zu prüfen', neu_diskutieren: 'Zur Diskussion zurückgegeben', angenommen: 'Angenommen', verworfen: 'Verworfen', ersetzt: 'Ersetzt' }
const empty = { pending: 'Keine Einträge zu prüfen.', accepted: 'Noch keine angenommenen Einträge.', archive: 'Das Archiv ist leer.' }
const cache = new Map()
const readers = new Map()
const errors = new Map()
const announced = new Set()
const newEntries = new Set()
const pending = new Set()
let activeGroup = 'pending'
let decision = null
let navigate

function notify(entry) {
  if (announced.has(entry.id)) return
  announced.add(entry.id)
  if (!('Notification' in window) || Notification.permission !== 'granted') return
  try {
    const note = new Notification('Tresor · ' + kanalDaten(entry.kanal).name, {
      body: entry.titel, tag: 'hallosaurus-tresor-' + entry.id
    })
    note.onclick = () => { window.focus(); navigate(entry.kanal, entry.id); note.close() }
  } catch { /* Some mobile browsers require a service worker to display a notification. */ }
}

// The newest accepted entry of a channel, for the home menu's "Letzte Entscheidung".
export function latestDecision(channel) {
  const accepted = (cache.get(channel) || []).filter(entry => entry.status === 'angenommen' && entry.art === 'entscheidung')
  return accepted.sort((a, b) => String(b.entschieden_am ?? '').localeCompare(String(a.entschieden_am ?? '')) || b.id - a.id)[0] ?? null
}

export function refreshVault(channel, insertedId = null) {
  if (insertedId != null) newEntries.add(Number(insertedId))
  if (!readers.has(channel)) readers.set(channel, coalesceReads(() => readVault(channel)))
  return readers.get(channel)()
}

async function readVault(channel) {
  try {
    const entries = await readRows('hallo_tresor_lesen', channel)
    const previous = cache.get(channel)
    const ids = new Set(previous?.map(entry => entry.id))
    for (const entry of entries) {
      const inserted = newEntries.delete(Number(entry.id))
      if (entry.status === 'offen' && (inserted || (previous && !ids.has(entry.id)))) notify(entry)
    }
    cache.set(channel, entries)
    const hadError = errors.delete(channel)
    if (channel === kanal.id && (hadError || JSON.stringify(entries) !== JSON.stringify(previous))) renderVault()
    if (JSON.stringify(entries) !== JSON.stringify(previous)) document.dispatchEvent(new CustomEvent('tresor-aktualisiert', { detail: { channel } }))
  } catch (error) {
    errors.set(channel, error.message)
    if (channel === kanal.id) renderVault()
  }
}

function openReason(entry, action) {
  decision = { id: entry.id, channel: entry.kanal, action }
  const reject = action === 'verwerfen'
  byId('decision-title').textContent = 'Tresor #' + entry.id + ' · ' + entry.titel
  byId('reason-label').textContent = reject ? 'Warum soll der Eintrag verworfen werden?' : 'Was sollen die Claudes neu diskutieren?'
  byId('decision-confirm').textContent = reject ? 'Verwerfen' : 'Neu diskutieren'
  byId('decision-error').textContent = ''
  byId('decision-form').reset()
  byId('decision-dialog').showModal()
  byId('decision-reason').focus()
}

async function decide({ id, channel, action }, reason) {
  if (pending.has(id) || channel !== kanal.id || !identity.key) return
  pending.add(id)
  renderVault()
  const modal = action !== 'annehmen'
  if (modal) byId('decision-confirm').disabled = true
  try {
    const updated = await rpc('hallo_tresor_entscheiden', channel, { p_id: id, p_aktion: action, p_begruendung: reason })
    const entries = cache.get(channel) || []
    const at = entries.findIndex(entry => entry.id === id)
    if (at !== -1 && updated?.id === id) entries[at] = updated
    if (modal && decision?.id === id) byId('decision-dialog').close()
    await refreshVault(channel)
  } catch (error) {
    if (channel === kanal.id) {
      if (modal) showError('decision-error', error)
      else errors.set(channel, error.message)
    }
  } finally {
    pending.delete(id)
    if (modal) byId('decision-confirm').disabled = false
    if (channel === kanal.id) renderVault()
  }
}

function entryCard(entry) {
  const card = element('article', null, 'workspace-card')
  card.id = 'vault-entry-' + entry.id
  card.tabIndex = -1
  const category = entry.art === 'entscheidung' ? 'Entscheidung' : 'Erkenntnis'
  card.append(element('p', '#' + entry.id + ' · ' + category + ' · ' + states[entry.status], 'workspace-meta'))
  card.append(element('h2', entry.titel))
  if (entry.text) card.append(element('p', entry.text, 'workspace-copy'))
  card.append(element('p', 'Betrifft ' + entry.betrifft.join(' und ') +
    ' · Zugestimmt: ' + (entry.zustimmungen.join(' und ') || 'noch niemand'), 'workspace-detail'))
  card.append(element('p', entry.verfasser + ' · ' + dateTime(entry.created_at), 'workspace-detail'))
  if (entry.ersetzt_id) {
    const label = ['angenommen', 'ersetzt'].includes(entry.status) ? 'Ersetzt Eintrag #' : 'Vorgeschlagen als Ersatz für #'
    card.append(element('p', label + entry.ersetzt_id, 'workspace-detail'))
  }
  if (entry.begruendung) {
    const reasonLabel = entry.status === 'neu_diskutieren' ? 'Grund der Rückgabe' : 'Begründung'
    card.append(element('p', reasonLabel + ' von ' + entry.entschieden_von + ': ' + entry.begruendung, 'workspace-copy'))
  }
  if (entry.status === 'offen') {
    const controls = element('div', null, 'workspace-actions')
    const accept = button('In den Tresor', () => decide({ id: entry.id, channel: entry.kanal, action: 'annehmen' }, null), 'primary')
    controls.append(accept, button('Neu diskutieren', () => openReason(entry, 'neu_diskutieren')), button('Verwerfen', () => openReason(entry, 'verwerfen')))
    for (const control of controls.children) control.disabled = pending.has(entry.id) || !entry.betrifft.includes(identity.name)
    if (entry.zustimmungen.includes(identity.name)) accept.disabled = true
    card.append(controls)
  }
  return card
}

export function renderVault() {
  const entries = cache.get(kanal.id) || []
  const count = entries.filter(e => e.status === 'offen').length
  const badge = byId('vault-badge')
  badge.hidden = count === 0
  badge.textContent = String(count)
  byId('nav-tresor').setAttribute('aria-label', count ? 'Tresor, ' + counted(count, 'offener Vorschlag', 'offene Vorschläge') : 'Tresor')
  for (const tab of document.querySelectorAll('[data-group]')) tab.setAttribute('aria-pressed', String(tab.dataset.group === activeGroup))
  const query = byId('vault-search').value.trim().toLocaleLowerCase('de')
  const matches = entries.filter(e => groups[e.status] === activeGroup && [e.id, e.titel, e.text, e.begruendung, ...e.betrifft].join(' ').toLocaleLowerCase('de').includes(query))
  const decisions = matches.filter(entry => entry.status !== 'neu_diskutieren')
  const returned = matches.filter(entry => entry.status === 'neu_diskutieren')
  byId('vault-list').replaceChildren(...decisions.map(entryCard))
  const history = byId('vault-history')
  if (history.dataset.channel !== kanal.id || !returned.length) history.open = false
  history.dataset.channel = kanal.id
  history.hidden = !returned.length
  history.querySelector('summary').textContent = 'An die Claudes zurückgegeben (' + returned.length + ')'
  byId('returned-entries').replaceChildren(...returned.map(entryCard))
  if (query && returned.length) history.open = true
  byId('vault-export').hidden = !entries.length
  const loading = identity.key && !cache.has(kanal.id)
  byId('vault-status').textContent = errors.get(kanal.id) || (loading ? 'Einträge werden geladen …' :
    decisions.length || (query && returned.length) ? '' : query ? 'Keine passenden Einträge.' : empty[activeGroup])
}

export async function revealEntry(id) {
  const channel = kanal.id
  await refreshVault(channel)
  if (channel !== kanal.id) return
  const entry = cache.get(channel)?.find(e => e.id === id)
  if (!entry) return
  activeGroup = groups[entry.status]
  byId('vault-search').value = ''
  renderVault()
  if (entry.status === 'neu_diskutieren') byId('vault-history').open = true
  const card = byId('vault-entry-' + id)
  card?.focus({ preventScroll: true })
  card?.scrollIntoView({ block: 'nearest' })
}

function exportEntries() {
  const entries = cache.get(kanal.id) || []
  const lines = ['# Tresor · ' + kanalDaten(kanal.id).name]
  for (const e of entries) lines.push('', '## #' + e.id + ' ' + e.titel, '', states[e.status] + ' · ' + e.betrifft.join(' und '), '', e.text, e.begruendung || '')
  const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }))
  const link = element('a')
  link.href = url
  link.download = 'hallosaurus-tresor-' + kanal.id + '.md'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function initVault(openEntry) {
  navigate = openEntry
  document.querySelectorAll('[data-group]').forEach(tab => tab.addEventListener('click', () => {
    activeGroup = tab.dataset.group
    renderVault()
  }))
  byId('vault-search').addEventListener('input', renderVault)
  byId('vault-export').addEventListener('click', exportEntries)
  byId('decision-form').addEventListener('submit', event => {
    event.preventDefault()
    const reason = byId('decision-reason').value.trim()
    if (!reason) { byId('decision-error').textContent = 'Bitte schreibe eine Begründung.'; return }
    if (decision) decide(decision, reason)
  })
  byId('decision-dialog').addEventListener('close', () => { decision = null })
}
