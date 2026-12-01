import { wireSliders } from './slider-wiring.js'

export function initFontColor(state) {
  const controls = document.querySelectorAll('#ed-font-color [data-fc-mode]')
  function update() {
    for (const control of controls) {
      const selected = (state.get('fontColorMode') || 'auto') === control.dataset.fcMode
      control.classList.toggle('active', selected)
      control.setAttribute('aria-pressed', String(selected))
    }
  }
  for (const control of controls) control.addEventListener('click', () => {
    state.setRaw('fontColorMode', control.dataset.fcMode)
    state.save()
  })
  wireSliders('ed-font-color', [{ param: 'fontColorContrast', min: 0, max: 100,
    disabled: current => (current.get('fontColorMode') || 'auto') === 'auto' }], state)
  update()
  state.subscribe(update)
}
