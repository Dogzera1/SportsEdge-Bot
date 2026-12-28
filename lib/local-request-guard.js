'use strict';

/**
 * local-request-guard.js — the local server trusts loopback, and the owner's browser is on loopback too: any
 * web page could call admin routes through it (CSRF, DNS rebinding). This tells such requests apart by headers
 * a page cannot forge. The bot and scripts send no Origin / Sec-Fetch-Site and use a loopback Host.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// Read-only HTML pages that may be opened from a link on another site.
const PAGES = new Set(['/', '/dashboard', '/dashboard-old', '/edge', '/lol-live', '/lol-live-dashboard', '/logs']);

// The side panel in extension/auge-assist: its id is fixed by the "key" in the manifest, and a web page cannot send a
// chrome-extension Origin. It reaches its own routes and nothing else.
const ASSIST_ORIGIN = 'chrome-extension://hpgocmhbkhhnjemmefkilhjgkbophopa';
const ASSIST_ROUTES = '/auge-assist/';

function _hostname(host) {
  return String(host || '').toLowerCase().replace(/:\d+$/, '');
}

/**
 * Why a loopback request must be refused, or null when it is fine.
 * @param {{method: string, headers: Object}} req
 * @param {string} pathname normalized path
 */
function foreignRequestReason(req, pathname) {
  const h = req.headers || {};
  const host = String(h.host || '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(_hostname(host))) return 'foreign_host';
  if (h.origin === ASSIST_ORIGIN && String(pathname).startsWith(ASSIST_ROUTES)) return null;
  const site = String(h['sec-fetch-site'] || '').toLowerCase();
  if (site === 'cross-site' || site === 'same-site') {
    const opensPage = req.method === 'GET' && h['sec-fetch-mode'] === 'navigate' && h['sec-fetch-dest'] === 'document'
      && PAGES.has(pathname);
    if (!opensPage) return 'cross_site';
  }
  if (h.origin && String(h.origin).toLowerCase() !== `http://${host}`) return 'foreign_origin';
  return null;
}

module.exports = { foreignRequestReason };
