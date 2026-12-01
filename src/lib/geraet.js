// Seam between the chat shell and the desktop device.
// The shell (main.js, index.html, menu, apps, styles) and the device (desktop.js, src/desktop/,
// src-tauri/) talk only through these events. Change an event name or a field only after both
// build sides agreed on it.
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
// States reach late subscribers: beobachten() replays the last value of a state event at once.
// 'oeffnen' is a request and is never replayed.

const STATES = new Set(['angemeldet', 'app', 'projekt', 'claude'])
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
