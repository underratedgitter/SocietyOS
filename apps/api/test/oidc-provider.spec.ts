import { generateKeyPair, SignJWT, UnsecuredJWT, type JWTPayload } from 'jose';
import { OidcProvider } from '../src/auth/oidc-provider';
import type { OidcConfig } from '../src/config/env';
import { startTestIssuer } from './oidc-issuer.fixture';

describe('OIDC provider verification', () => {
  let fixture: Awaited<ReturnType<typeof startTestIssuer>>;
  let config: OidcConfig;

  beforeAll(async () => {
    fixture = await startTestIssuer();
    config = {
      issuer: fixture.issuer, clientId: 'test-client', clientSecret: 'test-secret',
      redirectUrl: 'https://society.acme.test/login/oidc',
      scopes: 'openid email profile', displayName: 'Company SSO', allowedEmailDomains: ['acme.test'],
    };
  });

  afterAll(async () => fixture?.close());

  it('sets the fixed redirect, S256 and nonce and uses the verifier at exchange', async () => {
    const provider = new OidcProvider();
    const url = new URL(await provider.authorizationUrl(config, 'state', 'expected-nonce', 'digest'));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code', response_mode: 'query', client_id: 'test-client',
      redirect_uri: config.redirectUrl, scope: config.scopes, state: 'state', nonce: 'expected-nonce',
      code_challenge: 'digest', code_challenge_method: 'S256',
    });
    await fixture.sign(fixture.claims({ azp: 'test-client', aud: ['test-client', 'other-audience'] }));
    await expect(provider.exchange(config, 'code', 'secret-verifier', 'expected-nonce')).resolves.toEqual({
      issuer: config.issuer, subject: 'linked-subject', email: 'user@acme.test',
    });
    expect(Object.fromEntries(fixture.getLastTokenRequest()!)).toEqual({
      grant_type: 'authorization_code', code: 'code', redirect_uri: config.redirectUrl, code_verifier: 'secret-verifier',
    });
  });

  it('requires the discovery issuer to match exactly', async () => {
    fixture.setDiscoveredIssuer('https://wrong-issuer.acme.test');
    try {
      await expect(new OidcProvider().authorizationUrl(config, 'state', 'nonce', 'digest'))
        .rejects.toMatchObject({ code: 'OIDC_PROVIDER_UNAVAILABLE' });
    } finally {
      fixture.setDiscoveredIssuer(config.issuer);
    }
  });

  it.each<[string, JWTPayload]>([
    ['issuer', { iss: 'https://wrong-issuer.acme.test' }],
    ['audience', { aud: 'other-client' }],
    ['wrong authorized party', { azp: 'other-client' }],
    ['missing authorized party with multiple audiences', { aud: ['test-client', 'other-client'] }],
    ['nonce', { nonce: 'incorrect' }],
    ['missing nonce', { nonce: undefined }],
    ['expired token', { exp: 1 }],
    ['missing expiry', { exp: undefined }],
    ['old issued-at', { iat: 1 }],
    ['future issued-at', { iat: 4999999999 }],
    ['missing issued-at', { iat: undefined }],
    ['missing subject', { sub: undefined }],
    ['unverified email', { email_verified: false }],
    ['string email verification', { email_verified: 'true' }],
    ['missing email verification', { email_verified: undefined }],
    ['invalid email', { email: 'not-an-email' }],
  ])('rejects an invalid %s', async (_label, overrides) => {
    await fixture.sign(fixture.claims(overrides));
    await expect(new OidcProvider().exchange(config, 'code', 'verifier', 'expected-nonce'))
      .rejects.toMatchObject({ code: 'OIDC_INVALID_IDENTITY' });
  });

  it('rejects unsigned, symmetric and incorrectly signed tokens', async () => {
    const payload = fixture.claims();
    const { privateKey } = await generateKeyPair('RS256');
    const provider = new OidcProvider();
    const tokens = [
      new UnsecuredJWT(payload).encode(),
      await new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).sign(Buffer.alloc(32, 1)),
      await new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: 'initial' }).sign(privateKey),
    ];
    for (const token of tokens) {
      fixture.setToken(token);
      await expect(provider.exchange(config, 'code', 'verifier', 'expected-nonce'))
        .rejects.toMatchObject({ code: 'OIDC_INVALID_IDENTITY' });
    }
  });

  it('requires exact allowed email domains', async () => {
    await fixture.sign(fixture.claims({ email: 'user@sub.acme.test' }));
    await expect(new OidcProvider().exchange(config, 'code', 'verifier', 'expected-nonce'))
      .rejects.toMatchObject({ code: 'OIDC_EMAIL_DOMAIN' });
  });

  it('caches JWKS and reloads for a rotated signing key', async () => {
    const before = fixture.getJwksRequests();
    const provider = new OidcProvider();
    const verify = () => provider.exchange(config, 'code', 'verifier', 'expected-nonce');
    await fixture.sign(fixture.claims());
    await verify();
    await verify();
    expect(fixture.getJwksRequests()).toBe(before + 1);
    await fixture.rotate();
    await fixture.sign(fixture.claims());
    const time = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    try {
      await expect(verify()).resolves.toMatchObject({ subject: 'linked-subject' });
      expect(fixture.getJwksRequests()).toBe(before + 2);
    } finally {
      time.mockRestore();
    }
  });
});
