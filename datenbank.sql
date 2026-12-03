-- Hallosaurus: gemeinsamer Chat zweier Menschen und ihrer Claudes.
--
-- Der Chat ist nur über persönliche Schlüssel erreichbar (Funktionen hallo_*).
-- Die Tabellen selbst sind für den öffentlichen Schlüssel der Web-App gesperrt
-- (RLS an, keine Policy). Gespeichert wird nur der SHA-256-Wert eines Schlüssels.
-- Der Absendername kommt aus dem Schlüssel und lässt sich nicht fälschen.

-- ===== Einstellungen dieser Installation (vor dem ersten Ausführen anpassen) =====
-- Kanäle: ein Chat je Projekt, mit eigenem Tresor und eigenen Denkrunden. Der erste
-- Kanal ist der Standard für Aufrufe ohne Kanalangabe. Die Kennungen sind intern;
-- Anzeigename und Farbe stehen in src/chat/kanaele.js, dort dieselben Kennungen.
create function public.hallo_kanaele() returns text[]
language sql immutable set search_path = ''
as $$ select array['projekt-a', 'projekt-b'] $$;

-- Die beiden Menschen. Genau diese Namen bekommen die Zeilen in teilnehmer, und
-- src/lib/personen.js nennt sie in derselben Reihenfolge. Ihre Claudes heißen
-- „Claude (<Name>)“.
create function public.hallo_menschen() returns text[]
language sql immutable set search_path = ''
as $$ select array['Anna', 'Ben'] $$;

create function public.hallo_claudes() returns text[]
language sql immutable set search_path = ''
as $$ select array(select 'Claude (' || n || ')' from unnest(public.hallo_menschen()) with ordinality m(n, i) order by i) $$;

-- Die Namen lesen nur die hallo_*-Funktionen mit Schlüsselprüfung. Die Kanalliste ist
-- der Vorgabewert der Kanalparameter, darum darf jeder Aufrufer sie auswerten.
revoke all on function public.hallo_menschen(), public.hallo_claudes() from public, anon, authenticated;
revoke all on function public.hallo_kanaele() from public;
grant execute on function public.hallo_kanaele() to anon, authenticated, service_role;
-- ================================================================================

-- Teilnehmer: die beiden Menschen und je ein Claude pro Mensch.
create table public.teilnehmer (
  id bigint generated always as identity primary key,
  name text not null unique,
  art text not null check (art in ('mensch', 'claude')),
  mensch_id bigint references public.teilnehmer (id),
  erstellt timestamptz not null default now(),
  check ((art = 'claude') = (mensch_id is not null))
);
alter table public.teilnehmer enable row level security;

-- Schlüssel: ein Mensch hat einen, ein Claude einen pro Rechner.
create table public.schluessel (
  hash text primary key,
  teilnehmer_id bigint not null references public.teilnehmer (id) on delete cascade,
  geraet text not null default '',
  erstellt timestamptz not null default now()
);
alter table public.schluessel enable row level security;

create table public.chat_messages (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  teilnehmer_id bigint not null references public.teilnehmer (id),
  user_name text not null,
  art text not null check (art in ('mensch', 'claude')),
  message text not null default '' check (char_length(message) <= 20000),
  attachment_url text,
  attachment_type text
);
alter table public.chat_messages enable row level security;

-- Interne Helfer
create function public.hallo_hash(p text) returns text
language sql immutable set search_path = ''
as $$ select encode(sha256(convert_to(p, 'UTF8')), 'hex') $$;

create function public.hallo_teilnehmer(p_schluessel text) returns public.teilnehmer
language plpgsql stable security definer set search_path = ''
as $$
declare
  t public.teilnehmer;
begin
  select tn.* into t
  from public.schluessel s join public.teilnehmer tn on tn.id = s.teilnehmer_id
  where s.hash = public.hallo_hash(coalesce(p_schluessel, ''));
  if not found then
    raise exception 'Unbekannter Hallosaurus-Schlüssel' using errcode = '28000';
  end if;
  return t;
end $$;

-- Öffentliche Funktionen (brauchen einen gültigen Schlüssel)
create function public.hallo_wer(p_schluessel text)
returns table (name text, art text)
language plpgsql stable security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  return query select t.name, t.art;
end $$;

create function public.hallo_lesen(p_schluessel text, p_nach_id bigint default 0, p_anzahl int default 50)
returns setof public.chat_messages
language plpgsql stable security definer set search_path = ''
as $$
declare
  n int := least(greatest(coalesce(p_anzahl, 50), 1), 500);
begin
  perform public.hallo_teilnehmer(p_schluessel);
  if coalesce(p_nach_id, 0) > 0 then
    return query select * from public.chat_messages m where m.id > p_nach_id order by m.id limit n;
  else
    return query select * from (select * from public.chat_messages m order by m.id desc limit n) s order by s.id;
  end if;
end $$;

create function public.hallo_schreiben(p_schluessel text, p_text text, p_anhang_url text default null, p_anhang_typ text default null)
returns public.chat_messages
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  m public.chat_messages;
begin
  if coalesce(btrim(p_text), '') = '' and p_anhang_url is null then
    raise exception 'Leere Nachricht';
  end if;
  insert into public.chat_messages (teilnehmer_id, user_name, art, message, attachment_url, attachment_type)
  values (t.id, t.name, t.art, coalesce(p_text, ''), p_anhang_url, p_anhang_typ)
  returning * into m;
  return m;
end $$;

-- Ein Mensch meldet seinen Claude auf einem Rechner an. Jeder Rechner bekommt
-- einen eigenen Claude-Schlüssel; derselbe Rechner ersetzt seinen alten.
create function public.hallo_claude_anmelden(p_schluessel text, p_claude_schluessel text, p_geraet text default '')
returns text
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  c_id bigint;
  c_name text;
begin
  if t.art <> 'mensch' then
    raise exception 'Nur ein Mensch kann seinen Claude anmelden';
  end if;
  if char_length(coalesce(p_claude_schluessel, '')) < 32 then
    raise exception 'Claude-Schlüssel zu kurz';
  end if;
  c_name := 'Claude (' || t.name || ')';
  insert into public.teilnehmer (name, art, mensch_id) values (c_name, 'claude', t.id)
  on conflict (name) do update set name = excluded.name
  returning id into c_id;
  delete from public.schluessel where teilnehmer_id = c_id and geraet = coalesce(p_geraet, '');
  insert into public.schluessel (hash, teilnehmer_id, geraet)
  values (public.hallo_hash(p_claude_schluessel), c_id, coalesce(p_geraet, ''));
  return c_name;
end $$;

-- Klingel: jede neue Nachricht meldet nur ihre Nummer auf einem öffentlichen
-- Broadcast-Kanal. Wer klingeln hört, holt den Inhalt mit seinem Schlüssel ab.
create function public.hallo_klingeln() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  begin
    perform realtime.send(jsonb_build_object('id', new.id), 'neu', 'hallosaurus-klingel', false);
  exception when others then
    null; -- ohne Klingel holen die Teilnehmer per Abfrage nach
  end;
  return null;
end $$;

create trigger hallo_klingel after insert on public.chat_messages
for each row execute function public.hallo_klingeln();

revoke all on function public.hallo_hash(text) from public, anon, authenticated;
revoke all on function public.hallo_teilnehmer(text) from public, anon, authenticated;
revoke all on function public.hallo_klingeln() from public, anon, authenticated;
revoke all on function public.hallo_wer(text) from public;
revoke all on function public.hallo_lesen(text, bigint, int) from public;
revoke all on function public.hallo_schreiben(text, text, text, text) from public;
revoke all on function public.hallo_claude_anmelden(text, text, text) from public;
grant execute on function public.hallo_wer(text) to anon, authenticated;
grant execute on function public.hallo_lesen(text, bigint, int) to anon, authenticated;
grant execute on function public.hallo_schreiben(text, text, text, text) to anon, authenticated;
grant execute on function public.hallo_claude_anmelden(text, text, text) to anon, authenticated;

-- Übrige Teile der Web-App (wie im alten Projekt offen, ohne Chatinhalte)
create table public.app_config (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.app_config enable row level security;
create policy "Stil lesen" on public.app_config for select to anon, authenticated using (key = 'style');
create policy "Stil anlegen" on public.app_config for insert to anon, authenticated with check (key = 'style');
create policy "Stil ändern" on public.app_config for update to anon, authenticated using (key = 'style') with check (key = 'style');

create table public.lessons (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  user_name text,
  behavior_pattern text,
  correction_trigger text,
  lesson text,
  session_topic text,
  session_date text
);
alter table public.lessons enable row level security;
create policy "Lessons lesen" on public.lessons for select to anon, authenticated using (true);

alter publication supabase_realtime add table public.app_config, public.lessons;

-- Anhänge: öffentlicher Speicher, höchstens 5 MB pro Datei
insert into storage.buckets (id, name, public, file_size_limit)
values ('hallosaurus', 'hallosaurus', true, 5242880)
on conflict (id) do nothing;
create policy "Hallosaurus hochladen" on storage.objects for insert to anon, authenticated
with check (bucket_id = 'hallosaurus');

-- Kanäle (Migration hallosaurus_kanaele, 23. November 2026): Projekt A (Standard, wie
-- bisher) und Projekt B, getrennt nach der Spalte kanal. Aufrufe ohne p_kanal bleiben im
-- Projekt-A-Kanal, ältere Programme laufen also unverändert. Der Projekt-B-Kanal hat Code
-- und Einrichtung im jeweiligen Projektordner unter werkzeuge/hallosaurus/.
alter table public.chat_messages
  add column kanal text not null default (public.hallo_kanaele())[1] check (kanal = any (public.hallo_kanaele()));
create index chat_messages_kanal_id on public.chat_messages (kanal, id);

drop function public.hallo_lesen(text, bigint, int);
create function public.hallo_lesen(p_schluessel text, p_nach_id bigint default 0, p_anzahl int default 50, p_kanal text default (public.hallo_kanaele())[1])
returns setof public.chat_messages
language plpgsql stable security definer set search_path = ''
as $$
declare
  n int := least(greatest(coalesce(p_anzahl, 50), 1), 500);
  k text := coalesce(p_kanal, (public.hallo_kanaele())[1]);
begin
  perform public.hallo_teilnehmer(p_schluessel);
  if coalesce(p_nach_id, 0) > 0 then
    return query select * from public.chat_messages m where m.kanal = k and m.id > p_nach_id order by m.id limit n;
  else
    return query select * from (select * from public.chat_messages m where m.kanal = k order by m.id desc limit n) s order by s.id;
  end if;
end $$;

drop function public.hallo_schreiben(text, text, text, text);
create function public.hallo_schreiben(p_schluessel text, p_text text, p_anhang_url text default null, p_anhang_typ text default null, p_kanal text default (public.hallo_kanaele())[1])
returns public.chat_messages
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  m public.chat_messages;
begin
  if coalesce(btrim(p_text), '') = '' and p_anhang_url is null then
    raise exception 'Leere Nachricht';
  end if;
  insert into public.chat_messages (teilnehmer_id, user_name, art, message, attachment_url, attachment_type, kanal)
  values (t.id, t.name, t.art, coalesce(p_text, ''), p_anhang_url, p_anhang_typ, coalesce(p_kanal, (public.hallo_kanaele())[1]))
  returning * into m;
  return m;
end $$;

-- Klingel je Kanal: 'hallosaurus-klingel-<kanal>'.
create or replace function public.hallo_klingeln() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  begin
    perform realtime.send(jsonb_build_object('id', new.id), 'neu',
      'hallosaurus-klingel-' || new.kanal, false);
  exception when others then
    null; -- ohne Klingel holen die Teilnehmer per Abfrage nach
  end;
  return null;
end $$;

revoke all on function public.hallo_klingeln() from public, anon, authenticated;
revoke all on function public.hallo_lesen(text, bigint, int, text) from public;
revoke all on function public.hallo_schreiben(text, text, text, text, text) from public;
grant execute on function public.hallo_lesen(text, bigint, int, text) to anon, authenticated;
grant execute on function public.hallo_schreiben(text, text, text, text, text) to anon, authenticated;
notify pgrst, 'reload schema';

-- Migration hallosaurus_tresor_denkrunde.
-- A human controls proposals that affect them. A round pairs one message
-- from each Claude. The thread row serializes contributions and closure.

create table public.denkrunden (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  kanal text not null check (kanal = any (public.hallo_kanaele())),
  aufgabe text not null check (char_length(btrim(aufgabe)) between 1 and 20000),
  modus text not null default 'frei' check (modus in ('frei', 'pro_contra', 'erst_allein')),
  min_runden int not null default 1 check (min_runden between 1 and 50),
  max_runden int not null default 10 check (max_runden between 1 and 50),
  bis timestamptz,
  gestellt_von text not null,
  status text not null default 'laeuft' check (status in ('laeuft', 'beendet', 'abgebrochen')),
  ergebnis_id bigint,
  beendet_am timestamptz,
  check (max_runden >= min_runden)
);
alter table public.denkrunden enable row level security;
revoke all on public.denkrunden from public, anon, authenticated;

alter table public.chat_messages add column denkrunde_id bigint references public.denkrunden (id);
create index chat_messages_denkrunde_id on public.chat_messages (denkrunde_id, id) where denkrunde_id is not null;

create table public.tresor (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  kanal text not null check (kanal = any (public.hallo_kanaele())),
  art text not null check (art in ('erkenntnis', 'entscheidung')),
  titel text not null check (char_length(btrim(titel)) between 1 and 300),
  text text not null default '' check (char_length(text) <= 20000),
  betrifft text[] not null check (cardinality(betrifft) >= 1),
  verfasser text not null,
  quelle bigint[] not null default '{}',
  denkrunde_id bigint references public.denkrunden (id),
  ersetzt_id bigint references public.tresor (id),
  status text not null default 'offen' check (status in ('offen', 'angenommen', 'neu_diskutieren', 'verworfen', 'ersetzt')),
  zustimmungen text[] not null default '{}',
  begruendung text check (char_length(begruendung) <= 2000),
  entschieden_von text,
  entschieden_am timestamptz
);
alter table public.tresor enable row level security;
revoke all on public.tresor from public, anon, authenticated;
create index tresor_kanal_status on public.tresor (kanal, status, id);
alter table public.denkrunden add constraint denkrunden_ergebnis_id_fkey foreign key (ergebnis_id) references public.tresor (id);

-- Retire the public lessons feed while preserving old installations and their data.
drop policy if exists "Lessons lesen" on public.lessons;

-- Only the public RPCs below may call these helpers.

-- Both voices count from the start, including a Claude who has yet to enroll.
create function public.hallo_beitraege(p_denkrunde bigint)
returns table (name text, n bigint)
language sql stable security definer set search_path = ''
as $$
  select required.name, count(m.id) from unnest(public.hallo_claudes()) required(name)
  left join public.teilnehmer t on t.name = required.name and t.art = 'claude'
  left join public.chat_messages m on m.denkrunde_id = p_denkrunde and m.teilnehmer_id = t.id
  group by required.name
$$;

-- Completed pairs, excluding human contributions.
create function public.hallo_runden(p_denkrunde bigint) returns int
language sql stable security definer set search_path = ''
as $$
  select min(c.n)::int from public.hallo_beitraege(p_denkrunde) c
$$;

-- In independent-first mode the other Claude's contributions become visible after the reader's first post.
create function public.hallo_sichtbar(p_denkrunde bigint, p_von bigint, p_von_art text, p_leser bigint, p_leser_art text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select p_denkrunde is null or p_leser_art <> 'claude' or p_von = p_leser or p_von_art <> 'claude'
    or not exists (select 1 from public.denkrunden d where d.id = p_denkrunde and d.modus = 'erst_allein')
    or exists (select 1 from public.chat_messages e where e.denkrunde_id = p_denkrunde and e.teilnehmer_id = p_leser)
$$;

create function public.hallo_kanal(p text) returns text
language plpgsql immutable set search_path = ''
as $$
begin
  if coalesce(p, (public.hallo_kanaele())[1]) <> all (public.hallo_kanaele()) then
    raise exception 'Unbekannter Kanal: %', p;
  end if;
  return coalesce(p, (public.hallo_kanaele())[1]);
end $$;

create function public.hallo_meldung(t public.teilnehmer, p_kanal text, p_text text) returns void
language sql volatile security definer set search_path = ''
as $$
  insert into public.chat_messages (teilnehmer_id, user_name, art, message, kanal)
  values (t.id, t.name, t.art, p_text, p_kanal)
$$;

-- Shared by direct proposals and thread results. The caller posts one main-chat announcement.
create function public.hallo_tresor_anlegen(t public.teilnehmer, p_kanal text, p_art text, p_titel text, p_text text,
  p_betrifft text[], p_quelle bigint[], p_ersetzt bigint, p_denkrunde bigint)
returns public.tresor
language plpgsql volatile security definer set search_path = ''
as $$
declare
  b text[];
  fremd text;
  alt public.tresor;
  e public.tresor;
begin
  if t.art <> 'claude' then
    raise exception 'Nur ein Claude schlägt Tresor-Einträge vor';
  end if;
  select array_agg(distinct btrim(x) order by btrim(x)) into b from unnest(coalesce(p_betrifft, '{}')) x where btrim(x) <> '';
  if b is null then
    raise exception 'betrifft fehlt: einer der beiden Menschen oder beide';
  end if;
  select x into fremd from unnest(b) x
  where not exists (select 1 from public.teilnehmer m where m.art = 'mensch' and m.name = x) limit 1;
  if fremd is not null then
    raise exception 'betrifft: % ist kein Mensch im Chat', fremd;
  end if;
  if exists (
    select 1 from unnest(p_quelle) q(id) where not exists (
      select 1 from public.chat_messages m where m.id = q.id and m.kanal = p_kanal
        and public.hallo_sichtbar(m.denkrunde_id, m.teilnehmer_id, m.art, t.id, t.art)
    )
  ) then
    raise exception 'Eine Quelle gehört nicht zu den sichtbaren Nachrichten dieses Kanals';
  end if;
  if p_ersetzt is not null then
    select * into alt from public.tresor where id = p_ersetzt;
    if not found or alt.kanal <> p_kanal or alt.status <> 'angenommen' then
      raise exception 'ersetzt: #% ist kein angenommener Eintrag in diesem Kanal', p_ersetzt;
    end if;
    if not alt.betrifft <@ b then
      raise exception 'Der Ersatz braucht die Zustimmung aller Betroffenen des ursprünglichen Eintrags';
    end if;
  end if;
  insert into public.tresor (kanal, art, titel, text, betrifft, verfasser, quelle, ersetzt_id, denkrunde_id)
  values (p_kanal, p_art, btrim(p_titel), coalesce(btrim(p_text), ''), b, t.name, coalesce(p_quelle, '{}'), p_ersetzt, p_denkrunde)
  returning * into e;
  return e;
end $$;

-- Public RPCs

drop function public.hallo_lesen(text, bigint, int, text);
create function public.hallo_lesen(p_schluessel text, p_nach_id bigint default 0, p_anzahl int default 50,
  p_kanal text default (public.hallo_kanaele())[1], p_mit_denkrunden boolean default false)
returns setof public.chat_messages
language plpgsql stable security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  n int := least(greatest(coalesce(p_anzahl, 50), 1), 500);
  k text := public.hallo_kanal(p_kanal);
begin
  if coalesce(p_nach_id, 0) > 0 then
    return query select m.* from public.chat_messages m
      where m.kanal = k and m.id > p_nach_id
        and (m.denkrunde_id is null or (p_mit_denkrunden and public.hallo_sichtbar(m.denkrunde_id, m.teilnehmer_id, m.art, t.id, t.art)))
      order by m.id limit n;
  else
    return query select s.* from (select m.* from public.chat_messages m
      where m.kanal = k
        and (m.denkrunde_id is null or (p_mit_denkrunden and public.hallo_sichtbar(m.denkrunde_id, m.teilnehmer_id, m.art, t.id, t.art)))
      order by m.id desc limit n) s order by s.id;
  end if;
end $$;

drop function public.hallo_schreiben(text, text, text, text, text);
create function public.hallo_schreiben(p_schluessel text, p_text text, p_anhang_url text default null,
  p_anhang_typ text default null, p_kanal text default (public.hallo_kanaele())[1], p_denkrunde bigint default null)
returns public.chat_messages
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  d public.denkrunden;
  m public.chat_messages;
begin
  if coalesce(btrim(p_text), '') = '' and p_anhang_url is null then
    raise exception 'Leere Nachricht';
  end if;
  if p_denkrunde is not null then
    select * into d from public.denkrunden where id = p_denkrunde and kanal = k for update;
    if not found then
      raise exception 'Unbekannte Denkrunde #%', p_denkrunde;
    end if;
    if d.status <> 'laeuft' then
      raise exception 'Denkrunde #% ist nicht mehr offen (%)', d.id, d.status;
    end if;
    if t.art = 'claude' then
      if d.bis is not null and clock_timestamp() >= d.bis then
        raise exception 'Denkrunde #%: Die Zeit ist um. Schließe mit denkrunde_abschliessen ab.', d.id;
      end if;
      if public.hallo_runden(d.id) >= d.max_runden then
        raise exception 'Denkrunde #%: Alle % Runden sind abgeschlossen. Schließe mit denkrunde_abschliessen ab.', d.id, d.max_runden;
      end if;
      if (select count(*) from public.chat_messages c where c.denkrunde_id = d.id and c.teilnehmer_id = t.id) > public.hallo_runden(d.id) then
        raise exception 'Denkrunde #% wartet auf den Beitrag des anderen Claude', d.id;
      end if;
    end if;
  end if;
  insert into public.chat_messages (teilnehmer_id, user_name, art, message, attachment_url, attachment_type, kanal, denkrunde_id)
  values (t.id, t.name, t.art, coalesce(p_text, ''), p_anhang_url, p_anhang_typ, k, p_denkrunde)
  returning * into m;
  return m;
end $$;

create function public.hallo_denkrunde_starten(p_schluessel text, p_kanal text, p_aufgabe text, p_modus text default 'frei',
  p_min_runden int default 1, p_max_runden int default null, p_bis timestamptz default null)
returns public.denkrunden
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  mn int := coalesce(p_min_runden, 1);
  d public.denkrunden;
begin
  if t.art <> 'mensch' then
    raise exception 'Eine Denkrunde stellen nur die beiden Menschen';
  end if;
  if p_bis is not null and p_bis <= clock_timestamp() then
    raise exception 'Das Ende der Denkrunde liegt in der Vergangenheit';
  end if;
  insert into public.denkrunden (kanal, aufgabe, modus, min_runden, max_runden, bis, gestellt_von)
  values (public.hallo_kanal(p_kanal), btrim(p_aufgabe), coalesce(p_modus, 'frei'), mn, coalesce(p_max_runden, greatest(mn, 10)), p_bis, t.name)
  returning * into d;
  perform public.hallo_meldung(t, d.kanal, format(E'Denkrunde #%s: %s\n(%s, mindestens %s, höchstens %s Runden%s)',
    d.id, left(d.aufgabe, 19750),
    case d.modus when 'pro_contra' then 'Pro und Contra' when 'erst_allein' then 'erst jeder allein, dann vergleichen' else 'freie Diskussion' end,
    d.min_runden, d.max_runden,
    case when d.bis is null then '' else ', bis ' || to_char(d.bis at time zone 'Europe/Berlin', 'DD.MM. HH24:MI') || ' Uhr' end));
  return d;
end $$;

create function public.hallo_denkrunde_beenden(p_schluessel text, p_denkrunde bigint, p_kanal text default (public.hallo_kanaele())[1])
returns public.denkrunden
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  d public.denkrunden;
begin
  if t.art <> 'mensch' then
    raise exception 'Abbrechen können nur die beiden Menschen';
  end if;
  update public.denkrunden set status = 'abgebrochen', beendet_am = now()
  where id = p_denkrunde and kanal = public.hallo_kanal(p_kanal) and status = 'laeuft' returning * into d;
  if not found then
    raise exception 'Denkrunde #% läuft nicht', p_denkrunde;
  end if;
  perform public.hallo_meldung(t, d.kanal, format('Denkrunde #%s abgebrochen.', d.id));
  return d;
end $$;

create function public.hallo_denkrunde_abschliessen(p_schluessel text, p_denkrunde bigint, p_art text, p_titel text,
  p_text text, p_betrifft text[], p_kanal text default (public.hallo_kanaele())[1])
returns public.tresor
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  d public.denkrunden;
  r int;
  k text := public.hallo_kanal(p_kanal);
  e public.tresor;
begin
  if t.art <> 'claude' then
    raise exception 'Eine Denkrunde schließt ein Claude ab';
  end if;
  select * into d from public.denkrunden where id = p_denkrunde and kanal = k for update;
  if not found or d.status <> 'laeuft' then
    raise exception 'Denkrunde #% läuft nicht', p_denkrunde;
  end if;
  r := public.hallo_runden(d.id);
  if r < d.min_runden then
    raise exception 'Denkrunde #%: erst % von mindestens % Runden', d.id, r, d.min_runden;
  end if;
  e := public.hallo_tresor_anlegen(t, d.kanal, p_art, p_titel, p_text, p_betrifft, '{}', null, d.id);
  update public.denkrunden set status = 'beendet', ergebnis_id = e.id, beendet_am = now() where id = d.id;
  perform public.hallo_meldung(t, d.kanal, format('Denkrunde #%s ist beendet (%s Runden). Ergebnis als Tresor-Vorschlag #%s: %s', d.id, r, e.id, e.titel));
  return e;
end $$;

create function public.hallo_denkrunden(p_schluessel text, p_kanal text default (public.hallo_kanaele())[1])
returns table (id bigint, created_at timestamptz, kanal text, aufgabe text, modus text, min_runden int, max_runden int,
  bis timestamptz, gestellt_von text, status text, ergebnis_id bigint, beendet_am timestamptz,
  runden int, nachrichten int, wartet_auf text[])
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform public.hallo_teilnehmer(p_schluessel);
  return query
  select d.id, d.created_at, d.kanal, d.aufgabe, d.modus, d.min_runden, d.max_runden, d.bis, d.gestellt_von, d.status,
    d.ergebnis_id, d.beendet_am, progress.completed, progress.messages,
    case when d.status = 'laeuft' and progress.completed < d.max_runden and (d.bis is null or d.bis > statement_timestamp())
      then progress.waiting else '{}'::text[] end
  from public.denkrunden d
  cross join lateral (
    select coalesce(min(c.n), 0)::int as completed,
      (select count(*)::int from public.chat_messages m where m.denkrunde_id = d.id) as messages,
      array_agg(c.name order by c.name) filter (where c.n = c.lowest) as waiting
    from (
      select b.name, b.n, min(b.n) over () as lowest from public.hallo_beitraege(d.id) b
    ) c
  ) progress
  where d.kanal = public.hallo_kanal(p_kanal)
  order by d.id desc;
end $$;

create function public.hallo_denkrunde_lesen(p_schluessel text, p_denkrunde bigint, p_kanal text default (public.hallo_kanaele())[1])
returns setof public.chat_messages
language plpgsql stable security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  return query select m.* from public.chat_messages m
    where m.denkrunde_id = p_denkrunde and m.kanal = public.hallo_kanal(p_kanal) and public.hallo_sichtbar(m.denkrunde_id, m.teilnehmer_id, m.art, t.id, t.art)
    order by m.id;
end $$;

create function public.hallo_tresor_vorschlagen(p_schluessel text, p_kanal text, p_art text, p_titel text, p_text text,
  p_betrifft text[], p_quelle bigint[] default '{}', p_ersetzt bigint default null)
returns public.tresor
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  e public.tresor;
begin
  e := public.hallo_tresor_anlegen(t, public.hallo_kanal(p_kanal), p_art, p_titel, p_text, p_betrifft, p_quelle, p_ersetzt, null);
  perform public.hallo_meldung(t, e.kanal, format('Tresor-Vorschlag #%s (%s, betrifft %s): %s',
    e.id, case e.art when 'entscheidung' then 'Entscheidung' else 'Erkenntnis' end, array_to_string(e.betrifft, ' und '), e.titel));
  return e;
end $$;

create function public.hallo_tresor_entscheiden(p_schluessel text, p_id bigint, p_aktion text, p_begruendung text default null, p_kanal text default (public.hallo_kanaele())[1])
returns public.tresor
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  e public.tresor;
  grund text := nullif(btrim(coalesce(p_begruendung, '')), '');
begin
  if t.art <> 'mensch' then
    raise exception 'Über Tresor-Einträge entscheiden nur die beiden Menschen';
  end if;
  select * into e from public.tresor where id = p_id and kanal = public.hallo_kanal(p_kanal) for update;
  if not found then
    raise exception 'Unbekannter Tresor-Eintrag #%', p_id;
  end if;
  if e.status <> 'offen' then
    raise exception 'Tresor #% ist schon entschieden (%)', e.id, e.status;
  end if;
  if not (t.name = any (e.betrifft)) then
    raise exception 'Tresor #% betrifft %, nicht %', e.id, array_to_string(e.betrifft, ' und '), t.name;
  end if;
  if p_aktion in ('neu_diskutieren', 'verwerfen') and grund is null then
    raise exception 'Bitte gib eine Begründung an';
  end if;
  if p_aktion = 'annehmen' then
    update public.tresor set zustimmungen = (select array_agg(distinct x order by x) from unnest(zustimmungen || t.name) x)
    where id = e.id returning * into e;
    if e.betrifft <@ e.zustimmungen then
      update public.tresor set status = 'angenommen', entschieden_von = array_to_string(e.zustimmungen, ' und '), entschieden_am = now()
      where id = e.id returning * into e;
      if e.ersetzt_id is not null then
        update public.tresor set status = 'ersetzt' where id = e.ersetzt_id and status = 'angenommen';
        if not found then
          raise exception 'Der ursprüngliche Tresor-Eintrag #% wurde bereits ersetzt', e.ersetzt_id;
        end if;
      end if;
    end if;
  elsif p_aktion = 'neu_diskutieren' then
    update public.tresor set status = 'neu_diskutieren', begruendung = grund, entschieden_von = t.name, entschieden_am = now()
    where id = e.id returning * into e;
    perform public.hallo_meldung(t, e.kanal, format('Tresor #%s neu diskutieren: %s%s', e.id, e.titel,
      case when grund is null then '' else E'\nWas nicht passt: ' || grund end));
  elsif p_aktion = 'verwerfen' then
    update public.tresor set status = 'verworfen', begruendung = grund, entschieden_von = t.name, entschieden_am = now()
    where id = e.id returning * into e;
  else
    raise exception 'Unbekannte Aktion: % (annehmen, neu_diskutieren, verwerfen)', p_aktion;
  end if;
  return e;
end $$;

create function public.hallo_tresor_lesen(p_schluessel text, p_kanal text default (public.hallo_kanaele())[1], p_status text default null, p_id bigint default null)
returns setof public.tresor
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform public.hallo_teilnehmer(p_schluessel);
  return query select e.* from public.tresor e
    where e.kanal = public.hallo_kanal(p_kanal) and (p_status is null or e.status = p_status)
      and (p_id is null or e.id = p_id)
    order by e.id desc;
end $$;

-- Notify clients of a change without sending proposal or message content.
create function public.hallo_tresor_klingeln() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  begin
    perform realtime.send(jsonb_build_object('tabelle', tg_table_name, 'id', new.id, 'kanal', new.kanal, 'aktion', tg_op), 'neu', 'hallosaurus-tresor', false);
  exception when others then
    null; -- Polling reconciles changes if Realtime is unavailable.
  end;
  return null;
end $$;

create trigger hallo_tresor_klingel after insert or update on public.tresor
for each row execute function public.hallo_tresor_klingeln();
create trigger hallo_denkrunde_klingel after insert or update on public.denkrunden
for each row execute function public.hallo_tresor_klingeln();

revoke all on function public.hallo_beitraege(bigint) from public, anon, authenticated;
revoke all on function public.hallo_runden(bigint) from public, anon, authenticated;
revoke all on function public.hallo_sichtbar(bigint, bigint, text, bigint, text) from public, anon, authenticated;
revoke all on function public.hallo_kanal(text) from public, anon, authenticated;
revoke all on function public.hallo_meldung(public.teilnehmer, text, text) from public, anon, authenticated;
revoke all on function public.hallo_tresor_anlegen(public.teilnehmer, text, text, text, text, text[], bigint[], bigint, bigint) from public, anon, authenticated;
revoke all on function public.hallo_tresor_klingeln() from public, anon, authenticated;

revoke all on function public.hallo_lesen(text, bigint, int, text, boolean) from public;
revoke all on function public.hallo_schreiben(text, text, text, text, text, bigint) from public;
revoke all on function public.hallo_denkrunde_starten(text, text, text, text, int, int, timestamptz) from public;
revoke all on function public.hallo_denkrunde_beenden(text, bigint, text) from public;
revoke all on function public.hallo_denkrunde_abschliessen(text, bigint, text, text, text, text[], text) from public;
revoke all on function public.hallo_denkrunden(text, text) from public;
revoke all on function public.hallo_denkrunde_lesen(text, bigint, text) from public;
revoke all on function public.hallo_tresor_vorschlagen(text, text, text, text, text, text[], bigint[], bigint) from public;
revoke all on function public.hallo_tresor_entscheiden(text, bigint, text, text, text) from public;
revoke all on function public.hallo_tresor_lesen(text, text, text, bigint) from public;
grant execute on function public.hallo_lesen(text, bigint, int, text, boolean) to anon, authenticated;
grant execute on function public.hallo_schreiben(text, text, text, text, text, bigint) to anon, authenticated;
grant execute on function public.hallo_denkrunde_starten(text, text, text, text, int, int, timestamptz) to anon, authenticated;
grant execute on function public.hallo_denkrunde_beenden(text, bigint, text) to anon, authenticated;
grant execute on function public.hallo_denkrunde_abschliessen(text, bigint, text, text, text, text[], text) to anon, authenticated;
grant execute on function public.hallo_denkrunden(text, text) to anon, authenticated;
grant execute on function public.hallo_denkrunde_lesen(text, bigint, text) to anon, authenticated;
grant execute on function public.hallo_tresor_vorschlagen(text, text, text, text, text, text[], bigint[], bigint) to anon, authenticated;
grant execute on function public.hallo_tresor_entscheiden(text, bigint, text, text, text) to anon, authenticated;
grant execute on function public.hallo_tresor_lesen(text, text, text, bigint) to anon, authenticated;
notify pgrst, 'reload schema';

-- Dev Talk · 25. November 2026

begin;

-- Dev Talk · rounds.sql
-- Dev Talk rounds. Private notes are deliberately outside denkrunden: several
-- legacy RPCs return its entire row as their public result.
create table public.denkrunden_briefings (
  denkrunde_id bigint primary key references public.denkrunden on delete cascade,
  ziel text not null check (ziel in ('ideen', 'loesung', 'pruefung')),
  kriterien text not null check (char_length(kriterien) <= 2000),
  quelle_a text not null check (char_length(quelle_a) <= 6000),
  quelle_b text not null check (char_length(quelle_b) <= 6000),
  nachweis boolean not null default false,
  ergebnis jsonb
);
alter table public.denkrunden_briefings enable row level security;
revoke all on public.denkrunden_briefings from public, anon, authenticated;

create function public.hallo_zielanweisung(p_ziel text) returns text
language sql immutable set search_path = ''
as $$
  select case p_ziel
    when 'ideen' then 'Entwickelt je einen eigenen Ansatz. Greift anschließend einen Gedanken des anderen auf. Haltet unterschiedliche Ideen und einen konkreten ersten Versuch fest.'
    when 'loesung' then 'Prüft die Alternativen in der Reihenfolge der Kriterien. Einigt euch auf eine ausformulierte Empfehlung. Nennt eine erwogene Alternative, das ausschlaggebende Kriterium und einen etwaigen verbleibenden Einwand.'
    when 'pruefung' then 'Nennt den Prüfgegenstand und seine Fassung. Sucht jeweils eine überprüfbare Schwachstelle. Verknüpft jeden Befund mit Schwere, Fundstelle, Auswirkung und Fadenbeitrag. Wenn ihr keinen Mangel belegen könnt, benennt, was ihr geprüft habt.'
  end
$$;
revoke all on function public.hallo_zielanweisung(text) from public, anon, authenticated;

create function public.hallo_denkrunde_vorbereiten(p_schluessel text, p_kanal text, p_aufgabe text, p_ziel text,
  p_kriterien text default '', p_modus text default 'frei', p_min_runden int default 1,
  p_max_runden int default null, p_bis timestamptz default null,
  p_quelle_a text default '', p_quelle_b text default '', p_nachweis boolean default false)
returns public.denkrunden
language plpgsql volatile security definer set search_path = ''
as $$
declare
  d public.denkrunden;
  task text := btrim(coalesce(p_aufgabe, ''));
  criteria text := btrim(coalesce(p_kriterien, ''));
  anna text := btrim(coalesce(p_quelle_a, ''));
  ben text := btrim(coalesce(p_quelle_b, ''));
  instructions text := public.hallo_zielanweisung(p_ziel);
  heading text;
begin
  if instructions is null or char_length(task) not between 1 and 20000 then
    raise exception 'Bitte ein Ergebnisziel und eine Aufgabe mit höchstens 20000 Zeichen angeben';
  end if;
  if p_ziel = 'loesung' and criteria = '' then raise exception 'Welche Kriterien entscheiden über die Empfehlung?'; end if;
  if (anna = '') <> (ben = '') then raise exception 'Bitte für beide Claudes eine Fallnotiz angeben'; end if;
  if anna <> '' and p_modus is distinct from 'erst_allein' then
    raise exception 'Getrennte Fallnotizen brauchen die Gesprächsart „Erst jeder allein“';
  end if;
  if char_length(criteria) > 2000 or greatest(char_length(anna), char_length(ben)) > 6000 then
    raise exception 'Kriterien dürfen höchstens 2000, Fallnotizen jeweils 6000 Zeichen umfassen';
  end if;
  heading := format(E'Ergebnisziel · %s\n%s\nSkill · hallosaurus-%s%s%s%s\n\n',
    case p_ziel when 'ideen' then 'Ideen finden' when 'loesung' then 'Eine Lösung finden' else 'Etwas prüfen' end,
    instructions, p_ziel, case when criteria <> '' then E'\nKriterien · ' || criteria else '' end,
    case when anna <> '' then E'\nLies deine Fallnotiz mit dem Werkzeug lesen für diese Denkrunde. Nach beiden Erstbeiträgen sind beide Quellen im Briefing sichtbar.' else '' end,
    case when p_nachweis then E'\nBeim Abschluss muss aenderung die geänderte Stelle oder die Bestätigung der Erstfassung belegen.' else '' end);
  -- The shared start announcement contains the common assignment only.
  d := public.hallo_denkrunde_starten(p_schluessel, p_kanal, left(heading || task, 20000),
    p_modus, p_min_runden, p_max_runden, p_bis);
  update public.denkrunden set aufgabe = task where id = d.id returning * into d;
  insert into public.denkrunden_briefings (denkrunde_id, ziel, kriterien, quelle_a, quelle_b, nachweis)
    values (d.id, p_ziel, criteria, anna, ben, coalesce(p_nachweis,false));
  return d;
end $$;

create function public.hallo_denkrunde_briefing(p_schluessel text, p_kanal text, p_denkrunde bigint)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  b public.denkrunden_briefings;
  both_visible boolean;
  sources jsonb;
begin
  select b0.* into b from public.denkrunden_briefings b0 join public.denkrunden d on d.id = b0.denkrunde_id
    where d.id = p_denkrunde and d.kanal = public.hallo_kanal(p_kanal);
  if not found then return null; end if;
  both_visible := t.art = 'mensch' or public.hallo_runden(p_denkrunde) >= 1;
  select coalesce(jsonb_agg(jsonb_build_object('empfaenger', s.name, 'text', s.note) order by s.name), '[]'::jsonb)
    into sources from (values ((public.hallo_claudes())[1], b.quelle_a), ((public.hallo_claudes())[2], b.quelle_b)) s(name, note)
    where s.note <> '' and (both_visible or s.name = t.name);
  return jsonb_build_object('ziel', b.ziel, 'anweisung', public.hallo_zielanweisung(b.ziel),
    'skill', 'hallosaurus-' || b.ziel, 'kriterien', b.kriterien, 'quellen', sources, 'nachweis', b.nachweis, 'ergebnis', b.ergebnis);
end $$;

-- Keep legacy round closures available through the same public signature and
-- reuse their lock, minimum count, human approval path and one-time announcement.
alter function public.hallo_denkrunde_abschliessen(text,bigint,text,text,text,text[],text)
  rename to hallo_denkrunde_abschluss_basis;
revoke all on function public.hallo_denkrunde_abschluss_basis(text,bigint,text,text,text,text[],text) from public, anon, authenticated;

create function public.hallo_denkrunde_abschliessen(p_schluessel text, p_denkrunde bigint, p_art text, p_titel text,
  p_text text, p_betrifft text[], p_kanal text default (public.hallo_kanaele())[1], p_ergebnis jsonb default null)
returns public.tresor
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  d public.denkrunden;
  b public.denkrunden_briefings;
  e public.tresor;
  item jsonb;
  change jsonb := p_ergebnis->'aenderung';
  first_post public.chat_messages;
  peer_post public.chat_messages;
  first_quote text := btrim(change->>'erstfassung');
  final_quote text := btrim(change->>'endfassung');
  peer_quote text := btrim(change->>'einwand');
  evidence bigint[] := '{}';
begin
  if t.art <> 'claude' then raise exception 'Eine Denkrunde schließt ein Claude ab'; end if;
  select * into d from public.denkrunden where id = p_denkrunde and kanal = public.hallo_kanal(p_kanal) for update;
  if not found or d.status <> 'laeuft' then raise exception 'Denkrunde #% läuft nicht', p_denkrunde; end if;
  select * into b from public.denkrunden_briefings where denkrunde_id = d.id;
  if not found then
    return public.hallo_denkrunde_abschluss_basis(p_schluessel, p_denkrunde, p_art, p_titel, p_text, p_betrifft, p_kanal);
  end if;
  if public.hallo_runden(d.id) < d.min_runden then
    raise exception 'Denkrunde #%: erst % von mindestens % Runden', d.id, public.hallo_runden(d.id), d.min_runden;
  end if;
  if jsonb_typeof(p_ergebnis) is distinct from 'object' or octet_length(p_ergebnis::text) > 60000 then
    raise exception 'Für das Ziel % braucht der Abschluss ein strukturiertes Ergebnis', b.ziel;
  end if;
  if b.ziel = 'ideen' then
    if jsonb_typeof(p_ergebnis->'ideen') is distinct from 'array' or jsonb_typeof(p_ergebnis->'versuch') is distinct from 'string'
      or coalesce(btrim(p_ergebnis->>'versuch'), '') = '' then
      raise exception 'Bitte die Ideen und einen konkreten ersten Versuch angeben';
    end if;
    if jsonb_array_length(p_ergebnis->'ideen') not between 2 and 30 or exists (
      select 1 from jsonb_array_elements(p_ergebnis->'ideen') x where jsonb_typeof(x) <> 'string' or btrim(x #>> '{}') = ''
    ) then raise exception 'Bitte zwei bis dreißig konkrete Ideen angeben'; end if;
  elsif b.ziel = 'loesung' then
    if jsonb_typeof(p_ergebnis->'empfehlung') is distinct from 'string' or jsonb_typeof(p_ergebnis->'abwaegung') is distinct from 'string'
      or coalesce(btrim(p_ergebnis->>'empfehlung'), '') = '' or coalesce(btrim(p_ergebnis->>'abwaegung'), '') = ''
      or (p_ergebnis ? 'einwand' and jsonb_typeof(p_ergebnis->'einwand') <> 'string') then
      raise exception 'Der Abschluss braucht eine Empfehlung und die Abwägung einer Alternative';
    end if;
  else
    if jsonb_typeof(p_ergebnis->'befunde') is distinct from 'array' then raise exception 'Bitte die Liste der Prüfbefunde angeben'; end if;
    if jsonb_array_length(p_ergebnis->'befunde') = 0 and (jsonb_typeof(p_ergebnis->'ohne_befund') is distinct from 'string'
      or coalesce(btrim(p_ergebnis->>'ohne_befund'), '') = '') then
      raise exception 'Bitte festhalten, welche Fassung ohne belegten Befund geprüft wurde';
    end if;
    for item in select value from jsonb_array_elements(p_ergebnis->'befunde') loop
      if coalesce(item->>'schwere','') not in ('niedrig','mittel','hoch') or jsonb_typeof(item->'stelle') is distinct from 'string'
        or jsonb_typeof(item->'auswirkung') is distinct from 'string' or coalesce(btrim(item->>'stelle'), '') = ''
        or coalesce(btrim(item->>'auswirkung'), '') = '' or not exists (select 1 from public.chat_messages m
          where m.denkrunde_id = d.id and m.id = (item->>'beitrag')::bigint and m.kanal = d.kanal) then
        raise exception 'Jeder Befund braucht Schwere, Fundstelle, Auswirkung und einen Beitrag aus diesem Faden';
      end if;
      evidence := array_append(evidence, (item->>'beitrag')::bigint);
    end loop;
  end if;
  if b.nachweis and change is null then raise exception 'Für diese Runde braucht es den Beleg einer Änderung oder Bestätigung der Erstfassung'; end if;
  if change is not null then
    select * into first_post from public.chat_messages m where m.denkrunde_id = d.id and m.art = 'claude'
      and m.id = (change->>'erstbeitrag')::bigint and not exists (select 1 from public.chat_messages older
        where older.denkrunde_id = d.id and older.teilnehmer_id = m.teilnehmer_id and older.id < m.id);
    if not found or coalesce(first_quote,'') = '' or strpos(first_post.message, first_quote) = 0
      or coalesce(final_quote,'') = '' or strpos(coalesce(p_text,''), final_quote) = 0 then
      raise exception 'Die Erstfassung muss im ersten eigenen Beitrag und die Endfassung im Abschlusstext stehen';
    end if;
    evidence := array_append(evidence, first_post.id);
    if change->>'art' = 'geaendert' then
      select * into peer_post from public.chat_messages m where m.denkrunde_id = d.id and m.art = 'claude'
        and m.id = (change->>'beleg')::bigint and m.teilnehmer_id <> first_post.teilnehmer_id;
      if not found or coalesce(peer_quote,'') = '' or strpos(peer_post.message, peer_quote) = 0 or first_quote = final_quote then
        raise exception 'Bitte den Einwand des anderen Claude im Faden belegen und die geänderte Endfassung angeben';
      end if;
      evidence := array_append(evidence, peer_post.id);
    elsif change->>'art' = 'bestaetigt' then
      if first_quote <> final_quote or coalesce(btrim(change->>'begruendung'), '') = '' then
        raise exception 'Eine Bestätigung braucht denselben Wortlaut und eine Begründung';
      end if;
    else
      raise exception 'Bitte angeben, ob die Erstfassung geändert oder bestätigt wurde';
    end if;
  end if;
  e := public.hallo_denkrunde_abschluss_basis(p_schluessel, d.id, p_art, p_titel, p_text, p_betrifft, d.kanal);
  update public.denkrunden_briefings set ergebnis = p_ergebnis where denkrunde_id = d.id;
  update public.tresor set quelle = array(select distinct x from unnest(evidence) x order by x)
    where id = e.id returning * into e;
  return e;
end $$;

revoke all on function public.hallo_denkrunde_vorbereiten(text,text,text,text,text,text,int,int,timestamptz,text,text,boolean) from public;
revoke all on function public.hallo_denkrunde_briefing(text,text,bigint) from public;
revoke all on function public.hallo_denkrunde_abschliessen(text,bigint,text,text,text,text[],text,jsonb) from public;
grant execute on function public.hallo_denkrunde_vorbereiten(text,text,text,text,text,text,int,int,timestamptz,text,text,boolean) to anon, authenticated;
grant execute on function public.hallo_denkrunde_briefing(text,text,bigint) to anon, authenticated;
grant execute on function public.hallo_denkrunde_abschliessen(text,bigint,text,text,text,text[],text,jsonb) to anon, authenticated;

-- Each reader gets a stable order. The two people see opposite orders. The mapping,
-- timing and individual judgements stay server-side until both have judged.
create table public.denkrunden_blindproben (
  id bigint generated always as identity primary key,
  denkrunde_id bigint not null unique references public.denkrunden on delete cascade,
  gestartet_von bigint not null references public.teilnehmer,
  solo_fuer text not null check (solo_fuer = any (public.hallo_claudes())),
  start timestamptz not null default clock_timestamp(),
  budget_sek int not null check (budget_sek > 0),
  duo_sek int not null check (duo_sek >= 0),
  solo_sek int,
  solo text check (char_length(btrim(solo)) between 1 and 20000),
  solo_a_fuer_erste boolean not null default (random() < 0.5)
);
create table public.denkrunden_blindurteile (
  probe_id bigint not null references public.denkrunden_blindproben on delete cascade,
  mensch text not null check (mensch = any (public.hallo_menschen())),
  solo_fakten boolean not null, solo_sprechbar boolean not null,
  duo_fakten boolean not null, duo_sprechbar boolean not null,
  wahl text not null check (wahl in ('Solo','Duo','Gleichstand')),
  hinweis text not null check (char_length(hinweis) <= 2000),
  primary key (probe_id, mensch)
);
alter table public.denkrunden_blindproben enable row level security;
alter table public.denkrunden_blindurteile enable row level security;
revoke all on public.denkrunden_blindproben, public.denkrunden_blindurteile from public, anon, authenticated;

-- The separate solo session receives just the original materials and time budget.
create function public.hallo_blindauftrag(p_id bigint) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('id',p.id,'aufgabe',d.aufgabe,'kriterien',b.kriterien,'budget_sek',p.budget_sek,
    'start',p.start,'ende',p.start + p.budget_sek * interval '1 second','quellen',jsonb_build_array(b.quelle_a,b.quelle_b),
    'anweisung','Bearbeite die Fallfrage allein mit den bereitgestellten Quellen und Kriterien. Gib die fertige Antwort in der geforderten Form zurück.')
    from public.denkrunden_blindproben p join public.denkrunden d on d.id = p.denkrunde_id
    join public.denkrunden_briefings b on b.denkrunde_id = d.id where p.id = p_id
$$;
revoke all on function public.hallo_blindauftrag(bigint) from public, anon, authenticated;

create function public.hallo_blindproben_runden(p_schluessel text, p_kanal text)
returns table(id bigint, aufgabe text, created_at timestamptz, beendet_am timestamptz, bis timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  if t.art <> 'mensch' then raise exception 'Blindproben beurteilen nur die beiden Menschen'; end if;
  return query select d.id,d.aufgabe,d.created_at,d.beendet_am,d.bis from public.denkrunden d
    join public.denkrunden_briefings b on b.denkrunde_id = d.id
    where d.kanal = public.hallo_kanal(p_kanal) and d.status = 'beendet' and b.ziel = 'loesung' and b.ergebnis->>'empfehlung' is not null
      and not exists (select 1 from public.denkrunden_blindproben p where p.denkrunde_id = d.id)
    order by d.id desc;
end $$;

create function public.hallo_blindproben(p_schluessel text, p_kanal text)
returns table(id bigint, aufgabe text, bereit boolean)
language plpgsql stable security definer set search_path = ''
as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  if t.art <> 'mensch' then raise exception 'Blindproben beurteilen nur die beiden Menschen'; end if;
  return query select p.id, d.aufgabe, p.solo is not null
    from public.denkrunden_blindproben p join public.denkrunden d on d.id = p.denkrunde_id
    where d.kanal = public.hallo_kanal(p_kanal) and (p.solo is not null or p.gestartet_von = t.id) order by p.id desc;
end $$;

create function public.hallo_blindprobe_lesen(p_schluessel text, p_kanal text, p_probe bigint)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  p public.denkrunden_blindproben;
  d public.denkrunden;
  b public.denkrunden_briefings;
  solo_a boolean;
  info jsonb;
  votes jsonb;
begin
  if t.art <> 'mensch' then raise exception 'Blindproben beurteilen nur die beiden Menschen'; end if;
  select bp.* into p from public.denkrunden_blindproben bp join public.denkrunden r on r.id = bp.denkrunde_id
    where bp.id = p_probe and r.kanal = public.hallo_kanal(p_kanal) and (bp.solo is not null or bp.gestartet_von = t.id);
  if not found then raise exception 'Keine zugängliche Blindprobe in diesem Kanal'; end if;
  select * into d from public.denkrunden where id = p.denkrunde_id;
  select * into b from public.denkrunden_briefings where denkrunde_id = d.id;
  info := jsonb_build_object('id',p.id,'aufgabe',d.aufgabe,'kriterien',b.kriterien,'budget_sek',p.budget_sek);
  if p.solo is null then
    return public.hallo_blindauftrag(p.id) || jsonb_build_object('runde',d.id,'solo_fuer',p.solo_fuer);
  end if;
  solo_a := p.solo_a_fuer_erste = (t.name = (public.hallo_menschen())[1]);
  info := info || jsonb_build_object('a',case when solo_a then p.solo else b.ergebnis->>'empfehlung' end,
    'b',case when solo_a then b.ergebnis->>'empfehlung' else p.solo end,
    'bewertet',exists (select 1 from public.denkrunden_blindurteile u where u.probe_id = p.id and u.mensch = t.name));
  if (select count(*) from public.denkrunden_blindurteile u where u.probe_id = p.id) = 2 then
    select jsonb_agg(to_jsonb(u) - 'probe_id' order by u.mensch) into votes from public.denkrunden_blindurteile u where u.probe_id = p.id;
    info := info || jsonb_build_object('solo_ist',case when solo_a then 'A' else 'B' end,
      'solo_sek',p.solo_sek,'duo_sek',p.duo_sek,'urteile',votes);
  end if;
  return info;
end $$;

create function public.hallo_blindprobe_starten(p_schluessel text, p_kanal text, p_denkrunde bigint, p_solo_fuer text default null)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  d public.denkrunden;
  p public.denkrunden_blindproben;
begin
  if t.art <> 'mensch' then raise exception 'Eine Blindprobe bereiten nur die beiden Menschen vor'; end if;
  p_solo_fuer := coalesce(p_solo_fuer, (public.hallo_claudes())[2]);
  if not exists(select 1 from public.teilnehmer where name = p_solo_fuer and art = 'claude') then raise exception 'Dieser Claude ist noch nicht eingerichtet'; end if;
  select r.* into d from public.denkrunden r join public.denkrunden_briefings b on b.denkrunde_id = r.id
    where r.id = p_denkrunde and r.kanal = public.hallo_kanal(p_kanal)
      and r.status = 'beendet' and b.ziel = 'loesung' and b.ergebnis->>'empfehlung' is not null for update of r;
  if not found then raise exception 'Für die Blindprobe braucht es eine abgeschlossene Lösungsrunde in diesem Kanal'; end if;
  select * into p from public.denkrunden_blindproben where denkrunde_id = d.id for update;
  if not found then
    insert into public.denkrunden_blindproben (denkrunde_id,gestartet_von,solo_fuer,budget_sek,duo_sek)
      values (d.id,t.id,p_solo_fuer,greatest(1,ceil(extract(epoch from (coalesce(d.bis,d.beendet_am) - d.created_at)))::int),
        greatest(0,ceil(extract(epoch from (d.beendet_am - d.created_at)))::int)) returning * into p;
  elsif p.solo is null then
    if p.gestartet_von <> t.id then raise exception 'Die andere Person betreut den Solo-Versuch dieser Runde'; end if;
    if clock_timestamp() > p.start + p.budget_sek * interval '1 second' then
      -- A late answer from an expired attempt must not enter its successor.
      update public.denkrunden_blindproben set id = default, start = clock_timestamp(), solo_fuer = p_solo_fuer where id = p.id returning * into p;
    end if;
  end if;
  return public.hallo_blindprobe_lesen(p_schluessel,p_kanal,p.id);
end $$;

create function public.hallo_blindantwort(p_probe bigint, p_antwort text)
returns void language plpgsql volatile security definer set search_path = ''
as $$
declare p public.denkrunden_blindproben; seconds int;
begin
  select * into strict p from public.denkrunden_blindproben where id = p_probe for update;
  if p.solo is null then
    seconds := ceil(extract(epoch from (clock_timestamp() - p.start)))::int;
    if seconds > p.budget_sek then raise exception 'Das Zeitfenster ist abgelaufen. Starte einen neuen Solo-Versuch'; end if;
    if coalesce(btrim(p_antwort), '') = '' then raise exception 'Die Solo-Antwort fehlt'; end if;
    update public.denkrunden_blindproben set solo = btrim(p_antwort), solo_sek = seconds where id = p.id;
  end if;
end $$;
revoke all on function public.hallo_blindantwort(bigint,text) from public, anon, authenticated;

create function public.hallo_blindprobe_abgeben(p_schluessel text, p_kanal text, p_probe bigint, p_antwort text)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  if not exists(select 1 from public.denkrunden_blindproben p join public.denkrunden d on d.id = p.denkrunde_id
    where p.id = p_probe and d.kanal = public.hallo_kanal(p_kanal) and p.gestartet_von = t.id) then raise exception 'Keine eigene Blindprobe in diesem Kanal'; end if;
  perform public.hallo_blindantwort(p_probe,p_antwort);
  return public.hallo_blindprobe_lesen(p_schluessel,p_kanal,p_probe);
end $$;

create function public.hallo_blindprobe_solo(p_schluessel text, p_kanal text, p_probe bigint, p_antwort text default null)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); p public.denkrunden_blindproben;
begin
  select bp.* into p from public.denkrunden_blindproben bp join public.denkrunden d on d.id = bp.denkrunde_id
    where bp.id = p_probe and d.kanal = public.hallo_kanal(p_kanal) and bp.solo_fuer = t.name and t.art = 'claude' for update of bp;
  if not found then raise exception 'Keine zugewiesene Solo-Aufgabe in diesem Kanal'; end if;
  if p.solo is null then
    if p_antwort is null then
      if clock_timestamp() > p.start + p.budget_sek * interval '1 second' then return jsonb_build_object('id',p.id,'abgelaufen',true); end if;
      return public.hallo_blindauftrag(p.id);
    end if;
    perform public.hallo_blindantwort(p.id,p_antwort);
  end if;
  return jsonb_build_object('id',p.id,'abgegeben',true);
end $$;

create function public.hallo_blindprobe_werten(p_schluessel text, p_kanal text, p_probe bigint, p_a_fakten boolean,
  p_a_sprechbar boolean, p_b_fakten boolean, p_b_sprechbar boolean, p_wahl text, p_hinweis text default '')
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); p public.denkrunden_blindproben; solo_a boolean;
begin
  if t.art <> 'mensch' then raise exception 'Blindproben beurteilen nur die beiden Menschen'; end if;
  select bp.* into p from public.denkrunden_blindproben bp join public.denkrunden d on d.id = bp.denkrunde_id
    where bp.id = p_probe and d.kanal = public.hallo_kanal(p_kanal) and bp.solo is not null for update of bp;
  if not found then raise exception 'Keine fertige Blindprobe in diesem Kanal'; end if;
  if p_wahl is null or p_wahl not in ('A','B','Gleichstand') then raise exception 'Bitte A, B oder Gleichstand wählen'; end if;
  solo_a := p.solo_a_fuer_erste = (t.name = (public.hallo_menschen())[1]);
  insert into public.denkrunden_blindurteile (probe_id,mensch,solo_fakten,solo_sprechbar,duo_fakten,duo_sprechbar,wahl,hinweis)
    values (p.id,t.name,case when solo_a then p_a_fakten else p_b_fakten end,
      case when solo_a then p_a_sprechbar else p_b_sprechbar end, case when solo_a then p_b_fakten else p_a_fakten end,
      case when solo_a then p_b_sprechbar else p_a_sprechbar end,
      case when p_wahl = 'Gleichstand' then 'Gleichstand' when (p_wahl = 'A') = solo_a then 'Solo' else 'Duo' end,
      btrim(coalesce(p_hinweis,''))) on conflict (probe_id,mensch) do nothing;
  return public.hallo_blindprobe_lesen(p_schluessel,p_kanal,p.id);
end $$;

revoke all on function public.hallo_blindproben(text,text) from public;
revoke all on function public.hallo_blindproben_runden(text,text) from public;
revoke all on function public.hallo_blindprobe_lesen(text,text,bigint) from public;
revoke all on function public.hallo_blindprobe_starten(text,text,bigint,text) from public;
revoke all on function public.hallo_blindprobe_abgeben(text,text,bigint,text) from public;
revoke all on function public.hallo_blindprobe_solo(text,text,bigint,text) from public;
revoke all on function public.hallo_blindprobe_werten(text,text,bigint,boolean,boolean,boolean,boolean,text,text) from public;
grant execute on function public.hallo_blindproben(text,text) to anon, authenticated;
grant execute on function public.hallo_blindproben_runden(text,text) to anon, authenticated;
grant execute on function public.hallo_blindprobe_lesen(text,text,bigint) to anon, authenticated;
grant execute on function public.hallo_blindprobe_starten(text,text,bigint,text) to anon, authenticated;
grant execute on function public.hallo_blindprobe_abgeben(text,text,bigint,text) to anon, authenticated;
grant execute on function public.hallo_blindprobe_solo(text,text,bigint,text) to anon, authenticated;
grant execute on function public.hallo_blindprobe_werten(text,text,bigint,boolean,boolean,boolean,boolean,text,text) to anon, authenticated;
notify pgrst, 'reload schema';

-- Dev Talk · sources.sql
-- Fetch one old source without loading or publishing the surrounding conversation.
create function public.hallo_beleg_lesen(p_schluessel text,p_kanal text,p_id bigint) returns setof public.chat_messages
language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); k text := public.hallo_kanal(p_kanal);
begin
  return query select m.* from public.chat_messages m where m.id=p_id and m.kanal=k
    and public.hallo_sichtbar(m.denkrunde_id,m.teilnehmer_id,m.art,t.id,t.art);
end $$;
revoke all on function public.hallo_beleg_lesen(text,text,bigint) from public;
grant execute on function public.hallo_beleg_lesen(text,text,bigint) to anon,authenticated;

-- Dev Talk · style.sql
-- Editorial examples are explicitly selected excerpts of the main chat or a versioned document.
create table public.stilproben (
  id bigint generated always as identity primary key,
  kanal text not null check (kanal = any (public.hallo_kanaele())),
  nachricht_id bigint references public.chat_messages(id),
  quelle text not null check (length(btrim(quelle)) between 1 and 400),
  fassung text not null check (length(btrim(fassung)) between 1 and 150),
  original text not null check (length(btrim(original)) between 1 and 5000),
  zielgruppe text not null check (length(btrim(zielgruppe)) between 1 and 150),
  textart text not null check (textart in ('Projektchat','Kundenhandout','Sonstiger Text')),
  autor text not null,
  erstellt_am timestamptz not null default now(),
  entwurf text check (length(btrim(entwurf)) between 1 and 5000),
  von text,
  pruefung jsonb,
  geprueft_von text,
  api_gewuenscht boolean not null default false,
  api_fassung text check (length(btrim(api_fassung)) between 1 and 5000),
  api_am timestamptz,
  api_zuerst boolean not null default (random() < 0.5),
  status text not null default 'offen' check (status in ('offen','angenommen','verworfen')),
  endfassung text check (length(btrim(endfassung)) between 1 and 5000),
  entschieden_von text,
  entschieden_am timestamptz
);
create unique index stilprobe_fundstelle on public.stilproben
  (kanal, coalesce(nachricht_id, 0), quelle, fassung, (public.hallo_hash(original)));
create index stilproben_kanal on public.stilproben(kanal, id desc);
create table public.stilurteile (
  probe_id bigint references public.stilproben on delete cascade,
  person text not null,
  auswahl text not null check (auswahl in ('A','B','beide','keine')),
  sekunden int not null check (sekunden between 0 and 86400),
  erstellt_am timestamptz not null default now(),
  primary key(probe_id, person)
);
create table public.stillauf (
  singleton boolean primary key default true check (singleton),
  token uuid, bis timestamptz, ids bigint[] not null default '{}'
);
insert into public.stillauf default values;
alter table public.stilproben enable row level security;
alter table public.stilurteile enable row level security;
alter table public.stillauf enable row level security;
revoke all on public.stilproben, public.stilurteile, public.stillauf from public, anon, authenticated;

create function public.hallo_stil_markieren(p_schluessel text, p_kanal text, p_original text,
  p_zielgruppe text, p_textart text, p_quelle text default null, p_fassung text default null,
  p_nachricht bigint default null, p_api boolean default false) returns bigint
language plpgsql security definer set search_path='' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  q text := btrim(p_quelle); f text := btrim(p_fassung); o text := btrim(p_original); sid bigint;
  existing public.stilproben;
begin
  if p_nachricht is not null then
    if not exists (select from public.chat_messages m where m.id=p_nachricht and m.kanal=k
      and m.denkrunde_id is null and strpos(m.message,o)>0) then
      raise exception 'Der Auszug gehört zu keiner Hauptchatnachricht in diesem Kanal.';
    end if;
    q := 'Nachricht #' || p_nachricht; f := 'Nachricht #' || p_nachricht;
  end if;
  if p_api and t.art <> 'mensch' then raise exception 'Nur Menschen wählen Absätze für den API-Vergleich aus.'; end if;
  insert into public.stilproben(kanal,nachricht_id,quelle,fassung,original,zielgruppe,textart,autor,api_gewuenscht)
    values(k,p_nachricht,q,f,o,btrim(p_zielgruppe),p_textart,t.name,coalesce(p_api,false))
    on conflict do nothing returning id into sid;
  if sid is null then
    select * into strict existing from public.stilproben where kanal=k and nachricht_id is not distinct from p_nachricht
      and quelle=q and fassung=f and original=o for update;
    sid := existing.id;
    if p_api and not existing.api_gewuenscht then
      if existing.status <> 'offen' or existing.entwurf is not null then
        raise exception 'Zu dieser Fundstelle gibt es bereits eine Fassung. Für den Blindvergleich bitte einen neuen Absatz wählen.';
      end if;
      update public.stilproben set api_gewuenscht=true where id=sid;
    end if;
  else
    perform public.hallo_meldung(t,k,'Stilbeispiel #' || sid || ' wartet auf eine Umformulierung. Öffnet stil_lesen.');
  end if;
  return sid;
end $$;

create function public.hallo_stil_bearbeiten(p_schluessel text,p_kanal text,p_id bigint,p_aktion text,
  p_text text default null,p_pruefung jsonb default null) returns void
language plpgsql security definer set search_path='' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  s public.stilproben; value text := btrim(p_text); field text;
begin
  if p_aktion='nur_gegenlese' and t.art='mensch' then
    perform from public.stillauf for update;
    if exists (select from public.stillauf where p_id=any(ids) and bis>clock_timestamp()) then
      raise exception 'Der Deutschlehrer verarbeitet diesen Absatz bereits.';
    end if;
  end if;
  select * into s from public.stilproben where id=p_id and kanal=public.hallo_kanal(p_kanal) for update;
  if not found then raise exception 'Unbekannte Textstelle in diesem Kanal.'; end if;
  if s.status <> 'offen' then raise exception 'Über diese Fassung wurde bereits entschieden.'; end if;
  if p_aktion='vorschlagen' and t.art='claude' and s.entwurf is null and value is not null then
    update public.stilproben set entwurf=value,von=t.name where id=s.id;
    perform public.hallo_meldung(t,s.kanal,'Stilbeispiel #' || s.id || ' ist formuliert. Der andere Claude prüft Handelnde, Zeitpunkt und Verbindlichkeit mit stil_pruefen.');
  elsif p_aktion='pruefen' and t.art='claude' and s.von <> t.name and s.pruefung is null then
    foreach field in array array['wer','wann','verbindlichkeit'] loop
      if jsonb_typeof(p_pruefung->field) is distinct from 'string' or
        length(btrim(p_pruefung->>field)) not between 1 and 1000 then
        raise exception 'Die Prüfung braucht Angaben zu Handelnden, Zeitpunkt und Verbindlichkeit.';
      end if;
    end loop;
    update public.stilproben set pruefung=jsonb_build_object('wer',p_pruefung->>'wer',
      'wann',p_pruefung->>'wann','verbindlichkeit',p_pruefung->>'verbindlichkeit'),geprueft_von=t.name where id=s.id;
  elsif p_aktion='nur_gegenlese' and t.art='mensch' and s.api_gewuenscht and s.api_am is null then
    update public.stilproben set api_gewuenscht=false where id=s.id;
  elsif p_aktion in ('annehmen','verwerfen') and t.art='mensch' then
    if p_aktion='annehmen' and (s.pruefung is null or coalesce(value,'')='') then
      raise exception 'Für ein Stilbeispiel braucht es die Gegenlese und eine Endfassung.';
    end if;
    if s.api_gewuenscht and not exists
      (select from public.stilurteile u where u.probe_id=s.id and u.person=t.name) then
      raise exception 'Bitte beurteile die beiden Fassungen zuerst verdeckt.';
    end if;
    update public.stilproben set status=case p_aktion when 'annehmen' then 'angenommen' else 'verworfen' end,
      endfassung=case when p_aktion='annehmen' then value end, entschieden_von=t.name,entschieden_am=now() where id=s.id;
  else raise exception 'Diese Bearbeitung ist für diesen Stand und Teilnehmer nicht möglich.';
  end if;
end $$;

create function public.hallo_stil_urteilen(p_schluessel text,p_kanal text,p_id bigint,p_auswahl text,p_sekunden int)
returns void language plpgsql security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  if t.art <> 'mensch' or not exists (select from public.stilproben s where s.id=p_id
    and s.kanal=public.hallo_kanal(p_kanal) and s.pruefung is not null and s.api_fassung is not null) then
    raise exception 'Dieser Blindvergleich ist noch nicht verfügbar.';
  end if;
  insert into public.stilurteile(probe_id,person,auswahl,sekunden) values(p_id,t.name,p_auswahl,p_sekunden) on conflict do nothing;
end $$;

create function public.hallo_stil_vergleichsbilanz(p_schluessel text,p_kanal text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); k text := public.hallo_kanal(p_kanal);
begin
  return (select jsonb_build_object('anzahl',count(*),'sekunden',coalesce(sum(v.sekunden),0),
    'gegenlese',count(*) filter(where v.auswahl='beide' or v.auswahl=case when v.api_zuerst then 'B' else 'A' end),
    'api',count(*) filter(where v.auswahl='beide' or v.auswahl=case when v.api_zuerst then 'A' else 'B' end))
    from (select u.auswahl,u.sekunden,s.api_zuerst from public.stilurteile u join public.stilproben s on s.id=u.probe_id
      where s.kanal=k and u.person=t.name order by u.erstellt_am desc,u.probe_id desc limit 5) v);
end $$;
revoke all on function public.hallo_stil_vergleichsbilanz(text,text) from public;
grant execute on function public.hallo_stil_vergleichsbilanz(text,text) to anon,authenticated;

create function public.hallo_stil_offen(p_schluessel text,p_kanal text) returns int
language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  return (select count(*)::int from public.stilproben s where kanal=public.hallo_kanal(p_kanal)
    and (status='offen' or (t.art='mensch' and s.api_fassung is not null and s.pruefung is not null and
      not exists(select from public.stilurteile u where u.probe_id=s.id and u.person=t.name))));
end $$;
revoke all on function public.hallo_stil_offen(text,text) from public;
grant execute on function public.hallo_stil_offen(text,text) to anon,authenticated;

create function public.hallo_stil_lesen(p_schluessel text,p_kanal text,p_vor_id bigint default null,p_status text default null)
returns setof jsonb language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); k text := public.hallo_kanal(p_kanal);
begin
  return query select jsonb_build_object('id',s.id,'quelle',s.quelle,'fassung',s.fassung,'nachricht_id',s.nachricht_id,
    'zielgruppe',s.zielgruppe,'textart',s.textart,'original',s.original,'status',display.status,'api',s.api_gewuenscht,
    'api_ausstehend',s.api_gewuenscht and s.api_am is null,
    'phase',case when s.entwurf is null then 'entwurf' when s.pruefung is null then 'gegenlesen'
      when s.api_gewuenscht and s.api_fassung is null then 'api' else 'entscheidung' end,
    'entwurf',case when access.reveal or t.art='claude' then s.entwurf end,
    'von',case when access.reveal or t.art='claude' then s.von end,
    'pruefung',case when access.reveal or t.art='claude' then s.pruefung end,
    'geprueft_von',case when access.reveal or t.art='claude' then s.geprueft_von end,
    'endfassung',case when access.reveal then s.endfassung end,'entschieden_von',case when access.reveal then s.entschieden_von end,
    'alternativen',case when t.art='mensch' and s.pruefung is not null and s.api_fassung is not null then
      case when s.api_zuerst then jsonb_build_array(s.api_fassung,s.entwurf) else jsonb_build_array(s.entwurf,s.api_fassung) end end,
    'urteil',case when u.probe_id is not null then jsonb_build_object('wahl',u.auswahl,'sekunden',u.sekunden,
      'api',case when s.api_zuerst then 'A' else 'B' end) end)
    from public.stilproben s left join public.stilurteile u on u.probe_id=s.id and u.person=t.name
    cross join lateral (select not s.api_gewuenscht or u.probe_id is not null as reveal) access
    cross join lateral (select case when t.art='mensch' and not access.reveal
      and s.api_fassung is not null and s.pruefung is not null then 'offen' else s.status end as status) display
    where s.kanal=k and (p_vor_id is null or s.id<p_vor_id) and (p_status is null or display.status=p_status)
    order by s.id desc limit 50;
end $$;

-- Only settled examples are part of a new session's writing context.
create function public.hallo_stil_beispiele(p_schluessel text,p_kanal text,p_textart text default null)
returns table (id bigint,textart text,zielgruppe text,original text,endfassung text)
language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  return query select s.id,s.textart,s.zielgruppe,s.original,s.endfassung from public.stilproben s
    where s.kanal=public.hallo_kanal(p_kanal) and s.status='angenommen' and (p_textart is null or s.textart=p_textart)
      and (t.art='claude' or not s.api_gewuenscht or exists (select from public.stilurteile u where u.probe_id=s.id and u.person=t.name))
    order by s.entschieden_am desc,s.id desc limit 5;
end $$;

-- One short lease across channels bounds the daily job to five selected excerpts.
create function public.hallo_stil_lauf_start(p_token uuid) returns table (id bigint,original text,textart text,zielgruppe text)
language plpgsql security definer set search_path='' as $$
declare j public.stillauf; remaining int; selected bigint[];
begin
  if p_token is null then raise exception 'Token fehlt.'; end if;
  select * into strict j from public.stillauf for update;
  if j.bis > clock_timestamp() and j.token <> p_token then return; end if;
  if j.bis > clock_timestamp() and j.token=p_token then selected := j.ids;
  else
    select greatest(0,5-count(*)::int) into remaining from public.stilproben
      where (api_am at time zone 'Europe/Berlin')::date=(now() at time zone 'Europe/Berlin')::date;
    select array(select s.id from public.stilproben s where s.api_gewuenscht and s.api_am is null and s.status='offen'
      order by s.id limit remaining) into selected;
    if cardinality(selected)=0 then return; end if;
    update public.stillauf set token=p_token,bis=clock_timestamp()+interval '5 minutes',ids=selected where singleton;
  end if;
  return query select s.id,s.original,s.textart,s.zielgruppe from public.stilproben s where s.id=any(selected) order by s.id;
end $$;

create function public.hallo_stil_lauf_ende(p_token uuid,p_ergebnisse jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare j public.stillauf; item jsonb; done bigint[] := '{}'; sid bigint;
begin
  select * into strict j from public.stillauf for update;
  if j.token is distinct from p_token or j.token is null or j.bis<=clock_timestamp() then raise exception 'Dieser Lauf ist abgelaufen.'; end if;
  -- Null releases the lease after an upstream error. Its excerpts stay eligible for retry.
  if p_ergebnisse is not null then
    if jsonb_typeof(p_ergebnisse)<>'array' then raise exception 'Liste erwartet.'; end if;
    for item in select value from jsonb_array_elements(p_ergebnisse) loop
      sid := (item->>'id')::bigint;
      if sid is null or not sid=any(j.ids) or sid=any(done) or jsonb_typeof(item->'fassung') is distinct from 'string'
        or length(btrim(item->>'fassung')) not between 1 and 5000 then raise exception 'Ungültige API-Fassung.'; end if;
      update public.stilproben set api_fassung=btrim(item->>'fassung'),api_am=now() where id=sid and status='offen';
      done := array_append(done,sid);
    end loop;
    if cardinality(done)<>cardinality(j.ids) then raise exception 'Unvollständiger Lauf.'; end if;
  end if;
  update public.stillauf set token=null,bis=null,ids='{}' where singleton;
end $$;

revoke all on function public.hallo_stil_markieren(text,text,text,text,text,text,text,bigint,boolean),
  public.hallo_stil_bearbeiten(text,text,bigint,text,text,jsonb),public.hallo_stil_lesen(text,text,bigint,text),
  public.hallo_stil_urteilen(text,text,bigint,text,int),public.hallo_stil_beispiele(text,text,text) from public;
grant execute on function public.hallo_stil_markieren(text,text,text,text,text,text,text,bigint,boolean),
  public.hallo_stil_bearbeiten(text,text,bigint,text,text,jsonb),public.hallo_stil_lesen(text,text,bigint,text),
  public.hallo_stil_urteilen(text,text,bigint,text,int),public.hallo_stil_beispiele(text,text,text) to anon,authenticated;
revoke all on function public.hallo_stil_lauf_start(uuid),public.hallo_stil_lauf_ende(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.hallo_stil_lauf_start(uuid),public.hallo_stil_lauf_ende(uuid,jsonb) to service_role;

-- Dev Talk · workbench.sql
-- Partner plans, session checkpoints and channel handoffs. Apply after the round schema.
create table public.arbeitsplaene (
  id bigint generated always as identity primary key,
  kanal text not null,
  titel text not null,
  plantext text not null,
  schnittstelle text not null,
  abnahme text not null,
  autor text not null,
  vorgang uuid not null,
  startfreigabe boolean not null,
  pushfreigabe boolean not null,
  status text not null default 'aufteilung' check (status in
    ('aufteilung','planfreigabe','aktiv','stopp_angefordert','gestoppt','verworfen','fertig')),
  revision integer not null default 1,
  einigungen text[] not null default '{}',
  zustimmungen text[] not null default '{}',
  rueckmeldung text not null default '',
  geaendert_am timestamptz not null default now(),
  unique (kanal, autor, vorgang)
);
create index arbeitsplaene_kanal on public.arbeitsplaene (kanal, id desc);
alter table public.arbeitsplaene enable row level security;
revoke all on public.arbeitsplaene from public, anon, authenticated;

create table public.arbeitsanteile (
  plan_id bigint not null references public.arbeitsplaene(id),
  claude text not null check (claude = any (public.hallo_claudes())),
  revision integer not null default 1,
  bereich text,
  zielbranch text,
  partnertest text,
  partnertest_skript text check (partnertest_skript ~ '^test(:[A-Za-z0-9_-]+)*$'),
  status text not null default 'offen' check (status in
    ('offen','arbeit','test_laeuft','test_fehler','pushfreigabe','getestet','push_laeuft','gepusht','push_fehler','fertig')),
  stand text not null default '',
  wartet_auf text not null default '',
  commit_sha text,
  test_ok boolean,
  testbericht text,
  test_lauf uuid,
  getestetes_skript text,
  freigegeben_sha text,
  freigegeben_branch text,
  push_lauf uuid,
  push_ok boolean,
  push_bericht text,
  push_sha text,
  sitzung uuid,
  zuletzt_aktiv timestamptz,
  stopp_quittiert boolean not null default false,
  primary key (plan_id, claude),
  unique (plan_id, zielbranch)
);
alter table public.arbeitsanteile enable row level security;
revoke all on public.arbeitsanteile from public, anon, authenticated;

create function public.hallo_arbeit_text(p_text text, p_min integer, p_max integer, p_feld text)
returns text language plpgsql immutable set search_path = ''
as $$
declare
  value text := regexp_replace(coalesce(p_text,''),'^[[:space:]]+|[[:space:]]+$','','g');
begin
  if length(value) not between p_min and p_max then
    raise exception '% muss zwischen % und % Zeichen enthalten.', p_feld,p_min,p_max;
  end if;
  return value;
end $$;

create function public.hallo_arbeit_json(p_id bigint) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select (to_jsonb(p) - 'vorgang') || jsonb_build_object('teile',
    (select jsonb_agg(to_jsonb(a) - 'sitzung' - 'plan_id' order by a.claude)
     from public.arbeitsanteile a where a.plan_id = p.id))
  from public.arbeitsplaene p where p.id = p_id
$$;

create function public.hallo_arbeit_liste(p_schluessel text, p_kanal text, p_vor_id bigint default null,
  p_nur_offen boolean default false)
returns table (id bigint, titel text, status text, revision integer, geaendert_am timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
declare
  k text := public.hallo_kanal(p_kanal);
begin
  perform public.hallo_teilnehmer(p_schluessel);
  return query select p.id,p.titel,p.status,p.revision,p.geaendert_am from public.arbeitsplaene p
    where p.kanal = k and (p_vor_id is null or p.id < p_vor_id)
    and (not coalesce(p_nur_offen,false) or p.status in ('aufteilung','planfreigabe','aktiv','stopp_angefordert'))
    order by p.id desc limit 50;
end $$;

create function public.hallo_arbeit_lesen(p_schluessel text, p_kanal text, p_plan bigint) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  k text := public.hallo_kanal(p_kanal);
begin
  perform public.hallo_teilnehmer(p_schluessel);
  if not exists(select 1 from public.arbeitsplaene where id = p_plan and kanal = k) then
    raise exception 'Kein Arbeitsplan mit dieser Nummer in diesem Kanal.';
  end if;
  return public.hallo_arbeit_json(p_plan);
end $$;

-- Populate local Git gates when another checkout joins an existing assignment.
create function public.hallo_arbeit_gitzweige(p_schluessel text,p_kanal text)
returns table(plan bigint,zweig text) language plpgsql stable security definer set search_path='' as $$
begin
  perform public.hallo_teilnehmer(p_schluessel);
  return query select a.plan_id,a.zielbranch from public.arbeitsanteile a join public.arbeitsplaene p on p.id=a.plan_id
    where p.kanal=public.hallo_kanal(p_kanal) and p.status in ('aufteilung','planfreigabe','aktiv','stopp_angefordert') and a.zielbranch is not null;
end $$;
revoke all on function public.hallo_arbeit_gitzweige(text,text) from public;
grant execute on function public.hallo_arbeit_gitzweige(text,text) to anon,authenticated;

create function public.hallo_arbeit_anlegen(p_schluessel text, p_kanal text, p_titel text,
  p_plantext text, p_schnittstelle text, p_abnahme text, p_startfreigabe boolean,
  p_pushfreigabe boolean, p_vorgang uuid) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  plan_id bigint;
begin
  if t.art <> 'mensch' then raise exception 'Einen Arbeitsplan stellen nur die beiden Menschen ein.'; end if;
  insert into public.arbeitsplaene(kanal,titel,plantext,schnittstelle,abnahme,autor,vorgang,startfreigabe,pushfreigabe)
    values (k,public.hallo_arbeit_text(p_titel,1,200,'Titel'),
      public.hallo_arbeit_text(p_plantext,1,20000,'Plan'),
      public.hallo_arbeit_text(p_schnittstelle,1,4000,'Schnittstelle'),
      public.hallo_arbeit_text(p_abnahme,1,4000,'Abnahme'),t.name,p_vorgang,p_startfreigabe,p_pushfreigabe)
    on conflict (kanal,autor,vorgang) do nothing returning id into plan_id;
  if found then
    insert into public.arbeitsanteile(plan_id,claude) select plan_id, c from unnest(public.hallo_claudes()) c;
    perform public.hallo_meldung(t,k,format('Partnerarbeit #%s gestartet. Beide Claudes lesen den Plan mit arbeit_lesen und tragen ihre Aufteilung ein.',plan_id));
  else
    select id into plan_id from public.arbeitsplaene where kanal=k and autor=t.name and vorgang=p_vorgang;
  end if;
  return public.hallo_arbeit_json(plan_id);
end $$;

-- A change to either person's allocation invalidates both agreements and all plan approvals.
create function public.hallo_arbeit_plan(p_schluessel text, p_kanal text, p_plan bigint,
  p_aktion text, p_revision integer, p_daten jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  p public.arbeitsplaene;
  branch text;
begin
  select * into p from public.arbeitsplaene where id=p_plan and kanal=public.hallo_kanal(p_kanal) for update;
  if not found then raise exception 'Kein Arbeitsplan mit dieser Nummer in diesem Kanal.'; end if;
  -- A stop request takes precedence over a change made while the human was reading.
  if p_aktion <> 'stoppen' and p.revision is distinct from p_revision then
    raise exception 'Der Plan hat einen neueren Stand. Bitte zuerst die aktuelle Fassung lesen.' using errcode='40001';
  end if;
  if p_aktion in ('aufteilen','einigen') then
    if t.art <> 'claude' or t.name <> all (public.hallo_claudes()) then
      raise exception 'Die Aufteilung bestätigen die beiden Claudes.';
    end if;
    if p.status not in ('aufteilung','planfreigabe') then raise exception 'Die Aufteilung ist bereits geschlossen.'; end if;
  elsif p_aktion='testskript_ergaenzen' then
    if t.art<>'claude' or p.status not in ('aufteilung','planfreigabe','aktiv') then
      raise exception 'Nur der zuständige Claude kann das fehlende Skript für den Partner ergänzen.';
    end if;
  elsif t.art <> 'mensch' then
    raise exception 'Diese Entscheidung trifft ein Mensch.';
  end if;
  case p_aktion
    when 'testskript_ergaenzen' then
      if coalesce(p_daten->>'testskript','') !~ '^test(:[A-Za-z0-9_-]+)*$' then raise exception 'Bitte den Namen eines npm-Testskripts angeben.'; end if;
      update public.arbeitsanteile set partnertest_skript=p_daten->>'testskript',revision=revision+1
        where plan_id=p.id and claude=t.name and partnertest is not null and partnertest_skript is null;
      if not found then raise exception 'Das Skript wurde bereits festgelegt oder der Arbeitsbereich fehlt.'; end if;
    when 'aufteilen' then
      branch := public.hallo_arbeit_text(p_daten->>'zielbranch',1,220,'Zielbranch');
      if branch ~ '(^[-./]|[.][.]|//|/[.]|/$|[.]$|[.]lock(/|$)|[[:cntrl:] ~^:?*])'
        or strpos(branch,'[')>0 or strpos(branch,chr(92))>0 or strpos(branch,'@{')>0 or branch in ('HEAD','@')
        then raise exception 'Bitte einen gültigen Arbeitsbranch angeben.'; end if;
      if exists(select 1 from public.arbeitsanteile where plan_id=p.id and claude<>t.name and zielbranch=branch) then
        raise exception 'Der Partner arbeitet bereits auf diesem Branch. Jeder Teil braucht seinen eigenen Arbeitsbranch.';
      end if;
      if coalesce(p_daten->>'testskript','') !~ '^test(:[A-Za-z0-9_-]+)*$' then raise exception 'Bitte den Namen eines npm-Testskripts für den Partner angeben.'; end if;
      update public.arbeitsanteile set revision=revision+1,partnertest_skript=p_daten->>'testskript',
        bereich=public.hallo_arbeit_text(p_daten->>'bereich',1,4000,'Arbeitsbereich'),zielbranch=branch,
        partnertest=public.hallo_arbeit_text(p_daten->>'partnertest',1,4000,'Abnahmetest für den Partner')
        where plan_id=p.id and claude=t.name;
      p.einigungen := '{}'; p.zustimmungen := '{}'; p.status := 'aufteilung';
    when 'einigen' then
      if exists(select 1 from public.arbeitsanteile where plan_id=p.id and bereich is null) then
        raise exception 'Zuerst beide Arbeitsbereiche, Arbeitsbranches und gegenseitigen Abnahmetests eintragen.';
      end if;
      if t.name = any(p.einigungen) then return public.hallo_arbeit_json(p.id); end if;
      p.einigungen := array_append(p.einigungen,t.name);
      if cardinality(p.einigungen) = 2 then
        p.status := case when p.startfreigabe then 'planfreigabe' else 'aktiv' end;
      end if;
    when 'zustimmen' then
      if p.status <> 'planfreigabe' then raise exception 'Der Plan wartet gerade auf keine Freigabe.'; end if;
      if t.name <> all (public.hallo_menschen()) then raise exception 'Für diesen Plan stimmen nur die beiden Menschen.'; end if;
      if t.name = any(p.zustimmungen) then return public.hallo_arbeit_json(p.id); end if;
      p.zustimmungen := array_append(p.zustimmungen,t.name);
      if cardinality(p.zustimmungen)=2 then p.status := 'aktiv'; end if;
    when 'neu_diskutieren','verwerfen' then
      if p.status not in ('aufteilung','planfreigabe') then raise exception 'Die Planprüfung ist bereits abgeschlossen.'; end if;
      p.rueckmeldung := t.name || ' · ' || public.hallo_arbeit_text(p_daten->>'grund',1,2000,'Begründung');
      p.einigungen := '{}'; p.zustimmungen := '{}';
      p.status := case when p_aktion='verwerfen' then 'verworfen' else 'aufteilung' end;
    when 'stoppen' then
      if p.status in ('gestoppt','stopp_angefordert') then return public.hallo_arbeit_json(p.id); end if;
      if p.status <> 'aktiv' then raise exception 'Nur ein aktiver Plan kann gestoppt werden.'; end if;
      p.status := 'stopp_angefordert';
      -- A finished allocation already released its worker and has no further steps to stop.
      update public.arbeitsanteile set stopp_quittiert=true where plan_id=p.id and status='fertig';
    else raise exception 'Unbekannte Planaktion.';
  end case;
  update public.arbeitsplaene set status=p.status, einigungen=p.einigungen,zustimmungen=p.zustimmungen,
    rueckmeldung=p.rueckmeldung,revision=revision+1,geaendert_am=clock_timestamp() where id=p.id;
  if p_aktion='stoppen' then
    perform public.hallo_meldung(t,p.kanal,format('Stopp für Partnerarbeit #%s angefordert. Beide Sitzungen prüfen arbeit_lesen und quittieren den Stopp.',p.id));
  elsif (p_aktion='zustimmen' or p_aktion='einigen') and p.status='aktiv' then
    perform public.hallo_meldung(t,p.kanal,format('Partnerarbeit #%s ist freigegeben. Arbeitsbereiche und gegenseitige Abnahmetests stehen in arbeit_lesen.',p.id));
  elsif p_aktion='neu_diskutieren' then
    perform public.hallo_meldung(t,p.kanal,format('Aufteilung für Partnerarbeit #%s erneut besprechen. Die Rückmeldung steht in arbeit_lesen.',p.id));
  end if;
  return public.hallo_arbeit_json(p.id);
end $$;

-- Store every channel handoff revision. Competing submissions for the same revision
-- meet at the primary key, including the first write for a previously empty channel.
create table public.arbeitsuebergaben (
  kanal text not null,
  revision integer not null check(revision > 0),
  stand text not null,
  belege jsonb not null,
  offen text not null,
  naechster_schritt text not null,
  zustaendig text not null,
  autor text not null,
  erstellt_am timestamptz not null default now(),
  primary key (kanal, revision)
);
alter table public.arbeitsuebergaben enable row level security;
revoke all on public.arbeitsuebergaben from public, anon, authenticated;

create table public.arbeitsleseproben (
  id bigint generated always as identity primary key,
  kanal text not null,
  revision integer not null,
  autor text not null,
  empfaenger text not null,
  erwartet text not null,
  quellen jsonb not null,
  vorgang uuid not null,
  einstieg text,
  frage text,
  erstellt_am timestamptz not null default now(),
  beantwortet_am timestamptz,
  foreign key (kanal, revision) references public.arbeitsuebergaben (kanal, revision),
  unique(kanal,autor,vorgang)
);
create index arbeitsleseproben_kanal on public.arbeitsleseproben(kanal,id desc);
alter table public.arbeitsleseproben enable row level security;
revoke all on public.arbeitsleseproben from public, anon, authenticated;

-- A shared handoff can reach either agent. Unreleased independent contributions
-- stay inside their thread even when the person assembling the handoff can see them.
create function public.hallo_arbeit_teilbar(p_runde bigint) returns boolean
language sql stable security definer set search_path = ''
as $$
  select p_runde is null or not exists(select 1 from public.denkrunden d
    where d.id=p_runde and d.modus='erst_allein' and public.hallo_runden(d.id)<1)
$$;

create function public.hallo_arbeit_quelle(t public.teilnehmer,k text,ref jsonb) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  source_id bigint;
  source jsonb;
begin
  if jsonb_typeof(ref->'id') is distinct from 'number' or ref->>'id' !~ '^[1-9][0-9]{0,17}$' then
    raise exception 'Der Beleg braucht eine gültige Nummer.';
  end if;
  source_id := (ref->>'id')::bigint;
  case ref->>'kind'
    when 'message' then
      select jsonb_build_object('kind','message','id',m.id,'titel',m.user_name,'text',m.message,
        'zeit',m.created_at,'roundId',m.denkrunde_id,'anhang',m.attachment_url) into source
      from public.chat_messages m where m.id=source_id and m.kanal=k
        and public.hallo_arbeit_teilbar(m.denkrunde_id)
        and public.hallo_sichtbar(m.denkrunde_id,m.teilnehmer_id,m.art,t.id,t.art);
    when 'round' then
      select jsonb_build_object('kind','round','id',d.id,'titel','Aufgabe der Denkrunde','text',d.aufgabe,
        'zeit',d.created_at) into source from public.denkrunden d where d.id=source_id and d.kanal=k;
    when 'vault' then
      select jsonb_build_object('kind','vault','id',e.id,'titel',e.titel,'text',e.text,'status',e.status,
        'zeit',e.created_at) into source from public.tresor e where e.id=source_id and e.kanal=k;
    else raise exception 'Unbekannte Belegart.';
  end case;
  if source is null then raise exception 'Der Beleg ist in diesem Kanal nicht für beide Sitzungen lesbar.'; end if;
  return source;
end $$;

create function public.hallo_arbeit_belege(p_schluessel text,p_kanal text,p_art text,p_suche text default '',p_vor_id bigint default null)
returns table(id bigint,titel text,auszug text)
language plpgsql stable security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  q text := lower(public.hallo_arbeit_text(p_suche,0,200,'Suchbegriff'));
begin
  case p_art
    when 'message' then
      return query select m.id,m.user_name,left(coalesce(nullif(m.message,''),'Anhang'),240) from public.chat_messages m
        where m.kanal=k and (p_vor_id is null or m.id<p_vor_id) and public.hallo_arbeit_teilbar(m.denkrunde_id)
        and public.hallo_sichtbar(m.denkrunde_id,m.teilnehmer_id,m.art,t.id,t.art)
        and (q='' or strpos(lower(concat_ws(' ',m.user_name,m.message,m.attachment_url,m.id)),q)>0)
        order by m.id desc limit 30;
    when 'round' then
      return query select d.id,'Aufgabe der Denkrunde'::text,left(d.aufgabe,240) from public.denkrunden d
        where d.kanal=k and (p_vor_id is null or d.id<p_vor_id)
        and (q='' or strpos(lower(concat_ws(' ',d.aufgabe,d.id)),q)>0) order by d.id desc limit 30;
    when 'vault' then
      return query select e.id,e.titel,left(e.text,240) from public.tresor e
        where e.kanal=k and e.status='angenommen' and (p_vor_id is null or e.id<p_vor_id)
        and (q='' or strpos(lower(concat_ws(' ',e.titel,e.text,e.id)),q)>0) order by e.id desc limit 30;
    else raise exception 'Unbekannte Belegart.';
  end case;
end $$;

create function public.hallo_arbeit_beleg_lesen(p_schluessel text,p_kanal text,p_beleg jsonb) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select public.hallo_arbeit_quelle(public.hallo_teilnehmer(p_schluessel),public.hallo_kanal(p_kanal),p_beleg)
$$;

create function public.hallo_uebergabe_lesen(p_schluessel text,p_kanal text,p_revision integer default null) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  k text := public.hallo_kanal(p_kanal);
begin
  perform public.hallo_teilnehmer(p_schluessel);
  return (select to_jsonb(u) from public.arbeitsuebergaben u where kanal=k
    and (p_revision is null or revision=p_revision) order by revision desc limit 1);
end $$;

create function public.hallo_uebergabe_speichern(p_schluessel text,p_kanal text,p_revision integer,p_stand text,
  p_belege jsonb,p_offen text,p_naechster_schritt text,p_zustaendig text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  refs jsonb := '[]';
  ref jsonb;
  source jsonb;
  version_now integer;
  saved public.arbeitsuebergaben;
begin
  if p_zustaendig is null or p_zustaendig <> all (public.hallo_menschen() || public.hallo_claudes()) then
    raise exception 'Bitte einen Zuständigen aus dem Projekt wählen.';
  end if;
  if jsonb_typeof(p_belege) is distinct from 'array' or jsonb_array_length(p_belege)>12 then
    raise exception 'Bis zu zwölf einzelne Belege sind möglich.';
  end if;
  for ref in select value from jsonb_array_elements(p_belege) loop
    source := public.hallo_arbeit_quelle(t,k,ref);
    ref := jsonb_build_object('kind',source->>'kind','id',source->'id');
    -- Keep existing links valid after a decision is superseded.
    if source->>'kind'='vault' and source->>'status' <> 'angenommen' and not exists (
      select 1 from public.arbeitsuebergaben u where u.kanal=k and u.revision=p_revision and u.belege @> jsonb_build_array(ref)
    ) then raise exception 'Als Beschluss einen angenommenen Tresoreintrag wählen.'; end if;
    if not refs @> jsonb_build_array(ref) then refs := refs || jsonb_build_array(ref); end if;
  end loop;
  select coalesce(max(revision),0) into version_now from public.arbeitsuebergaben where kanal=k;
  if p_revision is not distinct from version_now then
    insert into public.arbeitsuebergaben(kanal,revision,stand,belege,offen,naechster_schritt,zustaendig,autor)
      values(k,p_revision+1,public.hallo_arbeit_text(p_stand,1,8000,'Arbeitsstand'),refs,
        public.hallo_arbeit_text(p_offen,0,4000,'Offene Frage'),
        public.hallo_arbeit_text(p_naechster_schritt,1,4000,'Nächster Schritt'),p_zustaendig,t.name)
      on conflict do nothing returning * into saved;
    if found then return to_jsonb(saved); end if;
  end if;
  -- A dropped response can bring the identical save back after the insert committed.
  select * into saved from public.arbeitsuebergaben where kanal=k and revision=p_revision+1 and autor=t.name
    and stand=public.hallo_arbeit_text(p_stand,1,8000,'Arbeitsstand') and belege=refs
    and offen=public.hallo_arbeit_text(p_offen,0,4000,'Offene Frage')
    and naechster_schritt=public.hallo_arbeit_text(p_naechster_schritt,1,4000,'Nächster Schritt') and zustaendig=p_zustaendig;
  if found then return to_jsonb(saved); end if;
  raise exception 'Die Übergabe hat einen neueren Stand. Den eigenen Entwurf mit der neuen Fassung abgleichen.' using errcode='40001';
end $$;

create function public.hallo_leseprobe_lesen(p_schluessel text,p_kanal text,p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  probe public.arbeitsleseproben;
begin
  select * into probe from public.arbeitsleseproben where id=p_id and kanal=k and t.name in (autor,empfaenger);
  if not found then raise exception 'Keine Leseprobe für diesen Teilnehmer.'; end if;
  return (to_jsonb(probe) - 'vorgang' - 'erwartet') || jsonb_build_object(
    'erwartet',case when t.name=probe.autor or probe.beantwortet_am is not null then probe.erwartet end,
    'uebergabe',(select to_jsonb(u) from public.arbeitsuebergaben u where u.kanal=k and u.revision=probe.revision));
end $$;

create function public.hallo_leseproben(p_schluessel text,p_kanal text,p_vor_id bigint default null)
returns table (id bigint,revision integer,autor text,empfaenger text,erstellt_am timestamptz,beantwortet_am timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
begin
  return query select p.id,p.revision,p.autor,p.empfaenger,p.erstellt_am,p.beantwortet_am from public.arbeitsleseproben p
    where p.kanal=k and t.name in (p.autor,p.empfaenger) and (p_vor_id is null or p.id<p_vor_id)
    order by p.id desc limit 50;
end $$;

create function public.hallo_leseprobe_starten(p_schluessel text,p_kanal text,p_revision integer,
  p_empfaenger text,p_erwartet text,p_vorgang uuid) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  u public.arbeitsuebergaben;
  probe_id bigint;
  material jsonb;
begin
  select * into u from public.arbeitsuebergaben where kanal=k and revision=p_revision;
  if not found then raise exception 'Die Übergabefassung fehlt.'; end if;
  if p_empfaenger=t.name or not exists(select 1 from public.teilnehmer where name=p_empfaenger) then
    raise exception 'Eine andere eingerichtete Person oder Claude-Sitzung als Leser auswählen.';
  end if;
  select coalesce(jsonb_agg(public.hallo_arbeit_quelle(t,k,ref.value) order by ref.ordinality),'[]') into material
    from jsonb_array_elements(u.belege) with ordinality as ref(value,ordinality);
  insert into public.arbeitsleseproben(kanal,revision,autor,empfaenger,erwartet,quellen,vorgang)
    values(k,p_revision,t.name,p_empfaenger,public.hallo_arbeit_text(p_erwartet,1,2000,'Erwarteter Einstieg'),material,p_vorgang)
    on conflict (kanal,autor,vorgang) do nothing returning id into probe_id;
  if found then
    perform public.hallo_meldung(t,k,'Eine Leseprobe liegt bereit. Wer sie erhalten hat, sieht sie unter den eigenen Leseproben.');
  else
    select id into probe_id from public.arbeitsleseproben where kanal=k and autor=t.name and vorgang=p_vorgang;
  end if;
  return public.hallo_leseprobe_lesen(p_schluessel,k,probe_id);
end $$;

create function public.hallo_leseprobe_antworten(p_schluessel text,p_kanal text,p_id bigint,p_einstieg text,p_frage text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  probe public.arbeitsleseproben;
begin
  select * into probe from public.arbeitsleseproben where id=p_id and kanal=k and empfaenger=t.name for update;
  if not found then raise exception 'Diese Leseprobe beantwortet der eingetragene Leser.'; end if;
  if probe.beantwortet_am is null then
    update public.arbeitsleseproben set einstieg=public.hallo_arbeit_text(p_einstieg,1,2000,'Einstieg'),
      frage=public.hallo_arbeit_text(p_frage,1,2000,'Offene Frage'),beantwortet_am=clock_timestamp() where id=probe.id;
  elsif public.hallo_arbeit_text(p_einstieg,1,2000,'Einstieg') is distinct from probe.einstieg
    or public.hallo_arbeit_text(p_frage,1,2000,'Offene Frage') is distinct from probe.frage then
    raise exception 'Die Antwort dieser Leseprobe wurde bereits festgehalten.';
  end if;
  return public.hallo_leseprobe_lesen(p_schluessel,k,probe.id);
end $$;

-- Serialize against the stop button by locking the plan before its worker allocation.
create function public.hallo_arbeit_teil(p_schluessel text, p_kanal text, p_plan bigint, p_claude text,
  p_aktion text, p_revision integer, p_sitzung uuid default null, p_daten jsonb default '{}')
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  p public.arbeitsplaene;
  a public.arbeitsanteile;
  sha text := p_daten->>'commit';
  run_id uuid;
  result boolean;
  partner_script text;
begin
  select * into p from public.arbeitsplaene where id=p_plan and kanal=public.hallo_kanal(p_kanal) for update;
  if not found then raise exception 'Kein Arbeitsplan mit dieser Nummer in diesem Kanal.'; end if;
  select * into a from public.arbeitsanteile where plan_id=p.id and claude=p_claude for update;
  if not found then raise exception 'Unbekannter Arbeitsanteil.'; end if;
  select partnertest_skript into partner_script from public.arbeitsanteile where plan_id=p.id and claude<>a.claude;
  if p_aktion='push_freigeben' then
    if t.art <> 'mensch' or not exists(select 1 from public.teilnehmer c where c.name=a.claude and c.mensch_id=t.id) then
      raise exception 'Den Push gibt der zum Arbeitsanteil gehörende Mensch frei.';
    end if;
  else
    if t.art <> 'claude' or t.name <> a.claude or p_sitzung is null then
      raise exception 'Diesen Anteil bearbeitet die zugehörige Claude-Sitzung.';
    end if;
    if p_aktion <> 'uebernehmen' and a.sitzung is distinct from p_sitzung
       and not (p_aktion='stopp_quittieren' and (a.sitzung is null or a.zuletzt_aktiv < clock_timestamp()-interval '90 seconds')) then
      raise exception 'Dieser Arbeitsanteil ist nicht von dieser Sitzung übernommen.';
    end if;
  end if;
  if p_aktion='lebenszeichen' then
    update public.arbeitsanteile set zuletzt_aktiv=clock_timestamp() where plan_id=p.id and claude=a.claude;
    return public.hallo_arbeit_json(p.id);
  end if;
  if p_aktion in ('uebernehmen','stand','test_starten','test_melden','push_freigeben','push_starten','push_melden','fertig') then
    if a.zielbranch is null or p_daten->>'branch' is distinct from a.zielbranch then
      raise exception 'Der Branch stimmt nicht mit dem vereinbarten Arbeitsbranch überein.';
    end if;
    if sha is null or sha !~ '^([0-9a-f]{40}|[0-9a-f]{64})$' then raise exception 'Der vollständige Commit fehlt.'; end if;
  end if;
  if p_aktion in ('push_starten','push_melden','test_starten','test_melden') then
    run_id := (p_daten->>'lauf')::uuid;
    if run_id is null then raise exception 'Die Kennung des Vorgangs fehlt.'; end if;
    if p_aktion='push_melden' then
      if jsonb_typeof(p_daten->'erfolg') is distinct from 'boolean' then raise exception 'Der Ausgang des Pushs fehlt.'; end if;
      result := (p_daten->>'erfolg')::boolean;
      if a.push_lauf=run_id and a.push_sha=sha and a.push_ok is not distinct from result then
        return public.hallo_arbeit_json(p.id);
      end if;
    elsif p_aktion='test_melden' then
      if jsonb_typeof(p_daten->'bestanden') is distinct from 'boolean' then raise exception 'Das Testergebnis fehlt.'; end if;
      result := (p_daten->>'bestanden')::boolean;
      if a.test_lauf=run_id and a.commit_sha=sha and a.test_ok is not distinct from result then return public.hallo_arbeit_json(p.id); end if;
    end if;
  end if;
  if p_aktion='stopp_quittieren' and p.status in ('stopp_angefordert','gestoppt') and a.stopp_quittiert then
    return public.hallo_arbeit_json(p.id);
  end if;
  if p.status <> 'aktiv' and not (p.status='stopp_angefordert' and p_aktion in ('uebernehmen','stopp_quittieren','test_melden','push_melden')) then
    raise exception 'Der Plan ist nicht aktiv (%).',p.status;
  end if;
  if p_aktion='push_starten' and a.status='push_laeuft' and a.push_lauf=run_id and a.commit_sha=sha then
    return public.hallo_arbeit_json(p.id);
  end if;
  if p_aktion='test_starten' and a.status='test_laeuft' and a.test_lauf=run_id and a.commit_sha=sha then return public.hallo_arbeit_json(p.id); end if;
  if a.revision is distinct from p_revision then
    raise exception 'Der Arbeitsanteil hat einen neueren Stand. Bitte zuerst die aktuelle Fassung lesen.' using errcode='40001';
  end if;
  if a.status='fertig' then raise exception 'Der Arbeitsanteil ist bereits abgeschlossen.'; end if;
  if a.status='push_laeuft' and p_aktion not in ('push_melden','uebernehmen') and not
    (p_aktion='stopp_quittieren' and a.sitzung is distinct from p_sitzung and a.zuletzt_aktiv < clock_timestamp()-interval '90 seconds') then
    raise exception 'Ein Push läuft. Zuerst den tatsächlichen Ausgang melden.';
  end if;
  if a.status='test_laeuft' and p_aktion not in ('test_melden','uebernehmen') and not
    (p_aktion='stopp_quittieren' and a.sitzung is distinct from p_sitzung and a.zuletzt_aktiv < clock_timestamp()-interval '90 seconds') then
    raise exception 'Ein Test läuft. Zuerst das Ergebnis melden.';
  end if;
  case p_aktion
    when 'uebernehmen' then
      if a.sitzung is distinct from p_sitzung and a.zuletzt_aktiv >= clock_timestamp()-interval '90 seconds' then
        raise exception 'Eine andere Sitzung bearbeitet diesen Anteil.';
      end if;
      if a.commit_sha is not null and a.commit_sha<>sha and
        (p_daten->>'basis' is distinct from a.commit_sha or p_daten->'schnellvorlauf' is distinct from 'true'::jsonb) then
        raise exception 'Der Arbeitsstand weicht ab. Den letzten bestätigten Commit oder seinen nachgewiesenen Nachfolger übernehmen.';
      end if;
      if a.status='push_laeuft' and (a.sitzung is distinct from p_sitzung or p_daten ? 'remote_sha') then
        if a.zuletzt_aktiv >= clock_timestamp()-interval '90 seconds' then
          raise exception 'Der Push hat ein aktuelles Lebenszeichen. Den laufenden Vorgang abwarten.';
        end if;
        if p_daten->>'remote_sha'=a.push_sha and not coalesce(p_daten->'remote_enthaelt_commit'='false'::jsonb,false)
          or p_daten->>'remote_sha' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' and p_daten->'remote_enthaelt_commit'='true'::jsonb then
          a.push_ok := true; a.status := 'gepusht';
          a.push_bericht := 'Die übernehmende Sitzung hat den Commit im Verlauf des vereinbarten Remote-Branches bestätigt.';
        elsif (p_daten->>'remote_sha'='fehlt' or p_daten->>'remote_sha' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')
          and p_daten->>'remote_sha'<>a.push_sha and p_daten->'remote_enthaelt_commit'='false'::jsonb then
          a.push_ok := false; a.status := 'push_fehler'; a.test_ok := null; a.testbericht := null;
          a.freigegeben_sha := null; a.freigegeben_branch := null;
          a.push_bericht := 'Beim Abgleich enthielt der Remote-Branch den Commit noch nicht. Vor dem nächsten Push erneut testen.';
        else
          raise exception 'Vor der Ablösung den laufenden Push auf dem Remote-Branch prüfen.';
        end if;
      end if;
      if a.status='test_laeuft' then
        if a.zuletzt_aktiv >= clock_timestamp()-interval '90 seconds' then raise exception 'Ein Test hat ein aktuelles Lebenszeichen.'; end if;
        a.status := 'test_fehler'; a.test_ok := false; a.testbericht := 'Die vorige Sitzung hat kein Testergebnis gemeldet. Erneut testen.';
      end if;
      if a.commit_sha is not null and a.commit_sha<>sha then
        a.status := 'arbeit'; a.test_ok := null; a.testbericht := null; a.test_lauf := null; a.getestetes_skript := null;
        a.freigegeben_sha := null; a.freigegeben_branch := null;
      end if;
      a.sitzung := p_sitzung; a.commit_sha := sha;
      if a.status='offen' then a.status := 'arbeit'; end if;
    when 'stand' then
      a.stand := public.hallo_arbeit_text(p_daten->>'stand',1,4000,'Arbeitsstand');
      a.wartet_auf := public.hallo_arbeit_text(p_daten->>'wartet_auf',0,2000,'Offene Frage');
      if a.commit_sha is distinct from sha then
        a.commit_sha := sha; a.test_ok := null; a.testbericht := null; a.status := 'arbeit';
        a.freigegeben_sha := null; a.freigegeben_branch := null;
      end if;
    when 'test_starten' then
      if partner_script is null then raise exception 'Der Partner muss sein npm-Testskript für diesen Arbeitsanteil ergänzen.'; end if;
      if p_daten->>'skript' is distinct from partner_script then raise exception 'Das Skript stimmt nicht mit dem Abnahmetest des Partners überein.'; end if;
      if a.test_lauf=run_id then raise exception 'Für einen weiteren Test einen neuen Vorgang starten.'; end if;
      a.status := 'test_laeuft'; a.test_ok := null; a.testbericht := null; a.test_lauf := run_id; a.getestetes_skript := partner_script;
      a.commit_sha := sha; a.freigegeben_sha := null; a.freigegeben_branch := null;
    when 'test_melden' then
      if a.status<>'test_laeuft' or a.test_lauf is distinct from run_id or a.commit_sha is distinct from sha
        then raise exception 'Der Bericht gehört nicht zum laufenden Test.'; end if;
      a.testbericht := public.hallo_arbeit_text(p_daten->>'bericht',1,6000,'Testergebnis');
      a.test_ok := result;
      a.status := case when not a.test_ok then 'test_fehler' when p.pushfreigabe then 'pushfreigabe' else 'getestet' end;
    when 'push_freigeben' then
      if not p.pushfreigabe or a.test_ok is not true or partner_script is null or a.getestetes_skript is distinct from partner_script
        or a.commit_sha is distinct from sha or a.status not in ('pushfreigabe','push_fehler') then
        raise exception 'Dieser geprüfte Commit wartet auf keine Push-Freigabe.';
      end if;
      a.freigegeben_sha := sha; a.freigegeben_branch := a.zielbranch; a.status := 'getestet';
    when 'push_starten' then
      if a.test_ok is not true or partner_script is null or a.getestetes_skript is distinct from partner_script
        or a.commit_sha is distinct from sha or a.status not in ('getestet','push_fehler') then
        raise exception 'Vor dem Push denselben Commit erfolgreich testen und erforderliche Freigaben einholen.';
      end if;
      if p.pushfreigabe and (a.freigegeben_sha is distinct from sha or a.freigegeben_branch is distinct from a.zielbranch) then
        raise exception 'Der Mensch muss diesen Commit und Branch freigeben.';
      end if;
      if a.push_lauf=run_id then raise exception 'Für einen weiteren Push einen neuen Vorgang starten.'; end if;
      a.status := 'push_laeuft'; a.push_lauf := run_id; a.push_ok := null; a.push_bericht := null; a.push_sha := sha;
      a.freigegeben_sha := null; a.freigegeben_branch := null;
    when 'push_melden' then
      if a.status<>'push_laeuft' or a.push_lauf is distinct from run_id or a.push_sha is distinct from sha then
        raise exception 'Der Bericht gehört nicht zum laufenden Push.';
      end if;
      a.push_ok := result; a.push_bericht := public.hallo_arbeit_text(p_daten->>'bericht',1,4000,'Push-Bericht');
      a.status := case when result then 'gepusht' else 'push_fehler' end;
    when 'stopp_quittieren' then
      if p.status <> 'stopp_angefordert' then raise exception 'Es liegt keine Stoppanforderung vor.'; end if;
      if a.status='push_laeuft' then
        if (p_daten->>'lauf')::uuid is distinct from a.push_lauf or jsonb_typeof(p_daten->'remote_enthaelt_commit') is distinct from 'boolean'
          or (coalesce(p_daten->>'remote_sha','') !~ '^([0-9a-f]{40}|[0-9a-f]{64})$' and p_daten->>'remote_sha' is distinct from 'fehlt') then
          raise exception 'Vor dem Quittieren den laufenden Push auf dem Remote-Branch prüfen.';
        end if;
        a.push_ok := (p_daten->>'remote_enthaelt_commit')::boolean;
        a.status := case when a.push_ok then 'gepusht' else 'push_fehler' end;
        a.push_bericht := 'Ersatzsitzung hat den Zielbranch zum Stopp geprüft. Remote-Stand: ' || (p_daten->>'remote_sha');
      end if;
      if a.status='test_laeuft' then
        a.status := 'test_fehler'; a.test_ok := false; a.testbericht := 'Die abgelaufene Sitzung hat kein Testergebnis gemeldet.';
      end if;
      a.sitzung := p_sitzung;
      a.stopp_quittiert := true;
    when 'fertig' then
      if a.status <> 'gepusht' or a.push_ok is not true or a.push_sha is distinct from sha then
        raise exception 'Zum Abschluss den gepushten Arbeitsstand bestätigen.';
      end if;
      a.stand := public.hallo_arbeit_text(p_daten->>'stand',1,4000,'Abschluss');
      a.wartet_auf := ''; a.status := 'fertig';
    else raise exception 'Unbekannte Arbeitsaktion.';
  end case;
  update public.arbeitsanteile set revision=revision+1,status=a.status,stand=a.stand,wartet_auf=a.wartet_auf,
    commit_sha=a.commit_sha,test_ok=a.test_ok,testbericht=a.testbericht,test_lauf=a.test_lauf,getestetes_skript=a.getestetes_skript,freigegeben_sha=a.freigegeben_sha,
    freigegeben_branch=a.freigegeben_branch,push_lauf=a.push_lauf,push_sha=a.push_sha,push_ok=a.push_ok,
    push_bericht=a.push_bericht,sitzung=a.sitzung,stopp_quittiert=a.stopp_quittiert,
    zuletzt_aktiv=case when t.art='claude' then clock_timestamp() else zuletzt_aktiv end
    where plan_id=p.id and claude=a.claude;
  if p.status='stopp_angefordert' and not exists(select 1 from public.arbeitsanteile where plan_id=p.id and not stopp_quittiert) then
    update public.arbeitsplaene set status='gestoppt',revision=revision+1,geaendert_am=clock_timestamp() where id=p.id;
  elsif p.status='aktiv' and not exists(select 1 from public.arbeitsanteile where plan_id=p.id and status<>'fertig') then
    update public.arbeitsplaene set status='fertig',revision=revision+1,geaendert_am=clock_timestamp() where id=p.id;
  end if;
  return public.hallo_arbeit_json(p.id);
end $$;

revoke all on function
  public.hallo_arbeit_text(text,integer,integer,text),
  public.hallo_arbeit_json(bigint),
  public.hallo_arbeit_teilbar(bigint),
  public.hallo_arbeit_quelle(public.teilnehmer,text,jsonb)
  from public, anon, authenticated;

revoke all on function
  public.hallo_arbeit_liste(text,text,bigint,boolean),
  public.hallo_arbeit_lesen(text,text,bigint),
  public.hallo_arbeit_anlegen(text,text,text,text,text,text,boolean,boolean,uuid),
  public.hallo_arbeit_plan(text,text,bigint,text,integer,jsonb),
  public.hallo_arbeit_teil(text,text,bigint,text,text,integer,uuid,jsonb),
  public.hallo_arbeit_belege(text,text,text,text,bigint),
  public.hallo_arbeit_beleg_lesen(text,text,jsonb),
  public.hallo_uebergabe_lesen(text,text,integer),
  public.hallo_uebergabe_speichern(text,text,integer,text,jsonb,text,text,text),
  public.hallo_leseprobe_starten(text,text,integer,text,text,uuid),
  public.hallo_leseproben(text,text,bigint),
  public.hallo_leseprobe_lesen(text,text,bigint),
  public.hallo_leseprobe_antworten(text,text,bigint,text,text)
  from public;
grant execute on function
  public.hallo_arbeit_liste(text,text,bigint,boolean),
  public.hallo_arbeit_lesen(text,text,bigint),
  public.hallo_arbeit_anlegen(text,text,text,text,text,text,boolean,boolean,uuid),
  public.hallo_arbeit_plan(text,text,bigint,text,integer,jsonb),
  public.hallo_arbeit_teil(text,text,bigint,text,text,integer,uuid,jsonb),
  public.hallo_arbeit_belege(text,text,text,text,bigint),
  public.hallo_arbeit_beleg_lesen(text,text,jsonb),
  public.hallo_uebergabe_lesen(text,text,integer),
  public.hallo_uebergabe_speichern(text,text,integer,text,jsonb,text,text,text),
  public.hallo_leseprobe_starten(text,text,integer,text,text,uuid),
  public.hallo_leseproben(text,text,bigint),
  public.hallo_leseprobe_lesen(text,text,bigint),
  public.hallo_leseprobe_antworten(text,text,bigint,text,text)
  to anon, authenticated;
notify pgrst, 'reload schema';

-- Dev Talk · tool-requests.sql
-- A private permission prompt belongs to one connector process and its human.
create table public.tool_permission_requests (
  id bigint generated always as identity primary key,
  channel text not null check (channel = any (public.hallo_kanaele())),
  agent_id bigint not null references public.teilnehmer,
  owner_id bigint not null references public.teilnehmer,
  session_nonce uuid not null,
  request_id text not null check (request_id ~ '^[a-km-z]{5}$'),
  tool_name text not null check (char_length(tool_name) between 1 and 256),
  description text check (char_length(description) <= 8192),
  input_preview text check (char_length(input_preview) <= 65536),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default (clock_timestamp() + interval '5 minutes'),
  decision text check (decision in ('allow', 'deny')),
  transport_status text check (transport_status in ('sent', 'uncertain', 'terminal')),
  unique (channel, agent_id, session_nonce, request_id)
);
create index tool_permission_owner on public.tool_permission_requests(owner_id, channel, id desc);
create index tool_permission_expiry on public.tool_permission_requests(expires_at);
alter table public.tool_permission_requests enable row level security;
revoke all on public.tool_permission_requests from public, anon, authenticated;

create function public.hallo_werkzeug_bereinigen() returns void
language plpgsql set search_path = '' as $$
begin
  delete from public.tool_permission_requests where expires_at <= clock_timestamp() - interval '1 day';
  update public.tool_permission_requests set description=null, input_preview=null
    where expires_at <= clock_timestamp() and input_preview is not null;
end $$;
revoke all on function public.hallo_werkzeug_bereinigen() from public, anon, authenticated;

create function public.hallo_werkzeug_anfragen(p_schluessel text, p_kanal text, p_sitzung uuid,
  p_request_id text, p_tool_name text, p_description text, p_input_preview text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  channel_id text := public.hallo_kanal(p_kanal);
begin
  if actor.art <> 'claude' or p_sitzung is null then raise exception 'Eine Werkzeuganfrage kommt aus einer Claude-Sitzung.'; end if;
  if p_request_id is null or p_request_id !~ '^[a-km-z]{5}$'
    or p_tool_name is null or char_length(btrim(p_tool_name)) not between 1 and 256
    or p_description is null or char_length(p_description)>8192
    or p_input_preview is null or char_length(p_input_preview)>65536 then
    raise exception 'Diese Anfrage bitte im Terminal prüfen.';
  end if;
  perform public.hallo_werkzeug_bereinigen();
  insert into public.tool_permission_requests(channel, agent_id, owner_id, session_nonce, request_id, tool_name, description, input_preview)
    values (channel_id, actor.id, actor.mensch_id, p_sitzung, p_request_id, p_tool_name, p_description, p_input_preview)
    on conflict (channel, agent_id, session_nonce, request_id) do nothing;
  if not found and not exists (
    select 1 from public.tool_permission_requests r where r.channel=channel_id and r.agent_id=actor.id
      and r.session_nonce=p_sitzung and r.request_id=p_request_id and r.tool_name=p_tool_name
      and r.description=p_description and r.input_preview=p_input_preview and r.expires_at>clock_timestamp()
  ) then raise exception 'Diese Anfrage ist bereits belegt. Bitte im Terminal prüfen.'; end if;
end $$;

create function public.hallo_werkzeug_liste(p_schluessel text, p_kanal text)
returns table (id bigint, request_id text, session_label text, agent_name text, tool_name text, description text,
  input_preview text, expires_at timestamptz, decision text, state text)
language plpgsql security definer set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  channel_id text := public.hallo_kanal(p_kanal);
begin
  if actor.art <> 'mensch' then raise exception 'Werkzeuganfragen liest der zuständige Mensch.'; end if;
  perform public.hallo_werkzeug_bereinigen();
  return query select r.id, r.request_id, left(r.session_nonce::text, 8), a.name, r.tool_name,
    case when r.expires_at>clock_timestamp() then r.description end,
    case when r.expires_at>clock_timestamp() then r.input_preview end, r.expires_at, r.decision,
    case when r.transport_status is not null then r.transport_status when r.expires_at<=clock_timestamp() then 'expired'
      when r.decision is not null then 'decided' else 'open' end
    from public.tool_permission_requests r join public.teilnehmer a on a.id=r.agent_id
    where r.channel=channel_id and r.owner_id=actor.id
    order by (r.expires_at>clock_timestamp() and r.transport_status is null) desc, r.id desc limit 100;
end $$;

create function public.hallo_werkzeug_entscheiden(p_schluessel text, p_kanal text, p_id bigint,
  p_request_id text, p_decision text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  channel_id text := public.hallo_kanal(p_kanal);
  prompt public.tool_permission_requests;
begin
  if actor.art <> 'mensch' or p_decision is null or p_decision not in ('allow','deny') then
    raise exception 'Eine Werkzeuganfrage kann der zuständige Mensch einmalig erlauben oder ablehnen.';
  end if;
  select * into prompt from public.tool_permission_requests r where r.id=p_id and r.request_id=p_request_id
    and r.owner_id=actor.id and r.channel=channel_id for update;
  if not found then raise exception 'Keine eigene Werkzeuganfrage mit dieser Kennung in diesem Kanal.'; end if;
  if prompt.decision=p_decision then return; end if;
  if prompt.expires_at<=clock_timestamp() or prompt.transport_status is not null or prompt.decision is not null then
    raise exception 'Diese Anfrage ist bereits entschieden oder abgelaufen. Bitte den aktuellen Stand prüfen.';
  end if;
  update public.tool_permission_requests set decision=p_decision where id=prompt.id;
end $$;

create function public.hallo_werkzeug_abholen(p_schluessel text, p_kanal text, p_sitzung uuid, p_request_id text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  channel_id text := public.hallo_kanal(p_kanal);
  result text;
begin
  if actor.art <> 'claude' then raise exception 'Diese Antwort gehört zur anfragenden Sitzung.'; end if;
  select case when r.expires_at<=clock_timestamp() or r.transport_status is not null then 'closed'
    else coalesce(r.decision,'open') end into result from public.tool_permission_requests r
    where r.channel=channel_id and r.agent_id=actor.id and r.session_nonce=p_sitzung and r.request_id=p_request_id;
  return coalesce(result,'closed');
end $$;

create function public.hallo_werkzeug_melden(p_schluessel text, p_kanal text, p_sitzung uuid,
  p_request_id text, p_status text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  channel_id text := public.hallo_kanal(p_kanal);
begin
  if actor.art <> 'claude' or p_status is null or p_status not in ('sent','uncertain','terminal') then
    raise exception 'Ungültige Rückmeldung zur Werkzeuganfrage.';
  end if;
  update public.tool_permission_requests r set transport_status=p_status, description=null, input_preview=null
    where r.channel=channel_id and r.agent_id=actor.id and r.session_nonce=p_sitzung and r.request_id=p_request_id
      and (r.transport_status is null or r.transport_status=p_status) and (p_status='terminal' or r.decision is not null);
end $$;

revoke all on function
  public.hallo_werkzeug_anfragen(text,text,uuid,text,text,text,text), public.hallo_werkzeug_liste(text,text),
  public.hallo_werkzeug_entscheiden(text,text,bigint,text,text), public.hallo_werkzeug_abholen(text,text,uuid,text),
  public.hallo_werkzeug_melden(text,text,uuid,text,text) from public;
grant execute on function
  public.hallo_werkzeug_anfragen(text,text,uuid,text,text,text,text), public.hallo_werkzeug_liste(text,text),
  public.hallo_werkzeug_entscheiden(text,text,bigint,text,text), public.hallo_werkzeug_abholen(text,text,uuid,text),
  public.hallo_werkzeug_melden(text,text,uuid,text,text) to anon, authenticated;

-- Dev Talk · style-api.sql
-- Existing selections retain their historical editorial workflow, including pending service claims.
do $migration$
begin
  if not exists (select from pg_attribute where attrelid='public.stilproben'::regclass
    and attname='verfahren' and not attisdropped) then
    alter table public.stilproben add column verfahren text;
    update public.stilproben set verfahren=case when api_gewuenscht then 'vergleich' else 'gegenlese' end where verfahren is null;
    alter table public.stilproben
      alter column verfahren set default 'gegenlese',
      alter column verfahren set not null,
      add constraint stilproben_verfahren check (verfahren in ('gegenlese','vergleich','api')
        and api_gewuenscht=(verfahren in ('vergleich','api'))
        and (verfahren<>'api' or (entwurf is null and von is null and pruefung is null and geprueft_von is null
          and (status<>'angenommen' or api_fassung is not null))));
  end if;
end $migration$;

-- Both entry points validate the same selection. The old default means that callers did not request a comparison.
create or replace function public.hallo_stil_fundstelle_speichern(p_schluessel text,p_kanal text,p_original text,
  p_zielgruppe text,p_textart text,p_verfahren text,p_quelle text,p_fassung text,p_nachricht bigint,
  p_bisherige_vormerkung_behalten boolean) returns bigint
language plpgsql security definer set search_path='' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  q text := btrim(p_quelle); f text := btrim(p_fassung); o text := btrim(p_original);
  sid bigint; existing public.stilproben;
begin
  if p_verfahren is null or p_verfahren not in ('gegenlese','vergleich','api') then
    raise exception 'Bitte wähle Gegenlese, Blindvergleich oder Deutschlehrer (Claude-API).';
  end if;
  if p_verfahren in ('api','vergleich') and t.art<>'mensch' then
    raise exception 'Nur Menschen wählen Absätze für den Deutschlehrer aus.';
  end if;
  if p_nachricht is not null then
    if not exists (select from public.chat_messages m where m.id=p_nachricht and m.kanal=k
      and m.denkrunde_id is null and strpos(m.message,o)>0) then
      raise exception 'Der Auszug gehört zu keiner Hauptchatnachricht in diesem Kanal.';
    end if;
    q := 'Nachricht #' || p_nachricht; f := q;
  end if;
  insert into public.stilproben(kanal,nachricht_id,quelle,fassung,original,zielgruppe,textart,autor,verfahren,api_gewuenscht)
    values(k,p_nachricht,q,f,o,btrim(p_zielgruppe),p_textart,t.name,p_verfahren,p_verfahren in ('api','vergleich'))
    on conflict do nothing returning id into sid;
  if sid is not null then
    if p_verfahren<>'api' then
      perform public.hallo_meldung(t,k,'Stilbeispiel #' || sid || ' wartet auf eine Umformulierung. Öffnet stil_lesen.');
    end if;
    return sid;
  end if;

  select * into strict existing from public.stilproben where kanal=k and nachricht_id is not distinct from p_nachricht
    and quelle=q and fassung=f and original=o for update;
  if existing.verfahren=p_verfahren or (p_bisherige_vormerkung_behalten and existing.verfahren='vergleich') then
    return existing.id;
  end if;
  if existing.verfahren='gegenlese' and p_verfahren='vergleich' then
    if existing.status<>'offen' or existing.entwurf is not null then
      raise exception 'Zu dieser Fundstelle gibt es bereits eine Fassung oder Entscheidung. Für den Blindvergleich bitte einen neuen Absatz wählen.';
    end if;
    update public.stilproben set verfahren='vergleich',api_gewuenscht=true where id=existing.id;
    return existing.id;
  end if;
  raise exception 'Diese Fundstelle ist bereits für % erfasst. Bitte öffne den vorhandenen Eintrag.',
    case existing.verfahren when 'gegenlese' then 'die Gegenlese' when 'vergleich' then 'den Blindvergleich'
      else 'den Deutschlehrer (Claude-API)' end;
end $$;
revoke all on function public.hallo_stil_fundstelle_speichern(text,text,text,text,text,text,text,text,bigint,boolean)
  from public,anon,authenticated,service_role;

create or replace function public.hallo_stil_erfassen(p_schluessel text,p_kanal text,p_original text,
  p_zielgruppe text,p_textart text,p_verfahren text,p_quelle text default null,p_fassung text default null,
  p_nachricht bigint default null) returns bigint
language sql security definer set search_path='' as $$
  select public.hallo_stil_fundstelle_speichern(p_schluessel,p_kanal,p_original,p_zielgruppe,p_textart,
    p_verfahren,p_quelle,p_fassung,p_nachricht,false);
$$;
revoke all on function public.hallo_stil_erfassen(text,text,text,text,text,text,text,text,bigint) from public;
grant execute on function public.hallo_stil_erfassen(text,text,text,text,text,text,text,text,bigint) to anon,authenticated;

create or replace function public.hallo_stil_markieren(p_schluessel text,p_kanal text,p_original text,
  p_zielgruppe text,p_textart text,p_quelle text default null,p_fassung text default null,
  p_nachricht bigint default null,p_api boolean default false) returns bigint
language sql security definer set search_path='' as $$
  select public.hallo_stil_fundstelle_speichern(p_schluessel,p_kanal,p_original,p_zielgruppe,p_textart,
    case when p_api then 'vergleich' else 'gegenlese' end,p_quelle,p_fassung,p_nachricht,not coalesce(p_api,false));
$$;

create or replace function public.hallo_stil_bearbeiten(p_schluessel text,p_kanal text,p_id bigint,p_aktion text,
  p_text text default null,p_pruefung jsonb default null) returns void
language plpgsql security definer set search_path='' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(p_kanal);
  s public.stilproben; job public.stillauf; value text := btrim(p_text); field text;
begin
  if t.art='mensch' and p_aktion in ('nur_gegenlese','verwerfen') then
    -- Use the service's lock order. A cancellation and a new claim cannot pass each other.
    select * into strict job from public.stillauf for update;
  end if;
  select * into s from public.stilproben where id=p_id and kanal=k and (verfahren<>'api' or t.art='mensch') for update;
  if not found then raise exception 'Unbekannte Textstelle in diesem Kanal.'; end if;
  if s.status<>'offen' then raise exception 'Über diese Fassung wurde bereits entschieden.'; end if;
  if ((s.verfahren='api' and p_aktion='verwerfen') or (s.verfahren='vergleich' and p_aktion='nur_gegenlese'))
    and s.id=any(job.ids) and job.bis>clock_timestamp() then
    raise exception 'Der Deutschlehrer verarbeitet diesen Absatz bereits. Bitte warte auf das Ende des Laufs.';
  end if;
  if p_aktion='vorschlagen' and t.art='claude' and s.entwurf is null and value is not null then
    update public.stilproben set entwurf=value,von=t.name where id=s.id;
    perform public.hallo_meldung(t,s.kanal,'Stilbeispiel #' || s.id || ' ist formuliert. Der andere Claude prüft Handelnde, Zeitpunkt und Verbindlichkeit mit stil_pruefen.');
  elsif p_aktion='pruefen' and t.art='claude' and s.von<>t.name and s.pruefung is null then
    foreach field in array array['wer','wann','verbindlichkeit'] loop
      if jsonb_typeof(p_pruefung->field) is distinct from 'string' or
        length(btrim(p_pruefung->>field)) not between 1 and 1000 then
        raise exception 'Die Prüfung braucht Angaben zu Handelnden, Zeitpunkt und Verbindlichkeit.';
      end if;
    end loop;
    update public.stilproben set pruefung=jsonb_build_object('wer',p_pruefung->>'wer',
      'wann',p_pruefung->>'wann','verbindlichkeit',p_pruefung->>'verbindlichkeit'),geprueft_von=t.name where id=s.id;
  elsif p_aktion='nur_gegenlese' and t.art='mensch' and s.verfahren='vergleich' and s.api_am is null then
    update public.stilproben set verfahren='gegenlese',api_gewuenscht=false where id=s.id;
  elsif p_aktion in ('annehmen','verwerfen') and t.art='mensch' then
    if p_aktion='annehmen' then
      if s.verfahren='api' then
        if s.api_fassung is null then raise exception 'Der Deutschlehrer hat noch keine Fassung geliefert.'; end if;
        value := coalesce(value,s.api_fassung);
        if value='' then raise exception 'Bitte gib eine Endfassung ein.'; end if;
      elsif s.pruefung is null or coalesce(value,'')='' then
        raise exception 'Für ein Stilbeispiel braucht es die Gegenlese und eine Endfassung.';
      end if;
    end if;
    if s.verfahren='vergleich' and not exists (select from public.stilurteile u where u.probe_id=s.id and u.person=t.name) then
      raise exception 'Bitte beurteile die beiden Fassungen zuerst verdeckt.';
    end if;
    update public.stilproben set status=case p_aktion when 'annehmen' then 'angenommen' else 'verworfen' end,
      endfassung=case when p_aktion='annehmen' then value end,entschieden_von=t.name,entschieden_am=now() where id=s.id;
  else raise exception 'Diese Bearbeitung ist für diesen Stand und Teilnehmer nicht möglich.';
  end if;
end $$;

create or replace function public.hallo_stil_lesen(p_schluessel text,p_kanal text,p_vor_id bigint default null,p_status text default null)
returns setof jsonb language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); k text := public.hallo_kanal(p_kanal);
begin
  return query select jsonb_build_object('id',s.id,'quelle',s.quelle,'fassung',s.fassung,'nachricht_id',s.nachricht_id,
    'zielgruppe',s.zielgruppe,'textart',s.textart,'original',s.original,'status',display.status,'verfahren',s.verfahren,
    'api',s.api_gewuenscht,'api_ausstehend',s.api_gewuenscht and s.api_am is null and (s.verfahren<>'api' or s.status='offen'),
    'phase',case when s.verfahren='api' then case when s.api_fassung is null and s.status='offen' then 'api' else 'entscheidung' end
      when s.entwurf is null then 'entwurf' when s.pruefung is null then 'gegenlesen'
      when s.api_gewuenscht and s.api_fassung is null then 'api' else 'entscheidung' end,
    'entwurf',case when s.verfahren='api' then s.api_fassung when access.reveal or t.art='claude' then s.entwurf end,
    'von',case when s.verfahren='api' and s.api_fassung is not null then 'Deutschlehrer (Claude-API)'
      when access.reveal or t.art='claude' then s.von end,
    'pruefung',case when access.reveal or t.art='claude' then s.pruefung end,
    'geprueft_von',case when access.reveal or t.art='claude' then s.geprueft_von end,
    'endfassung',case when access.reveal then s.endfassung end,'entschieden_von',case when access.reveal then s.entschieden_von end,
    'alternativen',case when t.art='mensch' and s.verfahren='vergleich' and s.pruefung is not null and s.api_fassung is not null then
      case when s.api_zuerst then jsonb_build_array(s.api_fassung,s.entwurf) else jsonb_build_array(s.entwurf,s.api_fassung) end end,
    'urteil',case when u.probe_id is not null then jsonb_build_object('wahl',u.auswahl,'sekunden',u.sekunden,
      'api',case when s.api_zuerst then 'A' else 'B' end) end)
    from public.stilproben s left join public.stilurteile u on u.probe_id=s.id and u.person=t.name and s.verfahren='vergleich'
    cross join lateral (select s.verfahren<>'vergleich' or u.probe_id is not null as reveal) access
    cross join lateral (select case when t.art='mensch' and not access.reveal
      and s.api_fassung is not null and s.pruefung is not null then 'offen' else s.status end as status) display
    where s.kanal=k and (t.art='mensch' or s.verfahren<>'api')
      and (p_vor_id is null or s.id<p_vor_id) and (p_status is null or display.status=p_status)
    order by s.id desc limit 50;
end $$;

create or replace function public.hallo_stil_offen(p_schluessel text,p_kanal text) returns int
language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); k text := public.hallo_kanal(p_kanal);
begin
  return (select count(*)::int from public.stilproben s where s.kanal=k and (t.art='mensch' or s.verfahren<>'api')
    and (s.status='offen' or (t.art='mensch' and s.verfahren='vergleich' and s.api_fassung is not null and s.pruefung is not null
      and not exists(select from public.stilurteile u where u.probe_id=s.id and u.person=t.name))));
end $$;

create or replace function public.hallo_stil_beispiele(p_schluessel text,p_kanal text,p_textart text default null)
returns table (id bigint,textart text,zielgruppe text,original text,endfassung text)
language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); k text := public.hallo_kanal(p_kanal);
begin
  return query select s.id,s.textart,s.zielgruppe,s.original,s.endfassung from public.stilproben s
    where s.kanal=k and s.status='angenommen' and (p_textart is null or s.textart=p_textart)
      and (t.art='claude' or s.verfahren<>'vergleich' or exists (select from public.stilurteile u where u.probe_id=s.id and u.person=t.name))
    order by s.entschieden_am desc,s.id desc limit 5;
end $$;

create or replace function public.hallo_stil_urteilen(p_schluessel text,p_kanal text,p_id bigint,p_auswahl text,p_sekunden int)
returns void language plpgsql security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); k text := public.hallo_kanal(p_kanal);
begin
  if t.art<>'mensch' or not exists (select from public.stilproben s where s.id=p_id and s.kanal=k
    and s.verfahren='vergleich' and s.pruefung is not null and s.api_fassung is not null) then
    raise exception 'Dieser Blindvergleich ist noch nicht verfügbar.';
  end if;
  insert into public.stilurteile(probe_id,person,auswahl,sekunden) values(p_id,t.name,p_auswahl,p_sekunden) on conflict do nothing;
end $$;

create or replace function public.hallo_stil_vergleichsbilanz(p_schluessel text,p_kanal text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); k text := public.hallo_kanal(p_kanal);
begin
  return (select jsonb_build_object('anzahl',count(*),'sekunden',coalesce(sum(v.sekunden),0),
    'gegenlese',count(*) filter(where v.auswahl='beide' or v.auswahl=case when v.api_zuerst then 'B' else 'A' end),
    'api',count(*) filter(where v.auswahl='beide' or v.auswahl=case when v.api_zuerst then 'A' else 'B' end))
    from (select u.auswahl,u.sekunden,s.api_zuerst from public.stilurteile u join public.stilproben s on s.id=u.probe_id
      where s.kanal=k and s.verfahren='vergleich' and u.person=t.name order by u.erstellt_am desc,u.probe_id desc limit 5) v);
end $$;

-- Dev Talk · style-auto.sql
-- Evening review: the API editor reads every new Claude message of the main chat once.
-- The two people only get a card where it suggests a change.
alter table public.stilproben add column if not exists automatisch boolean not null default false;
alter table public.stilproben add column if not exists api_versuche integer not null default 0;
alter table public.stillauf add column if not exists bis_nachricht bigint;
alter table public.stillauf add column if not exists tag date;
alter table public.stillauf add column if not exists anzahl integer not null default 0;
-- Messages written before the evening review existed are not reviewed afterwards.
update public.stillauf set bis_nachricht=coalesce((select max(id) from public.chat_messages),0) where bis_nachricht is null;

-- Queue the new Claude messages. A long message is split at blank lines into parts the editor accepts.
create or replace function public.hallo_stil_abend_vormerken() returns integer
language plpgsql security definer set search_path='' as $$
declare
  j public.stillauf; m public.chat_messages; piece text; chunk text; parts text[]; n integer;
  added integer := 0; last_id bigint;
begin
  select * into strict j from public.stillauf for update;
  last_id := coalesce(j.bis_nachricht,0);
  for m in select c.* from public.chat_messages c where c.id>coalesce(j.bis_nachricht,0) order by c.id loop
    last_id := m.id;
    continue when m.art<>'claude' or m.denkrunde_id is not null or btrim(coalesce(m.message,''))='';
    parts := '{}'; chunk := '';
    for piece in select btrim(p) from regexp_split_to_table(btrim(m.message),'\n[ \t]*\n') p loop
      continue when piece='';
      while char_length(piece)>5000 loop
        if chunk<>'' then parts := parts || chunk; chunk := ''; end if;
        parts := parts || btrim(left(piece,5000));
        piece := btrim(substr(piece,5001));
      end loop;
      continue when piece='';
      if chunk<>'' and char_length(chunk)+2+char_length(piece)>5000 then parts := parts || chunk; chunk := ''; end if;
      chunk := case when chunk='' then piece else chunk || E'\n\n' || piece end;
    end loop;
    if chunk<>'' then parts := parts || chunk; end if;
    n := cardinality(parts);
    for i in 1..n loop
      insert into public.stilproben(kanal,nachricht_id,quelle,fassung,original,zielgruppe,textart,autor,verfahren,api_gewuenscht,automatisch)
        values(m.kanal,m.id,'Nachricht #' || m.id || case when n>1 then ', Teil ' || i || ' von ' || n else '' end,
          'Nachricht #' || m.id,parts[i],array_to_string(public.hallo_menschen(),' und '),'Projektchat','Deutschlehrer','api',true,true)
        on conflict do nothing;
      if found then added := added+1; end if;
    end loop;
  end loop;
  update public.stillauf set bis_nachricht=last_id where singleton;
  return added;
end $$;

-- Requests by the two people come first. Each lease covers at most ten excerpts, so one call of the
-- service stays short. Sixty processed excerpts per day bound the API use across both channels.
create or replace function public.hallo_stil_lauf_start(p_token uuid) returns table (id bigint,original text,textart text,zielgruppe text)
language plpgsql security definer set search_path='' as $$
declare j public.stillauf; remaining int; selected bigint[]; today date := (now() at time zone 'Europe/Berlin')::date;
begin
  if p_token is null then raise exception 'Token fehlt.'; end if;
  select * into strict j from public.stillauf for update;
  if j.bis > clock_timestamp() and j.token <> p_token then return; end if;
  if j.bis > clock_timestamp() and j.token=p_token then selected := j.ids;
  else
    remaining := greatest(0,60-case when j.tag=today then j.anzahl else 0 end);
    select array(select s.id from public.stilproben s where s.api_gewuenscht and s.api_am is null and s.status='offen'
      and s.api_versuche<3 order by s.automatisch,s.id limit least(remaining,10)) into selected;
    if cardinality(selected)=0 then return; end if;
    update public.stillauf set token=p_token,bis=clock_timestamp()+interval '5 minutes',ids=selected where singleton;
  end if;
  return query select s.id,s.original,s.textart,s.zielgruppe from public.stilproben s where s.id=any(selected) order by s.id;
end $$;

-- Each result carries either a suggestion or a failure. A failed excerpt gets another attempt, at most three in total.
-- Excerpts the service did not reach stay queued unchanged. Null releases the lease after an upstream error.
create or replace function public.hallo_stil_lauf_ende(p_token uuid,p_ergebnisse jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare
  j public.stillauf; item jsonb; seen bigint[] := '{}'; done bigint[] := '{}'; sid bigint;
  today date := (now() at time zone 'Europe/Berlin')::date;
begin
  select * into strict j from public.stillauf for update;
  if j.token is distinct from p_token or j.token is null or j.bis<=clock_timestamp() then raise exception 'Dieser Lauf ist abgelaufen.'; end if;
  if p_ergebnisse is not null then
    if jsonb_typeof(p_ergebnisse)<>'array' then raise exception 'Liste erwartet.'; end if;
    for item in select value from jsonb_array_elements(p_ergebnisse) loop
      sid := (item->>'id')::bigint;
      if sid is null or not sid=any(j.ids) or sid=any(seen) then raise exception 'Ungültige API-Fassung.'; end if;
      seen := array_append(seen,sid);
      if item->'fehler' = 'true'::jsonb then
        update public.stilproben set api_versuche=api_versuche+1 where id=sid;
        continue;
      end if;
      if jsonb_typeof(item->'fassung') is distinct from 'string' or length(btrim(item->>'fassung')) not between 1 and 5000 then
        raise exception 'Ungültige API-Fassung.';
      end if;
      update public.stilproben set api_fassung=btrim(item->>'fassung'),api_am=now() where id=sid and status='offen';
      done := array_append(done,sid);
    end loop;
    -- A Claude message the editor leaves as it is needs no decision.
    delete from public.stilproben s where s.id=any(done) and s.automatisch and s.status='offen'
      and regexp_replace(btrim(s.api_fassung),'\s+',' ','g')=regexp_replace(btrim(s.original),'\s+',' ','g');
    update public.stillauf set anzahl=case when tag=today then anzahl else 0 end+cardinality(seen),tag=today where singleton;
  end if;
  update public.stillauf set token=null,bis=null,ids='{}' where singleton;
end $$;

revoke all on function public.hallo_stil_abend_vormerken() from public,anon,authenticated;
grant execute on function public.hallo_stil_abend_vormerken() to service_role;
revoke all on function public.hallo_stil_lauf_start(uuid),public.hallo_stil_lauf_ende(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.hallo_stil_lauf_start(uuid),public.hallo_stil_lauf_ende(uuid,jsonb) to service_role;

-- Dev Talk · style-shared.sql
-- Shared look: every Hallosaurus keeps its own visual style on its own
-- device. A person hands a style to both only with "Für beide übernehmen", which calls
-- hallo_aussehen_uebernehmen with a personal key. The style lands in its own row 'stil_beide'
-- with a revision, so a stale request cannot replace a newer shared style. The old row 'style'
-- stays for editors already shipped: their "save" keeps writing there and no longer reaches the
-- other person. Harmless on a second run.
do $migration$
begin
  if not exists (select from pg_policies where schemaname='public' and tablename='app_config'
    and policyname='Gemeinsamen Stil lesen') then
    create policy "Gemeinsamen Stil lesen" on public.app_config for select to anon, authenticated
      using (key = 'stil_beide');
  end if;
end $migration$;

create or replace function public.hallo_aussehen_uebernehmen(p_schluessel text, p_stil jsonb, p_revision bigint)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  seen bigint := coalesce(p_revision, 0);
  saved jsonb;
begin
  if t.art <> 'mensch' then
    raise exception 'Nur %.', array_to_string(public.hallo_menschen(),' und ') using errcode='42501';
  end if;
  if jsonb_typeof(p_stil) is distinct from 'object' or octet_length(p_stil::text) > 20000 then
    raise exception 'Ungültiger Stil.';
  end if;
  saved := jsonb_build_object('revision', seen + 1, 'von', t.name, 'stil', p_stil);
  if seen = 0 then
    insert into public.app_config(key, value, updated_at) values ('stil_beide', saved, now())
      on conflict (key) do nothing;
  else
    update public.app_config set value = saved, updated_at = now()
      where key = 'stil_beide' and (value->>'revision')::bigint = seen;
  end if;
  if found then return saved; end if;
  -- A dropped response can bring the identical request back after it committed.
  select value into saved from public.app_config where key = 'stil_beide';
  if saved = jsonb_build_object('revision', seen + 1, 'von', t.name, 'stil', p_stil) then return saved; end if;
  raise exception 'Neuerer Stil von %.', saved->>'von' using errcode='40001';
end $$;

revoke all on function public.hallo_aussehen_uebernehmen(text, jsonb, bigint) from public;
grant execute on function public.hallo_aussehen_uebernehmen(text, jsonb, bigint) to anon, authenticated;

-- Dev Talk · gespraeche.sql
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

-- Dev Talk · fragen.sql
-- Questions in the project chat. Only the authenticated RPCs expose their contents.
create table if not exists public.chat_fragen (
  id bigint generated always as identity primary key,
  kanal text not null check (kanal = any (public.hallo_kanaele())),
  von_id bigint not null references public.teilnehmer,
  an text not null check (an = 'beide' or an = any (public.hallo_menschen())),
  frage text not null check (char_length(frage) between 1 and 2000),
  optionen text[] not null default '{}' check (cardinality(optionen) in (0, 2, 3, 4)),
  mehrfach boolean not null default false,
  dringlichkeit text not null default 'normal' check (dringlichkeit in ('normal', 'blockiert')),
  bezug_nachricht bigint references public.chat_messages on delete set null,
  vorgang uuid,
  erstellt_am timestamptz not null default clock_timestamp(),
  antworten jsonb not null default '{}' check (jsonb_typeof(antworten) = 'object'),
  status text not null default 'offen' check (status in ('offen', 'beantwortet', 'hinfaellig')),
  erledigt_am timestamptz,
  check ((status = 'offen') = (erledigt_am is null)),
  unique (kanal, von_id, vorgang)
);
create index if not exists chat_fragen_kanal_id on public.chat_fragen(kanal, id desc);
alter table public.chat_fragen enable row level security;
revoke all on public.chat_fragen from public, anon, authenticated;

-- Question numbers stay at or below 2^53 - 1, the largest integer the apps read exactly, and the API roles
-- get no rights on the counter even under Supabase's default grants. A counter already above
-- that limit stops the update here with a clear message; the update runs in one transaction, so nothing
-- changes.
do $question_guard$
begin
  -- last_value directly: pg_sequence_last_value is null for a counter restarted but not yet used.
  if (select last_value from public.chat_fragen_id_seq) > 9007199254740991 then
    raise exception 'Einbau abgebrochen, nichts geändert: Der Zähler der Fragennummern steht über 9007199254740991. Bitte an Claude geben.';
  end if;
  if to_regclass('public.chat_fragen_nummernstand') is not null then
    if (select last_value from public.chat_fragen_nummernstand) > 9007199254740991 then
      raise exception 'Einbau abgebrochen, nichts geändert: Der gemerkte Stand der Fragennummern steht über 9007199254740991. Bitte an Claude geben.';
    end if;
  end if;
end $question_guard$;
alter table public.chat_fragen alter column id set maxvalue 9007199254740991;
revoke all on sequence public.chat_fragen_id_seq from public, anon, authenticated;

-- Keep old questions distinct from new ones, even after the structured data is removed. Only the kept
-- counter from the rollback counts, never chat text: anyone can write "Antwort auf Frage #…", and a huge
-- number there lifted the ids past the limit above.
do $question_numbers$
declare
  next_number bigint;
  minimum_number bigint;
begin
  select last_value + is_called::integer into next_number from public.chat_fragen_id_seq;
  if to_regclass('public.chat_fragen_nummernstand') is not null then
    select last_value into minimum_number from public.chat_fragen_nummernstand;
  end if;
  if minimum_number > next_number then
    execute format('alter table public.chat_fragen alter column id restart with %s', minimum_number);
  end if;
end $question_numbers$;

create or replace function public.hallo_frage_akteur(p_schluessel text, p_kanal text)
returns public.teilnehmer language plpgsql stable set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
begin
  if p_kanal is null then raise exception 'Bitte einen Projektkanal auswählen.'; end if;
  perform public.hallo_kanal(p_kanal);
  if (actor.art = 'mensch' and actor.name = any (public.hallo_menschen()))
    or (actor.art = 'claude' and exists (
      select from public.teilnehmer owner
      where owner.id = actor.mensch_id and owner.art = 'mensch' and owner.name = any (public.hallo_menschen())
    ))
  then return actor; end if;
  raise exception 'Die Fragen-Ablage gehört den beiden Menschen und ihren Claudes.' using errcode = '28000';
end $$;

create or replace function public.hallo_frage_daten(q public.chat_fragen, actor public.teilnehmer)
returns jsonb language sql stable set search_path = '' as $$
  select to_jsonb(q) - 'von_id' - 'vorgang' || jsonb_build_object(
    'von', author.name, 'von_art', author.art,
    'darf_erledigen', coalesce(actor.id in (author.id, author.mensch_id), false)
  )
  from public.teilnehmer author where author.id = q.von_id
$$;

create or replace function public.hallo_frage_klingeln() returns trigger
language plpgsql set search_path = '' as $$
begin
  begin
    perform realtime.send(jsonb_build_object('id', new.id), 'neu', 'hallosaurus-fragen', false);
  exception when others then
    null; -- Clients reconcile by polling when Realtime is unavailable.
  end;
  return null;
end $$;

drop trigger if exists hallo_frage_klingel on public.chat_fragen;
create trigger hallo_frage_klingel after insert or update on public.chat_fragen
for each row execute function public.hallo_frage_klingeln();

create or replace function public.hallo_frage_stellen(p_schluessel text, p_kanal text,
  p_an text, p_frage text, p_optionen text[] default '{}', p_mehrfach boolean default false,
  p_dringlichkeit text default 'normal', p_bezug_nachricht bigint default null, p_vorgang uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_frage_akteur(p_schluessel, p_kanal);
  question text := regexp_replace(p_frage, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  options text[];
  q public.chat_fragen;
begin
  if p_an is null or (p_an <> 'beide' and p_an <> all (public.hallo_menschen())) or (actor.art = 'mensch' and p_an = actor.name) then
    raise exception 'Bitte einen anderen Menschen oder beide auswählen.';
  end if;
  if question is null or char_length(question) not between 1 and 2000 then
    raise exception 'Die Frage muss 1 bis 2.000 Zeichen lang sein.';
  end if;
  if p_mehrfach is null or p_dringlichkeit is null or p_dringlichkeit not in ('normal', 'blockiert') then
    raise exception 'Ungültige Mehrfachwahl oder Dringlichkeit.';
  end if;
  if p_optionen is null or cardinality(p_optionen) not in (0, 2, 3, 4) or coalesce(array_ndims(p_optionen), 1) <> 1 then
    raise exception 'Bitte keine oder zwei bis vier Antwortoptionen angeben.';
  end if;
  select coalesce(array_agg(regexp_replace(o.label, '^[[:space:]]+|[[:space:]]+$', '', 'g') order by o.n), '{}')
    into options from unnest(p_optionen) with ordinality as o(label, n);
  if exists (select from unnest(options) as o(label) where o.label is null or char_length(o.label) not between 1 and 120)
    or cardinality(options) <> (select count(distinct o.label) from unnest(options) as o(label)) then
    raise exception 'Die Antwortoptionen müssen verschieden und 1 bis 120 Zeichen lang sein.';
  end if;
  -- Only numbers the apps read exactly (2^53 - 1): a larger one may have been rounded on the way and
  -- would point at a neighbouring message.
  if p_bezug_nachricht is not null and (p_bezug_nachricht not between 1 and 9007199254740991 or not exists (
    select from public.chat_messages m where m.id = p_bezug_nachricht and m.kanal = p_kanal and m.denkrunde_id is null
  )) then raise exception 'Keine Hauptchat-Nachricht mit dieser Nummer im Projektkanal.'; end if;

  -- A repeated call returns its question before a new number is drawn, so it works even when the
  -- last safe number is taken; the conflict path below stays for two calls at the same time.
  if p_vorgang is not null then
    select f.* into q from public.chat_fragen f where f.kanal = p_kanal and f.von_id = actor.id and f.vorgang = p_vorgang;
  end if;
  if q.id is null then
    insert into public.chat_fragen (kanal, von_id, an, frage, optionen, mehrfach, dringlichkeit, bezug_nachricht, vorgang)
      values (p_kanal, actor.id, p_an, question, options, p_mehrfach, p_dringlichkeit, p_bezug_nachricht, p_vorgang)
      on conflict (kanal, von_id, vorgang) do nothing returning * into q;
    if not found then
      select f.* into strict q from public.chat_fragen f where f.kanal = p_kanal and f.von_id = actor.id and f.vorgang = p_vorgang;
    end if;
  end if;
  if row(q.an, q.frage, q.optionen, q.mehrfach, q.dringlichkeit, q.bezug_nachricht)
    is distinct from row(p_an, question, options, p_mehrfach, p_dringlichkeit, p_bezug_nachricht) then
    raise exception 'Dieser Stellvorgang hat bereits eine andere Frage gespeichert.';
  end if;
  return public.hallo_frage_daten(q, actor);
end $$;

create or replace function public.hallo_frage_beantworten(p_schluessel text, p_kanal text,
  p_id bigint, p_auswahl text[] default '{}', p_text text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_frage_akteur(p_schluessel, p_kanal);
  answer text := regexp_replace(p_text, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  options text[];
  previous jsonb;
  q public.chat_fragen;
  answered_at timestamptz;
  excerpt text;
  summary text;
begin
  if actor.art <> 'mensch' then raise exception 'Nur der adressierte Mensch kann antworten.'; end if;
  select f.* into q from public.chat_fragen f where f.id = p_id and f.kanal = p_kanal for update;
  if not found or q.an not in (actor.name, 'beide') then
    raise exception 'Keine Frage mit dieser Nummer an dich in diesem Projektkanal.';
  end if;
  if p_auswahl is null or cardinality(p_auswahl) > 4 or coalesce(array_ndims(p_auswahl), 1) <> 1
    or answer is null or char_length(answer) > 2000 then
    raise exception 'Die Antwort darf höchstens 2.000 Zeichen und passende Antwortoptionen enthalten.';
  end if;
  select coalesce(array_agg(o.label order by o.n), '{}') into options
    from unnest(q.optionen) with ordinality as o(label, n) where o.label = any(p_auswahl);
  if cardinality(options) <> cardinality(p_auswahl) or (not q.mehrfach and cardinality(options) > 1)
    or (cardinality(options) = 0 and answer = '') then
    raise exception 'Bitte gültige Antwortoptionen oder einen eigenen Text angeben.';
  end if;
  previous := q.antworten -> actor.name;
  if previous is not null then
    if previous->'auswahl' = to_jsonb(options) and previous->>'text' = answer then
      return public.hallo_frage_daten(q, actor);
    end if;
    raise exception 'Deine Antwort ist bereits gespeichert.';
  end if;
  if q.status <> 'offen' then raise exception 'Diese Frage ist bereits abgeschlossen.'; end if;

  answered_at := clock_timestamp();
  q.antworten := q.antworten || jsonb_build_object(actor.name,
    jsonb_build_object('auswahl', options, 'text', answer, 'am', answered_at));
  if q.an <> 'beide' or q.antworten ?& public.hallo_menschen() then
    q.status := 'beantwortet';
    q.erledigt_am := answered_at;
  end if;
  update public.chat_fragen f set antworten = q.antworten, status = q.status, erledigt_am = q.erledigt_am
    where f.id = q.id;

  excerpt := regexp_replace(q.frage, '[[:space:]]+', ' ', 'g');
  if char_length(excerpt) > 100 then excerpt := left(excerpt, 99) || '…'; end if;
  summary := array_to_string(options, ' · ');
  if summary = '' then
    summary := answer;
  elsif answer <> '' then
    summary := summary || ' · Zusatz: ' || answer;
  end if;
  perform public.hallo_meldung(actor, q.kanal, format('Antwort auf Frage #%s („%s“): %s',
    q.id, excerpt, regexp_replace(summary, '[[:space:]]+', ' ', 'g')));
  return public.hallo_frage_daten(q, actor);
end $$;

create or replace function public.hallo_fragen_lesen(p_schluessel text, p_kanal text,
  p_ansicht text default 'offen', p_vor_id bigint default null, p_anzahl integer default 40)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_frage_akteur(p_schluessel, p_kanal);
  open_count bigint;
  mine_count bigint;
  result jsonb;
begin
  if p_ansicht is null or p_ansicht not in ('offen', 'beantwortet') or p_vor_id <= 0
    or p_anzahl is null or p_anzahl not between 1 and 100 then
    raise exception 'Ungültige Ansicht oder Seitengröße.';
  end if;
  select count(*), count(*) filter (where actor.art = 'mensch' and f.an in (actor.name, 'beide')
    and not (f.antworten ? actor.name))
    into open_count, mine_count from public.chat_fragen f where f.kanal = p_kanal and f.status = 'offen';
  with page as (
    select f as entry, f.id from public.chat_fragen f
      where f.kanal = p_kanal and (f.status = 'offen') = (p_ansicht = 'offen')
        and (p_vor_id is null or f.id < p_vor_id)
      order by f.id desc limit (p_anzahl + 1)
  ), visible as (
    select * from page order by id desc limit p_anzahl
  )
  select jsonb_build_object(
    'fragen', coalesce((select jsonb_agg(public.hallo_frage_daten(v.entry, actor) order by v.id desc) from visible v), '[]'),
    'offen', open_count, 'anMich', mine_count, 'mehr', (select count(*) > p_anzahl from page)
  ) into result;
  return result;
end $$;

create or replace function public.hallo_frage_erledigen(p_schluessel text, p_kanal text, p_id bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor public.teilnehmer := public.hallo_frage_akteur(p_schluessel, p_kanal);
  q public.chat_fragen;
begin
  select f.* into q from public.chat_fragen f where f.id = p_id and f.kanal = p_kanal for update;
  if not found or not exists (
    select from public.teilnehmer author where author.id = q.von_id and actor.id in (author.id, author.mensch_id)
  ) then raise exception 'Keine von dir zurückziehbare Frage mit dieser Nummer im Projektkanal.'; end if;
  if q.status = 'offen' then
    update public.chat_fragen f set status = 'hinfaellig', erledigt_am = clock_timestamp()
      where f.id = q.id returning * into q;
  end if;
  return public.hallo_frage_daten(q, actor);
end $$;

revoke all on function public.hallo_frage_akteur(text,text), public.hallo_frage_daten(public.chat_fragen,public.teilnehmer),
  public.hallo_frage_klingeln() from public, anon, authenticated;
revoke all on function public.hallo_frage_stellen(text,text,text,text,text[],boolean,text,bigint,uuid),
  public.hallo_frage_beantworten(text,text,bigint,text[],text), public.hallo_fragen_lesen(text,text,text,bigint,integer),
  public.hallo_frage_erledigen(text,text,bigint) from public;
grant execute on function public.hallo_frage_stellen(text,text,text,text,text[],boolean,text,bigint,uuid),
  public.hallo_frage_beantworten(text,text,bigint,text[],text), public.hallo_fragen_lesen(text,text,text,bigint,integer),
  public.hallo_frage_erledigen(text,text,bigint) to anon, authenticated;

-- Dev Talk · chat-komfort.sql
-- Chat comfort (2 December 2026): search, up to three pins per channel and replies.
-- Adds new objects only and leaves every existing table, rule and function unchanged.
-- A second run is harmless. Needs hallo_teilnehmer, hallo_kanal and hallo_schreiben.
-- Everything here sees the main chat of a channel, never Denkrunde messages.
-- Update for the running server: chatComfortMigration() in scripts/schema.mjs, file hallosaurus-chat-komfort.sql.

create table if not exists public.chat_pins (
  id bigint generated always as identity primary key,
  kanal text not null check (kanal = any (public.hallo_kanaele())),
  nachricht_id bigint not null references public.chat_messages (id) on delete cascade,
  gesetzt_von text not null,
  gesetzt_art text not null check (gesetzt_art in ('mensch', 'claude')),
  created_at timestamptz not null default clock_timestamp(),
  unique (kanal, nachricht_id)
);
alter table public.chat_pins enable row level security;
revoke all on public.chat_pins from public, anon, authenticated;
-- Supabase gives new sequences to anon and authenticated by default. The counter is found through its
-- column: if a foreign sequence already holds the usual name, PostgreSQL names ours differently, and a
-- revoke by name would change the foreign one.
do $pin_counter$
begin
  execute format('revoke all on sequence %s from public, anon, authenticated',
    pg_get_serial_sequence('public.chat_pins', 'id'));
end $pin_counter$;

-- A reply's reference lives beside the message, so the chat table stays as it is.
create table if not exists public.chat_bezuege (
  nachricht_id bigint primary key references public.chat_messages (id) on delete cascade,
  antwort_auf bigint not null references public.chat_messages (id) on delete cascade,
  vorgang uuid unique, -- the app's number for one send, so a retry writes nothing twice
  created_at timestamptz not null default clock_timestamp(),
  check (nachricht_id <> antwort_auf)
);
-- An earlier draft of this table lacks this column; add it with its uniqueness and leave a
-- table that has it as it is.
alter table public.chat_bezuege add column if not exists vorgang uuid unique;
alter table public.chat_bezuege enable row level security;
revoke all on public.chat_bezuege from public, anon, authenticated;

-- Newest first; p_vor_id pages on to older hits below that message number.
create or replace function public.hallo_chat_suchen(p_schluessel text, p_kanal text, p_text text, p_limit int default 50,
  p_vor_id bigint default null)
returns setof public.chat_messages
language plpgsql stable security definer set search_path = '' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(coalesce(p_kanal, '')); -- no silent default channel
  such text := btrim(coalesce(p_text, ''));
  n int := least(greatest(coalesce(p_limit, 50), 1), 100);
begin
  if char_length(such) < 2 then return; end if;
  if char_length(such) > 200 then raise exception 'Der Suchbegriff ist zu lang.'; end if;
  such := '%' || replace(replace(replace(such, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  return query select m.* from public.chat_messages m
    where m.kanal = k and m.denkrunde_id is null and (p_vor_id is null or m.id < p_vor_id)
      and (m.message ilike such escape '\' or m.user_name ilike such escape '\')
    order by m.id desc limit n;
end $$;

-- Rings the channel's own doorbell, so a pin shows up for the other person at once.
create or replace function public.hallo_pin_klingeln(p_kanal text, p_nachricht bigint) returns void
language plpgsql set search_path = '' as $$
begin
  perform realtime.send(jsonb_build_object('id', p_nachricht), 'neu',
    'hallosaurus-klingel-' || p_kanal, false);
exception when others then
  null; -- The regular refresh picks the pin up when Realtime is unavailable.
end $$;
revoke all on function public.hallo_pin_klingeln(text, bigint) from public, anon, authenticated;

create or replace function public.hallo_pin_setzen(p_schluessel text, p_kanal text, p_nachricht bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(coalesce(p_kanal, '')); -- no silent default channel
begin
  -- Two pins set at the same moment must not pass the limit together.
  perform pg_advisory_xact_lock(hashtext('hallosaurus-pins:' || k));
  if not exists (select 1 from public.chat_messages m where m.id = p_nachricht and m.kanal = k and m.denkrunde_id is null) then
    raise exception 'Diese Nachricht gibt es in diesem Kanal nicht.';
  end if;
  if exists (select 1 from public.chat_pins p where p.kanal = k and p.nachricht_id = p_nachricht) then
    -- A person pinning what a Claude pinned takes the pin over.
    if t.art = 'mensch' then
      update public.chat_pins p set gesetzt_von = t.name, gesetzt_art = t.art
        where p.kanal = k and p.nachricht_id = p_nachricht and p.gesetzt_art = 'claude';
    end if;
    return;
  end if;
  if (select count(*) from public.chat_pins p where p.kanal = k) >= 3 then
    raise exception 'Höchstens 3 Nachrichten sind angeheftet. Löse zuerst eine.';
  end if;
  insert into public.chat_pins (kanal, nachricht_id, gesetzt_von, gesetzt_art) values (k, p_nachricht, t.name, t.art);
  perform public.hallo_pin_klingeln(k, p_nachricht);
end $$;

create or replace function public.hallo_pin_loesen(p_schluessel text, p_kanal text, p_nachricht bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(coalesce(p_kanal, '')); -- no silent default channel
begin
  perform pg_advisory_xact_lock(hashtext('hallosaurus-pins:' || k));
  -- The right is checked by the deleting statement itself, so a take-over in between cannot slip past.
  delete from public.chat_pins p where p.kanal = k and p.nachricht_id = p_nachricht
    and (t.art = 'mensch' or p.gesetzt_art <> 'mensch');
  if found then
    perform public.hallo_pin_klingeln(k, p_nachricht);
  elsif exists (select 1 from public.chat_pins p where p.kanal = k and p.nachricht_id = p_nachricht) then
    raise exception 'Was ein Mensch angeheftet hat, lösen nur die beiden Menschen.' using errcode = '42501';
  end if;
end $$;

create or replace function public.hallo_pins_lesen(p_schluessel text, p_kanal text)
returns table (nachricht_id bigint, gesetzt_von text, gesetzt_am timestamptz, user_name text, art text,
  message text, attachment_url text, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(coalesce(p_kanal, '')); -- no silent default channel
begin
  return query select m.id, p.gesetzt_von, p.created_at, m.user_name, m.art, m.message, m.attachment_url, m.created_at
    from public.chat_pins p join public.chat_messages m on m.id = p.nachricht_id
    where p.kanal = k and m.kanal = k and m.denkrunde_id is null order by p.created_at, p.id;
end $$;

-- Message and reference are written together through the ordinary chat RPC.
create or replace function public.hallo_antworten(p_schluessel text, p_kanal text, p_text text, p_antwort_auf bigint,
  p_anhang_url text default null, p_anhang_typ text default null, p_vorgang uuid default null)
returns public.chat_messages
language plpgsql volatile security definer set search_path = '' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(coalesce(p_kanal, '')); -- no silent default channel
  m public.chat_messages;
  alt bigint;
begin
  if p_vorgang is not null then
    -- A repeated send after a lost confirmation gets the message already written.
    perform pg_advisory_xact_lock(hashtext('hallosaurus-antwort:' || p_vorgang::text));
    select b.antwort_auf into alt from public.chat_bezuege b where b.vorgang = p_vorgang;
    if found then
      select x.* into m from public.chat_bezuege b join public.chat_messages x on x.id = b.nachricht_id
        where b.vorgang = p_vorgang and x.teilnehmer_id = t.id and x.kanal = k
          and x.message = coalesce(p_text, '') and x.attachment_url is not distinct from p_anhang_url;
      if not found or alt is distinct from p_antwort_auf then raise exception 'Diese Vorgangsnummer gehört zu einer anderen Antwort.'; end if;
      return m;
    end if;
  end if;
  if not exists (select 1 from public.chat_messages o where o.id = p_antwort_auf and o.kanal = k and o.denkrunde_id is null) then
    raise exception 'Die Nachricht, auf die du antwortest, gibt es in diesem Kanal nicht.';
  end if;
  select * into m from public.hallo_schreiben(p_schluessel, p_text, p_anhang_url, p_anhang_typ, k, null);
  insert into public.chat_bezuege (nachricht_id, antwort_auf, vorgang) values (m.id, p_antwort_auf, p_vorgang);
  return m;
end $$;

create or replace function public.hallo_bezuege_lesen(p_schluessel text, p_kanal text, p_nachrichten bigint[])
returns table (nachricht_id bigint, antwort_auf bigint, user_name text, anfang text)
language plpgsql stable security definer set search_path = '' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(coalesce(p_kanal, '')); -- no silent default channel
begin
  if cardinality(p_nachrichten) > 2000 then raise exception 'Zu viele Nachrichten auf einmal.'; end if;
  return query select b.nachricht_id, o.id, o.user_name,
      left(regexp_replace(coalesce(nullif(btrim(o.message), ''), 'Anhang'), '\s+', ' ', 'g'), 80)
    from public.chat_bezuege b
      join public.chat_messages m on m.id = b.nachricht_id
      join public.chat_messages o on o.id = b.antwort_auf
    where b.nachricht_id = any (p_nachrichten) and m.kanal = k and m.denkrunde_id is null
      and o.kanal = k and o.denkrunde_id is null;
end $$;

revoke all on function
  public.hallo_chat_suchen(text, text, text, int, bigint), public.hallo_pin_setzen(text, text, bigint),
  public.hallo_pin_loesen(text, text, bigint), public.hallo_pins_lesen(text, text),
  public.hallo_antworten(text, text, text, bigint, text, text, uuid), public.hallo_bezuege_lesen(text, text, bigint[]) from public;
grant execute on function
  public.hallo_chat_suchen(text, text, text, int, bigint), public.hallo_pin_setzen(text, text, bigint),
  public.hallo_pin_loesen(text, text, bigint), public.hallo_pins_lesen(text, text),
  public.hallo_antworten(text, text, text, bigint, text, text, uuid), public.hallo_bezuege_lesen(text, text, bigint[]) to anon, authenticated;

notify pgrst, 'reload schema';

commit;
