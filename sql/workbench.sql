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
