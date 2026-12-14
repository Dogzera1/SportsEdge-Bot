const { outageLogLevel } = require('../lib/pinnacle');

module.exports = function (t) {
  t.test('pinnacle maintenance outage logs as WARN', () => {
    const e = new Error('pinnacle_maintenance_503');
    e.code = 'PINNACLE_MAINTENANCE';
    t.assert(outageLogLevel(e) === 'WARN', `got ${outageLogLevel(e)}`);
  });

  t.test('pinnacle network outage logs as WARN', () => {
    const e = new Error('pinnacle_network_error');
    e.code = 'PINNACLE_NETWORK';
    t.assert(outageLogLevel(e) === 'WARN', `got ${outageLogLevel(e)}`);
  });

  t.test('unexpected pinnacle failure still logs as ERROR', () => {
    t.assert(outageLogLevel(new Error('Unexpected token < in JSON')) === 'ERROR', 'plain error not ERROR');
  });
};
