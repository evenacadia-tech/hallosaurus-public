// Loaded exclusively by an app-owned live connector. MCP stdout belongs to the protocol.
function connection({ projekt, folder, sitzung, env = process.env }) {
  const { HALLO_TOKEN: token, HALLO_PORT: port, HALLO_LAUNCH_ID: launchId } = env
  if (!token || !launchId || !/^\d{1,5}$/.test(port ?? '') || Number(port) < 1 || Number(port) > 65535) return null
  const url = `http://127.0.0.1:${port}/channel`
  return async (kanalBereit, released, partner) => {
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(900),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ launchId, projekt, folder, sitzung, reporterPid: process.pid, kanalBereit, released, partner, generation: Number(env.HALLO_GENERATION) || undefined }),
    })
    return response.ok ? response.json() : null
  }
}

// Claude may start several stdio servers. Rust checks the exact project, root and job membership.
export async function acceptsChannel(context) {
  const send = connection(context)
  if (!send) return false
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return (await send(false, false))?.release === false } catch { /* Listener may still be starting. */ }
  }
  return false
}

export function createDesktopReporter({ release, ...context }) {
  const send = connection(context)
  if (!send) return null
  let subscribed = false, ownsSeat = false, fetched = false, released = false, closing = false, sending = false
  async function pulse() {
    if (sending) return
    sending = true
    try {
      const response = await send(subscribed && ownsSeat && fetched && !closing, released)
      if (response?.release && !released) {
        closing = true
        await release()
        released = true
      }
    } catch { /* App closure or a missed heartbeat needs no MCP output. The next pulse retries. */ }
    finally { sending = false }
  }
  const timer = setInterval(pulse, 500)
  timer.unref()
  return {
    get closing() { return closing },
    subscribed(value) { subscribed = value; if (!value) fetched = false },
    seat(value) { ownsSeat = value; if (!value) fetched = false },
    fetched(value) { fetched = value; void pulse() },
    dispose() { clearInterval(timer) },
  }
}

export function createPartnerControl(context) {
  const send = connection(context)
  if (!send) return null
  return async (phase, operation) => {
    // Begin must be accepted before side effects. Retrying a lost reply uses the same operation ID.
    let response
    for (let attempt = 0; attempt < 3; attempt++) {
      try { response = await send(false, false, { phase, ...operation }); break }
      catch { /* The launch listener can briefly be unavailable. */ }
    }
    if (!response || typeof response.cancel !== 'boolean') throw new Error('Die lokale Partnersteuerung ist nicht erreichbar.')
    return response
  }
}
