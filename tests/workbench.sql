-- Exercise the public RPC boundary with temporary identities and no project data.
begin;
set local plpgsql.check_asserts = on;

create function pg_temp.work_denied(statement text, message text) returns void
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

create function pg_temp.allocate_work(anna text,cp text,ct text,needs_start boolean,needs_push boolean) returns jsonb
language plpgsql as $$
declare
  p jsonb := public.hallo_arbeit_anlegen(anna,'projekt-b','Rückruf','Beide Teile implementieren',
    'Rückrufnummer und Wunschzeit','Genau eine Bestätigung',needs_start,needs_push,gen_random_uuid());
  id bigint := (p->>'id')::bigint;
begin
  p := public.hallo_arbeit_plan(cp,'projekt-b',id,'aufteilen',(p->>'revision')::int,
    '{"bereich":"Ansicht","zielbranch":"work/anna","partnertest":"Doppelklick speichert nur eine Anfrage.","testskript":"test:doppelklick"}');
  p := public.hallo_arbeit_plan(ct,'projekt-b',id,'aufteilen',(p->>'revision')::int,
    '{"bereich":"Speichern","zielbranch":"work/ben","partnertest":"Der Empfang wird erst nach dem Speichern bestätigt.","testskript":"test:bestaetigung"}');
  p := public.hallo_arbeit_plan(cp,'projekt-b',id,'einigen',(p->>'revision')::int);
  return public.hallo_arbeit_plan(ct,'projekt-b',id,'einigen',(p->>'revision')::int);
end $$;

create function pg_temp.test_work(key text,p jsonb,holder uuid,ref jsonb,ok boolean) returns jsonb language plpgsql as $$
declare id bigint := (p->>'id')::bigint; job jsonb := ref||jsonb_build_object('lauf',gen_random_uuid(),'skript','test:bestaetigung');
begin
  p := public.hallo_arbeit_teil(key,'projekt-b',id,'Claude (Anna)','test_starten',(p->'teile'->0->>'revision')::int,holder,job);
  assert p->'teile'->0->>'status'='test_laeuft' and p->'teile'->0->>'test_ok' is null;
  return public.hallo_arbeit_teil(key,'projekt-b',id,'Claude (Anna)','test_melden',(p->'teile'->0->>'revision')::int,holder,
    job||jsonb_build_object('bestanden',ok,'bericht','Skript des Partners ausgeführt.'));
end $$;

do $test$
declare
  anna text := gen_random_uuid()::text;
  ben text := gen_random_uuid()::text;
  cp text := gen_random_uuid()::text;
  ct text := gen_random_uuid()::text;
  plan jsonb;
  plan_id bigint;
  token uuid := gen_random_uuid();
  other_session uuid := gen_random_uuid();
  run uuid := gen_random_uuid();
  sha text := repeat('a',40);
  target jsonb := jsonb_build_object('branch','work/anna','commit',sha);
  part jsonb;
  gate boolean;
  manual boolean;
  done jsonb;
  round_id bigint;
  msg_id bigint;
  refs jsonb;
  handoff jsonb;
  base_revision integer;
  saved_revision integer;
  probe jsonb;
  probe_id bigint;
begin
  insert into public.schluessel(hash,teilnehmer_id,geraet)
    select public.hallo_hash(k.key), t.id, 'workbench-test'
    from (values ('Anna',anna),('Ben',ben),('Claude (Anna)',cp),('Claude (Ben)',ct)) k(name,key)
    join public.teilnehmer t on t.name = k.name;
  plan := public.hallo_arbeit_anlegen(anna,'projekt-b','Rückruf','Rückrufwunsch speichern',
    'Rückrufnummer und Wunschzeit','Genau ein gespeicherter Rückruf',true,true,gen_random_uuid());
  plan_id := (plan->>'id')::bigint;
  assert plan->>'status' = 'aufteilung' and jsonb_array_length(plan->'teile') = 2;
  assert not exists(select 1 from public.hallo_arbeit_liste(ben,'projekt-a') where id=plan_id);
  perform pg_temp.work_denied(format('select public.hallo_arbeit_lesen(%L,%L,%s)',ben,'projekt-a',plan_id),'Kein Arbeitsplan%');
  assert not has_table_privilege('anon','public.arbeitsanteile','SELECT');
  assert not has_table_privilege('authenticated','public.arbeitsleseproben','UPDATE');
  assert not has_function_privilege('anon','public.hallo_arbeit_json(bigint)','EXECUTE');
  perform pg_temp.work_denied(format('select public.hallo_arbeit_lesen(%L,%L,%s)','wrong','projekt-b',plan_id),'Unbekannter Hallosaurus-Schlüssel');

  -- Each independent combination produces its specified start state and push requirement.
  foreach gate in array array[false,true] loop
    foreach manual in array array[false,true] loop
      plan := pg_temp.allocate_work(anna,cp,ct,gate,manual);
      assert (plan->>'pushfreigabe')::boolean = manual;
      assert plan->>'status' = case when gate then 'planfreigabe' else 'aktiv' end;
    end loop;
  end loop;
  plan_id := (plan->>'id')::bigint;
  plan := public.hallo_arbeit_plan(ben,'projekt-b',plan_id,'neu_diskutieren',(plan->>'revision')::int,'{"grund":"Bestätigung klären"}');
  assert plan->>'status'='aufteilung' and plan->'einigungen'='[]'::jsonb and plan->>'rueckmeldung' like 'Ben%Bestätigung%';
  plan := public.hallo_arbeit_plan(cp,'projekt-b',plan_id,'einigen',(plan->>'revision')::int);
  plan := public.hallo_arbeit_plan(ct,'projekt-b',plan_id,'einigen',(plan->>'revision')::int);
  plan := public.hallo_arbeit_plan(anna,'projekt-b',plan_id,'zustimmen',(plan->>'revision')::int);
  assert plan->>'status'='planfreigabe' and plan->'zustimmungen'='["Anna"]'::jsonb;
  plan := public.hallo_arbeit_plan(ben,'projekt-b',plan_id,'zustimmen',(plan->>'revision')::int);
  assert plan->>'status'='aktiv';
  part := plan->'teile'->0;
  assert part->>'claude'='Claude (Anna)' and not (part ? 'sitzung');
  plan := public.hallo_arbeit_teil(cp,'projekt-b',plan_id,'Claude (Anna)','uebernehmen',(part->>'revision')::int,token,target);
  part := plan->'teile'->0;
  perform pg_temp.work_denied(format('select public.hallo_arbeit_teil(%L,%L,%s,%L,%L,%s,%L,%L)',
    cp,'projekt-b',plan_id,'Claude (Anna)','uebernehmen',part->>'revision',other_session,target),'Eine andere Sitzung%');
  perform pg_temp.work_denied(format('select public.hallo_arbeit_teil(%L,%L,%s,%L,%L,%s,%L,%L)',
    cp,'projekt-b',plan_id,'Claude (Anna)','push_starten',part->>'revision',token,target||jsonb_build_object('lauf',run)),'Vor dem Push%');
  plan := pg_temp.test_work(cp,plan,token,target,false);
  assert plan->'teile'->0->>'status'='test_fehler';
  plan := pg_temp.test_work(cp,plan,token,target,true);
  part := plan->'teile'->0;
  assert part->>'status'='pushfreigabe';
  perform pg_temp.work_denied(format('select public.hallo_arbeit_teil(%L,%L,%s,%L,%L,%s,null,%L)',
    ben,'projekt-b',plan_id,'Claude (Anna)','push_freigeben',part->>'revision',target),'Den Push gibt%');
  perform pg_temp.work_denied(format('select public.hallo_arbeit_teil(%L,%L,%s,%L,%L,%s,null,%L)',
    anna,'projekt-b',plan_id,'Claude (Anna)','push_freigeben',part->>'revision',target||jsonb_build_object('commit',repeat('b',40))),'Dieser geprüfte Commit%');
  plan := public.hallo_arbeit_teil(anna,'projekt-b',plan_id,'Claude (Anna)','push_freigeben',(part->>'revision')::int,null,target);
  plan := public.hallo_arbeit_teil(cp,'projekt-b',plan_id,'Claude (Anna)','push_starten',(plan->'teile'->0->>'revision')::int,token,
    target||jsonb_build_object('lauf',run));
  part := plan->'teile'->0;
  assert part->>'status'='push_laeuft' and part->>'freigegeben_sha' is null;
  -- A stop on a stale screen wins over work. An in-flight operation can report its actual outcome.
  plan := public.hallo_arbeit_plan(anna,'projekt-b',plan_id,'stoppen',1);
  assert plan->>'status'='stopp_angefordert';
  perform pg_temp.work_denied(format('select public.hallo_arbeit_teil(%L,%L,%s,%L,%L,%s,%L,%L)',
    cp,'projekt-b',plan_id,'Claude (Anna)','push_starten',part->>'revision',token,target||jsonb_build_object('lauf',run)),'Der Plan ist nicht aktiv%');
  perform pg_temp.work_denied(format('select public.hallo_arbeit_teil(%L,%L,%s,%L,%L,%s,%L)',
    cp,'projekt-b',plan_id,'Claude (Anna)','stopp_quittieren',part->>'revision',token),'Ein Push läuft%');
  done := target||jsonb_build_object('lauf',run,'erfolg',true,'bericht','Remote hat den Commit bestätigt.');
  plan := public.hallo_arbeit_teil(cp,'projekt-b',plan_id,'Claude (Anna)','push_melden',(part->>'revision')::int,token,done);
  assert plan->'teile'->0->>'push_ok'='true';
  assert public.hallo_arbeit_teil(cp,'projekt-b',plan_id,'Claude (Anna)','push_melden',(part->>'revision')::int,token,done)
    ->'teile'->0->>'revision' = plan->'teile'->0->>'revision';
  plan := public.hallo_arbeit_teil(cp,'projekt-b',plan_id,'Claude (Anna)','stopp_quittieren',(plan->'teile'->0->>'revision')::int,token);
  assert plan->>'status'='stopp_angefordert';
  plan := public.hallo_arbeit_teil(ct,'projekt-b',plan_id,'Claude (Ben)','stopp_quittieren',(plan->'teile'->1->>'revision')::int,other_session);
  assert plan->>'status'='gestoppt';

  -- Simulate a vanished worker with an unreported push. Recovery checks the
  -- actual remote state, fences the abandoned lease and consumes any old test.
  plan := pg_temp.allocate_work(anna,cp,ct,false,false);
  plan_id := (plan->>'id')::bigint;
  plan := public.hallo_arbeit_teil(cp,'projekt-b',plan_id,'Claude (Anna)','uebernehmen',(plan->'teile'->0->>'revision')::int,token,target);
  plan := pg_temp.test_work(cp,plan,token,target,true);
  plan := public.hallo_arbeit_teil(cp,'projekt-b',plan_id,'Claude (Anna)','push_starten',(plan->'teile'->0->>'revision')::int,token,
    target||jsonb_build_object('lauf',run));
  update public.arbeitsanteile set zuletzt_aktiv=clock_timestamp()-interval '91 seconds' where arbeitsanteile.plan_id=(plan->>'id')::bigint and claude='Claude (Anna)';
  perform pg_temp.work_denied(format('select public.hallo_arbeit_teil(%L,%L,%s,%L,%L,%s,%L,%L)',cp,'projekt-b',plan_id,'Claude (Anna)',
    'uebernehmen',plan->'teile'->0->>'revision',other_session,target),'Vor der Ablösung%');
  plan := public.hallo_arbeit_teil(cp,'projekt-b',plan_id,'Claude (Anna)','uebernehmen',(plan->'teile'->0->>'revision')::int,other_session,
    target||'{"remote_enthaelt_commit":false,"remote_sha":"fehlt"}'::jsonb);
  assert plan->'teile'->0->>'status'='push_fehler' and plan->'teile'->0->>'test_ok' is null;
  perform pg_temp.work_denied(format('select public.hallo_arbeit_teil(%L,%L,%s,%L,%L,%s,%L,%L)',cp,'projekt-b',plan_id,'Claude (Anna)',
    'push_melden',plan->'teile'->0->>'revision',token,done),'Dieser Arbeitsanteil ist nicht von dieser Sitzung%');

  -- Independent contributions become eligible for shared handoffs only after both first posts.
  round_id := (public.hallo_denkrunde_starten(anna,'projekt-b','First notes','erst_allein')).id;
  msg_id := (public.hallo_schreiben(cp,'Nur der eigene erste Befund',null,null,'projekt-b',round_id)).id;
  refs := jsonb_build_array(jsonb_build_object('kind','message','id',msg_id));
  assert not exists(select 1 from public.hallo_arbeit_belege(anna,'projekt-b','message','eigene erste') where id=msg_id);
  perform pg_temp.work_denied(format('select public.hallo_uebergabe_speichern(%L,%L,0,%L,%L,%L,%L,%L)',
    anna,'projekt-b','Stand',refs,'Frage','Weiter','Ben'),'Der Beleg ist%');
  perform public.hallo_schreiben(ct,'Zweiter unabhängiger Befund',null,null,'projekt-b',round_id);
  assert exists(select 1 from public.hallo_arbeit_belege(anna,'projekt-b','message','eigene erste') where id=msg_id);
  perform pg_temp.work_denied(format('select public.hallo_uebergabe_speichern(%L,%L,0,%L,%L,%L,%L,%L)',
    anna,'projekt-a','Stand',refs,'Frage','Weiter','Ben'),'Der Beleg ist%');
  base_revision := coalesce((public.hallo_uebergabe_lesen(anna,'projekt-b')->>'revision')::int,0);
  handoff := public.hallo_uebergabe_speichern(cp,'projekt-b',base_revision,'Fassung eins',refs,'Rufnummer fehlt','Rückruffall prüfen','Ben');
  saved_revision := (handoff->>'revision')::int;
  assert saved_revision=base_revision+1;
  perform pg_temp.work_denied(format('select public.hallo_uebergabe_speichern(%L,%L,%s,%L,%L,%L,%L,%L)',
    ben,'projekt-b',base_revision,'Alter Zwischenstand',refs,'Offen','Weiter','Anna'),'Die Übergabe hat einen neueren Stand%');
  assert public.hallo_uebergabe_lesen(cp,'projekt-b')->>'stand'='Fassung eins';
  probe := public.hallo_leseprobe_starten(anna,'projekt-b',saved_revision,'Claude (Ben)','Gesprächsnotiz Zeile 3',gen_random_uuid());
  probe_id := (probe->>'id')::bigint;
  assert probe->>'erwartet'='Gesprächsnotiz Zeile 3';
  perform public.hallo_uebergabe_speichern(ct,'projekt-b',saved_revision,'Neuer Stand','[]','Frage geklärt','Probe wiederholen','Anna');
  probe := public.hallo_leseprobe_lesen(ct,'projekt-b',probe_id);
  assert probe->>'erwartet' is null and probe->'uebergabe'->>'stand'='Fassung eins';
  assert probe->'quellen'->0->>'text'='Nur der eigene erste Befund';
  assert not exists(select 1 from public.hallo_leseproben(ben,'projekt-b') where id=probe_id);
  perform pg_temp.work_denied(format('select public.hallo_leseprobe_lesen(%L,%L,%s)',ct,'projekt-a',probe_id),'Keine Leseprobe%');
  perform pg_temp.work_denied(format('select public.hallo_leseprobe_antworten(%L,%L,%s,%L,%L)',anna,'projekt-b',probe_id,'Text','Frage'),'Diese Leseprobe%');
  probe := public.hallo_leseprobe_antworten(ct,'projekt-b',probe_id,'Notiz ab Zeile 3','Unter welcher Nummer?');
  assert probe->>'erwartet'='Gesprächsnotiz Zeile 3' and probe->>'einstieg'='Notiz ab Zeile 3';
  perform pg_temp.work_denied(format('select public.hallo_leseprobe_antworten(%L,%L,%s,%L,%L)',ct,'projekt-b',probe_id,'Jetzt geraten','Frage'),'Die Antwort dieser Leseprobe%');
end $test$;
rollback;
