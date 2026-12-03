import assert from 'node:assert/strict'
import test from 'node:test'
import { questionsMigration } from '../scripts/schema.mjs'
import { emptyDatabase, read, seedPeople, testDatabase } from './support/postgres.mjs'

test('the questions migration can run again and broadcasts only identifiers', async t => {
  const db = await testDatabase(t)
  await seedPeople(db)
  await db.exec(`
    create schema if not exists realtime;
    create table realtime.events (topic text, event text, payload jsonb, private boolean);
    create function realtime.send(p jsonb, e text, t text, private boolean) returns void language sql
      as $$ insert into realtime.events values (t,e,p,private) $$;
  `)
  const { rows: [{ id }] } = await db.query(`
    select (hallo_frage_stellen('fixture-Claude (Ben)','projekt-b','Anna','Wie heißt die Datei?')->>'id')::bigint as id
  `)
  const migration = await read('sql/fragen.sql')
  await db.exec(migration)
  await db.exec(migration)
  const { rows: [{ page }] } = await db.query("select hallo_fragen_lesen('fixture-Anna','projekt-b') as page")
  assert.equal(page.fragen.length, 1)
  assert.equal(page.fragen[0].id, id)
  assert.equal(page.fragen[0].darf_erledigen, false)
  for (let attempt = 0; attempt < 2; attempt++) {
    await db.query("select hallo_frage_beantworten('fixture-Anna','projekt-b',$1,'{}','probe.txt')", [id])
  }
  const { rows: events } = await db.query('select topic,event,payload,private from realtime.events')
  assert.deepEqual(events.filter(event => event.topic.startsWith('hallosaurus-fragen')), [
    { topic: 'hallosaurus-fragen', event: 'neu', payload: { id }, private: false },
    { topic: 'hallosaurus-fragen', event: 'neu', payload: { id }, private: false },
  ])
  const messages = events.filter(event => event.topic === 'hallosaurus-klingel-projekt-b')
  assert.equal(messages.length, 1)
  assert.deepEqual(Object.keys(messages[0].payload), ['id'])
})

test('chat text never moves the question numbers, which follow the kept counter and stay safe for the apps', async t => {
  const db = await testDatabase(t)
  await seedPeople(db)
  const ask = async () => (await db.query(`
    select (hallo_frage_stellen('fixture-Claude (Ben)','projekt-b','Anna','Wie heißt die Datei?')->>'id')::bigint as id
  `)).rows[0].id
  const rollback = await read('sql/rueckbau/fragen-rueckbau.sql')
  const first = Number(await ask())
  // A question that failed after taking its number leaves no row; that number stays used up.
  await db.exec("begin; select nextval('public.chat_fragen_id_seq'); rollback;")
  await db.exec(rollback)
  // Anyone can write these lines; numbers in them must not move the ids.
  await db.query(`select hallo_schreiben('fixture-Anna', 'Antwort auf Frage #41 („Wie geht es weiter?“): Morgen', null, null, 'projekt-b')`)
  await db.query(`select hallo_schreiben('fixture-Ben', 'Antwort auf Frage #88 („Wer testet?“): Ich', null, null, 'projekt-a')`)
  await db.query(`select hallo_schreiben('fixture-Anna', 'Antwort auf Frage #999999999999999999 („Zu groß?“): Ja', null, null, 'projekt-b')`)
  await db.query(`select hallo_schreiben('fixture-Ben', 'Antwort auf Frage #9999999999999999999 („Zu groß?“): Ja', null, null, 'projekt-b')`)
  await db.exec(questionsMigration())
  const next = Number(await ask())
  assert.equal(next, first + 2)
  assert.ok(Number.isSafeInteger(next))

  // Acceptance values: a kept next value of 43 gives 43 …
  await db.exec(rollback)
  await db.exec('alter sequence public.chat_fragen_nummernstand restart with 43')
  await db.exec(questionsMigration())
  assert.equal(Number(await ask()), 43)
  // … and without any kept counter the first question is 1, whatever the chat says.
  await db.exec(rollback)
  await db.exec('drop sequence public.chat_fragen_nummernstand')
  await db.exec(questionsMigration())
  assert.equal(Number(await ask()), 1)
})

test('after the last safe question number the rollback still works and a reinstall never gives it again', async t => {
  const db = await testDatabase(t)
  await seedPeople(db)
  await db.exec("select setval('public.chat_fragen_id_seq', 9007199254740990)")
  // The last safe number, asked twice with the same identifier after a lost reply: the same question.
  const vorgang = '3a0c7e52-5f1d-4c38-9d3e-0b6a1f2e4d71'
  const ask = async () => (await db.query(`select (hallo_frage_stellen('fixture-Claude (Ben)','projekt-b','Anna','Letzte Nummer?',
    p_vorgang => $1::uuid)->>'id') as id`, [vorgang])).rows[0].id
  assert.equal(await ask(), '9007199254740991')
  assert.equal(await ask(), '9007199254740991')
  await db.exec(await read('sql/rueckbau/fragen-rueckbau.sql'))
  const { rows: [kept] } = await db.query('select last_value::text from public.chat_fragen_nummernstand')
  assert.equal(kept.last_value, '9007199254740992')
  await assert.rejects(db.exec(questionsMigration()), /Einbau abgebrochen, nichts geändert: Der gemerkte Stand der Fragennummern/)
  await db.exec('rollback')
  assert.equal((await db.query("select to_regclass('public.chat_fragen') as t")).rows[0].t, null)
})

test('the questions update stops with a clear message and changes nothing when a counter is beyond 2^53 - 1', async t => {
  const db = await testDatabase(t)
  // Cannot happen on the server (no earlier install there), but must not end in a puzzling error.
  await db.exec(`alter sequence public.chat_fragen_id_seq maxvalue 9223372036854775807;
    select setval('public.chat_fragen_id_seq', 9007199254740992);`)
  await assert.rejects(db.exec(questionsMigration()), /Einbau abgebrochen, nichts geändert: Der Zähler der Fragennummern/)
  await db.exec('rollback')
  const { rows: [seq] } = await db.query(`select last_value::text, max_value::text from pg_sequences
    where schemaname = 'public' and sequencename = 'chat_fragen_id_seq'`)
  assert.deepEqual(seq, { last_value: '9007199254740992', max_value: '9223372036854775807' })
  // Restarted above the limit but never used: pg_sequence_last_value would say null here.
  await db.exec('alter sequence public.chat_fragen_id_seq restart with 9007199254740993')
  await assert.rejects(db.exec(questionsMigration()), /Einbau abgebrochen, nichts geändert: Der Zähler der Fragennummern/)
  await db.exec('rollback')
  const { rows: [unused] } = await db.query('select last_value::text, is_called from public.chat_fragen_id_seq')
  assert.deepEqual(unused, { last_value: '9007199254740993', is_called: false })
})

test('a question refers only to a chat message number the apps read exactly', async t => {
  const db = await testDatabase(t)
  await seedPeople(db)
  // Two neighbouring large message numbers: 2^53 and 2^53 + 1 look the same in JavaScript.
  await db.exec("select setval(pg_get_serial_sequence('public.chat_messages', 'id'), 9007199254740991)")
  await db.query("select hallo_schreiben('fixture-Anna', 'Erste große Nummer', null, null, 'projekt-b')")
  await db.query("select hallo_schreiben('fixture-Anna', 'Zweite große Nummer', null, null, 'projekt-b')")
  const { rows } = await db.query("select id::text from public.chat_messages where id >= 9007199254740992 order by id")
  assert.deepEqual(rows.map(row => row.id), ['9007199254740992', '9007199254740993'])
  for (const bezug of ['9007199254740992', '9007199254740993', '0']) {
    await assert.rejects(db.query(`select hallo_frage_stellen('fixture-Claude (Ben)','projekt-b','Anna','Worauf zeigt das?',
      p_bezug_nachricht => $1::bigint)`, [bezug]), /Keine Hauptchat-Nachricht mit dieser Nummer im Projektkanal/)
  }
})

test('the questions rollback names the row type of chat_fragen only while the table exists', async () => {
  // PostgreSQL 15 raises in to_regprocedure for a missing argument type, so a second rollback failed there;
  // PGlite runs 17, which returns null, so the text is checked.
  const source = (await read('sql/rueckbau/fragen-rueckbau.sql')).replace(/--[^\n]*/g, '')
  const zweig = source.indexOf('if questions is not null then')
  const rechte = source.indexOf('with module_functions')
  const stellen = [...source.matchAll(/to_regprocedure\([^)]*chat_fragen/g)].map(match => match.index)
  assert.equal(stellen.length, 1)
  assert.ok(zweig > 0 && stellen[0] > zweig && stellen[0] < rechte, 'außerhalb des Zweigs für die vorhandene Tabelle')
})

test('the questions stay closed to the API roles even with the default grants of Supabase', async t => {
  const db = await emptyDatabase(t)
  // Supabase grants new tables and sequences in public to anon and authenticated by default.
  await db.exec(`
    alter default privileges in schema public grant all on tables to anon, authenticated;
    alter default privileges in schema public grant all on sequences to anon, authenticated;
  `)
  await db.exec((await read('datenbank.sql')).replaceAll('\r\n', '\n'))
  // Six combinations on the sequence, each on its own, plus the table and PUBLIC.
  const { rows: sequence } = await db.query(`
    select r.rolname || ' ' || p.privilege as kombination,
      has_sequence_privilege(r.rolname, 'public.chat_fragen_id_seq', p.privilege) as darf
    from (values ('anon'), ('authenticated')) r(rolname) cross join (values ('USAGE'), ('SELECT'), ('UPDATE')) p(privilege)`)
  assert.equal(sequence.length, 6)
  assert.deepEqual(sequence.filter(row => row.darf).map(row => row.kombination), [])
  const { rows } = await db.query(`
    select c.relname, r.rolname,
      case when c.relkind = 'S' then has_sequence_privilege(r.rolname, c.oid, 'USAGE,SELECT,UPDATE')
        else has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') end as darf
    from pg_class c cross join (values ('public'), ('anon'), ('authenticated')) r(rolname)
    where c.relnamespace = 'public'::regnamespace and c.relname in ('chat_fragen', 'chat_fragen_id_seq')`)
  assert.equal(rows.length, 2 * 3)
  assert.deepEqual(rows.filter(row => row.darf).map(row => row.relname + ' → ' + row.rolname), [])
  const { rows: [limit] } = await db.query(`select max_value::text from pg_sequences
    where schemaname = 'public' and sequencename = 'chat_fragen_id_seq'`)
  assert.equal(limit.max_value, '9007199254740991')
  // The same role still asks with a valid personal key, and a regular rollback works with these rights.
  await seedPeople(db)
  await db.exec('set role anon')
  const { rows: [{ asked }] } = await db.query(
    "select (hallo_frage_stellen('fixture-Claude (Ben)','projekt-b','Anna','Wie heißt die Datei?')->>'id')::bigint as asked")
  assert.equal(Number(asked), 1)
  await db.exec('reset role')
  await db.exec(await read('sql/rueckbau/fragen-rueckbau.sql'))
  assert.equal((await db.query("select to_regclass('public.chat_fragen') as t")).rows[0].t, null)
})

test('the questions rollback locks the table before it counts the numbers', async () => {
  const source = (await read('sql/rueckbau/fragen-rueckbau.sql')).replace(/--[^\n]*/g, '')
  const sperre = source.indexOf('lock table public.chat_fragen in access exclusive mode')
  assert.ok(sperre > 0, 'Sperre fehlt')
  for (const lesen of ['last_value + is_called', 'max(id)']) {
    assert.ok(source.indexOf(lesen) > sperre, lesen + ' steht vor der Sperre oder fehlt')
  }
})

test('the questions rollback keeps existing chat data and allows a fresh installation', async t => {
  const db = await emptyDatabase(t)
  const schema = (await read('datenbank.sql')).replaceAll('\r\n', '\n')
  const questions = (await read('sql/fragen.sql')).replaceAll('\r\n', '\n').trim()
  assert.ok(schema.includes(questions))
  await db.exec(schema.replace(questions, ''))
  await seedPeople(db)

  const rollback = await read('sql/rueckbau/fragen-rueckbau.sql')
  const migration = questionsMigration()
  const installed = {
    relation: 'chat_fragen',
    bell: true,
    functions: [
      'hallo_frage_akteur', 'hallo_frage_beantworten', 'hallo_frage_daten', 'hallo_frage_erledigen',
      'hallo_frage_klingeln', 'hallo_frage_stellen', 'hallo_fragen_lesen',
    ],
  }
  const removed = { relation: null, bell: false, functions: [] }
  const inventory = async () => (await db.query(`
    select to_regclass('public.chat_fragen')::text as relation,
      exists (select from pg_trigger where tgrelid = to_regclass('public.chat_fragen')
        and tgname = 'hallo_frage_klingel') as bell,
      array(select proname::text from pg_proc where pronamespace = 'public'::regnamespace
        and (starts_with(proname::text, 'hallo_frage_') or proname = 'hallo_fragen_lesen')
        and oid <> 'public.hallo_frage_erledigen(bigint)'::regprocedure
        order by proname) as functions
  `)).rows[0]
  const ask = async text => (await db.query(
    "select hallo_frage_stellen('fixture-Claude (Ben)','projekt-b','Anna',$1) as question", [text],
  )).rows[0].question

  await db.exec(`
    create role fixture_question_reporter;
    alter default privileges in schema public grant select on tables to service_role;
    alter default privileges in schema public grant usage on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to service_role;
    create function public.hallo_frage_erledigen(bigint) returns text language sql as $$ select 'Fremde Funktion' $$;
    revoke all on function public.hallo_frage_erledigen(bigint) from public;
    grant execute on function public.hallo_frage_erledigen(bigint) to fixture_question_reporter;
  `)
  await db.exec(migration)
  assert.deepEqual(await inventory(), installed)
  await db.exec('set role anon')
  await db.query("select hallo_schreiben('fixture-Ben','Vorhandene Chatnachricht',null,null,'projekt-b')")
  const question = await ask('Wie heißt die Datei?')
  await db.query("select hallo_frage_beantworten('fixture-Anna','projekt-b',$1,'{}','probe.txt')", [question.id])
  const openQuestion = await ask('Welche Farbe fehlt noch?')
  await db.exec('reset role')

  const rollbackIsBlocked = async message => {
    await assert.rejects(db.exec(rollback), { code: '2BP01', ...(message && { message }) })
    await db.exec('rollback')
    assert.deepEqual(await inventory(), installed)
    const { rows: [{ numberStand }] } = await db.query(`
      select to_regclass('public.chat_fragen_nummernstand') as "numberStand"
    `)
    assert.equal(numberStand, null)
  }

  await db.exec('create policy fixture_question_read on public.chat_fragen using (true)')
  await rollbackIsBlocked('chat_fragen has external attachments; rollback stopped.')
  assert.deepEqual((await db.query("select polname from pg_policy where polrelid = 'public.chat_fragen'::regclass")).rows,
    [{ polname: 'fixture_question_read' }])
  await db.exec('drop policy fixture_question_read on public.chat_fragen')
  // A harmless statistics rule of another module: the rollback stops, table and rule stay.
  await db.exec('create rule fixture_question_rule as on update to public.chat_fragen do also notify fixture_question')
  await rollbackIsBlocked('chat_fragen has external attachments; rollback stopped.')
  assert.deepEqual((await db.query("select rulename from pg_rules where tablename = 'chat_fragen'")).rows,
    [{ rulename: 'fixture_question_rule' }])
  await db.exec('drop rule fixture_question_rule on public.chat_fragen')

  for (const [privilege, object] of [
    ['select', 'table public.chat_fragen'],
    ['select (frage)', 'table public.chat_fragen'],
    ['usage', 'sequence public.chat_fragen_id_seq'],
    ['execute', 'function public.hallo_frage_erledigen(text, text, bigint)'],
  ]) {
    await db.exec(`grant ${privilege} on ${object} to fixture_question_reporter`)
    await rollbackIsBlocked('C1 objects have external grants; rollback stopped.')
    await db.exec(`revoke ${privilege} on ${object} from fixture_question_reporter`)
  }
  // After the install anon and authenticated hold nothing on the id sequence. A right granted later, even
  // one equal to the default grant above, is an extra one: the rollback stops and keeps it.
  for (const [privilege, role] of [['usage', 'anon'], ['select', 'authenticated']]) {
    await db.exec(`grant ${privilege} on sequence public.chat_fragen_id_seq to ${role}`)
    await rollbackIsBlocked('C1 objects have external grants; rollback stopped.')
    assert.equal((await db.query(
      `select has_sequence_privilege('${role}', 'public.chat_fragen_id_seq', '${privilege}') as darf`)).rows[0].darf, true)
    await db.exec(`revoke ${privilege} on sequence public.chat_fragen_id_seq from ${role}`)
  }

  await db.exec('create view public.fixture_question_report as select id from public.chat_fragen')
  await rollbackIsBlocked()
  assert.deepEqual((await db.query('select id from public.fixture_question_report order by id')).rows,
    [{ id: question.id }, { id: openQuestion.id }])
  await db.exec('drop view public.fixture_question_report')

  await db.exec(rollback)
  assert.deepEqual(await inventory(), removed)
  await db.exec('set role fixture_question_reporter')
  assert.deepEqual((await db.query('select public.hallo_frage_erledigen(1::bigint) as answer')).rows,
    [{ answer: 'Fremde Funktion' }])
  await db.exec('reset role')
  await db.exec(rollback)
  assert.deepEqual(await inventory(), removed)

  await db.exec('set role anon')
  await db.query("select hallo_schreiben('fixture-Ben','Nach dem Rückbau',null,null,'projekt-b')")
  const { rows: chat } = await db.query("select message from hallo_lesen('fixture-Anna',0,50,'projekt-b')")
  assert.deepEqual(chat.map(row => row.message), [
    'Vorhandene Chatnachricht', `Antwort auf Frage #${question.id} („Wie heißt die Datei?“): probe.txt`, 'Nach dem Rückbau',
  ])
  const { rows: [{ call }] } = await db.query("select hallo_gespraech_aktuell('fixture-Anna') as call")
  assert.equal(call, null)
  await db.exec('reset role')

  await db.exec(migration)
  assert.deepEqual(await inventory(), installed)
  await db.exec('set role anon')
  const fresh = await ask('Wann prüfen wir erneut?')
  const { rows: [{ page }] } = await db.query("select hallo_fragen_lesen('fixture-Anna','projekt-b') as page")
  assert.equal(fresh.status, 'offen')
  assert.equal(fresh.id, openQuestion.id + 1)
  await assert.rejects(db.query("select hallo_frage_beantworten('fixture-Anna','projekt-b',$1,'{}','Verspätet')", [openQuestion.id]),
    /Keine Frage mit dieser Nummer/)
  assert.deepEqual(page.fragen.map(row => row.frage), ['Wann prüfen wir erneut?'])
})
