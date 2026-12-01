import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { build } from 'vite'

if (process.platform !== 'win32') throw new Error('Der Desktop-Build benötigt Windows mit Rust und den Tauri-Bauvoraussetzungen.')
const root = fileURLToPath(new URL('../', import.meta.url))
const envFile = join(root, '.env')
const settings = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {}
for (const name of ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON']) {
  if (!settings[name]?.trim()) throw new Error(`Für den Desktop-Build fehlt ${name} in .env.`)
  process.env[name] = settings[name]
}
await build({ root, mode: 'desktop' })

const manifest = join(root, 'src-tauri', 'Cargo.toml')
const compiled = spawnSync('cargo', ['build', '--release', '--locked', '--manifest-path', manifest, '--message-format=json-render-diagnostics'], {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024,
})
if (compiled.error) throw compiled.error
if (compiled.status !== 0) process.exit(compiled.status ?? 1)

const events = compiled.stdout.trim().split('\n').map(line => JSON.parse(line))
const executable = events.find(event => event.reason === 'compiler-artifact' && event.target.name === 'hallosaurus' && event.executable)?.executable
if (!executable) throw new Error('Cargo hat keine ausführbare Hallosaurus-Datei gemeldet.')
const out = join(root, 'dist-desktop')
mkdirSync(out, { recursive: true })
// Tauri places the matching loader beside the executable on GNU Windows targets.
const loader = join(dirname(executable), 'WebView2Loader.dll')
const portableLoader = join(out, 'WebView2Loader.dll')
if (existsSync(loader)) copyFileSync(loader, portableLoader)
else rmSync(portableLoader, { force: true })
const portableApp = join(out, 'Hallosaurus.exe')
copyFileSync(executable, portableApp)

const archive = join(out, 'Hallosaurus-Windows.zip')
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
console.log('Die Windows-App und Hallosaurus-Windows.zip liegen unter dist-desktop.')
