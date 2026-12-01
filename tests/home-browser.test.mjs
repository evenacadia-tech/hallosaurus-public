import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'

// English words that must not appear as interface text (plan, phase 4: "In Hallosaurus erscheint
// kein englischer Bedientext"). Product names such as Poppins, Inter or Segoe UI are fine.
const ENGLISH = /\b(send|message|today|yesterday|typing|loading|save|saved|enter|paste|unknown|channels?|attach|style editor|launch|workspace map|debate|extensions|cheat sheet|darkness|warmth|glow|colou?r|saturation|surface|glass|edge|shape|depth|shadow|blur|fine tune|typography|size|width|height|header|footer|sidebar|panels|mood|custom|contrast|void|ember|forest|dusk|vapor|stone|light|regular|medium|bold|cards|buttons|inputs|bubbles|master|close)\b/i

// The first five stand where the PDF template has them, then the four the plan adds.
const APPS = [
  ['nav-chat', 'Chat'], ['nav-rounds', 'Denkrunde'], ['nav-work', 'Partnerarbeit'],
  ['nav-handoff', 'Übergabe'], ['nav-writing', 'Stil-Sammlung'], ['nav-tresor', 'Tresor'],
  ['nav-editor', 'Stil-Editor'], ['nav-terminal', 'Terminal'], ['nav-settings', 'Einstellungen'],
]

test('the home menu opens every app, returns to its icon and switches designs by mouse and keyboard', async t => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), logLevel: 'error',
    cacheDir: 'node_modules/.vite/home-browser',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://home.example.invalid"', 'import.meta.env.VITE_SUPABASE_ANON': '"fixture"' },
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 420, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort())
  await context.routeWebSocket(/\/realtime\//, () => {})
  const decision = { id: 12, kanal: 'projekt-a', art: 'entscheidung', titel: 'Beide Displaymodi vergleichen', text: '', status: 'angenommen',
    verfasser: 'Claude (Anna)', betrifft: [], entschieden_von: 'Anna', entschieden_am: '2026-11-26T08:00:00Z', erstellt_am: '2026-11-26T07:00:00Z' }
  await context.route(/\/rest\/v1\//, async route => {
    const name = new URL(route.request().url()).pathname.split('/').pop()
    if (name === 'hallo_wer') return route.fulfill({ json: [{ name: 'Ben', art: 'mensch' }] })
    if (name === 'hallo_tresor_lesen') return route.fulfill({ json: [decision] })
    if (name === 'hallo_uebergabe_lesen' || name === 'app_config') return route.fulfill({ json: null })
    return route.fulfill({ json: [] })
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(server.resolvedUrls.local[0])

  // Signing in is German, too.
  const overlay = page.locator('#identity-overlay')
  assert.doesNotMatch(await overlay.innerText(), ENGLISH)
  await page.locator('#identity-key').fill('fixture-Ben')
  await page.getByRole('button', { name: 'Anmelden' }).click()
  await overlay.waitFor({ state: 'hidden' })

  // The display opens on the home menu with nine apps in a 3×3 grid.
  const home = page.locator('#home-view')
  await home.waitFor()
  assert.deepEqual(await page.locator('.app-raster .app-icon').evaluateAll(icons => icons.map(icon => [icon.id, icon.querySelector('.app-name').textContent])), APPS)
  const columns = await page.locator('.app-raster').evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(' ').length)
  assert.equal(columns, 3)
  await page.getByText('Beide Displaymodi vergleichen').waitFor()
  assert.equal(await page.locator('#widget-eigener-name').textContent(), 'Bens Claude')
  // As in the PDF: right after the status bar come logo and title, no project row; the chip
  // names the shown project until a Claude reports.
  assert.equal(await page.locator('#kanaele').isVisible(), false)
  assert.equal(await page.locator('#status-claude').textContent(), 'Projekt A')

  const visibleText = () => page.evaluate(() => document.body.innerText)
  assert.doesNotMatch(await visibleText(), ENGLISH)

  // Every app opens from its icon; the home bar returns and puts the focus on that icon.
  for (const [id, app] of [['nav-chat', 'chat'], ['nav-rounds', 'rounds'], ['nav-tresor', 'tresor'], ['nav-writing', 'writing'], ['nav-terminal', 'terminal'], ['nav-settings', 'settings']]) {
    await page.locator('#' + id).click()
    await page.locator(`#${app}-view`).waitFor()
    assert.equal(await home.isVisible(), false, `${app} replaces the home menu`)
    assert.doesNotMatch(await visibleText(), ENGLISH, `${app} shows German text only`)
    if (['tresor', 'rounds', 'writing'].includes(app)) {
      const next = page.locator('.kanal[aria-current=false]')
      await next.press('Enter')
      await t.test(app + ' keeps keyboard focus on the chosen project', async () => {
        assert.ok(await page.locator('.kanal[aria-current=true]').evaluate(node => node === document.activeElement))
      })
    }
    if (app === 'terminal') await t.test('the web terminal opens on its title', async () => {
      assert.ok(await page.locator('#terminal-title').evaluate(node => node === document.activeElement))
    })
    if (app === 'chat') await page.keyboard.press('Escape')
    else await page.getByRole('button', { name: 'Zurück', exact: true }).click()
    await home.waitFor()
    assert.equal(await page.locator('#' + id).evaluate(node => node === document.activeElement), true, `focus back on ${id}`)
  }

  // Partnerarbeit and Übergabe open the work area directly in their tab.
  const work = page.locator('#work-view')
  for (const [id, tab] of [['nav-work', 'Partnerarbeit'], ['nav-handoff', 'Übergabe']]) {
    await page.locator('#' + id).click()
    await work.waitFor()
    const segments = await work.locator('.kanal-liste, .work-tabs').evaluateAll(groups => groups.map(group => {
      const frame = getComputedStyle(group)
      const selected = getComputedStyle(group.querySelector('[aria-current=true], [aria-pressed=true]'))
      return [frame.borderTopWidth, frame.paddingTop, frame.paddingBottom, selected.borderTopWidth, selected.backgroundColor]
    }))
    assert.deepEqual(segments[0], segments[1], 'project and section switches use the same frame and selection')
    assert.equal(segments[0][0], '1px')
    assert.equal(segments[0][1], segments[0][2])
    assert.equal(segments[0][3], '0px')
    assert.equal(await work.getByRole('button', { name: tab, exact: true }).getAttribute('aria-pressed'), 'true')
    await page.keyboard.press('Escape')
    await work.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('#' + id).evaluate(node => node === document.activeElement), true)
  }

  // The style editor opens with one tap inside the display, edits a preset and comes back.
  await page.locator('#nav-editor').click()
  const editor = page.locator('#editor-view #editor-app')
  await editor.waitFor()
  assert.equal(context.pages().length, 1, 'no second window')
  assert.doesNotMatch(await visibleText(), ENGLISH, 'the editor speaks German')
  assert.equal(await page.evaluate(() => document.documentElement.dataset.farbquelle), 'geraet')
  assert.equal(await editor.locator('#ed-panel-footer').isVisible(), false)
  const header = editor.getByRole('slider', { name: 'Höhe der Kopfzeile', exact: true })
  assert.equal(await header.inputValue(), '48')
  await header.press('Home')
  assert.equal(await page.locator('#editor-view > header').evaluate(node => node.getBoundingClientRect().height), 44)
  await header.press('ArrowRight')
  assert.equal(await page.locator('#editor-view > header').evaluate(node => node.getBoundingClientRect().height), 45)
  const warmth = editor.getByRole('slider', { name: 'Wärme', exact: true })
  await warmth.focus()
  await warmth.press('Home')
  await warmth.press('ArrowRight')
  assert.equal(await warmth.inputValue(), '1')
  assert.equal(await warmth.evaluate(node => node === document.activeElement), true)
  await editor.getByRole('button', { name: 'Glut' }).click()
  assert.equal(await page.evaluate(() => document.documentElement.dataset.farbquelle), 'eigen', 'a preset brings its own colours')
  await editor.locator('#fts-fontSize').evaluate(slider => { slider.value = '15'; slider.dispatchEvent(new Event('input', { bubbles: true })) })
  assert.equal(await page.evaluate(() => document.body.style.fontSize), '15px', 'the edit shows on the real interface')
  assert.equal(await editor.locator('.editor-sample').evaluate(node => getComputedStyle(node).fontSize), '16px')
  await editor.getByRole('button', { name: 'Gerätefarben' }).click()
  assert.equal(await page.evaluate(() => document.documentElement.dataset.farbquelle), 'geraet')
  assert.equal(await page.evaluate(() => document.body.style.fontSize), '15px', 'device colours keep the font size')
  await page.getByRole('button', { name: 'Zurück' }).click()
  await home.waitFor()
  assert.equal(await page.locator('#nav-editor').evaluate(node => node === document.activeElement), true)

  // A half-typed terminal entry survives app switches (Anna's terminal lives in #terminal-view).
  await page.locator('#terminal-view').evaluate(view => {
    const input = document.createElement('textarea')
    input.id = 'probe-eingabe'
    view.append(input)
  })
  await page.locator('#nav-terminal').click()
  await page.locator('#probe-eingabe').fill('npm te')
  await page.locator('#nav-home').click()
  await page.locator('#nav-chat').click()
  await page.locator('#nav-home').click()
  await page.locator('#nav-terminal').click()
  assert.equal(await page.locator('#probe-eingabe').inputValue(), 'npm te')
  await page.locator('#nav-home').click()

  // The device talks through the seam (src/lib/geraet.js): it opens the terminal, and a pending
  // permission lights up the status bar and the terminal icon.
  const seam = path => page.evaluate(([path]) => import('/src/lib/geraet.js').then(m => { m.melden(...path) }), [path])
  await seam(['oeffnen', { app: 'terminal' }])
  await page.locator('#terminal-view').waitFor()
  await page.locator('#nav-home').click()
  await seam(['claude', { zustand: 'wartet', projekt: 'projekt-b' }])
  const status = page.locator('#status-claude')
  assert.equal(await status.textContent(), 'Claude in Projekt B · wartet auf Freigabe')
  assert.equal(await page.locator('#terminal-badge').evaluate(node => node.classList.contains('on')), true)
  assert.equal(await page.locator('#widget-eigener-online').textContent(), 'Online')
  assert.equal(await page.locator('#widget-eigener').textContent(), 'Wartet auf Freigabe')
  await status.click()
  await page.locator('#terminal-view').waitFor()
  await seam(['claude', { zustand: 'unterbrechung', projekt: 'projekt-b' }])
  assert.equal(await status.textContent(), 'Claude in Projekt B · Stopp angefordert')
  await seam(['claude', { zustand: 'bereit', projekt: 'projekt-b' }])
  assert.equal(await page.locator('#terminal-badge').evaluate(node => node.classList.contains('on')), false)
  await page.locator('#nav-home').click()

  // The home bar keeps clear of the display's lowest 10 px and its round corners.
  const bar = await page.locator('#nav-home').boundingBox()
  assert.ok(bar.y + bar.height <= 860 - 10, `home bar ends ${860 - bar.y - bar.height}px above the edge`)

  // Choose display mode in settings with the mouse, then change the design by keyboard.
  const html = page.locator('html')
  assert.equal(await page.locator('#modus-schalter').count(), 0)
  assert.equal(await html.getAttribute('data-modus'), 'dunkel')
  // Designs by keyboard: the settings app.
  await page.locator('#nav-settings').focus()
  await page.keyboard.press('Enter')
  await page.locator('#settings-view').waitFor()
  await page.locator('input[name="modus"][value="hell"]').click()
  assert.equal(await html.getAttribute('data-modus'), 'hell')
  await page.locator('input[name="design"][value="brandung"]').focus()
  await page.keyboard.press('ArrowDown')
  assert.equal(await html.getAttribute('data-design'), 'abendglut')
  await page.locator('input[name="modus"][value="hell"]').focus()
  await page.keyboard.press('ArrowDown')
  assert.equal(await html.getAttribute('data-modus'), 'dunkel')
  assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem('hallosaurus_design'))), { design: 'abendglut', modus: 'dunkel' })
  // Text on the dark Abendglut display uses the light role.
  assert.equal(await page.locator('#settings-title').evaluate(node => getComputedStyle(node).color), 'rgb(244, 231, 214)')

  assert.deepEqual(errors, [])
})
