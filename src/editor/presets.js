import { stylePresets, devicePreset, readStyleRows } from '../lib/state.js'

function bounceEl(el) {
  el.style.transform = 'scale(0.92)'
  setTimeout(() => {
    el.style.transform = 'scale(1.05)'
    setTimeout(() => { el.style.transform = '' }, 100)
  }, 80)
}

function handlePresetClick(state, bar, pill, preset) {
  // The device colours keep typography, radius and panel sizes of the current style.
  if (preset === devicePreset) { state.setRaw('farbquelle', 'geraet'); state.save() }
  else state.applyPreset(preset)
  bar.querySelectorAll('.preset-pill').forEach(x => x.classList.remove('active'))
  pill.classList.add('active')
  bounceEl(pill)
  if (navigator.vibrate) navigator.vibrate(10)
}

export function initPresets(state) {
  const bar = document.getElementById('ed-presets-bar')
  if (!bar) return

  function render() {
    bar.innerHTML = ''
    for (const p of [devicePreset, ...stylePresets]) {
      const pill = document.createElement('button')
      pill.className = 'preset-pill'
      pill.type = 'button'
      const dot = p === devicePreset ? 'var(--farbe-akzent)' : `hsl(${p.accentHue},${p.accentSat}%,${p.accentLight}%)`
      pill.innerHTML = `<span class="preset-dot" style="background:${dot}"></span>${p.name}`
      if (p === devicePreset) {
        pill.title = 'Farben des Geräts'
        pill.classList.toggle('active', state.get('farbquelle') !== 'eigen')
      }
      pill.addEventListener('click', () => handlePresetClick(state, bar, pill, p))
      bar.appendChild(pill)
    }
  }

  render()
  // A control that changes colours leaves the device colours: the pill follows.
  state.subscribe(s => bar.firstElementChild?.classList.toggle('active', s.farbquelle !== 'eigen'))

  // The style saved for both before personal styles existed stays available as a preset.
  readStyleRows().then(({ legacy }) => {
    if (!legacy || typeof legacy !== 'object') return
    const pill = document.createElement('button')
    pill.className = 'preset-pill'
    pill.title = 'Stil von vorher'
    const dot = document.createElement('span')
    dot.className = 'preset-dot'
    dot.style.background = `hsl(${Number(legacy.accentHue) || 0},${Number(legacy.accentSat) || 0}%,${Number(legacy.accentLight) || 50}%)`
    pill.append(dot, 'Bisheriger Stil')
    pill.type = 'button'
    // Opens exactly the old look, own colours included.
    pill.addEventListener('click', () => handlePresetClick(state, bar, pill, { ...legacy, farbquelle: legacy.farbquelle ?? 'eigen', fontFam: legacy.fontFam ?? 0 }))
    bar.appendChild(pill)
  }).catch(() => {})
}
