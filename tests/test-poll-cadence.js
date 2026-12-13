// lib/constants poll cadence: one table for /cron-status and the POLL-STALL check.
const { pollStaleLimitMin } = require('../lib/constants');

module.exports = function (t) {
  t.test('a poller is stale only past twice its idle cycle', () => {
    t.assert(pollStaleLimitMin('football') === 120, `football ${pollStaleLimitMin('football')}`);
    t.assert(pollStaleLimitMin('tennis') === 60, `tennis ${pollStaleLimitMin('tennis')}`);
    t.assert(pollStaleLimitMin('basket') === 60, `basket ${pollStaleLimitMin('basket')}`);
  });
  t.test('short idle cycles still get a 30-min floor', () => {
    t.assert(pollStaleLimitMin('cs') === 30, `cs ${pollStaleLimitMin('cs')}`);
  });
  t.test('lol follows the adaptive idle cap AUTO_MAX_IDLE_MIN', () => {
    t.assert(pollStaleLimitMin('lol', { AUTO_MAX_IDLE_MIN: '24' }) === 48, 'lol default cap');
    t.assert(pollStaleLimitMin('lol', { AUTO_MAX_IDLE_MIN: '40' }) === 80, 'lol custom cap');
  });
  t.test('unknown poller falls back to a 30-min idle cycle', () => {
    t.assert(pollStaleLimitMin('curling') === 60, `curling ${pollStaleLimitMin('curling')}`);
  });
};
