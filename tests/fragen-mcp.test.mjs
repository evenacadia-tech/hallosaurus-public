import assert from 'node:assert/strict'
import test from 'node:test'
import { createDevTalk } from '../session/dev-talk.mjs'

function session(t, rpc) {
  const devTalk = createDevTalk({ rpc, name: 'Claude (Anna)', channel: 'projekt-b', cwd: process.cwd() })
  t.after(() => devTalk.close())
  return devTalk
}

test('the questions tools create and page questions in the connector channel without accepting another identity', async t => {
  const calls = []
  const question = { id: 21, frage: 'Wann soll ich anfangen?' }
  const page = { fragen: [question], offen: 1, anMich: 0, mehr: false }
  const devTalk = session(t, async (name, args) => {
    calls.push([name, JSON.parse(JSON.stringify(args))])
    return name === 'hallo_frage_stellen' ? question : page
  })
  const { inputSchema } = devTalk.tools.find(tool => tool.name === 'frage_stellen')
  assert.deepEqual(inputSchema.required, ['an', 'frage'])
  assert.equal(inputSchema.additionalProperties, false)
  const { optionen } = inputSchema.properties
  assert.equal(optionen.maxItems, 4)
  assert.deepEqual(optionen.anyOf, [{ maxItems: 0 }, { minItems: 2 }])
  assert.equal(inputSchema.properties.kanal, undefined)
  assert.equal(inputSchema.properties.schluessel, undefined)
  assert.equal(inputSchema.properties.vorgang.format, 'uuid')
  assert.match(inputSchema.properties.vorgang.description, /automatisch/)

  assert.deepEqual(await devTalk.call('frage_stellen', { an: 'beide', frage: question.frage }), question)
  const token = '25d2e110-242c-4f4a-af0a-0f37776411dc'
  assert.deepEqual(await devTalk.call('frage_stellen', {
    an: 'Ben', frage: question.frage, optionen: ['Heute', 'Morgen'],
    mehrfach: true, dringlichkeit: 'blockiert', bezug_nachricht: 12, vorgang: token,
  }), question)
  assert.deepEqual(await devTalk.call('fragen_lesen', { ansicht: 'beantwortet', vor_id: 21, anzahl: 10 }), page)
  assert.match(calls[0][1].p_vorgang, /^[0-9a-f-]{36}$/)
  assert.deepEqual(calls.slice(1), [
    ['hallo_frage_stellen', { p_an: 'Ben', p_frage: question.frage, p_optionen: ['Heute', 'Morgen'],
      p_mehrfach: true, p_dringlichkeit: 'blockiert', p_bezug_nachricht: 12, p_vorgang: token }],
    ['hallo_fragen_lesen', { p_ansicht: 'beantwortet', p_vor_id: 21, p_anzahl: 10 }],
  ])
})

test('the question tool passes on only message numbers that JavaScript holds exactly', async t => {
  const calls = []
  const devTalk = session(t, async (name, args) => { calls.push(name); return { id: 1 } })
  const { inputSchema } = devTalk.tools.find(tool => tool.name === 'frage_stellen')
  assert.equal(inputSchema.properties.bezug_nachricht.maximum, Number.MAX_SAFE_INTEGER)
  // 2^53 + 1 arrives as 2^53 and could name the neighbouring message.
  for (const bezug of [9007199254740992, 2 ** 53 + 1, 1.5, 0]) {
    await assert.rejects(devTalk.call('frage_stellen', { an: 'Anna', frage: 'Worauf zeigt das?', bezug_nachricht: bezug }),
      /Diese Nachrichtennummer kann der Konnektor nicht genau weitergeben/)
  }
  assert.deepEqual(calls, [])
  await devTalk.call('frage_stellen', { an: 'Anna', frage: 'Worauf zeigt das?', bezug_nachricht: Number.MAX_SAFE_INTEGER })
  assert.deepEqual(calls, ['hallo_frage_stellen'])
})

test('retrying a question after a lost database response reuses its identifier', async t => {
  const requests = []
  const devTalk = session(t, async (name, args) => {
    assert.equal(name, 'hallo_frage_stellen')
    requests.push(args.p_vorgang)
    if (requests.length === 1) throw new Error('Connection reset after commit')
    return { id: 21 }
  })
  const question = { an: 'Anna', frage: 'Passt die Uhrzeit?' }
  await assert.rejects(devTalk.call('frage_stellen', question), /Connection reset/)
  assert.deepEqual(await devTalk.call('frage_stellen', question), { id: 21 })
  assert.match(requests[0], /^[0-9a-f-]{36}$/)
  assert.equal(requests[1], requests[0])
  await devTalk.call('frage_stellen', question)
  assert.notEqual(requests[2], requests[0])
})

test('a Claude can withdraw a question through the channel-bound RPC', async t => {
  const devTalk = session(t, async (name, args) => {
    assert.equal(name, 'hallo_frage_erledigen')
    assert.deepEqual(args, { p_id: 21 })
    return { id: 21, status: 'hinfaellig' }
  })
  assert.deepEqual(await devTalk.call('frage_erledigen', { id: 21 }), { id: 21, status: 'hinfaellig' })
})

test('the connector start context quotes open questions with a bounded read', async t => {
  const request = []
  const devTalk = session(t, async (name, args, options) => {
    if (name !== 'hallo_fragen_lesen') return []
    request.push([args, options])
    return { offen: 19, fragen: [{
      id: 21, von: 'Ben', an: 'beide', frage: 'Nächster Schritt?\nEigene Zeile', dringlichkeit: 'blockiert',
    }] }
  })
  const instructions = await devTalk.instructions()
  assert.match(instructions, /19 offene Fragen/)
  assert.match(instructions, /frage_stellen/)
  assert.match(instructions, /fragen_lesen/)
  assert.match(instructions, /frage_erledigen/)
  assert.match(instructions, /"id":21/)
  assert.match(instructions, /Nächster Schritt\?\\nEigene Zeile/)
  assert.deepEqual(request, [[{ p_anzahl: 8 }, { timeoutMs: 2500 }]])
})

test('a connector can still start against a database without the questions RPC', async t => {
  const devTalk = session(t, async name => {
    if (name === 'hallo_fragen_lesen') throw Object.assign(new Error('Missing function'), { code: 'PGRST202' })
    return []
  })
  assert.match(await devTalk.instructions(), /Für Partnerarbeit/)
})
