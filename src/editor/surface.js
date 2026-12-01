import { wireSliders } from './slider-wiring.js'

const surfaceParams = [
  { param: 'blur', min: 0, max: 40, unit: 'px', linked: 'surfAlpha' },
  { param: 'borderAlpha', min: 0, max: 100, unit: '%' },
  { param: 'radius', min: 0, max: 28, unit: 'px' },
]

export function initSurfaceSliders(state) {
  wireSliders('ed-surface', surfaceParams, state)
}
