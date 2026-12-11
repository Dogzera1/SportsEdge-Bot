'use strict';
module.exports = function (t) {
  const { buildCsExplainPrompt, parseCsExplain, explainRequest } = require('../lib/cs-match-explain');
  const { anthropicKey } = require('../lib/utils');

  // Shape of /api/cs-match-maps (matchView + odds + elo), trimmed to one map and one series.
  const payload = () => ({
    match: { matchId: 9, team1: 'FURIA', team2: 'Spirit', event: 'BLAST Final', startAt: '2026-12-13T15:00:00Z',
      bestOf: 3, isLan: true },
    collectedAt: '2026-12-11T10:00:00Z', stale: false,
    vetoSim: [{ step: 1, text: 'Spirit removes Inferno', pct: 98 }], veto: [], maps: [],
    pool: [{ map: 'Dust2', side: { ctRoundPct: 51.6, tRoundPct: 48.4 },
      t1: { played: 16, wins: 12, losses: 4, winPct: 75, pickPct: 45.8, banPct: 17.9, ctRoundPct: 61,
        tRoundPct: 53.9, pistolPct: 59.4, small_sample: false },
      t2: { played: 3, wins: 1, losses: 2, winPct: 33.3, pickPct: 10, banPct: 0, ctRoundPct: 50, tRoundPct: 40,
        pistolPct: 35, small_sample: true } }],
    history: { months: 6, coverage: { t1: '2026-12-11', t2: '2026-12-11' },
      form: {
        t1: { w: 8, l: 2, bo1: { w: 0, l: 0 }, bo3: { w: 8, l: 2 }, series: [{ oppName: '1win', event: 'PGL Major',
          start: '2026-12-04', end: '2026-12-04', maps: [{ map: 'Dust2', rf: 13, ra: 6, won: true }],
          mapsWon: 2, mapsLost: 0, won: true }] },
        t2: { w: 6, l: 4, bo1: { w: 1, l: 0 }, bo3: { w: 5, l: 4 }, series: [] },
      },
      h2h: [{ oppName: 'Spirit', event: 'BLAST Rivals', start: '2026-11-15', end: '2026-11-15',
        maps: [{ map: 'Dust2', rf: 13, ra: 5, won: true }], mapsWon: 3, mapsLost: 0, won: true }],
      maps: { Dust2: { t1: { n: 26, small_sample: false, avgTotal: 20, otPct: 7.7, avgMargin: 2.7, last5: [] },
        t2: { n: 4, small_sample: true, avgTotal: 22, otPct: 25, avgMargin: -1.5, last5: [] }, h2h: [] } } },
    odds: { pinnacle: { t1: 1.885, t2: 1.971, fetchedAt: 1 }, fair: { p1: 0.5118, p2: 0.4882 },
      auge: { t1: 1.81, t2: 2, vsFairPct1: -7.4, vsFairPct2: -2.4 } },
    elo: { pTeam1: 0.5706, ratingTeam1: 2102, ratingTeam2: 2053, gamesTeam1: 197, gamesTeam2: 163 },
  });

  t.test('cs-explain prompt: carries match, market, Elo, pool, form, h2h and per-map history', () => {
    const s = buildCsExplainPrompt(payload(), { selectedMaps: ['Dust2'] });
    for (const want of ['FURIA', 'Spirit', 'Bo3', 'LAN', '1.885', '51.2%', '57.1%', 'Dust2', '12-4', '75%',
      '8-2', 'vs 1win', '3-0', 'OT 7.7%', 'Spirit removes Inferno', 'mapas escolhidos: Dust2']) {
      t.assert(s.includes(want), `missing "${want}"`);
    }
  });

  t.test('cs-explain prompt: flags small samples and forbids stake advice', () => {
    const s = buildCsExplainPrompt(payload());
    t.assert(/amostra pequena/.test(s), 'small sample not flagged');
    t.assert(/NÃO sugira valor de aposta/.test(s), 'no stake rule');
  });

  t.test('cs-explain prompt: typed teams without HLTV data still build and say history is missing', () => {
    const s = buildCsExplainPrompt({ match: { team1: 'FaZe', team2: 'NAVI' }, elo: { pTeam1: 0.62, ratingTeam1: 1700,
      ratingTeam2: 1600 } }, { bookOdds: 1.9 });
    t.assert(s.includes('FaZe') && s.includes('62.0%') && s.includes('1.9'), s.slice(0, 300));
    t.assert(/sem dados HLTV/.test(s), 'missing-data note');
  });

  t.test('cs-explain prompt: real veto (list of strings) is listed as plain text', () => {
    const d = payload();
    d.veto = ['FURIA removed Nuke', 'Spirit picked Ancient'];
    const s = buildCsExplainPrompt(d);
    t.assert(s.includes('- FURIA removed Nuke') && !s.includes('"FURIA removed Nuke"'), s.slice(0, 600));
  });

  t.test('cs-explain parse: keeps the per-map list; missing text fields become empty', () => {
    const out = parseCsExplain('{"overview":"a","maps":[{"map":"Dust2","read":"FURIA forte"}],"verdict":"c"}');
    t.assert(out && out.overview === 'a' && out.series === '' && out.maps[0].map === 'Dust2'
      && out.maps[0].read === 'FURIA forte' && out.verdict === 'c', JSON.stringify(out));
  });

  t.test('cs-explain parse: text without JSON → null', () => {
    t.assert(parseCsExplain('sem json aqui') === null, 'deveria ser null');
  });

  t.test('cs-explain request: Opus 5.5, JSON schema output, server-side fallback, no sampling params', () => {
    const { body, headers } = explainRequest('prompt');
    t.assert(body.model === 'claude-opus-5-5' && body.fallbacks === 'default'
      && headers['anthropic-beta'] === 'server-side-fallback-2026-07-01', JSON.stringify({ body, headers }));
    t.assert(body.output_config.format.type === 'json_schema'
      && body.output_config.format.schema.required.includes('maps'), JSON.stringify(body.output_config));
    t.assert(body.temperature === undefined && body.thinking === undefined, 'sampling/thinking must be omitted');
  });

  t.test('anthropicKey: ANTHROPIC_API_KEY wins, CLAUDE_API_KEY is the fallback', () => {
    const keep = { a: process.env.ANTHROPIC_API_KEY, c: process.env.CLAUDE_API_KEY };
    delete process.env.ANTHROPIC_API_KEY;
    process.env.CLAUDE_API_KEY = 'sk-ant-c';
    const fallback = anthropicKey();
    process.env.ANTHROPIC_API_KEY = 'sk-ant-a';
    const primary = anthropicKey();
    for (const [k, v] of [['ANTHROPIC_API_KEY', keep.a], ['CLAUDE_API_KEY', keep.c]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    t.assert(fallback === 'sk-ant-c' && primary === 'sk-ant-a', `${fallback} ${primary}`);
  });
};
