/**
 * Thin re-export of p-limit.
 *
 * Usage:
 *   const { createSemaphore } = require('./utils/concurrency');
 *   const limit = createSemaphore(5);
 *   limit(() => doWork());
 */

const pLimit = require('p-limit');

function createSemaphore(concurrency) {
  return pLimit.default ? pLimit.default(concurrency) : pLimit(concurrency);
}

module.exports = { createSemaphore };
