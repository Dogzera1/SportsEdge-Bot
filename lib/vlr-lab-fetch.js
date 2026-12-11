'use strict';

/**
 * vlr-lab-fetch.js — on-demand VLR fetch queue for the Valorant Lab (display-only).
 * One request in flight per fetcher, ≥2.5 s between requests, own breaker (4 consecutive failures → 15 min).
 * lib/vlr.js's shared breaker is only read: Lab parse failures must not silence the live-stats path.
 * VLR serves every page without the slug segment, so paths are built from ids alone.
 */

const https = require('https');
const vlr = require('./vlr');
const P = require('./vlr-lab-parse');
const S = require('./vlr-lab-store');
const { log } = require('./utils');

const MIN_GAP_MS = 2500;
const TIMEOUT_MS = 20000;
const BREAKER_FAILS = 4;
const BREAKER_COOLDOWN_MS = 15 * 60 * 1000;
const MATCH_TTL_MS = 30 * 60 * 1000;
const TEAM_TTL_MS = 12 * 60 * 60 * 1000;
const WEEK_TTL_MS = 30 * 60 * 1000;
const PAST_DEPTH = 15;
// A page that failed (HTTP error, 404 id, page parsing to nothing) is not asked again for this long: the screen
// polls every 3 s, and re-queuing the same dead page would open the Lab breaker and block every other match.
const FAIL_COOLDOWN_MS = 10 * 60 * 1000;

const matchPath = id => `/${id}`;
const economyPath = id => `/${id}/?game=all&tab=economy`;
const statsPath = id => `/team/stats/${id}/`;
const rosterPath = id => `/team/${id}`;

// mod/host/port exist so tests can point it at a local http server.
function defaultGet(path, { mod = https, host = 'www.vlr.gg', port } = {}) {
  return new Promise((resolve, reject) => {
    const req = mod.get({ host, port, path, headers: vlr.VLR_BROWSER, timeout: TIMEOUT_MS }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', reject);
    });
    // `timeout` is idle-only; the cap bounds a slow trickle too. A socket closed mid-body emits no req 'error'
    // and no res 'end', so 'close' (after 'end' on success, where reject is a no-op) is what settles it.
    const cap = setTimeout(() => req.destroy(new Error(`timeout ${TIMEOUT_MS}ms`)), TIMEOUT_MS);
    req.on('timeout', () => req.destroy(new Error(`timeout ${TIMEOUT_MS}ms`)));
    req.on('error', reject);
    req.on('close', () => {
      clearTimeout(cap);
      reject(new Error('connection closed'));
    });
  });
}

function createLabFetcher({ db, httpGet = defaultGet, now = Date.now,
  sleep = ms => new Promise(r => setTimeout(r, ms)), sharedOpen = vlr.vlrSharedBreakerOpen }) {
  const queue = [];
  const byPath = new Map();
  const failedAt = new Map();
  const counts = { done: 0, failed: 0 };
  const breaker = { failures: 0, openedAt: 0 };
  let running = false;
  let inFlight = false;
  let active = 0;
  let lastAt = -Infinity;
  let week = null;
  let priorityGen = 0;

  const iso = () => new Date(now()).toISOString();
  const olderThan = (at, ttl) => !at || now() - Date.parse(at) > ttl;
  const coolingDown = (path) => failedAt.has(path) && now() - failedAt.get(path) < FAIL_COOLDOWN_MS;

  function labOpen() {
    if (breaker.openedAt && now() - breaker.openedAt >= BREAKER_COOLDOWN_MS) {
      breaker.openedAt = 0;
      breaker.failures = 0;
    }
    return breaker.openedAt > 0;
  }

  function noteResult(ok, path) {
    if (ok) {
      counts.done++;
      breaker.failures = 0;
      return;
    }
    counts.failed++;
    breaker.failures++;
    log('WARN', 'VAL-LAB', `fetch failed ${path} (${breaker.failures} in a row)`);
    if (breaker.failures >= BREAKER_FAILS && !breaker.openedAt) {
      breaker.openedAt = now();
      log('WARN', 'VAL-LAB', 'Lab breaker open for 15 min');
    }
  }

  // Resolves true when the page was fetched and stored, false when skipped (breaker) or failed.
  async function runJob(job) {
    if (sharedOpen() || labOpen()) return false;
    const wait = lastAt + MIN_GAP_MS - now();
    if (wait > 0) await sleep(wait);
    let res;
    try {
      res = await httpGet(job.path);
    } catch (e) {
      res = { status: 0, body: '', error: e.message };
    }
    lastAt = now();
    const ok = res.status === 200 && job.store(res.body);
    noteResult(ok, res.error ? `${job.path}: ${res.error}` : `${job.path} HTTP ${res.status}`);
    if (ok) failedAt.delete(job.path);
    else failedAt.set(job.path, now());
    return ok;
  }

  async function drain() {
    running = true;
    while (queue.length) {
      const job = queue.shift();
      inFlight = true;
      // A store error (DB/parser bug) belongs to the callers of this job; the queue keeps serving the others.
      try {
        job.resolve(await runJob(job));
      } catch (e) {
        failedAt.set(job.path, now());
        job.reject(e);
      }
      inFlight = false;
      byPath.delete(job.path);
    }
    running = false;
  }

  // priority = generation number (0 = background): a newer screen's jobs run before an older screen's backlog,
  // jobs of the same generation keep their order.
  function insertAt(job) {
    if (!job.priority) return queue.push(job);
    const i = queue.findIndex(j => !j.priority || j.priority < job.priority);
    return i < 0 ? queue.push(job) : queue.splice(i, 0, job);
  }

  function enqueue(path, store, priority) {
    const existing = byPath.get(path);
    if (existing) {
      const i = queue.indexOf(existing);
      if (priority > existing.priority && i >= 0) {
        queue.splice(i, 1);
        existing.priority = priority;
        insertAt(existing);
      }
      return existing.promise;
    }
    if (coolingDown(path)) return Promise.resolve(false);
    const job = { path, store, priority };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    byPath.set(path, job);
    insertAt(job);
    if (!running) drain();
    return job.promise;
  }

  const matchRow = id => db.prepare('SELECT * FROM vlr_matches WHERE match_id = ?').get(id) || null;
  const matchStale = row => !row || (row.status !== 'finished' && olderThan(row.fetched_at, MATCH_TTL_MS));
  const teamIds = row => [row.team1_id, row.team2_id].filter(id => id != null);

  function pastIds(row) {
    const past = row.past_json ? JSON.parse(row.past_json) : {};
    const ids = [...(past.t1 || []).slice(0, PAST_DEPTH), ...(past.t2 || []).slice(0, PAST_DEPTH)]
      .map(p => p.matchId);
    return [...new Set(ids)];
  }

  function economyDue(id) {
    const row = matchRow(id);
    if (!row || row.status !== 'finished' || row.economy_at) return false;
    return db.prepare('SELECT COUNT(*) n FROM vlr_match_maps WHERE match_id = ?').get(id).n > 0;
  }

  const storeMatch = id => (body) => {
    const m = P.parseMatchPage(body);
    if (!m.team1 && !m.team2) return false;
    for (const t of [m.team1, m.team2]) if (t) S.upsertTeam(db, { teamId: t.id, name: t.name, slug: t.slug });
    S.upsertMatch(db, { ...m, matchId: id, fetchedAt: iso() });
    return true;
  };

  const storeStats = id => (body) => {
    const stats = P.parseTeamStats(body);
    if (!stats.maps.length) return false;
    const at = iso();
    S.replaceTeamStats(db, id, stats, at);
    S.upsertTeam(db, { teamId: id, statsAt: at });
    return true;
  };

  const storeRoster = id => (body) => {
    const roster = P.parseRoster(body);
    if (!roster.players.length) return false;
    S.upsertTeam(db, { teamId: id, roster, rosterAt: iso() });
    return true;
  };

  // Economy rows carry the header side (teamIdx 1|2), which maps to the match's team ids (ruling R8).
  const storeEconomy = id => (body) => {
    const row = matchRow(id);
    const sideId = { 1: row.team1_id, 2: row.team2_id };
    const rows = P.parseEconomy(body).map(r => ({ ...r, teamId: sideId[r.teamIdx] })).filter(r => r.teamId != null);
    // Map blocks without economy tables = VLR has no economy for this match: stored as done (empty), not a failure.
    if (!rows.length && !P.hasGameBlocks(body)) return false;
    S.upsertEconomy(db, id, rows, iso());
    return true;
  };

  const fetchMatch = (id, priority) => enqueue(matchPath(id), storeMatch(id), priority);

  // progress() counts one batch: counters restart only when no caller is mid-way (the queue empties between the
  // stages of a single ensureMatch, so queue idleness alone would split one batch).
  async function tracked(work) {
    if (active === 0 && !running) {
      counts.done = 0;
      counts.failed = 0;
    }
    active++;
    try {
      return await work();
    } finally {
      active--;
    }
  }

  async function ensureMatchSteps(matchId, priority) {
    if (matchStale(matchRow(matchId))) await fetchMatch(matchId, priority);
    const row = matchRow(matchId);
    if (!row) return;
    const teamJobs = [];
    for (const id of teamIds(row)) {
      const team = S.getTeam(db, id);
      if (olderThan(team && team.stats_at, TEAM_TTL_MS)) {
        teamJobs.push(enqueue(statsPath(id), storeStats(id), priority));
      }
      if (olderThan(team && team.roster_at, TEAM_TTL_MS)) {
        teamJobs.push(enqueue(rosterPath(id), storeRoster(id), priority));
      }
    }
    await Promise.all(teamJobs);
    const past = pastIds(row);
    await Promise.all(past.filter(id => matchStale(matchRow(id))).map(id => fetchMatch(id, priority)));
    const due = [matchId, ...past].filter(economyDue);
    await Promise.all(due.map(id => enqueue(economyPath(id), storeEconomy(id), priority)));
  }

  const ensureMatch = (matchId, { priority = false } = {}) => {
    const gen = priority ? ++priorityGen : 0;
    return tracked(() => ensureMatchSteps(matchId, gen));
  };

  // Veto button: re-reads the match page regardless of its 30-min freshness; a finished match never changes.
  async function refreshMatch(matchId) {
    const row = matchRow(matchId);
    if (row && row.status === 'finished') return;
    await tracked(() => fetchMatch(matchId, ++priorityGen));
  }

  async function listWeek() {
    if (week && !olderThan(week.at, WEEK_TTL_MS)) return week.items;
    await tracked(() => enqueue('/matches', (body) => {
      const items = P.parseUpcomingList(body);
      if (!items.length) return false;
      week = { at: iso(), items };
      return true;
    }, ++priorityGen));
    return week ? week.items : [];
  }

  function prefetchWeek(matchIds) {
    for (const id of matchIds) {
      ensureMatch(id).catch(e => log('WARN', 'VAL-LAB', `prefetch ${id}: ${e.message}`));
    }
  }

  // [section, pages still stale or missing] for this match.
  function sectionNeeds(matchId) {
    const row = matchRow(matchId);
    const needs = [['match', matchStale(row) ? [matchPath(matchId)] : []]];
    if (!row) return needs;
    const ids = teamIds(row);
    const teamStale = (id, col) => olderThan((S.getTeam(db, id) || {})[col], TEAM_TTL_MS);
    const past = pastIds(row);
    needs.push(['stats', ids.filter(id => teamStale(id, 'stats_at')).map(statsPath)]);
    needs.push(['roster', ids.filter(id => teamStale(id, 'roster_at')).map(rosterPath)]);
    needs.push(['past', past.filter(id => matchStale(matchRow(id))).map(matchPath)]);
    needs.push(['economy', [matchId, ...past].filter(economyDue).map(economyPath)]);
    return needs;
  }

  // Sections with a page still to fetch; stays non-empty while a breaker blocks the fetch. Pages in their failure
  // cooldown are not pending (the screen stops polling for them) — they are listed by failed() instead.
  const pending = matchId => sectionNeeds(matchId).filter(([, paths]) => paths.some(p => !coolingDown(p)))
    .map(([section]) => section);
  const failed = matchId => sectionNeeds(matchId).filter(([, paths]) => paths.some(coolingDown))
    .map(([section]) => section);

  function progress() {
    return { queued: queue.length + (inFlight ? 1 : 0), done: counts.done, failed: counts.failed,
      breakerOpen: labOpen() || !!sharedOpen() };
  }

  return { ensureMatch, refreshMatch, listWeek, prefetchWeek, pending, failed, progress };
}

module.exports = { createLabFetcher, defaultGet };
