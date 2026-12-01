-- Fresh-install regression. Run on an empty, disposable clone of datenbank.sql.
begin;
set local plpgsql.check_asserts = on;
do $test$
declare
  anna text := gen_random_uuid()::text;
  ben text := gen_random_uuid()::text;
  cp text := gen_random_uuid()::text;
  ct text := gen_random_uuid()::text;
  d public.denkrunden;
  postponed boolean := false;
begin
  assert not exists(select 1 from public.teilnehmer), 'Fresh-install test needs an empty participant table';
  insert into public.teilnehmer (name,art) values ('Anna','mensch'),('Ben','mensch');
  insert into public.schluessel(hash,teilnehmer_id,geraet)
    select public.hallo_hash(case name when 'Anna' then anna else ben end), id, 'rollback-test' from public.teilnehmer;
  perform public.hallo_claude_anmelden(anna,cp);
  d := public.hallo_denkrunde_starten(anna,'projekt-b','First round','frei',1,1);
  perform public.hallo_schreiben(cp,'First voice',null,null,'projekt-b',d.id);
  assert (select runden = 0 and wartet_auf = array['Claude (Ben)'] from public.hallo_denkrunden(anna,'projekt-b') where id = d.id);
  begin
    perform public.hallo_denkrunde_abschliessen(cp,d.id,'erkenntnis','Too early','Text',array['Anna'],'projekt-b');
  exception when others then
    if sqlerrm not like '%von mindestens%' then raise; end if;
    postponed := true;
  end;
  assert postponed;
  perform public.hallo_claude_anmelden(ben,ct);
  perform public.hallo_schreiben(ct,'Second voice',null,null,'projekt-b',d.id);
  assert (select runden = 1 and cardinality(wartet_auf) = 0 from public.hallo_denkrunden(anna,'projekt-b') where id = d.id);
  perform public.hallo_denkrunde_abschliessen(cp,d.id,'erkenntnis','Two voices','Text',array['Anna'],'projekt-b');
end $test$;
rollback;
