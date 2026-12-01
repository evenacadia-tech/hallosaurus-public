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
