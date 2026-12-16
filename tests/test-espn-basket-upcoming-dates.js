'use strict';

// ESPN scoreboards are keyed by US day: after 00:00Z the late US games still live
// on the previous UTC date, so the upcoming scan must include it.
const { upcomingScoreboardDates } = require('../lib/espn-basket');

module.exports = function (t) {
  t.test('upcoming scan includes the previous UTC day (late US tip-offs)', () => {
    // 01:48Z on Dec 16 = 20:48 ET Dec 15; a 04:10Z game is on ESPN's 20261215 board.
    const dates = upcomingScoreboardDates(new Date('2026-12-16T01:48:00Z'), 2);
    t.assert(JSON.stringify(dates) === JSON.stringify(['20261215', '20261216', '20261217', '20261218']),
      JSON.stringify(dates));
  });
};
