// Calls into the native device (src-tauri). Command names and fields follow
// src-tauri/src/commands.rs; errors always arrive as { code, meldung }.

const core = () => window.__TAURI__.core

export function aufrufen(befehl, args) {
  return core().invoke(befehl, args).catch(error => { throw fehler(error) })
}

function fehler(error) {
  if (error && typeof error === 'object' && typeof error.code === 'string') {
    return { code: error.code, meldung: error.meldung || 'Der native Teil hat einen Fehler gemeldet.' }
  }
  return { code: 'unbekannt', meldung: 'Der native Teil hat einen unbekannten Fehler gemeldet.' }
}

export function kanalOeffnen(handler) {
  const channel = new (core().Channel)()
  channel.onmessage = handler
  return channel
}
