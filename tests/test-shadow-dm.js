'use strict';
// lib/shadow-dm: shadow tips mirrored to the admins' Telegram, labelled as not-to-bet.
const sd = require('../lib/shadow-dm');

const ON = { SHADOW_TIPS_DM: 'true' };

module.exports = async function (t) {
  await t.test('shadow-dm: off unless SHADOW_TIPS_DM=true', async () => {
    const sent = [];
    const r = await sd.sendShadowDM({ adminIds: ['1'], token: 'tk', text: 'x', send: async (...a) => sent.push(a), env: {} });
    t.assert(r.sent === 0 && sent.length === 0, JSON.stringify(r));
  });

  await t.test('real-dm: sent with the REAL header even when SHADOW_TIPS_DM is off', async () => {
    const sent = [];
    const r = await sd.sendRealDM({ adminIds: ['1'], token: 'tk', text: 'Tip body',
      send: async (tk, id, text) => sent.push(text) });
    t.assert(r.sent === 1 && sent[0] === `${sd.REAL_DM_HEADER}\n\nTip body`, JSON.stringify(sent));
  });

  await t.test('shadow-dm: every message starts with the not-to-bet header', async () => {
    const sent = [];
    await sd.sendShadowDM({ adminIds: ['1', '2'], token: 'tk', text: 'Tip body', send: async (tk, id, text) => sent.push({ tk, id, text }), env: ON });
    t.assert(sent.length === 2 && sent.every((s) => s.tk === 'tk' && s.text.startsWith(sd.SHADOW_DM_HEADER)
      && s.text.endsWith('Tip body')), JSON.stringify(sent));
  });

  await t.test('shadow-dm: a failed send is reported and the other admins still get it', async () => {
    const sent = [];
    const send = async (tk, id) => { if (id === '1') throw new Error('Telegram 403'); sent.push(id); };
    const r = await sd.sendShadowDM({ adminIds: ['1', '2'], token: 'tk', text: 'x', send, env: ON });
    t.assert(r.sent === 1 && sent[0] === '2' && r.errors.length === 1 && /403/.test(r.errors[0]), JSON.stringify(r));
  });

  await t.test('shadow-dm: no token sends nothing and says why', async () => {
    const r = await sd.sendShadowDM({ adminIds: ['1'], token: null, text: 'x', send: async () => {}, env: ON });
    t.assert(r.sent === 0 && /token/.test(r.errors[0] || ''), JSON.stringify(r));
  });

  await t.test('shadow-dm: market tip text names game, pick, odd, EV and stake', () => {
    const text = sd.mtShadowText({ sport: 'football', match: { team1: 'Ajax', team2: 'PSV', league: 'Eredivisie' },
      tip: { market: 'totals', line: 2.5, side: 'under', odd: 1.95, ev: 6.43 }, stakeUnits: 0.5, isLive: false });
    for (const part of ['FOOTBALL', 'Ajax x PSV', 'Eredivisie', 'totals 2.5 under', '1.95', '+6.4%', '0.5u']) {
      t.assert(text.includes(part), `missing "${part}" in ${text}`);
    }
  });

  await t.test('shadow-dm: market tip text marks live tips', () => {
    const text = sd.mtShadowText({ sport: 'cs', match: { team1: 'A', team2: 'B' },
      tip: { label: 'Map 1 Winner A', odd: 2, ev: 5 }, stakeUnits: 1, isLive: true });
    t.assert(text.includes('ao vivo') && text.includes('Map 1 Winner A'), text);
  });

  await t.test('shadow-dm: per-map rounds tip names the map and the team', () => {
    const text = sd.mtShadowText({ sport: 'valorant', match: { team1: 'Gentle Mates', team2: 'Eintracht Frankfurt' },
      tip: { market: 'handicap_rounds_map1', label: 'Handicap +2.5 rounds team2', odd: 1.8, ev: 6 }, stakeUnits: 0.75 });
    t.assert(text.includes('Mapa 1 — Handicap +2.5 rounds Eintracht Frankfurt @ 1.8'), text);
  });

  await t.test('shadow-dm: live line-move tip shows sport, pick, market and minimum odd', async () => {
    const text = sd.liveFairShadowText({ sport: 'cs', team1: 'fnatic', team2: 'PCIFIC', league: 'CCT',
      marketLabel: 'Mapa 3 (série 1-1)', pick: 'PCIFIC', minOdd: 3.82, fairP: 0.28, stake: '1u', tipId: 177 });
    t.assert(text.includes('Stake: 1u'), text);
    t.assert(text.includes('CS2') && text.includes('ao vivo') && text.includes('fnatic x PCIFIC'), text);
    t.assert(text.includes('PCIFIC — Mapa 3 (série 1-1) @ ≥3.82') && text.includes('#177'), text);
  });
};
