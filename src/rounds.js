import { identity } from './lib/identity.js'
import { kanal } from './chat/kanaele.js'
import { messageRow } from './chat/messages.js'
import { byId, button, coalesceReads, counted, dateTime, element, readRows, rpc, showError } from './lib/workspace.js'
import { callbackCase, goals, initPresentation, projectRound, renderBriefing, updateProjection } from './rounds/presentation.js'
import { initBlindTrials, prepareBlindTrial } from './rounds/blind.js'
import './styles/rounds.css'
import { PERSONEN, genitiv } from './lib/personen.js'

// The labels of the two case notes follow the names in lib/personen.js.
for (const [id, name] of [['source-a-label', PERSONEN[0]], ['source-b-label', PERSONEN[1]]]) {
  const label = document.getElementById(id)
  if (label) label.textContent = 'Für ' + genitiv(name) + ' Claude'
}

const modes = { frei: 'Freie Diskussion', pro_contra: 'Pro und Contra', erst_allein: 'Erst jeder allein, dann vergleichen' }
const states = { laeuft: 'Läuft', beendet: 'Beendet', abgebrochen: 'Abgebrochen' }
let rounds = []
let selected = null
let messages = null
let briefing = null
let pendingMessage = null
let version = 0
let active = false
let loaded = false
let openProposal
let sending = false

function render() {
  const round = rounds.find(r => r.id === selected)
  byId('rounds-overview').hidden = Boolean(round)
  byId('round-detail').hidden = !round
  byId('round-new').disabled = !identity.key
  byId('round-blind-list').hidden = !identity.key
  byId('round-new').title = identity.key ? '' : 'Eine Denkrunde braucht einen persönlichen Schlüssel.'
  if (!round) {
    byId('round-head-status').textContent = ''
    const focusedRound = document.activeElement.dataset.round
    const cards = rounds.map(row => {
      const card = button('', () => openRound(row.id), 'workspace-card round-card')
      card.dataset.round = row.id
      card.append(element('span', '#' + row.id + ' · ' + states[row.status], 'workspace-meta'), element('strong', row.aufgabe),
        element('span', modes[row.modus] + ' · ' + row.runden + ' von höchstens ' + counted(row.max_runden, 'Runde', 'Runden'), 'workspace-detail'))
      return card
    })
    byId('round-list').replaceChildren(...cards)
    if (focusedRound) cards.find(card => card.dataset.round === focusedRound)?.focus({ preventScroll: true })
    if (!cards.length) byId('round-list').append(element('p', identity.key && !loaded ? 'Runden werden geladen …' : 'Noch keine Denkrunden in diesem Kanal.', 'workspace-detail'))
    return
  }
  byId('round-head-status').textContent = states[round.status]
  const summary = byId('round-summary')
  summary.replaceChildren(element('p', 'Denkrunde #' + round.id + ' · ' + states[round.status], 'workspace-meta'), element('h2', round.aufgabe),
    element('p', modes[round.modus] + ' · Gestellt von ' + round.gestellt_von, 'workspace-detail'),
    element('p', counted(round.runden, 'vollständige Runde', 'vollständige Runden') + ' · mindestens ' + round.min_runden + ', höchstens ' + round.max_runden, 'workspace-detail'))
  if (round.bis) summary.append(element('p', 'Ende am ' + dateTime(round.bis), 'workspace-detail'))
  if (round.status === 'laeuft') {
    const expired = round.bis && Date.parse(round.bis) <= Date.now()
    const capped = round.runden >= round.max_runden
    let waiting
    if (expired && round.runden < round.min_runden) {
      waiting = 'Zeit abgelaufen vor der Mindestzahl. Ein Mensch kann die Runde abbrechen.'
    } else if (expired || capped || !round.wartet_auf?.length) {
      waiting = 'Wartet auf den Abschluss durch einen Claude.'
    } else {
      waiting = 'Wartet auf ' + round.wartet_auf.join(' und ')
    }
    byId('round-head-status').textContent = waiting
    summary.append(button('Runde abbrechen', () => {
      byId('cancel-error').textContent = ''
      byId('cancel-dialog').showModal()
    }))
  }
  if (round.ergebnis_id) summary.append(button('Tresor-Vorschlag #' + round.ergebnis_id, () => openProposal(round.ergebnis_id), 'primary'))
  const tools = element('div', null, 'workspace-actions')
  tools.append(button('Vortragsansicht', e => displayProjection(round, e.currentTarget)))
  if (round.status === 'beendet' && briefing?.ziel === 'loesung' && briefing.ergebnis) {
    tools.append(button('Solo/Duo vergleichen', () => prepareBlindTrial(round)))
  }
  summary.append(tools)
  byId('thread-form').hidden = round.status !== 'laeuft'
}

async function displayProjection(round, trigger) {
  const seq = version
  trigger.disabled = true
  try {
    let proposal = null
    if (round.ergebnis_id && !briefing?.ergebnis) {
      const rows = await readRows('hallo_tresor_lesen', kanal.id, { p_id: round.ergebnis_id })
      proposal = rows[0]
    }
    if (seq === version && !byId('round-stage').open) projectRound(round, briefing, messages || [], focusMessage, proposal)
  } catch (error) {
    if (seq === version) showError('rounds-status', error)
  } finally { trigger.disabled = false }
}

function openRound(id, messageId = null) {
  version++
  selected = id
  messages = null
  briefing = null
  pendingMessage = messageId
  byId('round-briefing').replaceChildren()
  byId('thread-messages').replaceChildren()
  byId('thread-input').value = ''
  byId('rounds-status').textContent = ''
  byId('rounds-scroll').scrollTop = 0
  render()
  return refreshRounds()
}

function focusMessage(id) {
  const row = byId('round-message-' + id)
  if (row) { row.focus(); row.scrollIntoView({ block: 'center' }); return }
  byId('rounds-status').textContent = 'Der verknüpfte Beitrag ist in diesem Faden nicht verfügbar.'
  document.querySelector('#rounds-view .app-back').focus()
}

export function backInRounds() {
  if (selected == null) return false
  const id = selected
  openRound(null)
  byId('round-list').querySelector('[data-round="' + id + '"]')?.focus()
  return true
}

export function revealRound(id, messageId = null) {
  return openRound(Number(id), messageId)
}

function renderMessages(rows) {
  if (JSON.stringify(rows) === JSON.stringify(messages)) return
  const scroller = byId('rounds-scroll')
  const nearBottom = messages !== null && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 70
  messages = rows
  const focused = byId('thread-messages').contains(document.activeElement) ? document.activeElement.id : null
  byId('thread-messages').replaceChildren(...rows.map(msg => {
    const row = messageRow(msg)
    row.id = 'round-message-' + msg.id
    row.tabIndex = -1
    row.setAttribute('aria-label', 'Fadenbeitrag #' + msg.id + ' von ' + msg.user_name)
    return row
  }))
  if (!rows.length) byId('thread-messages').append(element('p', 'Noch keine Nachrichten im Faden.', 'workspace-detail'))
  if (nearBottom) scroller.scrollTop = scroller.scrollHeight
  if (focused) byId(focused)?.focus({ preventScroll: true })
}

export const refreshRounds = coalesceReads(readRounds)

async function readRounds() {
  if (!active) return
  const channel = kanal.id
  const id = selected
  const seq = version
  try {
    const [data, thread, nextBriefing] = await Promise.all([
      readRows('hallo_denkrunden', channel),
      id != null ? readRows('hallo_denkrunde_lesen', channel, { p_denkrunde: id }, true) : null,
      id != null && identity.key ? rpc('hallo_denkrunde_briefing', channel, { p_denkrunde: id }).catch(error => {
        if (error.code === 'PGRST202') return null
        throw error
      }) : null,
    ])
    if (seq !== version) return
    const unavailable = id != null && !data.some(round => round.id === id)
    if (unavailable) {
      selected = null
      pendingMessage = null
      messages = null
      briefing = null
      rounds = data
      loaded = true
      render()
      byId('rounds-status').textContent = 'Diese Denkrunde ist in diesem Kanal nicht verfügbar.'
      delete byId('rounds-status').dataset.readError
      return
    }
    const briefingChanged = JSON.stringify(briefing) !== JSON.stringify(nextBriefing)
    const threadChanged = thread && JSON.stringify(thread) !== JSON.stringify(messages)
    const changed = !loaded || JSON.stringify(rounds) !== JSON.stringify(data) || briefingChanged
    rounds = data
    briefing = nextBriefing
    loaded = true
    if (changed) render()
    if (thread) renderMessages(thread)
    if (id != null && (briefingChanged || threadChanged)) renderBriefing(briefing, messages || [], focusMessage)
    if (changed || threadChanged) updateProjection(rounds.find(r => r.id === id), briefing, messages || [])
    if (byId('rounds-status').dataset.readError) {
      byId('rounds-status').textContent = ''
      delete byId('rounds-status').dataset.readError
    }
    if (pendingMessage != null) focusMessage(pendingMessage)
    pendingMessage = null
  } catch (error) {
    if (seq !== version) return
    loaded = true
    render()
    byId('rounds-status').dataset.readError = 'true'
    showError('rounds-status', error)
  }
}

export function setRoundsView(show, channelChanged = false) {
  active = show
  version++
  if (channelChanged) {
    rounds = []
    selected = null
    loaded = false
    messages = null
    briefing = null
    pendingMessage = null
    byId('round-briefing').replaceChildren()
    byId('round-head-status').textContent = ''
    byId('round-summary').replaceChildren()
    byId('round-list').replaceChildren()
    byId('round-form').reset()
    byId('round-form').elements.maximum.min = '1'
    byId('rounds-status').textContent = ''
    byId('thread-input').value = ''
    byId('thread-messages').replaceChildren()
  }
  if (show) { render(); refreshRounds() }
}

function syncRoundOptions() {
  const form = byId('round-form'), goal = form.elements.goal.value
  byId('round-instructions').textContent = goals[goal][1] + ' Skill · hallosaurus-' + goal
  form.elements.criteria.required = goal === 'loesung'
  const independent = form.elements.mode.value === 'erst_allein'
  byId('round-sources').hidden = !independent
  form.elements.sourceA.disabled = form.elements.sourceB.disabled = !independent
}

export function prepareRound(task = '', goal = 'pruefung') {
  if (!identity.key) return
  const form = byId('round-form')
  form.reset()
  form.elements.maximum.min = '1'
  form.elements.task.value = task
  form.elements.goal.value = Object.hasOwn(goals, goal) ? goal : 'pruefung'
  byId('round-sources').open = false
  byId('round-form-error').textContent = ''
  syncRoundOptions()
  if (!byId('round-dialog').open) byId('round-dialog').showModal()
  form.elements.task.focus()
}

export function initRounds(onProposal) {
  openProposal = onProposal
  initPresentation()
  initBlindTrials()
  const dialog = byId('round-dialog')
  const form = byId('round-form')
  const minimum = form.elements.minimum
  const maximum = form.elements.maximum
  byId('round-new').addEventListener('click', () => prepareRound('', 'ideen'))
  form.elements.goal.addEventListener('change', syncRoundOptions)
  form.elements.mode.addEventListener('change', syncRoundOptions)
  byId('round-use-case').addEventListener('click', () => {
    form.elements.task.value = callbackCase.task
    form.elements.goal.value = 'loesung'
    form.elements.criteria.value = callbackCase.criteria
    form.elements.changeProof.checked = true
    form.elements.mode.value = 'erst_allein'
    minimum.value = maximum.value = maximum.min = '2'
    form.elements.sourceA.value = callbackCase.a
    form.elements.sourceB.value = callbackCase.b
    byId('round-sources').open = true
    syncRoundOptions()
  })
  minimum.addEventListener('input', () => { maximum.min = minimum.value || '1' })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const channel = kanal.id
    const task = form.elements.task.value.trim()
    const deadline = form.elements.deadline.value
    if (!task) { byId('round-form-error').textContent = 'Bitte beschreibe die Aufgabe.'; return }
    const anna = form.elements.sourceA.disabled ? '' : form.elements.sourceA.value.trim()
    const ben = form.elements.sourceB.disabled ? '' : form.elements.sourceB.value.trim()
    if (Boolean(anna) !== Boolean(ben)) { byId('round-form-error').textContent = 'Bitte beide Fallnotizen ergänzen oder beide leeren.'; return }
    if (deadline && new Date(deadline) <= new Date()) { byId('round-form-error').textContent = 'Das Ende muss in der Zukunft liegen.'; return }
    const submit = form.querySelector('[type=submit]')
    if (submit.disabled || !identity.key) return
    submit.disabled = true
    try {
      const seq = version
      const row = await rpc('hallo_denkrunde_vorbereiten', channel, {
        p_aufgabe: task, p_modus: form.elements.mode.value, p_min_runden: minimum.valueAsNumber,
        p_max_runden: maximum.valueAsNumber, p_bis: deadline ? new Date(deadline).toISOString() : null,
        p_ziel: form.elements.goal.value, p_kriterien: form.elements.criteria.value.trim(), p_quelle_a: anna, p_quelle_b: ben,
        p_nachweis: form.elements.changeProof.checked,
      })
      if (channel !== kanal.id || seq !== version || !dialog.open) return
      dialog.close()
      form.reset()
      maximum.min = '1'
      openRound(row.id)
    } catch (error) {
      if (channel === kanal.id) showError('round-form-error', error)
    } finally { submit.disabled = false }
  })
  byId('cancel-form').addEventListener('submit', async event => {
    event.preventDefault()
    const channel = kanal.id, id = selected
    const submit = event.currentTarget.querySelector('[type=submit]')
    if (submit.disabled || id == null) return
    submit.disabled = true
    try {
      await rpc('hallo_denkrunde_beenden', channel, { p_denkrunde: id })
      if (channel === kanal.id && id === selected) {
        byId('cancel-dialog').close()
        await refreshRounds()
      }
    } catch (error) {
      if (channel === kanal.id && id === selected) showError('cancel-error', error)
    } finally { submit.disabled = false }
  })
  byId('thread-form').addEventListener('submit', async event => {
    event.preventDefault()
    const channel = kanal.id, id = selected, input = byId('thread-input')
    const text = input.value.trim()
    if (!text || sending || id == null || !identity.key) return
    const submit = event.currentTarget.querySelector('[type=submit]')
    sending = true
    submit.disabled = true
    const original = input.value
    try {
      await rpc('hallo_schreiben', channel, { p_denkrunde: id, p_text: text })
      if (channel === kanal.id && id === selected) {
        if (input.value === original) input.value = ''
        byId('rounds-status').textContent = ''
        await refreshRounds()
      }
    } catch (error) {
      if (channel === kanal.id && id === selected) showError('rounds-status', error)
    } finally { submit.disabled = false; sending = false }
  })
}
