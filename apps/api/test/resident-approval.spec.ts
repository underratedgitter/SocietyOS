import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthzService } from '../src/common/authz.service';
import { SocietiesService } from '../src/societies/societies.service';
import type { JwtUser } from '../src/auth/jwt-auth.guard';
import { BulkApproveResidentsDto, MAX_BULK_APPROVALS } from '../src/societies/societies.dto';

const SOCIETY = '11111111-1111-4111-8111-111111111111';
const OTHER_SOCIETY = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const FLAT = '44444444-4444-4444-8444-444444444444';

const admin: JwtUser = {
  sub: '55555555-5555-4555-8555-555555555555',
  email: 'admin@societyos.dev',
  name: 'Society Admin',
  isPlatformAdmin: false,
  mustChangePassword: false,
};

const adminMembership = { societyId: SOCIETY, userId: admin.sub, role: 'SOCIETY_ADMIN', status: 'ACTIVE' };

function pendingMembership(overrides: Record<string, unknown> = {}) {
  return {
    id: 'membership-1',
    societyId: SOCIETY,
    userId: USER,
    role: 'RESIDENT',
    status: 'PENDING_APPROVAL',
    requestedFlatId: FLAT,
    requestedRelationship: 'TENANT',
    user: { id: USER, name: 'Asha Rao', email: 'asha@example.com' },
    ...overrides,
  };
}

function setup() {
  const prisma: any = {
    societyMembership: {
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn(),
    },
    flat: { findUnique: jest.fn() },
    residentFlatMembership: {
      findUnique: jest.fn(),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(async (callback: (tx: any) => unknown) => callback(prisma)),
  };
  const service = new SocietiesService(
    prisma as any,
    new AuthzService(prisma as any),
    {} as any,
    {} as any,
  );
  return { prisma, service };
}

const flat = {
  id: FLAT,
  flatNumber: 'A-101',
  building: { id: 'building-1', name: 'Tower A', societyId: SOCIETY },
};

describe('resident self-registration approval', () => {
  it('links the requested flat and activates the membership', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique
      .mockResolvedValueOnce(adminMembership)
      .mockResolvedValueOnce(pendingMembership());
    prisma.flat.findUnique.mockResolvedValue(flat);
    prisma.residentFlatMembership.findUnique.mockResolvedValue(null);

    const result = await service.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, USER, {});

    expect(result).toMatchObject({
      userId: USER,
      status: 'ACTIVE',
      relationship: 'TENANT',
      flat: { id: FLAT, flatNumber: 'A-101', building: 'Tower A' },
    });
    expect(prisma.societyMembership.updateMany).toHaveBeenCalledWith({
      where: { id: 'membership-1', status: 'PENDING_APPROVAL' },
      data: { status: 'ACTIVE', requestedFlatId: null, requestedRelationship: null },
    });
    expect(prisma.residentFlatMembership.create).toHaveBeenCalledWith({
      data: { flatId: FLAT, userId: USER, relationship: 'TENANT' },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'RESIDENT_REGISTRATION_APPROVED' }),
      }),
    );
  });

  it('rejects a registration that never requested a flat', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique
      .mockResolvedValueOnce(adminMembership)
      .mockResolvedValueOnce(pendingMembership({ requestedFlatId: null, requestedRelationship: null }));

    await expect(service.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, USER, {})).rejects.toMatchObject({
      code: 'FLAT_REQUIRED',
      status: 422,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a flat that belongs to another society', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique
      .mockResolvedValueOnce(adminMembership)
      .mockResolvedValueOnce(pendingMembership());
    prisma.flat.findUnique.mockResolvedValue({
      ...flat,
      building: { ...flat.building, societyId: OTHER_SOCIETY },
    });

    await expect(service.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, USER, {})).rejects.toMatchObject({
      code: 'INVALID_FLAT',
      status: 422,
    });
    expect(prisma.societyMembership.update).not.toHaveBeenCalled();
    expect(prisma.societyMembership.updateMany).not.toHaveBeenCalled();
  });

  it('does not re-approve an already active resident', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique
      .mockResolvedValueOnce(adminMembership)
      .mockResolvedValueOnce(pendingMembership({ status: 'ACTIVE' }));

    await expect(service.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, USER, {})).rejects.toMatchObject({
      code: 'NOT_PENDING_APPROVAL',
      status: 409,
    });
  });

  it('rejects a pending registration without creating a flat link', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique
      .mockResolvedValueOnce(adminMembership)
      .mockResolvedValueOnce(pendingMembership());

    const result = await service.rejectResident(admin, 'SOCIETY_ADMIN', SOCIETY, USER, { reason: 'Not a resident' });

    expect(result).toEqual({ userId: USER, status: 'DISABLED' });
    expect(prisma.societyMembership.updateMany).toHaveBeenCalledWith({
      where: { id: 'membership-1', status: 'PENDING_APPROVAL' },
      data: { status: 'DISABLED', requestedFlatId: null, requestedRelationship: null },
    });
    expect(prisma.residentFlatMembership.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'RESIDENT_REGISTRATION_REJECTED',
          meta: expect.objectContaining({ reason: 'Not a resident' }),
        }),
      }),
    );
  });

  it('defaults to FAMILY when neither the admin nor the registration gave a relationship', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique
      .mockResolvedValueOnce(adminMembership)
      .mockResolvedValueOnce(pendingMembership({ requestedRelationship: null }));
    prisma.flat.findUnique.mockResolvedValue(flat);
    prisma.residentFlatMembership.findUnique.mockResolvedValue(null);

    const result = await service.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, USER, {});

    expect(result.relationship).toBe('FAMILY');
    expect(prisma.residentFlatMembership.create).toHaveBeenCalledWith({
      data: { flatId: FLAT, userId: USER, relationship: 'FAMILY' },
    });
  });

  it('returns 409 when another administrator approved or rejected first', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique
      .mockResolvedValueOnce(adminMembership)
      .mockResolvedValueOnce(pendingMembership());
    prisma.flat.findUnique.mockResolvedValue(flat);
    prisma.residentFlatMembership.findUnique.mockResolvedValue(null);
    prisma.societyMembership.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, USER, {})).rejects.toMatchObject({
      code: 'NOT_PENDING_APPROVAL',
      status: 409,
    });
    expect(prisma.residentFlatMembership.create).not.toHaveBeenCalled();
    expect(prisma.residentFlatMembership.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('returns 409 when rejecting a registration another administrator already decided', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique
      .mockResolvedValueOnce(adminMembership)
      .mockResolvedValueOnce(pendingMembership());
    prisma.societyMembership.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.rejectResident(admin, 'SOCIETY_ADMIN', SOCIETY, USER, {})).rejects.toMatchObject({
      code: 'NOT_PENDING_APPROVAL',
      status: 409,
    });
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('lists the relationship a pending resident requested', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique.mockResolvedValueOnce(adminMembership);
    prisma.societyMembership.findMany.mockResolvedValue([
      {
        status: 'PENDING_APPROVAL',
        requestedRelationship: 'TENANT',
        requestedFlat: { id: FLAT, flatNumber: 'A-101', building: { id: 'building-1', name: 'Tower A' } },
        user: { id: USER, name: 'Asha Rao', email: 'asha@example.com', phone: null, flatMemberships: [] },
      },
    ]);

    const [listed] = await service.listResidents(admin.sub, SOCIETY);

    expect(listed).toMatchObject({
      requestedFlat: { id: FLAT, flatNumber: 'A-101', building: 'Tower A' },
      requestedRelationship: 'TENANT',
    });
  });

  it('requires an active society administrator', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique.mockResolvedValueOnce({
      ...adminMembership,
      status: 'PENDING_APPROVAL',
    });

    await expect(service.approveResident(admin, 'SOCIETY_ADMIN', SOCIETY, USER, {})).rejects.toMatchObject({
      code: 'NOT_A_MEMBER',
      status: 403,
    });
  });
});

describe('bulk resident approval', () => {
  const USER_2 = '66666666-6666-4666-8666-666666666666';
  const USER_3 = '77777777-7777-4777-8777-777777777777';

  /** Answers membership lookups by key so the admin check and each resident lookup are order-independent. */
  function bulkSetup(residents: Record<string, Record<string, unknown> | null>) {
    const ctx = setup();
    ctx.prisma.societyMembership.findUnique.mockImplementation(
      async ({ where }: { where: { societyId_userId: { societyId: string; userId: string } } }) => {
        const { societyId, userId } = where.societyId_userId;
        if (userId === admin.sub) return adminMembership;
        if (societyId !== SOCIETY) return null;
        return residents[userId] ?? null;
      },
    );
    ctx.prisma.flat.findUnique.mockResolvedValue(flat);
    ctx.prisma.residentFlatMembership.findUnique.mockResolvedValue(null);
    return ctx;
  }

  it('approves each pending resident with the single-approve audit trail', async () => {
    const { prisma, service } = bulkSetup({
      [USER]: pendingMembership({ id: 'membership-1' }),
      [USER_2]: pendingMembership({ id: 'membership-2', userId: USER_2 }),
    });

    const result = await service.bulkApproveResidents(admin, 'SOCIETY_ADMIN', SOCIETY, { userIds: [USER, USER_2] });

    expect(result).toEqual({
      approved: 2,
      failed: 0,
      results: [
        { userId: USER, status: 'APPROVED' },
        { userId: USER_2, status: 'APPROVED' },
      ],
    });
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(2);
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          societyId: SOCIETY,
          actorUserId: admin.sub,
          action: 'RESIDENT_REGISTRATION_APPROVED',
          entityId: 'membership-2',
        }),
      }),
    );
  });

  it('reports residents it cannot approve without blocking the others', async () => {
    const { prisma, service } = bulkSetup({
      [USER]: pendingMembership(),
      [USER_2]: pendingMembership({ id: 'membership-2', userId: USER_2, status: 'ACTIVE' }),
      [USER_3]: pendingMembership({ id: 'membership-3', userId: USER_3, requestedFlatId: null }),
    });

    const result = await service.bulkApproveResidents(admin, 'SOCIETY_ADMIN', SOCIETY, {
      userIds: [USER_2, USER_3, USER, '88888888-8888-4888-8888-888888888888'],
    });

    expect(result).toEqual({
      approved: 1,
      failed: 3,
      results: [
        { userId: USER_2, status: 'FAILED', code: 'NOT_PENDING_APPROVAL' },
        { userId: USER_3, status: 'FAILED', code: 'FLAT_REQUIRED' },
        { userId: USER, status: 'APPROVED' },
        { userId: '88888888-8888-4888-8888-888888888888', status: 'FAILED', code: 'RESIDENT_NOT_FOUND' },
      ],
    });
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it('is scoped to the society in the URL: a resident of another society is not found', async () => {
    const { prisma, service } = bulkSetup({});

    const result = await service.bulkApproveResidents(admin, 'SOCIETY_ADMIN', SOCIETY, { userIds: [USER] });

    expect(result.results).toEqual([{ userId: USER, status: 'FAILED', code: 'RESIDENT_NOT_FOUND' }]);
    expect(prisma.societyMembership.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { societyId_userId: { societyId: SOCIETY, userId: USER } } }),
    );
    expect(prisma.societyMembership.updateMany).not.toHaveBeenCalled();
  });

  it('requires an active society administrator before touching any resident', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findUnique.mockResolvedValueOnce({ ...adminMembership, role: 'RESIDENT' });

    await expect(
      service.bulkApproveResidents(admin, 'RESIDENT', SOCIETY, { userIds: [USER] }),
    ).rejects.toMatchObject({ status: 403 });
    expect(prisma.societyMembership.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('rethrows unexpected errors instead of reporting them as per-resident failures', async () => {
    const { prisma, service } = bulkSetup({ [USER]: pendingMembership() });
    prisma.flat.findUnique.mockRejectedValue(new Error('database unavailable'));

    await expect(
      service.bulkApproveResidents(admin, 'SOCIETY_ADMIN', SOCIETY, { userIds: [USER] }),
    ).rejects.toThrow('database unavailable');
  });

  describe('request validation', () => {
    const errorsFor = (userIds: unknown) =>
      validate(plainToInstance(BulkApproveResidentsDto, { userIds }));

    it('accepts one to the maximum number of unique UUIDs', async () => {
      expect(await errorsFor([USER])).toHaveLength(0);
      const max = Array.from({ length: MAX_BULK_APPROVALS }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      expect(await errorsFor(max)).toHaveLength(0);
    });

    it('rejects an empty list, a list over the cap, duplicates, and non-UUIDs', async () => {
      const over = Array.from({ length: MAX_BULK_APPROVALS + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      expect(await errorsFor([])).not.toHaveLength(0);
      expect(await errorsFor(over)).not.toHaveLength(0);
      expect(await errorsFor([USER, USER])).not.toHaveLength(0);
      expect(await errorsFor(['not-a-uuid'])).not.toHaveLength(0);
      expect(await errorsFor(undefined)).not.toHaveLength(0);
    });
  });
});
