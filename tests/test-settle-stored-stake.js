'use strict';
// The settle routes pay the stake stored with the tip, not one recomputed from today's bankroll.
// Real server.js on a temporary database: a R$5 bet and a bankroll that fell to the R$0.80 unit.

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { settledStakeReais } = require('../lib/sport-unit');

const KEY = 'test';
const near = (a, b) => Math.abs(a - b) < 0.001;

function call(port, method, url, body) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', 'x-admin-key': KEY };
    const req = http.request({ port, method, path: url, headers, timeout: 5000 }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function waitHealthy(port) {
  for (const end = Date.now() + 30000; Date.now() < end;) {
    try { if ((await call(port, 'GET', '/health')).status === 200) return; } catch (_) { /* still booting */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server not healthy');
}

module.exports = async function (t) {
  t.test('settledStakeReais: the stored stake; the bankroll unit only when there is none', () => {
    const bank = { current_banca: 79, initial_banca: 100 };
    t.assert(settledStakeReais({ stake: '1u', stake_reais: 5 }, bank) === 5, 'stored');
    t.assert(settledStakeReais({ stake: '1,5u', stake_reais: null }, bank) === 1.2, 'legacy tip without it');
    t.assert(settledStakeReais({ stake: '1u', stake_reais: 0 }, bank) === 0.8, 'zero is not a stake');
  });

  const file = path.join(os.tmpdir(), `test-settle-stake-${process.pid}-${Date.now()}.db`);
  const port = 30000 + Math.floor(Math.random() * 10000);
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'), stdio: 'ignore',
    env: { ...process.env, DB_PATH: file, PORT: String(port), ADMIN_KEY: KEY, AI_DISABLED: 'true',
      NODE_ENV: 'test', BOT_DISABLED: 'true' },
  });
  let db;
  try {
    await waitHealthy(port);
    db = new Database(file, { timeout: 5000 });
    const setBank = () => db.prepare(`INSERT INTO bankroll (sport, initial_banca, current_banca) VALUES ('dota2', 100, 79)
      ON CONFLICT(sport) DO UPDATE SET initial_banca = 100, current_banca = 79`).run();
    const bank = () => db.prepare("SELECT current_banca v FROM bankroll WHERE sport = 'dota2'").get().v;
    const addTip = (matchId, result) => db.prepare(`INSERT INTO tips (sport, match_id, participant1, participant2,
      tip_participant, odds, ev, stake, stake_reais, market_type, sent_at, result, is_shadow, archived)
      VALUES ('dota2', ?, 'Alpha', 'Beta', 'Alpha', 2.2, 5, '1u', 5, 'ML', datetime('now', '-3 hours'), ?, 0, 0)`)
      .run(matchId, result).lastInsertRowid;
    const read = (id) => db.prepare('SELECT result, stake_reais, profit_reais FROM tips WHERE id = ?').get(id);
    const paidFive = (id, res) => {
      const tip = read(id);
      t.assert(tip.result === 'win' && near(tip.stake_reais, 5) && near(tip.profit_reais, 6),
        `${JSON.stringify(tip)} ${res.text.slice(0, 200)}`);
      t.assert(near(bank(), 85), `bankroll ${bank()}`);
    };

    await t.test('/settle-manual pays the stored stake', async () => {
      setBank();
      const id = addTip('m_manual', null);
      paidFive(id, await call(port, 'POST', '/settle-manual', { sport: 'dota2', id, result: 'win', force: 1 }));
    });

    await t.test('/admin/run-settle pays the stored stake', async () => {
      setBank();
      const id = addTip('m_run', null);
      db.prepare(`INSERT INTO match_results (match_id, game, team1, team2, winner, final_score, league, resolved_at)
        VALUES ('m_run', 'dota2', 'Alpha', 'Beta', 'Alpha', 'Bo3 2-0', 'Test', datetime('now', '-1 hours'))`).run();
      paidFive(id, await call(port, 'POST', '/admin/run-settle?sport=dota2&days=3'));
    });

    await t.test('/admin/mt-resync-bankroll fills the profit from the stored stake', async () => {
      setBank();
      const id = addTip('m_resync::mt::ml', 'win');
      paidFive(id, await call(port, 'POST', '/admin/mt-resync-bankroll?apply=1&days=3'));
    });
  } finally {
    if (db) db.close();
    proc.kill();
    await new Promise(r => setTimeout(r, 300));
    for (const f of [file, `${file}-wal`, `${file}-shm`]) try { fs.unlinkSync(f); } catch (_) { /* already gone */ }
  }
};
