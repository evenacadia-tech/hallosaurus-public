import { db } from './supabase.js'

const STORAGE_KEY = 'hallosaurus_style_v2'

export const styleDefaults = {
  accentHue: 25, accentSat: 62, accentLight: 76,
  glowOp: 59, blur: 31, surfAlpha: 19, borderAlpha: 0, radius: 14,
  bgBaseL: 1, deepHue: 220, deepInt: 45, deepAngle: 170,
  l1Hue: 223, l1Int: 70, l1Angle: 145,
  l2Hue: 273, l2Int: 55, l2Angle: 315,
  bgDepth: 30, bgContrast: 100, bgSaturate: 100,
  // FX Intensities
  tempInt: 0, dodgeInt: 0, shadowInt: 0, diffInt: 0, hshiftInt: 0,
  // 5: Figtree, the typeface of the design template (lib/engine.js, fontFams)
  fontFam: 5, fontSize: 13, fontWeight: 400,
  // Font color
  fontColorMode: 'auto', fontColorContrast: 50,
  // Panels
  sidebarWidth: 56, headerHeight: 80, footerHeight: 80,
  // Depth (neumorphism)
  neuIntensity: 55, neuTintHue: 210, neuTintSat: 60,
  neuBubbles: 50, neuInputs: 50, neuButtons: 50, neuCards: 50,
  // Shadow fidelity
  neuShadowDist: 50, neuShadowBlur: 50, neuLightAngle: 135,
  neuLightInt: 50, neuDarkInt: 50, neuSurfaceL: 50,
  neuBevelSharp: 50, neuInsetDepth: 50, neuTintStr: 50, neuAO: 0,
  // 'geraet': the display takes its colours from the device design (styles/design.css);
  // 'eigen': the editor's own colours, glow and depth as before the device designs
  farbquelle: 'geraet',
}

// Controls that keep the device colours: typography, corner radius and panel sizes. Every other
// control is about colour, glow or depth and switches the style to its own colours.
const DEVICE_NEUTRAL = new Set(['fontFam', 'fontSize', 'fontWeight', 'radius', 'sidebarWidth', 'headerHeight', 'footerHeight', 'farbquelle'])
const ownColours = (data, key) => { if (!DEVICE_NEUTRAL.has(key)) data.farbquelle = 'eigen' }

export const stylePresets = [
  { name: 'Nacht',  accentHue: 25,  accentSat: 62,  accentLight: 76, glowOp: 59, blur: 31, surfAlpha: 19, bgBaseL: 4, deepHue: 220, deepInt: 45, deepAngle: 170, l1Hue: 223, l1Int: 70, l1Angle: 145, l2Hue: 273, l2Int: 55, l2Angle: 315, bgDepth: 30, bgContrast: 150, bgSaturate: 120 },
  { name: 'Glut',   accentHue: 15,  accentSat: 100, accentLight: 60, glowOp: 65, blur: 18, surfAlpha: 7,  bgBaseL: 3, deepHue: 5,   deepInt: 60, deepAngle: 180, l1Hue: 15,  l1Int: 85, l1Angle: 160, l2Hue: 355, l2Int: 65, l2Angle: 300, bgDepth: 35, bgContrast: 180, bgSaturate: 180 },
  { name: 'Wald',   accentHue: 145, accentSat: 80,  accentLight: 52, glowOp: 40, blur: 24, surfAlpha: 9,  bgBaseL: 4, deepHue: 160, deepInt: 50, deepAngle: 160, l1Hue: 145, l1Int: 75, l1Angle: 130, l2Hue: 190, l2Int: 60, l2Angle: 310, bgDepth: 25, bgContrast: 160, bgSaturate: 150 },
  { name: 'Polarlicht', accentHue: 175, accentSat: 95,  accentLight: 55, glowOp: 50, blur: 28, surfAlpha: 10, bgBaseL: 3, deepHue: 190, deepInt: 55, deepAngle: 165, l1Hue: 175, l1Int: 80, l1Angle: 170, l2Hue: 250, l2Int: 65, l2Angle: 350, bgDepth: 20, bgContrast: 170, bgSaturate: 200 },
  { name: 'Dämmerung', accentHue: 305, accentSat: 85,  accentLight: 65, glowOp: 45, blur: 20, surfAlpha: 8,  bgBaseL: 3, deepHue: 260, deepInt: 50, deepAngle: 175, l1Hue: 280, l1Int: 70, l1Angle: 140, l2Hue: 340, l2Int: 55, l2Angle: 320, bgDepth: 30, bgContrast: 165, bgSaturate: 160 },
  { name: 'Neon',   accentHue: 195, accentSat: 100, accentLight: 65, glowOp: 80, blur: 16, surfAlpha: 6,  bgBaseL: 3, deepHue: 210, deepInt: 65, deepAngle: 150, l1Hue: 195, l1Int: 90, l1Angle: 135, l2Hue: 230, l2Int: 75, l2Angle: 315, bgDepth: 15, bgContrast: 200, bgSaturate: 250 },
  { name: 'Dunst',  accentHue: 270, accentSat: 100, accentLight: 70, glowOp: 50, blur: 25, surfAlpha: 7,  bgBaseL: 4, deepHue: 250, deepInt: 50, deepAngle: 168, l1Hue: 240, l1Int: 72, l1Angle: 155, l2Hue: 310, l2Int: 58, l2Angle: 335, bgDepth: 22, bgContrast: 155, bgSaturate: 170 },
  { name: 'Stein',  accentHue: 220, accentSat: 30,  accentLight: 65, glowOp: 25, blur: 15, surfAlpha: 12, bgBaseL: 5, deepHue: 225, deepInt: 40, deepAngle: 180, l1Hue: 220, l1Int: 50, l1Angle: 150, l2Hue: 240, l2Int: 40, l2Angle: 330, bgDepth: 40, bgContrast: 190, bgSaturate: 100 },
].map(preset => ({ ...preset, farbquelle: 'eigen' }))

// First preset: the colours of the chosen device design (Brandung or Abendglut, hell or dunkel).
export const devicePreset = { name: 'Gerätefarben', farbquelle: 'geraet' }

// Mood slider curves: mood value (0-100) → raw param values
const moodCurves = {
  darkness: {
    params: ['bgBaseL', 'bgDepth', 'deepInt'],
    apply(v) {
      return {
        bgBaseL:  Math.round(5 - v * 0.05),          // 5→0
        bgDepth:  Math.round(v),                       // 0→100
        deepInt:  Math.round(20 + v * 0.4),            // 20→60
      }
    },
    read(state) {
      return Math.round(state.bgDepth)
    },
  },
  warmth: {
    params: ['deepHue', 'l1Hue', 'l2Hue'],
    apply(v) {
      // 0 = cool (220), 100 = warm (30)
      const hue = Math.round(220 + (30 - 220 + 360) % 360 * v / 100) % 360
      return {
        deepHue: hue,
        l1Hue: (hue + 3) % 360,
        l2Hue: (hue + 50) % 360,
      }
    },
    read(state) {
      // Approximate: distance from 220 toward 30
      const d = ((state.deepHue - 220 + 360) % 360)
      const target = (30 - 220 + 360) % 360 // 170
      return Math.round(Math.min(100, d / target * 100))
    },
  },
  glow: {
    params: ['glowOp', 'dodgeInt', 'accentLight'],
    apply(v) {
      return {
        glowOp:      Math.round(v * 0.8),              // 0→80
        dodgeInt:    Math.round(v * 0.5),              // 0→50
        accentLight: Math.round(45 + v * 0.35),        // 45→80
      }
    },
    read(state) {
      return Math.round(state.glowOp / 0.8)
    },
  },
}

export class StyleState {
  #data
  #detached = new Set()
  #listeners = []
  #channel

  constructor() {
    this.#data = { ...styleDefaults }
    this.#channel = new BroadcastChannel('hallosaurus_style_sync')
  }

  load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
      for (const k of Object.keys(styleDefaults)) {
        this.#data[k] = saved[k] ?? styleDefaults[k]
      }
      // A style saved before the device designs used Poppins as its default; it moves to the
      // device's typeface with the device colours.
      if (saved.fontFam !== undefined && saved.farbquelle === undefined && Number(saved.fontFam) === 0) this.#data.fontFam = styleDefaults.fontFam
      if (Array.isArray(saved._detached)) {
        this.#detached = new Set(saved._detached)
      }
    } catch { /* use defaults */ }
    return this
  }

  // The style stays on this device: other windows here follow, the other person does not.
  // Only shareStyle() below hands it to both.
  save() {
    const obj = { ...this.#data, _detached: [...this.#detached] }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(obj))
    this.#channel.postMessage({ type: 'style_update', state: this.#data })
    this.#notify()
  }

  get(key) { return this.#data[key] }
  getAll() { return { ...this.#data } }

  set(key, val) {
    this.#data[key] = val
    ownColours(this.#data, key)
    this.#detached.add(key)
    this.save()
  }

  setRaw(key, val) {
    // Set without marking as detached (used by mood sliders, presets)
    this.#data[key] = val
    ownColours(this.#data, key)
  }

  setMood(name, val) {
    const curve = moodCurves[name]
    if (!curve) return
    const params = curve.apply(val)
    for (const [k, v] of Object.entries(params)) {
      this.#data[k] = v
      this.#detached.delete(k)
    }
    this.#data.farbquelle = 'eigen'
    this.save()
  }

  getMoodValue(name) {
    const curve = moodCurves[name]
    return curve ? curve.read(this.#data) : 0
  }

  getMoodParams(name) {
    return moodCurves[name]?.params || []
  }

  isDetached(key) { return this.#detached.has(key) }

  hasAnyDetached(moodName) {
    const params = moodCurves[moodName]?.params || []
    return params.some(p => this.#detached.has(p))
  }

  applyPreset(preset) {
    Object.assign(this.#data, { ...styleDefaults, ...preset })
    this.#detached.clear()
    this.save()
  }

  applyRemote(state) {
    Object.assign(this.#data, state)
    this.#notify()
  }

  subscribe(fn) {
    this.#listeners.push(fn)
    return () => { this.#listeners = this.#listeners.filter(f => f !== fn) }
  }

  onBroadcast(fn) {
    // Primary: BroadcastChannel (same process)
    this.#channel.onmessage = ({ data: msg }) => {
      if (msg.type === 'style_update') {
        this.applyRemote(msg.state)
        fn(this.#data)
      }
    }
    // Fallback: localStorage storage event (works across separate processes)
    window.addEventListener('storage', e => {
      if (e.key === STORAGE_KEY && e.newValue) {
        try {
          const saved = JSON.parse(e.newValue)
          this.applyRemote(saved)
          fn(this.#data)
        } catch { /* ignore parse errors */ }
      }
    })
  }

  toJSON() { return { ...this.#data } }

  #notify() {
    for (const fn of this.#listeners) fn(this.#data)
  }
}

// Shared style (sql/style-shared.sql): "Für beide übernehmen" stores a style with a revision in
// the row 'stil_beide'. Each device adopts a revision newer than the last one it adopted and
// keeps its own style otherwise, so a slider move on one device never changes the other.
// The old row 'style' stays for shipped editors and no longer reaches anyone.
const SHARED_ROW = 'stil_beide'
const LEGACY_ROW = 'style'
const ADOPTED_SLOT = 'hallosaurus_stil_beide_revision'

export function adoptedRevision() {
  const revision = Number(localStorage.getItem(ADOPTED_SLOT))
  return Number.isSafeInteger(revision) && revision > 0 ? revision : 0
}

function adoptShared(state, shared) {
  const revision = Number(shared?.revision)
  if (!Number.isSafeInteger(revision) || revision <= adoptedRevision()) return false
  if (!shared.stil || typeof shared.stil !== 'object' || Array.isArray(shared.stil)) return false
  localStorage.setItem(ADOPTED_SLOT, String(revision))
  state.applyPreset(shared.stil)
  return true
}

export async function readStyleRows() {
  const { data, error } = await db.from('app_config').select('key,value').in('key', [SHARED_ROW, LEGACY_ROW])
  if (error) throw error
  const row = key => data?.find(entry => entry.key === key)?.value ?? null
  return { shared: row(SHARED_ROW), legacy: row(LEGACY_ROW) }
}

// At start: adopt a newer shared style. Until anyone shares one, a device that has not yet
// switched to personal styles starts once from the old shared style, so its look stays as it was.
export async function loadSharedStyle(state) {
  try {
    const { shared, legacy } = await readStyleRows()
    if (shared) return adoptShared(state, shared)
    if (legacy && typeof legacy === 'object' && localStorage.getItem(ADOPTED_SLOT) === null) {
      localStorage.setItem(ADOPTED_SLOT, '0')
      // The old default Poppins (0) becomes the device's typeface; "Bisheriger Stil" keeps it.
      state.applyPreset({ ...legacy, fontFam: Number(legacy.fontFam) ? legacy.fontFam : styleDefaults.fontFam })
      return true
    }
  } catch { /* no shared style reachable: keep the own one */ }
  return false
}

export function watchSharedStyle(state) {
  return db.channel('config-rt')
    .on('postgres_changes', {
      event: '*', schema: 'public', table: 'app_config', filter: `key=eq.${SHARED_ROW}`,
    }, change => { if (change.new?.value) adoptShared(state, change.new.value) })
    .subscribe()
}

// "Für beide übernehmen": needs a personal key and the last shared revision this device knows.
export async function shareStyle(state, key) {
  const { data, error } = await db.rpc('hallo_aussehen_uebernehmen', {
    p_schluessel: key, p_stil: state.toJSON(), p_revision: adoptedRevision(),
  })
  if (error) throw error
  localStorage.setItem(ADOPTED_SLOT, String(data.revision))
  return data
}
