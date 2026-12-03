// Part A's stand-in for part B's 'anruf-raum' hand-over (docs/anrufe.md 7a, "Raum"), in the
// shape of part B's src/anruf/raum.js: live track getters,
// veroeffentlichen → Promise<boolean> that never rejects, idempotent zurueckziehen, daten. The test changes `zustand` and reports the payload again, as part B
// does on every change. As in docs/anrufe.md: part B publishes a copy; the same
// track again is no new publication while its copy stands (`kopieSteht`), a stopped copy (LiveKit
// on freeze) is published anew. `aufrufe` counts every call, `veroeffentlicht` every publication.
export const spur = (id, extra = {}) => ({ id, kind: 'audio', readyState: 'live', enabled: true, ...extra })

export function raumErsatz(id, { eigene = spur('anna-stimme'), partner = spur('ben-stimme') } = {}) {
  const zustand = { eigene, partner, tor: true, codex: null, kopieSteht: false, veroeffentlicht: [], aufrufe: 0, zurueckgezogen: 0 }
  const nutzlast = {
    id,
    eigeneSpur: () => zustand.eigene,
    partnerSpur: () => zustand.partner,
    async veroeffentlichen(track, art) {
      zustand.aufrufe++
      if (art !== 'codex' || !zustand.tor) return false
      if (zustand.codex === track && zustand.kopieSteht) return true
      zustand.codex = track
      zustand.kopieSteht = true
      zustand.veroeffentlicht.push(track)
      return true
    },
    async zurueckziehen(art) {
      if (art !== 'codex') return
      zustand.codex = null
      zustand.kopieSteht = false
      zustand.zurueckgezogen++
    },
    daten: { async senden() {}, hoeren: () => () => {} },
  }
  return { nutzlast, zustand }
}
