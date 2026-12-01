// Fine Tune: expands to show raw params with detach indicators
// Typography controls (font family, weight, size)

// In the order of fontFams in lib/engine.js
const fontFamNames = ['Poppins', 'Inter', 'Segoe UI', 'Mono', 'Serifen', 'Figtree']
const fontWeightOpts = [[300, 'Leicht'], [400, 'Normal'], [500, 'Mittel'], [600, 'Fett']]

export function initFineTune(state) {
  const toggle = document.getElementById('fine-tune-toggle')
  const body = document.getElementById('fine-tune-body')
  if (!toggle || !body) return

  let open = false
  body.inert = true
  toggle.addEventListener('click', () => {
    open = !open
    body.classList.toggle('open', open)
    body.inert = !open
    toggle.setAttribute('aria-expanded', String(open))
    document.getElementById('ft-chevron').textContent = open ? '\u25B4' : '\u25BE'
  })

  function makeChips(id, key, options, fallback) {
    const strip = document.getElementById(id)
    const chips = options.map(([value, label]) => {
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = 'ft-chip'
      chip.textContent = label
      if (key === 'fontWeight') chip.style.fontWeight = value
      chip.addEventListener('click', () => {
        state.setRaw(key, value)
        state.save()
      })
      strip.append(chip)
      return [value, chip]
    })
    const update = () => {
      for (const [value, chip] of chips) {
        const active = value === Number(state.get(key) ?? fallback)
        chip.classList.toggle('active', active)
        chip.setAttribute('aria-pressed', String(active))
      }
    }
    update()
    state.subscribe(update)
  }
  makeChips('font-fam-chips', 'fontFam', fontFamNames.map((name, i) => [i, name]), 0)
  makeChips('font-weight-chips', 'fontWeight', fontWeightOpts, 400)

  // Font size slider
  const fsSlider = document.getElementById('fts-fontSize')
  const fsVal = document.getElementById('ftv-fontSize')
  if (fsSlider) {
    fsSlider.value = state.get('fontSize') ?? 13
    if (fsVal) fsVal.textContent = (state.get('fontSize') ?? 13) + 'px'
    fsSlider.addEventListener('input', () => {
      state.setRaw('fontSize', parseInt(fsSlider.value))
      state.save()
      if (fsVal) fsVal.textContent = state.get('fontSize') + 'px'
    })
  }

  state.subscribe(() => {
    if (fsSlider) fsSlider.value = state.get('fontSize') ?? 13
    if (fsVal) fsVal.textContent = (state.get('fontSize') ?? 13) + 'px'
  })
}
