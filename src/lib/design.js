// Colour design and display mode of the whole device. The choice is personal: it stays on this device and never reaches the
// other person. The colour roles it selects live in styles/design.css; casing, apps and terminal
// read only those roles. Code that must react to a switch (the xterm.js theme, for example)
// watches the data-design and data-modus attributes of the html element with a MutationObserver.

export const DESIGNS = ['brandung', 'abendglut']
export const MODI = ['hell', 'dunkel']

// Brandung dunkel is the start value.
const START = { design: 'brandung', modus: 'dunkel' }
const SLOT = 'hallosaurus_design'

function gespeichert() {
  let saved = {}
  try { saved = JSON.parse(localStorage.getItem(SLOT) || '{}') ?? {} } catch { /* start value */ }
  return {
    design: DESIGNS.includes(saved.design) ? saved.design : START.design,
    modus: MODI.includes(saved.modus) ? saved.modus : START.modus,
  }
}

function anwenden({ design, modus }) {
  const root = document.documentElement
  if (root.dataset.design !== design) root.dataset.design = design
  if (root.dataset.modus !== modus) root.dataset.modus = modus
}

export function aktuellesDesign() {
  const { design, modus } = document.documentElement.dataset
  return {
    design: DESIGNS.includes(design) ? design : START.design,
    modus: MODI.includes(modus) ? modus : START.modus,
  }
}

// Changes design, mode or both, e.g. designSetzen({ modus: 'dunkel' }), and remembers the choice.
export function designSetzen(wahl) {
  const neu = { ...aktuellesDesign(), ...wahl }
  if (!DESIGNS.includes(neu.design)) throw new RangeError(`Unbekanntes Design: ${neu.design}`)
  if (!MODI.includes(neu.modus)) throw new RangeError(`Unbekannter Modus: ${neu.modus}`)
  anwenden(neu)
  try { localStorage.setItem(SLOT, JSON.stringify(neu)) } catch { /* the choice holds until reload */ }
  return neu
}

let geladen = false

// Applies the remembered choice; another window of this device that changes it is followed.
export function designLaden() {
  anwenden(gespeichert())
  if (!geladen) {
    geladen = true
    window.addEventListener('storage', event => { if (event.key === SLOT) anwenden(gespeichert()) })
  }
  return aktuellesDesign()
}
