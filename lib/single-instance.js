'use strict';

/**
 * single-instance.js — one launcher per database, and no server on a port someone else holds.
 *
 * start.js used to answer a busy port by moving to the next one: starting it twice left a second server and a second
 * bot writing to the same database, sending every tip twice.
 */

const crypto = require('crypto');
const net = require('net');
const path = require('path');

function _tryListen(target) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(null));
    srv.listen(target, () => resolve(srv));
  });
}

/**
 * Hold the launcher lock of this database until the process ends; false when another launcher holds it.
 * A Windows named pipe: atomic, and released by the OS even on a kill (a lock file would go stale). Elsewhere (one
 * launcher per container) there is nothing to guard.
 */
async function acquireInstanceLock(dbPath, platform = process.platform) {
  if (platform !== 'win32') return true;
  const id = crypto.createHash('sha1').update(path.resolve(dbPath).toLowerCase()).digest('hex').slice(0, 16);
  const srv = await _tryListen(`\\\\.\\pipe\\sportsedge-launcher-${id}`);
  if (!srv) return false;
  srv.unref();
  return true;
}

/** True once host:port can be bound; false after `tries` attempts 1s apart (a server just killed frees it late). */
async function waitForFreePort(port, host, tries = 5, delayMs = 1000) {
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, delayMs));
    const srv = await _tryListen({ port, host });
    if (srv) {
      await new Promise((r) => srv.close(r));
      return true;
    }
  }
  return false;
}

module.exports = { acquireInstanceLock, waitForFreePort };
