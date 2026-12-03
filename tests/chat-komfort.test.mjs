import assert from 'node:assert/strict'
import test from 'node:test'
import { emptyDatabase, read, seedPeople, testDatabase } from './support/postgres.mjs'

// The module reaches the live server as an update file, so a second run must change nothing.
test('running the chat comfort schema again keeps pins and replies', async t => {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  const { rows: [{ id }] } = await pg.query("select id from public.hallo_schreiben('fixture-Anna','Bleibt',null,null,'projekt-b')")
  await pg.query("select public.hallo_pin_setzen('fixture-Ben','projekt-b',$1)", [id])
  await pg.query("select public.hallo_antworten('fixture-Ben','projekt-b','Ja',$1)", [id])
  await pg.exec(await read('sql/chat-komfort.sql'))
  const { rows: [counts] } = await pg.query('select (select count(*) from public.chat_pins) pins, (select count(*) from public.chat_bezuege) bezuege')
  assert.deepEqual([Number(counts.pins), Number(counts.bezuege)], [1, 1])
})

// A database whose server hands new objects rights of its own, as Supabase does.
async function wieSupabase(t) {
  const pg = await emptyDatabase(t)
  await pg.exec(`alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`)
  await pg.exec((await read('datenbank.sql')).replaceAll('\r\n', '\n'))
  return pg
}

const rueckbauDatei = 'sql/rueckbau/chat-komfort-rueckbau.sql'

// After the change the rollback aborts and leaves everything standing.
async function verweigert(pg, aendern, zurueck) {
  await pg.exec(aendern)
  await assert.rejects(pg.exec(await read(rueckbauDatei)), /Rückbau abgebrochen/, aendern)
  await pg.exec('rollback')
  assert.ok((await pg.query("select to_regclass('public.chat_pins') is not null as da")).rows[0].da)
  await pg.exec(zurueck)
}

test('the comfort tables and the pin counter stay closed to the API roles even with the default grants of Supabase', async t => {
  const pg = await wieSupabase(t)
  const { rows } = await pg.query(`
    select c.relname, r.rolname,
      case when c.relkind = 'S' then has_sequence_privilege(r.rolname, c.oid, 'USAGE,SELECT,UPDATE')
        else has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') end as darf
    from pg_class c cross join (values ('public'), ('anon'), ('authenticated')) r(rolname)
    where c.relnamespace = 'public'::regnamespace and c.relname in ('chat_pins', 'chat_bezuege', 'chat_pins_id_seq')`)
  assert.equal(rows.length, 3 * 3)
  assert.deepEqual(rows.filter(row => row.darf).map(row => row.relname + ' → ' + row.rolname), [])
  // The calls of the app still number their pins with the counter closed.
  await seedPeople(pg)
  const { rows: [{ id }] } = await pg.query("select id from public.hallo_schreiben('fixture-Anna','Merken',null,null,'projekt-b')")
  await pg.exec('grant usage on schema public to anon')
  await pg.exec('set role anon')
  await pg.query("select public.hallo_pin_setzen('fixture-Anna','projekt-b',$1)", [id])
  await pg.query("select public.hallo_antworten('fixture-Anna','projekt-b','Ja',$1)", [id])
  await pg.query("select public.hallo_pin_loesen('fixture-Ben','projekt-b',$1)", [id])
  await pg.exec('reset role')
  assert.equal((await pg.query('select count(*)::int n from public.chat_pins')).rows[0].n, 0)
})

// Every function, table, index, sequence, column, trigger and publication entry of the public schema
// with its rights.
async function bestand(pg) {
  const { rows } = await pg.query(`
    select 'fn ' || p.oid::regprocedure::text as name,
      concat_ws(' | ', replace(p.prosrc, chr(13), ''), pg_get_function_result(p.oid), p.prosecdef, p.proacl::text) as stand
      from pg_proc p where p.pronamespace = 'public'::regnamespace
    union all
    select 'rel ' || c.relname, concat_ws(' | ', c.relkind, c.relrowsecurity, c.relacl::text)
      from pg_class c where c.relnamespace = 'public'::regnamespace
    union all
    select 'col ' || c.table_name || '.' || c.column_name, concat_ws(' | ', c.data_type, c.is_nullable, c.column_default, a.attacl::text)
      from information_schema.columns c join pg_attribute a
        on a.attrelid = format('public.%I', c.table_name)::regclass and a.attname = c.column_name
      where c.table_schema = 'public'
    union all
    select 'trg ' || t.tgrelid::regclass::text || '.' || t.tgname, pg_get_triggerdef(t.oid)
      from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
    union all
    select 'pub ' || pubname || '.' || tablename, schemaname from pg_publication_tables
    order by 1`)
  return new Map(rows.map(r => [r.name, r.stand]))
}

test('the rollback drops earlier comfort drafts, keeps foreign overloads and refuses foreign rules and rights', async t => {
  const pg = await testDatabase(t)
  // The first drafts as they were, and a foreign overload.
  await pg.exec(await read('tests/support/chat-komfort-entwurf.sql'))
  await pg.exec(`create role fremd;
    create function public.hallo_chat_suchen(p_text text) returns text language sql as 'select p_text';`)
  await verweigert(pg, 'create policy fremd on public.chat_pins for select using (true)', 'drop policy fremd on public.chat_pins')
  await verweigert(pg, 'grant select on public.chat_bezuege to anon', 'revoke select on public.chat_bezuege from anon')
  await verweigert(pg, 'grant select on public.chat_pins to service_role', 'revoke select on public.chat_pins from service_role')
  await verweigert(pg, 'grant execute on function public.hallo_pin_klingeln(text,bigint) to public',
    'revoke execute on function public.hallo_pin_klingeln(text,bigint) from public')
  await verweigert(pg, 'grant execute on function public.hallo_pin_klingeln(text,bigint) to anon',
    'revoke execute on function public.hallo_pin_klingeln(text,bigint) from anon')
  await verweigert(pg, 'grant select (kanal) on public.chat_pins to anon', 'revoke select (kanal) on public.chat_pins from anon')
  await verweigert(pg, 'grant usage on sequence public.chat_pins_id_seq to fremd',
    'revoke usage on sequence public.chat_pins_id_seq from fremd')
  await verweigert(pg, 'grant execute on function public.hallo_chat_suchen(text,text,text,int) to fremd',
    'revoke execute on function public.hallo_chat_suchen(text,text,text,int) from fremd')
  // A rule of another module on either table: the rollback stops, table and rule stay.
  for (const tabelle of ['chat_pins', 'chat_bezuege']) {
    await pg.exec(`create rule fremd_regel as on update to public.${tabelle} do also notify fremd`)
    await assert.rejects(pg.exec(await read(rueckbauDatei)), /Rückbau abgebrochen: Auf chat_pins oder chat_bezuege liegt eine Regel/)
    await pg.exec('rollback')
    assert.deepEqual((await pg.query('select tablename, rulename from pg_rules where rulename = $1', ['fremd_regel'])).rows,
      [{ tablename: tabelle, rulename: 'fremd_regel' }])
    await pg.exec(`drop rule fremd_regel on public.${tabelle}`)
  }
  await pg.exec(await read(rueckbauDatei))
  const { rows } = await pg.query(`select oid::regprocedure::text as f from pg_proc
    where proname in ('hallo_chat_suchen', 'hallo_antworten') order by 1`)
  assert.deepEqual(rows.map(r => r.f), ['hallo_chat_suchen(text)'])
})

// The signature and a phrase are not enough to take a function for one of the earlier drafts.
test('the rollback leaves foreign functions that only resemble the earlier drafts', async t => {
  const pg = await testDatabase(t)
  await pg.exec(`
    create function public.hallo_chat_suchen(p_schluessel text, p_kanal text, p_text text, p_limit int)
      returns void language plpgsql as $f$ begin raise exception 'Der Suchbegriff ist zu lang.'; end $f$;
    create function public.hallo_antworten(p_schluessel text, p_kanal text, p_text text, p_antwort_auf bigint,
      p_anhang_url text, p_anhang_typ text) returns public.chat_messages language plpgsql security definer set search_path = '' as $f$
      declare m public.chat_messages; begin perform 1 from public.chat_messages where false; return m; end $f$;
    create function public.fremd_auswertung() returns bigint language plpgsql as $f$
      begin return (select count(*) from public.chat_bezuege); end $f$;`)
  // A foreign function that reads a comfort table would stay behind broken (42P01): the rollback stops and
  // leaves it working.
  await assert.rejects(pg.exec(await read(rueckbauDatei)),
    /Rückbau abgebrochen: Die Funktion fremd_auswertung\(\) liest chat_pins oder chat_bezuege/)
  await pg.exec('rollback')
  assert.equal(Number((await pg.query('select public.fremd_auswertung() as n')).rows[0].n), 0)
  await pg.exec('drop function public.fremd_auswertung()')
  await pg.exec(await read(rueckbauDatei))
  const { rows } = await pg.query(`select oid::regprocedure::text as f from pg_proc
    where proname in ('hallo_chat_suchen', 'hallo_antworten') order by 1`)
  assert.deepEqual(rows.map(r => r.f), ['hallo_antworten(text,text,text,bigint,text,text)', 'hallo_chat_suchen(text,text,text,integer)'])
  // Both stay usable: called, not only listed.
  assert.deepEqual((await pg.query("select (public.hallo_antworten('a','b','c',1,null,null)).id")).rows, [{ id: null }])
  await assert.rejects(pg.query("select public.hallo_chat_suchen('a','b','c',1)"), /Der Suchbegriff ist zu lang/)
})

// If a foreign sequence already holds the usual name, PostgreSQL names the pin counter differently.
// Install and rollback must reach the real counter and never touch the foreign one.
test('the pin counter is found through its column, and a foreign sequence with its usual name stays untouched', async t => {
  const pg = await emptyDatabase(t)
  await pg.exec(`alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    create role fixture_fremd_leser;
    create sequence public.chat_pins_id_seq;
    grant usage, select on sequence public.chat_pins_id_seq to fixture_fremd_leser;`)
  const fremdeRechte = async () =>
    (await pg.query("select relacl::text as acl from pg_class where oid = 'public.chat_pins_id_seq'::regclass")).rows[0].acl
  const vorher = await fremdeRechte()
  assert.match(vorher, /anon=rwU/)
  await pg.exec((await read('datenbank.sql')).replaceAll('\r\n', '\n'))
  const { rows: [{ zaehler }] } = await pg.query("select pg_get_serial_sequence('public.chat_pins', 'id') as zaehler")
  assert.notEqual(zaehler, 'public.chat_pins_id_seq')
  const { rows } = await pg.query(`select r.rolname || ' ' || p.recht as kombination
    from (values ('anon'), ('authenticated')) r(rolname) cross join (values ('USAGE'), ('SELECT'), ('UPDATE')) p(recht)
    where has_sequence_privilege(r.rolname, $1, p.recht)`, [zaehler])
  assert.deepEqual(rows, [])
  assert.equal(await fremdeRechte(), vorher)
  await pg.exec(await read(rueckbauDatei))
  assert.equal((await pg.query("select to_regclass('public.chat_pins') is null as weg")).rows[0].weg, true)
  assert.equal(await fremdeRechte(), vorher)
})

// An earlier draft table had no vorgang column; the update adds it.
test('the update completes a draft reply table without its send number', async t => {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  await pg.exec(`drop table public.chat_bezuege;
    create table public.chat_bezuege (
      nachricht_id bigint primary key references public.chat_messages (id) on delete cascade,
      antwort_auf bigint not null references public.chat_messages (id) on delete cascade,
      created_at timestamptz not null default clock_timestamp(),
      check (nachricht_id <> antwort_auf));`)
  await pg.exec(await read('sql/chat-komfort.sql'))
  await pg.exec(await read('sql/chat-komfort.sql'))
  const { rows: [{ id }] } = await pg.query("select id from public.hallo_schreiben('fixture-Anna','Frage',null,null,'projekt-b')")
  for (let versuch = 0; versuch < 2; versuch++) {
    await pg.query("select public.hallo_antworten('fixture-Ben','projekt-b','Antwort',$1,null,null,'00000000-0000-4000-8000-000000000009')", [id])
  }
  assert.equal((await pg.query('select count(*)::int n from public.chat_bezuege')).rows[0].n, 1)
  assert.deepEqual((await pg.query(`select conname from pg_constraint
    where conrelid = 'public.chat_bezuege'::regclass and contype = 'u'`)).rows, [{ conname: 'chat_bezuege_vorgang_key' }])
})

// Supabase hands new tables, sequences and functions rights of its own; exactly those must not stop
// the rollback, while anything added on top does, also for the same roles.
test('the chat comfort rollback runs where the server grants rights by default and stops at additions', async t => {
  const pg = await wieSupabase(t)
  await verweigert(pg, 'grant execute on function public.hallo_pin_setzen(text,text,bigint) to authenticated with grant option',
    'revoke grant option for execute on function public.hallo_pin_setzen(text,text,bigint) from authenticated')
  await verweigert(pg, 'grant usage on sequence public.chat_pins_id_seq to service_role with grant option',
    'revoke grant option for usage on sequence public.chat_pins_id_seq from service_role')
  await verweigert(pg, 'grant select (gesetzt_von) on public.chat_pins to service_role',
    'revoke select (gesetzt_von) on public.chat_pins from service_role')
  await verweigert(pg, 'grant usage on sequence public.chat_pins_id_seq to anon',
    'revoke usage on sequence public.chat_pins_id_seq from anon')
  await pg.exec(await read(rueckbauDatei))
  assert.equal((await pg.query("select to_regclass('public.chat_pins') is null as weg")).rows[0].weg, true)
})

// One connection only here: that both tables are locked before anything is looked at stands in for a
// second session that would have to wait.
test('the chat comfort rollback locks both tables before it checks them', async t => {
  const pg = await testDatabase(t)
  const rueckbau = await read(rueckbauDatei)
  const ende = rueckbau.indexOf('-- Ab hier wird geprüft')
  assert.ok(ende > 0 && !rueckbau.slice(0, ende).includes('pg_policy'))
  await pg.exec(rueckbau.slice(0, ende))
  const { rows } = await pg.query(`select c.relname from pg_locks l join pg_class c on c.oid = l.relation
    where l.pid = pg_backend_pid() and l.mode = 'AccessExclusiveLock' and c.relname in ('chat_pins', 'chat_bezuege') order by 1`)
  assert.deepEqual(rows.map(row => row.relname), ['chat_bezuege', 'chat_pins'])
  await pg.exec('rollback')
})

test('the chat comfort rollback removes only the comfort objects; messages stay and the module returns', async t => {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  // Someone else's trigger, index and column right on the chat table must come through untouched.
  await pg.exec(`
    create function public.fremd_merken() returns trigger language plpgsql as 'begin return new; end';
    create trigger fremd_merken after insert on public.chat_messages for each row execute function public.fremd_merken();
    create index fremd_zeit on public.chat_messages (created_at);
    grant select (id) on public.chat_messages to service_role;`)
  const { rows: [{ id }] } = await pg.query("select id from public.hallo_schreiben('fixture-Ben','Frage',null,null,'projekt-b')")
  await pg.query("select public.hallo_pin_setzen('fixture-Anna','projekt-b',$1)", [id])
  await pg.query("select public.hallo_antworten('fixture-Anna','projekt-b','Antwort',$1,null,null,'00000000-0000-4000-8000-000000000002')", [id])
  const nachrichten = async () => (await pg.query('select * from public.chat_messages order by id')).rows
  const geschrieben = await nachrichten()
  const vorher = await bestand(pg)
  const rueckbau = await read('sql/rueckbau/chat-komfort-rueckbau.sql')
  await pg.exec(rueckbau)
  await pg.exec(rueckbau) // a second run does no harm
  const danach = await bestand(pg)
  const weg = [...vorher.keys()].filter(name => !danach.has(name))
  assert.deepEqual(weg.filter(name => name.startsWith('fn ')).map(name => name.slice(3, name.indexOf('('))).sort(),
    ['hallo_antworten', 'hallo_bezuege_lesen', 'hallo_chat_suchen', 'hallo_pin_klingeln', 'hallo_pin_loesen',
      'hallo_pin_setzen', 'hallo_pins_lesen'])
  assert.deepEqual(weg.filter(name => !name.startsWith('fn ') && !/^(rel|col) chat_(pins|bezuege)/.test(name)), [])
  assert.deepEqual([...danach.keys()].filter(name => /chat_(pins|bezuege)/.test(name)), [])
  for (const [name, stand] of danach) assert.equal(stand, vorher.get(name), name) // nothing else changed or appeared
  assert.deepEqual(['trg chat_messages.fremd_merken', 'rel fremd_zeit', 'pub supabase_realtime.lessons',
    'pub supabase_realtime.app_config'].filter(name => !danach.has(name)), [])
  assert.deepEqual(await nachrichten(), geschrieben)
  await pg.query("select public.hallo_schreiben('fixture-Ben','Geht weiter',null,null,'projekt-b')")
  assert.equal((await pg.query("select count(*)::int n from public.hallo_lesen('fixture-Anna',0,50,'projekt-b')")).rows[0].n, 3)
  await pg.exec(await read('sql/chat-komfort.sql'))
  const wieder = await bestand(pg)
  assert.deepEqual([...new Set([...vorher.keys(), ...wieder.keys()])].filter(name => wieder.get(name) !== vorher.get(name)), [])
  await pg.query("select public.hallo_pin_setzen('fixture-Anna','projekt-b',$1)", [id])
  assert.equal((await pg.query("select count(*)::int n from public.hallo_pins_lesen('fixture-Anna','projekt-b')")).rows[0].n, 1)
})
