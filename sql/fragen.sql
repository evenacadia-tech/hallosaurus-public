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
