-- Roll back only sql/fragen.sql. This removes the structured questions and answers.
-- Existing chat messages, including the answer lines, remain in the main chat.
-- Keep the next question number separately so old answers cannot point to new questions.

begin;
set local lock_timeout = '5s';

do $check_rollback$
declare
  questions regclass := to_regclass('public.chat_fragen');
  question_numbers regclass;
  question_data regprocedure;
  next_number bigint;
  saved_number bigint;
begin
  if questions is not null then
    lock table public.chat_fragen in access exclusive mode;
    question_numbers := pg_get_serial_sequence('public.chat_fragen', 'id')::regclass;
    -- Its signature names the table's row type. Resolve it only while the table exists: PostgreSQL 15
    -- raises for a missing argument type here, so a second rollback would fail.
    question_data := to_regprocedure('public.hallo_frage_daten(public.chat_fragen,public.teilnehmer)');
    -- RESTRICT protects normal dependencies. These attachments would otherwise drop with the table,
    -- rules (pg_rewrite) included.
    if exists (select from pg_policy where polrelid = questions)
      or exists (select from pg_rewrite where ev_class = questions)
      or exists (select from pg_publication_rel where prrelid = questions)
      or exists (select from pg_statistic_ext where stxrelid = questions)
      or exists (select from pg_trigger where tgrelid = questions and not tgisinternal
        and tgname <> 'hallo_frage_klingel')
      or exists (select from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = questions
        and c.relname not in ('chat_fragen_pkey', 'chat_fragen_kanal_von_id_vorgang_key', 'chat_fragen_kanal_id'))
      or exists (select from pg_constraint where conrelid = questions and conname not in (
        'chat_fragen_pkey', 'chat_fragen_kanal_von_id_vorgang_key', 'chat_fragen_von_id_fkey',
        'chat_fragen_bezug_nachricht_fkey', 'chat_fragen_check', 'chat_fragen_kanal_check', 'chat_fragen_an_check',
        'chat_fragen_frage_check', 'chat_fragen_optionen_check', 'chat_fragen_dringlichkeit_check',
        'chat_fragen_antworten_check', 'chat_fragen_status_check', 'chat_fragen_id_not_null',
        'chat_fragen_kanal_not_null', 'chat_fragen_von_id_not_null', 'chat_fragen_an_not_null',
        'chat_fragen_frage_not_null', 'chat_fragen_optionen_not_null', 'chat_fragen_mehrfach_not_null',
        'chat_fragen_dringlichkeit_not_null', 'chat_fragen_erstellt_am_not_null',
        'chat_fragen_antworten_not_null', 'chat_fragen_status_not_null')) then
      raise exception 'chat_fragen has external attachments; rollback stopped.' using errcode = '2BP01';
    end if;
  end if;

  -- Preserve grants on the exact module objects too. Other signatures stay outside the rollback.
  if exists (
    with module_functions(oid, client_execute) as (values
      (to_regprocedure('public.hallo_frage_stellen(text,text,text,text,text[],boolean,text,bigint,uuid)'), true),
      (to_regprocedure('public.hallo_frage_beantworten(text,text,bigint,text[],text)'), true),
      (to_regprocedure('public.hallo_fragen_lesen(text,text,text,bigint,integer)'), true),
      (to_regprocedure('public.hallo_frage_erledigen(text,text,bigint)'), true),
      (question_data, false),
      (to_regprocedure('public.hallo_frage_klingeln()'), false),
      (to_regprocedure('public.hallo_frage_akteur(text,text)'), false)
    ), module_acl(owner_id, namespace, kind, client_execute, acl) as (
      select c.relowner, c.relnamespace, case when c.relkind = 'S' then 'S' else 'r' end, false, c.relacl
      from pg_class c where c.oid in (questions, question_numbers)
      union all
      select p.proowner, p.pronamespace, 'f', f.client_execute, p.proacl
      from module_functions f join pg_proc p on p.oid = f.oid
    )
    select from module_acl obj cross join lateral aclexplode(coalesce(obj.acl,
      acldefault(lower(obj.kind)::"char", obj.owner_id))) a
    where a.grantee <> obj.owner_id
      and not (obj.client_execute and a.grantee in ('anon'::regrole, 'authenticated'::regrole)
        and a.grantor = obj.owner_id and a.privilege_type = 'EXECUTE' and not a.is_grantable)
      -- Only service_role keeps its default grants. The module revokes everything from anon and
      -- authenticated on the id sequence, so any such right is an extra one and must stop the rollback.
      and not (a.grantee = 'service_role'::regrole and exists (
        select from pg_default_acl d cross join lateral aclexplode(d.defaclacl) expected
        where d.defaclrole = obj.owner_id and d.defaclnamespace in (0, obj.namespace)
          and d.defaclobjtype::text = obj.kind and expected = a
      ))
  ) or exists (
    select from pg_attribute column_grants cross join lateral aclexplode(column_grants.attacl)
    where column_grants.attrelid = questions
  ) then
    raise exception 'C1 objects have external grants; rollback stopped.' using errcode = '2BP01';
  end if;

  if questions is not null then
    execute format('select last_value + is_called::integer from %s', question_numbers) into next_number;
    select greatest(next_number, max(id) + 1) into next_number from public.chat_fragen;
    if to_regclass('public.chat_fragen_nummernstand') is null then
      create sequence public.chat_fragen_nummernstand;
      revoke all on sequence public.chat_fragen_nummernstand from public, anon, authenticated;
    end if;
    select last_value into saved_number from public.chat_fragen_nummernstand;
    if next_number > saved_number then
      -- RESTART is transactional, so a failed drop also restores the saved number.
      execute format('alter sequence public.chat_fragen_nummernstand restart with %s', next_number);
    end if;
  end if;
end $check_rollback$;

drop function if exists public.hallo_frage_stellen(text, text, text, text, text[], boolean, text, bigint, uuid);
drop function if exists public.hallo_frage_beantworten(text, text, bigint, text[], text);
drop function if exists public.hallo_fragen_lesen(text, text, text, bigint, integer);
drop function if exists public.hallo_frage_erledigen(text, text, bigint);

-- The trigger and the helper's row type are only available while the table exists.
do $rollback$
begin
  if to_regclass('public.chat_fragen') is not null then
    drop trigger if exists hallo_frage_klingel on public.chat_fragen;
    drop function if exists public.hallo_frage_daten(public.chat_fragen, public.teilnehmer);
  end if;
end
$rollback$;

drop function if exists public.hallo_frage_klingeln();
drop function if exists public.hallo_frage_akteur(text, text);

drop table if exists public.chat_fragen restrict;

notify pgrst, 'reload schema';

commit;
