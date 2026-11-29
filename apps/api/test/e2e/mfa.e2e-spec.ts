process.env.RATE_LIMIT_ENABLED = 'false';
process.env.MQTT_URL = '';

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { totpAtStep } from '../../src/auth/totp';
import { createTestApp, login, setCookies, uniqueSuffix, USERS, createOwnerPrisma } from './support';

describe('Privileged MFA (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = createOwnerPrisma();
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  it('enrolls on first sign-in and invalidates the session and pending challenge on reset', async () => {
    const server: ReturnType<INestApplication['getHttpServer']> = app.getHttpServer();
    const credentials = { email: `mfa-${uniqueSuffix()}@example.invalid`, password: 'MfaFixture#2026' };
    const user = await prisma.user.create({
      data: {
        email: credentials.email,
        name: 'MFA fixture',
        passwordHash: await bcrypt.hash(credentials.password, 4),
        isPlatformAdmin: true,
      },
      select: { id: true },
    });

    try {
      const agent = request.agent(server);
      const passwordStep = await agent.post('/api/v1/auth/login').send(credentials).expect(200);
      expect(passwordStep.body).toMatchObject({ mfaRequired: true, mode: 'enroll' });
      expect(setCookies(passwordStep)).toHaveLength(0);
      const { manualKey, challenge } = passwordStep.body as { challenge: string; manualKey: string };
      await agent.get('/api/v1/auth/me').set('Authorization', `Bearer ${challenge}`).expect(401);

      const code = totpAtStep(manualKey, Math.floor(Date.now() / 30_000));
      const completed = await agent.post('/api/v1/auth/mfa/verify').send({ challenge, code }).expect(200);
      expect(completed.body.recoveryCodes).toHaveLength(10);
      expect(setCookies(completed)).toHaveLength(2);
      await agent.get('/api/v1/auth/me').expect(200);
      await agent.post(`/api/v1/auth/mfa/reset/${user.id.toUpperCase()}`).expect(403);

      const passwordAgain = await request(server).post('/api/v1/auth/login').send(credentials).expect(200);
      expect(passwordAgain.body).toMatchObject({ mfaRequired: true, mode: 'verify' });
      expect(setCookies(passwordAgain)).toHaveLength(0);
      const pending = (passwordAgain.body as { challenge: string }).challenge;
      await request(server).post('/api/v1/auth/mfa/verify').send({ challenge: pending, code }).expect(401);

      const operator = request.agent(server);
      await login(operator, USERS.platform);
      await operator.post(`/api/v1/auth/mfa/reset/${user.id}`).expect(200);
      await agent.get('/api/v1/auth/me').expect(401);
      await agent.post('/api/v1/auth/refresh').send({}).expect(401);
      await request(server).post('/api/v1/auth/mfa/verify').send({ challenge: pending, code }).expect(401);
      const resetLogin = await agent.post('/api/v1/auth/login').send(credentials).expect(200);
      expect(resetLogin.body).toMatchObject({ mfaRequired: true, mode: 'enroll' });
      expect(resetLogin.body.manualKey).not.toBe(manualKey);
      const audit = await prisma.auditLog.findMany({
        where: { entityId: user.id },
        select: { action: true },
      });
      expect(audit.map(({ action }) => action)).toEqual(expect.arrayContaining([
        'MFA_ENROLLED', 'MFA_VERIFY_FAILED', 'MFA_ADMIN_RESET',
      ]));
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
});
