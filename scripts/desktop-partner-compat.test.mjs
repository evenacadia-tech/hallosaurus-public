import assert from 'node:assert/strict'
import test from 'node:test'
import { externalPartners } from '../tests/support/external-partner.mjs'

for (const [oldSide,first] of [['Anna','Anna'],['Ben','Anna']]) {
  test('external partners complete their Git work and stop together with '+oldSide+' on 70c07db', async t=>{
    const fixture=await externalPartners(t,{[oldSide]:'70c07db'})
    const partners={}
    for(const who of ['Anna','Ben']){
      const terminal=partners[who]=await fixture.start(who)
      assert.equal((await terminal.read()).id,fixture.id)
      assert.equal(fixture.own(await terminal.act('uebernehmen'),who).status,'arbeit')
      assert.equal(fixture.own(await terminal.act('testen'),who).test_ok,true)
      const result=fixture.own(await terminal.act('pushen'),who)
      assert.equal(result.push_ok,true)
      const ref='refs/heads/'+result.zielbranch
      assert.equal(fixture.git(fixture.remote,'ls-remote','--heads',fixture.remote,ref),result.push_sha+'\t'+ref)
    }
    await fixture.stop(oldSide)
    const other=first==='Anna'?'Ben':'Anna'
    const waiting=await partners[first].act('status_pruefen')
    assert.equal(waiting.status,'stopp_angefordert')
    assert.equal(fixture.own(waiting,first).stopp_quittiert,true)
    assert.equal(fixture.own(waiting,other).stopp_quittiert,false)
    const stopped=await partners[other].act('stopp_quittieren')
    assert.equal(stopped.status,'gestoppt')
    assert.ok(stopped.teile.every(p=>p.stopp_quittiert))
  })
}

