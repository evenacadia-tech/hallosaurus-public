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
