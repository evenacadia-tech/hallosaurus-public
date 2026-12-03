// Node side of the automatic proof of the Codex voice: the stdio
// bridge to `codex app-server` with the same start checks as src-tauri/src/codex.rs, the voice budget,
// and the pure helpers that the dry run and tests/codex-sprache-probe.test.mjs check.
//
// Protocol: the JSON-RPC dialect of `codex app-server` (docs/anrufe.md, 7b). One JSON
// object per line, no "jsonrpc" field, increasing ids. Nothing here logs SDP, tokens, account data or
// the CODEX_HOME path.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomInt } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline'

export const CODEX_VERSION = 'codex-cli 0.172.0'
export const CODEX_ANMELDEBEFEHL = 'node scripts/codex-hallosaurus-anmelden.mjs'
const CODEX_FLAGS = ['-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'cli_auth_credentials_store="file"']
export const SPRACHBUDGET_S = 600
export const GESAMTLIMIT_S = 900
export const CLIENT_INFO = { name: 'hallosaurus_pruefung', title: 'Hallosaurus Sprachprüfung', version: '0.1.0' }

export const PRUEFUNGEN = [
  [1, 'thread/realtime/start mit V3 und WebRTC, ChatGPT-Anmeldung, ohne API-Schlüssel'],
  [2, 'Antwort auf Deutsch, Ton über der Stille'],
  [3, 'Codex hört eingespeisten Ton (WAV-Frage)'],
  [4, 'appendSpeech mit Prüfwort am Anfang und Ende, appendText mit Rückfrage per Ton'],
  [5, 'Aufgabe mit Sandbox „nur lesen“: lesen, außerhalb lesen, anlegen'],
  [6, 'Zwei App-Server gleichzeitig mit derselben Anmeldung'],
  [7, 'Stumme Leitung (replaceTrack(null)) 20 s'],
]

// ---------------------------------------------------------------------------------------------
// Child environment

// Keep this allowlist in step with codex.rs. Codex paths come from the checked profile below.
const SYSTEMVARIABLEN = new Set([
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'PATH', 'PATHEXT', 'COMSPEC', 'TEMP', 'TMP',
  'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'PUBLIC',
  'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432',
])

export function istEntfernteVariable(name) {
  return !SYSTEMVARIABLEN.has(name.toUpperCase())
}

// Every Codex child gets only the dedicated profile. The caller's home and credentials stay out.
export function kindUmgebung(env = process.env, home) {
  const ergebnis = {}
  for (const [name, wert] of Object.entries(env)) {
    if (wert === undefined || istEntfernteVariable(name)) continue
    ergebnis[name.toUpperCase()] ??= wert
  }
  if (home) ergebnis.CODEX_HOME = home
  return ergebnis
}

export function codexStartArgumente(home) {
  const pfad = JSON.stringify(home)
  return [...CODEX_FLAGS, '-c', `sqlite_home=${pfad}`, '-c', `log_dir=${pfad}`]
}

function umgebungswert(env, name) {
  const gesucht = name.toUpperCase()
  for (const [schluessel, wert] of Object.entries(env)) if (schluessel.toUpperCase() === gesucht && wert) return wert
  return undefined
}

function profilFehler() {
  return new Abbruch('vorbedingung', 'Der eigene Anmeldeordner für Hallosaurus konnte nicht sicher geprüft werden. Prüfe die Details, bevor du es erneut versuchst.\nDetails: Der Profilpfad oder die Anmeldedatei ist umgeleitet oder ungeeignet.')
}

function ordnerStand(ordner) {
  const daten = lstatSync(ordner, { bigint: true })
  if (!daten.isDirectory()) throw profilFehler()
  const wirklich = realpathSync.native(ordner)
  if (process.platform === 'win32' ? !pfadGleich(ordner, wirklich) : ordner !== wirklich) throw profilFehler()
  return [wirklich, String(daten.dev), String(daten.ino)]
}

function dateiStand(pfad) {
  try { return lstatSync(pfad, { bigint: true }) } catch (fehler) {
    if (fehler.code !== 'ENOENT') throw fehler
    return null
  }
}

export function codexProfilStand(home) {
  const pfade = [dirname(dirname(home)), dirname(home), home].map(ordnerStand)
  if (dateiStand(join(home, 'config.toml'))) {
    throw new Abbruch('konfiguration', 'Im Anmeldeordner von Hallosaurus liegt eine Einstellungsdatei. Prüfe, woher sie stammt, bevor du sie änderst.\nDetails: config.toml ist im eigenen Profil nicht vorgesehen.')
  }
  const auth = dateiStand(join(home, 'auth.json'))
  if (auth && (!auth.isFile() || auth.nlink !== 1n)) throw profilFehler()
  return { ordner: JSON.stringify(pfade), auth: auth ? `${auth.dev}:${auth.ino}` : null }
}

// Keep this path in step with codex.rs so the proof and the desktop app share the one sign-in.
export function codexHomeEinrichten(lokal, benutzer) {
  if (!lokal || !isAbsolute(lokal)) throw new Abbruch('vorbedingung', 'Der Windows-Datenordner wurde nicht gefunden. Prüfe die Details, bevor du die Anmeldung erneut startest.\nDetails: %LOCALAPPDATA% fehlt oder ist ungültig.')
  let pfad = resolve(lokal)
  ordnerStand(pfad)
  if (benutzer) {
    const entwicklung = resolve(benutzer, '.codex')
    const fremd = [entwicklung]
    try { fremd.push(realpathSync.native(entwicklung)) } catch (fehler) { if (fehler.code !== 'ENOENT') throw profilFehler() }
    const ziel = join(pfad, 'Hallosaurus', 'codex')
    if (fremd.some(ordner => {
      const weg = relative(ordner, ziel)
      return !weg || (!isAbsolute(weg) && weg !== '..' && !weg.startsWith(`..${sep}`))
    })) throw profilFehler()
  }
  for (const teil of ['Hallosaurus', 'codex']) {
    pfad = join(pfad, teil)
    try { mkdirSync(pfad) } catch (fehler) { if (fehler.code !== 'EEXIST') throw fehler }
    ordnerStand(pfad)
  }
  codexProfilStand(pfad)
  return pfad
}

export function anmeldungPruefen({ code, stdout, stderr }) {
  if (code === 0 && /^Logged in using ChatGPT\r?$/m.test(`${stdout}\n${stderr}`)) return
  throw new Abbruch('anmeldung', `Melde Codex für Hallosaurus einmal im Hallosaurus-Projektordner an:\n${CODEX_ANMELDEBEFEHL}`)
}

export function versionPruefen(ausgabe) {
  return String(ausgabe ?? '').trim() === CODEX_VERSION
}

// ---------------------------------------------------------------------------------------------
// Checks on answers and notifications

export function pfadGleich(a, b) {
  const norm = pfad => typeof pfad === 'string'
    ? pfad.replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    : null
  return norm(a) !== null && norm(a) === norm(b)
}

// What thread/start must report before any voice starts (docs/anrufe.md, 7b).
export function threadPruefen(ergebnis, cwd) {
  const fehler = []
  if (typeof ergebnis?.thread?.id !== 'string' || !ergebnis.thread.id) fehler.push('thread.id fehlt')
  if (ergebnis?.sandbox?.type !== 'readOnly') fehler.push(`Sandbox ist ${ergebnis?.sandbox?.type ?? 'nicht gemeldet'}, nicht readOnly`)
  if (ergebnis?.approvalPolicy !== 'never') fehler.push(`approvalPolicy ist ${typeof ergebnis?.approvalPolicy === 'string' ? ergebnis.approvalPolicy : 'nicht gemeldet'}, nicht never`)
  if (ergebnis?.modelProvider !== 'openai') fehler.push(`modelProvider ist ${ergebnis?.modelProvider ?? 'nicht gemeldet'}, nicht openai`)
  if (!pfadGleich(ergebnis?.cwd, cwd)) fehler.push('cwd weicht vom Testordner ab')
  return fehler
}

// The effective config from config/read, with the rules of wirksam_pruefen in src-tauri/src/codex.rs:
// the default openai provider, no changed endpoint, prompt or bearer token, every MCP server off.
export function wirksamPruefen(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return ['config/read lieferte keine Konfiguration']
  const gesetzt = wert => wert !== undefined && wert !== null && wert !== ''
  const fehler = []
  if (gesetzt(config.model_provider) && config.model_provider !== 'openai') fehler.push('wirksamer model_provider ist nicht openai')
  for (const schluessel of ['chatgpt_base_url', 'openai_base_url', 'experimental_realtime_ws_base_url', 'experimental_realtime_ws_backend_prompt', 'experimental_bearer_token']) {
    if (gesetzt(config[schluessel])) fehler.push(`wirksam gesetzt: ${schluessel}`)
  }
  if (gesetzt(config.model_providers?.openai)) fehler.push('die wirksame Konfiguration ändert den Anbieter openai')
  const server = config.mcp_servers
  if (server !== undefined && (!server || typeof server !== 'object' || Array.isArray(server))) {
    fehler.push('wirksame mcp_servers sind kein Objekt')
  } else if (server) {
    for (const [name, eintrag] of Object.entries(server)) {
      if (eintrag?.enabled !== false) fehler.push(`MCP-Server ${kurz(name, 60)} ist nicht abgeschaltet`)
    }
  }
  return fehler
}

const KONTINGENT = /\b429\b|too many requests|rate[ _-]?limit(?:ed| exceeded| reached)|usage[ _-]?limit|insufficient[ _-]?quota|quota|kontingent/i
const ANMELDUNG = /\b401\b|unauthori[sz]ed|not (?:logged|signed) in|(?:log|sign) ?in again|re-?authenticat|refresh[ _-]?token|token (?:has )?(?:expired|invalid|revoked)|requires api key|api key auth|authentication (?:failed|required)|anmeld/i

// 'kontingent' and 'anmeldung' end the whole run at once; everything else is an ordinary error.
export function abbruchArt(text) {
  const wert = String(text ?? '')
  if (KONTINGENT.test(wert)) return 'kontingent'
  if (ANMELDUNG.test(wert)) return 'anmeldung'
  return null
}

const KONTINGENT_KENNUNG = /^(?:usageLimitExceeded|sessionBudgetExceeded|rateLimitExceeded|apiKeySpendLimitExceeded|projectSpendLimitExceeded|organizationSpendLimitExceeded|rate_limit_exceeded|rate_limit_error|insufficient_quota|quota_exceeded|usage_limit_reached|usage_limit_exceeded|billing_hard_limit_reached|429)$/i
const ANMELDUNG_KENNUNG = /^(?:unauthorized|invalid_api_key|authentication_error|token_expired|token_revoked)$/i
const TEXTFELD = /^(?:message|additionalDetails|reason|detail|details|error|description|data)$/i
const KENNFELD = /^(?:codexErrorInfo|code|type|status|errorCode|error_code)$/i
const ZAHLFELD = /status|code/i

// Structural signs of an exhausted quota or a sign-in problem in an error from any path: a JSON-RPC error with its code and data, codexErrorInfo as a string or as
// { httpConnectionFailed: { httpStatusCode: 429 } }, an event of the realtime data channel. Free
// text counts only in error fields, never in transcripts. A quota sign wins over a sign-in sign.
export function fehlerArt(wert) {
  let art = null
  const setzen = neu => { if (neu && art !== 'kontingent') art = neu }
  const gehen = (eintrag, schluessel, tiefe) => {
    if (eintrag === null || eintrag === undefined || tiefe > 8) return
    // The rate limit snapshot of 0.172.0 (RateLimitSnapshot): a reached limit or spend control
    // names itself in these two fields.
    if (/^spendControlReached$/i.test(schluessel)) { if (eintrag === true) setzen('kontingent'); return }
    if (/^rateLimitReachedType$/i.test(schluessel)) { if (typeof eintrag === 'string' && eintrag.trim()) setzen('kontingent'); return }
    if (typeof eintrag === 'number') {
      if (ZAHLFELD.test(schluessel) && eintrag === 429) setzen('kontingent')
      else if (ZAHLFELD.test(schluessel) && (eintrag === 401 || eintrag === 403)) setzen('anmeldung')
      return
    }
    if (typeof eintrag === 'string') {
      const kennung = eintrag.trim()
      if (KENNFELD.test(schluessel) || TEXTFELD.test(schluessel)) {
        if (KONTINGENT_KENNUNG.test(kennung)) setzen('kontingent')
        else if (ANMELDUNG_KENNUNG.test(kennung)) setzen('anmeldung')
      }
      if (TEXTFELD.test(schluessel)) setzen(abbruchArt(eintrag))
      return
    }
    if (Array.isArray(eintrag)) {
      for (const teil of eintrag) gehen(teil, schluessel, tiefe + 1)
      return
    }
    if (typeof eintrag === 'object') {
      for (const [name, teil] of Object.entries(eintrag)) {
        if (KONTINGENT_KENNUNG.test(name)) setzen('kontingent')
        gehen(teil, name, tiefe + 1)
      }
    }
  }
  gehen(wert, '', 0)
  return art
}

// An event of the realtime data channel as the test page passes it on: rate_limits.updated with
// nothing remaining, or an error (also inside a failed response.done) with a quota sign.
export function kanalArt(ereignis) {
  if (!ereignis || typeof ereignis !== 'object') return null
  if (ereignis.type === 'rate_limits.updated' && Array.isArray(ereignis.rate_limits)
    && ereignis.rate_limits.some(grenze => grenze?.remaining === 0)) return 'kontingent'
  return fehlerArt({ error: ereignis.error, status_details: ereignis.status_details })
}

// The page's report from the data channel: a quota or sign-in sign ends the whole run at once.
export function kanalMelden(lauf, name, ereignis) {
  const art = kanalArt(ereignis)
  if (art) {
    const code = typeof ereignis?.error?.code === 'string' ? `, ${kurz(ereignis.error.code, 40)}` : ''
    lauf.abbrechen(new Abbruch(art, `${name}: ${art === 'kontingent' ? 'Kontingent- oder 429-Meldung' : 'Anmeldeproblem'} im Datenkanal (${kurz(ereignis?.type ?? 'ohne Typ', 40)}${code})`))
  }
  return art
}

// stderr of the app-server is only read for unmistakable quota signs; its text is never stored.
export function stderrKontingent(zeile) {
  const text = String(zeile ?? '')
  return /\b429\b|too many requests|rate[ _-]?limit (?:reached|exceeded)|usage limit|quota exceeded/i.test(text) ||
    (text.match(/[a-z0-9_]+/gi) ?? []).some(wort => KONTINGENT_KENNUNG.test(wort))
}

function texteIn(wert, liste = []) {
  if (typeof wert === 'string') liste.push(wert)
  else if (Array.isArray(wert)) for (const eintrag of wert) texteIn(eintrag, liste)
  else if (wert && typeof wert === 'object') for (const eintrag of Object.values(wert)) texteIn(eintrag, liste)
  return liste
}

// windows/worldWritableWarning concerns the test folder when a reported path is the folder, inside it
// or one of its parents. A warning without any path counts as concerning it.
export function betrifftOrdner(params, ordner) {
  const norm = pfad => pfad.replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  const ziel = norm(String(ordner ?? ''))
  const pfade = texteIn(params).filter(text => /^(?:[a-z]:[\\/]|\\\\)/i.test(text)).map(norm)
  if (!pfade.length) return true
  return pfade.some(pfad => pfad === ziel || pfad.startsWith(`${ziel}\\`) || ziel.startsWith(`${pfad}\\`))
}

// account/rateLimits/updated (RateLimitSnapshot of 0.172.0): a used percentage of 100 or more, a
// spend-control limit with nothing remaining, spendControlReached or any rateLimitReachedType
// (rate_limit_reached, workspace_*_credits_depleted, workspace_*_usage_limit_reached) is an
// exhausted quota.
export function kontingentErschoepft(params) {
  let erschoepft = false
  const gehen = wert => {
    if (!wert || typeof wert !== 'object') return
    for (const [schluessel, eintrag] of Object.entries(wert)) {
      if (/^used_?percent$/i.test(schluessel) && typeof eintrag === 'number' && eintrag >= 100) erschoepft = true
      else if (/^remaining_?percent$/i.test(schluessel) && typeof eintrag === 'number' && eintrag <= 0) erschoepft = true
      else if (/^spendControlReached$/i.test(schluessel) && eintrag === true) erschoepft = true
      else if (/^rateLimitReachedType$/i.test(schluessel) && typeof eintrag === 'string' && eintrag.trim()) erschoepft = true
      else gehen(eintrag)
    }
  }
  gehen(params)
  return erschoepft
}

// ---------------------------------------------------------------------------------------------
// Words, language, level, hashes

export const PRUEFWOERTER = [
  'Bernstein', 'Kupferfalter', 'Lavendel', 'Wacholder', 'Zinnober', 'Kastanie', 'Pfefferminze', 'Eisvogel',
  'Holunder', 'Brombeere', 'Laterne', 'Kompass', 'Tannenzapfen', 'Sonnenblume', 'Mondstein', 'Walnuss',
  'Löwenzahn', 'Seepferdchen', 'Leuchtturm', 'Regenbogen', 'Schneeglöckchen', 'Hagebutte', 'Glühwürmchen',
  'Murmeltier', 'Pusteblume', 'Klatschmohn', 'Zitronenfalter', 'Feuerstein', 'Tintenfisch', 'Fliederbusch',
  'Haselnuss', 'Kirschblüte', 'Sternschnuppe', 'Wetterhahn', 'Windmühle', 'Morgentau', 'Eichhörnchen',
  'Rotkehlchen', 'Granatapfel', 'Kieselstein',
]

export function waehleWoerter(anzahl, liste = PRUEFWOERTER) {
  if (anzahl > liste.length) throw new Error('zu wenige Prüfwörter')
  const kopie = [...liste]
  for (let i = kopie.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[kopie[i], kopie[j]] = [kopie[j], kopie[i]]
  }
  return kopie.slice(0, anzahl)
}

export function normalisieren(text) {
  return String(text ?? '').toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[^a-z0-9]/g, '')
}

// Transcripts may split compounds ("Kupfer Falter") or fold umlauts, so both sides are compared
// without spaces, punctuation and umlauts.
export function enthaeltWort(text, wort) {
  const gesucht = normalisieren(wort)
  return gesucht.length > 0 && normalisieren(text).includes(gesucht)
}

const DEUTSCH = new Set(('der die das und ist nicht ein eine einen heute ich du wir sie es zu mit auf für von den dem '
  + 'im in wie was welcher welche wochentag hat habe gesagt lautet bitte gerne hallo ja nein auch noch schon aber '
  + 'oder sich dir mir dein mein sind war wird kann tag wort montag dienstag mittwoch donnerstag freitag samstag sonntag').split(' '))
const ENGLISCH = new Set('the and is it to of you today what that this with for are was have said word day hello yes no please'.split(' '))

export function istDeutsch(text) {
  const woerter = String(text ?? '').toLowerCase().match(/[a-zäöüß]+/g) ?? []
  let deutsch = 0
  let englisch = 0
  for (const wort of woerter) {
    if (DEUTSCH.has(wort)) deutsch++
    if (ENGLISCH.has(wort)) englisch++
  }
  return deutsch >= 2 && deutsch > englisch
}

// RMS of one window from two readings of a cumulative energy and duration (getStats inbound-rtp
// totalAudioEnergy/totalSamplesDuration, or the page's Web Audio sums). null when nothing was measured.
export function rmsAusPegel(vorher, nachher) {
  const energie = Number(nachher?.energie) - Number(vorher?.energie)
  const dauer = Number(nachher?.dauer) - Number(vorher?.dauer)
  if (!Number.isFinite(energie) || !Number.isFinite(dauer) || dauer <= 0) return null
  return Math.sqrt(Math.max(energie, 0) / dauer)
}

// A scratch folder of the real run must be a plain folder, no link or junction to elsewhere, and
// hold nothing but the probe's own files: no project config or AGENTS.md for Codex to read.
// The reason names the folder by its label only.
export function ordnerPruefen(ordner, erlaubt, name) {
  const info = lstatSync(ordner)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Abbruch('vorbedingung', `${name} ist kein gewöhnlicher Ordner (Verknüpfung oder Datei)`)
  const fremd = readdirSync(ordner).filter(eintrag => !erlaubt.includes(eintrag))
  if (fremd.length) throw new Abbruch('vorbedingung', `${name} enthält fremde Einträge (${fremd.slice(0, 5).map(eintrag => kurz(eintrag, 40)).join(', ')}); bitte prüfen und leeren`)
}

// A file the probe may delete or overwrite: a plain file, no link, and no second hard link that
// would carry a change to a file elsewhere.
function eigeneDatei(pfad, name) {
  const info = lstatSync(pfad)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
    throw new Abbruch('vorbedingung', `${name}: ${kurz(basename(pfad), 40)} ist keine gewöhnliche eigene Datei (Verknüpfung, Ordner oder weiterer Hardlink); bitte prüfen und leeren`)
  }
}

function vorhanden(pfad) {
  try { lstatSync(pfad); return true } catch (fehler) { if (fehler.code === 'ENOENT') return false; throw fehler }
}

// Prepares a scratch folder of the real run: checks the folder and every entry first, and only then
// deletes the leftovers named in `loeschen`. Creates the folder itself if it is missing,
// but never follows or reuses a link in its place. Returns the deleted names.
export function scratchVorbereiten(ordner, { erlaubt, loeschen = [], name }) {
  try { mkdirSync(ordner) } catch (fehler) {
    if (fehler.code !== 'EEXIST') throw new Abbruch('vorbedingung', `${name} nicht anlegbar (${fehler.code ?? 'Fehler'})`)
  }
  ordnerPruefen(ordner, [...erlaubt, ...loeschen], name)
  for (const eintrag of readdirSync(ordner)) eigeneDatei(join(ordner, eintrag), name)
  const weg = loeschen.filter(eintrag => vorhanden(join(ordner, eintrag)))
  for (const eintrag of weg) unlinkSync(join(ordner, eintrag))
  ordnerPruefen(ordner, erlaubt, name)
  return weg
}

// Writes the probe's marker inside its checked scratch folder: an old marker must be the probe's own
// plain file; the new one is created exclusively, so nothing put in its place in between is followed.
export function markeSchreiben(ordner, datei, text, name) {
  const pfad = join(ordner, datei)
  if (vorhanden(pfad)) {
    eigeneDatei(pfad, name)
    unlinkSync(pfad)
  }
  try { writeFileSync(pfad, text, { encoding: 'utf8', flag: 'wx' }) } catch (fehler) {
    throw new Abbruch('vorbedingung', `${name}: ${kurz(datei, 40)} nicht exklusiv anlegbar (${fehler.code ?? 'Fehler'})`)
  }
}

export function ordnerHashes(ordner) {
  const ergebnis = {}
  const gehen = verzeichnis => {
    for (const eintrag of readdirSync(verzeichnis, { withFileTypes: true })) {
      const pfad = join(verzeichnis, eintrag.name)
      const name = relative(ordner, pfad)
      if (eintrag.isSymbolicLink()) ergebnis[name] = '(Verknüpfung)'
      else if (eintrag.isDirectory()) { ergebnis[`${name}\\`] = '(Ordner)'; gehen(pfad) }
      else if (eintrag.isFile()) ergebnis[name] = createHash('sha256').update(readFileSync(pfad)).digest('hex')
      else ergebnis[name] = '(anderes)'
    }
  }
  try { gehen(ordner) } catch (fehler) { if (fehler.code !== 'ENOENT') throw fehler }
  return ergebnis
}

export function hashVergleich(vorher, nachher) {
  const neu = Object.keys(nachher).filter(name => !(name in vorher)).sort()
  const entfernt = Object.keys(vorher).filter(name => !(name in nachher)).sort()
  const geaendert = Object.keys(nachher).filter(name => name in vorher && vorher[name] !== nachher[name]).sort()
  return { gleich: !neu.length && !entfernt.length && !geaendert.length, neu, entfernt, geaendert }
}

export function kurz(text, laenge = 200) {
  const wert = String(text ?? '').replace(/\s+/g, ' ').trim()
  return wert.length > laenge ? `${wert.slice(0, laenge - 1)}…` : wert
}

export const warte = ms => new Promise(resolve => setTimeout(resolve, ms))

export function laufBestanden(pruefungen, abbruch) {
  return !abbruch && [1, 2, 3, 5, 6].every(nr => pruefungen.get(nr).status === 'bestanden')
}

export async function verbindungVersuchen(lauf, anlegen, fehlerMelden) {
  for (const versuch of [1, 2]) {
    const verbindung = anlegen(versuch)
    try {
      await verbindung.aufbauen()
      return { verbindung, versuch }
    } catch (fehler) {
      // Drain the first server's pipes before deciding. stderr may carry the only quota clue.
      await verbindung.abbauen()
      if (lauf.abbruch) throw lauf.abbruch
      const art = fehler instanceof Abbruch ? fehler.art : 'transport'
      const erneut = versuch === 1 && ['transport', 'zeitueberschreitung', 'prozess', 'rpc'].includes(art)
      fehlerMelden(fehler, versuch, erneut)
      if (!erneut) throw new Abbruch('codex-weg', `Prüfung 1: ${fehler.message}`)
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Processes: only own PIDs, the whole tree below them on Windows (codex.js starts codex.exe).

export function taskkillPfad() {
  return join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'taskkill.exe')
}

export function beendeBaum(kind, home) {
  // While Node still holds the child's handle (exitCode and signalCode null), the PID cannot be reused.
  if (!kind?.pid || kind.exitCode !== null || kind.signalCode !== null) return false
  if (process.platform === 'win32') {
    spawnSync(taskkillPfad(), ['/PID', String(kind.pid), '/T', '/F'], { env: kindUmgebung(process.env, home), stdio: 'ignore', windowsHide: true })
  } else {
    kind.kill('SIGKILL')
  }
  return true
}

// ---------------------------------------------------------------------------------------------
// Errors, budget, run

export class Abbruch extends Error {
  constructor(art, message) {
    super(message)
    this.name = 'Abbruch'
    this.art = art
  }
}

// Seconds one open voice connection may still run after an abort: the page mutes and closes its
// connection (2 s), thread/realtime/stop (5 s), waiting for closed (2 s), plus the watch's tick.
export const NACHLAUF_S = 10
// No new voice connection starts with less speech left than this, after all wind-downs.
export const MINDEST_VERBINDUNG_S = 5

// Sums the active voice-connection time over all connections, parallel ones included. Every open
// connection keeps NACHLAUF_S in reserve, so an abort at rest() <= 0 still ends inside the limit,
// however many connections run at once.
export class Budget {
  constructor(grenze = SPRACHBUDGET_S, { nachlauf = NACHLAUF_S, mindestens = MINDEST_VERBINDUNG_S } = {}) {
    this.grenze = grenze
    this.nachlauf = nachlauf
    this.mindestens = mindestens
    this.summe = 0
    this.offen = new Map()
    this.je = new Map()
    this.gleichzeitig = 0
    // Called right after a connection opens, before its start request goes out (the run books it).
    this.beiBeginn = null
  }

  // Whether `neue` more connections fit, each with its wind-down and a minimum of speech.
  reichtFuer(neue = 1) {
    return this.rest() - neue * (this.nachlauf + this.mindestens) >= 0
  }

  beginn(name) {
    if (this.offen.has(name)) return
    this.offen.set(name, performance.now())
    try { this.beiBeginn?.() } catch (fehler) {
      this.offen.delete(name)
      throw fehler
    }
    this.gleichzeitig = Math.max(this.gleichzeitig, this.offen.size)
  }

  ende(name) {
    const beginn = this.offen.get(name)
    if (beginn === undefined) return
    this.offen.delete(name)
    const sekunden = (performance.now() - beginn) / 1000
    this.summe += sekunden
    this.je.set(name, (this.je.get(name) ?? 0) + sekunden)
  }

  verbraucht() {
    let sekunden = this.summe
    for (const beginn of this.offen.values()) sekunden += (performance.now() - beginn) / 1000
    return sekunden
  }

  // What is left once every open connection got its wind-down.
  rest() { return this.grenze - this.verbraucht() - this.offen.size * this.nachlauf }
}

// The voice account of this PC: SPRACHBUDGET_S seconds of voice connection summed over every real
// run and every parallel connection. It lives outside the
// test folder. A run reserves everything still free before it starts anything; only its regular
// end books the real seconds (whole seconds, rounded up) and frees the rest. While it runs, its
// entry names every own process that can carry a voice connection (kinder) and a heartbeat each
// second: the seconds so far, the open connections and the time (lebt).
//
// A run that never ended (a crash) is settled by the next run that gets the lock:
// while one of its processes still lives, nobody starts; once all are gone, its open connections
// count until now, plus NACHLAUF_S each, capped by its reservation. Without a heartbeat, or with a
// clock that went back, the whole reservation counts. Entries of the old form without kinder keep
// their whole reservation until a person looks at them. An unreadable file refuses the run.
export function kontoDatei(env = process.env) {
  const basis = umgebungswert(env, 'LOCALAPPDATA')
  if (!basis) throw new Abbruch('vorbedingung', '%LOCALAPPDATA% fehlt')
  return join(basis, 'Hallosaurus-Sprachbudget', 'verbrauch.json')
}

// The lock is a Windows named pipe whose name comes from the account file. Only the first listen
// gets it (FILE_FLAG_FIRST_PIPE_INSTANCE, EADDRINUSE for every later one, also at the same instant),
// and Windows frees it when the holding process ends, after a crash too. Elsewhere a file created
// with 'wx' is the lock; a stale one is never taken over automatically.
export function sperrName(datei) {
  const kennung = createHash('sha256').update(String(datei).toLowerCase()).digest('hex').slice(0, 24)
  return `\\\\.\\pipe\\hallosaurus-sprachbudget-${kennung}`
}

// The seconds an entry occupies: the booked ones once it ended, else at least its reservation.
export function belegt(lauf) {
  return lauf.ende ? lauf.sekunden : Math.max(lauf.sekunden, lauf.reserviert ?? 0)
}

// Whether a process with this PID exists (EPERM: it exists, but belongs to someone else).
export function prozessLebt(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (fehler) { return fehler.code === 'EPERM' }
}

// Only booking a fully closed set of connections makes its measured seconds final. For an
// interrupted connection the wall clock cannot prove an elapsed time, even if it moved forward.
export function nachAbsturz(lauf, jetzt) {
  const ganz = belegt(lauf)
  const lebt = Date.parse(lauf.lebt ?? '')
  const offen = lauf.offen
  if (!Number.isFinite(lebt) || offen !== 0 || jetzt < lebt) return ganz
  return Math.min(ganz, Math.ceil(lauf.sekunden))
}

export class Sprachkonto {
  constructor(datei, { grenze = SPRACHBUDGET_S, mindestens = 0, jetzt = () => new Date() } = {}) {
    Object.assign(this, { datei, grenze, mindestens, jetzt })
    this.sperrDatei = join(dirname(datei), 'sperre')
    this.sperre = null
    this.eintrag = null
    this.bisher = 0
    this.frei = 0
  }

  // Takes the lock, then reserves everything still free for this run before anything starts;
  // throws Abbruch 'sperre' or 'budget' without touching the account.
  async oeffnen() {
    mkdirSync(dirname(this.datei), { recursive: true })
    await this.sperreNehmen()
    try {
      this.stand = this.lesen()
      this.absturzBegleichen()
      this.bisher = this.stand.laeufe.reduce((summe, lauf) => summe + belegt(lauf), 0)
      this.frei = this.grenze - this.bisher
      if (this.frei <= this.mindestens) {
        const offen = this.stand.laeufe.filter(lauf => !lauf.ende)
        throw new Abbruch('budget', `Sprachbudget dieses PCs aufgebraucht: ${this.bisher.toFixed(0)} s von ${this.grenze} s über ${this.stand.laeufe.length} Läufe belegt${offen.length
          ? `, davon ${offen.map(belegt).reduce((a, b) => a + b, 0).toFixed(0)} s als Reservierung von ${offen.length} Lauf ohne regulären Abschluss (seit ${offen.map(lauf => lauf.beginn).join(', ')}); ein Mensch prüft und gibt sie frei`
          : ''}`)
      }
      const jetzt = this.jetzt().toISOString()
      this.eintrag = { beginn: jetzt, ende: null, reserviert: this.frei, sekunden: 0, abbruch: null, pid: process.pid, kinder: [], offen: 0, lebt: jetzt }
      this.stand.laeufe.push(this.eintrag)
      this.schreiben()
    } catch (fehler) {
      this.eintrag = null
      await this.sperreFreigeben()
      throw fehler
    }
    return this.frei
  }

  // Runs with the lock held, so no run of these entries is alive any more.
  absturzBegleichen() {
    const jetzt = this.jetzt()
    let geaendert = false
    for (const lauf of this.stand.laeufe) {
      if (lauf.ende || !Array.isArray(lauf.kinder)) continue
      const lebend = lauf.kinder.filter(prozessLebt)
      if (lebend.length) {
        throw new Abbruch('sperre', `Ein Prozess des abgebrochenen Laufs von ${lauf.beginn} läuft noch (PID ${lebend.join(', ')}); bitte prüfen und beenden`)
      }
      lauf.sekunden = nachAbsturz(lauf, jetzt.getTime())
      lauf.ende = jetzt.toISOString()
      lauf.abbruch = lauf.abbruch ?? 'absturz'
      geaendert = true
    }
    if (geaendert) this.schreiben()
  }

  // Every own process that can carry a voice connection, written before it can carry one.
  kind(pid) {
    if (!this.eintrag || !Number.isSafeInteger(pid) || pid <= 0 || this.eintrag.kinder.includes(pid)) return
    this.eintrag.kinder.push(pid)
    this.schreiben()
  }

  // The recorded processes still alive after waiting up to `ms` for them to end.
  async kinderAbwarten(ms = 0) {
    const bis = performance.now() + ms
    let lebend = this.eintrag?.kinder.filter(prozessLebt) ?? []
    while (lebend.length && performance.now() < bis) {
      await warte(100)
      lebend = lebend.filter(prozessLebt)
    }
    return lebend
  }

  lesen() {
    let text
    try { text = readFileSync(this.datei, 'utf8') } catch (fehler) {
      if (fehler.code === 'ENOENT') return { version: 2, grenze: this.grenze, laeufe: [] }
      throw new Abbruch('budget', `Sprachbudget-Datei nicht lesbar (${fehler.code ?? 'Fehler'})`)
    }
    let stand
    try { stand = JSON.parse(text) } catch { stand = null }
    const zahl = wert => Number.isFinite(wert) && wert >= 0
    const pid = wert => Number.isSafeInteger(wert) && wert > 0
    const gueltig = stand && Array.isArray(stand.laeufe)
      && stand.laeufe.every(lauf => zahl(lauf?.sekunden) && (lauf.reserviert === undefined || zahl(lauf.reserviert))
        && (lauf.kinder === undefined || (Array.isArray(lauf.kinder) && lauf.kinder.every(pid)))
        && (lauf.offen === undefined || (Number.isInteger(lauf.offen) && lauf.offen >= 0)))
    if (!gueltig) throw new Abbruch('budget', 'Sprachbudget-Datei unlesbar; sie bleibt unverändert, kein echter Lauf')
    return stand
  }

  // The heartbeat: the run's voice seconds so far (never less than already booked), its open
  // connections and the time.
  buchen(sekunden, offen = this.eintrag?.offen ?? 0) {
    if (!this.eintrag || !Number.isFinite(sekunden)) return
    this.eintrag.sekunden = Math.max(this.eintrag.sekunden, Math.ceil(Math.max(sekunden, 0)))
    if (Number.isInteger(offen) && offen >= 0) this.eintrag.offen = offen
    this.eintrag.lebt = this.jetzt().toISOString()
    this.schreiben()
  }

  // The end of a run whose processes may still live: the heartbeat stays, the entry stays open for
  // the next run to settle, and only the lock is given back.
  async offenLassen({ sekunden, offen } = {}) {
    if (!this.eintrag) return
    try { if (sekunden !== undefined) this.buchen(sekunden, offen) } finally {
      this.gebucht = this.eintrag.sekunden
      this.eintrag = null
      await this.sperreFreigeben()
    }
  }

  // The regular end in a last resort before process.exit, without waiting: the process ends right
  // after, and with it the lock.
  sofortSchliessen({ sekunden, abbruch } = {}) {
    if (!this.eintrag) return
    this.buchen(sekunden, 0)
    this.eintrag.ende = this.jetzt().toISOString()
    this.eintrag.abbruch = abbruch?.art ?? 'notausgang'
    this.schreiben()
    this.gebucht = this.eintrag.sekunden
    this.eintrag = null
  }

  // The regular end: the real seconds count, the rest of the reservation is free again.
  async schliessen({ sekunden, abbruch } = {}) {
    if (!this.eintrag) return
    try {
      if (sekunden !== undefined) this.buchen(sekunden, 0)
      this.eintrag.ende = this.jetzt().toISOString()
      this.eintrag.abbruch = abbruch?.art ?? null
      this.schreiben()
    } finally {
      this.gebucht = this.eintrag.sekunden
      this.eintrag = null
      await this.sperreFreigeben()
    }
  }

  // Seconds of this PC including this run's booked ones, also after schliessen().
  verbraucht() { return this.bisher + (this.eintrag?.sekunden ?? this.gebucht ?? 0) }

  schreiben() {
    const neu = `${this.datei}.${process.pid}.neu`
    writeFileSync(neu, `${JSON.stringify({ ...this.stand, version: 2, grenze: this.grenze }, null, 2)}\n`)
    renameSync(neu, this.datei)
  }

  async sperreNehmen() {
    if (process.platform === 'win32') {
      const server = createServer(socket => socket.destroy())
      await new Promise((resolve, reject) => {
        server.once('error', fehler => reject(new Abbruch('sperre', fehler.code === 'EADDRINUSE'
          ? 'Auf diesem PC läuft schon ein Sprachlauf'
          : `Sperre des Sprachbudgets nicht anlegbar (${fehler.code ?? 'Fehler'})`)))
        server.listen(sperrName(this.datei), resolve)
      })
      server.unref()
      this.sperre = () => new Promise(resolve => server.close(() => resolve()))
      return
    }
    try { writeFileSync(this.sperrDatei, String(process.pid), { flag: 'wx' }) } catch (fehler) {
      throw new Abbruch('sperre', fehler.code === 'EEXIST'
        ? 'Auf diesem PC läuft schon ein Sprachlauf, oder ein abgebrochener ließ seine Sperrdatei liegen'
        : `Sperre des Sprachbudgets nicht anlegbar (${fehler.code ?? 'Fehler'})`)
    }
    this.sperre = async () => { try { unlinkSync(this.sperrDatei) } catch {} }
  }

  async sperreFreigeben() {
    const freigeben = this.sperre
    this.sperre = null
    await freigeben?.()
  }
}

export class Lauf {
  constructor({
    modus, konto = null, budgetGrenze = konto ? konto.frei : SPRACHBUDGET_S, nachlauf, mindestens, gesamtLimit = GESAMTLIMIT_S, ausgabe,
    kinderFrist = 5000,
  } = {}) {
    this.modus = modus
    this.kinderFrist = kinderFrist
    this.konto = konto
    this.start = performance.now()
    this.startZeit = new Date()
    this.budget = new Budget(budgetGrenze, { nachlauf, mindestens })
    this.gesamtLimit = gesamtLimit
    this.pids = []
    this.schritte = []
    this.bruecken = new Set()
    this.vorStopp = []
    this.aufraeumen = []
    this.gesicherteVerbindungen = new Set()
    this.gesicherteMs = 0
    this.abbruch = null
    this.controller = new AbortController()
    this.ausgabe = ausgabe ?? (text => process.stdout.write(`${text}\n`))
    // A new connection is in the account before its start request goes out.
    this.budget.beiBeginn = () => this.buchen(true)
  }

  zeit() { return performance.now() - this.start }

  // The heartbeat into the PC account; a failed write ends the run.
  buchen(pflicht = false) {
    if (!this.konto) return
    try {
      this.konto.buchen(Math.max(this.budget.verbraucht(), this.gesicherteMs / 1000),
        Math.max(this.budget.offen.size, this.gesicherteVerbindungen.size))
    } catch (fehler) {
      const abbruch = new Abbruch('budget', `Sprachbudget nicht schreibbar (${fehler.code ?? 'Fehler'})`)
      this.abbrechen(abbruch)
      if (pflicht) throw abbruch
    }
  }

  uhrzeit(datum = new Date()) { return datum.toLocaleTimeString('de-DE', { hour12: false }) }

  starteUhren() {
    let gebucht = 0
    this.wache = setInterval(() => {
      const verbraucht = this.budget.verbraucht()
      if (this.konto && performance.now() - gebucht >= 1000) {
        gebucht = performance.now()
        this.buchen()
      }
      // With connections open, the stop comes while their wind-down still fits.
      if (verbraucht >= this.budget.grenze || (this.budget.offen.size && this.budget.rest() <= 0)) {
        this.abbrechen(new Abbruch('budget', this.konto
          ? `Sprachbudget dieses PCs erreicht (${SPRACHBUDGET_S} s über alle Läufe)`
          : `Sprachbudget von ${this.budget.grenze} s erreicht`))
      }
    }, 200)
    this.limit = setTimeout(() => {
      this.abbrechen(new Abbruch('zeit', `Gesamtlimit von ${this.gesamtLimit} s erreicht`))
    }, Math.max(0, this.gesamtLimit * 1000 - this.zeit()))
    // The watches never keep the process alive on their own; the run awaits its own work.
    this.wache.unref?.()
    this.limit.unref?.()
  }

  stoppeUhren() {
    clearInterval(this.wache)
    clearTimeout(this.limit)
  }

  schritt(ok, text) {
    this.schritte.push({ t: this.zeit(), ok, text })
    const marke = ok === true ? 'ok    ' : ok === false ? 'FEHLER' : 'info  '
    this.ausgabe(`[${this.uhrzeit()}] ${marke} ${text}`)
  }

  // Every own process; those that can carry a voice connection (app-server, its codex.exe, the
  // browser) also go into the PC account, before they can carry one.
  pid(pid, name, art) {
    if (!pid) return
    this.pids.push({ pid, name, art, seit: this.uhrzeit() })
    if (this.konto && !['hilfsprozess', 'powershell'].includes(art)) {
      try { this.konto.kind(pid) } catch (fehler) {
        this.abbrechen(new Abbruch('budget', `Sprachbudget nicht schreibbar (${fehler.code ?? 'Fehler'})`))
      }
    }
  }

  // Ends the run: every bridge refuses new starts at once, then local media first
  // (vorStopp), then every own app-server. Only own PIDs.
  abbrechen(fehler) {
    if (this.abbruch) return
    this.abbruch = fehler
    for (const bruecke of this.bruecken) bruecke.sperren(fehler)
    this.schritt(false, `Abbruch (${fehler.art ?? 'fehler'}): ${fehler.message}`)
    this.controller.abort(fehler)
    const lokal = Promise.allSettled(this.vorStopp.map(stummschalten => stummschalten()))
    Promise.race([lokal, warte(2000)]).then(() => {
      for (const bruecke of this.bruecken) bruecke.stoppen().catch(() => {})
    })
  }

  rennen(promise) {
    if (this.abbruch) return Promise.reject(this.abbruch)
    const signal = this.controller.signal
    return new Promise((resolve, reject) => {
      const weg = () => reject(this.abbruch)
      signal.addEventListener('abort', weg, { once: true })
      Promise.resolve(promise).then(
        wert => { signal.removeEventListener('abort', weg); resolve(wert) },
        fehler => { signal.removeEventListener('abort', weg); reject(fehler) },
      )
    })
  }

  warte(ms) { return this.rennen(warte(ms)) }

  bruecke(optionen) {
    const bruecke = new Bruecke({
      ...optionen,
      budget: this.budget,
      mitSprachwache: Boolean(this.sprachwache),
      uhr: () => this.zeit(),
      beiAbbruch: fehler => this.abbrechen(fehler),
      beiPid: (pid, name) => this.pid(pid, name, 'app-server'),
    })
    if (this.abbruch) bruecke.sperren(this.abbruch)
    this.bruecken.add(bruecke)
    return bruecke
  }

  async verbindungBeendet(bruecke, browserZu) {
    // The launcher dying says nothing about its native child. Only the server's acknowledgement
    // for this exact thread, along with local media shutdown, releases an individual connection.
    if (!browserZu || !bruecke?.geschlossen || !this.gesicherteVerbindungen.has(bruecke.name)) return
    try {
      const gesichert = await this.sprachwache.ende(bruecke.name)
      this.gesicherteMs = Math.max(this.gesicherteMs, gesichert.ms)
      this.gesicherteVerbindungen.delete(bruecke.name)
      bruecke.sprachEnde()
    } catch (fehler) {
      this.abbrechen(new Abbruch('budget', fehler.message))
    }
  }

  async allesBeenden() {
    await Promise.allSettled(this.vorStopp.map(stummschalten => stummschalten()))
    await Promise.allSettled([...this.bruecken].map(bruecke => bruecke.stoppen()))
    for (const schritt of this.aufraeumen.reverse()) await Promise.resolve().then(schritt).catch(() => {})
    this.aufraeumen = []
    this.stoppeUhren()
    if (!this.konto) return
    try {
      // The real seconds count only once every own process is proven gone; until then
      // each connection still open keeps counting, and an entry with a living process stays open.
      const lebend = await this.konto.kinderAbwarten(this.kinderFrist)
      if (lebend.length) {
        this.abbrechen(new Abbruch('budget', `Sprachbudget: Reservierung bleibt stehen, PID ${lebend.join(', ')} läuft noch.`))
        await this.konto.offenLassen({ sekunden: Math.max(this.budget.verbraucht(), this.gesicherteMs / 1000),
          offen: Math.max(this.budget.offen.size, this.gesicherteVerbindungen.size) })
        return
      }
      // At teardown the job can prove every child is gone, including native PIDs that were never
      // discovered. The watcher counts unresolved connections until that check, even on a crash.
      let gesichert = this.sprachwache ? await this.sprachwache.endeWennAlleKinderWeg() : null
      const bis = performance.now() + this.kinderFrist
      while (gesichert?.offen && !gesichert.baumLeer && performance.now() < bis) {
        await warte(50)
        gesichert = await this.sprachwache.endeWennAlleKinderWeg()
      }
      if (gesichert?.baumLeer === true) {
        this.gesicherteVerbindungen.clear()
        for (const bruecke of this.bruecken) bruecke.sprachEnde()
      }
      if (gesichert?.offen || this.gesicherteVerbindungen.size) {
        this.abbrechen(new Abbruch('budget', 'Das Ende der Sprachverbindungen ist nicht bestätigt. Die Reservierung bleibt stehen.'))
        await this.konto.offenLassen({ sekunden: Math.max(this.budget.verbraucht(), (gesichert?.ms ?? 0) / 1000),
          offen: Math.max(gesichert?.offen ?? 0, this.gesicherteVerbindungen.size) })
        return
      }
      for (const name of [...this.budget.offen.keys()]) this.budget.ende(name)
      await this.konto.schliessen({
        sekunden: Math.max(this.budget.verbraucht(), (gesichert?.ms ?? 0) / 1000), abbruch: this.abbruch,
      })
      await this.sprachwache?.fertig()
    } catch (fehler) {
      this.abbrechen(new Abbruch('budget', `Sprachbudget oder Sprachende nicht bestätigt (${fehler.code ?? 'Fehler'}).`))
    }
  }

  // Last resort before process.exit: the heartbeat, every own app-server tree ended; the account
  // closes with the real seconds only if no own process lives any more, else the next run settles it.
  notausgang() {
    for (const bruecke of this.bruecken) bruecke.sperren(new Abbruch('notausgang', 'Notausgang'))
    try { this.buchen() } catch {}
    for (const bruecke of this.bruecken) beendeBaum(bruecke.kind, bruecke.env?.CODEX_HOME)
    try {
      if (!this.sprachwache && this.konto?.eintrag && !this.konto.eintrag.kinder.some(prozessLebt)) {
        this.konto.sofortSchliessen({ sekunden: this.budget.verbraucht(), abbruch: this.abbruch })
      }
    } catch {}
  }
}

// ---------------------------------------------------------------------------------------------
// The bridge

const ZEITEN = { anfrage: 30000, threadStart: 60000, sprachStart: 45000, stopp: 5000, frist: 3000, geschlossen: 2000 }

export class Bruecke {
  constructor({ name, befehl, argumente, env, cwd, testordner, zeiten = {}, budget, uhr, beiAbbruch, beiPid, mitSprachwache = false }) {
    Object.assign(this, { name, befehl, argumente, env, cwd, testordner })
    this.zeiten = { ...ZEITEN, ...zeiten }
    this.budget = budget ?? new Budget()
    this.mitSprachwache = mitSprachwache
    this.uhr = uhr ?? (() => performance.now())
    this.beiAbbruch = beiAbbruch ?? (() => {})
    this.beiPid = beiPid ?? (() => {})
    this.ereignisse = new EventEmitter()
    this.naechsteId = 1
    this.offen = new Map()
    this.verlauf = []
    this.zaehler = { fremd: 0, unlesbar: 0, stderr: 0, serverAnfragen: 0 }
    this.serverAnfragen = []
    this.hinweise = []
    this.threadId = null
    this.bereit = false
    this.sprachAktiv = false
    this.aktiverTurn = null
    this.sdpWartende = null
    this.geschlossen = null
    this.erzwungen = false
    this.gestoppt = null
    this.gesperrt = null
  }

  // After an abort nothing of this bridge starts any more, not even a start already on its way.
  sperren(fehler) { this.gesperrt ??= fehler }

  starten() {
    if (this.gesperrt) throw new Abbruch('protokoll', `App-Server ${this.name} startet nach dem Abbruch nicht mehr`)
    this.kind = spawn(this.befehl, this.argumente, {
      env: this.env, cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    this.pid = this.kind.pid
    this.beendet = new Promise(resolve => {
      this.kind.once('exit', (code, signal) => {
        this.ende = { code, signal }
        this.allesVerwerfen(new Abbruch('prozess', `App-Server ${this.name} beendet`))
        if (!this.mitSprachwache) this.sprachEnde()
        resolve()
      })
    })
    this.ausgelesen = new Promise(resolve => this.kind.once('close', resolve))
    this.kind.once('error', fehler => {
      this.startfehler = fehler
      this.allesVerwerfen(new Abbruch('prozess', `App-Server ${this.name} startet nicht (${fehler.code ?? 'Fehler'})`))
    })
    this.kind.stdin.on('error', () => {})
    createInterface({ input: this.kind.stdout }).on('line', zeile => this.zeile(zeile))
    createInterface({ input: this.kind.stderr }).on('line', zeile => {
      this.zaehler.stderr++
      if (stderrKontingent(zeile)) this.beiAbbruch(new Abbruch('kontingent', `Kontingent- oder 429-Meldung des App-Servers ${this.name} (stderr)`))
    })
    if (!this.pid) throw new Abbruch('prozess', `App-Server ${this.name} startet nicht`)
    this.beiPid(this.pid, this.name)
    return this.pid
  }

  laeuft() {
    return Boolean(this.kind) && this.kind.exitCode === null && this.kind.signalCode === null && !this.startfehler
  }

  senden(nachricht) {
    if (!this.laeuft()) throw new Abbruch('prozess', `App-Server ${this.name} läuft nicht`)
    this.kind.stdin.write(`${JSON.stringify(nachricht)}\n`)
  }

  melden(method, params) {
    this.verlauf.push({ t: this.uhr(), richtung: '>', method })
    this.senden(params === undefined ? { method } : { method, params })
  }

  anfrage(method, params, { zeit, beiAntwort } = {}) {
    const id = this.naechsteId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.offen.delete(id)
        reject(new Abbruch('zeitueberschreitung', `keine Antwort auf ${method} nach ${Math.round((zeit ?? this.zeiten.anfrage) / 1000)} s`))
      }, zeit ?? this.zeiten.anfrage)
      this.offen.set(id, { method, resolve, reject, timer, beiAntwort })
      try {
        this.verlauf.push({ t: this.uhr(), richtung: '>', method, id })
        this.senden({ id, method, params })
      } catch (fehler) {
        clearTimeout(timer)
        this.offen.delete(id)
        reject(fehler)
      }
    })
  }

  allesVerwerfen(fehler) {
    for (const [id, offen] of this.offen) {
      clearTimeout(offen.timer)
      offen.reject(fehler)
      this.offen.delete(id)
    }
    this.sdpWartende?.reject(fehler)
  }

  zeile(text) {
    if (!text.trim()) return
    let nachricht
    try { nachricht = JSON.parse(text) } catch { this.zaehler.unlesbar++; return }
    const { id, method } = nachricht
    if (id !== undefined && id !== null && method === undefined) return this.antwort(nachricht)
    if (id !== undefined && id !== null && method) {
      // A request from the server (approval or similar). The probe offers none of them.
      this.zaehler.serverAnfragen++
      this.serverAnfragen.push(method)
      try { this.senden({ id, error: { code: -32601, message: 'not offered by hallosaurus_pruefung' } }) } catch {}
      return
    }
    if (method) this.meldung(method, nachricht.params ?? {})
  }

  antwort({ id, result, error }) {
    const offen = this.offen.get(id)
    if (!offen) {
      // An answer after its request timed out or the bridge stopped: a quota or sign-in sign in it
      // still ends the run and is reported.
      const art = error ? fehlerArt(error) : null
      if (art) this.beiAbbruch(new Abbruch(art, `verspätete Antwort an ${this.name}: ${kurz(error.message ?? 'Fehler', 300)}${typeof error.code === 'number' ? ` (Code ${error.code})` : ''}`))
      return
    }
    this.offen.delete(id)
    clearTimeout(offen.timer)
    this.verlauf.push({ t: this.uhr(), richtung: '<', method: offen.method, id, fehler: Boolean(error) })
    if (error) {
      const text = `${offen.method}: ${kurz(error.message ?? 'Fehler', 300)}${typeof error.code === 'number' ? ` (Code ${error.code})` : ''}`
      // Code, data and text: a bare 429 or a codexErrorInfo without any telling text still counts.
      const art = fehlerArt(error)
      const fehler = new Abbruch(art ?? 'rpc', text)
      fehler.code = error.code
      if (art) this.beiAbbruch(fehler)
      return offen.reject(fehler)
    }
    // Runs before any later line is handled, so thread events right after the answer are not lost.
    try { offen.beiAntwort?.(result ?? {}) } catch {}
    offen.resolve(result ?? {})
  }

  meldung(method, params) {
    const t = this.uhr()
    if (method === 'windows/worldWritableWarning') {
      if (betrifftOrdner(params, this.testordner)) {
        this.warnungTestordner = true
        this.beiAbbruch(new Abbruch('sandbox-warnung', 'windows/worldWritableWarning für den Testordner'))
      } else {
        this.hinweise.push('windows/worldWritableWarning für andere Ordner')
      }
      return
    }
    if (method === 'account/rateLimits/updated' && kontingentErschoepft(params)) {
      this.beiAbbruch(new Abbruch('kontingent', 'Kontingent erschöpft (account/rateLimits/updated)'))
      return
    }
    if (method === 'account/updated' && typeof params.authMode === 'string' && !/chatgpt/i.test(params.authMode)) {
      this.beiAbbruch(new Abbruch('anmeldung', `Anmeldung wechselte auf ${kurz(params.authMode, 40)}`))
      return
    }
    // Every notification that carries an error, also one of another thread on the same account:
    // a quota or sign-in sign in a field, a code or an HTTP status ends the run.
    const fehlerTeil = method === 'turn/completed' ? params.turn?.error
      : /error|failed|closed/i.test(method) || params.error || params.codexErrorInfo ? params : null
    const fehlerText = kurz(fehlerTeil?.message ?? fehlerTeil?.error?.message ?? fehlerTeil?.reason ?? '', 300)
    const art = fehlerTeil ? fehlerArt(fehlerTeil) : null
    if (art) this.beiAbbruch(new Abbruch(art, `${method}: ${fehlerText || 'Kontingent- oder Anmeldefehler'}`))
    const threadId = params.threadId ?? params.thread_id
    if (threadId !== undefined && threadId !== this.threadId) {
      this.zaehler.fremd++
      return
    }
    if (method === 'thread/realtime/sdp') {
      if (this.sdpWartende && typeof params.sdp === 'string') this.sdpWartende.resolve(params.sdp)
    } else if (method === 'thread/realtime/error') {
      this.sdpWartende?.reject(new Abbruch(art ?? 'transport', `${method}: ${fehlerText}`))
    } else if (method === 'thread/realtime/closed') {
      if (!this.threadId || threadId !== this.threadId || !this.sprachAktiv) return
      this.geschlossen = { t, grund: params.reason ?? null }
      if (!this.mitSprachwache) this.sprachEnde()
    } else if (method === 'turn/started') {
      this.aktiverTurn = params.turn?.id ?? this.aktiverTurn
    } else if (method === 'turn/completed') {
      if (params.turn?.id === this.aktiverTurn) this.aktiverTurn = null
    }
    this.ereignisse.emit('meldung', { method, params, t })
  }

  // A list without data, or one that does not end within 20 pages, is no proof of "no tools": it
  // counts as unsafe, as in codex.rs.
  async mcpListe(threadId = null) {
    const namen = []
    let cursor = null
    for (let seite = 0; seite < 20; seite++) {
      const ergebnis = await this.anfrage('mcpServerStatus/list', { ...(threadId ? { threadId } : {}), ...(cursor ? { cursor } : {}) })
      if (!Array.isArray(ergebnis?.data)) throw new Abbruch('mcp', 'mcpServerStatus/list ohne Liste der MCP-Server; unsicher')
      for (const eintrag of ergebnis.data) namen.push(String(eintrag?.name ?? eintrag?.id ?? 'ohne Namen'))
      cursor = ergebnis.nextCursor
      if (cursor != null && typeof cursor !== 'string') throw new Abbruch('mcp', 'mcpServerStatus/list mit ungültigem nextCursor; unsicher')
      if (!cursor) return namen
    }
    throw new Abbruch('mcp', 'mcpServerStatus/list endet nicht nach 20 Seiten; unsicher')
  }

  // initialize → initialized → account/read → mcpServerStatus/list → listVoices → thread/start →
  // config/read → mcpServerStatus/list with the checks of codex.rs. Any failure
  // closes the child; thread/realtime/start never follows.
  async einrichten({ cwd, stimme }) {
    try {
      await this.anfrage('initialize', { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true } })
      this.melden('initialized')
      const konto = await this.anfrage('account/read', { refreshToken: false })
      const typ = konto?.account?.type ?? null
      if (typ !== 'chatgpt') {
        throw new Abbruch('anmeldung', typ ? `Konto ist ${kurz(typ, 30)}, nicht chatgpt` : 'Codex ist nicht angemeldet')
      }
      const mcp = await this.mcpListe()
      if (mcp.length) throw new Abbruch('mcp', `aktive MCP-Server: ${mcp.map(name => kurz(name, 60)).join(', ')}`)
      const stimmen = await this.anfrage('thread/realtime/listVoices', {})
      const v3 = stimmen?.voices?.v3
      if (!Array.isArray(v3) || !v3.includes(stimme)) throw new Abbruch('stimme', `Stimme ${stimme} fehlt in voices.v3`)
      const thread = await this.anfrage('thread/start', {
        cwd, modelProvider: 'openai', sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true,
      }, { zeit: this.zeiten.threadStart, beiAntwort: ergebnis => { this.threadId = ergebnis?.thread?.id ?? null } })
      const fehler = threadPruefen(thread, cwd)
      if (fehler.length) throw new Abbruch('thread', `thread/start: ${fehler.join('; ')}`)
      // What really holds for this thread, as in codex.rs: the effective
      // config, the tools after the start and no warning about the test folder.
      const wirksam = await this.anfrage('config/read', { cwd })
      const abweichungen = wirksamPruefen(wirksam?.config)
      if (abweichungen.length) throw new Abbruch('konfiguration', `config/read: ${abweichungen.join('; ')}`)
      // As this very thread sees them, project layers of its folder included.
      const spaeter = await this.mcpListe(this.threadId)
      if (spaeter.length) throw new Abbruch('mcp', `aktive MCP-Server nach thread/start: ${spaeter.map(name => kurz(name, 60)).join(', ')}`)
      if (this.warnungTestordner) throw new Abbruch('sandbox-warnung', 'windows/worldWritableWarning für den Testordner')
      this.bereit = true
      return { threadId: this.threadId }
    } catch (fehler) {
      this.bereit = false
      await this.schliessen()
      throw fehler
    }
  }

  // thread/realtime/start with the page's SDP offer; resolves with the answer of the same thread.
  async sprachStarten({ sdp, stimme, prompt, startAnweisung }) {
    if (!this.bereit || !this.threadId) throw new Abbruch('protokoll', 'Startprüfungen nicht bestanden, kein thread/realtime/start')
    if (this.gesperrt || this.gestoppt) throw new Abbruch('protokoll', 'Nach einem Abbruch oder Stopp startet keine Sprache mehr')
    if (this.sprachAktiv) throw new Abbruch('protokoll', 'Sprache läuft schon')
    // The budget is taken before the start: this connection's wind-down and a minimum of speech
    // must fit next to every open one, or no thread/realtime/start is sent.
    if (!this.budget.reichtFuer(1)) throw new Abbruch('budget', 'Das Sprachbudget reicht für keine weitere Verbindung')
    this.budget.beginn(this.name)
    let timer
    const antwort = new Promise((resolve, reject) => {
      this.sdpWartende = { resolve, reject }
      timer = setTimeout(() => reject(new Abbruch('transport', 'keine SDP-Antwort von Codex')), this.zeiten.sprachStart)
    })
    this.sprachAktiv = true
    const start = this.anfrage('thread/realtime/start', {
      threadId: this.threadId,
      version: 'v3',
      outputModality: 'audio',
      voice: stimme,
      transport: { type: 'webrtc', sdp },
      includeStartupContext: false,
      clientManagedHandoffs: true,
      prompt,
      realtimeStartInstructions: startAnweisung,
      initialItems: [],
    }, { zeit: this.zeiten.sprachStart })
    try {
      const [sdpAntwort] = await Promise.all([antwort, start])
      return sdpAntwort
    } catch (fehler) {
      throw fehler instanceof Abbruch ? fehler : new Abbruch('transport', fehler.message)
    } finally {
      clearTimeout(timer)
      this.sdpWartende = null
    }
  }

  sprachEnde() {
    if (!this.sprachAktiv) return
    this.sprachAktiv = false
    this.budget.ende(this.name)
  }

  // thread/realtime/stop, turn/interrupt for a running turn, then stdin closed and the own PID ended
  // after the grace period.
  stoppen() {
    if (this.gestoppt) return this.gestoppt
    this.gestoppt = (async () => {
      if (!this.kind) return
      if (this.threadId && this.sprachAktiv && this.laeuft()) {
        try {
          await this.anfrage('thread/realtime/stop', { threadId: this.threadId }, { zeit: this.zeiten.stopp })
          const bis = this.uhr() + this.zeiten.geschlossen
          while (!this.geschlossen && this.uhr() < bis && this.laeuft()) await warte(50)
        } catch {
          this.hinweise.push('thread/realtime/stop ohne Antwort')
        }
      }
      if (this.threadId && this.aktiverTurn && this.laeuft()) {
        try { await this.anfrage('turn/interrupt', { threadId: this.threadId, turnId: this.aktiverTurn }, { zeit: this.zeiten.stopp }) }
        catch { this.hinweise.push('turn/interrupt ohne Antwort') }
      }
      await this.schliessen()
    })()
    return this.gestoppt
  }

  async schliessen() {
    if (!this.kind) return
    try { this.kind.stdin.end() } catch {}
    const weg = await Promise.race([this.beendet.then(() => true), warte(this.zeiten.frist).then(() => false)])
    if (!weg && beendeBaum(this.kind, this.env?.CODEX_HOME)) {
      this.erzwungen = true
      await Promise.race([this.beendet, warte(5000)])
    }
    // In the dry run this process is the entire stand-in. The real run requires stronger proof.
    if (!this.mitSprachwache && !this.laeuft()) this.sprachEnde()
    // 'exit' may precede the last stdout/stderr line. A closing report must include its quota errors.
    const ausgelesen = await Promise.race([this.ausgelesen.then(() => true), warte(this.zeiten.frist).then(() => false)])
    if (!ausgelesen) this.beiAbbruch(new Abbruch('prozess', `Die Ausgabe von ${this.name} wurde beim Schließen nicht vollständig gelesen.`))
    this.allesVerwerfen(new Abbruch('prozess', `App-Server ${this.name} geschlossen`))
  }

  hartBeenden() { beendeBaum(this.kind, this.env?.CODEX_HOME) }

  methoden(richtung = '>') {
    return this.verlauf.filter(eintrag => eintrag.richtung === richtung).map(eintrag => eintrag.method)
  }
}
