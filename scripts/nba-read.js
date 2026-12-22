#!/usr/bin/env node
'use strict';
/**
 * npm run nba-read                     report: does Claude's reading add anything to Pinnacle's price?
 * node scripts/nba-read.js --collect   read the games about to start (bot.js runs it every 10 min)
 *   options: --window 10-45 (minutes before tip-off)  --file reads.jsonl  --dry (print, do not save)
 *
 * Research only (lib/nba-read): the DB is opened read-only and no tip, EV or stake uses the output.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { runClaudeCli } = require('../lib/claude-cli');
const nba = require('../lib/nba-read');

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const FILE = arg('--file', path.join(os.homedir(), 'sportsedge-backups', 'nba-read', 'reads.jsonl'));
const TARGET_GAMES = 300;
const PARALLEL_READS = 3;
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const ESPN_STATS = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byathlete';

const loadReads = () => (fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8').trim().split('\n').filter(Boolean)
  .map((l) => JSON.parse(l)) : []);

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error(`ESPN HTTP ${r.status} ${new URL(url).pathname}`);
  return r.json();
}

async function upcoming(now, [fromMin, toMin]) {
  // ESPN's scoreboard is keyed by US day: late games sit on the previous UTC date.
  const days = [-1, 0].map((d) => new Date(now + d * 86400e3).toISOString().slice(0, 10).replace(/-/g, ''));
  const boards = await Promise.all(days.map((d) => getJson(`${ESPN}/scoreboard?dates=${d}`)));
  const events = new Map(boards.flatMap((b) => b.events).map((e) => [e.id, e]));
  return [...events.values()].filter((e) => {
    const min = (Date.parse(e.date) - now) / 60e3;
    return e.status.type.state === 'pre' && min >= fromMin && min <= toMin;
  }).map((e) => {
    const side = (s) => e.competitions[0].competitors.find((c) => c.homeAway === s).team;
    return { espnId: e.id, startIso: new Date(e.date).toISOString(), season: e.season.year, seasonType: e.season.type,
      home: side('home').displayName, homeAbbr: side('home').abbreviation,
      away: side('away').displayName, awayAbbr: side('away').abbreviation };
  });
}

async function collect() {
  const window = arg('--window', '10-45').split('-').map(Number);
  const done = new Set(loadReads().map((r) => r.espnId));
  const games = (await upcoming(Date.now(), window)).filter((g) => !done.has(g.espnId));
  if (!games.length) return;
  const { season, seasonType } = games[0];
  const [injuryBody, statsBody] = await Promise.all([getJson(`${ESPN}/injuries`),
    getJson(`${ESPN_STATS}?limit=600&season=${season}&seasontype=${seasonType}`)]);
  const injuries = nba.parseInjuries(injuryBody);
  const stats = nba.parsePlayerStats(statsBody);
  if (!injuries.size || !stats.size) throw new Error('ESPN sem lesoes ou sem medias por jogador');

  const db = new Database(path.join(__dirname, '..', 'sportsedge.db'), { readonly: true });
  const { predictBasketRatingsMarkets } = require('../lib/basket-ratings');
  const queue = [...games];
  await Promise.all(Array.from({ length: PARALLEL_READS }, async () => {
    for (let g = queue.shift(); g; g = queue.shift()) {
      const ratings = predictBasketRatingsMarkets(db, g.home, g.away, { startIso: g.startIso });
      if (!ratings || ratings.isCold) { console.error(`${g.away} @ ${g.home}: sem ratings`); continue; }
      const model = { margin: ratings.marginMu, sigma: ratings.marginSigma };
      const home = nba.teamContext(db, g.home, g.homeAbbr, g.startIso, stats, injuries);
      const away = nba.teamContext(db, g.away, g.awayAbbr, g.startIso, stats, injuries);
      if (!home.rotation.length || !away.rotation.length) {
        console.error(`${g.away} @ ${g.home}: sem elenco na ESPN`);
        continue;
      }
      const prompt = nba.buildPrompt({ startIso: g.startIso, home, away, model });
      if (process.argv.includes('--dry')) console.log(prompt);
      const at = new Date().toISOString();
      const r = await runClaudeCli({ prompt, schema: nba.READ_SCHEMA, effort: 'medium' });
      if (!r.structured || !(r.structured.pHome > 0 && r.structured.pHome < 1)) {
        console.error(`${g.away} @ ${g.home}: leitura falhou (${r.error || 'p invalida'}: ${r.detail || ''})`);
        continue;
      }
      const row = { espnId: g.espnId, home: g.home, away: g.away, startIso: g.startIso, at, read: r.structured,
        ai: r.model, pRatings: +nba.normCdf(model.margin / model.sigma).toFixed(4), model,
        pModel: nba.productionProb(db, g.home, g.away, g.startIso), market: nba.marketAt(db, g, at),
        absent: { home: home.absent.map((i) => `${i.name}: ${i.status}`), away: away.absent.map((i) => `${i.name}: ${i.status}`) } };
      if (process.argv.includes('--dry')) { console.log(JSON.stringify(row, null, 1)); continue; }
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.appendFileSync(FILE, `${JSON.stringify(row)}\n`);
      console.log(`${g.away} @ ${g.home}: Claude ${(100 * row.read.pHome).toFixed(0)}% casa, Pinnacle `
        + `${row.market ? `${(100 * row.market.pHome).toFixed(0)}%` : 'sem preco'}`);
    }
  }));
  db.close();
}

const pct = (v) => (v == null ? '-' : `${(100 * v).toFixed(1)}%`);
const VERDICT = { adds_information: 'ACRESCENTA informacao ao preco', no_information: 'nao acrescenta nada ao preco',
  contrarian: 'erra de forma sistematica', unclear: 'inconclusivo', insufficient: 'ainda sem amostra' };

function printReport() {
  const reads = loadReads();
  const db = new Database(path.join(__dirname, '..', 'sportsedge.db'), { readonly: true });
  const rows = nba.joinResults(db, reads);
  db.close();
  console.log(`Leituras do Claude na NBA: ${reads.length}, com resultado e preco: ${rows.length} de ${TARGET_GAMES}`);
  if (!rows.length) return;
  const r = nba.report(rows);
  console.log(`Erro da previsao (menor = melhor): Claude ${r.logLoss.claude.toFixed(4)} | Pinnacle na hora `
    + `${r.logLoss.market.toFixed(4)} | fechamento ${r.logLoss.close.toFixed(4)}`);
  for (const [name, b] of [['Claude', r.claude], ['Modelo atual', r.model]]) {
    const w = b.full ? `, peso ${b.full.a.toFixed(2)} [${b.full.aLo.toFixed(2)}, ${b.full.aHi.toFixed(2)}]` : '';
    console.log(`${name}: ${VERDICT[b.verdict]} (n=${b.n}${w})`);
  }
  console.log(`Preco andou para o lado do Claude depois da leitura: ${r.movedToward} de ${r.moved} que mexeram`);
  const f = (g) => `${g.n} apostas, ROI ${pct(g.roi)}`;
  console.log(`Filtro nas apostas do modelo (EV >= 5%): Claude concorda ${f(r.filter.agrees)} | discorda `
    + f(r.filter.disagrees));
  if (rows.length < TARGET_GAMES) console.log(`Antes de ${TARGET_GAMES} jogos nada disso decide.`);
}

if (process.argv.includes('--collect')) collect().catch((e) => { console.error(e.message); process.exitCode = 1; });
else printReport();
