-- Chat comfort: search, pins and replies through the public RPC boundary.
begin;
set local plpgsql.check_asserts = on;

create function pg_temp.komfort_denied(statement text, message text) returns void
language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if sqlerrm like message then return; end if;
    raise;
  end;
  raise exception 'Expected denial matching %', message;
end $$;

do $test$
declare
  anna text := 'fixture-Anna';
  ben text := 'fixture-Ben';
  claude text := 'fixture-Claude (Anna)';
  a public.chat_messages;
  b public.chat_messages;
  c public.chat_messages;
  d public.chat_messages;
  fremd public.chat_messages;
  antwort public.chat_messages;
  geheim public.chat_messages;
  runde public.denkrunden;
  vorher bigint;
begin
  a := public.hallo_schreiben(anna,'Die Klingelzeit ist 45 Sekunden',null,null,'projekt-b');
  b := public.hallo_schreiben(ben,'100% sicher? Datei_alt ist weg',null,null,'projekt-b');
  c := public.hallo_schreiben(claude,'Dritte Nachricht',null,null,'projekt-b');
  d := public.hallo_schreiben(ben,'Vierte Nachricht',null,null,'projekt-b');
  fremd := public.hallo_schreiben(ben,'Klingelzeit im anderen Kanal',null,null,'projekt-a');
  runde := public.hallo_denkrunde_starten(anna,'projekt-b','Verdeckt','frei',1,1);
  perform public.hallo_schreiben(claude,'Klingelzeit nur in der Denkrunde',null,null,'projekt-b',runde.id);

  -- Search: case-insensitive, word or sender, one channel, main chat only, literal wildcards.
  assert (select array_agg(m.id) = array[a.id] from public.hallo_chat_suchen(ben,'projekt-b','klingelZEIT') m);
  assert (select count(*) = 2 from public.hallo_chat_suchen(anna,'projekt-b','ben') m where m.user_name = 'Ben');
  assert (select array_agg(m.id) = array[b.id] from public.hallo_chat_suchen(anna,'projekt-b','100%') m);
  assert (select array_agg(m.id) = array[b.id] from public.hallo_chat_suchen(anna,'projekt-b','Datei_') m);
  assert not exists(select 1 from public.hallo_chat_suchen(anna,'projekt-b','D') m);
  assert (select count(*) = 1 from public.hallo_chat_suchen(anna,'projekt-b','Nachricht',1) m);
  perform pg_temp.komfort_denied(format('select public.hallo_chat_suchen(%L,%L,%L)','falsch','projekt-b','Klingel'),'Unbekannter Hallosaurus-Schlüssel');

  -- Pins: three per channel, idempotent, other channels and unknown messages refused.
  perform public.hallo_pin_setzen(anna,'projekt-b',a.id);
  perform public.hallo_pin_setzen(anna,'projekt-b',a.id);
  perform public.hallo_pin_setzen(ben,'projekt-b',b.id);
  perform public.hallo_pin_setzen(claude,'projekt-b',c.id);
  assert (select count(*) = 3 from public.hallo_pins_lesen(ben,'projekt-b'));
  perform pg_temp.komfort_denied(format('select public.hallo_pin_setzen(%L,%L,%s)',ben,'projekt-b',d.id),'Höchstens 3%');
  perform pg_temp.komfort_denied(format('select public.hallo_pin_setzen(%L,%L,%s)',ben,'projekt-b',fremd.id),'%in diesem Kanal%');
  perform public.hallo_pin_loesen(ben,'projekt-b',a.id);
  perform public.hallo_pin_setzen(ben,'projekt-b',d.id);
  assert (select array_agg(p.nachricht_id order by p.nachricht_id) = array[b.id,c.id,d.id] from public.hallo_pins_lesen(anna,'projekt-b') p);
  assert (select p.user_name = 'Ben' and p.message like '100%' from public.hallo_pins_lesen(anna,'projekt-b') p where p.nachricht_id = b.id);
  assert not exists(select 1 from public.hallo_pins_lesen(anna,'projekt-a'));

  -- Replies: message and reference are written together; the original stays untouched.
  antwort := public.hallo_antworten(ben,'projekt-b','45 passt',a.id);
  assert antwort.message = '45 passt' and antwort.kanal = 'projekt-b' and antwort.user_name = 'Ben';
  assert (select r.antwort_auf = a.id and r.user_name = 'Anna' and r.anfang like 'Die Klingelzeit%'
    from public.hallo_bezuege_lesen(anna,'projekt-b',array[antwort.id,a.id]) r);
  assert not exists(select 1 from public.hallo_bezuege_lesen(anna,'projekt-a',array[antwort.id]));
  select max(id) into vorher from public.chat_messages;
  perform pg_temp.komfort_denied(format('select public.hallo_antworten(%L,%L,%L,%s)',ben,'projekt-b','Falscher Kanal',fremd.id),'%in diesem Kanal%');
  perform pg_temp.komfort_denied(format('select public.hallo_antworten(%L,%L,%L,%s)',ben,'projekt-b','   ',a.id),'Leere Nachricht');
  assert (select max(id) = vorher from public.chat_messages);

  -- A repeated send with the same number writes one reply; the number cannot serve another content.
  antwort := public.hallo_antworten(ben,'projekt-b','Einmal',a.id,null,null,'00000000-0000-4000-8000-000000000001');
  assert (public.hallo_antworten(ben,'projekt-b','Einmal',a.id,null,null,'00000000-0000-4000-8000-000000000001')).id = antwort.id;
  assert (select count(*) = 1 from public.chat_messages m where m.message = 'Einmal');
  perform pg_temp.komfort_denied(format('select public.hallo_antworten(%L,%L,%L,%s,null,null,%L)',ben,'projekt-b','Anders',a.id,'00000000-0000-4000-8000-000000000001'),'Diese Vorgangsnummer%');
  perform pg_temp.komfort_denied(format('select public.hallo_antworten(%L,%L,%L,%s,null,null,%L)',ben,'projekt-b','Einmal',b.id,'00000000-0000-4000-8000-000000000001'),'Diese Vorgangsnummer%');
  perform pg_temp.komfort_denied(format('select public.hallo_antworten(%L,%L,%L,%s,null,null,%L)',anna,'projekt-b','Einmal',a.id,'00000000-0000-4000-8000-000000000001'),'Diese Vorgangsnummer%');

  -- Search pages on below a message number.
  assert (select array_agg(m.id) = array[a.id] from public.hallo_chat_suchen(ben,'projekt-b','klingelzeit',10,b.id) m);
  assert not exists(select 1 from public.hallo_chat_suchen(ben,'projekt-b','klingelzeit',10,a.id) m);

  -- A reply may carry an attachment instead of text.
  antwort := public.hallo_antworten(anna,'projekt-b','',a.id,'https://example.invalid/bild.png','image/png');
  assert antwort.attachment_type = 'image/png';

  -- Hidden Denkrunde messages cannot be pinned, answered or found.
  runde := public.hallo_denkrunde_starten(anna,'projekt-b','Geheim','erst_allein',1,1);
  geheim := public.hallo_schreiben(claude,'Geheimwort C:\neu',null,null,'projekt-b',runde.id);
  assert not exists(select 1 from public.hallo_chat_suchen(anna,'projekt-b','Geheimwort') m);
  perform pg_temp.komfort_denied(format('select public.hallo_pin_setzen(%L,%L,%s)',anna,'projekt-b',geheim.id),'%in diesem Kanal%');
  perform pg_temp.komfort_denied(format('select public.hallo_antworten(%L,%L,%L,%s)',anna,'projekt-b','Bezug',geheim.id),'%in diesem Kanal%');
  c := public.hallo_schreiben(ben,'Pfad C:\neu liegt bereit',null,null,'projekt-b');
  assert (select array_agg(m.id) = array[c.id] from public.hallo_chat_suchen(anna,'projekt-b','C:\neu') m);
  assert not exists(select 1 from public.hallo_chat_suchen(anna,'projekt-b',null) m);
  perform pg_temp.komfort_denied(format('select public.hallo_chat_suchen(%L,%L,%L)',anna,'projekt-b',repeat('x',201)),'Der Suchbegriff ist zu lang%');

  -- The channel must be named; a missing one never falls back to Projekt A.
  perform pg_temp.komfort_denied(format('select public.hallo_chat_suchen(%L,null,%L)',claude,'Klingel'),'Unbekannter Kanal%');
  perform pg_temp.komfort_denied(format('select public.hallo_pin_setzen(%L,null,%s)',anna,fremd.id),'Unbekannter Kanal%');
  perform pg_temp.komfort_denied(format('select public.hallo_antworten(%L,%L,%L,%s)',anna,'fremd','x',a.id),'Unbekannter Kanal%');

  -- A Claude may pin, but never releases what a person pinned.
  perform pg_temp.komfort_denied(format('select public.hallo_pin_loesen(%L,%L,%s)',claude,'projekt-b',b.id),'%lösen nur die beiden Menschen.');
  perform public.hallo_pin_loesen(anna,'projekt-b',b.id);
  perform public.hallo_pin_setzen(claude,'projekt-b',a.id);
  perform public.hallo_pin_loesen(claude,'projekt-b',a.id);
  perform public.hallo_pin_loesen(claude,'projekt-b',a.id); -- releasing what is gone is no error
  perform public.hallo_pin_setzen(claude,'projekt-b',a.id);
  perform public.hallo_pin_setzen(ben,'projekt-b',a.id);
  perform pg_temp.komfort_denied(format('select public.hallo_pin_loesen(%L,%L,%s)',claude,'projekt-b',a.id),'%lösen nur die beiden Menschen.');

  -- Every new RPC needs a valid key; the tables stay closed and only the RPCs are callable.
  perform pg_temp.komfort_denied(statement,'Unbekannter Hallosaurus-Schlüssel') from unnest(array[
    $q$select public.hallo_chat_suchen('falsch','projekt-b','x')$q$, $q$select public.hallo_pin_setzen('falsch','projekt-b',1)$q$,
    $q$select public.hallo_pin_loesen('falsch','projekt-b',1)$q$, $q$select * from public.hallo_pins_lesen('falsch','projekt-b')$q$,
    $q$select public.hallo_antworten('falsch','projekt-b','x',1)$q$, $q$select * from public.hallo_bezuege_lesen('falsch','projekt-b','{1}')$q$]) statement;
  assert (select bool_and(not has_table_privilege(rolle,tabelle,'select,insert,update,delete'))
    from unnest(array['anon','authenticated']) rolle, unnest(array['public.chat_pins','public.chat_bezuege']) tabelle);
  assert (select bool_and(rel.relrowsecurity) from pg_class rel where rel.relname in ('chat_pins','chat_bezuege'));
  assert (select bool_and(has_function_privilege(rolle,funktion,'execute'))
    from unnest(array['anon','authenticated']) rolle, unnest(array['public.hallo_chat_suchen(text,text,text,integer,bigint)',
      'public.hallo_pin_setzen(text,text,bigint)','public.hallo_pin_loesen(text,text,bigint)','public.hallo_pins_lesen(text,text)',
      'public.hallo_antworten(text,text,text,bigint,text,text,uuid)','public.hallo_bezuege_lesen(text,text,bigint[])']) funktion);
  assert (select bool_and(not has_function_privilege(rolle,'public.hallo_pin_klingeln(text,bigint)','execute'))
    from unnest(array['anon','authenticated']) rolle);
end $test$;
rollback;
