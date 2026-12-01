import { editorMarkup } from './markup.js'
import { initMoodSliders } from './mood.js'
import { initHueRing } from './hue-ring.js'
import { initSurfaceSliders } from './surface.js'
import { initFXRack } from './fx-rack.js'
import { initFineTune } from './fine-tune.js'
import { initPresets } from './presets.js'
import { initDeploy } from './deploy.js'
import { initFontColor } from './font-color.js'
import { initPanels } from './panels.js'
import { initDepth } from './depth.js'
import { initScrollbar } from './scrollbar-ctrl.js'

// Builds the style editor inside container and wires every control to state. The standalone
// page (editor.js) and the display of the main window (main.js, #editor-view) both call it;
// the main window passes its own StyleState, so a slider shows on the real interface at once.
export function mountEditor(container, { state, schluessel, schliessen }) {
  const app = document.createElement('div')
  app.id = 'editor-app'
  app.innerHTML = editorMarkup
  container.replaceChildren(app)

  initMoodSliders(state)
  initHueRing(state)
  initSurfaceSliders(state)
  initFXRack(state)
  initFineTune(state)
  initPresets(state)
  initDeploy(state, { schluessel })
  initFontColor(state)
  initPanels(state)
  initDepth(state)
  initScrollbar(state)

  // Collapsible sections
  app.querySelectorAll('.sect-toggle').forEach(label => {
    label.setAttribute('role', 'button')
    label.tabIndex = 0
    const toggle = () => {
      const parent = label.closest('.collapsible')
      if (!parent) return
      parent.classList.toggle('collapsed')
      label.setAttribute('aria-expanded', String(!parent.classList.contains('collapsed')))
      parent.querySelector('.sect-body').inert = parent.classList.contains('collapsed')
    }
    const section = label.closest('.collapsible')
    section.querySelector('.sect-body').inert = section.classList.contains('collapsed')
    label.setAttribute('aria-expanded', String(!section.classList.contains('collapsed')))
    label.addEventListener('click', toggle)
    label.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle() }
    })
  })

  app.querySelector('#editor-close')?.addEventListener('click', schliessen)
  return app
}
