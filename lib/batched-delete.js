'use strict';

const BATCH = 5000;

/**
 * Deletes the rows a SELECT finds, in short transactions; returns how many. A DELETE with the same subqueries holds the
 * write lock while it searches (4.7s a day on betby_odds), and another process gives up after 5s (busy_timeout).
 * `selectSql` returns the rowid first. `table` is a literal of the caller.
 */
function deleteFound(db, table, selectSql, params) {
  const rowids = db.prepare(selectSql).pluck().all(params);
  const del = db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))`);
  let n = 0;
  for (let i = 0; i < rowids.length; i += BATCH) n += del.run(JSON.stringify(rowids.slice(i, i + BATCH))).changes;
  return n;
}

module.exports = { deleteFound, BATCH };
