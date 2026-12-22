'use strict';
// lib/betby-snapshot-store: auge (Betby) full pre-match snapshot stored as an odds change log.
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');

const NOW = Date.parse('2026-12-13T12:00:00Z');
const FUTURE = Math.floor(NOW / 1000) + 3600;
const PAST = Math.floor(NOW / 1000) - 3600;

function freshDb() {
  const db = new Database(':memory:');
  migrations.find((m) => m.id === '140_betby_snapshot').up(db);
  return db;
}
function freshStore() {
  delete require.cache[require.resolve('../lib/betby-snapshot-store')];
  return require('../lib/betby-snapshot-store');
}
function chunk({ odd = '2.10', scheduled = FUTURE, extra = {} } = {}) {
  return {
    sports: { 1: { name: 'Futebol' } },
    categories: { c1: { name: 'Camboja' } },
    tournaments: { t1: { name: 'Liga C' } },
    events: {
      e1: {
        desc: { sport: '1', type: 'match', scheduled, category: 'c1', tournament: 't1',
          competitors: [{ name: 'Home FC' }, { name: 'Away FC' }] },
        markets: {
          1: { '': { 1: { k: odd }, 2: { k: '3.40' }, 3: { k: '3.20' } } },
          18: { 'total=2.5': { 12: { k: '1.90' }, 13: { k: '1.85' } } },
        },
      },
      ...extra,
    },
  };
}
const count = (db) => db.prepare('SELECT COUNT(*) n FROM betby_odds').get().n;

module.exports = function (t) {
  t.test('betby-store: a sport Pinnacle does not price is not stored', () => {
    const db = freshDb();
    const c = chunk();
    c.events.e1.desc.sport = '300'; // simulated football
    freshStore().recordSnapshot(db, 'auge', [c], NOW);
    t.assert(count(db) === 0 && db.prepare('SELECT COUNT(*) n FROM betby_events').get().n === 0);
  });

  t.test('migration 149: drops the unpriced sports and leaves the others whole', () => {
    const db = freshDb();
    migrations.find((m) => m.id === '141_pinnacle_snapshot').up(db);
    for (const [id, sport] of [['real', '1'], ['virtual', '300']]) {
      db.prepare("INSERT INTO betby_events (brand, event_id, sport_id) VALUES ('auge', ?, ?)").run(id, sport);
      db.prepare("INSERT INTO betby_odds VALUES ('auge', ?, '1', '', '1', 2, 'x')").run(id);
    }
    migrations.find((m) => m.id === '149_odds_history_slim').up(db);
    const ids = db.prepare('SELECT event_id FROM betby_odds UNION ALL SELECT event_id FROM betby_events').all();
    t.assert(JSON.stringify(ids.map((r) => r.event_id)) === '["real","real"]', JSON.stringify(ids));
  });

  t.test('betby-store: first snapshot stores every outcome and the event names', () => {
    const db = freshDb();
    const r = freshStore().recordSnapshot(db, 'auge', [chunk()], NOW);
    t.assert(r.inserted === 5 && r.events === 1, JSON.stringify(r));
    const ev = db.prepare('SELECT * FROM betby_events').get();
    t.assert(ev.sport === 'Futebol' && ev.category === 'Camboja' && ev.tournament === 'Liga C'
      && ev.home === 'Home FC' && ev.away === 'Away FC', JSON.stringify(ev));
    const o = db.prepare(`SELECT * FROM betby_odds WHERE market_id = '18' AND outcome_id = '12'`).get();
    t.assert(o.specifier === 'total=2.5' && o.odd === 1.9, JSON.stringify(o));
  });
  t.test('betby-store: names come from any chunk', () => {
    const db = freshDb();
    const { sports, categories, tournaments, ...rest } = chunk();
    freshStore().recordSnapshot(db, 'auge', [rest, { sports, categories, tournaments, events: {} }], NOW);
    const ev = db.prepare('SELECT sport, category, tournament FROM betby_events').get();
    t.assert(ev.sport === 'Futebol' && ev.category === 'Camboja' && ev.tournament === 'Liga C', JSON.stringify(ev));
  });
  t.test('betby-store: unchanged snapshot inserts nothing', () => {
    const db = freshDb();
    const s = freshStore();
    s.recordSnapshot(db, 'auge', [chunk()], NOW);
    const r = s.recordSnapshot(db, 'auge', [chunk()], NOW + 300000);
    t.assert(r.inserted === 0 && count(db) === 5, `inserted ${r.inserted} total ${count(db)}`);
  });
  t.test('betby-store: changed odd inserts one row', () => {
    const db = freshDb();
    const s = freshStore();
    s.recordSnapshot(db, 'auge', [chunk()], NOW);
    const r = s.recordSnapshot(db, 'auge', [chunk({ odd: '2.25' })], NOW + 300000);
    t.assert(r.inserted === 1 && count(db) === 6, `inserted ${r.inserted}`);
  });
  t.test('betby-store: events already started are skipped', () => {
    const db = freshDb();
    const r = freshStore().recordSnapshot(db, 'auge', [chunk({ scheduled: PAST })], NOW);
    t.assert(r.inserted === 0 && r.events === 0, JSON.stringify(r));
  });
  t.test('betby-store: restart does not re-store unchanged odds', () => {
    const db = freshDb();
    freshStore().recordSnapshot(db, 'auge', [chunk()], NOW);
    const r = freshStore().recordSnapshot(db, 'auge', [chunk()], NOW + 300000);
    t.assert(r.inserted === 0, `inserted ${r.inserted}`);
  });
  t.test('betby-store: a line auge takes down gets a NULL odd, once; it can come back', () => {
    const db = freshDb();
    const s = freshStore();
    s.recordSnapshot(db, 'auge', [chunk()], NOW);
    const noTotal = chunk();
    delete noTotal.events.e1.markets[18];
    const gone = s.recordSnapshot(db, 'auge', [noTotal], NOW + 300e3);
    const again = s.recordSnapshot(db, 'auge', [noTotal], NOW + 600e3);
    const nulls = db.prepare(`SELECT COUNT(*) n FROM betby_odds WHERE odd IS NULL AND market_id = '18'`).get().n;
    t.assert(gone.inserted === 2 && again.inserted === 0 && nulls === 2, `${gone.inserted} ${again.inserted} ${nulls}`);
    const back = s.recordSnapshot(db, 'auge', [chunk()], NOW + 900e3);
    t.assert(back.inserted === 2, JSON.stringify(back));
  });

  t.test('betby-store: an event split across chunks is judged on its whole market set', () => {
    const db = freshDb();
    const s = freshStore();
    const full = chunk();
    s.recordSnapshot(db, 'auge', [full], NOW);
    const a = chunk(); delete a.events.e1.markets[18];
    const b = chunk(); delete b.events.e1.markets[1];
    const r = s.recordSnapshot(db, 'auge', [a, b], NOW + 300e3);
    t.assert(r.inserted === 0, JSON.stringify(r));
  });

  t.test('betby-store: after a restart a withdrawn line is not marked again', () => {
    const db = freshDb();
    freshStore().recordSnapshot(db, 'auge', [chunk()], NOW);
    const noTotal = chunk();
    delete noTotal.events.e1.markets[18];
    freshStore().recordSnapshot(db, 'auge', [noTotal], NOW + 300e3);
    const r = freshStore().recordSnapshot(db, 'auge', [noTotal], NOW + 600e3);
    t.assert(r.inserted === 0, JSON.stringify(r));
  });

  t.test('betby-store: an event that leaves and returns at the same odd is tracked again', () => {
    const db = freshDb();
    const s = freshStore();
    s.recordSnapshot(db, 'auge', [chunk()], NOW);
    s.recordSnapshot(db, 'auge', [{ events: {} }], NOW + 300e3);
    const back = s.recordSnapshot(db, 'auge', [chunk()], NOW + 600e3);
    const noTotal = chunk();
    delete noTotal.events.e1.markets[18];
    const gone = s.recordSnapshot(db, 'auge', [noTotal], NOW + 900e3);
    t.assert(back.inserted === 0 && gone.inserted === 2, `${back.inserted} ${gone.inserted}`);
  });

  t.test('betby-store: a started event is forgotten (its odds are stored anew if it is rescheduled)', () => {
    const db = freshDb();
    const s = freshStore();
    s.recordSnapshot(db, 'auge', [chunk()], NOW);
    s.recordSnapshot(db, 'auge', [chunk()], FUTURE * 1000 + 1);
    const r = s.recordSnapshot(db, 'auge', [chunk({ scheduled: FUTURE + 7200 })], FUTURE * 1000 + 300e3);
    t.assert(r.inserted === 5, JSON.stringify(r));
  });
};
