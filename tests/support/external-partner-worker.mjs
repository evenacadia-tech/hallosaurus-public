import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'

const [, , mode, directory] = process.argv
assert.equal(Object.keys(process.env).some(k=>k.toUpperCase().startsWith('HALLO')), false)
if (mode==='terminal') {
  const helper=fork(fileURLToPath(import.meta.url),['connector',directory],{stdio:['ignore','ignore','inherit','ipc']})
  let bereit=false
  helper.on('message',message=>{if(message?.ready)bereit=true;process.send?.(message)})
  process.on('message',message=>helper.send(message))
  // After the ready message the terminal deliberately survives the helper in crash tests.
  // Before it, the terminal reports why and ends itself, so the test cannot hang on it.
  helper.on('exit',code=>{
    if(bereit)return
    const nachricht={abbruch:`Konnektor endete vor der Bereitmeldung (Code ${code}).`}
    if(process.send)process.send(nachricht,()=>process.exit(1))
    else process.exit(1)
  })
} else {
  const chat=await import(pathToFileURL(join(directory,'chat.mjs')))
  const {createDevTalk}=await import(pathToFileURL(join(directory,'dev-talk','dev-talk.mjs')))
  const conn=chat.verbindungLesen(), auth=chat.zugangLesen()
  const api=createDevTalk({name:auth.name,channel:conn.kanal,cwd:process.cwd(),
    rpc:(method,args)=>chat.rpc(conn,method,{...args,p_kanal:conn.kanal,p_schluessel:auth.schluessel})})
  process.on('message',async ({request,method,args})=>{
    try {process.send({request,result:await api.call(method,args)})}
    catch(error){process.send({request,error:error.message})}
  })
  process.send({ready:process.pid})
}

