import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, mkdir, readFile, readdir, unlink, utimes, writeFile, rm } from 'node:fs/promises'
import { tmpdir, uptime } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createPartner } from '../session/partner.mjs'
import { runnerGone } from '../session/partner-runner.mjs'
import { externalPartners, until } from './support/external-partner.mjs'
import { branchFile, installPushGuard } from '../session/push-guard.mjs'
import { testDatabase, seedPeople } from './support/postgres.mjs'

test('a private hook dispatcher preserves an existing hook directory and unrestricted pushes after a Git upgrade',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'hallosaurus-hook-'))
  t.after(()=>rm(temp,{recursive:true,force:true,maxRetries:3,retryDelay:100}))
  const cwd=join(temp,'work'), remote=join(temp,'origin.git')
  await mkdir(cwd)
  const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}).trim()
  git('init','--bare',remote)
  git('init','-b','ordinary')
  git('config','user.name','Fixture'); git('config','user.email','fixture@example.invalid')
  git('remote','add','origin',remote)
  git('config','core.hooksPath','.git/previous')
  const old=join(cwd,'.git','previous')
  await mkdir(old)
  const hook='#!/bin/sh\ncat >.git/hook-input\ntest ! -f .git/blocked\n'
  await writeFile(join(old,'pre-push'),hook,{mode:0o755})
  await writeFile(join(old,'post-commit'),'#!/bin/sh\necho ran > .git/post-commit-ran\n',{mode:0o755})
  const installed=join(cwd,'.git','hallosaurus-partner')
  await mkdir(installed)
  await writeFile(join(installed,'original-hooks.json'),JSON.stringify({path:'.git/previous'}))
  await installPushGuard(cwd,pathToFileURL(join(temp,'unused-connector.mjs')))
  await installPushGuard(cwd,pathToFileURL(join(temp,'unused-connector.mjs')))
  git('commit','--allow-empty','-m','Sample')
  assert.equal((await readFile(join(cwd,'.git','post-commit-ran'),'utf8')).trim(),'ran')
  await writeFile(join(cwd,'.git','blocked'),'policy')
  assert.throws(()=>git('push','origin','ordinary'))
  await rm(join(cwd,'.git','blocked'))
  git('push','origin','ordinary')
  assert.match(await readFile(join(cwd,'.git','hook-input'),'utf8'),/refs\/heads\/ordinary .+ refs\/heads\/ordinary/)
  assert.equal(await readFile(join(old,'pre-push'),'utf8'),hook)
})

test('the legacy dispatcher reports a direct partner push rejected by an existing policy hook', async t => {
  const f = await externalPartners(t)
  const cwd = f.work('Anna'), branch = 'anna/work'
  const policy = join(cwd, '.git', 'policy')
  await mkdir(policy)
  await writeFile(join(policy, 'pre-push'),
    '#!/bin/sh\ncat >.git/policy-refs\necho "fixture policy rejected push" >&2\nexit 1\n', { mode: 0o755 })
  f.git(cwd, 'config', 'core.hooksPath', '.git/policy')
  // An existing legacy installation keeps its dispatcher even on Git with configured hooks.
  const installed = join(cwd, '.git', 'hallosaurus-partner')
  await mkdir(installed)
  await writeFile(join(installed, 'original-hooks.json'), JSON.stringify({ path: '.git/policy' }))

  const terminal = await f.start('Anna')
  await terminal.act('uebernehmen')
  assert.match(f.git(cwd, 'rev-parse', '--git-path', 'hooks/pre-push'), /hallosaurus-partner[\\/]hooks[\\/]pre-push$/)
  assert.equal(f.own(await terminal.act('testen')).status, 'getestet')
  await assert.rejects(promisify(execFile)('git', ['push', 'origin', branch], { cwd, windowsHide: true }),
    /fixture policy rejected push/)
  const commit = f.git(cwd, 'rev-parse', 'HEAD')
  assert.equal((await readFile(join(cwd, '.git', 'policy-refs'), 'utf8')).trim(),
    `refs/heads/${branch} ${commit} refs/heads/${branch} ${'0'.repeat(commit.length)}`)
  assert.equal(f.git(cwd, 'ls-remote', '--heads', 'origin', branch), '')
  const result = await until(async () => {
    const part = f.own(await f.read())
    return part.status !== 'push_laeuft' && part
  }, 'result of the rejected direct push')
  assert.equal(result.status, 'push_fehler')
})

test('the local worker tests the checked-out commit and pushes only the human-approved revision to the requested branch', async t => {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  const temp = await mkdtemp(join(tmpdir(),'hallosaurus-git-'))
  t.after(() => rm(temp,{recursive:true,force:true,maxRetries:3,retryDelay:100}))
  const cwd = join(temp,'work'), remote = join(temp,'origin.git')
  await mkdir(cwd)
  const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}).trim()
  const push = (...args) => promisify(execFile)('git',['push',...args],{cwd,windowsHide:true})
  git('init','--bare',remote)
  git('init','-b','anna/rueckruf')
  git('config','user.name','Test')
  git('config','user.email','fixture@example.invalid')
  git('remote','add','origin',remote)
  const existingHooks = join(cwd,'.git','policy')
  await mkdir(existingHooks)
  await writeFile(join(existingHooks,'pre-push'),'#!/bin/sh\ncat >.git/seen-refs\ntest ! -f .git/blocked\n',{mode:0o755})
  git('config','core.hooksPath','.git/policy')
  await writeFile(join(cwd,'package.json'),JSON.stringify({scripts:{'test:projekt':'node check.cjs','test:partner':'node acceptance.cjs'}}))
  await writeFile(join(cwd,'acceptance.cjs'),[
    "const fs=require('node:fs')",
    "fs.writeFileSync('../running','started')",
    "const timer=setInterval(()=>{if(!fs.existsSync('../hold-test')){clearInterval(timer);process.exitCode=fs.existsSync('../fail-acceptance')?1:0}},30)",
  ].join('\n'))
  await writeFile(join(cwd,'check.cjs'),"require('node:assert/strict').equal(new Set(['id','id']).size, 1)\n")
  git('add','package.json','check.cjs','acceptance.cjs')
  git('commit','-m','Fixture')
  const commit = git('rev-parse','HEAD'), cp = 'Claude (Anna)', ct = 'Claude (Ben)'
  function client(name) {
    return async (method,args) => {
      const entries = Object.entries({p_schluessel:'fixture-'+name,p_kanal:'projekt-b',...args})
      assert.match(method,/^hallo_[a-z_]+$/)
      for (const [key] of entries) assert.match(key,/^p_[a-z_]+$/)
      const placeholders = entries.map(([key],i) => key+' => $'+(i+1)).join(',')
      const values = entries.map(([,v]) => v && typeof v === 'object' ? JSON.stringify(v) : v)
      const {rows} = await pg.query('select public.'+method+'('+placeholders+') as result',values)
      return rows[0].result
    }
  }
  // The installed pre-push hook runs in a separate Git process, connected only to this test database.
  const server = createServer(async (req,res)=>{
    try {
      let raw=''; for await (const chunk of req) raw+=chunk
      const {method,args}=JSON.parse(raw)
      res.end(JSON.stringify(await client(cp)(method,args)))
    } catch (error) { res.writeHead(400); res.end(error.message) }
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const connector = join(temp,'chat.mjs')
  await writeFile(connector,[
    'export const verbindungLesen=()=>({kanal:"projekt-b"})',
    'export const zugangLesen=()=>({name:"Claude (Anna)",schluessel:"fixture-Claude (Anna)"})',
    'export async function rpc(connection,method,args) {',
    'const res=await fetch("http://127.0.0.1:' + server.address().port + '",{method:"POST",body:JSON.stringify({method,args})})',
    'if(!res.ok)throw new Error(await res.text());return res.json()}',
  ].join('\n'))
  let plan = await client('Anna')('hallo_arbeit_anlegen',{
    p_titel:'Rückruf',p_plantext:'Eine Bitte speichern und bestätigen.',p_schnittstelle:'request-id',
    p_abnahme:'Je ID eine Bitte',p_startfreigabe:false,p_pushfreigabe:true,p_vorgang:randomUUID(),
  })
  const id = plan.id
  for (const [name,branch] of [[cp,'anna/rueckruf'],[ct,'ben/dienst']]) {
    plan = await client(name)('hallo_arbeit_plan',{p_plan:id,p_aktion:'aufteilen',p_revision:plan.revision,
      p_daten:{bereich:branch,zielbranch:branch,partnertest:'Zwei Eingaben mit gleicher ID.',testskript:name===cp?'test:ben':'test:partner'}})
  }
  for (const name of [cp,ct]) plan = await client(name)('hallo_arbeit_plan',{p_plan:id,p_aktion:'einigen',p_revision:plan.revision})
  assert.equal(plan.status,'aktiv')
  const lostReplies=new Set()
  const sessionRpc=async (method,args)=>{
    const result=await client(cp)(method,args)
    if (method==='hallo_arbeit_teil' && lostReplies.delete(args.p_aktion)) throw new Error('Unterbrochene Testverbindung')
    return result
  }
  const makeWorker = () => createPartner({rpc:sessionRpc,name:cp,channel:'projekt-b',cwd,connectorUrl:pathToFileURL(connector)})
  let worker = makeWorker()
  t.after(()=>worker.close())
  const act = (aktion,extra) => worker.act({aktion,plan:id,...extra})
  await act('uebernehmen')
  await assert.rejects(act('pushen'),/testen/)
  await assert.rejects(push('origin','anna/rueckruf'),/bestandene Tests|geprüften Commit/)
  git('branch','ordinary')
  await writeFile(join(cwd,'.git','blocked'),'existing policy')
  await assert.rejects(push('origin','ordinary'))
  await rm(join(cwd,'.git','blocked'))
  await push('origin','ordinary')
  assert.match(await readFile(join(cwd,'.git','seen-refs'),'utf8'),/refs\/heads\/ordinary .+ refs\/heads\/ordinary/)
  await writeFile(join(cwd,'untracked.txt'),'Offener Entwurf')
  await assert.rejects(act('testen',{nachweis:'Doppelte ID'}),/Arbeitsbaum/)
  await rm(join(cwd,'untracked.txt'))
  const own = p => p.teile.find(part => part.claude === cp)
  await writeFile(join(temp,'fail-acceptance'),'fail only the partner case')
  plan = await act('testen',{testskript:'test:projekt',nachweis:'Freitext allein genügt nicht.'})
  assert.equal(own(plan).test_ok,false)
  assert.match(own(plan).testbericht,/npm run test:partner fehlgeschlagen/)
  await rm(join(temp,'fail-acceptance'))
  lostReplies.add('test_starten')
  lostReplies.add('test_melden')
  await assert.rejects(act('testen',{nachweis:'check.cjs prüft gleiche IDs.'}),/Unterbrochene Testverbindung/)
  plan=await act('status_pruefen')
  assert.equal(own(plan).test_ok,true)
  assert.equal(own(plan).getestetes_skript,'test:partner')
  await assert.rejects(act('pushen'),/testen|freigeben/)
  await assert.rejects(push('origin','anna/rueckruf'),/Push-Freigabe/)
  assert.equal(git('ls-remote','--heads','origin','anna/rueckruf'),'')
  await client('Anna')('hallo_arbeit_teil',{p_plan:id,p_claude:cp,p_aktion:'push_freigeben',p_revision:own(plan).revision,
    p_daten:{branch:'anna/rueckruf',commit}})
  await assert.rejects(push('origin','HEAD:other-destination'),/origin\/anna\/rueckruf/)
  await writeFile(join(cwd,'.git','blocked'),'existing policy')
  await assert.rejects(push('origin','anna/rueckruf'))
  await rm(join(cwd,'.git','blocked'))
  for (let i=0;i<100;i++) {
    plan=await client('Anna')('hallo_arbeit_lesen',{p_plan:id})
    if (own(plan).status==='push_fehler') break
    await delay(100)
  }
  assert.equal(own(plan).status,'push_fehler')
  plan=await client('Anna')('hallo_arbeit_teil',{p_plan:id,p_claude:cp,p_aktion:'push_freigeben',p_revision:own(plan).revision,
    p_daten:{branch:'anna/rueckruf',commit}})
  await push('origin','anna/rueckruf')
  plan = await act('status_pruefen')
  assert.equal(own(plan).status,'gepusht')
  assert.equal(git('ls-remote','--heads','origin','anna/rueckruf'),commit+'\trefs/heads/anna/rueckruf')

  worker.close()
  git('commit','--allow-empty','-m','Local work after last checkpoint')
  const nextCommit=git('rev-parse','HEAD')
  const expire = () => pg.query("update public.arbeitsanteile set zuletzt_aktiv=clock_timestamp()-interval '91 seconds' where plan_id=$1 and claude=$2",[id,cp])
  worker=makeWorker()
  await assert.rejects(act('uebernehmen'),/andere Sitzung/)
  await expire()
  plan=await act('uebernehmen')
  assert.equal(own(plan).commit_sha,nextCommit)
  assert.equal(own(plan).status,'arbeit')
  assert.equal(own(plan).test_ok,null)
  assert.equal(own(plan).freigegeben_sha,null)
  await assert.rejects(push('origin','anna/rueckruf'),/bestandene Tests/)
  plan=await act('testen')
  await client('Anna')('hallo_arbeit_teil',{p_plan:id,p_claude:cp,p_aktion:'push_freigeben',p_revision:own(plan).revision,
    p_daten:{branch:'anna/rueckruf',commit:nextCommit}})
  plan=await act('pushen')
  assert.equal(own(plan).status,'gepusht')
  assert.equal(git('ls-remote','--heads','origin','anna/rueckruf'),nextCommit+'\trefs/heads/anna/rueckruf')

  await rm(join(temp,'running'),{force:true})
  await writeFile(join(temp,'hold-test'),'hold partner test')
  await writeFile(join(temp,'fail-acceptance'),'fail after stop')
  const inFlight=act('testen')
  for(let i=0;i<200;i++) {
    if (await access(join(temp,'running')).then(()=>true,()=>false)) break
    await delay(50)
  }
  await access(join(temp,'running'))
  plan=await client('Ben')('hallo_arbeit_plan',{p_plan:id,p_aktion:'stoppen',p_revision:plan.revision})
  assert.equal(own(plan).status,'test_laeuft')
  assert.equal(own(plan).test_ok,null)
  assert.equal(own(plan).stopp_quittiert,false)
  await rm(join(temp,'hold-test'))
  plan=await inFlight
  assert.equal(own(plan).test_ok,false)
  assert.match(own(plan).testbericht,/npm run test:partner fehlgeschlagen/)
  assert.equal(own(plan).stopp_quittiert,true)
  await assert.rejects(act('stand',{stand:'Weiter'}),/stopp_angefordert/)
  assert.equal(own(await act('status_pruefen')).stopp_quittiert,true)

  // A separate assignment has an abandoned lease on A and a sibling commit C.
  git('branch','previous-assignment',nextCommit)
  git('switch','-c','anna/abweichend',commit)
  plan=await client('Anna')('hallo_arbeit_anlegen',{p_titel:'Abweichende Fassung',p_plantext:'Fassung prüfen',p_schnittstelle:'ID',
    p_abnahme:'Test',p_startfreigabe:false,p_pushfreigabe:true,p_vorgang:randomUUID()})
  const restartId=plan.id
  for(const [name,branch] of [[cp,'anna/abweichend'],[ct,'ben/neu']]) {
    plan=await client(name)('hallo_arbeit_plan',{p_plan:restartId,p_aktion:'aufteilen',p_revision:plan.revision,
      p_daten:{bereich:branch,zielbranch:branch,partnertest:'Abnahme',testskript:'test:partner'}})
  }
  for(const name of [cp,ct]) plan=await client(name)('hallo_arbeit_plan',{p_plan:restartId,p_aktion:'einigen',p_revision:plan.revision})
  git('merge','--ff-only','previous-assignment')
  await worker.act({plan:restartId,aktion:'uebernehmen'})
  worker.close()
  worker=makeWorker()
  git('switch','-c','independent-fixture',commit)
  git('commit','--allow-empty','-m','Divergent local fixture')
  git('branch','-f','anna/abweichend','HEAD')
  git('switch','anna/abweichend')
  await pg.query("update public.arbeitsanteile set zuletzt_aktiv=clock_timestamp()-interval '91 seconds' where plan_id=$1 and claude=$2",[restartId,cp])
  await assert.rejects(worker.act({plan:restartId,aktion:'uebernehmen'}),/nicht fort/)
  await client('Ben')('hallo_arbeit_plan',{p_plan:restartId,p_aktion:'stoppen',p_revision:plan.revision})
  const stopped=await worker.act({plan:restartId,aktion:'stopp_quittieren'})
  // An expired lease permits recovery but says nothing about what the old terminal is doing.
  assert.equal(own(stopped).stopp_quittiert,false)
  assert.equal(stopped.status,'stopp_angefordert')
  assert.equal(own(stopped).commit_sha,nextCommit)
})

for(const kind of ['idle','test','push']) {
  test('an external replacement verifies the dead terminal, connector and '+kind+' before acknowledging',async t=>{
    const f=await externalPartners(t)
    const old=await f.start('Anna'), peer=await f.start('Ben'), replacement=await f.start('Anna')
    await old.act('uebernehmen')
    await peer.act('uebernehmen')
    const cwd=f.work('Anna'),dir=join(cwd,'.git','hallosaurus-partner')
    const ownerRoot=join(dir,'owners',(await readdir(join(dir,'owners')))[0])
    const ownerFile=join(ownerRoot,(await readdir(ownerRoot))[0])
    let pending
    if(kind==='test'){
      await writeFile(join(cwd,'.git','hold'),'1')
      pending=old.act('testen').catch(e=>e)
      await until(()=>f.marker(join(cwd,'.git','test-pid')),'fixture test PID')
    }
    if(kind==='push'){
      assert.equal(f.own(await old.act('testen')).test_ok,true)
      await writeFile(join(f.remote,'hooks','post-receive'),'#!/bin/sh\necho pushed > hook-started\nwhile test ! -f release; do sleep 0.1; done\n',{mode:0o755})
      pending=old.act('pushen').catch(e=>e)
      await until(()=>f.marker(join(f.remote,'hook-started')),'post-receive hook')
    }
    const owner=JSON.parse(await readFile(ownerFile,'utf8'))
    const worker=f.own(await f.read())
    const run=kind==='test'?worker.test_lauf:worker.push_lauf
    if(kind!=='idle')assert.equal(await runnerGone(run,owner.runs[run]),false)
    await f.stop()
    assert.equal(f.own(await peer.act('status_pruefen'),'Ben').stopp_quittiert,true)
    await f.expire()
    assert.equal(f.own(await replacement.act('stopp_quittieren')).stopp_quittiert,false,'live owner')
    await old.killHelper()
    if(pending)await pending
    assert.equal(f.own(await replacement.act('stopp_quittieren')).stopp_quittiert,false,'terminal still alive')
    await old.close()
    if(kind==='idle') {
      const dead={...owner,session:randomUUID()}
      await writeFile(join(ownerRoot,dead.session+'.json'),JSON.stringify(dead))
      await writeFile(ownerFile,JSON.stringify({...owner,machine:'other-fixture-host'}))
      assert.equal(f.own(await replacement.act('stopp_quittieren')).stopp_quittiert,false,'wrong host and unrelated dead lease')
      await writeFile(ownerFile,JSON.stringify(owner))
      await f.db.query("update public.arbeitsanteile set zuletzt_aktiv=clock_timestamp() where plan_id=$1 and claude='Claude (Anna)'",[f.id])
      assert.equal(f.own(await replacement.act('uebernehmen')).stopp_quittiert,false,'fresh lease')
      await f.expire()
    }
    const stopped=await until(async()=>{
      const p=await replacement.act('stopp_quittieren')
      return p.status==='gestoppt' && p
    },'receipt after verified process exit')
    assert.ok(stopped.teile.every(part=>part.stopp_quittiert))
    if(kind!=='idle')assert.equal(await runnerGone(run,owner.runs[run]),true)
    if(kind==='test')assert.equal(f.own(stopped).test_ok,false)
    if(kind==='push'){
      const worker=f.own(stopped)
      assert.equal(worker.push_ok,true)
      assert.equal(f.git(f.remote,'rev-parse','refs/heads/anna/work'),worker.push_sha)
      assert.ok(worker.push_bericht.includes(worker.push_sha))
    }
    assert.equal((await replacement.act('stopp_quittieren')).status,'gestoppt')
  })
}

test('a legacy lease without a PID requires an attested original machine and a verified later boot',async t=>{
  const f=await externalPartners(t)
  const cwd=f.work('Anna'),dir=join(cwd,'.git','hallosaurus-partner')
  const peer=await f.start('Ben'), replacement=await f.start('Anna')
  await peer.act('uebernehmen')
  const old=await f.start('Anna')
  await old.act('uebernehmen')
  await old.close()
  // Reconstruct the pre-update disk format: only the Git guard's private branch binding existed.
  const owners=join(dir,'owners',(await readdir(join(dir,'owners')))[0])
  await unlink(join(owners,(await readdir(owners))[0]))
  await f.stop()
  await peer.act('status_pruefen')
  await f.expire()
  const consent={ursprungsrechner_neu_gestartet:true}
  assert.equal(f.own(await replacement.act('stopp_quittieren',consent)).stopp_quittiert,false)
  const beforeBoot=new Date(Date.now()-(uptime()+600)*1000)
  const binding=branchFile(dir,f.id,'anna/work')
  await utimes(binding,beforeBoot,beforeBoot)
  await f.db.query("update public.arbeitsanteile set zuletzt_aktiv=$1 where plan_id=$2 and claude='Claude (Anna)'",[beforeBoot.toISOString(),f.id])
  assert.equal(f.own(await replacement.act('stopp_quittieren')).stopp_quittiert,false)
  assert.equal((await replacement.act('stopp_quittieren',consent)).status,'gestoppt')
})