'use strict';
// NBA history fed by the ESPN result sync, one team key for every source, and a trained model without calibration steps.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recordFinishedGames } = require('../lib/basket-ratings');
const { getElo, updateMatch } = require('../lib/basket-elo');
const { parseFinished } = require('../lib/espn-basket');

const event = (over = {}) => ({ id: '401', date: '2026-12-20T03:00Z', season: { year: 2027, slug: 'regular-season' },
  competitions: [{ status: { type: { completed: true, name: 'STATUS_FINAL' } }, competitors: [
    { homeAway: 'home', team: { displayName: 'LA Clippers' }, score: '110' },
    { homeAway: 'away', team: { displayName: 'Utah Jazz' }, score: '101' }] }], ...over });

module.exports = function (t) {
  const file = path.join(os.tmpdir(), `sportsedge-basket-${Date.now()}.db`);
  const { db } = require('../lib/database')(file);
  try {
    t.test('recordFinishedGames: an NBA result enters the history once; other leagues and forfeits do not', () => {
      const nba = parseFinished(event(), 'nba');
      const rows = [nba, parseFinished(event({ id: '402' }), 'wnba'), { ...nba, eventId: '403', forfeit: true }];
      assert.strictEqual(recordFinishedGames(db, rows), 1);
      recordFinishedGames(db, [{ ...nba, homeScore: 112 }]);
      const got = db.prepare('SELECT * FROM basket_match_history').all();
      assert.strictEqual(got.length, 1);
      const { espn_id, season, season_type, game_date, home_team_norm, home_score, home_won } = got[0];
      assert.deepStrictEqual([espn_id, season, season_type, game_date, home_team_norm, home_score, home_won],
        ['401', 2027, 'regular-season', '2026-12-20', 'laclippers', 112, 1]);
    });

    t.test('Clippers: the Pinnacle spelling finds the ESPN rating', () => {
      updateMatch(db, 'LA Clippers', 'Utah Jazz', 'LA Clippers', '2026-12-20 03:00:00');
      assert.strictEqual(getElo(db, 'Los Angeles Clippers').games, 1);
      assert.strictEqual(getElo(db, 'Los Angeles Lakers').games, 0);
    });

    t.test('trained model: a params file with the old isotonic blocks no longer yields certainty', () => {
      const prev = process.env.DB_PATH;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'basket-params-'));
      const tr = require('../lib/basket-trained');
      try {
        process.env.DB_PATH = path.join(dir, 'x.db');
        fs.writeFileSync(path.join(dir, 'basket-trained-params.json'), JSON.stringify({ intercept: 0.4,
          weights: [0, 0, 0, 0, 0, 0, 0], isotonic: [{ p_lo: 0.1, p_hi: 0.5, calib: 0.4 }, { p_lo: 0.9, p_hi: 0.92, calib: 1 }] }));
        tr.invalidateCache();
        const { pHome } = tr.predictTrainedBasket(db, 'LA Clippers', 'Utah Jazz');
        assert.ok(Math.abs(pHome - 1 / (1 + Math.exp(-0.4))) < 1e-9, String(pHome));
      } finally {
        if (prev === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = prev;
        tr.invalidateCache();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  } finally {
    db.close();
    for (const x of ['', '-wal', '-shm']) fs.rmSync(file + x, { force: true });
  }
};
