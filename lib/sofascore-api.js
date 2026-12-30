'use strict';

/** Generic GET client for any SofaScore API v1 path through the configured proxy. */
const { safeParse, cachedHttpGet, throttleHost, BROWSER_UA } = require('./utils');

const HEADERS = {
  Accept: 'application/json,text/plain,*/*',
  'User-Agent': BROWSER_UA,
  Origin: 'https://www.sofascore.com',
  Referer: 'https://www.sofascore.com/',
};

function buildUrl(path, query = {}) {
  const base = String(process.env.SOFASCORE_PROXY_BASE || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('SOFASCORE_PROXY_BASE não configurado');
  const clean = String(path || '').replace(/^\/+/, '');
  const parts = clean.split('/');
  if (!clean || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Rota SofaScore inválida');
  }
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null) qs.set(key, String(value));
  }
  const suffix = qs.size ? `?${qs.toString()}` : '';
  return `${base}/proxy/${clean}${suffix}`;
}

async function get(path, query = {}, { ttlMs = 60_000 } = {}) {
  const url = buildUrl(path, query);
  await throttleHost('sofascore', Math.max(0, parseInt(process.env.SOFA_MIN_GAP_MS || '200', 10)));
  const response = await cachedHttpGet(url, {
    ttlMs,
    provider: 'sofascore',
    headers: HEADERS,
    cacheKey: `sofascore-api:${url}`,
  }).catch(() => null);
  if (!response || response.status !== 200) return null;
  return safeParse(response.body, null);
}

module.exports = { get, buildUrl };
