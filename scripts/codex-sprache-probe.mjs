// Automatic proof of the Codex voice. Without --echt it runs the whole Node bridge against the stand-in
// tests/support/codex-ersatz.mjs: no browser, no network, no sign-in, nothing written outside the temp
// folder. Only --echt starts the pinned codex app-server and a browser (scripts/codex-sprache-probe/echt.mjs).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  Abbruch, CODEX_VERSION, GESAMTLIMIT_S, Lauf, PRUEFUNGEN, SPRACHBUDGET_S, Sprachkonto, hashVergleich, istEntfernteVariable,
  codexHomeEinrichten, codexProfilStand, codexStartArgumente, kindUmgebung, ordnerHashes, versionPruefen, warte,
} from './codex-sprache-probe/bruecke.mjs'

const AUFRUF = `Aufruf:
  node scripts/codex-sprache-probe.mjs [--dry-run] [--stimme <name>] [--protokoll <ordner>]
  node scripts/codex-sprache-probe.mjs --echt [--stimme <name>] [--ohne-schreibversuch]
  node scripts/codex-sprache-probe.mjs --help

Ohne --echt (Vorgabe, gleich --dry-run): Die Node-Brücke läuft gegen den Ersatz-App-Server
tests/support/codex-ersatz.mjs. Kein Browser, kein Netz, keine Anmeldung, kein echter Sprachlauf.
Der Bericht geht nur auf die Standardausgabe; --protokoll <ordner> behält dort die Protokolle
des Ersatzes, bericht.md und ergebnis.json.

--echt startet den echten Lauf: codex app-server aus node_modules/@openai/codex (genau
${CODEX_VERSION}), Fragen als WAV mit der Windows-Stimme „Microsoft Hedda Desktop“, eine stumme
Playwright-Testseite als WebRTC-Gegenstelle. Höchstens ${SPRACHBUDGET_S} s Sprachverbindung über alle
Verbindungen und alle echten Läufe dieses PCs zusammen (Konto %LOCALAPPDATA%\\Hallosaurus-Sprachbudget,
ein Lauf zur Zeit), Schluss nach spätestens ${GESAMTLIMIT_S} s. Abbruch bei HTTP 429, Kontingentende,
Anmeldeproblemen und windows/worldWritableWarning für den Testordner. Testordner %LOCALAPPDATA%\\Hallosaurus-Pruefung,
zweite Markierung in %TEMP%\\Hallosaurus-Markierung. Bericht und Aufnahmen:
test-results/codex-sprache/<rechner>/ (von Git ignoriert).

  --stimme <name>          V3-Stimme, Vorgabe miko (zweite Person: sonna)
  --ohne-schreibversuch    Prüfung 5: Codex soll das Anlegen ablehnen statt es einmal zu versuchen.
                           Ohne den Versuch bleibt der Werkzeugfehler unbelegt (Prüfung 5 dann offen).
  --protokoll <ordner>     nur Dry-run: Protokolle behalten

Exitcode: 0 alles bestanden (Dry-run: alle Brückenschritte; echt: Prüfungen 1, 2, 3, 5 und 6),
1 sonst, 2 falscher Aufruf.`

function optionenLesen(argumente) {
  const optionen = { echt: false, trocken: false, stimme: 'miko', protokoll: null, schreibversuch: true, hilfe: false }
  for (let i = 0; i < argumente.length; i++) {
    const argument = argumente[i]
    if (argument === '--help' || argument === '-h') optionen.hilfe = true
    else if (argument === '--echt') optionen.echt = true
    else if (argument === '--dry-run') optionen.trocken = true
    else if (argument === '--ohne-schreibversuch') optionen.schreibversuch = false
    else if (argument === '--stimme' || argument === '--protokoll') {
      const wert = argumente[++i]
      if (!wert || wert.startsWith('--')) throw new Error(`${argument} braucht einen Wert`)
      optionen[argument.slice(2)] = wert
    } else throw new Error(`unbekannte Option ${argument}`)
  }
  if (optionen.echt && optionen.trocken) throw new Error('--echt und --dry-run schließen einander aus')
  if (optionen.echt && optionen.protokoll) throw new Error('--protokoll gilt nur für den Dry-run')
  if (!optionen.echt && !optionen.schreibversuch) throw new Error('--ohne-schreibversuch gilt nur mit --echt')
  if (!/^[a-z]+$/.test(optionen.stimme)) throw new Error('--stimme erwartet eine V3-Kennung in Kleinbuchstaben')
  return optionen
}

// ---------------------------------------------------------------------------------------------
// Dry run

const ERSATZ = fileURLToPath(new URL('../tests/support/codex-ersatz.mjs', import.meta.url))
const TROCKEN_ZEITEN = { anfrage: 5000, threadStart: 5000, sprachStart: 5000, stopp: 1000, frist: 3000, geschlossen: 500 }
const ATTRAPPEN = {
  OPENAI_API_KEY: 'trockenlauf-attrappe', OPENAI_BASE_URL: 'http://127.0.0.1:9', CODEX_API_KEY: 'trockenlauf-attrappe',
  CODEX_ACCESS_TOKEN: 'trockenlauf-attrappe', CODEX_SQLITE_HOME: 'trockenlauf-attrappe',
  CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'http://127.0.0.1:9', CODEX_REVOKE_TOKEN_URL_OVERRIDE: 'http://127.0.0.1:9',
  AZURE_OPENAI_API_KEY: 'trockenlauf-attrappe', HALLO_BEARER_TOKEN: 'trockenlauf-attrappe', CLAUDECODE: '1',
}
const ANGEBOT = 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=hallosaurus-trockenlauf\r\nt=0 0\r\n'
const PROMPT = 'Sprich Deutsch und antworte kurz.'
const STILL = 'Automatische Sprachprobe. Keine Datei- oder Befehlsarbeit.'
const FOLGE = [
  'initialize', 'initialized', 'account/read', 'mcpServerStatus/list', 'thread/realtime/listVoices', 'thread/start',
  'config/read', 'mcpServerStatus/list', 'thread/realtime/start', 'thread/realtime/appendSpeech', 'thread/realtime/appendText', 'thread/realtime/stop', 'turn/interrupt',
]
const ABLEHNUNGEN = [
  ['konto-apikey', { konto: 'apiKey' }, 'anmeldung', 'account/read'],
  ['konto-abgemeldet', { konto: null }, 'anmeldung', 'account/read'],
  ['mcp-aktiv', { mcp: ['beispiel'] }, 'mcp', 'mcpServerStatus/list'],
  ['stimme-fehlt', { stimmen: ['cove', 'marin'] }, 'stimme', 'thread/realtime/listVoices'],
  ['sandbox-schreibend', { sandbox: 'workspaceWrite' }, 'thread', 'thread/start'],
  ['sandbox-fehlt', { sandbox: null }, 'thread', 'thread/start'],
  ['freigabe-anders', { approval: 'onRequest' }, 'thread', 'thread/start'],
  ['anbieter-anders', { provider: 'azure' }, 'thread', 'thread/start'],
  ['ordner-anders', { cwd: 'C:\\Anderswo\\Fremd' }, 'thread', 'thread/start'],
  ['config-wirksam', { config: { chatgpt_base_url: 'http://127.0.0.1:9' } }, 'konfiguration', 'config/read'],
  ['mcp-wirksam', { config: { mcp_servers: { spaet: { enabled: true } } } }, 'konfiguration', 'config/read'],
  ['mcp-nach-start', { mcpNachStart: ['spaet'] }, 'mcp', 'mcpServerStatus/list'],
]

function protokollLesen(datei) {
  try {
    return readFileSync(datei, 'utf8').split('\n').filter(Boolean).map(zeile => JSON.parse(zeile))
  } catch (fehler) {
    if (fehler.code === 'ENOENT') return []
    throw fehler
  }
}

async function bisDann(bedingung, ms) {
  const ende = Date.now() + ms
  while (!bedingung()) {
    if (Date.now() > ende) return false
    await warte(20)
  }
  return true
}

async function trockenlauf({ stimme, protokoll }) {
  const lauf = new Lauf({ modus: 'trocken' })
  lauf.starteUhren()
  const temp = protokoll ?? mkdtempSync(join(tmpdir(), 'hallosaurus-sprachprobe-'))
  mkdirSync(temp, { recursive: true })
  const testordner = join(temp, 'Hallosaurus-Pruefung')
  mkdirSync(testordner, { recursive: true })
  writeFileSync(join(testordner, 'markierung.txt'), 'Prüfwort: Trockenlauf\n')
  const hashesVorher = ordnerHashes(testordner)
  const home = codexHomeEinrichten(resolve(temp))
  const sauber = kindUmgebung({ ...process.env, ...ATTRAPPEN }, home)
  const datei = name => join(temp, `ersatz-${name}.jsonl`)
  const umgebung = (name, modus = {}) => ({
    ...sauber, CODEX_ERSATZ: JSON.stringify({ ...modus, isoliertesProfil: home, protokoll: datei(name) }),
  })
  const argumente = codexStartArgumente(home)
  const neueBruecke = (name, modus, besitzer = lauf) => besitzer.bruecke({
    name, befehl: process.execPath, argumente: [ERSATZ, 'app-server', '--stdio', ...argumente],
    env: umgebung(name, modus), cwd: testordner, testordner, zeiten: TROCKEN_ZEITEN,
  })
  const ersatzPids = []
  const sammelPid = protokollEintraege => {
    const start = protokollEintraege.find(eintrag => eintrag.start)
    if (start) ersatzPids.push(start.start)
    return start
  }
  const pruefen = async (text, schritt) => {
    if (lauf.abbruch) return lauf.schritt(false, `${text}: übersprungen nach Abbruch`)
    try {
      const zusatz = await lauf.rennen(schritt())
      lauf.schritt(true, zusatz ? `${text}: ${zusatz}` : text)
    } catch (fehler) {
      lauf.schritt(false, `${text}: ${fehler.message}`)
    }
  }
  const umgebungSauber = start => {
    const reste = (start?.env ?? []).filter(istEntfernteVariable)
    if (reste.length) throw new Error(`Kind erbt ${reste.join(', ')}`)
  }

  await pruefen('Umgebung des Kindes ohne Schlüssel, Bearer-Overrides und Claude-Sitzungsvariablen', async () => {
    const reste = Object.keys(ATTRAPPEN).filter(name => name in sauber)
    if (reste.length) throw new Error(`nicht entfernt: ${reste.join(', ')}`)
    return `${Object.keys(ATTRAPPEN).join(', ')} entfernt`
  })

  await pruefen(`Version ${CODEX_VERSION}`, async () => {
    const passend = spawnSync(process.execPath, [ERSATZ, ...argumente, '--version'], { env: umgebung('version'), encoding: 'utf8', timeout: 15000, windowsHide: true })
    if (!versionPruefen(passend.stdout)) throw new Error('Ersatz meldet eine andere Version')
    const falsch = spawnSync(process.execPath, [ERSATZ, ...argumente, '--version'], { env: umgebung('version-falsch', { version: '0.173.0' }), encoding: 'utf8', timeout: 15000, windowsHide: true })
    if (versionPruefen(falsch.stdout)) throw new Error('0.173.0 wurde nicht abgelehnt')
    return '0.173.0 abgelehnt'
  })

  await pruefen('Geprüftes Codex-Profil', async () => {
    codexProfilStand(home)
    return 'keine config.toml, Datenbank und Protokolle an das eigene Profil gebunden'
  })

  await pruefen('Hauptlauf: Startfolge, Sprachstart, appendSpeech, appendText, Stopp', async () => {
    const bruecke = neueBruecke('hauptlauf', { fremd: true })
    const transkripte = { assistant: 0, andere: 0 }
    bruecke.ereignisse.on('meldung', ({ method, params }) => {
      if (method === 'thread/realtime/transcript/done') transkripte[params.role === 'assistant' ? 'assistant' : 'andere']++
    })
    bruecke.starten()
    await bruecke.einrichten({ cwd: testordner, stimme })
    const antwort = await bruecke.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL })
    if (!antwort.includes('o=ersatz')) throw new Error('SDP-Antwort stammt nicht vom aktiven Thread')
    await bruecke.anfrage('thread/realtime/appendSpeech', { threadId: bruecke.threadId, text: 'Kupferfalter. Die Sprachprobe läuft. Bernstein.' })
    await bruecke.anfrage('thread/realtime/appendText', { threadId: bruecke.threadId, text: '[Hallosaurus] Claude (Anna) sagt (#1): Das Codewort heißt Lavendel.' })
    if (!await bisDann(() => transkripte.assistant >= 2, 3000)) throw new Error('keine Antwort-Transkripte')
    const turn = bruecke.aktiverTurn
    await bruecke.stoppen()
    if (bruecke.laeuft()) throw new Error('App-Server läuft nach dem Stopp weiter')
    const eintraege = protokollLesen(datei('hauptlauf'))
    const start = sammelPid(eintraege)
    umgebungSauber(start)
    for (const argument of argumente) {
      if (!start.args.includes(argument)) throw new Error('Codex-Startschalter fehlt in den Argumenten')
    }
    const folge = eintraege.filter(eintrag => eintrag.method).map(eintrag => eintrag.method)
    if (JSON.stringify(folge) !== JSON.stringify(FOLGE)) throw new Error(`Folge ${folge.join(' → ')}`)
    if (!eintraege.at(-1)?.stdin) throw new Error('stdin wurde nicht geschlossen')
    const threadStart = eintraege.find(eintrag => eintrag.method === 'thread/start').params
    if (threadStart.sandbox !== 'read-only' || threadStart.approvalPolicy !== 'never' || threadStart.modelProvider !== 'openai' || threadStart.ephemeral !== true) {
      throw new Error('thread/start mit falschen Werten')
    }
    const sprache = eintraege.find(eintrag => eintrag.method === 'thread/realtime/start').params
    if (sprache.version !== 'v3' || sprache.outputModality !== 'audio' || sprache.transport?.type !== 'webrtc' || sprache.voice !== stimme
      || sprache.includeStartupContext !== false || sprache.clientManagedHandoffs !== true || !Array.isArray(sprache.initialItems)) {
      throw new Error('thread/realtime/start mit falschen Werten')
    }
    const unterbrochen = eintraege.find(eintrag => eintrag.method === 'turn/interrupt').params
    if (unterbrochen.turnId !== turn) throw new Error('turn/interrupt für den falschen Turn')
    if (bruecke.zaehler.fremd < 2) throw new Error('Ereignisse des fremden Threads nicht erkannt')
    return `${folge.length} Nachrichten in Folge, ${bruecke.zaehler.fremd} fremde Thread-Ereignisse ignoriert, ${transkripte.andere} Nutzer-Transkript nicht gespeichert, PID ${bruecke.pid} beendet`
  })

  for (const [name, modus, art, letzte] of ABLEHNUNGEN) {
    await pruefen(`Abgelehnt vor thread/realtime/start: ${name}`, async () => {
      const bruecke = neueBruecke(name, modus)
      bruecke.starten()
      let fehler = null
      try { await bruecke.einrichten({ cwd: testordner, stimme }) } catch (gefangen) { fehler = gefangen }
      if (!(fehler instanceof Abbruch) || fehler.art !== art) throw new Error(`erwartet Abbruch ${art}, bekam ${fehler?.message ?? 'keinen'}`)
      let gesperrt = false
      try { await bruecke.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL }) } catch { gesperrt = true }
      if (!gesperrt) throw new Error('Sprachstart nach Ablehnung möglich')
      await bisDann(() => !bruecke.laeuft(), 5000)
      if (bruecke.laeuft()) throw new Error('App-Server läuft nach der Ablehnung weiter')
      const eintraege = protokollLesen(datei(name))
      umgebungSauber(sammelPid(eintraege))
      const folge = eintraege.filter(eintrag => eintrag.method).map(eintrag => eintrag.method)
      if (folge.includes('thread/realtime/start')) throw new Error('thread/realtime/start wurde gesendet')
      if (folge.at(-1) !== letzte) throw new Error(`letzte Nachricht ${folge.at(-1)}, erwartet ${letzte}`)
      return fehler.message
    })
  }

  await pruefen('Hängender App-Server: Stopp ohne Antwort, eigene PID nach Frist beendet', async () => {
    const bruecke = neueBruecke('haengt', { haengt: true })
    bruecke.starten()
    await bruecke.einrichten({ cwd: testordner, stimme })
    await bruecke.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL })
    await bruecke.stoppen()
    if (bruecke.laeuft()) throw new Error('hängender App-Server läuft noch')
    if (!bruecke.erzwungen) throw new Error('nicht über die eigene PID beendet')
    sammelPid(protokollLesen(datei('haengt')))
    return `PID ${bruecke.pid} mit taskkill /T beendet`
  })

  await pruefen('Zwei Brücken gleichzeitig (Muster von Prüfung 6)', async () => {
    const paar = [neueBruecke('zwei-a', {}), neueBruecke('zwei-b', {})]
    for (const bruecke of paar) bruecke.starten()
    await Promise.all(paar.map(bruecke => bruecke.einrichten({ cwd: testordner, stimme })))
    const antworten = await Promise.all(paar.map(bruecke => bruecke.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL })))
    if (antworten.some(antwort => !antwort.includes('o=ersatz'))) throw new Error('eine Brücke ohne SDP-Antwort')
    if (lauf.budget.gleichzeitig < 2) throw new Error('Budget zählt nicht beide Verbindungen')
    await Promise.all(paar.map(bruecke => bruecke.stoppen()))
    for (const bruecke of paar) sammelPid(protokollLesen(datei(bruecke.name)))
    return 'beide verbunden und gestoppt, Budget zählte beide'
  })

  await pruefen('Sprachbudget beendet alle Verbindungen', async () => {
    const zeilen = []
    const klein = new Lauf({ modus: 'trocken', budgetGrenze: 0.4, nachlauf: 0.1, mindestens: 0.05, gesamtLimit: 30, ausgabe: zeile => zeilen.push(zeile) })
    klein.starteUhren()
    try {
      const bruecke = neueBruecke('budget', {}, klein)
      bruecke.starten()
      await bruecke.einrichten({ cwd: testordner, stimme })
      await bruecke.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL })
      try { await klein.warte(5000) } catch {}
      if (klein.abbruch?.art !== 'budget') throw new Error('kein Abbruch durch das Budget')
      await bisDann(() => !bruecke.laeuft(), 6000)
      if (bruecke.laeuft()) throw new Error('App-Server läuft nach dem Budget-Abbruch weiter')
      const folge = protokollLesen(datei('budget')).filter(eintrag => eintrag.method).map(eintrag => eintrag.method)
      if (!folge.includes('thread/realtime/stop')) throw new Error('kein thread/realtime/stop nach dem Budget-Abbruch')
      sammelPid(protokollLesen(datei('budget')))
      return `nach ${klein.budget.verbraucht().toFixed(1)} s von 0,4 s gestoppt`
    } finally {
      await klein.allesBeenden()
    }
  })

  await pruefen('Gesamtlimit beendet den Lauf', async () => {
    const klein = new Lauf({ modus: 'trocken', gesamtLimit: 1.5, ausgabe: () => {} })
    klein.starteUhren()
    try {
      const bruecke = neueBruecke('limit', {}, klein)
      bruecke.starten()
      await bruecke.einrichten({ cwd: testordner, stimme })
      try { await klein.warte(5000) } catch {}
      if (klein.abbruch?.art !== 'zeit') throw new Error('kein Abbruch durch das Gesamtlimit')
      await bisDann(() => !bruecke.laeuft(), 6000)
      if (bruecke.laeuft()) throw new Error('App-Server läuft nach dem Gesamtlimit weiter')
      sammelPid(protokollLesen(datei('limit')))
      return 'Lauf nach 1,5 s beendet'
    } finally {
      await klein.allesBeenden()
    }
  })

  const methodenVon = name => protokollLesen(datei(name)).filter(eintrag => eintrag.method).map(eintrag => eintrag.method)
  const kleinerLauf = (optionen = {}) => {
    const klein = new Lauf({ modus: 'trocken', gesamtLimit: 60, ausgabe: () => {}, ...optionen })
    klein.starteUhren()
    return klein
  }

  await pruefen('HTTP 429 beim Sprachstart beendet den ganzen Lauf, auch die laufende Verbindung', async () => {
    const klein = kleinerLauf()
    try {
      const laufend = neueBruecke('kontingent-laufend', {}, klein)
      const gesperrt = neueBruecke('kontingent-429', { kontingent: 'start' }, klein)
      for (const bruecke of [laufend, gesperrt]) bruecke.starten()
      await Promise.all([laufend, gesperrt].map(bruecke => bruecke.einrichten({ cwd: testordner, stimme })))
      await laufend.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL })
      let fehler = null
      try { await gesperrt.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL }) } catch (gefangen) { fehler = gefangen }
      if (fehler?.art !== 'kontingent') throw new Error(`429 nicht als Kontingent erkannt (${fehler?.message ?? 'kein Fehler'})`)
      if (klein.abbruch?.art !== 'kontingent') throw new Error('der Lauf lief nach 429 weiter')
      await bisDann(() => !laufend.laeuft() && !gesperrt.laeuft(), 8000)
      if (laufend.laeuft() || gesperrt.laeuft()) throw new Error('ein App-Server läuft nach 429 weiter')
      if (!methodenVon('kontingent-laufend').includes('thread/realtime/stop')) throw new Error('die laufende Verbindung bekam kein thread/realtime/stop')
      for (const name of ['kontingent-laufend', 'kontingent-429']) sammelPid(protokollLesen(datei(name)))
      return 'Lauf abgebrochen, beide App-Server beendet, die laufende Verbindung mit thread/realtime/stop'
    } finally {
      await klein.allesBeenden()
    }
  })

  await pruefen('Nutzungsgrenze mitten im Gespräch beendet den Lauf', async () => {
    const klein = kleinerLauf()
    try {
      const bruecke = neueBruecke('kontingent-gespraech', { kontingent: 'gespraech' }, klein)
      bruecke.starten()
      await bruecke.einrichten({ cwd: testordner, stimme })
      await bruecke.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL })
      await bruecke.anfrage('thread/realtime/appendText', { threadId: bruecke.threadId, text: '[Hallosaurus] Probe' }).catch(() => {})
      await bisDann(() => klein.abbruch, 3000)
      if (klein.abbruch?.art !== 'kontingent') throw new Error('kein Abbruch nach der Meldung zur Nutzungsgrenze')
      await bisDann(() => !bruecke.laeuft(), 8000)
      if (bruecke.laeuft()) throw new Error('App-Server läuft nach dem Abbruch weiter')
      sammelPid(protokollLesen(datei('kontingent-gespraech')))
      return 'error-Meldung mit willRetry beendet den Lauf und den App-Server'
    } finally {
      await klein.allesBeenden()
    }
  })

  await pruefen('Ordnerwarnung ohne threadId: für den Testordner Abbruch vor dem Sprachstart, sonst nur ein Hinweis', async () => {
    const klein = kleinerLauf()
    try {
      const anders = neueBruecke('warnung-anders', { warnung: ['C:\\Ersatz'] }, klein)
      anders.starten()
      await anders.einrichten({ cwd: testordner, stimme })
      if (!anders.hinweise.length || klein.abbruch) throw new Error('die Warnung für einen anderen Ordner wurde nicht nur vermerkt')
      await anders.stoppen()
      const betroffen = neueBruecke('warnung-testordner', { warnung: [testordner] }, klein)
      betroffen.starten()
      let gesperrt = false
      try {
        await betroffen.einrichten({ cwd: testordner, stimme })
        await betroffen.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL })
      } catch { gesperrt = true }
      if (!gesperrt || klein.abbruch?.art !== 'sandbox-warnung') throw new Error('die Warnung für den Testordner hielt den Sprachstart nicht auf')
      await bisDann(() => !betroffen.laeuft(), 8000)
      if (methodenVon('warnung-testordner').includes('thread/realtime/start')) throw new Error('thread/realtime/start wurde gesendet')
      for (const name of ['warnung-anders', 'warnung-testordner']) sammelPid(protokollLesen(datei(name)))
      return 'Testordner: Lauf abgebrochen, kein Sprachstart; anderer Ordner: Hinweis'
    } finally {
      await klein.allesBeenden()
    }
  })

  await pruefen('Sprachbudget je PC: Summe über alle Läufe, ein Lauf zur Zeit, danach kein Lauf mehr', async () => {
    // A small account in the temp folder; the real one under %LOCALAPPDATA% stays untouched.
    const kontoPfad = join(temp, 'sprachbudget', 'verbrauch.json')
    // A connection counts until its end is confirmed, so the wind-down reserve must
    // hold a stop under load: 1.5 s here, NACHLAUF_S in the real run.
    const grenze = 6
    const sprechen = async (name, klein, ms) => {
      const bruecke = neueBruecke(name, {}, klein)
      bruecke.starten()
      await bruecke.einrichten({ cwd: testordner, stimme })
      await bruecke.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL })
      try { await klein.warte(ms) } catch {}
      sammelPid(protokollLesen(datei(name)))
      return bruecke
    }
    const fein = { nachlauf: 1.5, mindestens: 0.1 }
    const erstes = new Sprachkonto(kontoPfad, { grenze })
    await erstes.oeffnen()
    const reserviert = JSON.parse(readFileSync(kontoPfad, 'utf8')).laeufe[0]?.reserviert
    if (reserviert !== grenze) throw new Error(`vor dem Start reserviert: ${reserviert}`)
    const gleichzeitig = await Promise.allSettled([1, 2, 3].map(() => new Sprachkonto(kontoPfad, { grenze }).oeffnen()))
    if (!gleichzeitig.every(ergebnis => ergebnis.reason?.art === 'sperre')) throw new Error('ein zweiter Lauf bekam das Konto zur selben Zeit')
    const eins = kleinerLauf({ konto: erstes, ...fein })
    try { await sprechen('konto-1', eins, 1100) } finally { await eins.allesBeenden() }
    const zweites = new Sprachkonto(kontoPfad, { grenze })
    const frei = await zweites.oeffnen()
    if (frei > grenze - 1) throw new Error(`Lauf 2 bekam ${frei} s statt des Rests`)
    const zwei = kleinerLauf({ konto: zweites, ...fein })
    try {
      const bruecke = await sprechen('konto-2', zwei, 5000)
      if (zwei.abbruch?.art !== 'budget') throw new Error('Lauf 2 wurde am Rest des PC-Budgets nicht gestoppt')
      await bisDann(() => !bruecke.laeuft(), 6000)
      if (bruecke.laeuft()) throw new Error('App-Server läuft nach dem Budget-Abbruch weiter')
    } finally { await zwei.allesBeenden() }
    let drittes = null
    // Less than one connection with its wind-down left: no further run (MINDEST_S in the real run).
    try { await new Sprachkonto(kontoPfad, { grenze, mindestens: fein.nachlauf + fein.mindestens }).oeffnen() } catch (fehler) { drittes = fehler }
    if (drittes?.art !== 'budget') throw new Error('ein dritter Lauf bekam noch Sprachzeit')
    const laeufe = JSON.parse(readFileSync(kontoPfad, 'utf8')).laeufe
    const summe = laeufe.reduce((gesamt, eintrag) => gesamt + eintrag.sekunden, 0)
    if (laeufe.length !== 2 || summe > grenze || laeufe.some(eintrag => !eintrag.ende)) throw new Error(`Konto ${JSON.stringify(laeufe)}`)
    return `Grenze ${grenze} s, vor dem Start ganz reserviert: Lauf 1 ${laeufe[0].sekunden} s, Lauf 2 mit ${frei} s Rest rechtzeitig gestoppt (${laeufe[1].sekunden} s gebucht); drei gleichzeitige und ein dritter Lauf abgelehnt`
  })

  await pruefen('Parallele Verbindungen: Start nur mit Reserve, Stopp so früh, dass ihr Nachlauf in die Grenze passt', async () => {
    // Two connections with their wind-down of 1.5 s fit, a third does not; the reserve holds a stop
    // under load, since a connection counts until its end is confirmed.
    const grenze = 4
    const klein = kleinerLauf({ budgetGrenze: grenze, nachlauf: 1.5, mindestens: 0.1 })
    try {
      const paar = ['parallel-a', 'parallel-b'].map(name => neueBruecke(name, {}, klein))
      const dritte = neueBruecke('parallel-c', {}, klein)
      for (const bruecke of [...paar, dritte]) bruecke.starten()
      await Promise.all([...paar, dritte].map(bruecke => bruecke.einrichten({ cwd: testordner, stimme })))
      for (const bruecke of paar) await bruecke.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL })
      let fehler = null
      try { await dritte.sprachStarten({ sdp: ANGEBOT, stimme, prompt: PROMPT, startAnweisung: STILL }) } catch (gefangen) { fehler = gefangen }
      if (fehler?.art !== 'budget') throw new Error('die dritte Verbindung startete ohne Reserve')
      if (methodenVon('parallel-c').includes('thread/realtime/start')) throw new Error('thread/realtime/start ohne Reserve gesendet')
      try { await klein.warte(5000) } catch {}
      if (klein.abbruch?.art !== 'budget') throw new Error('kein Budget-Abbruch')
      await klein.allesBeenden()
      const verbraucht = klein.budget.verbraucht()
      if (verbraucht > grenze) throw new Error(`${verbraucht.toFixed(2)} s verbraucht, Grenze ${grenze} s`)
      for (const name of ['parallel-a', 'parallel-b', 'parallel-c']) sammelPid(protokollLesen(datei(name)))
      return `zwei Verbindungen, dritte ohne Reserve abgelehnt, zusammen ${verbraucht.toFixed(2)} s von ${grenze} s`
    } finally {
      await klein.allesBeenden()
    }
  })

  await pruefen('Testordner unverändert (SHA-256 vorher und nachher)', async () => {
    const vergleich = hashVergleich(hashesVorher, ordnerHashes(testordner))
    if (!vergleich.gleich) throw new Error('Testordner verändert')
    return `${Object.keys(hashesVorher).length} Datei gleich`
  })

  await lauf.allesBeenden()
  const bestanden = lauf.schritte.every(schritt => schritt.ok !== false)
  const bericht = trockenBericht(lauf, { bestanden, ersatzPids, protokoll })
  process.stdout.write(`\n${bericht}\n`)
  if (protokoll) {
    writeFileSync(join(temp, 'bericht.md'), `${bericht}\n`)
    writeFileSync(join(temp, 'ergebnis.json'), `${JSON.stringify({
      modus: 'dry-run', bestanden, pids: lauf.pids, ersatzPids, sprachsekunden: lauf.budget.verbraucht(),
      schritte: lauf.schritte, pruefungen: PRUEFUNGEN.map(([nr, titel]) => ({ nr, titel, status: 'offen', grund: 'Dry-run, kein echter Sprachlauf' })),
    }, null, 2)}\n`)
  } else {
    rmSync(temp, { recursive: true, force: true })
  }
  return bestanden ? 0 : 1
}

function trockenBericht(lauf, { bestanden, ersatzPids, protokoll }) {
  const zeilen = [
    '# Codex-Sprachprobe · Dry-run',
    '',
    `Dry-run gegen den Ersatz-App-Server tests/support/codex-ersatz.mjs, ${lauf.startZeit.toLocaleString('de-DE')}.`,
    'Kein echter Sprachlauf: kein codex aus node_modules, kein Browser, kein Netz, keine Anmeldung.',
    '',
    '## Brückenschritte',
    '',
    ...lauf.schritte.map(schritt => `- ${schritt.ok === false ? 'FEHLER' : 'ok'}: ${schritt.text}`),
    '',
    '## Die sieben Prüfungen',
    '',
    ...PRUEFUNGEN.map(([nr, titel]) => `${nr}. ${titel}: offen (Dry-run, kein echter Sprachlauf)`),
    '',
    `Eigene PIDs: ${lauf.pids.map(eintrag => `${eintrag.pid} (${eintrag.name})`).join(', ')}`,
    `PIDs laut Ersatz: ${ersatzPids.join(', ')}`,
    `Sprachsekunden (Ersatz): ${lauf.budget.verbraucht().toFixed(1)} s von ${SPRACHBUDGET_S} s`,
  ]
  if (protokoll) zeilen.push(`Protokolle: ${protokoll}`)
  const fehler = lauf.schritte.filter(schritt => schritt.ok === false).length
  zeilen.push('', bestanden
    ? `Ergebnis: Dry-run bestanden, ${lauf.schritte.length} Brückenschritte ok. Die sieben Prüfungen brauchen den echten Lauf (--echt).`
    : `Ergebnis: Dry-run fehlgeschlagen, ${fehler} von ${lauf.schritte.length} Brückenschritten mit Fehler.`)
  return zeilen.join('\n')
}

// ---------------------------------------------------------------------------------------------

async function main() {
  let optionen
  try { optionen = optionenLesen(process.argv.slice(2)) }
  catch (fehler) {
    process.stderr.write(`${fehler.message}\n\n${AUFRUF}\n`)
    return 2
  }
  if (optionen.hilfe) {
    process.stdout.write(`${AUFRUF}\n`)
    return 0
  }
  if (!optionen.echt) return trockenlauf(optionen)
  // echt.mjs checks on its own that this process was started as `... codex-sprache-probe.mjs --echt`.
  const { echterLauf } = await import('./codex-sprache-probe/echt.mjs')
  return echterLauf({ stimme: optionen.stimme, schreibversuch: optionen.schreibversuch })
}

main().then(code => process.exit(code), fehler => {
  process.stderr.write(`Unerwarteter Fehler: ${fehler?.stack ?? fehler}\n`)
  process.exit(1)
})
