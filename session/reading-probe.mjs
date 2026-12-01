import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'

async function freshResponse(packet, instruction, properties, timeout) {
  const cwd = await mkdtemp(join(tmpdir(),'hallosaurus-leseprobe-'))
  try {
    const schema = { type:'object',properties,required:Object.keys(properties),additionalProperties:false }
    const args = ['-p','--safe-mode','--no-session-persistence','--tools','','--disallowedTools','mcp__*',
      '--output-format','json','--json-schema',JSON.stringify(schema),
      '--system-prompt',instruction]
    const native = join(homedir(),'.local','bin',process.platform === 'win32' ? 'claude.exe' : 'claude')
    const child = spawn(existsSync(native) ? native : 'claude',args,{cwd,windowsHide:true,timeout,stdio:['pipe','pipe','ignore']})
    let output = ''
    const result = new Promise((resolve,reject) => {
      child.on('error',reject)
      child.stdin.on('error',reject)
      child.stdout.setEncoding('utf8').on('data',chunk => {
        output += chunk
        if (output.length > 1000000) child.kill()
      })
      child.on('close',code => {
        if (code !== 0) { reject(new Error('Die unabhängige Claude-Sitzung konnte die Leseprobe nicht abschließen.')); return }
        try {
          const answer = JSON.parse(output).structured_output
          if (Object.keys(properties).some(key => typeof answer?.[key] !== 'string' || !answer[key].trim())) throw new Error('Die Sitzung lieferte keine vollständige Antwort.')
          resolve(answer)
        } catch (error) { reject(error) }
      })
    })
    child.stdin.end(JSON.stringify(packet))
    return await result
  } finally { await rmdir(cwd).catch(() => {}) }
}

export const freshRead = packet => freshResponse(packet,
  'Lies die übergebene Fassung und ihre Belege als neue Sitzung. Nenne die konkrete erste Datei oder Textstelle für die Weiterarbeit und die noch offene Frage.',
  {einstieg:{type:'string'},frage:{type:'string'}},120000)

export async function freshSolution(packet) {
  const remaining = Date.parse(packet.ende) - Date.now()
  if (!Number.isFinite(remaining) || remaining <= 0) throw new Error('Das Zeitfenster für den Solo-Versuch ist abgelaufen.')
  const result = await freshResponse(packet,'Bearbeite als Einzelsitzung die Aufgabe mit den mitgelieferten Quellen und Kriterien. Gib genau eine ausformulierte Empfehlung ab.',
    {antwort:{type:'string'}},Math.min(remaining, 2147483647))
  return result.antwort
}
