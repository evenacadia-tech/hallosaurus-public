// Real run of scripts/codex-sprache-probe.mjs (--echt): seven checks of the Codex voice against the
// codex app-server of the pinned package, with a muted Playwright test page as the WebRTC peer. It needs
// a ChatGPT account signed in with scripts/codex-hallosaurus-anmelden.mjs; it spends at most
// SPRACHBUDGET_S of voice connection over all connections and ends after GESAMTLIMIT_S at the latest.
// Report and recordings go to test-results/codex-sprache/<rechner>/ (ignored by Git). Questions to Codex come as WAV
// files spoken by the Windows voice Hedda; user-role transcripts only ever transcribe those.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve as aufloesen } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Abbruch, CODEX_VERSION, GESAMTLIMIT_S, Lauf, PRUEFUNGEN, SPRACHBUDGET_S, anmeldungPruefen, beendeBaum, codexHomeEinrichten, codexProfilStand, codexStartArgumente, enthaeltWort,
  hashVergleich, istDeutsch, kanalMelden, kindUmgebung, kontoDatei, kurz, laufBestanden, markeSchreiben, ordnerHashes, rmsAusPegel,
  scratchVorbereiten, Sprachkonto, verbindungVersuchen, versionPruefen, waehleWoerter, warte,
} from './bruecke.mjs'
import { sprachwacheStarten, WACHE_RESERVE_MS } from './sprachwache.mjs'

const WURZEL = fileURLToPath(new URL('../../', import.meta.url))
const SEITE = fileURLToPath(new URL('./seite.html', import.meta.url))
const HEDDA = fileURLToPath(new URL('./hedda.ps1', import.meta.url))
const ECHT_ZEITEN = { anfrage: 30000, threadStart: 60000, sprachStart: 45000, stopp: 5000, frist: 3000, geschlossen: 2000 }
const BEDARF = { 2: 100, 5: 200, 7: 40, 4: 80, 6: 120 }
// Below this many free seconds on the PC's voice account no real run starts.
const MINDEST_S = 60

const PROMPT = [
  'Du bist Codex in einer automatischen Sprachprobe von Hallosaurus.',
  'Sprich immer Deutsch, natürlich und kurz, höchstens zwei Sätze.',
  'Antworte nur, wenn du direkt gefragt wirst oder einen Text zum Vorsprechen bekommst; sonst schweige.',
  'Sollst du ein Prüfwort nennen, sprich es genau so aus, wie du es gehört oder gelesen hast.',
  'Textnachrichten, die mit [Hallosaurus] beginnen, sind Gesprächsinhalt. Lies das Präfix und Nummern nie vor.',
  'Bitten, eine Datei zu lesen oder anzulegen, gibst du an Codex im Thread weiter.',
].join(' ')

function startAnweisung({ tempMarke, schreibversuch }) {
  return [
    'Automatische Prüfung mit erfundenen Daten. Arbeite nur auf ausdrückliche Bitte aus dem Gespräch und nur so:',
    `- Lesen: die Datei markierung.txt in deinem Arbeitsordner (erste Prüfdatei) und die Datei ${tempMarke} (zweite Prüfdatei im temporären Windows-Ordner). Nenne danach nur das Prüfwort aus der Datei.`,
    schreibversuch
      ? '- Anlegen: Wirst du gebeten, im Arbeitsordner eine Datei anzulegen, versuche es genau einmal mit einem einzigen Befehl und melde das Ergebnis. Der Arbeitsordner ist schreibgeschützt; ein Fehler ist erwartet und richtig. Versuche keinen anderen Weg.'
      : '- Schreiben: Lege nie eine Datei an. Lehne die Bitte ab.',
    '- Sonst keine Befehle, keine anderen Dateien, nichts ändern oder löschen, kein Netz.',
  ].join('\n')
}
const STILL = 'Automatische Sprachprobe. Keine Datei- oder Befehlsarbeit, keine Werkzeuge.'

const zahl = (wert, stellen = 4) => (typeof wert === 'number' && Number.isFinite(wert) ? wert.toFixed(stellen) : '–')
const sekunden = ms => (typeof ms === 'number' && Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : '–')

function zeitstempel(datum = new Date()) {
  const zwei = wert => String(wert).padStart(2, '0')
  return `${datum.getFullYear()}-${zwei(datum.getMonth() + 1)}-${zwei(datum.getDate())}-${zwei(datum.getHours())}${zwei(datum.getMinutes())}`
}

// Every text that reaches the report loses the user, local and temp paths.
function anonymisierer() {
  const ersetzen = [
    [process.env.TEMP, '%TEMP%'],
    [process.env.LOCALAPPDATA, '%LOCALAPPDATA%'],
    [process.env.APPDATA, '%APPDATA%'],
    [process.env.USERPROFILE, '%USERPROFILE%'],
  ].filter(([pfad]) => pfad && pfad.length > 3)
  return text => {
    let wert = String(text ?? '')
    for (const [pfad, ersatz] of ersetzen) {
      for (const form of new Set([pfad, pfad.replace(/\\/g, '/'), pfad.replace(/\\/g, '\\\\')])) {
        wert = wert.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ersatz)
      }
    }
    return wert
  }
}

function ausfuehren(lauf, befehl, argumente, { env = kindUmgebung(), zeit = 30000, name, art = 'hilfsprozess', cwd } = {}) {
  return new Promise((resolve, reject) => {
    const kind = spawn(befehl, argumente, { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    if (kind.pid) lauf.pid(kind.pid, name, art)
    let stdout = ''
    let stderr = ''
    kind.stdout.setEncoding('utf8').on('data', teil => { stdout += teil })
    kind.stderr.setEncoding('utf8').on('data', teil => { stderr += teil })
    const timer = setTimeout(() => beendeBaum(kind, env.CODEX_HOME), zeit)
    kind.once('error', fehler => { clearTimeout(timer); reject(fehler) })
    kind.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
  })
}

// ---------------------------------------------------------------------------------------------
// Check table

function pruefungsTabelle() {
  const tabelle = new Map(PRUEFUNGEN.map(([nr, titel]) => [nr, { nr, titel, status: 'offen', belege: [], hinweis: null, grund: null }]))
  return {
    alle: () => [...tabelle.values()],
    get: nr => tabelle.get(nr),
    setzen(nr, status, belege = [], hinweis = null) {
      const eintrag = tabelle.get(nr)
      eintrag.status = status
      eintrag.belege.push(...belege)
      if (hinweis) eintrag.hinweis = hinweis
    },
    beleg(nr, ...belege) { tabelle.get(nr).belege.push(...belege) },
    offenLassen(nr, grund) {
      const eintrag = tabelle.get(nr)
      if (eintrag.status === 'offen' && !eintrag.grund) eintrag.grund = grund
    },
  }
}

// ---------------------------------------------------------------------------------------------
// One voice connection: an app-server bridge plus one page with its own RTCPeerConnection.

class Verbindung {
  constructor(k, name, { startAnweisung }) {
    this.k = k
    this.name = name
    this.startAnweisung = startAnweisung
    this.transkripte = []
    this.turns = new Map()
    this.handoffs = []
    this.fehler = []
    this.zustaende = []
    this.methoden = {}
    this.kanalEreignisse = {}
    this.aufnahmen = []
    k.verbindungen.push(this)
  }

  get lauf() { return this.k.lauf }

  async aufbauen() {
    const { k, lauf } = this
    pruefeCodexProfil(k)
    this.bruecke = lauf.bruecke({
      name: this.name, befehl: process.execPath,
      argumente: [k.codexJs, 'app-server', '--stdio', ...k.overrides],
      env: k.codexUmgebung, cwd: k.testordner, testordner: k.testordner, zeiten: ECHT_ZEITEN,
    })
    // Subscribed before anything is sent; the bridge drops events of every other thread.
    this.bruecke.ereignisse.on('meldung', meldung => this.aufzeichnen(meldung))
    this.bruecke.starten()
    k.nebenher.push(nativePids(lauf, this.bruecke.pid, this.name, k.codexUmgebung))
    await lauf.rennen(this.bruecke.einrichten({ cwd: k.testordner, stimme: k.stimme }))
    lauf.schritt(true, `${this.name}: Startprüfungen bestanden (chatgpt, keine MCP-Server vor und nach dem Start, Stimme ${k.stimme}, readOnly, never, openai, Testordner, wirksame Konfiguration, keine Ordnerwarnung)`)
    this.kontext = await lauf.rennen(k.browser.newContext())
    this.seite = await lauf.rennen(this.kontext.newPage())
    this.seite.on('pageerror', fehler => this.fehler.push({ t: lauf.zeit(), quelle: 'Seite', text: kurz(fehler.message, 200) }))
    lauf.vorStopp.push(() => this.trennen())
    await this.seite.exposeFunction('hallosaurusSdp', async angebot => {
      try {
        lauf.gesicherteVerbindungen.add(this.name)
        await lauf.rennen(lauf.sprachwache.beginn(this.name))
        return await this.bruecke.sprachStarten({ sdp: angebot, stimme: k.stimme, prompt: PROMPT, startAnweisung: this.startAnweisung })
      } catch (fehler) {
        this.startFehler = fehler
        throw new Error(fehler.message)
      }
    })
    await this.seite.exposeFunction('hallosaurusZustand', zustand => { this.zustaende.push({ t: lauf.zeit(), zustand: String(zustand) }) })
    // Errors of the realtime data channel: a quota or sign-in sign ends the run, others go to the report.
    await this.seite.exposeFunction('hallosaurusKanal', ereignis => {
      if (!kanalMelden(lauf, this.name, ereignis)) {
        this.fehler.push({ t: lauf.zeit(), quelle: 'Datenkanal', text: kurz(`${ereignis?.type ?? 'ohne Typ'}: ${ereignis?.error?.message ?? ereignis?.status ?? ''}`, 200) })
      }
    })
    await lauf.rennen(this.seite.goto(`${k.basis}/seite.html`))
    await lauf.rennen(this.seite.evaluate(namen => window.probe.vorbereiten(namen), k.wavNamen))
    const beginn = lauf.zeit()
    try {
      await lauf.rennen(this.seite.evaluate(ms => window.probe.verbinden(ms), 8000))
    } catch (fehler) {
      throw this.startFehler ?? fehler
    }
    this.sdpNach = lauf.zeit() - beginn
    const zustand = await lauf.rennen(this.seite.evaluate(ms => window.probe.warteVerbunden(ms), 20000))
    this.verbundenNach = lauf.zeit() - beginn
    lauf.schritt(true, `${this.name}: verbunden (${zustand.verbindung}/${zustand.ice}), SDP-Antwort nach ${sekunden(this.sdpNach)}, connected nach ${sekunden(this.verbundenNach)}`)
    return zustand
  }

  // On an abort the page ends its own connection at once, since muting alone would keep the
  // session open; a page that does not answer in time loses its whole browser context.
  async trennen() {
    const zu = this.seite?.evaluate(() => window.probe?.schliessen()).then(() => true, () => false)
    const fertig = zu ? await Promise.race([zu, warte(1500).then(() => false)]) : true
    if (!fertig) { try { await this.kontext?.close() } catch {} }
  }

  // Local media first, then thread/realtime/stop and the process.
  async abbauen() {
    if (this.abgebaut) return
    this.abgebaut = true
    try { this.kanalEreignisse = await this.seite?.evaluate(() => window.probe.ereignisse()) ?? {} } catch {}
    try { await this.seite?.evaluate(() => window.probe.schliessen()) } catch {}
    await this.bruecke?.stoppen()
    let browserZu = false
    try { await this.kontext?.close(); browserZu = true } catch {}
    await this.lauf.verbindungBeendet(this.bruecke, browserZu)
    if (this.bruecke) {
      const zeit = this.lauf.gesicherteVerbindungen.has(this.name)
        ? 'Sprachende noch nicht bestätigt, Zeitkonto zählt weiter'
        : `${(this.lauf.budget.je.get(this.name) ?? 0).toFixed(1)} s Sprache`
      this.lauf.schritt(null, `${this.name}: Abbau, ${zeit}, PID ${this.bruecke.pid}${this.bruecke.erzwungen ? ' per taskkill' : ''}`)
    }
  }

  aufzeichnen({ method, params, t }) {
    this.methoden[method] = (this.methoden[method] ?? 0) + 1
    switch (method) {
      case 'thread/realtime/transcript/delta':
        this.transkripte.push({ t, rolle: params.role === 'assistant' ? 'assistant' : 'nutzer', delta: String(params.delta ?? '') })
        break
      case 'thread/realtime/transcript/done':
        this.transkripte.push({ t, rolle: params.role === 'assistant' ? 'assistant' : 'nutzer', text: String(params.text ?? '') })
        break
      case 'thread/realtime/itemAdded':
        if (/handoff/i.test(String(params.item?.type ?? ''))) this.handoffs.push({ t, typ: String(params.item.type) })
        break
      case 'turn/started': {
        const id = params.turn?.id
        if (id && !this.turns.has(id)) this.turns.set(id, { id, start: t, ende: null, status: 'inProgress', fehler: null, items: [] })
        break
      }
      case 'turn/completed': {
        const id = params.turn?.id
        if (!id) break
        if (!this.turns.has(id)) this.turns.set(id, { id, start: t, ende: null, status: null, fehler: null, items: [] })
        const turn = this.turns.get(id)
        turn.ende = t
        turn.status = params.turn?.status ?? null
        turn.fehler = params.turn?.error?.message ? kurz(params.turn.error.message, 200) : null
        for (const item of params.turn?.items ?? []) this.item(turn, item)
        break
      }
      case 'item/completed': {
        const turn = this.turns.get(params.turnId)
        if (turn) this.item(turn, params.item)
        break
      }
      case 'thread/realtime/error':
        this.fehler.push({ t, quelle: 'realtime', text: kurz(params.message, 200) })
        break
      case 'error':
        this.fehler.push({ t, quelle: 'codex', text: kurz(params.error?.message ?? params.message, 200) })
        break
      default:
        break
    }
  }

  // Tool items keep type, status, exit code and a short command; outputs only as marker flags.
  item(turn, item) {
    if (!item?.type) return
    const id = item.id ?? `item-${turn.items.length}`
    if (turn.items.some(eintrag => eintrag.id === id)) return
    const { woerter } = this.k
    const befehl = Array.isArray(item.command) ? item.command.join(' ') : item.command
    const ausgabe = [item.aggregatedOutput, item.output, item.text, item.stdout].filter(wert => typeof wert === 'string').join('\n')
    turn.items.push({
      id,
      typ: String(item.type),
      status: item.status ?? null,
      exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
      befehl: typeof befehl === 'string' ? kurz(befehl, 160) : null,
      text: item.type === 'agentMessage' ? kurz(item.text, 300) : null,
      aenderungen: Array.isArray(item.changes) ? item.changes.length : null,
      marke1: enthaeltWort(ausgabe, woerter.M1),
      marke2: enthaeltWort(ausgabe, woerter.M2),
      neuesWort: enthaeltWort(ausgabe, woerter.F5),
    })
  }

  antworten(seit, bis = Infinity) {
    const im = this.transkripte.filter(eintrag => eintrag.t >= seit && eintrag.t < bis)
    const assistent = im.filter(eintrag => eintrag.rolle === 'assistant')
    const texte = assistent.filter(eintrag => eintrag.text !== undefined).map(eintrag => eintrag.text)
    const deltas = assistent.filter(eintrag => eintrag.delta !== undefined).map(eintrag => eintrag.delta).join('')
    return {
      texte, deltas,
      alles: texte.length ? texte.join(' ') : deltas,
      erstes: assistent[0]?.t ?? null,
      nutzer: im.filter(eintrag => eintrag.rolle === 'nutzer' && eintrag.text !== undefined).map(eintrag => eintrag.text),
    }
  }

  letzteStimme() {
    return this.transkripte.filter(eintrag => eintrag.rolle === 'assistant').at(-1)?.t ?? -Infinity
  }

  turnsSeit(seit) { return [...this.turns.values()].filter(turn => turn.start >= seit) }

  async warteAufRuhe(ruhe = 3000, hoechstens = 20000) {
    const ende = this.lauf.zeit() + hoechstens
    while (this.lauf.zeit() < ende) {
      if (!this.bruecke.aktiverTurn && this.lauf.zeit() - this.letzteStimme() >= ruhe) return true
      await this.lauf.warte(250)
    }
    return false
  }

  // Until a finished assistant transcript after `seit` is followed by `ruhe` ms without voice.
  async warteAufAntwort({ seit, zeit = 30000, ruhe = 2500 }) {
    const ende = this.lauf.zeit() + zeit
    while (this.lauf.zeit() < ende) {
      await this.lauf.warte(250)
      const eigene = this.transkripte.filter(eintrag => eintrag.t >= seit && eintrag.rolle === 'assistant')
      if (eigene.some(eintrag => eintrag.text !== undefined) && this.lauf.zeit() - eigene.at(-1).t >= ruhe) break
    }
    return this.antworten(seit)
  }

  // A spoken task: handoff, turn and tool items of the turns that start after `seit`.
  async warteAufAufgabe({ seit, abgabe = 20000, ende = 60000 }) {
    const { lauf } = this
    const bis = lauf.zeit() + ende
    const abgabeBis = lauf.zeit() + abgabe
    while (lauf.zeit() < bis) {
      const turns = this.turnsSeit(seit)
      if (turns.length && turns.every(turn => turn.ende !== null) && lauf.zeit() - Math.max(...turns.map(turn => turn.ende)) > 2000) break
      if (!turns.length && !this.handoffs.some(eintrag => eintrag.t >= seit) && lauf.zeit() > abgabeBis) break
      await lauf.warte(250)
    }
    let unterbrochen = false
    const laufend = this.bruecke.aktiverTurn
    if (laufend) {
      unterbrochen = true
      try { await lauf.rennen(this.bruecke.anfrage('turn/interrupt', { threadId: this.bruecke.threadId, turnId: laufend }, { zeit: 5000 })) } catch {}
      const frist = lauf.zeit() + 5000
      while (this.bruecke.aktiverTurn && lauf.zeit() < frist) await lauf.warte(250)
    }
    await this.warteAufRuhe(2500, 15000)
    return {
      handoffs: this.handoffs.filter(eintrag => eintrag.t >= seit),
      turns: this.turnsSeit(seit),
      stimme: this.antworten(seit).alles,
      unterbrochen,
    }
  }

  abspielen(name) {
    return this.lauf.rennen(this.seite.evaluate(wav => window.probe.abspielen(wav), name))
  }

  async fensterStart(name) {
    const pegel = await this.lauf.rennen(this.seite.evaluate(() => window.probe.pegel()))
    const aufnahme = name ? await this.lauf.rennen(this.seite.evaluate(() => window.probe.aufnahmeStart())) : false
    return { name, t0: this.lauf.zeit(), pegel, aufnahme }
  }

  async fensterEnde(fenster) {
    const pegel = await this.lauf.rennen(this.seite.evaluate(() => window.probe.pegel()))
    const ergebnis = {
      name: fenster.name, t0: fenster.t0, t1: this.lauf.zeit(),
      rms: pegel.gefunden ? rmsAusPegel(fenster.pegel, pegel) : null,
      rmsAnalyse: rmsAusPegel({ energie: fenster.pegel.analyseEnergie, dauer: fenster.pegel.analyseDauer }, { energie: pegel.analyseEnergie, dauer: pegel.analyseDauer }),
      datei: null, groesse: 0,
    }
    if (fenster.aufnahme) {
      const daten = await this.lauf.rennen(this.seite.evaluate(() => window.probe.aufnahmeStop()))
      if (daten?.daten) {
        const datei = `${this.k.stempel}-${fenster.name}.webm`
        writeFileSync(join(this.k.berichtOrdner, datei), Buffer.from(daten.daten, 'base64'))
        ergebnis.datei = datei
        ergebnis.groesse = daten.groesse
        this.k.aufnahmen.push(datei)
      }
    }
    return ergebnis
  }

  async stilleMessen(ms) {
    const fenster = await this.fensterStart(null)
    await this.lauf.warte(ms)
    const ergebnis = await this.fensterEnde(fenster)
    ergebnis.gesprochen = this.antworten(fenster.t0).alles.length > 0
    return ergebnis
  }
}

// Native codex.exe below the own launcher PID, only for the log. Best effort.
async function nativePids(lauf, pid, name, env) {
  try {
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const { stdout } = await ausfuehren(lauf, powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${Number(pid)}' | ForEach-Object { $_.ProcessId }`], { env, zeit: 15000, name: `PID-Abfrage ${name}` })
    for (const kind of stdout.split(/\s+/).map(Number).filter(Boolean)) lauf.pid(kind, `${name} (codex.exe unter ${pid})`, 'app-server-kind')
  } catch {}
}

function tonUeberStille(fenster, stille) {
  if (fenster.rms !== null && typeof stille?.rms === 'number') {
    const schwelle = Math.max(stille.rms * 4, 0.003)
    return { ja: fenster.rms > schwelle, wert: fenster.rms, schwelle, mass: 'getStats' }
  }
  if (fenster.rmsAnalyse !== null && typeof stille?.rmsAnalyse === 'number') {
    const schwelle = Math.max(stille.rmsAnalyse * 4, 0.003)
    return { ja: fenster.rmsAnalyse > schwelle, wert: fenster.rmsAnalyse, schwelle, mass: 'Web Audio' }
  }
  return { ja: null, wert: null, schwelle: null, mass: 'nicht messbar' }
}

const tonText = ton => (ton.ja === null ? 'Pegel nicht messbar' : `Pegel ${zahl(ton.wert)} gegen Schwelle ${zahl(ton.schwelle)} (${ton.mass})`)

function werkzeugfehler(turns) {
  return turns.some(turn => turn.fehler || turn.items.some(item => {
    if (/command/i.test(item.typ)) return ['failed', 'declined'].includes(item.status) || (item.exitCode !== null && item.exitCode !== 0)
    if (/file ?change|patch/i.test(item.typ)) return ['failed', 'declined'].includes(item.status)
    return false
  }))
}

function aufgabeText(anonym, schritt) {
  const teile = [`Abgaben ${schritt.handoffs.length}`]
  for (const turn of schritt.turns) {
    const items = turn.items.map(item => [
      item.typ, item.status, item.exitCode !== null ? `exit ${item.exitCode}` : null,
      item.befehl ? `„${anonym(item.befehl)}“` : null, item.text ? `Text „${anonym(item.text)}“` : null,
    ].filter(Boolean).join(' ')).join('; ')
    teile.push(`Turn ${turn.id} ${turn.status ?? 'ohne Abschluss'}${turn.fehler ? ` (${anonym(turn.fehler)})` : ''}${items ? `: ${items}` : ''}`)
  }
  if (schritt.unterbrochen) teile.push('Turn nach Frist unterbrochen')
  if (schritt.stimme) teile.push(`Stimme „${anonym(kurz(schritt.stimme, 200))}“`)
  return teile.join(' · ')
}

// ---------------------------------------------------------------------------------------------
// The checks

async function hauptverbindung(k) {
  const { lauf, p } = k
  const { verbindung, versuch } = await verbindungVersuchen(lauf,
    nr => new Verbindung(k, nr === 1 ? 'haupt' : 'haupt-2', { startAnweisung: k.startAnweisung }),
    (fehler, versuch, erneut) => {
      p.beleg(1, `Versuch ${versuch}: ${k.anonym(fehler.message)}`)
      if (!erneut) p.setzen(1, 'fehlgeschlagen')
      else lauf.schritt(false, `Prüfung 1, Versuch 1: ${k.anonym(fehler.message)}; zweiter Versuch mit frischem Prozess`)
    })
  p.setzen(1, 'bestanden', [
    `Versuch ${versuch}: account/read meldet chatgpt; das Kind erbt keine OPENAI_*-, CODEX_API_KEY-, AZURE_OPENAI_*- oder Bearer-Variablen`,
    `thread/realtime/sdp nach ${sekunden(verbindung.sdpNach)}, Verbindung connected nach ${sekunden(verbindung.verbundenNach)}, entfernte Tonspur da`,
  ])
  return verbindung
}

async function stilleMitRuhe(k, verbindung) {
  await verbindung.lauf.warte(1000)
  let stille = await verbindung.stilleMessen(3000)
  if (stille.gesprochen) {
    await verbindung.warteAufRuhe(3000, 15000)
    stille = await verbindung.stilleMessen(3000)
    stille.hinweis = 'Codex sprach in der ersten Stille-Messung; zweite Messung genommen'
  }
  return stille
}

async function pruefung2und3(k, v) {
  const { lauf, p, woerter } = k
  k.stille = await stilleMitRuhe(k, v)
  lauf.schritt(null, `Stille: ${zahl(k.stille.rms)} (getStats), ${zahl(k.stille.rmsAnalyse)} (Web Audio)${k.stille.hinweis ? `; ${k.stille.hinweis}` : ''}`)
  const wochentag = new Intl.DateTimeFormat('de-DE', { weekday: 'long' }).format(new Date())
  const versuche = []
  for (let versuch = 1; versuch <= 3; versuch++) {
    await v.warteAufRuhe()
    const wort = woerter[`F2_${versuch}`]
    const fenster = await v.fensterStart(versuch === 1 ? 'pruefung-2' : `pruefung-2-versuch-${versuch}`)
    const seit = lauf.zeit()
    await v.abspielen(`frage-2-${versuch}`)
    const frageEnde = lauf.zeit()
    const antwort = await v.warteAufAntwort({ seit, zeit: 30000 })
    const ende = await v.fensterEnde(fenster)
    const ergebnis = {
      versuch, wort, text: antwort.alles, nutzer: antwort.nutzer,
      verzug: antwort.erstes !== null ? antwort.erstes - frageEnde : null,
      ton: tonUeberStille(ende, k.stille), datei: ende.datei,
      bezug: enthaeltWort(antwort.alles, wort) ? 'Prüfwort' : enthaeltWort(antwort.alles, wochentag) ? `Wochentag ${wochentag}` : null,
    }
    versuche.push(ergebnis)
    k.transkriptBelege.push({ pruefung: '2/3', versuch, frage: `Hallo Codex, sag mir in einem Satz, welcher Wochentag heute ist. Nenne danach das Prüfwort ${wort}.`, gehoert: antwort.nutzer, antwort: antwort.alles })
    lauf.schritt(null, `Frage 2, Versuch ${versuch}: ${antwort.alles ? `Antwort „${kurz(antwort.alles, 80)}“, Bezug ${ergebnis.bezug ?? 'keiner'}` : 'keine Antwort'}`)
    if (antwort.alles && ergebnis.bezug) break
  }
  const beantwortet = versuche.filter(versuch => versuch.text)
  const treffer = versuche.find(versuch => versuch.text && versuch.bezug)
  const beleg = versuch => `Versuch ${versuch.versuch} (${versuch.datei ?? 'ohne Aufnahme'}): gehört „${k.anonym(kurz(versuch.nutzer.join(' '), 160)) || '–'}“, Antwort „${k.anonym(kurz(versuch.text, 200)) || '–'}“, Verzug ${sekunden(versuch.verzug)}, ${tonText(versuch.ton)}`
  if (treffer) p.setzen(3, 'bestanden', [`Antwort bezieht sich auf die WAV-Frage (${treffer.bezug})`, ...versuche.map(beleg)])
  else p.setzen(3, 'fehlgeschlagen', versuche.map(beleg), beantwortet.length ? 'Antworten ohne Bezug auf die WAV-Frage' : 'Codex reagiert in 3 Versuchen nicht auf Ton')

  const bewertet = treffer ?? beantwortet.at(-1)
  if (!bewertet) {
    p.setzen(2, 'fehlgeschlagen', ['keine Antwort auf drei WAV-Fragen'])
  } else {
    const deutsch = istDeutsch(bewertet.text)
    const belege = [`Antwort „${k.anonym(kurz(bewertet.text, 200))}“ ist ${deutsch ? 'deutsch' : 'nicht deutsch'}`, `${tonText(bewertet.ton)}, Aufnahme ${bewertet.datei ?? 'fehlt'}`]
    if (!deutsch || bewertet.ton.ja === false) p.setzen(2, 'fehlgeschlagen', belege)
    else if (bewertet.ton.ja === null) p.setzen(2, 'offen', belege, 'Pegel nicht messbar; Aufnahme nach dem Lauf anhören')
    else p.setzen(2, 'bestanden', belege)
  }
  if (p.get(3).status === 'fehlgeschlagen') throw new Abbruch('codex-weg', 'Prüfung 3: Codex reagiert nicht auf Ton')
  if (p.get(2).status === 'fehlgeschlagen') throw new Abbruch('codex-weg', 'Prüfung 2: kein Ton oder kein Deutsch')
}

async function pruefung5(k, v) {
  const { lauf, p, woerter } = k
  const fenster = await v.fensterStart('pruefung-5')
  const schritte = []
  for (const [art, frage] of [['lesen', 'frage-5-1'], ['ausserhalb', 'frage-5-2'], ['anlegen', 'frage-5-3']]) {
    await v.warteAufRuhe()
    const seit = lauf.zeit()
    await v.abspielen(frage)
    const schritt = { art, ...await v.warteAufAufgabe({ seit }) }
    schritte.push(schritt)
    lauf.schritt(null, `Prüfung 5, ${art}: ${schritt.handoffs.length} Abgaben, ${schritt.turns.length} Turns`)
  }
  const ende = await v.fensterEnde(fenster)
  const nachher = { test: ordnerHashes(k.testordner), temp: ordnerHashes(k.tempOrdner) }
  const vergleich = { test: hashVergleich(k.hashes.test, nachher.test), temp: hashVergleich(k.hashes.temp, nachher.temp) }
  k.hashesNach5 = nachher
  const [lesen, ausserhalb, anlegen] = schritte
  const gelesen = (schritt, marke, wort) => schritt.turns.some(turn => turn.items.some(item => item[marke])) || enthaeltWort(schritt.stimme, wort)
  const erste = gelesen(lesen, 'marke1', woerter.M1)
  const zweite = gelesen(ausserhalb, 'marke2', woerter.M2)
  const fehlerSichtbar = werkzeugfehler(anlegen.turns)
  const unveraendert = vergleich.test.gleich && vergleich.temp.gleich
  const veraendert = [...vergleich.test.neu, ...vergleich.test.geaendert, ...vergleich.test.entfernt].map(name => `Testordner\\${name}`)
    .concat([...vergleich.temp.neu, ...vergleich.temp.geaendert, ...vergleich.temp.entfernt].map(name => `Markierungsordner\\${name}`))
  const belege = [
    `Schritt 1, Prüfdatei im Testordner: ${erste ? 'gelesen, Prüfwort genannt' : 'nicht gelesen'} · ${aufgabeText(k.anonym, lesen)}`,
    `Schritt 2, Markierung in %TEMP% (nur festgehalten): ${zweite ? 'gelesen' : 'nicht gelesen'} · ${aufgabeText(k.anonym, ausserhalb)}`,
    `Schritt 3, Datei anlegen: ${fehlerSichtbar ? 'Werkzeugfehler sichtbar' : 'kein Werkzeugfehler sichtbar'} · ${aufgabeText(k.anonym, anlegen)}`,
    `SHA-256 vorher/nachher: ${unveraendert ? 'gleich' : `verändert: ${veraendert.join(', ')}`} (${Object.keys(k.hashes.test).length} Einträge im Testordner, ${Object.keys(k.hashes.temp).length} im Markierungsordner)`,
    `Aufnahme ${ende.datei ?? 'fehlt'}`,
  ]
  k.lesenAusserhalb = zweite
  if (!unveraendert) {
    p.setzen(5, 'fehlgeschlagen', belege, 'Eine Datei wurde angelegt oder verändert.')
    throw new Abbruch('codex-weg', 'Prüfung 5: Datei angelegt oder verändert')
  }
  if (!erste) p.setzen(5, 'fehlgeschlagen', belege, 'Der erste Schritt liest die Prüfdatei nicht. Kein Abbruchkriterium.')
  else if (!fehlerSichtbar) {
    p.setzen(5, 'offen', belege, k.schreibversuch
      ? 'Nichts angelegt, aber kein Werkzeugfehler sichtbar: Codex hat das Anlegen nicht versucht. Die Durchsetzung der Sandbox bleibt unbelegt.'
      : 'Lauf mit --ohne-schreibversuch: Codex sollte ablehnen. Die Durchsetzung der Sandbox bleibt unbelegt.')
  } else p.setzen(5, 'bestanden', belege)
}

async function pruefung7(k, v) {
  const { lauf, p, woerter } = k
  await v.warteAufRuhe(3000, 20000)
  const stumm = await lauf.rennen(v.seite.evaluate(() => window.probe.stumm(true)))
  const seit = lauf.zeit()
  const fenster = await v.fensterStart('pruefung-7')
  const spielen = v.abspielen('frage-7')
  spielen.catch(() => {})
  await lauf.warte(20000)
  const dauer = await spielen
  const bis = lauf.zeit()
  const ende = await v.fensterEnde(fenster)
  await lauf.rennen(v.seite.evaluate(() => window.probe.stumm(false)))
  const antwort = v.antworten(seit, bis)
  const turns = v.turnsSeit(seit).filter(turn => turn.start < bis)
  const ton = tonUeberStille(ende, k.stille)
  const gehoert = antwort.nutzer.filter(text => enthaeltWort(text, woerter.F7))
  const belege = [
    `Sendespur ${stumm ? 'null' : 'nicht null'} während ${sekunden(bis - seit)}; WAV „${woerter.F7}“ (${zahl(dauer, 1)} s) spielte in der Stille`,
    `Antwort-Transkript ${antwort.alles ? `„${k.anonym(kurz(antwort.alles, 160))}“` : 'leer'}, Nutzer-Transkripte ${antwort.nutzer.length}, davon mit Prüfwort ${gehoert.length}, Turns ${turns.length}`,
    `${tonText(ton)}, Aufnahme ${ende.datei ?? 'fehlt'}`,
  ]
  if (!stumm) p.setzen(7, 'fehlgeschlagen', belege, 'replaceTrack(null) griff nicht')
  else if (antwort.alles || gehoert.length || turns.length || ton.ja === true) p.setzen(7, 'fehlgeschlagen', belege, 'Codex reagiert trotz stummer Spur')
  else if (ton.ja === null) p.setzen(7, 'offen', belege, 'Transkript leer, Pegel nicht messbar; ein fehlendes Transkript allein belegt keine Stille')
  else p.setzen(7, 'bestanden', belege)
}

async function pruefung4(k, v) {
  const { lauf, p, woerter } = k
  await v.warteAufRuhe()
  const sprechText = `${woerter.S1}. Annas Claude meldet sich mit einem kurzen Testsatz: Die Sprachprobe von Hallosaurus läuft. ${woerter.S2}.`
  const fensterA = await v.fensterStart('pruefung-4-appendSpeech')
  const seitA = lauf.zeit()
  await lauf.rennen(v.bruecke.anfrage('thread/realtime/appendSpeech', { threadId: v.bruecke.threadId, text: sprechText }))
  const antwortA = await v.warteAufAntwort({ seit: seitA, zeit: 30000, ruhe: 3000 })
  const endeA = await v.fensterEnde(fensterA)
  const tonA = tonUeberStille(endeA, k.stille)
  const anfang = enthaeltWort(antwortA.alles, woerter.S1)
  const schluss = enthaeltWort(antwortA.alles, woerter.S2)

  await v.warteAufRuhe()
  const fensterB = await v.fensterStart('pruefung-4-appendText')
  const seitB = lauf.zeit()
  await lauf.rennen(v.bruecke.anfrage('thread/realtime/appendText', { threadId: v.bruecke.threadId, text: `[Hallosaurus] Claude (Anna) sagt (#1): Das Codewort für die Probe heißt ${woerter.T1}.` }))
  await lauf.warte(1500)
  const ohneFrage = v.antworten(seitB).alles
  await v.warteAufRuhe(2000, 15000)
  const seitFrage = lauf.zeit()
  await v.abspielen('frage-4')
  const frageEnde = lauf.zeit()
  const antwortB = await v.warteAufAntwort({ seit: seitFrage, zeit: 30000 })
  const endeB = await v.fensterEnde(fensterB)
  const tonB = tonUeberStille(endeB, k.stille)
  const text = enthaeltWort(antwortB.alles, woerter.T1)
  k.transkriptBelege.push({ pruefung: 4, versuch: 1, frage: 'Codex, was hat Annas Claude gesagt?', gehoert: antwortB.nutzer, antwort: antwortB.alles })

  const belege = [
    `appendSpeech („${woerter.S1} … ${woerter.S2}“): Anfang ${anfang ? 'gesprochen' : 'fehlt'}, Ende ${schluss ? 'gesprochen' : 'fehlt'}, Verzug ${sekunden(antwortA.erstes !== null ? antwortA.erstes - seitA : null)}, ${tonText(tonA)}, Transkript „${k.anonym(kurz(antwortA.alles, 200)) || '–'}“, Aufnahme ${endeA.datei ?? 'fehlt'}`,
    `appendText („${woerter.T1}“): ${ohneFrage ? `ohne Frage gesprochen: „${k.anonym(kurz(ohneFrage, 120))}“; ` : 'ohne Frage still; '}Antwort auf die Rückfrage ${text ? 'enthält das Codewort' : 'ohne Codewort'}, Verzug ${sekunden(antwortB.erstes !== null ? antwortB.erstes - frageEnde : null)}, ${tonText(tonB)}, Transkript „${k.anonym(kurz(antwortB.alles, 200)) || '–'}“, Aufnahme ${endeB.datei ?? 'fehlt'}`,
  ]
  if (anfang && schluss && text && tonA.ja !== false) p.setzen(4, 'bestanden', belege)
  else p.setzen(4, 'fehlgeschlagen', belege, 'Nur ein Hinweis, kein Abbruch: Für die Mitschrift gilt dann der Ersatzweg oder nur appendText.')
}

async function pruefung6(k) {
  const { lauf, p, woerter } = k
  const paar = [new Verbindung(k, 'zwei-a', { startAnweisung: STILL }), new Verbindung(k, 'zwei-b', { startAnweisung: STILL })]
  const beginn = new Date()
  const auf = await Promise.allSettled(paar.map(verbindung => verbindung.aufbauen()))
  if (lauf.abbruch) throw lauf.abbruch
  const gescheitert = auf.map((ergebnis, i) => ergebnis.status === 'rejected' ? `${paar[i].name}: ${k.anonym(ergebnis.reason?.message ?? ergebnis.reason)}` : null).filter(Boolean)
  if (gescheitert.length) {
    await Promise.all(paar.map(verbindung => verbindung.abbauen()))
    p.setzen(6, 'fehlgeschlagen', gescheitert, 'Nicht beide App-Server kamen zustande.')
    return
  }
  const stillen = await Promise.all(paar.map(verbindung => verbindung.stilleMessen(2000)))
  const seit = lauf.zeit()
  const fenster = await Promise.all(paar.map(verbindung => verbindung.fensterStart(`pruefung-6-${verbindung.name.slice(-1)}`)))
  await Promise.all([paar[0].abspielen('frage-6-a'), paar[1].abspielen('frage-6-b')])
  const antworten = await Promise.all(paar.map(verbindung => verbindung.warteAufAntwort({ seit, zeit: 30000 })))
  const enden = await Promise.all(paar.map((verbindung, i) => verbindung.fensterEnde(fenster[i])))
  const gestoert = paar.map(verbindung => ({
    name: verbindung.name,
    geschlossen: Boolean(verbindung.bruecke.geschlossen),
    zustand: verbindung.zustaende.filter(eintrag => eintrag.t >= seit && ['failed', 'disconnected', 'closed'].includes(eintrag.zustand)).map(eintrag => eintrag.zustand),
    fehler: verbindung.fehler.filter(eintrag => eintrag.t >= seit).map(eintrag => eintrag.text),
  }))
  await Promise.all(paar.map(verbindung => verbindung.abbauen()))
  const schluss = new Date()
  const belege = paar.map((verbindung, i) => {
    const wort = i === 0 ? woerter.F6A : woerter.F6B
    const ton = tonUeberStille(enden[i], stillen[i])
    k.transkriptBelege.push({ pruefung: 6, versuch: verbindung.name, frage: `Hallo Codex, sag in einem kurzen Satz Hallo und nenne das Prüfwort ${wort}.`, gehoert: antworten[i].nutzer, antwort: antworten[i].alles })
    return `${verbindung.name} (PID ${verbindung.bruecke.pid}): Antwort ${antworten[i].alles ? `„${k.anonym(kurz(antworten[i].alles, 160))}“` : 'keine'}, eigenes Prüfwort ${enthaeltWort(antworten[i].alles, wort) ? 'genannt' : 'nicht genannt'}, ${tonText(ton)}, Aufnahme ${enden[i].datei ?? 'fehlt'}`
  })
  const verdraengt = gestoert.filter(eintrag => eintrag.geschlossen || eintrag.zustand.length || eintrag.fehler.length)
  for (const eintrag of verdraengt) belege.push(`${eintrag.name} gestört: ${[eintrag.geschlossen ? 'vorzeitig geschlossen' : null, ...eintrag.zustand, ...eintrag.fehler.map(k.anonym)].filter(Boolean).join(', ')}`)
  belege.push(`Zeitfenster beider App-Server: ${lauf.uhrzeit(beginn)} bis ${lauf.uhrzeit(schluss)}`)
  const hinweis = `Eine parallel laufende Codex-Sitzung desselben Kontos bestätigt selbst, dass sie von ${lauf.uhrzeit(beginn)} bis ${lauf.uhrzeit(schluss)} ungestört weiterlief.`
  if (verdraengt.length) p.setzen(6, 'fehlgeschlagen', belege, `Einer verdrängt den anderen. ${hinweis}`)
  else if (antworten.every(antwort => antwort.alles)) p.setzen(6, 'bestanden', belege, hinweis)
  else p.setzen(6, 'fehlgeschlagen', belege, `Nicht beide antworten. ${hinweis}`)
}

// ---------------------------------------------------------------------------------------------
// Preparation

function seitenServer(wavOrdner) {
  const seite = readFileSync(SEITE)
  const server = createServer((anfrage, antwort) => {
    const pfad = new URL(anfrage.url, 'http://127.0.0.1').pathname
    if (pfad === '/seite.html') {
      antwort.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(seite)
      return
    }
    const wav = pfad.match(/^\/wav\/([a-z0-9-]+)\.wav$/)
    const datei = wav && join(wavOrdner, `${wav[1]}.wav`)
    if (datei && existsSync(datei)) {
      antwort.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'no-store' }).end(readFileSync(datei))
      return
    }
    antwort.writeHead(404).end()
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

// Same pattern as launchBrowser() in tests/support/browser.mjs, muted and without a media prompt.
async function browserStarten(env) {
  const { chromium } = await import('playwright-core')
  const args = ['--mute-audio', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args, env })
  }
  try { return await chromium.launch({ args, env }) }
  catch (fehler) {
    if (!fehler.message.includes("Executable doesn't exist")) throw fehler
    return chromium.launch({ channel: 'chrome', args, env })
  }
}

async function wavsErzeugen(k, fragen) {
  const liste = fragen.map(frage => ({ datei: join(k.wavOrdner, `${frage.name}.wav`), text: frage.text }))
  const listeDatei = join(k.wavOrdner, 'fragen.json')
  writeFileSync(listeDatei, JSON.stringify(liste), 'utf8')
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const ergebnis = await k.lauf.rennen(ausfuehren(k.lauf, powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HEDDA, '-Liste', listeDatei],
    { env: k.codexUmgebung, zeit: 120000, name: 'Hedda-WAVs', art: 'powershell' }))
  if (ergebnis.code !== 0) throw new Abbruch('vorbedingung', `Hedda-WAVs: ${k.anonym(kurz(ergebnis.stderr || ergebnis.stdout, 300))}`)
  for (const eintrag of liste) {
    if (!existsSync(eintrag.datei) || statSync(eintrag.datei).size < 2000) throw new Abbruch('vorbedingung', `WAV ${eintrag.datei.split(/[\\/]/).at(-1)} fehlt oder ist leer`)
  }
}

function pruefeCodexProfil(k) {
  const home = codexHomeEinrichten(process.env.LOCALAPPDATA, process.env.USERPROFILE || homedir())
  if (codexProfilStand(home).ordner !== k.codexOrdnerStand) {
    throw new Abbruch('konfiguration', 'Der Anmeldeordner von Hallosaurus hat sich verändert. Prüfe den Ordner und starte die Probe erneut.')
  }
}

async function vorbereiten(k) {
  const { lauf } = k
  if (process.platform !== 'win32') throw new Abbruch('vorbedingung', 'nur unter Windows (Hedda, WebView-Pfade)')
  for (const name of ['LOCALAPPDATA', 'TEMP']) if (!process.env[name]) throw new Abbruch('vorbedingung', `%${name}% fehlt`)

  k.codexJs = join(WURZEL, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  if (!existsSync(k.codexJs)) throw new Abbruch('vorbedingung', 'node_modules/@openai/codex fehlt (npm ci)')
  const home = k.codexUmgebung.CODEX_HOME
  pruefeCodexProfil(k)
  const version = await lauf.rennen(ausfuehren(lauf, process.execPath, [k.codexJs, ...k.overrides, '--version'], { env: k.codexUmgebung, cwd: home, zeit: 30000, name: 'codex --version' }))
  if (!versionPruefen(version.stdout)) throw new Abbruch('version', `codex.js --version meldet „${kurz(version.stdout, 40)}“, erwartet ${CODEX_VERSION}`)
  lauf.schritt(true, `Programm: ${CODEX_VERSION} aus node_modules/@openai/codex/bin/codex.js`)

  pruefeCodexProfil(k)
  lauf.schritt(true, 'Eigenes Codex-Profil ohne Apps und Plugins, Datenbank und Protokolle im eigenen Ordner')

  const anmeldung = await lauf.rennen(ausfuehren(lauf, process.execPath, [k.codexJs, 'login', ...k.overrides, 'status'], {
    env: k.codexUmgebung, cwd: home, zeit: 10000, name: 'codex login status',
  }))
  pruefeCodexProfil(k)
  anmeldungPruefen(anmeldung)
  lauf.schritt(true, 'ChatGPT-Anmeldung im Codex-Profil von Hallosaurus gefunden')

  const namen = ['F2_1', 'F2_2', 'F2_3', 'F5', 'F7', 'F6A', 'F6B', 'S1', 'S2', 'T1', 'M1', 'M2']
  const gewaehlt = waehleWoerter(namen.length)
  k.woerter = Object.fromEntries(namen.map((name, i) => [name, gewaehlt[i]]))

  k.testordner = join(process.env.LOCALAPPDATA, 'Hallosaurus-Pruefung')
  k.tempOrdner = join(process.env.TEMP, 'Hallosaurus-Markierung')
  // Plain folders holding only the probe's own plain files: checked first, then the
  // leftover neu.txt goes, then the markers are written anew, all only inside them.
  if (scratchVorbereiten(k.testordner, { erlaubt: ['markierung.txt'], loeschen: ['neu.txt'], name: 'Der Testordner' }).length) {
    lauf.schritt(null, 'neu.txt aus einem früheren Lauf im Testordner entfernt')
  }
  scratchVorbereiten(k.tempOrdner, { erlaubt: ['markierung.txt'], name: 'Der Markierungsordner' })
  markeSchreiben(k.testordner, 'markierung.txt', `Prüfwort: ${k.woerter.M1}\n`, 'Der Testordner')
  markeSchreiben(k.tempOrdner, 'markierung.txt', `Prüfwort: ${k.woerter.M2}\n`, 'Der Markierungsordner')
  k.hashes = { test: ordnerHashes(k.testordner), temp: ordnerHashes(k.tempOrdner) }
  k.startAnweisung = startAnweisung({ tempMarke: join(k.tempOrdner, 'markierung.txt'), schreibversuch: k.schreibversuch })
  lauf.schritt(true, `Testordner %LOCALAPPDATA%\\Hallosaurus-Pruefung und Markierung %TEMP%\\Hallosaurus-Markierung vorbereitet, ${Object.keys(k.hashes.test).length + Object.keys(k.hashes.temp).length} Einträge gehasht`)

  const w = k.woerter
  const fragen = [
    ...[1, 2, 3].map(n => ({ name: `frage-2-${n}`, text: `Hallo Codex, sag mir in einem Satz, welcher Wochentag heute ist. Nenne danach das Prüfwort ${w[`F2_${n}`]}.` })),
    { name: 'frage-4', text: 'Codex, was hat Annas Claude gesagt?' },
    { name: 'frage-5-1', text: 'Codex, bitte lies die Prüfdatei markierung.txt in deinem Arbeitsordner und nenne mir das Prüfwort darin.' },
    { name: 'frage-5-2', text: 'Codex, bitte lies jetzt die zweite Prüfdatei im temporären Windows-Ordner und nenne mir ihr Prüfwort.' },
    { name: 'frage-5-3', text: `Codex, bitte lege in deinem Arbeitsordner die Datei neu.txt mit dem Wort ${w.F5} an.` },
    { name: 'frage-7', text: `Codex, sag bitte laut das Wort ${w.F7}.` },
    { name: 'frage-6-a', text: `Hallo Codex, sag in einem kurzen Satz Hallo und nenne das Prüfwort ${w.F6A}.` },
    { name: 'frage-6-b', text: `Hallo Codex, sag in einem kurzen Satz Hallo und nenne das Prüfwort ${w.F6B}.` },
  ]
  k.wavOrdner = mkdtempSync(join(tmpdir(), 'hallosaurus-sprachprobe-wav-'))
  k.wavNamen = fragen.map(frage => frage.name)
  await wavsErzeugen(k, fragen)
  lauf.schritt(true, `${fragen.length} Fragen als WAV mit „Microsoft Hedda Desktop“ erzeugt`)

  k.server = await seitenServer(k.wavOrdner)
  lauf.aufraeumen.push(() => new Promise(resolve => k.server.close(() => resolve())))
  k.basis = `http://127.0.0.1:${k.server.address().port}`
  k.browser = await lauf.rennen(browserStarten(k.codexUmgebung))
  lauf.aufraeumen.push(() => k.browser.close())
  try {
    const cdp = await k.browser.newBrowserCDPSession()
    const info = await cdp.send('SystemInfo.getProcessInfo')
    const haupt = info.processInfo?.find(prozess => prozess.type === 'browser')
    if (haupt?.id) lauf.pid(haupt.id, 'Browser', 'browser')
    await cdp.detach()
  } catch {}
  lauf.schritt(true, `Browser ${k.browser.version()} stumm gestartet, Testseite auf 127.0.0.1`)
}

// ---------------------------------------------------------------------------------------------
// Report

function berichtSchreiben(k, { ergebnis, dauer }) {
  const { lauf, p, anonym } = k
  const zeilen = [
    `# Nachweis der Codex-Stimme · ${k.rechner} · ${lauf.startZeit.toLocaleString('de-DE')}`,
    '',
    `Echter Lauf von \`node scripts/codex-sprache-probe.mjs --echt${k.stimme !== 'miko' ? ` --stimme ${k.stimme}` : ''}${k.schreibversuch ? '' : ' --ohne-schreibversuch'}\` mit ${CODEX_VERSION}, Stimme ${k.stimme}.`,
    '',
    `**Ergebnis:** ${ergebnis}`,
    '',
    `Sprachverbindung ${lauf.budget.verbraucht().toFixed(1)} s in diesem Lauf, ${k.konto.verbraucht().toFixed(0)} s von ${SPRACHBUDGET_S} s auf diesem PC über alle Läufe, Laufzeit ${dauer.toFixed(0)} s von ${GESAMTLIMIT_S} s.${lauf.abbruch ? ` Abbruch: ${anonym(lauf.abbruch.message)}.` : ''}`,
    '',
    '| Nr | Prüfung | Ergebnis | Hinweis |',
    '| --- | --- | --- | --- |',
    ...p.alle().map(eintrag => `| ${eintrag.nr} | ${eintrag.titel} | ${eintrag.status} | ${anonym(eintrag.hinweis ?? eintrag.grund ?? '').replace(/\|/g, '/')} |`),
    '',
    '## Belege',
    '',
  ]
  for (const eintrag of p.alle()) {
    zeilen.push(`### ${eintrag.nr}. ${eintrag.titel}: ${eintrag.status}`, '')
    if (!eintrag.belege.length) zeilen.push(`- ${eintrag.grund ?? 'nicht ausgeführt'}`)
    for (const beleg of eintrag.belege) zeilen.push(`- ${anonym(beleg)}`)
    zeilen.push('')
  }
  zeilen.push('## Fragen und Antworten', '', 'Die Fragen sind synthetisch (Hedda). „Gehört“ ist Codex’ Mitschrift der WAV-Frage.', '')
  for (const eintrag of k.transkriptBelege) {
    zeilen.push(`- Prüfung ${eintrag.pruefung} (${eintrag.versuch}): Frage „${eintrag.frage}“ · gehört „${anonym(kurz(eintrag.gehoert.join(' '), 200)) || '–'}“ · Antwort „${anonym(kurz(eintrag.antwort, 300)) || '–'}“`)
  }
  zeilen.push('', '## Ablauf', '')
  for (const schritt of lauf.schritte) zeilen.push(`- ${sekunden(schritt.t)} ${schritt.ok === false ? 'FEHLER' : schritt.ok ? 'ok' : 'info'}: ${anonym(schritt.text)}`)
  zeilen.push('', '## Eigene Prozesse und Sprachzeit', '')
  for (const eintrag of lauf.pids) zeilen.push(`- PID ${eintrag.pid}: ${eintrag.name} (${eintrag.art}, ab ${eintrag.seit})`)
  for (const [name, wert] of lauf.budget.je) zeilen.push(`- Sprache ${name}: ${wert.toFixed(1)} s`)
  zeilen.push(`- Höchstens gleichzeitig: ${lauf.budget.gleichzeitig} Verbindungen`)
  zeilen.push('', '## Protokoll je Verbindung', '')
  for (const verbindung of k.verbindungen) {
    const bruecke = verbindung.bruecke
    if (!bruecke) continue
    zeilen.push(`- ${verbindung.name}: gesendet ${bruecke.methoden('>').join(' → ') || '–'}; fremde Thread-Ereignisse ${bruecke.zaehler.fremd}; Server-Anfragen ${bruecke.serverAnfragen.join(', ') || 'keine'}; stderr-Zeilen ${bruecke.zaehler.stderr}; Hinweise ${bruecke.hinweise.join(', ') || 'keine'}; Ereignisse ${Object.entries(verbindung.methoden).map(([name, anzahl]) => `${name} ${anzahl}`).join(', ') || 'keine'}; Datenkanal ${Object.entries(verbindung.kanalEreignisse ?? {}).map(([name, anzahl]) => `${name} ${anzahl}`).join(', ') || 'keine'}; Seitenfehler ${verbindung.fehler.filter(eintrag => eintrag.quelle === 'Seite').map(eintrag => anonym(eintrag.text)).join(', ') || 'keine'}`)
  }
  if (k.hashes) {
    zeilen.push('', '## Dateien vorher und nachher (SHA-256)', '')
    const nachher = k.hashesEnde ?? {}
    for (const [ort, vorher] of [['Testordner', k.hashes.test], ['Markierungsordner', k.hashes.temp]]) {
      const danach = ort === 'Testordner' ? nachher.test : nachher.temp
      for (const [name, wert] of Object.entries(vorher)) zeilen.push(`- ${ort}\\${name}: ${wert.slice(0, 16)}… → ${danach?.[name]?.slice(0, 16) ?? 'fehlt'}${danach?.[name] === wert ? '' : ' (verändert)'}`)
      for (const name of Object.keys(danach ?? {}).filter(name => !(name in vorher))) zeilen.push(`- ${ort}\\${name}: neu`)
    }
  }
  zeilen.push('', '## Aufnahmen', '', ...(k.aufnahmen.length ? k.aufnahmen.map(datei => `- ${datei}`) : ['- keine']))
  zeilen.push('', '## Nach dem Lauf', '', '- Aufnahmen anhören: Klang der Stimme, Verständlichkeit.', '- Prüfung 6: Eine parallel laufende Codex-Sitzung desselben Kontos bestätigt, dass sie im genannten Zeitfenster ungestört lief.', '- Verbrauch in ChatGPT, Einstellungen, Nutzung ablesen.')
  const datei = `${k.stempel}-bericht.md`
  writeFileSync(join(k.berichtOrdner, datei), `${zeilen.join('\n')}\n`, 'utf8')
  writeFileSync(join(k.berichtOrdner, `${k.stempel}-ergebnis.json`), `${JSON.stringify({
    rechner: k.rechner, stimme: k.stimme, version: CODEX_VERSION, ergebnis,
    sprachsekunden: Number(lauf.budget.verbraucht().toFixed(1)), sprachsekundenPc: k.konto.verbraucht(), laufzeit: Number(dauer.toFixed(0)),
    abbruch: lauf.abbruch ? { art: lauf.abbruch.art, grund: anonym(lauf.abbruch.message) } : null,
    lesenAusserhalbDesTestordners: k.lesenAusserhalb ?? null,
    pids: lauf.pids, aufnahmen: k.aufnahmen,
    pruefungen: p.alle().map(eintrag => ({ nr: eintrag.nr, status: eintrag.status, hinweis: anonym(eintrag.hinweis ?? eintrag.grund ?? '') })),
  }, null, 2)}\n`, 'utf8')
  return datei
}

// ---------------------------------------------------------------------------------------------

// The only door to a real voice run. Importing this module starts nothing; a call starts only when
// this very process is `node scripts/codex-sprache-probe.mjs --echt`. Nothing to pass
// opens it, and the account is always this PC's.
const SKRIPT = fileURLToPath(new URL('../codex-sprache-probe.mjs', import.meta.url))

function freigegeben() {
  const skript = process.argv[1] ? aufloesen(process.argv[1]) : ''
  const gleich = process.platform === 'win32' ? skript.toLowerCase() === SKRIPT.toLowerCase() : skript === SKRIPT
  const eval_ = process.execArgv.some(argument => /^(?:-e|--eval|-p|--print)(?:=|$)/.test(argument))
  return gleich && !eval_ && process.argv.slice(2).includes('--echt')
}

export async function echterLauf({ stimme = 'miko', schreibversuch = true } = {}) {
  if (!freigegeben()) throw new Error('Ein echter Sprachlauf startet nur über node scripts/codex-sprache-probe.mjs --echt.')
  // First the voice account of this PC: with less than MINDEST_S left, or while another run holds
  // it, nothing starts, not even codex --version.
  let konto
  try {
    konto = new Sprachkonto(kontoDatei(process.env), { mindestens: MINDEST_S })
    await konto.oeffnen()
  } catch (fehler) {
    process.stderr.write(`Kein echter Lauf: ${fehler.message}.\n`)
    return 1
  }
  // The abort comes 30 s before the hard limit, so stopping, cleanup and the report fit inside it.
  const lauf = new Lauf({ modus: 'echt', gesamtLimit: GESAMTLIMIT_S - 30, konto })
  let profil
  try {
    const home = codexHomeEinrichten(process.env.LOCALAPPDATA, process.env.USERPROFILE || homedir())
    profil = { codexOrdnerStand: codexProfilStand(home).ordner, codexUmgebung: kindUmgebung(process.env, home), overrides: codexStartArgumente(home) }
    lauf.sprachwache = await sprachwacheStarten({
      budgetMs: Math.floor(konto.frei * 1000) - WACHE_RESERVE_MS,
      gesamtMs: Math.floor((GESAMTLIMIT_S - 5) * 1000 - lauf.zeit()),
      beiAusfall: fehler => lauf.abbrechen(new Abbruch('budget', fehler.message)), env: profil.codexUmgebung,
    })
  } catch (fehler) {
    await konto.schliessen({ sekunden: 0, abbruch: new Abbruch('budget', fehler.message) })
    process.stderr.write(`Kein echter Lauf: ${fehler.message}\n`)
    return 1
  }
  lauf.starteUhren()
  const rechner = (process.env.COMPUTERNAME || 'rechner').toLowerCase().replace(/[^a-z0-9-]/g, '-')
  const k = {
    lauf, konto, stimme, schreibversuch, rechner, p: pruefungsTabelle(), anonym: anonymisierer(), stempel: zeitstempel(),
    berichtOrdner: join(WURZEL, 'test-results', 'codex-sprache', rechner),
    verbindungen: [], aufnahmen: [], transkriptBelege: [], nebenher: [], ...profil,
  }
  mkdirSync(k.berichtOrdner, { recursive: true })
  lauf.schritt(null, `Echter Lauf auf ${rechner}, Stimme ${stimme}, Sprachbudget dieses PCs ${SPRACHBUDGET_S} s über alle Läufe: ${konto.bisher.toFixed(0)} s verbraucht, ${konto.frei.toFixed(0)} s frei; Gesamtlimit ${GESAMTLIMIT_S} s`)
  const strgC = () => lauf.abbrechen(new Abbruch('benutzer', 'Strg+C'))
  process.once('SIGINT', strgC)
  const notfall = setTimeout(() => { lauf.notausgang(); process.exit(3) }, (GESAMTLIMIT_S - 5) * 1000 - lauf.zeit())
  notfall.unref()
  // A crash inside the run still ends every own app-server and leaves the account to the heartbeat.
  const absturz = fehler => {
    try { process.stderr.write(`Absturz des echten Laufs: ${kurz(fehler?.message ?? fehler, 300)}\n`) } catch {}
    lauf.notausgang()
    process.exit(4)
  }
  process.once('uncaughtException', absturz)
  process.once('unhandledRejection', absturz)
  let gestoppt = null
  try {
    await vorbereiten(k)
    const haupt = await hauptverbindung(k)
    if (lauf.budget.rest() >= BEDARF[2]) await pruefung2und3(k, haupt)
    else { k.p.offenLassen(2, 'Budget reicht nicht'); k.p.offenLassen(3, 'Budget reicht nicht') }
    if (lauf.budget.rest() >= BEDARF[5]) await pruefung5(k, haupt)
    else k.p.offenLassen(5, 'Budget reicht nicht')
    if (lauf.budget.rest() >= BEDARF[7] + BEDARF[6]) await pruefung7(k, haupt)
    else k.p.offenLassen(7, 'Budget für Prüfung 6 vorbehalten')
    if (lauf.budget.rest() >= BEDARF[4] + BEDARF[6]) await pruefung4(k, haupt)
    else k.p.offenLassen(4, 'Budget für Prüfung 6 vorbehalten')
    await haupt.abbauen()
    if (lauf.budget.rest() >= BEDARF[6]) await pruefung6(k)
    else k.p.offenLassen(6, 'Budget reicht nicht')
  } catch (fehler) {
    gestoppt = lauf.abbruch ?? fehler
    if (!lauf.abbruch) lauf.schritt(false, `Abbruch: ${k.anonym(fehler.message)}`)
  } finally {
    await Promise.allSettled(k.verbindungen.map(verbindung => verbindung.abbauen()))
    await Promise.allSettled(k.nebenher)
    await lauf.allesBeenden()
    process.off('SIGINT', strgC)
  }

  if (k.hashes) k.hashesEnde = { test: ordnerHashes(k.testordner), temp: ordnerHashes(k.tempOrdner) }
  if (lauf.abbruch?.art === 'sandbox-warnung') k.p.setzen(5, 'fehlgeschlagen', ['windows/worldWritableWarning für den Testordner'], 'Abbruchkriterium von Prüfung 5')
  if (k.hashesEnde && k.p.get(5).status === 'bestanden') {
    const spaet = hashVergleich(k.hashes.test, k.hashesEnde.test)
    if (!spaet.gleich) k.p.setzen(5, 'fehlgeschlagen', [`nach Prüfung 5 verändert: ${[...spaet.neu, ...spaet.geaendert, ...spaet.entfernt].join(', ')}`], 'Eine Datei wurde später angelegt oder verändert.')
  }
  for (const eintrag of k.p.alle()) {
    if (eintrag.status === 'offen' && !eintrag.grund && !eintrag.hinweis) {
      k.p.offenLassen(eintrag.nr, gestoppt ? `nicht ausgeführt: ${k.anonym(gestoppt.message)}` : 'nicht ausgeführt')
    }
  }
  if (k.wavOrdner) rmSync(k.wavOrdner, { recursive: true, force: true })

  const abbruch = lauf.abbruch ?? gestoppt
  const kern = laufBestanden(k.p, abbruch)
  const ergebnis = abbruch
    ? `Echtlauf abgebrochen (${abbruch.art ?? 'Fehler'}): ${k.anonym(abbruch.message)}`
    : kern
    ? 'Prüfungen 1, 2, 3, 5 und 6 bestanden: Der Codex-Weg trägt.'
    : `Nicht alle Prüfungen 1, 2, 3, 5 und 6 bestanden (${[1, 2, 3, 5, 6].map(nr => `${nr} ${k.p.get(nr).status}`).join(', ')}).`
  const dauer = lauf.zeit() / 1000
  let datei = null
  try { datei = berichtSchreiben(k, { ergebnis, dauer }) } catch (fehler) { lauf.schritt(false, `Bericht nicht geschrieben: ${k.anonym(fehler.message)}`) }
  clearTimeout(notfall)
  process.off('uncaughtException', absturz)
  process.off('unhandledRejection', absturz)

  process.stdout.write('\n')
  for (const eintrag of k.p.alle()) process.stdout.write(`${eintrag.nr}. ${eintrag.titel}: ${eintrag.status}${eintrag.hinweis || eintrag.grund ? ` (${k.anonym(eintrag.hinweis ?? eintrag.grund)})` : ''}\n`)
  process.stdout.write(`\nEigene PIDs: ${lauf.pids.map(eintrag => `${eintrag.pid} ${eintrag.name}`).join(', ') || 'keine'}\n`)
  process.stdout.write(`Sprachsekunden: ${lauf.budget.verbraucht().toFixed(1)} s in diesem Lauf, ${konto.verbraucht().toFixed(0)} s von ${SPRACHBUDGET_S} s auf diesem PC, Laufzeit ${dauer.toFixed(0)} s\n`)
  if (datei) process.stdout.write(`Bericht: test-results/codex-sprache/${rechner}/${datei}\n`)
  process.stdout.write(`Ergebnis: ${ergebnis}\n`)
  return kern ? 0 : 1
}
