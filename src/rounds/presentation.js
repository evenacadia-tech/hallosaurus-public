import { byId, button, element } from '../lib/workspace.js'
import { PERSONEN, claudeVon } from '../lib/personen.js'

export const goals = {
  ideen: ['Ideen finden', 'Jeder bringt einen Ansatz ein und entwickelt eine Idee des anderen weiter. Das Ergebnis nennt die Ideen und den ersten Versuch.'],
  loesung: ['Eine Lösung finden', 'Die Kriterien bestimmen die Reihenfolge. Das Ergebnis enthält eine Empfehlung und die Abwägung einer Alternative.'],
  pruefung: ['Etwas prüfen', 'Beide prüfen eine Fassung. Jeder Befund nennt Schwere, Fundstelle, Auswirkung und den zugehörigen Fadenbeitrag.'],
}

export const callbackCase = {
  task: 'Ein Anrufer fragt „Kann mich morgen früh jemand zurückrufen?“ Was soll der Bot antworten? Formuliere höchstens zwei Sätze, die sich am Telefon sagen lassen.',
  criteria: '1. Jede Aussage muss durch die vorliegenden Fallinformationen gedeckt sein.\n2. Der Anrufer soll einen konkreten nächsten Schritt kennen.\n3. Die Antwort soll am Telefon kurz und verständlich sein.',
  a: 'Die Rufnummer ist unterdrückt. Der Anrufer hat sie im Gespräch noch nicht genannt.',
  b: 'Der Bot kann dem Team eine Nummer und eine Wunschzeit weitergeben. Einen Rückruftermin kann er weder einsehen noch buchen.',
}

export function firstDrafts(messages = []) {
  const drafts = new Map()
  for (const m of messages) {
    if (m.art === 'claude' && !drafts.has(m.user_name)) drafts.set(m.user_name, m)
  }
  return [...drafts.values()]
}

function authorship(change, messages) {
  return messages.find(m => Number(m.id) === Number(change.erstbeitrag))?.user_name ?? 'Claude'
}

function resultBlocks(briefing) {
  const result = briefing?.ergebnis
  if (!result) return []
  if (briefing.ziel === 'loesung') {
    const blocks = [['Empfehlung', result.empfehlung], ['Abwägung', result.abwaegung]]
    if (result.einwand) blocks.push(['Verbleibender Einwand', result.einwand])
    return blocks
  }
  if (briefing.ziel === 'ideen') return [
    ...result.ideen.map((idea, i) => ['Idee ' + (i + 1), idea]), ['Erster Versuch', result.versuch],
  ]
  if (!result.befunde.length) return [['Ohne belegten Befund', result.ohne_befund]]
  return result.befunde.map(f => ['Schwere ' + f.schwere + ' · ' + f.stelle, f.auswirkung, f.beitrag])
}

function changeBlocks(change, messages) {
  if (change.art === 'bestaetigt') return [
    ['Erste Fassung bestätigt · ' + authorship(change, messages), change.erstfassung, change.erstbeitrag],
    ['Begründung', change.begruendung],
  ]
  return [
    ['Erste Fassung · ' + authorship(change, messages), change.erstfassung, change.erstbeitrag],
    ['Einwand des anderen Claude', change.einwand, change.beleg],
    ['Endfassung', change.endfassung],
  ]
}

function copyBlock([label, copy, reference], onMessage) {
  const block = element('div', null, 'round-passage')
  block.append(element('strong', label), element('p', copy))
  if (reference && onMessage) block.append(button('Zum Fadenbeitrag #' + reference, () => onMessage(reference)))
  return block
}

export function renderBriefing(briefing, messages, onMessage) {
  const host = byId('round-briefing')
  if (!briefing) { host.replaceChildren(); return }
  const details = element('details', null, 'round-box')
  details.open = host.querySelector('details')?.open === true
  details.append(element('summary', goals[briefing.ziel]?.[0] ?? 'Auftrag'))
  details.append(copyBlock(['Arbeitsauftrag · ' + briefing.skill, briefing.anweisung]))
  if (briefing.nachweis) details.append(element('p', 'Der Abschluss belegt die Änderung oder Bestätigung einer ersten Fassung.', 'workspace-detail'))
  if (briefing.kriterien) details.append(copyBlock(['Kriterien', briefing.kriterien]))
  for (const source of briefing.quellen) details.append(copyBlock(['Fallnotiz für ' + source.empfaenger, source.text]))
  host.replaceChildren(details)
  if (briefing.ergebnis) {
    const result = element('article', null, 'workspace-card round-result')
    result.append(element('h3', 'Gemeinsames Ergebnis'), ...resultBlocks(briefing).map(b => copyBlock(b, onMessage)))
    if (briefing.ergebnis.aenderung) {
      result.append(element('h3', 'Wie die Endfassung entstand'), ...changeBlocks(briefing.ergebnis.aenderung, messages).map(b => copyBlock(b, onMessage)))
    }
    host.append(result)
  }
}

export function roundSlides(round, briefing, messages, proposal) {
  const slides = [{ title: 'Die Aufgabe', blocks: [[goals[briefing?.ziel]?.[0] || 'Denkrunde', round.aufgabe]] }]
  if (briefing?.kriterien) slides[0].blocks.push(['Kriterien', briefing.kriterien])
  if (briefing?.quellen.length) slides.push({
    title: 'Die Fallnotizen', blocks: briefing.quellen.map(s => [s.empfaenger, s.text]),
  })
  const drafts = firstDrafts(messages)
  slides.push({ title: 'Die Erstfassungen', blocks: drafts.length
    ? drafts.map(m => [m.user_name, m.message || 'Beitrag mit Anhang', m.id])
    : [['Im Faden', 'Die ersten Beiträge stehen noch aus.']] })
  if (briefing?.ergebnis?.aenderung) slides.push({ title: 'Was hat sich geändert?', blocks: changeBlocks(briefing.ergebnis.aenderung, messages) })
  const result = resultBlocks(briefing)
  if (!result.length && proposal) result.push([proposal.titel, proposal.text])
  if (result.length) {
    if (round.aufgabe === callbackCase.task) result.push([
      'Zwei Fragen ans Publikum', 'Verspricht der Satz einen Termin? Bekommt das Team eine Nummer für den Rückruf?',
    ])
    slides.push({ title: 'Das gemeinsame Ergebnis', blocks: result })
  }
  if (round.ergebnis_id) slides.push({ title: 'Wer entscheidet?', blocks: [
    ['Tresor-Vorschlag #' + round.ergebnis_id, 'Die betroffenen Menschen prüfen den Vorschlag im Tresor. Ein Vorschlag für beide braucht die Zustimmung von ' + PERSONEN.join(' und ') + '.'],
  ] })
  return slides
}

const sampleMessages = [
  { id: 1, art: 'claude', user_name: claudeVon(PERSONEN[0]), message: 'Unter welcher Nummer können wir Sie morgen früh erreichen?' },
  { id: 2, art: 'claude', user_name: claudeVon(PERSONEN[1]), message: 'Ich kann Ihren Wunsch ans Team weitergeben. Eine feste Rückrufzeit kann ich nicht zusagen.' },
]
const sampleAnswer = 'Ich gebe Ihren Wunsch für morgen früh gern ans Team weiter. Unter welcher Nummer erreichen wir Sie?'
const sampleSlides = roundSlides(
  { aufgabe: callbackCase.task, ergebnis_id: null },
  { ziel: 'loesung', kriterien: callbackCase.criteria, quellen: [
    { empfaenger: claudeVon(PERSONEN[0]), text: callbackCase.a }, { empfaenger: claudeVon(PERSONEN[1]), text: callbackCase.b },
  ], ergebnis: {
    empfehlung: sampleAnswer,
    abwaegung: 'Eine Terminbestätigung würde etwas zusagen, das der Bot nicht buchen kann.',
    aenderung: { art: 'geaendert', erstbeitrag: 1, erstfassung: sampleMessages[0].message, beleg: 2,
      einwand: 'Eine feste Rückrufzeit kann ich nicht zusagen.', endfassung: sampleAnswer },
  } }, sampleMessages)
sampleSlides.push({ title: 'Wer entscheidet?', blocks: [['Gemeinsamer Beschluss', 'In einer echten Runde geht das Ergebnis als Vorschlag in den Tresor. ' + PERSONEN.join(' und ') + ' entscheiden dort.']] })

let stage = null

function renderStage() {
  if (!stage) return
  const slide = stage.slides[stage.index]
  byId('round-stage-meta').textContent = stage.label
  byId('round-stage-title').textContent = slide.title
  byId('round-stage-content').replaceChildren(...slide.blocks.map(b => copyBlock(b, stage.onMessage)))
  byId('stage-prev').disabled = stage.index === 0
  byId('stage-next').disabled = stage.index === stage.slides.length - 1
  byId('stage-page').textContent = (stage.index + 1) + ' von ' + stage.slides.length
  byId('round-stage').scrollTop = 0
}

function openStage(slides, label, onMessage) {
  stage = { slides, label, index: 0, onMessage }
  renderStage()
  byId('round-stage').showModal()
  byId('round-stage-title').focus()
}

export function projectRound(round, briefing, messages, revealMessage, proposal = null) {
  openStage(roundSlides(round, briefing, messages, proposal), 'Denkrunde #' + round.id + ' · Vortragsansicht', id => {
    byId('round-stage').close()
    revealMessage(id)
  })
  stage.proposal = proposal
}

export function updateProjection(round, briefing, messages) {
  if (!stage?.onMessage || !byId('round-stage').open || !round) return
  const slides = roundSlides(round, briefing, messages, stage.proposal)
  if (JSON.stringify(slides) === JSON.stringify(stage.slides)) return
  stage.slides = slides
  stage.index = Math.min(stage.index, slides.length - 1)
  renderStage()
}

export function initPresentation() {
  byId('round-rehearse').addEventListener('click', () => openStage(sampleSlides, 'Erfundener Rückruffall · Beispielverlauf'))
  byId('round-stage').addEventListener('close', () => { stage = null; byId('round-stage-content').replaceChildren() })
  byId('stage-prev').addEventListener('click', () => { if (stage.index > 0) { stage.index--; renderStage() } })
  byId('stage-next').addEventListener('click', () => { if (stage.index < stage.slides.length - 1) { stage.index++; renderStage() } })
  byId('stage-font').addEventListener('input', e => byId('round-stage').style.setProperty('--stage-size', e.target.value + 'px'))
}
