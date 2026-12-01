// Apply style state as CSS custom properties + background layer rendering
// Unibody design — mood drives everything: colors, transparency, bg layers, message bubbles

import { startDrift } from '../bg/animate.js'

const fontFams = [
  "'Poppins', 'Inter', -apple-system, sans-serif", // Added Poppins as the primary
  "'Inter', -apple-system, sans-serif",
  "'Segoe UI', system-ui, sans-serif",
  "'Cascadia Code', Consolas, monospace",
  "Georgia, 'Times New Roman', serif",
  // The typeface of the colour concepts PDF; the device's default (lib/state.js)
  "'Figtree', 'Inter', -apple-system, sans-serif",
]

let driftStarted = false

// Cache static DOM elements
let bgDeep, bgL1, bgL2, bgDepth
function cacheBgEls() {
  if (bgDeep) return
  bgDeep = document.getElementById('bg-deep')
  bgL1 = document.getElementById('bg-l1')
  bgL2 = document.getElementById('bg-l2')
  bgDepth = document.getElementById('bg-depth')
}

function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360
  s = Math.max(0, Math.min(100, s)) / 100
  l = Math.max(0, Math.min(100, l)) / 100
  const a = s * Math.min(l, 1 - l)
  const f = n => {
    const k = (n + h / 30) % 12
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
  }
  return `${Math.round(f(0) * 255)},${Math.round(f(8) * 255)},${Math.round(f(4) * 255)}`
}

function angleToPos(deg) {
  const rad = ((deg - 90) * Math.PI) / 180
  return `${(50 + Math.cos(rad) * 35).toFixed(0)}% ${(50 + Math.sin(rad) * 35).toFixed(0)}%`
}

function panelBg(hue, glass, baseLight, baseSat) {
  const alpha = 1 - (glass / 100) * 0.92
  const hueSat = Math.max(baseSat, hue > 0 ? 30 + baseSat : baseSat)
  return { color: `hsla(${hue}, ${hueSat}%, ${baseLight}%, ${alpha.toFixed(3)})`, blur: Math.round(glass * 0.2) }
}

// Shadow fidelity params cached from state each frame
let _sf = { dist: 50, blur: 50, angle: 135, lightInt: 50, darkInt: 50, surfL: 50, bevel: 50, insetD: 50, tintStr: 50, ao: 0 }

function loadShadowFidelity(s) {
  _sf.dist    = (s.neuShadowDist ?? 50) / 100    // 0-1
  _sf.blur    = (s.neuShadowBlur ?? 50) / 100
  _sf.angle   = (s.neuLightAngle ?? 135) * Math.PI / 180
  _sf.lightInt = (s.neuLightInt ?? 50) / 100
  _sf.darkInt  = (s.neuDarkInt ?? 50) / 100
  _sf.surfL   = s.neuSurfaceL ?? 50
  _sf.bevel   = (s.neuBevelSharp ?? 50) / 100     // 0=pillow, 1=chiseled
  _sf.insetD  = (s.neuInsetDepth ?? 50) / 100
  _sf.tintStr = (s.neuTintStr ?? 50) / 100
  _sf.ao      = (s.neuAO ?? 0) / 100
}

function neuShadow(containerL, intensity, type = 'raised', tintHue = 0, tintSat = 0) {
  if (intensity <= 0) return 'none'
  const t = Math.pow(intensity / 100, 1.5)

  // Distance: user-controlled offset
  const baseOffset = 2 + _sf.dist * 12
  const offset = Math.round(baseOffset * t)

  // Blur: user-controlled softness, bevel sharpness modulates ratio
  const bevelMod = 1 - _sf.bevel * 0.7  // high bevel = less blur relative to offset
  const baseBlur = 4 + _sf.blur * 20 * bevelMod
  const maxBlur = type === 'inset' ? 14 : 24
  const blur = Math.min(maxBlur, Math.round(baseBlur * t))

  // Light angle → directional offset
  const ox = Math.round(offset * -Math.cos(_sf.angle))
  const oy = Math.round(offset * -Math.sin(_sf.angle))

  // Surface lightness override
  const surfBase = _sf.surfL > 0 ? containerL + (_sf.surfL - 50) * 0.4 : containerL
  const cL = Math.max(5, Math.min(95, surfBase))

  // Contrast-aware delta: dark themes get boosted, split into independent light/dark
  const darkBoost = cL < 30 ? 1 + (30 - cL) / 30 : 1
  const rawDelta = t * 15 * darkBoost
  const lightDelta = Math.min(rawDelta * (0.5 + _sf.lightInt), 100 - cL)
  const darkDelta = Math.min(rawDelta * (0.5 + _sf.darkInt), cL)

  const lightL = (cL + lightDelta).toFixed(1)
  const darkL = Math.max(0, cL - darkDelta).toFixed(1)

  // Tint strength modulates saturation
  const effSat = Math.round(tintSat * _sf.tintStr)
  const lightHSL = effSat > 0 ? `hsl(${tintHue}, ${effSat}%, ${lightL}%)` : `hsl(0,0%,${lightL}%)`
  const darkHSL = `hsl(0,0%,${darkL}%)`

  // Inset uses separate depth scaling
  const insetScale = type === 'inset' ? (0.3 + _sf.insetD * 0.7) : 1
  const fOx = Math.round(ox * insetScale)
  const fOy = Math.round(oy * insetScale)
  const fBlur = Math.round(blur * insetScale)

  let shadow
  if (type === 'raised') {
    shadow = `${ox}px ${oy}px ${blur}px ${lightHSL}, ${-ox}px ${-oy}px ${blur}px ${darkHSL}`
  } else {
    shadow = `inset ${-fOx}px ${-fOy}px ${fBlur}px ${darkHSL}, inset ${fOx}px ${fOy}px ${fBlur}px ${lightHSL}`
  }

  // Ambient occlusion: thin dark contact shadow at base of raised elements
  if (type === 'raised' && _sf.ao > 0) {
    const aoBlur = Math.round(2 + _sf.ao * 4)
    const aoAlpha = (0.15 + _sf.ao * 0.4).toFixed(2)
    shadow += `, 0 ${Math.round(1 + _sf.ao * 3)}px ${aoBlur}px rgba(0,0,0,${aoAlpha})`
  }

  return shadow
}

function glassScale(glass) {
  return Math.max(0, 1 - Math.max(0, glass - 50) / 50)
}

function applyTextColors(r, s, isDark) {
  if (s.fontColorMode === 'custom') {
    const fc = s.fontColorContrast ?? 50
    const fl = 10 + fc * 0.8
    r.setProperty('--ink', `hsl(0, 0%, ${fl.toFixed(0)}%)`)
    r.setProperty('--ink-dim', `hsl(0, 0%, ${Math.min(95, fl + 12).toFixed(0)}%)`)
    r.setProperty('--ink-muted', `hsl(0, 0%, ${Math.min(98, fl + 25).toFixed(0)}%)`)
  } else {
    // Default dynamic logic
    const ink = isDark ? '#ffffff' : '#000000'
    const inkDim = isDark ? '#a5a8aa' : '#666666'
    const inkMuted = isDark ? '#6f787c' : '#aaaaaa'
    
    r.setProperty('--ink', ink)
    r.setProperty('--ink-dim', inkDim)
    r.setProperty('--ink-muted', inkMuted)
    
    // View-specific overrides (The "Tresor" Patch)
    // Tresor is often lighter due to surface panels, so we might need dark text even in a "dark" global theme
    r.setProperty('--tresor-ink', '#000000')
    r.setProperty('--tresor-ink-dim', '#444444')
    r.setProperty('--chat-ink', ink)
  }
  r.setProperty('--white', isDark ? '#1a1a1a' : '#fff')
}

function applyNeumorphism(r, s, bgVal, bgLight, glowOp, h, sat) {
  const master = s.neuIntensity ?? 0
  const tintHue = s.neuTintHue ?? 210
  const tintSat = s.neuTintSat ?? 60
  
  let blendFactor = 0
  if (master > 0) {
    const bubbleEff = master * (s.neuBubbles ?? 50) / 100
    const inputEff = master * (s.neuInputs ?? 50) / 100
    const buttonEff = master * (s.neuButtons ?? 50) / 100
    const cardEff = master * (s.neuCards ?? 50) / 100

    // Tint shadows with Electric Hue/Sat — this is the LED backlight
    r.setProperty('--neu-bubble', neuShadow(bgVal, bubbleEff, 'raised', tintHue, tintSat))
    r.setProperty('--neu-input', neuShadow(bgLight, inputEff, 'inset', tintHue, tintSat))
    r.setProperty('--neu-button', neuShadow(bgLight, buttonEff, 'raised', tintHue, tintSat))
    r.setProperty('--neu-button-pressed', neuShadow(bgLight, buttonEff, 'inset', tintHue, tintSat))
    r.setProperty('--neu-card', neuShadow(bgVal, cardEff, 'raised', tintHue, tintSat))

    const neuInput = neuShadow(bgLight, inputEff, 'inset', tintHue, tintSat)
    r.setProperty('--shadow-inset', neuInput)
    r.setProperty('--neu-inset', neuInput)

    // Full System Neumorphic Tints
    const op = master / 100
    r.setProperty('--shadow-light', `-5px -5px 20px hsla(${tintHue}, ${tintSat}%, 75%, ${0.15 * op})`)
    r.setProperty('--shadow-dark', `10px 10px 20px rgba(0, 0, 0, ${0.5 * op})`)
    r.setProperty('--shadow-btn', `6px 6px 12px rgba(0,0,0,${0.4 * op}), -4px -4px 12px hsla(${tintHue}, ${tintSat}%, 75%, ${0.1 * op})`)
    r.setProperty('--shadow-well', `inset 6px 6px 12px rgba(0,0,0,${0.6 * op}), inset -4px -4px 12px rgba(255,255,255,${0.05 * op})`)
    
    // Tint the background based on hue selection and depth
    // Increased saturation to tintSat instead of 15%
    r.setProperty('--bg-start', `hsl(${tintHue}, ${tintSat}%, ${bgVal}%)`)
    r.setProperty('--bg-end', `hsl(${tintHue}, ${tintSat}%, ${Math.max(10, bgVal - 20)}%)`)

    if (bubbleEff > 20) {
      blendFactor = Math.min(1, (bubbleEff - 20) / 80) * 0.7
    }
  } else {
    r.setProperty('--neu-bubble', 'none')
    r.setProperty('--neu-input', 'none')
    r.setProperty('--neu-button', 'none')
    r.setProperty('--neu-button-pressed', 'none')
    r.setProperty('--neu-card', 'none')
    r.setProperty('--shadow-inset', 'none')
    r.setProperty('--neu-inset', 'none')
    
    const hue = s.deepHue ?? 220
    const tint = (s.deepInt ?? 45) / 3
    r.setProperty('--bg-start', `hsl(${hue}, ${tint}%, ${bgVal}%)`)
    r.setProperty('--bg-end', `hsl(${hue}, ${tint}%, ${bgVal}%)`)
  }
  return blendFactor
}

function applyBgLayers(s, sat, deepHue, tintSat, bgVal, h, depth) {
  cacheBgEls()
  if (bgDeep) {
    bgDeep.style.background = `hsl(${deepHue},${tintSat.toFixed(0)}%,${bgVal.toFixed(0)}%)`
    bgDeep.style.filter = `contrast(${(s.bgContrast ?? 100)}%) saturate(${(s.bgSaturate ?? 100)}%)`
  }
  if (bgL1) {
    const l1Int = (s.l1Int ?? 70) / 100
    const pos = angleToPos(s.l1Angle ?? 145)
    bgL1.style.background = `radial-gradient(ellipse at ${pos}, hsla(${s.l1Hue ?? 223},${sat}%, 50%, ${(l1Int * 0.15).toFixed(3)}), transparent 70%)`
  }
  if (bgL2) {
    const l2Int = (s.l2Int ?? 55) / 100
    const pos = angleToPos(s.l2Angle ?? 315)
    bgL2.style.background = `radial-gradient(ellipse at ${pos}, hsla(${s.l2Hue ?? 273},${sat}%, 50%, ${(l2Int * 0.12).toFixed(3)}), transparent 70%)`
  }
  if (bgDepth) bgDepth.style.background = `rgba(0,0,0,${(depth / 100 * 0.15).toFixed(3)})`

  // FX Layers
  const fxIds = ['bg-temp', 'bg-dodge', 'bg-shadow', 'bg-diff', 'bg-hshift']
  const fxKeys = ['tempInt', 'dodgeInt', 'shadowInt', 'diffInt', 'hshiftInt']
  for (let i = 0; i < fxIds.length; i++) {
    const el = document.getElementById(fxIds[i])
    if (el) {
      const val = (s[fxKeys[i]] ?? 0) / 100
      el.style.opacity = val.toFixed(2)
    }
  }
}

// Device colours (styles/design.css): unless the style uses its own colours, the display follows
// the chosen design, Brandung or Abendglut, hell or dunkel. Typography, corner radius and panel
// sizes still come from the style. Everything else reads the colour roles, so a design switch
// needs only a fresh call for the two rgb triplets below.
function hexToTriplet(value) {
  const hex = String(value).trim().replace(/^#/, '')
  if (!/^[0-9a-f]{6}$/i.test(hex)) return null
  const n = parseInt(hex, 16)
  return `${n >> 16},${(n >> 8) & 255},${n & 255}`
}

const role = name => `var(--farbe-${name})`
const DEVICE_COLOURS = {
  '--ink': role('text'), '--ink-dim': role('text-leise'), '--ink-muted': role('text-leise'),
  '--chat-ink': role('text'), '--tresor-ink': role('text'), '--tresor-ink-dim': role('text-leise'),
  '--white': role('kachel'), '--border': role('linie'),
  '--surface': role('flaeche'), '--surface-alpha': '1', '--surface-dark': role('flaeche'),
  '--bg': role('display'), '--bg-alpha': '1', '--bg-start': role('display'), '--bg-end': role('display'),
  '--header-bg': role('display'), '--footer-bg': role('display'), '--sidebar-bg': role('display'),
  '--header-blur': 'none', '--footer-blur': 'none', '--sidebar-blur': 'none', '--glass-blur': 'none',
  // Neutral bubbles, colour only on names (design brief 9.2, variant B)
  '--bubble-bg-a': role('flaeche'), '--bubble-bg-b': role('flaeche'), '--nav-btn-bg': role('kachel'),
  '--person-a': role('akzent-text'), '--person-a-dark': role('akzent-text'), '--person-b': role('text-leise'),
  '--person-a-bg': 'transparent', '--person-b-bg': 'transparent',
  '--person-a-border': role('akzent-text'), '--person-b-border': role('text-leise'),
  '--accent-blue': role('akzent-text'), '--accent-glow': 'transparent', '--online': role('punkt'),
  '--active-shadow': 'none', '--neu-bubble': 'var(--tiefe-karte)', '--neu-card': 'var(--tiefe-karte)',
  '--neu-input': 'none', '--neu-button': 'none', '--neu-button-pressed': 'none', '--neu-inset': 'none',
  '--shadow-inset': 'none', '--shadow-btn': 'none', '--shadow-well': 'none', '--shadow-dark': 'none',
  '--shadow-light': 'transparent', '--scrollbar-color': role('linie'),
}

let lastStyle = null
let waitingForStyles = false

function applyDeviceColours(r) {
  const roles = getComputedStyle(document.documentElement)
  const display = hexToTriplet(roles.getPropertyValue('--farbe-display'))
  const flaeche = hexToTriplet(roles.getPropertyValue('--farbe-flaeche'))
  if (!display || !flaeche) {
    // The stylesheet with the roles is not applied yet: try again once the page has loaded.
    if (!waitingForStyles && document.readyState !== 'complete') {
      waitingForStyles = true
      window.addEventListener('load', () => { waitingForStyles = false; if (lastStyle) applyStyle(lastStyle) }, { once: true })
    }
    return false
  }
  for (const [name, value] of Object.entries(DEVICE_COLOURS)) r.setProperty(name, value)
  r.setProperty('--surface-rgb', flaeche)
  r.setProperty('--bg-rgb', display)
  cacheBgEls()
  if (bgDeep) { bgDeep.style.background = role('display'); bgDeep.style.filter = 'none' }
  for (const el of [bgL1, bgL2, bgDepth]) if (el) el.style.background = 'none'
  for (const id of ['bg-temp', 'bg-dodge', 'bg-shadow', 'bg-diff', 'bg-hshift']) {
    const el = document.getElementById(id)
    if (el) el.style.opacity = '0'
  }
  return true
}

export function applyStyle(s) {
  lastStyle = s
  loadShadowFidelity(s)
  const r = document.documentElement.style
  const h = s.accentHue ?? 25
  const sat = s.accentSat ?? 62
  const l = s.accentLight ?? 50

  // --- Accent colors (first person) ---
  r.setProperty('--person-a', `hsl(${h},${Math.max(30, sat)}%,${Math.min(l, 55)}%)`)
  r.setProperty('--person-a-dark', `hsl(${h},${Math.max(30, sat)}%,${Math.min(l, 40)}%)`)

  // --- Second person: complementary ---
  const bH = (h + 195) % 360
  const bSat = Math.max(30, sat * 0.8)
  const bL = Math.min(55, l * 0.75)
  r.setProperty('--person-b', `hsl(${bH},${bSat}%,${bL}%)`)

  // --- Task 4: Define missing variables ---
  r.setProperty('--accent-blue', `var(--person-a)`)
  r.setProperty('--accent-glow', `hsla(${h}, ${sat}%, ${l}%, 0.4)`)
  r.setProperty('--ease-physical', 'cubic-bezier(0.22, 1, 0.36, 1)')

  // --- Surface ---
  r.setProperty('--radius', `${s.radius ?? 12}px`)
  r.setProperty('--radius-sm', `${Math.max(2, (s.radius ?? 12) / 2)}px`)
  
  // Wire the missing blur slider (capped at 40px for perf)
  const blurVal = Math.min(40, s.blur ?? 31)
  r.setProperty('--glass-blur', `blur(${blurVal}px)`)

  const borderAlpha = (s.borderAlpha ?? 0) / 100
  const surfAlpha = (s.surfAlpha ?? 8) / 100
  const bgLight = 80 + surfAlpha * 15

  // --- Background from darkness mood (wire bgBaseL) ---
  const bgBaseL = s.bgBaseL ?? 1
  const depth = s.bgDepth ?? 30
  const bgVal = Math.max(3, bgBaseL + (85 - bgBaseL) * (1 - depth / 100))

  // Dynamic bubble gradients — replace hardcoded hex
  const bubbleLight = Math.min(bgVal + 12, 45)
  const bubbleDark = Math.max(bgVal - 8, 5)
  r.setProperty('--bubble-bg-a', `linear-gradient(145deg, hsl(${h}, ${Math.min(sat, 20)}%, ${bubbleLight}%), hsl(${h}, ${Math.min(sat, 15)}%, ${bubbleDark}%))`)
  r.setProperty('--bubble-bg-b', `linear-gradient(145deg, hsl(${bH}, ${Math.min(bSat, 15)}%, ${bubbleLight}%), hsl(${bH}, ${Math.min(bSat, 10)}%, ${bubbleDark}%))`)
  r.setProperty('--nav-btn-bg', `linear-gradient(145deg, hsl(${h}, ${Math.min(sat, 10)}%, ${bubbleLight}%), hsl(${h}, ${Math.min(sat, 8)}%, ${bubbleDark}%))`)

  // --surface-dark for the second person's bubbles (fallback)
  r.setProperty('--surface-dark', `hsl(${bH}, ${Math.min(sat, 15)}%, ${Math.max(5, bgVal - 15)}%)`)

  // --- Warmth tint ---
  const deepHue = s.deepHue ?? 220
  const deepInt = s.deepInt ?? 45
  const tintSat = deepInt > 10 ? Math.min(deepInt / 3, 25) : 0

  // --- Adaptive text color ---
  const isDark = bgVal < 55
  applyTextColors(r, s, isDark)

  r.setProperty('--border', isDark
    ? `rgba(255,255,255,${(0.06 + borderAlpha * 0.10).toFixed(3)})`
    : `rgba(0,0,0,${(0.08 + borderAlpha * 0.12).toFixed(3)})`)

  // --- Surface / BG ---
  const surfaceRgb = hslToRgb(h, Math.min(sat, 8), bgLight)
  const bgRgb = hslToRgb(deepHue, tintSat, bgVal)
  const surfaceAlpha = isDark ? 0.88 : 0.92
  const bgAlpha = isDark ? 0.82 : 0.88

  r.setProperty('--surface', `hsl(${h},${Math.min(sat, 8)}%,${bgLight.toFixed(0)}%)`)
  r.setProperty('--surface-rgb', surfaceRgb)
  r.setProperty('--surface-alpha', surfaceAlpha)
  r.setProperty('--bg', `hsl(${deepHue},${tintSat.toFixed(0)}%,${bgVal.toFixed(0)}%)`)
  r.setProperty('--bg-rgb', bgRgb)
  r.setProperty('--bg-alpha', bgAlpha)

  // --- Geometry Reactivity (The "Full Picture" Patch) ---
  r.setProperty('--sidebar-width', `${s.sidebarWidth ?? 56}px`)
  r.setProperty('--header-height', `${s.headerHeight ?? 80}px`)
  r.setProperty('--footer-height', `${s.footerHeight ?? 80}px`)

  // --- Panel backgrounds ---
  const sbLight = isDark ? 8 : 5
  const sidebar = panelBg(s.sidebarHue ?? 0, s.sidebarGlass ?? 0, sbLight, 15)
  r.setProperty('--sidebar-bg', sidebar.color)
  r.setProperty('--sidebar-blur', sidebar.blur > 0 ? `blur(${sidebar.blur}px)` : 'none')
  
  const header = panelBg(s.headerHue ?? 0, s.headerGlass ?? 0, bgLight, Math.min(sat, 10))
  r.setProperty('--header-bg', header.color)
  r.setProperty('--header-blur', header.blur > 0 ? `blur(${header.blur}px)` : 'none')
  
  const footer = panelBg(s.footerHue ?? 0, s.footerGlass ?? 0, bgLight, Math.min(sat, 10))
  r.setProperty('--footer-bg', footer.color)
  r.setProperty('--footer-blur', footer.blur > 0 ? `blur(${footer.blur}px)` : 'none')

  // --- Glow ---
  const glowOp = (s.glowOp ?? 0) / 100
  if (glowOp > 0.2) {
    r.setProperty('--active-shadow', `0 2px 12px hsla(${h},${sat}%,${l}%,${(glowOp * 0.3).toFixed(2)})`)
  } else {
    r.setProperty('--active-shadow', '0 2px 8px rgba(0,0,0,0.15)')
  }

  // --- Neumorphism ---
  applyNeumorphism(r, s, bgVal, bgLight, glowOp, h, sat)

  // --- Typography ---
  const selectedFont = fontFams[s.fontFam ?? 0]
  r.setProperty('--font-family', selectedFont)
  r.setProperty('--message-size', `${Number(s.fontSize ?? 13) + 1}px`)
  r.setProperty('--message-weight', String(s.fontWeight ?? 400))
  document.body.style.fontFamily = selectedFont
  if (s.fontSize) document.body.style.fontSize = `${s.fontSize}px`
  if (s.fontWeight) document.body.style.fontWeight = s.fontWeight

  // === Background Layer Rendering ===
  applyBgLayers(s, sat, deepHue, tintSat, bgVal, h, depth)

  const device = s.farbquelle !== 'eigen' && applyDeviceColours(r)
  document.documentElement.dataset.farbquelle = device ? 'geraet' : 'eigen'

  if (!driftStarted) {
    driftStarted = true
    startDrift(35)
  }
}
