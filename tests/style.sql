begin;
set local plpgsql.check_asserts=on;
do $test$
declare
  anna text := gen_random_uuid()::text; ben text := gen_random_uuid()::text;
  cp text := gen_random_uuid()::text; ct text := gen_random_uuid()::text;
  m public.chat_messages; id1 bigint; id2 bigint; item jsonb; token uuid := gen_random_uuid(); batch jsonb; n int;
  reflection jsonb := '{"wer":"Das Team ruft an.","wann":"Morgen bleibt ein Wunsch.","verbindlichkeit":"Die Rückrufbitte wird weitergegeben."}';
begin
  insert into public.schluessel(hash,teilnehmer_id)
    select public.hallo_hash(k.key),t.id from (values ('Anna',anna),('Ben',ben),('Claude (Anna)',cp),('Claude (Ben)',ct)) k(name,key)
      join public.teilnehmer t on t.name=k.name;
  assert not has_table_privilege('anon','public.stilproben','SELECT');
  assert not has_function_privilege('anon','public.hallo_stil_lauf_start(uuid)','EXECUTE');
  m := public.hallo_schreiben(anna,'Original. Wir versuchen, Sie morgen zu erreichen.',null,null,'projekt-b');
  id1 := public.hallo_stil_markieren(anna,'projekt-b','Wir versuchen, Sie morgen zu erreichen.','Anrufende','Projektchat',null,null,m.id);
  assert public.hallo_stil_markieren(anna,'projekt-b','Wir versuchen, Sie morgen zu erreichen.','Anrufende','Projektchat',null,null,m.id)=id1;
  begin
    perform public.hallo_stil_markieren(ben,'projekt-a',m.message,'X','Projektchat',null,null,m.id);
    raise exception 'Wrong channel accepted';
  exception when others then if sqlerrm not like 'Der Auszug%' then raise; end if; end;
  assert public.hallo_stil_offen(ben,'projekt-b')=1;
  perform public.hallo_stil_bearbeiten(cp,'projekt-b',id1,'vorschlagen','Wir rufen morgen an.');
  begin
    perform public.hallo_stil_bearbeiten(cp,'projekt-b',id1,'pruefen',null,reflection);
    raise exception 'Self review accepted';
  exception when others then if sqlerrm not like 'Diese Bearbeitung%' then raise; end if; end;
  perform public.hallo_stil_bearbeiten(ct,'projekt-b',id1,'pruefen',null,
    reflection || '{"verbindlichkeit":"Aus einem Versuch wurde eine feste Zusage."}'::jsonb);
  perform public.hallo_stil_bearbeiten(anna,'projekt-b',id1,'annehmen','Wir geben Ihren Wunsch weiter.');
  assert (select endfassung='Wir geben Ihren Wunsch weiter.' from public.hallo_stil_beispiele(ct,'projekt-b','Projektchat'));
  assert not exists(select from public.hallo_stil_beispiele(ct,'projekt-a'));
  assert not exists(select from public.hallo_stil_beispiele(ct,'projekt-b','Kundenhandout'));

  for n in 1..6 loop
    id2 := public.hallo_stil_markieren(anna,'projekt-b','Absatz '||n,'Kunden','Kundenhandout','Handout, Absatz '||n,'v1',null,true);
    perform public.hallo_stil_bearbeiten(cp,'projekt-b',id2,'vorschlagen','Aus der Gegenlese.');
    perform public.hallo_stil_bearbeiten(ct,'projekt-b',id2,'pruefen',null,reflection);
  end loop;
  -- Model a day on which 55 of the 60 daily excerpts are already processed.
  update public.stillauf set tag=(now() at time zone 'Europe/Berlin')::date,anzahl=55;
  select jsonb_agg(jsonb_build_object('id',j.id,'fassung','Aus der API.')) into batch from public.hallo_stil_lauf_start(token) j;
  assert jsonb_array_length(batch)=5;
  assert not exists(select from public.hallo_stil_lauf_start(gen_random_uuid()));
  begin
    perform public.hallo_stil_lauf_ende(token,batch || jsonb_build_array(jsonb_build_object('id',id1,'fassung','Fremd.')));
    raise exception 'Excerpt outside the lease accepted';
  exception when others then if sqlerrm not like 'Ungültige API-Fassung%' then raise; end if; end;
  perform public.hallo_stil_lauf_ende(token,null);
  token := gen_random_uuid();
  assert (select count(*) from public.hallo_stil_lauf_start(token))=5;
  perform public.hallo_stil_lauf_ende(token,batch);
  assert not exists(select from public.hallo_stil_lauf_start(gen_random_uuid())), 'Daily limit';
  id2 := (batch->0->>'id')::bigint;
  select x into item from public.hallo_stil_lesen(ben,'projekt-b') x where (x->>'id')::bigint=id2;
  assert item->>'entwurf' is null and item->>'von' is null and item->>'urteil' is null;
  assert jsonb_array_length(item->'alternativen')=2;
  perform public.hallo_stil_urteilen(ben,'projekt-b',id2,'beide',12);
  perform public.hallo_stil_bearbeiten(ben,'projekt-b',id2,'annehmen','Eigene endgültige Formulierung.');
  select x into item from public.hallo_stil_lesen(anna,'projekt-b') x where (x->>'id')::bigint=id2;
  assert item->>'endfassung' is null and item->>'urteil' is null, 'Other person can still read blind';
  assert not exists(select from public.hallo_stil_beispiele(anna,'projekt-b') s where s.id=id2);
  perform public.hallo_stil_urteilen(anna,'projekt-b',id2,'A',21);
  assert exists(select from public.hallo_stil_beispiele(anna,'projekt-b') s where s.id=id2);
  id2 := (batch->1->>'id')::bigint;
  perform public.hallo_stil_urteilen(anna,'projekt-b',id2,'keine',9);
  perform public.hallo_stil_bearbeiten(anna,'projekt-b',id2,'verwerfen');
  select x into item from public.hallo_stil_lesen(ben,'projekt-b',null,'offen') x where (x->>'id')::bigint=id2;
  assert item->>'status'='offen' and item->>'entschieden_von' is null;
  perform public.hallo_stil_urteilen(ben,'projekt-b',id2,'B',11);
  assert exists(select from public.hallo_stil_lesen(ben,'projekt-b',null,'verworfen') x where (x->>'id')::bigint=id2);
  assert (public.hallo_stil_vergleichsbilanz(ben,'projekt-b')->>'anzahl')::int=2;
  id1 := public.hallo_stil_markieren(ct,'projekt-a','Vorab markiert.','Kunden','Kundenhandout','Handout, Absatz 2','v3');
  assert id1=public.hallo_stil_markieren(ben,'projekt-a','Vorab markiert.','Kunden','Kundenhandout','Handout, Absatz 2','v3',null,true);
  assert exists(select from public.hallo_stil_lesen(ben,'projekt-a') x where (x->>'id')::bigint=id1 and (x->>'api')::boolean);
end $test$;
rollback;
