import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { totpAtStep } from '../../src/auth/totp';
import { RateLimitService } from '../../src/common/rate-limit.service';
import { resetEnvCacheForTests } from '../../src/config/env';
import { startTestIssuer } from '../oidc-issuer.fixture';
import { type Agent, cookieValue, createTestApp, login, setCookies, USERS, uniqueSuffix, createOwnerPrisma } from './support';

const PATH = '/api/v1/auth/oidc';
const ORIGIN = 'http://localhost:3000';
const COOKIE = 'societyos-oidc';

describe('OIDC sign-in and account linking', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let issuer: Awaited<ReturnType<typeof startTestIssuer>>;
  let server: ReturnType<INestApplication['getHttpServer']>;
  let original: Record<string, string | undefined>;

  beforeAll(async () => {
    issuer = await startTestIssuer();
    const config = {
      OIDC_ISSUER_URL: issuer.issuer,
      OIDC_CLIENT_ID: 'test-client',
      OIDC_CLIENT_SECRET: 'test-secret',
      OIDC_REDIRECT_URL: ORIGIN + '/login/oidc',
      OIDC_DISPLAY_NAME: 'Example SSO',
      OIDC_ALLOWED_EMAIL_DOMAINS: 'acme.test,societyos.dev',
      WEB_URL: ORIGIN,
      COOKIE_SECURE: 'false',
    };
    original = Object.fromEntries(Object.keys(config).map((key) => [key, process.env[key]]));
    Object.assign(process.env, config);
    resetEnvCacheForTests();
    app = await createTestApp();
    prisma = createOwnerPrisma();
    server = app.getHttpServer();
    const limits = app.get(RateLimitService);
    for (const ip of ['127.0.0.1', '::ffff:127.0.0.1']) {
      await limits.reset(`auth:oidc:start:ip:${ip}`);
      await limits.reset(`auth:oidc:callback:ip:${ip}`);
    }
  });

  afterAll(async () => {
    await prisma?.oidcIdentity.deleteMany({ where: { issuer: issuer.issuer } });
    await app?.close();
    await prisma?.$disconnect();
    await issuer?.close();
    for (const [key, value] of Object.entries(original ?? {})) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCacheForTests();
  });

  async function begin(agent: Agent, password?: string) {
    const result = await agent.post(PATH + (password === undefined ? '/start' : '/link'))
      .set('Origin', ORIGIN)
      .send(password === undefined ? {} : { password })
      .expect(200);
    const url = new URL((result.body as { url: string }).url);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(ORIGIN + '/login/oidc');
    expect(setCookies(result).join('')).toMatch(/Max-Age=300;.*HttpOnly; SameSite=Lax/);
    issuer.expectTokenRequest({
      code: 'test-code', challenge: url.searchParams.get('code_challenge')!,
      redirectUrl: ORIGIN + '/login/oidc',
    });
    return {
      url, browserKey: cookieValue(result, COOKIE),
      body: { state: url.searchParams.get('state'), code: 'test-code', issuer: issuer.issuer },
    };
  }

  function callback(agent: Agent, body: { state: string | null; code: string; issuer: string }) {
    return agent.post(PATH + '/callback').set('Origin', ORIGIN).send(body);
  }

  it('publishes only the display name and refuses foreign-origin starts', async () => {
    await request(server).get(PATH + '/config').expect(200, { enabled: true, displayName: 'Example SSO' });
    await request(server).post(PATH + '/start').set('Origin', 'https://foreign.example.com').send({})
      .expect(403);
  });

  it('checks browser binding and state, consumes atomically, and never matches accounts or provisions by email', async () => {
    const agent = request.agent(server);
    const before = await prisma.user.count();
    const flow = await begin(agent);
    await issuer.sign(issuer.claims({ nonce: flow.url.searchParams.get('nonce'), email: USERS.residentA.email }));
    await callback(request.agent(server), flow.body).expect(401).expect(({ body }) => {
      expect(body.code).toBe('OIDC_INVALID_STATE');
    });
    await callback(agent, { ...flow.body, state: 'X'.repeat(43) }).expect(401).expect(({ body }) => {
      expect(body.code).toBe('OIDC_INVALID_STATE');
    });
    const post = () => request(server).post(PATH + '/callback').set('Origin', ORIGIN)
      .set('Cookie', `${COOKIE}=${flow.browserKey}`).send(flow.body);
    const outcomes = await Promise.all([post(), post()]);
    expect(outcomes.map(({ body }) => body.code).sort()).toEqual(['OIDC_IDENTITY_NOT_LINKED', 'OIDC_INVALID_STATE']);
    expect(outcomes.find(({ body }) => body.code === 'OIDC_IDENTITY_NOT_LINKED')?.body.message)
      .toContain('Ask your society admin');
    expect(await prisma.user.count()).toBe(before);
    expect(await prisma.oidcIdentity.count({ where: { issuer: issuer.issuer } })).toBe(0);
  });

  it('requires password reauthentication, links exactly once, issues regular sessions and audits unlinking', async () => {
    const owner = request.agent(server);
    await request(server).post(PATH + '/link').set('Origin', ORIGIN).send({ password: USERS.residentA.password }).expect(401);
    await login(owner, USERS.residentA);
    await owner.post(PATH + '/link').set('Origin', ORIGIN).send({ password: 'incorrect-password' }).expect(401);
    const link = await begin(owner, USERS.residentA.password);
    await issuer.sign(issuer.claims({ nonce: link.url.searchParams.get('nonce') }));
    await callback(owner, link.body).expect(200, { linked: true });

    const list = await owner.get(PATH + '/identities').expect(200);
    const [identity] = list.body as { id: string; email: string }[];
    expect(identity.email).toBe('user@acme.test');
    const other = request.agent(server);
    await login(other, USERS.residentB);
    const duplicate = await begin(other, USERS.residentB.password);
    await issuer.sign(issuer.claims({ nonce: duplicate.url.searchParams.get('nonce') }));
    await callback(other, duplicate.body).expect(409);
    await other.delete(PATH + '/identities/' + identity.id).set('Origin', ORIGIN).expect(404);

    const agent = request.agent(server);
    const flow = await begin(agent);
    await issuer.sign(issuer.claims({ nonce: flow.url.searchParams.get('nonce'), email: USERS.residentB.email }));
    const signedIn = await callback(agent, flow.body).set('X-Client-Type', 'mobile').expect(200);
    expect(signedIn.body).toMatchObject({ user: { email: USERS.residentA.email }, expiresIn: 900 });
    expect(signedIn.body).not.toHaveProperty('refreshToken');
    expect(signedIn.body).not.toHaveProperty('accessToken');
    expect(setCookies(signedIn).filter((value) => value.startsWith('sos_')).join('\n')).toMatch(/HttpOnly; SameSite=Strict/);
    await agent.get('/api/v1/auth/me').expect(200);
    const rotated = await agent.post('/api/v1/auth/refresh').send({}).expect(200);
    expect(cookieValue(rotated, 'sos_rt')).not.toBe(cookieValue(signedIn, 'sos_rt'));
    await agent.post('/api/v1/auth/logout').send({}).expect(200);
    await agent.get('/api/v1/auth/me').expect(401);

    await owner.delete(PATH + '/identities/' + identity.id).set('Origin', ORIGIN).expect(200);
    await owner.get(PATH + '/identities').expect(200, []);
    const audit = await prisma.auditLog.findMany({ where: { entityType: 'OidcIdentity', entityId: identity.id } });
    expect(audit.map((event) => event.action)).toEqual(expect.arrayContaining([
      'OIDC_IDENTITY_LINKED', 'OIDC_SIGN_IN_SUCCEEDED', 'OIDC_IDENTITY_UNLINKED',
    ]));
    expect(JSON.stringify(audit)).not.toContain('provider-access-token');
    expect(await prisma.auditLog.count({
      where: { action: 'OIDC_SIGN_IN_FAILED', meta: { path: ['reason'], equals: 'OIDC_IDENTITY_NOT_LINKED' } },
    })).toBeGreaterThan(0);
  });

  it('requires the same authenticated session when completing a link', async () => {
    const agent = request.agent(server);
    await login(agent, USERS.residentA);
    const link = await begin(agent, USERS.residentA.password);
    await agent.post('/api/v1/auth/refresh').send({}).expect(200);
    await callback(agent, link.body).expect(403).expect(({ body }) => {
      expect(body.code).toBe('OIDC_LINK_SESSION_CHANGED');
    });
  });

  it('requires enrolled app TOTP for privileged sign-in and binds the challenge to the link', async () => {
    const credentials = { email: `oidc-${uniqueSuffix()}@acme.test`, password: 'OidcFixture#2026' };
    const user = await prisma.user.create({
      data: {
        email: credentials.email, name: 'OIDC admin fixture', isPlatformAdmin: true,
        passwordHash: await bcrypt.hash(credentials.password, 4),
      },
    });
    try {
      const owner = request.agent(server);
      const passwordStep = await owner.post('/api/v1/auth/login').send(credentials).expect(200);
      const { manualKey, challenge } = passwordStep.body as { manualKey: string; challenge: string };
      const enrollment = await owner.post('/api/v1/auth/mfa/verify').send({
        challenge, code: totpAtStep(manualKey, Math.floor(Date.now() / 30_000) - 1),
      }).expect(200);
      const [recoveryCode] = (enrollment.body as { recoveryCodes: string[] }).recoveryCodes;

      const link = await begin(owner, credentials.password);
      await issuer.sign(issuer.claims({ sub: 'admin-subject', nonce: link.url.searchParams.get('nonce') }));
      await callback(owner, link.body).expect(200);
      const [identity] = await prisma.oidcIdentity.findMany({ where: { userId: user.id } });
      const agent = request.agent(server);
      const flow = await begin(agent);
      await issuer.sign(issuer.claims({ sub: 'admin-subject', nonce: flow.url.searchParams.get('nonce') }));
      const result = await callback(agent, flow.body).expect(200);
      expect(result.body).toMatchObject({ mfaRequired: true, mode: 'verify' });
      expect(setCookies(result).filter((cookie) => cookie.startsWith('sos_'))).toHaveLength(0);
      await agent.post('/api/v1/auth/mfa/verify').send({ challenge: result.body.challenge, code: recoveryCode })
        .expect(401).expect(({ body }) => expect(body.code).toBe('INVALID_MFA_CODE'));
      await agent.get('/api/v1/auth/me').expect(401);
      const mfa = { challenge: result.body.challenge, code: totpAtStep(manualKey, Math.floor(Date.now() / 30_000)) };
      await agent.post('/api/v1/auth/mfa/verify').send(mfa).expect(200);
      await agent.get('/api/v1/auth/me').expect(200);

      const pending = await begin(request.agent(server));
      await issuer.sign(issuer.claims({ sub: 'admin-subject', nonce: pending.url.searchParams.get('nonce') }));
      const pendingResult = await request(server).post(PATH + '/callback').set('Origin', ORIGIN)
        .set('Cookie', `${COOKIE}=${pending.browserKey}`).send(pending.body).expect(200);
      await owner.delete(PATH + '/identities/' + identity.id).set('Origin', ORIGIN).expect(200);
      await request(server).post('/api/v1/auth/mfa/verify').send({
        challenge: pendingResult.body.challenge,
        code: totpAtStep(manualKey, Math.floor(Date.now() / 30_000) + 1),
      }).expect(401).expect(({ body }) => expect(body.code).toBe('INVALID_MFA_CHALLENGE'));

      const relinked = await prisma.oidcIdentity.create({
        data: { issuer: issuer.issuer, userId: user.id, subject: 'admin-subject', email: credentials.email },
      });
      await prisma.user.update({ where: { id: user.id }, data: { mfaEnrollmentId: null } });
      const fresh = request.agent(server);
      const reset = await begin(fresh);
      await issuer.sign(issuer.claims({ sub: relinked.subject, nonce: reset.url.searchParams.get('nonce') }));
      await callback(fresh, reset.body).expect(403).expect(({ body }) => {
        expect(body.code).toBe('OIDC_MFA_ENROLLMENT_REQUIRED');
      });
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });

  it('applies a fail-closed callback limit before requesting tokens', async () => {
    const limit = jest.spyOn(app.get(RateLimitService), 'hit').mockResolvedValueOnce({ allowed: false, count: 0, limit: 20 });
    try {
      await callback(request.agent(server), { code: 'unused', issuer: issuer.issuer, state: null }).expect(429);
      expect(limit).toHaveBeenCalledWith(expect.stringMatching(/^auth:oidc:callback:ip:/), 20, 900, { failClosed: true });
    } finally {
      limit.mockRestore();
    }
  });
});
