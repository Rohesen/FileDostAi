-- Atira se Bhaago (formerly Deadline Daud) leaderboard. Run once in Supabase: SQL Editor > New query > paste > Run.
-- Players can only ADD scores (never edit or delete). The public reads a view that keeps
-- each player's best score, so the table itself stays private.

create table if not exists public.dd_scores (
  id          bigint generated always as identity primary key,
  player_id   uuid        not null,
  name        text        not null check (char_length(name) between 1 and 16),
  team        text        not null check (team in ('dse','bits','pro','student','public')),
  score       integer     not null check (score between 0 and 100000),
  duration_s  integer     not null check (duration_s between 3 and 3600),
  created_at  timestamptz not null default now(),
  -- a run cannot earn more than about 250 points a second, so obviously fake scores bounce
  constraint dd_score_fits_time check (score <= duration_s * 250 + 1000)
);

alter table public.dd_scores enable row level security;
revoke all on public.dd_scores from anon, authenticated;
grant insert on public.dd_scores to anon, authenticated;

drop policy if exists "anyone can add a score" on public.dd_scores;
create policy "anyone can add a score" on public.dd_scores
  for insert to anon, authenticated with check (true);
-- no select/update/delete policies: the raw table cannot be read or changed from the browser

create index if not exists dd_scores_player_best on public.dd_scores (player_id, score desc);

-- Best score per player. The view runs as its owner, so it can read the private table.
create or replace view public.dd_leaderboard as
  select distinct on (player_id) player_id, name, team, score, created_at
  from public.dd_scores
  order by player_id, score desc, created_at asc;

revoke all on public.dd_leaderboard from anon, authenticated;
grant select on public.dd_leaderboard to anon, authenticated;

-- Already ran an older copy of this file (150 points a second)? Run this once to use the new limit:
-- alter table public.dd_scores drop constraint if exists dd_score_fits_time,
--   add constraint dd_score_fits_time check (score <= duration_s * 250 + 1000);

-- Optional clean-up later: delete from public.dd_scores where created_at < now() - interval '90 days'
--   and id not in (select distinct on (player_id) id from public.dd_scores order by player_id, score desc);
