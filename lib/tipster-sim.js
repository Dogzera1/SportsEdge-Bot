'use strict';
/**
 * tipster-sim.js — paper trading of a Telegram tipster under a fixed rule. Pure logic: it never places a bet.
 *
 * The rule comes from the 2026-12-21 study of 1,349 tips (CS + football posted 06:00-11:59, no bingo). It was chosen
 * on those tips, so only messages after RULE.sinceId count as evidence.
 */
const RULE = { sinceId: 20681, fromHour: 6, toHour: 12, sports: ['cs', 'football'], bingoOdd: 3 };
// The tipster marks his wins but often leaves a loss unmarked: 42 of 48 unmarked tips we could check had lost.
const SILENT_IS_LOSS_MS = 48 * 3600e3;

const WIN = /[✅✔☑]/u;
const LOSS = /❌|⛔|🚫|💔/u;
const VOID = /♻|🔄|↩/u;
// In 380 captions with 🟠 (2026-11-23 to 12-18) every single bet was CS; the other 17 were mixed multiples.
const CS_CAPTION = /🟠/u;
const STAKE = /(\d+(?:[.,]\d+)?)\s*(?:u\b|unidade)/i;

const messageText = (m) => (Array.isArray(m.text) ? m.text.map((p) => (typeof p === 'string' ? p : p.text)).join('')
  : m.text || '');

function readMark(text) {
  if (VOID.test(text)) return 'void';
  const win = WIN.test(text);
  const loss = LOSS.test(text);
  if (win && loss) return 'mixed';
  return win ? 'win' : loss ? 'loss' : null;
}

/** Tips the rule can cover, before the image is read (sport and odd are only known from the image). */
function candidateTips(messages, { sinceId = RULE.sinceId } = {}) {
  const replies = new Map();
  for (const m of messages) {
    if (!m.reply_to_message_id) continue;
    replies.set(m.reply_to_message_id, [...(replies.get(m.reply_to_message_id) || []), messageText(m)]);
  }
  const lastMs = Math.max(...messages.map((m) => Number(m.date_unixtime) * 1000));
  const out = [];
  for (const m of messages) {
    if (m.id < sinceId || !m.photo) continue;
    const text = messageText(m);
    const stake = text.match(STAKE);
    const hour = Number(m.date.slice(11, 13));
    if (!stake || /bingo/i.test(text) || hour < RULE.fromHour || hour >= RULE.toHour) continue;
    const postedMs = Number(m.date_unixtime) * 1000;
    const mark = readMark(text) || readMark((replies.get(m.id) || []).join(' '));
    // "1 unidade cada" covers several bets in one picture: one mark cannot settle them.
    const needsReview = /\bcada\b/i.test(text) || mark === 'mixed' || m.photos > 1;
    const result = needsReview ? 'review' : mark || (lastMs - postedMs >= SILENT_IS_LOSS_MS ? 'loss' : 'pending');
    out.push({ id: m.id, date: m.date, postedMs, photo: m.photo, stake: Number(stake[1].replace(',', '.')), result,
      silent: !mark, csCaption: CS_CAPTION.test(text) });
  }
  return out;
}

/** Some books' slips show no sport icon and are read as "other": his caption then tells a single CS bet. */
const withCaptionSport = (slip, tip) => (slip?.sport === 'other' && slip.legs === 1 && tip.csCaption
  ? { ...slip, sport: 'cs' } : slip);

const followsRule = (slip) => RULE.sports.includes(slip.sport) && slip.odd > 1
  && !(slip.legs > 1 && slip.odd >= RULE.bingoOdd);

/** Slip read from the image → request for lib/auge-quote, or null when auge's log cannot price it. */
function augeRequest(slip) {
  if (slip.legs !== 1 || slip.live || !slip.team1 || !slip.team2) return null;
  const base = { sport: slip.sport, team1: slip.team1, team2: slip.team2, side: slip.side };
  const football = slip.sport === 'football';
  if (slip.market === 'winner') {
    const id = football ? { t1: '1X2_H', t2: '1X2_A', draw: '1X2_D' }[slip.side] : 'ML';
    return { ...base, marketId: id };
  }
  if (slip.market === 'map_winner' && slip.map) return { ...base, marketId: `MAP${slip.map}_WINNER` };
  if (slip.line == null) return null;
  // auge-quote takes the football handicap as the home line for both sides.
  if (slip.market === 'handicap') {
    return { ...base, marketId: 'handicap', line: football && slip.side === 't2' ? 0 - slip.line : slip.line };
  }
  if (slip.market === 'total') return { ...base, marketId: football ? 'totals' : 'total', line: slip.line };
  return null;
}

const profitUnits = (result, stake, odd) => (result === 'win' ? stake * (odd - 1) : result === 'loss' ? -stake : 0);

function summarize(bets, oddOf) {
  const settled = bets.filter((b) => (b.result === 'win' || b.result === 'loss') && oddOf(b) > 1);
  const staked = settled.reduce((s, b) => s + b.stake, 0);
  const profit = settled.reduce((s, b) => s + profitUnits(b.result, b.stake, oddOf(b)), 0);
  return { n: settled.length, wins: settled.filter((b) => b.result === 'win').length, staked, profit,
    roi: staked ? profit / staked : null };
}

module.exports = { RULE, candidateTips, withCaptionSport, followsRule, augeRequest, profitUnits, summarize, readMark };
