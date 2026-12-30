'use strict';

/**
 * shadow-dm.js — mirror shadow tips (research, never bet) to the admins' Telegram, labelled so they
 * cannot be mistaken for a real tip. Off unless SHADOW_TIPS_DM=true. Callers use it only in the shadow
 * branch: it never marks a tip as dispatched nor fires the auto-bet hook. sendRealDM is the real-tip twin
 * for live-fair, labelled REAL.
 */

const { mapScopedLabel } = require('./utils');
const { houseLine } = require('./tip-message-builder');
const { pricedAtAuge } = require('./auge-tip-gate');

const SHADOW_DM_HEADER = '🧪 *SHADOW — não apostar*';

const shadowDmEnabled = (env = process.env) => /^(1|true|yes)$/i.test(String(env.SHADOW_TIPS_DM || ''));

const fmtEv = (ev) => {
  const n = Number(ev);
  return Number.isFinite(n) ? `${n > 0 ? '+' : ''}${n.toFixed(1)}%` : '—';
};

// Rounded up: at the printed odd the tip must still be worth it.
const minOddText = (odd) => (Math.ceil(odd * 100 - 1e-9) / 100).toFixed(2);

const SPORT_TITLE = { football_women: 'FUTEBOL FEMININO', football_svs: 'FUTEBOL (acima da Pinnacle)',
  hockey_svs: 'HÓQUEI (acima da Pinnacle)', hockey_reg_svs: 'HÓQUEI (acima da Pinnacle)',
  handball_svs: 'HANDEBOL (acima da Pinnacle)', volleyball_svs: 'VÔLEI (acima da Pinnacle)',
  basket_svs: 'BASQUETE (acima da Pinnacle)' };

// Women's football keeps its 1X2 picks with the market tips, but a match result is a moneyline tip to the reader.
const RESULT_MARKETS = new Set(['ML', 'draw']);

function playerPropText({ match, tip, stakeUnits }) {
  const start = new Date(match.time).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit',
    minute: '2-digit' });
  return `🏀 *JOGADOR NBA*\n*${match.team2}*\n_${start}_\n\n*Tip*: ${tip.label} @ ${tip.odd}\n`
    + `${houseLine(tip.book)}\n`
    + `Odd mínima: *${tip.minOdd.toFixed(2)}* (abaixo disso, não vale)\n`
    + `EV: ${fmtEv(tip.ev)} | Stake: ${stakeUnits}u\n${tip.note}`;
}

function mtShadowText({ sport, match, tip, stakeUnits, isLive }) {
  if (sport === 'nba_props') return playerPropText({ match, tip, stakeUnits });
  const raw = tip.label || [tip.market, tip.line, tip.side].filter((v) => v != null && v !== '').join(' ');
  const pick = mapScopedLabel(tip.market, raw, match.team1, match.team2);
  const stake = Number.isFinite(Number(stakeUnits)) && stakeUnits != null ? `${+Number(stakeUnits).toFixed(2)}u` : '—';
  const kind = RESULT_MARKETS.has(tip.market) ? 'ML' : 'MT';
  return `📊 *${kind} ${SPORT_TITLE[sport] || String(sport).toUpperCase()}*${isLive ? ' (ao vivo)' : ''}\n`
    + `*${match.team1} x ${match.team2}*${match.league ? `\n_${match.league}_` : ''}\n\n`
    + `*Tip*: ${pick} @ ${tip.odd}${tip.augeMinOdd ? ` (mínima ${minOddText(tip.augeMinOdd)})` : ''}\n`
    + `${houseLine(tip.book || (tip.augeMinOdd || pricedAtAuge(sport) ? 'auge' : null))}\n`
    + `EV: ${fmtEv(tip.ev)} | Stake: ${stake}`;
}

const LIVE_FAIR_LABEL = { lol: 'LoL', cs: 'CS2' };

const PAPER_UNIT_BRL = 10;
const MIN_SAMPLE = 20;
const MARKET_NAME = { ML: 'Vencedor do jogo', MAP1_WINNER: 'Mapa 1', MAP2_WINNER: 'Mapa 2', MAP3_WINNER: 'Mapa 3' };

const brl = (v) => `${v < 0 ? '-' : '+'}R$ ${Math.abs(v).toFixed(2).replace('.', ',')}`;

// OLTP (idx_tips_sport_live_sent_at). Settled shadow tips of one live-fair sport, 1u each at the minimum odd.
function liveFairHistory(db, sport, marketType) {
  const rows = db.prepare(`SELECT market_type, COUNT(*) AS n,
      SUM(CASE WHEN result = 'win' THEN odds - 1 ELSE -1 END) AS units
    FROM tips WHERE sport = ? AND is_live = 1 AND model_label = ? AND result IN ('win', 'loss')
      AND is_shadow = 1 AND archived = 0 GROUP BY market_type`).all(sport, `${sport}-live-fair`);
  const own = rows.find((r) => r.market_type === marketType);
  return { marketType, n: own?.n || 0, units: own?.units || 0,
    totalN: rows.reduce((s, r) => s + r.n, 0), totalUnits: rows.reduce((s, r) => s + r.units, 0) };
}

// Text-only simulation: no book, no link. The balance is what the shadow tips would have made at the minimum odd.
function paperTicketText({ minOdd, stake, history }) {
  const units = parseFloat(stake) || 1;
  const value = units * PAPER_UNIT_BRL;
  const name = MARKET_NAME[history.marketType] || history.marketType;
  const roi = history.n ? Math.round(100 * history.units / history.n) : null;
  const notes = [history.n < MIN_SAMPLE && 'amostra pequena', roi < 0 && '⚠️ no prejuízo até agora'].filter(Boolean);
  const record = history.n ? `${roi > 0 ? '+' : ''}${roi}% em ${history.n} tips` : 'nenhuma tip encerrada';
  return '🧾 *Bilhete simulado*\n'
    + `Odd mínima: *${Number(minOdd).toFixed(2)}* (abaixo disso, não vale)\n`
    + `Stake simulada: ${units}u = R$ ${value.toFixed(2).replace('.', ',')}\n`
    + `Se ganhar: ${brl(value * (minOdd - 1))} | Se perder: ${brl(-value)}\n`
    + `Histórico ${name}: ${record}${notes.length ? ` (${notes.join(', ')})` : ''}\n`
    + `Saldo simulado, todos os mercados: ${brl(history.totalUnits * PAPER_UNIT_BRL)} em ${history.totalN} tips`;
}

// LoL/CS2 live line-move tip (server.js live-fair): bet only at the minimum odd or better.
function liveFairShadowText({ sport, team1, team2, league, marketLabel, pick, minOdd, fairP, stake, tipId,
  history = null }) {
  return `🎮 *${LIVE_FAIR_LABEL[sport] || String(sport).toUpperCase()}* (ao vivo)\n`
    + `*${team1} x ${team2}*${league ? `\n_${league}_` : ''}\n\n`
    + `*Tip*: ${pick} — ${marketLabel} @ ≥${Number(minOdd).toFixed(2)}\n`
    + `${houseLine(null)}\n`
    + `Justa: ${(Number(fairP) * 100).toFixed(1)}% | Stake: ${stake || '—'}${tipId ? ` | #${tipId}` : ''}`
    + (history ? `\n\n${paperTicketText({ minOdd, stake, history })}` : '');
}

// Returns { sent, errors }: one failing admin never stops the others.
async function sendAdminDM({ adminIds, token, text, send, header }) {
  const out = { sent: 0, errors: [] };
  if (!token) { out.errors.push('no Telegram token for this sport'); return out; }
  for (const id of adminIds) {
    try {
      await send(token, id, `${header}\n\n${text}`);
      out.sent++;
    } catch (e) {
      out.errors.push(`${id}: ${e.message}`);
    }
  }
  return out;
}

async function sendShadowDM({ adminIds, token, text, send, env = process.env }) {
  if (!shadowDmEnabled(env)) return { sent: 0, errors: [] };
  return sendAdminDM({ adminIds, token, text, send, header: SHADOW_DM_HEADER });
}

// Real live-fair tips have no other DM path in server.js; still admins only, and not gated by SHADOW_TIPS_DM.
const REAL_DM_HEADER = '🎯 *REAL*';
const sendRealDM = ({ adminIds, token, text, send }) => sendAdminDM({ adminIds, token, text, send,
  header: REAL_DM_HEADER });

module.exports = {
  SHADOW_DM_HEADER, REAL_DM_HEADER, shadowDmEnabled, mtShadowText, liveFairShadowText, liveFairHistory,
  sendShadowDM, sendRealDM,
};
