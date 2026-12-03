-- The two calls of earlier drafts of the chat comfort, with their
-- grants. The rollback of the chat comfort has to recognise and drop exactly these.

create or replace function public.hallo_chat_suchen(p_schluessel text, p_kanal text, p_text text, p_limit int default 50)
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
    where m.kanal = k and m.denkrunde_id is null and (m.message ilike such escape '\' or m.user_name ilike such escape '\')
    order by m.id desc limit n;
end $$;

create or replace function public.hallo_antworten(p_schluessel text, p_kanal text, p_text text, p_antwort_auf bigint,
  p_anhang_url text default null, p_anhang_typ text default null)
returns public.chat_messages
language plpgsql volatile security definer set search_path = '' as $$
declare
  t public.teilnehmer := public.hallo_teilnehmer(p_schluessel);
  k text := public.hallo_kanal(coalesce(p_kanal, '')); -- no silent default channel
  m public.chat_messages;
begin
  if not exists (select 1 from public.chat_messages o where o.id = p_antwort_auf and o.kanal = k and o.denkrunde_id is null) then
    raise exception 'Die Nachricht, auf die du antwortest, gibt es in diesem Kanal nicht.';
  end if;
  select * into m from public.hallo_schreiben(p_schluessel, p_text, p_anhang_url, p_anhang_typ, k, null);
  insert into public.chat_bezuege (nachricht_id, antwort_auf) values (m.id, p_antwort_auf);
  return m;
end $$;

revoke all on function public.hallo_chat_suchen(text, text, text, int),
  public.hallo_antworten(text, text, text, bigint, text, text) from public;
grant execute on function public.hallo_chat_suchen(text, text, text, int),
  public.hallo_antworten(text, text, text, bigint, text, text) to anon, authenticated;
