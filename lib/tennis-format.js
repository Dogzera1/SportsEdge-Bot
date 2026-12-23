'use strict';
// Sets format of a tennis match from its league name. Only the men's main draw of a Slam is best of five.

const SLAM = /grand slam|\[g\]|wimbledon|us open|french open|roland garros|\baus(tralian)? open/i;

const isSlam = (league) => SLAM.test(String(league || ''));

/** @returns {3|5} */
function tennisBestOf(league) {
  const l = String(league || '');
  return isSlam(l) && /\batp\b/i.test(l) && !/qualifier|qualifying|quali\b/i.test(l) ? 5 : 3;
}

module.exports = { tennisBestOf, isSlam };
