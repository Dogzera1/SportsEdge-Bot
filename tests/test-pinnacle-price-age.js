'use strict';
// lib/pinnacle: a price carries the age of the CDN copy it came from (Age header), not the time we asked.
const assert = require('assert');
const http = require('http');
const { httpGet } = require('../lib/utils');

module.exports = async function (t) {
  await t.test('httpGet: asOfMs discounts the Age header; without it, now', async () => {
    const srv = http.createServer((q, r) => { if (q.url === '/old') r.setHeader('Age', '600'); r.end('[]'); });
    await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const old = await httpGet(`${base}/old`);
      const fresh = await httpGet(`${base}/new`);
      assert.ok(Math.abs(Date.now() - 600e3 - old.asOfMs) < 5000, String(old.asOfMs));
      assert.ok(Math.abs(Date.now() - fresh.asOfMs) < 5000, String(fresh.asOfMs));
    } finally { srv.close(); }
  });
};
