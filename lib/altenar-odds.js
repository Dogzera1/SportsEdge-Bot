'use strict';

/**
 * Captura odds públicas de casas que usam Altenar. Hoje a SuperBT publica
 * o catálogo inteiro de esportes e os grupos completos de mercados no FE API.
 * Persistimos o estado atual e gravamos histórico somente quando uma odd ou
 * seu status muda, incluindo props de jogadores e linhas alternativas.
 */

const DEFAULT_INTEGRATION = 'flygames1';
const DEFAULT_SCRIPT_URL = 'https://sb2wsdk-altenar2.biahosted.com/altenarWSDK.js';
const BOOKMAKER = 'SuperBT';
const CULTURE = 'pt-BR';
const TIMEOUT_MS = 15_000;
const _state = {
  running: false,
  lastStartedAt: null,
  lastOkAt: null,
  lastErrorAt: null,
  lastError: null,
  sports: 0,
  eventsListed: 0,
  eventsRead: 0,
  quotesSeen: 0,
  quoteChanges: 0,
  eventErrors: 0,
};
let _token = null;
let _tokenExpiresAt = 0;
let _inflight = null;
let _currentPrunedAt = 0;
const _bucketCursors = { nba: 0, football: 0, basketball: 0, other: 0, fill: 0 };

function _config() {
  const integration = String(process.env.SUPERBT_ALTENAR_INTEGRATION || DEFAULT_INTEGRATION).trim();
  const scriptUrl = String(process.env.SUPERBT_ALTENAR_SCRIPT_URL || DEFAULT_SCRIPT_URL).trim();
  const sdkHost = new URL(scriptUrl).hostname;
  if (!/^sb2wsdk-altenar2(-stage)?\.biahosted\.com$/.test(sdkHost)) {
    throw new Error('SUPERBT_ALTENAR_SCRIPT_URL deve apontar ao SDK Altenar configurado');
  }
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(integration)) throw new Error('integration Altenar inválida');
  const stage = sdkHost.includes('-stage');
  return {
    integration,
    gateway: `https://sb2frontend-gateway-altenar2${stage ? '-stage' : ''}.biahosted.com`,
    origin: String(process.env.SUPERBT_ALTENAR_ORIGIN || 'https://superbt.io').trim(),
  };
}

function _decodeJwtExpiry(token) {
  try {
    const payload = String(token).split('.')[1];
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Number.isFinite(value.exp) ? value.exp * 1000 : 0;
  } catch (_) { return 0; }
}

async function _rawJson(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`Altenar HTTP ${res.status}${body ? `: ${body.slice(0, 180)}` : ''}`);
    err.status = res.status;
    err.retryAfter = res.headers.get('retry-after');
    throw err;
  }
  return res.json();
}

async function _getToken(config, force = false) {
  if (!force && _token && _tokenExpiresAt - Date.now() > 90_000) return _token;
  const json = await _rawJson(`${config.gateway}/api/authenticate`, {
    accept: 'application/json',
    'x-integration': config.integration,
    origin: config.origin,
    referer: `${config.origin}/`,
  });
  if (typeof json?.token !== 'string' || json.token.length < 20) throw new Error('token Altenar ausente');
  _token = json.token;
  _tokenExpiresAt = _decodeJwtExpiry(_token) || Date.now() + 10 * 60_000;
  return _token;
}

async function _get(config, path, query = {}, retryAuth = true) {
  const token = await _getToken(config);
  const url = new URL(`${config.gateway}/api/${path.replace(/^\/+/, '')}`);
  for (const [key, value] of Object.entries({ culture: CULTURE, ...query })) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  try {
    return await _rawJson(url, {
      accept: 'application/json',
      'x-integration': config.integration,
      'X-ApiToken': token,
      origin: config.origin,
      referer: `${config.origin}/`,
    });
  } catch (err) {
    if (err.status === 401 && retryAuth) {
      _token = null;
      _tokenExpiresAt = 0;
      await _getToken(config, true);
      return _get(config, path, query, false);
    }
    throw err;
  }
}

function _intEnv(name, fallback, min, max) {
  const raw = parseInt(process.env[name] || '', 10);
  return Math.max(min, Math.min(max, Number.isFinite(raw) ? raw : fallback));
}

async function _pages(config, path, query, { pageSize = 100, maxPages = 80 } = {}) {
  const first = await _get(config, path, { ...query, page: 1, pageSize });
  const rows = Array.isArray(first?.data) ? first.data.slice() : [];
  const pageCount = Math.min(maxPages, Math.max(1, Number(first?.paging?.pageCount) || 1));
  for (let page = 2; page <= pageCount; page++) {
    const next = await _get(config, path, { ...query, page, pageSize });
    if (Array.isArray(next?.data)) rows.push(...next.data);
  }
  return rows;
}

async function _listEvents(config, sport, now, end, includeLive) {
  const queryBase = { sportId: sport.sportId };
  const future = await _pages(config, 'v1/events', {
    ...queryBase,
    live: false,
    dateFrom: now.toISOString(),
    dateTo: end.toISOString(),
  }, { pageSize: 100 });
  const live = includeLive
    ? await _pages(config, 'v1/events', { ...queryBase, live: true }, { pageSize: 100, maxPages: 10 })
    : [];
  return [...future, ...live]
    .filter(e => e && (e.eventId || e.id))
    .map(e => ({ ...e, sportId: e.sportId ?? sport.sportId, sportName: e.sportName || sport.name || '' }));
}

function _eventBucket(event) {
  const sportId = Number(event.sportId);
  const sport = String(event.sportName || '').toLowerCase();
  const league = String(event.champName || event.categoryName || '').toLowerCase();
  if ((sportId === 67 || /basket/.test(sport)) && /\bnba\b/.test(league)) return 'nba';
  if (sportId === 66 || (/futebol/.test(sport) && !/e[- ]?futebol|virtual/.test(sport))) return 'football';
  if (sportId === 67 || (/basket/.test(sport) && !/e[- ]?basket|virtual/.test(sport))) return 'basketball';
  return 'other';
}

function _takeRotating(bucket, count, key) {
  if (!bucket.length || count <= 0) return [];
  const start = _bucketCursors[key] % bucket.length;
  const n = Math.min(count, bucket.length);
  const out = [];
  for (let i = 0; i < n; i++) out.push(bucket[(start + i) % bucket.length]);
  _bucketCursors[key] = (start + n) % bucket.length;
  return out;
}

function _selectEvents(events, maxEvents) {
  const buckets = { nba: [], football: [], basketball: [], other: [] };
  for (const event of events) buckets[_eventBucket(event)].push(event);
  const selected = [];
  const selectedIds = new Set();
  const add = rows => {
    for (const event of rows) {
      const id = String(event.eventId ?? event.id);
      if (selectedIds.has(id) || selected.length >= maxEvents) continue;
      selectedIds.add(id);
      selected.push(event);
    }
  };
  const nbaQuota = Math.min(maxEvents, Math.round(maxEvents * 0.35));
  const footballQuota = Math.min(maxEvents - nbaQuota, Math.round(maxEvents * 0.40));
  const basketballQuota = Math.min(maxEvents - nbaQuota - footballQuota, Math.round(maxEvents * 0.10));
  add(_takeRotating(buckets.nba, nbaQuota, 'nba'));
  add(_takeRotating(buckets.football, footballQuota, 'football'));
  add(_takeRotating(buckets.basketball, basketballQuota, 'basketball'));
  add(_takeRotating(buckets.other, maxEvents - selected.length, 'other'));
  if (selected.length < maxEvents) {
    const remaining = events.filter(e => !selectedIds.has(String(e.eventId ?? e.id)));
    add(_takeRotating(remaining, maxEvents - selected.length, 'fill'));
  }
  return selected;
}

function _flattenMarkets(event) {
  const rows = [];
  const seen = new Set();
  const visit = (markets, groupName, parentPath, depth = 0) => {
    if (!Array.isArray(markets) || depth > 12) return;
    for (const market of markets) {
      if (!market || typeof market !== 'object') continue;
      const name = String(market.name || '').trim();
      const path = [parentPath, name].filter(Boolean).join(' / ');
      const marketId = market.marketId ?? market.id ?? '';
      for (const odd of Array.isArray(market.odds) ? market.odds : []) {
        const oddId = odd?.oddId ?? odd?.id;
        const price = Number(odd?.price);
        if (oddId === undefined || !Number.isFinite(price) || price <= 1) continue;
        const key = `${event.eventId ?? event.id}|${marketId}|${oddId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({
          bookmaker: BOOKMAKER,
          eventId: String(event.eventId ?? event.id),
          eventName: String(event.name || ''),
          sportId: Number(event.sportId) || null,
          sport: String(event.sportName || ''),
          league: String(event.champName || event.categoryName || ''),
          startAt: event.startDate ? new Date(event.startDate).toISOString() : null,
          live: Number(event.status) === 1 || !!event.liveTime ? 1 : 0,
          groupName: String(groupName || ''),
          marketId: String(marketId),
          marketName: path,
          marketTypeId: market.typeId === undefined ? null : String(market.typeId),
          oddId: String(oddId),
          outcome: String(odd.name || ''),
          line: odd.specialValue === undefined || odd.specialValue === null ? null : String(odd.specialValue),
          price,
          oddStatus: Number.isFinite(Number(odd.oddStatus)) ? Number(odd.oddStatus) : 0,
        });
      }
      visit(market.markets, groupName, path, depth + 1);
      visit(market.childMarkets, groupName, path, depth + 1);
    }
  };
  for (const group of Array.isArray(event.marketGroups) ? event.marketGroups : []) {
    visit(group?.markets, group?.name || '', '', 0);
  }
  return rows;
}

async function _mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i]); } catch (err) { out[i] = { error: err }; }
    }
  });
  await Promise.all(workers);
  return out;
}

function _persist(db, quotes, capturedAt) {
  const get = db.prepare(`SELECT price, odd_status, line FROM bookmaker_odds_current
    WHERE bookmaker = ? AND event_id = ? AND odd_id = ?`);
  const upsert = db.prepare(`INSERT INTO bookmaker_odds_current
    (bookmaker,event_id,event_name,sport_id,sport,league,start_at,is_live,market_group,market_id,market_name,
     market_type_id,odd_id,outcome,line,price,odd_status,last_seen_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(bookmaker,event_id,odd_id) DO UPDATE SET
      event_name=excluded.event_name,sport_id=excluded.sport_id,sport=excluded.sport,league=excluded.league,
      start_at=excluded.start_at,is_live=excluded.is_live,market_group=excluded.market_group,
      market_id=excluded.market_id,market_name=excluded.market_name,market_type_id=excluded.market_type_id,
      outcome=excluded.outcome,line=excluded.line,price=excluded.price,odd_status=excluded.odd_status,
      last_seen_at=excluded.last_seen_at`);
  const history = db.prepare(`INSERT INTO bookmaker_odds_changes
    (bookmaker,event_id,event_name,sport_id,sport,league,start_at,is_live,market_group,market_id,market_name,
     market_type_id,odd_id,outcome,line,price,odd_status,captured_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let changed = 0;
  const tx = db.transaction(() => {
    for (const q of quotes) {
      const prior = get.get(q.bookmaker, q.eventId, q.oddId);
      const isChange = !prior || Number(prior.price) !== q.price
        || Number(prior.odd_status) !== q.oddStatus || (prior.line ?? null) !== q.line;
      upsert.run(q.bookmaker,q.eventId,q.eventName,q.sportId,q.sport,q.league,q.startAt,q.live,q.groupName,
        q.marketId,q.marketName,q.marketTypeId,q.oddId,q.outcome,q.line,q.price,q.oddStatus,capturedAt);
      if (isChange) {
        history.run(q.bookmaker,q.eventId,q.eventName,q.sportId,q.sport,q.league,q.startAt,q.live,q.groupName,
          q.marketId,q.marketName,q.marketTypeId,q.oddId,q.outcome,q.line,q.price,q.oddStatus,capturedAt);
        changed++;
      }
    }
  });
  tx();
  return changed;
}

async function tick(db) {
  if (!db) throw new Error('db obrigatório');
  if (_inflight) return _inflight;
  _inflight = (async () => {
    const startedAt = new Date().toISOString();
    Object.assign(_state, { running: true, lastStartedAt: startedAt, eventErrors: 0 });
    try {
      const config = _config();
      const lookaheadHours = _intEnv('SUPERBT_ALTENAR_LOOKAHEAD_H', 72, 6, 240);
      const maxEvents = _intEnv('SUPERBT_ALTENAR_MAX_EVENTS_PER_TICK', 180, 10, 1000);
      const concurrency = _intEnv('SUPERBT_ALTENAR_CONCURRENCY', 4, 1, 8);
      const includeLive = /^(1|true|yes)$/i.test(String(process.env.SUPERBT_ALTENAR_INCLUDE_LIVE || ''));
      const now = new Date();
      const end = new Date(now.getTime() + lookaheadHours * 3600_000);
      const sports = await _pages(config, 'v1/sports', {}, { pageSize: 100, maxPages: 10 });
      const sportEvents = await _mapLimit(sports.filter(s => Number(s?.sportId) > 0), 4,
        sport => _listEvents(config, sport, now, end, includeLive));
      const eventById = new Map();
      for (const events of sportEvents) {
        if (!Array.isArray(events)) continue;
        for (const event of events) {
          const id = String(event.eventId ?? event.id);
          const startMs = Date.parse(event.startDate || '');
          const isLive = Number(event.status) === 1 || !!event.liveTime;
          if (isLive && !includeLive) continue;
          if (!isLive && (!Number.isFinite(startMs) || startMs < now.getTime() || startMs > end.getTime())) continue;
          eventById.set(id, { ...event, eventId: id });
        }
      }
      const events = [...eventById.values()].sort((a, b) =>
        (Date.parse(a.startDate || '') || 0) - (Date.parse(b.startDate || '') || 0));
      const priorityCounts = { nba: 0, football: 0, basketball: 0, other: 0 };
      for (const event of events) priorityCounts[_eventBucket(event)]++;
      const selected = _selectEvents(events, maxEvents);
      const details = await _mapLimit(selected, concurrency, async event => {
        const response = await _get(config, `v1/events/${encodeURIComponent(event.eventId)}`);
        const detail = response?.data;
        if (!detail) throw new Error('detalhe Altenar sem data');
        return { ...event, ...detail, eventId: String(detail.eventId ?? event.eventId) };
      });
      const quotes = [];
      let eventErrors = 0;
      for (const detail of details) {
        if (detail?.error) { eventErrors++; continue; }
        quotes.push(..._flattenMarkets(detail));
      }
      const selectedNba = selected.filter(e => _eventBucket(e) === 'nba').length;
      const selectedFootball = selected.filter(e => _eventBucket(e) === 'football').length;
      const nbaPlayerQuotes = quotes.filter(q => q.sportId === 67
        && /pontos|rebotes|assist|cestas|jogador/i.test(`${q.marketName} ${q.outcome}`)).length;
      const footballPlayerQuotes = quotes.filter(q => /futebol/i.test(q.sport)
        && /jogador|marcador|chutes|finaliza/i.test(`${q.marketName} ${q.outcome}`)).length;
      const capturedAt = new Date().toISOString();
      const quoteChanges = _persist(db, quotes, capturedAt);
      // Current rows are queryable; this bounds the change log while retaining a useful study window.
      // By bookmaker, so it uses idx_bookmaker_odds_changes_time: a full scan held the write lock 5-9s and killed
      // the auge bettor (2026-12-31 to 2027-01-02).
      db.prepare(`DELETE FROM bookmaker_odds_changes WHERE bookmaker = ?
        AND captured_at < datetime('now','-120 days')`).run(BOOKMAKER);
      if (Date.now() - _currentPrunedAt > 24 * 3600_000) {
        db.prepare(`DELETE FROM bookmaker_odds_current WHERE last_seen_at < datetime('now','-30 days')`).run();
        _currentPrunedAt = Date.now();
      }
      Object.assign(_state, {
        running: false,
        lastOkAt: capturedAt,
        lastError: null,
        sports: sports.length,
        eventsListed: events.length,
        eventsRead: details.length - eventErrors,
        quotesSeen: quotes.length,
        quoteChanges,
        eventErrors,
        selectedNba,
        selectedFootball,
        priorityCounts,
        selectedNbaEvents: selected.filter(e => _eventBucket(e) === 'nba').slice(0, 8).map(e => e.name),
        nbaPlayerQuotes,
        footballPlayerQuotes,
      });
      return { ok: true, ..._state };
    } catch (err) {
      Object.assign(_state, { running: false, lastErrorAt: new Date().toISOString(), lastError: err.message });
      throw err;
    } finally {
      _inflight = null;
    }
  })();
  return _inflight;
}

function getLatest(db, filters = {}) {
  const maxAgeMinutes = _intEnv('SUPERBT_ALTENAR_MAX_AGE_MIN', 90, 1, 10080);
  const clauses = ['last_seen_at >= ?'];
  const args = [new Date(Date.now() - maxAgeMinutes * 60_000).toISOString()];
  for (const [field, value] of [
    ['bookmaker', filters.bookmaker || BOOKMAKER],
    ['sport', filters.sport],
    ['league', filters.league],
    ['market_name', filters.market],
    ['event_name', filters.event],
  ]) {
    if (!value) continue;
    clauses.push(`${field} LIKE ?`);
    args.push(`%${String(value).slice(0, 100)}%`);
  }
  if (filters.eventId) { clauses.push('event_id = ?'); args.push(String(filters.eventId)); }
  if (filters.player) {
    clauses.push('(market_name LIKE ? OR outcome LIKE ?)');
    args.push(`%${String(filters.player).slice(0, 100)}%`, `%${String(filters.player).slice(0, 100)}%`);
  }
  if (filters.openOnly !== false) clauses.push('odd_status = 0');
  const limit = Math.max(1, Math.min(5000, parseInt(filters.limit, 10) || 500));
  args.push(limit);
  return db.prepare(`SELECT bookmaker,event_id,event_name,sport_id,sport,league,start_at,is_live,market_group,
    market_id,market_name,market_type_id,odd_id,outcome,line,price,odd_status,last_seen_at
    FROM bookmaker_odds_current WHERE ${clauses.join(' AND ')} ORDER BY start_at, event_name, market_name LIMIT ?`).all(...args);
}

function getHistory(db, filters = {}) {
  const clauses = ['captured_at >= ?'];
  const hours = _intEnv('SUPERBT_ALTENAR_HISTORY_H', 168, 1, 24 * 180);
  const args = [new Date(Date.now() - hours * 3600_000).toISOString()];
  if (filters.bookmaker) { clauses.push('bookmaker = ?'); args.push(String(filters.bookmaker)); }
  if (filters.eventId) { clauses.push('event_id = ?'); args.push(String(filters.eventId)); }
  if (filters.league) { clauses.push('league LIKE ?'); args.push(`%${String(filters.league).slice(0, 100)}%`); }
  if (filters.sport) { clauses.push('sport LIKE ?'); args.push(`%${String(filters.sport).slice(0, 100)}%`); }
  if (filters.market) { clauses.push('market_name LIKE ?'); args.push(`%${String(filters.market).slice(0, 100)}%`); }
  if (filters.player) {
    clauses.push('(market_name LIKE ? OR outcome LIKE ?)');
    args.push(`%${String(filters.player).slice(0, 100)}%`, `%${String(filters.player).slice(0, 100)}%`);
  }
  const limit = Math.max(1, Math.min(5000, parseInt(filters.limit, 10) || 1000));
  args.push(limit);
  return db.prepare(`SELECT bookmaker,event_id,event_name,sport_id,sport,league,start_at,is_live,market_group,
    market_id,market_name,market_type_id,odd_id,outcome,line,price,odd_status,captured_at
    FROM bookmaker_odds_changes WHERE ${clauses.join(' AND ')} ORDER BY captured_at DESC LIMIT ?`).all(...args);
}

function getStatus(db) {
  let stored = null;
  let nbaPlayer = null;
  try {
    stored = db.prepare(`SELECT COUNT(*) AS current_quotes, MAX(last_seen_at) AS latest_seen,
      (SELECT COUNT(*) FROM bookmaker_odds_changes WHERE bookmaker = ?) AS history_rows
      FROM bookmaker_odds_current WHERE bookmaker = ?`).get(BOOKMAKER, BOOKMAKER);
    const maxAgeMinutes = _intEnv('SUPERBT_ALTENAR_MAX_AGE_MIN', 90, 1, 10080);
    nbaPlayer = db.prepare(`SELECT COUNT(*) AS quotes,COUNT(DISTINCT event_id) AS events,
      COUNT(DISTINCT market_id) AS markets,MAX(last_seen_at) AS latest_seen
      FROM bookmaker_odds_current
      WHERE bookmaker = ? AND sport_id = 67 AND league LIKE '%NBA%' AND odd_status = 0
        AND outcome LIKE '%(%)%' AND last_seen_at >= ?
        AND (lower(market_name) LIKE '%pontos%' OR lower(market_name) LIKE '%rebote%'
          OR lower(market_name) LIKE '%assist%' OR lower(market_name) LIKE '%turnover%'
          OR lower(market_name) LIKE '%3pt%' OR lower(market_name) LIKE '%roubos%'
          OR lower(market_name) LIKE '%bloqueios%' OR lower(market_name) LIKE '%jogador%')`)
      .get(BOOKMAKER, new Date(Date.now() - maxAgeMinutes * 60_000).toISOString());
  } catch (_) {}
  return { ..._state, configured: true, bookmaker: BOOKMAKER, stored, nbaPlayer };
}

module.exports = { tick, getLatest, getHistory, getStatus, _flattenMarkets };
