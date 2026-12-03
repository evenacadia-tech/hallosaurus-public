import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { launchBrowser } from './support/browser.mjs'
import {
  devTalkMigration, editorialApiMigration, eveningReviewMigration, sharedStyleMigration,
  callMigration, questionsMigration, chatComfortMigration,
} from '../scripts/schema.mjs'

// Voice calls belong to the Windows app and the dev browser only (docs/anrufe.md 7a). The SQL update for the server names hallo_gespraech_ on purpose, so only the pages are checked.
const voiceCode = /hallo_gespraech_|gespraech-token|livekit/i

test('standalone pages contain a complete, parseable module and render the selected fonts offline', async t => {
  const root = new URL('../', import.meta.url)
  // Fixture values, so the check runs without a configured Supabase project.
  execFileSync(process.execPath, ['scripts/einzeldatei.mjs'], { cwd: root, env: { ...process.env,
    VITE_SUPABASE_URL: 'https://single-file.example.invalid', VITE_SUPABASE_ANON: 'fixture' } })
  const update = readFileSync(new URL('dist-einzeln/hallosaurus-dev-talk.sql',root),'utf8')
  assert.equal(update,devTalkMigration())
  assert.equal(readFileSync(new URL('dist-einzeln/hallosaurus-deutschlehrer.sql',root),'utf8'),editorialApiMigration())
  assert.equal(readFileSync(new URL('dist-einzeln/hallosaurus-deutschlehrer-abend.sql',root),'utf8'),eveningReviewMigration())
  assert.equal(readFileSync(new URL('dist-einzeln/hallosaurus-stil-beide.sql',root),'utf8'),sharedStyleMigration())
  const calls = readFileSync(new URL('dist-einzeln/hallosaurus-gespraeche.sql',root),'utf8')
  assert.equal(calls,callMigration())
  assert.match(calls,/create or replace function public\.hallo_gespraech_anrufen\(/)
  assert.equal(readFileSync(new URL('dist-einzeln/hallosaurus-fragen.sql',root),'utf8'),questionsMigration())
  assert.equal(readFileSync(new URL('dist-einzeln/hallosaurus-chat-komfort.sql',root),'utf8'),chatComfortMigration())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' })
  const tab = await context.newPage()
  const remoteFonts = []
  const voiceRequests = []
  tab.on('request', req => {
    if (/^https?:/.test(req.url()) && ['font', 'stylesheet'].includes(req.resourceType())) remoteFonts.push(req.url())
    if (voiceCode.test(req.url())) voiceRequests.push(req.url())
  })
  const loaded = family => tab.evaluate(async family => {
    await document.fonts.ready
    return [...document.fonts].some(face => face.family === family && face.status === 'loaded')
  }, family)
  for (const page of ['hallosaurus', 'hallosaurus-editor']) {
    const html = readFileSync(new URL(`dist-einzeln/${page}.html`, root), 'utf8')
    const modules = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)]
    assert.equal(modules.length, 1, page)
    // The terminal belongs to the Windows build only (src/desktop.js, mode 'desktop').
    assert.equal(html.includes('xterm-helper-textarea'), false, `${page} contains xterm.js`)
    assert.equal(voiceCode.exec(html)?.[0], undefined, `${page} contains voice call code`)
    const parsed = spawnSync(process.execPath, ['--input-type=module', '--check'], {
      input: modules[0][1], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    })
    assert.equal(parsed.status, 0, `${page} contains invalid JavaScript`)
    assert.match(html, /rel="license" href="data:text\/plain;base64,/)
    await tab.goto(new URL(`dist-einzeln/${page}.html`, root).href)
    const isEditor = page === 'hallosaurus-editor'
    await tab.locator(isEditor ? '.editor-sample' : '#identity-title').waitFor()
    assert.equal(await loaded('Figtree'), true)
    assert.equal(await loaded('Poppins'), false, 'unused faces stay unloaded')
    if (isEditor) {
      assert.equal(await loaded('Inter'), true)
      await tab.locator('#fine-tune-toggle').click()
      await tab.getByRole('button', { name: 'Poppins', exact: true }).click()
      assert.equal(await loaded('Poppins'), true)
    } else {
      await tab.locator('#identity-key').fill('123')
      await tab.locator('#identity-form button').click()
      const callHint = tab.getByRole('dialog', { name: 'Sprachgespräche' })
      await tab.locator('#home-call-btn').press('Enter')
      assert.equal(await callHint.locator('p').textContent(), 'Sprachgespräche laufen in der Windows-App')
      await tab.keyboard.press('Escape')
      await tab.locator('#nav-chat').press('Enter')
      await tab.locator('#chat-call-btn').press('Enter')
      await callHint.waitFor()
      await tab.keyboard.press('Escape')
      await tab.keyboard.press('Escape')
      await tab.locator('#nav-terminal').press('Enter')
      assert.equal(await tab.evaluate(() => document.activeElement.id), 'terminal-title')
      await tab.keyboard.press('Escape')
      assert.equal(await tab.evaluate(() => document.activeElement.id), 'nav-terminal')
    }
  }
  assert.deepEqual(remoteFonts, [])
  // Demo mode (key 123) neither loads the voice module nor calls a call RPC.
  assert.deepEqual(voiceRequests, [])
})

// A string check misses a bundled src/anruf/ module
// that names no RPC and no LiveKit. These builds use the options of scripts/einzeldatei.mjs and
// list the bundled modules themselves. The demo mode (key 123) runs from the same bundle.
const VOICE_MODULES = {
  'src/anruf/': /[\/]src[\/]anruf[\/]/,
  // The device's call and Codex modules (stage 1 and 2).
  'src/desktop/sprache.js': /[\/]src[\/]desktop[\/](sprache|codex|codex-medien|raum)\.js$/,
  'livekit-client': /[\/]node_modules[\/]livekit-client[\/]/,
}
const voiceModule = id => Object.values(VOICE_MODULES).some(muster => muster.test(id))

async function modules(page, options = {}) {
  const { build } = await import('vite')
  const { fileURLToPath } = await import('node:url')
  const { join } = await import('node:path')
  const root = fileURLToPath(new URL('../', import.meta.url))
  const ids = []
  await build({
    root, configFile: false, base: './', logLevel: 'silent', ...options,
    build: {
      write: false, emptyOutDir: false, copyPublicDir: false, cssCodeSplit: false, modulePreload: false,
      rollupOptions: { input: join(root, page), output: options.mode ? {} : { inlineDynamicImports: true } },
    },
    plugins: [{ name: 'module-list', generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) if (chunk.type === 'chunk') ids.push(...chunk.moduleIds)
    } }],
  })
  return ids
}

test('the standalone bundles contain no module from src/anruf/ or src/desktop/sprache.js', async () => {
  for (const [page, entry] of [['index.html', /[\/]src[\/]main\.js$/], ['editor.html', /[\/]src[\/]editor\.js$/]]) {
    const ids = await modules(page)
    assert.ok(ids.some(id => entry.test(id)), `${page}: the module list is real`)
    assert.deepEqual(ids.filter(voiceModule), [], page)
  }
  // Control: the Windows build (mode 'desktop') does bundle each of the device's call and Codex
  // modules, so the check above would see them.
  const desktop = await modules('index.html', { mode: 'desktop' })
  for (const modul of ['sprache', 'codex', 'codex-medien', 'raum']) {
    assert.ok(desktop.some(id => id.endsWith(`/src/desktop/${modul}.js`) && voiceModule(id)), `desktop build carries ${modul}.js`)
  }
})

// The counter case for part B: the adapter alone proves nothing about
// src/anruf/ and LiveKit, so the Windows build has to carry each of them. The dev browser loads
// src/anruf/ in tests/anruf-abnahme-browser.test.mjs. Both need part B's call view; in this
// repository it is there, so a skip here means something is broken.
const teilB = existsSync(new URL('../src/anruf/ansicht.js', import.meta.url))
test('the Windows build carries the call module of part B and LiveKit', { skip: teilB ? false : 'Teil B (src/anruf/ansicht.js) fehlt in diesem Branch' }, async () => {
  const desktop = await modules('index.html', { mode: 'desktop' })
  for (const [name, muster] of Object.entries(VOICE_MODULES)) assert.ok(desktop.some(id => muster.test(id)), `desktop build carries ${name}`)
})
