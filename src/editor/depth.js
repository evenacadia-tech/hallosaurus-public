import { wireSliders } from './slider-wiring.js'

const depthParams = [
  { param: 'neuIntensity', min: 0, max: 100 },
  { param: 'neuTintHue', min: 0, max: 360, unit: '°' },
  { param: 'neuTintSat', min: 0, max: 100 },
  { param: 'neuBubbles', min: 0, max: 100 },
  { param: 'neuInputs', min: 0, max: 100 },
  { param: 'neuButtons', min: 0, max: 100 },
  { param: 'neuCards', min: 0, max: 100 },
]

const shadowParams = [
  { param: 'neuShadowDist', min: 0, max: 100 },
  { param: 'neuShadowBlur', min: 0, max: 100 },
  { param: 'neuLightAngle', min: 0, max: 360, unit: '°' },
  { param: 'neuLightInt', min: 0, max: 100 },
  { param: 'neuDarkInt', min: 0, max: 100 },
  { param: 'neuSurfaceL', min: 0, max: 100 },
  { param: 'neuBevelSharp', min: 0, max: 100 },
  { param: 'neuInsetDepth', min: 0, max: 100 },
  { param: 'neuTintStr', min: 0, max: 100 },
  { param: 'neuAO', min: 0, max: 100 },
]

export function initDepth(state) {
  const gated = depthParams.map(cfg => cfg.param === 'neuIntensity' ? cfg : {
    ...cfg, disabled: current => (current.get('neuIntensity') ?? 0) <= 0,
  })
  wireSliders('ed-depth', gated, state)
  wireSliders('ed-shadow', shadowParams, state)
}
