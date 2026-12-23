'use strict';
// Current season results, corners and closing odds from football-data.co.uk (free CSV): the rows the football
// Poisson trains on. Run by the bot's data syncs; by hand: node scripts/sync-football-data.js [season, e.g. 2526]
const path = require('path');
const Database = require('better-sqlite3');
const { syncLeagueSeason, LEAGUE_CODES } = require('../lib/football-data-csv');

/** '2627' from July 2026 to June 2027. */
function currentSeason(now = new Date()) {
  const start = now.getUTCFullYear() - (now.getUTCMonth() < 6 ? 1 : 0);
  return `${String(start).slice(2)}${String(start + 1).slice(2)}`;
}

async function main() {
  const season = process.argv[2] || currentSeason();
  const db = new Database(process.env.DB_PATH || path.join(__dirname, '..', 'sportsedge.db'));
  db.pragma('busy_timeout = 15000');
  const failed = [];
  let rows = 0;
  for (const code of new Set(Object.values(LEAGUE_CODES))) {
    const r = await syncLeagueSeason(db, code, season);
    if (r.ok) rows += r.inserted; else failed.push(`${code}: ${r.reason}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  db.close();
  console.log(`football-data ${season}: ${rows} matches, ${failed.length} leagues failed ${failed.join(' | ')}`);
  if (failed.length) process.exit(1);
}

module.exports = { currentSeason };

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
