'use strict';
// lib/agent-notify: one Telegram notice per on-call run, only when something happened.
const nt = require('../lib/agent-notify');

const empty = { fixes: [], proposals: [], alerts: [], failure: null };

module.exports = async function (t) {
  await t.test('notify: empty summary sends nothing', () => {
    t.assert(nt.formatSummary(empty) === null, 'empty run produced a message');
  });
  await t.test('notify: fixes and proposals each get one line', () => {
    const text = nt.formatSummary({ ...empty,
      fixes: [{ area: 'settle', summary: 'alias Celta Vigo II', commit: 'abc1234' }],
      proposals: [{ area: 'models', summary: 'refit football ML', file: 'agents/proposals/p.md' }] });
    t.assert(/alias Celta Vigo II.*abc1234/.test(text) && /refit football ML.*p\.md/.test(text), text);
  });
  await t.test('notify: text over 4096 chars is truncated with a journal pointer', () => {
    const fixes = Array.from({ length: 200 }, (_, i) => ({ area: 'tips', summary: `fix ${i} ${'x'.repeat(40)}`, sql: 'u' }));
    const text = nt.formatSummary({ ...empty, fixes });
    t.assert(text.length <= 4096 && text.endsWith('…(ver journal)'), `len ${text.length}`);
  });
  await t.test('notify: truncation never splits an emoji surrogate pair', () => {
    const lead = 'Plantão SportsEdge\n\nAlertas:\n- '.length;
    const cut = 4096 - '…(ver journal)'.length;
    const alerts = ['a'.repeat(cut - lead - 1) + '🚨'.repeat(50)];
    const text = nt.formatSummary({ ...empty, alerts });
    t.assert(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text), 'lone high surrogate left at the cut');
  });
  await t.test('notify: missing token resolves sent:false without throwing', async () => {
    const r = await nt.sendTelegram('oi', { token: '', chatId: '1', fetchImpl: () => { throw new Error('called'); } });
    t.assert(r.sent === false, JSON.stringify(r));
  });
};
