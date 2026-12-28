'use strict';
// lib/tip-veto: /veto on a tip DM records the admin's judgment, scored later by the eval.

const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { parseVetoCommand, resolveVetoTarget, recordVeto, loadVetoes, vetoReport } = require('../lib/tip-veto');

function dbWithTips() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE tips (id INTEGER PRIMARY KEY, participant1 TEXT, participant2 TEXT, tip_participant TEXT,
             odds REAL, sent_at TEXT, archived INTEGER DEFAULT 0);
           CREATE TABLE market_tips_shadow (id INTEGER PRIMARY KEY, team1 TEXT, team2 TEXT, odd REAL, label TEXT,
             created_at TEXT, archived INTEGER DEFAULT 0);`);
  migrations.find((m) => m.id === '145_tip_vetoes').up(db);
  const now = "datetime('now')";
  db.exec(`INSERT INTO tips VALUES (1, 'FURIA', 'Vitality', 'FURIA', 2.40, ${now}, 0);
           INSERT INTO market_tips_shadow VALUES (7, 'FURIA', 'Vitality', 1.85, 'Over 2.5 mapas', ${now}, 0),
                                                 (8, 'FURIA', 'Vitality', 2.10, 'FURIA -1.5', ${now}, 0);`);
  return db;
}

module.exports = function (t) {
  t.test('reason is required and accents are folded (lesão = lesao)', () => {
    t.assert(parseVetoCommand('/veto lesão titular fora').reason === 'lesao', 'lesão');
    t.assert(parseVetoCommand('/veto lesão titular fora').note === 'titular fora', 'note');
    t.assert(parseVetoCommand('/veto').error && parseVetoCommand('/veto palpite').error, 'missing / unknown');
  });

  t.test('an MT DM (Markdown stripped by Telegram) resolves to the market tip with that odd', () => {
    const db = dbWithTips();
    const dm = '🧪 SHADOW — não apostar\n\n📊 MT CS\nVitality x FURIA\nIEM\n\nTip: FURIA -1.5 @ 2.1\nEV: +6.0% | Stake: 0.5u';
    const r = resolveVetoTarget(db, dm);
    t.assert(r && r.source === 'mt' && r.id === 8, JSON.stringify(r));
  });

  t.test('a 1X2 pick kept with the market tips is found although its DM says ML', () => {
    const r = resolveVetoTarget(dbWithTips(), '📊 ML FUTEBOL FEMININO\nVitality x FURIA\n\nTip: Empate @ 2.1');
    t.assert(r && r.source === 'mt' && r.id === 8, JSON.stringify(r));
  });

  t.test('an ML DM resolves to the tips row', () => {
    const r = resolveVetoTarget(dbWithTips(), '🎯 CS\nFURIA x Vitality\n\nTip: FURIA @ 2.40');
    t.assert(r && r.source === 'tip' && r.id === 1, JSON.stringify(r));
  });

  t.test('a second veto on the same tip replaces the reason', () => {
    const db = dbWithTips();
    recordVeto(db, { source: 'mt', id: 7 }, { reason: 'feeling', note: null });
    recordVeto(db, { source: 'mt', id: 7 }, { reason: 'escalacao', note: 'stand-in' });
    const v = loadVetoes(db);
    t.assert(v.size === 1 && v.get('mt:7') === 'escalacao', JSON.stringify([...v]));
  });

  t.test('report splits vetoed tips by reason and compares with the rest of the same sports', () => {
    const row = (id, won) => ({ id, source: 'tip', sport: 'cs', odd: 2, won, clvFair: null });
    const rows = [row(1, false), row(2, false), row(3, true), row(4, true), { ...row(5, true), sport: 'lol' }];
    const rep = vetoReport(rows, new Map([['tip:1', 'lesao'], ['tip:2', 'feeling']]));
    t.assert(rep.vetoed.n === 2 && rep.rest.n === 2 && rep.byReason.lesao.n === 1, JSON.stringify(rep));
  });
};
