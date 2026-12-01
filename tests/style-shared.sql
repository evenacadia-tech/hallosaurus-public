begin;
set local plpgsql.check_asserts=on;

create function pg_temp.expect_rejection(sql_statement text, message_prefix text, code text) returns void
language plpgsql as $$
begin
  begin
    execute sql_statement;
  exception when others then
    if starts_with(sqlerrm, message_prefix) and sqlstate = code then return; end if;
    raise;
  end;
  raise exception 'Expected rejection starting with "%": %', message_prefix, sql_statement;
end $$;

-- "Für beide übernehmen" needs a personal key, counts revisions and leaves the old row alone.
do $test$
declare
  anna text := gen_random_uuid()::text; ben text := gen_random_uuid()::text; cp text := gen_random_uuid()::text;
  first jsonb; second jsonb; replay jsonb;
begin
  insert into public.schluessel(hash, teilnehmer_id)
    select public.hallo_hash(k.key), t.id from (values ('Anna', anna), ('Ben', ben), ('Claude (Anna)', cp)) k(name, key)
      join public.teilnehmer t on t.name = k.name;
  delete from public.app_config where key in ('style', 'stil_beide');
  insert into public.app_config(key, value) values ('style', '{"accentHue": 200}');

  perform pg_temp.expect_rejection(format('select public.hallo_aussehen_uebernehmen(%L, %L, 0)', cp, '{"accentHue": 10}'),
    'Nur Anna und Ben', '42501');
  perform pg_temp.expect_rejection(format('select public.hallo_aussehen_uebernehmen(%L, %L, 0)', 'falsch', '{"accentHue": 10}'),
    'Unbekannter Hallosaurus-Schlüssel', '28000');
  perform pg_temp.expect_rejection(format('select public.hallo_aussehen_uebernehmen(%L, %L, 0)', anna, '[1, 2]'),
    'Ungültiger Stil', 'P0001');
  assert not exists (select from public.app_config where key = 'stil_beide');

  first := public.hallo_aussehen_uebernehmen(anna, '{"accentHue": 10}', 0);
  assert first = '{"revision": 1, "von": "Anna", "stil": {"accentHue": 10}}'::jsonb, first::text;
  -- The same request again after a lost response returns the stored style instead of failing.
  replay := public.hallo_aussehen_uebernehmen(anna, '{"accentHue": 10}', 0);
  assert replay = first;
  -- Ben still knows no shared style: his first request must not replace Anna's.
  perform pg_temp.expect_rejection(format('select public.hallo_aussehen_uebernehmen(%L, %L, 0)', ben, '{"accentHue": 99}'),
    'Neuerer Stil von Anna', '40001');
  second := public.hallo_aussehen_uebernehmen(ben, '{"accentHue": 99}', 1);
  assert second->>'revision' = '2' and second->>'von' = 'Ben';
  perform pg_temp.expect_rejection(format('select public.hallo_aussehen_uebernehmen(%L, %L, 1)', anna, '{"accentHue": 20}'),
    'Neuerer Stil von Ben', '40001');
  assert (select value from public.app_config where key = 'stil_beide') = second;
  assert (select value from public.app_config where key = 'style') = '{"accentHue": 200}'::jsonb, 'the old row stays';
end $test$;

-- Everyone may read the shared style with the public key, nobody may write it directly.
grant select, insert, update on public.app_config to anon;
set local role anon;
do $test$
begin
  assert (select value->>'von' from public.app_config where key = 'stil_beide') = 'Ben';
  update public.app_config set value = '{"revision": 9}' where key = 'stil_beide';
  assert not found, 'no direct update of the shared style';
  begin
    insert into public.app_config(key, value) values ('stil_beide_2', '{}');
    raise exception 'direct insert accepted';
  exception when insufficient_privilege then null;
  end;
  -- Shipped editors keep saving into the old row.
  update public.app_config set value = '{"accentHue": 300}' where key = 'style';
  assert found;
end $test$;
reset role;
rollback;
