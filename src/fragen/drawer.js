export function bindQuestionDrawer(dialog, projects, frame, openSource) {
  const { body } = document
  const banner = document.getElementById('anruf-banner')
  const callStrip = document.getElementById('anruf-leiste')
  const callInFront = () => banner?.hidden === false || body.dataset.app === 'anruf'

  function position() {
    const top = projects.getBoundingClientRect().bottom - frame.getBoundingClientRect().top
    dialog.style.setProperty('--questions-top', `${Math.max(0, Math.ceil(top))}px`)
  }

  const resize = new ResizeObserver(() => { if (dialog.open) position() })
  resize.observe(projects)
  resize.observe(frame)

  document.addEventListener('click', event => {
    // An action can remove its own button before the click reaches the document.
    if (dialog.open && !event.composedPath().includes(dialog) && !event.target.closest?.(`[aria-controls="${dialog.id}"]`)) {
      dialog.close()
    }
  })
  document.addEventListener('focusin', ({ target }) => {
    // The drawer covers the view below its header and projects, including chat search.
    if (dialog.open && !dialog.contains(target) && frame.contains(target) &&
      !projects.contains(target) && !target.closest('.workspace-heading')) {
      dialog.close()
    }
  })
  body.addEventListener('keydown', event => {
    if (dialog.open && event.key === 'Escape' && !event.defaultPrevented && !event.isComposing &&
      !document.querySelector('dialog:modal')) {
      event.preventDefault()
      dialog.close()
    }
  })

  let activeApp = body.dataset.app
  const state = new MutationObserver(() => {
    const app = body.dataset.app
    if (dialog.open) {
      if (app !== activeApp || callInFront()) dialog.close()
      else position() // A visible call strip takes its own row above the drawer.
    }
    activeApp = app
  })
  state.observe(body, { attributeFilter: ['data-app'] })
  for (const control of [banner, callStrip]) {
    if (control) state.observe(control, { attributeFilter: ['hidden'] })
  }

  return {
    show() {
      if (callInFront()) return false
      position()
      dialog.show()
      return true
    },
    jumpToMessage(id) {
      if (callInFront()) return false
      // The shared source jump opens a modal if the message is missing from the chat.
      if (callStrip?.hidden === false &&
        !document.getElementById('messages')?.querySelector(`[data-message-id="${Number(id)}"]`)) return false
      dialog.close()
      void openSource({ kind: 'message', id })
      return true
    },
  }
}
