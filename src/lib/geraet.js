// Seam between the chat shell and the desktop device.
// The shell (main.js, index.html, menu, apps, styles) and the device (desktop.js, src/desktop/,
// src-tauri/) talk only through these events. Change an event name or a field on both sides
// at once.
//
// Shell → device
//   'angemeldet'  { name, demo }        identity confirmed; demo is true for the demo key '123'
//   'app'         { app }               the app now shown: 'chat', 'tresor', 'rounds', 'writing',
//                                       'terminal'; the home menu adds 'home' and further names
// Device → shell
//   'projekt'     { id }                the running Claude's active project changed (a channel id
//                                       from chat/kanaele.js); the shell shows that chat once
//   'claude'      { zustand, projekt }  state of the own Claude: 'aus', 'startet', 'bereit',
//                                       'arbeitet', 'wartet' (a permission is pending) or
//                                       'unterbrechung' (stop requested, not yet confirmed);
//                                       the first report ('aus' is enough) shows the terminal entry
//   'oeffnen'     { app }               the device asks the shell to show an app, e.g. 'terminal'
//                                       after a click on the permission hint
//
// Voice calls (docs/anrufe.md, sections 7 and 7a). The shell (part B, src/anruf/) owns the call
// state and the LiveKit room, the device (part A, src/desktop/sprache.js and src-tauri/) does what
// only native code can.
// Shell → device, states
//   'anruf'       null | { id, kanal, status, richtung: 'eingehend'|'ausgehend', partner,
//                 codex: [...], modus }
//                                       the current call, null without one; the device rings and
//                                       shows the Windows hint for a new incoming 'klingelt'
//   'nur_wir'     null | { zustand: 'wird_privat'|'privat', block, von, gesperrt: [...],
//                 freigaben: [...] }    "Nur wir": the device locks all five ways to Codex at once
//                                       and stays locked for both states; 'privat' only once
//                                       gesperrt holds both names; null when the section ended
//   'anruf-raum'  null | { id, eigeneSpur(), partnerSpur(), veroeffentlichen(track, 'codex'),
//                 zurueckziehen('codex'), daten: { senden(thema, wert), hoeren(thema, fn) → abmelden } }
//                                       access to the LiveKit room; the track getters return the
//                                       current human MediaStreamTrack or null
// Shell → device, requests
//   'codex-aktion' { id, aktion: 'holen'|'spaeter'|'aus' }
//                                       the Codex keys in the call view; the shell has already
//                                       called hallo_gespraech_codex for 'holen' and calls it
//                                       right after sending 'aus'
// Device → shell, states
//   'codex'       { id, zustand: 'startet'|'an'|'aus', fehler? }
//                                       the own Codex in call id; fehler is a text when it fails
//   'mitschrift'  { laeuft, quelle: 'whisper'|'codex' }
//                                       whether the own transcript runs, and from which source
// Device → shell, requests and confirmations
//   'anruf-aktion' { id, aktion: 'annehmen'|'ablehnen'|'oeffnen' }
//                                       a choice from the Windows hint; the shell checks id against
//                                       the current incoming call before it acts
//   'nur_wir-gesperrt' { block }        the device has locked sound to Codex, text input, the
//                                       fallback voice and Codex output for this block
//   'codex-beitrag' { id, typ: 'eigen'|'wiedergabe', text, bezug?, gesprochen_am, vorgang }
//                                       a Codex sentence for the thread; the shell writes it with
//                                       hallo_gespraech_beitrag unless its gate closed earlier;
//                                       a retry keeps vorgang; gesprochen_am is the first audio of
//                                       the output as an ISO time of this machine
//   'mitschrift-satz' { id, text, gesprochen_am, ende_am? }
//                                       a finished sentence of this device's own human; the shell
//                                       puts it in the thread or in the private buffer (stage 2:
//                                       synthetic test sentences only)
//   'codex-rederecht' null | { id, hat } whether this Codex may speak in call id (a state); the
//                                       device locks itself when it reports hat: false, the shell
//                                       closes its gate on receipt and reopens it on hat: true
//
// States reach late subscribers: beobachten() replays the last value of a state event at once,
// also null. Requests and confirmations ('oeffnen', 'anruf-aktion', 'nur_wir-gesperrt',
// 'codex-aktion', 'codex-beitrag', 'mitschrift-satz') are never replayed: their receivers
// listen before the first request.

const STATES = new Set([
  'angemeldet', 'app', 'projekt', 'claude',
  'anruf', 'codex', 'nur_wir', 'mitschrift', 'anruf-raum', 'codex-rederecht',
])
const target = new EventTarget()
const last = new Map()

export function melden(name, detail) {
  if (STATES.has(name)) last.set(name, detail)
  target.dispatchEvent(new CustomEvent(name, { detail }))
}

export function beobachten(name, handler) {
  const listener = event => handler(event.detail)
  target.addEventListener(name, listener)
  if (last.has(name)) handler(last.get(name))
  return () => target.removeEventListener(name, listener)
}
