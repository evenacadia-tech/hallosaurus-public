import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const first = 'Der Export enthält alle Anhänge.', objection = 'Anhänge über 5 MB fehlen noch.', final = 'Dateien über 5 MB folgen mit Version 2.4.'
const completed = {
  id: 42, kanal: 'projekt-a', aufgabe: 'Was steht in den Versionshinweisen?', modus: 'erst_allein',
  status: 'beendet', gestellt_von: 'Anna', runden: 1, min_runden: 1, max_runden: 1, ergebnis_id: 9,
  created_at: '2026-11-24T13:00:00Z', beendet_am: '2026-11-24T13:02:00Z', bis: null,
}
const brief = {
  ziel: 'loesung', skill: 'hallosaurus-loesung', kriterien: 'Nichts zusagen, was noch fehlt.', anweisung: 'Eine Empfehlung formulieren.',
  quellen: [{ empfaenger: 'Claude (Anna)', text: 'Export mit Anhängen.' }, { empfaenger: 'Claude (Ben)', text: 'Über 5 MB fehlt noch.' }],
  ergebnis: { empfehlung: final, abwaegung: 'Große Anhänge fehlen noch.',
    aenderung: { art: 'geaendert', erstbeitrag: 100, erstfassung: first, beleg: 101, einwand: objection, endfassung: final } },
}
const posts = [first, objection, final].map((message, i) => ({
  id: 100 + i, kanal: 'projekt-a', denkrunde_id: 42, created_at: completed.created_at, art: 'claude',
  user_name: i === 1 ? 'Claude (Ben)' : 'Claude (Anna)', message,
}))

async function mockServer(context, requests) {
  let createdRound, createdBrief
  let trial, judged = false
  await context.routeWebSocket(/\/realtime\//, () => {})
  await context.route(/\/rest\/v1\//, async route => {
    const req = route.request(), name = new URL(req.url()).pathname.split('/').pop()
    const args = req.postDataJSON() || {}
    requests.push({ name, args })
    let data = []
    if (name === 'app_config') data = null
    if (name === 'hallo_wer') data = [{ name: 'Anna', art: 'mensch' }]
    if (name === 'hallo_denkrunden' && args.p_kanal === 'projekt-a') data = [createdRound, completed].filter(Boolean)
    if (name === 'hallo_denkrunde_lesen' && args.p_denkrunde === completed.id) data = posts
    if (name === 'hallo_denkrunde_briefing') data = args.p_denkrunde === completed.id ? brief : createdBrief
    if (name === 'hallo_denkrunde_vorbereiten') {
      createdRound = { ...completed, id: 43, status: 'laeuft', ergebnis_id: null, aufgabe: args.p_aufgabe, modus: args.p_modus,
        runden: 0, min_runden: args.p_min_runden, max_runden: args.p_max_runden, wartet_auf: ['Claude (Anna)', 'Claude (Ben)'] }
      createdBrief = { ...brief, kriterien: args.p_kriterien, ergebnis: null }
      data = createdRound
    }
    if (name === 'hallo_blindproben_runden') data = [completed]
    if (name === 'hallo_blindprobe_starten') {
      trial = { id: 8, runde: completed.id, aufgabe: completed.aufgabe, kriterien: brief.kriterien, budget_sek: 120,
        anweisung: 'Löse den Fall allein.', quellen: brief.quellen.map(s => s.text), solo_fuer: args.p_solo_fuer,
        start: new Date().toISOString(), ende: new Date(Date.now() + 120000).toISOString() }
      data = trial
    }
    if (name === 'hallo_blindprobe_werten') { judged = true; data = { ...trial, a: final, b: 'Der Export nimmt Anhänge mit.', bewertet: true } }
    if (name === 'hallo_blindprobe_lesen') data = { ...trial, a: final, b: 'Der Export nimmt Anhänge mit.', bewertet: judged,
      ...(judged ? { solo_ist: 'B', solo_sek: 1, duo_sek: 120, urteile: [
        { mensch: 'Anna', wahl: 'Gleichstand', solo_fakten: true, duo_fakten: true, solo_sprechbar: true, duo_sprechbar: true },
        { mensch: 'Ben', wahl: 'Duo', solo_fakten: true, duo_fakten: true, solo_sprechbar: false, duo_sprechbar: true },
      ] } : {}),
    }
    await route.fulfill({ json: data })
  })
}

async function signIn(page, entry, key) {
  await page.goto(entry)
  await page.locator('#identity-key').fill(key)
  await page.locator('#identity-form button').click()
  await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  await page.locator('#nav-rounds').click()
}

test('rehearse locally, open real evidence and start an independent round in the browser', async t => {
  const server = await createServer({
    root, logLevel: 'error', cacheDir: 'node_modules/.vite/rounds-browser', server: { host: '127.0.0.1', port: 0, hmr: false },
    define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://rounds.example.invalid"', 'import.meta.env.VITE_SUPABASE_ANON': '"fixture-app-key"' },
  })
  await server.listen()
  t.after(() => server.close())
  // Also run this test against a built file:// page by passing its URL.
  const entry = process.env.HALLOSAURUS_TEST_ROUND_PAGE || server.resolvedUrls.local[0]
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 320, height: 700 }, serviceWorkers: 'block' })
  const requests = [], errors = []
  await mockServer(context, requests)
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  await signIn(page, entry, '123')
  assert.equal(await page.locator('#rounds-scroll').evaluate(el => el.scrollWidth <= el.clientWidth), true)
  assert.equal(await page.locator('#round-list').innerText(), 'Noch keine Denkrunden in diesem Kanal.')
  assert.equal(await page.locator('#round-new').isDisabled(), true)
  await page.locator('#round-rehearse').click()
  assert.match(await page.locator('#round-stage-meta').innerText(), /Erfundenes Beispiel/)
  await page.locator('#stage-next').click()
  assert.match(await page.locator('#round-stage-content').innerText(), /Version 2.3/)
  await page.locator('#stage-font').focus()
  await page.keyboard.press('End')
  assert.equal(await page.locator('#round-stage-content p').first().evaluate(el => getComputedStyle(el).fontSize), '48px')
  assert.equal(await page.locator('#round-stage').evaluate(el => el.scrollWidth <= el.clientWidth), true)
  for (let i = 0; i < 3; i++) await page.locator('#stage-next').click()
  assert.match(await page.locator('#round-stage-content').innerText(), /Verspricht der Satz mehr, als die Notizen decken\? Nennt er die Einschränkung/)
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('#round-stage').isVisible(), false)
  assert.equal(await page.locator('#round-rehearse').evaluate(el => el === document.activeElement), true)
  assert.deepEqual(requests.filter(r => r.name.startsWith('hallo_')), [])

  await page.setViewportSize({ width: 1000, height: 760 })
  await signIn(page, entry, 'invented-human-test-key')
  const completedCard = page.getByRole('button', { name: /#42.*Was steht in den Versionshinweisen/ })
  assert.match(await completedCard.innerText(), /1 von höchstens 1 Runde\b/)
  await completedCard.click()
  assert.match(await page.locator('#round-summary').innerText(), /1 vollständige Runde ·/)
  await page.getByRole('button', { name: 'Zum Fadenbeitrag #101' }).click()
  assert.equal(await page.evaluate(() => document.activeElement.id), 'round-message-101')
  assert.match(await page.locator('#round-briefing').innerText(), /Dateien über 5 MB folgen/)
  await page.getByRole('button', { name: 'Vortragsansicht' }).click()
  await page.locator('#stage-next').click()
  await page.locator('#stage-next').click()
  assert.match(await page.locator('#round-stage-content').innerText(), /Claude \(Anna\)/)
  assert.match(await page.locator('#round-stage-content').innerText(), /Claude \(Ben\)/)
  await page.locator('#stage-next').click()
  await page.locator('#round-stage').getByRole('button', { name: 'Zum Fadenbeitrag #101' }).click()
  assert.equal(await page.evaluate(() => document.activeElement.id), 'round-message-101')

  let releaseList
  const listGate = new Promise(resolve => { releaseList = resolve })
  const delayedList = '**/rpc/hallo_denkrunden*'
  await page.route(delayedList, async route => {
    await listGate
    await route.fulfill({ json: [completed, { ...completed, id: 44 }] })
  }, { times: 1 })
  const listRequest = page.waitForRequest(delayedList)
  await page.locator('#rounds-view .app-back').click()
  await listRequest
  assert.equal(await page.evaluate(() => document.activeElement.dataset.round), '42')
  const newRound = page.locator('#round-new')
  await newRound.focus()
  releaseList()
  await page.locator('[data-round="44"]').waitFor()
  await t.test('refreshing the list respects focus moved since going back', async () => {
    assert.ok(await newRound.evaluate(node => node === document.activeElement))
  })
  await page.locator('[data-round="44"]').click()
  await page.getByText('Diese Denkrunde ist in diesem Kanal nicht verfügbar.').waitFor()
  await page.keyboard.press('Escape')
  await t.test('Escape leaves an unavailable round from its visible overview', async () => {
    assert.ok(await page.locator('#nav-rounds').evaluate(node => node === document.activeElement))
  })
  await page.locator('#nav-rounds').click()
  await page.locator('#round-blind-list').click()
  const blind = page.locator('#round-blind')
  await blind.getByRole('button', { name: completed.aufgabe, exact: true }).click()
  await blind.getByLabel('Wer bekommt den Solo-Auftrag?').selectOption('Claude (Anna)')
  await blind.getByRole('button', { name: 'Solo-Auftrag öffnen und Zeit starten' }).click()
  await blind.getByText(/blindprobe_durchfuehren mit Probe 8/).waitFor()
  assert.equal(requests.find(r => r.name === 'hallo_blindprobe_starten').args.p_solo_fuer, 'Claude (Anna)')
  await blind.getByRole('button', { name: 'Abgabe prüfen' }).click()
  for (const letter of ['A', 'B']) {
    const answer = blind.getByRole('group', { name: 'Antwort ' + letter })
    await answer.getByLabel('Trifft sie die Fakten?').selectOption('ja')
    await answer.getByLabel('Ist sie kurz und verständlich?').selectOption('ja')
  }
  await blind.getByLabel('Welche Antwort würdest du verwenden?').selectOption('Gleichstand')
  await blind.getByRole('button', { name: 'Urteil abgeben' }).click()
  await blind.getByText(/Dein Urteil ist gespeichert/).waitFor()
  assert.doesNotMatch(await blind.innerText(), /Antwort [AB] · (Solo|Duo)/)
  await blind.getByRole('button', { name: 'Stand aktualisieren' }).click()
  await blind.getByRole('heading', { name: 'Antwort B · Solo' }).waitFor()
  await blind.getByRole('heading', { name: 'Ben · Duo' }).waitFor()
  assert.match(await blind.innerText(), /Solo · 1 Sekunde\b/)
  await page.keyboard.press('Escape')

  await page.locator('#round-new').click()
  await page.locator('#round-use-case').click()
  const form = page.locator('#round-form')
  assert.equal(await form.locator('[name=mode]').inputValue(), 'erst_allein')
  assert.equal(await form.locator('[name=goal]').inputValue(), 'loesung')
  assert.equal(await form.locator('[name=minimum]').inputValue(), '2')
  await form.getByRole('button', { name: 'Runde starten' }).click()
  await page.locator('#round-summary').getByText(/Denkrunde #43/).waitFor()
  assert.match(await page.locator('#round-summary').innerText(), /0 vollständige Runden · mindestens 2, höchstens 2/)
  await page.setViewportSize({ width: 410, height: 850 })
  await t.test('the round title and waiting status fit the 410 px display', async () => {
    const layout = await page.locator('#rounds-view header').evaluate(header => {
      const textBounds = selector => {
        const range = document.createRange()
        range.selectNodeContents(header.querySelector(selector))
        return range.getBoundingClientRect()
      }
      const title = textBounds('h1'), status = textBounds('#round-head-status'), box = header.getBoundingClientRect()
      return { separate: title.right <= status.left || title.bottom <= status.top,
        fits: status.bottom <= box.bottom && status.right <= box.right && status.top >= box.top }
    })
    assert.deepEqual(layout, { separate: true, fits: true })
  })
  const starts = requests.filter(r => r.name === 'hallo_denkrunde_vorbereiten')
  assert.equal(starts.length, 1)
  assert.match(starts[0].args.p_quelle_a, /Version 2.3/)
  assert.match(starts[0].args.p_quelle_b, /über 5 MB/)
  assert.equal(starts[0].args.p_nachweis, true)
  assert.doesNotMatch(starts[0].args.p_aufgabe, /Version 2.3/)
  assert.doesNotMatch(starts[0].args.p_kriterien, /2.3|5 MB/)
  await page.locator('.kanal[data-kanal="projekt-b"]').click()
  await page.getByText('Noch keine Denkrunden in diesem Kanal.').waitFor()
  assert.equal(await page.locator('#round-briefing').textContent(), '')
  assert.deepEqual(errors, [])
})
