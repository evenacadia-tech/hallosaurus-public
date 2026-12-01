import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'

// The device UI of the Windows build (src/desktop/) against a scripted native side. The
// commands follow src-tauri/src/commands.rs; the real Rust side has its own checks.
function fakeNative() {
  const calls = []
  let attached = null
  let generation = 0
  const folders = {
    b: { folderId: 'f-projekt-b', projekt: 'projekt-b', pfad: 'C:\\Projekte\\projekt-b' },
    a: { folderId: 'f-projekt-a', projekt: 'projekt-a', pfad: 'C:\\Projekte\\projekt-a' },
  }
  class Channel { constructor() { this.onmessage = () => {} } }
  const window = { minimize: async () => {}, toggleMaximize: async () => {}, close: async () => {} }
  globalThis.__TAURI__ = {
    window: { getCurrentWindow: () => window },
    core: {
      Channel,
      async invoke(command, args = {}) {
        const plain = args instanceof Uint8Array ? { raw: new TextDecoder().decode(args) }
          : Object.fromEntries(Object.entries(args).filter(([, v]) => !(v instanceof Channel)))
        calls.push([command, JSON.parse(JSON.stringify(plain))])
        if (command === 'authorize') return { name: 'Anna', demo: false }
        if (command === 'suggestions') return [folders.b, folders.a]
        if (command === 'pick_folder') return new Promise(resolve => { globalThis.__test.cancelFolder = () => resolve(null) })
        if (command === 'check_folder' && globalThis.__test.busy) throw { code: 'seat_busy', meldung: 'Platz belegt.' }
        if (command === 'write' && globalThis.__test.writeFails) throw { code: 'input_busy', meldung: 'Eingabe abgelehnt.' }
        if (command === 'start' && globalThis.__test.failStart) {
          return new Promise((_, reject) => {
            globalThis.__test.rejectStart = () => {
              const error = { code: 'cli', meldung: 'claude.exe fehlt im Suchpfad.' }
              globalThis.__test.status('aus', { hinweis: error.meldung })
              reject(error)
            }
          })
        }
        if (command === 'resize' && globalThis.__test.rejectStart) {
          return new Promise((_, reject) => {
            globalThis.__test.rejectResize = () => reject({ code: 'stale_launch', meldung: 'Diese Terminalsitzung ist nicht mehr aktuell.' })
          })
        }
        if (command === 'attach') {
          attached = { output: args.output, status: args.status, launch: { launchId: 'l' + (generation + 1), generation: ++generation } }
          return attached.launch
        }
        return null
      },
    },
  }
  globalThis.__test = {
    calls,
    output: bytes => attached.output.onmessage(new Uint8Array(bytes).buffer),
    status: (zustand, extra = {}) => attached.status.onmessage({ ...attached.launch, zustand, projekt: 'projekt-b', ...extra }),
    launch: () => attached.launch,
  }
}

test('the device asks for a project, runs the terminal and stops or switches its own Claude', async t => {
  // xterm is imported lazily; pre-bundling it up front avoids a dependency reload mid-test.
  const server = await createServer({ mode: 'desktop', cacheDir: 'node_modules/.vite/desktop-ui', logLevel: 'error',
    optimizeDeps: { include: ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-unicode11'] },
    server: { host: '127.0.0.1', port: 0, hmr: false },
    define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://desktop.example.invalid"', 'import.meta.env.VITE_SUPABASE_ANON': '"fixture"' } })
  await server.listen()
  t.after(() => server.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 410, height: 850 } })
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(fakeNative)
  await page.routeWebSocket(/\/realtime\//, () => {})
  await page.route(/\/rest\/v1\//, route => {
    const method = new URL(route.request().url()).pathname.split('/').at(-1)
    route.fulfill({ json: method === 'hallo_wer' ? [{ name: 'Anna', art: 'mensch' }] : method === 'app_config' ? null : [] })
  })
  const calls = () => page.evaluate(() => __test.calls)
  const named = async name => (await calls()).filter(([command]) => command === name).map(([, args]) => args)
  // With Ben's home menu (phase 4) the app icons sit only there; the home bar leads back first.
  const appOeffnen = async id => {
    if (await page.locator('#nav-home').isVisible()) await page.locator('#nav-home').click()
    await page.locator(id).click()
  }

  // External fonts and a busy machine must not decide the test: wait for the page, not the load event.
  await page.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort())
  await page.goto(server.resolvedUrls.local[0] + '#projekt-a', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.locator('#identity-key').fill('fixture-Anna')
  await page.locator('#identity-form button').click()
  const choice = page.getByRole('dialog', { name: 'Welches Projekt?' })
  await choice.waitFor()
  assert.deepEqual(await named('authorize'), [{ raw: 'fixture-Anna' }])

  // Casing (phase 3): a child of <html> beside the display, dragged as a whole, with only
  // minimize and close. The body is the display, so its fixed
  // overlays such as the project choice stay inside the display.
  const casing = page.locator('html > .geraet-gehaeuse')
  assert.equal(await casing.getAttribute('data-tauri-drag-region'), 'deep')
  assert.deepEqual(await casing.locator('button.desktop-fenster').evaluateAll(buttons =>
    buttons.map(button => button.getAttribute('aria-label'))), ['Fenster minimieren', 'Fenster schließen'])
  const display = await page.locator('body').boundingBox()
  assert.deepEqual(await page.locator('.geraet-projektwahl').boundingBox(), display)
  assert.ok(display.x > 10 && display.y > 20 && display.x + display.width < 400 && display.y + display.height < 820, JSON.stringify(display))
  const chin = await page.locator('.geraet-kinn .geraet-status').boundingBox()
  assert.ok(chin.y > display.y + display.height, 'Der Status sitzt im Kinn unter dem Display.')
  const stopBox = await page.locator('.geraet-gehaeuse .geraet-stopp').boundingBox()
  assert.ok(stopBox.x > display.x + display.width, 'Die Stopptaste sitzt rechts am Gehäuse.')
  // The native window region follows the casing and both side keys, in physical pixels.
  const [shape] = (await named('shape')).slice(-1)
  assert.equal(shape.parts.length, 3, JSON.stringify(shape))
  assert.deepEqual([shape.parts[0].y, shape.parts[0].height, shape.parts[0].radius], [0, 851, 40])
  assert.ok(shape.parts[0].x >= 3 && shape.parts[0].x + shape.parts[0].width <= 407, JSON.stringify(shape.parts[0]))

  const skip = choice.getByRole('button', { name: 'Ohne Claude fortfahren' })
  await skip.focus()
  await page.keyboard.press('Tab')
  assert.equal(await choice.getByRole('button', { name: 'Projektwahl schließen' }).evaluate(node => node === document.activeElement), true)
  await page.keyboard.press('Shift+Tab')
  assert.equal(await skip.evaluate(node => node === document.activeElement), true)

  // A cancelled folder dialog keeps the question open.
  await choice.getByRole('button', { name: 'Ordner auswählen' }).click()
  await page.waitForFunction(() => __test.calls.some(([c]) => c === 'pick_folder'))
  await page.waitForFunction(() => document.querySelector('.geraet-ordner').disabled)
  await page.evaluate(() => __test.cancelFolder())
  await choice.locator('.geraet-ordner:enabled').waitFor()
  assert.equal(await choice.isVisible(), true)
  const focused = locator => locator.evaluate(node => node === document.activeElement)
  await t.test('cancelling the folder picker restores its button', async () => {
    assert.ok(await focused(choice.getByRole('button', { name: 'Ordner auswählen' })))
  })
  await page.evaluate(() => { __test.busy = true })
  await choice.getByRole('button', { name: /Projekt B/ }).click()
  const retry = choice.getByRole('button', { name: 'Erneut' })
  await retry.waitFor()
  await t.test('a busy seat focuses the retry action', async () => assert.ok(await focused(retry)))
  await page.evaluate(() => { __test.busy = false })

  await choice.getByRole('button', { name: /Projekt B/ }).click()
  await choice.waitFor({ state: 'detached' })
  await page.locator('#terminal-view .xterm').waitFor()
  assert.equal(await page.locator('#terminal-view').isVisible(), true)
  const [start] = await named('start')
  assert.equal(start.folderId, 'f-projekt-b')
  assert.ok(start.cols > 20 && start.rows > 5, JSON.stringify(start))
  assert.deepEqual(start.launch, { launchId: 'l1', generation: 1 })
  assert.equal(await page.locator('.kanal.aktiv .kanal-name').textContent(), 'Projekt B')
  assert.equal(await page.locator('#nav-terminal').count(), 1, 'Der Terminal-Einstieg ist angelegt.')

  // UTF-8 split across two blocks, then cumulative confirmation of the parsed bytes.
  await page.evaluate(() => { __test.output([72, 97, 108, 108, 111, 32, 0xc3]); __test.output([0x84, 13, 10]) })
  await page.waitForFunction(() => document.querySelector('#terminal-view .xterm-rows')?.textContent.includes('Hallo Ä'))
  await page.waitForFunction(() => __test.calls.some(([c, a]) => c === 'ack' && a.totalBytes === 10))

  await page.locator('#terminal-view .xterm').click()
  await page.keyboard.type('ab')
  await page.waitForFunction(() => __test.calls.filter(([c]) => c === 'write').length === 2)
  assert.deepEqual((await named('write')).map(args => args.data), ['a', 'b'])
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => __test.calls.some(([command, args]) => command === 'write' && args.data === '\x1b'))
  assert.equal(await page.locator('#terminal-view').isVisible(), true)
  // A rejected keystroke is shown instead of vanishing.
  await page.evaluate(() => { __test.writeFails = true })
  await page.keyboard.type('c')
  await page.getByRole('alert').filter({ hasText: 'Eingabe abgelehnt.' }).waitFor()
  await page.evaluate(() => { __test.writeFails = false })
  await page.keyboard.type('d')
  await page.getByRole('alert').waitFor({ state: 'hidden' })

  // Idle, the stop key is disabled, so a press cannot seem to do nothing.
  const stopKey = page.getByRole('button', { name: 'Claude unterbrechen' })
  const status = page.locator('.geraet-status')
  await page.evaluate(() => __test.status('startet', { hinweis: 'Kanal verbindet …' }))
  assert.equal(await status.textContent(), 'Projekt B · Kanal verbindet …')
  assert.equal(await status.getAttribute('title'), 'Falls Claude nachfragt, im Terminal bestätigen.')
  await page.evaluate(() => __test.status('bereit'))
  assert.equal(await status.textContent(), 'Projekt B · bereit')
  assert.equal(await status.getAttribute('title'), 'Terminal')
  assert.equal(await stopKey.isDisabled(), true)

  await page.evaluate(() => __test.status('arbeitet'))
  assert.equal(await status.textContent(), 'Projekt B · arbeitet')
  assert.equal(await status.getAttribute('data-zustand'), 'arbeitet')
  assert.equal(await stopKey.isEnabled(), true)
  await stopKey.focus()
  assert.equal(await stopKey.evaluate(key => key === document.activeElement), true, 'Die Stopptaste ist per Tastatur erreichbar.')
  await page.evaluate(() => __test.status('wartet'))
  assert.equal(await status.evaluate(node => node.classList.contains('geraet-wartet')), true)
  await page.evaluate(() => __test.status('bereit', { generation: 99 }))
  assert.equal(await status.textContent(), 'Projekt B · Freigabe nötig')

  // Stop works from another app and names the running launch.
  await appOeffnen('#nav-chat')
  await page.getByRole('button', { name: 'Claude unterbrechen' }).click()
  await page.waitForFunction(() => __test.calls.some(([c]) => c === 'stop'))
  assert.deepEqual(await named('stop'), [{ launch: { launchId: 'l1', generation: 1 } }])
  await page.evaluate(() => __test.status('unterbrechung', { hinweis: 'Stopp angefordert' }))
  assert.equal(await status.textContent(), 'Projekt B · Stopp angefordert')
  await page.evaluate(() => __test.status('bereit', { hintergrund: ['npm test'] }))
  assert.equal(await page.locator('.geraet-hintergrund').textContent(), 'Läuft weiter: npm test')

  // A confirmed switch closes the old session before the new one starts.
  await status.click()
  await page.getByRole('button', { name: 'Projekt wechseln' }).click()
  await t.test('a chin click cannot type behind the picker', async () => {
    const before = (await named('write')).length
    await page.mouse.click(chin.x + chin.width / 2, chin.y + chin.height / 2)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
    await page.keyboard.type('x')
    assert.equal((await named('write')).length, before)
    assert.ok(await choice.evaluate(node => node.contains(document.activeElement)))
  })
  await t.test('background navigation keeps keyboard focus in the picker', async () => {
    await choice.getByRole('button', { name: /Projekt B/ }).focus()
    await page.evaluate(async () => {
      const { melden } = await import('/src/lib/geraet.js')
      melden('oeffnen', { app: 'tresor' })
    })
    assert.ok(await choice.evaluate(node => node.contains(document.activeElement)))
  })
  await choice.getByRole('button', { name: /Projekt A/ }).click()
  await choice.getByRole('button', { name: 'Wechseln' }).click()
  await page.waitForFunction(() => __test.calls.filter(([c]) => c === 'start').length === 2)
  const order = (await calls()).map(([command]) => command).filter(command => ['close', 'attach', 'start'].includes(command))
  assert.deepEqual(order, ['attach', 'start', 'close', 'attach', 'start'])
  assert.deepEqual(await named('close'), [{ launch: { launchId: 'l1', generation: 1 } }])
  assert.equal((await named('start'))[1].folderId, 'f-projekt-a')
  assert.equal(await page.locator('.kanal.aktiv .kanal-name').textContent(), 'Projekt A')
  await t.test('the terminal keeps Tab and Escape and exposes a keyboard return to its icon', async () => {
    await page.locator('.xterm textarea').focus()
    await page.keyboard.press('Tab')
    await page.waitForFunction(() => __test.calls.some(([c, a]) => c === 'write' && a.data === '\t'))
    const before = (await named('write')).length
    await page.keyboard.press('Control+Shift+F9')
    assert.ok(await focused(page.locator('#nav-terminal')))
    assert.equal((await named('write')).length, before)
    assert.match(await page.locator('#terminal-view .app-back').getAttribute('aria-label'), /Strg\+Umschalt\+F9/)
  })
  await t.test('a late stale resize preserves the start failure and a new attempt can succeed', async () => {
    await appOeffnen('#nav-terminal')
    await page.evaluate(() => { __test.failStart = true })
    await page.getByRole('button', { name: 'Projekt wechseln' }).click()
    await choice.getByRole('button', { name: /Projekt B/ }).click()
    await choice.getByRole('button', { name: 'Wechseln' }).click()
    await page.waitForFunction(() => !!__test.rejectStart)
    await page.setViewportSize({ width: 510, height: 850 })
    await page.waitForFunction(() => !!__test.rejectResize)
    await page.evaluate(() => {
      __test.rejectResize()
      delete __test.rejectResize
    })
    const alert = page.locator('#terminal-view [role=alert]')
    assert.equal(await alert.isVisible(), false, 'a resize during startup is not a launch error')
    await page.setViewportSize({ width: 450, height: 850 })
    await page.waitForFunction(() => !!__test.rejectResize)
    await page.evaluate(() => __test.rejectStart())
    const message = 'claude.exe fehlt im Suchpfad.'
    await choice.getByText(message, { exact: true }).waitFor()
    await page.evaluate(() => {
      __test.rejectResize()
      delete __test.rejectStart
    })
    assert.equal(await choice.getByRole('status').innerText(), message)
    await choice.getByRole('button', { name: 'Erneut' }).click()
    await page.waitForFunction(() => !!__test.rejectStart)
    assert.equal((await named('start')).at(-1).folderId, 'f-projekt-b')
    await page.evaluate(() => {
      __test.rejectStart()
      delete __test.rejectStart
      __test.failStart = false
    })
    await choice.getByText(message, { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await alert.waitFor()
    assert.equal(await alert.innerText(), message)
    await page.getByRole('button', { name: 'Projekt auswählen' }).click()
    await choice.getByRole('button', { name: /Projekt B/ }).click()
    await page.waitForFunction(() => document.querySelector('.kanal.aktiv .kanal-name').textContent === 'Projekt B')
    assert.equal(await alert.isVisible(), false)
  })
  await page.evaluate(() => localStorage.removeItem('hallosaurus_key'))
  await page.reload()
  await page.locator('#identity-key').fill('123')
  await page.locator('#identity-form button').click()
  await page.locator('#nav-terminal').click()
  await page.getByText('Vorführzugang ohne Claude').waitFor()
  await t.test('the desktop demo focuses the terminal title', async () => {
    assert.ok(await focused(page.locator('#terminal-title')))
  })
  assert.deepEqual(errors, [])
})
