'use strict';
/**
 * lab-collect.js — the "Coletar dados" buttons of the /edge labs. Each lab runs its steps one after the other: a
 * script sync (lib/data-syncs) or one of the server's own result routes. Display-only, no money path.
 */
const { spawn } = require('child_process');
const path = require('path');
const { DATA_SYNCS } = require('./data-syncs');
const { lastSyncMs, lastSyncError, startSync } = require('./due-sync');

const HOUR_MS = 3600e3;
const ROUTE_TIMEOUT_MS = 5 * 60e3;

// minHours: a newer success is kept instead of downloading again (Oracle's Elixir has a Google Drive quota,
// the hero matchups cost one OpenDota call per hero).
const LAB_STEPS = {
  lol: [
    { label: 'Resultados (lolesports)', route: '/sync-esports-free-results?days=7&games=lol' },
    { label: 'Histórico (PandaScore)', sync: 'history_lol', minHours: 1 },
    { label: 'Jogadores e campeões (Oracle\'s Elixir)', sync: 'oracleselixir', minHours: 6 },
  ],
  dota: [
    { label: 'Resultados (OpenDota)', route: '/sync-esports-free-results?days=7&games=dota2' },
    { label: 'Histórico (PandaScore)', sync: 'history_dota2', minHours: 1 },
    { label: 'Heróis', sync: 'dota_heroes', minHours: 6 },
    { label: 'Jogadores', sync: 'dota_pro_players', minHours: 6 },
    { label: 'Confrontos entre heróis', sync: 'dota_matchups', minHours: 24 },
  ],
  cs: [
    { label: 'Resultados (PandaScore)', route: '/sync-pandascore-results?days=7&games=csgo' },
  ],
  val: [
    { label: 'Resultados (VLR)', route: '/sync-esports-free-results?days=7&games=valorant' },
    { label: 'Histórico (PandaScore)', sync: 'history_valorant', minHours: 1 },
  ],
  tennis: [
    { label: 'Resultados ATP e WTA (ESPN)', route: '/sync-tennis-espn-range?days=14' },
  ],
};

/** Reads a result route's answer. Throws when the source failed, even inside an ok:true answer. */
function readRouteResult(d) {
  if (!d || !d.ok) throw new Error((d && d.error) || 'sem resposta');
  if (d.throttled) return { state: 'skipped', note: 'coletado há poucos minutos' };
  const perGame = Object.values(d.results || {});
  const failed = perGame.find(r => r.error);
  if (failed) throw new Error(failed.error);
  const n = d.results ? perGame.reduce((s, r) => s + (r.upserted ?? r.inserted), 0) : d.upserted;
  return { state: 'ok', note: `${n} partidas` };
}

function runSyncStep(db, step) {
  const last = lastSyncMs(db, step.sync);
  const ageMs = last == null ? Infinity : Date.now() - last;
  if (ageMs < step.minHours * HOUR_MS) {
    return { state: 'skipped', note: `já atualizado há ${Math.max(1, Math.round(ageMs / 60e3))} min` };
  }
  const child = startSync(db, DATA_SYNCS[step.sync]);
  if (!child) return { state: 'skipped', note: 'já está rodando' };
  return new Promise((resolve, reject) => {
    const finish = () => {
      const error = lastSyncError(step.sync);
      if (error) reject(new Error(error));
      else resolve({ state: 'ok', note: 'atualizado' });
    };
    child.on('error', finish);
    child.on('close', finish);
  });
}

/** callRoute(path) → the parsed JSON answer of one of the server's own routes. */
function createLabCollector({ db, callRoute, steps = LAB_STEPS }) {
  const runs = new Map();

  async function runAll(lab, run) {
    for (const [i, step] of steps[lab].entries()) {
      const view = run.steps[i];
      view.state = 'running';
      try {
        Object.assign(view, step.route ? readRouteResult(await callRoute(step.route)) : await runSyncStep(db, step));
      } catch (e) {
        const note = /quota exceeded/i.test(e.message) ? 'cota do Google Drive esgotada, tente mais tarde'
          : e.message.slice(-160); // a script's error is at the end of its output
        Object.assign(view, { state: 'failed', note });
      }
    }
    run.running = false;
    run.finishedAt = new Date().toISOString();
  }

  return {
    /** The lab's current or last run since the server started; null when none or unknown. */
    status: (lab) => runs.get(lab) || null,
    /** Starts the lab's steps, or returns the run already going. Null for an unknown lab. */
    start(lab) {
      if (!Object.hasOwn(steps, lab)) return null;
      if (runs.get(lab)?.running) return runs.get(lab);
      const run = { running: true, finishedAt: null,
        steps: steps[lab].map(s => ({ label: s.label, state: 'waiting', note: '' })) };
      runs.set(lab, run);
      runAll(lab, run);
      return run;
    },
  };
}

/** GET on this same server, with the admin key when there is one. */
function localRouteCaller(port, adminKey) {
  return async (route) => {
    const r = await fetch(`http://127.0.0.1:${port}${route}`, {
      headers: adminKey ? { 'x-admin-key': adminKey } : {}, signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    });
    return r.json();
  };
}

let _hltvWindow = null;

/**
 * Opens a Claude Code window that runs the cs-hltv-collect skill in the user's Chrome. A visible window, not a
 * headless run: HLTV may show a captcha, and the skill stops there for the user. False when one is still open.
 */
function openHltvCollection() {
  if (_hltvWindow) return false;
  _hltvWindow = spawn('start "CS Lab - coleta HLTV" /wait claude --chrome "/cs-hltv-collect"',
    { cwd: path.join(__dirname, '..'), shell: true, windowsHide: true, stdio: 'ignore' });
  _hltvWindow.on('close', () => { _hltvWindow = null; });
  return true;
}

module.exports = { LAB_STEPS, createLabCollector, localRouteCaller, openHltvCollection, readRouteResult };
