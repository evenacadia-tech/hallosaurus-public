import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'

const first = {
  revision: 1, autor: 'Ben', erstellt_am: '2026-11-25T08:00:00Z', stand: 'Erste Fassung',
  offen: 'Dateigrenze?', naechster_schritt: 'Export prüfen', zustaendig: 'Ben', belege: [],
}

test('the workbench imports a plan, reconciles simultaneous handoff edits and opens its evidence', async t => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), logLevel: 'error',
    cacheDir: 'node_modules/.vite/workbench-browser',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://workbench.example.invalid"', 'import.meta.env.VITE_SUPABASE_ANON': '"fixture"' },
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 360, height: 760 }, serviceWorkers: 'block' })
  const requests = [], errors = []
  let latest = { ...first }
  let plan
  await context.routeWebSocket(/\/realtime\//, () => {})
  await context.route(/\/rest\/v1\//, async route => {
    const request = route.request()
    const name = new URL(request.url()).pathname.split('/').pop()
    const args = request.postDataJSON() || {}
    requests.push([name,args])
    let data = []
    if (name === 'app_config') data = null
    if (name === 'hallo_wer') data = [{ name: 'Anna', art: 'mensch' }]
    if (name === 'hallo_arbeit_anlegen') {
      plan = {
        id: 4, revision: 1, titel: args.p_titel, plantext: args.p_plantext, schnittstelle: args.p_schnittstelle,
        abnahme: args.p_abnahme, startfreigabe: args.p_startfreigabe, pushfreigabe: args.p_pushfreigabe,
        zustimmungen: [], einigungen: [], status: 'aufteilung', teile: ['Claude (Anna)','Claude (Ben)'].map(claude => ({ claude, status: 'offen', revision: 1 })),
      }
      data = plan
    }
    if (name === 'hallo_arbeit_lesen') data = plan
    if (name === 'hallo_uebergabe_lesen') data = args.p_kanal === 'projekt-a' ? latest : null
    if (name === 'hallo_arbeit_belege') data = [{ id: 27, titel: 'Ben', auszug: 'Vergleichsfassung der Gesprächsnotiz' }]
    if (name === 'hallo_arbeit_beleg_lesen') data = {
      kind: 'message', id: 27, titel: 'Ben', text: 'Die Dateigrenze steht in Zeile 4.', zeit: first.erstellt_am,
    }
    if (name === 'hallo_uebergabe_speichern') {
      if (args.p_revision === 1) {
        latest = { ...first, revision: 2, stand: 'Bens Ergänzung während der Bearbeitung' }
        return route.fulfill({ status: 409, json: { code: '40001', message: 'Eine neuere Übergabe liegt vor.' } })
      }
      latest = {
        ...latest, revision: 3, stand: args.p_stand, belege: args.p_belege, offen: args.p_offen,
        naechster_schritt: args.p_naechster_schritt, zustaendig: args.p_zustaendig, autor: 'Anna',
      }
      data = latest
    }
    await route.fulfill({ json: data })
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  const entry = process.env.HALLOSAURUS_TEST_WORKBENCH_PAGE || server.resolvedUrls.local[0]
  async function signIn(key) {
    await page.goto(entry)
    await page.locator('#identity-key').fill(key)
    await page.locator('#identity-form button').click()
    await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
    await page.locator('#nav-work').click()
  }
  const dialog = page.locator('#work-view')
  await signIn('123')
  await dialog.getByText(/Im Vorführzugang leer/).waitFor()
  await dialog.getByRole('button', { name: 'Übergabe', exact: true }).click()
  assert.deepEqual(requests.filter(([name]) => name.startsWith('hallo_')), [])
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('#nav-work').evaluate(node => node === document.activeElement), true)

  await signIn('invented-anna-key')
  await dialog.getByRole('button', { name: 'Plan einstellen' }).click()
  await dialog.locator('input[type=file]').setInputFiles({ name: 'Export.md', mimeType: 'text/markdown', buffer: Buffer.from('Anhänge exportieren') })
  await dialog.getByLabel('Schnittstelle').fill('Dateiliste und Grenze')
  await dialog.getByLabel('Abnahme').fill('Ein vollständiger Export')
  await dialog.getByLabel('Beginn der Arbeit').selectOption('nein')
  await dialog.getByRole('button', { name: 'Plan für beide einstellen' }).click()
  await dialog.getByRole('heading', { name: 'Export', exact: true }).waitFor()
  const create = requests.find(([name]) => name === 'hallo_arbeit_anlegen')[1]
  assert.deepEqual([create.p_plantext, create.p_startfreigabe, create.p_pushfreigabe], ['Anhänge exportieren',false,true])
  assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), true)

  await dialog.getByRole('button', { name: 'Übergabe', exact: true }).click()
  await dialog.getByRole('button', { name: 'Übergabe bearbeiten' }).click()
  await dialog.getByLabel('Stand', { exact: true }).fill('Annas Entwurf für den Export')
  await dialog.getByText('Beleg aus dem Kanal auswählen').click()
  await dialog.getByRole('button', { name: 'Belege suchen' }).click()
  await dialog.getByRole('button', { name: /Nachricht #27.*Vergleichsfassung/ }).click()
  await dialog.getByRole('button', { name: 'Übergabe speichern' }).click()
  await dialog.getByText('Bens Ergänzung während der Bearbeitung').waitFor()
  assert.equal(await dialog.getByLabel('Stand', { exact: true }).inputValue(), 'Annas Entwurf für den Export')
  await dialog.getByRole('button', { name: 'Mit Fassung 2 abgeglichen' }).click()
  await dialog.getByLabel('Stand', { exact: true }).fill('Gemeinsam abgeglichener Export')
  await dialog.getByRole('button', { name: 'Übergabe speichern' }).click()
  await dialog.getByText('Gemeinsam abgeglichener Export').waitFor()
  assert.equal(latest.revision, 3)
  assert.deepEqual(latest.belege, [{ kind: 'message', id: 27 }])
  await dialog.getByRole('button', { name: 'Nachricht #27', exact: true }).click()
  await dialog.getByText('Die Dateigrenze steht in Zeile 4.').waitFor()

  await page.keyboard.press('Escape')
  // The project row sits above the project apps, not on the home menu.
  await page.locator('#nav-chat').click()
  await page.locator('.kanal[data-kanal=projekt-b]').click()
  await page.locator('#nav-home').click()
  await page.locator('#nav-work').click()
  await dialog.getByRole('button', { name: 'Übergabe', exact: true }).click()
  await dialog.getByText('Noch kein Arbeitsstand.').waitFor()
  assert.equal(await dialog.getByText('Gemeinsam abgeglichener Export').count(), 0)
  assert.deepEqual(errors, [])
})
