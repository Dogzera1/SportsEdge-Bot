'use strict';
// lib/tipster-sim: which tips the paper rule covers and how they are settled.
const { candidateTips, followsRule, augeRequest, summarize } = require('../lib/tipster-sim');

const DAY = 86400;
const T0 = 1800000000;
const tip = (id, text, o = {}) => ({ id, photo: 'p.jpg', text, date: `2026-12-22T${o.hour || '09'}:10:00`,
  date_unixtime: String(T0), ...o.extra });
const later = (days) => ({ id: 99999, text: 'fim', date: '2026-12-30T12:00:00',
  date_unixtime: String(T0 + days * DAY) });
const results = (msgs) => candidateTips(msgs).map((x) => x.result).join(',');

module.exports = function (t) {
  t.test('tipster-sim: only 06:00-11:59 tips after the studied export, never a bingo', () => {
    const ids = candidateTips([tip(20680, '1 unidade'), tip(20690, '1 unidade'), tip(20691, '1u', { hour: '05' }),
      tip(20692, '1u', { hour: '12' }), tip(20693, '0.25u BINGO DO DIA'), tip(20694, 'que jogo'), later(1)])
      .map((x) => x.id);
    t.assert(ids.join() === '20690', ids.join());
  });

  t.test('tipster-sim: an unmarked tip is open for 48h of channel history, then a loss', () => {
    t.assert(results([tip(20690, '1 unidade'), later(1)]) === 'pending', 'day 1');
    t.assert(results([tip(20690, '1 unidade'), later(3)]) === 'loss', 'day 3');
  });

  t.test('tipster-sim: marks come from the tip or from a reply to it', () => {
    const reply = { id: 20695, text: 'DADO ✔️', reply_to_message_id: 20690, date: '2026-12-22T12:00:00',
      date_unixtime: String(T0 + 9000) };
    t.assert(results([tip(20690, '1 unidade'), reply, later(3)]) === 'win', 'reply');
    t.assert(results([tip(20690, '1 unidade 🚫'), later(3)]) === 'loss', 'red');
    t.assert(results([tip(20690, '1 unidade 🔄'), later(3)]) === 'void', 'void');
  });

  t.test('tipster-sim: one picture with several bets is left for manual review', () => {
    t.assert(results([tip(20690, '1 unidade cada ✅✅'), tip(20691, '1u ✅❌'), later(3)]) === 'review,review', 'review');
  });

  t.test('tipster-sim: a double is kept, a long multiple and other sports are not', () => {
    t.assert(followsRule({ sport: 'cs', odd: 1.8, legs: 2 }), 'double');
    t.assert(!followsRule({ sport: 'cs', odd: 6, legs: 4 }), 'multiple');
    t.assert(!followsRule({ sport: 'basket', odd: 1.8, legs: 1 }), 'basket');
  });

  t.test('tipster-sim: the football away handicap is asked as the home line', () => {
    const q = augeRequest({ sport: 'football', legs: 1, live: false, team1: 'A', team2: 'B', market: 'handicap',
      side: 't2', line: -1.5 });
    t.assert(q.line === 1.5 && q.side === 't2', JSON.stringify(q));
  });

  t.test('tipster-sim: balance uses his stake and ignores open and void tips', () => {
    const s = summarize([{ result: 'win', stake: 2, odd: 1.5 }, { result: 'loss', stake: 0.5, odd: 2 },
      { result: 'pending', stake: 1, odd: 2 }, { result: 'void', stake: 1, odd: 2 }], (b) => b.odd);
    t.assert(s.n === 2 && Math.abs(s.profit - 0.5) < 1e-9 && Math.abs(s.staked - 2.5) < 1e-9, JSON.stringify(s));
  });
};
