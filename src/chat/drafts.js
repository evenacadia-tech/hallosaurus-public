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
  return { channel: kanal.id, text: field().value, antwort: antwortZiel(kanal.id) }
}

// The message a draft answers stays with its channel, like the text itself.
const antworten = new Map()
/** 'geaendert' fires whenever a channel's reply target changes. */
export const entwurfEreignisse = new EventTarget()
const geaendert = channel => entwurfEreignisse.dispatchEvent(new CustomEvent('geaendert', { detail: { channel } }))

export const antwortZiel = (channel = kanal.id) => antworten.get(channel) || null

export function antwortSetzen(ziel, channel = kanal.id) {
  if (ziel) antworten.set(channel, ziel)
  else antworten.delete(channel)
  geaendert(channel)
}

// One number per reply as written: sending it again after a lost confirmation repeats the number,
// and the server writes the reply only once.
const vorgaenge = new Map()
export function antwortVorgang(draft, anhang = null) {
  draft.inhalt = JSON.stringify([draft.channel, draft.antwort.id, draft.text.trim(), anhang])
  if (!vorgaenge.has(draft.inhalt)) vorgaenge.set(draft.inhalt, crypto.randomUUID())
  return vorgaenge.get(draft.inhalt)
}

/** After a send: drops its number and the reply target it used, unless another one was chosen meanwhile. */
export function antwortErledigt({ channel, antwort, inhalt }) {
  vorgaenge.delete(inhalt)
  if (antwort && antworten.get(channel) === antwort) antwortSetzen(null, channel)
}

export function clearSentDraft({ channel, text }) {
  if (channel === kanal.id) {
    const input = field()
    if (input.value === text) input.value = ''
  } else if (drafts.get(channel) === text) {
    drafts.delete(channel)
  }
}
