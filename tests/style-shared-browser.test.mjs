import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'
import { sharedStyleMigration } from '../scripts/schema.mjs'

const legacy = { accentHue: 200, accentSat: 62, accentLight: 70, fontSize: 13 }

// Plan, phase 2: a slider move on one device leaves the other untouched; only "Für beide
// übernehmen" with a personal key reaches the other person; the old shared style stays openable.
test('the style stays personal until someone shares it for both', async t => {
  assert.match(sharedStyleMigration(), /hallo_aussehen_uebernehmen/)
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), logLevel: 'error',
    cacheDir: 'node_modules/.vite/style-shared-browser',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://style.example.invalid"', 'import.meta.env.VITE_SUPABASE_ANON': '"fixture"' },
  })
  await server.listen()
  t.after(() => server.close())
  const base = server.resolvedUrls.local[0]
  const browser = await launchBrowser()
  t.after(() => browser.close())

  let shared = null
  let conflict = false
  const writes = []
  async function device(name) {
    const context = await browser.newContext({ viewport: { width: 800, height: 900 }, serviceWorkers: 'block' })
    await context.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort())
    await context.routeWebSocket(/\/realtime\//, () => {})
    await context.route(/\/rest\/v1\//, async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname.split('/').pop()
      if (path === 'app_config') {
        if (request.method() !== 'GET') writes.push([name, request.method(), request.postDataJSON()])
        const rows = [{ key: 'style', value: legacy }]
        if (shared) rows.push({ key: 'stil_beide', value: shared })
        return route.fulfill({ json: request.method() === 'GET' ? rows : [] })
      }
      if (path === 'hallo_wer') return route.fulfill({ json: [{ name, art: 'mensch' }] })
      if (path === 'hallo_aussehen_uebernehmen') {
        const args = request.postDataJSON()
        writes.push([name, 'rpc', args])
        if (conflict) return route.fulfill({ status: 409, json: { code: '40001', message: 'Neuerer Stil von Anna.' } })
        shared = { revision: args.p_revision + 1, von: name, stil: args.p_stil }
        return route.fulfill({ json: shared })
      }
      return route.fulfill({ json: [] })
    })
    t.after(() => context.close())
    return context
  }

  // Ben opens the style editor on his device for the first time.
  const ben = await device('Ben')
  const editor = await ben.newPage()
  await editor.goto(base + 'editor.html')
  await editor.getByRole('button', { name: 'Bisheriger Stil' }).waitFor()
  assert.equal(await editor.evaluate(() => JSON.parse(localStorage.getItem('hallosaurus_style_v2')).accentHue), 200,
    'a device without personal styles starts from the old shared style')

  await editor.locator('#fts-fontSize').evaluate(slider => {
    slider.value = '15'
    slider.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await editor.waitForTimeout(600)
  assert.equal(await editor.evaluate(() => JSON.parse(localStorage.getItem('hallosaurus_style_v2')).fontSize), 15)
  assert.deepEqual(writes, [], 'a slider move writes nothing to the server')

  const deploy = editor.locator('#deploy-btn')
  assert.equal((await deploy.textContent()).trim(), 'Für beide übernehmen')
  await deploy.click()
  await editor.locator('#deploy-status').getByText('Erst im Chat anmelden.').waitFor()
  assert.deepEqual(writes, [])

  await editor.evaluate(() => localStorage.setItem('hallosaurus_key', 'fixture-Ben'))
  await deploy.click()
  await editor.getByRole('button', { name: '✓ Übernommen' }).waitFor()
  assert.equal(writes.length, 1)
  const [, kind, args] = writes[0]
  assert.equal(kind, 'rpc')
  assert.equal(args.p_schluessel, 'fixture-Ben')
  assert.equal(args.p_revision, 0)
  assert.equal(args.p_stil.fontSize, 15)
  assert.equal(await editor.evaluate(() => localStorage.getItem('hallosaurus_stil_beide_revision')), '1')

  // Anna's device adopts the shared style once and keeps his own afterwards.
  const anna = await device('Anna')
  const chat = await anna.newPage()
  await chat.goto(base)
  await chat.evaluate(() => localStorage.setItem('hallosaurus_style_v2', JSON.stringify({ accentHue: 40, fontSize: 12 })))
  await chat.locator('#identity-key').fill('fixture-Anna')
  await chat.locator('#identity-form button').click()
  await chat.locator('#identity-overlay').waitFor({ state: 'hidden' })
  await chat.waitForFunction(() => localStorage.getItem('hallosaurus_stil_beide_revision') === '1')
  assert.equal(await chat.evaluate(() => document.body.style.fontSize), '15px', 'the shared style reaches Anna')

  await chat.evaluate(() => {
    const own = JSON.parse(localStorage.getItem('hallosaurus_style_v2'))
    localStorage.setItem('hallosaurus_style_v2', JSON.stringify({ ...own, fontSize: 14 }))
  })
  await chat.reload()
  await chat.locator('#identity-overlay').waitFor({ state: 'hidden' })
  await chat.waitForTimeout(500)
  assert.equal(await chat.evaluate(() => document.body.style.fontSize), '14px', 'an adopted revision is not applied twice')

  // A request based on an outdated shared style fails visibly and shows the current one.
  conflict = true
  await deploy.click()
  await editor.locator('#deploy-status').getByText('Neuerer Stil von Anna. Gilt jetzt hier.').waitFor()
  assert.equal(writes.filter(([, kind]) => kind !== 'rpc').length, 0, 'nobody wrote the old row')
})
