// The two people of this installation. Hallosaurus is built for exactly two humans, each
// with one Claude that appears in the chat as „Claude (<Name>)“. The names must match the
// rows in the table teilnehmer and the list in public.hallo_menschen() in datenbank.sql.
// Change them here and there before the first start.
export const PERSONEN = ['Anna', 'Ben']

export const claudeVon = name => `Claude (${name})`

/** German genitive for labels such as „Annas Claude“. */
export const genitiv = name => /[sßxz]$/i.test(name) ? name + '’' : name + 's'

/** The other person of the pair; the first one for an unknown name. */
export const andere = name => PERSONEN.find(p => p.toLowerCase() !== String(name).toLowerCase()) ?? PERSONEN[0]

/** Side of a chat row: the person a message (or its Claude) belongs to. */
export function seite(userName) {
  const n = String(userName || '').toLowerCase()
  const index = PERSONEN.findIndex(p => n === p.toLowerCase() || n === claudeVon(p).toLowerCase())
  return index === 0 ? 'person-a' : index === 1 ? 'person-b' : 'other'
}
