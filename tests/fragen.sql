-- These tests use the authenticated public RPCs and the same chat stream as an older client.
begin;
set local plpgsql.check_asserts = on;
insert into public.teilnehmer(name, art) values ('Gast', 'mensch');
insert into public.teilnehmer(name, art, mensch_id)
  select 'Claude (Gast)', 'claude', id from public.teilnehmer where name = 'Gast';
insert into public.schluessel(hash, teilnehmer_id)
  select public.hallo_hash('fixture-' || name), id from public.teilnehmer where name in ('Gast', 'Claude (Gast)');
set local role anon;

create function pg_temp.expect_question_denied(statement text) returns void
language plpgsql as $$
begin
  begin
    execute statement;
  exception when raise_exception or invalid_authorization_specification or insufficient_privilege then
    return;
  end;
  raise exception 'Expected the questions RPC to reject this request: %', statement;
end $$;

do $questions$
declare
  anna text := 'fixture-Anna';
  ben text := 'fixture-Ben';
  claude text := 'fixture-Claude (Anna)';
  partner text := 'fixture-Claude (Ben)';
  guest text := 'fixture-Gast';
  guest_claude text := 'fixture-Claude (Gast)';
  token uuid := gen_random_uuid();
  q jsonb;
  page jsonb;
  qid bigint;
  extra bigint;
  source_id bigint;
  round_id bigint;
  round_message_id bigint;
  chat_text text;
begin
  select id into source_id from public.hallo_schreiben(anna,'Termin für die Hörprobe?',null,null,'projekt-b');
  q := public.hallo_frage_stellen(claude,'projekt-b','beide','Wann passt die Hörprobe?',
    array['Heute','Morgen'],false,'blockiert',source_id,token);
  qid := (q->>'id')::bigint;
  assert qid > 0 and q->>'von' = 'Claude (Anna)' and q->>'von_art' = 'claude';
  assert q->>'an' = 'beide' and q->>'status' = 'offen' and q->>'kanal' = 'projekt-b';
  assert q->'optionen' = '["Heute","Morgen"]'::jsonb and (q->>'bezug_nachricht')::bigint = source_id;
  assert q->>'dringlichkeit' = 'blockiert' and not (q->>'mehrfach')::boolean;
  assert (public.hallo_frage_stellen(claude,'projekt-b','beide','Wann passt die Hörprobe?',
    array['Heute','Morgen'],false,'blockiert',source_id,token)->>'id')::bigint = qid;
  perform pg_temp.expect_question_denied(format(
    'select public.hallo_frage_stellen(%L,%L,%L,%L,array[%L,%L],false,%L,%s,%L)',
    claude,'projekt-b','beide','Anderer Text','Heute','Morgen','blockiert',source_id,token));
  page := public.hallo_fragen_lesen(anna,'projekt-b');
  assert page->'offen' = '1'::jsonb and page->'anMich' = '1'::jsonb;
  assert page->'fragen'->0->>'frage' = 'Wann passt die Hörprobe?';
  assert public.hallo_fragen_lesen(ben,'projekt-a')->'fragen' = '[]'::jsonb;
  assert public.hallo_fragen_lesen(partner,'projekt-b')->'anMich' = '0'::jsonb;
  perform pg_temp.expect_question_denied(format('select public.hallo_fragen_lesen(%L,%L)',guest,'projekt-b'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L)',guest,'projekt-b','Anna','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L])',guest,'projekt-b',qid,'Heute'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_erledigen(%L,%L,%s)',guest,'projekt-b',qid));
  perform pg_temp.expect_question_denied(format('select public.hallo_fragen_lesen(%L,%L)',guest_claude,'projekt-b'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L)',guest_claude,'projekt-b','Anna','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L])',guest_claude,'projekt-b',qid,'Heute'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_erledigen(%L,%L,%s)',guest_claude,'projekt-b',qid));
  perform pg_temp.expect_question_denied(format('select public.hallo_fragen_lesen(%L,null)',claude));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,null,%L,%L)',claude,'Anna','Text'));

  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L])',partner,'projekt-b',qid,'Heute'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L])',ben,'projekt-a',qid,'Heute'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L])',ben,'projekt-b',qid,'Unbekannt'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L,%L])',ben,'projekt-b',qid,'Heute','Morgen'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s)',ben,'projekt-b',qid));

  q := public.hallo_frage_beantworten(anna,'projekt-b',qid,array['Heute'],'Ab 19 Uhr');
  assert q->>'status' = 'offen' and q->'antworten'->'Anna'->>'text' = 'Ab 19 Uhr';
  assert q->'antworten'->'Anna'->'auswahl' = '["Heute"]'::jsonb;
  assert public.hallo_fragen_lesen(anna,'projekt-b')->'anMich' = '0'::jsonb;
  assert public.hallo_fragen_lesen(ben,'projekt-b')->'anMich' = '1'::jsonb;
  perform public.hallo_frage_beantworten(anna,'projekt-b',qid,array['Heute'],'Ab 19 Uhr');
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L])',anna,'projekt-b',qid,'Morgen'));
  q := public.hallo_frage_beantworten(ben,'projekt-b',qid,'{}','Erst am Freitag');
  assert q->>'status' = 'beantwortet' and q->'antworten'->'Ben'->>'text' = 'Erst am Freitag';
  assert q->>'erledigt_am' is not null;
  assert public.hallo_frage_erledigen(claude,'projekt-b',qid)->>'status' = 'beantwortet';
  assert public.hallo_frage_erledigen(claude,'projekt-b',qid)->>'erledigt_am' = q->>'erledigt_am';
  perform public.hallo_frage_beantworten(ben,'projekt-b',qid,'{}','Erst am Freitag');
  assert (select count(*) from public.hallo_lesen(claude,0,500,'projekt-b') m
    where starts_with(m.message,'Antwort auf Frage #' || qid || ' ')) = 2;
  assert exists (select 1 from public.hallo_lesen(claude,0,500,'projekt-b') m where m.user_name='Anna' and m.art='mensch'
    and starts_with(m.message,'Antwort auf Frage #' || qid || ' ') and m.message like '%Heute%Ab 19 Uhr%');
  assert exists (select 1 from public.hallo_lesen(partner,0,500,'projekt-b') m where m.user_name='Ben' and m.art='mensch'
    and starts_with(m.message,'Antwort auf Frage #' || qid || ' ') and m.message like '%Erst am Freitag%');
  -- The answer is a normal chat message. A registered chat participant can read it.
  assert exists (select 1 from public.hallo_lesen(guest,0,500,'projekt-b') m
    where starts_with(m.message,'Antwort auf Frage #' || qid || ' ') and m.message like '%Ab 19 Uhr%');
  perform pg_temp.expect_question_denied('select public.hallo_lesen(''unbekannter-schluessel'',0,500,''projekt-b'')');
  assert public.hallo_fragen_lesen(anna,'projekt-b')->'fragen' = '[]'::jsonb;
  assert public.hallo_fragen_lesen(claude,'projekt-b','beantwortet')->'fragen'->0->'antworten' ? 'Ben';

  -- A human can ask their partner. Selecting several options and adding a note is one answer.
  q := public.hallo_frage_stellen(ben,'projekt-b','Anna','Was soll ich mitbringen?',
    array['Tee','Kaffee','Wasser'],true);
  extra := (q->>'id')::bigint;
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L])',ben,'projekt-b',extra,'Tee'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,null,%L)',anna,'projekt-b',extra,'Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L,%L])',anna,'projekt-b',extra,'Tee','Tee'));
  q := public.hallo_frage_beantworten(anna,'projekt-b',extra,array['Kaffee','Wasser'],'Ohne Zucker');
  assert q->>'status' = 'beantwortet' and q->'antworten'->'Anna'->'auswahl' = '["Kaffee","Wasser"]'::jsonb;
  page := public.hallo_fragen_lesen(partner,'projekt-b','beantwortet',null,1);
  assert page->'mehr' = 'true'::jsonb and (page->'fragen'->0->>'id')::bigint = extra;
  page := public.hallo_fragen_lesen(partner,'projekt-b','beantwortet',extra,1);
  assert page->'mehr' = 'false'::jsonb and (page->'fragen'->0->>'id')::bigint = qid;

  q := public.hallo_frage_stellen(claude,'projekt-b','Ben','Brauchst du das?',array['Ja','Nein']);
  extra := (q->>'id')::bigint;
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_erledigen(%L,%L,%s)',ben,'projekt-b',extra));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_erledigen(%L,%L,%s)',partner,'projekt-b',extra));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_erledigen(%L,%L,%s)',claude,'projekt-a',extra));
  q := public.hallo_frage_erledigen(anna,'projekt-b',extra);
  assert q->>'status' = 'hinfaellig';
  assert public.hallo_frage_erledigen(claude,'projekt-b',extra)->>'status' = 'hinfaellig';
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,array[%L])',ben,'projekt-b',extra,'Ja'));
  q := public.hallo_frage_stellen(claude,'projekt-b','Ben','Kannst du jetzt?');
  assert public.hallo_frage_erledigen(claude,'projekt-b',(q->>'id')::bigint)->>'status' = 'hinfaellig';
  q := public.hallo_frage_stellen(claude,'projekt-b','beide','Treffen wir uns noch?');
  extra := (q->>'id')::bigint;
  assert public.hallo_frage_beantworten(ben,'projekt-b',extra,'{}','Bin schon da')->>'status' = 'offen';
  q := public.hallo_frage_erledigen(claude,'projekt-b',extra);
  assert q->>'status' = 'hinfaellig' and q->'antworten'->'Ben'->>'text' = 'Bin schon da';
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,%s,''{}'',%L)',anna,'projekt-b',extra,'Komme'));
  q := public.hallo_frage_stellen(anna,'projekt-b','Ben','Wie lautet der Dateiname?');
  assert q->'optionen' = '[]'::jsonb;
  assert public.hallo_frage_beantworten(ben,'projekt-b',(q->>'id')::bigint,'{}','probe.txt')->>'status' = 'beantwortet';
  q := public.hallo_frage_stellen(anna,'projekt-b','Ben','Welcher Tag passt?',array['Mo','Di','Mi','Do']);
  assert q->'optionen' = '["Mo","Di","Mi","Do"]'::jsonb;
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,array[%L])',anna,'projekt-b','Ben','Steht der Termin?','Ja'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,array[%L,%L])',anna,'projekt-b','Ben','Text','Ja',' Ja '));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,array[''Ja'',repeat(''x'',121)])',anna,'projekt-b','Ben','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,array[''A'',''B'',''C'',''D'',''E''])',anna,'projekt-b','Ben','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,repeat(''x'',2001))',anna,'projekt-b','Ben'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L)',anna,'projekt-b','Ben',E' \n\t'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,null,%L)',anna,'projekt-b','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L)',anna,'projekt-b','Gast','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L)',anna,'projekt-b','Claude (Anna)','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L)',anna,'projekt-b','Anna','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,null)',anna,'projekt-b','Ben','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,array[''Ja'',null])',anna,'projekt-b','Ben','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,''{}'',false,null)',anna,'projekt-b','Ben','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,''{}'',false,%L)',anna,'projekt-b','Ben','Text','hoch'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,array[%L,%L],false,%L,%s)',
    ben,'projekt-a','Anna','Text','Ja','Nein','normal',source_id));
  select id into round_id from public.hallo_denkrunde_starten(anna,'projekt-b','Vertraulich','erst_allein',1,1);
  select id into round_message_id from public.hallo_schreiben(claude,'Erster Entwurf',null,null,'projekt-b',round_id);
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_stellen(%L,%L,%L,%L,''{}'',false,%L,%s)',
    partner,'projekt-b','Anna','Text','normal',round_message_id));
  perform pg_temp.expect_question_denied(format('select public.hallo_fragen_lesen(%L,%L,%L)',anna,'projekt-b','quatsch'));
  perform pg_temp.expect_question_denied('select public.hallo_fragen_lesen(''unbekannter-schluessel'',''projekt-b'')');
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_beantworten(%L,%L,-1,''{}'',%L)',ben,'projekt-b','Text'));
  perform pg_temp.expect_question_denied(format('select public.hallo_frage_erledigen(%L,%L,-1)',claude,'projekt-b'));

  q := public.hallo_frage_stellen(claude,'projekt-b','Ben',E'Erste Zeile\n' || repeat('x', 110));
  extra := (q->>'id')::bigint;
  q := public.hallo_frage_beantworten(ben,'projekt-b',extra,'{}',E'Erster Satz\nZweiter Satz');
  assert q->'antworten'->'Ben'->>'text' = E'Erster Satz\nZweiter Satz';
  select m.message into strict chat_text from public.hallo_lesen(claude,0,500,'projekt-b') m
    where starts_with(m.message,'Antwort auf Frage #' || extra || ' ');
  assert char_length(substring(chat_text from '„([^“]+)“')) <= 100;
  assert chat_text not like '%' || chr(10) || '%' and chat_text like '%Erster Satz Zweiter Satz';

  perform pg_temp.expect_question_denied('select * from public.chat_fragen');
  assert not has_table_privilege('anon', 'public.chat_fragen', 'SELECT');
  assert not has_table_privilege('authenticated', 'public.chat_fragen', 'UPDATE');
  assert (
    select count(*) = 4 and bool_and(has_function_privilege('anon', p.oid, 'EXECUTE')
      and has_function_privilege('authenticated', p.oid, 'EXECUTE'))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('hallo_frage_stellen', 'hallo_fragen_lesen',
      'hallo_frage_beantworten', 'hallo_frage_erledigen')
  );
  assert not exists (
    select from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and starts_with(p.proname::text, 'hallo_frage_')
      and p.proname not in ('hallo_frage_stellen', 'hallo_frage_beantworten', 'hallo_frage_erledigen')
      and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  );
end $questions$;
rollback;
