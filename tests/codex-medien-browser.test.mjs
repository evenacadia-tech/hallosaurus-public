import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'

// The real Web Audio mix of src/desktop/codex-medien.js: two distinguishable
// artificial human tracks (440 and 660 Hz) reach Codex, a third track standing for a Codex voice
// (880 Hz) is never handed over and never heard in the mix, and null silences the mix.
test('the mix to Codex carries exactly the human tracks it gets, and null silences it', async t => {
  const server = await createServer({
    cacheDir: 'node_modules/.vite/codex-medien', logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    // No dependency scan: the page imports plain modules, and a scan cut off by close only adds noise.
    optimizeDeps: { noDiscovery: true },
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(server.resolvedUrls.local[0] + 'src/desktop/raum.js', { waitUntil: 'domcontentloaded', timeout: 30000 })
  // A click gives the page the user activation an AudioContext may need.
  await page.mouse.click(5, 5)
  const pegel = await page.evaluate(async () => {
    const { echteMedien } = await import('/src/desktop/codex-medien.js')
    const quelle = new AudioContext()
    const ton = hz => {
      const o = quelle.createOscillator()
      o.frequency.value = hz
      const ziel = quelle.createMediaStreamDestination()
      o.connect(ziel)
      o.start()
      return ziel.stream.getAudioTracks()[0]
    }
    const [anna, ben, codex] = [ton(440), ton(660), ton(880)]
    const medien = echteMedien({ aufrufen: async () => null })
    // Under load the graph takes longer to carry a change, so each measurement waits for the
    // expected state, up to 8 s, and reports the last reading if it never comes.
    const hoerbar = (w, hz) => w[hz] > -70
    // Absent next to loud tones: 20 dB below the weaker one, since audio glitches under load leak
    // broadband noise to about -69 dB; a real track in the mix sits near the tones themselves.
    const fehlt = (w, hz, neben) => w[hz] < Math.min(...neben.map(n => w[n])) - 20
    const messen = async erwartet => {
      const ohr = new AudioContext()
      const analyse = ohr.createAnalyser()
      analyse.fftSize = 8192
      ohr.createMediaStreamSource(new MediaStream([medien.mischSpur()])).connect(analyse)
      const daten = new Float32Array(analyse.frequencyBinCount)
      const bei = hz => {
        const i = Math.round(hz / (ohr.sampleRate / analyse.fftSize))
        return Math.max(...[-2, -1, 0, 1, 2].map(k => daten[i + k]))
      }
      let werte = null
      for (const ende = performance.now() + 8000; performance.now() < ende;) {
        await new Promise(resolve => setTimeout(resolve, 150))
        analyse.getFloatFrequencyData(daten)
        werte = { 440: bei(440), 660: bei(660), 880: bei(880), ruhe: bei(1500) }
        if (erwartet(werte)) break
      }
      await ohr.close()
      return werte
    }
    await medien.senden([anna, ben])
    const beide = await messen(w => hoerbar(w, 440) && hoerbar(w, 660))
    await medien.senden([anna])
    const einer = await messen(w => hoerbar(w, 440) && fehlt(w, 660, [440]))
    await medien.senden(null)
    const keiner = await messen(w => !hoerbar(w, 440) && !hoerbar(w, 660))
    medien.schliessen()
    return { beide, einer, keiner, codexLebt: codex.readyState }
  })
  // A tone in the mix sits near -30 to -45 dB, silence far below -70 dB; leakage under load stays
  // more than 20 dB below the tones.
  const hoerbar = (w, hz) => w[hz] > -70
  const fehlt = (w, hz, neben) => w[hz] < Math.min(...neben.map(n => w[n])) - 20
  assert.ok(hoerbar(pegel.beide, 440) && hoerbar(pegel.beide, 660), JSON.stringify(pegel.beide))
  assert.ok(fehlt(pegel.beide, 880, [440, 660]), 'the Codex track is not in the mix: ' + JSON.stringify(pegel.beide))
  assert.ok(hoerbar(pegel.einer, 440) && fehlt(pegel.einer, 660, [440]), JSON.stringify(pegel.einer))
  assert.ok(!hoerbar(pegel.keiner, 440) && !hoerbar(pegel.keiner, 660), JSON.stringify(pegel.keiner))
  assert.equal(pegel.codexLebt, 'live')
})

async function seiteOeffnen(t, name) {
  const server = await createServer({
    cacheDir: `node_modules/.vite/${name}`, logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    // No dependency scan: the page imports plain modules, and a scan cut off by close only adds noise.
    optimizeDeps: { noDiscovery: true },
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(server.resolvedUrls.local[0] + 'src/desktop/raum.js', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.mouse.click(5, 5)
  return page
}

// An error of Codex after its SDP answer, while the connection still forms, ends the
// start at once instead of getting lost until the connection timeout.
test('an error after the SDP answer ends a forming connection at once', async t => {
  const page = await seiteOeffnen(t, 'codex-medien-stoerung')
  const ergebnis = await page.evaluate(async () => {
    const { echteMedien } = await import('/src/desktop/codex-medien.js')
    // A connection that never reaches 'connected', as when ICE hangs.
    window.RTCPeerConnection = class extends EventTarget {
      constructor() { super(); this.connectionState = 'new'; this.iceGatheringState = 'complete'; this.localDescription = { sdp: 'v=0' } }
      addTransceiver() { return { sender: { replaceTrack: async () => {} } } }
      createDataChannel() { return new EventTarget() }
      async createOffer() { return { type: 'offer', sdp: 'v=0' } }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    }
    const medien = echteMedien({ aufrufen: async () => null, verbindungsFrist: 20000, iceFrist: 10 })
    const beginn = performance.now()
    const start = medien.verbinden({ stimme: 'miko', prompt: 'P', realtimeStartInstructions: '', initialItems: [] })
      .then(() => ({ ok: true }), fehler => ({ ok: false, meldung: fehler.meldung }))
    await new Promise(resolve => setTimeout(resolve, 50))
    medien.antwort('v=0 antwort')
    await new Promise(resolve => setTimeout(resolve, 50))
    medien.abbrechen('Windows meldet einen offenen Ordner.')
    const ende = await start
    medien.schliessen()
    return { ...ende, ms: performance.now() - beginn }
  })
  assert.deepEqual({ ok: ergebnis.ok, meldung: ergebnis.meldung }, { ok: false, meldung: 'Windows meldet einen offenen Ordner.' })
  assert.ok(ergebnis.ms < 2000, `ended after ${Math.round(ergebnis.ms)} ms, not at the 20 s timeout`)
})

// A stopped output track never comes back, so the next call hands out a new live one.
test('a stopped Codex output track is replaced by a new live one', async t => {
  const page = await seiteOeffnen(t, 'codex-medien-spur')
  const ergebnis = await page.evaluate(async () => {
    const { echteMedien } = await import('/src/desktop/codex-medien.js')
    const medien = echteMedien({ aufrufen: async () => null })
    const erste = medien.ausgabeSpur()
    const gleiche = medien.ausgabeSpur() === erste
    erste.stop()
    const zweite = medien.ausgabeSpur()
    zweite.stop()
    const dritte = medien.ausgabeSpur()
    medien.schliessen()
    return { gleiche, erste: erste.readyState, zweite: zweite !== erste, dritte: [dritte.readyState, dritte !== zweite] }
  })
  assert.deepEqual(ergebnis, { gleiche: true, erste: 'ended', zweite: true, dritte: ['live', true] })
})
