import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const installer = fileURLToPath(new URL('./install-session.mjs', import.meta.url))
const marker = 'Hallosaurus-\u201e[Grüße]'
const options = { encoding: 'utf8', windowsHide: true, timeout: 15_000 }
const cases = ['projekt-a', 'projekt-b'].map(channel => ({ channel, server: 'hallosaurus-' + channel }))

for (const { channel, server } of cases) {
  test(`${channel}: the installed connector reads U+201E in a Windows process command line`, {
    skip: process.platform !== 'win32',
  }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'hallosaurus-codepage-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const fixture = join(root, 'werkzeuge', 'hallosaurus')
    await mkdir(fixture, { recursive: true })
    const source = new URL('../konnektor/', import.meta.url)
    await copyFile(new URL('kanal.mjs', source), join(fixture, 'kanal.mjs'))
    const file = join(fixture, 'chat.mjs')
    const original = await readFile(new URL('chat.mjs', source), 'utf8')
    // Exercise the migration even though the template already carries the update.
    const legacyCommand = "'Get-CimInstance Win32_Process"
    const utf8Command = "'[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process"
    await writeFile(file, original.replace(utf8Command, legacyCommand))
    await writeFile(join(fixture, 'verbindung.json'), JSON.stringify({ kanal: channel }))
    execFileSync('git', ['init', '-q', root], options)
    const install = () => execFileSync(process.execPath, [installer, channel, root], options)
    install()
    const installed = await readFile(file, 'utf8')
    assert.ok(installed.includes(utf8Command), 'The installed process reader requests UTF-8')
    install()
    assert.equal(await readFile(file, 'utf8'), installed, 'Reinstalling preserves the process reader')

    // Export the private reader in the scratch copy only. Never print the process list.
    const reader = join(fixture, 'reader.mjs')
    await writeFile(reader, installed + '\nexport { prozesse }\n')
    const { prozesse, kanalSitzung } = await import(pathToFileURL(reader).href)
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()', '--', marker,
      '--dangerously-load-development-channels', 'server:' + server], { stdio: ['pipe','ignore','ignore'], windowsHide: true })
    const finished = once(child, 'exit')
    try {
      await once(child, 'spawn')
      const processes = prozesse()
      assert.ok(processes?.get(child.pid)?.zeile.includes(marker), 'The PID retains the exact Unicode marker')
      assert.equal(kanalSitzung(undefined, child.pid), true, 'Channel detection reads its own Windows process snapshot')
    } finally {
      child.stdin.end()
      await finished
    }
  })
}
