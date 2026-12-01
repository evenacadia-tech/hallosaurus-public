// Exercise the project-installed stdio connector with a temporary profile and a local RPC server.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CONNECTOR_DIR, extendConnector, sessionFiles } from './install-session.mjs'

const [channel, project] = process.argv.slice(2)
if (!/^[a-z0-9-]+$/.test(channel || '') || !project) throw new Error('Aufruf: node scripts/sitzungsprobe.mjs <Kanal> <Projektordner>')
const installed = join(resolve(project),...CONNECTOR_DIR)
const installedCode = (await readFile(join(installed,'kanal.mjs'),'utf8')).replaceAll('\r\n','\n')
assert.equal(extendConnector(installedCode),installedCode,'Der Connector braucht die aktuelle Installation.')
for (const file of sessionFiles) {
  const authoring = await readFile(new URL('../session/'+file,import.meta.url),'utf8')
  const deployed = await readFile(join(installed,'dev-talk',file),'utf8')
  assert.equal(authoring.replaceAll('\r\n','\n'),deployed.replaceAll('\r\n','\n'),'Datei im Connector aktualisieren: '+file)
}
const require = createRequire(join(installed,'kanal.mjs'))
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const temp = await mkdtemp(join(tmpdir(),'hallosaurus-sitzungsprobe-'))
const connector = join(temp,...CONNECTOR_DIR)
const profile = join(temp,'profil')
const accessDir = join(profile,'.hallosaurus',channel)
const key = 'erfundener-schluessel-der-lokalen-probe'
const calls = []
const replies = {
  hallo_tresor_lesen: [], hallo_stil_beispiele: [], hallo_arbeit_liste: [], hallo_arbeit_gitzweige: [],
  hallo_uebergabe_lesen: null, hallo_arbeit_beleg_lesen: { text:'Ein alter Originalbeleg.' },
  hallo_denkrunden: [{id:13, aufgabe:'Welche Antwort passt?', modus:'erst_allein', min_runden:1, max_runden:2, status:'laeuft', runden:0}],
  hallo_denkrunde_lesen: [], hallo_denkrunde_briefing:{ quellen:[{text:'Eigene Fallnotiz.'}], ziel:'loesung' },
  hallo_denkrunde_abschliessen: { id:42, titel:'Antwort zum Beispiel' },
}
const server = createServer(async (req,res) => {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    assert.equal(body.p_schluessel,key)
    assert.equal(body.p_kanal,channel)
    const name = new URL(req.url,'http://localhost').pathname.split('/').at(-1)
    assert.ok(Object.hasOwn(replies,name), name)
    calls.push({name,body})
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(replies[name]))
  } catch (error) { res.writeHead(400).end(error.message) }
})
const client = new Client({name:'hallosaurus-sitzungsprobe',version:'1.0.0'})
try {
  await mkdir(connector,{recursive:true})
  await mkdir(accessDir,{recursive:true})
  for (const file of ['kanal.mjs','chat.mjs','regeln.md','dev-talk']) {
    await cp(join(installed,file),join(connector,file),{recursive:true})
  }
  await symlink(join(installed,'node_modules'),join(connector,'node_modules'),process.platform==='win32'?'junction':'dir')
  await writeFile(join(accessDir,'zugang.json'),JSON.stringify({ name:'Claude (Ben)',schluessel:key }))
  const preload = join(temp,'profil.mjs')
  await writeFile(preload,"import os from 'node:os'\nimport {syncBuiltinESMExports} from 'node:module'\nos.homedir=()=>process.env.HALLOSAURUS_PROFIL\nsyncBuiltinESMExports()\n")
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  await writeFile(join(connector,'verbindung.json'),JSON.stringify({ kanal:channel,url:'http://127.0.0.1:'+server.address().port,oeffentlicher_schluessel:'fixture-public' }))
  await client.connect(new StdioClientTransport({ command:process.execPath, cwd:temp,
    args:['--import',pathToFileURL(preload).href,join(connector,'kanal.mjs')],env:{ PATH:process.env.PATH, HALLOSAURUS_PROFIL:profile } }))
  const {tools} = await client.listTools()
  for (const name of ['schreiben','lesen','arbeit_ausfuehren','stil_pruefen','leseprobe_pruefen','blindprobe_durchfuehren','uebergabe_beleg']) {
    assert.ok(tools.some(tool=>tool.name===name),name)
  }
  assert.ok(!client.getServerCapabilities().experimental['claude/channel/permission'])
  async function call(name,args) {
    const result = await client.callTool({name,arguments:args})
    assert.ok(!result.isError,result.content[0].text)
    return result.content[0].text
  }
  assert.match(await call('uebergabe_lesen',{}),/keine Übergabe/)
  assert.match(await call('uebergabe_beleg',{kind:'message',id:88}),/alter Originalbeleg/)
  assert.match(await call('lesen',{denkrunde:13}),/Eigene Fallnotiz/)
  const result = {empfehlung:'Welche Zeit passt?',abwaegung:'Keine Zusage.'}
  assert.match(await call('denkrunde_abschliessen',{denkrunde:13,art:'entscheidung',titel:'Antwort',text:'Welche Zeit passt?',betrifft:['Ben'],ergebnis:result}),/#42/)
  assert.deepEqual(calls.find(c=>c.name==='hallo_denkrunde_abschliessen').body.p_ergebnis,result)
  console.log(channel+' · '+tools.length+' MCP-Werkzeuge im installierten Connector. Briefing, Übergabe, Originalbeleg und Rundenabschluss bestanden.')
} finally {
  await client.close()
  if (server.listening) await new Promise(resolve=>server.close(resolve))
  if (dirname(temp)===resolve(tmpdir()) && basename(temp).startsWith('hallosaurus-sitzungsprobe-')) {
    await rm(temp,{recursive:true,force:true,maxRetries:3,retryDelay:100})
  }
}
