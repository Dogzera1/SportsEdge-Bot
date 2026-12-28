'use strict';
// lib/local-request-guard: requests a web page makes the owner's browser send to the local server.
const assert = require('assert');
const { foreignRequestReason } = require('../lib/local-request-guard');

const req = (headers, method = 'GET') => ({ method, headers: { host: '127.0.0.1:3000', ...headers } });

module.exports = function (t) {
  t.test('local-guard: bot, scripts and the pages themselves pass', () => {
    assert.strictEqual(foreignRequestReason(req({}, 'POST'), '/record-tip'), null);
    assert.strictEqual(foreignRequestReason(req({ host: 'localhost:3000' }), '/health'), null);
    assert.strictEqual(foreignRequestReason(req({ origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin' }, 'POST'),
      '/settle'), null);
    assert.strictEqual(foreignRequestReason(req({ 'sec-fetch-site': 'none' }), '/admin/p2-status'), null);
  });
  t.test('local-guard: another site is refused by Origin, Sec-Fetch-Site or Host', () => {
    assert.strictEqual(foreignRequestReason(req({ origin: 'https://evil.example' }, 'POST'), '/record-tip'), 'foreign_origin');
    assert.strictEqual(foreignRequestReason(req({ origin: 'null' }, 'POST'), '/record-tip'), 'foreign_origin');
    assert.strictEqual(foreignRequestReason(req({ origin: 'http://127.0.0.1:8080' }), '/health'), 'foreign_origin');
    assert.strictEqual(foreignRequestReason(req({ host: 'evil.example:3000' }), '/health'), 'foreign_host');
    assert.strictEqual(foreignRequestReason(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }), '/dashboard'),
      'cross_site');
  });
  t.test('local-guard: the side panel extension reaches its own routes only, and only that extension', () => {
    const own = { origin: 'chrome-extension://hpgocmhbkhhnjemmefkilhjgkbophopa', 'sec-fetch-site': 'cross-site' };
    assert.strictEqual(foreignRequestReason(req(own, 'POST'), '/auge-assist/entry'), null);
    assert.ok(foreignRequestReason(req(own, 'POST'), '/record-tip'));
    assert.ok(foreignRequestReason(req({ ...own, host: 'evil.example:3000' }, 'POST'), '/auge-assist/entry'));
    const other = { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
    assert.ok(foreignRequestReason(req(other, 'POST'), '/auge-assist/entry'));
  });
  t.test('local-guard: a link from another site opens a page, never an action', () => {
    const nav = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    assert.strictEqual(foreignRequestReason(req(nav), '/dashboard'), null);
    assert.strictEqual(foreignRequestReason(req(nav), '/void-tip'), 'cross_site');
    assert.strictEqual(foreignRequestReason(req(nav, 'POST'), '/dashboard'), 'cross_site');
  });
};
