// Install or update the Hallosaurus connector of one channel in a project folder:
// <Projekt>/werkzeuge/hallosaurus. A missing connector is copied from konnektor/ and gets a
// verbindung.json from .env; then the session tools, skills and the Git push guard follow.
// Identity, hooks and bell stay local to the connector.
import { cp, mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installPushGuard } from '../session/push-guard.mjs'

const source = new URL('../session/',import.meta.url)
const template = new URL('../konnektor/',import.meta.url)
export const CONNECTOR_DIR = ['werkzeuge','hallosaurus']
const skills = ['hallosaurus-ideen','hallosaurus-loesung','hallosaurus-pruefung']
export const sessionFiles = ['dev-talk.mjs','partner.mjs','push-guard.mjs','reading-probe.mjs','cli.mjs','tool-requests.mjs','desktop-reporter.mjs','partner-runner.mjs','partner-owner.mjs','partner-job.ps1']

function extendDevTalk(original) {
  if (original.includes("from './dev-talk/dev-talk.mjs'")) return original
  let code = original
  function replace(before, after) {
    const at = code.indexOf(before)
    if (at < 0 || code.indexOf(before,at+before.length) >= 0) throw new Error('Unbekannte Fassung von kanal.mjs bei ' + before.slice(0,56))
    code = code.slice(0,at) + after + code.slice(at+before.length)
  }
  replace("import { readFileSync }", "import { createDevTalk, resultSchema } from './dev-talk/dev-talk.mjs'\nimport { rpc } from './chat.mjs'\nimport { readFileSync }")
  replace('const mcp = new Server(', `const devTalk = createDevTalk({
  name: zugang?.name, channel: verbindung?.kanal, cwd: join(HIER, '..', '..'),
  rpc: (name, args, options) => rpc(verbindung, name, { ...args, p_kanal: verbindung.kanal, p_schluessel: zugang.schluessel }, options),
  onStop: id => log('Stopp für Partnerarbeit #' + id + ' bestätigt.'),
})
if (zugang) anweisungen += await devTalk.instructions()
const mcp = new Server(`)
  replace('  tools: [', '  tools: [\n    ...devTalk.tools,')
  replace('schema({ denkrunde, ...eintrag },', 'schema({ denkrunde, ...eintrag, ergebnis: resultSchema },')
  replace("    if (name === 'schreiben') {", `    if (devTalk.tools.some(tool => tool.name === name)) {
      return text(JSON.stringify(await devTalk.call(name, args), null, 2))
    }
    if (name === 'schreiben') {`)
  replace('return text(fadenMitAufgabe(d, await fadenLesen(verbindung, key, args.denkrunde)))',
    'return text(fadenMitAufgabe(d, await fadenLesen(verbindung, key, args.denkrunde)) + await devTalk.briefing(args.denkrunde))')
  replace(': await denkrundeAbschliessen(verbindung, key, args)', ': args.ergebnis ? await devTalk.closeRound(args) : await denkrundeAbschliessen(verbindung, key, args)')
  return code
}

function extendToolRelay(original) {
  const code = extendDevTalk(original)
  if (code.includes("from './dev-talk/tool-requests.mjs'")) return code
  const changes = [
    ['import { createDevTalk, resultSchema }', "import { createToolRelay } from './dev-talk/tool-requests.mjs'\nimport { createDevTalk, resultSchema }"],
    ['const devTalk = createDevTalk({', `const relay = createToolRelay({
  enabled: process.env.HALLOSAURUS_WERKZEUGFREIGABEN === '1' && Boolean(zugang) && kanalSitzung(),
  rpc: (name, args, options) => rpc(verbindung, name, { ...args, p_kanal: verbindung.kanal, p_schluessel: zugang.schluessel }, options),
})
const devTalk = createDevTalk({`],
    ["experimental: { 'claude/channel': {} }", "experimental: { 'claude/channel': {}, ...relay.capabilities }"],
    ['await mcp.connect(new StdioServerTransport())', 'await relay.attach(mcp)\nawait mcp.connect(new StdioServerTransport())'],
  ]
  let updated = code
  for (const [before, after] of changes) {
    if (updated.split(before).length !== 2) throw new Error('Unbekannte Fassung von kanal.mjs bei ' + before)
    updated = updated.replace(before, after)
  }
  return updated
}

function extendDesktopReporter(original) {
  let code = extendToolRelay(original)
  const managed = "(!desktopApi || await desktopApi.acceptsChannel(desktopContext)) && kanalSitzung()"
  if (code.includes("import('./dev-talk/desktop-reporter.mjs')")) {
    if (code.includes(managed)) return code
    const previous = "(desktopApi ? await desktopApi.acceptsChannel(desktopContext) : kanalSitzung())"
    if (code.split(previous).length !== 2) throw new Error('Unbekannte Desktop-Prüfung in kanal.mjs')
    return code.replace(previous, managed)
  }
  const changes = [
    ["await relay.attach(mcp)", `const desktopApi = process.env.HALLO_TOKEN && process.env.HALLO_PORT && process.env.HALLO_LAUNCH_ID
  ? await import('./dev-talk/desktop-reporter.mjs') : null
await relay.attach(mcp)`],
    ["if (zugang && kanalSitzung()) zustellungStarten()", `const desktopContext = desktopApi && { projekt: verbindung?.kanal, folder: join(HIER, '..', '..'), sitzung: 'kanal-' + process.ppid }
if (zugang && ${managed}) zustellungStarten()`],
    ["  const platzHalten = async () => { antworte = await antwortenUebernehmen(ich, 'kanal') }", `  let pendingClaim
  const desktop = desktopApi?.createDesktopReporter({ ...desktopContext,
    release: async () => { await pendingClaim; antwortenFreigeben(ich); antworte = false },
  })
  const platzHalten = async () => {
    if (desktop?.closing) return
    pendingClaim = antwortenUebernehmen(ich, 'kanal')
    antworte = await pendingClaim
    desktop?.seat(antworte)
  }`],
    ["  const abholen = () => {", `  const abruf = desktop ? async () => {
    if (desktop.closing) return
    try { await abholenJetzt(); desktop.fetched(true) }
    catch (error) { desktop.fetched(false); throw error }
  } : abholenJetzt
  const abholen = () => {`],
    [".then(platzHalten).then(abholenJetzt)", ".then(platzHalten).then(abruf)"],
    [".subscribe(status => {", ".subscribe(status => {\n      desktop?.subscribed(status === 'SUBSCRIBED')"],
  ]
  for (const [before, after] of changes) {
    if (code.split(before).length !== 2) throw new Error('Unbekannte Fassung von kanal.mjs bei ' + before)
    code = code.replace(before, after)
  }
  return code
}

export function extendConnector(original) {
  let code = extendDesktopReporter(original)
  const stopLog = "onStop: id => log('Stopp für Partnerarbeit #' + id + "
  for (const ending of ["' bestätigt.'", "' angefordert.'"]) {
    code = code.replace(stopLog+ending, stopLog+"(desktopApi ? ' angefordert.' : ' bestätigt.')")
  }
  if (code.includes('partnerControl: desktopApi?.createPartnerControl')) return code
  const api = code.match(/^const desktopApi = [^\n]+\n  \? await import\('[^']+desktop-reporter\.mjs'\) : null$/m)?.[0]
  const context = code.match(/^const desktopContext = desktopApi && [^\n]+$/m)?.[0]
  const anchor = 'const devTalk = createDevTalk({'
  if (!api || !context || code.split(anchor).length !== 2) throw new Error('Unbekannte Partneranbindung in kanal.mjs')
  code = code.replace(api+'\n','').replace(context+'\n','')
  return code.replace(anchor, () => api+'\n'+context+'\n'+anchor+'\n  partnerControl: desktopApi?.createPartnerControl(desktopContext),')
}

function extendChat(original) {
  let code = original
  const command = "'Get-CimInstance Win32_Process"
  const utf8 = "'[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process"
  if (!code.includes(utf8)) {
    if (code.split(command).length !== 2) throw new Error('Unbekannte Prozesslistenprüfung in chat.mjs')
    code = code.replace(command, () => utf8)
  }
  const live = "!(jetzt - Number(a.lebenszeichen) < ANTWORTENDER_STILL_MS)) return null\n"
  const check = `  const pid = a.art === 'kanal' && /^kanal-([1-9]\\d*)$/.exec(a.sitzung)
  if (pid && Number(pid[1]) <= 0x7fffffff) {
    try { process.kill(Number(pid[1]), 0) }
    catch (error) { if (error.code === 'ESRCH') return null }
  }
`
  if (!code.includes(check)) {
    if (code.split(live).length !== 2) throw new Error('Unbekannte Antwortplatzprüfung in chat.mjs')
    code = code.replace(live, () => live + check)
  }
  return code
}

async function updateFile(path, original, updated) {
  if (original.replaceAll('\r\n','\n') === updated) return
  const tmp = path + '.' + process.pid + '.tmp'
  await writeFile(tmp, original.includes('\r\n') ? updated.replaceAll('\n','\r\n') : updated)
  await rename(tmp,path)
}

// A new connector speaks to the server named in .env (VITE_SUPABASE_URL, VITE_SUPABASE_ANON).
async function createConnector(connector, channel) {
  try { process.loadEnvFile(fileURLToPath(new URL('../.env',import.meta.url))) } catch { /* values may come from the environment */ }
  const url = process.env.VITE_SUPABASE_URL, key = process.env.VITE_SUPABASE_ANON
  if (!url || !key) throw new Error('VITE_SUPABASE_URL und VITE_SUPABASE_ANON fehlen (.env im Hallosaurus-Ordner).')
  await cp(template,connector,{recursive:true,filter:path => !/[\\/]node_modules([\\/]|$)/.test(path)})
  await writeFile(join(connector,'verbindung.json'),JSON.stringify({url,oeffentlicher_schluessel:key,kanal:channel},null,2)+'\n')
}

export async function installSession(project, channel) {
  if (!/^[a-z0-9-]+$/.test(channel || '')) throw new Error('Kanal: Kennung aus hallo_kanaele(), etwa projekt-a.')
  const connector = join(resolve(project),...CONNECTOR_DIR)
  if (!existsSync(join(connector,'kanal.mjs'))) await createConnector(connector,channel)
  const configured = JSON.parse(await readFile(join(connector,'verbindung.json'),'utf8')).kanal
  if (configured !== channel) throw new Error('Der Konnektor in ' + connector + ' gehört zum Kanal ' + configured + '.')
  const entry = join(connector,'kanal.mjs')
  const original = await readFile(entry,'utf8')
  const updated = extendConnector(original.replaceAll('\r\n','\n'))
  const chat = join(connector,'chat.mjs')
  const originalChat = await readFile(chat,'utf8')
  const updatedChat = extendChat(originalChat.replaceAll('\r\n','\n'))
  const dest = join(connector,'dev-talk')
  await mkdir(dest,{recursive:true})
  for (const name of sessionFiles) await cp(new URL(name,source),join(dest,name))
  for (const name of skills) {
    const folder = join(resolve(project),'.claude','skills',name)
    await mkdir(folder,{recursive:true})
    await cp(new URL('skills/' + name + '/SKILL.md',source),join(folder,'SKILL.md'))
  }
  await updateFile(chat,originalChat,updatedChat)
  await updateFile(entry,original,updated)
  await installPushGuard(resolve(project),pathToFileURL(join(connector,'chat.mjs')))
  return entry
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [channel, project] = process.argv.slice(2)
  if (!project) throw new Error('Aufruf: node scripts/install-session.mjs <Kanal> <Projektordner>')
  console.log(await installSession(project,channel))
}
