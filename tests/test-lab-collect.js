'use strict';
// lib/lab-collect — the labs' "Coletar dados" button: steps run in order, one failure does not stop the others.

const Database = require('better-sqlite3');
const { LAB_STEPS, createLabCollector, readRouteResult } = require('../lib/lab-collect');
const { DATA_SYNCS } = require('../lib/data-syncs');

const OK = { ok: true, results: { csgo: { inserted: 12, scanned: 15, skipped: 3 } } };

function newDb() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE dataset_imports (key TEXT PRIMARY KEY, source TEXT, imported_at TEXT, rows INTEGER)');
  return db;
}

async function finished(run) {
  while (run.running) await new Promise(resolve => setTimeout(resolve, 5));
  return run;
}

module.exports = async function (t) {
  t.test('every sync step names an existing data sync', () => {
    const missing = Object.values(LAB_STEPS).flat().filter(s => s.sync && !DATA_SYNCS[s.sync]);
    t.assert(missing.length === 0, JSON.stringify(missing));
  });

  t.test('readRouteResult: an error inside an ok:true answer is a failure', () => {
    let error = null;
    try { readRouteResult({ ok: true, results: { lol: { error: 'HTTP 500' } } }); } catch (e) { error = e.message; }
    t.assert(error === 'HTTP 500', String(error));
  });

  t.test('readRouteResult: counts matches, and a throttled source is skipped', () => {
    t.assert(readRouteResult(OK).note === '12 partidas', 'inserted');
    t.assert(readRouteResult({ ok: true, results: { lol: { upserted: 7 } } }).note === '7 partidas', 'upserted');
    t.assert(readRouteResult({ ok: true, upserted: 4, throttled: false }).note === '4 partidas', 'tennis');
    t.assert(readRouteResult({ ok: true, upserted: 0, throttled: true }).state === 'skipped', 'throttled');
  });

  await t.test('a failed step does not stop the next one', async () => {
    const steps = { x: [{ label: 'a', route: '/bad' }, { label: 'b', route: '/good' }] };
    const callRoute = async (route) => { if (route === '/bad') throw new Error('down'); return OK; };
    const run = await finished(createLabCollector({ db: newDb(), callRoute, steps }).start('x'));
    t.assert(run.steps.map(s => s.state).join() === 'failed,ok' && run.steps[0].note === 'down', JSON.stringify(run));
  });

  await t.test('a second click while running joins the same run', async () => {
    let calls = 0;
    const steps = { x: [{ label: 'a', route: '/r' }] };
    const c = createLabCollector({ db: newDb(), callRoute: async () => { calls++; return OK; }, steps });
    const first = c.start('x');
    t.assert(c.start('x') === first && c.status('x') === first, 'same run');
    await finished(first);
    t.assert(calls === 1, `calls=${calls}`);
  });

  await t.test('a sync that succeeded a moment ago is not downloaded again', async () => {
    const db = newDb();
    db.prepare("INSERT INTO dataset_imports VALUES ('sync:oracleselixir', 's', datetime('now', '-5 minutes'), 0)").run();
    const steps = { x: [{ label: 'oe', sync: 'oracleselixir', minHours: 6 }] };
    const run = await finished(createLabCollector({ db, callRoute: null, steps }).start('x'));
    t.assert(run.steps[0].state === 'skipped' && /5 min/.test(run.steps[0].note), JSON.stringify(run.steps));
  });

  t.test('an unknown lab starts nothing', () => {
    const c = createLabCollector({ db: newDb(), callRoute: null });
    t.assert(c.start('nope') === null && c.start('constructor') === null && c.status('nope') === null, 'null');
  });
};
