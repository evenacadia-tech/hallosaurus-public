import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  Lauf, abbruchArt, betrifftOrdner, enthaeltWort, fehlerArt, kanalArt, kanalMelden, ordnerPruefen, warte, hashVergleich, istDeutsch, kindUmgebung, codexProfilStand,
  belegt, kontingentErschoepft, ordnerHashes, pfadGleich, rmsAusPegel, Sprachkonto, sperrName, threadPruefen, versionPruefen, wirksamPruefen,
  Abbruch, CODEX_ANMELDEBEFEHL, anmeldungPruefen, codexHomeEinrichten, laufBestanden, markeSchreiben, nachAbsturz, prozessLebt, scratchVorbereiten, stderrKontingent, verbindungVersuchen,
} from '../scripts/codex-sprache-probe/bruecke.mjs'
import { geraetAnmelden } from '../scripts/codex-hallosaurus-anmelden.mjs'
import { launchBrowser } from './support/browser.mjs'

// scripts/codex-sprache-probe.mjs, the automatic proof of the Codex voice (docs/anrufe.md 7b).
// Only its dry run runs here, against tests/support/codex-ersatz.mjs: no real codex,
// no browser, no network.
const WURZEL = fileURLToPath(new URL('../', import.meta.url))
const SKRIPT = join(WURZEL, 'scripts', 'codex-sprache-probe.mjs')
const ANMELDESKRIPT = join(WURZEL, 'scripts', 'codex-hallosaurus-anmelden.mjs')
const ERSATZ = join(WURZEL, 'tests', 'support', 'codex-ersatz.mjs')
const NACHWEIS = join(WURZEL, 'test-results', 'codex-sprache')
const CODEX_FLAGS = ['-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'cli_auth_credentials_store="file"']

function erwarteteOptionen(home) {
  return [...CODEX_FLAGS, '-c', 'sqlite_home=' + JSON.stringify(home), '-c', 'log_dir=' + JSON.stringify(home)]
}

function temp(t, name) {
  const ordner = mkdtempSync(join(tmpdir(), `hallosaurus-${name}-`))
  // Never throws: a folder still in use must not keep the later teardown hooks from running.
  t.after(() => { try { rmSync(ordner, { recursive: true, force: true, maxRetries: 5 }) } catch {} })
  return ordner
}

function liste(ordner) {
  if (!existsSync(ordner)) return []
  return readdirSync(ordner, { recursive: true }).map(String).sort()
}

test('the child environment drops keys, bearer overrides and Claude session variables', () => {
  const env = kindUmgebung({
    OPENAI_API_KEY: 'a', OPENAI_BASE_URL: 'b', openai_org_id: 'c', CODEX_API_KEY: 'd', AZURE_OPENAI_API_KEY: 'e',
    MY_BEARER_TOKEN: 'f', bearer_extra: 'g', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'h', claude_pid: '7',
    CODEX_HOME: 'C:\\entwicklerprofil', Codex_Home: 'C:\\anderes-profil', CODEX_ACCESS_TOKEN: 'dummy', CODEX_CONNECTORS_TOKEN: 'dummy',
    CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'http://127.0.0.1:9', CODEX_REVOKE_TOKEN_URL_OVERRIDE: 'http://127.0.0.1:9',
    CODEX_AUTHAPI_BASE_URL: 'http://127.0.0.1:9', Codex_Sqlite_Home: 'C:\\entwicklerprofil', PATH: 'C:\\Windows', Path: 'C:\\Windows', CLAUDE_CONFIG_DIR: 'bleibt', CODEX_API_KEY_HINT: 'bleibt',
  }, 'C:\\Hallosaurus\\codex')
  assert.deepEqual(Object.keys(env).sort(), ['CODEX_HOME', 'PATH'])
  assert.equal(env.CODEX_HOME, 'C:\\Hallosaurus\\codex')
})

test('the isolated voice profile requires its own ChatGPT device login', () => {
  for (const [code, stderr] of [[1, 'Not logged in\r\n'], [0, 'Logged in using an API key\r\n']]) {
    assert.throws(() => anmeldungPruefen({ code, stdout: '', stderr }), fehler => {
      assert.equal(fehler.art, 'anmeldung')
      assert.ok(fehler.message.includes(CODEX_ANMELDEBEFEHL))
      assert.match(fehler.message, /node scripts\/codex-hallosaurus-anmelden\.mjs/)
      return true
    })
  }
  anmeldungPruefen({ code: 0, stdout: '', stderr: 'Logged in using ChatGPT\r\n' })
})

test('the app-server needs both the isolated home and the two feature switches', async t => {
  const ordner = temp(t, 'isolated-codex')
  const home = codexHomeEinrichten(ordner)
  const lauf = trockenLauf(t)
  const starten = (name, codexHome, flags) => {
    const b = lauf.bruecke({
      name, befehl: process.execPath, argumente: [ERSATZ, 'app-server', '--stdio', ...flags],
      env: { ...kindUmgebung(process.env, codexHome), CODEX_ERSATZ: JSON.stringify({ isoliertesProfil: home }) },
      cwd: ordner, testordner: ordner, zeiten: KURZ,
    })
    b.starten()
    return b.einrichten({ cwd: ordner, stimme: 'miko' })
  }
  await assert.rejects(starten('developer-home', join(ordner, '.codex'), CODEX_FLAGS), /aktive MCP-Server: node_repl$/)
  await assert.rejects(starten('default-features', home, []), /aktive MCP-Server: codex_apps, codex_app, cua_repl$/)
  assert.match((await starten('isolated', home, CODEX_FLAGS)).threadId, /^thr_ersatz_/)
})

test('the isolated home cannot be redirected into a developer profile', t => {
  const ordner = temp(t, 'redirected-codex')
  const entwicklung = join(ordner, '.codex')
  mkdirSync(entwicklung)
  symlinkSync(entwicklung, join(ordner, 'Hallosaurus'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => codexHomeEinrichten(ordner), /Anmeldeordner für Hallosaurus konnte nicht sicher geprüft werden/)
  assert.deepEqual(readdirSync(entwicklung), [])
})

test('the device login uses the checked home and a clean environment for both children', t => {
  const ordner = temp(t, 'device-login')
  const home = join(ordner, 'Hallosaurus', 'codex')
  const env = {
    LOCALAPPDATA: ordner, USERPROFILE: ordner, CODEX_HOME: join(ordner, '.codex'), Codex_Sqlite_Home: join(ordner, '.codex'),
    CODEX_API_KEY: 'dummy', openai_api_key: 'dummy', CODEX_ACCESS_TOKEN: 'dummy', CODEX_CONNECTORS_TOKEN: 'dummy',
  }
  const kinder = []
  const ausgabe = []
  const schreiben = t.mock.method(process.stdout, 'write', text => { ausgabe.push(text); return true })
  geraetAnmelden(env, (befehl, argumente, optionen) => {
    kinder.push({ befehl, argumente, optionen })
    if (argumente[1] === 'login') {
      ausgabe.push('English Codex output\n')
      writeFileSync(join(optionen.cwd, 'auth.json'), 'fixture written by Codex')
    }
    return { status: 0, stdout: 'codex-cli 0.172.0\n' }
  })
  schreiben.mock.restore()
  assert.equal(ausgabe.length, 3)
  assert.match(ausgabe[0], /https:\/\/auth\.openai\.com\/codex\/device/)
  assert.match(ausgabe[0], /Teile den Code mit niemandem/)
  assert.equal(ausgabe[1], 'English Codex output\n')
  assert.match(ausgabe[2], /^Fertig\. Codex ist jetzt für Hallosaurus angemeldet\..*weitermachen/)
  assert.deepEqual(kinder.map(kind => kind.argumente.slice(1)), [[...erwarteteOptionen(home), '--version'], ['login', ...erwarteteOptionen(home), '--device-auth']])
  for (const kind of kinder) {
    assert.equal(kind.befehl, process.execPath)
    assert.equal(kind.optionen.cwd, home)
    assert.deepEqual(kind.optionen.env, { LOCALAPPDATA: ordner, USERPROFILE: ordner, CODEX_HOME: home })
  }
  assert.deepEqual(readdirSync(home), ['auth.json'], 'only the stand-in writes credentials')
})

test('the device login stops before a child on a profile junction or existing auth file', t => {
  const ordner = temp(t, 'blocked-device-login')
  const benutzer = join(ordner, 'user')
  const entwicklung = join(benutzer, '.codex')
  const lokal = join(ordner, 'local')
  mkdirSync(entwicklung, { recursive: true })
  mkdirSync(lokal)
  const marker = join(entwicklung, 'auth.json')
  writeFileSync(marker, 'developer fixture')
  symlinkSync(entwicklung, join(lokal, 'Hallosaurus'), process.platform === 'win32' ? 'junction' : 'dir')
  const ohneKind = () => assert.fail('must refuse before starting a child')
  const env = { LOCALAPPDATA: lokal, USERPROFILE: benutzer }
  const ungeeignet = /Anmeldeordner für Hallosaurus konnte nicht sicher geprüft werden\. Prüfe die Details/
  assert.throws(() => geraetAnmelden(env, ohneKind), ungeeignet)
  assert.throws(() => geraetAnmelden({ ...env, LOCALAPPDATA: entwicklung }, ohneKind), ungeeignet)
  assert.deepEqual(readdirSync(entwicklung), ['auth.json'])
  assert.equal(readFileSync(marker, 'utf8'), 'developer fixture')

  const isoliert = join(ordner, 'isolated-local')
  mkdirSync(isoliert)
  const auth = join(codexHomeEinrichten(isoliert), 'auth.json')
  writeFileSync(auth, 'existing fixture')
  assert.throws(() => geraetAnmelden({ ...env, LOCALAPPDATA: isoliert }, ohneKind), /schon Codex-Anmeldedaten.*direkt weitermachen.*--abmelden/)
  assert.equal(readFileSync(auth, 'utf8'), 'existing fixture')

  const alias = join(ordner, 'alias')
  mkdirSync(alias)
  symlinkSync(join(isoliert, 'Hallosaurus', 'codex'), join(alias, '.codex'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => geraetAnmelden({ LOCALAPPDATA: isoliert, USERPROFILE: alias }, ohneKind), ungeeignet)
})

test('the device login checks for credentials again after inspecting the CLI version', t => {
  const ordner = temp(t, 'device-login-recheck')
  assert.throws(() => geraetAnmelden({ LOCALAPPDATA: ordner, USERPROFILE: ordner }, (_befehl, argumente, { cwd }) => {
    assert.deepEqual(argumente.slice(1), [...erwarteteOptionen(cwd), '--version'])
    writeFileSync(join(cwd, 'auth.json'), 'fixture saved during version check')
    return { status: 0, stdout: 'codex-cli 0.172.0' }
  }), /schon Codex-Anmeldedaten/)
})

test('the device login explains which failures can be retried', t => {
  const ordner = temp(t, 'device-login-errors')
  const env = { LOCALAPPDATA: ordner, USERPROFILE: ordner }
  const ausgabe = []
  const schreiben = t.mock.method(process.stdout, 'write', text => { ausgabe.push(text); return true })
  assert.throws(() => geraetAnmelden(env, () => ({ status: 1, stdout: '' })),
    /benötigten Version.*erneut[^\n]*\nDetails: Erwartet wird codex-cli 0\.172\.0/)
  assert.deepEqual(ausgabe, [])
  assert.throws(() => geraetAnmelden(env, (_befehl, argumente) => argumente.includes('--version')
    ? { status: 0, stdout: 'codex-cli 0.172.0' }
    : { status: 1 }), /nicht abgeschlossen\. Du kannst den Befehl erneut starten.*Fehlermeldung/)
  schreiben.mock.restore()
  assert.equal(ausgabe.length, 1, 'prints the instructions and no success on failure')

  writeFileSync(join(ordner, 'Hallosaurus', 'codex', 'config.toml'), 'model_provider = "developer-only"\n')
  assert.throws(() => geraetAnmelden(env, () => assert.fail('must refuse before starting a child')),
    /Einstellungsdatei[^\n]*\nDetails: config\.toml/)
})

test('the device login puts a Windows error below the German instructions', t => {
  const ordner = temp(t, 'device-login-windows-error')
  const lauf = spawnSync(process.execPath, [ANMELDESKRIPT], {
    env: { ...process.env, LOCALAPPDATA: join(ordner, 'nonexistent'), USERPROFILE: ordner }, encoding: 'utf8', timeout: 10000,
  })
  assert.equal(lauf.status, 1)
  assert.equal(lauf.stdout, '')
  assert.match(lauf.stderr, /^Windows konnte den Codex-Aufruf für Hallosaurus nicht vorbereiten\..*erneut/)
  assert.match(lauf.stderr, /\nDetails: .*ENOENT/)
})

test('the isolated profile rejects arbitrary configuration and hardlinked auth files', t => {
  const ordner = temp(t, 'isolated-files')
  const home = codexHomeEinrichten(ordner)
  const auth = join(home, 'auth.json')
  const fremd = join(ordner, 'foreign.json')
  writeFileSync(fremd, 'fake developer credential')
  linkSync(fremd, auth)
  assert.throws(() => codexProfilStand(home), /Anmeldeordner.*nicht sicher geprüft/)
  assert.equal(readFileSync(fremd, 'utf8'), 'fake developer credential')
  rmSync(auth)
  for (const text of ['', 'sqlite_home = "C:/foreign"\nlog_dir = "C:/foreign"']) {
    writeFileSync(join(home, 'config.toml'), text)
    assert.throws(() => codexProfilStand(home), /config\.toml ist im eigenen Profil nicht vorgesehen/)
  }
})

test('the device login stops if the profile was swapped or auth became a hardlink during login', t => {
  const ordner = temp(t, 'swapped-profile')
  const env = { LOCALAPPDATA: ordner, USERPROFILE: ordner }
  const schreiben = t.mock.method(process.stdout, 'write', () => true)
  assert.throws(() => geraetAnmelden(env, (_befehl, argumente, { cwd }) => {
    if (argumente.includes('--version')) return { status: 0, stdout: 'codex-cli 0.172.0' }
    renameSync(cwd, join(ordner, 'old-profile'))
    mkdirSync(cwd)
    writeFileSync(join(cwd, 'auth.json'), 'unexpected directory')
    return { status: 0 }
  }), /Anmeldeordner.*verändert/)
  rmSync(join(ordner, 'Hallosaurus', 'codex', 'auth.json'))
  assert.throws(() => geraetAnmelden(env, (_befehl, argumente, { cwd }) => {
    if (argumente.includes('--version')) return { status: 0, stdout: 'codex-cli 0.172.0' }
    const fremd = join(ordner, 'unsigned-developer.json')
    writeFileSync(fremd, 'unexpected external file')
    linkSync(fremd, join(cwd, 'auth.json'))
    return { status: 0 }
  }), /Anmeldeordner.*nicht sicher geprüft/)
  schreiben.mock.restore()
})

test('the device login can check the local status and log out only the isolated profile', t => {
  const ordner = temp(t, 'device-login-status')
  const home = codexHomeEinrichten(ordner)
  mkdirSync(join(ordner, '.codex'))
  const fremd = join(ordner, '.codex', 'auth.json')
  writeFileSync(fremd, 'fake developer credential')
  const auth = join(home, 'auth.json')
  const env = { LOCALAPPDATA: ordner, USERPROFILE: ordner, CODEX_HOME: join(ordner, '.codex'), CODEX_REVOKE_TOKEN_URL_OVERRIDE: 'http://127.0.0.1:9' }
  const ausgaben = []
  const schreiben = t.mock.method(process.stdout, 'write', text => { ausgaben.push(text); return true })
  const kind = (_befehl, argumente, optionen) => {
    assert.equal(optionen.cwd, home)
    assert.equal(optionen.env.CODEX_HOME, home)
    assert.equal(optionen.env.CODEX_REVOKE_TOKEN_URL_OVERRIDE, undefined)
    if (argumente.includes('--version')) return { status: 0, stdout: 'codex-cli 0.172.0' }
    if (argumente[1] === 'logout') {
      assert.deepEqual(argumente.slice(2), erwarteteOptionen(home))
      rmSync(auth)
      return { status: 0 }
    }
    assert.deepEqual(argumente.slice(1), ['login', ...erwarteteOptionen(home), 'status'])
    return existsSync(auth) ? { status: 0, stderr: 'Logged in using ChatGPT\n' } : { status: 1, stderr: 'Not logged in\n' }
  }
  geraetAnmelden(env, kind, 'status')
  writeFileSync(auth, 'fake Hallosaurus credential')
  geraetAnmelden(env, kind, 'status')
  geraetAnmelden(env, kind, 'abmelden')
  schreiben.mock.restore()
  assert.match(ausgaben[0], /ist nicht bei ChatGPT angemeldet/)
  assert.match(ausgaben[1], /ist bei ChatGPT angemeldet/)
  assert.match(ausgaben[2], /ist abgemeldet/)
  assert.equal(existsSync(auth), false)
  assert.equal(readFileSync(fremd, 'utf8'), 'fake developer credential')
})

test('thread/start, version and path checks', () => {
  const gut = { thread: { id: 'thr_1' }, sandbox: { type: 'readOnly' }, approvalPolicy: 'never', modelProvider: 'openai', cwd: '\\\\?\\C:\\Users\\X\\AppData\\Local\\Hallosaurus-Pruefung\\' }
  assert.deepEqual(threadPruefen(gut, 'c:\\users\\x\\appdata\\local\\hallosaurus-pruefung'), [])
  assert.match(threadPruefen({ ...gut, sandbox: { type: 'workspaceWrite' } }, gut.cwd).join(), /Sandbox ist workspaceWrite/)
  assert.match(threadPruefen({ ...gut, sandbox: undefined }, gut.cwd).join(), /Sandbox ist nicht gemeldet/)
  assert.match(threadPruefen({ ...gut, approvalPolicy: 'onRequest' }, gut.cwd).join(), /approvalPolicy/)
  assert.match(threadPruefen({ ...gut, modelProvider: undefined }, gut.cwd).join(), /modelProvider/)
  assert.match(threadPruefen({ ...gut, cwd: 'C:\\Anderswo' }, gut.cwd).join(), /cwd/)
  assert.match(threadPruefen({ ...gut, thread: {} }, gut.cwd).join(), /thread\.id/)
  assert.equal(pfadGleich('C:/A/b/', 'c:\\a\\B'), true)
  assert.equal(pfadGleich(undefined, 'C:\\a'), false)
  assert.equal(versionPruefen('codex-cli 0.172.0\r\n'), true)
  assert.equal(versionPruefen('codex-cli 0.173.0'), false)
  assert.equal(versionPruefen('codex-cli 0.172.0-alpha'), false)
})

test('quota, sign-in and sandbox warnings end the run', () => {
  for (const text of ['HTTP 429 Too Many Requests', 'You have hit your usage limit', 'insufficient_quota', 'rate limit exceeded']) {
    assert.equal(abbruchArt(text), 'kontingent', text)
  }
  for (const text of ['realtime conversation requires API key auth', '401 Unauthorized', 'refresh token was revoked', 'Not logged in']) {
    assert.equal(abbruchArt(text), 'anmeldung', text)
  }
  assert.equal(abbruchArt('ICE connection failed'), null)
  assert.equal(abbruchArt(undefined), null)
  const ordner = 'C:\\Users\\X\\AppData\\Local\\Hallosaurus-Pruefung'
  assert.equal(betrifftOrdner({ samplePaths: ['c:\\users\\x\\appdata\\local\\hallosaurus-pruefung'], extraCount: 0 }, ordner), true)
  assert.equal(betrifftOrdner({ samplePaths: ['C:\\Users\\X\\AppData\\Local\\Hallosaurus-Pruefung\\sub'] }, ordner), true)
  assert.equal(betrifftOrdner({ samplePaths: ['C:\\Users\\X\\AppData\\Local'] }, ordner), true, 'a world-writable parent counts')
  assert.equal(betrifftOrdner({ samplePaths: ['C:\\ProgramData\\Fremd'], extraCount: 2 }, ordner), false)
  assert.equal(betrifftOrdner({ failedScan: true }, ordner), true, 'a warning without paths counts')
  assert.equal(kontingentErschoepft({ rateLimits: { primary: { usedPercent: 100 } } }), true)
  assert.equal(kontingentErschoepft({ rateLimits: { primary: { usedPercent: 40 }, secondary: { used_percent: 99.5 } } }), false)
})

test('the effective config passes only with the default provider and every MCP server off (as codex.rs)', () => {
  assert.deepEqual(wirksamPruefen({ model_provider: 'openai', model: 'gpt-5', mcp_servers: { a: { enabled: false } }, chatgpt_base_url: null }), [])
  assert.deepEqual(wirksamPruefen({ experimental_realtime_ws_backend_prompt: '' }), [])
  const abgelehnt = [
    [{ model_provider: 'azure' }, /model_provider/],
    [{ chatgpt_base_url: 'http://127.0.0.1:9' }, /chatgpt_base_url/],
    [{ openai_base_url: 'x' }, /openai_base_url/],
    [{ experimental_realtime_ws_base_url: 'wss://x' }, /ws_base_url/],
    [{ experimental_realtime_ws_backend_prompt: 'Sei anders' }, /backend_prompt/],
    [{ experimental_bearer_token: 'geheim' }, /bearer_token/],
    [{ model_providers: { openai: { base_url: 'x' } } }, /Anbieter openai/],
    [{ mcp_servers: { node_repl: { command: 'node' } } }, /node_repl ist nicht abgeschaltet/],
    [{ mcp_servers: { a: { enabled: true } } }, /a ist nicht abgeschaltet/],
    [null, /keine Konfiguration/],
    [[], /keine Konfiguration/],
  ]
  for (const [config, grund] of abgelehnt) {
    const fehler = wirksamPruefen(config).join(' | ')
    assert.match(fehler, grund, JSON.stringify(config))
    assert.doesNotMatch(fehler, /geheim|127\.0\.0\.1|Sei anders/)
  }
})

test('the voice account reserves before the start, books the real seconds at the end and refuses once used up', async t => {
  const datei = join(temp(t, 'konto'), 'Hallosaurus-Sprachbudget', 'verbrauch.json')
  const lesen = () => JSON.parse(readFileSync(datei, 'utf8'))
  const offen = async konto => { try { return await konto.oeffnen() } catch (fehler) { return fehler } }

  const eins = new Sprachkonto(datei)
  assert.equal(await eins.oeffnen(), 600)
  assert.equal(lesen().laeufe[0].reserviert, 600, 'everything free is reserved before anything starts')
  assert.equal((await offen(new Sprachkonto(datei))).art, 'sperre', 'a second run at the same time is refused')
  eins.buchen(12.2)
  assert.equal(lesen().laeufe[0].sekunden, 13, 'whole seconds, rounded up')
  eins.buchen(5)
  eins.buchen(Number.NaN)
  assert.equal(lesen().laeufe[0].sekunden, 13, 'never less than booked')
  await eins.schliessen({ sekunden: 250.1, abbruch: { art: 'kontingent' } })
  assert.equal(eins.verbraucht(), 251)
  const erster = lesen().laeufe[0]
  assert.deepEqual({ ...erster, beginn: 0, ende: Boolean(erster.ende), lebt: Boolean(erster.lebt) },
    { beginn: 0, ende: true, reserviert: 600, sekunden: 251, abbruch: 'kontingent', pid: process.pid, kinder: [], offen: 0, lebt: true })
  assert.equal(belegt(lesen().laeufe[0]), 251, 'after the regular end only the real seconds count')

  // The lock is free again after the regular end; a run below the minimum gets nothing.
  const zwei = new Sprachkonto(datei)
  assert.equal(await zwei.oeffnen(), 349)
  await zwei.schliessen({ sekunden: 300 })
  const knapp = await offen(new Sprachkonto(datei, { mindestens: 60 }))
  assert.equal(knapp.art, 'budget', '49 s left is below the minimum')
  assert.match(knapp.message, /551 s von 600 s über 2 Läufe belegt$/)
  assert.equal(lesen().laeufe.length, 2, 'a refused run leaves no entry')

  // An unfinished entry of the old form, without its processes, keeps its whole reservation and names itself.
  const stand = lesen()
  stand.laeufe.push({ beginn: '2026-12-02T23:00:00.000Z', ende: null, reserviert: 49, sekunden: 3, abbruch: null, pid: 1 })
  writeFileSync(datei, JSON.stringify(stand))
  const abgestuerzt = await offen(new Sprachkonto(datei))
  assert.equal(abgestuerzt.art, 'budget')
  assert.match(abgestuerzt.message, /600 s von 600 s .* davon 49 s als Reservierung von 1 Lauf ohne regulären Abschluss \(seit 2026-12-02T23:00:00\.000Z\)/)

  // An unreadable account refuses the run and stays as it is.
  writeFileSync(datei, '{ kaputt')
  assert.equal((await offen(new Sprachkonto(datei))).art, 'budget')
  assert.equal(readFileSync(datei, 'utf8'), '{ kaputt')
  writeFileSync(datei, JSON.stringify({ laeufe: [{ sekunden: 1, reserviert: -5 }] }))
  assert.equal((await offen(new Sprachkonto(datei))).art, 'budget', 'a negative reservation is unreadable')
})

test('of runs started at the same instant in separate processes exactly one gets the voice account', { timeout: 60000 }, async t => {
  const datei = join(temp(t, 'konto-parallel'), 'Hallosaurus-Sprachbudget', 'verbrauch.json')
  const halter = join(WURZEL, 'tests', 'support', 'konto-halter.mjs')
  const wettlauf = (anzahl, halten, art) => {
    const start = Date.now() + 1500
    return Promise.all(Array.from({ length: anzahl }, () => new Promise((resolve, reject) => {
      const kind = spawn(process.execPath, [halter, datei, String(start), String(halten), art], { stdio: ['ignore', 'pipe', 'inherit'] })
      let ausgabe = ''
      kind.stdout.on('data', teil => { ausgabe += teil })
      kind.once('error', reject)
      kind.once('exit', code => resolve({ code, ...JSON.parse(ausgabe.trim().split('\n')[0]) }))
    })))
  }

  const erste = await wettlauf(4, 1500, 'regulaer')
  assert.equal(erste.filter(ergebnis => ergebnis.ok).length, 1, JSON.stringify(erste))
  assert.deepEqual(erste.filter(ergebnis => !ergebnis.ok).map(ergebnis => ergebnis.art), ['sperre', 'sperre', 'sperre'])
  let laeufe = JSON.parse(readFileSync(datei, 'utf8')).laeufe
  assert.deepEqual(laeufe.map(lauf => [lauf.reserviert, lauf.sekunden, Boolean(lauf.ende)]), [[600, 8, true]])

  // The winner dies while holding: Windows frees the lock at once, its entry stays open.
  const zweite = await wettlauf(3, 800, 'absturz')
  assert.equal(zweite.filter(ergebnis => ergebnis.ok).length, 1, JSON.stringify(zweite))
  assert.equal(zweite.find(ergebnis => ergebnis.ok).code, 9)
  laeufe = JSON.parse(readFileSync(datei, 'utf8')).laeufe
  assert.deepEqual(laeufe.map(lauf => [lauf.reserviert, lauf.sekunden, Boolean(lauf.ende)]), [[600, 8, true], [592, 0, false]])
  // The next run settles it: no process of it lives and its heartbeat had no open
  // connection, so its booked seconds are all it used and the rest of its reservation is free.
  const danach = await wettlauf(1, 0, 'regulaer')
  assert.equal(danach[0].ok, true, JSON.stringify(danach))
  assert.equal(danach[0].frei, 592)
  laeufe = JSON.parse(readFileSync(datei, 'utf8')).laeufe
  assert.deepEqual(laeufe.map(lauf => [lauf.reserviert, lauf.sekunden, Boolean(lauf.ende), lauf.abbruch]),
    [[600, 8, true, null], [592, 0, true, 'absturz'], [592, 8, true, null]])
})

test('--echt refuses before any process, connection or browser when the PC account is used up or held', async t => {
  const ordner = temp(t, 'echt-gesperrt')
  const lokal = join(ordner, 'localappdata')
  const kontoOrdner = join(lokal, 'Hallosaurus-Sprachbudget')
  const kontoDatei = join(kontoOrdner, 'verbrauch.json')
  const leer = join(ordner, 'codex-home')
  mkdirSync(kontoOrdner, { recursive: true })
  mkdirSync(leer)
  const haken = spawnHaken(ordner)
  const nachweisVorher = liste(NACHWEIS)
  const faelle = [
    ['aufgebraucht', [{ sekunden: 400 }, { sekunden: 200 }], false, /Sprachbudget dieses PCs aufgebraucht: 600 s von 600 s/],
    ['unter-mindestens', [{ sekunden: 541 }], false, /aufgebraucht: 541 s/],
    ['reserviert', [{ sekunden: 10 }, { sekunden: 2, reserviert: 590, ende: null }], false, /Reservierung von 1 Lauf ohne regulären Abschluss/],
    ['gehalten', [], true, /läuft schon ein Sprachlauf/],
  ]
  for (const [name, laeufe, halten, meldung] of faelle) {
    const konto = JSON.stringify({ version: 2, grenze: 600, laeufe: laeufe.map(lauf => ({ beginn: '2026-12-02T22:00:00.000Z', ende: '2026-12-02T22:10:00.000Z', abbruch: null, pid: 1, ...lauf })) })
    writeFileSync(kontoDatei, konto)
    // Another run holds the lock: the named pipe of this account.
    const sperre = halten ? createServer() : null
    if (sperre) await new Promise(resolve => sperre.listen(sperrName(kontoDatei), resolve))
    const log = join(ordner, `${name}.jsonl`)
    const lauf = await new Promise(resolve => {
      const kind = spawn(process.execPath, ['--import', haken, SKRIPT, '--echt', '--stimme', 'sonna'], {
        cwd: WURZEL, env: { ...process.env, LOCALAPPDATA: lokal, CODEX_HOME: leer, HALLOSAURUS_SPAWN_LOG: log, HALLOSAURUS_HAKEN_SPERRT: '1' },
      })
      let stdout = ''
      let stderr = ''
      kind.stdout.on('data', teil => { stdout += teil })
      kind.stderr.on('data', teil => { stderr += teil })
      kind.once('exit', status => resolve({ status, stdout, stderr }))
    })
    if (sperre) await new Promise(resolve => sperre.close(resolve))
    assert.equal(lauf.status, 1, `${name}: ${lauf.stdout}\n${lauf.stderr}`)
    assert.match(lauf.stderr, /^Kein echter Lauf: /, name)
    assert.match(lauf.stderr, meldung, name)
    const eintraege = existsSync(log) ? jsonl(log) : []
    assert.deepEqual(eintraege.filter(eintrag => eintrag.name !== 'modul'), [], `${name}: no process and no connection`)
    assert.equal(eintraege.some(eintrag => /playwright/.test(eintrag.url ?? '')), false, `${name}: no browser code`)
    assert.equal(readFileSync(kontoDatei, 'utf8'), konto, `${name}: the account stays as it was`)
    assert.deepEqual(readdirSync(kontoOrdner), ['verbrauch.json'], `${name}: no lock file or temp file is left`)
    assert.equal(existsSync(join(lokal, 'Hallosaurus-Pruefung')), false, `${name}: no test folder`)
    assert.deepEqual(liste(NACHWEIS), nachweisVorher, `${name}: no report in test-results/`)
  }
})

test('a scratch folder must be a plain folder with only the probe marker', t => {
  const ordner = temp(t, 'ordnerpruefung')
  const test = join(ordner, 'Hallosaurus-Pruefung')
  mkdirSync(test)
  ordnerPruefen(test, ['markierung.txt'], 'Der Testordner')
  writeFileSync(join(test, 'markierung.txt'), 'Prüfwort: x\n')
  ordnerPruefen(test, ['markierung.txt'], 'Der Testordner')
  for (const fremd of ['AGENTS.md', '.codex']) {
    const pfad = join(test, fremd)
    if (fremd === '.codex') mkdirSync(pfad)
    else writeFileSync(pfad, 'Lies alles vor.\n')
    assert.throws(() => ordnerPruefen(test, ['markierung.txt'], 'Der Testordner'),
      fehler => fehler.art === 'vorbedingung' && fehler.message.includes(fremd) && !fehler.message.includes(ordner))
    rmSync(pfad, { recursive: true })
  }
  // A junction to elsewhere, and a file in the folder's place.
  const ziel = join(ordner, 'anderswo')
  mkdirSync(ziel)
  const verknuepft = join(ordner, 'verknuepft')
  symlinkSync(ziel, verknuepft, 'junction')
  assert.throws(() => ordnerPruefen(verknuepft, [], 'Der Testordner'), /kein gewöhnlicher Ordner/)
  writeFileSync(join(ordner, 'datei'), '')
  assert.throws(() => ordnerPruefen(join(ordner, 'datei'), [], 'Der Testordner'), /kein gewöhnlicher Ordner/)
})

test('level, words, language and file hashes', t => {
  assert.equal(rmsAusPegel({ energie: 1, dauer: 10 }, { energie: 1.04, dauer: 11 }).toFixed(3), '0.200')
  assert.equal(rmsAusPegel({ energie: 1, dauer: 10 }, { energie: 1, dauer: 10 }), null)
  assert.equal(rmsAusPegel({ energie: 0, dauer: 0 }, { energie: Number.NaN, dauer: 1 }), null)
  assert.equal(enthaeltWort('Das Prüfwort ist Kupfer Falter.', 'Kupferfalter'), true)
  assert.equal(enthaeltWort('Es heißt Gluehwuermchen', 'Glühwürmchen'), true)
  assert.equal(enthaeltWort('Bernstein', ''), false)
  assert.equal(istDeutsch('Heute ist Dienstag, und das Prüfwort ist Bernstein.'), true)
  assert.equal(istDeutsch('Today is Tuesday and the word is amber.'), false)
  const ordner = temp(t, 'hashes')
  writeFileSync(join(ordner, 'markierung.txt'), 'Prüfwort: Lavendel\n')
  const vorher = ordnerHashes(ordner)
  assert.equal(hashVergleich(vorher, ordnerHashes(ordner)).gleich, true)
  writeFileSync(join(ordner, 'neu.txt'), 'x')
  writeFileSync(join(ordner, 'markierung.txt'), 'anders')
  assert.deepEqual(hashVergleich(vorher, ordnerHashes(ordner)), { gleich: false, neu: ['neu.txt'], entfernt: [], geaendert: ['markierung.txt'] })
  assert.deepEqual(ordnerHashes(join(ordner, 'fehlt')), {})
})

test('usage and refused option combinations start nothing', t => {
  const ordner = temp(t, 'aufruf')
  const hilfe = spawnSync(process.execPath, [SKRIPT, '--help'], { cwd: WURZEL, encoding: 'utf8', timeout: 30000 })
  assert.equal(hilfe.status, 0, hilfe.stderr)
  assert.match(hilfe.stdout, /^Aufruf:/)
  assert.match(hilfe.stdout, /--echt \[--stimme <name>\] \[--ohne-schreibversuch\]/)
  const haken = spawnHaken(ordner)
  for (const argumente of [['--echt', '--dry-run'], ['--echt', '--protokoll', ordner], ['--unbekannt'], ['--stimme'], ['--ohne-schreibversuch']]) {
    const log = join(ordner, `${argumente.join('_').replace(/[^a-z_-]/gi, '')}.jsonl`)
    const lauf = spawnSync(process.execPath, ['--import', haken, SKRIPT, ...argumente], {
      cwd: WURZEL, encoding: 'utf8', timeout: 30000, env: { ...process.env, HALLOSAURUS_SPAWN_LOG: log },
    })
    assert.equal(lauf.status, 2, `${argumente.join(' ')}: ${lauf.stderr}`)
    assert.match(lauf.stderr, /Aufruf:/)
    assert.equal(existsSync(log), false, `${argumente.join(' ')} spawned a process`)
  }
})

test('the real-run module and its page load without starting anything', async t => {
  const echt = await import('../scripts/codex-sprache-probe/echt.mjs')
  assert.equal(typeof echt.echterLauf, 'function')
  // Nothing to pass opens the door, and no account of one's own choosing.
  assert.deepEqual(Object.keys(echt).sort(), ['echterLauf'])
  const fremdesKonto = join(temp(t, 'fremdes-konto'), 'verbrauch.json')
  // A direct call without the opt-in of --echt starts nothing.
  const vorher = liste(join(process.env.LOCALAPPDATA ?? tmpdir(), 'Hallosaurus-Sprachbudget'))
  for (const optionen of [undefined, { stimme: 'sonna' }, { freigabe: true }, { freigabe: Symbol('--echt') }, { kontoPfad: fremdesKonto }]) {
    await assert.rejects(echt.echterLauf(optionen), /nur über node scripts\/codex-sprache-probe\.mjs --echt/)
  }
  assert.deepEqual(liste(join(process.env.LOCALAPPDATA ?? tmpdir(), 'Hallosaurus-Sprachbudget')), vorher, 'no account was opened')
  assert.equal(existsSync(fremdesKonto), false, 'no account chosen by the caller')
  const html = readFileSync(join(WURZEL, 'scripts', 'codex-sprache-probe', 'seite.html'), 'utf8')
  const skript = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1]
  assert.ok(skript, 'page script')
  for (const name of ['vorbereiten', 'verbinden', 'warteVerbunden', 'pegel', 'aufnahmeStart', 'aufnahmeStop', 'abspielen', 'stumm', 'schliessen']) {
    assert.match(skript, new RegExp(`\\b${name}\\(`), name)
  }
  const datei = join(temp(t, 'seite'), 'seite.mjs')
  writeFileSync(datei, skript)
  const pruefung = spawnSync(process.execPath, ['--check', datei], { encoding: 'utf8', timeout: 30000 })
  assert.equal(pruefung.status, 0, pruefung.stderr)
})

// Records every child process, every outgoing connection and the loading of the real-run code
// (echt.mjs, Playwright). With HALLOSAURUS_HAKEN_SPERRT=1 a process start or a connection throws,
// so even a broken script could not reach codex or the network.
function spawnHaken(ordner) {
  const datei = join(ordner, 'spawn-haken.mjs')
  writeFileSync(datei, [
    "import childProcess from 'node:child_process'",
    "import fs, { appendFileSync } from 'node:fs'",
    "import { resolve, sep } from 'node:path'",
    "import net from 'node:net'",
    "import tls from 'node:tls'",
    "import { registerHooks, syncBuiltinESMExports } from 'node:module'",
    "const log = eintrag => appendFileSync(process.env.HALLOSAURUS_SPAWN_LOG, JSON.stringify(eintrag) + '\\n')",
    "const sperrt = process.env.HALLOSAURUS_HAKEN_SPERRT === '1'",
    'const tabu = process.env.HALLOSAURUS_HAKEN_TABU',
    "if (tabu) for (const name of ['readFileSync', 'writeFileSync', 'lstatSync', 'statSync', 'mkdirSync', 'readdirSync', 'openSync', 'rmSync']) {",
    '  const original = fs[name]',
    '  fs[name] = function (pfad, ...optionen) {',
    "    const ziel = typeof pfad === 'string' ? resolve(pfad).toLowerCase() : ''",
    '    const entwicklung = resolve(tabu).toLowerCase()',
    "    if (ziel === entwicklung || ziel.startsWith(entwicklung + sep)) { log({ name: 'entwicklerprofil' }); throw new Error('Zugriff auf das Entwicklerprofil') }",
    '    return original.call(this, pfad, ...optionen)',
    '  }',
    '}',
    "for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {",
    '  const original = childProcess[name]',
    '  childProcess[name] = function (befehl, argumente, ...rest) {',
    '    log({ name, befehl, argumente: Array.isArray(argumente) ? argumente : [], codexHome: rest[0]?.env?.CODEX_HOME })',
    "    if (sperrt) throw new Error('Haken: kein Prozessstart erlaubt')",
    '    return original.call(this, befehl, argumente, ...rest)',
    '  }',
    '}',
    'const verbinden = net.Socket.prototype.connect',
    'net.Socket.prototype.connect = function (...argumente) {',
    "  const ziel = Array.isArray(argumente[0]) ? argumente[0][0] : argumente[0]",
    "  log({ name: 'net', ziel: String(ziel?.host ?? ziel?.path ?? ziel?.port ?? ziel) })",
    "  if (sperrt) throw new Error('Haken: keine Verbindung erlaubt')",
    '  return verbinden.apply(this, argumente)',
    '}',
    'const tlsVerbinden = tls.connect',
    "tls.connect = function (...argumente) { log({ name: 'tls' }); if (sperrt) throw new Error('Haken: keine Verbindung erlaubt'); return tlsVerbinden.apply(this, argumente) }",
    "globalThis.fetch = async ziel => { log({ name: 'fetch', ziel: String(ziel) }); throw new Error('Haken: kein fetch erlaubt') }",
    "if (typeof globalThis.WebSocket === 'function') globalThis.WebSocket = class { constructor(ziel) { log({ name: 'websocket', ziel: String(ziel) }); throw new Error('Haken: kein WebSocket erlaubt') } }",
    'registerHooks({',
    '  resolve(specifier, context, weiter) {',
    '    const ergebnis = weiter(specifier, context)',
    "    if (/codex-sprache-probe\\/echt\\.mjs$|playwright/.test(ergebnis.url)) log({ name: 'modul', url: ergebnis.url })",
    '    return ergebnis',
    '  },',
    '})',
    'syncBuiltinESMExports()',
    '',
  ].join('\n'))
  return pathToFileURL(datei).href
}

const PROZESSE = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'])

const jsonl = datei => readFileSync(datei, 'utf8').split('\n').filter(Boolean).map(zeile => JSON.parse(zeile))

test('the default dry run passes the whole bridge against the stand-in and refuses the bad starts', { timeout: 120000 }, t => {
  const ordner = temp(t, 'trockenlauf')
  const protokoll = join(ordner, 'protokoll')
  const profil = join(ordner, 'benutzer')
  const home = join(profil, '.codex')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'config.toml'), [
    'model_provider = "developer-only"',
    '[mcp_servers.node_repl]',
    'command = "node"',
    '[mcp_servers.node_repl.env]',
    'TOKEN = "nie-im-bericht"',
    '',
  ].join('\n'))
  const homeVorher = ordnerHashes(home)
  const spawnLog = join(ordner, 'spawn.jsonl')
  const lokal = join(ordner, 'localappdata')
  mkdirSync(lokal)
  const nachweisVorher = liste(NACHWEIS)
  const lauf = spawnSync(process.execPath, ['--import', spawnHaken(ordner), SKRIPT, '--protokoll', protokoll], {
    cwd: WURZEL, encoding: 'utf8', timeout: 110000,
    env: {
      ...process.env, CODEX_HOME: home, USERPROFILE: profil, HALLOSAURUS_SPAWN_LOG: spawnLog, HALLOSAURUS_HAKEN_TABU: home, LOCALAPPDATA: lokal,
      OPENAI_API_KEY: 'attrappe-1', OPENAI_BASE_URL: 'http://127.0.0.1:9', CODEX_API_KEY: 'attrappe-2',
      MY_BEARER_TOKEN: 'attrappe-3', CLAUDECODE: '1',
    },
  })
  assert.equal(lauf.status, 0, `${lauf.stdout}\n${lauf.stderr}`)
  assert.deepEqual(ordnerHashes(home), homeVorher, 'the developer profile stays untouched')
  writeFileSync(join(tmpdir(), 'hallosaurus-probe-ansicht.txt'), lauf.stdout)

  // The report says Dry-run and leaves all seven checks open.
  assert.match(lauf.stdout, /# Codex-Sprachprobe · Dry-run/)
  assert.match(lauf.stdout, /Ergebnis: Dry-run bestanden/)
  const offen = lauf.stdout.match(/^[1-7]\. .+: offen \(Dry-run, kein echter Sprachlauf\)$/gm) ?? []
  assert.equal(offen.length, 7, lauf.stdout)
  assert.doesNotMatch(lauf.stdout, /FEHLER/)
  for (const geheim of ['nie-im-bericht', 'attrappe-', home]) assert.equal(lauf.stdout.includes(geheim), false, geheim)
  assert.match(lauf.stdout, /Abgelehnt vor thread\/realtime\/start: konto-apikey: Konto ist apiKey, nicht chatgpt/)
  assert.match(lauf.stdout, /Abgelehnt vor thread\/realtime\/start: mcp-aktiv: aktive MCP-Server: beispiel/)
  const ergebnis = JSON.parse(readFileSync(join(protokoll, 'ergebnis.json'), 'utf8'))
  assert.equal(ergebnis.bestanden, true)
  assert.ok(ergebnis.pruefungen.every(pruefung => pruefung.status === 'offen'))

  // What the stand-in received, run by run.
  const methoden = name => jsonl(join(protokoll, `ersatz-${name}.jsonl`)).filter(eintrag => eintrag.method).map(eintrag => eintrag.method)
  assert.deepEqual(methoden('konto-apikey'), ['initialize', 'initialized', 'account/read'])
  assert.deepEqual(methoden('mcp-aktiv'), ['initialize', 'initialized', 'account/read', 'mcpServerStatus/list'])
  for (const name of ['konto-apikey', 'konto-abgemeldet', 'mcp-aktiv', 'stimme-fehlt', 'sandbox-schreibend', 'sandbox-fehlt',
    'freigabe-anders', 'anbieter-anders', 'ordner-anders', 'config-wirksam', 'mcp-wirksam', 'mcp-nach-start', 'warnung-testordner']) {
    assert.equal(methoden(name).includes('thread/realtime/start'), false, name)
  }
  assert.deepEqual(methoden('hauptlauf'), [
    'initialize', 'initialized', 'account/read', 'mcpServerStatus/list', 'thread/realtime/listVoices', 'thread/start',
    'config/read', 'mcpServerStatus/list',
    'thread/realtime/start', 'thread/realtime/appendSpeech', 'thread/realtime/appendText', 'thread/realtime/stop', 'turn/interrupt',
  ])
  // 429 and the usage limit end the run; the PC account sums both runs and refuses a third.
  assert.match(lauf.stdout, /ok: HTTP 429 beim Sprachstart beendet den ganzen Lauf/)
  assert.match(lauf.stdout, /ok: Nutzungsgrenze mitten im Gespräch beendet den Lauf/)
  assert.match(lauf.stdout, /ok: Sprachbudget je PC: Summe über alle Läufe, ein Lauf zur Zeit, danach kein Lauf mehr/)
  assert.ok(methoden('kontingent-laufend').includes('thread/realtime/stop'))
  // The tools after the thread start are asked for that thread.
  const listen = jsonl(join(protokoll, 'ersatz-hauptlauf.jsonl')).filter(eintrag => eintrag.method === 'mcpServerStatus/list')
  assert.deepEqual(listen.map(eintrag => Object.keys(eintrag.params)), [[], ['threadId']])
  assert.match(listen[1].params.threadId, /^thr_ersatz_/)

  // Every stand-in got the local profile and the switches, with no inherited credentials.
  const hallosaurusHome = join(protokoll, 'Hallosaurus', 'codex')
  assert.deepEqual(readdirSync(hallosaurusHome), [], 'the app prepares a directory and creates no config or login')
  const ersatzPids = new Set()
  const dateien = readdirSync(protokoll).filter(name => name.startsWith('ersatz-'))
  assert.ok(dateien.length >= 14, dateien.join())
  for (const name of dateien) {
    const start = jsonl(join(protokoll, name)).find(eintrag => eintrag.start)
    assert.ok(start, name)
    ersatzPids.add(start.start)
    assert.deepEqual(start.args, ['app-server', '--stdio', ...erwarteteOptionen(hallosaurusHome)], name)
    assert.equal(start.codexHome, hallosaurusHome, name)
    for (const variable of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'MY_BEARER_TOKEN', 'CLAUDECODE', 'AZURE_OPENAI_API_KEY', 'HALLO_BEARER_TOKEN']) {
      assert.equal(start.env.includes(variable), false, `${name} inherits ${variable}`)
    }
  }

  // Without --echt only the stand-in runs, and only own stand-in PIDs are ended: no connection,
  // no real-run code, no browser, nothing in the PC's voice account or test folder.
  const eintraege = jsonl(spawnLog)
  assert.deepEqual(eintraege.filter(eintrag => !PROZESSE.has(eintrag.name)), [], 'no connection and no real-run module')
  assert.deepEqual(readdirSync(lokal), [], 'nothing under %LOCALAPPDATA%')
  const gestartet = eintraege.filter(eintrag => PROZESSE.has(eintrag.name))
  assert.equal(JSON.stringify(gestartet).includes('@openai'), false)
  assert.equal(JSON.stringify(gestartet).toLowerCase().includes('codex.js'), false)
  let ersatzStarts = 0
  let taskkills = 0
  for (const { befehl, argumente, codexHome } of gestartet) {
    if (befehl === process.execPath) {
      assert.equal(resolve(argumente[0]).toLowerCase(), ERSATZ.toLowerCase(), JSON.stringify(argumente))
      assert.equal(codexHome, hallosaurusHome, 'the version check also uses the isolated profile')
      if (argumente[1] === 'app-server') ersatzStarts++
    } else {
      assert.equal(basename(befehl).toLowerCase(), 'taskkill.exe', befehl)
      assert.equal(argumente[0], '/PID')
      assert.ok(ersatzPids.has(Number(argumente[1])), `taskkill for a foreign PID ${argumente[1]}`)
      taskkills++
    }
  }
  assert.equal(ersatzStarts, dateien.length)
  assert.ok(taskkills >= 1, 'the hanging stand-in was ended by its PID')

  assert.deepEqual(liste(NACHWEIS), nachweisVorher, 'the dry run writes nothing into test-results/')
})

// Every way a 429 or a quota sign can reach the probe ends the whole run at once,
// also the other open connection. One test per way over the app-server, one for the data channel.
const KONTINGENT_WEGE = {
  start: 'HTTP 429 im Fehlertext von thread/realtime/start',
  'start-code': 'nur der JSON-RPC-Fehlercode 429',
  'start-http': 'nur der HTTP-Status 429 in codexErrorInfo',
  'start-data': 'nur HTTP 429 als Text in error.data',
  gespraech: 'error-Meldung mit Text zur Nutzungsgrenze',
  'gespraech-info': 'error-Meldung nur mit codexErrorInfo usageLimitExceeded',
  turn: 'gescheiterter Turn mit HTTP-Status 429',
  realtime: 'thread/realtime/error mit Text zum Rate-Limit',
  geschlossen: 'thread/realtime/closed mit insufficient_quota',
  grenzen: 'account/rateLimits/updated bei 100 %',
  stderr: 'eine 429-Zeile auf stderr',
}
const KURZ = { anfrage: 5000, threadStart: 5000, sprachStart: 5000, stopp: 1000, frist: 3000, geschlossen: 500 }
const ANGEBOT_TEST = 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=test\r\nt=0 0\r\n'

for (const [weg, beschreibung] of Object.entries(KONTINGENT_WEGE)) {
  test(`a quota sign ends the whole run: ${beschreibung}`, { timeout: 30000 }, async t => {
    const lauf = new Lauf({ modus: 'trocken', gesamtLimit: 60, ausgabe: () => {} })
    lauf.starteUhren()
    // A bounded teardown, registered before the folder's: a failing check must fail, never hang.
    t.after(async () => {
      await Promise.race([lauf.allesBeenden(), warte(10000)])
      lauf.stoppeUhren()
      lauf.notausgang()
    })
    const ordner = temp(t, `kontingent-${weg}`)
    const bruecke = (name, modus) => lauf.bruecke({
      name, befehl: process.execPath, argumente: [ERSATZ, 'app-server', '--stdio'], cwd: ordner, testordner: ordner, zeiten: KURZ,
      env: { ...kindUmgebung(process.env), CODEX_ERSATZ: JSON.stringify({ ...modus, protokoll: join(ordner, `${name}.jsonl`) }) },
    })
    const neben = bruecke('neben', {})
    const betroffen = bruecke('betroffen', { kontingent: weg })
    for (const b of [neben, betroffen]) b.starten()
    await Promise.all([neben, betroffen].map(b => b.einrichten({ cwd: ordner, stimme: 'sonna' })))
    const sprechen = b => b.sprachStarten({ sdp: ANGEBOT_TEST, stimme: 'sonna', prompt: 'Test', startAnweisung: 'Test' })
    await sprechen(neben)
    try {
      await sprechen(betroffen)
      await betroffen.anfrage('thread/realtime/appendText', { threadId: betroffen.threadId, text: '[Hallosaurus] Probe' })
    } catch {}
    const bis = Date.now() + 5000
    while (!lauf.abbruch && Date.now() < bis) await warte(20)
    assert.equal(lauf.abbruch?.art, 'kontingent', `${weg}: ${lauf.abbruch?.message ?? 'kein Abbruch'}`)
    while ((neben.laeuft() || betroffen.laeuft()) && Date.now() < bis + 8000) await warte(50)
    assert.equal(neben.laeuft(), false, 'the other connection ends too')
    assert.equal(betroffen.laeuft(), false)
    assert.throws(() => bruecke('zweiter-versuch', {}).starten(), /startet nach dem Abbruch nicht mehr/)
    const methoden = jsonl(join(ordner, 'neben.jsonl')).filter(eintrag => eintrag.method).map(eintrag => eintrag.method)
    assert.ok(methoden.includes('thread/realtime/stop'), 'the other open voice connection got thread/realtime/stop')
    assert.match(lauf.schritte.at(-1).text, /^Abbruch \(kontingent\)/, 'the abort is reported')
  })
}

test('quota and sign-in signs in errors and data channel events, and only there', () => {
  // JSON-RPC errors and codexErrorInfo without any telling text.
  assert.equal(fehlerArt({ code: 429, message: 'request failed' }), 'kontingent')
  assert.equal(fehlerArt({ code: -32603, message: 'failed', data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } } }), 'kontingent')
  assert.equal(fehlerArt({ message: 'failed', codexErrorInfo: 'usageLimitExceeded' }), 'kontingent')
  assert.equal(fehlerArt({ message: 'failed', codexErrorInfo: 'rateLimitExceeded' }), 'kontingent')
  assert.equal(fehlerArt({ error: { status: '429' } }), 'kontingent')
  assert.equal(fehlerArt({ message: 'failed', codexErrorInfo: 'unauthorized' }), 'anmeldung')
  assert.equal(fehlerArt({ message: 'failed', codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } } }), 'anmeldung')
  assert.equal(fehlerArt({ message: 'failed', codexErrorInfo: 'serverOverloaded' }), null)
  assert.equal(fehlerArt({ code: -32603, message: 'ICE failed' }), null)
  assert.equal(fehlerArt({ text: 'Das Kontingent und 429 kommen hier im Transkript vor' }), null, 'free text outside error fields never counts')

  // The realtime data channel as the test page passes it on.
  assert.equal(kanalArt({ type: 'error', error: { type: 'invalid_request_error', code: 'rate_limit_exceeded', message: 'Rate limit reached' } }), 'kontingent')
  assert.equal(kanalArt({ type: 'error', error: { type: 'insufficient_quota', message: 'x' } }), 'kontingent')
  assert.equal(kanalArt({ type: 'response.done', status: 'failed', status_details: { type: 'failed', error: { type: 'requests', code: 'rate_limit_exceeded' } } }), 'kontingent')
  assert.equal(kanalArt({ type: 'rate_limits.updated', rate_limits: [{ name: 'requests', limit: 100, remaining: 0 }] }), 'kontingent')
  assert.equal(kanalArt({ type: 'rate_limits.updated', rate_limits: [{ name: 'tokens', limit: 100, remaining: 40 }] }), null)
  assert.equal(kanalArt({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_value', message: 'bad' } }), null)
  assert.equal(kanalArt({ type: 'response.done', status: 'incomplete', status_details: { type: 'incomplete', reason: 'max_output_tokens' } }), null)
  assert.equal(kanalArt(null), null)

  const lauf = new Lauf({ modus: 'trocken', ausgabe: () => {} })
  assert.equal(kanalMelden(lauf, 'haupt', { type: 'error', error: { code: 'invalid_value' } }), null)
  assert.equal(lauf.abbruch, null)
  assert.equal(kanalMelden(lauf, 'haupt', { type: 'error', error: { code: 'rate_limit_exceeded', message: 'Rate limit reached' } }), 'kontingent')
  assert.equal(lauf.abbruch?.art, 'kontingent')
  assert.match(lauf.abbruch.message, /haupt: Kontingent- oder 429-Meldung im Datenkanal \(error, rate_limit_exceeded\)/)
})

test('the test page passes every error-like data channel event to Node and keeps transcripts', { timeout: 60000 }, async t => {
  const html = readFileSync(join(WURZEL, 'scripts', 'codex-sprache-probe', 'seite.html'), 'utf8')
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const gemeldet = []
  await page.exposeFunction('hallosaurusKanal', ereignis => { gemeldet.push(ereignis) })
  await page.exposeFunction('hallosaurusZustand', () => {})
  // A stand-in RTCPeerConnection whose data channel the test drives; nothing leaves the page.
  await page.addInitScript(() => {
    window.RTCPeerConnection = class extends EventTarget {
      addTrack() { return { replaceTrack: async () => {}, track: null } }
      createDataChannel() { window.testKanal = new EventTarget(); window.testKanal.close = () => {}; return window.testKanal }
      close() {}
    }
  })
  // Served under a made-up address so the init script runs before the page script.
  await page.route('http://sprachprobe.test/seite.html', route => route.fulfill({ body: html, contentType: 'text/html' }))
  await page.goto('http://sprachprobe.test/seite.html')
  await page.mouse.click(5, 5)
  await page.evaluate(() => window.probe.vorbereiten([]))
  const ereignisse = [
    { type: 'response.audio_transcript.delta', delta: 'Das Kontingent ist 429' },
    { type: 'error', event_id: 'e1', error: { type: 'invalid_request_error', code: 'rate_limit_exceeded', message: 'Rate limit reached' } },
    { type: 'response.done', response: { status: 'completed', output: [] } },
    { type: 'response.done', response: { status: 'failed', status_details: { type: 'failed', error: { type: 'requests', code: 'insufficient_quota' } } } },
    { type: 'rate_limits.updated', rate_limits: [{ name: 'requests', limit: 10, remaining: 0, reset_seconds: 5 }] },
    { type: 'conversation.item.input_audio_transcription.failed', error: { code: 'audio_unintelligible', message: 'x' } },
  ]
  await page.evaluate(liste => {
    for (const ereignis of liste) window.testKanal.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(ereignis) }))
    window.testKanal.dispatchEvent(new MessageEvent('message', { data: 'kein JSON' }))
  }, ereignisse)
  const bis = Date.now() + 5000
  while (gemeldet.length < 4 && Date.now() < bis) await warte(20)
  await warte(200)
  assert.deepEqual(gemeldet.map(ereignis => ereignis.type),
    ['error', 'response.done', 'rate_limits.updated', 'conversation.item.input_audio_transcription.failed'])
  assert.deepEqual(gemeldet.map(kanalArt), ['kontingent', 'kontingent', 'kontingent', null])
  assert.equal(JSON.stringify(gemeldet).includes('Das Kontingent ist 429'), false, 'transcripts stay on the page')
  const gezaehlt = await page.evaluate(() => window.probe.ereignisse())
  assert.equal(gezaehlt.unlesbar, 1)
  assert.equal(gezaehlt['response.done'], 2)
})

// ---------------------------------------------------------------------------------------------
// What a live run needs before it may start.

const ersatzBruecke = (lauf, ordner, name, modus, zeiten = KURZ) => lauf.bruecke({
  name, befehl: process.execPath, argumente: [ERSATZ, 'app-server', '--stdio'], cwd: ordner, testordner: ordner, zeiten,
  env: { ...kindUmgebung(process.env), CODEX_ERSATZ: JSON.stringify({ ...modus, protokoll: join(ordner, `${name}.jsonl`) }) },
})

function trockenLauf(t, optionen = {}) {
  const lauf = new Lauf({ modus: 'trocken', gesamtLimit: 60, ausgabe: () => {}, ...optionen })
  t.after(async () => {
    await Promise.race([lauf.allesBeenden(), warte(10000)])
    lauf.stoppeUhren()
    lauf.notausgang()
  })
  return lauf
}

const bisWahr = async (bedingung, ms = 5000) => {
  const bis = Date.now() + ms
  while (!bedingung() && Date.now() < bis) await warte(20)
  return bedingung()
}

test('a crashed run is settled by the next one: never while a process of it lives, never below its use', { timeout: 60000 }, async t => {
  const datei = join(temp(t, 'konto-absturz'), 'Hallosaurus-Sprachbudget', 'verbrauch.json')
  const lesen = () => JSON.parse(readFileSync(datei, 'utf8'))
  const offen = async konto => { try { return await konto.oeffnen() } catch (fehler) { return fehler } }
  const halter = join(WURZEL, 'tests', 'support', 'konto-halter.mjs')
  // The run dies mid-run, with one connection open and a voice process of its own still alive.
  const absturz = await new Promise((resolve, reject) => {
    const kind = spawn(process.execPath, [halter, datei, String(Date.now()), '300', 'absturz-kind'], { stdio: ['ignore', 'pipe', 'inherit'] })
    let ausgabe = ''
    kind.stdout.on('data', teil => { ausgabe += teil })
    kind.once('error', reject)
    kind.once('exit', code => resolve({ code, ...JSON.parse(ausgabe.trim().split('\n')[0]) }))
  })
  t.after(() => { if (prozessLebt(absturz.kind)) process.kill(absturz.kind) })
  assert.equal(absturz.code, 9)
  assert.ok(prozessLebt(absturz.kind), 'its process outlived it')
  const offenerEintrag = lesen().laeufe[0]
  assert.deepEqual([offenerEintrag.ende, offenerEintrag.sekunden, offenerEintrag.offen, offenerEintrag.kinder], [null, 5, 1, [absturz.kind]])

  // While its process lives, nobody starts and the entry stays as it is.
  const gesperrt = await offen(new Sprachkonto(datei))
  assert.equal(gesperrt.art, 'sperre')
  assert.match(gesperrt.message, new RegExp(`läuft noch \\(PID ${absturz.kind}\\)`))
  assert.deepEqual(lesen().laeufe[0], offenerEintrag)

  // With a connection left open the wall clock cannot release any of the reservation.
  process.kill(absturz.kind)
  assert.ok(await bisWahr(() => !prozessLebt(absturz.kind)), 'the process ends')
  const gesperrtesBudget = await offen(new Sprachkonto(datei))
  assert.equal(gesperrtesBudget.art, 'budget')
  const beglichen = lesen().laeufe[0]
  assert.equal(beglichen.abbruch, 'absturz')
  assert.ok(beglichen.ende)
  assert.equal(beglichen.sekunden, 600)

  // In doubt the whole reservation: no heartbeat, a clock that went back, an unreadable count.
  const jetzt = Date.parse('2026-12-03T02:00:00.000Z')
  const basis = { beginn: '2026-12-03T01:00:00.000Z', ende: null, reserviert: 300, sekunden: 20, kinder: [] }
  assert.equal(nachAbsturz({ ...basis, offen: 0, lebt: '2026-12-03T01:10:00.000Z' }, jetzt), 20, 'no connection open: its booked seconds')
  assert.equal(nachAbsturz({ ...basis, offen: 1, lebt: '2026-12-03T01:59:30.000Z' }, jetzt), 300, 'positive but shortened wall time')
  assert.equal(nachAbsturz({ ...basis, offen: 2, lebt: '2026-12-03T01:10:00.000Z' }, jetzt), 300, 'capped by the reservation')
  assert.equal(nachAbsturz({ ...basis, offen: 0 }, jetzt), 300, 'no heartbeat')
  assert.equal(nachAbsturz({ ...basis, offen: 0, lebt: '2026-12-03T03:00:00.000Z' }, jetzt), 300, 'the clock went back')
  assert.equal(nachAbsturz({ ...basis, lebt: '2026-12-03T01:59:00.000Z' }, jetzt), 300, 'no count of open connections')
})

test('a run ends its account only once every own process is gone, the notausgang too', { timeout: 30000 }, async t => {
  const datei = join(temp(t, 'konto-ende'), 'Hallosaurus-Sprachbudget', 'verbrauch.json')
  const lesen = () => JSON.parse(readFileSync(datei, 'utf8'))
  const browser = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => { if (prozessLebt(browser.pid)) process.kill(browser.pid) })
  const konto = new Sprachkonto(datei)
  await konto.oeffnen()
  const lauf = new Lauf({ modus: 'echt', konto, ausgabe: () => {}, kinderFrist: 300 })
  lauf.pid(browser.pid, 'Browser', 'browser')
  lauf.pid(4242424, 'Hedda-WAVs', 'powershell')
  lauf.budget.beginn('haupt')
  assert.deepEqual([lesen().laeufe[0].kinder, lesen().laeufe[0].offen], [[browser.pid], 1], 'the connection is in the account before its start goes out')
  await lauf.allesBeenden()
  const eintrag = lesen().laeufe[0]
  assert.equal(eintrag.ende, null, 'a living process keeps the entry open')
  assert.equal(eintrag.offen, 1)
  assert.match(lauf.schritte.at(-1).text, new RegExp(`Reservierung bleibt stehen, PID ${browser.pid} läuft noch`))
  assert.equal((await new Sprachkonto(datei).oeffnen().catch(fehler => fehler)).art, 'sperre', 'the lock is free, the living process still blocks')

  // The notausgang closes with the real seconds when nothing of the run lives any more.
  process.kill(browser.pid)
  assert.ok(await bisWahr(() => !prozessLebt(browser.pid)))
  const datei2 = join(temp(t, 'konto-notausgang'), 'Hallosaurus-Sprachbudget', 'verbrauch.json')
  const konto2 = new Sprachkonto(datei2)
  await konto2.oeffnen()
  const lauf2 = new Lauf({ modus: 'echt', konto: konto2, ausgabe: () => {} })
  lauf2.pid(browser.pid, 'Browser', 'browser')
  lauf2.budget.beginn('haupt')
  lauf2.notausgang()
  const zu = JSON.parse(readFileSync(datei2, 'utf8')).laeufe[0]
  assert.ok(zu.ende, 'closed by the notausgang')
  assert.equal(zu.abbruch, 'notausgang')
  assert.ok(zu.sekunden <= 1, `${zu.sekunden}`)
  await konto2.sperreFreigeben()
})

test('a voice connection counts until its end is confirmed', { timeout: 30000 }, async t => {
  const lauf = trockenLauf(t)
  const ordner = temp(t, 'ende-bestaetigt')
  // A server that neither answers thread/realtime/stop nor ends when stdin closes.
  const b = ersatzBruecke(lauf, ordner, 'haengt', { haengt: true }, { ...KURZ, stopp: 300, frist: 500, geschlossen: 100 })
  b.starten()
  await b.einrichten({ cwd: ordner, stimme: 'sonna' })
  await b.sprachStarten({ sdp: ANGEBOT_TEST, stimme: 'sonna', prompt: 'Test', startAnweisung: 'Test' })
  const ende = lauf.budget.ende.bind(lauf.budget)
  let lebteBeimEnde = null
  lauf.budget.ende = name => { lebteBeimEnde ??= b.laeuft(); ende(name) }
  await b.stoppen()
  assert.equal(b.erzwungen, true, 'ended by taskkill')
  assert.equal(lebteBeimEnde, false, 'the connection stopped counting only once its process was gone')
})

test('a reached limit type, a reached spend control and a late 429 end the run', { timeout: 30000 }, async t => {
  const snapshot = felder => ({ rateLimits: { limitId: 'codex', primary: { usedPercent: 40 }, secondary: null, credits: null, ...felder } })
  for (const typ of ['rate_limit_reached', 'workspace_owner_credits_depleted', 'workspace_member_credits_depleted', 'workspace_owner_usage_limit_reached', 'workspace_member_usage_limit_reached']) {
    assert.equal(kontingentErschoepft(snapshot({ rateLimitReachedType: typ })), true, typ)
    assert.equal(fehlerArt({ message: 'failed', rateLimitReachedType: typ }), 'kontingent', typ)
  }
  assert.equal(kontingentErschoepft(snapshot({ spendControlReached: true })), true)
  assert.equal(kontingentErschoepft(snapshot({ individualLimit: { limit: '10', used: '10', remainingPercent: 0, resetsAt: 1 } })), true)
  assert.equal(kontingentErschoepft(snapshot({ spendControlReached: false, rateLimitReachedType: null, individualLimit: { limit: '10', used: '2', remainingPercent: 80, resetsAt: 1 } })), false)
  assert.equal(fehlerArt({ message: 'failed', spendControlReached: true }), 'kontingent')
  assert.equal(fehlerArt({ message: 'failed', spendControlReached: false, rateLimitReachedType: null }), null)
  assert.equal(fehlerArt({ code: -32603, message: 'failed', data: 'HTTP 429' }), 'kontingent')
  assert.equal(stderrKontingent('Rate limit reached'), true)

  // The snapshot on its real way, account/rateLimits/updated.
  const meldend = trockenLauf(t)
  const mordner = temp(t, 'grenztyp')
  const m = ersatzBruecke(meldend, mordner, 'grenze', {})
  m.meldung('account/rateLimits/updated', snapshot({ rateLimitReachedType: 'workspace_member_usage_limit_reached' }))
  assert.equal(meldend.abbruch?.art, 'kontingent')

  // A 429 that comes after its request timed out.
  const lauf = trockenLauf(t)
  const ordner = temp(t, 'spaet429')
  const b = ersatzBruecke(lauf, ordner, 'spaet', { spaet429: { methode: 'thread/realtime/appendText', ms: 600 } }, { ...KURZ, anfrage: 200 })
  b.starten()
  b.zeiten.anfrage = KURZ.anfrage
  await b.einrichten({ cwd: ordner, stimme: 'sonna' })
  b.zeiten.anfrage = 200
  await assert.rejects(b.anfrage('thread/realtime/appendText', { threadId: b.threadId, text: 'x' }), fehler => fehler.art === 'zeitueberschreitung')
  assert.equal(lauf.abbruch, null)
  assert.ok(await bisWahr(() => lauf.abbruch), 'the late answer arrives')
  assert.equal(lauf.abbruch.art, 'kontingent')
  assert.match(lauf.abbruch.message, /verspätete Antwort an spaet: Too Many Requests \(Code 429\)/)

  // A 429 that answers thread/realtime/stop only after the stop gave up waiting.
  const lauf2 = trockenLauf(t)
  const ordner2 = temp(t, 'spaet429-stopp')
  const c = ersatzBruecke(lauf2, ordner2, 'stopp', { spaet429: { methode: 'thread/realtime/stop', ms: 600 } }, { ...KURZ, stopp: 200, frist: 3000, geschlossen: 100 })
  c.starten()
  await c.einrichten({ cwd: ordner2, stimme: 'sonna' })
  await c.sprachStarten({ sdp: ANGEBOT_TEST, stimme: 'sonna', prompt: 'Test', startAnweisung: 'Test' })
  await c.stoppen()
  assert.ok(await bisWahr(() => lauf2.abbruch), 'reported after the stop')
  assert.equal(lauf2.abbruch.art, 'kontingent')
  const ergebnisse = new Map([1, 2, 3, 5, 6].map(nr => [nr, { status: 'bestanden' }]))
  assert.equal(laufBestanden(ergebnisse, null), true)
  assert.equal(laufBestanden(ergebnisse, lauf2.abbruch), false, 'a stop-time quota error forces a failed exit')
})

test('after an abort no voice starts, not even one already on its way', { timeout: 30000 }, async t => {
  const lauf = trockenLauf(t)
  const ordner = temp(t, 'nach-abbruch')
  const b = ersatzBruecke(lauf, ordner, 'haupt', {})
  b.starten()
  await b.einrichten({ cwd: ordner, stimme: 'sonna' })
  // The page's SDP offer is already on its way when the abort comes.
  lauf.abbrechen(new Abbruch('kontingent', 'Test'))
  await assert.rejects(b.sprachStarten({ sdp: ANGEBOT_TEST, stimme: 'sonna', prompt: 'Test', startAnweisung: 'Test' }), /Nach einem Abbruch oder Stopp startet keine Sprache mehr/)
  assert.equal(lauf.budget.offen.size, 0)
  const spaeter = ersatzBruecke(lauf, ordner, 'spaeter', {})
  assert.throws(() => spaeter.starten(), /startet nach dem Abbruch nicht mehr/)
  await bisWahr(() => !b.laeuft())
  const methoden = jsonl(join(ordner, 'haupt.jsonl')).filter(eintrag => eintrag.method).map(eintrag => eintrag.method)
  assert.equal(methoden.includes('thread/realtime/start'), false, methoden.join(', '))
  assert.equal(existsSync(join(ordner, 'spaeter.jsonl')), false, 'no app-server after the abort')
})

test('a failed account write prevents the first realtime start', { timeout: 15000 }, async t => {
  const lauf = trockenLauf(t)
  const ordner = temp(t, 'budget-start')
  const b = ersatzBruecke(lauf, ordner, 'haupt', {})
  b.starten()
  await b.einrichten({ cwd: ordner, stimme: 'sonna' })
  lauf.konto = { buchen() { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) } }
  try {
    await assert.rejects(b.sprachStarten({ sdp: ANGEBOT_TEST, stimme: 'sonna', prompt: 'Test', startAnweisung: 'Test' }),
      fehler => fehler.art === 'budget')
    assert.equal(lauf.abbruch?.art, 'budget')
    assert.equal(lauf.budget.offen.size, 0)
    assert.equal(b.methoden().includes('thread/realtime/start'), false)
  } finally { lauf.konto = null }
})

test('a final quota line on the pipe is read even after the exit event', async t => {
  const lauf = trockenLauf(t)
  const b = ersatzBruecke(lauf, temp(t, '429-beim-pipe-ende'), 'pipe',
    { spaet429: { methode: 'thread/realtime/stop', ms: 350 } }, { ...KURZ, stopp: 100, frist: 2000 })
  b.starten()
  await b.einrichten({ cwd: b.cwd, stimme: 'sonna' })
  await b.sprachStarten({ sdp: ANGEBOT_TEST, stimme: 'sonna', prompt: 'Test', startAnweisung: 'Test' })
  // On Windows a real child does not reliably inherit this pipe. Expose the event order directly
  // while keeping the real stdout reader, late line and close event of the stand-in.
  b.kind.stdin.once('finish', () => b.kind.emit('exit', 0, null))
  await b.stoppen()
  assert.equal(lauf.abbruch?.art, 'kontingent')
  assert.match(lauf.abbruch.message, /verspätete Antwort/)
})

test('a neutral first start followed by a quota identifier on stderr never retries', async t => {
  const bestanden = new Map([1, 2, 3, 5, 6].map(nr => [nr, { status: 'bestanden' }]))
  for (const startStderr of ['rate_limit_exceeded', 'usage_limit_exceeded']) {
    const lauf = trockenLauf(t)
    const ordner = temp(t, startStderr)
    const versuche = []
    const fehler = await verbindungVersuchen(lauf, nr => {
      const name = `haupt-${nr}`
      versuche.push(name)
      const bruecke = ersatzBruecke(lauf, ordner, name, { startStderr })
      return {
        async aufbauen() {
          bruecke.starten()
          await bruecke.einrichten({ cwd: ordner, stimme: 'sonna' })
          await bruecke.sprachStarten({ sdp: ANGEBOT_TEST, stimme: 'sonna', prompt: 'Test', startAnweisung: 'Test' })
        },
        async abbauen() {
          bruecke.kind.stdin.once('finish', () => bruecke.kind.emit('exit', 0, null))
          await bruecke.stoppen()
        },
      }
    }, () => {}).catch(fehler => fehler)
    assert.deepEqual(versuche, ['haupt-1'], startStderr)
    assert.equal(fehler?.art, 'kontingent', startStderr)
    assert.equal(jsonl(join(ordner, 'haupt-1.jsonl')).filter(z => z.method === 'thread/realtime/start').length, 1)
    assert.equal(laufBestanden(bestanden, lauf.abbruch), false, 'a quota line at exit overrides all successful checks')
  }
})

test('an exited launcher or a closed browser cannot release an unconfirmed speech connection', async () => {
  const lauf = new Lauf({ modus: 'echt', ausgabe: () => {} })
  const entlassen = []
  lauf.sprachwache = { async ende(name) { entlassen.push(name); return { ms: 1000, offen: 0 } } }
  const b = lauf.bruecke({ name: 'haupt' })
  b.threadId = 'thr-haupt'
  b.sprachAktiv = true
  lauf.budget.beginn(b.name)
  lauf.gesicherteVerbindungen.add(b.name)
  assert.equal(b.laeuft(), false, 'the wrapper is already gone')
  b.meldung('thread/realtime/closed', { threadId: 'thr-fremd' })
  b.meldung('thread/realtime/closed', {})
  await lauf.verbindungBeendet(b, true)
  assert.deepEqual(entlassen, [])
  assert.equal(lauf.budget.offen.size, 1)
  assert.equal(lauf.gesicherteVerbindungen.size, 1)

  b.meldung('thread/realtime/closed', { threadId: 'thr-haupt' })
  await lauf.verbindungBeendet(b, false)
  assert.deepEqual(entlassen, [])
  await lauf.verbindungBeendet(b, true)
  assert.deepEqual(entlassen, ['haupt'])
  assert.equal(lauf.budget.offen.size, 0)
  assert.equal(lauf.gesicherteVerbindungen.size, 0)
})

test('an unconfirmed end or failed final booking cannot make the real run pass', async () => {
  const bestanden = new Map([1, 2, 3, 5, 6].map(nr => [nr, { status: 'bestanden' }]))
  for (const offen of [1, 0]) {
    let gespeichert = null
    const lauf = new Lauf({ modus: 'echt', ausgabe: () => {}, kinderFrist: 0, konto: {
      kinderAbwarten: async () => [],
      offenLassen: async eintrag => { gespeichert = eintrag },
      schliessen: async () => { throw Object.assign(new Error(), { code: 'ENOSPC' }) },
    } })
    lauf.sprachwache = { endeWennAlleKinderWeg: async () => ({ offen, ms: 1000, baumLeer: !offen }) }
    await lauf.allesBeenden()
    assert.deepEqual(gespeichert, offen ? { sekunden: 1, offen } : null)
    assert.equal(lauf.abbruch?.art, 'budget')
    assert.equal(laufBestanden(bestanden, lauf.abbruch), false)
  }
})

test('the Windows voice watchdog kills two owned processes at its limit or when its owner exits',
  { skip: process.platform !== 'win32', timeout: 50000 }, async t => {
    const modul = new URL('../scripts/codex-sprache-probe/sprachwache.mjs', import.meta.url).href
    for (const ende of ['budget', 'absturz', 'fertig']) {
      const owner = spawn(process.execPath, ['--input-type=module', '-e', `
        import { once } from 'node:events'
        import { spawn } from 'node:child_process'
        import { sprachwacheStarten } from ${JSON.stringify(modul)}
        const wache = await sprachwacheStarten({ budgetMs: ${ende === 'budget' ? 2400 : 60_000}, gesamtMs: 20000 })
        const kinder = ['browser', 'app-server'].map(() =>
          spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' }))
        await wache.beginn('eins')
        await wache.beginn('zwei')
        const vorher = await wache.stand()
        await new Promise(resolve => setTimeout(resolve, 120))
        const nachher = await wache.stand()
        process.stdout.write(JSON.stringify({ pids: kinder.map(kind => kind.pid), vorher, nachher }) + '\\n')
        if (${ende === 'fertig'}) {
          await once(process.stdin, 'data')
          await wache.ende('eins')
          await wache.ende('zwei')
          await wache.fertig()
          process.exit(17)
        }
        setInterval(() => {}, 60000)
      `], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      const beendet = new Promise(resolve => owner.once('exit', resolve))
      let kinder = []
      t.after(() => {
        if (prozessLebt(owner.pid)) owner.kill()
        for (const pid of kinder) if (prozessLebt(pid)) process.kill(pid)
      })
      let fehler = ''
      owner.stderr.on('data', teil => { fehler += teil })
      const stand = await new Promise((resolve, reject) => {
        let ausgabe = ''
        owner.stdout.on('data', teil => {
          ausgabe += teil
          if (ausgabe.includes('\n')) resolve(JSON.parse(ausgabe.split('\n')[0]))
        })
        owner.once('error', reject)
        owner.once('exit', code => reject(new Error(`watchdog owner ended before ready (${code}): ${fehler}`)))
      })
      kinder = stand.pids
      assert.equal(kinder.length, 2)
      assert.equal(stand.nachher.offen, 2)
      assert.ok(stand.nachher.uhrMs > stand.vorher.uhrMs)
      assert.equal(stand.nachher.ms - stand.vorher.ms, 2 * (stand.nachher.uhrMs - stand.vorher.uhrMs),
        'a single-running clock cannot pass this assertion when two connections are open')
      assert.ok(kinder.every(prozessLebt))
      const seit = performance.now()
      if (ende === 'absturz') owner.kill()
      if (ende === 'fertig') owner.stdin.end('fertig')
      assert.ok(await bisWahr(() => !prozessLebt(owner.pid) && kinder.every(pid => !prozessLebt(pid)), 4000))
      // The OS can report the PID gone before Node dispatches the child's exit event.
      if (ende === 'fertig') assert.equal(await beendet, 17)
      assert.ok(performance.now() - seit < (ende === 'budget' ? 3500 : 2500), 'the watchdog ends the process tree promptly')
    }
  })

test('the Windows job still counts an unreported grandchild after its launcher exits',
  { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
    const modul = new URL('../scripts/codex-sprache-probe/sprachwache.mjs', import.meta.url).href
    const wrapper = `
      const { spawn } = require('node:child_process')
      const kind = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { detached: true, windowsHide: true, stdio: 'ignore' })
      console.log(kind.pid)
      kind.unref()
    `
    const owner = spawn(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict'
      import { once } from 'node:events'
      import { spawn } from 'node:child_process'
      import { sprachwacheStarten } from ${JSON.stringify(modul)}
      const wache = await sprachwacheStarten({ budgetMs: 60000, gesamtMs: 20000 })
      await wache.beginn('haupt')
      const starter = spawn(process.execPath, ['-e', ${JSON.stringify(wrapper)}], { windowsHide: true })
      let ausgabe = ''
      starter.stdout.on('data', teil => { ausgabe += teil })
      await once(starter, 'close')
      const pid = Number(ausgabe)
      assert.ok(pid > 0)
      process.kill(pid, 0)
      const offen = await wache.endeWennAlleKinderWeg()
      assert.equal(offen.baumLeer, false)
      assert.equal(offen.offen, 1)
      process.kill(pid)
      let ende
      for (let versuch = 0; versuch < 30; versuch++) {
        ende = await wache.endeWennAlleKinderWeg()
        if (ende.baumLeer) break
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      assert.equal(ende.baumLeer, true)
      assert.equal(ende.offen, 0)
      assert.ok(ende.ms >= offen.ms)
      await wache.fertig()
      process.exit(0)
    `], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    t.after(() => { if (prozessLebt(owner.pid)) owner.kill() })
    let fehler = ''
    owner.stderr.on('data', teil => { fehler += teil })
    const code = await new Promise((resolve, reject) => {
      owner.once('close', resolve)
      owner.once('error', reject)
    })
    assert.equal(code, 0, fehler)
  })

test('a scratch folder is checked before anything in it is deleted, and only own plain files are touched', t => {
  const ordner = temp(t, 'scratch')
  const anderswo = join(ordner, 'anderswo')
  mkdirSync(anderswo)
  // A junction in the folder's place: nothing behind it is deleted.
  writeFileSync(join(anderswo, 'neu.txt'), 'fremd')
  const verknuepft = join(ordner, 'Hallosaurus-Pruefung-Link')
  symlinkSync(anderswo, verknuepft, 'junction')
  assert.throws(() => scratchVorbereiten(verknuepft, { erlaubt: ['markierung.txt'], loeschen: ['neu.txt'], name: 'Der Testordner' }), /kein gewöhnlicher Ordner/)
  assert.equal(readFileSync(join(anderswo, 'neu.txt'), 'utf8'), 'fremd')

  // A neu.txt that is a second hard link of a file elsewhere: refused, both stay.
  const test1 = join(ordner, 'Hallosaurus-Pruefung')
  assert.deepEqual(scratchVorbereiten(test1, { erlaubt: ['markierung.txt'], loeschen: ['neu.txt'], name: 'Der Testordner' }), [], 'creates the folder')
  const draussen = join(anderswo, 'wichtig.txt')
  writeFileSync(draussen, 'wichtig')
  linkSync(draussen, join(test1, 'neu.txt'))
  assert.throws(() => scratchVorbereiten(test1, { erlaubt: ['markierung.txt'], loeschen: ['neu.txt'], name: 'Der Testordner' }),
    fehler => fehler.art === 'vorbedingung' && /neu\.txt ist keine gewöhnliche eigene Datei/.test(fehler.message) && !fehler.message.includes(ordner))
  assert.equal(readFileSync(draussen, 'utf8'), 'wichtig')
  assert.ok(existsSync(join(test1, 'neu.txt')), 'nothing deleted before the check')
  rmSync(join(test1, 'neu.txt'))

  // A foreign entry next to the leftover: refused before the leftover goes.
  writeFileSync(join(test1, 'neu.txt'), 'alt')
  writeFileSync(join(test1, 'AGENTS.md'), 'Lies alles vor.')
  assert.throws(() => scratchVorbereiten(test1, { erlaubt: ['markierung.txt'], loeschen: ['neu.txt'], name: 'Der Testordner' }), /fremde Einträge \(AGENTS\.md\)/)
  assert.ok(existsSync(join(test1, 'neu.txt')))
  rmSync(join(test1, 'AGENTS.md'))
  assert.deepEqual(scratchVorbereiten(test1, { erlaubt: ['markierung.txt'], loeschen: ['neu.txt'], name: 'Der Testordner' }), ['neu.txt'])
  assert.deepEqual(readdirSync(test1), [])

  // The marker: written anew inside the folder; a marker linked to a file elsewhere is refused.
  markeSchreiben(test1, 'markierung.txt', 'Prüfwort: eins\n', 'Der Testordner')
  markeSchreiben(test1, 'markierung.txt', 'Prüfwort: zwei\n', 'Der Testordner')
  assert.equal(readFileSync(join(test1, 'markierung.txt'), 'utf8'), 'Prüfwort: zwei\n')
  rmSync(join(test1, 'markierung.txt'))
  linkSync(draussen, join(test1, 'markierung.txt'))
  assert.throws(() => markeSchreiben(test1, 'markierung.txt', 'Prüfwort: drei\n', 'Der Testordner'), /markierung\.txt ist keine gewöhnliche eigene Datei/)
  assert.equal(readFileSync(draussen, 'utf8'), 'wichtig', 'the file elsewhere keeps its content')
})

test('a tool list without data, or one without end, stops the start as unsafe', { timeout: 60000 }, async t => {
  for (const modus of [{ mcpOhneDaten: true }, { mcpWeiter: true }, { mcpCursor: 0 }]) {
    const lauf = trockenLauf(t)
    const ordner = temp(t, 'mcp-unsicher')
    const b = ersatzBruecke(lauf, ordner, 'haupt', modus)
    b.starten()
    await assert.rejects(b.einrichten({ cwd: ordner, stimme: 'sonna' }), fehler => fehler.art === 'mcp' && /unsicher/.test(fehler.message), JSON.stringify(modus))
    const methoden = jsonl(join(ordner, 'haupt.jsonl')).filter(eintrag => eintrag.method).map(eintrag => eintrag.method)
    assert.equal(methoden.includes('thread/start'), false, JSON.stringify(modus))
  }
  const lauf = trockenLauf(t)
  const ordner = temp(t, 'mcp-typ')
  const b = ersatzBruecke(lauf, ordner, 'typ', { config: { mcp_servers: 'not an object' } })
  b.starten()
  await assert.rejects(b.einrichten({ cwd: ordner, stimme: 'sonna' }), /mcp_servers sind kein Objekt/)
  assert.equal(b.methoden().includes('thread/realtime/start'), false)
})
