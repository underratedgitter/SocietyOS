import { readFileSync } from 'fs';
import { join } from 'path';
import { getBuildInfo } from '../src/build-info';
import { HealthController } from '../src/health.controller';

const pkgVersion = (JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8')) as { version: string }).version;

describe('build info', () => {
  afterEach(() => {
    delete process.env.APP_VERSION;
    delete process.env.APP_GIT_SHA;
  });

  it('defaults to the package.json version with no git sha', () => {
    expect(getBuildInfo()).toEqual({ version: pkgVersion, gitSha: undefined });
  });

  it('prefers the build-time APP_VERSION and APP_GIT_SHA', () => {
    process.env.APP_VERSION = '1.4.0-rc.1';
    process.env.APP_GIT_SHA = '0123456789ABCDEF0123456789abcdef01234567';
    expect(getBuildInfo()).toEqual({ version: '1.4.0-rc.1', gitSha: '0123456789abcdef0123456789abcdef01234567' });
  });

  it('ignores malformed values instead of exposing them', () => {
    process.env.APP_VERSION = 'v1 <script>';
    process.env.APP_GIT_SHA = 'not-a-sha';
    expect(getBuildInfo()).toEqual({ version: pkgVersion, gitSha: undefined });
  });

  it('healthz reports the real version and sha, not a hardcoded 1.0.0', () => {
    process.env.APP_VERSION = '2.3.4';
    process.env.APP_GIT_SHA = 'abcdef1';
    const health = new HealthController(null as never, null as never, null as never).healthz();
    expect(health).toMatchObject({ status: 'ok', service: 'societyos-api', version: '2.3.4', gitSha: 'abcdef1' });
  });
});
