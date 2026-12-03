// Run after the Windows build. A fresh WebView2 profile and mock RPCs keep project data out of this check.
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'

const executable = process.env.HALLOSAURUS_DESKTOP_EXE
  ? resolve(process.env.HALLOSAURUS_DESKTOP_EXE)
  : fileURLToPath(new URL('../dist-desktop/Hallosaurus.exe', import.meta.url))
const profile = await mkdtemp(join(tmpdir(), 'hallosaurus-webview-check-'))
const probeKey = 'local-test-key'

// With the home menu the app icons sit only there; the home bar leads back first.
async function appOeffnen(page, id) {
  if (await page.locator('#nav-home').isVisible()) await page.locator('#nav-home').click()
  await page.locator(id).click()
}

async function checkDeviceAfterRejectedLogin(page) {
  const casing = page.locator('.geraet-gehaeuse')
  const status = casing.locator('.geraet-kinn button.geraet-status')
  const stop = casing.locator('button.geraet-stopp')
  assert.deepEqual(await casing.locator('button.desktop-fenster:visible').evaluateAll(buttons =>
    buttons.map(button => button.getAttribute('aria-label'))), ['Fenster minimieren', 'Fenster schließen'])
  assert.equal(await page.locator('[data-tauri-drag-region]').count(), 1)
  assert.equal(await casing.getAttribute('data-tauri-drag-region'), 'deep', 'Das ganze Gehäuse ist Ziehfläche.')

  // The mock signs the chat in. The native identity check uses the unavailable local proxy.
  const terminal = page.locator('#terminal-view')
  const message = terminal.locator('.geraet-terminal-kopf').getByText('Die Identität konnte nicht geprüft werden.', { exact: true })
  await message.waitFor({ state: 'attached' })
  assert.equal(await page.getByRole('dialog', { name: 'Welches Projekt?', includeHidden: true }).count(), 0)
  // Hallosaurus opens on the home menu where it exists, otherwise on the chat.
  const startView = await page.locator('#home-view').count() ? '#home-view' : '#chat-view'
  assert.equal(await page.locator(startView).isVisible(), true)
  assert.equal(await status.textContent(), 'Kein Projekt')
  assert.equal(await stop.isVisible(), true)
  assert.equal(await stop.isDisabled(), true)
  await status.click()
  await message.waitFor()
  assert.equal(await terminal.locator('.xterm').isVisible(), false)
  await terminal.getByRole('button', { name: 'Projekt auswählen' }).waitFor()
  await appOeffnen(page, '#nav-chat')
}

async function checkTalkViews(page) {
  await appOeffnen(page, '#nav-rounds')
  await page.locator('#round-rehearse').click()
  const stage = page.locator('#round-stage')
  for (let slide = 0; slide < 4; slide++) await stage.locator('#stage-next').click()
  await stage.getByText('Zwei Prüffragen', { exact: true }).waitFor()
  await stage.getByRole('button', { name: 'Schließen' }).click()
  await appOeffnen(page, '#nav-work')
  const work = page.locator('#work-view')
  await work.getByRole('button', { name: 'Werkzeuganfragen', exact: true }).click()
  await work.getByText('Für dich liegen in diesem Kanal keine Werkzeuganfragen vor.').waitFor()
  await work.getByRole('button', { name: 'Zurück' }).click()
  await appOeffnen(page, '#nav-writing')
  await page.getByRole('button', { name: 'Deutschlehrer per API', exact: true }).click()
  const writing = page.locator('#writing-form')
  assert.equal(await writing.getByLabel('Bearbeitung').inputValue(), 'api')
  await writing.getByRole('button', { name: 'Für API-Lauf vormerken' }).waitFor()
  await writing.getByRole('button', { name: 'Zurück' }).click()
}

async function checkNativeFeedback(page, context) {
  await context.grantPermissions(['notifications'], { origin: new URL(page.url()).origin })
  const result = await page.evaluate(async () => {
    const audio = new AudioContext()
    await audio.resume()
    const oscillator = audio.createOscillator()
    const volume = audio.createGain()
    volume.gain.value = 0
    oscillator.connect(volume).connect(audio.destination)
    const ended = new Promise(resolve => oscillator.addEventListener('ended', resolve, { once: true }))
    oscillator.start()
    oscillator.stop(audio.currentTime + 0.04)
    await ended
    const audioState = audio.state
    await audio.close()

    const notice = new Notification('Hallosaurus · Fenstertest', { body: 'Probe im temporären Profil', silent: true })
    const shown = await new Promise(resolve => {
      const timer = window.setTimeout(() => resolve(false), 3500)
      notice.addEventListener('show', () => { clearTimeout(timer); resolve(true) }, { once: true })
      notice.addEventListener('error', () => { clearTimeout(timer); resolve(false) }, { once: true })
    })
    notice.close()
    return { audioState, shown }
  })
  assert.deepEqual(result, { audioState: 'running', shown: true })
}

async function checkTransparentCorner(page) {
  const screenshot = join(profile, 'window.png')
  await page.screenshot({ path: screenshot, omitBackground: true })
  const sample = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Drawing',
    '$bitmap = [Drawing.Bitmap]::FromFile($env:HALLOSAURUS_TEST_SCREENSHOT)',
    'try { $bitmap.GetPixel(0, 0).A } finally { $bitmap.Dispose() }',
  ].join('\n')], { encoding: 'utf8', windowsHide: true, env: { ...process.env, HALLOSAURUS_TEST_SCREENSHOT: screenshot } })
  assert.equal(sample.status, 0, sample.stderr)
  assert.equal(sample.stdout.trim(), '0', 'Die Außenecke des Fensters ist transparent.')
}

// The window region follows the casing: corners and the side gutter beside the keys reach the
// desktop, while the casing, the chin and the display stay in Hallosaurus.
async function checkClickThrough(page, pid) {
  await page.waitForFunction(() => document.querySelector('.geraet-gehaeuse'))
  await setTimeout(300)
  const points = await page.evaluate(() => {
    const scale = devicePixelRatio
    const width = innerWidth
    const height = innerHeight
    const glass = document.querySelector('.geraet-glas').getBoundingClientRect()
    const point = (x, y, own) => [Math.round(x * scale), Math.round(y * scale), own].join(',')
    return [
      point(0, 0, 0), point(width - 1, 0, 0), point(0, height - 1, 0), point(width - 1, height - 1, 0),
      point(1, height * 0.6, 0), point(width - 1, height * 0.6, 0),
      point(width / 2, 14, 1), point(width / 2, height - 8, 1),
      point(glass.x + glass.width / 2, glass.y + glass.height / 2, 1),
    ].join(';')
  })
  const { stdout } = await promisify(execFile)('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File',
    fileURLToPath(new URL('desktop-hit-check.ps1', import.meta.url)), String(pid), points], { encoding: 'utf8', windowsHide: true })
  console.log(stdout.trim())
}

async function checkSecondLaunch(page, pid) {
  await page.getByRole('button', { name: 'Fenster minimieren', exact: true }).click()
  await verifySecondLaunch(pid)
}

async function verifySecondLaunch(pid) {
  const { stdout } = await promisify(execFile)('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File',
    fileURLToPath(new URL('desktop-second-launch.ps1', import.meta.url)), String(pid)], {
    windowsHide: true, env: {
      ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--proxy-server=http://127.0.0.1:9',
    },
  })
  console.log(stdout.trim())
}

async function checkMinimizedTimers(current) {
  const { page, browser, endpoint } = current
  await page.evaluate(() => {
    const probe = window.timerProbe = { start: performance.now(), ticks: [], visibility: new Set() }
    probe.timer = setInterval(() => {
      probe.ticks.push(performance.now() - probe.start)
      probe.visibility.add(document.visibilityState)
    }, 20)
  })
  await page.getByRole('button', { name: 'Fenster minimieren', exact: true }).click()
  await browser.close() // Disconnect the debugger during the entire measurement.
  await setTimeout(8000)
  const paired = await chromium.connectOverCDP(endpoint)
  const active = paired.contexts()[0].pages()[0]
  current.page = active
  const sample = await active.evaluate(() => {
    const { timer, ticks, visibility } = window.timerProbe
    clearInterval(timer)
    // Exclude debugger detach/reattach and the minimize animation.
    const middle = ticks.filter(t => t >= 1500 && t < 7500)
    return { ticks: middle.length, visibility: [...visibility], last: middle.at(-1),
      maxGap: Math.max(...middle.slice(1).map((t,i) => t-middle[i])) }
  })
  assert.ok(sample.ticks >= 150 && sample.last > 7150 && sample.maxGap < 750, JSON.stringify(sample))
  console.log('WebView2 ohne Debugger, sechs Sekunden im minimierten Fenster:', sample)
  await verifySecondLaunch(current.app.pid) // IsIconic and process identity are checked before restore.
}

async function openWindow() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  const endpoint = 'http://127.0.0.1:' + port
  const app = spawn(executable, [], {
    windowsHide: true, stdio: 'ignore', env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--proxy-server=http://127.0.0.1:9 --remote-debugging-port=' + port,
    },
  })
  await once(app, 'spawn')
  try {
    for (let i = 0; i < 100; i++) {
      if (app.exitCode !== null) throw new Error('Die Windows-App wurde beim Start beendet (' + app.exitCode + ').')
      const ready = await fetch(endpoint + '/json/version').catch(() => null)
      if (ready?.ok) break
      await setTimeout(150)
    }
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 5000 })
    const context = browser.contexts()[0]
    await context.route(/^https:\/\//, route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      const namedUser = path.endsWith('/rpc/hallo_wer') && request.method() === 'POST' && request.postDataJSON()?.p_schluessel === probeKey
      const rows = namedUser ? [{ name: 'Anna', art: 'mensch' }] : []
      return route.fulfill({ json: rows, headers: {
        'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
      } })
    })
    const page = context.pages()[0] ?? await context.waitForEvent('page')
    await page.locator('.geraet-gehaeuse').waitFor()
    return { app, context, page, browser, endpoint }
  } catch (error) {
    app.kill()
    throw error
  }
}

// The × only hides (ADR 0001, addendum of 2 December 2026): the process keeps running in the
// tray. "Öffnen" in the tray menu shares its native path with fenster_nach_vorn, and
// hallosaurus_beenden runs the same shutdown as "Hallosaurus beenden" in the tray menu.
async function closeWindow({ app, page }) {
  const native = (command, args = {}) => page.evaluate(([name, values]) => window.__TAURI_INTERNALS__.invoke(name, values), [command, args])
  const visible = () => native('plugin:window|is_visible', { label: 'main' })
  await page.getByRole('button', { name: 'Fenster schließen', exact: true }).click()
  await setTimeout(800)
  assert.equal(app.exitCode, null, 'Das × beendet den Prozess nicht.')
  assert.equal(await visible(), false, 'Das × versteckt das Fenster in den Infobereich.')
  await native('fenster_nach_vorn')
  await setTimeout(500)
  assert.equal(await visible(), true, '„Öffnen“ zeigt das Fenster wieder.')
  const stopped = once(app, 'exit')
  const timer = globalThis.setTimeout(() => {
    if (app.exitCode === null) app.kill()
  }, 8000)
  try {
    // The page goes away with the process, so the call itself may fail.
    await native('hallosaurus_beenden').catch(() => {})
    const [code] = await stopped
    assert.equal(code, 0, '„Hallosaurus beenden“ beendet den Prozess regulär.')
  } finally {
    clearTimeout(timer)
  }
}

let current
try {
  current = await openWindow()
  const { page, context } = current
  const access = await page.evaluate(async () => {
    const { invoke, Channel } = window.__TAURI__.core
    const encoder = new TextEncoder()
    const denied = (command, args) => invoke(command, args).then(() => null, error =>
      typeof error.meldung === 'string' && error.meldung.length > 0 ? error.code : null)
    const before = await denied('suggestions')
    const identity = await invoke('authorize', encoder.encode('123'))
    const launch = { launchId: crypto.randomUUID(), generation: 1 }
    const folderId = 'fixture'
    const calls = [
      ['suggestions'], ['pick_folder'], ['check_folder', { folderId }],
      ['attach', { output: new Channel(), status: new Channel() }],
      ['start', { launch, folderId, cols: 80, rows: 24 }], ['write', { launch, data: 'Ä' }],
      ['resize', { launch, cols: 90, rows: 30 }], ['ack', { launch, totalBytes: 0 }],
      ['stop', { launch }], ['close', { launch }],
    ]
    const codes = await Promise.all(calls.map(([command, args]) => denied(command, args)))
    const missing = await denied('authorize', encoder.encode(''))
    const signedOut = await denied('suggestions')
    const rejectedJson = await denied('authorize', { key: '123' })
    return { before, identity, codes, missing, signedOut, rejectedJson }
  })
  assert.equal(access.before, 'not_authorized')
  assert.deepEqual(access.identity, { name: 'Anna', demo: true })
  assert.deepEqual(access.codes, Array(10).fill('demo'), 'Alle Gerätebefehle erkennen die vereinbarten Argumente und sperren den Vorführzugang.')
  assert.equal(access.missing, 'not_authorized')
  assert.equal(access.signedOut, 'not_authorized')
  assert.equal(access.rejectedJson, 'not_authorized', 'authorize akzeptiert ausschließlich einen UTF-8-Rohbody.')
  const [message] = await Promise.all([
    page.waitForEvent('dialog', { timeout: 5000 }).then(async dialog => {
      await dialog.accept()
      return dialog.message()
    }),
    page.evaluate(() => window.alert('Hallosaurus-Fenstertest')),
  ])
  assert.equal(message, 'Hallosaurus-Fenstertest')
  assert.equal(await page.evaluate(() => !localStorage.getItem('hallosaurus_key')), true)
  const readsChat = request => new URL(request.url()).pathname.endsWith('/rpc/hallo_lesen')
  const firstRead = page.waitForRequest(readsChat)
  await page.locator('#identity-key').fill(probeKey)
  await page.locator('#identity-key').press('Enter')
  await firstRead
  await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => localStorage.getItem('hallosaurus_key')), probeKey)
  await checkDeviceAfterRejectedLogin(page)
  console.log('Gehäuse und Terminal sind in WebView2 geprüft. Bei fehlgeschlagener Geräteanmeldung bleibt die Projektwahl geschlossen und der Terminal-Kopf zeigt den Fehler.')
  await checkTransparentCorner(page)
  await checkClickThrough(page, current.app.pid)
  if (process.argv.includes('--drag')) {
    // The top frame of the casing, clear of the window keys and the resize border.
    const point = await page.evaluate(() => [innerWidth / 2, 14].map(n => String(Math.round(n * devicePixelRatio))))
    // Keep the CDP event loop running while the native pointer sends the drag request.
    const drag = await promisify(execFile)('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File',
      fileURLToPath(new URL('desktop-drag-check.ps1', import.meta.url)), String(current.app.pid), ...point],
    { encoding: 'utf8', windowsHide: true })
    console.log(drag.stdout.trim())
  }
  await checkNativeFeedback(page, context)
  await checkTalkViews(page)
  await checkSecondLaunch(page, current.app.pid)
  // No maximize: a double click on the casing keeps the size.
  const width = await page.evaluate(() => innerWidth)
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|internal_toggle_maximize'))
  await setTimeout(600)
  assert.equal(await page.evaluate(() => innerWidth), width, 'Hallosaurus lässt sich nicht maximieren.')
  const minimize = page.getByRole('button', { name: 'Fenster minimieren', exact: true })
  await minimize.focus()
  assert.equal(await minimize.evaluate(key => key === document.activeElement), true, 'Die Fensterknöpfe sind per Tastatur erreichbar.')

  // The style editor opens inside the display; there is no second window.
  await appOeffnen(page, '#nav-editor')
  await page.locator('#editor-view').waitFor()
  await setTimeout(500)
  assert.equal(context.pages().length, 1, 'Der Stil-Editor öffnet kein zweites Fenster.')
  await page.locator('#nav-home').click()
  console.log('Anmeldung, transparente Ecke, stummer Audiotest, Desktop-Hinweis, kein Maximieren, Stil-Editor im Display, Prüffragen, Werkzeuganfragen und Deutschlehrer-Formular sind in WebView2 geprüft.')
  await closeWindow(current)
  current = null

  current = await openWindow()
  await Promise.all([current.page.waitForRequest(readsChat), current.page.reload()])
  await current.page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  assert.equal(await current.page.evaluate(() => localStorage.getItem('hallosaurus_key')), probeKey)
  console.log('Die Anmeldung mit dem lokalen Testschlüssel überlebt einen Prozessneustart.')
  await checkMinimizedTimers(current)
  await closeWindow(current)
  current = null
} finally {
  if (current?.app.exitCode === null) current.app.kill()
  if (dirname(resolve(profile)) === resolve(tmpdir()) && basename(profile).startsWith('hallosaurus-webview-check-')) {
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
}
