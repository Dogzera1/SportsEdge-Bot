// Persistence off before require: never read or write data/feed_heartbeat.json from tests.
process.env.FEED_HEARTBEAT_PERSIST = '0';
const fh = require('../lib/feed-heartbeat');

function staleAfter(source, sport, minutesAgo, env = {}, startedMs = 0) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const realNow = Date.now;
  try {
    fh._resetForTests(startedMs);
    Date.now = () => realNow() - minutesAgo * 60_000;
    fh.markFeedSuccess(source, sport, 1);
    fh.markFeedSuccess(source, sport, 1);
    Date.now = realNow;
    return fh.checkFeedHealth().some(a => a.source === source && a.sport === sport && a.status === 'stale');
  } finally {
    Date.now = realNow;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fh._resetForTests();
  }
}

module.exports = function (t) {
  t.test('pinnacle|lol idle 10-min poll is not stale at 20 min', () => {
    t.assert(!staleAfter('pinnacle', 'lol', 20), 'pinnacle|lol flagged stale inside its 10-min idle cadence');
  });
  t.test('pinnacle|lol is stale past 3x its 10-min cadence', () => {
    t.assert(staleAfter('pinnacle', 'lol', 31), 'pinnacle|lol not flagged after 31 min');
  });
  t.test('time with the process off does not make a feed stale', () => {
    t.assert(!staleAfter('pinnacle', 'cs', 600, {}, Date.now() - 60_000), 'started 1 min ago');
    t.assert(staleAfter('pinnacle', 'cs', 600, {}, Date.now() - 20 * 60_000), 'silent for 20 min since the start');
  });
  t.test('pinnacle|mma is ignored while MMA pre-match ML is off', () => {
    t.assert(!staleAfter('pinnacle', 'mma', 900, { MMA_ML_PREMATCH_ENABLED: '' }), 'mma flagged with its poll off');
  });
  t.test('pinnacle|mma is checked again when MMA pre-match ML is on', () => {
    t.assert(staleAfter('pinnacle', 'mma', 900, { MMA_ML_PREMATCH_ENABLED: 'true' }), 'mma not flagged with poll on');
  });
};
