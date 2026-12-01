import { onDrag } from '../lib/pointer.js'

export function initFXRack(state) {
  const rack = document.getElementById('fx-rack')
  if (!rack) return

  const chips = rack.querySelectorAll('.fx-chip')
  const prevValues = new Map()

  function update() {
    for (const chip of chips) {
      const fx = chip.dataset.fx
      const key = fx + 'Int'
      const val = state.get(key) || 0
      
      chip.classList.toggle('active', val > 0)
      const badge = chip.querySelector('.fx-badge')
      if (badge) badge.textContent = val > 0 ? `${val}%` : ''
    }
  }

  for (const chip of chips) {
    const fx = chip.dataset.fx
    const key = fx + 'Int'

    // Click to toggle
    chip.addEventListener('click', (e) => {
      // If we just finished a drag, don't toggle
      if (chip.dataset.dragging === 'true') {
        delete chip.dataset.dragging
        return
      }

      const current = state.get(key) || 0
      if (current > 0) {
        prevValues.set(fx, current)
        state.setRaw(key, 0)
      } else {
        state.setRaw(key, prevValues.get(fx) || 40)
      }
      state.save()
      update()
    })

    // Hold + vertical drag to adjust intensity
    onDrag(chip, {
      onStart(x, y) {
        chip.dataset.startY = y
        chip.dataset.startVal = state.get(key) || 0
        chip.dataset.dragging = 'false'
      },
      onMove(x, y) {
        const delta = chip.dataset.startY - y
        if (Math.abs(delta) > 5) {
          chip.dataset.dragging = 'true'
          const newVal = Math.max(0, Math.min(100, parseInt(chip.dataset.startVal) + Math.round(delta / 2)))
          state.setRaw(key, newVal)
          state.save()
          update()
        }
      },
      onEnd() {
        state.save()
        // Delay clearing dragging flag to let click handler catch it
        setTimeout(() => {
          if (chip.dataset.dragging === 'false') delete chip.dataset.dragging
        }, 50)
      }
    })
  }

  update()
  state.subscribe(() => update())
}
