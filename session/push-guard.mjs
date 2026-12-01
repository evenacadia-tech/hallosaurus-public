import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const git = async (cwd, ...args) => (await exec('git', args, { cwd, windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim()
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'"
export const commonDirectory = async cwd => join(await git(cwd,'rev-parse','--path-format=absolute','--git-common-dir'),'hallosaurus-partner')
export const branchFile = (dir, plan, branch) => join(dir, 'branches', plan + '-' + createHash('sha256').update(branch).digest('hex') + '.json')

export async function remoteStatus(cwd, ref) {
  const remoteRef = 'refs/heads/' + ref.branch
  const matched = await git(cwd,'ls-remote','--heads','origin',remoteRef)
  if (!matched) return {remote_sha:'fehlt',remote_enthaelt_commit:false}
  const tip = matched.split(/\s/)[0]
  if (tip === ref.commit) return {remote_sha:tip,remote_enthaelt_commit:true}
  // Fetch the observed object without writing a shared FETCH_HEAD in a busy worktree.
  await git(cwd,'fetch','--no-tags','--no-write-fetch-head','origin',remoteRef)
  const current = (await git(cwd,'ls-remote','--heads','origin',remoteRef)).split(/\s/)[0]
  if (current!==tip) throw new Error('Der Remote-Branch hat sich bei der Prüfung geändert. Bitte erneut prüfen.')
  try {
    await git(cwd,'merge-base','--is-ancestor',ref.commit,tip)
    return {remote_sha:tip,remote_enthaelt_commit:true}
  } catch (error) {
    if (error.code!==1) throw error
    return {remote_sha:tip,remote_enthaelt_commit:false}
  }
}

export async function writeRecord(file, value) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 })
  await rename(tmp, file)
}

export async function readRecord(file) {
  try { return JSON.parse(await readFile(file,'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

// Git versions without configured hooks get a private dispatcher. Every existing Git
// hook stays in its original location. Relative hook paths resolve in each worktree.
async function installLegacyHooks(cwd, dir, guard) {
  const custom = join(dir, 'hooks')
  const originalFile = join(dir, 'original-hooks.json')
  let original = await readRecord(originalFile)
  let path = null
  try { path = await git(cwd,'config','--path','--get','core.hooksPath') } catch (error) { if (error.code !== 1) throw error }
  if (!original || !path || resolve(cwd,path)!==resolve(custom)) {
    await writeRecord(originalFile, original = { path })
  }
  const base = original.path ? shellQuote(original.path.replaceAll('\\','/')) : '"$(git rev-parse --path-format=absolute --git-common-dir)/hooks"'
  const previousDir = original.path ? resolve(cwd,original.path) : join(dirname(dir),'hooks')
  const previousFiles = await readdir(previousDir).catch(error => { if (error.code==='ENOENT') return []; throw error })
  const hooks = new Set(['pre-push',...previousFiles.filter(name=>/^[a-z0-9-]+$/.test(name))])
  await mkdir(custom,{recursive:true})
  for (const name of hooks) {
    const file = join(custom,name)
    const previous = 'previous=' + base + '/' + name + '\n'
    // Reserve before the existing pre-push hook so its rejection is reported after Git exits.
    const body = name === 'pre-push'
      ? 'refs=$(mktemp) || exit 1\ntrap \'rm -f "$refs"\' EXIT\ncat >"$refs" || exit 1\n' +
        guard + ' "$@" <"$refs" || exit $?\n' +
        'if test -x "$previous"; then "$previous" "$@" <"$refs"; fi\n'
      : 'if test -x "$previous"; then exec "$previous" "$@"; fi\n' + (name === 'fsmonitor-watchman' ? 'exit 1\n' : 'exit 0\n')
    await writeFile(file,'#!/bin/sh\n'+previous+body,{mode:0o755})
    await chmod(file,0o755)
  }
  await git(cwd,'config','--local','core.hooksPath',custom)
}

export async function installPushGuard(cwd, connectorUrl) {
  const dir = await commonDirectory(cwd)
  await mkdir(join(dir,'branches'),{recursive:true})
  const dest = join(dir,'push-guard.mjs')
  const tmp = dest + '.' + randomUUID() + '.tmp'
  await copyFile(fileURLToPath(import.meta.url),tmp)
  await rename(tmp,dest)
  await writeRecord(join(dir,'connector.json'),{ url: String(connectorUrl) })
  const command = 'node ' + shellQuote(dest.replaceAll('\\','/'))
  const configured = (await git(cwd,'help','--config')).includes('hook.<friendly-name>.command')
  if (configured && !(await readRecord(join(dir,'original-hooks.json')))) {
    // Git sends an independent copy of every ref to each configured hook and the existing hook.
    await git(cwd,'config','--local','hook.hallosaurus-partner.command',command)
    await git(cwd,'config','--local','hook.hallosaurus-partner.event','pre-push')
  } else await installLegacyHooks(cwd,dir,command)
  return dir
}

export async function bindPlanBranch(dir, plan, branch, session = null) {
  if (!branch) return
  const file = branchFile(dir,plan,branch)
  if (!session && await readRecord(file)) return
  await writeRecord(file,{plan,branch,session})
}

function branchName(ref) {
  return ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null
}

async function connectionFor(dir) {
  const connector = await readRecord(join(dir,'connector.json'))
  const {rpc, verbindungLesen, zugangLesen} = await import(connector.url)
  const connection = verbindungLesen(), access = zugangLesen()
  if (!access) throw new Error('Für diesen Partnerbranch fehlt der lokale Hallosaurus-Zugang.')
  return {access,call:(name,args) => rpc(connection,name,{...args,p_kanal:connection.kanal,p_schluessel:access.schluessel})}
}

// Git has no post-push hook. A plain push can still fail after all pre-push checks,
// including because of another local hook. Observe Git's lifetime before reporting its ref.
async function pushingProcess() {
  if (process.platform==='win32') {
    const code = '$n=' + process.ppid + '; for ($i=0;$i -lt 8 -and $n -gt 1;$i++) {' +
      '$p=Get-CimInstance Win32_Process -Filter ("ProcessId="+$n); if (!$p){break};' +
      'if ($p.Name -eq "git.exe") {$n; break};$n=$p.ParentProcessId}'
    return Number((await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',code],{windowsHide:true,timeout:6000})).stdout.trim()) || null
  }
  let id = process.ppid
  for (let i=0;i<8 && id>1;i++) {
    const info = (await exec('ps',['-o','ppid=,comm=','-p',String(id)])).stdout.trim().match(/^(\d+)\s+(.+)$/)
    if (!info) break
    if (/(^|\/)git$/.test(info[2])) return id
    id = Number(info[1])
  }
  return null
}

function processExists(id) {
  try { process.kill(id,0); return true } catch (error) { if (error.code==='ESRCH') return false; throw error }
}

// A second observer may reconcile a direct push after Git exits, including if the watcher lost its reply.
export async function finishedDirectPush(dir,plan,worker) {
  const run=worker.push_lauf
  if (!dir || !/^[a-f0-9-]{36}$/.test(run)) return null
  const record=await readRecord(join(dir,'push-'+run+'.json'))
  const args=record?.args, data=args?.p_daten
  if (!Number.isSafeInteger(record?.pid) || record.pid<=0 || args?.p_plan!==plan || args.p_claude!==worker.claude ||
      data?.lauf!==run || data.branch!==worker.zielbranch || data.commit!==worker.push_sha || processExists(record.pid)) return null
  return data
}

async function reportDirectPush(dir, run) {
  if (!/^[a-f0-9-]{36}$/.test(run)) throw new Error('Ungültige Vorgangsnummer.')
  const file=join(dir,'push-'+run+'.json')
  const record=await readRecord(file)
  if (!record) return
  const deadline=Date.now()+60*60*1000
  while(processExists(record.pid)) {
    if (Date.now()>=deadline) return
    await delay(500)
  }
  const {call}=await connectionFor(dir)
  const {args}=record
  const remote=await remoteStatus(process.cwd(),{branch:args.p_daten.branch,commit:args.p_daten.commit})
  const plan=await call('hallo_arbeit_lesen',{p_plan:args.p_plan})
  const part=plan.teile.find(worker=>worker.claude===args.p_claude)
  if (part?.status==='push_laeuft' && part.push_lauf===run) {
    await call('hallo_arbeit_teil',{...args,p_aktion:'push_melden',p_daten:{...args.p_daten,erfolg:remote.remote_enthaelt_commit,
      bericht:'Zielstand nach dem Git-Push geprüft: '+remote.remote_sha}})
  }
  await rm(file,{force:true})
}

async function checkPush(input, remote, url) {
  if (!input.trim()) return
  const dir = dirname(fileURLToPath(import.meta.url))
  const changes = input.trim().split(/\r?\n/).map(line => {
    const [source,commit,target] = line.split(/\s+/)
    return {source,commit,target:branchName(target),branch:branchName(source)}
  })
  const named = new Set(changes.flatMap(change => [change.target,change.branch]).filter(Boolean))
  // HEAD:<destination> and an explicit object name can refer to the checked-out plan branch.
  const unnamed = changes.filter(change => !change.branch && (change.source==='HEAD' || /^[0-9a-f]{40,64}$/.test(change.source)))
  if (unnamed.length) {
    let headBranch
    try { headBranch = await git(process.cwd(),'symbolic-ref','--quiet','--short','HEAD') } catch (error) { if (error.code !== 1) throw error }
    if (headBranch) {
      const head = await git(process.cwd(),'rev-parse','HEAD')
      for (const change of unnamed) if (change.commit === head) { change.branch = headBranch; named.add(headBranch) }
    }
  }
  const files = await readdir(join(dir,'branches'))
  const hashes = [...named].map(branch => '-' + createHash('sha256').update(branch).digest('hex') + '.json')
  const matches = files.filter(file => hashes.some(hash => file.endsWith(hash)))
  if (!matches.length) return
  const {access,call} = await connectionFor(dir)
  const pending = []
  let currentBranches
  for (const match of matches) {
    const binding = await readRecord(join(dir,'branches',match))
    const plan = await call('hallo_arbeit_lesen',{p_plan:binding.plan})
    const part = plan.teile.find(worker => worker.zielbranch === binding.branch)
    if (!part || ['verworfen','fertig'].includes(plan.status)) {
      await rm(join(dir,'branches',match),{force:true})
      continue
    }
    if (plan.status==='gestoppt') {
      currentBranches ??= await call('hallo_arbeit_gitzweige',{})
      if (currentBranches.some(entry=>entry.zweig===binding.branch && Number(entry.plan)>Number(plan.id))) {
        await rm(join(dir,'branches',match),{force:true})
        continue
      }
    }
    if (plan.status !== 'aktiv') throw new Error('Partnerarbeit #' + plan.id + ': ' + plan.status + '. Der Push wartet.')
    const refs = changes.filter(c => c.branch===binding.branch || c.target===binding.branch)
    const validOrigin = remote==='origin' || url===(await git(process.cwd(),'remote','get-url','--push','origin'))
    if (!validOrigin || part.claude!==access.name || refs.some(c => c.target!==binding.branch || c.commit!==part.commit_sha)) {
      throw new Error('Partnerarbeit #' + plan.id + ' gibt nur den geprüften Commit auf origin/' + binding.branch + ' frei.')
    }
    if (part.status==='push_laeuft' && process.env.HALLOSAURUS_PUSH_LAUF===part.push_lauf) continue
    if (!binding.session) throw new Error('Partnerarbeit #' + plan.id + ': Bitte den Arbeitsanteil in der zuständigen Sitzung übernehmen.')
    if (!part.test_ok || !['getestet','push_fehler'].includes(part.status) || (plan.pushfreigabe &&
      (part.freigegeben_sha!==part.commit_sha || part.freigegeben_branch!==binding.branch))) {
      throw new Error('Partnerarbeit #' + plan.id + ': Für diesen Commit fehlen bestandene Tests oder die Push-Freigabe.')
    }
    pending.push({binding,part})
  }
  const reserved = []
  const pid = pending.length ? await pushingProcess().catch(()=>null) : null
  try {
    for (const {binding,part} of pending) {
      const args = {p_plan:binding.plan,p_claude:part.claude,p_sitzung:binding.session,p_revision:part.revision,
        p_daten:{branch:binding.branch,commit:part.commit_sha,lauf:randomUUID()}}
      const current = await call('hallo_arbeit_teil',{...args,p_aktion:'push_starten'})
      args.p_revision = current.teile.find(p=>p.claude===part.claude).revision
      reserved.push(args)
    }
    for (const args of reserved) {
      if (!pid) continue // A live worker can also reconcile this reservation from the remote branch.
      const run=args.p_daten.lauf
      await writeRecord(join(dir,'push-'+run+'.json'),{pid,args})
      const watcher=spawn(process.execPath,[fileURLToPath(import.meta.url),'--report',run],{detached:true,stdio:'ignore',windowsHide:true})
      watcher.unref()
    }
  } catch (error) {
    for (const args of reserved) await call('hallo_arbeit_teil',{...args,p_aktion:'push_melden',
      p_daten:{...args.p_daten,erfolg:false,bericht:'Die Freigabe eines weiteren Zielbranches ist fehlgeschlagen. Git hat nichts übertragen.'}}).catch(()=>{})
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2]==='--report') await reportDirectPush(dirname(fileURLToPath(import.meta.url)),process.argv[3])
    else {
      let input=''
      for await (const chunk of process.stdin) input+=chunk
      await checkPush(input,...process.argv.slice(2))
    }
  } catch (error) { console.error('Hallosaurus: ' + error.message); process.exitCode=1 }
}
