import { kanalDaten } from './kanaele.js'

let audioCtx = null

function initAudio() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)()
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
