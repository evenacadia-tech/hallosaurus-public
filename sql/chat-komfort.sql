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
