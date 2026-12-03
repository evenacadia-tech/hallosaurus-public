// Core of the Edge Function gespraech-token (docs/anrufe.md, section "Edge Function").
// Plain JavaScript without imports: Deno (index.ts) and Node (tests) load it alike, and the
// acceptance test imports it directly. Keep the path, the exports and their signatures.
//
// tokenAntwort(request, { rpc, signieren, env }) always resolves to a Response and never throws.
//   rpc(name, args)   calls a database function and returns its JSON result; on a database error
//                     it throws an Error with the database text as message and the HTTP status
//                     as status, without status when the database is unreachable
//   signieren(claims) returns the LiveKit JWT for { identitaet, name, raum, rechte, gueltigSekunden }
//   env               { LIVEKIT_URL, ANRUF_URSPRUENGE? }
// dienstAus(umgebung, { fetch, zeitlimitMs }) builds these three from the function's environment:
// index.ts passes the variables of the Deno runtime, the tests a plain object.

export const GUELTIG_SEKUNDEN = 7200
const URSPRUENGE = ['http://tauri.localhost', 'http://localhost:5173']
const SCHLUESSEL_HOECHSTENS = 4096
const BODY_HOECHSTENS = 8192
const RPC_ZEITLIMIT_MS = 6000

// Database errors by the start of their text; everything else is 502.
const DATENBANKFEHLER = [
  ['Unbekannter Hallosaurus-Schlüssel', 401],
  ['Das tun nur die beiden Menschen', 403],
  ['Kein Gespräch #', 404],
  ['Das Gespräch ist vorbei (', 409],
  ['Erst annehmen, dann beitreten.', 409],
]

function erlaubteUrspruenge(env) {
  const eigene = typeof env?.ANRUF_URSPRUENGE === 'string' ? env.ANRUF_URSPRUENGE.split(',').map(s => s.trim()).filter(Boolean) : []
  return eigene.length ? eigene : URSPRUENGE
}

// CORS only for the app's own origins; a foreign or missing origin gets no CORS header at all,
// so a browser blocks the answer. The personal key decides access, not CORS.
function corsKoepfe(request, env, vorab) {
  let ursprung = null
  try { ursprung = request.headers.get('origin') } catch { ursprung = null }
  if (!ursprung || !erlaubteUrspruenge(env).includes(ursprung)) return {}
  const koepfe = { 'Access-Control-Allow-Origin': ursprung, Vary: 'Origin' }
  if (vorab) {
    koepfe['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
    koepfe['Access-Control-Allow-Headers'] = 'authorization, x-client-info, apikey, content-type'
  }
  return koepfe
}

// A token lives two hours; no answer may be stored by a cache on the way.
function json(status, body, cors) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors },
  })
}

function datenbankStatus(fehler) {
  const text = typeof fehler?.message === 'string' ? fehler.message : ''
  if (typeof fehler?.status !== 'number') return null
  const treffer = DATENBANKFEHLER.find(([anfang]) => text.startsWith(anfang))
  return treffer ? [treffer[1], text] : null
}

export async function tokenAntwort(request, { rpc, signieren, env } = {}) {
  let cors = {}
  try {
    const methode = String(request?.method || '').toUpperCase()
    cors = corsKoepfe(request, env, methode === 'OPTIONS')
    if (methode === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store', ...cors } })
    if (methode !== 'POST') return json(405, { fehler: 'Nur POST.' }, { ...cors, Allow: 'POST, OPTIONS' })
    if (!/^wss?:\/\/\S+$/.test(env?.LIVEKIT_URL ?? '') || typeof signieren !== 'function' || typeof rpc !== 'function') {
      return json(503, { fehler: 'Anruf-Dienst noch nicht eingerichtet.' }, cors)
    }

    // The body holds a key and a number; anything larger is refused before it is read in full.
    let laenge = null
    try { laenge = Number(request.headers.get('content-length')) } catch { laenge = null }
    if (laenge > BODY_HOECHSTENS) return json(400, { fehler: 'Anfrage zu groß.' }, cors)
    let body
    try {
      const text = await request.text()
      body = text.length > BODY_HOECHSTENS ? null : JSON.parse(text)
    } catch { body = null }
    const schluessel = body?.schluessel
    const gespraech = body?.gespraech_id
    if (typeof schluessel !== 'string' || !schluessel || schluessel.length > SCHLUESSEL_HOECHSTENS) {
      return json(400, { fehler: 'Persönlicher Schlüssel fehlt.' }, cors)
    }
    if (typeof gespraech !== 'number' || !Number.isSafeInteger(gespraech) || gespraech < 1) {
      return json(400, { fehler: 'gespraech_id muss eine positive ganze Zahl sein.' }, cors)
    }

    let zugang
    try {
      zugang = await rpc('hallo_gespraech_zugang', { p_schluessel: schluessel, p_kanal: null, p_gespraech: gespraech })
    } catch (fehler) {
      const bekannt = datenbankStatus(fehler)
      if (bekannt) return json(bekannt[0], { fehler: bekannt[1] }, cors)
      return json(502, { fehler: 'Die Datenbank ist nicht erreichbar.' }, cors)
    }
    const raum = zugang?.raum
    const name = zugang?.name
    if (typeof raum !== 'string' || !raum || typeof name !== 'string' || !name) {
      return json(502, { fehler: 'Unerwartete Antwort der Datenbank.' }, cors)
    }

    let token
    try {
      token = await signieren({
        identitaet: name, name, raum, gueltigSekunden: GUELTIG_SEKUNDEN,
        rechte: { roomJoin: true, room: raum, canPublish: true, canSubscribe: true, canPublishData: true },
      })
    } catch { token = null }
    if (typeof token !== 'string' || !token) return json(502, { fehler: 'Das Zugangstoken ließ sich nicht signieren.' }, cors)
    return json(200, { url: env.LIVEKIT_URL, token, raum, name }, cors)
  } catch {
    return json(502, { fehler: 'Unerwarteter Fehler im Anruf-Dienst.' }, cors)
  }
}

// The database call and signer from the function's environment. Values
// are trimmed, because a copied secret often carries a line break. Without URL or public key
// there is no rpc and without LiveKit secrets no signer, so tokenAntwort answers 503 instead of
// a 502. A hanging database call ends after zeitlimitMs as an unreachable database (502).
// The publishable key comes from SUPABASE_PUBLISHABLE_KEYS (JSON by name, "default"), else
// from the legacy SUPABASE_ANON_KEY, and travels only in the apikey header.
export function dienstAus(umgebung = {}, { fetch: holen = globalThis.fetch, zeitlimitMs = RPC_ZEITLIMIT_MS } = {}) {
  const wert = name => (typeof umgebung[name] === 'string' ? umgebung[name].trim() : '')
  const basis = wert('SUPABASE_URL').replace(/\/+$/, '')
  let apikey = ''
  try {
    const neu = JSON.parse(wert('SUPABASE_PUBLISHABLE_KEYS') || '{}')?.default
    if (typeof neu === 'string') apikey = neu.trim()
  } catch { apikey = '' }
  if (!apikey) apikey = wert('SUPABASE_ANON_KEY')

  const rpc = basis && apikey ? async (name, args) => {
    const antwort = await holen(`${basis}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(zeitlimitMs),
    })
    const text = await antwort.text()
    let daten = null
    try { daten = text ? JSON.parse(text) : null } catch { daten = null }
    if (!antwort.ok) {
      const meldung = daten?.message
      throw Object.assign(new Error(typeof meldung === 'string' ? meldung : `Datenbank antwortet mit ${antwort.status}.`), { status: antwort.status })
    }
    return daten
  } : null

  const apiKey = wert('LIVEKIT_API_KEY')
  const apiSecret = wert('LIVEKIT_API_SECRET')
  const signieren = apiKey && apiSecret ? livekitSignierer({ apiKey, apiSecret }) : null
  return { rpc, signieren, env: { LIVEKIT_URL: wert('LIVEKIT_URL'), ANRUF_URSPRUENGE: wert('ANRUF_URSPRUENGE') } }
}

function base64url(bytes) {
  let binaer = ''
  for (const byte of bytes) binaer += String.fromCharCode(byte)
  return btoa(binaer).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

// HS256 signer for LiveKit access tokens over WebCrypto, as LiveKit's AccessToken.toJwt writes
// them: iss = API key, sub = identity, name, nbf, exp and the video grant. A token lives at most
// GUELTIG_SEKUNDEN.
export function livekitSignierer({ apiKey, apiSecret, jetzt = () => Date.now() } = {}) {
  if (typeof apiKey !== 'string' || !apiKey || typeof apiSecret !== 'string' || !apiSecret) {
    throw new Error('LiveKit-Schlüssel fehlen.')
  }
  const text = new TextEncoder()
  const schluessel = globalThis.crypto.subtle.importKey('raw', text.encode(apiSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return async function signieren({ identitaet, name, raum, rechte, gueltigSekunden = GUELTIG_SEKUNDEN }) {
    if (typeof identitaet !== 'string' || !identitaet || typeof raum !== 'string' || !raum) throw new Error('Identität und Raum fehlen.')
    const dauer = Math.min(GUELTIG_SEKUNDEN, Math.max(1, Math.floor(Number(gueltigSekunden) || GUELTIG_SEKUNDEN)))
    const nbf = Math.floor(jetzt() / 1000)
    const kopf = base64url(text.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
    const inhalt = base64url(text.encode(JSON.stringify({
      iss: apiKey, sub: identitaet, name: name ?? identitaet, nbf, exp: nbf + dauer, video: { ...rechte, room: raum },
    })))
    const signatur = await globalThis.crypto.subtle.sign('HMAC', await schluessel, text.encode(`${kopf}.${inhalt}`))
    return `${kopf}.${inhalt}.${base64url(new Uint8Array(signatur))}`
  }
}
