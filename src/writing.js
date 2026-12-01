import { identity } from './lib/identity.js'
import { byId, button, element, rpc } from './lib/workspace.js'
import { kanal } from './chat/kanaele.js'
import './styles/writing.css'

let filter = 'offen'
let active = false
let readVersion = 0
let channelEpoch = 0
let cursor = null
let sourceMessage = null
let navigate
let startRound
const shown = new Map()
const started = new Map()
const emptyText = { offen: 'Keine Textstellen in Arbeit.', angenommen: 'Noch keine angenommenen Stilbeispiele.', verworfen: 'Keine verworfenen Fassungen.' }

function quote(title, text) {
  const block = element('div', null, 'writing-quote')
  block.append(element('h3', title), element('p', text, 'workspace-copy'))
  return block
}

async function action(card, channel, change) {
  const epoch = channelEpoch
  const status = card.querySelector('[role=status]')
  for (const control of card.querySelectorAll('button')) control.disabled = true
  try {
    await change()
    if (channel !== kanal.id || epoch !== channelEpoch || !active) return
    await refreshWriting()
  } catch (error) {
    if (channel === kanal.id && epoch === channelEpoch) status.textContent = error.message
  } finally {
    for (const control of card.querySelectorAll('button')) control.disabled = false
  }
}

function renderCard(sample, channel) {
  const card = element('article', null, 'workspace-card')
  const apiOnly = sample.verfahren === 'api'
  const status = element('p')
  status.setAttribute('role', 'status')
  card.append(element('p', sample.textart + ' · ' + sample.zielgruppe, 'workspace-meta'), element('h2', sample.quelle))
  if (sample.nachricht_id) card.append(button('Zur Chatnachricht', () => navigate({ channel, kind: 'message', id: sample.nachricht_id })))
  else card.append(element('p', 'Stand ' + sample.fassung, 'workspace-detail'))
  card.append(quote('Original', sample.original), status)
  const voteDue = sample.alternativen && !sample.urteil && sample.status !== 'verworfen'
  if (voteDue) {
    if (!started.has(sample.id)) {
      card.append(button('Blindvergleich beginnen', () => {
        started.set(sample.id,performance.now())
        const replacement = renderCard(sample,channel)
        card.replaceWith(replacement)
        replacement.querySelector('button[data-vote]')?.focus()
      }))
      return card
    }
    card.append(quote('Fassung A', sample.alternativen[0]), quote('Fassung B', sample.alternativen[1]))
    const controls = element('div', null, 'workspace-actions')
    const opened = started.get(sample.id)
    for (const [value, label] of [['A','A'],['B','B'],['beide','Beide'],['keine','Keine']]) {
      const vote = button(label, () => action(card, channel, () => rpc('hallo_stil_urteilen', channel, {
        p_id: sample.id, p_auswahl: value, p_sekunden: Math.min(86400, Math.round((performance.now()-opened)/1000)),
      })))
      vote.dataset.vote = value
      controls.append(vote)
    }
    card.append(element('p', 'Welche Fassung würdest du unverändert übernehmen?'), controls)
    return card
  }
  if (sample.urteil) {
    const other = sample.urteil.api === 'A' ? 'B' : 'A'
    card.append(quote('Fassung ' + other + ' · Gegenlese', sample.entwurf),
      quote('Fassung ' + sample.urteil.api + ' · Deutschlehrer', sample.alternativen[sample.urteil.api === 'A' ? 0 : 1]),
      element('p', 'Deine Wahl: ' + sample.urteil.wahl + ' · Sichtungszeit ' + sample.urteil.sekunden + ' s', 'workspace-detail'))
  } else if (sample.entwurf) {
    card.append(quote(apiOnly ? 'Vorschlag des Deutschlehrers (Claude-API)' : 'Vorschlag von ' + sample.von, sample.entwurf))
  }
  if (sample.pruefung) {
    const review = element('details')
    review.append(element('summary','Zusagen geprüft von ' + sample.geprueft_von))
    for (const [field, title] of [['wer','Wer handelt?'], ['wann','Wann?'], ['verbindlichkeit','Wie verbindlich?']]) {
      review.append(quote(title, sample.pruefung[field]))
    }
    card.append(review)
  }
  if (sample.endfassung) card.append(quote('Angenommen von ' + sample.entschieden_von, sample.endfassung))
  if (sample.status !== 'offen') return card
  const prompts = { entwurf: 'Wartet auf einen Formulierungsvorschlag aus einer Claude-Sitzung.',
    gegenlesen: 'Wartet auf die Gegenlese des zweiten Claude.', api: 'Für den nächsten Deutschlehrer-Lauf vorgemerkt.' }
  if (prompts[sample.phase]) card.append(element('p', prompts[sample.phase], 'workspace-wait'))
  const controls = element('div', null, 'workspace-actions')
  const decide = (type, text = null) => action(card, channel, () => rpc('hallo_stil_bearbeiten', channel, {
    p_id: sample.id, p_aktion: type, p_text: text,
  }))
  if (sample.phase === 'entscheidung') {
    const label = element('label', 'Meine Fassung')
    const input = element('textarea')
    input.maxLength = 5000
    input.addEventListener('input', () => { card.dataset.edited = 'true' })
    input.value = sample.urteil && sample.urteil.wahl === sample.urteil.api
      ? sample.alternativen[sample.urteil.api === 'A' ? 0 : 1] : sample.entwurf
    label.append(input)
    card.append(label)
    controls.append(button('So würde ich es sagen', () => {
      if (!input.value.trim()) { status.textContent = 'Bitte gib eine Endfassung ein.'; input.focus(); return }
      decide('annehmen',input.value.trim())
    }, 'primary'))
  }
  if (!apiOnly && sample.api_ausstehend) controls.append(button('Mit der Gegenlese fortfahren', () => decide('nur_gegenlese')))
  if (apiOnly || !sample.api || sample.urteil) {
    controls.append(button(apiOnly && sample.phase === 'api' ? 'Vormerkung zurücknehmen' : 'Verwerfen', () => decide('verwerfen')))
  }
  card.append(controls)
  return card
}

function render() {
  const list = byId('writing-cards')
  list.replaceChildren(...[...shown.values()].map(sample => renderCard(sample, kanal.id)))
  if (filter === 'angenommen' && [...shown.values()].some(sample => sample.endfassung)) {
    list.prepend(button('Stilregel in einer Denkrunde besprechen', () => {
      const items = [...shown.values()].filter(s => s.endfassung).slice(0,5)
      const evidence = items.map(s => '#' + s.id + ' · ' + s.textart + '\nOriginal: ' + s.original.slice(0,1200) + '\nAngenommen: ' + s.endfassung.slice(0,1200)).join('\n\n')
      startRound('Welche wiederkehrende Stilregel erklären diese bestätigten Beispiele? Nennt die Textart, zwei Belege und eine Grenze der Regel.\n\n' + evidence, 'loesung')
    }))
  }
  byId('writing-status').textContent = shown.size ? '' : emptyText[filter]
}

export async function refreshWritingCount() {
  const channel = kanal.id, epoch = channelEpoch
  const badge = byId('writing-count')
  try {
    const count = identity.key ? await rpc('hallo_stil_offen', channel) : 0
    if (channel !== kanal.id || epoch !== channelEpoch) return
    badge.textContent = String(count)
    badge.hidden = !count
    byId('nav-writing').setAttribute('aria-label', count ? 'Stil-Sammlung, ' + count + ' in Arbeit' : 'Stil-Sammlung')
  } catch { /* Opening the view provides the actionable read error. */ }
}

export async function pollWriting() {
  if (!active || !identity.key || shown.size >= 50 || byId('writing-dialog').open) return
  const list = byId('writing-cards')
  const editing = () => list.contains(document.activeElement) || list.querySelector('[data-edited], button:disabled')
    || [...shown.values()].some(sample => started.has(sample.id) && !sample.urteil)
  if (editing()) return
  const version = readVersion, channel = kanal.id
  try {
    const page = await rpc('hallo_stil_lesen',channel,{p_status:filter})
    if (version !== readVersion || editing() || JSON.stringify(page) === JSON.stringify([...shown.values()])) return
    shown.clear()
    for (const sample of page) shown.set(sample.id,sample)
    cursor = page.at(-1)?.id
    byId('writing-more').hidden = page.length < 50
    render()
  } catch { /* The current cards remain readable. The reload control reports connection errors. */ }
}

async function refreshWriting(more = false) {
  const version = ++readVersion, channel = kanal.id, status = byId('writing-status')
  if (!more) { shown.clear(); byId('writing-cards').replaceChildren(); cursor = null }
  byId('writing-more').hidden = true
  if (!identity.key) { status.textContent = 'Im Vorführzugang ist die Sammlung leer.'; return }
  status.textContent = 'Textstellen werden geladen …'
  try {
    const [page, stats] = await Promise.all([rpc('hallo_stil_lesen',channel,{ p_status: filter,p_vor_id: cursor }),
      rpc('hallo_stil_vergleichsbilanz',channel)])
    if (version !== readVersion || !active || channel !== kanal.id) return
    for (const sample of page) shown.set(sample.id,sample)
    cursor = page.at(-1)?.id
    byId('writing-more').hidden = page.length < 50
    byId('writing-stats').hidden = !stats.anzahl
    const verdicts = stats.anzahl === 1 ? 'Dein letztes Blindurteil' : 'Deine letzten ' + stats.anzahl + ' Blindurteile'
    byId('writing-stats').textContent = verdicts + ' · unverändert übernommen: Gegenlese ' +
      stats.gegenlese + ', Deutschlehrer ' + stats.api + ' · Sichtungszeit ' + stats.sekunden + ' s'
    render()
    refreshWritingCount()
  } catch (error) {
    if (version === readVersion) status.textContent = error.message
  }
}

export function setWritingView(isActive, changed) {
  if (changed || !isActive) started.clear()
  if (changed) {
    channelEpoch++
    filter = 'offen'
    sourceMessage = null
    byId('writing-count').hidden = true
    byId('writing-stats').hidden = true
    if (identity.key) refreshWritingCount()
  }
  active = isActive
  readVersion++
  byId('writing-view').classList.toggle('hidden', !active)
  byId('nav-writing').classList.toggle('active', active)
  byId('nav-writing').setAttribute('aria-pressed', String(active))
  byId('writing-new').disabled = !identity.key
  byId('writing-api-new').disabled = !identity.key
  byId('writing-reload').disabled = !identity.key
  if (active) {
    for (const tab of document.querySelectorAll('[data-writing-filter]')) tab.setAttribute('aria-pressed', String(filter === tab.dataset.writingFilter))
    refreshWriting()
  }
}

function updateSubmission(method) {
  byId('writing-method-note').hidden = method === 'gegenlese'
  byId('writing-submit').textContent = {
    gegenlese: 'Aufnehmen', api: 'Für API-Lauf vormerken', vergleich: 'Blindvergleich vormerken',
  }[method]
}

async function submitPassage(channel, args, method) {
  try {
    return await rpc('hallo_stil_erfassen', channel, { ...args, p_verfahren: method })
  } catch (error) {
    // Older Dev Talk installations already support both the project review and the blind comparison.
    if (error.code !== 'PGRST202' || method === 'api') throw error
    return rpc('hallo_stil_markieren', channel, { ...args, p_api: method === 'vergleich' })
  }
}

function newSample(message, excerpt, method = 'gegenlese') {
  if (!identity.key || (message && message.kanal !== kanal.id)) return
  sourceMessage = message
  const form = byId('writing-form'), fields = form.elements
  form.reset()
  fields.method.value = method
  updateSubmission(method)
  fields.source.readOnly = fields.version.readOnly = !!message
  if (message) {
    fields.source.value = fields.version.value = 'Nachricht #' + message.id
    fields.excerpt.value = excerpt || message.message
    fields.genre.value = 'Projektchat'
  }
  byId('writing-error').textContent = ''
  byId('writing-dialog').showModal()
}

export function initWriting({ openSource, openRound, openWriting }) {
  navigate = openSource
  startRound = openRound
  byId('writing-more').onclick = () => refreshWriting(true)
  byId('writing-reload').onclick = () => refreshWriting()
  byId('writing-new').onclick = () => newSample(null)
  byId('writing-api-new').onclick = () => newSample(null, '', 'api')
  byId('writing-form').elements.method.addEventListener('change', e => updateSubmission(e.target.value))
  for (const tab of document.querySelectorAll('[data-writing-filter]')) tab.onclick = () => {
    filter = tab.dataset.writingFilter
    setWritingView(true, false)
  }
  document.addEventListener('hallosaurus:passage', ({ detail }) => {
    if (!identity.key || detail.message.kanal !== kanal.id) return
    openWriting()
    newSample(detail.message, detail.excerpt)
  })
  byId('writing-form').addEventListener('submit', async event => {
    event.preventDefault()
    const form = event.currentTarget, fields = form.elements, channel = kanal.id, epoch = channelEpoch
    const submit = form.querySelector('[type=submit]')
    if (submit.disabled || !identity.key) return
    submit.disabled = true
    const dialog = byId('writing-dialog')
    try {
      const args = { p_original: fields.excerpt.value,p_zielgruppe: fields.audience.value,
        p_textart: fields.genre.value,p_quelle: fields.source.value,p_fassung: fields.version.value,
        p_nachricht: sourceMessage?.id ?? null }
      await submitPassage(channel, args, fields.method.value)
      if (epoch !== channelEpoch || !active || channel !== kanal.id) return
      dialog.close()
      filter = 'offen'
      setWritingView(true, false)
    } catch (error) {
      if (epoch === channelEpoch) byId('writing-error').textContent = error.code === 'PGRST202' && fields.method.value === 'api'
        ? 'Der gemeinsame Server braucht zuerst das Deutschlehrer-Update. Die Textstelle ist noch offen im Formular.' : error.message
    } finally { submit.disabled = false }
  })
}
