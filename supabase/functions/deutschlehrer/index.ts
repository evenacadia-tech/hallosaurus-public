import { reviseExcerpt, runEditorialJob } from './worker.js'

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return new Response(null, { status: 405 })
  const jobSecret = Deno.env.get('HALLOSAURUS_JOB_SECRET')
  if (!jobSecret || req.headers.get('X-Hallosaurus-Job') !== jobSecret) return new Response(null, { status: 403 })
  const apiKey = Deno.env.get('ANTHROPIC_API_KEY')
  const model = Deno.env.get('DEUTSCHLEHRER_MODEL')
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!apiKey || !model || !url || !key) return new Response('Konfiguration unvollständig.', { status: 503 })
  async function rpc(name: string, args: Record<string, unknown>) {
    const res = await fetch(url + '/rest/v1/rpc/' + name, {
      method: 'POST', signal: AbortSignal.timeout(12000),
      headers: { 'Content-Type': 'application/json', apikey: key!, Authorization: 'Bearer ' + key },
      body: JSON.stringify(args),
    })
    if (!res.ok) throw new Error('Datenbankaufruf fehlgeschlagen.')
    const body = await res.text()
    return body ? JSON.parse(body) : null
  }
  try {
    const count = await runEditorialJob({ rpc, revise: (row: Record<string, unknown>) => reviseExcerpt(row, { apiKey, model }) })
    return Response.json({ verarbeitet: count })
  } catch {
    return new Response('Lauf fehlgeschlagen. Die offenen Absätze bleiben vorgemerkt.', { status: 502 })
  }
})
