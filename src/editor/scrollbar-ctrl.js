import { wireSliders } from './slider-wiring.js'

const scrollbarParams = [
  { param: 'scrollbarWidth', min: 2, max: 10, unit: 'px' },
  { param: 'scrollbarHue', min: 0, max: 359, unit: '' },
]

export function initScrollbar(state) {
  wireSliders('ed-scrollbar', scrollbarParams, state)
}
