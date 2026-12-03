import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'

// Supabase runs API calls with pg-safeupdate, which rejects UPDATE and DELETE without WHERE.
// The local PGlite tests do not load it, so this check stands in for it.
test('every UPDATE and DELETE in the server schema names its rows', () => {
  const dir = new URL('../sql/', import.meta.url)
  const missing = []
  for (const name of readdirSync(dir).filter(file => file.endsWith('.sql'))) {
    const source = readFileSync(new URL(name, dir), 'utf8').replace(/--[^\n]*/g, '')
    for (const match of source.matchAll(/\b(?:update|delete\s+from)\s+public\.\w+[^;]*;/gis)) {
      if (!/\bwhere\b/i.test(match[0])) missing.push(`${name}: ${match[0].replace(/\s+/g, ' ').slice(0, 80)}`)
    }
  }
  assert.deepEqual(missing, [])
})

// PGlite has no second connection, so the order inside the call rollback is checked here:
// the write lock comes before the highest number is read, else a call confirmed meanwhile could return.
test('the call rollback locks the calls before it reads their highest number', () => {
  const source = readFileSync(new URL('../sql/rueckbau/gespraeche-rueckbau.sql', import.meta.url), 'utf8')
    .replace(/--[^\n]*/g, '')
  const sperre = source.indexOf('lock table public.gespraeche in exclusive mode')
  assert.ok(sperre > 0, 'Sperre fehlt')
  for (const lesen of ['max(id)', 'pg_sequence_last_value']) {
    const stelle = source.indexOf(lesen)
    assert.ok(stelle > sperre, lesen + ' steht vor der Sperre oder fehlt')
  }
})
