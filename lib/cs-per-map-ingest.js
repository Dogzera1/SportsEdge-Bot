'use strict';

/**
 * lib/cs-per-map-ingest.js — popula match_results.result_meta_json com per-map
 * round scores via HLTV proxy. Habilita settle de handicap_rounds_mapN +
 * total_rounds_mapN markets.
 *
 * Estrutura result_meta_json populado:
 *   {
 *     maps: [
 *       { map: 1, mapName: 'Inferno', rounds_t1: 16, rounds_t2: 12, winner: 'NaVi' },
 *       { map: 2, mapName: 'Mirage',  rounds_t1: 8,  rounds_t2: 16, winner: 'Spirit' },
 *       ...
 *     ],
 *     source: 'hltv',
 *     ingested_at: '2026-05-21T15:30:00Z'
 *   }
 *
 * Strategy: lazy + bulk
 *   - Lazy: handler de settle chama ingestForMatch() se result_meta_json IS NULL
 *   - Bulk: cron/endpoint chama bulkIngest() pra todos CS matches resolved sem meta
 *
 * Idempotent: skip se result_meta_json já tem maps[] populated.
 */

const { getCsMatchMapResults, getHltvMatchId, findHltvFinishedMatchByTeams, findHltvFinishedMatchByTeamPages, namesMatch } = require('./hltv');
const { fetchCsMatchMapStats } = require('./pandascore-cs-stats');
const { log } = require('./utils');

// A CS2 map is won with 13 rounds (MR12) or more in overtime. Anything lower is not a round
// score — PandaScore's free tier sends 1-0 per map, which would settle handicaps wrongly.
function isRoundScore(a, b) {
  return Number.isInteger(a) && Number.isInteger(b) && Math.max(a, b) >= 13 && a !== b;
}

/**
 * Per-map rounds from the weekly HLTV collection (hltv_map_results). That table has no match id
 * nor map position, so a series is accepted only when it is unambiguous: exactly as many maps as
 * the series score in the window, in mapstats_id order (HLTV's play order), with the last map won
 * by the series winner. Returns maps aligned to mr.team1, or null.
 */
function mapsFromHltvResults(db, mr) {
  const sc = String(mr.final_score || '').match(/(\d+)\s*[-–]\s*(\d+)\s*$/);
  const resolvedMs = Date.parse(String(mr.resolved_at || '').replace(' ', 'T') + 'Z');
  if (!sc || !Number.isFinite(resolvedMs)) return null;
  const mapCount = Number(sc[1]) + Number(sc[2]);
  const day = 864e5;
  const rows = db.prepare(`SELECT mapstats_id, played_on, team_a_name, team_b_name, map, rounds_a, rounds_b
    FROM hltv_map_results WHERE played_on BETWEEN ? AND ? ORDER BY mapstats_id`)
    .all(new Date(resolvedMs - 2 * day).toISOString().slice(0, 10), new Date(resolvedMs + day).toISOString().slice(0, 10))
    .filter(r => {
      const age = (resolvedMs - Date.parse(r.played_on + 'T00:00:00Z')) / day;
      if (age < -0.6 || age > 1.2) return false;
      const direct = namesMatch(r.team_a_name, mr.team1) && namesMatch(r.team_b_name, mr.team2);
      const swapped = namesMatch(r.team_a_name, mr.team2) && namesMatch(r.team_b_name, mr.team1);
      return direct || swapped;
    });
  if (!mapCount || rows.length !== mapCount) return null;
  const maps = rows.map((r, i) => {
    const aIsT1 = namesMatch(r.team_a_name, mr.team1);
    const rounds_t1 = aIsT1 ? r.rounds_a : r.rounds_b;
    const rounds_t2 = aIsT1 ? r.rounds_b : r.rounds_a;
    return { map: i + 1, mapName: r.map, rounds_t1, rounds_t2, winner: rounds_t1 > rounds_t2 ? mr.team1 : mr.team2 };
  });
  if (!maps.every(m => isRoundScore(m.rounds_t1, m.rounds_t2))) return null;
  if (!namesMatch(maps[maps.length - 1].winner, mr.winner)) return null;
  return maps;
}

/**
 * Ingest per-map rounds para UM match já resolved.
 *
 * @param {Database} db
 * @param {object} mr — row from match_results (deve ter team1, team2, winner, resolved_at)
 * @returns {Promise<{ok:boolean, source?:string, maps_count?:number, reason?:string}>}
 */
async function ingestForMatch(db, mr) {
  if (!mr || !mr.match_id) return { ok: false, reason: 'no_match_row' };
  if (!mr.winner) return { ok: false, reason: 'not_resolved' };

  // Skip se já populado
  try {
    if (mr.result_meta_json) {
      const existing = JSON.parse(mr.result_meta_json);
      if (existing?.maps?.length > 0) {
        return { ok: true, source: 'cache', maps_count: existing.maps.length };
      }
    }
  } catch (_) { /* malformed — re-ingest */ }

  // 2026-05-21 Plan C: PandaScore PRIMARY (API JSON, sem CF block).
  // PS match_id format: 'cs2_ps_<N>' OR 'csgo_ps_<N>' OR raw 'hltv_<N>'.
  // Strategy:
  //   1. PandaScore (API JSON, mais confiável)
  //   2. HLTV embedded ID (match_id LIKE 'hltv_%')
  //   3. HLTV live lookup (getHltvMatchId)
  //   4. HLTV finished scrape (findHltvFinishedMatchByTeams)
  // Para each strategy, return on first success.
  // Strategy 0: the weekly HLTV collection already in the DB (no network).
  let maps = mapsFromHltvResults(db, mr);
  let source = maps ? 'hltv_collect' : null;

  // Strategy 1: PandaScore (preferido — sem scraping)
  const psMatch = String(mr.match_id || '').match(/^(?:cs2|csgo|cs)_ps_(\d+)$/i);
  if (!maps && psMatch) {
    try {
      const psRes = await fetchCsMatchMapStats(psMatch[1]);
      if (psRes.ok && psRes.maps?.length > 0) {
        // PS já alinha results por team_id (rounds_t1 = mr.team1's rounds via opponents[0])
        // Mas mr.team1 ordering pode differ de PS opponents[0] (e.g., quando match_results
        // foi populado por outro source). Realign via namesMatch.
        const psT1Match = namesMatch(psRes.team1, mr.team1);
        const psT1IsMrT1 = psT1Match;
        maps = psRes.maps.map(g => ({
          map: g.map,
          mapName: g.mapName,
          rounds_t1: psT1IsMrT1 ? g.rounds_t1 : g.rounds_t2,
          rounds_t2: psT1IsMrT1 ? g.rounds_t2 : g.rounds_t1,
          winner: g.winner,
          length_s: g.length_s,
        }));
        source = 'pandascore';
      }
    } catch (_) {}
  }

  // Strategy 2-4: HLTV fallback (apenas se PS não funcionou)
  if (!maps) {
    let hltvId = null;
    const hltvEmbed = String(mr.match_id || '').match(/hltv_(\d+)/i);
    if (hltvEmbed) {
      hltvId = hltvEmbed[1];
    } else {
      try {
        const r = await getHltvMatchId(mr.team1, mr.team2, mr.resolved_at);
        if (r && r.matchId) hltvId = String(r.matchId);
      } catch (_) {}
      if (!hltvId) {
        try {
          const fid = await findHltvFinishedMatchByTeams(mr.team1, mr.team2, mr.resolved_at);
          if (fid) hltvId = String(fid);
        } catch (_) {}
      }
      // Strategy 5 (NEW 2026-05-21): team page lookup via findTeamId + parseTeamRecent.
      // /search e /team/{id}/{slug} são NÃO bloqueados (vs /results CF-block).
      // Match score se disponível pra refinar candidates.
      if (!hltvId) {
        try {
          // Extract series score do final_score "Bo3 2-1" → "2-1"
          const fsMatch = String(mr.final_score || '').match(/(\d+\s*[-–]\s*\d+)/);
          const seriesScore = fsMatch ? fsMatch[1].replace(/\s/g, '').replace('–', '-') : null;
          const fid = await findHltvFinishedMatchByTeamPages(mr.team1, mr.team2, mr.resolved_at, seriesScore);
          if (fid) hltvId = String(fid);
        } catch (_) {}
      }
    }
    if (hltvId) {
      let raw;
      try {
        raw = await getCsMatchMapResults(hltvId);
      } catch (e) {
        return { ok: false, reason: `hltv_err: ${e.message}` };
      }
      if (raw && Array.isArray(raw) && raw.length > 0) {
        maps = raw
          .filter(m => m.played && m.score)
          .map(m => {
            const sm = String(m.score).match(/^(\d+)\s*-\s*(\d+)$/);
            if (!sm) return null;
            const s1 = parseInt(sm[1], 10);
            const s2 = parseInt(sm[2], 10);
            let rounds_t1, rounds_t2;
            const winnerIsT1 = m.winner && namesMatch(m.winner, mr.team1);
            const winnerIsT2 = m.winner && namesMatch(m.winner, mr.team2);
            if (winnerIsT1) { rounds_t1 = Math.max(s1, s2); rounds_t2 = Math.min(s1, s2); }
            else if (winnerIsT2) { rounds_t1 = Math.min(s1, s2); rounds_t2 = Math.max(s1, s2); }
            else { rounds_t1 = s1; rounds_t2 = s2; }
            return { map: m.map, mapName: m.mapName, rounds_t1, rounds_t2, winner: m.winner };
          })
          .filter(Boolean);
        if (maps.length) source = 'hltv';
      }
    }
  }

  if (maps && !maps.every(m => isRoundScore(m.rounds_t1, m.rounds_t2))) {
    return { ok: false, reason: `not_round_scores_${source}` };
  }
  if (!maps || !maps.length) return { ok: false, reason: 'no_source_data_available' };

  const payload = {
    maps,
    source,
    ingested_at: new Date().toISOString(),
  };

  try {
    db.prepare(`UPDATE match_results SET result_meta_json = ? WHERE match_id = ?`)
      .run(JSON.stringify(payload), mr.match_id);
    // 2026-05-21: propaga result_meta_json pra OUTRAS rows do mesmo match
    // (cs2_ps_* da PandaScore tem mesmo match real mas match_id diferente).
    // Settle handler busca por match_id direto, então copy garante per-map data
    // disponível pro tip independente do source row. Match por team1+team2 +
    // resolved_at ±1d window.
    const propaCount = db.prepare(`
      UPDATE match_results
      SET result_meta_json = ?
      WHERE game IN ('cs', 'cs2', 'counterstrike')
        AND match_id != ?
        AND (result_meta_json IS NULL OR result_meta_json NOT LIKE '%"maps":%')
        AND lower(team1) = lower(?) AND lower(team2) = lower(?)
        AND ABS(julianday(resolved_at) - julianday(?)) < 1.0
    `).run(JSON.stringify(payload), mr.match_id, mr.team1, mr.team2, mr.resolved_at);
    // Tentativa simétrica (team1↔team2 swap em alguns sources)
    const propaCountSwap = db.prepare(`
      UPDATE match_results
      SET result_meta_json = ?
      WHERE game IN ('cs', 'cs2', 'counterstrike')
        AND match_id != ?
        AND (result_meta_json IS NULL OR result_meta_json NOT LIKE '%"maps":%')
        AND lower(team1) = lower(?) AND lower(team2) = lower(?)
        AND ABS(julianday(resolved_at) - julianday(?)) < 1.0
    `).run(JSON.stringify(payload), mr.match_id, mr.team2, mr.team1, mr.resolved_at);
    const totalProp = (propaCount?.changes || 0) + (propaCountSwap?.changes || 0);
    log('INFO', 'CS-PERMAP-INGEST', `${mr.team1} vs ${mr.team2} (${mr.match_id}): ingested ${maps.length} maps via ${source}${totalProp ? ` (+propagated ${totalProp} cross-rows)` : ''}`);
    return { ok: true, source, maps_count: maps.length, propagated: totalProp };
  } catch (e) {
    return { ok: false, reason: `db_err: ${e.message}` };
  }
}

/**
 * CS match_results rows (series and per-map) without per-map rounds that a pending rounds MT tip waits on.
 * Names are paired with nameMatches + CS aliases, not SQL equality: the MT row carries the odds feed's name
 * ('Fire Flux', 'PCIFIC') and the result the source's ('Fire Flux Esports', 'WRAITH PCIFIC').
 * hltv_* rows first (direct match id), then newest. OLAP: cron/admin only.
 */
function pendingRoundsMatches(db, sinceIso) {
  const { nameMatches } = require('./name-match');
  const { CS_ALIASES } = require('./esports-aliases');
  const same = (a, b) => nameMatches(a, b, { aliases: CS_ALIASES }).match;
  const tips = db.prepare(`
    SELECT team1, team2, created_at FROM market_tips_shadow
    WHERE sport IN ('cs', 'cs2') AND result IS NULL AND COALESCE(archived, 0) = 0
      AND (market LIKE 'handicap_rounds_map%' OR market LIKE 'total_rounds_map%')`).all();
  if (!tips.length) return [];
  const rows = db.prepare(`
    SELECT match_id, game, team1, team2, winner, final_score, resolved_at, result_meta_json
    FROM match_results
    WHERE game IN ('cs', 'cs2', 'counterstrike') AND winner IS NOT NULL AND resolved_at >= ?
      AND (result_meta_json IS NULL OR result_meta_json NOT LIKE '%"maps":%')
      -- per-map rows (cs_ps_<id>_MAP2) carry no series score to align maps with: only the series row is ingestable
      AND match_id NOT LIKE '%!_MAP_' ESCAPE '!'
    ORDER BY CASE WHEN match_id LIKE 'hltv_%' THEN 0 ELSE 1 END, resolved_at DESC`).all(sinceIso);
  const ms = (v) => new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`).getTime();
  return rows.filter((mr) => tips.some((t) => Math.abs(ms(t.created_at) - ms(mr.resolved_at)) < 3 * 86400e3
    && ((same(t.team1, mr.team1) && same(t.team2, mr.team2)) || (same(t.team1, mr.team2) && same(t.team2, mr.team1)))));
}

/**
 * Bulk ingest pra todos CS matches resolved nos últimos N dias sem result_meta_json.
 *
 * @param {Database} db
 * @param {object} opts — { days=14, limit=50, dryRun=false }
 * @returns {Promise<{examined:number, ingested:number, skipped:number, errors:array}>}
 */
async function bulkIngest(db, opts = {}) {
  const days = Math.max(1, Math.min(30, parseInt(opts.days || 14, 10) || 14));
  const limit = Math.max(1, Math.min(200, parseInt(opts.limit || 50, 10) || 50));
  const dryRun = !!opts.dryRun;
  const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();

  // CS uses game='cs2' OR similar. Schema mostra game column.
  // 2026-05-21: PRIORITIZE hltv_* rows (têm matchId direto extraível) — populated
  // pelo cron syncHltvResults (lib/hltv-results-sync). cs2_ps_* rows precisam lookup
  // findHltvFinishedMatchByTeams que tem sido instável (CF block). Buscar hltv_*
  // PRIMEIRO, depois propagar result_meta_json pra cs2_ps_* rows com teams+date match.
  const rows = pendingRoundsMatches(db, cutoff).slice(0, limit);

  const out = { examined: rows.length, ingested: 0, skipped: 0, errors: [], samples: [] };

  for (const mr of rows) {
    if (dryRun) {
      out.samples.push({ match_id: mr.match_id, team1: mr.team1, team2: mr.team2, resolved_at: mr.resolved_at });
      continue;
    }
    const r = await ingestForMatch(db, mr);
    if (r.ok) {
      out.ingested++;
      out.samples.push({ match_id: mr.match_id, maps: r.maps_count, source: r.source });
    } else {
      out.skipped++;
      out.errors.push({ match_id: mr.match_id, reason: r.reason });
    }
    // Rate-limit HLTV: 1.5s entre calls
    await new Promise(r => setTimeout(r, 1500));
  }

  const _reasonAgg = {};
  for (const e of out.errors) {
    const cat = String(e?.reason || 'unknown').split(':')[0].trim();
    _reasonAgg[cat] = (_reasonAgg[cat] || 0) + 1;
  }
  const _reasonsTop = Object.entries(_reasonAgg).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([c, n]) => `${c}=${n}`).join(', ');
  log('INFO', 'CS-PERMAP-INGEST', `bulk done: examined=${out.examined} ingested=${out.ingested} skipped=${out.skipped} errors=${out.errors.length}${_reasonsTop ? ` | top reasons: ${_reasonsTop}` : ''}`);
  return out;
}

module.exports = {
  pendingRoundsMatches,
  ingestForMatch,
  bulkIngest,
  mapsFromHltvResults,
  isRoundScore,
};
