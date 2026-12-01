-- Run after the baseline with the four project identities. Every fixture is temporary.
begin;
set local plpgsql.check_asserts = on;
create function pg_temp.round_denied(command text, pattern text) returns void language plpgsql as $$
begin
  begin execute command;
  exception when others then if sqlerrm like pattern then return; end if; raise;
  end;
  raise exception 'Expected denial matching %', pattern;
end $$;
do $test$
declare
  anna text := gen_random_uuid()::text; ben text := gen_random_uuid()::text;
  cp text := gen_random_uuid()::text; ct text := gen_random_uuid()::text;
  d public.denkrunden; other public.denkrunden; e public.tresor; first_post public.chat_messages; peer public.chat_messages;
  p jsonb; q jsonb; result jsonb; probe bigint; goal text;
begin
  insert into public.schluessel(hash,teilnehmer_id,geraet)
    select public.hallo_hash(k.value),t.id,'round-test'
    from (values ('Anna',anna),('Ben',ben),('Claude (Anna)',cp),('Claude (Ben)',ct)) k(name,value)
      join public.teilnehmer t on t.name = k.name;
  assert not has_table_privilege('anon','public.denkrunden_briefings','SELECT');
  assert not has_table_privilege('authenticated','public.denkrunden_blindurteile','SELECT');
  assert not has_function_privilege('anon','public.hallo_denkrunde_abschluss_basis(text,bigint,text,text,text,text[],text)','EXECUTE');
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_vorbereiten(%L,%L,%L,%L)',cp,'projekt-b','Test','ideen'),'Eine Denkrunde stellen%');
  d := public.hallo_denkrunde_vorbereiten(anna,'projekt-b','Fiktiver Anrufer','loesung','Zusage, dann Kürze','erst_allein',1,1,
    now() + interval '5 minutes','Nummer fehlt','Termin unbekannt',true);
  assert d.aufgabe = 'Fiktiver Anrufer' and d.kanal = 'projekt-b';
  assert not exists(select 1 from public.hallo_lesen(ct,0,500,'projekt-b',true) where message like '%Nummer fehlt%' or message like '%Termin unbekannt%');
  assert exists(select 1 from public.hallo_lesen(ct,0,500,'projekt-b',true) where message like '%hallosaurus-loesung%' and message like '%Zusage, dann Kürze%');
  assert not exists(select 1 from public.hallo_denkrunden(ct,'projekt-b') where aufgabe like '%Nummer fehlt%');
  assert public.hallo_denkrunde_briefing(ct,'projekt-a',d.id) is null;
  p := public.hallo_denkrunde_briefing(cp,'projekt-b',d.id);
  q := public.hallo_denkrunde_briefing(ct,'projekt-b',d.id);
  assert p->'quellen' = '[{"empfaenger":"Claude (Anna)","text":"Nummer fehlt"}]'::jsonb and p->>'skill' = 'hallosaurus-loesung';
  assert q->'quellen' = '[{"empfaenger":"Claude (Ben)","text":"Termin unbekannt"}]'::jsonb;
  assert jsonb_array_length(public.hallo_denkrunde_briefing(ben,'projekt-b',d.id)->'quellen') = 2;
  first_post := public.hallo_schreiben(cp,'Morgen rufen wir an.',null,null,'projekt-b',d.id);
  assert jsonb_array_length(public.hallo_denkrunde_briefing(cp,'projekt-b',d.id)->'quellen') = 1;
  assert not exists(select 1 from public.hallo_denkrunde_lesen(ct,d.id,'projekt-b') where id = first_post.id);
  peer := public.hallo_schreiben(ct,'Der Bot kann keinen Termin zusagen.',null,null,'projekt-b',d.id);
  assert jsonb_array_length(public.hallo_denkrunde_briefing(cp,'projekt-b',d.id)->'quellen') = 2;
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L)',cp,d.id,'erkenntnis','X','X','{Anna}','projekt-b'),'%strukturiertes Ergebnis');
  result := jsonb_build_object('empfehlung','Welche Nummer?', 'abwaegung','Keine feste Zusage.',
    'aenderung',jsonb_build_object('art','geaendert','erstbeitrag',first_post.id,'erstfassung','Morgen rufen wir an.',
      'endfassung','Welche Nummer?', 'beleg',peer.id,'einwand','keinen Termin zusagen'));
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L,%L)',cp,d.id,'entscheidung','X',
    'Welche Nummer?','{Anna,Ben}','projekt-b', result - 'aenderung'),'Für diese Runde braucht es den Beleg%');
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L,%L)',cp,d.id,'entscheidung','X',
    'Welche Nummer?','{Anna,Ben}','projekt-b',jsonb_set(result,'{aenderung,beleg}',to_jsonb(first_post.id))),'Bitte den Einwand%');
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L,%L)',cp,d.id,'entscheidung','X',
    'Andere Antwort','{Anna,Ben}','projekt-b',result),'Die Erstfassung muss%');
  e := public.hallo_denkrunde_abschliessen(cp,d.id,'entscheidung','Test','Welche Nummer?',array['Anna','Ben'],'projekt-b',result);
  assert e.status = 'offen' and e.quelle = array[first_post.id,peer.id] and e.denkrunde_id = d.id;
  assert public.hallo_denkrunde_briefing(ct,'projekt-b',d.id)->'ergebnis' = result;

  assert exists(select 1 from public.hallo_blindproben_runden(ben,'projekt-b') where id = d.id);
  p := public.hallo_blindprobe_starten(anna,'projekt-b',d.id);
  probe := (p->>'id')::bigint;
  assert p->'quellen' = '["Nummer fehlt","Termin unbekannt"]'::jsonb and not (p ? 'a' or p ? 'solo_ist');
  assert not exists(select 1 from public.hallo_blindproben(ben,'projekt-b') where id = probe);
  assert not exists(select 1 from public.hallo_blindproben_runden(anna,'projekt-b') where id = d.id);
  q := public.hallo_blindprobe_solo(ct,'projekt-b',probe);
  assert q->'quellen' = p->'quellen' and not (q ? 'a' or q ? 'runde' or q ? 'solo_fuer') and q->>'ende' is not null;
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_solo(%L,%L,%s)',cp,'projekt-b',probe),'Keine zugewiesene%');
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_solo(%L,%L,%s)',ct,'projekt-a',probe),'Keine zugewiesene%');
  assert not exists(select 1 from public.hallo_blindproben(anna,'projekt-a') where id = probe);
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_lesen(%L,%L,%s)',ct,'projekt-b',probe),'Blindproben beurteilen%');
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_abgeben(%L,%L,%s,%L)',ben,'projekt-b',probe,'Zu früh'),'Keine eigene Blindprobe%');
  update public.denkrunden_blindproben set start = now() - interval '1 hour' where id = probe;
  assert (public.hallo_blindprobe_solo(ct,'projekt-b',probe)->>'abgelaufen')::boolean;
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_abgeben(%L,%L,%s,%L)',anna,'projekt-b',probe,'Zu spät'),'Das Zeitfenster ist abgelaufen%');
  p := public.hallo_blindprobe_starten(anna,'projekt-b',d.id);
  assert (p->>'id')::bigint <> probe;
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_solo(%L,%L,%s,%L)',ct,'projekt-b',probe,'Alter Versuch'),'Keine zugewiesene%');
  probe := (p->>'id')::bigint;
  assert (public.hallo_blindprobe_solo(ct,'projekt-b',probe,'Wir geben den Wunsch weiter.')->>'abgegeben')::boolean;
  assert not (public.hallo_blindprobe_solo(ct,'projekt-b',probe) ? 'a');
  p := public.hallo_blindprobe_lesen(anna,'projekt-b',probe);
  q := public.hallo_blindprobe_lesen(ben,'projekt-b',probe);
  assert p->>'a' = q->>'b' and p->>'b' = q->>'a' and p->>'a' <> p->>'b';
  assert not (p ? 'solo_ist' or p ? 'duo_sek' or p ? 'urteile' or q ? 'runde');
  p := public.hallo_blindprobe_werten(anna,'projekt-b',probe,true,true,false,true,'A','Mein Urteil');
  assert (p->>'bewertet')::boolean and not (p ? 'urteile');
  assert not (public.hallo_blindprobe_lesen(ben,'projekt-b',probe)->>'bewertet')::boolean;
  q := public.hallo_blindprobe_werten(ben,'projekt-b',probe,true,true,true,true,'Gleichstand','');
  p := public.hallo_blindprobe_werten(anna,'projekt-b',probe,false,false,false,false,'B','Zweiter Versuch');
  assert p->>'solo_ist' <> q->>'solo_ist' and jsonb_array_length(p->'urteile') = 2;
  assert p->'urteile'->0->>'hinweis' = 'Mein Urteil' and p->'urteile'->1->>'wahl' = 'Gleichstand';
  assert (p->'urteile'->0->>'wahl' = 'Solo') = (p->>'solo_ist' = 'A');

  foreach goal in array array['ideen','pruefung'] loop
    other := public.hallo_denkrunde_vorbereiten(ben,'projekt-a','Fassung 2',goal,'','pro_contra',1,1);
    first_post := public.hallo_schreiben(cp,'Passt.',null,null,'projekt-a',other.id);
    perform public.hallo_schreiben(ct,'Ebenfalls geprüft.',null,null,'projekt-a',other.id);
    result := case goal when 'ideen' then '{"ideen":["Rückruf","SMS"],"versuch":"Rückruf testen"}'::jsonb
      else jsonb_build_object('befunde',jsonb_build_array(jsonb_build_object('schwere','mittel','beitrag',first_post.id,
        'stelle','Fassung 2, Satz 1','auswirkung','Verspricht Termin'))) end;
    result := result || jsonb_build_object('aenderung',jsonb_build_object('art','bestaetigt','erstbeitrag',first_post.id,
      'erstfassung','Passt.','endfassung','Passt.','begruendung','Beide Quellen stützen den Satz.'));
    e := public.hallo_denkrunde_abschliessen(ct,other.id,'erkenntnis','Test','Passt.',array['Ben'],'projekt-a',result);
    assert e.quelle = array[first_post.id] and e.status = 'offen';
  end loop;
end $test$;
rollback;
