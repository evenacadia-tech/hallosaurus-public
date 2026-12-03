import { kanalDaten } from './kanaele.js'

let audioCtx = null
let onAudioReady
let ringUntil = 0
let ringTimer
let ringTone
let resumingRingAudio

function stopTone() {
  if (!ringTone) return
  try { ringTone.stop() } catch { /* The oscillator already ended. */ }
  ringTone = null
}

function ringPulse() {
  const remaining = (ringUntil - performance.now()) / 1000
  if (remaining <= 0) { setCallRinging(0); return }
  if (!audioCtx || ringTone) return
  if (audioCtx.state === 'suspended' && !resumingRingAudio) {
    resumingRingAudio = audioCtx.resume().then(ringPulse, () => {})
      .finally(() => { resumingRingAudio = null })
  }
  if (audioCtx.state !== 'running') return
  const at = audioCtx.currentTime
  const tone = audioCtx.createOscillator()
  const envelope = audioCtx.createGain()
  tone.frequency.value = 520
  for (const offset of [0, 0.26]) {
    envelope.gain.setValueAtTime(0, at + offset)
    envelope.gain.linearRampToValueAtTime(0.13, at + offset + 0.025)
    envelope.gain.setValueAtTime(0.13, at + offset + 0.16)
    envelope.gain.linearRampToValueAtTime(0, at + offset + 0.2)
  }
  tone.connect(envelope).connect(audioCtx.destination)
  tone.onended = () => {
    tone.disconnect()
    envelope.disconnect()
    if (ringTone === tone) ringTone = null
  }
  ringTone = tone
  tone.start(at)
  tone.stop(at + Math.min(0.46, remaining))
}

// Rings for `duration` ms from now, at most 45 s, on the monotonic clock: a wrong or jumping PC clock
// neither silences nor prolongs the ringer. The server still ends the ring by changing the call's status.
export function setCallRinging(duration) {
  clearInterval(ringTimer)
  stopTone()
  ringUntil = Number.isFinite(duration) && duration > 0 ? performance.now() + Math.min(duration, 45_000) : 0
  onAudioReady = ringUntil ? ringPulse : undefined
  if (!onAudioReady) return
  onAudioReady()
  ringTimer = setInterval(ringPulse, 2_500)
}

function initAudio() {
  const Context = window.AudioContext || window.webkitAudioContext
  if (!audioCtx && Context) audioCtx = new Context()
  if (audioCtx?.state === 'suspended') audioCtx.resume().then(() => onAudioReady?.()).catch(() => {})
  else onAudioReady?.()
}

export function setupAudio() {
  document.addEventListener('click', initAudio, { once: true })
  document.addEventListener('keydown', initAudio, { once: true })
}

export function playNotif() {
  if (!audioCtx) return
  if (audioCtx.state === 'suspended') audioCtx.resume()
  try {
    const t = audioCtx.currentTime

    // Note 1: soft G5
    const o1 = audioCtx.createOscillator()
    const g1 = audioCtx.createGain()
    o1.type = 'sine'; o1.frequency.value = 784
    g1.gain.setValueAtTime(0, t)
    g1.gain.linearRampToValueAtTime(0.15, t + 0.015)
    g1.gain.exponentialRampToValueAtTime(0.001, t + 0.3)
    o1.connect(g1); g1.connect(audioCtx.destination)
    o1.start(t); o1.stop(t + 0.3)

    // Note 2: delayed C6
    const o2 = audioCtx.createOscillator()
    const g2 = audioCtx.createGain()
    o2.type = 'sine'; o2.frequency.value = 1047
    g2.gain.setValueAtTime(0, t + 0.12)
    g2.gain.linearRampToValueAtTime(0.12, t + 0.135)
    g2.gain.exponentialRampToValueAtTime(0.001, t + 0.5)
    o2.connect(g2); g2.connect(audioCtx.destination)
    o2.start(t + 0.12); o2.stop(t + 0.5)
  } catch { /* audio error, ignore */ }
}

export async function requestNotifPerm() {
  if ('Notification' in window && Notification.permission === 'default') {
    try { await Notification.requestPermission() } catch { /* Permission can require a direct gesture. */ }
  }
}

export function showDesktopNotif(msg) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return
  if (document.hasFocus()) return
  const body = msg.attachment_url && !msg.message
    ? `${msg.user_name} sent a file`
    : `${msg.user_name}: ${msg.message}`
  new Notification(`Hallosaurus · ${kanalDaten(msg.kanal).name}`, { body })
}
