import './styles/desktop.css'

function teil(tag, klasse) {
  const node = document.createElement(tag)
  node.className = klasse
  return node
}

// The device casing. The page body becomes the display; the casing sits beside it as a
// child of <html>, so neither the display's clipping nor the layout inside the display
// reaches it. Stop is the accent side key on the right, the Claude status sits in the chin,
// minimize and close sit small in the top frame, and there is no maximize.
export function initDesktop() {
  const runtime = window.__TAURI__
  if (!runtime?.window) return false

  const current = runtime.window.getCurrentWindow()
  const root = document.documentElement
  root.classList.add('desktop-shell')

  const gehaeuse = teil('div', 'geraet-gehaeuse')
  gehaeuse.lang = 'de'
  // Dragging works on the whole casing; buttons inside it stay clickable.
  gehaeuse.setAttribute('data-tauri-drag-region', 'deep')
  const form = teil('div', 'geraet-form')
  const blende = teil('div', 'geraet-blende')
  const wippe = teil('div', 'geraet-wippe')
  wippe.setAttribute('aria-hidden', 'true')

  // Where the own Claude works and what it is doing; a click opens the terminal.
  const status = teil('button', 'geraet-status')
  status.type = 'button'
  status.textContent = 'Hallosaurus'
  status.hidden = true
  const kinn = teil('div', 'geraet-kinn')
  // The probe app (scripts/desktop-build.mjs --probe) runs beside the real one and has no title
  // bar, so the chin names it; otherwise both devices would look the same.
  if (import.meta.env.VITE_PROBE === '1') {
    const probe = teil('span', 'geraet-probe')
    probe.textContent = 'PROBE'
    probe.title = 'Hallosaurus Probe · ohne Claude'
    kinn.append(probe)
    root.dataset.probe = ''
  }
  kinn.append(status)

  const stopp = teil('button', 'geraet-stopp')
  stopp.type = 'button'
  stopp.title = 'Claude unterbrechen'
  stopp.setAttribute('aria-label', 'Claude unterbrechen')
  stopp.hidden = true

  const fenster = teil('div', 'geraet-fensterknoepfe')
  const actions = [
    ['Fenster minimieren', 'minimieren', () => current.minimize()],
    ['Fenster schließen', 'schliessen', () => current.close()],
  ]
  for (const [label, art, action] of actions) {
    const control = teil('button', `desktop-fenster geraet-${art}`)
    control.type = 'button'
    control.title = label
    control.setAttribute('aria-label', label)
    control.addEventListener('click', () => action().catch(() => {
      window.alert('Die Fensteraktion ist fehlgeschlagen.')
    }))
    fenster.append(control)
  }

  gehaeuse.append(form, blende, wippe, stopp, fenster, kinn)
  const glas = teil('div', 'geraet-glas')
  glas.setAttribute('aria-hidden', 'true')
  root.insertBefore(gehaeuse, document.body)
  root.append(glas)
  formNachfuehren(runtime, [form, wippe, stopp])

  // Terminal, project choice and stop key exist only in the Windows build (mode 'desktop'),
  // so xterm.js stays out of the web build and the standalone HTML files.
  if (import.meta.env.MODE === 'desktop') {
    status.hidden = false
    stopp.hidden = false
    import('./desktop/index.js').then(device => device.geraetStarten({ status, stopp }))
    // Ringing, the Windows call hint and autostart (voice calls, part A).
    import('./desktop/sprache.js').then(sprache => sprache.spracheStarten())
  }
  return true
}

// Keeps the native window region equal to the drawn casing, so clicks into the transparent
// corners and beside the side keys reach the desktop. Physical pixels; one pixel of margin
// keeps the anti-aliased edge visible.
function formNachfuehren(runtime, teile) {
  let geplant = false
  const melden = () => {
    geplant = false
    const scale = window.devicePixelRatio || 1
    const parts = teile.filter(node => !node.hidden && node.offsetParent !== null).map(node => {
      const box = node.getBoundingClientRect()
      const left = Math.max(0, Math.floor(box.left * scale) - 1)
      const top = Math.max(0, Math.floor(box.top * scale) - 1)
      const right = Math.ceil(box.right * scale) + 1
      const bottom = Math.ceil(box.bottom * scale) + 1
      const radius = Math.round((parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0) * scale)
      return { x: left, y: top, width: right - left, height: bottom - top, radius: Math.min(radius, right - left, bottom - top) }
    }).filter(part => part.width > 0 && part.height > 0)
    if (parts.length) runtime.core.invoke('shape', { parts }).catch(() => {})
  }
  const planen = () => {
    if (geplant) return
    geplant = true
    requestAnimationFrame(melden)
  }
  // A move to a monitor with another scale keeps the CSS size but changes the physical one.
  const aufSkalierungAchten = () => {
    matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
      planen()
      aufSkalierungAchten()
    }, { once: true })
  }
  aufSkalierungAchten()
  new ResizeObserver(planen).observe(document.documentElement)
  for (const node of teile) new MutationObserver(planen).observe(node, { attributes: true, attributeFilter: ['hidden'] })
  planen()
}
