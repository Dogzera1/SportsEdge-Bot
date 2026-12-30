#!/usr/bin/env node
/**
 * Test runner mínimo (sem dependência de framework).
 * Uso: npm test                       toda a suíte, em 4 processos
 *      node tests/run.js test-x.js …  só esses arquivos, neste processo
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// Test DBs hold no auge odds: with the auge pricing on, every tip would be study only. Its own tests turn it on.
process.env.AUGE_PRICED_TIPS = 'false';

const WORKERS = 4;
// These two take most of the time (one boots a real server): each gets a process from the start.
const SLOW_FIRST = ['test-record-tip-integration.js', 'test-auto-bet.js'];

let pass = 0, fail = 0;
const failures = [];

// 2026-05-15: runner sync por default (preserva tests com setup/teardown inline
// entre t.test calls como banca-delta + log-ring-buffer). Suporta async opcional:
// se fn() retornar Promise, t.test retorna Promise que mod async pode awaitar.
// Pattern pra integration tests: module.exports = async function(t) { await t.test(...) }
function makeT(suite, pending) {
  return {
    test(name, fn) {
      let r;
      try {
        r = fn();
      } catch (e) {
        fail++;
        failures.push(`${suite} → ${name}: ${e.message}`);
        console.log(`  ✗ ${name}\n     ${e.message}`);
        return;
      }
      // Sync test: fn já retornou. Marca pass agora.
      if (!r || typeof r.then !== 'function') {
        pass++;
        console.log(`  ✓ ${name}`);
        return;
      }
      // Async test: retorna Promise. Caller (mod async) pode awaitar pra bloquear.
      const done = r.then(
        () => { pass++; console.log(`  ✓ ${name}`); },
        (e) => {
          fail++;
          failures.push(`${suite} → ${name}: ${e.message}`);
          console.log(`  ✗ ${name}\n     ${e.message}`);
        }
      );
      pending.push(done);
      return done;
    },
    assert(cond, msg) {
      if (!cond) throw new Error(msg || 'assertion failed');
    }
  };
}

/** Every file, split over WORKERS processes. A worker that dies without its summary line counts as a failure. */
async function runAll() {
  const all = fs.readdirSync(__dirname).filter(f => f.startsWith('test-') && f.endsWith('.js')).sort();
  const files = [...SLOW_FIRST, ...all.filter(f => !SLOW_FIRST.includes(f))];
  const shards = Array.from({ length: WORKERS }, (_, w) => files.filter((_, i) => i % WORKERS === w));
  await Promise.all(shards.map((shard) => new Promise((resolve) => {
    const child = spawn(process.execPath, [__filename, ...shard], { cwd: process.cwd() });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('close', (code) => {
      // The last one: a test file can print a summary of its own.
      const sum = [...out.matchAll(/\n(\d+) passed, (\d+) failed\n/g)].pop();
      const [body, list] = out.split('\nFalhas:\n');
      console.log(body.replace(/\n\d+ passed, \d+ failed\n/g, ''));
      pass += Number(sum?.[1] || 0);
      fail += Number(sum?.[2] || 0);
      if (list) failures.push(...list.trimEnd().split('\n').map(l => l.replace(/^ *- /, '')));
      if (!sum) {
        fail++;
        failures.push(`processo de testes morreu (code ${code}): ${out.trimEnd().split('\n').slice(-3).join(' | ')}`);
      }
      resolve();
    });
  })));
}

async function runFiles(files) {

  for (const file of files) {
    const suite = file.replace(/^test-|\.js$/g, '');
    console.log(`\n[${suite}]`);
    const mod = require(path.join(__dirname, file));
    if (typeof mod !== 'function') {
      console.log(`  (skipped — uses node:test runner, run directly via 'node --test ${file}')`);
      continue;
    }
    // mod pode ser sync (chama t.test inline, ignora retorno) ou async (await t.test).
    // await mod() funciona pros dois: sync retorna undefined → await é no-op.
    // Await this file's async tests before the next file, so one file's env/state changes and
    // failures never leak into another's output.
    const pending = [];
    await mod(makeT(suite, pending));
    await Promise.all(pending);
  }
}

async function main() {
  const files = process.argv.slice(2).map(f => path.basename(f));
  if (files.length) await runFiles(files);
  else await runAll();

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) {
    console.log('\nFalhas:');
    failures.forEach(f => console.log(`  - ${f}`));
    process.exit(1);
  }
  process.exit(0);
}

main().catch(e => {
  console.error('Runner crashed:', e);
  process.exit(2);
});
