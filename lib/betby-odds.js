'use strict';

/**
 * betby-odds.js — pre-match ML odds from Betby-powered books (auge.bet), read from the
 * public sportsbook JSON the site itself polls (no auth, no browser). Feeds the
 * soft-vs-sharp path only (runStaleLineCron) as an extra `_allOdds` entry per match.
 *
 * Snapshot = manifest + ~6 chunks (~3MB). Cached SNAPSHOT_TTL_MS so the stale-line cron
 * (5min) costs ≤1 snapshot per run; `_capturedAt` = snapshot fetch time, so the
 * soft-vs-sharp freshness gate sees the real price age.
 */

const { nameMatches } = require('./name-match');
const { tennisSinglePlayerNameMatch } = require('./tennis-match');

const BRANDS = {
  auge: { brandId: '2549525577262571525', apiBase: 'https://api-a-c7818b61-600.sptpub.com/api' },
};
const SNAPSHOT_TTL_MS = 4 * 60 * 1000;
const HTTP_TIMEOUT_MS = 20000;
const KICKOFF_TOLERANCE_SEC = 2 * 60 * 60;
// Betby/Betradar ids: sport → { market id, outcome id → our side key }
const SPORTS = {
  football: { sportId: '1', market: '1', outcomes: { 1: 'h', 2: 'd', 3: 'a' } },
  tennis: { sportId: '5', market: '186', outcomes: { 4: 't1', 5: 't2' } },
  lol: { sportId: '110', market: '186', outcomes: { 4: 't1', 5: 't2' } },
  cs: { sportId: '109', market: '186', outcomes: { 4: 't1', 5: 't2' } },
};
const SWAP = { h: 'a', a: 'h', d: 'd', t1: 't2', t2: 't1' };

const _cache = new Map(); // brand → { atMs, events, inflight }

async function _getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`betby HTTP ${r.status} ${url}`);
  return r.json();
}

async function _fetchSnapshot(brand) {
  const { brandId, apiBase } = BRANDS[brand];
  const base = `${apiBase}/v4/prematch/brand/${brandId}/pt/`;
  const manifest = await _getJson(base + '0');
  const versions = [...(manifest.top_events_versions || []), ...(manifest.rest_events_versions || [])];
  if (!versions.length) throw new Error('betby manifest without versions');
  const events = [];
  for (const v of versions) {
    const chunk = await _getJson(base + v);
    for (const e of Object.values(chunk.events || {})) events.push(e);
  }
  return events;
}

async function _snapshot(brand) {
  let c = _cache.get(brand);
  if (c && c.events && Date.now() - c.atMs < SNAPSHOT_TTL_MS) return c;
  if (c?.inflight) return c.inflight;
  const inflight = _fetchSnapshot(brand).then((events) => {
    const fresh = { atMs: Date.now(), events };
    _cache.set(brand, fresh);
    return fresh;
  }).finally(() => { const cur = _cache.get(brand); if (cur?.inflight) delete cur.inflight; });
  _cache.set(brand, { ...(c || {}), inflight });
  return inflight;
}

function _sameName(sport, a, b) {
  if (sport === 'tennis') return tennisSinglePlayerNameMatch(a, b);
  return nameMatches(a, b).match;
}

/**
 * @returns {Promise<object|null>} `_allOdds`-shaped entry aligned to (team1, team2):
 *   { bookmaker, h/d/a | t1/t2, _capturedAt } or null when not found / blocked.
 *   Throws on network/HTTP errors (caller decides how to log).
 */
async function findMatchOdds(brand, sport, team1, team2, startTime) {
  const cfg = SPORTS[sport];
  if (!cfg || !BRANDS[brand] || !team1 || !team2) return null;
  // Same names recur across competitions (U23 vs senior, cup vs league): kickoff must agree.
  const startSec = Date.parse(String(startTime || '')) / 1000;
  if (!Number.isFinite(startSec)) return null;
  const snap = await _snapshot(brand);
  const nowSec = Date.now() / 1000;
  for (const e of snap.events) {
    const d = e.desc;
    if (!d || d.sport !== cfg.sportId || d.type !== 'match' || !(d.scheduled > nowSec)) continue;
    if (Math.abs(d.scheduled - startSec) > KICKOFF_TOLERANCE_SEC) continue;
    const [c1, c2] = (d.competitors || []).map(c => String(c?.name || ''));
    if (!c1 || !c2 || (sport === 'tennis' && (c1.includes('/') || c2.includes('/')))) continue;
    let swap;
    if (_sameName(sport, c1, team1) && _sameName(sport, c2, team2)) swap = false;
    else if (_sameName(sport, c1, team2) && _sameName(sport, c2, team1)) swap = true;
    else continue;
    const outs = e.markets?.[cfg.market]?.[''];
    if (!outs) return null;
    const entry = { bookmaker: brand, _capturedAt: new Date(snap.atMs).toISOString() };
    for (const [oid, side] of Object.entries(cfg.outcomes)) {
      const o = outs[oid];
      const k = parseFloat(o?.k);
      if (!o || o.b || !(k > 1)) return null; // blocked/suspended leg → not bettable
      entry[swap ? SWAP[side] : side] = k;
    }
    return entry;
  }
  return null;
}

module.exports = { findMatchOdds, BRANDS };
