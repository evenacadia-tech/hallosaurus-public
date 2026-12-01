import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { SKILLS_EXTENSION_ID, SkillsClient } from '@modelcontextprotocol/client/ext/skills'

const root = fileURLToPath(new URL('../', import.meta.url))
const entry = join(root, 'scripts', 'mcp-skills.mjs')
const canonical = join(root, 'session', 'skills')
const names = ['hallosaurus-ideen', 'hallosaurus-loesung', 'hallosaurus-pruefung']
const resource = name => 'skill://hallosaurus/' + name + '/SKILL.md'

async function openServer(t, project) {
  const client = new Client({ name:'hallosaurus-test', version:'1' }, {
    versionNegotiation:{mode:{pin:'2026-07-28'}}, capabilities:{extensions:{[SKILLS_EXTENSION_ID]:{}}},
  })
  t.after(() => client.close())
  const transport = new StdioClientTransport({
    command:process.execPath, args:project ? [entry,project] : [entry], stderr:'pipe',
  })
  await client.connect(transport)
  return client
}

async function verifyCatalog(client, folder) {
  const info = await client.discover()
  assert.ok(info.supportedVersions.includes('2026-07-28'))
  assert.ok(info.capabilities.extensions[SKILLS_EXTENSION_ID])
  assert.ok(info.capabilities.resources)
  assert.equal(info.capabilities.tools,undefined)
  const catalog = new SkillsClient(client)
  const listing = await catalog.list()
  assert.deepEqual(listing.skills.map(item => item.uri), names.map(resource))
  for (const name of names) {
    const {skill} = await catalog.get(resource(name))
    assert.equal(skill.frontmatter.name,name)
    assert.deepEqual(skill.resources.map(file => file.uri),[skill.uri])
    const file = await catalog.read(skill)
    const original = await readFile(join(folder,name,'SKILL.md'))
    assert.ok(file.verified)
    assert.deepEqual(Buffer.from(file.bytes),original)
  }
}

async function localProject(t) {
  const project = await mkdtemp(join(tmpdir(),'hallosaurus-skills-'))
  t.after(() => rm(project,{recursive:true,force:true,maxRetries:4}))
  const folder = join(project,'.claude','skills')
  await cp(canonical,folder,{recursive:true})
  return { project, folder }
}

test('the canonical catalog is discoverable and each SKILL.md verifies over MCP stdio', async t => {
  await verifyCatalog(await openServer(t),canonical)
})

test('a project publishes just its three named manifests, with their exact installed contents', async t => {
  const {project,folder} = await localProject(t)
  await mkdir(join(folder,'anderer-skill'))
  await writeFile(join(folder,'anderer-skill','SKILL.md'),'---\nname: anderer-skill\ndescription: Anderer Auftrag\n---\n')
  await writeFile(join(folder,names[0],'Notizen.md'),'Zusätzliche Notizen')
  await writeFile(join(project,'Projektstand.md'),'Projektstatus')
  const source = join(folder,names[0],'SKILL.md')
  await writeFile(source,Buffer.concat([await readFile(source),Buffer.from('\nText aus dieser Projektkopie.\n')]))
  const client = await openServer(t,project)
  await verifyCatalog(client,folder)
  await assert.rejects(new SkillsClient(client).get(resource('anderer-skill')))
  for (const uri of [resource('anderer-skill'),'skill://hallosaurus/'+names[0]+'/Notizen.md','skill://hallosaurus/Projektstand.md']) {
    await assert.rejects(client.readResource({uri}))
  }
})

test('a linked manifest or skill folder prevents startup', async t => {
  const {project,folder} = await localProject(t)
  const first = join(folder,names[0]), path = join(first,'SKILL.md')
  const copy = join(project,'Kopie')
  await cp(first,copy,{recursive:true})
  const start = () => spawnSync(process.execPath,[entry,project],{input:'',encoding:'utf8',windowsHide:true,timeout:10_000})
  await rm(path)
  await link(join(copy,'SKILL.md'),path)
  const file = start()
  assert.notEqual(file.status,0)
  assert.equal(file.stdout,'')
  assert.match(file.stderr,/reguläre SKILL.md/)
  await rm(first,{recursive:true})
  await symlink(copy,first,process.platform==='win32'?'junction':'dir')
  const directory = start()
  assert.notEqual(directory.status,0)
  assert.equal(directory.stdout,'')
  assert.match(directory.stderr,/Verknüpfte Skill-Pfade/)
})
