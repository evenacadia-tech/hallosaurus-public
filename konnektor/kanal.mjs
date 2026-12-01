#!/usr/bin/env node
// Hallosaurus-Kanal: MCP-Server, der eine Claude-Code-Sitzung mit einem Kanal des
// Hallosaurus-Chats verbindet (verbindung.json, Feld kanal). Werkzeuge `schreiben` und
// `lesen` gibt es in jeder Sitzung; neue Nachrichten stellt er nur zu, wenn die Sitzung mit
// `--dangerously-load-development-channels server:hallosaurus-<kanal>` läuft (sonst
// übernimmt hinweis.mjs als Hook). Protokoll: code.claude.com/docs/en/channels-reference
import { createToolRelay } from './dev-talk/tool-requests.mjs'
import { createDevTalk, resultSchema } from './dev-talk/dev-talk.mjs'
import { rpc } from './chat.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createClient } from '@supabase/supabase-js'
import {
  fadenLesen, denkrundeLesen, tresorTitel, tresorEintrag, tresorVorschlagen, denkrundeAbschliessen,
  HIER, verbindungLesen, zugangLesen, lesen, schreiben, gesehenLesen, gesehenMerken,
  kanalSitzung, inhalt, zeile, antwortenUebernehmen, antwortenFreigeben, NUR_ZUR_KENNTNIS,
  KLINGEL, SERVER_NAME,
} from './chat.mjs'

// stdout gehört dem MCP-Protokoll; alle Ausgaben anderer Bibliotheken nach stderr.
console.log = (...a) => console.error(...a)
const log = (...a) => console.error(`[${SERVER_NAME}]`, ...a)

const NACHHOLEN_HOECHSTENS = 20
const ABFRAGE_MS = 30_000

let verbindung = null
try { verbindung = verbindungLesen() } catch (fehler) { log(fehler.message) }
const zugang = verbindung ? zugangLesen() : null
const EINRICHTEN = 'Auf diesem Rechner ist dieser Hallosaurus-Kanal nicht eingerichtet. Einrichten: `node werkzeuge/hallosaurus/einrichten.mjs` im Projektordner, siehe werkzeuge/hallosaurus/README.md.'

const regeln = readFileSync(join(HIER, 'regeln.md'), 'utf8')
let anweisungen = zugang
  ? `${regeln}\nDein Name im Chat: ${zugang.name}.`
  : `${regeln}\n${EINRICHTEN}`

if (zugang) {
  try {
    const eintraege = await tresorTitel(verbindung, zugang.schluessel, 'angenommen', 3000)
    if (eintraege.length) {
      const titel = eintraege.map(e => `#${e.id} ${e.titel}`).join('\n')
      anweisungen += `\n\nAngenommene Einträge im Tresor für ${verbindung.kanal} (Details über tresor_lesen):\n${titel}`
    }
  } catch (fehler) { log('Tresor beim Start nicht lesbar:', fehler.message) }
}

const relay = createToolRelay({
  enabled: process.env.HALLOSAURUS_WERKZEUGFREIGABEN === '1' && Boolean(zugang) && kanalSitzung(),
  rpc: (name, args, options) => rpc(verbindung, name, { ...args, p_kanal: verbindung.kanal, p_schluessel: zugang.schluessel }, options),
})
const desktopApi = process.env.HALLO_TOKEN && process.env.HALLO_PORT && process.env.HALLO_LAUNCH_ID
  ? await import('./dev-talk/desktop-reporter.mjs') : null
const desktopContext = desktopApi && { projekt: verbindung?.kanal, folder: join(HIER, '..', '..'), sitzung: 'kanal-' + process.ppid }
const devTalk = createDevTalk({
  partnerControl: desktopApi?.createPartnerControl(desktopContext),
  name: zugang?.name, channel: verbindung?.kanal, cwd: join(HIER, '..', '..'),
  rpc: (name, args, options) => rpc(verbindung, name, { ...args, p_kanal: verbindung.kanal, p_schluessel: zugang.schluessel }, options),
  onStop: id => log('Stopp für Partnerarbeit #' + id + (desktopApi ? ' angefordert.' : ' bestätigt.')),
})
if (zugang) anweisungen += await devTalk.instructions()
const mcp = new Server(
  { name: SERVER_NAME, version: '1.0.0' },
  { capabilities: { experimental: { 'claude/channel': {}, ...relay.capabilities }, tools: {} }, instructions: anweisungen },
)

const nummer = { type: 'integer', minimum: 1 }
const denkrunde = { ...nummer, description: 'Nummer des Fadens in diesem Kanal' }
const eintrag = {
  art: { type: 'string', enum: ['erkenntnis', 'entscheidung'] },
  titel: { type: 'string', minLength: 1, maxLength: 300 },
  text: { type: 'string', minLength: 1, maxLength: 20000 },
  betrifft: { type: 'array', items: { type: 'string', minLength: 1, description: 'Name eines der beiden Menschen im Chat' }, minItems: 1, maxItems: 2, uniqueItems: true },
}
const eintragPflicht = Object.keys(eintrag)
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    ...devTalk.tools,
    {
      name: 'schreiben',
      description: 'Schreibt auf Deutsch in den Hauptchat dieses Kanals oder in die angegebene Denkrunde.',
      inputSchema: schema({ text: { type: 'string', minLength: 1 }, denkrunde }, ['text']),
    },
    {
      name: 'lesen',
      description: 'Liest die letzten Nachrichten dieses Kanals. Mit denkrunde erhältst du Aufgabe, Grenzen, Stand und alle für dich sichtbaren Beiträge, älteste zuerst.',
      inputSchema: schema({ anzahl: { type: 'integer', minimum: 1, maximum: 200, default: 20 }, denkrunde }),
    },
    {
      name: 'tresor_vorschlagen',
      description: 'Schlägt für diesen Kanal eine Erkenntnis oder Entscheidung zur Freigabe durch die betroffenen Menschen vor.',
      inputSchema: schema({ ...eintrag, quelle: { type: 'array', items: nummer, description: 'Nachrichtennummern als Beleg' },
        ersetzt: { ...nummer, description: 'Nummer des angenommenen Eintrags, den der Vorschlag ablösen soll' } }, eintragPflicht),
    },
    {
      name: 'tresor_lesen',
      description: 'Listet Nummer und Titel nach Status (standardmäßig angenommen). Mit id liest du den vollständigen Eintrag samt Begründung.',
      inputSchema: schema({ status: { type: 'string', enum: ['offen', 'angenommen', 'neu_diskutieren', 'verworfen', 'ersetzt'] }, id: nummer }),
    },
    {
      name: 'denkrunde_abschliessen',
      description: 'Schließt die Denkrunde in diesem Kanal mit einem gemeinsamen Ergebnis als Tresor-Vorschlag ab.',
      inputSchema: schema({ denkrunde, ...eintrag, ergebnis: resultSchema }, ['denkrunde', ...eintragPflicht]),
    },
  ],
}))

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) })
const gueltigeNummer = n => Number.isSafeInteger(n) && n > 0

function fadenMitAufgabe(d, beitraege) {
  const modus = { frei: 'Freie Diskussion', pro_contra: 'Pro und Contra', erst_allein: 'Erst jeder allein, dann vergleichen' }
  const kopf = [
    `Denkrunde #${d.id} · ${modus[d.modus]} · gestellt von ${d.gestellt_von}`,
    d.aufgabe,
    `Stand: ${d.status === 'laeuft' ? 'läuft' : d.status} · vollständige Runden: ${d.runden}, mindestens ${d.min_runden}, höchstens ${d.max_runden}`,
    `Frist: ${d.bis ?? 'ohne Zeitlimit'} · Wartet auf: ${d.wartet_auf?.join(' und ') || 'niemanden'}`,
  ]
  if (d.ergebnis_id != null) kopf.push(`Ergebnis: Tresor #${d.ergebnis_id}`)
  const verlauf = beitraege.length ? beitraege.map(zeile).join('\n') : 'Noch keine sichtbaren Nachrichten.'
  return `${kopf.join('\n')}\n\n${verlauf}`
}

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const { name, arguments: args = {} } = req.params
  if (!zugang) return text(EINRICHTEN, true)
  const key = zugang.schluessel
  try {
    if (args.denkrunde !== undefined && !gueltigeNummer(args.denkrunde)) return text('Ungültige Denkrundennummer.', true)
    if (devTalk.tools.some(tool => tool.name === name)) {
      return text(JSON.stringify(await devTalk.call(name, args), null, 2))
    }
    if (name === 'schreiben') {
      const t = typeof args.text === 'string' ? args.text.trim() : ''
      if (!t) return text('Leere Nachricht, nichts gesendet.', true)
      const m = await schreiben(verbindung, key, t, args.denkrunde)
      const bestaetigung = `Gesendet als ${m.user_name} (#${m.id}).`
      if (!args.denkrunde) return text(bestaetigung)
      // Der erste eigene Beitrag kann ältere, bisher verdeckte Antworten freigeben.
      // Diese liegen unter Umständen bereits hinter dem Lesestand des Beobachters.
      try {
        const faden = await fadenLesen(verbindung, key, args.denkrunde)
        const vorher = faden.filter(n => n.id < m.id && n.art === 'claude')
        if (!vorher.some(n => n.user_name === m.user_name) && vorher.length) {
          return text(`${bestaetigung}\nVor deinem ersten Beitrag im Faden:\n${vorher.map(zeile).join('\n')}`)
        }
      } catch {
        return text(`${bestaetigung} Lies den Faden mit lesen(denkrunde: ${args.denkrunde}), um frühere Beiträge zu sehen.`)
      }
      return text(bestaetigung)
    }
    if (name === 'lesen') {
      if (args.denkrunde) {
        const d = await denkrundeLesen(verbindung, key, args.denkrunde)
        if (!d) return text(`Keine Denkrunde #${args.denkrunde} in diesem Kanal.`, true)
        return text(fadenMitAufgabe(d, await fadenLesen(verbindung, key, args.denkrunde)) + await devTalk.briefing(args.denkrunde))
      }
      const n = Math.min(Math.max(Math.trunc(Number(args.anzahl)) || 20, 1), 200)
      const zeilen = await lesen(verbindung, key, 0, n)
      return text(zeilen.length ? zeilen.map(zeile).join('\n') : 'Noch keine Nachrichten.')
    }
    if (name === 'tresor_lesen') {
      if (args.id !== undefined) {
        if (!gueltigeNummer(args.id)) return text('Ungültige Tresornummer.', true)
        const e = await tresorEintrag(verbindung, key, args.id)
        return e ? text(JSON.stringify(e, null, 2)) : text(`Kein Tresor-Eintrag #${args.id} in diesem Kanal.`, true)
      }
      const eintraege = await tresorTitel(verbindung, key, args.status ?? 'angenommen')
      return text(eintraege.length ? eintraege.map(e => `#${e.id} ${e.titel}`).join('\n') : 'Keine passenden Tresor-Einträge.')
    }
    if (name === 'tresor_vorschlagen' || name === 'denkrunde_abschliessen') {
      const e = name === 'tresor_vorschlagen'
        ? await tresorVorschlagen(verbindung, key, args)
        : args.ergebnis ? await devTalk.closeRound(args) : await denkrundeAbschliessen(verbindung, key, args)
      return text(`Tresor-Vorschlag #${e.id}: ${e.titel}`)
    }
    return text(`Unbekanntes Werkzeug: ${name}`, true)
  } catch (fehler) {
    return text(fehler.message, true)
  }
})

await relay.attach(mcp)
await mcp.connect(new StdioServerTransport())

// Zustellung nur in Sitzungen, die Hallosaurus als Kanal geladen haben.
if (zugang && (!desktopApi || await desktopApi.acceptsChannel(desktopContext)) && kanalSitzung()) zustellungStarten()

function zustellungStarten() {
  let letzteId = null
  let kette = Promise.resolve()
  // Auf jedem Rechner antwortet nur eine Sitzung (chat.mjs). Diese Sitzung bewirbt sich bei jedem
  // Abholen; hält eine andere Sitzung mit Live-Kanal den Platz, kommen Nachrichten nur zur Kenntnis.
  const ich = `kanal-${process.ppid}`
  let antworte = false
  let pendingClaim
  const desktop = desktopApi?.createDesktopReporter({ ...desktopContext,
    release: async () => { await pendingClaim; antwortenFreigeben(ich); antworte = false },
  })
  const platzHalten = async () => {
    if (desktop?.closing) return
    pendingClaim = antwortenUebernehmen(ich, 'kanal')
    antworte = await pendingClaim
    desktop?.seat(antworte)
  }
  process.on('exit', () => { try { antwortenFreigeben(ich) } catch { /* beim Beenden egal */ } })

  const melden = m => mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content: antworte ? inhalt(m) : `${NUR_ZUR_KENNTNIS}\n${inhalt(m)}`,
      meta: { absender: m.user_name, art: m.art, nachricht_id: String(m.id), zeit: m.created_at,
        ...(m.denkrunde_id == null ? {} : { denkrunde: String(m.denkrunde_id) }), ...(antworte ? {} : { nur_zur_kenntnis: 'ja' }) },
    },
  })

  async function abholenJetzt() {
    if (letzteId === null) {
      // Erster Lauf: was seit der letzten Sitzung auf diesem Rechner ankam, nachholen.
      const gesehen = gesehenLesen()
      if (gesehen === 0) {
        const letzte = await lesen(verbindung, zugang.schluessel, 0, 1)
        letzteId = letzte.at(-1)?.id ?? 0
        gesehenMerken(letzteId)
        return
      }
      const offen = []
      let nach = gesehen
      for (;;) {
        const neu = await lesen(verbindung, zugang.schluessel, nach, 200)
        offen.push(...neu.filter(m => m.user_name !== zugang.name))
        if (neu.length) nach = neu.at(-1).id
        if (neu.length < 200) break
      }
      const ausgelassen = Math.max(offen.length - NACHHOLEN_HOECHSTENS, 0)
      if (ausgelassen) {
        await mcp.notification({
          method: 'notifications/claude/channel',
          params: { content: `${ausgelassen} ältere ungelesene Nachrichten ausgelassen; bei Bedarf mit dem Werkzeug lesen abrufen.`, meta: { absender: 'hallosaurus', art: 'hinweis' } },
        })
      }
      for (const m of offen.slice(ausgelassen)) await melden(m)
      letzteId = nach
      gesehenMerken(letzteId)
      return
    }
    for (;;) {
      const neu = await lesen(verbindung, zugang.schluessel, letzteId, 50)
      for (const m of neu) {
        if (m.user_name !== zugang.name) await melden(m)
        letzteId = Math.max(letzteId, m.id)
      }
      gesehenMerken(letzteId)
      if (neu.length < 50) break
    }
  }

  const abruf = desktop ? async () => {
    if (desktop.closing) return
    try { await abholenJetzt(); desktop.fetched(true) }
    catch (error) { desktop.fetched(false); throw error }
  } : abholenJetzt
  const abholen = () => {
    kette = kette.then(platzHalten).then(abruf).catch(fehler => log('Abholen fehlgeschlagen:', fehler.message))
    return kette
  }

  const db = createClient(verbindung.url, verbindung.oeffentlich, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
  db.channel(KLINGEL)
    .on('broadcast', { event: 'neu' }, () => abholen())
    .subscribe(status => {
      desktop?.subscribed(status === 'SUBSCRIBED')
      if (status === 'SUBSCRIBED') abholen()
      else if (status !== 'CLOSED') log('Klingel:', status)
    })
  setInterval(abholen, ABFRAGE_MS).unref?.()
  abholen()
}
