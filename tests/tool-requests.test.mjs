import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { createToolRelay } from '../session/tool-requests.mjs'
import { seedPeople, testDatabase } from './support/postgres.mjs'

const fields = { request_id: 'abcde', tool_name: 'Read', description: 'Projektübersicht lesen',
  input_preview: '{"file_path":"Projektübersicht.md"}' }

test('only the associated human decides a single live request in the right channel and connector session', async t => {
  const db = await testDatabase(t)
  await seedPeople(db)
  const query = async (expression, values = []) => (await db.query('select ' + expression + ' as result', values)).rows[0].result
  const actor = name => 'fixture-' + name
  const session = randomUUID(), otherSession = randomUUID()
  const register = (name, channel, nonce, description = fields.description) =>
    query('public.hallo_werkzeug_anfragen($1,$2,$3,$4,$5,$6,$7)', [actor(name), channel, nonce,
      fields.request_id, fields.tool_name, description, fields.input_preview])
  const list = async (name, channel) => (await db.query('select * from public.hallo_werkzeug_liste($1,$2)', [actor(name), channel])).rows
  const decide = (name, channel, id, shortId, answer) => query('public.hallo_werkzeug_entscheiden($1,$2,$3,$4,$5)',
    [actor(name), channel, id, shortId, answer])
  const poll = (name, channel, nonce) => query('public.hallo_werkzeug_abholen($1,$2,$3,$4)',
    [actor(name), channel, nonce, fields.request_id])
  const report = (name, channel, nonce, state) => query('public.hallo_werkzeug_melden($1,$2,$3,$4,$5)',
    [actor(name), channel, nonce, fields.request_id, state])

  assert.equal(await query("has_table_privilege('anon','public.tool_permission_requests','SELECT')"), false)
  assert.equal(await query("has_function_privilege('anon','public.hallo_werkzeug_bereinigen()','EXECUTE')"), false)
  await assert.rejects(register('Anna','projekt-b',session), /Claude-Sitzung/)
  await register('Claude (Anna)','projekt-b',session)
  await register('Claude (Anna)','projekt-b',session) // Lost insert acknowledgement.
  await assert.rejects(register('Claude (Anna)','projekt-b',session,'Andere Anfrage'), /belegt/)
  await register('Claude (Anna)','projekt-b',otherSession,'Anderer Prozess')
  await register('Claude (Ben)','projekt-a',otherSession,'Anderer Kanal')

  assert.deepEqual(await list('Ben','projekt-b'), [])
  assert.deepEqual(await list('Anna','projekt-a'), [])
  await assert.rejects(list('Claude (Anna)','projekt-b'), /zuständige Mensch/)
  const cards = await list('Anna','projekt-b')
  assert.equal(cards.length, 2)
  const card = cards.find(item => item.description === fields.description)
  const other = cards.find(item => item.description === 'Anderer Prozess')
  assert.equal(card.state, 'open')
  assert.equal(card.input_preview, fields.input_preview)
  assert.equal(card.session_label, session.slice(0,8))
  assert.ok(!JSON.stringify(cards).includes(session))

  await assert.rejects(decide('Ben','projekt-b',card.id,fields.request_id,'allow'), /Keine eigene/)
  await assert.rejects(decide('Anna','projekt-a',card.id,fields.request_id,'allow'), /Keine eigene/)
  await assert.rejects(decide('Anna','projekt-b',card.id,'bbbbb','allow'), /Keine eigene/)
  await assert.rejects(decide('Claude (Anna)','projekt-b',card.id,fields.request_id,'allow'), /zuständige Mensch/)
  await decide('Anna','projekt-b',card.id,fields.request_id,'deny')
  await decide('Anna','projekt-b',card.id,fields.request_id,'deny')
  await assert.rejects(decide('Anna','projekt-b',card.id,fields.request_id,'allow'), /bereits entschieden/)
  assert.equal(await poll('Claude (Anna)','projekt-b',session), 'deny')
  assert.equal(await poll('Claude (Anna)','projekt-b',otherSession), 'open')
  assert.equal(await poll('Claude (Anna)','projekt-a',session), 'closed')
  assert.equal(await poll('Claude (Ben)','projekt-b',session), 'closed')
  await assert.rejects(poll('Anna','projekt-b',session), /anfragenden Sitzung/)
  await report('Claude (Anna)','projekt-b',session,'sent')
  assert.equal(await poll('Claude (Anna)','projekt-b',session), 'closed')
  const sent = (await list('Anna','projekt-b')).find(item => item.id===card.id)
  assert.equal(sent.state, 'sent')
  assert.equal(sent.input_preview, null)
  await db.query("update public.tool_permission_requests set expires_at=clock_timestamp()-interval '1 second' where id=$1",[other.id])
  await assert.rejects(decide('Anna','projekt-b',other.id,fields.request_id,'allow'), /abgelaufen/)
  assert.equal(await poll('Claude (Anna)','projekt-b',otherSession), 'closed')
  const expired = (await list('Anna','projekt-b')).find(item => item.id===other.id)
  assert.equal(expired.state, 'expired')
  assert.equal(expired.input_preview, null)
  assert.equal(await query('(select count(*)::int from public.chat_messages)'), 0)
})

// Only dispatch-key registration and notification delivery are simulated; no Claude process is started.
const schema = { literal: value => value, object: value => value, string: () => 'string' }
function transport(onNotification = async () => {}) {
  return {
    messages: [],
    setNotificationHandler(definition, handle) {
      assert.equal(definition.method, 'notifications/claude/channel/permission_request')
      this.receive = params => handle({ params })
    },
    async notification(message) { this.messages.push(message); await onNotification(message) },
  }
}

test('relay requires explicit opt-in and only forwards a decision for its own pending notification', async t => {
  const off = createToolRelay({ rpc: () => assert.fail('Unexpected DB request') })
  const stopped = transport()
  await off.attach(stopped)
  assert.deepEqual(off.capabilities, {})
  assert.equal(stopped.receive, undefined)
  off.close()

  let now = 0, decision = 'open', receiptFailures = 0
  const calls = []
  const relay = createToolRelay({ enabled:true, now:() => now, rpc: async (name,args) => {
    calls.push({name,args})
    if (name === 'hallo_werkzeug_abholen') return decision
    if (name === 'hallo_werkzeug_melden' && receiptFailures-- > 0) throw new Error('offline')
  } })
  t.after(relay.close)
  const client = transport()
  assert.deepEqual(relay.capabilities, { 'claude/channel/permission': {} })
  await relay.attach(client,schema)
  await client.receive(fields)
  await relay.poll()
  assert.deepEqual(client.messages, [])
  assert.equal(calls[0].args.p_input_preview,fields.input_preview)
  assert.equal(calls[0].args.p_request_id,fields.request_id)
  assert.ok(calls.every(call => call.args.p_sitzung === calls[0].args.p_sitzung))
  decision='allow'
  receiptFailures=1
  await relay.poll()
  await relay.poll()
  assert.deepEqual(client.messages, [{method:'notifications/claude/channel/permission',params:{request_id:'abcde',behavior:'allow'}}])
  assert.deepEqual(calls.filter(c => c.name==='hallo_werkzeug_melden').map(c => c.args.p_status),['sent','sent'])
  decision='open'
  await client.receive({...fields,request_id:'abcdf'})
  await client.receive({...fields,request_id:'abcdf',description:'Zweite Anfrage mit derselben Kennung'})
  decision='allow'
  await relay.poll()
  assert.equal(calls.at(-1).args.p_status,'terminal')
  assert.equal(client.messages.length,1)
  decision='open'
  await client.receive({...fields,request_id:'abcdn'})
  now+=300_001
  decision='allow'
  await relay.poll()
  assert.equal(calls.at(-1).args.p_status,'terminal')
  assert.equal(client.messages.length,1)
  client.onclose()
  await client.receive({...fields,request_id:'abcxy'})
  assert.equal(client.messages.length,1)
})

test('a closed transport or uncertain write never becomes an execution acknowledgement or automatic retry', async t => {
  let answer = 'open', finishRead
  const receipts = []
  const relay = createToolRelay({enabled:true, rpc:async (name,args) => {
    if (name==='hallo_werkzeug_melden') receipts.push(args.p_status)
    if (name==='hallo_werkzeug_abholen') return answer==='waiting' ? new Promise(resolve=>{finishRead=resolve}) : answer
  }})
  const client=transport(async () => { throw new Error('stdio closed') })
  t.after(relay.close)
  await relay.attach(client,schema)
  await client.receive(fields)
  answer='deny'
  await relay.poll()
  await relay.poll()
  assert.equal(client.messages.length,1)
  assert.equal(client.messages[0].params.behavior,'deny')
  assert.deepEqual(receipts,['uncertain'])
  answer='open'
  await client.receive({...fields,request_id:'abcdf'})
  answer='waiting'
  const reading=relay.poll()
  client.onclose()
  finishRead('allow')
  await reading
  assert.equal(client.messages.length,1)
})
