'use strict';
/**
 * esports-team-name.js — one identity rule for esports team names in match_results lookups (Elo, form, h2h):
 * same name without org words ("Team", "Esports"), else the game's alias table. Never a substring: "SK Gaming" is
 * not "SK Gaming Avarosa".
 */
const { teamKey } = require('./match-results-dedup');
const { expandAliases } = require('./name-match');
const { LOL_ALIASES, CS_ALIASES } = require('./esports-aliases');
const { norm } = require('./utils');

const fromTable = (table) => (name) => [...expandAliases(norm(name), table)];
const ALIASES_OF = {
  lol: fromTable(LOL_ALIASES),
  cs2: fromTable(CS_ALIASES),
  valorant: (name) => [require('./valorant-team-aliases').expandAlias(name)],
  dota2: (name) => [require('./dota-team-aliases').expandAlias(name)],
};

const SPELLINGS_DAYS = 365;
const CACHE_TTL = 30 * 60 * 1000;
const _cache = new WeakMap(); // db -> Map(game -> { byKey, exp })

/** teamKey drops "GC" as an org word, but "Karmine Corp GC" (Game Changers) is not Karmine Corp. */
function ratingKey(name) {
  const key = teamKey(name);
  return key && /\bgc\b/i.test(name) ? `${key}|gc` : key;
}

function _spellings(db, game) {
  if (!_cache.has(db)) _cache.set(db, new Map());
  const games = _cache.get(db);
  const hit = games.get(game);
  if (hit && Date.now() < hit.exp) return hit.byKey;
  const byKey = new Map(); // key -> the spelling with most results
  const since = `-${SPELLINGS_DAYS} days`;
  for (const { name, n } of db.prepare(`
    SELECT name, COUNT(*) n FROM (
      SELECT team1 name FROM match_results WHERE game = ? AND resolved_at >= datetime('now', ?)
      UNION ALL
      SELECT team2 FROM match_results WHERE game = ? AND resolved_at >= datetime('now', ?)
    ) GROUP BY name`).all(game, since, game, since)) {
    const key = ratingKey(name);
    if (key && (byKey.get(key)?.n || 0) < n) byKey.set(key, { name, n });
  }
  games.set(game, { byKey, exp: Date.now() + CACHE_TTL });
  return byKey;
}

/** The spelling of this team with most results in the last year, or null for an unknown team. */
function knownSpelling(db, game, name) {
  if (!name || !ALIASES_OF[game]) return null;
  const byKey = _spellings(db, game);
  for (const n of [name, ...ALIASES_OF[game](name)]) {
    const hit = byKey.get(ratingKey(n));
    if (hit) return hit.name;
  }
  return null;
}

const isEsportsGame = (game) => !!ALIASES_OF[game];

module.exports = { ratingKey, knownSpelling, isEsportsGame, ALIASES_OF };
