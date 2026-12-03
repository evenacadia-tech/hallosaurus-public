import assert from 'node:assert/strict'
import test from 'node:test'
import { externalPartners } from '../tests/support/external-partner.mjs'

// Checks that a partner on an older commit of this repo still works with the current session/ files.
// Name that commit in ALTER_STAND, e.g. ALTER_STAND=<commit> node --test scripts/desktop-partner-compat.test.mjs
const oldCommit=process.env.ALTER_STAND
const skip=oldCommit?false:'ALTER_STAND is not set: name an older commit of this repo to compare with'

for (const [oldSide,first] of [['Anna','Anna'],['Ben','Anna']]) {
  test('external partners complete their Git work and stop together with '+oldSide+' on '+(oldCommit||'an older commit'), {skip}, async t=>{
    const fixture=await externalPartners(t,{[oldSide]:oldCommit})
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

