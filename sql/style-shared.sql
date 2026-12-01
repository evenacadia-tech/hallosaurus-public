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
