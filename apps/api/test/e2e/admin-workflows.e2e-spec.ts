import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { totpAtStep } from '../../src/auth/totp';
import { PRIVACY_NOTICE_VERSION } from '../../src/privacy/privacy-policy';
import { createOwnerPrisma, createTestApp, login, setCookies, uniqueSuffix, USERS } from './support';

const PASSWORD = 'AdminWorkflow#2026';
const INVITES = '/api/v1/auth/platform-admin-invites';

describe('Admin workflows (integration)', () => {
  let app: INestApplication;
  let owner: PrismaClient;
  let server: ReturnType<INestApplication['getHttpServer']>;
  let societyA: string;
  let societyB: string;
  const platformUserEmails: string[] = [];

  beforeAll(async () => {
    app = await createTestApp();
    server = app.getHttpServer();
    owner = createOwnerPrisma();
    societyA = (await owner.society.findUniqueOrThrow({ where: { slug: 'palm-grove' } })).id;
    societyB = (await owner.society.findUniqueOrThrow({ where: { slug: 'harbour-heights' } })).id;
  });

  afterAll(async () => {
    await app?.close();
    if (owner) {
      await owner.user.deleteMany({ where: { email: { in: platformUserEmails } } });
      await owner.$disconnect();
    }
  });

  it('lets only the owning society admin approve or reject a pending resident once', async () => {
    const admin = request.agent(server);
    const otherAdmin = request.agent(server);
    const guard = request.agent(server);
    await login(admin, USERS.adminA);
    await login(otherAdmin, USERS.adminB);
    await login(guard, USERS.guardA);
    const flat = await owner.flat.findFirstOrThrow({ where: { building: { societyId: societyA } } });
    const residents = (societyId: string) => `/api/v1/societies/${societyId}/residents`;
    async function register(name: string, phone?: string) {
      const email = `resident-review-${uniqueSuffix()}@example.com`;
      const response = await request(server).post('/api/v1/auth/register').send({
        name, email, password: PASSWORD, societyId: societyA,
        flatId: flat.id, relationship: 'FAMILY', privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
        ...(phone ? { phone } : {}),
      }).expect(201);
      return { email, id: (response.body as { user: { id: string } }).user.id };
    }
    const approved = await register('Approved resident');
    const rejected = await register('Rejected resident', `+919${Date.now().toString().slice(-9)}`);

    await request(server).post('/api/v1/auth/login').send({ email: approved.email, password: PASSWORD }).expect(403);
    const household = request.agent(server);
    await login(household, USERS.residentA);
    const ownFlat = await owner.residentFlatMembership.findFirstOrThrow({
      where: { user: { email: USERS.residentA.email }, endedAt: null, relationship: 'OWNER' },
    });
    // A resident cannot enrol a registrant whose membership still awaits an administrator's decision.
    const enrolment = await household.post(`/api/v1/flats/${ownFlat.flatId}/members`)
      .send({ name: 'Approved resident', email: approved.email, relationship: 'FAMILY' }).expect(409);
    expect((enrolment.body as { code: string }).code).toBe('MEMBERSHIP_NOT_ACTIVE');
    await request(server).post('/api/v1/auth/login').send({ email: approved.email, password: PASSWORD }).expect(403);
    await guard.post(`${residents(societyA)}/${approved.id}/approve`).send({}).expect(403);
    await otherAdmin.get(residents(societyA)).expect(403);
    await otherAdmin.post(`${residents(societyA)}/${approved.id}/approve`).send({}).expect(403);
    const list = await admin.get(residents(societyA)).expect(200);
    expect(list.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: approved.id, status: 'PENDING_APPROVAL', requestedFlat: expect.objectContaining({ id: flat.id }) }),
      expect.objectContaining({ userId: rejected.id, status: 'PENDING_APPROVAL' }),
    ]));
    await otherAdmin.post(`${residents(societyB)}/${approved.id}/approve`).send({}).expect(404);
    const approvals = await Promise.all([
      admin.post(`${residents(societyA)}/${approved.id}/approve`).send({}),
      admin.post(`${residents(societyA)}/${approved.id}/approve`).send({}),
    ]);
    expect(approvals.map((res) => res.status).sort()).toEqual([201, 409]);
    await request(server).post('/api/v1/auth/login').send({ email: approved.email, password: PASSWORD }).expect(200);
    expect(await owner.residentFlatMembership.findUnique({ where: { flatId_userId: { flatId: flat.id, userId: approved.id } } }))
      .toMatchObject({ relationship: 'FAMILY', endedAt: null });

    const reject = `${residents(societyA)}/${rejected.id}/reject`;
    await admin.post(reject).send({ reason: 'Unit could not be verified' }).expect(201);
    await request(server).post('/api/v1/auth/login').send({ email: rejected.email, password: PASSWORD }).expect(403);
    expect(await owner.residentFlatMembership.count({ where: { userId: rejected.id } })).toBe(0);
    const decisions = await owner.auditLog.findMany({ where: { societyId: societyA, action: { in: ['RESIDENT_REGISTRATION_APPROVED', 'RESIDENT_REGISTRATION_REJECTED'] } }, orderBy: { createdAt: 'asc' } });
    expect(decisions.filter((row) => [approved.id, rejected.id].includes((row.meta as { userId?: string } | null)?.userId ?? '')))
      .toMatchObject([{ action: 'RESIDENT_REGISTRATION_APPROVED', actorRole: 'SOCIETY_ADMIN' }, { action: 'RESIDENT_REGISTRATION_REJECTED', meta: { reason: 'Unit could not be verified' } }]);
  });

  it('requires a fresh app TOTP to issue an invite and app TOTP enrollment to use the new account', async () => {
    const issuer = { email: `invite-issuer-${uniqueSuffix()}@example.com`, password: PASSWORD };
    const email = `platform-invite-${uniqueSuffix()}@example.com`;
    platformUserEmails.push(issuer.email, email);
    await owner.user.create({ data: { email: issuer.email, name: 'Invite issuer', passwordHash: await bcrypt.hash(PASSWORD, 4), isPlatformAdmin: true } });
    const admin = request.agent(server);
    const challenge = await admin.post('/api/v1/auth/login').send(issuer).expect(200);
    const { manualKey, challenge: token } = challenge.body as { manualKey: string; challenge: string };
    const step = Math.floor(Date.now() / 30_000);
    const loginCode = totpAtStep(manualKey, step - 1);
    const enrollment = await admin.post('/api/v1/auth/mfa/verify').send({ challenge: token, code: loginCode }).expect(200);

    const name = 'Invited platform administrator';
    const freshCode = totpAtStep(manualKey, step);
    await request(server).post(INVITES).send({ email, name, code: freshCode }).expect(401);
    const societyAdmin = request.agent(server);
    await login(societyAdmin, USERS.adminA);
    await societyAdmin.post(INVITES).send({ email, name, code: freshCode }).expect(403);
    await admin.post(INVITES).send({ email, name, code: loginCode }).expect(401);

    const issued = await admin.post(INVITES).send({ email, name, code: freshCode }).expect(201);
    expect(issued.headers['cache-control']).toBe('no-store');
    const { token: invite, expiresAt } = issued.body as { token: string; expiresAt: string };
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    const recoveryCode = (enrollment.body as { recoveryCodes: string[] }).recoveryCodes[0];
    await admin.post(INVITES).send({ email: USERS.residentA.email, name, code: recoveryCode }).expect(400);
    const nextCode = totpAtStep(manualKey, step + 1);
    await admin.post(INVITES).send({ email: USERS.residentA.email, name, code: nextCode }).expect(409);
    const expiring = await admin.post(INVITES).send({ email: `expired-${email}`, name, code: nextCode }).expect(201);
    await owner.$executeRaw`UPDATE "PlatformAdminInvite" SET "expiresAt" = now() WHERE "email" = ${`expired-${email}`}`;
    await request(server).post(`${INVITES}/accept`).send({ token: (expiring.body as { token: string }).token, password: PASSWORD }).expect(410);
    expect(await owner.user.findUnique({ where: { email } })).toBeNull();

    const invitee = request.agent(server);
    const attempts = await Promise.all([
      invitee.post(`${INVITES}/accept`).send({ token: invite, password: PASSWORD }),
      request(server).post(`${INVITES}/accept`).send({ token: invite, password: PASSWORD }),
    ]);
    expect(attempts.map((res) => res.status).sort()).toEqual([200, 410]);
    expect(setCookies(attempts.find((res) => res.status === 200)!)).toHaveLength(0);
    const pending = await invitee.post('/api/v1/auth/login').send({ email, password: PASSWORD }).expect(200);
    expect(pending.body).toMatchObject({ mfaRequired: true, mode: 'enroll' });
    expect(setCookies(pending)).toHaveLength(0);
    await invitee.get('/api/v1/societies').expect(401);
    await invitee.post(INVITES).send({ email, name, code: freshCode }).expect(401);
    const invitedMfa = pending.body as { manualKey: string; challenge: string };
    await invitee.post('/api/v1/auth/mfa/verify').send({
      challenge: invitedMfa.challenge, code: totpAtStep(invitedMfa.manualKey, Math.floor(Date.now() / 30_000)),
    }).expect(200);
    expect((await invitee.get('/api/v1/auth/me').expect(200)).body).toMatchObject({ user: { isPlatformAdmin: true } });
    await invitee.get('/api/v1/societies').expect(200);
    expect(await owner.auditLog.findMany({ where: { action: { in: ['PLATFORM_ADMIN_INVITE_CREATED', 'PLATFORM_ADMIN_INVITE_ACCEPTED'] }, meta: { path: ['email'], equals: email } } }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ action: 'PLATFORM_ADMIN_INVITE_CREATED' }), expect.objectContaining({ action: 'PLATFORM_ADMIN_INVITE_ACCEPTED' })]));
  });

  it('records outage entries under the correct tenant and replays a retry without actuation', async () => {
    const guard = request.agent(server);
    const admin = request.agent(server);
    const resident = request.agent(server);
    await login(guard, USERS.guardA);
    await login(admin, USERS.adminA);
    await login(resident, USERS.residentA);
    const gate = await owner.accessPoint.findFirstOrThrow({ where: { societyId: societyA } });
    const otherGate = await owner.accessPoint.findFirstOrThrow({ where: { societyId: societyB } });
    const guardUser = await owner.user.findUniqueOrThrow({ where: { email: USERS.guardA.email } });
    const path = `/api/v1/societies/${societyA}/access-events/backfill`;
    const before = await Promise.all([
      owner.gateCommand.count({ where: { accessPointId: gate.id } }),
      owner.visitorPassUse.count({ where: { accessPointId: gate.id } }),
    ]);
    const entry = {
      accessPointId: gate.id,
      requestId: randomUUID(),
      occurredAt: new Date(Date.now() - 60_000).toISOString(),
      logReference: 'Paper log 14, line 7',
    };
    await resident.post(path).send(entry).expect(403);
    await guard.post(`/api/v1/societies/${societyB}/access-events/backfill`).send(entry).expect(403);
    await guard.post(path).send({ ...entry, accessPointId: otherGate.id }).expect(404);
    await guard.post(path).send({ ...entry, occurredAt: new Date(Date.now() + 180_000).toISOString() }).expect(400);
    const skewed = await guard.post(path).send({ ...entry, requestId: randomUUID(), occurredAt: new Date(Date.now() + 60_000).toISOString() }).expect(201);
    expect(new Date((skewed.body as { requestedAt: string }).requestedAt).getTime())
      .toBeLessThanOrEqual(new Date((skewed.body as { backfilledAt: string }).backfilledAt).getTime());
    await guard.post(path).send({ ...entry, occurredAt: new Date(Date.now() - 73 * 3_600_000).toISOString() }).expect(400);
    const [backfilled, retry] = await Promise.all([guard.post(path).send(entry).expect(201), guard.post(path).send(entry).expect(201)]);
    expect(retry.body).toEqual(backfilled.body);
    const { id } = backfilled.body as { id: string };
    expect(backfilled.body).toMatchObject({ requestedAt: entry.occurredAt, source: 'OUTAGE_BACKFILL', backfilledByUserId: guardUser.id, passId: null });
    await guard.post(path).send({ ...entry, logReference: 'Different entry' }).expect(409);
    await admin.post(path).send({ ...entry, requestId: randomUUID() }).expect(201);
    expect((await guard.get(`/api/v1/societies/${societyA}/access-events`).expect(200)).body)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id, backfilledAt: expect.any(String) })]));
    expect(await owner.auditLog.findMany({ where: { societyId: societyA, action: 'ACCESS_EVENT_BACKFILLED', entityId: id } }))
      .toMatchObject([{ actorUserId: guardUser.id, actorRole: 'GUARD' }]);
    expect(await Promise.all([
      owner.gateCommand.count({ where: { accessPointId: gate.id } }),
      owner.visitorPassUse.count({ where: { accessPointId: gate.id } }),
    ])).toEqual(before);
  });
});
