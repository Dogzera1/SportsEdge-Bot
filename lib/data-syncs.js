'use strict';
/**
 * data-syncs.js — the script-based data syncs, shared by the bot's schedule (bot.js) and the labs' collect
 * buttons (lib/lab-collect). Run them with lib/due-sync, which keeps the date of each one's last success.
 */
const HISTORY_OVERLAP_MS = 7 * 24 * 60 * 60 * 1000; // results PandaScore closes or corrects late

const historySync = (game) => ({
  name: `history_${game}`, tag: `HIST-${game.toUpperCase()}`, everyDays: 1,
  script: 'scripts/sync-pandascore-history.js',
  args: (lastMs) => ['--game', game, '--max', '3000',
    '--from', lastMs ? new Date(lastMs - HISTORY_OVERLAP_MS).toISOString().slice(0, 10) : '2024-01-01'],
});

const DATA_SYNCS = {
  // Tier 2/3 leagues that VLR and OpenDota do not cover.
  history_valorant: historySync('valorant'),
  history_dota2: historySync('dota2'),
  history_lol: historySync('lol'),
  oracleselixir: { // the LoL kills scanner has no roster, so no tip, without it
    name: 'oracleselixir', tag: 'HIST-OE', everyDays: 1, script: 'scripts/sync-oracleselixir.js',
    onDone: (db) => {
      require('./oracleselixir-player-features').invalidateCache();
      const n = require('./lol-champ-stats').refreshChampStats(db);
      require('./utils').log('INFO', 'HIST-OE', `champion win rates: ${n} champion-role rows`);
    },
  },
  dota_heroes: {
    name: 'dota_heroes', tag: 'HIST-DOTA-HEROES', everyDays: 7, script: 'scripts/sync-opendota-heroes.js',
    onDone: () => require('./dota-hero-features').invalidateMetaCache(),
  },
  dota_pro_players: { // nick -> account_id, for the Dota Lab
    name: 'dota_pro_players', tag: 'HIST-DOTA-PROS', everyDays: 1, script: 'scripts/sync-opendota-pro-players.js',
    onDone: () => require('./dota-player-heroes')._invalidateProCache(),
  },
  dota_matchups: { // counters, for the Dota Lab
    name: 'dota_matchups', tag: 'HIST-DOTA-MATCHUPS', everyDays: 7,
    script: 'scripts/sync-opendota-hero-matchups.js',
    onDone: () => require('./dota-hero-matchups')._invalidateMatchupCache(),
  },
};

module.exports = { DATA_SYNCS };
