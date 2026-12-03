import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { dienstAus, GUELTIG_SEKUNDEN, livekitSignierer, tokenAntwort } from '../supabase/functions/gespraech-token/core.mjs'

// The core of the Edge Function without network (docs/anrufe.md, section 6).
const SECRET = 'test-secret-nur-fuer-diesen-test'
const APP = 'http://tauri.localhost'
const env = { LIVEKIT_URL: 'wss://livekit.example.invalid' }
const jetzt = () => 1_764_700_000_123

function teile(token) {
  const [kopf, inhalt, signatur] = token.split('.')
  const lesen = teil => JSON.parse(Buffer.from(teil, 'base64url').toString('utf8'))
  return { kopf: lesen(kopf), inhalt: lesen(inhalt), signatur, signiert: `${kopf}.${inhalt}` }
}
const echt = (token, secret = SECRET) => {
  const { signatur, signiert } = teile(token)
  return createHmac('sha256', secret).update(signiert).digest('base64url') === signatur
}

function anfrage(body, { methode = 'POST', ursprung = APP } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (ursprung) headers.origin = ursprung
  return new Request('https://projekt.supabase.co/functions/v1/gespraech-token', {
    method: methode, headers, body: methode === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  })
}
const datenbankFehler = (message, status = 400) => Object.assign(new Error(message), { status })
const zugang = { gespraech_id: 12, raum: 'hallosaurus-projekt-b-0f7c', name: 'Ben', status: 'laeuft' }

function dienst({ rpc, signieren = livekitSignierer({ apiKey: 'APItest', apiSecret: SECRET, jetzt }), umgebung = env } = {}) {
  const aufrufe = []
  const bedient = rpc ?? (async () => zugang)
  return {
    aufrufe,
    antwort: request => tokenAntwort(request, {
      rpc: async (name, args) => { aufrufe.push([name, args]); return bedient(name, args) },
      signieren, env: umgebung,
    }),
  }
}

test('the signer writes a LiveKit HS256 token that node:crypto verifies', async () => {
  const signieren = livekitSignierer({ apiKey: 'APItest', apiSecret: SECRET, jetzt })
  const rechte = { roomJoin: true, room: 'r1', canPublish: true, canSubscribe: true, canPublishData: true }
  const token = await signieren({ identitaet: 'Anna', name: 'Anna', raum: 'r1', rechte, gueltigSekunden: 7200 })
  const { kopf, inhalt } = teile(token)
  assert.deepEqual(kopf, { alg: 'HS256', typ: 'JWT' })
  assert.equal(echt(token), true)
  assert.equal(echt(token, 'anderes-secret'), false)
  assert.deepEqual(inhalt, { iss: 'APItest', sub: 'Anna', name: 'Anna', nbf: 1_764_700_000, exp: 1_764_700_000 + 7200, video: rechte })
  // Never longer than two hours, whatever the caller asks for.
  const lang = teile(await signieren({ identitaet: 'Ben', name: 'Ben', raum: 'r1', rechte, gueltigSekunden: 99999 })).inhalt
  assert.equal(lang.exp - lang.nbf, GUELTIG_SEKUNDEN)
  assert.throws(() => livekitSignierer({ apiKey: 'APItest', apiSecret: '' }), /LiveKit-Schlüssel fehlen/)
  // Umlauts in a name survive the base64url round trip.
  assert.equal(teile(await signieren({ identitaet: 'Jürgen', name: 'Jürgen', raum: 'r1', rechte })).inhalt.sub, 'Jürgen')
})

test('a participant gets url, token, room and name, and the token carries the call room', async () => {
  const { antwort, aufrufe } = dienst()
  const res = await antwort(anfrage({ schluessel: 'fixture-Ben', gespraech_id: 12 }))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('access-control-allow-origin'), APP)
  assert.equal(res.headers.get('vary'), 'Origin')
  const body = await res.json()
  assert.deepEqual(Object.keys(body).sort(), ['name', 'raum', 'token', 'url'])
  assert.equal(body.url, env.LIVEKIT_URL)
  assert.equal(body.raum, zugang.raum)
  assert.equal(body.name, 'Ben')
  assert.deepEqual(aufrufe, [['hallo_gespraech_zugang', { p_schluessel: 'fixture-Ben', p_kanal: null, p_gespraech: 12 }]])
  assert.equal(echt(body.token), true)
  const { inhalt } = teile(body.token)
  assert.equal(inhalt.sub, 'Ben')
  assert.deepEqual(inhalt.video, { roomJoin: true, room: zugang.raum, canPublish: true, canSubscribe: true, canPublishData: true })
  assert.ok(inhalt.exp - inhalt.nbf <= 7200)
})

test('errors keep the order and codes of section 6, always as JSON with CORS for the app', async () => {
  const fall = async (request, optionen) => {
    const res = await dienst(optionen).antwort(request)
    assert.equal(res.headers.get('access-control-allow-origin'), APP, `CORS bei ${res.status}`)
    const body = res.status === 204 ? null : await res.json()
    if (body) assert.equal(typeof body.fehler, 'string')
    return res.status
  }
  assert.equal(await fall(anfrage(null, { methode: 'GET' })), 405)
  assert.equal(await fall(anfrage(null, { methode: 'GET' }), { umgebung: {} }), 405, 'method before service')
  assert.equal(await fall(anfrage({ schluessel: 'k', gespraech_id: 1 }), { umgebung: {} }), 503)
  assert.equal(await fall(anfrage({ schluessel: 'k', gespraech_id: 1 }), { signieren: null }), 503)
  assert.equal(await fall(anfrage('kein json'), { umgebung: {} }), 503, 'service before body')
  assert.equal(await fall(anfrage('kein json')), 400)
  assert.equal(await fall(anfrage({ gespraech_id: 1 })), 400)
  assert.equal(await fall(anfrage({ schluessel: '', gespraech_id: 1 })), 400)
  assert.equal(await fall(anfrage({ schluessel: 'k', gespraech_id: '12' })), 400)
  assert.equal(await fall(anfrage({ schluessel: 'k', gespraech_id: 1.5 })), 400)
  const db = message => ({ rpc: async () => { throw datenbankFehler(message) } })
  const body = { schluessel: 'k', gespraech_id: 12 }
  assert.equal(await fall(anfrage(body), db('Unbekannter Hallosaurus-Schlüssel.')), 401)
  assert.equal(await fall(anfrage(body), db('Das tun nur die beiden Menschen in ihrer App.')), 403)
  assert.equal(await fall(anfrage(body), db('Kein Gespräch #12 für dich in diesem Kanal.')), 404)
  assert.equal(await fall(anfrage(body), db('Das Gespräch ist vorbei (beendet).')), 409)
  assert.equal(await fall(anfrage(body), db('Erst annehmen, dann beitreten.')), 409)
  assert.equal(await fall(anfrage(body), db('permission denied for function hallo_gespraech_zugang')), 502)
  assert.equal(await fall(anfrage(body), { rpc: async () => { throw new Error('fetch failed') } }), 502, 'unreachable')
  assert.equal(await fall(anfrage(body), { rpc: async () => { throw new Error('Kein Gespräch #12') } }), 502, 'no status, no database answer')
  assert.equal(await fall(anfrage(body), { rpc: async () => null }), 502)
  assert.equal(await fall(anfrage(body), { rpc: async () => ({ raum: '', name: 'Ben' }) }), 502)
  assert.equal(await fall(anfrage(body), { signieren: async () => { throw new Error('kaputt') } }), 502)
  assert.equal(await fall(anfrage(body), { signieren: async () => 42 }), 502)
  // The database text reaches the app for the mapped codes.
  const res = await dienst(db('Erst annehmen, dann beitreten.')).antwort(anfrage(body))
  assert.deepEqual(await res.json(), { fehler: 'Erst annehmen, dann beitreten.' })
})

test('CORS answers only the app origins; a foreign origin gets the same answer without CORS', async () => {
  const { antwort } = dienst()
  for (const ursprung of ['http://tauri.localhost', 'http://localhost:5173']) {
    const vorab = await antwort(anfrage(null, { methode: 'OPTIONS', ursprung }))
    assert.equal(vorab.status, 204)
    assert.equal(vorab.headers.get('access-control-allow-origin'), ursprung)
    assert.equal(vorab.headers.get('vary'), 'Origin')
    assert.equal(vorab.headers.get('access-control-allow-methods'), 'POST, OPTIONS')
    assert.equal(vorab.headers.get('access-control-allow-headers'), 'authorization, x-client-info, apikey, content-type')
  }
  for (const ursprung of ['https://tauri.localhost', 'https://boese.example', null]) {
    const vorab = await antwort(anfrage(null, { methode: 'OPTIONS', ursprung }))
    assert.equal(vorab.status, 204)
    for (const kopf of ['access-control-allow-origin', 'access-control-allow-methods', 'vary']) assert.equal(vorab.headers.get(kopf), null, `${ursprung} ${kopf}`)
    const res = await antwort(anfrage({ schluessel: 'fixture-Ben', gespraech_id: 12 }, { ursprung }))
    assert.equal(res.status, 200, 'the key decides, not CORS')
    assert.equal(res.headers.get('access-control-allow-origin'), null)
    const fehler = await antwort(anfrage('kein json', { ursprung }))
    assert.equal(fehler.status, 400)
    assert.equal(fehler.headers.get('access-control-allow-origin'), null)
  }
  // ANRUF_URSPRUENGE replaces the list.
  const eigen = dienst({ umgebung: { ...env, ANRUF_URSPRUENGE: 'https://a.example, https://b.example' } })
  const a = await eigen.antwort(anfrage({ schluessel: 'k', gespraech_id: 12 }, { ursprung: 'https://b.example' }))
  assert.equal(a.headers.get('access-control-allow-origin'), 'https://b.example')
  const app = await eigen.antwort(anfrage({ schluessel: 'k', gespraech_id: 12 }, { ursprung: APP }))
  assert.equal(app.headers.get('access-control-allow-origin'), null)
})

test('the core never throws and stays free of Deno and npm imports', async () => {
  const kaputt = { method: 'POST', headers: { get() { throw new Error('kaputt') } }, text: async () => { throw new Error('kaputt') } }
  const res = await tokenAntwort(kaputt, { rpc: async () => zugang, signieren: async () => 't', env })
  assert.equal(res.status, 400)
  assert.equal((await tokenAntwort(undefined, {})).status, 405)
  const kern = readFileSync(new URL('../supabase/functions/gespraech-token/core.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(kern, /^\s*import\s|\bDeno\.|npm:|require\(/m)
  const huelle = readFileSync(new URL('../supabase/functions/gespraech-token/index.ts', import.meta.url), 'utf8')
  const importe = huelle.split(/\r?\n/).filter(zeile => /^\s*import\b/.test(zeile)).map(zeile => zeile.trim())
  assert.deepEqual(importe, ["import { dienstAus, tokenAntwort } from './core.mjs'"])
  assert.match(huelle, /SUPABASE_PUBLISHABLE_KEYS/)
  const config = readFileSync(new URL('../supabase/config.toml', import.meta.url), 'utf8')
  assert.match(config, /\[functions\.gespraech-token\]\r?\nverify_jwt = false/)
})

test('without database access or LiveKit setup the service says 503, not 502', async () => {
  const voll = {
    SUPABASE_URL: 'https://projekt.supabase.co', SUPABASE_PUBLISHABLE_KEYS: '{"default":"sb_publishable_x"}',
    LIVEKIT_URL: 'wss://livekit.example.invalid', LIVEKIT_API_KEY: 'APItest', LIVEKIT_API_SECRET: SECRET,
  }
  const status = async umgebung => (await tokenAntwort(anfrage({ schluessel: 'k', gespraech_id: 12 }),
    dienstAus(umgebung, { fetch: async () => { throw new Error('kein Netz im Test') } }))).status
  for (const fehlt of ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEYS', 'LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) {
    assert.equal(await status({ ...voll, [fehlt]: '  ' }), 503, fehlt)
  }
  assert.equal(await status({ ...voll, LIVEKIT_URL: 'https://livekit.example.invalid' }), 503, 'not a WebSocket URL')
  assert.equal(await status({ ...voll, SUPABASE_PUBLISHABLE_KEYS: 'kaputt', SUPABASE_ANON_KEY: 'eyJ.alt' }), 502, 'legacy key used, then no network')
  assert.equal(await status(voll), 502, 'configured, the unreachable database is a 502')
})

test('the database call trims the environment, sends the key only as apikey and gives up after its time limit', async () => {
  const gesehen = []
  const dienst = dienstAus({
    SUPABASE_URL: ' https://projekt.supabase.co/\n', SUPABASE_PUBLISHABLE_KEYS: '{"default":" sb_publishable_x "}',
    LIVEKIT_URL: 'wss://livekit.example.invalid\r\n', LIVEKIT_API_KEY: ' APItest ', LIVEKIT_API_SECRET: `${SECRET}\n`,
  }, {
    fetch: async (url, init) => {
      gesehen.push({ url, init })
      return new Response(JSON.stringify(zugang), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(dienst.env.LIVEKIT_URL, 'wss://livekit.example.invalid')
  const res = await tokenAntwort(anfrage({ schluessel: 'fixture-Ben', gespraech_id: 12 }), dienst)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(echt(body.token), true, 'signed with the trimmed secret')
  assert.equal(teile(body.token).inhalt.iss, 'APItest')
  assert.equal(gesehen[0].url, 'https://projekt.supabase.co/rest/v1/rpc/hallo_gespraech_zugang')
  assert.deepEqual(gesehen[0].init.headers, { 'Content-Type': 'application/json', apikey: 'sb_publishable_x' })
  assert.deepEqual(JSON.parse(gesehen[0].init.body), { p_schluessel: 'fixture-Ben', p_kanal: null, p_gespraech: 12 })
  assert.ok(gesehen[0].init.signal instanceof AbortSignal)

  // A database error keeps its text and status for the mapping in tokenAntwort.
  const fehler = dienstAus({ SUPABASE_URL: 'https://p.supabase.co', SUPABASE_ANON_KEY: 'eyJ.alt', LIVEKIT_URL: 'wss://x', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' }, {
    fetch: async () => new Response(JSON.stringify({ message: 'Kein Gespräch #12 für dich in diesem Kanal.' }), { status: 400 }),
  })
  assert.equal((await tokenAntwort(anfrage({ schluessel: 'k', gespraech_id: 12 }), fehler)).status, 404)

  // A hanging database ends as 502 with JSON and CORS instead of a raw gateway timeout.
  const haengt = dienstAus({ SUPABASE_URL: 'https://p.supabase.co', SUPABASE_ANON_KEY: 'eyJ.alt', LIVEKIT_URL: 'wss://x', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' }, {
    zeitlimitMs: 30,
    // The timer behind AbortSignal.timeout is unref'd, so on its own it keeps no event loop
    // alive: the stand-in holds an ordinary timer until the abort, like a pending socket would.
    fetch: (url, init) => new Promise((_, reject) => {
      const offen = setTimeout(() => {}, 60000)
      init.signal.addEventListener('abort', () => {
        clearTimeout(offen)
        reject(init.signal.reason)
      }, { once: true })
    }),
  })
  const beginn = Date.now()
  const langsam = await tokenAntwort(anfrage({ schluessel: 'k', gespraech_id: 12 }), haengt)
  assert.equal(langsam.status, 502)
  assert.equal(langsam.headers.get('access-control-allow-origin'), APP)
  assert.ok(Date.now() - beginn < 2000)
})

test('the default database deadline is six seconds and an aborted request signs no token', async t => {
  const controller = new AbortController()
  const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal)
  let signal
  let signiert = 0
  const { rpc } = dienstAus({ SUPABASE_URL: 'https://p.supabase.co', SUPABASE_ANON_KEY: 'eyJ.alt' }, {
    fetch: async (_url, init) => {
      signal = init.signal
      controller.abort()
      signal.throwIfAborted()
    },
  })
  const antwort = await tokenAntwort(anfrage({ schluessel: 'k', gespraech_id: 12 }), {
    rpc, env, signieren: async () => { signiert++; return 'token' },
  })
  assert.deepEqual(timeout.mock.calls.map(aufruf => aufruf.arguments), [[6000]])
  assert.equal(signal, controller.signal)
  assert.equal(antwort.status, 502)
  assert.deepEqual(await antwort.json(), { fehler: 'Die Datenbank ist nicht erreichbar.' })
  assert.equal(signiert, 0)
})

test('token answers are never cached, and oversized bodies and call numbers below 1 are refused', async () => {
  const { antwort, aufrufe } = dienst()
  const ok = await antwort(anfrage({ schluessel: 'fixture-Ben', gespraech_id: 12 }))
  assert.equal(ok.headers.get('cache-control'), 'no-store')
  for (const request of [anfrage('kein json'), anfrage(null, { methode: 'GET' }), anfrage(null, { methode: 'OPTIONS' })]) {
    assert.equal((await antwort(request)).headers.get('cache-control'), 'no-store')
  }
  aufrufe.length = 0
  for (const gespraech_id of [0, -1]) {
    assert.equal((await antwort(anfrage({ schluessel: 'k', gespraech_id }))).status, 400)
  }
  const gross = await antwort(anfrage({ schluessel: 'k', gespraech_id: 12, fuell: 'x'.repeat(9000) }))
  assert.equal(gross.status, 400)
  assert.deepEqual(aufrufe, [], 'nothing reached the database')
})
