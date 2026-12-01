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
