import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { testDatabase, seedPeople } from './postgres.mjs'
import { sessionFiles } from '../../scripts/install-session.mjs'

const repo=fileURLToPath(new URL('../../',import.meta.url))
const script=fileURLToPath(new URL('external-partner-worker.mjs',import.meta.url))
const git=(dir,...args)=>execFileSync('git',args,{cwd:dir,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
const role=who=>'Claude ('+who+')'

export async function until(check,label) {
  const end=Date.now()+20_000
  for (;;) {
    const value=await check()
    if(value)return value
    if(Date.now()>end)throw new Error('Timed out waiting for '+label)
    await delay(75)
  }
}

export async function externalPartners(t,versions={}) {
  const db=await testDatabase(t)
  await seedPeople(db)
  const root=await mkdtemp(join(tmpdir(),'hallosaurus-external-'))
  const terminals=[]
  const remote=join(root,'origin.git')
  git(root,'init','--bare',remote)
  const methods=['hallo_arbeit_lesen','hallo_arbeit_anlegen','hallo_arbeit_plan','hallo_arbeit_teil','hallo_arbeit_gitzweige']
  async function rpc(method,args) {
    assert.ok(methods.includes(method))
    const entries=Object.entries(args)
    for(const [key] of entries)assert.match(key,/^p_[a-z_]+$/)
    const parameters=entries.map(([k],i)=>k+' => $'+(i+1)).join(',')
    const values=entries.map(([,v])=>v && typeof v==='object'?JSON.stringify(v):v)
    return (await db.query('select public.'+method+'('+parameters+') as result',values)).rows[0].result
  }
  const server=createServer(async (req,res)=>{
    try {
      let raw='';for await(const chunk of req)raw+=chunk
      res.end(JSON.stringify(await rpc(req.url.slice(1),JSON.parse(raw))))
    }catch(error){res.writeHead(400);res.end(error.message)}
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    for(const terminal of terminals) await terminal.close()
    server.closeAllConnections()
    await new Promise(done=>server.close(done))
    await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200})
  })
  const call=(who,method,args)=>rpc(method,{...args,p_kanal:'projekt-b',p_schluessel:'fixture-'+who})
  let plan=await call('Anna','hallo_arbeit_anlegen',{p_titel:'Fixture',p_plantext:'Fixture',p_schnittstelle:'ID',
    p_abnahme:'Check',p_startfreigabe:false,p_pushfreigabe:false,p_vorgang:randomUUID()})
  const id=plan.id
  const read=()=>call('Anna','hallo_arbeit_lesen',{p_plan:id})
  const work=who=>join(root,who)
  const installed=who=>join(root,who+'-connector')
  for(const who of ['Anna','Ben']){
    const name=role(who),branch=who.toLowerCase()+'/work',cwd=work(who),directory=installed(who)
    await mkdir(cwd)
    git(cwd,'init','-b',branch)
    git(cwd,'config','user.name','Fixture')
    git(cwd,'config','user.email','fixture@example.invalid')
    git(cwd,'remote','add','origin',remote)
    await writeFile(join(cwd,'package.json'),JSON.stringify({scripts:{'test:projekt':'node check.cjs'}}))
    await writeFile(join(cwd,'check.cjs'),"const fs=require('node:fs');fs.writeFileSync('.git/test-pid',String(process.pid));if(fs.existsSync('.git/hold'))setInterval(()=>{},100)")
    git(cwd,'add','package.json','check.cjs')
    git(cwd,'commit','-m','Fixture')
    const dest=join(directory,'dev-talk')
    await mkdir(dest,{recursive:true})
    if(versions[who]){
      // Historical compatibility is an explicit test against the actual Git objects.
      // All session files of that version, so imports such as partner-owner.mjs resolve as they did then.
      const files=execFileSync('git',['ls-tree',versions[who]+':session/'],{cwd:repo,windowsHide:true,encoding:'utf8'})
        .split('\n').filter(line=>line.split(' ')[1]==='blob').map(line=>line.split('\t')[1])
      for(const file of files)
        await writeFile(join(dest,file),execFileSync('git',['show',versions[who]+':session/'+file],{cwd:repo,windowsHide:true}))
    }else for(const file of sessionFiles) await copyFile(join(repo,'session',file),join(dest,file))
    await writeFile(join(directory,'chat.mjs'),[
      'export const verbindungLesen=()=>({kanal:"projekt-b"})',
      'export const zugangLesen=()=>('+JSON.stringify({name,schluessel:'fixture-'+name})+')',
      'export async function rpc(_,method,args){const res=await fetch("http://127.0.0.1:'+server.address().port+'/"+method,{method:"POST",body:JSON.stringify(args)});if(!res.ok)throw new Error(await res.text());return res.json()}',
    ].join('\n'))
    plan=await call(name,'hallo_arbeit_plan',{p_plan:id,p_aktion:'aufteilen',p_revision:plan.revision,
      p_daten:{bereich:who,zielbranch:branch,partnertest:'Check',testskript:'test:projekt'}})
  }
  for(const who of ['Anna','Ben'])plan=await call(role(who),'hallo_arbeit_plan',{p_plan:id,p_aktion:'einigen',p_revision:plan.revision})
  assert.equal(plan.status,'aktiv')
  async function start(who) {
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('HALLO')))
    const child=fork(script,['terminal',installed(who)],{env,cwd:work(who),execArgv:[],windowsHide:true,stdio:['ignore','ignore','inherit','ipc']})
    const [message]=await Promise.race([
      once(child,'message'),
      once(child,'exit').then(([code])=>{throw new Error(`Partner-Prozess für ${who} endete vor der Bereitmeldung (Code ${code}).`)}),
    ])
    if(message.abbruch){
      // The terminal ends itself after reporting; wait for that, and end it if it does not.
      if(child.exitCode===null&&child.signalCode===null){
        const beendet=once(child,'exit')
        const frist=setTimeout(()=>child.kill(),5000)
        await beendet
        clearTimeout(frist)
      }
      throw new Error(`Partner für ${who}: ${message.abbruch}`)
    }
    assert.ok(message.ready>0)
    const helper=message.ready
    const pending=new Map()
    child.on('message',({request,result,error})=>{
      const waiter=pending.get(request)
      if(!waiter)return
      pending.delete(request)
      if(error)waiter.reject(Error(error));else waiter.resolve(result)
    })
    let helperKilled=false
    async function killHelper() {
      if(helperKilled)return
      try{process.kill(helper,'SIGKILL')}catch(error){if(error.code!=='ESRCH')throw error}
      await until(()=>{try{process.kill(helper,0);return false}catch(e){return e.code==='ESRCH'}},'connector exit')
      helperKilled=true
      for(const w of pending.values())w.reject(Error('Connector stopped'))
      pending.clear()
    }
    const invoke=(method,args)=>new Promise((resolve,reject)=>{
      const request=randomUUID();pending.set(request,{resolve,reject});child.send({request,method,args})
    })
    const terminal={helper,killHelper,read:()=>invoke('arbeit_lesen',{plan:id}),
      act:(aktion,args={})=>invoke('arbeit_ausfuehren',{plan:id,aktion,...args}),
      async close(){await killHelper();if(child.exitCode===null && child.signalCode===null){const done=once(child,'exit');child.kill('SIGKILL');await done}}
    }
    terminals.push(terminal)
    return terminal
  }
  return {root,remote,work,db,id,start,read,git,call,own:(p,who='Anna')=>p.teile.find(w=>w.claude===role(who)),
    stop:async(who='Anna')=>call(who,'hallo_arbeit_plan',{p_plan:id,p_aktion:'stoppen',p_revision:(await read()).revision}),
    expire:(who='Anna')=>db.query("update public.arbeitsanteile set zuletzt_aktiv=clock_timestamp()-interval '91 seconds' where plan_id=$1 and claude=$2",[id,role(who)]),
    marker:async path=>readFile(path,'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e})}
}

