#!/usr/bin/env node
'use strict';
/**
 * Paper trading of the AZULAO tips (rule in lib/tipster-sim.js). Reads the public channel (or a Telegram Desktop
 * export), transcribes each new slip once with the local Claude CLI, and reports the simulated balance. Places no bet.
 *
 *   npm run tipster-sim                                reads t.me directly, no export needed
 *   npm run tipster-sim -- --export "C:/.../ChatExport_X"
 *   npm run tipster-sim -- --odd 20701=1.62            the odd you were shown for tip 20701
 *   options: --unit 10  --since-id N  --state file.json
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { readSlip } = require('../lib/tipster-slip');
const { CHANNEL, fetchBack } = require('../lib/tipster-channel');
const { WATCH_FILE } = require('../lib/tipster-watch');
const { augeQuote } = require('../lib/auge-quote');
const { RULE, candidateTips, withCaptionSport, followsRule, augeRequest, profitUnits,
  summarize } = require('../lib/tipster-sim');

const PARALLEL_READS = 3;
const HOME_DIR = path.join(os.homedir(), 'sportsedge-backups', 'tipster-azulao');
// He marks results by editing old messages, so recent ones are read again on every run.
const REREAD_SEC = 4 * 86400;

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 1));
  fs.renameSync(`${file}.tmp`, file);
}

async function channelMessages(file, sinceId) {
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const newest = saved.length ? Number(saved[saved.length - 1].date_unixtime) : Infinity;
  const fresh = await fetchBack((m) => m.id <= sinceId || Number(m.date_unixtime) < newest - REREAD_SEC);
  const merged = [...new Map([...saved, ...fresh].map((m) => [m.id, m])).values()].sort((a, b) => a.id - b.id);
  writeJson(file, merged);
  return merged;
}

function exportMessages(dir) {
  const chat = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
  if (!/azul/i.test(chat.name || '')) throw new Error(`a exportacao e do canal "${chat.name}", nao do AZULAO`);
  return chat.messages.map((m) => (m.photo ? { ...m, photo: path.join(dir, m.photo) } : m));
}

function augeOdd(db, tip) {
  const q = augeRequest(tip.slip);
  if (!q) return { reason: 'mercado sem registro' };
  const quote = augeQuote(db, q, tip.postedMs);
  return quote.odd ? { odd: quote.odd } : { reason: quote.reason };
}

const signed = (v, digits) => `${v < 0 ? '-' : '+'}${Math.abs(v).toFixed(digits)}`;
function printLine(label, s, unit) {
  if (!s.n) return console.log(`${label}: nenhuma tip com resultado ainda`);
  console.log(`${label}: ${s.n} tips, ${s.wins} greens, R$ ${signed(s.profit * unit, 2)} `
    + `(${signed(s.profit, 2)}u em ${s.staked.toFixed(2)}u, ROI ${signed(100 * s.roi, 1)}%)`);
}

async function main() {
  const dir = argValue('--export', null);
  const unit = Number(argValue('--unit', 10));
  const sinceId = Number(argValue('--since-id', RULE.sinceId));
  const stateFile = argValue('--state', path.join(HOME_DIR, 'sim.json'));
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { slips: {}, myOdds: {} };
  const save = () => writeJson(stateFile, state);
  process.argv.forEach((a, i) => {
    if (a !== '--odd') return;
    const m = /^(\d+)=(\d+(?:[.,]\d+)?)$/.exec(process.argv[i + 1] || '');
    if (!m) throw new Error('--odd espera id=odd, por exemplo --odd 20701=1.62');
    state.myOdds[m[1]] = Number(m[2].replace(',', '.'));
  });

  const messages = dir ? exportMessages(dir)
    : await channelMessages(path.join(path.dirname(stateFile), `${path.parse(stateFile).name}-channel.json`), sinceId);
  // Slips the alert already read (lib/tipster-watch) are not read twice.
  if (fs.existsSync(WATCH_FILE)) {
    state.slips = { ...JSON.parse(fs.readFileSync(WATCH_FILE, 'utf8')).slips, ...state.slips };
  }
  const tips = candidateTips(messages, { sinceId });
  const unread = tips.filter((t) => !state.slips[t.id]);
  console.log(`Canal ${dir || CHANNEL}: ${messages.length} mensagens, ${tips.length} tips da manha a partir da `
    + `#${sinceId}, ${unread.length} fotos novas para ler`);

  const failed = [];
  const queue = [...unread];
  await Promise.all(Array.from({ length: PARALLEL_READS }, async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      const r = await readSlip(t.photo);
      if (r.slip) { state.slips[t.id] = r.slip; save(); } else failed.push(`#${t.id} ${r.error}`);
    }
  }));
  save();

  const db = new Database(path.join(__dirname, '..', 'sportsedge.db'), { readonly: true });
  const bets = tips.map((t) => ({ ...t, slip: withCaptionSport(state.slips[t.id], t) }))
    .filter((t) => t.slip?.isSlip && followsRule(t.slip))
    .map((t) => ({ ...t, auge: augeOdd(db, t), mine: state.myOdds[t.id] || null }));
  db.close();

  for (const b of bets) {
    const u = b.result === 'win' || b.result === 'loss' ? `R$ ${signed(profitUnits(b.result, b.stake, b.slip.odd) * unit, 2)}`
      : '';
    console.log(`#${b.id} ${b.date.slice(5, 16)} ${b.slip.sport} ${b.slip.live ? 'AO VIVO ' : ''}${b.slip.team1} v `
      + `${b.slip.team2}: ${b.slip.selection} | ${b.stake}u @${b.slip.odd} | auge ${b.auge.odd || b.auge.reason}`
      + `${b.mine ? ` | sua ${b.mine}` : ''} | ${b.result}${b.result === 'loss' && b.silent ? ' (sem marca)' : ''} ${u}`);
  }
  console.log(`\nSIMULACAO, 1u = R$ ${unit}, nenhuma aposta e feita`);
  printLine('Com a odd dele', summarize(bets, (b) => b.slip.odd), unit);
  printLine('  so pre-jogo', summarize(bets.filter((b) => !b.slip.live), (b) => b.slip.odd), unit);
  printLine('  so ao vivo', summarize(bets.filter((b) => b.slip.live), (b) => b.slip.odd), unit);
  for (const [label, odd] of [['auge', (b) => b.auge.odd], ['a sua odd', (b) => b.mine]]) {
    const same = bets.filter((b) => odd(b) > 1);
    if (!same.length) { console.log(`Sem tips com ${label} para comparar`); continue; }
    printLine(`Mesmas tips, odd dele (${label})`, summarize(same, (b) => b.slip.odd), unit);
    printLine(`Mesmas tips, com ${label}`, summarize(same, odd), unit);
  }
  const count = (r) => bets.filter((b) => b.result === r).length;
  console.log(`Em aberto ${count('pending')}, devolvidas ${count('void')}, conferir a mao ${count('review')}`);
  if (failed.length) {
    console.error(`FOTOS NAO LIDAS (fora do saldo; rode de novo): ${failed.length}\n  ${failed.join('\n  ')}`);
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error(`Erro: ${e.message}`); process.exit(1); });
