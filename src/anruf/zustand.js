import { beobachten, melden } from '../lib/geraet.js'
import { identity } from '../lib/identity.js'
import { db } from '../lib/supabase.js'
import { coalesceReads, rpc } from '../lib/workspace.js'

const requestTimeout = 8_000

export const isOpenCall = call => call?.status === 'klingelt' || call?.status === 'laeuft'

export function createCallState({ onChange, onOpen, onError, onJoin, onLeave, onEnded }) {
  const name = identity.name
  let call = null
  let lastDeviceState
  let pending
  let queued
  let dialAttempt
  let joiningId
  let joinedId
  let gaveUpId
  let ending
  const toReconcile = new Set()
  let poll
  let pollDelay
  let heartbeat
  let disposed = false

  const request = (action, args, channel = null, signal) =>
    rpc('hallo_gespraech_' + action, channel, args, signal)
  const isIncoming = value => value?.angerufener === name
  const isRingingForUs = id => call?.id === id && call.status === 'klingelt' && isIncoming(call)
  const report = error => {
    if (!disposed) onError?.(error.message || 'Der Server ist gerade nicht erreichbar.')
  }
  // This window's attempt ids whose dial failed: any failure may still have placed the call (§3). Random per
  // window, so a call another window placed never matches. An id that never placed a call matches nothing.
  const lostDials = new Set()
  // This window's attempt ids that the person ended before their call showed up: by answering, declining or
  // hanging up, or by joining the call of another id. Should the server still place such a call, it is hung
  // up, not joined. One entry per such attempt, for the window's lifetime.
  const droppedDials = new Set()

  function schedulePoll() {
    const delay = call?.status === 'klingelt' ? 5_000 : isOpenCall(call) ? 15_000 : 30_000
    if (disposed || (poll && pollDelay === delay)) return
    clearTimeout(poll)
    pollDelay = delay
    poll = setTimeout(() => {
      poll = null
      schedulePoll()
      refresh()
    }, delay)
  }

  function publish() {
    const deviceState = isOpenCall(call) && ending?.id !== call.id ? {
      id: call.id, kanal: call.kanal, status: call.status,
      richtung: isIncoming(call) ? 'eingehend' : 'ausgehend',
      partner: isIncoming(call) ? call.anrufer : call.angerufener,
      codex: call.codex, modus: call.modus,
    } : null
    const signature = JSON.stringify(deviceState)
    if (lastDeviceState !== signature) {
      lastDeviceState = signature
      melden('anruf', deviceState)
    }
    onChange?.(call, ending?.id === call.id)
  }

  function apply(next) {
    if (disposed || !next) return
    if (call && (next.id < call.id || (next.id === call.id && next.revision <= call.revision))) return
    if (ending && (next.id !== ending.id || !isOpenCall(next))) ending = null
    if (joinedId !== next.id || !isOpenCall(next)) joinedId = undefined
    if (joiningId !== next.id || !isOpenCall(next)) joiningId = undefined
    const changed = next.id !== call?.id || next.status !== call.status
    call = next
    if (changed) updateHeartbeat()
    if (!isOpenCall(next)) {
      toReconcile.delete(next.id)
      onEnded?.(next)
    }
    schedulePoll()
    publish()
    if (next.status === 'laeuft' && joiningId === next.id) join(next.id)
    hangUpDroppedDial()
    joinOwnDial()
  }

  // The server names the attempt that placed a call (`vorgang`). This window joins the outgoing call that its
  // open attempt or one of its failed dials placed, also when the answer got lost and the person dialled
  // another channel meanwhile; a call another window placed never matches. Joining uses them up, so a late
  // answer cannot join a second time.
  function joinOwnDial() {
    if (!isOpenCall(call) || isIncoming(call) || call.anrufer !== name || ending?.id === call.id) return
    if (call.vorgang == null || (call.vorgang !== dialAttempt?.id && !lostDials.has(call.vorgang))) return
    // Joining uses up only the id that joined. Every other id this window still holds is dropped.
    for (const id of [dialAttempt?.id, ...lostDials]) if (id && id !== call.vorgang) droppedDials.add(id)
    dialAttempt = null
    lostDials.clear()
    join(call.id)
  }

  // Answering, declining, hanging up and an answered dial end this window's dial attempt for good, also one
  // whose answer got lost. An attempt that joined its call is used up instead and stays out of this.
  function dropDial() {
    if (dialAttempt) droppedDials.add(dialAttempt.id)
    for (const id of lostDials) droppedDials.add(id)
    dialAttempt = null
    lostDials.clear()
  }

  // A call that a dropped attempt placed after all, shown by its late answer or by the state. Hanging it up
  // is not the person's doing, so it keeps the attempt the person may be dialling right now.
  function hangUpDroppedDial() {
    if (!isOpenCall(call) || isIncoming(call) || call.anrufer !== name || !droppedDials.has(call.vorgang)) return
    void endCall(call.id, false)
  }

  function updateHeartbeat() {
    clearInterval(heartbeat)
    heartbeat = call?.status === 'laeuft' && joinedId === call.id && ending?.id !== call.id ?
      startHeartbeat(call.id) : null
  }

  function startHeartbeat(id) {
    let sending = false
    return setInterval(async () => {
      if (sending) return
      sending = true
      try {
        apply(await request('lebenszeichen', { p_gespraech: id }, null, AbortSignal.timeout(requestTimeout)))
      } catch {
        // The next heartbeat and the independent poll recover after a network failure.
      } finally {
        sending = false
      }
    }, 30_000)
  }

  const reconcileEnds = coalesceReads(async () => {
    await Promise.all([...toReconcile].map(async id => {
      try {
        const { gespraech } = await request('lesen', { p_gespraech: id, p_anzahl: 1 }, null,
          AbortSignal.timeout(requestTimeout))
        if (disposed || !toReconcile.has(id) || !gespraech || isOpenCall(gespraech)) return
        toReconcile.delete(id)
        if (call?.id === id) apply(gespraech)
        else onEnded?.(gespraech)
      } catch {
        // Keep this id until its final status can be fetched, even if a new call starts.
      }
    }))
  })

  function adopt(next) {
    if (disposed) return
    if (isOpenCall(call) && (next == null || next.id > call.id)) toReconcile.add(call.id)
    apply(next)
    void reconcileEnds()
  }

  // The server has no open call for this person any more, so the call still open here has ended, before
  // `lesen` brings the end and its reason: no answer joins it any more, and its audio ends now.
  function leaveEnded(id) {
    if (disposed || call?.id !== id || !isOpenCall(call)) return
    gaveUpId = id
    joiningId = undefined
    if (joinedId !== id) return
    joinedId = undefined
    updateHeartbeat()
    onLeave?.(id)
  }

  const read = coalesceReads(async () => {
    if (disposed) return
    // Only the call open here as the read began: a late empty answer to a read that began before a call
    // changes nothing.
    const known = isOpenCall(call) ? call.id : undefined
    try {
      const next = await request('aktuell', undefined, null, AbortSignal.timeout(requestTimeout))
      if (next == null && known !== undefined) leaveEnded(known)
      adopt(next)
    } finally {
      if (ending && !ending.promise) void hangUp(ending.id)
    }
  })
  const refresh = () => read().catch(() => {
    // Realtime can temporarily outlive HTTP or vice versa. Keep the last confirmed state.
  })

  async function act(run) {
    if (disposed || pending) return
    pending = true
    try {
      return await run()
    } catch (error) {
      report(error)
    } finally {
      pending = false
      const next = queued
      queued = undefined
      if (!disposed) next?.()
    }
  }

  function join(id) {
    // A room that gave up for good stays left: a late answer to the same click does not rejoin it.
    if (disposed || joinedId === id || call?.id !== id || !isOpenCall(call) || ending?.id === id || gaveUpId === id) return
    joinedId = id
    joiningId = undefined
    updateHeartbeat()
    onJoin?.(id)
  }

  // Every acceptance ends this window's dial attempt, also one met by glare.
  async function acceptRinging(id) {
    dropDial()
    joiningId = id
    try {
      const next = await request('annehmen', { p_gespraech: id }, null, AbortSignal.timeout(requestTimeout))
      adopt(next)
      if (next.status === 'laeuft') join(id)
    } finally {
      // The mark only covers the request in flight. Without its answer this window cannot tell its own
      // acceptance from one in another window, so it never joins later on its own.
      if (joiningId === id) joiningId = undefined
    }
  }

  // Answering and declining end this window's dial attempt at once, also while another action runs, so a
  // dial on its way accepts nothing afterwards. Meeting another action (a click in the Windows notice while
  // a dial is on its way), the answer runs after it; the last one counts.
  function accept(id) {
    if (!isRingingForUs(id) || ending?.id === id) return
    dropDial()
    if (pending) return void (queued = () => accept(id))
    return act(() => acceptRinging(id))
  }

  function decline(id) {
    if (!isRingingForUs(id) || ending?.id === id) return
    dropDial()
    // Declining while this window's acceptance of the call is under way hangs it up at once: ending bars
    // every join, and the server orders both: an acceptance that came first ends the call, a hang-up that
    // came first declines it.
    if (pending && joiningId === id) return hangUp(id)
    if (pending) return void (queued = () => decline(id))
    return act(async () => {
      joiningId = undefined
      apply(await request('ablehnen', { p_gespraech: id }, null, AbortSignal.timeout(requestTimeout)))
    })
  }

  // The person hangs up, which also ends this window's dial attempt.
  function hangUp(id) {
    return endCall(id, true)
  }

  function endCall(id, byPerson) {
    if (disposed || call?.id !== id || !isOpenCall(call)) return
    if (!ending) {
      ending = { id, promise: null }
      if (byPerson) dropDial()
      joiningId = undefined
      joinedId = undefined
      updateHeartbeat()
      onLeave?.(id)
      publish()
    }
    const attempt = ending
    attempt.promise ??= request('auflegen', { p_gespraech: id }, null, AbortSignal.timeout(requestTimeout))
      .then(apply)
      .catch(report)
      .finally(() => { attempt.promise = null })
    return attempt.promise
  }

  const unwatch = beobachten('anruf-aktion', detail => {
    if (!detail || !isRingingForUs(detail.id) || ending?.id === detail.id) return
    if (detail.aktion === 'annehmen') {
      onOpen?.(call)
      accept(detail.id)
    }
    if (detail.aktion === 'ablehnen') decline(detail.id)
    if (detail.aktion === 'oeffnen') onOpen?.(call)
  })
  const channel = db.channel('hallosaurus-anruf')
    .on('broadcast', { event: 'neu' }, refresh)
    .subscribe(status => { if (status === 'SUBSCRIBED') refresh() })
  schedulePoll()
  refresh()

  // An attempt whose answer got lost stays until it joins its call, the person hangs up or dials anew, or the
  // window ends: the call it placed carries its id as `vorgang`.
  function newDialAttempt(channel) {
    return { channel, id: crypto.randomUUID() }
  }

  async function requestDial(attempt) {
    const next = await request('anrufen', { p_vorgang: attempt.id }, attempt.channel, AbortSignal.timeout(requestTimeout))
    attempt.callId = next.id
    return next
  }

  async function settleDial(next) {
    if (next.bestehend && next.status === 'klingelt' && isIncoming(next) && ending?.id !== next.id) {
      adopt(next)
      await acceptRinging(next.id)
      return
    }
    adopt(next)
    // The same check as for every state: only the call this attempt placed joins. An own outgoing call with
    // another `vorgang` was placed by another window or app, which keeps the room. Every answered dial
    // settles this window's ids: the one that joined is used up, all others are dropped.
    joinOwnDial()
    dropDial()
  }

  return {
    current: () => call,
    refresh,
    dial(channel) {
      if (call?.status === 'laeuft' || (isOpenCall(call) && !isIncoming(call))) return
      return act(async () => {
        const retrying = dialAttempt?.channel === channel
        let attempt = retrying ? dialAttempt : (dialAttempt = newDialAttempt(channel))
        const send = async () => {
          try {
            return await requestDial(attempt)
          } catch (error) {
            // Whatever failed, the call may have been placed: the attempt stays, and its id is kept for this
            // window. Its call may already be in the state that arrived first.
            if (dialAttempt === attempt) lostDials.add(attempt.id)
            joinOwnDial()
            // An attempt that joined its call or was ended meanwhile does not report its lost answer.
            if (dialAttempt !== attempt) return null
            throw error
          }
        }
        // The attempt ended while its dial was on its way: its answer only shows a call it placed, which is
        // then hung up. One that joined its call through the state is used up, and its late answer is moot.
        const ended = next => {
          if (disposed) return true
          if (dialAttempt === attempt) return false
          if (next && droppedDials.has(attempt.id)) adopt(next)
          return true
        }
        let next = await send()
        if (ended(next)) return
        // A retried attempt whose call has ended meanwhile, its own or one it met by glare, starts a new call
        // instead of showing the old one.
        if (retrying && !isOpenCall(next)) {
          // The retry got its answer, so like every answered dial it drops this window's older ids.
          dropDial()
          attempt = dialAttempt = newDialAttempt(channel)
          next = await send()
          if (ended(next)) return
        }
        await settleDial(next)
      })
    },
    accept,
    decline,
    hangUp,
    // The room gave up for good (duplicate identity, removed, final token error): this window no longer takes
    // part, so it stops its heartbeat and leaves keeping the call alive to a window or app that does.
    leftRoom(id) {
      if (disposed || joinedId !== id) return
      gaveUpId = id
      joinedId = undefined
      updateHeartbeat()
    },
    dispose() {
      if (disposed) return
      disposed = true
      unwatch()
      toReconcile.clear()
      clearTimeout(poll)
      clearInterval(heartbeat)
      void db.removeChannel(channel)
      if (isOpenCall(call) && !ending) melden('anruf', null)
      if (isOpenCall(call)) onLeave?.(call.id)
    },
  }
}
