import { wireSliders } from './slider-wiring.js'

const panelConfigs = [
  {
    id: 'ed-panel-sidebar',
    params: [
      { param: 'sidebarWidth', label: 'Breite der Seitenleiste', min: 40, max: 72, unit: 'px' },
    ]
  },
  {
    id: 'ed-panel-header',
    params: [
      // Stored styles include 32px of spacing from the original header.
      { param: 'headerHeight', label: 'Höhe der Kopfzeile', min: 44, max: 88, offset: 32, unit: 'px' },
    ]
  },
  {
    id: 'ed-panel-footer',
    params: [
      { param: 'footerHeight', label: 'Höhe der Fußzeile', min: 60, max: 120, unit: 'px' },
    ]
  },
]

export function initPanels(state) {
  for (const panel of panelConfigs) {
    wireSliders(panel.id, panel.params, state)
  }
}
