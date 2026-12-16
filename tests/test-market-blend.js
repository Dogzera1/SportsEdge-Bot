'use strict';
// lib/market-blend: does a model add information to the market price?

const { fitBlend, blendReport } = require('../lib/market-blend');

function rng(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }

// Truth = market's view shifted by private information only the "informed" model sees.
function synth(n, informed, seed) {
  const r = rng(seed);
  const rows = [];
  for (let i = 0; i < n; i++) {
    const pubLogit = (r() - 0.5) * 3, info = (r() - 0.5) * 2;
    const pTrue = 1 / (1 + Math.exp(-(pubLogit + info)));
    const pMkt = 1 / (1 + Math.exp(-pubLogit));
    const noise = (r() - 0.5) * 0.6;
    const pM = informed ? 1 / (1 + Math.exp(-(pubLogit + info))) : 1 / (1 + Math.exp(-(pubLogit + noise)));
    const won = r() < pTrue;
    rows.push({ pMod: [pM, 1 - pM], pMkt: [pMkt, 1 - pMkt], y: won ? 0 : 1, ts: i });
  }
  return rows;
}

module.exports = function (t) {
  t.test('a model that only adds noise to the market gets no weight', () => {
    const rep = blendReport(synth(1500, false, 11), { boot: 60 });
    t.assert(rep.verdict === 'no_information', `${rep.verdict} a=${rep.full.a.toFixed(3)} [${rep.full.aLo.toFixed(3)}, ${rep.full.aHi.toFixed(3)}]`);
  });

  t.test('a model with private information gets weight and beats the market out of sample', () => {
    const rep = blendReport(synth(1500, true, 12), { boot: 60 });
    t.assert(rep.verdict === 'adds_information' && rep.oos.skill > 0, `${rep.verdict} skill=${rep.oos?.skill}`);
  });

  t.test('three-way rows fit (football 1X2 shape)', () => {
    const rows = [];
    const r = rng(5);
    for (let i = 0; i < 400; i++) {
      const m = [0.45, 0.27, 0.28], y = r() < 0.45 ? 0 : r() < 0.5 ? 1 : 2;
      rows.push({ pMod: [0.5, 0.25, 0.25], pMkt: m, y });
    }
    const w = fitBlend(rows);
    t.assert(Number.isFinite(w.a) && Number.isFinite(w.b), JSON.stringify(w));
  });

  t.test('too few rows is insufficient, not a verdict', () => {
    t.assert(blendReport(synth(150, true, 3), { boot: 20 }).verdict === 'insufficient', 'n=150');
  });
};
