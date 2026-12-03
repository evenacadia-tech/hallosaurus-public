import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CODEX_VERSION, codexHomeEinrichten, codexProfilStand, codexStartArgumente, kindUmgebung,
  pfadGleich, versionPruefen,
} from './codex-sprache-probe/bruecke.mjs'

const CODEX = fileURLToPath(new URL('../node_modules/@openai/codex/bin/codex.js', import.meta.url))

// Device login can replace the credentials it finds. Only an empty credential slot is eligible.
function freierAnmeldeplatz(stand) {
  if (stand.auth) {
    throw new Error('Für Hallosaurus liegen schon Codex-Anmeldedaten vor. Wenn du bereits angemeldet bist, kannst du direkt weitermachen. Falls du dich neu anmelden möchtest, melde dich zuerst mit --abmelden ab. Lass die Datei unverändert.\nDetails: auth.json ist bereits vorhanden.')
  }
}

export function geraetAnmelden(env = process.env, ausfuehren = spawnSync, aktion = 'anmelden') {
  const benutzer = env.USERPROFILE || homedir()
  const home = codexHomeEinrichten(env.LOCALAPPDATA, benutzer)
  const vorher = codexProfilStand(home)
  if (aktion === 'anmelden') freierAnmeldeplatz(vorher)
  if (!existsSync(CODEX)) throw new Error('Im Hallosaurus-Ordner fehlen die Programmdateien für Codex. Führe dort npm.cmd ci aus. Starte den Befehl danach erneut.')

  const optionen = { cwd: home, env: kindUmgebung(env, home) }
  const flags = codexStartArgumente(home)
  const statusOptionen = { ...optionen, encoding: 'utf8', timeout: 10000, windowsHide: true }
  const version = ausfuehren(process.execPath, [CODEX, ...flags, '--version'], statusOptionen)
  if (version.status !== 0 || !versionPruefen(version.stdout)) throw new Error('Codex konnte nicht in der benötigten Version gestartet werden. Prüfe die installierte Version, bevor du es erneut versuchst.\nDetails: Erwartet wird ' + CODEX_VERSION + '.')

  const profilNachsehen = () => {
    const stand = codexProfilStand(codexHomeEinrichten(env.LOCALAPPDATA, benutzer))
    if (stand.ordner !== vorher.ordner) throw new Error('Der Anmeldeordner von Hallosaurus hat sich während der Prüfung verändert. Prüfe den Ordner, bevor du weitermachst.')
    return stand
  }
  const vorAktion = profilNachsehen()
  if (aktion === 'anmelden') freierAnmeldeplatz(vorAktion)
  if (vorAktion.auth !== vorher.auth) throw new Error('Die Anmeldedaten für Hallosaurus haben sich während der Prüfung verändert. Starte den Befehl erneut.')

  if (aktion === 'status') {
    const status = ausfuehren(process.execPath, [CODEX, 'login', ...flags, 'status'], statusOptionen)
    const nachher = profilNachsehen()
    if (nachher.auth !== vorAktion.auth) throw new Error('Die Anmeldung hat sich während der Statusprüfung verändert. Frage den Status noch einmal ab.')
    const meldung = (status.stdout ?? '') + '\n' + (status.stderr ?? '')
    if (status.status === 0 && nachher.auth && /^Logged in using ChatGPT\r?$/m.test(meldung)) {
      process.stdout.write('Hallosaurus-Codex ist bei ChatGPT angemeldet.\n')
      return
    }
    if ((status.status === 1 && /^Not logged in\r?$/m.test(meldung)) || (status.status === 0 && /Logged in using an API key/.test(meldung))) {
      process.stdout.write('Hallosaurus-Codex ist nicht bei ChatGPT angemeldet. Du kannst die Anmeldung für Hallosaurus starten.\n')
      return
    }
    throw new Error('Der Anmeldestatus von Hallosaurus-Codex konnte nicht geprüft werden. Starte den Befehl erneut.')
  }

  if (aktion === 'abmelden') {
    if (!vorAktion.auth) {
      process.stdout.write('Hallosaurus-Codex ist bereits abgemeldet.\n')
      return
    }
    const abmeldung = ausfuehren(process.execPath, [CODEX, 'logout', ...flags], { ...optionen, stdio: 'inherit' })
    const nachher = profilNachsehen()
    if (abmeldung.status !== 0 || nachher.auth) throw new Error('Die Abmeldung von Hallosaurus-Codex konnte nicht bestätigt werden. Frage den Status mit --status ab.')
    process.stdout.write('Fertig. Hallosaurus-Codex ist abgemeldet.\n')
    return
  }

  process.stdout.write([
    'Du meldest Codex jetzt für Hallosaurus mit deinem ChatGPT-Konto an.',
    'Gleich zeigt Codex auf Englisch eine Adresse und einen Einmal-Code.',
    '1. Öffne im Browser https://auth.openai.com/codex/device und melde dich an.',
    '2. Gib den Einmal-Code aus dem Terminal auf dieser Seite ein. Teile den Code mit niemandem.',
    '3. Warte hier im Terminal auf die Bestätigung.',
    '',
  ].join('\n'))
  const anmeldung = ausfuehren(process.execPath, [CODEX, 'login', ...flags, '--device-auth'], { ...optionen, stdio: 'inherit' })
  const nachher = profilNachsehen()
  if (anmeldung.status !== 0 || !nachher.auth) throw new Error('Die Anmeldung für Hallosaurus wurde nicht abgeschlossen. Du kannst den Befehl erneut starten. Bricht sie wieder ab, prüfe die Fehlermeldung von Codex darüber.')
  process.stdout.write('Fertig. Codex ist jetzt für Hallosaurus angemeldet. Du kannst den Browser-Tab schließen und weitermachen.\n')
}

if (process.argv[1] && pfadGleich(fileURLToPath(import.meta.url), resolve(process.argv[1]))) {
  try {
    const argumente = process.argv.slice(2)
    if (!argumente.length) geraetAnmelden()
    else if (argumente.length === 1 && ['--status', '--abmelden'].includes(argumente[0])) {
      geraetAnmelden(process.env, spawnSync, argumente[0].slice(2))
    } else throw new Error('Dieser Aufruf ist unbekannt. Rufe den Befehl ohne Zusatz auf oder ergänze genau --status oder --abmelden.')
  } catch (fehler) {
    process.stderr.write(fehler?.code
      ? 'Windows konnte den Codex-Aufruf für Hallosaurus nicht vorbereiten. Prüfe die Details, bevor du es erneut versuchst.\nDetails: ' + fehler.message + '\n'
      : fehler.message + '\n')
    process.exitCode = 1
  }
}
