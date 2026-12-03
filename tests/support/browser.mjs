import { chromium } from 'playwright-core'

// UI checks must work offline, including when a saved style selects an optional font.
const args = ['--host-resolver-rules=MAP fonts.googleapis.com ~NOTFOUND, MAP fonts.gstatic.com ~NOTFOUND']

export async function launchBrowser() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args })
  }
  try { return await chromium.launch({ args }) }
  catch (error) {
    if (!error.message.includes("Executable doesn't exist")) throw error
    return chromium.launch({ channel: 'chrome', args })
  }
}

// Default RPC replies for the desktop fixtures with no active call or saved data.
export function fulfillEmptyDesktopRpc(route) {
  const method = new URL(route.request().url()).pathname.split('/').at(-1)
  if (method === 'hallo_wer') return route.fulfill({ json: [{ name: 'Anna', art: 'mensch' }] })
  const emptyScalar = method === 'app_config' ||
    (method.startsWith('hallo_gespraech_') && method !== 'hallo_gespraech_liste')
  return route.fulfill({ json: emptyScalar ? null : [] })
}
