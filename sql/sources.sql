-- Fetch one old source without loading or publishing the surrounding conversation.
create function public.hallo_beleg_lesen(p_schluessel text,p_kanal text,p_id bigint) returns setof public.chat_messages
language plpgsql stable security definer set search_path='' as $$
declare t public.teilnehmer := public.hallo_teilnehmer(p_schluessel); k text := public.hallo_kanal(p_kanal);
begin
  return query select m.* from public.chat_messages m where m.id=p_id and m.kanal=k
    and public.hallo_sichtbar(m.denkrunde_id,m.teilnehmer_id,m.art,t.id,t.art);
end $$;
revoke all on function public.hallo_beleg_lesen(text,text,bigint) from public;
grant execute on function public.hallo_beleg_lesen(text,text,bigint) to anon,authenticated;
