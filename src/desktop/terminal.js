import '@xterm/xterm/css/xterm.css'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'

// xterm.js draws on a canvas and cannot read CSS variables, so the colour roles from
// design.css are read here; the fallbacks are the colours before those roles existed.
const ROLLEN = {
  background: ['--farbe-terminal', '#15191e'],
  foreground: ['--farbe-terminal-text', '#e4e8ee'],
  cursor: ['--farbe-terminal-cursor', '#a1d6ff'],
  selectionBackground: ['--farbe-terminal-auswahl', '#3a4655'],
}
function farben() {
  const style = getComputedStyle(document.documentElement)
  const theme = Object.fromEntries(Object.entries(ROLLEN).map(([key, [rolle, ersatz]]) =>
    [key, style.getPropertyValue(rolle).trim() || ersatz]))
  // A quiet scrollbar in the text colour instead of xterm's grey block.
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(theme.foreground)?.[1]
  const rgb = hex ? (hex.length === 3 ? [...hex].map(c => c + c) : hex.match(/../g)).map(c => parseInt(c, 16)) : [140, 150, 165]
  const leise = alpha => `rgba(${rgb.join(', ')}, ${alpha})`
  return { ...theme, scrollbarSliderBackground: leise(0.14), scrollbarSliderHoverBackground: leise(0.28), scrollbarSliderActiveBackground: leise(0.38) }
}

// One terminal for the whole app run: switching apps, projects or designs keeps this
// instance, so scrollback and a half-typed prompt survive (plan, step 2).
export function terminalAnlegen(container, { eingabe, groesse }) {
  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    fontFamily: '"Cascadia Mono", Consolas, monospace',
    fontSize: 12,
    scrollback: 5000,
    theme: farben(),
  })
  // A design or mode switch recolours the same instance.
  new MutationObserver(() => { term.options.theme = farben() })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-design', 'data-modus'] })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.loadAddon(new Unicode11Addon())
  term.unicode.activeVersion = '11'
  term.open(container)
  term.onData(eingabe)
  term.onResize(({ cols, rows }) => groesse(cols, rows))

  const anpassen = () => {
    if (container.clientWidth > 0 && container.clientHeight > 0) fit.fit()
  }
  new ResizeObserver(anpassen).observe(container)

  return {
    // fertig runs once xterm has parsed the block (flow control, see src/desktop/index.js)
    schreiben: (bytes, fertig) => term.write(bytes, fertig),
    zeile: text => term.writeln(text),
    anpassen,
    fokus: () => term.focus(),
    get cols() { return term.cols },
    get rows() { return term.rows },
  }
}
