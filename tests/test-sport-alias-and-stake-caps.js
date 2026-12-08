'use strict';

// cs/cs2 + tt/tabletennis nos tetos (EV MT, pModel, correlação) e teto de stake MT
// aplicado DEPOIS dos multiplicadores + backstop do server alinhado ao bot (4u).

const { canonicalSportKey, getMaxStakeUnits } = require('../lib/utils');
const { getEvMaxCap } = require('../lib/mt-tier-classifier');
const { finalizeMtStake } = require('../lib/market-tip-processor');

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) { prev[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally {
    for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  }
}

module.exports = function (t) {
  t.test('canonicalSportKey: cs→cs2, tt→tabletennis, resto intacto', () => {
    t.assert(canonicalSportKey('cs') === 'cs2', 'cs');
    t.assert(canonicalSportKey('CS2') === 'cs2', 'CS2');
    t.assert(canonicalSportKey('tt') === 'tabletennis', 'tt');
    t.assert(canonicalSportKey('tennis') === 'tennis', 'tennis');
  });

  t.test("getEvMaxCap('cs') usa o default de cs2 (20), não o fallback 30", () => {
    withEnv({ CS_MT_EV_MAX: null, CS_MT_EV_MAX_DISABLED: null }, () => {
      t.assert(getEvMaxCap('cs') === 20, `got ${getEvMaxCap('cs')}`);
    });
  });

  t.test('teto MT vale depois de trust×market×tier (2u, não 9.6u)', () => {
    withEnv({ MARKET_TIP_MAX_STAKE_UNITS: null }, () => {
      const composed = 2 * 1.2 * 2.0 * 2.0; // Kelly cap × trust × market mult × tier
      const r = finalizeMtStake(composed);
      t.assert(r.capped === true && r.units === 2, `got ${JSON.stringify(r)}`);
    });
  });

  t.test('backstop do server usa MAX_STAKE_UNITS com default 4u (era 15u)', () => {
    withEnv({ MAX_STAKE_UNITS: null }, () => {
      t.assert(getMaxStakeUnits() === 4, `got ${getMaxStakeUnits()}`);
    });
    withEnv({ MAX_STAKE_UNITS: '3' }, () => {
      t.assert(getMaxStakeUnits() === 3, `env override got ${getMaxStakeUnits()}`);
    });
  });
};
