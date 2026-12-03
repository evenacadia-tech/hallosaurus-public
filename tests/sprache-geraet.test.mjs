import assert from 'node:assert/strict'
import test from 'node:test'
import { beobachten, melden } from '../src/lib/geraet.js'
import { anrufSteuerung } from '../src/desktop/sprache.js'

// The device side of a call (src/desktop/sprache.js) against a native fake: ring once per
// incoming call, one Windows hint per call while the window is out of sight, choices back as
// 'anruf-aktion' (docs/anrufe.md 7a, "Klingelton und Windows-Hinweis in Stufe 1").
const ruhe = () => new Promise(resolve => setTimeout(resolve, 0))
const anruf = (id, status, richtung = 'eingehend') => ({ id, kanal: 'projekt-b', status, richtung, partner: 'Ben', codex: [], modus: 'offen' })

function geraet({ sichtbar = false, fehlschlagen = false, quittung = true, seite } = {}) {
  const aufrufe = []
  const fenster = { sichtbar }
  const steuerung = anrufSteuerung({
    beobachten, melden, seite,
    aufrufen: async (befehl, args) => {
      aufrufe.push(args === undefined ? [befehl] : [befehl, args])
      if (fehlschlagen) throw { code: 'hinweis', meldung: 'kaputt' }
      if (befehl === 'anruf_hinweis_bestaetigen') return quittung
      return null
    },
    hinweisNoetig: async () => !fenster.sichtbar,
  })
  return { aufrufe, fenster, steuerung, nur: name => aufrufe.filter(([befehl]) => befehl === name) }
}

test('an incoming call rings once and shows one hint while the window is hidden', async t => {
  melden('anruf', null)
  const g = geraet()
  t.after(() => g.steuerung.abmelden())
  melden('anruf', anruf(12, 'klingelt'))
  await ruhe()
  assert.deepEqual(g.aufrufe, [['anruf_klingelton', { id: 12, an: true }], ['anruf_melden', { id: 12, von: 'Ben', kanal: 'projekt-b' }]])

  // Status updates of the same call (Codex switch, revision) neither ring again nor repeat the hint.
  melden('anruf', { ...anruf(12, 'klingelt'), codex: ['Ben'] })
  melden('anruf', anruf(12, 'klingelt'))
  await ruhe()
  assert.equal(g.aufrufe.length, 2)

  // Taken: the ringing stops, and a later null does not stop it twice.
  melden('anruf', anruf(12, 'laeuft'))
  await ruhe()
  assert.deepEqual(g.aufrufe.at(-1), ['anruf_klingelton', { id: 12, an: false }])
  assert.deepEqual(g.nur('anruf_hinweis_weg'), [['anruf_hinweis_weg', { id: 12 }]], 'the hint leaves the screen')
  melden('anruf', null)
  await ruhe()
  assert.equal(g.nur('anruf_klingelton').length, 2)
  assert.equal(g.nur('anruf_melden').length, 1)
  assert.equal(g.nur('anruf_hinweis_weg').length, 1)
})

test('the call shell disposing on pagehide leaves the native deadline and hint available for the next page', async t => {
  melden('anruf', null)
  const seite = new EventTarget()
  seite.addEventListener('pagehide', () => melden('anruf', null))
  const alt = geraet({ seite })
  t.after(() => alt.steuerung.abmelden())
  melden('anruf', anruf(91, 'klingelt'))
  await ruhe()
  assert.equal(alt.nur('anruf_melden').length, 1)

  seite.dispatchEvent(new Event('pagehide'))
  await ruhe()
  assert.deepEqual(alt.nur('anruf_klingelton'), [['anruf_klingelton', { id: 91, an: true }]])
  assert.deepEqual(alt.nur('anruf_hinweis_weg'), [])

  alt.steuerung.abmelden()
  const neu = geraet()
  t.after(() => neu.steuerung.abmelden())
  melden('anruf', anruf(91, 'klingelt'))
  await ruhe()
  assert.equal(neu.nur('anruf_melden').length, 1, 'the new page can report the same incoming call again')
  melden('anruf', null)
  await ruhe()
  assert.deepEqual(neu.nur('anruf_hinweis_weg'), [['anruf_hinweis_weg', { id: 91 }]], 'a real end still removes the hint')
})

test('the Windows hint leaves the screen when its call stops ringing, and only a shown one', async t => {
  melden('anruf', null)
  const g = geraet()
  t.after(() => g.steuerung.abmelden())
  // Missed, declined or aborted: the call's hint comes down.
  for (const [id, status] of [[80, 'verpasst'], [81, 'abgelehnt'], [82, 'abgebrochen'], [83, 'beendet']]) {
    melden('anruf', anruf(id, 'klingelt'))
    await ruhe()
    melden('anruf', anruf(id, status))
    await ruhe()
    assert.deepEqual(g.nur('anruf_hinweis_weg').at(-1), ['anruf_hinweis_weg', { id }], status)
  }
  // A new call replacing a ringing one takes the old hint down and shows its own.
  melden('anruf', anruf(84, 'klingelt'))
  await ruhe()
  melden('anruf', anruf(85, 'klingelt'))
  await ruhe()
  assert.deepEqual(g.nur('anruf_hinweis_weg').at(-1), ['anruf_hinweis_weg', { id: 84 }])
  assert.deepEqual(g.nur('anruf_melden').at(-1), ['anruf_melden', { id: 85, von: 'Ben', kanal: 'projekt-b' }])
  melden('anruf', null)
  await ruhe()
  assert.deepEqual(g.nur('anruf_hinweis_weg').map(([, { id }]) => id), [80, 81, 82, 83, 84, 85])

  // A call that rang while the window was in front had no hint, so nothing is taken down.
  g.fenster.sichtbar = true
  melden('anruf', anruf(86, 'klingelt'))
  await ruhe()
  melden('anruf', anruf(86, 'laeuft'))
  await ruhe()
  assert.equal(g.nur('anruf_hinweis_weg').length, 6)
  assert.equal(g.nur('anruf_melden').length, 6)
})

test('outgoing calls stay silent, a focused window rings without a hint', async t => {
  melden('anruf', null)
  const g = geraet({ sichtbar: true })
  t.after(() => g.steuerung.abmelden())
  melden('anruf', anruf(20, 'klingelt', 'ausgehend'))
  await ruhe()
  assert.deepEqual(g.aufrufe, [])
  melden('anruf', null)
  melden('anruf', anruf(21, 'klingelt'))
  await ruhe()
  assert.deepEqual(g.aufrufe, [['anruf_klingelton', { id: 21, an: true }]])
  // Ended before it was answered (abgebrochen, verpasst, abgelehnt): the ringing stops.
  for (const status of ['abgebrochen']) melden('anruf', anruf(21, status))
  await ruhe()
  assert.deepEqual(g.aufrufe.at(-1), ['anruf_klingelton', { id: 21, an: false }])
})

test('a call that changes while the window check runs gets no hint, and a new call replaces the ringing', async t => {
  melden('anruf', null)
  const aufrufe = []
  let freigeben
  const steuerung = anrufSteuerung({
    beobachten, melden,
    aufrufen: async (befehl, args) => { aufrufe.push([befehl, args]) },
    hinweisNoetig: () => new Promise(resolve => { freigeben = resolve }),
  })
  t.after(() => steuerung.abmelden())
  melden('anruf', anruf(30, 'klingelt'))
  await ruhe()
  melden('anruf', anruf(30, 'laeuft'))
  freigeben(true)
  await ruhe()
  assert.deepEqual(aufrufe, [
    ['anruf_klingelton', { id: 30, an: true }],
    ['anruf_klingelton', { id: 30, an: false }],
  ])

  aufrufe.length = 0
  melden('anruf', anruf(31, 'klingelt'))
  await ruhe()
  melden('anruf', anruf(32, 'klingelt'))
  await ruhe()
  freigeben(true)
  await ruhe()
  assert.deepEqual(aufrufe.slice(0, 3), [
    ['anruf_klingelton', { id: 31, an: true }],
    ['anruf_klingelton', { id: 31, an: false }],
    ['anruf_klingelton', { id: 32, an: true }],
  ])
})

test('a choice from the hint reaches the shell as anruf-aktion and brings the window forward', async t => {
  melden('anruf', null)
  const g = geraet()
  const gesehen = []
  const stop = beobachten('anruf-aktion', detail => gesehen.push(detail))
  t.after(() => { stop(); g.steuerung.abmelden() })
  melden('anruf', anruf(12, 'klingelt'))
  for (const [vorgang, aktion] of ['annehmen', 'ablehnen', 'oeffnen'].entries()) {
    await g.steuerung.aktion({ id: 12, aktion, vorgang: vorgang + 1 })
  }
  g.steuerung.aktion({ id: '12', aktion: 'annehmen' })
  g.steuerung.aktion({ id: 12, aktion: 'loeschen' })
  g.steuerung.aktion(null)
  await ruhe()
  assert.deepEqual(gesehen, [{ id: 12, aktion: 'annehmen' }, { id: 12, aktion: 'ablehnen' }, { id: 12, aktion: 'oeffnen' }])
  assert.deepEqual(g.nur('anruf_hinweis_bestaetigen'), [
    ['anruf_hinweis_bestaetigen', { id: 12, vorgang: 1 }],
    ['anruf_hinweis_bestaetigen', { id: 12, vorgang: 2 }],
  ])
  assert.equal(g.nur('fenster_nach_vorn').length, 3)
})

test('a replaced Windows hint never sends an answer or decline to the call shell', async t => {
  melden('anruf', null)
  const g = geraet()
  const gesehen = []
  const stop = beobachten('anruf-aktion', detail => gesehen.push(detail))
  t.after(() => { stop(); g.steuerung.abmelden() })
  melden('anruf', anruf(12, 'klingelt'))
  await ruhe()
  const alteWahl = () => g.steuerung.aktion({ id: 12, aktion: 'ablehnen', vorgang: 1 })
  melden('anruf', anruf(13, 'klingelt'))
  await ruhe()

  await alteWahl()
  assert.deepEqual(gesehen, [])
  await g.steuerung.aktion({ id: 13, aktion: 'annehmen', vorgang: 2 })
  assert.deepEqual(gesehen, [{ id: 13, aktion: 'annehmen' }])
})

test('failing native calls neither throw nor stop the steering', async t => {
  melden('anruf', null)
  const g = geraet({ fehlschlagen: true })
  t.after(() => g.steuerung.abmelden())
  melden('anruf', anruf(40, 'klingelt'))
  await ruhe()
  melden('anruf', null)
  await ruhe()
  assert.deepEqual(g.aufrufe.map(([befehl]) => befehl), ['anruf_klingelton', 'anruf_melden', 'anruf_hinweis_weg', 'anruf_klingelton'])
})

test('a replacing call never has its ringing overtaken by the stop of the previous one', async t => {
  // A test clock instead of real time, so the order never depends on the load of the machine.
  // Microtasks run out before the next setImmediate, which the clock leaves real.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const weiter = () => new Promise(resolve => setImmediate(resolve))
  melden('anruf', null)
  const ablauf = []
  const steuerung = anrufSteuerung({
    beobachten, melden,
    // The stop of the old call is slow on the native side; the next start must wait for it.
    aufrufen: async (befehl, args) => {
      if (befehl !== 'anruf_klingelton') return
      ablauf.push(`beginn ${args.an}`)
      await new Promise(resolve => setTimeout(resolve, args.an ? 1 : 30))
      ablauf.push(`ende ${args.an}`)
    },
    hinweisNoetig: async () => false,
  })
  t.after(() => steuerung.abmelden())
  melden('anruf', anruf(50, 'klingelt'))
  melden('anruf', anruf(51, 'klingelt'))
  await weiter()
  assert.deepEqual(ablauf, ['beginn true'])
  t.mock.timers.tick(1)
  await weiter()
  assert.deepEqual(ablauf, ['beginn true', 'ende true', 'beginn false'])
  t.mock.timers.tick(29)
  await weiter()
  assert.deepEqual(ablauf, ['beginn true', 'ende true', 'beginn false'], 'the new ringing waits for the slow stop')
  t.mock.timers.tick(1)
  await weiter()
  assert.deepEqual(ablauf, ['beginn true', 'ende true', 'beginn false', 'ende false', 'beginn true'])
  t.mock.timers.tick(1)
  await weiter()
  assert.deepEqual(ablauf, ['beginn true', 'ende true', 'beginn false', 'ende false', 'beginn true', 'ende true'])
})

test('a failed native tone gets one retry for the same call', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const weiter = () => new Promise(resolve => setImmediate(resolve))
  melden('anruf', null)
  const starts = []
  const steuerung = anrufSteuerung({
    beobachten, melden, hinweisNoetig: async () => false,
    aufrufen: async (name, args) => {
      if (name !== 'anruf_klingelton' || !args.an) return
      starts.push(args)
      if (starts.length === 1) throw { code: 'klingelton', meldung: 'Gerät kurz blockiert.' }
    },
  })
  t.after(() => steuerung.abmelden())
  const call = anruf(52, 'klingelt')
  melden('anruf', call)
  await weiter()
  assert.deepEqual(starts, [{ id: 52, an: true }])
  t.mock.timers.tick(400)
  await weiter()
  assert.deepEqual(starts, [{ id: 52, an: true }, { id: 52, an: true }])
  melden('anruf', call)
  t.mock.timers.tick(1000)
  await weiter()
  assert.equal(starts.length, 2)
})

test('a late first report rings only until the server deadline when the call carries its start time', async t => {
  const seit = Date.parse('2026-12-03T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now: seit + 35_000 })
  melden('anruf', null)
  const g = geraet({ sichtbar: true })
  t.after(() => g.steuerung.abmelden())
  melden('anruf', { ...anruf(53, 'klingelt'), angerufen_am: new Date(seit).toISOString() })
  await ruhe()
  assert.deepEqual(g.nur('anruf_klingelton'), [['anruf_klingelton', { id: 53, an: true, restMs: 10000 }]])
})

test('a late native choice with an expired receipt never reaches the shell', async t => {
  melden('anruf', null)
  const g = geraet({ quittung: false })
  const gesehen = []
  const stop = beobachten('anruf-aktion', detail => gesehen.push(detail))
  t.after(() => { stop(); g.steuerung.abmelden() })
  melden('anruf', anruf(54, 'klingelt'))
  await g.steuerung.aktion({ id: 54, aktion: 'annehmen', vorgang: 4 })
  assert.deepEqual(gesehen, [])
  assert.deepEqual(g.nur('anruf_hinweis_bestaetigen'), [['anruf_hinweis_bestaetigen', { id: 54, vorgang: 4 }]])
  assert.deepEqual(g.nur('fenster_nach_vorn'), [])
})

test('a valid native receipt leaves recovery to the native timer even if the first tone failed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const weiter = () => new Promise(resolve => setImmediate(resolve))
  melden('anruf', null)
  let fehlstart
  let starts = 0
  const steuerung = anrufSteuerung({
    beobachten, melden, hinweisNoetig: async () => false,
    aufrufen: async (name, args) => {
      if (name === 'anruf_hinweis_bestaetigen') return true
      if (name !== 'anruf_klingelton' || !args.an) return
      if (++starts === 1) await new Promise((_, reject) => { fehlstart = reject })
    },
  })
  t.after(() => steuerung.abmelden())
  melden('anruf', anruf(54, 'klingelt'))
  await weiter()
  await steuerung.aktion({ id: 54, aktion: 'annehmen', vorgang: 1 })
  fehlstart(new Error('Tonfehler'))
  await weiter()
  t.mock.timers.tick(400)
  await weiter()
  assert.equal(starts, 1)
  t.mock.timers.tick(7600)
  await weiter()
  assert.equal(starts, 1)
})

test('hiding or minimizing the window while a call rings still shows its one hint', async t => {
  melden('anruf', null)
  const g = geraet({ sichtbar: true })
  t.after(() => g.steuerung.abmelden())
  melden('anruf', anruf(60, 'klingelt'))
  await ruhe()
  assert.equal(g.nur('anruf_melden').length, 0, 'focused: no hint yet')
  g.steuerung.fensterGeaendert()
  await ruhe()
  assert.equal(g.nur('anruf_melden').length, 0, 'still focused')
  g.fenster.sichtbar = false
  g.steuerung.fensterGeaendert()
  await ruhe()
  assert.deepEqual(g.nur('anruf_melden'), [['anruf_melden', { id: 60, von: 'Ben', kanal: 'projekt-b' }]])
  // A status update or another focus change of the same call adds no second hint.
  melden('anruf', { ...anruf(60, 'klingelt'), codex: ['Ben'] })
  g.steuerung.fensterGeaendert()
  await ruhe()
  assert.equal(g.nur('anruf_melden').length, 1)
  // Once the call stops ringing, a window change brings no hint.
  melden('anruf', anruf(60, 'laeuft'))
  g.steuerung.fensterGeaendert()
  await ruhe()
  assert.equal(g.nur('anruf_melden').length, 1)
})

test('a window change during a running check is checked again afterwards', async t => {
  melden('anruf', null)
  const antworten = [false, true]
  let freigeben
  const aufrufe = []
  const steuerung = anrufSteuerung({
    beobachten, melden,
    aufrufen: async (befehl, args) => { aufrufe.push([befehl, args]) },
    hinweisNoetig: () => new Promise(resolve => { freigeben = () => resolve(antworten.shift()) }),
  })
  t.after(() => steuerung.abmelden())
  melden('anruf', anruf(70, 'klingelt'))
  await ruhe()
  steuerung.fensterGeaendert()
  freigeben()
  await ruhe()
  freigeben()
  await ruhe()
  assert.deepEqual(aufrufe.filter(([befehl]) => befehl === 'anruf_melden'), [['anruf_melden', { id: 70, von: 'Ben', kanal: 'projekt-b' }]])
})
