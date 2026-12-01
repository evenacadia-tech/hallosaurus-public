import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { launchBrowser } from './support/browser.mjs'
import { devTalkMigration, editorialApiMigration, eveningReviewMigration } from '../scripts/schema.mjs'

test('standalone pages contain a complete, parseable module and render the selected fonts offline', async t => {
  const root = new URL('../', import.meta.url)
  // Fixture values, so the check runs without a configured Supabase project.
  execFileSync(process.execPath, ['scripts/einzeldatei.mjs'], { cwd: root, env: { ...process.env,
    VITE_SUPABASE_URL: 'https://single-file.example.invalid', VITE_SUPABASE_ANON: 'fixture' } })
  const update = readFileSync(new URL('dist-einzeln/hallosaurus-dev-talk.sql',root),'utf8')
  assert.equal(update,devTalkMigration())
  assert.equal(readFileSync(new URL('dist-einzeln/hallosaurus-deutschlehrer.sql',root),'utf8'),editorialApiMigration())
  assert.equal(readFileSync(new URL('dist-einzeln/hallosaurus-deutschlehrer-abend.sql',root),'utf8'),eveningReviewMigration())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' })
  const tab = await context.newPage()
  const remoteFonts = []
  tab.on('request', req => {
    if (/^https?:/.test(req.url()) && ['font', 'stylesheet'].includes(req.resourceType())) remoteFonts.push(req.url())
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
      await tab.locator('#nav-terminal').press('Enter')
      assert.equal(await tab.evaluate(() => document.activeElement.id), 'terminal-title')
      await tab.keyboard.press('Escape')
      assert.equal(await tab.evaluate(() => document.activeElement.id), 'nav-terminal')
    }
  }
  assert.deepEqual(remoteFonts, [])
})
