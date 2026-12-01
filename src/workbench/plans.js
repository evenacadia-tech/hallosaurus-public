import { dateTime } from '../lib/workspace.js'
import { PERSONEN } from '../lib/personen.js'
import { actions, button, copy, detailList, element, input, onSubmit, select, submit } from './ui.js'

const planStates = {
  aufteilung: 'Aufteilung durch die Claudes', planfreigabe: 'Wartet auf Planfreigabe',
  aktiv: 'In Arbeit', stopp_angefordert: 'Stopp angefordert', gestoppt: 'Gestoppt',
  verworfen: 'Verworfen', fertig: 'Abgeschlossen',
}
const partStates = {
  offen: 'Noch nicht übernommen', arbeit: 'In Arbeit', test_laeuft: 'Tests laufen', test_fehler: 'Test fehlgeschlagen',
  pushfreigabe: 'Wartet auf Push-Freigabe', getestet: 'Getestet und freigegeben',
  push_laeuft: 'Push läuft', gepusht: 'Push bestätigt', push_fehler: 'Push prüfen', fertig: 'Teil abgeschlossen',
}

export function plansPage(page) {
  const view = page('plans', 'Partnerarbeit')
  const list = element('div', null, 'work-group')
  const more = button('Ältere Pläne', () => view.run(() => load(false), more))
  let cursor = null
  async function load(restart) {
    const rows = await view.call('hallo_arbeit_liste', { p_vor_id: restart ? null : cursor })
    if (restart) list.replaceChildren()
    rows.forEach(row => {
      const item = button('', () => planPage(page, row.id), 'work-item')
      item.append(element('strong', row.titel), element('span', '#' + row.id + ' · ' + planStates[row.status], 'work-meta'))
      list.append(item)
    })
    if (!list.childElementCount) list.append(element('p', 'Noch kein Plan.', 'work-empty'))
    cursor = rows.at(-1)?.id
    more.hidden = rows.length < 50
  }
  more.hidden = true
  const retry = button('Aktualisieren', () => view.run(() => load(true), retry))
  view.body.append(actions(button('Plan einstellen', () => newPlanPage(page), 'primary'), retry), list, actions(more))
  view.run(() => load(true))
}

function newPlanPage(page) {
  const view = page('plans', 'Plan einstellen')
  const form = element('form', null, 'work-form')
  const fileInput = element('input', null, 'work-file')
  fileInput.type = 'file'
  fileInput.accept = '.md,.txt,.markdown,text/plain,text/markdown'
  const fileLabel = element('label', null, 'work-input')
  fileLabel.append(element('span', 'Plan aus Datei'), fileInput)
  fileInput.addEventListener('change', () => view.run(async () => {
    const file = fileInput.files[0]
    if (!file) return
    if (file.size > 80000) throw new Error('Für den Plan sind bis zu 20.000 Zeichen möglich.')
    const content = await file.text()
    if (!view.current()) return
    if (content.length > 20000) throw new Error('Für den Plan sind bis zu 20.000 Zeichen möglich.')
    form.elements.plantext.value = content
    if (!form.elements.titel.value) form.elements.titel.value = file.name.replace(/\.[^.]+$/, '').slice(0, 200)
  }))
  const operation = crypto.randomUUID()
  form.append(input('Titel', 'titel', { max: 200 }), fileLabel,
    input('Plan', 'plantext', { multiline: true, max: 20000 }),
    input('Schnittstelle', 'schnittstelle', { multiline: true }),
    input('Abnahme', 'abnahme', { multiline: true }),
    select('Beginn der Arbeit', 'start', [['ja', PERSONEN.join(' und ') + ' geben die Aufteilung frei'], ['nein', 'Nach Einigung der beiden Claudes starten']]),
    select('Push', 'push', [['ja', 'Nach Freigabe'], ['nein', 'Nach Test selbst']]),
    actions(submit('Plan für beide einstellen'), button('Abbrechen', () => plansPage(page))))
  onSubmit(view, form, async values => {
    const plan = await view.call('hallo_arbeit_anlegen', {
      p_titel: values.titel, p_plantext: values.plantext, p_schnittstelle: values.schnittstelle,
      p_abnahme: values.abnahme, p_startfreigabe: values.start === 'ja', p_pushfreigabe: values.push === 'ja', p_vorgang: operation,
    })
    planPage(page, plan.id, plan)
  })
  view.body.append(form)
}

function planDecisionPage(page, plan, action) {
  const revise = action === 'neu_diskutieren'
  const label = revise ? 'Neu diskutieren' : 'Plan verwerfen'
  const view = page('plans', label, () => planPage(page, plan.id))
  const form = element('form', null, 'work-form')
  form.append(element('strong', plan.titel),
    input(revise ? 'Was ändern?' : 'Warum verwerfen?', 'grund',
      { multiline: true, max: 2000 }),
    actions(submit(label), button('Abbrechen', () => planPage(page, plan.id))))
  onSubmit(view, form, async values => {
    const updated = await view.call('hallo_arbeit_plan', { p_plan: plan.id, p_revision: plan.revision, p_aktion: action, p_daten: values })
    planPage(page, plan.id, updated)
  })
  view.body.append(form)
}

function workerCard(view, plan, part, partner, onApprove) {
  const card = element('article', null, 'work-card')
  card.append(element('h3', part.claude), element('strong', part.stopp_quittiert ? 'Stopp quittiert' : partStates[part.status]),
    copy('Arbeitsbereich', part.bereich || 'Die Sitzung trägt ihren Anteil ein.'))
  if (part.zielbranch) card.append(copy('Arbeitsbranch', part.zielbranch))
  if (partner.partnertest) card.append(copy('Abnahmetest von ' + partner.claude, partner.partnertest))
  if (partner.partnertest_skript) card.append(copy('Vereinbartes Testskript', 'npm run ' + partner.partnertest_skript))
  if (part.stand) card.append(copy('Arbeitsstand', part.stand))
  if (part.wartet_auf) card.append(copy('Wartet auf', part.wartet_auf))
  if (part.commit_sha) card.append(copy('Zuletzt bestätigter Commit', part.commit_sha))
  if (part.testbericht) card.append(copy(part.test_ok ? 'Test bestanden' : 'Test fehlgeschlagen', part.testbericht))
  if (part.push_bericht) card.append(copy('Rückmeldung zum Push von ' + part.push_sha, part.push_bericht))
  if (part.zuletzt_aktiv) {
    const expired = Date.now() - Date.parse(part.zuletzt_aktiv) >= 90000
    const label = expired && plan.status === 'aktiv' && part.status !== 'fertig' ? 'Lebenszeichen ausstehend' : 'Letztes Lebenszeichen'
    card.append(element('p', label + ' · ' + dateTime(part.zuletzt_aktiv), 'work-meta'))
  }
  if (plan.status === 'aktiv' && plan.pushfreigabe && part.test_ok && part.claude === 'Claude (' + view.name + ')'
      && ['pushfreigabe', 'push_fehler'].includes(part.status)) {
    const approve = button('Diesen Commit für ' + part.zielbranch + ' freigeben', () => onApprove(approve, part), 'primary')
    card.append(approve)
  }
  return card
}

function planPage(page, id, initial) {
  const view = page('plans', 'Arbeitsplan #' + id)
  const back = button('Alle Pläne', () => plansPage(page))
  const detail = element('div', null, 'work-group')
  view.body.append(actions(back), detail)
  let previous = ''
  let writing = false
  let readVersion = 0
  async function change(name, args, control) {
    if (writing) return
    writing = true
    readVersion++
    try { await view.run(async () => draw(await view.call(name, args)), control) }
    finally { writing = false }
  }
  function draw(plan) {
    const stamp = JSON.stringify(plan) + plan.teile.map(p => Date.now() - Date.parse(p.zuletzt_aktiv) >= 90000).join(',')
    if (stamp === previous) return
    previous = stamp
    const focused = detail.contains(document.activeElement) ? document.activeElement.textContent : null
    const openDetails = detail.querySelector('details')?.open
    const intro = element('article', null, 'work-card')
    const description = detailList('Plan lesen', plan.plantext)
    if (openDetails) description.open = true
    intro.append(element('h2', plan.titel), element('strong', planStates[plan.status]),
      description, copy('Schnittstelle', plan.schnittstelle), copy('Abnahme', plan.abnahme),
      copy('Freigaben', (plan.startfreigabe ? 'Aufteilung durch ' + PERSONEN.join(' und ') + ' bestätigen' : 'Start nach Einigung der Claudes')
        + ' · ' + (plan.pushfreigabe ? 'Jeden Push einzeln freigeben' : 'Getestete Commits selbst pushen')))
    if (plan.rueckmeldung) intro.append(copy('Rückmeldung zum Plan', plan.rueckmeldung))
    if (['aufteilung','planfreigabe'].includes(plan.status)) {
      intro.append(copy('Aufteilung bestätigt von', plan.einigungen.join(', ') || 'Noch keine Bestätigung'))
      if (plan.startfreigabe) intro.append(copy('Menschliche Freigaben', plan.zustimmungen.join(', ') || 'Stehen noch aus'))
      const revise = button('Neu diskutieren', () => planDecisionPage(page, plan, 'neu_diskutieren'))
      const reject = button('Verwerfen', () => planDecisionPage(page, plan, 'verwerfen'))
      const controls = actions(revise, reject)
      if (plan.status === 'planfreigabe' && !plan.zustimmungen.includes(view.name)) {
        const approve = button('Aufteilung zustimmen', () => change('hallo_arbeit_plan', {
          p_plan: id, p_revision: plan.revision, p_aktion: 'zustimmen',
        }, approve), 'primary')
        controls.prepend(approve)
      }
      intro.append(controls)
    }
    if (plan.status === 'aktiv') {
      const stop = button('Arbeit stoppen', () => change('hallo_arbeit_plan', {
        p_plan: id, p_revision: plan.revision, p_aktion: 'stoppen',
      }, stop), 'work-stop')
      intro.append(stop)
    }
    if (plan.status === 'stopp_angefordert') intro.append(element('p',
      'Neue Arbeitsschritte sind gesperrt. Laufende Pushs melden ihren Ausgang. Die Anzeige wechselt nach beiden Quittungen auf „Gestoppt“.', 'work-copy'))
    detail.replaceChildren(intro, ...plan.teile.map((part, index) => workerCard(view, plan, part, plan.teile[1 - index],
      (control, selected) => change('hallo_arbeit_teil', {
        p_plan: id, p_claude: selected.claude, p_aktion: 'push_freigeben', p_revision: selected.revision,
        p_daten: { branch: selected.zielbranch, commit: selected.commit_sha },
      }, control))))
    if (focused) [...detail.querySelectorAll('button,summary')].find(node => node.textContent === focused)?.focus({ preventScroll: true })
  }
  async function load() {
    if (writing) return
    const version = ++readVersion
    const plan = await view.call('hallo_arbeit_lesen', { p_plan: id })
    if (version === readVersion && !writing) draw(plan)
  }
  if (initial) draw(initial)
  else view.run(load)
  view.periodically(load)
}
