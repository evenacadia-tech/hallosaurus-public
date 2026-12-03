import { db } from './supabase.js'
import { identity } from './identity.js'

export const byId = id => document.getElementById(id)

export function counted(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`
}

export function element(tag, content, className) {
  const node = document.createElement(tag)
  if (content != null) node.textContent = content
  if (className) node.className = className
  return node
}

export function button(label, onClick, className) {
  const node = element('button', label, className)
  node.type = 'button'
  node.addEventListener('click', onClick)
  return node
}

export async function rpc(name, channel, args, signal) {
  if (!identity.key) throw new Error('Für diese Aktion ist ein persönlicher Schlüssel erforderlich.')
  const query = db.rpc(name, { p_schluessel: identity.key, p_kanal: channel, ...args })
  const { data, error } = await (signal ? query.abortSignal(signal) : query)
  if (error) throw error
  return data
}

// Supabase caps responses. Use a stable order even for long-running channels and threads.
export async function readRows(name, channel, args = {}, ascending = false) {
  if (!identity.key) return []
  const rows = new Map()
  for (let from = 0; ; from += 250) {
    const { data, error } = await db.rpc(name, { p_schluessel: identity.key, p_kanal: channel, ...args })
      .order('id', { ascending }).range(from, from + 249)
    if (error) throw error
    for (const row of data) rows.set(row.id, row)
    if (data.length < 250) return [...rows.values()]
  }
}

export function showError(id, error) {
  byId(id).textContent = error?.message || 'Der Server ist gerade nicht erreichbar.'
}

export function dateTime(value) {
  return new Date(value).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })
}

// Publish each completed read. Bells received during it share one subsequent read.
export function coalesceReads(read) {
  let running = null
  let queued = null
  function next() {
    queued = null
    return refresh()
  }
  function refresh() {
    if (!running) {
      running = read().finally(() => { running = null })
      return running
    }
    if (!queued) queued = running.then(next, next)
    return queued
  }
  return refresh
}
