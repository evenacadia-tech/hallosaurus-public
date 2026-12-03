import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'

function stripStyle(button) {
  return button.evaluate(node => {
    const style = getComputedStyle(node)
    return [style.backgroundColor, style.borderTopColor, style.borderRadius, style.paddingBlockStart, style.boxShadow]
  })
}

async function assertThemeContrasts(control) {
  const results = await control.evaluate(node => {
    const root = document.documentElement
    const previous = [root.dataset.design, root.dataset.modus]
    const swatch = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    function luminance(color) {
      swatch.fillStyle = color
      swatch.fillRect(0, 0, 1, 1)
      const linear = [...swatch.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => {
        const channel = value / 255
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
      })
      return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722
    }
    const background = element => getComputedStyle(element).backgroundColor
    function checks() {
      const style = getComputedStyle(node)
      if (node.id === 'chat-badge') return [
        ['badge on tile', style.backgroundColor, background(node.parentElement), 3],
        ['badge glyph', getComputedStyle(node, '::before').color, style.backgroundColor, 4.5],
      ]
      if (node.type === 'radio') {
        const label = getComputedStyle(node.closest('label'))
        return [
          ['selected radio', style.accentColor, label.backgroundColor, 3],
          ['selected option edge', label.borderTopColor, background(node.closest('article')), 3],
        ]
      }
      if (node.matches('[role="tab"]')) {
        const edge = style.boxShadow.match(/rgba?\([^)]*\)/)?.[0] ?? style.backgroundColor
        return [['selected tab edge', edge, background(node.parentElement), 3]]
      }
      return [
        ['field edge on fill', style.borderTopColor, style.backgroundColor, 3],
        ['field edge on surface', style.borderTopColor, background(node.closest('article, dialog')), 3],
      ]
    }
    const result = []
    for (const design of ['brandung', 'abendglut']) {
      for (const mode of ['hell', 'dunkel']) {
        root.dataset.design = design
        root.dataset.modus = mode
        for (const [label, foreground, backgroundColor, minimum] of checks()) {
          const light = [foreground, backgroundColor].map(luminance)
          result.push({ design, mode, label, minimum, ratio: (Math.max(...light) + 0.05) / (Math.min(...light) + 0.05) })
        }
      }
    }
    root.dataset.design = previous[0]
    root.dataset.modus = previous[1]
    return result
  })
  for (const { design, mode, label, ratio, minimum } of results) {
    assert.ok(ratio >= minimum, `${design} ${mode}, ${label}: ${ratio.toFixed(2)}:1`)
  }
}

async function assertOuterFocus(page, control, ring = control) {
  await page.keyboard.press('Tab')
  await control.focus()
  assert.equal(await control.evaluate(node => node.matches(':focus-visible')), true)
  assert.equal(await ring.evaluate(node => {
    const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(node)
    return outlineStyle === 'solid' && parseFloat(outlineWidth) >= 2 && parseFloat(outlineOffset) > 0
  }), true)
}

async function assertCheckboxTarget(checkbox) {
  assert.equal(await checkbox.evaluate(node => {
    const { width, height } = node.closest('label').getBoundingClientRect()
    return width >= 24 && height >= 24
  }), true)
}

test('questions stay in the drawer until both people answer and humans can create their own', async t => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), logLevel: 'error',
    cacheDir: 'node_modules/.vite/fragen-browser',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://fragen.example.invalid"',
      'import.meta.env.VITE_SUPABASE_ANON': '"fixture"' },
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())

  const createdAt = '2026-12-02T18:45:00.000Z'
  const question = {
    id: 21, kanal: 'projekt-a', von: 'Claude (Ben)', von_art: 'claude', darf_erledigen: false, an: 'beide',
    frage: 'Wann testen wir?', optionen: ['Heute', 'Morgen'], mehrfach: false,
    dringlichkeit: 'blockiert', status: 'offen', antworten: {}, erstellt_am: createdAt, bezug_nachricht: 9,
  }
  const records = [question]
  const writes = []
  let releaseFirstAnswer
  const firstAnswer = new Promise(resolve => { releaseFirstAnswer = resolve })
  t.after(() => releaseFirstAnswer())
  let releaseKanalA
  const kanalA = new Promise(resolve => { releaseKanalA = resolve })
  t.after(() => releaseKanalA())
  const storedQuestions = new Map()
  async function fakeBackend() {
    const context = await browser.newContext({ viewport: { width: 368, height: 760 }, serviceWorkers: 'block' })
    await context.routeWebSocket(/\/realtime\//, () => {})
    await context.route(/\/rest\/v1\//, route => respond(route))
    return context
  }
  async function respond(route) {
    const request = route.request()
    const name = new URL(request.url()).pathname.split('/').at(-1)
    const args = request.postDataJSON() || {}
    const person = args.p_schluessel === 'fixture-ben' ? 'Ben' : 'Anna'
    let data = []
    if (name === 'app_config') data = null
    if (name === 'hallo_wer') data = [{ name: person, art: 'mensch' }]
    if (name === 'hallo_beleg_lesen' && args.p_id === 9) data = [{
      id: 9, user_name: 'Ben', art: 'mensch', message: 'Der Testplan liegt bereit.', created_at: createdAt,
    }]
    if (name === 'hallo_fragen_lesen') {
      if (args.p_kanal === 'projekt-a') await kanalA
      const channel = records.filter(record => record.kanal === args.p_kanal)
      const open = channel.filter(record => record.status === 'offen')
      data = {
        fragen: args.p_ansicht === 'beantwortet' ? channel.filter(record => record.status !== 'offen') : open,
        offen: open.length,
        anMich: open.filter(record => [person, 'beide'].includes(record.an) && !record.antworten[person]).length,
        mehr: false,
      }
    }
    if (name === 'hallo_frage_beantworten') {
      writes.push(args)
      if (writes.length === 1) {
        await firstAnswer
        return route.fulfill({ status: 503, json: { message: 'Fixture reply lost' } })
      }
      question.antworten[person] = { auswahl: args.p_auswahl, text: args.p_text, am: createdAt }
      if (question.antworten.Anna && question.antworten.Ben) question.status = 'beantwortet'
      data = question
    }
    if (name === 'hallo_frage_stellen') {
      writes.push(args)
      if (storedQuestions.has(args.p_vorgang)) return route.fulfill({ json: storedQuestions.get(args.p_vorgang) })
      const created = {
        id: 22 + storedQuestions.size, kanal: args.p_kanal, von: person, von_art: 'mensch', darf_erledigen: true, an: args.p_an,
        frage: args.p_frage, optionen: args.p_optionen, mehrfach: args.p_mehrfach, dringlichkeit: args.p_dringlichkeit,
        status: 'offen', antworten: {}, erstellt_am: createdAt,
      }
      storedQuestions.set(args.p_vorgang, created)
      records.push(created)
      return route.fulfill({ status: 503, json: { message: 'Fixture response lost after successful write' } })
    }
    if (name === 'hallo_frage_erledigen') {
      const record = records.find(record => record.id === args.p_id)
      record.status = 'hinfaellig'
      data = record
    }
    await route.fulfill({ json: data })
  }
  const context = await fakeBackend()
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(new URL('#projekt-b', server.resolvedUrls.local[0]).href, { waitUntil: 'load', timeout: 30000 })
  await page.evaluate(() => {
    if (!document.getElementById('anruf-leiste')) {
      const strip = document.createElement('div')
      strip.id = 'anruf-leiste'
      strip.hidden = true
      strip.style.cssText = 'position:fixed;inset:0 0 auto;z-index:140'
      strip.innerHTML = '<button type="button">Auflegen</button>'
      document.body.append(strip)
    }
    if (document.getElementById('anruf-banner')) return
    const banner = document.createElement('section')
    banner.id = 'anruf-banner'
    banner.hidden = true
    banner.style.cssText = 'position:fixed;inset:0 0 auto;z-index:140;min-height:128px;padding:70px 16px 0'
    banner.innerHTML = '<button type="button">Ablehnen</button><button type="button">Annehmen</button>'
    document.body.append(banner)
  })
  await page.locator('#identity-key').fill('fixture-human')
  await page.locator('#identity-form button').click()
  await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  await page.locator('#nav-chat').click()

  const openButton = page.locator('#komfort-kopf').getByRole('button', { name: /Fragen/ })
  const strip = page.locator('#komfort-streifen').getByRole('button', { name: /1 offene Frage/ })
  await openButton.waitFor()
  releaseKanalA()
  const badge = page.locator('#chat-badge.frage')
  await badge.waitFor({ state: 'attached' })
  assert.match(await badge.evaluate(node => getComputedStyle(node, '::before').content), /\?/)
  await assertThemeContrasts(badge)
  await strip.waitFor({ state: 'hidden' })
  await page.locator('#komfort-streifen').waitFor({ state: 'hidden' })
  await page.locator('[data-kanal=projekt-a]').click()
  await strip.waitFor()
  const chatStrip = await stripStyle(strip)
  const drawer = page.getByRole('dialog', { name: /Fragen?/ })
  await page.locator('#nav-home').click()
  await page.locator('#nav-tresor').click()
  assert.deepEqual(await stripStyle(strip), chatStrip, 'the workspace keeps the chat strip colors and spacing')
  await strip.click()
  await drawer.getByRole('heading', { name: 'Fragen · Projekt A' }).waitFor()
  await drawer.getByRole('button', { name: 'Neue Frage' }).click()
  await drawer.getByRole('heading', { name: 'Neue Frage · Projekt A' }).waitFor()
  assert.equal(await drawer.getByRole('textbox', { name: 'Frage', exact: true })
    .evaluate(node => document.activeElement === node), true)
  await assertCheckboxTarget(drawer.getByRole('checkbox', { name: 'Blockiert' }))
  await drawer.getByRole('button', { name: 'Zurück' }).click()
  await drawer.getByRole('tab', { name: 'Offen (1)', exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await drawer.waitFor({ state: 'hidden' })
  await page.locator('#nav-home').click()
  await page.locator('#nav-chat').click()
  await page.locator('#komfort-streifen').evaluate(container => {
    const pins = document.createElement('button')
    pins.id = 'fixture-pins'
    pins.textContent = 'Angeheftet'
    container.append(pins)
  })

  await assertOuterFocus(page, openButton)
  await openButton.click()
  await drawer.waitFor()
  await drawer.getByText('Wann testen wir?', { exact: true }).waitFor()
  await drawer.getByRole('tabpanel', { name: 'Offen (1)', exact: true }).getByText('Blockiert', { exact: true }).waitFor()
  await drawer.getByText('✦ Claude (Ben)', { exact: true }).waitFor()
  assert.equal(await drawer.locator('time').first().getAttribute('datetime'), createdAt)
  assert.equal(await drawer.getByRole('button', { name: 'Hinfällig', exact: true }).count(), 0)
  await page.locator('#fixture-pins').focus()
  assert.equal(await drawer.isVisible(), true)
  await page.locator('#messages').evaluate(box => {
    const search = document.createElement('input')
    search.type = 'search'
    search.id = 'fixture-under-drawer'
    box.before(search)
  })
  const search = page.locator('#fixture-under-drawer')
  await search.focus()
  await drawer.waitFor({ state: 'hidden' })
  assert.equal(await search.evaluate(node => document.activeElement === node), true)
  await search.evaluate(node => node.remove())
  await openButton.click()
  const today = drawer.getByRole('radio', { name: 'Heute' })
  await today.waitFor()
  await today.check()
  await assertThemeContrasts(today)
  const activeTab = drawer.getByRole('tab', { name: 'Offen (1)', exact: true })
  await assertThemeContrasts(activeTab)
  await assertOuterFocus(page, activeTab)
  await assertOuterFocus(page, today, today.locator('..'))
  assert.equal(await today.evaluate(node => getComputedStyle(node).outlineStyle), 'none')
  const freeAnswer = drawer.getByRole('textbox', { name: /Eigene Antwort/ })
  await assertThemeContrasts(freeAnswer)
  await freeAnswer.fill('Ab 19 Uhr')
  await assertOuterFocus(page, drawer.getByRole('button', { name: 'Senden', exact: true }))

  // C1 can run by itself too. In that case put a stand-in at the integrated handset's position.
  const handsetId = await page.evaluate(() => {
    const handset = document.getElementById('chat-call-btn')
    if (handset) return handset.id
    const standIn = document.createElement('button')
    standIn.id = 'fixture-chat-call-btn'
    standIn.className = 'anruf-knopf'
    standIn.textContent = 'Anrufen'
    document.querySelector('#chat-view > header').append(standIn)
    return standIn.id
  })
  const handset = page.locator('#' + handsetId)
  await handset.click({ trial: true })
  await handset.focus()
  assert.equal(await handset.evaluate(node => document.activeElement === node), true)
  assert.equal(await drawer.evaluate(node => node.matches(':modal')), false)
  await freeAnswer.focus()
  const incoming = page.locator('#anruf-banner')
  await incoming.evaluate(node => { node.hidden = false })
  await incoming.getByRole('button', { name: 'Ablehnen' }).click({ trial: true })
  await incoming.getByRole('button', { name: 'Annehmen' }).click({ trial: true })
  await drawer.waitFor({ state: 'hidden' })
  await openButton.evaluate(node => node.click())
  assert.equal(await page.locator('#fragen-dialog').evaluate(node => node.open), false)
  await incoming.evaluate(node => { node.hidden = true })
  await openButton.click()
  await today.waitFor()
  assert.equal(await freeAnswer.inputValue(), 'Ab 19 Uhr')

  await page.locator('[data-kanal=projekt-b]').click()
  await drawer.waitFor({ state: 'hidden' })
  await page.locator('[data-kanal=projekt-a]').click()
  await openButton.click()
  await today.waitFor()
  assert.equal(await today.isChecked(), true)
  assert.equal(await freeAnswer.inputValue(), 'Ab 19 Uhr')
  assert.deepEqual(writes, [])
  await drawer.getByRole('button', { name: 'Senden', exact: true }).click()
  await drawer.getByRole('tab', { name: 'Beantwortet' }).click()
  await drawer.getByText(/keine beantworteten Fragen/i).waitFor()
  await drawer.getByRole('tab', { name: /Offen/ }).click()
  await drawer.getByRole('radio', { name: 'Heute' }).waitFor()
  releaseFirstAnswer()
  await drawer.getByText(/Antwort konnte nicht gespeichert werden/).waitFor()
  assert.equal(await drawer.getByRole('textbox', { name: /Eigene Antwort/ }).inputValue(), 'Ab 19 Uhr')
  await drawer.getByRole('button', { name: 'Senden', exact: true }).press('Enter')
  await drawer.getByText(/wartet auf Ben/i).waitFor()
  assert.equal(await drawer.getByRole('article', { name: 'Wann testen wir?' })
    .evaluate(node => document.activeElement === node), true)
  await drawer.getByText(/Ab 19 Uhr/).waitFor()
  assert.equal(await drawer.getByRole('button', { name: 'Senden', exact: true }).count(), 0)
  assert.deepEqual(writes[0], {
    p_schluessel: 'fixture-human', p_kanal: 'projekt-a', p_id: 21, p_auswahl: ['Heute'], p_text: 'Ab 19 Uhr',
  })
  assert.deepEqual(writes[1], writes[0])
  await page.locator('#chat-badge.frage').waitFor({ state: 'detached' })
  await drawer.getByRole('tab', { name: 'Beantwortet' }).click()
  await drawer.getByText(/keine beantworteten Fragen/i).waitFor()
  await page.keyboard.press('Escape')
  await drawer.waitFor({ state: 'hidden' })
  assert.equal(await openButton.evaluate(button => button === document.activeElement), true)
  await page.locator('#nav-home').click()
  await page.locator('#nav-tresor').click()
  await strip.click()
  const source = drawer.getByRole('button', { name: /Zur Nachricht #9/ })
  const callStrip = page.locator('#anruf-leiste')
  await callStrip.evaluate(node => { node.hidden = false })
  await source.click()
  await drawer.getByText('Nach dem Anruf noch einmal „Zur Nachricht“ wählen.').waitFor()
  await page.locator('#source-dialog').waitFor({ state: 'hidden' })
  await callStrip.getByRole('button', { name: 'Auflegen', exact: true }).click({ trial: true })
  await callStrip.evaluate(node => { node.hidden = true })
  await source.click()
  await page.locator('#source-dialog').getByText('Der Testplan liegt bereit.').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('#source-dialog').waitFor({ state: 'hidden' })

  const benContext = await fakeBackend()
  const benPage = await benContext.newPage()
  benPage.setDefaultTimeout(5000)
  await benPage.goto(new URL('#projekt-a', server.resolvedUrls.local[0]).href, { waitUntil: 'load', timeout: 30000 })
  await benPage.locator('#identity-key').fill('fixture-ben')
  await benPage.locator('#identity-form button').click()
  await benPage.locator('#nav-chat').click()
  await benPage.locator('#komfort-kopf').getByRole('button', { name: /Fragen/ }).click()
  const benDrawer = benPage.getByRole('dialog', { name: /Fragen/ })
  await benDrawer.getByText('Ab 19 Uhr', { exact: false }).waitFor()
  await benDrawer.getByRole('textbox', { name: /Eigene Antwort/ }).fill('Morgen ist besser')
  await benDrawer.getByRole('button', { name: 'Senden', exact: true }).click()
  await benDrawer.getByText('Keine offenen Fragen.').waitFor()
  assert.equal(writes[2].p_schluessel, 'fixture-ben')
  await benContext.close()
  await page.locator('[data-kanal=projekt-b]').click()
  await page.locator('[data-kanal=projekt-a]').click()
  await openButton.click()
  await drawer.getByRole('tab', { name: 'Beantwortet' }).click()
  await drawer.getByText(/Morgen ist besser/).waitFor()
  await page.keyboard.press('Escape')
  await drawer.waitFor({ state: 'hidden' })
  await strip.waitFor({ state: 'hidden' })
  await page.locator('#fixture-pins').waitFor()

  await page.addStyleTag({ content: '#komfort-eingabe:not([hidden]) { display:flex; flex-direction:column; align-items:stretch }' })
  const create = page.locator('#komfort-eingabe').getByRole('button', { name: 'Frage stellen' })
  await create.waitFor()
  assert.match(await create.textContent(), /Frage stellen/)
  assert.equal(await create.evaluate(node => {
    const bounds = node.getBoundingClientRect()
    return bounds.width < node.parentElement.clientWidth / 2 && bounds.height <= 34
  }), true)
  await create.click()
  await drawer.getByRole('textbox', { name: 'Frage', exact: true }).fill('Wann öffnen wir?')
  await drawer.getByRole('button', { name: 'Antwortoption hinzufügen' }).click()
  await drawer.getByRole('textbox', { name: 'Antwortoption 1' }).fill('Heute')
  await drawer.getByRole('button', { name: 'Frage senden' }).click()
  await drawer.getByText(/keine oder zwei bis vier verschiedene Antwortoptionen/).waitFor()
  assert.equal(writes.length, 3)
  await drawer.getByRole('button', { name: 'Antwortoption hinzufügen' }).click()
  await assertCheckboxTarget(drawer.getByRole('checkbox', { name: 'Mehrfachwahl' }))
  await drawer.getByRole('button', { name: 'Antwortoption 2 entfernen' }).click()
  assert.equal(await drawer.isVisible(), true)
  assert.equal(await drawer.getByRole('button', { name: 'Antwortoption hinzufügen' })
    .evaluate(node => document.activeElement === node), true)
  await drawer.getByRole('button', { name: 'Antwortoption 1 entfernen' }).click()
  await drawer.getByRole('button', { name: 'Frage senden' }).click()
  await drawer.getByText(/Frage konnte nicht bestätigt werden/).waitFor()
  await page.keyboard.press('Escape')
  await drawer.waitFor({ state: 'hidden' })
  await page.locator('[data-kanal=projekt-b]').click()
  await page.locator('[data-kanal=projekt-a]').click()
  await create.click()
  assert.equal(await drawer.getByRole('textbox', { name: 'Frage', exact: true }).inputValue(), 'Wann öffnen wir?')
  await drawer.getByRole('button', { name: 'Frage senden' }).click()
  await drawer.getByText('Wann öffnen wir?', { exact: true }).waitFor()
  assert.deepEqual(writes[3], {
    p_schluessel: 'fixture-human', p_kanal: 'projekt-a', p_an: 'Ben', p_frage: 'Wann öffnen wir?',
    p_optionen: [], p_mehrfach: false, p_dringlichkeit: 'normal', p_vorgang: writes[3].p_vorgang,
  })
  assert.match(writes[3].p_vorgang, /^[0-9a-f-]{36}$/)
  assert.deepEqual(writes[4], writes[3])
  assert.equal(storedQuestions.size, 1)
  await drawer.getByRole('button', { name: 'Hinfällig', exact: true }).press('Enter')
  await drawer.getByText('Keine offenen Fragen.').waitFor()
  assert.equal(await drawer.getByRole('tab', { name: 'Offen', exact: true })
    .evaluate(node => document.activeElement === node), true)
  await drawer.getByRole('tab', { name: 'Beantwortet' }).click()
  await drawer.getByText('Hinfällig', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
})
