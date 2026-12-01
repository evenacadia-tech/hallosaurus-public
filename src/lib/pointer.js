export function onDrag(el, { onStart, onMove, onEnd }) {
  let active = false

  function start(x, y, e) {
    active = true
    el.style.userSelect = 'none'
    onStart?.(x, y, e)
  }

  function move(x, y, e) {
    if (!active) return
    onMove?.(x, y, e)
  }

  function end(e) {
    if (!active) return
    active = false
    el.style.userSelect = ''
    onEnd?.(e)
  }

  const onMouseDown = e => start(e.clientX, e.clientY, e)
  const onTouchStart = e => { e.preventDefault(); const t = e.touches[0]; start(t.clientX, t.clientY, e) }
  const onMouseMove = e => move(e.clientX, e.clientY, e)
  const onTouchMove = e => { if (!active) return; const t = e.touches[0]; move(t.clientX, t.clientY, e) }

  el.addEventListener('mousedown', onMouseDown)
  el.addEventListener('touchstart', onTouchStart, { passive: false })
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('touchmove', onTouchMove, { passive: false })
  window.addEventListener('mouseup', end)
  window.addEventListener('touchend', end)

  return () => {
    el.removeEventListener('mousedown', onMouseDown)
    el.removeEventListener('touchstart', onTouchStart)
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('touchmove', onTouchMove)
    window.removeEventListener('mouseup', end)
    window.removeEventListener('touchend', end)
  }
}
