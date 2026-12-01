import { dateTime } from './lib/workspace.js'
import { actions, button, element } from './workbench/ui.js'

const labels = {
  open: 'Wartet auf deine Entscheidung',
  decided: 'Entscheidung gespeichert. Die Sitzung holt sie ab.',
  sent: 'Entscheidung an Claude Code gesendet. Den Ausgang siehst du im Terminal.',
  uncertain: 'Übertragung unbestätigt. Bitte im Terminal nachsehen.',
  terminal: 'Diese Anfrage bitte im Terminal prüfen.',
  expired: 'Abgelaufen. Den aktuellen Stand siehst du im Terminal.',
}

// Keep control characters in older clients' display text from reversing or obscuring a command.
function visibleText(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu,
    character => '⟦U+' + character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + '⟧')
}

export function toolRequestsPage(page) {
  const view = page('tool-requests', 'Werkzeuganfragen')
  const list = element('div', null, 'work-group')
  let last = null, read = 0, deciding = false

  function card(request) {
    const item = element('article', null, 'work-card')
    const heading = element('h2', visibleText(request.tool_name) + ' · ' + request.request_id)
    item.append(heading, element('p', request.agent_name + ' · Sitzung ' + request.session_label +
      ' · Frist ' + dateTime(request.expires_at), 'work-meta'))
    if (request.description) item.append(element('p', visibleText(request.description), 'work-copy'))
    if (request.input_preview != null) {
      const preview = element('pre', visibleText(request.input_preview) || 'Die Sitzung hat keine Argumentvorschau mitgeschickt.', 'work-copy')
      preview.dir = 'ltr'
      preview.style.whiteSpace = 'pre-wrap'
      preview.style.overflowWrap = 'anywhere'
      item.append(element('strong', 'Werkzeugargumente laut Sitzung'), preview)
    }
    if (request.decision) item.append(element('p', request.decision === 'allow' ? 'Deine Wahl · Einmal erlauben' : 'Deine Wahl · Ablehnen'))
    item.append(element('p', labels[request.state], 'work-meta'))
    if (request.state === 'open') {
      const controls = actions()
      for (const [decision, label] of [['deny', 'Ablehnen'], ['allow', 'Einmal erlauben']]) {
        const choose = button(label, () => decide(request, decision, choose))
        choose.dataset.request = String(request.id)
        choose.dataset.decision = decision
        controls.append(choose)
      }
      item.append(controls)
    }
    return item
  }

  async function load() {
    const generation = ++read
    const rows = await view.call('hallo_werkzeug_liste')
    if (generation !== read || !view.current()) return
    const next = JSON.stringify(rows)
    if (next === last) return
    last = next
    const focus = document.activeElement?.dataset
    list.replaceChildren(...rows.map(card))
    if (!rows.length) list.append(element('p', 'Für dich liegen in diesem Kanal keine Werkzeuganfragen vor.', 'work-empty'))
    if (focus?.request) {
      const target = [...list.querySelectorAll('button')].find(control =>
        control.dataset.request === focus.request && control.dataset.decision === focus.decision)
      target?.focus({ preventScroll: true })
    }
  }

  function decide(request, decision, control) {
    if (deciding) return
    view.run(async () => {
      deciding = true
      read++
      try {
        await view.call('hallo_werkzeug_entscheiden', {
          p_id: request.id, p_request_id: request.request_id, p_decision: decision,
        })
      } finally {
        deciding = false
        await load()
      }
    }, control)
  }

  const reload = button('Aktualisieren', () => view.run(load, reload))
  reload.title = 'Bei einer offenen Anfrage gilt die erste Antwort im Terminal oder hier.'
  view.body.append(list, element('p', 'Auch im Terminal kannst du antworten.', 'work-copy'),
    actions(reload))
  view.run(load)
  view.periodically(() => { if (!deciding) return load() })
}
