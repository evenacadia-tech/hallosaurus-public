import { once } from 'node:events'
import { WebSocket, WebSocketServer } from 'ws'

export async function livekitErsatz(t) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(() => new Promise(resolve => {
    for (const socket of server.clients) socket.terminate()
    server.close(resolve)
  }))
  await once(server, 'listening')

  const peers = new Map()
  const send = (socket, event) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event))
  }
  const inRoom = (room) => [...peers.entries()].filter(([, peer]) => peer.room === room)
  const broadcast = (from, type, fields = {}) => {
    const { room, name } = peers.get(from)
    for (const [socket] of inRoom(room)) {
      if (socket !== from) send(socket, { type, name, ...fields })
    }
  }
  // A participant the fixture drops is out of the room at once, and the others hear it exactly once: a window
  // that rejoins before its old socket has closed is never taken out with the old one. Packets and the close of
  // the old socket find it gone and do nothing.
  const leave = socket => {
    if (!peers.has(socket)) return
    broadcast(socket, 'participant-left')
    peers.delete(socket)
  }

  server.on('connection', (socket, request) => {
    socket.on('error', () => socket.terminate())
    const query = new URL(request.url, 'http://localhost').searchParams
    const room = query.get('room')
    const name = query.get('name')
    if (!room || !name) {
      socket.close(1008, 'Fixture token required')
      return
    }

    const participants = inRoom(room).map(([, peer]) => ({
      name: peer.name, tracks: [...peer.tracks.values()],
    }))
    const tracks = new Map()
    peers.set(socket, { room, name, tracks })
    send(socket, { type: 'joined', participants })
    broadcast(socket, 'participant-joined')

    socket.on('message', data => {
      if (!peers.has(socket)) return
      const { type, track, sid, muted, bytes, topic, reliable } = JSON.parse(data.toString())
      if (type === 'publish') {
        tracks.set(track.sid, track)
        broadcast(socket, 'published', { track })
      }
      if (type === 'unpublish' && tracks.delete(sid)) broadcast(socket, 'unpublished', { sid })
      if (type === 'mute' && tracks.has(sid)) {
        tracks.set(sid, { ...tracks.get(sid), muted })
        broadcast(socket, 'muted', { sid, muted })
      }
      if (type === 'data') broadcast(socket, 'data', { bytes, topic, reliable })
    })
    socket.once('close', () => leave(socket))
  })

  return {
    url: 'ws://127.0.0.1:' + server.address().port,
    trennen(name, grund = 0) {
      for (const [socket, peer] of peers) {
        if (peer.name !== name) continue
        leave(socket)
        socket.close(4000 + grund, 'Simulated disconnect')
      }
    },
    unterbrechen(name) {
      for (const [socket, peer] of peers) {
        if (peer.name !== name) continue
        leave(socket)
        socket.close(1012, 'Simulated interruption')
      }
    },
  }
}
