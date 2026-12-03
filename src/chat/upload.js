import { db } from '../lib/supabase.js'
import { identity } from '../lib/identity.js'
import { kanal, kanalDaten } from './kanaele.js'
import { captureDraft, clearSentDraft, antwortErledigt, antwortVorgang } from './drafts.js'
import { zumEigenen } from './messages.js'

const attachments = new Map()
let sending = null
const byId = id => document.getElementById(id)

export function renderAttachmentDraft() {
  const draft = attachments.get(kanal.id)
  const panel = byId('attachment-preview')
  const image = panel.querySelector('img')
  panel.hidden = !draft
  panel.querySelector('.attachment-name').textContent = draft?.file.name || ''
  image.hidden = !draft?.preview
  if (draft?.preview) image.src = draft.preview
  else image.removeAttribute('src')
  byId('remove-attachment').disabled = !!sending && sending === draft
  const status = byId('upload-status')
  const failure = draft?.error ? draft : [...attachments.values()].find(item => item.error)
  status.className = sending ? 'upload-laeuft' : failure ? 'upload-fehler' : ''
  let notice = ''
  if (sending) notice = `Wird in ${kanalDaten(sending.channel).name} gesendet …`
  else if (failure) {
    const kind = failure.file.type.startsWith('image/') ? 'Bild' : 'Datei'
    notice = `${kind} in ${kanalDaten(failure.channel).name} nicht gesendet.`
    if (failure === draft) notice += ' ' + failure.error
  }
  status.textContent = notice
}

function remove(channel) {
  const attachment = attachments.get(channel)
  if (attachment?.preview) URL.revokeObjectURL(attachment.preview)
  attachments.delete(channel)
}

export function initUpload() {
  const input = byId('file-input')
  byId('attach-btn').addEventListener('click', () => input.click())
  byId('remove-attachment').addEventListener('click', () => {
    remove(kanal.id)
    renderAttachmentDraft()
    byId('attach-btn').focus()
  })
  input.addEventListener('change', () => {
    const file = input.files[0]
    input.value = ''
    if (!file || sending) return
    if (file.size > 5 * 1024 * 1024) {
      byId('upload-status').textContent = 'Die Datei ist zu groß. Wähle eine Datei mit höchstens 5 MB.'
      return
    }
    remove(kanal.id)
    attachments.set(kanal.id, { channel: kanal.id, file, preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null })
    renderAttachmentDraft()
    byId('msg-input').focus()
  })
}

async function upload(attachment, name) {
  const file = attachment.file
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
  const path = `${name}/${Date.now()}_${safeName}`
  const options = /\.(md|markdown)$/i.test(file.name) ? { contentType: 'text/markdown' } : {}
  const bucket = db.storage.from('hallosaurus')
  const { data, error } = await bucket.upload(path, file, options)
  if (error) throw error
  return bucket.getPublicUrl(data.path).data.publicUrl
}

// The file, caption and channel belong to the same send even if the reader changes projects.
export function hasAttachment() { return attachments.has(kanal.id) }

export async function sendAttachment(onDemoMessage) {
  const draft = captureDraft()
  const attachment = attachments.get(draft.channel)
  if (!attachment || sending || byId('send-btn').disabled) return
  const key = identity.key
  const name = identity.name
  sending = attachment
  byId('send-btn').disabled = byId('attach-btn').disabled = true
  renderAttachmentDraft()
  try {
    if (onDemoMessage) {
      onDemoMessage({ message: draft.text.trim(), attachment_url: URL.createObjectURL(attachment.file),
        attachment_name: attachment.file.name, attachment_type: attachment.file.type })
    } else {
      attachment.url ??= await upload(attachment, name)
      const felder = { p_schluessel: key, p_text: draft.text.trim(),
        p_anhang_url: attachment.url, p_anhang_typ: attachment.file.type, p_kanal: draft.channel }
      const { error } = draft.antwort
        ? await db.rpc('hallo_antworten', { ...felder, p_antwort_auf: draft.antwort.id, p_vorgang: antwortVorgang(draft, attachment.url) })
        : await db.rpc('hallo_schreiben', felder)
      if (error) throw error
      zumEigenen(draft.channel)
    }
    clearSentDraft(draft)
    antwortErledigt(draft)
    remove(draft.channel)
  } catch (error) {
    attachment.error = error.message || 'Bitte versuche es erneut.'
  } finally {
    sending = null
    byId('send-btn').disabled = byId('attach-btn').disabled = false
    renderAttachmentDraft()
  }
}
