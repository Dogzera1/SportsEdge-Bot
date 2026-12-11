'use strict';

/**
 * hltv-parse.js — turns raw HLTV page captures into plain objects for the CS analysis
 * environment (display-only, never feeds tips/EV/Kelly).
 *
 * A capture is what the collection runbook saves from the browser:
 *   { kind, url, capturedAt, text, links:[{text, href}], meta? }
 * `text` is the page content's innerText; `href` is a pathname (no query string).
 * Parsing lives here, not in the browser, so an HLTV layout change is fixed in one tested place.
 */

function lines(cap) {
  return String(cap?.text || '').split('\n').map(s => s.trim()).filter(Boolean);
}

function pct(s) {
  const v = String(s ?? '').replace('%', '').replace(',', '.').trim();
  if (!v || v === '-') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

function int(s) {
  const n = parseInt(String(s ?? '').replace(/[^\d-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function wdl(s) {
  const m = /(\d+)\s*\/\s*(\d+)\s*\/\s*(\d+)/.exec(String(s || ''));
  return m ? { wins: +m[1], draws: +m[2], losses: +m[3] } : { wins: null, draws: null, losses: null };
}

// Value on the line after the first exact `label` at or after `from` (and before `to`).
function after(ls, label, from = 0, to = ls.length) {
  for (let i = from; i < to - 1; i++) if (ls[i] === label) return ls[i + 1];
  return null;
}

// Map-wide stats pages put the value on the line BEFORE its label.
function before(ls, label) {
  const i = ls.indexOf(label);
  return i > 0 ? ls[i - 1] : null;
}

function urlParts(url, re) {
  const m = re.exec(String(url || '').split('?')[0]);
  return m || [];
}

function parseTeamMap(cap) {
  const [, mapId, teamId] = urlParts(cap.url, /\/stats\/teams\/map\/(\d+)\/(\d+)\//);
  const ls = lines(cap);
  const title = ls.find(l => / raw stats$/.test(l));
  const r = wdl(after(ls, 'Wins / draws / losses'));
  return {
    teamId: int(teamId), mapId: int(mapId), map: title ? title.replace(/ raw stats$/, '') : null,
    played: int(after(ls, 'Times played')), ...r,
    roundsPlayed: int(after(ls, 'Total rounds played')), roundsWon: int(after(ls, 'Rounds won')),
    pistols: int(after(ls, 'Pistol rounds')), pistolsWon: int(after(ls, 'Pistol rounds won')),
    ctRoundPct: pct(after(ls, 'CT round win percent')), tRoundPct: pct(after(ls, 'T round win percent')),
    pickPct: pct(after(ls, 'Pick percent')), banPct: pct(after(ls, 'Ban percent')),
  };
}

function parseTeamMaps(cap) {
  const [, teamId] = urlParts(cap.url, /\/stats\/teams\/maps\/(\d+)\//);
  const ls = lines(cap);
  const starts = [];
  for (let i = 0; i < ls.length - 1; i++) if (ls[i + 1] === 'Wins / draws / losses') starts.push(i);
  const maps = starts.map((s, k) => {
    const end = k + 1 < starts.length ? starts[k + 1] : ls.length;
    const map = ls[s];
    const link = (cap.links || []).find(l => l.text === map && /\/stats\/teams\/map\/\d+\//.test(l.href || ''));
    const [, mapUrlId] = link ? urlParts(link.href, /\/stats\/teams\/map\/(\d+)\//) : [];
    return {
      map, ...wdl(after(ls, 'Wins / draws / losses', s, end)),
      winPct: pct(after(ls, 'Win rate', s, end)),
      fkRoundWinPct: pct(after(ls, 'Round win-% after getting first kill', s, end)),
      fdRoundWinPct: pct(after(ls, 'Round win-% after receiving first death', s, end)),
      pickPct: pct(after(ls, 'Pick %', s, end)), banPct: pct(after(ls, 'Ban %', s, end)),
      mapUrlId: int(mapUrlId),
    };
  });
  return { teamId: int(teamId), maps };
}

function parseMapSide(cap) {
  const [, mapId, name] = urlParts(cap.url, /\/stats\/maps\/map\/(\d+)\/([^/]+)/);
  const ls = lines(cap);
  return {
    mapId: int(mapId), map: name ? decodeURIComponent(name) : null,
    ctRoundPct: pct(before(ls, 'CT round win')), tRoundPct: pct(before(ls, 'T round win')),
    ctPistolPct: pct(before(ls, 'CT win pistol')), tPistolPct: pct(before(ls, 'T win pistol')),
    ctR2ConvPct: pct(before(ls, 'CT Round 2 conversion')), tR2ConvPct: pct(before(ls, 'T Round 2 conversion')),
  };
}

function parseMatchesList(cap) {
  const seen = new Map();
  for (const l of cap.links || []) {
    const m = /^\/matches\/(\d+)\/([^/?#]+)$/.exec(l.href || '');
    if (m && !seen.has(+m[1])) seen.set(+m[1], { matchId: +m[1], slug: m[2] });
  }
  return [...seen.values()];
}

function parseMatchPage(cap) {
  const [, matchId, slug] = urlParts(cap.url, /\/matches\/(\d+)\/([^/]+)/);
  const ls = lines(cap);
  const teams = [];
  for (const l of cap.links || []) {
    const m = /^\/team\/(\d+)\/([^/?#]+)/.exec(l.href || '');
    if (!m) continue;
    const known = teams.find(x => x.id === +m[1]);
    if (!known) teams.push({ id: +m[1], name: l.text, slug: m[2] });
    else if (!known.name) known.name = l.text;
  }
  const event = (cap.links || []).find(l => /^\/events\/\d+\//.test(l.href || ''));
  const fmt = /Best of (\d)(?:\s*\((LAN|Online)\))?/.exec(cap.text || '');
  const unix = Number(cap.meta?.unix);
  const stepRe = /^(\d+)\.\s+(.+)$/;
  const vetoSim = [];
  const veto = [];
  if (ls.includes('Veto simulation')) {
    ls.forEach((l, i) => {
      const m = stepRe.exec(l);
      if (m) vetoSim.push({ step: +m[1], text: m[2], pct: /^\d+%$/.test(ls[i + 1] || '') ? pct(ls[i + 1]) : null });
    });
  } else {
    for (const l of ls) { const m = stepRe.exec(l); if (m) veto.push(m[2]); }
  }
  // Played maps follow from the veto: picks in order, then the leftover map.
  const maps = [];
  for (const v of veto) {
    const m = /\bpicked (.+)$/.exec(v) || /^(.+) was left over$/.exec(v);
    if (m) maps.push(m[1].trim());
  }
  return {
    matchId: int(matchId), slug: slug || null, team1: teams[0] || null, team2: teams[1] || null,
    event: event ? event.text : null, startAt: Number.isFinite(unix) && unix > 0 ? new Date(unix).toISOString() : null,
    bestOf: fmt ? +fmt[1] : null, isLan: fmt ? fmt[2] === 'LAN' : false,
    vetoSim, veto, maps,
  };
}

/**
 * /stats/teams/matches page, captured as compact lines (scripts/cs-hltv-unpack.js teamMatches):
 *   E|<idx>|<event>   and   M|dd/mm/yy|mapstatsid|oppId|oppName|map|roundsTeam|roundsOpp|W/L|eventIdx
 *   (captures saved before 2026-12-11 carry an extra oppSlug field after oppId; it is dropped)
 * Rounds are from the page team's side. W/L is only a cross-check of the score.
 */
function parseTeamMatches(cap) {
  const [, teamId, teamSlug] = urlParts(cap.url, /\/stats\/teams\/matches\/(\d+)\/([^/]+)/);
  const events = [];
  const rows = [];
  for (const line of String(cap.text || '').split('\n')) {
    const f = line.split('|');
    if (f[0] === 'E') events[Number(f[1])] = f[2];
    if (f[0] !== 'M') continue;
    if (f.length === 11) f.splice(4, 1);
    const [, date, msid, oppId, oppName, map, a, b, wl, ev] = f;
    // mapstats_id is the PK: a NULL one would insert a new row on every re-ingest.
    if (!/^\d+$/.test(msid) || !/^\d{2}\/\d{2}\/\d{2}$/.test(date) || int(a) == null || int(b) == null) {
      throw new Error(`malformed row: ${line}`);
    }
    const [dd, mm, yy] = date.split('/');
    const row = { mapstatsId: int(msid), playedOn: `20${yy}-${mm}-${dd}`, oppId: oppId ? int(oppId) : null,
      oppName, map, roundsTeam: int(a), roundsOpp: int(b),
      event: events[Number(ev)] || null };
    const won = row.roundsTeam > row.roundsOpp;
    if ((wl === 'W') !== won || (wl === 'L') !== (row.roundsTeam < row.roundsOpp)) {
      throw new Error(`W/L mismatch at mapstatsid ${row.mapstatsId}`);
    }
    rows.push(row);
  }
  return { teamId: int(teamId), teamSlug: teamSlug || null, rows };
}

module.exports = {
  pct, parseTeamMap, parseTeamMaps, parseMapSide, parseMatchesList, parseMatchPage, parseTeamMatches,
};
