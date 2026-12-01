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
