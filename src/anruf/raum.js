import { DisconnectReason, LocalAudioTrack, Room, RoomEvent, Track, TrackEvent } from 'livekit-client'
import { melden } from '../lib/geraet.js'
import { identity } from '../lib/identity.js'

const notConfigured = 'Anruf-Dienst noch nicht eingerichtet'
const graceMs = 45_000
const accessTimeout = 8_000
const microphoneError = 'Das Mikrofon ist nicht verfügbar.'

class GatedAudioTrack extends LocalAudioTrack {
  constructor(raw, constraints) {
    super(raw, constraints, true)
    // LiveKit initializes the raw track asynchronously from this state, just as on replaceTrack().
    this.isMuted = true
  }

  setTrackMuted(muted) {
    // LiveKit 2.26.2 uses this hook for both local and server-driven unmute.
    if (!muted && !this.mayUnmute?.()) return
    super.setTrackMuted(muted)
  }

  silence() { this.setTrackMuted(true) }

  async mute() {
    this.onMute?.()
    this.silence()
    return this
  }
}

class AccessError extends Error {
  constructor(message, retryable) {
    super(message)
    this.retryable = retryable
  }
}

async function fetchAccess(id, signal) {
  let response
  try {
    const base = import.meta.env.VITE_SUPABASE_URL
    response = await fetch(base + '/functions/v1/gespraech-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: import.meta.env.VITE_SUPABASE_ANON },
      body: JSON.stringify({ schluessel: identity.key, gespraech_id: id }),
      signal,
    })
  } catch {
    throw new AccessError('Der Anruf-Dienst ist gerade nicht erreichbar.', true)
  }
  const body = await response.json().catch(() => null)
  const message = typeof body?.fehler === 'string' ? body.fehler : null
  // Only the Edge Function's own 503 says the service is not set up; a 503 from a gateway in front of it
  // carries no `fehler` and is retried like any 5xx.
  if ((response.status === 503 && message) || (response.status === 404 && !message?.startsWith('Kein Gespräch'))) {
    throw new AccessError(notConfigured, false)
  }
  if (!response.ok || typeof body?.url !== 'string' || typeof body?.token !== 'string') {
    const retryable = response.ok || response.status >= 500 || [408, 429].includes(response.status)
    throw new AccessError(message || 'Der Anruf-Dienst hat nicht geantwortet.', retryable)
  }
  return body
}

function voiceTrack(participant) {
  const publication = participant?.getTrackPublicationByName('stimme')
  const track = publication?.track?.mediaStreamTrack
  return !publication?.isMuted && track?.enabled && track.readyState === 'live' ? track : null
}

// LiveKit only ever gets a copy of part A's Codex track (§7a): whatever path in the library stops a track
// (a server-side disconnect, leaving the page, a publish that times out), it stops the copy, never A's
// original. B silences and stops a copy itself wherever it would be left over.
function silenceCopy(session, copy = session.codexCopy) {
  if (!copy) return
  if (session.codexCopy === copy) {
    session.codexCopy = null
    clearInterval(session.codexWatch)
  }
  copy.enabled = false
  copy.stop()
}

const codexRetries = 3

function callBridge(session, available, canPublishCodex) {
  const gateOpen = () => canPublishCodex(session.id)
  const standingCopy = room => room.localParticipant.getTrackPublicationByName('codex')?.track

  function codexWork(run) {
    const room = session.room
    if (!room) return Promise.resolve(false)
    const result = session.codexWork.then(async () => room === session.room && await run(room))
    session.codexWork = result.catch(() => {})
    return result
  }

  // A's original stands in this room: B remembers it, and the live publication `codex` carries its live copy.
  function stands(room, track) {
    const copy = session.codexCopy
    return Boolean(room && track && session.codexTrack === track && track.readyState === 'live' &&
      copy?.readyState === 'live' && standingCopy(room)?.mediaStreamTrack === copy)
  }

  function forgetCodex() {
    session.codexTrack = null
    clearTimeout(session.codexRetry)
    silenceCopy(session)
  }

  // Publishes a fresh copy of the original. It only stays if, once LiveKit is done, the copy is still the
  // current one, both tracks are live, the room is the same and connected, and the gate is open.
  async function publishCopy(room, original) {
    const local = room.localParticipant
    const copy = original.clone()
    copy.enabled = true
    session.codexCopy = copy
    // LiveKit only mutes a track of ours that ended, the publication stays: B takes it out itself.
    const ended = () => { if (session.codexCopy === copy) void session.syncCodex() }
    copy.addEventListener('ended', ended, { once: true })
    original.addEventListener('ended', ended, { once: true })
    let published
    try {
      published = await local.publishTrack(copy, { name: 'codex', source: Track.Source.Unknown })
    } catch (error) {
      silenceCopy(session, copy)
      throw error
    }
    if (session.codexCopy === copy && copy.readyState === 'live' && original.readyState === 'live' &&
        room === session.room && available() && gateOpen()) {
      // A stopping its original fires no `ended`, so while the copy stands B looks every 2 s (§7a).
      clearInterval(session.codexWatch)
      session.codexWatch = setInterval(() => {
        if (session.codexCopy !== copy || original.readyState === 'live') return
        silenceCopy(session, copy)
        void session.syncCodex()
      }, 2_000)
      return true
    }
    silenceCopy(session, copy)
    if (published?.track) await local.unpublishTrack(published.track).catch(() => {})
    return false
  }

  // A republish that failed is tried again a few times while the room and the gate stay.
  function retryCodex(room) {
    session.codexTries = (session.codexTries ?? 0) + 1
    if (session.codexTries > codexRetries || room !== session.room || !session.codexTrack) return
    clearTimeout(session.codexRetry)
    session.codexRetry = setTimeout(() => {
      if (room === session.room) void session.syncCodex()
    }, 2_000 * 2 ** (session.codexTries - 1))
  }

  // Brings the room's Codex publication in line with what part A asked for (§7a), after every rebuilt or
  // recovered room, when the partner returns and when LiveKit took the copy away. The original A published
  // with `true` survives: B publishes a new copy while the original is live and the gate is open. Anything
  // else under the name `codex`, a dead copy or one LiveKit republished at a closed gate, B takes out.
  session.syncCodex = () => codexWork(async room => {
    if (!available()) return
    const original = session.codexTrack
    if (original && (original.readyState !== 'live' || !gateOpen())) forgetCodex()
    const wanted = session.codexTrack
    if (stands(room, wanted)) {
      session.codexTries = 0
      return
    }
    silenceCopy(session)
    const standing = standingCopy(room)
    if (standing) {
      standing.mediaStreamTrack.enabled = false
      await room.localParticipant.unpublishTrack(standing)
    }
    if (!wanted || session.codexTrack !== wanted || room !== session.room || !available()) return
    try {
      if (await publishCopy(room, wanted)) session.codexTries = 0
    } catch {
      retryCodex(room)
    }
  }).catch(() => {})

  // Closing the gate takes effect at once: the copy falls silent before any queued work, even while LiveKit
  // republishes it during its own reconnect, and the remembered original is gone (§7a).
  session.checkCodexGate = () => {
    if (gateOpen() || (!session.codexTrack && !session.codexCopy)) return
    forgetCodex()
    void session.syncCodex()
  }

  return {
    id: session.id,
    eigeneSpur() {
      return available() ? session.ownVoice?.() ?? null : null
    },
    partnerSpur() {
      if (!available()) return null
      return voiceTrack(session.room.remoteParticipants.values().next().value)
    },
    veroeffentlichen(track, name) {
      // The answers that need no work come at once, not after earlier work in the queue (§7a).
      if (name !== 'codex' || !available() || !gateOpen() || track?.readyState !== 'live') return Promise.resolve(false)
      if (stands(session.room, track)) return Promise.resolve(true)
      return codexWork(async room => {
        if (!available() || !gateOpen() || track.readyState !== 'live') return false
        if (stands(room, track)) return true
        // Another track replaces the one standing.
        forgetCodex()
        const standing = standingCopy(room)
        if (standing) await room.localParticipant.unpublishTrack(standing)
        if (!available() || room !== session.room || !gateOpen()) return false
        if (!await publishCopy(room, track)) return false
        session.codexTrack = track
        session.codexTries = 0
        return true
      }).catch(() => false)
    },
    async zurueckziehen(name) {
      if (name !== 'codex') return
      forgetCodex()
      await codexWork(async room => {
        forgetCodex()
        const standing = standingCopy(room)
        if (standing) await room.localParticipant.unpublishTrack(standing)
      }).catch(() => {})
    },
    daten: {
      async senden(thema, wert) {
        if (!available()) return
        const data = new TextEncoder().encode(JSON.stringify(wert))
        await session.room.localParticipant.publishData(data, { topic: thema, reliable: true })
      },
      hoeren(thema, fn) {
        if (session.closed) return () => {}
        const listener = { thema, fn }
        session.dataListeners.add(listener)
        return () => session.dataListeners.delete(listener)
      },
    },
  }
}

export function createCallRoom({
  audioHost, onChange, onReconnectExpired, onFailed, canPublishCodex = () => false,
}) {
  const devices = { audioinput: 'default', audiooutput: 'default' }
  let call
  let allowedId
  let active = null

  function update() {
    onChange?.(active && {
      id: active.id, status: active.status, muted: active.muted, error: active.error,
      audioBlocked: active.room?.canPlaybackAudio === false,
    })
  }

  function publishBridge(session) {
    if (session.bridge) melden('anruf-raum', session.bridge)
  }

  function release(session) {
    session.abort?.abort()
    const { room, mic, audio } = session
    session.room = null
    session.mic = null
    session.connected = false
    invalidateMicrophone(mic)
    if (mic) {
      for (const raw of mic.captures.keys()) stopRaw(mic, raw)
      mic.wrapper?.stop()
    }
    clearTimeout(session.codexRetry)
    silenceCopy(session)
    for (const [track, element] of audio) {
      track.detach(element)
      element.remove()
    }
    audio.clear()
    if (room) {
      // A's original Codex track is never one of this room's publications.
      const own = [...room.localParticipant.trackPublications.values()].map(item => item.track).filter(Boolean)
      for (const track of own) track.stop()
      return (room.dispose?.() ?? room.disconnect()).catch(() => room.disconnect()).then(() => true, () => false)
    }
  }

  function closeBridge(session) {
    session.codexTrack = null
    session.closed = true
    session.dataListeners.clear()
    if (!session.bridge) return
    session.bridge = null
    melden('anruf-raum', null)
  }

  function clearRetry(session) {
    clearTimeout(session.retry)
    session.retry = null
  }

  function clearReconnect(session) {
    clearTimeout(session.grace)
    session.grace = null
    clearRetry(session)
  }

  function stop() {
    if (!active) return
    const session = active
    active = null
    clearReconnect(session)
    release(session)
    closeBridge(session)
    update()
  }

  function fail(session, message) {
    clearReconnect(session)
    release(session)
    closeBridge(session)
    session.status = 'fehler'
    session.error = message
    update()
    onFailed?.(session.id)
  }

  function reconnecting(session) {
    if (session.status !== 'verbindet_neu') {
      session.status = 'verbindet_neu'
      invalidateMicrophone(session.mic)
    }
    if (session.grace) return
    session.grace = setTimeout(() => {
      fail(session, 'Die Audioverbindung wurde getrennt.')
      onReconnectExpired?.(session.id)
    }, graceMs)
    update()
  }

  function retry(session, delay) {
    reconnecting(session)
    clearRetry(session)
    session.retry = setTimeout(() => {
      session.retry = null
      void connect(session)
    }, delay)
  }

  function checkConnection(session) {
    if (!session.connected) return
    if (session.callStatus === 'laeuft' && !session.room.remoteParticipants.size) {
      reconnecting(session)
      return
    }
    clearReconnect(session)
    session.status = 'verbunden'
    update()
    void session.syncCodex?.()
  }

  function microphoneAvailable(session, mic) {
    return active === session && session.mic === mic && session.connected &&
      session.status === 'verbunden' && session.callStatus === 'laeuft'
  }

  function microphonePublication(mic) {
    return mic.room.localParticipant.getTrackPublicationByName('stimme')
  }

  function confirmedMicrophone(mic, wrapper, raw) {
    const publication = microphonePublication(mic)
    return Boolean(publication?.trackSid && publication.track === wrapper &&
      wrapper.sender?.track === raw && wrapper.mediaStreamTrack === raw)
  }

  function canOpenMicrophone(session, mic, revision) {
    return microphoneAvailable(session, mic) && mic.revision === revision &&
      !session.muted && !session.remoteMuted
  }

  function hasMicrophonePermission(session, mic, wrapper) {
    const { permission } = mic
    return Boolean(permission && mic.wrapper === wrapper && mic.raw === permission.raw &&
      canOpenMicrophone(session, mic, permission.revision) && mic.raw.readyState === 'live' &&
      confirmedMicrophone(mic, wrapper, mic.raw))
  }

  function stopRaw(mic, raw) {
    if (!raw) return
    const ended = mic.captures.get(raw)
    if (ended) raw.removeEventListener('ended', ended)
    mic.captures.delete(raw)
    raw.stop()
    if (mic.raw === raw) mic.raw = null
  }

  function invalidateMicrophone(mic) {
    if (!mic) return
    mic.permission = null
    ++mic.revision
    for (const raw of mic.captures.keys()) raw.enabled = false
    mic.wrapper?.silence()
  }

  async function captureMicrophone(session, mic, revision, deviceId) {
    const constraints = {
      deviceId: deviceId === 'default' ? { ideal: 'default' } : { exact: deviceId },
      echoCancellation: true, noiseSuppression: true, autoGainControl: true, voiceIsolation: true,
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints })
    const [raw, ...unused] = stream.getAudioTracks()
    if (raw) raw.enabled = false
    for (const track of unused) track.stop()
    if (!raw) throw new Error('No audio track in microphone stream')
    const ended = () => {
      if (session.mic !== mic) return
      const isCandidate = mic.pending === raw && mic.revision === revision
      const isCurrent = mic.raw === raw && mic.device === devices.audioinput && !mic.pending
      if (!isCandidate && !isCurrent) return
      invalidateMicrophone(mic)
      publishBridge(session)
      void syncMicrophone(session)
    }
    mic.captures.set(raw, ended)
    raw.addEventListener('ended', ended, { once: true })
    mic.pending = raw
    return { raw, constraints }
  }

  function createMicrophone(session, mic, raw, constraints) {
    const wrapper = new GatedAudioTrack(raw, constraints)
    wrapper.mayUnmute = () => hasMicrophonePermission(session, mic, wrapper)
    wrapper.onMute = () => {
      if (session.mic !== mic || mic.wrapper !== wrapper || wrapper.mediaStreamTrack.readyState !== 'live') return
      // An administrative mute also cancels a release that is waiting inside unmute().
      session.remoteMuted = true
      invalidateMicrophone(mic)
      publishBridge(session)
    }
    wrapper.on(TrackEvent.Restarted, () => {
      // A forced SDK restart has already changed the sender when it reports the new track.
      const foreign = wrapper.mediaStreamTrack
      foreign.enabled = false
      foreign.stop()
      if (session.mic !== mic || mic.wrapper !== wrapper) return
      invalidateMicrophone(mic)
      stopRaw(mic, mic.raw)
      publishBridge(session)
      void syncMicrophone(session)
    })
    return wrapper
  }

  async function removeMicrophone(mic) {
    const publication = microphonePublication(mic)
    const wrapper = mic.wrapper
    if (publication?.track !== wrapper && publication) throw new Error('Unexpected microphone publication')
    if (publication) {
      mic.removing = wrapper
      try { await mic.room.localParticipant.unpublishTrack(wrapper) } finally { mic.removing = null }
    }
    if (microphonePublication(mic) || wrapper.sender) throw new Error('Microphone sender still present')
    stopRaw(mic, mic.raw)
    wrapper.stop()
    mic.wrapper = null
    mic.needsRemoval = false
  }

  async function rebuildAfterMicrophoneFailure(session) {
    const disposed = release(session)
    reconnecting(session)
    publishBridge(session)
    // An unconfirmed sender must be gone before another room can publish a microphone.
    const disconnected = await disposed
    if (active !== session || session.room || session.closed) return
    if (disconnected) retry(session, 1_000)
    else fail(session, 'Die Audioverbindung wurde getrennt.')
  }

  async function installMicrophone(session, mic, revision, raw, constraints) {
    let wrapper = mic.wrapper
    if (wrapper) {
      wrapper.silence()
      await wrapper.replaceTrack(raw, true)
    } else {
      wrapper = mic.wrapper = createMicrophone(session, mic, raw, constraints)
      if (!wrapper.isMuted || raw.enabled) throw new Error('Microphone must start muted')
      const publication = await mic.room.localParticipant.publishTrack(wrapper, { name: 'stimme', source: Track.Source.Microphone })
      if (!publication?.trackSid) throw new Error('Microphone publish not confirmed')
    }
    if (!canOpenMicrophone(session, mic, revision)) return false
    if (!confirmedMicrophone(mic, wrapper, raw)) throw new Error('Wrong microphone at sender')
    stopRaw(mic, mic.raw)
    mic.raw = raw
    mic.pending = null
    mic.device = devices.audioinput
    return true
  }

  async function reconcileMicrophone(session, mic, revision) {
    const current = () => canOpenMicrophone(session, mic, revision)
    if (!current()) return
    const device = devices.audioinput
    let candidate
    try {
      if (mic.wrapper && (mic.needsRemoval || !microphonePublication(mic) || !mic.wrapper.sender)) {
        if (!microphonePublication(mic) && mic.wrapper.sender) {
          await rebuildAfterMicrophoneFailure(session)
          return
        }
        await removeMicrophone(mic)
        if (!current()) return
      }
      if (mic.raw?.readyState !== 'live' || mic.device !== device ||
          !confirmedMicrophone(mic, mic.wrapper, mic.raw)) {
        const captured = await captureMicrophone(session, mic, revision, device)
        candidate = captured.raw
        if (!current()) return
        try {
          if (!await installMicrophone(session, mic, revision, candidate, captured.constraints)) return
        } catch (error) {
          mic.needsRemoval = true
          throw error
        }
      }
      if (!current()) return
      const { wrapper, raw } = mic
      if (raw.readyState !== 'live' || !confirmedMicrophone(mic, wrapper, raw)) throw new Error('Microphone lost before release')
      mic.permission = { revision, raw }
      await wrapper.unmute()
      if (!current()) return
      if (!hasMicrophonePermission(session, mic, wrapper) || !raw.enabled || wrapper.isMuted) {
        throw new Error('Microphone release failed')
      }
      if (session.error === microphoneError) session.error = null
      publishBridge(session)
      update()
    } catch {
      if (!current()) return
      session.muted = true
      session.error = microphoneError
      invalidateMicrophone(mic)
      publishBridge(session)
      update()
      if (mic.needsRemoval && !microphonePublication(mic) && mic.wrapper?.sender) {
        await rebuildAfterMicrophoneFailure(session)
      }
    } finally {
      if (candidate === mic.pending) mic.pending = null
      if (candidate && candidate !== mic.raw) stopRaw(mic, candidate)
      // A replace can install its candidate and reject or become obsolete before the wrapper is updated.
      if (mic.raw && mic.wrapper?.sender && mic.wrapper.sender.track !== mic.raw) stopRaw(mic, mic.raw)
    }
  }

  function syncMicrophone(session) {
    const mic = session.mic
    if (!mic || !canOpenMicrophone(session, mic, mic.revision) || mic.queued === mic.revision) return mic?.work
    const revision = mic.queued = mic.revision
    mic.work = mic.work.then(() => reconcileMicrophone(session, mic, revision))
    return mic.work
  }

  async function connect(session) {
    if (active !== session) return
    // disconnectOnPageLeave: a `beforeunload` can fire without the page going (a cancelled navigation, a link
    // that turns out a download), and LiveKit leaving on its own ends the call for good. B leaves on `pagehide`.
    const room = new Room({ audioOutput: { deviceId: devices.audiooutput }, disconnectOnPageLeave: false })
    const controller = new AbortController()
    session.abort = controller
    session.room = room
    const mic = session.mic = { room, revision: 0, captures: new Map(), work: Promise.resolve() }
    session.ownVoice = () => hasMicrophonePermission(session, mic, mic.wrapper) && mic.raw.enabled ? mic.raw : null
    session.codexWork = Promise.resolve()
    session.codexTries = 0
    let joined = false
    const current = () => active === session && session.room === room
    const listen = (event, handler) => {
      if (event) room.on(event, (...args) => { if (current()) handler(...args) })
    }

    listen(RoomEvent.DataReceived, (data, _participant, _kind, topic) => {
      if (!session.connected) return
      let value
      try { value = JSON.parse(new TextDecoder().decode(data)) } catch { return }
      for (const { thema, fn } of [...session.dataListeners]) {
        if (thema === topic) fn(value)
      }
    })
    listen(RoomEvent.TrackSubscribed, track => {
      if (track.kind !== Track.Kind.Audio || session.audio.has(track)) return
      const element = track.attach()
      session.audio.set(track, element)
      audioHost.append(element)
      publishBridge(session)
    })
    listen(RoomEvent.TrackUnsubscribed, track => {
      const element = session.audio.get(track)
      if (!element) return
      track.detach(element)
      element.remove()
      session.audio.delete(track)
      publishBridge(session)
    })
    const changed = () => publishBridge(session)
    for (const event of [RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.LocalTrackPublished, RoomEvent.ActiveDeviceChanged]) {
      listen(event, changed)
    }
    listen(RoomEvent.LocalTrackUnpublished, publication => {
      if (mic.removing && publication.track === mic.removing) return
      const ownMic = publication.track && publication.track === mic.wrapper
      if (ownMic) invalidateMicrophone(mic)
      publishBridge(session)
      // Disconnect can unpublish before reporting its exit. A full reconnect republishes the same wrapper.
      if (!ownMic && publication.trackName !== 'codex') return
      setTimeout(() => {
        if (!current() || !session.connected) return
        if (ownMic) void syncMicrophone(session)
        else void session.syncCodex?.()
      }, 0)
    })
    const interrupted = () => {
      session.connected = false
      reconnecting(session)
      publishBridge(session)
    }
    listen(RoomEvent.Reconnecting, interrupted)
    listen(RoomEvent.SignalReconnecting, interrupted)
    const recovered = () => {
      session.connected = true
      session.bridge ??= callBridge(
        session,
        () => active === session && session.connected && session.status === 'verbunden',
        id => call?.id === id && call.status === 'laeuft' && call.modus !== 'nur_wir' && canPublishCodex(id),
      )
      checkConnection(session)
      publishBridge(session)
      syncMicrophone(session)
    }
    listen(RoomEvent.Reconnected, recovered)
    const participantChanged = () => {
      checkConnection(session)
      publishBridge(session)
      void syncMicrophone(session)
    }
    listen(RoomEvent.ParticipantConnected, participantChanged)
    listen(RoomEvent.ParticipantDisconnected, participantChanged)
    listen(RoomEvent.AudioPlaybackStatusChanged, update)
    listen(RoomEvent.Disconnected, reason => {
      if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
        fail(session, 'Dieses Gespräch ist bereits in einem anderen Fenster geöffnet.')
      } else if ([DisconnectReason.CLIENT_INITIATED, DisconnectReason.PARTICIPANT_REMOVED, DisconnectReason.ROOM_DELETED,
        DisconnectReason.ROOM_CLOSED].includes(reason)) {
        // CLIENT_INITIATED reaches this handler only when the SDK itself left, e.g. as the page is closed:
        // B's own disconnects end the session before the event and never get here.
        fail(session, 'Die Audioverbindung wurde getrennt.')
      } else if (joined) {
        release(session)
        publishBridge(session)
        retry(session, 1_000)
      }
    })

    let access
    try {
      access = await fetchAccess(session.id, AbortSignal.any([controller.signal, AbortSignal.timeout(accessTimeout)]))
    } catch (error) {
      if (!current()) return
      if (error.retryable) {
        release(session)
        retry(session, 2_000)
      } else {
        fail(session, error.message)
      }
      return
    }
    if (!current()) return
    try {
      await room.connect(access.url, access.token)
    } catch {
      if (!current()) return
      release(session)
      publishBridge(session)
      retry(session, 2_000)
      return
    }
    if (!current()) return
    joined = true
    recovered()
  }

  function sync(next) {
    call = next
    const eligible = call?.id === allowedId && (call?.status === 'laeuft' ||
      (call?.status === 'klingelt' && call.anrufer === identity.name))
    if (active && (!eligible || active.id !== call.id)) stop()
    if (!eligible) return
    if (active) {
      active.checkCodexGate?.()
      if (active.callStatus !== call.status) {
        active.callStatus = call.status
        checkConnection(active)
        syncMicrophone(active)
      }
      return
    }
    active = {
      id: call.id, callStatus: call.status, status: 'verbindet', muted: false, error: null,
      audio: new Map(), dataListeners: new Set(), connected: false,
    }
    update()
    void connect(active)
  }

  return {
    sync,
    join(id) {
      if (call?.id !== id) return
      allowedId = id
      sync(call)
    },
    setMuted(muted) {
      const session = active
      if (!session || session.callStatus !== 'laeuft') return
      if (session.muted === muted && (muted || !session.remoteMuted)) return session.mic?.work
      session.muted = muted
      const mic = session.mic
      if (!muted) session.remoteMuted = false
      invalidateMicrophone(mic)
      publishBridge(session)
      update()
      return syncMicrophone(session)
    },
    listDevices(kind) { return Room.getLocalDevices(kind, false) },
    async setDevice(kind, id) {
      if (!Object.hasOwn(devices, kind)) return false
      const previous = devices[kind]
      if (previous === id) return true
      devices[kind] = id
      const session = active
      const room = session?.room
      if (!room) return true
      if (kind === 'audioinput') {
        invalidateMicrophone(session.mic)
        publishBridge(session)
        await syncMicrophone(session)
        return true
      }
      let changed
      try { changed = await room.switchActiveDevice(kind, id) } catch { changed = false }
      if (!changed && devices[kind] === id) devices[kind] = previous
      if (session.room === room) publishBridge(session)
      return changed
    },
    // The shell calls this whenever the Codex gate may have closed; a change of the call does it in sync().
    updateCodexGate() { active?.checkCodexGate?.() },
    startAudio() { return active?.room?.startAudio() },
    stop() {
      allowedId = undefined
      stop()
    },
  }
}
