'use strict';

// Regra única de stake mínima (ML + MT): stake final abaixo de MIN_STAKE_UNITS não
// sobe pro piso — a tip real vira shadow (stake_below_min).

const { MIN_STAKE_UNITS, isBelowMinStake, snapBelowMinStake } = require('../lib/utils');
const { finalizeMtStake } = require('../lib/market-tip-processor');

module.exports = function (t) {
  t.test('isBelowMinStake: 0.49 abaixo, 0.5 e 0 fora', () => {
    t.assert(MIN_STAKE_UNITS === 0.5, `MIN_STAKE_UNITS=${MIN_STAKE_UNITS}`);
    t.assert(isBelowMinStake(0.49) === true, '0.49 deveria estar abaixo');
    t.assert(isBelowMinStake(0.5) === false, '0.5 é apostável');
    t.assert(isBelowMinStake(0) === false, '0 = sem stake, não é below-min');
  });

  t.test('snapBelowMinStake nunca volta a 0.5u no toFixed(1) dos callers', () => {
    for (const u of [0.45, 0.49, 0.499, 0.3, 0.05]) {
      const snapped = snapBelowMinStake(u);
      const shown = parseFloat(snapped.toFixed(1));
      t.assert(shown < 0.5 && shown >= 0.1, `${u} → ${snapped} (toFixed=${shown})`);
    }
  });

  t.test('redutores compostos (drawdown 0.35 × trust 0.5) não são anulados pelo piso', () => {
    const raw = 2 * 0.35 * 0.5; // 0.35u
    t.assert(isBelowMinStake(raw), `raw ${raw} deveria ser below-min`);
    t.assert(snapBelowMinStake(raw) < MIN_STAKE_UNITS, 'snap não pode subir pro piso');
  });

  t.test('finalizeMtStake: MT usa a mesma regra do ML', () => {
    t.assert(finalizeMtStake(0.4).belowMin === true, '0.4u MT é below-min');
    t.assert(finalizeMtStake(1).belowMin === false, '1u MT é apostável');
  });

  t.test('snapStakeUnits: abaixo do mínimo não zera (multiplicadores rodam antes da regra)', () => {
    const { snapStakeUnits } = require('../lib/market-tip-processor');
    t.assert(snapStakeUnits(0.4) === 0.4, `0.4 → ${snapStakeUnits(0.4)}`);
    t.assert(snapStakeUnits(0.456) === 0.45, `floor 0.01u: ${snapStakeUnits(0.456)}`);
    t.assert(snapStakeUnits(1.28) === 1.5, `≥ mínimo segue snap 0.5u: ${snapStakeUnits(1.28)}`);
    t.assert(snapStakeUnits(0) === 0 && snapStakeUnits(-1) === 0 && snapStakeUnits(NaN) === 0, '≤0/NaN → 0');
  });

  t.test('kellyStakeForMarket: base below-min chega > 0; boost dos mults decide o real', () => {
    const { kellyStakeForMarket } = require('../lib/market-tip-processor');
    // p=0.52 @1.95: full Kelly ≈ 0.0147 × 0.25 × 100u ≈ 0.37u antes de ev-calibration.
    const base = kellyStakeForMarket(0.52, 1.95, 100, 0.25, { sport: 'test-none' });
    t.assert(base > 0 && base < 0.5, `base below-min > 0 (antes: 0), got ${base}`);
    const boosted = Math.round(base * (0.55 / base) * 20) / 20;
    t.assert(finalizeMtStake(boosted).belowMin === false, `${base} pós-mults ${boosted} apostável`);
    t.assert(finalizeMtStake(base).belowMin === true, `${base} sem boost → below-min, sem real`);
  });
};
