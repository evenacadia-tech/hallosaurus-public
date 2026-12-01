import assert from 'node:assert/strict'
import test from 'node:test'
import { reviseExcerpt, runEditorialJob } from '../supabase/functions/deutschlehrer/worker.js'

test('the editor sends only one selected passage and preserves its database identity', async () => {
  const entry = {id:17,original:'Wir versuchen es.',textart:'Kundenhandout',zielgruppe:'Kunden',internal:'discard'}
  const result = await reviseExcerpt(entry,{apiKey:'fixture',model:'fixture-model',request: async (_url,options) => {
    const payload = JSON.parse(options.body)
    assert.deepEqual(JSON.parse(payload.messages[0].content),{textart:'Kundenhandout',zielgruppe:'Kunden',absatz:'Wir versuchen es.'})
    // Thinking shares max_tokens with the answer, so a 5000-character paragraph needs headroom.
    assert.ok(payload.max_tokens >= 16000)
    assert.equal(payload.output_config.effort,'medium')
    return Response.json({stop_reason:'end_turn',content:[{type:'text',text:'{"fassung":"Wir versuchen es."}'}]})
  }})
  assert.deepEqual(result,{id:17,fassung:'Wir versuchen es.'})
})

// Records the service's database calls and hands out the given leases one after another.
function fakeDatabase(leases) {
  const calls = []
  let token = 0
  return {
    calls,
    newToken: () => 'lease-' + ++token,
    rpc: async (name,args) => {
      calls.push([name,args])
      if (name === 'hallo_stil_lauf_start') return leases.shift() ?? []
    },
  }
}

test('each run first queues the new Claude messages, then stores suggestions and marks single failures', async () => {
  const db = fakeDatabase([[{id:3},{id:8},{id:9}]])
  const count = await runEditorialJob({rpc:db.rpc,newToken:db.newToken,revise:async row => {
    if (row.id === 8) throw new Error('refused for this excerpt')
    return {id:row.id,fassung:'Fassung '+row.id}
  }})
  assert.equal(count,2)
  assert.deepEqual(db.calls[0],['hallo_stil_abend_vormerken',{}])
  const end = db.calls.find(([name]) => name === 'hallo_stil_lauf_ende')[1]
  assert.equal(end.p_token,'lease-1')
  assert.deepEqual(end.p_ergebnisse.sort((a,b) => a.id-b.id),[{id:3,fassung:'Fassung 3'},{id:8,fehler:true},{id:9,fassung:'Fassung 9'}])
  assert.deepEqual(db.calls.at(-1),['hallo_stil_lauf_start',{p_token:'lease-2'}], 'Continues until the queue is empty')
})

test('a temporary API failure releases the lease without counting an attempt', async () => {
  const db = fakeDatabase([[{id:3},{id:8}],[{id:11}]])
  await assert.rejects(runEditorialJob({rpc:db.rpc,newToken:db.newToken,parallel:1,revise:async () => {
    throw Object.assign(new Error('overloaded'),{temporary:true})
  }}),/overloaded/)
  assert.deepEqual(db.calls.filter(([name]) => name === 'hallo_stil_lauf_ende'),[['hallo_stil_lauf_ende',{p_token:'lease-1',p_ergebnisse:null}]])
  assert.equal(db.calls.filter(([name]) => name === 'hallo_stil_lauf_start').length,1, 'No further lease after the API failed')
})

test('a run stops starting requests at its time budget and leaves the rest queued', async () => {
  let clock = 0
  const db = fakeDatabase([[{id:1},{id:2},{id:3},{id:4}],[{id:5}]])
  const count = await runEditorialJob({rpc:db.rpc,newToken:db.newToken,parallel:1,budgetMs:100,now:() => clock,
    revise:async row => { clock += 60; return {id:row.id,fassung:'F'} }})
  assert.equal(count,2)
  const end = db.calls.find(([name]) => name === 'hallo_stil_lauf_ende')[1]
  assert.deepEqual(end.p_ergebnisse.map(result => result.id),[1,2])
  assert.equal(db.calls.filter(([name]) => name === 'hallo_stil_lauf_start').length,1)
})

test('the editor waits and retries when the API is overloaded', async () => {
  const waits = []
  let calls = 0
  const result = await reviseExcerpt({id:4,original:'Text.',textart:'Projektchat',zielgruppe:'Anna und Ben'},{
    apiKey:'fixture',model:'fixture-model',wait:async ms => { waits.push(ms) },
    request: async () => ++calls < 3
      ? new Response('{}',{status:429,headers:{'retry-after':'3'}})
      : Response.json({stop_reason:'end_turn',content:[{type:'text',text:'{"fassung":"Text."}'}]}),
  })
  assert.deepEqual(result,{id:4,fassung:'Text.'})
  assert.deepEqual(waits,[3000,3000])
  await assert.rejects(reviseExcerpt({id:5,original:'Text.',textart:'Projektchat',zielgruppe:'Anna und Ben'},{
    apiKey:'fixture',model:'fixture-model',wait:async () => {},request: async () => new Response('{}',{status:401}),
  }),error => error.temporary === true)
  await assert.rejects(reviseExcerpt({id:6,original:'Text.',textart:'Projektchat',zielgruppe:'Anna und Ben'},{
    apiKey:'fixture',model:'fixture-model',request: async () => Response.json({stop_reason:'refusal',content:[]}),
  }),error => !error.temporary)
})
