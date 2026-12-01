import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { launchBrowser } from './support/browser.mjs'

// The colour roles in src/styles/design.css, the names both build sides rely on
// (plan, "Naht zwischen den Bauseiten").
const ROLES = [
  'gehaeuse', 'gehaeuse-flaeche', 'gehaeuse-taste', 'gehaeuse-abschluss', 'display-rand', 'stopp',
  'display', 'flaeche', 'kachel', 'linie', 'text', 'text-leise', 'akzent', 'auf-akzent', 'akzent-text', 'punkt',
  'hinweis', 'auf-hinweis', 'fokus', 'schleier', 'terminal', 'terminal-text', 'terminal-cursor', 'terminal-auswahl',
]
const COMBINATIONS = ['brandung', 'abendglut'].flatMap(design => ['hell', 'dunkel'].map(modus => ({ design, modus })))

function luminance([r, g, b]) {
  const channel = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}
function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

test('the device colour roles exist in every design and mode and keep text readable', async t => {
  const css = await readFile(new URL('../src/styles/design.css', import.meta.url), 'utf8')
  const declared = [...new Set([...css.matchAll(/^\s*--farbe-([a-z-]+):/gm)].map(match => match[1]))].sort()
  assert.deepEqual(declared, [...ROLES].sort(), 'design.css declares exactly the agreed roles')

  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><i id="probe"></i></body></html>`)

  // Each role as [r, g, b, alpha], resolved by the browser itself.
  const read = choice => page.evaluate(({ choice, roles }) => {
    const root = document.documentElement
    for (const name of ['design', 'modus']) {
      if (choice?.[name]) root.dataset[name] = choice[name]
      else delete root.dataset[name]
    }
    const probe = document.getElementById('probe')
    return Object.fromEntries(roles.map(role => {
      const raw = getComputedStyle(root).getPropertyValue('--farbe-' + role).trim()
      probe.style.color = ''
      probe.style.color = raw
      const parts = probe.style.color ? getComputedStyle(probe).color.match(/[\d.]+/g).map(Number) : null
      return [role, { raw, rgba: parts && [parts[0], parts[1], parts[2], parts[3] ?? 1] }]
    }))
  }, { choice, roles: ROLES })

  const results = {}
  for (const choice of COMBINATIONS) results[`${choice.design} ${choice.modus}`] = await read(choice)
  assert.deepEqual(await read(null), results['brandung dunkel'], 'without a choice the page shows Brandung dunkel')
  assert.notDeepEqual(results['brandung dunkel'], results['abendglut hell'])

  for (const [name, roles] of Object.entries(results)) {
    for (const role of ROLES) {
      assert.ok(roles[role].rgba, `${name}: --farbe-${role} is a colour (${roles[role].raw})`)
      // Script reads the terminal theme as plain text, so a role must not hide an unresolved function.
      assert.doesNotMatch(roles[role].raw, /var\(|color-mix/, `${name}: --farbe-${role} resolves to a literal colour`)
    }
    const opaque = role => {
      assert.equal(roles[role].rgba[3], 1, `${name}: --farbe-${role} is opaque`)
      return roles[role].rgba.slice(0, 3)
    }
    const expect = (fg, bg, minimum) => {
      const ratio = contrast(opaque(fg), opaque(bg))
      assert.ok(ratio >= minimum, `${name}: ${fg} on ${bg} reaches ${ratio.toFixed(2)}:1, needs ${minimum}:1`)
    }
    for (const fg of ['text', 'text-leise', 'akzent-text']) for (const bg of ['display', 'flaeche', 'kachel']) expect(fg, bg, 4.5)
    expect('auf-akzent', 'akzent', 4.5)
    expect('auf-hinweis', 'hinweis', 4.5)
    expect('terminal-text', 'terminal', 4.5)
    for (const bg of ['display', 'flaeche', 'kachel']) expect('fokus', bg, 3)
    expect('hinweis', 'display', 3)
    expect('punkt', 'display', 3)
    expect('terminal-cursor', 'terminal', 3)
    expect('stopp', 'gehaeuse', 3)
  }

  // Casing roles belong to the design and stay the same in both display modes.
  for (const design of ['brandung', 'abendglut']) {
    for (const role of ['gehaeuse', 'gehaeuse-flaeche', 'gehaeuse-taste', 'gehaeuse-abschluss', 'display-rand', 'stopp']) {
      assert.deepEqual(results[`${design} hell`][role], results[`${design} dunkel`][role], `${design}: --farbe-${role} ignores the mode`)
    }
  }
})

test('the design choice stays on this device and ignores unknown values', async () => {
  const store = new Map()
  const listeners = []
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
  }
  globalThis.document = { documentElement: { dataset: {} } }
  globalThis.window = { addEventListener: (name, fn) => listeners.push([name, fn]) }
  const { designLaden, designSetzen, aktuellesDesign } = await import('../src/lib/design.js')
  const root = globalThis.document.documentElement

  assert.deepEqual(designLaden(), { design: 'brandung', modus: 'dunkel' }, 'Brandung dunkel is the start value')
  assert.deepEqual(root.dataset, { design: 'brandung', modus: 'dunkel' })

  assert.deepEqual(designSetzen({ modus: 'hell' }), { design: 'brandung', modus: 'hell' })
  assert.deepEqual(designSetzen({ design: 'abendglut' }), { design: 'abendglut', modus: 'hell' })
  assert.deepEqual(JSON.parse(store.get('hallosaurus_design')), { design: 'abendglut', modus: 'hell' })
  assert.throws(() => designSetzen({ design: 'lagune' }), /Unbekanntes Design/)
  assert.throws(() => designSetzen({ modus: 'grau' }), /Unbekannter Modus/)
  assert.deepEqual(aktuellesDesign(), { design: 'abendglut', modus: 'hell' })

  // A reload applies the stored choice; a damaged entry falls back to the start value.
  root.dataset = {}
  assert.deepEqual(designLaden(), { design: 'abendglut', modus: 'hell' })
  store.set('hallosaurus_design', '{"design":"lagune","modus":"hell"}')
  root.dataset = {}
  assert.deepEqual(designLaden(), { design: 'brandung', modus: 'hell' })
  store.set('hallosaurus_design', 'kaputt')
  assert.deepEqual(designLaden(), { design: 'brandung', modus: 'dunkel' })

  // Another window of this device changes the choice: this one follows.
  assert.equal(listeners.filter(([name]) => name === 'storage').length, 1, 'one storage listener however often it loads')
  store.set('hallosaurus_design', JSON.stringify({ design: 'abendglut', modus: 'dunkel' }))
  listeners[0][1]({ key: 'hallosaurus_design' })
  assert.deepEqual(root.dataset, { design: 'abendglut', modus: 'dunkel' })
})
