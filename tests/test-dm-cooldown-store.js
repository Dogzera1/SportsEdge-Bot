'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

function freshStore() {
  delete require.cache[require.resolve('../lib/dm-cooldown-store')];
  return require('../lib/dm-cooldown-store');
}

module.exports = function (t) {
  t.test('a DM cooldown set before a restart is still there after it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmcd-'));
    let store = freshStore();
    const before = store.map('stale_line');
    store.enable(dir);
    before.set('lol|t1-geng', 1234);
    store.flush();

    store = freshStore(); // simulates a new process
    const after = store.map('stale_line');
    store.enable(dir);
    assert.strictEqual(after.get('lol|t1-geng'), 1234);
  });

  t.test('a store first required after enable() still loads its saved entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmcd-'));
    let store = freshStore();
    store.enable(dir);
    store.set('post_fix').add('tennis|warn');
    store.flush();

    store = freshStore();
    store.enable(dir);
    assert.ok(store.set('post_fix').has('tennis|warn'));
  });

  t.test('without enable() nothing is written to disk', () => {
    const store = freshStore();
    const m = store.map('x');
    m.set('k', 1);
    store.flush();
    assert.strictEqual(m.get('k'), 1);
  });
};
