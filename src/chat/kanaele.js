// Channels: one Hallosaurus server, a separate chat per project. Messages carry a kanal
// column; hallo_lesen/hallo_schreiben take p_kanal and every channel rings its own doorbell
// 'hallosaurus-klingel-<id>'.
//
// Change the channels of this installation here: id must match public.hallo_kanaele() in
// datenbank.sql (the first entry is the default channel), name and farbe are free.
export const KANAELE = [
  { id: 'projekt-a', name: 'Projekt A', farbe: '#5b9bd5' },
  { id: 'projekt-b', name: 'Projekt B', farbe: '#f08a24' },
].map(k => ({ ...k, klingel: 'hallosaurus-klingel-' + k.id }))

const SLOT = 'hallosaurus_kanal'
const gueltig = id => KANAELE.some(k => k.id === id)

// Start channel: a channel id in the address (#projekt-b) wins, then the last choice in this browser.
function startKanal() {
  const hash = location.hash.replace(/^#/, '')
  if (gueltig(hash)) return hash
  try { const s = localStorage.getItem(SLOT); if (gueltig(s)) return s } catch { /* no storage */ }
  return KANAELE[0].id
}

/** The open channel; kanal.id changes only through kanalMerken. */
export const kanal = { id: startKanal() }

export const kanalDaten = id => KANAELE.find(k => k.id === id) || KANAELE[0]

// How far this browser has read each channel: the highest message number seen.
const GELESEN = id => 'hallosaurus_gelesen_' + id

/** null before the first visit, and for a stored value that is no message number. */
export function lesestand(id) {
  try {
    const wert = localStorage.getItem(GELESEN(id))
    const nummer = wert === null ? NaN : Number(wert)
    return Number.isSafeInteger(nummer) && nummer >= 0 ? nummer : null
  } catch { return null }
}

export function lesestandMerken(id, nummer) {
  try { localStorage.setItem(GELESEN(id), String(nummer)) } catch { /* the marker is a convenience */ }
}

/** Opens channel id for writing and reading and remembers it; false for an unknown id. */
export function kanalMerken(id) {
  if (!gueltig(id)) return false
  kanal.id = id
  try { localStorage.setItem(SLOT, id) } catch { /* no storage */ }
  return true
}
