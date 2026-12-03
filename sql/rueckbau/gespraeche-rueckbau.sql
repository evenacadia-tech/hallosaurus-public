-- Rückbau der Sprachfunktion: entfernt nur, was sql/gespraeche.sql angelegt hat.
-- Gelöscht werden auch alle Gespräche mit ihrem Gesprächsverlauf und ihren Mitschriften.
-- Bleiben: alle bestehenden Tabellen, Funktionen und Rechte, auch die Zeilen „Gespräch #n begonnen“,
-- „Gespräch #n beendet“ und „Verpasster Anruf #n“ im Hauptchat (das sind gewöhnliche Chatnachrichten).
-- Ebenso bleibt absichtlich der kleine Zähler public.gespraeche_nummernstand mit der höchsten Gesprächsnummer:
-- Ein Wiedereinbau nummeriert dahinter weiter, so führt ein alter „Gespräch #n“ nie zu einem neuen Gespräch.
-- Ohne cascade: Hängt wider Erwarten etwas anderes an diesen Objekten, bricht der Rückbau ab und
-- löscht nichts. Ein zweiter Lauf schadet nicht. Alte Clients rufen die Funktionen nie auf.
-- Liegt bewusst in sql/rueckbau/ und nicht direkt unter sql/: tests/support/postgres.mjs verlangt jede Datei dort im Update.
-- Geprüft in tests/postgres.test.mjs („the call rollback …“).

begin;

-- Den Höchststand sichern, bevor die Gespräche gehen. Die Tabelle legt der Rückbau notfalls selbst an,
-- falls ein älterer Stand ohne sie eingespielt war (gleiche Form wie in sql/gespraeche.sql).
create table if not exists public.gespraeche_nummernstand (
  eine boolean primary key default true check (eine),
  hoechste bigint not null check (hoechste between 0 and 9007199254740991)
);
alter table public.gespraeche_nummernstand enable row level security;
revoke all on public.gespraeche_nummernstand from public, anon, authenticated;
-- Erst sperren, dann zählen: Die Sperre wartet auf jeden laufenden Anruf, der schon eine Nummer
-- hat, und lässt keinen neuen mehr zu, bis der Rückbau fertig ist. Danach zählen Daten, Zählerstand
-- (auch eine verbrauchte Nummer ohne Zeile) und Merkstand; so kommt keine Nummer je wieder.
do $stand$
begin
  if to_regclass('public.gespraeche') is not null then
    lock table public.gespraeche in exclusive mode;
    insert into public.gespraeche_nummernstand (hoechste)
      select least(greatest(coalesce(max(id), 0),
          coalesce(pg_sequence_last_value(pg_get_serial_sequence('public.gespraeche', 'id')::regclass), 0)),
        9007199254740991) from public.gespraeche
      on conflict (eine) do update set hoechste = greatest(public.gespraeche_nummernstand.hoechste, excluded.hoechste);
  end if;
end $stand$;

drop trigger if exists hallo_gespraech_beitrag_klingel on public.gespraech_beitraege;
drop trigger if exists hallo_gespraech_klingel on public.gespraeche;

drop function if exists public.hallo_gespraech_anrufen(text, text, uuid, text, boolean);
drop function if exists public.hallo_gespraech_annehmen(text, text, bigint, boolean);
drop function if exists public.hallo_gespraech_ablehnen(text, text, bigint);
drop function if exists public.hallo_gespraech_auflegen(text, text, bigint);
drop function if exists public.hallo_gespraech_lebenszeichen(text, text, bigint);
drop function if exists public.hallo_gespraech_codex(text, text, bigint, boolean);
drop function if exists public.hallo_gespraech_nur_wir(text, text, bigint, text, uuid);
drop function if exists public.hallo_gespraech_beitrag(text, text, bigint, text, text, bigint, uuid, timestamptz, uuid);
drop function if exists public.hallo_gespraech_lesen(text, text, bigint, bigint, int);
drop function if exists public.hallo_gespraech_aktuell(text, text);
drop function if exists public.hallo_gespraech_liste(text, text, bigint, int);
drop function if exists public.hallo_gespraech_zugang(text, text, bigint);
drop function if exists public.hallo_gespraech_klingeln();
drop function if exists public.hallo_gespraech_mensch(text);
drop function if exists public.hallo_gespraech_holen(public.teilnehmer, text, bigint, boolean);
drop function if exists public.hallo_gespraech_aufraeumen(bigint);
drop function if exists public.hallo_gespraech_melden(public.gespraeche, text);
drop function if exists public.hallo_gespraech_still_ende(public.gespraeche);
drop function if exists public.hallo_gespraech_aeltestes(jsonb, text, text, timestamptz);
drop function if exists public.hallo_gespraech_zuletzt(jsonb, timestamptz);
drop function if exists public.hallo_gespraech_block(uuid, text, timestamptz, timestamptz, text, boolean);
drop function if exists public.hallo_gespraech_json(public.gespraeche, text);
drop function if exists public.hallo_gespraech_kanal(public.teilnehmer, text);
drop function if exists public.hallo_gespraech_person(public.teilnehmer);

drop table if exists public.gespraech_beitraege;
drop table if exists public.gespraech_vorgaenge;
drop table if exists public.gespraeche;

notify pgrst, 'reload schema';

commit;
