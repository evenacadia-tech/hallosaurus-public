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
