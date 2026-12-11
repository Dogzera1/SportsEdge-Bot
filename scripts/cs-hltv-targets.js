#!/usr/bin/env node
'use strict';

// Weekly HLTV collection, step 2: from the match pages already captured in a folder, decide which
// matches stay (next 7 days AND odds on Pinnacle or auge.bet) and which teams' stats pages to open.
// Usage: node scripts/cs-hltv-targets.js data/hltv/<YYYY-MM-DD>   (local server must be running)
const fs = require('fs');
const path = require('path');
const http = require('http');
const { parseMatchPage } = require('../lib/hltv-parse');
const { findPinnacle } = require('../lib/cs-odds-pairing');
const { findMatchOdds, listUpcomingPairs } = require('../lib/betby-odds');

const { nameMatches } = require('../lib/name-match');
const { CS_ALIASES } = require('../lib/esports-aliases');

const WINDOW_MS = 7 * 86400000;

const same = (a, b) => nameMatches(a, b, { aliases: CS_ALIASES }).match;

/**
 * Before opening any match page: keep only `<id>/<teamA>-vs-<teamB>-<event>` slugs whose two teams are on
 * a book (Pinnacle or auge pairs). The event part of the slug is unknown length, so team B is tried as the
 * first 1–4 tokens after "-vs-".
 */
function prefilterSlugs(slugs, pairs) {
  return slugs.filter((s) => {
    const body = String(s).split('/').pop();
    const i = body.indexOf('-vs-');
    if (i < 0) return false;
    const a = body.slice(0, i).replace(/-/g, ' ');
    const rest = body.slice(i + 4).split('-');
    const bs = [1, 2, 3, 4].map(n => rest.slice(0, n).join(' '));
    return pairs.some(([x, y]) => (same(a, x) && bs.some(b => same(b, y))) || (same(a, y) && bs.some(b => same(b, x))));
  });
}

// Dropped matches must not reach ingest: the week list shows every hltv_matches row.
function moveDropped(dir, drop) {
  const dest = path.join(dir, 'dropped');
  for (const { matchId } of drop) {
    const f = path.join(dir, `match-${matchId}.json`);
    if (!fs.existsSync(f)) continue;
    fs.mkdirSync(dest, { recursive: true });
    fs.renameSync(f, path.join(dest, `match-${matchId}.json`));
  }
}

/**
 * @param {object[]} matchCaps captures of kind 'match'
 * @param {object[]} pinMatches /cs-matches items
 * @param {Object<number, boolean>} augeHits matchId → auge.bet has the match
 * @returns {{keep:number[], drop:Array<{matchId:number, reason:string}>, teams:Array<{id:number, slug:string}>}}
 */
function selectTargets(matchCaps, pinMatches, augeHits, now) {
  const out = { keep: [], drop: [], teams: [] };
  for (const cap of matchCaps) {
    const m = parseMatchPage(cap);
    if (out.keep.includes(m.matchId)) continue;
    const start = Date.parse(m.startAt);
    if (!m.team1 || !m.team2) { out.drop.push({ matchId: m.matchId, reason: 'teams_unknown' }); continue; }
    if (!(start >= now - 3 * 3600000 && start < now + WINDOW_MS)) {
      out.drop.push({ matchId: m.matchId, reason: 'out_of_window' });
      continue;
    }
    const onPin = !!findPinnacle(pinMatches, { team1: m.team1.name, team2: m.team2.name, startAt: m.startAt });
    if (!onPin && !augeHits[m.matchId]) { out.drop.push({ matchId: m.matchId, reason: 'no_odds' }); continue; }
    out.keep.push(m.matchId);
    for (const t of [m.team1, m.team2]) {
      if (!out.teams.some(x => x.id === t.id)) out.teams.push({ id: t.id, slug: t.slug });
    }
  }
  return out;
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, { timeout: 60000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error(`${url}: ${e.message}`)); }
      });
    }).on('timeout', function () { this.destroy(new Error(`${url}: timeout`)); }).on('error', reject);
  });
}

async function main(dir) {
  const caps = fs.readdirSync(dir).filter(f => /^match-.*\.json$/.test(f))
    .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  const base = process.env.CS_LAB_BASE || 'http://localhost:3000';
  const pinMatches = await getJson(`${base}/cs-matches`);
  const augeHits = {};
  for (const cap of caps) {
    const m = parseMatchPage(cap);
    if (!m.team1 || !m.team2 || !m.startAt) continue;
    try {
      augeHits[m.matchId] = !!(await findMatchOdds('auge', 'cs', m.team1.name, m.team2.name, m.startAt));
    } catch (e) {
      console.error(`auge lookup failed for ${m.matchId}: ${e.message}`);
    }
  }
  const r = selectTargets(caps, Array.isArray(pinMatches) ? pinMatches : [], augeHits, Date.now());
  moveDropped(dir, r.drop);
  console.log(JSON.stringify(r, null, 1));
}

// Step 1 filter: which `<id>/<slug>` from /matches are worth opening at all.
async function prefilter(slugs) {
  const base = process.env.CS_LAB_BASE || 'http://localhost:3000';
  const pin = await getJson(`${base}/cs-matches`);
  const pairs = (Array.isArray(pin) ? pin : []).filter(m => /pinnacle/i.test(m?.odds?.bookmaker || ''))
    .map(m => [m.team1, m.team2]);
  try {
    pairs.push(...await listUpcomingPairs('auge', 'cs'));
  } catch (e) {
    console.error(`auge list failed, Pinnacle only: ${e.message}`);
  }
  console.log(prefilterSlugs(slugs, pairs).join(' '));
}

if (require.main === module) {
  const [arg, ...rest] = process.argv.slice(2);
  if (arg === '--prefilter' && rest.length) {
    prefilter(rest.join(' ').split(/\s+/).filter(Boolean)).catch((e) => { console.error(e.message); process.exit(1); });
  } else if (arg && arg !== '--prefilter') {
    main(arg).catch((e) => { console.error(e.message); process.exit(1); });
  } else {
    console.error('usage: node scripts/cs-hltv-targets.js data/hltv/<YYYY-MM-DD>\n'
      + '       node scripts/cs-hltv-targets.js --prefilter "<id>/<slug> <id>/<slug> ..."');
    process.exit(2);
  }
}

module.exports = { selectTargets, prefilterSlugs, moveDropped };
