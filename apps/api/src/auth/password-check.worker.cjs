// @ts-check
const { parentPort } = require('node:worker_threads');
const { compareSync } = require('bcryptjs');

if (!parentPort) throw new Error('Password checker must run in a worker');
const port = parentPort;

/** @param {{ id: number, password: string, hash: string }} check */
function compare({ id, password, hash }) {
  try {
    port.postMessage({ id, matches: compareSync(password, hash) });
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : 'Password comparison failed' });
  }
}

port.on('message', compare);
