import { execFile, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const powershell = ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File']
const exec = promisify(execFile)
const self = fileURLToPath(import.meta.url)
const jobScript = fileURLToPath(new URL('partner-job.ps1', import.meta.url))

// The supervisor can safely assign this waiting process to its job before any descendant exists.
if (process.argv[1] === self && process.argv[2] === '--worker' && process.send) {
  process.once('disconnect', () => {
    if (process.platform!=='win32') process.kill(-process.pid,'SIGKILL')
    process.exit(1)
  })
  process.once('message', ({ command, args }) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true })
    const finish = code => process.send({ code }, () => process.exit(0))
    child.once('error', () => finish(1))
    child.once('exit', code => finish(code ?? 1))
  })
}

async function windowsRun(command, args, cwd, env, signal, run) {
  const worker = fork(self, ['--worker'], { cwd, env, execArgv: [], windowsHide: true, stdio: ['ignore','ignore','ignore','ipc'] })
  await once(worker,'spawn')
  const guard = spawn('powershell.exe',[...powershell,jobScript,'-Worker',String(worker.pid),'-Run',run],
    { windowsHide: true, stdio: ['pipe','pipe','pipe'] })
  let armed = false, empty = false, code, buffer = ''
  worker.on('message', result => { code = result.code })
  const workerClosed = once(worker,'close')
  const abort = () => guard.stdin.end('\n')
  guard.stdin.on('error', () => {})
  guard.stderr.resume()
  guard.stdout.setEncoding('utf8')
  guard.stdout.on('data', chunk => {
    buffer += chunk
    let index
    while ((index=buffer.indexOf('\n')) >= 0) {
      const line=buffer.slice(0,index).trim()
      buffer=buffer.slice(index+1)
      if (line==='ready') {
        armed=true
        if (!signal.aborted) worker.send({command,args}, error => { if (error) abort() })
      }
      if (line==='empty') empty=true
    }
  })
  signal.addEventListener('abort',abort,{once:true})
  if (signal.aborted) abort()
  try {
    await once(guard,'close')
  } finally {
    signal.removeEventListener('abort',abort)
    if (!armed) worker.kill()
    await workerClosed
  }
  if (!empty) {
    const error = new Error('Der Prozesswächter konnte den Halt nicht bestätigen.')
    error.haltUnknown = armed
    throw error
  }
  return code ?? 1
}

// A dead process can remain in a Linux process group until PID 1 reaps it.
async function hasLiveGroupMember(group) {
  try { process.kill(-group,0) }
  catch (error) { if (error.code==='ESRCH') return false; throw error }
  if (process.platform!=='linux') return true
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    let stat
    try { stat=await readFile('/proc/'+pid+'/stat','utf8') }
    catch (error) { if(error.code==='ENOENT' || error.code==='ESRCH') continue; throw error }
    // Fields after the process name: state, ppid, pgrp.
    const [state,,pgrp]=stat.slice(stat.lastIndexOf(')')+2).split(' ')
    if (Number(pgrp)===group && !['Z','X'].includes(state)) return true
  }
  return false
}

async function posixRun(command,args,cwd,env,signal,run,register) {
  const child=fork(self,['--worker'],{cwd,env,execArgv:[],detached:true,stdio:['ignore','ignore','ignore','ipc']})
  await once(child,'spawn')
  const group=child.pid
  const closed=once(child,'close')
  let code
  child.on('message',result=>{code=result.code})
  let killError
  const abort=() => { try {process.kill(-group,'SIGKILL')} catch(error) {if(error.code!=='ESRCH')killError=error} }
  signal.addEventListener('abort',abort,{once:true})
  if(signal.aborted) abort()
  try {
    await register(run,group)
    if (!signal.aborted) child.send({command,args},error=>{if(error) abort()})
    await closed
    while(await hasLiveGroupMember(group)) {
      if(killError) throw killError
      await delay(25)
    }
    return code ?? 1
  } catch(error) {
    abort()
    error.haltUnknown=true
    throw error
  } finally {signal.removeEventListener('abort',abort)}
}

export async function runnerGone(run,group) {
  if (process.platform!=='win32') {
    if (group===null) return true // The gated worker was never allowed to start the command.
    return Number.isSafeInteger(group) && group>0 && !await hasLiveGroupMember(group)
  }
  const {stdout}=await exec('powershell.exe',[...powershell,jobScript,'-Run',run,'-Probe'],{windowsHide:true,timeout:15000})
  return stdout.trim()==='empty'
}

export async function runPartner(command,args,{cwd,env=process.env,signal,timeout,attempt,register}) {
  const deadline=AbortSignal.timeout(timeout)
  const stop=AbortSignal.any([signal,deadline])
  stop.throwIfAborted()
  const run=process.platform==='win32'?windowsRun:posixRun
  const code=await run(command,args,cwd,env,stop,attempt,register)
  if(stop.aborted) throw new Error('Werkzeuglauf abgebrochen.')
  if(code!==0) throw new Error('Werkzeuglauf fehlgeschlagen ('+code+').')
}

