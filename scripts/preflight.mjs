#!/usr/bin/env node
/**
 * Checks that this machine can run the local SocietyOS stack and says how to fix what it cannot.
 * Exits 1 when a blocking problem is found. Usage: pnpm preflight
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatResult, runPreflight } from './lib/local-setup.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const results = await runPreflight(root);
for (const result of results) console.log(formatResult(result));

const failures = results.filter((result) => result.status === 'fail').length;
console.log(failures === 0 ? '\nPreflight passed.' : `\n${failures} blocking problem(s). Fix them and run pnpm preflight again.`);
process.exitCode = failures === 0 ? 0 : 1;
