import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { launchBrowser } from './browser.mjs'

// The stop call crosses the test bridge into the same two live Rust controllers as the Git tools.
export async function clickStop(cacheDir, launch, submit, waitForHint) {
  const vite=await createServer({root:fileURLToPath(new URL('../../',import.meta.url)),mode:'desktop',
    cacheDir,logLevel:'error',server:{host:'127.0.0.1',port:0,hmr:false},
    optimizeDeps:{include:['@xterm/xterm','@xterm/addon-fit','@xterm/addon-unicode11']},
    define:{'import.meta.env.VITE_SUPABASE_URL':'"https://partner.example.invalid"','import.meta.env.VITE_SUPABASE_ANON':'"fixture"'}})
  let browser
  try {
    await vite.listen()
    browser=await launchBrowser()
    const page=await browser.newPage({viewport:{width:480,height:790}})
    await page.exposeFunction('stopNative',submit)
    await page.addInitScript(launch=>{
      class Channel {}
      window.__TAURI__={window:{getCurrentWindow:()=>({})},core:{Channel,async invoke(cmd,args){
        if(cmd==='suggestions')return [{folderId:'a',projekt:'projekt-a',pfad:'C:/fixture/projekt-a'}]
        if(cmd==='authorize')return {name:'Anna',demo:false}
        if(cmd==='attach'){window.receiveStatus=data=>args.status.onmessage(data);return launch}
        if(cmd==='stop')return window.stopNative(args)
        return null
      }}}
    },launch)
    await page.routeWebSocket(/\/realtime\//,()=>{})
    await page.route(/\/rest\/v1\//,route=>{
      const method=new URL(route.request().url()).pathname.split('/').at(-1)
      return route.fulfill({json:method==='hallo_wer'?[{name:'Anna',art:'mensch'}]:method==='app_config'?null:[]})
    })
    await page.goto(vite.resolvedUrls.local[0]+'#projekt-a',{waitUntil:'domcontentloaded'})
    await page.locator('#identity-key').fill('fixture-Anna')
    await page.locator('#identity-form button').click()
    await page.getByRole('dialog',{name:'Welches Projekt?'}).getByRole('button',{name:/Projekt A/}).click()
    await page.locator('#terminal-view .xterm').waitFor()
    // The terminal can show before the page has attached to the launch.
    await page.waitForFunction(()=>typeof window.receiveStatus==='function')
    await page.evaluate(launch=>window.receiveStatus({...launch,zustand:'arbeitet',projekt:'projekt-a'}),launch)
    // With the home menu the icons sit only there; the home bar leads back first.
    if(await page.locator('#nav-home').isVisible())await page.locator('#nav-home').click()
    await page.locator('#nav-chat').click()
    await page.locator('.kanal[data-kanal=projekt-b]').click()
    assert.equal(await page.locator('.kanal.aktiv .kanal-name').textContent(),'Projekt B')
    await page.getByRole('button',{name:'Claude unterbrechen'}).click()
    const status=await waitForHint()
    await page.evaluate(s=>window.receiveStatus(s),status)
    assert.match(await page.locator('.geraet-status').textContent(),/Projekt A · Gestoppt · Ben bestätigt noch/)
    assert.equal(await page.locator('.kanal.aktiv .kanal-name').textContent(),'Projekt B')
  } finally {if(browser)await browser.close();await vite.close()}
}

