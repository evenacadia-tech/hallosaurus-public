// Builds the Windows app: Vite in mode 'desktop', then cargo directly (no Tauri CLI).
// Usage: npm run build:desktop [-- --probe] [-- --testbackend]
//   (no switch)            the real app into dist-desktop/ with the server from .env
//   --probe                the probe app into dist-probe/: identifier de.hallosaurus.probe, title
//                          "Hallosaurus Probe", own data folder, WebView2 profile and
//                          single-instance lock, never a Claude
//   --probe --testbackend  the same against an unreachable test server (for unattended test builds)
// Rust decides probe mode from the compiled-in identifier and build flag, never from the
// environment of the running EXE. Without a switch every probe or test variable is removed,
// also one inherited from the calling shell.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

export const PROBE_IDENTIFIER = 'de.hallosaurus.probe'
export const PROBE_TITLE = 'Hallosaurus Probe'
export const TEST_BACKEND = { VITE_SUPABASE_URL: 'http://127.0.0.1:9', VITE_SUPABASE_ANON: 'test' }
const SWITCHES = ['--probe', '--testbackend']
// Every variable this build sets or must not inherit. build.rs reads the HALLOSAURUS_* ones.
export const MANAGED = ['TAURI_CONFIG', 'HALLOSAURUS_PROBE', 'VITE_PROBE', 'HALLOSAURUS_TESTBACKEND', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON']

// tauri.conf.json is merged with TAURI_CONFIG as a JSON merge patch, which replaces the window
// list as a whole. So the probe carries the complete window object.
export function probeConfig(tauriConfig) {
  const [window] = tauriConfig.app.windows
  return {
    identifier: PROBE_IDENTIFIER,
    productName: PROBE_TITLE,
    app: { windows: [{ ...window, create: false, focus: false, title: PROBE_TITLE }] },
  }
}

// The build for these command line switches: what to set, where the files go.
// dotenv holds the values of .env; it is only needed for the real server.
export function desktopBuild(args, { dotenv = {}, tauriConfig }) {
  const unknown = args.filter(arg => !SWITCHES.includes(arg))
  if (unknown.length) throw new Error(`Unbekannter Schalter für den Desktop-Build: ${unknown.join(' ')}. Erlaubt sind ${SWITCHES.join(' und ')}.`)
  const probe = args.includes('--probe')
  const testBackend = args.includes('--testbackend')
  const set = {}
  if (testBackend) Object.assign(set, TEST_BACKEND, { HALLOSAURUS_TESTBACKEND: '1' })
  else for (const name of ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON']) {
    if (!dotenv[name]?.trim()) throw new Error(`Für den Desktop-Build fehlt ${name} in .env.`)
    set[name] = dotenv[name]
  }
  if (probe) Object.assign(set, {
    TAURI_CONFIG: JSON.stringify(probeConfig(tauriConfig)), HALLOSAURUS_PROBE: '1', VITE_PROBE: '1',
  })
  const name = probe ? 'Hallosaurus-Probe' : 'Hallosaurus'
  return {
    probe, testBackend, set,
    out: probe ? 'dist-probe' : 'dist-desktop',
    exe: `${name}.exe`,
    zip: `${name}-Windows.zip`,
  }
}

// Removes every managed variable in any letter case (Windows names ignore case), then sets the
// build's own values. Works on process.env and on plain objects.
export function applyBuild(env, { set }) {
  for (const key of Object.keys(env)) if (MANAGED.includes(key.toUpperCase())) delete env[key]
  Object.assign(env, set)
  return env
}

// Names of the files in a ZIP archive, read from its central directory.
export function zipEntries(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new Error('Kein ZIP-Archiv.')
  const count = buffer.readUInt16LE(end + 10)
  let at = buffer.readUInt32LE(end + 16)
  const names = []
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('Beschädigtes ZIP-Verzeichnis.')
    const length = buffer.readUInt16LE(at + 28)
    names.push(buffer.toString('utf8', at + 46, at + 46 + length))
    at += 46 + length + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32)
  }
  return names
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Der Desktop-Build benötigt Windows mit Rust und den Tauri-Bauvoraussetzungen.')
  const root = fileURLToPath(new URL('../', import.meta.url))
  const envFile = join(root, '.env')
  const dotenv = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {}
  const tauriConfig = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'))
  const plan = desktopBuild(process.argv.slice(2), { dotenv, tauriConfig })
  applyBuild(process.env, plan)
  console.log(`Desktop-Build: ${plan.probe ? 'Probe-App' : 'Hallosaurus'} gegen ${plan.testBackend ? 'das Testbackend' : 'den Server aus .env'} nach ${plan.out}.`)

  const { build } = await import('vite')
  await build({ root, mode: 'desktop' })

  const manifest = join(root, 'src-tauri', 'Cargo.toml')
  const compiled = spawnSync('cargo', ['build', '--release', '--locked', '--manifest-path', manifest, '--message-format=json-render-diagnostics'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024, env: process.env,
  })
  if (compiled.error) throw compiled.error
  if (compiled.status !== 0) process.exit(compiled.status ?? 1)

  const events = compiled.stdout.trim().split('\n').map(line => JSON.parse(line))
  const executable = events.find(event => event.reason === 'compiler-artifact' && event.target.name === 'hallosaurus' && event.executable)?.executable
  if (!executable) throw new Error('Cargo hat keine ausführbare Hallosaurus-Datei gemeldet.')
  const out = join(root, plan.out)
  mkdirSync(out, { recursive: true })
  // Tauri places the matching loader beside the executable on GNU Windows targets.
  const loader = join(dirname(executable), 'WebView2Loader.dll')
  const portableLoader = join(out, 'WebView2Loader.dll')
  if (existsSync(loader)) copyFileSync(loader, portableLoader)
  else rmSync(portableLoader, { force: true })
  const portableApp = join(out, plan.exe)
  copyFileSync(executable, portableApp)

  const archive = join(out, plan.zip)
  const temporary = join(out, randomUUID() + '.zip')
  try {
    const packed = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem',
      '$files = @($env:HALLOSAURUS_ZIP_EXE)',
      'if (Test-Path -LiteralPath $env:HALLOSAURUS_ZIP_DLL) { $files += $env:HALLOSAURUS_ZIP_DLL }',
      '$zip = [IO.Compression.ZipFile]::Open($env:HALLOSAURUS_ZIP_OUT, [IO.Compression.ZipArchiveMode]::Create)',
      'try { foreach ($file in $files) { [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file, [IO.Path]::GetFileName($file)) } } finally { $zip.Dispose() }',
    ].join('\n')], { windowsHide: true, stdio: 'inherit', env: {
      ...process.env, HALLOSAURUS_ZIP_EXE: portableApp, HALLOSAURUS_ZIP_DLL: portableLoader, HALLOSAURUS_ZIP_OUT: temporary,
    } })
    if (packed.error) throw packed.error
    if (packed.status !== 0) throw new Error('Das Windows-Archiv konnte nicht erstellt werden.')
    renameSync(temporary, archive)
  } finally {
    rmSync(temporary, { force: true })
  }
  // A GNU build cannot start without its loader, so the archive must carry both files.
  const entries = zipEntries(readFileSync(archive))
  const gnu = /-gnu/.test(executable) || /host: \S*-gnu/.test(spawnSync('rustc', ['-vV'], { encoding: 'utf8' }).stdout ?? '')
  const expected = gnu ? [plan.exe, 'WebView2Loader.dll'] : [plan.exe]
  const missing = expected.filter(name => !entries.includes(name))
  if (missing.length) throw new Error(`${plan.zip} enthält nicht ${missing.join(' und ')} (gefunden: ${entries.join(', ')}).`)
  console.log(`Die Windows-App und ${plan.zip} (${entries.join(', ')}) liegen unter ${plan.out}.`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
