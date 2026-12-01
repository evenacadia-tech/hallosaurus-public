import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, delimiter, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { bindPlanBranch, commonDirectory, finishedDirectPush, installPushGuard, remoteStatus } from './push-guard.mjs'

import { registerOwner, stoppedOwners } from './partner-owner.mjs'
import { runPartner } from './partner-runner.mjs'

// Every project runs this npm script before a partner push, besides the partner's acceptance test.
export const PROJEKTTEST = 'test:projekt'
const execute = promisify(execFile)
const run = (command, args, cwd, timeout = 30000, env = process.env) => execute(command, args, {
  cwd, timeout, env, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
})
const git = async (cwd, ...args) => (await run('git',args,cwd)).stdout.trim()

export async function projectWorktree(project, sessionDir = process.cwd()) {
  try {
    const roots = await Promise.all([project,sessionDir].map(dir => git(dir,'rev-parse','--path-format=absolute','--git-common-dir')))
    if (resolve(roots[0]) === resolve(roots[1])) return await git(sessionDir,'rev-parse','--show-toplevel')
  } catch { /* A connector can also be launched outside a checkout. */ }
  return project
}

function npmCli() {
  const dirs = [dirname(process.execPath), ...(process.env.PATH || '').split(delimiter)]
  if (process.env.ProgramFiles) dirs.push(join(process.env.ProgramFiles,'nodejs'))
  const paths = [process.env.npm_execpath, ...dirs.map(dir => join(dir,'node_modules','npm','bin','npm-cli.js')),
    '/usr/share/nodejs/npm/bin/npm-cli.js','/usr/local/lib/node_modules/npm/bin/npm-cli.js']
  const path = paths.find(value => value && value.endsWith('npm-cli.js') && existsSync(value))
  if (!path) throw new Error('Die lokale npm-Installation wurde nicht gefunden.')
  return path
}

async function revision(cwd, requireClean = false) {
  if (requireClean && await git(cwd,'status','--porcelain','--untracked-files=normal')) {
    throw new Error('Zum Prüfen und Pushen muss der Arbeitsbaum dem Commit entsprechen.')
  }
  return { branch: await git(cwd,'symbolic-ref','--quiet','--short','HEAD'), commit: await git(cwd,'rev-parse','HEAD') }
}

export function createPartner({ rpc, name, channel, cwd, session = randomUUID(), onStop = () => {}, partnerControl,
  connectorUrl = new URL('../chat.mjs',import.meta.url) }) {
  const active = new Set(), busy = new Set(), receipts = new Map(), testReports = new Map()
  const running = new Map(), lastWork = new Map(), unresolved = new Map(), polling = new Set()
  const notified = new Set(), owners = new Map()
  const pendingEnds = new Map()
  async function end(op) {
    if (!partnerControl) return
    pendingEnds.set(op.info.operationId,op)
    if (op.sendingEnd) return op.sendingEnd
    op.sendingEnd = event('end',op)
      .then(()=>pendingEnds.delete(op.info.operationId))
      .catch(()=>{}) // The heartbeat resends the same proven end after a lost response.
      .finally(()=>{op.sendingEnd=null})
    return op.sendingEnd
  }
  let workspace, hookDirectory
  const operation = (id, plan, work) => ({
    info: { operationId:randomUUID(), planId:id ?? null, revision:plan?.revision ?? null,
      peer:plan?.teile?.find(p=>p.claude!==name)?.claude ?? null, work },
    abort:new AbortController(), proven:true,
  })
  async function event(phase, op) {
    if (!partnerControl) return null
    const reply = await partnerControl(phase,op.info)
    if (reply.cancel) op.abort.abort()
    return reply
  }
  async function inspect(args, call) {
    if (!partnerControl) return call()
    const op = operation(args.plan,null,false)
    await event('begin',op)
    try {
      const result=await call()
      if (args.plan && result?.status==='stopp_angefordert') {
        await observeStop(args.plan,running.get(args.plan) ?? lastWork.get(args.plan))
      }
      return result
    } finally { await end(op) }
  }
  async function observeStop(id, op) {
    if (!partnerControl) return false
    if (!notified.has(id)) { await onStop(id); notified.add(id) }
    if (!op) {
      await partnerControl('notice', { planId:id })
      return false
    }
    // An end response may have been lost after the process tree was already empty.
    if (op.proven && !running.has(id)) await event('end',op)
    const reply = await event('stopSeen',op)
    return op.proven && !running.has(id) && reply.halted===true
  }
  async function recover(id,plan,originalHostRestarted) {
    let worker=part(plan)
    if (!(Date.now()-Date.parse(worker.zuletzt_aktiv)>=90000)) return plan
    const dir=await commonDirectory(cwd)
    for await (const holder of stoppedOwners(dir,channel,id,worker,originalHostRestarted)) {
      // Reads hide the lease UUID. Only this RPC checks it even after expiry. A subsequent takeover
      // changes the revision, so the final receipt cannot accidentally acknowledge its new owner.
      try { plan=await update(id,worker,'lebenszeichen',{},holder) }
      catch (error) {
        if (String(error.message).includes('nicht von dieser Sitzung übernommen')) continue
        throw error
      }
      if (plan.status!=='stopp_angefordert' || part(plan).revision!==worker.revision) return plan
      worker=part(plan)
      if (worker.status==='test_laeuft') {
        plan=await update(id,worker,'test_melden',{branch:worker.zielbranch,commit:worker.commit_sha,
          lauf:worker.test_lauf,bestanden:false,bericht:'Die frühere Sitzung und ihr Test sind beendet. Ein bestandener Test ist nicht belegt.'},holder)
      } else if (worker.status==='push_laeuft') {
        const ref={branch:worker.zielbranch,commit:worker.push_sha}
        const remote=await remoteStatus(cwd,ref)
        plan=await update(id,worker,'push_melden',{...ref,lauf:worker.push_lauf,erfolg:remote.remote_enthaelt_commit,
          bericht:'Zielstand nach Ende der früheren Sitzung geprüft: '+remote.remote_sha},holder)
      }
      return update(id,part(plan),'stopp_quittieren',{},holder)
    }
    return plan
  }
  async function acknowledge(id, plan, originalHostRestarted=false) {
    const worker=part(plan)
    if (plan.status!=='stopp_angefordert' || worker.stopp_quittiert) return plan
    const proved=await observeStop(id,running.get(id) ?? lastWork.get(id))
    if (running.has(id) || unresolved.has(id)) return plan
    let result
    if (!active.has(id)) {
      if (!partnerControl && worker.status==='offen' && !worker.zuletzt_aktiv) {
        result=await update(id,worker,'stopp_quittieren')
      } else result=await recover(id,plan,originalHostRestarted)
    } else {
      if ((partnerControl && !proved) || ['test_laeuft','push_laeuft'].includes(worker.status)) return plan
      const verified=await update(id,worker,'lebenszeichen')
      result=await update(id,part(verified),'stopp_quittieren')
    }
    if (part(result).stopp_quittiert) {
      active.delete(id)
      notified.delete(id)
      lastWork.delete(id)
      if (!partnerControl) await onStop(id)
    }
    return result
  }
  const read = id => rpc('hallo_arbeit_lesen', { p_plan: id })
  const part = plan => {
    const own = plan?.teile?.find(worker => worker.claude === name)
    if (!own) throw new Error('Kein eigener Arbeitsanteil in diesem Plan.')
    return own
  }
  const update = (id, worker, action, data = {}, holder = session) => rpc('hallo_arbeit_teil', {
    p_plan: id,p_claude: name,p_aktion: action,p_revision: worker.revision,p_sitzung: holder,p_daten: data,
  })

  async function reserve(id, worker, operation, attempt) {
    try { return await update(id,worker,operation+'_starten',attempt) }
    catch (error) {
      // A missing reply can follow a committed reservation. Its UUID identifies that single attempt.
      const plan=await read(id).catch(()=>null)
      const current=plan && part(plan)
      if (current?.status===operation+'_laeuft' && current[operation+'_lauf']===attempt.lauf) return plan
      throw error
    }
  }

  async function watch(id,branch,holder) {
    if (!branch) return
    hookDirectory ??= installPushGuard(cwd,connectorUrl).catch(error => { hookDirectory=null; throw error })
    await bindPlanBranch(await hookDirectory,id,branch,holder)
  }

  async function heartbeat(id, renew = true) {
    const plan = await read(id)
    const worker = part(plan)
    if (!['aktiv','stopp_angefordert'].includes(plan.status) || worker.status === 'fertig') {
      active.delete(id)
      return plan
    }
    if (plan.status==='stopp_angefordert') {
      await observeStop(id,running.get(id) ?? lastWork.get(id))
      if (running.has(id)) return plan
      if (!active.has(id)) return acknowledge(id,plan)
    }
    if (testReports.has(id) && !busy.has(id)) {
      const saved=await finishTest(id,worker,testReports.get(id))
      return acknowledge(id,saved)
    }
    if (worker.status==='push_laeuft' && !busy.has(id)) {
      if (!receipts.has(id)) {
        const finished=await finishedDirectPush(await hookDirectory,id,worker)
        if (finished) receipts.set(id,finished)
      }
      if (receipts.get(id)?.lauf===worker.push_lauf) return acknowledge(id,await finishPush(id,worker))
      // The independent Git watcher may have committed its result after our initial read.
      return acknowledge(id,await read(id))
    }
    if (plan.status === 'stopp_angefordert' && !busy.has(id)) return acknowledge(id,plan)
    return renew ? update(id,worker,'lebenszeichen') : plan
  }
  let lastHeartbeat = 0
  const timer = setInterval(() => {
    for (const op of pendingEnds.values()) void end(op)
    const renewal = Date.now()-lastHeartbeat >= 30000
    if (renewal) lastHeartbeat=Date.now()
    for (const id of active) {
      if (polling.has(id) || (!renewal && !running.has(id) && !notified.has(id) && !lastWork.get(id)?.abort.signal.aborted)) continue
      polling.add(id)
      heartbeat(id,renewal).catch(()=>{}).finally(()=>polling.delete(id))
    }
  }, partnerControl ? 750 : 30000)
  timer.unref()

  async function finishTest(id, worker, data) {
    const result = await update(id,worker,'test_melden',data)
    testReports.delete(id)
    return result
  }

  async function testCommit(id, plan, worker, ref, args, op) {
    const required = PROJEKTTEST
    const peer = plan.teile.find(p=>p.claude!==name)
    if (!peer?.partnertest_skript) throw new Error('Der Partner muss sein npm-Testskript mit arbeit_aufteilen ergänzen.')
    const scripts = [...new Set([required, peer.partnertest_skript, args.testskript].filter(Boolean))]
    const attempt = {...ref,lauf:randomUUID(),skript:peer.partnertest_skript}
    const register=owners.get(id)
    await register(attempt.lauf,null,[worker.test_lauf,worker.push_lauf])
    const started = await reserve(id,worker,'test',attempt)
    const lines = ['Abnahmetest von ' + peer.claude + ': ' + peer.partnertest]
    let passed = false
    try {
      const project = JSON.parse(await readFile(join(cwd,'package.json'),'utf8'))
      for (const script of scripts) {
        if (!/^test(?::[\w-]+)*$/.test(script) || !Object.hasOwn(project.scripts || {},script)) {
          throw new Error('npm-Testskript ' + script + ' fehlt in diesem Commit.')
        }
        if ((await read(id)).status !== 'aktiv') throw new Error('Stopp angefordert. ' + script + ' wurde nicht mehr gestartet.')
        try { await runPartner(process.execPath,[npmCli(),'run',script],{cwd,signal:op.abort.signal,timeout:15*60_000,attempt:attempt.lauf,register}) }
        catch (error) {
          if (error.haltUnknown) { op.proven=false; throw error }
          throw new Error('npm run ' + script + ' fehlgeschlagen (' + error.message + ').')
        }
        lines.push('Bestanden: npm run ' + script)
      }
      const checked = await revision(cwd,true)
      if (checked.commit !== ref.commit || checked.branch !== ref.branch) throw new Error('Branch oder Commit hat während der Tests gewechselt.')
      passed = true
    } catch (error) { if (!op.proven) throw error; lines.push(error.message) }
    if (args.nachweis?.trim()) lines.push(args.nachweis.trim())
    const data = {...attempt,bestanden:passed,bericht:lines.join('\n').slice(0,6000)}
    testReports.set(id,data)
    return finishTest(id,part(started),data)
  }

  async function finishPush(id,worker) {
    const attempt=receipts.get(id)
    if (!attempt || attempt.lauf!==worker.push_lauf) {
      throw new Error('Der laufende Git-Push hat sein Ende noch nicht gemeldet.')
    }
    const remote=await remoteStatus(cwd,attempt)
    let result
    try {
      result=await update(id,worker,'push_melden',{...attempt,erfolg:remote.remote_enthaelt_commit,
        bericht:'Zielstand auf origin geprüft: '+remote.remote_sha})
    } catch (error) {
      result=await read(id)
      const saved=part(result)
      if (saved.push_lauf!==attempt.lauf || !['gepusht','push_fehler'].includes(saved.status)) throw error
    }
    receipts.delete(id)
    return result
  }

  async function push(id, worker, ref, op) {
    if (worker.status === 'push_laeuft') return finishPush(id,worker)
    const attempt = { ...ref,lauf: randomUUID() }
    const register=owners.get(id)
    await register(attempt.lauf,null,[worker.test_lauf,worker.push_lauf])
    const permit = await reserve(id,worker,'push',attempt)
    // Once Git may have transferred an object, only the destination can resolve the attempt.
    try {
      await runPartner('git',['push','origin',ref.commit + ':refs/heads/' + ref.branch],
        {cwd,timeout:30000,signal:op.abort.signal,attempt:attempt.lauf,register,env:{...process.env,HALLOSAURUS_PUSH_LAUF:attempt.lauf}})
    } catch (error) {
      if (error.haltUnknown) { op.proven=false; throw error }
    }
    receipts.set(id,attempt)
    return finishPush(id,part(permit))
  }

  async function perform(args, plan, op) {
    workspace ??= projectWorktree(cwd)
    cwd = await workspace
    const id = args.plan
    let worker = part(plan)
    if (testReports.has(id)) {
      plan=await finishTest(id,worker,testReports.get(id))
      if (args.aktion==='testen') return plan
      worker=part(plan)
    }
    if (args.aktion === 'stopp_quittieren' || (args.aktion==='uebernehmen' && plan.status==='stopp_angefordert' && !active.has(id))) {
      return acknowledge(id,plan,args.aktion==='stopp_quittieren' && args.ursprungsrechner_neu_gestartet===true)
    }
    if (plan.status !== 'aktiv' && !(plan.status === 'stopp_angefordert' &&
      (args.aktion === 'uebernehmen' || (args.aktion === 'pushen' && worker.status === 'push_laeuft')))) {
      throw new Error('Planstatus: ' + plan.status + '. Es kann kein neuer Arbeitsschritt beginnen.')
    }
    const ref = await revision(cwd,['testen','pushen'].includes(args.aktion))
    if (ref.branch !== worker.zielbranch) throw new Error('Bitte den vereinbarten Arbeitsbranch öffnen.')
    if (args.aktion === 'uebernehmen') {
      if (worker.commit_sha && worker.commit_sha!==ref.commit) {
        try { await git(cwd,'merge-base','--is-ancestor',worker.commit_sha,ref.commit) }
        catch (error) {
          if (error.code!==1 && error.code!==128) throw error
          throw new Error('Der lokale Stand führt den bestätigten Commit ' + worker.commit_sha +
            ' nicht fort. Prüfe den Branch und öffne den bestätigten Stand in einem eigenen Arbeitsbaum.')
        }
        Object.assign(ref,{basis:worker.commit_sha,schnellvorlauf:true})
      }
      if (worker.status === 'push_laeuft') Object.assign(ref,await remoteStatus(cwd,{...ref,commit:worker.push_sha}))
      await watch(id,ref.branch)
      const register=await registerOwner(await hookDirectory,channel,id,worker,session)
      const claimed = await update(id,worker,'uebernehmen',ref)
      owners.set(id,register)
      await watch(id,ref.branch,session)
      active.add(id)
      return claimed
    }
    // The lease token is deliberately absent from read results. Only the server verifies its owner.
    await update(id,worker,'lebenszeichen')
    if (!owners.has(id)) owners.set(id,await registerOwner(await commonDirectory(cwd),channel,id,worker,session))
    active.add(id)
    if (args.aktion === 'testen') return await testCommit(id,plan,worker,ref,args,op)
    if (args.aktion === 'pushen') return await push(id,worker,ref,op)
    if (args.aktion === 'stand' || args.aktion === 'fertig') {
      return await update(id,worker,args.aktion,{ ...ref,stand: args.stand,wartet_auf: args.wartet_auf || '' })
    }
    throw new Error('Unbekannte Arbeitsaktion.')
  }
  async function act(args) {
    const id=args.plan
    if (args.aktion==='status_pruefen' && (partnerControl || !busy.has(id))) return inspect(args,()=>heartbeat(id))
    if (busy.has(id) || unresolved.has(id) || [...pendingEnds.values()].some(op=>op.info.work && op.info.planId===id)) throw new Error('Eine Aktion dieses Arbeitsanteils ist noch offen.')
    busy.add(id)
    let op, poll, result, began=false
    try {
      const plan=await inspect(args,()=>read(id))
      const work=plan.status==='aktiv' && ['stand','testen','pushen','fertig'].includes(args.aktion)
      op=operation(id,plan,work)
      await event('begin',op)
      began=true
      if (work) {
        running.set(id,op)
        if (partnerControl) {
          let pending=false
          poll=setInterval(()=>{
            if (pending) return
            pending=true
            event('poll',op).catch(()=>{}).finally(()=>{pending=false})
          },250)
          poll.unref()
        }
      }
      op.abort.signal.throwIfAborted()
      result=await perform(args,plan,op)
    } finally {
      clearInterval(poll)
      try {
        if (began && op.proven) await end(op)
      } finally {
        if (op?.info.work) {
          if (!op.proven) unresolved.set(id,op)
          else lastWork.set(id,op)
          running.delete(id)
        }
        busy.delete(id)
      }
    }
    return result?.status==='stopp_angefordert' ? acknowledge(id,result) : result
  }
  return { act, watch, inspect, close() {
    clearInterval(timer)
    for (const op of running.values()) op.abort.abort()
  } }
}
