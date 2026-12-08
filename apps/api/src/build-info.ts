import { readFileSync } from 'fs';
import { join } from 'path';

export interface BuildInfo {
  version: string;
  gitSha?: string;
}

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;

let packageVersion: string | undefined;

/** apps/api/package.json sits one level above both src/ and dist/. */
function readPackageVersion(): string {
  if (packageVersion) return packageVersion;
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version?: unknown };
    packageVersion = typeof pkg.version === 'string' && VERSION_RE.test(pkg.version) ? pkg.version : 'unknown';
  } catch {
    packageVersion = 'unknown';
  }
  return packageVersion;
}

/** Release images set APP_VERSION and APP_GIT_SHA at build time; otherwise fall back to package.json. */
export function getBuildInfo(): BuildInfo {
  const version = process.env.APP_VERSION?.trim();
  const sha = process.env.APP_GIT_SHA?.trim();
  return {
    version: version && VERSION_RE.test(version) ? version : readPackageVersion(),
    gitSha: sha && SHA_RE.test(sha) ? sha.toLowerCase() : undefined,
  };
}
