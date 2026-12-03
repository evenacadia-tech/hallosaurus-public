// The one place where part A meets part B's 'anruf-raum' (docs/anrufe.md 7a,
// "Raum"). Every assumption about the hand-over lives here:
// - eigeneSpur() and partnerSpur() are live: each call returns the current human track 'stimme'
//   or null, never an old track and never a 'codex' track.
// - veroeffentlichen(track, 'codex') resolves true once published, false when part B does not
//   publish (gate closed, "Nur wir", reconnecting, no room); it never rejects.
// - zurueckziehen('codex') is idempotent and resolves after the withdrawal.
// - A reconnect keeps the same id with null tracks; only the payload null means the room is gone.
// Until part B ships the hand-over, tests use tests/support/raum-ersatz.mjs.

const lebend = track => (track && track.readyState !== 'ended' ? track : null)

// A defensive view of one 'anruf-raum' payload; null stays null.
export function raumAus(nutzlast) {
  if (!nutzlast || !Number.isSafeInteger(nutzlast.id)) return null
  const zugriff = name => {
    try { return lebend(nutzlast[name]?.()) } catch { return null }
  }
  return {
    id: nutzlast.id,
    menschen: () => [zugriff('eigeneSpur'), zugriff('partnerSpur')].filter(Boolean),
    async veroeffentlichen(track) {
      try { return (await nutzlast.veroeffentlichen?.(track, 'codex')) === true } catch { return false }
    },
    async zurueckziehen() {
      try { await nutzlast.zurueckziehen?.('codex') } catch { /* idempotent, nothing to undo */ }
    },
  }
}
