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
