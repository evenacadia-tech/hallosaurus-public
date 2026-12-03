// WebRTC and Web Audio of the Codex bridge (part A; docs/anrufe.md, 7b). Codex
// hears a Web Audio mix of exactly the tracks src/desktop/codex.js hands over (the two humans).
// Its voice passes one gain node, the gate, which feeds the local speaker and the track part B
// publishes as 'codex'; closing the gate silences both at once.
//
// The output track belongs to part B once handed over (B publishes a clone): it is only ever
// silenced by the gate and withdrawn by the steering, never disabled and never stopped here. Only
// the mix to Codex is switched off directly (enabled = false), and that track never leaves for
// the room.

const ABGEBROCHEN = 'Die Verbindung zu Codex ist abgebrochen. Hol Codex bitte über „Codex holen“ wieder dazu.'
// Level of Codex' voice before the gate that counts as the start of an utterance (RMS, 0..1).
const EINSATZ_SCHWELLE = 0.01
// An onset older than this is not the start of the utterance a transcript reports.
const EINSATZ_ALTER_MS = 10000

function mitFrist(versprechen, ms, meldung) {
  let uhr
  return Promise.race([
    versprechen,
    new Promise((_, reject) => { uhr = setTimeout(() => reject({ meldung }), ms) }),
  ]).finally(() => clearTimeout(uhr))
}

function iceAbwarten(pc, ms) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise(resolve => {
    const uhr = setTimeout(resolve, ms)
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(uhr); resolve() }
    })
  })
}

function verbunden(pc, ms) {
  if (pc.connectionState === 'connected') return Promise.resolve()
  return mitFrist(new Promise((resolve, reject) => {
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'connected') resolve()
      if (['failed', 'closed'].includes(pc.connectionState)) reject({ meldung: ABGEBROCHEN })
    })
  }), ms, 'Codex konnte sich nicht verbinden. Prüf kurz deine Internetverbindung und versuch es noch einmal.')
}

// Watches the level of Codex' voice before the gate and keeps the time of the last onset after
// silence: §7a dates a contribution by its first sound, not by its first transcript.
export function einsatzMesser(ctx, quelle, { jetzt = () => new Date(), takt = 50 } = {}) {
  const analyse = ctx.createAnalyser()
  analyse.fftSize = 1024
  quelle.connect(analyse)
  const werte = new Float32Array(analyse.fftSize)
  let laut = false
  let einsatz = null
  const uhr = setInterval(() => {
    analyse.getFloatTimeDomainData(werte)
    let summe = 0
    for (const wert of werte) summe += wert * wert
    const jetztLaut = Math.sqrt(summe / werte.length) > EINSATZ_SCHWELLE
    if (jetztLaut && !laut) einsatz = jetzt()
    laut = jetztLaut
  }, takt)
  uhr.unref?.()
  return {
    // The onset that belongs to an utterance whose first transcript came at `bis`.
    beginn(bis, { ohneFrist = false } = {}) {
      if (!einsatz || einsatz > bis || (!ohneFrist && bis - einsatz > EINSATZ_ALTER_MS)) return null
      return einsatz
    },
    stop() { clearInterval(uhr); quelle.disconnect(analyse) },
  }
}

export function echteMedien({ aufrufen, verbindungsFrist = 20000, iceFrist = 3000, jetzt = () => new Date(), dokument = globalThis.document }) {
  let ctx = null
  let mischung = null // destination of the mix to Codex
  let tor = null // gain of Codex' voice: 0 silent, 1 audible
  let ausgang = null // destination of the gated voice, published as 'codex'
  let quellen = []
  let pc = null
  let sender = null
  let warten = null
  // Ends a running verbinden() at once when Codex reports an error or its end, also after its SDP
  // answer while the connection still forms.
  let stoerung = null
  // senden() runs its calls one after the other; a newer call makes an older one give up.
  let kette = Promise.resolve()
  let generation = 0
  let trennung = () => {} // the steering's handler for a connection that broke after 'an'
  let hoerer = null // muted <audio> that makes Chromium pull the remote track
  let messer = null

  function kontext() {
    if (!ctx) {
      ctx = new AudioContext()
      mischung = ctx.createMediaStreamDestination()
      tor = ctx.createGain()
      tor.gain.value = 0
      ausgang = ctx.createMediaStreamDestination()
      tor.connect(ausgang)
      tor.connect(ctx.destination)
    }
    ctx.resume?.().catch(() => {})
    return ctx
  }

  // Only the mix to Codex is ever switched off this way; it never leaves for the room.
  function mischungAn(an) {
    const spur = mischung?.stream.getAudioTracks()[0]
    if (spur) spur.enabled = an
  }

  async function sendenJetzt(spuren, gen) {
    if (gen !== generation) return
    if (!spuren?.length) {
      for (const quelle of quellen) quelle.disconnect()
      quellen = []
      if (sender) await sender.replaceTrack(null)
      return
    }
    kontext()
    for (const quelle of quellen) quelle.disconnect()
    quellen = spuren.map(spur => {
      const quelle = ctx.createMediaStreamSource(new MediaStream([spur]))
      quelle.connect(mischung)
      return quelle
    })
    if (sender) await sender.replaceTrack(mischung.stream.getAudioTracks()[0])
    // Only once the line carries the mix again, and only if no lock came meanwhile.
    if (gen === generation) mischungAn(true)
  }

  return {
    // Mixes exactly these tracks for Codex; none (null or an empty list) puts a null track on the
    // sender. Switching off happens in this very task, before replaceTrack: frames already in the
    // graph or the encoder never reach Codex. Without a context nothing is created.
    senden(spuren) {
      const gen = ++generation
      if (!spuren?.length) mischungAn(false)
      kette = kette.catch(() => {}).then(() => sendenJetzt(spuren, gen))
      return kette
    },
    ausgabe(an) {
      kontext()
      tor.gain.cancelScheduledValues(ctx.currentTime)
      tor.gain.setValueAtTime(an ? 1 : 0, ctx.currentTime)
    },
    // The gated voice as a live track. A track that ended (LiveKit stops local tracks on freeze)
    // never comes back, and `neu` asks for a fresh one: the gate then feeds a new destination and
    // the caller publishes that one. The old track is left alone.
    ausgabeSpur({ neu = false } = {}) {
      kontext()
      if (neu || ausgang.stream.getAudioTracks()[0]?.readyState !== 'live') {
        tor.disconnect(ausgang)
        ausgang = ctx.createMediaStreamDestination()
        tor.connect(ausgang)
      }
      return ausgang.stream.getAudioTracks()[0]
    },
    // The track that goes to Codex, for the mix test.
    mischSpur() {
      kontext()
      return mischung.stream.getAudioTracks()[0]
    },
    // When the first sound of the utterance whose first transcript came at `bis` was heard.
    tonBeginn(bis, optionen) {
      return messer?.beginn(bis, optionen) ?? null
    },
    beiTrennung(fn) { trennung = fn },
    async verbinden({ stimme, prompt, realtimeStartInstructions, initialItems }) {
      const meinKontext = kontext()
      const meinPc = new RTCPeerConnection()
      pc = meinPc
      sender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender
      pc.createDataChannel('oai-events')
      pc.addEventListener('track', ({ track }) => {
        if (pc !== meinPc || ctx !== meinKontext) return
        const quelle = meinKontext.createMediaStreamSource(new MediaStream([track]))
        quelle.connect(tor)
        // Chromium feeds a remote WebRTC track into Web Audio only while a media element holds it
        // (crbug 933677); muted, so nothing plays twice.
        if (dokument?.createElement) {
          hoerer = dokument.createElement('audio')
          hoerer.muted = true
          hoerer.srcObject = new MediaStream([track])
          hoerer.play?.()?.catch?.(() => {})
        }
        messer?.stop()
        messer = einsatzMesser(ctx, quelle, { jetzt })
      })
      // An abort (a warning of the bridge, "Nur wir", aus) ends every wait of the start at once, also
      // a native start that hangs.
      const gestoert = new Promise((_, reject) => { stoerung = reject })
      gestoert.catch(() => {})
      const antwort = new Promise((resolve, reject) => { warten = { resolve, reject } })
      antwort.catch(() => {})
      const wartenBis = arbeit => Promise.race([arbeit, gestoert])
      try {
        // A new connection starts with the sound to Codex locked.
        await wartenBis(sender.replaceTrack(null))
        const angebot = await wartenBis(meinPc.createOffer())
        await wartenBis(meinPc.setLocalDescription(angebot))
        await wartenBis(iceAbwarten(meinPc, iceFrist))
        const start = aufrufen('codex_sprache_starten', {
          sdp: meinPc.localDescription.sdp, voice: stimme, prompt, realtimeStartInstructions, initialItems,
        })
        start.catch(() => {})
        await wartenBis(start)
        const sdp = await wartenBis(mitFrist(antwort, verbindungsFrist, 'Codex hat die Sprachverbindung nicht rechtzeitig aufgebaut. Bitte versuch es noch einmal.'))
        await wartenBis(meinPc.setRemoteDescription({ type: 'answer', sdp }))
        await wartenBis(verbunden(meinPc, verbindungsFrist))
      } finally {
        if (pc === meinPc) stoerung = null
      }
      // From now on a broken connection ends Codex visibly.
      meinPc.addEventListener('connectionstatechange', () => {
        if (pc === meinPc && ['failed', 'closed'].includes(meinPc.connectionState)) trennung(ABGEBROCHEN)
      })
    },
    antwort(sdp) {
      warten?.resolve(sdp)
      warten = null
    },
    abbrechen(meldung) {
      warten?.reject({ meldung })
      warten = null
      stoerung?.({ meldung })
      stoerung = null
    },
    schliessen() {
      warten?.reject({ meldung: 'Codex wurde beendet.' })
      warten = null
      stoerung?.({ meldung: 'Codex wurde beendet.' })
      stoerung = null
      generation++
      mischungAn(false)
      for (const quelle of quellen) quelle.disconnect()
      quellen = []
      messer?.stop()
      messer = null
      if (hoerer) hoerer.srcObject = null
      hoerer = null
      const alt = pc
      pc = null
      alt?.close()
      sender = null
      ctx?.close().catch(() => {})
      ctx = mischung = tor = ausgang = null
    },
  }
}
