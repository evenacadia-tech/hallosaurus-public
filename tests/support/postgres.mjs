import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { devTalkMigration } from '../../scripts/schema.mjs'

export const root = new URL('../../',import.meta.url)
export const read = name => readFile(new URL(name,root),'utf8')

export async function emptyDatabase(t) {
  const pg = new PGlite()
  t.after(() => pg.close())
  // Supabase provides these roles, publication and storage tables before app migrations run.
  await pg.exec(`
    create role anon; create role authenticated; create role service_role;
    create publication supabase_realtime;
    create schema storage;
    create table storage.objects (bucket_id text);
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint);
  `)
  return pg
}

export async function testDatabase(t) {
  const pg = await emptyDatabase(t)
  const schema = (await read('datenbank.sql')).replaceAll('\r\n','\n')
  const update = devTalkMigration()
  assert.ok(schema.endsWith(update), 'Bitte das Gesamtschema mit node scripts/schema.mjs aktualisieren.')
  const files = (await readdir(new URL('sql/',root))).filter(name => name.endsWith('.sql'))
  for (const name of files) assert.ok(update.includes('-- Dev Talk · ' + name + '\n'), name + ' fehlt im Update')
  await pg.exec(schema)
  return pg
}

export async function seedPeople(pg) {
  await pg.exec(`
    insert into public.teilnehmer(name,art) values ('Anna','mensch'),('Ben','mensch');
    insert into public.teilnehmer(name,art,mensch_id)
      select 'Claude (' || name || ')','claude',id from public.teilnehmer where art = 'mensch';
    insert into public.schluessel(hash,teilnehmer_id) select public.hallo_hash('fixture-' || name),id from public.teilnehmer;
  `)
}
