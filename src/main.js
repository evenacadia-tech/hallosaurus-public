import './styles/design.css'
import './styles/base.css'
import './styles/layout.css'
import './styles/chat.css'
import './styles/tresor.css'
import './styles/editor.css'
import './styles/identity.css'
import './styles/neumorph-theme.css'
import './styles/kanaele.css'
import './styles/home.css'
import './styles/display.css'
import './styles/anruf.css'
import './styles/fragen.css'
import './styles/chat-komfort.css'

import { StyleState, loadSharedStyle, watchSharedStyle } from './lib/state.js'
import { applyStyle } from './lib/engine.js'
import { db } from './lib/supabase.js'
import { identity, whoAmI } from './lib/identity.js'
import { loadHistory, startRealtime, send, showChannel, localMsg, messageRow } from './chat/messages.js'
import { KANAELE, kanal, kanalDaten, kanalMerken } from './chat/kanaele.js'
import { startPresence, startTyping } from './chat/presence.js'
import { initUpload, hasAttachment, sendAttachment, renderAttachmentDraft } from './chat/upload.js'
import { switchDraft } from './chat/drafts.js'
import { setupAudio, playNotif, requestNotifPerm, showDesktopNotif } from './chat/notifications.js'
import { initVault, refreshVault, renderVault, revealEntry, latestDecision } from './tresor/vault.js'
import { initRounds, backInRounds, setRoundsView, refreshRounds, revealRound, prepareRound } from './rounds.js'
import { initWriting, setWritingView, refreshWritingCount, pollWriting } from './writing.js'
import { initWorkbench, openTab, backInWorkbench, resetWorkbench } from './workbench/index.js'
import { initDesktop } from './desktop.js'
import { rpc } from './lib/workspace.js'
import { melden, beobachten } from './lib/geraet.js'
import { designLaden } from './lib/design.js'
import { initEinstellungen, initClaudeStatus, initEntscheidung, namenZeigen, zeigeEntscheidung, appUebergang, projektZeigen } from './home.js'
import { mountEditor } from './editor/index.js'
import { PERSONEN, andere } from './lib/personen.js'
import { startFragen } from './fragen/index.js'
import { startChatKomfort } from './chat/komfort.js'

// Colour design and display mode chosen on this device (styles/design.css)
designLaden()

// State
const state = new StyleState()
state.load()
applyStyle(state.getAll())

state.onBroadcast(s => applyStyle(s))
state.subscribe(s => applyStyle(s))
new MutationObserver(() => applyStyle(state.getAll()))
  .observe(document.documentElement, { attributes: true, attributeFilter: ['data-design', 'data-modus'] })

// Shared style: only "Für beide übernehmen" in the style editor reaches the other person
// (lib/state.js, sql/style-shared.sql). A slider move stays on this device.
const loadGlobalStyle = () => loadSharedStyle(state)

// In the Windows app the page becomes the display of the device casing (src/desktop.js).
initDesktop()

// Identity: personal key → name from the database (one of PERSONEN in lib/personen.js)
// Pages opened from disk share one localStorage in Chrome, whatever their folder, so the key
// lives in a slot named after the app.
const KEY_SLOT = 'hallosaurus_key'
let myName = null
let otherName = ''

function applyIdentity(key, name) {
  identity.key = key
  identity.name = myName = name
  localStorage.setItem(KEY_SLOT, key)
  otherName = andere(name)
  document.getElementById('other-label').textContent = otherName
  namenZeigen(myName, otherName)
  document.getElementById('identity-overlay').style.display = 'none'
  melden('angemeldet', { name, demo: false })
  init()
}

// Demo key for showing the interface in a talk: '123' typed into
// the key field opens an empty chat as the first person. It sends nothing and reads only the shared
// style, so the page looks as usual. Nothing is stored: a real key saved in this browser
// stays as it is, and a reload asks for a key again. Typed messages appear only on this
// screen; the Tresor stays empty.
const DEMO_KEY = '123'
let demo = false
let demoCount = 0

function startDemo() {
  demo = true
  identity.name = myName = PERSONEN[0]
  otherName = PERSONEN[1]
  document.getElementById('other-label').textContent = otherName
  namenZeigen(myName, otherName)
  document.getElementById('identity-key').value = ''
  document.getElementById('identity-error').textContent = ''
  document.getElementById('identity-overlay').style.display = 'none'
  melden('angemeldet', { name: myName, demo: true })
  showChannel(kanal.id, myName, chatCallbacks)
  loadGlobalStyle()
}

function appendDemo(message) {
  localMsg({ id: `demo-${++demoCount}`, user_name: myName, art: 'mensch', created_at: Date.now(), kanal: kanal.id, ...message }, myName)
}

function sendDemo() {
  const inp = document.getElementById('msg-input')
  const txt = inp?.value.trim()
  if (!txt) return
  appendDemo({ message: txt })
  inp.value = ''
}

async function tryKey(key, showError) {
  if (showError && key === DEMO_KEY) { startDemo(); return }
  const overlay = document.getElementById('identity-overlay')
  if (!showError && key) overlay.style.display = 'none'
  const who = key ? await whoAmI(key) : null
  if (who?.art === 'mensch') { applyIdentity(key, who.name); return }
  overlay.style.display = ''
  if (showError) document.getElementById('identity-error').textContent = 'Unbekannter Schlüssel.'
}

document.getElementById('identity-form')?.addEventListener('submit', e => {
  e.preventDefault()
  tryKey(document.getElementById('identity-key').value.trim(), true)
})

// Home menu and apps: the display opens on the home menu, every app fills the
// display, and the home bar leads back to the icon the app came from.
const VIEWS = ['home', 'chat', 'tresor', 'rounds', 'writing', 'terminal', 'editor', 'settings', 'work', 'anruf']
const views = Object.fromEntries(VIEWS.map(name => [name, document.getElementById(name + '-view')]))
const icons = { chat: 'nav-chat', tresor: 'nav-tresor', rounds: 'nav-rounds', writing: 'nav-writing', terminal: 'nav-terminal', editor: 'nav-editor', settings: 'nav-settings' }

let unreadCount = 0
let currentView = 'home'
let workIcon = 'nav-work'
let beforeCall
let callIcon
let workbenchHeld = false
let workbenchStale = false
const iconFor = name => name === 'anruf' ? callIcon : document.getElementById(name === 'work' ? workIcon : icons[name])
const projects = document.getElementById('kanaele')
const projectApps = ['chat', 'tresor', 'rounds', 'writing', 'work']

function showView(name, channelChanged = false) {
  const previous = currentView
  currentView = name
  for (const view of VIEWS) views[view].classList.toggle('hidden', view !== name)
  document.body.dataset.app = name
  if (name !== previous) {
    // A call only lies over the workbench: its form survives until another app takes over.
    if (name === 'anruf' && previous === 'work') workbenchHeld = true
    else if (name === 'work') workbenchHeld = false
    else if (previous === 'work' || workbenchHeld) {
      workbenchHeld = false
      resetWorkbench()
    }
  }
  projects.hidden = !projectApps.includes(name)
  if (!projects.hidden && projects.parentElement !== views[name]) views[name].querySelector('.workspace-heading').after(projects)
  // A project switch under a call emptied the held workbench: coming back, it opens that project's tab afresh.
  if (name === 'work' && (channelChanged || workbenchStale)) openTab()
  if (name !== 'anruf') workbenchStale = false

  // Apply view class to body for view-specific CSS/Engine overrides
  document.body.classList.toggle('view-chat', name === 'chat')
  document.body.classList.toggle('view-tresor', name === 'tresor')

  if (name === 'chat') {
    unreadCount = 0
    document.getElementById('chat-badge').classList.remove('on')
    // Messages that arrived while the chat was hidden could not scroll it; open at the newest.
    if (previous !== 'chat') {
      const box = document.getElementById('messages')
      requestAnimationFrame(() => { box.scrollTop = box.scrollHeight })
    }
  }
  if (name === 'tresor' || channelChanged) {
    renderVault()
    if (identity.key) refreshVault(kanal.id)
  }
  if (name === 'home') zeigeEntscheidung(latestDecision(kanal.id))
  if (name === 'editor') editorOeffnen()
  setRoundsView(name === 'rounds', channelChanged)
  setWritingView(name === 'writing', channelChanged)
  if (previous !== name) appUebergang({ von: views[previous], nach: views[name], icon: iconFor(name === 'home' ? previous : name), heim: name === 'home' })
  // Back home, the focus returns to the icon of the app just closed.
  if (name === 'home' && previous !== 'home') iconFor(previous)?.focus()
  if (name !== previous && name !== 'home') {
    const target = views[name].querySelector('h1') || views[name]
    target.tabIndex = -1
    target.focus({ preventScroll: true })
  }
  melden('app', { app: name })
}

// Set initial view
showView(currentView)

document.getElementById('nav-home').addEventListener('click', () => showView('home'))
for (const [app, id] of Object.entries(icons)) document.getElementById(id).addEventListener('click', () => showView(app))
for (const [id, tab] of [['nav-work', 'plans'], ['nav-handoff', 'handoff']]) {
  document.getElementById(id).addEventListener('click', () => {
    workIcon = id
    showView('work')
    openTab(tab)
  })
}

function openCallView(origin) {
  if (currentView === 'anruf') return
  beforeCall = { view: currentView, focus: document.activeElement }
  callIcon = origin?.classList.contains('anruf-knopf') ? origin : null
  showView('anruf')
}

function goBack() {
  if (currentView === 'anruf') {
    showView(beforeCall?.view ?? 'home')
    const focus = beforeCall?.focus
    const target = focus?.getClientRects().length ? focus : callIcon
    if (target?.getClientRects().length) target.focus({ preventScroll: true })
    return
  }
  if (currentView === 'rounds' && backInRounds()) return
  if (currentView === 'work' && backInWorkbench()) return
  if (currentView !== 'home') showView('home')
}
for (const header of document.querySelectorAll('.view > .workspace-heading')) {
  const back = document.getElementById('app-back-template').content.firstElementChild.cloneNode(true)
  back.addEventListener('click', goBack)
  header.prepend(back)
}
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || currentView === 'home') return
  if (document.querySelector('dialog[open], .geraet-projektwahl')) return
  if (currentView === 'terminal' && event.target.closest('#terminal-view :is(textarea,input,[contenteditable=true],.xterm)')) return
  event.preventDefault()
  goBack()
})
initEinstellungen()
initClaudeStatus({ oeffnen: () => showView('terminal'), chat: () => showView('chat') })

// The style editor mounts once inside the display; editor.html stays a standalone page.
let editorMounted = false
function editorOeffnen() {
  if (editorMounted) return
  editorMounted = true
  mountEditor(document.getElementById('editor-flaeche'), {
    state, schluessel: () => identity.key, schliessen: () => showView('home'),
  })
}

// Send message
initUpload()
function sendNow() {
  if (hasAttachment()) return sendAttachment(demo ? appendDemo : null)
  return demo ? sendDemo() : send(myName)
}
document.getElementById('send-btn')?.addEventListener('click', sendNow)
document.getElementById('msg-input')?.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return
  e.preventDefault()
  sendNow()
})

// Audio + notifications
setupAudio()

const chatCallbacks = {
  onBell(channel) { if (channel === kanal.id) { refreshRounds(); pollWriting() } },
  onNewMessage(msg) {
    if (currentView !== 'chat') {
      unreadCount++
      document.getElementById('chat-badge').classList.add('on')
    }
    playNotif()
    // A new proposal already receives its own clickable desktop notification.
    if (!/^Tresor-Vorschlag #\d+|^Denkrunde #\d+ ist beendet .*Tresor-Vorschlag/.test(msg.message)) showDesktopNotif(msg)
  },
  // Unread messages in a channel that is not open: count on its button
  onUnread(id, n) {
    const zahl = document.querySelector(`.kanal[data-kanal="${id}"] .kanal-zahl`)
    if (!zahl) return
    zahl.textContent = n > 99 ? '99+' : String(n)
    zahl.classList.toggle('on', n > 0)
  },
}

// Channels: one button per channel in the channel column; the open channel's colour
// marks the header and the message field (styles/kanaele.css).
function kanalAnzeigen() {
  const k = kanalDaten(kanal.id)
  projektZeigen()
  document.documentElement.style.setProperty('--kanal', k.farbe)
  document.querySelectorAll('.workspace-channel').forEach(label => { label.textContent = k.name })
  document.title = `Hallosaurus · ${k.name}`
  for (const b of document.querySelectorAll('.kanal')) {
    const aktiv = b.dataset.kanal === k.id
    b.classList.toggle('aktiv', aktiv)
    b.setAttribute('aria-current', aktiv ? 'true' : 'false')
  }
}

function kanalWaehlen(id) {
  const previous = kanal.id
  if (id === kanal.id || !kanalMerken(id)) return
  switchDraft(previous, id)
  renderAttachmentDraft()
  resetWorkbench()
  if (workbenchHeld) workbenchStale = true
  kanalAnzeigen()
  showChannel(id, myName, chatCallbacks)
  // Chat comfort follows the channel without touching main.js or messages.js.
  window.dispatchEvent(new CustomEvent('hallosaurus-kanal', { detail: { kanal: id } }))
  document.querySelectorAll('.workspace dialog[open]').forEach(dialog => dialog.close())
  document.getElementById('vault-search').value = ''
  showView(currentView, true)
  if (currentView === 'chat') document.getElementById('msg-input')?.focus()
}

// A changed Tresor shows its newest decision on the home menu.
document.addEventListener('tresor-aktualisiert', ({ detail }) => {
  if (detail.channel === kanal.id) zeigeEntscheidung(latestDecision(kanal.id))
})

const liste = document.getElementById('kanal-liste')
for (const k of KANAELE) {
  const b = document.createElement('button')
  b.className = 'kanal'
  b.dataset.kanal = k.id
  b.style.setProperty('--kanal', k.farbe)
  b.innerHTML = '<span class="kanal-punkt"></span><span class="kanal-name"></span><span class="kanal-zahl"></span>'
  b.querySelector('.kanal-name').textContent = k.name
  b.addEventListener('click', () => kanalWaehlen(k.id))
  liste?.appendChild(b)
}
kanalAnzeigen()

// Desktop device (src/lib/geraet.js): a session start or project switch shows that project's
// chat once; afterwards every project stays freely readable while Claude keeps working.
beobachten('projekt', ({ id }) => kanalWaehlen(id))
beobachten('oeffnen', ({ app }) => { if (VIEWS.includes(app)) showView(app) })

function openProposal(channel, id) {
  document.querySelectorAll('.workspace dialog[open]').forEach(dialog => dialog.close())
  kanalWaehlen(channel)
  showView('tresor')
  revealEntry(id)
}

let sourceRequest = 0
async function openSource({ channel = kanal.id, kind, id, roundId }) {
  if (channel !== kanal.id || !identity.key || !Number.isSafeInteger(Number(id))) return
  const seq = ++sourceRequest
  if (kind === 'vault') { openProposal(channel, Number(id)); return }
  if (kind === 'round' || roundId) {
    showView('rounds')
    return revealRound(Number(roundId || id), roundId ? Number(id) : undefined)
  }
  if (kind !== 'message') return
  // Whoever hides the messages (the chat search, a drawer) releases them synchronously on this event.
  window.dispatchEvent(new CustomEvent('hallosaurus-quelle'))
  const dialog = document.getElementById('source-dialog'), body = document.getElementById('source-content')
  for (const open of document.querySelectorAll('dialog[open]')) if (open !== dialog) open.close()
  showView('chat')
  const row = document.querySelector('#messages [data-message-id="' + Number(id) + '"]')
  if (row) {
    if (dialog.open) dialog.close()
    // showView may have queued a scroll to the newest message; this frame callback runs after it.
    requestAnimationFrame(() => {
      if (channel !== kanal.id || seq !== sourceRequest || !row.isConnected) return
      row.focus()
      row.scrollIntoView({ block: 'center' })
    })
    return
  }
  document.getElementById('source-title').textContent = 'Nachricht #' + id
  body.textContent = 'Quelle wird geladen …'
  dialog.showModal()
  try {
    const [msg] = await rpc('hallo_beleg_lesen',channel,{p_id: Number(id)})
    if (channel !== kanal.id || seq !== sourceRequest || !dialog.open) return
    if (!msg) { body.textContent = 'Diese Quelle ist hier nicht zugänglich.'; return }
    if (msg.denkrunde_id) { dialog.close(); showView('rounds'); return revealRound(msg.denkrunde_id,msg.id) }
    body.replaceChildren(messageRow(msg))
  } catch (error) {
    if (channel === kanal.id && seq === sourceRequest && dialog.open) body.textContent = error.message
  }
}

document.querySelectorAll('[data-dismiss]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()))
initVault(openProposal)
initEntscheidung(id => openProposal(kanal.id, id))
initRounds(id => openProposal(kanal.id, id))
initWorkbench()
initWriting({ openSource, openWriting: () => {
  document.getElementById('source-dialog').close()
  showView('writing')
}, openRound: (task, goal) => { showView('rounds'); prepareRound(task, goal) } })

// Notification permission can require a direct click, including after a saved-key login.
function initNotificationControl() {
  if (!('Notification' in window)) return
  const control = document.getElementById('vault-notifications')
  const update = () => {
    control.hidden = Notification.permission === 'granted'
    control.disabled = Notification.permission === 'denied'
    control.textContent = control.disabled ? 'Desktop-Hinweise im Browser gesperrt' : 'Desktop-Hinweise aktivieren'
  }
  control.addEventListener('click', async () => { await requestNotifPerm(); update() })
  update()
  // Keep the existing automatic prompt for browsers that support it.
  requestNotifPerm().then(update)
}

// Init
async function init() {
  if (!myName) return
  showChannel(kanal.id, myName, chatCallbacks)
  initNotificationControl()
  refreshWritingCount()
  await loadGlobalStyle()
  await loadHistory(myName, chatCallbacks)
  startRealtime(myName, chatCallbacks)
  startPresence(myName)
  startTyping(myName)
  // Chat comfort (docs/anrufe.md 7a): only after a personal
  // sign-in, never in demo mode. A failure there must not stop the chat.
  // A start function may also return a promise; its rejection is caught the same way.
  const komfort = { db, schluessel: () => identity.key, kanal: () => kanal.id, person: myName, openSource }
  for (const [name, start] of [['Fragen-Ablage', startFragen], ['Chat-Komfort', startChatKomfort]]) {
    try { Promise.resolve(start(komfort)).catch(error => console.error(name, error)) }
    catch (error) { console.error(name, error) }
  }
  const refreshAll = () => KANAELE.forEach(k => refreshVault(k.id))
  db.channel('hallosaurus-tresor')
    .on('broadcast', { event: 'neu' }, ({ payload }) => {
      if (!KANAELE.some(k => k.id === payload?.kanal)) return
      if (payload.tabelle === 'tresor') refreshVault(payload.kanal, payload.aktion === 'INSERT' ? payload.id : null)
      if (payload.tabelle === 'denkrunden' && payload.kanal === kanal.id) refreshRounds()
    })
    .subscribe(status => { if (status === 'SUBSCRIBED') { refreshAll(); refreshRounds() } })
  refreshAll()
  setInterval(() => { refreshAll(); refreshRounds(); refreshWritingCount(); pollWriting() }, 30000)
  watchSharedStyle(state)
}

let callApp
let loadingCallApp
if (import.meta.env.MODE === 'desktop' || import.meta.env.DEV) {
  let allowed = false

  function startCallApp() {
    if (!allowed || loadingCallApp) return
    const loading = import('./anruf/index.js').then(({ initAnruf }) => {
      if (loadingCallApp === loading) callApp = initAnruf({ desktop, openCallView, partner: otherName })
    }).catch(error => {
      if (loadingCallApp === loading) loadingCallApp = null
      console.error('Anruf', error)
    })
    loadingCallApp = loading
  }

  beobachten('angemeldet', ({ demo }) => {
    allowed = !demo && !fromDisk
    startCallApp()
  })
  window.addEventListener('pagehide', () => {
    loadingCallApp = null
    callApp?.dispose()
    callApp = null
  })
  window.addEventListener('pageshow', event => {
    if (event.persisted) startCallApp()
  })
}
for (const id of ['home-call-btn', 'chat-call-btn']) {
  const phone = document.getElementById(id)
  phone.addEventListener('click', async () => {
    if (!callApp && loadingCallApp) await loadingCallApp
    if (callApp) callApp.openFrom(phone)
    else document.getElementById('anruf-hinweis').showModal()
  })
}

tryKey(localStorage.getItem(KEY_SLOT), false)
