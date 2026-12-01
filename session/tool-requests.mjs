import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const lifetime = 5 * 60_000
const requestMethod = 'notifications/claude/channel/permission_request'
const verdictMethod = 'notifications/claude/channel/permission'

function connectorSchemaLibrary() {
  // The installed channel's MCP SDK provides the compatible Zod peer.
  const require = createRequire(import.meta.url)
  return createRequire(require.resolve('@modelcontextprotocol/sdk/server/index.js'))('zod').z
}

// Each instance belongs to exactly one stdio transport. Its nonce never goes into chat or MCP tools.
export function createToolRelay({ enabled = false, rpc, now = () => performance.now() }) {
  const capabilities = enabled === true ? { 'claude/channel/permission': {} } : {}
  const session = randomUUID()
  const seen = new Set()
  const pending = new Map()
  let transport, timer, closed = false

  async function sync(entry) {
    if (entry.busy || closed) return
    entry.busy = true
    const key = { p_sitzung: session, p_request_id: entry.id }
    try {
      if (now() >= entry.until && !entry.receipt) entry.receipt = 'terminal'
      if (!entry.registered && !entry.receipt) {
        await rpc('hallo_werkzeug_anfragen', {
          ...key, p_tool_name: entry.fields.tool_name, p_description: entry.fields.description,
          p_input_preview: entry.fields.input_preview,
        })
        entry.registered = true
        entry.fields = null
      }
      if (!entry.receipt && !closed) {
        const answer = await rpc('hallo_werkzeug_abholen', key)
        // A second notification with the same short ID, expiry or disconnect can arrive during the read.
        if (closed) return
        if (now() >= entry.until || entry.ambiguous) entry.receipt = 'terminal'
        else if (answer === 'closed') { pending.delete(entry.id); return }
        else if (answer === 'allow' || answer === 'deny') {
          // There is no acknowledgement that the terminal accepted a verdict or ran the tool.
          entry.receipt = 'uncertain'
          try {
            await transport.notification({ method: verdictMethod, params: { request_id: entry.id, behavior: answer } })
            entry.receipt = 'sent'
          } catch { /* Delivery can be uncertain even after the local terminal received the notification. */ }
        }
      }
      if (entry.receipt) {
        entry.fields = null
        await rpc('hallo_werkzeug_melden', { ...key, p_status: entry.receipt })
        pending.delete(entry.id)
      }
    } catch {
      // A database retry may repeat registration or the receipt, never a verdict already sent to Claude Code.
      if (now() >= entry.until) entry.fields = null
      if (now() >= entry.until + lifetime) pending.delete(entry.id)
    } finally { entry.busy = false }
  }

  function poll() { return Promise.all([...pending.values()].map(sync)) }

  async function receive({ params }) {
    if (closed || !/^[a-km-z]{5}$/.test(params.request_id)) return
    const id = params.request_id
    if (seen.has(id)) {
      const entry = pending.get(id)
      if (entry) {
        entry.ambiguous = true
        entry.receipt ??= 'terminal'
        await sync(entry)
      }
      return
    }
    seen.add(id)
    if (!params.tool_name.trim() || params.tool_name.length > 256 || params.description.length > 8192 || params.input_preview.length > 65536) return
    const entry = { id, fields: params, until: now() + lifetime }
    pending.set(id, entry)
    await sync(entry)
  }

  function close() {
    closed = true
    clearInterval(timer)
    pending.clear()
    seen.clear()
  }

  return {
    capabilities, close, poll,
    async attach(mcp, schemaLibrary) {
      if (enabled !== true || closed || transport) return
      const z = schemaLibrary ?? connectorSchemaLibrary()
      const schema = z.object({
        method: z.literal(requestMethod),
        params: z.object({ request_id: z.string(), tool_name: z.string(), description: z.string(), input_preview: z.string() }),
      })
      transport = mcp
      mcp.setNotificationHandler(schema, receive)
      const previousClose = mcp.onclose
      mcp.onclose = () => { close(); previousClose?.call(mcp) }
      timer = setInterval(poll, 2500)
      timer.unref()
    },
  }
}
