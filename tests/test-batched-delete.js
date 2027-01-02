'use strict';
const Database = require('better-sqlite3');
const { deleteFound, BATCH } = require('../lib/batched-delete');

module.exports = function (t) {
  t.test('deleteFound: removes only what the SELECT finds, past one batch', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE x (v INTEGER)');
    const ins = db.prepare('INSERT INTO x VALUES (?)');
    db.transaction(() => { for (let v = 0; v < 2 * BATCH + 10; v++) ins.run(v); })();
    const n = deleteFound(db, 'x', 'SELECT rowid FROM x WHERE v >= @from', { from: 4 });
    t.assert(n === 2 * BATCH + 6, `deleted ${n}`);
    t.assert(db.prepare('SELECT group_concat(v) FROM x').pluck().get() === '0,1,2,3', 'the others stay');
    t.assert(deleteFound(db, 'x', 'SELECT rowid FROM x WHERE v > @from', { from: 99 }) === 0, 'nothing found');
    db.close();
  });
};
