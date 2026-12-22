'use strict';
// scripts/backup-db: the daily backup is a gzip that restores to the same database.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const Database = require('better-sqlite3');
const { runBackup } = require('../scripts/backup-db');

module.exports = function (t) {
  t.test('backup-db: a .gz backup restores to the same rows and leaves no temporary file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-db-'));
    try {
      const source = path.join(dir, 'src.db');
      const db = new Database(source);
      db.exec("CREATE TABLE x (v TEXT); INSERT INTO x VALUES ('a'), ('b')");
      db.close();
      const dest = path.join(dir, 'out', 'sportsedge_20261222-0400.db.gz');
      const r = await runBackup({ source, dest, silent: true });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.deepStrictEqual(fs.readdirSync(path.dirname(dest)), [path.basename(dest)]);
      assert.ok(!fs.existsSync(`${source}.backup-tmp`));
      const restored = path.join(dir, 'restored.db');
      fs.writeFileSync(restored, zlib.gunzipSync(fs.readFileSync(dest)));
      const back = new Database(restored, { readonly: true });
      const rows = back.prepare('SELECT v FROM x').all().map((x) => x.v);
      back.close();
      assert.deepStrictEqual(rows, ['a', 'b']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
};
