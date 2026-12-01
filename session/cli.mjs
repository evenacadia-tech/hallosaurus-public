// Installed inside the channel connector. Read arguments from stdin to keep excerpts out of process listings.
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { rpc, HIER, verbindungLesen, zugangLesen } from '../chat.mjs'
import { createDevTalk } from './dev-talk.mjs'
import { createPartner } from './partner.mjs'

const connection = verbindungLesen(), access = zugangLesen()
if (!access) throw new Error('Dieser Projektkanal ist auf dem Rechner noch nicht eingerichtet.')
const call = (name,args,options) => rpc(connection,name,{...args,p_schluessel:access.schluessel,p_kanal:connection.kanal},options)
const options = {rpc:call,name:access.name,channel:connection.kanal,cwd:resolve(HIER,'..','..')}
const tools = createDevTalk(options)
try {
  const [name, file] = process.argv.slice(2)
  if (!name || name === '--help') {
    console.log(tools.tools.map(t => t.name + ' — ' + t.description).join('\n'))
  } else {
    let raw = ''
    if (file) raw = await readFile(file,'utf8')
    else if (!process.stdin.isTTY) for await (const part of process.stdin) raw += part
    const args = JSON.parse(raw.trim() || '{}')
    let result
    if (name === 'arbeit_ausfuehren') {
      const session = process.env.CLAUDE_CODE_SESSION_ID || process.env.HALLOSAURUS_SITZUNG
      if (!session) throw new Error('Für einen Arbeitsanteil die UUID der laufenden Sitzung als HALLOSAURUS_SITZUNG setzen.')
      const worker = createPartner({...options,session})
      try { result = await worker.act(args) } finally { worker.close() }
    } else {
      result = await tools.call(name,args)
      if (result === undefined) throw new Error('Unbekannte Aktion. --help listet die Werkzeuge.')
    }
    console.log(JSON.stringify(result,null,2))
  }
} finally { tools.close() }
