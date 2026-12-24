'use strict';
// Between maps OpenDota keeps returning the finished game while Pinnacle already prices the next one.
const assert = require('assert');
const Database = require('better-sqlite3');
const { isGameOnMap } = require('../lib/dota-map-model');

function dbWith(rows) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE dota_live_snapshots (od_match_id TEXT, map_period INTEGER, game_time INTEGER)');
  const ins = db.prepare('INSERT INTO dota_live_snapshots VALUES (?, ?, ?)');
  for (const r of rows) ins.run(...r);
  return db;
}

module.exports = function (t) {
  t.test('isGameOnMap: rejects the finished map 1 game against the map 2 line (tip #286)', () => {
    const db = dbWith([['9165597824', 1, 2956], ['9165597824', 1, 3038]]);
    assert.strictEqual(isGameOnMap(db, 9165597824, 2), false);
  });

  t.test('isGameOnMap: accepts a game seen running on the priced map', () => {
    const db = dbWith([['9165797547', 2, 40], ['9165797547', 2, 100]]);
    assert.strictEqual(isGameOnMap(db, 9165797547, 2), true);
  });

  t.test('isGameOnMap: rejects a single snapshot, which may be a finished game first seen between maps', () => {
    const db = dbWith([['9165597824', 2, 3038]]);
    assert.strictEqual(isGameOnMap(db, 9165597824, 2), false);
  });

  t.test('isGameOnMap: rejects a game never recorded, or without an id', () => {
    const db = dbWith([]);
    assert.strictEqual(isGameOnMap(db, 9165597824, 1), false);
    assert.strictEqual(isGameOnMap(db, null, 1), false);
  });
};
