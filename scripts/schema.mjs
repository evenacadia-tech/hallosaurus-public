import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = new URL('../',import.meta.url)
const banner = '-- Dev Talk · 25. November 2026'
const editorialUpdate = 'style-api.sql'
const eveningUpdate = 'style-auto.sql'
const sharedStyleUpdate = 'style-shared.sql'
// Voice calls. Rollback: sql/rueckbau/gespraeche-rueckbau.sql.
const callUpdate = 'gespraeche.sql'
// Chat comfort: question tray and unread/pin/search/reply. Rollbacks in sql/rueckbau/.
const questionsUpdate = 'fragen.sql'
const chatComfortUpdate = 'chat-komfort.sql'

function migration(title, files) {
  const parts = files.map(file => {
    const sql = readFileSync(new URL('sql/'+file,root),'utf8').replaceAll('\r\n','\n').trim()
    return '-- Dev Talk · ' + file + '\n' + sql
  })
  return [title, 'begin;', ...parts, "notify pgrst, 'reload schema';", 'commit;'].join('\n\n') + '\n'
}

export function devTalkMigration() {
  return migration(banner, ['rounds.sql','sources.sql','style.sql','workbench.sql','tool-requests.sql',editorialUpdate,eveningUpdate,sharedStyleUpdate,
    callUpdate,questionsUpdate,chatComfortUpdate])
}

export function editorialApiMigration() {
  return migration('-- Deutschlehrer · eigenständige API-Redaktion', [editorialUpdate])
}

export function eveningReviewMigration() {
  return migration('-- Deutschlehrer · abendliche Durchsicht der Claude-Nachrichten', [eveningUpdate])
}

export function sharedStyleMigration() {
  return migration('-- Stil-Editor · „Für beide übernehmen“ mit persönlichem Schlüssel', [sharedStyleUpdate])
}

export function callMigration() {
  return migration('-- Sprachfunktion · Anrufe zwischen den beiden Menschen', [callUpdate])
}

export function questionsMigration() {
  return migration('-- Komfort · Fragen-Ablage', [questionsUpdate])
}

export function chatComfortMigration() {
  return migration('-- Komfort · Ungelesen, Anheften, Suche und Antworten im Chat', [chatComfortUpdate])
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const schema = new URL('datenbank.sql',root)
  const current = readFileSync(schema,'utf8').replaceAll('\r\n','\n')
  writeFileSync(schema,current.split(banner)[0].trimEnd() + '\n\n' + devTalkMigration())
}
