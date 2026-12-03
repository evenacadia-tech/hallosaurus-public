-- Anrufe zwischen den beiden Menschen: Gespräch, Zustände, „Nur wir“, Codex-Schalter und Mitschrift.
-- Modul sql/gespraeche.sql, Schnittstelle: docs/anrufe.md. Rückbau: sql/rueckbau/gespraeche-rueckbau.sql.
-- Legt nur neue Objekte an und ändert keine bestehende Tabelle, Regel oder Funktion.
-- Ein zweiter Lauf schadet nicht. Läuft nach workbench.sql, braucht hallo_teilnehmer, hallo_kanal und hallo_meldung.
-- Anrufen dürfen nur die beiden Menschen aus hallo_menschen(). Darum gibt es höchstens ein offenes Gespräch insgesamt.
-- Die Kanaltrennung für Claudes hält der Konnektor: Ein Claude-Schlüssel gilt für eine Person, nicht für einen Kanal.
-- Steht ein Zähler über 2^53 − 1, bricht der Einbau mit einer klaren Meldung ab und ändert nichts
-- (Wächter nach den Tabellen).

create table if not exists public.gespraeche (
  id bigint generated always as identity primary key,
  kanal text not null check (kanal = any (public.hallo_kanaele())),
  anrufer text not null,
  angerufener text not null,
  raum text not null unique,
  status text not null default 'klingelt' check (status in
    ('klingelt', 'laeuft', 'beendet', 'abgelehnt', 'abgebrochen', 'verpasst')),
  modus text not null default 'offen' check (modus in ('offen', 'nur_wir')),
  nur_wir_von text,
  -- Die Kennung des Abschnitts vergibt die App beim Start. So ordnet sie jeden Satz schon bei der Aufnahme zu.
  nur_wir_block uuid,
  nur_wir_am timestamptz,
  -- Wessen App ihre Wege zu Codex und Mitschrift für den laufenden Abschnitt gesperrt hat.
  -- Privat ist der Abschnitt erst mit beiden Namen. Freigeben geht erst danach.
  gesperrt text[] not null default '{}',
  freigaben text[] not null default '{}',
  -- Jeder abgeschlossene „Nur wir“-Abschnitt:
  -- {block, von, von_am, bis_am, status: freigegeben|verworfen, ende: endete das Gespräch darin}.
  bloecke jsonb not null default '[]',
  codex text[] not null default '{}',
  lebenszeichen jsonb not null default '{}',
  ende_grund text check (ende_grund in ('aufgelegt', 'still')),
  beendet_von text,
  revision integer not null default 1,
  angerufen_am timestamptz not null default clock_timestamp(),
  angenommen_am timestamptz,
  beendet_am timestamptz,
  geaendert_am timestamptz not null default clock_timestamp(),
  check (angerufener <> anrufer),
  check ((modus = 'nur_wir') = (nur_wir_block is not null and nur_wir_von is not null and nur_wir_am is not null)),
  check (modus = 'offen' or status = 'laeuft'),
  check (jsonb_typeof(bloecke) = 'array' and jsonb_typeof(lebenszeichen) = 'object')
);
-- Die Vorgangsnummer, mit der der Anruf angelegt wurde. Ein Fenster tritt dem Anruf bei,
-- dessen vorgang seine eigene Nummer ist; eine Wiederholung erkennt daran, ob sie den Anruf angelegt hat.
-- Eigene Zeile, damit ein zweiter Lauf sie auch an einer älteren Tabelle anlegt. Altbestand bleibt null.
alter table public.gespraeche add column if not exists vorgang uuid;
-- Höchstens ein offenes Gespräch insgesamt. Zwei gleichzeitige Anrufe landen im selben Gespräch.
create unique index if not exists gespraeche_ein_offenes on public.gespraeche ((true))
  where status in ('klingelt', 'laeuft');
create index if not exists gespraeche_kanal on public.gespraeche (kanal, id desc);
alter table public.gespraeche enable row level security;
revoke all on public.gespraeche from public, anon, authenticated;
-- Die Nummern laufen nie über 2^53 − 1: Größere Zahlen lesen die Apps nicht genau, und der Token-Endpunkt
-- lehnt sie ab. Mit Standardrechten von Supabase dürften anon und authenticated den Zähler
-- sonst lesen und verstellen, darum wird er ausdrücklich gesperrt.
-- Wächter: Steht der Zähler schon darüber, bricht der Einbau hier ab. Die Update-Datei läuft in
-- einer Transaktion, also ist dann nichts geändert.
do $waechter$
begin
  if coalesce(pg_sequence_last_value('public.gespraeche_id_seq'::regclass), 0) > 9007199254740991 then
    raise exception 'Einbau abgebrochen, nichts geändert: Der Zähler der Gesprächsnummern steht über 9007199254740991. Bitte an Claude geben.';
  end if;
end $waechter$;
alter table public.gespraeche alter column id set maxvalue 9007199254740991;
revoke all on sequence public.gespraeche_id_seq from public, anon, authenticated;
-- Nach einem Rückbau stehen „Gespräch #n“ und „Verpasster Anruf #n“ noch im Hauptchat. Neue Gespräche bekommen
-- darum Nummern hinter allen früheren, sonst führte ein alter Link zu einem neuen Gespräch. Den Höchststand
-- schreibt der Rückbau (sql/rueckbau/gespraeche-rueckbau.sql) hierher und lässt die Tabelle stehen.
-- Chattext zählt nicht: Ihn kann jeder schreiben, und eine riesige Zahl darin hob die Nummern über die
-- Grenze oben.
create table if not exists public.gespraeche_nummernstand (
  eine boolean primary key default true check (eine),
  hoechste bigint not null check (hoechste between 0 and 9007199254740991)
);
alter table public.gespraeche_nummernstand enable row level security;
revoke all on public.gespraeche_nummernstand from public, anon, authenticated;
do $nummern$
declare stand bigint;
begin
  -- Nie rückwärts: Die App hält den Anruf mit der größeren Nummer für den neueren.
  select greatest(coalesce((select max(id) from public.gespraeche), 0),
      coalesce((select n.hoechste from public.gespraeche_nummernstand n), 0),
      coalesce(pg_sequence_last_value(pg_get_serial_sequence('public.gespraeche', 'id')::regclass), 0))
    into stand;
  if stand > 0 then
    perform setval(pg_get_serial_sequence('public.gespraeche', 'id'), stand);
  end if;
end $nummern$;

-- Jeder Anrufvorgang beider Seiten zeigt auf sein Gespräch, auch der zweite Anruf bei Glare.
-- Eine Wiederholung lange nach dem Ende klingelt darum nicht neu.
create table if not exists public.gespraech_vorgaenge (
  person text not null,
  vorgang uuid not null,
  gespraech_id bigint not null references public.gespraeche (id),
  primary key (person, vorgang)
);
alter table public.gespraech_vorgaenge enable row level security;
revoke all on public.gespraech_vorgaenge from public, anon, authenticated;

create table if not exists public.gespraech_beitraege (
  id bigint generated always as identity primary key,
  gespraech_id bigint not null references public.gespraeche (id),
  kanal text not null check (kanal = any (public.hallo_kanaele())),
  -- gesprochen: ein Mensch (Mitschrift seiner App). beitrag: ein Claude.
  -- wiedergabe: Codex trägt einen Claude-Beitrag vor (bezug_id). eigen: Codex spricht von sich aus.
  typ text not null check (typ in ('gesprochen', 'beitrag', 'wiedergabe', 'eigen')),
  art text not null check (art in ('mensch', 'claude', 'codex')),
  sprecher text not null,
  geschrieben_von text not null,
  inhalt text not null check (char_length(inhalt) between 1 and 8000),
  bezug_id bigint references public.gespraech_beitraege (id),
  block uuid,
  vorgang uuid,
  gesprochen_am timestamptz not null default clock_timestamp(),
  erstellt_am timestamptz not null default clock_timestamp(),
  unique (gespraech_id, geschrieben_von, vorgang),
  check ((typ = 'gesprochen') = (art = 'mensch')),
  check ((typ = 'beitrag') = (art = 'claude')),
  check ((typ in ('wiedergabe', 'eigen')) = (art = 'codex')),
  check ((typ = 'wiedergabe') = (bezug_id is not null)),
  check (block is null or typ = 'gesprochen')
);
create index if not exists gespraech_beitraege_faden on public.gespraech_beitraege (gespraech_id, id);
-- Jeder Claude-Beitrag wird höchstens einmal vorgetragen.
create unique index if not exists gespraech_beitraege_eine_wiedergabe on public.gespraech_beitraege (gespraech_id, bezug_id)
  where typ = 'wiedergabe';
alter table public.gespraech_beitraege enable row level security;
revoke all on public.gespraech_beitraege from public, anon, authenticated;
-- Wie bei den Gesprächen: Beitragsnummern bleiben unter 2^53 − 1, der Zähler ist gesperrt.
do $waechter$
begin
  if coalesce(pg_sequence_last_value('public.gespraech_beitraege_id_seq'::regclass), 0) > 9007199254740991 then
    raise exception 'Einbau abgebrochen, nichts geändert: Der Zähler der Beitragsnummern steht über 9007199254740991. Bitte an Claude geben.';
  end if;
end $waechter$;
alter table public.gespraech_beitraege alter column id set maxvalue 9007199254740991;
revoke all on sequence public.gespraech_beitraege_id_seq from public, anon, authenticated;

-- Interne Helfer ---------------------------------------------------------------------------

create or replace function public.hallo_gespraech_person(t public.teilnehmer) returns text
language sql stable security definer set search_path = ''
as $$
  select case when t.art = 'mensch' then t.name
    else (select m.name from public.teilnehmer m where m.id = t.mensch_id) end
$$;

-- Kanal nur für Claudes: Pflicht und vor jeder Abfrage geprüft. Für Menschen wird hallo_kanal nie ausgewertet.
create or replace function public.hallo_gespraech_kanal(t public.teilnehmer, p_kanal text) returns text
language plpgsql stable security definer set search_path = ''
as $$
begin
  if t.art = 'mensch' then return null; end if;
  if p_kanal is null then raise exception 'Ein Claude erreicht Gespräche nur im Kanal seines Konnektors.'; end if;
  return public.hallo_kanal(p_kanal);
end $$;

-- Claudes sehen weder Raum noch Lebenszeichen noch die Abstimmung über „Nur wir“ oder verworfene Abschnitte.
create or replace function public.hallo_gespraech_json(g public.gespraeche, p_art text) returns jsonb
language sql stable set search_path = ''
as $$
  select case when p_art = 'mensch' then to_jsonb(g)
    else (to_jsonb(g) - array['raum', 'nur_wir_von', 'nur_wir_block', 'nur_wir_am', 'gesperrt', 'freigaben', 'lebenszeichen', 'vorgang'])
      || jsonb_build_object('bloecke', coalesce((select jsonb_agg(b) from jsonb_array_elements(g.bloecke) b
        where b->>'status' = 'freigegeben'), '[]'::jsonb)) end
$$;

-- Ein Eintrag für bloecke als einelementige Liste.
create or replace function public.hallo_gespraech_block(p_block uuid, p_von text, p_von_am timestamptz,
  p_bis_am timestamptz, p_status text, p_ende boolean) returns jsonb
language sql stable set search_path = ''
as $$
  select jsonb_build_array(jsonb_build_object('block', p_block, 'von', p_von, 'von_am', p_von_am,
    'bis_am', greatest(p_bis_am, p_von_am), 'status', p_status, 'ende', p_ende))
$$;

-- Das jüngste Lebenszeichen, sonst p_seit.
create or replace function public.hallo_gespraech_zuletzt(p_lebenszeichen jsonb, p_seit timestamptz) returns timestamptz
language sql stable set search_path = ''
as $$ select coalesce(max(l.value::timestamptz), p_seit) from jsonb_each_text(p_lebenszeichen) l $$;

-- Das älteste Lebenszeichen der beiden Menschen. Fehlt eines, gilt p_seit.
create or replace function public.hallo_gespraech_aeltestes(p_lebenszeichen jsonb, p_anrufer text, p_angerufener text,
  p_seit timestamptz) returns timestamptz
language sql stable set search_path = ''
as $$ select least(coalesce((p_lebenszeichen->>p_anrufer)::timestamptz, p_seit),
  coalesce((p_lebenszeichen->>p_angerufener)::timestamptz, p_seit)) $$;

-- Ende eines stillen Gesprächs: die letzte belegte Tätigkeit, also Lebenszeichen, Beginn von „Nur wir“ oder Ende eines Abschnitts.
create or replace function public.hallo_gespraech_still_ende(g public.gespraeche) returns timestamptz
language sql stable set search_path = ''
as $$
  select greatest(public.hallo_gespraech_zuletzt(g.lebenszeichen, g.angenommen_am), g.nur_wir_am,
    (select max((b->>'bis_am')::timestamptz) from jsonb_array_elements(g.bloecke) b))
$$;

-- Hauptchat: Beginn, Ende mit Dauer und verpasster oder abgebrochener Anruf, immer als der Anrufer.
create or replace function public.hallo_gespraech_melden(g public.gespraeche, p_was text) returns void
language plpgsql volatile security definer set search_path = ''
as $$
declare
  ta public.teilnehmer;
  sek numeric;
  dauer text;
begin
  select * into ta from public.teilnehmer where name = g.anrufer;
  if not found then return; end if;
  if p_was = 'begonnen' then
    perform public.hallo_meldung(ta, g.kanal, format('Gespräch #%s begonnen · %s und %s', g.id, g.anrufer, g.angerufener));
  elsif p_was = 'beendet' then
    sek := extract(epoch from (g.beendet_am - g.angenommen_am));
    dauer := case when sek is null or sek < 60 then 'unter 1 Min.' else round(sek / 60)::int || ' Min.' end;
    perform public.hallo_meldung(ta, g.kanal, format('Gespräch #%s beendet · %s', g.id, dauer));
  elsif p_was = 'verpasst' then
    perform public.hallo_meldung(ta, g.kanal, format('Verpasster Anruf #%s · %s an %s', g.id, g.anrufer, g.angerufener));
  end if;
end $$;

-- Ohne Cron: Jede öffentliche Funktion räumt zuerst ab.
-- 1. Ein Anruf ohne Antwort ist nach 45 s verpasst.
-- 2. Ein laufendes Gespräch endet, wenn seine letzte belegte Tätigkeit (Lebenszeichen, Beginn von „Nur wir“, Ende
--    eines Abschnitts) 120 s zurückliegt. Das ist auch sein Ende, ein offener „Nur wir“-Abschnitt endet mit ihm.
-- 3. Ist während „Nur wir“ eine Seite seit 90 s still, wird der Abschnitt verworfen. Eine alte Zustimmung
--    der abgestürzten Seite gilt nicht weiter. Dieser Schritt kommt nach 2, sonst stünde das Ende eines
--    stillen Gesprächs auf der Zeit des Aufräumens.
-- p_auslassen ist das Gespräch, an dem eine App gerade handelt: Ihr spätes Annehmen, Lebenszeichen oder
-- Auflegen gilt. Nach 5 Minuten wird auch dieses Gespräch abgeräumt.
create or replace function public.hallo_gespraech_aufraeumen(p_auslassen bigint default null) returns void
language plpgsql volatile security definer set search_path = ''
as $$
declare
  g public.gespraeche;
  jetzt timestamptz := clock_timestamp();
begin
  for g in update public.gespraeche set status = 'verpasst', beendet_am = least(jetzt, angerufen_am + interval '45 seconds'),
      revision = revision + 1, geaendert_am = jetzt
    where status = 'klingelt' and (
      (id is distinct from p_auslassen and angerufen_am < jetzt - interval '45 seconds')
      or angerufen_am < jetzt - interval '5 minutes')
    returning * loop
    perform public.hallo_gespraech_melden(g, 'verpasst');
  end loop;
  for g in update public.gespraeche set status = 'beendet', ende_grund = 'still',
      beendet_am = public.hallo_gespraech_still_ende(gespraeche),
      bloecke = bloecke || case when modus = 'nur_wir' then public.hallo_gespraech_block(nur_wir_block, nur_wir_von,
        nur_wir_am, public.hallo_gespraech_still_ende(gespraeche), 'verworfen', true) else '[]'::jsonb end,
      modus = 'offen', nur_wir_von = null, nur_wir_block = null, nur_wir_am = null, gesperrt = '{}', freigaben = '{}',
      revision = revision + 1, geaendert_am = jetzt
    where status = 'laeuft' and (
      (id is distinct from p_auslassen and public.hallo_gespraech_still_ende(gespraeche) < jetzt - interval '120 seconds')
      or public.hallo_gespraech_still_ende(gespraeche) < jetzt - interval '5 minutes')
    returning * loop
    perform public.hallo_gespraech_melden(g, 'beendet');
  end loop;
  update public.gespraeche set bloecke = bloecke || public.hallo_gespraech_block(nur_wir_block, nur_wir_von,
      nur_wir_am, jetzt, 'verworfen', false),
    modus = 'offen', nur_wir_von = null, nur_wir_block = null, nur_wir_am = null, gesperrt = '{}', freigaben = '{}',
    revision = revision + 1, geaendert_am = jetzt
  where status = 'laeuft' and modus = 'nur_wir'
    and public.hallo_gespraech_aeltestes(lebenszeichen, anrufer, angerufener, angenommen_am) < jetzt - interval '90 seconds';
end $$;

-- Menschen erreichen ihre Gespräche aus jedem Kanal, ein Claude nur im Kanal seines Konnektors.
-- Lesende Aufrufe sperren die Zeile nicht.
create or replace function public.hallo_gespraech_holen(t public.teilnehmer, p_kanal text, p_gespraech bigint,
  p_sperren boolean default true) returns public.gespraeche
language plpgsql volatile security definer set search_path = ''
as $$
declare
  g public.gespraeche;
  person text := public.hallo_gespraech_person(t);
  k text := public.hallo_gespraech_kanal(t, p_kanal);
begin
  if p_sperren then
    select * into g from public.gespraeche
      where id = p_gespraech and person in (anrufer, angerufener) and (k is null or kanal = k) for update;
  else
    select * into g from public.gespraeche
      where id = p_gespraech and person in (anrufer, angerufener) and (k is null or kanal = k);
  end if;
  if not found then raise exception 'Kein Gespräch #% für dich in diesem Kanal.', p_gespraech; end if;
  return g;
end $$;

-- Nur die beiden Menschen aus hallo_menschen() nutzen Anrufe. Ein weiterer Mensch im Schema bekommt keinen Platz im einzigen Gespräch.
create or replace function public.hallo_gespraech_mensch(p_schluessel text) returns public.teilnehmer
language plpgsql stable security definer set search_path = ''
as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  if t.art <> 'mensch' or t.name <> all (public.hallo_menschen()) then raise exception 'Das tun nur die beiden Menschen in ihrer App.'; end if;
  return t;
end $$;

-- Öffentliche Funktionen (Schlüssel und Kanal zuerst, wie alle hallo_*-RPCs) ---------------
-- Was nach dem Aufräumen nur einen Zustand meldet, gibt ihn zurück statt zu werfen. So bleibt das Aufräumen bestehen.

create or replace function public.hallo_gespraech_anrufen(p_schluessel text, p_kanal text, p_vorgang uuid,
  p_an text default null, p_codex boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_gespraech_mensch(p_schluessel);
  k text;
  ziel text;
  andere text[];
  g public.gespraeche;
begin
  if p_kanal is null then raise exception 'Bitte den Kanal für das Gespräch wählen.'; end if;
  k := public.hallo_kanal(p_kanal);
  if p_vorgang is null then raise exception 'Jeder Anruf braucht eine Vorgangsnummer.'; end if;
  -- Anrufe warten hier aufeinander. Erst danach wird abgeräumt und nach Wiederholung und offenem Gespräch gesucht.
  perform pg_advisory_xact_lock(hashtext('hallo_gespraech_anrufen'));
  perform public.hallo_gespraech_aufraeumen();
  select x.* into g from public.gespraech_vorgaenge v join public.gespraeche x on x.id = v.gespraech_id
    where v.person = t.name and v.vorgang = p_vorgang;
  if found then
    -- "bestehend" genau dann, wenn dieser Vorgang das Gespräch nicht angelegt hat:
    -- der Gegenanruf bei Glare ebenso wie ein zweites Fenster des Anrufers. Name und Nummer zusammen,
    -- denn die Nummer ist je Person eindeutig und beide sehen sie.
    return public.hallo_gespraech_json(g, t.art)
      || case when g.anrufer = t.name and g.vorgang = p_vorgang then '{}'::jsonb else '{"bestehend":true}'::jsonb end;
  end if;
  select array_agg(name order by name) into andere from public.teilnehmer
    where art = 'mensch' and name = any (public.hallo_menschen()) and name <> t.name;
  ziel := coalesce(p_an, case when cardinality(andere) = 1 then andere[1] end);
  if ziel is null then raise exception 'Bitte angeben, wen du anrufst.'; end if;
  if ziel = t.name or not ziel = any(coalesce(andere, '{}')) then raise exception 'Unbekannter Gesprächspartner: %', ziel; end if;
  -- Glare: Wer gleichzeitig dieselbe Person anruft, bekommt das schon offene Gespräch der beiden.
  select * into g from public.gespraeche where status in ('klingelt', 'laeuft') for update;
  if found then
    if t.name in (g.anrufer, g.angerufener) and ziel in (g.anrufer, g.angerufener) then
      insert into public.gespraech_vorgaenge (person, vorgang, gespraech_id) values (t.name, p_vorgang, g.id);
      return public.hallo_gespraech_json(g, t.art) || '{"bestehend":true}';
    end if;
    raise exception 'Gerade läuft schon ein Gespräch.';
  end if;
  insert into public.gespraeche (kanal, anrufer, angerufener, raum, codex, lebenszeichen, vorgang)
    values (k, t.name, ziel, 'hallosaurus-' || k || '-' || gen_random_uuid(),
      case when coalesce(p_codex, false) then array[t.name] else '{}' end,
      jsonb_build_object(t.name, clock_timestamp()), p_vorgang)
    returning * into g;
  insert into public.gespraech_vorgaenge (person, vorgang, gespraech_id) values (t.name, p_vorgang, g.id);
  return public.hallo_gespraech_json(g, t.art);
end $$;

-- Nimmt den Anruf an. Ist er nicht mehr offen, kommt der Endzustand zurück; die App zeigt ihn an.
create or replace function public.hallo_gespraech_annehmen(p_schluessel text, p_kanal text, p_gespraech bigint,
  p_codex boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_gespraech_mensch(p_schluessel);
  g public.gespraeche;
begin
  perform public.hallo_gespraech_aufraeumen(p_gespraech);
  g := public.hallo_gespraech_holen(t, p_kanal, p_gespraech);
  if g.status <> 'klingelt' then return public.hallo_gespraech_json(g, t.art); end if;
  if t.name <> g.angerufener then raise exception 'Annehmen kann nur, wer angerufen wird.'; end if;
  update public.gespraeche set status = 'laeuft', angenommen_am = clock_timestamp(),
      lebenszeichen = lebenszeichen || jsonb_build_object(t.name, clock_timestamp(), g.anrufer, clock_timestamp()),
      codex = case when coalesce(p_codex, false) and not t.name = any(codex) then codex || t.name else codex end,
      revision = revision + 1, geaendert_am = clock_timestamp()
    where id = g.id returning * into g;
  perform public.hallo_gespraech_melden(g, 'begonnen');
  return public.hallo_gespraech_json(g, t.art);
end $$;

create or replace function public.hallo_gespraech_ablehnen(p_schluessel text, p_kanal text, p_gespraech bigint)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_gespraech_mensch(p_schluessel);
  g public.gespraeche;
begin
  perform public.hallo_gespraech_aufraeumen(p_gespraech);
  g := public.hallo_gespraech_holen(t, p_kanal, p_gespraech);
  if g.status <> 'klingelt' then return public.hallo_gespraech_json(g, t.art); end if;
  if t.name <> g.angerufener then raise exception 'Ablehnen kann nur, wer angerufen wird. Der Anrufer legt auf.'; end if;
  update public.gespraeche set status = 'abgelehnt', beendet_am = clock_timestamp(), beendet_von = t.name,
      revision = revision + 1, geaendert_am = clock_timestamp()
    where id = g.id returning * into g;
  return public.hallo_gespraech_json(g, t.art);
end $$;

-- Legt der Anrufer vor dem Annehmen auf, ist der Anruf abgebrochen und erscheint wie bei Teams als
-- verpasster Anruf im Hauptchat.
create or replace function public.hallo_gespraech_auflegen(p_schluessel text, p_kanal text, p_gespraech bigint)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_gespraech_mensch(p_schluessel);
  g public.gespraeche;
  jetzt timestamptz;
begin
  perform public.hallo_gespraech_aufraeumen(p_gespraech);
  g := public.hallo_gespraech_holen(t, p_kanal, p_gespraech);
  jetzt := clock_timestamp();
  if g.status = 'klingelt' then
    update public.gespraeche set status = case when t.name = g.anrufer then 'abgebrochen' else 'abgelehnt' end,
        beendet_am = jetzt, beendet_von = t.name, revision = revision + 1, geaendert_am = jetzt
      where id = g.id returning * into g;
    if g.status = 'abgebrochen' then perform public.hallo_gespraech_melden(g, 'verpasst'); end if;
  elsif g.status = 'laeuft' then
    -- Ein offener „Nur wir“-Abschnitt wird beim Auflegen verworfen.
    update public.gespraeche set status = 'beendet', ende_grund = 'aufgelegt', beendet_am = jetzt, beendet_von = t.name,
        bloecke = bloecke || case when modus = 'nur_wir' then public.hallo_gespraech_block(nur_wir_block, nur_wir_von,
          nur_wir_am, jetzt, 'verworfen', true) else '[]'::jsonb end,
        modus = 'offen', nur_wir_von = null, nur_wir_block = null, nur_wir_am = null, gesperrt = '{}', freigaben = '{}',
        revision = revision + 1, geaendert_am = jetzt
      where id = g.id returning * into g;
    perform public.hallo_gespraech_melden(g, 'beendet');
  end if;
  return public.hallo_gespraech_json(g, t.art);
end $$;

-- Die App gibt während des Gesprächs alle 30 s ein Lebenszeichen. Es klingelt nicht.
create or replace function public.hallo_gespraech_lebenszeichen(p_schluessel text, p_kanal text, p_gespraech bigint)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_gespraech_mensch(p_schluessel);
  g public.gespraeche;
begin
  perform public.hallo_gespraech_aufraeumen(p_gespraech);
  g := public.hallo_gespraech_holen(t, p_kanal, p_gespraech);
  if g.status <> 'laeuft' then return public.hallo_gespraech_json(g, t.art); end if;
  update public.gespraeche set lebenszeichen = lebenszeichen || jsonb_build_object(t.name, clock_timestamp())
    where id = g.id returning * into g;
  return public.hallo_gespraech_json(g, t.art);
end $$;

-- Jeder schaltet nur seinen eigenen Codex zu oder ab, beim Klingeln oder während des Gesprächs.
-- Nach dem Ende kommt der Zustand unverändert zurück.
create or replace function public.hallo_gespraech_codex(p_schluessel text, p_kanal text, p_gespraech bigint, p_an boolean)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_gespraech_mensch(p_schluessel);
  g public.gespraeche;
begin
  if p_an is null then raise exception 'Bitte angeben, ob dein Codex an oder aus sein soll.'; end if;
  perform public.hallo_gespraech_aufraeumen(p_gespraech);
  g := public.hallo_gespraech_holen(t, p_kanal, p_gespraech);
  if g.status not in ('klingelt', 'laeuft') or p_an = (t.name = any(g.codex)) then return public.hallo_gespraech_json(g, t.art); end if;
  update public.gespraeche set codex = case when p_an then codex || t.name else array_remove(codex, t.name) end,
      revision = revision + 1, geaendert_am = clock_timestamp()
    where id = g.id returning * into g;
  return public.hallo_gespraech_json(g, t.art);
end $$;

-- „Nur wir“: starten (einer, mit der Kennung, die die App vergibt), gesperrt (jede App, sobald ihre Wege
-- zu Codex und Mitschrift zu sind), freigeben (beide, erst nach beiden Sperrquittungen), verwerfen (einer).
-- Jede Aktion nennt den Abschnitt in p_block. Wiederholungen ändern nichts, auch nach dem Abschluss.
create or replace function public.hallo_gespraech_nur_wir(p_schluessel text, p_kanal text, p_gespraech bigint,
  p_aktion text, p_block uuid default null) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_gespraech_mensch(p_schluessel);
  g public.gespraeche;
  jetzt timestamptz;
  erledigt text;
begin
  if p_aktion is null or p_aktion not in ('starten', 'gesperrt', 'freigeben', 'verwerfen') then
    raise exception 'Unbekannte Aktion für „Nur wir“: %', coalesce(p_aktion, 'keine');
  end if;
  if p_block is null then raise exception 'Bitte die Kennung des Abschnitts mitgeben.'; end if;
  perform public.hallo_gespraech_aufraeumen(p_gespraech);
  g := public.hallo_gespraech_holen(t, p_kanal, p_gespraech);
  jetzt := clock_timestamp();
  -- Erst der Status, dann der Abschnitt: Ein Ende oder Verwerfen aus dem Aufräumen kommt als Zustand zurück.
  if g.status <> 'laeuft' then return public.hallo_gespraech_json(g, t.art); end if;
  select b->>'status' into erledigt from jsonb_array_elements(g.bloecke) b where b->>'block' = p_block::text;
  if erledigt is not null then
    if p_aktion = 'starten' or erledigt = 'verworfen' or (p_aktion = 'freigeben' and erledigt = 'freigegeben') then
      return public.hallo_gespraech_json(g, t.art);
    end if;
    raise exception 'Dieser Abschnitt ist nicht mehr offen.';
  end if;
  if p_aktion = 'starten' then
    -- Starten beide fast gleichzeitig, gilt der Abschnitt, der zuerst ankam.
    if g.modus = 'nur_wir' then return public.hallo_gespraech_json(g, t.art); end if;
    update public.gespraeche set modus = 'nur_wir', nur_wir_von = t.name, nur_wir_block = p_block,
        nur_wir_am = jetzt, gesperrt = '{}', freigaben = '{}', revision = revision + 1, geaendert_am = jetzt
      where id = g.id returning * into g;
    return public.hallo_gespraech_json(g, t.art);
  end if;
  if g.modus <> 'nur_wir' or p_block is distinct from g.nur_wir_block then
    raise exception 'Dieser Abschnitt ist nicht mehr offen.';
  end if;
  if p_aktion = 'gesperrt' then
    if not t.name = any(g.gesperrt) then
      update public.gespraeche set gesperrt = gesperrt || t.name, revision = revision + 1, geaendert_am = jetzt
        where id = g.id returning * into g;
    end if;
  elsif p_aktion = 'verwerfen' then
    update public.gespraeche set bloecke = bloecke || public.hallo_gespraech_block(nur_wir_block, nur_wir_von,
          nur_wir_am, jetzt, 'verworfen', false),
        modus = 'offen', nur_wir_von = null, nur_wir_block = null, nur_wir_am = null, gesperrt = '{}', freigaben = '{}',
        revision = revision + 1, geaendert_am = jetzt
      where id = g.id returning * into g;
  elsif not t.name = any(g.freigaben) then
    if not (g.anrufer = any(g.gesperrt) and g.angerufener = any(g.gesperrt)) then
      raise exception 'Freigeben geht erst, wenn beide Apps gesperrt haben.';
    end if;
    if cardinality(g.freigaben) + 1 >= 2 then
      update public.gespraeche set bloecke = bloecke || public.hallo_gespraech_block(nur_wir_block, nur_wir_von,
            nur_wir_am, jetzt, 'freigegeben', false),
          modus = 'offen', nur_wir_von = null, nur_wir_block = null, nur_wir_am = null, gesperrt = '{}', freigaben = '{}',
          revision = revision + 1, geaendert_am = jetzt
        where id = g.id returning * into g;
    else
      update public.gespraeche set freigaben = freigaben || t.name, revision = revision + 1, geaendert_am = jetzt
        where id = g.id returning * into g;
    end if;
  end if;
  return public.hallo_gespraech_json(g, t.art);
end $$;

-- Ein Abschnitt im Gesprächsfaden. Wer spricht, folgt aus Schlüssel und Typ:
-- gesprochen = der Mensch selbst, wiedergabe/eigen = „Codex (<Mensch>)“, beitrag = der Claude selbst.
-- Sätze von Mensch und Codex brauchen ihre Sprechzeit. Was zeitlich in einen „Nur wir“-Abschnitt fällt,
-- kommt nur gekennzeichnet und nach Freigabe in den Faden; im Zweifel bleibt es lokal.
create or replace function public.hallo_gespraech_beitrag(p_schluessel text, p_kanal text, p_gespraech bigint,
  p_typ text, p_text text, p_bezug bigint default null, p_block uuid default null,
  p_gesprochen_am timestamptz default null, p_vorgang uuid default null) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  g public.gespraeche;
  b public.gespraech_beitraege;
  blk jsonb;
  wer text;
  wie text;
  jetzt timestamptz;
  zeit timestamptz;
  ende timestamptz;
begin
  perform public.hallo_gespraech_aufraeumen(case when t.art = 'mensch' then p_gespraech end);
  g := public.hallo_gespraech_holen(t, p_kanal, p_gespraech);
  jetzt := clock_timestamp();
  case p_typ
    when 'gesprochen' then
      if t.art <> 'mensch' then raise exception 'Gesprochenes schreibt nur die App eines Menschen.'; end if;
      wer := t.name; wie := 'mensch';
    when 'beitrag' then
      if t.art <> 'claude' then raise exception 'Beiträge schreiben nur die Claudes.'; end if;
      wer := t.name; wie := 'claude';
    when 'wiedergabe', 'eigen' then
      if t.art <> 'mensch' then raise exception 'Codex schreibt nur über die App seines Menschen.'; end if;
      wer := 'Codex (' || t.name || ')'; wie := 'codex';
    else raise exception 'Unbekannter Beitragstyp: %', coalesce(p_typ, 'keiner');
  end case;
  -- Eine Wiederholung liefert nur den eigenen Abschnitt desselben Typs zurück.
  if p_vorgang is not null then
    select * into b from public.gespraech_beitraege
      where gespraech_id = g.id and geschrieben_von = t.name and vorgang = p_vorgang;
    if found then
      if b.typ <> p_typ then raise exception 'Diese Vorgangsnummer gehört zu einem anderen Abschnitt.'; end if;
      return to_jsonb(b) - 'vorgang';
    end if;
  end if;
  -- Erst nach der Wiederholung: Eine schon gespeicherte Codex-Antwort bestätigt sich auch nach dem Abschalten.
  if wie = 'codex' and not t.name = any(g.codex) then
    raise exception 'Dein Codex ist in diesem Gespräch nicht zugeschaltet.';
  end if;
  if coalesce(btrim(p_text), '') = '' then raise exception 'Leerer Abschnitt, nichts gespeichert.'; end if;
  if char_length(btrim(p_text)) > 8000 then raise exception 'Ein Abschnitt hat höchstens 8.000 Zeichen.'; end if;
  if p_typ = 'wiedergabe' then
    if not exists (select 1 from public.gespraech_beitraege x
        where x.id = p_bezug and x.gespraech_id = g.id and x.typ = 'beitrag') then
      raise exception 'Eine Wiedergabe braucht den Claude-Beitrag aus diesem Gespräch, den Codex vorträgt.';
    end if;
    if exists (select 1 from public.gespraech_beitraege x
        where x.gespraech_id = g.id and x.typ = 'wiedergabe' and x.bezug_id = p_bezug) then
      raise exception 'Dieser Claude-Beitrag wurde schon vorgetragen.';
    end if;
  elsif p_bezug is not null then
    raise exception 'Nur eine Wiedergabe hat einen Bezug.';
  end if;
  ende := coalesce(g.beendet_am, jetzt);
  if p_block is null and not (g.status = 'laeuft' or (g.status = 'beendet' and g.beendet_am > jetzt - interval '120 seconds')) then
    raise exception 'Das Gespräch läuft nicht (%).', g.status;
  end if;
  if t.art = 'claude' then
    zeit := jetzt;
  else
    if p_gesprochen_am is null then raise exception 'Ohne Sprechzeit bleibt der Satz lokal.'; end if;
    if p_gesprochen_am < g.angerufen_am - interval '1 minute' or p_gesprochen_am > ende + interval '30 seconds' then
      raise exception 'Die Sprechzeit passt nicht zum Gespräch. Der Satz bleibt lokal.';
    end if;
    zeit := least(p_gesprochen_am, ende);
  end if;
  if p_block is not null then
    if p_typ <> 'gesprochen' then raise exception 'Ein „Nur wir“-Abschnitt enthält nur Gesprochenes.'; end if;
    select x into blk from jsonb_array_elements(g.bloecke) x
      where x->>'block' = p_block::text and x->>'status' = 'freigegeben';
    if blk is null then raise exception 'Dieser „Nur wir“-Abschnitt ist nicht freigegeben.'; end if;
    if p_gesprochen_am < (blk->>'von_am')::timestamptz - interval '5 seconds'
      or p_gesprochen_am > (blk->>'bis_am')::timestamptz + interval '5 seconds' then
      raise exception 'Die Sprechzeit passt nicht zu diesem „Nur wir“-Abschnitt.';
    end if;
    -- Der Spielraum von 5 s darf nicht in einen Nachbarn reichen: Liegt die Zeit in einem anderen Abschnitt
    -- (etwa einem verworfenen) oder im gerade laufenden, bleibt der Satz lokal.
    if exists (select 1 from jsonb_array_elements(g.bloecke) x where x->>'block' <> p_block::text
        and p_gesprochen_am between (x->>'von_am')::timestamptz and (x->>'bis_am')::timestamptz)
      or (g.modus = 'nur_wir' and p_gesprochen_am >= g.nur_wir_am) then
      raise exception 'Die Sprechzeit liegt in einem anderen „Nur wir“-Abschnitt. Der Satz bleibt lokal.';
    end if;
    zeit := least(greatest(zeit, (blk->>'von_am')::timestamptz), (blk->>'bis_am')::timestamptz);
  else
    -- Was Mensch oder Codex in einem privaten Abschnitt sagten, kommt nie ungekennzeichnet in den Faden.
    -- Um jeden Abschnitt liegt ein Schutzrand von 2 s für Uhr und Segmentgrenzen.
    if t.art = 'mensch' then
      if g.modus = 'nur_wir' and zeit >= g.nur_wir_am - interval '2 seconds' then
        raise exception 'Nur wir läuft: Dieser Abschnitt bleibt lokal.';
      end if;
      if g.status = 'beendet' and exists (select 1 from jsonb_array_elements(g.bloecke) x
          where x->>'status' = 'verworfen' and (x->>'ende')::boolean) then
        raise exception 'Das Gespräch endete in „Nur wir“: Dieser Abschnitt bleibt lokal.';
      end if;
      if exists (select 1 from jsonb_array_elements(g.bloecke) x
          where zeit between (x->>'von_am')::timestamptz - interval '2 seconds' and (x->>'bis_am')::timestamptz + interval '2 seconds') then
        raise exception 'Dieser Abschnitt fällt in einen „Nur wir“-Abschnitt. Er kommt nur gekennzeichnet in den Faden.';
      end if;
    end if;
  end if;
  if t.art = 'mensch' and g.status = 'laeuft' then
    update public.gespraeche set lebenszeichen = lebenszeichen || jsonb_build_object(t.name, jetzt) where id = g.id;
  end if;
  insert into public.gespraech_beitraege (gespraech_id, kanal, typ, art, sprecher, geschrieben_von, inhalt,
      bezug_id, block, vorgang, gesprochen_am)
    values (g.id, g.kanal, p_typ, wie, wer, t.name, btrim(p_text), p_bezug, p_block, p_vorgang, zeit)
    returning * into b;
  return to_jsonb(b) - 'vorgang';
end $$;

-- Gespräch und Faden ab einer Nummer, älteste zuerst. Menschen und ihre Claudes lesen.
create or replace function public.hallo_gespraech_lesen(p_schluessel text, p_kanal text, p_gespraech bigint,
  p_nach_id bigint default 0, p_anzahl int default 200) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  g public.gespraeche;
begin
  perform public.hallo_gespraech_aufraeumen();
  g := public.hallo_gespraech_holen(t, p_kanal, p_gespraech, false);
  return jsonb_build_object('gespraech', public.hallo_gespraech_json(g, t.art), 'beitraege', coalesce((
    select jsonb_agg(to_jsonb(x) - 'vorgang' order by x.id) from (
      select * from public.gespraech_beitraege b where b.gespraech_id = g.id and b.id > coalesce(p_nach_id, 0)
      order by b.id limit least(greatest(coalesce(p_anzahl, 200), 1), 500)) x), '[]'::jsonb));
end $$;

-- Das offene Gespräch dieser Person, sonst null. Für Menschen in jedem Kanal, für Claudes nur im eigenen.
create or replace function public.hallo_gespraech_aktuell(p_schluessel text, p_kanal text default null) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  person text := public.hallo_gespraech_person(t);
  k text := public.hallo_gespraech_kanal(t, p_kanal);
  g public.gespraeche;
begin
  perform public.hallo_gespraech_aufraeumen();
  select * into g from public.gespraeche
    where status in ('klingelt', 'laeuft') and person in (anrufer, angerufener) and (k is null or kanal = k);
  if not found then return null; end if;
  return public.hallo_gespraech_json(g, t.art);
end $$;

-- Frühere Gespräche, neueste zuerst, für den Verlauf in der Anruf-App. Menschen ohne Kanal sehen alle,
-- Claudes nur den eigenen.
create or replace function public.hallo_gespraech_liste(p_schluessel text, p_kanal text, p_vor_id bigint default null,
  p_anzahl int default 20) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  person text := public.hallo_gespraech_person(t);
  k text := public.hallo_gespraech_kanal(t, p_kanal);
begin
  if t.art = 'mensch' and nullif(btrim(p_kanal), '') is not null then k := public.hallo_kanal(p_kanal); end if;
  perform public.hallo_gespraech_aufraeumen();
  return coalesce((select jsonb_agg(public.hallo_gespraech_json(x, t.art) order by x.id desc) from (
    select * from public.gespraeche g where (k is null or g.kanal = k)
      and person in (g.anrufer, g.angerufener) and (p_vor_id is null or g.id < p_vor_id)
    order by g.id desc limit least(greatest(coalesce(p_anzahl, 20), 1), 100)) x), '[]'::jsonb);
end $$;

-- Für die Edge Function gespraech-token: Der Anrufer bekommt Raum und Namen ab dem Klingeln,
-- der Angerufene erst nach dem Annehmen. Muss ablehnen, darum wirft diese Funktion.
create or replace function public.hallo_gespraech_zugang(p_schluessel text, p_kanal text, p_gespraech bigint)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_gespraech_mensch(p_schluessel);
  g public.gespraeche;
begin
  perform public.hallo_gespraech_aufraeumen(p_gespraech);
  g := public.hallo_gespraech_holen(t, p_kanal, p_gespraech, false);
  if g.status not in ('klingelt', 'laeuft') then raise exception 'Das Gespräch ist vorbei (%).', g.status; end if;
  if g.status = 'klingelt' and t.name <> g.anrufer then raise exception 'Erst annehmen, dann beitreten.'; end if;
  return jsonb_build_object('gespraech_id', g.id, 'raum', g.raum, 'name', t.name, 'status', g.status);
end $$;

-- Klingel: ein Thema für alle Kanäle. Nur Nummern, den Inhalt holt jede App mit ihrem Schlüssel.
create or replace function public.hallo_gespraech_klingeln() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare gid bigint;
begin
  if tg_table_name = 'gespraech_beitraege' then
    gid := new.gespraech_id;
  else
    gid := new.id;
    -- Lebenszeichen allein klingeln nicht.
    if tg_op = 'UPDATE' and new.status is not distinct from old.status and new.modus is not distinct from old.modus
      and new.freigaben is not distinct from old.freigaben and new.gesperrt is not distinct from old.gesperrt
      and new.bloecke is not distinct from old.bloecke and new.codex is not distinct from old.codex then
      return null;
    end if;
  end if;
  begin
    perform realtime.send(jsonb_build_object('tabelle', tg_table_name, 'id', new.id, 'gespraech_id', gid),
      'neu', 'hallosaurus-anruf', false);
  exception when others then
    null; -- Ohne Klingel gleichen die Apps über hallo_gespraech_aktuell ab.
  end;
  return null;
end $$;

drop trigger if exists hallo_gespraech_klingel on public.gespraeche;
create trigger hallo_gespraech_klingel after insert or update on public.gespraeche
for each row execute function public.hallo_gespraech_klingeln();
drop trigger if exists hallo_gespraech_beitrag_klingel on public.gespraech_beitraege;
create trigger hallo_gespraech_beitrag_klingel after insert on public.gespraech_beitraege
for each row execute function public.hallo_gespraech_klingeln();

revoke all on function
  public.hallo_gespraech_person(public.teilnehmer),
  public.hallo_gespraech_kanal(public.teilnehmer, text),
  public.hallo_gespraech_json(public.gespraeche, text),
  public.hallo_gespraech_block(uuid, text, timestamptz, timestamptz, text, boolean),
  public.hallo_gespraech_zuletzt(jsonb, timestamptz),
  public.hallo_gespraech_aeltestes(jsonb, text, text, timestamptz),
  public.hallo_gespraech_still_ende(public.gespraeche),
  public.hallo_gespraech_melden(public.gespraeche, text),
  public.hallo_gespraech_aufraeumen(bigint),
  public.hallo_gespraech_holen(public.teilnehmer, text, bigint, boolean),
  public.hallo_gespraech_mensch(text),
  public.hallo_gespraech_klingeln()
  from public, anon, authenticated;
revoke all on function
  public.hallo_gespraech_anrufen(text, text, uuid, text, boolean),
  public.hallo_gespraech_annehmen(text, text, bigint, boolean),
  public.hallo_gespraech_ablehnen(text, text, bigint),
  public.hallo_gespraech_auflegen(text, text, bigint),
  public.hallo_gespraech_lebenszeichen(text, text, bigint),
  public.hallo_gespraech_codex(text, text, bigint, boolean),
  public.hallo_gespraech_nur_wir(text, text, bigint, text, uuid),
  public.hallo_gespraech_beitrag(text, text, bigint, text, text, bigint, uuid, timestamptz, uuid),
  public.hallo_gespraech_lesen(text, text, bigint, bigint, int),
  public.hallo_gespraech_aktuell(text, text),
  public.hallo_gespraech_liste(text, text, bigint, int),
  public.hallo_gespraech_zugang(text, text, bigint)
  from public;
grant execute on function
  public.hallo_gespraech_anrufen(text, text, uuid, text, boolean),
  public.hallo_gespraech_annehmen(text, text, bigint, boolean),
  public.hallo_gespraech_ablehnen(text, text, bigint),
  public.hallo_gespraech_auflegen(text, text, bigint),
  public.hallo_gespraech_lebenszeichen(text, text, bigint),
  public.hallo_gespraech_codex(text, text, bigint, boolean),
  public.hallo_gespraech_nur_wir(text, text, bigint, text, uuid),
  public.hallo_gespraech_beitrag(text, text, bigint, text, text, bigint, uuid, timestamptz, uuid),
  public.hallo_gespraech_lesen(text, text, bigint, bigint, int),
  public.hallo_gespraech_aktuell(text, text),
  public.hallo_gespraech_liste(text, text, bigint, int),
  public.hallo_gespraech_zugang(text, text, bigint)
  to anon, authenticated;
notify pgrst, 'reload schema';
