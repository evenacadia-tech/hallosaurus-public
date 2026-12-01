#!/usr/bin/env node
// Legt unter Windows die Desktop-Verknüpfungen dieses Kanals an:
//  - „Hallosaurus <kanal> live“: live-start.ps1, also Claude Code im Projektordner mit
//    diesem Kanal; neue Nachrichten kommen dort sofort an (ersetzt eine gleichnamige),
//  - „Hallosaurus“: das Chatfenster mit Kanalauswahl, nur wenn es
//    noch keine Verknüpfung dieses Namens gibt; die eines anderen Projekts zeigt dasselbe
//    Fenster und bleibt.
// einrichten.mjs ruft das am Ende auf; allein: node werkzeuge/hallosaurus/verknuepfungen.mjs
// Mit --nur-app nur „Hallosaurus“, ohne „Hallosaurus <kanal> live“.
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HIER, KANAL } from './chat.mjs'

export function verknuepfungenAnlegen({ nurApp = false, projekt = resolve(HIER, '..', '..') } = {}) {
  if (process.platform !== 'win32') return ['Desktop-Verknüpfungen gibt es nur unter Windows; Start siehe README.']
  const app = join(HIER, 'app')
  // Werte als Umgebungsvariablen, damit Pfade mit Leerzeichen und Umlauten heil ankommen.
  const werte = {
    PROJEKT: projekt,
    APP: app,
    URL: `${pathToFileURL(join(app, 'hallosaurus.html')).href}#${KANAL}`,
    KANAL,
    ICO: join(app, 'hallosaurus.ico'),
    START: join(HIER, 'live-start.ps1'),
  }
  const env = { ...process.env }
  for (const [k, v] of Object.entries(werte)) env[`HALLO_${k}`] = v
  env.HALLO_NUR_APP = nurApp ? '1' : ''
  const ausgabe = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(HIER, 'verknuepfungen.ps1')],
    { encoding: 'utf8', env, windowsHide: true })
  return ausgabe.split(/\r?\n/).filter(Boolean)
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const schalter = process.argv.slice(2)
  const i = schalter.indexOf('--projekt')
  for (const z of verknuepfungenAnlegen({
    nurApp: schalter.includes('--nur-app'),
    ...(i >= 0 && schalter[i + 1] ? { projekt: resolve(schalter[i + 1]) } : {}),
  })) console.log(z)
}
