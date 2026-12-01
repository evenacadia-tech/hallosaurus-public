// Run by the Rust two-controller integration test. All Git and SQL state lives in its tempdir.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartner } from '../../session/partner.mjs'
import { acceptsChannel, createDesktopReporter, createPartnerControl } from '../../session/desktop-reporter.mjs'
import { testDatabase, seedPeople } from './postgres.mjs'

const [, , mode, root, person, sessionId] = process.argv
const file = name => join(root,name)
const mark = (name,value='1') => writeFile(file(name),String(value))
const wait = async name => {
  const expires=Date.now()+90_000
  while (!existsSync(file(name))) {
    if (Date.now()>expires) throw new Error('Timeout: '+name)
    await delay(40)
  }
}
const claude = name => 'Claude ('+name+')'
const git = (cwd,...args) => execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}).trim()
const parts = ['Anna','Ben']
const pgCleanups = []

async function serve() {
  const pg=await testDatabase({after:fn=>pgCleanups.push(fn)})
  await seedPeople(pg)
  async function rpc(method,args) {
    assert.ok(['hallo_arbeit_anlegen','hallo_arbeit_lesen','hallo_arbeit_gitzweige','hallo_arbeit_plan','hallo_arbeit_teil'].includes(method))
    const entries=Object.entries(args)
    for (const [k] of entries) assert.match(k,/^p_[a-z_]+$/)
    const sql=entries.map(([k],i)=>k+' => $'+(i+1)).join(',')
    const values=entries.map(([,v])=>v && typeof v==='object'?JSON.stringify(v):v)
    return (await pg.query('select public.'+method+'('+sql+') as result',values)).rows[0].result
  }
  async function plan(channel,label) {
    const call=(who,method,args)=>rpc(method,{p_schluessel:'fixture-'+who,p_kanal:channel,...args})
    let p=await call('Anna','hallo_arbeit_anlegen',{p_titel:label,p_plantext:'Fixture',p_schnittstelle:'ID',p_abnahme:'Check',p_startfreigabe:false,p_pushfreigabe:false,p_vorgang:randomUUID()})
    for (const who of parts) {
      const branch=who.toLowerCase()+'/'+label
      p=await call(claude(who),'hallo_arbeit_plan',{p_plan:p.id,p_aktion:'aufteilen',p_revision:p.revision,p_daten:{bereich:branch,zielbranch:branch,partnertest:'Fixture',testskript:'test:projekt'}})
    }
    for(const who of parts) p=await call(claude(who),'hallo_arbeit_plan',{p_plan:p.id,p_aktion:'einigen',p_revision:p.revision})
    return p
  }
  const primary=await plan('projekt-a','primary'), independent=await plan('projekt-a','independent'), planB=await plan('projekt-b','chat')
  const remote=file('origin.git')
  git(root,'init','--bare',remote)
  for (const [dir,branch] of [['Anna','anna/primary'],['Ben','ben/primary'],['independent','anna/independent']]) {
    const cwd=file(dir)
    await mkdir(cwd)
    git(cwd,'init','-b',branch)
    git(cwd,'config','user.name','Fixture')
    git(cwd,'config','user.email','fixture@example.invalid')
    git(cwd,'remote','add','origin',remote)
    await writeFile(join(cwd,'package.json'),JSON.stringify({scripts:{'test:projekt':'node hold.cjs'}}))
    await writeFile(join(cwd,'hold.cjs'),[
      "const fs=require('node:fs'),path=require('node:path'),dir=path.basename(process.cwd())",
      "fs.writeFileSync('../started-'+dir,String(process.pid))",
      "if(dir!=='Ben'){const timer=setInterval(()=>{if(fs.existsSync('../finish-'+dir))clearInterval(timer)},50)}",
    ].join('\n'))
    git(cwd,'add','package.json','hold.cjs')
    git(cwd,'commit','-m','Fixture')
  }
  const receiveHook=person
  assert.ok(['pre-receive','post-receive'].includes(receiveHook))
  await writeFile(join(remote,'hooks',receiveHook),"#!/bin/sh\necho received > ../push-running\nwhile test ! -f ../release-push; do sleep 0.1; done\n",{mode:0o755})
  const stopBodies=[]
  const server=createServer(async(req,res)=>{
    try {
      let raw=''; for await(const chunk of req) raw+=chunk
      const method=req.url.split('/').at(-1), args=JSON.parse(raw)
      if (args.p_aktion==='stoppen') {
        assert.equal(req.headers.apikey,'fixture-public')
        assert.equal(args.p_schluessel,'fixture-Anna')
        assert.equal(args.p_kanal,'projekt-a')
        assert.equal(args.p_plan,primary.id)
        assert.equal(args.p_revision,primary.revision)
        stopBodies.push(raw)
        assert.equal(raw,stopBodies[0])
        await mark('attempts',stopBodies.length)
        if(stopBodies.length===1){res.writeHead(503);res.end();return}
        if(stopBodies.length===2) {
          await wait('deliver-stop')
          await rpc(method,args)
          res.destroy()
          return
        }
      }
      if(args.p_aktion==='stopp_quittieren'){
        const who=args.p_claude===claude('Ben')?'Ben':'Anna'
        await mark('receipt-attempt-'+who)
        assert.ok(existsSync(file('observed-'+who)))
        assert.ok(existsSync(file('esc-'+who)))
        if(who==='Ben'){
          assert.ok(existsSync(file('verified-ref')))
          await wait('allow-peer-receipt')
        } else {
          const pid=Number(await readFile(file('started-Anna'),'utf8'))
          assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
        }
      }
      if(args.p_aktion==='push_melden' && args.p_plan===primary.id) {
        const reached=receiveHook==='post-receive'
        const sha=git(file('Ben'),'rev-parse','HEAD')
        assert.equal(git(remote,'ls-remote','--heads',remote,'refs/heads/ben/primary'),reached?sha+'\trefs/heads/ben/primary':'')
        assert.equal(args.p_daten.erfolg,reached)
        assert.ok(args.p_daten.bericht.includes(reached?sha:'fehlt'))
        await mark('verified-ref')
      }
      const result=await rpc(method,args)
      if(result?.status==='gestoppt' && result.id===primary.id){
        assert.deepEqual(result.teile.map(t=>t.stopp_quittiert),[true,true])
        for(const [other,channel] of [[independent,'projekt-a'],[planB,'projekt-b']]){
          const p=await rpc('hallo_arbeit_lesen',{p_plan:other.id,p_kanal:channel,p_schluessel:'fixture-Anna'})
          assert.equal(p.status,'aktiv')
          assert.ok(p.teile.every(t=>!t.stopp_quittiert))
        }
        await mark('both')
      }
      res.end(JSON.stringify(result))
    } catch(error){await mark('server-error',error.stack); res.writeHead(400);res.end(error.message)}
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  const url='http://127.0.0.1:'+server.address().port
  await mark('config',JSON.stringify({url,primary:primary.id,independent:independent.id}))
  async function browser() {
    await wait('browser-launch')
    const launch=JSON.parse(await readFile(file('browser-launch'),'utf8'))
    const {clickStop}=await import('./partner-stop-browser.mjs')
    await clickStop('node_modules/.vite/partner-stop-'+receiveHook,launch,async args=>{
      assert.deepEqual(args,{launch})
      await mark('button-request',JSON.stringify(args.launch))
    },async()=>{
      await wait('browser-hint')
      return JSON.parse(await readFile(file('browser-hint'),'utf8'))
    })
    await mark('browser-done')
  }
  void browser().catch(error=>mark('server-error',error.stack))
  process.stdin.resume()
  process.stdin.once('end',async()=>{server.closeAllConnections();server.close();for(const fn of pgCleanups)await fn()})
}

async function terminal() {
  const {url,primary,independent}=JSON.parse(await readFile(file('config'),'utf8'))
  const cwd=file(person), name=claude(person)
  const ctx={projekt:'projekt-a',folder:cwd,sitzung:'kanal-'+process.pid}
  assert.ok(await acceptsChannel(ctx))
  const seat=join(cwd,'.git','seat.json')
  const writeSeat=live=>writeFile(seat,JSON.stringify({sitzung:ctx.sitzung,art:'kanal',lebenszeichen:live?Date.now():0}))
  await writeSeat(true)
  const reporter=createDesktopReporter({...ctx,release:()=>writeSeat(false)})
  reporter.subscribed(true);reporter.seat(true);reporter.fetched(true)
  const report=createPartnerControl(ctx)
  async function control(phase,operation) {
    const result=await report(phase,operation)
    if (person==='Ben' && operation.work && operation.planId===primary && phase==='end' &&
        existsSync(file('verified-ref')) && !existsSync(file('release-peer-hook'))) {
      assert.equal(result.halted,false)
      await mark('tool-ended-before-hook')
    }
    return result
  }
  async function hook(name) {
    const res=await fetch('http://127.0.0.1:'+process.env.HALLO_PORT+'/hook',{method:'POST',headers:{authorization:'Bearer '+process.env.HALLO_TOKEN},body:JSON.stringify({hook_event_name:name,session_id:sessionId,cwd})})
    assert.ok(res.ok)
  }
  process.stdin.setRawMode(true)
  let escapes=0
  process.stdin.on('data',async data=>{
    for(const ch of data) if(ch===27){
      await mark('esc-'+person,++escapes)
      if (person==='Ben') await wait('release-peer-hook')
      await hook('Stop')
    }
  })
  await hook('UserPromptSubmit')
  const connector=file(person+'-connector.mjs')
  await writeFile(connector,[
    'export const verbindungLesen=()=>({kanal:"projekt-a"})',
    'export const zugangLesen=()=>('+JSON.stringify({name,schluessel:'fixture-'+name})+')',
    'export async function rpc(_,method,args){const res=await fetch('+JSON.stringify(url+'/rest/v1/rpc/')+'+method,{method:"POST",body:JSON.stringify(args)});if(!res.ok)throw Error(await res.text());return res.json()}',
  ].join('\n'))
  const api=await import(pathToFileURL(connector))
  function worker(dir) {
    return createPartner({name,channel:'projekt-a',cwd:file(dir),connectorUrl:pathToFileURL(connector),
      rpc:(m,a)=>api.rpc(null,m,{...a,p_kanal:'projekt-a',p_schluessel:'fixture-'+name}),
      onStop:()=>mark('observed-'+person),partnerControl:control})
  }
  if(person==='Anna'){
    const other=worker('independent')
    await other.act({plan:independent,aktion:'uebernehmen'})
    void other.act({plan:independent,aktion:'testen'}).then(result=>{
      assert.equal(result.teile.find(t=>t.claude===name).test_ok,true)
      return mark('independent-done')
    }).catch(error=>mark('worker-error-Anna',error.stack))
    await wait('started-independent')
  }
  const w=worker(person)
  await w.act({plan:primary,aktion:'uebernehmen'})
  if(person==='Ben') await w.act({plan:primary,aktion:'testen'})
  const action=person==='Ben'?'pushen':'testen'
  await w.act({plan:primary,aktion:action})
  process.on('SIGHUP',()=>process.exit(0))
}
try { if(mode==='server')await serve();else await terminal() }
catch(error){await mark(mode==='server'?'server-error':'worker-error-'+person,error.stack);process.exitCode=1}

