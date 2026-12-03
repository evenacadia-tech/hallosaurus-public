import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { applyBuild, desktopBuild, MANAGED, PROBE_IDENTIFIER, probeConfig, TEST_BACKEND, zipEntries } from '../scripts/desktop-build.mjs'

const tauriConfig = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'))
const dotenv = { VITE_SUPABASE_URL: 'https://echt.supabase.co', VITE_SUPABASE_ANON: 'sb_publishable_echt' }
// What a shell may still hold from an earlier test build, in other letter cases too.
const inherited = {
  PATH: 'C:\\Windows', TAURI_CONFIG: '{"identifier":"de.hallosaurus.probe"}', HALLOSAURUS_PROBE: '1',
  Vite_Probe: '1', hallosaurus_testbackend: '1', VITE_SUPABASE_URL: 'http://127.0.0.1:9', VITE_SUPABASE_ANON: 'test',
}
const build = args => {
  const plan = desktopBuild(args, { dotenv, tauriConfig })
  return { plan, env: applyBuild({ ...inherited }, plan) }
}

test('the normal build ignores every inherited probe and test variable', () => {
  const { plan, env } = build([])
  assert.deepEqual(env, { PATH: 'C:\\Windows', ...dotenv })
  assert.deepEqual([plan.out, plan.exe, plan.zip], ['dist-desktop', 'Hallosaurus.exe', 'Hallosaurus-Windows.zip'])
})

test('the unattended probe builds the probe app against the test backend', () => {
  const { plan, env } = build(['--probe', '--testbackend'])
  assert.deepEqual([plan.out, plan.exe, plan.zip], ['dist-probe', 'Hallosaurus-Probe.exe', 'Hallosaurus-Probe-Windows.zip'])
  assert.equal(env.VITE_SUPABASE_URL, TEST_BACKEND.VITE_SUPABASE_URL)
  assert.equal(env.VITE_SUPABASE_ANON, 'test')
  assert.equal(env.HALLOSAURUS_TESTBACKEND, '1')
  assert.equal(env.HALLOSAURUS_PROBE, '1')
  assert.equal(env.VITE_PROBE, '1')
  assert.equal(Object.keys(env).filter(key => MANAGED.includes(key.toUpperCase())).length, MANAGED.length)
  assert.deepEqual(JSON.parse(env.TAURI_CONFIG), probeConfig(tauriConfig))
  // The test backend needs no .env.
  assert.equal(desktopBuild(['--testbackend', '--probe'], { tauriConfig }).set.VITE_SUPABASE_URL, 'http://127.0.0.1:9')
})

test('the morning probe builds the probe app against the server from .env', () => {
  const { plan, env } = build(['--probe'])
  assert.equal(plan.out, 'dist-probe')
  assert.equal(env.VITE_SUPABASE_URL, dotenv.VITE_SUPABASE_URL)
  assert.equal(env.VITE_SUPABASE_ANON, dotenv.VITE_SUPABASE_ANON)
  assert.equal('HALLOSAURUS_TESTBACKEND' in env || 'hallosaurus_testbackend' in env, false)
  assert.equal(env.HALLOSAURUS_PROBE, '1')
  assert.throws(() => desktopBuild(['--probe'], { tauriConfig }), /fehlt VITE_SUPABASE_URL in \.env/)
})

test('unknown switches stop the build', () => {
  for (const args of [['--prob'], ['--probe', '--test-backend'], ['probe'], ['--release']]) {
    assert.throws(() => desktopBuild(args, { dotenv, tauriConfig }), /Unbekannter Schalter/)
  }
})

test('the probe replaces the whole window object, opens unfocused and keeps the real CSP', () => {
  const probe = probeConfig(tauriConfig)
  const [real] = tauriConfig.app.windows
  assert.equal(probe.identifier, PROBE_IDENTIFIER)
  assert.equal(probe.productName, 'Hallosaurus Probe')
  assert.deepEqual(probe.app.windows, [{ ...real, create: false, focus: false, title: 'Hallosaurus Probe' }])
  assert.equal(probe.app.security, undefined)
  assert.equal(tauriConfig.identifier, 'de.hallosaurus.desktop')
  // Audio worklets of WebRTC and LiveKit need blob workers; nothing else in the CSP is loosened.
  assert.equal(tauriConfig.app.security.csp,
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost https: wss:; img-src 'self' data: blob: https:; media-src 'self' blob: https:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-src 'none'")
})

// wry 0.57 (webview2/mod.rs) adds --autoplay-policy=no-user-gesture-required only while no own
// browser arguments are set; own ones would replace that default, so Codex and the ring tone
// would wait for a click (stage 2, B).
test('neither the app nor the probe sets own browser arguments, so autoplay needs no click', () => {
  for (const window of [...tauriConfig.app.windows, ...probeConfig(tauriConfig).app.windows]) {
    assert.equal(window.additionalBrowserArgs, undefined)
  }
  const src = new URL('../src-tauri/src/', import.meta.url)
  for (const name of readdirSync(src, { recursive: true }).filter(name => name.endsWith('.rs'))) {
    const text = readFileSync(new URL(name.replaceAll('\\', '/'), src), 'utf8')
    assert.doesNotMatch(text, /additional_browser_args|with_autoplay|browser_args/, name)
  }
})

test('the archive check reads the file names of a ZIP', () => {
  // Two stored entries, as System.IO.Compression writes them.
  const entry = (name, offset) => {
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.write(name, 30)
    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    central.write(name, 46)
    return { local, central }
  }
  const a = entry('Hallosaurus-Probe.exe', 0)
  const b = entry('WebView2Loader.dll', a.local.length)
  const directory = Buffer.concat([a.central, b.central])
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(2, 8)
  end.writeUInt16LE(2, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(a.local.length + b.local.length, 16)
  assert.deepEqual(zipEntries(Buffer.concat([a.local, b.local, directory, end])), ['Hallosaurus-Probe.exe', 'WebView2Loader.dll'])
  assert.throws(() => zipEntries(Buffer.from('kein zip')), /Kein ZIP/)
})
