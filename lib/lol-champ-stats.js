'use strict';
// pro_champ_stats (the LoL draft score) from Oracle's Elixir: win rate per champion and role in the last 90 days of
// play. PandaScore's free plan stopped sending drafts in April 2026 and the table froze there. With a 90-day window the
// score lowers the log-loss of the Elo in every half-year from Jul 2025 to Dec 2026 (.0010 to .0017 at the weight in
// use, 14,103 games); 45 days does the same but runs dry between seasons.

const WINDOW_DAYS = 90;
const MIN_ROWS = 2000; // 200 games: below that the import is broken, keep what is there

/** @returns {number} champion-role rows written, 0 when there is not enough data */
function refreshChampStats(db) {
  const rows = db.prepare(`
    SELECT champion, CASE position WHEN 'jng' THEN 'jungle' WHEN 'bot' THEN 'bottom' WHEN 'sup' THEN 'support'
        ELSE position END AS role,
      SUM(result) AS wins, COUNT(*) AS total, MAX(patch) AS patch
    FROM oracleselixir_players
    WHERE position IN ('top', 'jng', 'mid', 'bot', 'sup') AND champion <> ''
      AND date >= datetime((SELECT MAX(date) FROM oracleselixir_players), '-${WINDOW_DAYS} days')
    GROUP BY champion, position
  `).all();
  if (rows.reduce((n, r) => n + r.total, 0) < MIN_ROWS) return 0;
  const insert = db.prepare(`INSERT INTO pro_champ_stats (champion, role, wins, total, patch, updated_at)
    VALUES (@champion, @role, @wins, @total, @patch, datetime('now'))`);
  db.transaction(() => {
    db.prepare('DELETE FROM pro_champ_stats').run();
    for (const r of rows) insert.run(r);
  })();
  return rows.length;
}

module.exports = { refreshChampStats };
