'use strict';

/**
 * settle-now.js — the dashboard's "Fechar tips" button. The settle routines live in the bot, another process: the
 * server leaves the request in a file beside the DB, the bot picks it up, runs them and stamps the end.
 */

const fs = require('fs');
const path = require('path');
const { pickableSql } = require('./auge-tip-gate');

const EXPIRES_MS = 3 * 60e3; // a run takes ~30 s: past this the bot was down, and the request must not fire at boot

const _file = (db) => path.join(path.dirname(path.resolve(db.name)), 'settle_now.json');

function _read(db) {
  const file = _file(db);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

// Renamed into place, so the other process never reads half a file.
function _write(db, state) {
  const file = _file(db);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
  fs.renameSync(`${file}.tmp`, file);
}

/** The request waiting for the bot (or being served by it), or null. */
function pending(db, nowMs = Date.now()) {
  const state = _read(db);
  return state && !state.finishedAt && nowMs - state.requestedAt < EXPIRES_MS ? state : null;
}

/** Asks for a run; a click during a run joins it. */
function request(db, nowMs = Date.now()) {
  if (!pending(db, nowMs)) _write(db, { requestedAt: nowMs });
}

function finish(db, state, nowMs = Date.now()) {
  _write(db, { ...state, finishedAt: nowMs });
}

/** Whether the last run ended, and the dashboard's tips closed since it was asked for. */
function status(db, nowMs = Date.now()) {
  const state = _read(db);
  if (!state) return { running: false, done: false };
  const since = new Date(state.requestedAt).toISOString().slice(0, 19).replace('T', ' ');
  const closed = { win: 0, loss: 0, void: 0 };
  const rows = db.prepare(`SELECT result FROM market_tips_shadow
      WHERE settled_at >= ? AND COALESCE(archived, 0) = 0 AND ${pickableSql('meta_json')}
    UNION ALL SELECT result FROM tips
      WHERE settled_at >= ? AND COALESCE(archived, 0) = 0 AND ${pickableSql('tip_context_json')}`).all(since, since);
  for (const { result } of rows) closed[result === 'push' ? 'void' : result]++;
  return { running: !!pending(db, nowMs), done: !!state.finishedAt, closed };
}

module.exports = { request, pending, finish, status };
