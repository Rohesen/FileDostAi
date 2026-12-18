-- Atira se Bhaago leaderboard, update 3 (2026-12-18): security fixes. Run once after v1 and v2
-- (Supabase > SQL Editor > New query > paste > Run). Safe to run again.
-- 1. Boards stop showing raw player_id (anyone could copy it and post a fake name/score into
--    someone else's row). They show pid = sha256(player_id) instead; the game compares hashes.
-- 2. Rate limits per network (IP) and for the whole board, so one person cannot flood it.
--    The IP is stored only as a salted hash, never readable from the browser.
-- 3. Names: no hidden/control characters, no abuse words (same list the game uses).

create schema if not exists dd_private;
revoke all on schema dd_private from public, anon, authenticated;
create table if not exists dd_private.cfg (k text primary key, v text not null);
insert into dd_private.cfg values ('salt', gen_random_uuid()::text || gen_random_uuid()::text) on conflict do nothing;

-- not in the anon insert grant, so only the trigger below can fill it
alter table public.dd_scores add column if not exists ip_hash text;
create index if not exists dd_scores_ip_recent on public.dd_scores (ip_hash, created_at);
create index if not exists dd_scores_recent on public.dd_scores (created_at);

alter table public.dd_scores drop constraint if exists dd_name_ok;
alter table public.dd_scores add constraint dd_name_ok check (
  name = btrim(name)
  and name !~ '[[:cntrl:]]'
  and name !~ '[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF<>]'
  and name !~* '(chut|bhosd|madarc|behenc|\mlund|gaand|randi|fuck|\mshit|bitch|asshole|nigg)'
) not valid;  -- old rows are not re-checked

create or replace function dd_private.dd_guard() returns trigger
language plpgsql security definer set search_path = public, dd_private, pg_temp as $$
declare h json; ip text; n int;
begin
  begin h := nullif(current_setting('request.headers', true), '')::json; exception when others then h := null; end;
  ip := nullif(btrim(coalesce(h->>'cf-connecting-ip', split_part(h->>'x-forwarded-for', ',', 1), h->>'x-real-ip', '')), '');

  -- whole board: at most 120 scores a minute from everyone together
  select count(*) into n from public.dd_scores where created_at > now() - interval '1 minute';
  if n >= 120 then raise exception 'leaderboard busy, try again in a minute' using errcode = 'P0001'; end if;

  if ip is not null then
    new.ip_hash := encode(sha256(convert_to(ip || (select v from dd_private.cfg where k = 'salt'), 'UTF8')), 'hex');
    -- one network: at most 10 scores a minute
    select count(*) into n from public.dd_scores where ip_hash = new.ip_hash and created_at > now() - interval '1 minute';
    if n >= 10 then raise exception 'too many scores, slow down' using errcode = 'P0001'; end if;
    -- one network: at most 8 different players a day (stops one person filling the board with fake players)
    select count(distinct player_id) into n from public.dd_scores
      where ip_hash = new.ip_hash and created_at > now() - interval '1 day' and player_id <> new.player_id;
    if n >= 8 then raise exception 'too many players from this network today' using errcode = 'P0001'; end if;
  end if;
  return new;
end $$;
revoke all on function dd_private.dd_guard() from public, anon, authenticated;

drop trigger if exists dd_guard on public.dd_scores;
create trigger dd_guard before insert on public.dd_scores for each row execute function dd_private.dd_guard();

-- views: same rows as before, but pid (a hash) instead of player_id, and no created_at
drop view if exists public.dd_leaderboard;
create view public.dd_leaderboard as
  select pid, name, team, score from (
    select distinct on (player_id) encode(sha256(convert_to(player_id::text, 'UTF8')), 'hex') as pid,
           name, team, score
    from public.dd_scores
    where mode = 'normal'
    order by player_id, score desc, created_at asc) b;

drop view if exists public.dd_board;
create view public.dd_board as
  select pid, name, team, score, mode, batch, day from (
    select distinct on (player_id, mode, coalesce(batch, ''), case when mode = 'daily' then day end)
           encode(sha256(convert_to(player_id::text, 'UTF8')), 'hex') as pid,
           name, team, score, mode, batch, day
    from public.dd_scores
    order by player_id, mode, coalesce(batch, ''), case when mode = 'daily' then day end, score desc, created_at asc) b;

revoke all on public.dd_leaderboard, public.dd_board from anon, authenticated;
grant select on public.dd_leaderboard, public.dd_board to anon, authenticated;

-- Moderation (run by hand when needed):
--   remove a fake/abusive name everywhere:  delete from public.dd_scores where name = 'BadName';
--   remove one network's scores from today: delete from public.dd_scores
--     where ip_hash = (select ip_hash from public.dd_scores where name = 'BadName' limit 1) and created_at > now() - interval '1 day';
