import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import { fulfillEmptyDesktopRpc, launchBrowser } from './support/browser.mjs'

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
  const window = { minimize: async () => {}, toggleMaximize: async () => {}, close: async () => {},
    isVisible: async () => true, isMinimized: async () => false, isFocused: async () => true }
  const listeners = {}
  globalThis.__TAURI__ = {
    window: { getCurrentWindow: () => window },
    event: { listen: async (name, handler) => { listeners[name] = handler; return () => {} } },
    core: {
      Channel,
      async invoke(command, args = {}) {
        const plain = args instanceof Uint8Array ? { raw: new TextDecoder().decode(args) }
          : Object.fromEntries(Object.entries(args).filter(([, v]) => !(v instanceof Channel)))
        calls.push([command, JSON.parse(JSON.stringify(plain))])
        if (command === 'authorize' && globalThis.__test.authorizeFehler > 0) {
          globalThis.__test.authorizeFehler--
          throw { code: 'netz', meldung: 'Keine Verbindung zum Server.' }
        }
        if (command === 'authorize') {
          if (globalThis.__test.holdAuthorize) await new Promise(resolve => { globalThis.__test.finishAuthorize = resolve })
          return { name: 'Anna', demo: false }
        }
        if (command === 'autostart_lesen') return false
        if (command === 'autostart_setzen') return args.an
        if (command === 'suggestions') {
          const suggestions = [folders.b, folders.a]
          if (globalThis.__test.holdSuggestions) await new Promise(resolve => { globalThis.__test.finishSuggestions = resolve })
          return suggestions
        }
        if (command === 'pick_folder') return new Promise(resolve => { globalThis.__test.cancelFolder = () => resolve(null) })
        if (command === 'check_folder' && globalThis.__test.busy) throw { code: 'seat_busy', meldung: 'Platz belegt.' }
        if (command === 'check_folder' && globalThis.__test.holdCheck) {
          await new Promise(resolve => { globalThis.__test.finishCheck = resolve })
        }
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
    listeners,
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
  // Part B registers its teardown before the device has finished signing in.
  await page.addInitScript(() => window.addEventListener('pagehide', () => globalThis.__test?.disposeCall?.()))
  await page.routeWebSocket(/\/realtime\//, () => {})
  await page.route(/\/rest\/v1\//, fulfillEmptyDesktopRpc)
  const calls = () => page.evaluate(() => __test.calls)
  const named = async name => (await calls()).filter(([command]) => command === name).map(([, args]) => args)
  // With the home menu the app icons sit only there; the home bar leads back first.
  const appOeffnen = async id => {
    if (await page.locator('#nav-home').isVisible()) await page.locator('#nav-home').click()
    await page.locator(id).click()
  }
  const holdDeviceModule = async () => {
    let release
    const signedIn = new Promise(resolve => { release = resolve })
    await page.route(/\/src\/desktop\/index\.js(?:\?|$)/, async route => {
      await signedIn
      await route.continue()
    }, { times: 1 })
    return release
  }

  // External fonts and a busy machine must not decide the test: wait for the page, not the load event.
  await page.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort())
  const releaseFirstDevice = await holdDeviceModule()
  try {
    await page.goto(server.resolvedUrls.local[0] + '#projekt-a', { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.evaluate(() => { __test.holdAuthorize = true; __test.holdSuggestions = true })
    await page.locator('#identity-key').fill('fixture-Anna')
    await page.locator('#identity-form button').click()
    await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  } finally { releaseFirstDevice() }
  const choice = page.getByRole('dialog', { name: 'Welches Projekt?' })
  const twoFrames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await t.test('a personal sign-in replay leaves the project button visible before device authorization', async () => {
    await page.waitForFunction(() => __test.finishAuthorize)
    await appOeffnen('#nav-terminal')
    await page.getByRole('button', { name: 'Projekt auswählen' }).waitFor()
    assert.equal(await page.locator('.geraet-terminal-ort').textContent(), 'Kein Projekt aktiv')
    await page.locator('#nav-home').click()
  })
  await t.test('device sign-in waits for the first call report and leaves an accepted call in control', async () => {
    await page.waitForFunction(() => __test.finishAuthorize)
    await page.evaluate(() => {
      __test.holdAuthorize = false
      __test.finishAuthorize()
    })
    await twoFrames()
    assert.equal(await choice.count(), 0, 'sign-in alone gives no call state')
    await page.evaluate(async () => {
      const { melden } = await import('/src/lib/geraet.js')
      const call = { id: 11, kanal: 'projekt-a', partner: 'Ben', richtung: 'eingehend' }
      const view = document.createElement('section')
      view.id = 'fixture-call-view'
      view.style.cssText = 'position:fixed;top:24px;left:24px;z-index:10'
      view.innerHTML = '<button aria-pressed="false">Mikrofon</button><button>Auflegen</button>'
      const [mic, hangUp] = view.querySelectorAll('button')
      mic.addEventListener('click', () => mic.setAttribute('aria-pressed', 'true'))
      hangUp.addEventListener('click', () => { hangUp.disabled = true; melden('anruf', null) })
      document.body.append(view)
      melden('anruf', { ...call, status: 'klingelt' })
      melden('app', { app: 'anruf' })
      melden('anruf', { ...call, status: 'laeuft' })
      mic.focus()
    })
    const view = page.locator('#fixture-call-view')
    try {
      await twoFrames()
      assert.equal(await choice.count(), 0)
      const mic = view.getByRole('button', { name: 'Mikrofon' })
      assert.equal(await mic.evaluate(node => document.activeElement === node), true)
      await page.keyboard.press('Enter')
      assert.equal(await mic.getAttribute('aria-pressed'), 'true')
      const hangUp = view.getByRole('button', { name: 'Auflegen' })
      await hangUp.focus()
      await page.keyboard.press('Enter')
      assert.equal(await hangUp.isDisabled(), true)
      await twoFrames()
      assert.equal(await choice.count(), 0, 'hang-up alone must not cover the still open call view')
    } finally { await view.evaluate(node => node.remove()) }
  })
  await t.test('a project picker requested by sign-in waits for the already open dialog', async () => {
    await page.evaluate(async () => {
      const { melden } = await import('/src/lib/geraet.js')
      const dialog = document.createElement('dialog')
      dialog.id = 'fixture-before-project'
      dialog.innerHTML = '<button autofocus>Offener Dialog</button>'
      document.body.append(dialog)
      dialog.showModal()
      melden('anruf', null)
      melden('app', { app: document.body.dataset.app })
    })
    const dialog = page.locator('#fixture-before-project')
    try {
      await twoFrames()
      assert.equal(await page.locator('.geraet-projektwahl').count(), 0)
      await page.keyboard.press('Escape')
      await choice.waitFor()
    } finally { await dialog.evaluate(node => node.remove()) }
  })
  await choice.waitFor()
  assert.deepEqual(await named('authorize'), [{ raw: 'fixture-Anna' }])

  const annehmen = async () => {
    await page.evaluate(async () => {
      const { melden } = await import('/src/lib/geraet.js')
      const call = { id: 21, kanal: 'projekt-a', partner: 'Ben', richtung: 'eingehend' }
      const banner = document.createElement('button')
      banner.id = 'fixture-anruf-banner'
      banner.textContent = 'Annehmen'
      document.body.append(banner)
      // With part B in the build, its call view (index.html, #anruf-view) already owns #anruf-title. A second
      // heading with that id would leave getElementById on B's hidden one. Without B, stand in for that view
      // as index.html has it: hidden, its heading not yet focusable. The stand-in stays in the page flow
      // (no .view), because without B nothing would hide it again when another app opens.
      let callView = document.getElementById('anruf-view')
      if (!callView) {
        callView = document.createElement('section')
        callView.id = 'fixture-accepted-call'
        callView.hidden = true
        callView.innerHTML = '<h1 id="anruf-title">Anruf</h1><button>Auflegen</button>'
        document.querySelector('.main').append(callView)
      }
      banner.addEventListener('click', () => {
        // Part B's real banner first clicks the chooser's close button, then opens the call.
        document.querySelector('.geraet-frage-schliessen')?.click()
        // Opening it works like showView('anruf') in main.js: show the view, make its heading focusable, focus it.
        callView.hidden = false
        callView.classList.remove('hidden')
        const title = document.getElementById('anruf-title')
        title.tabIndex = -1
        title.focus({ preventScroll: true })
        banner.remove()
        melden('app', { app: 'anruf' })
        melden('anruf', { ...call, status: 'laeuft' })
      }, { once: true })
      melden('anruf', { ...call, status: 'klingelt' })
      banner.focus()
    })
    await page.keyboard.press('Enter')
  }
  const anrufVerlassen = () => page.evaluate(async () => {
    const { melden } = await import('/src/lib/geraet.js')
    melden('anruf', null)
    melden('app', { app: document.body.dataset.app })
    document.getElementById('fixture-accepted-call')?.remove()
    document.getElementById('anruf-view')?.classList.add('hidden')
  })

  await t.test('answering releases a busy project picker and ignores its late suggestions', async () => {
    await page.waitForFunction(() => __test.finishSuggestions)
    await page.evaluate(() => {
      __test.oldSuggestions = __test.finishSuggestions
      delete __test.finishSuggestions
    })
    await annehmen()
    assert.equal(await choice.count(), 0, 'the picker leaves before its IPC answers')
    await page.evaluate(() => __test.oldSuggestions())
    await twoFrames()
    assert.equal(await choice.count(), 0)
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'anruf-title')
    await anrufVerlassen()
    await choice.waitFor()
  })

  await t.test('a native dialog keeps Tab, Shift+Tab and Escape above a busy project picker', async () => {
    await page.evaluate(() => {
      const dialog = document.createElement('dialog')
      dialog.id = 'fixture-native-dialog'
      dialog.innerHTML = '<button autofocus>Erster</button><button>Zweiter</button>'
      document.body.append(dialog)
      dialog.showModal()
    })
    const dialog = page.locator('#fixture-native-dialog')
    try {
      const focus = name => dialog.getByRole('button', { name }).evaluate(node => document.activeElement === node)
      assert.equal(await focus('Erster'), true)
      await page.keyboard.press('Tab')
      assert.equal(await focus('Zweiter'), true)
      await page.keyboard.press('Shift+Tab')
      assert.equal(await focus('Erster'), true)
      await page.keyboard.press('Escape')
      assert.equal(await dialog.isHidden(), true)
      assert.equal(await choice.isVisible(), true)
    } finally { await dialog.evaluate(node => node.remove()) }
  })
  await t.test('suggestions do not take focus from an incoming call action', async () => {
    await page.waitForFunction(() => __test.finishSuggestions)
    await page.evaluate(() => {
      const accept = document.createElement('button')
      accept.id = 'fixture-accept-call'
      accept.textContent = 'Annehmen'
      // Some part B builds temporarily put the call banner inside the project overlay.
      document.querySelector('.geraet-projektwahl').prepend(accept)
      accept.focus()
      __test.holdSuggestions = false
      __test.finishSuggestions()
    })
    const accept = page.locator('#fixture-accept-call')
    try {
      await choice.getByRole('button', { name: /Projekt B/ }).waitFor()
      assert.equal(await accept.evaluate(node => document.activeElement === node), true)
    } finally { await accept.evaluate(node => node.remove()) }
  })
  await t.test('answering with an enabled close button resumes the automatic project picker after the call', async () => {
    await annehmen()
    assert.equal(await choice.count(), 0)
    await anrufVerlassen()
    await choice.getByRole('button', { name: /Projekt B/ }).waitFor()
  })
  await t.test('answering cancels a held folder check without starting the selected project', async () => {
    await page.evaluate(() => { __test.holdCheck = true })
    await choice.getByRole('button', { name: /Projekt B/ }).click()
    await page.waitForFunction(() => __test.finishCheck)
    await annehmen()
    assert.equal(await choice.count(), 0)
    await page.evaluate(() => {
      __test.holdCheck = false
      __test.finishCheck()
      delete __test.finishCheck
    })
    await twoFrames()
    assert.deepEqual(await named('start'), [])
    await anrufVerlassen()
    await choice.getByRole('button', { name: /Projekt B/ }).waitFor()
  })
  await t.test('an explicit project request can take over while the last call status is still open', async () => {
    await annehmen()
    assert.equal(await choice.count(), 0)
    await page.locator('.geraet-status').click()
    await page.getByRole('button', { name: 'Projekt auswählen' }).click()
    await choice.getByRole('button', { name: /Projekt B/ }).waitFor()
    await anrufVerlassen()
    await page.evaluate(async () => {
      const { melden } = await import('/src/lib/geraet.js')
      melden('oeffnen', { app: 'chat' })
    })
  })

  // Casing: a child of <html> beside the display, dragged as a whole, with only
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

  await t.test('a checked project starts without opening its terminal during a call', async () => {
    await page.evaluate(() => { __test.holdCheck = true })
    await choice.getByRole('button', { name: /Projekt B/ }).click()
    await page.waitForFunction(() => __test.finishCheck)
    await page.evaluate(async () => {
      const { melden, beobachten } = await import('/src/lib/geraet.js')
      __test.openedDuringCall = []
      __test.unwatchOpen = beobachten('oeffnen', value => __test.openedDuringCall.push(value.app))
      melden('anruf', { id: 11, kanal: 'projekt-a', status: 'klingelt', partner: 'Ben' })
      __test.holdCheck = false
      __test.finishCheck()
    })
    try {
      await choice.waitFor({ state: 'detached' })
      await page.waitForFunction(() => __test.calls.some(([name]) => name === 'start'))
      assert.deepEqual(await page.evaluate(() => __test.openedDuringCall), [])
      assert.equal(await page.locator('#terminal-view').isVisible(), false)
    } finally {
      await page.evaluate(async () => {
        const { melden } = await import('/src/lib/geraet.js')
        __test.unwatchOpen()
        melden('anruf', null)
      })
    }
  })
  if (!(await page.locator('#terminal-view').isVisible())) await appOeffnen('#nav-terminal')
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

  await t.test('closing the project picker keeps focus on a casing button', async () => {
    await status.click()
    await page.getByRole('button', { name: 'Projekt wechseln' }).click()
    await choice.getByRole('button', { name: /Projekt B/ }).waitFor()
    const fensterTaste = casing.getByRole('button', { name: 'Fenster minimieren' })
    await fensterTaste.focus()
    assert.ok(await focused(fensterTaste))
    await choice.getByRole('button', { name: 'Projektwahl schließen' }).evaluate(node => node.click())
    await choice.waitFor({ state: 'detached' })
    assert.ok(await focused(fensterTaste))
  })

  // A confirmed switch closes the old session before the new one starts.
  await status.click()
  await page.getByRole('button', { name: 'Projekt wechseln' }).click()
  await t.test('a chin click cannot type behind the picker', async () => {
    const before = (await named('write')).length
    await page.mouse.click(chin.x + chin.width / 2, chin.y + chin.height / 2)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
    await page.keyboard.type('x')
    assert.equal((await named('write')).length, before)
    assert.ok(await choice.evaluate(node => node.contains(document.activeElement)),
      await page.evaluate(() => `Focus remained on ${document.activeElement?.outerHTML.slice(0, 140)}`))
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
    await page.evaluate(async () => {
      const { melden } = await import('/src/lib/geraet.js')
      melden('app', { app: 'anruf' })
      melden('anruf', { id: 31, kanal: 'projekt-a', status: 'laeuft', partner: 'Ben' })
      __test.rejectStart()
    })
    const message = 'claude.exe fehlt im Suchpfad.'
    await alert.waitFor()
    await twoFrames()
    assert.equal(await choice.count(), 0, 'an automatic retry must not cover an accepted call')
    await anrufVerlassen()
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
  await t.test('the settings offer autostart, off by default, and a hint choice brings the window forward', async () => {
    const schalter = page.locator('#settings-view #autostart-schalter')
    await appOeffnen('#nav-settings')
    await schalter.waitFor()
    assert.equal(await schalter.isChecked(), false)
    assert.deepEqual(await named('autostart_lesen'), [{}])
    // The real app has no Codex switch, but tells part B that the device answers "Nur wir".
    assert.equal(await page.locator('#codex-probe-wahl').count(), 0)
    assert.equal(await page.evaluate(() => document.documentElement.dataset.codexProbe), 'aus')
    // The checkbox keeps its size beside its label.
    const box = await schalter.boundingBox()
    const label = await page.locator('.autostart-karte span').boundingBox()
    assert.ok(box.width <= 20 && box.height <= 20, JSON.stringify(box))
    assert.ok(label.x >= box.x + box.width && label.width > 100, JSON.stringify({ box, label }))
    await schalter.check()
    await page.waitForFunction(() => __test.calls.some(([c]) => c === 'autostart_setzen'))
    assert.deepEqual(await named('autostart_setzen'), [{ an: true }])
    assert.equal(await schalter.isChecked(), true)
    await page.evaluate(async () => {
      const { melden } = await import('/src/lib/geraet.js')
      melden('anruf', { id: 7, kanal: 'projekt-b', status: 'klingelt', richtung: 'eingehend', partner: 'Ben' })
      __test.listeners['anruf-aktion']({ payload: { id: 7, aktion: 'oeffnen' } })
      melden('anruf', null)
    })
    await page.waitForFunction(() => __test.calls.some(([c]) => c === 'fenster_nach_vorn'))
  })
  await t.test('a real reload leaves an incoming call and its hint for the new page to confirm', async () => {
    await page.evaluate(async () => {
      const { melden } = await import('/src/lib/geraet.js')
      const ipc = __TAURI__.core.invoke
      __TAURI__.window.getCurrentWindow().isFocused = async () => false
      __TAURI__.core.invoke = (command, args) => {
        if (sessionStorage.getItem('test-call-pagehide') && command.startsWith('anruf_')) {
          const calls = JSON.parse(sessionStorage.getItem('test-call-pagehide'))
          sessionStorage.setItem('test-call-pagehide', JSON.stringify([...calls, [command, args]]))
        }
        return ipc(command, args)
      }
      melden('anruf', { id: 91, kanal: 'projekt-b', status: 'klingelt', richtung: 'eingehend', partner: 'Ben' })
      // Same disposal as part B, in the non-capturing phase of the real browser event.
      __test.disposeCall = () => {
        sessionStorage.setItem('test-call-pagehide', '[]')
        melden('anruf', null)
      }
    })
    await page.waitForFunction(() => __test.calls.some(([command, args]) => command === 'anruf_melden' && args.id === 91))
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
    assert.equal(await page.evaluate(() => sessionStorage.getItem('test-call-pagehide')), '[]',
      'the old page received pagehide and issued neither a definitive stop nor a hint dismissal')
    await page.waitForFunction(() => 'anruf-aktion' in __test.listeners)
    await page.evaluate(async () => {
      const { melden } = await import('/src/lib/geraet.js')
      __TAURI__.window.getCurrentWindow().isFocused = async () => false
      melden('anruf', { id: 91, kanal: 'projekt-b', status: 'klingelt', richtung: 'eingehend', partner: 'Ben' })
    })
    await page.waitForFunction(() => __test.calls.some(([command, args]) => command === 'anruf_melden' && args.id === 91))
    assert.ok((await named('anruf_klingelton')).some(({ id, an }) => id === 91 && an))
  })
  await page.evaluate(() => localStorage.removeItem('hallosaurus_key'))
  const releaseDemoDevice = await holdDeviceModule()
  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.locator('#identity-key').fill('123')
    await page.locator('#identity-form button').click()
    await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  } finally { releaseDemoDevice() }
  await page.locator('#nav-terminal').click()
  await t.test('a demo sign-in replay keeps its notice after the device renders', async () => {
    const location = page.locator('.geraet-terminal-ort')
    await location.waitFor()
    assert.equal(await page.locator('.geraet-wechseln').isHidden(), true)
    assert.equal(await location.textContent(), 'Vorführzugang ohne Claude')
  })
  await t.test('the desktop demo focuses the terminal title', async () => {
    assert.ok(await focused(page.locator('#terminal-title')))
  })
  await t.test('the demo key 123 gets no voice side: no hint listener and no autostart switch', async () => {
    await appOeffnen('#nav-settings')
    await page.locator('#settings-view .einstellung').first().waitFor()
    assert.equal(await page.locator('#autostart-wahl').count(), 0)
    assert.equal(await page.evaluate(() => 'anruf-aktion' in __test.listeners), false)
    assert.deepEqual(await page.evaluate(() => __test.calls.map(([c]) => c)
      .filter(c => c.startsWith('autostart') || c.startsWith('anruf') || c === 'fenster_nach_vorn')), [])
  })
  assert.deepEqual(errors, [])
})

test('the probe app names itself in the chin and never asks for a project or starts a Claude', async t => {
  const server = await createServer({ mode: 'desktop', cacheDir: 'node_modules/.vite/desktop-ui-probe', logLevel: 'error',
    optimizeDeps: { include: ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-unicode11'] },
    server: { host: '127.0.0.1', port: 0, hmr: false },
    define: {
      'import.meta.env.VITE_SUPABASE_URL': '"https://desktop.example.invalid"', 'import.meta.env.VITE_SUPABASE_ANON': '"fixture"',
      'import.meta.env.VITE_PROBE': '"1"',
    } })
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
  await page.route(/\/rest\/v1\//, fulfillEmptyDesktopRpc)
  await page.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort())
  await page.goto(server.resolvedUrls.local[0] + '#projekt-a', { waitUntil: 'domcontentloaded', timeout: 30000 })

  const tag = page.locator('html > .geraet-gehaeuse .geraet-kinn .geraet-probe')
  assert.equal(await tag.textContent(), 'PROBE')
  const display = await page.locator('body').boundingBox()
  assert.ok((await tag.boundingBox()).y > display.y + display.height, 'PROBE sitzt im Kinn unter dem Display.')

  // A personal sign-in would authorize and open the project choice in the real app.
  await page.evaluate(() => { __test.authorizeFehler = 1 })
  await page.locator('#identity-key').fill('fixture-Anna')
  await page.locator('#identity-form button').click()
  // A failed device sign-in asks for an explicit reload and never retries on its own.
  await page.locator('.geraet-terminal-ort', { hasText: 'Keine Verbindung zum Server. Bitte lade Hallosaurus neu' }).waitFor({ state: 'attached' })
  await page.waitForTimeout(1200)
  assert.equal(await page.getByRole('dialog', { name: 'Welches Projekt?' }).count(), 0)
  const button = page.locator('.geraet-wechseln')
  assert.equal(await button.isHidden(), true)
  assert.equal(await button.isDisabled(), true)
  await button.evaluate(node => { node.hidden = false; node.disabled = false; node.click() })
  await page.waitForTimeout(200)
  const native = (await page.evaluate(() => __test.calls)).map(([command]) => command)
  // Autostart stays locked in the probe; the device is never asked.
  const autostart = page.locator('#settings-view #autostart-schalter')
  await autostart.waitFor({ state: 'attached' })
  assert.equal(await autostart.isDisabled(), true)
  assert.equal(await page.locator('#autostart-hinweis').textContent(), 'In der Probe-App bleibt der Autostart aus.')
  for (const command of ['suggestions', 'pick_folder', 'check_folder', 'attach', 'start', 'autostart_lesen', 'autostart_setzen']) {
    assert.equal(native.includes(command), false, `${command} in der Probe: ${native.join(', ')}`)
  }
  // The hidden "switch" key does not sign in again or open a project.
  assert.deepEqual(
    (await page.evaluate(() => __test.calls)).filter(([command]) => command === 'authorize').map(([, args]) => args),
    [{ raw: 'fixture-Anna' }])
  // The switch "Codex (Probe)" (docs/anrufe.md 7a): off by default, its state on <html> from the
  // start and as window event; switching it starts nothing native.
  assert.equal(await page.evaluate(() => document.documentElement.dataset.codexProbe), 'aus')
  const codexSchalter = page.locator('#settings-view #codex-probe-schalter')
  await codexSchalter.waitFor({ state: 'attached' })
  assert.equal(await codexSchalter.isChecked(), false)
  await page.evaluate(() => {
    window.__codexProbe = []
    window.addEventListener('hallosaurus-codex-probe', event => window.__codexProbe.push(event.detail))
  })
  await codexSchalter.evaluate(node => node.click())
  await codexSchalter.evaluate(node => node.click())
  assert.deepEqual(await page.evaluate(() => window.__codexProbe), [{ an: true }, { an: false }])
  assert.equal(await page.evaluate(() => document.documentElement.dataset.codexProbe), 'aus')
  assert.ok(!(await page.evaluate(() => __test.calls)).some(([command]) => command.startsWith('codex_')))
  assert.ok(await page.evaluate(() => 'codex-ereignis' in __test.listeners), 'listens to the native Codex bridge')
  assert.deepEqual(errors, [])
})
