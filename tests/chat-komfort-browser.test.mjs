import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'
import { seedPeople, testDatabase } from './support/postgres.mjs'

// The four comfort features of the chat, driven through the real schema in PGlite.
const NEW_RPCS = new Set(['hallo_chat_suchen', 'hallo_pin_setzen', 'hallo_pin_loesen', 'hallo_pins_lesen',
  'hallo_antworten', 'hallo_bezuege_lesen'])
const TABLES = new Set(['hallo_wer', 'hallo_lesen', 'hallo_beleg_lesen', 'hallo_chat_suchen', 'hallo_pins_lesen', 'hallo_bezuege_lesen'])
const SCALARS = new Set(['hallo_schreiben', 'hallo_antworten'])
const VOIDS = new Set(['hallo_pin_setzen', 'hallo_pin_loesen'])

async function say(pg, key, text, kanal = 'projekt-a') {
  const { rows: [row] } = await pg.query('select id from public.hallo_schreiben($1,$2,null,null,$3)', [key, text, kanal])
  return Number(row.id)
}

// One server and browser for the whole file; every test gets its own context and database.
let server, browser
before(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), logLevel: 'error',
    cacheDir: 'node_modules/.vite/chat-komfort-browser',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://komfort.example.invalid"', 'import.meta.env.VITE_SUPABASE_ANON': '"fixture"' },
  })
  await server.listen()
  browser = await launchBrowser()
})
after(async () => {
  await browser?.close()
  await server?.close()
})

async function session(t, { ohneNeueFunktionen = false, uhr = false } = {}) {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  const context = await browser.newContext({ viewport: { width: 390, height: 760 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
  t.after(() => context.close())
  await context.routeWebSocket(/\/realtime\//, () => {})
  await context.route(/\/storage\/v1\//, route => route.fulfill({ json: { Key: 'hallosaurus/Anna/bild.png', Id: 'bild' } }))
  // stoerung: the call fails; verloren: it is carried out, but its answer is lost once.
  const calls = [], stoerung = new Set(), verloren = new Set()
  await context.route(/\/rest\/v1\//, async route => {
    const req = route.request()
    const method = new URL(req.url()).pathname.split('/').at(-1)
    calls.push(method)
    if (stoerung.has(method)) return route.fulfill({ status: 500, json: { message: 'Server nicht erreichbar' } })
    if (ohneNeueFunktionen && NEW_RPCS.has(method)) {
      return route.fulfill({ status: 404, json: { code: 'PGRST202', message: 'Could not find the function' } })
    }
    if (!TABLES.has(method) && !SCALARS.has(method) && !VOIDS.has(method)) {
      return route.fulfill({ json: method === 'app_config' ? null : [] })
    }
    const args = Object.entries(req.postDataJSON() ?? {})
    for (const [key] of args) assert.match(key, /^p_[a-z_]+$/)
    const slots = args.map(([key], i) => key + ' => $' + (i + 1)).join(',')
    const values = args.map(([, v]) => v)
    try {
      if (VOIDS.has(method)) {
        await pg.query('select public.' + method + '(' + slots + ')', values)
        return route.fulfill({ status: 204, body: '' })
      }
      const { rows } = await pg.query('select to_jsonb(r) as value from public.' + method + '(' + slots + ') r', values)
      const result = rows.map(r => r.value)
      if (verloren.delete(method)) return await route.fulfill({ status: 500, json: { message: 'Server nicht erreichbar' } })
      await route.fulfill({ json: SCALARS.has(method) ? result[0] ?? null : result })
    } catch (error) {
      await route.fulfill({ status: 400, json: { message: error.message } })
    }
  })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  if (uhr) await page.clock.install()
  return { pg, page, errors, calls, stoerung, verloren, url: server.resolvedUrls.local[0] }
}

/** Adds n numbered copies of message id, with the same sender and channel. */
async function bulk(pg, id, n, text) {
  await pg.query(`insert into public.chat_messages (teilnehmer_id, user_name, art, message, kanal)
    select m.teilnehmer_id, m.user_name, m.art, $2 || ' ' || g, m.kanal
    from public.chat_messages m, generate_series(1, $3::int) g where m.id = $1`, [id, text, n])
}
const anzeige = (page, selector) => page.locator(selector).evaluate(node => getComputedStyle(node).display)
const hatFokus = locator => locator.evaluate(node => node === document.activeElement)

async function open(s) {
  await s.page.goto(s.url, { waitUntil: 'load', timeout: 30000 })
  const key = s.page.locator('#identity-key')
  if (await key.isVisible()) {
    await key.fill('fixture-Anna')
    await s.page.locator('#identity-form button').click()
  }
  await s.page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  await s.page.locator('#nav-chat').click()
}

const row = (page, id) => page.locator(`#messages [data-message-id="${id}"]`)
// With a mouse the actions appear while the message is hovered.
async function act(page, id, name) {
  await row(page, id).hover()
  await row(page, id).getByRole('button', { name }).click()
}
const atBottom = page => page.locator('#messages').evaluate(box => box.scrollHeight - box.scrollTop - box.clientHeight < 60)
const inView = (page, selector) => page.locator(selector).evaluate(node => {
  const box = document.getElementById('messages').getBoundingClientRect()
  const r = node.getBoundingClientRect()
  return r.top >= box.top - 2 && r.top < box.bottom
})

test('opening a chat with unread messages shows a divider and jumps there; the end button leads down', async t => {
  const s = await session(t)
  for (let i = 1; i <= 8; i++) await say(s.pg, 'fixture-Ben', 'Alt ' + i)
  await open(s)
  await row(s.page, 8).waitFor()
  assert.equal(await s.page.locator('.msg-neu-trenner').count(), 0, 'the first visit counts everything as read')
  await s.page.locator('#nav-home').click()
  const first = await say(s.pg, 'fixture-Ben', 'Neu 1')
  for (let i = 2; i <= 30; i++) await say(s.pg, 'fixture-Ben', 'Neu ' + i + ' mit etwas mehr Text, damit die Liste länger wird')
  await open(s)
  const divider = s.page.locator('.msg-neu-trenner')
  await divider.waitFor()
  assert.match(await divider.textContent(), /^Neu seit \d\d:\d\d$/)
  assert.equal(await divider.evaluate(node => node.nextElementSibling?.dataset.messageId), String(first))
  await s.page.waitForTimeout(200)
  assert.equal(await inView(s.page, '.msg-neu-trenner'), true)
  assert.equal(await atBottom(s.page), false)
  const end = s.page.getByRole('button', { name: 'Zum Ende' })
  await end.click()
  await end.waitFor({ state: 'hidden' })
  assert.equal(await atBottom(s.page), true)
  await open(s)
  await row(s.page, first).waitFor()
  // Without unread messages the chat opens at its end as before (main.js scrolls there smoothly).
  await s.page.waitForFunction(() => { const box = document.getElementById('messages'); return box.scrollHeight - box.scrollTop - box.clientHeight < 60 })
  assert.equal(await s.page.locator('.msg-neu-trenner').count(), 0, 'seen messages stay read after a restart')
  assert.deepEqual(s.errors, [])
})

test('messages arriving while another app is open are marked when the chat comes back', async t => {
  const s = await session(t, { uhr: true })
  for (let i = 1; i <= 20; i++) await say(s.pg, 'fixture-Ben', 'Alt ' + i + ' mit etwas mehr Text, damit die Liste länger wird')
  await open(s)
  await row(s.page, 20).waitFor()
  await s.page.locator('#nav-home').click()
  const first = await say(s.pg, 'fixture-Ben', 'Während du weg warst')
  await s.page.clock.runFor(31000)
  await row(s.page, first).waitFor({ state: 'attached' })
  await s.page.locator('#nav-chat').click()
  await s.page.clock.runFor(500)
  await s.page.locator('.msg-neu-trenner').waitFor()
  assert.equal(await s.page.locator('.msg-neu-trenner').evaluate(node => node.nextElementSibling?.dataset.messageId), String(first))
  assert.deepEqual(s.errors, [])
})

test('an announced jump to a source gets the search out of the way and is not scrolled away', async t => {
  const s = await session(t)
  const first = await say(s.pg, 'fixture-Ben', 'Quelle')
  await bulk(s.pg, first, 40, 'Danach mit etwas mehr Text, damit die Liste länger wird')
  await open(s)
  await row(s.page, first).waitFor()
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  // Released synchronously: the jump that follows must find the messages on screen.
  assert.deepEqual(await s.page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('hallosaurus-quelle'))
    return [document.getElementById('komfort-suche').hidden, document.getElementById('messages').offsetHeight > 0]
  }), [true, true])
  await s.page.locator('#nav-home').click()
  await s.page.evaluate(id => localStorage.setItem('hallosaurus_gelesen_projekt-a', String(id)), first)
  await s.page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('hallosaurus-quelle'))
    document.getElementById('nav-chat').click()
  })
  await s.page.locator('.msg-neu-trenner').waitFor()
  await s.page.waitForFunction(() => { const box = document.getElementById('messages'); return box.scrollHeight - box.scrollTop - box.clientHeight < 60 })
  assert.equal(await inView(s.page, '.msg-neu-trenner'), false, 'the marker is placed without moving the view')
  assert.deepEqual(s.errors, [])
})

test('a jump to a source out of the search leaves the unread ones unread', async t => {
  const s = await session(t, { uhr: true })
  const first = await say(s.pg, 'fixture-Ben', 'Quelle')
  await bulk(s.pg, first, 40, 'Danach mit etwas mehr Text, damit die Liste länger wird')
  await open(s)
  await row(s.page, first).waitFor({ state: 'attached' })
  await s.page.clock.runFor(1000)
  await s.page.waitForFunction(() => { const box = document.getElementById('messages'); return box.scrollHeight - box.scrollTop - box.clientHeight < 60 })
  await s.page.clock.runFor(1000)
  const stand = () => s.page.evaluate(() => Number(localStorage.getItem('hallosaurus_gelesen_projekt-a')))
  const gelesen = await stand()
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  const neu = await say(s.pg, 'fixture-Ben', 'Neu während der Suche, mit einer\nzweiten\nund dritten Zeile')
  await s.page.clock.runFor(31000)
  await row(s.page, neu).waitFor({ state: 'attached' })
  // What main.js does for a message in the list: it announces the jump and moves in the next frame.
  await s.page.evaluate(id => {
    window.dispatchEvent(new CustomEvent('hallosaurus-quelle'))
    requestAnimationFrame(() => document.querySelector(`#messages [data-message-id="${id}"]`).scrollIntoView({ block: 'center' }))
  }, first)
  await s.page.waitForTimeout(200)
  await s.page.clock.runFor(50)
  await s.page.waitForTimeout(1500)
  await s.page.clock.runFor(1000)
  await s.page.waitForTimeout(200)
  assert.equal(await inView(s.page, `#messages [data-message-id="${first}"]`), true)
  assert.equal(await stand(), gelesen, 'the line that arrived during the search is still unread')
  // Reading down to it counts as before.
  await s.page.getByRole('button', { name: 'Zum Ende' }).waitFor({ state: 'attached' })
  await s.page.locator('#messages').evaluate(box => box.scrollTo({ top: box.scrollHeight, behavior: 'instant' }))
  await s.page.waitForTimeout(200)
  await s.page.clock.runFor(1000)
  assert.equal(await stand(), neu)
  assert.deepEqual(s.errors, [])
})

test('messages behind an open sheet stay unread until it closes', async t => {
  const s = await session(t, { uhr: true })
  const old = await say(s.pg, 'fixture-Ben', 'Gelesen')
  await open(s)
  await row(s.page, old).waitFor()
  await s.page.clock.runFor(500)
  const stand = () => s.page.evaluate(() => Number(localStorage.getItem('hallosaurus_gelesen_projekt-a')))
  // The question tray opens its sheet like this: a modal dialog over the chat.
  await s.page.evaluate(() => {
    const sheet = Object.assign(document.createElement('dialog'), { id: 'blatt', textContent: 'Fragen' })
    document.body.append(sheet)
    sheet.showModal()
  })
  const first = await say(s.pg, 'fixture-Ben', 'Hinter dem Blatt')
  await s.page.clock.runFor(31000)
  await row(s.page, first).waitFor({ state: 'attached' })
  assert.equal(await stand(), old)
  await s.page.evaluate(() => document.getElementById('blatt').close())
  await s.page.clock.runFor(500)
  assert.equal(await s.page.locator('.msg-neu-trenner').evaluate(node => node.nextElementSibling?.dataset.messageId), String(first))
  assert.equal(await stand(), first)
  assert.deepEqual(s.errors, [])
})

test('search finds loaded and older messages and jumps to the hit', async t => {
  const s = await session(t)
  const old = await say(s.pg, 'fixture-Ben', 'Das Zauberwort heißt Splitt')
  for (let i = 1; i <= 230; i++) await say(s.pg, 'fixture-Anna', 'Füllung ' + i)
  const recent = await say(s.pg, 'fixture-Ben', 'Splitt liegt im Lager')
  await open(s)
  await row(s.page, recent).waitFor()
  assert.equal(await row(s.page, old).count(), 0, 'older than the loaded history')
  const lupe = s.page.getByRole('button', { name: 'Chat durchsuchen' })
  await lupe.click()
  assert.equal(await lupe.getAttribute('aria-expanded'), 'true')
  await s.page.getByRole('button', { name: 'Suche schließen' }).click()
  assert.deepEqual([await lupe.getAttribute('aria-expanded'), await hatFokus(lupe)], ['false', true])
  await lupe.click()
  await s.page.getByLabel('Suchbegriff').fill('splitt')
  const hits = s.page.locator('.komfort-treffer')
  await hits.nth(1).waitFor()
  assert.equal(await hits.count(), 2)
  assert.match(await hits.nth(0).textContent(), /Lager/)
  await hits.nth(1).click()
  await s.page.locator(`#messages [data-message-id="${old}"].msg-treffer`).waitFor()
  assert.equal(await inView(s.page, `#messages [data-message-id="${old}"]`), true)
  assert.equal(await s.page.locator('#messages [data-message-id]').count(), 232)
  assert.deepEqual(s.errors, [])
})

test('older search hits come a page at a time', async t => {
  const s = await session(t)
  const first = await say(s.pg, 'fixture-Ben', 'Reihe ganz alt')
  await bulk(s.pg, first, 129, 'Reihe')
  await bulk(s.pg, first, 210, 'Füllung')
  await open(s)
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  await s.page.getByLabel('Suchbegriff').fill('reihe')
  const hits = s.page.locator('.komfort-treffer')
  await hits.nth(99).waitFor()
  assert.equal(await hits.count(), 100)
  const more = s.page.getByRole('button', { name: 'Ältere Treffer anzeigen' })
  await more.click()
  await hits.nth(129).waitFor()
  assert.equal(await hits.count(), 130)
  assert.match(await hits.nth(129).textContent(), /ganz alt/)
  await more.waitFor({ state: 'hidden' })
  assert.equal(await s.page.locator('.komfort-suche-stand').textContent(), '130 Treffer')
  assert.deepEqual(s.errors, [])
})

test('the marker reaches back past the loaded history to the first unread message', async t => {
  const s = await session(t)
  await say(s.pg, 'fixture-Ben', 'Gelesen')
  await open(s)
  await s.page.waitForFunction(() => localStorage.getItem('hallosaurus_gelesen_projekt-a') !== null)
  const first = await say(s.pg, 'fixture-Ben', 'Erste neue')
  await bulk(s.pg, first, 230, 'Danach')
  await open(s)
  const divider = s.page.locator('.msg-neu-trenner')
  await divider.waitFor()
  assert.match(await divider.textContent(), /^Neu seit /)
  assert.equal(await divider.evaluate(node => node.nextElementSibling?.dataset.messageId), String(first))
  assert.deepEqual(s.errors, [])
})

test('loading older messages for a jump leaves the unread ones unread', async t => {
  const s = await session(t)
  const old = await say(s.pg, 'fixture-Ben', 'Weit zurück')
  await bulk(s.pg, old, 220, 'Füllung')
  await open(s)
  await s.page.waitForFunction(() => localStorage.getItem('hallosaurus_gelesen_projekt-a') !== null)
  const stand = () => s.page.evaluate(() => localStorage.getItem('hallosaurus_gelesen_projekt-a'))
  const gelesen = await stand()
  const first = await say(s.pg, 'fixture-Ben', 'Erste neue')
  await bulk(s.pg, first, 30, 'Neu mit etwas mehr Text, damit die Liste länger wird')
  await open(s)
  await s.page.locator('.msg-neu-trenner').waitFor()
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  await s.page.getByLabel('Suchbegriff').fill('weit zurück')
  const hit = s.page.locator('.komfort-treffer').first()
  await hit.waitFor()
  const bezuege = () => s.calls.filter(method => method === 'hallo_bezuege_lesen').length
  const vorher = bezuege()
  await hit.click()
  await s.page.locator(`#messages [data-message-id="${old}"].msg-treffer`).waitFor()
  assert.equal(bezuege() - vorher, 1, 'the quotes of the loaded messages are read once')
  assert.equal(await stand(), gelesen)
  assert.equal(await s.page.locator('.msg-neu-trenner').evaluate(node => node.nextElementSibling?.dataset.messageId), String(first))
  assert.deepEqual(s.errors, [])
})

test('a jump further back than the list has room for opens the message on its own', async t => {
  const s = await session(t)
  const old = await say(s.pg, 'fixture-Ben', 'Uralte Zusage')
  await bulk(s.pg, old, 1100, 'Füllung')
  await open(s)
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  await s.page.getByLabel('Suchbegriff').fill('uralte')
  await s.page.locator('.komfort-treffer').first().click()
  await s.page.locator('#source-dialog #source-content').getByText('Uralte Zusage').waitFor()
  assert.equal(await s.page.locator('#messages [data-message-id]').count(), 200)
  assert.deepEqual(s.errors, [])
})

test('up to three messages can be pinned; the bar jumps and releases', async t => {
  const s = await session(t)
  const ids = []
  for (const text of ['Eins', 'Zwei', 'Drei', 'Vier']) ids.push(await say(s.pg, 'fixture-Ben', text + ' wichtig'))
  await open(s)
  // Another module's element in the shared strip must stay as it is.
  await s.page.evaluate(() => {
    const fremd = Object.assign(document.createElement('div'), { id: 'fremd', textContent: 'Fragen' })
    const strip = document.getElementById('komfort-streifen')
    strip.append(fremd)
    strip.removeAttribute('hidden')
  })
  for (const id of ids.slice(0, 3)) {
    await act(s.page, id, 'Anheften')
    await row(s.page, id).getByRole('button', { name: 'Anheftung lösen' }).waitFor()
  }
  const items = s.page.locator('#komfort-streifen .komfort-pin')
  assert.equal(await items.count(), 3)
  await act(s.page, ids[3], 'Anheften')
  await s.page.getByText('Höchstens 3 Nachrichten sind angeheftet. Löse zuerst eine.').waitFor()
  assert.equal(await items.count(), 3)
  // A pin clicked during a search leads into the conversation, not behind the search.
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  await s.page.locator('#komfort-streifen').getByRole('button', { name: /Zwei wichtig/ }).click()
  await s.page.locator('#komfort-suche').waitFor({ state: 'hidden' })
  assert.match(await row(s.page, ids[1]).getAttribute('class'), /msg-treffer/)
  await items.filter({ hasText: 'Eins' }).getByRole('button', { name: 'Lösen' }).press('Enter')
  await s.page.waitForFunction(() => document.querySelectorAll('#komfort-streifen .komfort-pin').length === 2)
  await s.page.waitForFunction(() => document.activeElement?.closest('#komfort-streifen .komfort-pin') !== null)
  const { rows } = await s.pg.query('select nachricht_id from public.chat_pins order by nachricht_id')
  assert.deepEqual(rows.map(r => Number(r.nachricht_id)), [ids[1], ids[2]])
  await s.page.locator('#nav-home').click()
  await s.page.locator('#nav-tresor').click()
  assert.equal(await s.page.locator('#fremd').isVisible(), true)
  assert.equal(await s.page.locator('#komfort-streifen .komfort-pins').isVisible(), false, 'pins belong to the chat')
  await s.page.evaluate(() => document.getElementById('fremd').remove())
  assert.equal(await anzeige(s.page, '#komfort-streifen'), 'none', 'an emptied strip takes no room again')
  assert.deepEqual(s.errors, [])
})

test('a reply carries a quote that leads back to the original', async t => {
  const s = await session(t)
  const original = await say(s.pg, 'fixture-Ben', 'Passt die Klingelzeit von 45 Sekunden?')
  await say(s.pg, 'fixture-Ben', 'Zweite Nachricht')
  await open(s)
  await act(s.page, original, 'Antworten')
  const quote = s.page.locator('#komfort-eingabe .komfort-zitat')
  assert.match(await quote.textContent(), new RegExp('↩ #' + original + '.*Klingelzeit'))
  await s.page.locator('#msg-input').press('Escape')
  await quote.waitFor({ state: 'hidden' })
  assert.equal(await s.page.locator('#chat-view').isVisible(), true, 'Escape only drops the quote')
  assert.equal(await anzeige(s.page, '#komfort-eingabe'), 'none')
  // A neighbour's button beside the quote keeps its own width.
  await s.page.evaluate(() => document.getElementById('komfort-eingabe')
    .prepend(Object.assign(document.createElement('button'), { id: 'fremd', textContent: '?' })))
  await act(s.page, original, 'Antworten')
  assert.ok(await s.page.locator('#fremd').evaluate(node => node.offsetWidth < 80))
  await s.page.getByRole('button', { name: 'Antwort abbrechen' }).click()
  assert.equal(await hatFokus(s.page.locator('#msg-input')), true)
  await act(s.page, original, 'Antworten')
  await s.page.locator('#msg-input').fill('Ja, 45 Sekunden passen.')
  await s.page.locator('#msg-input').press('Enter')
  await quote.waitFor({ state: 'hidden' })
  const link = s.page.locator('#messages .msg-bezug')
  await link.waitFor()
  assert.match(await link.textContent(), new RegExp('^↩ #' + original + ' „Passt die Klingelzeit'))
  const { rows: [saved] } = await s.pg.query('select m.message, b.antwort_auf from public.chat_bezuege b join public.chat_messages m on m.id=b.nachricht_id')
  assert.equal(saved.message, 'Ja, 45 Sekunden passen.')
  assert.equal(Number(saved.antwort_auf), original)
  await link.click()
  assert.match(await row(s.page, original).getAttribute('class'), /msg-treffer/)
  await open(s)
  await s.page.locator('#messages .msg-bezug').waitFor()
  assert.deepEqual(s.errors, [])
})

test('a reply sent again after a lost confirmation is written once, with and without attachment', async t => {
  const s = await session(t)
  const original = await say(s.pg, 'fixture-Ben', 'Schick mir das Bild')
  await open(s)
  const quote = s.page.locator('#komfort-eingabe .komfort-zitat')
  const input = s.page.locator('#msg-input')
  await act(s.page, original, 'Antworten')
  s.verloren.add('hallo_antworten')
  await input.fill('Kommt sofort')
  await input.press('Enter')
  await s.page.getByText('Nicht gesendet: Server nicht erreichbar').waitFor()
  assert.equal(await input.inputValue(), 'Kommt sofort')
  await input.press('Enter')
  await quote.waitFor({ state: 'hidden' })
  await act(s.page, original, 'Antworten')
  s.verloren.add('hallo_antworten')
  await s.page.locator('#file-input').setInputFiles({ name: 'bild.png', mimeType: 'image/png', buffer: Buffer.from('png') })
  await s.page.locator('#send-btn').click()
  await s.page.locator('#upload-status').getByText('Bild in Projekt A nicht gesendet. Server nicht erreichbar').waitFor()
  assert.equal(await quote.isVisible(), true, 'the quote stays for the retry')
  await s.page.locator('#send-btn').click()
  await quote.waitFor({ state: 'hidden' })
  const { rows } = await s.pg.query(`select m.message, m.attachment_type, b.antwort_auf
    from public.chat_messages m left join public.chat_bezuege b on b.nachricht_id = m.id order by m.id`)
  assert.deepEqual(rows.map(r => [r.message, r.attachment_type, r.antwort_auf && Number(r.antwort_auf)]),
    [['Schick mir das Bild', null, null], ['Kommt sofort', null, original], ['', 'image/png', original]])
  assert.deepEqual(s.errors, [])
})

test('switching the channel outside the chat keeps its unread count until the chat shows it', async t => {
  const s = await session(t)
  await say(s.pg, 'fixture-Ben', 'Alt', 'projekt-b')
  const home = await say(s.pg, 'fixture-Ben', 'Hier')
  await open(s)
  await row(s.page, home).waitFor()
  await s.page.waitForFunction(() => localStorage.getItem('hallosaurus_gelesen_projekt-b') !== null)
  const first = await say(s.pg, 'fixture-Ben', 'Neu im Projekt B', 'projekt-b')
  await s.page.goto(s.url, { waitUntil: 'load', timeout: 30000 })
  const count = s.page.locator('#tresor-view .kanal[data-kanal="projekt-b"] .kanal-zahl')
  await s.page.locator('#nav-tresor').click()
  await count.getByText('1').waitFor()
  await s.page.locator('#tresor-view .kanal[data-kanal="projekt-b"]').click()
  assert.deepEqual([await count.textContent(), await count.isVisible()], ['1', true])
  await s.page.locator('#nav-home').click()
  await s.page.locator('#nav-chat').click()
  await s.page.locator('.msg-neu-trenner').waitFor()
  assert.equal(await s.page.locator('.msg-neu-trenner').evaluate(node => node.nextElementSibling?.dataset.messageId), String(first))
  await s.page.locator('#chat-view .kanal[data-kanal="projekt-b"] .kanal-zahl').waitFor({ state: 'hidden' })
  assert.deepEqual(s.errors, [])
})

test('after a restart other channels show their unread count, and a switch from the search still marks', async t => {
  const s = await session(t)
  await say(s.pg, 'fixture-Ben', 'Alt', 'projekt-b')
  const home = await say(s.pg, 'fixture-Ben', 'Hier')
  await open(s)
  await row(s.page, home).waitFor()
  await s.page.evaluate(() => localStorage.setItem('hallosaurus_gelesen_projekt-a', 'kaputt'))
  const first = await say(s.pg, 'fixture-Ben', 'Neu im Projekt B', 'projekt-b')
  await say(s.pg, 'fixture-Ben', 'Noch eins im Projekt B', 'projekt-b')
  await open(s)
  const count = s.page.locator('.kanal[data-kanal="projekt-b"] .kanal-zahl')
  await s.page.waitForFunction(() => document.querySelector('.kanal[data-kanal="projekt-b"] .kanal-zahl')?.textContent === '2')
  assert.equal(await count.isVisible(), true)
  await s.page.waitForFunction(() => /^\d+$/.test(localStorage.getItem('hallosaurus_gelesen_projekt-a')), null, { timeout: 8000 })
  const lupe = s.page.getByRole('button', { name: 'Chat durchsuchen' })
  await lupe.click()
  await lupe.focus()
  await s.page.keyboard.press('Escape')
  await s.page.locator('#komfort-suche').waitFor({ state: 'hidden' })
  assert.equal(await s.page.locator('#chat-view').isVisible(), true)
  assert.equal(await lupe.evaluate(node => node === document.activeElement), true)
  await lupe.click()
  await s.page.locator('.kanal[data-kanal="projekt-b"]').click()
  await s.page.locator('.msg-neu-trenner').waitFor()
  assert.equal(await s.page.locator('.msg-neu-trenner').evaluate(node => node.nextElementSibling?.dataset.messageId), String(first))
  assert.deepEqual(s.errors, [])
})

// What the call app (part B) does to the display: its view takes over the chat like main.js does,
// an incoming ring shows a banner fixed over the head of the display, and a running call its strip.
// With part B merged the page brings banner and strip along, hidden; on this branch alone they are
// added here. Both run inside the page, so each stands on its own.
const anrufAnsicht = () => {
  document.body.dataset.app = 'anruf'
  document.body.classList.remove('view-chat')
  document.getElementById('chat-view').classList.add('hidden')
}
const anrufBanner = () => {
  let banner = document.getElementById('anruf-banner')
  if (!banner) {
    banner = Object.assign(document.createElement('section'), { id: 'anruf-banner', textContent: 'Ben ruft an' })
    banner.style.cssText = 'position:fixed;inset:0 0 auto;height:200px;z-index:140;background:#222'
    document.body.append(banner)
  }
  banner.hidden = false
}
const anrufLeiste = () => {
  let leiste = document.getElementById('anruf-leiste')
  if (!leiste) document.body.append(leiste = Object.assign(document.createElement('div'), { id: 'anruf-leiste', textContent: 'Anruf mit Ben' }))
  leiste.hidden = false
}
const anrufVorbei = (page, id) => page.evaluate(id => { document.getElementById(id).hidden = true }, id)

test('a jump still loading gives way to a call and to a sheet opened meanwhile', async t => {
  const s = await session(t)
  const old = await say(s.pg, 'fixture-Ben', 'Uralte Zusage')
  await bulk(s.pg, old, 1100, 'Füllung')
  await open(s)
  // The hit is clicked and, in the same task, something else takes the display.
  const springenUnd = async dazwischen => {
    await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
    await s.page.getByLabel('Suchbegriff').fill('uralte')
    await s.page.locator('.komfort-treffer').first().waitFor()
    await s.page.evaluate(`document.querySelector('.komfort-treffer').click(); (${dazwischen})()`)
    await s.page.waitForFunction(() => !document.querySelector('.komfort-meldung').textContent.includes('werden geladen'))
    await s.page.waitForTimeout(300)
  }
  const quelleOffen = () => s.page.evaluate(() => document.getElementById('source-dialog').open)
  await springenUnd(anrufAnsicht)
  assert.equal(await quelleOffen(), false)
  assert.equal(await s.page.evaluate(() => document.body.dataset.app), 'anruf', 'the call view stays')
  await s.page.locator('#nav-home').click()
  await s.page.locator('#nav-chat').click()
  await springenUnd(() => {
    const sheet = Object.assign(document.createElement('dialog'), { id: 'blatt', textContent: 'Fragen' })
    document.body.append(sheet)
    sheet.showModal()
  })
  assert.equal(await quelleOffen(), false)
  assert.equal(await s.page.evaluate(() => document.getElementById('blatt').open), true, 'the sheet stays')
  await s.page.evaluate(() => document.getElementById('blatt').remove())
  await springenUnd(anrufBanner)
  assert.equal(await quelleOffen(), false, 'a modal source would take the banner buttons away')
  await s.page.getByText('Nach dem Anruf noch einmal antippen').waitFor()
  await anrufVorbei(s.page, 'anruf-banner')
  // A call already running beside the chat keeps its strip usable too.
  await s.page.evaluate(anrufLeiste)
  await springenUnd(() => {})
  assert.equal(await quelleOffen(), false, 'a modal source would take the call strip away')
  await s.page.getByText('Nach dem Anruf noch einmal antippen').waitFor()
  await anrufVorbei(s.page, 'anruf-leiste')
  await springenUnd(() => {})
  assert.equal(await quelleOffen(), true, 'without a call the message opens on its own')
  assert.deepEqual(s.errors, [])
})

test('a call that takes the display leaves the search standing', async t => {
  const s = await session(t)
  const id = await say(s.pg, 'fixture-Ben', 'Splitt liegt im Lager')
  await open(s)
  await row(s.page, id).waitFor()
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  await s.page.getByLabel('Suchbegriff').fill('splitt')
  await s.page.locator('.komfort-treffer').first().focus()
  const suche = () => s.page.evaluate(() => [document.getElementById('komfort-suche').hidden, document.querySelector('.komfort-suchfeld').value])
  await s.page.evaluate(anrufAnsicht)
  await s.page.waitForTimeout(100)
  assert.deepEqual(await suche(), [false, 'splitt'])
  await s.page.evaluate(() => document.getElementById('nav-chat').click())
  await s.page.locator('#chat-view .komfort-treffer').first().waitFor()
  assert.deepEqual(await suche(), [false, 'splitt'])
  // Leaving the call for another app ends the search as leaving the chat does.
  await s.page.evaluate(anrufAnsicht)
  await s.page.locator('#nav-home').evaluate(node => node.click())
  await s.page.waitForFunction(() => document.getElementById('komfort-suche').hidden)
  assert.deepEqual(s.errors, [])
})

test('leaving the search under a ringing banner puts the focus where it can be seen', async t => {
  const s = await session(t)
  const id = await say(s.pg, 'fixture-Ben', 'Da')
  await open(s)
  await row(s.page, id).waitFor()
  const lupe = s.page.getByRole('button', { name: 'Chat durchsuchen' })
  const eingabe = s.page.locator('#msg-input')
  await lupe.click()
  await s.page.evaluate(anrufBanner)
  await s.page.getByLabel('Suchbegriff').press('Escape')
  await s.page.locator('#komfort-suche').waitFor({ state: 'hidden' })
  assert.equal(await hatFokus(eingabe), true)
  await anrufVorbei(s.page, 'anruf-banner')
  await lupe.click()
  await s.page.evaluate(anrufBanner)
  await s.page.getByRole('button', { name: 'Suche schließen' }).evaluate(node => node.click())
  assert.equal(await hatFokus(eingabe), true)
  assert.deepEqual(s.errors, [])
})

test('lines the server writes in my name leave a reader above; what I send comes into view', async t => {
  const s = await session(t, { uhr: true })
  const first = await say(s.pg, 'fixture-Ben', 'Anfang')
  await bulk(s.pg, first, 30, 'Danach mit etwas mehr Text, damit die Liste länger wird')
  await open(s)
  await row(s.page, first).waitFor()
  await s.page.clock.runFor(1000)
  const oben = () => s.page.locator('#messages').evaluate(box => box.scrollTo({ top: 0, behavior: 'instant' }))
  await oben()
  // The end of a call and the answer to a question are written like this: under my name, from elsewhere.
  const ende = await say(s.pg, 'fixture-Anna', 'Gespräch #1 beendet')
  await s.page.clock.runFor(31000)
  await row(s.page, ende).waitFor({ state: 'attached' })
  await s.page.clock.runFor(1000)
  await s.page.waitForTimeout(600) // a smooth scroll would still be running
  assert.equal(await s.page.locator('#messages').evaluate(box => box.scrollTop), 0)
  await s.page.locator('#msg-input').fill('Von hier geschrieben')
  await s.page.locator('#msg-input').press('Enter')
  await s.page.getByText('Von hier geschrieben').waitFor({ state: 'attached' })
  await s.page.clock.runFor(1000)
  await s.page.waitForTimeout(600)
  assert.equal(await atBottom(s.page), true)
  await oben()
  await s.page.locator('#file-input').setInputFiles({ name: 'bild.png', mimeType: 'image/png', buffer: Buffer.from('png') })
  await s.page.locator('#send-btn').click()
  await s.page.locator('#attachment-preview').waitFor({ state: 'hidden' })
  await s.page.clock.runFor(31000)
  await s.page.clock.runFor(1000)
  await s.page.waitForTimeout(600)
  assert.equal(await atBottom(s.page), true)
  assert.deepEqual(s.errors, [])
})

test('a double sign-in loads and polls the chat only once', async t => {
  const s = await session(t, { uhr: true })
  const id = await say(s.pg, 'fixture-Ben', 'Einmal')
  await s.page.goto(s.url, { waitUntil: 'load', timeout: 30000 })
  await s.page.locator('#identity-key').fill('fixture-Anna')
  await s.page.evaluate(() => { const form = document.getElementById('identity-form'); form.requestSubmit(); form.requestSubmit() })
  await s.page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  await s.page.locator('#nav-chat').click()
  await row(s.page, id).waitFor()
  await s.page.clock.runFor(1000)
  await s.page.waitForTimeout(500)
  assert.equal(s.calls.filter(method => method === 'hallo_wer').length, 2, 'both sign-ins went through')
  assert.equal(s.calls.filter(method => method === 'hallo_lesen').length, 2, 'one history per channel')
  const ab = s.calls.length
  await s.page.clock.runFor(30000)
  await s.page.waitForTimeout(800)
  const runde = s.calls.slice(ab)
  assert.deepEqual([runde.filter(m => m === 'hallo_lesen').length, runde.filter(m => m === 'hallo_pins_lesen').length], [2, 1])
  // The second start still stops in presence.js (part B), which cannot subscribe twice.
  assert.deepEqual(s.errors.filter(message => !message.includes('hallosaurus-presence')), [])
})

// Contrast as WCAG measures it, from computed colours composed over the backgrounds behind.
const kontraste = () => {
  const c = document.createElement('canvas').getContext('2d')
  const rgb = s => { c.clearRect(0, 0, 1, 1); c.fillStyle = s; c.fillRect(0, 0, 1, 1); return [...c.getImageData(0, 0, 1, 1).data] }
  const misch = (v, h) => [0, 1, 2].map(i => v[i] * v[3] / 255 + h[i] * (1 - v[3] / 255))
  const grund = n => { const alle = []; for (let e = n; e; e = e.parentElement) alle.unshift(getComputedStyle(e).backgroundColor); return alle.reduce((h, s) => misch(rgb(s), h), [0, 0, 0]) }
  const L = v => v.slice(0, 3).map(x => x / 255).map(x => x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4).reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0)
  const K = (x, y) => { const [h, d] = [L(x), L(y)].sort((p, q) => q - p); return (h + 0.05) / (d + 0.05) }
  const feld = document.querySelector('.komfort-suchfeld'), innen = grund(feld), aussen = grund(feld.parentElement)
  return {
    platzhalter: K(misch(rgb(getComputedStyle(feld, '::placeholder').color), innen), innen),
    rahmen: K(misch(rgb(getComputedStyle(feld).borderTopColor), aussen), aussen),
  }
}

test('pinned state, search field and focus can be seen in every theme', async t => {
  const s = await session(t)
  const id = await say(s.pg, 'fixture-Ben', 'Wichtig: Splitt')
  await s.pg.query("select public.hallo_pin_setzen('fixture-Ben','projekt-a',$1)", [id])
  await open(s)
  await s.page.locator('.komfort-pin').waitFor()
  // The pressed pin differs in shape, not only in colour.
  const nadel = row(s.page, id).locator('.msg-pin[aria-pressed=true] svg')
  assert.notEqual(await nadel.evaluate(svg => getComputedStyle(svg).fill), 'none')
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  for (const [design, modus] of [['', ''], ['', 'hell'], ['abendglut', ''], ['abendglut', 'hell']]) {
    await s.page.evaluate(([d, m]) => {
      const wurzel = document.documentElement.dataset
      if (d) wurzel.design = d; else delete wurzel.design
      if (m) wurzel.modus = m; else delete wurzel.modus
    }, [design, modus])
    const { platzhalter, rahmen } = await s.page.evaluate(kontraste)
    assert.ok(platzhalter >= 4.5, `${design || 'brandung'} ${modus}: placeholder ${platzhalter.toFixed(2)}`)
    assert.ok(rahmen >= 3, `${design || 'brandung'} ${modus}: field border ${rahmen.toFixed(2)}`)
  }
  // The focus ring of a bar button stays inside it, so it does not reach into its neighbour.
  await s.page.getByRole('button', { name: 'Suche schließen' }).click()
  const innen = locator => locator.evaluate(node => { node.focus({ focusVisible: true }); return parseFloat(getComputedStyle(node).outlineOffset) })
  await s.page.keyboard.press('Tab')
  assert.ok(await innen(s.page.locator('.komfort-pin-sprung')) < 0)
  assert.ok(await innen(s.page.locator('.komfort-pin-los')) < 0)
  await act(s.page, id, 'Antworten')
  await s.page.keyboard.press('Tab')
  assert.ok(await innen(s.page.locator('.komfort-zitat-text')) < 0)
  assert.ok(await innen(s.page.locator('.komfort-zitat-zu')) < 0)
  // A message reached by keyboard keeps a visible focus after the short highlight.
  await s.page.locator('.komfort-pin-sprung').focus()
  await s.page.keyboard.press('Enter')
  await s.page.waitForFunction(id => document.activeElement?.dataset.messageId === String(id) && !document.activeElement.classList.contains('msg-treffer'), id)
  assert.equal(await row(s.page, id).locator('.msg-content').evaluate(node => getComputedStyle(node).outlineStyle), 'solid')
  assert.deepEqual(s.errors, [])
})

test('message numbers too large to read exactly are never sent back to the server', async t => {
  const s = await session(t)
  const klein = await say(s.pg, 'fixture-Ben', 'Klein genug')
  // Two messages past 2^53: in JSON both arrive as the same number. Then a full search page past it.
  const gross = ids => s.pg.query(`insert into public.chat_messages (id, teilnehmer_id, user_name, art, message, kanal)
    overriding system value select v.id, m.teilnehmer_id, m.user_name, m.art, v.text, m.kanal
    from public.chat_messages m, unnest($2::bigint[], $3::text[]) v(id, text) where m.id = $1`, [klein, ...ids])
  await gross([['9007199254740992', '9007199254740993'], ['Riesig eins', 'Riesig zwei']])
  await gross([Array.from({ length: 100 }, (_, i) => String(9007199254741000n + 2n * BigInt(i))),
    Array.from({ length: 100 }, () => 'Seitenfüller')])
  // Someone else's pin on a large message arrives in the bar.
  await s.pg.query("select public.hallo_pin_setzen('fixture-Ben','projekt-a','9007199254741000')")
  const gesendet = []
  s.page.on('request', request => {
    const name = request.url().match(/rpc\/(hallo_(?:pin_setzen|pin_loesen|antworten|bezuege_lesen|chat_suchen))/)?.[1]
    if (name) gesendet.push([name, request.postData() ?? ''])
  })
  await open(s)
  await row(s.page, klein).waitFor()
  const riesig = s.page.locator('#messages .msg-row', { hasText: 'Riesig' }).first()
  await riesig.waitFor()
  const meldung = s.page.getByText('zu groß, um sie genau zu lesen')
  const abweisen = async klick => {
    await klick()
    await meldung.waitFor()
    await meldung.evaluate(node => { node.textContent = ''; node.hidden = true })
  }
  await abweisen(async () => { await riesig.hover(); await riesig.getByRole('button', { name: 'Anheften' }).click() })
  await abweisen(async () => { await riesig.hover(); await riesig.getByRole('button', { name: 'Antworten' }).click() })
  assert.equal(await s.page.locator('.komfort-zitat').isVisible(), false)
  await abweisen(() => s.page.locator('.komfort-pin-sprung').click())
  await abweisen(() => s.page.locator('.komfort-pin-los').click())
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  await s.page.getByLabel('Suchbegriff').fill('Seitenfüller')
  await s.page.getByText('Ältere sind hier nicht durchsuchbar').waitFor()
  assert.equal(await s.page.getByRole('button', { name: 'Ältere Treffer anzeigen' }).isVisible(), false)
  await abweisen(() => s.page.locator('.komfort-treffer').first().click())
  await s.page.getByRole('button', { name: 'Suche schließen' }).click()
  // An ordinary number stays usable.
  await act(s.page, klein, 'Anheften')
  await s.page.locator('.komfort-pin').nth(1).waitFor()
  assert.ok(gesendet.some(([name, body]) => name === 'hallo_pin_setzen' && JSON.parse(body).p_nachricht === klein))
  assert.deepEqual(gesendet.filter(([, body]) => /90071992547\d{5}/.test(body)), [])
  assert.deepEqual(s.errors, [])
})

test('the demo key calls none of the new functions', async t => {
  const s = await session(t)
  await s.page.goto(s.url, { waitUntil: 'load', timeout: 30000 })
  await s.page.locator('#identity-key').fill('123')
  await s.page.locator('#identity-form button').click()
  await s.page.locator('#nav-chat').click()
  await s.page.locator('#msg-input').fill('Nur hier')
  await s.page.locator('#msg-input').press('Enter')
  await s.page.getByText('Nur hier').waitFor()
  assert.deepEqual(s.calls.filter(method => NEW_RPCS.has(method)), [])
  assert.deepEqual(s.errors, [])
})

test('a server without the new functions keeps the chat working and hides pins and replies', async t => {
  const s = await session(t, { ohneNeueFunktionen: true })
  const id = await say(s.pg, 'fixture-Ben', 'Alter Server')
  await open(s)
  await row(s.page, id).waitFor()
  await s.page.getByRole('button', { name: 'Chat durchsuchen' }).click()
  await s.page.getByLabel('Suchbegriff').fill('alter')
  await s.page.locator('.komfort-treffer').first().waitFor()
  await s.page.getByLabel('Suchbegriff').press('Escape')
  assert.equal(await row(s.page, id).getByRole('button', { name: 'Anheften' }).count(), 0)
  assert.equal(await row(s.page, id).getByRole('button', { name: 'Antworten' }).count(), 0)
  await s.page.locator('#msg-input').fill('Geht trotzdem')
  await s.page.locator('#msg-input').press('Enter')
  await s.page.getByText('Geht trotzdem').waitFor()
  assert.deepEqual(s.errors, [])
})
