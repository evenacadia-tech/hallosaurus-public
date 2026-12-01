import './styles/design.css'
import './styles/base.css'
import './styles/editor.css'

import { StyleState, loadSharedStyle } from './lib/state.js'
import { applyStyle } from './lib/engine.js'
import { designLaden } from './lib/design.js'
import { mountEditor } from './editor/index.js'

// Standalone style editor (editor.html, hallosaurus-editor.html in the single-file build). Inside
// Hallosaurus the same editor opens in the display (src/editor/index.js).
designLaden()
const state = new StyleState()
state.load()
applyStyle(state.getAll())
state.subscribe(s => applyStyle(s))
new MutationObserver(() => applyStyle(state.getAll()))
  .observe(document.documentElement, { attributes: true, attributeFilter: ['data-design', 'data-modus'] })

// A newer style that someone shared for both replaces the own one here too (lib/state.js).
loadSharedStyle(state)

mountEditor(document.getElementById('editor-root'), {
  state,
  // The chat page stores the personal key in the same browser storage.
  schluessel: () => localStorage.getItem('hallosaurus_key'),
  schliessen: () => {
    if (window.__TAURI__?.window) window.__TAURI__.window.getCurrentWindow().close()
    else window.close()
  },
})

// Resize window to target size
if (!window.__TAURI__) window.resizeTo(800, 900)
