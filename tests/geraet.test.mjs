import assert from 'node:assert/strict'
import test from 'node:test'
import { melden, beobachten } from '../src/lib/geraet.js'

test('the seam replays states to late subscribers but never a request', () => {
  melden('claude', { zustand: 'arbeitet', projekt: 'projekt-b' })
  melden('oeffnen', { app: 'terminal' })

  const seen = []
  const stopClaude = beobachten('claude', detail => seen.push(['claude', detail.zustand]))
  const stopOpen = beobachten('oeffnen', detail => seen.push(['oeffnen', detail.app]))
  assert.deepEqual(seen, [['claude', 'arbeitet']])

  melden('claude', { zustand: 'wartet', projekt: 'projekt-b' })
  melden('oeffnen', { app: 'terminal' })
  assert.deepEqual(seen, [['claude', 'arbeitet'], ['claude', 'wartet'], ['oeffnen', 'terminal']])

  stopClaude()
  stopOpen()
  melden('claude', { zustand: 'bereit', projekt: 'projekt-b' })
  melden('oeffnen', { app: 'chat' })
  assert.equal(seen.length, 3)
})

test('call states are replayed, also null, while call requests and confirmations are not', () => {
  melden('anruf', { id: 12, kanal: 'projekt-b', status: 'klingelt', richtung: 'eingehend', partner: 'Ben', codex: [], modus: 'offen' })
  melden('nur_wir', { zustand: 'wird_privat', block: 'b1', von: 'Ben', gesperrt: [], freigaben: [] })
  melden('codex', { id: 12, zustand: 'aus' })
  melden('mitschrift', { laeuft: false, quelle: 'whisper' })
  melden('codex-rederecht', { id: 12, hat: false })
  melden('anruf-raum', null)
  for (const name of ['anruf-aktion', 'nur_wir-gesperrt', 'codex-aktion', 'codex-beitrag', 'mitschrift-satz']) melden(name, { id: 12 })

  const seen = []
  const names = ['anruf', 'nur_wir', 'codex', 'mitschrift', 'codex-rederecht', 'anruf-raum', 'anruf-aktion', 'nur_wir-gesperrt', 'codex-aktion', 'codex-beitrag', 'mitschrift-satz']
  const stops = names.map(name => beobachten(name, detail => seen.push([name, detail])))
  assert.deepEqual(seen.map(([name]) => name), ['anruf', 'nur_wir', 'codex', 'mitschrift', 'codex-rederecht', 'anruf-raum'])
  assert.deepEqual(seen.find(([name]) => name === 'codex-rederecht')[1], { id: 12, hat: false })
  assert.equal(seen.at(-1)[1], null)

  melden('anruf', null)
  melden('anruf-aktion', { id: 12, aktion: 'annehmen' })
  assert.deepEqual(seen.slice(-2), [['anruf', null], ['anruf-aktion', { id: 12, aktion: 'annehmen' }]])
  for (const stop of stops) stop()
})
