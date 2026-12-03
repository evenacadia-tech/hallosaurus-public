import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import test from 'node:test'
import { emptyDatabase, read, root, seedPeople, testDatabase } from './support/postgres.mjs'
import { callMigration, chatComfortMigration, devTalkMigration, editorialApiMigration, questionsMigration } from '../scripts/schema.mjs'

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

test('the call rollback removes only the call objects, and the call update runs twice afterwards', async t => {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  const update = callMigration()
  const created = [...update.matchAll(/create or replace function public\.(\w+)\(/g)].map(m => m[1])
  assert.ok(created.length >= 20 && created.every(name => name.startsWith('hallo_gespraech_')), created.join(', '))
  const tables = ['gespraeche', 'gespraech_beitraege', 'gespraech_vorgaenge']
  const present = async () => {
    const {rows:[{relations}]} = await pg.query('select count(*)::int as relations from unnest($1::text[]) name where to_regclass($$public.$$ || name) is not null', [tables])
    const {rows:functions} = await pg.query("select proname from pg_proc where pronamespace = 'public'::regnamespace and proname like 'hallo\_gespraech\_%'")
    return { relations, functions: functions.map(row => row.proname) }
  }
  const call = async () => {
    const {rows:[{g}]} = await pg.query("select public.hallo_gespraech_anrufen('fixture-Anna','projekt-b',gen_random_uuid()) as g")
    return g
  }

  // A call that was taken and ended leaves its two lines in the main chat; the rollback keeps them.
  const ringing = await call()
  await pg.query("select public.hallo_gespraech_annehmen('fixture-Ben','projekt-b',$1)", [ringing.id])
  await pg.query("select public.hallo_gespraech_auflegen('fixture-Ben','projekt-b',$1)", [ringing.id])
  const chatLines = "select count(*)::int as n from public.chat_messages where message like 'Gespräch #' || $1 || ' %'"
  assert.equal((await pg.query(chatLines, [ringing.id])).rows[0].n, 2)
  assert.deepEqual((await present()).relations, tables.length)

  // A call that failed after taking its number leaves no row; the rollback must keep that number too.
  await pg.exec("begin; select nextval(pg_get_serial_sequence('public.gespraeche','id')); rollback;")
  const used = Number(ringing.id) + 1

  const rollback = await read('sql/rueckbau/gespraeche-rueckbau.sql')
  await pg.exec(rollback)
  assert.deepEqual(await present(), { relations: 0, functions: [] })
  await pg.exec(rollback)
  assert.equal((await pg.query(chatLines, [ringing.id])).rows[0].n, 2)
  // Only the small counter stays on purpose: it keeps the highest call number for a reinstall.
  const kept = "select hoechste from public.gespraeche_nummernstand"
  assert.deepEqual((await pg.query(kept)).rows.map(row => Number(row.hoechste)), [used])

  // The chat keeps working for an existing client, with the same rights as before.
  await pg.exec('set role anon')
  await pg.query("select * from public.hallo_schreiben('fixture-Anna','Nach dem Rückbau',null,null,'projekt-b')")
  const {rows:read_} = await pg.query("select message from public.hallo_lesen('fixture-Ben',0,200,'projekt-b')")
  assert.ok(read_.some(row => row.message === 'Nach dem Rückbau'))
  // Chat lines that only look like call lines must neither stop the update (a number beyond bigint)
  // nor move the call numbers (18 digits, above 2^53 − 1).
  await pg.query("select * from public.hallo_schreiben('fixture-Anna','Gespräch #123456789012345678901 begonnen',null,null,'projekt-b')")
  await pg.query("select * from public.hallo_schreiben('fixture-Anna','Gespräch #999999999999999999 begonnen',null,null,'projekt-b')")
  await pg.query("select * from public.hallo_schreiben('fixture-Ben','Verpasster Anruf #900719925474099 · Ben an Anna',null,null,'projekt-b')")
  await pg.exec('reset role')

  await pg.exec(update)
  await pg.exec(update)
  const restored = await present()
  assert.equal(restored.relations, tables.length)
  assert.deepEqual([...new Set(restored.functions)].sort(), [...new Set(created)].sort())
  await pg.exec('set role anon')
  const again = await call()
  assert.equal(again.status, 'klingelt')
  // The old chat lines still name #<id>; a new call must not take that number, or the old link would open it.
  // It follows the kept counter, not the chat text, and stays a safe integer for the apps.
  assert.ok(Number(again.id) > Number(ringing.id), `new call #${again.id} reuses a number from the chat (#${ringing.id})`)
  assert.equal(Number(again.id), used + 1)
  assert.ok(Number.isSafeInteger(Number(again.id)) && BigInt(again.id) <= 9007199254740991n)
  await pg.query("select public.hallo_gespraech_auflegen('fixture-Anna','projekt-b',$1)", [again.id])
  await pg.exec('reset role')

  // A rerun of the update never moves the numbers back, not even below a number a failed call used up:
  // part B takes the call with the larger number for the newer one.
  const seq = "pg_get_serial_sequence('public.gespraeche','id')"
  await pg.exec(`begin; select nextval(${seq}); select nextval(${seq}); rollback;`)
  const {rows:[{zuletzt}]} = await pg.query(`select pg_sequence_last_value(${seq}::regclass) as zuletzt`)
  await pg.exec(update)
  await pg.exec('set role anon')
  const latest = await call()
  assert.ok(Number(latest.id) > Number(zuletzt), `call #${latest.id} is not above the used number ${zuletzt}`)
  await pg.exec('reset role')
})

test('the call update stops with a clear message and changes nothing when a counter is beyond 2^53 − 1', async t => {
  const pg = await testDatabase(t)
  // Cannot happen on the server (no earlier install there), but must not end in a puzzling error.
  await pg.exec(`alter sequence public.gespraeche_id_seq maxvalue 9223372036854775807;
    select setval('public.gespraeche_id_seq', 9007199254740992);`)
  await assert.rejects(pg.exec(callMigration()), /Einbau abgebrochen, nichts geändert: Der Zähler der Gesprächsnummern/)
  await pg.exec('rollback')
  const {rows:[seq]} = await pg.query(`select last_value::text, max_value::text from pg_sequences
    where schemaname = 'public' and sequencename = 'gespraeche_id_seq'`)
  assert.deepEqual(seq, { last_value: '9007199254740992', max_value: '9223372036854775807' })
})

test('the call objects stay closed to the API roles even with the default grants of Supabase', async t => {
  const pg = await emptyDatabase(t)
  // Supabase grants new tables and sequences in public to anon and authenticated by default.
  await pg.exec(`
    alter default privileges in schema public grant all on tables to anon, authenticated;
    alter default privileges in schema public grant all on sequences to anon, authenticated;
  `)
  await pg.exec((await read('datenbank.sql')).replaceAll('\r\n','\n'))
  const {rows} = await pg.query(`
    select c.relname, c.relkind, r.rolname,
      case when c.relkind = 'S' then has_sequence_privilege(r.rolname, c.oid, 'USAGE,SELECT,UPDATE')
        else has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') end as darf
    from pg_class c cross join (values ('public'), ('anon'), ('authenticated')) r(rolname)
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'S')
      and c.relname in ('gespraeche', 'gespraech_beitraege', 'gespraech_vorgaenge', 'gespraeche_nummernstand',
        'gespraeche_id_seq', 'gespraech_beitraege_id_seq')`)
  assert.equal(rows.length, 6 * 3)
  assert.deepEqual(rows.filter(row => row.darf).map(row => row.relname + ' → ' + row.rolname), [])
  // No call or contribution number can pass 2^53 − 1, the largest integer the apps read exactly.
  const {rows:limits} = await pg.query(`select sequencename, max_value from pg_sequences
    where schemaname = 'public' and sequencename in ('gespraeche_id_seq', 'gespraech_beitraege_id_seq') order by 1`)
  assert.deepEqual(limits.map(row => [row.sequencename, String(row.max_value)]),
    [['gespraech_beitraege_id_seq', '9007199254740991'], ['gespraeche_id_seq', '9007199254740991']])
})

test('the chat comfort updates run twice on the full schema', async t => {
  const pg = await testDatabase(t)
  for (const update of [questionsMigration(), chatComfortMigration()]) {
    await pg.exec(update)
    await pg.exec(update)
  }
})
