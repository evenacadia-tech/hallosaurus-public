// Browser-side LiveKit test double. Each recipient makes a new track with the sender's tone.
export const RoomEvent = {
  Connected: 'connected', Reconnecting: 'reconnecting', Reconnected: 'reconnected',
  SignalReconnecting: 'signalReconnecting',
  Disconnected: 'disconnected', ConnectionStateChanged: 'connectionStateChanged',
  ParticipantConnected: 'participantConnected', ParticipantDisconnected: 'participantDisconnected',
  TrackPublished: 'trackPublished', TrackUnpublished: 'trackUnpublished',
  TrackSubscribed: 'trackSubscribed', TrackUnsubscribed: 'trackUnsubscribed',
  TrackMuted: 'trackMuted', TrackUnmuted: 'trackUnmuted',
  LocalTrackPublished: 'localTrackPublished', LocalTrackUnpublished: 'localTrackUnpublished',
  DataReceived: 'dataReceived', ActiveDeviceChanged: 'activeDeviceChanged',
}
export const ConnectionState = {
  Connecting: 'connecting', Connected: 'connected', Reconnecting: 'reconnecting',
  Disconnected: 'disconnected',
}
export const DisconnectReason = { CLIENT_INITIATED: 1, DUPLICATE_IDENTITY: 2, PARTICIPANT_REMOVED: 4, ROOM_DELETED: 5, ROOM_CLOSED: 10 }
export const Track = { Kind: { Audio: 'audio' }, Source: { Microphone: 'microphone', Unknown: 'unknown' } }
export const TrackEvent = { Restarted: 'restarted' }

let audioContext

function toneFor(name) {
  return name === 'Ben' ? 660 : 440
}

function audioTrack(frequency, deviceId) {
  audioContext ??= new AudioContext()
  audioContext.resume().catch(() => {})
  const oscillator = audioContext.createOscillator()
  const gain = audioContext.createGain()
  const destination = audioContext.createMediaStreamDestination()
  oscillator.frequency.value = frequency
  gain.gain.value = 0.1
  oscillator.connect(gain).connect(destination)
  oscillator.start()
  const track = new AudioTrack(destination.stream.getAudioTracks()[0], frequency)
  const raw = track.mediaStreamTrack
  const settings = raw.getSettings()
  raw.getSettings = () => ({ ...settings, deviceId })
  const stop = raw.stop.bind(raw)
  raw.stop = () => {
    if (raw.readyState === 'ended') return
    stop()
    oscillator.stop()
    oscillator.disconnect()
    gain.disconnect()
  }
  return track
}

class AudioTrack {
  kind = Track.Kind.Audio
  elements = []
  isMuted = false
  listeners = new Map()

  constructor(mediaStreamTrack, frequency) {
    this.mediaStreamTrack = mediaStreamTrack
    this.frequency = frequency
  }

  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set())
    this.listeners.get(event).add(handler)
    return this
  }

  off(event, handler) {
    this.listeners.get(event)?.delete(handler)
    return this
  }

  emit(event, ...args) {
    for (const handler of this.listeners.get(event) ?? []) handler(...args)
  }

  // Like LocalAudioTrack: an unchanged state does nothing, and the server only hears of a change while the
  // track is published (LiveKit drops it for a track without its sid).
  mute() {
    return held('mute', globalThis.fixtureMuteGate, () => {
      if (this.isMuted) return this
      this.isMuted = true
      this.mediaStreamTrack.enabled = false
      this.published?.(true)
      return this
    })
  }

  unmute() {
    return held('unmute', globalThis.fixtureMuteGate, () => {
      if (!this.isMuted) return this
      this.isMuted = false
      this.mediaStreamTrack.enabled = true
      this.published?.(false)
      return this
    })
  }

  // Like LocalTrack.restart: LiveKit captures the device anew on its own (a lost device, a granted
  // permission, a device switch), also for a track B let go of, and reports it.
  restartCapture() {
    const deviceId = this.mediaStreamTrack.getSettings().deviceId
    this.stop()
    const replacement = audioTrack(this.frequency, deviceId)
    replacement.mediaStreamTrack.enabled = !this.isMuted
    this.mediaStreamTrack = replacement.mediaStreamTrack
    this.stop = replacement.stop
    globalThis.fixtureMicCreated?.(this.mediaStreamTrack)
    this.emit(TrackEvent.Restarted, this)
  }

  attach(element = document.createElement('audio')) {
    if (!this.elements.includes(element)) this.elements.push(element)
    element.autoplay = true
    element.srcObject = new MediaStream([this.mediaStreamTrack])
    return element
  }

  detach(element) {
    const elements = element ? this.elements.filter(current => current === element) : this.elements
    for (const current of elements) current.srcObject = null
    this.elements = this.elements.filter(current => !elements.includes(current))
    return elements
  }

  stop() { this.mediaStreamTrack.stop() }
}

// LiveKit 2.26.2 sets isMuted independently of the raw track and reapplies it after the sender changes.
export class LocalAudioTrack extends AudioTrack {
  constructor(raw, constraints, userProvidedTrack) {
    super(raw, toneFor(localStorage.getItem('hallosaurus_key')?.replace('fixture-', '')))
    this.userProvidedTrack = userProvidedTrack
    this.constraints = constraints
    queueMicrotask(() => { raw.enabled = !this.isMuted })
    globalThis.fixtureLocalMic?.(this)
  }

  setTrackMuted(muted) {
    if (this.isMuted === muted && this.mediaStreamTrack.enabled !== muted) return
    this.isMuted = muted
    this.mediaStreamTrack.enabled = !muted
    this.published?.(muted)
  }

  mute() {
    this.setTrackMuted(true)
    return Promise.resolve(this)
  }

  unmute() {
    return held('unmute', globalThis.fixtureMuteGate, async () => {
      if (globalThis.fixtureUnmuteFails) throw new Error('Fixture unmute failed')
      this.setTrackMuted(false)
      await held('unmute-result', globalThis.fixtureUnmuteResultGate, () => {})
      return this
    })
  }

  async replaceTrack(raw, userProvidedTrack) {
    const sender = this.sender
    if (!sender) throw new Error('Fixture has no sender')
    this.userProvidedTrack = userProvidedTrack
    await held('replace-before', globalThis.fixtureReplaceGate, () => assignSender(sender, raw))
    await held('replace-installed', globalThis.fixtureReplaceInstalledGate, () => {
      if (globalThis.fixtureReplaceFails) throw new Error('Fixture replace failed after sender swap')
    })
    this.mediaStreamTrack = raw
    raw.enabled = !this.isMuted
    return this
  }

  // Force the SDK path that provided tracks normally skip. Restarted is emitted after installation.
  restartCapture() {
    const device = this.mediaStreamTrack.getSettings().deviceId
    this.mediaStreamTrack.stop()
    const raw = fixtureCapture(device, 'sdk')
    raw.enabled = !this.isMuted
    if (this.sender) assignSender(this.sender, raw)
    this.mediaStreamTrack = raw
    this.emit(TrackEvent.Restarted, this)
    return raw
  }

  async sdkReacquire() {
    if (!this.userProvidedTrack) this.restartCapture()
  }
}

function assignSender(sender, raw) {
  sender.track = raw
  if (raw) globalThis.fixtureSenderWrites.push({ id: raw.id, on: raw.enabled })
}

function fixtureCapture(deviceId, origin) {
  const name = localStorage.getItem('hallosaurus_key')?.replace('fixture-', '')
  const { mediaStreamTrack: raw } = audioTrack(toneFor(name), deviceId)
  const enabled = Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'enabled')
  Object.defineProperty(raw, 'enabled', {
    get: () => enabled.get.call(raw),
    set(on) {
      globalThis.fixtureEnabledWrites.push({ id: raw.id, on })
      enabled.set.call(raw, on)
    },
  })
  globalThis.fixtureCapturesByOrigin[origin]++
  globalThis.fixtureMicCreated?.(raw)
  return raw
}

globalThis.fixtureEnabledWrites ??= []
globalThis.fixtureSenderWrites ??= []
globalThis.fixtureCapturesByOrigin ??= { browser: 0, sdk: 0 }
Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
  configurable: true,
  value: async ({ audio }) => {
    const id = audio.deviceId?.exact ?? audio.deviceId?.ideal ?? 'default'
    globalThis.fixtureMicRequested?.(id, audio)
    const fails = globalThis.fixtureMicFails
    return held('capture', globalThis.fixtureMicGate, () => {
      if (fails) throw new DOMException('Fixture capture failed', 'NotReadableError')
      return new MediaStream([fixtureCapture(id, 'browser')])
    })
  },
})

// Every hold point records when a call reaches it and when that call is through, so a test waits for exactly
// that step instead of a pause: `fixtureSteps.indexOf('unpublish:done', from)`. The gate is read when the
// call reaches it, as before.
globalThis.fixtureSteps ??= []
async function held(point, gate, work) {
  globalThis.fixtureSteps.push(point + ':reached')
  try {
    await gate
    return await work()
  } finally {
    globalThis.fixtureSteps.push(point + ':done')
  }
}

function participant(name) {
  const publications = new Map()
  return {
    identity: name, name, trackPublications: publications, audioTrackPublications: publications,
    getTrackPublication(source) { return [...publications.values()].find(item => item.source === source) },
    getTrackPublicationByName(name) { return [...publications.values()].find(item => item.trackName === name) },
  }
}

function publication({ sid, name, source, muted, track }) {
  track.mediaStreamTrack.enabled = !muted
  return {
    trackSid: sid, trackName: name, kind: Track.Kind.Audio, source, track,
    audioTrack: track, isMuted: muted, isSubscribed: true,
  }
}

export async function createLocalAudioTrack({ deviceId } = {}) {
  const name = localStorage.getItem('hallosaurus_key')?.replace('fixture-', '')
  globalThis.fixtureMicRequested?.(deviceId)
  await globalThis.fixtureMicGate
  if (globalThis.fixtureMicFails) throw new DOMException('Fixture capture failed', 'NotReadableError')
  const track = audioTrack(toneFor(name), deviceId)
  globalThis.fixtureMicCreated?.(track.mediaStreamTrack)
  globalThis.fixtureLocalMic?.(track)
  return track
}

export class Room {
  state = ConnectionState.Disconnected
  remoteParticipants = new Map()
  listeners = new Map()
  localParticipant = Object.assign(participant(''), {
    publishTrack: (track, options) => this.publish(track, options),
    unpublishTrack: (track, stop) => held('unpublish', globalThis.fixtureUnpublishGate, () => {
      if (globalThis.fixtureUnpublishFails) throw new Error('Fixture unpublish failed')
      return this.unpublish(track, stop)
    }),
    setMicrophoneEnabled: (enabled, options) => this.microphone(enabled, options),
    publishData: async (bytes, options = {}) => {
      this.send({ type: 'data', bytes: [...bytes], topic: options.topic, reliable: options.reliable })
    },
  })

  // Like livekit-client 2.26: unpublishing and a disconnect from the server stop local tracks unless
  // stopLocalTrackOnUnpublish is false, and disconnect() stops them unless it gets `false`.
  constructor(options = {}) {
    this.options = options
    this.onPageLeave = () => { void this.disconnect() }
    ;(globalThis.fixtureRooms ??= []).push(this)
  }

  pageEvents(add) {
    const method = add ? 'addEventListener' : 'removeEventListener'
    if (this.options.disconnectOnPageLeave ?? true) {
      window[method]('pagehide', this.onPageLeave)
      window[method]('beforeunload', this.onPageLeave)
    }
    window[method]('freeze', this.onPageLeave)
  }

  // Like the SDK's handler when the server unpublishes a local track.
  serverUnpublish(name) {
    const item = this.localParticipant.getTrackPublicationByName(name)
    if (item) return this.unpublish(item.track, this.stopsOnUnpublish)
  }

  // Like the SDK's RemoteMute handler, use the local publication's track API.
  remoteMute(muted) {
    const current = this.localParticipant.getTrackPublicationByName('stimme')
    return muted ? current?.mute() : current?.unmute()
  }

  // Calling stop() alone does not dispatch ended.
  endInput() {
    const { track } = this.localParticipant.getTrackPublicationByName('stimme')
    const raw = track.mediaStreamTrack
    raw.stop()
    raw.dispatchEvent(new Event('ended'))
    if (track.userProvidedTrack) void track.mute()
  }

  async sdkInputEvent(event) {
    const track = this.localParticipant.getTrackPublicationByName('stimme')?.track
    globalThis.fixtureSteps.push('sdk:' + event)
    await track?.sdkReacquire?.()
  }

  get stopsOnUnpublish() {
    return this.options.stopLocalTrackOnUnpublish ?? true
  }

  static async getLocalDevices(kind) {
    return [{ kind, deviceId: 'fixture-' + kind, label: 'Fixture ' + kind, groupId: 'fixture' }]
  }

  async switchActiveDevice(kind, id) {
    if (id !== 'default' && id !== 'fixture-' + kind) return false
    if (kind === 'audioinput') globalThis.fixtureSteps.push('sdk:switch-audioinput')
    const mic = kind === 'audioinput' && this.localParticipant.getTrackPublication(Track.Source.Microphone)
    if (mic) {
      const replacement = audioTrack(mic.track.frequency, id)
      replacement.mediaStreamTrack.enabled = !mic.isMuted
      mic.track.stop()
      globalThis.fixtureMicCreated?.(replacement.mediaStreamTrack)
      mic.track.mediaStreamTrack = replacement.mediaStreamTrack
      mic.track.stop = replacement.stop
      this.send({ type: 'unpublish', sid: mic.trackSid })
      this.sendPublication(mic)
      mic.track.emit?.(TrackEvent.Restarted, mic.track)
    }
    this.emit(RoomEvent.ActiveDeviceChanged, kind, id)
    return true
  }
  async startAudio() { await audioContext?.resume() }

  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set())
    this.listeners.get(event).add(handler)
    return this
  }

  off(event, handler) {
    this.listeners.get(event)?.delete(handler)
    return this
  }

  emit(event, ...args) {
    for (const handler of this.listeners.get(event) ?? []) handler(...args)
  }

  changeState(state, event) {
    this.state = state
    this.emit(RoomEvent.ConnectionStateChanged, state)
    if (event) this.emit(event)
  }

  async connect(url, token) {
    const { room, name } = JSON.parse(token)
    const endpoint = new URL(url)
    endpoint.searchParams.set('room', room)
    endpoint.searchParams.set('name', name)
    this.localParticipant.identity = name
    this.localParticipant.name = name
    this.changeState(ConnectionState.Connecting)
    this.pageEvents(true)
    await this.open(endpoint)
  }

  open(endpoint, recovering = false) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(endpoint)
      let joined = false
      this.socket = socket
      socket.onmessage = ({ data }) => {
        if (socket !== this.socket) return
        const packet = JSON.parse(data)
        if (packet.type === 'joined') {
          joined = true
          for (const { name, tracks } of packet.participants) {
            this.addParticipant(name)
            for (const track of tracks) this.addRemoteTrack(name, track)
          }
          for (const item of [...this.localParticipant.trackPublications.values()]) {
            if (recovering && item.track instanceof LocalAudioTrack) {
              const { track, trackName, source } = item
              void this.unpublish(track, false)
              track.sender = {}
              assignSender(track.sender, track.mediaStreamTrack)
              this.registerProvided(track, trackName, source, track.isMuted)
              globalThis.fixtureSteps.push('republish:stimme')
            } else {
              this.sendPublication(item)
            }
          }
          this.changeState(ConnectionState.Connected, recovering ? RoomEvent.Reconnected : RoomEvent.Connected)
          resolve()
        } else {
          this.receive(packet)
        }
      }
      socket.onclose = ({ code }) => {
        reject(new Error('Fixture room connection closed'))
        if (socket !== this.socket) return
        for (const name of this.remoteParticipants.keys()) this.removeParticipant(name)
        if (code === 1012 && joined) {
          this.changeState(ConnectionState.Reconnecting, RoomEvent.Reconnecting)
          this.open(endpoint, true).catch(() => {})
        } else {
          void this.end(code >= 4000 ? code - 4000 : undefined, this.stopsOnUnpublish)
        }
      }
    })
  }

  async disconnect(stopTracks = true) {
    await this.end(DisconnectReason.CLIENT_INITIATED, stopTracks)
  }

  // Like the SDK: releases the room and, while it is not yet disconnected, leaves with stopping the tracks.
  async dispose() {
    if (this.state !== ConnectionState.Disconnected) await this.disconnect()
  }

  async end(reason, stopTracks) {
    const socket = this.socket
    this.socket = null
    this.pageEvents(false)
    socket?.close()
    for (const name of this.remoteParticipants.keys()) this.removeParticipant(name)
    for (const item of this.localParticipant.trackPublications.values()) await this.unpublish(item.track, stopTracks)
    if (this.state !== ConnectionState.Disconnected) {
      this.changeState(ConnectionState.Disconnected)
      this.emit(RoomEvent.Disconnected, reason)
    }
  }

  send(packet) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(packet))
  }

  sendPublication(item) {
    const { trackSid: sid, trackName: name, source, isMuted: muted, track } = item
    const silent = !track.mediaStreamTrack.enabled || track.mediaStreamTrack.readyState !== 'live'
    this.send({ type: 'publish', track: { sid, name, source, muted, silent, frequency: track.frequency } })
  }

  async publish(rawTrack, { name = 'stimme', source = Track.Source.Unknown } = {}) {
    const track = rawTrack instanceof AudioTrack ? rawTrack : new AudioTrack(rawTrack, 880)
    // Like the SDK, the request carries the track's mute state before it waits for the server.
    const mutedAtRequest = track.isMuted
    if (track instanceof LocalAudioTrack) {
      return this.publishProvided(track, name, source, mutedAtRequest)
    }
    // Switches per track name: hold the publish, fail it, or fail it and stop the track as the SDK's
    // 15 s publish timeout does.
    globalThis.fixturePublishing?.(name)
    await globalThis.fixturePublishGate?.[name]
    if (globalThis.fixturePublishFails?.[name] > 0) {
      globalThis.fixturePublishFails[name]--
      throw new Error('Fixture publish failed')
    }
    if (globalThis.fixturePublishStops?.[name]) {
      track.stop()
      throw new Error('Fixture publish timed out')
    }
    // A raw MediaStreamTrack (the Codex copy) counts as muted when disabled. Publishing leaves a local
    // track's own switch alone.
    const enabled = track.mediaStreamTrack.enabled
    const muted = rawTrack instanceof AudioTrack ? mutedAtRequest : !enabled
    const item = publication({ sid: crypto.randomUUID(), name, source, muted, track })
    track.mediaStreamTrack.enabled = enabled
    this.localParticipant.trackPublications.set(item.trackSid, item)
    track.published = muted => this.muteLocal(item, muted)
    this.sendPublication(item)
    this.emit(RoomEvent.LocalTrackPublished, item, this.localParticipant)
    return item
  }

  async publishProvided(track, name, source, muted) {
    globalThis.fixturePublishing?.(name)
    await held('publish-sender', globalThis.fixturePublishSenderGate, () => {
      track.sender = {}
      assignSender(track.sender, track.mediaStreamTrack)
    })
    const item = await held('publish-sid', globalThis.fixturePublishGate?.[name], () => {
      if (globalThis.fixturePublishFails?.[name] > 0) {
        globalThis.fixturePublishFails[name]--
        throw new Error('Fixture publish failed after sender setup')
      }
      if (!this.socket) throw new Error('Fixture room already disconnected')
      return this.registerProvided(track, name, source, muted)
    })
    await held('publish-result', globalThis.fixturePublishResultGate, () => {})
    return item
  }

  registerProvided(track, name, source, muted) {
    const item = { trackSid: crypto.randomUUID(), trackName: name, source, kind: Track.Kind.Audio,
      track, audioTrack: track, isMuted: muted, mute: () => track.mute(), unmute: () => track.unmute() }
    this.localParticipant.trackPublications.set(item.trackSid, item)
    track.published = value => this.muteLocal(item, value)
    this.sendPublication(item)
    this.emit(RoomEvent.LocalTrackPublished, item, this.localParticipant)
    return item
  }

  async unpublish(track, stop = this.stopsOnUnpublish) {
    const item = [...this.localParticipant.trackPublications.values()]
      .find(current => current.track === track || current.track.mediaStreamTrack === track)
    if (!item) return
    this.localParticipant.trackPublications.delete(item.trackSid)
    item.track.published = undefined
    if (item.track instanceof LocalAudioTrack) item.track.sender = undefined
    this.send({ type: 'unpublish', sid: item.trackSid })
    if (stop) item.track.stop()
    this.emit(RoomEvent.LocalTrackUnpublished, item, this.localParticipant)
    return item
  }

  async microphone(enabled, options = {}) {
    const item = this.localParticipant.getTrackPublication(Track.Source.Microphone)
    if (item) {
      this.muteLocal(item, !enabled)
      return item
    }
    if (!enabled) return
    const track = audioTrack(toneFor(this.localParticipant.identity))
    globalThis.fixtureMicCreated?.(track.mediaStreamTrack)
    return this.publish(track, { ...options, source: Track.Source.Microphone })
  }

  muteLocal(item, muted) {
    item.isMuted = muted
    this.emit(muted ? RoomEvent.TrackMuted : RoomEvent.TrackUnmuted, item, this.localParticipant)
    this.send({ type: 'mute', sid: item.trackSid, muted })
  }

  mute(item, owner, muted) {
    item.isMuted = muted
    item.track.isMuted = muted
    item.track.mediaStreamTrack.enabled = !muted
    this.emit(muted ? RoomEvent.TrackMuted : RoomEvent.TrackUnmuted, item, owner)
  }

  addParticipant(name) {
    if (this.remoteParticipants.has(name)) return
    const peer = participant(name)
    this.remoteParticipants.set(name, peer)
    this.emit(RoomEvent.ParticipantConnected, peer)
  }

  removeParticipant(name) {
    const peer = this.remoteParticipants.get(name)
    if (!peer) return
    for (const sid of peer.trackPublications.keys()) this.removeRemoteTrack(name, sid)
    this.remoteParticipants.delete(name)
    this.emit(RoomEvent.ParticipantDisconnected, peer)
  }

  addRemoteTrack(name, description) {
    this.addParticipant(name)
    const peer = this.remoteParticipants.get(name)
    const track = audioTrack(description.frequency)
    const item = publication({ ...description, track })
    globalThis.fixtureRemotePublished?.(name, description)
    peer.trackPublications.set(item.trackSid, item)
    this.emit(RoomEvent.TrackPublished, item, peer)
    this.emit(RoomEvent.TrackSubscribed, track, item, peer)
  }

  removeRemoteTrack(name, sid) {
    const peer = this.remoteParticipants.get(name)
    const item = peer?.trackPublications.get(sid)
    if (!item) return
    peer.trackPublications.delete(sid)
    this.emit(RoomEvent.TrackUnsubscribed, item.track, item, peer)
    this.emit(RoomEvent.TrackUnpublished, item, peer)
    item.track.detach()
    item.track.stop()
  }

  receive(packet) {
    const { type, name, track, sid, muted, bytes, topic, reliable } = packet
    if (type === 'participant-joined') this.addParticipant(name)
    if (type === 'participant-left') this.removeParticipant(name)
    if (type === 'published') this.addRemoteTrack(name, track)
    if (type === 'unpublished') this.removeRemoteTrack(name, sid)
    const peer = this.remoteParticipants.get(name)
    const item = peer?.trackPublications.get(sid)
    if (type === 'muted' && item) this.mute(item, peer, muted)
    if (type === 'data') this.emit(RoomEvent.DataReceived, Uint8Array.from(bytes), peer, reliable ? 0 : 1, topic)
  }
}
