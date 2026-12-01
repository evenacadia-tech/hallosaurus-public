// CSS keyframe animation controller for background drift
// Replaces the WebGL shader with gentle CSS animations on radial lights

let animating = false
let animEl1 = null
let animEl2 = null

const keyframes1 = [
  { transform: 'translate(0, 0) scale(1)', offset: 0 },
  { transform: 'translate(3%, -2%) scale(1.02)', offset: 0.25 },
  { transform: 'translate(-1%, 3%) scale(0.98)', offset: 0.5 },
  { transform: 'translate(2%, 1%) scale(1.01)', offset: 0.75 },
  { transform: 'translate(0, 0) scale(1)', offset: 1 },
]

const keyframes2 = [
  { transform: 'translate(0, 0) scale(1)', offset: 0 },
  { transform: 'translate(-2%, 3%) scale(1.01)', offset: 0.3 },
  { transform: 'translate(3%, -1%) scale(0.99)', offset: 0.6 },
  { transform: 'translate(0, 0) scale(1)', offset: 1 },
]

export function startDrift(speed = 35) {
  if (animating) return
  animating = true
  animEl1 = document.getElementById('bg-l1')
  animEl2 = document.getElementById('bg-l2')
  if (!animEl1 || !animEl2) return

  const duration = Math.max(8000, 40000 - speed * 320)

  animEl1.animate(keyframes1, {
    duration,
    iterations: Infinity,
    easing: 'ease-in-out',
  })
  animEl2.animate(keyframes2, {
    duration: duration * 1.3,
    iterations: Infinity,
    easing: 'ease-in-out',
  })
}

export function stopDrift() {
  animating = false
  if (animEl1) animEl1.getAnimations().forEach(a => a.cancel())
  if (animEl2) animEl2.getAnimations().forEach(a => a.cancel())
}
