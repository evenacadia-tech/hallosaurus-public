import assert from 'node:assert/strict'
import test from 'node:test'
import { bindQuestionDrawer } from '../src/fragen/drawer.js'

test('the questions drawer leaves the call strip in place and yields to the banner and call view', t => {
  const body = Object.assign(new EventTarget(), { dataset: { app: 'chat' } })
  const banner = { hidden: true }
  const callStrip = { hidden: true }
  let loadedMessage
  const messages = { querySelector: selector => selector === `[data-message-id="${loadedMessage}"]` ? {} : null }
  const controls = { 'anruf-banner': banner, 'anruf-leiste': callStrip, messages }
  const clicks = new EventTarget()
  const search = { closest: () => null }
  const header = { closest: () => header }
  const pin = { closest: () => null }
  const inside = { closest: () => null }
  let modal = null
  let resize
  let changeState
  const watched = new Map()
  let projectsBottom = 190.5
  const projects = { getBoundingClientRect: () => ({ bottom: projectsBottom }), contains: target => target === pin }
  const frame = { getBoundingClientRect: () => ({ top: 80 }), contains: target => [search, header, pin, inside].includes(target) }
  const offsets = new Map()
  const dialog = {
    id: 'fragen-dialog',
    open: false,
    style: { setProperty: (name, value) => offsets.set(name, value) },
    contains: target => target === dialog || target === inside,
    show() { this.open = true },
    close() { this.open = false },
  }
  const globals = {
    document: {
      body,
      getElementById: id => controls[id],
      addEventListener: clicks.addEventListener.bind(clicks),
      querySelector: () => modal,
    },
    ResizeObserver: class {
      constructor(callback) { resize = callback }
      observe() {}
    },
    MutationObserver: class {
      constructor(callback) { changeState = callback }
      observe(node, options) { watched.set(node, options.attributeFilter) }
    },
  }
  Object.assign(globalThis, globals)
  t.after(() => { for (const key of Object.keys(globals)) delete globalThis[key] })

  const jumps = []
  const { show: open, jumpToMessage } = bindQuestionDrawer(dialog, projects, frame, source => jumps.push(source))
  assert.deepEqual([...watched], [[body, ['data-app']], [banner, ['hidden']], [callStrip, ['hidden']]])
  assert.equal(open(), true)
  function focus(target) {
    const event = new Event('focusin')
    Object.defineProperty(event, 'target', { value: target })
    clicks.dispatchEvent(event)
  }
  focus(header)
  focus(pin)
  focus(callStrip)
  assert.equal(dialog.open, true)
  focus(inside)
  assert.equal(dialog.open, true, 'focus inside the drawer must keep it open even within the frame')
  focus(search)
  assert.equal(dialog.open, false, 'focus on the search field must reveal it')
  assert.equal(open(), true)
  const removedButton = { closest: () => null }
  const click = new Event('click')
  Object.defineProperties(click, {
    target: { value: removedButton },
    composedPath: { value: () => [removedButton, dialog, body] },
  })
  clicks.dispatchEvent(click)
  assert.equal(dialog.open, true, 'a click originating inside must not close the drawer after its button is removed')
  assert.equal(offsets.get('--questions-top'), '111px')
  projectsBottom = 220
  resize()
  assert.equal(offsets.get('--questions-top'), '140px')

  callStrip.hidden = false
  projectsBottom = 224
  changeState()
  assert.equal(dialog.open, true)
  assert.equal(offsets.get('--questions-top'), '144px')
  assert.equal(jumpToMessage(9), false)
  assert.equal(dialog.open, true)
  assert.deepEqual(jumps, [])
  loadedMessage = 10
  assert.equal(jumpToMessage(10), true)
  assert.equal(dialog.open, false)
  assert.deepEqual(jumps, [{ kind: 'message', id: 10 }])
  assert.equal(open(), true)
  banner.hidden = false
  changeState()
  assert.equal(dialog.open, false)
  assert.equal(open(), false)

  banner.hidden = true
  changeState()
  assert.equal(open(), true)
  body.dataset.app = 'anruf'
  changeState()
  assert.equal(dialog.open, false)
  assert.equal(open(), false)

  function escape() {
    const event = new Event('keydown', { cancelable: true })
    Object.defineProperty(event, 'key', { value: 'Escape' })
    body.dispatchEvent(event)
    return event.defaultPrevented
  }
  body.dataset.app = 'chat'
  changeState()
  assert.equal(open(), true)
  modal = {}
  assert.equal(escape(), false)
  assert.equal(dialog.open, true)
  modal = null
  assert.equal(escape(), true)
  assert.equal(dialog.open, false)

  callStrip.hidden = true
  assert.equal(open(), true)
  assert.equal(jumpToMessage(9), true)
  assert.deepEqual(jumps.at(-1), { kind: 'message', id: 9 })
})
