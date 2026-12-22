'use strict';
// Age of the Pinnacle price behind a handicap/total tip. The guest API answers from a CDN copy up to ~15 min old:
// live, the match has moved on and an old line shows an edge that no longer exists.

const LIVE_PRICE_MAX_AGE_MS = 3 * 60 * 1000;

/** True when a price is recent enough to bet live; an unknown age counts as old. */
function isLivePriceFresh(pricedAtMs, nowMs = Date.now()) {
  return Number.isFinite(pricedAtMs) && nowMs - pricedAtMs <= LIVE_PRICE_MAX_AGE_MS;
}

/** Copies the /odds-markets price time onto a scanner result (array or { promotable, shadow }) and returns it. */
function stampPricedAt(scan, markets) {
  const lists = Array.isArray(scan) ? [scan] : [scan?.promotable, scan?.shadow];
  for (const list of lists) {
    for (const tip of list || []) tip.pricedAtMs = markets?.pricedAtMs ?? null;
  }
  return scan;
}

function priceAgeLabel(pricedAtMs, nowMs = Date.now()) {
  return Number.isFinite(pricedAtMs) ? `odd com ${((nowMs - pricedAtMs) / 60000).toFixed(1)} min` : 'odd sem idade';
}

module.exports = { isLivePriceFresh, stampPricedAt, priceAgeLabel };
