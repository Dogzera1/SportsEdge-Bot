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
const { findMatchOdds } = require('../lib/betby-odds');

const WINDOW_MS = 7 * 86400000;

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
  console.log(JSON.stringify(selectTargets(caps, Array.isArray(pinMatches) ? pinMatches : [], augeHits, Date.now()),
    null, 1));
}

if (require.main === module) {
  if (!process.argv[2]) {
    console.error('usage: node scripts/cs-hltv-targets.js data/hltv/<YYYY-MM-DD>');
    process.exit(2);
  }
  main(process.argv[2]).catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { selectTargets };
