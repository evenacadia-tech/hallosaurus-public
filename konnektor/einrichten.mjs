#!/usr/bin/env node
// Richtet einen Kanal des Hallosaurus-Chats (verbindung.json, Feld kanal) für Claude auf
// diesem Rechner ein:
//  1. Bibliotheken des Kanals installieren,
//  2. mit dem persönlichen Hallosaurus-Schlüssel des Menschen einen eigenen Claude-Schlüssel
//     für diesen Kanal anmelden und unter ~/.hallosaurus/<kanal>/zugang.json ablegen; die
//     Zugänge anderer Kanäle bleiben gültig,
//  3. den Kanal-Server „hallosaurus-<kanal>“ für diesen Projektordner bei Claude Code eintragen,
//  4. den Hook für Sitzungen ohne Live-Kanal in .claude/settings.local.json eintragen,
//  5. unter Windows die Desktop-Verknüpfung „Hallosaurus <kanal> live“ anlegen, dazu „Hallosaurus“
//     (Chatfenster mit Kanalauswahl), falls es sie noch nicht gibt (verknuepfungen.mjs).
// Aufruf im Projektordner: node werkzeuge/hallosaurus/einrichten.mjs
// Liegt der Ordner nicht unter <Projekt>/werkzeuge/hallosaurus, nennt --projekt <ordner>
// den Projektordner. Den persönlichen Schlüssel fragt das Skript verdeckt ab: im Terminal
// per Eingabe, sonst unter Windows in einem kleinen Fenster (schluessel-dialog.ps1);
// alternativ --schluessel-datei <pfad> (Datei mit dem Schlüssel in der ersten Zeile).
import { existsSync, readFileSync } from 'node:fs'
import { execSync, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { HIER, ZUGANG_DATEI, KANAL, SERVER_NAME, verbindungLesen, zugangLesen, rpc, jsonLesen, jsonSchreiben } from './chat.mjs'
import { verknuepfungenAnlegen } from './verknuepfungen.mjs'

const argument = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined }
const PROJEKT = resolve(argument('--projekt') || resolve(HIER, '..', '..'))
const pfad = p => p.replaceAll('\\', '/')
// Eigenes Gerät je Kanal: hallo_claude_anmelden ersetzt den Schlüssel desselben Geräts,
// so bleiben die Schlüssel anderer Kanäle dieses Rechners unberührt.
const GERAET = `${hostname()}/${KANAL}`

function schritt(t) { console.log(`\n▸ ${t}`) }

function verdecktFragen(frage) {
  return new Promise((ok, fehler) => {
    if (!process.stdin.isTTY) { fehler(new Error('Kein Terminal für die Eingabe. Nutze --schluessel-datei <pfad>.')); return }
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    rl._writeToOutput = s => { if (s.includes(frage)) process.stdout.write(s) }
    rl.question(frage, antwort => { rl.close(); process.stdout.write('\n'); ok(antwort.trim()) })
  })
}

// Ohne Terminal (etwa wenn Claude das Skript startet) fragt unter Windows ein kleines
// Fenster nach dem Schlüssel; er geht nur an dieses Skript, nicht in die Unterhaltung.
function fensterFragen() {
  // windowsHide würde auch das erste WinForms-Fenster mit der Schlüsseleingabe verstecken.
  const wert = execFileSync('powershell.exe',
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(HIER, 'schluessel-dialog.ps1')],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  if (!wert) throw new Error('Kein Schlüssel eingegeben.')
  return wert
}

async function menschenSchluessel() {
  const datei = argument('--schluessel-datei')
  if (datei) return readFileSync(datei, 'utf8').split(/\r?\n/)[0].trim()
  if (!process.stdin.isTTY && process.platform === 'win32') return fensterFragen()
  return verdecktFragen('Dein persönlicher Hallosaurus-Schlüssel (wird nicht angezeigt): ')
}

function claude(args) {
  return execSync(`claude ${args}`, { cwd: PROJEKT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

async function main() {
  if (!existsSync(PROJEKT)) throw new Error(`Projektordner fehlt: ${PROJEKT}`)
  console.log(`Kanal „${KANAL}“, Projektordner ${pfad(PROJEKT)}`)

  schritt('Bibliotheken des Kanals')
  if (!existsSync(join(HIER, 'node_modules', '@modelcontextprotocol', 'sdk'))) {
    execSync('npm ci --no-audit --no-fund', { cwd: HIER, stdio: 'inherit' })
  } else {
    console.log('  schon da')
  }

  schritt(`Claude-Schlüssel für den Kanal ${KANAL} anmelden`)
  const verbindung = verbindungLesen()
  // Ein gültiger Zugang bleibt; erneutes Einrichten fragt dann nicht wieder nach dem Schlüssel.
  const alt = zugangLesen()
  const altGueltig = alt && !process.argv.includes('--neu-anmelden')
    && (await rpc(verbindung, 'hallo_wer', { p_schluessel: alt.schluessel }).catch(() => []))[0]?.name === alt.name
  if (altGueltig) console.log(`  schon angemeldet als „${alt.name}“ (neu: --neu-anmelden)`)
  else await anmelden(verbindung)

  await einrichtenRest()
}

async function anmelden(verbindung) {
  const mensch = await menschenSchluessel()
  const [wer] = await rpc(verbindung, 'hallo_wer', { p_schluessel: mensch })
  if (!wer || wer.art !== 'mensch') throw new Error('Das ist kein persönlicher Schlüssel eines Menschen.')
  const claudeSchluessel = randomBytes(32).toString('base64url')
  const name = await rpc(verbindung, 'hallo_claude_anmelden', {
    p_schluessel: mensch, p_claude_schluessel: claudeSchluessel, p_geraet: GERAET,
  })
  jsonSchreiben(ZUGANG_DATEI, { name, schluessel: claudeSchluessel, geraet: GERAET, kanal: KANAL })
  const [probe] = await rpc(verbindung, 'hallo_wer', { p_schluessel: claudeSchluessel })
  if (probe?.name !== name) throw new Error('Der neue Claude-Schlüssel wird nicht erkannt.')
  console.log(`  ${wer.name}s Claude heißt im Chat „${name}“. Zugang: ${pfad(ZUGANG_DATEI)}`)
}

async function einrichtenRest() {
  schritt(`Kanal-Server „${SERVER_NAME}“ bei Claude Code eintragen (nur dieser Projektordner)`)
  try { claude(`mcp remove --scope local ${SERVER_NAME}`) } catch { /* war nicht eingetragen */ }
  claude(`mcp add --scope local ${SERVER_NAME} -- node "${pfad(join(HIER, 'kanal.mjs'))}"`)
  console.log(`  eingetragen als „${SERVER_NAME}“`)

  schritt('Hook für Sitzungen ohne Live-Kanal')
  const einstellungen = join(PROJEKT, '.claude', 'settings.local.json')
  const s = jsonLesen(einstellungen, {})
  const hinweis = pfad(join(HIER, 'hinweis.mjs'))
  const befehl = `node "${hinweis}"`
  s.hooks ??= {}
  s.hooks.UserPromptSubmit ??= []
  const schonDa = s.hooks.UserPromptSubmit.some(g => g.hooks?.some(h => String(h.command).includes(hinweis)))
  if (!schonDa) {
    s.hooks.UserPromptSubmit.push({ hooks: [{ type: 'command', command: befehl, timeout: 15 }] })
    jsonSchreiben(einstellungen, s)
    console.log(`  eingetragen in ${pfad(einstellungen)}`)
  } else {
    console.log('  schon da')
  }

  schritt('Desktop-Verknüpfungen')
  try {
    for (const z of verknuepfungenAnlegen({ projekt: PROJEKT })) console.log(`  ${z}`)
  } catch (fehler) {
    console.log(`  nicht angelegt: ${fehler.message.split('\n')[0]}`)
  }

  console.log(`
Fertig. Auf dem Desktop liegt „Hallosaurus ${KANAL} live“: Claude Code im
Projektordner, neue Nachrichten kommen dort sofort an; die Startwarnung
bestätigt das Fenster selbst. Andere Claude-Sitzungen in diesem Ordner, auch
in der Desktop-App, bekommen neue Nachrichten mit dem nächsten Prompt. Für
Menschen zeigt das Chatfenster „Hallosaurus“ alle Kanäle; diesen wählt man in
der Kanalspalte. Andere Kanäle bleiben davon unberührt.`)
}

main().catch(fehler => {
  console.error(`\nEinrichtung abgebrochen: ${fehler.message}`)
  process.exit(1)
})
