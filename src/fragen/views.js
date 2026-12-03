import { kanalDaten } from '../chat/kanaele.js'
import { PERSONEN, andere } from '../lib/personen.js'

const dateFormat = new Intl.DateTimeFormat('de-DE', { dateStyle: 'short', timeStyle: 'short' })

export function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

export function questionButton(text, className, onClick) {
  const button = element('button', className, text)
  button.type = 'button'
  button.addEventListener('click', onClick)
  return button
}

function message(error, fallback) {
  return ['P0001', '28000'].includes(error?.code) ? error.message : fallback
}

function time(value) {
  const node = element('time', null, dateFormat.format(new Date(value)))
  node.dateTime = value
  return node
}

function answerForm(question, draft, answer) {
  const form = element('form', 'questions-form')
  const options = element('fieldset', 'questions-options')
  const inputs = question.optionen.map((option, index) => {
    const label = element('label', 'questions-option')
    const input = element('input')
    input.type = question.mehrfach ? 'checkbox' : 'radio'
    input.name = 'question-option'
    input.value = option
    input.dataset.focus = 'option-' + index
    input.checked = draft.options.has(option)
    label.append(input, element('span', null, option))
    return { label, input }
  })
  const free = element('textarea', 'questions-text')
  free.rows = 2
  free.maxLength = 2000
  free.placeholder = 'Eigene Antwort oder Zusatz …'
  free.setAttribute('aria-label', 'Eigene Antwort oder Zusatz')
  free.dataset.focus = 'free'
  free.value = draft.text
  const send = element('button', 'questions-primary', 'Senden')
  send.type = 'submit'
  send.dataset.focus = 'send'
  const feedback = element('p', 'questions-feedback', draft.feedback)
  feedback.setAttribute('role', 'status')

  const clear = questionButton('Auswahl löschen', 'questions-link', () => {
    options.querySelectorAll('input').forEach(input => { input.checked = false })
    updateSelection()
    free.focus()
  })
  if (inputs.length) {
    options.append(element('legend', null, question.mehrfach ? 'Mehrfachauswahl' : 'Antwort auswählen'))
    options.append(...inputs.map(({ label }) => label), clear)
    options.addEventListener('change', updateSelection)
    form.append(options)
  }
  form.append(free, send, feedback)

  draft.renderAnswer = () => {
    clear.hidden = draft.options.size === 0
    clear.disabled = free.disabled = options.disabled = draft.busy
    send.disabled = !draft.options.size && !draft.text.trim()
    // Keep the focused action in the tab order while the request is pending.
    send.setAttribute('aria-disabled', String(Boolean(draft.busy)))
    feedback.textContent = draft.feedback
  }

  function updateSelection() {
    draft.options = new Set(inputs.filter(({ input }) => input.checked).map(({ input }) => input.value))
    draft.feedback = ''
    draft.renderAnswer()
  }

  free.addEventListener('input', () => {
    draft.text = free.value
    draft.feedback = ''
    draft.renderAnswer()
  })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (draft.busy || send.disabled) return
    draft.busy = true
    draft.feedback = ''
    draft.renderAnswer()
    try { await answer([...draft.options], draft.text.trim()) }
    catch (error) { draft.feedback = message(error, 'Antwort konnte nicht gespeichert werden. Bitte erneut versuchen.') }
    finally { draft.busy = false; draft.renderAnswer() }
  })
  draft.renderAnswer()
  return form
}

export function questionCard(question, { person, answer, dismiss, source, draft }) {
  const card = element('article', 'questions-card')
  card.tabIndex = -1
  card.dataset.question = question.id
  const header = element('header', 'questions-card-meta')
  const author = element('strong')
  if (question.von_art === 'claude') {
    const mark = element('span', null, '✦ ')
    mark.setAttribute('aria-hidden', 'true')
    author.append(mark)
  }
  author.append(question.von)
  const channel = element('span', 'questions-card-channel', kanalDaten(question.kanal).name)
  header.append(author, channel, time(question.erstellt_am))
  const labels = element('p', 'questions-card-meta', 'an ' + question.an)
  if (question.dringlichkeit === 'blockiert') labels.append(element('span', 'questions-blocked', 'Blockiert'))
  if (question.status === 'hinfaellig') labels.append(element('span', null, 'Hinfällig'))
  const title = element('h3', 'questions-text-content', question.frage)
  title.id = 'question-' + question.id
  card.setAttribute('aria-labelledby', title.id)
  card.append(header, labels, title)
  if (question.bezug_nachricht) {
    const link = questionButton('Zur Nachricht #' + question.bezug_nachricht, 'questions-link',
      () => source(question.bezug_nachricht))
    link.dataset.focus = 'source'
    card.append(link)
  }
  const answers = Object.entries(question.antworten)
  if (answers.length) {
    const list = element('dl', 'questions-answers')
    for (const [name, response] of answers) {
      const description = element('dd', 'questions-text-content', [...response.auswahl, response.text].filter(Boolean).join(' · '))
      list.append(element('dt', null, name + ' hat geantwortet'), description)
    }
    card.append(list)
  }
  if (question.status === 'offen' && question.an === 'beide' && answers.length === 1) {
    card.append(element('p', 'questions-card-meta', 'Wartet auf ' + (question.antworten[PERSONEN[0]] ? PERSONEN[1] : PERSONEN[0])))
  }
  if (question.status === 'offen' && [person, 'beide'].includes(question.an) && !question.antworten[person]) {
    card.append(answerForm(question, draft, answer))
  }
  if (question.darf_erledigen && question.status === 'offen') {
    const feedback = element('p', 'questions-feedback')
    feedback.setAttribute('role', 'status')
    const button = questionButton('Hinfällig', 'questions-link', async () => {
      if (draft.dismissing) return
      draft.dismissing = true
      draft.dismissFeedback = ''
      draft.renderDismiss()
      try { await dismiss() }
      catch (error) { draft.dismissFeedback = message(error, 'Frage konnte nicht zurückgezogen werden.') }
      finally { draft.dismissing = false; draft.renderDismiss() }
    })
    button.dataset.focus = 'dismiss'
    draft.renderDismiss = () => {
      button.setAttribute('aria-disabled', String(Boolean(draft.dismissing)))
      feedback.textContent = draft.dismissFeedback ?? ''
    }
    draft.renderDismiss()
    card.append(button, feedback)
  }
  return card
}

export function questionForm(parent, person, save) {
  parent.innerHTML = `
    <fieldset class="questions-create-fields">
      <label>Empfänger <select name="recipient"><option></option><option value="beide">beide</option></select></label>
      <label>Frage <textarea name="question" class="questions-text" rows="3" maxlength="2000" required></textarea></label>
      <fieldset class="questions-create-options">
        <legend>Antwortoptionen</legend>
        <div class="questions-option-fields"></div>
        <button type="button" class="questions-link" data-add>Antwortoption hinzufügen</button>
        <label data-multi hidden><input type="checkbox" name="multi"> Mehrfachwahl</label>
      </fieldset>
      <label><input type="checkbox" name="blocked"> Blockiert</label>
    </fieldset>
    <button class="questions-primary" type="submit">Frage senden</button>
    <p class="questions-feedback" role="status"></p>`
  const { question, multi, blocked, recipient } = parent.elements
  const fields = parent.querySelector('.questions-create-fields')
  const list = parent.querySelector('.questions-option-fields')
  const add = parent.querySelector('[data-add]')
  const multiLabel = parent.querySelector('[data-multi]')
  const feedback = parent.querySelector('[role=status]')
  const submit = parent.querySelector('[type=submit]')
  recipient.options[0].value = recipient.options[0].textContent = andere(person)
  let busy = false
  const attempts = new Map()

  function updateFields() {
    add.disabled = list.children.length >= 4
    multiLabel.hidden = list.children.length < 2
    if (multiLabel.hidden) multi.checked = false
    Array.from(list.children).forEach((row, i) => {
      row.firstElementChild.setAttribute('aria-label', 'Antwortoption ' + (i + 1))
      row.lastElementChild.setAttribute('aria-label', 'Antwortoption ' + (i + 1) + ' entfernen')
    })
  }

  add.addEventListener('click', () => {
    const row = element('div', 'questions-option-row')
    const input = element('input', 'questions-text')
    input.maxLength = 120
    const remove = questionButton('×', 'questions-icon', () => {
      row.remove()
      updateFields()
      add.focus()
    })
    row.append(input, remove)
    list.append(row)
    updateFields()
    input.focus()
  })
  parent.addEventListener('input', () => { feedback.textContent = '' })

  function setBusy(pending) {
    busy = fields.disabled = pending
    submit.setAttribute('aria-disabled', String(pending))
  }

  function reset() {
    parent.reset()
    list.replaceChildren()
    feedback.textContent = ''
    updateFields()
  }

  parent.addEventListener('submit', async event => {
    event.preventDefault()
    if (busy) return
    const questionText = question.value.trim()
    const options = Array.from(list.querySelectorAll('input'), input => input.value.trim()).filter(Boolean)
    if (!questionText) { feedback.textContent = 'Bitte eine Frage eingeben.'; question.focus(); return }
    if (options.length === 1 || new Set(options).size !== options.length) {
      feedback.textContent = 'Bitte keine oder zwei bis vier verschiedene Antwortoptionen angeben.'
      return
    }
    const data = {
      p_an: recipient.value,
      p_frage: questionText,
      p_optionen: options,
      p_mehrfach: multi.checked && options.length >= 2,
      p_dringlichkeit: blocked.checked ? 'blockiert' : 'normal',
    }
    const serialized = JSON.stringify(data)
    const nonce = attempts.get(serialized) ?? crypto.randomUUID()
    attempts.set(serialized, nonce)
    setBusy(true)
    feedback.textContent = ''
    try {
      await save({ ...data, p_vorgang: nonce })
      attempts.delete(serialized)
      reset()
    } catch (error) {
      feedback.textContent = message(error, 'Frage konnte nicht bestätigt werden. Du kannst sie erneut senden.')
    } finally {
      setBusy(false)
    }
  })
  return { focus: () => question.focus() }
}
