import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { kindUmgebung } from './bruecke.mjs'

const WACHE = fileURLToPath(new URL('./sprachwache.ps1', import.meta.url))
const STARTFRIST_MS = 10000
export const WACHE_RESERVE_MS = 2000

// Separate process, outside the owner's job. It keeps the job handle until the owner exits.
export async function sprachwacheStarten({ budgetMs, gesamtMs, beiAusfall = () => {}, env = kindUmgebung() }) {
  const system = env.SYSTEMROOT
  if (process.platform !== 'win32' || !system) throw new Error('Die Sprachwache benötigt Windows PowerShell.')
  const befehl = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // The host can spend time before the script's monotonic clock starts.
  const wachFrist = Math.max(1, gesamtMs - STARTFRIST_MS)
  const kind = spawn(befehl, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WACHE,
    '-Eigentuemer', String(process.pid), '-BudgetMs', String(budgetMs), '-GesamtMs', String(wachFrist)],
  { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const zeilen = createInterface({ input: kind.stdout })
  const wartend = new Map()
  let nummer = 0
  let verloren = null
  let bereit = false
  function ausfall() {
    if (verloren) return
    verloren = new Error('Die Windows-Sprachwache antwortet nicht.')
    for (const { ablehnen } of wartend.values()) ablehnen(verloren)
    if (bereit) beiAusfall(verloren)
  }
  kind.once('error', ausfall)
  kind.once('exit', ausfall)
  kind.stdin.on('error', ausfall)
  zeilen.on('line', zeile => {
    if (zeile === 'ready') {
      bereit = true
      wartend.get(0)?.annehmen()
      return
    }
    const teile = /^ok (\d+) (\d+) (\d+) (\d+) ([01])$/.exec(zeile)
    if (teile) wartend.get(Number(teile[1]))?.annehmen({
      ms: Number(teile[2]), offen: Number(teile[3]), uhrMs: Number(teile[4]), baumLeer: teile[5] === '1',
    })
  })

  function warten(id, frist) {
    if (verloren) return Promise.reject(verloren)
    let uhr
    return new Promise((annehmen, ablehnen) => {
      wartend.set(id, { annehmen, ablehnen })
      uhr = setTimeout(ausfall, frist)
    }).finally(() => { clearTimeout(uhr); wartend.delete(id) })
  }
  function melden(art, name) {
    const id = ++nummer
    const antwort = warten(id, 1000)
    if (!verloren) kind.stdin.write(`${id} ${art}${name ? ' ' + name : ''}\n`)
    return antwort
  }
  try { await warten(0, STARTFRIST_MS) } catch (fehler) {
    if (!bereit) kind.kill()
    throw fehler
  }
  // The watchdog outlives Node and closes the job when the owner process exits.
  kind.unref()
  kind.stdout.unref()
  kind.stdin.unref()
  return {
    beginn: name => melden('start', name),
    ende: name => melden('end', name),
    endeWennAlleKinderWeg: () => melden('end-if-alone'),
    stand: () => melden('status'),
    fertig: () => melden('done'),
  }
}
