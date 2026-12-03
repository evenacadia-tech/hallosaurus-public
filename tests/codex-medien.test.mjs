import assert from 'node:assert/strict'
import test from 'node:test'
import { echteMedien, einsatzMesser } from '../src/desktop/codex-medien.js'

// src/desktop/codex-medien.js against stand-ins for Web Audio, MediaStream, RTCPeerConnection and
// the document, so the order of every step is visible. tests/codex-medien-browser.test.mjs runs the real audio graph.
const warte = ms => new Promise(resolve => setTimeout(resolve, ms))

function umgebung() {
  const protokoll = []
  const kontexte = []
  const spur = name => ({ name, readyState: 'live', enabled: true })
  const knoten = () => ({ connect() {}, disconnect() {} })
  class AudioContext {
    constructor() {
      kontexte.push(this)
      this.currentTime = 0
      this.destination = knoten()
    }
    createMediaStreamDestination() { const s = spur(`ziel-${kontexte.length}-${protokoll.length}`); return { ...knoten(), stream: { getAudioTracks: () => [s] } } }
    createGain() { return { ...knoten(), gain: { value: 0, cancelScheduledValues() {}, setValueAtTime(v) { this.value = v } } } }
    createMediaStreamSource() { return knoten() }
    createAnalyser() { return { ...knoten(), fftSize: 1024, getFloatTimeDomainData(werte) { werte.fill(0) } } }
    async resume() {}
    async close() {}
  }
  class MediaStream { constructor(spuren) { this.spuren = spuren } }
  const pcs = []
  class RTCPeerConnection extends EventTarget {
    constructor() {
      super()
      pcs.push(this)
      this.connectionState = 'connected'
      this.iceGatheringState = 'complete'
      this.localDescription = { sdp: 'v=0' }
      const pc = this
      this.sender = {
        track: undefined,
        // A slow replaceTrack for the mix, an instant one for null: shows whether calls overtake.
        async replaceTrack(neu) {
          protokoll.push(['replaceTrack', neu ? neu.name : null, neu ? null : pc.mischung?.enabled])
          await warte(neu ? 30 : 0)
          this.track = neu
        },
      }
    }
    addTransceiver() { return { sender: this.sender } }
    createDataChannel() { return new EventTarget() }
    async createOffer() { return { type: 'offer', sdp: 'v=0' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() { this.connectionState = 'closed' }
  }
  const audios = []
  const dokument = { createElement: art => { const el = { art, play: async () => {} }; audios.push(el); return el } }
  Object.assign(globalThis, { AudioContext, MediaStream, RTCPeerConnection })
  return { protokoll, kontexte, pcs, audios, dokument }
}

async function verbundeneMedien(u) {
  const aufrufe = []
  const medien = echteMedien({ aufrufen: async (befehl, args) => { aufrufe.push(befehl); return null }, dokument: u.dokument, iceFrist: 10 })
  const start = medien.verbinden({ stimme: 'miko', prompt: 'P', realtimeStartInstructions: '', initialItems: [] })
  await warte(5)
  medien.antwort('v=0 antwort')
  await start
  const pc = u.pcs.at(-1)
  pc.mischung = medien.mischSpur()
  u.protokoll.length = 0
  return { medien, pc, aufrufe }
}

test('the mix to Codex is switched off in the same task, before replaceTrack(null)', async () => {
  const u = umgebung()
  const { medien, pc } = await verbundeneMedien(u)
  const mensch = { name: 'anna-stimme' }
  await medien.senden([mensch])
  assert.equal(pc.mischung.enabled, true)
  const sperre = medien.senden(null)
  assert.equal(pc.mischung.enabled, false, 'switched off before anything awaits')
  await sperre
  assert.deepEqual(u.protokoll.at(-1), ['replaceTrack', null, false])
  assert.equal(pc.sender.track, null)
})

test('senden runs in order, a later null wins, and an empty mix is null', async () => {
  const u = umgebung()
  const { medien, pc } = await verbundeneMedien(u)
  const laut = medien.senden([{ name: 'anna-stimme' }])
  const leise = medien.senden(null)
  await Promise.all([laut, leise])
  assert.equal(pc.sender.track, null, 'the slow mix never overtakes the lock')
  assert.equal(pc.mischung.enabled, false)
  await medien.senden([{ name: 'ben-stimme' }])
  assert.equal(pc.sender.track, pc.mischung)
  assert.equal(pc.mischung.enabled, true, 'on again only once the line carries the mix')
  await medien.senden([])
  assert.equal(pc.sender.track, null, 'no human track left means no sound to Codex')
})

test('a lock without Codex creates no audio context', async () => {
  const u = umgebung()
  const medien = echteMedien({ aufrufen: async () => null, dokument: u.dokument })
  await medien.senden(null)
  await medien.senden([])
  assert.equal(u.kontexte.length, 0)
})

test('the output track is never disabled or stopped, only gated', async () => {
  const u = umgebung()
  const { medien } = await verbundeneMedien(u)
  const eingriffe = []
  const ausgabe = medien.ausgabeSpur()
  Object.defineProperty(ausgabe, 'enabled', { set: wert => eingriffe.push(`enabled=${wert}`), get: () => true })
  ausgabe.stop = () => eingriffe.push('stop()')
  medien.ausgabe(true)
  medien.ausgabe(false)
  await medien.senden([{ name: 'anna-stimme' }])
  await medien.senden(null)
  assert.notEqual(medien.ausgabeSpur({ neu: true }), ausgabe, 'a fresh track leaves the old one alone')
  medien.abbrechen('Test')
  medien.schliessen()
  assert.deepEqual(eingriffe, [])
})

test('the remote Codex track is held by a muted audio element', async () => {
  const u = umgebung()
  const { medien, pc } = await verbundeneMedien(u)
  const track = { name: 'codex-fern', kind: 'audio' }
  const ereignis = new Event('track')
  ereignis.track = track
  pc.dispatchEvent(ereignis)
  assert.equal(u.audios.length, 1)
  assert.equal(u.audios[0].muted, true)
  assert.deepEqual(u.audios[0].srcObject.spuren, [track])
  medien.schliessen()
  assert.equal(u.audios[0].srcObject, null)
})

test('a connection that fails after it stood is reported, a closed old one is not', async () => {
  const u = umgebung()
  const { medien, pc } = await verbundeneMedien(u)
  const gemeldet = []
  medien.beiTrennung(meldung => gemeldet.push(meldung))
  pc.connectionState = 'failed'
  pc.dispatchEvent(new Event('connectionstatechange'))
  assert.deepEqual(gemeldet, ['Die Verbindung zu Codex ist abgebrochen. Hol Codex bitte über „Codex holen“ wieder dazu.'])
  medien.schliessen()
  pc.dispatchEvent(new Event('connectionstatechange'))
  assert.equal(gemeldet.length, 1, 'a connection closed on purpose is no break')
})

test('the onset of Codex voice is the first sound after silence before the gate', async () => {
  let pegel = 0
  let uhr = Date.parse('2026-12-03T01:00:00Z')
  const ctx = { createAnalyser: () => ({ fftSize: 1024, getFloatTimeDomainData: werte => werte.fill(pegel) }) }
  const quelle = { connect() {}, disconnect() {} }
  const messer = einsatzMesser(ctx, quelle, { jetzt: () => new Date(uhr), takt: 5 })
  await warte(20)
  uhr += 1000
  pegel = 0.2
  const einsatz = uhr
  await warte(20)
  uhr += 600
  await warte(20)
  assert.equal(messer.beginn(new Date(uhr)).getTime(), einsatz, 'the onset, not a later moment of the same sound')
  assert.equal(messer.beginn(new Date(einsatz - 1)), null, 'nothing before it')
  assert.equal(messer.beginn(new Date(einsatz + 11000)), null, 'too old for a later transcript')
  assert.equal(messer.beginn(new Date(einsatz + 11000), { ohneFrist: true }).getTime(), einsatz,
    'the privacy boundary can still identify an older onset')
  messer.stop()
})

test('an abort ends the start also while the native voice start hangs', async () => {
  const u = umgebung()
  const medien = echteMedien({ aufrufen: () => new Promise(() => {}), dokument: u.dokument, iceFrist: 10 })
  const start = medien.verbinden({ stimme: 'miko', prompt: 'P', realtimeStartInstructions: '', initialItems: [] })
  await warte(20)
  const beginn = Date.now()
  medien.abbrechen('Codex meldet einen offenen Arbeitsordner.')
  await assert.rejects(start, fehler => fehler.meldung === 'Codex meldet einen offenen Arbeitsordner.')
  assert.ok(Date.now() - beginn < 500, 'no wait for the native deadline')
  medien.schliessen()
})
