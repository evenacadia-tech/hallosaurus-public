import { dateTime } from '../lib/workspace.js'
import { actions, button, copy, element, input, onSubmit, people, select, submit } from './ui.js'

const sourceNames = { message: 'Nachricht', vault: 'Tresoreintrag', round: 'Denkrunde' }
const sourceLabel = ref => sourceNames[ref.kind] + ' #' + ref.id

function showMaterial(source) {
  const card = element('article', null, 'work-card')
  card.append(element('strong', sourceLabel(source) + ' · ' + source.titel),
    element('p', dateTime(source.zeit) + (source.status ? ' · ' + source.status : ''), 'work-meta'),
    element('p', source.text, 'work-copy'))
  if (source.anhang) {
    try {
      const url = new URL(source.anhang)
      if (['https:', 'http:'].includes(url.protocol)) {
        const link = element('a', 'Zugehörigen Anhang öffnen')
        link.href = url.href
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        card.append(link)
      }
    } catch { /* Historical material can contain an invalid attachment address. */ }
  }
  return card
}

function handoffCard(handoff) {
  const card = element('article', null, 'work-card')
  card.append(element('p', 'Fassung ' + handoff.revision + ' · ' + handoff.autor + ' · ' + dateTime(handoff.erstellt_am), 'work-meta'),
    copy('Stand', handoff.stand), copy('Offen', handoff.offen || 'Keine offene Frage eingetragen.'),
    copy('Nächster Schritt · ' + handoff.zustaendig, handoff.naechster_schritt))
  return card
}

function originalSources(view, handoff) {
  const group = element('div', null, 'work-group')
  if (!handoff.belege.length) {
    group.append(element('p', 'Kein Beleg.', 'work-missing'))
    return group
  }
  const choices = actions()
  const preview = element('div')
  let latest = 0
  for (const ref of handoff.belege) {
    const choice = button(sourceLabel(ref), () => view.run(async () => {
      const request = ++latest
      const source = await view.call('hallo_arbeit_beleg_lesen', { p_beleg: ref })
      if (request === latest) preview.replaceChildren(showMaterial(source))
    }, choice))
    choices.append(choice)
  }
  group.append(element('strong', 'Originalbelege'), choices, preview)
  return group
}

export function handoffPage(page, revision = null) {
  const view = page('handoff', revision ? 'Übergabe · Fassung ' + revision : 'Übergabe')
  async function load() {
    const handoff = await view.call('hallo_uebergabe_lesen', { p_revision: revision })
    if (!handoff) {
      view.body.replaceChildren(element('p', 'Noch kein Arbeitsstand.', 'work-empty'),
        actions(button('Erste Übergabe schreiben', () => editHandoff(page, null), 'primary')))
    } else {
      const controls = actions()
      if (revision == null) controls.append(button('Übergabe bearbeiten', () => editHandoff(page, handoff), 'primary'))
      else controls.append(button('Aktuelle Fassung', () => handoffPage(page)))
      if (handoff.revision > 1) controls.append(button('Vorherige Fassung', () => handoffPage(page, handoff.revision - 1)))
      controls.append(button('Leseprobe stellen', () => newProbePage(page, handoff)))
      view.body.replaceChildren(handoffCard(handoff), originalSources(view, handoff), controls)
    }
    if (revision == null) {
      const probes = element('section', null, 'work-group')
      view.body.append(probes)
      showProbeList(page, view, probes)
    }
  }
  const retry = button('Übergabe laden', () => view.run(load, retry))
  view.body.append(retry)
  view.run(load)
}

function sourcePicker(view, selected) {
  const group = element('div', null, 'work-group')
  const chosen = element('div', null, 'work-group')
  const details = element('details', null, 'work-more')
  const picker = element('div', null, 'work-group')
  const kind = select('Belegart', 'sourceKind', [['message','Chat- oder Fadenbeitrag'],['vault','Angenommener Beschluss'],['round','Aufgabe einer Denkrunde']])
  const query = input('Name, Nummer oder Text', 'sourceSearch', { max: 200, required: false })
  const results = element('div', null, 'work-group')
  const more = button('Weitere Treffer', () => view.run(() => search(false), more))
  more.hidden = true
  let cursor = null
  let generation = 0
  function selectedList() {
    chosen.replaceChildren()
    for (const ref of selected) {
      const row = actions(element('span', sourceLabel(ref)),
        button('Entfernen', () => { selected.splice(selected.indexOf(ref), 1); selectedList() }))
      row.lastElementChild.setAttribute('aria-label', sourceLabel(ref) + ' entfernen')
      chosen.append(row)
    }
    if (!selected.length) chosen.append(element('p', 'Noch kein Beleg ausgewählt.', 'work-missing'))
  }
  async function search(reset) {
    const version = ++generation
    const selectedKind = kind.lastElementChild.value
    const rows = await view.call('hallo_arbeit_belege', {
      p_art: selectedKind, p_suche: query.lastElementChild.value.trim(), p_vor_id: reset ? null : cursor,
    })
    if (version !== generation) return
    if (reset) results.replaceChildren()
    for (const row of rows) {
      const ref = { kind: selectedKind, id: row.id }
      const control = button('', () => {
        if (selected.some(item => item.kind === ref.kind && item.id === ref.id)) {
          view.feedback.textContent = 'Dieser Beleg ist bereits ausgewählt.'
          return
        }
        if (selected.length >= 12) {
          view.feedback.textContent = 'Höchstens zwölf Belege.'
          return
        }
        selected.push(ref)
        selectedList()
        view.feedback.textContent = sourceLabel(ref) + ' hinzugefügt.'
      }, 'work-item')
      control.append(element('strong', sourceLabel(ref) + ' · ' + row.titel), element('span', row.auszug))
      results.append(control)
    }
    cursor = rows.at(-1)?.id
    more.hidden = rows.length < 30
    if (!results.childElementCount) results.append(element('p', 'Keine teilbaren Belege gefunden.', 'work-missing'))
  }
  const find = button('Belege suchen', () => view.run(() => search(true), find))
  function clearResults() {
    generation++
    cursor = null
    results.replaceChildren()
    more.hidden = true
  }
  kind.addEventListener('change', clearResults)
  query.addEventListener('input', clearResults)
  query.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); find.click() }
  })
  selectedList()
  picker.append(kind, query, actions(find), results, actions(more))
  details.append(element('summary', 'Beleg aus dem Kanal auswählen'), picker)
  group.append(element('strong', 'Belege'), chosen, details)
  return group
}

function editHandoff(page, base) {
  const view = page('handoff', base ? 'Übergabe bearbeiten' : 'Erste Übergabe')
  const form = element('form', null, 'work-form')
  const conflict = element('div', null, 'work-group work-contrast')
  let revision = base?.revision || 0
  const refs = [...(base?.belege || [])]
  const submitButton = submit('Übergabe speichern')
  form.append(input('Stand', 'stand', { value: base?.stand, multiline: true, max: 8000 }),
    sourcePicker(view, refs),
    input('Offene Frage', 'offen', { value: base?.offen, multiline: true, required: false }),
    input('Nächster Schritt', 'next', { value: base?.naechster_schritt, multiline: true }),
    select('Zuständig', 'person', people.map(person => [person,person]), base?.zustaendig || view.name),
    conflict, actions(submitButton, button('Abbrechen', () => handoffPage(page))))
  onSubmit(view, form, async ({ stand, offen, next, person }) => {
    await view.call('hallo_uebergabe_speichern', {
      p_revision: revision, p_stand: stand, p_belege: refs, p_offen: offen, p_naechster_schritt: next, p_zustaendig: person,
    })
    handoffPage(page)
  }, async error => {
    if (error?.code !== '40001') return false
    const latest = await view.call('hallo_uebergabe_lesen')
    if (!latest) return false
    const compare = button('Mit Fassung ' + latest.revision + ' abgeglichen', () => {
      revision = latest.revision
      conflict.replaceChildren(element('p', 'Der Entwurf bezieht sich jetzt auf Fassung ' + revision + '.', 'work-copy'))
      view.feedback.textContent = ''
      submitButton.hidden = false
    })
    submitButton.hidden = true
    conflict.replaceChildren(element('strong', 'Zwischenzeitlich gespeicherte Fassung'), handoffCard(latest),
      originalSources(view, latest), element('p', 'Dein Entwurf bleibt in den Feldern.', 'work-copy'), compare)
    view.feedback.textContent = 'Inzwischen geändert. Beide Fassungen zum Abgleich.'
    compare.focus()
    return true
  })
  view.body.append(form)
}

function showProbeList(page, view, group) {
  const list = element('div', null, 'work-group')
  const more = button('Ältere Leseproben', () => view.run(() => load(false), more))
  const refresh = button('Aktualisieren', () => view.run(() => load(true), refresh))
  let cursor = null
  async function load(reset) {
    const rows = await view.call('hallo_leseproben', { p_vor_id: reset ? null : cursor })
    if (reset) list.replaceChildren()
    for (const probe of rows) {
      const item = button('', () => probePage(page, probe.id), 'work-item')
      item.append(element('strong', 'Fassung ' + probe.revision + ' · ' + probe.autor + ' → ' + probe.empfaenger),
        element('span', probe.beantwortet_am ? 'Beantwortet am ' + dateTime(probe.beantwortet_am) : 'Antwort steht aus', 'work-meta'))
      list.append(item)
    }
    if (!list.childElementCount) list.append(element('p', 'Noch keine Leseproben.', 'work-missing'))
    cursor = rows.at(-1)?.id
    more.hidden = rows.length < 50
  }
  more.hidden = true
  group.append(actions(element('h2', 'Meine Leseproben'), refresh), list, actions(more))
  view.run(() => load(true))
}

function newProbePage(page, handoff) {
  const view = page('handoff', 'Leseprobe stellen')
  const form = element('form', null, 'work-form')
  const recipients = people.filter(person => person !== view.name)
  const operation = crypto.randomUUID()
  form.append(handoffCard(handoff),
    select('Wer liest?', 'person', recipients.map(person => [person,person]), recipients.at(-1)),
    input('Erwarteter Einstieg', 'expected', { max: 2000, multiline: true }),
    element('p', 'Sichtbar erst nach der Antwort.', 'work-metadata'),
    actions(submit('Leseprobe stellen'), button('Abbrechen', () => handoffPage(page))))
  onSubmit(view, form, async ({ person, expected }) => {
    const probe = await view.call('hallo_leseprobe_starten', {
      p_revision: handoff.revision, p_empfaenger: person, p_erwartet: expected, p_vorgang: operation,
    })
    probePage(page, probe.id, probe)
  })
  view.body.append(form)
}

function probePage(page, id, initial) {
  const view = page('handoff', 'Leseprobe #' + id)
  function draw(probe) {
    const nodes = [actions(button('Alle Leseproben', () => handoffPage(page))),
      element('p', probe.autor + ' → ' + probe.empfaenger, 'work-meta'), handoffCard(probe.uebergabe)]
    if (probe.quellen.length) nodes.push(element('h2', 'Mitgegebene Belege'), ...probe.quellen.map(showMaterial))
    if (probe.erwartet != null) nodes.push(copy('Vorher festgehaltener Einstieg', probe.erwartet))
    if (probe.beantwortet_am) {
      nodes.push(copy('Einstieg des Lesers', probe.einstieg), copy('Offene Frage des Lesers', probe.frage))
    } else if (view.name === probe.empfaenger) {
      const form = element('form', null, 'work-form')
      form.append(input('Dein Einstieg', 'einstieg', { max: 2000, multiline: true }),
        input('Deine Frage', 'frage', { max: 2000, multiline: true }), actions(submit('Antwort festhalten')))
      onSubmit(view, form, async ({ einstieg, frage }) => draw(await view.call('hallo_leseprobe_antworten', {
        p_id: id, p_einstieg: einstieg, p_frage: frage,
      })))
      nodes.push(form)
    } else {
      const refresh = button('Antwort prüfen', () => view.run(load, refresh))
      nodes.push(actions(element('p', 'Wartet auf ' + probe.empfaenger + '.', 'work-copy'), refresh))
    }
    view.body.replaceChildren(...nodes)
  }
  async function load() { draw(await view.call('hallo_leseprobe_lesen', { p_id: id })) }
  if (initial) draw(initial)
  else view.run(load)
}
