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
  ca text := gen_random_uuid()::text; cb text := gen_random_uuid()::text;
  d public.denkrunden; other public.denkrunden; e public.tresor; first_post public.chat_messages; peer public.chat_messages;
  p jsonb; q jsonb; result jsonb; probe bigint; goal text;
begin
  insert into public.schluessel(hash,teilnehmer_id,geraet)
    select public.hallo_hash(k.value),t.id,'round-test'
    from (values ('Anna',anna),('Ben',ben),('Claude (Anna)',ca),('Claude (Ben)',cb)) k(name,value)
      join public.teilnehmer t on t.name = k.name;
  assert not has_table_privilege('anon','public.denkrunden_briefings','SELECT');
  assert not has_table_privilege('authenticated','public.denkrunden_blindurteile','SELECT');
  assert not has_function_privilege('anon','public.hallo_denkrunde_abschluss_basis(text,bigint,text,text,text,text[],text)','EXECUTE');
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_vorbereiten(%L,%L,%L,%L)',ca,'projekt-b','Test','ideen'),'Eine Denkrunde stellen%');
  d := public.hallo_denkrunde_vorbereiten(anna,'projekt-b','Erfundene Versionshinweise','loesung','Zusage, dann Kürze','erst_allein',1,1,
    now() + interval '5 minutes','Anhänge fehlen','Version offen',true);
  assert d.aufgabe = 'Erfundene Versionshinweise' and d.kanal = 'projekt-b';
  assert not exists(select 1 from public.hallo_lesen(cb,0,500,'projekt-b',true) where message like '%Anhänge fehlen%' or message like '%Version offen%');
  assert exists(select 1 from public.hallo_lesen(cb,0,500,'projekt-b',true) where message like '%hallosaurus-loesung%' and message like '%Zusage, dann Kürze%');
  assert not exists(select 1 from public.hallo_denkrunden(cb,'projekt-b') where aufgabe like '%Anhänge fehlen%');
  assert public.hallo_denkrunde_briefing(cb,'projekt-a',d.id) is null;
  p := public.hallo_denkrunde_briefing(ca,'projekt-b',d.id);
  q := public.hallo_denkrunde_briefing(cb,'projekt-b',d.id);
  assert p->'quellen' = '[{"empfaenger":"Claude (Anna)","text":"Anhänge fehlen"}]'::jsonb and p->>'skill' = 'hallosaurus-loesung';
  assert q->'quellen' = '[{"empfaenger":"Claude (Ben)","text":"Version offen"}]'::jsonb;
  assert jsonb_array_length(public.hallo_denkrunde_briefing(ben,'projekt-b',d.id)->'quellen') = 2;
  first_post := public.hallo_schreiben(ca,'Der Export enthält alle Anhänge.',null,null,'projekt-b',d.id);
  assert jsonb_array_length(public.hallo_denkrunde_briefing(ca,'projekt-b',d.id)->'quellen') = 1;
  assert not exists(select 1 from public.hallo_denkrunde_lesen(cb,d.id,'projekt-b') where id = first_post.id);
  peer := public.hallo_schreiben(cb,'Der Export kann noch keine großen Anhänge.',null,null,'projekt-b',d.id);
  assert jsonb_array_length(public.hallo_denkrunde_briefing(ca,'projekt-b',d.id)->'quellen') = 2;
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L)',ca,d.id,'erkenntnis','X','X','{Anna}','projekt-b'),'%strukturiertes Ergebnis');
  result := jsonb_build_object('empfehlung','Welche Version?', 'abwaegung','Keine feste Zusage.',
    'aenderung',jsonb_build_object('art','geaendert','erstbeitrag',first_post.id,'erstfassung','Der Export enthält alle Anhänge.',
      'endfassung','Welche Version?', 'beleg',peer.id,'einwand','keine großen Anhänge'));
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L,%L)',ca,d.id,'entscheidung','X',
    'Welche Version?','{Anna,Ben}','projekt-b', result - 'aenderung'),'Für diese Runde braucht es den Beleg%');
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L,%L)',ca,d.id,'entscheidung','X',
    'Welche Version?','{Anna,Ben}','projekt-b',jsonb_set(result,'{aenderung,beleg}',to_jsonb(first_post.id))),'Bitte den Einwand%');
  perform pg_temp.round_denied(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L,%L)',ca,d.id,'entscheidung','X',
    'Andere Antwort','{Anna,Ben}','projekt-b',result),'Die Erstfassung muss%');
  e := public.hallo_denkrunde_abschliessen(ca,d.id,'entscheidung','Test','Welche Version?',array['Anna','Ben'],'projekt-b',result);
  assert e.status = 'offen' and e.quelle = array[first_post.id,peer.id] and e.denkrunde_id = d.id;
  assert public.hallo_denkrunde_briefing(cb,'projekt-b',d.id)->'ergebnis' = result;

  assert exists(select 1 from public.hallo_blindproben_runden(ben,'projekt-b') where id = d.id);
  p := public.hallo_blindprobe_starten(anna,'projekt-b',d.id);
  probe := (p->>'id')::bigint;
  assert p->'quellen' = '["Anhänge fehlen","Version offen"]'::jsonb and not (p ? 'a' or p ? 'solo_ist');
  assert not exists(select 1 from public.hallo_blindproben(ben,'projekt-b') where id = probe);
  assert not exists(select 1 from public.hallo_blindproben_runden(anna,'projekt-b') where id = d.id);
  q := public.hallo_blindprobe_solo(cb,'projekt-b',probe);
  assert q->'quellen' = p->'quellen' and not (q ? 'a' or q ? 'runde' or q ? 'solo_fuer') and q->>'ende' is not null;
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_solo(%L,%L,%s)',ca,'projekt-b',probe),'Keine zugewiesene%');
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_solo(%L,%L,%s)',cb,'projekt-a',probe),'Keine zugewiesene%');
  assert not exists(select 1 from public.hallo_blindproben(anna,'projekt-a') where id = probe);
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_lesen(%L,%L,%s)',cb,'projekt-b',probe),'Blindproben beurteilen%');
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_abgeben(%L,%L,%s,%L)',ben,'projekt-b',probe,'Zu früh'),'Keine eigene Blindprobe%');
  update public.denkrunden_blindproben set start = now() - interval '1 hour' where id = probe;
  assert (public.hallo_blindprobe_solo(cb,'projekt-b',probe)->>'abgelaufen')::boolean;
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_abgeben(%L,%L,%s,%L)',anna,'projekt-b',probe,'Zu spät'),'Das Zeitfenster ist abgelaufen%');
  p := public.hallo_blindprobe_starten(anna,'projekt-b',d.id);
  assert (p->>'id')::bigint <> probe;
  perform pg_temp.round_denied(format('select public.hallo_blindprobe_solo(%L,%L,%s,%L)',cb,'projekt-b',probe,'Alter Versuch'),'Keine zugewiesene%');
  probe := (p->>'id')::bigint;
  assert (public.hallo_blindprobe_solo(cb,'projekt-b',probe,'Wir geben den Wunsch weiter.')->>'abgegeben')::boolean;
  assert not (public.hallo_blindprobe_solo(cb,'projekt-b',probe) ? 'a');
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
    first_post := public.hallo_schreiben(ca,'Passt.',null,null,'projekt-a',other.id);
    perform public.hallo_schreiben(cb,'Ebenfalls geprüft.',null,null,'projekt-a',other.id);
    result := case goal when 'ideen' then '{"ideen":["Export","Import"],"versuch":"Export testen"}'::jsonb
      else jsonb_build_object('befunde',jsonb_build_array(jsonb_build_object('schwere','mittel','beitrag',first_post.id,
        'stelle','Fassung 2, Satz 1','auswirkung','Verspricht Version'))) end;
    result := result || jsonb_build_object('aenderung',jsonb_build_object('art','bestaetigt','erstbeitrag',first_post.id,
      'erstfassung','Passt.','endfassung','Passt.','begruendung','Beide Quellen stützen den Satz.'));
    e := public.hallo_denkrunde_abschliessen(cb,other.id,'erkenntnis','Test','Passt.',array['Ben'],'projekt-a',result);
    assert e.quelle = array[first_post.id] and e.status = 'offen';
  end loop;
end $test$;
rollback;
