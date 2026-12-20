'use strict';

/**
 * shadow-dm.js — mirror shadow tips (research, never bet) to the admins' Telegram, labelled so they
 * cannot be mistaken for a real tip. Off unless SHADOW_TIPS_DM=true. Callers use it only in the shadow
 * branch: it never marks a tip as dispatched nor fires the auto-bet hook. sendRealDM is the real-tip twin
 * for live-fair, labelled REAL.
 */

const { mapScopedLabel } = require('./utils');

const SHADOW_DM_HEADER = '🧪 *SHADOW — não apostar*';

const shadowDmEnabled = (env = process.env) => /^(1|true|yes)$/i.test(String(env.SHADOW_TIPS_DM || ''));

const fmtEv = (ev) => {
  const n = Number(ev);
  return Number.isFinite(n) ? `${n > 0 ? '+' : ''}${n.toFixed(1)}%` : '—';
};

function mtShadowText({ sport, match, tip, stakeUnits, isLive }) {
  const raw = tip.label || [tip.market, tip.line, tip.side].filter((v) => v != null && v !== '').join(' ');
  const pick = mapScopedLabel(tip.market, raw, match.team1, match.team2);
  const stake = Number.isFinite(Number(stakeUnits)) && stakeUnits != null ? `${+Number(stakeUnits).toFixed(2)}u` : '—';
  return `📊 *MT ${String(sport).toUpperCase()}*${isLive ? ' (ao vivo)' : ''}\n`
    + `*${match.team1} x ${match.team2}*${match.league ? `\n_${match.league}_` : ''}\n\n`
    + `*Tip*: ${pick} @ ${tip.odd}\nEV: ${fmtEv(tip.ev)} | Stake: ${stake}`;
}

const LIVE_FAIR_LABEL = { lol: 'LoL', cs: 'CS2' };

// LoL/CS2 live line-move tip (server.js live-fair): bet only at the minimum odd or better.
function liveFairShadowText({ sport, team1, team2, league, marketLabel, pick, minOdd, fairP, stake, tipId }) {
  return `🎮 *${LIVE_FAIR_LABEL[sport] || String(sport).toUpperCase()}* (ao vivo)\n`
    + `*${team1} x ${team2}*${league ? `\n_${league}_` : ''}\n\n`
    + `*Tip*: ${pick} — ${marketLabel} @ ≥${Number(minOdd).toFixed(2)}\n`
    + `Justa: ${(Number(fairP) * 100).toFixed(1)}% | Stake: ${stake || '—'}${tipId ? ` | #${tipId}` : ''}`;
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
  SHADOW_DM_HEADER, REAL_DM_HEADER, shadowDmEnabled, mtShadowText, liveFairShadowText, sendShadowDM, sendRealDM,
};
