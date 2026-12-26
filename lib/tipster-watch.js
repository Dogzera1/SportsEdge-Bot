'use strict';
/**
 * tipster-watch.js — warns the admins when the AZULAO channel posts a tip inside the paper rule (lib/tipster-sim).
 * Information only: it does not queue, prepare or place a bet.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { log } = require('./utils');
const { CHANNEL, fetchPage } = require('./tipster-channel');
const { RULE, candidateTips, withCaptionSport, followsRule, augeRequest } = require('./tipster-sim');

const WATCH_FILE = path.join(os.homedir(), 'sportsedge-backups', 'tipster-azulao', 'watch.json');
// Past this age the odd in the picture says little about what is on offer.
const MAX_ALERT_AGE_MS = 15 * 60e3;
const AUGE_STALE_MS = 15 * 60e3;
const FAILS_BEFORE_DM = 10;
// Flat-stake result of the 2026-12-21 study by sport and moment (tips posted 06:00-11:59).
const HISTORY = { 'cs pre': [29, 84], 'cs live': [13, 68], 'football pre': [51, 46], 'football live': [14, 3] };
const SPORT_NAME = { cs: 'CS', football: 'Futebol' };

let consecutiveFails = 0;

function readState(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { slips: {}, done: {} };
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
  fs.renameSync(`${file}.tmp`, file);
}

function augeNow(slip, nowMs) {
  const request = augeRequest(slip);
  if (!request) return { reason: slip.live ? 'o bot nao registra odds ao vivo' : 'mercado que o bot nao registra' };
  const Database = require('better-sqlite3');
  const db = new Database(path.resolve(__dirname, '..', process.env.DB_PATH || 'sportsedge.db'), { readonly: true });
  try {
    const q = require('./auge-quote').augeQuote(db, request, nowMs);
    if (!q.odd) return { reason: 'jogo ou mercado nao encontrado' };
    return nowMs - Date.parse(q.seenAt) <= AUGE_STALE_MS ? { odd: q.odd } : { reason: 'preco registrado esta velho' };
  } finally { db.close(); }
}

function formatAlert(tip, slip, auge) {
  const [roi, n] = HISTORY[`${slip.sport} ${slip.live ? 'live' : 'pre'}`];
  const gap = auge.odd && 100 * (auge.odd / slip.odd - 1);
  const match = slip.team1 && slip.team2 ? `${slip.team1} x ${slip.team2}` : `${slip.legs} selecoes`;
  const moment = slip.live ? '🔴 AO VIVO (a odd muda rápido)' : 'pré-jogo';
  return [
    '📣 AZULÃO: tip dentro da regra',
    `${SPORT_NAME[slip.sport]}, ${moment}, postada às ${tip.date.slice(11, 16)}`,
    '', match, `➡️ ${slip.selection}`, '',
    ...(tip.result === 'review' ? ['⚠️ O post tem mais de uma aposta: confira no link.'] : []),
    `Stake dele: ${tip.stake}u`,
    `Odd dele: ${slip.odd.toFixed(2)}`,
    auge.odd ? `Auge: ${auge.odd.toFixed(2)} (${gap >= 0 ? '+' : ''}${gap.toFixed(1)}%)` : `Auge: sem odd (${auge.reason})`,
    '', n < 20 ? `Histórico: só ${n} tips deste tipo, não diz nada.`
      : `Histórico: +${roi}% em ${n} tips. Ainda não confirmado, pode ser sorte.`,
    `https://t.me/${CHANNEL}/${tip.id}`,
  ].join('\n');
}

const inWindow = (now) => now.getHours() >= RULE.fromHour
  && (now.getHours() < RULE.toHour || (now.getHours() === RULE.toHour && now.getMinutes() < 15));

async function tick(deps = {}) {
  const now = deps.now || new Date();
  if (!inWindow(now)) return;
  const file = deps.file || WATCH_FILE;
  const notify = deps.notify || ((text) => require('./auto-bet').notifyAdmins(text, { sport: 'cs' }));
  const readSlip = deps.readSlip || require('./tipster-slip').readSlip;
  const quote = deps.quote || augeNow;
  let messages;
  try {
    messages = await (deps.fetchPage || fetchPage)();
    consecutiveFails = 0;
  } catch (e) {
    log('WARN', 'TIPSTER', `canal nao lido: ${e.message}`);
    if (++consecutiveFails === FAILS_BEFORE_DM) {
      await notify(`⚠️ Aviso do AZULÃO parado: não consigo ler o canal há ${FAILS_BEFORE_DM} minutos (${e.message})`);
    }
    throw e;
  }
  const state = readState(file);
  const fresh = candidateTips(messages).filter((t) => !state.done[t.id] && t.result !== 'win' && t.result !== 'loss'
    && t.result !== 'void' && now - t.postedMs <= MAX_ALERT_AGE_MS);
  for (const tip of fresh) {
    if (!state.slips[tip.id]) {
      const r = await readSlip(tip.photo);
      if (r.error) {
        log('ERROR', 'TIPSTER', `tip #${tip.id} nao lida: ${r.error}`);
        const tries = state.tries = { ...state.tries, [tip.id]: (state.tries?.[tip.id] || 0) + 1 };
        // Two tries, then the admins get the link instead of silence.
        if (tries[tip.id] >= 2) {
          await notify(`📣 AZULÃO postou uma tip que não consegui ler: https://t.me/${CHANNEL}/${tip.id}`);
          state.done[tip.id] = 'unread';
        }
        writeState(file, state);
        continue;
      }
      state.slips[tip.id] = r.slip;
      writeState(file, state);
    }
    const slip = withCaptionSport(state.slips[tip.id], tip);
    const alert = slip.isSlip && followsRule(slip);
    // Marked done only after the DM went out, so a failed DM is tried again next minute.
    if (alert) await notify(formatAlert(tip, slip, quote(slip, now.getTime())));
    state.done[tip.id] = alert ? 'alerted' : 'outside_rule';
    writeState(file, state);
  }
}

module.exports = { tick, formatAlert, WATCH_FILE };
