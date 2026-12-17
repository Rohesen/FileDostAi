-- Atira se Bhaago leaderboard, update 2 (2026-12-18): batch codes, daily challenge and exam mode.
-- Run once after the first file. Safe to run again.

alter table public.dd_scores add column if not exists mode text not null default 'normal';
alter table public.dd_scores add column if not exists batch text;
-- the server stamps the day (India time); players cannot pick it
alter table public.dd_scores add column if not exists day date not null default ((now() at time zone 'Asia/Kolkata')::date);

alter table public.dd_scores drop constraint if exists dd_mode_ok;
alter table public.dd_scores add constraint dd_mode_ok check (mode in ('normal','daily','exam'));
alter table public.dd_scores drop constraint if exists dd_batch_ok;
alter table public.dd_scores add constraint dd_batch_ok check (batch is null or batch ~ '^[A-Z0-9-]{3,12}$');

-- players may only send these columns (not id, day or created_at)
revoke insert on public.dd_scores from anon, authenticated;
grant insert (player_id, name, team, score, duration_s, mode, batch) on public.dd_scores to anon, authenticated;

create index if not exists dd_scores_boards on public.dd_scores (mode, day, batch, score desc);

-- main board: normal runs only, best per player (same columns as before)
create or replace view public.dd_leaderboard as
  select distinct on (player_id) player_id, name, team, score, created_at
  from public.dd_scores
  where mode = 'normal'
  order by player_id, score desc, created_at asc;

-- other boards: best per player per mode, per batch (normal) and per day (daily)
create or replace view public.dd_board as
  select distinct on (player_id, mode, coalesce(batch, ''), case when mode = 'daily' then day end)
         player_id, name, team, score, mode, batch, day, created_at
  from public.dd_scores
  order by player_id, mode, coalesce(batch, ''), case when mode = 'daily' then day end, score desc, created_at asc;

revoke all on public.dd_leaderboard, public.dd_board from anon, authenticated;
grant select on public.dd_leaderboard, public.dd_board to anon, authenticated;
