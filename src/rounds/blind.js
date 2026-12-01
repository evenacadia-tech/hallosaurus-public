import { kanal } from '../chat/kanaele.js'
import { PERSONEN, claudeVon, genitiv } from '../lib/personen.js'
import { byId, button, counted, element, readRows, rpc, showError } from '../lib/workspace.js'

let revision = 0
let clock = null

function duration(seconds) {
  const n = Math.max(0, Math.ceil(seconds))
  return n < 60 ? counted(n, 'Sekunde', 'Sekunden') : Math.floor(n / 60) + ' Min. ' + (n % 60) + ' Sek.'
}

function screen(title) {
  clearInterval(clock)
  revision++
  const dialog = byId('round-blind')
  if (!dialog.open) dialog.showModal()
  byId('round-blind-title').textContent = title
  byId('round-blind-status').textContent = ''
  dialog.scrollTop = 0
  return byId('round-blind-content')
}

async function request(action, display, trigger) {
  const seq = ++revision, channel = kanal.id
  if (trigger) trigger.disabled = true
  byId('round-blind-status').textContent = ''
  try {
    const data = await action(channel)
    if (seq === revision && channel === kanal.id && byId('round-blind').open) display(data)
  } catch (error) {
    if (seq === revision && channel === kanal.id) showError('round-blind-status', error)
  } finally { if (trigger) trigger.disabled = false }
}

function listProbes() {
  const host = screen('Blindproben')
  host.replaceChildren(element('p', 'Blindproben werden geladen …'))
  request(channel => Promise.all([readRows('hallo_blindproben', channel), readRows('hallo_blindproben_runden', channel)]), ([rows, ready]) => {
    host.replaceChildren(...rows.map(row => button(row.aufgabe + (row.bereit ? '' : ' · Solo-Versuch läuft'), () => readProbe(row.id), 'workspace-card')))
    if (ready.length) {
      host.append(element('h3', 'Neue Blindprobe aus einer Lösungsrunde'),
        ...ready.map(round => button(round.aufgabe, () => prepareBlindTrial(round), 'workspace-card')))
    } else if (!rows.length) host.append(element('p', 'Noch keine Blindprobe. Eine abgeschlossene Lösungsrunde mit einer Empfehlung kann hier zur Vergleichsaufgabe werden.'))
  })
}

function readProbe(id) {
  return request(channel => rpc('hallo_blindprobe_lesen', channel, { p_probe: id }), renderProbe)
}

function startAttempt(roundId, participant, trigger) {
  return request(channel => rpc('hallo_blindprobe_starten', channel, { p_denkrunde: roundId, p_solo_fuer: participant }), renderProbe, trigger)
}

export function prepareBlindTrial(round) {
  const host = screen('Solo und Duo vergleichen')
  const seconds = Math.max(1, Math.ceil((Date.parse(round.bis || round.beendet_am) - Date.parse(round.created_at)) / 1000))
  const participant = selectField('Wer bekommt den Solo-Auftrag?', PERSONEN.map(p => [claudeVon(p), genitiv(p) + ' Claude']))
  participant.select.value = claudeVon(PERSONEN[1])
  host.replaceChildren(element('strong', round.aufgabe),
    element('p', 'Eine frische Sitzung erhält dieselbe Fallfrage, beide Notizen und die Kriterien. Ihre Antwort wird direkt zur Blindprobe abgegeben.'),
    element('p', 'Zeitfenster für die Solo-Antwort einschließlich Eintragen: ' + duration(seconds) +
      (round.bis ? ' (ursprüngliche Frist der Runde).' : ' (gemessene Dauer der Runde).')),
    participant.label,
    button('Solo-Auftrag öffnen und Zeit starten', e => {
      if (participant.select.reportValidity()) startAttempt(round.id, participant.select.value, e.currentTarget)
    }, 'primary'))
}

function soloAttempt(probe, host) {
  const packet = [
    probe.anweisung, probe.aufgabe,
    probe.kriterien, ...probe.quellen.filter(Boolean).map((text, i) => 'Fallnotiz ' + (i + 1) + '\n' + text),
    'Zeitfenster: ' + duration(probe.budget_sek),
  ].join('\n\n')
  const form = element('form')
  const prompt = element('textarea')
  prompt.value = packet
  prompt.readOnly = true
  prompt.rows = 6
  const promptLabel = element('label', 'Auftrag für die frische Sitzung')
  promptLabel.append(prompt)
  const copy = button('Auftrag kopieren', async () => {
    try {
      await navigator.clipboard.writeText(packet)
      if (prompt.isConnected) byId('round-blind-status').textContent = 'Auftrag kopiert.'
    } catch {
      if (prompt.isConnected) { prompt.focus(); prompt.select(); byId('round-blind-status').textContent = 'Der Auftrag ist zum Kopieren markiert.' }
    }
  })
  const counter = element('p')
  const restart = button('Mit einer frischen Sitzung neu beginnen', e => startAttempt(probe.runde, probe.solo_fuer, e.currentTarget))
  const update = () => {
    const left = (Date.parse(probe.ende) - Date.now()) / 1000
    counter.textContent = left > 0 ? 'Verbleibende Zeit · ' + duration(left) : 'Das Zeitfenster ist abgelaufen.'
    restart.hidden = left > 0
  }
  update()
  clock = setInterval(update, 1000)
  const answerLabel = element('label', 'Antwort der einzelnen Sitzung')
  const answer = element('textarea')
  answer.rows = 4
  answer.maxLength = 20000
  answer.required = true
  answerLabel.append(answer)
  const submit = element('button', 'Für die Blindprobe abgeben', 'primary')
  submit.type = 'submit'
  form.append(answerLabel, submit)
  form.addEventListener('submit', e => {
    e.preventDefault()
    if (submit.disabled) return
    request(channel => rpc('hallo_blindprobe_abgeben', channel, { p_probe: probe.id, p_antwort: answer.value.trim() }), renderProbe, submit)
  })
  const manual = element('details', null, 'round-box')
  manual.append(element('summary', 'Solo-Auftrag von Hand weitergeben'),
    element('p', 'Wenn du die Solo-Antwort selbst einträgst, kennst du ihren Wortlaut vor der Bewertung.'), promptLabel, copy, form)
  host.append(element('p', 'Gib ' + probe.solo_fuer + ' den Auftrag „blindprobe_durchfuehren mit Probe ' + probe.id +
    '“. Das Werkzeug startet eine frische Sitzung und gibt ihre Antwort direkt ab. Eine bereits unabhängig gestartete Sitzung kann mit blindprobe_solo lesen und abgeben.'),
    counter, restart, button('Abgabe prüfen', () => readProbe(probe.id)), manual)
}

function selectField(labelText, choices) {
  const label = element('label', labelText), select = element('select')
  select.required = true
  const options = [['', 'Bitte wählen'], ...choices]
  for (const [value, name] of options) {
    const option = element('option', name)
    option.value = value
    select.append(option)
  }
  label.append(select)
  return { label, select }
}

function votingForm(probe) {
  const form = element('form'), fields = {}
  for (const letter of ['a','b']) {
    const group = element('fieldset'), yesNo = [['ja','Ja'],['nein','Nein']]
    group.append(element('legend', 'Antwort ' + letter.toUpperCase()), element('p', probe[letter], 'round-answer'))
    for (const [key, text] of [['fakten','Trifft sie die Fakten?'], ['sprechbar','Eignet sie sich fürs Telefon?']]) {
      const field = selectField(text, yesNo)
      group.append(field.label)
      fields['p_' + letter + '_' + key] = field.select
    }
    form.append(group)
  }
  const pick = selectField('Welche Antwort würdest du verwenden?', [['A','Antwort A'],['B','Antwort B'],['Gleichstand','Gleichstand']])
  const label = element('label', 'Hinweis (optional)'), note = element('textarea')
  note.rows = 2; note.maxLength = 2000; label.append(note)
  const submit = element('button', 'Urteil abgeben', 'primary')
  submit.type = 'submit'
  form.append(pick.label, label, submit)
  form.addEventListener('submit', e => {
    e.preventDefault()
    if (submit.disabled) return
    const args = { p_probe: probe.id, p_wahl: pick.select.value, p_hinweis: note.value }
    for (const [key, field] of Object.entries(fields)) args[key] = field.value === 'ja'
    request(channel => rpc('hallo_blindprobe_werten', channel, args), renderProbe, submit)
  })
  return form
}

function renderProbe(probe) {
  const host = screen('Blindprobe #' + probe.id)
  host.replaceChildren(button('← Alle Blindproben', listProbes), element('h3', probe.aufgabe),
    element('p', probe.kriterien, 'round-answer'))
  if (!probe.a) { soloAttempt(probe, host); return }
  if (!probe.bewertet) { host.append(votingForm(probe)); return }
  for (const letter of ['A','B']) {
    const owner = probe.solo_ist ? ' · ' + (letter === probe.solo_ist ? 'Solo' : 'Duo') : ''
    const card = element('section', null, 'workspace-card')
    card.append(element('h3', 'Antwort ' + letter + owner), element('p', probe[letter.toLowerCase()], 'round-answer'))
    host.append(card)
  }
  if (!probe.urteile) {
    host.append(element('p', 'Dein Urteil ist gespeichert. Nach dem zweiten Urteil erscheinen Urheber, Zeiten und beide Bewertungen.'),
      button('Stand aktualisieren', () => readProbe(probe.id)))
    return
  }
  host.append(element('p', 'Solo · ' + duration(probe.solo_sek) + '   |   Duo · ' + duration(probe.duo_sek)))
  for (const vote of probe.urteile) {
    const card = element('article', null, 'workspace-card')
    card.append(element('h3', vote.mensch + ' · ' + vote.wahl))
    for (const source of ['solo','duo']) {
      card.append(element('p', (source === 'solo' ? 'Solo' : 'Duo') + ' · ' +
        (vote[source + '_fakten'] ? 'Fakten getroffen' : 'Fakten verfehlt') + ' · ' +
        (vote[source + '_sprechbar'] ? 'am Telefon geeignet' : 'am Telefon ungeeignet')))
    }
    if (vote.hinweis) card.append(element('p', vote.hinweis))
    host.append(card)
  }
}

export function initBlindTrials() {
  byId('round-blind-list').addEventListener('click', listProbes)
  byId('round-blind').addEventListener('close', () => {
    revision++; clearInterval(clock)
    byId('round-blind-content').replaceChildren()
  })
}
