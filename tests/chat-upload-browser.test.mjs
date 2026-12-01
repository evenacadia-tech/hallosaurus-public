import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import { launchBrowser } from './support/browser.mjs'

test('an attachment keeps its destination and caption while another project is open', async t => {
  const server = await createServer({ logLevel: 'error', cacheDir: 'node_modules/.vite/upload-browser',
    server: { host: '127.0.0.1', port: 0, hmr: false }, define: {
      'import.meta.env.VITE_SUPABASE_URL': '"https://upload.example.invalid"', 'import.meta.env.VITE_SUPABASE_ANON': '"fixture"',
    } })
  await server.listen()
  t.after(() => server.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 410, height: 850 } })
  await page.routeWebSocket(/\/realtime\//, () => {})
  let uploadCount = 0
  let release
  const uploadGate = new Promise(resolve => { release = resolve })
  await page.route(/\/storage\/v1\//, async route => {
    uploadCount++
    await uploadGate
    await route.fulfill({ json: { Key: 'hallosaurus/Anna/Status.png' } })
  })
  const sent = []
  let rejectMessage = false
  let reply
  const replyGate = new Promise(resolve => { reply = resolve })
  await page.route(/\/rest\/v1\//, async route => {
    const method = new URL(route.request().url()).pathname.split('/').at(-1)
    if (method === 'hallo_wer') return route.fulfill({ json: [{ name: 'Anna', art: 'mensch' }] })
    if (method === 'hallo_schreiben') {
      sent.push(route.request().postDataJSON())
      if (rejectMessage) {
        await replyGate
        return route.fulfill({ status: 400, json: { message: 'Speichern fehlgeschlagen' } })
      }
    }
    return route.fulfill({ json: [] })
  })
  await page.goto(server.resolvedUrls.local[0] + '#projekt-b')
  await page.locator('#identity-key').fill('fixture')
  await page.locator('#identity-form button').click()
  await page.locator('#nav-chat').click()
  const input = page.locator('#msg-input')
  const attachment = { name: 'Status.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9WmbsAAAAASUVORK5CYII=', 'base64') }
  const height = () => input.evaluate(node => node.clientHeight)
  const oneLine = await height()
  await input.fill('Eine kurze Zeile')
  await input.press('Shift+Enter')
  await input.press('b')
  assert.equal(await input.inputValue(), 'Eine kurze Zeile\nb')
  assert.ok(await height() > oneLine)
  await input.fill('So sieht der Status vor der Vorführung aus. '.repeat(4))
  assert.ok(await height() > oneLine, 'a long caption wraps before sending')
  await input.fill(Array(8).fill('Eine weitere Zeile').join('\n'))
  const box = await input.evaluate(node => [node.clientHeight, node.scrollHeight, parseFloat(getComputedStyle(node).lineHeight)])
  assert.equal(box[0], 4 * box[2])
  assert.ok(box[1] > box[0], 'longer drafts scroll inside the field')
  assert.equal(sent.length, 0)
  await input.fill('Bild für Projekt B')
  assert.equal(await height(), oneLine)
  await page.locator('#file-input').setInputFiles(attachment)
  const preview = page.locator('#attachment-preview')
  await preview.getByText('Status.png').waitFor()
  await page.locator('.kanal[data-kanal="projekt-a"]').click()
  assert.equal(await preview.isVisible(), false)
  await page.locator('.kanal[data-kanal="projekt-b"]').click()
  await preview.getByRole('button', { name: 'Entfernen' }).click()
  assert.equal(await preview.isVisible(), false)
  assert.equal(await input.inputValue(), 'Bild für Projekt B')
  assert.equal(uploadCount, 0)
  await page.locator('#file-input').setInputFiles(attachment)
  await page.locator('#send-btn').click()
  await page.locator('.upload-laeuft').waitFor()
  await page.locator('.kanal[data-kanal="projekt-a"]').click()
  assert.equal(await input.inputValue(), '')
  await input.fill('Entwurf für Projekt A')
  await input.press('Enter')
  assert.equal(sent.length, 0)
  release()
  await page.locator('#send-btn:enabled').waitFor()
  assert.deepEqual(sent.map(row => [row.p_kanal, row.p_text]), [['projekt-b', 'Bild für Projekt B']])
  assert.equal(await input.inputValue(), 'Entwurf für Projekt A')
  await page.locator('.kanal[data-kanal="projekt-b"]').click()
  assert.equal(await input.inputValue(), '')

  rejectMessage = true
  await input.fill('Noch einmal senden')
  await page.locator('#file-input').setInputFiles(attachment)
  const posted = page.waitForRequest(req => req.url().endsWith('/hallo_schreiben'))
  await page.locator('#send-btn').click()
  await posted
  await page.locator('.kanal[data-kanal="projekt-a"]').click()
  reply()
  await page.locator('#send-btn:enabled').waitFor()
  assert.equal(await page.locator('#upload-status').innerText(), 'Bild in Projekt B nicht gesendet.')
  assert.equal(await input.inputValue(), 'Entwurf für Projekt A')
  await page.locator('.kanal[data-kanal="projekt-b"]').click()
  await page.locator('.upload-fehler').waitFor()
  assert.match(await page.locator('#upload-status').innerText(), /Speichern fehlgeschlagen/)
  assert.equal(await preview.isVisible(), true)
  assert.equal(await input.inputValue(), 'Noch einmal senden')
  assert.equal(await page.locator('#attach-btn').isEnabled(), true)
  rejectMessage = false
  await input.press('Enter')
  await preview.waitFor({ state: 'hidden' })
  assert.equal(uploadCount, 2, 'retry reuses the stored file')
  assert.equal(await page.locator('#upload-status').innerText(), '')
  await input.fill('Erste Zeile')
  await input.press('Shift+Enter')
  await input.press('b')
  await input.press('Enter')
  await page.locator('#send-btn:enabled').waitFor()
  assert.equal(sent.at(-1).p_text, 'Erste Zeile\nb')
  assert.equal(await input.inputValue(), '')
})
