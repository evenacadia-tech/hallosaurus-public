import assert from 'node:assert/strict'
import test from 'node:test'
import { anmeldung } from '../src/desktop/anmeldung.js'
import { codexSteuerung } from '../src/desktop/codex.js'
import { raumErsatz, spur } from './support/raum-ersatz.mjs'

// Codex in a call on the device side (src/desktop/codex.js; docs/anrufe.md 7a)
// against a native fake, fake media and part A's stand-in for 'anruf-raum'.
// The native bridge has its own Rust tests (src-tauri/src/codex/tests.rs).
const ruhe = () => new Promise(resolve => setImmediate(resolve))
const STATES = new Set(['anruf', 'anruf-raum', 'nur_wir', 'codex', 'codex-rederecht'])

// A local event seam with the replay rules of src/lib/geraet.js, so the tests share no state.
function naht() {
  const hoerer = new Map()
  const letzte = new Map()
  const gesendet = []
  return {
    gesendet,
    nur: name => gesendet.filter(([n]) => n === name).map(([, d]) => d),
    melden(name, detail) {
      if (STATES.has(name)) letzte.set(name, detail)
      gesendet.push([name, detail])
      for (const fn of hoerer.get(name) ?? []) fn(detail)
    },
    beobachten(name, fn) {
      if (!hoerer.has(name)) hoerer.set(name, new Set())
      hoerer.get(name).add(fn)
      if (letzte.has(name)) fn(letzte.get(name))
      return () => hoerer.get(name).delete(fn)
    },
  }
}

// A track that can end like a real one; stop() of a real track fires no 'ended'.
const lebend = id => Object.assign(new EventTarget(), spur(id))

function geraet({ schalter = true, startFehler = null, seite = null, geraetAnmeldung = null } = {}) {
  const n = naht()
  let spuren = 1
  let sitzungen = 0
  let stoppHalten = null
  let startHalten = null
  let sperreHalten = null
  let trennung = () => {}
  const ablauf = [] // native calls and media steps in their order
  const medien = {
    ausgabeSpurObjekt: lebend('codex-ausgabe'),
    async senden(spuren) { ablauf.push(['senden', spuren ? spuren.map(s => s.id) : null]) },
    ausgabe(an) { ablauf.push(['ausgabe', an]) },
    // Like codex-medien.js: a dead track, or a request for a fresh one, gives a new live one.
    ausgabeSpur({ neu = false } = {}) {
      if (neu || medien.ausgabeSpurObjekt.readyState !== 'live') medien.ausgabeSpurObjekt = lebend(`codex-ausgabe-${++spuren}`)
      return medien.ausgabeSpurObjekt
    },
    beiTrennung(fn) { trennung = fn },
    trennen(meldung) { trennung(meldung) },
    async verbinden({ stimme }) { ablauf.push(['verbinden', stimme]) },
    antwort() { ablauf.push(['antwort']) },
    abbrechen(meldung) { ablauf.push(['abbrechen', meldung]) },
    schliessen() { ablauf.push(['schliessen']) },
  }
  let uhr = Date.parse('2026-12-02T23:00:00Z')
  let tone = null
  medien.tonBeginn = () => tone
  const aufrufen = async (befehl, args) => {
    ablauf.push([befehl, args])
    if (befehl === 'codex_starten' && startFehler) throw { meldung: startFehler }
    // The native session number of each start (codex.rs).
    if (befehl === 'codex_starten') {
      if (startHalten) await startHalten()
      return ++sitzungen
    }
    if (befehl === 'codex_stoppen' && stoppHalten) await stoppHalten()
    if (befehl === 'codex_sperre' && args.grund === 'nur_wir' && sperreHalten) await sperreHalten()
    return null
  }
  const steuerung = codexSteuerung({
    beobachten: n.beobachten, melden: n.melden, medien, person: 'Anna',
    jetzt: () => new Date(uhr), spurTakt: 10, seite,
    aufrufen, anmeldungAbwarten: geraetAnmeldung ? () => geraetAnmeldung.abwarten(5000) : undefined,
  })
  steuerung.schalter(schalter)
  return {
    n, ablauf, medien, steuerung,
    vor: ms => { uhr += ms },
    tonBeginnt: (vor = 0) => { tone = new Date(uhr - vor) },
    halteStopp: fn => { stoppHalten = fn },
    halteStart: fn => { startHalten = fn },
    halteSperre: fn => { sperreHalten = fn },
    befehle: name => ablauf.filter(([b]) => b === name),
    tonFreigaben: () => ablauf.filter(([b, an]) => b === 'ausgabe' && an).length,
    zustaende: () => n.nur('codex').map(c => c.zustand),
  }
}

const laeuft = (id = 7, kanal = 'projekt-b') => ({ id, kanal, status: 'laeuft', richtung: 'ausgehend', partner: 'Ben', codex: [], modus: 'offen' })

async function anImGespraech(optionen) {
  const g = geraet(optionen)
  g.n.melden('anruf', laeuft())
  const raum = raumErsatz(7)
  g.n.melden('anruf-raum', raum.nutzlast)
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  for (let i = 0; i < 5; i++) await ruhe()
  return { ...g, raum }
}

async function aeusserung(g, text, { fertig = true, begannVor = 0 } = {}) {
  g.tonBeginnt(begannVor)
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: text, turn: null })
  await ruhe()
  if (fertig) {
    g.vor(1500)
    g.steuerung.ereignis({ art: 'transkript', fertig: true, text, turn: null })
    await ruhe()
  }
}

test('holen starts Codex for the call once its room exists, mixes the two humans and prepares a silent output', async () => {
  const g = geraet()
  g.n.melden('anruf', laeuft())
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  await ruhe()
  assert.deepEqual(g.zustaende(), ['startet'])
  assert.deepEqual(g.befehle('codex_starten'), [], 'waits for the room')
  await assert.rejects(g.steuerung.text('Hallo'), { meldung: 'Codex startet gerade.' })
  await assert.rejects(g.steuerung.sprechen('Hallo'), { meldung: 'Codex startet gerade.' })
  const raum = raumErsatz(7)
  g.n.melden('anruf-raum', raum.nutzlast)
  for (let i = 0; i < 5; i++) await ruhe()
  assert.deepEqual(g.zustaende(), ['startet', 'an'])
  assert.deepEqual(g.befehle('codex_starten'), [['codex_starten', { kanal: 'projekt-b' }]])
  assert.deepEqual(g.befehle('verbinden'), [['verbinden', 'miko']])
  assert.deepEqual(g.befehle('senden').at(-1), ['senden', ['anna-stimme', 'ben-stimme']])
  assert.deepEqual(raum.zustand.veroeffentlicht, [g.medien.ausgabeSpurObjekt])
  assert.equal(g.befehle('ausgabe').some(([, an]) => an), false)
  // The device never calls a call RPC (docs/anrufe.md 7a).
  assert.equal(g.ablauf.some(([b]) => String(b).startsWith('hallo_')), false)
  // The Codex track never goes into the mix, also not after a track swap.
  raum.zustand.partner = spur('ben-stimme-2')
  g.n.melden('anruf-raum', raum.nutzlast)
  await ruhe()
  assert.deepEqual(g.befehle('senden').at(-1), ['senden', ['anna-stimme', 'ben-stimme-2']])
  assert.equal(g.befehle('senden').some(([, ids]) => ids?.includes('codex-ausgabe')), false)
})

test('Codex aus cancels a start waiting for device sign-in even when sign-in arrives later', async t => {
  const geraetAnmeldung = anmeldung()
  t.after(() => geraetAnmeldung.melden())
  const g = geraet({ geraetAnmeldung })
  g.n.melden('anruf', laeuft())
  g.n.melden('anruf-raum', raumErsatz(7).nutzlast)
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  await ruhe()
  assert.deepEqual(g.zustaende(), ['startet'])
  assert.deepEqual(g.befehle('codex_starten'), [])

  g.n.melden('codex-aktion', { id: 7, aktion: 'aus' })
  await ruhe()
  assert.deepEqual(g.zustaende(), ['startet', 'aus'])
  assert.equal(g.befehle('codex_stoppen').length, 1)

  geraetAnmeldung.melden()
  await ruhe()
  assert.deepEqual(g.befehle('codex_starten'), [])
  assert.deepEqual(g.befehle('verbinden'), [])
  assert.deepEqual(g.zustaende(), ['startet', 'aus'])

  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  await ruhe()
  assert.deepEqual(g.befehle('codex_starten'), [['codex_starten', { kanal: 'projekt-b' }]])
  assert.deepEqual(g.zustaende(), ['startet', 'aus', 'startet', 'an'])
})

test('hanging up before device sign-in leaves no late native start', async t => {
  const geraetAnmeldung = anmeldung()
  t.after(() => geraetAnmeldung.melden())
  const g = geraet({ geraetAnmeldung })
  g.n.melden('anruf', laeuft())
  g.n.melden('anruf-raum', raumErsatz(7).nutzlast)
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  await ruhe()
  assert.equal(g.steuerung.zustand().zustand, 'startet')
  g.n.melden('anruf', null)
  geraetAnmeldung.melden()
  await ruhe()
  assert.deepEqual(g.befehle('codex_starten'), [])
  assert.equal(g.steuerung.zustand().zustand, 'aus')
})

test('later, private, off and hang-up stop a held native start immediately', async () => {
  for (const aktion of ['spaeter', 'nur_wir', 'aus', 'auflegen']) {
    const g = geraet()
    let fertig
    g.halteStart(() => new Promise(resolve => { fertig = resolve }))
    g.n.melden('anruf', laeuft())
    g.n.melden('anruf-raum', raumErsatz(7).nutzlast)
    g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
    await ruhe()
    if (aktion === 'auflegen') g.n.melden('anruf', null)
    else if (aktion === 'nur_wir') g.n.melden('nur_wir', { block: 'privat' })
    else g.n.melden('codex-aktion', { id: 7, aktion })
    assert.equal(g.steuerung.zustand().zustand, 'aus', aktion)
    assert.deepEqual(g.befehle('codex_stoppen'), [['codex_stoppen', { hart: true }]], aktion)
    fertig()
    await ruhe()
    assert.deepEqual(g.befehle('verbinden'), [], aktion)
    assert.deepEqual(g.befehle('codex_stoppen').at(-1), ['codex_stoppen', { sitzung: 1 }], aktion)
  }
})

test('a current start still asks the native side about a missing sign-in after the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const grund = 'Melde dich zuerst in Hallosaurus an.'
  const g = geraet({ geraetAnmeldung: anmeldung(), startFehler: grund })
  g.n.melden('anruf', laeuft())
  g.n.melden('anruf-raum', raumErsatz(7).nutzlast)
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  await ruhe()
  assert.deepEqual(g.befehle('codex_starten'), [])

  t.mock.timers.tick(5000)
  await ruhe()
  assert.deepEqual(g.befehle('codex_starten'), [['codex_starten', { kanal: 'projekt-b' }]])
  assert.deepEqual(g.n.nur('codex').at(-1), { id: 7, zustand: 'aus', fehler: grund })
})

test('without the switch, for another call or on a failed start Codex stays off with a reason', async () => {
  const aus = geraet({ schalter: false })
  aus.n.melden('anruf', laeuft())
  aus.n.melden('anruf-raum', raumErsatz(7).nutzlast)
  aus.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  aus.n.melden('codex-aktion', { id: 8, aktion: 'holen' })
  await ruhe()
  assert.deepEqual(aus.n.nur('codex'), [{
    id: 7, zustand: 'aus',
    fehler: 'Codex ist noch ausgeschaltet. Setze in den Einstellungen unter „Codex (Probe)“ den Haken „Codex im Gespräch anbieten“.',
  }])
  assert.deepEqual(aus.befehle('codex_starten'), [])
  await assert.rejects(aus.steuerung.text('Hallo'), { meldung: 'Codex ist ausgeschaltet.' })
  await assert.rejects(aus.steuerung.sprechen('Hallo'), { meldung: 'Codex ist ausgeschaltet.' })

  const kaputt = await anImGespraech({ startFehler: 'Codex ist nicht mit ChatGPT angemeldet.' })
  assert.deepEqual(kaputt.n.nur('codex').at(-1), { id: 7, zustand: 'aus', fehler: 'Codex ist nicht mit ChatGPT angemeldet.' })
  assert.deepEqual(kaputt.befehle('verbinden'), [])
  assert.ok(kaputt.befehle('codex_stoppen').length === 1 && kaputt.befehle('schliessen').length === 1)
})

test('a withdrawn right to speak silences Codex at once and drops the late contribution', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Erster Beitrag, der durchgeht')
  assert.equal(g.tonFreigaben(), 1)

  await aeusserung(g, 'Zweiter Beitrag', { fertig: false })
  const vorher = g.ablauf.length
  g.steuerung.rederecht(false)
  await ruhe()
  assert.deepEqual(g.n.nur('codex-rederecht').at(-1), { id: 7, hat: false })
  assert.deepEqual(g.ablauf.slice(vorher).map(([b, a]) => (b === 'ausgabe' ? `ausgabe ${a}` : b)), ['ausgabe false', 'codex_beitrag_abbrechen', 'codex_sperre'])
  assert.equal(g.raum.zustand.zurueckgezogen, 1)
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Zweiter Beitrag', turn: null })
  await ruhe()
  assert.equal(g.tonFreigaben(), 2, 'the late done does not reopen the gate')
  // Codex keeps listening: no stop, the humans still go to Codex.
  assert.deepEqual(g.befehle('codex_stoppen'), [])
  assert.deepEqual(g.zustaende().at(-1), 'an')
  await assert.rejects(g.steuerung.sprechen('Hallo'), { meldung: 'Codex pausiert gerade.' })
  await aeusserung(g, 'Ohne Rederecht gesprochen')
  assert.equal(g.tonFreigaben(), 2)

  g.steuerung.rederecht(true)
  g.vor(2500) // past the placeholder of the lock
  await aeusserung(g, 'Wieder mit Rederecht')
  assert.equal(g.raum.zustand.veroeffentlicht.length, 2, 'published again before playing')
  assert.equal(g.tonFreigaben(), 3)
})

test('spaeter ends only the running contribution, Codex stays on, and the next output is published again', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Lange Antwort', { fertig: false })
  const vorher = g.ablauf.length
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  await ruhe()
  assert.deepEqual(g.ablauf.slice(vorher).map(([b, a]) => (b === 'ausgabe' ? `ausgabe ${a}` : b)), ['ausgabe false', 'codex_beitrag_abbrechen', 'codex_sperre'])
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Lange Antwort', turn: null })
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [], 'no contribution for the interrupted output, also not from its late done')
  assert.deepEqual(g.zustaende(), ['startet', 'an'])
  assert.deepEqual(g.befehle('codex_stoppen'), [])
  g.vor(2500) // past the placeholder of the lock
  await aeusserung(g, 'Nächste reguläre Antwort')
  assert.equal(g.raum.zustand.veroeffentlicht.length, 2)
  assert.equal(g.tonFreigaben(), 2)
})

test('Später while part B still publishes keeps the old sound shut and drops the late done', async () => {
  const g = await anImGespraech()
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  await ruhe()
  g.vor(2500) // past the placeholder of the lock
  // The next utterance waits for a slow publication.
  let freigeben
  g.raum.nutzlast.veroeffentlichen = () => new Promise(resolve => { freigeben = resolve })
  await aeusserung(g, 'Neue Antwort', { fertig: false })
  // Its done arrives while the publication still runs; then "Später" again.
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Neue Antwort', turn: null })
  await ruhe()
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  await ruhe()
  freigeben(true)
  for (let i = 0; i < 3; i++) await ruhe()
  assert.equal(g.befehle('ausgabe').at(-1)[1], false, 'the gate stays shut after Später')
  assert.deepEqual(g.n.nur('codex-beitrag'), [], 'the late done never reaches the thread')
  assert.equal(g.steuerung.zustand().veroeffentlicht, false)
})

test('a new anruf-raum report with the same id mixes anew but never publishes again', async () => {
  const g = await anImGespraech()
  assert.equal(g.raum.zustand.veroeffentlicht.length, 1)
  for (const partner of [null, spur('ben-stimme-2')]) {
    g.raum.zustand.partner = partner
    g.n.melden('anruf-raum', g.raum.nutzlast)
    await ruhe()
  }
  const gefragt = g.raum.zustand.aufrufe
  await aeusserung(g, 'Weiter ohne Aussetzer')
  assert.equal(g.raum.zustand.aufrufe, gefragt + 1, 'part B is asked before the contribution')
  assert.equal(g.raum.zustand.veroeffentlicht.length, 1, 'no new publication, no gap for the partner')
  assert.equal(g.raum.zustand.zurueckgezogen, 0)
  assert.equal(g.tonFreigaben(), 1)
})

test('a contribution plays only after part B published it; false keeps it out of the room and the thread', async () => {
  const g = await anImGespraech()
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  g.raum.zustand.tor = false
  await aeusserung(g, 'Ins geschlossene Tor')
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
})

test('aus silences first, then stops Codex, and an aus for a stopped Codex is only confirmed', async () => {
  const g = await anImGespraech()
  const vorher = g.ablauf.length
  g.n.melden('codex-aktion', { id: 7, aktion: 'aus' })
  for (let i = 0; i < 3; i++) await ruhe()
  const schritte = g.ablauf.slice(vorher).map(([b, a]) => (b === 'ausgabe' || b === 'senden' ? `${b} ${JSON.stringify(a)}` : b))
  assert.deepEqual(schritte, ['ausgabe false', 'senden null', 'codex_stoppen', 'schliessen'])
  assert.deepEqual(g.n.nur('codex').at(-1), { id: 7, zustand: 'aus' })
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Nach dem Aus', turn: null })
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [])

  const vorZweitem = g.ablauf.length
  g.n.melden('codex-aktion', { id: 7, aktion: 'aus' })
  await ruhe()
  assert.deepEqual(g.ablauf.slice(vorZweitem), [], 'nothing to stop')
  assert.deepEqual(g.zustaende().slice(-2), ['aus', 'aus'])
})

test('the switch off in a call and the end of the call stop Codex; the right to speak is cleared', async () => {
  const g = await anImGespraech()
  g.steuerung.schalter(false)
  for (let i = 0; i < 3; i++) await ruhe()
  assert.deepEqual(g.n.nur('codex').at(-1), { id: 7, zustand: 'aus' })
  assert.equal(g.befehle('codex_stoppen').length, 1)

  for (const raumZuerst of [false, true]) {
    const h = await anImGespraech()
    h.steuerung.rederecht(false)
    if (raumZuerst) h.n.melden('anruf-raum', null)
    h.n.melden('anruf', { ...laeuft(), status: 'beendet' })
    if (!raumZuerst) h.n.melden('anruf-raum', null)
    for (let i = 0; i < 3; i++) await ruhe()
    assert.deepEqual(h.n.nur('codex').at(-1), { id: 7, zustand: 'aus' })
    assert.equal(h.befehle('codex_stoppen').length, 1)
    assert.equal(h.n.nur('codex-rederecht').at(-1), null)
  }
})

test('Nur wir locks all five ways for every section id until null, also while Codex starts or is off', async () => {
  const g = await anImGespraech()
  const menschen = [g.raum.zustand.eigene, g.raum.zustand.partner]
  await aeusserung(g, 'Teil eins', { fertig: false })
  const vorher = g.ablauf.length
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1', von: 'Ben', gesperrt: [], freigaben: [] })
  await ruhe()
  // Ways 1, 4: sender null, output silent and out of the room; then the answer with the id.
  // The line to Codex goes quiet first, then the gate; the running contribution and the native
  // side are locked before the answer.
  assert.deepEqual(g.ablauf.slice(vorher).map(([b, a]) => `${b} ${JSON.stringify(a)}`),
    ['senden null', 'ausgabe false', 'codex_sperre {"grund":"nur_wir"}', 'codex_beitrag_abbrechen undefined'])
  assert.equal(g.raum.zustand.zurueckgezogen, 1)
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [{ block: 'b1' }])
  // Way 5: the running utterance and new ones never reach the thread.
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Teil eins Prüfwort Bernstein', turn: null })
  await aeusserung(g, 'Prüfwort Kupferfalter während Nur wir')
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  // Ways 2, 3: no text and no stand-in speech.
  await assert.rejects(g.steuerung.text('[Hallosaurus] Prüfwort'), { meldung: 'Während „Nur wir“ kannst du Codex keine Nachricht senden.' })
  await assert.rejects(g.steuerung.sprechen('Prüfwort'), { meldung: 'Während „Nur wir“ spricht Codex nicht.' })
  assert.deepEqual([...g.befehle('codex_text'), ...g.befehle('codex_sprechen')], [])
  // The humans' own tracks are never touched; their sound goes on.
  assert.deepEqual(menschen.map(s => [s.readyState, s.enabled]), [['live', true], ['live', true]])

  // The same id again (privat), a server id that differs, and a reconnect keep the lock.
  g.n.melden('nur_wir', { zustand: 'privat', block: 'b1', von: 'Ben', gesperrt: ['Anna', 'Ben'], freigaben: [] })
  await ruhe()
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b2', von: 'Anna', gesperrt: [], freigaben: [] })
  await ruhe()
  g.raum.zustand.eigene = null
  g.raum.zustand.partner = null
  g.n.melden('anruf-raum', g.raum.nutzlast)
  await ruhe()
  g.raum.zustand.eigene = spur('anna-stimme-neu')
  g.raum.zustand.partner = spur('ben-stimme-neu')
  g.n.melden('anruf-raum', g.raum.nutzlast)
  await ruhe()
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [{ block: 'b1' }, { block: 'b1' }, { block: 'b2' }])
  assert.ok(g.befehle('senden').slice(-3).every(([, ids]) => ids === null), 'reconnects never reopen the sound to Codex')
  assert.deepEqual(g.zustaende().at(-1), 'an')

  // Several synthetic sentences of the own human under the same id go to part B, who buffers.
  g.steuerung.testsatz('Synthetischer Satz eins')
  g.vor(2000)
  g.steuerung.testsatz('Synthetischer Satz zwei')
  assert.deepEqual(g.n.nur('mitschrift-satz').map(s => s.text), ['Synthetischer Satz eins', 'Synthetischer Satz zwei'])
  assert.notEqual(g.n.nur('mitschrift-satz')[0].gesprochen_am, g.n.nur('mitschrift-satz')[1].gesprochen_am)

  g.n.melden('nur_wir', null)
  await ruhe()
  assert.deepEqual(g.befehle('senden').at(-1), ['senden', ['anna-stimme-neu', 'ben-stimme-neu']])
  // The text arrived after the section, the answer was already speaking during it.
  await aeusserung(g, 'Direkt danach, noch aus dem privaten Fenster', { begannVor: 100 })
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  g.vor(2500)
  await aeusserung(g, 'Nach Nur wir')
  assert.equal(g.befehle('ausgabe').at(-1)[1], true)
})

test('Nur wir during the start keeps the new connection locked, and it is answered with Codex off', async () => {
  const g = geraet()
  g.n.melden('anruf', laeuft())
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b9', von: 'Ben', gesperrt: [], freigaben: [] })
  await ruhe()
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [{ block: 'b9' }], 'answered without any Codex')
  g.n.melden('anruf-raum', raumErsatz(7).nutzlast)
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  for (let i = 0; i < 5; i++) await ruhe()
  assert.deepEqual(g.zustaende(), ['startet', 'an'])
  assert.ok(g.befehle('senden').every(([, ids]) => ids === null), 'the sender stays null')
  assert.equal(g.befehle('ausgabe').some(([, an]) => an === true), false)
})

test('the room leaving for good stops Codex; a reconnect with the same id does not', async () => {
  const g = await anImGespraech()
  g.raum.zustand.eigene = null
  g.raum.zustand.partner = null
  g.n.melden('anruf-raum', g.raum.nutzlast)
  await ruhe()
  assert.deepEqual(g.befehle('senden').at(-1), ['senden', []], 'nothing to mix, nothing stopped')
  assert.deepEqual(g.befehle('codex_stoppen'), [])
  g.n.melden('anruf-raum', null)
  for (let i = 0; i < 3; i++) await ruhe()
  assert.deepEqual(g.n.nur('codex').at(-1), { id: 7, zustand: 'aus', fehler: 'Die Sprachverbindung wurde unterbrochen. Codex wurde getrennt.' })
  assert.equal(g.befehle('schliessen').length, 1)
})

test('an action without a running call does nothing, and an end during the start fails the start at once', async () => {
  const g = geraet()
  g.n.melden('codex-aktion', { id: null, aktion: 'holen' })
  g.n.melden('codex-aktion', { aktion: 'holen' })
  await ruhe()
  assert.deepEqual(g.n.nur('codex'), [])
  g.n.melden('anruf', laeuft())
  g.n.melden('anruf-raum', raumErsatz(7).nutzlast)
  g.medien.verbinden = () => new Promise((_, reject) => { g.medien.abbrechen = meldung => reject({ meldung }) })
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  for (let i = 0; i < 3; i++) await ruhe()
  g.steuerung.ereignis({ art: 'ende', grund: 'prozess' })
  for (let i = 0; i < 3; i++) await ruhe()
  assert.deepEqual(g.n.nur('codex').at(-1), { id: 7, zustand: 'aus', fehler: 'Codex hat die Verbindung beendet.' })
})

test('an error or the end of the native bridge turns Codex off with a reason', async () => {
  const g = await anImGespraech()
  g.steuerung.ereignis({ art: 'ende', grund: 'prozess' })
  for (let i = 0; i < 3; i++) await ruhe()
  assert.deepEqual(g.n.nur('codex').at(-1), { id: 7, zustand: 'aus', fehler: 'Codex hat die Verbindung beendet.' })
})

test('a done without any delta of its own never opens the audio gate', async () => {
  const g = await anImGespraech()
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Übrig gebliebener Satz', turn: null })
  for (let i = 0; i < 3; i++) await ruhe()
  assert.equal(g.tonFreigaben(), 0)
  // A regular utterance afterwards plays normally.
  await aeusserung(g, 'Neue Antwort')
  assert.equal(g.tonFreigaben(), 1)
})

test('the late done of a silenced utterance stays out after its pause, also with the gate open again', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Alte Antwort', { fertig: false })
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  await ruhe()
  // A new utterance opens the gate again, then the old done arrives more than 10 s later.
  await aeusserung(g, 'Neue Antwort')
  g.vor(11000)
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Alte Antwort', turn: null })
  for (let i = 0; i < 3; i++) await ruhe()
  assert.equal(g.tonFreigaben(), 1, 'neither ambiguous completion reopens the gate')
  await aeusserung(g, 'Dritte Antwort')
  assert.equal(g.tonFreigaben(), 2)
})

for (const [wie, beenden] of [
  ['with its ended event', spur => { spur.readyState = 'ended'; spur.dispatchEvent(new Event('ended')) }],
  ['stopped without any event, as LiveKit stops it', spur => { spur.readyState = 'ended' }],
]) {
  test(`a dead Codex track ${wie} is replaced and published again`, async () => {
    const g = await anImGespraech()
    const alt = g.medien.ausgabeSpurObjekt
    assert.deepEqual(g.raum.zustand.veroeffentlicht.map(s => s.id), ['codex-ausgabe'])
    beenden(alt)
    for (let i = 0; i < 20 && g.raum.zustand.veroeffentlicht.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
    for (let i = 0; i < 3; i++) await ruhe()
    assert.deepEqual(g.raum.zustand.veroeffentlicht.map(s => s.id), ['codex-ausgabe', 'codex-ausgabe-2'])
    assert.equal(g.befehle('ausgabe').some(([, an]) => an), false, 'a replacement stays silent until a contribution')
    assert.equal(g.steuerung.zustand().veroeffentlicht, true)
    assert.equal(g.n.nur('codex').some(c => c.fehler), false)
    await aeusserung(g, 'Weiter zu hören')
    assert.equal(g.tonFreigaben(), 1)
  })
}

test('a dead Codex track that part B does not take again turns Codex off with the reason, and Holen works again', async () => {
  const g = await anImGespraech()
  const veroeffentlichen = g.raum.nutzlast.veroeffentlichen
  g.raum.nutzlast.veroeffentlichen = async () => false
  const alt = g.medien.ausgabeSpurObjekt
  alt.readyState = 'ended'
  alt.dispatchEvent(new Event('ended'))
  for (let i = 0; i < 8; i++) await ruhe()
  assert.deepEqual(g.n.nur('codex').at(-1), {
    id: 7, zustand: 'aus', fehler: 'Codex ist im Gespräch gerade nicht zu hören. Hol Codex bitte über „Codex holen“ wieder dazu.',
  })
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
  assert.equal(g.steuerung.zustand().veroeffentlicht, false)
  assert.equal(g.befehle('codex_stoppen').length, 1, 'no longer listening: microphone and child are cut')
  assert.equal(g.befehle('senden').at(-1)[1], null)
  g.raum.nutzlast.veroeffentlichen = veroeffentlichen
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  for (let i = 0; i < 8; i++) await ruhe()
  assert.equal(g.befehle('codex_starten').length, 2, 'Holen starts Codex anew')
  assert.equal(g.steuerung.zustand().zustand, 'an')
})

test('an utterance that ran while its track died is not reported whole', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Halber Satz', { fertig: false })
  const alt = g.medien.ausgabeSpurObjekt
  alt.readyState = 'ended'
  alt.dispatchEvent(new Event('ended'))
  for (let i = 0; i < 5; i++) await ruhe()
  assert.equal(g.steuerung.zustand().veroeffentlicht, true, 'a new track carries the voice again')
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Halber Satz, dessen Rest verloren ging', turn: null })
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
  await aeusserung(g, 'Nächster ganzer Satz')
  assert.equal(g.tonFreigaben(), 2)
})

test('part B is asked before every contribution; its false keeps that one out and the next plays again', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Eins')
  const veroeffentlichen = g.raum.nutzlast.veroeffentlichen
  // Part B cannot get its copy up within 5 s.
  g.raum.nutzlast.veroeffentlichen = async () => { g.raum.zustand.aufrufe++; return false }
  await aeusserung(g, 'Zwei')
  assert.equal(g.befehle('ausgabe').at(-1)[1], false, 'the gate closes')
  assert.equal(g.steuerung.zustand().veroeffentlicht, false)
  assert.equal(g.n.nur('codex').at(-1).fehler, 'Der Partner hört Codex gerade nicht.')
  g.raum.nutzlast.veroeffentlichen = veroeffentlichen
  await aeusserung(g, 'Drei')
  assert.equal(g.raum.zustand.aufrufe, 4, 'start, Eins, Zwei, Drei')
  assert.equal(g.tonFreigaben(), 2)
  assert.equal(g.befehle('ausgabe').at(-1)[1], true)
  assert.equal(g.zustaende().at(-1), 'an')
})

test('a track that dies while Später holds the gate is only replaced at the next utterance', async () => {
  const g = await anImGespraech()
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  await ruhe()
  const alt = g.medien.ausgabeSpurObjekt
  alt.readyState = 'ended'
  alt.dispatchEvent(new Event('ended'))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(g.raum.zustand.veroeffentlicht.length, 1, 'nothing is published while the gate is shut')
  assert.equal(g.n.nur('codex').some(c => c.fehler), false)
  g.vor(2500) // past the placeholder of the lock
  await aeusserung(g, 'Nach der Pause')
  assert.deepEqual(g.raum.zustand.veroeffentlicht.map(s => s.id), ['codex-ausgabe', 'codex-ausgabe-2'])
})

// ---------------------------------------------------------------------------------------------
// "Nur wir" on the device side.

test('Nur wir interrupts the contribution Codex is preparing', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Halbe Antwort', { fertig: false })
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1', von: 'Ben', gesperrt: [], freigaben: [] })
  for (let i = 0; i < 3; i++) await ruhe()
  assert.equal(g.befehle('codex_beitrag_abbrechen').length, 1)
})

test('a contribution under way when Nur wir began stays out of the thread, also after Nur wir and after 10 s', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Satz vor der Sperre', { fertig: false })
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1', von: 'Ben', gesperrt: [], freigaben: [] })
  for (let i = 0; i < 3; i++) await ruhe()
  g.n.melden('nur_wir', null)
  for (let i = 0; i < 3; i++) await ruhe()
  g.vor(11000)
  // The same answer goes on after a long pause and ends.
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: 'noch mehr', turn: null })
  await ruhe()
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Satz vor der Sperre und noch mehr', turn: null })
  for (let i = 0; i < 3; i++) await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
})

test('Später counts also when the first transcript of the answer comes only after the click', async () => {
  const g = await anImGespraech()
  g.vor(100)
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  await ruhe()
  g.vor(400)
  await aeusserung(g, 'Antwort, die schon unterwegs war', { begannVor: 450 })
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  assert.equal(g.raum.zustand.veroeffentlicht.length, 1, 'the gate did not open again')
})

test('Nur wir discards a late first transcript by voice onset and accepts the next public answer', async () => {
  const g = await anImGespraech()
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1' })
  await ruhe()
  g.vor(300)
  g.tonBeginnt()
  g.vor(200)
  g.n.melden('nur_wir', null)
  await ruhe()
  g.vor(3000)
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: 'Spätes Delta' })
  await ruhe()
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Antwort aus der Sperre' })
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
  await aeusserung(g, 'Neue öffentliche Antwort')
  assert.equal(g.tonFreigaben(), 1)
})

test('a room report while Codex starts never puts live sound on the starting connection', async () => {
  const g = geraet()
  let verbunden
  g.medien.verbinden = async ({ stimme }) => { g.ablauf.push(['verbinden', stimme]); await new Promise(resolve => { verbunden = resolve }) }
  g.n.melden('anruf', laeuft())
  const raum = raumErsatz(7)
  g.n.melden('anruf-raum', raum.nutzlast)
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  for (let i = 0; i < 5; i++) await ruhe()
  assert.equal(g.steuerung.zustand().zustand, 'startet')
  raum.zustand.partner = spur('ben-stimme-2')
  g.n.melden('anruf-raum', raum.nutzlast)
  for (let i = 0; i < 3; i++) await ruhe()
  assert.ok(g.befehle('senden').every(([, ids]) => ids === null), JSON.stringify(g.befehle('senden')))
  verbunden()
  for (let i = 0; i < 5; i++) await ruhe()
  assert.deepEqual(g.befehle('senden').at(-1), ['senden', ['anna-stimme', 'ben-stimme-2']], 'live only once Codex is on')
})

test('Nur wir is confirmed only after part B withdrew the track', async () => {
  const g = await anImGespraech()
  let zurueck
  g.raum.nutzlast.zurueckziehen = () => new Promise(resolve => { zurueck = () => { g.raum.zustand.zurueckgezogen++; resolve() } })
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1', von: 'Ben', gesperrt: [], freigaben: [] })
  for (let i = 0; i < 5; i++) await ruhe()
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [], 'not confirmed while the track is still in the room')
  assert.equal(g.befehle('codex_beitrag_abbrechen').length, 1, 'interrupt already requested during withdrawal')
  zurueck()
  for (let i = 0; i < 5; i++) await ruhe()
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [{ block: 'b1' }])
})

test('a lock during a slow publication takes the published track back at once', async () => {
  const g = await anImGespraech()
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  await ruhe()
  g.vor(2500)
  let freigeben
  g.raum.nutzlast.veroeffentlichen = () => new Promise(resolve => { freigeben = resolve })
  await aeusserung(g, 'Neue Antwort', { fertig: false })
  const vorher = g.raum.zustand.zurueckgezogen
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1', von: 'Ben', gesperrt: [], freigaben: [] })
  for (let i = 0; i < 3; i++) await ruhe()
  freigeben(true)
  for (let i = 0; i < 5; i++) await ruhe()
  assert.equal(g.raum.zustand.zurueckgezogen, vorher + 2, 'withdrawn by the lock and again after the late publication')
  assert.equal(g.steuerung.zustand().veroeffentlicht, false)
})

test('a lock whose line cannot be muted cuts Codex off before it is confirmed', async () => {
  const g = await anImGespraech()
  g.medien.senden = async spuren => {
    g.ablauf.push(['senden', spuren ? spuren.map(s => s.id) : null])
    if (!spuren) throw { meldung: 'replaceTrack(null) scheiterte' }
  }
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1', von: 'Ben', gesperrt: [], freigaben: [] })
  for (let i = 0; i < 8; i++) await ruhe()
  const zuletzt = g.n.gesendet.filter(([name]) => name === 'codex' || name === 'nur_wir-gesperrt').map(([name, d]) => [name, d.zustand ?? d.block])
  assert.deepEqual(zuletzt.slice(-2), [['codex', 'aus'], ['nur_wir-gesperrt', 'b1']], 'Codex is off first, then the lock is confirmed')
  assert.equal(g.befehle('codex_stoppen').length, 1)
})

test('a failed private input lock waits for withdrawal and for the teardown already in progress', async () => {
  const g = await anImGespraech()
  let rejectLock
  let releaseWithdrawal
  let releaseStop
  g.medien.senden = () => rejectLock ? Promise.resolve() : new Promise((_, reject) => { rejectLock = reject })
  g.raum.nutzlast.zurueckziehen = () => releaseWithdrawal ? Promise.resolve() : new Promise(resolve => { releaseWithdrawal = resolve })
  g.halteStopp(() => new Promise(resolve => { releaseStop = resolve }))

  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1' })
  await ruhe()
  g.n.melden('codex-aktion', { id: 7, aktion: 'aus' })
  await ruhe()
  rejectLock(new Error('replaceTrack(null) failed'))
  await ruhe()
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [], 'a failed input cannot confirm while withdrawal is pending')
  releaseWithdrawal()
  await ruhe()
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [], 'withdrawal alone cannot confirm while teardown is pending')
  releaseStop()
  await ruhe()
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [{ block: 'b1' }])
})

test('a rejected native private lock never confirms the block and cuts Codex off', async () => {
  const g = await anImGespraech()
  let quittieren
  g.raum.nutzlast.zurueckziehen = () => new Promise(resolve => { quittieren = resolve })
  g.halteSperre(async () => { throw new Error('native Sperre nicht gesetzt') })
  g.n.melden('nur_wir', { block: 'b6' })
  await ruhe()
  assert.equal(g.steuerung.zustand().zustand, 'aus')
  assert.deepEqual(g.befehle('codex_stoppen'), [['codex_stoppen', { hart: true }]], 'native stop does not wait for the room or pipe')
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [])
  g.raum.nutzlast.zurueckziehen = async () => {}
  quittieren()
  await ruhe()
  g.halteSperre(null)
  g.n.melden('nur_wir', { block: 'b6' })
  await ruhe()
  assert.deepEqual(g.n.nur('nur_wir-gesperrt'), [])
})

test('a page back from freeze asks part B again with the same track, which publishes a stopped copy anew', async () => {
  const seite = new EventTarget()
  const g = await anImGespraech({ seite })
  assert.deepEqual(g.raum.zustand.veroeffentlicht.map(s => s.id), ['codex-ausgabe'])
  await aeusserung(g, 'Satz über den Freeze', { fertig: false })
  // LiveKit stopped the copy while the page was frozen.
  seite.dispatchEvent(new Event('freeze'))
  g.raum.zustand.kopieSteht = false
  seite.dispatchEvent(new Event('resume'))
  for (let i = 0; i < 5; i++) await ruhe()
  assert.deepEqual(g.raum.zustand.veroeffentlicht.map(s => s.id), ['codex-ausgabe', 'codex-ausgabe'], 'the same long-lived track')
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Satz über den Freeze', turn: null })
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [], 'the utterance cut by the freeze is not reported whole')
  // A copy that still stands is not published again.
  seite.dispatchEvent(new Event('resume'))
  for (let i = 0; i < 5; i++) await ruhe()
  assert.equal(g.raum.zustand.veroeffentlicht.length, 2)
})

test('the published track is never disabled or stopped, only gated and withdrawn', async () => {
  const eingriffe = []
  const g = await anImGespraech()
  const spur = new Proxy(g.medien.ausgabeSpurObjekt, {
    set(ziel, name, wert) { if (name === 'enabled') eingriffe.push(`enabled=${wert}`); ziel[name] = wert; return true },
    get(ziel, name) { if (name === 'stop') return () => eingriffe.push('stop()'); const wert = ziel[name]; return typeof wert === 'function' ? wert.bind(ziel) : wert },
  })
  g.medien.ausgabeSpurObjekt = spur
  g.steuerung.rederecht(false)
  g.steuerung.rederecht(true)
  g.vor(2500)
  await aeusserung(g, 'Wieder da')
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1', von: 'Ben', gesperrt: [], freigaben: [] })
  for (let i = 0; i < 3; i++) await ruhe()
  g.n.melden('nur_wir', null)
  g.n.melden('codex-aktion', { id: 7, aktion: 'aus' })
  for (let i = 0; i < 5; i++) await ruhe()
  assert.deepEqual(eingriffe, [])
})

test('an anonymous Guten Morgen cannot reach the thread during a 300 ms pause', async t => {
  const g = await anImGespraech()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await aeusserung(g, 'Guten Morgen', { fertig: false })
  assert.equal(g.befehle('ausgabe').at(-1)[1], true, 'the first word can be heard')
  // Reproduce the old meter accepting a quiet tail at 250 ms, before the second word.
  g.medien.ausgabeBeleg = () => new Promise(resolve => setTimeout(() => resolve(new Date()), 250))
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Guten Morgen' })
  t.mock.timers.tick(250)
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  t.mock.timers.tick(50)
  g.tonBeginnt()
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
  assert.deepEqual(g.n.nur('codex-beitrag'), [], 'the later sound cannot authenticate the anonymous text')
})

test('the next contribution stays silent during a pending publication and a late false', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Erster Satz')
  let freigeben
  g.raum.nutzlast.veroeffentlichen = () => new Promise(resolve => { freigeben = resolve })
  g.tonBeginnt()
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: 'Zweiter' })
  await ruhe()
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
  const vorher = g.befehle('ausgabe').length
  freigeben(false)
  await ruhe()
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Zweiter Satz' })
  assert.equal(g.befehle('ausgabe').length, vorher)
  assert.equal(g.tonFreigaben(), 1)
})

test('a false publication still shows the hint after a short transcript has finished', async () => {
  const g = await anImGespraech()
  let freigeben
  g.raum.nutzlast.veroeffentlichen = () => new Promise(resolve => { freigeben = resolve })
  await aeusserung(g, 'Schon fertig')
  freigeben(false)
  await ruhe()
  assert.equal(g.n.nur('codex').at(-1).fehler, 'Der Partner hört Codex gerade nicht.')
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  assert.equal(g.befehle('ausgabe').some(([, an]) => an), false)
})

test('audio before publication is lost and the partial sentence is not reported as complete', async () => {
  const g = await anImGespraech()
  let freigeben
  g.raum.nutzlast.veroeffentlichen = () => new Promise(resolve => { freigeben = resolve })
  g.tonBeginnt()
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: 'Teil' })
  await ruhe()
  g.vor(500)
  assert.equal(g.befehle('ausgabe').some(([, an]) => an), false)
  freigeben(true)
  await ruhe()
  assert.deepEqual(g.befehle('ausgabe'), [['ausgabe', true]], 'no replay before opening the gate')
  g.tonBeginnt()
  g.vor(500)
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: ' des Satzes' })
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Teil des Satzes' })
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
})

test('audio that starts after the transcript but before the publication is also clipped', async () => {
  const g = await anImGespraech()
  let freigeben
  g.raum.nutzlast.veroeffentlichen = () => new Promise(resolve => { freigeben = resolve })
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: 'Ein' })
  await ruhe()
  g.vor(120)
  g.tonBeginnt()
  g.vor(200)
  freigeben(true)
  await ruhe()
  g.vor(200)
  g.tonBeginnt()
  g.vor(500)
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: ' verlorener Anfang' })
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Ein verlorener Anfang' })
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
})

test('overlapping anonymous transcripts after Später cannot share an audible onset', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Unterbrochen', { fertig: false })
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  g.vor(600)
  g.tonBeginnt()
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: 'Überlapp' })
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Unterbrochen' })
  g.steuerung.ereignis({ art: 'transkript', fertig: false, text: 'Fortsetzung' })
  await ruhe()
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Überlappender Satz' })
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
  g.vor(800)
  await aeusserung(g, 'Ein eigener Satz')
  assert.equal(g.tonFreigaben(), 2)
})

test('a late anonymous done cannot replace the text of the currently audible answer', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Erste alte Antwort', { fertig: false })
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Andere überlappende Antwort' })
  g.vor(1000)
  await aeusserung(g, 'Dritte, hörbare Antwort', { fertig: false })
  assert.equal(g.befehle('ausgabe').at(-1)[1], true)
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Erste alte Antwort' })
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Dritte, hörbare Antwort' })
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
})

test('Später interrupts the playback tail at once', async t => {
  const g = await anImGespraech()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await aeusserung(g, 'Noch nicht ganz bestätigt')
  assert.equal(g.befehle('ausgabe').at(-1)[1], true)
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
  t.mock.timers.tick(250)
  await ruhe()
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
})

test('a silent track loss immediately before done cannot reach the thread', async () => {
  const g = await anImGespraech()
  await aeusserung(g, 'Nur ein Teil', { fertig: false })
  g.medien.ausgabeSpurObjekt.readyState = 'ended'
  g.steuerung.ereignis({ art: 'transkript', fertig: true, text: 'Nur ein Teil' })
  assert.equal(g.befehle('ausgabe').at(-1)[1], false)
  assert.deepEqual(g.n.nur('codex-beitrag'), [])
})

test('a teardown is bound to its own run: report, closing and events of an older session', async () => {
  const g = await anImGespraech()
  let stopp
  g.halteStopp(() => new Promise(resolve => { stopp = resolve }))
  g.n.melden('codex-aktion', { id: 7, aktion: 'aus' })
  for (let i = 0; i < 3; i++) await ruhe()
  // A new start while the old one is still being torn down waits for it.
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  for (let i = 0; i < 3; i++) await ruhe()
  assert.equal(g.befehle('verbinden').length, 1, 'no new connection before the old one is closed')
  stopp()
  for (let i = 0; i < 8; i++) await ruhe()
  const reihenfolge = g.ablauf.map(([b]) => b).filter(b => ['schliessen', 'verbinden'].includes(b))
  assert.deepEqual(reihenfolge, ['verbinden', 'schliessen', 'verbinden'])
  assert.deepEqual(g.zustaende().slice(-3), ['aus', 'startet', 'an'])
  // An end of the first native session never touches the second.
  g.steuerung.ereignis({ art: 'ende', grund: 'prozess', sitzung: 1 })
  for (let i = 0; i < 3; i++) await ruhe()
  assert.equal(g.steuerung.zustand().zustand, 'an')
  g.steuerung.ereignis({ art: 'ende', grund: 'prozess', sitzung: 2 })
  for (let i = 0; i < 5; i++) await ruhe()
  assert.equal(g.steuerung.zustand().zustand, 'aus')
})

test('holen queued behind teardown cannot join a different call', async () => {
  const g = await anImGespraech()
  let stopp
  g.halteStopp(() => new Promise(resolve => { stopp = resolve }))
  g.n.melden('codex-aktion', { id: 7, aktion: 'aus' })
  await ruhe()
  g.n.melden('codex-aktion', { id: 7, aktion: 'holen' })
  g.n.melden('anruf', null)
  g.n.melden('anruf', laeuft(8, 'projekt-a'))
  g.n.melden('anruf-raum', raumErsatz(8).nutzlast)
  stopp()
  await ruhe()
  assert.equal(g.steuerung.zustand().zustand, 'aus')
  assert.deepEqual(g.befehle('codex_starten'), [['codex_starten', { kanal: 'projekt-b' }]])
})

test('teardown withdraws from the old room even when a new one arrives while the input is closing', async () => {
  const g = await anImGespraech()
  let frei
  g.medien.senden = () => new Promise(resolve => { frei = resolve })
  g.n.melden('codex-aktion', { id: 7, aktion: 'aus' })
  await ruhe()
  g.n.melden('anruf', laeuft(8, 'projekt-a'))
  const neu = raumErsatz(8)
  g.n.melden('anruf-raum', neu.nutzlast)
  frei()
  await ruhe()
  assert.equal(g.raum.zustand.zurueckgezogen, 1)
  assert.equal(neu.zustand.zurueckgezogen, 0)
})

test('a connection that breaks after Codex is on ends Codex visibly', async () => {
  const g = await anImGespraech()
  const meldung = 'Die Verbindung zu Codex ist abgebrochen. Hol Codex bitte über „Codex holen“ wieder dazu.'
  g.medien.trennen(meldung)
  for (let i = 0; i < 5; i++) await ruhe()
  assert.deepEqual(g.n.nur('codex').at(-1), { id: 7, zustand: 'aus', fehler: meldung })
})

test('the native side holds its own lock for Nur wir and Später', async () => {
  const g = await anImGespraech()
  const sperren = () => g.befehle('codex_sperre').map(([, a]) => a.grund)
  assert.deepEqual(sperren(), [null], 'a start sets the lock free')
  g.n.melden('codex-aktion', { id: 7, aktion: 'spaeter' })
  for (let i = 0; i < 3; i++) await ruhe()
  g.n.melden('nur_wir', { zustand: 'wird_privat', block: 'b1', von: 'Ben', gesperrt: [], freigaben: [] })
  for (let i = 0; i < 3; i++) await ruhe()
  g.n.melden('nur_wir', null)
  for (let i = 0; i < 3; i++) await ruhe()
  g.vor(2500)
  await aeusserung(g, 'Nach der Pause')
  assert.deepEqual(sperren(), [null, 'spaeter', 'nur_wir', 'spaeter', null])
})
