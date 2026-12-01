import { shareStyle, loadSharedStyle } from '../lib/state.js'

const LABEL = 'Für beide übernehmen'

// Every slider move stays on this device. This button hands the current style to both
// Hallosaurus devices (lib/state.js, sql/style-shared.sql); it needs a personal key.
export function initDeploy(state, { schluessel }) {
  const btn = document.getElementById('deploy-btn')
  const status = document.getElementById('deploy-status')
  if (!btn) return
  btn.textContent = LABEL

  function finish(text, label, ms) {
    btn.textContent = label
    if (status) status.textContent = text
    setTimeout(() => {
      btn.textContent = LABEL
      btn.classList.remove('success')
      btn.disabled = false
      if (status) status.textContent = ''
    }, ms)
  }

  btn.addEventListener('click', async () => {
    const key = schluessel()
    if (!key) {
      if (status) status.textContent = 'Erst im Chat anmelden.'
      return
    }
    btn.disabled = true
    btn.textContent = 'Wird übernommen …'
    if (status) status.textContent = ''
    try {
      await shareStyle(state, key)
      btn.classList.add('success')
      finish('Gilt jetzt für beide.', '✓ Übernommen', 3000)
    } catch (error) {
      if (error?.code === '40001') {
        // Someone shared a newer style in the meantime: show it here, then the person decides.
        await loadSharedStyle(state)
        finish(`${error.message} Gilt jetzt hier.`, 'Nicht übernommen', 6000)
      } else if (error?.code === 'PGRST202') {
        finish('Server-Update fehlt.', 'Nicht übernommen', 6000)
      } else {
        finish(error?.message || 'Server nicht erreichbar.', 'Nicht übernommen', 6000)
      }
    }
  })
}
