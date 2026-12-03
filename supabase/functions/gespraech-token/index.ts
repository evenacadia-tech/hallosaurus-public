// Edge Function gespraech-token: the thin Deno shell around core.mjs
// (docs/anrufe.md). No npm imports, no livekit-server-sdk:
// the core signs the LiveKit token itself and builds the database call from the environment
// (dienstAus). verify_jwt is off (supabase/config.toml); the personal Hallosaurus key in the
// body is checked by hallo_gespraech_zugang.
import { dienstAus, tokenAntwort } from './core.mjs'

const NAMEN = [
  'SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY',
  'LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'ANRUF_URSPRUENGE',
]
const dienst = dienstAus(Object.fromEntries(NAMEN.map(name => [name, Deno.env.get(name) ?? ''])))

Deno.serve(request => tokenAntwort(request, dienst))
