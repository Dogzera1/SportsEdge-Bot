#!/usr/bin/env node
'use strict';
/**
 * node scripts/agents/notify.js <summary.json> --repo <live repo dir>
 * Sends the run summary to the first ADMIN_USER_IDS through TELEGRAM_TOKEN_ESPORTS (same as
 * scripts/check-model-freshness.js). Nothing to say → no message. Prints JSON { sent, reason? }.
 */
const fs = require('fs');
const path = require('path');
const { formatSummary, sendTelegram } = require('../../lib/agent-notify');

const argRepo = process.argv.indexOf('--repo');
const repo = path.resolve(argRepo > 0 ? process.argv[argRepo + 1] : process.cwd());
require('dotenv').config({ path: path.join(repo, '.env') });

async function main() {
  const summary = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const text = formatSummary(summary);
  if (!text) return { sent: false, reason: 'nada a avisar' };
  return sendTelegram(text, { token: process.env.TELEGRAM_TOKEN_ESPORTS,
    chatId: String(process.env.ADMIN_USER_IDS || '').split(',')[0].trim() });
}

main().then((r) => process.stdout.write(JSON.stringify(r)))
  .catch((e) => { process.stdout.write(JSON.stringify({ sent: false, reason: e.message })); process.exit(1); });
