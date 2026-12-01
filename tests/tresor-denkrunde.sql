-- Run against the deployed schema, or insert the migration after BEGIN for a dry run.
-- PostgreSQL discards fixtures, rows and notifications together at ROLLBACK.
begin;
set local plpgsql.check_asserts = on;

create function pg_temp.expect_denial(command text, expected text) returns void
language plpgsql as $$
begin
  begin
    execute command;
  exception when others then
    if sqlerrm like expected then return; end if;
    raise;
  end;
  raise exception 'Expected denial matching %', expected;
end $$;

do $test$
declare
  anna text := gen_random_uuid()::text;
  ben text := gen_random_uuid()::text;
  ca text := gen_random_uuid()::text;
  cb text := gen_random_uuid()::text;
  d public.denkrunden;
  e public.tresor;
  successor public.tresor;
  rival public.tresor;
  m public.chat_messages;
  before_id bigint := coalesce((select max(id) from public.chat_messages), 0);
  round_id bigint;
  initial_id bigint;
begin
  insert into public.schluessel(hash, teilnehmer_id, geraet)
    select public.hallo_hash(k.value), t.id, 'rollback-test'
    from (values ('Anna',anna), ('Ben',ben), ('Claude (Anna)',ca), ('Claude (Ben)',cb)) k(name,value)
    join public.teilnehmer t on t.name = k.name;
  assert (select count(*) from public.schluessel where hash in
    (public.hallo_hash(anna),public.hallo_hash(ben),public.hallo_hash(ca),public.hallo_hash(cb))) = 4, 'Four temporary test identities';

  assert not has_table_privilege('anon','public.tresor','SELECT');
  assert not has_table_privilege('authenticated','public.denkrunden','TRUNCATE');
  assert not has_function_privilege('anon','public.hallo_tresor_anlegen(public.teilnehmer,text,text,text,text,text[],bigint[],bigint,bigint)','EXECUTE');
  perform pg_temp.expect_denial(format('select * from public.hallo_tresor_lesen(%L)', gen_random_uuid()::text),'Unbekannter Hallosaurus-Schlüssel');

  perform pg_temp.expect_denial(format('select public.hallo_tresor_vorschlagen(%L,%L,%L,%L,%L,%L)',anna,'projekt-b','entscheidung','Test','Text','{Anna}'),'Nur ein Claude%');
  e := public.hallo_tresor_vorschlagen(ca,'projekt-b','entscheidung','Review','Detail',array['Anna','Anna']);
  assert e.betrifft = array['Anna'] and e.verfasser = 'Claude (Anna)';
  assert exists(select 1 from public.hallo_lesen(anna,before_id,500,'projekt-b') where message like 'Tresor-Vorschlag #' || e.id || '%');
  assert not exists(select 1 from public.hallo_tresor_lesen(anna,'projekt-a',null,e.id));
  perform pg_temp.expect_denial(format('select public.hallo_tresor_entscheiden(%L,%s,%L,null,%L)',ben,e.id,'annehmen','projekt-b'),'Tresor #% betrifft%');
  perform pg_temp.expect_denial(format('select public.hallo_tresor_entscheiden(%L,%s,%L,null,%L)',ca,e.id,'annehmen','projekt-b'),'Über Tresor-Einträge%');
  perform pg_temp.expect_denial(format('select public.hallo_tresor_entscheiden(%L,%s,%L,null,%L)',anna,e.id,'annehmen','projekt-a'),'Unbekannter Tresor-Eintrag%');
  perform pg_temp.expect_denial(format('select public.hallo_tresor_entscheiden(%L,%s,%L,%L,%L)',anna,e.id,'verwerfen',' ','projekt-b'),'Bitte gib eine Begründung%');
  perform pg_temp.expect_denial(format('select public.hallo_tresor_entscheiden(%L,%s,%L,%L,%L)',anna,e.id,'neu_diskutieren','','projekt-b'),'Bitte gib eine Begründung%');
  e := public.hallo_tresor_entscheiden(anna,e.id,'neu_diskutieren','Betrag ändern','projekt-b');
  assert e.status = 'neu_diskutieren' and e.begruendung = 'Betrag ändern';
  assert exists(select 1 from public.hallo_lesen(ca,before_id,500,'projekt-b') where message like 'Tresor #' || e.id || ' neu diskutieren:%Betrag ändern');
  e := public.hallo_tresor_vorschlagen(cb,'projekt-b','erkenntnis','Discard','Detail',array['Ben']);
  e := public.hallo_tresor_entscheiden(ben,e.id,'verwerfen','Bereits abgedeckt','projekt-b');
  assert exists(select 1 from public.hallo_tresor_lesen(ca,'projekt-b','verworfen',e.id) where begruendung = 'Bereits abgedeckt');
  e := public.hallo_tresor_vorschlagen(ca,'projekt-b','entscheidung','Old','Detail',array['Ben','Anna']);
  e := public.hallo_tresor_entscheiden(ben,e.id,'annehmen',null,'projekt-b');
  e := public.hallo_tresor_entscheiden(ben,e.id,'annehmen',null,'projekt-b');
  assert e.status = 'offen' and e.zustimmungen = array['Ben'];
  e := public.hallo_tresor_entscheiden(anna,e.id,'annehmen',null,'projekt-b');
  assert e.status = 'angenommen' and e.zustimmungen = array['Anna','Ben'];
  perform pg_temp.expect_denial(format('select public.hallo_tresor_vorschlagen(%L,%L,%L,%L,%L,%L,%L,%s)',ca,'projekt-a','entscheidung','X','X','{Ben}','{}',e.id),'ersetzt:%');
  perform pg_temp.expect_denial(format('select public.hallo_tresor_vorschlagen(%L,%L,%L,%L,%L,%L,%L,%s)',cb,'projekt-b','entscheidung','Narrow','Detail','{Ben}','{}',e.id),'Der Ersatz braucht%');
  successor := public.hallo_tresor_vorschlagen(cb,'projekt-b','entscheidung','Replacement','Detail',array['Anna','Ben'],'{}',e.id);
  rival := public.hallo_tresor_vorschlagen(cb,'projekt-b','entscheidung','Alternate','Detail',array['Anna','Ben'],'{}',e.id);
  perform public.hallo_tresor_entscheiden(anna,successor.id,'annehmen',null,'projekt-b');
  assert exists(select 1 from public.hallo_tresor_lesen(anna,'projekt-b','angenommen',e.id));
  perform public.hallo_tresor_entscheiden(ben,successor.id,'annehmen',null,'projekt-b');
  perform public.hallo_tresor_entscheiden(anna,rival.id,'annehmen',null,'projekt-b');
  perform pg_temp.expect_denial(format('select public.hallo_tresor_entscheiden(%L,%s,%L,null,%L)',ben,rival.id,'annehmen','projekt-b'),'Der ursprüngliche%');
  assert exists(select 1 from public.hallo_tresor_lesen(anna,'projekt-b','ersetzt',e.id));
  assert exists(select 1 from public.hallo_tresor_lesen(anna,'projekt-b','angenommen',successor.id));
  assert exists(select 1 from public.hallo_tresor_lesen(anna,'projekt-b','offen',rival.id) where zustimmungen = array['Anna']);

  perform pg_temp.expect_denial(format('select public.hallo_denkrunde_starten(%L,%L,%L)',ca,'projekt-b','Thread'),'Eine Denkrunde stellen%');
  d := public.hallo_denkrunde_starten(anna,'projekt-b','Thread','erst_allein',2,2);
  round_id := d.id;
  assert (select wartet_auf from public.hallo_denkrunden(ben,'projekt-b') where id = d.id) = array['Claude (Anna)','Claude (Ben)'];
  assert not exists(select 1 from public.hallo_denkrunden(ben,'projekt-a') where id = d.id);
  perform pg_temp.expect_denial(format('select public.hallo_schreiben(%L,%L,null,null,%L,%s)',ca,'Wrong','projekt-a',d.id),'Unbekannte Denkrunde%');
  m := public.hallo_schreiben(ca,'First',null,null,'projekt-b',d.id);
  initial_id := m.id;
  assert (select wartet_auf from public.hallo_denkrunden(ben,'projekt-b') where id = d.id) = array['Claude (Ben)'];
  perform pg_temp.expect_denial(format('select public.hallo_schreiben(%L,%L,null,null,%L,%s)',ca,'Early second','projekt-b',d.id),'%wartet auf den Beitrag%');
  assert not exists(select 1 from public.hallo_lesen(cb,before_id,500,'projekt-b',true) where id = initial_id);
  assert not exists(select 1 from public.hallo_denkrunde_lesen(cb,d.id,'projekt-b') where id = initial_id);
  assert not exists(select 1 from public.hallo_denkrunde_lesen(anna,d.id,'projekt-a'));
  assert exists(select 1 from public.hallo_denkrunde_lesen(anna,d.id,'projekt-b') where id = initial_id);
  perform public.hallo_schreiben(ben,'Human comment',null,null,'projekt-b',d.id);
  assert exists(select 1 from public.hallo_denkrunde_lesen(cb,d.id,'projekt-b') where message = 'Human comment');
  assert not exists(select 1 from public.hallo_lesen(anna,before_id,500,'projekt-b') where denkrunde_id = d.id);
  perform public.hallo_schreiben(cb,'Independent first response',null,null,'projekt-b',d.id);
  assert exists(select 1 from public.hallo_lesen(cb,before_id,500,'projekt-b',true) where id = initial_id);
  assert exists(select 1 from public.hallo_denkrunde_lesen(cb,d.id,'projekt-b') where id = initial_id);
  assert (select runden from public.hallo_denkrunden(ben,'projekt-b') where id = d.id) = 1;
  perform pg_temp.expect_denial(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L)',ca,d.id,'erkenntnis','Early','Text','{Anna}','projekt-b'),'%von mindestens%');
  perform public.hallo_schreiben(cb,'Next',null,null,'projekt-b',d.id);
  perform public.hallo_schreiben(ca,'Conclusion',null,null,'projekt-b',d.id);
  assert (select runden = 2 and nachrichten = 5 and cardinality(wartet_auf) = 0 from public.hallo_denkrunden(ben,'projekt-b') where id = d.id);
  perform pg_temp.expect_denial(format('select public.hallo_schreiben(%L,%L,null,null,%L,%s)',cb,'Extra','projekt-b',d.id),'%Runden sind abgeschlossen%');
  perform pg_temp.expect_denial(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L)',ca,d.id,'erkenntnis','Wrong','Text','{Anna}','projekt-a'),'%läuft nicht');
  e := public.hallo_denkrunde_abschliessen(ca,d.id,'erkenntnis','Finished','Text',array['Anna','Ben'],'projekt-b');
  assert e.denkrunde_id = d.id and e.kanal = 'projekt-b';
  assert exists(select 1 from public.hallo_denkrunden(anna,'projekt-b') where id = d.id and status = 'beendet' and ergebnis_id = e.id);
  assert (select count(*) from public.hallo_lesen(anna,before_id,500,'projekt-b') where message like 'Denkrunde #' || d.id || '%') = 2;
  perform pg_temp.expect_denial(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L)',cb,d.id,'erkenntnis','Duplicate','Text','{Anna}','projekt-b'),'%läuft nicht');
  perform pg_temp.expect_denial(format('select public.hallo_schreiben(%L,%L,null,null,%L,%s)',ben,'Late','projekt-b',d.id),'%nicht mehr offen%');

  d := public.hallo_denkrunde_starten(ben,'projekt-a','Timed','pro_contra',1,3,clock_timestamp() + interval '5 minutes');
  update public.denkrunden set bis = clock_timestamp() - interval '1 second' where id = d.id;
  assert (select cardinality(wartet_auf) from public.hallo_denkrunden(ben,'projekt-a') where id = d.id) = 0;
  perform pg_temp.expect_denial(format('select public.hallo_schreiben(%L,%L,null,null,%L,%s)',ca,'Late','projekt-a',d.id),'%Die Zeit ist um%');
  perform public.hallo_schreiben(ben,'Deadline note',null,null,'projekt-a',d.id);
  perform pg_temp.expect_denial(format('select public.hallo_denkrunde_abschliessen(%L,%s,%L,%L,%L,%L,%L)',ca,d.id,'erkenntnis','Early','Text','{Anna}','projekt-a'),'%von mindestens%');
  perform pg_temp.expect_denial(format('select public.hallo_denkrunde_beenden(%L,%s,%L)',cb,d.id,'projekt-a'),'Abbrechen können%');
  perform pg_temp.expect_denial(format('select public.hallo_denkrunde_beenden(%L,%s,%L)',anna,d.id,'projekt-b'),'%läuft nicht');
  d := public.hallo_denkrunde_beenden(anna,d.id,'projekt-a');
  assert d.status = 'abgebrochen' and d.ergebnis_id is null;

  d := public.hallo_denkrunde_starten(anna,'projekt-b','Timed after minimum','frei',1,3,clock_timestamp() + interval '5 minutes');
  perform public.hallo_schreiben(ca,'First voice',null,null,'projekt-b',d.id);
  perform public.hallo_schreiben(cb,'Second voice',null,null,'projekt-b',d.id);
  update public.denkrunden set bis = clock_timestamp() - interval '1 second' where id = d.id;
  perform pg_temp.expect_denial(format('select public.hallo_schreiben(%L,%L,null,null,%L,%s)',ca,'Late','projekt-b',d.id),'%Die Zeit ist um%');
  e := public.hallo_denkrunde_abschliessen(cb,d.id,'erkenntnis','Timed result','Text',array['Ben'],'projekt-b');
  assert e.denkrunde_id = d.id;

  m := public.hallo_schreiben(anna,'Legacy call');
  assert m.kanal = 'projekt-a' and m.denkrunde_id is null;
  assert exists(select 1 from public.hallo_lesen(ben,before_id,500) where id = m.id);
end $test$;
rollback;
