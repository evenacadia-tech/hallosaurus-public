// Renders the desktop device with a scripted native side and saves screenshots for design
// review. Usage: node scripts/desktop-bild.mjs <out dir> [scale]. Env: PROBE_VARIANTEN (design:ground:display mode,…),
// PROBE_CSS (extra CSS), PROBE_ZOOM (detail crops), PROBE_LEERLAUF, PROBE_PUNKT (x,y: elements at a point).
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'vite'
import { launchBrowser } from '../tests/support/browser.mjs'

import { installData } from './desktop-bild-fixtures.mjs'

const out = process.argv[2]
const scale = Number(process.argv[3] || 1)
mkdirSync(out, { recursive: true })

function fakeNative({ populated, design, mode }) {
  localStorage.setItem('hallosaurus_design', JSON.stringify({ design, modus: mode }))
  const calls = []
  let attached = null
  let generation = 0
  const folders = { b: { folderId: 'f-projekt-b', projekt: 'projekt-b', pfad: 'C:\\Projekte\\projekt-b' } }
  class Channel { constructor() { this.onmessage = () => {} } }
  const win = { minimize: async () => {}, close: async () => {} }
  globalThis.__TAURI__ = {
    window: { getCurrentWindow: () => win },
    core: {
      Channel,
      async invoke(command, args = {}) {
        calls.push([command, command === 'shape' ? args : null])
        if (command === 'authorize') return { name: 'Anna', demo: false }
        if (command === 'suggestions') return populated ? [folders.b] : []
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
    output: text => attached.output.onmessage(new TextEncoder().encode(text).buffer),
    status: (zustand, extra = {}) => attached.status.onmessage({ ...attached.launch, zustand, projekt: 'projekt-b', ...extra }),
  }
}

const server = await createServer({ mode: 'desktop', cacheDir: 'node_modules/.vite/desktop-ui', logLevel: 'error',
  optimizeDeps: { include: ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-unicode11'] },
  server: { host: '127.0.0.1', port: 0, hmr: false },
  define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://desktop.example.invalid"', 'import.meta.env.VITE_SUPABASE_ANON': '"fixture"' } })
await server.listen()
const browser = await launchBrowser()
const variants = (process.env.PROBE_VARIANTEN ||
  'brandung:hell:hell,brandung:dunkel:dunkel,abendglut:hell:hell,abendglut:dunkel:dunkel').split(',')
const clips = {
  oben: { x: 210, y: 0, width: 200, height: 110 }, seite: { x: 290, y: 170, width: 120, height: 150 },
  links: { x: 0, y: 100, width: 120, height: 150 }, kinn: { x: 0, y: 740, width: 410, height: 110 },
}

async function tour(variant, populated) {
  const [design, ground, mode = 'dunkel'] = variant.split(':')
  const prefix = variant.replaceAll(':', '-')
  const state = populated ? 'beispiel' : 'leer'
  const page = await browser.newPage({ viewport: { width: 410, height: 850 }, deviceScaleFactor: scale,
    locale: 'de-DE', timezoneId: 'Europe/Berlin', permissions: ['notifications'], reducedMotion: 'reduce', serviceWorkers: 'block' })
  const errors = []
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  const click = selector => page.locator(selector).click()
  const home = () => click('#nav-home')
  async function shot(name, ready, alias) {
    if (ready) await page.locator(ready).first().waitFor()
    await page.mouse.move(0, 0)
    await page.evaluate(() => document.fonts.ready.then(() => true))
    const path = join(out, [prefix, name, state].join('-') + '.png')
    await page.screenshot({ path, animations: 'disabled' })
    if (alias) copyFileSync(path, join(out, alias + '.png'))
  }

  try {
    await page.clock.install({ time: new Date('2026-11-26T09:13:00+01:00') })
    await page.addInitScript(fakeNative, { populated, design, mode })
    await installData(page, populated)
    await page.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort())
    await page.goto(server.resolvedUrls.local[0] + '#projekt-b', { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.addStyleTag({ content: 'html.desktop-shell { background:' +
      (ground === 'hell' ? '#ebe7df' : '#16181c') + ' !important } ' + (process.env.PROBE_CSS || '') })
    await page.locator('#identity-key').fill('fixture-Anna')
    await click('#identity-form button')
    const choice = page.getByRole('dialog', { name: 'Welches Projekt?' })
    await shot('projektwahl', populated ? '.geraet-vorschlag' : '.geraet-meldung:text("Noch kein Ordner verbunden.")', populated && 'projektwahl')
    if (populated) {
      await choice.getByRole('button', { name: /Projekt B/ }).click()
      await page.waitForFunction(() => __test.calls.some(([command]) => command === 'attach'))
      await page.evaluate(() => {
        __test.output('\x1b[1mClaude Code\x1b[0m  ·  Projekt-B\r\n\r\n> Bereite die Vorführung vor.\r\n\r\n● Die beiden Ansichten liegen bereit.\r\n\r\n> ')
        __test.status('arbeitet')
      })
    } else {
      await choice.getByRole('button', { name: 'Ohne Claude fortfahren' }).click()
      await click('#nav-terminal')
    }
    await shot('terminal', populated ? '#terminal-view .xterm' : '.geraet-wechseln', populated && prefix)
    if (populated && !process.env.PROBE_VARIANTEN) copyFileSync(join(out, prefix + '.png'), join(out, design + '-' + ground + '.png'))
    if (populated && process.env.PROBE_PUNKT) {
      console.log(await page.evaluate(([x, y]) => document.elementsFromPoint(x, y).slice(0, 6).map(el =>
        el.tagName + '.' + el.className + '#' + el.id + ' bg=' + getComputedStyle(el).backgroundColor +
        ' box=' + JSON.stringify(el.getBoundingClientRect().toJSON())), process.env.PROBE_PUNKT.split(',').map(Number)))
    }
    if (populated && process.env.PROBE_ZOOM) {
      for (const [name, clip] of Object.entries(clips)) await page.screenshot({ path: join(out, [design, ground, name].join('-') + '.png'), clip })
    }
    if (populated && process.env.PROBE_LEERLAUF) {
      await page.evaluate(() => __test.status('bereit'))
      await shot('leerlauf', null, 'leerlauf')
      await page.evaluate(() => __test.status('arbeitet'))
    }
    await home()
    await shot('hauptmenue', populated ? '#widget-entscheidung-text:enabled' : '#home-title', populated && 'home')
    const statusImage = populated ? await page.locator('#widget-status').screenshot() : null
    await click('#nav-chat')
    await shot('chat', populated ? '#messages [data-message-id="3"]' : '#msg-input', !populated && 'chat')
    if (populated) {
      await click('.kanal[data-kanal="projekt-a"]')
      await shot('kanalwechsel', '.kanal[data-kanal="projekt-a"][aria-current="true"]')
      await click('.kanal[data-kanal="projekt-b"]')
      await page.locator('#msg-input').fill('So sieht der Status vor der Vorführung aus.')
    }
    // The OS picker has no DOM. Capture its real entry point, then the attachment after upload.
    const chooserEvent = page.waitForEvent('filechooser')
    await click('#attach-btn')
    const chooser = await chooserEvent
    if (populated) {
      await chooser.setFiles({ name: 'Status.png', mimeType: 'image/png', buffer: statusImage })
      await page.locator('#attachment-preview img').evaluate(img => img.decode())
      await shot('bildvorschau', '#attachment-preview')
      let releaseUpload
      const uploadGate = new Promise(resolve => { releaseUpload = resolve })
      const storage = '**/storage/v1/object/hallosaurus/**'
      const hold = async route => { await uploadGate; await route.fallback() }
      await page.route(storage, hold)
      const saved = page.waitForResponse(response => response.url().endsWith('/rpc/hallo_schreiben') && response.ok())
      try {
        await click('#send-btn')
        await page.locator('.upload-laeuft').waitFor()
        await click('.kanal[data-kanal="projekt-a"]')
        await page.locator('#msg-input').fill('Entwurf für Projekt A')
        await shot('anhang-wechsel-waehrend-upload', '.upload-laeuft')
      } finally { releaseUpload() }
      await saved
      await page.unroute(storage, hold)
      await click('.kanal[data-kanal="projekt-b"]')
      await page.clock.fastForward(31000)
      // The app's regular polling interval delivers the new message.
      const photo = page.locator('#messages .msg-img').last()
      await photo.waitFor({ timeout: 35000 })
      await photo.evaluate(img => img.decode())
      await page.locator('#messages').evaluate(el => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }))
    } else {
      await chooser.setFiles([])
    }
    await shot('bildanhang', populated ? '.msg-img' : '#attach-btn')
    await home()

    for (const [icon, name, ready] of [
      ['rounds', 'denkrunde', populated ? '.round-card' : '#round-list :text("Noch keine Denkrunden")'],
      ['tresor', 'tresor', populated ? '#vault-entry-12' : '#vault-status:text("Keine Einträge")'],
      ['writing', 'stil-sammlung', populated ? '#writing-cards article' : '#writing-status:text("Keine Textstellen")'],
    ]) {
      await click('#nav-' + icon)
      await shot(name, ready)
      if (icon === 'rounds' && populated) {
        await click('.round-card')
        await shot('denkrunde-status', '#round-briefing summary')
      }
      await home()
    }
    await click('#nav-work')
    await shot('partnerarbeit', populated ? '.work-item' : '.work-body .work-empty')
    await click('.work-tabs [data-tab="handoff"]')
    await shot('uebergabe', populated ? '.work-body .work-card' : '.work-body .work-empty')
    await click('.work-tabs [data-tab="tool-requests"]')
    await shot('werkzeuganfragen', populated ? '[data-decision="deny"]' : '.work-body .work-empty')
    await page.locator('#work-view .app-back').click()
    await click('#nav-settings')
    if (populated) {
      const radio = page.locator('#modus-wahl input[value="' + mode + '"]')
      await radio.focus()
      await page.keyboard.press('ArrowRight')
      await page.keyboard.press('ArrowLeft')
    }
    await shot('einstellungen', '#modus-wahl input:checked')
    await home()
    await click('#nav-editor')
    if (populated) {
      await click('#fine-tune-toggle')
      await page.locator('#fts-fontSize').focus()
      await page.clock.fastForward(350)
      await page.keyboard.press('End')
      await page.locator('#fts-fontSize').scrollIntoViewIfNeeded()
    }
    await shot('stil-editor', populated ? '#fts-fontSize' : '#ed-presets-bar button')
    if (errors.length) throw new Error(errors.join('\n'))
  } finally {
    await page.close()
  }
}

try {
  for (const variant of variants) {
    for (const populated of [false, true]) await tour(variant, populated)
  }
} finally {
  await browser.close()
  await server.close()
}
