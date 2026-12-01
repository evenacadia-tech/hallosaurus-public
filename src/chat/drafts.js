import { kanal } from './kanaele.js'

// Keep unfinished text with its project, including while another project is on screen.
const drafts = new Map()
const field = () => document.getElementById('msg-input')

export function switchDraft(previous, next) {
  const input = field()
  drafts.set(previous, input.value)
  input.value = drafts.get(next) || ''
}

export function captureDraft() {
  return { channel: kanal.id, text: field().value }
}

export function clearSentDraft({ channel, text }) {
  if (channel === kanal.id) {
    const input = field()
    if (input.value === text) input.value = ''
  } else if (drafts.get(channel) === text) {
    drafts.delete(channel)
  }
}
