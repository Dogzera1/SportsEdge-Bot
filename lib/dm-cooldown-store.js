'use strict';
// Maps and sets that survive a restart. Before this, every detector kept its
// "already alerted" state in a plain Map, so each restart re-sent the same DMs
// (stale-line, super-odd, book-bug, news, MT-ready, pre-match, post-fix), and
// shadow flips (bankroll guardian, CLV auto-shadow, /pause-sport) were dropped.
//
// Each map behaves like a normal Map/Set. Persistence stays off until the bot
// calls enable(dir) at boot, so tests and scripts never touch the disk.

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'dm_cooldowns.json';
const _registry = new Map(); // name → PersistentMap | PersistentSet
let _file = null;
let _saved = {}; // file contents, kept so stores registered after enable() still load
let _flushScheduled = false;

function _snapshot() {
  const out = { ..._saved }; // keep names whose module has not been required yet
  for (const [name, store] of _registry) {
    out[name] = store instanceof Map ? [...store.entries()] : [...store.values()];
  }
  return out;
}

function flush() {
  _flushScheduled = false;
  if (!_file) return;
  const tmp = `${_file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(_snapshot()));
  fs.renameSync(tmp, _file);
}

function _scheduleFlush() {
  if (!_file || _flushScheduled) return;
  _flushScheduled = true;
  setImmediate(flush);
}

class PersistentMap extends Map {
  set(k, v) { super.set(k, v); _scheduleFlush(); return this; }
  delete(k) { const r = super.delete(k); if (r) _scheduleFlush(); return r; }
  clear() { super.clear(); _scheduleFlush(); }
}

class PersistentSet extends Set {
  add(v) { super.add(v); _scheduleFlush(); return this; }
  delete(v) { const r = super.delete(v); if (r) _scheduleFlush(); return r; }
  clear() { super.clear(); _scheduleFlush(); }
}

function _load(name, store) {
  const rows = Array.isArray(_saved[name]) ? _saved[name] : [];
  for (const row of rows) {
    if (store instanceof Map) { if (Array.isArray(row)) Map.prototype.set.call(store, row[0], row[1]); }
    else Set.prototype.add.call(store, row);
  }
  return rows.length;
}

function _get(name, Ctor) {
  if (_registry.has(name)) return _registry.get(name);
  const store = new Ctor();
  _registry.set(name, store);
  if (_file) _load(name, store);
  return store;
}

const map = (name) => _get(name, PersistentMap);
const set = (name) => _get(name, PersistentSet);

// Loads saved entries into every store (now and registered later) and turns on writes.
function enable(dir) {
  _file = path.join(dir, FILE_NAME);
  _saved = {};
  if (fs.existsSync(_file)) {
    try { _saved = JSON.parse(fs.readFileSync(_file, 'utf8')) || {}; }
    catch (_) { _saved = {}; } // corrupt file = start empty; it is rewritten on the next change
  }
  let loaded = 0;
  for (const [name, store] of _registry) loaded += _load(name, store);
  return { file: _file, loaded };
}

module.exports = { map, set, enable, flush };
