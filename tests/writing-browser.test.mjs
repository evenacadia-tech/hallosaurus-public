import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'
import { seedPeople, testDatabase } from './support/postgres.mjs'
import { reviseExcerpt, runEditorialJob } from '../supabase/functions/deutschlehrer/worker.js'

async function writingSession(t) {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  await pg.query("select hallo_schreiben('fixture-Anna','Wir liefern große Anhänge mit Version 2.4.',null,null,'projekt-a')")
  const server = await createServer({cacheDir:'node_modules/.vite/writing-browser',logLevel:'error',
    server:{host:'127.0.0.1',port:0,hmr:false},define:{'import.meta.env.VITE_SUPABASE_URL':'"https://writing.example.invalid"','import.meta.env.VITE_SUPABASE_ANON':'"fixture"'}})
  await server.listen()
  t.after(() => server.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:390,height:820}})
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror',e => errors.push(e.message))
  await page.routeWebSocket(/\/realtime\//, () => {})
  const scalars = new Set(['hallo_stil_markieren','hallo_stil_erfassen','hallo_stil_offen','hallo_stil_vergleichsbilanz','hallo_stil_urteilen','hallo_stil_bearbeiten'])
  const tables = new Set(['hallo_wer','hallo_lesen','hallo_tresor_lesen','hallo_stil_lesen','hallo_beleg_lesen'])
  await page.route(/\/rest\/v1\//,async route => {
    const req = route.request(), method = new URL(req.url()).pathname.split('/').at(-1)
    if (!scalars.has(method) && !tables.has(method)) return route.fulfill({json: method === 'app_config' ? null : []})
    const args = Object.entries(req.postDataJSON() ?? {})
    for (const [key] of args) assert.match(key,/^p_[a-z_]+$/)
    const slots = args.map(([key],i)=>key+' => $'+(i+1)).join(',')
    try {
      const {rows} = await pg.query('select to_jsonb(r) as value from public.'+method+'('+slots+') r',args.map(([,v]) => v))
      const values = rows.map(r => r.value)
      await route.fulfill({json:scalars.has(method) ? values[0] ?? null : values})
    } catch (error) { await route.fulfill({status:400,json:{message:error.message}}) }
  })
  // Vite may start alongside several other test servers. The flow only needs the DOM and its controls.
  await page.goto(process.env.HALLOSAURUS_TEST_WRITING_PAGE || server.resolvedUrls.local[0], {
    waitUntil: 'domcontentloaded', timeout: 30000,
  })
  await page.locator('#identity-key').fill('fixture-Anna')
  await page.locator('#identity-form button').click()
  await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  // The display opens on the home menu; the chat app carries the marking buttons.
  await page.locator('#nav-chat').click()
  return { pg, page, errors }
}

test('a marked sentence becomes an approved example after independent editing, blind comparison and human correction', async t => {
  const { pg, page, errors } = await writingSession(t)
  const passage = page.getByRole('button', { name: 'Für Stilbeispiele markieren' }).first()
  await passage.focus()
  assert.equal(await passage.evaluate(node => getComputedStyle(node).opacity), '1')
  await passage.press('Enter')
  const form = page.locator('#writing-form')
  assert.equal(await form.locator('[name=excerpt]').inputValue(),'Wir liefern große Anhänge mit Version 2.4.')
  await form.getByLabel('Zielgruppe').fill('Nutzer')
  assert.equal(await form.getByLabel('Bearbeitung').inputValue(),'gegenlese')
  await form.getByLabel('Bearbeitung').selectOption('vergleich')
  await form.getByRole('button',{name:'Blindvergleich vormerken'}).click()
  await page.getByText('Wartet auf einen Formulierungsvorschlag', {exact:false}).waitFor()
  const {rows:[{id}]} = await pg.query('select id from public.stilproben')
  await pg.query("select hallo_stil_bearbeiten('fixture-Claude (Anna)','projekt-a',$1,'vorschlagen','Der Export nimmt Anhänge mit.')",[id])
  await pg.query("select hallo_stil_bearbeiten('fixture-Claude (Ben)','projekt-a',$1,'pruefen',null,$2)",[id,
    JSON.stringify({wer:'Das Team.',wann:'Keine feste Version.',verbindlichkeit:'Große Anhänge folgen später.'})])
  const token = randomUUID()
  await pg.query('select * from hallo_stil_lauf_start($1)',[token])
  await pg.query('select hallo_stil_lauf_ende($1,$2)',[token,JSON.stringify([{id,fassung:'Große Anhänge folgen mit Version 2.4.'}])])
  await page.getByRole('button',{name:'Aktualisieren',exact:true}).click()
  await page.getByRole('button',{name:'Blindvergleich beginnen'}).click()
  assert.equal(await page.getByText('Vorschlag von Claude',{exact:false}).count(),0)
  await page.getByRole('button',{name:'Beide',exact:true}).click()
  await page.getByLabel('Meine Fassung').fill('Anhänge über 5 MB folgen mit Version 2.4.')
  await page.getByRole('button',{name:'So würde ich es sagen'}).click()
  await page.getByText('Keine Textstellen in Arbeit.').waitFor()
  await page.getByRole('button',{name:'Angenommen',exact:true}).click()
  await page.getByText('Anhänge über 5 MB folgen mit Version 2.4.',{exact:true}).waitFor()
  assert.match(await page.locator('#writing-stats').textContent(),/^Dein letztes Blindurteil .*Gegenlese 1, Deutschlehrer 1/)
  await page.getByRole('button',{name:'Zur Chatnachricht'}).click()
  assert.equal(await page.locator('#messages [data-message-id]').first().evaluate(n => n === document.activeElement),true)
  await page.locator('.kanal[data-kanal=projekt-b]').click()
  await page.locator('#nav-home').click()
  await page.locator('#nav-writing').click()
  await page.getByText('Keine Textstellen in Arbeit.').waitFor()
  assert.equal(await page.getByText('Anhänge über 5 MB folgen mit Version 2.4.',{exact:true}).count(),0)
  assert.deepEqual(errors,[])
})

test('a human requests and edits an API suggestion without an active project session', async t => {
  const { pg, page, errors } = await writingSession(t)
  await page.locator('#nav-home').click()
  await page.locator('#nav-writing').click()
  await page.getByRole('button',{name:'Deutschlehrer per API',exact:true}).click()
  const form = page.locator('#writing-form')
  assert.equal(await form.getByLabel('Bearbeitung').inputValue(),'api')
  assert.ok(await form.getByText(/Der Tageslauf sendet den ausgewählten Absatz/).isVisible())
  await form.getByLabel('Fundstelle').fill('Servicehandout, Absatz 2')
  await form.getByLabel('Dokumentstand').fill('Probe 1')
  await form.getByLabel('Original').fill('Die Prüfung Ihres Belegs erfolgt durch unser Team.')
  await form.getByLabel('Zielgruppe').fill('Kundinnen und Kunden')
  await form.getByRole('button',{name:'Für API-Lauf vormerken'}).click()
  const cards = page.locator('#writing-cards')
  await cards.getByText('Für den nächsten Deutschlehrer-Lauf vorgemerkt.').waitFor()
  assert.equal(await cards.getByRole('button',{name:'Mit der Gegenlese fortfahren'}).count(),0)
  const suggestion = 'Unser Team prüft Ihren Beleg.'
  const count = await runEditorialJob({
    rpc: async (name,args) => {
      if (name === 'hallo_stil_abend_vormerken') return (await pg.query('select hallo_stil_abend_vormerken()')).rows
      if (name === 'hallo_stil_lauf_start') return (await pg.query('select * from hallo_stil_lauf_start($1)',[args.p_token])).rows
      assert.equal(name,'hallo_stil_lauf_ende')
      await pg.query('select hallo_stil_lauf_ende($1,$2)',[args.p_token,JSON.stringify(args.p_ergebnisse)])
    },
    revise: row => reviseExcerpt(row,{apiKey:'fixture',model:'fixture',request: async (url,options) => {
      assert.equal(url,'https://api.anthropic.com/v1/messages')
      const excerpt = JSON.parse(JSON.parse(options.body).messages[0].content)
      assert.deepEqual(excerpt,{textart:'Kundenhandout',zielgruppe:'Kundinnen und Kunden',absatz:'Die Prüfung Ihres Belegs erfolgt durch unser Team.'})
      return Response.json({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify({fassung:suggestion})}]})
    }}),
  })
  assert.equal(count,1)
  await page.getByRole('button',{name:'Aktualisieren',exact:true}).click()
  await cards.getByRole('heading',{name:'Vorschlag des Deutschlehrers (Claude-API)',exact:true}).waitFor()
  assert.equal(await cards.getByLabel('Meine Fassung').inputValue(),suggestion)
  assert.equal(await cards.getByRole('button',{name:'Blindvergleich beginnen'}).count(),0)
  await cards.getByLabel('Meine Fassung').fill('Wir prüfen Ihren Beleg.')
  await cards.getByRole('button',{name:'So würde ich es sagen'}).click()
  await page.getByText('Keine Textstellen in Arbeit.').waitFor()
  await page.getByRole('button',{name:'Angenommen',exact:true}).click()
  await cards.getByText('Wir prüfen Ihren Beleg.',{exact:true}).waitFor()
  assert.equal(await pg.query("select * from hallo_stil_beispiele('fixture-Ben','projekt-a','Kundenhandout')").then(r=>r.rows[0].endfassung),'Wir prüfen Ihren Beleg.')
  assert.equal(await page.locator('#writing-stats').isVisible(),false)
  assert.deepEqual(errors,[])
})

test('on an older server the API request stays in the form until the user chooses a supported method', async t => {
  const { page, pg } = await writingSession(t)
  await page.route('**/rest/v1/rpc/hallo_stil_erfassen', route => route.fulfill({
    status:404,json:{code:'PGRST202',message:'Function missing'},
  }))
  const mark = page.getByRole('button',{name:'Für Stilbeispiele markieren'}).first()
  // With a mouse the message actions are reachable while their message is hovered.
  await page.locator('.msg-row').filter({ has: mark }).first().hover()
  await mark.click()
  const form = page.locator('#writing-form')
  await form.getByLabel('Zielgruppe').fill('Nutzer')
  await form.getByLabel('Bearbeitung').selectOption('api')
  await form.getByRole('button',{name:'Für API-Lauf vormerken'}).click()
  await form.getByText(/Der gemeinsame Server braucht zuerst das Deutschlehrer-Update/).waitFor()
  assert.deepEqual((await pg.query('select id from stilproben')).rows,[])
  await form.getByLabel('Bearbeitung').selectOption('gegenlese')
  await form.getByRole('button',{name:'Aufnehmen',exact:true}).click()
  await page.getByText(/Wartet auf einen Formulierungsvorschlag/).waitFor()
  assert.deepEqual((await pg.query('select api_gewuenscht from stilproben')).rows,[{api_gewuenscht:false}])
})
