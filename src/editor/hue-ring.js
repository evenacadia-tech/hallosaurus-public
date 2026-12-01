import { wireSliders } from './slider-wiring.js'
import { onDrag } from '../lib/pointer.js'

// Simplified 2-thumb hue ring: accent + background
// L1/L2 hues derived from background hue automatically (±25deg spread)

export function initHueRing(state) {
  const canvas = document.getElementById('hue-ring')
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  const size = 160
  const cx = size / 2, cy = size / 2
  const outerR = 72, innerR = 56, thumbR = 64

  let dragKey = null
  const accent = document.getElementById('hue-accent')
  const ground = document.getElementById('hue-ground')

  function setHue(target, hue) {
    if (target === 'accent') state.setRaw('accentHue', hue)
    else {
      state.setRaw('deepHue', hue)
      state.setRaw('l1Hue', (hue + 3) % 360)
      state.setRaw('l2Hue', (hue + 50) % 360)
    }
    state.save()
  }
  for (const [target, input] of [['accent', accent], ['bg', ground]]) {
    input.addEventListener('change', () => {
      if (input.value !== '' && input.validity.valid) setHue(target, input.valueAsNumber)
      else draw()
    })
  }

  function draw() {
    ctx.clearRect(0, 0, size, size)

    // Draw hue wheel
    for (let i = 0; i < 360; i++) {
      const a1 = (i - 90.5) * Math.PI / 180
      const a2 = (i - 89.5) * Math.PI / 180
      ctx.beginPath()
      ctx.moveTo(cx, cy)
      ctx.arc(cx, cy, outerR, a1, a2)
      ctx.closePath()
      ctx.fillStyle = `hsl(${i},75%,55%)`
      ctx.fill()
    }

    // Cut center
    ctx.globalCompositeOperation = 'destination-out'
    ctx.beginPath()
    ctx.arc(cx, cy, innerR, 0, Math.PI * 2)
    ctx.fillStyle = 'rgba(0,0,0,1)'
    ctx.fill()
    ctx.globalCompositeOperation = 'source-over'

    // Draw thumbs
    const accentHue = state.get('accentHue')
    const bgHue = state.get('deepHue')

    ground.value = bgHue
    accent.value = accentHue
    drawThumb(bgHue, 5, false)
    drawThumb(accentHue, 7, true)
  }

  function drawThumb(hue, radius, isMain) {
    const angle = (hue - 90) * Math.PI / 180
    const x = cx + thumbR * Math.cos(angle)
    const y = cy + thumbR * Math.sin(angle)

    // Circle
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.fillStyle = `hsl(${hue},80%,58%)`
    ctx.fill()

    // Border
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.strokeStyle = isMain ? '#fff' : 'rgba(255,255,255,0.6)'
    ctx.lineWidth = isMain ? 2 : 1.5
    ctx.stroke()

  }

  function hitTest(mx, my) {
    function pos(h) {
      const a = (h - 90) * Math.PI / 180
      return { x: cx + thumbR * Math.cos(a), y: cy + thumbR * Math.sin(a) }
    }
    const ap = pos(state.get('accentHue'))
    if (Math.hypot(mx - ap.x, my - ap.y) <= 10) return 'accent'
    const bp = pos(state.get('deepHue'))
    if (Math.hypot(mx - bp.x, my - bp.y) <= 8) return 'bg'
    // Click on ring = accent
    const d = Math.hypot(mx - cx, my - cy)
    if (d >= innerR && d <= outerR) return 'accent'
    return null
  }

  function hueFromXY(clientX, clientY) {
    const rect = canvas.getBoundingClientRect()
    const x = clientX - rect.left - cx
    const y = clientY - rect.top - cy
    return Math.trunc(((Math.atan2(y, x) * 180 / Math.PI) + 90 + 360) % 360)
  }

  onDrag(canvas, {
    onStart(x, y) {
      const rect = canvas.getBoundingClientRect()
      const mx = x - rect.left, my = y - rect.top
      dragKey = hitTest(mx, my)
    },
    onMove(x, y) {
      if (!dragKey) return
      const hue = hueFromXY(x, y)
      setHue(dragKey, hue)
    },
    onEnd() { dragKey = null },
  })

  wireSliders('ed-color', [{ param: 'accentSat', min: 0, max: 100 }], state)
  const gradient = document.querySelector('[data-param="accentSat"] .std-track-bg')
  const update = () => {
    draw()
    const hue = state.get('accentHue')
    gradient.style.background = `linear-gradient(to right, hsl(${hue},0%,50%), hsl(${hue},100%,60%))`
  }
  update()
  state.subscribe(update)
}
