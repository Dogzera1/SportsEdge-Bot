'use strict';

// Pure VLR.gg HTML parsers for the Valorant Lab (display-only). No I/O: callers fetch and store.
// Missing sections yield null / [] instead of throwing, because VLR pages are partial before and during a match.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, k) => {
    if (k[0] === '#') {
      const cp = /^#x/i.test(k) ? parseInt(k.slice(2), 16) : Number(k.slice(1));
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[k] ?? m;
  });
}

function text(html) {
  return decode(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function first(html, re) {
  const m = html.match(re);
  return m ? m[1] : null;
}

function num(s) {
  if (s == null) return null;
  const v = parseFloat(String(s).replace('%', ''));
  return Number.isFinite(v) ? v : null;
}

function between(html, start, end) {
  const i = html.indexOf(start);
  if (i < 0) return '';
  const j = html.indexOf(end, i + start.length);
  return html.slice(i, j < 0 ? html.length : j);
}

// VLR's data-utc-ts is really US Eastern wall time (checked 2026-12: "13:00:00" shown as 3:00 PM -03).
// Try EST then EDT and keep the offset whose New York rendering gives back the same wall clock.
const NY_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
  day: 'numeric', hour: 'numeric', minute: 'numeric' });

function easternToIso(s) {
  const m = s && s.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map(x => Number(x || 0));
  const wall = Date.UTC(y, mo - 1, d, h, mi, se);
  for (const offsetH of [5, 4]) {
    const utc = wall + offsetH * 3600e3;
    const parts = Object.fromEntries(NY_FMT.formatToParts(new Date(utc)).map(p => [p.type, p.value]));
    if (Number(parts.day) === d && Number(parts.hour) === h) return new Date(utc).toISOString();
  }
  return new Date(wall + 5 * 3600e3).toISOString();
}

function slashDate(s) {
  return s ? s.trim().replace(/\//g, '-') : null;
}

function parseVeto(vetoText) {
  if (!vetoText) return [];
  const steps = [];
  for (const part of decode(vetoText).split(';')) {
    const s = part.replace(/\s+/g, ' ').trim();
    let m = s.match(/^(.+?) (ban|pick) (.+)$/i);
    if (m) {
      steps.push({ teamSlugOrName: m[1], action: m[2].toLowerCase(), map: m[3] });
      continue;
    }
    m = s.match(/^(.+?) remains$/i);
    if (m) steps.push({ teamSlugOrName: null, action: 'remains', map: m[1] });
  }
  return steps;
}

function headerTeam(html, n) {
  const m = html.match(new RegExp(`<a class="match-header-link[^"]*\\bmod-${n}\\b[^"]*"([^>]*)>([\\s\\S]*?)</a>`));
  if (!m) return null;
  const href = m[1].match(/href="\/team\/(\d+)\/([^"\/]+)"/);
  const name = text(first(m[2], /class="wf-title-med[^"]*">([\s\S]*?)<\/div>/) || '');
  if (!href || !name || name === 'TBD') return null;
  return { id: Number(href[1]), name, slug: href[2] };
}

function headerStatus(html) {
  if (!html.includes('match-header-vs')) return null;
  const notes = [...html.matchAll(/class="match-header-vs-note([^"]*)">([\s\S]*?)<\/div>/g)];
  if (notes.some(n => /mod-live/.test(n[0]) || text(n[2]).toLowerCase() === 'live')) return 'live';
  if (notes.some(n => text(n[2]).toLowerCase() === 'final')) return 'finished';
  return 'upcoming';
}

function headerScore(html) {
  const spans = [...between(html, 'class="match-header-vs-score"', 'class="match-header-link wf-link-hover mod-2"')
    .matchAll(/class="match-header-vs-score-(\w+)">\s*(\d+)\s*</g)];
  if (spans.length < 2) return null;
  return { t1: Number(spans[0][2]), t2: Number(spans[1][2]), t1Won: spans[0][1] === 'winner',
    t2Won: spans[1][1] === 'winner' };
}

function gameBlocks(html) {
  const starts = [...html.matchAll(/<div class="vm-stats-game[^"]*" data-game-id="([^"]+)">/g)];
  return starts.map((s, i) => ({
    gameId: s[1],
    body: html.slice(s.index, i + 1 < starts.length ? starts[i + 1].index : html.length),
  }));
}

function sideCounts(teamHtml) {
  const spans = [...teamHtml.matchAll(/<span class="mod-(t|ct|ot)?">\s*(\d+)\s*<\/span>/g)];
  const get = cls => {
    const s = spans.find(x => x[1] === cls);
    return s ? Number(s[2]) : null;
  };
  const firstCls = spans[0] && spans[0][1];
  return { atk: get('t'), def: get('ct'), start: firstCls === 't' ? 'atk' : firstCls === 'ct' ? 'def' : null };
}

function parseMap(body, pos, team1, team2) {
  const header = between(body, 'vm-stats-game-header', 'class="vlr-rounds"');
  const map = text(first(header, /class="map-name">\s*<span[^>]*>([^<]*)/) || '');
  if (!map || map === 'TBD') return null;
  const left = between(header, '<div class="team">', '<div class="map">');
  const ri = header.indexOf('<div class="team mod-right">');
  const right = ri < 0 ? '' : header.slice(ri);
  const s1 = sideCounts(left);
  const s2 = sideCounts(right);
  const picker = first(header, /class="picked mod-(\d)/);
  const pickedTeam = picker === '1' ? team1 : picker === '2' ? team2 : null;
  return {
    // String: vlr_match_maps.picked_by is TEXT and a JS number would be stored as "623.0".
    pos, map, pickedBy: pickedTeam ? String(pickedTeam.id) : null,
    t1Rounds: num(first(left, /class="score[^"]*"[^>]*>\s*(\d+)/)),
    t2Rounds: num(first(right, /class="score[^"]*"[^>]*>\s*(\d+)/)),
    t1AtkRw: s1.atk, t1DefRw: s1.def, t2AtkRw: s2.atk, t2DefRw: s2.def, t1StartSide: s1.start,
  };
}

function cell(row, col) {
  const v = first(row, new RegExp(`data-col="${col}"[^>]*>[\\s\\S]*?<span class="side mod-both[^"]*">([^<]*)<`));
  return v == null ? null : num(decode(v));
}

function parsePlayerRow(row, mapPos, team) {
  const playerId = num(first(row, /href="\/player\/(\d+)\//));
  if (playerId == null) return null;
  const acs = cell(row, 'acs');
  const k = cell(row, 'kills');
  if (acs == null && k == null) return null;
  const agents = [...row.matchAll(/<img[^>]*\/agents\/[^>]*title="([^"]+)"/g)].map(m => m[1]);
  return {
    mapPos, playerId, playerName: text(first(row, /class="ovw-player-name[^"]*">([^<]*)</) || '') || null,
    teamId: team ? team.id : null, agent: agents.length ? agents.join(',') : null,
    rating: cell(row, 'rating2'), acs, k, d: cell(row, 'deaths'), a: cell(row, 'assists'), kast: cell(row, 'kast'),
    adr: cell(row, 'adr'), hsPct: cell(row, 'hsp'), fk: cell(row, 'fb'), fd: cell(row, 'fd'),
  };
}

function blockTables(body) {
  return body.split('class="ovw-table"').slice(1, 3);
}

function blockPlayers(body, mapPos, teams) {
  const out = [];
  blockTables(body).forEach((table, idx) => {
    for (const row of table.split('class="ovw-row"').slice(1)) {
      const p = parsePlayerRow(row, mapPos, teams[idx]);
      if (p) out.push(p);
    }
  });
  return out;
}

function tableTags(body) {
  return blockTables(body).map(t => {
    const tag = first(t, /class="ovw-player-tag[^"]*">([^<]+)</);
    return tag ? text(tag) : null;
  });
}

function parseH2h(html) {
  const sect = between(html, 'class="wf-card match-h2h', 'class="wf-card mod-dark match-histories');
  const names = [...sect.matchAll(/class="match-h2h-header-team[^"]*">[\s\S]*?<div>([^<]+)<\/div>/g)]
    .map(m => text(m[1]));
  return sect.split('class="wf-module-item mod-h2h').slice(1).map(item => {
    const rf = first(item, /<span class="rf[^"]*"[^>]*>\s*(\d+)/);
    const ra = first(item, /<span class="ra[^"]*"[^>]*>\s*(\d+)/);
    const winner = /class="rf mod-win/.test(item) ? names[0] : /class="ra mod-win/.test(item) ? names[1] : null;
    return {
      date: slashDate(first(item, /class="match-h2h-matches-date">([^<]*)</)),
      winner: winner || null,
      score: rf != null && ra != null ? `${rf}-${ra}` : null,
      event: text(first(item, /class="match-h2h-matches-event-name[^"]*">([^<]*)</) || '') || null,
    };
  });
}

function parsePastCard(card) {
  return [...card.matchAll(/<a href="\/(\d+)\/[^"]*" class="match-histories-item[\s\S]*?<\/a>/g)].map(m => {
    const rf = first(m[0], /<span class="rf[^"]*"[^>]*>\s*(\d+)/);
    const ra = first(m[0], /<span class="ra[^"]*"[^>]*>\s*(\d+)/);
    return {
      matchId: Number(m[1]),
      date: slashDate(first(m[0], /class="match-histories-item-date">([^<]*)</)),
      opp: text(first(m[0], /class="match-histories-item-opponent-name[^"]*">([^<]*)</) || '') || null,
      score: rf != null && ra != null ? `${rf}-${ra}` : null,
    };
  });
}

// A TBD side has no history card, so a lone card belongs to whichever side is known.
function parsePast(html, team1) {
  const cards = html.split('class="wf-card mod-dark match-histories').slice(1, 3).map(parsePastCard);
  if (cards.length === 1 && !team1) return { t1: [], t2: cards[0] };
  return { t1: cards[0] || [], t2: cards[1] || [] };
}

/**
 * Overview page /<id>/<slug>. score is the "t1-t2" string vlr_matches.score stores (Task 1 contract, R5);
 * pickedBy is the picking team's id; players with mapPos 0 are the all-maps totals (agent = comma list).
 */
function parseMatchPage(rawHtml) {
  const html = String(rawHtml || '').replace(/<!--[\s\S]*?-->/g, '');
  const team1 = headerTeam(html, 1);
  const team2 = headerTeam(html, 2);
  const status = headerStatus(html);
  const sc = status && status !== 'upcoming' ? headerScore(html) : null;
  const eventBlock = first(html, /class="match-header-event">([\s\S]*?)<\/a>/) || '';
  const seriesHtml = first(eventBlock, /(<div class="match-header-event-series">[\s\S]*?<\/div>)/);
  const dateHtml = between(html, 'class="match-header-date"', 'class="match-header-vs"');
  const blocks = gameBlocks(html);
  const teams = [team1, team2];

  const maps = [];
  const players = [];
  let pos = 0;
  for (const b of blocks) {
    if (b.gameId === 'all') {
      players.push(...blockPlayers(b.body, 0, teams));
      continue;
    }
    pos += 1;
    const m = parseMap(b.body, pos, team1, team2);
    if (!m) continue;
    maps.push(m);
    players.push(...blockPlayers(b.body, pos, teams));
  }
  const tags = blocks.length ? tableTags(blocks[0].body) : [];
  if (team1) team1.tag = tags[0] || null;
  if (team2) team2.tag = tags[1] || null;

  let winnerId = null;
  if (status === 'finished' && sc) winnerId = (sc.t1Won ? team1 : sc.t2Won ? team2 : null)?.id ?? null;
  return {
    slug: first(html, /rel="canonical" href="https?:\/\/www\.vlr\.gg\/\d+\/([^"\/?]+)"/),
    team1, team2,
    event: text(seriesHtml ? eventBlock.replace(seriesHtml, '') : eventBlock) || null,
    stage: seriesHtml ? text(seriesHtml) || null : null,
    startAt: easternToIso(first(dateHtml, /data-utc-ts="([^"]+)"/)),
    bestOf: num(first(html, /class="match-header-vs-note">\s*Bo(\d)\s*</)),
    patch: first(dateHtml, /Patch\s+([\d.]+)/),
    status,
    veto: parseVeto(text(first(html, /class="match-header-note">([\s\S]*?)<\/div>/) || '')),
    h2h: parseH2h(html),
    past: parsePast(html, team1),
    winnerId,
    score: sc ? `${sc.t1}-${sc.t2}` : null,
    maps, players,
  };
}

function ecoCell(td) {
  const m = td.match(/class="ecm-score">\s*(\d+)\s*<span class="ecm-of">\s*\/\s*(\d+)/);
  return m ? { w: Number(m[1]), p: Number(m[2]) } : { w: 0, p: 0 };
}

function ecoRows(table) {
  return [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(r => r[1]).filter(r => r.includes('<td'))
    .map(r => ({ html: r, cells: [...r.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(c => ecoCell(c[1])) }));
}

function sumCells(row) {
  return (row ? row.cells : []).reduce((acc, c) => ({ w: acc.w + c.w, p: acc.p + c.p }), { w: 0, p: 0 });
}

/**
 * Economy tab. teamName is what the tab shows (usually the team tag, e.g. "SP"); teamIdx (1|2) is the
 * header side, so the fetcher can map rows to team ids even when the tag differs from the team name.
 * eco/half/full = rounds won/played while on that buy, summed over the opponent's buy types.
 */
function parseEconomy(rawHtml) {
  const html = String(rawHtml || '').replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  let pos = 0;
  for (const b of gameBlocks(html)) {
    if (b.gameId === 'all') continue;
    pos += 1;
    const tables = [...b.body.matchAll(/<table class="ecm[^"]*">([\s\S]*?)<\/table>/g)].map(m => ecoRows(m[1]));
    if (tables.length < 4) continue;
    tables[0].slice(0, 2).forEach((row, i) => {
      const team = row.html.match(/class="ecm-team mod-(\d)">[\s\S]*?<span>([^<]+)<\/span>/);
      const pistol = row.cells[0] || { w: 0, p: 0 };
      const conv = row.cells[1] || { w: 0, p: 0 };
      const [eco, half, full] = [1, 2, 3].map(t => sumCells(tables[t][i]));
      out.push({
        mapPos: pos, teamName: team ? text(team[2]) : null, teamIdx: team ? Number(team[1]) : i + 1,
        pistolW: pistol.w, pistolP: pistol.p, convW: conv.w, convP: conv.p, ecoW: eco.w, ecoP: eco.p,
        halfW: half.w, halfP: half.p, fullW: full.w, fullP: full.p,
      });
    });
  }
  return out;
}

/** True when the page has per-map blocks: an economy tab with blocks but no tables is legitimately empty. */
function hasGameBlocks(rawHtml) {
  return gameBlocks(String(rawHtml || '')).some(b => b.gameId !== 'all');
}

/** /matches list. startAt stays null: the list prints times in the viewer's IP timezone, the match page has it. */
function parseUpcomingList(rawHtml) {
  const html = String(rawHtml || '');
  const items = html.matchAll(
    /<a(?=[^>]*class="[^"]*\bmatch-item\b[^"]*")(?=[^>]*href="\/([^"\/]+)\/([^"]*)")[^>]*>([\s\S]*?)<\/a>/g);
  const out = [];
  for (const [, id, slug, body] of items) {
    if (!/^\d+$/.test(id)) continue;
    const names = [...body.matchAll(/class="match-item-vs-team-name">\s*<div class="text-of">([\s\S]*?)<\/div>/g)]
      .map(m => text(m[1]))
      .map(n => (n && n !== 'TBD' ? n : null));
    const ev = first(body,
      /class="match-item-event text-of">\s*<div class="match-item-event-series[^"]*">[\s\S]*?<\/div>([\s\S]*?)<\/div>/);
    out.push({ matchId: Number(id), slug, team1: names[0] ?? null, team2: names[1] ?? null, startAt: null,
      event: ev ? text(ev) || null : null });
  }
  return out;
}

function paddedDate(s) {
  const [y, m, d] = s.split('/');
  return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

function mapAggregate(row) {
  const v = [...row.matchAll(/<div class="mod-first[^"]*"[^>]*>([\s\S]*?)<\/div>/g)].map(m => text(m[1]));
  const head = v[0] && v[0].match(/^(.+?) \((\d+)\)$/);
  if (!head || v.length < 12) return null;
  const n = v.map(num);
  return { map: head[1], played: Number(head[2]), wins: n[2], losses: n[3], atkFirst: n[4], defFirst: n[5],
    atkRw: n[7], atkRl: n[8], defRw: n[10], defRl: n[11] };
}

function mapComps(row, map) {
  return [...row.matchAll(/<div class="agent-comp-agg[^"]*"[^>]*>([\s\S]*?)<\/div>/g)]
    .map(m => ({ map, agents: [...m[1].matchAll(/\/agents\/([\w-]+)\.png/g)].map(a => a[1]),
      times: num(first(m[1], /\((\d+)\)/)) }))
    .filter(c => c.agents.length === 5 && c.times != null);
}

// Halves are listed in play order, so the first atk/def label is the starting side. A row without both halves
// (forfeit or missing data) is dropped: it carries no round split to aggregate. A row without opponent is dropped
// too: opp_name is part of the vlr_team_map_games key.
function mapGame(row, map) {
  const date = first(row, /<div>\s*(\d{4}\/\d{1,2}\/\d{1,2})\s*<\/div>/);
  const score = row.match(/class="game-score">\s*(\d+)\/(\d+)/);
  const halves = row.split('class="game-half"').slice(1).map(h => ({
    side: text(first(h, /class="game-half-label[^"]*">([^<]*)</) || '').toLowerCase(),
    wl: h.match(/<div>\s*(\d+)\/(\d+)\s*<\/div>/),
  })).filter(h => h.side && h.wl);
  const half = side => halves.find(h => h.side === side);
  const [atk, def, ot] = ['atk', 'def', 'ot'].map(half);
  const oppName = text(first(row, /class="game-vs">[\s\S]*?class="text-of">([^<]*)</) || '') || null;
  if (!date || !score || !atk || !def || !oppName) return null;
  const ev = row.split('class="game-event-name"')[1] || '';
  const [stage, event] = [...ev.matchAll(/<div class="text-of[^"]*"[^>]*>([^<]*)<\/div>/g)].map(m => text(m[1]));
  return {
    map, playedOn: paddedDate(date),
    oppName,
    roundsFor: Number(score[1]), roundsAgainst: Number(score[2]),
    atkW: Number(atk.wl[1]), atkL: Number(atk.wl[2]), defW: Number(def.wl[1]), defL: Number(def.wl[2]),
    otW: ot ? Number(ot.wl[1]) : 0, otL: ot ? Number(ot.wl[2]) : 0,
    startSide: halves.find(h => h.side === 'atk' || h.side === 'def').side,
    event: event || null, stage: stage || null,
  };
}

/**
 * /team/stats/<id>/<slug>. Output feeds replaceTeamStats as-is. Each map's game rows follow its aggregate row,
 * so the current map is carried down instead of read from the row's "mod-<Map>" class (unsafe for spaced names).
 * event = the light line of the game (e.g. "Playoffs"), stage = the bold line (e.g. "Grand Final").
 */
function parseTeamStats(rawHtml) {
  const html = String(rawHtml || '').replace(/<!--[\s\S]*?-->/g, '');
  const tbody = between(html, 'class="wf-table mod-team-maps"', '</table>');
  const out = { maps: [], comps: [], games: [] };
  let map = null;
  for (const [, cls, row] of tbody.matchAll(/<tr([^>]*)>([\s\S]*?)<\/tr>/g)) {
    if (/mod-toggle/.test(cls)) {
      const g = map && mapGame(row, map);
      if (g) out.games.push(g);
      continue;
    }
    const agg = mapAggregate(row);
    if (!agg) continue;
    map = agg.map;
    out.maps.push(agg);
    out.comps.push(...mapComps(row, map));
  }
  return out;
}

function rosterItems(section) {
  return section.split('class="team-roster-item"').slice(1).map(item => ({
    playerId: num(first(item, /href="\/player\/(\d+)\//)),
    alias: text(first(item, /class="team-roster-item-name-alias">([\s\S]*?)<\/div>/) || '') || null,
    name: text(first(item, /class="team-roster-item-name-real">([\s\S]*?)<\/div>/) || '') || null,
    role: text(first(item, /team-roster-item-name-role">([\s\S]*?)<\/div>/) || '') || null,
  }));
}

// The "Current Roster" heading has a tab between the words on VLR, so the card is located from its first item.
function rosterCard(html) {
  const i = html.indexOf('class="team-roster-item"');
  if (i < 0) return '';
  const j = html.indexOf('<h2', i);
  return html.slice(Math.max(0, html.lastIndexOf('class="wf-card"', i)), j < 0 ? html.length : j);
}

/** /team/<id>/<slug> roster card; the "players" and "staff" module labels split it. */
function parseRoster(rawHtml) {
  const card = rosterCard(String(rawHtml || ''));
  const out = { players: [], staff: [] };
  for (const part of card.split('class="wf-module-label"').slice(1)) {
    const label = text(first(part, /^[^>]*>([^<]*)</) || '').toLowerCase();
    const items = rosterItems(part);
    if (label === 'players') {
      out.players.push(...items.filter(p => p.playerId != null && p.alias)
        .map(p => ({ playerId: p.playerId, alias: p.alias, name: p.name })));
    } else if (label === 'staff') {
      out.staff.push(...items.filter(p => p.alias).map(p => ({ alias: p.alias, role: p.role })));
    }
  }
  return out;
}

module.exports = {
  parseUpcomingList, parseMatchPage, parseEconomy, hasGameBlocks, parseVeto, parseTeamStats, parseRoster,
};
