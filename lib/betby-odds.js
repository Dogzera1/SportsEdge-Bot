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
const { CS_ALIASES } = require('./esports-aliases');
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
// Called with the raw chunks before slimming (bot.js stores them via lib/betby-snapshot-store).
const _snapshotListeners = [];
function onSnapshot(fn) { _snapshotListeners.push(fn); }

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
  // ~6 chunks from one CDN, once per SNAPSHOT_TTL_MS: parallel is cheap for them, ~2x faster for us.
  const chunks = await Promise.all(versions.map(v => _getJson(base + v)));
  for (const fn of _snapshotListeners) fn(brand, chunks, Date.now());
  const nowSec = Date.now() / 1000;
  const events = [];
  for (const chunk of chunks) {
    for (const e of Object.values(chunk.events || {})) {
      const slim = _slimEvent(e, nowSec);
      if (slim) events.push(slim);
    }
  }
  return events;
}

const _CFG_BY_SPORT_ID = new Map(Object.values(SPORTS).map(cfg => [cfg.sportId, cfg]));

// Full snapshot holds every sport and market (~13MB heap). Keep only what findMatchOdds reads:
// upcoming matches of SPORTS, competitor names, and the k/b of that sport's ML outcomes.
function _slimEvent(e, nowSec) {
  const d = e?.desc;
  const cfg = d && _CFG_BY_SPORT_ID.get(d.sport);
  if (!cfg || d.type !== 'match' || !(d.scheduled > nowSec)) return null;
  const outs = e.markets?.[cfg.market]?.[''];
  let slimOuts;
  if (outs) {
    slimOuts = {};
    for (const oid of Object.keys(cfg.outcomes)) {
      const o = outs[oid];
      if (o) slimOuts[oid] = { k: o.k, b: o.b };
    }
  }
  return {
    desc: {
      sport: d.sport, type: d.type, scheduled: d.scheduled,
      competitors: (d.competitors || []).map(c => ({ name: c?.name })),
    },
    markets: slimOuts ? { [cfg.market]: { '': slimOuts } } : undefined,
  };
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
  return nameMatches(a, b, sport === 'cs' ? { aliases: CS_ALIASES } : undefined).match;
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

// Team-name pairs of the brand's upcoming matches of `sport` (CS Lab collection pre-filter).
async function listUpcomingPairs(brand, sport) {
  const cfg = SPORTS[sport];
  if (!cfg || !BRANDS[brand]) return [];
  const snap = await _snapshot(brand);
  return snap.events.filter(e => e.desc?.sport === cfg.sportId && e.desc.type === 'match')
    .map(e => (e.desc.competitors || []).map(c => String(c?.name || '')))
    .filter(p => p.length === 2 && p[0] && p[1]);
}

module.exports = { findMatchOdds, listUpcomingPairs, onSnapshot, BRANDS, _sameName };
