// Native ranges share pointer and keyboard handling, endpoint geometry and accessible values.
export function wireRange(slider, { min = 0, max = 100, unit = '%', label }, write) {
  const input = slider.querySelector('.editor-range')
  const valueLabel = slider.querySelector('.mood-value')
  input.setAttribute('aria-label', label || slider.querySelector('.mood-label').textContent)
  input.min = min
  input.max = max
  input.addEventListener('input', () => write(input.valueAsNumber))
  return (value, disabled = false) => {
    input.value = value
    input.disabled = disabled
    slider.classList.toggle('disabled', disabled)
    const text = input.value + unit
    valueLabel.textContent = text
    input.setAttribute('aria-valuetext', text)
  }
}

export function wireSliders(containerId, params, state) {
  const container = document.getElementById(containerId)
  if (!container) return
  for (const cfg of params) {
    const slider = container.querySelector(`.std-slider[data-param="${cfg.param}"]`)
    if (!slider) continue
    const paint = wireRange(slider, cfg, value => {
      state.setRaw(cfg.param, value + (cfg.offset || 0))
      if (cfg.linked) state.setRaw(cfg.linked, Math.round((value - cfg.min) / (cfg.max - cfg.min) * 40))
      state.save()
    })
    const update = () => {
      const stored = state.get(cfg.param)
      paint(stored == null ? cfg.min : stored - (cfg.offset || 0), cfg.disabled?.(state) ?? false)
    }
    update()
    state.subscribe(update)
  }
}
