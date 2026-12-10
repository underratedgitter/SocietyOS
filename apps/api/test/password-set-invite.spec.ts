import { randomUUID } from 'node:crypto';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { AuthController, SetPasswordDto } from '../src/auth/auth.controller';
import { AuthService } from '../src/auth/auth.service';
import { PASSWORD_SET_RESEND_COOLDOWN_MS, PASSWORD_SET_TTL_MS } from '../src/auth/password-set';
import type { JwtUser } from '../src/auth/jwt-auth.guard';
import { AuthzService } from '../src/common/authz.service';
import { sha256 } from '../src/common/crypto.util';
import { resetEnvCacheForTests } from '../src/config';
import { SocietyScopeGuard } from '../src/auth/society-scope.guard';
import { ROLES_KEY } from '../src/auth/require-roles.decorator';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SocietiesController } from '../src/societies/societies.controller';
import { SocietiesService } from '../src/societies/societies.service';
import { OnboardingImportService } from '../src/societies/onboarding-import.service';

const SOCIETY = '11111111-1111-4111-8111-111111111111';
const OTHER_SOCIETY = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '55555555-5555-4555-8555-555555555555';
const NEW_PASSWORD = 'Correct-horse-battery-9';
const admin: JwtUser = { sub: ADMIN_ID, email: 'admin@example.com', name: 'Admin', isPlatformAdmin: false, mustChangePassword: false };

const CSV = [
  'building,flat,floor,resident_name,phone,email,relationship',
  'Tower A,A-101,1,Asha Rao,+91 98765 43210,asha@example.com,TENANT',
  'Tower A,A-102,1,Ben Cole,,ben@example.com,OWNER',
].join('\n') + '\n';

type Row = Record<string, any>;

/** In-memory stand-in for the tables the flow touches, so state changes between steps are observable. */
function setup() {
  const db = {
    users: [{ id: ADMIN_ID, name: 'Admin', email: 'admin@example.com', phone: null, passwordUnset: false }] as Row[],
    memberships: [{ id: randomUUID(), societyId: SOCIETY, userId: ADMIN_ID, role: 'SOCIETY_ADMIN', status: 'ACTIVE' }] as Row[],
    buildings: [] as Row[],
    flats: [] as Row[],
    links: [] as Row[],
    tokens: [] as Row[],
    sessions: [] as Row[],
    notifications: [] as Row[],
    audits: [] as Row[],
  };
  const user = (id: string) => db.users.find((u) => u.id === id);
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, want]) => {
    if (want && typeof want === 'object' && 'gt' in want) return row[key] > want.gt;
    return row[key] === want;
  });
  const prisma: any = {
    user: {
      findUnique: jest.fn(async ({ where }: any) => db.users.find((u) => (where.email ? u.email === where.email : u.id === where.id)) ?? null),
      findMany: jest.fn(async ({ where }: any) => db.users.filter((u) => (where.email ? where.email.in.includes(u.email) : where.phone.in.includes(u.phone)))),
      createMany: jest.fn(async ({ data }: any) => { db.users.push(...data.map((u: Row) => ({ isPlatformAdmin: false, mfaRevision: 0, mfaRecoveryHashes: [], ...u }))); return { count: data.length }; }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = db.users.filter((u) => matches(u, where));
        rows.forEach((u) => Object.assign(u, data));
        return { count: rows.length };
      }),
    },
    societyMembership: {
      findUnique: jest.fn(async ({ where, include }: any) => {
        const key = where.societyId_userId;
        const row = db.memberships.find((m) => m.societyId === key.societyId && m.userId === key.userId);
        return row ? { ...row, ...(include?.user ? { user: user(row.userId) } : {}) } : null;
      }),
      findMany: jest.fn(async ({ where }: any) => {
        if (where.user) return db.memberships.filter((m) => m.societyId === where.societyId).map((m) => ({ role: m.role, status: m.status, user: { email: user(m.userId)?.email } })).filter((m) => where.user.email.in.includes(m.user.email));
        return db.memberships.filter((m) => m.userId === where.userId && m.status === where.status).map((m) => ({ role: m.role }));
      }),
      createMany: jest.fn(async ({ data }: any) => { db.memberships.push(...data.map((m: Row) => ({ id: randomUUID(), ...m }))); return { count: data.length }; }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = db.memberships.filter((m) => m.id === where.id && m.status === where.status);
        rows.forEach((m) => Object.assign(m, data));
        return { count: rows.length };
      }),
    },
    building: {
      findMany: jest.fn(async ({ where }: any) => db.buildings.filter((b) => b.societyId === where.societyId)),
      createMany: jest.fn(async ({ data }: any) => { db.buildings.push(...data); return { count: data.length }; }),
    },
    flat: {
      findMany: jest.fn(async () => db.flats),
      findUnique: jest.fn(async ({ where }: any) => {
        const flat = db.flats.find((f) => f.id === where.id);
        return flat ? { ...flat, building: db.buildings.find((b) => b.id === flat.buildingId) } : null;
      }),
      createMany: jest.fn(async ({ data }: any) => { db.flats.push(...data); return { count: data.length }; }),
    },
    residentFlatMembership: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => { db.links.push(data); return data; }),
    },
    passwordSetToken: {
      create: jest.fn(async ({ data }: any) => { db.tokens.push({ usedAt: null, createdAt: new Date(), ...data }); return data; }),
      findUnique: jest.fn(async ({ where }: any) => db.tokens.find((t) => t.id === where.id) ?? null),
      findFirst: jest.fn(async ({ where }: any) => db.tokens.find((t) => t.userId === where.userId && t.createdAt > where.createdAt.gt) ?? null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = db.tokens.filter((t) => matches(t, where));
        rows.forEach((t) => Object.assign(t, data));
        return { count: rows.length };
      }),
    },
    session: {
      create: jest.fn(async ({ data }: any) => { const s = { id: randomUUID(), revokedAt: null, ...data }; db.sessions.push(s); return s; }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = db.sessions.filter((s) => s.userId === where.userId && s.revokedAt === null);
        rows.forEach((s) => Object.assign(s, data));
        return { count: rows.length };
      }),
    },
    notification: {
      createMany: jest.fn(async ({ data }: any) => { db.notifications.push(...data); return { count: data.length }; }),
    },
    auditLog: { create: jest.fn(async ({ data }: any) => { db.audits.push(data); return data; }) },
    $executeRaw: jest.fn().mockResolvedValue(1),
    // Like the real client, a failed transaction undoes its writes.
    $transaction: jest.fn(async (callback: (tx: any) => Promise<unknown>) => {
      const snapshot = JSON.stringify(db);
      const before = { tokens: db.tokens.map((t) => ({ ...t })), users: db.users.map((u) => ({ ...u })), sessions: db.sessions.map((s) => ({ ...s })) };
      try { return await callback(prisma); } catch (err) {
        Object.assign(db, JSON.parse(snapshot), before);
        throw err;
      }
    }),
  };
  const authz = new AuthzService(prisma);
  const auth = new AuthService(prisma);
  return {
    db, prisma, auth,
    importer: new OnboardingImportService(prisma, authz),
    societies: new SocietiesService(prisma, authz, auth, {} as any),
  };
}

type Ctx = ReturnType<typeof setup>;

/** Imports the CSV and approves one resident, returning the set-password token from the queued invite. */
async function importAndApprove(ctx: Ctx, email = 'asha@example.com') {
  await ctx.importer.commit(ADMIN_ID, SOCIETY, CSV);
  const resident = ctx.db.users.find((u) => u.email === email)!;
  await ctx.societies.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, resident.id, {});
  const invite = ctx.db.notifications.find((n) => n.userId === resident.id && n.channel === 'EMAIL');
  const token = invite ? decodeURIComponent(new URL(invite.payload.setPasswordUrl).hash.slice('#token='.length)) : undefined;
  return { resident, token, invite };
}

describe('password-set invite for imported residents', () => {
  const saved: Record<string, string | undefined> = {};
  const env = {
    DATABASE_URL: 'postgresql://societyos:societyos@localhost:5432/societyos?schema=public',
    JWT_ACCESS_SECRET: 'unit-test-access-secret-not-for-production-0123456789',
    WEB_URL: 'http://localhost:3000',
  };

  beforeAll(() => {
    for (const [key, value] of Object.entries(env)) { saved[key] = process.env[key]; process.env[key] = value; }
    resetEnvCacheForTests();
  });
  afterAll(() => {
    for (const key of Object.keys(env)) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    resetEnvCacheForTests();
  });

  it('import -> approve -> invite -> set password -> sign in', async () => {
    const ctx = setup();
    await ctx.importer.commit(ADMIN_ID, SOCIETY, CSV);
    const asha = ctx.db.users.find((u) => u.email === 'asha@example.com')!;
    expect(asha.passwordUnset).toBe(true);
    await expect(ctx.auth.login('asha@example.com', NEW_PASSWORD)).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(ctx.db.tokens).toHaveLength(0);

    await ctx.societies.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, asha.id, {});
    const invites = ctx.db.notifications.filter((n) => n.userId === asha.id);
    expect(invites.map((n) => n.channel).sort()).toEqual(['EMAIL', 'SMS']);
    expect(invites.every((n) => n.societyId === SOCIETY && n.template === 'RESIDENT_PASSWORD_INVITE')).toBe(true);
    const url = new URL(invites[0].payload.setPasswordUrl);
    expect(url.origin + url.pathname).toBe('http://localhost:3000/set-password');
    const token = decodeURIComponent(url.hash.slice('#token='.length));

    // Only a digest is stored, and the stored row cannot be turned back into the token.
    expect(ctx.db.tokens).toHaveLength(1);
    expect(ctx.db.tokens[0].tokenHash).toBe(sha256(token.split('.')[1]));
    expect(JSON.stringify(ctx.db.tokens)).not.toContain(token.split('.')[1]);
    expect(ctx.db.tokens[0].expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(PASSWORD_SET_TTL_MS);

    await expect(ctx.auth.setPasswordWithToken(token, NEW_PASSWORD)).resolves.toEqual({ ok: true });
    expect(ctx.db.users.find((u) => u.id === asha.id)).toMatchObject({ passwordUnset: false, mustChangePassword: false });
    expect(ctx.db.audits.some((a) => a.action === 'PASSWORD_SET_FROM_INVITE' && a.entityId === asha.id)).toBe(true);

    const session = await ctx.auth.login('asha@example.com', NEW_PASSWORD);
    expect(session).toMatchObject({ user: { email: 'asha@example.com', mustChangePassword: false } });
    expect(session).toHaveProperty('accessToken');
  }, 30_000);

  it('sends no invite for a resident who already has a password', async () => {
    const ctx = setup();
    const self = { id: randomUUID(), name: 'Self', email: 'self@example.com', phone: null, passwordUnset: false };
    ctx.db.users.push(self);
    const flatId = randomUUID();
    ctx.db.buildings.push({ id: 'b1', societyId: SOCIETY, name: 'Tower A' });
    ctx.db.flats.push({ id: flatId, buildingId: 'b1', flatNumber: 'A-1' });
    ctx.db.memberships.push({ id: randomUUID(), societyId: SOCIETY, userId: self.id, role: 'RESIDENT', status: 'PENDING_APPROVAL', requestedFlatId: flatId, requestedRelationship: 'TENANT' });

    await ctx.societies.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, self.id, {});
    expect(ctx.db.tokens).toHaveLength(0);
    expect(ctx.db.notifications).toHaveLength(0);
  });

  it('queues email only when the resident has no phone', async () => {
    const ctx = setup();
    const { invite } = await importAndApprove(ctx, 'ben@example.com');
    expect(invite).toBeDefined();
    expect(ctx.db.notifications.map((n) => n.channel)).toEqual(['EMAIL']);
  });

  describe('redemption', () => {
    it('rejects a wrong secret, a wrong token id, malformed input and an unknown id the same way', async () => {
      const ctx = setup();
      const { token, resident } = await importAndApprove(ctx);
      const [id, secret] = token!.split('.');
      const flipped = secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A');
      const attempts = [`${id}.${flipped}`, `${randomUUID()}.${secret}`, `${id}.`, 'garbage', '', `${id}.${secret}x`];
      const errors = await Promise.all(attempts.map((t) => ctx.auth.setPasswordWithToken(t, NEW_PASSWORD).catch((e) => e)));
      for (const error of errors) expect(error).toMatchObject({ code: 'INVALID_PASSWORD_TOKEN', status: 400 });
      expect(new Set(errors.map((e) => e.message)).size).toBe(1);
      expect(ctx.db.users.find((u) => u.id === resident.id)!.passwordUnset).toBe(true);
      expect(ctx.db.tokens[0].usedAt).toBeNull();
      // The right token still works afterwards: failed guesses burn nothing.
      await expect(ctx.auth.setPasswordWithToken(token!, NEW_PASSWORD)).resolves.toEqual({ ok: true });
    }, 30_000);

    it('rejects an expired token and leaves the account unusable', async () => {
      const ctx = setup();
      const { token, resident } = await importAndApprove(ctx);
      ctx.db.tokens[0].expiresAt = new Date(Date.now() - 1000);
      await expect(ctx.auth.setPasswordWithToken(token!, NEW_PASSWORD)).rejects.toMatchObject({ code: 'INVALID_PASSWORD_TOKEN' });
      expect(ctx.db.users.find((u) => u.id === resident.id)!.passwordUnset).toBe(true);
      await expect(ctx.auth.login('asha@example.com', NEW_PASSWORD)).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }, 30_000);

    it('rejects a token that expires between the check and the claim', async () => {
      const ctx = setup();
      const { token } = await importAndApprove(ctx);
      const real = ctx.prisma.passwordSetToken.findUnique;
      ctx.prisma.passwordSetToken.findUnique = jest.fn(async (args: any) => {
        const row = await real(args);
        ctx.db.tokens[0].expiresAt = new Date(Date.now() - 1);
        return row;
      });
      await expect(ctx.auth.setPasswordWithToken(token!, NEW_PASSWORD)).rejects.toMatchObject({ code: 'INVALID_PASSWORD_TOKEN' });
      expect(ctx.db.users.find((u) => u.email === 'asha@example.com')!.passwordUnset).toBe(true);
    }, 30_000);

    it('cannot be reused, even to set another password', async () => {
      const ctx = setup();
      const { token } = await importAndApprove(ctx);
      await ctx.auth.setPasswordWithToken(token!, NEW_PASSWORD);
      await expect(ctx.auth.setPasswordWithToken(token!, 'Another-passphrase-42')).rejects.toMatchObject({ code: 'INVALID_PASSWORD_TOKEN' });
      await expect(ctx.auth.login('asha@example.com', 'Another-passphrase-42')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
      await expect(ctx.auth.login('asha@example.com', NEW_PASSWORD)).resolves.toHaveProperty('accessToken');
    }, 30_000);

    it('stays spent even if the account is flagged as waiting for a password again', async () => {
      const ctx = setup();
      const { token, resident } = await importAndApprove(ctx);
      await ctx.auth.setPasswordWithToken(token!, NEW_PASSWORD);
      ctx.db.users.find((u) => u.id === resident.id)!.passwordUnset = true;
      await expect(ctx.auth.setPasswordWithToken(token!, 'Another-passphrase-42')).rejects.toMatchObject({ code: 'INVALID_PASSWORD_TOKEN' });
      await expect(ctx.auth.login('asha@example.com', 'Another-passphrase-42')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }, 30_000);

    it('lets only one of two concurrent redemptions win', async () => {
      const ctx = setup();
      const { token } = await importAndApprove(ctx);
      const results = await Promise.allSettled([
        ctx.auth.setPasswordWithToken(token!, NEW_PASSWORD),
        ctx.auth.setPasswordWithToken(token!, 'Another-passphrase-42'),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    }, 30_000);

    it('will not set the password of an account that already has one', async () => {
      const ctx = setup();
      const { token, resident } = await importAndApprove(ctx);
      ctx.db.users.find((u) => u.id === resident.id)!.passwordUnset = false;
      await expect(ctx.auth.setPasswordWithToken(token!, NEW_PASSWORD)).rejects.toMatchObject({ code: 'INVALID_PASSWORD_TOKEN' });
      expect(ctx.db.tokens[0].usedAt).toBeNull();
    }, 30_000);

    it('revokes sessions that existed before the password was set', async () => {
      const ctx = setup();
      const { token, resident } = await importAndApprove(ctx);
      ctx.db.sessions.push({ id: randomUUID(), userId: resident.id, revokedAt: null });
      await ctx.auth.setPasswordWithToken(token!, NEW_PASSWORD);
      expect(ctx.db.sessions[0].revokedAt).toBeInstanceOf(Date);
    }, 30_000);
  });

  describe('resend', () => {
    it('supersedes the earlier invite with a fresh one and audits it', async () => {
      const ctx = setup();
      const { token: first, resident } = await importAndApprove(ctx);
      ctx.db.tokens[0].createdAt = new Date(Date.now() - PASSWORD_SET_RESEND_COOLDOWN_MS - 1000);

      await expect(ctx.societies.resendResidentInvite(admin, 'SOCIETY_ADMIN', SOCIETY, resident.id)).resolves.toEqual({ userId: resident.id, invited: true });
      expect(ctx.db.tokens).toHaveLength(2);
      const latest = ctx.db.notifications.filter((n) => n.channel === 'EMAIL').pop()!;
      const second = decodeURIComponent(new URL(latest.payload.setPasswordUrl).hash.slice('#token='.length));
      expect(second).not.toBe(first);
      expect(ctx.db.audits.some((a) => a.action === 'RESIDENT_INVITE_RESENT' && a.societyId === SOCIETY)).toBe(true);

      await expect(ctx.auth.setPasswordWithToken(first!, NEW_PASSWORD)).rejects.toMatchObject({ code: 'INVALID_PASSWORD_TOKEN' });
      await expect(ctx.auth.setPasswordWithToken(second, NEW_PASSWORD)).resolves.toEqual({ ok: true });
    }, 30_000);

    it('refuses a second resend inside the cooldown', async () => {
      const ctx = setup();
      const { resident } = await importAndApprove(ctx);
      await expect(ctx.societies.resendResidentInvite(admin, 'SOCIETY_ADMIN', SOCIETY, resident.id)).rejects.toMatchObject({ status: 429, code: 'INVITE_RECENTLY_SENT' });
      expect(ctx.db.tokens).toHaveLength(1);
    }, 30_000);

    it('refuses residents who are not waiting to set a password', async () => {
      const ctx = setup();
      await ctx.importer.commit(ADMIN_ID, SOCIETY, CSV);
      const pending = ctx.db.users.find((u) => u.email === 'asha@example.com')!;
      await expect(ctx.societies.resendResidentInvite(admin, 'SOCIETY_ADMIN', SOCIETY, pending.id)).rejects.toMatchObject({ code: 'INVITE_NOT_APPLICABLE' });
      await expect(ctx.societies.resendResidentInvite(admin, 'SOCIETY_ADMIN', SOCIETY, ADMIN_ID)).rejects.toMatchObject({ code: 'RESIDENT_NOT_FOUND' });
      expect(ctx.db.tokens).toHaveLength(0);
    }, 30_000);

    it('is scoped to the administrator society and role', async () => {
      const ctx = setup();
      const { resident } = await importAndApprove(ctx);
      const outsider: JwtUser = { ...admin, sub: randomUUID() };
      await expect(ctx.societies.resendResidentInvite(outsider, 'SOCIETY_ADMIN', SOCIETY, resident.id)).rejects.toMatchObject({ code: 'NOT_A_MEMBER' });
      ctx.db.memberships.push({ id: randomUUID(), societyId: OTHER_SOCIETY, userId: outsider.sub, role: 'SOCIETY_ADMIN', status: 'ACTIVE' });
      await expect(ctx.societies.resendResidentInvite(outsider, 'SOCIETY_ADMIN', OTHER_SOCIETY, resident.id)).rejects.toMatchObject({ code: 'RESIDENT_NOT_FOUND' });
      expect(ctx.db.tokens).toHaveLength(1);
    }, 30_000);

    it('is restricted to society administrators on the route', () => {
      expect(Reflect.getMetadata(GUARDS_METADATA, SocietiesController.prototype.resendResidentInvite)).toContain(SocietyScopeGuard);
      expect(Reflect.getMetadata(ROLES_KEY, SocietiesController.prototype.resendResidentInvite)).toEqual(['SOCIETY_ADMIN']);
    });
  });

  describe('POST /auth/set-password', () => {
    const request = (ip: string) => ({ ip, headers: {} }) as any;

    it('is public, rate limited per address and returns the service result', async () => {
      const hit = jest.fn().mockResolvedValue({ allowed: true, count: 1, limit: 10 });
      const setPasswordWithToken = jest.fn().mockResolvedValue({ ok: true });
      const controller = new AuthController({ setPasswordWithToken } as any, { hit } as any);
      await expect(controller.setPassword({ token: 't', newPassword: NEW_PASSWORD }, request('203.0.113.9'))).resolves.toEqual({ ok: true });
      expect(hit).toHaveBeenCalledWith('auth:set-password:ip:203.0.113.9', expect.any(Number), 900, { failClosed: true });
      expect(Reflect.getMetadata(GUARDS_METADATA, AuthController.prototype.setPassword)).toBeUndefined();

      hit.mockResolvedValue({ allowed: false, count: 11, limit: 10 });
      setPasswordWithToken.mockClear();
      await expect(controller.setPassword({ token: 't', newPassword: NEW_PASSWORD }, request('203.0.113.9'))).rejects.toMatchObject({ status: 429 });
      expect(setPasswordWithToken).not.toHaveBeenCalled();
    });

    it('requires a password of at least 12 characters', async () => {
      const dto = (newPassword: string) => plainToInstance(SetPasswordDto, { token: 'x', newPassword });
      expect(await validate(dto('short-pass'))).not.toHaveLength(0);
      expect(await validate(dto(NEW_PASSWORD))).toHaveLength(0);
    });
  });
});
