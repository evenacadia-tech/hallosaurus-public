-- tests/gespraeche.sql: Anrufe, „Nur wir“, Codex und Mitschrift an der RPC-Grenze.
-- Vorübergehende Schlüssel für die vorhandenen Teilnehmer, alles läuft in einer Transaktion mit Rollback.
begin;
set local plpgsql.check_asserts = on;

create function pg_temp.call_denied(statement text, message text) returns void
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

-- Mensch und Codex schreiben mit Sprechzeit. Fehlt sie im Test, gilt „jetzt“.
create function pg_temp.beitrag(k text, kanal text, gid bigint, typ text, txt text, bezug bigint default null,
  blk uuid default null, zeit timestamptz default null, vorgang uuid default null) returns jsonb
language sql as $$ select public.hallo_gespraech_beitrag(k, kanal, gid, typ, txt, bezug, blk, coalesce(zeit, clock_timestamp()), vorgang) $$;

-- Lässt für ein Gespräch Zeit vergehen: Beginn, „Nur wir“ und Abschnitte rücken zurück, Lebenszeichen bleiben.
create function pg_temp.zurueck(gid bigint, s int) returns void
language sql as $$
  update public.gespraeche set angerufen_am = angerufen_am - make_interval(secs => s),
    angenommen_am = angenommen_am - make_interval(secs => s), nur_wir_am = nur_wir_am - make_interval(secs => s),
    bloecke = coalesce((select jsonb_agg(x || jsonb_build_object(
      'von_am', (x->>'von_am')::timestamptz - make_interval(secs => s),
      'bis_am', (x->>'bis_am')::timestamptz - make_interval(secs => s)) order by o)
      from jsonb_array_elements(bloecke) with ordinality e(x, o)), '[]'::jsonb)
  where id = gid
$$;

-- Realtime gibt es in PGlite nicht. Ein Ersatz hält fest, was die Klingel senden würde.
create schema if not exists realtime;
create table realtime.gesendet (lfd bigint generated always as identity, payload jsonb, event text, topic text, private boolean);
create function realtime.send(payload jsonb, event text, topic text, private boolean) returns void
language sql as $$ insert into realtime.gesendet(payload, event, topic, private) values (payload, event, topic, private) $$;

do $test$
declare
  anna text := gen_random_uuid()::text;
  ben text := gen_random_uuid()::text;
  cp text := gen_random_uuid()::text;
  ct text := gen_random_uuid()::text;
  gast text := gen_random_uuid()::text;
  g jsonb;
  g2 jsonb;
  nr bigint;
  vorgang uuid := gen_random_uuid();
  b jsonb;
  claude_beitrag bigint;
  anna_satz bigint;
  block uuid;
  alter_block uuid;
  satz uuid := gen_random_uuid();
  faden jsonb;
  von_am timestamptz;
  bis_am timestamptz;
  vorher bigint;
  ben_vorgang uuid := gen_random_uuid();
  anna_zweit uuid := gen_random_uuid();
begin
  insert into public.schluessel(hash,teilnehmer_id,geraet)
    select public.hallo_hash(k.key), t.id, 'gespraeche-test'
    from (values ('Anna',anna),('Ben',ben),('Claude (Anna)',cp),('Claude (Ben)',ct)) k(name,key)
    join public.teilnehmer t on t.name = k.name;

  -- Rechte: Tabellen und Helfer sind gesperrt, nur die RPCs sind freigegeben.
  assert not has_table_privilege('anon','public.gespraeche','SELECT');
  assert not has_table_privilege('authenticated','public.gespraech_beitraege','INSERT');
  assert not has_function_privilege('anon','public.hallo_gespraech_aufraeumen(bigint)','EXECUTE');
  assert not has_function_privilege('anon','public.hallo_gespraech_holen(public.teilnehmer,text,bigint,boolean)','EXECUTE');
  assert not has_function_privilege('anon','public.hallo_gespraech_json(public.gespraeche,text)','EXECUTE');
  assert has_function_privilege('anon','public.hallo_gespraech_anrufen(text,text,uuid,text,boolean)','EXECUTE');
  assert has_function_privilege('anon','public.hallo_gespraech_beitrag(text,text,bigint,text,text,bigint,uuid,timestamptz,uuid)','EXECUTE');
  -- Auch die neue Tabelle und die neuen Helfer sind gesperrt.
  assert not has_table_privilege('anon','public.gespraech_vorgaenge','SELECT');
  assert not has_table_privilege('authenticated','public.gespraech_vorgaenge','INSERT');
  assert not has_function_privilege('anon','public.hallo_gespraech_kanal(public.teilnehmer,text)','EXECUTE');
  assert not has_function_privilege('anon','public.hallo_gespraech_block(uuid,text,timestamptz,timestamptz,text,boolean)','EXECUTE');
  assert not has_function_privilege('anon','public.hallo_gespraech_zuletzt(jsonb,timestamptz)','EXECUTE');
  assert not has_function_privilege('anon','public.hallo_gespraech_aeltestes(jsonb,text,text,timestamptz)','EXECUTE');
  assert not has_function_privilege('anon','public.hallo_gespraech_still_ende(public.gespraeche)','EXECUTE');
  assert not has_function_privilege('authenticated','public.hallo_gespraech_mensch(text)','EXECUTE');

  -- Fremder Schlüssel, Claude als Anrufer, fehlender Kanal, Anruf an sich selbst.
  perform pg_temp.call_denied(format('select public.hallo_gespraech_anrufen(%L,%L,%L)','falsch','projekt-b',gen_random_uuid()),'Unbekannter Hallosaurus-Schlüssel');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_anrufen(%L,%L,%L)',cp,'projekt-b',gen_random_uuid()),'Das tun nur die beiden Menschen%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_anrufen(%L,null,%L)',anna,gen_random_uuid()),'Bitte den Kanal%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_anrufen(%L,%L,%L,%L)',anna,'projekt-b',gen_random_uuid(),'Anna'),'Unbekannter Gesprächspartner%');

  -- Anrufen: ohne Angabe ruft Anna den einzigen anderen Menschen an. Derselbe Vorgang liefert dasselbe Gespräch.
  vorher := (select coalesce(max(lfd),0) from realtime.gesendet);
  g := public.hallo_gespraech_anrufen(anna,'projekt-b',vorgang);
  nr := (g->>'id')::bigint;
  assert g->>'status'='klingelt' and g->>'anrufer'='Anna' and g->>'angerufener'='Ben' and g->>'kanal'='projekt-b';
  -- Das Gespräch trägt die Vorgangsnummer, mit der es angelegt wurde, bei beiden Menschen.
  assert g->>'raum' like 'hallosaurus-projekt-b-%' and (g->>'vorgang')::uuid = vorgang;
  assert (public.hallo_gespraech_aktuell(anna)->>'vorgang')::uuid = vorgang;
  assert (public.hallo_gespraech_aktuell(ben)->>'vorgang')::uuid = vorgang;
  assert (public.hallo_gespraech_anrufen(anna,'projekt-b',vorgang)->>'id')::bigint = nr;
  -- Die Klingel sendet nur Nummern, keinen Kanal und keine Aktion.
  assert (select payload from realtime.gesendet where lfd > vorher order by lfd limit 1)
    = jsonb_build_object('tabelle','gespraeche','id',nr,'gespraech_id',nr);
  assert (select bool_and(topic='hallosaurus-anruf' and event='neu' and not private) from realtime.gesendet
    where lfd > vorher and payload ? 'gespraech_id');

  -- Glare: Ben ruft gleichzeitig an und bekommt das klingelnde Gespräch zurück.
  g2 := public.hallo_gespraech_anrufen(ben,'projekt-a',ben_vorgang);
  assert (g2->>'id')::bigint = nr and (g2->>'bestehend')::boolean and g2->>'anrufer'='Anna';
  -- Geht Bens Antwort verloren, meldet auch seine Wiederholung das bestehende Gespräch.
  assert (public.hallo_gespraech_anrufen(ben,'projekt-a',ben_vorgang)->>'bestehend')::boolean;
  assert not (public.hallo_gespraech_anrufen(anna,'projekt-b',vorgang) ? 'bestehend');
  -- Ein zweites Fenster des Anrufers hängt sich an. Geht seine Antwort verloren, meldet auch
  -- seine Wiederholung das bestehende Gespräch, sonst hielte es Annas Anruf für seinen eigenen.
  g2 := public.hallo_gespraech_anrufen(anna,'projekt-b',anna_zweit);
  assert (g2->>'bestehend')::boolean and (g2->>'id')::bigint = nr and (g2->>'vorgang')::uuid = vorgang;
  g2 := public.hallo_gespraech_anrufen(anna,'projekt-b',anna_zweit);
  assert (g2->>'bestehend')::boolean and (g2->>'id')::bigint = nr;
  -- Die angerufene Seite kennt Annas Nummer. Nutzt sie sie selbst (auch wiederholt), bleibt es
  -- ein bestehendes Gespräch: Nur Anrufer und Nummer zusammen heißen „selbst angelegt“.
  assert (public.hallo_gespraech_anrufen(ben,'projekt-b',vorgang)->>'bestehend')::boolean;
  assert (public.hallo_gespraech_anrufen(ben,'projekt-b',vorgang)->>'bestehend')::boolean;
  assert not (public.hallo_gespraech_anrufen(anna,'projekt-b',vorgang) ? 'bestehend');
  assert (select count(*) from public.gespraeche where status in ('klingelt','laeuft')) = 1;
  perform pg_temp.call_denied('insert into public.gespraeche(kanal,anrufer,angerufener,raum) values (''projekt-b'',''Ben'',''Anna'',''zweiter'')','%gespraeche_ein_offenes%');

  -- Menschen finden das Gespräch aus jedem Kanal, auch mit leerem Kanal.
  -- Claudes nur im eigenen Kanal und nie ohne Kanal.
  assert (public.hallo_gespraech_aktuell(ben)->>'id')::bigint = nr;
  assert (public.hallo_gespraech_aktuell(ben,'')->>'id')::bigint = nr;
  assert (public.hallo_gespraech_aktuell(cp,'projekt-b')->>'id')::bigint = nr;
  assert public.hallo_gespraech_aktuell(cp,'projekt-a') is null;
  perform pg_temp.call_denied(format('select public.hallo_gespraech_aktuell(%L)',ct),'Ein Claude erreicht Gespräche nur%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_liste(%L,null)',ct),'Ein Claude erreicht Gespräche nur%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_lesen(%L,null,%s)',cp,nr),'Ein Claude erreicht Gespräche nur%');
  -- Claudes sehen weder Raum noch Lebenszeichen.
  g2 := public.hallo_gespraech_aktuell(cp,'projekt-b');
  assert not (g2 ? 'raum' or g2 ? 'lebenszeichen' or g2 ? 'freigaben' or g2 ? 'gesperrt' or g2 ? 'nur_wir_block' or g2 ? 'nur_wir_von' or g2 ? 'vorgang');

  -- Der Angerufene bekommt den Zugang zum Raum erst nach dem Annehmen, der Anrufer schon beim Klingeln.
  assert public.hallo_gespraech_zugang(anna,'projekt-b',nr)->>'name' = 'Anna';
  perform pg_temp.call_denied(format('select public.hallo_gespraech_zugang(%L,%L,%s)',ben,'projekt-b',nr),'Erst annehmen, dann beitreten%');

  -- Annehmen kann nur Ben, aus jedem Kanal.
  perform pg_temp.call_denied(format('select public.hallo_gespraech_annehmen(%L,%L,%s)',anna,'projekt-b',nr),'Annehmen kann nur%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_annehmen(%L,%L,%s)',ct,'projekt-b',nr),'Das tun nur die beiden Menschen%');
  g := public.hallo_gespraech_annehmen(ben,'',nr,true);
  assert g->>'status'='laeuft' and g->'codex' = '["Ben"]'::jsonb and g->'lebenszeichen' ? 'Anna' and g->'lebenszeichen' ? 'Ben';
  assert (public.hallo_gespraech_annehmen(ben,'projekt-b',nr)->>'status')='laeuft';
  assert exists(select 1 from public.chat_messages where kanal='projekt-b' and user_name='Anna'
    and message = format('Gespräch #%s begonnen · Anna und Ben', nr));

  -- Zugang für das LiveKit-Token: nur die beiden Menschen, nur solange das Gespräch offen ist.
  b := public.hallo_gespraech_zugang(ben,null,nr);
  assert b->>'raum' = g->>'raum' and b->>'name'='Ben';
  perform pg_temp.call_denied(format('select public.hallo_gespraech_zugang(%L,%L,%s)',ct,'projekt-b',nr),'Das tun nur die beiden Menschen%');

  -- Lebenszeichen allein klingeln nicht.
  vorher := (select coalesce(max(lfd),0) from realtime.gesendet);
  perform public.hallo_gespraech_lebenszeichen(anna,'projekt-b',nr);
  assert not exists(select 1 from realtime.gesendet where lfd > vorher and topic='hallosaurus-anruf');

  -- Beiträge: Wer spricht, folgt aus Schlüssel und Typ.
  b := pg_temp.beitrag(anna,'projekt-b',nr,'gesprochen','Wie weit ist die Küche?',null,null,null,satz);
  anna_satz := (b->>'id')::bigint;
  assert b->>'sprecher'='Anna' and b->>'art'='mensch' and not b ? 'vorgang';
  assert (pg_temp.beitrag(anna,'projekt-b',nr,'gesprochen','Doppelt gesendet',null,null,null,satz)->>'id')::bigint = anna_satz;
  -- Derselbe Vorgang gehört jedem Schreiber getrennt. Ein Claude kommt mit fremdem Vorgang nicht an Annas Satz.
  b := pg_temp.beitrag(ben,'projekt-b',nr,'gesprochen','Gleiche Nummer, anderer Mensch',null,null,null,satz);
  assert (b->>'id')::bigint <> anna_satz and b->>'sprecher'='Ben';
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,null,null,%L)',cp,'projekt-b',nr,'gesprochen','Ich bin Anna',satz),'Gesprochenes schreibt nur%');
  b := pg_temp.beitrag(ct,'projekt-b',nr,'beitrag','Die Küche ist fertig, offen ist der Garten.');
  claude_beitrag := (b->>'id')::bigint;
  assert b->>'sprecher'='Claude (Ben)' and b->>'art'='claude';
  -- Ein Claude liest und schreibt nur im Kanal seines Konnektors und nie als Mensch.
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',ct,'projekt-a',nr,'beitrag','Falscher Kanal'),'Kein Gespräch%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',cp,'projekt-b',nr,'gesprochen','Ich bin Anna'),'Gesprochenes schreibt nur%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',cp,'projekt-b',nr,'eigen','Ich bin Codex'),'Codex schreibt nur über%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'beitrag','Ich bin Claude'),'Beiträge schreiben nur%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,null,%L)',anna,'projekt-b',nr,'Ohne Typ'),'Unbekannter Beitragstyp%');
  -- Annas Codex ist nicht zugeschaltet: Anna kann nicht als Codex schreiben, auch nicht als Bens Codex.
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'eigen','Ich rede mit'),'Dein Codex ist%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,%s)',anna,'projekt-b',nr,'wiedergabe','Bens Claude sagt',claude_beitrag),'Dein Codex ist%');
  -- Der Codex-Schalter braucht an oder aus.
  perform pg_temp.call_denied(format('select public.hallo_gespraech_codex(%L,%L,%s,null)',anna,'projekt-b',nr),'Bitte angeben, ob dein Codex%');
  g := public.hallo_gespraech_codex(anna,'projekt-b',nr,true);
  assert g->'codex' = '["Ben","Anna"]'::jsonb;
  b := pg_temp.beitrag(anna,'projekt-b',nr,'wiedergabe','Bens Claude sagt: Die Küche ist fertig.',claude_beitrag);
  assert b->>'sprecher'='Codex (Anna)' and b->>'art'='codex' and (b->>'bezug_id')::bigint = claude_beitrag;
  -- Jeder Claude-Beitrag wird höchstens einmal vorgetragen.
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,%s)',ben,'projekt-b',nr,'wiedergabe','Noch einmal',claude_beitrag),'Dieser Claude-Beitrag wurde schon vorgetragen%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,%s)',anna,'projekt-b',nr,'wiedergabe','Anna sagte',anna_satz),'Eine Wiedergabe braucht%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'wiedergabe','Ohne Bezug'),'Eine Wiedergabe braucht%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,%s)',ben,'projekt-b',nr,'eigen','Mit Bezug',claude_beitrag),'Nur eine Wiedergabe%');
  b := pg_temp.beitrag(ben,'projekt-b',nr,'eigen','Soll ich den Stand zusammenfassen?',null,null,null,vorgang);
  -- Die eigene Wiederholung gilt auch, wenn der Codex inzwischen aus ist. Neues lehnt der Server ab.
  perform public.hallo_gespraech_codex(ben,'projekt-b',nr,false);
  assert pg_temp.beitrag(ben,'projekt-b',nr,'eigen','Soll ich den Stand zusammenfassen?',null,null,null,vorgang)->>'id' = b->>'id';
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',ben,'projekt-b',nr,'eigen','Neu ohne Codex'),'Dein Codex ist%');
  perform public.hallo_gespraech_codex(ben,'projekt-b',nr,true);
  assert b->>'sprecher'='Codex (Ben)';
  -- Dieselbe Vorgangsnummer für einen anderen Typ ist ein Fehler, keine stille Wiederholung.
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,null,null,%L)',ben,'projekt-b',nr,'gesprochen','Anderer Typ',vorgang),'Diese Vorgangsnummer gehört%');
  -- Der Test bezieht sich auf dieses Gespräch (gespraech_id = nr).
  assert not exists(select 1 from public.gespraech_beitraege where gespraech_id = nr and art='codex'
    and sprecher <> 'Codex (' || geschrieben_von || ')');
  assert (select count(*) from public.gespraech_beitraege where gespraech_id = nr and art='codex') = 2;
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',ben,'projekt-b',nr,'gesprochen','   '),'Leerer Abschnitt%');
  -- Mensch und Codex brauchen eine Sprechzeit, und sie muss zum Gespräch passen.
  perform pg_temp.call_denied(format('select public.hallo_gespraech_beitrag(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'gesprochen','Ohne Zeit'),'Ohne Sprechzeit bleibt der Satz lokal%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,null,%L)',anna,'projekt-b',nr,'gesprochen','Aus der Zukunft',clock_timestamp() + interval '1 hour'),'Die Sprechzeit passt nicht zum Gespräch%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',ben,'projekt-b',nr,'gesprochen',repeat('a',8001)),'Ein Abschnitt hat höchstens 8.000 Zeichen%');

  -- „Nur wir“: einer startet, beide geben frei. Vorher bleibt Gesprochenes lokal, Claudes dürfen weiter schreiben.
  g := public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'starten',gen_random_uuid());
  block := (g->>'nur_wir_block')::uuid;
  assert g->>'modus'='nur_wir' and g->>'nur_wir_von'='Anna' and g->>'nur_wir_am' is not null and g->'gesperrt'='[]'::jsonb;
  assert (public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'starten',gen_random_uuid())->>'nur_wir_block')::uuid = block;
  -- Privat erst, wenn beide Apps ihre Wege gesperrt haben. Eine Bestätigung reicht nicht, eine Wiederholung ändert nichts.
  g := public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'gesperrt',block);
  assert g->'gesperrt'='["Anna"]'::jsonb;
  assert public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'gesperrt',block)->'gesperrt'='["Anna"]'::jsonb;
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,%L,%L)',ben,'projekt-b',nr,'gesperrt',gen_random_uuid()),'Dieser Abschnitt ist nicht mehr offen%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,%L)',ben,'projekt-b',nr,'gesperrt'),'Bitte die Kennung des Abschnitts%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,%L)',ben,'projekt-b',nr,'starten'),'Bitte die Kennung des Abschnitts%');
  g := public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'gesperrt',block);
  assert g->'gesperrt'='["Anna","Ben"]'::jsonb;
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',ben,'projekt-b',nr,'gesprochen','Unter uns'),'Nur wir läuft%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'eigen','Codex hört nichts'),'Nur wir läuft%');
  -- Ein Satz, der vor dem Start gesprochen wurde und spät ankommt, gehört noch in den Faden.
  b := pg_temp.beitrag(ben,'projekt-b',nr,'gesprochen','Kurz davor gesagt.',null,null,(g->>'nur_wir_am')::timestamptz - interval '3 seconds');
  assert b->>'block' is null;
  perform pg_temp.beitrag(cp,'projekt-b',nr,'beitrag','Spätere Antwort auf die Küche.');
  -- Ohne Aktion gibt es keine Freigabe.
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,null,%L)',ben,'projekt-b',nr,block),'Unbekannte Aktion%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'freigeben',gen_random_uuid()),'Dieser Abschnitt ist nicht mehr offen%');
  g := public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'freigeben',block);
  assert g->>'modus'='nur_wir' and g->'freigaben'='["Anna"]'::jsonb;
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,null,%L)',ben,'projekt-b',nr,block),'Unbekannte Aktion%');
  assert (select modus from public.gespraeche where gespraeche.id = nr) = 'nur_wir';
  -- Ein Claude sieht die laufende Abstimmung nicht.
  g2 := public.hallo_gespraech_lesen(ct,'projekt-b',nr)->'gespraech';
  assert g2->>'modus'='nur_wir' and not (g2 ? 'freigaben' or g2 ? 'gesperrt' or g2 ? 'nur_wir_block');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,%L)',ben,'projekt-b',nr,'gesprochen','Unter uns',block),'Dieser „Nur wir“-Abschnitt ist nicht freigegeben%');
  g := public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'freigeben',block);
  assert g->>'modus'='offen' and g->'freigaben'='[]'::jsonb and g->'gesperrt'='[]'::jsonb and g->>'nur_wir_block' is null and g->>'nur_wir_am' is null;
  assert g->'bloecke'->0->>'block' = block::text and g->'bloecke'->0->>'status'='freigegeben' and g->'bloecke'->0->>'von'='Anna';
  assert (g->'bloecke'->0->>'von_am')::timestamptz <= (g->'bloecke'->0->>'bis_am')::timestamptz;
  assert (public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'freigeben',block)->>'modus')='offen';
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,%L,%L)',ben,'projekt-b',nr,'gesperrt',block),'Dieser Abschnitt ist nicht mehr offen%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,%L,%L)',ben,'projekt-b',nr,'gesprochen','Zu früh',block,clock_timestamp() - interval '20 seconds'),'Die Sprechzeit passt nicht zu diesem%');
  b := pg_temp.beitrag(ben,'projekt-b',nr,'gesprochen','Unter uns: der Garten wird knapp.',null,block,(g->'bloecke'->0->>'von_am')::timestamptz);
  -- Ein wiederholter Start des abgeschlossenen Abschnitts öffnet keinen neuen.
  assert public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'starten',block)->>'modus' = 'offen';
  assert (b->>'block')::uuid = block and (b->>'gesprochen_am')::timestamptz >= (g->'bloecke'->0->>'von_am')::timestamptz;
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,%L)',ben,'projekt-b',nr,'eigen','Im Block',block),'Ein „Nur wir“-Abschnitt enthält nur%');

  -- Verwerfen reicht einer. Den verworfenen Abschnitt nimmt der Server nicht mehr an.
  -- Ein neuer Abschnitt beginnt ohne Sperrbestätigungen, der alte Block sperrt nichts mehr.
  g := public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'starten',gen_random_uuid());
  alter_block := (g->>'nur_wir_block')::uuid;
  assert alter_block <> block and g->'gesperrt'='[]'::jsonb;
  -- Freigeben geht erst nach beiden Sperrquittungen.
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'freigeben',alter_block),'Freigeben geht erst%');
  perform public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'gesperrt',alter_block);
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,%L,%L)',ben,'projekt-b',nr,'freigeben',alter_block),'Freigeben geht erst%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_nur_wir(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'gesperrt',block),'Dieser Abschnitt ist nicht mehr offen%');
  g := public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'verwerfen',alter_block);
  assert g->>'modus'='offen' and g->'bloecke'->1->>'status'='verworfen' and g->'bloecke'->1->>'von'='Ben';
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,%L)',anna,'projekt-b',nr,'gesprochen','Verworfen',alter_block),'Dieser „Nur wir“-Abschnitt ist nicht freigegeben%');
  -- Ein ungekennzeichneter Satz aus der verworfenen Zeit kommt nicht in den Faden, ein späterer schon.
  von_am := (g->'bloecke'->1->>'von_am')::timestamptz;
  bis_am := (g->'bloecke'->1->>'bis_am')::timestamptz;
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,null,%L)',anna,'projekt-b',nr,'gesprochen','Privat, spät angekommen',von_am + (bis_am - von_am) / 2),'Dieser Abschnitt fällt in einen „Nur wir“-Abschnitt%');
  -- Auch ein Satz kurz nach dem Abschnitt liegt noch im Schutzrand. Zehn Sekunden später ist er offen.
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'gesprochen','Gleich danach'),'Dieser Abschnitt fällt in einen „Nur wir“-Abschnitt%');
  perform pg_temp.zurueck(nr, 10);
  perform pg_temp.beitrag(anna,'projekt-b',nr,'gesprochen','Wieder offen.');
  -- Ein Claude sieht den verworfenen Abschnitt nicht, ein Mensch schon.
  assert jsonb_array_length(public.hallo_gespraech_lesen(cp,'projekt-b',nr)->'gespraech'->'bloecke') = 1;
  assert jsonb_array_length(public.hallo_gespraech_lesen(anna,'projekt-b',nr)->'gespraech'->'bloecke') = 2;

  -- Lesen: beide Menschen und ihre Claudes, im Faden älteste zuerst.
  faden := public.hallo_gespraech_lesen(cp,'projekt-b',nr);
  assert jsonb_array_length(faden->'beitraege') = 9 and faden->'beitraege'->0->>'inhalt'='Wie weit ist die Küche?';
  assert not (faden->'beitraege'->0 ? 'vorgang');
  assert jsonb_array_length(public.hallo_gespraech_lesen(ben,'',nr,claude_beitrag)->'beitraege') = 6;
  perform pg_temp.call_denied(format('select public.hallo_gespraech_lesen(%L,%L,%s)',cp,'projekt-a',nr),'Kein Gespräch%');

  -- Auflegen während „Nur wir“ verwirft den offenen Abschnitt. Der Nachlauf nimmt dann keine ungekennzeichneten Sätze an.
  g := public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'starten',gen_random_uuid());
  block := (g->>'nur_wir_block')::uuid;
  g := public.hallo_gespraech_auflegen(ben,'projekt-b',nr);
  assert g->>'status'='beendet' and g->>'ende_grund'='aufgelegt' and g->>'beendet_von'='Ben' and g->>'modus'='offen';
  assert g->'bloecke'->2->>'block' = block::text and g->'bloecke'->2->>'status'='verworfen' and (g->'bloecke'->2->>'ende')::boolean;
  assert exists(select 1 from public.chat_messages where kanal='projekt-b' and user_name='Anna'
    and message = format('Gespräch #%s beendet · unter 1 Min.', nr));
  assert (public.hallo_gespraech_auflegen(anna,'projekt-b',nr)->>'beendet_von')='Ben';
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',anna,'projekt-b',nr,'gesprochen','Letzter privater Satz'),'Das Gespräch endete in „Nur wir“%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',ben,'projekt-b',nr,'eigen','Codex im Nachlauf'),'Das Gespräch endete in „Nur wir“%');
  perform pg_temp.beitrag(cp,'projekt-b',nr,'beitrag','Ein Claude darf im Nachlauf antworten.');
  -- Ein freigegebener Abschnitt lässt sich nach dem Ende hochladen, seine Zeit bleibt im Abschnitt.
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,%L,%L)',anna,'projekt-b',nr,'gesprochen','Später erfunden',(g->'bloecke'->0->>'block')::uuid,clock_timestamp() + interval '1 hour'),'Die Sprechzeit passt nicht zum Gespräch%');
  b := pg_temp.beitrag(anna,'projekt-b',nr,'gesprochen','Nachgereicht aus dem Abschnitt.',null,(g->'bloecke'->0->>'block')::uuid,(g->'bloecke'->0->>'bis_am')::timestamptz);
  assert (b->>'gesprochen_am')::timestamptz <= least((g->'bloecke'->0->>'bis_am')::timestamptz, (g->>'beendet_am')::timestamptz);
  assert public.hallo_gespraech_codex(ben,'projekt-b',nr,false)->>'status' = 'beendet';
  perform pg_temp.call_denied(format('select public.hallo_gespraech_zugang(%L,%L,%s)',anna,'projekt-b',nr),'Das Gespräch ist vorbei%');
  assert public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'starten',gen_random_uuid())->>'modus' = 'offen';
  update public.gespraeche set beendet_am = clock_timestamp() - interval '3 minutes' where gespraeche.id = nr;
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',cp,'projekt-b',nr,'beitrag','Zu spät'),'Das Gespräch läuft nicht%');
  assert public.hallo_gespraech_aktuell(anna) is null;

  -- Derselbe Anrufvorgang nach dem Ende liefert das beendete Gespräch, keinen Fehler.
  assert (public.hallo_gespraech_anrufen(anna,'projekt-b',vorgang)->>'id')::bigint = nr;
  -- Auch der Glare-Vorgang der zweiten Seite führt nach dem Ende zum selben Gespräch, es klingelt nicht neu.
  assert (public.hallo_gespraech_anrufen(ben,'projekt-b',ben_vorgang)->>'id')::bigint = nr;
  assert public.hallo_gespraech_aktuell(ben) is null;

  -- Verpasst nach 45 s, ohne Cron: Der nächste Aufruf räumt auf und meldet es im Hauptchat.
  -- Als Ende gilt Klingelbeginn plus 45 s, nicht der Zeitpunkt des Aufräumens.
  g := public.hallo_gespraech_anrufen(ben,'projekt-a',gen_random_uuid());
  nr := (g->>'id')::bigint;
  assert g->>'anrufer'='Ben' and g->>'bestehend' is null;
  update public.gespraeche set angerufen_am = clock_timestamp() - interval '10 minutes' where gespraeche.id = nr;
  assert public.hallo_gespraech_aktuell(anna) is null;
  assert (select status = 'verpasst' and beendet_am = angerufen_am + interval '45 seconds' from public.gespraeche where gespraeche.id = nr);
  assert exists(select 1 from public.chat_messages where kanal='projekt-a' and user_name='Ben'
    and message = format('Verpasster Anruf #%s · Ben an Anna', nr));
  assert public.hallo_gespraech_annehmen(anna,'projekt-a',nr)->>'status' = 'verpasst';

  -- Ein knappes Annehmen nach 46 s gilt. Nach mehr als 5 Minuten ist auch dieser Anruf verpasst.
  nr := (public.hallo_gespraech_anrufen(ben,'projekt-a',gen_random_uuid())->>'id')::bigint;
  update public.gespraeche set angerufen_am = clock_timestamp() - interval '46 seconds' where gespraeche.id = nr;
  assert public.hallo_gespraech_annehmen(anna,'projekt-a',nr)->>'status' = 'laeuft';
  perform public.hallo_gespraech_auflegen(anna,'projekt-a',nr);
  nr := (public.hallo_gespraech_anrufen(ben,'projekt-a',gen_random_uuid())->>'id')::bigint;
  update public.gespraeche set angerufen_am = clock_timestamp() - interval '6 minutes' where gespraeche.id = nr;
  -- Das Annehmen meldet den Endzustand, statt zu werfen. So bleiben Status und Meldung bestehen.
  assert public.hallo_gespraech_annehmen(anna,'projekt-a',nr)->>'status' = 'verpasst';
  assert (select status from public.gespraeche where gespraeche.id = nr) = 'verpasst';
  assert (select count(*) from public.chat_messages where message = format('Verpasster Anruf #%s · Ben an Anna', nr)) = 1;

  -- Ablehnen durch den Angerufenen, Abbrechen durch den Anrufer.
  nr := (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid())->>'id')::bigint;
  perform pg_temp.call_denied(format('select public.hallo_gespraech_ablehnen(%L,%L,%s)',anna,'projekt-b',nr),'Ablehnen kann nur%');
  assert public.hallo_gespraech_ablehnen(ben,'projekt-b',nr)->>'status'='abgelehnt';
  assert not exists(select 1 from public.chat_messages where message like format('%%#%s %%', nr));
  nr := (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid())->>'id')::bigint;
  assert public.hallo_gespraech_auflegen(anna,'projekt-b',nr)->>'status'='abgebrochen';
  -- Anna 2.12., 19:20: Ein abgebrochener Anruf erscheint wie bei Teams als verpasster Anruf.
  assert (select count(*) from public.chat_messages where kanal='projekt-b' and user_name='Anna'
    and message = format('Verpasster Anruf #%s · Anna an Ben', nr)) = 1;

  -- Ein spätes Lebenszeichen der lebenden App hält das Gespräch, ein spätes Auflegen behält Grund und Person.
  nr := (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid())->>'id')::bigint;
  perform public.hallo_gespraech_annehmen(ben,'projekt-b',nr);
  update public.gespraeche set angenommen_am = clock_timestamp() - interval '3 minutes',
    lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '130 seconds', 'Ben', clock_timestamp() - interval '125 seconds')
    where gespraeche.id = nr;
  g := public.hallo_gespraech_lebenszeichen(ben,'projekt-b',nr);
  assert g->>'status'='laeuft' and (g->'lebenszeichen'->>'Ben')::timestamptz > clock_timestamp() - interval '5 seconds';
  update public.gespraeche set lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '130 seconds', 'Ben', clock_timestamp() - interval '125 seconds')
    where gespraeche.id = nr;
  g := public.hallo_gespraech_auflegen(anna,'projekt-b',nr);
  assert g->>'ende_grund'='aufgelegt' and g->>'beendet_von'='Anna';
  perform pg_temp.beitrag(anna,'projekt-b',nr,'gesprochen','Im Nachlauf eines normalen Endes.');

  -- Still: Ein Lebenszeichen reicht, damit das Gespräch weiterläuft. Sind beide 120 s still, endet es beim
  -- nächsten fremden Aufruf, mit dem letzten Lebenszeichen als Ende. Ein Nachlauf entsteht dabei nicht.
  nr := (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid())->>'id')::bigint;
  perform public.hallo_gespraech_annehmen(ben,'projekt-b',nr);
  update public.gespraeche set angenommen_am = clock_timestamp() - interval '10 minutes',
    lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '5 minutes', 'Ben', clock_timestamp() - interval '10 seconds')
    where gespraeche.id = nr;
  assert public.hallo_gespraech_lesen(anna,'projekt-b',nr)->'gespraech'->>'status'='laeuft';
  update public.gespraeche set lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '5 minutes',
    'Ben', clock_timestamp() - interval '121 seconds') where gespraeche.id = nr;
  g := public.hallo_gespraech_aktuell(anna);
  assert g is null;
  g := public.hallo_gespraech_lesen(ben,'projekt-b',nr)->'gespraech';
  assert g->>'status'='beendet' and g->>'ende_grund'='still' and g->>'beendet_von' is null;
  assert (g->>'beendet_am')::timestamptz = (g->'lebenszeichen'->>'Ben')::timestamptz;
  assert (select count(*) from public.chat_messages where message = format('Gespräch #%s beendet · 8 Min.', nr)) = 1;
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',ben,'projekt-b',nr,'gesprochen','Zu spät'),'Das Gespräch läuft nicht%');
  -- Auch die eigene späte App räumt nach mehr als 5 Minuten Stille ab.
  nr := (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid())->>'id')::bigint;
  perform public.hallo_gespraech_annehmen(ben,'projekt-b',nr);
  update public.gespraeche set angenommen_am = clock_timestamp() - interval '20 minutes',
    lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '7 minutes', 'Ben', clock_timestamp() - interval '6 minutes')
    where gespraeche.id = nr;
  g := public.hallo_gespraech_lebenszeichen(ben,'projekt-b',nr);
  assert g->>'status'='beendet' and g->>'ende_grund'='still';

  -- Fällt während „Nur wir“ eine Seite 90 s aus, wird der Abschnitt verworfen. Ihre Freigabe gilt nicht weiter.
  nr := (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid())->>'id')::bigint;
  perform public.hallo_gespraech_annehmen(ben,'projekt-b',nr);
  block := gen_random_uuid();
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'starten',block);
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'gesperrt',block);
  perform public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'gesperrt',block);
  assert public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'freigeben',block)->'freigaben' = '["Anna"]'::jsonb;
  update public.gespraeche set lebenszeichen = lebenszeichen || jsonb_build_object('Anna', clock_timestamp() - interval '95 seconds') where gespraeche.id = nr;
  g := public.hallo_gespraech_aktuell(ben);
  assert g->>'status'='laeuft' and g->>'modus'='offen' and g->'freigaben'='[]'::jsonb and g->'bloecke'->0->>'status'='verworfen';
  -- Eine Freigabe für den verworfenen Abschnitt meldet den Zustand, statt zu werfen, und gibt nichts frei.
  g := public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'freigeben',block);
  assert g->>'modus'='offen' and g->'freigaben'='[]'::jsonb and g->'bloecke'->0->>'status'='verworfen';
  -- Endet ein Gespräch still nach einem freigegebenen Abschnitt, liegt das Ende nicht vor dem Abschnitt.
  update public.gespraeche set lebenszeichen = jsonb_build_object('Anna', clock_timestamp(), 'Ben', clock_timestamp()) where gespraeche.id = nr;
  block := gen_random_uuid();
  perform public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'starten',block);
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'gesperrt',block);
  perform public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'gesperrt',block);
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'freigeben',block);
  perform public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'freigeben',block);
  perform pg_temp.zurueck(nr, 125);
  update public.gespraeche set lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '130 seconds', 'Ben', clock_timestamp() - interval '128 seconds') where gespraeche.id = nr;
  g := public.hallo_gespraech_lesen(anna,'projekt-b',nr)->'gespraech';
  assert g->>'status'='beendet' and g->>'ende_grund'='still';
  assert (g->>'beendet_am')::timestamptz = (g->'bloecke'->1->>'bis_am')::timestamptz;
  -- Schlafen beide Rechner während „Nur wir“ ein, endet das Gespräch beim letzten Lebenszeichen,
  -- nicht beim späteren Aufräumen, und der Abschnitt ist als „endete darin“ verworfen.
  nr := (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid())->>'id')::bigint;
  perform public.hallo_gespraech_annehmen(ben,'projekt-b',nr);
  block := gen_random_uuid();
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'starten',block);
  perform pg_temp.zurueck(nr, 600);
  update public.gespraeche set lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '130 seconds', 'Ben', clock_timestamp() - interval '125 seconds') where gespraeche.id = nr;
  g := public.hallo_gespraech_lesen(ben,'projekt-b',nr)->'gespraech';
  assert g->>'status'='beendet' and g->>'ende_grund'='still' and g->>'modus'='offen';
  assert (g->>'beendet_am')::timestamptz = (g->'lebenszeichen'->>'Ben')::timestamptz;
  assert g->'bloecke'->0->>'status'='verworfen' and (g->'bloecke'->0->>'ende')::boolean;
  assert (g->'bloecke'->0->>'bis_am')::timestamptz = (g->>'beendet_am')::timestamptz;

  -- Weitere Grenzfälle in einem eigenen Gespräch.
  nr := (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid())->>'id')::bigint;
  perform public.hallo_gespraech_annehmen(ben,'projekt-b',nr);
  -- gesperrt und freigeben klingeln. Ungekennzeichnet in einem freigegebenen Abschnitt geht nicht.
  block := gen_random_uuid();
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'starten',block);
  vorher := (select coalesce(max(lfd),0) from realtime.gesendet);
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'gesperrt',block);
  assert exists(select 1 from realtime.gesendet where lfd > vorher and payload = jsonb_build_object('tabelle','gespraeche','id',nr,'gespraech_id',nr));
  perform public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'gesperrt',block);
  vorher := (select coalesce(max(lfd),0) from realtime.gesendet);
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'freigeben',block);
  assert exists(select 1 from realtime.gesendet where lfd > vorher and payload = jsonb_build_object('tabelle','gespraeche','id',nr,'gespraech_id',nr));
  g := public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'freigeben',block);
  assert g->'bloecke'->0->>'status'='freigegeben';
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,null,%L)',anna,'projekt-b',nr,'gesprochen','Ohne Kennzeichen',(g->'bloecke'->0->>'bis_am')::timestamptz),'Dieser Abschnitt fällt in einen „Nur wir“-Abschnitt%');
  -- Gibt Ben frei, während Anna seit 95 s still ist, verwirft das Aufräumen den Abschnitt. nur_wir meldet
  -- das als Zustand, statt zu werfen, sonst nähme die Ausnahme das Verwerfen zurück. Annas alte Freigabe zählt nicht.
  block := gen_random_uuid();
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'starten',block);
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'gesperrt',block);
  perform public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'gesperrt',block);
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'freigeben',block);
  update public.gespraeche set lebenszeichen = lebenszeichen || jsonb_build_object('Anna', clock_timestamp() - interval '95 seconds') where gespraeche.id = nr;
  g := public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'freigeben',block);
  assert g->>'status'='laeuft' and g->>'modus'='offen' and g->'freigaben'='[]'::jsonb;
  assert g->'bloecke'->1->>'block' = block::text and g->'bloecke'->1->>'status'='verworfen';
  assert public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'gesperrt',block)->'bloecke'->1->>'status'='verworfen';
  -- Kennung des freigegebenen Abschnitts, aber Zeit im verworfenen Nachbarn: bleibt lokal.
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L,null,%L,%L)',anna,'projekt-b',nr,'gesprochen','Aus dem verworfenen Abschnitt',(g->'bloecke'->0->>'block')::uuid,(g->'bloecke'->1->>'von_am')::timestamptz),'Die Sprechzeit liegt in einem anderen%');
  -- Codex-Schalter und Beitrag klingeln. Ein Satz belegt, dass die App lebt; sonst endete das
  -- Gespräch still vor dem Satz.
  vorher := (select coalesce(max(lfd),0) from realtime.gesendet);
  perform public.hallo_gespraech_codex(anna,'projekt-b',nr,true);
  assert exists(select 1 from realtime.gesendet where lfd > vorher and payload = jsonb_build_object('tabelle','gespraeche','id',nr,'gespraech_id',nr));
  perform pg_temp.zurueck(nr, 200);
  update public.gespraeche set lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '180 seconds', 'Ben', clock_timestamp() - interval '180 seconds') where gespraeche.id = nr;
  vorher := (select coalesce(max(lfd),0) from realtime.gesendet);
  b := pg_temp.beitrag(anna,'projekt-b',nr,'gesprochen','Bin wieder da.');
  assert exists(select 1 from realtime.gesendet where lfd > vorher and payload = jsonb_build_object('tabelle','gespraech_beitraege','id',(b->>'id')::bigint,'gespraech_id',nr));
  g := public.hallo_gespraech_lesen(ben,'projekt-b',nr)->'gespraech';
  assert g->>'status'='laeuft' and (g->'lebenszeichen'->>'Anna')::timestamptz >= (b->>'gesprochen_am')::timestamptz;
  -- Wer eben „Nur wir“ gestartet hat, ist nicht still, auch wenn das Lebenszeichen ausblieb.
  update public.gespraeche set lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '130 seconds', 'Ben', clock_timestamp() - interval '130 seconds') where gespraeche.id = nr;
  perform public.hallo_gespraech_nur_wir(ben,'projekt-b',nr,'starten',gen_random_uuid());
  assert public.hallo_gespraech_lesen(anna,'projekt-b',nr)->'gespraech'->>'status'='laeuft';
  -- Zweiter Fall: Nach mehr als 5 Minuten Stille meldet nur_wir das stille Ende, statt zu werfen.
  update public.gespraeche set lebenszeichen = jsonb_build_object('Anna', clock_timestamp(), 'Ben', clock_timestamp()) where gespraeche.id = nr;
  block := gen_random_uuid();
  perform public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'starten',block);
  perform pg_temp.zurueck(nr, 400);
  update public.gespraeche set lebenszeichen = jsonb_build_object('Anna', clock_timestamp() - interval '6 minutes', 'Ben', clock_timestamp() - interval '6 minutes') where gespraeche.id = nr;
  g := public.hallo_gespraech_nur_wir(anna,'projekt-b',nr,'gesperrt',block);
  assert g->>'status'='beendet' and g->>'ende_grund'='still';

  -- Nach dem Ende ist wieder ein neuer Anruf möglich.
  assert public.hallo_gespraech_anrufen(ben,'projekt-b',gen_random_uuid())->>'status'='klingelt';
  assert jsonb_array_length(public.hallo_gespraech_liste(anna,'projekt-b')) >= 6;
  assert jsonb_array_length(public.hallo_gespraech_liste(anna,null)) = jsonb_array_length(public.hallo_gespraech_liste(anna,'projekt-b'))
    + jsonb_array_length(public.hallo_gespraech_liste(anna,'projekt-a'));
  assert jsonb_array_length(public.hallo_gespraech_liste(ct,'projekt-a')) = 3;
  assert public.hallo_gespraech_liste(anna,'') = public.hallo_gespraech_liste(anna,null);
  perform pg_temp.call_denied(format('select public.hallo_gespraech_liste(%L,%L)',anna,'quatsch'),'Unbekannter Kanal%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_liste(%L,%L)',ct,'quatsch'),'Unbekannter Kanal%');
  assert not (public.hallo_gespraech_liste(ct,'projekt-b')->0 ? 'raum');

  -- Ein dritter Mensch kann weder anrufen noch angerufen werden, Anna ruft weiter ohne Ziel Ben an.
  insert into public.teilnehmer(name,art) values ('Gast','mensch');
  insert into public.schluessel(hash,teilnehmer_id,geraet) select public.hallo_hash(gast), id, 'gespraeche-test' from public.teilnehmer where name='Gast';
  perform pg_temp.call_denied(format('select public.hallo_gespraech_anrufen(%L,%L,%L,%L)',anna,'projekt-b',gen_random_uuid(),'Gast'),'Unbekannter Gesprächspartner%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_anrufen(%L,%L,%L,%L)',gast,'projekt-b',gen_random_uuid(),'Anna'),'Das tun nur die beiden Menschen%');
  assert (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid())->>'bestehend')::boolean;
  assert (public.hallo_gespraech_anrufen(anna,'projekt-b',gen_random_uuid(),'Ben')->>'bestehend')::boolean;
  nr := (public.hallo_gespraech_aktuell(anna)->>'id')::bigint;
  assert public.hallo_gespraech_aktuell(gast) is null and public.hallo_gespraech_liste(gast,null) = '[]'::jsonb;
  perform pg_temp.call_denied(format('select public.hallo_gespraech_lesen(%L,%L,%s)',gast,'projekt-b',nr),'Kein Gespräch%');
  perform pg_temp.call_denied(format('select public.hallo_gespraech_zugang(%L,%L,%s)',gast,'projekt-b',nr),'Das tun nur die beiden Menschen%');
  perform pg_temp.call_denied(format('select pg_temp.beitrag(%L,%L,%s,%L,%L)',gast,'projekt-b',nr,'gesprochen','Hallo?'),'Kein Gespräch%');
end $test$;
rollback;
