import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { branchFile, finishedDirectPush, readRecord, writeRecord } from './push-guard.mjs'
import { runnerGone } from './partner-runner.mjs'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

const exec=promisify(execFile)
let bootTime, localMachine
async function readMachineId() {
  let value
  if (process.platform==='win32') {
    const {stdout}=await exec('reg.exe',['query','HKLM\\SOFTWARE\\Microsoft\\Cryptography','/v','MachineGuid','/reg:64'],{windowsHide:true,timeout:5000})
    value=/MachineGuid\s+REG_SZ\s+([\w-]+)/i.exec(stdout)?.[1]
  } else if (process.platform==='linux') value=(await readFile('/etc/machine-id','utf8')).trim()
  else if (process.platform==='darwin') {
    const {stdout}=await exec('ioreg',['-rd1','-c','IOPlatformExpertDevice'])
    value=/"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout)?.[1]
  }
  return value ? createHash('sha256').update(value).digest('hex') : null
}
async function machineId() {
  localMachine ??= readMachineId().catch(()=>null)
  const id=await localMachine
  if (!id) localMachine=null
  return id
}
async function readBootTime() {
  if (process.platform==='win32') {
    const command='[DateTimeOffset]::new((Get-CimInstance Win32_OperatingSystem -Property LastBootUpTime).LastBootUpTime).ToUnixTimeMilliseconds()'
    return Number((await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:10000})).stdout.trim())
  }
  if (process.platform==='linux') {
    const stat=await readFile('/proc/stat','utf8')
    return Number(/^btime (\d+)$/m.exec(stat)?.[1])*1000
  }
  if (process.platform==='darwin') {
    const {stdout}=await exec('sysctl',['-n','kern.boottime'])
    return Number(/sec = (\d+)/.exec(stdout)?.[1])*1000
  }
  return null
}
async function boot() {
  bootTime ??= readBootTime().catch(()=>null)
  const value=await bootTime
  if (!(value>0)) bootTime=null
  return value
}

function ownerDirectory(dir,channel,id,worker) {
  const share=JSON.stringify([channel,id,worker.claude,worker.zielbranch])
  return join(dir,'owners',createHash('sha256').update(share).digest('hex'))
}

export async function registerOwner(dir,channel,id,worker,session) {
  if (!uuid.test(session)) throw new Error('Die Kennung der Partnersitzung ist ungültig.')
  const folder=ownerDirectory(dir,channel,id,worker)
  await mkdir(folder,{recursive:true,mode:0o700})
  const file=join(folder,session+'.json')
  const existing=await readRecord(file)
  if (existing && (existing.helper!==process.pid || existing.terminal!==process.ppid || existing.host!==hostname())) {
    throw new Error('Die Partnersitzung gehört zu einem anderen Prozess.')
  }
  const record=existing ?? {session,host:hostname(),machine:await machineId(),platform:process.platform,boot:await boot(),
    helper:process.pid,terminal:process.ppid,runs:{}}
  await writeRecord(file,record)
  return async (run,group=null,previous)=>{
    // Keep the SQL-reported attempts even if a new reservation is rejected or its reply is lost.
    if (previous) for (const id of Object.keys(record.runs)) {
      if (!previous.includes(id)) delete record.runs[id]
    }
    record.runs[run]=group
    await writeRecord(file,record)
  }
}

function gone(pid) {
  if (!Number.isSafeInteger(pid) || pid<=0) return false
  try { process.kill(pid,0); return false }
  catch (error) { return error.code==='ESRCH' }
}

async function halted(dir,id,worker,owner) {
  if (!gone(owner.helper) || !gone(owner.terminal)) return false
  const run=worker.status==='test_laeuft'?worker.test_lauf:worker.status==='push_laeuft'?worker.push_lauf:null
  if (!run) return true
  if (owner.runs && Object.hasOwn(owner.runs,run)) return runnerGone(run,owner.runs[run])
  return worker.status==='push_laeuft' && Boolean(await finishedDirectPush(dir,id,worker))
}

export async function* stoppedOwners(dir,channel,id,worker,originalHostRestarted) {
  const folder=ownerDirectory(dir,channel,id,worker)
  const files=await readdir(folder).catch(error=>{if(error.code==='ENOENT')return [];throw error})
  const machine=await machineId()
  const currentBoot=await boot()
  const beforeBoot=Number.isFinite(currentBoot) && currentBoot>0 && Date.parse(worker.zuletzt_aktiv)<currentBoot-5000
  for (const file of files) {
    const session=file.slice(0,-5)
    if (file!==session+'.json' || !uuid.test(session)) continue
    const path=join(folder,file)
    const owner=await readRecord(path)
    if (owner?.session!==session || !machine || owner.machine!==machine || owner.platform!==process.platform) continue
    // Reboot also covers PID reuse. Require the local record and last server heartbeat to predate this boot.
    const restarted=beforeBoot && owner.boot>0 && owner.boot<currentBoot-5000 && (await stat(path)).mtimeMs<currentBoot-5000
    if (owner.rebootProven===true || restarted || await halted(dir,id,worker,owner)) yield session
  }
  // Older connectors recorded the private lease in the original checkout, but no process IDs.
  // Only the operator knows that this is that original machine. Verify its reboot independently.
  if (originalHostRestarted && beforeBoot && machine) {
    const path=branchFile(dir,id,worker.zielbranch)
    const binding=await readRecord(path)
    if (binding?.plan===id && binding.branch===worker.zielbranch && uuid.test(binding.session) &&
        !files.includes(binding.session+'.json') && (await stat(path)).mtimeMs<currentBoot-5000) {
      // Keep the verified reboot across a lost RPC reply that may renew the old lease.
      await mkdir(folder,{recursive:true,mode:0o700})
      await writeRecord(join(folder,binding.session+'.json'),{session:binding.session,host:hostname(),
        platform:process.platform,machine,rebootProven:true})
      yield binding.session
    }
  }
}

