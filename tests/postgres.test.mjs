import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import test from 'node:test'
import { emptyDatabase, read, root, seedPeople, testDatabase } from './support/postgres.mjs'
import { devTalkMigration, editorialApiMigration } from '../scripts/schema.mjs'

test('channel procedures work on a new PostgreSQL installation', async t => {
  const pg = await testDatabase(t)
  await pg.exec(await read('tests/first-claude.sql'))
  await seedPeople(pg)
  const cases = (await readdir(new URL('tests/', root))).filter(name => name.endsWith('.sql') && name !== 'first-claude.sql')
  for (const file of cases) {
    await t.test(file, async () => {
      try { await pg.exec(await read('tests/' + file)) }
      catch (error) {
        await pg.exec('rollback')
        assert.fail([error.message, error.detail, error.where, error.internalQuery].filter(Boolean).join('\n'))
      }
    })
  }
})

test('the standalone update preserves old identities, messages and the closing workflow of an existing round', async t => {
  const pg = await emptyDatabase(t)
  const full = (await read('datenbank.sql')).replaceAll('\r\n','\n')
  const update = devTalkMigration()
  assert.ok(full.endsWith(update))
  await pg.exec(full.slice(0, -update.length))
  await seedPeople(pg)
  const {rows:[round]} = await pg.query("select * from hallo_denkrunde_starten('fixture-Anna','projekt-b','Bisherige Sitzung','erst_allein',1,1)")
  await pg.query("select * from hallo_schreiben('fixture-Claude (Anna)','Vorhandener Erstbeitrag',null,null,'projekt-b',$1)",[round.id])
  await pg.exec(update)
  await pg.exec('set role anon')
  const {rows:[old]} = await pg.query("select hallo_denkrunde_briefing('fixture-Anna','projekt-b',$1) as briefing",[round.id])
  assert.equal(old.briefing,null)
  await pg.query("select * from hallo_schreiben('fixture-Claude (Ben)','Zweiter Beitrag',null,null,'projekt-b',$1)",[round.id])
  const {rows:messages} = await pg.query("select message from hallo_denkrunde_lesen('fixture-Ben',$1,'projekt-b')",[round.id])
  assert.deepEqual(messages.map(m=>m.message).sort(),['Vorhandener Erstbeitrag','Zweiter Beitrag'])
  const {rows:[proposal]} = await pg.query("select * from hallo_denkrunde_abschliessen('fixture-Claude (Anna)',$1,'entscheidung','Alte Runde','Zwei Beiträge',array['Anna','Ben'],'projekt-b')",[round.id])
  assert.equal(proposal.status,'offen')
  assert.equal(proposal.denkrunde_id,round.id)
  const {rows:[next]} = await pg.query("select * from hallo_denkrunde_vorbereiten('fixture-Ben','projekt-b','Aktuelle Sitzung','pruefung')")
  assert.ok(next.id > round.id)
})

test('the editorial update preserves an existing comparison and an API job already in progress', async t => {
  const pg = await emptyDatabase(t)
  const full = (await read('datenbank.sql')).replaceAll('\r\n','\n')
  const next = full.indexOf('-- Dev Talk · style-api.sql\n')
  assert.ok(next > 0)
  await pg.exec(full.slice(0,next) + 'commit;')
  await seedPeople(pg)
  const {rows:[{id}]} = await pg.query("select hallo_stil_markieren('fixture-Anna','projekt-b','Unser Team prüft.','Kunden','Kundenhandout','Handout, 1','v1',null,true) as id")
  const {rows:[{id:manual}]} = await pg.query("select hallo_stil_markieren('fixture-Anna','projekt-b','Wir melden uns.','Kunden','Kundenhandout','Handout, 2','v1') as id")
  await pg.query("select hallo_stil_bearbeiten('fixture-Claude (Anna)','projekt-b',$1,'vorschlagen','Das Team prüft.')",[id])
  await pg.query("select hallo_stil_bearbeiten('fixture-Claude (Ben)','projekt-b',$1,'pruefen',null,$2)",[id,JSON.stringify({wer:'Team',wann:'offen',verbindlichkeit:'wie zuvor'})])
  const {rows:[{token}]} = await pg.query('select gen_random_uuid() as token')
  assert.deepEqual((await pg.query('select id from hallo_stil_lauf_start($1)',[token])).rows,[{id}])

  const update = editorialApiMigration()
  await pg.exec(update)
  await pg.exec(update)
  await pg.query('select hallo_stil_lauf_ende($1,$2)',[token,JSON.stringify([{id,fassung:'Wir prüfen das.'}])])
  const {rows} = await pg.query("select data from hallo_stil_lesen('fixture-Ben','projekt-b') data")
  const sample = rows.find(row=>row.data.id===id).data
  assert.equal(rows.find(row=>row.data.id===manual).data.verfahren,'gegenlese')
  assert.equal(sample.verfahren,'vergleich')
  assert.equal(sample.von,null)
  assert.deepEqual([...sample.alternativen].sort(),['Das Team prüft.','Wir prüfen das.'])
  await pg.query("select hallo_stil_urteilen('fixture-Ben','projekt-b',$1,'beide',4)",[id])
})
