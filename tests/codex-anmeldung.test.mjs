import assert from 'node:assert/strict'
import test from 'node:test'
import { anmeldung } from '../src/desktop/anmeldung.js'

// src/desktop/anmeldung.js: an early "Holen" waits for the device's sign-in instead of failing at
// codex.rs while the probe still retries it.
test('waiting for the device resolves when it signs in, also for later callers', async () => {
  const a = anmeldung()
  let bereit = false
  const warten = a.abwarten(5000).then(wert => { bereit = wert; return wert })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bereit, false)
  a.melden()
  assert.equal(await warten, true)
  assert.equal(await a.abwarten(0), true)
})

test('a sign-in timeout leaves the device free to sign in later', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const a = anmeldung()
  const warten = a.abwarten(50)
  t.mock.timers.tick(50)
  assert.equal(await warten, false)
  a.melden()
  assert.equal(await a.abwarten(0), true)
})
