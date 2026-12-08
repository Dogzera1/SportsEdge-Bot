'use strict';

// Gates de proteção do /record-tip que lançam erro no caminho REAL falham FECHADO
// (CLAUDE.md "erro em fluxo de aposta = NÃO APOSTA + LOG + DM admin").
// Os gates moram inline no handler de server.js (não importável sem bootar o server
// e sem como induzir erro via HTTP), então o guard é estático: cada catch tem que
// passar por _gateErrorFailClosed (shadow ou skip + failClosed → DM admin no bot).

const fs = require('fs');
const path = require('path');
const { parseJsonEnv } = require('../lib/utils');

const SERVER_SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function withEnv(name, value, fn) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[name]; else process.env[name] = prev;
  }
}

module.exports = function (t) {
  t.test('parseJsonEnv: JSON válido → objeto', () => {
    const r = withEnv('TEST_JSON_ENV_X', '{"lol":10}', () => parseJsonEnv('TEST_JSON_ENV_X'));
    t.assert(r && r.lol === 10, `got ${JSON.stringify(r)}`);
  });

  t.test('parseJsonEnv: JSON inválido → null (caller usa default seguro)', () => {
    const r = withEnv('TEST_JSON_ENV_X', '{lol:10', () => parseJsonEnv('TEST_JSON_ENV_X'));
    t.assert(r === null, `got ${JSON.stringify(r)}`);
  });

  t.test('parseJsonEnv: não-objeto (array/número) → null', () => {
    t.assert(withEnv('TEST_JSON_ENV_X', '[1,2]', () => parseJsonEnv('TEST_JSON_ENV_X')) === null, 'array');
    t.assert(withEnv('TEST_JSON_ENV_X', '12', () => parseJsonEnv('TEST_JSON_ENV_X')) === null, 'número');
  });

  t.test('parseJsonEnv: env ausente → null', () => {
    t.assert(withEnv('TEST_JSON_ENV_X', undefined, () => parseJsonEnv('TEST_JSON_ENV_X')) === null, 'unset');
  });

  t.test('TIP_EV_MAX_* não é mais parseado por tip (só no boot)', () => {
    t.assert(!/JSON\.parse\(process\.env\.TIP_EV_MAX/.test(SERVER_SRC), 'JSON.parse por request ainda existe');
    t.assert(/parseJsonEnv\('TIP_EV_MAX_PER_SPORT'\)/.test(SERVER_SRC), 'boot parse ausente');
    t.assert(/parseJsonEnv\('TIP_EV_MAX_PER_SPORT_MARKET'\)/.test(SERVER_SRC), 'boot parse (market) ausente');
  });

  t.test('_gateErrorFailClosed: anota failClosed, tenta shadow, senão skip', () => {
    const m = SERVER_SRC.match(/const _gateErrorFailClosed = \(gate, err\) => \{([\s\S]*?)\n\s*\};/);
    t.assert(m, 'helper ausente');
    const body = m[1];
    t.assert(/_noteFailClosed\(gate, err\)/.test(body), 'não anota failClosed');
    t.assert(/_autoRouteToShadow\(/.test(body), 'não rebaixa pra shadow');
    t.assert(/_emitSkip\(/.test(body) && /return true/.test(body), 'não pula quando shadow indisponível');
  });

  for (const gate of ['mt_dedup', 'bookmaker_spread', 'match_stop_loss',
    'ml_bucket_block', 'time_of_day', 'ev_dynamic_min']) {
    t.test(`gate ${gate}: catch falha fechado`, () => {
      const re = new RegExp(`if \\(_gateErrorFailClosed\\('${gate}', e\\)\\) return;`);
      t.assert(re.test(SERVER_SRC), `${gate} sem _gateErrorFailClosed no catch`);
    });
  }

  t.test('nenhum catch só-log restante em spread / stop-loss / MT dedup', () => {
    t.assert(!/log\('DEBUG', 'SPREAD-GATE', `check failed/.test(SERVER_SRC), 'spread catch só-log');
    t.assert(!/log\('DEBUG', 'STOP-LOSS-MATCH', `check failed/.test(SERVER_SRC), 'stop-loss catch só-log');
    t.assert(!/MT match-level err: \$\{e\.message\} stack/.test(SERVER_SRC), 'MT dedup catch só-log');
  });
};
