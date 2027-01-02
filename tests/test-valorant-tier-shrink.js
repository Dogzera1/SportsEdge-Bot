'use strict';
// lib/valorant-ml tier shrink: VCT tiers pull the Elo probability toward the market price, others toward 0.5.

const Database = require('better-sqlite3');
const V = require('../lib/valorant-ml');
const { classifyTier } = require('../lib/mt-tier-classifier');

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
    final_score TEXT, league TEXT, resolved_at TEXT)`);
  const ins = db.prepare(`INSERT INTO match_results VALUES (?, 'valorant', ?, ?, ?, '2-0', 'VCT', ?)`);
  // Alpha beats Beta 25 times (different days, so dedup keeps every series): Elo strongly favours Alpha.
  for (let i = 0; i < 25; i++) ins.run(`m${i}`, 'Alpha', 'Beta', 'Alpha', `2026-0${1 + (i % 9)}-${10 + (i % 18)} 12:00:00`);
  return db;
}

// Bo3 (Elo weight 1): mapP1 = Elo part + form + H2H + map adjustments, all returned.
const eloOnly = (m) => m.mapP1 - m.formAdjust - m.h2hAdjust - m.mapAdjust;

module.exports = function (t) {
  t.test('VCT league: Elo deviation from the market price is cut by alpha (0.40), toward the price', () => {
    V.invalidateEloCache();
    const db = makeDb();
    const imp1 = 0.6, imp2 = 0.4;
    const raw = V.getValorantElo(db, 'Alpha', 'Beta', imp1, imp2).modelP1;
    V.invalidateEloCache();
    const vct = V.getValorantModel(db, 'Alpha', 'Beta', imp1, imp2, { league: 'VCT 2026: EMEA Stage 2', bo: 3 });
    t.assert(vct.tierShrink.target === 'market' && vct.tierShrink.alpha === 0.4, JSON.stringify(vct.tierShrink));
    const expected = raw * 0.6 + imp1 * 0.4;
    t.assert(Math.abs(eloOnly(vct) - expected) < 1e-9, `eloOnly ${eloOnly(vct)} vs ${expected} (raw ${raw})`);
  });
  t.test('Challengers league still shrinks toward 0.5', () => {
    V.invalidateEloCache();
    const db = makeDb();
    const raw = V.getValorantElo(db, 'Alpha', 'Beta', 0.6, 0.4).modelP1;
    V.invalidateEloCache();
    const ch = V.getValorantModel(db, 'Alpha', 'Beta', 0.6, 0.4, { league: 'Challengers 2026: Brazil', bo: 3 });
    t.assert(ch.tierShrink.target === 'coin', JSON.stringify(ch.tierShrink));
    t.assert(Math.abs(eloOnly(ch) - (raw * 0.75 + 0.125)) < 1e-9, `eloOnly ${eloOnly(ch)}`);
  });
  t.test('calibrateEloP: new teams are pushed out, veterans pulled in, symmetric around 0.5', () => {
    t.assert(V.calibrateEloP(0.7, 4) > 0.7, `new ${V.calibrateEloP(0.7, 4)}`);
    t.assert(V.calibrateEloP(0.7, 80) < 0.65, `veteran ${V.calibrateEloP(0.7, 80)}`);
    t.assert(V.calibrateEloP(0.5, 40) === 0.5, 'even match stays even');
    t.assert(Math.abs(V.calibrateEloP(0.7, 40) + V.calibrateEloP(0.3, 40) - 1) < 1e-12, 'sides sum to 1');
  });
  t.test('classifyTier: Masters / Champions events are tier1_intl, franchised leagues tier2', () => {
    for (const l of ['Champions Tour 2026: Masters Toronto', 'Valorant Champions 2026', 'Valorant - Masters Toronto']) {
      t.assert(classifyTier('valorant', l) === 'tier1_intl', l);
    }
    for (const l of ['Valorant Champions Tour 2026: Pacific Stage 1', 'VCT 2026: Americas Stage 2',
      'Valorant - Pacific Kickoff: SEA Qualifier', 'VCT 2027: America Kickoff - LATAM Final']) {
      t.assert(classifyTier('valorant', l) === 'tier2_franchised', l);
    }
  });

  t.test('classifyTier: a regional Challengers stage is not taken for the VCT', () => {
    for (const l of ['Valorant Challengers 2027: Pacific Stage 1', 'VCT 2023: Challengers League Latin America']) {
      t.assert(classifyTier('valorant', l) === 'tier3_challengers', l);
    }
  });
};
