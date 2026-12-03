import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { launchBrowser } from './support/browser.mjs'

// Acceptance of part B by part A. Two
// browser contexts with their own keys talk through PGlite, the fixture realtime and the LiveKit
// stand-in from the shared helpers (docs/anrufe.md 7a). The helpers are used as they are.
// UI names of part B: #chat-call-btn,
// #anruf-view, #anruf-leiste and the buttons "Annehmen", "Auflegen" and "Zurück".
//
// The test skips while part B or a helper is missing; in this repository every prerequisite is there,
// so a skip means something is broken.
const VORAUSSETZUNGEN = [
  'src/anruf/zustand.js',
  // Part B's call view; without it the test skips.
  'src/anruf/ansicht.js',
  'tests/support/anruf-umgebung.mjs',
  'tests/support/livekit-ersatz.mjs',
  'tests/support/livekit-ersatz-client.js',
]
const fehlt = VORAUSSETZUNGEN.filter(pfad => !existsSync(new URL('../' + pfad, import.meta.url)))
const skip = fehlt.length ? `Voraussetzung von Teil B fehlt in diesem Branch: ${fehlt.join(', ')}` : false
// Stage 2 needs part B's "Nur wir" and thread as well.
const fehlt2 = [...fehlt, ...['src/anruf/nurwir.js', 'src/anruf/faden.js'].filter(pfad => !existsSync(new URL('../' + pfad, import.meta.url)))]
const skip2 = fehlt2.length ? `Voraussetzung von Teil B (Stufe 2) fehlt in diesem Branch: ${fehlt2.join(', ')}` : false
const CALL_RPC = /\/rpc\/hallo_gespraech_|\/functions\/v1\/gespraech-token/

async function warten(pruefen, text, ms = 10000) {
  const ende = Date.now() + ms
  for (;;) {
    const wert = await pruefen()
    if (wert) return wert
    if (Date.now() > ende) assert.fail(text)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

async function aufbauen(t) {
  const { anrufUmgebung } = await import('./support/anruf-umgebung.mjs')
  const umgebung = await anrufUmgebung(t)
  // Records the call bells in the helper's order, so a test can name the next one to drop and
  // check what it carried.
  const glocken = { liste: [], get n() { return this.liste.length } }
  await umgebung.pg.listen('fixture_realtime', nachricht => {
    const { topic, event, payload } = JSON.parse(nachricht)
    if (topic === 'hallosaurus-anruf') glocken.liste.push({ event, payload })
  })
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const db = async (sql, werte = []) => (await umgebung.pg.query(sql, werte)).rows
  return { ...umgebung, glocken, browser, db }
}

async function oeffnen(u, name, { uhr = false, geraet = false } = {}) {
  const context = await u.kontext(u.browser, name)
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const fehler = []
  const anrufe = []
  const module = [] // modules of src/anruf/ the dev browser loaded
  const raeume = [] // connections to the LiveKit stand-in: room, own name, the others seen there
  page.on('pageerror', e => fehler.push(e.message))
  page.on('request', request => {
    const pfad = new URL(request.url()).pathname
    if (CALL_RPC.test(request.url())) anrufe.push(pfad.split('/').at(-1))
    if (pfad.startsWith('/src/anruf/')) module.push(pfad)
  })
  page.on('websocket', socket => {
    if (!socket.url().startsWith(u.livekit.url)) return
    const adresse = new URL(socket.url()).searchParams
    const raum = { raum: adresse.get('room'), name: adresse.get('name'), andere: new Set() }
    raeume.push(raum)
    socket.on('framereceived', ({ payload }) => {
      let paket
      try { paket = JSON.parse(payload) } catch { return }
      if (paket.type === 'joined') for (const { name } of paket.participants) raum.andere.add(name)
      if (paket.type === 'participant-joined') raum.andere.add(paket.name)
    })
  })
  if (uhr) await page.clock.install()
  await page.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort())
  await page.goto(u.einstieg + '#projekt-b', { waitUntil: 'domcontentloaded', timeout: 30000 })
  if (name === '123') {
    await page.locator('#identity-key').fill('123')
    await page.locator('#identity-form button').click()
  }
  await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  if (geraet) await geraetEinbauen(page)
  return { page, fehler, anrufe, module, raeume }
}

// Part A's real device steering (src/desktop/codex.js) in the dev page, with stand-in media and
// native calls: it answers "Nur wir" like the app does, and its switch "Codex (Probe)" is on, so
// part B shows the stage 2 keys and waits for 'nur_wir-gesperrt' (docs/anrufe.md 7a).
async function geraetEinbauen(page) {
  await page.evaluate(async () => {
    const { beobachten, melden } = await import('/src/lib/geraet.js')
    const { codexSteuerung } = await import('/src/desktop/codex.js')
    const log = { nurWir: [], gesperrt: [], nativ: [], senden: [] }
    const medien = {
      async senden(spuren) { log.senden.push(spuren ? spuren.length : null) },
      ausgabe() {}, ausgabeSpur: () => null, async verbinden() {}, antwort() {}, abbrechen() {}, schliessen() {},
    }
    const steuerung = codexSteuerung({ beobachten, melden, medien, aufrufen: async befehl => { log.nativ.push(befehl); return null } })
    beobachten('nur_wir', nw => log.nurWir.push(nw))
    beobachten('nur_wir-gesperrt', bestaetigt => log.gesperrt.push(bestaetigt))
    steuerung.schalter(true)
    document.documentElement.dataset.codexProbe = 'an'
    window.dispatchEvent(new CustomEvent('hallosaurus-codex-probe', { detail: { an: true } }))
    window.__geraet = { log, steuerung }
  })
}
const geraetLog = ({ page }) => page.evaluate(() => JSON.parse(JSON.stringify(window.__geraet.log)))
const testsatz = ({ page }, text) => page.evaluate(text => window.__geraet.steuerung.testsatz(text), text)

// Puts the window out of sight like the × does in the app (hidden in the tray) or brings it back.
// Browser tabs of a test stay visible, so the page gets the hidden state and the events itself.
async function sichtbarkeit(page, versteckt) {
  await page.evaluate(versteckt => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => versteckt })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (versteckt ? 'hidden' : 'visible') })
    document.hasFocus = () => !versteckt
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event(versteckt ? 'blur' : 'focus'))
  }, versteckt)
}

// Anna and Ben each hold a connection to the call's room in the stand-in and saw the other there.
const imSelbenRaum = (raum, anna, ben) => [[anna, 'Anna', 'Ben'], [ben, 'Ben', 'Anna']].every(([seite, name, partner]) =>
  seite.raeume.some(r => r.raum === raum && r.name === name && r.andere.has(partner)))
const raumbild = seite => seite.raeume.map(({ raum, name, andere }) => ({ raum, name, andere: [...andere] }))

// The bell carries only numbers (docs/anrufe.md 4): exactly {tabelle, id, gespraech_id}.
const glocke = id => ({ event: 'neu', payload: { tabelle: 'gespraeche', id, gespraech_id: id } })

const imChat = async ({ page }) => {
  if (await page.locator('#nav-home').isVisible()) await page.locator('#nav-home').click()
  await page.locator('#nav-chat').click()
  await page.locator('#chat-view').waitFor()
}
const knopf = (page, name) => page.getByRole('button', { name }).filter({ visible: true }).first()

// A running call first shows #anruf-view; the bar stays hidden while the view is open. Leaving
// the view with 'Zurück' or Escape keeps the call and shows the bar.
async function ansichtVerlassen(page, weg) {
  await page.locator('#anruf-view').waitFor({ state: 'visible' })
  await page.locator('#anruf-leiste').waitFor({ state: 'hidden' })
  if (weg === 'escape') await page.keyboard.press('Escape')
  else await page.locator('#anruf-view').getByRole('button', { name: 'Zurück' }).click()
  await page.locator('#anruf-leiste').waitFor({ state: 'visible' })
}
const letztes = async u => (await u.db('select * from public.gespraeche order by id desc limit 1'))[0]
const zeilen = async (u, muster) => (await u.db('select message from public.chat_messages where message like $1', [muster])).length

test('Anna calls, Ben sees it within 2 s, accepts, and a hang-up ends the call with its duration', { skip }, async t => {
  const u = await aufbauen(t)
  const anna = await oeffnen(u, 'Anna')
  const ben = await oeffnen(u, 'Ben')
  await imChat(anna)
  const erste = u.glocken.n
  await knopf(anna.page, /anrufen/i).click()
  const annehmen = knopf(ben.page, /^Annehmen/)
  await annehmen.waitFor({ timeout: 2000 })
  const klingelt = await letztes(u)
  assert.deepEqual([klingelt.status, klingelt.anrufer, klingelt.angerufener, klingelt.kanal], ['klingelt', 'Anna', 'Ben', 'projekt-b'])
  // Delivered: the bell of the new call went out with numbers only, and Ben saw the call within
  // 2 s, long before his 30 s sync.
  assert.deepEqual(u.glocken.liste[erste], glocke(klingelt.id))

  await annehmen.click()
  await warten(async () => (await letztes(u)).status === 'laeuft', 'Das Gespräch läuft nicht.')
  await ansichtVerlassen(anna.page, 'zurueck')
  await ansichtVerlassen(ben.page, 'escape')
  // Both joined the call's own room in the LiveKit stand-in and met each other there.
  await warten(() => imSelbenRaum(klingelt.raum, anna, ben),
    `Anna und Ben sind nicht beide im Ersatzraum ${klingelt.raum}: ${JSON.stringify([raumbild(anna), raumbild(ben)])}`)
  // The dev browser loads the call module (the counter case to the standalone page).
  assert.ok(anna.module.length && ben.module.length, 'Der Dev-Browser lädt src/anruf/ nicht.')
  assert.equal(await zeilen(u, `Gespräch #${klingelt.id} begonnen%`), 1, 'genau eine Beginn-Meldung im Hauptchat')
  assert.equal((await u.db('select id from public.gespraech_beitraege where gespraech_id = $1', [klingelt.id])).length, 0, 'nichts im Faden')

  await knopf(anna.page, /^Auflegen/).click()
  const ende = await warten(async () => { const g = await letztes(u); return g.status === 'beendet' && g }, 'Das Gespräch endet nicht.')
  assert.deepEqual([ende.ende_grund, ende.beendet_von], ['aufgelegt', 'Anna'])
  const [{ message }] = await u.db('select message from public.chat_messages where message like $1', [`Gespräch #${klingelt.id} beendet%`])
  assert.match(message, /beendet · (unter 1 Min\.|\d+ Min\.)$/)
  for (const seite of [anna, ben]) await seite.page.locator('#anruf-leiste').waitFor({ state: 'hidden' })
  assert.deepEqual([...anna.fehler, ...ben.fehler], [])
})

test('when both call at once there is exactly one call, and the callee joins it', { skip }, async t => {
  const u = await aufbauen(t)
  const anna = await oeffnen(u, 'Anna')
  const ben = await oeffnen(u, 'Ben')
  await Promise.all([imChat(anna), imChat(ben)])
  await Promise.all([knopf(anna.page, /anrufen/i).click(), knopf(ben.page, /anrufen/i).click()])
  await warten(async () => (await letztes(u))?.status === 'laeuft', 'Der Gegenanruf läuft nicht als ein Gespräch.')
  assert.equal((await u.db('select id from public.gespraeche')).length, 1)
  await ansichtVerlassen(anna.page, 'escape')
  await ansichtVerlassen(ben.page, 'zurueck')
  const [gespraech] = await u.db('select raum from public.gespraeche')
  await warten(() => imSelbenRaum(gespraech.raum, anna, ben),
    `Anna und Ben sind nicht beide im Ersatzraum ${gespraech.raum}: ${JSON.stringify([raumbild(anna), raumbild(ben)])}`)
})

test('an unanswered call turns missed after the ringing time, with one line in the main chat', { skip }, async t => {
  const u = await aufbauen(t)
  const anna = await oeffnen(u, 'Anna')
  const ben = await oeffnen(u, 'Ben')
  await imChat(anna)
  await knopf(anna.page, /anrufen/i).click()
  await knopf(ben.page, /^Annehmen/).waitFor()
  const { id } = await letztes(u)
  // The 45 s ringing time is shortened in the database instead of waiting.
  await u.db("update public.gespraeche set angerufen_am = angerufen_am - interval '50 seconds' where id = $1", [id])
  await warten(async () => (await letztes(u)).status === 'verpasst', 'Der Anruf steht nicht auf verpasst.', 15000)
  assert.equal(await zeilen(u, `Verpasster Anruf #${id} · Anna an Ben`), 1)
  await knopf(ben.page, /^Annehmen/).waitFor({ state: 'hidden' })
})

test('without the first and the last bell the app catches up by its own sync and reads the end, also hidden in the tray', { skip }, async t => {
  const u = await aufbauen(t)
  const anna = await oeffnen(u, 'Anna')
  const ben = await oeffnen(u, 'Ben', { uhr: true })
  await imChat(anna)
  // Ben's window is out of sight while his bells are lost.
  await sichtbarkeit(ben.page, true)
  const erste = u.glocken.n + 1
  u.klingelAuslassen(erste)
  await knopf(anna.page, /anrufen/i).click()
  const { id } = await warten(() => letztes(u), 'Kein Gespräch angelegt.')
  await warten(() => u.glocken.n >= erste, 'Keine Klingel für den Anruf.')
  assert.deepEqual(u.glocken.liste[erste - 1], glocke(id), 'the dropped bell is the one of the new call')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(await knopf(ben.page, /^Annehmen/).isVisible(), false, 'without its bell Ben does not know the call yet')
  // Idle sync every 30 s (docs/anrufe.md 4), also while hidden: the clock runs to it, the call appears.
  await ben.page.clock.runFor(31000)
  await knopf(ben.page, /^Annehmen/).waitFor()
  // Ben brings the window up and answers.
  await sichtbarkeit(ben.page, false)
  await knopf(ben.page, /^Annehmen/).click()
  await warten(async () => (await letztes(u)).status === 'laeuft', 'Das Gespräch läuft nicht.')
  await ansichtVerlassen(ben.page, 'escape')

  // Hidden again, the last bell (the end) is lost too: the known call is closed with lesen.
  await sichtbarkeit(ben.page, true)
  const letzte = u.glocken.n + 1
  u.klingelAuslassen(letzte)
  const vorher = ben.anrufe.filter(name => name === 'hallo_gespraech_lesen').length
  await knopf(anna.page, /^Auflegen/).click()
  await warten(async () => (await letztes(u)).status === 'beendet', 'Das Gespräch endet nicht.')
  await warten(() => u.glocken.n >= letzte, 'Keine Klingel für das Ende.')
  assert.deepEqual(u.glocken.liste[letzte - 1], glocke(id), 'the dropped bell is the end of this call')
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(u.glocken.n, letzte, 'the end rang once, so no later bell tells Ben')
  await ben.page.clock.runFor(16000)
  await ben.page.locator('#anruf-leiste').waitFor({ state: 'hidden' })
  assert.ok(ben.anrufe.filter(name => name === 'hallo_gespraech_lesen').length > vorher, 'Ben reads the known call to its end')
  assert.equal(id, (await letztes(u)).id)
})

test('the demo key 123 has no voice calls: only the hint, no call RPC and no room', { skip }, async t => {
  const u = await aufbauen(t)
  const demo = await oeffnen(u, '123')
  await imChat(demo)
  await knopf(demo.page, /anrufen/i).click()
  await demo.page.getByText('Sprachgespräche laufen in der Windows-App').first().waitFor()
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.deepEqual(demo.anrufe, [])
  assert.deepEqual(demo.raeume, [])
  // Not even the call module loads for the demo key (docs/anrufe.md 7a, "Laden").
  assert.deepEqual(demo.module, [])
  assert.deepEqual(demo.fehler, [])
})

// ---- Stage 2: "Nur wir" ----

async function gespraechLaeuft(u, anna, ben) {
  await imChat(anna)
  await knopf(anna.page, /anrufen/i).click()
  await knopf(ben.page, /^Annehmen/).click()
  const gespraech = await warten(async () => { const g = await letztes(u); return g?.status === 'laeuft' && g }, 'Das Gespräch läuft nicht.')
  await ansichtVerlassen(anna.page, 'zurueck')
  await ansichtVerlassen(ben.page, 'escape')
  return gespraech
}

async function nurWirStarten(u, anna, ben) {
  const vorher = (await geraetLog(anna)).nurWir.length
  await knopf(anna.page, /^Nur wir/).click()
  // The device hears of the section at once, with the id the app made, before the server answers.
  const block = await warten(async () => (await geraetLog(anna)).nurWir.slice(vorher).find(Boolean)?.block, 'Annas Gerät bekam kein nur_wir.')
  await warten(async () => (await geraetLog(ben)).nurWir.some(n => n?.block === block), 'Bens Gerät bekam kein nur_wir.')
  await warten(async () => {
    const g = await letztes(u)
    return g.modus === 'nur_wir' && g.nur_wir_block === block && [...g.gesperrt].sort().join() === 'Anna,Ben'
  }, 'Der Abschnitt wird nicht für beide privat.')
  for (const seite of [anna, ben]) {
    const log = await geraetLog(seite)
    assert.ok(log.gesperrt.some(b => b.block === block), 'the device locked and answered this section')
    assert.equal(log.senden.at(-1) ?? null, null, 'no sound goes to Codex')
  }
  return block
}

const faden = (u, id) => u.db('select sprecher, inhalt, block, typ from public.gespraech_beitraege where gespraech_id = $1 order by gesprochen_am, id', [id])
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

test('stage 2: Nur wir reaches the device, one release writes nothing, both release one block with every sentence once', { skip: skip2 }, async t => {
  const u = await aufbauen(t)
  const anna = await oeffnen(u, 'Anna', { geraet: true })
  const ben = await oeffnen(u, 'Ben', { geraet: true })
  const { id } = await gespraechLaeuft(u, anna, ben)
  const block = await nurWirStarten(u, anna, ben)

  // Several synthetic sentences of both humans under the same section.
  for (const [seite, wort] of [[anna, 'Ahorn'], [ben, 'Birke']]) {
    for (const n of [1, 2]) { await testsatz(seite, `Satz ${n} mit Prüfwort ${wort}`); await pause(50) }
  }
  await pause(500)
  assert.deepEqual(await faden(u, id), [], 'nothing reaches the thread during Nur wir')

  await knopf(anna.page, /^Freigeben/).click()
  await warten(async () => (await letztes(u)).freigaben.includes('Anna'), 'Annas Freigabe fehlt.')
  await pause(800)
  assert.deepEqual(await faden(u, id), [], 'one release writes nothing')

  await knopf(ben.page, /^Freigeben/).click()
  await warten(async () => (await faden(u, id)).length >= 4, 'Nicht alle Sätze im Faden.')
  await pause(800)
  const zeilen = await faden(u, id)
  assert.deepEqual(zeilen.map(z => [z.sprecher, z.inhalt, z.block, z.typ]).sort(), [
    ['Anna', 'Satz 1 mit Prüfwort Ahorn', block, 'gesprochen'], ['Anna', 'Satz 2 mit Prüfwort Ahorn', block, 'gesprochen'],
    ['Ben', 'Satz 1 mit Prüfwort Birke', block, 'gesprochen'], ['Ben', 'Satz 2 mit Prüfwort Birke', block, 'gesprochen'],
  ], 'every sentence once, under the section id')
  const { bloecke } = await letztes(u)
  assert.deepEqual(bloecke.map(b => [b.block, b.status]), [[block, 'freigegeben']])
  // The private words never went to Codex: no text, no speech, and the sender stayed null.
  for (const seite of [anna, ben]) {
    const log = await geraetLog(seite)
    assert.equal(log.nativ.some(b => b === 'codex_text' || b === 'codex_sprechen'), false)
  }
  assert.deepEqual([...anna.fehler, ...ben.fehler], [])
})

test('stage 2: discarding by one human empties both buffers, and nothing of the section ever reaches the thread', { skip: skip2 }, async t => {
  const u = await aufbauen(t)
  const anna = await oeffnen(u, 'Anna', { geraet: true })
  const ben = await oeffnen(u, 'Ben', { geraet: true })
  const { id } = await gespraechLaeuft(u, anna, ben)
  const block = await nurWirStarten(u, anna, ben)
  await testsatz(anna, 'Verworfen mit Prüfwort Eibe')
  await testsatz(ben, 'Verworfen mit Prüfwort Erle')
  await knopf(ben.page, /^Verwerfen/).click()
  await warten(async () => (await letztes(u)).bloecke.some(b => b.block === block && b.status === 'verworfen'), 'Der Abschnitt wird nicht verworfen.')
  await pause(800)
  assert.deepEqual(await faden(u, id), [])
  for (const seite of [anna, ben]) {
    const gespeichert = await seite.page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))
    assert.equal(/Prüfwort (Eibe|Erle)/.test(gespeichert), false, 'no local buffer keeps the discarded sentences')
  }
})

test('stage 2: hanging up during Nur wir discards the section', { skip: skip2 }, async t => {
  const u = await aufbauen(t)
  const anna = await oeffnen(u, 'Anna', { geraet: true })
  const ben = await oeffnen(u, 'Ben', { geraet: true })
  const { id } = await gespraechLaeuft(u, anna, ben)
  const block = await nurWirStarten(u, anna, ben)
  await testsatz(anna, 'Beim Auflegen mit Prüfwort Linde')
  await knopf(anna.page, /^Auflegen/).click()
  const ende = await warten(async () => { const g = await letztes(u); return g.status === 'beendet' && g }, 'Das Gespräch endet nicht.')
  assert.deepEqual(ende.bloecke.map(b => [b.block, b.status]), [[block, 'verworfen']])
  await pause(800)
  assert.deepEqual(await faden(u, id), [])
})
