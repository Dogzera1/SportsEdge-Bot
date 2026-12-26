'use strict';
// lib/tipster-watch + lib/tipster-channel: channel page → one admin DM per tip inside the rule.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parsePage } = require('../lib/tipster-channel');
const { tick } = require('../lib/tipster-watch');

const NOW = new Date(2026, 11, 22, 9, 10);
const SLIP = { isSlip: true, sport: 'cs', live: false, legs: 1, odd: 1.59, team1: 'Inner Circle', team2: 'B8',
  market: 'winner', map: null, side: 't2', line: null, selection: 'B8 vence' };
const msg = (id, minutesAgo, text = '1 unidade') => {
  const at = new Date(NOW - minutesAgo * 60e3);
  return { id, text, photo: 'https://x/p.jpg', date: at.toLocaleString('sv-SE').replace(' ', 'T'),
    date_unixtime: String(at / 1000) };
};

async function run(messages, { slip = SLIP, now = NOW, ticks = 1, notify = null, read = null } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-')), 'watch.json');
  const sent = [];
  for (let i = 0; i < ticks; i++) {
    await tick({ now, file, fetchPage: async () => messages, readSlip: read || (async () => ({ slip })),
      quote: () => ({ odd: 1.52 }), notify: notify || (async (x) => { sent.push(x); }) }).catch(() => {});
  }
  fs.rmSync(path.dirname(file), { recursive: true });
  return sent;
}

module.exports = async function (t) {
  await t.test('tipster-channel: own text, first photo and reply target are read from the page', () => {
    const [m] = parsePage(`x<div class="tgme_widget_message_wrap"><div data-post="azulaotips/20690">
      <a class="tgme_widget_message_reply" href="https://t.me/azulaotips/20600"><div class="tgme_widget_message_text
      js-message_reply_text">9 unidades ✅</div></a><a class="tgme_widget_message_photo_wrap a" href="#"
      style="width:3px;background-image:url('https://cdn/p.jpg')"></a><div class="tgme_widget_message_text js-message_text"
      dir="auto"><i class="emoji"><b>⚽️</b></i> 1 unidade<br/>A &amp; B</div>
      <time datetime="2026-12-22T12:10:00+00:00" class="time">09:10</time></div>`);
    t.assert(m.id === 20690 && m.text === '⚽️ 1 unidade\nA & B' && m.photo === 'https://cdn/p.jpg'
      && m.reply_to_message_id === 20600, JSON.stringify(m));
  });

  await t.test('tipster-watch: a tip inside the rule is sent once, with both odds', async () => {
    const sent = await run([msg(20700, 2)], { ticks: 3 });
    t.assert(sent.length === 1 && /1\.59/.test(sent[0]) && /1\.52 \(-4\.4%\)/.test(sent[0]), JSON.stringify(sent));
  });

  await t.test('tipster-watch: a slip without the sport icon is CS when the caption has 🟠', async () => {
    const slip = { ...SLIP, sport: 'other' };
    const sent = await run([msg(20700, 2, '🟠1 unidade')], { slip });
    t.assert(sent.length === 1 && /\nCS, pré-jogo/.test(sent[0]), JSON.stringify(sent));
    t.assert((await run([msg(20700, 2, '😅1 unidade')], { slip })).length === 0, 'other caption');
    t.assert((await run([msg(20700, 2, '🟠1 unidade')], { slip: { ...slip, legs: 2 } })).length === 0, 'mixed double');
    t.assert((await run([msg(20700, 2, '🟠1 unidade')], { slip: { ...slip, sport: 'dota2' } })).length === 0, 'icon wins');
  });

  await t.test('tipster-watch: other sports, old tips, settled tips and afternoons are silent', async () => {
    t.assert((await run([msg(20700, 2)], { slip: { ...SLIP, sport: 'dota2' } })).length === 0, 'dota');
    t.assert((await run([msg(20700, 40)])).length === 0, 'old');
    t.assert((await run([msg(20700, 2, '1 unidade ✅')])).length === 0, 'settled');
    t.assert((await run([msg(20700, 2)], { now: new Date(2026, 11, 22, 15, 0) })).length === 0, 'afternoon');
  });

  await t.test('tipster-watch: a failed DM is tried again on the next minute', async () => {
    let calls = 0;
    await run([msg(20700, 2)], { ticks: 3, notify: async () => { if (++calls === 1) throw new Error('down'); } });
    t.assert(calls === 2, String(calls));
  });

  await t.test('tipster-watch: a picture that cannot be read ends in a DM with the link', async () => {
    const sent = await run([msg(20700, 2)], { ticks: 4, read: async () => ({ error: 'ai_failed' }) });
    t.assert(sent.length === 1 && /azulaotips\/20700/.test(sent[0]), JSON.stringify(sent));
  });
};
