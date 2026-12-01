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
