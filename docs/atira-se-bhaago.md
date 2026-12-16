# Atira se Bhaago (game, formerly Deadline Daud) on FileDost

The player is a working M.Tech DSE student chased by Atira, a demon of training loss. Mistakes raise
the loss and bring her closer; chai and right quiz answers push her back. It is served at /atira-se-bhaago; the old /deadline-daud link redirects there.

The game is one file, `static/games/atira-se-bhaago/index.html`, served at **/atira-se-bhaago**.
Everything runs in the player's browser: graphics, music, sound effects and the quiz. The server only
sends the page. The only network traffic during play is one small leaderboard call per game, and
it goes straight from the browser to Supabase, not to FileDost.

## Switch on the leaderboard (Supabase free tier)

1. In Supabase, open the project (flatnook, already done on 2026-12-16) > **SQL Editor** > New query, paste
   `docs/atira-se-bhaago-supabase.sql` and press **Run**.
2. Go to **Project Settings > API** and copy the **Project URL** (`https://xxxx.supabase.co`) and the
   **anon public** key. Never use the `service_role` key here.
3. Add both to the server's environment and restart:

   ```
   SUPABASE_URL=https://xxxx.supabase.co
   SUPABASE_ANON_KEY=eyJ...
   ```

   (Render/Railway/Koyeb/Cloud Run: the service's Environment settings. docker compose: an
   `environment:` entry or `.env` file.)
4. Open `https://filedostai.com/atira-se-bhaago`, play one game, and check that the result says
   "Leaderboard pe aa gaye". The row shows up in the `dd_scores` table.

Without these two variables the game still works and keeps scores on each player's device.

## What protects the leaderboard

- Players can only insert. Nobody can edit or delete rows from the browser.
- Names are 1-16 characters. A short bad-word filter runs in the page.
- A score must fit the run's length (about 250 points a second at most), so obviously fake scores
  are refused by the database. If you ran an older copy of the SQL (150 a second), run the
  `alter table` lines at the bottom of `docs/atira-se-bhaago-supabase.sql` once.
- The page sends a score only when it beats that device's own best, so there are few writes.
- Only `/atira-se-bhaago` is allowed to talk to the Supabase address. The rest of FileDost keeps its
  strict CSP.

## How to play

- Jump: tap the game, Space or ↑. Hold for a higher jump. Press again in the air for a double jump.
- Duck: ↓, swipe down or the Duck button. Ducking in the air drops you fast.
- Pop-ups: tap an answer or press 1, 2 or 3. P or Esc pauses; the game also pauses when the tab is hidden.
- Streak: collect data points without missing one for x2 (10) and x3 (25) points.
- New obstacle kinds arrive one at a time: jumps first, pits at about 12 s, planes at about 24 s,
  boss pings at about 38 s. After a minute, obstacles sometimes come in pairs.
