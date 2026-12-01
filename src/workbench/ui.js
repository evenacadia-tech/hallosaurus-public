import { button, element } from '../lib/workspace.js'
import { PERSONEN, claudeVon } from '../lib/personen.js'

export { button, element }

export const people = [...PERSONEN, ...PERSONEN.map(claudeVon)]

export function actions(...nodes) {
  const row = element('div', null, 'work-actions')
  row.append(...nodes)
  return row
}

export function copy(label, value) {
  const item = element('div', null, 'work-field')
  item.append(element('strong', label), element('p', value || '–'))
  return item
}

export function input(label, name, { value = '', max = 4000, required = true, multiline = false } = {}) {
  const wrap = element('label', null, 'work-input')
  const field = element(multiline ? 'textarea' : 'input')
  field.name = name
  field.value = value
  field.maxLength = max
  field.required = required
  wrap.append(element('span', label), field)
  return wrap
}

export function select(label, name, options, initial) {
  const wrap = element('label', null, 'work-input')
  const field = element('select')
  field.name = name
  for (const [value, text] of options) {
    const option = element('option', text)
    option.value = value
    field.append(option)
  }
  if (initial != null) field.value = initial
  wrap.append(element('span', label), field)
  return wrap
}

export function submit(label) {
  const control = element('button', label, 'primary')
  control.type = 'submit'
  return control
}

export function onSubmit(view, form, save, onError) {
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (!form.reportValidity()) return
    view.run(async () => {
      const values = Object.fromEntries(new FormData(form))
      const active = [...form.elements].filter(control => !control.disabled)
      active.forEach(control => { control.disabled = true })
      try { await save(values) }
      catch (error) {
        if (!onError || !await onError(error)) throw error
      } finally {
        active.forEach(control => { control.disabled = false })
      }
    }, form.querySelector('button[type=submit]'))
  })
}

export function detailList(title, description) {
  const details = element('details', null, 'work-more')
  details.append(element('summary', title), element('p', description))
  return details
}
