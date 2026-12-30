'use strict';

/**
 * tip-veto.js — the human factor, measured: "/veto <motivo> [nota]" in reply to a tip DM records that the
 * admin judges this tip bad, and why. Research only (P2): a veto never blocks, archives or resizes a tip;
 * the tip settles as usual and `npm run eval` compares vetoed tips (per reason) with the rest.
 *
 * Why reason codes: in judgmental forecasting (Fildes & Goodwin, >60k adjustments) only adjustments backed
 * by concrete, specific information helped; small "feel" tweaks hurt. Splitting by reason shows which
 * kinds of veto carry information. 'feeling' is kept on purpose, so it can be measured too.
 *
 * Different from /skip (tip_user_action): /skip = "I did not bet it"; /veto = "I think it is wrong".
 */

const VETO_REASONS = {
  escalacao: 'escalação / stand-in',
  lesao: 'lesão',
  patch: 'patch / meta',
  motivacao: 'motivação / calendário',
  mercado: 'mercado ou odd suspeita',
  feeling: 'sem motivo concreto',
};

const VETO_HELP = 'Responda à DM da tip com `/veto <motivo> [nota]`. Motivos:\n'
  + Object.entries(VETO_REASONS).map(([k, v]) => `• \`${k}\` — ${v}`).join('\n');

const _fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** "/veto lesao titular fora" → { reason: 'lesao', note: 'titular fora' } or { error }. */
function parseVetoCommand(text) {
  const parts = String(text || '').trim().split(/\s+/);
  const reason = _fold(parts[1]).replace(/[^a-z]/g, '');
  if (!VETO_REASONS[reason]) return { error: parts[1] ? `Motivo "${parts[1]}" desconhecido.` : 'Falta o motivo.' };
  const note = parts.slice(2).join(' ').slice(0, 300) || null;
  return { reason, note };
}

const _norm = (s) => _fold(s).replace(/[^a-z0-9]/g, '');
const _sameTeam = (a, b) => !!a && !!b && (a.includes(b) || b.includes(a));

/**
 * Which tip a DM is about. Live-fair alerts carry "#<id>" (tips row); market tips start "📊 *MT",
 * or "📊 *ML" for a 1X2 pick; the rest are found by both team names (either order) within 72 h, the odd in the DM breaking ties between markets.
 * @returns {{ source: 'tip'|'mt', id: number, label: string } | null}
 */
function resolveVetoTarget(db, replyText) {
  const text = String(replyText || '');
  const idM = text.match(/[|·]\s*#(\d+)\b/); // anchored: a stray '#3' in a DM is not a tip id
  if (idM) {
    const t = db.prepare('SELECT id, tip_participant FROM tips WHERE id = ? AND COALESCE(archived, 0) = 0')
      .get(Number(idM[1]));
    if (t) return { source: 'tip', id: t.id, label: t.tip_participant };
  }
  // Telegram hands back reply_to_message.text without the Markdown '*', so match a whole 'A x B' line.
  const teams = text.match(/^\*?(.+?)\s+(?:x|vs)\s+(.+?)\*?\s*$/im);
  if (!teams) return null;
  const [q1, q2] = [_norm(teams[1]), _norm(teams[2])];
  const oddM = text.match(/@\s*≥?\s*(\d+(?:[.,]\d+)?)/);
  const odd = oddM ? parseFloat(oddM[1].replace(',', '.')) : null;
  const isMt = /📊\s*\*?M[TL]\b/.test(text);
  const rows = isMt
    ? db.prepare(`SELECT id, team1 AS a, team2 AS b, odd, label FROM market_tips_shadow
        WHERE COALESCE(archived, 0) = 0 AND created_at >= datetime('now', '-72 hours') ORDER BY id DESC`).all()
    : db.prepare(`SELECT id, participant1 AS a, participant2 AS b, odds AS odd, tip_participant AS label FROM tips
        WHERE COALESCE(archived, 0) = 0 AND sent_at >= datetime('now', '-72 hours') ORDER BY id DESC`).all();
  const match = rows.filter((r) => {
    const a = _norm(r.a), b = _norm(r.b);
    return (_sameTeam(a, q1) && _sameTeam(b, q2)) || (_sameTeam(a, q2) && _sameTeam(b, q1));
  });
  const best = (odd != null && match.find((r) => Math.abs(Number(r.odd) - odd) < 0.005)) || match[0];
  return best ? { source: isMt ? 'mt' : 'tip', id: best.id, label: best.label } : null;
}

/** One veto per tip: a new /veto on the same tip replaces the reason. */
function recordVeto(db, { source, id }, { reason, note }) {
  db.prepare(`INSERT INTO tip_vetoes (source, ref_id, reason, note) VALUES (?, ?, ?, ?)
    ON CONFLICT(source, ref_id) DO UPDATE SET reason = excluded.reason, note = excluded.note, ts = datetime('now')`)
    .run(source, id, reason, note);
}

/** Map "<source>:<id>" → reason, for the eval. */
function loadVetoes(db) {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tip_vetoes'").get();
  if (!has) return new Map();
  return new Map(db.prepare('SELECT source, ref_id, reason FROM tip_vetoes').all()
    .map((v) => [`${v.source}:${v.ref_id}`, v.reason]));
}

/**
 * Vetoed tips per reason vs the tips not vetoed, in the sports where vetoes were cast (perf-eval rows,
 * settled only, without the study tips: the admin never saw those). A veto is right when its tips do worse than the rest: lower ROI and CLV.
 */
function vetoReport(rows, vetoes) {
  const { summarize } = require('./perf-eval');
  const tagged = rows.map((r) => ({ r, reason: vetoes.get(`${r.source}:${r.id}`) || null }));
  const vetoed = tagged.filter((x) => x.reason);
  const sports = new Set(vetoed.map((x) => x.r.sport));
  const byReason = {};
  for (const x of vetoed) (byReason[x.reason] = byReason[x.reason] || []).push(x.r);
  return {
    vetoed: summarize(vetoed.map((x) => x.r)),
    rest: summarize(tagged.filter((x) => !x.reason && !x.r.study && sports.has(x.r.sport)).map((x) => x.r)),
    byReason: Object.fromEntries(Object.entries(byReason).map(([k, v]) => [k, summarize(v)])),
  };
}

module.exports = { VETO_REASONS, VETO_HELP, parseVetoCommand, resolveVetoTarget, recordVeto, loadVetoes, vetoReport };
