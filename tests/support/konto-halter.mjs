// One competitor for the voice account in tests/codex-sprache-probe.test.mjs: waits for the shared
// start time, tries to open the account, holds it, then ends regularly or (absturz) without closing.
// With 'absturz-kind' it first starts a process of its own that outlives it, records it as the run's
// voice process with one open connection and 5 booked seconds, then dies mid-run.
// Prints one JSON line with the outcome.
import { spawn } from 'node:child_process'
import { Sprachkonto } from '../../scripts/codex-sprache-probe/bruecke.mjs'

const [datei, start, halten, art = 'regulaer'] = process.argv.slice(2)
await new Promise(resolve => setTimeout(resolve, Math.max(0, Number(start) - Date.now())))
const konto = new Sprachkonto(datei)
try {
  const frei = await konto.oeffnen()
  let kind = null
  if (art === 'absturz-kind') {
    kind = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true })
    kind.unref()
    konto.kind(kind.pid)
    konto.buchen(4.2, 1)
  }
  process.stdout.write(`${JSON.stringify({ ok: true, frei, kind: kind?.pid ?? null, lebt: konto.eintrag?.lebt ?? null })}\n`)
  await new Promise(resolve => setTimeout(resolve, Number(halten)))
  if (art === 'absturz' || art === 'absturz-kind') process.exit(9)
  await konto.schliessen({ sekunden: 7.2 })
} catch (fehler) {
  process.stdout.write(`${JSON.stringify({ ok: false, art: fehler.art, meldung: fehler.message })}\n`)
}
