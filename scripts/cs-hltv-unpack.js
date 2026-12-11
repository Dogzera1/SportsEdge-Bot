'use strict';
// Batch transport for the weekly HLTV collection (skill cs-hltv-collect). javascript_tool output is cut at ~1 KB,
// so captures pile up in the tab's sessionStorage (it survives same-origin navigation), are packed in the page
// (label lines → ~N, checksum) and read back in slices; this script checks the checksum and writes one
// capture file per page for cs-hltv-ingest.
//   node scripts/cs-hltv-unpack.js --snippet                       → bootstrap JS to run once in the HLTV tab
//   node scripts/cs-hltv-unpack.js <packed.json> <dir> <len:hash>  → verify + write <dir>/<kind>-<id>.json
const fs = require('fs');
const path = require('path');

// Exact whole-line labels of team-maps, team-map and map-side sections. Order is the wire format: append only.
const DICT = ['Wins / draws / losses', 'Win rate', 'Round win-% after getting first kill',
  'Round win-% after receiving first death', 'Pick %', 'Ban %', 'Times played', 'Total rounds played', 'Rounds won',
  'Win percent', 'Pistol rounds', 'Pistol rounds won', 'Pistol round win percent', 'CT round win percent',
  'T round win percent', 'Pick percent', 'Ban percent', 'Counter-Terrorist stats', 'Terrorist stats',
  'CT round win', 'CT win pistol', 'CT Round 2 conversion', 'CT Round win percent after getting first kill',
  'CT Round win percent after receiving first death', 'T round win', 'T win pistol', 'T Round 2 conversion',
  'T Round win percent after getting first kill', 'T Round win percent after receiving first death'];
const MAP_LINK = '/stats/teams/map/';

function checksum(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return `${s.length}:${h}`;
}

// Runs in the page too (inlined by --snippet): keep it self-contained.
function packCaps(caps, dict) {
  const token = /^~\d+$/;
  if (caps.some(c => String(c.text).split('\n').some(l => token.test(l)))) return null;
  return caps.map(c => ({
    k: c.kind, u: c.url, c: c.capturedAt, m: c.meta,
    t: String(c.text).split('\n').map((l) => { const i = dict.indexOf(l); return i >= 0 ? `~${i}` : l; }).join('\n'),
    l: (c.links || []).map(x => [x.text, x.href.startsWith('/stats/teams/map/') ? `~${x.href.slice(17)}` : x.href]),
  }));
}

// Runs in the page too. Pages carry NBSP and "·": escaped as \uXXXX the slices are plain ASCII, so a transcription
// cannot swap an invisible character (the checksum caught exactly that on the first live test).
function asciiJson(x) {
  return JSON.stringify(x).replace(/[\u007f-￿]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function unpackCap(p) {
  return {
    kind: p.k, url: p.u, capturedAt: p.c, meta: p.m,
    text: p.t.split('\n').map(l => (/^~\d+$/.test(l) ? DICT[Number(l.slice(1))] : l)).join('\n'),
    links: (p.l || []).map(([text, h]) => ({ text, href: h.startsWith('~') ? MAP_LINK + h.slice(1) : h })),
  };
}

function fileName(cap) {
  const p = cap.url.split('/').filter(Boolean);
  if (cap.kind === 'match') return `match-${p[1]}.json`;
  if (cap.kind === 'team-maps') return `team-maps-${p[3]}.json`;
  if (cap.kind === 'team-map') return `team-map-${p[3]}-${p[4]}.json`;
  if (cap.kind === 'map-side') return `map-side-${p[3]}.json`;
  if (cap.kind === 'team-matches') return `team-matches-${p[3]}.json`;
  throw new Error(`unknown capture kind: ${cap.kind}`);
}

// Runs in the page (inlined by --snippet). kind: matches | match | team-maps | team-map | map-side | team-matches.
function capture(KIND) {
  if (/Um momento|Just a moment|Attention Required/i.test(document.title)) return `!!CHALLENGE ${document.title}`;
  const root = document.querySelector('.contentCol') || document.body;
  if (KIND === 'matches') {
    const ids = new Set();
    for (const a of root.querySelectorAll('a[href]')) {
      const h = (a.getAttribute('href') || '').split('?')[0];
      if (/^\/matches\/\d+\/.+-vs-/.test(h)) ids.add(h.slice(9));
    }
    window.__ids = [...ids].join(' ');
    return `${ids.size} slugs, ${window.__ids.length} chars`;
  }
  if (KIND === 'team-matches') return teamMatches(root);
  const full = root.innerText.replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n');
  const find = (p, from) => {
    if (!(p instanceof RegExp)) return full.indexOf(p, from);
    const k = full.slice(from).search(p);
    return k < 0 ? -1 : k + from;
  };
  const cut = (a, b) => {
    const i = find(a, 0);
    if (i < 0) return null;
    const j = b ? find(b, i + 1) : -1;
    return full.slice(i, j > i ? j : undefined);
  };
  const SECTION = {
    match: () => cut('', /\nWatch(\(|\n)/), // BO1/TBA pages have "Watch\n", BO3 "Watch("
    'team-maps': () => {
      const s = cut('Map overview', 'TEAM CONTEXT');
      return s && s.replace(/\n(Biggest win|Biggest defeat|Total rounds)\n[^\n]*/g, '');
    },
    'team-map': () => cut(/[^\n]* raw stats\n/, 'Side breakdown'),
    'map-side': () => cut('Counter-Terrorist stats', 'MR12'),
  };
  const text = SECTION[KIND] && SECTION[KIND]();
  if (text == null) return `!!NOSECTION ${KIND} ${location.pathname}`;
  const byHref = new Map();
  for (const a of root.querySelectorAll('a[href]')) {
    const h = (a.getAttribute('href') || '').split('?')[0];
    if (!byHref.get(h)) byHref.set(h, a.innerText.trim());
  }
  const all = [...byHref].map(([href, t]) => ({ text: t, href }));
  let links = [];
  if (KIND === 'match') { // the sidebar adds 100+ team links; the parser reads the first 2 teams + first event
    links = [...all.filter(l => /^\/team\/\d+\//.test(l.href)).slice(0, 2),
      ...all.filter(l => /^\/events\/\d+\//.test(l.href)).slice(0, 1)];
  } else if (KIND === 'team-maps') {
    links = all.filter(l => /^\/stats\/teams\/map\/\d+\//.test(l.href));
  }
  const unixEl = document.querySelector('.timeAndEvent [data-unix]');
  const cap = { kind: KIND, url: location.pathname, capturedAt: new Date().toISOString(),
    meta: KIND === 'match' && unixEl ? { unix: Number(unixEl.getAttribute('data-unix')) } : undefined, text, links };
  const caps = JSON.parse(sessionStorage.__caps || '[]').filter(c => c.url !== cap.url);
  caps.push(cap);
  sessionStorage.__caps = JSON.stringify(caps);
  const extra = KIND === 'team-maps' ? ` maps=${links.map(l => l.href.split('/')[4]).join(',')}` : '';
  return `${caps.length} ${KIND} ${location.pathname.split('/').slice(-2).join('/')} ${text.length}${extra}`;
}

// Runs in the page. One "M|" line per map row of /stats/teams/matches (format in lib/hltv-parse parseTeamMatches);
// event names repeat over dozens of rows, so they go once as "E|idx|name".
function teamMatches(root) {
  // A team with 0 maps still renders the table header: save an empty page so history_until advances.
  if (!root.querySelector('table.stats-table')) return `!!NOSECTION team-matches ${location.pathname}`;
  const rows = root.querySelectorAll('table.stats-table tbody tr');
  const own = location.pathname.split('/')[4];
  const clean = v => String(v || '').replace(/[|\n]/g, ' ').trim();
  const events = [];
  const lines = [];
  for (const tr of rows) {
    const cells = [...tr.children];
    if (!cells.length) continue;
    const ev = clean(tr.querySelector('td.gtSmartphone-only span')?.innerText);
    if (!events.includes(ev)) events.push(ev);
    const opp = [...tr.querySelectorAll('.teamCol a[href]')].map(a => a.getAttribute('href').split('?')[0])
      .map(h => /^\/stats\/teams\/(\d+)\/([^/]+)$/.exec(h)).find(m => m && m[1] !== own);
    const score = cells.map(c => /^(\d+) - (\d+)$/.exec(c.innerText.trim())).find(Boolean);
    const msid = /\/mapstatsid\/(\d+)\//.exec(tr.querySelector('td.time a')?.getAttribute('href') || '');
    lines.push(['M', clean(tr.querySelector('td.time')?.innerText), msid ? msid[1] : '', opp ? opp[1] : '',
      opp ? opp[2] : '', clean(tr.querySelector('.teamCol')?.innerText.split(/\n| \(/)[0]),
      clean(tr.querySelector('.statsMapPlayed')?.innerText), score ? score[1] : '', score ? score[2] : '',
      clean(cells[cells.length - 1].innerText), events.indexOf(ev)].join('|'));
  }
  const text = [...events.map((e, i) => `E|${i}|${e}`), ...lines].join('\n');
  const cap = { kind: 'team-matches', url: location.pathname, capturedAt: new Date().toISOString(), text, links: [] };
  const caps = JSON.parse(sessionStorage.__caps || '[]').filter(c => c.url !== cap.url);
  caps.push(cap);
  sessionStorage.__caps = JSON.stringify(caps);
  return `${caps.length} team-matches ${own} rows=${lines.length} ${text.length}`;
}

function snippet() {
  const pack = `(()=>{const packCaps=${packCaps};const checksum=${checksum};const asciiJson=${asciiJson};`
    + `const r=packCaps(JSON.parse(sessionStorage.__caps||'[]'),${JSON.stringify(DICT)});`
    + "if(!r)return 'CONFLICT: a page line looks like a ~N token';"
    + 'window.__p=asciiJson(r);return checksum(window.__p)+" slices="+Math.ceil(window.__p.length/950);})()';
  const cap = `(()=>{${teamMatches};return ${capture};})()`;
  return `sessionStorage.__cap=${JSON.stringify(cap)};sessionStorage.__pk=${JSON.stringify(pack)};`
    + "sessionStorage.__caps='[]';'ready'";
}

function unpackFile(src, dir, expected) {
  // The wire is ASCII; editors may decode its \uXXXX escapes on save, so re-escape before the checksum.
  const raw = fs.readFileSync(src, 'utf8').replace(/\r?\n$/, '')
    .replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const got = checksum(raw);
  if (got !== expected) throw new Error(`checksum mismatch: file ${got}, page ${expected} — re-read the slices`);
  return JSON.parse(raw).map(unpackCap).map((cap) => {
    const name = fileName(cap);
    fs.writeFileSync(path.join(dir, name), JSON.stringify(cap));
    return name;
  });
}

if (require.main === module) {
  const [a, dir, sum] = process.argv.slice(2);
  if (a === '--snippet') {
    console.log(snippet());
  } else if (a && dir && sum) {
    try {
      const names = unpackFile(a, dir, sum);
      console.log(`${names.length} files: ${names.join(' ')}`);
    } catch (e) {
      console.error(e.message);
      process.exit(1);
    }
  } else {
    console.error('usage: node scripts/cs-hltv-unpack.js --snippet\n'
      + '       node scripts/cs-hltv-unpack.js <packed.json> data/hltv/<YYYY-MM-DD> <len:hash>');
    process.exit(2);
  }
}

module.exports = { DICT, checksum, packCaps, asciiJson, unpackCap, unpackFile, fileName, snippet, teamMatches };
