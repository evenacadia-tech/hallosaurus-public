// Stand-in for `codex app-server --stdio` of codex-cli 0.172.0 (docs/anrufe.md 7b,
// "JSON-RPC-Beispielfolge"). It answers the line-based JSON-RPC dialect without any network and
// without a login. The Rust tests of src-tauri/src/codex.rs and the dry run of
// scripts/codex-sprache-probe.mjs start it with node.
//
// CODEX_ERSATZ (JSON) changes the answers:
//   konto      'chatgpt' (default) | 'apiKey' | null (signed out)
//   sandbox    'readOnly' (default) | another type | null (field missing)
//   approval   'never' (default) | another policy | null (field missing)
//   provider   'openai' (default) | another provider | null (field missing)
//   cwd        effective cwd reported by thread/start (default: the requested one)
//   stimmen    voices.v3 (default: the 0.172.0 list)
//   mcp        names of active MCP servers in mcpServerStatus/list (default: none)
//   isoliertesProfil  expected CODEX_HOME. Model the developer MCP and the default Apps and plugins.
//   mcpNachStart  names that appear in mcpServerStatus/list only after thread/start
//   config     extra fields of the effective config that config/read reports
//   warnung    true or a list of paths: windows/worldWritableWarning (without threadId) right after
//              thread/start; true reports C:\Ersatz
//   kontingent how a quota sign arrives: thread/realtime/start fails with the
//              text HTTP 429 ('start'), with JSON-RPC code 429 only ('start-code') or with an HTTP
//              status in codexErrorInfo only ('start-http'); or the first speech or text input
//              brings an error notification with text ('gespraech') or with codexErrorInfo only
//              ('gespraech-info'), a failed turn ('turn'), thread/realtime/error ('realtime'),
//              thread/realtime/closed ('geschlossen'), exhausted rate limits ('grenzen') or a 429
//              line on stderr ('stderr')
//   langsam    milliseconds before account/read is answered
//   fremd      true: thread/realtime/start also sends events of a foreign thread
//   haengt     true: no answer to thread/realtime/stop and no exit when stdin closes
//   version    reported by --version (default 0.172.0)
//   versionHaengt  true: --version starts a grandchild that holds stdout open, writes both pids to
//              protokoll and never answers
//   configFehlt    true: config/read answers without its config object
//   mcpOhneDaten   true: mcpServerStatus/list answers without its data list
//   mcpWeiter      true: mcpServerStatus/list says there is a further page (nextCursor)
//   turnBleibt     true: turn/interrupt is acknowledged, but the turn never ends
//   spaet429       { methode, ms }: that method gets the JSON-RPC error 429 only after ms, and the
//              stand-in stays until then even when stdin closes
//   startStderr  neutral start error, with this quota identifier on stderr only at process exit
//   protokoll  file that gets one JSON line per received message, plus a start line with the
//              names of the credential variables present in the environment (never values)
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const V3 = ['juniper', 'maple', 'spruce', 'ember', 'vale', 'breeze', 'arbor', 'sol', 'cove', 'marin', 'aube', 'bubbie',
  'haetsal', 'hanul', 'himari', 'leher', 'miko', 'neer', 'porto', 'rindo', 'rio', 'rivage', 'selva', 'sonna', 'tinta', 'viola']
const modus = {
  konto: 'chatgpt', sandbox: 'readOnly', approval: 'never', provider: 'openai', cwd: undefined, stimmen: V3,
  mcp: [], mcpNachStart: [], config: {}, warnung: false, kontingent: null, langsam: 0, fremd: false, haengt: false,
  version: '0.172.0', protokoll: null, versionHaengt: false, configFehlt: false, mcpOhneDaten: false,
  mcpWeiter: false, turnBleibt: false, spaet429: null,
  ...JSON.parse(process.env.CODEX_ERSATZ || '{}'),
}

if (process.argv.includes('--version') && modus.versionHaengt) {
  const enkel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'] })
  if (modus.protokoll) appendFileSync(modus.protokoll, JSON.stringify({ version: process.pid, enkel: enkel.pid }) + '\n')
  // Holds the module here for good, so nothing of the app-server part below runs.
  await new Promise(() => setInterval(() => {}, 1000))
} else if (process.argv.includes('--version')) {
  process.stdout.write(`codex-cli ${modus.version}\n`)
  process.exit(0)
}

const protokoll = eintrag => { if (modus.protokoll) appendFileSync(modus.protokoll, JSON.stringify(eintrag) + '\n') }
const argumente = process.argv.slice(2)
const deaktiviert = name => argumente.some((arg, index) => arg === '-c' && argumente[index + 1] === `features.${name}=false`)
const werkzeuge = []
if (modus.isoliertesProfil) {
  if (process.env.CODEX_HOME !== modus.isoliertesProfil) werkzeuge.push('node_repl')
  if (!deaktiviert('apps')) werkzeuge.push('codex_apps')
  if (!deaktiviert('plugins')) werkzeuge.push('codex_app', 'cua_repl')
}
const VERDAECHTIG = /^(OPENAI_|CODEX_(?!HOME$|ERSATZ$)|AZURE_OPENAI_)|BEARER|^CLAUDE/i
protokoll({
  start: process.pid, args: argumente, codexHome: process.env.CODEX_HOME,
  env: Object.keys(process.env).filter(name => VERDAECHTIG.test(name)).sort(),
})

const senden = nachricht => process.stdout.write(JSON.stringify(nachricht) + '\n')
const antwort = (id, result) => senden({ id, result })
const fehler = (id, code, message) => senden({ id, error: { code, message } })
const melden = (method, params) => senden({ method, params })
const threads = new Set()
let naechsterThread = 0
let initialisiert = false
let gestartet = false

function threadStart(id, params) {
  const thread = `thr_ersatz_${++naechsterThread}`
  threads.add(thread)
  const result = { thread: { id: thread }, cwd: modus.cwd ?? params.cwd, model: 'gpt-ersatz' }
  if (modus.provider !== null) result.modelProvider = modus.provider
  if (modus.approval !== null) result.approvalPolicy = modus.approval
  if (modus.sandbox !== null) result.sandbox = { type: modus.sandbox }
  antwort(id, result)
  gestartet = true
  if (modus.warnung) {
    const samplePaths = Array.isArray(modus.warnung) ? modus.warnung : ['C:\\Ersatz']
    melden('windows/worldWritableWarning', { samplePaths, extraCount: 0, failedScan: false })
  }
}

function realtimeStart(id, params) {
  const { threadId, version, transport, outputModality } = params ?? {}
  if (!threads.has(threadId)) return fehler(id, -32602, 'unknown thread')
  if (version !== 'v3' || outputModality !== 'audio' || transport?.type !== 'webrtc' || !transport.sdp) {
    return fehler(id, -32602, 'v3, audio and webrtc with an offer expected')
  }
  if (modus.kontingent === 'start') return fehler(id, -32603, 'realtime start failed: HTTP 429 Too Many Requests')
  if (modus.startStderr) return fehler(id, -32603, 'realtime start failed')
  if (modus.kontingent === 'start-code') return fehler(id, 429, 'request failed')
  if (modus.kontingent === 'start-data') return senden({ id, error: { code: -32603, message: 'request failed', data: 'HTTP 429' } })
  if (modus.kontingent === 'start-http') {
    return senden({ id, error: { code: -32603, message: 'realtime start failed', data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } } } })
  }
  antwort(id, {})
  if (modus.fremd) {
    melden('thread/realtime/sdp', { threadId: 'thr_fremd', sdp: 'v=0 fremd' })
    melden('thread/realtime/transcript/done', { threadId: 'thr_fremd', role: 'assistant', text: 'Fremder Thread' })
  }
  melden('thread/realtime/started', { threadId, realtimeSessionId: 'rs_ersatz', version: 'v3' })
  melden('thread/realtime/sdp', { threadId, sdp: 'v=0\r\no=ersatz 1 1 IN IP4 127.0.0.1\r\ns=ersatz\r\n' })
}

// A text or speech input makes the stand-in hear the humans (role user, which the bridge must
// drop) and answer in a turn of its own (role assistant).
let turn = 0
function eingabe(id, params) {
  if (!threads.has(params?.threadId)) return fehler(id, -32602, 'unknown thread')
  antwort(id, {})
  const { threadId, text } = params
  const turnId = `turn_ersatz_${++turn}`
  const neutral = { message: 'The request could not be completed.' }
  switch (modus.kontingent) {
    case 'gespraech':
      return melden('error', { threadId, turnId, willRetry: true, error: { message: 'You have hit your usage limit. Try again later.' } })
    case 'gespraech-info':
      return melden('error', { threadId, turnId, willRetry: false, error: { ...neutral, codexErrorInfo: 'usageLimitExceeded' } })
    case 'turn':
      melden('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } })
      return melden('turn/completed', { threadId, turn: { id: turnId, status: 'failed', items: [], error: { ...neutral, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } } } })
    case 'realtime':
      return melden('thread/realtime/error', { threadId, message: 'Rate limit reached for realtime sessions' })
    case 'geschlossen':
      return melden('thread/realtime/closed', { threadId, reason: 'insufficient_quota' })
    case 'grenzen':
      return melden('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300 } } })
    case 'stderr':
      return process.stderr.write('ERROR codex_api::endpoint: unexpected status 429 Too Many Requests\n')
  }
  melden('thread/realtime/transcript/done', { threadId, role: 'user', text: 'Menschensatz, der nie weitergehen darf' })
  melden('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } })
  melden('thread/realtime/transcript/delta', { threadId, role: 'assistant', delta: 'Ersatz: ' })
  melden('thread/realtime/transcript/done', { threadId, role: 'assistant', text: `Ersatz: ${text}` })
}

createInterface({ input: process.stdin }).on('line', zeile => {
  if (!zeile.trim()) return
  let nachricht
  try { nachricht = JSON.parse(zeile) } catch { return protokoll({ kaputt: zeile.slice(0, 80) }) }
  const { id, method, params } = nachricht
  protokoll({ method, params })
  if (method === 'initialized') return
  if (modus.spaet429?.methode === method) return setTimeout(() => fehler(id, 429, 'Too Many Requests'), modus.spaet429.ms)
  if (method !== 'initialize' && !initialisiert) return fehler(id, -32002, 'not initialized')
  switch (method) {
    case 'initialize':
      if (!params?.capabilities?.experimentalApi) return fehler(id, -32602, 'experimentalApi required')
      initialisiert = true
      return antwort(id, { userAgent: 'codex-ersatz', platformFamily: 'windows', platformOs: 'windows' })
    case 'account/read': {
      const konto = { account: modus.konto === null ? null : { type: modus.konto }, requiresOpenaiAuth: true }
      return modus.langsam ? setTimeout(() => antwort(id, konto), modus.langsam) : antwort(id, konto)
    }
    case 'config/read':
      if (modus.configFehlt) return antwort(id, { layers: [], origins: {} })
      return antwort(id, { config: { model_provider: modus.provider, ...modus.config }, layers: [], origins: {} })
    case 'thread/realtime/listVoices':
      return antwort(id, { voices: { v3: modus.stimmen, v2: ['alloy'], v1: ['alloy'] } })
    case 'mcpServerStatus/list':
      if (modus.mcpOhneDaten) return antwort(id, { nextCursor: null })
      return antwort(id, {
        data: [...modus.mcp, ...werkzeuge, ...(gestartet ? modus.mcpNachStart : [])].map(name => ({ name, tools: {}, runtimeStatus: 'running' })),
        nextCursor: modus.mcpCursor ?? (modus.mcpWeiter ? 'seite-2' : null),
      })
    case 'thread/start': return threadStart(id, params ?? {})
    case 'thread/realtime/start': return realtimeStart(id, params)
    case 'thread/realtime/appendText':
    case 'thread/realtime/appendSpeech': return eingabe(id, params)
    case 'turn/interrupt':
      antwort(id, {})
      if (modus.turnBleibt) return
      return melden('turn/completed', { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted', items: [] } })
    case 'thread/realtime/stop':
      if (modus.haengt) return
      antwort(id, {})
      return melden('thread/realtime/closed', { threadId: params.threadId, reason: 'requested' })
    default:
      return fehler(id, -32601, `method not offered by the stand-in: ${method}`)
  }
})

process.stdin.on('end', () => {
  protokoll({ stdin: 'zu' })
  if (modus.haengt) setInterval(() => {}, 60000)
  else if (modus.spaet429) setTimeout(() => process.exit(0), modus.spaet429.ms + 300)
  else if (modus.startStderr) process.stderr.write(`WARN realtime: ${modus.startStderr}\n`, () => process.exit(0))
  else process.exit(0)
})
