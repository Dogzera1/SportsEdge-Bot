function nowIso() {
  return new Date().toISOString();
}

function tableExists(db, tableName) {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?")
    .get(tableName);
  return !!row;
}

// 2026-04-28: whitelist guard pra DDL — better-sqlite3 não suporta bind em
// PRAGMA/ALTER, então validar via regex antes de interpolar.
function _validIdent(s) {
  return typeof s === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(s);
}

function columnExists(db, tableName, columnName) {
  if (!_validIdent(tableName) || !_validIdent(columnName)) {
    throw new Error(`columnExists: invalid identifier (table='${tableName}' col='${columnName}')`);
  }
  if (!tableExists(db, tableName)) return false;
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return cols.some(c => c.name === columnName);
}

function addColumnIfMissing(db, tableName, columnName, columnSqlDef) {
  if (!_validIdent(tableName) || !_validIdent(columnName)) {
    throw new Error(`addColumnIfMissing: invalid identifier (table='${tableName}' col='${columnName}')`);
  }
  if (columnExists(db, tableName, columnName)) return false;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnSqlDef}`);
  return true;
}

const migrations = [
  {
    id: '001_bankroll_per_sport',
    up(db) {
      if (!tableExists(db, 'bankroll')) return;

      const cols = db.prepare('PRAGMA table_info(bankroll)').all();
      const hasSport = cols.some(c => c.name === 'sport');
      if (hasSport) return;

      let initialBanca = 100.0;
      let currentBanca = 100.0;
      try {
        const old = db.prepare('SELECT * FROM bankroll WHERE id = 1').get();
        if (old) {
          initialBanca = old.initial_banca ?? initialBanca;
          currentBanca = old.current_banca ?? currentBanca;
        }
      } catch (_) {}

      db.exec(`
        DROP TABLE bankroll;
        CREATE TABLE bankroll (
          sport TEXT PRIMARY KEY,
          initial_banca REAL NOT NULL DEFAULT 100.0,
          current_banca REAL NOT NULL DEFAULT 100.0,
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);

      db.prepare(
        "INSERT OR IGNORE INTO bankroll (sport, initial_banca, current_banca) VALUES ('esports', ?, ?)"
      ).run(initialBanca, currentBanca);
    },
  },
  {
    id: '002_tips_line_shopping_cols',
    up(db) {
      addColumnIfMissing(db, 'tips', 'clv_odds', 'clv_odds REAL');
      addColumnIfMissing(db, 'tips', 'open_odds', 'open_odds REAL');
    },
  },
  {
    id: '003_tips_finance_cols',
    up(db) {
      addColumnIfMissing(db, 'tips', 'stake_reais', 'stake_reais REAL');
      addColumnIfMissing(db, 'tips', 'profit_reais', 'profit_reais REAL');
    },
  },
  {
    id: '004_pro_champ_stats_objectives_cols',
    up(db) {
      addColumnIfMissing(db, 'pro_champ_stats', 'first_dragon_wr', 'first_dragon_wr REAL');
      addColumnIfMissing(db, 'pro_champ_stats', 'first_baron_wr', 'first_baron_wr REAL');
    },
  },
  {
    id: '005_tips_market_type_col',
    up(db) {
      addColumnIfMissing(db, 'tips', 'market_type', "market_type TEXT DEFAULT 'ML'");
    },
  },
  {
    id: '006_tips_reanalysis_cols',
    up(db) {
      addColumnIfMissing(db, 'tips', 'current_odds', 'current_odds REAL');
      addColumnIfMissing(db, 'tips', 'current_ev', 'current_ev REAL');
      addColumnIfMissing(db, 'tips', 'current_confidence', 'current_confidence TEXT');
      addColumnIfMissing(db, 'tips', 'current_updated_at', 'current_updated_at TEXT');
    },
  },
  {
    id: '007_tips_model_prob_cols',
    up(db) {
      addColumnIfMissing(db, 'tips', 'model_p1', 'model_p1 REAL');
      addColumnIfMissing(db, 'tips', 'model_p2', 'model_p2 REAL');
      addColumnIfMissing(db, 'tips', 'model_p_pick', 'model_p_pick REAL');
      addColumnIfMissing(db, 'tips', 'model_label', 'model_label TEXT');
    },
  },
  {
    id: '008_tips_reason_col',
    up(db) {
      addColumnIfMissing(db, 'tips', 'tip_reason', 'tip_reason TEXT');
    },
  },
  {
    id: '009_tips_last_notified_at_col',
    up(db) {
      addColumnIfMissing(db, 'tips', 'last_notified_at', 'last_notified_at TEXT');
    },
  },
  {
    id: '010_seed_ml_factor_weights',
    up(db) {
      if (!tableExists(db, 'ml_factor_weights')) return;
      db.prepare('INSERT OR IGNORE INTO ml_factor_weights (factor, weight, wins, total) VALUES (?,?,0,0)').run('forma', 0.25);
      db.prepare('INSERT OR IGNORE INTO ml_factor_weights (factor, weight, wins, total) VALUES (?,?,0,0)').run('h2h', 0.30);
      db.prepare('INSERT OR IGNORE INTO ml_factor_weights (factor, weight, wins, total) VALUES (?,?,0,0)').run('comp', 0.35);
    },
  },
  {
    id: '011_golgg_role_impact',
    up(db) {
      if (tableExists(db, 'golgg_role_impact')) return;
      db.exec(`
        CREATE TABLE IF NOT EXISTS golgg_role_impact (
          role TEXT PRIMARY KEY,
          sample_games REAL NOT NULL DEFAULT 0,
          winrate REAL,
          gpm REAL,
          dmg_pct REAL,
          kda REAL,
          source TEXT DEFAULT 'gol.gg',
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);
    },
  },
  {
    id: '012_tips_indexes',
    up(db) {
      if (!tableExists(db, 'tips')) return;
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_tips_sport_sent_at ON tips(sport, sent_at);
        CREATE INDEX IF NOT EXISTS idx_tips_sport_result_sent_at ON tips(sport, result, sent_at);
        CREATE INDEX IF NOT EXISTS idx_tips_sport_live_sent_at ON tips(sport, is_live, sent_at);
        CREATE INDEX IF NOT EXISTS idx_tips_sport_conf_sent_at ON tips(sport, confidence, sent_at);
      `);
    },
  },
  {
    // Tabela de estatísticas de jogo por partida (kill_diff_10, gold_diff_10, etc.)
    // Populada por scripts/fetch-match-stats.js (Riot API) ou manualmente.
    // Usada pelo modelo ML como features adicionais quando disponível.
    id: '013_match_stats',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS match_stats (
          match_id    TEXT NOT NULL,
          game        TEXT NOT NULL DEFAULT 'lol',
          -- Kill differential at 10 minutes (t1 perspective: positive = t1 ahead)
          kill_diff_10  REAL,
          -- Gold differential at 10 minutes (em centenas para normalização)
          gold_diff_10  REAL,
          -- First objective (t1=1, t2=0, null=desconhecido)
          first_blood   INTEGER,
          first_tower   INTEGER,
          first_dragon  INTEGER,
          first_baron   INTEGER,
          -- Duração da partida em minutos
          game_duration REAL,
          -- Total de abates na partida
          total_kills   INTEGER,
          -- Fonte dos dados
          source        TEXT DEFAULT 'riot_api',
          fetched_at    TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (match_id, game)
        );
        CREATE INDEX IF NOT EXISTS idx_match_stats_game ON match_stats(game);
      `);
    },
  },
  {
    // Seed de novos fatores ML: streak e kd10
    id: '014_seed_ml_streak_kd10',
    up(db) {
      if (!tableExists(db, 'ml_factor_weights')) return;
      db.prepare('INSERT OR IGNORE INTO ml_factor_weights (factor, weight, wins, total) VALUES (?,?,0,0)').run('streak', 0.05);
      db.prepare('INSERT OR IGNORE INTO ml_factor_weights (factor, weight, wins, total) VALUES (?,?,0,0)').run('kd10', 0.10);
    },
  },
  {
    // Shadow mode: tip é analisada e registrada no DB mas NÃO é enviada DM.
    // Usado para auditar CLV antes de promover um esporte novo (darts, snooker) para produção.
    id: '015_tips_shadow_col',
    up(db) {
      addColumnIfMissing(db, 'tips', 'is_shadow', 'is_shadow INTEGER DEFAULT 0');
    },
  },
  {
    // Bankroll inicial para darts (novo esporte)
    id: '016_seed_bankroll_darts',
    up(db) {
      if (!tableExists(db, 'bankroll')) return;
      db.prepare('INSERT OR IGNORE INTO bankroll (sport, initial_banca, current_banca) VALUES (?, 100.0, 100.0)').run('darts');
    },
  },
  {
    // Bankroll inicial para snooker (novo esporte, Betfair)
    id: '017_seed_bankroll_snooker',
    up(db) {
      if (!tableExists(db, 'bankroll')) return;
      db.prepare('INSERT OR IGNORE INTO bankroll (sport, initial_banca, current_banca) VALUES (?, 100.0, 100.0)').run('snooker');
    },
  },
  {
    // Timestamp de quando as odds foram fetched — mede latência e permite auditar staleness
    id: '018_tips_odds_fetched_at',
    up(db) {
      addColumnIfMissing(db, 'tips', 'odds_fetched_at', 'odds_fetched_at TEXT');
    },
  },
  {
    // model_version: separa tips do modelo padrão ('v1') vs experimentais ('v2', 'v2_shadow').
    // Usado pelo plano Tennis Vetor 1 — A/B test sem misturar agregados.
    id: '019_tips_model_version',
    up(db) {
      addColumnIfMissing(db, 'tips', 'model_version', `model_version TEXT DEFAULT 'v1'`);
    },
  },
  {
    // Snapshots Dota live pra Vetor 7 — Steam RT vs Pinnacle latency analysis.
    // Captura pareada (Steam RT state + odds Pinnacle dejuiced) a cada N segundos.
    id: '020_dota_live_snapshots',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dota_live_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          captured_at TEXT NOT NULL,
          match_id TEXT NOT NULL,
          team1 TEXT NOT NULL,
          team2 TEXT NOT NULL,
          game_time INTEGER,
          gold_diff INTEGER,
          kills_diff INTEGER,
          radiant_kills INTEGER,
          dire_kills INTEGER,
          model_p1 REAL,
          pinnacle_odds_t1 REAL,
          pinnacle_odds_t2 REAL,
          implied_p1_dejuiced REAL,
          divergence_pp REAL,
          source TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dota_snap_match ON dota_live_snapshots(match_id, captured_at);
        CREATE INDEX IF NOT EXISTS idx_dota_snap_time ON dota_live_snapshots(captured_at);
      `);
    },
  },
  {
    // Vetor 3 — Line shopping cross-bookmaker.
    // Colunas pra registrar qual book tinha melhor preço na hora da tip (pra tracking CLV by-book).
    id: '021_tips_line_shop_cols',
    up(db) {
      addColumnIfMissing(db, 'tips', 'best_book', 'best_book TEXT');
      addColumnIfMissing(db, 'tips', 'best_odd', 'best_odd REAL');
      addColumnIfMissing(db, 'tips', 'pinnacle_odd', 'pinnacle_odd REAL');
      addColumnIfMissing(db, 'tips', 'line_shop_delta_pct', 'line_shop_delta_pct REAL');
    },
  },
  {
    // Oracle's Elixir ingest — player-level rows (position ∈ top/jng/mid/bot/sup).
    // Cobre §2a (KDA individual), §2b (champion pool), §4b (ban/pick por jogador).
    id: '023_oracleselixir_players',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS oracleselixir_players (
          gameid TEXT NOT NULL,
          participantid INTEGER NOT NULL,
          side TEXT,
          position TEXT,
          playerid TEXT,
          playername TEXT,
          teamname TEXT,
          champion TEXT,
          date TEXT,
          league TEXT,
          year INTEGER,
          split TEXT,
          playoffs INTEGER,
          patch TEXT,
          gamelength INTEGER,
          result INTEGER,
          kills INTEGER,
          deaths INTEGER,
          assists INTEGER,
          doublekills INTEGER,
          triplekills INTEGER,
          quadrakills INTEGER,
          pentakills INTEGER,
          damagetochampions INTEGER,
          dpm REAL,
          damageshare REAL,
          wardsplaced INTEGER,
          wardskilled INTEGER,
          visionscore REAL,
          vspm REAL,
          totalgold INTEGER,
          earnedgoldshare REAL,
          totalcs INTEGER,
          cspm REAL,
          goldat10 INTEGER,
          xpat10 INTEGER,
          csat10 INTEGER,
          golddiffat10 INTEGER,
          xpdiffat10 INTEGER,
          csdiffat10 INTEGER,
          goldat15 INTEGER,
          xpat15 INTEGER,
          csat15 INTEGER,
          golddiffat15 INTEGER,
          xpdiffat15 INTEGER,
          csdiffat15 INTEGER,
          ingested_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (gameid, participantid)
        );
        CREATE INDEX IF NOT EXISTS idx_oep_player ON oracleselixir_players(playerid, date);
        CREATE INDEX IF NOT EXISTS idx_oep_playername ON oracleselixir_players(playername, date);
        CREATE INDEX IF NOT EXISTS idx_oep_team_pos ON oracleselixir_players(teamname, position, date);
        CREATE INDEX IF NOT EXISTS idx_oep_champion ON oracleselixir_players(champion, patch);
      `);
    },
  },
  {
    // Oracle's Elixir ingest — dados granulares de partida pro profissional LoL.
    // Uma linha por time por game (2 linhas por gameid). Filtrado com position='team'.
    // Cobre §1d (side), §1g (GD@15/XPD@15/CSD@15), §1h (firsts), §1i (obj rates),
    // §1j (KPM/DPM/WPM/damage), §4 (bans/picks), §3a (patch).
    id: '022_oracleselixir_games',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS oracleselixir_games (
          gameid TEXT NOT NULL,
          side TEXT NOT NULL,
          date TEXT,
          league TEXT,
          year INTEGER,
          split TEXT,
          playoffs INTEGER,
          patch TEXT,
          teamid TEXT,
          teamname TEXT,
          gamelength INTEGER,
          result INTEGER,
          kills INTEGER,
          deaths INTEGER,
          firstblood INTEGER,
          team_kpm REAL,
          ckpm REAL,
          firstdragon INTEGER,
          dragons INTEGER,
          firstherald INTEGER,
          heralds INTEGER,
          void_grubs INTEGER,
          firstbaron INTEGER,
          barons INTEGER,
          firsttower INTEGER,
          towers INTEGER,
          inhibitors INTEGER,
          dpm REAL,
          wpm REAL,
          vspm REAL,
          gspd REAL,
          gpr REAL,
          goldat10 INTEGER,
          xpat10 INTEGER,
          csat10 INTEGER,
          golddiffat10 INTEGER,
          xpdiffat10 INTEGER,
          csdiffat10 INTEGER,
          goldat15 INTEGER,
          xpat15 INTEGER,
          csat15 INTEGER,
          golddiffat15 INTEGER,
          xpdiffat15 INTEGER,
          csdiffat15 INTEGER,
          killsat15 INTEGER,
          deathsat15 INTEGER,
          ban1 TEXT, ban2 TEXT, ban3 TEXT, ban4 TEXT, ban5 TEXT,
          pick1 TEXT, pick2 TEXT, pick3 TEXT, pick4 TEXT, pick5 TEXT,
          ingested_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (gameid, side)
        );
        CREATE INDEX IF NOT EXISTS idx_oe_team_date ON oracleselixir_games(teamname, date);
        CREATE INDEX IF NOT EXISTS idx_oe_league_date ON oracleselixir_games(league, date);
        CREATE INDEX IF NOT EXISTS idx_oe_patch ON oracleselixir_games(patch);
        CREATE INDEX IF NOT EXISTS idx_oe_year_split ON oracleselixir_games(year, split);
      `);
    },
  },
  {
    // Shadow log pra market tips (handicap, total, ace etc). Acumula detecções
    // sem DM — permite backtest retrospectivo de ROI/CLV por market_type.
    id: '024_market_tips_shadow',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS market_tips_shadow (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          match_key TEXT NOT NULL,
          team1 TEXT,
          team2 TEXT,
          league TEXT,
          best_of INTEGER,
          market TEXT NOT NULL,
          line REAL,
          side TEXT,
          label TEXT,
          p_model REAL,
          p_implied REAL,
          odd REAL,
          ev_pct REAL,
          stake_units REAL,
          created_at TEXT DEFAULT (datetime('now')),
          settled_at TEXT,
          result TEXT,
          profit_units REAL,
          meta_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_mt_shadow_sport_created ON market_tips_shadow(sport, created_at);
        CREATE INDEX IF NOT EXISTS idx_mt_shadow_match ON market_tips_shadow(match_key, market, line, side);
        CREATE INDEX IF NOT EXISTS idx_mt_shadow_unsettled ON market_tips_shadow(result, created_at) WHERE result IS NULL;
      `);
    },
  },
  {
    id: '025_market_tips_shadow_admin_dm',
    up(db) {
      if (!tableExists(db, 'market_tips_shadow')) return;
      addColumnIfMissing(db, 'market_tips_shadow', 'admin_dm_sent_at', 'admin_dm_sent_at TEXT');
      db.exec(`CREATE INDEX IF NOT EXISTS idx_mt_shadow_admin_dm ON market_tips_shadow(match_key, market, line, side, admin_dm_sent_at);`);
    },
  },
  {
    id: '026_market_tips_shadow_clv',
    up(db) {
      if (!tableExists(db, 'market_tips_shadow')) return;
      addColumnIfMissing(db, 'market_tips_shadow', 'close_odd', 'close_odd REAL');
      addColumnIfMissing(db, 'market_tips_shadow', 'clv_pct', 'clv_pct REAL');
      addColumnIfMissing(db, 'market_tips_shadow', 'close_captured_at', 'close_captured_at TEXT');
    },
  },
  {
    id: '027_tennis_match_stats',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tennis_match_stats (
          match_id TEXT PRIMARY KEY,
          tour TEXT,
          player1 TEXT,
          player2 TEXT,
          winner TEXT,
          date TEXT,
          surface TEXT,
          tourney_name TEXT,
          best_of INTEGER,
          round TEXT,
          minutes INTEGER,
          p1_ace INTEGER, p1_df INTEGER, p1_svpt INTEGER, p1_1st_in INTEGER, p1_1st_won INTEGER, p1_2nd_won INTEGER, p1_sv_gms INTEGER, p1_bp_saved INTEGER, p1_bp_faced INTEGER,
          p2_ace INTEGER, p2_df INTEGER, p2_svpt INTEGER, p2_1st_in INTEGER, p2_1st_won INTEGER, p2_2nd_won INTEGER, p2_sv_gms INTEGER, p2_bp_saved INTEGER, p2_bp_faced INTEGER,
          p1_rank INTEGER, p2_rank INTEGER,
          score TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_tennis_stats_p1_date ON tennis_match_stats(player1, date);
        CREATE INDEX IF NOT EXISTS idx_tennis_stats_p2_date ON tennis_match_stats(player2, date);
        CREATE INDEX IF NOT EXISTS idx_tennis_stats_date ON tennis_match_stats(date);
      `);
    },
  },
  {
    id: '028_tips_archived_flag',
    up(db) {
      if (!tableExists(db, 'tips')) return;
      addColumnIfMissing(db, 'tips', 'archived', 'archived INTEGER DEFAULT 0');
      // Tips até 2026-04-16 são "contaminadas" (bugs de dedup/Kelly/dados antigos).
      // Marca como arquivadas pra não poluírem dashboard/ROI/métricas.
      db.prepare(`UPDATE tips SET archived = 1 WHERE date(sent_at) <= '2026-04-16'`).run();
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tips_archived_sport ON tips(archived, sport);`);
    },
  },
  {
    // 2026-05-15 Sprint 3: renomeado de '029_dota_hero_stats_extend' →
    // '028a_dota_hero_stats_extend' pra eliminar dup prefix 029 (era 029
    // antes de 028_tips_archived_flag em declaration order + outro 029
    // depois). Backward-compat via _ID_RENAMES em applyMigrations: prod DBs
    // que aplicaram o ID antigo são marcados como already-applied pro novo.
    id: '028a_dota_hero_stats_extend',
    up(db) {
      // Table já existe de versão anterior — adiciona columns faltantes + index.
      if (!tableExists(db, 'dota_hero_stats')) {
        db.exec(`
          CREATE TABLE dota_hero_stats (
            hero_id INTEGER PRIMARY KEY,
            localized_name TEXT,
            primary_attr TEXT,
            roles TEXT,
            pub_pick INTEGER DEFAULT 0,
            pub_win  INTEGER DEFAULT 0,
            pub_winrate REAL,
            pro_pick INTEGER DEFAULT 0,
            pro_win  INTEGER DEFAULT 0,
            pro_ban  INTEGER DEFAULT 0,
            pro_winrate REAL,
            pro_pickban_rate REAL,
            updated_at TEXT DEFAULT (datetime('now'))
          );
        `);
      }
      addColumnIfMissing(db, 'dota_hero_stats', 'attack_type', 'attack_type TEXT');
      addColumnIfMissing(db, 'dota_hero_stats', 'source', "source TEXT DEFAULT 'opendota'");
      db.exec(`CREATE INDEX IF NOT EXISTS idx_dota_hero_stats_name ON dota_hero_stats(localized_name);`);
    },
  },
  {
    id: '029_dota_team_rosters',
    up(db) {
      // Observa account_ids de cada time Dota via /opendota-live.
      // Permite detectar stand-in quando ≥2 dos 5 account_ids não batem com os mais frequentes.
      db.exec(`
        CREATE TABLE IF NOT EXISTS dota_team_rosters (
          team_key TEXT NOT NULL,
          account_id INTEGER NOT NULL,
          games_count INTEGER NOT NULL DEFAULT 1,
          first_seen TEXT NOT NULL DEFAULT (datetime('now')),
          last_seen  TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (team_key, account_id)
        );
        CREATE INDEX IF NOT EXISTS idx_dtr_team ON dota_team_rosters(team_key, games_count DESC);
      `);
    },
  },
  {
    id: '030_league_blocks',
    up(db) {
      // Tabela de bloqueios de liga (auto ou manual). /record-tip consulta antes de
      // aceitar tip; bleed-scanner insere automaticamente quando ROI<-15% n≥20.
      db.exec(`
        CREATE TABLE IF NOT EXISTS league_blocks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          league TEXT NOT NULL,
          reason TEXT,
          threshold_details TEXT,
          blocked_at TEXT NOT NULL DEFAULT (datetime('now')),
          unblocked_at TEXT,
          auto INTEGER NOT NULL DEFAULT 1
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_league_blocks_active
          ON league_blocks(sport, league) WHERE unblocked_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_league_blocks_history
          ON league_blocks(sport, league, blocked_at DESC);
      `);
    },
  },
  {
    id: '032_threshold_adjustments',
    up(db) {
      // Auditoria de ajustes dinâmicos de threshold (EV_min per sport etc) + tabela
      // dynamic_thresholds(sport, key) → value para /record-tip consultar.
      db.exec(`
        CREATE TABLE IF NOT EXISTS dynamic_thresholds (
          sport TEXT NOT NULL,
          key TEXT NOT NULL,
          value REAL NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_by TEXT,
          PRIMARY KEY (sport, key)
        );
        CREATE TABLE IF NOT EXISTS threshold_adjustments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          key TEXT NOT NULL,
          prev_value REAL,
          new_value REAL NOT NULL,
          reason TEXT,
          details TEXT,
          applied_at TEXT NOT NULL DEFAULT (datetime('now')),
          auto INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_threshold_adj_history ON threshold_adjustments(sport, key, applied_at DESC);
      `);
    },
  },
  {
    id: '033_split_esports_bankroll_lol_dota',
    up(db) {
      // Pós-split LoL/Dota (Abr/2026): se ambos lol e dota2 já foram seeded com
      // valores default independentes (R$100 cada) ao lado de esports legado, o total
      // fica inflado (esports+lol+dota2 = R$300). Divide esports ao meio nos novos
      // buckets e zera a row esports — tips com sport='esports' ficam no DB (histórico
      // preservado) mas não contam mais pra banca.
      const esp = db.prepare("SELECT initial_banca, current_banca FROM bankroll WHERE sport='esports'").get();
      const lol = db.prepare("SELECT initial_banca FROM bankroll WHERE sport='lol'").get();
      const dota = db.prepare("SELECT initial_banca FROM bankroll WHERE sport='dota2'").get();
      // Safety: só executa quando as 3 rows existem E esports tem valor positivo.
      // Fresh installs ou setups customizados (lol/dota2 já ajustados manualmente) não
      // são afetados — a migration aborta sem alteração.
      if (!esp || !lol || !dota) return;
      const espInit = Number(esp.initial_banca) || 0;
      if (espInit <= 0) return;
      const espCurr = Number(esp.current_banca) || espInit;
      const initHalf = espInit / 2;
      const currHalf = espCurr / 2;
      db.prepare("UPDATE bankroll SET initial_banca=?, current_banca=?, updated_at=datetime('now') WHERE sport='lol'").run(initHalf, currHalf);
      db.prepare("UPDATE bankroll SET initial_banca=?, current_banca=?, updated_at=datetime('now') WHERE sport='dota2'").run(initHalf, currHalf);
      db.prepare("UPDATE bankroll SET initial_banca=0, current_banca=0, updated_at=datetime('now') WHERE sport='esports'").run();
    },
  },
  {
    id: '034_bump_lol_dota_bankroll_min',
    up(db) {
      // Post-split (033): lol/dota2 ficaram com R$50 cada (metade de esports=R$100).
      // Banca <R$100 = thresholds "small" (BLOCK 45%/SHADOW 28%) mas 1 loss de 2u já
      // gera ~36% DD. Bumping pra min R$150 cada: sai de "small", usa thresholds big
      // (BLOCK 35%/SHADOW 20%/REVIEW 12%) compatíveis com variance real.
      // Preserve cumulative profit adicionando delta a ambos initial e current.
      const MIN_INITIAL = 150;
      for (const sport of ['lol', 'dota2']) {
        const r = db.prepare('SELECT initial_banca, current_banca FROM bankroll WHERE sport=?').get(sport);
        if (!r) continue;
        const currentInit = Number(r.initial_banca) || 0;
        if (currentInit >= MIN_INITIAL) continue;
        const delta = MIN_INITIAL - currentInit;
        const newCurrent = Number(r.current_banca || 0) + delta;
        db.prepare("UPDATE bankroll SET initial_banca=?, current_banca=?, updated_at=datetime('now') WHERE sport=?").run(MIN_INITIAL, newCurrent, sport);
      }
    },
  },
  {
    id: '035_rebuild_tip_reais_baseline_uv',
    up(db) {
      // Pre-034 settlement usava bk.current_banca/100 como unit_value (drifting por DD).
      // Agora usamos baseline global (R$9 pra baseline R$900). Rebuild stake_reais/
      // profit_reais pra todas tips settadas usando unit_value canônico — alinha stored
      // values com o que /overall-summary, /roi, guardian recomputam on-the-fly.
      // Depois sync bankroll.current_banca via SUM(profit_reais) por sport.
      const blRow = db.prepare("SELECT value FROM settings WHERE key = 'baseline'").get();
      let uv = 9; // fallback se settings vazio
      if (blRow?.value) {
        try {
          const parsed = JSON.parse(blRow.value);
          const amount = Number(parsed.amount || 0);
          const unitPct = Number(parsed.unit_pct || 1);
          if (amount > 0 && unitPct > 0) uv = (amount * unitPct) / 100 / 100;
          if (!uv || uv <= 0) uv = 9;
        } catch (_) {}
      }
      const tips = db.prepare(`
        SELECT id, stake, odds, result FROM tips
        WHERE result IN ('win','loss','push','void')
          AND (archived IS NULL OR archived = 0)
      `).all();
      const stmt = db.prepare(`UPDATE tips SET stake_reais = ?, profit_reais = ? WHERE id = ?`);
      for (const t of tips) {
        const stakeU = parseFloat(String(t.stake || '0').replace(/u/i, '')) || 0;
        if (!stakeU) continue;
        const odds = parseFloat(t.odds) || 1;
        const newStakeR = +(stakeU * uv).toFixed(2);
        let newProfitR = 0;
        if (t.result === 'win') newProfitR = +(stakeU * (odds - 1) * uv).toFixed(2);
        else if (t.result === 'loss') newProfitR = +(-stakeU * uv).toFixed(2);
        stmt.run(newStakeR, newProfitR, t.id);
      }
      // Resync bankroll.current_banca por sport
      const sports = db.prepare(`SELECT sport, initial_banca FROM bankroll`).all();
      for (const bk of sports) {
        const p = db.prepare(`SELECT COALESCE(SUM(profit_reais), 0) AS p FROM tips WHERE sport=? AND result IN ('win','loss','push','void') AND (archived IS NULL OR archived = 0)`).get(bk.sport);
        const newCurrent = +(Number(bk.initial_banca || 0) + Number(p?.p || 0)).toFixed(2);
        db.prepare("UPDATE bankroll SET current_banca=?, updated_at=datetime('now') WHERE sport=?").run(newCurrent, bk.sport);
      }
    },
  },
  {
    id: '036_resync_bankroll_with_esports_reclassify',
    up(db) {
      // 035 syncou via SUM(profit WHERE sport=bk.sport) — tips legadas sport='esports'
      // (que são LoL/Dota historicamente) ficaram órfãs. Aqui reclassifica por
      // match_id/event_name e distribui nos buckets lol/dota2 corretos.
      const allSettled = db.prepare(`
        SELECT sport, profit_reais, match_id, event_name FROM tips
        WHERE (archived IS NULL OR archived = 0) AND COALESCE(is_shadow, 0) = 0
          AND result IN ('win','loss','push','void')
      `).all();
      const profitBySport = {};
      for (const t of allSettled) {
        const p = Number(t.profit_reais || 0);
        let sp = t.sport;
        if (sp === 'esports') {
          const mid = String(t.match_id || '');
          const ev = String(t.event_name || '').toLowerCase();
          sp = (mid.startsWith('dota2_') || ev.includes('dota')) ? 'dota2' : 'lol';
        }
        profitBySport[sp] = (profitBySport[sp] || 0) + p;
      }
      const rows = db.prepare('SELECT sport, initial_banca FROM bankroll').all();
      for (const bk of rows) {
        const init = Number(bk.initial_banca || 0);
        const profit = profitBySport[bk.sport] || 0;
        const newCurrent = +(init + profit).toFixed(2);
        db.prepare("UPDATE bankroll SET current_banca=?, updated_at=datetime('now') WHERE sport=?").run(newCurrent, bk.sport);
      }
    },
  },
  {
    id: '037_revert_lol_dota_bankroll_bump',
    up(db) {
      // Migration 034 bumpou lol/dota2 initial pra R$150 (+R$100 delta) e somou R$100
      // em current_banca — isso mascarava o prejuízo real. Dashboard mostrava
      // banca crescendo quando performance dos bots foi negativa.
      //
      // Revert: volta lol/dota2 pra initial R$50 (post-033, metade de esports legado).
      // Current_banca recomputa via initial + SUM(profit_reclassificado) — reflete
      // resultado verdadeiro (pode ser negativo se perdas excedem allocation original).
      //
      // Trade-off: lol/dota2 voltam pra "banca pequena" no guardian (thresholds frouxos).
      // Se user quiser mais buffer, deposita via /split-bankroll 300 confirm.
      const allSettled = db.prepare(`
        SELECT sport, profit_reais, match_id, event_name FROM tips
        WHERE (archived IS NULL OR archived = 0) AND COALESCE(is_shadow, 0) = 0
          AND result IN ('win','loss','push','void')
      `).all();
      const profitBySport = {};
      for (const t of allSettled) {
        const p = Number(t.profit_reais || 0);
        let sp = t.sport;
        if (sp === 'esports') {
          const mid = String(t.match_id || '');
          const ev = String(t.event_name || '').toLowerCase();
          sp = (mid.startsWith('dota2_') || ev.includes('dota')) ? 'dota2' : 'lol';
        }
        profitBySport[sp] = (profitBySport[sp] || 0) + p;
      }
      const REVERTED_INITIAL = 50;
      for (const sport of ['lol', 'dota2']) {
        const profit = profitBySport[sport] || 0;
        const newCurrent = +(REVERTED_INITIAL + profit).toFixed(2);
        db.prepare("UPDATE bankroll SET initial_banca=?, current_banca=?, updated_at=datetime('now') WHERE sport=?").run(REVERTED_INITIAL, newCurrent, sport);
      }
    },
  },
  {
    id: '038_final_full_rebuild_alignment',
    up(db) {
      // Rebuild final (belt-and-suspenders) pra garantir alinhamento total pós-037:
      // 1. Recomputa stake_reais/profit_reais com baseline.unit_value global (canônico)
      // 2. Reclassifica esports→lol/dota2 no profitBySport
      // 3. Resync TODAS bankroll.current_banca = initial + profit_reclassificado
      // User pediu "ajuste todas tips liquidadas pra refletir novo bankroll" — aqui fica.
      const blRow = db.prepare("SELECT value FROM settings WHERE key = 'baseline'").get();
      let uv = 9;
      if (blRow?.value) {
        try {
          const parsed = JSON.parse(blRow.value);
          const amount = Number(parsed.amount || 0);
          const unitPct = Number(parsed.unit_pct || 1);
          if (amount > 0 && unitPct > 0) uv = (amount * unitPct) / 100 / 100;
          if (!uv || uv <= 0) uv = 9;
        } catch (_) {}
      }
      // Step 1: rebuild stake_reais/profit_reais
      const tips = db.prepare(`
        SELECT id, stake, odds, result FROM tips
        WHERE result IN ('win','loss','push','void')
          AND (archived IS NULL OR archived = 0)
      `).all();
      const updStmt = db.prepare(`UPDATE tips SET stake_reais = ?, profit_reais = ? WHERE id = ?`);
      for (const t of tips) {
        const stakeU = parseFloat(String(t.stake || '0').replace(/u/i, '')) || 0;
        if (!stakeU) continue;
        const odds = parseFloat(t.odds) || 1;
        const newStakeR = +(stakeU * uv).toFixed(2);
        let newProfitR = 0;
        if (t.result === 'win') newProfitR = +(stakeU * (odds - 1) * uv).toFixed(2);
        else if (t.result === 'loss') newProfitR = +(-stakeU * uv).toFixed(2);
        updStmt.run(newStakeR, newProfitR, t.id);
      }
      // Step 2 + 3: reclassifica esports→lol/dota2 e resync bankroll.current_banca
      const allSettled = db.prepare(`
        SELECT sport, profit_reais, match_id, event_name FROM tips
        WHERE (archived IS NULL OR archived = 0) AND COALESCE(is_shadow, 0) = 0
          AND result IN ('win','loss','push','void')
      `).all();
      const profitBySport = {};
      for (const t of allSettled) {
        const p = Number(t.profit_reais || 0);
        let sp = t.sport;
        if (sp === 'esports') {
          const mid = String(t.match_id || '');
          const ev = String(t.event_name || '').toLowerCase();
          sp = (mid.startsWith('dota2_') || ev.includes('dota')) ? 'dota2' : 'lol';
        }
        profitBySport[sp] = (profitBySport[sp] || 0) + p;
      }
      const bankrolls = db.prepare('SELECT sport, initial_banca FROM bankroll').all();
      for (const bk of bankrolls) {
        const init = Number(bk.initial_banca || 0);
        const profit = profitBySport[bk.sport] || 0;
        const newCurrent = +(init + profit).toFixed(2);
        db.prepare("UPDATE bankroll SET current_banca=?, updated_at=datetime('now') WHERE sport=?").run(newCurrent, bk.sport);
      }
    },
  },
  {
    id: '039_per_sport_unit_model_reset_initial',
    up(db) {
      // Switch pra modelo per-sport unit (Abr/2026-III).
      // Cada sport tem initial_banca = R$100 (1u = R$1 na zona normal ±20%).
      // esports bucket fica em 0 (legacy, não usado pra novas tips).
      const STANDARD_INITIAL = 100;
      const sports = ['lol', 'dota2', 'mma', 'tennis', 'football', 'cs', 'valorant', 'darts', 'snooker', 'tabletennis'];
      for (const sp of sports) {
        const r = db.prepare('SELECT initial_banca FROM bankroll WHERE sport=?').get(sp);
        if (!r) {
          db.prepare("INSERT INTO bankroll (sport, initial_banca, current_banca, updated_at) VALUES (?, ?, ?, datetime('now'))").run(sp, STANDARD_INITIAL, STANDARD_INITIAL);
        } else if (Number(r.initial_banca) !== STANDARD_INITIAL) {
          db.prepare("UPDATE bankroll SET initial_banca=?, updated_at=datetime('now') WHERE sport=?").run(STANDARD_INITIAL, sp);
        }
      }
      // Esports legacy: garante init=0 current=0 (não conta no total)
      db.prepare("UPDATE bankroll SET initial_banca=0, current_banca=0, updated_at=datetime('now') WHERE sport='esports'").run();
    },
  },
  {
    id: '040_rebuild_tips_with_per_sport_unit_tiers',
    up(db) {
      // Rebuild cronológico: pra cada sport, itera tips settled em ordem e
      // recompute stake_reais/profit_reais usando tier unit baseado em ratio
      // runningBanca/initialBanca, atualizando runningBanca após cada tip.
      // Tips legacy sport='esports' são reclassificadas em lol/dota2.
      let getSportUnitValue;
      try {
        ({ getSportUnitValue } = require('../lib/sport-unit'));
      } catch (e) {
        getSportUnitValue = function(current, initial = 100) {
          if (!current || current <= 0) return 0.50;
          const r = current / (initial || 100);
          if (r >= 3.0) return 3.0;
          if (r >= 2.0) return 2.0;
          if (r >= 1.5) return 1.5;
          if (r >= 1.2) return 1.2;
          if (r >= 0.8) return 1.0;
          if (r >= 0.6) return 0.8;
          if (r >= 0.4) return 0.6;
          return 0.5;
        };
      }
      const sports = ['lol', 'dota2', 'mma', 'tennis', 'football', 'cs', 'valorant', 'darts', 'snooker', 'tabletennis'];
      const updStmt = db.prepare(`UPDATE tips SET stake_reais = ?, profit_reais = ? WHERE id = ?`);
      for (const sport of sports) {
        const bk = db.prepare('SELECT initial_banca FROM bankroll WHERE sport=?').get(sport);
        if (!bk) continue;
        const initial = Number(bk.initial_banca) || 100;
        const extraSql = sport === 'dota2'
          ? " OR (sport = 'esports' AND (match_id LIKE 'dota2_%' OR LOWER(COALESCE(event_name,'')) LIKE '%dota%'))"
          : sport === 'lol'
            ? " OR (sport = 'esports' AND match_id NOT LIKE 'dota2_%' AND LOWER(COALESCE(event_name,'')) NOT LIKE '%dota%')"
            : "";
        const sportTips = db.prepare(`
          SELECT id, sport, stake, odds, result, sent_at, settled_at, match_id, event_name
          FROM tips
          WHERE (archived IS NULL OR archived = 0)
            AND COALESCE(is_shadow, 0) = 0
            AND result IN ('win','loss','push','void')
            AND (sport = ?${extraSql})
          ORDER BY COALESCE(settled_at, sent_at) ASC, id ASC
        `).all(sport);
        let runningBanca = initial;
        for (const t of sportTips) {
          const stakeU = parseFloat(String(t.stake || '0').replace(/u/i, '')) || 0;
          if (!stakeU) continue;
          const odds = parseFloat(t.odds) || 1;
          const uv = getSportUnitValue(runningBanca, initial);
          const newStakeR = +(stakeU * uv).toFixed(2);
          let newProfitR = 0;
          if (t.result === 'win')  newProfitR = +(stakeU * (odds - 1) * uv).toFixed(2);
          else if (t.result === 'loss') newProfitR = +(-stakeU * uv).toFixed(2);
          updStmt.run(newStakeR, newProfitR, t.id);
          runningBanca = +(runningBanca + newProfitR).toFixed(2);
        }
        db.prepare("UPDATE bankroll SET current_banca=?, updated_at=datetime('now') WHERE sport=?").run(runningBanca, sport);
      }
    },
  },
  {
    id: '042_archive_fuzzy_duplicates_and_resync',
    up(db) {
      // Após migrations 039/040 rebuild per-sport tier, bankroll sum conta tips
      // duplicadas (legacy sport='esports' match_id='X' + novo sport='dota2' match_id='dota2_X').
      // Dashboard display colapsa via fuzzy dedup JS mas bankroll não → gap entre hero e tips.
      // Fix: arquiva fuzzy dupes no DB (mesma chave teams+odd+stake+date dentro de bucket),
      // depois rerun sync bankroll pra refletir apenas tips ativas.
      const tips = db.prepare(`
        SELECT id, sport, participant1, participant2, tip_participant, odds, stake,
               sent_at, match_id, event_name, result, profit_reais
        FROM tips
        WHERE (archived IS NULL OR archived = 0)
          AND result IN ('win','loss','push','void')
        ORDER BY id ASC
      `).all();
      const normStr = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const bucketFor = (t) => {
        const sp = t.sport;
        if (sp === 'esports' || sp === 'lol' || sp === 'dota2' || sp === 'dota') {
          const mid = String(t.match_id || '');
          const ev = String(t.event_name || '').toLowerCase();
          if (mid.startsWith('dota2_') || ev.includes('dota')) return 'dota2_bucket';
          return 'lol_bucket';
        }
        if (sp === 'mma') return 'mma_bucket';
        return sp;
      };
      const groups = new Map();
      for (const t of tips) {
        const day = String(t.sent_at || '').slice(0, 10);
        const key = [
          bucketFor(t),
          normStr(t.participant1),
          normStr(t.participant2),
          normStr(t.tip_participant),
          String(t.odds || ''),
          String(t.stake || ''),
          day,
        ].join('|');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(t);
      }
      const archStmt = db.prepare(`UPDATE tips SET archived = 1 WHERE id = ?`);
      for (const [, arr] of groups) {
        if (arr.length <= 1) continue;
        arr.sort((a, b) => a.id - b.id);
        const keep = arr[arr.length - 1].id;
        for (const t of arr) {
          if (t.id !== keep) archStmt.run(t.id);
        }
      }

      // Resync bankroll.current_banca usando tips não-archived reclassificadas.
      const liveTips = db.prepare(`
        SELECT sport, profit_reais, match_id, event_name FROM tips
        WHERE (archived IS NULL OR archived = 0) AND COALESCE(is_shadow, 0) = 0
          AND result IN ('win','loss','push','void')
      `).all();
      const profitBySport = {};
      for (const t of liveTips) {
        const p = Number(t.profit_reais || 0);
        let sp = t.sport;
        if (sp === 'esports') {
          const mid = String(t.match_id || '');
          const ev = String(t.event_name || '').toLowerCase();
          sp = (mid.startsWith('dota2_') || ev.includes('dota')) ? 'dota2' : 'lol';
        }
        profitBySport[sp] = (profitBySport[sp] || 0) + p;
      }
      const bankrolls = db.prepare('SELECT sport, initial_banca FROM bankroll').all();
      for (const bk of bankrolls) {
        const init = Number(bk.initial_banca || 0);
        const profit = profitBySport[bk.sport] || 0;
        const newCurrent = +(init + profit).toFixed(2);
        db.prepare("UPDATE bankroll SET current_banca=?, updated_at=datetime('now') WHERE sport=?").run(newCurrent, bk.sport);
      }
    },
  },
  {
    id: '041_sync_baseline_amount_to_sum_initials',
    up(db) {
      // Pós modelo per-sport (039/040): soma de initial_banca dos sports ativos é
      // R$1000 (10 sports × R$100), mas settings.baseline stale em R$900 (de 16/04
      // quando era unit global). Atualiza bankroll_baseline_amount pra sum(initial_banca).
      // Keys separadas — NÃO JSON 'baseline' (getBaseline() lê keys separadas).
      const sumRow = db.prepare(`SELECT COALESCE(SUM(initial_banca), 0) AS total FROM bankroll WHERE sport != 'esports'`).get();
      const newAmount = Number(sumRow?.total || 0);
      if (newAmount <= 0) return;
      db.prepare(`INSERT INTO settings (key, value) VALUES ('bankroll_baseline_amount', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(newAmount));
    },
  },
  {
    id: '043_force_rebuild_per_sport_tier_v2',
    up(db) {
      // Migration 040/042 podem ter rodado em versão antiga ou com bug silencioso
      // (schema_migrations marca applied mesmo se não fez nada útil). Este ID novo
      // força re-execução do rebuild completo + archive dupes + resync bankrolls.
      //
      // Combina 039 (init=100), 040 (rebuild tier), 042 (archive fuzzy), 041 (baseline).
      // Idempotente por natureza: roda cronológico, resultado determinístico.
      let getSportUnitValue;
      try {
        ({ getSportUnitValue } = require('../lib/sport-unit'));
      } catch (e) {
        getSportUnitValue = function(current, initial = 100) {
          if (!current || current <= 0) return 0.50;
          const r = current / (initial || 100);
          if (r >= 3.0) return 3.0;
          if (r >= 2.0) return 2.0;
          if (r >= 1.5) return 1.5;
          if (r >= 1.2) return 1.2;
          if (r >= 0.8) return 1.0;
          if (r >= 0.6) return 0.8;
          if (r >= 0.4) return 0.6;
          return 0.5;
        };
      }

      // Step 1: force initial=R$100 em todos sports ativos, esports=0
      const STANDARD_INITIAL = 100;
      const sports = ['lol', 'dota2', 'mma', 'tennis', 'football', 'cs', 'valorant', 'darts', 'snooker', 'tabletennis'];
      for (const sp of sports) {
        const r = db.prepare('SELECT initial_banca FROM bankroll WHERE sport=?').get(sp);
        if (!r) {
          db.prepare("INSERT INTO bankroll (sport, initial_banca, current_banca, updated_at) VALUES (?, ?, ?, datetime('now'))").run(sp, STANDARD_INITIAL, STANDARD_INITIAL);
        } else {
          db.prepare("UPDATE bankroll SET initial_banca=?, updated_at=datetime('now') WHERE sport=?").run(STANDARD_INITIAL, sp);
        }
      }
      db.prepare("UPDATE bankroll SET initial_banca=0, current_banca=0 WHERE sport='esports'").run();

      // Step 2: archive fuzzy duplicatas ANTES de rebuild (pra rebuild não contar dupes)
      const allTips = db.prepare(`
        SELECT id, sport, participant1, participant2, tip_participant, odds, stake,
               sent_at, match_id, event_name, result
        FROM tips
        WHERE (archived IS NULL OR archived = 0)
          AND result IN ('win','loss','push','void')
        ORDER BY id ASC
      `).all();
      const normStr = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const bucketFor = (t) => {
        const sp = t.sport;
        if (sp === 'esports' || sp === 'lol' || sp === 'dota2' || sp === 'dota') {
          const mid = String(t.match_id || '');
          const ev = String(t.event_name || '').toLowerCase();
          return (mid.startsWith('dota2_') || ev.includes('dota')) ? 'dota2_bucket' : 'lol_bucket';
        }
        if (sp === 'mma') return 'mma_bucket';
        return sp;
      };
      const groups = new Map();
      for (const t of allTips) {
        const day = String(t.sent_at || '').slice(0, 10);
        const key = [bucketFor(t), normStr(t.participant1), normStr(t.participant2), normStr(t.tip_participant), String(t.odds || ''), String(t.stake || ''), day].join('|');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(t);
      }
      const archStmt = db.prepare(`UPDATE tips SET archived = 1 WHERE id = ?`);
      let archivedCount = 0;
      for (const [, arr] of groups) {
        if (arr.length <= 1) continue;
        arr.sort((a, b) => a.id - b.id);
        const keep = arr[arr.length - 1].id;
        for (const t of arr) {
          if (t.id !== keep) { archStmt.run(t.id); archivedCount++; }
        }
      }

      // Step 3: rebuild cronológico stake_reais/profit_reais com tier unit per-sport
      const updStmt = db.prepare(`UPDATE tips SET stake_reais = ?, profit_reais = ? WHERE id = ?`);
      for (const sport of sports) {
        const initial = STANDARD_INITIAL;
        const extraSql = sport === 'dota2'
          ? " OR (sport = 'esports' AND (match_id LIKE 'dota2_%' OR LOWER(COALESCE(event_name,'')) LIKE '%dota%'))"
          : sport === 'lol'
            ? " OR (sport = 'esports' AND match_id NOT LIKE 'dota2_%' AND LOWER(COALESCE(event_name,'')) NOT LIKE '%dota%')"
            : "";
        const sportTips = db.prepare(`
          SELECT id, stake, odds, result FROM tips
          WHERE (archived IS NULL OR archived = 0)
            AND COALESCE(is_shadow, 0) = 0
            AND result IN ('win','loss','push','void')
            AND (sport = ?${extraSql})
          ORDER BY COALESCE(settled_at, sent_at) ASC, id ASC
        `).all(sport);
        let runningBanca = initial;
        for (const t of sportTips) {
          const stakeU = parseFloat(String(t.stake || '0').replace(/u/i, '')) || 0;
          if (!stakeU) continue;
          const odds = parseFloat(t.odds) || 1;
          const uv = getSportUnitValue(runningBanca, initial);
          const newStakeR = +(stakeU * uv).toFixed(2);
          let newProfitR = 0;
          if (t.result === 'win')  newProfitR = +(stakeU * (odds - 1) * uv).toFixed(2);
          else if (t.result === 'loss') newProfitR = +(-stakeU * uv).toFixed(2);
          updStmt.run(newStakeR, newProfitR, t.id);
          runningBanca = +(runningBanca + newProfitR).toFixed(2);
        }
        db.prepare("UPDATE bankroll SET current_banca=?, updated_at=datetime('now') WHERE sport=?").run(runningBanca, sport);
      }

      // Step 4: update settings baseline amount = SUM(initial_banca) ativos.
      // IMPORTANT: getBaseline() lê keys separadas ('bankroll_baseline_amount', etc),
      // não JSON 'baseline'. Migration 041 tinha bug escrevendo no key errado.
      const sumRow = db.prepare(`SELECT COALESCE(SUM(initial_banca), 0) AS total FROM bankroll WHERE sport != 'esports'`).get();
      const newAmount = Number(sumRow?.total || 0);
      if (newAmount > 0) {
        db.prepare(`INSERT INTO settings (key, value) VALUES ('bankroll_baseline_amount', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(newAmount));
        db.prepare(`INSERT INTO settings (key, value) VALUES ('bankroll_unit_pct', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
        // Date: mantém se já existe, senão seta hoje.
        const existingDate = db.prepare(`SELECT value FROM settings WHERE key = 'bankroll_baseline_date'`).get();
        if (!existingDate?.value) {
          db.prepare(`INSERT INTO settings (key, value) VALUES ('bankroll_baseline_date', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(new Date().toISOString().slice(0, 10));
        }
      }
    },
  },
  {
    id: '044_fix_baseline_settings_key',
    up(db) {
      // Migrations 041/043 escreviam baseline em key 'baseline' (JSON) mas getBaseline()
      // lê de 'bankroll_baseline_amount' (key separada). Bug silencioso — baseline R$900
      // ficou stale. Este migration sincroniza.
      const sumRow = db.prepare(`SELECT COALESCE(SUM(initial_banca), 0) AS total FROM bankroll WHERE sport != 'esports'`).get();
      const newAmount = Number(sumRow?.total || 0);
      if (newAmount > 0) {
        db.prepare(`INSERT INTO settings (key, value) VALUES ('bankroll_baseline_amount', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(newAmount));
      }
      // Cleanup: remove key 'baseline' JSON legacy se existir (não usada).
      db.prepare(`DELETE FROM settings WHERE key = 'baseline'`).run();
    },
  },
  {
    id: '045_league_blocklist_persistence',
    up(db) {
      // Persistência do league blocklist (antes runtime-only em bot.js _leagueBlocklist).
      // Bot.js lê no startup → reconstitui Set + Map; escreve em cada mutação (block/unblock/auto).
      // Server.js lê pra expor endpoint /league-blocklist (dashboard consumo).
      db.exec(`
        CREATE TABLE IF NOT EXISTS league_blocklist (
          entry TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          reason TEXT,
          roi_pct REAL,
          clv_pct REAL,
          n_tips INTEGER,
          created_at INTEGER NOT NULL,
          cooldown_until INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_league_blocklist_source ON league_blocklist(source);
      `);
    },
  },
  {
    id: '046_dota_team_stats',
    up(db) {
      // Dota2 pro team aggregate stats via OpenDota /api/teams.
      // Populado por scripts/sync-opendota-team-stats.js (cron diário).
      // Consumido por extract-esports-features.js quando GAME=dota2 → adiciona
      //   {rating_diff, wr_diff, games_diff, has_team_stats} ao training.
      db.exec(`
        CREATE TABLE IF NOT EXISTS dota_team_stats (
          team_id INTEGER PRIMARY KEY,
          name TEXT,
          tag TEXT,
          rating REAL,
          wins INTEGER DEFAULT 0,
          losses INTEGER DEFAULT 0,
          wr REAL,
          last_match_time INTEGER,
          updated_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dota_team_name ON dota_team_stats(LOWER(name));
        CREATE INDEX IF NOT EXISTS idx_dota_team_tag ON dota_team_stats(LOWER(tag));
      `);
    },
  },
  {
    id: '047_tips_current_stake',
    up(db) {
      // Adiciona tips.current_stake (era ALTER TABLE inline em server.js que não
      // rodava em contextos que só chamam migrations, crashando initDatabase).
      try { db.exec("ALTER TABLE tips ADD COLUMN current_stake TEXT"); } catch (_) { /* já existe */ }
    },
  },
  {
    id: '050_market_tips_runtime_state',
    up(db) {
      // Runtime overrides pra market tips DM. Quando shadow detecta leak
      // (CLV<cutoff + n≥cutoff), auto-insere entry pra DESATIVAR o DM real
      // mesmo que SPORT_MARKET_TIPS_ENABLED=true.
      // Auto-remove quando CLV recupera ≥0%.
      db.exec(`
        CREATE TABLE IF NOT EXISTS market_tips_runtime_state (
          sport TEXT NOT NULL,
          market TEXT NOT NULL,
          disabled INTEGER NOT NULL DEFAULT 0,
          source TEXT,           -- 'auto_clv_leak' | 'manual'
          reason TEXT,
          clv_pct REAL,
          clv_n INTEGER,
          roi_pct REAL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (sport, market)
        );
      `);
    },
  },
  {
    id: '049_cs_team_stats',
    up(db) {
      // CS2 pro team aggregate stats via HLTV scraping (lib/hltv.js + HLTV_PROXY_BASE).
      // Populado por scripts/sync-hltv-cs-teams.js (cron diário).
      // Consumido por extract-esports-features.js quando GAME='cs' → adiciona
      //   cs_rank_diff, cs_points_diff, cs_recent_wr_diff, cs_streak_diff,
      //   cs_days_idle_diff, has_cs_team_stats ao training.
      db.exec(`
        CREATE TABLE IF NOT EXISTS cs_team_stats (
          team_id INTEGER PRIMARY KEY,
          name TEXT,
          slug TEXT,
          ranking INTEGER,                -- HLTV global rank (lower = better)
          ranking_points INTEGER,
          recent_n INTEGER DEFAULT 0,
          recent_wr REAL,
          win_streak_current INTEGER DEFAULT 0,
          last_match_date INTEGER,        -- unix timestamp
          updated_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_cs_team_name ON cs_team_stats(LOWER(name));
        CREATE INDEX IF NOT EXISTS idx_cs_team_slug ON cs_team_stats(slug);
        CREATE INDEX IF NOT EXISTS idx_cs_team_ranking ON cs_team_stats(ranking);
      `);
    },
  },
  {
    id: '048_dota_team_rolling_stats',
    up(db) {
      // Extende dota_team_stats com rolling aggregates 30d via /api/teams/{id}/matches.
      // Features orthogonais ao Elo: kill_margin, duration, recent_form, streak, days_idle.
      // Populado por scripts/sync-opendota-team-stats.js --deep flag.
      const cols = [
        "recent_n INTEGER DEFAULT 0",           // matches contabilizados (last 30d)
        "recent_wr REAL",                        // WR últimos 30d
        "avg_kill_margin REAL",                  // team_score - opp_score avg
        "avg_duration_sec REAL",                 // match length avg
        "win_streak_current INTEGER DEFAULT 0",  // +N wins, -N losses em série atual
        "days_since_last INTEGER",               // dias desde último match
      ];
      for (const col of cols) {
        try { db.exec(`ALTER TABLE dota_team_stats ADD COLUMN ${col}`); } catch (_) { /* já existe */ }
      }
    },
  },
  {
    id: '051_market_tips_runtime_state_side',
    up(db) {
      // Adiciona coluna `side` pra granularidade do mt-guard — permite desabilitar
      // apenas (market, side) específico em vez do market inteiro.
      // Ex: handicapSets|away com ROI -13.5% desabilitado, mas handicapSets|home
      // com ROI +48.8% continua ativo.
      try { db.exec("ALTER TABLE market_tips_runtime_state ADD COLUMN side TEXT"); } catch (_) { /* já existe */ }
      // PRIMARY KEY antigo era (sport, market) — insert com side=NULL duplicado falhava.
      // Deixar como está: queries distinguem via `side IS NULL` e `INSERT OR REPLACE`
      // usa row_id implicit quando há conflito. Pra ficar robusto, cria índice único:
      try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_mt_runtime_sport_market_side ON market_tips_runtime_state(sport, market, COALESCE(side, ''))"); } catch (_) {}
    },
  },
  {
    id: '052_odds_bucket_blocklist',
    up(db) {
      // Persistência do auto-guard de bucket de odds. Espelha league_blocklist:
      //   entry = "sport:MIN-MAX" (ex: "lol:3.00-99.00") ou "*:MIN-MAX" (cross-sport)
      //   source: 'auto' | 'manual' | 'env' | 'cooldown'
      // Avaliado em runOddsBucketGuardCycle (12h cron). DM admin em block/restore.
      db.exec(`
        CREATE TABLE IF NOT EXISTS odds_bucket_blocklist (
          entry TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          reason TEXT,
          roi_pct REAL,
          clv_pct REAL,
          n_tips INTEGER,
          created_at INTEGER NOT NULL,
          cooldown_until INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_odds_bucket_source ON odds_bucket_blocklist(source);
      `);
    },
  },
  {
    id: '053_gates_runtime_state_and_epoch',
    up(db) {
      // Auto-tune persistence pra pre-match EV bonus + max stake cap. Mesmo
      // shape do league/bucket blocklist (auto + manual). runGatesAutoTuneCycle
      // popula via cron 12h.
      db.exec(`
        CREATE TABLE IF NOT EXISTS gates_runtime_state (
          sport TEXT NOT NULL,
          gate_key TEXT NOT NULL,
          value REAL NOT NULL,
          source TEXT NOT NULL,
          reason TEXT,
          evidence TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (sport, gate_key)
        );
      `);
      // Epoch tracking — captura git SHA + snapshot de env vars relevantes
      // no momento do insert pra permitir filtro por regime sem mistura.
      try { db.exec("ALTER TABLE tips ADD COLUMN code_sha TEXT"); } catch (_) {}
      try { db.exec("ALTER TABLE tips ADD COLUMN gate_state TEXT"); } catch (_) {}
      try { db.exec("CREATE INDEX IF NOT EXISTS idx_tips_code_sha ON tips(code_sha)"); } catch (_) {}
    },
  },
  {
    id: '054_mt_shadow_is_live_and_stake_backfill',
    up(db) {
      if (!tableExists(db, 'market_tips_shadow')) return;
      // is_live flag — caller passa quando match já está live no momento da scan.
      // Permite separar performance pre-match vs in-play (regimes diferentes).
      addColumnIfMissing(db, 'market_tips_shadow', 'is_live', 'is_live INTEGER DEFAULT 0');
      // Backfill stake_units NULL com Kelly fracionário. Histórico tem 100% NULL
      // em LoL/Dota/CS/Tennis (callers não passavam stakeUnits). ROI atual usa
      // COALESCE(stake_units, 1) = flat 1u, perdendo visibilidade Kelly-weighted.
      // Mesma fórmula de _defaultKellyStake (frac 0.10, cap 2u, bankroll 100u).
      const rows = db.prepare(`
        SELECT id, p_model, odd FROM market_tips_shadow
        WHERE stake_units IS NULL AND p_model IS NOT NULL AND odd IS NOT NULL AND odd > 1
      `).all();
      const upd = db.prepare('UPDATE market_tips_shadow SET stake_units = ? WHERE id = ?');
      let updated = 0;
      for (const r of rows) {
        const p = Number(r.p_model);
        const o = Number(r.odd);
        if (!Number.isFinite(p) || !Number.isFinite(o) || p <= 0 || o <= 1) continue;
        const b = o - 1;
        const fullKelly = (p * b - (1 - p)) / b;
        if (fullKelly <= 0) continue;
        let units = fullKelly * 0.10 * 100;
        if (units > 2) units = 2;
        upd.run(+units.toFixed(2), r.id);
        updated++;
      }
      // Recompute profit_units pra rows já settled (result win/loss) com novo stake.
      // Sem isso, stake muda mas profit fica fixo no flat 1u original.
      const settled = db.prepare(`
        SELECT id, odd, result, stake_units FROM market_tips_shadow
        WHERE result IN ('win','loss') AND stake_units IS NOT NULL
      `).all();
      const updProfit = db.prepare('UPDATE market_tips_shadow SET profit_units = ? WHERE id = ?');
      let profUpdated = 0;
      for (const r of settled) {
        const stake = Number(r.stake_units);
        const odd = Number(r.odd);
        if (!Number.isFinite(stake) || !Number.isFinite(odd) || stake <= 0) continue;
        const newProfit = r.result === 'win' ? +(stake * (odd - 1)).toFixed(2) : -stake;
        updProfit.run(newProfit, r.id);
        profUpdated++;
      }
      try { console.log(`[migrate 054] backfill stake_units: ${updated} rows, recompute profit: ${profUpdated} rows`); } catch (_) {}
    },
  },
  {
    id: '055_mt_shadow_model_version',
    up(db) {
      if (!tableExists(db, 'market_tips_shadow')) return;
      // model_version — identifica a geração do modelo/scanner que emitiu a tip.
      // Permite análise retrospectiva sem ambiguidade entre versões (ex: bug de
      // games vs sets handicap pré-fix vs pós-fix).
      //
      // Convenção: 'vN_short_description', ex:
      //   v1_pre_virtual_matchup_fix  — tips emitidas antes de 2026-04-23 (bug handicapSets)
      //   v2_virtual_matchup_fix      — tips pós fix heurística Pinnacle virtuais
      addColumnIfMissing(db, 'market_tips_shadow', 'model_version', 'model_version TEXT DEFAULT NULL');

      // Backfill tips históricas com 'v1_pre_virtual_matchup_fix' — tudo que
      // foi emitido antes da coluna existir é pré-fix.
      const updated = db.prepare(`
        UPDATE market_tips_shadow
        SET model_version = 'v1_pre_virtual_matchup_fix'
        WHERE model_version IS NULL
      `).run();
      try { console.log(`[migrate 055] backfill model_version: ${updated.changes} rows marked v1_pre_virtual_matchup_fix`); } catch (_) {}
    },
  },
  {
    id: '056_bookmaker_delta_samples',
    up(db) {
      // Coleta amostras manuais de odds (Pinnacle vs casa BR) pra calcular delta
      // histórico médio por (sport, bookmaker). Usado em line shopping pra estimar
      // best odd em casas BR sem scraping (reduz ROI sub-bet quando user aposta
      // em casa BR mas EV foi calculado com odd Pinnacle).
      //
      // Coleta via cmd Telegram /odd-sample <sport> <casa> <pinnacle> <br_odd>.
      // Agregado em /admin/bookmaker-deltas.
      db.exec(`
        CREATE TABLE IF NOT EXISTS bookmaker_delta_samples (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          bookmaker TEXT NOT NULL,
          pinnacle_odd REAL NOT NULL,
          br_odd REAL NOT NULL,
          delta_pct REAL NOT NULL,
          match_label TEXT,
          captured_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_bookmaker_delta_sport_book
          ON bookmaker_delta_samples (sport, bookmaker);
        CREATE INDEX IF NOT EXISTS idx_bookmaker_delta_captured
          ON bookmaker_delta_samples (captured_at DESC);
      `);
    },
  },
  {
    id: '057_stale_line_events',
    up(db) {
      // Stale line detector: registra quando Pinnacle moveu >threshold mas
      // outra casa (geralmente BR) ainda está com odd antiga = oportunidade.
      // Usado pra alertar admin que tem janela de ~5-15min pra apostar
      // no lado favorecido com odd defasada.
      db.exec(`
        CREATE TABLE IF NOT EXISTS stale_line_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          match_label TEXT,
          pick_side TEXT,
          pin_old REAL,
          pin_new REAL,
          pin_delta_pct REAL,
          br_book TEXT,
          br_odd REAL,
          br_implied_delta_pct REAL,
          detected_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_stale_line_sport_at
          ON stale_line_events (sport, detected_at DESC);
      `);
    },
  },
  {
    id: '058_super_odd_events',
    up(db) {
      // Super-odd detector: registra quando casa não-Pinnacle tem odd
      // >threshold% acima de Pinnacle (default 20%). Sinais:
      //   - Super odd promocional (Betano/Sportingbet rodam diariamente)
      //   - Erro de book (odd esquecida pós-movimentação)
      //   - Pre-news edge (info não incorporada ainda)
      // Em todos casos, oportunidade de EV+ quando bate threshold + tip do bot.
      db.exec(`
        CREATE TABLE IF NOT EXISTS super_odd_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          match_label TEXT,
          pick_side TEXT,
          pinnacle_odd REAL NOT NULL,
          pinnacle_implied_pct REAL,
          super_book TEXT NOT NULL,
          super_odd REAL NOT NULL,
          ratio REAL NOT NULL,
          ev_pct_estimated REAL,
          detected_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_super_odd_sport_at
          ON super_odd_events (sport, detected_at DESC);
      `);
    },
  },
  {
    id: '060_velocity_events',
    up(db) {
      // Velocity tracker persistência: registra movimentos rápidos
      // Pinnacle (>3%/5min default = sharp money). Antes era só em-memória.
      db.exec(`
        CREATE TABLE IF NOT EXISTS velocity_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          match_label TEXT,
          pick_side TEXT,
          old_odd REAL NOT NULL,
          new_odd REAL NOT NULL,
          velocity_pct REAL NOT NULL,
          window_min INTEGER NOT NULL,
          direction TEXT NOT NULL,
          detected_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_velocity_sport_at
          ON velocity_events (sport, detected_at DESC);
      `);
    },
  },
  {
    id: '059_arb_events',
    up(db) {
      // Cross-book arbitrage detector: registra quando soma das implied
      // probabilities entre 2 books diferentes < 1 (= margin negativa)
      // → ganho mecânico travado independente de quem vence.
      // Casas BR às vezes desalinham com Pinnacle/Bet365 EU criando arbs
      // de 0.5-2% (raros mas legítimos).
      db.exec(`
        CREATE TABLE IF NOT EXISTS arb_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          match_label TEXT,
          market_type TEXT,
          side_a TEXT,
          side_b TEXT,
          odd_a REAL NOT NULL,
          odd_b REAL NOT NULL,
          book_a TEXT NOT NULL,
          book_b TEXT NOT NULL,
          implied_sum REAL NOT NULL,
          arb_pct REAL NOT NULL,
          detected_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_arb_sport_at
          ON arb_events (sport, detected_at DESC);
      `);
    },
  },
  {
    id: '061_book_bug_events',
    up(db) {
      // Book bug finder (intra-book inconsistency): registra quando casa BR
      // tem mercado com bug matemático — implied sum <100% (arb grátis dentro
      // do mesmo book) ou divergência forte BTTS↔OU2.5 que indica mispricing.
      // Diferente de super_odd_events (cross-book outlier vs mediana),
      // bug_events foca em inconsistências INTERNAS do book.
      db.exec(`
        CREATE TABLE IF NOT EXISTS book_bug_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          casa TEXT NOT NULL,
          jogo_id TEXT,
          bug_type TEXT NOT NULL,
          payload_json TEXT,
          detected_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_book_bug_casa_at
          ON book_bug_events (casa, detected_at DESC);
        CREATE INDEX IF NOT EXISTS idx_book_bug_type_at
          ON book_bug_events (bug_type, detected_at DESC);
      `);
    },
  },
  {
    id: '062_market_tip_dm_sent',
    up(db) {
      // Tabela dedicada pra dedup de market-tip DM, independente de market_tips_shadow.
      // Antes o dedup lia admin_dm_sent_at do shadow row — frágil porque UPGRADE,
      // result settlement, void cleanup e race conditions podiam zerar o sinal.
      // Chave: (sport, t1_norm, t2_norm, market, side) — IGNORA line de propósito
      // (model bouncing entre +4.5 / +2.5 no mesmo (market, side) NÃO deve gerar 2 DMs).
      db.exec(`
        CREATE TABLE IF NOT EXISTS market_tip_dm_sent (
          sport TEXT NOT NULL,
          team1_norm TEXT NOT NULL,
          team2_norm TEXT NOT NULL,
          market TEXT NOT NULL,
          side TEXT,
          last_dm_at TEXT NOT NULL,
          last_line REAL,
          last_odd REAL,
          last_ev_pct REAL,
          PRIMARY KEY (sport, team1_norm, team2_norm, market, side)
        );
        CREATE INDEX IF NOT EXISTS idx_mt_dm_sent_at
          ON market_tip_dm_sent (last_dm_at DESC);
      `);
    },
  },
  {
    id: '063_market_tips_runtime_state_league',
    up(db) {
      // Granularidade extra: leak guard agora pode bloquear (sport, market, side, league).
      // Motivo (2026-04-28): ATP Madrid|handicapGames com ROI -23% mas WTA Madrid
      // mesmo (market, side) com ROI +37%. Block global mataria o lado bom.
      // Per-league permite blocking cirúrgico.
      try { db.exec("ALTER TABLE market_tips_runtime_state ADD COLUMN league TEXT"); } catch (_) {}
      // Index único atualizado pra incluir league. SQLite UNIQUE com COALESCE
      // permite múltiplas rows com side=NULL desde que league diferente.
      try { db.exec("DROP INDEX IF EXISTS idx_mt_runtime_sport_market_side"); } catch (_) {}
      try {
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_mt_runtime_full ON market_tips_runtime_state(
          sport, market, COALESCE(side, ''), COALESCE(league, '')
        )`);
      } catch (_) {}
    },
  },
  {
    id: '069_football_data_csv',
    up(db) {
      // football-data.co.uk: histórico CSV per liga × season com odds
      // open + scores + cards + corners. Free, sem rate limit.
      db.exec(`
        CREATE TABLE IF NOT EXISTS football_data_csv (
          match_id TEXT PRIMARY KEY,
          league TEXT, season TEXT, date TEXT,
          home TEXT, away TEXT,
          fthg INTEGER, ftag INTEGER, ftr TEXT,
          hthg INTEGER, htag INTEGER, htr TEXT,
          home_corners INTEGER, away_corners INTEGER,
          home_yellows INTEGER, away_yellows INTEGER,
          home_reds INTEGER, away_reds INTEGER,
          b365_h REAL, b365_d REAL, b365_a REAL,
          bw_h REAL, bw_d REAL, bw_a REAL,
          ps_h REAL, ps_d REAL, ps_a REAL,
          ingested_at TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_fd_csv_teams ON football_data_csv(home, away, date);
        CREATE INDEX IF NOT EXISTS idx_fd_csv_league_season ON football_data_csv(league, season);
      `);
    },
  },
  {
    id: '070_football_data_csv_shots',
    up(db) {
      // Add shots cols (HS/AS/HST/AST + ou25 closing odds) pra xG proxy.
      // Usa addColumnIfMissing pra evitar silenciar erros REAIS (ex.: tabela
      // não existe, ou type inválido). Antes era try{ALTER...} catch(_){} —
      // dupe column era silenciado mas erro de schema também.
      if (!tableExists(db, 'football_data_csv')) return;
      const cols = [
        ['home_shots', 'home_shots INTEGER'],
        ['away_shots', 'away_shots INTEGER'],
        ['home_shots_target', 'home_shots_target INTEGER'],
        ['away_shots_target', 'away_shots_target INTEGER'],
        ['ou25_over_close', 'ou25_over_close REAL'],   // P>2.5 (Pinnacle closing over 2.5)
        ['ou25_under_close', 'ou25_under_close REAL'], // P<2.5
        ['ah_line', 'ah_line REAL'],                    // AHCh (Asian Handicap closing line)
      ];
      for (const [name, def] of cols) {
        try { addColumnIfMissing(db, 'football_data_csv', name, def); }
        catch (e) { console.error(`[mig 070] add col ${name} fail:`, e.message); }
      }
    },
  },
  {
    id: '068_valorant_team_stats',
    up(db) {
      // thespike.gg: map win rate + agent composition per team Valorant.
      db.exec(`
        CREATE TABLE IF NOT EXISTS valorant_team_map_stats (
          team_slug TEXT NOT NULL,
          team_id TEXT NOT NULL,
          team_name TEXT,
          map TEXT NOT NULL,
          played INTEGER, won INTEGER, win_rate REAL,
          ingested_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (team_id, map)
        );
        CREATE TABLE IF NOT EXISTS valorant_team_agent_stats (
          team_slug TEXT NOT NULL,
          team_id TEXT NOT NULL,
          team_name TEXT,
          agent TEXT NOT NULL,
          pick_pct REAL, win_rate REAL,
          ingested_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (team_id, agent)
        );
      `);
    },
  },
  {
    id: '067_stratz_hero_matchups',
    up(db) {
      // STRATZ hero matchup table — winrate advantage A vs B.
      // Alimenta dota-hero-features.js getDraftMatchupFactor.
      db.exec(`
        CREATE TABLE IF NOT EXISTS stratz_hero_matchups (
          hero_id INTEGER NOT NULL,
          vs_hero_id INTEGER NOT NULL,
          advantage REAL,
          disadvantage REAL,
          synergy REAL,
          wins_avg REAL,
          ingested_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (hero_id, vs_hero_id)
        );
        CREATE INDEX IF NOT EXISTS idx_stratz_matchups_hero ON stratz_hero_matchups(hero_id);
      `);
    },
  },
  {
    id: '066_tennis_player_serve_stats',
    up(db) {
      // Serve/return stats per player de tennisabstract.com.
      // Alimenta tennis-markov-model com input real (hoje usa empirical Sackmann).
      db.exec(`
        CREATE TABLE IF NOT EXISTS tennis_player_serve_stats (
          player_norm TEXT PRIMARY KEY,
          player_name TEXT,
          slug TEXT,
          first_serve_pct REAL,
          first_serve_win_pct REAL,
          second_serve_win_pct REAL,
          bp_saved_pct REAL,
          sv_games_won_pct REAL,
          rt_games_won_pct REAL,
          ace_pct REAL,
          df_pct REAL,
          source TEXT,
          ingested_at TEXT DEFAULT (datetime('now'))
        );
      `);
    },
  },
  {
    id: '065_understat_matches',
    up(db) {
      // xG (expected goals) per match das 6 ligas top via understat.com.
      // Alimenta Poisson model de football com λ_xG melhor que goals históricos.
      db.exec(`
        CREATE TABLE IF NOT EXISTS understat_matches (
          match_id TEXT PRIMARY KEY,
          league TEXT NOT NULL,
          season_year INTEGER,
          date TEXT,
          team_h TEXT, team_a TEXT,
          goals_h INTEGER, goals_a INTEGER,
          xg_h REAL, xg_a REAL,
          is_result INTEGER DEFAULT 0,
          ingested_at TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_understat_teams ON understat_matches(team_h, team_a, date);
        CREATE INDEX IF NOT EXISTS idx_understat_league_date ON understat_matches(league, date);
      `);
    },
  },
  {
    id: '072_tips_tip_context_json',
    up(db) {
      // Snapshot estruturado do contexto da tip (factors, gates, modelP raw)
      // pra forensics post-mortem. NULL pra tips antigas; preenchido a partir
      // do payload do /record-tip quando bot envia campos relevantes.
      addColumnIfMissing(db, 'tips', 'tip_context_json', 'tip_context_json TEXT');
    },
  },
  {
    id: '071_index_audit_dedup',
    up(db) {
      // Index audit 2026-04-30: dropa duplicatas + adiciona compostos pra
      // queries hot do leaks digest e MT settle.
      // Drops são best-effort (catch silencioso) — index pode não existir
      // em DBs antigos que pularam migrations intermediárias.
      const _safeDrop = (name) => {
        try { db.exec(`DROP INDEX IF EXISTS ${name}`); } catch (_) {}
      };
      // Tips: idx_tips_sport_sent é dup exato de idx_tips_sport_sent_at.
      _safeDrop('idx_tips_sport_sent');
      // Tips: idx_tips_sport ⊂ idx_tips_sport_sent_at (prefix scan cobre).
      _safeDrop('idx_tips_sport');
      // Tips: idx_tips_result raramente usado isolado (queries cruzam c/ sport).
      _safeDrop('idx_tips_result');
      // Tips: idx_tips_match_id ⊂ idx_tips_match_sport (prefix).
      _safeDrop('idx_tips_match_id');
      // match_results: idx_mr_team1/team2 são dup exatos de idx_match_results_team*
      _safeDrop('idx_mr_team1');
      _safeDrop('idx_mr_team2');
      // dota_hero_stats: idx_dota_hero_name é dup de idx_dota_hero_stats_name.
      _safeDrop('idx_dota_hero_name');

      // Adiciona composto pra leaks digest query:
      //   WHERE created_at >= ? AND result IN ('win','loss')
      //   GROUP BY sport, market, side
      // Index parcial cobre o filtro de result.
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_mt_shadow_settled_grouping
          ON market_tips_shadow(created_at, sport, market, side)
          WHERE result IN ('win','loss')`);
      } catch (_) {}
      // Composto pra MT auto-restore query:
      //   WHERE sport=? AND market=? AND side=? AND created_at >= ? AND result IN ('win','loss')
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_mt_shadow_lookup_settled
          ON market_tips_shadow(sport, market, side, result, created_at)`);
      } catch (_) {}
    },
  },
  {
    id: '073_tip_settlement_audit',
    up(db) {
      // Audit log de settle/void/reactivate em tips. Antes server.js:7188 e :7774
      // permitiam result=NULL sem trail — admin podia voidar/re-settlar sem registro.
      // Tabela append-only: cada mudança em result/profit_reais gera row.
      db.exec(`
        CREATE TABLE IF NOT EXISTS tip_settlement_audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tip_id INTEGER NOT NULL,
          sport TEXT,
          prev_result TEXT,
          new_result TEXT,
          prev_profit_reais REAL,
          new_profit_reais REAL,
          actor TEXT,
          reason TEXT,
          source TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_settle_audit_tip ON tip_settlement_audit(tip_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_settle_audit_recent ON tip_settlement_audit(created_at DESC);
      `);
    },
  },
  {
    id: '064_lol_game_objectives',
    up(db) {
      // Per-game objective stats scraped do gol.gg. Uma row por (golgg_gameid).
      // Inputs pro lol-kills-model refinado (objective control rates).
      db.exec(`
        CREATE TABLE IF NOT EXISTS lol_game_objectives (
          gameid TEXT PRIMARY KEY,
          series_id TEXT,
          team_blue TEXT, team_red TEXT,
          league TEXT, date TEXT,
          map_index INTEGER,
          kills_blue INTEGER, kills_red INTEGER, kills_total INTEGER,
          towers_blue INTEGER, towers_red INTEGER, towers_total INTEGER,
          inhibitors_blue INTEGER, inhibitors_red INTEGER, inhibitors_total INTEGER,
          drakes_blue INTEGER, drakes_red INTEGER, drakes_total INTEGER,
          barons_blue INTEGER, barons_red INTEGER, barons_total INTEGER,
          heralds_blue INTEGER, heralds_red INTEGER, heralds_total INTEGER,
          gold_blue INTEGER, gold_red INTEGER, gold_total INTEGER,
          source TEXT DEFAULT 'golgg',
          ingested_at TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_lol_obj_series ON lol_game_objectives(series_id, map_index);
        CREATE INDEX IF NOT EXISTS idx_lol_obj_teams_date ON lol_game_objectives(team_blue, team_red, date);
        CREATE INDEX IF NOT EXISTS idx_lol_obj_league_date ON lol_game_objectives(league, date);
      `);
    },
  },
  {
    id: '076_tip_user_action',
    up(db) {
      // User confirmation/skip tracking — tip_id ←→ ação real do usuário.
      // Solo bot: distingue "model recomendou" de "eu efetivamente apostei".
      // Permite calcular real ROI vs theoretical ROI.
      db.exec(`
        CREATE TABLE IF NOT EXISTS tip_user_action (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tip_id INTEGER NOT NULL,
          action TEXT NOT NULL CHECK(action IN ('placed','skipped')),
          real_stake_units REAL,
          ts TEXT DEFAULT (datetime('now')),
          UNIQUE(tip_id, action)
        );
        CREATE INDEX IF NOT EXISTS idx_user_action_tip ON tip_user_action(tip_id);
        CREATE INDEX IF NOT EXISTS idx_user_action_ts ON tip_user_action(ts DESC);
      `);
    },
  },
  {
    id: '077_mt_auto_promote',
    up(db) {
      // MT auto-promote decision log + per-(sport, market, league) blocklist.
      //
      // mt_auto_promote_log: audit trail das decisões (promote/revert/league_block/league_unblock).
      // Útil pra debug ("por que promoveu agora?") e rollback ("voltar pro estado X").
      //
      // mt_market_league_blocklist: liga (sport, market, league_norm) bloqueada
      // pra emissão de MT real (mesmo que sport/market estejam globalmente promovidos).
      // league_norm = lowercase + collapse whitespace; league_raw preserva pra log.
      db.exec(`
        CREATE TABLE IF NOT EXISTS mt_auto_promote_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT DEFAULT (datetime('now')),
          sport TEXT NOT NULL,
          market TEXT,
          league TEXT,
          action TEXT NOT NULL,
          reason TEXT,
          n INTEGER,
          roi_pct REAL,
          clv_pct REAL
        );
        CREATE INDEX IF NOT EXISTS idx_mt_promote_log_ts ON mt_auto_promote_log(ts DESC);
        CREATE INDEX IF NOT EXISTS idx_mt_promote_log_sport ON mt_auto_promote_log(sport, market, ts DESC);

        CREATE TABLE IF NOT EXISTS mt_market_league_blocklist (
          sport TEXT NOT NULL,
          market TEXT NOT NULL,
          league_norm TEXT NOT NULL,
          league_raw TEXT,
          since TEXT DEFAULT (datetime('now')),
          source TEXT,
          reason TEXT,
          n INTEGER,
          roi_pct REAL,
          PRIMARY KEY (sport, market, league_norm)
        );
      `);
    },
  },
  {
    id: '075_error_log',
    up(db) {
      // Persistent error log — sobrevive restart (in-memory _bugReports zera).
      // Cap 500 entries via FIFO evict (manual em INSERT).
      db.exec(`
        CREATE TABLE IF NOT EXISTS error_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT DEFAULT (datetime('now')),
          module TEXT,
          error_name TEXT,
          message TEXT,
          stack_head TEXT,
          ctx_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_error_log_ts ON error_log(ts DESC);
        CREATE INDEX IF NOT EXISTS idx_error_log_module ON error_log(module, ts DESC);
      `);
    },
  },
  {
    id: '079_basket_match_history',
    up(db) {
      // 2026-05-03: histórico de jogos NBA pra treino do modelo. Extraído via
      // scripts/seed-basket-history.js (ESPN scoreboard, 2 seasons). Features
      // rolling computadas em scripts/train-basket-model.js. Schema mantém só
      // raw data — derived features ficam no params JSON.
      db.exec(`
        CREATE TABLE IF NOT EXISTS basket_match_history (
          espn_id TEXT PRIMARY KEY,
          season INTEGER,
          season_type TEXT,
          game_date TEXT,
          home_team TEXT,
          away_team TEXT,
          home_team_norm TEXT,
          away_team_norm TEXT,
          home_score INTEGER,
          away_score INTEGER,
          home_won INTEGER,
          league TEXT,
          imported_at TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_basket_hist_date ON basket_match_history(game_date DESC);
        CREATE INDEX IF NOT EXISTS idx_basket_hist_home ON basket_match_history(home_team_norm, game_date DESC);
        CREATE INDEX IF NOT EXISTS idx_basket_hist_away ON basket_match_history(away_team_norm, game_date DESC);
      `);
    },
  },
  {
    id: '078_basket_elo',
    up(db) {
      // 2026-05-03: novo sport basket (NBA fase 1, shadow-only). Elo por team
      // separado de futebol/tennis (ratings independentes). Persistência simples:
      // (team_norm) primary key + rating + games_played + last_updated. Sem
      // surface/league dimension (NBA tem só 1 league no fase 1; expandir se
      // adicionar Euroleague/CBB).
      //
      // bankroll bucket 'basket' criado lazy no record-tip path (segue padrão
      // tabletennis/snooker). match_results aceita game='basket' sem schema change.
      db.exec(`
        CREATE TABLE IF NOT EXISTS basket_elo (
          team_norm TEXT PRIMARY KEY,
          team_raw TEXT,
          rating REAL DEFAULT 1500,
          games INTEGER DEFAULT 0,
          last_match_at TEXT,
          updated_at TEXT DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_basket_elo_updated ON basket_elo(updated_at DESC);
      `);
    },
  },
  {
    id: '082_perf_indexes',
    up(db) {
      // Audit perf 2026-05-04: queries lentas por falta de índice em colunas
      // de filtro frequente.
      // - market_tips_runtime_state(disabled=1) full scan (lib/market-tips-leak-guard)
      // - settings WHERE key LIKE 'mt_promote_%' wildcard sem index
      // - tips WHERE result IS NULL AND archived=0 — covered já por idx_tips_sport_result_sent_at
      //   mas COALESCE(archived,0) previne uso. Adiciona partial index.
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_market_tips_runtime_state_disabled
                 ON market_tips_runtime_state(disabled, sport, market)`);
      } catch (_) { /* tabela pode não existir em DB antigo */ }
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_settings_key_prefix ON settings(key)`);
      } catch (_) {}
      try {
        // Partial index pra pending tips (query mais comum em workflows)
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tips_pending
                 ON tips(sport, sent_at DESC) WHERE result IS NULL`);
      } catch (_) {}
    },
  },
  {
    id: '081_analytics_alerts',
    up(db) {
      // Histórico de alerts watchdog. Permite throttle por (rule, sport)
      // 24h pra não spammar admin. status='open' = alert ativo, 'resolved'
      // = valor voltou ao saudável.
      db.exec(`
        CREATE TABLE IF NOT EXISTS analytics_alerts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rule_id TEXT NOT NULL,
          sport TEXT,
          severity TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          metric_value REAL,
          threshold_value REAL,
          message TEXT,
          fired_at TEXT NOT NULL DEFAULT (datetime('now')),
          resolved_at TEXT,
          context_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_alerts_rule_sport ON analytics_alerts(rule_id, sport, status);
        CREATE INDEX IF NOT EXISTS idx_alerts_fired ON analytics_alerts(fired_at DESC);
      `);
    },
  },
  {
    id: '080_tips_clv_pct',
    up(db) {
      if (!tableExists(db, 'tips')) return;
      const added = addColumnIfMissing(db, 'tips', 'clv_pct', 'clv_pct REAL');
      if (added) {
        // Backfill: clv_pct = (open_odds / clv_odds - 1) * 100 (mesmo formula
        // do clv-capture: ganho de probabilidade implícita ao tomar odd > close).
        db.prepare(`
          UPDATE tips
             SET clv_pct = ROUND((open_odds * 1.0 / clv_odds - 1) * 100, 2)
           WHERE clv_odds IS NOT NULL AND clv_odds > 0
             AND open_odds IS NOT NULL AND open_odds > 0
             AND clv_pct IS NULL
        `).run();
      }
    },
  },
  {
    id: '084_polymarket_consensus_alerts',
    up(db) {
      // Polymarket multi-wallet consensus tracking. Quando ≥3 sharps tomam
      // mesmo lado de market dentro de janela 24h, persiste alert pra:
      //   1. Dedup (não re-DM mesmo signal por 6h)
      //   2. Cross-match com tips ativas (boost EV se aligned, warn se contrarian)
      //   3. BI dashboard
      db.exec(`
        CREATE TABLE IF NOT EXISTS polymarket_consensus_alerts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          market_slug TEXT NOT NULL,
          market_title TEXT,
          directional_pick TEXT NOT NULL,
          directional_pick_norm TEXT NOT NULL,
          n_wallets INTEGER NOT NULL,
          n_trades INTEGER,
          total_size_usd REAL,
          avg_price REAL,
          wallets_json TEXT,
          fired_at TEXT NOT NULL DEFAULT (datetime('now')),
          notified_at TEXT,
          tip_boost_applied INTEGER DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_pmc_alerts_slug_pick
          ON polymarket_consensus_alerts(market_slug, directional_pick_norm, fired_at DESC);
        CREATE INDEX IF NOT EXISTS idx_pmc_alerts_fired
          ON polymarket_consensus_alerts(fired_at DESC);
      `);
    },
  },
  {
    id: '085_polymarket_wallet_metadata',
    up(db) {
      // Track wallet metadata pra auto-discovery + realized PnL ranking.
      // discovered_at = quando bot adicionou a watchlist
      // sport_focus = sport principal detectado (lol, tennis, cs, generic)
      // realized_pnl_usd = PnL realizado (computed de markets resolved)
      // sharpness_score = ROI realizado / volume (ranking metric)
      db.exec(`
        CREATE TABLE IF NOT EXISTS polymarket_wallets (
          address TEXT PRIMARY KEY,
          label TEXT,
          discovered_at TEXT DEFAULT (datetime('now')),
          source TEXT DEFAULT 'manual',
          sport_focus TEXT,
          n_resolved_markets INTEGER DEFAULT 0,
          realized_pnl_usd REAL DEFAULT 0,
          total_volume_usd REAL DEFAULT 0,
          sharpness_score REAL,
          win_rate REAL,
          last_resolved_at TEXT,
          last_updated TEXT DEFAULT (datetime('now')),
          active INTEGER DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_pmw_sharpness
          ON polymarket_wallets(active, sharpness_score DESC);
        CREATE INDEX IF NOT EXISTS idx_pmw_sport
          ON polymarket_wallets(sport_focus, sharpness_score DESC);
      `);
    },
  },
  {
    id: '088_shadow_regime_tag',
    up(db) {
      // 2026-05-04: shadow puro filosofia separation. Marca tips por regime
      // pra permitir audit/dashboard distinguir:
      //   - regime_tag NULL: regime ANTIGO (gates aplicados em shadow)
      //   - regime_tag 'shadow_pure_v1': regime NOVO (shadow capture sem filters)
      // Default null preserva tips antigas. Inserts novos populam tag via
      // logShadowTip. ML shadow tips marcam via tip_context_json.regime.
      addColumnIfMissing(db, 'market_tips_shadow', 'regime_tag', 'regime_tag TEXT');
      // Index pra filter rápido
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_mt_shadow_regime
                 ON market_tips_shadow(regime_tag, created_at DESC)`);
      } catch (_) {}
    },
  },
  {
    id: '087_polymarket_paper_trades',
    up(db) {
      // Paper trading: track o que TERIA sido executado seguindo target wallets,
      // sem mover dinheiro real. Permite validar se copy-trading geraria PnL+
      // antes de ativar Tier 2/3 com fundos reais.
      //
      // Cada trade do target:
      //   1. evaluateCopyTrade(filters) → decide se copiaria
      //   2. recordPaperTrade insere c/ filter_decision='copied'|'skipped'
      //   3. Quando market resolve: PnL refresh atualiza pnl_usd/payout
      //
      // UNIQUE(target_wallet, target_tx_hash) → idempotent insert.
      db.exec(`
        CREATE TABLE IF NOT EXISTS polymarket_paper_trades (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          target_wallet TEXT NOT NULL,
          target_tx_hash TEXT NOT NULL,
          target_label TEXT,
          market_slug TEXT,
          market_title TEXT,
          outcome TEXT,
          side TEXT,
          target_size_usd REAL,
          target_price REAL,
          my_size_usd REAL,
          my_price REAL,
          filter_decision TEXT NOT NULL,
          filter_reason TEXT,
          copied_at TEXT NOT NULL DEFAULT (datetime('now')),
          target_ts INTEGER,
          winning_outcome TEXT,
          payout_usd REAL,
          pnl_usd REAL,
          resolved_at TEXT,
          UNIQUE(target_wallet, target_tx_hash)
        );
        CREATE INDEX IF NOT EXISTS idx_paper_trades_decision
          ON polymarket_paper_trades(filter_decision, copied_at DESC);
        CREATE INDEX IF NOT EXISTS idx_paper_trades_resolved
          ON polymarket_paper_trades(resolved_at DESC);
        CREATE INDEX IF NOT EXISTS idx_paper_trades_market
          ON polymarket_paper_trades(market_slug, copied_at DESC);
      `);
    },
  },
  {
    id: '086_polymarket_market_resolutions',
    up(db) {
      // Cache de Polymarket markets resolvidos (com outcome final) pra evitar
      // re-fetch na cron de PnL. Refresh quando market_slug não tem resolution.
      db.exec(`
        CREATE TABLE IF NOT EXISTS polymarket_market_resolutions (
          market_slug TEXT PRIMARY KEY,
          condition_id TEXT,
          market_title TEXT,
          winning_outcome TEXT,
          resolved_at TEXT,
          end_date TEXT,
          checked_at TEXT DEFAULT (datetime('now')),
          raw_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_pmm_resolved
          ON polymarket_market_resolutions(resolved_at DESC);
      `);
    },
  },
  {
    id: '074_consolidate_cs2_into_cs',
    up(db) {
      // Bug histórico: CS market tips foram gravadas com sport='cs2' em `tips` e
      // `bankroll` (deveria ser 'cs' — convenção do bucket). Resultado: bucket
      // cs2 paralelo ao cs, banca inicial duplicada (R$200 p/ 1 esporte) e tips
      // cs2 ausentes do overall view do dashboard.
      //
      // Convenção do projeto:
      //   - `bankroll.sport` e `tips.sport` = bucket ('cs')
      //   - `market_tips_shadow.sport`, `mt_*`, `match_results.game` = game id ('cs2')
      // Mig só toca tips/bankroll. Demais tabelas mantêm 'cs2' (correto por design).
      const cs2Bk = db.prepare(`SELECT initial_banca, current_banca FROM bankroll WHERE sport='cs2'`).get();
      if (cs2Bk) {
        const delta = (cs2Bk.current_banca || 0) - (cs2Bk.initial_banca || 0);
        const csBk = db.prepare(`SELECT 1 FROM bankroll WHERE sport='cs'`).get();
        if (csBk) {
          db.prepare(`UPDATE bankroll SET current_banca = current_banca + ?, updated_at = datetime('now') WHERE sport='cs'`).run(delta);
        } else {
          db.prepare(`INSERT INTO bankroll (sport, initial_banca, current_banca) VALUES ('cs', 100, ?)`).run(100 + delta);
        }
        db.prepare(`DELETE FROM bankroll WHERE sport='cs2'`).run();
      }
      try {
        if (tableExists(db, 'tips')) {
          db.prepare(`UPDATE tips SET sport='cs' WHERE sport='cs2'`).run();
        }
      } catch (_) { /* coluna sport ausente — improvável */ }
    },
  },
  {
    id: '090_learned_corrections',
    up(db) {
      // 2026-05-05: Learned corrections — armazena ajustes da CALIBRAÇÃO do
      // modelo (não gates). prob_shrink ataca calibration drift; ev_shrink
      // ataca EV inflado vs realizado. Aplicados em /record-tip ANTES do
      // gate de EV — adjusta a decisão do modelo, não bloqueia tips.
      // 2026-05-06 FIX: SQLite proíbe expressões (COALESCE) dentro de UNIQUE
      // constraint inline (testado better-sqlite3 12.x). Migration 090 estava
      // crashando silenciosamente em applyMigrations e bloqueando 091. Solução:
      // CREATE TABLE com UNIQUE simples (sport, market, correction_type, status)
      // e adicionar UNIQUE INDEX expressional separado pra cobrir league_pattern NULL.
      db.exec(`
        CREATE TABLE IF NOT EXISTS learned_corrections (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          market TEXT,                         -- NULL = sport-wide; UPPER (ML, HANDICAPGAMES, ...)
          league_pattern TEXT,                 -- NULL = todas; substring match em event_name
          correction_type TEXT NOT NULL,       -- prob_shrink | ev_shrink
          factor REAL NOT NULL,                -- 1.0 = identity, <1.0 encolhe; >1.0 amplifica (raro)
          source TEXT NOT NULL DEFAULT 'auto', -- auto | manual
          applied_at TEXT NOT NULL,
          expires_at TEXT,
          status TEXT NOT NULL DEFAULT 'active', -- active | expired | reverted | superseded
          evidence TEXT                        -- JSON com {n, roi, calib_gap, source_correction_id}
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_lc_unique
          ON learned_corrections(sport, COALESCE(market, ''), COALESCE(league_pattern, ''), correction_type, status);
        CREATE INDEX IF NOT EXISTS idx_lc_active
          ON learned_corrections(sport, status, applied_at DESC);
        CREATE INDEX IF NOT EXISTS idx_lc_expires
          ON learned_corrections(expires_at) WHERE status = 'active';
      `);
    },
  },
  {
    id: '091_market_tips_runtime_state_tier',
    up(db) {
      // 2026-05-06: tier-level leak guard — granularidade entre side-level
      // e league-level. Captura leak cross-league no mesmo tier quando samples
      // por liga individual <10 mas tier total >=20. Schema cascading: 050 base
      // · 051 side · 063 league · 091 tier.
      if (!tableExists(db, 'market_tips_runtime_state')) return;
      addColumnIfMissing(db, 'market_tips_runtime_state', 'tier',
        "tier INTEGER"); // 1=top, 2=mid, 3=obscuro/early; NULL pra disables não-tier-level
      // Índice composto pra lookup rápido em isMarketTipsEnabled
      db.exec(`CREATE INDEX IF NOT EXISTS idx_mtrs_tier
        ON market_tips_runtime_state(sport, market, side, tier)
        WHERE tier IS NOT NULL`);
    },
  },
  {
    id: '089_readiness_corrections_log',
    up(db) {
      // 2026-05-05: Readiness Learner — fecha o loop "detectei leak → ajo".
      // Quando /shadow-readiness?source=real flag uma cell como LEAK, learner
      // diagnostica raiz (calib drift / market timing / structural) e aplica
      // correção reversível: kelly_cut / min_ev_raise / league_block / prob_shrink.
      // Tabela rastreia cada ação aplicada pra permitir verify (ROI melhorou
      // após N dias?), revert (tirar correção) e escalation (correção fraca →
      // próxima mais agressiva).
      db.exec(`
        CREATE TABLE IF NOT EXISTS readiness_corrections_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          market TEXT,                         -- NULL pra correções sport-wide
          league TEXT,                         -- NULL pra correções não-liga
          action_type TEXT NOT NULL,           -- kelly_cut / min_ev_raise / league_block / prob_shrink
          value_before TEXT,                   -- JSON com snapshot do estado anterior
          value_after TEXT,                    -- JSON com novo valor aplicado
          n_at_time INTEGER,
          roi_at_time REAL,
          clv_at_time REAL,
          calib_gap_at_time REAL,
          applied_at TEXT NOT NULL,
          expires_at TEXT,                     -- quando re-avaliar (default +14d)
          status TEXT NOT NULL DEFAULT 'active', -- active / verified_ok / reverted / escalated / expired
          status_reason TEXT,
          source TEXT NOT NULL DEFAULT 'auto', -- auto / manual
          last_verified_at TEXT,
          escalation_count INTEGER DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_rcl_active
          ON readiness_corrections_log(status, applied_at DESC);
        CREATE INDEX IF NOT EXISTS idx_rcl_sport_market
          ON readiness_corrections_log(sport, market, status);
        CREATE INDEX IF NOT EXISTS idx_rcl_expires
          ON readiness_corrections_log(expires_at) WHERE status = 'active';
      `);
    },
  },
  {
    id: '093_market_tip_dm_sent_dedup_null_side_and_canonical_pair',
    up(db) {
      // 2026-05-07 (audit #12): mig 062 PK era (sport, team1_norm, team2_norm, market, side)
      // com side TEXT (nullable). SQLite trata NULL como distinct em PK → ML (side=NULL)
      // acumulava múltiplas rows; ON CONFLICT(...,side) NÃO triggera quando side IS NULL
      // → admin DM enviado várias vezes/match ML.
      // Adicionalmente: ordenação invariante team1↔team2 ("A vs B" e "B vs A" coexistiam
      // pq INSERT preservava ordem do caller mesmo que SELECT já fosse OR-pattern.
      //
      // Fix: 2 partes.
      //   (1) Normaliza pair: ensures team1_norm < team2_norm em TODAS rows (canonical).
      //   (2) UNIQUE INDEX com COALESCE(side, '') — INSERT na lib/market-tips-shadow.js
      //       já normaliza pair antes de gravar (commit pareado).
      // PK antiga não é dropada (SQLite ALTER TABLE limitado), mas fica redundante.
      //
      // Dedup ANTES de criar índice — senão CREATE UNIQUE INDEX falha com "UNIQUE
      // constraint failed". Estratégia: pra cada grupo (sport, sorted_pair, market,
      // COALESCE(side, '')), keep row mais recente (max last_dm_at).
      if (!tableExists(db, 'market_tip_dm_sent')) return;

      // Estratégia: 3 passes pra evitar conflict com PK durante UPDATE.
      // (PK antiga inclui side com NULL distinct + ordem distinct → swap direto pode
      // colidir com row já existente na ordem invertida.)
      //
      // (1) Dedup canonical: pra cada (sport, MIN(t1,t2), MAX(t1,t2), market, side OR _NULL_)
      //     keep ROW com MAX(last_dm_at). Usa rowid pra identificar tied (mesmo timestamp).
      //     Sorted pair em GROUP BY garante "A vs B" e "B vs A" tratados como mesmo grupo.
      const deleted = db.prepare(`
        DELETE FROM market_tip_dm_sent
        WHERE rowid NOT IN (
          SELECT rowid FROM (
            SELECT rowid,
              ROW_NUMBER() OVER (
                PARTITION BY sport,
                  CASE WHEN team1_norm < team2_norm THEN team1_norm ELSE team2_norm END,
                  CASE WHEN team1_norm < team2_norm THEN team2_norm ELSE team1_norm END,
                  market,
                  COALESCE(side, '_NULL_')
                ORDER BY last_dm_at DESC, rowid ASC
              ) AS rn
            FROM market_tip_dm_sent
          ) ranked
          WHERE rn = 1
        )
      `).run();

      // (2) Sorted pair canonical: pra rows que ficaram com t1>t2, swap.
      // Não vai conflitar agora pq dedup já removeu cada par (A,B) que tinha
      // tanto (A,B) quanto (B,A) — sobra só 1 row por grupo canonical.
      const swapped = db.prepare(`
        UPDATE market_tip_dm_sent
        SET team1_norm = team2_norm, team2_norm = team1_norm
        WHERE team1_norm > team2_norm
      `).run();

      // (3) UNIQUE INDEX com COALESCE — ON CONFLICT no INSERT targetará este índice.
      try {
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_mt_dm_sent_unique_canonical
          ON market_tip_dm_sent(sport, team1_norm, team2_norm, market, COALESCE(side, '_NULL_'))`);
      } catch (e) {
        throw new Error(`mig 093: CREATE UNIQUE INDEX failed (likely residual dups): ${e.message}`);
      }

      console.log(`[mig 093] market_tip_dm_sent: dedup=${deleted.changes} swapped=${swapped.changes} index=created`);
    },
  },
  {
    id: '092_baseline_shadow_tips',
    up(db) {
      // Tabela isolada pra baseline trivial: "favorito Pinnacle dejuiced via line shop".
      // Sistema rodando em paralelo SEM gates, SEM modelo, SEM IA. Só usa P_pinnacle_dejuiced
      // como "fair" e procura best book com EV>=threshold.
      //
      // Objetivo: validar se o stack atual (52k LOC) bate baseline em walk-forward 90d.
      // Se baseline >= stack atual → stack atual não tem edge; complexidade está custando.
      //
      // Settled via match_results (mesma fonte do tips). is_baseline_shadow=1 garante
      // que não confunde com tips reais.
      db.exec(`
        CREATE TABLE IF NOT EXISTS baseline_shadow_tips (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          match_id TEXT NOT NULL,
          team1 TEXT,
          team2 TEXT,
          league TEXT,
          side TEXT NOT NULL,            -- 'team1' | 'team2'
          pinnacle_odd REAL NOT NULL,    -- raw Pinnacle pick odd
          pinnacle_p_dejuiced REAL NOT NULL,
          best_book TEXT NOT NULL,       -- book com melhor odd (não-Pinnacle)
          best_odd REAL NOT NULL,
          ev_pct REAL NOT NULL,          -- (P_dej × best_odd - 1) × 100
          created_at TEXT NOT NULL,
          settled_at TEXT,
          result TEXT,                   -- 'win'|'loss'|'push'|'void'
          profit_units REAL,             -- assumindo 1u flat stake
          close_odd REAL,
          clv_pct REAL,
          regime_tag TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_bst_sport_settled ON baseline_shadow_tips(sport, settled_at);
        CREATE INDEX IF NOT EXISTS idx_bst_match ON baseline_shadow_tips(sport, match_id, side);
        CREATE INDEX IF NOT EXISTS idx_bst_unsettled ON baseline_shadow_tips(settled_at) WHERE settled_at IS NULL;
      `);
    },
  },
  {
    id: '094_ml_gate_rejected_audit',
    up(db) {
      // Tips ML que entraram nos gates LIVE/upcoming mas foram rejeitadas
      // (Gate EV sanity, league block, ai_disabled_no_fallback, etc) eram
      // simplesmente abortadas sem registro. Sem visibility, P2 audit (model
      // bias / calibração de ceilings) ficava cego — os 5 picks rejeitados
      // por Gate EV sanity em 19min de logs prod 2026-05-08 (Maria Timofeeva
      // 3×, Shevchenko 2×, KIWOOM DRX@9.03 ev 74.9%) são research-gold mas
      // sumiam.
      //
      // P2-aligned: research universe, NÃO gera tip dispatch. Settle é
      // opcional (futuro: rodar settle pra calc realized vs expected).
      db.exec(`
        CREATE TABLE IF NOT EXISTS ml_gate_rejected_audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sport TEXT NOT NULL,
          match_id TEXT,
          league TEXT,
          team1 TEXT,
          team2 TEXT,
          tip_participant TEXT,
          pick_side TEXT,
          odd REAL,
          ev_pct REAL,
          model_p_pick REAL,
          conf TEXT,
          is_live INTEGER NOT NULL DEFAULT 0,
          rejected_by_gate TEXT NOT NULL,
          gate_meta TEXT,
          rejected_at TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_mlgra_sport_at ON ml_gate_rejected_audit(sport, rejected_at);
        CREATE INDEX IF NOT EXISTS idx_mlgra_gate ON ml_gate_rejected_audit(rejected_by_gate, rejected_at);
        CREATE INDEX IF NOT EXISTS idx_mlgra_match ON ml_gate_rejected_audit(sport, match_id);
      `);
    },
  },
  {
    id: '095_mts_would_be_rejected_by',
    up(db) {
      // 2026-05-08: passo 3 do framework user — pra cada shadow tip,
      // listar quais gates ATUALMENTE rejeitariam (ev_sanity, bucket, league_block,
      // sharp_divergence, etc). Permite contrafactual robusto: ROI das que cada
      // gate rejeitaria — se positivo n>=100, gate corta edge.
      //
      // Diferente de ml_gate_rejected_audit (mig 094) que registra tips JÁ
      // abortadas. Esta flag registra "would_be" sem abortar — tip continua
      // shadow tape coletando outcome.
      addColumnIfMissing(db, 'market_tips_shadow', 'would_be_rejected_by', 'would_be_rejected_by TEXT');
      // Index pra filter "tips que algum gate rejeitaria"
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_mts_would_reject
                 ON market_tips_shadow(would_be_rejected_by, result, created_at)
                 WHERE would_be_rejected_by IS NOT NULL`);
      } catch (_) {}
    },
  },
  {
    id: '096_tips_integrity_constraints',
    up(db) {
      // 2026-05-10: P0 audit — fortalece integrity de tips.
      // Causa-fix da P0 audit (sessão 2026-05-10):
      //   1. is_shadow podia ser NULL → bankroll filter `is_shadow !== 1`
      //      contava NULL como real (silently). Backfill + DEFAULT.
      //   2. Sem UNIQUE em (match_id, sport, market_type, tip_participant)
      //      permitia duplicates. CLV update first-wins escolhia tip errada.
      //      Archive dupes existentes pré-constraint.
      //   3. clv_captured_at adicionado pra detectar race CLV (memory
      //      `clv_update_first_wins_bug` foi PARCIAL — guard temporal completa).
      //   4. PRAGMA foreign_keys=ON aplicado em lib/database.js no boot;
      //      essa mig só prepara dados (sem orphans pendentes).

      // ── 1. Backfill is_shadow NULL → 0 ──
      try {
        const r = db.prepare(`UPDATE tips SET is_shadow = 0 WHERE is_shadow IS NULL`).run();
        if (r.changes > 0) console.log(`[mig 096] backfilled is_shadow=0 em ${r.changes} tips`);
      } catch (e) { console.log(`[mig 096] is_shadow backfill: ${e.message}`); }

      // ── 2. Archive duplicates existentes ──
      // Strategy: keep oldest (id ASC), archive newer dupes em (match_id, sport,
      // market_type, tip_participant). archived=2 (special tag pra dedup vs
      // archived=1 do legacy archive logic).
      try {
        const dupRows = db.prepare(`
          SELECT match_id, sport,
                 COALESCE(market_type, 'ML') AS mt,
                 tip_participant,
                 COUNT(*) AS n,
                 MIN(id) AS keep_id,
                 GROUP_CONCAT(id) AS all_ids
          FROM tips
          WHERE COALESCE(archived, 0) = 0
          GROUP BY match_id, sport, COALESCE(market_type, 'ML'), tip_participant
          HAVING n > 1
        `).all();
        let dedupCount = 0;
        for (const r of dupRows) {
          const ids = String(r.all_ids).split(',').map(Number).filter(n => n !== r.keep_id);
          for (const id of ids) {
            db.prepare(`UPDATE tips SET archived = 2 WHERE id = ?`).run(id);
            dedupCount++;
          }
        }
        if (dedupCount > 0) console.log(`[mig 096] archived ${dedupCount} duplicate tips (kept oldest per group, ${dupRows.length} groups)`);
      } catch (e) { console.log(`[mig 096] dup archive: ${e.message}`); }

      // ── 3. UNIQUE INDEX ──
      // Partial: WHERE archived = 0. Permite arquivos histórico ter qualquer state.
      // SQLite não suporta CHECK em ALTER TABLE; usar partial index é alternativa
      // funcionalmente equivalente (UNIQUE viola ON INSERT em archived=0).
      try {
        db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_tips_unique_active
          ON tips(match_id, sport, COALESCE(market_type, 'ML'), tip_participant)
          WHERE COALESCE(archived, 0) = 0 AND match_id IS NOT NULL
        `);
        console.log('[mig 096] created UNIQUE idx_tips_unique_active');
      } catch (e) { console.log(`[mig 096] unique idx: ${e.message}`); }

      // ── 4. clv_captured_at column ──
      addColumnIfMissing(db, 'tips', 'clv_captured_at', 'clv_captured_at TEXT');
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tips_clv_captured ON tips(clv_captured_at) WHERE clv_captured_at IS NULL`);
      } catch (_) {}
    },
  },
  {
    id: '097_tips_temporal_gate_and_correction_marker',
    up(db) {
      // 2026-05-10: P0 brain audit fixes.
      //
      // 1. tips.match_end_at — capturado em record-tip (sent_at + duration estimate
      //    ou match_results.resolved_at se available). Permite gate temporal:
      //    se sent_at >= match_end_at, tip foi emitida pós-match → reject.
      //    Memory `garin_echargui_premature_settle_2026_05_03` documenta o caso.
      //
      // 2. tips.learned_correction_id — quando readiness-learner aplica
      //    prob_shrink/ev_shrink, marca o ID em todas tips do escopo. Verify()
      //    exclui essas tips do recomputo (evita reusar mesmo holdout que treinou
      //    o factor — bias de auto-confirmação).
      addColumnIfMissing(db, 'tips', 'match_end_at', 'match_end_at TEXT');
      addColumnIfMissing(db, 'tips', 'learned_correction_id', 'learned_correction_id INTEGER');
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tips_correction_id
                 ON tips(learned_correction_id)
                 WHERE learned_correction_id IS NOT NULL`);
      } catch (_) {}
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_tips_match_end
                 ON tips(match_end_at)
                 WHERE match_end_at IS NOT NULL`);
      } catch (_) {}
    },
  },
  {
    id: '098_market_tips_shadow_cs_sport_consolidate',
    up(db) {
      // 2026-05-10: market_tips_shadow tinha sport='cs2' (orphan); tips table foi
      // consolidado pra 'cs' em mig 074 mas market_tips_shadow ficou pra trás.
      // Dashboard /admin/sport-detail?sport=cs filtrava 'cs' → invisíveis (59 rows).
      // Padroniza pra 'cs' em todas tabelas relacionadas.
      try {
        const r = db.prepare(`UPDATE market_tips_shadow SET sport = 'cs' WHERE sport = 'cs2'`).run();
        if (r.changes > 0) console.log(`[mig 098] consolidated ${r.changes} market_tips_shadow rows cs2→cs`);
      } catch (e) { console.log(`[mig 098] market_tips_shadow update: ${e.message}`); }
      try {
        const r = db.prepare(`UPDATE market_tip_dm_sent SET sport = 'cs' WHERE sport = 'cs2'`).run();
        if (r.changes > 0) console.log(`[mig 098] consolidated ${r.changes} market_tip_dm_sent rows cs2→cs`);
      } catch (e) { /* tabela pode não existir */ }
    },
  },
  {
    id: '099_ml_auto_promote',
    up(db) {
      // 2026-05-11: cron lib/ml-auto-promote.js — espelha mt-auto-promote pra
      // ML shadow tips (tips.is_shadow=1 + market_type='ML'). Decisões:
      //   - PROMOTE (shadow→real): sport-level, lê shadow puro (pre-promote eval P2).
      //   - REVERT (real→shadow): sport-level, lê tips real (is_shadow=0).
      //   - LEAGUE_BLOCK: per (sport, league via event_name), lê real (sintoma).
      // Granularidade P1: tier + bucket de odd breakdown opcional via report.
      db.exec(`
        CREATE TABLE IF NOT EXISTS ml_auto_promote_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT DEFAULT (datetime('now')),
          sport TEXT NOT NULL,
          tier TEXT,
          bucket TEXT,
          league TEXT,
          action TEXT NOT NULL,
          reason TEXT,
          n INTEGER,
          roi_pct REAL,
          clv_pct REAL
        );
        CREATE INDEX IF NOT EXISTS idx_ml_promote_log_ts ON ml_auto_promote_log(ts DESC);
        CREATE INDEX IF NOT EXISTS idx_ml_promote_log_sport ON ml_auto_promote_log(sport, ts DESC);

        CREATE TABLE IF NOT EXISTS ml_league_blocklist (
          sport TEXT NOT NULL,
          league_norm TEXT NOT NULL,
          league_raw TEXT,
          since TEXT DEFAULT (datetime('now')),
          source TEXT,
          reason TEXT,
          n INTEGER,
          roi_pct REAL,
          PRIMARY KEY (sport, league_norm)
        );
        CREATE INDEX IF NOT EXISTS idx_ml_league_blocklist_source ON ml_league_blocklist(source);
      `);
    },
  },
  {
    id: '100_tips_settle_notified_at',
    up(db) {
      // 2026-05-11: coluna pra dedup de DM "tip liquidada" no canal de tips.
      // Cron notifySettledTips lê tips com result IS NOT NULL + is_shadow=0
      // + settle_notified_at IS NULL e dispara DM pro mesmo público do envio
      // original. Backfill marca tudo que já estava settled antes deste deploy
      // como já-notificado pra evitar spam histórico.
      const added = addColumnIfMissing(db, 'tips', 'settle_notified_at', 'settle_notified_at TEXT');
      if (added) {
        db.exec(`
          UPDATE tips
             SET settle_notified_at = COALESCE(settled_at, datetime('now'))
           WHERE result IS NOT NULL
             AND settle_notified_at IS NULL
        `);
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tips_settle_notify_pending
               ON tips(settled_at) WHERE settle_notified_at IS NULL AND result IS NOT NULL`);
    },
  },
  {
    id: '101_market_tips_shadow_match_id_ref',
    up(db) {
      // 2026-05-12: identificador determinístico de match na shadow row pra
      // settle preciso em séries playoff back-to-back (NBA 4-7 jogos same teams
      // em 21d, ATP series consecutivas, esports tier-2 torneios concatenados).
      //
      // Antes: match_key="team1|team2|YYYY-MM-DD" + window proximity selecionava
      // candidato. Em série playoff isso pega o jogo errado quando há 2+ jogos
      // entre mesmos times dentro da window. Caso real basket 2026-05-12: 3
      // tips com result swap (audit guardrail temporal fix em c644fd7 mascarou).
      //
      // Com match_id_ref preenchido: settle faz lookup direto em match_results
      // por ESPN/PandaScore/Pinnacle id → deterministic. Vazio = fallback path
      // atual (team+date proximity), preserva compatibilidade rows pré-mig.
      //
      // Scanner passa match.id automaticamente — sem necessidade de mudar
      // callers em bot.js (10+ sites).
      addColumnIfMissing(db, 'market_tips_shadow', 'match_id_ref', 'match_id_ref TEXT');
      // Index pra lookup direto no settle path. Partial index só rows com
      // match_id_ref populado (rows antigas sem o valor não inflam o index).
      db.exec(`CREATE INDEX IF NOT EXISTS idx_mt_shadow_match_id_ref
               ON market_tips_shadow(sport, match_id_ref)
               WHERE match_id_ref IS NOT NULL`);
    },
  },
  {
    id: '102_tips_unique_active_exclude_void',
    up(db) {
      // 2026-05-13: idx_tips_unique_active criado em mig 096 com WHERE
      // `archived=0 AND match_id IS NOT NULL`. Void via /admin/void-tips-batch
      // (e demais paths) marca result='void' MAS não toca archived → tip
      // voidada continua dentro do scope unique, bloqueando re-emit do mesmo
      // (match_id, sport, market_type, tip_participant).
      //
      // Caso real (log 22:13:39Z 2026-05-13): tip #2987 Martin Landaluce vs
      // Daniil Medvedev voidada via /admin/void-tips-batch ~21:55Z. Scanner
      // tennis às 22:13 detectou match novamente, tentou record-tip →
      // "UNIQUE constraint failed [HTTP 500] — tip abortada". 4 tips perdidas
      // em janela de 2min (Keegan Smith, Rei Sakamoto, Landaluce, Kovacevic).
      //
      // Fix: drop+recreate index com WHERE adicional `result IS NULL OR
      // result NOT IN ('void','push')`. Tips voidadas/push (cancelamento
      // terminal sem outcome) saem do scope; pending + win/loss continuam
      // protegidas contra duplicate emit.
      try {
        db.exec(`DROP INDEX IF EXISTS idx_tips_unique_active`);
        db.exec(`
          CREATE UNIQUE INDEX idx_tips_unique_active
          ON tips(match_id, sport, COALESCE(market_type, 'ML'), tip_participant)
          WHERE COALESCE(archived, 0) = 0
            AND match_id IS NOT NULL
            AND (result IS NULL OR result NOT IN ('void','push'))
        `);
        console.log('[mig 102] re-created idx_tips_unique_active excluding void/push');
      } catch (e) { console.log(`[mig 102] unique idx refine: ${e.message}`); }
    },
  },
  {
    id: '103_tips_realonly_index',
    up(db) {
      // 2026-05-14: real-only canonical path (CLAUDE.md) usa
      //   WHERE archived=0 AND is_shadow=0 AND sport=?
      // em 5+ crons (mt-leak-guard, kelly-auto-tune, league-trust,
      // ev-calibration, mt-bucket-guard, gate-attribution, mt-auto-promote).
      //
      // Índices anteriores cobriam (sport, sent_at), (sport, result, sent_at),
      // (sport, is_live, sent_at) — nenhum cobria is_shadow + archived.
      // Resultado: full scan em `tips` (cresce indefinidamente — 5k+ rows
      // em DB 155MB hoje, taxa ~50/dia tier1 + shadow ~75-100/dia).
      //
      // Partial index com WHERE matching o filter canônico → SQLite usa
      // somente quando WHERE da query bate (archived=0 AND is_shadow=0).
      // Tamanho minimal (subset real-tips), serve as covering pra (sport, sent_at)
      // dentro do scope.
      try {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_tips_realonly
          ON tips(sport, sent_at, result)
          WHERE COALESCE(archived, 0) = 0 AND COALESCE(is_shadow, 0) = 0
        `);
        console.log('[mig 103] idx_tips_realonly created (real-only canonical path)');
      } catch (e) { console.log(`[mig 103] idx_tips_realonly: ${e.message}`); }
    },
  },
  {
    id: '104_tip_factor_log_index',
    up(db) {
      // 2026-05-14: `getFactorAccuracyLast45d` em lib/database.js:683 usa
      //   WHERE actual_winner IS NOT NULL AND logged_at >= datetime('now', '-45 days')
      //   GROUP BY factor
      // Tabela cresce ~5-10× tips/dia. PK (tip_id, factor) não cobre logged_at.
      // Cron recalc weights faz full-scan + GROUP BY até pegar.
      // Partial index com NOT NULL filter + logged_at sort minimiza pages lidas.
      try {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_tfl_settled_logged
          ON tip_factor_log(logged_at, factor)
          WHERE actual_winner IS NOT NULL
        `);
        console.log('[mig 104] idx_tfl_settled_logged created (getFactorAccuracyLast45d hot path)');
      } catch (e) { console.log(`[mig 104] idx_tfl_settled_logged: ${e.message}`); }
    },
  },
  {
    id: '105_ml_bucket_blocklist',
    up(db) {
      // 2026-05-14: bucket-level blocklist pra ML auto-promote.
      // audit_granular em ml-auto-promote.js:407-433 já loga (sport, tier, bucket)
      // breakdown mas action era só AUDIT (log-only). Caso real:
      //   tennis tier3 bucket "2.5-4.0" n=55 ROI -50.6% (shadow) → bleeder
      //   visível mas não-bloqueado (P1 violation granularidade).
      // Tabela permite registro persistente + consumer (bot.js Wave 5.2) consulta
      // antes de emit ML tip. PK garante 1 entry per (sport, tier, bucket).
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS ml_bucket_blocklist (
            sport TEXT NOT NULL,
            tier TEXT NOT NULL,
            bucket TEXT NOT NULL,
            since TEXT NOT NULL DEFAULT (datetime('now')),
            source TEXT NOT NULL DEFAULT 'manual',
            reason TEXT,
            n INTEGER,
            roi_pct REAL,
            PRIMARY KEY (sport, tier, bucket)
          );
          CREATE INDEX IF NOT EXISTS idx_ml_bucket_blocklist_source ON ml_bucket_blocklist(source);
        `);
        console.log('[mig 105] ml_bucket_blocklist created (P1 granularidade — bucket-level ML block)');
      } catch (e) { console.log(`[mig 105] ml_bucket_blocklist: ${e.message}`); }
    },
  },
  {
    id: '106_tips_participant_norm_index',
    up(db) {
      // 2026-05-14: propagator REPLACE×4 OR (lib/mt-result-propagator.js:50-99)
      // 3 lookups × 50 shadow rows/settle batch = 150 full-scans em `tips`
      // (cresce indefinidamente). REPLACE em ambos lados da OR + lower() impede
      // SQLite de usar índice — REPLACE não é função determinística-pra-índice
      // sem expression index.
      //
      // Fix: expression index sobre o canonical form usado em todas as queries
      // do propagator. SQLite usa expression index quando query expression
      // matches exato (REPLACE×4 + lower).
      try {
        const expr = `REPLACE(REPLACE(REPLACE(REPLACE(lower(participant1),' ',''),'-',''),'.',''),'''','')`;
        const expr2 = `REPLACE(REPLACE(REPLACE(REPLACE(lower(participant2),' ',''),'-',''),'.',''),'''','')`;
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_tips_p1_norm_propagator
          ON tips(sport, market_type, ${expr})
          WHERE result IS NULL AND COALESCE(archived,0)=0 AND COALESCE(is_shadow,0)=0
        `);
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_tips_p2_norm_propagator
          ON tips(sport, market_type, ${expr2})
          WHERE result IS NULL AND COALESCE(archived,0)=0 AND COALESCE(is_shadow,0)=0
        `);
        console.log('[mig 106] idx_tips_p1_norm_propagator + p2 created (mt-result-propagator hot path)');
      } catch (e) { console.log(`[mig 106] propagator idx: ${e.message}`); }
    },
  },
  {
    id: '107_rotation_policy_tables',
    up(db) {
      // 2026-05-14: rotation policy via flag archived=1 (NÃO delete). Preserva
      // dados pra rollback/audit, exclui hot path via WHERE archived=0 (já em uso).
      //
      // Targets:
      //   - tips: archive >180d settled
      //   - market_tips_shadow: archive >90d settled (research universe — turnover maior)
      //
      // Cron `runRotationPolicy` em bot.js executa daily 04:00 UTC. Counters
      // via metric. Default ON; opt-out ROTATION_POLICY_DISABLED=true.
      try {
        // market_tips_shadow não tem coluna archived — adiciona pra paridade com tips.
        const cols = db.prepare(`PRAGMA table_info(market_tips_shadow)`).all();
        if (!cols.some(c => c.name === 'archived')) {
          db.exec(`ALTER TABLE market_tips_shadow ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
          console.log('[mig 107] market_tips_shadow.archived column added');
        }
        // Index pra rotation cron WHERE archived=0 AND result IS NOT NULL AND settled_at < ?
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_mts_archived_settled
          ON market_tips_shadow(settled_at)
          WHERE COALESCE(archived, 0) = 0 AND result IS NOT NULL
        `);
        console.log('[mig 107] rotation indexes created (P1 banco — anti-OOM Railway 512MB)');
      } catch (e) { console.log(`[mig 107] rotation: ${e.message}`); }
    },
  },
  {
    id: '108_mt_permanent_disable_list',
    up(db) {
      // 2026-05-14: migrar MT_PERMANENT_DISABLE_LIST de env-csv pra DB.
      //
      // Motivação: inconsistência detectada — bot.js default tinha 5 entries,
      // mt-preflight.js + server.js endpoints tinham 2 entries default. Audit
      // visivel mostrava "OK" pra mercado que bot bloqueava silenciosamente.
      //
      // DB vira source-of-truth; envar MT_PERMANENT_DISABLE_LIST vira fallback
      // (deprecada, removível após confirmação). Audit trail via added_by.
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS mt_permanent_disable_list (
            sport TEXT NOT NULL,
            market TEXT NOT NULL,
            side TEXT,
            reason TEXT,
            added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            added_by TEXT,
            PRIMARY KEY (sport, market, side)
          );
          CREATE INDEX IF NOT EXISTS idx_mt_perm_disable_sport ON mt_permanent_disable_list(sport);
        `);
        // Seed só se vazia. Defaults consolidados (audits prod 04-30/05-03/05-06/05-10):
        const seed = db.prepare(`SELECT COUNT(*) AS n FROM mt_permanent_disable_list`).get();
        if (!seed || !seed.n) {
          const ins = db.prepare(`
            INSERT INTO mt_permanent_disable_list (sport, market, side, reason, added_by)
            VALUES (?, ?, ?, ?, 'mig108_seed')
          `);
          ins.run('tennis', 'totalgames', 'over',  'audit prod 2026-04-30 — ROI -20.2% n=57 (leak persistente)');
          ins.run('tennis', 'totalgames', 'under', 'audit prod 2026-05-03 — ROI -15.3% n=20 (completa cobertura)');
          ins.run('lol',    'total',      '',      'audit prod 2026-04-30 — ROI -54% n=10 (sample baixo, magnitude clara)');
          ins.run('cs',     'total',      'under', 'audit prod 2026-05-06 — ROI -68% n=9 (UNDER 2.5 tier2/3)');
          ins.run('lol',    'total_kills_map2', 'under', 'audit shadow 30d 2026-05-10 — ROI -100% n=5 (0/5 hit)');
          console.log('[mig 108] mt_permanent_disable_list seeded with 5 default entries');
        }
        console.log('[mig 108] mt_permanent_disable_list created (DB-driven source-of-truth)');
      } catch (e) { console.log(`[mig 108] mt_permanent_disable: ${e.message}`); }
    },
  },
  {
    id: '109_match_result_sources',
    up(db) {
      // 2026-05-14: dual-source match_results observability (P0 adversarial).
      //
      // Problema: tabela match_results tem PK (match_id, game) — ON CONFLICT
      // UPSERT sempre overwrite. Se ESPN diz "A won" e Sackmann diz "B won"
      // pro mesmo match, último a escrever ganha. Sem detection de mismatch.
      //
      // FASE 1 (observability only — NÃO bloqueia settle):
      // - Multi-row log por (match_id, game, source). Cada source preserva seu
      //   próprio winner. Settle path continua usando match_results (last-wins).
      // - Cron reconcile 24h detecta mismatches winner cross-source últimos 7d.
      // - DM admin pra investigar manual. Tip pode estar settled errado.
      //
      // FASE 2 (futura — ainda não implementada): settle só após 2+ sources
      // confirmarem mesmo winner; senão flag tip 'ambiguous_match_result'.
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS match_result_sources (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            match_id TEXT NOT NULL,
            game TEXT NOT NULL,
            source TEXT NOT NULL,
            team1 TEXT, team2 TEXT,
            winner TEXT NOT NULL,
            final_score TEXT,
            recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX IF NOT EXISTS idx_mrs_match
            ON match_result_sources(match_id, game);
          CREATE INDEX IF NOT EXISTS idx_mrs_recent
            ON match_result_sources(recorded_at DESC);
          -- Index pra reconcile cron: queries cross-source últimos 7d
          CREATE INDEX IF NOT EXISTS idx_mrs_game_recorded
            ON match_result_sources(game, recorded_at DESC);
        `);
        console.log('[mig 109] match_result_sources created (FASE 1 observability — dual-source detection)');
      } catch (e) { console.log(`[mig 109] match_result_sources: ${e.message}`); }
    },
  },
  {
    id: '110_bankroll_drift_log',
    up(db) {
      // 2026-05-15 audit P0 architectural: detection cron pra drift entre
      // bankroll.current_banca e sum(profit_reais real). Trending pra
      // identificar drift recorrente vs one-off.
      // Spec: docs/superpowers/specs/2026-05-15-bankroll-integrity-design.md (E)
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS bankroll_drift_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sport TEXT NOT NULL,
            expected_delta REAL NOT NULL,
            stored_delta REAL NOT NULL,
            drift_amount REAL NOT NULL,
            threshold REAL NOT NULL DEFAULT 0.10,
            detected_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX IF NOT EXISTS idx_bankroll_drift_log_sport_ts
            ON bankroll_drift_log(sport, detected_at DESC);
        `);
        console.log('[mig 110] bankroll_drift_log created (audit P0 reconciliation trending)');
      } catch (e) { console.log(`[mig 110] bankroll_drift_log: ${e.message}`); }
    },
  },
  {
    id: '111_league_blocklist_market_normalize',
    up(db) {
      // 2026-05-16 audit MT escape: league_blocklist 2-part (sport:substring)
      // bloqueava SÓ ML em runtime — isLeagueBlocked chamada com market='ML'
      // em todos 13 callsites bot.js. MT path (TOTAL/HANDICAP/KILLS) escapava:
      // Prime League/EWC/Italian/Circuito emitiam MT real apesar de blocked.
      // Fix raiz: entries 2-part source IN env/auto (intent ML-only) → 3-part
      // sport:ML:substring. Após mig, 2-part = "block all markets" (intent
      // explícito), 3-part = market-specific. Manual entries preservadas 2-part.
      try {
        if (!tableExists(db, 'league_blocklist')) {
          console.log('[mig 111] league_blocklist absent — skip');
          return;
        }
        const rows = db.prepare(
          "SELECT entry, source, reason, roi_pct, clv_pct, n_tips, created_at, cooldown_until " +
          "FROM league_blocklist WHERE source IN ('env','auto') AND entry NOT LIKE '%:%:%'"
        ).all();
        let migrated = 0, skipped = 0;
        for (const r of rows) {
          const parts = r.entry.split(':');
          if (parts.length !== 2) { skipped++; continue; }
          const [sport, sub] = parts;
          if (!sport || !sub) { skipped++; continue; }
          const newEntry = `${sport}:ml:${sub}`;
          db.prepare(
            "INSERT INTO league_blocklist (entry, source, reason, roi_pct, clv_pct, n_tips, created_at, cooldown_until) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(entry) DO NOTHING"
          ).run(newEntry, r.source, r.reason, r.roi_pct, r.clv_pct, r.n_tips, r.created_at, r.cooldown_until);
          db.prepare("DELETE FROM league_blocklist WHERE entry = ?").run(r.entry);
          migrated++;
        }
        console.log(`[mig 111] league_blocklist normalize: ${migrated} entries 2-part→3-part ML (skipped=${skipped})`);
      } catch (e) { console.log(`[mig 111] failed: ${e.message}`); }
    },
  },
  {
    id: '112_mt_market_promote_state',
    up(db) {
      // 2026-05-17 Phase 1: granular MT auto-promote by (sport, market)
      // Replaces ml_league_blocklist promote/revert pattern with per-market tracking.
      // State machine: (sport, market) → enabled + promoted_at + reverted_at + source + reason.
      // Composite PK (sport, market); indexed by enabled for quick filter (promote-ready scan).
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS mt_market_promote_state (
            sport TEXT NOT NULL,
            market TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 0,
            promoted_at TEXT,
            reverted_at TEXT,
            source TEXT NOT NULL DEFAULT 'auto',
            reason TEXT,
            PRIMARY KEY (sport, market)
          );
          CREATE INDEX IF NOT EXISTS idx_mt_market_promote_state_enabled
            ON mt_market_promote_state(sport, enabled);
        `);
      } catch (e) { console.log(`[mig 112] failed: ${e.message}`); }
    },
  },
  {
    id: '113_market_tips_shadow_gate_state',
    up(db) {
      // 2026-05-17 (memory project_gates_evaluated_pendencies_2026_05_17 P3):
      // Persist gate_state snapshot por shadow tip — paridade com tips.gate_state
      // (commit 4bdd35d). Permite forensics shadow-only quando research path emite
      // tips que não chegam a `tips` (tail filtering, low EV).
      //
      // Sample size: ~150k rows. ALTER TABLE ADD COLUMN é O(1) em SQLite (não
      // re-escreve rows existentes). Safe em prod sem janela morta.
      //
      // Consumer plumb: lib/market-tips-shadow.js logShadowTip() aceita opcional
      // tip.gates_evaluated + grava via captureGateState helper (lib/epoch.js).
      try {
        addColumnIfMissing(db, 'market_tips_shadow', 'gate_state', 'gate_state TEXT');
      } catch (e) { console.log(`[mig 113] failed: ${e.message}`); }
    },
  },
  {
    id: '114_match_result_sources_unique',
    up(db) {
      // 2026-05-17 EMERGENCY: match_result_sources cresceu 1.55M rows em 3 dias
      // (mig 109 criada 2026-05-14). Schema SEM UNIQUE constraint + INSERT plain
      // em 15 callsites cron syncs = duplicate insert per ciclo. DB 510MB / 512MB
      // Railway cap (99.6% — near OOM crash).
      //
      // Cleanup emergency: 1.55M rows truncated, 357MB reclaimed (DB 510→153MB).
      //
      // Prevention: UNIQUE INDEX em (match_id, game, source) + INSERT OR IGNORE
      // pattern (lib/database.js stmt). SQLite ADD CONSTRAINT não suportado —
      // CREATE UNIQUE INDEX tem effect equivalente.
      try {
        db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_mrs_unique_match_source
            ON match_result_sources(match_id, game, source);
        `);
        console.log('[mig 114] match_result_sources UNIQUE index (match_id, game, source)');
      } catch (e) { console.log(`[mig 114] failed: ${e.message}`); }
    },
  },
  {
    id: '115_market_tips_shadow_match_start_at',
    up(db) {
      // 2026-05-18 (P6 multi-window CLV pendency — memory project_pendencies_session_2026_05_17_2026_05_18):
      // Persist match start time per shadow tip. Habilita multi-window CLV capture
      // (T-30/-15/-5/-1min antes do kickoff) — sem isso, captureMarketTipsClv não
      // distingue tips "muitas horas pre-match" (closing line ainda formando) de
      // "minutos pre-match" (closing line consolidado).
      //
      // Audit 2026-05-17: 10/10 Spain Valorant tips com clv_odds=null. Multi-window
      // priority-based capture resolve quando /odds-markets cobertura falha em T-X
      // específicos.
      //
      // ALTER TABLE ADD COLUMN é O(1) em SQLite (não re-escreve rows). Safe em
      // prod sem janela morta. Plumb logShadowTip(args.match.time) → INSERT.
      try {
        addColumnIfMissing(db, 'market_tips_shadow', 'match_start_at', 'match_start_at TEXT');
        console.log('[mig 115] market_tips_shadow.match_start_at added (P6 multi-window CLV)');
      } catch (e) { console.log(`[mig 115] failed: ${e.message}`); }
    },
  },
  {
    id: '116_market_tips_shadow_readiness_index',
    up(db) {
      // 2026-05-18 (DB-SLOW pendency — audit log 2026-05-18 mostrou 4× DB-SLOW
      // 836-854ms em SELECT shadow_readiness aggregate WHERE result IN (...) GROUP
      // BY sport, market, side, league). Index composto bate WHERE + GROUP BY.
      //
      // Coverage: /admin/mt-shadow-by-league + /shadow-readiness?source=real path.
      // OLAP mas executado em cron+admin queries; queries 800ms+ degradam UX e
      // consomem Railway memory budget (peaks de query coincidentes c/ heap pressure).
      //
      // Composite (sport, market, side, league, result) — match exato do GROUP BY.
      // result no fim pra cobrir filter WHERE result IN (...).
      try {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_mts_readiness_agg
            ON market_tips_shadow(sport, market, side, league, result);
        `);
        console.log('[mig 116] market_tips_shadow readiness aggregate index');
      } catch (e) { console.log(`[mig 116] failed: ${e.message}`); }
    },
  },
  {
    id: '117_market_tips_shadow_model_p_raw',
    up(db) {
      // 2026-05-18 (P3 full true-holdout step 1): persist prob pre-isotonic
      // pra eval de overfit. Hoje p_model em shadow é post-isotonic (passou
      // por _applyIsotonic em lib/lol-model:757 + lib/tennis-model:1015 etc).
      // Sem raw, brier holdout eval mede performance do modelo POS-calibração
      // — não detecta overfit do FIT cycle.
      //
      // Coluna nova model_p_raw nullable. Scanners plumbam caller-side
      // incremental (per sport). Helper lib/brier-holdout-eval prefere
      // model_p_raw quando NOT NULL, fallback p_model.
      //
      // ALTER TABLE ADD COLUMN é O(1) em SQLite. Safe em prod sem janela morta.
      try {
        addColumnIfMissing(db, 'market_tips_shadow', 'model_p_raw', 'model_p_raw REAL');
        console.log('[mig 117] market_tips_shadow.model_p_raw added (P3 true-holdout)');
      } catch (e) { console.log(`[mig 117] failed: ${e.message}`); }
    },
  },
  {
    id: '118_market_tips_shadow_clv_pending_index',
    up(db) {
      // 2026-05-19 (audit-banco P1-8): partial index pra captureMarketTipsClv
      // (lib/clv-capture.js:180-198). Query WHERE result IS NULL AND close_odd IS NULL
      // AND market IN (8 valores) AND created_at BETWEEN escaneava ~30k rows + sort
      // em CASE expression (priority window match_start_at ±30min vs now) sem index
      // match. Cron roda a cada poucos minutos → CPU/RAM repetitivo Railway 512MB.
      //
      // Partial index (WHERE clause filtra ~95% das rows settled): leftmost columns
      // result + close_odd permitem index scan rápido. created_at fora do partial
      // pra permitir ORDER BY usar index quando match_start_at fallback triggar.
      //
      // SQLite partial index é O(N_pending) onde N_pending ~50-200 rows steady-state
      // (tips aguardando close capture). Reduz query ~30-200ms → <5ms.
      try {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_mts_clv_pending
            ON market_tips_shadow(created_at, match_start_at)
            WHERE result IS NULL AND close_odd IS NULL;
        `);
        console.log('[mig 118] market_tips_shadow CLV pending partial index');
      } catch (e) { console.log(`[mig 118] failed: ${e.message}`); }
    },
  },
  {
    id: '119_analyzed_dedup_persist',
    up(db) {
      // 2026-05-20 (audit R2 pipeline live tips): analyzed_dedup tabela pra
      // persistir Maps in-memory (analyzedMatches, analyzedDota, analyzedCs, etc.)
      // cross-restart. Antes: Boot → Maps vazios → primeiro ciclo re-tentava emit
      // pra matches já analisados nos últimos 72h. UNIQUE constraint em tips bloqueava
      // duplicate insert mas custo era: 1 ciclo wasteful + log noise "UNIQUE race".
      //
      // Schema: composto (sport, cache_key). value_json armazena payload arbitrário
      // ({ts, tipSent, reason, ...}). idx_ts pra cleanup eficiente por TTL.
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS analyzed_dedup (
            sport TEXT NOT NULL,
            cache_key TEXT NOT NULL,
            ts INTEGER NOT NULL,
            value_json TEXT,
            PRIMARY KEY (sport, cache_key)
          );
        `);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_analyzed_dedup_ts ON analyzed_dedup(ts);`);
        console.log('[mig 119] analyzed_dedup table + ts index');
      } catch (e) { console.log(`[mig 119] failed: ${e.message}`); }
    },
  },
  {
    id: '120_tips_unique_active_is_shadow',
    up(db) {
      // 2026-05-21 audit adversarial #3 (P0): idx_tips_unique_active criado mig 096
      // + refined mig 102 não incluía COALESCE(is_shadow, 0) no scope UNIQUE.
      // Race condition: shadow tip logged (is_shadow=1) → real tip same key
      // (is_shadow=0) → UNIQUE collision → server retorna 409 'race_dedup_unique'
      // → real tip BLOQUEADA pelo shadow precedente. Sports com SHADOW=true + true_real
      // rotation (basket, MMA history, futuro promotes) têm janela vulnerável.
      //
      // P2 principle: shadow é research universe SEPARADO de real (dispatch). Eles
      // não devem colidir em UNIQUE — são contextos diferentes mesmo no mesmo match.
      //
      // Fix: drop+recreate adicionando COALESCE(is_shadow, 0) ao scope. Agora:
      //   real (is_shadow=0) + shadow (is_shadow=1) coexistem no mesmo match
      //   real-vs-real ainda bloqueado (UNIQUE)
      //   shadow-vs-shadow ainda bloqueado (UNIQUE) — exceto SHADOW_DEDUP_FORCE_SPORTS
      //   (basket) que tem dedup adicional em server.js:26308 pra promoção limpa.
      try {
        db.exec(`DROP INDEX IF EXISTS idx_tips_unique_active`);
        db.exec(`
          CREATE UNIQUE INDEX idx_tips_unique_active
          ON tips(match_id, sport, COALESCE(market_type, 'ML'), tip_participant, COALESCE(is_shadow, 0))
          WHERE COALESCE(archived, 0) = 0
            AND match_id IS NOT NULL
            AND (result IS NULL OR result NOT IN ('void','push'))
        `);
        console.log('[mig 120] re-created idx_tips_unique_active including is_shadow');
      } catch (e) { console.log(`[mig 120] unique idx is_shadow: ${e.message}`); }
    },
  },
  {
    id: '121_tips_dm_dispatched_at',
    up(db) {
      // 2026-05-21 audit adversarial #5 (P1): Telegram 403/429/timeout swallowed
      // silently em 11+ sport DM paths via `sendDM(...).catch(_=>{})`. Resultado:
      // bot grava tip como real em DB (bankroll virtual deduzido), mas user nunca
      // recebeu DM → aposta NÃO colocada na casa → bot acha que perdeu/ganhou
      // stake fantasma. Distorce bankroll real, leak guard, kelly auto-tune.
      //
      // Coluna dm_dispatched_at (epoch ms NULL):
      //   NULL = DM ainda não disparado OR dispatch falhou
      //   N    = DM dispatched at timestamp N (epoch ms)
      //
      // Wire em código: cada sendDM success path → UPDATE tips SET dm_dispatched_at=NOW()
      // WHERE id=tipId (best-effort, não-bloqueante). Helper _markDmDispatched(tipId) em
      // bot.js + endpoint /admin/mark-dm-dispatched server-side.
      //
      // Monitoring: /admin/dm-dispatch-audit endpoint lista tips real recentes
      // (sent_at >5min, <24h, is_shadow=0) com dm_dispatched_at IS NULL.
      try {
        const cols = db.prepare(`PRAGMA table_info(tips)`).all();
        const hasCol = cols.some(c => c.name === 'dm_dispatched_at');
        if (!hasCol) {
          db.exec(`ALTER TABLE tips ADD COLUMN dm_dispatched_at INTEGER`);
          console.log('[mig 121] added tips.dm_dispatched_at column');
        } else {
          console.log('[mig 121] tips.dm_dispatched_at already exists, skipping');
        }
      } catch (e) { console.log(`[mig 121] dm_dispatched_at: ${e.message}`); }
    },
  },
  {
    id: '122_match_results_result_meta_json',
    up(db) {
      // 2026-05-21: stat markets sem handler (totalAces/totalDoubleFaults/duration/
      // firstBlood/totalKills series + per-map rounds CS/Val) precisam stat data
      // NÃO ingerida em match_results (schema atual: winner, final_score só).
      //
      // Adicionar result_meta_json TEXT column pra payload arbitrário ingerido
      // ao settle:
      //   football: { team1_goals, team2_goals, btts, half_time, ... }
      //   tennis: { aces_t1, aces_t2, df_t1, df_t2, duration_min, ... }
      //   cs/val: { maps: [{ map_num, rounds_t1, rounds_t2, duration_s }, ...] }
      //   dota2/lol: { games: [{ map_num, kills_t1, kills_t2, duration_s, first_blood_team }] }
      //
      // Ingestion paths a atualizar próximas sessões:
      //   - Football: api-football scoreboard tem team_goals
      //   - Tennis: Sofascore stats endpoint tem aces/df per player
      //   - CS: HLTV scoreboard endpoint tem rounds per-map
      //   - Dota/LoL: PandaScore games array + Riot livestats
      //
      // Idempotent via PRAGMA check.
      try {
        const cols = db.prepare(`PRAGMA table_info(match_results)`).all();
        const hasCol = cols.some(c => c.name === 'result_meta_json');
        if (!hasCol) {
          db.exec(`ALTER TABLE match_results ADD COLUMN result_meta_json TEXT`);
          console.log('[mig 122] added match_results.result_meta_json column');
        } else {
          console.log('[mig 122] match_results.result_meta_json already exists, skipping');
        }
      } catch (e) { console.log(`[mig 122] result_meta_json: ${e.message}`); }
    },
  },
  {
    id: '123_tips_pinnacle_auto_bet',
    up(db) {
      // 2026-05-21: Pinnacle auto-bet tracking columns.
      // Habilita rastreamento de tips que foram apostadas automaticamente
      // via lib/auto-bet (antes lib/pinnacle-auto-bet; DRY-RUN default em commit inicial).
      //
      // Colunas adicionadas (todas nullable, default NULL):
      //   pinnacle_bet_id       TEXT — ticket ID returned by Pinnacle (post-execution)
      //   pinnacle_bet_status   TEXT — 'placed' | 'failed' | 'cancelled' | 'settled_win' | 'settled_loss'
      //   pinnacle_actual_odd   REAL — odd real obtida (pode diferir do expectedOdd)
      //   pinnacle_bet_at       TEXT — timestamp ISO da execução
      //
      // Idempotent: PRAGMA table_info check antes ADD COLUMN.
      try {
        const cols = db.prepare(`PRAGMA table_info(tips)`).all().map(c => c.name);
        const required = ['pinnacle_bet_id', 'pinnacle_bet_status', 'pinnacle_actual_odd', 'pinnacle_bet_at'];
        let added = 0;
        for (const col of required) {
          if (!cols.includes(col)) {
            const type = col === 'pinnacle_actual_odd' ? 'REAL' : 'TEXT';
            db.exec(`ALTER TABLE tips ADD COLUMN ${col} ${type}`);
            added++;
          }
        }
        console.log(`[mig 123] tips.pinnacle_* columns added: ${added} new (${required.length} total)`);
      } catch (e) { console.log(`[mig 123] pinnacle_*: ${e.message}`); }
    },
  },
  {
    id: '124_cross_significance_snapshots',
    up(db) {
      // 2026-05-22: CSA Fase 2 FULL — persist snapshots por ciclo daily.
      // Memory project_csa_session_2026_05_22 Fase 2 (commits 87d1161 daily cron
      // + 9ebdcf4 in-memory dedup) — agora persiste timeline pra history endpoint.
      //
      // 1 row per (sport, market, scope, bucket_key, snapshot_at).
      // scope: 'agg' | 'by_side' | 'by_dir' | 'by_dir_side' | 'by_tier'
      // bucket_key: ex 'agg' / 'home' / 'NEG' / 'NEG_away' / 'slam' (depends on scope)
      //
      // Retention: 90d via mig dedicada futura OR cron cleanup.
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS cross_significance_snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            snapshot_at TEXT NOT NULL,
            sport TEXT NOT NULL,
            market TEXT NOT NULL,
            scope TEXT NOT NULL,
            bucket_key TEXT NOT NULL,
            n INTEGER NOT NULL,
            hit_pct REAL,
            roi_pct REAL,
            hit_ic95_lo REAL,
            hit_ic95_hi REAL,
            roi_ic95_lo REAL,
            roi_ic95_hi REAL,
            sig TEXT,
            real_n INTEGER,
            shadow_n INTEGER
          );
          CREATE INDEX IF NOT EXISTS idx_csa_snap_sport_market_scope_bucket_ts
            ON cross_significance_snapshots(sport, market, scope, bucket_key, snapshot_at DESC);
          CREATE INDEX IF NOT EXISTS idx_csa_snap_ts
            ON cross_significance_snapshots(snapshot_at DESC);
        `);
        console.log(`[mig 124] cross_significance_snapshots table ready`);
      } catch (e) { console.log(`[mig 124] csa snapshots: ${e.message}`); }
    },
  },
  {
    id: '125_market_tips_shadow_clv_history',
    up(db) {
      // 2026-05-22: Multi-window CLV capture (T-30/-15/-5/-1min antes do kickoff).
      // Memory project_pendencies_session_2026_05_17_2026_05_18 P6 — atual cron
      // CLV (2-3min) captura odd repetida e `close_odd` é overwrite com último.
      // Esta coluna preserva HISTORICO completo das captures pra audit drift line.
      //
      // clv_history TEXT JSON: array of { ts, odd, mins_to_match } máx 10 entries
      // (cap memory). Lib clv-capture decide quando append (delta odd >= 0.01).
      //
      // Idempotent ADD COLUMN.
      if (!tableExists(db, 'market_tips_shadow')) return;
      addColumnIfMissing(db, 'market_tips_shadow', 'clv_history', 'clv_history TEXT');
    },
  },
  {
    id: '126_match_id_aliases',
    up(db) {
      // 2026-05-23: Resolver namespace mismatch entre tips emitidas pelo aggregator
      // BR (match_id 'agg_<slug>') e match_results sources (espn_/sofa_/api_/csv_).
      // Audit shadow stuck root cause: 59 football tips + 23 mma + 76 tennis nunca
      // settled porque settle lookup era WHERE match_id = ? AND game = ? (exact)
      // e agg_* nunca bate com canonical IDs em match_results.
      //
      // lib/match-id-resolver.js fuzzy match team1/team2/data em match_results,
      // popula esta tabela quando score>=0.80. Settle path consulta alias antes
      // de declarar no_match.
      //
      // PK (alias, game) idempotente — INSERT OR IGNORE no resolver.
      // confidence>=0.80 default; threshold env-override em MATCH_ID_ALIAS_MIN_SCORE.
      db.exec(`
        CREATE TABLE IF NOT EXISTS match_id_aliases (
          alias TEXT NOT NULL,
          game TEXT NOT NULL,
          canonical_match_id TEXT NOT NULL,
          resolved_by TEXT,
          confidence REAL,
          created_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (alias, game)
        );
        CREATE INDEX IF NOT EXISTS idx_match_id_aliases_canonical
          ON match_id_aliases(canonical_match_id, game);
        CREATE INDEX IF NOT EXISTS idx_match_id_aliases_created
          ON match_id_aliases(game, created_at DESC);
      `);
    },
  },
  {
    id: '127_tips_pre_dm_drift',
    up(db) {
      // 2026-05-25: Pre-DM drift instrumentation (Fase 0 do plano tennis HG line shop).
      // Mede drift entre `odds` (emit time, cache Pinnacle) e Pinnacle re-fetch
      // imediatamente antes do DM dispatch. Audit 30d real n=86 mostrou:
      //   HG live mean drift -13%, 50% das tips com drift < -20%
      //   HG positive drift n=20 concentrada em WTA (ROI -11.9%) vs ATP +31.6%
      // Sem timestamp/drift gravado, impossivel medir gap real entre cache + DM.
      //
      // Colunas adicionadas (todas nullable, default NULL — população opt-in via
      // env TENNIS_PREDM_INSTRUMENT=true):
      //   tip_pre_dm_drift_pct  REAL — (refresh_odd - odds) / odds * 100
      //   tip_pre_dm_check_at   TEXT — ISO timestamp da check
      //   tip_pre_dm_decision   TEXT — 'ship' | 'ship_updated' | 'swap' | 'abort'
      //                              | 'skip_instrument' (Fase 0 só loga)
      //
      // Idempotent: PRAGMA table_info check antes ADD COLUMN.
      try {
        const cols = db.prepare(`PRAGMA table_info(tips)`).all().map(c => c.name);
        const required = [
          { name: 'tip_pre_dm_drift_pct', type: 'REAL' },
          { name: 'tip_pre_dm_check_at', type: 'TEXT' },
          { name: 'tip_pre_dm_decision', type: 'TEXT' },
        ];
        let added = 0;
        for (const { name, type } of required) {
          if (!cols.includes(name)) {
            db.exec(`ALTER TABLE tips ADD COLUMN ${name} ${type}`);
            added++;
          }
        }
        console.log(`[mig 127] tips.tip_pre_dm_* columns added: ${added} new (${required.length} total)`);
      } catch (e) { console.log(`[mig 127] tip_pre_dm_*: ${e.message}`); }
    },
  },
  {
    id: '128_mt_permanent_disable_tier',
    up(db) {
      // 2026-05-25: audit-granularidade P0 — mt_permanent_disable_list sem col `tier`.
      // Entries seed do mig 108 ('lol','total','','ROI -54% n=10') bloqueavam LoL
      // TOTAL across ALL tiers apesar de leak ser tier2/3 only — anti-pattern P1
      // explícito em CLAUDE.md.
      //
      // Schema decision (pragmática): mantém PK (sport, market, side) — significa
      // MAX 1 entry por (sport, market, side) com seu próprio tier. Trade-off:
      //   ✓ Mig idempotente, sem rebuild table
      //   ✓ Backwards compat: tier=NULL → bloqueia todos tiers (entries antigas OK)
      //   ✗ Admin não pode ter `tier2 AND tier3` em separado pra mesma s/m/side
      //     (workaround: usar tier='tier2' e admin manual tier3 se needed)
      // Future enhancement: rebuild PK pra (sport, market, side, tier) se múltiplos
      // tiers por s/m/side virar caso frequente.
      //
      // Key format em lib/mt-permanent-disable Set passa de 3 → 4 segments:
      //   `lol|total||` (block all sides + all tiers — entries legacy NULL tier)
      //   `lol|total||tier2` (block tier2 only)
      //   `tennis|totalgames|over|` (block side, all tiers)
      //   `tennis|totalgames|over|tier1` (block side + tier)
      //
      // Idempotent: PRAGMA table_info check antes ADD COLUMN.
      try {
        const cols = db.prepare(`PRAGMA table_info(mt_permanent_disable_list)`).all().map(c => c.name);
        if (!cols.includes('tier')) {
          db.exec(`ALTER TABLE mt_permanent_disable_list ADD COLUMN tier TEXT`);
          console.log('[mig 128] mt_permanent_disable_list.tier column added');
        } else {
          console.log('[mig 128] mt_permanent_disable_list.tier already exists, skipping');
        }
      } catch (e) { console.log(`[mig 128] tier: ${e.message}`); }
    },
  },
  {
    id: '129_perf_indices_audit_p1',
    up(db) {
      // 2026-05-25 audit-banco P1-3 / P1-4 / P1-7: 3 partial/covering indices
      // pra queries OLAP/cron + DM health endpoint.
      //
      // P1-3: mt-auto-promote agrega market_tips_shadow per (sport, market, league).
      //   Existing idx_mts_readiness_agg(sport, market, side, league, result) coloca
      //   `side` antes de `league` — SQLite pode preferir scan + sort. Covering index
      //   sem `side` evita decoração.
      //
      // P1-4: DM health cron (commit d3d235d) + endpoint /admin/dm-dispatch-audit
      //   queryam tips WHERE dm_dispatched_at IS NULL AND is_shadow=0 AND archived=0
      //   AND sent_at > N. Sem partial index → scan completo tips (~100k+ rows).
      //
      // P1-7: getUnsettledFactorLogs faz `tip_factor_log tfl JOIN tips t ON t.id=tfl.tip_id
      //   WHERE t.result IS NULL`. Mig 104 indexou OPPOSITE (`WHERE actual_winner IS
      //   NOT NULL`). Partial index pra unsettled cobre o caso atual.
      try {
        // P1-3: covering index pra GROUP BY (sport, market, league)
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_mts_auto_promote_agg
            ON market_tips_shadow(sport, market, league, created_at, result)
        `);
        // P1-4: partial pra dm_dispatched_at IS NULL pending check
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_tips_dm_pending
            ON tips(sent_at)
            WHERE dm_dispatched_at IS NULL
              AND COALESCE(is_shadow, 0) = 0
              AND COALESCE(archived, 0) = 0
        `);
        // P1-7: partial pra tip_factor_log unsettled JOIN
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_tfl_tip_id_unsettled
            ON tip_factor_log(tip_id)
            WHERE actual_winner IS NULL
        `);
        console.log('[mig 129] 3 partial/covering indices created (banco P1-3/4/7)');
      } catch (e) { console.log(`[mig 129] indices: ${e.message}`); }
    },
  },
  {
    id: '130_dota_draft_data_pipeline',
    up(db) {
      // Dota Lab draft analysis (display-only): hero matchups (counters, OpenDota),
      // pro-player map (nick->account_id), and player×hero WR cache (on-demand).
      db.exec(`
        CREATE TABLE IF NOT EXISTS dota_hero_matchups (
          hero_id INTEGER NOT NULL,
          vs_hero_id INTEGER NOT NULL,
          games INTEGER,
          wins INTEGER,
          wr REAL,
          updated_at TEXT,
          PRIMARY KEY (hero_id, vs_hero_id)
        );
        CREATE INDEX IF NOT EXISTS idx_dota_matchup_hero ON dota_hero_matchups(hero_id);

        CREATE TABLE IF NOT EXISTS dota_pro_players (
          account_id INTEGER PRIMARY KEY,
          name TEXT,
          name_norm TEXT,
          team_name TEXT,
          updated_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dota_pro_name_norm ON dota_pro_players(name_norm);

        CREATE TABLE IF NOT EXISTS dota_player_hero_stats (
          account_id INTEGER NOT NULL,
          hero_id INTEGER NOT NULL,
          games INTEGER,
          wins INTEGER,
          wr REAL,
          last_played INTEGER,
          fetched_at TEXT,
          PRIMARY KEY (account_id, hero_id)
        );
        CREATE INDEX IF NOT EXISTS idx_dota_player_hero_acct ON dota_player_hero_stats(account_id);
      `);
      console.log('[mig 130] dota draft data tables created (hero_matchups, pro_players, player_hero_stats)');
    },
  },
  {
    id: '131_mrs_rebuild_after_corruption',
    up(db) {
      // 2026-06-10 P0: corrupção page-level em prod DELIMITADA a match_result_sources
      // (PRAGMA integrity_check fail desde boot 11:44Z; DELETE na tabela e VACUUM
      // lançam "database disk image is malformed"; TODAS as outras tabelas leem/
      // escrevem ok). É audit trail de payloads de settle (mig 109) — descartável,
      // re-popula via settles novos. Rebuild via DROP+CREATE.
      // Self-guarded: o runner ABORTA O BOOT se migration throwa (migrations/index.js
      // ~3600). Se o DROP falhar (malformed na freelist-path), loga e devolve sem
      // throw — status quo preservado, recovery manual via docs/P0-db-recovery-2026-06-10.md.
      try {
        db.exec('DROP TABLE IF EXISTS match_result_sources');
      } catch (e) {
        console.log(`[mig 131] DROP match_result_sources falhou (${e.message}) — corrupção profunda; seguir docs/P0-db-recovery-2026-06-10.md (rebuild copy)`);
        return;
      }
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS match_result_sources (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            match_id TEXT NOT NULL,
            game TEXT NOT NULL,
            source TEXT NOT NULL,
            team1 TEXT, team2 TEXT,
            winner TEXT NOT NULL,
            final_score TEXT,
            recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX IF NOT EXISTS idx_mrs_match
            ON match_result_sources(match_id, game);
          CREATE INDEX IF NOT EXISTS idx_mrs_recent
            ON match_result_sources(recorded_at DESC);
          CREATE INDEX IF NOT EXISTS idx_mrs_game_recorded
            ON match_result_sources(game, recorded_at DESC);
        `);
        console.log('[mig 131] match_result_sources rebuilt pós-corrupção (audit trail descartado — re-popula via settles; VACUUM pós-boot via /admin/match-result-sources-cleanup)');
      } catch (e) {
        console.log(`[mig 131] recreate falhou: ${e.message} — investigar antes do próximo deploy`);
      }
    },
  },
  {
    id: '132_drop_redundant_tips_indexes',
    up(db) {
      // Mig 071 already dropped these, but lib/database.js recreated them on every
      // boot. Each is a left prefix (or exact copy) of a kept index, so the planner
      // switches to the composite with no loss (EXPLAIN QUERY PLAN checked):
      //   idx_tips_sport_sent   (sport, sent_at)  == idx_tips_sport_sent_at
      //   idx_tips_sport        (sport)           ⊂  idx_tips_sport_sent_at
      //   idx_tips_sport_result (sport, result)   ⊂  idx_tips_sport_result_settled
      //   idx_tips_match_id     (match_id)        ⊂  idx_tips_match_sport
      // Fewer indexes = less write amplification on every tips insert/settle.
      for (const name of ['idx_tips_sport_sent', 'idx_tips_sport', 'idx_tips_sport_result', 'idx_tips_match_id']) {
        db.exec(`DROP INDEX IF EXISTS ${name}`);
      }
    },
  },
  {
    id: '133_drop_dead_polymarket_tables',
    up(db) {
      // Created by migs 084-087 (+ polymarket_trades by a removed scratch script). The only
      // code touching them, lib/polymarket-watcher.js, was a stub removed in cddee3f; all
      // five tables are empty. Dropping a table drops its indexes too.
      for (const name of [
        'polymarket_consensus_alerts', 'polymarket_wallets', 'polymarket_market_resolutions',
        'polymarket_paper_trades', 'polymarket_trades',
      ]) {
        db.exec(`DROP TABLE IF EXISTS ${name}`);
      }
    },
  },
  {
    id: '134_fix_generic_tip_participant',
    up(db) {
      // The football AI path recorded the model's label ("Casa"/"Fora") as
      // tip_participant; settle name-matches it against the winner, so it could
      // only ever be a loss. Rewrite it to the team name using the recorded pick
      // (tip_context_json.pick_side, else market_type 1X2_H/1X2_A, else the label
      // itself). Data-only and idempotent: result/profit are NOT touched and
      // nothing is settled. Draw labels ("Empate") are the 1X2_D convention, kept.
      const rows = db.prepare(`
        SELECT id, market_type, tip_participant, participant1, participant2,
               CASE WHEN json_valid(tip_context_json)
                    THEN json_extract(tip_context_json, '$.pick_side') END AS pick_side
        FROM tips
        WHERE lower(trim(tip_participant)) IN ('casa', 'fora', 'home', 'away', 'mandante', 'visitante')
      `).all();
      const upd = db.prepare('UPDATE tips SET tip_participant = ? WHERE id = ? AND tip_participant = ?');
      const HOME = new Set(['h', 't1', 'team1', 'home']);
      const AWAY = new Set(['a', 't2', 'team2', 'away']);
      let fixed = 0;
      for (const r of rows) {
        const label = String(r.tip_participant).trim().toLowerCase();
        const pick = String(r.pick_side || '').toLowerCase();
        const mkt = String(r.market_type || '').toUpperCase();
        const isHome = HOME.has(pick) || (!pick && (mkt === '1X2_H'
          || (mkt !== '1X2_A' && ['casa', 'home', 'mandante'].includes(label))));
        const isAway = AWAY.has(pick) || (!pick && (mkt === '1X2_A'
          || (mkt !== '1X2_H' && ['fora', 'away', 'visitante'].includes(label))));
        if (isHome === isAway) continue; // no usable pick
        const name = isHome ? r.participant1 : r.participant2;
        if (!name) continue;
        fixed += upd.run(name, r.id, r.tip_participant).changes;
      }
      if (rows.length) console.log(`[mig 134] tip_participant generic label → team name: ${fixed}/${rows.length}`);
    },
  },
  {
    id: '135_tip_user_action_real_odds',
    up(db) {
      // /confirm @<odd>: the odd the user actually took at the BR book (lol-live-fair alerts), so
      // EV at entry = real_odds × fair prob can be measured. NULL when not given.
      addColumnIfMissing(db, 'tip_user_action', 'real_odds', 'real_odds REAL');
    },
  },
  {
    id: '136_hltv_cs_tables',
    up(db) {
      // CS analysis environment (display-only): weekly HLTV collection. Separate from
      // cs_team_stats, which feeds model training and must stay untouched.
      db.exec(`
        CREATE TABLE IF NOT EXISTS hltv_teams (
          team_id INTEGER PRIMARY KEY, name TEXT, slug TEXT, name_norm TEXT, collected_at TEXT);
        CREATE TABLE IF NOT EXISTS hltv_team_map_stats (
          team_id INTEGER NOT NULL, map TEXT NOT NULL, window_start TEXT NOT NULL, window_end TEXT NOT NULL,
          played INTEGER, wins INTEGER, draws INTEGER, losses INTEGER, rounds_played INTEGER, rounds_won INTEGER,
          pistols INTEGER, pistols_won INTEGER, ct_round_pct REAL, t_round_pct REAL, pick_pct REAL, ban_pct REAL,
          fk_round_win_pct REAL, fd_round_win_pct REAL, collected_at TEXT,
          PRIMARY KEY (team_id, map, window_start, window_end));
        CREATE TABLE IF NOT EXISTS hltv_map_side_stats (
          map TEXT NOT NULL, window_start TEXT NOT NULL, window_end TEXT NOT NULL,
          ct_round_pct REAL, t_round_pct REAL, ct_pistol_pct REAL, t_pistol_pct REAL,
          ct_r2_conv_pct REAL, t_r2_conv_pct REAL, collected_at TEXT,
          PRIMARY KEY (map, window_start, window_end));
        CREATE TABLE IF NOT EXISTS hltv_matches (
          match_id INTEGER PRIMARY KEY, slug TEXT, team1_id INTEGER, team2_id INTEGER, event TEXT,
          start_at TEXT, best_of INTEGER, is_lan INTEGER, veto_sim_json TEXT, veto_json TEXT, maps_json TEXT,
          collected_at TEXT);
        CREATE INDEX IF NOT EXISTS idx_hltv_matches_start ON hltv_matches(start_at);
      `);
    },
  },
  {
    id: '137_hltv_map_results',
    up(db) {
      // CS Lab history (display-only): one row per map played, from each team's HLTV "Matches" page. The same
      // map shows on both teams' pages: mapstats_id dedups it. history_until = up to which day the team's OWN
      // page was read (a team also appears as opponent on other pages, so the rows alone don't tell coverage).
      db.exec(`
        CREATE TABLE IF NOT EXISTS hltv_map_results (
          mapstats_id INTEGER PRIMARY KEY, played_on TEXT, team_a_id INTEGER, team_a_name TEXT,
          team_b_id INTEGER, team_b_name TEXT, map TEXT, rounds_a INTEGER, rounds_b INTEGER, event TEXT,
          collected_at TEXT);
        CREATE INDEX IF NOT EXISTS idx_hltv_map_results_a ON hltv_map_results(team_a_id, played_on);
        CREATE INDEX IF NOT EXISTS idx_hltv_map_results_b ON hltv_map_results(team_b_id, played_on);
      `);
      addColumnIfMissing(db, 'hltv_teams', 'history_until', 'history_until TEXT');
    },
  },
  {
    id: '138_mrs_unique_after_rebuild',
    up(db) {
      // Mig 131 rebuilt match_result_sources without mig 114's UNIQUE index, so every
      // INSERT OR IGNORE (lib/database.js) appended again each sync cycle: 290k rows for
      // 2.9k distinct (match_id, game, source) locally on 2026-12-11. Keep the latest row
      // per key (the winner the quorum check reads) and restore the index.
      db.exec(`
        DELETE FROM match_result_sources WHERE id NOT IN (
          SELECT MAX(id) FROM match_result_sources GROUP BY match_id, game, source
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_mrs_unique_match_source
          ON match_result_sources(match_id, game, source);
      `);
    },
  },
  {
    id: '139_vlr_lab_tables',
    up(db) {
      // Valorant Lab (display-only): VLR.gg pages cached on demand. team_map_games is the per-map list the pool
      // window is computed from; team_map_stats is the all-time aggregate (secondary column only).
      db.exec(`
        CREATE TABLE IF NOT EXISTS vlr_teams (
          team_id INTEGER PRIMARY KEY, name TEXT, slug TEXT, name_norm TEXT, roster_json TEXT, roster_at TEXT,
          stats_at TEXT);
        CREATE TABLE IF NOT EXISTS vlr_team_map_stats (
          team_id INTEGER, map TEXT, played INTEGER, wins INTEGER, losses INTEGER, atk_first INTEGER,
          def_first INTEGER, atk_rw INTEGER, atk_rl INTEGER, def_rw INTEGER, def_rl INTEGER, fetched_at TEXT,
          PRIMARY KEY (team_id, map));
        CREATE TABLE IF NOT EXISTS vlr_team_map_games (
          team_id INTEGER, map TEXT, played_on TEXT, opp_name TEXT, rounds_for INTEGER, rounds_against INTEGER,
          atk_w INTEGER, atk_l INTEGER, def_w INTEGER, def_l INTEGER, ot_w INTEGER, ot_l INTEGER,
          start_side TEXT, event TEXT, stage TEXT, fetched_at TEXT,
          PRIMARY KEY (team_id, map, played_on, opp_name));
        CREATE TABLE IF NOT EXISTS vlr_team_map_comps (
          team_id INTEGER, map TEXT, comp_key TEXT, agents_json TEXT, times INTEGER, fetched_at TEXT,
          PRIMARY KEY (team_id, map, comp_key));
        CREATE TABLE IF NOT EXISTS vlr_matches (
          match_id INTEGER PRIMARY KEY, slug TEXT, team1_id INTEGER, team2_id INTEGER, team1_tag TEXT,
          team2_tag TEXT, event TEXT, stage TEXT, start_at TEXT, best_of INTEGER, patch TEXT, status TEXT,
          veto_json TEXT, h2h_json TEXT, past_json TEXT, winner_id INTEGER, score TEXT, fetched_at TEXT,
          economy_at TEXT);
        CREATE TABLE IF NOT EXISTS vlr_match_maps (
          match_id INTEGER, map_pos INTEGER, map TEXT, picked_by TEXT, t1_rounds INTEGER, t2_rounds INTEGER,
          t1_atk_rw INTEGER, t1_def_rw INTEGER, t2_atk_rw INTEGER, t2_def_rw INTEGER, t1_start_side TEXT,
          PRIMARY KEY (match_id, map_pos));
        CREATE TABLE IF NOT EXISTS vlr_match_players (
          match_id INTEGER, map_pos INTEGER, player_id INTEGER, player_name TEXT, team_id INTEGER, agent TEXT,
          rating REAL, acs REAL, k INTEGER, d INTEGER, a INTEGER, kast REAL, adr REAL, hs_pct REAL, fk INTEGER,
          fd INTEGER, PRIMARY KEY (match_id, map_pos, player_id));
        CREATE TABLE IF NOT EXISTS vlr_match_economy (
          match_id INTEGER, map_pos INTEGER, team_id INTEGER, pistol_w INTEGER, pistol_p INTEGER, conv_w INTEGER,
          conv_p INTEGER, eco_w INTEGER, eco_p INTEGER, half_w INTEGER, half_p INTEGER, full_w INTEGER,
          full_p INTEGER, PRIMARY KEY (match_id, map_pos, team_id));
        CREATE INDEX IF NOT EXISTS idx_vlr_matches_t1 ON vlr_matches(team1_id, start_at);
        CREATE INDEX IF NOT EXISTS idx_vlr_matches_t2 ON vlr_matches(team2_id, start_at);
        CREATE INDEX IF NOT EXISTS idx_vlr_match_players_player ON vlr_match_players(player_id);
      `);
    },
  },
  {
    id: '140_betby_snapshot',
    up(db) {
      // auge.bet (Betby) pre-match prices, every market, as a change log: one row per outcome
      // only when its odd differs from the last stored one (lib/betby-snapshot-store).
      db.exec(`
        CREATE TABLE IF NOT EXISTS betby_events (
          brand TEXT, event_id TEXT, sport_id TEXT, sport TEXT, category TEXT, tournament TEXT, type TEXT,
          scheduled_at TEXT, home TEXT, away TEXT, first_seen_at TEXT, last_seen_at TEXT,
          PRIMARY KEY (brand, event_id));
        CREATE TABLE IF NOT EXISTS betby_odds (
          brand TEXT, event_id TEXT, market_id TEXT, specifier TEXT, outcome_id TEXT, odd REAL,
          captured_at TEXT);
        CREATE INDEX IF NOT EXISTS idx_betby_odds_key
          ON betby_odds(brand, event_id, market_id, specifier, outcome_id, captured_at);
        CREATE INDEX IF NOT EXISTS idx_betby_events_sched ON betby_events(scheduled_at);
      `);
    },
  },
  {
    id: '141_pinnacle_snapshot',
    up(db) {
      // Pinnacle pre-match prices (moneyline/spread/total, all periods) as a change log, the
      // sharp reference for the auge research tables (lib/pinnacle-snapshot-store).
      db.exec(`
        CREATE TABLE IF NOT EXISTS pinnacle_events (
          matchup_id INTEGER PRIMARY KEY, sport_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT,
          start_at TEXT, first_seen_at TEXT, last_seen_at TEXT);
        CREATE TABLE IF NOT EXISTS pinnacle_odds (
          matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL, captured_at TEXT);
        CREATE INDEX IF NOT EXISTS idx_pinnacle_odds_key
          ON pinnacle_odds(matchup_id, period, type, line, side, captured_at);
        CREATE INDEX IF NOT EXISTS idx_pinnacle_events_start ON pinnacle_events(start_at);
      `);
    },
  },
  {
    id: '142_tips_match_start_at',
    up(db) {
      // Kickoff time per tip (ISO UTC), shown on the dashboard next to the tip. Mirrors mig 115
      // on market_tips_shadow. Older tips never recorded it and stay NULL.
      addColumnIfMissing(db, 'tips', 'match_start_at', 'match_start_at TEXT');
    },
  },
  {
    id: '143_drop_football_elo',
    up(db) {
      // The football Elo was removed from the code on 2026-12-16 (it only learned from settled
      // football tips: 102 teams, 2-3 games each). Nothing reads or writes the table any more.
      db.exec('DROP INDEX IF EXISTS idx_football_elo_team; DROP TABLE IF EXISTS football_elo;');
    },
  },
  {
    id: '144_drop_odds_history',
    up(db) {
      // The /log-odds-history writer never sent its auth token (every call 401, swallowed), so the table
      // stayed empty; pinnacle_odds is the odds change log. Writer, readers and cleanup cron removed 2026-12-16.
      db.exec('DROP INDEX IF EXISTS idx_odds_sport; DROP INDEX IF EXISTS idx_odds_history_recorded_at; '
        + 'DROP TABLE IF EXISTS odds_history;');
    },
  },
  {
    id: '145_tip_vetoes',
    up(db) {
      // /veto <motivo> on a tip DM (lib/tip-veto): the admin's judgment, scored by npm run eval. source tip|mt
      // because ML tips (tips) and market tips (market_tips_shadow) have separate ids. Research only (P2).
      db.exec(`
        CREATE TABLE IF NOT EXISTS tip_vetoes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source TEXT NOT NULL CHECK(source IN ('tip','mt')),
          ref_id INTEGER NOT NULL,
          reason TEXT NOT NULL,
          note TEXT,
          ts TEXT DEFAULT (datetime('now')),
          UNIQUE(source, ref_id)
        );
      `);
    },
  },
  {
    id: '146_auto_bets',
    up(db) {
      // Audit trail of the auge auto-bet (docs/superpowers/specs/2026-12-17-auge-auto-bet-design.md):
      // one row per tip queued for placement, UNIQUE(tip_id) so a tip is never bet twice; halts record
      // kill-switch trips until cleared.
      db.exec(`
        CREATE TABLE IF NOT EXISTS auto_bets (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tip_id INTEGER NOT NULL UNIQUE,
          book TEXT NOT NULL,
          match_key TEXT NOT NULL,
          sport TEXT NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('svs','model','mt','livefair')),
          status TEXT NOT NULL CHECK(status IN ('queued','placing','placed','rejected','failed','unknown')),
          reason TEXT,
          requested_odd REAL NOT NULL,
          min_odd REAL NOT NULL,
          placed_odd REAL,
          stake_units REAL NOT NULL,
          stake_brl REAL NOT NULL,
          ticket_id TEXT,
          is_live INTEGER NOT NULL DEFAULT 0,
          request_json TEXT NOT NULL,
          detail_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_auto_bets_status_created ON auto_bets(status, created_at);
        CREATE INDEX IF NOT EXISTS idx_auto_bets_match_key ON auto_bets(match_key);
        CREATE TABLE IF NOT EXISTS auto_bet_halts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL,
          cleared_at TEXT
        );
      `);
    },
  },
  {
    id: '147_dota_live_snapshots_map',
    up(db) {
      // Dota live research (does the game state add information beyond Pinnacle's live map line?): the line of the
      // map in play with its fetch time, the OpenDota game it belongs to, and who won that map, filled after it ends.
      // map_winner: 1/2 = team1/team2, 0 = result never found.
      db.exec(`
        ALTER TABLE dota_live_snapshots ADD COLUMN map_period INTEGER;
        ALTER TABLE dota_live_snapshots ADD COLUMN pin_map_odds_t1 REAL;
        ALTER TABLE dota_live_snapshots ADD COLUMN pin_map_odds_t2 REAL;
        ALTER TABLE dota_live_snapshots ADD COLUMN pin_fetched_at TEXT;
        ALTER TABLE dota_live_snapshots ADD COLUMN od_match_id TEXT;
        ALTER TABLE dota_live_snapshots ADD COLUMN team1_radiant INTEGER;
        ALTER TABLE dota_live_snapshots ADD COLUMN map_winner INTEGER;
        CREATE INDEX IF NOT EXISTS idx_dota_snap_od_match ON dota_live_snapshots(od_match_id);
      `);
    },
  },
  {
    id: '148_lol_live_snapshots',
    up(db) {
      // LoL twin of dota_live_snapshots (lib/lol-snapshot-collector): Riot live state and series score with Pinnacle's
      // live series/map lines, all oriented to Pinnacle team1. map_winner: 1/2 = team1/team2, 0 = never found.
      db.exec(`
        CREATE TABLE IF NOT EXISTS lol_live_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          captured_at TEXT NOT NULL,
          matchup_id TEXT NOT NULL,
          team1 TEXT NOT NULL,
          team2 TEXT NOT NULL,
          league TEXT,
          riot_match_id TEXT NOT NULL,
          game_id TEXT NOT NULL,
          game_number INTEGER,
          team1_blue INTEGER NOT NULL,
          game_state TEXT,
          frame_at TEXT,
          game_start_at TEXT,
          gold_t1 INTEGER, gold_t2 INTEGER,
          kills_t1 INTEGER, kills_t2 INTEGER,
          towers_t1 INTEGER, towers_t2 INTEGER,
          dragons_t1 INTEGER, dragons_t2 INTEGER,
          barons_t1 INTEGER, barons_t2 INTEGER,
          inhibs_t1 INTEGER, inhibs_t2 INTEGER,
          series_t1 INTEGER, series_t2 INTEGER,
          pin_series_odds_t1 REAL, pin_series_odds_t2 REAL,
          map_period INTEGER,
          pin_map_odds_t1 REAL, pin_map_odds_t2 REAL,
          pin_fetched_at TEXT,
          map_winner INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_lol_snap_game ON lol_live_snapshots(game_id, captured_at);
        CREATE INDEX IF NOT EXISTS idx_lol_snap_riot_match ON lol_live_snapshots(riot_match_id, game_number);
      `);
    },
  },
  {
    id: '149_odds_history_slim',
    up(db) {
      // The two odds change logs were 800MB of a 1.1GB file, half of it in indexes repeating almost the whole row.
      // Every reader filters by event first, so the event alone finds the rows.
      // Then drop the auge sports Pinnacle does not price (lib/betby-snapshot-store STORED_SPORT_IDS).
      const stored = `('1','2','16','4','5','109','23','117','111','12','6','22','194','21','10','19','110','20')`;
      db.exec(`
        DROP INDEX IF EXISTS idx_betby_odds_key;
        DROP INDEX IF EXISTS idx_pinnacle_odds_key;
        CREATE INDEX IF NOT EXISTS idx_betby_odds_event ON betby_odds(event_id);
        CREATE INDEX IF NOT EXISTS idx_pinnacle_odds_matchup ON pinnacle_odds(matchup_id, period, type);
        DELETE FROM betby_odds WHERE event_id IN (SELECT event_id FROM betby_events WHERE sport_id NOT IN ${stored});
        DELETE FROM betby_events WHERE sport_id NOT IN ${stored};
      `);
    },
  },
  {
    id: '150_pinnacle_odds_max_stake',
    up(db) {
      // Pinnacle's limit says how much it trusts the price: a segment to read CLV and ROI by.
      addColumnIfMissing(db, 'pinnacle_odds', 'max_stake', 'max_stake REAL');
    },
  },
  {
    id: '151_manual_bets',
    up(db) {
      // Bets the user places by hand (or on paper), typed in the side panel (lib/auge-assist). Apart from tips, so
      // the bot's evaluation never counts them. A handicap line is always team1's.
      db.exec(`
        CREATE TABLE IF NOT EXISTS manual_bets (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('paper', 'real')),
          sport TEXT NOT NULL,
          league TEXT,
          team1 TEXT NOT NULL,
          team2 TEXT NOT NULL,
          start_at TEXT,
          matchup_id INTEGER,
          period INTEGER,
          market TEXT,
          side TEXT,
          line REAL,
          pick TEXT NOT NULL,
          odd REAL NOT NULL,
          stake_brl REAL NOT NULL,
          is_boost INTEGER NOT NULL DEFAULT 0,
          p_fair REAL,
          ref_age_min INTEGER,
          verdict TEXT NOT NULL,
          p_close REAL,
          clv_pct REAL,
          result TEXT CHECK (result IN ('win', 'loss', 'void')),
          profit_brl REAL,
          settled_at TEXT
        );
      `);
    },
  },
  {
    id: '152_nba_player_props',
    up(db) {
      // Player props sit in pinnacle_events as sport 'nba_props' (home = player, away = stat); parent_id is their game.
      addColumnIfMissing(db, 'pinnacle_events', 'parent_id', 'parent_id INTEGER');
      // One row per player per finished game (ESPN box score); minutes = 0 when he did not play.
      db.exec(`
        CREATE TABLE IF NOT EXISTS nba_player_games (
          event_id TEXT NOT NULL,
          athlete_id TEXT NOT NULL,
          player TEXT NOT NULL,
          team TEXT NOT NULL,
          opp TEXT NOT NULL,
          is_home INTEGER NOT NULL,
          start_at TEXT NOT NULL,
          season INTEGER NOT NULL,
          starter INTEGER NOT NULL,
          minutes REAL NOT NULL,
          pts INTEGER NOT NULL,
          reb INTEGER NOT NULL,
          ast INTEGER NOT NULL,
          tpm INTEGER NOT NULL,
          PRIMARY KEY (event_id, athlete_id)
        );
        CREATE INDEX IF NOT EXISTS idx_nba_player_games_start ON nba_player_games(start_at);
      `);
    },
  },
  {
    id: '153_bookmaker_odds_capture',
    up(db) {
      // Broad public bookmaker feed snapshots (including low-liquidity and player markets).
      // Current state is upserted by quote; history keeps only price/status/line changes.
      db.exec(`
        CREATE TABLE IF NOT EXISTS bookmaker_odds_current (
          bookmaker TEXT NOT NULL,
          event_id TEXT NOT NULL,
          event_name TEXT NOT NULL DEFAULT '',
          sport_id INTEGER,
          sport TEXT NOT NULL DEFAULT '',
          league TEXT NOT NULL DEFAULT '',
          start_at TEXT,
          is_live INTEGER NOT NULL DEFAULT 0,
          market_group TEXT NOT NULL DEFAULT '',
          market_id TEXT NOT NULL DEFAULT '',
          market_name TEXT NOT NULL DEFAULT '',
          market_type_id TEXT,
          odd_id TEXT NOT NULL,
          outcome TEXT NOT NULL DEFAULT '',
          line TEXT,
          price REAL NOT NULL,
          odd_status INTEGER NOT NULL DEFAULT 0,
          last_seen_at TEXT NOT NULL,
          PRIMARY KEY (bookmaker, event_id, odd_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bookmaker_odds_current_event
          ON bookmaker_odds_current(bookmaker, event_id, last_seen_at);
        CREATE INDEX IF NOT EXISTS idx_bookmaker_odds_current_market
          ON bookmaker_odds_current(bookmaker, sport, market_name, last_seen_at);
        CREATE TABLE IF NOT EXISTS bookmaker_odds_changes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          bookmaker TEXT NOT NULL,
          event_id TEXT NOT NULL,
          event_name TEXT NOT NULL DEFAULT '',
          sport_id INTEGER,
          sport TEXT NOT NULL DEFAULT '',
          league TEXT NOT NULL DEFAULT '',
          start_at TEXT,
          is_live INTEGER NOT NULL DEFAULT 0,
          market_group TEXT NOT NULL DEFAULT '',
          market_id TEXT NOT NULL DEFAULT '',
          market_name TEXT NOT NULL DEFAULT '',
          market_type_id TEXT,
          odd_id TEXT NOT NULL,
          outcome TEXT NOT NULL DEFAULT '',
          line TEXT,
          price REAL NOT NULL,
          odd_status INTEGER NOT NULL DEFAULT 0,
          captured_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bookmaker_odds_changes_lookup
          ON bookmaker_odds_changes(bookmaker, event_id, market_id, odd_id, captured_at);
        CREATE INDEX IF NOT EXISTS idx_bookmaker_odds_changes_time
          ON bookmaker_odds_changes(bookmaker, captured_at);
      `);
    },
  },
];

// Migrations run in DECLARATION order, not ID order: on a DB with pending migrations an out-of-order
// declaration (e.g. '082_' before '081_') applies first. Warned only when something is pending, because
// that is the only time the order matters; with nothing pending every process boot repeated it as noise.
function warnOutOfOrder() {
  let prevId = '';
  const outOfOrder = [];
  for (const m of migrations) {
    if (typeof m.id !== 'string') continue;
    if (prevId && m.id < prevId) outOfOrder.push(`${m.id} declared after ${prevId}`);
    prevId = m.id;
  }
  if (outOfOrder.length === 0) return;
  console.warn(`[migrations] WARN: ${outOfOrder.length} ID(s) out-of-order in declaration:`);
  for (const o of outOfOrder.slice(0, 5)) console.warn(`  - ${o}`);
  if (outOfOrder.length > 5) console.warn(`  ...+${outOfOrder.length - 5} more`);
}

function applyMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    db.prepare('SELECT id FROM schema_migrations ORDER BY applied_at').all().map(r => r.id)
  );

  // 2026-05-15 Sprint 3: ID renames pra cleanup de dup prefixes. Prod DBs
  // que aplicaram o ID antigo são automaticamente considerados applied pro
  // ID novo — evita re-execução de migration idempotente já feita.
  const _ID_RENAMES = {
    '028a_dota_hero_stats_extend': '029_dota_hero_stats_extend',
  };
  for (const [newId, oldId] of Object.entries(_ID_RENAMES)) {
    if (applied.has(oldId)) applied.add(newId);
  }

  const pending = migrations.filter(m => !applied.has(m.id));
  if (pending.length === 0) return { applied: 0 };
  warnOutOfOrder();

  // 2026-04-28: cada migration roda em sua própria transaction. Antes runAll
  // envolvia TODAS migrations num único `db.transaction(...)` — falha em N
  // revertia 1..N-1 mas marcava nada → próximo boot retentava tudo, sempre
  // batendo o mesmo erro. Agora migrations bem-sucedidas ficam persistidas;
  // quem falhou loga + interrompe pra correção manual.
  // bot.js and server.js boot together and both migrate: take the write lock first
  // (IMMEDIATE) and re-check, so the loser skips instead of failing on schema_migrations.id.
  const isApplied = db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?');
  let appliedCount = 0;
  for (const m of pending) {
    try {
      const tx = db.transaction(() => {
        if (isApplied.get(m.id)) return false;
        m.up(db);
        db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
          m.id,
          nowIso()
        );
        return true;
      });
      if (!tx.immediate()) continue;
      appliedCount++;
    } catch (e) {
      const err = new Error(`Migration ${m.id} failed: ${e.message}`);
      err.failedMigration = m.id;
      err.appliedBefore = appliedCount;
      throw err;
    }
  }
  return { applied: appliedCount };
}

module.exports = {
  applyMigrations,
  migrations,
};
