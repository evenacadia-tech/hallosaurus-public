import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'

test('a person reads the private preview and answers only the tool call selected in the workbench', async t => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), logLevel: 'error',
    cacheDir: 'node_modules/.vite/tool-requests-browser',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    define: { 'import.meta.env.VITE_SUPABASE_URL': '"https://tool-check.example.invalid"',
      'import.meta.env.VITE_SUPABASE_ANON': '"fixture"' },
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({viewport:{width:365,height:760},serviceWorkers:'block'})
  await context.routeWebSocket(/\/realtime\//, () => {})
  const decisions = []
  const request = {
    id:15, request_id:'abcde', session_label:'cf84123a', agent_name:'Claude (Anna)', tool_name:'Read',
    description:'Projektbeschreibung lesen', input_preview:'<b>Textstelle</b> \u202e Datei.md',
    expires_at:new Date(Date.now()+240_000).toISOString(), decision:null, state:'open',
  }
  await context.route(/\/rest\/v1\//, async route => {
    const req = route.request()
    const name = new URL(req.url()).pathname.split('/').at(-1)
    const args = req.postDataJSON() || {}
    let data=[]
    if (name==='app_config') data=null
    if (name==='hallo_wer') data=[{name:'Anna',art:'mensch'}]
    if (name==='hallo_werkzeug_liste' && args.p_kanal==='projekt-a') data=[request]
    if (name==='hallo_werkzeug_entscheiden') {
      decisions.push(args)
      request.state='decided'
      request.decision=args.p_decision
      data=null
    }
    await route.fulfill({json:data})
  })
  const page = await context.newPage()
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.goto(process.env.HALLOSAURUS_TEST_WORKBENCH_PAGE || server.resolvedUrls.local[0])
  await page.locator('#identity-key').fill('fixture-human')
  await page.locator('#identity-form button').click()
  await page.locator('#identity-overlay').waitFor({state:'hidden'})
  const dialog = page.locator('#work-view')
  const open = async () => {
    await page.locator('#nav-work').click()
    await dialog.getByRole('button',{name:'Werkzeuganfragen',exact:true}).click()
  }
  await open()
  await dialog.getByRole('heading',{name:'Read · abcde'}).waitFor()
  assert.equal(await dialog.locator('pre').textContent(),'<b>Textstelle</b> ⟦U+202E⟧ Datei.md')
  assert.equal(await dialog.locator('pre b').count(),0)
  assert.deepEqual(decisions,[])
  await dialog.getByRole('button',{name:'Ablehnen',exact:true}).click()
  await dialog.getByText('Entscheidung gespeichert. Die Sitzung holt sie ab.').waitFor()
  assert.deepEqual(decisions,[{p_schluessel:'fixture-human',p_kanal:'projekt-a',p_id:15,p_request_id:'abcde',p_decision:'deny'}])
  assert.equal(await dialog.getByRole('button',{name:'Einmal erlauben'}).count(),0)
  request.state='sent'
  request.description=request.input_preview=null
  await dialog.getByRole('button',{name:'Aktualisieren'}).click()
  await dialog.getByText('Entscheidung an Claude Code gesendet. Den Ausgang siehst du im Terminal.').waitFor()
  assert.equal(await dialog.locator('pre').count(),0)
  await page.keyboard.press('Escape')
  // The project row sits above the project apps, not on the home menu.
  await page.locator('#nav-chat').click()
  await page.locator('[data-kanal=projekt-b]').click()
  await page.locator('#nav-home').click()
  await open()
  await dialog.getByText('Für dich liegen in diesem Kanal keine Werkzeuganfragen vor.').waitFor()
  assert.deepEqual(errors,[])
})
