'use strict';

/**
 * agent-notify.js — the on-call run's Telegram notice: one plain-text DM per run, only when there were fixes,
 * new proposals, alerts or a failure of the run itself.
 */

const TELEGRAM_MAX = 4096;
const TRUNCATED = '…(ver journal)';
const HTTP_TIMEOUT_MS = 15000;

function formatSummary({ fixes = [], proposals = [], alerts = [], failure = null }) {
  if (!fixes.length && !proposals.length && !alerts.length && !failure) return null;
  const lines = ['Plantão SportsEdge'];
  if (failure) lines.push('', `Falha do plantão: ${failure}`);
  if (alerts.length) lines.push('', 'Alertas:', ...alerts.map((a) => `- ${a}`));
  if (fixes.length) {
    lines.push('', 'Corrigido:', ...fixes.map((f) => `- [${f.area}] ${f.summary} (${f.commit || f.sql || 'dados'})`));
  }
  if (proposals.length) lines.push('', 'Propostas:', ...proposals.map((p) => `- [${p.area}] ${p.summary} → ${p.file}`));
  const text = lines.join('\n');
  return text.length <= TELEGRAM_MAX ? text : text.slice(0, TELEGRAM_MAX - TRUNCATED.length) + TRUNCATED;
}

async function sendTelegram(text, { token, chatId, fetchImpl = fetch }) {
  if (!token || !chatId) return { sent: false, reason: 'sem token/chat' };
  const r = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  return r.ok ? { sent: true } : { sent: false, reason: `HTTP ${r.status}` };
}

module.exports = { formatSummary, sendTelegram };
