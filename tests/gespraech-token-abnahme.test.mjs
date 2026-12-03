import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { seedPeople, testDatabase } from './support/postgres.mjs'

// Part B accepts part A's token service (docs/anrufe.md, section 6). The service is built the way its Deno entry builds it (dienstAus) and asks the
// real database function in PGlite, through a stand-in that answers as PostgREST does. The requests are the
// ones fetchAccess in src/anruf/raum.js sends.
// The test skips while part A is missing; in this repository every prerequisite is there, so a skip means
// something is broken.
const CORE = 'supabase/functions/gespraech-token/core.mjs'
const coreUrl = new URL('../' + CORE, import.meta.url)
const skip = existsSync(coreUrl) ? false : `Voraussetzung von Teil A fehlt in diesem Branch: ${CORE}`
const core = skip ? {} : await import(coreUrl.href)

const SERVICE = 'https://projekt.supabase.co/functions/v1/gespraech-token'
const APP = 'http://tauri.localhost'
const DEV = 'http://localhost:5173'
const FOREIGN = 'https://example.org'
const PUBLIC_KEY = 'public-key-of-this-test'
const SIGNING = 'signing-value-of-this-test-only'
const environment = {
  SUPABASE_URL: 'https://projekt.supabase.co',
  SUPABASE_ANON_KEY: PUBLIC_KEY,
  LIVEKIT_URL: 'wss://livekit.example.invalid',
  LIVEKIT_API_KEY: 'APIabnahme',
  LIVEKIT_API_SECRET: SIGNING,
}
const anna = id => ({ schluessel: 'fixture-Anna', gespraech_id: id })
const ben = id => ({ schluessel: 'fixture-Ben', gespraech_id: id })

function ask(body, { method = 'POST', origin = APP } = {}) {
  const headers = { 'Content-Type': 'application/json', apikey: PUBLIC_KEY }
  if (origin) headers.Origin = origin
  const sent = method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  return new Request(SERVICE, { method, headers, body: sent })
}

// What a browser sends before the POST above.
function preflight(origin) {
  const headers = { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'apikey,content-type' }
  if (origin) headers.Origin = origin
  return new Request(SERVICE, { method: 'OPTIONS', headers })
}

// PostgREST as the service meets it: POST /rest/v1/rpc/<name> with named arguments. A database error answers
// with its text in `message`; PostgREST turns error class 28 into 403 and a plain `raise exception` into 400
// (docs.postgrest.org, "HTTP Status Codes").
function postgrest(pg, calls) {
  return async (url, init) => {
    const call = { url: String(url), method: init.method, headers: new Headers(init.headers), args: JSON.parse(init.body) }
    calls.push(call)
    const name = new URL(url).pathname.split('/').pop()
    if (!/^hallo_gespraech_\w+$/.test(name)) throw new Error('unexpected database function: ' + name)
    const names = Object.keys(call.args)
    try {
      const { rows: [{ result }] } = await pg.query(
        `select public.${name}(${names.map((key, at) => `${key} => $${at + 1}`).join(', ')}) as result`,
        names.map(key => call.args[key]))
      call.status = 200
      return Response.json(result)
    } catch (error) {
      call.status = String(error.code).startsWith('28') ? 403 : 400
      return Response.json({ code: error.code, details: null, hint: null, message: error.message }, { status: call.status })
    }
  }
}

async function service(t) {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  const calls = []
  const parts = core.dienstAus(environment, { fetch: postgrest(pg, calls) })
  return { pg, calls, answer: request => core.tokenAntwort(request, parts) }
}

// The service without a database behind it: `fetch` plays the database's side.
function serviceOver(fetch, { missing, ...options } = {}) {
  const parts = core.dienstAus(missing ? { ...environment, [missing]: '' } : environment, { fetch, ...options })
  return request => core.tokenAntwort(request, parts)
}

async function ring(pg) {
  const { rows: [{ g }] } = await pg.query("select public.hallo_gespraech_anrufen('fixture-Anna','projekt-b',gen_random_uuid()) as g")
  const { rows: [{ raum }] } = await pg.query('select raum from public.gespraeche where id = $1', [g.id])
  return { id: g.id, room: raum }
}

async function granted(response) {
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(Object.keys(body).sort(), ['name', 'raum', 'token', 'url'])
  return body
}

// Every refusal carries `{ fehler: <text> }` and nothing else, so no token leaves with an error.
async function refused(response, status, what = '') {
  assert.equal(response.status, status, what)
  const body = await response.json()
  assert.deepEqual(Object.keys(body), ['fehler'], what)
  assert.ok(typeof body.fehler === 'string' && body.fehler, what)
  return body.fehler
}

function readToken(token) {
  const [head, claims, signature] = token.split('.')
  const read = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  return { head: read(head), claims: read(claims), signature, signed: `${head}.${claims}` }
}

function signedWith(token, value) {
  const { signature, signed } = readToken(token)
  return createHmac('sha256', value).update(signed).digest('base64url') === signature
}

test('access: the caller gets a token from the first ring, the called side after accepting, nobody after the end', { skip }, async t => {
  const { pg, calls, answer } = await service(t)
  const { id, room } = await ring(pg)

  // Room and name come from the database, not from the request.
  const ringing = await granted(await answer(ask({ ...anna(id), raum: 'another-room', name: 'Ben' })))
  assert.deepEqual([ringing.url, ringing.raum, ringing.name], [environment.LIVEKIT_URL, room, 'Anna'])
  assert.equal(await refused(await answer(ask(ben(id))), 409), 'Erst annehmen, dann beitreten.')

  await pg.query("select public.hallo_gespraech_annehmen('fixture-Ben','projekt-b',$1)", [id])
  const callers = await granted(await answer(ask(anna(id))))
  const called = await granted(await answer(ask(ben(id))))
  assert.deepEqual([callers.raum, callers.name, called.raum, called.name], [room, 'Anna', room, 'Ben'])

  await pg.query("select public.hallo_gespraech_auflegen('fixture-Ben','projekt-b',$1)", [id])
  for (const person of [anna, ben]) assert.match(await refused(await answer(ask(person(id))), 409), /^Das Gespräch ist vorbei \(/)

  // One database call per request: the access function, with the public key and without a channel. The
  // personal key travels in the body only.
  assert.deepEqual(calls.map(call => call.args.p_schluessel),
    ['fixture-Anna', 'fixture-Ben', 'fixture-Anna', 'fixture-Ben', 'fixture-Anna', 'fixture-Ben'])
  for (const call of calls) {
    assert.equal(call.url, environment.SUPABASE_URL + '/rest/v1/rpc/hallo_gespraech_zugang')
    assert.equal(call.method, 'POST')
    assert.equal(call.headers.get('apikey'), PUBLIC_KEY)
    assert.ok(![...call.headers.values()].some(value => value.includes('fixture-')))
    assert.deepEqual(call.args, { p_schluessel: call.args.p_schluessel, p_kanal: null, p_gespraech: id })
  }
})

test('token: signed for the participant and exactly the returned room, valid at once and for two hours at most', { skip }, async t => {
  const { pg, answer } = await service(t)
  const { id, room } = await ring(pg)
  await pg.query("select public.hallo_gespraech_annehmen('fixture-Ben','projekt-b',$1)", [id])
  for (const name of ['Anna', 'Ben']) {
    const before = Math.floor(Date.now() / 1000)
    const body = await granted(await answer(ask({ schluessel: 'fixture-' + name, gespraech_id: id })))
    const after = Math.floor(Date.now() / 1000)
    assert.ok(signedWith(body.token, SIGNING))
    assert.ok(!signedWith(body.token, SIGNING + '-other'))
    const { head, claims } = readToken(body.token)
    assert.deepEqual(head, { alg: 'HS256', typ: 'JWT' })
    assert.equal(claims.iss, environment.LIVEKIT_API_KEY)
    assert.deepEqual([claims.sub, claims.name], [name, name])
    assert.equal(body.raum, room)
    assert.deepEqual(claims.video, { roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true })
    assert.ok(claims.nbf >= before && claims.nbf <= after, 'valid from the moment it is issued')
    assert.ok(claims.exp > after && claims.exp <= after + 7200, 'expires after it is issued, 7200 s later at most')
  }
})

test('400: broken JSON, a missing key and a gespraech_id that is no whole number never reach the database', { skip }, async () => {
  let asked = 0
  const answer = serviceOver(async () => { asked++; return Response.json({ raum: 'hallosaurus-projekt-b-test', name: 'Anna' }) })
  const key = 'fixture-Anna'
  for (const body of [
    '{ no json', '', 'null', '[]',
    {}, { gespraech_id: 12 }, { schluessel: '', gespraech_id: 12 }, { schluessel: 7, gespraech_id: 12 },
    { schluessel: key }, { schluessel: key, gespraech_id: '12' }, { schluessel: key, gespraech_id: 1.5 },
    { schluessel: key, gespraech_id: null }, { schluessel: key, gespraech_id: [12] },
  ]) await refused(await answer(ask(body)), 400, JSON.stringify(body))
  assert.equal(asked, 0)
  // The same stand-in does grant a well-formed request, so the refusals above come from the input.
  await granted(await answer(ask(anna(12))))
  assert.equal(asked, 1)
})

test('401, 403, 404, 409: what the database refuses keeps its text', { skip }, async t => {
  const { pg, calls, answer } = await service(t)
  const { id } = await ring(pg)

  // PostgREST answers an unknown key with 403 (error class 28). The service goes by the text and says 401.
  assert.equal(await refused(await answer(ask({ schluessel: 'fixture-Niemand', gespraech_id: id })), 401),
    'Unbekannter Hallosaurus-Schlüssel')
  assert.equal(calls.at(-1).status, 403)

  assert.match(await refused(await answer(ask({ schluessel: 'fixture-Claude (Ben)', gespraech_id: id })), 403),
    /^Das tun nur die beiden Menschen/)

  // The own call is declined first: each access to another number tidies up the other calls, and under load
  // past 45 s it would make the ringing call a missed one before the decline.
  await pg.query("select public.hallo_gespraech_ablehnen('fixture-Ben','projekt-b',$1)", [id])
  for (const person of [anna, ben]) {
    assert.equal(await refused(await answer(ask(person(id))), 409), 'Das Gespräch ist vorbei (abgelehnt).')
  }

  // fetchAccess tells a missing call from a missing service by this start of the text.
  assert.match(await refused(await answer(ask(anna(id + 1000))), 404), /^Kein Gespräch #/)
  const { rows: [foreign] } = await pg.query(`insert into public.gespraeche(kanal, anrufer, angerufener, raum, status)
    values ('projekt-b', 'Clara', 'Bernd', 'raum-von-anderen', 'beendet') returning id`)
  for (const person of [anna, ben]) assert.match(await refused(await answer(ask(person(foreign.id))), 404), /^Kein Gespräch #/)
})

test('405: only POST asks for a token, and OPTIONS answers the preflight', { skip }, async () => {
  let asked = 0
  const answer = serviceOver(async () => { asked++; return Response.json({ raum: 'hallosaurus-projekt-b-test', name: 'Anna' }) })
  for (const method of ['GET', 'PUT', 'DELETE']) await refused(await answer(ask(null, { method })), 405, method)
  const response = await answer(preflight(APP))
  assert.equal(response.status, 204)
  assert.equal(await response.text(), '')
  assert.equal(asked, 0)
})

test('502: the database is unreachable, hangs or answers something unexpected, or signing fails', { skip }, async t => {
  const answerOf = fetch => serviceOver(fetch)(ask(anna(12)))
  await refused(await answerOf(async () => { throw new TypeError('fetch failed') }), 502, 'unreachable')

  // A database that hangs ends as unreachable once the service's own time limit is over. The limit's timer
  // does not keep Node running, so the stand-in does until it is cut off.
  const keepAlive = new Set()
  t.after(() => { for (const running of keepAlive) clearInterval(running) })
  // Only an abort the stand-in saw counts: without a signal it would throw, and that also ends as a 502.
  let aborted = false
  const hanging = (url, init) => new Promise((resolve, reject) => {
    if (init?.signal?.aborted) {
      aborted = true
      reject(init.signal.reason)
      return
    }
    const running = setInterval(() => {}, 1000)
    keepAlive.add(running)
    init?.signal?.addEventListener('abort', () => {
      aborted = true
      clearInterval(running)
      keepAlive.delete(running)
      reject(init.signal.reason)
    }, { once: true })
  })
  let limit
  const cutOff = Promise.race([
    serviceOver(hanging, { zeitlimitMs: 50 })(ask(anna(12))),
    new Promise((resolve, reject) => {
      limit = setTimeout(() => reject(new Error('The service never cut off the hanging database')), 10_000)
    }),
  ])
  try {
    await refused(await cutOff, 502, 'hanging')
  } finally {
    clearTimeout(limit)
  }
  assert.equal(aborted, true, 'the service cut off the hanging database through its signal')

  const answers = {
    'empty object': () => Response.json({}),
    'null': () => Response.json(null),
    'no name': () => Response.json({ raum: 'hallosaurus-projekt-b-test' }),
    'no room': () => Response.json({ name: 'Anna' }),
    'no JSON': () => new Response('<html>'),
    'gateway error': () => new Response('Bad Gateway', { status: 502 }),
    'a database error with a text section 6 does not name': () => Response.json({ message: 'Etwas anderes.' }, { status: 400 }),
  }
  for (const [what, reply] of Object.entries(answers)) await refused(await answerOf(async () => reply()), 502, what)

  const parts = core.dienstAus(environment, { fetch: async () => Response.json({ raum: 'hallosaurus-projekt-b-test', name: 'Anna' }) })
  await granted(await core.tokenAntwort(ask(anna(12)), parts))
  for (const signieren of [async () => { throw new Error('no signature') }, async () => '', async () => null]) {
    await refused(await core.tokenAntwort(ask(anna(12)), { ...parts, signieren }), 502, String(signieren))
  }
})

test('503: a missing secret means the service is not set up, and the app can read that', { skip }, async () => {
  let asked = 0
  for (const missing of ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) {
    const answer = serviceOver(async () => { asked++; return Response.json({ raum: 'hallosaurus-projekt-b-test', name: 'Anna' }) }, { missing })
    const response = await answer(ask(anna(12)))
    // Without CORS the browser would hide the 503, and the app would report an unreachable service instead.
    assert.equal(response.headers.get('access-control-allow-origin'), APP, missing)
    await refused(response, 503, missing)
    assert.equal((await answer(preflight(APP))).status, 204, missing)
  }
  assert.equal(asked, 0)
})

test('CORS: the app and the dev server may read every answer, a foreign origin none', { skip }, async t => {
  const { pg, answer } = await service(t)
  const { id } = await ring(pg)
  const requests = origin => [
    [ask(anna(id), { origin }), 200],
    [ask(ben(id), { origin }), 409],
    [ask('{ no json', { origin }), 400],
    [ask(null, { method: 'GET', origin }), 405],
    [preflight(origin), 204],
  ]
  for (const origin of [APP, DEV]) {
    for (const [request, status] of requests(origin)) {
      const response = await answer(request)
      assert.equal(response.status, status, origin)
      assert.equal(response.headers.get('access-control-allow-origin'), origin, `${origin} ${status}`)
    }
    const response = await answer(preflight(origin))
    const list = name => response.headers.get(name).toLowerCase().split(',').map(part => part.trim())
    assert.ok(list('access-control-allow-methods').includes('post'), origin)
    for (const header of ['content-type', 'apikey']) assert.ok(list('access-control-allow-headers').includes(header), origin)
  }
  // The answer itself stays the same: the personal key decides, the browser blocks the reading.
  for (const origin of [FOREIGN, null]) {
    for (const [request, status] of requests(origin)) {
      const response = await answer(request)
      assert.equal(response.status, status, String(origin))
      for (const name of ['origin', 'methods', 'headers']) {
        assert.equal(response.headers.get('access-control-allow-' + name), null, `${origin} ${status}`)
      }
    }
  }
})
