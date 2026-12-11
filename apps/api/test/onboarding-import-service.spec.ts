import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SocietyScopeGuard } from '../src/auth/society-scope.guard';
import { ROLES_KEY } from '../src/auth/require-roles.decorator';
import { AuthzService } from '../src/common/authz.service';
import { OnboardingImportController } from '../src/societies/onboarding-import.controller';
import { OnboardingImportService } from '../src/societies/onboarding-import.service';

const SOCIETY = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '55555555-5555-4555-8555-555555555555';

interface UserRow { id: string; name?: string; email: string; phone?: string | null; isPlatformAdmin?: boolean; passwordHash?: string; mustChangePassword?: boolean }
interface MembershipRow { societyId: string; userId: string; role: string; status: string; requestedFlatId?: string | null; requestedRelationship?: string | null }
interface BuildingRow { id: string; societyId: string; name: string }
interface FlatRow { id: string; buildingId: string; flatNumber: string }

/** A small in-memory stand-in for the tables the import touches, so idempotency is observable. */
function setup(role = 'SOCIETY_ADMIN') {
  const db = {
    users: [{ id: ADMIN_ID, email: 'admin@example.com' }] as UserRow[],
    memberships: [{ societyId: SOCIETY, userId: ADMIN_ID, role, status: 'ACTIVE' }] as MembershipRow[],
    buildings: [] as BuildingRow[],
    flats: [] as FlatRow[],
    audits: [] as { data: Record<string, unknown> }[],
  };
  const emailOf = (userId: string) => db.users.find((user) => user.id === userId)?.email;
  const prisma: any = {
    societyMembership: {
      findUnique: jest.fn(async ({ where }: any) =>
        db.memberships.find((m) => m.societyId === where.societyId_userId.societyId && m.userId === where.societyId_userId.userId) ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        db.memberships
          .filter((m) => m.societyId === where.societyId && where.user.email.in.includes(emailOf(m.userId)))
          .map((m) => ({ role: m.role, status: m.status, user: { email: emailOf(m.userId) } }))),
      createMany: jest.fn(async ({ data }: any) => { db.memberships.push(...data); return { count: data.length }; }),
    },
    user: {
      findMany: jest.fn(async ({ where }: any) => db.users.filter((user) =>
        where.email ? where.email.in.includes(user.email) : where.phone.in.includes(user.phone))),
      createMany: jest.fn(async ({ data }: any) => { db.users.push(...data); return { count: data.length }; }),
    },
    building: {
      findMany: jest.fn(async ({ where }: any) => db.buildings.filter((b) => b.societyId === where.societyId)),
      createMany: jest.fn(async ({ data }: any) => { db.buildings.push(...data); return { count: data.length }; }),
    },
    flat: {
      findMany: jest.fn(async () => db.flats),
      createMany: jest.fn(async ({ data }: any) => { db.flats.push(...data); return { count: data.length }; }),
    },
    auditLog: { create: jest.fn(async (args: any) => { db.audits.push(args); return {}; }) },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $transaction: jest.fn(async (callback: (tx: any) => unknown) => callback(prisma)),
  };
  const service = new OnboardingImportService(prisma, new AuthzService(prisma));
  return { db, prisma, service };
}

const HEADER = 'building,flat,floor,resident_name,phone,email,relationship';
const csv = (...lines: string[]) => [HEADER, ...lines].join('\n') + '\n';
const FILE = csv(
  'Tower A,A-101,1,Asha Rao,+91 98765 43210,asha@example.com,TENANT',
  'Tower A,A-102,1,Ben Cole,,ben@example.com,OWNER',
  'Tower B,B-7,,,,,',
);

describe('OnboardingImportController', () => {
  it('scopes both routes to the society and restricts them to its administrators', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, OnboardingImportController)).toContain(SocietyScopeGuard);
    expect(Reflect.getMetadata(ROLES_KEY, OnboardingImportController)).toEqual(['SOCIETY_ADMIN']);
    expect(Reflect.getMetadata('path', OnboardingImportController)).toBe('societies/:societyId/import');
  });
});

describe('OnboardingImportService.preview', () => {
  it('counts what a commit would create without writing anything', async () => {
    const { prisma, service } = setup();
    const preview = await service.preview(ADMIN_ID, SOCIETY, FILE);
    expect(preview.summary).toEqual({
      totalRows: 3, validRows: 3,
      buildings: { create: 2, skip: 0 }, flats: { create: 3, skip: 0 }, residents: { create: 2, skip: 0 },
    });
    expect(preview).toMatchObject({ errors: [], errorCount: 0, canCommit: true });
    expect(preview.warnings).toEqual([{ row: 1, message: 'floor values are checked but not stored; flats have no floor field' }]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    for (const table of ['building', 'flat', 'user', 'societyMembership']) {
      expect(prisma[table].createMany).not.toHaveBeenCalled();
    }
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('is limited to society administrators', async () => {
    const { prisma, service } = setup('RESIDENT');
    await expect(service.preview(ADMIN_ID, SOCIETY, FILE)).rejects.toMatchObject({ code: 'FORBIDDEN_ROLE' });
    expect(prisma.building.findMany).not.toHaveBeenCalled();
  });

  it('neutralises formula prefixes in the cells it echoes', async () => {
    const { service } = setup();
    const preview = await service.preview(ADMIN_ID, SOCIETY, csv(
      '=cmd|x,A-1,,@SUM(1),+91 98765 43210,asha@example.com,',
    ));
    expect(preview.sample).toEqual([{
      row: 2, building: "'=cmd|x", flat: 'A-1', residentName: "'@SUM(1)",
      email: 'asha@example.com', phone: "'+919876543210", relationship: 'FAMILY',
    }]);
  });

  it('reports row errors and cannot be committed', async () => {
    const { service } = setup();
    const preview = await service.preview(ADMIN_ID, SOCIETY, csv('Tower A,A-1,,,,,', ',A-2,,,,,'));
    expect(preview.canCommit).toBe(false);
    expect(preview.errors).toEqual([{ row: 3, column: 'building', message: 'is required' }]);
    expect(preview.summary).toMatchObject({ totalRows: 2, validRows: 1, flats: { create: 1, skip: 0 } });
  });

  it('caps the issues it returns but still counts them all', async () => {
    const { service } = setup();
    const lines = Array.from({ length: 150 }, () => ',A-1,,,,,');
    const preview = await service.preview(ADMIN_ID, SOCIETY, csv(...lines));
    expect(preview.errorCount).toBe(150);
    expect(preview.errors).toHaveLength(100);
  });

  it('skips what already exists, matching building and flat names case-insensitively', async () => {
    const { db, service } = setup();
    const building = { id: randomUUID(), societyId: SOCIETY, name: 'Tower A' };
    db.buildings.push(building);
    db.flats.push({ id: randomUUID(), buildingId: building.id, flatNumber: 'A-101' });
    const preview = await service.preview(ADMIN_ID, SOCIETY, csv('tower a,a-101,,,,,', 'tower a,A-102,,,,,'));
    expect(preview.summary).toMatchObject({ buildings: { create: 0, skip: 1 }, flats: { create: 1, skip: 1 } });
  });

  it('rejects a building name that matches two existing buildings', async () => {
    const { db, service } = setup();
    db.buildings.push({ id: randomUUID(), societyId: SOCIETY, name: 'Tower A' }, { id: randomUUID(), societyId: SOCIETY, name: 'tower a' });
    const preview = await service.preview(ADMIN_ID, SOCIETY, csv('Tower A,A-1,,,,,'));
    expect(preview.errors).toEqual([{ row: 2, column: 'building', message: 'matches more than one existing building; rename one first' }]);
  });
});

describe('OnboardingImportService.commit', () => {
  it('creates buildings, flats and pending residents with no password and no flat link', async () => {
    const { db, prisma, service } = setup();
    const result = await service.commit(ADMIN_ID, SOCIETY, FILE);

    expect(result.summary).toMatchObject({
      buildings: { create: 2, skip: 0 }, flats: { create: 3, skip: 0 }, residents: { create: 2, skip: 0 },
    });
    expect(db.buildings.map((b) => b.name).sort()).toEqual(['Tower A', 'Tower B']);
    expect(db.flats.map((f) => f.flatNumber).sort()).toEqual(['A-101', 'A-102', 'B-7']);

    const asha = db.users.find((user) => user.email === 'asha@example.com');
    expect(asha).toMatchObject({ name: 'Asha Rao', phone: '+919876543210', mustChangePassword: true });
    const flatA101 = db.flats.find((flat) => flat.flatNumber === 'A-101');
    expect(db.memberships.find((m) => m.userId === asha?.id)).toEqual({
      societyId: SOCIETY, userId: asha?.id, role: 'RESIDENT', status: 'PENDING_APPROVAL',
      requestedFlatId: flatA101?.id, requestedRelationship: 'TENANT',
    });
    expect(prisma.residentFlatMembership).toBeUndefined();

    const hashes = db.users.flatMap((user) => (user.passwordHash ? [user.passwordHash] : []));
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).toMatch(/^\$2[aby]\$/);
    expect(await bcrypt.compare('', hashes[0])).toBe(false);
  });

  it('stores cells as given and neutralises only what it echoes', async () => {
    const { db, service } = setup();
    await service.commit(ADMIN_ID, SOCIETY, csv('Tower A,A-1,,=Asha,+91 98765 43210,asha@example.com,'));
    expect(db.users.find((user) => user.email === 'asha@example.com')).toMatchObject({ name: '=Asha', phone: '+919876543210' });
  });

  it('is idempotent: importing the same file again creates nothing', async () => {
    const { db, service } = setup();
    await service.commit(ADMIN_ID, SOCIETY, FILE);
    const snapshot = JSON.stringify(db, (key, value) => (key === 'audits' ? undefined : value));

    const again = await service.commit(ADMIN_ID, SOCIETY, FILE);

    expect(again.summary).toMatchObject({
      buildings: { create: 0, skip: 2 }, flats: { create: 0, skip: 3 }, residents: { create: 0, skip: 2 },
    });
    expect(JSON.stringify(db, (key, value) => (key === 'audits' ? undefined : value))).toBe(snapshot);
  });

  it('adds only what is missing when a file grows', async () => {
    const { db, service } = setup();
    await service.commit(ADMIN_ID, SOCIETY, FILE);
    const grown = await service.commit(ADMIN_ID, SOCIETY, FILE + 'Tower A,A-103,,Cy Dunn,,cy@example.com,\n');
    expect(grown.summary).toMatchObject({ flats: { create: 1, skip: 3 }, residents: { create: 1, skip: 2 }, buildings: { create: 0, skip: 2 } });
    expect(db.flats).toHaveLength(4);
  });

  it('serialises concurrent imports per society and extends the transaction timeout', async () => {
    const { prisma, service } = setup();
    await service.commit(ADMIN_ID, SOCIETY, FILE);
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 30_000 });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(String(prisma.$executeRaw.mock.calls[0][0])).toContain('pg_advisory_xact_lock');
    expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.building.findMany.mock.invocationCallOrder[0]);
  });

  it('refuses a file with errors and changes nothing', async () => {
    const { prisma, service } = setup();
    await expect(service.commit(ADMIN_ID, SOCIETY, csv('Tower A,A-1,,,,,', ',A-2,,,,,'))).rejects.toMatchObject({
      code: 'IMPORT_HAS_ERRORS', status: 422,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('is limited to society administrators', async () => {
    const { prisma, service } = setup('GUARD');
    await expect(service.commit(ADMIN_ID, SOCIETY, FILE)).rejects.toMatchObject({ code: 'FORBIDDEN_ROLE' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('audit-logs counts only, never names, emails or phones', async () => {
    const { db, service } = setup();
    await service.commit(ADMIN_ID, SOCIETY, FILE);
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0].data).toMatchObject({
      societyId: SOCIETY, actorUserId: ADMIN_ID, actorRole: 'SOCIETY_ADMIN', action: 'SOCIETY_IMPORT_COMMITTED',
      meta: {
        totalRows: 3, validRows: 3, warningCount: 1,
        buildings: { created: 2, skipped: 0 }, flats: { created: 3, skipped: 0 }, residents: { created: 2, skipped: 0 },
      },
    });
    const logged = JSON.stringify(db.audits);
    for (const secret of ['Asha', 'asha@example.com', '98765', 'Tower']) expect(logged).not.toContain(secret);
  });

  it('reports a unique-constraint race as a conflict to retry', async () => {
    const { prisma, service } = setup();
    prisma.user.createMany.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
    );
    await expect(service.commit(ADMIN_ID, SOCIETY, FILE)).rejects.toMatchObject({ code: 'IMPORT_CONFLICT', status: 409 });
  });

  describe('existing people', () => {
    const FILE_ONE = csv('Tower A,A-1,,Asha Rao,,asha@example.com,OWNER');
    const existingUser = { id: randomUUID(), email: 'asha@example.com', name: 'Asha', isPlatformAdmin: false };

    it('links an existing account from another society without touching it', async () => {
      const { db, prisma, service } = setup();
      db.users.push({ ...existingUser, phone: '+911111111111' });
      const result = await service.commit(ADMIN_ID, SOCIETY, FILE_ONE);
      expect(result.summary.residents).toEqual({ create: 1, skip: 0 });
      expect(prisma.user.createMany).not.toHaveBeenCalled();
      expect(db.users.find((user) => user.id === existingUser.id)).toMatchObject({ name: 'Asha', phone: '+911111111111' });
      expect(db.memberships.at(-1)).toMatchObject({ userId: existingUser.id, status: 'PENDING_APPROVAL', requestedRelationship: 'OWNER' });
    });

    it('skips a resident who already belongs to this society and warns when it was disabled', async () => {
      const { db, service } = setup();
      db.users.push(existingUser);
      db.memberships.push({ societyId: SOCIETY, userId: existingUser.id, role: 'RESIDENT', status: 'DISABLED' });
      const result = await service.commit(ADMIN_ID, SOCIETY, FILE_ONE);
      expect(result.summary.residents).toEqual({ create: 0, skip: 1 });
      expect(result.warningCount).toBe(1);
      expect(db.memberships.at(-1)).toMatchObject({ status: 'DISABLED' });
    });

    it('rejects staff and platform administrators as residents', async () => {
      const staff = setup();
      staff.db.users.push(existingUser);
      staff.db.memberships.push({ societyId: SOCIETY, userId: existingUser.id, role: 'GUARD', status: 'ACTIVE' });
      const staffPreview = await staff.service.preview(ADMIN_ID, SOCIETY, FILE_ONE);
      expect(staffPreview.errors).toEqual([{ row: 2, column: 'email', message: 'cannot be imported as a resident' }]);

      const platform = setup();
      platform.db.users.push({ ...existingUser, isPlatformAdmin: true });
      await expect(platform.service.commit(ADMIN_ID, SOCIETY, FILE_ONE)).rejects.toMatchObject({ code: 'IMPORT_HAS_ERRORS' });
    });

    it('drops a phone number that another account or an earlier row already uses', async () => {
      const { db, service } = setup();
      db.users.push({ id: randomUUID(), email: 'other@example.com', phone: '+919876543210' });
      const result = await service.commit(ADMIN_ID, SOCIETY, csv(
        'Tower A,A-1,,Asha Rao,+919876543210,asha@example.com,',
        'Tower A,A-2,,Ben Cole,+919000000000,ben@example.com,',
        'Tower A,A-3,,Cy Dunn,+919000000000,cy@example.com,',
      ));
      expect(result.warningCount).toBe(2);
      const phones = Object.fromEntries(db.users.map((user) => [user.email, user.phone]));
      expect(phones).toMatchObject({ 'asha@example.com': null, 'ben@example.com': '+919000000000', 'cy@example.com': null });
    });
  });
});
