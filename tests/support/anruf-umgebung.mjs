import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { testDatabase, seedPeople } from './postgres.mjs'
import { livekitErsatz } from './livekit-ersatz.mjs'

const api = 'https://calls.example.invalid'
const callTopic = 'hallosaurus-anruf'
const scalarRpcs = new Set([
  'hallo_stil_offen',
  'hallo_gespraech_anrufen', 'hallo_gespraech_annehmen', 'hallo_gespraech_ablehnen',
  'hallo_gespraech_auflegen', 'hallo_gespraech_lebenszeichen', 'hallo_gespraech_aktuell',
  'hallo_gespraech_lesen', 'hallo_gespraech_zugang', 'hallo_gespraech_codex',
  'hallo_gespraech_nur_wir', 'hallo_gespraech_beitrag',
])
const tableRpcs = new Set([
  'hallo_wer', 'hallo_lesen', 'hallo_tresor_lesen', 'hallo_beleg_lesen',
  'hallo_gespraech_liste',
])

function fixtureRealtime() {
  const clients = new Map()
  const send = (socket, topic, event, payload, ref = null) => {
    const client = clients.get(socket)
    const joinRef = client.joins.get(topic)?.ref ?? null
    socket.send(JSON.stringify(client.arrayFrames
      ? [joinRef, ref, topic, event, payload]
      : { join_ref: joinRef, ref, topic, event, payload }))
  }
  const broadcast = (topic, event, payload) => {
    for (const [socket, client] of clients) {
      if (client.joins.has(topic)) send(socket, topic, event, payload)
    }
  }
  const presence = topic => {
    const state = Object.fromEntries([...clients.values()].flatMap(client => {
      const member = client.joins.get(topic)
      return member?.meta ? [[member.key, { metas: [member.meta] }]] : []
    }))
    broadcast(topic, 'presence_state', state)
  }

  return {
    add(socket) {
      const client = { arrayFrames: true, joins: new Map() }
      clients.set(socket, client)
      socket.onClose(() => {
        clients.delete(socket)
        for (const [topic, member] of client.joins) {
          if (member.meta) presence(topic)
        }
      })
      socket.onMessage(message => {
        if (typeof message !== 'string') return
        const packet = JSON.parse(message)
        client.arrayFrames = Array.isArray(packet)
        const [, ref, topic, event, payload] = client.arrayFrames
          ? packet
          : [packet.join_ref, packet.ref, packet.topic, packet.event, packet.payload]
        const reply = (response = {}) => send(socket, topic, 'phx_reply', { status: 'ok', response }, ref)
        if (event === 'phx_join') {
          const key = payload?.config?.presence?.key
          client.joins.set(topic, { ref, key })
          reply()
          if (key) presence(topic)
        }
        if (event === 'heartbeat') reply()
        if (event === 'phx_leave') {
          const member = client.joins.get(topic)
          reply()
          client.joins.delete(topic)
          if (member?.meta) presence(topic)
        }
        if (event === 'presence') {
          const member = client.joins.get(topic)
          if (member?.key) {
            member.meta = payload.event === 'track' ? { ...payload.payload, phx_ref: member.key } : null
            presence(topic)
          }
          reply()
        }
      })
    },
    bell(topic, event, payload) {
      broadcast('realtime:' + topic, 'broadcast', { type: 'broadcast', event, payload })
    },
  }
}

async function rpc(pg, method, args) {
  const entries = Object.entries(args ?? {})
  for (const [key] of entries) assert.match(key, /^p_[a-z_]+$/)
  const slots = entries.map(([key], i) => key + ' => $' + (i + 1)).join(',')
  const { rows } = await pg.query('select to_jsonb(r) as value from public.' + method + '(' + slots + ') r',
    entries.map(([, value]) => value))
  const values = rows.map(row => row.value)
  return scalarRpcs.has(method) ? values[0] ?? null : values
}

function tokenError(message) {
  if (message.startsWith('Unbekannter Hallosaurus-Schlüssel')) return 401
  if (message.startsWith('Das tun nur die beiden Menschen')) return 403
  if (message.startsWith('Kein Gespräch')) return 404
  if (message.startsWith('Das Gespräch ist vorbei') || message.startsWith('Erst annehmen')) return 409
  return 502
}

async function fulfillToken(route, pg, url) {
  const request = route.request()
  if (request.method() !== 'POST') return route.fulfill({ status: 405, json: { fehler: 'Nur POST.' } })
  let body
  try { body = request.postDataJSON() }
  catch { return route.fulfill({ status: 400, json: { fehler: 'JSON erwartet.' } }) }
  const { schluessel, gespraech_id } = body ?? {}
  if (typeof schluessel !== 'string' || !schluessel || !Number.isInteger(gespraech_id)) {
    return route.fulfill({ status: 400, json: { fehler: 'Schlüssel und Gesprächsnummer erwartet.' } })
  }
  try {
    const { raum, name } = await rpc(pg, 'hallo_gespraech_zugang', {
      p_schluessel: schluessel, p_kanal: null, p_gespraech: gespraech_id,
    })
    return route.fulfill({ json: { url, token: JSON.stringify({ room: raum, name }), raum, name } })
  } catch (error) {
    return route.fulfill({ status: tokenError(error.message), json: { fehler: error.message } })
  }
}

export async function anrufUmgebung(t) {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  const livekit = await livekitErsatz(t)
  const realtime = fixtureRealtime()
  let bellNumber = 0
  const dropped = new Set()

  // Use the installed triggers. The stub stands in for Supabase Realtime inside this PGlite only.
  await pg.exec(`
    create schema realtime;
    create sequence realtime.fixture_seq;
    create function realtime.send(payload jsonb, event text, topic text, private boolean)
    returns void language sql as $$
      select pg_catalog.pg_notify('fixture_realtime', jsonb_build_object(
        'payload', payload, 'event', event, 'topic', topic, 'seq', nextval('realtime.fixture_seq')
      )::text)
    $$;
  `)
  await pg.listen('fixture_realtime', message => {
    const { payload, event, topic } = JSON.parse(message)
    if (topic === callTopic && dropped.delete(++bellNumber)) return
    realtime.bell(topic, event, payload)
  })

  const server = await createServer({
    cacheDir: 'node_modules/.vite/anruf-browser',
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    resolve: { alias: { 'livekit-client': fileURLToPath(new URL('./livekit-ersatz-client.js', import.meta.url)) } },
    optimizeDeps: { exclude: ['livekit-client'] },
    define: {
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(api),
      'import.meta.env.VITE_SUPABASE_ANON': '"fixture"',
    },
  })
  t.after(() => server.close())
  await server.listen()
  const einstieg = server.resolvedUrls.local[0]

  async function kontext(browser, name) {
    assert.ok(['Anna', 'Ben', '123'].includes(name), 'Use a seeded call identity or the demo key.')
    const context = await browser.newContext({
      viewport: { width: 368, height: 788 }, serviceWorkers: 'block',
    })
    t.after(() => context.close())
    if (name !== '123') await context.addInitScript(key => {
      if (location.protocol === 'http:') localStorage.setItem('hallosaurus_key', key)
    }, 'fixture-' + name)
    await context.routeWebSocket(/^wss:\/\/calls\.example\.invalid\/realtime\//, socket => realtime.add(socket))
    await context.route(api + '/**', async route => {
      const path = new URL(route.request().url()).pathname
      if (path === '/functions/v1/gespraech-token') return fulfillToken(route, pg, livekit.url)
      const method = path.split('/').at(-1)
      if (!path.startsWith('/rest/v1/rpc/') || (!scalarRpcs.has(method) && !tableRpcs.has(method))) {
        return route.fulfill({ json: method === 'app_config' ? null : [] })
      }
      try {
        return route.fulfill({ json: await rpc(pg, method, route.request().postDataJSON()) })
      } catch (error) {
        return route.fulfill({ status: 400, json: { message: error.message, code: error.code } })
      }
    })
    return context
  }

  return {
    pg, einstieg, kontext, livekit,
    klingelAuslassen(n) {
      assert.ok(Number.isInteger(n) && n > bellNumber, 'Select a future call bell by its one-based number.')
      dropped.add(n)
    },
  }
}
