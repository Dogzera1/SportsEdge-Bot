'use strict';
/**
 * tennis-player-names.js — the same tennis player under the spelling of each source. Pinnacle writes "Shuai Zhang"
 * and "Felix Auger-Aliassime", ESPN "Zhang Shuai", the 2024 history "Felix Auger Aliassime": compared as text, one
 * player has two half histories. A surname alone never identifies a player (siblings, namesakes).
 */

const CACHE_TTL_MS = 15 * 60 * 1000;
const SOURCES = {
  match_results: ['team1', 'team2', "game = 'tennis'"],
  tennis_match_stats: ['player1', 'player2', '1 = 1'],
};

/** SQL list for the JSON of lookupPlayer().names: `team1 IN ${SPELLINGS}`. */
const SPELLINGS = '(SELECT value FROM json_each(?))';

/** The words of the name in any order, without accents, case, hyphens or punctuation. */
function playerKey(name) {
  return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/-/g, ' ').replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(Boolean).sort().join(' ');
}

/**
 * The key this player has in `keys`: its own, or the only one that adds or drops words ("Maria Herazo" / "Maria
 * Herazo Gonzalez"), with at least two words in common. Null when unknown or when two players fit.
 */
function findPlayerKey(keys, name) {
  const key = playerKey(name);
  if (keys.has(key)) return key;
  const words = key.split(' ');
  if (words.length < 2) return null;
  const asked = new Set(words);
  let found = null;
  for (const k of keys.keys()) {
    const other = k.split(' ');
    const common = other.filter((w) => asked.has(w)).length;
    if (common < 2 || common !== Math.min(asked.size, other.length)) continue;
    if (found) return null;
    found = k;
  }
  return found;
}

const _index = new WeakMap(); // db -> { [table]: { byKey: Map(key -> spellings), ts } }

/** Every spelling of this player in the table, or the name asked when it has none. */
function spellingsOf(db, table, name) {
  let tables = _index.get(db);
  if (!tables) _index.set(db, tables = {});
  let hit = tables[table];
  if (!hit || Date.now() - hit.ts >= CACHE_TTL_MS) {
    const [a, b, where] = SOURCES[table];
    const byKey = new Map();
    for (const { n } of db.prepare(
      `SELECT ${a} n FROM ${table} WHERE ${where} UNION SELECT ${b} FROM ${table} WHERE ${where}`).all()) {
      const key = playerKey(n);
      if (key) byKey.set(key, [...(byKey.get(key) || []), n]);
    }
    hit = tables[table] = { byKey, ts: Date.now() };
  }
  const key = findPlayerKey(hit.byKey, name);
  return key ? hit.byKey.get(key) : [name];
}

/** { names: JSON list for SPELLINGS, is(other): whether a name of the table is this player }. */
function lookupPlayer(db, table, name) {
  const spellings = spellingsOf(db, table, name);
  const key = playerKey(spellings[0]);
  return { names: JSON.stringify(spellings), is: (other) => playerKey(other) === key };
}

module.exports = { playerKey, findPlayerKey, spellingsOf, lookupPlayer, SPELLINGS };
