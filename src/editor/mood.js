import { wireRange } from './slider-wiring.js'

export function initMoodSliders(state) {
  for (const slider of document.querySelectorAll('.mood-slider[data-mood]')) {
    const mood = slider.dataset.mood
    const paint = wireRange(slider, {}, value => state.setMood(mood, value))
    const track = slider.querySelector('.mood-track-bg')
    const update = () => {
      const value = state.getMoodValue(mood)
      paint(value)
      track.style.opacity = state.hasAnyDetached(mood) ? '0.5' : '1'
      if (mood === 'glow') slider.style.setProperty('--thumb-glow', value > 60 ? `0 0 ${value / 5}px rgba(255,200,60,.4)` : 'none')
    }
    update()
    state.subscribe(update)
  }
}
