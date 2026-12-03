-- Rückbau des Chat-Komforts: entfernt nur, was sql/chat-komfort.sql angelegt hat.
-- Bleiben: alle bestehenden Tabellen, Funktionen und Rechte und jede Chatnachricht, auch Antworten
-- (das sind gewöhnliche Chatnachrichten). Verloren gehen die Anheftungen und die Bezüge der Antworten.
-- Ohne cascade: Hängt wider Erwarten etwas anderes an diesen Objekten, etwa eine Sicht oder ein
-- Verweis von außen, bricht der Rückbau ab und löscht nichts. Trigger, Indizes und Einträge in
-- Publikationen, die an den beiden eigenen Tabellen liegen, gehen mit ihnen; die an anderen
-- Tabellen bleiben. Ein zweiter Lauf schadet nicht. Die App mit Chat-Komfort blendet Anheften und
-- Antworten spätestens nach dem Neuladen aus.
-- Liegt bewusst in sql/rueckbau/ und nicht direkt unter sql/: tests/support/postgres.mjs verlangt jede Datei dort im Update.
-- Geprüft in tests/chat-komfort.test.mjs („the chat comfort rollback …“).

begin;
-- Beim Löschen der Verweise wird kurz auch chat_messages gesperrt; lieber abbrechen als den Chat warten lassen.
set local lock_timeout = '5s';

-- Beide Tabellen bis zum Ende sperren, damit zwischen Prüfung und Löschung niemand etwas ergänzt.
do $$
begin
  if to_regclass('public.chat_bezuege') is not null then lock table public.chat_bezuege in access exclusive mode; end if;
  if to_regclass('public.chat_pins') is not null then lock table public.chat_pins in access exclusive mode; end if;
end $$;

-- Ab hier wird geprüft, dann gelöscht. DROP nähme eigene Richtlinien und Rechte dieser Objekte mit. Hat
-- jemand dort etwas ergänzt, was das Modul nicht vergibt, bricht der Rückbau ab, ohne etwas zu löschen.
do $$
declare
  -- Frühere Entwurfsfassungen (Suche mit vier, Antworten mit sechs Werten). Erkannt nur, wenn
  -- Signatur, Sprache, Rückgabe und Rumpf übereinstimmen; eine
  -- fremde Funktion gleicher Signatur bleibt stehen.
  frueher regprocedure[] := array(
    select p.oid::regprocedure from pg_proc p join pg_language l on l.oid = p.prolang
    where l.lanname = 'plpgsql' and p.prosecdef and p.prorettype = to_regtype('public.chat_messages')
      and ((p.oid = to_regprocedure('public.hallo_chat_suchen(text,text,text,integer)') and p.proretset
          and md5(btrim(regexp_replace(p.prosrc, '\s+', ' ', 'g')))
            in ('def2665b30fbb3b31bedb066072f3d4a'))
        or (p.oid = to_regprocedure('public.hallo_antworten(text,text,text,bigint,text,text)') and not p.proretset
          and md5(btrim(regexp_replace(p.prosrc, '\s+', ' ', 'g')))
            in ('925db93c1ee1a30730f8f64aeb4b7f65'))));
  aufrufe regprocedure[] := array[
    to_regprocedure('public.hallo_chat_suchen(text,text,text,integer,bigint)'),
    to_regprocedure('public.hallo_pin_setzen(text,text,bigint)'), to_regprocedure('public.hallo_pin_loesen(text,text,bigint)'),
    to_regprocedure('public.hallo_pins_lesen(text,text)'), to_regprocedure('public.hallo_bezuege_lesen(text,text,bigint[])'),
    to_regprocedure('public.hallo_antworten(text,text,text,bigint,text,text,uuid)')];
  hilfe regprocedure := to_regprocedure('public.hallo_pin_klingeln(text,bigint)');
  fremd text;
  alt regprocedure;
  zaehler regclass; -- the pin counter, found through its column like in sql/chat-komfort.sql
begin
  if to_regclass('public.chat_pins') is not null then
    zaehler := pg_get_serial_sequence('public.chat_pins', 'id')::regclass;
  end if;
  -- Rules (CREATE RULE) would go with the tables just like policies.
  if exists (select 1 from pg_rewrite r
      where r.ev_class in (to_regclass('public.chat_pins'), to_regclass('public.chat_bezuege'))) then
    raise exception 'Rückbau abgebrochen: Auf chat_pins oder chat_bezuege liegt eine Regel, die nicht vom Chat-Komfort stammt.';
  end if;
  -- PostgreSQL does not follow table names inside a function's text. A foreign function that reads the two
  -- tables would stay behind and fail on its next call, so it stops the rollback.
  select p.oid::regprocedure::text into fremd from pg_proc p
  where p.prosrc ~ '\mchat_(pins|bezuege)\M' and p.oid <> all (array_remove(aufrufe || frueher || hilfe, null))
  order by 1 limit 1;
  if fremd is not null then
    raise exception 'Rückbau abgebrochen: Die Funktion % liest chat_pins oder chat_bezuege und stammt nicht vom Chat-Komfort.', fremd;
  end if;
  if exists (select 1 from pg_policy p
      where p.polrelid in (to_regclass('public.chat_pins'), to_regclass('public.chat_bezuege'))) then
    raise exception 'Rückbau abgebrochen: Auf chat_pins oder chat_bezuege liegt eine Richtlinie, die nicht vom Chat-Komfort stammt.';
  end if;
  -- Rechte an einzelnen Spalten vergibt weder das Modul noch der Server.
  if exists (select 1 from pg_attribute s cross join lateral aclexplode(s.attacl) a
      where s.attrelid in (to_regclass('public.chat_pins'), to_regclass('public.chat_bezuege'))) then
    raise exception 'Rückbau abgebrochen: Auf Spalten von chat_pins oder chat_bezuege liegen Rechte, die nicht vom Chat-Komfort stammen.';
  end if;
  -- Erlaubt ist nur, was das Modul vergibt (anon und authenticated rufen die Aufrufe der App ohne
  -- Weitergaberecht auf), und was der Server (Supabase) service_role von sich aus gibt. Empfänger,
  -- Erteiler, Recht und Weitergaberecht müssen genau stimmen.
  with objekte(name, besitzer, schema, art, aufrufbar, acl) as (
    select c.oid::regclass::text, c.relowner, c.relnamespace, case when c.relkind = 'S' then 'S' else 'r' end, false,
      coalesce(c.relacl, acldefault(case when c.relkind = 'S' then 's' else 'r' end::"char", c.relowner))
    from pg_class c
    where c.oid in (to_regclass('public.chat_pins'), to_regclass('public.chat_bezuege'), zaehler)
    union all
    select p.oid::regprocedure::text, p.proowner, p.pronamespace, 'f', p.oid::regprocedure is distinct from hilfe,
      coalesce(p.proacl, acldefault('f', p.proowner))
    from pg_proc p where p.oid = any (aufrufe || frueher || hilfe)
  )
  select o.name into fremd from objekte o cross join lateral aclexplode(o.acl) a
  where a.grantee <> o.besitzer
    and not (o.aufrufbar and a.grantee in ('anon'::regrole, 'authenticated'::regrole)
      and a.grantor = o.besitzer and a.privilege_type = 'EXECUTE' and not a.is_grantable)
    and not (a.grantee = 'service_role'::regrole and exists (
      select 1 from pg_default_acl d cross join lateral aclexplode(d.defaclacl) vorgabe
      where d.defaclrole = o.besitzer and d.defaclnamespace in (0, o.schema) and d.defaclobjtype::text = o.art
        and vorgabe = a))
  limit 1;
  if fremd is not null then
    raise exception 'Rückbau abgebrochen: Auf % liegen Rechte, die der Chat-Komfort nicht vergibt.', fremd;
  end if;
  -- Drop right after the check, in the same step: a GRANT on a function takes no lock the rollback could
  -- hold, so this keeps the gap as small as it gets. The rollback is run by hand by one of the two people, with no
  -- rights maintenance at the same time.
  foreach alt in array frueher loop
    execute 'drop function ' || alt;
  end loop;
  drop function if exists public.hallo_chat_suchen(text, text, text, int, bigint);
  drop function if exists public.hallo_pin_setzen(text, text, bigint);
  drop function if exists public.hallo_pin_loesen(text, text, bigint);
  drop function if exists public.hallo_pins_lesen(text, text);
  drop function if exists public.hallo_antworten(text, text, text, bigint, text, text, uuid);
  drop function if exists public.hallo_bezuege_lesen(text, text, bigint[]);
  drop function if exists public.hallo_pin_klingeln(text, bigint);
end $$;

drop table if exists public.chat_bezuege;
drop table if exists public.chat_pins;

notify pgrst, 'reload schema';

commit;
