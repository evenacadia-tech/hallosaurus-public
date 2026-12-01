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
