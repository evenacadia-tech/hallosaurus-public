import { kanal } from '../chat/kanaele.js'
import { setCallRinging } from '../chat/notifications.js'
import { beobachten } from '../lib/geraet.js'
import { byId } from '../lib/workspace.js'
import { createCallView } from './ansicht.js'
import { createCallRoom } from './raum.js'
import { createCallState, isOpenCall } from './zustand.js'

function isEditing() {
  const active = document.activeElement
  return Boolean(document.querySelector('dialog:modal, .geraet-projektwahl') ||
    active?.closest('input, textarea, .xterm') || active?.isContentEditable)
}

export function initAnruf({ desktop, openCallView: showCallView, partner }) {
  let call = null
  let roomState = null
  let actionError = ''
  let ringingId
  let dialChannel
  let banner = false
  let busy = false
  let ending = false
  let disposed = false
  const listeners = new AbortController()
  let app = document.body.dataset.app
  let online = byId('dot').classList.contains('online')

  function render() {
    if (!disposed) view.render({ call, roomState, actionError, dialChannel, banner, busy, ending, app, online })
  }

  function openCallView(origin) {
    view.closeBannerDialog()
    showCallView(origin)
  }

  async function act(run) {
    if (disposed || busy) return
    busy = true
    actionError = ''
    render()
    try {
      await run()
    } finally {
      if (!actionError || isOpenCall(call)) dialChannel = null
      busy = false
      render()
    }
  }

  function dial(channel, origin) {
    if (isOpenCall(call) || busy) return
    dialChannel = channel
    openCallView(origin)
    void act(() => state.dial(channel))
  }

  function answer(accept) {
    if (busy || ending || call?.status !== 'klingelt' || call.anrufer !== partner) return
    const id = call.id
    if (accept) {
      openCallView()
      void room.startAudio()?.catch(() => {})
    }
    void act(() => accept ? state.accept(id) : state.decline(id))
  }

  function hangUp(id = call?.id) {
    if (call?.id !== id || !isOpenCall(call) || ending) return
    actionError = ''
    void state.hangUp(id)
  }

  const room = createCallRoom({
    audioHost: byId('anruf-ausgabe'),
    onChange(value) { roomState = value; render() },
    onReconnectExpired: hangUp,
    onFailed: id => state.leftRoom(id),
  })
  const view = createCallView({
    partner, room, dial, answer, hangUp: () => hangUp(), openCallView,
  })
  const state = createCallState({
    onChange(next, isEnding) {
      ending = isEnding
      const incoming = !ending && next.status === 'klingelt' && next.anrufer === partner
      const nextRing = incoming ? next.id : null
      const newRing = incoming && nextRing !== ringingId
      if (next.id !== call?.id) dialChannel = null
      if (next.id !== call?.id || next.status !== call.status) actionError = ''
      if (newRing) banner = app !== 'anruf' && isEditing()
      if (!incoming) banner = false
      if (!desktop && nextRing !== ringingId) {
        setCallRinging(incoming ? 45_000 : 0)
      }
      ringingId = nextRing
      call = next
      room.sync(next)
      render()
      if (newRing && !banner) openCallView()
    },
    onJoin: id => room.join(id),
    onLeave: () => room.stop(),
    onOpen: () => openCallView(),
    onError(message) { actionError = message; render() },
  })

  const unwatchApp = beobachten('app', ({ app: next }) => {
    if (next === 'anruf') banner = false
    app = next
    render()
  })
  document.addEventListener('hallosaurus:presence', ({ detail }) => {
    online = detail.online
    render()
  }, { signal: listeners.signal })

  return {
    dispose() {
      if (disposed) return
      disposed = true
      listeners.abort()
      unwatchApp()
      if (!desktop) setCallRinging(0)
      state.dispose()
      room.stop()
      view.dispose()
    },
    openFrom(origin) {
      if (isOpenCall(call) || busy) openCallView(origin)
      else if (origin.id === 'home-call-btn') view.chooseChannel()
      else dial(kanal.id, origin)
    },
  }
}
