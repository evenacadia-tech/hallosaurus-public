import { lstat, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { memorySkillFiles, SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node'

const names = ['hallosaurus-ideen', 'hallosaurus-loesung', 'hallosaurus-pruefung']
const [project, ...extra] = process.argv.slice(2)
if (extra.length || project === '--help') {
  console.error('Aufruf: node scripts/mcp-skills.mjs [Projektordner]')
  process.exit(extra.length ? 1 : 0)
}

async function readCatalog() {
  const base = await realpath(project ?? fileURLToPath(new URL('../', import.meta.url)))
  const root = join(base, project ? '.claude' : 'session', 'skills')
  const disk = nodeSkillFiles(root)
  const files = {}
  for (const name of names) {
    const path = join(root, name, 'SKILL.md')
    // The filesystem adapter guards its final component. Also exclude directory links,
    // Windows junctions and hard links before publishing any bytes from the project.
    if (relative(path, await realpath(path)) !== '') throw new Error('Verknüpfte Skill-Pfade sind nicht zulässig: ' + name)
    const before = await lstat(path, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n) throw new Error('Eine reguläre SKILL.md wird benötigt: ' + name)
    const key = name + '/SKILL.md'
    const bytes = await disk.read(key)
    const after = await lstat(path, { bigint: true })
    if (relative(path, await realpath(path)) !== '' || before.dev !== after.dev || before.ino !== after.ino ||
        before.ctimeNs !== after.ctimeNs || BigInt(bytes.length) !== after.size) {
      throw new Error('Die Skill-Datei hat sich beim Lesen geändert: ' + name)
    }
    files[key] = bytes
  }
  // All protocol methods, including resources/read, operate on these three files in memory.
  const catalog = await SkillsExtension.load(memorySkillFiles(files), { strict: true, prefix: 'hallosaurus' })
  if (catalog.entries.length !== names.length || names.some(name =>
    !catalog.entries.some(entry => entry.frontmatter.name === name && entry.uri === 'skill://hallosaurus/' + name + '/SKILL.md'))) {
    throw new Error('Jede SKILL.md muss den Namen ihres Hallosaurus-Ordners tragen.')
  }
  return catalog
}

const catalog = await readCatalog()
serveStdio(() => {
  const server = new McpServer({ name: 'hallosaurus-skills', version: '2.0.0' })
  catalog.attach(server)
  return server
})
