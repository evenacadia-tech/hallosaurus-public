// Fragen-Ablage: open questions gathered at the edge of the chat, with prepared answers
// and free input.
// ctx = { db, schluessel: () => key, kanal: () => channel id, person, openSource }
// (docs/anrufe.md 7a, "Komfort-Anschlüsse").
import { KANAELE, kanalDaten } from '../chat/kanaele.js'
import { bindQuestionDrawer } from './drawer.js'
import { element, questionButton, questionCard, questionForm } from './views.js'

const pageSize = 40
const answerTabs = ['offen', 'beantwortet']
const noCounts = { offen: 0, anMich: 0 }

function openLabel(count) {
  return count === 1 ? '1 offene Frage' : `${count} offene Fragen`
}

function drawer() {
  const dialog = element('dialog', 'questions-drawer')
  dialog.id = 'fragen-dialog'
  dialog.setAttribute('aria-labelledby', 'fragen-title')
  dialog.innerHTML = `
    <header class="questions-heading">
      <h2 id="fragen-title">Fragen</h2>
      <button type="button" class="questions-link questions-compose-toggle">Neue Frage</button>
      <button type="button" class="questions-icon" aria-label="Fragen schließen" autofocus>×</button>
    </header>
    <div class="questions-tabs" role="tablist" aria-label="Fragenstatus">
      <button type="button" role="tab" id="fragen-offen" aria-selected="true" aria-controls="fragen-list-panel">Offen</button>
      <button type="button" role="tab" id="fragen-beantwortet" aria-selected="false" aria-controls="fragen-list-panel" tabindex="-1">Beantwortet</button>
    </div>
    <div class="questions-scroll">
      <section id="fragen-list-panel" role="tabpanel" aria-labelledby="fragen-offen" tabindex="0">
        <p class="questions-list-status" role="status"></p>
        <div class="questions-list"></div>
        <button type="button" class="questions-link questions-more" hidden>Weitere Fragen anzeigen</button>
      </section>
      <div class="questions-composers"></div>
    </div>`
  dialog.querySelector('button[autofocus]').addEventListener('click', () => dialog.close())
  return dialog
}

export function startFragen({ db, schluessel, kanal, person, openSource }) {
  if (!schluessel()) return
  const head = document.getElementById('komfort-kopf')
  const strip = document.getElementById('komfort-streifen')
  const input = document.getElementById('komfort-eingabe')
  const dialog = drawer()
  const title = dialog.querySelector('h2')
  const composeToggle = dialog.querySelector('.questions-compose-toggle')
  const tabs = dialog.querySelector('[role=tablist]')
  const tabButtons = [...tabs.querySelectorAll('[role=tab]')]
  const scroll = dialog.querySelector('.questions-scroll')
  const panel = dialog.querySelector('[role=tabpanel]')
  const status = panel.querySelector('[role=status]')
  const list = panel.querySelector('.questions-list')
  const more = panel.querySelector('.questions-more')
  const composers = dialog.querySelector('.questions-composers')
  const forms = new Map()
  const reads = new Map()
  const countByChannel = new Map()
  const drafts = new Map()
  const cards = new Map()
  let published = noCounts
  let view = 'offen'
  let returnView = 'offen'
  let pages = 1

  const openButton = questionButton('? 0', 'questions-head questions-icon', () => open('offen'))
  openButton.setAttribute('aria-label', 'Fragen öffnen')
  const stripButton = questionButton('', 'questions-strip', () => open('offen'))
  const createButton = questionButton('? Frage stellen', 'questions-icon questions-create-button', () => open('stellen'))
  createButton.setAttribute('aria-label', 'Frage stellen')
  createButton.title = 'Frage stellen'
  for (const [anchor, button] of [[head, openButton], [strip, stripButton], [input, createButton]]) {
    button.hidden = true
    button.setAttribute('aria-haspopup', 'dialog')
    button.setAttribute('aria-controls', dialog.id)
    anchor.append(button)
  }
  document.body.append(dialog)
  const drawerControls = bindQuestionDrawer(dialog, document.getElementById('kanaele'), document.querySelector('body > .main'), openSource)

  async function rpc(name, channel, args) {
    const key = schluessel()
    if (!key) throw new Error('Missing personal key')
    const { data, error } = await db.rpc(name, { p_schluessel: key, p_kanal: channel, ...args })
    if (error) throw error
    return data
  }

  function showButton(button, visible) {
    button.hidden = !visible
    const anchor = button.parentElement
    if (visible) anchor.hidden = false
    else if (anchor.childElementCount === 1) anchor.hidden = true
  }

  function showCounts() {
    const { offen, anMich } = countByChannel.get(kanal()) ?? noCounts
    const label = openLabel(offen)
    openButton.textContent = '? ' + offen
    openButton.setAttribute('aria-label', 'Fragen öffnen, ' + label)
    openButton.classList.toggle('questions-needs-answer', anMich > 0)
    stripButton.textContent = label + ' · Öffnen'
    tabButtons[0].textContent = offen ? `Offen (${offen})` : 'Offen'
    showButton(openButton, countByChannel.has(kanal()))
    showButton(stripButton, offen > 0)
    showButton(createButton, countByChannel.has(kanal()))

    const total = { offen: 0, anMich: 0 }
    for (const values of countByChannel.values()) {
      total.offen += values.offen
      total.anMich += values.anMich
    }
    if (total.offen !== published.offen || total.anMich !== published.anMich) {
      published = total
      window.dispatchEvent(new CustomEvent('hallosaurus-fragen', { detail: total }))
    }
  }

  async function readChannel(channel, selectedView, maxPages) {
    if (!maxPages) return rpc('hallo_fragen_lesen', channel, { p_anzahl: 1 })
    let result = null
    let cursor = null
    for (let page = 0; page < maxPages; page++) {
      const next = await rpc('hallo_fragen_lesen', channel, {
        p_ansicht: selectedView, p_anzahl: pageSize, p_vor_id: cursor,
      })
      if (!Array.isArray(next?.fragen)) return null
      if (result === null) result = next
      else {
        result.fragen.push(...next.fragen)
        result.mehr = next.mehr
      }
      if (!next.mehr || !next.fragen.length) break
      cursor = next.fragen.at(-1).id
    }
    return result
  }

  async function refreshChannel(channel) {
    if (!schluessel()) return
    const seq = (reads.get(channel) ?? 0) + 1
    reads.set(channel, seq)
    const selectedView = view
    const showList = channel === kanal() && dialog.open && view !== 'stellen'
    let active
    let unavailable
    try {
      active = await readChannel(channel, selectedView, showList ? pages : 0)
      unavailable = !Array.isArray(active?.fragen)
    } catch (error) {
      unavailable = error?.code === 'PGRST202'
    }
    if (seq !== reads.get(channel)) return

    if (unavailable) countByChannel.delete(channel)
    else if (active) {
      const { offen, anMich } = active
      countByChannel.set(channel, { offen, anMich })
    }

    showCounts()
    if (!showList || !dialog.open || channel !== kanal() || view !== selectedView) return
    more.disabled = false
    if (active && !unavailable) {
      showQuestions(active.fragen)
      status.textContent = active.fragen.length ? '' : selectedView === 'offen' ? 'Keine offenen Fragen.' : 'Keine beantworteten Fragen.'
      more.hidden = !active.mehr
    } else {
      status.textContent = 'Fragen konnten nicht geladen werden.'
    }
  }

  function refresh() {
    const current = kanal()
    for (const { id } of KANAELE) {
      if (id !== current) void refreshChannel(id)
    }
    return refreshChannel(current)
  }

  function makeCard(question) {
    const { id, kanal: channel } = question
    const draft = drafts.get(id) ?? { options: new Set(), text: '', feedback: '' }
    if (question.status === 'offen' && !question.antworten[person]) drafts.set(id, draft)
    else drafts.delete(id)
    return questionCard(question, {
      person,
      draft,
      async answer(options, text) {
        await rpc('hallo_frage_beantworten', channel, { p_id: id, p_auswahl: options, p_text: text })
        drafts.delete(id)
        await refresh()
      },
      async dismiss() {
        await rpc('hallo_frage_erledigen', channel, { p_id: id })
        drafts.delete(id)
        await refresh()
      },
      source(sourceId) {
        if (channel !== kanal()) return
        if (!drawerControls.jumpToMessage(sourceId)) status.textContent = 'Nach dem Anruf noch einmal „Zur Nachricht“ wählen.'
      },
    })
  }

  function showQuestions(questions) {
    // Keep unchanged cards in the DOM so polling does not interrupt keyboard input.
    const focused = document.activeElement
    const focusedCard = focused?.closest('[data-question]')
    const focusedIndex = focusedCard ? Array.from(list.children).indexOf(focusedCard) : -1
    let position = list.firstElementChild
    const seen = new Set()
    for (const question of questions) {
      const { id } = question
      const snapshot = JSON.stringify(question)
      let entry = cards.get(id)
      if (entry?.snapshot !== snapshot) {
        const node = makeCard(question)
        if (entry?.node === position) position = node
        entry?.node.replaceWith(node)
        entry = { node, snapshot }
        cards.set(id, entry)
      }
      if (entry.node === position) position = position.nextElementSibling
      else list.insertBefore(entry.node, position)
      seen.add(id)
    }
    for (const [id, entry] of cards) {
      if (!seen.has(id)) {
        entry.node.remove()
        cards.delete(id)
      }
    }
    if (focusedCard && !focused.isConnected) {
      const replacement = cards.get(Number(focusedCard.dataset.question))?.node
      const control = replacement && [...replacement.querySelectorAll('[data-focus]')]
        .find(node => node.dataset.focus === focused.dataset.focus && !node.disabled)
      const adjacent = list.children[Math.min(focusedIndex, list.children.length - 1)]
      const target = control || replacement || adjacent || tabButtons[answerTabs.indexOf(view)]
      target?.focus({ preventScroll: true })
      if (control instanceof HTMLTextAreaElement && focused instanceof HTMLTextAreaElement) {
        control.setSelectionRange(focused.selectionStart, focused.selectionEnd)
      }
    }
  }

  function selectView(next) {
    view = next
    pages = 1
    const writing = next === 'stellen'
    tabs.hidden = panel.hidden = writing
    for (const [channel, { node }] of forms) node.hidden = !writing || channel !== kanal()
    tabButtons.forEach((button, index) => {
      const selected = answerTabs[index] === next
      button.setAttribute('aria-selected', String(selected))
      button.tabIndex = selected ? 0 : -1
      if (selected) panel.setAttribute('aria-labelledby', button.id)
    })
    title.textContent = (writing ? 'Neue Frage · ' : 'Fragen · ') + kanalDaten(kanal()).name
    composeToggle.textContent = writing ? 'Zurück' : 'Neue Frage'
    scroll.scrollTop = 0
    cards.clear()
    list.replaceChildren()
    more.hidden = true
    status.textContent = 'Fragen werden geladen …'
  }

  for (const { id } of KANAELE) {
    const node = element('form', 'questions-form questions-create')
    node.hidden = true
    node.setAttribute('aria-label', 'Frage stellen')
    composers.append(node)
    const form = questionForm(node, person, async args => {
      await rpc('hallo_frage_stellen', id, args)
      if (kanal() === id && dialog.open && view === 'stellen') {
        selectView('offen')
        tabButtons[0].focus()
      }
      void refresh()
    })
    forms.set(id, { node, ...form })
  }

  function open(next) {
    if (next === 'stellen') returnView = dialog.open && view !== 'stellen' ? view : 'offen'
    selectView(next)
    if (!dialog.open && !drawerControls.show()) return
    if (next === 'stellen') forms.get(kanal()).focus()
    void refreshChannel(kanal())
  }

  composeToggle.addEventListener('click', () => open(view === 'stellen' ? returnView : 'stellen'))
  tabButtons.forEach((button, index) => {
    button.addEventListener('click', () => open(answerTabs[index]))
  })
  tabs.addEventListener('keydown', event => {
    const index = tabButtons.indexOf(event.target)
    if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index
    tabButtons[next].focus()
    open(answerTabs[next])
  })
  more.addEventListener('click', () => {
    pages++
    more.disabled = true
    void refreshChannel(kanal())
  })
  window.addEventListener('hallosaurus-kanal', () => {
    dialog.close()
    showCounts()
    void refresh()
  })
  db.channel('hallosaurus-fragen')
    .on('broadcast', { event: 'neu' }, () => { void refresh() })
    .subscribe(state => { if (state === 'SUBSCRIBED') void refresh() })
  setInterval(refresh, 30000)
  return refresh()
}
