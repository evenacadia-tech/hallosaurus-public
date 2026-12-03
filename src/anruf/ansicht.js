import { KANAELE, kanal, kanalDaten } from '../chat/kanaele.js'
import { showCallButtons } from '../home.js'
import { identity } from '../lib/identity.js'
import { byId, button } from '../lib/workspace.js'
import { isOpenCall } from './zustand.js'

const labels = {
  laeuft: 'Läuft', beendet: 'Beendet', abgelehnt: 'Abgelehnt', abgebrochen: 'Abgebrochen', verpasst: 'Verpasst',
}

const roomLabels = {
  verbindet: 'Verbindet …', verbindet_neu: 'Verbindet neu …', fehler: 'Audioverbindung fehlgeschlagen',
}

function duration(call) {
  if (!call?.angenommen_am) return ''
  const end = call.beendet_am ? Date.parse(call.beendet_am) : Date.now()
  const seconds = Math.max(0, Math.floor((end - Date.parse(call.angenommen_am)) / 1000))
  return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':')
}

// "Nur wir" is shown only once both apps have confirmed their lock (§7a). Until then the call reads as a normal one.
function privateConfirmed(call) {
  return call?.modus === 'nur_wir' && Array.isArray(call.gesperrt) &&
    [call.anrufer, call.angerufener].every(name => call.gesperrt.includes(name))
}

function text(id, value) {
  const element = byId(id)
  if (element.textContent !== value) element.textContent = value
}

export function createCallView({ partner, room, dial, answer, hangUp, openCallView }) {
  const picker = byId('anruf-kanalwahl')
  const audio = byId('anruf-audio')
  const audioError = byId('anruf-audio-fehler')
  const mic = byId('anruf-mikro')
  const bannerPanel = byId('anruf-banner')
  const bannerHome = bannerPanel.parentNode
  const bannerNext = bannerPanel.nextSibling
  const strip = byId('anruf-leiste')
  const stripAction = byId('anruf-leiste-auflegen')
  const listeners = new AbortController()

  function listen(element, event, handler, options) {
    element.addEventListener(event, handler, { ...options, signal: listeners.signal })
  }
  const selects = { audioinput: byId('anruf-audioinput'), audiooutput: byId('anruf-audiooutput') }
  let snapshot
  let timer

  for (const project of KANAELE) {
    const choice = button(project.name, () => {
      picker.close()
      dial(project.id, byId('home-call-btn'))
    })
    choice.style.setProperty('--kanal', project.farbe)
    choice.dataset.anrufKanal = project.id
    byId('anruf-kanaele').append(choice)
  }

  for (const id of ['anruf-annehmen', 'anruf-banner-annehmen']) listen(byId(id), 'click', () => answer(true))
  for (const id of ['anruf-ablehnen', 'anruf-banner-ablehnen']) listen(byId(id), 'click', () => answer(false))
  listen(byId('anruf-auflegen'), 'click', hangUp)
  listen(stripAction, 'click', () => {
    if (snapshot.incoming) answer(false)
    else hangUp()
  })
  listen(byId('anruf-leiste-oeffnen'), 'click', () => openCallView())
  listen(mic, 'click', () => room.setMuted(!snapshot.roomState?.muted))
  listen(byId('anruf-ton-starten'), 'click', () => {
    void room.startAudio()?.catch(() => {})
  })

  function showAudioError(message = '') {
    text('anruf-audio-fehler', message)
    audioError.hidden = !message
  }

  listen(byId('anruf-audio-oeffnen'), 'click', async () => {
    showAudioError()
    audio.showModal()
    void room.startAudio()?.catch(() => {})
    for (const [kind, select] of Object.entries(selects)) {
      try {
        const previous = select.value
        const devices = await room.listDevices(kind)
        if (listeners.signal.aborted) return
        const choices = [{ deviceId: 'default', label: 'Systemstandard' }, ...devices.filter(device => device.deviceId && device.deviceId !== 'default')]
        select.replaceChildren(...choices.map((device, index) => new Option(device.label || 'Gerät ' + index, device.deviceId)))
        if (choices.some(device => device.deviceId === previous)) select.value = previous
      } catch {
        if (!listeners.signal.aborted) showAudioError('Audiogeräte konnten nicht geladen werden.')
      }
    }
  })
  for (const [kind, select] of Object.entries(selects)) {
    listen(select, 'focus', () => { select.dataset.previous = select.value })
    listen(select, 'change', async () => {
      const id = select.value
      const changed = await room.setDevice(kind, id)
      if (listeners.signal.aborted) return
      if (changed) {
        select.dataset.previous = id
        showAudioError()
      } else {
        select.value = select.dataset.previous || 'default'
        showAudioError('Dieses Audiogerät ist gerade nicht verfügbar.')
      }
    })
  }

  function renderDuration() {
    const { call, roomState, incoming, ending } = snapshot
    const elapsed = duration(call)
    const project = call ? kanalDaten(call.kanal).name : ''
    const subtitle = ending ? 'Anruf wird beendet …' : call?.status === 'klingelt' ?
      (incoming ? 'Eingehender Anruf' : 'Klingelt …') : roomLabels[roomState?.status] || elapsed
    text('anruf-dauer', elapsed)
    byId('anruf-dauer').hidden = !elapsed
    text('anruf-leiste-oeffnen', [project, subtitle, partner].filter(Boolean).join(' · '))
  }

  // A modal dialog makes everything outside it inert, so the banner moves into it. The project picker of the
  // desktop app is no dialog: it marks the page inert and locks every button inside itself while it checks a
  // folder. There the banner stays where it is, above the picker, and only lifts its own inert mark. A modal
  // dialog stays usable inside an inert ancestor, so the banner inside one needs nothing more.
  function placeBanner() {
    const modal = bannerPanel.hidden ? null :
      document.activeElement?.closest('dialog:modal') || [...document.querySelectorAll('dialog:modal')].at(-1)
    if (modal) {
      if (bannerPanel.parentNode !== modal) modal.prepend(bannerPanel)
    } else if (bannerPanel.parentNode !== bannerHome) {
      bannerHome.insertBefore(bannerPanel, bannerNext)
    }
    if (!bannerPanel.hidden) bannerPanel.inert = false
  }

  listen(document, 'toggle', event => {
    if (event.target instanceof HTMLDialogElement) placeBanner()
  }, { capture: true })
  // The picker keeps Tab among its own buttons with a capture listener on document. The banner above it joins
  // that round from here, one step earlier, so both answers stay reachable by keyboard. With the banner inside a
  // modal dialog that dialog's own Tab order holds: the picker underneath would only swallow the key.
  listen(window, 'keydown', event => {
    if (event.key !== 'Tab' || bannerPanel.hidden) return
    const projectPicker = document.querySelector('.geraet-projektwahl')
    if (!projectPicker) return
    if (bannerPanel.parentNode !== bannerHome) {
      event.stopPropagation()
      return
    }
    const round = [...bannerPanel.querySelectorAll('button:enabled'), ...projectPicker.querySelectorAll('button:enabled')]
      .filter(node => node.getClientRects().length)
    if (!round.length) return
    const at = round.indexOf(document.activeElement)
    const step = event.shiftKey ? -1 : 1
    const next = at < 0 ? (event.shiftKey ? round.length - 1 : 0) : (at + step + round.length) % round.length
    event.preventDefault()
    event.stopPropagation()
    round[next].focus()
  }, { capture: true })
  const overlayObserver = new MutationObserver(placeBanner)
  overlayObserver.observe(bannerHome, { childList: true })

  // Focus that went into the banner goes back where it came from when the banner leaves, not onto a page that
  // the dialog or the picker keeps inert.
  let focusHeld = false
  let focusReturn = null
  listen(document, 'focusin', event => {
    const inside = bannerPanel.contains(event.target)
    if (inside && !focusHeld) focusReturn = event.relatedTarget
    focusHeld = inside
  }, { capture: true })

  // The place it came from may be gone or locked by now. An open dialog leaves only itself reachable, so focus
  // stays in it; otherwise the picker takes it.
  function returnFocus() {
    const modal = [...document.querySelectorAll('dialog:modal')].at(-1)
    for (const target of [focusReturn, modal, document.querySelector('.geraet-projektwahl')]) {
      target?.focus({ preventScroll: true })
      if (target && document.activeElement === target) return
    }
  }

  // Answering closes the picker, so the call view is not left underneath it. A picker that is checking a folder
  // has its close button locked: it then closes as soon as that check ends, unless the check closed it itself
  // or the call view is no longer showing. The call view then takes focus, as it does when it opens.
  let pickerWait
  function closeProjectPicker() {
    pickerWait?.disconnect()
    pickerWait = null
    const close = document.querySelector('.geraet-projektwahl .geraet-frage-schliessen')
    if (!close?.disabled) {
      close?.click()
      return
    }
    pickerWait = new MutationObserver(() => {
      if (close.disabled) return
      pickerWait.disconnect()
      pickerWait = null
      if (!close.isConnected || snapshot.app !== 'anruf') return
      close.click()
      // The picker may close a microtask after a click that is not the person's, and it hands focus back to
      // what opened it. The call view takes focus after that, once the page is no longer inert.
      queueMicrotask(() => byId('anruf-title').focus({ preventScroll: true }))
    })
    pickerWait.observe(close, { attributes: true, attributeFilter: ['disabled'] })
  }

  return {
    closeBannerDialog() {
      if (bannerPanel.hidden) return
      const host = bannerPanel.parentElement
      if (host?.matches('dialog:modal')) host.close()
      closeProjectPicker()
    },
    dispose() {
      listeners.abort()
      overlayObserver.disconnect()
      pickerWait?.disconnect()
      clearInterval(timer)
      byId('anruf-kanaele').replaceChildren()
      strip.hidden = true
      bannerPanel.hidden = true
      placeBanner()
      picker.close()
      audio.close()
    },
    chooseChannel() {
      if (picker.open) return
      picker.showModal()
      byId('anruf-kanaele').querySelector('[data-anruf-kanal="' + kanal.id + '"]')?.focus()
    },
    render(next) {
      const { call, roomState, actionError, dialChannel, banner, busy, ending, app, online } = next
      const open = isOpenCall(call)
      const ringing = call?.status === 'klingelt'
      const live = call?.status === 'laeuft'
      const incoming = ringing && !ending && call.anrufer === partner
      const bannerVisible = incoming && banner && app !== 'anruf'
      const projectId = open ? call.kanal : dialChannel || call?.kanal
      const project = projectId ? kanalDaten(projectId) : null
      const error = actionError || roomState?.error || ''
      const current = dialChannel && !open ? null : call
      snapshot = { ...next, call: current, incoming }

      const status = open && privateConfirmed(call) ? 'nur_wir' : open ? 'aktiv' : online ? 'online' : 'offline'
      showCallButtons(partner, status)
      strip.hidden = !open || app === 'anruf' || bannerVisible
      strip.dataset.anrufZustand = status === 'nur_wir' ? status : call?.codex?.length ? 'codex' : 'aktiv'
      if (project) strip.style.setProperty('--anruf-kanal', project.farbe)
      strip.setAttribute('aria-label', incoming ? 'Eingehender Anruf' : 'Laufendes Gespräch')
      stripAction.disabled = ending || (incoming && busy)
      text('anruf-leiste-auflegen', incoming ? 'Ablehnen' : 'Auflegen')

      // Focus that entered the banner is still there, or fell onto the page when the answer just given locked
      // its button. Focus that has moved on to anything else stays where it is.
      const leaving = !bannerPanel.hidden && !bannerVisible && focusHeld &&
        (bannerPanel.contains(document.activeElement) || document.activeElement === document.body)
      bannerPanel.hidden = !bannerVisible
      placeBanner()
      // Answering opens the call view, which takes focus itself.
      if (leaving && app !== 'anruf') returnFocus()
      if (!bannerVisible) {
        focusHeld = false
        focusReturn = null
      }
      text('anruf-banner-text', bannerVisible ? partner + ' ruft an' : '')
      text('anruf-banner-kanal', bannerVisible ? project.name : '')
      text('anruf-banner-fehler', bannerVisible ? actionError : '')
      byId('anruf-banner-fehler').hidden = !bannerVisible || !actionError
      if (bannerVisible) byId('anruf-banner-kanal').style.setProperty('--anruf-kanal', project.farbe)

      text('anruf-title', project ? 'Anruf · ' + project.name : 'Anruf')
      byId('anruf-view').dataset.anrufStatus = current?.status || ''
      byId('anruf-personen').hidden = !current || ringing
      text('anruf-mensch', identity.name || '')
      text('anruf-partner', partner)
      byId('anruf-initialen').hidden = !ringing
      text('anruf-initialen', partner.slice(0, 1))
      let statusText = labels[current?.status] || ''
      if (ringing) statusText = incoming ? partner + ' ruft an' : partner + ' wird angerufen …'
      if (live) statusText = roomLabels[roomState?.status] || labels.laeuft
      if (current?.status === 'abgebrochen' && current.angerufener === identity.name) statusText = 'Verpasster Anruf'
      if (!current && dialChannel) statusText = actionError ? 'Anruf fehlgeschlagen' : 'Anruf wird gestartet …'
      if (live && !roomState) statusText = 'Gespräch läuft ohne Audio in diesem Fenster'
      if (ending) statusText = 'Anruf wird beendet …'
      text('anruf-status', statusText)
      text('anruf-fehler', error)
      byId('anruf-fehler').hidden = !error
      byId('anruf-ton-starten').hidden = !roomState?.audioBlocked

      byId('anruf-antwort').hidden = !incoming
      byId('anruf-bedienung').hidden = !open || incoming
      for (const id of ['anruf-annehmen', 'anruf-ablehnen', 'anruf-banner-annehmen', 'anruf-banner-ablehnen']) {
        byId(id).disabled = busy
      }
      byId('anruf-auflegen').disabled = ending
      mic.hidden = !live
      mic.disabled = busy || !['verbunden', 'verbindet_neu'].includes(roomState?.status)
      mic.setAttribute('aria-pressed', String(Boolean(roomState?.muted)))
      byId('anruf-audio-oeffnen').hidden = !live || !roomState || ending
      if ((!live || ending) && audio.open) audio.close()
      if (open && picker.open) picker.close()
      if (!live && timer) { clearInterval(timer); timer = null }
      if (live && !timer) timer = setInterval(renderDuration, 1000)
      renderDuration()
    },
  }
}
