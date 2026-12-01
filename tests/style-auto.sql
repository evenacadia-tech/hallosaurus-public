begin;
set local plpgsql.check_asserts=on;

-- The evening review queues each new Claude message of the main chat once, keeps requests by
-- Anna and Ben first, drops unchanged messages and gives a failing excerpt three attempts.
do $test$
declare
  anna text := gen_random_uuid()::text; ca text := gen_random_uuid()::text; cb text := gen_random_uuid()::text;
  old_message public.chat_messages; human public.chat_messages; short_claude public.chat_messages;
  long_claude public.chat_messages; round_post public.chat_messages; good_claude public.chat_messages;
  round public.denkrunden; manual_id bigint; token uuid; claimed bigint[]; parts text[]; idx int;
begin
  insert into public.schluessel(hash,teilnehmer_id)
    select public.hallo_hash(k.key),t.id from (values ('Anna',anna),('Claude (Anna)',ca),('Claude (Ben)',cb)) k(name,key)
      join public.teilnehmer t on t.name=k.name;
  assert not has_function_privilege('anon','public.hallo_stil_abend_vormerken()','EXECUTE');
  assert not has_function_privilege('authenticated','public.hallo_stil_abend_vormerken()','EXECUTE');
  assert has_function_privilege('service_role','public.hallo_stil_abend_vormerken()','EXECUTE');

  -- Start from the moment the review is switched on.
  old_message := public.hallo_schreiben(ca,'Vor dem Einschalten geschrieben.',null,null,'projekt-b');
  update public.stillauf set bis_nachricht=old_message.id;

  human := public.hallo_schreiben(anna,'Eine Nachricht von Anna.',null,null,'projekt-b');
  short_claude := public.hallo_schreiben(ca,'Der Test ist durchgelaufen und die Datei liegt unter docs/neu.md.',null,null,'projekt-a');
  round := public.hallo_denkrunde_starten(anna,'projekt-b','Eine Denkrunde','frei',1,1);
  round_post := public.hallo_schreiben(cb,'Beitrag in der Denkrunde.',null,null,'projekt-b',round.id);
  -- Two paragraphs of about 4500 characters each do not fit into one excerpt.
  long_claude := public.hallo_schreiben(cb,repeat('Ein langer Satz für den ersten Teil. ',120) || E'\n\n'
    || repeat('Ein langer Satz für den zweiten Teil. ',120) || E'\n  \n' || 'Der kurze Schluss.',null,null,'projekt-b');
  good_claude := public.hallo_schreiben(cb,'Alles erledigt.',null,null,'projekt-b');
  manual_id := public.hallo_stil_erfassen(anna,'projekt-b','Eine Nachricht von Anna.','Kunden','Kundenhandout','api',p_nachricht=>human.id);

  assert public.hallo_stil_abend_vormerken()=4, 'Two short Claude messages and a long one in two parts';
  assert public.hallo_stil_abend_vormerken()=0, 'Each message is queued once';
  assert (select bis_nachricht from public.stillauf)=good_claude.id;
  assert not exists(select from public.stilproben where nachricht_id in (old_message.id,human.id,round_post.id) and automatisch);
  select array_agg(original order by id) into parts from public.stilproben where nachricht_id=long_claude.id;
  assert cardinality(parts)=2 and (select bool_and(char_length(p)<=5000) from unnest(parts) p);
  assert parts[1] like 'Ein langer Satz für den ersten Teil.%' and parts[2] like E'%zweiten Teil.\n\nDer kurze Schluss.';
  assert (select quelle from public.stilproben where nachricht_id=long_claude.id order by id limit 1)='Nachricht #'||long_claude.id||', Teil 1 von 2';
  assert (select quelle from public.stilproben where nachricht_id=short_claude.id)='Nachricht #'||short_claude.id;
  assert (select bool_and(verfahren='api' and api_gewuenscht and textart='Projektchat' and zielgruppe='Anna und Ben'
    and autor='Deutschlehrer') from public.stilproben where automatisch);
  assert public.hallo_stil_offen(anna,'projekt-b')=4 and public.hallo_stil_offen(ca,'projekt-b')=0, 'Cards wait for Anna and Ben only';

  -- Requests by Anna or Ben come before the evening review.
  token := gen_random_uuid();
  select array_agg(j.id order by j.id) into claimed from public.hallo_stil_lauf_start(token) j;
  assert claimed[1]=manual_id and cardinality(claimed)=5;
  perform public.hallo_stil_lauf_ende(token,(
    select jsonb_agg(case
      when s.nachricht_id=good_claude.id then jsonb_build_object('id',s.id,'fassung',E'Alles  erledigt. ')
      when s.nachricht_id=short_claude.id then jsonb_build_object('id',s.id,'fehler',true)
      else jsonb_build_object('id',s.id,'fassung','Verbessert: '||left(s.original,20)) end)
    from public.stilproben s where s.id=any(claimed) and s.quelle not like '%Teil 2 von 2'));

  assert not exists(select from public.stilproben where nachricht_id=good_claude.id), 'An unchanged message needs no card';
  assert (select api_versuche=1 and api_am is null from public.stilproben where nachricht_id=short_claude.id);
  assert (select api_am is null and api_versuche=0 from public.stilproben where quelle like '%Teil 2 von 2'), 'Not reached, still queued';
  assert (select api_fassung like 'Verbessert:%' from public.stilproben where quelle like '%Teil 1 von 2');
  assert (select api_fassung is not null from public.stilproben where id=manual_id), 'A manual request keeps its card';
  assert (select anzahl from public.stillauf)=4, 'Failures count against the daily limit, unreached excerpts do not';

  -- A failing excerpt is tried three times in total.
  for idx in 2..3 loop
    token := gen_random_uuid();
    select array_agg(j.id) into claimed from public.hallo_stil_lauf_start(token) j;
    perform public.hallo_stil_lauf_ende(token,(select jsonb_agg(case when s.nachricht_id=short_claude.id
      then jsonb_build_object('id',s.id,'fehler',true) else jsonb_build_object('id',s.id,'fassung','Später verbessert.') end)
      from public.stilproben s where s.id=any(claimed)));
  end loop;
  assert (select api_versuche from public.stilproben where nachricht_id=short_claude.id)=3;
  assert (select api_fassung='Später verbessert.' from public.stilproben where quelle like '%Teil 2 von 2');
  assert not exists(select from public.hallo_stil_lauf_start(gen_random_uuid())), 'Nothing left after the third failure';

  -- The daily limit also holds back new evening messages.
  perform public.hallo_schreiben(ca,'Noch eine Nachricht am selben Abend.',null,null,'projekt-b');
  assert public.hallo_stil_abend_vormerken()=1;
  update public.stillauf set anzahl=60;
  assert not exists(select from public.hallo_stil_lauf_start(gen_random_uuid()));
  update public.stillauf set tag=tag-1;
  assert exists(select from public.hallo_stil_lauf_start(gen_random_uuid())), 'A new day starts a new count';
end $test$;
rollback;
