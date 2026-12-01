import '../styles/workbench.css'
import { identity } from '../lib/identity.js'
import { kanal } from '../chat/kanaele.js'
import { rpc } from '../lib/workspace.js'
import { button, element } from './ui.js'
import { plansPage } from './plans.js'
import { handoffPage } from './handoffs.js'
import { toolRequestsPage } from '../tool-requests.js'

const titles = { plans: 'Partnerarbeit', handoff: 'Übergabe', 'tool-requests': 'Werkzeuganfragen' }
let heading, tabs, body, feedback, timer, returnToList
let activeTab = 'plans'
let version = 0

// Every page owns its reads and event callbacks, including a return to the same channel.
function page(tab, title, back) {
  const activeVersion = ++version
  const channel = kanal.id
  const key = identity.key
  clearInterval(timer)
  activeTab = tab
  returnToList = back || (title === titles[tab] ? null : () => openTab(tab))
  heading.textContent = title
  for (const control of tabs.children) control.setAttribute('aria-pressed', String(control.dataset.tab === tab))
  body.replaceChildren()
  feedback.textContent = ''
  body.closest('.workspace-scroll').scrollTop = 0
  heading.focus({ preventScroll: true })
  const current = () => document.body.dataset.app === 'work' && activeVersion === version && kanal.id === channel && key === identity.key
  const view = {
    body, feedback, channel, current, name: identity.name,
    async call(name, args = {}) {
      if (!current()) throw new DOMException('Ansicht gewechselt', 'AbortError')
      const result = await rpc(name, channel, args)
      if (!current()) throw new DOMException('Ansicht gewechselt', 'AbortError')
      return result
    },
    async run(task, control) {
      if (!current() || control?.disabled) return
      if (control) control.disabled = true
      feedback.textContent = ''
      try { await task() }
      catch (error) {
        if (current()) feedback.textContent = error?.message || 'Der Server ist gerade nicht erreichbar.'
      } finally {
        if (control?.isConnected) control.disabled = false
      }
    },
    periodically(task) {
      let running = false
      timer = setInterval(async () => {
        if (running || !current() || document.hidden) return
        running = true
        try { await task() }
        catch (error) {
          if (current()) feedback.textContent = error?.message || 'Der Server ist gerade nicht erreichbar.'
        } finally { running = false }
      }, 6000)
    },
  }
  return view
}

export function openTab(tab = activeTab) {
  if (!identity.key) {
    const view = page(tab, titles[tab])
    view.body.append(element('p', 'Im Vorführzugang leer.', 'work-empty'))
  } else if (tab === 'plans') {
    plansPage(page)
  } else if (tab === 'tool-requests') {
    toolRequestsPage(page)
  } else {
    handoffPage(page)
  }
}

export function initWorkbench() {
  const work = document.getElementById('work-view')
  heading = work.querySelector('h1')
  heading.tabIndex = -1
  tabs = work.querySelector('.work-tabs')
  body = work.querySelector('.work-body')
  feedback = work.querySelector('.work-feedback')
  for (const [tab, title] of Object.entries(titles)) {
    const control = button(tab === 'tool-requests' ? 'Anfragen' : title, () => openTab(tab))
    control.dataset.tab = tab
    control.setAttribute('aria-label', title)
    tabs.append(control)
  }
}

export function backInWorkbench() {
  if (!returnToList) return false
  returnToList()
  return true
}

export function resetWorkbench() {
  version++
  clearInterval(timer)
  returnToList = null
  body?.replaceChildren()
  if (feedback) feedback.textContent = ''
}
