begin;
set local plpgsql.check_asserts=on;

create function pg_temp.expect_style_rejection(sql_statement text,message_prefix text) returns void
language plpgsql as $$
begin
  begin
    execute sql_statement;
  exception when others then
    if starts_with(sqlerrm,message_prefix) then return; end if;
    raise;
  end;
  raise exception 'Expected rejection starting with "%": %',message_prefix,sql_statement;
end $$;

do $test$
declare
  anna text := gen_random_uuid()::text; ben text := gen_random_uuid()::text;
  ca text := gen_random_uuid()::text; cb text := gen_random_uuid()::text;
  original text := 'Wir prüfen Ihre Anfrage morgen.';
  m public.chat_messages; item jsonb; batch jsonb; job_token uuid := gen_random_uuid(); expired_token uuid;
  api_id bigint; comparison_id bigint; manual_id bigint; cancelled_id bigint; failed_id bigint; expired_id bigint;
  extra_ids bigint[] := '{}'; claimed bigint[]; approved text; messages_before bigint; idx int;
  reflection jsonb := '{"wer":"Unser Team","wann":"Morgen","verbindlichkeit":"Wir prüfen die Anfrage."}';
begin
  insert into public.schluessel(hash,teilnehmer_id)
    select public.hallo_hash(k.key),t.id from (values ('Anna',anna),('Ben',ben),('Claude (Anna)',ca),('Claude (Ben)',cb)) k(name,key)
      join public.teilnehmer t on t.name=k.name;
  assert has_function_privilege('anon','public.hallo_stil_erfassen(text,text,text,text,text,text,text,text,bigint)','EXECUTE');
  assert not has_function_privilege('anon','public.hallo_stil_fundstelle_speichern(text,text,text,text,text,text,text,text,bigint,boolean)','EXECUTE');
  assert not has_function_privilege('authenticated','public.hallo_stil_lauf_ende(uuid,jsonb)','EXECUTE');

  m := public.hallo_schreiben(anna,'Interne Vorbemerkung. ' || original || ' Interner Nachsatz.',null,null,'projekt-b');
  select count(*) into messages_before from public.chat_messages;
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-b'',%L,''Kunden'',''Projektchat'',''api'',p_nachricht=>%s)',
    ca,original,m.id),'Nur Menschen');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-b'',%L,''Kunden'',''Projektchat'',null,p_nachricht=>%s)',
    anna,original,m.id),'Bitte wähle');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-b'',%L,''Kunden'',''Projektchat'',''unbekannt'',p_nachricht=>%s)',
    anna,original,m.id),'Bitte wähle');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-a'',%L,''Kunden'',''Projektchat'',''api'',p_nachricht=>%s)',
    anna,original,m.id),'Der Auszug');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-b'',''Fremder Satz.'',''Kunden'',''Projektchat'',''api'',p_nachricht=>%s)',
    anna,m.id),'Der Auszug');

  api_id := public.hallo_stil_erfassen(anna,'projekt-b',original,'Kunden','Projektchat','api',p_nachricht=>m.id);
  assert api_id=public.hallo_stil_erfassen(ben,'projekt-b',original,'Kunden','Projektchat','api',p_nachricht=>m.id);
  assert (select count(*) from public.chat_messages)=messages_before, 'No session task or duplicate message';
  assert public.hallo_stil_offen(ca,'projekt-b')=0 and public.hallo_stil_offen(ben,'projekt-b')=1;
  assert not exists(select from public.hallo_stil_lesen(cb,'projekt-b'));
  assert not exists(select from public.hallo_stil_lesen(anna,'projekt-a'));
  select x into strict item from public.hallo_stil_lesen(ben,'projekt-b',null,'offen') x;
  assert item->>'verfahren'='api' and item->>'phase'='api' and (item->>'api')::boolean and (item->>'api_ausstehend')::boolean;
  assert item->>'original'=original and (item->>'nachricht_id')::bigint=m.id;
  assert item->>'entwurf' is null and item->>'von' is null and item->>'alternativen' is null and item->>'urteil' is null;
  assert not exists(select from public.hallo_stil_beispiele(ben,'projekt-b'));
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-b'',%s,''vorschlagen'',''Sitzungsentwurf'')',ca,api_id),'Unbekannte Textstelle');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-b'',%s,''pruefen'',null,%L)',cb,api_id,reflection),'Unbekannte Textstelle');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-b'',%s,''nur_gegenlese'')',ben,api_id),'Diese Bearbeitung');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-b'',%s,''annehmen'',''Frühentscheidung'')',ben,api_id),'Der Deutschlehrer hat noch keine Fassung');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-b'',%L,''Kunden'',''Projektchat'',''vergleich'',p_nachricht=>%s)',
    ben,original,m.id),'Diese Fundstelle ist bereits für den Deutschlehrer');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_markieren(%L,''projekt-b'',%L,''Kunden'',''Projektchat'',p_nachricht=>%s)',
    ca,original,m.id),'Diese Fundstelle ist bereits für den Deutschlehrer');
  assert (select count(*) from public.chat_messages)=messages_before;

  cancelled_id := public.hallo_stil_erfassen(ben,'projekt-b','Früh verworfen.','Kunden','Kundenhandout','api','Heft, Absatz 1','v1');
  perform public.hallo_stil_bearbeiten(anna,'projekt-b',cancelled_id,'verwerfen');
  select x into strict item from public.hallo_stil_lesen(ben,'projekt-b',null,'verworfen') x;
  assert (item->>'id')::bigint=cancelled_id and item->>'phase'='entscheidung' and not (item->>'api_ausstehend')::boolean;
  assert item->>'entwurf' is null and item->>'endfassung' is null and item->>'entschieden_von'='Anna';
  assert cancelled_id=public.hallo_stil_erfassen(anna,'projekt-b','Früh verworfen.','Kunden','Kundenhandout','api','Heft, Absatz 1','v1');
  assert not exists(select from public.hallo_stil_beispiele(ca,'projekt-b'));

  -- A previously selected review may still be explicitly nominated before either session writes a draft.
  comparison_id := public.hallo_stil_markieren(ca,'projekt-b','Alter Vergleich.','Kunden','Kundenhandout','Heft, Absatz 2','v1');
  assert comparison_id=public.hallo_stil_erfassen(anna,'projekt-b','Alter Vergleich.','Kunden','Kundenhandout','vergleich','Heft, Absatz 2','v1');
  assert comparison_id=public.hallo_stil_markieren(cb,'projekt-b','Alter Vergleich.','Kunden','Kundenhandout','Heft, Absatz 2','v1');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-b'',''Alter Vergleich.'',''Kunden'',''Kundenhandout'',''api'',''Heft, Absatz 2'',''v1'')',
    ben),'Diese Fundstelle ist bereits für den Blindvergleich');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-b'',''Alter Vergleich.'',''Kunden'',''Kundenhandout'',''gegenlese'',''Heft, Absatz 2'',''v1'')',
    ben),'Diese Fundstelle ist bereits für den Blindvergleich');
  perform public.hallo_stil_bearbeiten(ca,'projekt-b',comparison_id,'vorschlagen','Aus der Projektsitzung.');
  perform public.hallo_stil_bearbeiten(cb,'projekt-b',comparison_id,'pruefen',null,reflection);
  manual_id := public.hallo_stil_markieren(ben,'projekt-b','Eigenständige Gegenlese.','Kunden','Kundenhandout','Heft, Absatz 3','v1',null,true);
  perform public.hallo_stil_bearbeiten(anna,'projekt-b',manual_id,'nur_gegenlese');
  perform public.hallo_stil_bearbeiten(ca,'projekt-b',manual_id,'vorschlagen','Manueller Entwurf.');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-b'',''Eigenständige Gegenlese.'',''Kunden'',''Kundenhandout'',''vergleich'',''Heft, Absatz 3'',''v1'')',
    ben),'Zu dieser Fundstelle gibt es bereits eine Fassung');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_erfassen(%L,''projekt-b'',''Eigenständige Gegenlese.'',''Kunden'',''Kundenhandout'',''api'',''Heft, Absatz 3'',''v1'')',
    ben),'Diese Fundstelle ist bereits für die Gegenlese');
  select x into strict item from public.hallo_stil_lesen(ben,'projekt-b') x where (x->>'id')::bigint=manual_id;
  assert item->>'verfahren'='gegenlese' and not (item->>'api')::boolean and item->>'entwurf'='Manueller Entwurf.';
  assert public.hallo_stil_offen(ca,'projekt-b')=2;

  failed_id := public.hallo_stil_erfassen(anna,'projekt-a','Dienstfehler.','Kunden','Kundenhandout','api','Heft, Absatz 4','v1');
  select array_agg(j.id order by j.id) into claimed from public.hallo_stil_lauf_start(job_token) j;
  assert claimed=array[api_id,comparison_id,failed_id];
  assert (select to_jsonb(j) from public.hallo_stil_lauf_start(job_token) j where j.id=api_id)=
    jsonb_build_object('id',api_id,'original',original,'textart','Projektchat','zielgruppe','Kunden'), 'Only the four selected service fields';
  assert not exists(select from public.hallo_stil_lauf_start(gen_random_uuid()));
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-b'',%s,''verwerfen'')',ben,failed_id),'Unbekannte Textstelle');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-a'',%s,''nur_gegenlese'')',ben,comparison_id),'Unbekannte Textstelle');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-a'',%s,''verwerfen'')',ben,failed_id),'Der Deutschlehrer verarbeitet diesen Absatz bereits');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-b'',%s,''nur_gegenlese'')',ben,comparison_id),'Der Deutschlehrer verarbeitet diesen Absatz bereits');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_lauf_ende(%L,%L)',job_token,
    jsonb_build_array(jsonb_build_object('id',cancelled_id,'fassung','Nicht Teil des Laufs.'))),'Ungültige API-Fassung');
  assert not exists(select from public.stilproben where id=any(claimed) and api_am is not null);
  perform public.hallo_stil_lauf_ende(job_token,null);
  perform public.hallo_stil_bearbeiten(anna,'projekt-a',failed_id,'verwerfen');

  expired_id := public.hallo_stil_erfassen(anna,'projekt-a','Abgelaufener Lauf.','Kunden','Kundenhandout','api','Heft, Absatz 5','v1');
  expired_token := gen_random_uuid();
  select array_agg(j.id order by j.id) into claimed from public.hallo_stil_lauf_start(expired_token) j;
  assert claimed=array[api_id,comparison_id,expired_id];
  -- Model a restart past the service's lease deadline without a clock delay.
  update public.stillauf set bis=clock_timestamp()-interval '1 second' where token=expired_token;
  perform public.hallo_stil_bearbeiten(ben,'projekt-a',expired_id,'verwerfen');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_lauf_ende(%L,null)',expired_token),'Dieser Lauf ist abgelaufen');
  for idx in 1..4 loop
    extra_ids := array_append(extra_ids,public.hallo_stil_erfassen(anna,'projekt-a','Neue Auswahl '||idx,'Kunden','Kundenhandout','api','Heft, Absatz '||(5+idx),'v1'));
  end loop;
  job_token := gen_random_uuid();
  -- Model a day on which 55 of the 60 daily excerpts are already processed.
  update public.stillauf set tag=(now() at time zone 'Europe/Berlin')::date,anzahl=55;
  select array_agg(j.id order by j.id),jsonb_agg(jsonb_build_object('id',j.id,'fassung','Bearbeiteter Absatz '||j.id) order by j.id)
    into claimed,batch from public.hallo_stil_lauf_start(job_token) j;
  assert claimed=array[api_id,comparison_id,extra_ids[1],extra_ids[2],extra_ids[3]], 'One shared daily limit';
  perform pg_temp.expect_style_rejection(format('select hallo_stil_lauf_ende(%L,%L)',expired_token,batch),'Dieser Lauf ist abgelaufen');
  perform public.hallo_stil_lauf_ende(job_token,batch);
  assert not exists(select from public.hallo_stil_lauf_start(gen_random_uuid())), 'Daily quota shared with comparisons';
  assert (select api_am is null and api_fassung is null from public.stilproben where id=extra_ids[4]);
  perform pg_temp.expect_style_rejection(format('select hallo_stil_lauf_ende(%L,%L)',job_token,batch),'Dieser Lauf ist abgelaufen');
  assert not exists(select from public.stilproben where id in (cancelled_id,failed_id,expired_id) and api_fassung is not null);

  select x into strict item from public.hallo_stil_lesen(ben,'projekt-b') x where (x->>'id')::bigint=api_id;
  approved := 'Bearbeiteter Absatz '||api_id;
  assert item->>'phase'='entscheidung' and item->>'entwurf'=approved and item->>'von'='Deutschlehrer (Claude-API)';
  assert not (item->>'api_ausstehend')::boolean and item->>'pruefung' is null and item->>'geprueft_von' is null;
  assert item->>'alternativen' is null and item->>'urteil' is null and item->>'endfassung' is null;
  assert not exists(select from public.hallo_stil_beispiele(anna,'projekt-b'));
  perform pg_temp.expect_style_rejection(format('select hallo_stil_urteilen(%L,''projekt-b'',%s,''A'',1)',ben,api_id),'Dieser Blindvergleich');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-b'',%s,''annehmen'')',ca,api_id),'Unbekannte Textstelle');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-a'',%s,''annehmen'')',anna,api_id),'Unbekannte Textstelle');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-b'',%s,''annehmen'','' '')',ben,api_id),'Bitte gib eine Endfassung ein');
  perform public.hallo_stil_bearbeiten(ben,'projekt-b',api_id,'annehmen','Die Prüfung beginnt morgen.');
  perform public.hallo_stil_bearbeiten(anna,'projekt-a',extra_ids[1],'annehmen');
  perform public.hallo_stil_bearbeiten(ben,'projekt-a',extra_ids[2],'verwerfen');
  perform pg_temp.expect_style_rejection(format('select hallo_stil_bearbeiten(%L,''projekt-b'',%s,''verwerfen'')',anna,api_id),'Über diese Fassung wurde bereits entschieden');
  assert api_id=public.hallo_stil_erfassen(anna,'projekt-b',original,'Kunden','Projektchat','api',p_nachricht=>m.id);
  select x into strict item from public.hallo_stil_lesen(anna,'projekt-b',null,'angenommen') x;
  assert item->>'entwurf'=approved and item->>'endfassung'='Die Prüfung beginnt morgen.' and item->>'entschieden_von'='Ben';
  assert (select endfassung from public.hallo_stil_beispiele(ca,'projekt-b','Projektchat') where id=api_id)='Die Prüfung beginnt morgen.';
  assert (select endfassung from public.hallo_stil_beispiele(ben,'projekt-a') where id=extra_ids[1])='Bearbeiteter Absatz '||extra_ids[1];
  assert not exists(select from public.hallo_stil_beispiele(ben,'projekt-a') where id in (api_id,extra_ids[2]));
  assert not exists(select from public.hallo_stil_beispiele(anna,'projekt-b','Kundenhandout') where id=api_id);
  assert (public.hallo_stil_vergleichsbilanz(ben,'projekt-b')->>'anzahl')::int=0;
  assert (public.hallo_stil_vergleichsbilanz(anna,'projekt-a')->>'anzahl')::int=0;

  select x into strict item from public.hallo_stil_lesen(ben,'projekt-b') x where (x->>'id')::bigint=comparison_id;
  assert item->>'verfahren'='vergleich' and (item->>'api')::boolean and not (item->>'api_ausstehend')::boolean;
  assert item->>'entwurf' is null and item->>'von' is null and item->>'pruefung' is null and item->>'urteil' is null;
  assert jsonb_array_length(item->'alternativen')=2;
  perform public.hallo_stil_urteilen(ben,'projekt-b',comparison_id,'beide',7);
  perform public.hallo_stil_bearbeiten(ben,'projekt-b',comparison_id,'annehmen','Vergleich bestätigt.');
  select x into strict item from public.hallo_stil_lesen(anna,'projekt-b',null,'offen') x where (x->>'id')::bigint=comparison_id;
  assert item->>'endfassung' is null and item->>'von' is null and item->>'entschieden_von' is null;
  assert not exists(select from public.hallo_stil_beispiele(anna,'projekt-b') where id=comparison_id);
  assert exists(select from public.hallo_stil_beispiele(anna,'projekt-b') where id=api_id);
  assert (public.hallo_stil_vergleichsbilanz(ben,'projekt-b')->>'anzahl')::int=1;
  assert not exists(select from public.stilurteile where probe_id=api_id or probe_id=any(extra_ids));
end $test$;
rollback;
