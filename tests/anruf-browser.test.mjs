import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { anrufUmgebung } from './support/anruf-umgebung.mjs'
import { launchBrowser } from './support/browser.mjs'

const audio = '[data-fixture-audio] audio'

async function openCall(env, browser, name) {
  const context = await env.kontext(browser, name)
  const page = await context.newPage()
  const requests = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path.includes('/rpc/hallo_gespraech_') || path.endsWith('/functions/v1/gespraech-token')) {
      requests.push(path.split('/').at(-1))
    }
  })
  await page.clock.install()
  await page.goto(new URL('tests/support/call-state.html', env.einstieg).href)
  await page.evaluate(async name => {
    const { identity } = await import('/src/lib/identity.js')
    identity.key = localStorage.getItem('hallosaurus_key')
    identity.name = name
    const { createCallState } = await import('/src/anruf/zustand.js')
    const { createCallRoom } = await import('/src/anruf/raum.js')
    const { beobachten, melden } = await import('/src/lib/geraet.js')
    const audioHost = document.createElement('div')
    audioHost.dataset.fixtureAudio = ''
    document.body.append(audioHost)
    const log = { opened: [], device: [], audio: [], errors: [], room: [], ended: [] }
    beobachten('anruf-raum', value => log.room.push(value))
    beobachten('anruf', value => log.device.push(value))
    let roomState
    const room = createCallRoom({
      audioHost,
      onChange(value) {
        roomState = value
        log.audio.push(value?.status)
        globalThis.fixtureRoomChanged?.(value)
      },
      onReconnectExpired: id => state.hangUp(id),
      onFailed: id => state.leftRoom(id),
      canPublishCodex: () => globalThis.fixtureCodexAllowed === true,
    })
    const state = createCallState({
      onChange: value => room.sync(value),
      onJoin: id => room.join(id),
      onLeave: () => room.stop(),
      onEnded: value => log.ended.push(value),
      onOpen: value => log.opened.push(value.id),
      onError: message => log.errors.push(message),
    })
    globalThis.callFixture = { state, room, log, melden, get roomState() { return roomState } }
  }, name)
  await ringChannelJoined(page)
  await page.evaluate(() => callFixture.state.refresh())
  return { page, requests, context, browser }
}

// A ring is delivered only to a window that has joined the ring channel; before that only a poll finds the call.
function ringChannelJoined(page) {
  return page.waitForFunction(async () => {
    const { db } = await import('/src/lib/supabase.js')
    return db.getChannels().some(channel => channel.topic === 'realtime:hallosaurus-anruf' && channel.state === 'joined')
  })
}

// Stops the page's clock where it stands: a poll comes only when the test moves the clock. pauseAt refuses a time
// the page has passed meanwhile; the clock is paused by then, and the second call pins it where it stopped.
async function pauseClock(page) {
  const now = () => page.evaluate(() => Date.now())
  try {
    await page.clock.pauseAt(await now())
  } catch (error) {
    if (!/fast-forward to the past/.test(error.message)) throw error
    await page.clock.pauseAt(await now())
  }
}

async function setup(t) {
  const env = await anrufUmgebung(t)
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const anna = await openCall(env, browser, 'Anna')
  const ben = await openCall(env, browser, 'Ben')
  return { env, anna, ben }
}

async function expectStatus(side, status, timeout = 5_000) {
  await side.page.waitForFunction(status => callFixture.state.current()?.status === status, status, { timeout })
  return side.page.evaluate(() => callFixture.state.current())
}

// Waits for one call in one state, checked together: expectStatus reads the call after waiting, which can
// be a newer call by then.
async function expectCall(side, id, status, timeout = 5_000) {
  await side.page.waitForFunction(([id, status]) => {
    const current = callFixture.state.current()
    return current?.id === id && current.status === status
  }, [id, status], { timeout })
}

async function run(side, action, arg) {
  return side.page.evaluate(([action, arg]) => callFixture.state[action](arg), [action, arg])
}

async function chat(env, id) {
  const { rows } = await env.pg.query(
    'select kanal, message from chat_messages where message like $1 or message like $2 order by id',
    ['Gespräch #' + id + ' %', 'Verpasster Anruf #' + id + ' %'],
  )
  return rows
}

test('two people answer one call, share sound and recover a missed final bell', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt', 2_000)
  assert.equal(await ben.page.locator(audio).count(), 0)
  assert.ok(!ben.requests.includes('gespraech-token'))
  await anna.page.waitForFunction(() => callFixture.roomState?.status === 'verbunden')
  assert.ok(anna.requests.includes('gespraech-token'))
  assert.deepEqual(await ben.page.evaluate(() => callFixture.log.device), [{
    id, kanal: 'projekt-b', status: 'klingelt', richtung: 'eingehend', partner: 'Anna', codex: [], modus: 'offen',
  }])

  await ben.page.evaluate(id => {
    callFixture.melden('anruf-aktion', { id: id + 1, aktion: 'oeffnen' })
    callFixture.melden('anruf-aktion', { id: id + 1, aktion: 'annehmen' })
    callFixture.melden('anruf-aktion', { id, aktion: 'oeffnen' })
  }, id)
  assert.deepEqual(await ben.page.evaluate(() => callFixture.log.opened), [id])
  assert.ok(!ben.requests.includes('hallo_gespraech_annehmen'))
  await ben.page.evaluate(id => callFixture.melden('anruf-aktion', { id, aktion: 'annehmen' }), id)
  await expectStatus(anna, 'laeuft')
  await expectStatus(ben, 'laeuft')
  await anna.page.locator(audio).waitFor({ state: 'attached' })
  await ben.page.locator(audio).waitFor({ state: 'attached' })
  assert.ok(anna.requests.includes('gespraech-token'))
  assert.ok(ben.requests.includes('gespraech-token'))
  assert.deepEqual(await chat(env, id), [{ kanal: 'projekt-b', message: 'Gespräch #' + id + ' begonnen · Anna und Ben' }])
  const { rows: [{ empty }] } = await env.pg.query('select not exists (select from gespraech_beitraege) as empty')
  assert.equal(empty, true)

  const devices = await anna.page.evaluate(async () => {
    const { room } = callFixture
    const [input] = await room.listDevices('audioinput')
    const [output] = await room.listDevices('audiooutput')
    return [
      await room.setDevice('audioinput', input.deviceId),
      await room.setDevice('audiooutput', output.deviceId),
    ]
  })
  assert.deepEqual(devices, [true, true])
  await ben.page.evaluate(() => callFixture.room.setMuted(true))
  await anna.page.waitForFunction(selector => document.querySelector(selector)?.srcObject
    .getAudioTracks()[0].enabled === false, audio)
  await ben.page.evaluate(() => callFixture.room.setMuted(false))
  await anna.page.waitForFunction(selector => document.querySelector(selector)?.srcObject
    .getAudioTracks()[0].enabled === true, audio)

  const heartbeat = ben.page.waitForResponse('**/rpc/hallo_gespraech_lebenszeichen')
  await ben.page.clock.fastForward(31_000)
  assert.ok((await heartbeat).ok())

  // Anna already went through 'verbindet_neu' while Ben joined after answering: each window counts only what
  // follows this interruption, and reads the new track in the same check.
  const seen = []
  for (const { page } of [anna, ben]) {
    seen.push(await page.evaluate(selector => {
      globalThis.oldTrack = document.querySelector(selector).srcObject.getAudioTracks()[0]
      return callFixture.log.audio.length
    }, audio))
  }
  env.livekit.unterbrechen('Ben')
  for (const [index, { page }] of [anna, ben].entries()) {
    await page.waitForFunction(({ selector, from }) => {
      const { audio } = callFixture.log
      const lost = audio.indexOf('verbindet_neu', from)
      const elements = document.querySelectorAll(selector)
      if (lost < 0 || audio.indexOf('verbunden', lost) < 0 || elements.length !== 1) return false
      const track = elements[0].srcObject.getAudioTracks()[0]
      if (track === oldTrack || track.readyState !== 'live') return false
      globalThis.previousTrack = track
      return true
    }, { selector: audio, from: seen[index] })
  }

  // Ben's clock stands until the check below: under load his 15 s poll could otherwise come before it.
  await pauseClock(ben.page)
  env.klingelAuslassen(3)
  await run(anna, 'hangUp', id)
  await expectStatus(anna, 'beendet')
  assert.equal(await ben.page.evaluate(() => callFixture.state.current().status), 'laeuft')
  await ben.page.clock.fastForward(16_000)
  await ben.page.clock.resume()
  const finished = await expectStatus(ben, 'beendet')
  assert.ok(ben.requests.includes('hallo_gespraech_lesen'))
  assert.equal(finished.ende_grund, 'aufgelegt')
  for (const { page } of [anna, ben]) {
    assert.equal(await page.locator(audio).count(), 0)
    assert.equal(await page.evaluate(() => previousTrack.readyState), 'ended')
    assert.equal(await page.evaluate(() => callFixture.log.device.at(-1)), null)
  }
  assert.deepEqual((await chat(env, id)).map(row => row.message), [
    'Gespräch #' + id + ' begonnen · Anna und Ben',
    'Gespräch #' + id + ' beendet · unter 1 Min.',
  ])
})

test('polling recovers missed rings and distinguishes declined, cancelled and missed calls', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  // Ben's clock stands until the check below: under load his 30 s poll could otherwise come before it.
  await pauseClock(ben.page)
  env.klingelAuslassen(1)
  await run(anna, 'dial', 'projekt-a')
  assert.equal(await ben.page.evaluate(() => callFixture.state.current()), null)
  await ben.page.clock.fastForward(31_000)
  await ben.page.clock.resume()
  const first = await expectStatus(ben, 'klingelt')
  await run(ben, 'decline', first.id)
  await expectStatus(anna, 'abgelehnt')
  assert.deepEqual(await chat(env, first.id), [])

  await run(anna, 'dial', 'projekt-b')
  const second = await expectStatus(ben, 'klingelt')
  assert.ok(second.id > first.id)
  await run(anna, 'hangUp', second.id)
  await expectStatus(ben, 'abgebrochen')
  assert.deepEqual(await chat(env, second.id), [
    { kanal: 'projekt-b', message: 'Verpasster Anruf #' + second.id + ' · Anna an Ben' },
  ])

  await run(ben, 'dial', 'projekt-a')
  const third = await expectStatus(anna, 'klingelt')
  await env.pg.query("update gespraeche set angerufen_am = clock_timestamp() - interval '46 seconds' where id = $1", [third.id])
  await anna.page.clock.fastForward(6_000)
  await expectStatus(anna, 'verpasst')
  await expectStatus(ben, 'verpasst')
  assert.deepEqual(await chat(env, third.id), [
    { kanal: 'projekt-a', message: 'Verpasster Anruf #' + third.id + ' · Ben an Anna' },
  ])
})

test('simultaneous calls converge and a persistent audio loss ends the call after the grace period', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await Promise.all([run(anna, 'dial', 'projekt-b'), run(ben, 'dial', 'projekt-a')])
  const first = await expectStatus(anna, 'laeuft')
  assert.equal((await expectStatus(ben, 'laeuft')).id, first.id)
  const { rows: [{ count }] } = await env.pg.query('select count(*)::int from gespraeche')
  assert.equal(count, 1)
  assert.equal((await chat(env, first.id)).length, 1)
  await anna.page.locator(audio).waitFor({ state: 'attached' })
  await ben.page.evaluate(() => callFixture.room.stop())
  await anna.page.waitForFunction(() => callFixture.roomState?.status === 'verbindet_neu')
  const heartbeat = anna.page.waitForResponse('**/rpc/hallo_gespraech_lebenszeichen')
  await anna.page.clock.fastForward(40_000)
  assert.ok((await heartbeat).ok())
  assert.equal(await anna.page.evaluate(() => callFixture.state.current().status), 'laeuft')
  const before = countRequests(anna, 'hallo_gespraech_lebenszeichen')
  const hangupPath = '**/rpc/hallo_gespraech_auflegen'
  const offline = route => route.fulfill({ status: 502, json: { message: 'Fixture: offline' } })
  await anna.page.route(hangupPath, offline)
  await anna.page.clock.fastForward(6_000)
  await anna.page.waitForFunction(() => callFixture.log.errors.at(-1)?.includes('offline'))
  assert.equal(await anna.page.evaluate(() => callFixture.log.device.at(-1)), null)
  assert.equal(await anna.page.evaluate(() => callFixture.log.room.at(-1)), null)
  assert.equal((await expectStatus(anna, 'laeuft')).id, first.id)
  await anna.page.clock.fastForward(31_000)
  assert.equal(countRequests(anna, 'hallo_gespraech_lebenszeichen'), before)
  await anna.page.unroute(hangupPath, offline)
  await anna.page.clock.fastForward(16_000)
  await expectStatus(anna, 'beendet')
  assert.equal(await anna.page.locator(audio).count(), 0)
})

test('missing token service and a contract 404 produce distinct call errors', { timeout: 60_000 }, async t => {
  const { anna } = await setup(t)
  const tokenPath = '**/functions/v1/gespraech-token'
  let response = { status: 404, json: { code: 'NOT_FOUND' } }
  await anna.page.route(tokenPath, route => route.fulfill(response))
  for (const [status, body, expected] of [
    [404, { code: 'NOT_FOUND' }, 'Anruf-Dienst noch nicht eingerichtet'],
    [503, { fehler: 'LiveKit fehlt.' }, 'Anruf-Dienst noch nicht eingerichtet'],
    [404, { fehler: 'Kein Gespräch #99 für dich in diesem Kanal.' }, 'Kein Gespräch #99 für dich in diesem Kanal.'],
  ]) {
    response = { status, json: body }
    await run(anna, 'dial', 'projekt-b')
    const { id } = await expectStatus(anna, 'klingelt')
    await anna.page.waitForFunction(expected => callFixture.roomState?.error === expected, expected)
    const tokenCount = countRequests(anna, 'gespraech-token')
    await anna.page.clock.fastForward(5_000)
    assert.equal(countRequests(anna, 'gespraech-token'), tokenCount)
    await run(anna, 'hangUp', id)
    await expectStatus(anna, 'abgebrochen')
  }
})


function countRequests(side, name) {
  return side.requests.filter(request => request === name).length
}

async function expectAudio(side, status, timeout) {
  await side.page.waitForFunction(status => callFixture.roomState?.status === status, status, { timeout })
}

test('the room handoff follows live human tracks, Codex output and a full reconnect', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await ben.page.evaluate(() => {
    globalThis.captures = []
    globalThis.fixtureMicCreated = track => captures.push(track)
    globalThis.fixtureMicGate = new Promise(resolve => { globalThis.releaseMic = resolve })
    globalThis.fixtureMicRequested = id => { globalThis.requestedMic = id }
  })
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await run(ben, 'accept', id)
  await ben.page.waitForFunction(() => globalThis.requestedMic === 'default')
  await ben.page.evaluate(() => {
    globalThis.bridge = callFixture.log.room.at(-1)
    globalThis.switching = callFixture.room.setDevice('audioinput', 'fixture-audioinput')
    globalThis.duringSwitch = bridge.eigeneSpur()
    releaseMic()
  })
  assert.equal(await ben.page.evaluate(() => switching), true)
  assert.equal(await ben.page.evaluate(() => duringSwitch), null)
  await ben.page.waitForFunction(() => bridge.eigeneSpur()?.getSettings().deviceId === 'fixture-audioinput')
  assert.deepEqual(await ben.page.evaluate(() => captures.map(track => track.readyState)), ['ended', 'live'])
  await anna.page.waitForFunction(() => callFixture.log.room.at(-1)?.partnerSpur() instanceof MediaStreamTrack)
  await ben.page.waitForFunction(() => bridge.partnerSpur() instanceof MediaStreamTrack)

  const otherWindow = await openCall(env, ben.browser, 'Ben')
  await expectStatus(otherWindow, 'laeuft')
  await otherWindow.page.clock.fastForward(31_000)
  assert.equal(countRequests(otherWindow, 'gespraech-token'), 0)
  assert.equal(countRequests(otherWindow, 'hallo_gespraech_lebenszeichen'), 0)

  const firstPublish = await ben.page.evaluate(async () => {
    globalThis.output = [bridge.eigeneSpur().clone(), bridge.eigeneSpur().clone()]
    const denied = await bridge.veroeffentlichen(output[0], 'codex')
    globalThis.fixtureCodexAllowed = true
    return [denied, await bridge.veroeffentlichen(output[0], 'stimme'), await bridge.veroeffentlichen(output[0], 'codex')]
  })
  assert.deepEqual(firstPublish, [false, false, true])
  await anna.page.waitForFunction(selector => document.querySelectorAll(selector).length === 2, audio)
  assert.equal(await ben.page.evaluate(() => bridge.eigeneSpur() === captures.at(-1)), true)
  await ben.page.evaluate(() => callFixture.room.setMuted(true))
  assert.equal(await ben.page.evaluate(() => bridge.eigeneSpur()), null)
  await anna.page.waitForFunction(() => callFixture.log.room.at(-1).partnerSpur() === null)
  assert.equal(await anna.page.locator(audio).count(), 2)
  await anna.page.evaluate(selector => {
    globalThis.oldCodexTrack = [...document.querySelectorAll(selector)].at(-1).srcObject.getAudioTracks()[0]
  }, audio)
  assert.equal(await ben.page.evaluate(() => bridge.veroeffentlichen(output[1], 'codex')), true)
  await anna.page.waitForFunction(selector =>
    oldCodexTrack.readyState === 'ended' && document.querySelectorAll(selector).length === 2, audio)
  await ben.page.evaluate(async () => {
    globalThis.fixtureCodexAllowed = false
    await bridge.zurueckziehen('codex')
    await bridge.zurueckziehen('codex')
    for (const track of output) track.stop()
    globalThis.messages = []
    globalThis.unlisten = bridge.daten.hoeren('rederecht', value => messages.push(value))
  })
  await anna.page.waitForFunction(selector => document.querySelectorAll(selector).length === 1, audio)

  await ben.page.evaluate(async () => {
    await callFixture.room.setMuted(false)
    globalThis.fixtureRoomChanged = value => {
      if (value?.status !== 'verbindet_neu') return
      globalThis.fixtureRoomChanged = null
      void callFixture.room.setMuted(true)
    }
  })
  // Anna hears Ben again first, so the silence checked after the interruption is a new one.
  await anna.page.waitForFunction(() => callFixture.log.room.at(-1)?.partnerSpur() instanceof MediaStreamTrack)
  const annaSeen = await anna.page.evaluate(() => {
    globalThis.benVoices = () => [...(fixtureRooms.at(-1).remoteParticipants.get('Ben')?.trackPublications.values() ?? [])]
      .filter(item => item.trackName === 'stimme')
    globalThis.voiceBefore = benVoices()[0]
    return callFixture.log.audio.length
  })
  const benSeen = await ben.page.evaluate(() => callFixture.log.audio.length)
  env.livekit.unterbrechen('Ben')
  await ben.page.waitForFunction(seen => callFixture.log.audio.indexOf('verbindet_neu', seen) >= 0 &&
    callFixture.roomState?.status === 'verbunden' && callFixture.roomState.muted, benSeen)
  assert.equal(await ben.page.evaluate(() => bridge.eigeneSpur()), null)
  // Anna lost Ben and has him back: Ben's voice is a new publication, muted, and Anna hears none.
  await anna.page.waitForFunction(seen => {
    const { audio } = callFixture.log
    const lost = audio.indexOf('verbindet_neu', seen)
    const voices = benVoices()
    return lost >= 0 && audio.indexOf('verbunden', lost) >= 0 && callFixture.roomState?.status === 'verbunden' &&
      voices.length === 1 && voices[0] !== voiceBefore && voices[0].isMuted &&
      callFixture.log.room.at(-1)?.partnerSpur() === null
  }, annaSeen)
  const voiceSid = await anna.page.evaluate(() => benVoices()[0].trackSid)

  env.livekit.trennen('Ben')
  await expectAudio(ben, 'verbindet_neu')
  const oldTokenCount = countRequests(ben, 'gespraech-token')
  assert.deepEqual(await ben.page.evaluate(() => [
    callFixture.log.room.every(value => value === bridge),
    bridge.id, bridge.eigeneSpur(), bridge.partnerSpur(),
  ]), [true, id, null, null])
  assert.equal(await ben.page.evaluate(async () => {
    const track = new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0]
    globalThis.fixtureCodexAllowed = true
    try { return await bridge.veroeffentlichen(track, 'codex') } finally { track.stop() }
  }), false)
  await ben.page.clock.fastForward(1_500)
  await expectAudio(ben, 'verbunden')
  assert.equal(countRequests(ben, 'gespraech-token'), oldTokenCount + 1)
  assert.equal(await ben.page.evaluate(() => bridge.eigeneSpur()), null)
  await ben.page.waitForFunction(() => bridge.partnerSpur() instanceof MediaStreamTrack)
  await ben.page.evaluate(() => callFixture.room.setMuted(false))
  await ben.page.waitForFunction(() => bridge.eigeneSpur()?.getSettings().deviceId === 'fixture-audioinput')
  assert.deepEqual(await ben.page.evaluate(() => captures.map(track => track.readyState)), ['ended', 'ended', 'live'])
  // Anna is connected and hears Ben's new voice before he sends: until then his bridge drops the data.
  await anna.page.waitForFunction(sid => {
    const voices = benVoices()
    return callFixture.roomState?.status === 'verbunden' && voices.length === 1 && voices[0].trackSid !== sid &&
      !voices[0].isMuted && callFixture.log.room.at(-1)?.partnerSpur() instanceof MediaStreamTrack
  }, voiceSid)
  await anna.page.evaluate(() => callFixture.log.room.at(-1).daten.senden('rederecht', { hat: true }))
  await ben.page.waitForFunction(() => messages[0]?.hat === true)
  await ben.page.evaluate(() => unlisten())

  env.livekit.trennen('Ben', 2)
  await expectAudio(ben, 'fehler')
  assert.match(await ben.page.evaluate(() => callFixture.roomState.error), /anderen Fenster/)
  await ben.page.clock.fastForward(6_000)
  assert.equal(countRequests(ben, 'gespraech-token'), oldTokenCount + 1)
  assert.equal(await ben.page.evaluate(() => callFixture.log.room.at(-1)), null)

  await run(anna, 'hangUp', id)
  await expectStatus(ben, 'beendet')
  assert.equal(await anna.page.evaluate(() => callFixture.log.room.at(-1)), null)
})

async function rpcCall(env, method, name, args) {
  const { rows } = await env.pg.query(
    'select public.hallo_gespraech_' + method + '($1, $2, $3) as call',
    ['fixture-' + name, ...args],
  )
  return rows[0].call
}

test('hangup stops audio while acceptance is pending', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  let releaseAccept
  const delayedAccept = new Promise(resolve => { releaseAccept = resolve })
  await ben.page.route('**/rpc/hallo_gespraech_annehmen', async route => {
    const accepted = await rpcCall(env, 'annehmen', 'Ben', [null, id])
    await delayedAccept
    return route.fulfill({ json: accepted })
  })
  const accepting = run(ben, 'accept', id)
  await expectStatus(ben, 'laeuft')
  await ben.page.locator(audio).waitFor({ state: 'attached' })
  let releaseHangup
  const delayedHangup = new Promise(resolve => { releaseHangup = resolve })
  await ben.page.route('**/rpc/hallo_gespraech_auflegen', async route => {
    await delayedHangup
    return route.fallback()
  })
  const hangingUp = run(ben, 'hangUp', id)
  await ben.page.locator(audio).waitFor({ state: 'detached' })
  assert.equal(await ben.page.evaluate(() => callFixture.log.room.at(-1)), null)
  assert.equal(await ben.page.evaluate(() => callFixture.log.device.at(-1)), null)
  releaseHangup()
  await hangingUp
  await expectStatus(ben, 'beendet')
  releaseAccept()
  await accepting
  assert.equal(await ben.page.evaluate(() => callFixture.log.room.at(-1)), null)
  await expectStatus(anna, 'beendet')

})

test('a failed glare answer remains visible and a new call does not discard an earlier ending', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  env.klingelAuslassen(1)
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(anna, 'klingelt')
  const acceptPath = '**/rpc/hallo_gespraech_annehmen'
  const failAccept = route => route.fulfill({ status: 502, json: { message: 'Fixture: Annahme fehlgeschlagen' } })
  await ben.page.route(acceptPath, failAccept)
  const dialIds = []
  await ben.page.route('**/rpc/hallo_gespraech_anrufen', route => {
    dialIds.push(route.request().postDataJSON().p_vorgang)
    return route.fallback()
  })
  await run(ben, 'dial', 'projekt-b')
  assert.equal((await expectStatus(ben, 'klingelt')).id, id)
  assert.match(await ben.page.evaluate(() => callFixture.log.errors.at(-1)), /Annahme fehlgeschlagen/)
  assert.equal(countRequests(ben, 'gespraech-token'), 0)
  await ben.page.unroute(acceptPath, failAccept)
  await run(ben, 'dial', 'projekt-b')
  await expectStatus(ben, 'laeuft')
  // The glare answer placed nothing, and the acceptance ended its attempt, so the next dial has a new id.
  assert.equal(dialIds.length, 2)
  assert.notEqual(dialIds[1], dialIds[0])

  const readPath = '**/rpc/hallo_gespraech_lesen'
  const failRead = route => route.fulfill({ status: 502, json: { message: 'Fixture: Ende noch nicht lesbar' } })
  await ben.page.route(readPath, failRead)
  await run(anna, 'hangUp', id)
  await expectStatus(anna, 'beendet')
  await run(anna, 'dial', 'projekt-a')
  const next = await expectStatus(ben, 'klingelt')
  assert.ok(next.id > id)
  assert.deepEqual(await ben.page.evaluate(() => callFixture.log.ended), [])
  await ben.page.unroute(readPath, failRead)
  await run(ben, 'refresh')
  await ben.page.waitForFunction(id => callFixture.log.ended.some(value => value.id === id && value.status === 'beendet'), id)
  assert.equal((await expectStatus(ben, 'klingelt')).id, next.id)
})


test('temporary token errors recover', { timeout: 60_000 }, async t => {
  const { anna } = await setup(t)
  const tokenPath = '**/functions/v1/gespraech-token'
  // A 503 from a gateway in front of the Edge Function carries no `fehler`: it is retried.
  for (const temporary of [
    { status: 502, json: { fehler: 'Nicht erreichbar.' } },
    { status: 503, contentType: 'text/plain', body: 'Service Unavailable' },
  ]) {
    const tokens = countRequests(anna, 'gespraech-token')
    await anna.page.route(tokenPath, route => route.fulfill(temporary), { times: 1 })
    await run(anna, 'dial', 'projekt-b')
    await expectAudio(anna, 'verbindet_neu')
    await anna.page.clock.fastForward(2_500)
    await expectAudio(anna, 'verbunden')
    assert.equal(countRequests(anna, 'gespraech-token'), tokens + 2)
    const { id } = await expectStatus(anna, 'klingelt')
    await run(anna, 'hangUp', id)
    await expectStatus(anna, 'abgebrochen')
  }
})

test('when the partner hangs up, the audio ends at once, also before the end can be read', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  let readFails = true
  await ben.page.route('**/rpc/hallo_gespraech_lesen', route => readFails
    ? route.fulfill({ status: 502, json: { message: 'Fixture: Ende noch nicht lesbar' } })
    : route.fallback())
  const id = await connectedCall(env, anna, ben)
  await ben.page.waitForFunction(() => captures.at(-1)?.readyState === 'live')
  const tokens = countRequests(ben, 'gespraech-token')
  const captured = await ben.page.evaluate(() => captures.length)
  await run(anna, 'hangUp', id)
  await expectCall(anna, id, 'beendet')
  // The server has no open call for Ben, and his end cannot be read yet: the microphone closes anyway.
  await ben.page.waitForFunction(() => callFixture.roomState === null && captures.every(track => track.readyState === 'ended'))
  assert.equal(await ben.page.evaluate(() => callFixture.state.current().status), 'laeuft')
  assert.equal(await ben.page.evaluate(() => callFixture.log.room.at(-1)), null)
  await ben.page.clock.fastForward(3_000)
  assert.equal(countRequests(ben, 'gespraech-token'), tokens)
  assert.equal(await ben.page.evaluate(() => captures.length), captured)
  // Once the end can be read, the window shows it.
  readFails = false
  await run(ben, 'refresh')
  await expectCall(ben, id, 'beendet')
})

test('an acceptance answer that comes after the call ended never joins it', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const hold = () => {
    const gate = {}
    gate.atServer = new Promise(resolve => { gate.reached = resolve })
    gate.held = new Promise(resolve => { gate.release = resolve })
    return gate
  }
  let readFails = true
  await ben.page.route('**/rpc/hallo_gespraech_lesen', route => readFails
    ? route.fulfill({ status: 502, json: { message: 'Fixture: Ende noch nicht lesbar' } })
    : route.fallback())
  let stateHeld = false
  await ben.page.route('**/rpc/hallo_gespraech_aktuell', route => stateHeld ? route.abort() : route.fallback())
  await ben.page.evaluate(() => {
    globalThis.captures = []
    globalThis.fixtureMicCreated = track => captures.push(track)
  })
  const acceptHeld = async id => {
    const accepting = hold()
    await ben.page.route('**/rpc/hallo_gespraech_annehmen', async route => {
      const result = await rpcCall(env, 'annehmen', 'Ben', [null, id])
      accepting.reached()
      await accepting.held
      return route.fulfill({ json: result })
    }, { times: 1 })
    await ben.page.evaluate(id => { globalThis.accepting = callFixture.state.accept(id) }, id)
    await accepting.atServer
    return accepting
  }

  // The state shows the accepted call first, and Ben hears it. Anna hangs up, and Ben's end cannot be read:
  // the audio ends, and the late acceptance answer does not join again.
  await run(anna, 'dial', 'projekt-b')
  let { id } = await expectStatus(ben, 'klingelt')
  let accepting = await acceptHeld(id)
  await run(ben, 'refresh')
  await expectAudio(ben, 'verbunden')
  await ben.page.waitForFunction(() => captures.at(-1)?.readyState === 'live')
  await run(anna, 'hangUp', id)
  await expectCall(anna, id, 'beendet')
  await ben.page.waitForFunction(() => callFixture.roomState === null && captures.every(track => track.readyState === 'ended'))
  const tokens = countRequests(ben, 'gespraech-token')
  const captured = await ben.page.evaluate(() => captures.length)
  accepting.release()
  await ben.page.evaluate(() => accepting)
  await ben.page.clock.fastForward(3_000)
  assert.equal(countRequests(ben, 'gespraech-token'), tokens)
  assert.equal(await ben.page.evaluate(() => captures.length), captured)
  assert.equal(await ben.page.evaluate(() => callFixture.roomState), null)
  readFails = false
  await run(ben, 'refresh')
  await expectCall(ben, id, 'beendet')

  // Ben's state only learns of the end, before the acceptance answer: it never joins.
  readFails = true
  await run(anna, 'dial', 'projekt-b')
  ;({ id } = await expectStatus(ben, 'klingelt'))
  stateHeld = true
  accepting = await acceptHeld(id)
  await run(anna, 'hangUp', id)
  await expectCall(anna, id, 'beendet')
  stateHeld = false
  await run(ben, 'refresh')
  accepting.release()
  await ben.page.evaluate(() => accepting)
  await ben.page.clock.fastForward(3_000)
  assert.equal(countRequests(ben, 'gespraech-token'), tokens)
  assert.equal(await ben.page.evaluate(() => captures.length), captured)
  readFails = false
  await run(ben, 'refresh')
  await expectCall(ben, id, 'beendet')
})

test('a late empty answer to a read that began before the call leaves the call heard', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  let reached
  const atServer = new Promise(resolve => { reached = resolve })
  let release
  const held = new Promise(resolve => { release = resolve })
  await ben.page.route('**/rpc/hallo_gespraech_aktuell', async route => {
    reached()
    await held
    return route.fulfill({ json: null })
  }, { times: 1 })
  await ben.page.evaluate(() => {
    globalThis.captures = []
    globalThis.fixtureMicCreated = track => captures.push(track)
    globalThis.reading = callFixture.state.refresh()
  })
  await atServer
  // Ben dials and joins his call while that read is held; Anna answers.
  await run(ben, 'dial', 'projekt-b')
  const { id } = await expectStatus(anna, 'klingelt')
  await run(anna, 'accept', id)
  await expectCall(anna, id, 'laeuft')
  release()
  await ben.page.evaluate(() => reading)
  await expectCall(ben, id, 'laeuft')
  await expectAudio(ben, 'verbunden')
  await ben.page.waitForFunction(() => captures.at(-1)?.readyState === 'live')
  assert.notEqual(await ben.page.evaluate(() => callFixture.log.room.at(-1)), null)
})

test('a disconnect the SDK started itself is not rejoined', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await run(ben, 'accept', id)
  await expectAudio(ben, 'verbunden')
  const tokens = countRequests(ben, 'gespraech-token')
  env.livekit.trennen('Ben', 1)
  await expectAudio(ben, 'fehler', 5_000)
  await ben.page.clock.fastForward(6_000)
  assert.equal(countRequests(ben, 'gespraech-token'), tokens)
  assert.equal(await ben.page.evaluate(() => callFixture.log.room.at(-1)), null)
  await run(anna, 'hangUp', id)
  await expectStatus(ben, 'beendet')
})

test('a failed answer never lets this window join an acceptance from another window', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const otherWindow = await openCall(env, ben.browser, 'Ben')
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await expectStatus(otherWindow, 'klingelt')
  await ben.page.route('**/rpc/hallo_gespraech_annehmen', route =>
    route.fulfill({ status: 502, json: { message: 'Fixture: Annahme verloren' } }))
  await run(ben, 'accept', id)
  await run(otherWindow, 'accept', id)
  await expectStatus(ben, 'laeuft')
  await expectAudio(otherWindow, 'verbunden')
  await ben.page.clock.fastForward(31_000)
  assert.equal(countRequests(ben, 'gespraech-token'), 0)
  assert.equal(countRequests(ben, 'hallo_gespraech_lebenszeichen'), 0)
  assert.equal(await ben.page.evaluate(() => callFixture.log.room.length), 0)
  assert.equal(await otherWindow.page.evaluate(() => callFixture.roomState?.status), 'verbunden')
})

test('a caller whose dial answer got lost joins the call its attempt placed, and a retry after its end dials anew', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const dialPath = '**/rpc/hallo_gespraech_anrufen'
  const placeAndLose = afterState => anna.page.route(dialPath, async route => {
    await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    if (afterState) {
      await anna.page.evaluate(() => callFixture.state.refresh())
      await anna.page.waitForFunction(() => callFixture.state.current()?.status === 'klingelt')
    }
    return route.abort()
  }, { times: 1 })
  // The server places the call, but the answer never reaches Anna's window, here after the state arrived.
  // The call names the attempt that placed it, so Anna's window knows it as its own and joins.
  await placeAndLose(true)
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await expectAudio(anna, 'verbunden')
  await run(ben, 'accept', id)
  await expectStatus(anna, 'laeuft')
  await anna.page.locator(audio).waitFor({ state: 'attached' })
  // The window joined before the answer got lost, so it shows no error for it.
  assert.deepEqual(await anna.page.evaluate(() => callFixture.log.errors), [])
  await run(anna, 'hangUp', id)
  await expectStatus(ben, 'beendet')
  // The same with the answer lost before the state arrives: no state reaches the window until the dial failed.
  const noState = route => route.abort()
  await anna.page.route('**/rpc/hallo_gespraech_aktuell', noState)
  await placeAndLose(false)
  await run(anna, 'dial', 'projekt-b')
  const lost = await expectStatus(ben, 'klingelt')
  assert.equal(await anna.page.evaluate(() => callFixture.state.current()?.id), id)
  await anna.page.unroute('**/rpc/hallo_gespraech_aktuell', noState)
  await run(anna, 'refresh')
  await expectAudio(anna, 'verbunden')
  await run(anna, 'hangUp', lost.id)
  await expectStatus(ben, 'abgebrochen')

  // This time the call is declined before the lost answer, so Anna's window never sees it open. The retry
  // with the same attempt finds it ended and starts a new call instead of showing the old one.
  const sent = []
  anna.page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/rpc/hallo_gespraech_anrufen')) sent.push(request.postDataJSON().p_vorgang)
  })
  let declined
  await anna.page.route(dialPath, async route => {
    declined = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    await rpcCall(env, 'ablehnen', 'Ben', [null, declined.id])
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  assert.ok(declined?.id > id)
  await run(anna, 'dial', 'projekt-b')
  const next = await expectStatus(ben, 'klingelt')
  assert.ok(next.id > declined.id)
  await expectAudio(anna, 'verbunden')
  // The retry sent the lost attempt's id, which named the declined call; the new call has a new one.
  assert.equal(sent.length, 3)
  assert.equal(sent[1], sent[0])
  assert.equal(declined.vorgang, sent[0])
  assert.notEqual(sent[2], sent[1])
  assert.equal(next.vorgang, sent[2])
})

test('a dial answered by a timeout code still joins its call, and a retry after a lost glare dials anew', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const dialPath = '**/rpc/hallo_gespraech_anrufen'
  // The first dial places the call and loses its answer; the retry with the same attempt gets a PostgREST
  // timeout. The code proves nothing, so the attempt stays, and once the state comes it joins. No state
  // reaches the window before that.
  const noState = route => route.abort()
  await anna.page.route('**/rpc/hallo_gespraech_aktuell', noState)
  const sent = []
  await anna.page.route(dialPath, async route => {
    sent.push(route.request().postDataJSON().p_vorgang)
    await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', sent.at(-1)])
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await anna.page.route(dialPath, route => {
    sent.push(route.request().postDataJSON().p_vorgang)
    return route.fulfill({ status: 504, json: { code: 'PGRST003', message: 'Fixture: Zeitlimit' } })
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  assert.equal(sent.length, 2)
  assert.equal(sent[1], sent[0])
  assert.equal(await anna.page.evaluate(() => callFixture.state.current()?.id ?? null), null)
  await anna.page.unroute('**/rpc/hallo_gespraech_aktuell', noState)
  await run(anna, 'refresh')
  await expectAudio(anna, 'verbunden')
  await run(anna, 'hangUp', id)
  await expectStatus(ben, 'abgebrochen')

  // Anna dials into Ben's ringing call (glare) and loses the answer; Ben hangs up. Asked again, the attempt
  // finds that ended call, so Anna's next dial starts a new call.
  await run(ben, 'dial', 'projekt-b')
  const glare = await expectStatus(anna, 'klingelt')
  await anna.page.route(dialPath, async route => {
    await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  await run(ben, 'hangUp', glare.id)
  await expectStatus(anna, 'abgebrochen')
  await run(anna, 'dial', 'projekt-b')
  const next = await expectStatus(ben, 'klingelt')
  assert.ok(next.id > glare.id)
  assert.equal(next.anrufer, 'Anna')
})

test('a lost dial joins its call even after the person dialled another channel', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const dialPath = '**/rpc/hallo_gespraech_anrufen'
  // Anna's dial in Projekt B is placed but its answer lost, and his window sees no state before he dials Projekt A.
  // The server answers that dial with the Projekt B call, which carries the first attempt's id.
  const noState = route => route.abort()
  await anna.page.route('**/rpc/hallo_gespraech_aktuell', noState)
  await anna.page.route(dialPath, async route => {
    await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await run(anna, 'dial', 'projekt-a')
  await anna.page.unroute('**/rpc/hallo_gespraech_aktuell', noState)
  await expectAudio(anna, 'verbunden')
  await run(anna, 'hangUp', id)
  await expectStatus(ben, 'abgebrochen')

  // Again the Projekt B dial loses its answer, and Anna dials Projekt A, this time held before the server. The
  // state shows the Projekt B call first: Anna joins it, which drops the Projekt A attempt. Reaching the server
  // after the Projekt B call ended, that dial places a call, and Anna's window hangs it up. The state is held back
  // by a switch: removing the page's last route would let the held dial through to the network.
  let stateHeld = true
  await anna.page.route('**/rpc/hallo_gespraech_aktuell', route => stateHeld ? route.abort() : route.fallback())
  await anna.page.route(dialPath, async route => {
    await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  const anrufB = await expectStatus(ben, 'klingelt')
  let reached
  const atServer = new Promise(resolve => { reached = resolve })
  let release
  const held = new Promise(resolve => { release = resolve })
  let placed
  await anna.page.route(dialPath, async route => {
    reached()
    await held
    placed = await rpcCall(env, 'anrufen', 'Anna', ['projekt-a', route.request().postDataJSON().p_vorgang])
    return route.fulfill({ json: placed })
  }, { times: 1 })
  await anna.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-a') })
  await atServer
  stateHeld = false
  await run(anna, 'refresh')
  await expectAudio(anna, 'verbunden')
  const tokens = countRequests(anna, 'gespraech-token')
  await run(anna, 'hangUp', anrufB.id)
  await expectStatus(ben, 'abgebrochen')
  release()
  await anna.page.evaluate(() => dialling)
  assert.ok(placed.id > anrufB.id)
  assert.equal(placed.kanal, 'projekt-a')
  await expectCall(ben, placed.id, 'abgebrochen')
  assert.equal(countRequests(anna, 'gespraech-token'), tokens)
})

test('a dial on its way keeps the call it joined through the state, but one that lands after hanging up is hung up', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const dialPath = '**/rpc/hallo_gespraech_anrufen'
  const hold = () => {
    const gate = {}
    gate.atServer = new Promise(resolve => { gate.reached = resolve })
    gate.held = new Promise(resolve => { gate.release = resolve })
    return gate
  }
  // The state brings Anna's call before the answer to his dial. He joins through it, and the late answer
  // leaves the call alone.
  const first = hold()
  await anna.page.route(dialPath, async route => {
    const placed = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    first.reached()
    await first.held
    return route.fulfill({ json: placed })
  }, { times: 1 })
  await anna.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-b') })
  await first.atServer
  await run(anna, 'refresh')
  await expectAudio(anna, 'verbunden')
  first.release()
  await anna.page.evaluate(() => dialling)
  const { id } = await expectStatus(ben, 'klingelt')
  await run(ben, 'accept', id)
  await expectStatus(anna, 'laeuft')
  assert.equal(countRequests(anna, 'hallo_gespraech_auflegen'), 0)
  await run(anna, 'hangUp', id)
  await expectStatus(ben, 'beendet')

  // Ben calls. Anna's first window dials into the call, but the dial is held before the server; his second
  // window answers, and the first hangs up. Only then the dial places a new call: hung up, not joined.
  const second = await openCall(env, anna.browser, 'Anna')
  await run(ben, 'dial', 'projekt-b')
  const ringing = await expectStatus(anna, 'klingelt')
  await expectCall(second, ringing.id, 'klingelt')
  const late = hold()
  let placed
  await anna.page.route(dialPath, async route => {
    late.reached()
    await late.held
    placed = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    return route.fulfill({ json: placed })
  }, { times: 1 })
  const tokens = countRequests(anna, 'gespraech-token')
  await anna.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-b') })
  await late.atServer
  await run(second, 'accept', ringing.id)
  await run(anna, 'refresh')
  await expectStatus(anna, 'laeuft')
  await run(anna, 'hangUp', ringing.id)
  await expectStatus(ben, 'beendet')
  late.release()
  await anna.page.evaluate(() => dialling)
  assert.equal(placed.status, 'klingelt')
  assert.ok(placed.id > ringing.id)
  await expectCall(ben, placed.id, 'abgebrochen')
  await expectCall(anna, placed.id, 'abgebrochen')
  assert.equal(countRequests(anna, 'gespraech-token'), tokens)

  // The same, but the late dial's answer gets lost too: the call it placed shows up in the state and is hung
  // up there.
  await run(ben, 'dial', 'projekt-b')
  const again = await expectStatus(anna, 'klingelt')
  await expectCall(second, again.id, 'klingelt')
  const lost = hold()
  let placedLost
  await anna.page.route(dialPath, async route => {
    lost.reached()
    await lost.held
    placedLost = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    return route.abort()
  }, { times: 1 })
  await anna.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-b') })
  await lost.atServer
  await run(second, 'accept', again.id)
  await run(anna, 'refresh')
  await expectStatus(anna, 'laeuft')
  await run(anna, 'hangUp', again.id)
  await expectStatus(ben, 'beendet')
  lost.release()
  await anna.page.evaluate(() => dialling)
  assert.equal(placedLost.status, 'klingelt')
  await run(anna, 'refresh')
  await expectCall(ben, placedLost.id, 'abgebrochen')
  assert.equal(countRequests(anna, 'gespraech-token'), tokens)
  assert.deepEqual(await anna.page.evaluate(() => callFixture.log.errors), [])
})

test('a lost dial that the person left behind by answering is hung up when the server places it later', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  // Anna's dial in Projekt B fails before the server ran it; the server runs it only much later.
  let lostId
  await anna.page.route('**/rpc/hallo_gespraech_anrufen', route => {
    lostId = route.request().postDataJSON().p_vorgang
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  assert.ok(lostId)
  // Ben calls. Anna dials Projekt A into Ben's ringing call (glare) and so answers it.
  await anna.page.evaluate(() => {
    globalThis.captures = []
    globalThis.fixtureMicCreated = track => captures.push(track)
  })
  await run(ben, 'dial', 'projekt-b')
  const { id } = await expectStatus(anna, 'klingelt')
  await run(anna, 'dial', 'projekt-a')
  await expectStatus(anna, 'laeuft')
  await expectAudio(anna, 'verbunden')
  await run(ben, 'hangUp', id)
  await expectStatus(anna, 'beendet')
  const tokens = countRequests(anna, 'gespraech-token')
  const captured = await anna.page.evaluate(() => captures.length)
  // Now the old dial places a call with its id. Anna's window hangs it up instead of joining it.
  const late = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', lostId])
  assert.equal(late.status, 'klingelt')
  assert.equal(late.vorgang, lostId)
  await run(anna, 'refresh')
  await expectCall(ben, late.id, 'abgebrochen')
  await expectCall(anna, late.id, 'abgebrochen')
  assert.equal(countRequests(anna, 'gespraech-token'), tokens)
  assert.equal(await anna.page.evaluate(() => captures.length), captured)
})

test('an answer from the Windows notice while a dial is on its way ends the dial and follows it', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const dialPath = '**/rpc/hallo_gespraech_anrufen'
  await anna.page.evaluate(() => {
    globalThis.captures = []
    globalThis.fixtureMicCreated = track => captures.push(track)
  })
  // Anna dials; his dial is held before the server. Ben calls meanwhile, and Anna's window shows the call.
  // Anna answers in the Windows notice, then his dial reaches the server and meets Ben's call (glare).
  const answerDuring = async (...aktionen) => {
    let reached
    const atServer = new Promise(resolve => { reached = resolve })
    let release
    const held = new Promise(resolve => { release = resolve })
    await anna.page.route(dialPath, async route => {
      reached()
      await held
      const glare = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
      return route.fulfill({ json: glare })
    }, { times: 1 })
    await anna.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-b') })
    await atServer
    await run(ben, 'dial', 'projekt-b')
    const ringing = await expectStatus(anna, 'klingelt')
    await anna.page.evaluate(({ id, aktionen }) => {
      for (const aktion of aktionen) callFixture.melden('anruf-aktion', { id, aktion })
    }, { id: ringing.id, aktionen })
    release()
    await anna.page.evaluate(() => dialling)
    return ringing
  }

  // Declining: the dial's answer accepts nothing, and the decline follows the dial.
  const declined = await answerDuring('ablehnen')
  await expectCall(ben, declined.id, 'abgelehnt')
  assert.equal(countRequests(anna, 'gespraech-token'), 0)
  assert.equal(countRequests(anna, 'hallo_gespraech_annehmen'), 0)
  assert.equal(await anna.page.evaluate(() => captures.length), 0)

  // Accepting: Anna's window joins exactly once.
  const accepted = await answerDuring('annehmen')
  await expectCall(ben, accepted.id, 'laeuft')
  await expectAudio(anna, 'verbunden')
  assert.equal(countRequests(anna, 'hallo_gespraech_annehmen'), 1)
  assert.equal(countRequests(anna, 'gespraech-token'), 1)
  await run(anna, 'hangUp', accepted.id)
  await expectCall(ben, accepted.id, 'beendet')

  // Once more each, but Ben hangs up before Anna's dial reaches the server, so it places a new own call:
  // answering or declining dropped the dial, and the call is hung up, not joined.
  for (const aktion of ['ablehnen', 'annehmen']) {
    let reached
    const atServer = new Promise(resolve => { reached = resolve })
    let release
    const held = new Promise(resolve => { release = resolve })
    let placed
    await anna.page.route(dialPath, async route => {
      reached()
      await held
      placed = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
      return route.fulfill({ json: placed })
    }, { times: 1 })
    await anna.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-b') })
    await atServer
    await run(ben, 'dial', 'projekt-b')
    const ringing = await expectStatus(anna, 'klingelt')
    await anna.page.evaluate(detail => callFixture.melden('anruf-aktion', detail), { id: ringing.id, aktion })
    await run(ben, 'hangUp', ringing.id)
    await expectCall(anna, ringing.id, 'abgebrochen')
    release()
    await anna.page.evaluate(() => dialling)
    assert.equal(placed.anrufer, 'Anna')
    await expectCall(ben, placed.id, 'abgebrochen')
  }
  assert.equal(countRequests(anna, 'gespraech-token'), 1)
  assert.equal(countRequests(anna, 'hallo_gespraech_annehmen'), 1)

  // Answering, then declining while the dial is on its way: the last click counts.
  const declines = countRequests(anna, 'hallo_gespraech_ablehnen')
  const last = await answerDuring('annehmen', 'ablehnen')
  await expectCall(ben, last.id, 'abgelehnt')
  assert.equal(countRequests(anna, 'hallo_gespraech_ablehnen'), declines + 1)
  assert.equal(countRequests(anna, 'hallo_gespraech_annehmen'), 1)
  assert.equal(countRequests(anna, 'gespraech-token'), 1)
})

test('a retried dial whose new call lands after the person declined is hung up', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const dialPath = '**/rpc/hallo_gespraech_anrufen'
  // A switch for the state, so that at the end only the dial's answer can show the new call.
  let stateHeld = false
  await anna.page.route('**/rpc/hallo_gespraech_aktuell', route => stateHeld ? route.abort() : route.fallback())
  // Anna's first dial is placed and declined before its answer, which gets lost.
  await anna.page.route(dialPath, async route => {
    const declined = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    await rpcCall(env, 'ablehnen', 'Ben', [null, declined.id])
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  // The retry finds that call ended and dials anew; this second dial is held before the server. Ben calls,
  // Anna declines in the Windows notice, Ben hangs up, and then the second dial places a call.
  let sent = 0
  let reached
  const atServer = new Promise(resolve => { reached = resolve })
  let release
  const held = new Promise(resolve => { release = resolve })
  let placed
  await anna.page.route(dialPath, async route => {
    if (++sent === 1) return route.fallback()
    reached()
    await held
    placed = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    return route.fulfill({ json: placed })
  }, { times: 2 })
  await anna.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-b') })
  await atServer
  await run(ben, 'dial', 'projekt-b')
  const ringing = await expectStatus(anna, 'klingelt')
  await anna.page.evaluate(id => callFixture.melden('anruf-aktion', { id, aktion: 'ablehnen' }), ringing.id)
  await run(ben, 'hangUp', ringing.id)
  await expectCall(anna, ringing.id, 'abgebrochen')
  stateHeld = true
  release()
  await anna.page.evaluate(() => dialling)
  assert.ok(placed.id > ringing.id)
  await expectCall(ben, placed.id, 'abgebrochen')
  assert.equal(countRequests(anna, 'gespraech-token'), 0)
})

test('a dial answer without its own attempt id never joins, also without bestehend', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  // The answer names a call that this attempt did not place: one another window placed (a foreign id), or
  // an answer from before the vorgang column (none). Without the column in the database no caller joins.
  for (const answered of ['fremd', null]) {
    await anna.page.route('**/rpc/hallo_gespraech_anrufen', async route => {
      const placed = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', crypto.randomUUID()])
      return route.fulfill({ json: { ...placed, vorgang: answered && placed.vorgang, bestehend: undefined } })
    }, { times: 1 })
    await run(anna, 'dial', 'projekt-b')
    const { id } = await expectStatus(ben, 'klingelt')
    await run(anna, 'refresh')
    await anna.page.clock.fastForward(2_000)
    assert.equal(countRequests(anna, 'gespraech-token'), 0)
    await run(ben, 'decline', id)
    await expectStatus(anna, 'abgelehnt')
  }
})

test('hanging up the late call of a dropped dial keeps the dial the person makes now', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const dialPath = '**/rpc/hallo_gespraech_anrufen'
  // Anna's Projekt B dial fails before the server ran it. He answers Ben's call by dialling into it, and Ben hangs
  // up: the lost dial is dropped.
  let lostId
  await anna.page.route(dialPath, route => {
    lostId = route.request().postDataJSON().p_vorgang
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  await run(ben, 'dial', 'projekt-b')
  const glare = await expectStatus(anna, 'klingelt')
  await run(anna, 'dial', 'projekt-a')
  await expectCall(anna, glare.id, 'laeuft')
  await run(ben, 'hangUp', glare.id)
  await expectCall(anna, glare.id, 'beendet')
  const tokens = countRequests(anna, 'gespraech-token')
  // Anna dials again, held before the server. Meanwhile the server runs the lost dial, and Anna's window
  // hangs that call up.
  let reached
  const atServer = new Promise(resolve => { reached = resolve })
  let release
  const held = new Promise(resolve => { release = resolve })
  let placed
  await anna.page.route(dialPath, async route => {
    reached()
    await held
    placed = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', route.request().postDataJSON().p_vorgang])
    return route.fulfill({ json: placed })
  }, { times: 1 })
  await anna.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-b') })
  await atServer
  const late = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', lostId])
  await run(anna, 'refresh')
  await expectCall(ben, late.id, 'abgebrochen')
  const hungUp = []
  anna.page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/rpc/hallo_gespraech_auflegen')) hungUp.push(request.postDataJSON().p_gespraech)
  })
  // The dial Anna makes now places its call, and he joins it.
  release()
  await anna.page.evaluate(() => dialling)
  assert.ok(placed.id > late.id)
  await expectCall(ben, placed.id, 'klingelt')
  await expectAudio(anna, 'verbunden')
  assert.equal(countRequests(anna, 'gespraech-token'), tokens + 1)
  assert.deepEqual(hungUp, [])
})

test('declining in the Windows notice while the acceptance is on its way ends the call without joining it', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const acceptPath = '**/rpc/hallo_gespraech_annehmen'
  const hold = () => {
    const gate = {}
    gate.atServer = new Promise(resolve => { gate.reached = resolve })
    gate.held = new Promise(resolve => { gate.release = resolve })
    return gate
  }
  let stateHeld = false
  await ben.page.route('**/rpc/hallo_gespraech_aktuell', route => stateHeld ? route.abort() : route.fallback())
  await ben.page.evaluate(() => {
    globalThis.captures = []
    globalThis.fixtureMicCreated = track => captures.push(track)
  })
  const ring = async () => {
    await anna.page.waitForFunction(() => !['klingelt', 'laeuft'].includes(callFixture.state.current()?.status))
    await run(anna, 'dial', 'projekt-b')
    return (await expectStatus(ben, 'klingelt')).id
  }
  const declineInNotice = id => ben.page.evaluate(id => callFixture.melden('anruf-aktion', { id, aktion: 'ablehnen' }), id)

  // The hang-up reaches the server before the acceptance: the call ends declined.
  let id = await ring()
  let accepting = hold()
  await ben.page.route(acceptPath, async route => {
    accepting.reached()
    await accepting.held
    return route.fulfill({ json: await rpcCall(env, 'annehmen', 'Ben', [null, id]) })
  }, { times: 1 })
  await ben.page.evaluate(id => { globalThis.accepting = callFixture.state.accept(id) }, id)
  await accepting.atServer
  await declineInNotice(id)
  await expectCall(anna, id, 'abgelehnt')
  accepting.release()
  await ben.page.evaluate(() => accepting)
  await expectCall(ben, id, 'abgelehnt')

  // The acceptance reaches the server first: the call ends.
  id = await ring()
  stateHeld = true
  accepting = hold()
  await ben.page.route(acceptPath, async route => {
    const result = await rpcCall(env, 'annehmen', 'Ben', [null, id])
    accepting.reached()
    await accepting.held
    return route.fulfill({ json: result })
  }, { times: 1 })
  await ben.page.evaluate(id => { globalThis.accepting = callFixture.state.accept(id) }, id)
  await accepting.atServer
  await declineInNotice(id)
  await expectCall(anna, id, 'beendet')
  accepting.release()
  await ben.page.evaluate(() => accepting)
  stateHeld = false
  await run(ben, 'refresh')
  await expectCall(ben, id, 'beendet')

  // As before, but the state shows the running call before the hang-up reaches the server: still no join.
  id = await ring()
  stateHeld = true
  accepting = hold()
  await ben.page.route(acceptPath, async route => {
    const result = await rpcCall(env, 'annehmen', 'Ben', [null, id])
    accepting.reached()
    await accepting.held
    return route.fulfill({ json: result })
  }, { times: 1 })
  const hanging = hold()
  await ben.page.route('**/rpc/hallo_gespraech_auflegen', async route => {
    hanging.reached()
    await hanging.held
    return route.fallback()
  }, { times: 1 })
  await ben.page.evaluate(id => { globalThis.accepting = callFixture.state.accept(id) }, id)
  await accepting.atServer
  await declineInNotice(id)
  await hanging.atServer
  stateHeld = false
  await run(ben, 'refresh')
  await expectCall(ben, id, 'laeuft')
  assert.equal(countRequests(ben, 'gespraech-token'), 0)
  hanging.release()
  await expectCall(anna, id, 'beendet')
  accepting.release()
  await ben.page.evaluate(() => accepting)
  await expectCall(ben, id, 'beendet')

  // Ben answers by dialling into the call (glare), and declines while that acceptance is on its way.
  id = await ring()
  accepting = hold()
  await ben.page.route(acceptPath, async route => {
    accepting.reached()
    await accepting.held
    return route.fulfill({ json: await rpcCall(env, 'annehmen', 'Ben', [null, id]) })
  }, { times: 1 })
  await ben.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-b') })
  await accepting.atServer
  await declineInNotice(id)
  await expectCall(anna, id, 'abgelehnt')
  accepting.release()
  await ben.page.evaluate(() => dialling)
  await expectCall(ben, id, 'abgelehnt')

  assert.equal(countRequests(ben, 'gespraech-token'), 0)
  assert.equal(await ben.page.evaluate(() => captures.length), 0)
})

test('a retry drops the older lost dials, so a late one is hung up and the retry joins', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const dialPath = '**/rpc/hallo_gespraech_anrufen'
  // The Projekt B dial fails before the server ran it.
  let kanalBId
  await anna.page.route(dialPath, route => {
    kanalBId = route.request().postDataJSON().p_vorgang
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  // The Projekt A dial is placed and declined, and its answer gets lost.
  await anna.page.route(dialPath, async route => {
    const declined = await rpcCall(env, 'anrufen', 'Anna', ['projekt-a', route.request().postDataJSON().p_vorgang])
    await rpcCall(env, 'ablehnen', 'Ben', [null, declined.id])
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-a')
  // The next Projekt A click gets that ended call and dials anew; the new dial is held before the server.
  let sent = 0
  let reached
  const atServer = new Promise(resolve => { reached = resolve })
  let release
  const held = new Promise(resolve => { release = resolve })
  let placed
  await anna.page.route(dialPath, async route => {
    if (++sent === 1) return route.fallback()
    reached()
    await held
    placed = await rpcCall(env, 'anrufen', 'Anna', ['projekt-a', route.request().postDataJSON().p_vorgang])
    return route.fulfill({ json: placed })
  }, { times: 2 })
  await anna.page.evaluate(() => { globalThis.dialling = callFixture.state.dial('projekt-a') })
  await atServer
  // Now the server runs the Projekt B dial: Anna's window hangs that call up instead of joining it.
  const late = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', kanalBId])
  await run(anna, 'refresh')
  await expectCall(ben, late.id, 'abgebrochen')
  assert.equal(countRequests(anna, 'gespraech-token'), 0)
  // The retry places its call, and Anna joins it.
  release()
  await anna.page.evaluate(() => dialling)
  await expectCall(ben, placed.id, 'klingelt')
  await expectAudio(anna, 'verbunden')
  assert.equal(countRequests(anna, 'gespraech-token'), 1)
})

test('after a lost dial a call from a second window of the same person stays with that window', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const second = await openCall(env, anna.browser, 'Anna')
  await anna.page.evaluate(() => {
    globalThis.captures = []
    globalThis.fixtureMicCreated = track => captures.push(track)
  })
  // The first window's dial never reaches the server; the person dials again in a second window.
  await anna.page.route('**/rpc/hallo_gespraech_anrufen', route => route.abort(), { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  await run(second, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await run(ben, 'accept', id)
  await expectAudio(second, 'verbunden')
  await run(anna, 'refresh')
  await expectStatus(anna, 'laeuft')
  await anna.page.clock.fastForward(31_000)
  assert.equal(countRequests(anna, 'gespraech-token'), 0)
  assert.equal(await anna.page.evaluate(() => captures.length), 0)
  assert.equal(await second.page.evaluate(() => callFixture.roomState?.status), 'verbunden')
})

test('an answered dial drops the older lost dials of its window, also when another window has the call', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const second = await openCall(env, anna.browser, 'Anna')
  let stateHeld = true
  await anna.page.route('**/rpc/hallo_gespraech_aktuell', route => stateHeld ? route.abort() : route.fallback())
  // Anna's first window loses a dial before the server ran it. His second window calls Ben, and the first,
  // which has not seen that call, dials Projekt A: the server answers with the second window's call.
  let lostId
  await anna.page.route('**/rpc/hallo_gespraech_anrufen', route => {
    lostId = route.request().postDataJSON().p_vorgang
    return route.abort()
  }, { times: 1 })
  await run(anna, 'dial', 'projekt-b')
  await run(second, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await run(anna, 'dial', 'projekt-a')
  assert.equal(await anna.page.evaluate(() => callFixture.state.current()?.id), id)
  stateHeld = false
  // The second window's call ends. Then the server runs the lost dial: the first window hangs that call up.
  await run(second, 'hangUp', id)
  await expectCall(ben, id, 'abgebrochen')
  const late = await rpcCall(env, 'anrufen', 'Anna', ['projekt-b', lostId])
  assert.equal(late.vorgang, lostId)
  await run(anna, 'refresh')
  await expectCall(ben, late.id, 'abgebrochen')
  assert.equal(countRequests(anna, 'gespraech-token'), 0)
})

test('a late answer to an acceptance whose room gave up for good does not rejoin it', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await ben.page.route('**/functions/v1/gespraech-token', route =>
    route.fulfill({ status: 403, json: { fehler: 'Fixture: kein Zugang.' } }))
  // The acceptance reaches the server at once, but its answer is held back until the room has given up.
  let fetched
  const reachedServer = new Promise(resolve => { fetched = resolve })
  let deliver
  const held = new Promise(resolve => { deliver = resolve })
  let answered
  const delivered = new Promise(resolve => { answered = resolve })
  await ben.page.route('**/rpc/hallo_gespraech_annehmen', async route => {
    const result = await rpcCall(env, 'annehmen', 'Ben', [null, route.request().postDataJSON().p_gespraech])
    fetched()
    await held
    await route.fulfill({ json: result })
    answered()
  })
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await ben.page.evaluate(id => { globalThis.accepting = callFixture.state.accept(id) }, id)
  await reachedServer
  await run(ben, 'refresh')
  await expectStatus(ben, 'laeuft')
  await expectAudio(ben, 'fehler', 5_000)
  const tokens = countRequests(ben, 'gespraech-token')
  deliver()
  await delivered
  await ben.page.evaluate(() => accepting)
  const beats = countRequests(ben, 'hallo_gespraech_lebenszeichen')
  await ben.page.clock.fastForward(31_000)
  await ben.page.clock.fastForward(31_000)
  assert.equal(countRequests(ben, 'hallo_gespraech_lebenszeichen'), beats)
  assert.equal(countRequests(ben, 'gespraech-token'), tokens)
})

test('a room that gave up for good sends no more heartbeats', { timeout: 90_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const silentAfter = async label => {
    await expectAudio(ben, 'fehler', 5_000)
    const beats = countRequests(ben, 'hallo_gespraech_lebenszeichen')
    await ben.page.clock.fastForward(31_000)
    await ben.page.clock.fastForward(31_000)
    assert.equal(countRequests(ben, 'hallo_gespraech_lebenszeichen'), beats, label)
  }
  // Duplicate identity, the room closed, and LiveKit leaving on its own.
  for (const grund of [2, 10, 1]) {
    const id = await connectedCall(env, anna, ben)
    env.livekit.trennen('Ben', grund)
    await silentAfter('reason ' + grund)
    await run(anna, 'hangUp', id)
    await expectStatus(ben, 'beendet')
  }
  // A final token error.
  await ben.page.route('**/functions/v1/gespraech-token', route =>
    route.fulfill({ status: 403, json: { fehler: 'Fixture: kein Zugang.' } }))
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await run(ben, 'accept', id)
  await silentAfter('token 403')
  assert.equal(await ben.page.evaluate(() => callFixture.state.current().status), 'laeuft')
})

async function connectedCall(env, anna, ben) {
  await ben.page.evaluate(() => {
    globalThis.captures = []
    globalThis.fixtureMicCreated = track => captures.push(track)
  })
  // Anna only dials once his window knows the previous call has ended; before that dial() is a no-op.
  await anna.page.waitForFunction(() => !['klingelt', 'laeuft'].includes(callFixture.state.current()?.status))
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await run(ben, 'accept', id)
  await expectAudio(ben, 'verbunden')
  await expectOwnMicrophone(ben, 'default')
  return id
}


// A connected call in which Ben's window can publish Codex output and Anna's window records what arrives.
async function codexCall(env, anna, ben) {
  await connectedCall(env, anna, ben)
  await anna.page.waitForFunction(selector => document.querySelectorAll(selector).length === 1, audio)
  await anna.page.evaluate(() => {
    globalThis.probes = []
    globalThis.codexHistory = []
    globalThis.fixtureRemotePublished = (_name, track) => {
      if (track.name === 'codex') codexHistory.push(track.silent ? 'still' : 'laut')
    }
    callFixture.log.room.at(-1).daten.hoeren('probe', value => probes.push(value))
  })
  await ben.page.evaluate(() => {
    globalThis.bridge = callFixture.log.room.at(-1)
    globalThis.fixtureCodexAllowed = true
    globalThis.newOutput = () => new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0]
    globalThis.output = newOutput()
    globalThis.standingCopy = () => fixtureRooms.at(-1).localParticipant.getTrackPublicationByName('codex')?.track
  })
  // Data travels behind every earlier publication change, so once it arrives Anna has seen them all.
  let probe = 0
  const settled = async () => {
    const n = ++probe
    await ben.page.evaluate(n => bridge.daten.senden('probe', n), n)
    await anna.page.waitForFunction(n => probes.includes(n), n)
  }
  // What Anna hears besides Ben's voice: a muted voice has no partnerSpur(), yet it is no Codex track.
  const heardCodex = () => anna.page.evaluate(selector => {
    const voices = [...(fixtureRooms.at(-1).remoteParticipants.get('Ben')?.trackPublications.values() ?? [])]
      .filter(item => item.trackName === 'stimme').map(item => item.track.mediaStreamTrack)
    voices.push(callFixture.log.room.at(-1).partnerSpur())
    return [...document.querySelectorAll(selector)].map(element => element.srcObject.getAudioTracks()[0])
      .filter(track => !voices.includes(track))
  }, audio)
  // The Codex copy standing in Ben's room has reached Anna, by its sid.
  const codexArrived = async () => {
    const sid = await (await ben.page.waitForFunction(() =>
      fixtureRooms.at(-1).localParticipant.getTrackPublicationByName('codex')?.trackSid)).jsonValue()
    await anna.page.waitForFunction(sid => [...(fixtureRooms.at(-1).remoteParticipants.get('Ben')?.trackPublications.values() ?? [])]
      .some(item => item.trackSid === sid), sid)
  }
  const reconnect = async () => {
    await expectAudio(ben, 'verbindet_neu')
    await ben.page.clock.fastForward(1_500)
    await expectAudio(ben, 'verbunden')
    await settled()
  }
  const publish = (track = 'output') => ben.page.evaluate(name => bridge.veroeffentlichen(globalThis[name], 'codex'), track)
  return { settled, heardCodex, reconnect, publish, codexArrived }
}

test('the Codex track survives a rebuilt room and follows the gate', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const { settled, heardCodex, reconnect, codexArrived } = await codexCall(env, anna, ben)

  assert.equal(await ben.page.evaluate(() => bridge.veroeffentlichen(output, 'codex')), true)
  await settled()
  assert.equal((await heardCodex()).length, 1)
  // LiveKit only ever holds a copy of A's track.
  assert.equal(await ben.page.evaluate(() => standingCopy().mediaStreamTrack !== output), true)

  // A beforeunload without leaving the page keeps the call, the microphone and the Codex track.
  assert.equal(await ben.page.evaluate(async () => {
    window.dispatchEvent(new Event('beforeunload'))
    for (let i = 0; i < 20; i++) await null
    return callFixture.roomState.status
  }), 'verbunden')
  await settled()
  assert.equal((await heardCodex()).length, 1)
  assert.equal(await ben.page.evaluate(() => captures.filter(track => track.readyState === 'live').length), 1)
  await anna.page.evaluate(selector => {
    const voice = callFixture.log.room.at(-1).partnerSpur()
    globalThis.firstCodex = [...document.querySelectorAll(selector)].map(element => element.srcObject.getAudioTracks()[0])
      .find(track => track !== voice)
  }, audio)
  // The same live track is confirmed without publishing it again.
  assert.equal(await ben.page.evaluate(() => bridge.veroeffentlichen(output, 'codex')), true)
  await settled()
  assert.equal(await anna.page.evaluate(() => firstCodex.readyState), 'live')

  // A server-side disconnect rebuilds the room: A's track stays live and stands again in the new room.
  const reports = await ben.page.evaluate(() => callFixture.log.room.length)
  env.livekit.trennen('Ben')
  await reconnect()
  await codexArrived()
  assert.equal(await ben.page.evaluate(() => output.readyState), 'live')
  assert.equal((await heardCodex()).length, 1)
  assert.ok(await ben.page.evaluate(count => callFixture.log.room.length > count &&
    callFixture.log.room.every(value => value === bridge), reports))

  // A withdrawal during the rebuild is not undone, and it always fulfils.
  env.livekit.trennen('Ben')
  await expectAudio(ben, 'verbindet_neu')
  assert.equal(await ben.page.evaluate(() => bridge.zurueckziehen('codex').then(() => 'erfüllt')), 'erfüllt')
  await ben.page.clock.fastForward(1_500)
  await expectAudio(ben, 'verbunden')
  await settled()
  assert.equal((await heardCodex()).length, 0)
  assert.equal(await ben.page.evaluate(() => output.readyState), 'live')
  assert.equal(await ben.page.evaluate(async () => {
    globalThis.fixtureUnpublishFails = true
    try { return await bridge.zurueckziehen('codex').then(() => 'erfüllt', () => 'abgelehnt') } finally {
      globalThis.fixtureUnpublishFails = false
    }
  }), 'erfüllt')

  // A track A stopped is forgotten.
  assert.equal(await ben.page.evaluate(() => bridge.veroeffentlichen(output, 'codex')), true)
  await ben.page.evaluate(() => output.stop())
  env.livekit.trennen('Ben')
  await reconnect()
  assert.equal((await heardCodex()).length, 0)

  // LiveKit's own reconnect republishes everything before it reports back. The gate closing meanwhile
  // silences the copy at once, so the republished copy carries no sound, and B then takes it out.
  await ben.page.evaluate(() => { globalThis.output = newOutput() })
  assert.equal(await ben.page.evaluate(() => bridge.veroeffentlichen(output, 'codex')), true)
  await settled()
  assert.equal((await heardCodex()).length, 1)
  await anna.page.evaluate(() => { codexHistory.length = 0 })
  await ben.page.evaluate(() => {
    globalThis.fixtureRoomChanged = value => {
      if (value?.status !== 'verbindet_neu') return
      globalThis.fixtureRoomChanged = undefined
      globalThis.fixtureCodexAllowed = false
      callFixture.room.updateCodexGate()
    }
  })
  // The rebuilds above already left their 'verbindet_neu' in the log: only one after this interruption counts.
  // Otherwise the probe below can be sent into the closing connection, where it is lost.
  const seen = await ben.page.evaluate(() => callFixture.log.audio.length)
  env.livekit.unterbrechen('Ben')
  await ben.page.waitForFunction(seen => callFixture.log.audio.indexOf('verbindet_neu', seen) >= 0 &&
    callFixture.roomState?.status === 'verbunden', seen)
  await settled()
  await anna.page.waitForFunction(selector => {
    const voice = callFixture.log.room.at(-1).partnerSpur()
    const heard = [...document.querySelectorAll(selector)].map(element => element.srcObject.getAudioTracks()[0])
    const names = [...(fixtureRooms.at(-1).remoteParticipants.get('Ben')?.trackPublications.values() ?? [])]
      .map(item => item.trackName)
    return voice?.readyState === 'live' && heard.length === 1 && heard[0] === voice && names.join() === 'stimme'
  }, audio)
  assert.deepEqual(await anna.page.evaluate(() => codexHistory), ['still'])
  assert.equal(await ben.page.evaluate(() => output.readyState), 'live')
  assert.equal(await ben.page.evaluate(() => bridge.veroeffentlichen(output, 'codex')), false)
})

test('a dead Codex copy is replaced, a failed republish retried and a publish under way silenced by the gate', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const { settled, heardCodex, reconnect, publish, codexArrived } = await codexCall(env, anna, ben)
  const originalLive = () => ben.page.evaluate(() => output.readyState === 'live')

  // LiveKit stopped the copy, as on freeze: the next call publishes a fresh copy instead of confirming.
  assert.equal(await publish(), true)
  await ben.page.evaluate(() => standingCopy().stop())
  assert.equal(await publish(), true)
  await settled()
  assert.equal(await ben.page.evaluate(() => standingCopy().mediaStreamTrack.readyState), 'live')
  assert.equal((await heardCodex()).length, 1)
  assert.equal(await originalLive(), true)

  // A publish that times out in LiveKit stops only the copy and fulfils with false.
  await ben.page.evaluate(() => {
    globalThis.fixturePublishStops = { codex: true }
    globalThis.second = newOutput()
  })
  assert.equal(await publish('second'), false)
  await ben.page.evaluate(() => { globalThis.fixturePublishStops = undefined })
  assert.equal(await ben.page.evaluate(() => second.readyState), 'live')

  // The republish after a rebuilt room fails once and is tried again without any other event.
  assert.equal(await publish(), true)
  await ben.page.evaluate(() => { globalThis.fixturePublishFails = { codex: 1 } })
  env.livekit.trennen('Ben')
  await reconnect()
  await ben.page.waitForFunction(() => fixturePublishFails.codex === 0)
  await ben.page.clock.fastForward(2_100)
  await ben.page.waitForFunction(() => standingCopy()?.mediaStreamTrack.readyState === 'live')
  await codexArrived()
  await settled()
  assert.equal((await heardCodex()).length, 1)
  assert.equal(await originalLive(), true)

  // The gate closes while a publish is under way: the copy reaches the room silent and is taken out.
  await ben.page.evaluate(() => bridge.zurueckziehen('codex'))
  await settled()
  await anna.page.evaluate(() => { codexHistory.length = 0 })
  await ben.page.evaluate(() => {
    let open
    globalThis.fixturePublishGate = { codex: new Promise(resolve => { open = resolve }) }
    globalThis.openPublish = open
    globalThis.publishing = false
    globalThis.fixturePublishing = name => { if (name === 'codex') globalThis.publishing = true }
    globalThis.pending = bridge.veroeffentlichen(output, 'codex')
  })
  await ben.page.waitForFunction(() => publishing)
  await ben.page.evaluate(() => {
    globalThis.fixtureCodexAllowed = false
    callFixture.room.updateCodexGate()
    openPublish()
  })
  assert.equal(await ben.page.evaluate(() => pending), false)
  await settled()
  assert.deepEqual(await anna.page.evaluate(() => codexHistory), ['still'])
  assert.equal((await heardCodex()).length, 0)
  assert.equal(await originalLive(), true)

  // A frozen page makes LiveKit leave with stopping everything: the call ends here, A's original lives on.
  await ben.page.evaluate(() => { globalThis.fixtureCodexAllowed = true })
  assert.equal(await publish(), true)
  await ben.page.evaluate(() => window.dispatchEvent(new Event('freeze')))
  await expectAudio(ben, 'fehler', 5_000)
  assert.equal(await originalLive(), true)
  assert.equal(await ben.page.evaluate(() => captures.every(track => track.readyState === 'ended')), true)
})

test('every way out of the room stops the microphone', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const allEnded = side => side.page.evaluate(() => captures.every(track => track.readyState === 'ended'))
  const liveCount = side => side.page.evaluate(() => captures.filter(track => track.readyState === 'live').length)

  // A rebuilt room ends the old capture and opens exactly one new one.
  let id = await connectedCall(env, anna, ben)
  env.livekit.trennen('Ben')
  await expectAudio(ben, 'verbindet_neu')
  await ben.page.clock.fastForward(1_500)
  await expectAudio(ben, 'verbunden')
  await ben.page.waitForFunction(() => captures.length === 2 &&
    callFixture.log.room.at(-1)?.eigeneSpur() === captures[1])
  assert.equal(await liveCount(ben), 1)
  // The server takes the microphone away: B closes that capture and captures anew itself. Muting and
  // unmuting then switch B's capture, and LiveKit never opens one of its own.
  await ben.page.evaluate(() => fixtureRooms.at(-1).serverUnpublish('stimme'))
  await ben.page.waitForFunction(() => captures.length === 3 &&
    callFixture.log.room.at(-1)?.eigeneSpur() === captures[2])
  await ben.page.evaluate(() => callFixture.room.setMuted(true))
  await ben.page.evaluate(() => callFixture.room.setMuted(false))
  await expectAudio(ben, 'verbunden')
  assert.equal(await ben.page.evaluate(() => captures.length), 3)
  assert.equal(await liveCount(ben), 1)
  assert.equal(await ben.page.evaluate(() => captures[2].enabled), true)
  // A final disconnect (duplicate identity) and the room being closed end it.
  for (const grund of [2, 10]) {
    env.livekit.trennen('Ben', grund)
    await expectAudio(ben, 'fehler', 5_000)
    assert.equal(await allEnded(ben), true)
    await run(anna, 'hangUp', id)
    await expectStatus(ben, 'beendet')
    id = await connectedCall(env, anna, ben)
  }
  // Hanging up and the call ending on the other side end it.
  await run(ben, 'hangUp', id)
  await expectStatus(ben, 'beendet')
  assert.equal(await allEnded(ben), true)
  id = await connectedCall(env, anna, ben)
  await run(anna, 'hangUp', id)
  await expectStatus(ben, 'beendet')
  assert.equal(await allEnded(ben), true)
  // The grace period without the partner ends it.
  id = await connectedCall(env, anna, ben)
  await anna.page.evaluate(() => callFixture.room.stop())
  await expectAudio(ben, 'verbindet_neu')
  await ben.page.clock.fastForward(46_000)
  await expectStatus(ben, 'beendet')
  assert.equal(await allEnded(ben), true)
  // Stopping the room, as dispose() does on pagehide, ends it.
  await connectedCall(env, anna, ben)
  await ben.page.evaluate(() => callFixture.room.stop())
  assert.equal(await allEnded(ben), true)
})

async function holdMicrophone(side, gate, point) {
  const from = await side.page.evaluate(gate => {
    globalThis.micReleases ??= {}
    globalThis[gate] = new Promise(resolve => { micReleases[gate] = resolve })
    return fixtureSteps.length
  }, gate)
  const wait = marker => side.page.waitForFunction(([from, marker]) => fixtureSteps.indexOf(marker, from) !== -1,
    [from, point + ':' + marker], { timeout: 5_000 })
  return {
    reached: () => wait('reached'),
    done: () => wait('done'),
    release: () => side.page.evaluate(gate => {
      globalThis[gate] = undefined
      micReleases[gate]()
      delete micReleases[gate]
    }, gate),
  }
}

async function startMicrophoneAction(side, action, ...args) {
  await side.page.evaluate(([action, args]) => {
    globalThis.micAction = callFixture.room[action](...args)
  }, [action, args])
}

async function expectOwnMicrophone(side, device, previousId = null) {
  await side.page.waitForFunction(([device, previousId]) => {
    const raw = callFixture.log.room.at(-1)?.eigeneSpur()
    return raw?.getSettings().deviceId === device && raw.id !== previousId
  }, [device, previousId], { timeout: 5_000 })
}

async function expectPartnerMute(side, muted) {
  await side.page.waitForFunction(muted => {
    const publications = fixtureRooms.at(-1).remoteParticipants.get('Ben')?.audioTrackPublications
    const voices = [...(publications?.values() ?? [])].filter(item => item.trackName === 'stimme')
    return voices.length === 1 && voices[0].isMuted === muted &&
      Boolean(callFixture.log.room.at(-1)?.partnerSpur()) === !muted
  }, muted, { timeout: 5_000 })
}

async function assertMicrophoneOff(side, from) {
  assert.deepEqual(await side.page.evaluate(from => [
    callFixture.log.room.at(-1)?.eigeneSpur() ?? null,
    fixtureEnabledWrites.slice(from[0]).filter(write => write.on),
    fixtureSenderWrites.slice(from[1]).filter(write => write.on),
  ], from), [null, [], []], 'No local microphone may become audible, even briefly')
}

async function microphoneWrites(side) {
  return side.page.evaluate(() => [fixtureEnabledWrites.length, fixtureSenderWrites.length])
}

test('mute invalidates a held capture and an older capture failure cannot reset the next wish', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await connectedCall(env, anna, ben)
  await startMicrophoneAction(ben, 'setMuted', true)
  const gate = await holdMicrophone(ben, 'fixtureMicGate', 'capture')
  await ben.page.evaluate(() => callFixture.room.setDevice('audioinput', 'fixture-audioinput'))
  await startMicrophoneAction(ben, 'setMuted', false)
  await gate.reached()
  const from = await microphoneWrites(ben)
  const placements = await ben.page.evaluate(() => fixtureSenderWrites.length)
  await startMicrophoneAction(ben, 'setMuted', true)
  await gate.release()
  await gate.done()
  await ben.page.evaluate(() => micAction)
  await assertMicrophoneOff(ben, from)
  assert.deepEqual(await ben.page.evaluate(() => [
    captures.at(-1).readyState, fixtureSenderWrites.length,
  ]), ['ended', placements], 'The obsolete capture never reached the sender')

  const failure = await holdMicrophone(ben, 'fixtureMicGate', 'capture')
  await ben.page.evaluate(() => { globalThis.fixtureMicFails = true })
  await startMicrophoneAction(ben, 'setMuted', false)
  await failure.reached()
  await ben.page.evaluate(async () => {
    void callFixture.room.setMuted(true)
    globalThis.fixtureMicFails = false
    globalThis.micAction = callFixture.room.setMuted(false)
  })
  await failure.release()
  await ben.page.evaluate(() => micAction)
  await expectOwnMicrophone(ben, 'fixture-audioinput')
  assert.deepEqual(await ben.page.evaluate(() => [callFixture.roomState.muted, callFixture.roomState.error]), [false, null])

  const late = await holdMicrophone(ben, 'fixtureMicGate', 'capture')
  await startMicrophoneAction(ben, 'setDevice', 'audioinput', 'default')
  await late.reached()
  const id = await ben.page.evaluate(() => callFixture.state.current().id)
  const before = await microphoneWrites(ben)
  await run(ben, 'hangUp', id)
  await expectCall(ben, id, 'beendet')
  await late.release()
  await ben.page.evaluate(() => micAction)
  await assertMicrophoneOff(ben, before)
  assert.equal(await ben.page.evaluate(() => captures.every(raw => raw.readyState === 'ended')), true)
})

test('the first publication is silent from construction through its SID and a remote unmute cannot open it', { timeout: 60_000 }, async t => {
  const { anna, ben } = await setup(t)
  const from = await microphoneWrites(ben)
  const sender = await holdMicrophone(ben, 'fixturePublishSenderGate', 'publish-sender')
  const result = await holdMicrophone(ben, 'fixturePublishResultGate', 'publish-result')
  await ben.page.evaluate(() => {
    globalThis.fixturePublishGate = { stimme: new Promise(resolve => { globalThis.releaseSid = resolve }) }
  })
  await run(anna, 'dial', 'projekt-b')
  const { id } = await expectStatus(ben, 'klingelt')
  await run(ben, 'accept', id)
  await sender.reached()
  await assertMicrophoneOff(ben, from)
  await sender.release()
  await sender.done()
  assert.equal(await ben.page.evaluate(() => fixtureRooms.at(-1).localParticipant.getTrackPublicationByName('stimme')), undefined)
  await assertMicrophoneOff(ben, from)
  await ben.page.evaluate(() => {
    globalThis.fixturePublishGate = undefined
    releaseSid()
  })
  await result.reached()
  await expectPartnerMute(anna, true)
  await ben.page.evaluate(() => fixtureRooms.at(-1).remoteMute(false))
  await assertMicrophoneOff(ben, from)
  await startMicrophoneAction(ben, 'setMuted', true)
  await result.release()
  await ben.page.evaluate(() => micAction)
  await assertMicrophoneOff(ben, from)
  await expectPartnerMute(anna, true)
  await ben.page.evaluate(() => callFixture.room.setMuted(false))
  await expectPartnerMute(anna, false)
})

test('the SDK cannot unmute a device swap or a release the person has revoked', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await connectedCall(env, anna, ben)
  const installed = await holdMicrophone(ben, 'fixtureReplaceInstalledGate', 'replace-installed')
  const from = await microphoneWrites(ben)
  await startMicrophoneAction(ben, 'setDevice', 'audioinput', 'fixture-audioinput')
  await installed.reached()
  await expectPartnerMute(anna, true)
  await ben.page.evaluate(() => fixtureRooms.at(-1).remoteMute(false))
  await assertMicrophoneOff(ben, from)
  await startMicrophoneAction(ben, 'setMuted', true)
  await installed.release()
  await ben.page.evaluate(() => micAction)
  await assertMicrophoneOff(ben, from)

  const start = await holdMicrophone(ben, 'fixtureMuteGate', 'unmute')
  const result = await holdMicrophone(ben, 'fixtureUnmuteResultGate', 'unmute-result')
  await startMicrophoneAction(ben, 'setMuted', false)
  await start.reached()
  await ben.page.evaluate(() => fixtureRooms.at(-1).remoteMute(true))
  await start.release()
  await result.reached()
  await assertMicrophoneOff(ben, from)
  await result.release()
  await ben.page.evaluate(() => micAction)
  await expectPartnerMute(anna, true)

  env.livekit.trennen('Ben')
  await ben.page.waitForFunction(() => fixtureRooms.at(-1).state === 'disconnected', undefined, { timeout: 5_000 })
  await ben.page.clock.fastForward(1_500)
  await expectAudio(ben, 'verbunden')
  await assertMicrophoneOff(ben, from)
  await ben.page.evaluate(() => callFixture.room.setMuted(false))
  await expectPartnerMute(anna, false)
})

test('a late unmute cannot switch on after hanging up', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const id = await connectedCall(env, anna, ben)
  await ben.page.evaluate(() => callFixture.room.setMuted(true))
  await expectPartnerMute(anna, true)
  const from = await microphoneWrites(ben)
  const start = await holdMicrophone(ben, 'fixtureMuteGate', 'unmute')
  const result = await holdMicrophone(ben, 'fixtureUnmuteResultGate', 'unmute-result')
  await startMicrophoneAction(ben, 'setMuted', false)
  await start.reached()
  await run(ben, 'hangUp', id)
  await expectCall(ben, id, 'beendet')
  await start.release()
  await result.reached()
  await assertMicrophoneOff(ben, from)
  assert.equal(await ben.page.evaluate(() => captures.every(raw => raw.readyState === 'ended')), true)
  await result.release()
  await ben.page.evaluate(() => micAction)
})

test('a sender swap stops its obsolete raw tracks after hang-up, a new room, and a newer device selection', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  let id = await connectedCall(env, anna, ben)
  for (const change of ['hangup', 'room', 'device']) {
    const swap = await holdMicrophone(ben, 'fixtureReplaceInstalledGate', 'replace-installed')
    const from = await microphoneWrites(ben)
    await startMicrophoneAction(ben, 'setDevice', 'audioinput', 'fixture-audioinput')
    await swap.reached()
    await ben.page.evaluate(() => { globalThis.displaced = captures.slice(-2) })
    if (change === 'hangup') {
      await run(ben, 'hangUp', id)
      await expectCall(ben, id, 'beendet')
    } else if (change === 'room') {
      env.livekit.trennen('Ben')
      await expectAudio(ben, 'verbindet_neu')
      await ben.page.waitForFunction(() => fixtureRooms.at(-1).state === 'disconnected', undefined, { timeout: 5_000 })
    } else {
      await startMicrophoneAction(ben, 'setDevice', 'audioinput', 'default')
    }
    await assertMicrophoneOff(ben, from)
    if (change !== 'device') {
      assert.equal(await ben.page.evaluate(() => displaced.every(raw => raw.readyState === 'ended')), true,
        'Both captures must stop even while the sender swap is still pending')
    }
    await swap.release()
    await ben.page.evaluate(() => micAction)
    assert.equal(await ben.page.evaluate(() => displaced.every(raw => raw.readyState === 'ended')), true, change)
    if (change === 'hangup') {
      await ben.page.evaluate(() => callFixture.room.setDevice('audioinput', 'default'))
      id = await connectedCall(env, anna, ben)
    } else if (change === 'room') {
      await ben.page.evaluate(() => callFixture.room.setDevice('audioinput', 'default'))
      await ben.page.clock.fastForward(1_500)
      await expectAudio(ben, 'verbunden')
    }
    await expectOwnMicrophone(ben, 'default')
    await expectPartnerMute(anna, false)
  }
})

test('a failed sender swap and failed removal never leave two voice publications', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await connectedCall(env, anna, ben)
  const from = await microphoneWrites(ben)
  await ben.page.evaluate(async () => {
    globalThis.fixtureReplaceFails = true
    await callFixture.room.setDevice('audioinput', 'fixture-audioinput')
    globalThis.fixtureReplaceFails = false
    globalThis.fixtureUnpublishFails = true
    globalThis.voiceBefore = fixtureRooms.at(-1).localParticipant.getTrackPublicationByName('stimme')
    await callFixture.room.setMuted(false)
  })
  await assertMicrophoneOff(ben, from)
  assert.deepEqual(await ben.page.evaluate(() => [
    [...fixtureRooms.at(-1).localParticipant.audioTrackPublications.values()].map(item => item.trackName),
    fixtureRooms.at(-1).localParticipant.getTrackPublicationByName('stimme') === voiceBefore,
    callFixture.roomState.muted, callFixture.roomState.error,
    captures.every(raw => raw.readyState === 'ended'),
  ]), [['stimme'], true, true, 'Das Mikrofon ist nicht verfügbar.', true])
  await ben.page.evaluate(async () => {
    globalThis.fixtureUnpublishFails = false
    await callFixture.room.setMuted(false)
  })
  await expectOwnMicrophone(ben, 'fixture-audioinput')
  await expectPartnerMute(anna, false)
})

test('a device lost while muted remains silent through a full SDK rejoin', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const id = await connectedCall(env, anna, ben)
  await ben.page.evaluate(async () => {
    globalThis.micBridge = callFixture.log.room.at(-1)
    globalThis.originalWrapper = fixtureRooms.at(-1).localParticipant.getTrackPublicationByName('stimme').track
    await callFixture.room.setMuted(true)
    fixtureRooms.at(-1).endInput()
  })
  const from = await microphoneWrites(ben)
  const reconnectFrom = await ben.page.evaluate(() => fixtureSteps.length)
  env.livekit.unterbrechen('Ben')
  await ben.page.waitForFunction(from => fixtureSteps.indexOf('republish:stimme', from) >= 0 &&
    callFixture.roomState?.status === 'verbunden', reconnectFrom, { timeout: 5_000 })
  await assertMicrophoneOff(ben, from)
  assert.deepEqual(await ben.page.evaluate(() => [
    micBridge.id, captures.length, fixtureCapturesByOrigin.sdk,
    fixtureRooms.at(-1).localParticipant.getTrackPublicationByName('stimme').track === originalWrapper,
  ]), [id, 1, 0, true])
  await ben.page.evaluate(() => callFixture.room.setMuted(false))
  await expectOwnMicrophone(ben, 'default')
  assert.deepEqual(await ben.page.evaluate(() => captures.map(raw => raw.readyState)), ['ended', 'live'])
  assert.equal(await ben.page.evaluate(() => callFixture.log.room.at(-1) === micBridge), true)
  await expectPartnerMute(anna, false)
})

test('device events leave capture to B and B discards a forced SDK restart', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  const id = await connectedCall(env, anna, ben)
  const { rejected, before } = await ben.page.evaluate(async () => {
    const room = fixtureRooms.at(-1)
    for (const event of ['default-device', 'permission', 'visibility']) await room.sdkInputEvent(event)
    const before = { ...fixtureCapturesByOrigin }
    const wrapper = room.localParticipant.getTrackPublicationByName('stimme').track
    globalThis.forcedWrapper = wrapper
    const foreign = wrapper.restartCapture()
    return { before, rejected: [foreign.readyState, foreign.enabled, callFixture.log.room.at(-1).eigeneSpur()] }
  })
  assert.deepEqual(before, { browser: 1, sdk: 0 })
  assert.deepEqual(rejected, ['ended', false, null])
  await expectOwnMicrophone(ben, 'default')
  assert.deepEqual(await ben.page.evaluate(() => fixtureCapturesByOrigin), { browser: 2, sdk: 1 })
  await run(ben, 'hangUp', id)
  await expectCall(ben, id, 'beendet')
  assert.equal(await ben.page.evaluate(() => forcedWrapper.restartCapture().readyState), 'ended')
})

test('a device ending while on recovers on the same publication, and a capture failure needs a new click', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await connectedCall(env, anna, ben)
  const first = await ben.page.evaluate(() => {
    const room = fixtureRooms.at(-1)
    globalThis.voiceBefore = room.localParticipant.getTrackPublicationByName('stimme')
    const first = voiceBefore.track.mediaStreamTrack.id
    room.endInput()
    return first
  })
  await expectOwnMicrophone(ben, 'default', first)
  await expectPartnerMute(anna, false)
  const recovered = await ben.page.evaluate(() => {
    const room = fixtureRooms.at(-1)
    const publication = room.localParticipant.getTrackPublicationByName('stimme')
    const id = publication.track.mediaStreamTrack.id
    globalThis.fixtureMicFails = true
    room.endInput()
    return [publication === voiceBefore, id]
  })
  assert.equal(recovered[0], true)
  await ben.page.waitForFunction(() => callFixture.roomState.error === 'Das Mikrofon ist nicht verfügbar.', undefined, { timeout: 5_000 })
  assert.deepEqual(await ben.page.evaluate(() => [
    callFixture.roomState.muted, callFixture.log.room.at(-1).eigeneSpur(),
  ]), [true, null])
  await ben.page.evaluate(async () => {
    globalThis.fixtureMicFails = false
    await callFixture.room.setMuted(false)
  })
  await expectOwnMicrophone(ben, 'default', recovered[1])
  await expectPartnerMute(anna, false)
  assert.equal(await ben.page.evaluate(() => callFixture.roomState.error), null)
})

test('publish and unmute failures leave a muted microphone and a retryable error', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await connectedCall(env, anna, ben)
  const from = await microphoneWrites(ben)
  await ben.page.evaluate(async () => {
    globalThis.fixturePublishFails = { stimme: 1 }
    await fixtureRooms.at(-1).serverUnpublish('stimme')
  })
  await expectAudio(ben, 'verbindet_neu')
  await assertMicrophoneOff(ben, from)
  assert.deepEqual(await ben.page.evaluate(() => [
    callFixture.roomState.muted, callFixture.roomState.error,
    captures.every(raw => raw.readyState === 'ended'),
  ]), [true, 'Das Mikrofon ist nicht verfügbar.', true])
  await ben.page.clock.fastForward(1_500)
  await expectAudio(ben, 'verbunden')
  await ben.page.evaluate(async () => {
    globalThis.fixtureUnmuteFails = true
    await callFixture.room.setMuted(false)
  })
  await assertMicrophoneOff(ben, from)
  assert.deepEqual(await ben.page.evaluate(() => [
    callFixture.roomState.muted, callFixture.roomState.error,
  ]), [true, 'Das Mikrofon ist nicht verfügbar.'])
  await ben.page.evaluate(async () => {
    globalThis.fixtureUnmuteFails = false
    await callFixture.room.setMuted(false)
  })
  await expectOwnMicrophone(ben, 'default')
  await expectPartnerMute(anna, false)
})

test('no obsolete device is opened when an unpublish was held through a switch or reconnect', { timeout: 60_000 }, async t => {
  const { env, anna, ben } = await setup(t)
  await connectedCall(env, anna, ben)
  await ben.page.evaluate(() => {
    globalThis.requestedInputs = []
    globalThis.fixtureMicRequested = (id, constraints) => requestedInputs.push({ id, constraints })
  })
  for (const change of ['newer-device', 'reconnect']) {
    const gate = await holdMicrophone(ben, 'fixtureUnpublishGate', 'unpublish')
    const from = await ben.page.evaluate(() => {
      fixtureRooms.at(-1).localParticipant.getTrackPublicationByName('stimme').track.sender = undefined
      return requestedInputs.length
    })
    await startMicrophoneAction(ben, 'setDevice', 'audioinput', 'fixture-audioinput')
    await gate.reached()
    if (change === 'newer-device') {
      await startMicrophoneAction(ben, 'setDevice', 'audioinput', 'default')
    } else {
      await ben.page.evaluate(() => fixtureRooms.at(-1).emit('signalReconnecting'))
      await expectAudio(ben, 'verbindet_neu')
    }
    await gate.release()
    await ben.page.evaluate(() => micAction)
    if (change === 'reconnect') {
      assert.equal(await ben.page.evaluate(() => requestedInputs.length), from)
      await ben.page.evaluate(() => fixtureRooms.at(-1).emit('reconnected'))
    }
    const expected = change === 'newer-device' ? 'default' : 'fixture-audioinput'
    await expectOwnMicrophone(ben, expected)
    assert.deepEqual(await ben.page.evaluate(index => requestedInputs.slice(index), from), [{
      id: expected,
      constraints: {
        deviceId: expected === 'default' ? { ideal: 'default' } : { exact: expected },
        echoCancellation: true, noiseSuppression: true, autoGainControl: true, voiceIsolation: true,
      },
    }])
  }
})

async function openDisplay(env, browser, name, design = 'brandung') {
  const context = await env.kontext(browser, name)
  await context.addInitScript(design => {
    localStorage.setItem('hallosaurus_design', JSON.stringify({ design, modus: 'dunkel' }))
    const start = OscillatorNode.prototype.start
    const NativeAudioContext = AudioContext
    globalThis.AudioContext = class extends NativeAudioContext {
      constructor(...args) {
        super(...args)
        globalThis.fixtureAudioContext ??= this
      }
    }
    globalThis.fixtureRings = 0
    OscillatorNode.prototype.start = function (...args) {
      if (this.frequency.value === 520) globalThis.fixtureRings++
      return start.apply(this, args)
    }
  }, design)
  const page = await context.newPage()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  return { context, page }
}

async function assertHomeFits(page) {
  const home = page.locator('#home-view')
  assert.equal(await home.locator('.app-icon').count(), 9)
  assert.ok(await home.evaluate(node => node.scrollHeight - node.clientHeight <= 1), 'the small display needs no home scroll')
  const phone = await page.locator('#home-call-btn').boundingBox()
  assert.equal(phone.width, 44)
  assert.equal(phone.height, 44)
  const rows = await page.locator('#widget-status .widget-zeile').evaluateAll(nodes =>
    nodes.map(node => getComputedStyle(node).paddingBottom))
  assert.equal(rows[1], '10px')
  assert.equal(rows.at(-1), '0px')
}

test('the display handles calls by keyboard, preserves the chat draft and returns via the call strip', { timeout: 80_000 }, async t => {
  const env = await anrufUmgebung(t)
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const { page: anna } = await openDisplay(env, browser, 'Anna')
  const { page: ben } = await openDisplay(env, browser, 'Ben', 'abendglut')
  const errors = []
  for (const page of [anna, ben]) {
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(env.einstieg)
    await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
    await page.locator('#anruf-kanaele button').first().waitFor({ state: 'attached' })
    await assertHomeFits(page)
  }
  assert.equal(await anna.locator('html').getAttribute('data-design'), 'brandung')
  assert.equal(await ben.locator('html').getAttribute('data-design'), 'abendglut')

  const homePhone = anna.locator('#home-call-btn')
  await anna.waitForFunction(() => document.getElementById('home-call-btn').dataset.anrufZustand === 'online')
  assert.equal(await anna.locator('#widget-mensch-name').textContent(), 'Ben')
  assert.equal(await anna.locator('#widget-mensch-online').textContent(), 'online')
  await homePhone.press('Space')
  const picker = anna.getByRole('dialog', { name: 'Kanal für den Anruf' })
  await picker.waitFor()
  assert.ok(await picker.getByRole('button', { name: 'Projekt A' }).evaluate(node => node === document.activeElement))
  await anna.keyboard.press('Escape')
  await picker.waitFor({ state: 'hidden' })
  assert.ok(await homePhone.evaluate(node => node === document.activeElement))

  await ben.locator('#nav-chat').click()
  const chatPhone = ben.locator('#chat-call-btn')
  assert.equal(await chatPhone.evaluate(node => node.previousElementSibling.id), 'komfort-kopf')
  const draft = ben.locator('#msg-input')
  await draft.fill('Entwurf bleibt stehen')
  await ben.bringToFront()
  await ben.evaluate(() => fixtureAudioContext.suspend())
  // The banner's 2 s hold for a delivered ring (docs/anrufe.md, shared test helpers): Ben's display has
  // joined the ring channel before Anna calls.
  await ringChannelJoined(ben)

  await homePhone.press('Enter')
  await picker.getByRole('button', { name: 'Projekt B' }).press('Enter')
  const banner = ben.locator('#anruf-banner')
  await banner.waitFor({ timeout: 2_000 })
  assert.equal(await banner.locator('#anruf-banner-text').textContent(), 'Anna ruft an')
  assert.equal(await banner.locator('#anruf-banner-kanal').textContent(), 'Projekt B')
  assert.ok(await draft.evaluate(node => node === document.activeElement))
  assert.equal(await draft.inputValue(), 'Entwurf bleibt stehen')
  await ben.waitForFunction(() => fixtureRings > 0)

  await banner.getByRole('button', { name: 'Annehmen' }).click()
  for (const page of [anna, ben]) {
    await page.locator('#anruf-view[data-anruf-status=laeuft]').waitFor()
    assert.equal(await page.locator('#anruf-title').textContent(), 'Anruf · Projekt B')
    await page.waitForFunction(() => document.getElementById('anruf-status').textContent === 'Läuft')
    assert.equal(await page.locator('#anruf-leiste').isVisible(), false)
    assert.match(await page.locator('#anruf-dauer').textContent(), /^\d{2}:\d{2}$/)
    assert.equal(await page.locator('#anruf-personen li').count(), 2)
  }
  assert.equal(await banner.isVisible(), false)
  const mic = ben.getByRole('button', { name: 'Mikrofon stummschalten' })
  await mic.click()
  assert.equal(await mic.getAttribute('aria-pressed'), 'true')
  await ben.getByRole('button', { name: 'Audio', exact: true }).click()
  const audio = ben.getByRole('dialog', { name: 'Audio' })
  await audio.getByRole('option', { name: 'Fixture audiooutput' }).waitFor({ state: 'attached' })
  await audio.getByLabel('Ausgabe').selectOption('fixture-audiooutput')
  await audio.getByRole('button', { name: 'Fertig' }).click()

  await ben.keyboard.press('Escape')
  await ben.locator('#chat-view').waitFor()
  assert.equal(await draft.inputValue(), 'Entwurf bleibt stehen')
  const strip = ben.getByRole('region', { name: 'Laufendes Gespräch' })
  assert.equal(await strip.evaluate(node => node.getBoundingClientRect().height), 36)
  assert.equal(await strip.evaluate(node => node.getBoundingClientRect().top), await ben.locator('#statusleiste').evaluate(node => node.getBoundingClientRect().bottom))
  const stripButton = strip.locator('#anruf-leiste-oeffnen')
  await ben.keyboard.press('Tab')
  await stripButton.focus()
  for (const variant of ['nur_wir', 'codex']) {
    assert.ok(await stripButton.evaluate((node, variant) => {
      const strip = node.closest('#anruf-leiste')
      strip.dataset.anrufZustand = variant
      const style = getComputedStyle(node)
      return node.matches(':focus-visible') && style.outlineColor === style.color &&
        style.color !== getComputedStyle(strip).backgroundColor
    }, variant))
  }
  await strip.locator('#anruf-leiste-oeffnen').press('Enter')
  await ben.locator('#anruf-view').waitFor()
  await ben.getByRole('button', { name: 'Zurück', exact: true }).click()
  await ben.locator('#chat-view').waitFor()
  await chatPhone.press('Enter')
  await ben.locator('#anruf-view').waitFor()
  assert.equal(await ben.locator('#anruf-status').textContent(), 'Läuft')
  await ben.getByRole('button', { name: 'Auflegen', exact: true }).click()
  for (const page of [anna, ben]) await page.locator('#anruf-view[data-anruf-status=beendet]').waitFor()

  await anna.getByRole('button', { name: 'Zurück', exact: true }).click()
  await ben.keyboard.press('Escape')
  await chatPhone.press('Enter')
  await anna.locator('#anruf-view[data-anruf-status=klingelt]').waitFor()
  assert.equal(await anna.locator('#anruf-title').textContent(), 'Anruf · Projekt A')
  assert.ok(await anna.locator('#anruf-title').evaluate(node => node === document.activeElement))
  await anna.getByRole('button', { name: 'Zurück', exact: true }).click()
  const incomingStrip = anna.getByRole('region', { name: 'Eingehender Anruf' })
  await incomingStrip.getByRole('button', { name: 'Ablehnen', exact: true }).press('Enter')
  await ben.locator('#anruf-view[data-anruf-status=abgelehnt]').waitFor()

  await ben.keyboard.press('Escape')
  await chatPhone.press('Enter')
  await anna.locator('#anruf-view[data-anruf-status=klingelt]').waitFor()
  await ben.getByRole('button', { name: 'Auflegen', exact: true }).click()
  await anna.locator('#anruf-view[data-anruf-status=abgebrochen]').waitFor()
  assert.equal(await anna.locator('#anruf-status').textContent(), 'Verpasster Anruf')
  assert.deepEqual(errors, [])
})

test('an incoming call stays reachable while editing and native answer opens the call', { timeout: 80_000 }, async t => {
  const env = await anrufUmgebung(t)
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const { context: annaContext, page: anna } = await openDisplay(env, browser, 'Anna')
  const { context: benContext, page: ben } = await openDisplay(env, browser, 'Ben')
  for (const page of [anna, ben]) {
    await page.goto(env.einstieg)
    await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
    await page.locator('#anruf-kanaele button').first().waitFor({ state: 'attached' })
  }

  // The project picker is open first and has marked the page around it inert. It waits for an open dialog to
  // close before it appears, so only a dialog that opens afterwards ends up above it.
  await ben.evaluate(async () => {
    globalThis.fixtureLockPicker = () => {
      globalThis.fixtureSuggestions = new Promise(resolve => { globalThis.fixtureAnswerPicker = () => resolve([]) })
    }
    fixtureLockPicker()
    fixtureAnswerPicker()
    globalThis.__TAURI__ = { core: { invoke: async command => command === 'suggestions' ? fixtureSuggestions : [] } }
    const { projektWaehlen } = await import('/src/desktop/projektwahl.js')
    void projektWaehlen()
  })
  await ben.locator('.geraet-projektwahl').getByRole('button', { name: 'Ordner auswählen' }).and(ben.locator(':enabled')).waitFor()
  await ben.evaluate(() => {
    const modal = document.createElement('dialog')
    modal.id = 'fixture-editing-modal'
    modal.innerHTML = '<label>Entwurf <textarea></textarea></label>'
    // Like the app's own editing dialogs it lives inside the page, not next to it.
    document.querySelector('.main').append(modal)
    modal.showModal()
  })
  const modal = ben.locator('#fixture-editing-modal')
  const draft = modal.getByLabel('Entwurf')
  // Typed with real keys: the dialog takes them although the page around it is inert.
  await draft.focus()
  await ben.keyboard.type('Entwurf im Dialog')
  await anna.locator('#home-call-btn').click()
  await anna.locator('#anruf-kanaele').getByRole('button', { name: 'Projekt B' }).click()

  const banner = modal.getByRole('region', { name: 'Eingehender Anruf' })
  await banner.waitFor()
  // The dialog lifts the banner into the top layer. In the desktop casing it still keeps to the display's box.
  assert.deepEqual(await ben.evaluate(async () => {
    await import('/src/styles/desktop.css')
    document.documentElement.classList.add('desktop-shell')
    const display = document.body.getBoundingClientRect()
    const box = document.getElementById('anruf-banner').getBoundingClientRect()
    document.documentElement.classList.remove('desktop-shell')
    return [display.top > 0, box.top - display.top, box.left - display.left, box.right - display.right]
  }), [true, 0, 0, 0])
  assert.equal(await draft.inputValue(), 'Entwurf im Dialog')
  assert.ok(await draft.evaluate(node => document.activeElement === node))
  await banner.getByRole('button', { name: 'Annehmen' }).focus()
  assert.ok(await banner.getByRole('button', { name: 'Annehmen' }).evaluate(node => document.activeElement === node))
  assert.ok(await banner.getByRole('button', { name: 'Ablehnen' }).evaluate(node => {
    const box = node.getBoundingClientRect()
    return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  }))
  // The picker underneath keeps the page around the dialog inert. The dialog and the banner in it stay usable,
  // and Tab keeps to the dialog instead of being swallowed by the picker.
  assert.equal(await ben.locator('.geraet-projektwahl').count(), 1)
  assert.equal(await modal.evaluate(node => node.closest('[inert]') !== null), true)
  await draft.focus()
  await ben.keyboard.press('Shift+Tab')
  assert.ok(await banner.getByRole('button', { name: 'Annehmen' }).evaluate(node => document.activeElement === node))
  await ben.keyboard.press('Shift+Tab')
  assert.ok(await banner.getByRole('button', { name: 'Ablehnen' }).evaluate(node => document.activeElement === node))
  assert.ok(await banner.getByRole('button', { name: 'Ablehnen' }).evaluate(node => {
    const box = node.getBoundingClientRect()
    return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  }))
  // The caller gives up while an answer has focus: focus goes back to the field it came from. With that field
  // locked meanwhile it stays in the dialog, which is all the open dialog leaves reachable.
  const annaGivesUp = async () => {
    await anna.locator('#anruf-auflegen').click()
    await anna.locator('#anruf-view[data-anruf-status=abgebrochen]').waitFor()
    await ben.waitForFunction(() => document.getElementById('anruf-banner').hidden)
  }
  const annaCallsAgain = async () => {
    await anna.getByRole('button', { name: 'Zurück', exact: true }).click()
    await anna.locator('#home-call-btn').click()
    await anna.locator('#anruf-kanaele').getByRole('button', { name: 'Projekt B' }).click()
    await banner.waitFor()
  }
  await annaGivesUp()
  assert.ok(await draft.evaluate(node => document.activeElement === node))
  await annaCallsAgain()
  await ben.keyboard.press('Shift+Tab')
  assert.ok(await banner.getByRole('button', { name: 'Annehmen' }).evaluate(node => document.activeElement === node))
  await draft.evaluate(node => { node.disabled = true })
  await annaGivesUp()
  assert.ok(await modal.evaluate(node => document.activeElement === node))
  await draft.evaluate(node => { node.disabled = false })
  await annaCallsAgain()
  // Focus that has moved on stays where it is, also when no focus event told the banner, as in a window in the
  // background: it entered the banner from the dialog and went on to the field.
  await modal.focus()
  await banner.getByRole('button', { name: 'Annehmen' }).focus()
  await draft.evaluate(node => {
    window.addEventListener('focusin', event => event.stopImmediatePropagation(), { capture: true, once: true })
    node.focus()
  })
  await annaGivesUp()
  assert.ok(await draft.evaluate(node => document.activeElement === node))
  await annaCallsAgain()

  let releaseToken, tokenAsked
  const blockedToken = new Promise(resolve => { releaseToken = resolve })
  const tokenArrived = new Promise(resolve => { tokenAsked = resolve })
  await benContext.route('**/functions/v1/gespraech-token', async route => {
    tokenAsked()
    await blockedToken
    return route.fulfill({ status: 503, json: { fehler: 'Nicht eingerichtet.' } })
  })
  const { rows: [{ id }] } = await env.pg.query('select id from gespraeche order by id desc limit 1')
  await ben.evaluate(async id => {
    const { melden } = await import('/src/lib/geraet.js')
    melden('anruf-aktion', { id, aktion: 'annehmen' })
  }, id)
  const callView = ben.locator('#anruf-view[data-anruf-status=laeuft]')
  await callView.waitFor()
  await tokenArrived
  assert.equal(await modal.isVisible(), false)
  assert.equal(await ben.locator('.geraet-projektwahl').count(), 0)
  assert.equal(await draft.inputValue(), 'Entwurf im Dialog')
  assert.equal(await callView.locator('#anruf-status').textContent(), 'Verbindet …')
  assert.equal(await callView.locator('#anruf-mikro').isDisabled(), true)
  await ben.getByRole('button', { name: 'Zurück', exact: true }).click()
  const strip = ben.getByRole('region', { name: 'Laufendes Gespräch' })
  assert.match(await strip.locator('#anruf-leiste-oeffnen').textContent(), /Verbindet/)
  releaseToken()
  await ben.waitForFunction(() => document.getElementById('anruf-leiste-oeffnen').textContent.includes('Audioverbindung fehlgeschlagen'))
  await strip.locator('#anruf-leiste-oeffnen').click()
  assert.equal(await callView.locator('#anruf-status').textContent(), 'Audioverbindung fehlgeschlagen')
  assert.equal(await callView.locator('#anruf-mikro').isDisabled(), true)
  await callView.getByRole('button', { name: 'Auflegen', exact: true }).click()
  await ben.locator('#anruf-view[data-anruf-status=beendet]').waitFor()

  await ben.getByRole('button', { name: 'Zurück', exact: true }).click()
  await ben.locator('#nav-chat').click()
  const rejectDial = route => route.fulfill({ status: 500, json: { message: 'Fixture: unavailable' } })
  await benContext.route('**/rpc/hallo_gespraech_anrufen', rejectDial)
  await ben.locator('#chat-call-btn').click()
  await ben.waitForFunction(() => document.getElementById('anruf-status').textContent === 'Anruf fehlgeschlagen')
  assert.equal(await ben.locator('#anruf-title').textContent(), 'Anruf · Projekt A')
  assert.equal(await ben.locator('#anruf-dauer').isVisible(), false)
  await benContext.unroute('**/rpc/hallo_gespraech_anrufen', rejectDial)

  await ben.getByRole('button', { name: 'Zurück', exact: true }).click()
  await ben.evaluate(async () => {
    // The picker stays locked until the app has answered its first question: all its own buttons are disabled,
    // as they are while it checks a folder.
    fixtureLockPicker()
    await import('/src/styles/desktop.css')
    const { projektWaehlen } = await import('/src/desktop/projektwahl.js')
    void projektWaehlen()
  })
  const chooser = ben.getByRole('dialog', { name: 'Welches Projekt?' })
  const folder = chooser.getByRole('button', { name: 'Ordner auswählen' })
  await folder.waitFor()
  assert.equal(await folder.isDisabled(), true)
  await anna.waitForFunction(() => document.getElementById('anruf-view').dataset.anrufStatus === 'beendet')
  await anna.getByRole('button', { name: 'Zurück', exact: true }).click()
  await anna.locator('#nav-chat').click()
  await anna.locator('#chat-call-btn').click()
  // The banner stays outside the locked picker, above it, and both answers work by pointer and by keyboard.
  const chooserBanner = ben.locator('body > #anruf-banner')
  await chooserBanner.waitFor()
  const decline = chooserBanner.getByRole('button', { name: 'Ablehnen' })
  const acceptCall = chooserBanner.getByRole('button', { name: 'Annehmen' })
  const focused = button => button.evaluate(node => document.activeElement === node)
  assert.equal(await folder.isDisabled(), true)
  for (const button of [decline, acceptCall]) {
    assert.equal(await button.isEnabled(), true)
    assert.ok(await button.evaluate(node => {
      const box = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }))
  }
  await ben.keyboard.press('Tab')
  assert.ok(await focused(decline))
  await ben.keyboard.press('Tab')
  assert.ok(await focused(acceptCall))
  await ben.keyboard.press('Tab')
  assert.ok(await focused(decline))
  await decline.click()
  await anna.locator('#anruf-view[data-anruf-status=abgelehnt]').waitFor()
  // The banner hands focus back to the picker it came from, not to the inert page underneath.
  await ben.waitForFunction(() => document.getElementById('anruf-banner').hidden)
  assert.ok(await chooser.evaluate(node => document.activeElement === node))

  // Unlocked, the picker and the banner share one Tab round, and answering closes the picker.
  await ben.evaluate(() => fixtureAnswerPicker())
  await ben.waitForFunction(() => document.activeElement?.textContent === 'Ordner auswählen')
  await anna.getByRole('button', { name: 'Zurück', exact: true }).click()
  await anna.locator('#chat-call-btn').click()
  await chooserBanner.waitFor()
  assert.ok(await focused(folder))
  await ben.keyboard.press('Tab')
  assert.ok(await focused(chooser.getByRole('button', { name: 'Ohne Claude fortfahren' })))
  await ben.keyboard.press('Tab')
  assert.ok(await focused(decline))
  await ben.keyboard.press('Shift+Tab')
  assert.ok(await focused(chooser.getByRole('button', { name: 'Ohne Claude fortfahren' })))
  await ben.keyboard.press('Tab')
  await ben.keyboard.press('Tab')
  assert.ok(await focused(acceptCall))
  await ben.keyboard.press('Enter')
  await callView.waitFor()
  assert.equal(await chooser.count(), 0)
  await callView.getByRole('button', { name: 'Auflegen', exact: true }).click()
  await ben.locator('#anruf-view[data-anruf-status=beendet]').waitFor()
  await anna.locator('#anruf-view[data-anruf-status=beendet]').waitFor()
  await ben.getByRole('button', { name: 'Zurück', exact: true }).click()
  assert.equal(await ben.locator('body > #anruf-banner').count(), 1)
  // The test clock stands in before the ringer is set, so a pulse timer it starts runs on the clock below.
  await ben.clock.install()
  await ben.evaluate(async () => {
    const { setCallRinging } = await import('/src/chat/notifications.js')
    globalThis.invalidRingPulseCount = fixtureRings
    setCallRinging(Infinity)
  })
  await ben.clock.fastForward(3_000)
  assert.equal(await ben.evaluate(() => fixtureRings === invalidRingPulseCount), true)

  await anna.getByRole('button', { name: 'Zurück', exact: true }).click()
  await ben.locator('#nav-home').click()
  await ben.locator('#nav-tresor').click()
  const search = ben.locator('#vault-search')
  await search.fill('Stichwort')
  await anna.locator('#chat-call-btn').click()
  const searchBanner = ben.locator('body > #anruf-banner')
  await searchBanner.waitFor()
  assert.equal(await search.inputValue(), 'Stichwort')
  assert.ok(await search.evaluate(node => document.activeElement === node))
  // A picker that opens over a banner already showing marks the whole page inert; the banner lifts its own mark.
  await ben.evaluate(async () => {
    fixtureLockPicker()
    const { projektWaehlen } = await import('/src/desktop/projektwahl.js')
    // The picker hands focus back to what opened it: here a button that stays visible in the call view.
    document.getElementById('nav-home').focus()
    void projektWaehlen()
  })
  await chooser.waitFor()
  await ben.waitForFunction(() => !document.getElementById('anruf-banner').inert)
  assert.equal(await ben.locator('#tresor-view').evaluate(node => node.closest('[inert]') !== null), true)
  // Answered while the picker is still locked, the call view opens underneath; the picker closes once unlocked,
  // and the call view takes focus, not the button that opened the picker.
  await searchBanner.getByRole('button', { name: 'Annehmen' }).click()
  await callView.waitFor()
  assert.equal(await chooser.getByRole('button', { name: 'Projektwahl schließen' }).isDisabled(), true)
  await ben.evaluate(() => fixtureAnswerPicker())
  await chooser.waitFor({ state: 'detached' })
  assert.ok(await ben.locator('#anruf-title').evaluate(node => document.activeElement === node))
  await callView.getByRole('button', { name: 'Auflegen', exact: true }).click()
  await ben.locator('#anruf-view[data-anruf-status=beendet]').waitFor()
  await anna.locator('#anruf-view[data-anruf-status=beendet]').waitFor()
  await ben.getByRole('button', { name: 'Zurück', exact: true }).click()
  assert.equal(await search.inputValue(), 'Stichwort')
  await anna.getByRole('button', { name: 'Zurück', exact: true }).click()
  await ben.locator('#nav-home').click()
  await ben.locator('#nav-chat').click()
  let dialCount = 0
  let releaseDials
  const bothDialing = new Promise(resolve => { releaseDials = resolve })
  const waitForOtherDial = async route => {
    if (++dialCount === 2) releaseDials()
    await bothDialing
    return route.fallback()
  }
  for (const context of [annaContext, benContext]) {
    await context.route('**/rpc/hallo_gespraech_anrufen', waitForOtherDial)
  }
  await Promise.all([anna, ben].map(page => page.locator('#chat-call-btn').click()))
  for (const page of [anna, ben]) {
    await page.locator('#anruf-view[data-anruf-status=laeuft]').waitFor()
    assert.equal(await page.locator('#anruf-leiste').isVisible(), false)
  }
  await ben.getByRole('button', { name: 'Auflegen', exact: true }).click()
  await anna.locator('#anruf-view[data-anruf-status=beendet]').waitFor()

  await ben.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
  assert.equal(await ben.locator('#anruf-kanaele button').count(), 0)
  await ben.waitForFunction(async () => {
    const { db } = await import('/src/lib/supabase.js')
    return db.getChannels().every(channel => channel.topic !== 'realtime:hallosaurus-anruf')
  })
  await ben.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await ben.locator('#anruf-kanaele button').first().waitFor({ state: 'attached' })
  assert.equal(await ben.locator('#anruf-kanaele button').count(), 2)
})

test('a call keeps the workbench form and shows "Nur wir" only after both locks', { timeout: 80_000 }, async t => {
  const env = await anrufUmgebung(t)
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const { page: anna } = await openDisplay(env, browser, 'Anna')
  const { page: ben } = await openDisplay(env, browser, 'Ben')
  for (const page of [anna, ben]) {
    await page.goto(env.einstieg)
    await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
    await page.locator('#anruf-kanaele button').first().waitFor({ state: 'attached' })
  }
  await ben.evaluate(async () => {
    const { beobachten } = await import('/src/lib/geraet.js')
    beobachten('anruf', value => { globalThis.fixtureModus = value?.modus })
  })

  await ben.locator('#nav-work').click()
  await ben.getByRole('button', { name: 'Plan einstellen' }).click()
  const title = ben.getByLabel('Titel')
  await title.fill('Entwurf in der Werkbank')
  await anna.locator('#home-call-btn').click()
  await anna.locator('#anruf-kanaele').getByRole('button', { name: 'Projekt B' }).click()
  await ben.locator('#anruf-banner').getByRole('button', { name: 'Annehmen' }).click()
  await ben.locator('#anruf-view[data-anruf-status=laeuft]').waitFor()
  await ben.getByRole('button', { name: 'Zurück', exact: true }).click()
  await ben.locator('#work-view').waitFor()
  assert.equal(await title.inputValue(), 'Entwurf in der Werkbank')

  const { rows: [{ id }] } = await env.pg.query("select id from gespraeche where status = 'laeuft'")
  const block = crypto.randomUUID()
  const nurWir = (name, aktion, db = env.pg) => db.query(
    'select public.hallo_gespraech_nur_wir($1, $2, $3, $4, $5)', ['fixture-' + name, 'projekt-b', id, aktion, block])
  const shown = () => ben.evaluate(() => [
    document.getElementById('anruf-leiste').dataset.anrufZustand,
    document.getElementById('home-call-btn').dataset.anrufZustand,
  ])
  // Anna starts and locks in one transaction, so Ben's first view of the section already carries one lock.
  await env.pg.transaction(async tx => {
    await nurWir('Anna', 'starten', tx)
    await nurWir('Anna', 'gesperrt', tx)
  })
  await ben.waitForFunction(() => globalThis.fixtureModus === 'nur_wir')
  assert.deepEqual(await shown(), ['aktiv', 'aktiv'])
  assert.doesNotMatch(await ben.locator('#home-call-btn').getAttribute('aria-label'), /Nur wir/)
  await nurWir('Ben', 'gesperrt')
  await ben.waitForFunction(() => document.getElementById('anruf-leiste').dataset.anrufZustand === 'nur_wir')
  assert.deepEqual(await shown(), ['nur_wir', 'nur_wir'])
  assert.match(await ben.locator('#home-call-btn').getAttribute('aria-label'), /Nur wir aktiv/)
  await nurWir('Anna', 'verwerfen')
  await ben.waitForFunction(() => document.getElementById('anruf-leiste').dataset.anrufZustand === 'aktiv')
  assert.equal(await title.inputValue(), 'Entwurf in der Werkbank')

  // A project switch under the call empties the held workbench. Coming back opens that project's tab afresh
  // instead of a blank page.
  await ben.locator('#anruf-leiste-oeffnen').click()
  await ben.locator('#anruf-view[data-anruf-status=laeuft]').waitFor()
  const switched = await ben.evaluate(async () => {
    const { melden } = await import('/src/lib/geraet.js')
    const { KANAELE, kanal } = await import('/src/chat/kanaele.js')
    const other = KANAELE.find(project => project.id !== kanal.id)
    melden('projekt', { id: other.id })
    return other.name
  })
  await ben.getByRole('button', { name: 'Zurück', exact: true }).click()
  await ben.locator('#work-view').getByRole('button', { name: 'Plan einstellen' }).waitFor()
  assert.equal(await ben.title(), 'Hallosaurus · ' + switched)
  assert.equal(await ben.getByLabel('Titel').count(), 0)
})

test('the ringer keeps its own 45 seconds whatever the PC clock says', { timeout: 60_000 }, async t => {
  const env = await anrufUmgebung(t)
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const { page: anna } = await openDisplay(env, browser, 'Anna')
  const { page: ben } = await openDisplay(env, browser, 'Ben')
  // Ben's PC clock runs two minutes ahead of the server that stamps angerufen_am.
  await ben.clock.install({ time: Date.now() + 120_000 })
  for (const page of [anna, ben]) {
    await page.goto(env.einstieg)
    await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
    await page.locator('#anruf-kanaele button').first().waitFor({ state: 'attached' })
  }
  await ben.locator('#nav-home').click()
  await anna.locator('#home-call-btn').click()
  await anna.locator('#anruf-kanaele').getByRole('button', { name: 'Projekt B' }).click()
  await ben.waitForFunction(() => fixtureRings > 0, null, { timeout: 5_000 })
  await ben.clock.fastForward(46_000)
  const rings = await ben.evaluate(() => fixtureRings)
  await ben.clock.fastForward(5_000)
  assert.equal(await ben.evaluate(() => fixtureRings), rings)
})

test('the app stops its heartbeat once its room gave up for good', { timeout: 60_000 }, async t => {
  const env = await anrufUmgebung(t)
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const { page: anna } = await openDisplay(env, browser, 'Anna')
  const { page: ben } = await openDisplay(env, browser, 'Ben')
  let beats = 0
  ben.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/rpc/hallo_gespraech_lebenszeichen')) beats++
  })
  await ben.clock.install()
  for (const page of [anna, ben]) {
    await page.goto(env.einstieg)
    await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
    await page.locator('#anruf-kanaele button').first().waitFor({ state: 'attached' })
  }
  await ben.locator('#nav-home').click()
  await anna.locator('#home-call-btn').click()
  await anna.locator('#anruf-kanaele').getByRole('button', { name: 'Projekt B' }).click()
  await ben.locator('#anruf-annehmen').click()
  await ben.locator('#anruf-view[data-anruf-status=laeuft]').waitFor()
  await ben.locator('#anruf-ausgabe audio').waitFor({ state: 'attached' })
  // The same person joined the room elsewhere: this window's room gives up, and with it its heartbeat.
  env.livekit.trennen('Ben', 2)
  await ben.getByText('Dieses Gespräch ist bereits in einem anderen Fenster geöffnet.').first().waitFor()
  const before = beats
  await ben.clock.fastForward(31_000)
  await ben.clock.fastForward(31_000)
  assert.equal(beats, before)
})

test('the demo phones show the Windows hint without loading the call modules', { timeout: 60_000 }, async t => {
  const env = await anrufUmgebung(t)
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const { page } = await openDisplay(env, browser, '123')
  const voice = []
  page.on('request', request => {
    if (/\/src\/anruf\/|livekit|hallo_gespraech_|gespraech-token/i.test(request.url())) voice.push(request.url())
  })
  await page.goto(env.einstieg)
  await page.locator('#identity-key').fill('123')
  await page.getByRole('button', { name: 'Anmelden' }).click()
  const hint = page.getByRole('dialog', { name: 'Sprachgespräche' })
  await page.locator('#home-call-btn').press('Enter')
  assert.equal(await hint.locator('p').textContent(), 'Sprachgespräche laufen in der Windows-App')
  await page.keyboard.press('Escape')
  await page.locator('#nav-chat').click()
  await page.locator('#chat-call-btn').click()
  await hint.waitFor()
  assert.deepEqual(voice, [])
})

test('the desktop-mode Vite bundle opens an actual call against the test backend', { timeout: 90_000 }, async t => {
  const built = await build({
    configFile: false, envFile: false, mode: 'desktop', base: './', logLevel: 'error',
    define: {
      'import.meta.env.VITE_SUPABASE_URL': '"https://calls.example.invalid"',
      'import.meta.env.VITE_SUPABASE_ANON': '"fixture"',
    },
    resolve: { alias: { 'livekit-client': fileURLToPath(new URL('./support/livekit-ersatz-client.js', import.meta.url)) } },
    build: { write: false, rollupOptions: { input: fileURLToPath(new URL('../index.html', import.meta.url)) } },
  })
  const assets = new Map(built.output.map(asset => [asset.fileName, asset]))
  const env = await anrufUmgebung(t)
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const { context, page } = await openDisplay(env, browser, 'Anna')
  const url = new URL('desktop-test/', env.einstieg).href
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', png: 'image/png' }
  await context.route(url + '**', async route => {
    const asset = assets.get(route.request().url().slice(url.length))
    if (!asset) return route.fulfill({ status: 404 })
    return route.fulfill({
      contentType: types[asset.fileName.split('.').at(-1)],
      body: asset.type === 'chunk' ? asset.code : Buffer.from(asset.source),
    })
  })
  await page.goto(url + 'index.html')
  await page.locator('#identity-overlay').waitFor({ state: 'hidden' })
  await page.locator('#chat-call-btn').waitFor({ state: 'attached' })
  await page.locator('#nav-chat').click()
  await page.locator('#chat-call-btn').click()
  await page.locator('#anruf-view[data-anruf-status=klingelt]').waitFor()
  const { rows } = await env.pg.query('select kanal, status, anrufer from gespraeche')
  assert.deepEqual(rows, [{ kanal: 'projekt-a', status: 'klingelt', anrufer: 'Anna' }])
})
