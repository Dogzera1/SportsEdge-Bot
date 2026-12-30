'use strict';

/**
 * match-tip-lock.js — one pre-match shadow tip per game, across `tips` and `market_tips_shadow`, unless two markets
 * are measured to be unrelated (areRelated).
 *
 * The winner and the handicap of one team are nearly the same bet, and two markets priced apart can take opposite
 * sides (Liverpool to win + Hull +0.5, 2026-12-26). Each table, and each `_svs` key, only knew its own tips.
 * The first tip keeps the game; NBA player props have their own place, one per player and game. Live tips are left
 * out: they answer to what happens in the game.
 */

const { sameTeam } = require('./fair-close');
const { pickableSql } = require('./auge-tip-gate');
const { log, toIsoTimestamp } = require('./utils');

const SAME_GAME_MS = 12 * 3600e3; // tennis starts drift by hours; a rematch in a series is a day away
const DAY_MS = 24 * 3600e3;
const PIN_ID_RE = /(?:^|_)pin_(?:[a-z]+_)?(\d+)/;

/**
 * 'hockey_reg_svs' and 'hockey_svs' -> 'hockey'. nba_props stays apart from basket: a player's points say little about
 * the winner, and sharing the game would refuse nearly all of them (6 of 6 by 2026-12-30).
 */
function _family(sport) {
  const s = String(sport || '').toLowerCase();
  if (s === 'cs2') return 'cs';
  return s.replace(/(_reg)?_svs$|_women$/, '');
}

/**
 * Whether two markets of one game move together. Residuals against the fair price: basketball total x winner or
 * handicap r = 0.04 (2,766 NBA games); football goals x winner 0.17 (2,376), draw -0.27; tennis has 38 games, too few.
 * A sport or market not measured counts as related.
 */
function areRelated(sport, a, b) {
  if (_family(sport) !== 'basket' || !a || !b) return true;
  const isTotal = (market) => /^total/i.test(market);
  return isTotal(a) === isTotal(b);
}

function _ms(v) {
  const iso = toIsoTimestamp(v);
  return iso ? Date.parse(iso) : NaN;
}

// A prop row stores the player in team1 and "Home x Away" in team2.
function _teams(sport, team1, team2) {
  return sport === 'nba_props' ? String(team2 || '').split(' x ') : [team1, team2];
}

function _isSameGame(open, cand, nowMs) {
  const pin = (id) => String(id || '').match(PIN_ID_RE)?.[1];
  const openPin = pin(open.match_id);
  if (openPin && openPin === pin(cand.matchId)) return true;
  // Box scores of 2026-27: two players of a game are unrelated (r <= 0.02 in 200k pairs), the points and rebounds of
  // one player are not (r = 0.16). Both rows carry the box-score spelling of the name.
  if (cand.sport === 'nba_props' && open.team1 !== cand.team1) return false;
  const [a1, a2] = _teams(open.sport, open.team1, open.team2);
  const [b1, b2] = _teams(cand.sport, cand.team1, cand.team2);
  if (!((sameTeam(a1, b1) && sameTeam(a2, b2)) || (sameTeam(a1, b2) && sameTeam(a2, b1)))) return false;
  const gap = Math.abs(_ms(open.start_at) - _ms(cand.startAt));
  return Number.isFinite(gap) ? gap <= SAME_GAME_MS : nowMs - _ms(open.at) <= DAY_MS;
}

/**
 * Open pre-match shadow tip of the same game, on a related market, that the user can take, in either table, or null.
 * OLTP: a few dozen pending rows. */
function findOpenMatchTip(db, cand, nowMs = Date.now()) {
  const family = _family(cand.sport);
  const rows = db.prepare(`
    SELECT 'tips' AS src, id, sport, match_id, participant1 AS team1, participant2 AS team2, match_start_at AS start_at,
           sent_at AS at, COALESCE(market_type, 'ML') AS market
    FROM tips WHERE result IS NULL AND COALESCE(archived, 0) = 0 AND COALESCE(is_live, 0) = 0 AND is_shadow = 1
      AND ${pickableSql('tip_context_json')}
    UNION ALL
    SELECT 'market_tips_shadow', id, sport, match_id_ref, team1, team2, match_start_at, created_at, market
    FROM market_tips_shadow WHERE result IS NULL AND COALESCE(archived, 0) = 0 AND COALESCE(is_live, 0) = 0
      AND ${pickableSql('meta_json')}`).all();
  return rows.find((r) => _family(r.sport) === family && areRelated(cand.sport, r.market, cand.market)
    && _isSameGame(r, cand, nowMs)) || null;
}

/** Keeps the refused tip for study and logs it, once every 6h per game and market (the scans repeat). */
function noteRefused(db, cand, open, tip) {
  const teams = `${cand.team1} vs ${cand.team2}`;
  const { market, side = null, line = null, odd, ev, pModel = null } = tip;
  const first = require('./ml-rejected-audit').recordRejection(db, cand.sport, teams, `one_tip_per_match:${market}`,
    { isLive: false, odd, ev, side, line, pModel, open: `${open.src}#${open.id}` });
  if (first) {
    log('INFO', 'MATCH-LOCK', `${cand.sport} ${teams}: ${market}/${side ?? '?'} recusada, jogo já tem tip `
      + `${open.sport} ${open.market} (${open.src} #${open.id})`);
  }
}

module.exports = { findOpenMatchTip, noteRefused, areRelated };
