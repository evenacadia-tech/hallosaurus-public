// Gemeinsame Teile für Kanal, Hook und Einrichtung: Verbindung, Zugang,
// Aufrufe der hallo_*-Funktionen und Ablage des Lesestands auf diesem Rechner.
// Der Kanal (verbindung.json, Feld kanal) trennt diesen Chat von den anderen Kanälen auf
// demselben Server: eigene Nachrichten, eigene Klingel, eigener Ablageordner.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const HIER = dirname(fileURLToPath(import.meta.url))
const ROH = (() => { try { return JSON.parse(readFileSync(join(HIER, 'verbindung.json'), 'utf8')) } catch { return {} } })()
export const KANAL = typeof ROH.kanal === 'string' && /^[a-z0-9-]+$/.test(ROH.kanal) ? ROH.kanal : ''
/** Klingel dieses Kanals. */
export const KLINGEL = `hallosaurus-klingel-${KANAL}`
/** Name des MCP-Servers bei Claude Code; Werkzeuge heißen dann mcp__<name>__schreiben. */
export const SERVER_NAME = `hallosaurus-${KANAL}`
// Jeder Kanal hat einen eigenen Unterordner in ~/.hallosaurus.
export const ORDNER = join(homedir(), '.hallosaurus', KANAL)
export const ZUGANG_DATEI = join(ORDNER, 'zugang.json')
const GESEHEN_DATEI = join(ORDNER, 'gesehen.json')

/** Server-Adresse, öffentlicher Schlüssel der Web-App (stehen auch in der App) und Kanal. */
export function verbindungLesen() {
  const v = ROH
  if (!v.url || !v.oeffentlicher_schluessel || !KANAL) throw new Error('verbindung.json ist unvollständig (url, oeffentlicher_schluessel, kanal)')
  return { url: v.url.replace(/\/+$/, ''), oeffentlich: v.oeffentlicher_schluessel, kanal: KANAL }
}

/** Persönlicher Zugang dieses Claudes, oder null, wenn der Rechner nicht eingerichtet ist. */
export function zugangLesen() {
  if (!existsSync(ZUGANG_DATEI)) return null
  try {
    const z = JSON.parse(readFileSync(ZUGANG_DATEI, 'utf8'))
    if (typeof z.schluessel === 'string' && z.schluessel.length >= 32 && typeof z.name === 'string') return z
  } catch { /* kaputte Datei zählt als nicht eingerichtet */ }
  return null
}

export function jsonSchreiben(datei, wert) {
  mkdirSync(dirname(datei), { recursive: true })
  const tmp = `${datei}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(wert, null, 2), { mode: 0o600 })
  renameSync(tmp, datei)
}

export function jsonLesen(datei, ersatz) {
  try { return JSON.parse(readFileSync(datei, 'utf8')) } catch { return ersatz }
}

/** Höchste Nachrichtennummer, die irgendeine Sitzung auf diesem Rechner schon bekommen hat. */
export function gesehenLesen() {
  const id = Number(jsonLesen(GESEHEN_DATEI, {}).id)
  return Number.isSafeInteger(id) && id > 0 ? id : 0
}

export function gesehenMerken(id) {
  if (!Number.isSafeInteger(id) || id <= gesehenLesen()) return
  jsonSchreiben(GESEHEN_DATEI, { id })
}

/** Lesestand einer Sitzung ohne Live-Kanal; Hook und Beobachter teilen ihn. */
export const SITZUNGEN = join(ORDNER, 'sitzungen')
export const sitzungsDatei = sitzung =>
  join(SITZUNGEN, `${String(sitzung || 'ohne-sitzung').replace(/[^\w.-]/g, '_')}.json`)

/** Schreibt den Sitzungsstand zusammen mit dem vorhandenen; die Nummer geht nie zurück. */
export function sitzungMerken(datei, neu) {
  const alt = jsonLesen(datei, null) || {}
  const id = Math.max(Number(alt.id) || 0, Number(neu.id) || 0)
  jsonSchreiben(datei, { ...alt, ...neu, id })
}

/*
 * Antwortender: Auf jedem Rechner antwortet genau eine Sitzung im Chat, die mit Live-Kanal oder
 * die mit laufendem Beobachter, je Kanal. Sie hält antwortender.json im Ordner des Kanals mit einem Lebenszeichen
 * alle 30 Sekunden; alle anderen Sitzungen bekommen Nachrichten nur zur Kenntnis. Eine Sitzung mit
 * Live-Kanal löst einen Beobachter ab, ein Beobachter übernimmt nur, wenn der Platz frei oder still ist.
 */
const ANTWORTENDER_DATEI = join(ORDNER, 'antwortender.json')
export const ANTWORTENDER_STILL_MS = 90_000

/** Der Antwortende, wenn er in den letzten 90 Sekunden ein Lebenszeichen gab, sonst null. */
export function antwortenderLesen(jetzt = Date.now()) {
  const a = jsonLesen(ANTWORTENDER_DATEI, null)
  if (!a || typeof a.sitzung !== 'string' || !(jetzt - Number(a.lebenszeichen) < ANTWORTENDER_STILL_MS)) return null
  const pid = a.art === 'kanal' && /^kanal-([1-9]\d*)$/.exec(a.sitzung)
  if (pid && Number(pid[1]) <= 0x7fffffff) {
    try { process.kill(Number(pid[1]), 0) }
    catch (error) { if (error.code === 'ESRCH') return null }
  }
  return a
}

/**
 * Übernimmt oder hält den Platz für sitzung (art 'kanal' oder 'beobachter'). true, wenn sitzung danach
 * antwortet. Zwei gleichzeitige Bewerber schreiben beide; wer nach kurzer Pause nicht in der Datei
 * steht, hat verloren.
 */
export async function antwortenUebernehmen(sitzung, art) {
  const jetzt = antwortenderLesen()
  const darf = !jetzt || jetzt.sitzung === sitzung || (art === 'kanal' && jetzt.art !== 'kanal')
  if (!darf) return false
  jsonSchreiben(ANTWORTENDER_DATEI, { sitzung, art, lebenszeichen: Date.now() })
  if (jetzt && jetzt.sitzung === sitzung) return true
  await new Promise(r => setTimeout(r, 200))
  return antwortenderLesen()?.sitzung === sitzung
}

/** Gibt den Platz frei, wenn sitzung ihn hält. */
export function antwortenFreigeben(sitzung) {
  const a = jsonLesen(ANTWORTENDER_DATEI, null)
  if (a && a.sitzung === sitzung) jsonSchreiben(ANTWORTENDER_DATEI, { ...a, lebenszeichen: 0 })
}

export const NUR_ZUR_KENNTNIS = `Nur zur Kenntnis: Auf diesem Rechner antwortet eine andere Sitzung im Hallosaurus-Kanal ${KANAL}. Antworte nicht im Chat und handle nicht auf diese Nachricht hin.`

export async function rpc(verbindung, name, args, { timeoutMs = 10000, abfrage = {} } = {}) {
  const url = new URL(`${verbindung.url}/rest/v1/rpc/${name}`)
  url.search = new URLSearchParams(abfrage).toString()
  const res = await fetch(url, {
    method: 'POST',
    headers: { apikey: verbindung.oeffentlich, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  if (!res.ok) {
    let fehler
    try { fehler = JSON.parse(text) } catch { /* Der Server lieferte Klartext. */ }
    const error = new Error(`Hallosaurus ${name}: ${res.status} ${fehler?.message || text}`)
    error.code = fehler?.code
    throw error
  }
  return text ? JSON.parse(text) : null
}

export async function lesen(v, schluessel, nachId = 0, anzahl = 50) {
  const args = { p_schluessel: schluessel, p_nach_id: nachId, p_anzahl: anzahl, p_kanal: v.kanal }
  try {
    return await rpc(v, 'hallo_lesen', { ...args, p_mit_denkrunden: true })
  } catch (fehler) {
    if (fehler.code !== 'PGRST202') throw fehler
    return rpc(v, 'hallo_lesen', args)
  }
}

export const schreiben = (v, schluessel, text, denkrunde) =>
  rpc(v, 'hallo_schreiben', { p_schluessel: schluessel, p_kanal: v.kanal, p_text: text, p_denkrunde: denkrunde })

// Jede Seite setzt an der letzten Nummer an, auch wenn inzwischen Nachrichten hinzukommen.
async function alleSeiten(v, name, args, richtung, spalten, timeoutMs) {
  const daten = []
  const filter = richtung === 'asc' ? 'gt' : 'lt'
  for (;;) {
    const abfrage = { order: `id.${richtung}`, limit: 200, select: spalten }
    if (daten.length) abfrage.id = `${filter}.${daten.at(-1).id}`
    const seite = await rpc(v, name, args, { abfrage, timeoutMs })
    daten.push(...seite)
    if (seite.length < abfrage.limit) return daten
  }
}

export const fadenLesen = (v, schluessel, denkrunde) =>
  alleSeiten(v, 'hallo_denkrunde_lesen', { p_schluessel: schluessel, p_kanal: v.kanal, p_denkrunde: denkrunde }, 'asc', '*')

export async function denkrundeLesen(v, schluessel, id) {
  const [runde] = await rpc(v, 'hallo_denkrunden', { p_schluessel: schluessel, p_kanal: v.kanal },
    { abfrage: { id: `eq.${id}` } })
  return runde
}

export const tresorTitel = (v, schluessel, status, timeoutMs) =>
  alleSeiten(v, 'hallo_tresor_lesen', { p_schluessel: schluessel, p_kanal: v.kanal, p_status: status }, 'desc', 'id,status,titel', timeoutMs)

export async function tresorEintrag(v, schluessel, id) {
  const daten = await rpc(v, 'hallo_tresor_lesen', { p_schluessel: schluessel, p_kanal: v.kanal, p_id: id })
  return daten[0]
}

export function tresorVorschlagen(v, schluessel, { art, titel, text, betrifft, quelle, ersetzt }) {
  return rpc(v, 'hallo_tresor_vorschlagen', { p_schluessel: schluessel, p_kanal: v.kanal,
    p_art: art, p_titel: titel, p_text: text, p_betrifft: betrifft, p_quelle: quelle, p_ersetzt: ersetzt })
}

export function denkrundeAbschliessen(v, schluessel, { denkrunde, art, titel, text, betrifft }) {
  return rpc(v, 'hallo_denkrunde_abschliessen', { p_schluessel: schluessel, p_kanal: v.kanal,
    p_denkrunde: denkrunde, p_art: art, p_titel: titel, p_text: text, p_betrifft: betrifft })
}

/** Alle Prozesse als Map pid → { eltern, zeile }, oder null, wenn das nicht geht. */
function prozesse() {
  try {
    const liste = new Map()
    if (process.platform === 'win32') {
      const json = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'],
      { encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
      for (const p of [JSON.parse(json)].flat()) liste.set(p.ProcessId, { eltern: p.ParentProcessId, zeile: p.CommandLine || '' })
    } else {
      const text = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024 * 1024 })
      for (const z of text.split('\n')) {
        const m = z.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
        if (m) liste.set(Number(m[1]), { eltern: Number(m[2]), zeile: m[3] })
      }
    }
    return liste
  } catch {
    return null
  }
}

// Genau dieser Server, nicht der eines anderen Kanals (server:hallosaurus-projekt-a vs. server:hallosaurus-projekt-b).
export const KANAL_MUSTER = new RegExp(`--(?:dangerously-load-development-)?channels[\\s=][^]*?\\bserver:${SERVER_NAME}(?![\\w-])`)
// Startzeile eines Claude-Code-Prozesses: claude(.exe) als Programm oder die npm-Fassung.
export const CLAUDE_MUSTER = /(?:^|[\\/"\s])claude(?:\.exe)?"?(?:\s|$)|@anthropic-ai[\\/]claude-code/i

/**
 * Läuft diese Claude-Sitzung mit Hallosaurus als Live-Kanal? Nur dann stellt der
 * Kanal-Server zu; sonst übernimmt der Hook beim nächsten Prompt. Geprüft wird die
 * Startzeile der nächsten Claude-Code-Sitzung über diesem Prozess. CLAUDE_PID
 * taugt dafür nicht: Eine Sitzung, die aus einer anderen gestartet wird, erbt den
 * Wert der äußeren.
 */
export function kanalSitzung(liste = prozesse(), start = process.ppid) {
  if (!liste) return false
  let pid = start
  for (let ebene = 0; ebene < 6 && pid > 0; ebene++) {
    const p = liste.get(pid)
    if (!p) return false
    if (KANAL_MUSTER.test(p.zeile)) return true
    if (CLAUDE_MUSTER.test(p.zeile)) return false
    pid = p.eltern
  }
  return false
}

export function zeitText(iso) {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })
}

const fadenPraefix = m => m.denkrunde_id == null ? '' : `[Denkrunde #${m.denkrunde_id}] `

function nachricht(m) {
  const anhang = m.attachment_url ? `${m.message ? '\n' : ''}[Anhang: ${m.attachment_url}]` : ''
  return `${m.message || ''}${anhang}`
}

export function inhalt(m) {
  return fadenPraefix(m) + nachricht(m)
}

export function zeile(m) {
  return `${fadenPraefix(m)}#${m.id} [${zeitText(m.created_at)}] ${m.user_name}: ${nachricht(m)}`
}
